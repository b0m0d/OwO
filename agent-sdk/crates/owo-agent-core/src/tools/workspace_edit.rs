//! Workspace file reading and editing tools: snapshots, conflict checks, and patch application.

use super::{resolve_session_path, snapshot_key, Tool, ToolContext, ToolSpec};
use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use owo_agent_kernel::required_string;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub(crate) fn tool_edit_enhanced_enabled() -> bool {
    std::env::var("OWO_TOOL_EDIT_ENHANCED")
        .ok()
        .is_some_and(|raw| {
            matches!(
                raw.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
}

pub(crate) fn tool_read_enhanced_enabled() -> bool {
    std::env::var("OWO_TOOL_READ_ENHANCED")
        .ok()
        .is_some_and(|raw| {
            matches!(
                raw.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
}

/// Opt-in atomic edit rollback + bounded fresh line-numbered context on failed edits
/// (`OWO_AGENT_EDIT_FRESH_CONTEXT=on|off|1|0|true|false|yes|no`, default `false`).
pub(crate) fn edit_fresh_context_enabled() -> bool {
    std::env::var("OWO_AGENT_EDIT_FRESH_CONTEXT")
        .ok()
        .is_some_and(|raw| {
            matches!(
                raw.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
}

fn binary_file_read_hint(path: &str, size_bytes: usize) -> String {
    let ext = Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let suggestion = match ext.as_str() {
        "xlsx" | "xls" | "xlsm" => {
            "电子表格文件请使用 run_command 运行 Python (openpyxl / pandas) 读取目标工作表与单元格"
        }
        "pptx" | "ppt" => {
            "演示文稿请使用 run_command 运行 Python (python-pptx / zipfile) 提取目标幻灯片文本与结构，避免把原始 XML 全量打印到 stdout"
        }
        "docx" | "doc" => {
            "Word 文档请使用 run_command 运行 Python (python-docx / zipfile) 提取段落与表格"
        }
        "pdf" => "PDF 文档请使用 run_command 运行 Python (pypdf / pdfplumber) 或 pdftotext 提取文本",
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" => {
            "图片文件请使用 read_image 或脚本检查尺寸/元数据"
        }
        "zip" | "tar" | "gz" | "bz2" | "xz" => "压缩包请使用脚本列出条目后再定向解压读取",
        _ => "二进制文件不能直接用 read_file 按 UTF-8 读取，请使用脚本检查所需字段或元数据",
    };
    let ext_label = if ext.is_empty() {
        "无扩展名".to_string()
    } else {
        format!(".{ext}")
    };
    format!(
        "读取 {path} 失败：文件不是有效 UTF-8 文本（大小 {size_bytes} 字节，类型 {ext_label}）。建议：{suggestion}"
    )
}

fn read_directory_fallback(path: &str, abs: &Path) -> Result<Value, String> {
    let mut entries: Vec<String> = std::fs::read_dir(abs)
        .map_err(|e| format!("读取目录 {path} 失败：{e}"))?
        .flatten()
        .map(|entry| {
            let mut name = entry.file_name().to_string_lossy().into_owned();
            if entry.file_type().ok().is_some_and(|ft| ft.is_dir()) {
                name.push('/');
            }
            name
        })
        .collect();
    entries.sort();
    const MAX_DIR_ENTRIES: usize = 100;
    let total = entries.len();
    let truncated = total > MAX_DIR_ENTRIES;
    entries.truncate(MAX_DIR_ENTRIES);
    Ok(json!({
        "path": path,
        "is_directory": true,
        "entries": entries,
        "total_entries": total,
        "truncated": truncated,
        "hint": "目标路径是目录，已返回目录条目；可用 list_dir 或 read_file 指定具体文件",
    }))
}

pub(super) struct ReadFileTool;

#[async_trait]
impl Tool for ReadFileTool {
    fn spec(&self) -> ToolSpec {
        let enhanced = tool_read_enhanced_enabled();
        let number_desc = if enhanced {
            "是否输出行号（默认 true）"
        } else {
            "是否输出行号（默认 false）"
        };
        let input_schema = if enhanced {
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "offset": { "type": "integer", "description": "起始行（1-based，默认 1）" },
                    "limit": { "type": "integer", "description": "读取行数（默认 400，上限 2000）" },
                    "number": { "type": "boolean", "description": number_desc },
                    "force": { "type": "boolean", "description": "可选：强制返回完整内容（跳过去重缓存）" }
                },
                "required": ["path"]
            })
        } else {
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "offset": { "type": "integer", "description": "起始行（1-based，默认 1）" },
                    "limit": { "type": "integer", "description": "读取行数（默认 400，上限 2000）" },
                    "number": { "type": "boolean", "description": number_desc }
                },
                "required": ["path"]
            })
        };
        ToolSpec {
            name: "read_file".into(),
            description: "读取工作区内的文本文件（支持 offset/limit 分页与行号，默认 400 行）"
                .into(),
            input_schema,
            effect: None,
        }
    }

    async fn run(&self, ctx: &mut ToolContext<'_>, args: Value) -> Result<Value, String> {
        let enhanced = tool_read_enhanced_enabled();
        let path = required_string(&args, "path")?;
        let offset = args
            .get("offset")
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .max(1) as usize;
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(400)
            .clamp(1, 2000) as usize;
        let number = args
            .get("number")
            .and_then(Value::as_bool)
            .unwrap_or(enhanced);
        let abs = resolve_session_path(ctx, &path)?;
        if enhanced && abs.is_dir() {
            return read_directory_fallback(&path, &abs);
        }
        let raw_bytes = tokio::fs::read(&abs)
            .await
            .map_err(|e| format!("读取 {path} 失败：{e}"))?;
        let size_bytes = raw_bytes.len();
        let sha256 = crate::CasStore::hash_of(&raw_bytes);
        let raw = String::from_utf8(raw_bytes).map_err(|e| {
            if enhanced {
                binary_file_read_hint(&path, size_bytes)
            } else {
                format!("读取 {path} 失败：文件不是有效 UTF-8：{e}")
            }
        })?;
        let total_lines = raw.lines().count();
        let start = offset.min(total_lines.saturating_add(1));
        let selected: Vec<&str> = raw.lines().skip(start - 1).take(limit).collect();
        let end_line = start + selected.len().saturating_sub(1);
        let truncated = end_line < total_lines;
        let content = if number {
            selected
                .iter()
                .enumerate()
                .map(|(index, line)| format!("{:>5}\t{line}", start + index))
                .collect::<Vec<_>>()
                .join("\n")
        } else {
            selected.join("\n")
        };
        Ok(json!({
            "path": path,
            "content": content,
            "start_line": start,
            "end_line": end_line,
            "total_lines": total_lines,
            "truncated": truncated,
            "bytes": content.len(),
            "sha256": format!("sha256:{sha256}"),
        }))
    }
}

pub(super) struct WriteFileTool;

#[async_trait]
impl Tool for WriteFileTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "write_file".into(),
            description: "写入工作区内的文件（自动快照，可 diff/revert）".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["path", "content"]
            }),
            effect: None,
        }
    }

    async fn run(&self, ctx: &mut ToolContext<'_>, args: Value) -> Result<Value, String> {
        let path = required_string(&args, "path")?;
        let content = required_string(&args, "content")?;
        let abs = resolve_session_path(ctx, &path)?;
        write_file_body(ctx, &path, &abs, &content).await
    }
}

/// 写入执行体（[`WriteFileTool`] / [`WhitelistWriteFileTool`] 共享）：
/// 首写快照；后续写入先校验上次 Agent 写入哈希，避免覆盖 Agent 运行期间的外部修改。
pub(super) async fn write_file_body(
    ctx: &mut ToolContext<'_>,
    path: &str,
    abs: &Path,
    content: &str,
) -> Result<Value, String> {
    let key = snapshot_key(abs);
    if let Some(snapshot) = ctx.session.snapshots.get(&key) {
        let current = match tokio::fs::read(abs).await {
            Ok(bytes) => Some(bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(format!("写入前读取 {path} 失败：{error}")),
        };
        let matches_expected = if let Some(expected) = snapshot.expected_after_sha256.as_deref() {
            current
                .as_deref()
                .is_some_and(|bytes| crate::CasStore::hash_of(bytes) == expected)
        } else {
            let original = match snapshot.original_b64.as_deref() {
                Some(encoded) => Some(
                    BASE64
                        .decode(encoded)
                        .map_err(|error| format!("快照解码失败：{error}"))?,
                ),
                None => None,
            };
            current == original
        };
        if !matches_expected {
            return Err(format!(
                "写入冲突：{path} 在 Agent 上次记录的文件状态后再次变化，已拒绝覆盖"
            ));
        }
    } else {
        let original = match tokio::fs::read(abs).await {
            Ok(bytes) => Some(BASE64.encode(bytes)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(format!("写入前快照 {path} 失败：{error}")),
        };
        ctx.session.snapshots.insert(
            key.clone(),
            crate::session::SnapshotEntry {
                original_b64: original,
                expected_after_sha256: None,
                turn: ctx.session.messages.len(),
            },
        );
    }
    if let Some(parent) = abs.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("创建目录失败：{e}"))?;
    }
    tokio::fs::write(abs, content.as_bytes())
        .await
        .map_err(|e| format!("写入 {path} 失败：{e}"))?;
    if let Some(snapshot) = ctx.session.snapshots.get_mut(&key) {
        snapshot.expected_after_sha256 = Some(crate::CasStore::hash_of(content.as_bytes()));
    }
    Ok(json!({
        "path": path,
        "written": true,
        "bytes": content.len(),
    }))
}

/// 编辑片段匹配：优先精确；未命中时容忍 CRLF/LF 行尾差异（变体必须真实存在）。
/// 返回（实际用于替换的片段，命中次数）；0 = 未找到。
///
/// 真实模型实测：Windows 工作区文件是 CRLF，模型按 LF 提供片段 → 精确匹配失败、
/// 白白消耗一个修复回合。这里只在"换行符差异"上容忍，其余空白仍要求一致。
pub(super) fn match_edit_fragment(original: &str, old_string: &str) -> (String, usize) {
    let exact = original.matches(old_string).count();
    if exact > 0 {
        return (old_string.to_string(), exact);
    }
    for candidate in [
        old_string.replace("\r\n", "\n"),
        old_string.replace('\n', "\r\n"),
    ] {
        if candidate == old_string {
            continue;
        }
        let count = original.matches(candidate.as_str()).count();
        if count > 0 {
            return (candidate, count);
        }
    }
    (old_string.to_string(), 0)
}

/// 让 new_string 沿用匹配片段的行尾风格，避免编辑后文件混合 CRLF/LF。
pub(super) fn align_new_lines(matched_old: &str, new_string: &str) -> String {
    if matched_old.contains("\r\n") && !new_string.contains('\r') {
        new_string.replace('\n', "\r\n")
    } else if !matched_old.contains('\r') && new_string.contains("\r\n") {
        new_string.replace("\r\n", "\n")
    } else {
        new_string.to_string()
    }
}

/// 1-based line numbers where `needle` starts inside `text` (up to `max_hits`).
fn match_start_line_numbers(text: &str, needle: &str, max_hits: usize) -> Vec<usize> {
    if needle.is_empty() {
        return Vec::new();
    }
    text.match_indices(needle)
        .take(max_hits)
        .map(|(byte_idx, _)| text[..byte_idx].bytes().filter(|&b| b == b'\n').count() + 1)
        .collect()
}

/// Format 1-based numbered snippet `[start_line - radius ..= end_line + radius]` around an edit.
fn format_numbered_snippet(
    content: &str,
    start_line: usize,
    end_line: usize,
    radius: usize,
) -> String {
    let lines: Vec<&str> = content.lines().collect();
    if lines.is_empty() {
        return String::new();
    }
    let from = start_line.saturating_sub(radius).max(1);
    let to = end_line.saturating_add(radius).min(lines.len());
    if from > to {
        return String::new();
    }
    lines[from - 1..to]
        .iter()
        .enumerate()
        .map(|(idx, line)| format!("{:>5}\t{line}", from + idx))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Locate the closest matching line in `content` for a failed search fragment (for diagnostics).
fn find_nearest_line_hint(content: &str, query_lines: &[&str]) -> Option<String> {
    let target = query_lines
        .iter()
        .map(|s| s.trim())
        .filter(|s| s.len() >= 3)
        .max_by_key(|s| s.len())
        .or_else(|| query_lines.iter().map(|s| s.trim()).find(|s| !s.is_empty()))?;
    let lines: Vec<&str> = content.lines().collect();
    if lines.is_empty() {
        return None;
    }
    let target_tokens: std::collections::HashSet<&str> = target
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|t| t.len() >= 2)
        .collect();
    let mut best: Option<(usize, usize)> = None; // (score, 0-based index)
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let score = if trimmed == target {
            10_000
        } else if trimmed.contains(target) || target.contains(trimmed) {
            5_000 + trimmed.len().min(target.len())
        } else if !target_tokens.is_empty() {
            let line_tokens: std::collections::HashSet<&str> = trimmed
                .split(|c: char| !c.is_alphanumeric() && c != '_')
                .filter(|t| t.len() >= 2)
                .collect();
            let overlap = target_tokens.intersection(&line_tokens).count();
            if overlap > 0 {
                overlap * 100
            } else {
                0
            }
        } else {
            0
        };
        if score > 0 && best.is_none_or(|(best_score, _)| score > best_score) {
            best = Some((score, idx));
        }
    }
    let (_, idx) = best?;
    let line_no = idx + 1;
    let snippet = format_numbered_snippet(content, line_no, line_no, 2);
    Some(format!("可能接近第 {line_no} 行：\n{snippet}"))
}

const FRESH_CONTEXT_RADIUS: usize = 4;
const FRESH_CONTEXT_MAX_CHARS_PER_EDIT: usize = 1_200;
const FRESH_CONTEXT_MAX_TOTAL_CHARS: usize = 3_600;

fn bound_fresh_snippet(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let prefix: String = text.chars().take(max_chars).collect();
    format!("{prefix}\n…（上下文已截断）")
}

fn nearest_anchor_above(lines: &[&str], zero_based_idx: usize) -> Option<String> {
    let start = zero_based_idx.saturating_sub(40);
    for idx in (start..=zero_based_idx.min(lines.len().saturating_sub(1))).rev() {
        let trimmed = lines[idx].trim();
        let is_anchor = [
            "fn ",
            "pub fn ",
            "async fn ",
            "pub async fn ",
            "struct ",
            "pub struct ",
            "enum ",
            "pub enum ",
            "impl ",
            "impl<",
            "trait ",
            "def ",
            "async def ",
            "class ",
            "function ",
            "export ",
            "func ",
            "# ",
            "## ",
        ]
        .iter()
        .any(|prefix| trimmed.starts_with(prefix));
        if is_anchor {
            let short: String = trimmed.chars().take(80).collect();
            return Some(short);
        }
    }
    None
}

fn best_matching_line_index(content: &str, query_lines: &[&str]) -> Option<usize> {
    let lines: Vec<&str> = content.lines().collect();
    if lines.is_empty() {
        return None;
    }
    let non_empty_queries: Vec<&str> = query_lines
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if non_empty_queries.is_empty() {
        return Some(0);
    }
    let primary_target = non_empty_queries
        .iter()
        .copied()
        .filter(|s| s.len() >= 3)
        .max_by_key(|s| s.len())
        .unwrap_or(non_empty_queries[0]);
    let target_tokens: std::collections::HashSet<&str> = non_empty_queries
        .iter()
        .flat_map(|q| q.split(|c: char| !c.is_alphanumeric() && c != '_'))
        .filter(|t| t.len() >= 2)
        .collect();

    let mut best: Option<(usize, usize)> = None;
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut score = if trimmed == primary_target {
            10_000
        } else if trimmed.contains(primary_target) || primary_target.contains(trimmed) {
            5_000 + trimmed.len().min(primary_target.len())
        } else {
            0
        };
        if score == 0 && !target_tokens.is_empty() {
            let line_tokens: std::collections::HashSet<&str> = trimmed
                .split(|c: char| !c.is_alphanumeric() && c != '_')
                .filter(|t| t.len() >= 2)
                .collect();
            let overlap = target_tokens.intersection(&line_tokens).count();
            if overlap > 0 {
                score = overlap * 100;
            }
        }
        if score > 0 && best.is_none_or(|(best_score, _)| score > best_score) {
            best = Some((score, idx));
        }
    }
    Some(best.map(|(_, idx)| idx).unwrap_or(0))
}

fn build_fresh_context_for_missing(content: &str, query_lines: &[&str]) -> String {
    let lines: Vec<&str> = content.lines().collect();
    if lines.is_empty() {
        return "（当前文件为空）".to_string();
    }
    let best_idx = best_matching_line_index(content, query_lines).unwrap_or(0);
    let line_no = best_idx + 1;
    let anchor = nearest_anchor_above(&lines, best_idx)
        .map(|a| format!(" @@ {a}"))
        .unwrap_or_default();
    let snippet = format_numbered_snippet(content, line_no, line_no, FRESH_CONTEXT_RADIUS);
    bound_fresh_snippet(
        &format!(
            "当前文件上下文（最接近第 {line_no}/{} 行{anchor}）：\n{snippet}",
            lines.len()
        ),
        FRESH_CONTEXT_MAX_CHARS_PER_EDIT,
    )
}

fn build_fresh_context_for_ambiguous(content: &str, hit_lines: &[usize]) -> String {
    let mut sections = Vec::new();
    for &line_no in hit_lines.iter().take(3) {
        let snippet = format_numbered_snippet(content, line_no, line_no, 2);
        sections.push(format!("匹配位置（第 {line_no} 行附近）：\n{snippet}"));
    }
    bound_fresh_snippet(&sections.join("\n---\n"), FRESH_CONTEXT_MAX_CHARS_PER_EDIT)
}

fn join_bounded_failure_reports(reports: &[String]) -> String {
    let mut out = String::new();
    let mut used = 0usize;
    for (idx, report) in reports.iter().enumerate() {
        let sep = if idx == 0 { "" } else { "\n\n" };
        let len = report.chars().count();
        if used + len > FRESH_CONTEXT_MAX_TOTAL_CHARS && idx > 0 {
            let remaining = reports.len() - idx;
            out.push_str(&format!("\n\n…（其余 {remaining} 处失败上下文已省略）"));
            break;
        }
        out.push_str(sep);
        out.push_str(&bound_fresh_snippet(
            report,
            FRESH_CONTEXT_MAX_TOTAL_CHARS.saturating_sub(used).max(256),
        ));
        used = out.chars().count();
    }
    out
}

/// `edit_file`：精确替换（`old_string` 必须唯一命中，除非 `replace_all`）。
/// 复用 [`write_file_body`] 的快照/冲突校验，可 diff/revert。
pub(super) struct EditFileTool;

#[async_trait]
impl Tool for EditFileTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "edit_file".into(),
            description: "精确替换文件片段（old_string → new_string；默认要求唯一命中，replace_all=true 替换全部）".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "old_string": { "type": "string" },
                    "new_string": { "type": "string" },
                    "replace_all": { "type": "boolean" }
                },
                "required": ["path", "old_string", "new_string"]
            }),
            effect: None,
        }
    }

    async fn run(&self, ctx: &mut ToolContext<'_>, args: Value) -> Result<Value, String> {
        let enhanced = tool_edit_enhanced_enabled();
        let fresh_ctx = edit_fresh_context_enabled();
        let path = required_string(&args, "path")?;
        let old_string = required_string(&args, "old_string")?;
        let new_string = required_string(&args, "new_string")?;
        let replace_all = args
            .get("replace_all")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if old_string.is_empty() {
            return Err("old_string 不能为空（新增内容请用 write_file / apply_patch）".to_string());
        }
        let abs = resolve_session_path(ctx, &path)?;
        let original = tokio::fs::read_to_string(&abs)
            .await
            .map_err(|e| format!("读取 {path} 失败：{e}"))?;
        let (matched_old, occurrences) = match_edit_fragment(&original, &old_string);
        if occurrences == 0 {
            if fresh_ctx {
                let query_lines: Vec<&str> = old_string.lines().collect();
                let ctx_block = build_fresh_context_for_missing(&original, &query_lines);
                return Err(format!(
                    "未找到 old_string（{path}）：文件未修改。以下为当前最新上下文，请直接修正后重试，无需重新 read_file：\n{ctx_block}"
                ));
            }
            if enhanced {
                let query_lines: Vec<&str> = old_string.lines().collect();
                let hint = find_nearest_line_hint(&original, &query_lines)
                    .map(|h| format!("\n{h}"))
                    .unwrap_or_default();
                return Err(format!(
                    "未找到 old_string（{path}）：请确认空白/缩进与文件一致；可先 read_file 复制原文{hint}"
                ));
            }
            return Err(format!(
                "未找到 old_string（{path}）：请确认空白/缩进与文件一致；文件行尾可能是 CRLF，可先 read_file 复制原文"
            ));
        }
        if occurrences > 1 && !replace_all {
            if fresh_ctx {
                let hit_lines = match_start_line_numbers(&original, &matched_old, 10);
                let ctx_block = build_fresh_context_for_ambiguous(&original, &hit_lines);
                return Err(format!(
                    "old_string 命中 {occurrences} 处（不唯一，起始行号：{hit_lines:?}）：文件未修改。请扩大上下文或设置 replace_all=true，无需重新 read_file：\n{ctx_block}"
                ));
            }
            if enhanced {
                let hit_lines = match_start_line_numbers(&original, &matched_old, 10);
                return Err(format!(
                    "old_string 命中 {occurrences} 处（不唯一，起始行号：{hit_lines:?}）：请扩大上下文或设置 replace_all=true"
                ));
            }
            return Err(format!(
                "old_string 命中 {occurrences} 处（不唯一）：请扩大上下文或设置 replace_all=true"
            ));
        }
        let first_hit_line = if enhanced {
            match_start_line_numbers(&original, &matched_old, 1)
                .first()
                .copied()
                .unwrap_or(1)
        } else {
            1
        };
        let matched_new = align_new_lines(&matched_old, &new_string);
        let updated = if replace_all {
            original.replace(matched_old.as_str(), matched_new.as_str())
        } else {
            original.replacen(matched_old.as_str(), matched_new.as_str(), 1)
        };
        write_file_body(ctx, &path, &abs, &updated).await?;
        let mut resp = json!({
            "path": path,
            "replaced": if replace_all { occurrences } else { 1 },
            "replace_all": replace_all,
        });
        if enhanced {
            let new_line_count = matched_new.lines().count().max(1);
            let end_line = first_hit_line + new_line_count.saturating_sub(1);
            resp["snippet"] = json!(format_numbered_snippet(
                &updated,
                first_hit_line,
                end_line,
                4
            ));
        }
        Ok(resp)
    }
}

/// 对同一文件做多处精准替换（取优合并自远端 engine）：一次调用替代多次
/// `edit_file`，省回合。原子性：任一处失败则整批不落盘。
pub(super) struct MultiEditTool;

#[async_trait]
impl Tool for MultiEditTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "multi_edit".into(),
            description: "对同一文件做多处精准替换（一次调用替代多次 edit_file，省回合）。edits 按顺序应用——后面替换的 old_string 要匹配前面替换后的内容。原子性：任一处失败则整批不生效。old_string 必须先 read_file 确认且唯一（或设 replace_all）。自动快照，可 diff/revert。".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "文件路径" },
                    "edits": {
                        "type": "array",
                        "description": "替换列表（按顺序应用，上限 20 个）",
                        "items": {
                            "type": "object",
                            "properties": {
                                "old_string": { "type": "string", "description": "要替换的原文（必须唯一、含缩进）" },
                                "new_string": { "type": "string", "description": "替换后的内容" },
                                "replace_all": { "type": "boolean", "description": "替换该片段的全部出现位置（默认 false）" }
                            },
                            "required": ["old_string", "new_string"]
                        }
                    }
                },
                "required": ["path", "edits"]
            }),
            effect: None,
        }
    }

    async fn run(&self, ctx: &mut ToolContext<'_>, args: Value) -> Result<Value, String> {
        let path = required_string(&args, "path")?;
        let raw_edits = args
            .get("edits")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if raw_edits.is_empty() {
            return Err("edits 不能为空".to_string());
        }
        if raw_edits.len() > 20 {
            return Err(format!(
                "edits 过多（{} 个 > 20）。请拆分为多次 multi_edit 调用",
                raw_edits.len()
            ));
        }
        // 预解析全部替换项（先整体校验参数，再动文件）。
        let mut planned: Vec<(String, String, bool)> = Vec::with_capacity(raw_edits.len());
        for (index, edit) in raw_edits.iter().enumerate() {
            let old_string = edit
                .get("old_string")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("edits[{index}] 缺少 old_string"))?
                .to_string();
            let new_string = edit
                .get("new_string")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("edits[{index}] 缺少 new_string"))?
                .to_string();
            if old_string.is_empty() {
                return Err(format!("edits[{index}] 的 old_string 不能为空"));
            }
            let replace_all = edit
                .get("replace_all")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            planned.push((old_string, new_string, replace_all));
        }

        let abs = resolve_session_path(ctx, &path)?;
        if !abs.is_file() {
            return Err(format!("{path} 不存在（新建文件请用 write_file）"));
        }
        let mut content = tokio::fs::read_to_string(&abs)
            .await
            .map_err(|e| format!("读取 {path} 失败（仅支持 UTF-8 文本）：{e}"))?;

        // 内存中顺序应用；任一处失败立即返回，原文件不受影响。
        let enhanced = tool_edit_enhanced_enabled();
        let fresh_ctx = edit_fresh_context_enabled();
        let disk_content = if fresh_ctx {
            Some(content.clone())
        } else {
            None
        };
        let mut fresh_failures: Vec<String> = Vec::new();
        let mut last_edit_span: Option<(usize, usize)> = None;
        for (index, (old_string, new_string, replace_all)) in planned.iter().enumerate() {
            let search_base = if fresh_failures.is_empty() {
                content.as_str()
            } else {
                disk_content.as_deref().unwrap_or(content.as_str())
            };
            let (matched_old, occurrences) = match_edit_fragment(search_base, old_string);
            if occurrences == 0 {
                if fresh_ctx {
                    let query_lines: Vec<&str> = old_string.lines().collect();
                    let ctx_block = build_fresh_context_for_missing(
                        disk_content.as_deref().unwrap_or(search_base),
                        &query_lines,
                    );
                    fresh_failures.push(format!(
                        "[edits[{index}]（第 {}/{} 处）] 未找到 old_string：\n{ctx_block}",
                        index + 1,
                        planned.len()
                    ));
                    continue;
                }
                if enhanced {
                    let query_lines: Vec<&str> = old_string.lines().collect();
                    let hint = find_nearest_line_hint(&content, &query_lines)
                        .map(|h| format!("\n{h}"))
                        .unwrap_or_default();
                    return Err(format!(
                        "第 {}/{} 处替换失败：未找到 old_string（前面的替换可能已改变上下文）。整批未应用，请 read_file 后重试{hint}",
                        index + 1,
                        planned.len()
                    ));
                }
                return Err(format!(
                    "第 {}/{} 处替换失败：未找到 old_string（前面的替换可能已改变上下文）。整批未应用，请 read_file 后重试",
                    index + 1,
                    planned.len()
                ));
            }
            if occurrences > 1 && !replace_all {
                if fresh_ctx {
                    let hit_lines = match_start_line_numbers(search_base, &matched_old, 10);
                    let ctx_block = build_fresh_context_for_ambiguous(
                        disk_content.as_deref().unwrap_or(search_base),
                        &hit_lines,
                    );
                    fresh_failures.push(format!(
                        "[edits[{index}]（第 {}/{} 处）] old_string 命中 {occurrences} 处（不唯一，起始行号：{hit_lines:?}）：\n{ctx_block}",
                        index + 1,
                        planned.len()
                    ));
                    continue;
                }
                if enhanced {
                    let hit_lines = match_start_line_numbers(&content, &matched_old, 10);
                    return Err(format!(
                        "第 {}/{} 处替换失败：old_string 出现 {occurrences} 次（起始行号：{hit_lines:?}）。请扩大上下文使其唯一或设 replace_all。整批未应用",
                        index + 1,
                        planned.len()
                    ));
                }
                return Err(format!(
                    "第 {}/{} 处替换失败：old_string 出现 {occurrences} 次。请扩大上下文使其唯一或设 replace_all。整批未应用",
                    index + 1,
                    planned.len()
                ));
            }
            if !fresh_failures.is_empty() {
                continue;
            }
            let first_hit_line = if enhanced {
                match_start_line_numbers(&content, &matched_old, 1)
                    .first()
                    .copied()
                    .unwrap_or(1)
            } else {
                1
            };
            let matched_new = align_new_lines(&matched_old, new_string);
            content = if *replace_all {
                content.replace(matched_old.as_str(), matched_new.as_str())
            } else {
                content.replacen(matched_old.as_str(), matched_new.as_str(), 1)
            };
            if enhanced {
                let new_line_count = matched_new.lines().count().max(1);
                last_edit_span = Some((
                    first_hit_line,
                    first_hit_line + new_line_count.saturating_sub(1),
                ));
            }
        }

        if !fresh_failures.is_empty() {
            let details = join_bounded_failure_reports(&fresh_failures);
            return Err(format!(
                "multi_edit（{path}）整批已回滚（未写入磁盘），共 {}/{} 处替换失败。以下为各失败位置的当前最新上下文，请直接据此修正后重试，无需重新 read_file：\n{details}",
                fresh_failures.len(),
                planned.len()
            ));
        }

        write_file_body(ctx, &path, &abs, &content).await?;
        let mut resp = json!({
            "path": path,
            "applied": planned.len(),
            "bytes_after": content.len(),
        });
        if let Some((start_line, end_line)) = last_edit_span {
            resp["snippet"] = json!(format_numbered_snippet(&content, start_line, end_line, 4));
        }
        Ok(resp)
    }
}

/// 补丁段落：`old_lines`（上下文 + `-`）→ `new_lines`（上下文 + `+`）。
#[allow(dead_code)]
pub(super) struct PatchHunk {
    pub(super) old_lines: Vec<String>,
    pub(super) new_lines: Vec<String>,
}

/// 单个文件补丁操作。
#[allow(dead_code)]
pub(super) enum PatchOp {
    Add { path: String, content: String },
    Delete { path: String },
    Update { path: String, hunks: Vec<PatchHunk> },
}

pub(super) fn patch_op_path(op: &PatchOp) -> &str {
    match op {
        PatchOp::Add { path, .. } | PatchOp::Delete { path } | PatchOp::Update { path, .. } => path,
    }
}

struct ParsedPatchHunk {
    old_lines: Vec<String>,
    new_lines: Vec<String>,
    anchor: Option<String>,
}

enum ParsedPatchOp {
    Add {
        path: String,
        content: String,
    },
    Delete {
        path: String,
    },
    Update {
        path: String,
        hunks: Vec<ParsedPatchHunk>,
    },
}

fn parsed_patch_op_path(op: &ParsedPatchOp) -> &str {
    match op {
        ParsedPatchOp::Add { path, .. }
        | ParsedPatchOp::Delete { path }
        | ParsedPatchOp::Update { path, .. } => path,
    }
}

fn extract_hunk_anchor(line: &str) -> Option<String> {
    let rest = line.strip_prefix("@@")?;
    // Support both Codex style `@@ def foo` and unified diff `@@ -10,5 +10,6 @@ def foo`.
    let candidate = if let Some((_, after_close)) = rest.split_once("@@") {
        after_close.trim()
    } else {
        rest.trim()
    };
    if candidate.is_empty() {
        None
    } else {
        Some(candidate.to_string())
    }
}

fn parse_patch_detailed(patch: &str, enhanced: bool) -> Result<Vec<ParsedPatchOp>, String> {
    struct HunkBuilder {
        old: Vec<String>,
        new: Vec<String>,
        anchor: Option<String>,
        pending_blank_lines: usize,
    }

    impl HunkBuilder {
        fn new(anchor: Option<String>) -> Self {
            Self {
                old: Vec::new(),
                new: Vec::new(),
                anchor,
                pending_blank_lines: 0,
            }
        }

        fn flush_blanks(&mut self) {
            for _ in 0..self.pending_blank_lines {
                self.old.push(String::new());
                self.new.push(String::new());
            }
            self.pending_blank_lines = 0;
        }
    }

    fn close(
        current: &mut Option<ParsedPatchOp>,
        hunk: &mut Option<HunkBuilder>,
        ops: &mut Vec<ParsedPatchOp>,
    ) -> Result<(), String> {
        if let Some(builder) = hunk.take() {
            // Trailing unprefixed blank lines before @@ or *** End Patch are separators, not hunk body.
            if builder.old == builder.new {
                return Err("补丁段落没有实际变化（- / + 内容相同）".to_string());
            }
            match current.as_mut() {
                Some(ParsedPatchOp::Update { hunks, .. }) => {
                    hunks.push(ParsedPatchHunk {
                        old_lines: builder.old,
                        new_lines: builder.new,
                        anchor: builder.anchor,
                    });
                }
                _ => return Err("@@ 段落只能出现在 Update File 下".to_string()),
            }
        }
        if let Some(op) = current.take() {
            if let ParsedPatchOp::Update { hunks, .. } = &op {
                if hunks.is_empty() {
                    return Err("Update File 缺少 @@ 段落".to_string());
                }
            }
            ops.push(op);
        }
        Ok(())
    }

    let mut ops: Vec<ParsedPatchOp> = Vec::new();
    let mut current: Option<ParsedPatchOp> = None;
    let mut hunk: Option<HunkBuilder> = None;
    for line in patch.lines() {
        if line.starts_with("*** Begin Patch") || line.starts_with("*** End Patch") {
            continue;
        }
        if let Some(path) = line.strip_prefix("*** Add File: ") {
            close(&mut current, &mut hunk, &mut ops)?;
            current = Some(ParsedPatchOp::Add {
                path: path.trim().to_string(),
                content: String::new(),
            });
            continue;
        }
        if let Some(path) = line.strip_prefix("*** Delete File: ") {
            close(&mut current, &mut hunk, &mut ops)?;
            current = Some(ParsedPatchOp::Delete {
                path: path.trim().to_string(),
            });
            continue;
        }
        if let Some(path) = line.strip_prefix("*** Update File: ") {
            close(&mut current, &mut hunk, &mut ops)?;
            current = Some(ParsedPatchOp::Update {
                path: path.trim().to_string(),
                hunks: Vec::new(),
            });
            continue;
        }
        let Some(op) = current.as_mut() else {
            if line.trim().is_empty() {
                continue;
            }
            return Err(format!("补丁格式错误：行不在任何文件操作下：{line}"));
        };
        match op {
            ParsedPatchOp::Add { content, .. } => {
                if let Some(rest) = line.strip_prefix('+') {
                    content.push_str(rest);
                    content.push('\n');
                } else if !line.trim().is_empty() {
                    return Err(format!("Add File 内容行必须以 + 开头：{line}"));
                }
            }
            ParsedPatchOp::Delete { .. } => {
                if !line.trim().is_empty() {
                    return Err(format!("Delete File 后不应再有内容行：{line}"));
                }
            }
            ParsedPatchOp::Update { hunks, .. } => {
                if line.starts_with("@@") {
                    if let Some(builder) = hunk.take() {
                        if builder.old == builder.new {
                            return Err("补丁段落没有实际变化（- / + 内容相同）".to_string());
                        }
                        hunks.push(ParsedPatchHunk {
                            old_lines: builder.old,
                            new_lines: builder.new,
                            anchor: builder.anchor,
                        });
                    }
                    let anchor = if enhanced {
                        extract_hunk_anchor(line)
                    } else {
                        None
                    };
                    hunk = Some(HunkBuilder::new(anchor));
                    continue;
                }
                let Some(builder) = hunk.as_mut() else {
                    if line.trim().is_empty() {
                        continue;
                    }
                    return Err(format!("Update File 内容必须位于 @@ 段落内：{line}"));
                };
                if let Some(rest) = line.strip_prefix('-') {
                    builder.flush_blanks();
                    builder.old.push(rest.to_string());
                } else if let Some(rest) = line.strip_prefix('+') {
                    builder.flush_blanks();
                    builder.new.push(rest.to_string());
                } else if let Some(rest) = line.strip_prefix(' ') {
                    builder.flush_blanks();
                    builder.old.push(rest.to_string());
                    builder.new.push(rest.to_string());
                } else if line.is_empty() {
                    if enhanced && (!builder.old.is_empty() || !builder.new.is_empty()) {
                        builder.pending_blank_lines += 1;
                    }
                } else if !line.trim().is_empty() {
                    return Err(format!("补丁行必须以 + / - / 空格 开头：{line}"));
                }
            }
        }
    }
    close(&mut current, &mut hunk, &mut ops)?;
    if ops.is_empty() {
        return Err("补丁为空".to_string());
    }
    Ok(ops)
}

/// 解析 Codex 风格补丁：`*** Add/Update/Delete File:` + `@@` 段落 + `+`/`-`/空格 行。
pub(super) fn parse_patch(patch: &str) -> Result<Vec<PatchOp>, String> {
    let parsed = parse_patch_detailed(patch, tool_edit_enhanced_enabled())?;
    Ok(parsed
        .into_iter()
        .map(|op| match op {
            ParsedPatchOp::Add { path, content } => PatchOp::Add { path, content },
            ParsedPatchOp::Delete { path } => PatchOp::Delete { path },
            ParsedPatchOp::Update { path, hunks } => PatchOp::Update {
                path,
                hunks: hunks
                    .into_iter()
                    .map(|h| PatchHunk {
                        old_lines: h.old_lines,
                        new_lines: h.new_lines,
                    })
                    .collect(),
            },
        })
        .collect())
}

fn find_hunk_matches_in_range<F>(
    lines: &[String],
    pattern: &[String],
    start: usize,
    eq: F,
) -> Vec<usize>
where
    F: Fn(&str, &str) -> bool,
{
    if pattern.is_empty() || pattern.len() > lines.len() || start > lines.len() - pattern.len() {
        return Vec::new();
    }
    let mut hits = Vec::new();
    for index in start..=lines.len() - pattern.len() {
        if lines[index..index + pattern.len()]
            .iter()
            .zip(pattern.iter())
            .all(|(a, b)| eq(a, b))
        {
            hits.push(index);
        }
    }
    hits
}

type AppliedPatch = (String, Option<(usize, usize)>);

/// 逐段应用补丁（支持可选 3 级渐进匹配与 `@@ <anchor>` 定位），返回（更新文本，首个改动行范围）。
fn apply_parsed_hunks(
    original: &str,
    hunks: &[ParsedPatchHunk],
    enhanced: bool,
) -> Result<AppliedPatch, String> {
    let mut lines: Vec<String> = original.lines().map(str::to_string).collect();
    let trailing_newline = original.ends_with('\n');
    let mut first_span: Option<(usize, usize)> = None;
    for hunk in hunks {
        if hunk.old_lines.is_empty() {
            return Err("补丁段落缺少上下文（无法定位）".to_string());
        }
        let chosen_index = if !enhanced {
            let mut found: Option<usize> = None;
            let mut matches = 0usize;
            for index in 0..=lines.len().saturating_sub(hunk.old_lines.len()) {
                if lines[index..index + hunk.old_lines.len()] == hunk.old_lines[..] {
                    matches += 1;
                    if found.is_none() {
                        found = Some(index);
                    }
                }
            }
            let Some(index) = found else {
                return Err(format!(
                    "补丁上下文未命中（首个上下文行：{:?}）",
                    hunk.old_lines.first()
                ));
            };
            if matches > 1 {
                return Err("补丁上下文命中多处（不唯一）：请扩大上下文".to_string());
            }
            index
        } else {
            let anchor_start = hunk
                .anchor
                .as_deref()
                .and_then(|anchor| lines.iter().position(|line| line.contains(anchor)))
                .unwrap_or(0);
            let search_starts: Vec<usize> = if anchor_start > 0 {
                vec![anchor_start, 0]
            } else {
                vec![0]
            };
            let mut matched_indices: Vec<usize> = Vec::new();
            'search: for start in search_starts {
                for level in 0..3 {
                    let hits = match level {
                        0 => find_hunk_matches_in_range(&lines, &hunk.old_lines, start, |a, b| {
                            a == b
                        }),
                        1 => find_hunk_matches_in_range(&lines, &hunk.old_lines, start, |a, b| {
                            a.trim_end() == b.trim_end()
                        }),
                        _ => find_hunk_matches_in_range(&lines, &hunk.old_lines, start, |a, b| {
                            a.trim() == b.trim()
                        }),
                    };
                    if !hits.is_empty() {
                        matched_indices = hits;
                        break 'search;
                    }
                }
            }
            if matched_indices.is_empty() {
                let current_text = lines.join("\n");
                let query_refs: Vec<&str> = hunk.old_lines.iter().map(String::as_str).collect();
                let hint = find_nearest_line_hint(&current_text, &query_refs)
                    .map(|h| format!("\n{h}"))
                    .unwrap_or_default();
                return Err(format!(
                    "补丁上下文未命中（首个上下文行：{:?}）{hint}",
                    hunk.old_lines.first()
                ));
            }
            if matched_indices.len() > 1 {
                let line_nos: Vec<usize> = matched_indices.iter().take(10).map(|i| i + 1).collect();
                return Err(format!(
                    "补丁上下文命中多处（不唯一，起始行号：{line_nos:?}）：请扩大上下文或补充 @@ 锚点"
                ));
            }
            matched_indices[0]
        };
        if first_span.is_none() {
            let start_line = chosen_index + 1;
            let end_line = start_line + hunk.new_lines.len().max(1).saturating_sub(1);
            first_span = Some((start_line, end_line));
        }
        lines.splice(
            chosen_index..chosen_index + hunk.old_lines.len(),
            hunk.new_lines.iter().cloned(),
        );
    }
    let mut result = lines.join("\n");
    if trailing_newline {
        result.push('\n');
    }
    Ok((result, first_span))
}

/// Apply all hunks in an `Update File` op while collecting bounded fresh context for EVERY failed
/// hunk when `OWO_AGENT_EDIT_FRESH_CONTEXT=on`. Never writes to disk.
fn apply_parsed_hunks_collecting_fresh_context(
    path: &str,
    original: &str,
    hunks: &[ParsedPatchHunk],
    enhanced: bool,
) -> Result<AppliedPatch, Vec<String>> {
    let mut lines: Vec<String> = original.lines().map(str::to_string).collect();
    let trailing_newline = original.ends_with('\n');
    let mut first_span: Option<(usize, usize)> = None;
    let mut failures: Vec<String> = Vec::new();
    for (hunk_idx, hunk) in hunks.iter().enumerate() {
        if hunk.old_lines.is_empty() {
            failures.push(format!(
                "[{path} hunk {}/{}] 补丁段落缺少上下文（无法定位）",
                hunk_idx + 1,
                hunks.len()
            ));
            continue;
        }
        let search_lines: Vec<String> = if failures.is_empty() {
            lines.clone()
        } else {
            original.lines().map(str::to_string).collect()
        };
        let matched_indices: Vec<usize> = if !enhanced {
            find_hunk_matches_in_range(&search_lines, &hunk.old_lines, 0, |a, b| a == b)
        } else {
            let anchor_start = hunk
                .anchor
                .as_deref()
                .and_then(|anchor| search_lines.iter().position(|line| line.contains(anchor)))
                .unwrap_or(0);
            let search_starts: Vec<usize> = if anchor_start > 0 {
                vec![anchor_start, 0]
            } else {
                vec![0]
            };
            let mut found = Vec::new();
            'search: for start in search_starts {
                for level in 0..3 {
                    let hits = match level {
                        0 => find_hunk_matches_in_range(
                            &search_lines,
                            &hunk.old_lines,
                            start,
                            |a, b| a == b,
                        ),
                        1 => find_hunk_matches_in_range(
                            &search_lines,
                            &hunk.old_lines,
                            start,
                            |a, b| a.trim_end() == b.trim_end(),
                        ),
                        _ => find_hunk_matches_in_range(
                            &search_lines,
                            &hunk.old_lines,
                            start,
                            |a, b| a.trim() == b.trim(),
                        ),
                    };
                    if !hits.is_empty() {
                        found = hits;
                        break 'search;
                    }
                }
            }
            found
        };
        if matched_indices.is_empty() {
            let query_refs: Vec<&str> = hunk.old_lines.iter().map(String::as_str).collect();
            let ctx_block = build_fresh_context_for_missing(original, &query_refs);
            failures.push(format!(
                "[{path} hunk {}/{}] 补丁上下文未命中（首个上下文行：{:?}）：\n{ctx_block}",
                hunk_idx + 1,
                hunks.len(),
                hunk.old_lines.first()
            ));
            continue;
        }
        if matched_indices.len() > 1 {
            let line_nos: Vec<usize> = matched_indices.iter().take(10).map(|i| i + 1).collect();
            let ctx_block = build_fresh_context_for_ambiguous(original, &line_nos);
            failures.push(format!(
                "[{path} hunk {}/{}] 补丁上下文命中多处（不唯一，起始行号：{line_nos:?}）：\n{ctx_block}",
                hunk_idx + 1,
                hunks.len()
            ));
            continue;
        }
        if !failures.is_empty() {
            continue;
        }
        let chosen_index = matched_indices[0];
        if first_span.is_none() {
            let start_line = chosen_index + 1;
            let end_line = start_line + hunk.new_lines.len().max(1).saturating_sub(1);
            first_span = Some((start_line, end_line));
        }
        lines.splice(
            chosen_index..chosen_index + hunk.old_lines.len(),
            hunk.new_lines.iter().cloned(),
        );
    }
    if !failures.is_empty() {
        return Err(failures);
    }
    let mut result = lines.join("\n");
    if trailing_newline {
        result.push('\n');
    }
    Ok((result, first_span))
}

struct CommittedFileRollback {
    snapshot_key: String,
    abs: PathBuf,
    base_bytes: Option<Vec<u8>>,
    prev_snapshot: Option<crate::session::SnapshotEntry>,
}

async fn rollback_committed_patch_files(
    ctx: &mut ToolContext<'_>,
    committed: Vec<CommittedFileRollback>,
) {
    for entry in committed.into_iter().rev() {
        match entry.base_bytes {
            Some(bytes) => {
                let _ = tokio::fs::write(&entry.abs, &bytes).await;
            }
            None => {
                let _ = tokio::fs::remove_file(&entry.abs).await;
            }
        }
        match entry.prev_snapshot {
            Some(prev) => {
                ctx.session.snapshots.insert(entry.snapshot_key, prev);
            }
            None => {
                ctx.session.snapshots.remove(&entry.snapshot_key);
            }
        }
    }
}

/// 逐段应用补丁：每段上下文必须**唯一命中**，否则报错（不改文件）。
#[allow(dead_code)]
pub(super) fn apply_hunks(original: &str, hunks: &[PatchHunk]) -> Result<String, String> {
    let parsed: Vec<ParsedPatchHunk> = hunks
        .iter()
        .map(|h| ParsedPatchHunk {
            old_lines: h.old_lines.clone(),
            new_lines: h.new_lines.clone(),
            anchor: None,
        })
        .collect();
    let (updated, _) = apply_parsed_hunks(original, &parsed, tool_edit_enhanced_enabled())?;
    Ok(updated)
}

/// `apply_patch`：先校验整组补丁，再逐文件写入；写入走快照可 diff/revert。
pub(super) struct ApplyPatchTool;

#[async_trait]
impl Tool for ApplyPatchTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "apply_patch".into(),
            description:
                "应用多文件补丁；可传 expected_hashes 做并发修改保护，成功后返回每个文件的哈希收据"
                    .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "patch": { "type": "string" },
                    "expected_hashes": {
                        "type": "object",
                        "description": "可选并发保护；按补丁中的相对路径提供全部文件的基线，Add 用 absent，Update/Delete 用 sha256:<hex>",
                        "additionalProperties": { "type": "string" }
                    }
                },
                "required": ["patch"]
            }),
            effect: None,
        }
    }

    async fn run(&self, ctx: &mut ToolContext<'_>, args: Value) -> Result<Value, String> {
        let enhanced = tool_edit_enhanced_enabled();
        let fresh_ctx = edit_fresh_context_enabled();
        let patch = required_string(&args, "patch")?;
        let ops = parse_patch_detailed(&patch, enhanced)?;
        let expected_hashes = match args.get("expected_hashes") {
            None => None,
            Some(Value::Object(values)) => Some(values),
            Some(_) => return Err("expected_hashes 必须是对象".to_string()),
        };
        let mut seen = std::collections::HashSet::new();
        let mut prepared: Vec<(
            String,
            PathBuf,
            String,
            Option<Vec<u8>>,
            String,
            Option<(usize, usize)>,
        )> = Vec::with_capacity(ops.len());
        let mut phase1_failures: Vec<String> = Vec::new();
        for op in &ops {
            let path = parsed_patch_op_path(op).to_string();
            let abs = resolve_session_path(ctx, &path)?;
            let key = snapshot_key(&abs);
            if !seen.insert(key) {
                return Err(format!("补丁重复操作同一文件：{path}"));
            }
            let (content, base, kind, span) = match op {
                ParsedPatchOp::Add { content, .. } => {
                    let base = match tokio::fs::read(&abs).await {
                        Ok(_) => {
                            if fresh_ctx {
                                phase1_failures.push(format!("[{path}] Add File 目标已存在"));
                                continue;
                            }
                            return Err(format!("Add File 目标已存在：{path}"));
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                        Err(error) => return Err(format!("Add File 检查 {path} 失败：{error}")),
                    };
                    (content.clone(), base, "add", None)
                }
                ParsedPatchOp::Delete { .. } => {
                    let base = tokio::fs::read(&abs)
                        .await
                        .map_err(|e| format!("Delete File 读取 {path} 失败：{e}"))?;
                    let content = String::from_utf8(base.clone())
                        .map_err(|e| format!("Delete File {path} 不是有效 UTF-8：{e}"))?;
                    (content, Some(base), "delete", None)
                }
                ParsedPatchOp::Update { hunks, .. } => {
                    let base = tokio::fs::read(&abs)
                        .await
                        .map_err(|e| format!("Update File 读取 {path} 失败：{e}"))?;
                    let original = String::from_utf8(base.clone())
                        .map_err(|e| format!("Update File {path} 不是有效 UTF-8：{e}"))?;
                    if fresh_ctx {
                        match apply_parsed_hunks_collecting_fresh_context(
                            &path, &original, hunks, enhanced,
                        ) {
                            Ok((updated, span)) => (updated, Some(base), "update", span),
                            Err(mut errs) => {
                                phase1_failures.append(&mut errs);
                                continue;
                            }
                        }
                    } else {
                        let (updated, span) = apply_parsed_hunks(&original, hunks, enhanced)?;
                        (updated, Some(base), "update", span)
                    }
                }
            };
            if let Some(expected) = expected_hashes {
                let expected = expected
                    .get(&path)
                    .and_then(Value::as_str)
                    .ok_or_else(|| format!("expected_hashes 缺少文件基线：{path}"))?;
                let actual = base
                    .as_deref()
                    .map(|bytes| format!("sha256:{}", crate::CasStore::hash_of(bytes)))
                    .unwrap_or_else(|| "absent".to_string());
                if expected != actual {
                    if fresh_ctx {
                        let preview = base
                            .as_deref()
                            .and_then(|b| std::str::from_utf8(b).ok())
                            .map(|text| build_fresh_context_for_missing(text, &[]))
                            .unwrap_or_default();
                        phase1_failures.push(format!(
                            "[{path}] 补丁基线冲突：当前为 {actual}，期望 {expected}\n{preview}"
                        ));
                        continue;
                    }
                    return Err(format!(
                        "补丁基线冲突：{path} 当前为 {actual}，期望 {expected}"
                    ));
                }
            }
            prepared.push((path, abs, content, base, kind.to_string(), span));
        }
        if !phase1_failures.is_empty() {
            let details = join_bounded_failure_reports(&phase1_failures);
            return Err(format!(
                "apply_patch 整批已回滚（未修改任何磁盘文件），共 {} 处失败。以下为各失败位置的当前最新上下文，请直接据此修正后重试，无需重新 read_file：\n{details}",
                phase1_failures.len()
            ));
        }
        if let Some(expected) = expected_hashes {
            if expected.len() != ops.len()
                || expected
                    .keys()
                    .any(|path| !ops.iter().any(|op| parsed_patch_op_path(op) == path))
            {
                return Err("expected_hashes 必须且只能包含补丁涉及的文件路径".to_string());
            }
        }

        let mut applied = Vec::with_capacity(ops.len());
        let mut committed: Vec<CommittedFileRollback> = Vec::with_capacity(ops.len());
        for (path, abs, content, base, kind, span) in prepared {
            let current = match tokio::fs::read(&abs).await {
                Ok(bytes) => Some(bytes),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => {
                    if fresh_ctx {
                        rollback_committed_patch_files(ctx, committed).await;
                        return Err(format!(
                            "apply_patch 写入阶段失败，已回滚本批全部已修改文件（磁盘保持原状）：写入前重新读取 {path} 失败：{error}"
                        ));
                    }
                    return Err(format!("写入前重新读取 {path} 失败：{error}"));
                }
            };
            if current != base {
                let actual = current
                    .as_deref()
                    .map(|bytes| format!("sha256:{}", crate::CasStore::hash_of(bytes)))
                    .unwrap_or_else(|| "absent".to_string());
                if fresh_ctx {
                    rollback_committed_patch_files(ctx, committed).await;
                    let ctx_block = current
                        .as_deref()
                        .and_then(|b| std::str::from_utf8(b).ok())
                        .map(|text| build_fresh_context_for_missing(text, &[]))
                        .unwrap_or_default();
                    return Err(format!(
                        "apply_patch 写入阶段失败，已回滚本批全部已修改文件（磁盘保持原状）：补丁基线冲突：{path} 在准备期间已变化，当前为 {actual}\n{ctx_block}"
                    ));
                }
                return Err(format!(
                    "补丁基线冲突：{path} 在准备期间已变化，当前为 {actual}"
                ));
            }
            let base_hash = base
                .as_deref()
                .map(|bytes| format!("sha256:{}", crate::CasStore::hash_of(bytes)));
            let key = snapshot_key(&abs);
            let prev_snapshot = ctx.session.snapshots.get(&key).cloned();
            let op_result: Result<Value, String> = if kind == "delete" {
                let check_res: Result<(), String> = if let Some(snapshot) =
                    ctx.session.snapshots.get(&key)
                {
                    let matches_snapshot = if let Some(expected_after) =
                        snapshot.expected_after_sha256.as_deref()
                    {
                        base.as_deref()
                            .is_some_and(|bytes| crate::CasStore::hash_of(bytes) == expected_after)
                    } else {
                        match snapshot
                            .original_b64
                            .as_deref()
                            .map(|encoded| BASE64.decode(encoded))
                            .transpose()
                        {
                            Ok(original) => original == base,
                            Err(error) => {
                                return Err(format!("快照解码失败：{error}"));
                            }
                        }
                    };
                    if !matches_snapshot {
                        Err(format!(
                            "删除冲突：{path} 已在 Agent 记录的文件状态后再次变化"
                        ))
                    } else {
                        Ok(())
                    }
                } else {
                    ctx.session.snapshots.insert(
                        key.clone(),
                        crate::session::SnapshotEntry {
                            original_b64: base.as_deref().map(|bytes| BASE64.encode(bytes)),
                            expected_after_sha256: None,
                            turn: ctx.session.messages.len(),
                        },
                    );
                    Ok(())
                };
                match check_res {
                    Ok(()) => tokio::fs::remove_file(&abs)
                        .await
                        .map(|()| Value::Null)
                        .map_err(|e| format!("删除 {path} 失败：{e}")),
                    Err(err) => Err(err),
                }
            } else {
                ctx.session.snapshots.entry(key.clone()).or_insert_with(|| {
                    crate::session::SnapshotEntry {
                        original_b64: base.as_deref().map(|bytes| BASE64.encode(bytes)),
                        expected_after_sha256: None,
                        turn: ctx.session.messages.len(),
                    }
                });
                write_file_body(ctx, &path, &abs, &content).await.map(|_| {
                    json!(format!(
                        "sha256:{}",
                        crate::CasStore::hash_of(content.as_bytes())
                    ))
                })
            };
            let result_hash = match op_result {
                Ok(hash) => {
                    if fresh_ctx {
                        committed.push(CommittedFileRollback {
                            snapshot_key: key,
                            abs,
                            base_bytes: base,
                            prev_snapshot,
                        });
                    }
                    hash
                }
                Err(err) => {
                    if fresh_ctx {
                        // Restore the failing file's own snapshot slot if we just inserted it,
                        // then roll back all previously committed files in reverse order.
                        match prev_snapshot {
                            Some(prev) => {
                                ctx.session.snapshots.insert(key, prev);
                            }
                            None => {
                                ctx.session.snapshots.remove(&key);
                            }
                        }
                        rollback_committed_patch_files(ctx, committed).await;
                        let ctx_block = tokio::fs::read_to_string(&abs)
                            .await
                            .ok()
                            .map(|text| build_fresh_context_for_missing(&text, &[]))
                            .unwrap_or_default();
                        return Err(format!(
                            "apply_patch 写入阶段失败，已回滚本批全部已修改文件（磁盘保持原状）：{err}\n{ctx_block}"
                        ));
                    }
                    return Err(err);
                }
            };
            let mut entry = json!({
                "path": path,
                "op": kind,
                "base_sha256": base_hash,
                "result_sha256": result_hash,
            });
            if enhanced {
                if let Some((start_line, end_line)) = span {
                    entry["snippet"] =
                        json!(format_numbered_snippet(&content, start_line, end_line, 4));
                }
            }
            applied.push(entry);
        }
        Ok(json!({ "ok": true, "files": applied }))
    }
}

/// 白名单受限写入工具（七期 · 二路）：与 [`WriteFileTool`] 同语义（快照可
/// diff/revert），但写目标必须落在 `allowed` 绝对路径前缀内——工具面层强制，
/// 叠加在审批策略之上（权限三道闸：注册表面 → 白名单前缀 → 审批）。
pub(super) struct WhitelistWriteFileTool {
    /// 允许写入的绝对路径前缀（canonicalize 口径；空 = 仅限工作区根内）。
    pub(super) allowed: Vec<PathBuf>,
}

/// 白名单前缀判定（纯路径版，便于测试）：candidate 是否落在任一 allowed 前缀内。
/// 空白名单在此返回 false——「空 = 未约束」的放行语义由调用方
/// （[`WhitelistWriteFileTool::resolve_whitelisted`]）短路处理。
pub(super) fn path_in_whitelist(candidate: &Path, allowed: &[PathBuf]) -> bool {
    allowed.iter().any(|base| candidate.starts_with(base))
}

/// 去掉 Windows verbatim 前缀（`\\?\C:\...` → `C:\...`）：canonicalize 语义不变。
/// 与服务端绑定侧（root/allowed 存储前去前缀）的路径口径对齐——否则
/// `starts_with` 前缀比对在 verbatim × 非 verbatim 混用时恒为 false，
/// 白名单内写入会被误拒。
pub(super) fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let text = path.as_os_str().to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(stripped) => PathBuf::from(stripped.to_string()),
        None => path.to_path_buf(),
    }
}

impl WhitelistWriteFileTool {
    /// 解析 + 白名单校验：与 [`resolve_session_path`] 同口径解析目标路径
    /// （canonicalize；不存在的目标按「父目录 canonicalize + 文件名」解析），
    /// 比对前去 verbatim 前缀（两侧同口径），不在白名单内 → Err。
    fn resolve_whitelisted(&self, ctx: &ToolContext<'_>, path: &str) -> Result<PathBuf, String> {
        let abs = resolve_session_path(ctx, path)?;
        if self.allowed.is_empty() {
            return Ok(abs);
        }
        let candidate = abs.canonicalize().unwrap_or_else(|_| {
            abs.parent()
                .and_then(|parent| parent.canonicalize().ok())
                .map(|parent| parent.join(abs.file_name().unwrap_or_default()))
                .unwrap_or_else(|| abs.clone())
        });
        let candidate = strip_verbatim_prefix(&candidate);
        let allowed: Vec<PathBuf> = self
            .allowed
            .iter()
            .map(|base| strip_verbatim_prefix(base))
            .collect();
        if path_in_whitelist(&candidate, &allowed) {
            return Ok(abs);
        }
        let list = self
            .allowed
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(", ");
        Err(format!("写入目标不在写白名单内：{path}（白名单：{list}）"))
    }
}

#[async_trait]
impl Tool for WhitelistWriteFileTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "write_file".into(),
            description: "写入工作区内的文件（仅限白名单路径；自动快照，可 diff/revert）".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["path", "content"]
            }),
            effect: None,
        }
    }

    async fn run(&self, ctx: &mut ToolContext<'_>, args: Value) -> Result<Value, String> {
        let path = required_string(&args, "path")?;
        let content = required_string(&args, "content")?;
        let abs = self.resolve_whitelisted(ctx, &path)?;
        write_file_body(ctx, &path, &abs, &content).await
    }
}

/// 白名单受限补丁工具：在交给补丁执行器前校验每个文件目标。
pub(super) struct WhitelistApplyPatchTool {
    pub(super) allowed: Vec<PathBuf>,
}

#[async_trait]
impl Tool for WhitelistApplyPatchTool {
    fn spec(&self) -> ToolSpec {
        let mut spec = ApplyPatchTool.spec();
        spec.description =
            "应用多文件精确补丁（仅限白名单路径；支持 expected_hashes 与哈希收据）".into();
        spec
    }

    async fn run(&self, ctx: &mut ToolContext<'_>, args: Value) -> Result<Value, String> {
        let patch = required_string(&args, "patch")?;
        let guard = WhitelistWriteFileTool {
            allowed: self.allowed.clone(),
        };
        for op in parse_patch(&patch)? {
            guard.resolve_whitelisted(ctx, patch_op_path(&op))?;
        }
        ApplyPatchTool.run(ctx, args).await
    }
}

#[cfg(test)]
mod enhanced_edit_read_tests {
    use super::*;
    use crate::audit::AuditLog;
    use crate::permissions::Policy;
    use crate::session::Session;
    use crate::skill::SkillRegistry;
    use std::sync::{Arc, Mutex};

    struct EnvGuard {
        key: &'static str,
        prev: Option<std::ffi::OsString>,
    }

    impl EnvGuard {
        fn set(key: &'static str, val: Option<&str>) -> Self {
            let prev = std::env::var_os(key);
            match val {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
            Self { key, prev }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }

    #[test]
    fn parse_and_apply_patch_enhanced_supports_anchor_blank_lines_and_progressive_seek() {
        let original = "def first():\n    x = 1\n\n    return x\n\ndef second():\n    x = 1  \n\n    return x\n";
        let patch = "*** Begin Patch\n*** Update File: demo.py\n@@ def second\n     x = 1\n\n-    return x\n+    return x + 1\n*** End Patch\n";

        // Default OFF: discards @@ anchor and drops unprefixed blank line -> fails to match.
        let ops_off = parse_patch_detailed(patch, false).expect("parse off");
        let ParsedPatchOp::Update {
            hunks: hunks_off, ..
        } = &ops_off[0]
        else {
            panic!("expected update");
        };
        assert!(hunks_off[0].anchor.is_none());
        assert!(
            apply_parsed_hunks(original, hunks_off, false).is_err(),
            "default strict mode must reject missing blank line / trailing-space mismatch"
        );

        // Enhanced ON: preserves @@ anchor, keeps interior blank line, and level-2 trim_end matches second().
        let ops_on = parse_patch_detailed(patch, true).expect("parse on");
        let ParsedPatchOp::Update {
            hunks: hunks_on, ..
        } = &ops_on[0]
        else {
            panic!("expected update");
        };
        assert_eq!(hunks_on[0].anchor.as_deref(), Some("def second"));
        assert!(hunks_on[0].old_lines.iter().any(|l| l.is_empty()));
        let (updated, span) = apply_parsed_hunks(original, hunks_on, true)
            .expect("enhanced mode should match uniquely using anchor + trim_end");
        assert!(updated.contains("def first():\n    x = 1\n\n    return x"));
        assert!(updated.contains("def second():\n    x = 1\n\n    return x + 1"));
        assert!(span.is_some());

        // Ambiguous match without anchor is still rejected even at fuzzy levels, with line numbers.
        let ambiguous_patch = "*** Begin Patch\n*** Update File: demo.py\n@@\n-    return x\n+    return 0\n*** End Patch\n";
        let ops_amb = parse_patch_detailed(ambiguous_patch, true).unwrap();
        let ParsedPatchOp::Update {
            hunks: hunks_amb, ..
        } = &ops_amb[0]
        else {
            panic!("expected update");
        };
        let err = apply_parsed_hunks(original, hunks_amb, true).unwrap_err();
        assert!(
            err.contains("起始行号"),
            "expected line numbers in error: {err}"
        );

        // Level-3 trim match succeeds when uniquely matching an indented line.
        let indent_original = "def alpha():\n    unique_val = 1\n    return unique_val\n";
        let indent_patch = "*** Begin Patch\n*** Update File: demo.py\n@@ def alpha\n-  unique_val = 1\n+    unique_val = 2\n*** End Patch\n";
        let ops_l3 = parse_patch_detailed(indent_patch, true).unwrap();
        let ParsedPatchOp::Update {
            hunks: hunks_l3, ..
        } = &ops_l3[0]
        else {
            panic!("expected update");
        };
        let (updated_l3, _) = apply_parsed_hunks(indent_original, hunks_l3, true)
            .expect("level-3 trim match should succeed uniquely");
        assert!(updated_l3.contains("def alpha():\n    unique_val = 2"));
    }

    #[tokio::test]
    async fn edit_file_and_multi_edit_enhanced_report_line_numbers_hints_and_snippets() {
        let dir = std::env::temp_dir().join(format!("owo-edit-enh-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("sample.py"),
            "line1\nval = 1\nline3\nline4\nval = 1\nline6\n",
        )
        .unwrap();

        let policy = Policy::new(&dir);
        let audit = Arc::new(Mutex::new(AuditLog::default()));
        let skills = SkillRegistry::default();
        let elements = Arc::new(Mutex::new(crate::ElementRegistry::default()));
        let mut session = Session::new(&dir, "test-model", None);

        // Default OFF: no snippet, no line numbers.
        {
            let _g = EnvGuard::set("OWO_TOOL_EDIT_ENHANCED", None);
            let mut ctx = ToolContext {
                workspace: &dir,
                policy: &policy,
                session: &mut session,
                audit: &audit,
                subagent: None,
                skills: &skills,
                elements: &elements,
                fanout: None,
                abort: None,
                questioner: None,
            };
            let multi_err = EditFileTool
                .run(
                    &mut ctx,
                    json!({"path": "sample.py", "old_string": "val = 1", "new_string": "val = 2"}),
                )
                .await
                .unwrap_err();
            assert!(!multi_err.contains("起始行号"), "{multi_err}");

            let ok = EditFileTool
                .run(
                    &mut ctx,
                    json!({"path": "sample.py", "old_string": "line3", "new_string": "line3_v1"}),
                )
                .await
                .unwrap();
            assert!(ok.get("snippet").is_none());
        }

        // Enhanced ON: multi-match lists line numbers, 0-match gives nearest line hint, success returns snippet.
        {
            let _g = EnvGuard::set("OWO_TOOL_EDIT_ENHANCED", Some("1"));
            let mut ctx = ToolContext {
                workspace: &dir,
                policy: &policy,
                session: &mut session,
                audit: &audit,
                subagent: None,
                skills: &skills,
                elements: &elements,
                fanout: None,
                abort: None,
                questioner: None,
            };
            let multi_err = EditFileTool
                .run(
                    &mut ctx,
                    json!({"path": "sample.py", "old_string": "val = 1", "new_string": "val = 2"}),
                )
                .await
                .unwrap_err();
            assert!(multi_err.contains("[2, 5]"), "{multi_err}");

            let miss_err = EditFileTool
                .run(
                    &mut ctx,
                    json!({"path": "sample.py", "old_string": "line3_v1_typo", "new_string": "x"}),
                )
                .await
                .unwrap_err();
            assert!(miss_err.contains("可能接近第 3 行"), "{miss_err}");

            let ok = EditFileTool
                .run(
                    &mut ctx,
                    json!({"path": "sample.py", "old_string": "line3_v1", "new_string": "line3_v2"}),
                )
                .await
                .unwrap();
            let snippet = ok["snippet"]
                .as_str()
                .expect("enhanced edit returns snippet");
            assert!(snippet.contains("3\tline3_v2"), "{snippet}");

            let multi_ok = MultiEditTool
                .run(
                    &mut ctx,
                    json!({
                        "path": "sample.py",
                        "edits": [{"old_string": "line6", "new_string": "line6_v2"}]
                    }),
                )
                .await
                .unwrap();
            assert!(multi_ok["snippet"]
                .as_str()
                .unwrap_or_default()
                .contains("line6_v2"));
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn read_file_enhanced_defaults_line_numbers_handles_dirs_and_binary_hints() {
        let dir = std::env::temp_dir().join(format!("owo-read-enh-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("a.txt"), "alpha\nbeta\n").unwrap();
        std::fs::write(dir.join("sub/c.txt"), "gamma\n").unwrap();
        std::fs::write(
            dir.join("sheet.xlsx"),
            [0x50u8, 0x4b, 0x03, 0x04, 0xff, 0xfe],
        )
        .unwrap();

        let policy = Policy::new(&dir);
        let audit = Arc::new(Mutex::new(AuditLog::default()));
        let skills = SkillRegistry::default();
        let elements = Arc::new(Mutex::new(crate::ElementRegistry::default()));
        let mut session = Session::new(&dir, "test-model", None);

        // Default OFF: no line numbers, directory errors, binary has generic UTF-8 error.
        {
            let _g = EnvGuard::set("OWO_TOOL_READ_ENHANCED", None);
            let mut ctx = ToolContext {
                workspace: &dir,
                policy: &policy,
                session: &mut session,
                audit: &audit,
                subagent: None,
                skills: &skills,
                elements: &elements,
                fanout: None,
                abort: None,
                questioner: None,
            };
            let plain = ReadFileTool
                .run(&mut ctx, json!({"path": "a.txt"}))
                .await
                .unwrap();
            assert_eq!(plain["content"], "alpha\nbeta");
            assert!(ReadFileTool
                .run(&mut ctx, json!({"path": "sub"}))
                .await
                .is_err());
            let bin_err = ReadFileTool
                .run(&mut ctx, json!({"path": "sheet.xlsx"}))
                .await
                .unwrap_err();
            assert!(!bin_err.contains("openpyxl"), "{bin_err}");
        }

        // Enhanced ON: default numbered, directory fallback, .xlsx hint, explicit number=false respected.
        {
            let _g = EnvGuard::set("OWO_TOOL_READ_ENHANCED", Some("1"));
            let mut ctx = ToolContext {
                workspace: &dir,
                policy: &policy,
                session: &mut session,
                audit: &audit,
                subagent: None,
                skills: &skills,
                elements: &elements,
                fanout: None,
                abort: None,
                questioner: None,
            };
            let numbered = ReadFileTool
                .run(&mut ctx, json!({"path": "a.txt"}))
                .await
                .unwrap();
            assert!(numbered["content"].as_str().unwrap().contains("1\talpha"));
            let unnumbered = ReadFileTool
                .run(&mut ctx, json!({"path": "a.txt", "number": false}))
                .await
                .unwrap();
            assert_eq!(unnumbered["content"], "alpha\nbeta");

            let dir_resp = ReadFileTool
                .run(&mut ctx, json!({"path": "sub"}))
                .await
                .unwrap();
            assert_eq!(dir_resp["is_directory"], true);
            assert_eq!(dir_resp["entries"], json!(["c.txt"]));

            let bin_err = ReadFileTool
                .run(&mut ctx, json!({"path": "sheet.xlsx"}))
                .await
                .unwrap_err();
            assert!(bin_err.contains("openpyxl"), "{bin_err}");
            assert!(bin_err.contains("6 字节"), "{bin_err}");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn edit_atomic_multi_edit_returns_fresh_context_for_all_failed_edits_without_disk_writes()
    {
        let _lock = crate::agent::AGENT_ENV_LOCK.lock().await;
        let _on = EnvGuard::set("OWO_AGENT_EDIT_FRESH_CONTEXT", Some("on"));
        let _enh = EnvGuard::set("OWO_TOOL_EDIT_ENHANCED", None);

        let dir = std::env::temp_dir().join(format!("owo-edit-atomic-me-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let original =
            "def alpha():\n    return 1\n\ndef beta():\n    value = 42\n    return value\n";
        std::fs::write(dir.join("app.py"), original).unwrap();

        let policy = Policy::new(&dir);
        let audit = Arc::new(Mutex::new(AuditLog::default()));
        let skills = SkillRegistry::default();
        let elements = Arc::new(Mutex::new(crate::ElementRegistry::default()));
        let mut session = Session::new(&dir, "test-model", None);
        let mut ctx = ToolContext {
            workspace: &dir,
            policy: &policy,
            session: &mut session,
            audit: &audit,
            subagent: None,
            skills: &skills,
            elements: &elements,
            fanout: None,
            abort: None,
            questioner: None,
        };

        let err = MultiEditTool
            .run(
                &mut ctx,
                json!({
                    "path": "app.py",
                    "edits": [
                        {"old_string": "return 1", "new_string": "return 100"},
                        {"old_string": "value = 999", "new_string": "value = 43"},
                        {"old_string": "return value_missing", "new_string": "return 0"}
                    ]
                }),
            )
            .await
            .expect_err("multi_edit with failing edits must fail atomically");

        // Disk content must be completely untouched (edit 0 did not partially persist).
        assert_eq!(
            std::fs::read_to_string(dir.join("app.py")).unwrap(),
            original
        );
        assert!(err.contains("整批已回滚"), "{err}");
        assert!(
            err.contains("edits[1]"),
            "must report first failed edit: {err}"
        );
        assert!(
            err.contains("edits[2]"),
            "must report second failed edit: {err}"
        );
        assert!(
            err.contains("5\t    value = 42"),
            "must include fresh numbered line context: {err}"
        );
        assert!(err.contains("无需重新 read_file"), "{err}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn edit_atomic_apply_patch_phase1_failure_leaves_all_files_untouched_with_fresh_context()
    {
        let _lock = crate::agent::AGENT_ENV_LOCK.lock().await;
        let _on = EnvGuard::set("OWO_AGENT_EDIT_FRESH_CONTEXT", Some("on"));
        let _enh = EnvGuard::set("OWO_TOOL_EDIT_ENHANCED", None);

        let dir = std::env::temp_dir().join(format!("owo-edit-atomic-p1-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let a_orig = "fn one() -> i32 {\n    1\n}\n";
        let b_orig = "fn two() -> i32 {\n    2\n}\n";
        std::fs::write(dir.join("a.rs"), a_orig).unwrap();
        std::fs::write(dir.join("b.rs"), b_orig).unwrap();

        let policy = Policy::new(&dir);
        let audit = Arc::new(Mutex::new(AuditLog::default()));
        let skills = SkillRegistry::default();
        let elements = Arc::new(Mutex::new(crate::ElementRegistry::default()));
        let mut session = Session::new(&dir, "test-model", None);
        let mut ctx = ToolContext {
            workspace: &dir,
            policy: &policy,
            session: &mut session,
            audit: &audit,
            subagent: None,
            skills: &skills,
            elements: &elements,
            fanout: None,
            abort: None,
            questioner: None,
        };

        let patch = "\
*** Begin Patch
*** Update File: a.rs
@@
-    1
+    10
*** Update File: b.rs
@@
-    999
+    20
*** End Patch
";
        let err = ApplyPatchTool
            .run(&mut ctx, json!({ "patch": patch }))
            .await
            .expect_err("failing second file hunk must abort whole patch");

        assert_eq!(std::fs::read_to_string(dir.join("a.rs")).unwrap(), a_orig);
        assert_eq!(std::fs::read_to_string(dir.join("b.rs")).unwrap(), b_orig);
        assert!(err.contains("整批已回滚"), "{err}");
        assert!(err.contains("b.rs"), "{err}");
        assert!(
            err.contains("2\t    2"),
            "fresh context must include b.rs line 2: {err}"
        );
        assert!(err.contains("无需重新 read_file"), "{err}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn edit_atomic_apply_patch_phase2_conflict_rolls_back_earlier_files_and_snapshots() {
        let _lock = crate::agent::AGENT_ENV_LOCK.lock().await;
        let _on = EnvGuard::set("OWO_AGENT_EDIT_FRESH_CONTEXT", Some("on"));
        let _enh = EnvGuard::set("OWO_TOOL_EDIT_ENHANCED", None);

        let dir = std::env::temp_dir().join(format!("owo-edit-atomic-p2-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let a_orig = "alpha = 1\n";
        let b_orig = "beta = 2\n";
        std::fs::write(dir.join("a.py"), a_orig).unwrap();
        std::fs::write(dir.join("b.py"), b_orig).unwrap();

        let policy = Policy::new(&dir);
        let audit = Arc::new(Mutex::new(AuditLog::default()));
        let skills = SkillRegistry::default();
        let elements = Arc::new(Mutex::new(crate::ElementRegistry::default()));
        let mut session = Session::new(&dir, "test-model", None);
        // First write b.py through WriteFileTool so session.snapshots records its expected hash,
        // then modify b.py externally on disk so Phase 2 write_file_body rejects b.py AFTER a.py
        // and c.py have already been written.
        {
            let mut setup_ctx = ToolContext {
                workspace: &dir,
                policy: &policy,
                session: &mut session,
                audit: &audit,
                subagent: None,
                skills: &skills,
                elements: &elements,
                fanout: None,
                abort: None,
                questioner: None,
            };
            WriteFileTool
                .run(
                    &mut setup_ctx,
                    json!({"path": "b.py", "content": "beta = 1\n"}),
                )
                .await
                .unwrap();
        }
        std::fs::write(dir.join("b.py"), b_orig).unwrap();

        let mut ctx = ToolContext {
            workspace: &dir,
            policy: &policy,
            session: &mut session,
            audit: &audit,
            subagent: None,
            skills: &skills,
            elements: &elements,
            fanout: None,
            abort: None,
            questioner: None,
        };

        let patch = "\
*** Begin Patch
*** Update File: a.py
@@
-alpha = 1
+alpha = 10
*** Add File: c.py
+gamma = 3
*** Update File: b.py
@@
-beta = 2
+beta = 20
*** End Patch
";
        let err = ApplyPatchTool
            .run(&mut ctx, json!({ "patch": patch }))
            .await
            .expect_err("Phase 2 conflict on b.py must roll back a.py and c.py");
        drop(ctx);

        assert_eq!(
            std::fs::read_to_string(dir.join("a.py")).unwrap(),
            a_orig,
            "a.py must be rolled back to original contents"
        );
        assert!(
            !dir.join("c.py").exists(),
            "newly added c.py must be removed on rollback"
        );
        assert_eq!(std::fs::read_to_string(dir.join("b.py")).unwrap(), b_orig);
        let a_abs = dir.join("a.py").canonicalize().unwrap();
        assert!(
            !session.snapshots.contains_key(&snapshot_key(&a_abs)),
            "a.py snapshot entry created during aborted batch must be rolled back"
        );
        assert!(err.contains("已回滚本批全部已修改文件"), "{err}");
        assert!(
            err.contains("1\tbeta = 2"),
            "must include fresh context of b.py: {err}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn edit_atomic_off_matches_legacy_edit_and_patch_error_behavior_identically() {
        let _lock = crate::agent::AGENT_ENV_LOCK.lock().await;
        let _off = EnvGuard::set("OWO_AGENT_EDIT_FRESH_CONTEXT", Some("off"));
        let _enh = EnvGuard::set("OWO_TOOL_EDIT_ENHANCED", None);

        let dir =
            std::env::temp_dir().join(format!("owo-edit-atomic-off-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("demo.py"), "x = 1\ny = 2\n").unwrap();

        let policy = Policy::new(&dir);
        let audit = Arc::new(Mutex::new(AuditLog::default()));
        let skills = SkillRegistry::default();
        let elements = Arc::new(Mutex::new(crate::ElementRegistry::default()));
        let mut session = Session::new(&dir, "test-model", None);
        let mut ctx = ToolContext {
            workspace: &dir,
            policy: &policy,
            session: &mut session,
            audit: &audit,
            subagent: None,
            skills: &skills,
            elements: &elements,
            fanout: None,
            abort: None,
            questioner: None,
        };

        let edit_err = EditFileTool
            .run(
                &mut ctx,
                json!({"path": "demo.py", "old_string": "missing", "new_string": "z"}),
            )
            .await
            .unwrap_err();
        assert_eq!(
            edit_err,
            "未找到 old_string（demo.py）：请确认空白/缩进与文件一致；文件行尾可能是 CRLF，可先 read_file 复制原文"
        );

        let multi_err = MultiEditTool
            .run(
                &mut ctx,
                json!({
                    "path": "demo.py",
                    "edits": [{"old_string": "missing", "new_string": "z"}]
                }),
            )
            .await
            .unwrap_err();
        assert_eq!(
            multi_err,
            "第 1/1 处替换失败：未找到 old_string（前面的替换可能已改变上下文）。整批未应用，请 read_file 后重试"
        );

        let patch_err = ApplyPatchTool
            .run(
                &mut ctx,
                json!({
                    "patch": "*** Begin Patch\n*** Update File: demo.py\n@@\n-missing\n+z\n*** End Patch\n"
                }),
            )
            .await
            .unwrap_err();
        assert!(
            patch_err.starts_with("补丁上下文未命中（首个上下文行："),
            "{patch_err}"
        );
        assert!(!patch_err.contains("无需重新 read_file"), "{patch_err}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
