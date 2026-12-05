use async_trait::async_trait;
use owo_agent_core::gateway::{
    budget_violation, parse_usage_value, ChatMessage, ModelCallMetadata, ModelOutput,
    ModelProvider, ObservedModelOutput, StreamChunk, TokenUsage, ToolCall,
};
use owo_agent_core::tools::ToolSpec;
use owo_agent_protocol::{HostedCreditReceipt, ModelRequestMetricV1, ModelTokenUsageV1};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;
const MAX_BODY: usize = 128 * 1024;
const MAX_RESPONSE: usize = 128 * 1024;

#[derive(Debug, Clone, Copy, Deserialize)]
pub(super) struct WorkPolicy {
    pub output_tokens: usize,
    pub context_tokens: usize,
    pub task_token_budget: u64,
}

#[derive(Deserialize)]
struct PolicyFile {
    max_calls_per_turn: usize,
    max_multimodal_request_bytes: usize,
    request_timeout_seconds: u64,
    models: BTreeMap<String, WorkPolicy>,
}

fn policies() -> &'static PolicyFile {
    static POLICIES: std::sync::OnceLock<PolicyFile> = std::sync::OnceLock::new();
    POLICIES.get_or_init(|| {
        serde_json::from_str(include_str!("../../../../config/hosted-work-policy.json"))
            .expect("valid embedded hosted Work policy")
    })
}

pub(super) fn max_multimodal_request_bytes() -> usize {
    policies().max_multimodal_request_bytes
}

struct Settlement {
    usage: TokenUsage,
    receipt: HostedCreditReceipt,
}

pub(super) struct HostedWork {
    client: reqwest::Client,
    port: u16,
    model: String,
    grant: String,
    turn_id: String,
    policy: WorkPolicy,
    sequence: AtomicUsize,
    settled: Mutex<BTreeMap<String, Settlement>>,
}

impl HostedWork {
    pub(super) fn new(model: &str, grant: &str, turn_id: &str) -> Result<Self, String> {
        if !super::hosted::allowed_model(model)
            || !policies().models.contains_key(model)
            || grant.len() != 64
            || !grant.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err("hosted_grant_invalid".into());
        }
        let port = std::env::var("OWO_DESKTOP_HOSTED_CHAT_PORT")
            .ok()
            .and_then(|port| port.parse::<u16>().ok())
            .filter(|port| *port != 0)
            .ok_or("hosted_desktop_restart_required")?;
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            // Outlast the desktop bridge's own deadline so a late sanitized reply
            // is observed instead of racing an unknown-outcome timeout.
            .timeout(Duration::from_secs(policies().request_timeout_seconds + 15))
            .build()
            .map_err(|_| "hosted_bridge_unavailable")?;
        Ok(Self {
            client,
            port,
            model: model.into(),
            grant: grant.into(),
            turn_id: turn_id.into(),
            policy: policies().models[model],
            sequence: AtomicUsize::new(0),
            settled: Mutex::new(BTreeMap::new()),
        })
    }

    pub(super) fn policy(&self) -> WorkPolicy {
        self.policy
    }

    pub(super) fn annotate_metrics(&self, metrics: &mut Vec<ModelRequestMetricV1>) {
        let Ok(settled) = self.settled.lock() else {
            return;
        };
        for (id, settlement) in settled.iter() {
            if let Some(call) = metrics
                .iter_mut()
                .find(|call| call.request_id.as_deref() == Some(id.as_str()))
            {
                call.hosted_credit_receipt = Some(settlement.receipt.clone());
            } else {
                // A provider reply may have settled before a parse error, timeout,
                // or cancellation prevented the agent from recording its metadata.
                let usage = settlement.usage;
                if let Some(call) = metrics
                    .iter_mut()
                    .find(|call| !call.succeeded && call.request_id.is_none())
                {
                    call.request_id = Some(id.clone());
                    call.model = Some(self.model.clone());
                    call.usage = Some(metric_usage(usage));
                    call.hosted_credit_receipt = Some(settlement.receipt.clone());
                } else {
                    metrics.push(ModelRequestMetricV1 {
                        request_id: Some(id.clone()),
                        model: Some(self.model.clone()),
                        usage: Some(metric_usage(usage)),
                        latency_ms: None,
                        succeeded: false,
                        hosted_credit_receipt: Some(settlement.receipt.clone()),
                    });
                }
            }
        }
    }

    async fn request(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
    ) -> Result<ObservedModelOutput, String> {
        let body = request_body(&self.model, self.policy.output_tokens, messages, tools)?;
        let sequence = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        if sequence > policies().max_calls_per_turn {
            return Err("hosted_work_call_limit".into());
        }
        if let Some(error) = budget_violation(
            &self.usage_snapshot(),
            Some(self.policy.task_token_budget),
            None,
            0.0,
            0.0,
        ) {
            return Err(error);
        }
        let event_id = format!("{}-{sequence}", self.turn_id);
        let request_id = format!("work-{event_id}");
        let mut response = self
            .client
            .post(format!("http://127.0.0.1:{}/work-completion", self.port))
            .bearer_auth(&self.grant)
            .header("Idempotency-Key", event_id)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body)
            .send()
            .await
            .map_err(|_| "hosted_outcome_unknown")?;
        let status = response.status();
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "hosted_outcome_unknown")?
        {
            if bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE {
                return Err("hosted_response_invalid".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| "hosted_response_invalid")?;
        if value["id"].as_str() == Some(&request_id) && value["model"].as_str() == Some(&self.model)
        {
            let settlement = settlement(&value).ok_or("hosted_response_invalid")?;
            self.settled
                .lock()
                .map_err(|_| "hosted_response_invalid")?
                .insert(request_id.clone(), settlement);
        }
        if !status.is_success() {
            let code = match value["error"].as_str().unwrap_or_default() {
                code @ ("login_required"
                | "active_trial_required"
                | "quota_exceeded"
                | "try_later"
                | "upstream_rejected"
                | "upstream_balance_insufficient"
                | "upstream_authentication_failed"
                | "upstream_rate_limited"
                | "upstream_unavailable"
                | "provider_usage_invalid"
                | "settlement_failed"
                | "request_already_started"
                | "hosted_outcome_unknown"
                | "hosted_work_not_enabled"
                | "unsupported_hosted_work_request"
                | "hosted_work_reply_invalid"
                | "hosted_work_output_limit"
                | "hosted_work_context_too_large"
                | "metering_not_enabled_for_account") => code,
                _ => "hosted_bridge_unavailable",
            };
            return Err(code.into());
        }
        let usage = self
            .settled
            .lock()
            .map_err(|_| "hosted_response_invalid")?
            .get(&request_id)
            .ok_or("hosted_response_invalid")?
            .usage;
        Ok(ObservedModelOutput {
            output: parse_output(&value, tools)?,
            metadata: ModelCallMetadata {
                request_id: Some(request_id),
                model: Some(self.model.clone()),
                usage: Some(usage),
                ..ModelCallMetadata::default()
            },
            reasoning_replay: None,
        })
    }
}

fn metric_usage(usage: TokenUsage) -> ModelTokenUsageV1 {
    ModelTokenUsageV1 {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        total_tokens: usage.total_tokens,
    }
}

fn settlement(value: &Value) -> Option<Settlement> {
    let usage = parse_usage_value(&value["usage"]);
    if usage.prompt_tokens == 0
        || usage.total_tokens != usage.prompt_tokens.checked_add(usage.completion_tokens)?
    {
        return None;
    }
    let credits = value["owo_credits"]
        .as_f64()
        .filter(|credits| credits.is_finite() && (0.0..=10000.0).contains(credits))?;
    let cached_prompt_tokens = value
        .pointer("/usage/prompt_tokens_details/cached_tokens")?
        .as_u64()
        .filter(|cached| *cached <= usage.prompt_tokens)?;
    Some(Settlement {
        usage,
        receipt: HostedCreditReceipt {
            centi_credits: (credits * 100.0).round() as u64,
            cached_prompt_tokens,
            output_truncated: false,
        },
    })
}

fn parse_output(value: &Value, tools: &[ToolSpec]) -> Result<ModelOutput, String> {
    let invalid = || "hosted_work_reply_invalid".to_owned();
    let message = value.pointer("/choices/0/message").ok_or_else(invalid)?;
    if message["role"] != "assistant" {
        return Err(invalid());
    }
    if let Some(calls) = message["tool_calls"].as_array() {
        if calls.is_empty() || calls.len() > 16 {
            return Err(invalid());
        }
        let mut parsed: Vec<ToolCall> = Vec::new();
        for call in calls {
            let id = call["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or_else(invalid)?;
            let name = call["function"]["name"].as_str().ok_or_else(invalid)?;
            if call["type"] != "function"
                || !tools.iter().any(|tool| tool.name == name)
                || parsed.iter().any(|prior| prior.id == id)
            {
                return Err(invalid());
            }
            let arguments = call["function"]["arguments"].as_str().ok_or_else(invalid)?;
            let arguments: Value = serde_json::from_str(arguments).map_err(|_| invalid())?;
            if !arguments.is_object() {
                return Err(invalid());
            }
            parsed.push(ToolCall {
                id: id.into(),
                name: name.into(),
                arguments,
            });
        }
        Ok(ModelOutput::ToolCalls(parsed))
    } else {
        message["content"]
            .as_str()
            .filter(|text| !text.trim().is_empty())
            .map(|text| ModelOutput::Text(text.into()))
            .ok_or_else(invalid)
    }
}

fn request_body(
    model: &str,
    output_tokens: usize,
    messages: &[ChatMessage],
    tools: &[ToolSpec],
) -> Result<String, String> {
    let tools: Vec<Value> = tools
        .iter()
        .map(|tool| {
            json!({"type": "function", "function": {
                "name": tool.name, "description": tool.description, "parameters": tool.input_schema,
            }})
        })
        .collect();
    let encode = |messages: &[Value]| {
        json!({
            "model": model, "messages": messages, "tools": tools, "stream": false,
            "max_completion_tokens": output_tokens,
        })
        .to_string()
    };
    let mut wire = Vec::with_capacity(messages.len());
    let mut users = Vec::new();
    for message in messages {
        if message.role == "user" {
            users.push(wire.len());
        }
        let mut m = json!({ "role": message.role, "content": message.openai_content() });
        if let Some(id) = &message.tool_call_id {
            m["tool_call_id"] = json!(id);
        }
        if let Some(calls) = &message.tool_calls {
            m["tool_calls"] = json!(calls
                .iter()
                .map(|call| json!({
                    "id": call.id, "type": "function", "function": {
                        "name": call.name, "arguments": call.arguments.to_string()
                    },
                }))
                .collect::<Vec<_>>());
        }
        wire.push(m);
    }
    if wire.len() <= 256 {
        let body = encode(&wire);
        if super::hosted::body_fits(&wire, body.len(), MAX_BODY) {
            return Ok(body);
        }
    }
    // Preserve the initial system prompt and original user goal. Older messages
    // must have a structured handoff; silently dropping user turns is not allowed.
    let mut start = if wire.first().is_some_and(|m| m["role"] == "system") {
        1
    } else {
        0
    };
    if wire.get(start).is_some_and(|m| m["role"] == "user") {
        start += 1;
    }
    let head = &wire[..start];
    for start in users.into_iter().skip(1) {
        if head.len() + wire.len() - start > 256 {
            continue;
        }
        let mut selected = Vec::new();
        selected.extend_from_slice(head);
        selected.extend_from_slice(&wire[start..]);
        let body = encode(&selected);
        if super::hosted::body_fits(&selected, body.len(), MAX_BODY) {
            return Ok(body);
        }
    }
    Err("hosted_work_context_too_large".into())
}

#[async_trait]
impl ModelProvider for HostedWork {
    fn validate_image_input(&self, _model: Option<&str>, _has_images: bool) -> Result<(), String> {
        Ok(())
    }

    fn supports_auxiliary_requests(&self) -> bool {
        true
    }

    async fn complete(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
    ) -> Result<ModelOutput, String> {
        Ok(self.request(messages, tools).await?.output)
    }

    async fn complete_with_model_observed(
        &self,
        _model: Option<&str>,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
    ) -> Result<ObservedModelOutput, String> {
        self.request(messages, tools).await
    }

    async fn complete_stream_with_reasoning_and_model_observed(
        &self,
        _model: Option<&str>,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
        on_chunk: &mut (dyn FnMut(StreamChunk) + Send),
    ) -> Result<ObservedModelOutput, String> {
        let output = self.request(messages, tools).await?;
        if let ModelOutput::Text(text) = &output.output {
            on_chunk(StreamChunk::Content(text.clone()));
        }
        Ok(output)
    }

    fn usage_snapshot(&self) -> TokenUsage {
        let mut usage = TokenUsage::default();
        if let Ok(settled) = self.settled.lock() {
            for call in settled.values() {
                usage.add(&call.usage);
            }
        }
        usage
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn work_encodes_tool_calls_and_results_without_private_metadata() {
        let messages = [
            ChatMessage::system("work".into()),
            ChatMessage::user("read".into()),
            ChatMessage::assistant_tool_calls(vec![ToolCall {
                id: "local_1".into(),
                name: "read".into(),
                arguments: json!({"path":"README.md"}),
            }]),
            ChatMessage::tool("local_1".into(), "sample text".into()),
        ];
        let wire: Value =
            serde_json::from_str(&request_body("kimi-k3.1-pro", 16_384, &messages, &[]).unwrap())
                .unwrap();
        assert_eq!(
            wire["messages"][2]["tool_calls"][0]["function"]["arguments"],
            r#"{"path":"README.md"}"#
        );
        assert_eq!(wire["messages"][3]["tool_call_id"], "local_1");
        assert_eq!(wire["max_completion_tokens"], 16_384);
        assert!(wire["messages"][1].get("input").is_none());
    }

    #[test]
    fn work_sends_images_alongside_tool_context() {
        let image = owo_agent_core::MessageImage {
            url: format!("data:image/png;base64,{}", "AAAA".repeat(MAX_BODY / 4)),
        };
        let messages = [
            ChatMessage::system("work".into()),
            ChatMessage::user_with_images("inspect".into(), vec![image.clone()]),
        ];
        let body = request_body("kimi-k3.1-pro", 16_384, &messages, &[]).unwrap();
        assert!(body.len() > MAX_BODY);
        let wire: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(wire["messages"][1]["content"][0]["text"], "inspect");
        assert_eq!(
            wire["messages"][1]["content"][1]["image_url"]["url"],
            image.url.as_str()
        );
    }

    #[test]
    fn work_keeps_the_original_goal_when_a_long_history_must_be_trimmed() {
        let messages = [
            ChatMessage::system("system".into()),
            ChatMessage::user("goal".into()),
            ChatMessage::assistant_text("old".into()),
            ChatMessage::user("x".repeat(MAX_BODY)),
            ChatMessage::assistant_text("new".into()),
            ChatMessage::user("read".into()),
        ];
        let wire: Value =
            serde_json::from_str(&request_body("kimi-k3.1-pro", 16_384, &messages, &[]).unwrap())
                .unwrap();
        assert_eq!(wire["messages"].as_array().unwrap().len(), 3);
        assert_eq!(wire["messages"][0]["content"], "system");
        assert_eq!(wire["messages"][1]["content"], "goal");
        assert_eq!(wire["messages"][2]["content"], "read");
        // The goal itself is never dropped to make room: an oversized goal is a
        // visible stop, not a silent rewrite of what the user asked for.
        let oversized = [
            ChatMessage::system("system".into()),
            ChatMessage::user("x".repeat(MAX_BODY)),
        ];
        assert_eq!(
            request_body("kimi-k3.1-pro", 16_384, &oversized, &[]).unwrap_err(),
            "hosted_work_context_too_large"
        );
    }
}
