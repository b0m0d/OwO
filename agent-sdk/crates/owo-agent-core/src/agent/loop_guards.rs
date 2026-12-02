//! Generic loop-robustness guards for single-turn execution:
//! - Item 2: Repeated identical tool-call detection (sliding window -> Chinese nudge -> hard stop).
//! - Item 4: Generic code self-test completion gate (detects code edits without a subsequent check/test command).

use super::single_completion::single_path_is_source_code;
use super::{tool_call_signature, WorkspaceFsSnapshot};
use crate::gateway::ToolCall;
use std::collections::{HashSet, VecDeque};

/// Short Chinese reminder injected when the generic completion gate fires.
pub(super) const COMPLETION_GATE_REMINDER: &str =
    "（系统完成检查）你在本回合修改了代码文件，但最后一次修改后尚未运行相关测试或静态检查。\
     请先运行一次对应的测试/检查命令验证改动与边界情况，再给出最终答复。";

/// Short Chinese reminder injected when `green_wrapup` fires after a passing check/test command.
pub(super) const GREEN_WRAPUP_REMINDER: &str =
    "（系统收敛提示）你在最后一次代码修改后运行的测试/检查已通过（退出码 0）。\
     请不要继续修改代码，也不要额外新增测试文件、修改 changelog/发布说明、编写临时探针脚本或重复重跑已通过的测试；\
     请立即停止工具调用，直接基于已有验证结果给出最终答复。";

/// Chinese instruction used on the final no-tools request when `green_wrapup` hard-stops.
pub(super) const GREEN_WRAPUP_STOP_PROMPT: &str =
    "（系统收敛提示）代码改动后的测试/检查已通过，且收敛提醒已达上限，已停止继续执行工具。\
     请不要再请求工具，直接基于已完成的修改与通过的验证结果，用 Markdown 输出最终答复。";

/// Return `true` iff a `run_command` tool result explicitly completed with process exit code `0`.
/// Non-zero exits, tool errors, missing/null `exit_code`, and background launches return `false`.
pub(super) fn run_command_exited_zero(result: &Result<serde_json::Value, String>) -> bool {
    match result {
        Ok(value) => value.get("exit_code").and_then(serde_json::Value::as_i64) == Some(0),
        Err(_) => false,
    }
}

/// Format the Chinese nudge injected when identical tool calls reach `repeat_guard_nudge`.
pub(super) fn format_repeat_guard_nudge(tool: &str, count: usize) -> String {
    format!(
        "（系统提示）你已经用相同参数重复调用工具 {tool} {count} 次且未取得新进展。\
         请不要再重复相同调用，换一种方法排查或直接给出最终答复。"
    )
}

/// Format the Chinese instruction used on the final no-tools request when repeat guard hard-stops.
pub(super) fn format_repeat_guard_stop_prompt(tool: &str, count: usize) -> String {
    format!(
        "（系统提示）检测到工具 {tool} 携相同参数已重复调用 {count} 次，已停止继续执行工具。\
         请不要再请求工具，直接基于已有信息用 Markdown 输出最终答复（说明已完成内容与未解决部分）。"
    )
}

/// Sliding-window detector for repeated identical `(tool, canonical args)` calls within a turn.
#[derive(Debug)]
pub(super) struct RepeatGuardTracker {
    enabled: bool,
    nudge_threshold: usize,
    stop_threshold: usize,
    window_size: usize,
    window: VecDeque<String>,
    nudged: HashSet<String>,
    pub(super) hard_stopped: bool,
}

impl RepeatGuardTracker {
    pub(super) fn new(
        enabled: bool,
        nudge_threshold: usize,
        stop_threshold: usize,
        window_size: usize,
    ) -> Self {
        let nudge = nudge_threshold.max(1);
        let stop = stop_threshold.max(nudge.saturating_add(1));
        let window = window_size.max(stop);
        Self {
            enabled,
            nudge_threshold: nudge,
            stop_threshold: stop,
            window_size: window,
            window: VecDeque::with_capacity(window),
            nudged: HashSet::new(),
            hard_stopped: false,
        }
    }

    pub(super) fn nudge_threshold(&self) -> usize {
        self.nudge_threshold
    }

    pub(super) fn stop_threshold(&self) -> usize {
        self.stop_threshold
    }

    /// Inspect an incoming tool-call batch before executing it.
    /// Returns `Some((tool_name, repeat_count))` if executing the batch would hit `stop_threshold`.
    pub(super) fn check_batch_hard_stop(&self, calls: &[ToolCall]) -> Option<(String, usize)> {
        if !self.enabled || calls.is_empty() {
            return None;
        }
        let mut simulated = self.window.clone();
        for call in calls {
            let sig = tool_call_signature(call);
            if simulated.len() >= self.window_size {
                simulated.pop_front();
            }
            simulated.push_back(sig.clone());
            let count = simulated.iter().filter(|entry| *entry == &sig).count();
            if count >= self.stop_threshold {
                return Some((call.name.clone(), count));
            }
        }
        None
    }

    /// Record an executed/guarded tool-call batch and check whether a nudge is eligible.
    /// Returns `Some((signature, tool_name, repeat_count))` without marking it nudged yet;
    /// caller calls [`Self::mark_nudged`] once the nudge is actually injected (allowing clean
    /// cooperation with `no_progress_nudge` so both never fire in the same round).
    pub(super) fn record_batch_and_check_nudge(
        &mut self,
        calls: &[ToolCall],
    ) -> Option<(String, String, usize)> {
        if !self.enabled || calls.is_empty() {
            return None;
        }
        let mut trigger: Option<(String, String, usize)> = None;
        for call in calls {
            let sig = tool_call_signature(call);
            if self.window.len() >= self.window_size {
                self.window.pop_front();
            }
            self.window.push_back(sig.clone());
            let count = self.window.iter().filter(|entry| *entry == &sig).count();
            if count >= self.nudge_threshold && !self.nudged.contains(&sig) && trigger.is_none() {
                trigger = Some((sig, call.name.clone(), count));
            }
        }
        trigger
    }

    pub(super) fn mark_nudged(&mut self, signature: String) {
        self.nudged.insert(signature);
    }

    /// Reset repeat counts for OTHER signatures after a successful mutating tool call,
    /// while preserving `current_signature` so a mutating tool cannot reset its own repeat count.
    pub(super) fn reset_after_progress(&mut self, current_signature: &str) {
        if !self.enabled {
            return;
        }
        self.window.retain(|sig| sig == current_signature);
        self.nudged.retain(|sig| sig == current_signature);
    }
}

/// Generic check whether a workspace path looks like source code.
pub(super) fn is_code_file_path(path: &str) -> bool {
    if single_path_is_source_code(path) {
        return true;
    }
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(std::ffi::OsStr::to_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "cc" | "cxx"
            | "hh"
            | "hxx"
            | "sh"
            | "bash"
            | "ps1"
            | "zig"
            | "ex"
            | "exs"
            | "lua"
            | "r"
            | "dart"
            | "groovy"
    )
}

/// Collect relative paths added, modified, or deleted between two workspace snapshots.
pub(super) fn changed_paths_between(
    before: &WorkspaceFsSnapshot,
    after: &WorkspaceFsSnapshot,
) -> Vec<String> {
    let mut changed = Vec::new();
    for (path, meta) in after {
        if before.get(path) != Some(meta) {
            changed.push(path.to_string_lossy().replace('\\', "/"));
        }
    }
    for path in before.keys() {
        if !after.contains_key(path) {
            changed.push(path.to_string_lossy().replace('\\', "/"));
        }
    }
    changed
}

/// Generic, language-agnostic check/test/lint/build command detector.
/// Splits compound shell commands on `&&`, `||`, `;`, `|`, and newlines, strips leading env vars
/// and runner prefixes (`uv run`, `poetry run`, `npx`, etc.), and checks against a built-in list
/// of common test/check/build tools plus any user-configured extra patterns.
pub(super) fn command_is_check_or_test(command: &str, extra_patterns: &[String]) -> bool {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lowered_full = trimmed.to_ascii_lowercase();
    for custom in extra_patterns {
        let pat = custom.trim().to_ascii_lowercase();
        if !pat.is_empty() && lowered_full.contains(&pat) {
            return true;
        }
    }

    for segment in split_shell_segments(&lowered_full) {
        if segment_is_check_or_test(&segment) {
            return true;
        }
    }
    false
}

fn split_shell_segments(cmd: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = cmd.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if ch == ';' || ch == '\n' {
            if !current.trim().is_empty() {
                segments.push(current.trim().to_string());
            }
            current.clear();
            i += 1;
        } else if (ch == '&' || ch == '|') && i + 1 < chars.len() && chars[i + 1] == ch {
            if !current.trim().is_empty() {
                segments.push(current.trim().to_string());
            }
            current.clear();
            i += 2;
        } else if ch == '|' {
            if !current.trim().is_empty() {
                segments.push(current.trim().to_string());
            }
            current.clear();
            i += 1;
        } else {
            current.push(ch);
            i += 1;
        }
    }
    if !current.trim().is_empty() {
        segments.push(current.trim().to_string());
    }
    segments
}

fn bare_program_name(token: &str) -> &str {
    let stripped = token.trim_matches(|c| c == '"' || c == '\'');
    let after_slash = stripped.rsplit(['/', '\\']).next().unwrap_or(stripped);
    after_slash.strip_suffix(".exe").unwrap_or(after_slash)
}

fn segment_is_check_or_test(segment: &str) -> bool {
    let mut tokens: Vec<&str> = segment.split_whitespace().collect();
    // Strip leading environment assignments like `RUST_BACKTRACE=1` or `PYTHONPATH=src`.
    while let Some(first) = tokens.first() {
        if first.contains('=') && !first.starts_with('-') {
            tokens.remove(0);
        } else if matches!(bare_program_name(first), "env" | "time" | "sudo") {
            tokens.remove(0);
        } else {
            break;
        }
    }
    // Strip common runner wrappers: `uv run`, `poetry run`, `pipenv run`, `npx`, `pnpx`, `bundle exec`, `dotnet`, etc.
    loop {
        if tokens.len() >= 2
            && matches!(
                (bare_program_name(tokens[0]), tokens[1]),
                ("uv", "run")
                    | ("poetry", "run")
                    | ("pipenv", "run")
                    | ("pdm", "run")
                    | ("hatch", "run")
                    | ("bundle", "exec")
                    | ("npx", _)
                    | ("pnpx", _)
                    | ("bunx", _)
            )
        {
            if matches!(bare_program_name(tokens[0]), "npx" | "pnpx" | "bunx") {
                tokens.remove(0);
            } else {
                tokens.drain(0..2);
            }
            continue;
        }
        break;
    }
    let Some(first) = tokens.first().copied() else {
        return false;
    };
    let prog = bare_program_name(first);
    let second = tokens.get(1).copied().unwrap_or("");
    let third = tokens.get(2).copied().unwrap_or("");

    // Standalone test / check / lint / typecheck binaries.
    if matches!(
        prog,
        "pytest"
            | "py.test"
            | "tox"
            | "nox"
            | "vitest"
            | "jest"
            | "mocha"
            | "ava"
            | "ctest"
            | "tsc"
            | "eslint"
            | "ruff"
            | "mypy"
            | "flake8"
            | "pylint"
            | "pyright"
            | "rspec"
            | "phpunit"
            | "clippy"
            | "nose2"
            | "nosetests"
            | "unittest"
    ) {
        return true;
    }

    // Two-word / subcommand test/check/build invocations.
    match prog {
        "cargo" => matches!(second, "test" | "check" | "clippy" | "nextest" | "build"),
        "go" => matches!(second, "test" | "vet" | "build"),
        "npm" | "pnpm" | "yarn" | "bun" => {
            matches!(second, "test" | "t" | "check" | "lint" | "typecheck")
                || (second == "run"
                    && (third.contains("test")
                        || third.contains("check")
                        || third.contains("lint")
                        || third == "build"
                        || third == "typecheck"))
        }
        "make" | "gmake" | "nmake" => matches!(second, "test" | "check" | "lint" | "verify"),
        "cmake" => second == "--build",
        "python" | "python3" | "py" => {
            second == "-m"
                && matches!(
                    third,
                    "pytest"
                        | "unittest"
                        | "mypy"
                        | "ruff"
                        | "flake8"
                        | "pylint"
                        | "pyright"
                        | "doctest"
                        | "compileall"
                        | "py_compile"
                )
        }
        "mvn" | "mvnw" | "gradle" | "gradlew" | "dotnet" | "swift" | "mix" | "sbt" | "zig"
        | "bazel" | "buck2" => matches!(second, "test" | "check" | "verify" | "build"),
        "black" | "isort" => tokens.iter().any(|t| *t == "--check"),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn run_command_exited_zero_distinguishes_green_from_failed_and_incomplete() {
        assert!(run_command_exited_zero(&Ok(json!({
            "command": "pytest -q",
            "exit_code": 0,
            "stdout": "3 passed"
        }))));
        assert!(!run_command_exited_zero(&Ok(json!({
            "command": "pytest -q",
            "exit_code": 1,
            "stdout": "1 failed"
        }))));
        assert!(!run_command_exited_zero(&Ok(json!({
            "command": "pytest -q",
            "exit_code": 127
        }))));
        assert!(!run_command_exited_zero(&Ok(json!({
            "command": "pytest -q",
            "exit_code": null,
            "running": true
        }))));
        assert!(!run_command_exited_zero(&Ok(json!({
            "background": true,
            "shell_id": "bg-1"
        }))));
        assert!(!run_command_exited_zero(&Err(
            "executor/process_timeout".to_string()
        )));
    }
}
