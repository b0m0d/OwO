use std::sync::Mutex;
use std::time::Duration;

use async_trait::async_trait;
use owo_agent_core::gateway::{
    parse_usage_value, ChatMessage, ModelCallMetadata, ModelOutput, ModelProvider,
    ObservedModelOutput, StreamChunk, TokenUsage,
};
use owo_agent_core::tools::ToolSpec;
use owo_agent_protocol::HostedCreditReceipt;
use serde_json::{json, Value};

const LIMIT: usize = 4096;
const MAX_MESSAGES: usize = 8;

pub(super) fn allowed_model(model: &str) -> bool {
    matches!(
        model,
        "deepseek-v4.1-flash-economy" | "deepseek-v4.1-flash" | "kimi-k3.1-pro"
    )
}

pub(super) struct HostedChat {
    client: reqwest::Client,
    port: u16,
    model: String,
    grant: String,
    turn_id: String,
    usage: Mutex<TokenUsage>,
    receipt: Mutex<Option<HostedCreditReceipt>>,
}

impl HostedChat {
    pub(super) fn new(model: &str, grant: &str, turn_id: &str) -> Result<Self, String> {
        if !allowed_model(model)
            || grant.len() != 64
            || !grant.bytes().all(|b| b.is_ascii_hexdigit())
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
            .timeout(Duration::from_secs(65))
            .build()
            .map_err(|_| "hosted_bridge_unavailable")?;
        Ok(Self {
            client,
            port,
            model: model.into(),
            grant: grant.into(),
            turn_id: turn_id.into(),
            usage: Mutex::new(TokenUsage::default()),
            receipt: Mutex::new(None),
        })
    }

    pub(super) fn receipt(&self) -> Option<HostedCreditReceipt> {
        self.receipt.lock().ok().and_then(|receipt| receipt.clone())
    }

    async fn request(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
    ) -> Result<ObservedModelOutput, String> {
        if !tools.is_empty() {
            return Err("hosted_text_only".into());
        }
        let body = request_body(&self.model, messages)?;
        let response = self
            .client
            .post(format!("http://127.0.0.1:{}/completion", self.port))
            .bearer_auth(&self.grant)
            .header("Idempotency-Key", &self.turn_id)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body)
            .send()
            .await
            .map_err(|_| "hosted_outcome_unknown")?;
        let status = response.status();
        let result: Value = response
            .json()
            .await
            .map_err(|_| "hosted_response_invalid")?;
        if !status.is_success() {
            let code = match result.get("error").and_then(Value::as_str).unwrap_or("") {
                code @ ("login_required"
                | "active_trial_required"
                | "quota_exceeded"
                | "try_later"
                | "upstream_rejected"
                | "upstream_unavailable"
                | "provider_usage_invalid"
                | "settlement_failed"
                | "request_already_started"
                | "hosted_outcome_unknown"
                | "not_found"
                | "metering_not_enabled_for_account") => code,
                _ => "hosted_bridge_unavailable",
            };
            return Err(code.into());
        }
        let credits = result
            .get("owo_credits")
            .and_then(Value::as_f64)
            .filter(|credits| credits.is_finite() && *credits >= 0.0 && *credits <= 10000.0)
            .ok_or("hosted_response_invalid")?;
        let output_truncated = result
            .pointer("/choices/0/finish_reason")
            .and_then(Value::as_str)
            == Some("length");
        let text = result
            .pointer("/choices/0/message/content")
            .and_then(Value::as_str)
            .filter(|text| !text.trim().is_empty())
            .ok_or(if output_truncated {
                "hosted_output_limit_empty"
            } else {
                "hosted_empty_reply"
            })?;
        let usage = parse_usage_value(&result["usage"]);
        if usage.prompt_tokens == 0
            || usage.total_tokens != usage.prompt_tokens.saturating_add(usage.completion_tokens)
        {
            return Err("hosted_response_invalid".into());
        }
        let cached_prompt_tokens = result
            .pointer("/usage/prompt_tokens_details/cached_tokens")
            .and_then(Value::as_u64)
            .filter(|cached| *cached <= usage.prompt_tokens)
            .ok_or("hosted_response_invalid")?;
        let receipt = HostedCreditReceipt {
            centi_credits: (credits * 100.0).round() as u64,
            cached_prompt_tokens,
            output_truncated,
        };
        *self.usage.lock().map_err(|_| "hosted_response_invalid")? = usage;
        *self.receipt.lock().map_err(|_| "hosted_response_invalid")? = Some(receipt);
        Ok(ObservedModelOutput {
            output: ModelOutput::Text(text.to_owned()),
            metadata: ModelCallMetadata {
                request_id: result.get("id").and_then(Value::as_str).map(str::to_owned),
                model: Some(self.model.clone()),
                usage: Some(usage),
                ..ModelCallMetadata::default()
            },
            reasoning_replay: None,
        })
    }
}

pub(super) fn body_fits(messages: &[Value], bytes: usize, text_limit: usize) -> bool {
    if bytes > super::hosted_work::max_multimodal_request_bytes() {
        return false;
    }
    let image_bytes = messages
        .iter()
        .filter_map(|message| message["content"].as_array())
        .flatten()
        .filter_map(|part| part.pointer("/image_url/url").and_then(Value::as_str))
        .map(str::len)
        .sum::<usize>();
    bytes.saturating_sub(image_bytes) <= text_limit
}

fn request_body(model: &str, messages: &[ChatMessage]) -> Result<String, String> {
    let wire = |message: &ChatMessage| {
        let has_text = message
            .content
            .as_deref()
            .is_some_and(|text| !text.trim().is_empty());
        (has_text || !message.images.is_empty())
            .then(|| json!({ "role": message.role, "content": message.openai_content() }))
    };
    let Some((last, history)) = messages.split_last() else {
        return Err("hosted_text_only".into());
    };
    if last.role != "user" {
        return Err("hosted_text_only".into());
    }
    let user = wire(last).ok_or("hosted_text_only")?;
    let system = history
        .first()
        .filter(|m| m.role == "system")
        .and_then(wire);
    let output_budget = if model == "deepseek-v4.1-flash-economy" {
        4096
    } else {
        8192
    };
    let encode = |messages: &[Value]| {
        json!({
            "model": model, "messages": messages, "max_completion_tokens": output_budget, "stream": false
        })
        .to_string()
    };
    let mut selected = vec![user];
    if !body_fits(&selected, encode(&selected).len(), LIMIT) {
        return Err("hosted_request_too_large".into());
    }
    if let Some(system) = system {
        let mut candidate = selected.clone();
        candidate.insert(0, system);
        if body_fits(&candidate, encode(&candidate).len(), LIMIT) {
            selected = candidate;
        }
    }
    // Keep complete recent user/assistant exchanges. Never truncate the newest user message.
    let insert_at = usize::from(selected.len() == 2);
    for pair in history.rchunks_exact(2) {
        if pair[0].role != "user"
            || pair[1].role != "assistant"
            || selected.len() + 2 > MAX_MESSAGES
        {
            break;
        }
        let (Some(user), Some(assistant)) = (wire(&pair[0]), wire(&pair[1])) else {
            break;
        };
        let mut candidate = selected.clone();
        candidate.splice(insert_at..insert_at, [user, assistant]);
        if !body_fits(&candidate, encode(&candidate).len(), LIMIT) {
            break;
        }
        selected = candidate;
    }
    Ok(encode(&selected))
}

#[async_trait]
impl ModelProvider for HostedChat {
    fn validate_image_input(&self, _model: Option<&str>, _has_images: bool) -> Result<(), String> {
        Ok(())
    }

    fn supports_tools(&self) -> bool {
        false
    }

    fn supports_auxiliary_requests(&self) -> bool {
        false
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
        self.usage.lock().map(|usage| *usage).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosted_history_is_bounded_in_bytes_and_keeps_complete_pairs() {
        let mut history = vec![ChatMessage::system("system".to_owned())];
        for _ in 0..8 {
            history.push(ChatMessage::user("旧消息".repeat(200)));
            history.push(ChatMessage::assistant_text("旧答案".repeat(200)));
        }
        history.push(ChatMessage::user("当前消息".into()));
        let body = request_body("kimi-k3.1-pro", &history).unwrap();
        assert!(body.len() <= LIMIT);
        let value: Value = serde_json::from_str(&body).unwrap();
        let messages = value["messages"].as_array().unwrap();
        assert_eq!(messages.first().unwrap()["role"], "system");
        assert_eq!(messages.last().unwrap()["content"], "当前消息");
        assert_eq!((messages.len() - 2) % 2, 0);
        assert!(messages.len() <= MAX_MESSAGES);
    }

    #[test]
    fn hosted_chat_sends_image_only_turns_and_keeps_images_in_recent_history() {
        let image = owo_agent_core::MessageImage {
            url: format!("data:image/png;base64,{}", "AAAA".repeat(LIMIT)),
        };
        let prompt = ChatMessage::user_with_images(String::new(), vec![image.clone()]);
        let photo = request_body("kimi-k3.1-pro", std::slice::from_ref(&prompt)).unwrap();
        assert!(photo.len() > LIMIT);
        let wire: Value = serde_json::from_str(&photo).unwrap();
        assert_eq!(
            wire["messages"][0]["content"][0]["image_url"]["url"],
            image.url.as_str()
        );

        let history = [
            prompt,
            ChatMessage::assistant_text("Seen".into()),
            ChatMessage::user("Describe it".into()),
        ];
        let wire: Value =
            serde_json::from_str(&request_body("kimi-k3.1-pro", &history).unwrap()).unwrap();
        assert_eq!(
            wire["messages"][0]["content"][0]["image_url"]["url"],
            image.url.as_str()
        );
        assert_eq!(wire["messages"][2]["content"], "Describe it");
    }

    #[test]
    fn hosted_output_budget_depends_on_model() {
        let history = vec![ChatMessage::user("Hello".into())];
        for (model, limit) in [
            ("deepseek-v4.1-flash-economy", 4096),
            ("deepseek-v4.1-flash", 8192),
            ("kimi-k3.1-pro", 8192),
        ] {
            let value: Value =
                serde_json::from_str(&request_body(model, &history).unwrap()).unwrap();
            assert_eq!(value["max_completion_tokens"], limit);
        }
    }

    #[test]
    fn oversized_latest_message_is_rejected_without_truncating() {
        let history = vec![ChatMessage::user("你".repeat(1500))];
        assert_eq!(
            request_body("kimi-k3.1-pro", &history).unwrap_err(),
            "hosted_request_too_large"
        );
    }
}
