use super::*;

#[test]
fn an_uncapped_parent_still_gives_nested_workers_a_finite_round_budget() {
    assert_eq!(
        super::nested_turn_cap(0),
        crate::subagent::MAX_SUBAGENT_TURNS
    );
    assert_eq!(super::nested_turn_cap(5), 5);
    assert_eq!(
        super::nested_turn_cap(usize::MAX),
        crate::subagent::MAX_SUBAGENT_TURNS
    );
}

#[tokio::test]
async fn default_user_turn_can_run_more_than_sixty_five_model_tool_rounds() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_a",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let mut outputs = VecDeque::new();
    for index in 0..65 {
        outputs.push_back(ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: format!("call-{index}"),
            name: "probe_a".to_string(),
            arguments: serde_json::json!({ "path": format!("item-{index}.txt") }),
        }]));
    }
    outputs.push_back(ModelOutput::Text("全部完成".to_string()));
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider {
            outputs: Mutex::new(outputs),
        }),
        registry,
        Policy::new("."),
        AgentConfig::default(),
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "连续执行较长任务",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("默认用户回合不应在第 60 轮或第 64 个工具调用处提前停止");

    assert_eq!(outcome.final_text.as_deref(), Some("全部完成"));
    assert!(!outcome.reached_model_turn_limit);
    assert_eq!(state.completed.lock().unwrap().len(), 65);
}

#[tokio::test]
async fn failed_host_validation_is_fed_back_and_repaired_before_final() {
    let workspace = tempfile::tempdir().unwrap();
    let call = |id: &str, name: &str, arguments: serde_json::Value| crate::gateway::ToolCall {
        id: id.to_string(),
        name: name.to_string(),
        arguments,
    };
    let outputs = Mutex::new(VecDeque::from(vec![
        ModelOutput::ToolCalls(vec![call(
            "plan",
            "verification_plan",
            serde_json::json!({
                "plan": {
                    "plan_id": "readme-acceptance",
                    "requirements": [{
                        "requirement_id": "readme-has-acceptance",
                        "covers_requirement_ids": ["user-request:包含验收通过"],
                        "validator_id": "workspace-file-contains-v1",
                        "validator_version": "1",
                        "scope": {
                            "kind": "workspace_paths",
                            "relative_paths": ["README.md"]
                        },
                        "arguments": {"text": "验收通过"},
                        "required": true,
                        "resources": {
                            "cpu_slots": 1,
                            "memory_mb": 16,
                            "exclusive_workspace": false,
                            "timeout_ms": 10000
                        }
                    }]
                }
            }),
        )]),
        ModelOutput::ToolCalls(vec![call(
            "write-first",
            "write_file",
            serde_json::json!({"path":"README.md","content":"第一版"}),
        )]),
        ModelOutput::Text("第一版已经完成。".to_string()),
        ModelOutput::ToolCalls(vec![call(
            "write-repair",
            "write_file",
            serde_json::json!({"path":"README.md","content":"验收通过"}),
        )]),
        ModelOutput::Text("修复后的版本已通过宿主验收。".to_string()),
    ]));
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider { outputs }),
        ToolRegistry::new(),
        Policy::new(workspace.path()),
        AgentConfig::default(),
    );
    let mut session = Session::new(workspace.path(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "修改 README 并包含验收通过",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("宿主失败反馈后应允许模型在同一回合修复");

    assert_eq!(
        outcome.completion_status,
        owo_agent_protocol::CompletionStatusV1::Accepted
    );
    assert_eq!(
        outcome.final_text.as_deref(),
        Some("修复后的版本已通过宿主验收。")
    );
    let final_events = outcome
        .events
        .iter()
        .filter_map(|event| match event {
            TurnEvent::Final { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(final_events, vec!["修复后的版本已通过宿主验收。"]);
    assert!(session.messages.iter().any(|message| {
        message.role == "system"
            && message.content.as_deref().is_some_and(|content| {
                content.contains("宿主已按本回合冻结的 VerificationPlan")
                    && content.contains("Failed")
            })
    }));
    assert!(session
        .validation_receipts
        .iter()
        .any(|receipt| receipt.verdict == crate::plan::ValidationVerdictV1::Failed));
    let epochs = session
        .validation_receipts
        .iter()
        .map(|receipt| receipt.epoch)
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        epochs,
        std::collections::BTreeSet::from([1, 2]),
        "每次宿主重验必须推进验证 epoch，且同一轮的回执共享 epoch"
    );
    assert_eq!(session.execution_receipts[0].status, "stale");
    assert_eq!(session.execution_receipts[1].status, "accepted");
}

#[tokio::test]
async fn host_validation_repair_rounds_are_bounded_even_when_fingerprints_change() {
    // 每次写入内容不同 → 验收失败的 subject hash / 指纹都不同，模拟"修一次、败一次"
    // 永不重复的修复循环；回合必须在 MAX_HOST_VALIDATION_REPAIR_ROUNDS 后收敛。
    let workspace = tempfile::tempdir().unwrap();
    let call = |id: &str, name: &str, arguments: serde_json::Value| crate::gateway::ToolCall {
        id: id.to_string(),
        name: name.to_string(),
        arguments,
    };
    let mut script: Vec<ModelOutput> = vec![ModelOutput::ToolCalls(vec![call(
        "plan",
        "verification_plan",
        serde_json::json!({
            "plan": {
                "plan_id": "bounded-repair",
                "requirements": [{
                    "requirement_id": "readme-ok",
                    "covers_requirement_ids": ["user-request:包含验收通过"],
                    "validator_id": "workspace-file-contains-v1",
                    "validator_version": "1",
                    "scope": {"kind": "workspace_paths", "relative_paths": ["README.md"]},
                    "arguments": {"text": "验收通过"},
                    "required": true,
                    "resources": {
                        "cpu_slots": 1,
                        "memory_mb": 16,
                        "exclusive_workspace": false,
                        "timeout_ms": 10000
                    }
                }]
            }
        }),
    )])];
    for round in 0..=MAX_HOST_VALIDATION_REPAIR_ROUNDS {
        script.push(ModelOutput::ToolCalls(vec![call(
            &format!("write-{round}"),
            "write_file",
            serde_json::json!({"path":"README.md","content":format!("第{round}版")}),
        )]));
        script.push(ModelOutput::Text(format!("第{round}版完成")));
    }
    // 若上限失效，队列耗尽会以 Provider 错误结束，断言就不会看到收敛的 final。
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider {
            outputs: Mutex::new(VecDeque::from(script)),
        }),
        ToolRegistry::new(),
        Policy::new(workspace.path()),
        AgentConfig::default(),
    );
    let mut session = Session::new(workspace.path(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "修改 README 并包含验收通过",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("修复轮次耗尽后必须收敛为可见结果，而不是继续请求模型");

    assert!(
        matches!(
            outcome.completion_status,
            owo_agent_protocol::CompletionStatusV1::Unverified
                | owo_agent_protocol::CompletionStatusV1::Blocked
        ),
        "未通过宿主验收的候选必须如实标为未验证/阻断：{:?}",
        outcome.completion_status
    );
    assert_eq!(
        outcome.final_text.as_deref().map(|text| text.to_string()),
        Some(format!("第{MAX_HOST_VALIDATION_REPAIR_ROUNDS}版完成")),
        "达到修复上限时应交付最后一版可见结论"
    );
    let feedback_rounds = session
        .messages
        .iter()
        .filter(|message| {
            message.role == "system"
                && message.content.as_deref().is_some_and(|content| {
                    content.contains("宿主已按本回合冻结的 VerificationPlan")
                })
        })
        .count();
    assert_eq!(
        feedback_rounds, MAX_HOST_VALIDATION_REPAIR_ROUNDS,
        "恰好经历 MAX 次宿主反馈；第 MAX+1 次验收失败直接收口，不再追加反馈"
    );
}

#[test]
fn default_turn_and_tool_call_limits_allow_the_model_to_finish_naturally() {
    let config = AgentConfig::default();

    assert_eq!(config.max_turns, 0, "zero means no hidden model-round cap");
    assert_eq!(
        config.max_tool_calls_per_turn, 0,
        "zero means no hidden tool-call cap"
    );
}

#[test]
fn stale_receipts_from_prior_turns_do_not_change_plain_answer_completion() {
    let mut session = Session::new(
        std::env::current_dir().expect("workspace path"),
        "test-model",
        None,
    );
    session
        .execution_receipts
        .push(crate::session::ExecutionReceipt {
            receipt_id: "exec-old".to_string(),
            tool: "write_file".to_string(),
            turn_id: "prior-turn".to_string(),
            changed_files: vec!["src/old.rs".to_string()],
            snapshot_keys: Default::default(),
            before_hashes: Default::default(),
            after_hashes: Default::default(),
            diff_sha256: "old-diff".to_string(),
            created_at: "2026-10-01T00:00:00Z".to_string(),
            status: "stale".to_string(),
            validation_receipt_id: Some("old-validation".to_string()),
        });

    let status = super::assess_single_turn_completion(
        &mut session,
        "解释一下这个模块",
        "current-turn",
        &[],
        false,
        Some("这个模块负责会话状态管理。"),
    );

    assert_eq!(
        status,
        owo_agent_protocol::CompletionStatusV1::ResponseComplete
    );
}

/// 子代理 / Team Worker（`subagent_depth > 0`）不进入 Single 验收门控：
/// 写源码后不应收到"调用 verification_plan"的宿主反馈（其工具面没有该工具，
/// 模型只能报 blocked 导致整步失败）；完成语义由 WorkerOutputV1 契约承担。
#[tokio::test]
async fn subagent_turns_skip_single_completion_gate() {
    let workspace = tempfile::tempdir().unwrap();
    let call = |id: &str, name: &str, arguments: serde_json::Value| crate::gateway::ToolCall {
        id: id.to_string(),
        name: name.to_string(),
        arguments,
    };
    let script = vec![
        ModelOutput::ToolCalls(vec![call(
            "write",
            "write_file",
            serde_json::json!({
                "path": "src/calc.py",
                "content": "def divide(a, b):\n    return a / b\n"
            }),
        )]),
        ModelOutput::Text("{\"status\":\"done\"}".to_string()),
    ];
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider {
            outputs: Mutex::new(VecDeque::from(script)),
        }),
        ToolRegistry::new(),
        Policy::new(workspace.path()),
        AgentConfig {
            subagent_depth: 1,
            ..Default::default()
        },
    );
    let mut session = Session::new(workspace.path(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "修复 divide",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("子代理回合应正常结束");

    assert_eq!(
        outcome.completion_status,
        owo_agent_protocol::CompletionStatusV1::Accepted,
        "子代理不应被 Single 验收标为未验证"
    );
    assert!(
        session.messages.iter().all(|message| {
            !message
                .content
                .as_deref()
                .is_some_and(|content| content.contains("verification_plan"))
        }),
        "子代理不应收到要求登记 VerificationPlan 的宿主反馈"
    );
}

#[test]
fn estimate_tokens_counts_chars_and_overhead() {
    let messages = vec![
        ChatMessage::system("规则".to_string()),
        ChatMessage::user("你好，请帮我总结这段代码".to_string()),
        ChatMessage::assistant_text("好的。".to_string()),
    ];
    let total = estimate_tokens(&messages);
    // P1-1 口径（取优合并自远端 engine）：中文 ≈1 token/字（cl100k 实测区间），
    // 3 条共 17 字 + 12 开销；旧公式「字符数/2」会给出 ~20 的低估。
    assert!(
        (22..=45).contains(&total),
        "估算 token {total} 应在中文真实区间（旧公式低估）"
    );
}

/// 取优合并（远端 engine）：切点落在 tool 群组内时对齐 assistant(tool_calls)，
/// 群组前无调用则跳过孤儿群组（避免保留段以孤立 tool 开头被模型拒 400）。
#[test]
fn align_keep_start_pulls_in_tool_call_message() {
    let messages = vec![
        ChatMessage::system("系统".to_string()),
        ChatMessage::user("请求".to_string()),
        ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
            id: "c1".to_string(),
            name: "read_file".to_string(),
            arguments: serde_json::json!({ "path": "a.txt" }),
        }]),
        ChatMessage::tool("c1".to_string(), "结果一".to_string()),
        ChatMessage::user("继续".to_string()),
    ];
    // 切点在 tool 上：回退到 assistant。
    assert_eq!(align_keep_start(&messages, 3), 2);
    // 切点在群组之外：不动。
    assert_eq!(align_keep_start(&messages, 4), 4);
    // 群组前无 assistant(tool_calls)（脏历史）：跳过整个群组。
    let orphan = vec![
        ChatMessage::system("系统".to_string()),
        ChatMessage::user("请求".to_string()),
        ChatMessage::tool("孤儿".to_string(), "结果".to_string()),
        ChatMessage::user("继续".to_string()),
    ];
    assert_eq!(align_keep_start(&orphan, 2), 3);
}

/// 回归：**摘要压缩的切点也必须对齐 tool 群组**。
///
/// 线上事故：跑了 33 个工具的回合，压缩提示刚出现，下一轮请求整体失败——
/// `Messages with role 'tool' must be a response to a preceding message with
/// 'tool_calls'`。根因是 `maybe_compact` 用 `messages[head_end..]` 直接切片，
/// 而 `keep_recent` 是按条数切的，切点落进 assistant(tool_calls) 与它的 tool
/// 结果之间就切出了孤立的 tool 开头。同文件另两条裁剪路径都做了对齐，只有这条漏了。
#[test]
fn compaction_split_never_starts_tail_with_orphan_tool() {
    // 复刻现场形状：大量「user → assistant(tool_calls) → tool」交错。
    let mut messages = vec![ChatMessage::system("系统".to_string())];
    for index in 0..20 {
        messages.push(ChatMessage::user(format!("请求{index}")));
        let call_id = format!("c{index}");
        messages.push(ChatMessage::assistant_tool_calls(vec![
            crate::gateway::ToolCall {
                id: call_id.clone(),
                name: "read_file".to_string(),
                arguments: serde_json::json!({ "path": "a.txt" }),
            },
        ]));
        messages.push(ChatMessage::tool(call_id, format!("结果{index}")));
    }
    let mut checked = 0;
    for keep_recent in 1..=messages.len() {
        let Some(tail_start) = compaction_split(&messages, keep_recent) else {
            continue;
        };
        checked += 1;
        // 1) 保留段绝不能以孤立 tool 开头（否则模型 400）。
        assert_ne!(
            messages[tail_start].role, "tool",
            "keep_recent={keep_recent} 切出了孤立 tool 开头的保留段（tail_start={tail_start}）"
        );
        // 2) head 与 tail 必须互补，不得静默丢历史。
        let head_len = tail_start - 1; // messages[1..tail_start]
        let tail_len = messages.len() - tail_start;
        assert_eq!(
            head_len + tail_len + 1,
            messages.len(),
            "keep_recent={keep_recent} 时 head/tail 不互补，历史被静默丢弃"
        );
    }
    assert!(checked > 0, "所有 keep_recent 都拒绝压缩，测试等于没跑");
}

/// 切点恰好落在 assistant(tool_calls) 自身时也不动它（群组头本来就是合法起点）。
#[test]
fn compaction_split_keeps_assistant_tool_calls_boundary() {
    let messages = vec![
        ChatMessage::system("系统".to_string()),
        ChatMessage::user("请求一".to_string()),
        ChatMessage::assistant_text("好的。".to_string()),
        ChatMessage::user("请求二".to_string()),
        ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
            id: "c1".to_string(),
            name: "read_file".to_string(),
            arguments: serde_json::json!({ "path": "a.txt" }),
        }]),
        ChatMessage::tool("c1".to_string(), "结果".to_string()),
        ChatMessage::assistant_text("完成。".to_string()),
        ChatMessage::user("谢谢".to_string()),
    ];
    // keep_recent=4 → head_end=4，正好是 assistant(tool_calls)：原样保留。
    assert_eq!(compaction_split(&messages, 4), Some(4));
    // keep_recent=3 → head_end=5 落在 tool 上：回退到群组头 4。
    assert_eq!(compaction_split(&messages, 3), Some(4));
}

/// 存量脏历史归一：丢孤立 tool、补缺失结果且紧跟调用。
#[test]
fn sanitize_history_drops_orphan_tool_and_fills_missing_results() {
    let mut messages = vec![
        ChatMessage::system("系统".to_string()),
        ChatMessage::tool("orphan-1".to_string(), "孤儿结果".to_string()),
        ChatMessage::user("请求".to_string()),
        ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
            id: "keep-1".to_string(),
            name: "read_file".to_string(),
            arguments: serde_json::json!({ "path": "a.txt" }),
        }]),
        ChatMessage::tool("keep-1".to_string(), "正常结果".to_string()),
        ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
            id: "lost-1".to_string(),
            name: "write_file".to_string(),
            arguments: serde_json::json!({ "path": "b.txt" }),
        }]),
        ChatMessage::user("新回合".to_string()),
    ];
    sanitize_history(&mut messages);
    assert_eq!(messages[0].role, "system");
    assert!(!messages
        .iter()
        .any(|message| message.tool_call_id.as_deref() == Some("orphan-1")));
    assert!(messages
        .iter()
        .any(|message| message.tool_call_id.as_deref() == Some("keep-1")));
    let lost_index = messages
        .iter()
        .position(|message| {
            message
                .tool_calls
                .as_ref()
                .is_some_and(|calls| calls.iter().any(|call| call.id == "lost-1"))
        })
        .expect("lost-1 的 assistant 消息应保留");
    assert_eq!(messages[lost_index + 1].role, "tool");
    assert_eq!(
        messages[lost_index + 1].tool_call_id.as_deref(),
        Some("lost-1")
    );
}

/// 取优合并（远端 engine）：token 预算硬裁剪保留 system + 最近 tail。
#[test]
fn compact_truncate_to_budget_keeps_system_and_tail() {
    let mut messages = vec![ChatMessage::system("系统".to_string())];
    for index in 0..40 {
        messages.push(ChatMessage::user(format!(
            "历史消息 {index} {}",
            "内容".repeat(200)
        )));
    }
    compact_truncate_to_budget(&mut messages, 2_000);
    assert_eq!(messages[0].role, "system");
    assert!(estimate_tokens(&messages) <= 2_000, "应压回预算内");
    assert!(messages.len() < 41, "必须裁掉多数历史");
    assert!(
        messages
            .last()
            .unwrap()
            .content
            .as_deref()
            .unwrap_or("")
            .contains("历史消息 39"),
        "必须保留最新消息"
    );
}

#[test]
fn empty_messages_cost_zero() {
    assert_eq!(estimate_tokens(&[]), 0);
}

#[test]
fn compact_truncate_keeps_system_and_recent_tail() {
    let mut messages = vec![ChatMessage::system("系统".to_string())];
    for index in 0..10 {
        messages.push(ChatMessage::user(format!("消息{index}")));
    }
    compact_truncate(&mut messages, 4);
    assert_eq!(messages.len(), 4);
    assert_eq!(messages[0].role, "system");
    assert!(messages
        .iter()
        .any(|message| message.content.as_deref() == Some("消息9")));
    assert!(messages
        .iter()
        .any(|message| message.content.as_deref() == Some("消息7")));
}

#[test]
fn compact_truncate_keeps_tool_call_and_results_together() {
    let mut messages = vec![
        ChatMessage::system("系统".to_string()),
        ChatMessage::user("旧请求".to_string()),
        ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
            id: "call-1".to_string(),
            name: "read_file".to_string(),
            arguments: serde_json::json!({ "path": "a.txt" }),
        }]),
        ChatMessage::tool("call-1".to_string(), "结果".to_string()),
        ChatMessage::user("继续".to_string()),
        ChatMessage::assistant_text("好的".to_string()),
    ];

    compact_truncate(&mut messages, 4);

    assert_eq!(messages[0].role, "system");
    assert_eq!(messages[1].role, "assistant");
    assert!(messages[1].tool_calls.is_some());
    assert_eq!(messages[2].role, "tool");
    assert_eq!(messages[2].tool_call_id.as_deref(), Some("call-1"));
}

#[test]
fn tool_result_is_bounded_without_splitting_unicode() {
    let result = truncate_tool_result(&"中".repeat(10), 3);
    assert!(result.starts_with("中中中"));
    assert!(result.contains("工具输出已截断"));
}

#[test]
fn tool_result_truncation_keeps_the_decisive_tail() {
    let body = format!("HEAD{}TAIL: test failed with exit code 1", "x".repeat(5000));
    let result = truncate_tool_result(&body, 200);
    assert!(result.starts_with("HEAD"));
    assert!(result.ends_with("TAIL: test failed with exit code 1"));
    assert!(result.contains("中间省略"));
}

#[test]
fn stale_read_observations_are_compressed_but_recent_and_command_outputs_survive() {
    let call = |id: &str, name: &str| {
        ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
            id: id.to_string(),
            name: name.to_string(),
            arguments: serde_json::json!({}),
        }])
    };
    let mut messages = vec![ChatMessage::system("system".into())];
    for index in 0..12 {
        let id = format!("read-{index}");
        messages.push(call(&id, "read_file"));
        messages.push(ChatMessage::tool(id, "x".repeat(9_000)));
    }
    messages.push(call("cmd-1", "run_command"));
    messages.push(ChatMessage::tool("cmd-1".into(), "y".repeat(9_000)));

    age_old_read_observations(&mut messages, 4, 1_000);

    let stale = messages[2].content.as_deref().unwrap();
    assert!(stale.contains("较早的 read_file 输出已压缩"), "{stale}");
    assert!(stale.chars().count() < 1_100, "{}", stale.chars().count());
    let recent = messages[24].content.as_deref().unwrap();
    assert_eq!(recent.len(), 9_000, "最近一次读取必须保持原文");
    let command = messages[26].content.as_deref().unwrap();
    assert_eq!(command.len(), 9_000, "命令输出不做读取压缩");
}

#[test]
fn aging_a_structured_read_preserves_hash_and_line_metadata() {
    let content = serde_json::json!({
        "bytes": 9000,
        "content": "x".repeat(9000),
        "end_line": 200,
        "path": "src/lib.rs",
        "sha256": "sha256:abc",
        "start_line": 1,
        "total_lines": 200,
        "truncated": false
    })
    .to_string();
    let aged: serde_json::Value = serde_json::from_str(&age_read_result(&content, 500)).unwrap();
    assert_eq!(aged["sha256"], "sha256:abc");
    assert_eq!(aged["path"], "src/lib.rs");
    assert_eq!(aged["start_line"], 1);
    assert_eq!(aged["aged"], true);
    let body = aged["content"].as_str().unwrap();
    assert!(body.contains("较早的 read_file 内容已压缩"));
    assert!(body.chars().count() < 700, "{}", body.chars().count());
}

#[test]
fn aging_keeps_cas_artifact_envelopes_intact() {
    let id = "read-big".to_string();
    let mut messages = vec![
        ChatMessage::system("system".into()),
        ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
            id: id.clone(),
            name: "read_file".to_string(),
            arguments: serde_json::json!({}),
        }]),
        ChatMessage::tool(
            id,
            format!(
                "{{\"artifact\":{{\"ref\":\"sha256:abc\",\"preview\":\"{}-tail\"}}}}",
                "x".repeat(9_000)
            ),
        ),
    ];
    let before = messages[2].content.clone();
    age_old_read_observations(&mut messages, 0, 1_000);
    assert_eq!(messages[2].content, before);
}

// ---------- §9.1 安全并发只读工具 ----------

use crate::tools::{Tool, ToolSpec};
use std::collections::VecDeque;
use std::sync::atomic::AtomicUsize;

/// §9.1 共享探针状态：活跃数峰值（并发观测）+ 完成名单（顺序/取消观测）。
struct ProbeState {
    active: AtomicUsize,
    peak: Mutex<usize>,
    completed: Mutex<Vec<String>>,
}

impl ProbeState {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            active: AtomicUsize::new(0),
            peak: Mutex::new(0),
            completed: Mutex::new(Vec::new()),
        })
    }

    fn begin(&self) {
        let current = self.active.fetch_add(1, Ordering::SeqCst) + 1;
        let mut peak = self.peak.lock().unwrap();
        if current > *peak {
            *peak = current;
        }
    }

    fn end(&self, label: &str) {
        self.active.fetch_sub(1, Ordering::SeqCst);
        self.completed.lock().unwrap().push(label.to_string());
    }
}

/// effect 可配置的探针工具（验证只读 / 自报只读 / 写），供分组断言。
struct ProbeTool {
    label: &'static str,
    delay_ms: u64,
    class: EffectClass,
    host_verified: bool,
    state: Arc<ProbeState>,
}

#[async_trait::async_trait]
impl Tool for ProbeTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec::with_effect(
            self.label,
            "并发探针".to_string(),
            serde_json::json!({ "type": "object" }),
            Some(crate::tool_effects::ToolEffect {
                tool: self.label.to_string(),
                class: self.class,
                source: "builtin".to_string(),
                risk_note: None,
                annotations: None,
                host_verified_readonly: self.host_verified,
            }),
        )
    }

    async fn run(
        &self,
        _ctx: &mut ToolContext<'_>,
        _args: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        self.state.begin();
        tokio::time::sleep(std::time::Duration::from_millis(self.delay_ms)).await;
        self.state.end(self.label);
        Ok(serde_json::json!({ "tool": self.label, "delay_ms": self.delay_ms }))
    }
}

/// 固定脚本 provider：按序吐出预置输出（工具调用轮 + 文本轮）。
struct ScriptedTestProvider {
    outputs: Mutex<VecDeque<ModelOutput>>,
}

#[async_trait::async_trait]
impl ModelProvider for ScriptedTestProvider {
    async fn complete(
        &self,
        _messages: &[ChatMessage],
        _tools: &[ToolSpec],
    ) -> Result<ModelOutput, String> {
        self.outputs
            .lock()
            .unwrap()
            .pop_front()
            .ok_or_else(|| "脚本输出已耗尽".to_string())
    }
}

/// 两个探针调用的脚本：第一轮按给定顺序发两个 tool-call，随后文本收尾。
fn two_call_then_text(first: &str, second: &str) -> Mutex<VecDeque<ModelOutput>> {
    Mutex::new(VecDeque::from(vec![
        ModelOutput::ToolCalls(vec![
            crate::gateway::ToolCall {
                id: format!("call-{first}"),
                name: first.to_string(),
                arguments: serde_json::json!({}),
            },
            crate::gateway::ToolCall {
                id: format!("call-{second}"),
                name: second.to_string(),
                arguments: serde_json::json!({}),
            },
        ]),
        ModelOutput::Text("完成".to_string()),
    ]))
}

async fn run_with(
    registry: ToolRegistry,
    outputs: Mutex<VecDeque<ModelOutput>>,
    abort: &AtomicBool,
) -> Result<(TurnOutcome, Session), AgentError> {
    let provider = Arc::new(ScriptedTestProvider { outputs });
    let agent = Agent::new(
        provider,
        registry,
        Policy::new("."),
        AgentConfig {
            max_turns: 4,
            ..Default::default()
        },
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(&mut session, "跑探针", &approver, abort, &mut |_| {})
        .await?;
    Ok((outcome, session))
}

#[tokio::test]
async fn two_verified_read_tools_execute_concurrently() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    for label in ["probe_a", "probe_b"] {
        registry.register(ProbeTool {
            label,
            delay_ms: 120,
            class: EffectClass::Read,
            host_verified: true,
            state: Arc::clone(&state),
        });
    }
    let (outcome, _) = run_with(
        registry,
        two_call_then_text("probe_a", "probe_b"),
        &AtomicBool::new(false),
    )
    .await
    .expect("回合应成功");
    assert_eq!(outcome.final_text.as_deref(), Some("完成"));
    assert_eq!(state.completed.lock().unwrap().len(), 2, "两个工具都应完成");
    assert!(
        *state.peak.lock().unwrap() >= 2,
        "两个宿主验证只读工具必须并发（活跃峰值 ≥2）"
    );
}

/// 远端 agent.rs 取优：`ToolResult` 事件带结果预览（截断，供步骤时间线 chip 展开）。
#[tokio::test]
async fn tool_result_events_carry_preview() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    for label in ["probe_a", "probe_b"] {
        registry.register(ProbeTool {
            label,
            delay_ms: 0,
            class: EffectClass::Read,
            host_verified: true,
            state: Arc::clone(&state),
        });
    }
    let (outcome, _) = run_with(
        registry,
        two_call_then_text("probe_a", "probe_b"),
        &AtomicBool::new(false),
    )
    .await
    .expect("回合应成功");
    let previews: Vec<(String, String)> = outcome
        .events
        .iter()
        .filter_map(|event| match event {
            TurnEvent::ToolResult {
                tool,
                preview: Some(preview),
                ..
            } => Some((tool.clone(), preview.clone())),
            _ => None,
        })
        .collect();
    assert_eq!(previews.len(), 2, "两个工具结果都应带预览：{previews:?}");
    assert!(
        previews
            .iter()
            .any(|(_, preview)| preview.contains("probe_a")),
        "预览应含工具结果正文：{previews:?}"
    );
}

/// M4.2：`session.model_override` 是请求级路由真相——显式覆盖进 wire，
/// `"default"` 哨兵清除后透传 None（Provider 解析链）；展示模型与 wire 解耦。
#[tokio::test]
async fn session_model_override_reaches_wire_model() {
    struct WireRecorder {
        seen: Mutex<Vec<Option<String>>>,
    }
    #[async_trait::async_trait]
    impl ModelProvider for WireRecorder {
        async fn complete(
            &self,
            _messages: &[ChatMessage],
            _tools: &[ToolSpec],
        ) -> Result<ModelOutput, String> {
            Err("本测试只走流式路径".to_string())
        }
        async fn complete_stream_with_model(
            &self,
            model: Option<&str>,
            _messages: &[ChatMessage],
            _tools: &[ToolSpec],
            on_delta: &mut (dyn FnMut(String) + Send),
        ) -> Result<ModelOutput, String> {
            self.seen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(model.map(str::to_string));
            on_delta("完成".to_string());
            Ok(ModelOutput::Text("完成".to_string()))
        }
    }
    let recorder = Arc::new(WireRecorder {
        seen: Mutex::new(Vec::new()),
    });
    let agent = Agent::new(
        recorder.clone() as Arc<dyn ModelProvider>,
        ToolRegistry::new(),
        Policy::new("."),
        AgentConfig {
            max_turns: 4,
            ..Default::default()
        },
    );
    let approver = crate::permissions::AutoApprover { allow: true };
    let mut session = Session::new(std::env::temp_dir(), "display-model", None)
        .with_model_override(Some("wire-x".to_string()));
    agent
        .run_turn(
            &mut session,
            "你好",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("回合应成功");
    // 展示值不受路由覆盖影响。
    assert_eq!(session.model, "display-model");
    // "default" 哨兵 = 清除覆盖 → 下一回合透传 None（回退 Provider 链）。
    session.set_model_override(Some("default".to_string()));
    agent
        .run_turn(
            &mut session,
            "再来",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("第二回合应成功");
    let seen = recorder
        .seen
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    assert_eq!(
        seen.as_slice(),
        &[Some("wire-x".to_string()), None],
        "覆盖必须进 wire；清除后必须回退 Provider 解析链"
    );
}

/// §9.3 瀑布：model 阶段记录首 token 时延（流式增量首达时刻 ≤ 总耗时）。
#[tokio::test]
async fn model_phase_timing_carries_first_token_latency() {
    let (outcome, _) = run_with(
        ToolRegistry::new(),
        Mutex::new(VecDeque::from(vec![ModelOutput::Text("完成".to_string())])),
        &AtomicBool::new(false),
    )
    .await
    .expect("回合应成功");
    let model = outcome
        .phase_timings
        .iter()
        .find(|timing| timing.phase == "model")
        .expect("应有 model 阶段瀑布记录");
    assert!(
        model.first_token_ms.is_some(),
        "§9.3：model 阶段应记录首 token 时延（默认流式包装会发首个增量）"
    );
    assert!(
        model.first_token_ms.unwrap() <= model.elapsed_ms,
        "首 token 时延不得超过该阶段总耗时"
    );
}

#[tokio::test]
async fn concurrent_group_results_backfill_in_original_call_order() {
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_slow",
        delay_ms: 150,
        class: EffectClass::Read,
        host_verified: true,
        state: ProbeState::new(),
    });
    registry.register(ProbeTool {
        label: "probe_fast",
        delay_ms: 10,
        class: EffectClass::Read,
        host_verified: true,
        state: ProbeState::new(),
    });
    let (_, session) = run_with(
        registry,
        two_call_then_text("probe_slow", "probe_fast"),
        &AtomicBool::new(false),
    )
    .await
    .expect("回合应成功");
    // 快工具先完成，但 tool 消息必须仍按原始 tool-call 顺序回填。
    let tool_ids: Vec<&str> = session
        .messages
        .iter()
        .filter(|message| message.role == "tool")
        .filter_map(|message| message.tool_call_id.as_deref())
        .collect();
    assert_eq!(
        tool_ids,
        vec!["call-probe_slow", "call-probe_fast"],
        "结果必须按原 tool-call 顺序回填"
    );
    let slow_content = session
        .messages
        .iter()
        .find(|message| {
            message.role == "tool" && message.tool_call_id.as_deref() == Some("call-probe_slow")
        })
        .and_then(|message| message.content.as_deref())
        .unwrap_or_default();
    assert!(slow_content.contains("probe_slow"), "慢工具结果不得串位");
}

#[test]
fn write_unverified_and_unknown_tools_are_not_concurrent_eligible() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    for (label, class, verified) in [
        ("probe_read_verified", EffectClass::Read, true),
        ("probe_read_self_reported", EffectClass::Read, false),
        ("probe_write", EffectClass::Write, true),
    ] {
        registry.register(ProbeTool {
            label,
            delay_ms: 0,
            class,
            host_verified: verified,
            state: Arc::clone(&state),
        });
    }
    let provider = Arc::new(ScriptedTestProvider {
        outputs: Mutex::new(VecDeque::new()),
    });
    let agent = Agent::new(provider, registry, Policy::new("."), AgentConfig::default());
    let call = |name: &str| crate::gateway::ToolCall {
        id: "x".to_string(),
        name: name.to_string(),
        arguments: serde_json::json!({}),
    };
    assert!(agent.call_is_concurrent_eligible(&call("probe_read_verified")));
    // MCP 自报 readOnlyHint 但宿主未验证 → 不得并发（保持串行）。
    assert!(!agent.call_is_concurrent_eligible(&call("probe_read_self_reported")));
    // 写工具绝不可能进并发组（同路径读写不并发由分组排除保证）。
    assert!(!agent.call_is_concurrent_eligible(&call("probe_write")));
    // 未知工具 → 串行错误路径。
    assert!(!agent.call_is_concurrent_eligible(&call("__missing__")));
}

#[tokio::test]
async fn abort_during_concurrent_group_cancels_pending_tools() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    for label in ["probe_a", "probe_b"] {
        registry.register(ProbeTool {
            label,
            delay_ms: 400,
            class: EffectClass::Read,
            host_verified: true,
            state: Arc::clone(&state),
        });
    }
    let abort = Arc::new(AtomicBool::new(false));
    {
        let abort = Arc::clone(&abort);
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(80));
            abort.store(true, Ordering::SeqCst);
        });
    }
    let result = run_with(registry, two_call_then_text("probe_a", "probe_b"), &abort).await;
    assert!(
        matches!(result, Err(AgentError::Aborted)),
        "组执行中途 abort 应返回 Aborted：{result:?}"
    );
    assert!(
        state.completed.lock().unwrap().is_empty(),
        "取消后不得有任何工具完成（无后台残留）"
    );
}

// ---------- §9.3 超大工具结果 artifact 落盘 ----------

/// §9.3：输出超大结果的探针工具（宿主验证只读）。
struct BigOutputTool;

#[async_trait::async_trait]
impl Tool for BigOutputTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec::with_effect(
            "probe_big_output",
            "超大输出探针".to_string(),
            serde_json::json!({ "type": "object" }),
            Some(crate::tool_effects::ToolEffect {
                tool: "probe_big_output".to_string(),
                class: EffectClass::Read,
                source: "builtin".to_string(),
                risk_note: None,
                annotations: None,
                host_verified_readonly: true,
            }),
        )
    }

    async fn run(
        &self,
        _ctx: &mut ToolContext<'_>,
        _args: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        Ok(serde_json::json!({ "blob": "x".repeat(60_000) }))
    }
}

fn big_output_script() -> Mutex<VecDeque<ModelOutput>> {
    Mutex::new(VecDeque::from(vec![
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "call-big".to_string(),
            name: "probe_big_output".to_string(),
            arguments: serde_json::json!({}),
        }]),
        ModelOutput::Text("完成".to_string()),
    ]))
}

fn first_tool_content(session: &Session) -> String {
    session
        .messages
        .iter()
        .find(|message| message.role == "tool")
        .and_then(|message| message.content.clone())
        .expect("应有 tool 消息")
}

#[tokio::test]
async fn oversized_tool_result_stored_as_artifact_pointer() {
    let mut registry = ToolRegistry::new();
    registry.register(BigOutputTool);
    let provider = Arc::new(ScriptedTestProvider {
        outputs: big_output_script(),
    });
    let artifact_dir =
        std::env::temp_dir().join(format!("owo-artifact-test-{}", uuid::Uuid::new_v4()));
    let store = Arc::new(crate::cas_store::CasStore::new(artifact_dir).expect("CAS 初始化应成功"));
    let agent = Agent::new(provider, registry, Policy::new("."), AgentConfig::default())
        .with_artifact_store(Arc::clone(&store));
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "大输出",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("回合应成功");
    assert_eq!(outcome.final_text.as_deref(), Some("完成"));

    let tool_message = first_tool_content(&session);
    let envelope: serde_json::Value =
        serde_json::from_str(&tool_message).expect("应为 artifact JSON 信封");
    let artifact = &envelope["artifact"];
    let artifact_ref = artifact["ref"].as_str().expect("应有 ref").to_string();
    assert_eq!(artifact["mime"].as_str(), Some("text/plain"));
    assert!(
        artifact["size_bytes"].as_u64().unwrap_or(0) > 50_000,
        "应记录原始大小"
    );
    assert!(
        artifact["truncation_reason"]
            .as_str()
            .unwrap_or_default()
            .contains("artifact"),
        "应记录截断原因"
    );
    assert!(
        tool_message.chars().count() < 55_000,
        "回填内容应为指针+预览，而非全量原文"
    );
    // CAS 往返：按 ref 可取回完整原文。
    let restored = store.get_text(&artifact_ref).expect("CAS 应含完整结果");
    assert!(restored.len() > 50_000, "完整原文应落盘");
    assert!(restored.contains("xxxxxxxxxx"));
}

#[tokio::test]
async fn without_artifact_store_truncation_keeps_legacy_text() {
    let mut registry = ToolRegistry::new();
    registry.register(BigOutputTool);
    let provider = Arc::new(ScriptedTestProvider {
        outputs: big_output_script(),
    });
    let agent = Agent::new(provider, registry, Policy::new("."), AgentConfig::default());
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    agent
        .run_turn(
            &mut session,
            "大输出",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("回合应成功");
    let tool_message = first_tool_content(&session);
    assert!(
        tool_message.contains("工具输出已截断"),
        "未挂载 store 时维持盲截断旧行为"
    );
    assert!(
        !tool_message.contains("\"artifact\""),
        "未挂载 store 时不得产生 artifact 信封"
    );
}

/// 循环保护契约（对标 Codex/OpenCode）：弱模型反复发起**完全相同**的工具调用时，
/// 宿主必须拦截（不执行），并最终以可读原因结束回合，而不是放大成几百次执行。
#[tokio::test]
async fn repeated_identical_tool_call_is_loop_guarded() {
    struct RepeatingProvider {
        call: crate::gateway::ToolCall,
    }
    #[async_trait::async_trait]
    impl ModelProvider for RepeatingProvider {
        async fn complete(
            &self,
            _messages: &[ChatMessage],
            _tools: &[ToolSpec],
        ) -> Result<ModelOutput, String> {
            Ok(ModelOutput::ToolCalls(vec![self.call.clone()]))
        }
    }

    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_a",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let provider = Arc::new(RepeatingProvider {
        call: crate::gateway::ToolCall {
            id: "call-fixed".to_string(),
            name: "probe_a".to_string(),
            arguments: serde_json::json!({ "path": "same.txt" }),
        },
    });
    let agent = Agent::new(
        provider,
        registry,
        Policy::new("."),
        AgentConfig {
            max_turns: 30,
            max_repeated_tool_calls: 2,
            max_tool_calls_per_turn: 5,
            ..Default::default()
        },
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let error = agent
        .run_turn(
            &mut session,
            "死循环",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect_err("应触发循环保护");
    let message = error.to_string();
    assert!(
        message.contains("循环保护"),
        "错误应说明循环保护：{message}"
    );
    assert_eq!(
        state.completed.lock().unwrap().len(),
        2,
        "重复调用只允许执行 max_repeated_tool_calls 次，其余必须被拦截"
    );
}

#[tokio::test]
async fn successful_write_allows_repeating_the_same_validation_command() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_test",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    registry.register(ProbeTool {
        label: "probe_write",
        delay_ms: 0,
        class: EffectClass::Write,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let repeated_test = |id: &str| crate::gateway::ToolCall {
        id: id.to_string(),
        name: "probe_test".to_string(),
        arguments: serde_json::json!({"command":"cargo test --test feature"}),
    };
    let outputs = Mutex::new(VecDeque::from(vec![
        ModelOutput::ToolCalls(vec![repeated_test("test-1")]),
        ModelOutput::ToolCalls(vec![repeated_test("test-2")]),
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "write".to_string(),
            name: "probe_write".to_string(),
            arguments: serde_json::json!({"path":"src/lib.rs","content":"fixed"}),
        }]),
        ModelOutput::ToolCalls(vec![repeated_test("test-3")]),
        ModelOutput::ToolCalls(vec![repeated_test("test-4")]),
        ModelOutput::Text("修复后测试通过".to_string()),
    ]));
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider { outputs }),
        registry,
        Policy::new("."),
        AgentConfig {
            max_turns: 10,
            max_tool_calls_per_turn: 10,
            max_repeated_tool_calls: 2,
            ..Default::default()
        },
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "修改后重新运行相同测试",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("成功写入后应允许重新运行相同验收命令");

    assert_eq!(outcome.final_text.as_deref(), Some("修复后测试通过"));
    assert_eq!(state.completed.lock().unwrap().len(), 5);
}

/// 取优合并（远端 engine）：思考通道增量以 ReasoningDelta 事件外发。
struct ReasoningProvider;

#[async_trait::async_trait]
impl crate::gateway::ModelProvider for ReasoningProvider {
    async fn complete(
        &self,
        _messages: &[ChatMessage],
        _tools: &[ToolSpec],
    ) -> Result<ModelOutput, String> {
        Ok(ModelOutput::Text("答复".to_string()))
    }

    async fn complete_stream_with_reasoning_and_model(
        &self,
        _model: Option<&str>,
        _messages: &[ChatMessage],
        _tools: &[ToolSpec],
        on_chunk: &mut (dyn FnMut(StreamChunk) + Send),
    ) -> Result<ModelOutput, String> {
        on_chunk(StreamChunk::Reasoning("先想一步。".to_string()));
        on_chunk(StreamChunk::Content("答复".to_string()));
        Ok(ModelOutput::Text("答复".to_string()))
    }
}

struct RequestUsageProvider;

#[async_trait::async_trait]
impl crate::gateway::ModelProvider for RequestUsageProvider {
    async fn complete(
        &self,
        _messages: &[ChatMessage],
        _tools: &[ToolSpec],
    ) -> Result<ModelOutput, String> {
        unreachable!("Agent should use the observed streaming interface")
    }

    async fn complete_stream_with_reasoning_and_model_observed(
        &self,
        _model: Option<&str>,
        messages: &[ChatMessage],
        _tools: &[ToolSpec],
        _on_chunk: &mut (dyn FnMut(StreamChunk) + Send),
    ) -> Result<crate::gateway::ObservedModelOutput, String> {
        let user_text = messages
            .iter()
            .rev()
            .find(|message| message.role == "user")
            .and_then(|message| message.content.as_deref())
            .unwrap_or_default();
        let tokens = if user_text == "worker-a" { 11 } else { 101 };
        Ok(crate::gateway::ObservedModelOutput {
            reasoning_replay: None,
            output: ModelOutput::Text("ok".to_string()),
            metadata: crate::gateway::ModelCallMetadata {
                usage: Some(crate::gateway::TokenUsage {
                    prompt_tokens: tokens,
                    completion_tokens: 1,
                    total_tokens: tokens + 1,
                }),
                ..Default::default()
            },
        })
    }
}

#[tokio::test]
async fn concurrent_turns_keep_request_usage_separate() {
    let provider = Arc::new(RequestUsageProvider);
    let make_agent = || {
        Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new("."),
            AgentConfig::default(),
        )
    };
    let agent_a = make_agent();
    let agent_b = make_agent();
    let mut session_a = Session::new(std::env::temp_dir(), "test-model", None);
    let mut session_b = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let abort = AtomicBool::new(false);
    let mut sink_a = |_event: &TurnEvent| {};
    let mut sink_b = |_event: &TurnEvent| {};
    let (turn_a, turn_b) = tokio::join!(
        agent_a.run_turn(&mut session_a, "worker-a", &approver, &abort, &mut sink_a),
        agent_b.run_turn(&mut session_b, "worker-b", &approver, &abort, &mut sink_b),
    );
    let turn_a = turn_a.expect("worker A should finish");
    let turn_b = turn_b.expect("worker B should finish");
    assert_eq!(turn_a.usage.total_tokens, 12);
    assert_eq!(turn_b.usage.total_tokens, 102);
    assert!(turn_a.usage_known && turn_b.usage_known);
}

#[tokio::test]
async fn reasoning_chunks_are_emitted_as_events() {
    let agent = Agent::new(
        Arc::new(ReasoningProvider),
        ToolRegistry::new(),
        Policy::new("."),
        AgentConfig::default(),
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "问",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("回合应成功");
    let reasoning: Vec<&str> = outcome
        .events
        .iter()
        .filter_map(|event| match event {
            TurnEvent::ReasoningDelta { delta } => Some(delta.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(reasoning, vec!["先想一步。"]);
    assert_eq!(outcome.final_text.as_deref(), Some("答复"));
}

/// 写计划清单的测试工具（模拟 todo 工具的整表替换语义）。
struct PlanWriteTool;

#[async_trait::async_trait]
impl Tool for PlanWriteTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "plan_write".into(),
            description: "写计划".into(),
            input_schema: serde_json::json!({ "type": "object" }),
            effect: None,
        }
    }

    async fn run(
        &self,
        ctx: &mut ToolContext<'_>,
        _args: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        ctx.session.todos = vec![crate::session::TodoItem {
            content: "步骤A".to_string(),
            status: "in_progress".to_string(),
        }];
        Ok(serde_json::json!({ "ok": true }))
    }
}

#[tokio::test]
async fn todo_change_emits_plan_update() {
    let mut registry = ToolRegistry::new();
    registry.register(PlanWriteTool);
    let outputs = Mutex::new(VecDeque::from(vec![
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "plan-1".to_string(),
            name: "plan_write".to_string(),
            arguments: serde_json::json!({}),
        }]),
        ModelOutput::Text("好了".to_string()),
    ]));
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider { outputs }),
        registry,
        Policy::new("."),
        AgentConfig::default(),
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "写计划",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("回合应成功");
    let plan = outcome
        .events
        .iter()
        .find_map(|event| match event {
            TurnEvent::PlanUpdate { steps } => Some(steps.clone()),
            _ => None,
        })
        .expect("todo 变化应外发 PlanUpdate");
    assert_eq!(plan[0]["content"], serde_json::json!("步骤A"));
    assert_eq!(plan[0]["status"], serde_json::json!("in_progress"));
}

fn blocking_hook(event: &str, matcher: Option<&str>, reason: &str) -> crate::hooks::HookConfig {
    let command = if cfg!(windows) {
        format!("echo {reason} 1>&2 & exit /b 2")
    } else {
        format!("echo {reason} 1>&2; exit 2")
    };
    crate::hooks::HookConfig {
        event: event.to_string(),
        matcher: matcher.map(str::to_string),
        command,
        fail_mode: None,
        source: None,
    }
}

/// A2-1 hooks：UserPromptSubmit exit 2 = 拒绝本回合（stderr 回喂）。
#[tokio::test]
async fn user_prompt_submit_hook_blocks_turn() {
    let outputs = Mutex::new(VecDeque::from(vec![ModelOutput::Text(
        "不应到达".to_string(),
    )]));
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider { outputs }),
        ToolRegistry::new(),
        Policy::new("."),
        AgentConfig::default(),
    );
    agent.set_hooks(crate::hooks::HookManager::from_configs(&[blocking_hook(
        "user_prompt_submit",
        None,
        "敏感词门卫",
    )]));
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let error = agent
        .run_turn(
            &mut session,
            "hi",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap_err();
    match error {
        AgentError::HookBlocked(message) => assert!(message.contains("敏感词门卫"), "{message}"),
        other => panic!("应为 HookBlocked：{other:?}"),
    }
    assert!(session.messages.is_empty(), "被 hook 拒绝的回合不落历史");
}

/// 纯对话模式不得执行工作区 hooks：hook 命令会读写本机、起进程，
/// 与「不碰本机文件 / 不执行命令」冲突（UserPromptSubmit 与 Stop 都要覆盖）。
#[tokio::test]
async fn chat_mode_skips_workspace_hooks() {
    let marker = std::env::temp_dir().join(format!(
        "owo-chat-hook-{}-{}.marker",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("系统时间应晚于 UNIX_EPOCH")
            .as_nanos()
    ));
    let _ = std::fs::remove_file(&marker);
    let marker_command = if cfg!(windows) {
        format!("echo ran> \"{}\"", marker.display())
    } else {
        format!("printf ran > '{}'", marker.display())
    };
    let outputs = Mutex::new(VecDeque::from(vec![ModelOutput::Text(
        "纯对话回答".to_string(),
    )]));
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider { outputs }),
        ToolRegistry::new(),
        Policy::new("."),
        AgentConfig::default(),
    );
    agent.set_hooks(crate::hooks::HookManager::from_configs(&[
        blocking_hook("user_prompt_submit", None, "不应执行"),
        crate::hooks::HookConfig {
            event: "stop".to_string(),
            matcher: None,
            command: marker_command,
            fail_mode: None,
            source: None,
        },
    ]));
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    session.set_mode(crate::session::SessionMode::Chat);
    let outcome = agent
        .run_turn_with_images_options(
            &mut session,
            "你好",
            &[],
            &crate::permissions::AutoApprover { allow: true },
            None,
            &AtomicBool::new(false),
            &mut |_| {},
            // 故意不传 options.mode：会话已落库为 Chat 时仍必须按纯对话执行，
            // 防止调用方漏传请求侧模式就恢复本地 hook/工具。
            &TurnExecutionOptions::default(),
        )
        .await
        .expect("纯对话不应被工作区 hook 阻断");
    assert_eq!(outcome.final_text.as_deref(), Some("纯对话回答"));
    assert!(!marker.exists(), "纯对话不得执行 Stop hook");
    let _ = std::fs::remove_file(&marker);
}

/// 会话已落库为 Chat 时，即使调用方漏传 options.mode，也必须按纯对话过滤工具。
#[tokio::test]
async fn chat_session_mode_rejects_local_tools_without_request_mode() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_a",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let outputs = Mutex::new(VecDeque::from(vec![
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "chat-call-a".to_string(),
            name: "probe_a".to_string(),
            arguments: serde_json::json!({}),
        }]),
        ModelOutput::Text("已改用纯对话回答".to_string()),
    ]));
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider { outputs }),
        registry,
        Policy::new("."),
        AgentConfig::default(),
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    session.set_mode(crate::session::SessionMode::Chat);
    let outcome = agent
        .run_turn_with_images_options(
            &mut session,
            "跑探针",
            &[],
            &crate::permissions::AutoApprover { allow: true },
            None,
            &AtomicBool::new(false),
            &mut |_| {},
            &TurnExecutionOptions::default(),
        )
        .await
        .expect("工具被拒绝不应终止回合");
    assert_eq!(outcome.final_text.as_deref(), Some("已改用纯对话回答"));
    assert!(
        state.completed.lock().unwrap().is_empty(),
        "纯对话模式不得执行本地工具"
    );
    let blocked = outcome
        .events
        .iter()
        .find_map(|event| match event {
            TurnEvent::ToolResult {
                error: Some(error), ..
            } if error.contains("纯对话模式不开放工具") => Some(error.clone()),
            _ => None,
        })
        .expect("应留下纯对话拒绝工具的结果");
    assert!(blocked.contains("probe_a"), "{blocked}");
}

/// A2-1 hooks：PreToolUse exit 2 = 阻断该次调用但回合继续（stderr 回喂模型）。
#[tokio::test]
async fn pre_tool_use_hook_blocks_call_but_keeps_turn() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_a",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let outputs = Mutex::new(VecDeque::from(vec![
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "call-a".to_string(),
            name: "probe_a".to_string(),
            arguments: serde_json::json!({}),
        }]),
        ModelOutput::Text("已按 hook 提示调整".to_string()),
    ]));
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider { outputs }),
        registry,
        Policy::new("."),
        AgentConfig::default(),
    );
    agent.set_hooks(crate::hooks::HookManager::from_configs(&[blocking_hook(
        "pre_tool_use",
        Some("probe_a"),
        "该工具被策略组禁用",
    )]));
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "跑探针",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("hook 阻断单次调用不应终止回合");
    assert_eq!(outcome.final_text.as_deref(), Some("已按 hook 提示调整"));
    let blocked = outcome
        .events
        .iter()
        .find_map(|event| match event {
            TurnEvent::ToolResult {
                error: Some(error), ..
            } if error.contains("hook 阻断") => Some(error.clone()),
            _ => None,
        })
        .expect("应留下 hook 阻断的工具错误");
    assert!(blocked.contains("该工具被策略组禁用"), "{blocked}");
    assert_eq!(
        state.completed.lock().unwrap().len(),
        0,
        "被 hook 拦截的工具不得执行"
    );
}

/// A2-1 hooks：PostToolUse 是通知型钩子——工具结果不可撤销，exit 2 只记审计。
#[tokio::test]
async fn post_tool_use_hook_runs_and_never_changes_result() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_a",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let outputs = Mutex::new(VecDeque::from(vec![
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "call-a".to_string(),
            name: "probe_a".to_string(),
            arguments: serde_json::json!({}),
        }]),
        ModelOutput::Text("完成".to_string()),
    ]));
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider { outputs }),
        registry,
        Policy::new("."),
        AgentConfig::default(),
    );
    let marker = std::env::temp_dir().join(format!("owo-post-hook-{}.txt", uuid::Uuid::new_v4()));
    let command = if cfg!(windows) {
        format!("echo fired> \"{}\" & exit /b 2", marker.display())
    } else {
        format!("echo fired > \"{}\"; exit 2", marker.display())
    };
    agent.set_hooks(crate::hooks::HookManager::from_configs(&[
        crate::hooks::HookConfig {
            event: "post_tool_use".to_string(),
            matcher: Some("probe_a".to_string()),
            command,
            fail_mode: None,
            source: None,
        },
    ]));
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "跑探针",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("通知钩子不应终止回合");
    assert!(marker.exists(), "PostToolUse hook 应被执行（留下标记文件）");
    let ok = outcome
        .events
        .iter()
        .find_map(|event| match event {
            TurnEvent::ToolResult { tool, ok, .. } if tool == "probe_a" => Some(*ok),
            _ => None,
        })
        .expect("应有 probe_a 的结果事件");
    assert!(ok, "通知钩子的 exit 2 不得改变工具结果");
    let _ = std::fs::remove_file(&marker);
}

/// 远端 agent.rs 取优：步数耗尽补一次不带工具的收尾总结，回合以可见结论结束
/// （旧行为直接返回「达到最大回合数」错误，用户只看到思考过程后什么都没有）。
#[tokio::test]
async fn max_turns_exhaustion_runs_wrap_up_and_returns_final_text() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_a",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let call = |index: &str| crate::gateway::ToolCall {
        id: format!("call-{index}"),
        name: "probe_a".to_string(),
        arguments: serde_json::json!({ "path": format!("{index}.txt") }),
    };
    let outputs = Mutex::new(VecDeque::from(vec![
        ModelOutput::ToolCalls(vec![call("a")]),
        ModelOutput::ToolCalls(vec![call("b")]),
        ModelOutput::Text("收尾总结报告".to_string()),
    ]));
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider { outputs }),
        registry,
        Policy::new("."),
        AgentConfig {
            max_turns: 2,
            ..Default::default()
        },
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "跑两个探针",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("收尾总结应让回合成功");
    assert_eq!(outcome.final_text.as_deref(), Some("收尾总结报告"));
    assert!(outcome.reached_model_turn_limit);
    assert!(
        outcome
            .events
            .iter()
            .any(|event| matches!(event, TurnEvent::Final { text } if text == "收尾总结报告")),
        "收尾总结必须以 Final 事件外发"
    );
}

struct WrapUpHangingProvider {
    requests: std::sync::atomic::AtomicUsize,
}

#[async_trait::async_trait]
impl crate::gateway::ModelProvider for WrapUpHangingProvider {
    async fn complete(
        &self,
        _messages: &[ChatMessage],
        _tools: &[ToolSpec],
    ) -> Result<ModelOutput, String> {
        if self
            .requests
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            == 0
        {
            Ok(ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "call-before-wrap-up".to_string(),
                name: "probe_a".to_string(),
                arguments: serde_json::json!({}),
            }]))
        } else {
            std::future::pending().await
        }
    }
}

#[tokio::test]
async fn turn_limit_wrap_up_obeys_deadline_and_records_the_timed_out_request() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_a",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state,
    });
    let provider = Arc::new(WrapUpHangingProvider {
        requests: std::sync::atomic::AtomicUsize::new(0),
    });
    let agent = Agent::new(
        provider,
        registry,
        Policy::new("."),
        AgentConfig {
            max_turns: 1,
            turn_deadline: Some(std::time::Duration::from_millis(100)),
            ..Default::default()
        },
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let abort = AtomicBool::new(false);
    let started = std::time::Instant::now();
    let outcome = agent
        .run_turn(
            &mut session,
            "跑探针后生成总结",
            &crate::permissions::AutoApprover { allow: true },
            &abort,
            &mut |_| {},
        )
        .await
        .expect("收尾请求超时应退回可见摘要，而不是挂住回合");

    assert!(outcome.reached_model_turn_limit);
    assert_eq!(
        outcome.completion_status,
        owo_agent_protocol::CompletionStatusV1::Unverified
    );
    assert!(started.elapsed() < std::time::Duration::from_secs(1));
    assert_eq!(outcome.model_calls.len(), 2);
    assert!(!outcome.model_calls[1].succeeded);
    assert!(outcome
        .phase_timings
        .iter()
        .any(|timing| timing.target == "turn_limit_wrap_up"));
}

/// 远端 agent.rs 取优：连续空回答走兜底摘要（含本回合工具动作），不静默失败。
#[tokio::test]
async fn empty_reply_falls_back_to_tool_action_summary() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_a",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let outputs = Mutex::new(VecDeque::from(vec![
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "call-a".to_string(),
            name: "probe_a".to_string(),
            arguments: serde_json::json!({ "path": "fallback.txt" }),
        }]),
        ModelOutput::Text("   ".to_string()),
        ModelOutput::Text(String::new()),
    ]));
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider { outputs }),
        registry,
        Policy::new("."),
        AgentConfig {
            max_turns: 4,
            ..Default::default()
        },
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "跑探针",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("兜底摘要应让回合成功");
    let text = outcome.final_text.expect("必须有可见回复");
    assert!(
        text.contains("本回合模型没有产出正式回答"),
        "空回答应走兜底摘要：{text}"
    );
    assert!(
        text.contains("fallback.txt"),
        "兜底摘要应列出工具动作参数：{text}"
    );
}

/// 签名稳定性：参数键序不同但语义相同 → 视为同一调用（否则弱模型换键序即可绕过）。
#[test]
fn tool_call_signature_ignores_key_order() {
    let a = crate::gateway::ToolCall {
        id: "a".into(),
        name: "write_file".into(),
        arguments: serde_json::json!({ "path": "x.txt", "content": "hi" }),
    };
    let b = crate::gateway::ToolCall {
        id: "b".into(),
        name: "write_file".into(),
        arguments: serde_json::json!({ "content": "hi", "path": "x.txt" }),
    };
    assert_eq!(tool_call_signature(&a), tool_call_signature(&b));
}

/// A1-2 多模态（取优合并自远端 engine）：`run_turn_with_images` 把图片以
/// `MessageImage` 附到用户消息——provider 实际收到 data URL，而非仅路径文本。
struct RecordingProvider {
    seen: Mutex<Vec<ChatMessage>>,
}

#[async_trait::async_trait]
impl ModelProvider for RecordingProvider {
    async fn complete(
        &self,
        messages: &[ChatMessage],
        _tools: &[ToolSpec],
    ) -> Result<ModelOutput, String> {
        self.seen.lock().unwrap().extend_from_slice(messages);
        Ok(ModelOutput::Text("ok".to_string()))
    }
}

#[tokio::test]
async fn run_turn_with_images_feeds_vision_message_to_provider() {
    let provider = Arc::new(RecordingProvider {
        seen: Mutex::new(Vec::new()),
    });
    let agent = Agent::new(
        provider.clone(),
        ToolRegistry::new(),
        Policy::new("."),
        AgentConfig::default(),
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let images = vec![crate::gateway::MessageImage::from_url(
        "data:image/png;base64,AAAA",
    )];
    let outcome = agent
        .run_turn_with_images(
            &mut session,
            "看图",
            &images,
            &approver,
            None,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap();
    assert_eq!(outcome.final_text.as_deref(), Some("ok"));
    let seen = provider.seen.lock().unwrap();
    let user = seen
        .iter()
        .rev()
        .find(|message| message.role == "user")
        .expect("provider 应收到用户消息");
    assert_eq!(user.images.len(), 1);
    assert_eq!(user.images[0].url, "data:image/png;base64,AAAA");
}

#[test]
fn single_workspace_receipt_can_bind_a_deleted_file_and_detect_recreation() {
    let root = std::env::temp_dir().join(format!("owo-single-absence-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("src")).expect("create test workspace");
    let relative = "src/deleted.rs";
    let absent = crate::verification::workspace_path_absence_sha256();
    assert!(super::single_workspace_path_matches(
        &root, relative, &absent
    ));

    let path = root.join(relative);
    std::fs::write(&path, b"recreated source").expect("recreate changed file");
    assert!(!super::single_workspace_path_matches(
        &root, relative, &absent
    ));
    let actual = crate::CasStore::hash_of(b"recreated source");
    assert!(super::single_workspace_path_matches(
        &root, relative, &actual
    ));
    std::fs::remove_dir_all(root).expect("remove test workspace");
}

#[test]
fn successful_progress_resets_other_tool_repeat_counts_but_keeps_current_count() {
    let mut repeats = std::collections::HashMap::from([
        ("run_test:{}".to_string(), 2),
        ("write_file:{}".to_string(), 1),
    ]);

    reset_loop_guard_after_progress(&mut repeats, "write_file:{}");

    assert_eq!(repeats.len(), 1);
    assert_eq!(repeats.get("write_file:{}"), Some(&1));
    assert!(!repeats.contains_key("run_test:{}"));
}

/// This opt-in test uses the real file/command ToolHost with a deterministic model,
/// not a cloud-model benchmark. Python and pytest must exist on the host.
#[tokio::test]
#[ignore = "requires host Python and pytest; run explicitly for tool-chain acceptance"]
async fn real_command_receipt_closes_single_write_test_review_chain() {
    let workspace = tempfile::tempdir().unwrap();
    let command = "python -m pytest test_check.py -q";
    let request = "创建并验证测试";
    let call = |id: &str, name: &str, arguments: serde_json::Value| crate::gateway::ToolCall {
        id: id.to_string(),
        name: name.to_string(),
        arguments,
    };
    let source = ["def test_ready():", "    assert 2 + 2 == 4", ""].join("\n");
    let outputs = VecDeque::from(vec![
        ModelOutput::ToolCalls(vec![call(
            "plan",
            "verification_plan",
            serde_json::json!({
                "plan": {
                    "plan_id": "real-tool-chain",
                    "requirements": [{
                        "requirement_id": "check",
                        "covers_requirement_ids": ["user-request:创建并验证测试"],
                        "validator_id": "workspace-command-success-v1",
                        "validator_version": "1",
                        "scope": {"kind":"workspace_paths","relative_paths":["test_check.py"]},
                        "arguments": {"command":command},
                        "required":true,
                        "resources": {"cpu_slots":1,"memory_mb":16,"exclusive_workspace":false,"timeout_ms":10000}
                    }]
                }
            }),
        )]),
        ModelOutput::ToolCalls(vec![call(
            "write",
            "write_file",
            serde_json::json!({"path":"test_check.py","content":source}),
        )]),
        ModelOutput::ToolCalls(vec![call(
            "test",
            "run_command",
            serde_json::json!({"command":command}),
        )]),
        ModelOutput::Text("测试通过，提交候选版本。".to_string()),
        ModelOutput::Text(
            serde_json::json!({
                "status":"done","summary":"独立评审通过",
                "review_result":{
                    "verdict":"approved",
                    "reviewed_requirement_ids":["check","user-request:创建并验证测试"],
                    "findings":[]
                },
                "evidence":[{"source":"test_check.py","note":"检查完整源码快照及宿主行为验证证据"}],
                "open_issues":[]
            })
            .to_string(),
        ),
    ]);
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider {
            outputs: Mutex::new(outputs),
        }),
        ToolRegistry::new(),
        Policy::new(workspace.path()),
        AgentConfig {
            max_turns: 8,
            ..Default::default()
        },
    );
    let mut session = Session::new(workspace.path(), "scripted-tool-chain", None);
    let outcome = agent
        .run_turn(
            &mut session,
            request,
            &crate::permissions::AutoApprover { allow: true },
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("real tool chain should complete");
    assert_eq!(
        outcome.completion_status,
        owo_agent_protocol::CompletionStatusV1::Accepted
    );
    let receipt = outcome
        .events
        .iter()
        .find_map(|event| match event {
            TurnEvent::ToolResult {
                tool,
                command_receipt: Some(receipt),
                ..
            } if tool == "run_command" => Some(receipt),
            _ => None,
        })
        .expect("real command must emit a host receipt");
    assert_eq!(receipt.exit_code, 0);
    assert!(receipt.workspace_hashes_complete);
    assert_eq!(receipt.workspace_hashes_before, receipt.workspace_hashes);
    assert_eq!(
        receipt.workspace_hashes.get("test_check.py"),
        Some(&Some(crate::CasStore::hash_of(source.as_bytes())))
    );
    assert!(session.validation_receipts.iter().any(|receipt| {
        receipt.validator_id == "workspace-independent-review-v1"
            && receipt.verdict == crate::plan::ValidationVerdictV1::Passed
    }));
    assert!(session
        .execution_receipts
        .iter()
        .all(|receipt| receipt.status == "accepted"));
}

#[test]
fn navigation_command_receipt_preserves_metadata_without_source_test_claim() {
    let workspace = tempfile::tempdir().unwrap();
    let session = Session::new(workspace.path(), "test", None);
    let outcome = Ok(serde_json::json!({
        "command": "git status", "exit_code": 0, "duration_ms": 12, "stdout": "clean"
    }));
    let receipt = command_execution_receipt("run_command", &outcome, &session, None).unwrap();
    assert_eq!(receipt.exit_code, 0);
    assert_eq!(receipt.duration_ms, Some(12));
    assert_eq!(
        receipt.command_sha256,
        crate::CasStore::hash_of(b"git status")
    );
    assert!(receipt.validator_id.is_none());
    assert!(!receipt.workspace_hashes_complete);
    assert!(receipt.workspace_hashes_before.is_empty());
    assert!(receipt.workspace_hashes.is_empty());
}

#[test]
fn behavior_command_without_before_snapshot_cannot_invent_verified_source() {
    let workspace = tempfile::tempdir().unwrap();
    let session = Session::new(workspace.path(), "test", None);
    let outcome = Ok(serde_json::json!({
        "command": "cargo test", "exit_code": 0, "duration_ms": 12
    }));
    let receipt = command_execution_receipt("run_command", &outcome, &session, None).unwrap();
    assert_eq!(
        receipt.validator_id.as_deref(),
        Some("workspace-command-success-v1")
    );
    assert!(!receipt.workspace_hashes_complete);
    assert!(receipt.workspace_hashes_before.is_empty());
    assert!(receipt.workspace_hashes.is_empty());
}

#[tokio::test]
async fn readonly_request_cannot_write_or_relax_a_parent_and_does_not_affect_next_turn() {
    let workspace = tempfile::tempdir().unwrap();
    let write = |id: &str| {
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: id.into(),
            name: "write_file".into(),
            arguments: serde_json::json!({ "path": "scope-fixture.txt", "content": "fixture" }),
        }])
    };
    let outputs = VecDeque::from(vec![
        write("readonly"),
        ModelOutput::Text("readonly finished".into()),
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "normal-plan".into(),
            name: "verification_plan".into(),
            arguments: serde_json::json!({"plan": {
                "plan_id":"normal-scope", "requirements":[{
                    "requirement_id":"scope-file", "covers_requirement_ids":["user-request:normal write"],
                    "validator_id":"workspace-file-exists-v1", "validator_version":"1",
                    "scope":{"kind":"workspace_paths","relative_paths":["scope-fixture.txt"]},
                    "arguments":{}, "required":true,
                    "resources":{"cpu_slots":1,"memory_mb":16,"exclusive_workspace":false,"timeout_ms":10000}
                }]
            }}),
        }]),
        write("normal"),
        ModelOutput::Text("normal finished".into()),
        write("parent-readonly"),
        ModelOutput::Text("parent restriction retained".into()),
    ]);
    let agent = Agent::new(
        Arc::new(ScriptedTestProvider {
            outputs: Mutex::new(outputs),
        }),
        ToolRegistry::new(),
        Policy::new(workspace.path()),
        AgentConfig::default(),
    );
    let mut session = Session::new(workspace.path(), "fixture-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let abort = AtomicBool::new(false);
    agent
        .run_turn_with_images_constrained(
            &mut session,
            "read only",
            &[],
            &approver,
            None,
            &abort,
            &mut |_| {},
            true,
        )
        .await
        .unwrap();
    assert!(!workspace.path().join("scope-fixture.txt").exists());
    assert_eq!(
        agent.policy().profile(),
        crate::permissions::PermissionProfile::Workspace
    );
    agent
        .run_turn_with_images_constrained(
            &mut session,
            "normal write",
            &[],
            &approver,
            None,
            &abort,
            &mut |_| {},
            false,
        )
        .await
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(workspace.path().join("scope-fixture.txt")).unwrap(),
        "fixture"
    );
    std::fs::remove_file(workspace.path().join("scope-fixture.txt")).unwrap();
    agent
        .policy()
        .set_profile(crate::permissions::PermissionProfile::ReadOnly);
    agent
        .run_turn_with_images_constrained(
            &mut session,
            "false must not widen the parent",
            &[],
            &approver,
            None,
            &abort,
            &mut |_| {},
            false,
        )
        .await
        .unwrap();
    assert!(!workspace.path().join("scope-fixture.txt").exists());
}

// ---------- 无进展强制收敛（no-progress forced convergence） ----------

struct RecordedModelRequest {
    messages: Vec<ChatMessage>,
    tool_names: Vec<String>,
}

struct RecordingScriptedProvider {
    outputs: Mutex<VecDeque<ModelOutput>>,
    requests: Mutex<Vec<RecordedModelRequest>>,
}

impl RecordingScriptedProvider {
    fn new(outputs: Vec<ModelOutput>) -> Arc<Self> {
        Arc::new(Self {
            outputs: Mutex::new(VecDeque::from(outputs)),
            requests: Mutex::new(Vec::new()),
        })
    }

    fn requests(&self) -> Vec<RecordedModelRequest> {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .map(|req| RecordedModelRequest {
                messages: req.messages.clone(),
                tool_names: req.tool_names.clone(),
            })
            .collect()
    }
}

#[async_trait::async_trait]
impl ModelProvider for RecordingScriptedProvider {
    async fn complete(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
    ) -> Result<ModelOutput, String> {
        self.requests.lock().unwrap().push(RecordedModelRequest {
            messages: messages.to_vec(),
            tool_names: tools.iter().map(|spec| spec.name.clone()).collect(),
        });
        self.outputs
            .lock()
            .unwrap()
            .pop_front()
            .ok_or_else(|| "脚本输出已耗尽".to_string())
    }
}

fn progress_messages(events: &[TurnEvent]) -> Vec<String> {
    events
        .iter()
        .filter_map(|event| match event {
            TurnEvent::Compaction { summary } if summary.starts_with("no_progress_nudge ") => {
                Some(summary.clone())
            }
            _ => None,
        })
        .collect()
}

fn read_probe_call(index: usize) -> ModelOutput {
    ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
        id: format!("read-{index}"),
        name: "probe_read".to_string(),
        arguments: serde_json::json!({ "path": format!("file-{index}.rs") }),
    }])
}

#[test]
fn no_progress_workspace_write_classification_excludes_non_workspace_and_commands() {
    let provider = RecordingScriptedProvider::new(Vec::new());
    let agent = Agent::new(
        provider,
        ToolRegistry::new(),
        Policy::new("."),
        AgentConfig::default(),
    );
    for write_tool in ["write_file", "edit_file", "multi_edit", "apply_patch"] {
        assert!(
            agent.is_workspace_write_progress_tool(write_tool),
            "{write_tool} 应计入工作区写入进展"
        );
    }
    for non_progress_tool in [
        "browser_screenshot",
        "browser_download_image",
        "run_command",
        "read_file",
        "grep",
        "search_files",
        "list_dir",
        "web_search",
        "web_fetch",
        "todo",
        "verification_plan",
    ] {
        assert!(
            !agent.is_workspace_write_progress_tool(non_progress_tool),
            "{non_progress_tool} 不得计入工作区写入进展"
        );
    }
}

#[tokio::test]
async fn no_progress_default_config_is_disabled() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_read",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let mut script: Vec<ModelOutput> = (0..10).map(read_probe_call).collect();
    script.push(ModelOutput::Text("默认关闭完成".to_string()));
    let provider = RecordingScriptedProvider::new(script);
    let agent = Agent::new(
        provider.clone(),
        registry,
        Policy::new("."),
        AgentConfig::default(),
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "只读调查多轮",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("默认配置下回合应正常结束");

    assert_eq!(outcome.final_text.as_deref(), Some("默认关闭完成"));
    assert!(
        progress_messages(&outcome.events).is_empty(),
        "默认关闭时不应发出任何 progress 催促事件"
    );
    assert!(
        session.messages.iter().all(|message| {
            let text = message.content.as_deref().unwrap_or_default();
            text != NO_PROGRESS_STAGE1_PROMPT && text != NO_PROGRESS_STAGE2_PROMPT
        }),
        "默认关闭时不应注入任何收敛提示"
    );
}

#[tokio::test]
async fn no_progress_stage1_injects_once_and_keeps_tools_usable() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_read",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let provider = RecordingScriptedProvider::new(vec![
        read_probe_call(0),
        read_probe_call(1),
        // 阶段一注入后的第 3 次模型调用：继续调用工具以验证工具仍然可用。
        read_probe_call(2),
        ModelOutput::Text("完成".to_string()),
    ]);
    let agent = Agent::new(
        provider.clone(),
        registry,
        Policy::new("."),
        AgentConfig {
            no_progress_turns: 2,
            no_progress_grace_turns: 8,
            ..Default::default()
        },
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "排查缺陷",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("回合应正常完成");

    assert_eq!(outcome.final_text.as_deref(), Some("完成"));
    assert_eq!(
        state.completed.lock().unwrap().len(),
        3,
        "阶段一催促后工具仍须可正常执行"
    );
    assert_eq!(
        progress_messages(&outcome.events),
        vec!["no_progress_nudge stage=1 model_calls=2 threshold=2".to_string()]
    );

    let requests = provider.requests();
    assert_eq!(requests.len(), 4);
    let count_stage1 = |messages: &[ChatMessage]| {
        messages
            .iter()
            .filter(|m| m.role == "user" && m.content.as_deref() == Some(NO_PROGRESS_STAGE1_PROMPT))
            .count()
    };
    assert_eq!(
        count_stage1(&requests[1].messages),
        0,
        "第 1 次无进展后不应提前注入"
    );
    assert_eq!(
        count_stage1(&requests[2].messages),
        1,
        "第 2 次无进展后应恰好注入 1 次阶段一提示"
    );
    assert_eq!(count_stage1(&requests[3].messages), 1, "阶段一不得重复注入");
    assert!(
        requests[2]
            .tool_names
            .iter()
            .any(|name| name == "probe_read"),
        "阶段一催促不得移除工具列表"
    );

    let audit = agent.audit_log();
    let audit_entries = audit.lock().unwrap();
    assert!(
        audit_entries
            .entries
            .iter()
            .any(|entry| entry.event == "no_progress_nudge"
                && entry.detail == "no_progress_nudge stage=1 model_calls=2 threshold=2"),
        "审计日志应记录 no_progress_nudge"
    );
}

#[tokio::test]
async fn no_progress_successful_write_resets_counter_and_stage() {
    let workspace = tempfile::tempdir().unwrap();
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_read",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let call = |id: &str, name: &str, arguments: serde_json::Value| crate::gateway::ToolCall {
        id: id.to_string(),
        name: name.to_string(),
        arguments,
    };
    let provider = RecordingScriptedProvider::new(vec![
        // 1) verification_plan（Read 类，不算写进展）→ 无进展计数 = 1
        ModelOutput::ToolCalls(vec![call(
            "plan",
            "verification_plan",
            serde_json::json!({
                "plan": {
                    "plan_id": "reset-progress",
                    "requirements": [{
                        "requirement_id": "readme-ok",
                        "covers_requirement_ids": ["user-request:写入 README"],
                        "validator_id": "workspace-file-contains-v1",
                        "validator_version": "1",
                        "scope": {
                            "kind": "workspace_paths",
                            "relative_paths": ["README.md"]
                        },
                        "arguments": { "text": "fixed" },
                        "required": true,
                        "resources": {
                            "cpu_slots": 1,
                            "memory_mb": 16,
                            "exclusive_workspace": false,
                            "timeout_ms": 10000
                        }
                    }]
                }
            }),
        )]),
        // 2) 只读调用 → 无进展计数 = 2 → 触发阶段一
        read_probe_call(0),
        // 3) 成功 write_file → 重置计数与阶段
        ModelOutput::ToolCalls(vec![call(
            "write-1",
            "write_file",
            serde_json::json!({ "path": "README.md", "content": "fixed" }),
        )]),
        // 4) 写入后第 1 次只读 → 计数 = 1（不触发）
        read_probe_call(1),
        // 5) 写入后第 2 次只读 → 计数 = 2 → 应重新触发 stage=1（而非 stage=2）
        read_probe_call(2),
        ModelOutput::Text("已修复并写入 README".to_string()),
    ]);
    let agent = Agent::new(
        provider.clone(),
        registry,
        Policy::new(workspace.path()),
        AgentConfig {
            no_progress_turns: 2,
            no_progress_grace_turns: 2,
            ..Default::default()
        },
    );
    let mut session = Session::new(workspace.path(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "写入 README",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("回合应成功完成");

    assert_eq!(
        std::fs::read_to_string(workspace.path().join("README.md")).unwrap(),
        "fixed"
    );
    assert_eq!(
        progress_messages(&outcome.events),
        vec![
            "no_progress_nudge stage=1 model_calls=2 threshold=2".to_string(),
            "no_progress_nudge stage=1 model_calls=2 threshold=2".to_string(),
        ],
        "成功写入后必须重置计数与阶段：再次达到 N 时应重新触发 stage=1，而非 stage=2"
    );
}

#[tokio::test]
async fn no_progress_failed_denied_and_non_workspace_writes_do_not_count() {
    let workspace = tempfile::tempdir().unwrap();
    let call = |id: &str, name: &str, arguments: serde_json::Value| crate::gateway::ToolCall {
        id: id.to_string(),
        name: name.to_string(),
        arguments,
    };

    // 子场景 A：审批拒绝的 write_file 不算进展。
    {
        let provider = RecordingScriptedProvider::new(vec![
            ModelOutput::ToolCalls(vec![call(
                "deny-1",
                "write_file",
                serde_json::json!({ "path": "a.txt", "content": "one" }),
            )]),
            ModelOutput::ToolCalls(vec![call(
                "deny-2",
                "write_file",
                serde_json::json!({ "path": "b.txt", "content": "two" }),
            )]),
            ModelOutput::Text("被拒后结束".to_string()),
        ]);
        let agent = Agent::new(
            provider,
            ToolRegistry::new(),
            Policy::new(workspace.path()),
            AgentConfig {
                subagent_depth: 1,
                no_progress_turns: 2,
                no_progress_grace_turns: 2,
                ..Default::default()
            },
        );
        let mut session = Session::new(workspace.path(), "test-model", None);
        let deny_all = crate::permissions::AutoApprover { allow: false };
        let outcome = agent
            .run_turn(
                &mut session,
                "尝试写入",
                &deny_all,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .expect("拒绝后回合应正常结束");
        assert_eq!(
            progress_messages(&outcome.events),
            vec!["no_progress_nudge stage=1 model_calls=2 threshold=2".to_string()],
            "被拒绝的 write_file 不得计入进展"
        );
    }

    // 子场景 B：失败的 edit_file、成功的 browser_screenshot（Write 类但非工作区源码修改）、
    // 以及成功的 run_command 均不得计入进展。
    {
        let state = ProbeState::new();
        let mut registry = ToolRegistry::new();
        registry.register(ProbeTool {
            label: "browser_screenshot",
            delay_ms: 0,
            class: EffectClass::Write,
            host_verified: false,
            state: Arc::clone(&state),
        });
        registry.register(ProbeTool {
            label: "run_command",
            delay_ms: 0,
            class: EffectClass::Execute,
            host_verified: false,
            state: Arc::clone(&state),
        });
        let provider = RecordingScriptedProvider::new(vec![
            // 1) 失败的 edit_file（目标文件不存在）→ 计数 = 1
            ModelOutput::ToolCalls(vec![call(
                "fail-edit-1",
                "edit_file",
                serde_json::json!({
                    "path": "missing.rs",
                    "old_string": "old",
                    "new_string": "new"
                }),
            )]),
            // 2) 成功的 browser_screenshot（排除项）→ 计数 = 2 → stage=1
            ModelOutput::ToolCalls(vec![call(
                "shot-1",
                "browser_screenshot",
                serde_json::json!({ "path": "shot.png" }),
            )]),
            // 3) 成功的 run_command（永不计入进展）→ 计数 = 3
            ModelOutput::ToolCalls(vec![call(
                "cmd-1",
                "run_command",
                serde_json::json!({ "command": "echo hi" }),
            )]),
            // 4) 再次失败的 edit_file → 计数 = 4 → stage=2
            ModelOutput::ToolCalls(vec![call(
                "fail-edit-2",
                "edit_file",
                serde_json::json!({
                    "path": "missing2.rs",
                    "old_string": "a",
                    "new_string": "b"
                }),
            )]),
            ModelOutput::Text("结束".to_string()),
        ]);
        let agent = Agent::new(
            provider,
            registry,
            Policy::new(workspace.path()),
            AgentConfig {
                subagent_depth: 1,
                no_progress_turns: 2,
                no_progress_grace_turns: 2,
                ..Default::default()
            },
        );
        let mut session = Session::new(workspace.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "复现并修改",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .expect("回合应正常结束");
        assert_eq!(
            progress_messages(&outcome.events),
            vec![
                "no_progress_nudge stage=1 model_calls=2 threshold=2".to_string(),
                "no_progress_nudge stage=2 model_calls=4 threshold=4 grace=2".to_string(),
            ],
            "失败写入、browser_screenshot 与 run_command 均不得重置无进展计数"
        );
    }
}

#[tokio::test]
async fn no_progress_stage2_fires_after_grace_and_stops_further_nudges() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_read",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let mut script: Vec<ModelOutput> = (0..6).map(read_probe_call).collect();
    script.push(ModelOutput::Text("最终收敛".to_string()));
    let provider = RecordingScriptedProvider::new(script);
    let agent = Agent::new(
        provider.clone(),
        registry,
        Policy::new("."),
        AgentConfig {
            no_progress_turns: 2,
            no_progress_grace_turns: 2,
            ..Default::default()
        },
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "长调查",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("回合应正常完成");

    assert_eq!(outcome.final_text.as_deref(), Some("最终收敛"));
    assert_eq!(
        state.completed.lock().unwrap().len(),
        6,
        "阶段一和阶段二催促后工具均须保持可用"
    );
    assert_eq!(
        progress_messages(&outcome.events),
        vec![
            "no_progress_nudge stage=1 model_calls=2 threshold=2".to_string(),
            "no_progress_nudge stage=2 model_calls=4 threshold=4 grace=2".to_string(),
        ],
        "阶段二后本回合不得继续追加催促"
    );

    let requests = provider.requests();
    assert_eq!(requests.len(), 7);
    let count_stage2 = |messages: &[ChatMessage]| {
        messages
            .iter()
            .filter(|m| m.role == "user" && m.content.as_deref() == Some(NO_PROGRESS_STAGE2_PROMPT))
            .count()
    };
    assert_eq!(
        count_stage2(&requests[3].messages),
        0,
        "宽限未满前不应触发阶段二"
    );
    assert_eq!(
        count_stage2(&requests[4].messages),
        1,
        "达到 N+M 后应恰好注入 1 次阶段二强提醒"
    );
    assert_eq!(
        count_stage2(&requests[6].messages),
        1,
        "阶段二之后不再追加新提示"
    );
    assert!(
        requests[4]
            .tool_names
            .iter()
            .any(|name| name == "probe_read"),
        "阶段二强提醒同样不得禁用工具"
    );
}

#[tokio::test]
async fn no_progress_stage2_disabled_when_grace_is_zero() {
    let state = ProbeState::new();
    let mut registry = ToolRegistry::new();
    registry.register(ProbeTool {
        label: "probe_read",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let mut script: Vec<ModelOutput> = (0..5).map(read_probe_call).collect();
    script.push(ModelOutput::Text("完成".to_string()));
    let provider = RecordingScriptedProvider::new(script);
    let agent = Agent::new(
        provider,
        registry,
        Policy::new("."),
        AgentConfig {
            no_progress_turns: 2,
            no_progress_grace_turns: 0,
            ..Default::default()
        },
    );
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "仅阶段一",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("回合应正常完成");

    assert_eq!(
        progress_messages(&outcome.events),
        vec!["no_progress_nudge stage=1 model_calls=2 threshold=2".to_string()],
        "grace=0 时仅触发阶段一，不触发阶段二"
    );
}

#[tokio::test]
async fn invalid_tool_args_recovery_feeds_error_back_and_caps_per_turn() {
    let malformed = || {
        ModelOutput::ToolCalls(vec![crate::gateway::malformed_tool_call(
            "call-bad".to_string(),
            "read_file".to_string(),
            "模型返回的工具 read_file 参数不是有效 JSON：expected `,` or `}`".to_string(),
            "{\"path\": \"a.py\" broken}",
        )])
    };

    // Default (recovery off): malformed sentinel aborts turn with Gateway error.
    {
        let provider = RecordingScriptedProvider::new(vec![malformed()]);
        let agent = Agent::new(
            provider,
            ToolRegistry::new(),
            Policy::new("."),
            AgentConfig::default(),
        );
        let mut session = Session::new(std::env::temp_dir(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let err = agent
            .run_turn(
                &mut session,
                "读文件",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .expect_err("default mode must abort on malformed tool args");
        assert!(matches!(err, AgentError::Gateway(msg) if msg.contains("不是有效 JSON")));
    }

    // Opt-in (recovery on, max=2): feeds tool error back and lets model succeed.
    {
        let provider = RecordingScriptedProvider::new(vec![
            malformed(),
            malformed(),
            ModelOutput::Text("已修正并完成".to_string()),
        ]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new("."),
            AgentConfig {
                recover_invalid_tool_args: true,
                max_invalid_tool_arg_recoveries: 2,
                ..Default::default()
            },
        );
        let mut session = Session::new(std::env::temp_dir(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "读文件",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .expect("opt-in recovery should allow model to self-correct within limit");
        assert_eq!(outcome.final_text.as_deref(), Some("已修正并完成"));
        let requests = provider.requests();
        assert_eq!(requests.len(), 3);
        let tool_feedback = requests[1]
            .messages
            .iter()
            .find(|m| m.role == "tool")
            .and_then(|m| m.content.as_deref())
            .unwrap_or_default();
        assert!(
            tool_feedback.contains("tool/invalid_arguments_json"),
            "{tool_feedback}"
        );
        assert!(tool_feedback.contains("不是有效 JSON"), "{tool_feedback}");
    }

    // Opt-in exceeding max recoveries per turn (3rd malformed when max=2): aborts turn.
    {
        let provider = RecordingScriptedProvider::new(vec![malformed(), malformed(), malformed()]);
        let agent = Agent::new(
            provider,
            ToolRegistry::new(),
            Policy::new("."),
            AgentConfig {
                recover_invalid_tool_args: true,
                max_invalid_tool_arg_recoveries: 2,
                ..Default::default()
            },
        );
        let mut session = Session::new(std::env::temp_dir(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let err = agent
            .run_turn(
                &mut session,
                "读文件",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .expect_err("exceeding max malformed recoveries must stop the turn");
        assert!(matches!(err, AgentError::Gateway(msg) if msg.contains("不是有效 JSON")));
    }
}

#[test]
fn age_command_outputs_compresses_stale_and_preserves_recent_and_cas() {
    let huge_stdout = format!("HEAD_MARKER_{}_TAIL_MARKER", "x".repeat(5_000));
    let cmd_json = serde_json::json!({
        "command": "python dump.py",
        "exit_code": 0,
        "duration_ms": 120,
        "stdout": huge_stdout,
        "stderr": ""
    })
    .to_string();
    let grep_json = serde_json::json!({
        "pattern": "foo",
        "matches": (0..60).map(|i| format!("src/file_{i}.rs:10:{}", "y".repeat(60))).collect::<Vec<_>>()
    })
    .to_string();
    let list_json = serde_json::json!({
        "path": ".",
        "entries": (0..60).map(|i| format!("entry_{i}_{}", "z".repeat(60))).collect::<Vec<_>>()
    })
    .to_string();
    let cas_json = serde_json::json!({
        "artifact": {
            "ref": "sha256-keep",
            "preview": "p".repeat(3_000)
        }
    })
    .to_string();
    let recent_cmd_json = cmd_json.clone();

    let mut messages = vec![
        ChatMessage::assistant_tool_calls(vec![
            crate::gateway::ToolCall {
                id: "c1".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "python dump.py"}),
            },
            crate::gateway::ToolCall {
                id: "c2".into(),
                name: "grep".into(),
                arguments: serde_json::json!({"pattern": "foo"}),
            },
            crate::gateway::ToolCall {
                id: "c3".into(),
                name: "list_dir".into(),
                arguments: serde_json::json!({"path": "."}),
            },
            crate::gateway::ToolCall {
                id: "c4".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "cas"}),
            },
            crate::gateway::ToolCall {
                id: "c5".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "recent"}),
            },
        ]),
        ChatMessage::tool("c1".into(), cmd_json.clone()),
        ChatMessage::tool("c2".into(), grep_json.clone()),
        ChatMessage::tool("c3".into(), list_json.clone()),
        ChatMessage::tool("c4".into(), cas_json.clone()),
        ChatMessage::tool("c5".into(), recent_cmd_json.clone()),
    ];

    // Keep only the most recent 1 tool result intact; age older run_command/grep/list_dir.
    age_old_command_observations(&mut messages, 1, 2_000);

    let aged_cmd: serde_json::Value =
        serde_json::from_str(messages[1].content.as_deref().unwrap()).unwrap();
    assert_eq!(aged_cmd["aged"], true);
    assert_eq!(aged_cmd["command"], "python dump.py");
    assert_eq!(aged_cmd["exit_code"], 0);
    let stdout = aged_cmd["stdout"].as_str().unwrap();
    assert!(stdout.contains("HEAD_MARKER"));
    assert!(stdout.contains("TAIL_MARKER"));
    assert!(stdout.chars().count() < huge_stdout.chars().count());

    let aged_grep: serde_json::Value =
        serde_json::from_str(messages[2].content.as_deref().unwrap()).unwrap();
    assert_eq!(aged_grep["aged"], true);
    assert_eq!(aged_grep["pattern"], "foo");
    assert!(aged_grep["omitted_items"].as_u64().unwrap() > 0);

    let aged_list: serde_json::Value =
        serde_json::from_str(messages[3].content.as_deref().unwrap()).unwrap();
    assert_eq!(aged_list["aged"], true);
    assert_eq!(aged_list["path"], ".");
    assert!(aged_list["omitted_items"].as_u64().unwrap() > 0);

    // CAS artifact envelope must NEVER be corrupted.
    assert_eq!(messages[4].content.as_deref(), Some(cas_json.as_str()));
    // Most recent tool result must remain verbatim.
    assert_eq!(
        messages[5].content.as_deref(),
        Some(recent_cmd_json.as_str())
    );
}

#[test]
fn hide_interactive_tools_default_visible_and_opt_in_hides_ask_user() {
    let provider = RecordingScriptedProvider::new(Vec::new());
    let default_agent = Agent::new(
        provider.clone(),
        ToolRegistry::new(),
        Policy::new("."),
        AgentConfig::default(),
    );
    assert!(
        default_agent
            .visible_tool_specs()
            .iter()
            .any(|spec| spec.name == "ask_user"),
        "default config must keep ask_user visible"
    );

    let headless_agent = Agent::new(
        provider,
        ToolRegistry::new(),
        Policy::new("."),
        AgentConfig {
            hide_interactive_tools: true,
            ..Default::default()
        },
    );
    let names: Vec<String> = headless_agent
        .visible_tool_specs()
        .into_iter()
        .map(|spec| spec.name)
        .collect();
    assert!(!names.iter().any(|name| name == "ask_user"));
    assert!(names.iter().any(|name| name == "read_file"));
    assert!(names.iter().any(|name| name == "run_command"));
}

#[tokio::test]
async fn no_progress_fs_changes_and_rejected_verification_plan_opt_in() {
    struct FakeRunCommandWriter;
    #[async_trait::async_trait]
    impl crate::tools::Tool for FakeRunCommandWriter {
        fn spec(&self) -> crate::tools::ToolSpec {
            crate::tools::ToolSpec {
                name: "run_command".into(),
                description: "fake command".into(),
                input_schema: serde_json::json!({
                    "type": "object",
                    "properties": {"create": {"type": "string"}},
                    "required": ["create"]
                }),
                effect: None,
            }
        }
        async fn run(
            &self,
            ctx: &mut crate::tools::ToolContext<'_>,
            args: serde_json::Value,
        ) -> Result<serde_json::Value, String> {
            let name = args["create"].as_str().unwrap();
            std::fs::write(ctx.workspace.join(name), "generated output").unwrap();
            Ok(serde_json::json!({"command": "python gen.py", "exit_code": 0}))
        }
    }

    let make_calls = || {
        vec![
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "cmd-1".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"create": "out1.xlsx"}),
            }]),
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "cmd-2".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"create": "out2.xlsx"}),
            }]),
            ModelOutput::Text("done".into()),
        ]
    };

    // Default (`no_progress_count_fs_changes: false`): run_command writes do NOT count -> nudge fires.
    {
        let ws = tempfile::tempdir().unwrap();
        let mut registry = ToolRegistry::empty();
        registry.register(FakeRunCommandWriter);
        let provider = RecordingScriptedProvider::new(make_calls());
        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                no_progress_turns: 2,
                no_progress_grace_turns: 8,
                no_progress_count_fs_changes: false,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "generate files",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(progress_messages(&outcome.events).len(), 1);
    }

    // Opt-in (`no_progress_count_fs_changes: true`): run_command FS writes count -> no nudge.
    {
        let ws = tempfile::tempdir().unwrap();
        let mut registry = ToolRegistry::empty();
        registry.register(FakeRunCommandWriter);
        let provider = RecordingScriptedProvider::new(make_calls());
        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                no_progress_turns: 2,
                no_progress_grace_turns: 8,
                no_progress_count_fs_changes: true,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "generate files",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert!(
            progress_messages(&outcome.events).is_empty(),
            "successful run_command modifying workspace files must reset no-progress counter"
        );
    }

    // Rejected-only verification_plan calls: default increments counter, opt-in skips increment.
    let bad_vp_script = || {
        vec![
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "vp-1".into(),
                name: "verification_plan".into(),
                arguments: serde_json::json!({"plan": {}}),
            }]),
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "vp-2".into(),
                name: "verification_plan".into(),
                arguments: serde_json::json!({"plan": {"plan_id": ""}}),
            }]),
            ModelOutput::Text("done".into()),
        ]
    };
    for (opt_in, expected_nudges) in [(false, 1usize), (true, 0usize)] {
        let ws = tempfile::tempdir().unwrap();
        let provider = RecordingScriptedProvider::new(bad_vp_script());
        let agent = Agent::new(
            provider,
            ToolRegistry::new(),
            Policy::new(ws.path()),
            AgentConfig {
                no_progress_turns: 2,
                no_progress_grace_turns: 8,
                no_progress_count_fs_changes: opt_in,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "fix bug",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(
            progress_messages(&outcome.events).len(),
            expected_nudges,
            "opt_in={opt_in}"
        );
    }
}

#[tokio::test]
async fn empty_reply_keep_tools_default_forbids_and_opt_in_keeps_on_first_only() {
    // Default (`empty_reply_keep_tools: false`): 1st empty reply sends forbid-tools prompt.
    {
        let provider = RecordingScriptedProvider::new(vec![
            ModelOutput::Text(String::new()),
            ModelOutput::Text("recovered".into()),
        ]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new("."),
            AgentConfig::default(),
        );
        let mut session = Session::new(std::env::temp_dir(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "task",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(outcome.final_text.as_deref(), Some("recovered"));
        let requests = provider.requests();
        assert_eq!(
            requests[1]
                .messages
                .last()
                .and_then(|m| m.content.as_deref()),
            Some(EMPTY_REPLY_RETRY_PROMPT)
        );
    }

    // Opt-in (`empty_reply_keep_tools: true`): 1st empty keeps tools; 2nd empty forbids tools.
    {
        let provider = RecordingScriptedProvider::new(vec![
            ModelOutput::Text(String::new()),
            ModelOutput::Text(String::new()),
            ModelOutput::Text("final".into()),
        ]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new("."),
            AgentConfig {
                empty_reply_keep_tools: true,
                ..Default::default()
            },
        );
        let mut session = Session::new(std::env::temp_dir(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "task",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(outcome.final_text.as_deref(), Some("final"));
        let requests = provider.requests();
        assert_eq!(requests.len(), 3);
        let first_retry = requests[1]
            .messages
            .last()
            .and_then(|m| m.content.as_deref());
        assert_eq!(first_retry, Some(EMPTY_REPLY_KEEP_TOOLS_PROMPT));
        assert!(!first_retry.unwrap().contains("不要再调用工具"));
        assert_eq!(
            requests[2]
                .messages
                .last()
                .and_then(|m| m.content.as_deref()),
            Some(EMPTY_REPLY_RETRY_PROMPT)
        );
    }

    // Opt-in on last turn (`max_turns: 2`): even 1st empty reply uses forbid-tools prompt.
    {
        let provider = RecordingScriptedProvider::new(vec![
            ModelOutput::Text(String::new()),
            ModelOutput::Text("final-last".into()),
        ]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new("."),
            AgentConfig {
                max_turns: 2,
                empty_reply_keep_tools: true,
                ..Default::default()
            },
        );
        let mut session = Session::new(std::env::temp_dir(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "task",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(outcome.final_text.as_deref(), Some("final-last"));
        let requests = provider.requests();
        assert_eq!(
            requests[1]
                .messages
                .last()
                .and_then(|m| m.content.as_deref()),
            Some(EMPTY_REPLY_RETRY_PROMPT)
        );
    }
}

#[tokio::test]
async fn gap_p2_prompt_v2_and_env_bootstrap_default_off_and_preserve_static_prefix() {
    let workspace = std::env::temp_dir().join(format!("owo-gap-prompt-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(workspace.join("src")).unwrap();
    std::fs::write(workspace.join("src/app.py"), "print('hi')\n").unwrap();
    std::fs::write(workspace.join("settings.json"), "{}").unwrap();

    // Default OFF: exact legacy build_system_prompt and no bootstrap snapshot.
    {
        let provider = RecordingScriptedProvider::new(vec![ModelOutput::Text("ok".into())]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new(&workspace),
            AgentConfig::default(),
        );
        let mut session = Session::new(&workspace, "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        agent
            .run_turn(
                &mut session,
                "hello",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        let reqs = provider.requests();
        let sys = reqs[0].messages[0].content.as_deref().unwrap_or_default();
        assert_eq!(sys, build_system_prompt(None, ""));
        assert!(!sys.contains("## 工作区环境快照"));
    }

    // Opt-in ON: prompt_v2 + env_bootstrap + verification_mode=off omits verification_plan guidance
    // and places bootstrap AFTER the static prompt prefix.
    {
        let provider = RecordingScriptedProvider::new(vec![ModelOutput::Text("ok".into())]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new(&workspace),
            AgentConfig {
                prompt_v2: true,
                env_bootstrap: true,
                verification_mode: VerificationMode::Off,
                ..Default::default()
            },
        );
        let mut session = Session::new(&workspace, "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        agent
            .run_turn(
                &mut session,
                "hello",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        let reqs = provider.requests();
        let sys = reqs[0].messages[0].content.as_deref().unwrap_or_default();
        let static_prefix = build_system_prompt_v2(None, "", PromptVerificationGuidance::Off);
        assert!(
            sys.starts_with(&static_prefix),
            "环境快照必须位于静态前缀之后"
        );
        assert!(sys.contains("## 工作区环境快照"));
        assert!(sys.contains("src/"));
        assert!(!sys.contains("settings.json"));
        assert!(!sys.contains("verification_plan"));
    }

    let _ = std::fs::remove_dir_all(&workspace);
}

#[tokio::test]
async fn gap_p2_tool_profile_and_disable_tools_prune_schema_and_reject_calls() {
    let provider = RecordingScriptedProvider::new(vec![ModelOutput::Text("done".into())]);

    // Default Full keeps all builtin tools.
    let full_agent = Agent::new(
        provider.clone(),
        ToolRegistry::new(),
        Policy::new("."),
        AgentConfig::default(),
    );
    let full_specs = full_agent.visible_tool_specs();
    let full_names: Vec<String> = full_specs.iter().map(|s| s.name.clone()).collect();
    let full_bytes: usize = full_specs
        .iter()
        .map(|s| s.description.len() + s.input_schema.to_string().len())
        .sum();
    assert!(full_names.contains(&"generate_image".to_string()));
    assert!(full_names.contains(&"subagent".to_string()));
    assert!(full_names.contains(&"todo".to_string()));
    assert!(full_names.contains(&"verification_plan".to_string()));

    // Coding profile hides 10 unused tools and keeps all code + office essentials.
    let coding_agent = Agent::new(
        provider.clone(),
        ToolRegistry::new(),
        Policy::new("."),
        AgentConfig {
            tool_profile: ToolProfile::Coding,
            ..Default::default()
        },
    );
    let coding_specs = coding_agent.visible_tool_specs();
    let coding_names: Vec<String> = coding_specs.iter().map(|s| s.name.clone()).collect();
    let coding_bytes: usize = coding_specs
        .iter()
        .map(|s| s.description.len() + s.input_schema.to_string().len())
        .sum();
    for hidden in CODING_PROFILE_HIDDEN_TOOLS {
        assert!(
            !coding_names.iter().any(|n| n == hidden),
            "coding profile should hide {hidden}"
        );
    }
    for kept in [
        "read_file",
        "write_file",
        "edit_file",
        "multi_edit",
        "apply_patch",
        "list_dir",
        "search_files",
        "grep",
        "read_artifact",
        "run_command",
        "web_fetch",
        "web_search",
    ] {
        assert!(
            coding_names.iter().any(|n| n == kept),
            "coding profile must keep {kept}"
        );
    }
    assert!(
        coding_bytes < full_bytes,
        "coding schema bytes ({coding_bytes}) should shrink vs full ({full_bytes})"
    );

    // Minimal profile retains only the 9 core tools.
    let minimal_agent = Agent::new(
        provider.clone(),
        ToolRegistry::new(),
        Policy::new("."),
        AgentConfig {
            tool_profile: ToolProfile::Minimal,
            ..Default::default()
        },
    );
    let minimal_names: std::collections::BTreeSet<String> = minimal_agent
        .visible_tool_specs()
        .into_iter()
        .map(|s| s.name)
        .collect();
    let expected_minimal: std::collections::BTreeSet<String> = MINIMAL_PROFILE_ALLOWED_TOOLS
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    assert_eq!(minimal_names, expected_minimal);

    // OWO_AGENT_DISABLE_TOOLS hides and rejects named tools at execution time.
    let reject_provider = RecordingScriptedProvider::new(vec![
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "c1".into(),
            name: "todo".into(),
            arguments: serde_json::json!({"action": "list"}),
        }]),
        ModelOutput::Text("handled".into()),
    ]);
    let disabled_agent = Agent::new(
        reject_provider.clone(),
        ToolRegistry::new(),
        Policy::new("."),
        AgentConfig {
            disable_tools: vec!["todo".to_string()],
            ..Default::default()
        },
    );
    assert!(!disabled_agent
        .visible_tool_specs()
        .iter()
        .any(|s| s.name == "todo"));
    let mut session = Session::new(std::env::temp_dir(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = disabled_agent
        .run_turn(
            &mut session,
            "check todo",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap();
    assert_eq!(outcome.final_text.as_deref(), Some("handled"));
    let reqs = reject_provider.requests();
    let tool_msg = reqs[1]
        .messages
        .iter()
        .find(|m| m.role == "tool")
        .and_then(|m| m.content.as_deref())
        .unwrap_or_default();
    assert!(tool_msg.contains("不在本轮工具列表中"), "{tool_msg}");
}

#[tokio::test]
async fn gap_p2_verification_mode_strict_advisory_and_off_behave_as_designed() {
    let workspace = std::env::temp_dir().join(format!("owo-gap-verif-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&workspace).unwrap();

    let write_call = || {
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "w1".into(),
            name: "write_file".into(),
            arguments: serde_json::json!({"path": "out.txt", "content": "hello\n"}),
        }])
    };

    // Strict (default): pre-write blocked when no verification_plan is registered.
    {
        let provider =
            RecordingScriptedProvider::new(vec![write_call(), ModelOutput::Text("done".into())]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new(&workspace),
            AgentConfig::default(),
        );
        let mut session = Session::new(&workspace, "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let _ = agent
            .run_turn(
                &mut session,
                "创建 out.txt",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        let reqs = provider.requests();
        let tool_reply = reqs[1]
            .messages
            .iter()
            .find(|m| m.role == "tool")
            .and_then(|m| m.content.as_deref())
            .unwrap_or_default();
        assert!(
            tool_reply.contains("tool/verification_plan_required"),
            "{tool_reply}"
        );
        assert!(!workspace.join("out.txt").exists());
    }

    // Advisory: allows direct write without verification_plan and does not force retry loop.
    {
        let provider = RecordingScriptedProvider::new(vec![
            write_call(),
            ModelOutput::Text("wrote out.txt".into()),
        ]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new(&workspace),
            AgentConfig {
                verification_mode: VerificationMode::Advisory,
                ..Default::default()
            },
        );
        assert!(agent
            .visible_tool_specs()
            .iter()
            .any(|s| s.name == "verification_plan"));
        let mut session = Session::new(&workspace, "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "创建 out.txt",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(outcome.final_text.as_deref(), Some("wrote out.txt"));
        assert_eq!(
            provider.requests().len(),
            2,
            "advisory should not force retry"
        );
        assert!(workspace.join("out.txt").exists());
    }

    // Off: hides verification_plan, allows direct write, returns Accepted.
    std::fs::remove_file(workspace.join("out.txt")).unwrap();
    {
        let provider = RecordingScriptedProvider::new(vec![
            write_call(),
            ModelOutput::Text("wrote out.txt".into()),
        ]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new(&workspace),
            AgentConfig {
                verification_mode: VerificationMode::Off,
                ..Default::default()
            },
        );
        assert!(!agent
            .visible_tool_specs()
            .iter()
            .any(|s| s.name == "verification_plan"));
        let mut session = Session::new(&workspace, "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "创建 out.txt",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(
            outcome.completion_status,
            owo_agent_protocol::CompletionStatusV1::Accepted
        );
        assert!(workspace.join("out.txt").exists());
    }

    let _ = std::fs::remove_dir_all(&workspace);
}

#[test]
fn gap_p2_aging_policy_batched_preserves_prefix_and_on_pressure_waits_for_budget() {
    let make_read_pair = |idx: usize| -> (ChatMessage, ChatMessage) {
        let id = format!("r{idx}");
        let big = serde_json::json!({
            "path": format!("f{idx}.py"),
            "content": "a".repeat(5_000),
            "sha256": format!("sha256:{idx}"),
        })
        .to_string();
        (
            ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
                id: id.clone(),
                name: "read_file".into(),
                arguments: serde_json::json!({"path": format!("f{idx}.py")}),
            }]),
            ChatMessage::tool(id, big),
        )
    };

    // Batched stride=8: eligible 1..7 leave ALL prior read messages 100% byte-identical;
    // eligible == 8 ages all 8 in one batch, and eligible 9..15 stay byte-identical again.
    let mut messages = vec![
        ChatMessage::system("sys".into()),
        ChatMessage::user("u".into()),
    ];
    for i in 0..(AGED_READ_KEEP_RECENT + 1) {
        let (a, t) = make_read_pair(i);
        messages.push(a);
        messages.push(t);
    }
    let snapshot_before_stride: Vec<Option<String>> =
        messages.iter().map(|m| m.content.clone()).collect();
    // Simulate steps with eligible = 1..7 (calls_len = 1 -> keep_recent = 11)
    for step in 1..8 {
        let (a, t) = make_read_pair(AGED_READ_KEEP_RECENT + step);
        messages.push(a);
        messages.push(t);
        age_old_observations_with_policy(
            &mut messages,
            &[],
            1,
            false,
            AgingPolicy::Batched,
            8,
            60_000,
        );
        // Every initial message in the prefix must remain byte-for-byte unchanged!
        for (i, expected) in snapshot_before_stride.iter().enumerate() {
            assert_eq!(
                &messages[i].content, expected,
                "batched aging mutated prefix at eligible={step}, msg={i}"
            );
        }
    }
    // Step 8 pushes eligible to 8 -> triggers batch aging of indices 0..8!
    let (a, t) = make_read_pair(AGED_READ_KEEP_RECENT + 8);
    messages.push(a);
    messages.push(t);
    age_old_observations_with_policy(
        &mut messages,
        &[],
        1,
        false,
        AgingPolicy::Batched,
        8,
        60_000,
    );
    let first_tool_content = messages[3].content.as_deref().unwrap_or_default();
    assert!(
        first_tool_content.contains("\"aged\":true"),
        "stride=8 should batch-age the first 8 reads"
    );
    let snapshot_after_batch: Vec<Option<String>> =
        messages.iter().map(|m| m.content.clone()).collect();
    // Next turn (eligible = 9) must keep the already-aged prefix 100% unchanged!
    let (a2, t2) = make_read_pair(AGED_READ_KEEP_RECENT + 9);
    messages.push(a2);
    messages.push(t2);
    age_old_observations_with_policy(
        &mut messages,
        &[],
        1,
        false,
        AgingPolicy::Batched,
        8,
        60_000,
    );
    for (i, expected) in snapshot_after_batch.iter().enumerate() {
        assert_eq!(
            &messages[i].content, expected,
            "batched aging re-mutated already-aged prefix at eligible=9, msg={i}"
        );
    }

    // OnPressure: low budget usage -> zero aging; high budget usage (>=60%) -> ages.
    let mut low_msgs = vec![
        ChatMessage::system("sys".into()),
        ChatMessage::user("u".into()),
    ];
    for i in 0..(AGED_READ_KEEP_RECENT + 5) {
        let (a, t) = make_read_pair(i);
        low_msgs.push(a);
        low_msgs.push(t);
    }
    let before_low = low_msgs[3].content.clone();
    age_old_observations_with_policy(
        &mut low_msgs,
        &[],
        1,
        false,
        AgingPolicy::OnPressure,
        8,
        500_000,
    );
    assert_eq!(
        low_msgs[3].content, before_low,
        "low pressure must not mutate history"
    );
    age_old_observations_with_policy(
        &mut low_msgs,
        &[],
        1,
        false,
        AgingPolicy::OnPressure,
        8,
        1_000,
    );
    assert!(
        low_msgs[3]
            .content
            .as_deref()
            .unwrap_or_default()
            .contains("\"aged\":true"),
        "high pressure must trigger batch aging"
    );
}

#[tokio::test]
async fn gap_p2_compaction_v2_counts_tool_calls_and_preserves_original_user_task() {
    let tools = ToolRegistry::new().specs();
    let big_arg_msg = ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
        id: "call-1".into(),
        name: "write_file".into(),
        arguments: serde_json::json!({
            "path": "big.py",
            "content": "x = 1\n".repeat(400),
        }),
    }]);
    let msgs = vec![
        ChatMessage::system("sys".into()),
        ChatMessage::user("ORIGINAL_TASK_ANCHOR".into()),
        big_arg_msg,
    ];
    let v1_tokens = estimate_tokens(&msgs);
    let v2_tokens = estimate_tokens_with_tools(&msgs, &tools);
    assert!(
        v2_tokens > v1_tokens + 500,
        "v2 estimate ({v2_tokens}) must count tool_calls args + tool schemas vs v1 ({v1_tokens})"
    );

    // Compaction v2 keeps messages[0] + messages[1] and injects summary with role="user".
    let provider = RecordingScriptedProvider::new(vec![ModelOutput::Text(
        "1. 目标：修复 bug\n2. 已读：a.py".into(),
    )]);
    let agent = Agent::new(
        provider,
        ToolRegistry::new(),
        Policy::new("."),
        AgentConfig {
            compaction_v2: true,
            keep_recent: 2,
            token_budget: 2_000,
            ..Default::default()
        },
    );
    let mut history = vec![
        ChatMessage::system("SYSTEM_ANCHOR".into()),
        ChatMessage::user("ORIGINAL_USER_REQUIREMENT".into()),
        ChatMessage::assistant_text("step 1".into()),
        ChatMessage::user("follow 1".into()),
        ChatMessage::assistant_text("step 2".into()),
        ChatMessage::user("follow 2".into()),
        ChatMessage::assistant_text("recent a".into()),
        ChatMessage::user("recent u".into()),
    ];
    let summary = agent
        .maybe_compact_with_tools(&mut history, &[], &[], "sess-v2", true)
        .await
        .unwrap();
    assert!(summary.is_some());
    assert_eq!(history[0].role, "system");
    assert_eq!(history[0].content.as_deref(), Some("SYSTEM_ANCHOR"));
    assert_eq!(history[1].role, "user");
    assert_eq!(
        history[1].content.as_deref(),
        Some("ORIGINAL_USER_REQUIREMENT")
    );
    assert_eq!(
        history[2].role, "user",
        "v2 compaction summary must be injected as user role, not mid-history system"
    );
    assert!(history[2]
        .content
        .as_deref()
        .unwrap_or_default()
        .contains("上下文交接摘要"));

    // Oversized messages[1] (> token_budget / 3) falls back safely to keep_first=1.
    let giant_user = ChatMessage::user("大文本".repeat(2_000));
    let giant_history = vec![
        ChatMessage::system("sys".into()),
        giant_user,
        ChatMessage::assistant_text("a1".into()),
        ChatMessage::user("u2".into()),
        ChatMessage::assistant_text("a2".into()),
        ChatMessage::user("u3".into()),
        ChatMessage::assistant_text("a3".into()),
    ];
    let (keep_first, _) = compaction_split_v2(&giant_history, 2, 1_000).unwrap();
    assert_eq!(
        keep_first, 1,
        "oversized original prompt (> budget/3) must fall back to keep_first=1"
    );
}

#[tokio::test]
async fn gap_p2_max_tool_result_chars_and_dedup_reads_work_and_invalidate_on_edit() {
    let workspace = std::env::temp_dir().join(format!("owo-gap-dedup-{}", uuid::Uuid::new_v4()));
    let cas_dir = workspace.join(".cas");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::write(
        workspace.join("doc.txt"),
        format!("UNIQUE_HEADER\n{}", "hello world\n".repeat(200)),
    )
    .unwrap();

    let provider = RecordingScriptedProvider::new(vec![
        // 1st read: spills to CAS because max_tool_result_chars=500 < ~2400 chars
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "r1".into(),
            name: "read_file".into(),
            arguments: serde_json::json!({"path": "doc.txt", "offset": 1, "limit": 200}),
        }]),
        // 2nd identical read (unchanged file): deduplicated pointer!
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "r2".into(),
            name: "read_file".into(),
            arguments: serde_json::json!({"path": "doc.txt", "offset": 1, "limit": 200}),
        }]),
        // Edit file so sha256 changes (unique match!)
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "e1".into(),
            name: "edit_file".into(),
            arguments: serde_json::json!({"path": "doc.txt", "old_string": "UNIQUE_HEADER", "new_string": "HELLO_CHANGED"}),
        }]),
        // 3rd read after edit: fresh full content (not deduplicated)
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "r3".into(),
            name: "read_file".into(),
            arguments: serde_json::json!({"path": "doc.txt", "offset": 1, "limit": 200}),
        }]),
        // 4th identical read with force=true: bypasses dedup!
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "r4".into(),
            name: "read_file".into(),
            arguments: serde_json::json!({"path": "doc.txt", "offset": 1, "limit": 200, "force": true}),
        }]),
        ModelOutput::Text("done".into()),
    ]);

    let agent = Agent::new(
        provider.clone(),
        ToolRegistry::new(),
        Policy::new(&workspace),
        AgentConfig {
            verification_mode: VerificationMode::Off,
            max_tool_result_chars: 500,
            dedup_reads: true,
            ..Default::default()
        },
    )
    .with_artifact_store(Arc::new(crate::CasStore::new(cas_dir).unwrap()));

    let mut session = Session::new(&workspace, "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "inspect doc.txt",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap();
    assert_eq!(outcome.final_text.as_deref(), Some("done"));

    let reqs = provider.requests();
    let final_msgs = &reqs.last().unwrap().messages;
    let tool_msg = |id: &str| -> String {
        final_msgs
            .iter()
            .find(|m| m.role == "tool" && m.tool_call_id.as_deref() == Some(id))
            .and_then(|m| m.content.clone())
            .unwrap_or_default()
    };

    let r1 = tool_msg("r1");
    assert!(
        r1.contains("\"artifact\"") && r1.contains("\"ref\""),
        "r1 should spill to CAS under max_tool_result_chars=500: {r1}"
    );
    let r2 = tool_msg("r2");
    assert!(
        r2.contains("\"deduplicated\":true") && r2.contains("文件内容未变化"),
        "r2 should be deduplicated: {r2}"
    );
    let r3 = tool_msg("r3");
    assert!(
        !r3.contains("\"deduplicated\":true") && r3.contains("HELLO_CHANGED"),
        "r3 after file edit must return fresh content: {r3}"
    );
    let r4 = tool_msg("r4");
    assert!(
        !r4.contains("\"deduplicated\":true") && r4.contains("HELLO_CHANGED"),
        "r4 with force=true must bypass dedup: {r4}"
    );

    let _ = std::fs::remove_dir_all(&workspace);
}

#[tokio::test]
async fn ablation_p0_nudge_soft_default_legacy_and_opt_in_soft_prompts() {
    let make_calls = || {
        vec![
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "t1".into(),
                name: "list_dir".into(),
                arguments: serde_json::json!({"path": "."}),
            }]),
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "t2".into(),
                name: "list_dir".into(),
                arguments: serde_json::json!({"path": "."}),
            }]),
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "t3".into(),
                name: "list_dir".into(),
                arguments: serde_json::json!({"path": "."}),
            }]),
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "t4".into(),
                name: "list_dir".into(),
                arguments: serde_json::json!({"path": "."}),
            }]),
            ModelOutput::Text("done".into()),
        ]
    };

    for (nudge_soft, want_s1, want_s2) in [
        (false, NO_PROGRESS_STAGE1_PROMPT, NO_PROGRESS_STAGE2_PROMPT),
        (
            true,
            NO_PROGRESS_STAGE1_SOFT_PROMPT,
            NO_PROGRESS_STAGE2_SOFT_PROMPT,
        ),
    ] {
        let ws = tempfile::tempdir().unwrap();
        let provider = RecordingScriptedProvider::new(make_calls());
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new(ws.path()),
            AgentConfig {
                no_progress_turns: 2,
                no_progress_grace_turns: 2,
                max_repeated_tool_calls: 10,
                nudge_soft,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "investigate",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(
            progress_messages(&outcome.events),
            vec![
                "no_progress_nudge stage=1 model_calls=2 threshold=2".to_string(),
                "no_progress_nudge stage=2 model_calls=4 threshold=4 grace=2".to_string(),
            ],
            "wire progress format must stay unchanged (nudge_soft={nudge_soft})"
        );
        let reqs = provider.requests();
        let s1_msgs: Vec<_> = reqs[2]
            .messages
            .iter()
            .filter(|m| m.role == "user" && m.content.as_deref() == Some(want_s1))
            .collect();
        assert_eq!(
            s1_msgs.len(),
            1,
            "stage 1 prompt mismatch (nudge_soft={nudge_soft})"
        );
        let s2_msgs: Vec<_> = reqs[4]
            .messages
            .iter()
            .filter(|m| m.role == "user" && m.content.as_deref() == Some(want_s2))
            .collect();
        assert_eq!(
            s2_msgs.len(),
            1,
            "stage 2 prompt mismatch (nudge_soft={nudge_soft})"
        );
    }

    assert!(!NO_PROGRESS_STAGE1_SOFT_PROMPT.contains("你当前掌握的信息已经足够"));
    assert!(!NO_PROGRESS_STAGE2_SOFT_PROMPT.contains("下一条回复必须立即调用写入工具"));
    assert!(!NO_PROGRESS_STAGE2_SOFT_PROMPT.contains("请不要再做任何额外的搜索"));
}

#[tokio::test]
async fn ablation_p0_skip_blocked_and_exit_127_turns() {
    struct FakeExitCommandTool;
    #[async_trait::async_trait]
    impl crate::tools::Tool for FakeExitCommandTool {
        fn spec(&self) -> crate::tools::ToolSpec {
            crate::tools::ToolSpec {
                name: "run_command".into(),
                description: "fake command returning configured exit_code".into(),
                input_schema: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "command": {"type": "string"},
                        "exit_code": {"type": "integer"}
                    },
                    "required": ["command"]
                }),
                effect: None,
            }
        }
        async fn run(
            &self,
            _ctx: &mut crate::tools::ToolContext<'_>,
            args: serde_json::Value,
        ) -> Result<serde_json::Value, String> {
            let cmd = args["command"].as_str().unwrap_or_default();
            let code = args["exit_code"].as_i64().unwrap_or(0);
            Ok(serde_json::json!({"command": cmd, "exit_code": code}))
        }
    }

    // Turn 1: `rm -rf /tmp/x` (denied by Policy command_guard -> permission denied)
    // Turn 2: `unzip a.zip` (returns exit_code=127)
    // Turn 3: `diff a b` (returns exit_code=1 -> normal non-zero exit, MUST count!)
    let script_blocked_and_127 = || {
        vec![
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "c1".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "rm -rf /etc/forbidden"}),
            }]),
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "c2".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "unzip foo.zip", "exit_code": 127}),
            }]),
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "c3".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "diff a b", "exit_code": 1}),
            }]),
            ModelOutput::Text("done".into()),
        ]
    };

    // Default (`no_progress_skip_blocked: false`): Turn 1 + Turn 2 hit threshold=2 -> stage=1 fires.
    {
        let ws = tempfile::tempdir().unwrap();
        let mut registry = ToolRegistry::empty();
        registry.register(FakeExitCommandTool);
        let provider = RecordingScriptedProvider::new(script_blocked_and_127());
        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                no_progress_turns: 2,
                no_progress_grace_turns: 8,
                no_progress_skip_blocked: false,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "probe",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(
            progress_messages(&outcome.events),
            vec!["no_progress_nudge stage=1 model_calls=2 threshold=2".to_string()]
        );
    }

    // Opt-in (`no_progress_skip_blocked: true`): Turn 1 (permission denied) & Turn 2 (exit 127)
    // are skipped; only Turn 3 (exit 1) counts -> model_calls=1 < threshold=2 -> 0 nudges!
    {
        let ws = tempfile::tempdir().unwrap();
        let mut registry = ToolRegistry::empty();
        registry.register(FakeExitCommandTool);
        let provider = RecordingScriptedProvider::new(script_blocked_and_127());
        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                no_progress_turns: 2,
                no_progress_grace_turns: 8,
                no_progress_skip_blocked: true,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "probe",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert!(
            progress_messages(&outcome.events).is_empty(),
            "blocked & exit-127 turns must not consume no_progress budget: {:?}",
            progress_messages(&outcome.events)
        );
    }

    // Opt-in (`no_progress_skip_blocked: true`): mixed turn (normal exit 1 + exit 127) +
    // another normal exit 1 MUST still count and trigger stage=1 at threshold=2.
    {
        let ws = tempfile::tempdir().unwrap();
        let mut registry = ToolRegistry::empty();
        registry.register(FakeExitCommandTool);
        let provider = RecordingScriptedProvider::new(vec![
            ModelOutput::ToolCalls(vec![
                crate::gateway::ToolCall {
                    id: "m1".into(),
                    name: "run_command".into(),
                    arguments: serde_json::json!({"command": "unzip foo.zip", "exit_code": 127}),
                },
                crate::gateway::ToolCall {
                    id: "m2".into(),
                    name: "run_command".into(),
                    arguments: serde_json::json!({"command": "grep foo bar", "exit_code": 1}),
                },
            ]),
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "m3".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "pytest", "exit_code": 1}),
            }]),
            ModelOutput::Text("done".into()),
        ]);
        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                no_progress_turns: 2,
                no_progress_grace_turns: 8,
                no_progress_skip_blocked: true,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "probe",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(
            progress_messages(&outcome.events),
            vec!["no_progress_nudge stage=1 model_calls=2 threshold=2".to_string()],
            "mixed turn and normal non-zero exit must still increment counter"
        );
    }

    // Opt-in (`no_progress_skip_blocked: true`): schema validation failures and PreToolUse hook
    // blocks (`guard_error.is_some()`) MUST still count toward no_progress_model_calls.
    {
        let ws = tempfile::tempdir().unwrap();
        let mut registry = ToolRegistry::empty();
        registry.register(FakeExitCommandTool);
        let provider = RecordingScriptedProvider::new(vec![
            // Turn 1: schema rejection (missing required `command` field -> guard_error = Some)
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "g1".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({}),
            }]),
            // Turn 2: PreToolUse hook block (guard_error = Some("hook 阻断：..."))
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "g2".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "echo hi", "exit_code": 0}),
            }]),
            ModelOutput::Text("done".into()),
        ]);
        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                no_progress_turns: 2,
                no_progress_grace_turns: 8,
                no_progress_skip_blocked: true,
                ..Default::default()
            },
        );
        agent.set_hooks(crate::hooks::HookManager::from_configs(&[blocking_hook(
            "pre_tool_use",
            Some("run_command"),
            "blocked by test hook",
        )]));
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "probe",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(
            progress_messages(&outcome.events),
            vec!["no_progress_nudge stage=1 model_calls=2 threshold=2".to_string()],
            "schema rejection and PreToolUse hook block must NOT be skipped"
        );
    }

    // Opt-in (`no_progress_skip_blocked: true`): runtime sandbox / command-guard Err IS skipped,
    // while unknown-tool guard_error IS still counted.
    {
        struct SandboxErrorCommandTool;
        #[async_trait::async_trait]
        impl crate::tools::Tool for SandboxErrorCommandTool {
            fn spec(&self) -> crate::tools::ToolSpec {
                crate::tools::ToolSpec {
                    name: "run_command".into(),
                    description: "returns runtime sandbox refusal".into(),
                    input_schema: serde_json::json!({
                        "type": "object",
                        "properties": {"command": {"type": "string"}},
                        "required": ["command"]
                    }),
                    effect: None,
                }
            }
            async fn run(
                &self,
                _ctx: &mut crate::tools::ToolContext<'_>,
                args: serde_json::Value,
            ) -> Result<serde_json::Value, String> {
                let cmd = args["command"].as_str().unwrap_or_default();
                Err(format!("沙箱拒绝执行（{cmd}）：denied"))
            }
        }

        let ws = tempfile::tempdir().unwrap();
        let mut registry = ToolRegistry::empty();
        registry.register(SandboxErrorCommandTool);
        let provider = RecordingScriptedProvider::new(vec![
            // Turn 1: runtime sandbox refusal -> SKIPPED
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "s1".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "echo sandboxed"}),
            }]),
            // Turn 2: unknown tool (guard_error = Some) -> COUNTS (1)
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "s2".into(),
                name: "nonexistent_tool".into(),
                arguments: serde_json::json!({}),
            }]),
            // Turn 3: unknown tool again -> COUNTS (2 -> stage=1)
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "s3".into(),
                name: "nonexistent_tool_2".into(),
                arguments: serde_json::json!({}),
            }]),
            ModelOutput::Text("done".into()),
        ]);
        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                no_progress_turns: 2,
                no_progress_grace_turns: 8,
                no_progress_skip_blocked: true,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "probe",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(
            progress_messages(&outcome.events),
            vec!["no_progress_nudge stage=1 model_calls=2 threshold=2".to_string()],
            "runtime sandbox refusal must be skipped while unknown tool guard_errors count"
        );
    }
}

#[tokio::test]
async fn ablation_p1_prompt_rootfix_only_active_with_prompt_v2() {
    let ws = tempfile::tempdir().unwrap();

    // Case 1: prompt_v2=false, prompt_rootfix=true -> legacy prompt unchanged, NO rootfix text.
    {
        let provider = RecordingScriptedProvider::new(vec![ModelOutput::Text("ok".into())]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new(ws.path()),
            AgentConfig {
                prompt_v2: false,
                prompt_rootfix: true,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        agent
            .run_turn(
                &mut session,
                "hello",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        let reqs = provider.requests();
        let sys = reqs[0].messages[0].content.as_deref().unwrap_or_default();
        assert_eq!(sys, build_system_prompt(None, ""));
        assert!(!sys.contains("源头最小修正"));
    }

    // Case 2: prompt_v2=true, prompt_rootfix=false -> exact v2 prompt, NO rootfix text.
    {
        let provider = RecordingScriptedProvider::new(vec![ModelOutput::Text("ok".into())]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new(ws.path()),
            AgentConfig {
                prompt_v2: true,
                prompt_rootfix: false,
                verification_mode: VerificationMode::Off,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        agent
            .run_turn(
                &mut session,
                "hello",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        let reqs = provider.requests();
        let sys = reqs[0].messages[0].content.as_deref().unwrap_or_default();
        assert_eq!(
            sys,
            build_system_prompt_v2(None, "", PromptVerificationGuidance::Off)
        );
        assert!(!sys.contains("源头最小修正"));
    }

    // Case 3: prompt_v2=true, prompt_rootfix=true -> includes rootfix clause.
    {
        let provider = RecordingScriptedProvider::new(vec![ModelOutput::Text("ok".into())]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new(ws.path()),
            AgentConfig {
                prompt_v2: true,
                prompt_rootfix: true,
                verification_mode: VerificationMode::Off,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        agent
            .run_turn(
                &mut session,
                "hello",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        let reqs = provider.requests();
        let sys = reqs[0].messages[0].content.as_deref().unwrap_or_default();
        assert!(sys.contains("源头最小修正"));
        assert!(sys.contains("保持既有迭代与异常契约"));
    }
}

struct TestEnvVarGuard {
    key: &'static str,
    previous: Option<String>,
}

impl TestEnvVarGuard {
    fn set(key: &'static str, value: Option<&str>) -> Self {
        let previous = std::env::var(key).ok();
        match value {
            Some(val) => std::env::set_var(key, val),
            None => std::env::remove_var(key),
        }
        Self { key, previous }
    }
}

impl Drop for TestEnvVarGuard {
    fn drop(&mut self) {
        match &self.previous {
            Some(val) => std::env::set_var(self.key, val),
            None => std::env::remove_var(self.key),
        }
    }
}

type BudgetWrapupStep = Result<(ModelOutput, Option<TokenUsage>), String>;

struct BudgetWrapupScriptedProvider {
    steps: Mutex<VecDeque<BudgetWrapupStep>>,
    seen_messages: Mutex<Vec<Vec<ChatMessage>>>,
    cumulative_usage: Mutex<TokenUsage>,
}

impl BudgetWrapupScriptedProvider {
    fn new(steps: Vec<Result<(ModelOutput, Option<TokenUsage>), String>>) -> Arc<Self> {
        Arc::new(Self {
            steps: Mutex::new(VecDeque::from(steps)),
            seen_messages: Mutex::new(Vec::new()),
            cumulative_usage: Mutex::new(TokenUsage::default()),
        })
    }

    fn seen_messages(&self) -> Vec<Vec<ChatMessage>> {
        self.seen_messages.lock().unwrap().clone()
    }
}

#[async_trait::async_trait]
impl ModelProvider for BudgetWrapupScriptedProvider {
    async fn complete(
        &self,
        _messages: &[ChatMessage],
        _tools: &[crate::tools::ToolSpec],
    ) -> Result<ModelOutput, String> {
        unreachable!("turn loop uses complete_stream_with_reasoning_and_model_observed")
    }

    async fn complete_stream_with_reasoning_and_model_observed(
        &self,
        _model: Option<&str>,
        messages: &[ChatMessage],
        _tools: &[crate::tools::ToolSpec],
        _on_chunk: &mut (dyn FnMut(StreamChunk) + Send),
    ) -> Result<crate::gateway::ObservedModelOutput, String> {
        self.seen_messages.lock().unwrap().push(messages.to_vec());
        let next = self
            .steps
            .lock()
            .unwrap()
            .pop_front()
            .expect("BudgetWrapupScriptedProvider ran out of scripted steps");
        match next {
            Ok((output, usage)) => {
                if let Some(ref u) = usage {
                    self.cumulative_usage.lock().unwrap().add(u);
                }
                Ok(crate::gateway::ObservedModelOutput {
                    output,
                    metadata: ModelCallMetadata {
                        usage,
                        ..ModelCallMetadata::default()
                    },
                    reasoning_replay: None,
                })
            }
            Err(err) => Err(err),
        }
    }

    fn usage_snapshot(&self) -> TokenUsage {
        *self.cumulative_usage.lock().unwrap()
    }
}

fn budget_wrapup_events(
    events: &[TurnEvent],
) -> Vec<(owo_agent_protocol::BudgetWrapupKind, Option<u8>, String)> {
    events
        .iter()
        .filter_map(|event| match event {
            TurnEvent::BudgetWrapup {
                kind,
                stage,
                message,
            } => Some((*kind, *stage, message.clone())),
            _ => None,
        })
        .collect()
}

fn budget_wrapup_progress_messages(events: &[TurnEvent]) -> Vec<String> {
    budget_wrapup_events(events)
        .into_iter()
        .map(|(_, _, message)| message)
        .collect()
}

#[test]
fn budget_wrapup_agent_error_detection_and_fallback_formatting() {
    assert!(super::is_usage_budget_agent_error(&AgentError::Gateway(
        "模型用量预算已超限：累计 600000 tokens ≥ 上限 600000".into()
    )));
    assert!(super::is_usage_budget_agent_error(&AgentError::Gateway(
        "模型网关全部失败：模型成本预算已超限：累计 $1.000000 ≥ 上限 $1.000000".into()
    )));
    assert!(!super::is_usage_budget_agent_error(&AgentError::Aborted));
    assert!(!super::is_usage_budget_agent_error(&AgentError::Gateway(
        "预算耗尽：phase=model elapsed_ms=1000（§9.2 DeadlineBudget）".into()
    )));
    assert!(!super::is_usage_budget_agent_error(&AgentError::Gateway(
        "模型返回 429：rate limit".into()
    )));

    let messages = vec![
        ChatMessage::user("write report".into()),
        ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
            id: "c1".into(),
            name: "write_file".into(),
            arguments: serde_json::json!({"path": "report.md"}),
        }]),
    ];
    let fallback = super::format_budget_exhausted_fallback(
        &messages,
        1,
        "模型用量预算已超限：累计 600000 tokens ≥ 上限 600000",
    );
    assert!(fallback.contains(BUDGET_EXHAUSTED_MARKER), "{fallback}");
    assert!(fallback.contains("模型用量预算已超限"), "{fallback}");
    assert!(fallback.contains("write_file"), "{fallback}");
    assert!(fallback.contains("report.md"), "{fallback}");
}

#[tokio::test]
async fn budget_wrapup_turn_off_preserves_exact_budget_error_and_no_reminders() {
    let _env_lock = super::config::AGENT_ENV_LOCK.lock().await;
    let _cap = TestEnvVarGuard::set("OWO_USAGE_TOKEN_BUDGET", Some("1000"));
    let _off_env = TestEnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP", Some("off"));

    let config = AgentConfig::default().with_env_overrides();
    assert!(
        !config.budget_wrapup,
        "OWO_AGENT_BUDGET_WRAPUP=off must disable budget_wrapup"
    );

    let ws = tempfile::tempdir().unwrap();
    let state = ProbeState::new();
    let mut registry = ToolRegistry::empty();
    registry.register(ProbeTool {
        label: "probe_a",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state,
    });
    let budget_err = "模型用量预算已超限：累计 1000 tokens ≥ 上限 1000";
    let provider = BudgetWrapupScriptedProvider::new(vec![
        Ok((
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "call-1".into(),
                name: "probe_a".into(),
                arguments: serde_json::json!({"path": "a.txt"}),
            }]),
            Some(TokenUsage {
                prompt_tokens: 700,
                completion_tokens: 100,
                total_tokens: 800,
            }),
        )),
        Err(budget_err.to_string()),
    ]);
    let agent = Agent::new(provider.clone(), registry, Policy::new(ws.path()), config);
    let mut session = Session::new(ws.path(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let mut observed_events = Vec::new();
    let result = agent
        .run_turn(
            &mut session,
            "do work",
            &approver,
            &AtomicBool::new(false),
            &mut |ev| observed_events.push(ev.clone()),
        )
        .await;

    let err = result.expect_err("when budget_wrapup is OFF, budget error must remain Err");
    match err {
        AgentError::Gateway(msg) => assert_eq!(msg, budget_err),
        other => panic!("expected AgentError::Gateway, got {other:?}"),
    }
    assert!(
        !observed_events
            .iter()
            .any(|ev| matches!(ev, TurnEvent::Final { .. })),
        "OFF mode must not emit TurnEvent::Final on budget error"
    );
    assert!(
        !observed_events
            .iter()
            .any(|ev| matches!(ev, TurnEvent::Compaction { .. })),
        "OFF mode must not emit TurnEvent::Compaction"
    );
    assert!(
        budget_wrapup_events(&observed_events).is_empty(),
        "OFF mode must not emit any TurnEvent::BudgetWrapup events"
    );
    let seen = provider.seen_messages();
    assert_eq!(seen.len(), 2);
    assert_eq!(
        seen[1].iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
        vec!["system", "user", "assistant", "tool"],
        "OFF mode must send exact legacy message sequence without injected reminders"
    );
    assert!(
        !seen[1].iter().any(|m| {
            m.content
                .as_deref()
                .is_some_and(|c| c.contains("Budget Wrap-up"))
        }),
        "OFF mode must not inject any budget wrap-up reminders"
    );
}

#[tokio::test]
async fn budget_wrapup_turn_on_budget_error_synthesizes_visible_fallback_without_extra_call() {
    let _env_lock = super::config::AGENT_ENV_LOCK.lock().await;
    {
        let _cap = TestEnvVarGuard::set("OWO_USAGE_TOKEN_BUDGET", Some("1000"));

        let ws = tempfile::tempdir().unwrap();
        let state = ProbeState::new();
        let mut registry = ToolRegistry::empty();
        registry.register(ProbeTool {
            label: "probe_a",
            delay_ms: 0,
            class: EffectClass::Read,
            host_verified: true,
            state,
        });
        let wrapped_budget_err =
            "模型网关全部失败：模型用量预算已超限：累计 1050 tokens ≥ 上限 1000";
        let provider = BudgetWrapupScriptedProvider::new(vec![
            Ok((
                ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                    id: "call-1".into(),
                    name: "probe_a".into(),
                    arguments: serde_json::json!({"path": "deliverable.md"}),
                }]),
                Some(TokenUsage {
                    prompt_tokens: 400,
                    completion_tokens: 100,
                    total_tokens: 500,
                }),
            )),
            Err(wrapped_budget_err.to_string()),
        ]);
        let _unset_flag = TestEnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP", None);
        let _unset_ratios = TestEnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP_RATIOS", None);
        let agent = Agent::new(
            provider.clone(),
            registry,
            Policy::new(ws.path()),
            AgentConfig::default().with_env_overrides(),
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let mut observed_events = Vec::new();
        let outcome = agent
            .run_turn(
                &mut session,
                "produce deliverable",
                &approver,
                &AtomicBool::new(false),
                &mut |ev| observed_events.push(ev.clone()),
            )
            .await
            .expect("when budget_wrapup is ON, budget exhaustion must finish with fallback reply");

        let reply = outcome
            .final_text
            .as_deref()
            .expect("fallback reply must be present");
        assert!(reply.contains(BUDGET_EXHAUSTED_MARKER), "{reply}");
        assert!(reply.contains("probe_a"), "{reply}");
        assert!(reply.contains("deliverable.md"), "{reply}");
        assert!(!outcome.reached_model_turn_limit);
        assert_eq!(
            outcome.completion_status,
            owo_agent_protocol::CompletionStatusV1::Unverified
        );
        assert_eq!(
            provider.seen_messages().len(),
            2,
            "must not make any extra model call after budget exhaustion"
        );
        assert!(
            outcome
                .phase_timings
                .iter()
                .any(|timing| timing.target == "budget_exhausted"),
            "phase_timings should record budget_exhausted stop reason"
        );
        let expected_exhausted =
            vec!["budget_wrapup_exhausted used_tokens=500 cap_tokens=1000".to_string()];
        assert_eq!(
            budget_wrapup_progress_messages(&outcome.events),
            expected_exhausted
        );
        assert_eq!(
            budget_wrapup_progress_messages(&observed_events),
            expected_exhausted
        );
        assert_eq!(
            budget_wrapup_events(&outcome.events),
            vec![(
                owo_agent_protocol::BudgetWrapupKind::Exhausted,
                None,
                expected_exhausted[0].clone(),
            )]
        );
        assert!(
            !outcome
                .events
                .iter()
                .any(|ev| matches!(ev, TurnEvent::Compaction { .. })),
            "budget_wrapup_exhausted must not be recorded as TurnEvent::Compaction"
        );
        let exhausted_idx = outcome
            .events
            .iter()
            .position(|ev| matches!(ev, TurnEvent::BudgetWrapup { kind: owo_agent_protocol::BudgetWrapupKind::Exhausted, stage: None, message } if message == &expected_exhausted[0]))
            .expect("budget_wrapup_exhausted event must be emitted");
        let final_idx = outcome
            .events
            .iter()
            .position(|ev| matches!(ev, TurnEvent::Final { .. }))
            .expect("TurnEvent::Final must be emitted");
        assert!(
            exhausted_idx < final_idx,
            "budget_wrapup_exhausted progress event must precede TurnEvent::Final"
        );
        let final_events: Vec<&str> = outcome
            .events
            .iter()
            .filter_map(|ev| match ev {
                TurnEvent::Final { text } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(final_events, vec![reply]);
        assert_eq!(
            session.messages.last().and_then(|m| m.content.as_deref()),
            Some(reply)
        );
    }

    // When token cap env is unset (e.g. cost budget exhaustion), cap_tokens must be reported as 0.
    {
        let _cap = TestEnvVarGuard::set("OWO_USAGE_TOKEN_BUDGET", None);
        let ws = tempfile::tempdir().unwrap();
        let mut registry = ToolRegistry::empty();
        registry.register(ProbeTool {
            label: "probe_a",
            delay_ms: 0,
            class: EffectClass::Read,
            host_verified: true,
            state: ProbeState::new(),
        });
        let provider = BudgetWrapupScriptedProvider::new(vec![
            Ok((
                ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                    id: "call-1".into(),
                    name: "probe_a".into(),
                    arguments: serde_json::json!({"path": "deliverable.md"}),
                }]),
                Some(TokenUsage {
                    prompt_tokens: 400,
                    completion_tokens: 100,
                    total_tokens: 500,
                }),
            )),
            Err("模型成本预算已超限：累计 $1.000000 ≥ 上限 $1.000000".to_string()),
        ]);
        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                budget_wrapup: true,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "cost capped task",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .expect("cost budget exhaustion must finish with fallback reply when wrapup is ON");
        assert_eq!(
            budget_wrapup_progress_messages(&outcome.events),
            vec!["budget_wrapup_exhausted used_tokens=500 cap_tokens=0".to_string()]
        );
    }
}

#[tokio::test]
async fn budget_wrapup_turn_on_injects_stage1_and_stage2_once_and_skips_stage1_on_jump() {
    let _env_lock = super::config::AGENT_ENV_LOCK.lock().await;

    let make_tool_call = |id: &str| {
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: id.into(),
            name: "probe_a".into(),
            arguments: serde_json::json!({"path": format!("{id}.txt")}),
        }])
    };
    let count_reminders = |msgs: &[ChatMessage], needle: &str| {
        msgs.iter()
            .filter(|m| {
                m.role == "user" && m.content.as_deref().is_some_and(|c| c.contains(needle))
            })
            .count()
    };

    // Case 1: default ratios (0.60, 0.80): crosses 60% (620/1000) -> Stage 1 once;
    // stays at 720/1000 -> no repeat; crosses 80% (820/1000) -> Stage 2 once;
    // stays at 860/1000 -> no repeat.
    {
        let _cap = TestEnvVarGuard::set("OWO_USAGE_TOKEN_BUDGET", Some("1000"));
        let ws = tempfile::tempdir().unwrap();
        let mut registry = ToolRegistry::empty();
        registry.register(ProbeTool {
            label: "probe_a",
            delay_ms: 0,
            class: EffectClass::Read,
            host_verified: true,
            state: ProbeState::new(),
        });
        let provider = BudgetWrapupScriptedProvider::new(vec![
            Ok((
                make_tool_call("c1"),
                Some(TokenUsage {
                    prompt_tokens: 560,
                    completion_tokens: 60,
                    total_tokens: 620,
                }),
            )),
            Ok((
                make_tool_call("c2"),
                Some(TokenUsage {
                    prompt_tokens: 80,
                    completion_tokens: 20,
                    total_tokens: 100,
                }),
            )),
            Ok((
                make_tool_call("c3"),
                Some(TokenUsage {
                    prompt_tokens: 80,
                    completion_tokens: 20,
                    total_tokens: 100,
                }),
            )),
            Ok((
                make_tool_call("c4"),
                Some(TokenUsage {
                    prompt_tokens: 30,
                    completion_tokens: 10,
                    total_tokens: 40,
                }),
            )),
            Ok((ModelOutput::Text("finished cleanly".into()), None)),
        ]);
        let _unset_flag = TestEnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP", None);
        let _unset_ratios = TestEnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP_RATIOS", None);
        let agent = Agent::new(
            provider.clone(),
            registry,
            Policy::new(ws.path()),
            AgentConfig::default().with_env_overrides(),
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let mut observed_events = Vec::new();
        let outcome = agent
            .run_turn(
                &mut session,
                "multi-step task",
                &approver,
                &AtomicBool::new(false),
                &mut |ev| observed_events.push(ev.clone()),
            )
            .await
            .unwrap();
        assert_eq!(outcome.final_text.as_deref(), Some("finished cleanly"));

        let seen = provider.seen_messages();
        assert_eq!(seen.len(), 5);
        assert_eq!(count_reminders(&seen[0], "Budget Wrap-up Stage 1"), 0);
        assert_eq!(count_reminders(&seen[1], "Budget Wrap-up Stage 1"), 1);
        assert!(seen[1].iter().any(|m| {
            m.content
                .as_deref()
                .is_some_and(|c| c.contains("620/1000") && c.contains("临时文件"))
        }));
        assert_eq!(
            count_reminders(&seen[2], "Budget Wrap-up Stage 1"),
            1,
            "Stage 1 must not be re-injected at 72%"
        );
        assert_eq!(count_reminders(&seen[2], "Budget Wrap-up Stage 2"), 0);
        assert_eq!(count_reminders(&seen[3], "Budget Wrap-up Stage 2"), 1);
        assert!(seen[3].iter().any(|m| {
            m.content
                .as_deref()
                .is_some_and(|c| c.contains("820/1000") && c.contains("临时文件"))
        }));
        assert_eq!(
            count_reminders(&seen[4], "Budget Wrap-up Stage 2"),
            1,
            "Stage 2 must not be re-injected at 86%"
        );
        let expected_progress = vec![
            "budget_wrapup_nudge stage=1 ratio=0.60 used_tokens=620 cap_tokens=1000 pct=62"
                .to_string(),
            "budget_wrapup_nudge stage=2 ratio=0.80 used_tokens=820 cap_tokens=1000 pct=82"
                .to_string(),
        ];
        assert_eq!(
            budget_wrapup_progress_messages(&outcome.events),
            expected_progress
        );
        assert_eq!(
            budget_wrapup_progress_messages(&observed_events),
            expected_progress
        );
        assert_eq!(
            budget_wrapup_events(&outcome.events),
            vec![
                (
                    owo_agent_protocol::BudgetWrapupKind::Nudge,
                    Some(1),
                    expected_progress[0].clone(),
                ),
                (
                    owo_agent_protocol::BudgetWrapupKind::Nudge,
                    Some(2),
                    expected_progress[1].clone(),
                ),
            ]
        );
        assert!(
            !outcome
                .events
                .iter()
                .any(|ev| matches!(ev, TurnEvent::Compaction { .. })),
            "budget_wrapup nudges must not be recorded as TurnEvent::Compaction"
        );
    }

    // Case 2: jumps from 0% straight to 92% (920/1000) -> ONLY Stage 2 is sent (Stage 1 skipped).
    {
        let _cap = TestEnvVarGuard::set("OWO_USAGE_TOKEN_BUDGET", Some("1000"));
        let ws = tempfile::tempdir().unwrap();
        let mut registry = ToolRegistry::empty();
        registry.register(ProbeTool {
            label: "probe_a",
            delay_ms: 0,
            class: EffectClass::Read,
            host_verified: true,
            state: ProbeState::new(),
        });
        let provider = BudgetWrapupScriptedProvider::new(vec![
            Ok((
                make_tool_call("j1"),
                Some(TokenUsage {
                    prompt_tokens: 900,
                    completion_tokens: 20,
                    total_tokens: 920,
                }),
            )),
            Ok((ModelOutput::Text("wrapped up".into()), None)),
        ]);
        let _unset_flag = TestEnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP", None);
        let _unset_ratios = TestEnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP_RATIOS", None);
        let agent = Agent::new(
            provider.clone(),
            registry,
            Policy::new(ws.path()),
            AgentConfig::default().with_env_overrides(),
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "jump task",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(outcome.final_text.as_deref(), Some("wrapped up"));

        let seen = provider.seen_messages();
        assert_eq!(seen.len(), 2);
        assert_eq!(count_reminders(&seen[1], "Budget Wrap-up Stage 1"), 0);
        assert_eq!(count_reminders(&seen[1], "Budget Wrap-up Stage 2"), 1);
        assert_eq!(
            budget_wrapup_progress_messages(&outcome.events),
            vec![
                "budget_wrapup_nudge stage=2 ratio=0.80 used_tokens=920 cap_tokens=1000 pct=92"
                    .to_string()
            ]
        );
    }

    // Case 3: ON but OWO_USAGE_TOKEN_BUDGET unset -> complete no-op (no reminders or progress events).
    {
        let _cap = TestEnvVarGuard::set("OWO_USAGE_TOKEN_BUDGET", None);
        let ws = tempfile::tempdir().unwrap();
        let mut registry = ToolRegistry::empty();
        registry.register(ProbeTool {
            label: "probe_a",
            delay_ms: 0,
            class: EffectClass::Read,
            host_verified: true,
            state: ProbeState::new(),
        });
        let provider = BudgetWrapupScriptedProvider::new(vec![
            Ok((
                make_tool_call("n1"),
                Some(TokenUsage {
                    prompt_tokens: 900_000,
                    completion_tokens: 50_000,
                    total_tokens: 950_000,
                }),
            )),
            Ok((ModelOutput::Text("no cap".into()), None)),
        ]);
        let _unset_flag = TestEnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP", None);
        let _unset_ratios = TestEnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP_RATIOS", None);
        let agent = Agent::new(
            provider.clone(),
            registry,
            Policy::new(ws.path()),
            AgentConfig::default().with_env_overrides(),
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "uncapped task",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        let seen = provider.seen_messages();
        assert_eq!(count_reminders(&seen[1], "Budget Wrap-up"), 0);
        assert!(
            budget_wrapup_progress_messages(&outcome.events).is_empty(),
            "uncapped task must not emit budget_wrapup progress events"
        );
    }

    // Case 4: custom ratios override (0.75, 0.90) -> 700/1000 stays quiet; 760 -> ratio=0.75; 920 -> ratio=0.90.
    {
        let _cap = TestEnvVarGuard::set("OWO_USAGE_TOKEN_BUDGET", Some("1000"));
        let ws = tempfile::tempdir().unwrap();
        let mut registry = ToolRegistry::empty();
        registry.register(ProbeTool {
            label: "probe_a",
            delay_ms: 0,
            class: EffectClass::Read,
            host_verified: true,
            state: ProbeState::new(),
        });
        let provider = BudgetWrapupScriptedProvider::new(vec![
            Ok((
                make_tool_call("o1"),
                Some(TokenUsage {
                    prompt_tokens: 650,
                    completion_tokens: 50,
                    total_tokens: 700,
                }),
            )),
            Ok((
                make_tool_call("o2"),
                Some(TokenUsage {
                    prompt_tokens: 50,
                    completion_tokens: 10,
                    total_tokens: 60,
                }),
            )),
            Ok((
                make_tool_call("o3"),
                Some(TokenUsage {
                    prompt_tokens: 140,
                    completion_tokens: 20,
                    total_tokens: 160,
                }),
            )),
            Ok((ModelOutput::Text("override done".into()), None)),
        ]);
        let agent = Agent::new(
            provider.clone(),
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                budget_wrapup: true,
                budget_wrapup_ratios: (0.75, 0.9),
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "code harness override task",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        let seen = provider.seen_messages();
        assert_eq!(seen.len(), 4);
        assert_eq!(count_reminders(&seen[1], "Budget Wrap-up"), 0);
        assert_eq!(count_reminders(&seen[2], "Budget Wrap-up Stage 1"), 1);
        assert_eq!(count_reminders(&seen[3], "Budget Wrap-up Stage 2"), 1);
        assert_eq!(
            budget_wrapup_progress_messages(&outcome.events),
            vec![
                "budget_wrapup_nudge stage=1 ratio=0.75 used_tokens=760 cap_tokens=1000 pct=76"
                    .to_string(),
                "budget_wrapup_nudge stage=2 ratio=0.90 used_tokens=920 cap_tokens=1000 pct=92"
                    .to_string(),
            ]
        );
    }
}

#[test]
fn trim_tiered_truncation_stubs_stale_reads_preserves_recent_errors_and_cas_and_is_kv_stable() {
    let make_call = |id: &str, name: &str, args: serde_json::Value| {
        ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
            id: id.into(),
            name: name.into(),
            arguments: args,
        }])
    };
    let big_body = format!("HEAD_MARKER_{}_TAIL_MARKER", "x".repeat(4_000));
    let cas_envelope = serde_json::json!({
        "artifact": {
            "ref": "sha256:casdeadbeef",
            "mime": "text/plain",
            "size_bytes": 90000,
            "preview": format!("CAS_HEAD_{}_CAS_TAIL", "y".repeat(4_000))
        }
    })
    .to_string();

    let mut messages = vec![
        ChatMessage::system("sys".into()),
        ChatMessage::user("task".into()),
        // Turn 0 (very old -> Tier 2 age stub)
        make_call("c0", "run_command", serde_json::json!({"command": "dump"})),
        ChatMessage::tool("c0".into(), big_body.clone()),
        // Turn 1 (read_file later edited in Turn 4 -> stale read Tier 2 stub)
        make_call("c1", "read_file", serde_json::json!({"path": "src/a.py"})),
        ChatMessage::tool(
            "c1".into(),
            serde_json::json!({"path": "src/a.py", "content": big_body, "sha256": "h1"})
                .to_string(),
        ),
        // Turn 2 (error result -> NEVER trimmed)
        make_call("c2", "run_command", serde_json::json!({"command": "bad"})),
        ChatMessage::tool("c2".into(), format!("工具错误：{}", "e".repeat(4_000))),
        // Turn 3 (CAS result in Tier 1 band -> head+tail trimmed with CAS ref preserved)
        make_call("c3", "run_command", serde_json::json!({"command": "xlsx"})),
        ChatMessage::tool("c3".into(), cas_envelope),
        // Turn 4 (recent -> edits src/a.py)
        make_call("c4", "edit_file", serde_json::json!({"path": "src/a.py"})),
        ChatMessage::tool("c4".into(), "{\"replaced\":1}".into()),
        // Turn 5 (current assistant turn -> NEVER touched)
        make_call("c5", "read_file", serde_json::json!({"path": "src/b.py"})),
        ChatMessage::tool("c5".into(), big_body.clone()),
    ];

    let cfg = context_trim::TrimConfig {
        keep_recent: 2,
        stub_after: 5,
        max_chars: 400,
        policy: AgingPolicy::Sliding,
        batch_stride: 4,
        token_budget: 60_000,
    };
    let changed = context_trim::trim_old_tool_results(&mut messages, &[], cfg);
    assert_eq!(changed, 3, "only c0, c1, c3 should be trimmed");

    // c0: age-expired Tier 2 one-line stub
    let c0 = messages[3].content.as_deref().unwrap();
    assert!(c0.starts_with(context_trim::TIER2_STUB_MARKER), "{c0}");
    assert!(c0.contains("run_command"), "{c0}");

    // c1: stale read_file stubbed because src/a.py was edited in Turn 4
    let c1 = messages[5].content.as_deref().unwrap();
    assert!(c1.starts_with(context_trim::TIER2_STUB_MARKER), "{c1}");
    assert!(c1.contains("src/a.py"), "{c1}");

    // c2: error result untouched
    let c2 = messages[7].content.as_deref().unwrap();
    assert!(c2.starts_with("工具错误："), "{c2}");
    assert_eq!(c2.chars().count(), "工具错误：".chars().count() + 4_000);

    // c3: Tier 1 head+tail trimmed AND preserves CAS ref
    let c3 = messages[9].content.as_deref().unwrap();
    assert!(c3.contains("sha256:casdeadbeef"), "{c3}");
    assert!(c3.contains("CAS_HEAD_"), "{c3}");
    assert!(c3.contains("_CAS_TAIL"), "{c3}");
    assert!(c3.contains(context_trim::TIER1_TRIM_MARKER), "{c3}");

    // c5: current assistant turn verbatim
    assert_eq!(messages[13].content.as_deref(), Some(big_body.as_str()));

    // KV-cache stability: running trim again with same messages mutates ZERO entries.
    let snapshot = messages.clone();
    let changed_again = context_trim::trim_old_tool_results(&mut messages, &[], cfg);
    assert_eq!(
        changed_again, 0,
        "trimmed entries must stay byte-stable across requests"
    );
    for (a, b) in snapshot.iter().zip(messages.iter()) {
        assert_eq!(a.content, b.content);
    }
}

#[test]
fn trim_off_matches_legacy_aging_identically() {
    let big = "line\n".repeat(1_500);
    let mut legacy_msgs = vec![
        ChatMessage::system("sys".into()),
        ChatMessage::user("task".into()),
    ];
    for idx in 0..14 {
        let id = format!("r{idx}");
        legacy_msgs.push(ChatMessage::assistant_tool_calls(vec![
            crate::gateway::ToolCall {
                id: id.clone(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "echo hi"}),
            },
        ]));
        legacy_msgs.push(ChatMessage::tool(id, big.clone()));
    }
    let mut cfg_off_msgs = legacy_msgs.clone();

    let cfg_off = AgentConfig {
        context_trim: false,
        ..Default::default()
    };
    age_old_observations_with_config(&mut cfg_off_msgs, &[], 1, &cfg_off);
    age_old_observations_with_policy(
        &mut legacy_msgs,
        &[],
        1,
        cfg_off.age_command_outputs,
        cfg_off.aging_policy,
        cfg_off.aging_batch_stride,
        cfg_off.token_budget,
    );

    assert_eq!(cfg_off_msgs.len(), legacy_msgs.len());
    for (a, b) in cfg_off_msgs.iter().zip(legacy_msgs.iter()) {
        assert_eq!(
            a.content, b.content,
            "OFF mode must match legacy aging byte-for-byte"
        );
    }
}

#[test]
fn trim_integrates_with_batched_and_on_pressure_aging_policies() {
    let big = "A".repeat(4_000);
    let build_msgs = || {
        let mut msgs = vec![
            ChatMessage::system("sys".into()),
            ChatMessage::user("u".into()),
        ];
        for idx in 0..6 {
            let id = format!("t{idx}");
            msgs.push(ChatMessage::assistant_tool_calls(vec![
                crate::gateway::ToolCall {
                    id: id.clone(),
                    name: "run_command".into(),
                    arguments: serde_json::json!({"command": format!("step {idx}")}),
                },
            ]));
            msgs.push(ChatMessage::tool(id, big.clone()));
        }
        msgs
    };

    // OnPressure below 50% of budget -> 0 trimmed.
    let mut low_pressure = build_msgs();
    let changed_low = context_trim::trim_old_tool_results(
        &mut low_pressure,
        &[],
        context_trim::TrimConfig {
            keep_recent: 2,
            stub_after: 10,
            max_chars: 400,
            policy: AgingPolicy::OnPressure,
            batch_stride: 4,
            token_budget: 500_000,
        },
    );
    assert_eq!(changed_low, 0);

    // OnPressure above 50% of budget -> trims older turns.
    let mut high_pressure = build_msgs();
    let changed_high = context_trim::trim_old_tool_results(
        &mut high_pressure,
        &[],
        context_trim::TrimConfig {
            keep_recent: 2,
            stub_after: 10,
            max_chars: 400,
            policy: AgingPolicy::OnPressure,
            batch_stride: 4,
            token_budget: 2_000,
        },
    );
    assert!(changed_high > 0);

    // Batched with stride 4: total_turns=6, keep_recent=3 => raw_t1_cutoff=3 => quantized to 0.
    let mut batched = build_msgs();
    let changed_batched = context_trim::trim_old_tool_results(
        &mut batched,
        &[],
        context_trim::TrimConfig {
            keep_recent: 3,
            stub_after: 10,
            max_chars: 400,
            policy: AgingPolicy::Batched,
            batch_stride: 4,
            token_budget: 60_000,
        },
    );
    assert_eq!(
        changed_batched, 0,
        "Batched policy quantizes cutoff to stride multiples"
    );
}

#[tokio::test]
async fn auto_compact_triggers_at_configured_pct_and_falls_back_deterministically() {
    struct FailingSummaryProvider;
    #[async_trait::async_trait]
    impl ModelProvider for FailingSummaryProvider {
        async fn complete(
            &self,
            _messages: &[ChatMessage],
            _tools: &[ToolSpec],
        ) -> Result<ModelOutput, String> {
            Err("summary model unavailable".into())
        }
        async fn complete_with_model(
            &self,
            _model: Option<&str>,
            _messages: &[ChatMessage],
            _tools: &[ToolSpec],
        ) -> Result<ModelOutput, String> {
            Err("summary model unavailable".into())
        }
    }

    // Build a short history (too few messages for compaction_split) whose large tool result
    // crosses 85% of token_budget=2000 (trigger=1700).
    let mut messages = vec![
        ChatMessage::system("sys".into()),
        ChatMessage::user("analyze".into()),
        ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
            id: "c1".into(),
            name: "run_command".into(),
            arguments: serde_json::json!({"command": "dump"}),
        }]),
        ChatMessage::tool("c1".into(), "x".repeat(8_000)),
        ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
            id: "c2".into(),
            name: "read_file".into(),
            arguments: serde_json::json!({"path": "a.py"}),
        }]),
        ChatMessage::tool("c2".into(), "recent ok".into()),
    ];
    let before_tokens = estimate_tokens(&messages);
    assert!((1_700..=2_500).contains(&before_tokens), "{before_tokens}");

    let agent = Agent::new(
        Arc::new(FailingSummaryProvider),
        ToolRegistry::empty(),
        Policy::new("."),
        AgentConfig {
            token_budget: 2_000,
            keep_recent: 20,
            auto_compact_pct: Some(0.85),
            ..Default::default()
        },
    );
    let summary = agent
        .maybe_compact_with_tools(&mut messages, &[], &[], "sess-ac-1", false)
        .await
        .expect("deterministic fallback must succeed instead of failing");
    assert!(
        summary.is_some(),
        "auto-compact fallback must fire at >= 85%"
    );
    assert!(
        estimate_tokens(&messages) < before_tokens,
        "deterministic trimming/dropping must reduce estimated tokens"
    );

    // Also test when summarising model returns a still-oversized summary -> fallback trims/drops.
    let huge_summary_provider =
        RecordingScriptedProvider::new(vec![ModelOutput::Text("摘要".repeat(3_000))]);
    let agent2 = Agent::new(
        huge_summary_provider,
        ToolRegistry::empty(),
        Policy::new("."),
        AgentConfig {
            token_budget: 2_000,
            keep_recent: 2,
            auto_compact_pct: Some(0.85),
            ..Default::default()
        },
    );
    let mut long_msgs = vec![
        ChatMessage::system("sys".into()),
        ChatMessage::user("u1".into()),
        ChatMessage::assistant_text("a".repeat(3_600)),
        ChatMessage::user("u2".into()),
        ChatMessage::assistant_text("b".repeat(3_600)),
        ChatMessage::user("u3".into()),
        ChatMessage::assistant_text("a3".into()),
        ChatMessage::user("u4".into()),
        ChatMessage::assistant_text("recent tail".into()),
    ];
    let res = agent2
        .maybe_compact_with_tools(&mut long_msgs, &[], &[], "sess-ac-2", false)
        .await
        .expect("post-compaction oversize fallback must succeed");
    assert!(res.is_some());
    assert!(
        estimate_tokens(&long_msgs) < 1_700,
        "post-compaction fallback must bring history back under 85% trigger (1700), got {}",
        estimate_tokens(&long_msgs)
    );
}

#[tokio::test]
async fn auto_compact_off_preserves_legacy_threshold_and_no_split_behavior() {
    let provider = RecordingScriptedProvider::new(vec![]);
    let agent = Agent::new(
        provider,
        ToolRegistry::empty(),
        Policy::new("."),
        AgentConfig {
            token_budget: 2_000,
            keep_recent: 20,
            auto_compact_pct: None,
            ..Default::default()
        },
    );
    // 1800 tokens: >= 85% of 2000 (1700), but <= 2000 -> OFF must NOT compact.
    let mut messages = vec![
        ChatMessage::system("sys".into()),
        ChatMessage::user("u".into()),
        ChatMessage::assistant_text("a".repeat(7_200)),
    ];
    let before = messages.clone();
    let res = agent
        .maybe_compact_with_tools(&mut messages, &[], &[], "sess-off", false)
        .await
        .unwrap();
    assert!(res.is_none(), "OFF mode must not trigger at 85%");
    assert_eq!(messages.len(), before.len());
    assert_eq!(messages[2].content, before[2].content);
}

#[tokio::test]
async fn auto_compact_v2_empty_summary_off_uses_legacy_path_and_on_uses_fallback() {
    let build_history = || {
        vec![
            ChatMessage::system("sys".into()),
            ChatMessage::user("original task".into()),
            ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
                id: "c1".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "dump"}),
            }]),
            ChatMessage::tool("c1".into(), "x".repeat(8_000)),
            ChatMessage::assistant_text("step 2".into()),
            ChatMessage::user("follow up".into()),
            ChatMessage::assistant_tool_calls(vec![crate::gateway::ToolCall {
                id: "c2".into(),
                name: "read_file".into(),
                arguments: serde_json::json!({"path": "src/lib.rs"}),
            }]),
            ChatMessage::tool("c2".into(), "recent ok".into()),
        ]
    };

    let initial = build_history();
    let (keep_first, tail_start) = compaction_split_v2(&initial, 2, 2_000)
        .expect("fixture must split cleanly under compaction_v2");
    assert!(
        estimate_tokens_with_tools(&initial, &[]) > 2_000,
        "fixture must exceed token_budget so both OFF and ON paths trigger compaction"
    );

    // OFF (`auto_compact_pct: None`) + `compaction_v2: true`: empty/whitespace summary takes the
    // exact legacy path (accepts the Text output and writes the standard handoff summary message).
    let mut off_messages = build_history();
    let off_agent = Agent::new(
        RecordingScriptedProvider::new(vec![ModelOutput::Text("   ".into())]),
        ToolRegistry::empty(),
        Policy::new("."),
        AgentConfig {
            token_budget: 2_000,
            keep_recent: 2,
            compaction_v2: true,
            auto_compact_pct: None,
            ..Default::default()
        },
    );
    let off_summary = off_agent
        .maybe_compact_with_tools(&mut off_messages, &[], &[], "sess-v2-empty-off", false)
        .await
        .unwrap();
    assert_eq!(off_summary.as_deref(), Some("   "));

    let mut expected_legacy: Vec<ChatMessage> = initial[..keep_first].to_vec();
    expected_legacy.push(ChatMessage::user(
        "[上下文交接摘要 — 以下为此前步骤的结构化压缩记录，请直接基于此继续推进，不得重复已完成的探索与读取]\n\n   "
            .to_string(),
    ));
    expected_legacy.extend(initial[tail_start..].to_vec());
    sanitize_history(&mut expected_legacy);
    assert_eq!(off_messages.len(), expected_legacy.len());
    for (actual, expected) in off_messages.iter().zip(expected_legacy.iter()) {
        assert_eq!(actual.role, expected.role);
        assert_eq!(actual.content, expected.content);
        assert_eq!(actual.tool_call_id, expected.tool_call_id);
    }
    let off_audit_actions: Vec<String> = off_agent
        .audit
        .lock()
        .unwrap()
        .entries
        .iter()
        .map(|entry| entry.event.clone())
        .collect();
    assert_eq!(off_audit_actions, vec!["compaction"]);

    // ON (`auto_compact_pct: Some(0.85)`) + `compaction_v2: true`: empty/whitespace summary is
    // rejected and routes through the deterministic fallback.
    let mut on_messages = build_history();
    let before_tokens = estimate_tokens_with_tools(&on_messages, &[]);
    let on_agent = Agent::new(
        RecordingScriptedProvider::new(vec![ModelOutput::Text("   ".into())]),
        ToolRegistry::empty(),
        Policy::new("."),
        AgentConfig {
            token_budget: 2_000,
            keep_recent: 2,
            compaction_v2: true,
            auto_compact_pct: Some(0.85),
            ..Default::default()
        },
    );
    let on_summary = on_agent
        .maybe_compact_with_tools(&mut on_messages, &[], &[], "sess-v2-empty-on", false)
        .await
        .unwrap();
    let on_note = on_summary.expect("ON mode must return deterministic fallback note");
    assert!(
        on_note.contains("模型压缩失败") && on_note.contains("已自动修剪/裁剪较早工具输出"),
        "expected deterministic fallback note, got: {on_note}"
    );
    assert!(
        estimate_tokens_with_tools(&on_messages, &[]) < before_tokens,
        "deterministic fallback must reduce estimated tokens"
    );
    assert!(
        !on_messages.iter().any(|m| {
            m.content
                .as_deref()
                .unwrap_or("")
                .starts_with("[上下文交接摘要")
        }),
        "ON mode must not inject an empty handoff summary message"
    );
    let on_audit_actions: Vec<String> = on_agent
        .audit
        .lock()
        .unwrap()
        .entries
        .iter()
        .map(|entry| entry.event.clone())
        .collect();
    assert_eq!(on_audit_actions, vec!["compaction_fallback"]);
}

#[tokio::test]
async fn repeat_guard_nudges_then_hard_stops_with_forced_final_answer_and_events() {
    let ws = tempfile::tempdir().unwrap();
    let state = ProbeState::new();
    let mut registry = ToolRegistry::empty();
    registry.register(ProbeTool {
        label: "probe_a",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });

    let same_call = |id: &str| {
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: id.into(),
            name: "probe_a".into(),
            arguments: serde_json::json!({"b": 2, "a": 1}),
        }])
    };
    let same_call_reordered = |id: &str| {
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: id.into(),
            name: "probe_a".into(),
            arguments: serde_json::json!({"a": 1, "b": 2}),
        }])
    };

    // Nudge at 2, hard stop at 4 -> calls 1,2,3 run/guarded; call 4 triggers hard stop and
    // forces final answer with tools disabled (step 5).
    let provider = BudgetWrapupScriptedProvider::new(vec![
        Ok((same_call("c1"), None)),
        Ok((same_call_reordered("c2"), None)),
        Ok((same_call("c3"), None)),
        Ok((same_call_reordered("c4"), None)),
        Ok((ModelOutput::Text("已收敛并给出最终答复".into()), None)),
    ]);
    let agent = Agent::new(
        provider.clone(),
        registry,
        Policy::new(ws.path()),
        AgentConfig {
            repeat_guard: true,
            repeat_guard_nudge: 2,
            repeat_guard_stop: 4,
            repeat_guard_window: 8,
            max_repeated_tool_calls: 10,
            ..Default::default()
        },
    );
    let mut session = Session::new(ws.path(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "inspect",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .expect("repeat guard hard stop must end cleanly with a final answer, not an error");

    assert_eq!(outcome.final_text.as_deref(), Some("已收敛并给出最终答复"));
    assert!(!outcome.reached_model_turn_limit);
    assert_eq!(
        state.completed.lock().unwrap().len(),
        3,
        "4th repeated call must be intercepted by hard stop before execution"
    );

    let rg_events: Vec<(owo_agent_protocol::RepeatGuardKind, String, usize)> = outcome
        .events
        .iter()
        .filter_map(|ev| match ev {
            TurnEvent::RepeatGuard {
                kind, tool, count, ..
            } => Some((*kind, tool.clone(), *count)),
            _ => None,
        })
        .collect();
    assert_eq!(
        rg_events,
        vec![
            (
                owo_agent_protocol::RepeatGuardKind::Nudge,
                "probe_a".into(),
                2
            ),
            (
                owo_agent_protocol::RepeatGuardKind::Stop,
                "probe_a".into(),
                4
            ),
        ]
    );
    // Verify Chinese nudge was injected after 2nd call (visible in 3rd request)
    let seen = provider.seen_messages();
    assert_eq!(seen.len(), 5);
    assert!(
        seen[2].iter().any(|m| m.role == "user"
            && m.content
                .as_deref()
                .unwrap_or("")
                .contains("重复调用工具 probe_a 2 次")),
        "3rd model request must include Chinese repeat-guard nudge"
    );
    assert!(
        seen[4].iter().any(|m| m.role == "user"
            && m.content
                .as_deref()
                .unwrap_or("")
                .contains("已停止继续执行工具")),
        "final no-tools request must include hard-stop wrap-up instruction"
    );
}

#[tokio::test]
async fn repeat_guard_off_preserves_legacy_messages_and_events_identically() {
    let ws = tempfile::tempdir().unwrap();
    let state = ProbeState::new();
    let mut registry = ToolRegistry::empty();
    registry.register(ProbeTool {
        label: "probe_a",
        delay_ms: 0,
        class: EffectClass::Read,
        host_verified: true,
        state: Arc::clone(&state),
    });
    let same_call = |id: &str| {
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: id.into(),
            name: "probe_a".into(),
            arguments: serde_json::json!({"path": "a.txt"}),
        }])
    };
    let provider = BudgetWrapupScriptedProvider::new(vec![
        Ok((same_call("c1"), None)),
        Ok((same_call("c2"), None)),
        Ok((same_call("c3"), None)),
        Ok((ModelOutput::Text("legacy ok".into()), None)),
    ]);
    let agent = Agent::new(
        provider.clone(),
        registry,
        Policy::new(ws.path()),
        AgentConfig {
            repeat_guard: false,
            repeat_guard_nudge: 2,
            repeat_guard_stop: 3,
            max_repeated_tool_calls: 5,
            ..Default::default()
        },
    );
    let mut session = Session::new(ws.path(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "inspect",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap();

    assert_eq!(outcome.final_text.as_deref(), Some("legacy ok"));
    assert_eq!(state.completed.lock().unwrap().len(), 3);
    assert!(
        !outcome
            .events
            .iter()
            .any(|ev| matches!(ev, TurnEvent::RepeatGuard { .. })),
        "OFF mode must emit zero RepeatGuard events"
    );
    for msgs in provider.seen_messages() {
        assert!(
            !msgs
                .iter()
                .any(|m| m.content.as_deref().unwrap_or("").contains("重复调用工具")),
            "OFF mode must not inject repeat-guard reminders"
        );
    }
}

#[test]
fn completion_gate_command_classifier_covers_generic_check_and_test_tools() {
    for cmd in [
        "pytest",
        "PYTHONPATH=src pytest -q tests/test_foo.py",
        "python -m pytest",
        "python3 -m unittest discover",
        "cargo test -p my_crate",
        "cargo check --all-targets",
        "npm test",
        "npm run lint",
        "pnpm run typecheck",
        "go test ./...",
        "make test",
        "ruff check . && mypy src",
        "npx tsc --noEmit",
        "uv run pytest",
        "cd sub && jest --runInBand",
    ] {
        assert!(
            loop_guards::command_is_check_or_test(cmd, &[]),
            "expected check/test command to match: {cmd}"
        );
    }
    for non_check in [
        "ls -la",
        "cat src/lib.rs",
        "echo pytest",
        "git status",
        "python script.py",
    ] {
        assert!(
            !loop_guards::command_is_check_or_test(non_check, &[]),
            "non-check command must not match: {non_check}"
        );
    }
    assert!(loop_guards::command_is_check_or_test(
        "./scripts/custom-verify.sh",
        &["custom-verify.sh".to_string()]
    ));
}

#[tokio::test]
async fn completion_gate_fires_once_after_code_edit_without_check_and_passes_after_test() {
    let ws = tempfile::tempdir().unwrap();
    let state = ProbeState::new();
    let mut registry = ToolRegistry::empty();
    registry.register(ProbeTool {
        label: "write_file",
        delay_ms: 0,
        class: EffectClass::Write,
        host_verified: false,
        state: Arc::clone(&state),
    });
    registry.register(ProbeTool {
        label: "run_command",
        delay_ms: 0,
        class: EffectClass::Execute,
        host_verified: false,
        state: Arc::clone(&state),
    });

    // Step 1: edit code file; Step 2: prematurely declare done -> gate fires;
    // Step 3: run pytest; Step 4: declare done -> turn ends cleanly.
    let provider = BudgetWrapupScriptedProvider::new(vec![
        Ok((
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "w1".into(),
                name: "write_file".into(),
                arguments: serde_json::json!({"path": "src/app.py", "content": "x = 1\n"}),
            }]),
            None,
        )),
        Ok((ModelOutput::Text("已修改完代码".into()), None)),
        Ok((
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "t1".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "pytest -q"}),
            }]),
            None,
        )),
        Ok((ModelOutput::Text("已运行测试且全部通过".into()), None)),
    ]);

    let agent = Agent::new(
        provider.clone(),
        registry,
        Policy::new(ws.path()),
        AgentConfig {
            verification_mode: VerificationMode::Off,
            completion_gate: true,
            completion_gate_max_fires: 1,
            ..Default::default()
        },
    );
    let mut session = Session::new(ws.path(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "fix bug in src/app.py",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap();

    assert_eq!(outcome.final_text.as_deref(), Some("已运行测试且全部通过"));
    let gate_events: Vec<(usize, usize)> = outcome
        .events
        .iter()
        .filter_map(|ev| match ev {
            TurnEvent::CompletionGate {
                attempt,
                max_attempts,
                ..
            } => Some((*attempt, *max_attempts)),
            _ => None,
        })
        .collect();
    assert_eq!(gate_events, vec![(1, 1)]);
    let seen = provider.seen_messages();
    assert_eq!(seen.len(), 4);
    assert!(
        seen[2].iter().any(
            |m| m.role == "user" && m.content.as_deref().unwrap_or("").contains("系统完成检查")
        ),
        "3rd model request must include completion gate reminder"
    );
}

#[tokio::test]
async fn completion_gate_skips_non_code_stage2_low_budget_and_denied_run_command() {
    let _env_lock = super::config::AGENT_ENV_LOCK.lock().await;
    let ws = tempfile::tempdir().unwrap();

    // Case A: non-code file edit (.md / .xlsx) -> gate must NOT fire.
    {
        let state = ProbeState::new();
        let mut registry = ToolRegistry::empty();
        registry.register(ProbeTool {
            label: "write_file",
            delay_ms: 0,
            class: EffectClass::Write,
            host_verified: false,
            state: Arc::clone(&state),
        });
        registry.register(ProbeTool {
            label: "run_command",
            delay_ms: 0,
            class: EffectClass::Execute,
            host_verified: false,
            state,
        });
        let provider = BudgetWrapupScriptedProvider::new(vec![
            Ok((
                ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                    id: "w1".into(),
                    name: "write_file".into(),
                    arguments: serde_json::json!({"path": "report.md", "content": "# hi"}),
                }]),
                None,
            )),
            Ok((ModelOutput::Text("报告已写入".into()), None)),
        ]);
        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                verification_mode: VerificationMode::Off,
                completion_gate: true,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let outcome = agent
            .run_turn(
                &mut session,
                "write report",
                &crate::permissions::AutoApprover { allow: true },
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(outcome.final_text.as_deref(), Some("报告已写入"));
        assert!(!outcome
            .events
            .iter()
            .any(|e| matches!(e, TurnEvent::CompletionGate { .. })));
    }

    // Case B: budget wrap-up Stage 2 active -> gate must NOT fire.
    {
        let _cap = TestEnvVarGuard::set("OWO_USAGE_TOKEN_BUDGET", Some("1000"));
        let state = ProbeState::new();
        let mut registry = ToolRegistry::empty();
        registry.register(ProbeTool {
            label: "write_file",
            delay_ms: 0,
            class: EffectClass::Write,
            host_verified: false,
            state: Arc::clone(&state),
        });
        registry.register(ProbeTool {
            label: "run_command",
            delay_ms: 0,
            class: EffectClass::Execute,
            host_verified: false,
            state,
        });
        let provider = BudgetWrapupScriptedProvider::new(vec![
            Ok((
                ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                    id: "w1".into(),
                    name: "write_file".into(),
                    arguments: serde_json::json!({"path": "src/lib.rs", "content": "fn a(){}"}),
                }]),
                Some(TokenUsage {
                    prompt_tokens: 800,
                    completion_tokens: 50,
                    total_tokens: 850,
                }),
            )),
            Ok((ModelOutput::Text("预算紧张，先收尾".into()), None)),
        ]);
        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                verification_mode: VerificationMode::Off,
                completion_gate: true,
                budget_wrapup: true,
                budget_wrapup_ratios: (0.60, 0.80),
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let outcome = agent
            .run_turn(
                &mut session,
                "edit lib",
                &crate::permissions::AutoApprover { allow: true },
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(outcome.final_text.as_deref(), Some("预算紧张，先收尾"));
        assert!(!outcome
            .events
            .iter()
            .any(|e| matches!(e, TurnEvent::CompletionGate { .. })));
    }

    // Case C: run_command unavailable (not registered / disabled) -> gate must NOT fire.
    {
        let state = ProbeState::new();
        let mut registry = ToolRegistry::empty();
        registry.register(ProbeTool {
            label: "write_file",
            delay_ms: 0,
            class: EffectClass::Write,
            host_verified: false,
            state,
        });
        let provider = BudgetWrapupScriptedProvider::new(vec![
            Ok((
                ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                    id: "w1".into(),
                    name: "write_file".into(),
                    arguments: serde_json::json!({"path": "src/lib.rs", "content": "fn a(){}"}),
                }]),
                None,
            )),
            Ok((ModelOutput::Text("无法跑命令，直接完成".into()), None)),
        ]);
        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                verification_mode: VerificationMode::Off,
                completion_gate: true,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let outcome = agent
            .run_turn(
                &mut session,
                "edit lib",
                &crate::permissions::AutoApprover { allow: true },
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(outcome.final_text.as_deref(), Some("无法跑命令，直接完成"));
        assert!(!outcome
            .events
            .iter()
            .any(|e| matches!(e, TurnEvent::CompletionGate { .. })));
    }
}

#[tokio::test]
async fn completion_gate_off_preserves_legacy_turn_messages_and_events_identically() {
    let ws = tempfile::tempdir().unwrap();
    let state = ProbeState::new();
    let mut registry = ToolRegistry::empty();
    registry.register(ProbeTool {
        label: "write_file",
        delay_ms: 0,
        class: EffectClass::Write,
        host_verified: false,
        state: Arc::clone(&state),
    });
    registry.register(ProbeTool {
        label: "run_command",
        delay_ms: 0,
        class: EffectClass::Execute,
        host_verified: false,
        state,
    });
    let provider = BudgetWrapupScriptedProvider::new(vec![
        Ok((
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "w1".into(),
                name: "write_file".into(),
                arguments: serde_json::json!({"path": "src/main.rs", "content": "fn main(){}"}),
            }]),
            None,
        )),
        Ok((ModelOutput::Text("直接完成".into()), None)),
    ]);
    let agent = Agent::new(
        provider.clone(),
        registry,
        Policy::new(ws.path()),
        AgentConfig {
            verification_mode: VerificationMode::Off,
            completion_gate: false,
            ..Default::default()
        },
    );
    let mut session = Session::new(ws.path(), "test-model", None);
    let outcome = agent
        .run_turn(
            &mut session,
            "edit main",
            &crate::permissions::AutoApprover { allow: true },
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap();

    assert_eq!(outcome.final_text.as_deref(), Some("直接完成"));
    assert_eq!(provider.seen_messages().len(), 2);
    assert!(
        !outcome
            .events
            .iter()
            .any(|e| matches!(e, TurnEvent::CompletionGate { .. })),
        "OFF mode must emit zero CompletionGate events"
    );
}

#[tokio::test]
async fn completion_gate_on_does_not_leak_fs_progress_when_no_progress_count_fs_changes_is_off() {
    struct FakeRunCommandWriter;
    #[async_trait::async_trait]
    impl crate::tools::Tool for FakeRunCommandWriter {
        fn spec(&self) -> crate::tools::ToolSpec {
            crate::tools::ToolSpec {
                name: "run_command".into(),
                description: "fake command".into(),
                input_schema: serde_json::json!({
                    "type": "object",
                    "properties": {"create": {"type": "string"}},
                    "required": ["create"]
                }),
                effect: None,
            }
        }
        async fn run(
            &self,
            ctx: &mut crate::tools::ToolContext<'_>,
            args: serde_json::Value,
        ) -> Result<serde_json::Value, String> {
            let name = args["create"].as_str().unwrap();
            std::fs::write(ctx.workspace.join(name), "generated output").unwrap();
            Ok(serde_json::json!({"command": "python gen.py", "exit_code": 0}))
        }
    }

    let ws = tempfile::tempdir().unwrap();
    let mut registry = ToolRegistry::empty();
    registry.register(FakeRunCommandWriter);
    let provider = RecordingScriptedProvider::new(vec![
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "cmd-1".into(),
            name: "run_command".into(),
            arguments: serde_json::json!({"create": "out1.xlsx"}),
        }]),
        ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
            id: "cmd-2".into(),
            name: "run_command".into(),
            arguments: serde_json::json!({"create": "out2.xlsx"}),
        }]),
        ModelOutput::Text("done".into()),
    ]);
    let agent = Agent::new(
        provider,
        registry,
        Policy::new(ws.path()),
        AgentConfig {
            verification_mode: VerificationMode::Off,
            no_progress_turns: 2,
            no_progress_grace_turns: 8,
            no_progress_count_fs_changes: false,
            completion_gate: true,
            ..Default::default()
        },
    );
    let mut session = Session::new(ws.path(), "test-model", None);
    let approver = crate::permissions::AutoApprover { allow: true };
    let outcome = agent
        .run_turn(
            &mut session,
            "generate files",
            &approver,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap();

    let no_progress_events: Vec<&str> = outcome
        .events
        .iter()
        .filter_map(|event| match event {
            TurnEvent::Compaction { summary } if summary.starts_with("no_progress_nudge ") => {
                Some(summary.as_str())
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        no_progress_events.len(),
        1,
        "completion_gate=on must not set run_command_fs_changed when no_progress_count_fs_changes is off"
    );
}

#[tokio::test]
async fn length_salvage_metadata_emits_turn_event_and_empty_metadata_emits_none() {
    struct SalvageMetadataProvider {
        records: Vec<crate::gateway::LengthSalvageRecord>,
    }

    #[async_trait::async_trait]
    impl ModelProvider for SalvageMetadataProvider {
        async fn complete(
            &self,
            _messages: &[ChatMessage],
            _tools: &[ToolSpec],
        ) -> Result<ModelOutput, String> {
            Ok(ModelOutput::Text("done".into()))
        }

        async fn complete_stream_with_reasoning_and_model_observed(
            &self,
            _model: Option<&str>,
            _messages: &[ChatMessage],
            _tools: &[ToolSpec],
            _on_chunk: &mut (dyn FnMut(StreamChunk) + Send),
        ) -> Result<crate::gateway::ObservedModelOutput, String> {
            Ok(crate::gateway::ObservedModelOutput {
                reasoning_replay: None,
                output: ModelOutput::Text("done".into()),
                metadata: ModelCallMetadata {
                    length_salvage: self.records.clone(),
                    ..ModelCallMetadata::default()
                },
            })
        }
    }

    let ws = tempfile::tempdir().unwrap();
    let expected = crate::gateway::LengthSalvageRecord {
        kind: owo_agent_protocol::LengthSalvageKind::ContinueText,
        continuation: 1,
        max_continuations: 2,
        message:
            "length_salvage: continuing truncated text output (continuation=1/2, partial_chars=42)"
                .to_string(),
    };

    // Case 1: provider returns a length_salvage record -> TurnEvent::LengthSalvage emitted once.
    let agent = Agent::new(
        Arc::new(SalvageMetadataProvider {
            records: vec![expected.clone()],
        }),
        ToolRegistry::empty(),
        Policy::new(ws.path()),
        AgentConfig {
            verification_mode: VerificationMode::Off,
            ..Default::default()
        },
    );
    let mut session = Session::new(ws.path(), "test-model", None);
    let mut streamed_events = Vec::new();
    let outcome = agent
        .run_turn(
            &mut session,
            "write summary",
            &crate::permissions::AutoApprover { allow: true },
            &AtomicBool::new(false),
            &mut |ev| streamed_events.push(ev.clone()),
        )
        .await
        .unwrap();

    let extract = |events: &[TurnEvent]| {
        events
            .iter()
            .filter_map(|ev| match ev {
                TurnEvent::LengthSalvage {
                    kind,
                    continuation,
                    max_continuations,
                    message,
                } => Some((*kind, *continuation, *max_continuations, message.clone())),
                _ => None,
            })
            .collect::<Vec<_>>()
    };

    let from_outcome = extract(&outcome.events);
    let from_callback = extract(&streamed_events);
    assert_eq!(from_outcome.len(), 1);
    assert_eq!(from_callback, from_outcome);
    assert_eq!(
        from_outcome[0],
        (
            expected.kind,
            expected.continuation,
            expected.max_continuations,
            expected.message,
        )
    );

    // Case 2: provider returns empty length_salvage -> zero TurnEvent::LengthSalvage emitted.
    let clean_agent = Agent::new(
        Arc::new(SalvageMetadataProvider {
            records: Vec::new(),
        }),
        ToolRegistry::empty(),
        Policy::new(ws.path()),
        AgentConfig {
            verification_mode: VerificationMode::Off,
            ..Default::default()
        },
    );
    let mut clean_session = Session::new(ws.path(), "test-model", None);
    let mut clean_streamed = Vec::new();
    let clean_outcome = clean_agent
        .run_turn(
            &mut clean_session,
            "write summary",
            &crate::permissions::AutoApprover { allow: true },
            &AtomicBool::new(false),
            &mut |ev| clean_streamed.push(ev.clone()),
        )
        .await
        .unwrap();

    assert!(extract(&clean_outcome.events).is_empty());
    assert!(extract(&clean_streamed).is_empty());
}

#[tokio::test]
async fn prompt_converge_only_active_with_prompt_v2() {
    let ws = tempfile::tempdir().unwrap();

    // Case 1: prompt_v2=false, prompt_converge=true -> legacy prompt unchanged.
    {
        let provider = RecordingScriptedProvider::new(vec![ModelOutput::Text("ok".into())]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new(ws.path()),
            AgentConfig {
                prompt_v2: false,
                prompt_converge: true,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        agent
            .run_turn(
                &mut session,
                "hello",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        let reqs = provider.requests();
        let sys = reqs[0].messages[0].content.as_deref().unwrap_or_default();
        assert_eq!(sys, build_system_prompt(None, ""));
        assert!(!sys.contains("快速收敛"));
    }

    // Case 2: prompt_v2=true, prompt_converge=false -> exact v2 prompt bytes.
    {
        let provider = RecordingScriptedProvider::new(vec![ModelOutput::Text("ok".into())]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new(ws.path()),
            AgentConfig {
                prompt_v2: true,
                prompt_converge: false,
                verification_mode: VerificationMode::Off,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        agent
            .run_turn(
                &mut session,
                "hello",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        let reqs = provider.requests();
        let sys = reqs[0].messages[0].content.as_deref().unwrap_or_default();
        assert_eq!(
            sys,
            build_system_prompt_v2(None, "", PromptVerificationGuidance::Off)
        );
        assert!(!sys.contains("快速收敛"));
    }

    // Case 3: prompt_v2=true, prompt_converge=true -> includes convergence clause.
    {
        let provider = RecordingScriptedProvider::new(vec![ModelOutput::Text("ok".into())]);
        let agent = Agent::new(
            provider.clone(),
            ToolRegistry::new(),
            Policy::new(ws.path()),
            AgentConfig {
                prompt_v2: true,
                prompt_converge: true,
                verification_mode: VerificationMode::Off,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        agent
            .run_turn(
                &mut session,
                "hello",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        let reqs = provider.requests();
        let sys = reqs[0].messages[0].content.as_deref().unwrap_or_default();
        assert!(sys.contains("快速收敛"));
        assert!(sys.contains("相关测试通过后立即停止修改并汇报结果"));
    }
}

#[tokio::test]
async fn green_wrapup_fires_only_after_passing_check_nudges_then_hard_stops_and_skips_clean_finish()
{
    struct RecordingExitCommandTool {
        executed: Arc<Mutex<Vec<String>>>,
    }

    #[async_trait::async_trait]
    impl crate::tools::Tool for RecordingExitCommandTool {
        fn spec(&self) -> crate::tools::ToolSpec {
            crate::tools::ToolSpec {
                name: "run_command".into(),
                description: "fake command returning configured exit_code".into(),
                input_schema: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "command": {"type": "string"},
                        "exit_code": {"type": "integer"}
                    },
                    "required": ["command"]
                }),
                effect: None,
            }
        }

        async fn run(
            &self,
            _ctx: &mut crate::tools::ToolContext<'_>,
            args: serde_json::Value,
        ) -> Result<serde_json::Value, String> {
            let cmd = args["command"].as_str().unwrap_or_default().to_string();
            let code = args["exit_code"].as_i64().unwrap_or(0);
            self.executed.lock().unwrap().push(cmd.clone());
            Ok(serde_json::json!({"command": cmd, "exit_code": code}))
        }
    }

    struct RecordingWriteTool {
        executed_paths: Arc<Mutex<Vec<String>>>,
    }

    #[async_trait::async_trait]
    impl crate::tools::Tool for RecordingWriteTool {
        fn spec(&self) -> crate::tools::ToolSpec {
            crate::tools::ToolSpec {
                name: "write_file".into(),
                description: "fake write_file".into(),
                input_schema: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": {"type": "string"},
                        "content": {"type": "string"}
                    },
                    "required": ["path", "content"]
                }),
                effect: None,
            }
        }

        async fn run(
            &self,
            _ctx: &mut crate::tools::ToolContext<'_>,
            args: serde_json::Value,
        ) -> Result<serde_json::Value, String> {
            let path = args["path"].as_str().unwrap_or_default().to_string();
            self.executed_paths.lock().unwrap().push(path.clone());
            Ok(serde_json::json!({"path": path, "written": true}))
        }
    }

    let ws = tempfile::tempdir().unwrap();

    // Case A: failed check does NOT trigger green_wrapup; green check -> extra tool call nudges
    // (without executing); second extra tool call hard-stops with tools disabled.
    {
        let ran_cmds = Arc::new(Mutex::new(Vec::<String>::new()));
        let written_paths = Arc::new(Mutex::new(Vec::<String>::new()));
        let mut registry = ToolRegistry::empty();
        registry.register(RecordingWriteTool {
            executed_paths: Arc::clone(&written_paths),
        });
        registry.register(RecordingExitCommandTool {
            executed: Arc::clone(&ran_cmds),
        });

        let provider = RecordingScriptedProvider::new(vec![
            // 1. Edit code file.
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "w1".into(),
                name: "write_file".into(),
                arguments: serde_json::json!({"path": "src/app.py", "content": "x = 1\n"}),
            }]),
            // 2. Run pytest -> FAILS (exit_code = 1). Must NOT arm green_wrapup.
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "t1".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "pytest -q", "exit_code": 1}),
            }]),
            // 3. Fix code file again -> MUST execute normally.
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "w2".into(),
                name: "write_file".into(),
                arguments: serde_json::json!({"path": "src/app.py", "content": "x = 2\n"}),
            }]),
            // 4. Run pytest -> PASSES (exit_code = 0). Arms green_wrapup.
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "t2".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "pytest -q", "exit_code": 0}),
            }]),
            // 5. Model tries to write a throwaway probe script -> NUDGE (not executed!).
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "w3".into(),
                name: "write_file".into(),
                arguments: serde_json::json!({"path": "tmp_probe.py", "content": "print(1)\n"}),
            }]),
            // 6. Model ignores reminder and tries to edit CHANGELOG.md -> HARD STOP (not executed!).
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "w4".into(),
                name: "write_file".into(),
                arguments: serde_json::json!({"path": "CHANGELOG.md", "content": "- fix\n"}),
            }]),
            // 7. No-tools forced final answer.
            ModelOutput::Text("已修复 src/app.py 且 pytest 全部通过。".into()),
        ]);

        let agent = Agent::new(
            provider.clone(),
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                verification_mode: VerificationMode::Off,
                green_wrapup: true,
                green_wrapup_max_fires: 1,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let approver = crate::permissions::AutoApprover { allow: true };
        let outcome = agent
            .run_turn(
                &mut session,
                "fix bug in src/app.py",
                &approver,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();

        assert_eq!(
            outcome.final_text.as_deref(),
            Some("已修复 src/app.py 且 pytest 全部通过。")
        );
        assert!(!outcome.reached_model_turn_limit);
        // Only the two real fixes executed; tmp_probe.py and CHANGELOG.md were intercepted.
        assert_eq!(
            *written_paths.lock().unwrap(),
            vec!["src/app.py".to_string(), "src/app.py".to_string()]
        );
        assert_eq!(ran_cmds.lock().unwrap().len(), 2);

        let gw_events: Vec<(owo_agent_protocol::GreenWrapupKind, usize, usize)> = outcome
            .events
            .iter()
            .filter_map(|ev| match ev {
                TurnEvent::GreenWrapup {
                    kind,
                    attempt,
                    max_attempts,
                    ..
                } => Some((*kind, *attempt, *max_attempts)),
                _ => None,
            })
            .collect();
        assert_eq!(
            gw_events,
            vec![
                (owo_agent_protocol::GreenWrapupKind::Nudge, 1, 1),
                (owo_agent_protocol::GreenWrapupKind::Stop, 2, 1),
            ]
        );

        let reqs = provider.requests();
        assert_eq!(reqs.len(), 7);
        // Request 6 (after nudge) includes the Chinese convergence reminder.
        assert!(reqs[5].messages.iter().any(|m| {
            m.role == "user" && m.content.as_deref().unwrap_or("").contains("系统收敛提示")
        }));
        // Request 7 (after hard-stop) has tools disabled.
        assert!(reqs[6].tool_names.is_empty());
    }

    // Case B: green check followed directly by final answer -> zero GreenWrapup events.
    {
        let ran_cmds = Arc::new(Mutex::new(Vec::<String>::new()));
        let written_paths = Arc::new(Mutex::new(Vec::<String>::new()));
        let mut registry = ToolRegistry::empty();
        registry.register(RecordingWriteTool {
            executed_paths: Arc::clone(&written_paths),
        });
        registry.register(RecordingExitCommandTool {
            executed: Arc::clone(&ran_cmds),
        });

        let provider = RecordingScriptedProvider::new(vec![
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "w1".into(),
                name: "write_file".into(),
                arguments: serde_json::json!({"path": "src/app.py", "content": "x = 2\n"}),
            }]),
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "t1".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "pytest -q", "exit_code": 0}),
            }]),
            ModelOutput::Text("修复并验证完成。".into()),
        ]);

        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                verification_mode: VerificationMode::Off,
                green_wrapup: true,
                green_wrapup_max_fires: 1,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let outcome = agent
            .run_turn(
                &mut session,
                "fix bug",
                &crate::permissions::AutoApprover { allow: true },
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert!(
            !outcome
                .events
                .iter()
                .any(|ev| matches!(ev, TurnEvent::GreenWrapup { .. })),
            "clean finish after green test must not emit GreenWrapup"
        );
    }

    // Case C: green_wrapup=false -> extra tool calls after green check execute normally.
    {
        let ran_cmds = Arc::new(Mutex::new(Vec::<String>::new()));
        let written_paths = Arc::new(Mutex::new(Vec::<String>::new()));
        let mut registry = ToolRegistry::empty();
        registry.register(RecordingWriteTool {
            executed_paths: Arc::clone(&written_paths),
        });
        registry.register(RecordingExitCommandTool {
            executed: Arc::clone(&ran_cmds),
        });

        let provider = RecordingScriptedProvider::new(vec![
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "w1".into(),
                name: "write_file".into(),
                arguments: serde_json::json!({"path": "src/app.py", "content": "x = 2\n"}),
            }]),
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "t1".into(),
                name: "run_command".into(),
                arguments: serde_json::json!({"command": "pytest -q", "exit_code": 0}),
            }]),
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "w2".into(),
                name: "write_file".into(),
                arguments: serde_json::json!({"path": "extra.py", "content": "y = 1\n"}),
            }]),
            ModelOutput::Text("完成".into()),
        ]);

        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                verification_mode: VerificationMode::Off,
                green_wrapup: false,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let outcome = agent
            .run_turn(
                &mut session,
                "fix bug",
                &crate::permissions::AutoApprover { allow: true },
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();
        assert_eq!(
            *written_paths.lock().unwrap(),
            vec!["src/app.py".to_string(), "extra.py".to_string()]
        );
        assert!(!outcome
            .events
            .iter()
            .any(|ev| matches!(ev, TurnEvent::GreenWrapup { .. })));
    }
}

#[tokio::test]
async fn block_official_fix_intercepts_pr_commit_patch_lookups_and_allows_docs_and_local_git() {
    struct RecordingNetOrCmdTool {
        name: &'static str,
        arg_key: &'static str,
        executed: Arc<Mutex<Vec<String>>>,
    }

    #[async_trait::async_trait]
    impl crate::tools::Tool for RecordingNetOrCmdTool {
        fn spec(&self) -> crate::tools::ToolSpec {
            crate::tools::ToolSpec {
                name: self.name.into(),
                description: format!("fake {}", self.name),
                input_schema: serde_json::json!({
                    "type": "object",
                    "properties": {
                        (self.arg_key): {"type": "string"}
                    },
                    "required": [self.arg_key]
                }),
                effect: None,
            }
        }

        async fn run(
            &self,
            _ctx: &mut crate::tools::ToolContext<'_>,
            args: serde_json::Value,
        ) -> Result<serde_json::Value, String> {
            let val = args[self.arg_key].as_str().unwrap_or_default().to_string();
            self.executed.lock().unwrap().push(val.clone());
            Ok(serde_json::json!({"ok": true, "input": val}))
        }
    }

    let ws = tempfile::tempdir().unwrap();

    // Case 1: block_official_fix = true -> blocks PR/commit/patch lookups across web_fetch,
    // web_search, and run_command, while still allowing public docs and local git diff.
    {
        let executed = Arc::new(Mutex::new(Vec::<String>::new()));
        let mut registry = ToolRegistry::empty();
        registry.register(RecordingNetOrCmdTool {
            name: "web_fetch",
            arg_key: "url",
            executed: Arc::clone(&executed),
        });
        registry.register(RecordingNetOrCmdTool {
            name: "web_search",
            arg_key: "query",
            executed: Arc::clone(&executed),
        });
        registry.register(RecordingNetOrCmdTool {
            name: "run_command",
            arg_key: "command",
            executed: Arc::clone(&executed),
        });

        let provider = RecordingScriptedProvider::new(vec![
            ModelOutput::ToolCalls(vec![
                crate::gateway::ToolCall {
                    id: "c1".into(),
                    name: "web_fetch".into(),
                    arguments: serde_json::json!({"url": "https://github.com/org/repo/pull/123"}),
                },
                crate::gateway::ToolCall {
                    id: "c2".into(),
                    name: "web_search".into(),
                    arguments: serde_json::json!({"query": "marshmallow PR #2145"}),
                },
                crate::gateway::ToolCall {
                    id: "c3".into(),
                    name: "run_command".into(),
                    arguments: serde_json::json!({"command": "curl -sL https://github.com/org/repo/commit/abcdef12.diff"}),
                },
                crate::gateway::ToolCall {
                    id: "c4".into(),
                    name: "web_fetch".into(),
                    arguments: serde_json::json!({"url": "https://docs.python.org/3/library/json.html"}),
                },
                crate::gateway::ToolCall {
                    id: "c5".into(),
                    name: "run_command".into(),
                    arguments: serde_json::json!({"command": "git diff"}),
                },
            ]),
            ModelOutput::Text("已通过本地排查与官方文档完成定位。".into()),
        ]);

        let agent = Agent::new(
            provider.clone(),
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                verification_mode: VerificationMode::Off,
                block_official_fix: true,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let outcome = agent
            .run_turn(
                &mut session,
                "diagnose issue",
                &crate::permissions::AutoApprover { allow: true },
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();

        // Only the docs URL and local `git diff` actually executed.
        assert_eq!(
            *executed.lock().unwrap(),
            vec![
                "https://docs.python.org/3/library/json.html".to_string(),
                "git diff".to_string(),
            ]
        );

        let blocked_events: Vec<(String, String)> = outcome
            .events
            .iter()
            .filter_map(|ev| match ev {
                TurnEvent::OfficialFixBlock { tool, query, .. } => {
                    Some((tool.clone(), query.clone()))
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            blocked_events,
            vec![
                (
                    "web_fetch".to_string(),
                    "https://github.com/org/repo/pull/123".to_string()
                ),
                ("web_search".to_string(), "marshmallow PR #2145".to_string()),
                (
                    "run_command".to_string(),
                    "curl -sL https://github.com/org/repo/commit/abcdef12.diff".to_string()
                ),
            ]
        );

        // Model received normal tool error explaining lookup is disabled.
        let reqs = provider.requests();
        assert_eq!(reqs.len(), 2);
        let tool_msgs: Vec<&str> = reqs[1]
            .messages
            .iter()
            .filter(|m| m.role == "tool")
            .filter_map(|m| m.content.as_deref())
            .collect();
        assert_eq!(tool_msgs.len(), 5);
        assert!(tool_msgs[0].contains("official_fix_blocked"));
        assert!(tool_msgs[1].contains("official_fix_blocked"));
        assert!(tool_msgs[2].contains("official_fix_blocked"));
    }

    // Case 2: block_official_fix = false (default) -> zero blocks, zero OfficialFixBlock events.
    {
        let executed = Arc::new(Mutex::new(Vec::<String>::new()));
        let mut registry = ToolRegistry::empty();
        registry.register(RecordingNetOrCmdTool {
            name: "web_fetch",
            arg_key: "url",
            executed: Arc::clone(&executed),
        });

        let provider = RecordingScriptedProvider::new(vec![
            ModelOutput::ToolCalls(vec![crate::gateway::ToolCall {
                id: "c1".into(),
                name: "web_fetch".into(),
                arguments: serde_json::json!({"url": "https://github.com/org/repo/pull/123"}),
            }]),
            ModelOutput::Text("ok".into()),
        ]);

        let agent = Agent::new(
            provider,
            registry,
            Policy::new(ws.path()),
            AgentConfig {
                verification_mode: VerificationMode::Off,
                block_official_fix: false,
                ..Default::default()
            },
        );
        let mut session = Session::new(ws.path(), "test-model", None);
        let outcome = agent
            .run_turn(
                &mut session,
                "diagnose issue",
                &crate::permissions::AutoApprover { allow: true },
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .await
            .unwrap();

        assert_eq!(
            *executed.lock().unwrap(),
            vec!["https://github.com/org/repo/pull/123".to_string()]
        );
        assert!(
            !outcome
                .events
                .iter()
                .any(|ev| matches!(ev, TurnEvent::OfficialFixBlock { .. })),
            "OFF mode must emit zero OfficialFixBlock events"
        );
    }
}
