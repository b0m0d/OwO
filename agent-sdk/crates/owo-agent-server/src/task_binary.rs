//! Bounded file delivery from host evidence. Payloads are addressed by task and artifact ID.
use std::collections::{BTreeMap, HashSet};
use std::io::{Cursor, Read};
use std::path::{Component, Path};

use base64::Engine;
use owo_agent_core::{task_runtime::TaskRuntime, Session, TurnEvent, ValidationVerdictV1};
use serde_json::{json, Value};

const MAX_FILE: usize = 8 * 1024 * 1024;

pub(super) fn format(path: &str) -> Option<(&'static str, &'static str)> {
    Some(
        match Path::new(path)
            .extension()?
            .to_str()?
            .to_ascii_lowercase()
            .as_str()
        {
            "pdf" => ("application/pdf", "pdf"),
            "gif" => ("image/gif", "image"),
            "png" => ("image/png", "image"),
            "jpg" | "jpeg" => ("image/jpeg", "image"),
            "webp" => ("image/webp", "image"),
            "docx" => (
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "document",
            ),
            "xlsx" => (
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                "workbook",
            ),
            "pptx" => (
                "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                "slides",
            ),
            _ => return None,
        },
    )
}

pub(super) fn register(
    runtime: &TaskRuntime,
    task: &str,
    session: &Session,
    turn: &str,
    events: &[TurnEvent],
) {
    let mut candidates = BTreeMap::new();
    for event in events {
        if let TurnEvent::ToolResult {
            id,
            ok: true,
            command_receipt: Some(receipt),
            ..
        } = event
        {
            if receipt.exit_code != 0 || !receipt.workspace_hashes_complete {
                continue;
            }
            for (path, hash) in &receipt.workspace_hashes {
                if let (Some(previous), Some(current)) =
                    (receipt.workspace_hashes_before.get(path), hash)
                {
                    if previous != hash && format(path).is_some() {
                        candidates.insert(path.as_str(), (current.as_str(), id.as_str()));
                    }
                }
            }
        }
    }
    if let Some(record) = session
        .completion_record
        .as_ref()
        .filter(|r| r.attempt_id == turn)
    {
        let evidence: HashSet<_> = record.evidence_receipt_ids.iter().collect();
        for receipt in &session.validation_receipts {
            if receipt.attempt_id != turn
                || receipt.task_id != session.id
                || receipt.verdict != ValidationVerdictV1::Passed
                || !evidence.contains(&receipt.receipt_id)
                || receipt.validator_id != "workspace-file-non-empty-v1"
            {
                continue;
            }
            for (subject, hash) in &receipt.subject_sha256 {
                if let Some(path) = subject
                    .strip_prefix("workspace-path:")
                    .filter(|p| format(p).is_some())
                {
                    candidates.insert(path, (hash.as_str(), receipt.receipt_id.as_str()));
                }
            }
        }
    }
    let Ok(root) = session.workspace.canonicalize() else {
        return;
    };
    let mut budget = 32 * 1024 * 1024;
    let mut stored = true;
    for (relative, (hash, source)) in candidates.into_iter().take(256) {
        let Some(bytes) = read_file(&root, relative, &mut budget) else {
            continue;
        };
        if let Err(error) = runtime.record_binary_delivery(task, relative, &bytes, hash, source) {
            // An old receipt may legitimately refer to bytes that were replaced.
            // Only transient store failures need another indexing attempt.
            if error.code != owo_agent_core::task_runtime::codes::INVALID_REQUEST {
                stored = false;
            }
            tracing::warn!("任务 {task} 的交付快照登记失败：{error}");
        }
    }
    if stored {
        if let Err(error) = runtime.store().finish_binary_index(task, turn) {
            tracing::warn!("任务 {task} 保存交付索引状态失败：{error}");
        }
    }
}

fn read_file(root: &Path, relative: &str, remaining: &mut usize) -> Option<Vec<u8>> {
    let path = Path::new(relative);
    if relative.contains(':')
        || path
            .components()
            .any(|p| !matches!(p, Component::Normal(_) | Component::CurDir))
    {
        return None;
    }
    let file = root.join(path).canonicalize().ok()?;
    if !file.starts_with(root) || !file.is_file() {
        return None;
    }
    let handle = std::fs::File::open(file).ok()?;
    let stat = handle.metadata().ok()?;
    let limit = MAX_FILE.min(*remaining);
    if !stat.is_file() || stat.len() > limit as u64 {
        return None;
    }
    let mut bytes = Vec::with_capacity(stat.len() as usize);
    handle.take(stat.len() + 1).read_to_end(&mut bytes).ok()?;
    *remaining = remaining.saturating_sub(bytes.len());
    (bytes.len() as u64 == stat.len()).then_some(bytes)
}

pub(super) fn response(
    id: &str,
    path: &str,
    bytes: &[u8],
    original: bool,
) -> Result<Value, String> {
    let (mime, viewer) = format(path).ok_or("未知二进制交付格式")?;
    if !original && matches!(viewer, "document" | "slides" | "workbook") {
        return Ok(
            json!({"artifact_id":id,"viewer":viewer,"mime":mime,"parts":office_parts(bytes,viewer)?}),
        );
    }
    Ok(
        json!({"artifact_id":id,"viewer":viewer,"mime":mime,"encoding":"base64",
              "content":base64::engine::general_purpose::STANDARD.encode(bytes)}),
    )
}

fn office_parts(bytes: &[u8], viewer: &str) -> Result<Vec<Value>, String> {
    fn numbered(name: &str, prefix: &str) -> bool {
        name.strip_prefix(prefix)
            .and_then(|s| s.strip_suffix(".xml"))
            .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
    }
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| "Office 文件损坏")?;
    if archive.len() > 3000 {
        return Err("Office 文件条目过多".into());
    }
    let mut parts = Vec::new();
    let mut remaining = MAX_FILE;
    let mut body_found = false;
    for index in 0..archive.len() {
        let entry = archive.by_index(index).map_err(|_| "Office 文件条目无效")?;
        let name = entry.name().to_owned();
        let body = match viewer {
            "document" => name == "word/document.xml",
            "workbook" => numbered(&name, "xl/worksheets/sheet"),
            "slides" => numbered(&name, "ppt/slides/slide"),
            _ => false,
        };
        let metadata = match viewer {
            "workbook" => matches!(
                name.as_str(),
                "xl/workbook.xml" | "xl/sharedStrings.xml" | "xl/_rels/workbook.xml.rels"
            ),
            "slides" => matches!(
                name.as_str(),
                "ppt/presentation.xml" | "ppt/_rels/presentation.xml.rels"
            ),
            _ => false,
        };
        if !body && !metadata {
            continue;
        }
        if parts.len() >= 100 || entry.size() > remaining as u64 {
            return Err("Office 正文超过预览限制".into());
        }
        let mut xml = String::new();
        entry
            .take(remaining as u64 + 1)
            .read_to_string(&mut xml)
            .map_err(|_| "Office 正文无法解码")?;
        remaining = remaining
            .checked_sub(xml.len())
            .ok_or("Office 正文超过预览限制")?;
        parts.push(json!({"name":name,"xml":xml}));
        body_found |= body;
    }
    if !body_found {
        return Err("未找到 Office 正文".into());
    }
    Ok(parts)
}
