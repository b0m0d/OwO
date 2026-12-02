//! Flow Studio 流文档存储（M2 v1）：`data_root/flows/<flow_id>.json`，一文件一流。
//!
//! 版本由服务端自增（客户端传入的 version 一律忽略重赋）；写前校验由调用方完成
//!（本模块只管持久化与 id 安全）。原子写：先写 `.tmp` 再 rename，杜绝半截文件。

use owo_agent_flow::FlowDocument;
use std::path::{Path, PathBuf};

/// 流 id 规则：小写 ASCII 字母数字 + `-`，1..=64，字母开头；
/// `run` 保留（避免与 `/flows/run/{run_id}` 路由段歧义）。
pub fn validate_flow_id(id: &str) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err("flow_id 不能为空".to_string());
    }
    if trimmed.chars().count() > 64 {
        return Err("flow_id 过长（>64）".to_string());
    }
    if trimmed == "run" {
        return Err("flow_id「run」是保留字，请换一个".to_string());
    }
    let mut chars = trimmed.chars();
    let Some(first) = chars.next() else {
        return Err("flow_id 不能为空".to_string());
    };
    if !first.is_ascii_alphabetic() {
        return Err("flow_id 需以字母开头".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return Err("flow_id 只能包含小写字母、数字与「-」".to_string());
    }
    Ok(())
}

pub fn flows_dir(data_root: &Path) -> PathBuf {
    data_root.join("flows")
}

fn doc_path(data_root: &Path, id: &str) -> PathBuf {
    flows_dir(data_root).join(format!("{id}.json"))
}

/// 列表结果：可解析的流 + 解析失败文件（如实上抛，不静默吞掉）。
#[derive(Debug, Default)]
pub struct FlowListing {
    pub flows: Vec<FlowDocument>,
    pub broken: Vec<(String, String)>,
}

pub fn list_flows(data_root: &Path) -> Result<FlowListing, String> {
    let dir = flows_dir(data_root);
    if !dir.exists() {
        return Ok(FlowListing::default());
    }
    let mut listing = FlowListing::default();
    let entries = std::fs::read_dir(&dir).map_err(|e| format!("读取 flows 目录失败：{e}"))?;
    let mut paths: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|path| path.extension().and_then(|e| e.to_str()) == Some("json"))
        .collect();
    paths.sort();
    for path in paths {
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("?")
            .to_string();
        match std::fs::read_to_string(&path)
            .map_err(|e| format!("读取失败：{e}"))
            .and_then(|raw| parse_flow_document(&raw))
        {
            Ok(doc) => listing.flows.push(doc),
            Err(error) => listing.broken.push((file_name, error)),
        }
    }
    Ok(listing)
}

/// 宽松解析：serde 失败给出可读错误（不 panic、不吞）。
pub fn parse_flow_document(raw: &str) -> Result<FlowDocument, String> {
    serde_json::from_str::<FlowDocument>(raw).map_err(|error| format!("流文档 JSON 无效：{error}"))
}

/// 保存（upsert）：版本自增 = 已存 version + 1（不存在则 1）；
/// 原子写（tmp + rename）。返回落盘后的文档。
pub fn save_flow(data_root: &Path, doc: &FlowDocument) -> Result<FlowDocument, String> {
    validate_flow_id(&doc.flow_id)?;
    let dir = flows_dir(data_root);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建 flows 目录失败：{e}"))?;
    let path = doc_path(data_root, &doc.flow_id);
    let next_version = load_flow(data_root, &doc.flow_id)
        .ok()
        .map(|existing| existing.version + 1)
        .unwrap_or(1);
    let mut saved = doc.clone();
    saved.version = next_version;
    let raw = serde_json::to_string_pretty(&saved).map_err(|e| format!("序列化流文档失败：{e}"))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, raw.as_bytes()).map_err(|e| format!("写入失败：{e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("落盘失败：{e}"))?;
    Ok(saved)
}

pub fn load_flow(data_root: &Path, id: &str) -> Result<FlowDocument, String> {
    validate_flow_id(id)?;
    let path = doc_path(data_root, id);
    if !path.exists() {
        return Err(format!("流不存在：{id}"));
    }
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("读取失败：{e}"))?;
    parse_flow_document(&raw)
}

/// 删除：Ok(false) = 本来就不存在。
pub fn delete_flow(data_root: &Path, id: &str) -> Result<bool, String> {
    validate_flow_id(id)?;
    let path = doc_path(data_root, id);
    if !path.exists() {
        return Ok(false);
    }
    std::fs::remove_file(&path).map_err(|e| format!("删除失败：{e}"))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use owo_agent_flow::{FlowEdge, FlowNode, NodeKind, PortDef};

    fn sample_doc(id: &str) -> FlowDocument {
        FlowDocument {
            flow_id: id.into(),
            name: "示例流".into(),
            version: 0,
            nodes: vec![FlowNode {
                id: "n1".into(),
                kind: NodeKind::Input,
                title: None,
                inputs: vec![],
                outputs: vec![PortDef {
                    name: "v".into(),
                    ty: "text".into(),
                }],
                params: serde_json::json!({}),
                position: None,
            }],
            edges: vec![FlowEdge {
                from: "n1".into(),
                from_port: "v".into(),
                to: "n1".into(),
                to_port: "v".into(),
            }],
        }
    }

    #[test]
    fn version_increments_per_save_and_write_is_atomic() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let first = save_flow(root, &sample_doc("demo")).unwrap();
        assert_eq!(first.version, 1);
        let second = save_flow(root, &sample_doc("demo")).unwrap();
        assert_eq!(
            second.version, 2,
            "客户端传入的 version 必须被服务端自增覆盖"
        );
        // 无 .tmp 残留。
        let leftovers: Vec<_> = std::fs::read_dir(flows_dir(root))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "原子写不应留下 tmp 残留：{leftovers:?}"
        );
        // 删除后列表为空。
        assert!(delete_flow(root, "demo").unwrap());
        assert!(list_flows(root).unwrap().flows.is_empty());
    }

    #[test]
    fn invalid_ids_are_rejected_including_reserved_run() {
        for bad in [
            "",
            "run",
            "1abc",
            "UPPER",
            "has space",
            "中文",
            &"x".repeat(65),
        ] {
            assert!(validate_flow_id(bad).is_err(), "{bad:?} 不应通过");
        }
        assert!(validate_flow_id("seg-demo-01").is_ok());
    }

    #[test]
    fn broken_files_are_reported_not_swallowed() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        save_flow(root, &sample_doc("good")).unwrap();
        std::fs::create_dir_all(flows_dir(root)).unwrap();
        std::fs::write(flows_dir(root).join("bad.json"), "not json").unwrap();
        let listing = list_flows(root).unwrap();
        assert_eq!(listing.flows.len(), 1);
        assert_eq!(
            listing.broken.len(),
            1,
            "损坏文件必须如实上报：{:?}",
            listing.broken
        );
    }
}
