//! Single Agent turn execution loop.
//!
//! The public Agent API and long-lived configuration stay in `mod.rs`; this module owns
//! one turn's request/stream/tool/verification/completion lifecycle.

use super::*;

/// Opt-in helper (`OWO_AGENT_NO_PROGRESS_SKIP_BLOCKED=1`):
/// returns `true` ONLY for:
/// 1. Host permission denial (`prep.approval.is_none() && prep.guard_error.is_none()`);
/// 2. Runtime command-guard or sandbox denial returned from execution;
/// 3. `run_command` exiting with `127` (command not found).
///
/// Pre-execution `guard_error` rejections (schema validation failure, invalid JSON args,
/// unknown/disabled tools, verification_plan preflight, `PreToolUse` hook blocks, loop guard)
/// MUST return `false` so they still count toward `no_progress_model_calls`.
fn is_blocked_or_command_not_found(
    call: &crate::gateway::ToolCall,
    prep: &PreparedCall,
    result: &Result<serde_json::Value, String>,
) -> bool {
    if prep.guard_error.is_some() {
        return false;
    }
    if prep.approval.is_none() {
        return true;
    }
    match result {
        Err(err) => {
            err.starts_with("permission denied:")
                || err.starts_with("命令命中危险模式")
                || err.starts_with("沙箱拒绝执行")
                || err.starts_with("搜索沙箱拒绝执行")
                || err.starts_with("检索沙箱拒绝执行")
        }
        Ok(value) if call.name == "run_command" => {
            value.get("exit_code").and_then(serde_json::Value::as_i64) == Some(127)
        }
        _ => false,
    }
}

impl Agent {
    /// 回合执行主体：`run_turn` / `run_turn_with_asker` / `run_turn_with_images` 共用。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn run_turn_inner(
        &self,
        session: &mut Session,
        prompt: &str,
        images: &[crate::gateway::MessageImage],
        approver: &dyn Approver,
        abort: &AtomicBool,
        on_event: &mut (dyn FnMut(&TurnEvent) + Send),
        questioner: Option<&dyn crate::question::Questioner>,
        options: &TurnExecutionOptions,
    ) -> Result<TurnOutcome, AgentError> {
        let started_at = Utc::now().to_rfc3339();
        let started = std::time::Instant::now();
        let turn_id = match options.turn_id.as_deref() {
            Some(id) => owo_agent_protocol::canonical_turn_id(id)
                .ok_or_else(|| AgentError::Session("turn/invalid_id".into()))?,
            None => uuid::Uuid::new_v4().to_string(),
        };
        let mut usage = TokenUsage::default();
        let mut model_calls = Vec::new();
        session.transient_model_calls.clear();
        session.active_task_context = Some(
            crate::task_context::ResolvedTaskContext::for_single_turn(&turn_id, prompt),
        );
        // A durable host turn retains its admitted input even when cancellation
        // arrived before execution. Non-durable compatibility calls keep the
        // original early-abort behavior.
        if abort.load(Ordering::Acquire) && options.session_checkpoint.is_none() {
            return Err(AgentError::Aborted);
        }
        let turn_policy = self
            .policy
            .for_workspace(session.workspace.clone())
            .map_err(AgentError::Session)?;
        let turn_policy = if options.read_only {
            turn_policy.read_only_scope()
        } else {
            turn_policy
        };
        let mut usage_known = true;
        let mut model_requests = 0usize;
        // §9.2：turn 入口建立统一预算（None = 不限时，仅记账不强制）；
        // §9.3：阶段耗时瀑布按发生顺序累积。
        let mut budget = DeadlineBudget::new(self.config.turn_deadline, PhaseBudgets::default());
        let mut phase_timings: Vec<PhaseTiming> = Vec::new();
        // 新回合代表从当前历史继续发展，旧的 rewind/undo 分支不能再恢复。
        session.redo_stack.clear();
        session.message_redo_stack.clear();
        // 指令文件按目录层级发现（根 → 进程 cwd，Codex 同级语义）：越靠近工作目录的
        // AGENTS.md/CLAUDE.md 越具体；cwd 不在工作区内时退化为仅根目录。
        // 纯对话模式不注入这些规则：它们面向"在这个仓库里改代码"，会挤占上下文并诱导 Agent 语义。
        // 会话模式是持久化事实；options 只做请求侧确认。任一侧为 Chat 都按纯对话执行，
        // 避免调用方漏传 options.mode 时把本地工具/hook 带进纯对话。
        let chat_mode = options.mode.is_chat() || session.mode.is_chat();
        let rules = match std::env::current_dir() {
            Ok(cwd) => load_project_rules_for_mode(chat_mode, &session.workspace, &cwd),
            Err(_) => {
                if chat_mode {
                    String::new()
                } else {
                    load_project_rules(&session.workspace)
                }
            }
        };
        let mut system = if chat_mode {
            // 纯对话模式换一套面向问答的提示：不要求验证计划、不鼓励"执行到底"，
            // 只要求结论先行、给出处、别编造。时间锚点避免把训练截止日当成今天。
            let mut prompt = build_chat_system_prompt(session.system_prompt.as_deref(), &rules);
            prompt.push_str("\n\n");
            prompt.push_str(&chat_time_context(chrono::Local::now()));
            prompt
        } else if self.config.prompt_v2 {
            let guidance = match self.config.verification_mode {
                VerificationMode::Strict => PromptVerificationGuidance::Strict,
                VerificationMode::Advisory => PromptVerificationGuidance::Advisory,
                VerificationMode::Off => PromptVerificationGuidance::Off,
            };
            build_system_prompt_v2_with_flags(
                session.system_prompt.as_deref(),
                &rules,
                guidance,
                PromptV2Options {
                    prompt_rootfix: self.config.prompt_rootfix,
                    prompt_converge: self.config.prompt_converge,
                },
            )
        } else {
            build_system_prompt(session.system_prompt.as_deref(), &rules)
        };
        // 技能会间接调用本地文件/命令，纯对话模式（或 use_skill 被配置隐藏时）不注入技能目录。
        if !chat_mode
            && !self.tool_hidden_by_config("use_skill")
            && !self.skills.list_enabled().is_empty()
        {
            let mut catalog = vec!["可用技能（通过 use_skill 工具按名调用）：".to_string()];
            for skill in self.skills.list_enabled() {
                catalog.push(format!("- {}：{}", skill.name, skill.description));
            }
            system.push_str("\n\n");
            system.push_str(&catalog.join("\n"));
        }
        // Opt-in (`OWO_AGENT_ENV_BOOTSTRAP=1`): append bounded <=2KB workspace snapshot
        // AFTER static system prompt so cross-session static prefix stays intact.
        if !chat_mode && self.config.env_bootstrap {
            let bootstrap = build_environment_bootstrap(&session.workspace);
            if !bootstrap.is_empty() {
                system.push_str("\n\n");
                system.push_str(&bootstrap);
            }
        }
        let mut messages = vec![ChatMessage::system(system)];
        messages.extend(session.messages.iter().cloned());
        let mut user_message = ChatMessage::user_with_images(prompt.to_string(), images.to_vec());
        user_message.input = options.input.clone();
        messages.push(user_message);
        // 存量历史可能带非法序列（压缩切分、中断半截、外部导入）：发请求前归一。
        sanitize_history(&mut messages);
        checkpoint::checkpoint_messages(session, &messages, options)?;
        if abort.load(Ordering::Acquire) {
            return Err(AgentError::Aborted);
        }
        // A2-1 UserPromptSubmit hook：exit 2 = 拒绝本回合（敏感词门卫/强制工单号等
        // 确定性控制），stderr 回喂模型与用户。
        // 纯对话模式不执行工作区 hooks：hook 命令本身就是本机进程，会读写文件/跑命令，
        // 与「不碰本机」的承诺冲突；与不注入 AGENTS.md/技能保持同一口径。
        let hooks = if chat_mode {
            crate::hooks::HookManager::default()
        } else {
            self.hooks_snapshot()
        };
        if !hooks.is_empty() {
            let outcome = hooks
                .run(
                    crate::hooks::HookEvent::UserPromptSubmit,
                    &serde_json::json!({ "prompt": prompt, "session_id": session.id }),
                )
                .await;
            if let crate::hooks::HookOutcome::Blocked(stderr) = outcome {
                self.audit
                    .lock()
                    .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                    .record(
                        &session.id,
                        "hook_user_prompt_submit",
                        None,
                        Some(false),
                        format!("阻断：{stderr}"),
                    );
                return Err(AgentError::HookBlocked(stderr));
            }
        }
        let tools = self
            .visible_tool_specs()
            .into_iter()
            // 纯对话模式：只留联网检索与提问；本地文件/命令/桌面工具既不下发也不可执行
            // （下面的 schema 校验会用本轮 tools 列表拒绝模型臆造的工具名）。
            .filter(|_| self.provider.supports_tools())
            .filter(|spec| {
                !chat_mode
                    || crate::agent::CHAT_MODE_TOOLS.contains(&spec.name.as_str())
                    || (self.chat_dispatch_enabled && spec.name == "owobot_delegate")
            })
            .filter(|spec| {
                !turn_policy.is_read_only()
                    || spec.effect.as_ref().is_some_and(|effect| {
                        effect.class == EffectClass::Read && effect.host_verified_readonly
                    })
            })
            .collect();
        // §9.3：schema 预算——超限时压缩描述/剥离噪声键（不删工具），
        // 并计算稳定指纹（provider schema 缓存复用的 key 基础）。
        let (tools, schema_report) =
            crate::schema_budget::enforce_budget(tools, crate::schema_budget::budget_from_env());

        let mut events = Vec::new();
        let mut final_text = None;
        let mut steps = 0usize;
        // 空回答静默重试计数（见 EMPTY_REPLY_RETRIES）。
        let mut empty_retries = 0usize;
        // 非法工具参数 JSON 的工具级错误自修复计数（opt-in）。
        let mut malformed_tool_arg_recoveries = 0usize;
        // 循环保护状态（本回合内）：工具调用总量 + 「同一 name/参数」重复计数。
        let mut tool_calls_seen = 0usize;
        let mut call_signatures: HashMap<String, usize> = HashMap::new();
        // Opt-in (`OWO_AGENT_DEDUP_READS=1`): (path, offset, limit, number_opt) -> (step, sha256).
        type ReadDedupKey = (String, u64, u64, Option<bool>);
        let mut read_dedup_cache: HashMap<ReadDedupKey, (usize, String)> = HashMap::new();
        // 事件出口共享单元：嵌套子代理（subagent/explore）要能在父回合 await 期间
        // **即时**回传工具进度与审批请求（审批卡必须立刻到达客户端，否则子代理会
        // 一直等一个到不了的决定，直到审批超时——"卡死"的根因）。
        let event_cell: EventCell<'_> = Arc::new(Mutex::new(on_event));
        let nested_sink: crate::subagent::TurnEventSink<'_> = {
            let cell = Arc::clone(&event_cell);
            Arc::new(move |event: &TurnEvent| {
                // 中毒也继续转发（与仓库既有锁处理口径一致）：静默丢弃事件会让
                // 子代理进度/审批卡凭空消失，比"带毒继续"危险得多。
                let mut forward = cell.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                forward(event);
            })
        };

        let mut model_turns = 0usize;
        let mut reached_model_turn_limit = false;
        let mut budget_exhausted = false;
        let mut budget_wrapup_announced: Option<BudgetWrapupStage> = None;
        let mut turn_completion_status = None;
        let mut validation_feedback_fingerprints = std::collections::BTreeSet::new();
        // 无进展强制收敛状态（opt-in，默认 no_progress_turns == 0 关闭）：
        // 统计连续未产生成功工作区文件写入的模型调用次数与当前催促阶段（0/1/2）。
        let mut no_progress_model_calls = 0usize;
        let mut no_progress_stage = 0u8;
        // 重复工具调用守卫（Item 2）与通用代码完成检查闸门（Item 4）状态。
        let mut repeat_guard = loop_guards::RepeatGuardTracker::new(
            self.config.repeat_guard,
            self.config.repeat_guard_nudge,
            self.config.repeat_guard_stop,
            self.config.repeat_guard_window,
        );
        let mut repeat_guard_stop_reason: Option<(String, usize)> = None;
        let mut last_code_mod_step: Option<usize> = None;
        let mut modified_code_files: std::collections::BTreeSet<String> =
            std::collections::BTreeSet::new();
        let mut last_check_cmd_step: Option<usize> = None;
        let mut last_green_check_step: Option<usize> = None;
        let mut run_command_denied = false;
        let mut completion_gate_fires = 0usize;
        let mut green_wrapup_fires = 0usize;
        let mut green_wrapup_stopped = false;
        loop {
            if self.config.max_turns > 0 && model_turns >= self.config.max_turns {
                reached_model_turn_limit = true;
                break;
            }
            model_turns = model_turns.saturating_add(1);
            if abort.load(Ordering::Relaxed) {
                commit_turn_messages(session, &messages);
                return Err(AgentError::Aborted);
            }
            // A2-1 PreCompact hook：通知性质（不阻断——压缩是保护性动作）。
            // 纯对话下 hooks 为空，不启动工作区进程。
            let hooks = if chat_mode {
                crate::hooks::HookManager::default()
            } else {
                self.hooks_snapshot()
            };
            if !hooks.is_empty() {
                let estimated_tokens = if self.config.compaction_v2 {
                    estimate_tokens_with_tools(&messages, &tools)
                } else {
                    estimate_tokens(&messages)
                };
                let _ = hooks
                    .run(
                        crate::hooks::HookEvent::PreCompact,
                        &serde_json::json!({
                            "session_id": session.id,
                            "messages": messages.len(),
                            "estimated_tokens": estimated_tokens,
                        }),
                    )
                    .await;
            }
            // Persist completed tool/result groups before the next request,
            // including a compaction request. A dropped future keeps this
            // checkpoint; it is not an authorization to replay unknown tools.
            checkpoint::checkpoint_messages(session, &messages, options)?;
            let compaction = if self.provider.supports_auxiliary_requests() {
                self.maybe_compact_with_tools(
                    &mut messages,
                    &tools,
                    &session.todos,
                    &session.id,
                    false,
                )
                .await
            } else {
                Ok(None)
            };
            let summary = match compaction {
                Ok(summary) => summary,
                Err(error) => {
                    commit_turn_messages(session, &messages);
                    return Err(error);
                }
            };
            let history_compacted = summary.is_some();
            if let Some(summary) = summary {
                // 压缩请求目前未暴露 per-request usage，因此总用量必须标为不完整。
                usage_known = false;
                emit(
                    &mut events,
                    &event_cell,
                    TurnEvent::Compaction {
                        summary: summary.clone(),
                    },
                );
            }
            let history_truncated = self.provider.supports_auxiliary_requests()
                && messages.len() > self.config.context_limit;
            if history_truncated {
                compact_truncate(&mut messages, self.config.context_limit);
            }
            if self.config.strict_context_handoff {
                let estimated = estimate_tokens_with_tools(&messages, &tools);
                let trigger = self
                    .config
                    .auto_compact_pct
                    .map(|pct| ((self.config.token_budget as f64) * pct) as usize)
                    .unwrap_or(self.config.token_budget);
                if estimated >= trigger {
                    commit_turn_messages(session, &messages);
                    return Err(AgentError::Gateway(
                        "hosted_work_context_handoff_incomplete".into(),
                    ));
                }
            }
            if history_compacted || history_truncated {
                checkpoint::checkpoint_messages(session, &messages, options)?;
            }

            if self.config.budget_wrapup && self.provider.supports_auxiliary_requests() {
                if let Some(cap_tokens) = self.config.turn_usage_token_budget() {
                    // Prefer provider's cumulative usage_snapshot() (the exact counter
                    // gateway's usage_budget_check() enforces), falling back to this turn's
                    // accumulated usage when a custom/mock provider does not track snapshots.
                    let used_tokens = self
                        .provider
                        .usage_snapshot()
                        .total_tokens
                        .max(usage.total_tokens);
                    if let Some(stage) = next_budget_wrapup_stage(
                        used_tokens,
                        Some(cap_tokens),
                        self.config.budget_wrapup_ratios,
                        budget_wrapup_announced,
                    ) {
                        budget_wrapup_announced = Some(stage);
                        let reminder =
                            format_budget_wrapup_reminder(stage, used_tokens, cap_tokens);
                        messages.push(ChatMessage::user(reminder));
                        let progress_message = format_budget_wrapup_nudge_progress(
                            stage,
                            self.config.budget_wrapup_ratios,
                            used_tokens,
                            cap_tokens,
                        );
                        emit(
                            &mut events,
                            &event_cell,
                            TurnEvent::BudgetWrapup {
                                kind: owo_agent_protocol::BudgetWrapupKind::Nudge,
                                stage: Some(stage.as_u8()),
                                message: progress_message,
                            },
                        );
                        let note = format!(
                            "budget_wrapup stage={} used_tokens={used_tokens} cap_tokens={cap_tokens}",
                            stage.as_u8()
                        );
                        self.audit
                            .lock()
                            .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                            .record(&session.id, "budget_wrapup_nudge", None, None, note.clone());
                        tracing::info!(
                            session_id = %session.id,
                            turn_id = %turn_id,
                            stage = stage.as_u8(),
                            used_tokens,
                            cap_tokens,
                            "{note}"
                        );
                    }
                }
            }

            emit(&mut events, &event_cell, TurnEvent::ModelCall);
            let on_event_reborrow = &event_cell;
            let model_started = std::time::Instant::now();
            // §9.3 瀑布：首个 TokenDelta 到达时刻记为首 token 时延。
            // 哨兵必须与合法值域不相交：0ms 是真实可能（本地/mock 端点同毫秒
            // 首达、时钟粒度），不能用 0 作"未触发"，否则观测数据被静默吞掉。
            const FIRST_TOKEN_UNSET: u64 = u64::MAX;
            // 声明须先于 emit_delta 闭包（闭包捕获引用）。
            let first_token_ms = std::sync::atomic::AtomicU64::new(FIRST_TOKEN_UNSET);
            let mut emit_chunk = |chunk: StreamChunk| {
                // §9.3 瀑布：首个增量到达即记录首 token 时延（compare_exchange 保证只记首次）。
                let _ = first_token_ms.compare_exchange(
                    FIRST_TOKEN_UNSET,
                    model_started.elapsed().as_millis() as u64,
                    std::sync::atomic::Ordering::SeqCst,
                    std::sync::atomic::Ordering::SeqCst,
                );
                // 思考通道单独事件外发；必要的协议续接由 Provider 返回，不混入可见正文。
                let event = match chunk {
                    StreamChunk::Content(delta) => TurnEvent::TokenDelta { delta },
                    StreamChunk::Reasoning(delta) => TurnEvent::ReasoningDelta { delta },
                };
                emit(&mut events, on_event_reborrow, event);
            };
            // §9.2：每次模型调用（即下一回合的 retry 点）前复查剩余预算；
            // 激活时以阶段剩余预算包裹超时，超时即结构化失败。
            // M4.2 会话级路由：显式覆盖（创建会话时指定）进请求体；未覆盖时
            // Provider 自行解析（OPENAI_MODEL 热切换 → 启动配置 → 内置默认）。
            // 克隆出循环体，避免与 `commit_turn_messages(session, …)` 的再借用冲突。
            let wire_model = session.model_override.clone();
            let attempt = async {
                tokio::select! {
                    output = self.provider.complete_stream_with_reasoning_and_model_observed(
                        wire_model.as_deref(),
                        &messages,
                        &tools,
                        &mut emit_chunk,
                    ) => {
                        output.map_err(AgentError::Gateway)
                    }
                    _ = wait_for_abort(abort) => Err(AgentError::Aborted),
                }
            };
            let output = match self.config.turn_deadline {
                Some(_) => {
                    let model_budget = budget.remaining(Phase::Model).map_err(|exceeded| {
                        commit_turn_messages(session, &messages);
                        exceeded.to_agent_error()
                    })?;
                    match tokio::time::timeout(model_budget, attempt).await {
                        Ok(result) => result,
                        Err(_) => {
                            session.transient_model_calls.push(ModelCallRecord {
                                metadata: ModelCallMetadata {
                                    model: wire_model.clone(),
                                    latency_ms: Some(model_started.elapsed().as_millis() as u64),
                                    ..ModelCallMetadata::default()
                                },
                                succeeded: false,
                            });
                            commit_turn_messages(session, &messages);
                            return Err(AgentError::Gateway(format!(
                                "预算耗尽：phase=model elapsed_ms={}（§9.2 DeadlineBudget）",
                                model_started.elapsed().as_millis()
                            )));
                        }
                    }
                }
                None => attempt.await,
            };
            let observed = match output {
                Ok(observed) => observed,
                Err(error) => {
                    let failed_elapsed = model_started.elapsed();
                    let request_record = ModelCallRecord {
                        metadata: ModelCallMetadata {
                            model: wire_model.clone(),
                            latency_ms: Some(failed_elapsed.as_millis() as u64),
                            ..ModelCallMetadata::default()
                        },
                        succeeded: false,
                    };
                    session.transient_model_calls.push(request_record.clone());
                    if self.config.budget_wrapup && is_usage_budget_agent_error(&error) {
                        model_calls.push(request_record);
                        usage_known = false;
                        budget.record(Phase::Model, failed_elapsed);
                        phase_timings.push(PhaseTiming {
                            phase: Phase::Model.as_str().to_string(),
                            elapsed_ms: failed_elapsed.as_millis() as u64,
                            target: "budget_exhausted".to_string(),
                            first_token_ms: None,
                        });
                        let error_detail = error.to_string();
                        let used_tokens = self
                            .provider
                            .usage_snapshot()
                            .total_tokens
                            .max(usage.total_tokens);
                        tracing::warn!(
                            session_id = %session.id,
                            turn_id = %turn_id,
                            steps,
                            used_tokens,
                            error = %error_detail,
                            "budget_wrapup_exhausted_fallback"
                        );
                        self.audit
                            .lock()
                            .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                            .record(
                                &session.id,
                                "budget_wrapup_exhausted",
                                None,
                                None,
                                error_detail.clone(),
                            );
                        let exhausted_progress = format_budget_wrapup_exhausted_progress(
                            used_tokens,
                            self.config.turn_usage_token_budget(),
                        );
                        emit(
                            &mut events,
                            &event_cell,
                            TurnEvent::BudgetWrapup {
                                kind: owo_agent_protocol::BudgetWrapupKind::Exhausted,
                                stage: None,
                                message: exhausted_progress,
                            },
                        );
                        let fallback =
                            format_budget_exhausted_fallback(&messages, steps, &error_detail);
                        messages.push(ChatMessage::assistant_text(fallback.clone()));
                        final_text = Some(fallback.clone());
                        emit(
                            &mut events,
                            &event_cell,
                            TurnEvent::Final { text: fallback },
                        );
                        budget_exhausted = true;
                        break;
                    }
                    commit_turn_messages(session, &messages);
                    return Err(error);
                }
            };
            model_requests = model_requests.saturating_add(1);
            let model_elapsed = model_started.elapsed();
            let mut request_metadata = observed.metadata.clone();
            request_metadata
                .latency_ms
                .get_or_insert(model_elapsed.as_millis() as u64);
            let request_record = ModelCallRecord {
                metadata: request_metadata,
                succeeded: true,
            };
            session.transient_model_calls.push(request_record.clone());
            model_calls.push(request_record);
            for record in &observed.metadata.length_salvage {
                emit(
                    &mut events,
                    &event_cell,
                    TurnEvent::LengthSalvage {
                        kind: record.kind,
                        continuation: record.continuation,
                        max_continuations: record.max_continuations,
                        message: record.message.clone(),
                    },
                );
            }
            if let Some(request_usage) = observed.metadata.usage {
                usage.add(&request_usage);
            } else {
                usage_known = false;
            }
            let reasoning_replay = observed.reasoning_replay;
            let output = observed.output;
            budget.record(Phase::Model, model_elapsed);
            phase_timings.push(PhaseTiming {
                phase: Phase::Model.as_str().to_string(),
                elapsed_ms: model_elapsed.as_millis() as u64,
                target: String::new(),
                first_token_ms: {
                    let seen = first_token_ms.load(std::sync::atomic::Ordering::SeqCst);
                    (seen != FIRST_TOKEN_UNSET).then_some(seen)
                },
            });

            match output {
                // 空回答（网关截断/模型超载）不再直接当正常完成：先静默重试一次，
                // 仍为空则用「本回合已执行工具动作摘要」兜底，保证用户总有可见回复。
                ModelOutput::Text(text) if text.trim().is_empty() => {
                    let max_empty_retries = if self.config.empty_reply_keep_tools {
                        EMPTY_REPLY_RETRIES + 1
                    } else {
                        EMPTY_REPLY_RETRIES
                    };
                    if empty_retries < max_empty_retries {
                        empty_retries += 1;
                        let next_is_last_turn = self.config.max_turns > 0
                            && model_turns.saturating_add(1) >= self.config.max_turns;
                        let retry_prompt = if self.config.empty_reply_keep_tools
                            && empty_retries == 1
                            && !next_is_last_turn
                        {
                            EMPTY_REPLY_KEEP_TOOLS_PROMPT
                        } else {
                            EMPTY_REPLY_RETRY_PROMPT
                        };
                        messages.push(ChatMessage::user(retry_prompt.to_string()));
                        continue;
                    }
                    let fallback = synthesize_fallback_reply(
                        &messages,
                        steps,
                        "模型连续返回空回答（可能被网关截断或超载）",
                    );
                    messages.push(
                        ChatMessage::assistant_text(fallback.clone())
                            .with_reasoning_replay(reasoning_replay.clone()),
                    );
                    final_text = Some(fallback.clone());
                    emit(
                        &mut events,
                        &event_cell,
                        TurnEvent::Final { text: fallback },
                    );
                    break;
                }
                ModelOutput::Text(mut text) => {
                    // 单回合验收（Single completion）只属于面向用户的顶层回合：宿主登记
                    // VerificationPlan、独立评审和人工验收都以用户请求为锚点。子代理 /
                    // Team Worker（subagent_depth > 0）的完成语义由各自的输出契约决定，
                    // 其工具面不含 verification_plan；若仍进入该门控，宿主要求的登记
                    // 无法执行，模型只能报 blocked 并让整步失败（长任务实测）。
                    let mut completion_status = if self.config.subagent_depth > 0
                        || self.config.verification_mode == VerificationMode::Off
                    {
                        owo_agent_protocol::CompletionStatusV1::Accepted
                    } else {
                        assess_single_turn_completion(
                            session,
                            prompt,
                            &turn_id,
                            &events,
                            false,
                            Some(&text),
                        )
                    };
                    if completion_status == owo_agent_protocol::CompletionStatusV1::Unverified {
                        let current_plan = session.single_verification_plan.clone().filter(|_| {
                            single_verification_plan_matches_turn(session, prompt, &turn_id)
                        });
                        if let Some(plan) = current_plan.filter(|plan| {
                            plan.requirements.iter().any(|requirement| {
                                requirement.required
                                    && requirement.validator_id
                                        == crate::completion::SINGLE_MANUAL_ACCEPTANCE_VALIDATOR_ID
                            })
                        }) {
                            completion_status =
                                single_manual_acceptance::request_single_manual_acceptance(
                                    session, &plan, &turn_id, questioner, abort,
                                )
                                .await;
                            if abort.load(Ordering::Relaxed) {
                                messages.push(
                                    ChatMessage::assistant_text(text.clone())
                                        .with_reasoning_replay(reasoning_replay.clone()),
                                );
                                commit_turn_messages(session, &messages);
                                return Err(AgentError::Aborted);
                            }
                        }
                    }
                    if completion_status == owo_agent_protocol::CompletionStatusV1::Accepted
                        && self.config.subagent_depth == 0
                        && self.config.verification_mode != VerificationMode::Off
                    {
                        let candidate_paths =
                            single_review::accepted_candidate_paths(session, &turn_id);
                        if single_review::is_required(prompt, &candidate_paths) {
                            let model_turn_available =
                                self.config.max_turns == 0 || model_turns < self.config.max_turns;
                            let review_timeout = if self.config.turn_deadline.is_some() {
                                budget.remaining(Phase::Model).ok()
                            } else {
                                None
                            };
                            let allow_review_request = model_turn_available
                                && (self.config.turn_deadline.is_none()
                                    || review_timeout.is_some());
                            let review = single_review::review_candidate(
                                &self.provider,
                                session.model_override.as_deref(),
                                session,
                                prompt,
                                &turn_id,
                                &crate::CasStore::hash_of(prompt.as_bytes()),
                                &candidate_paths,
                                &events,
                                allow_review_request,
                                abort,
                                review_timeout,
                            )
                            .await;
                            if let Some(request) = review.request {
                                emit(&mut events, &event_cell, TurnEvent::ModelCall);
                                let review_elapsed =
                                    std::time::Duration::from_millis(review.request_duration_ms);
                                budget.record(Phase::Model, review_elapsed);
                                phase_timings.push(PhaseTiming {
                                    phase: Phase::Model.as_str().to_string(),
                                    elapsed_ms: review.request_duration_ms,
                                    target: "single_independent_review".to_string(),
                                    first_token_ms: None,
                                });
                                model_turns = model_turns.saturating_add(1);
                                model_requests = model_requests.saturating_add(1);
                                session.transient_model_calls.push(request.clone());
                                model_calls.push(request);
                                if let Some(request_usage) = review.usage {
                                    usage.add(&request_usage);
                                }
                                usage_known &= review.usage_known;
                            }
                            let review_verdict = review.receipt.verdict;
                            let review_passed =
                                review_verdict == crate::plan::ValidationVerdictV1::Passed;
                            single_review::apply_review_issue_receipt(
                                session,
                                &turn_id,
                                &review.receipt,
                            );
                            session.validation_receipts.push(review.receipt);
                            if !review_passed {
                                let current_validation_ids = session
                                    .validation_receipts
                                    .iter()
                                    .filter(|receipt| {
                                        receipt.attempt_id == turn_id
                                            && receipt.validator_id
                                                != "workspace-independent-review-v1"
                                            && receipt.verdict
                                                == crate::plan::ValidationVerdictV1::Passed
                                    })
                                    .map(|receipt| receipt.receipt_id.clone())
                                    .collect::<std::collections::HashSet<_>>();
                                for execution in &mut session.execution_receipts {
                                    if execution.status == "accepted"
                                        && execution
                                            .validation_receipt_id
                                            .as_ref()
                                            .is_some_and(|id| current_validation_ids.contains(id))
                                    {
                                        execution.status = "executed".to_string();
                                        execution.validation_receipt_id = None;
                                    }
                                }
                            }
                            completion_status = crate::completion::apply_required_review(
                                completion_status,
                                review_verdict,
                            );
                            if abort.load(Ordering::Relaxed) {
                                messages.push(
                                    ChatMessage::assistant_text(text.clone())
                                        .with_reasoning_replay(reasoning_replay.clone()),
                                );
                                commit_turn_messages(session, &messages);
                                return Err(AgentError::Aborted);
                            }
                        }
                    }
                    if completion_status == owo_agent_protocol::CompletionStatusV1::Accepted {
                        if let Some(notice) =
                            single_manual_acceptance::completion_notice(session, &turn_id)
                        {
                            text.push_str(&notice);
                        }
                    }
                    let can_retry_after_validation = (self.config.max_turns == 0
                        || model_turns < self.config.max_turns)
                        && (self.config.turn_deadline.is_none()
                            || budget.remaining(Phase::Model).is_ok());
                    let plan_is_current =
                        single_verification_plan_matches_turn(session, prompt, &turn_id);
                    if completion_status == owo_agent_protocol::CompletionStatusV1::Blocked
                        && !plan_is_current
                        && single_unplanned_write_rejected(&events)
                    {
                        text = "任务尚未完成：本回合缺少事先登记的验收计划，宿主已阻止相应文件修改。请先登记验收计划后继续执行。".to_string();
                    }
                    let has_turn_file_candidate =
                        session.execution_receipts.iter().any(|receipt| {
                            receipt.turn_id == turn_id
                                && receipt.status == "executed"
                                && !receipt.changed_files.is_empty()
                        });
                    let retry_feedback =
                        if self.config.verification_mode != VerificationMode::Strict {
                            None
                        } else if can_retry_after_validation
                            && plan_is_current
                            && matches!(
                                completion_status,
                                owo_agent_protocol::CompletionStatusV1::Unverified
                                    | owo_agent_protocol::CompletionStatusV1::Blocked
                            )
                        {
                            single_validation_retry_feedback(session, &turn_id)
                        } else if can_retry_after_validation
                            && !plan_is_current
                            && has_turn_file_candidate
                            && matches!(
                                completion_status,
                                owo_agent_protocol::CompletionStatusV1::Candidate
                                    | owo_agent_protocol::CompletionStatusV1::Unverified
                            )
                        {
                            single_missing_verification_plan_feedback(session, &turn_id)
                        } else {
                            None
                        };
                    if let Some((fingerprint, feedback)) = retry_feedback {
                        let repeated_failure =
                            !validation_feedback_fingerprints.insert(fingerprint.clone());
                        turn_completion_status = Some(completion_status);
                        messages.push(
                            ChatMessage::assistant_text(text.clone())
                                .with_reasoning_replay(reasoning_replay.clone()),
                        );
                        if repeated_failure
                            || validation_feedback_fingerprints.len()
                                > MAX_HOST_VALIDATION_REPAIR_ROUNDS
                        {
                            // 指纹重复或修复轮次耗尽：带真实完成状态收口，绝不无限修复。
                            final_text = Some(text.clone());
                            emit(&mut events, &event_cell, TurnEvent::Final { text });
                            break;
                        }
                        single_review::mark_review_issue_repair_dispatched(session, &turn_id);
                        messages.push(ChatMessage::system(feedback));
                        final_text = None;
                        continue;
                    }
                    // Item 4: Generic code self-test completion gate (opt-in via OWO_AGENT_COMPLETION_GATE=on).
                    if self.config.completion_gate
                        && !chat_mode
                        && self.config.subagent_depth == 0
                        && !turn_policy.is_read_only()
                        && !budget_exhausted
                        && budget_wrapup_announced != Some(BudgetWrapupStage::Stage2)
                        && !repeat_guard.hard_stopped
                        && !run_command_denied
                        && tools.iter().any(|spec| spec.name == "run_command")
                    {
                        let max_fires = self.config.completion_gate_max_fires.clamp(1, 3);
                        let needs_check = last_code_mod_step.is_some_and(|mod_step| {
                            last_check_cmd_step.is_none_or(|check_step| check_step < mod_step)
                        });
                        let has_model_budget = (self.config.max_turns == 0
                            || model_turns < self.config.max_turns)
                            && (self.config.turn_deadline.is_none()
                                || budget.remaining(Phase::Model).is_ok());
                        let has_token_budget =
                            self.config.turn_usage_token_budget().is_none_or(|cap| {
                                let used = self
                                    .provider
                                    .usage_snapshot()
                                    .total_tokens
                                    .max(usage.total_tokens);
                                used.saturating_mul(100) < cap.saturating_mul(85)
                            });
                        if completion_gate_fires < max_fires
                            && needs_check
                            && has_model_budget
                            && has_token_budget
                        {
                            completion_gate_fires += 1;
                            let files_list: Vec<&str> = modified_code_files
                                .iter()
                                .map(String::as_str)
                                .take(8)
                                .collect();
                            let gate_msg = format!(
                                "completion_gate_fired attempt={completion_gate_fires} max_attempts={max_fires} files={}",
                                files_list.join(",")
                            );
                            emit(
                                &mut events,
                                &event_cell,
                                TurnEvent::CompletionGate {
                                    attempt: completion_gate_fires,
                                    max_attempts: max_fires,
                                    message: gate_msg.clone(),
                                },
                            );
                            self.audit
                                .lock()
                                .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                .record(
                                    &session.id,
                                    "completion_gate_fired",
                                    None,
                                    None,
                                    gate_msg.clone(),
                                );
                            tracing::info!(
                                session_id = %session.id,
                                turn_id = %turn_id,
                                attempt = completion_gate_fires,
                                max_attempts = max_fires,
                                "{gate_msg}"
                            );
                            messages.push(
                                ChatMessage::assistant_text(text.clone())
                                    .with_reasoning_replay(reasoning_replay.clone()),
                            );
                            messages.push(ChatMessage::user(
                                loop_guards::COMPLETION_GATE_REMINDER.to_string(),
                            ));
                            final_text = None;
                            continue;
                        }
                    }
                    turn_completion_status = Some(completion_status);
                    messages.push(
                        ChatMessage::assistant_text(text.clone())
                            .with_reasoning_replay(reasoning_replay.clone()),
                    );
                    final_text = Some(text.clone());
                    emit(&mut events, &event_cell, TurnEvent::Final { text });
                    break;
                }
                ModelOutput::ToolCalls(calls) => {
                    // 所有 Provider（含自定义/测试 Provider）统一校验结构不变量
                    // （id/name/arguments 形态）。「工具不在本轮清单/已热卸载」不在此处
                    // 终止回合：它属于工具级错误，必须回喂模型自修复（见下方 guard 分支）。
                    if let Err(error) = crate::gateway::validate_tool_call_shapes(&calls) {
                        commit_turn_messages(session, &messages);
                        return Err(AgentError::Gateway(error));
                    }
                    // 循环保护（对标 Codex/OpenCode）：先查总量上限，再逐调用查重复。
                    if self.config.max_tool_calls_per_turn > 0
                        && tool_calls_seen.saturating_add(calls.len())
                            > self.config.max_tool_calls_per_turn
                    {
                        let limit = self.config.max_tool_calls_per_turn;
                        commit_turn_messages(session, &messages);
                        return Err(AgentError::Gateway(format!(
                            "循环保护：单回合工具调用达到上限 {limit}（已请求 {tool_calls_seen} + 本批 {}）。已停止执行以避免失控循环；请缩小任务或分步重试。",
                            calls.len()
                        )));
                    }
                    // Item 2: Repeat guard hard stop — stop executing repeated identical calls
                    // and force a clean final answer with tools disabled (cooperates with budget wrap-up).
                    if !budget_exhausted {
                        if let Some((repeated_tool, repeat_count)) =
                            repeat_guard.check_batch_hard_stop(&calls)
                        {
                            repeat_guard.hard_stopped = true;
                            let stop_msg = format!(
                                "repeat_guard_stop tool={repeated_tool} count={repeat_count} threshold={}",
                                repeat_guard.stop_threshold()
                            );
                            emit(
                                &mut events,
                                &event_cell,
                                TurnEvent::RepeatGuard {
                                    kind: owo_agent_protocol::RepeatGuardKind::Stop,
                                    tool: repeated_tool.clone(),
                                    count: repeat_count,
                                    message: stop_msg.clone(),
                                },
                            );
                            self.audit
                                .lock()
                                .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                .record(
                                    &session.id,
                                    "repeat_guard_stop",
                                    Some(repeated_tool.clone()),
                                    None,
                                    stop_msg.clone(),
                                );
                            tracing::warn!(
                                session_id = %session.id,
                                turn_id = %turn_id,
                                tool = %repeated_tool,
                                count = repeat_count,
                                "{stop_msg}"
                            );
                            repeat_guard_stop_reason = Some((repeated_tool, repeat_count));
                            break;
                        }
                    }
                    // Opt-in (`OWO_AGENT_GREEN_WRAPUP=on`): once a check/test command exited 0
                    // after the last code-file modification, intercept further tool calls so the
                    // model converges and gives its final answer instead of over-editing/re-running.
                    if self.config.green_wrapup
                        && !chat_mode
                        && self.config.subagent_depth == 0
                        && !turn_policy.is_read_only()
                        && !budget_exhausted
                        && budget_wrapup_announced != Some(BudgetWrapupStage::Stage2)
                        && !repeat_guard.hard_stopped
                        && !calls.is_empty()
                    {
                        let has_green_check_after_edit =
                            last_code_mod_step.is_some_and(|mod_step| {
                                last_green_check_step
                                    .is_some_and(|green_step| green_step >= mod_step)
                            });
                        if has_green_check_after_edit {
                            let max_fires = self.config.green_wrapup_max_fires.clamp(1, 3);
                            let tool_names: Vec<&str> =
                                calls.iter().map(|c| c.name.as_str()).take(6).collect();
                            let has_model_budget = (self.config.max_turns == 0
                                || model_turns < self.config.max_turns)
                                && (self.config.turn_deadline.is_none()
                                    || budget.remaining(Phase::Model).is_ok());
                            if green_wrapup_fires < max_fires && has_model_budget {
                                green_wrapup_fires += 1;
                                let msg = format!(
                                    "green_wrapup_nudge attempt={green_wrapup_fires} max_attempts={max_fires} tools={}",
                                    tool_names.join(",")
                                );
                                emit(
                                    &mut events,
                                    &event_cell,
                                    TurnEvent::GreenWrapup {
                                        kind: owo_agent_protocol::GreenWrapupKind::Nudge,
                                        attempt: green_wrapup_fires,
                                        max_attempts: max_fires,
                                        message: msg.clone(),
                                    },
                                );
                                self.audit
                                    .lock()
                                    .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                    .record(
                                        &session.id,
                                        "green_wrapup_nudge",
                                        None,
                                        None,
                                        msg.clone(),
                                    );
                                tracing::info!(
                                    session_id = %session.id,
                                    turn_id = %turn_id,
                                    attempt = green_wrapup_fires,
                                    max_attempts = max_fires,
                                    "{msg}"
                                );
                                messages.push(ChatMessage::user(
                                    loop_guards::GREEN_WRAPUP_REMINDER.to_string(),
                                ));
                                continue;
                            } else {
                                let attempt = green_wrapup_fires.saturating_add(1);
                                let msg = format!(
                                    "green_wrapup_stop attempt={attempt} max_attempts={max_fires} tools={}",
                                    tool_names.join(",")
                                );
                                emit(
                                    &mut events,
                                    &event_cell,
                                    TurnEvent::GreenWrapup {
                                        kind: owo_agent_protocol::GreenWrapupKind::Stop,
                                        attempt,
                                        max_attempts: max_fires,
                                        message: msg.clone(),
                                    },
                                );
                                self.audit
                                    .lock()
                                    .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                    .record(
                                        &session.id,
                                        "green_wrapup_stop",
                                        None,
                                        None,
                                        msg.clone(),
                                    );
                                tracing::warn!(
                                    session_id = %session.id,
                                    turn_id = %turn_id,
                                    attempt = attempt,
                                    max_attempts = max_fires,
                                    "{msg}"
                                );
                                green_wrapup_stopped = true;
                                break;
                            }
                        }
                    }
                    tool_calls_seen = tool_calls_seen.saturating_add(calls.len());
                    messages.push(
                        ChatMessage::assistant_tool_calls(calls.clone())
                            .with_reasoning_replay(reasoning_replay.clone()),
                    );
                    if let Some(first_malformed_error) = calls
                        .iter()
                        .find_map(crate::gateway::extract_malformed_tool_args_error)
                    {
                        let recovery_enabled = self.config.recover_invalid_tool_args
                            || crate::gateway::recover_invalid_tool_args_enabled();
                        malformed_tool_arg_recoveries =
                            malformed_tool_arg_recoveries.saturating_add(1);
                        if !recovery_enabled
                            || malformed_tool_arg_recoveries
                                > self.config.max_invalid_tool_arg_recoveries
                        {
                            commit_turn_messages(session, &messages);
                            return Err(AgentError::Gateway(first_malformed_error.to_string()));
                        }
                    }
                    // §9.1 阶段一——权限判定保持原始 tool-call 顺序：Ask 的独立审批
                    // 与用户审批仍按原序逐个交互，先得到每个调用的 Allow/Deny。
                    let mut prepared: Vec<PreparedCall> = Vec::with_capacity(calls.len());
                    for call in &calls {
                        if abort.load(Ordering::Relaxed) {
                            commit_turn_messages(session, &messages);
                            return Err(AgentError::Aborted);
                        }
                        if let Some(parse_error) =
                            crate::gateway::extract_malformed_tool_args_error(call)
                        {
                            let error = format!(
                                "tool/invalid_arguments_json: 工具 {} 参数不是有效 JSON（{parse_error}）。本次调用未执行，请检查 JSON 转义与括号/逗号语法，输出合法的 JSON 对象后重新调用该工具。",
                                call.name
                            );
                            tracing::warn!(
                                session_id = %session.id,
                                turn_id = %turn_id,
                                tool = %call.name,
                                recovery_attempt = malformed_tool_arg_recoveries,
                                error = %parse_error,
                                "recovered invalid tool arguments JSON as tool error"
                            );
                            self.audit
                                .lock()
                                .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                .record(
                                    &session.id,
                                    "tool_args_json_invalid",
                                    Some(call.name.clone()),
                                    Some(false),
                                    error.clone(),
                                );
                            prepared.push(PreparedCall {
                                approval: None,
                                reason: error.clone(),
                                guard_error: Some(error),
                            });
                            continue;
                        }
                        // 循环保护：同一 name + 规范化参数重复超过上限 → 拦截，不审批不执行。
                        let signature = tool_call_signature(call);
                        let repeats = call_signatures.entry(signature).or_insert(0);
                        *repeats += 1;
                        if *repeats > self.config.max_repeated_tool_calls {
                            let reason = format!(
                                "循环保护：工具 `{}` 携相同参数已请求 {} 次（上限 {}），本次不再执行。请改变策略或直接给出结论。",
                                call.name, *repeats, self.config.max_repeated_tool_calls
                            );
                            prepared.push(PreparedCall {
                                approval: None,
                                reason: reason.clone(),
                                guard_error: Some(reason),
                            });
                            continue;
                        }
                        // 热卸载/未下发的工具：不终止回合，作为工具错误回喂模型换策略。
                        if self.tool_disabled(&call.name) {
                            let error = format!("工具已被禁用（插件热卸载）：{}", call.name);
                            prepared.push(PreparedCall {
                                approval: None,
                                reason: error.clone(),
                                guard_error: Some(error),
                            });
                            continue;
                        }
                        // Check against the exact schema sent in this model turn before
                        // hooks, approval, or execution; feed failures back for model repair.
                        let Some(schema_check) = tools.iter().find(|spec| spec.name == call.name)
                        else {
                            let error = if chat_mode {
                                format!(
                                    "纯对话模式不开放工具 {}；本模式只能联网检索和向用户提问，\
                                     需要读写本地文件或执行命令时请切换到 Agent 模式。本次未执行。",
                                    call.name
                                )
                            } else {
                                format!(
                                    "工具 {} 不在本轮工具列表中（可能已禁用或名称错误）；本次未执行。",
                                    call.name
                                )
                            };
                            prepared.push(PreparedCall {
                                approval: None,
                                reason: error.clone(),
                                guard_error: Some(error),
                            });
                            continue;
                        };
                        if let Err(error) =
                            crate::gateway::validate_tool_arguments(&call.arguments, schema_check)
                        {
                            self.audit
                                .lock()
                                .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                .record(
                                    &session.id,
                                    "tool_schema_rejected",
                                    Some(call.name.clone()),
                                    Some(false),
                                    error.clone(),
                                );
                            prepared.push(PreparedCall {
                                approval: None,
                                reason: error.clone(),
                                guard_error: Some(error),
                            });
                            continue;
                        }
                        // Opt-in (`OWO_AGENT_BLOCK_OFFICIAL_FIX=on`): block looking up or fetching
                        // official upstream PRs/commits/patches across web_search, web_fetch, and
                        // run_command while keeping ordinary docs and local workspace tools allowed.
                        if self.config.block_official_fix {
                            if let Some(blocked) = official_fix_guard::official_fix_lookup_block(
                                &call.name,
                                &call.arguments,
                            ) {
                                let error = official_fix_guard::format_official_fix_block_error(
                                    &call.name,
                                    &blocked.reason,
                                );
                                emit(
                                    &mut events,
                                    &event_cell,
                                    TurnEvent::OfficialFixBlock {
                                        tool: call.name.clone(),
                                        reason: blocked.reason.clone(),
                                        query: blocked.query.clone(),
                                    },
                                );
                                self.audit
                                    .lock()
                                    .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                    .record(
                                        &session.id,
                                        "official_fix_block",
                                        Some(call.name.clone()),
                                        Some(false),
                                        format!(
                                            "reason={} query={}",
                                            blocked.reason, blocked.query
                                        ),
                                    );
                                tracing::info!(
                                    session_id = %session.id,
                                    turn_id = %turn_id,
                                    tool = %call.name,
                                    reason = %blocked.reason,
                                    "official_fix_block"
                                );
                                prepared.push(PreparedCall {
                                    approval: None,
                                    reason: error.clone(),
                                    guard_error: Some(error),
                                });
                                continue;
                            }
                        }
                        // Freeze acceptance before an ordinary file edit. A first plan
                        // registered after writes is deliberately rejected by ToolHost;
                        // catching this here lets the model plan and retry without undo.
                        if self.config.subagent_depth == 0
                            && self.config.verification_mode == VerificationMode::Strict
                            && matches!(
                                call.name.as_str(),
                                "write_file" | "edit_file" | "multi_edit" | "apply_patch"
                            )
                            && tools.iter().any(|spec| spec.name == "verification_plan")
                            && !single_verification_plan_matches_turn(session, prompt, &turn_id)
                        {
                            let error = "tool/verification_plan_required: 本次文件修改尚未执行。请先调用 verification_plan，按当前用户原文登记验收要求，再重新提交文件修改；不得改用命令绕过验收。".to_string();
                            self.audit
                                .lock()
                                .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                .record(
                                    &session.id,
                                    "tool_preflight_rejected",
                                    Some(call.name.clone()),
                                    Some(false),
                                    error.clone(),
                                );
                            prepared.push(PreparedCall {
                                approval: None,
                                reason: error.clone(),
                                guard_error: Some(error),
                            });
                            continue;
                        }
                        // A2-1 PreToolUse hook：exit 2 = 阻断该次调用，stderr 原样作为
                        // 拒绝原因回喂模型（模型可据此换策略），不终止回合。
                        // 纯对话下 hooks 为空，pre-tool 也不得启动工作区命令。
                        let hooks = if chat_mode {
                            crate::hooks::HookManager::default()
                        } else {
                            self.hooks_snapshot()
                        };
                        if !hooks.is_empty() {
                            let outcome = hooks
                                .run(
                                    crate::hooks::HookEvent::PreToolUse,
                                    &serde_json::json!({
                                        "tool": call.name,
                                        "args": call.arguments,
                                        "session_id": session.id,
                                    }),
                                )
                                .await;
                            if let crate::hooks::HookOutcome::Blocked(stderr) = outcome {
                                self.audit
                                    .lock()
                                    .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                    .record(
                                        &session.id,
                                        "hook_pre_tool_use",
                                        Some(call.name.clone()),
                                        Some(false),
                                        format!("阻断：{stderr}"),
                                    );
                                prepared.push(PreparedCall {
                                    approval: None,
                                    reason: format!("hook 阻断：{stderr}"),
                                    guard_error: Some(format!("hook 阻断：{stderr}")),
                                });
                                continue;
                            }
                        }
                        // §5.1：从注册表取出完整的 ToolSpec（含 effect 唯一事实源），
                        // 交给 Policy 判定，避免全局名字再查询。
                        let call_spec = self
                            .registry
                            .read()
                            .map_err(|_| AgentError::Session("工具注册表锁中毒".into()))?
                            .get(&call.name)
                            .map(|tool| tool.spec());
                        let request = turn_policy.evaluate_with_effect(
                            &call.name,
                            call_spec.as_ref().and_then(|spec| spec.effect.as_ref()),
                            &call.arguments,
                        );
                        let mut decision_reason = request.reason.clone();
                        let decision = match turn_policy.decision(&request) {
                            Decision::Ask => {
                                // 独立审批模型先于打扰用户（Auto-review）。
                                let approval_started = std::time::Instant::now();
                                let verdict = if let Some(reviewer) = &self.reviewer {
                                    // 审批上下文必须是**本回合用户原始指令**（审查 N9：
                                    // 此前取 `session.messages.last()`，那是上一轮历史，
                                    // 审批模型看不到本轮意图；长度由 reviewer 侧截断）。
                                    let context = Some(prompt.to_string());
                                    reviewer.review(&request, context.as_deref()).await
                                } else {
                                    ReviewVerdict::Unknown
                                };
                                let verdict = if verdict == ReviewVerdict::Allow
                                    && request.is_destructive()
                                {
                                    // A model recommendation is not a concrete action approval.
                                    // Preserve the actual approver, parameter binding and live
                                    // ToolHost policy recheck for every side-effect request.
                                    self.audit
                                        .lock()
                                        .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                        .record(
                                            &session.id,
                                            "auto_review_recommendation",
                                            Some(call.name.clone()),
                                            None,
                                            "模型建议允许；副作用动作仍须实际审批".to_string(),
                                        );
                                    ReviewVerdict::Unknown
                                } else {
                                    verdict
                                };
                                if self.reviewer.is_some() {
                                    phase_timings.push(PhaseTiming {
                                        phase: Phase::Approval.as_str().to_string(),
                                        elapsed_ms: approval_started.elapsed().as_millis() as u64,
                                        target: format!("{}:review", call.name),
                                        first_token_ms: None,
                                    });
                                }
                                match verdict {
                                    ReviewVerdict::Deny => {
                                        self.audit
                                            .lock()
                                            .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                            .record(
                                                &session.id,
                                                "auto_review",
                                                Some(call.name.clone()),
                                                Some(false),
                                                format!("独立审批模型拒绝：{}", request.reason),
                                            );
                                        Decision::Deny
                                    }
                                    ReviewVerdict::Allow => {
                                        self.audit
                                            .lock()
                                            .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                            .record(
                                                &session.id,
                                                "auto_review",
                                                Some(call.name.clone()),
                                                Some(true),
                                                "独立审批模型放行".to_string(),
                                            );
                                        Decision::Allow
                                    }
                                    ReviewVerdict::Unknown => {
                                        let decide_started = std::time::Instant::now();
                                        let outcome = {
                                            let mut notify = || {
                                                emit(
                                                    &mut events,
                                                    &event_cell,
                                                    TurnEvent::PermissionRequest(request.clone()),
                                                )
                                            };
                                            approver
                                                .decide_with_notification(&request, &mut notify)
                                                .await
                                        };
                                        if let Some(reason) = outcome.reason {
                                            decision_reason =
                                                format!("{}; {reason}", request.reason);
                                        }
                                        let decided = outcome.decision;
                                        phase_timings.push(PhaseTiming {
                                            phase: Phase::Approval.as_str().to_string(),
                                            elapsed_ms: decide_started.elapsed().as_millis() as u64,
                                            target: call.name.clone(),
                                            first_token_ms: None,
                                        });
                                        decided
                                    }
                                }
                            }
                            other => other,
                        };
                        let approval = ToolApprovalGrant::from_decision(&request, decision).ok();
                        let approved = approval.is_some();
                        self.audit
                            .lock()
                            .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                            .record(
                                &session.id,
                                "permission",
                                Some(call.name.clone()),
                                Some(approved),
                                decision_reason.clone(),
                            );
                        prepared.push(PreparedCall {
                            approval,
                            reason: decision_reason.clone(),
                            guard_error: None,
                        });
                    }

                    // §9.1 阶段二——执行：仅「已放行 + 宿主验证只读（EffectClass::Read
                    // 且 host_verified_readonly）+ 未禁用」的连续调用组成有界并发组
                    //（默认 4）；写/执行/注入、MCP 自报只读未验证、未知工具与被拒
                    // 调用一律串行。tool 消息按原 tool-call 顺序回填。
                    let group_events: Arc<Mutex<Vec<TurnEvent>>> = Arc::new(Mutex::new(Vec::new()));
                    let mut results: Vec<Result<serde_json::Value, String>> =
                        Vec::with_capacity(calls.len());
                    let mut run_command_fs_changed = false;
                    let mut run_command_changed_code_files: Vec<String> = Vec::new();
                    let mut index = 0;
                    while index < calls.len() {
                        if abort.load(Ordering::Relaxed) {
                            commit_turn_messages(session, &messages);
                            return Err(AgentError::Aborted);
                        }
                        let eligible_here = prepared[index].approval.is_some()
                            && !self.tool_disabled(&calls[index].name)
                            && self.call_is_concurrent_eligible(&calls[index]);
                        if eligible_here {
                            // 连续可并发段（上限 tool_concurrency）；遇任何不满足条件
                            // 的调用立即断组——写/执行紧邻只读时绝不进同一组。
                            let start = index;
                            let mut end = start + 1;
                            while end < calls.len()
                                && end - start < self.config.tool_concurrency.max(1)
                                && prepared[end].approval.is_some()
                                && !self.tool_disabled(&calls[end].name)
                                && self.call_is_concurrent_eligible(&calls[end])
                            {
                                end += 1;
                            }
                            let mut futures = Vec::with_capacity(end - start);
                            for (offset, call) in calls[start..end].iter().enumerate() {
                                let approval = prepared[start + offset]
                                    .approval
                                    .clone()
                                    .expect("eligible tool call must have approval grant");
                                let workspace = session.workspace.clone();
                                let max_command_timeout_ms = self.config.max_command_timeout_ms;
                                let capability_context = ToolCapabilityContext::for_workspace(
                                    &workspace,
                                    session.id.clone(),
                                    turn_id.clone(),
                                )
                                .with_command_timeout(max_command_timeout_ms);
                                // 并发组内全部为宿主验证只读工具（经审计不改变会话
                                // 状态）；Session 按值克隆以满足 ToolContext 的 &mut
                                // 签名，克隆上的任何变更被有意丢弃（读取语义不变）。
                                let mut session_view = session.clone();
                                let subagent = SubagentRunner {
                                    provider: Arc::clone(&self.provider),
                                    parent_policy: &turn_policy,
                                    approver,
                                    abort,
                                    depth: self.config.subagent_depth,
                                    max_turns: nested_turn_cap(self.config.max_turns),
                                    model: session.model_override.clone().unwrap_or_default(),
                                    events: Some(Arc::clone(&nested_sink)),
                                };
                                // A5-1：fan-out 通道（owned，'static 闭包约束）。
                                let fanout = crate::subagent::FanOutRunner {
                                    provider: Arc::clone(&self.provider),
                                    parent_policy: Arc::new(
                                        turn_policy
                                            .for_workspace(workspace.clone())
                                            .map_err(AgentError::Session)?,
                                    ),
                                    workspace: workspace.clone(),
                                    model: session_view.model_override.clone().unwrap_or_default(),
                                    depth: self.config.subagent_depth,
                                    max_turns: nested_turn_cap(self.config.max_turns),
                                };
                                let sink = Arc::clone(&group_events);
                                let call_id = call.id.clone();
                                let tool_name = call.name.clone();
                                let arguments = call.arguments.clone();
                                let tool_host = self.tool_host.clone();
                                // 实时状态：ToolStart 立即外发（不再等整组结束），
                                // 让长任务/多工具链在 CLI 上可见"正在跑哪些工具、什么参数"。
                                emit(
                                    &mut events,
                                    &event_cell,
                                    TurnEvent::ToolStart {
                                        id: call_id.clone(),
                                        tool: tool_name.clone(),
                                        args_preview: tool_args_preview(&call.arguments),
                                    },
                                );
                                let call_policy = &turn_policy;
                                futures.push(async move {
                                    let mut ctx = ToolContext {
                                        workspace: &workspace,
                                        policy: call_policy,
                                        session: &mut session_view,
                                        audit: &self.audit,
                                        subagent: Some(subagent),
                                        skills: &self.skills,
                                        elements: &self.elements,
                                        fanout: Some(fanout),
                                        abort: Some(abort),
                                        // 并行只读组不参与提问（无 mut session/UI 通道）。
                                        questioner: None,
                                    };
                                    let command_before = crate::command_evidence::capture_for_tool(
                                        ctx.session,
                                        &tool_name,
                                        &arguments,
                                    );
                                    let outcome = match tool_host.issue(
                                        &tool_name,
                                        arguments,
                                        approval,
                                        capability_context,
                                    ) {
                                        Ok(capability) => {
                                            tool_host.execute(capability, &mut ctx).await
                                        }
                                        Err(error) => Err(error),
                                    };
                                    if let Ok(mut buffer) = sink.lock() {
                                        let command_receipt = command_execution_receipt(
                                            &tool_name,
                                            &outcome,
                                            ctx.session,
                                            command_before,
                                        );
                                        buffer.push(TurnEvent::ToolResult {
                                            id: call_id,
                                            tool: tool_name,
                                            ok: crate::tools::execution_error(&call.name, &outcome)
                                                .is_none(),
                                            error: crate::tools::execution_error(
                                                &call.name, &outcome,
                                            ),
                                            preview: tool_preview(&outcome),
                                            outputs: tool_outputs(&outcome),
                                            command_receipt,
                                        });
                                    }
                                    outcome
                                });
                            }
                            // 有界并发轮询；abort → 组合 future 被 drop，所有未完成
                            // 工具在 await 点被取消，不残留后台任务（§9.1.6）。
                            let group_started = std::time::Instant::now();
                            let outcomes = if self.config.turn_deadline.is_some() {
                                // §9.2：组级预算包裹——超时 drop 组合 future，
                                // 组内所有未完成工具随 await 点取消。
                                let tool_budget =
                                    budget.remaining(Phase::Tool).map_err(|exceeded| {
                                        commit_turn_messages(session, &messages);
                                        exceeded.to_agent_error()
                                    })?;
                                match tokio::time::timeout(tool_budget, async {
                                    tokio::select! {
                                        outcomes = futures::future::join_all(futures) => Ok(outcomes),
                                        _ = wait_for_abort(abort) => Err(AgentError::Aborted),
                                    }
                                })
                                .await
                                {
                                    Ok(Ok(outcomes)) => outcomes,
                                    Ok(Err(AgentError::Aborted)) => {
                                        commit_turn_messages(session, &messages);
                                        return Err(AgentError::Aborted);
                                    }
                                    Ok(Err(other)) => return Err(other),
                                    Err(_) => {
                                        commit_turn_messages(session, &messages);
                                        return Err(AgentError::Gateway(format!(
                                            "预算耗尽：phase=tool elapsed_ms={}（§9.2 并发组）",
                                            group_started.elapsed().as_millis()
                                        )));
                                    }
                                }
                            } else {
                                // 实时回放：等待期间每 100ms drain 一次组事件缓冲，
                                // 工具一完成即可在 CLI 看到 ToolResult（不再等整组结束）。
                                let join = futures::future::join_all(futures);
                                tokio::pin!(join);
                                loop {
                                    tokio::select! {
                                        outcomes = &mut join => break outcomes,
                                        _ = wait_for_abort(abort) => {
                                            commit_turn_messages(session, &messages);
                                            return Err(AgentError::Aborted);
                                        }
                                        _ = tokio::time::sleep(std::time::Duration::from_millis(100)) => {
                                            if let Ok(mut buffer) = group_events.lock() {
                                                for event in buffer.drain(..) {
                                                    emit(&mut events, &event_cell, event);
                                                }
                                            }
                                        }
                                    }
                                }
                            };
                            let group_elapsed = group_started.elapsed();
                            budget.record(Phase::Tool, group_elapsed);
                            phase_timings.push(PhaseTiming {
                                phase: Phase::Tool.as_str().to_string(),
                                elapsed_ms: group_elapsed.as_millis() as u64,
                                target: format!("group:{}", end - start),
                                first_token_ms: None,
                            });
                            results.extend(outcomes);
                            // 兜底 drain：把剩余 ToolResult 按插入序回放
                            // （ToolStart 已实时外发；未完成工具的 ToolResult 在此补齐）。
                            if let Ok(mut buffer) = group_events.lock() {
                                for event in buffer.drain(..) {
                                    emit(&mut events, &event_cell, event);
                                }
                            }
                            index = end;
                        } else {
                            // —— 串行执行单个调用与宿主拒绝终态——
                            let call = &calls[index];
                            let blocked = prepared[index].guard_error.clone().or_else(|| {
                                if self.tool_disabled(&call.name) {
                                    Some(format!("工具已被禁用（插件热卸载）：{}", call.name))
                                } else if prepared[index].approval.is_none() {
                                    Some(format!("permission denied: {}", prepared[index].reason))
                                } else {
                                    None
                                }
                            });
                            let result = if let Some(guard) = blocked {
                                // 未执行也必须结束 UI 中的审批/工具状态；不发 ToolStart 或执行收据。
                                emit(
                                    &mut events,
                                    &event_cell,
                                    TurnEvent::ToolResult {
                                        id: call.id.clone(),
                                        tool: call.name.clone(),
                                        ok: false,
                                        error: Some(guard.clone()),
                                        // 未执行（宿主拦截）没有结果正文可预览。
                                        preview: None,
                                        outputs: Vec::new(),
                                        command_receipt: None,
                                    },
                                );
                                Err(guard)
                            } else {
                                let workspace = session.workspace.clone();
                                let capability_context = ToolCapabilityContext::for_workspace(
                                    &workspace,
                                    session.id.clone(),
                                    turn_id.clone(),
                                )
                                .with_command_timeout(self.config.max_command_timeout_ms);
                                emit(
                                    &mut events,
                                    &event_cell,
                                    TurnEvent::ToolStart {
                                        id: call.id.clone(),
                                        tool: call.name.clone(),
                                        args_preview: tool_args_preview(&call.arguments),
                                    },
                                );
                                let subagent = SubagentRunner {
                                    provider: Arc::clone(&self.provider),
                                    parent_policy: &turn_policy,
                                    approver,
                                    abort,
                                    depth: self.config.subagent_depth,
                                    max_turns: nested_turn_cap(self.config.max_turns),
                                    model: session.model_override.clone().unwrap_or_default(),
                                    events: Some(Arc::clone(&nested_sink)),
                                };
                                let fanout = crate::subagent::FanOutRunner {
                                    provider: Arc::clone(&self.provider),
                                    parent_policy: Arc::new(
                                        turn_policy
                                            .for_workspace(workspace.clone())
                                            .map_err(AgentError::Session)?,
                                    ),
                                    workspace: workspace.clone(),
                                    model: session.model_override.clone().unwrap_or_default(),
                                    depth: self.config.subagent_depth,
                                    max_turns: nested_turn_cap(self.config.max_turns),
                                };
                                // P2-5：计划快照——工具执行后清单变化即发 PlanUpdate
                                //（前端渲染步骤进度；todo 工具为整表替换语义）。
                                let plan_before = session.todos.clone();
                                let mut ctx = ToolContext {
                                    workspace: &workspace,
                                    policy: &turn_policy,
                                    session,
                                    audit: &self.audit,
                                    subagent: Some(subagent),
                                    skills: &self.skills,
                                    elements: &self.elements,
                                    fanout: Some(fanout),
                                    abort: Some(abort),
                                    questioner,
                                };
                                let tool_started = std::time::Instant::now();
                                let fs_before = if call.name == "run_command"
                                    && ((self.config.no_progress_turns > 0
                                        && self.config.no_progress_count_fs_changes)
                                        || self.config.completion_gate
                                        || self.config.green_wrapup)
                                    && !chat_mode
                                    && !turn_policy.is_read_only()
                                {
                                    Some(capture_workspace_fs_snapshot(&workspace))
                                } else {
                                    None
                                };
                                let command_before = crate::command_evidence::capture_for_tool(
                                    ctx.session,
                                    &call.name,
                                    &call.arguments,
                                );
                                let outcome = match self.tool_host.issue(
                                    &call.name,
                                    call.arguments.clone(),
                                    prepared[index]
                                        .approval
                                        .clone()
                                        .expect("approved tool call must have approval grant"),
                                    capability_context,
                                ) {
                                    Ok(capability) => {
                                        let run = self.tool_host.execute(capability, &mut ctx);
                                        // §9.2：激活预算时以阶段剩余包裹工具执行，
                                        // 超时转工具级错误（回合继续，模型可见）。
                                        if self.config.turn_deadline.is_some() {
                                            match budget.remaining(Phase::Tool) {
                                                Ok(tool_budget) => {
                                                    match tokio::time::timeout(tool_budget, run).await
                                                    {
                                                        Ok(outcome) => outcome,
                                                        Err(_) => Err(format!(
                                                            "工具预算耗尽（§9.2）：{} elapsed_ms={}",
                                                            call.name,
                                                            tool_started.elapsed().as_millis()
                                                        )),
                                                    }
                                                }
                                                Err(exceeded) => Err(format!(
                                                    "工具预算耗尽（§9.2）：{} {exceeded}",
                                                    call.name
                                                )),
                                            }
                                        } else {
                                            run.await
                                        }
                                    }
                                    Err(error) => Err(error),
                                };
                                let tool_elapsed = tool_started.elapsed();
                                if let Some(before) = fs_before {
                                    if crate::tools::execution_error(&call.name, &outcome).is_none()
                                    {
                                        let after = capture_workspace_fs_snapshot(&workspace);
                                        if after != before {
                                            if self.config.no_progress_turns > 0
                                                && self.config.no_progress_count_fs_changes
                                            {
                                                run_command_fs_changed = true;
                                            }
                                            if self.config.completion_gate
                                                || self.config.green_wrapup
                                            {
                                                for changed_path in
                                                    loop_guards::changed_paths_between(
                                                        &before, &after,
                                                    )
                                                {
                                                    if loop_guards::is_code_file_path(&changed_path)
                                                    {
                                                        run_command_changed_code_files
                                                            .push(changed_path);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                                budget.record(Phase::Tool, tool_elapsed);
                                phase_timings.push(PhaseTiming {
                                    phase: Phase::Tool.as_str().to_string(),
                                    elapsed_ms: tool_elapsed.as_millis() as u64,
                                    target: call.name.clone(),
                                    first_token_ms: None,
                                });
                                let command_receipt = command_execution_receipt(
                                    &call.name,
                                    &outcome,
                                    ctx.session,
                                    command_before,
                                );
                                emit(
                                    &mut events,
                                    &event_cell,
                                    TurnEvent::ToolResult {
                                        id: call.id.clone(),
                                        tool: call.name.clone(),
                                        ok: crate::tools::execution_error(&call.name, &outcome)
                                            .is_none(),
                                        error: crate::tools::execution_error(&call.name, &outcome),
                                        preview: tool_preview(&outcome),
                                        outputs: tool_outputs(&outcome),
                                        command_receipt,
                                    },
                                );
                                if ctx.session.todos != plan_before {
                                    if let Ok(steps) = serde_json::to_value(&ctx.session.todos) {
                                        emit(
                                            &mut events,
                                            &event_cell,
                                            TurnEvent::PlanUpdate { steps },
                                        );
                                    }
                                }
                                outcome
                            };
                            results.push(result);
                            index += 1;
                        }
                    }
                    // —— 回填：按原 tool-call 顺序生成 tool 消息 + 审计 + 计步 ——
                    let only_rejected_verification_plan = self.config.no_progress_count_fs_changes
                        && !calls.is_empty()
                        && calls.iter().zip(results.iter()).all(|(call, result)| {
                            call.name == "verification_plan" && result.is_err()
                        });
                    let only_blocked_or_not_found = self.config.no_progress_skip_blocked
                        && !calls.is_empty()
                        && calls.iter().zip(prepared.iter()).zip(results.iter()).all(
                            |((call, prep), result)| {
                                is_blocked_or_command_not_found(call, prep, result)
                            },
                        );
                    let repeat_guard_nudge_triggered =
                        repeat_guard.record_batch_and_check_nudge(&calls);
                    if !run_command_changed_code_files.is_empty() {
                        last_code_mod_step = Some(steps);
                        for path in run_command_changed_code_files.drain(..) {
                            modified_code_files.insert(path);
                        }
                    }
                    let mut had_workspace_write_progress = run_command_fs_changed;
                    for ((call, prep), result) in calls.iter().zip(prepared.iter()).zip(results) {
                        if call.name == "run_command" {
                            if prep.approval.is_none() && prep.guard_error.is_none() {
                                run_command_denied = true;
                            } else if prep.guard_error.is_none()
                                && !is_blocked_or_command_not_found(call, prep, &result)
                                && call
                                    .arguments
                                    .get("command")
                                    .and_then(serde_json::Value::as_str)
                                    .is_some_and(|cmd| {
                                        loop_guards::command_is_check_or_test(
                                            cmd,
                                            &self.config.completion_gate_commands,
                                        )
                                    })
                            {
                                last_check_cmd_step = Some(steps);
                                if loop_guards::run_command_exited_zero(&result) {
                                    last_green_check_step = Some(steps);
                                }
                            }
                        }
                        // A2-1 PostToolUse：通知型钩子。工具已执行，结果不可撤销；
                        // exit 2 只记审计（附 stderr），不改变本次工具结果。
                        let post_hooks = self.hooks_snapshot();
                        if !post_hooks.is_empty() {
                            let hook_session_id = session.id.clone();
                            let hook_ok = result.is_ok();
                            let hook_error = result.as_ref().err().cloned();
                            let hook_outcome = post_hooks
                                .run(
                                    crate::hooks::HookEvent::PostToolUse,
                                    &serde_json::json!({
                                        "tool": call.name,
                                        "args": &call.arguments,
                                        "session_id": hook_session_id.clone(),
                                        "ok": hook_ok,
                                        "error": hook_error,
                                    }),
                                )
                                .await;
                            if let crate::hooks::HookOutcome::Blocked(stderr) = hook_outcome {
                                self.audit
                                    .lock()
                                    .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                    .record(
                                        &hook_session_id,
                                        "hook_post_tool_use",
                                        Some(call.name.clone()),
                                        Some(false),
                                        format!("通知钩子返回阻断（不改变结果）：{stderr}"),
                                    );
                            }
                        }
                        if crate::tools::execution_error(&call.name, &result).is_none() {
                            if self.is_workspace_write_progress_tool(&call.name) {
                                had_workspace_write_progress = true;
                            }
                            for path in context_trim::extract_modified_paths_from_tool_call(
                                &call.name,
                                &call.arguments,
                            ) {
                                if loop_guards::is_code_file_path(&path) {
                                    last_code_mod_step = Some(steps);
                                    modified_code_files.insert(path);
                                }
                            }
                            if !self.call_is_concurrent_eligible(call) {
                                let sig = tool_call_signature(call);
                                reset_loop_guard_after_progress(&mut call_signatures, &sig);
                                repeat_guard.reset_after_progress(&sig);
                            }
                        }
                        let raw_content = match &result {
                            Ok(value) => {
                                let force_read = call
                                    .arguments
                                    .get("force")
                                    .and_then(serde_json::Value::as_bool)
                                    .unwrap_or(false);
                                if self.config.dedup_reads
                                    && call.name == "read_file"
                                    && !force_read
                                    && value
                                        .get("sha256")
                                        .and_then(serde_json::Value::as_str)
                                        .is_some()
                                {
                                    let file_path = value
                                        .get("path")
                                        .and_then(serde_json::Value::as_str)
                                        .unwrap_or_default()
                                        .to_string();
                                    let sha256 = value
                                        .get("sha256")
                                        .and_then(serde_json::Value::as_str)
                                        .unwrap_or_default()
                                        .to_string();
                                    let offset = call
                                        .arguments
                                        .get("offset")
                                        .and_then(serde_json::Value::as_u64)
                                        .unwrap_or(1)
                                        .max(1);
                                    let limit = call
                                        .arguments
                                        .get("limit")
                                        .and_then(serde_json::Value::as_u64)
                                        .unwrap_or(400)
                                        .clamp(1, 2000);
                                    let number_arg = call
                                        .arguments
                                        .get("number")
                                        .and_then(serde_json::Value::as_bool);
                                    let key = (file_path.clone(), offset, limit, number_arg);
                                    if let Some((prev_step, prev_sha)) = read_dedup_cache.get(&key)
                                    {
                                        if prev_sha == &sha256 {
                                            serde_json::json!({
                                                "path": file_path,
                                                "deduplicated": true,
                                                "sha256": sha256,
                                                "start_line": value.get("start_line"),
                                                "end_line": value.get("end_line"),
                                                "previous_step": prev_step,
                                                "note": format!(
                                                    "文件内容未变化，与此前第 {prev_step} 步读取结果一致（{sha256}）；如需重看请显式传 force=true"
                                                ),
                                            })
                                            .to_string()
                                        } else {
                                            read_dedup_cache.insert(key, (steps + 1, sha256));
                                            value.to_string()
                                        }
                                    } else {
                                        read_dedup_cache.insert(key, (steps + 1, sha256));
                                        value.to_string()
                                    }
                                } else {
                                    if self.config.dedup_reads
                                        && call.name == "read_file"
                                        && force_read
                                    {
                                        if let (Some(file_path), Some(sha256)) = (
                                            value.get("path").and_then(serde_json::Value::as_str),
                                            value.get("sha256").and_then(serde_json::Value::as_str),
                                        ) {
                                            let offset = call
                                                .arguments
                                                .get("offset")
                                                .and_then(serde_json::Value::as_u64)
                                                .unwrap_or(1)
                                                .max(1);
                                            let limit = call
                                                .arguments
                                                .get("limit")
                                                .and_then(serde_json::Value::as_u64)
                                                .unwrap_or(400)
                                                .clamp(1, 2000);
                                            let number_arg = call
                                                .arguments
                                                .get("number")
                                                .and_then(serde_json::Value::as_bool);
                                            read_dedup_cache.insert(
                                                (file_path.to_string(), offset, limit, number_arg),
                                                (steps + 1, sha256.to_string()),
                                            );
                                        }
                                    }
                                    value.to_string()
                                }
                            }
                            Err(error) => format!("工具错误：{error}"),
                        };
                        let max_tool_result_chars = self.config.max_tool_result_chars.max(256);
                        let truncated = truncate_tool_result(&raw_content, max_tool_result_chars);
                        let content = match (&self.artifact_store, raw_content != truncated) {
                            // §9.3：完整结果入 CAS，模型拿「指针+预览」而非盲截断；
                            // MIME/大小/截断原因/ref 一并携带（hash 即 CAS ref）。
                            // 预览同样必须过注入净化（审查 N8：此前大结果分支绕过
                            // sanitize_tool_result，>50k 字符即可夹带注入文本）。
                            (Some(store), true) => match store.put(raw_content.as_bytes()) {
                                Ok(hash) => {
                                    let safe_preview = sanitize_tool_result(&call.name, &truncated);
                                    serde_json::json!({
                                        "artifact": {
                                            "ref": hash,
                                            "mime": "text/plain",
                                            "size_bytes": raw_content.len(),
                                            "truncation_reason": format!(
                                                "工具结果超过 {} 字符上限，完整内容已存 artifact：用 read_artifact(ref=<下面 artifact.ref>) 分页读取",
                                                max_tool_result_chars
                                            ),
                                            "preview": safe_preview,
                                        }
                                    })
                                    .to_string()
                                }
                                Err(_) => sanitize_tool_result(&call.name, &truncated),
                            },
                            _ => sanitize_tool_result(&call.name, &truncated),
                        };
                        messages.push(ChatMessage::tool(call.id.clone(), content.clone()));
                        self.audit
                            .lock()
                            .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                            .record(
                                &session.id,
                                "tool_call",
                                Some(call.name.clone()),
                                None,
                                content.clone(),
                            );
                        steps += 1;
                    }
                    // Keep the batch the model is about to read intact; only
                    // compress observations that are already outside the recent window
                    // according to the configured aging policy / tiered trimming config.
                    age_old_observations_with_config(
                        &mut messages,
                        &tools,
                        calls.len(),
                        &self.config,
                    );
                    // 无进展强制收敛（opt-in，默认 no_progress_turns == 0 关闭）：
                    // 成功的工作区文件写入会重置连续计数与阶段；否则累计连续无进展模型调用次数，
                    // 分别在 N（阶段一）与 N+M（阶段二）各注入一条收敛提示，且始终保持工具可用。
                    let mut no_progress_nudged_this_round = false;
                    if self.config.no_progress_turns > 0
                        && !chat_mode
                        && !turn_policy.is_read_only()
                    {
                        if had_workspace_write_progress {
                            no_progress_model_calls = 0;
                            no_progress_stage = 0;
                        } else if only_rejected_verification_plan || only_blocked_or_not_found {
                            // Opt-in: rejected-only verification_plan calls or turns where all
                            // tool calls were permission-denied / runtime command-guard or
                            // sandbox-rejected / exited with 127 (command not found) do not
                            // increment no_progress_model_calls.
                        } else {
                            no_progress_model_calls = no_progress_model_calls.saturating_add(1);
                            let has_next_model_turn =
                                self.config.max_turns == 0 || model_turns < self.config.max_turns;
                            if has_next_model_turn {
                                let threshold = self.config.no_progress_turns;
                                let grace = self.config.no_progress_grace_turns;
                                let stage1_prompt = if self.config.nudge_soft {
                                    NO_PROGRESS_STAGE1_SOFT_PROMPT
                                } else {
                                    NO_PROGRESS_STAGE1_PROMPT
                                };
                                let stage2_prompt = if self.config.nudge_soft {
                                    NO_PROGRESS_STAGE2_SOFT_PROMPT
                                } else {
                                    NO_PROGRESS_STAGE2_PROMPT
                                };
                                let nudge = if no_progress_stage == 0
                                    && no_progress_model_calls >= threshold
                                {
                                    no_progress_stage = 1;
                                    Some((
                                        stage1_prompt,
                                        format!(
                                            "no_progress_nudge stage=1 model_calls={no_progress_model_calls} threshold={threshold}"
                                        ),
                                    ))
                                } else if no_progress_stage == 1
                                    && grace > 0
                                    && no_progress_model_calls >= threshold.saturating_add(grace)
                                {
                                    no_progress_stage = 2;
                                    Some((
                                        stage2_prompt,
                                        format!(
                                            "no_progress_nudge stage=2 model_calls={no_progress_model_calls} threshold={} grace={grace}",
                                            threshold.saturating_add(grace)
                                        ),
                                    ))
                                } else {
                                    None
                                };
                                if let Some((prompt_text, progress_message)) = nudge {
                                    no_progress_nudged_this_round = true;
                                    messages.push(ChatMessage::user(prompt_text.to_string()));
                                    // 复用既有 TurnEvent::Compaction 变体携带稳定前缀 `no_progress_nudge `，
                                    // 避免改动 TurnEvent 枚举破坏外部穷举匹配（如 devtools/product-eval）；
                                    // Daemon 侧 turn_api/wire.rs 将此前缀映射为既有 SseEvent::Progress，
                                    // 直达 CLI `--output jsonl` 流而不改动线协议或 OpenAPI。
                                    emit(
                                        &mut events,
                                        &event_cell,
                                        TurnEvent::Compaction {
                                            summary: progress_message.clone(),
                                        },
                                    );
                                    self.audit
                                        .lock()
                                        .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                        .record(
                                            &session.id,
                                            "no_progress_nudge",
                                            None,
                                            None,
                                            progress_message.clone(),
                                        );
                                    tracing::info!(
                                        session_id = %session.id,
                                        turn_id = %turn_id,
                                        "{progress_message}"
                                    );
                                }
                            }
                        }
                    }
                    // Item 2: Repeat guard nudge — defers if no_progress_nudge already fired this
                    // round so the model never receives two simultaneous nudges.
                    if let Some((sig, repeated_tool, repeat_count)) = repeat_guard_nudge_triggered {
                        let has_next_model_turn =
                            self.config.max_turns == 0 || model_turns < self.config.max_turns;
                        if has_next_model_turn && !no_progress_nudged_this_round {
                            repeat_guard.mark_nudged(sig);
                            messages.push(ChatMessage::user(
                                loop_guards::format_repeat_guard_nudge(
                                    &repeated_tool,
                                    repeat_count,
                                ),
                            ));
                            let nudge_msg = format!(
                                "repeat_guard_nudge tool={repeated_tool} count={repeat_count} threshold={}",
                                repeat_guard.nudge_threshold()
                            );
                            emit(
                                &mut events,
                                &event_cell,
                                TurnEvent::RepeatGuard {
                                    kind: owo_agent_protocol::RepeatGuardKind::Nudge,
                                    tool: repeated_tool.clone(),
                                    count: repeat_count,
                                    message: nudge_msg.clone(),
                                },
                            );
                            self.audit
                                .lock()
                                .map_err(|_| AgentError::Session("审计锁中毒".into()))?
                                .record(
                                    &session.id,
                                    "repeat_guard_nudge",
                                    Some(repeated_tool.clone()),
                                    None,
                                    nudge_msg.clone(),
                                );
                            tracing::info!(
                                session_id = %session.id,
                                turn_id = %turn_id,
                                tool = %repeated_tool,
                                count = repeat_count,
                                "{nudge_msg}"
                            );
                        }
                    }
                }
            }
        }

        if final_text.is_none() {
            let (wrap_prompt, wrap_target, is_repeat_guard_stop, is_green_wrapup_stop) =
                if let Some((ref tool, count)) = repeat_guard_stop_reason {
                    (
                        loop_guards::format_repeat_guard_stop_prompt(tool, count),
                        "repeat_guard_wrap_up",
                        true,
                        false,
                    )
                } else if green_wrapup_stopped {
                    (
                        loop_guards::GREEN_WRAPUP_STOP_PROMPT.to_string(),
                        "green_wrapup_stop",
                        false,
                        true,
                    )
                } else {
                    reached_model_turn_limit = true;
                    (
                        WRAP_UP_PROMPT.to_string(),
                        "turn_limit_wrap_up",
                        false,
                        false,
                    )
                };
            // 步数耗尽或重复守卫硬停不能只甩一句报错：再补一次不带工具的收尾总结，
            // 保证回合一定有可见结论（审查/分析类任务据此产出报告），
            // 而不是让用户看到「思考完就停住」。
            if abort.load(Ordering::Relaxed) {
                commit_turn_messages(session, &messages);
                return Err(AgentError::Aborted);
            }
            emit(&mut events, &event_cell, TurnEvent::ModelCall);
            let mut wrap_messages = messages.clone();
            wrap_messages.push(ChatMessage::user(wrap_prompt));
            let wrap_model = session.model_override.clone();
            let wrap_up_started = std::time::Instant::now();
            let wrap_request_started = std::sync::atomic::AtomicBool::new(false);
            let wrap_up = {
                let mut emit_wrap_delta = |delta: String| {
                    emit(&mut events, &event_cell, TurnEvent::TokenDelta { delta });
                };
                let mut wrap_chunks = |chunk: StreamChunk| {
                    if let StreamChunk::Content(delta) = chunk {
                        emit_wrap_delta(delta);
                    }
                };
                let wrap_request = async {
                    tokio::select! {
                        biased;
                        _ = wait_for_abort(abort) => Err(AgentError::Aborted),
                        result = async {
                            wrap_request_started.store(true, Ordering::Relaxed);
                            self.provider
                                .complete_stream_with_reasoning_and_model_observed(
                                    wrap_model.as_deref(),
                                    &wrap_messages,
                                    &[],
                                    &mut wrap_chunks,
                                )
                                .await
                                .map_err(AgentError::Gateway)
                        } => result,
                    }
                };
                match self.config.turn_deadline {
                    Some(_) => match budget.remaining(Phase::Model) {
                        Ok(remaining) => {
                            match tokio::time::timeout(remaining, wrap_request).await {
                                Ok(result) => result,
                                Err(_) => Err(AgentError::Gateway(format!(
                                    "预算耗尽：phase=model elapsed_ms={}（§9.2 wrap-up）",
                                    budget.turn_elapsed().as_millis()
                                ))),
                            }
                        }
                        Err(exceeded) => Err(exceeded.to_agent_error()),
                    },
                    None => wrap_request.await,
                }
            };
            let wrap_up_elapsed = wrap_up_started.elapsed();
            let wrap_request_was_started = wrap_request_started.load(Ordering::Relaxed);
            if wrap_request_was_started {
                model_requests = model_requests.saturating_add(1);
                budget.record(Phase::Model, wrap_up_elapsed);
                phase_timings.push(PhaseTiming {
                    phase: Phase::Model.as_str().to_string(),
                    elapsed_ms: wrap_up_elapsed.as_millis() as u64,
                    target: wrap_target.to_string(),
                    first_token_ms: None,
                });
            }
            if matches!(&wrap_up, Err(AgentError::Aborted)) {
                if wrap_request_was_started {
                    let request_record = ModelCallRecord {
                        metadata: ModelCallMetadata {
                            model: wrap_model.clone(),
                            latency_ms: Some(wrap_up_elapsed.as_millis() as u64),
                            ..ModelCallMetadata::default()
                        },
                        succeeded: false,
                    };
                    session.transient_model_calls.push(request_record.clone());
                    model_calls.push(request_record);
                }
                commit_turn_messages(session, &messages);
                return Err(AgentError::Aborted);
            }
            let mut wrap_reasoning_replay = None;
            let wrap_up = match wrap_up {
                Ok(observed) => {
                    wrap_reasoning_replay = observed.reasoning_replay;
                    let mut request_metadata = observed.metadata.clone();
                    request_metadata
                        .latency_ms
                        .get_or_insert(wrap_up_elapsed.as_millis() as u64);
                    let request_record = ModelCallRecord {
                        metadata: request_metadata,
                        succeeded: true,
                    };
                    session.transient_model_calls.push(request_record.clone());
                    model_calls.push(request_record);
                    for record in &observed.metadata.length_salvage {
                        emit(
                            &mut events,
                            &event_cell,
                            TurnEvent::LengthSalvage {
                                kind: record.kind,
                                continuation: record.continuation,
                                max_continuations: record.max_continuations,
                                message: record.message.clone(),
                            },
                        );
                    }
                    if let Some(request_usage) = observed.metadata.usage {
                        usage.add(&request_usage);
                    } else {
                        usage_known = false;
                    }
                    Ok(observed.output)
                }
                Err(error) => {
                    if wrap_request_was_started {
                        usage_known = false;
                        let request_record = ModelCallRecord {
                            metadata: ModelCallMetadata {
                                model: wrap_model.clone(),
                                latency_ms: Some(wrap_up_elapsed.as_millis() as u64),
                                ..ModelCallMetadata::default()
                            },
                            succeeded: false,
                        };
                        session.transient_model_calls.push(request_record.clone());
                        model_calls.push(request_record);
                    }
                    Err(error.to_string())
                }
            };
            // 收尾总结同样不允许「空手而归」：模型没产出内容（或调用失败）时，
            // 用本回合已执行的工具动作摘要兜底——回合必须以可见结论结束。
            let text = match wrap_up {
                Ok(ModelOutput::Text(text)) if !text.trim().is_empty() => text,
                Ok(_) if is_repeat_guard_stop => {
                    let (tool, count) = repeat_guard_stop_reason
                        .as_ref()
                        .map(|(t, c)| (t.as_str(), *c))
                        .unwrap_or(("unknown", 0));
                    synthesize_fallback_reply(
                        &messages,
                        steps,
                        &format!("工具 `{tool}` 重复调用达上限（{count} 次）且收尾总结未产出内容"),
                    )
                }
                Ok(_) if is_green_wrapup_stop => synthesize_fallback_reply(
                    &messages,
                    steps,
                    "测试已通过且收敛提醒达上限，已停止工具调用且收尾总结未产出内容",
                ),
                Ok(_) => synthesize_fallback_reply(
                    &messages,
                    steps,
                    &format!(
                        "达到最大回合数（{}）且收尾总结未产出内容",
                        self.config.max_turns
                    ),
                ),
                Err(error) if is_repeat_guard_stop => {
                    let (tool, count) = repeat_guard_stop_reason
                        .as_ref()
                        .map(|(t, c)| (t.as_str(), *c))
                        .unwrap_or(("unknown", 0));
                    synthesize_fallback_reply(
                        &messages,
                        steps,
                        &format!(
                            "工具 `{tool}` 重复调用达上限（{count} 次）且收尾总结调用失败：{error}"
                        ),
                    )
                }
                Err(error) if is_green_wrapup_stop => synthesize_fallback_reply(
                    &messages,
                    steps,
                    &format!(
                        "测试已通过且收敛提醒达上限，已停止工具调用且收尾总结调用失败：{error}"
                    ),
                ),
                Err(error) => synthesize_fallback_reply(
                    &messages,
                    steps,
                    &format!(
                        "达到最大回合数（{}）且收尾总结调用失败：{error}",
                        self.config.max_turns
                    ),
                ),
            };
            messages.push(
                ChatMessage::assistant_text(text.clone())
                    .with_reasoning_replay(wrap_reasoning_replay),
            );
            final_text = Some(text.clone());
            emit(&mut events, &event_cell, TurnEvent::Final { text });
        }
        let persist_started = std::time::Instant::now();
        commit_turn_messages(session, &messages);
        // A2-1 Stop hook：回合结束通知（finally 类动作如测试/通知）。
        // 纯对话下 hooks 为空：Stop hook 常用于跑测试/发通知，不能借纯对话触发本机命令。
        let hooks = if chat_mode {
            crate::hooks::HookManager::default()
        } else {
            self.hooks_snapshot()
        };
        if !hooks.is_empty() {
            let _ = hooks
                .run(
                    crate::hooks::HookEvent::Stop,
                    &serde_json::json!({
                        "session_id": session.id,
                        "stop_reason": final_text
                            .as_deref()
                            .map(|text| text.chars().take(120).collect::<String>()),
                    }),
                )
                .await;
        }
        let persist_elapsed = persist_started.elapsed();
        budget.record(Phase::Persistence, persist_elapsed);
        phase_timings.push(PhaseTiming {
            phase: Phase::Persistence.as_str().to_string(),
            elapsed_ms: persist_elapsed.as_millis() as u64,
            target: String::new(),
            first_token_ms: None,
        });
        usage_known &= model_requests > 0;
        let completion_status = if self.config.subagent_depth > 0 {
            // 子代理 / Team Worker 不进入 Single 验收门控（见 Text 分支说明）。
            turn_completion_status.unwrap_or(owo_agent_protocol::CompletionStatusV1::Accepted)
        } else if reached_model_turn_limit || budget_exhausted {
            assess_single_turn_completion(
                session,
                prompt,
                &turn_id,
                &events,
                true,
                final_text.as_deref(),
            )
        } else if let Some(status) = turn_completion_status {
            status
        } else {
            assess_single_turn_completion(
                session,
                prompt,
                &turn_id,
                &events,
                false,
                final_text.as_deref(),
            )
        };
        session.completion_record =
            crate::trace::single_completion_record(session, completion_status);
        Ok(TurnOutcome {
            model_calls,
            final_text,
            completion_status,
            reached_model_turn_limit,
            steps,
            events,
            prompt: prompt.to_string(),
            started_at,
            duration_ms: started.elapsed().as_millis() as u64,
            usage,
            usage_known,
            phase_timings,
            tools_fingerprint: schema_report.fingerprint,
        })
    }
}
