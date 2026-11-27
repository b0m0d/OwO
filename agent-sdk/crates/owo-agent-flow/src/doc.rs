//! 流文档模型与静态校验（M1）。
//!
//! 设计要点：端口形状**不由 kind 决定**，由节点实例自行声明——校验面只有
//! 「连线两端端口存在、类型相容、单写、无环、输入齐备」，AI 生成与画布编辑共用同一份校验。

use serde::{Deserialize, Serialize};

/// 单流节点数上限（画布可读性与校验成本）。
pub const MAX_NODES: usize = 96;
/// 单流连线数上限。
pub const MAX_EDGES: usize = 192;
/// 端口名/类型名长度上限。
pub const MAX_NAME_CHARS: usize = 32;

/// 万能类型：仅输入侧声明时接受任何来源类型（显式的「我不在乎」）。
pub const ANY_TYPE: &str = "any";
/// v1 保留类型名（与 runtime::PortValue 的三种值形状一一对应）。
pub const TYPE_IMAGE: &str = "image";
pub const TYPE_TEXT: &str = "text";
pub const TYPE_JSON: &str = "json";

/// 端口声明：名字 + 类型标签（自由标签，引擎按字符串相容校验）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortDef {
    pub name: String,
    #[serde(rename = "type")]
    pub ty: String,
}

/// 节点运行器：决定「怎么算」，不决定端口形状。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeKind {
    /// 产值：无输入，从 params.value 直接产出输出端口值。
    Input,
    /// 模型：params{model, prompt}；模型被要求按输出端口契约返回 JSON（键=端口名）。
    Model,
    /// 代码：params{source, runtime}；输入 dict → 输出 dict（服务端子进程执行）。
    Code,
    /// 收工件：无输出，消费输入值并落盘（服务端记录 Artifact）。
    Output,
}

impl NodeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            NodeKind::Input => "input",
            NodeKind::Model => "model",
            NodeKind::Code => "code",
            NodeKind::Output => "output",
        }
    }
}

/// 节点：端口完全自定义；params 是运行器配置；position 是画布布局（不参与执行）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlowNode {
    pub id: String,
    pub kind: NodeKind,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub inputs: Vec<PortDef>,
    #[serde(default)]
    pub outputs: Vec<PortDef>,
    #[serde(default)]
    pub params: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<[f64; 2]>,
}

/// 连线：从上游输出端口到下游输入端口（类型化数据流，单写）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FlowEdge {
    pub from: String,
    pub from_port: String,
    pub to: String,
    pub to_port: String,
}

/// 流文档：节点 + 连线；版本化落盘（M2 经 server CRUD）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlowDocument {
    pub flow_id: String,
    pub name: String,
    #[serde(default)]
    pub version: u32,
    pub nodes: Vec<FlowNode>,
    #[serde(default)]
    pub edges: Vec<FlowEdge>,
}

/// 连线类型相容：来源类型与目标端口类型字符串相等，或目标侧声明 `any`。
fn types_compatible(from: &str, to: &str) -> bool {
    to == ANY_TYPE || from == to
}

fn check_port_def(owner: &str, side: &str, port: &PortDef, errors: &mut Vec<String>) {
    let label = format!("{owner} 的 {side} 端口「{}」", port.name);
    if port.name.trim().is_empty() {
        errors.push(format!("{label}不能为空"));
    } else if port.name.chars().count() > MAX_NAME_CHARS {
        errors.push(format!("{label}过长（>{MAX_NAME_CHARS}）"));
    }
    if port.ty.trim().is_empty() {
        errors.push(format!("{label}类型不能为空"));
    } else if port.ty.chars().count() > MAX_NAME_CHARS {
        errors.push(format!("{label}类型过长（>{MAX_NAME_CHARS}）"));
    }
}

/// 静态校验：错误一次性全量返回（空 Vec = 通过）。
///
/// 检查项：基本规模、节点 id 唯一、端口声明合法、运行器/端口语义匹配
/// （input 无输入、output 无输出、model/code 至少一个输出、output 至少一个输入）、
/// 连线两端存在、类型相容、输入端口单写、输入齐备（v1 全部必连）、无环。
pub fn validate_flow(doc: &FlowDocument) -> Vec<String> {
    let mut errors = Vec::new();
    if doc.flow_id.trim().is_empty() {
        errors.push("flow_id 不能为空".to_string());
    }
    if doc.name.trim().is_empty() {
        errors.push("流名称不能为空".to_string());
    }
    if doc.nodes.is_empty() {
        errors.push("至少需要一个节点".to_string());
    }
    if doc.nodes.len() > MAX_NODES {
        errors.push(format!("节点数超过上限（{}>{MAX_NODES}）", doc.nodes.len()));
    }
    if doc.edges.len() > MAX_EDGES {
        errors.push(format!("连线数超过上限（{}>{MAX_EDGES}）", doc.edges.len()));
    }

    let mut node_ids: std::collections::BTreeSet<&str> = Default::default();
    for node in &doc.nodes {
        if node.id.trim().is_empty() {
            errors.push("存在空节点 id".to_string());
        } else if !node_ids.insert(node.id.as_str()) {
            errors.push(format!("节点 id 重复：{}", node.id));
        }
        // 端口名在本节点内唯一（输入/输出各自命名空间）。
        let mut input_names: std::collections::BTreeSet<&str> = Default::default();
        for port in &node.inputs {
            check_port_def(&node.id, "输入", port, &mut errors);
            if !input_names.insert(port.name.as_str()) {
                errors.push(format!("{} 的输入端口「{}」重复", node.id, port.name));
            }
        }
        let mut output_names: std::collections::BTreeSet<&str> = Default::default();
        for port in &node.outputs {
            check_port_def(&node.id, "输出", port, &mut errors);
            if !output_names.insert(port.name.as_str()) {
                errors.push(format!("{} 的输出端口「{}」重复", node.id, port.name));
            }
        }
        // 运行器/端口语义匹配。
        match node.kind {
            NodeKind::Input => {
                if !node.inputs.is_empty() {
                    errors.push(format!("input 节点 {} 不应有输入端口", node.id));
                }
                if node.outputs.is_empty() {
                    errors.push(format!("input 节点 {} 至少声明一个输出端口", node.id));
                }
            }
            NodeKind::Output => {
                if !node.outputs.is_empty() {
                    errors.push(format!("output 节点 {} 不应有输出端口", node.id));
                }
                if node.inputs.is_empty() {
                    errors.push(format!("output 节点 {} 至少声明一个输入端口", node.id));
                }
            }
            NodeKind::Model | NodeKind::Code => {
                if node.outputs.is_empty() {
                    errors.push(format!(
                        "{} 节点 {} 至少声明一个输出端口（否则计算结果无处可去）",
                        node.kind.as_str(),
                        node.id
                    ));
                }
            }
        }
    }

    let find_node = |id: &str| doc.nodes.iter().find(|n| n.id == id);
    // 连线检查：端点存在、端口存在、类型相容、无自环、单写。
    let mut writers: std::collections::BTreeSet<(String, String)> = Default::default();
    for edge in &doc.edges {
        let label = format!(
            "连线 {}:{} → {}:{}",
            edge.from, edge.from_port, edge.to, edge.to_port
        );
        if edge.from == edge.to {
            errors.push(format!("{label} 是自环，不允许"));
        }
        let Some(from_node) = find_node(&edge.from) else {
            errors.push(format!("{label} 的来源节点不存在"));
            continue;
        };
        let Some(to_node) = find_node(&edge.to) else {
            errors.push(format!("{label} 的目标节点不存在"));
            continue;
        };
        let Some(from_port) = from_node.outputs.iter().find(|p| p.name == edge.from_port) else {
            errors.push(format!("{label} 的来源输出端口不存在"));
            continue;
        };
        let Some(to_port) = to_node.inputs.iter().find(|p| p.name == edge.to_port) else {
            errors.push(format!("{label} 的目标输入端口不存在"));
            continue;
        };
        if !types_compatible(&from_port.ty, &to_port.ty) {
            errors.push(format!(
                "{label} 类型不相容：{} → {}",
                from_port.ty, to_port.ty
            ));
        }
        if !writers.insert((edge.to.clone(), edge.to_port.clone())) {
            errors.push(format!(
                "{label} 的目标输入端口已有写入（输入端口只允许单一来源）"
            ));
        }
    }

    // 输入齐备：v1 全部必连（显式契约，默认值交给 input 节点表达）。
    for node in &doc.nodes {
        for port in &node.inputs {
            let wired = doc
                .edges
                .iter()
                .any(|e| e.to == node.id && e.to_port == port.name);
            if !wired {
                errors.push(format!(
                    "节点 {} 的输入端口「{}」没有连线",
                    node.id, port.name
                ));
            }
        }
    }

    // 无环：Kahn 计数（悬空连线被跳过，不影响其余节点的环判定）。
    {
        let mut indegree: std::collections::BTreeMap<String, usize> =
            doc.nodes.iter().map(|n| (n.id.clone(), 0usize)).collect();
        for edge in &doc.edges {
            if let Some(slot) = indegree.get_mut(&edge.to) {
                *slot += 1;
            }
        }
        let mut ordered: std::collections::BTreeSet<String> = Default::default();
        loop {
            let mut progressed = false;
            for node in &doc.nodes {
                if ordered.contains(&node.id) {
                    continue;
                }
                if indegree.get(&node.id).copied().unwrap_or(0) != 0 {
                    continue;
                }
                ordered.insert(node.id.clone());
                progressed = true;
                for edge in &doc.edges {
                    if edge.from == node.id {
                        if let Some(slot) = indegree.get_mut(&edge.to) {
                            *slot = slot.saturating_sub(1);
                        }
                    }
                }
            }
            if !progressed {
                break;
            }
        }
        if ordered.len() != doc.nodes.len() {
            errors.push("流中存在环：请打断依赖回路".to_string());
        }
    }

    errors
}

#[cfg(test)]
mod tests {
    use super::*;

    fn port(name: &str, ty: &str) -> PortDef {
        PortDef {
            name: name.into(),
            ty: ty.into(),
        }
    }

    fn node(id: &str, kind: NodeKind, inputs: Vec<PortDef>, outputs: Vec<PortDef>) -> FlowNode {
        FlowNode {
            id: id.into(),
            kind,
            title: None,
            inputs,
            outputs,
            params: serde_json::json!({}),
            position: None,
        }
    }

    fn edge(from: &str, from_port: &str, to: &str, to_port: &str) -> FlowEdge {
        FlowEdge {
            from: from.into(),
            from_port: from_port.into(),
            to: to.into(),
            to_port: to_port.into(),
        }
    }

    fn doc(nodes: Vec<FlowNode>, edges: Vec<FlowEdge>) -> FlowDocument {
        FlowDocument {
            flow_id: "seg-demo".into(),
            name: "分割示例".into(),
            version: 1,
            nodes,
            edges,
        }
    }

    fn valid_segmentation_flow() -> FlowDocument {
        doc(
            vec![
                node(
                    "img",
                    NodeKind::Input,
                    vec![],
                    vec![port("image", TYPE_IMAGE)],
                ),
                node(
                    "vlm",
                    NodeKind::Model,
                    vec![port("image", TYPE_IMAGE)],
                    vec![port("boxes", TYPE_JSON)],
                ),
                node(
                    "post",
                    NodeKind::Code,
                    vec![port("boxes", TYPE_JSON)],
                    vec![port("mask_meta", TYPE_JSON)],
                ),
                node(
                    "save",
                    NodeKind::Output,
                    vec![port("content", TYPE_JSON)],
                    vec![],
                ),
            ],
            vec![
                edge("img", "image", "vlm", "image"),
                edge("vlm", "boxes", "post", "boxes"),
                edge("post", "mask_meta", "save", "content"),
            ],
        )
    }

    #[test]
    fn segmentation_example_flow_is_valid() {
        assert!(validate_flow(&valid_segmentation_flow()).is_empty());
    }

    #[test]
    fn type_mismatch_is_rejected_with_clear_reason() {
        let mut bad = valid_segmentation_flow();
        bad.edges[0].to_port = "image".into();
        // 把 vlm 的输入端口改成 text：与上游 image 不相容。
        if let Some(vlm) = bad.nodes.iter_mut().find(|n| n.id == "vlm") {
            vlm.inputs[0] = port("image", TYPE_TEXT);
        }
        let errors = validate_flow(&bad);
        assert!(
            errors.iter().any(|e| e.contains("类型不相容")),
            "errors={errors:?}"
        );
    }

    #[test]
    fn any_input_accepts_every_source_type() {
        let any_doc = doc(
            vec![
                node(
                    "img",
                    NodeKind::Input,
                    vec![],
                    vec![port("image", TYPE_IMAGE)],
                ),
                node(
                    "sink",
                    NodeKind::Output,
                    vec![port("content", ANY_TYPE)],
                    vec![],
                ),
            ],
            vec![edge("img", "image", "sink", "content")],
        );
        assert!(validate_flow(&any_doc).is_empty());
    }

    #[test]
    fn double_writer_input_is_rejected() {
        let mut bad = valid_segmentation_flow();
        bad.nodes.push(node(
            "extra",
            NodeKind::Input,
            vec![],
            vec![port("boxes2", TYPE_JSON)],
        ));
        bad.edges.push(FlowEdge {
            from: "extra".into(),
            from_port: "boxes2".into(),
            to: "post".into(),
            to_port: "boxes".into(),
        });
        let errors = validate_flow(&bad);
        assert!(
            errors.iter().any(|e| e.contains("已有写入")),
            "errors={errors:?}"
        );
    }

    #[test]
    fn unwired_input_is_rejected() {
        let mut bad = valid_segmentation_flow();
        bad.edges.retain(|e| !(e.from == "vlm" && e.to == "post"));
        let errors = validate_flow(&bad);
        assert!(
            errors
                .iter()
                .any(|e| e.contains("没有连线") && e.contains("boxes")),
            "errors={errors:?}"
        );
    }

    #[test]
    fn cycle_is_rejected() {
        let cyclic = doc(
            vec![
                node(
                    "a",
                    NodeKind::Code,
                    vec![port("x", TYPE_JSON)],
                    vec![port("y", TYPE_JSON)],
                ),
                node(
                    "b",
                    NodeKind::Code,
                    vec![port("y", TYPE_JSON)],
                    vec![port("x", TYPE_JSON)],
                ),
            ],
            vec![edge("a", "y", "b", "y"), edge("b", "x", "a", "x")],
        );
        let errors = validate_flow(&cyclic);
        assert!(
            errors.iter().any(|e| e.contains("存在环")),
            "errors={errors:?}"
        );
    }

    #[test]
    fn kind_port_semantics_are_enforced() {
        let bad = doc(
            vec![
                node(
                    "i",
                    NodeKind::Input,
                    vec![port("x", TYPE_JSON)],
                    vec![port("v", TYPE_JSON)],
                ),
                node("o", NodeKind::Output, vec![], vec![port("v", TYPE_JSON)]),
                node("m", NodeKind::Model, vec![port("t", TYPE_TEXT)], vec![]),
            ],
            vec![edge("i", "v", "m", "t")],
        );
        let errors = validate_flow(&bad);
        assert!(errors
            .iter()
            .any(|e| e.contains("input 节点 i 不应有输入端口")));
        assert!(errors
            .iter()
            .any(|e| e.contains("output 节点 o 至少声明一个输入端口")));
        assert!(errors
            .iter()
            .any(|e| e.contains("model 节点 m 至少声明一个输出端口")));
    }

    #[test]
    fn duplicate_ids_and_missing_edge_endpoints_are_rejected() {
        let mut bad = valid_segmentation_flow();
        bad.nodes[1].id = "img".into(); // 与第一个节点重复
        bad.edges.push(FlowEdge {
            from: "ghost".into(),
            from_port: "out".into(),
            to: "save".into(),
            to_port: "content".into(),
        });
        let errors = validate_flow(&bad);
        assert!(errors.iter().any(|e| e.contains("id 重复")));
        assert!(errors.iter().any(|e| e.contains("ghost")));
    }
}
