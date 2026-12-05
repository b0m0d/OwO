use crate::tools::ToolSpec;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

/// Sentinel keys stored inside a recovered malformed `ToolCall.arguments` object when
/// `OWO_AGENT_RECOVER_INVALID_TOOL_ARGS=1` is enabled. Using a valid JSON object keeps the
/// wire protocol, OpenAPI schema, and `ToolCall` struct layout completely unchanged.
pub(crate) const MALFORMED_TOOL_ARGS_ERROR_KEY: &str = "__owo_malformed_tool_args_error__";
pub(crate) const MALFORMED_TOOL_ARGS_RAW_PREVIEW_KEY: &str =
    "__owo_malformed_tool_args_raw_preview__";
const MALFORMED_TOOL_ARGS_PREVIEW_CHARS: usize = 200;

/// Opt-in switch: when `OWO_AGENT_RECOVER_INVALID_TOOL_ARGS=1`, invalid tool-call JSON
/// arguments are turned into a recoverable tool-level error instead of aborting the turn.
pub(crate) fn recover_invalid_tool_args_enabled() -> bool {
    std::env::var("OWO_AGENT_RECOVER_INVALID_TOOL_ARGS")
        .ok()
        .is_some_and(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
}

pub(crate) fn malformed_tool_call(
    id: String,
    name: String,
    parse_error: String,
    raw_arguments: &str,
) -> ToolCall {
    let preview: String = raw_arguments
        .chars()
        .take(MALFORMED_TOOL_ARGS_PREVIEW_CHARS)
        .collect();
    ToolCall {
        id,
        name,
        arguments: serde_json::json!({
            MALFORMED_TOOL_ARGS_ERROR_KEY: parse_error,
            MALFORMED_TOOL_ARGS_RAW_PREVIEW_KEY: preview,
        }),
    }
}

pub(crate) fn extract_malformed_tool_args_error(call: &ToolCall) -> Option<&str> {
    call.arguments
        .as_object()
        .and_then(|map| map.get(MALFORMED_TOOL_ARGS_ERROR_KEY))
        .and_then(Value::as_str)
}

/// 图片输入单元（多模态，取优合并自远端 engine）：URL（http/https）或 base64 data URL。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessageImage {
    pub url: String,
}

impl MessageImage {
    pub fn from_url(url: impl Into<String>) -> Self {
        Self { url: url.into() }
    }
}

/// Provider protocol continuation, kept separate from visible assistant content.
/// Bound to the requested model; never replayed to a different model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReasoningReplay {
    pub model: String,
    pub content: String,
}
impl ReasoningReplay {
    pub(crate) fn for_model(model: &str, content: String) -> Option<Self> {
        // 线路前缀（`cn:` 之类）不是模型名的一部分：先剥掉再判族。否则
        // `cn:deepseek-v4.1-flash` 会被当成「非 DeepSeek」，思考既不落库也不回放，
        // 刷新后思考过程整段消失、多轮工具调用还会丢掉协议续接所需的上下文。
        is_deepseek_family(model).then(|| Self {
            model: model.to_string(),
            content,
        })
    }
}

/// 模型是否属于 DeepSeek 推理族。模型名可能带线路前缀（`cn:deepseek-v4.1-flash`），
/// 判定前取最后一段再比较大小写无关的前缀。
pub(crate) fn is_deepseek_family(model: &str) -> bool {
    let trimmed = model.trim();
    let bare = trimmed.rsplit(':').next().unwrap_or(trimmed);
    bare.to_ascii_lowercase().starts_with("deepseek")
}

/// Stable provider usage linked to the final reply in local history.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssistantTurnUsage {
    pub duration_ms: u64,
    pub model_calls: Vec<owo_agent_protocol::ModelRequestMetricV1>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// 图片输入（多模态）：content 保持纯文本，provider 层在 images 非空且角色为
    /// user 时把 wire 内容转成 parts 数组（OpenAI: image_url）。
    /// 附加可选字段：老会话记录缺省视为空，向前兼容。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<MessageImage>,
    /// Original user input and host-validated refs; never serialized into provider wire content.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<owo_agent_protocol::StoredUserInput>,
    /// Required by DeepSeek thinking/tool continuation. Older sessions default to None.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_replay: Option<ReasoningReplay>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_turn_usage: Option<AssistantTurnUsage>,
}

impl ChatMessage {
    pub fn with_reasoning_replay(mut self, replay: Option<ReasoningReplay>) -> Self {
        self.reasoning_replay = replay;
        self
    }

    pub fn system(content: String) -> Self {
        Self {
            role: "system".into(),
            content: Some(content),
            tool_calls: None,
            tool_call_id: None,
            images: Vec::new(),
            input: None,
            reasoning_replay: None,
            assistant_turn_usage: None,
        }
    }

    pub fn user(content: String) -> Self {
        Self {
            role: "user".into(),
            content: Some(content),
            tool_calls: None,
            tool_call_id: None,
            images: Vec::new(),
            input: None,
            reasoning_replay: None,
            assistant_turn_usage: None,
        }
    }
    /// 带图片的用户消息（多模态：截图/贴图进主对话上下文）。
    pub fn openai_content(&self) -> serde_json::Value {
        use serde_json::{json, Value};

        if self.images.is_empty() {
            return json!(self.content);
        }
        let mut parts = Vec::with_capacity(self.images.len() + 1);
        if let Some(text) = self.content.as_deref().filter(|text| !text.is_empty()) {
            parts.push(json!({ "type": "text", "text": text }));
        }
        parts.extend(
            self.images
                .iter()
                .map(|image| json!({ "type": "image_url", "image_url": { "url": image.url } })),
        );
        Value::Array(parts)
    }

    pub fn user_with_images(content: String, images: Vec<MessageImage>) -> Self {
        Self {
            role: "user".into(),
            content: Some(content),
            tool_calls: None,
            tool_call_id: None,
            images,
            input: None,
            reasoning_replay: None,
            assistant_turn_usage: None,
        }
    }

    pub fn assistant_text(content: String) -> Self {
        Self {
            role: "assistant".into(),
            content: Some(content),
            tool_calls: None,
            tool_call_id: None,
            images: Vec::new(),
            input: None,
            reasoning_replay: None,
            assistant_turn_usage: None,
        }
    }

    pub fn assistant_tool_calls(tool_calls: Vec<ToolCall>) -> Self {
        Self {
            role: "assistant".into(),
            content: None,
            tool_calls: Some(tool_calls),
            tool_call_id: None,
            images: Vec::new(),
            input: None,
            reasoning_replay: None,
            assistant_turn_usage: None,
        }
    }

    pub fn tool(tool_call_id: String, content: String) -> Self {
        Self {
            role: "tool".into(),
            content: Some(content),
            tool_calls: None,
            tool_call_id: Some(tool_call_id),
            images: Vec::new(),
            input: None,
            reasoning_replay: None,
            assistant_turn_usage: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenUsage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
}

impl TokenUsage {
    pub fn add(&mut self, other: &TokenUsage) {
        self.prompt_tokens = self.prompt_tokens.saturating_add(other.prompt_tokens);
        self.completion_tokens = self
            .completion_tokens
            .saturating_add(other.completion_tokens);
        self.total_tokens = self.total_tokens.saturating_add(other.total_tokens);
    }

    /// 回合增量 = 当前快照 − 回合前快照（saturating）。
    pub fn saturating_sub(&self, other: &TokenUsage) -> TokenUsage {
        TokenUsage {
            prompt_tokens: self.prompt_tokens.saturating_sub(other.prompt_tokens),
            completion_tokens: self
                .completion_tokens
                .saturating_sub(other.completion_tokens),
            total_tokens: self.total_tokens.saturating_sub(other.total_tokens),
        }
    }

    /// 成本估算（美元）：价格按每百万 token 计，默认 0（未知价格不估算）。
    pub fn cost_estimate_usd(&self, input_per_mtok: f64, output_per_mtok: f64) -> f64 {
        self.prompt_tokens as f64 / 1_000_000.0 * input_per_mtok
            + self.completion_tokens as f64 / 1_000_000.0 * output_per_mtok
    }
}

/// 网关 token 用量预算超限错误前缀（与 [`budget_violation`] 共用单一事实源）。
pub const USAGE_TOKEN_BUDGET_EXCEEDED_PREFIX: &str = "模型用量预算已超限";

/// 网关成本预算超限错误前缀（与 [`budget_violation`] 共用单一事实源）。
pub const USAGE_COST_BUDGET_EXCEEDED_PREFIX: &str = "模型成本预算已超限";

/// 判断错误文案是否源自网关用量/成本预算超限（兼容外层 `ResilientProvider` 包装前缀）。
pub fn is_usage_budget_error(error: &str) -> bool {
    error.contains(USAGE_TOKEN_BUDGET_EXCEEDED_PREFIX)
        || error.contains(USAGE_COST_BUDGET_EXCEEDED_PREFIX)
}

/// 用量预算熔断：返回超限原因；未配置预算时返回 None。
///
/// 累计 token 上限（`OWO_USAGE_TOKEN_BUDGET`）与累计成本上限（美元，
/// `OWO_USAGE_COST_BUDGET_USD`，需配合单价环境变量）任一超限即熔断。
pub fn budget_violation(
    usage: &TokenUsage,
    total_tokens_cap: Option<u64>,
    cost_cap_usd: Option<f64>,
    input_price_per_mtok: f64,
    output_price_per_mtok: f64,
) -> Option<String> {
    if let Some(cap) = total_tokens_cap {
        if usage.total_tokens >= cap {
            return Some(format!(
                "{USAGE_TOKEN_BUDGET_EXCEEDED_PREFIX}：累计 {} tokens ≥ 上限 {}",
                usage.total_tokens, cap
            ));
        }
    }
    if let Some(cap) = cost_cap_usd {
        let cost = usage.cost_estimate_usd(input_price_per_mtok, output_price_per_mtok);
        if cost >= cap {
            return Some(format!(
                "{USAGE_COST_BUDGET_EXCEEDED_PREFIX}：累计 ${cost:.6} ≥ 上限 ${cap:.6}"
            ));
        }
    }
    None
}

/// 从模型响应 usage 字段提取 token 用量（兼容 OpenAI/DeepSeek 与 Ollama 字段）。
pub fn parse_usage_value(usage: &Value) -> TokenUsage {
    if !usage.is_object() {
        return TokenUsage::default();
    }
    let prompt = usage
        .get("prompt_tokens")
        .and_then(Value::as_u64)
        .or_else(|| usage.get("prompt_eval_count").and_then(Value::as_u64))
        .unwrap_or(0);
    let completion = usage
        .get("completion_tokens")
        .and_then(Value::as_u64)
        .or_else(|| usage.get("eval_count").and_then(Value::as_u64))
        .unwrap_or(0);
    let total = usage
        .get("total_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(prompt.saturating_add(completion));
    TokenUsage {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: total,
    }
}

/// Extract provider-reported cached prompt tokens without altering the wire schema.
/// Supports OpenAI (`prompt_tokens_details.cached_tokens`), DeepSeek (`prompt_cache_hit_tokens`),
/// and Anthropic (`cache_read_input_tokens`).
pub fn extract_cached_prompt_tokens(usage: &Value) -> Option<u64> {
    if !usage.is_object() {
        return None;
    }
    usage
        .pointer("/prompt_tokens_details/cached_tokens")
        .and_then(Value::as_u64)
        .or_else(|| usage.get("prompt_cache_hit_tokens").and_then(Value::as_u64))
        .or_else(|| usage.get("cache_read_input_tokens").and_then(Value::as_u64))
}

/// Pure additive tracing log for cached prompt tokens (does not change wire/SSE schema).
pub(crate) fn log_cached_prompt_tokens_if_present(usage: &Value, parsed: &TokenUsage) {
    if let Some(cached_prompt_tokens) = extract_cached_prompt_tokens(usage) {
        tracing::info!(
            target: "owo_gateway",
            cached_prompt_tokens,
            prompt_tokens = parsed.prompt_tokens,
            completion_tokens = parsed.completion_tokens,
            total_tokens = parsed.total_tokens,
            "model_usage_cache"
        );
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ModelOutput {
    Text(String),
    ToolCalls(Vec<ToolCall>),
}

/// 流式增量块：正文（对用户可见的回答）或思考（深度思考过程，不混入可见正文；协议续接单独保存）。
#[derive(Debug, Clone, PartialEq)]
pub enum StreamChunk {
    Content(String),
    Reasoning(String),
}

/// One length-salvage recovery or bounded continuation recorded during a provider call;
/// contains no prompt or response content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LengthSalvageRecord {
    pub kind: owo_agent_protocol::LengthSalvageKind,
    pub continuation: usize,
    pub max_continuations: usize,
    pub message: String,
}

/// Metadata returned for one provider request; contains no prompt or response content.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelCallMetadata {
    pub request_id: Option<String>,
    pub model: Option<String>,
    pub usage: Option<TokenUsage>,
    /// Wall time spent in the provider call, recorded by instrumentation wrappers.
    pub latency_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub length_salvage: Vec<LengthSalvageRecord>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ObservedModelOutput {
    pub output: ModelOutput,
    pub metadata: ModelCallMetadata,
    pub reasoning_replay: Option<ReasoningReplay>,
}

#[async_trait]
pub trait ModelProvider: Send + Sync {
    fn supports_tools(&self) -> bool {
        true
    }

    /// Whether the provider can spend extra requests for turn housekeeping.
    fn supports_auxiliary_requests(&self) -> bool {
        true
    }

    /// Read-only declaration check, never a network probe or a grant of tool permission.
    /// Unknown adapters must explicitly opt in to image admission.
    fn validate_image_input(&self, _model: Option<&str>, has_images: bool) -> Result<(), String> {
        if has_images {
            Err("input/image_capability_unknown: 此适配器未声明图片输入能力".into())
        } else {
            Ok(())
        }
    }

    /// Dedicated bounded text request. Providers must opt in; never fall back to an Agent turn.
    async fn complete_expression(&self, _messages: &[ChatMessage]) -> Result<String, String> {
        Err("provider/expression_unsupported".into())
    }

    async fn complete(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
    ) -> Result<ModelOutput, String>;

    /// 流式补全：文本增量经 `on_delta` 回调；返回最终输出。
    /// 默认实现退化为非流式。
    async fn complete_stream(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
        on_delta: &mut (dyn FnMut(String) + Send),
    ) -> Result<ModelOutput, String> {
        let output = self.complete(messages, tools).await?;
        if let ModelOutput::Text(text) = &output {
            on_delta(text.clone());
        }
        Ok(output)
    }

    /// 按请求覆盖模型（M4.2 会话级/档位路由）：`Some(model)` 时请求体使用该模型，
    /// `None`/空串/`"default"` 哨兵回退 Provider 自身解析链。默认实现忽略覆盖并
    /// 退化为 [`complete`](Self::complete)（测试桩/非 OpenAI Provider 零改动兼容）。
    async fn complete_with_model(
        &self,
        model: Option<&str>,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
    ) -> Result<ModelOutput, String> {
        let _ = model;
        self.complete(messages, tools).await
    }

    /// One non-streaming request with attributable metadata. Providers without native
    /// request accounting keep compatibility and report unknown metadata.
    async fn complete_with_model_observed(
        &self,
        model: Option<&str>,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
    ) -> Result<ObservedModelOutput, String> {
        let output = self.complete_with_model(model, messages, tools).await?;
        Ok(ObservedModelOutput {
            reasoning_replay: None,
            output,
            metadata: ModelCallMetadata::default(),
        })
    }

    /// 流式版按请求覆盖（语义同 [`complete_with_model`](Self::complete_with_model)）。
    /// 带思考通道的流式补全：正文与思考增量统一经 `on_chunk` 回调（类型区分）。
    /// 默认实现委托 `complete_stream`（不支持的 provider 自动兼容，思考块缺失）。
    async fn complete_stream_with_reasoning(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
        on_chunk: &mut (dyn FnMut(StreamChunk) + Send),
    ) -> Result<ModelOutput, String> {
        let mut forward = |text: String| on_chunk(StreamChunk::Content(text));
        self.complete_stream(messages, tools, &mut forward).await
    }

    /// 带模型覆盖的思考通道流式补全（会话 `/model` 与思考展示并存）。
    /// 默认实现忽略思考通道，委托 `complete_stream_with_model`。
    async fn complete_stream_with_reasoning_and_model(
        &self,
        model: Option<&str>,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
        on_chunk: &mut (dyn FnMut(StreamChunk) + Send),
    ) -> Result<ModelOutput, String> {
        let mut forward = |text: String| on_chunk(StreamChunk::Content(text));
        self.complete_stream_with_model(model, messages, tools, &mut forward)
            .await
    }

    async fn complete_stream_with_model(
        &self,
        model: Option<&str>,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
        on_delta: &mut (dyn FnMut(String) + Send),
    ) -> Result<ModelOutput, String> {
        let _ = model;
        self.complete_stream(messages, tools, on_delta).await
    }

    /// 带单次请求元数据的流式模型调用。兼容 Provider 默认委托原接口并返回未知元数据；
    /// 原生支持的 Provider 应返回本次响应的 request id、请求模型和 usage。
    async fn complete_stream_with_reasoning_and_model_observed(
        &self,
        model: Option<&str>,
        messages: &[ChatMessage],
        tools: &[ToolSpec],
        on_chunk: &mut (dyn FnMut(StreamChunk) + Send),
    ) -> Result<ObservedModelOutput, String> {
        let output = self
            .complete_stream_with_reasoning_and_model(model, messages, tools, on_chunk)
            .await?;
        Ok(ObservedModelOutput {
            reasoning_replay: None,
            output,
            metadata: ModelCallMetadata::default(),
        })
    }

    /// 累计 token 用量快照（供回合增量统计；未实现的 Provider 返回零）。
    fn usage_snapshot(&self) -> TokenUsage {
        TokenUsage::default()
    }
}
