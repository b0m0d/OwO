//! Tiered deterministic tool-result trimming integrated with [`AgingPolicy`].
//!
//! - Tier 0 (recent `keep_recent` tool-result turns, including the current assistant turn)
//!   and error results: kept verbatim.
//! - Tier 1 (older than `keep_recent` turns): head+tail truncation with an explicit elided-char
//!   marker and preserved CAS/artifact reference when present.
//! - Tier 2 (older than `stub_after` turns, or a `read_file` superseded by a later re-read or
//!   file edit): collapsed to a deterministic one-line stub.
//!
//! Transitions are monotonic and idempotent (full -> Tier 1 -> Tier 2) so prompt prefixes stay
//! stable and KV-cache friendly across consecutive model requests.

use super::{estimate_tokens_with_tools, AgingPolicy};
use crate::gateway::ChatMessage;
use crate::tools::ToolSpec;
use serde_json::Value;
use std::collections::HashMap;

pub(super) const TIER1_TRIM_MARKER: &str = "[旧工具输出已修剪：";
pub(super) const TIER2_STUB_MARKER: &str = "[旧工具结果已折叠：";

#[derive(Debug, Clone, Copy)]
pub(super) struct TrimConfig {
    pub(super) keep_recent: usize,
    pub(super) stub_after: usize,
    pub(super) max_chars: usize,
    pub(super) policy: AgingPolicy,
    pub(super) batch_stride: usize,
    pub(super) token_budget: usize,
}

pub(super) fn is_tiered_trimmed_t1(content: &str) -> bool {
    content.contains("\"trimmed_tier\":1") || content.contains(TIER1_TRIM_MARKER)
}

pub(super) fn is_tiered_stubbed(content: &str) -> bool {
    content.starts_with(TIER2_STUB_MARKER)
}

/// Detect error tool results that the model may still need verbatim for diagnosis/retry.
pub(super) fn is_error_tool_result(content: &str) -> bool {
    let trimmed = content.trim_start();
    if trimmed.starts_with("工具错误：") {
        return true;
    }
    if !trimmed.starts_with('{') {
        return false;
    }
    let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
        return false;
    };
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj.get("ok").and_then(Value::as_bool) == Some(false) {
        return true;
    }
    if obj
        .get("exit_code")
        .and_then(Value::as_i64)
        .is_some_and(|code| code != 0)
    {
        return true;
    }
    if obj
        .get("error")
        .and_then(Value::as_str)
        .is_some_and(|err| !err.trim().is_empty())
    {
        return true;
    }
    false
}

fn normalize_rel_path(path: &str) -> String {
    path.trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_string()
}

fn extract_cas_ref(content: &str) -> Option<String> {
    let trimmed = content.trim_start();
    if !trimmed.starts_with('{') {
        return None;
    }
    let value: Value = serde_json::from_str(trimmed).ok()?;
    value
        .pointer("/artifact/ref")
        .and_then(Value::as_str)
        .map(str::to_string)
}

pub(super) fn extract_modified_paths_from_tool_call(name: &str, args: &Value) -> Vec<String> {
    match name {
        "write_file" | "edit_file" | "multi_edit" => args
            .get("path")
            .and_then(Value::as_str)
            .map(normalize_rel_path)
            .filter(|p| !p.is_empty())
            .into_iter()
            .collect(),
        "apply_patch" => {
            let Some(patch) = args.get("patch").and_then(Value::as_str) else {
                return Vec::new();
            };
            let mut paths = Vec::new();
            for line in patch.lines() {
                for prefix in [
                    "*** Update File: ",
                    "*** Add File: ",
                    "*** Delete File: ",
                ] {
                    if let Some(rest) = line.strip_prefix(prefix) {
                        let norm = normalize_rel_path(rest);
                        if !norm.is_empty() {
                            paths.push(norm);
                        }
                    }
                }
            }
            paths
        }
        _ => Vec::new(),
    }
}

fn read_range_from_args(args: &Value) -> Option<(String, u64, u64)> {
    let path = normalize_rel_path(args.get("path").and_then(Value::as_str)?);
    if path.is_empty() {
        return None;
    }
    let offset = args
        .get("offset")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .max(1);
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(400)
        .clamp(1, 2000);
    Some((path, offset, offset.saturating_add(limit)))
}

fn head_tail_trim(text: &str, max_chars: usize, cas_ref: Option<&str>) -> Option<String> {
    let total = text.chars().count();
    if total <= max_chars {
        return None;
    }
    let head_chars = max_chars / 2;
    let tail_chars = max_chars - head_chars;
    let omitted = total.saturating_sub(head_chars + tail_chars);
    let head: String = text.chars().take(head_chars).collect();
    let tail: String = text
        .chars()
        .rev()
        .take(tail_chars)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let marker = match cas_ref {
        Some(ref_id) => {
            format!("\n{TIER1_TRIM_MARKER}省略 {omitted} 字符；完整内容见 artifact ref={ref_id}]\n")
        }
        None => format!("\n{TIER1_TRIM_MARKER}省略 {omitted} 字符]\n"),
    };
    Some(format!("{head}{marker}{tail}"))
}

fn trim_result_tier1(content: &str, tool_name: &str, max_chars: usize) -> Option<String> {
    if is_tiered_trimmed_t1(content) || is_tiered_stubbed(content) {
        return None;
    }
    if content.trim_start().starts_with('{') {
        if let Ok(mut value) = serde_json::from_str::<Value>(content) {
            // Preserve CAS artifact envelope pointer while trimming its inline preview.
            if let Some(artifact) = value.get_mut("artifact").and_then(Value::as_object_mut) {
                let ref_id = artifact
                    .get("ref")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if let Some(preview) = artifact.get("preview").and_then(Value::as_str) {
                    if let Some(trimmed) = head_tail_trim(preview, max_chars, ref_id.as_deref()) {
                        artifact.insert("preview".to_string(), Value::String(trimmed));
                        artifact.insert("trimmed_tier".to_string(), Value::from(1));
                        return Some(value.to_string());
                    }
                    return None;
                }
            }
            // Preserve read_file metadata (path/sha256/line range) while trimming `content`.
            if tool_name == "read_file" {
                if let Some(obj) = value.as_object_mut() {
                    if let Some(text) = obj.get("content").and_then(Value::as_str) {
                        if let Some(trimmed) = head_tail_trim(text, max_chars, None) {
                            obj.insert("content".to_string(), Value::String(trimmed));
                            obj.insert("trimmed_tier".to_string(), Value::from(1));
                            return Some(value.to_string());
                        }
                        return None;
                    }
                }
            }
        }
    }
    head_tail_trim(content, max_chars, None)
}

fn trim_result_tier2(
    content: &str,
    tool_name: &str,
    read_path: Option<&str>,
    stale_read: bool,
) -> Option<String> {
    if is_tiered_stubbed(content) {
        return None;
    }
    let orig_chars = content.chars().count();
    let cas_ref = extract_cas_ref(content);
    if stale_read && tool_name == "read_file" {
        if orig_chars <= 120 {
            return None;
        }
        let path_label = read_path.unwrap_or("未知路径");
        return Some(match cas_ref {
            Some(ref_id) => format!(
                "{TIER2_STUB_MARKER}read_file {path_label}（内容已被后续读取或修改覆盖，原 {orig_chars} 字符；artifact ref={ref_id}）]"
            ),
            None => format!(
                "{TIER2_STUB_MARKER}read_file {path_label}（内容已被后续读取或修改覆盖，原 {orig_chars} 字符）]"
            ),
        });
    }
    if orig_chars <= 160 {
        return None;
    }
    Some(match cas_ref {
        Some(ref_id) => format!(
            "{TIER2_STUB_MARKER}{tool_name}（原 {orig_chars} 字符；完整内容见 artifact ref={ref_id}，可用 read_artifact 读取）]"
        ),
        None => format!("{TIER2_STUB_MARKER}{tool_name}（原 {orig_chars} 字符），如需请重新调用]"),
    })
}

struct CallMeta {
    turn_idx: usize,
    tool_name: String,
    read_range: Option<(String, u64, u64)>,
    modified_paths: Vec<String>,
}

/// Apply deterministic tiered trimming to old tool results in `messages`.
/// Returns the number of tool messages modified.
pub(super) fn trim_old_tool_results(
    messages: &mut [ChatMessage],
    tools: &[ToolSpec],
    cfg: TrimConfig,
) -> usize {
    if cfg.policy == AgingPolicy::OnPressure {
        let estimated = estimate_tokens_with_tools(messages, tools);
        if estimated.saturating_mul(2) < cfg.token_budget {
            return 0;
        }
    }

    let mut total_turns = 0usize;
    let mut call_meta: HashMap<String, CallMeta> = HashMap::new();
    for message in messages.iter() {
        if message.role == "assistant" {
            if let Some(calls) = &message.tool_calls {
                if !calls.is_empty() {
                    let turn_idx = total_turns;
                    total_turns += 1;
                    for call in calls {
                        let read_range = if call.name == "read_file" {
                            read_range_from_args(&call.arguments)
                        } else {
                            None
                        };
                        let modified_paths =
                            extract_modified_paths_from_tool_call(&call.name, &call.arguments);
                        call_meta.insert(
                            call.id.clone(),
                            CallMeta {
                                turn_idx,
                                tool_name: call.name.clone(),
                                read_range,
                                modified_paths,
                            },
                        );
                    }
                }
            }
        }
    }

    if total_turns <= 1 {
        return 0;
    }

    // Determine which tool results succeeded so failed edits/reads do not mark earlier reads stale.
    let mut succeeded_reads_by_path: HashMap<String, Vec<(usize, u64, u64)>> = HashMap::new();
    let mut latest_edit_turn_by_path: HashMap<String, usize> = HashMap::new();
    for message in messages.iter() {
        if message.role != "tool" {
            continue;
        }
        let Some(call_id) = message.tool_call_id.as_deref() else {
            continue;
        };
        let Some(meta) = call_meta.get(call_id) else {
            continue;
        };
        let content = message.content.as_deref().unwrap_or_default();
        if is_error_tool_result(content) {
            continue;
        }
        if let Some((path, start, end)) = &meta.read_range {
            succeeded_reads_by_path
                .entry(path.clone())
                .or_default()
                .push((meta.turn_idx, *start, *end));
        }
        for path in &meta.modified_paths {
            let entry = latest_edit_turn_by_path.entry(path.clone()).or_insert(0);
            if meta.turn_idx > *entry {
                *entry = meta.turn_idx;
            }
        }
    }

    let keep_recent = cfg.keep_recent.max(1);
    let stub_after = cfg.stub_after.max(keep_recent + 1);
    let max_chars = cfg.max_chars.max(256);

    let raw_t1_cutoff = total_turns.saturating_sub(keep_recent);
    let raw_t2_cutoff = total_turns.saturating_sub(stub_after);
    let (t1_cutoff, t2_cutoff) = match cfg.policy {
        AgingPolicy::Batched => {
            let stride = cfg.batch_stride.max(1);
            (
                (raw_t1_cutoff / stride) * stride,
                (raw_t2_cutoff / stride) * stride,
            )
        }
        AgingPolicy::Sliding | AgingPolicy::OnPressure => (raw_t1_cutoff, raw_t2_cutoff),
    };

    let mut modified_count = 0usize;
    for message in messages.iter_mut() {
        if message.role != "tool" {
            continue;
        }
        let Some(call_id) = message.tool_call_id.as_deref() else {
            continue;
        };
        let Some(meta) = call_meta.get(call_id) else {
            continue;
        };
        // Never touch anything in the current (most recent) assistant turn.
        if meta.turn_idx + 1 >= total_turns {
            continue;
        }
        let Some(content) = message.content.as_deref() else {
            continue;
        };
        if is_tiered_stubbed(content) || is_error_tool_result(content) {
            continue;
        }

        let is_stale_read = if let Some((path, start, end)) = &meta.read_range {
            let edited_later = latest_edit_turn_by_path
                .get(path)
                .is_some_and(|&edit_turn| edit_turn > meta.turn_idx);
            let reread_later = succeeded_reads_by_path.get(path).is_some_and(|reads| {
                reads.iter().any(|&(later_turn, later_start, later_end)| {
                    later_turn > meta.turn_idx && later_start <= *start && later_end >= *end
                })
            });
            edited_later || reread_later
        } else {
            false
        };

        let replacement = if is_stale_read || meta.turn_idx < t2_cutoff {
            let read_path = meta.read_range.as_ref().map(|(p, _, _)| p.as_str());
            trim_result_tier2(content, &meta.tool_name, read_path, is_stale_read)
        } else if meta.turn_idx < t1_cutoff {
            trim_result_tier1(content, &meta.tool_name, max_chars)
        } else {
            None
        };

        if let Some(updated) = replacement {
            message.content = Some(updated);
            modified_count += 1;
        }
    }

    modified_count
}
