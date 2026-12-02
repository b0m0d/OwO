use std::convert::Infallible;

use axum::response::sse::Event;
use owo_agent_protocol::SseEvent;
use serde::Deserialize;
use serde_json::{json, Value};

pub(crate) fn to_sse(event: &owo_agent_core::TurnEvent) -> Option<SseEvent> {
    match event {
        owo_agent_core::TurnEvent::ModelCall => Some(SseEvent::Progress {
            message: "模型调用".to_string(),
        }),
        owo_agent_core::TurnEvent::TokenDelta { delta } => Some(SseEvent::TokenDelta {
            delta: delta.clone(),
        }),
        owo_agent_core::TurnEvent::ReasoningDelta { delta } => Some(SseEvent::ReasoningDelta {
            delta: delta.clone(),
        }),
        owo_agent_core::TurnEvent::PlanUpdate { steps } => Some(SseEvent::PlanUpdate {
            steps: steps.clone(),
        }),
        owo_agent_core::TurnEvent::Compaction { summary }
            if summary.starts_with("no_progress_nudge ") =>
        {
            Some(SseEvent::Progress {
                message: summary.clone(),
            })
        }
        owo_agent_core::TurnEvent::Compaction { summary } => Some(SseEvent::Compaction {
            summary: summary.clone(),
        }),
        owo_agent_core::TurnEvent::BudgetWrapup {
            kind,
            stage,
            message,
        } => Some(SseEvent::BudgetWrapup {
            kind: *kind,
            stage: *stage,
            message: message.clone(),
        }),
        owo_agent_core::TurnEvent::RepeatGuard {
            kind,
            tool,
            count,
            message,
        } => Some(SseEvent::RepeatGuard {
            kind: *kind,
            tool: tool.clone(),
            count: *count,
            message: message.clone(),
        }),
        owo_agent_core::TurnEvent::CompletionGate {
            attempt,
            max_attempts,
            message,
        } => Some(SseEvent::CompletionGate {
            attempt: *attempt,
            max_attempts: *max_attempts,
            message: message.clone(),
        }),
        owo_agent_core::TurnEvent::LengthSalvage {
            kind,
            continuation,
            max_continuations,
            message,
        } => Some(SseEvent::LengthSalvage {
            kind: *kind,
            continuation: *continuation,
            max_continuations: *max_continuations,
            message: message.clone(),
        }),
        owo_agent_core::TurnEvent::GreenWrapup {
            kind,
            attempt,
            max_attempts,
            message,
        } => Some(SseEvent::GreenWrapup {
            kind: *kind,
            attempt: *attempt,
            max_attempts: *max_attempts,
            message: message.clone(),
        }),
        owo_agent_core::TurnEvent::OfficialFixBlock {
            tool,
            reason,
            query,
        } => Some(SseEvent::OfficialFixBlock {
            tool: tool.clone(),
            reason: reason.clone(),
            query: query.clone(),
        }),
        owo_agent_core::TurnEvent::PermissionRequest(request) => {
            let explain = owo_agent_core::permissions::describe_request(request);
            Some(SseEvent::PermissionRequest {
                request_id: request.request_id.clone(),
                tool: request.tool.clone(),
                args: request.args.clone(),
                reason: request.reason.clone(),
                redacted_args: request.redacted_args.clone(),
                level: Some(request.level.label().to_string()),
                risk_note: request.risk_note.clone(),
                explain: Some(explain),
            })
        }
        owo_agent_core::TurnEvent::ToolStart {
            id,
            tool,
            args_preview,
        } => Some(SseEvent::ToolUse {
            id: id.clone(),
            tool: tool.clone(),
            args: args_preview
                .as_ref()
                .map(|preview| Value::String(preview.clone()))
                .unwrap_or(Value::Null),
        }),
        owo_agent_core::TurnEvent::ToolResult {
            id,
            tool,
            ok,
            error,
            preview,
            outputs,
            command_receipt,
        } => Some(SseEvent::ToolResult {
            id: id.clone(),
            tool: tool.clone(),
            ok: *ok,
            error: error.clone(),
            // 步骤 chip 展开区展示结果正文（core 已按属性截断到 1600 字符）。
            preview: preview.clone(),
            outputs: outputs.clone(),
            exit_code: command_receipt.as_ref().map(|receipt| receipt.exit_code),
            duration_ms: command_receipt
                .as_ref()
                .and_then(|receipt| receipt.duration_ms),
        }),
        owo_agent_core::TurnEvent::Final { text } => Some(SseEvent::Final { text: text.clone() }),
    }
}

pub(crate) fn to_event(seq: Option<u64>, sse: SseEvent) -> Result<Event, Infallible> {
    let name = match &sse {
        SseEvent::Progress { .. } => "progress",
        SseEvent::ToolUse { .. } => "tool_use",
        SseEvent::ToolResult { .. } => "tool_result",
        SseEvent::PermissionRequest { .. } => "permission_request",
        SseEvent::Final { .. } => "final",
        SseEvent::TokenDelta { .. } => "token_delta",
        SseEvent::Compaction { .. } => "compaction",
        SseEvent::BudgetWrapup { .. } => "budget_wrapup",
        SseEvent::RepeatGuard { .. } => "repeat_guard",
        SseEvent::CompletionGate { .. } => "completion_gate",
        SseEvent::LengthSalvage { .. } => "length_salvage",
        SseEvent::GreenWrapup { .. } => "green_wrapup",
        SseEvent::OfficialFixBlock { .. } => "official_fix_block",
        SseEvent::PermissionResolved { .. } => "permission_resolved",
        SseEvent::ReasoningDelta { .. } => "reasoning_delta",
        SseEvent::PlanUpdate { .. } => "plan_update",
        SseEvent::UserQuestion { .. } => "user_question",
        SseEvent::UserAnswered { .. } => "user_answered",
        SseEvent::TurnFailed { .. } => "turn_failed",
        SseEvent::TurnStats { .. } => "turn_stats",
    };
    // R10：SSE 事件统一携带协议版本 v（见 protocol::SSE_PROTOCOL_VERSION）。
    let mut payload = serde_json::to_value(&sse).unwrap_or_else(|_| json!({}));
    if let serde_json::Value::Object(map) = &mut payload {
        map.insert(
            "v".to_string(),
            json!(owo_agent_protocol::SSE_PROTOCOL_VERSION),
        );
    }
    let data = payload.to_string();
    let event = Event::default().event(name).data(data);
    Ok(match seq {
        Some(seq) => event.id(seq.to_string()),
        None => event,
    })
}

#[derive(Debug, Deserialize)]
pub(crate) struct TurnEventsQuery {
    pub(crate) turn_id: String,
    #[serde(default)]
    pub(crate) after_seq: u64,
    pub(crate) limit: Option<usize>,
}

pub(crate) fn is_turn_failed_event(event: &SseEvent) -> bool {
    // 取优合并：远端 engine 的显式 TurnFailed 终态优先；旧的 Progress 前缀
    // 仍识别（历史持久化事件回放兼容）。
    matches!(event, SseEvent::TurnFailed { .. })
        || matches!(event, SseEvent::Progress { message }
            if message.starts_with("turn failed:") || message.starts_with("session save failed:"))
}

#[cfg(test)]
mod media_tests {
    use super::*;
    #[test]
    fn command_receipt_survives_when_preview_is_truncated() {
        let event = owo_agent_core::TurnEvent::ToolResult {
            id: "cmd".into(),
            tool: "run_command".into(),
            ok: true,
            error: None,
            preview: Some("{ truncated…".into()),
            outputs: Vec::new(),
            command_receipt: Some(
                serde_json::from_value(json!({
                    "command_sha256":"command",
                    "exit_code":7,
                    "result_sha256":"result",
                    "duration_ms":31
                }))
                .unwrap(),
            ),
        };
        let data = serde_json::to_value(to_sse(&event)).unwrap();
        assert_eq!(data["exit_code"], 7);
        assert_eq!(data["duration_ms"], 31);
        assert_eq!(data["preview"], "{ truncated…");
    }

    #[test]
    fn tool_outputs_are_independent_of_the_truncated_human_preview() {
        let output = owo_agent_protocol::ToolOutputArtifact {
            artifact_id: "media-1".into(),
            kind: "image".into(),
            mime_type: "image/png".into(),
            bytes: 1024 * 1024,
            sha256: "abc".into(),
            path: "outputs/image.png".into(),
        };
        let event = owo_agent_core::TurnEvent::ToolResult {
            id: "call-1".into(),
            tool: "generate_image".into(),
            ok: true,
            error: None,
            preview: Some("{truncated".into()),
            outputs: vec![output.clone()],
            command_receipt: None,
        };
        let wire = to_sse(&event).unwrap();
        let serialized = serde_json::to_value(&wire).unwrap();
        assert_eq!(serialized["outputs"][0]["artifact_id"], output.artifact_id);
        let restored: SseEvent = serde_json::from_value(serialized).unwrap();
        assert!(
            matches!(restored, SseEvent::ToolResult { outputs, .. } if outputs == vec![output])
        );
        let legacy: SseEvent = serde_json::from_value(
            json!({"type":"tool_result","id":"old","tool":"read_file","ok":true}),
        )
        .unwrap();
        assert!(matches!(legacy, SseEvent::ToolResult { outputs, .. } if outputs.is_empty()));
    }

    #[test]
    fn no_progress_nudge_event_maps_to_existing_sse_progress_variant() {
        let message = "no_progress_nudge stage=1 model_calls=2 threshold=2".to_string();
        let event = owo_agent_core::TurnEvent::Compaction {
            summary: message.clone(),
        };
        let wire = to_sse(&event).expect("no_progress_nudge 事件必须映射到 SseEvent::Progress");
        let serialized = serde_json::to_value(&wire).unwrap();
        assert_eq!(serialized["type"], "progress");
        assert_eq!(serialized["message"], message);

        let regular = owo_agent_core::TurnEvent::Compaction {
            summary: "历史已压缩".to_string(),
        };
        let regular_wire = to_sse(&regular).expect("普通压缩事件应保持 Compaction 映射");
        let regular_serialized = serde_json::to_value(&regular_wire).unwrap();
        assert_eq!(regular_serialized["type"], "compaction");
        assert_eq!(regular_serialized["summary"], "历史已压缩");
    }

    #[test]
    fn budget_wrapup_events_map_to_dedicated_sse_variant_not_compaction() {
        let nudge_msg =
            "budget_wrapup_nudge stage=1 ratio=0.60 used_tokens=360000 cap_tokens=600000 pct=60"
                .to_string();
        let nudge = owo_agent_core::TurnEvent::BudgetWrapup {
            kind: owo_agent_protocol::BudgetWrapupKind::Nudge,
            stage: Some(1),
            message: nudge_msg.clone(),
        };
        let nudge_wire =
            to_sse(&nudge).expect("budget_wrapup nudge 必须映射到 SseEvent::BudgetWrapup");
        let nudge_json = serde_json::to_value(&nudge_wire).unwrap();
        assert_eq!(nudge_json["type"], "budget_wrapup");
        assert_eq!(nudge_json["kind"], "nudge");
        assert_eq!(nudge_json["stage"], 1);
        assert_eq!(nudge_json["message"], nudge_msg);
        assert!(to_event(Some(7), nudge_wire).is_ok());

        let exhausted_msg =
            "budget_wrapup_exhausted used_tokens=605000 cap_tokens=600000".to_string();
        let exhausted = owo_agent_core::TurnEvent::BudgetWrapup {
            kind: owo_agent_protocol::BudgetWrapupKind::Exhausted,
            stage: None,
            message: exhausted_msg.clone(),
        };
        let exhausted_wire =
            to_sse(&exhausted).expect("budget_wrapup exhausted 必须映射到 SseEvent::BudgetWrapup");
        let exhausted_json = serde_json::to_value(&exhausted_wire).unwrap();
        assert_eq!(exhausted_json["type"], "budget_wrapup");
        assert_eq!(exhausted_json["kind"], "exhausted");
        assert!(exhausted_json.get("stage").is_none());
        assert_eq!(exhausted_json["message"], exhausted_msg);
        assert!(to_event(Some(8), exhausted_wire).is_ok());
    }

    #[test]
    fn repeat_guard_and_completion_gate_map_to_dedicated_sse_variants() {
        let rg = owo_agent_core::TurnEvent::RepeatGuard {
            kind: owo_agent_protocol::RepeatGuardKind::Stop,
            tool: "read_file".to_string(),
            count: 6,
            message: "repeat_guard_stop tool=read_file count=6 threshold=6".to_string(),
        };
        let rg_wire = to_sse(&rg).expect("repeat_guard must map to SseEvent::RepeatGuard");
        let rg_json = serde_json::to_value(&rg_wire).unwrap();
        assert_eq!(rg_json["type"], "repeat_guard");
        assert_eq!(rg_json["kind"], "stop");
        assert_eq!(rg_json["tool"], "read_file");
        assert_eq!(rg_json["count"], 6);
        assert!(to_event(Some(9), rg_wire).is_ok());

        let cg = owo_agent_core::TurnEvent::CompletionGate {
            attempt: 1,
            max_attempts: 1,
            message: "completion_gate_fired attempt=1 max_attempts=1".to_string(),
        };
        let cg_wire = to_sse(&cg).expect("completion_gate must map to SseEvent::CompletionGate");
        let cg_json = serde_json::to_value(&cg_wire).unwrap();
        assert_eq!(cg_json["type"], "completion_gate");
        assert_eq!(cg_json["attempt"], 1);
        assert_eq!(cg_json["max_attempts"], 1);
        assert!(to_event(Some(10), cg_wire).is_ok());

        let ls = owo_agent_core::TurnEvent::LengthSalvage {
            kind: owo_agent_protocol::LengthSalvageKind::ContinueText,
            continuation: 1,
            max_continuations: 2,
            message: "length_salvage: continuing truncated text output (continuation=1/2, partial_chars=80)"
                .to_string(),
        };
        let ls_wire = to_sse(&ls).expect("length_salvage must map to SseEvent::LengthSalvage");
        let ls_json = serde_json::to_value(&ls_wire).unwrap();
        assert_eq!(ls_json["type"], "length_salvage");
        assert_eq!(ls_json["kind"], "continue_text");
        assert_eq!(ls_json["continuation"], 1);
        assert_eq!(ls_json["max_continuations"], 2);
        assert!(to_event(Some(11), ls_wire).is_ok());

        let gw = owo_agent_core::TurnEvent::GreenWrapup {
            kind: owo_agent_protocol::GreenWrapupKind::Nudge,
            attempt: 1,
            max_attempts: 1,
            message: "green_wrapup_nudge attempt=1 max_attempts=1 tools=write_file".to_string(),
        };
        let gw_wire = to_sse(&gw).expect("green_wrapup must map to SseEvent::GreenWrapup");
        let gw_json = serde_json::to_value(&gw_wire).unwrap();
        assert_eq!(gw_json["type"], "green_wrapup");
        assert_eq!(gw_json["kind"], "nudge");
        assert_eq!(gw_json["attempt"], 1);
        assert_eq!(gw_json["max_attempts"], 1);
        assert!(to_event(Some(12), gw_wire).is_ok());

        let ofb = owo_agent_core::TurnEvent::OfficialFixBlock {
            tool: "web_fetch".to_string(),
            reason: "blocked GitHub pull request URL".to_string(),
            query: "https://github.com/org/repo/pull/123".to_string(),
        };
        let ofb_wire =
            to_sse(&ofb).expect("official_fix_block must map to SseEvent::OfficialFixBlock");
        let ofb_json = serde_json::to_value(&ofb_wire).unwrap();
        assert_eq!(ofb_json["type"], "official_fix_block");
        assert_eq!(ofb_json["tool"], "web_fetch");
        assert_eq!(ofb_json["reason"], "blocked GitHub pull request URL");
        assert_eq!(ofb_json["query"], "https://github.com/org/repo/pull/123");
        assert!(to_event(Some(13), ofb_wire).is_ok());
    }
}
