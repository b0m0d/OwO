use crate::tools::ToolApprovalGrant;
pub(super) const MAX_TOOL_RESULT_CHARS: usize = 50_000;
pub(super) const DEFAULT_AGING_BATCH_STRIDE: usize = 8;
pub(crate) const DEFAULT_BOUNDED_TOOL_CALL_CAP: usize = 64;
/// Default Tier 1 recent tool-result turns kept verbatim when `OWO_AGENT_CONTEXT_TRIM=on`.
pub const DEFAULT_TRIM_KEEP_RECENT: usize = 4;
/// Default Tier 2 age threshold (tool-result turns) after which old results collapse to a one-line stub.
pub const DEFAULT_TRIM_STUB_AFTER: usize = 10;
/// Default Tier 1 max inline chars for head+tail trimmed tool results.
pub const DEFAULT_TRIM_MAX_CHARS: usize = 3_000;
/// Default auto-compaction trigger ratio as a fraction of `token_budget` / `OWO_MODEL_CONTEXT_WINDOW`
/// (`OWO_AGENT_AUTO_COMPACT_PCT`, default `0.85`; set `off`/`0`/`false` to disable).
pub const DEFAULT_AUTO_COMPACT_PCT: f64 = 0.85;
/// Default repeat-guard nudge threshold (`OWO_AGENT_REPEAT_GUARD_NUDGE`, default `4`).
pub const DEFAULT_REPEAT_GUARD_NUDGE: usize = 4;
/// Default repeat-guard hard-stop threshold (`OWO_AGENT_REPEAT_GUARD_STOP`, default `6`).
pub const DEFAULT_REPEAT_GUARD_STOP: usize = 6;
/// Default repeat-guard sliding window size (`OWO_AGENT_REPEAT_GUARD_WINDOW`, default `8`).
pub const DEFAULT_REPEAT_GUARD_WINDOW: usize = 8;
/// Default max length-salvage continuation attempts (`OWO_AGENT_LENGTH_SALVAGE_MAX_CONTINUATIONS`, default `2`).
pub const DEFAULT_LENGTH_SALVAGE_MAX_CONTINUATIONS: usize = 2;
/// Default max generic completion-gate firings per turn (`OWO_AGENT_COMPLETION_GATE_MAX_FIRES`, default `1`).
pub const DEFAULT_COMPLETION_GATE_MAX_FIRES: usize = 1;
/// Default max green-wrapup firings per turn (`OWO_AGENT_GREEN_WRAPUP_MAX_FIRES`, default `1`).
pub const DEFAULT_GREEN_WRAPUP_MAX_FIRES: usize = 1;
/// Default Stage 1 / Stage 2 budget wrap-up thresholds as fractions of `OWO_USAGE_TOKEN_BUDGET`
/// (`0.60` / `0.80`; override via `OWO_AGENT_BUDGET_WRAPUP_RATIOS`, e.g. `"0.75,0.9"` for code-task harnesses).
pub const DEFAULT_BUDGET_WRAPUP_RATIOS: (f64, f64) = (0.60, 0.80);
/// Stable marker included in budget-exhausted fallback replies when budget wrap-up is enabled
/// (default ON; disable via `OWO_AGENT_BUDGET_WRAPUP=off|0|false`).
pub const BUDGET_EXHAUSTED_MARKER: &str = "[budget-exhausted]";

/// Staged budget wrap-up threshold crossed in the current turn (enabled by default when
/// `OWO_USAGE_TOKEN_BUDGET` is set; disable via `OWO_AGENT_BUDGET_WRAPUP=off|0|false`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum BudgetWrapupStage {
    Stage1 = 1,
    Stage2 = 2,
}

impl BudgetWrapupStage {
    pub fn as_u8(self) -> u8 {
        self as u8
    }
}

/// Parse `OWO_AGENT_AUTO_COMPACT_PCT`:
/// - `off` / `false` / `no` / `0` -> `Some(None)` (disable percentage trigger, use exact legacy `> token_budget`);
/// - finite float in `(0.0, 1.0]` -> `Some(Some(pct))`;
/// - invalid/empty -> `None` (ignore and preserve default/previous value).
pub fn parse_auto_compact_pct(raw: &str) -> Option<Option<f64>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "off" | "false" | "no" | "0" => return Some(None),
        _ => {}
    }
    let parsed = trimmed.parse::<f64>().ok()?;
    if parsed.is_finite() && parsed > 0.0 && parsed <= 1.0 {
        Some(Some(parsed))
    } else {
        None
    }
}

/// Validate two strictly increasing threshold ratios in `(0.0, 1.0)`.
fn valid_budget_wrapup_ratios(r1: f64, r2: f64) -> bool {
    r1.is_finite() && r2.is_finite() && r1 > 0.0 && r2 < 1.0 && r1 < r2
}

/// Parse `OWO_AGENT_BUDGET_WRAPUP_RATIOS` (default `0.60,0.80`; e.g. `"0.75,0.9"` for
/// code-task harnesses): requires exactly two strictly increasing finite numbers in `(0.0, 1.0)`.
pub fn parse_budget_wrapup_ratios(raw: &str) -> Option<(f64, f64)> {
    let mut parts = raw.split(',');
    let first = parts.next()?.trim().parse::<f64>().ok()?;
    let second = parts.next()?.trim().parse::<f64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    valid_budget_wrapup_ratios(first, second).then_some((first, second))
}

/// Return `ratios` if valid, otherwise fall back to [`DEFAULT_BUDGET_WRAPUP_RATIOS`].
pub fn effective_budget_wrapup_ratios(ratios: (f64, f64)) -> (f64, f64) {
    if valid_budget_wrapup_ratios(ratios.0, ratios.1) {
        ratios
    } else {
        DEFAULT_BUDGET_WRAPUP_RATIOS
    }
}

/// Parse `OWO_USAGE_TOKEN_BUDGET` as a strictly positive token cap.
pub(crate) fn parse_usage_token_budget_cap(raw: &str) -> Option<u64> {
    raw.trim().parse::<u64>().ok().filter(|&cap| cap > 0)
}

/// Read `OWO_USAGE_TOKEN_BUDGET` from the process environment (`None` if unset, invalid, or `0`).
pub(crate) fn usage_token_budget_cap_from_env() -> Option<u64> {
    std::env::var("OWO_USAGE_TOKEN_BUDGET")
        .ok()
        .and_then(|raw| parse_usage_token_budget_cap(&raw))
}

/// Compute the highest budget wrap-up threshold crossed by `used_tokens` against `cap_tokens`.
/// Returns `None` if no positive cap is set or usage is below Stage 1.
pub fn budget_wrapup_stage(
    used_tokens: u64,
    cap_tokens: Option<u64>,
    ratios: (f64, f64),
) -> Option<BudgetWrapupStage> {
    let cap = cap_tokens.filter(|&c| c > 0)?;
    let (r1, r2) = effective_budget_wrapup_ratios(ratios);
    let fraction = (used_tokens as f64) / (cap as f64);
    if fraction >= r2 {
        Some(BudgetWrapupStage::Stage2)
    } else if fraction >= r1 {
        Some(BudgetWrapupStage::Stage1)
    } else {
        None
    }
}

/// Determine the next stage to announce in this turn, ensuring each stage is sent at most once
/// and skipping Stage 1 if both thresholds were crossed at once.
pub fn next_budget_wrapup_stage(
    used_tokens: u64,
    cap_tokens: Option<u64>,
    ratios: (f64, f64),
    announced: Option<BudgetWrapupStage>,
) -> Option<BudgetWrapupStage> {
    let stage = budget_wrapup_stage(used_tokens, cap_tokens, ratios)?;
    match announced {
        Some(prev) if prev >= stage => None,
        _ => Some(stage),
    }
}

const BUDGET_WRAPUP_DELIVERABLE_SAFETY_GUIDANCE: &str =
    "切勿直接原地覆盖已有的交付文件；如需修改或重新生成，请先写入临时文件并校验其可正常打开且内容完整，\
     再替换原交付文件；如果交付文件已存在且可用，请不要重新生成，直接给出最终答复。";

fn budget_wrapup_pct(used_tokens: u64, cap_tokens: u64) -> u64 {
    if cap_tokens > 0 {
        ((used_tokens as f64 / cap_tokens as f64) * 100.0).round() as u64
    } else {
        0
    }
}

/// Build the countable progress event message emitted when a budget wrap-up reminder is injected.
pub fn format_budget_wrapup_nudge_progress(
    stage: BudgetWrapupStage,
    ratios: (f64, f64),
    used_tokens: u64,
    cap_tokens: u64,
) -> String {
    let (r1, r2) = effective_budget_wrapup_ratios(ratios);
    let ratio = match stage {
        BudgetWrapupStage::Stage1 => r1,
        BudgetWrapupStage::Stage2 => r2,
    };
    let pct = budget_wrapup_pct(used_tokens, cap_tokens);
    format!(
        "budget_wrapup_nudge stage={} ratio={ratio:.2} used_tokens={used_tokens} cap_tokens={cap_tokens} pct={pct}",
        stage.as_u8()
    )
}

/// Build the countable progress event message emitted when budget exhaustion triggers fallback.
pub fn format_budget_wrapup_exhausted_progress(
    used_tokens: u64,
    cap_tokens: Option<u64>,
) -> String {
    let cap = cap_tokens.unwrap_or(0);
    format!("budget_wrapup_exhausted used_tokens={used_tokens} cap_tokens={cap}")
}

/// Build the user-role reminder text injected before a model request when a budget threshold is crossed.
pub fn format_budget_wrapup_reminder(
    stage: BudgetWrapupStage,
    used_tokens: u64,
    cap_tokens: u64,
) -> String {
    let pct = budget_wrapup_pct(used_tokens, cap_tokens);
    match stage {
        BudgetWrapupStage::Stage1 => format!(
            "（系统预算提示 / Budget Wrap-up Stage 1）当前已使用约 {pct}% 的 token 预算（{used_tokens}/{cap_tokens} tokens）。\
             请停止继续探索、检索或重复读取文件；优先确保所有必需的交付文件已完整写入磁盘，\
             随后直接给出最终答复。{BUDGET_WRAPUP_DELIVERABLE_SAFETY_GUIDANCE}"
        ),
        BudgetWrapupStage::Stage2 => format!(
            "（系统预算最后提醒 / Budget Wrap-up Stage 2）token 预算即将耗尽，当前已使用约 {pct}%（{used_tokens}/{cap_tokens} tokens）。\
             请立即结束任务：从现在起严禁发起任何新的探索或调查类工具调用（不得再新读文件、检索、下载或做实验），不要开始任何新工作；\
             最多只执行保存或核验已完成交付物（或补齐最小剩余写入）所需的最少一步；\
             下一条回复请直接给出最终答复（说明已完成内容、交付物路径以及尚未验证或未完成的部分）。{BUDGET_WRAPUP_DELIVERABLE_SAFETY_GUIDANCE}"
        ),
    }
}

/// Opt-in tool visibility profile (`OWO_AGENT_TOOL_PROFILE=full|coding|minimal`).
/// Default is `Full` (exact legacy tool surface).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ToolProfile {
    #[default]
    Full,
    Coding,
    Minimal,
}

impl ToolProfile {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "full" => Some(Self::Full),
            "coding" => Some(Self::Coding),
            "minimal" => Some(Self::Minimal),
            _ => None,
        }
    }
}

/// Opt-in single-turn verification gating mode (`OWO_AGENT_VERIFICATION_MODE=strict|advisory|off`).
/// Default is `Strict` (exact legacy pre-write plan gate & completion validation).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VerificationMode {
    #[default]
    Strict,
    Advisory,
    Off,
}

impl VerificationMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "strict" => Some(Self::Strict),
            "advisory" => Some(Self::Advisory),
            "off" => Some(Self::Off),
            _ => None,
        }
    }
}

/// Opt-in observation aging policy (`OWO_AGENT_AGING_POLICY=sliding|batched|on_pressure`).
/// Default is `Sliding` (exact legacy per-turn sliding window).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AgingPolicy {
    #[default]
    Sliding,
    Batched,
    OnPressure,
}

impl AgingPolicy {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "sliding" => Some(Self::Sliding),
            "batched" => Some(Self::Batched),
            "on_pressure" => Some(Self::OnPressure),
            _ => None,
        }
    }
}

/// §9.1 阶段一产物：按原始 tool-call 顺序完成的权限判定（Ask 已归并为 Allow/Deny）。
pub(super) struct PreparedCall {
    /// Policy/Approver 归并后的类型化放行凭证；拒绝调用没有执行凭证。
    pub(super) approval: Option<ToolApprovalGrant>,
    /// 权限理由（拒绝消息文案）。
    pub(super) reason: String,
    /// 循环保护拦截原因（Some = 本调用被宿主拦截，不执行、不审批）。
    ///
    /// A host-side pre-execution rejection (loop guard, schema check, or hook).
    /// The model receives the reason as a tool result and may repair its call.
    pub(super) guard_error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AgentConfig {
    /// Maximum model/tool rounds in one user turn; 0 means continue until the model
    /// returns a final answer or the caller cancels. Worker runtimes set explicit caps.
    pub max_turns: usize,
    pub context_limit: usize,
    pub subagent_depth: usize,
    pub token_budget: usize,
    pub keep_recent: usize,
    pub compaction_enabled: bool,
    /// §9.1：单个并发组内只读工具的最大并发数（默认 4；下限 1）。
    pub tool_concurrency: usize,
    /// Optional hard cap on tool calls for one user turn; 0 means uncapped.
    ///
    /// Normal conversations may keep using tools until the model finishes.
    /// Worker/evaluation budgets remain explicit in their runtime profiles.
    pub max_tool_calls_per_turn: usize,
    /// Host-enforced upper bound for run_command in a task-specific validation plan.
    pub max_command_timeout_ms: Option<u64>,
    /// 循环保护：同一 `name + 规范化参数` 的连续无进展调用上限（默认 3）；
    /// 成功的非只读操作会重置其他调用的计数。
    /// 超过即拦截该调用并回灌"改变策略"提示，不再执行。
    pub max_repeated_tool_calls: usize,
    /// §9.2：turn 级统一截止时间；None = 不限时（保持既有行为，仅记账）。
    pub turn_deadline: Option<std::time::Duration>,
    /// Per-turn total token budget. `None` preserves the process-wide legacy environment setting.
    /// Hosted Work sets this on a cloned Agent so other model connections remain isolated.
    pub usage_token_budget: Option<u64>,
    /// Work uses strict handoff: a failed compaction is a visible recoverable stop,
    /// never a silent deletion of goals, edits or test evidence.
    pub strict_context_handoff: bool,
    /// 单次回复的最大输出 token（配置文件 `model.max_output_tokens`）。
    pub max_output_tokens: Option<usize>,
    /// 采样温度（配置文件 `model.temperature`）。
    pub temperature: Option<f64>,
    /// 单次模型请求超时秒数（配置文件 `model.timeout_secs`）。
    pub request_timeout_secs: Option<usize>,
    /// 无进展强制收敛阈值：连续多少次模型调用未产生成功的工作区文件写入后，
    /// 注入阶段一收敛提示；默认 0 = 关闭（不改变普通用户行为）。
    pub no_progress_turns: usize,
    /// 无进展强制收敛阶段二宽限：阶段一提示后再连续多少次无进展模型调用，
    /// 注入阶段二强提醒；默认 8，0 表示仅启用阶段一。
    pub no_progress_grace_turns: usize,
    /// Opt-in (`OWO_AGENT_RECOVER_INVALID_TOOL_ARGS=1`): feed malformed tool-call JSON
    /// errors back to the model as tool errors instead of aborting the turn.
    pub recover_invalid_tool_args: bool,
    /// Max invalid tool-call JSON recovery rounds per turn when recovery is enabled (default 2).
    pub max_invalid_tool_arg_recoveries: usize,
    /// Opt-in (`OWO_AGENT_AGE_COMMAND_OUTPUTS=1`): extend old-observation aging to
    /// `run_command` / `grep` / `list_dir` outputs.
    pub age_command_outputs: bool,
    /// Opt-in (`OWO_AGENT_HIDE_INTERACTIVE_TOOLS=1`): hide interactive-only tools
    /// (`ask_user`) from the visible tool list.
    pub hide_interactive_tools: bool,
    /// Opt-in (`OWO_AGENT_NO_PROGRESS_COUNT_FS_CHANGES=1`): count successful `run_command`
    /// filesystem modifications as progress and ignore rejected-only `verification_plan` calls.
    pub no_progress_count_fs_changes: bool,
    /// Opt-in (`OWO_AGENT_EMPTY_REPLY_KEEP_TOOLS=1`): on the first empty reply (when not
    /// the last turn), keep tools available instead of forbidding tools.
    pub empty_reply_keep_tools: bool,
    /// Opt-in (`OWO_AGENT_PROMPT_V2=1`): use structured static v2 system prompt.
    pub prompt_v2: bool,
    /// Opt-in (`OWO_AGENT_ENV_BOOTSTRAP=1`): append bounded <=2KB workspace/OS/git snapshot.
    pub env_bootstrap: bool,
    /// Opt-in (`OWO_AGENT_VERIFICATION_MODE=strict|advisory|off`): control pre-write
    /// `verification_plan` gating and end-of-turn validation retries (default `Strict`).
    pub verification_mode: VerificationMode,
    /// Opt-in (`OWO_AGENT_TOOL_PROFILE=full|coding|minimal`): prune unused tools from schema
    /// (default `Full`).
    pub tool_profile: ToolProfile,
    /// Opt-in (`OWO_AGENT_DISABLE_TOOLS=tool1,tool2`): hide & reject specific named tools.
    pub disable_tools: Vec<String>,
    /// Opt-in (`OWO_AGENT_AGING_POLICY=sliding|batched|on_pressure`): KV-cache-friendly
    /// observation aging schedule (default `Sliding`).
    pub aging_policy: AgingPolicy,
    /// Opt-in (`OWO_AGENT_AGING_BATCH_STRIDE`): batch stride for `AgingPolicy::Batched` (default 8).
    pub aging_batch_stride: usize,
    /// Opt-in (`OWO_AGENT_COMPACTION_V2=1`): accurate tool_calls+schema token counting,
    /// `keep_first=2`, structured handoff summary injected as user role.
    pub compaction_v2: bool,
    /// Opt-in (`OWO_AGENT_MAX_TOOL_RESULT_CHARS`): per-tool-result inline char cap before CAS spill
    /// (default `50_000`).
    pub max_tool_result_chars: usize,
    /// Opt-in (`OWO_AGENT_DEDUP_READS=1`): deduplicate identical unchanged `read_file` calls
    /// within a turn using file sha256 verification.
    pub dedup_reads: bool,
    /// Opt-in (`OWO_AGENT_NUDGE_SOFT=1`): soften no-progress Stage1/Stage2 reminder wording to
    /// encourage root-cause reproduction instead of forcing immediate blind writes.
    pub nudge_soft: bool,
    /// Opt-in (`OWO_AGENT_NO_PROGRESS_SKIP_BLOCKED=1`): do not increment `no_progress_model_calls`
    /// on turns where all tool calls were denied by host permissions (`approval == None &&
    /// guard_error == None`), rejected by command guard / sandbox at execution, or `run_command`
    /// exited with `127` (command not found). Schema errors, hook blocks, invalid args, unknown
    /// tools, and loop guard still count normally.
    pub no_progress_skip_blocked: bool,
    /// Opt-in (`OWO_AGENT_PROMPT_ROOTFIX=1`): append concise root-cause fix and contract
    /// preservation principles to `PROMPT_V2` (only effective when `prompt_v2 == true`).
    pub prompt_rootfix: bool,
    /// Opt-in (`OWO_AGENT_PROMPT_CONVERGE=on|off|1|0|true|false|yes|no`, default `false`):
    /// append a concise convergence clause to `PROMPT_V2` (locate & reproduce first, minimal
    /// local edits, no unrequested extra tests/changelogs/temp probe scripts, stop once relevant
    /// tests pass; only effective when `prompt_v2 == true`).
    pub prompt_converge: bool,
    /// Enabled by default (`OWO_AGENT_BUDGET_WRAPUP=on|off|1|0|true|false`, default `true`;
    /// unset/empty/unrecognised values keep it ON; set `off`/`0`/`false` to disable):
    /// inject staged wrap-up reminders as usage approaches `OWO_USAGE_TOKEN_BUDGET`
    /// and synthesize a visible fallback reply instead of failing on budget exhaustion.
    /// No-op when no token/cost budget cap is configured.
    pub budget_wrapup: bool,
    /// Stage 1 / Stage 2 thresholds (`OWO_AGENT_BUDGET_WRAPUP_RATIOS`, default `"0.60,0.80"`;
    /// code-task harnesses can override e.g. `"0.75,0.9"`): two strictly increasing fractions
    /// in `(0, 1)` for Stage 1 and Stage 2 budget wrap-up reminders.
    pub budget_wrapup_ratios: (f64, f64),
    /// Opt-in tiered trimming of old tool results integrated with `aging_policy`
    /// (`OWO_AGENT_CONTEXT_TRIM=on|off|1|0|true|false|yes|no`, default `false`).
    /// When OFF, observation aging is identical to the legacy sliding/batched/on_pressure path.
    pub context_trim: bool,
    /// Number of most recent tool-result turns kept verbatim under `OWO_AGENT_CONTEXT_TRIM=on`
    /// (`OWO_AGENT_TRIM_KEEP_RECENT`, positive integer, default `4`).
    pub trim_keep_recent: usize,
    /// Age threshold (in tool-result turns) after which old results collapse into a one-line stub
    /// under `OWO_AGENT_CONTEXT_TRIM=on` (`OWO_AGENT_TRIM_STUB_AFTER`, positive integer, default `10`).
    pub trim_stub_after: usize,
    /// Max inline character budget for Tier 1 head+tail trimmed tool results
    /// (`OWO_AGENT_TRIM_MAX_CHARS`, positive integer, default `3000`, clamped to `>= 256`).
    pub trim_max_chars: usize,
    /// Auto-compaction trigger ratio as a fraction of `token_budget` / `OWO_MODEL_CONTEXT_WINDOW`
    /// (`OWO_AGENT_AUTO_COMPACT_PCT=(0.0, 1.0]|off|0|false|no`, default `Some(0.85)`).
    /// When `None` (`off`), triggers only at legacy `> token_budget` without post-compaction fallback.
    pub auto_compact_pct: Option<f64>,
    /// Repeated identical tool-call guard (`OWO_AGENT_REPEAT_GUARD=on|off|1|0|true|false|yes|no`,
    /// default `true`): nudges on repeated identical `(tool, canonical args)` calls and forces a
    /// final answer with tools disabled at the hard stop limit.
    pub repeat_guard: bool,
    /// Repeat count threshold for injecting a Chinese nudge (`OWO_AGENT_REPEAT_GUARD_NUDGE`,
    /// positive integer, default `4`).
    pub repeat_guard_nudge: usize,
    /// Repeat count hard limit for stopping tool execution and forcing a final answer
    /// (`OWO_AGENT_REPEAT_GUARD_STOP`, positive integer, default `6`, effective `>= nudge + 1`).
    pub repeat_guard_stop: usize,
    /// Sliding window size of recent tool calls inspected by repeat guard
    /// (`OWO_AGENT_REPEAT_GUARD_WINDOW`, positive integer, default `8`, effective `>= stop`).
    pub repeat_guard_window: usize,
    /// Gateway truncated output (`finish_reason=length`) salvage switch mirrored from env
    /// (`OWO_AGENT_LENGTH_SALVAGE=on|off|1|0|true|false|yes|no`, default `true`).
    pub length_salvage: bool,
    /// Max bounded continuation attempts when `finish_reason=length` cuts off text or partial tool args
    /// (`OWO_AGENT_LENGTH_SALVAGE_MAX_CONTINUATIONS=0..=5`, default `2`).
    pub length_salvage_max_continuations: usize,
    /// Opt-in generic code self-test completion gate
    /// (`OWO_AGENT_COMPLETION_GATE=on|off|1|0|true|false|yes|no`, default `false`).
    /// When ON, requires at least one check/test/build command after the last code-file edit before ending.
    pub completion_gate: bool,
    /// Max completion-gate firings per turn (`OWO_AGENT_COMPLETION_GATE_MAX_FIRES=1..=3`, default `1`).
    pub completion_gate_max_fires: usize,
    /// Optional comma-separated extra check/test/build command patterns appended to the built-in generic list
    /// (`OWO_AGENT_COMPLETION_GATE_COMMANDS`, default empty).
    pub completion_gate_commands: Vec<String>,
    /// Opt-in atomic edit rollback + fresh line-numbered context on failed edits
    /// (`OWO_AGENT_EDIT_FRESH_CONTEXT=on|off|1|0|true|false|yes|no`, default `false`).
    pub edit_fresh_context: bool,
    /// Opt-in post-green-check wrap-up guard
    /// (`OWO_AGENT_GREEN_WRAPUP=on|off|1|0|true|false|yes|no`, default `false`).
    /// When ON, once a check/test command exits 0 after the last code-file edit, further tool
    /// calls are intercepted with a convergence reminder (and hard-stopped past max fires).
    pub green_wrapup: bool,
    /// Max green-wrapup reminder firings per turn before hard-stopping tools
    /// (`OWO_AGENT_GREEN_WRAPUP_MAX_FIRES=1..=3`, default `1`).
    pub green_wrapup_max_fires: usize,
    /// Opt-in guard blocking lookup/copying of official upstream PRs, commits, and patches
    /// (`OWO_AGENT_BLOCK_OFFICIAL_FIX=on|off|1|0|true|false|yes|no`, default `false`).
    /// Allows ordinary API/language/library documentation and local workspace operations.
    pub block_official_fix: bool,
}

impl AgentConfig {
    /// A per-turn cap takes precedence over the legacy process-wide environment setting.
    pub fn turn_usage_token_budget(&self) -> Option<u64> {
        self.usage_token_budget
            .or_else(usage_token_budget_cap_from_env)
    }

    /// 从环境变量覆盖上下文相关预算（**配置文件 → 环境变量 → 代码默认**）。
    ///
    /// 为什么做成环境变量而不是塞进代码：用户明确要求"模型服务地址、模型名称、
    /// 上下文等全都通过文件随时更改，不能写死"。桌面壳读 `config.json` 后把这些值
    /// 注入核心进程环境，核心在这里消费——单一实现、单一来源，改文件即生效。
    ///
    /// 非法值（0、非数字）**忽略并保留默认**，不 panic：用户手写配置文件打错字
    /// 不该让核心起不来，但也不能静默采纳一个会让压缩逻辑失效的 0。
    pub fn with_env_overrides(mut self) -> Self {
        if let Some(value) = env_usize("OWO_MODEL_CONTEXT_WINDOW") {
            self.token_budget = value;
        }
        if let Some(value) = env_usize("OWO_MODEL_MAX_OUTPUT_TOKENS") {
            self.max_output_tokens = Some(value);
        }
        if let Some(value) = env_usize("OWO_AGENT_KEEP_RECENT") {
            self.keep_recent = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_COMPACTION") {
            self.compaction_enabled = value;
        }
        if let Some(value) = env_f64("OWO_MODEL_TEMPERATURE") {
            self.temperature = Some(value);
        }
        if let Some(value) = env_usize("OWO_MODEL_TIMEOUT_SECS") {
            self.request_timeout_secs = Some(value);
        }
        if let Some(value) = env_usize_allow_zero("OWO_AGENT_MAX_MODEL_TURNS") {
            self.max_turns = value;
        }
        if let Some(value) = env_usize_allow_zero("OWO_AGENT_MAX_TOOL_CALLS") {
            self.max_tool_calls_per_turn = value;
        }
        if let Some(value) = env_usize("OWO_AGENT_MAX_REPEATED_TOOL_CALLS") {
            self.max_repeated_tool_calls = value;
        }
        if let Some(value) = env_usize_allow_zero("OWO_AGENT_NO_PROGRESS_TURNS") {
            self.no_progress_turns = value;
        }
        if let Some(value) = env_usize_allow_zero("OWO_AGENT_NO_PROGRESS_GRACE_TURNS") {
            self.no_progress_grace_turns = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_RECOVER_INVALID_TOOL_ARGS") {
            self.recover_invalid_tool_args = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_AGE_COMMAND_OUTPUTS") {
            self.age_command_outputs = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_HIDE_INTERACTIVE_TOOLS") {
            self.hide_interactive_tools = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_NO_PROGRESS_COUNT_FS_CHANGES") {
            self.no_progress_count_fs_changes = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_EMPTY_REPLY_KEEP_TOOLS") {
            self.empty_reply_keep_tools = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_PROMPT_V2") {
            self.prompt_v2 = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_ENV_BOOTSTRAP") {
            self.env_bootstrap = value;
        }
        if let Some(value) =
            env_value("OWO_AGENT_VERIFICATION_MODE").and_then(|raw| VerificationMode::parse(&raw))
        {
            self.verification_mode = value;
        }
        if let Some(value) =
            env_value("OWO_AGENT_TOOL_PROFILE").and_then(|raw| ToolProfile::parse(&raw))
        {
            self.tool_profile = value;
        }
        if let Some(value) = env_value("OWO_AGENT_DISABLE_TOOLS") {
            self.disable_tools = value
                .split(',')
                .map(|item| item.trim().to_string())
                .filter(|item| !item.is_empty())
                .collect();
        }
        if let Some(value) =
            env_value("OWO_AGENT_AGING_POLICY").and_then(|raw| AgingPolicy::parse(&raw))
        {
            self.aging_policy = value;
        }
        if let Some(value) = env_usize("OWO_AGENT_AGING_BATCH_STRIDE") {
            self.aging_batch_stride = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_COMPACTION_V2") {
            self.compaction_v2 = value;
        }
        if let Some(value) = env_usize("OWO_AGENT_MAX_TOOL_RESULT_CHARS") {
            self.max_tool_result_chars = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_DEDUP_READS") {
            self.dedup_reads = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_NUDGE_SOFT") {
            self.nudge_soft = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_NO_PROGRESS_SKIP_BLOCKED") {
            self.no_progress_skip_blocked = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_PROMPT_ROOTFIX") {
            self.prompt_rootfix = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_PROMPT_CONVERGE") {
            self.prompt_converge = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_BUDGET_WRAPUP") {
            self.budget_wrapup = value;
        }
        if let Some(ratios) = env_value("OWO_AGENT_BUDGET_WRAPUP_RATIOS")
            .and_then(|raw| parse_budget_wrapup_ratios(&raw))
        {
            self.budget_wrapup_ratios = ratios;
        }
        if let Some(value) = env_bool("OWO_AGENT_CONTEXT_TRIM") {
            self.context_trim = value;
        }
        if let Some(value) = env_usize("OWO_AGENT_TRIM_KEEP_RECENT") {
            self.trim_keep_recent = value;
        }
        if let Some(value) = env_usize("OWO_AGENT_TRIM_STUB_AFTER") {
            self.trim_stub_after = value;
        }
        if let Some(value) = env_usize("OWO_AGENT_TRIM_MAX_CHARS") {
            self.trim_max_chars = value.max(256);
        }
        if let Some(pct_opt) =
            env_value("OWO_AGENT_AUTO_COMPACT_PCT").and_then(|raw| parse_auto_compact_pct(&raw))
        {
            self.auto_compact_pct = pct_opt;
        }
        if let Some(value) = env_bool("OWO_AGENT_REPEAT_GUARD") {
            self.repeat_guard = value;
        }
        if let Some(value) = env_usize("OWO_AGENT_REPEAT_GUARD_NUDGE") {
            self.repeat_guard_nudge = value;
        }
        if let Some(value) = env_usize("OWO_AGENT_REPEAT_GUARD_STOP") {
            self.repeat_guard_stop = value;
        }
        if let Some(value) = env_usize("OWO_AGENT_REPEAT_GUARD_WINDOW") {
            self.repeat_guard_window = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_LENGTH_SALVAGE") {
            self.length_salvage = value;
        }
        if let Some(value) = env_usize_allow_zero("OWO_AGENT_LENGTH_SALVAGE_MAX_CONTINUATIONS") {
            self.length_salvage_max_continuations = value.min(5);
        }
        if let Some(value) = env_bool("OWO_AGENT_COMPLETION_GATE") {
            self.completion_gate = value;
        }
        if let Some(value) = env_usize("OWO_AGENT_COMPLETION_GATE_MAX_FIRES") {
            self.completion_gate_max_fires = value.clamp(1, 3);
        }
        if let Some(value) = env_value("OWO_AGENT_COMPLETION_GATE_COMMANDS") {
            self.completion_gate_commands = value
                .split(',')
                .map(|item| item.trim().to_string())
                .filter(|item| !item.is_empty())
                .collect();
        }
        if let Some(value) = env_bool("OWO_AGENT_EDIT_FRESH_CONTEXT") {
            self.edit_fresh_context = value;
        }
        if let Some(value) = env_bool("OWO_AGENT_GREEN_WRAPUP") {
            self.green_wrapup = value;
        }
        if let Some(value) = env_usize("OWO_AGENT_GREEN_WRAPUP_MAX_FIRES") {
            self.green_wrapup_max_fires = value.clamp(1, 3);
        }
        if let Some(value) = env_bool("OWO_AGENT_BLOCK_OFFICIAL_FIX") {
            self.block_official_fix = value;
        }
        self
    }
}

/// 读一个正整数环境变量；空串/非法/0 一律当作"未设置"。
fn env_usize(name: &str) -> Option<usize> {
    env_value(name).and_then(|value| parse_env_usize(&value).filter(|value| *value > 0))
}

fn env_usize_allow_zero(name: &str) -> Option<usize> {
    env_value(name).and_then(|value| parse_env_usize(&value))
}

fn env_value(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn parse_env_usize(value: &str) -> Option<usize> {
    value.trim().parse::<usize>().ok()
}

fn env_f64(name: &str) -> Option<f64> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite())
}

fn env_bool(name: &str) -> Option<bool> {
    std::env::var(name)
        .ok()
        .and_then(|value| match value.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" => Some(true),
            "0" | "false" | "no" | "off" => Some(false),
            _ => None,
        })
}

impl Default for AgentConfig {
    fn default() -> Self {
        Self {
            max_turns: 0,
            context_limit: 200,
            subagent_depth: 0,
            token_budget: 60_000,
            keep_recent: 20,
            compaction_enabled: true,
            tool_concurrency: 4,
            max_tool_calls_per_turn: 0,
            max_command_timeout_ms: None,
            max_repeated_tool_calls: 3,
            turn_deadline: None,
            usage_token_budget: None,
            strict_context_handoff: false,
            max_output_tokens: None,
            temperature: None,
            request_timeout_secs: None,
            no_progress_turns: 0,
            no_progress_grace_turns: 8,
            recover_invalid_tool_args: false,
            max_invalid_tool_arg_recoveries: 2,
            age_command_outputs: false,
            hide_interactive_tools: false,
            no_progress_count_fs_changes: false,
            empty_reply_keep_tools: false,
            prompt_v2: false,
            env_bootstrap: false,
            verification_mode: VerificationMode::Strict,
            tool_profile: ToolProfile::Full,
            disable_tools: Vec::new(),
            aging_policy: AgingPolicy::Sliding,
            aging_batch_stride: DEFAULT_AGING_BATCH_STRIDE,
            compaction_v2: false,
            max_tool_result_chars: MAX_TOOL_RESULT_CHARS,
            dedup_reads: false,
            nudge_soft: false,
            no_progress_skip_blocked: false,
            prompt_rootfix: false,
            prompt_converge: false,
            budget_wrapup: true,
            budget_wrapup_ratios: DEFAULT_BUDGET_WRAPUP_RATIOS,
            context_trim: false,
            trim_keep_recent: DEFAULT_TRIM_KEEP_RECENT,
            trim_stub_after: DEFAULT_TRIM_STUB_AFTER,
            trim_max_chars: DEFAULT_TRIM_MAX_CHARS,
            auto_compact_pct: Some(DEFAULT_AUTO_COMPACT_PCT),
            repeat_guard: true,
            repeat_guard_nudge: DEFAULT_REPEAT_GUARD_NUDGE,
            repeat_guard_stop: DEFAULT_REPEAT_GUARD_STOP,
            repeat_guard_window: DEFAULT_REPEAT_GUARD_WINDOW,
            length_salvage: true,
            length_salvage_max_continuations: DEFAULT_LENGTH_SALVAGE_MAX_CONTINUATIONS,
            completion_gate: false,
            completion_gate_max_fires: DEFAULT_COMPLETION_GATE_MAX_FIRES,
            completion_gate_commands: Vec::new(),
            edit_fresh_context: false,
            green_wrapup: false,
            green_wrapup_max_fires: DEFAULT_GREEN_WRAPUP_MAX_FIRES,
            block_official_fix: false,
        }
    }
}

#[cfg(test)]
pub(crate) static AGENT_ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(test)]
mod env_limit_tests {
    use super::{parse_env_usize, AgentConfig, AGENT_ENV_LOCK};

    struct EnvVarGuard {
        key: &'static str,
        previous: Option<String>,
    }

    impl EnvVarGuard {
        fn set(key: &'static str, value: Option<&str>) -> Self {
            let previous = std::env::var(key).ok();
            match value {
                Some(val) => std::env::set_var(key, val),
                None => std::env::remove_var(key),
            }
            Self { key, previous }
        }
    }

    impl Drop for EnvVarGuard {
        fn drop(&mut self) {
            match &self.previous {
                Some(val) => std::env::set_var(self.key, val),
                None => std::env::remove_var(self.key),
            }
        }
    }

    #[test]
    fn zero_is_a_valid_value_for_uncapped_turn_limits() {
        assert_eq!(parse_env_usize("0"), Some(0));
        assert_eq!(parse_env_usize(" 12 "), Some(12));
        assert_eq!(parse_env_usize(""), None);
        assert_eq!(parse_env_usize("-1"), None);
        assert_eq!(parse_env_usize("unlimited"), None);
    }

    #[test]
    fn no_progress_defaults_are_disabled_with_eight_turn_grace() {
        let config = AgentConfig::default();
        assert_eq!(config.no_progress_turns, 0);
        assert_eq!(config.no_progress_grace_turns, 8);
    }

    #[test]
    fn no_progress_env_overrides_accept_zero_and_positive_values() {
        let _guard = AGENT_ENV_LOCK.blocking_lock();

        {
            let _turns = EnvVarGuard::set("OWO_AGENT_NO_PROGRESS_TURNS", Some(" 12 "));
            let _grace = EnvVarGuard::set("OWO_AGENT_NO_PROGRESS_GRACE_TURNS", Some("5"));
            let config = AgentConfig::default().with_env_overrides();
            assert_eq!(config.no_progress_turns, 12);
            assert_eq!(config.no_progress_grace_turns, 5);
        }

        {
            let _turns = EnvVarGuard::set("OWO_AGENT_NO_PROGRESS_TURNS", Some("0"));
            let _grace = EnvVarGuard::set("OWO_AGENT_NO_PROGRESS_GRACE_TURNS", Some("0"));
            let base = AgentConfig {
                no_progress_turns: 10,
                no_progress_grace_turns: 6,
                ..Default::default()
            };
            let config = base.with_env_overrides();
            assert_eq!(config.no_progress_turns, 0, "0 必须被接受并显式关闭机制");
            assert_eq!(config.no_progress_grace_turns, 0, "0 必须被接受");
        }

        {
            let _turns = EnvVarGuard::set("OWO_AGENT_NO_PROGRESS_TURNS", Some("-2"));
            let _grace = EnvVarGuard::set("OWO_AGENT_NO_PROGRESS_GRACE_TURNS", Some("abc"));
            let base = AgentConfig {
                no_progress_turns: 7,
                no_progress_grace_turns: 9,
                ..Default::default()
            };
            let config = base.with_env_overrides();
            assert_eq!(config.no_progress_turns, 7, "非法值应忽略并保留原值");
            assert_eq!(config.no_progress_grace_turns, 9, "非法值应忽略并保留原值");
        }
    }

    /// 纯对话模式的工具白名单必须只有联网检索与提问：
    /// 一旦有人往里加本地文件/命令/桌面工具，这里会立刻失败。
    #[test]
    fn chat_mode_allowlist_excludes_local_capabilities() {
        use super::CHAT_MODE_TOOLS;
        assert!(CHAT_MODE_TOOLS.contains(&"web_search"));
        assert!(CHAT_MODE_TOOLS.contains(&"web_fetch"));
        for forbidden in [
            "write_file",
            "read_file",
            "list_dir",
            "run_command",
            "apply_patch",
            "generate_image",
            "computer_use",
        ] {
            assert!(
                !CHAT_MODE_TOOLS.contains(&forbidden),
                "纯对话模式不应开放 {forbidden}"
            );
        }
    }

    #[test]
    fn rootcause_opt_in_switches_default_off_and_respect_env_overrides() {
        let _guard = AGENT_ENV_LOCK.blocking_lock();

        let defaults = AgentConfig::default();
        assert!(!defaults.recover_invalid_tool_args);
        assert_eq!(defaults.max_invalid_tool_arg_recoveries, 2);
        assert!(!defaults.age_command_outputs);
        assert!(!defaults.hide_interactive_tools);
        assert!(!defaults.no_progress_count_fs_changes);
        assert!(!defaults.empty_reply_keep_tools);

        let _g1 = EnvVarGuard::set("OWO_AGENT_RECOVER_INVALID_TOOL_ARGS", Some("1"));
        let _g2 = EnvVarGuard::set("OWO_AGENT_AGE_COMMAND_OUTPUTS", Some("1"));
        let _g3 = EnvVarGuard::set("OWO_AGENT_HIDE_INTERACTIVE_TOOLS", Some("1"));
        let _g4 = EnvVarGuard::set("OWO_AGENT_NO_PROGRESS_COUNT_FS_CHANGES", Some("1"));
        let _g5 = EnvVarGuard::set("OWO_AGENT_EMPTY_REPLY_KEEP_TOOLS", Some("1"));
        let enabled = AgentConfig::default().with_env_overrides();
        assert!(enabled.recover_invalid_tool_args);
        assert!(enabled.age_command_outputs);
        assert!(enabled.hide_interactive_tools);
        assert!(enabled.no_progress_count_fs_changes);
        assert!(enabled.empty_reply_keep_tools);
    }

    #[test]
    fn gap_p2_switches_default_to_legacy_and_respect_env_overrides() {
        let _guard = AGENT_ENV_LOCK.blocking_lock();

        let defaults = AgentConfig::default();
        assert!(!defaults.prompt_v2);
        assert!(!defaults.env_bootstrap);
        assert_eq!(defaults.verification_mode, super::VerificationMode::Strict);
        assert_eq!(defaults.tool_profile, super::ToolProfile::Full);
        assert!(defaults.disable_tools.is_empty());
        assert_eq!(defaults.aging_policy, super::AgingPolicy::Sliding);
        assert_eq!(defaults.aging_batch_stride, 8);
        assert!(!defaults.compaction_v2);
        assert_eq!(defaults.max_tool_result_chars, 50_000);
        assert!(!defaults.dedup_reads);

        {
            let _g1 = EnvVarGuard::set("OWO_AGENT_PROMPT_V2", Some("1"));
            let _g2 = EnvVarGuard::set("OWO_AGENT_ENV_BOOTSTRAP", Some("1"));
            let _g3 = EnvVarGuard::set("OWO_AGENT_VERIFICATION_MODE", Some("off"));
            let _g4 = EnvVarGuard::set("OWO_AGENT_TOOL_PROFILE", Some("coding"));
            let _g5 = EnvVarGuard::set("OWO_AGENT_DISABLE_TOOLS", Some("todo, ask_user , "));
            let _g6 = EnvVarGuard::set("OWO_AGENT_AGING_POLICY", Some("batched"));
            let _g7 = EnvVarGuard::set("OWO_AGENT_AGING_BATCH_STRIDE", Some("10"));
            let _g8 = EnvVarGuard::set("OWO_AGENT_COMPACTION_V2", Some("1"));
            let _g9 = EnvVarGuard::set("OWO_AGENT_MAX_TOOL_RESULT_CHARS", Some("16000"));
            let _g10 = EnvVarGuard::set("OWO_AGENT_DEDUP_READS", Some("1"));
            let cfg = AgentConfig::default().with_env_overrides();
            assert!(cfg.prompt_v2);
            assert!(cfg.env_bootstrap);
            assert_eq!(cfg.verification_mode, super::VerificationMode::Off);
            assert_eq!(cfg.tool_profile, super::ToolProfile::Coding);
            assert_eq!(cfg.disable_tools, vec!["todo", "ask_user"]);
            assert_eq!(cfg.aging_policy, super::AgingPolicy::Batched);
            assert_eq!(cfg.aging_batch_stride, 10);
            assert!(cfg.compaction_v2);
            assert_eq!(cfg.max_tool_result_chars, 16_000);
            assert!(cfg.dedup_reads);
        }

        // Invalid enum/numeric values must be ignored, preserving legacy defaults.
        {
            let _g1 = EnvVarGuard::set("OWO_AGENT_VERIFICATION_MODE", Some("bogus"));
            let _g2 = EnvVarGuard::set("OWO_AGENT_TOOL_PROFILE", Some("invalid"));
            let _g3 = EnvVarGuard::set("OWO_AGENT_AGING_POLICY", Some("unknown"));
            let _g4 = EnvVarGuard::set("OWO_AGENT_AGING_BATCH_STRIDE", Some("0"));
            let _g5 = EnvVarGuard::set("OWO_AGENT_MAX_TOOL_RESULT_CHARS", Some("0"));
            let cfg = AgentConfig::default().with_env_overrides();
            assert_eq!(cfg.verification_mode, super::VerificationMode::Strict);
            assert_eq!(cfg.tool_profile, super::ToolProfile::Full);
            assert_eq!(cfg.aging_policy, super::AgingPolicy::Sliding);
            assert_eq!(cfg.aging_batch_stride, 8);
            assert_eq!(cfg.max_tool_result_chars, 50_000);
        }
    }

    #[test]
    fn ablation_opt_in_switches_default_off_and_respect_env_overrides() {
        let _guard = AGENT_ENV_LOCK.blocking_lock();

        let defaults = AgentConfig::default();
        assert_eq!(defaults.no_progress_turns, 0);
        assert_eq!(defaults.no_progress_grace_turns, 8);
        assert!(!defaults.nudge_soft);
        assert!(!defaults.no_progress_skip_blocked);
        assert!(!defaults.prompt_rootfix);

        {
            let _g1 = EnvVarGuard::set("OWO_AGENT_NUDGE_SOFT", Some("1"));
            let _g2 = EnvVarGuard::set("OWO_AGENT_NO_PROGRESS_SKIP_BLOCKED", Some("1"));
            let _g3 = EnvVarGuard::set("OWO_AGENT_PROMPT_ROOTFIX", Some("1"));
            let enabled = AgentConfig::default().with_env_overrides();
            assert!(enabled.nudge_soft);
            assert!(enabled.no_progress_skip_blocked);
            assert!(enabled.prompt_rootfix);
        }

        {
            let _g1 = EnvVarGuard::set("OWO_AGENT_NUDGE_SOFT", Some("0"));
            let _g2 = EnvVarGuard::set("OWO_AGENT_NO_PROGRESS_SKIP_BLOCKED", Some("0"));
            let _g3 = EnvVarGuard::set("OWO_AGENT_PROMPT_ROOTFIX", Some("0"));
            let disabled = AgentConfig {
                nudge_soft: true,
                no_progress_skip_blocked: true,
                prompt_rootfix: true,
                ..Default::default()
            }
            .with_env_overrides();
            assert!(!disabled.nudge_soft);
            assert!(!disabled.no_progress_skip_blocked);
            assert!(!disabled.prompt_rootfix);
        }
    }

    #[test]
    fn budget_wrapup_config_defaults_and_env_overrides() {
        use super::{
            effective_budget_wrapup_ratios, parse_budget_wrapup_ratios,
            parse_usage_token_budget_cap, DEFAULT_BUDGET_WRAPUP_RATIOS,
        };

        let _guard = AGENT_ENV_LOCK.blocking_lock();

        let defaults = AgentConfig::default();
        assert!(defaults.budget_wrapup, "budget_wrapup must default to ON");
        assert_eq!(DEFAULT_BUDGET_WRAPUP_RATIOS, (0.60, 0.80));
        assert_eq!(defaults.budget_wrapup_ratios, (0.60, 0.80));

        // Unset, empty, or unrecognised values keep budget_wrapup ON by default.
        for fallback_on in [None, Some(""), Some("   "), Some("maybe")] {
            let _flag = EnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP", fallback_on);
            let cfg = AgentConfig::default().with_env_overrides();
            assert!(
                cfg.budget_wrapup,
                "expected {fallback_on:?} to preserve default ON"
            );
        }
        for truthy in ["on", "ON", "1", "true", "TRUE"] {
            let _flag = EnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP", Some(truthy));
            let cfg = AgentConfig {
                budget_wrapup: false,
                ..Default::default()
            }
            .with_env_overrides();
            assert!(cfg.budget_wrapup, "expected {truthy:?} to enable wrapup");
        }
        for falsy in ["off", "OFF", "0", "false", "FALSE"] {
            let _flag = EnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP", Some(falsy));
            let cfg = AgentConfig::default().with_env_overrides();
            assert!(!cfg.budget_wrapup, "expected {falsy:?} to disable wrapup");
        }

        // Valid ratios (including code-task harness override "0.75,0.9")
        assert_eq!(parse_budget_wrapup_ratios("0.75,0.9"), Some((0.75, 0.9)));
        assert_eq!(
            parse_budget_wrapup_ratios(" 0.6 , 0.85 "),
            Some((0.6, 0.85))
        );
        {
            let _ratios = EnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP_RATIOS", Some("0.75,0.9"));
            let cfg = AgentConfig::default().with_env_overrides();
            assert_eq!(cfg.budget_wrapup_ratios, (0.75, 0.9));
        }

        // Invalid ratios must return None and fall back to defaults (0.60, 0.80).
        for invalid in [
            "",
            "0.75",
            "0.5,0.7,0.9",
            "0.9,0.75",
            "0.8,0.8",
            "0.0,0.9",
            "-0.1,0.9",
            "0.75,1.0",
            "0.75,1.2",
            "NaN,0.9",
            "0.5,inf",
            "abc,0.9",
        ] {
            assert_eq!(
                parse_budget_wrapup_ratios(invalid),
                None,
                "expected invalid ratios {invalid:?} to be rejected"
            );
            let _ratios = EnvVarGuard::set("OWO_AGENT_BUDGET_WRAPUP_RATIOS", Some(invalid));
            let cfg = AgentConfig::default().with_env_overrides();
            assert_eq!(
                cfg.budget_wrapup_ratios,
                (0.60, 0.80),
                "invalid env {invalid:?} must fall back to defaults (0.60, 0.80)"
            );
        }

        assert_eq!(effective_budget_wrapup_ratios((0.9, 0.7)), (0.60, 0.80));
        assert_eq!(effective_budget_wrapup_ratios((0.0, 0.9)), (0.60, 0.80));
        assert_eq!(effective_budget_wrapup_ratios((0.75, 0.9)), (0.75, 0.9));

        assert_eq!(parse_usage_token_budget_cap("600000"), Some(600_000));
        assert_eq!(parse_usage_token_budget_cap(" 42 "), Some(42));
        assert_eq!(parse_usage_token_budget_cap("0"), None);
        assert_eq!(parse_usage_token_budget_cap("-10"), None);
        assert_eq!(parse_usage_token_budget_cap(""), None);
    }

    #[test]
    fn per_turn_task_budget_overrides_process_env_without_mutating_it() {
        let _guard = AGENT_ENV_LOCK.blocking_lock();

        // An ordinary or custom model turn keeps the legacy process-wide setting.
        let _env = EnvVarGuard::set("OWO_USAGE_TOKEN_BUDGET", Some("600000"));
        let default_turn = AgentConfig::default();
        assert_eq!(default_turn.usage_token_budget, None);
        assert_eq!(default_turn.turn_usage_token_budget(), Some(600_000));

        // A hosted Work turn uses its own isolated cap and never changes the env var.
        let hosted_turn = AgentConfig {
            usage_token_budget: Some(200_000),
            ..Default::default()
        };
        assert_eq!(hosted_turn.turn_usage_token_budget(), Some(200_000));
        assert_eq!(
            std::env::var("OWO_USAGE_TOKEN_BUDGET").as_deref(),
            Ok("600000")
        );

        // With no env var and no per-turn cap there is no task budget at all.
        drop(_env);
        let _unset = EnvVarGuard::set("OWO_USAGE_TOKEN_BUDGET", None);
        assert_eq!(AgentConfig::default().turn_usage_token_budget(), None);
    }

    #[test]
    fn budget_wrapup_stage_computation_and_once_per_turn() {
        use super::{
            budget_wrapup_stage, next_budget_wrapup_stage, BudgetWrapupStage,
            DEFAULT_BUDGET_WRAPUP_RATIOS,
        };

        let ratios = DEFAULT_BUDGET_WRAPUP_RATIOS;

        // No cap or zero cap -> always None.
        assert_eq!(budget_wrapup_stage(500_000, None, ratios), None);
        assert_eq!(budget_wrapup_stage(0, Some(0), ratios), None);
        assert_eq!(budget_wrapup_stage(500_000, Some(0), ratios), None);

        // Below, at, and above default thresholds against 600_000 cap (60% = 360_000, 80% = 480_000).
        assert_eq!(budget_wrapup_stage(0, Some(600_000), ratios), None);
        assert_eq!(budget_wrapup_stage(359_999, Some(600_000), ratios), None);
        assert_eq!(
            budget_wrapup_stage(360_000, Some(600_000), ratios),
            Some(BudgetWrapupStage::Stage1)
        );
        assert_eq!(
            budget_wrapup_stage(479_999, Some(600_000), ratios),
            Some(BudgetWrapupStage::Stage1)
        );
        assert_eq!(
            budget_wrapup_stage(480_000, Some(600_000), ratios),
            Some(BudgetWrapupStage::Stage2)
        );
        assert_eq!(
            budget_wrapup_stage(600_000, Some(600_000), ratios),
            Some(BudgetWrapupStage::Stage2)
        );
        assert_eq!(
            budget_wrapup_stage(650_000, Some(600_000), ratios),
            Some(BudgetWrapupStage::Stage2)
        );

        // Custom code-task override ratios (75% = 450_000, 90% = 540_000).
        let override_ratios = (0.75, 0.90);
        assert_eq!(
            budget_wrapup_stage(449_999, Some(600_000), override_ratios),
            None
        );
        assert_eq!(
            budget_wrapup_stage(450_000, Some(600_000), override_ratios),
            Some(BudgetWrapupStage::Stage1)
        );
        assert_eq!(
            budget_wrapup_stage(539_999, Some(600_000), override_ratios),
            Some(BudgetWrapupStage::Stage1)
        );
        assert_eq!(
            budget_wrapup_stage(540_000, Some(600_000), override_ratios),
            Some(BudgetWrapupStage::Stage2)
        );

        // Once-per-turn progression: Stage 1 announced once, then Stage 2 announced once.
        let mut announced = None;
        assert_eq!(
            next_budget_wrapup_stage(300_000, Some(600_000), ratios, announced),
            None
        );
        let first = next_budget_wrapup_stage(370_000, Some(600_000), ratios, announced);
        assert_eq!(first, Some(BudgetWrapupStage::Stage1));
        announced = first;
        // Still in Stage 1 band -> must not re-announce.
        assert_eq!(
            next_budget_wrapup_stage(420_000, Some(600_000), ratios, announced),
            None
        );
        // Crosses Stage 2 -> announces Stage 2 once.
        let second = next_budget_wrapup_stage(490_000, Some(600_000), ratios, announced);
        assert_eq!(second, Some(BudgetWrapupStage::Stage2));
        announced = second;
        assert_eq!(
            next_budget_wrapup_stage(550_000, Some(600_000), ratios, announced),
            None
        );

        // Both thresholds crossed at once -> only Stage 2 is returned; Stage 1 is skipped.
        let jumped = next_budget_wrapup_stage(500_000, Some(600_000), ratios, None);
        assert_eq!(jumped, Some(BudgetWrapupStage::Stage2));
        assert_eq!(
            next_budget_wrapup_stage(520_000, Some(600_000), ratios, jumped),
            None
        );
    }

    #[test]
    fn budget_wrapup_reminder_text_contains_used_cap_and_guidance() {
        use super::{format_budget_wrapup_reminder, BudgetWrapupStage};

        let s1 = format_budget_wrapup_reminder(BudgetWrapupStage::Stage1, 360_000, 600_000);
        assert!(s1.contains("60%"), "Stage 1 must include percentage: {s1}");
        assert!(
            s1.contains("360000/600000"),
            "Stage 1 must include used/cap: {s1}"
        );
        assert!(
            s1.contains("交付文件"),
            "Stage 1 must mention deliverables: {s1}"
        );
        for needle in [
            "原地覆盖",
            "临时文件",
            "校验",
            "替换原交付文件",
            "已存在且可用",
            "不要重新生成",
        ] {
            assert!(
                s1.contains(needle),
                "Stage 1 must include deliverable-safety guidance ({needle}): {s1}"
            );
        }

        let s2 = format_budget_wrapup_reminder(BudgetWrapupStage::Stage2, 480_000, 600_000);
        assert!(s2.contains("80%"), "Stage 2 must include percentage: {s2}");
        assert!(
            s2.contains("480000/600000"),
            "Stage 2 must include used/cap: {s2}"
        );
        for needle in [
            "严禁发起任何新的探索或调查类工具调用",
            "不得再新读文件、检索、下载或做实验",
            "不要开始任何新工作",
            "保存或核验已完成交付物",
            "下一条回复请直接给出最终答复",
            "尚未验证",
        ] {
            assert!(
                s2.contains(needle),
                "Stage 2 must include decisive wrap-up guidance ({needle}): {s2}"
            );
        }
        for needle in [
            "原地覆盖",
            "临时文件",
            "校验",
            "替换原交付文件",
            "已存在且可用",
            "不要重新生成",
        ] {
            assert!(
                s2.contains(needle),
                "Stage 2 must include deliverable-safety guidance ({needle}): {s2}"
            );
        }
    }

    #[test]
    fn budget_wrapup_progress_event_formatting() {
        use super::{
            format_budget_wrapup_exhausted_progress, format_budget_wrapup_nudge_progress,
            BudgetWrapupStage, DEFAULT_BUDGET_WRAPUP_RATIOS,
        };

        assert_eq!(
            format_budget_wrapup_nudge_progress(
                BudgetWrapupStage::Stage1,
                DEFAULT_BUDGET_WRAPUP_RATIOS,
                360_000,
                600_000,
            ),
            "budget_wrapup_nudge stage=1 ratio=0.60 used_tokens=360000 cap_tokens=600000 pct=60"
        );
        assert_eq!(
            format_budget_wrapup_nudge_progress(
                BudgetWrapupStage::Stage2,
                DEFAULT_BUDGET_WRAPUP_RATIOS,
                486_000,
                600_000,
            ),
            "budget_wrapup_nudge stage=2 ratio=0.80 used_tokens=486000 cap_tokens=600000 pct=81"
        );
        assert_eq!(
            format_budget_wrapup_nudge_progress(
                BudgetWrapupStage::Stage1,
                (0.75, 0.9),
                450_000,
                600_000,
            ),
            "budget_wrapup_nudge stage=1 ratio=0.75 used_tokens=450000 cap_tokens=600000 pct=75"
        );
        assert_eq!(
            format_budget_wrapup_nudge_progress(
                BudgetWrapupStage::Stage2,
                (0.75, 0.9),
                540_000,
                600_000,
            ),
            "budget_wrapup_nudge stage=2 ratio=0.90 used_tokens=540000 cap_tokens=600000 pct=90"
        );
        // Invalid ratios fall back to defaults (0.60, 0.80); zero cap yields pct=0.
        assert_eq!(
            format_budget_wrapup_nudge_progress(BudgetWrapupStage::Stage1, (0.9, 0.5), 100, 0),
            "budget_wrapup_nudge stage=1 ratio=0.60 used_tokens=100 cap_tokens=0 pct=0"
        );

        assert_eq!(
            format_budget_wrapup_exhausted_progress(605_000, Some(600_000)),
            "budget_wrapup_exhausted used_tokens=605000 cap_tokens=600000"
        );
        assert_eq!(
            format_budget_wrapup_exhausted_progress(42_000, None),
            "budget_wrapup_exhausted used_tokens=42000 cap_tokens=0"
        );
    }

    #[test]
    fn trim_and_auto_compact_config_defaults_and_env_overrides() {
        use super::{
            parse_auto_compact_pct, DEFAULT_AUTO_COMPACT_PCT, DEFAULT_TRIM_KEEP_RECENT,
            DEFAULT_TRIM_MAX_CHARS, DEFAULT_TRIM_STUB_AFTER,
        };

        let _guard = AGENT_ENV_LOCK.blocking_lock();

        let defaults = AgentConfig::default();
        assert!(!defaults.context_trim);
        assert_eq!(defaults.trim_keep_recent, DEFAULT_TRIM_KEEP_RECENT);
        assert_eq!(defaults.trim_stub_after, DEFAULT_TRIM_STUB_AFTER);
        assert_eq!(defaults.trim_max_chars, DEFAULT_TRIM_MAX_CHARS);
        assert_eq!(defaults.auto_compact_pct, Some(DEFAULT_AUTO_COMPACT_PCT));

        assert_eq!(parse_auto_compact_pct("0.85"), Some(Some(0.85)));
        assert_eq!(parse_auto_compact_pct("1.0"), Some(Some(1.0)));
        assert_eq!(parse_auto_compact_pct("off"), Some(None));
        assert_eq!(parse_auto_compact_pct("0"), Some(None));
        assert_eq!(parse_auto_compact_pct("false"), Some(None));
        assert_eq!(parse_auto_compact_pct("1.5"), None);
        assert_eq!(parse_auto_compact_pct("-0.2"), None);
        assert_eq!(parse_auto_compact_pct("bogus"), None);

        {
            let _g1 = EnvVarGuard::set("OWO_AGENT_CONTEXT_TRIM", Some("on"));
            let _g2 = EnvVarGuard::set("OWO_AGENT_TRIM_KEEP_RECENT", Some("3"));
            let _g3 = EnvVarGuard::set("OWO_AGENT_TRIM_STUB_AFTER", Some("8"));
            let _g4 = EnvVarGuard::set("OWO_AGENT_TRIM_MAX_CHARS", Some("1200"));
            let _g5 = EnvVarGuard::set("OWO_AGENT_AUTO_COMPACT_PCT", Some("0.75"));
            let cfg = AgentConfig::default().with_env_overrides();
            assert!(cfg.context_trim);
            assert_eq!(cfg.trim_keep_recent, 3);
            assert_eq!(cfg.trim_stub_after, 8);
            assert_eq!(cfg.trim_max_chars, 1200);
            assert_eq!(cfg.auto_compact_pct, Some(0.75));
        }

        {
            let _g1 = EnvVarGuard::set("OWO_AGENT_CONTEXT_TRIM", Some("off"));
            let _g2 = EnvVarGuard::set("OWO_AGENT_AUTO_COMPACT_PCT", Some("off"));
            let _g3 = EnvVarGuard::set("OWO_AGENT_TRIM_MAX_CHARS", Some("100"));
            let cfg = AgentConfig {
                context_trim: true,
                ..Default::default()
            }
            .with_env_overrides();
            assert!(!cfg.context_trim);
            assert_eq!(cfg.auto_compact_pct, None);
            assert_eq!(cfg.trim_max_chars, 256, "trim_max_chars clamps at >= 256");
        }
    }

    #[test]
    fn repeat_guard_length_salvage_completion_gate_edit_atomic_config_env_overrides() {
        let _guard = AGENT_ENV_LOCK.blocking_lock();

        let defaults = AgentConfig::default();
        assert!(defaults.repeat_guard);
        assert_eq!(defaults.repeat_guard_nudge, 4);
        assert_eq!(defaults.repeat_guard_stop, 6);
        assert_eq!(defaults.repeat_guard_window, 8);
        assert!(defaults.length_salvage);
        assert_eq!(defaults.length_salvage_max_continuations, 2);
        assert!(!defaults.completion_gate);
        assert_eq!(defaults.completion_gate_max_fires, 1);
        assert!(defaults.completion_gate_commands.is_empty());
        assert!(!defaults.edit_fresh_context);

        {
            let _g1 = EnvVarGuard::set("OWO_AGENT_REPEAT_GUARD", Some("off"));
            let _g2 = EnvVarGuard::set("OWO_AGENT_REPEAT_GUARD_NUDGE", Some("2"));
            let _g3 = EnvVarGuard::set("OWO_AGENT_REPEAT_GUARD_STOP", Some("5"));
            let _g4 = EnvVarGuard::set("OWO_AGENT_REPEAT_GUARD_WINDOW", Some("10"));
            let _g5 = EnvVarGuard::set("OWO_AGENT_LENGTH_SALVAGE", Some("off"));
            let _g6 = EnvVarGuard::set("OWO_AGENT_LENGTH_SALVAGE_MAX_CONTINUATIONS", Some("3"));
            let _g7 = EnvVarGuard::set("OWO_AGENT_COMPLETION_GATE", Some("on"));
            let _g8 = EnvVarGuard::set("OWO_AGENT_COMPLETION_GATE_MAX_FIRES", Some("2"));
            let _g9 = EnvVarGuard::set(
                "OWO_AGENT_COMPLETION_GATE_COMMANDS",
                Some("just test, ./scripts/verify.sh "),
            );
            let _g10 = EnvVarGuard::set("OWO_AGENT_EDIT_FRESH_CONTEXT", Some("on"));
            let cfg = AgentConfig::default().with_env_overrides();
            assert!(!cfg.repeat_guard);
            assert_eq!(cfg.repeat_guard_nudge, 2);
            assert_eq!(cfg.repeat_guard_stop, 5);
            assert_eq!(cfg.repeat_guard_window, 10);
            assert!(!cfg.length_salvage);
            assert_eq!(cfg.length_salvage_max_continuations, 3);
            assert!(cfg.completion_gate);
            assert_eq!(cfg.completion_gate_max_fires, 2);
            assert_eq!(
                cfg.completion_gate_commands,
                vec!["just test", "./scripts/verify.sh"]
            );
            assert!(cfg.edit_fresh_context);
        }

        // Clamping & invalid values
        {
            let _g1 = EnvVarGuard::set("OWO_AGENT_LENGTH_SALVAGE_MAX_CONTINUATIONS", Some("99"));
            let _g2 = EnvVarGuard::set("OWO_AGENT_COMPLETION_GATE_MAX_FIRES", Some("10"));
            let _g3 = EnvVarGuard::set("OWO_AGENT_REPEAT_GUARD_NUDGE", Some("0"));
            let cfg = AgentConfig::default().with_env_overrides();
            assert_eq!(cfg.length_salvage_max_continuations, 5);
            assert_eq!(cfg.completion_gate_max_fires, 3);
            assert_eq!(cfg.repeat_guard_nudge, 4);
        }
    }

    #[test]
    fn prompt_converge_green_wrapup_and_block_official_fix_config_env_overrides() {
        let _guard = AGENT_ENV_LOCK.blocking_lock();

        let defaults = AgentConfig::default();
        assert!(!defaults.prompt_converge);
        assert!(!defaults.green_wrapup);
        assert_eq!(defaults.green_wrapup_max_fires, 1);
        assert!(!defaults.block_official_fix);

        {
            let _g1 = EnvVarGuard::set("OWO_AGENT_PROMPT_CONVERGE", Some("on"));
            let _g2 = EnvVarGuard::set("OWO_AGENT_GREEN_WRAPUP", Some("yes"));
            let _g3 = EnvVarGuard::set("OWO_AGENT_GREEN_WRAPUP_MAX_FIRES", Some("2"));
            let _g4 = EnvVarGuard::set("OWO_AGENT_BLOCK_OFFICIAL_FIX", Some("true"));
            let cfg = AgentConfig::default().with_env_overrides();
            assert!(cfg.prompt_converge);
            assert!(cfg.green_wrapup);
            assert_eq!(cfg.green_wrapup_max_fires, 2);
            assert!(cfg.block_official_fix);
        }

        {
            let _g1 = EnvVarGuard::set("OWO_AGENT_PROMPT_CONVERGE", Some("0"));
            let _g2 = EnvVarGuard::set("OWO_AGENT_GREEN_WRAPUP", Some("off"));
            let _g3 = EnvVarGuard::set("OWO_AGENT_GREEN_WRAPUP_MAX_FIRES", Some("99"));
            let _g4 = EnvVarGuard::set("OWO_AGENT_BLOCK_OFFICIAL_FIX", Some("no"));
            let cfg = AgentConfig {
                prompt_converge: true,
                green_wrapup: true,
                block_official_fix: true,
                ..Default::default()
            }
            .with_env_overrides();
            assert!(!cfg.prompt_converge);
            assert!(!cfg.green_wrapup);
            assert_eq!(cfg.green_wrapup_max_fires, 3, "max fires clamps to 1..=3");
            assert!(!cfg.block_official_fix);
        }

        // Zero / invalid values preserve default.
        {
            let _g1 = EnvVarGuard::set("OWO_AGENT_GREEN_WRAPUP_MAX_FIRES", Some("0"));
            let _g2 = EnvVarGuard::set("OWO_AGENT_BLOCK_OFFICIAL_FIX", Some("maybe"));
            let cfg = AgentConfig::default().with_env_overrides();
            assert_eq!(cfg.green_wrapup_max_fires, 1);
            assert!(!cfg.block_official_fix);
        }
    }
}

/// 纯对话模式允许的工具（按名字精确匹配）：
/// 只有联网检索和"向用户提问"，本地文件读写、命令执行、桌面控制一律不开放。
/// 这是执行层的硬边界，模型就算臆造出工具名也会被拒绝，而不只是 schema 不可见。
pub const CHAT_MODE_TOOLS: &[&str] = &["web_search", "web_fetch", "ask_user"];

#[derive(Debug, Clone, Default)]
pub struct TurnExecutionOptions {
    /// A narrowing-only constraint; false never changes the host policy.
    pub read_only: bool,
    /// Host-validated identity shared by SSE, cancellation, traces and receipts.
    pub turn_id: Option<String>,
    /// 会话工作模式；`Chat` 只暴露 [`CHAT_MODE_TOOLS`]，其余调用在执行层被拒绝。
    pub mode: crate::session::SessionMode,
    /// Supplied by the host only after validating asset custody and integrity.
    pub input: Option<owo_agent_protocol::StoredUserInput>,
    /// Canonical host store: input is saved before hooks/models, progress before
    /// each request, and the final in-memory session on success or failure.
    pub session_checkpoint: Option<super::checkpoint::TurnSessionCheckpoint>,
}
