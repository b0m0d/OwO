//! 流执行引擎（M1）：拓扑调度、端口值传递、输出契约强制、事件流。
//!
//! 契约由引擎强制：运行器返回必须**精确覆盖**节点声明的输出端口（缺/多都记失败）。
//! 失败只下传：节点失败 → 仅其下游（传递性）跳过，旁支照常执行。
//! 本 crate 不做 IO/网络/进程：具体运行器（input 产值 / model 调网关 / code 跑子进程 /
//! output 落工件）由 server 侧实现 `FlowExecutor` 注入。

use crate::doc::{validate_flow, FlowDocument, FlowNode};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// 端口值：v1 三种形状，与保留类型名一一对应。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PortValue {
    Text(String),
    Json(serde_json::Value),
    Image { mime: String, data_b64: String },
}

impl PortValue {
    pub fn type_name(&self) -> &'static str {
        match self {
            PortValue::Text(_) => crate::doc::TYPE_TEXT,
            PortValue::Json(_) => crate::doc::TYPE_JSON,
            PortValue::Image { .. } => crate::doc::TYPE_IMAGE,
        }
    }
}

/// 端口名 → 值。
pub type PortValues = BTreeMap<String, PortValue>;

/// 节点运行状态（画布亮灯 / run SSE 直接映射）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeState {
    Pending,
    Running,
    Succeeded,
    Failed,
    Skipped,
}

/// 运行器契约：拿到节点声明与上游输入值，返回**恰好覆盖已声明输出端口**的值。
/// 引擎负责连线汇集与契约检查；实现方只关心「怎么算」。
pub trait FlowExecutor {
    fn execute(&mut self, node: &FlowNode, inputs: &PortValues) -> Result<PortValues, String>;
}

/// 运行事件（M2 直接映射 SSE；画布按 node id 亮灯）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum FlowEvent {
    NodeRunning {
        node: String,
    },
    NodeSucceeded {
        node: String,
    },
    NodeFailed {
        node: String,
        error: String,
    },
    NodeSkipped {
        node: String,
    },
    FlowFinished {
        succeeded: usize,
        failed: usize,
        skipped: usize,
    },
}

/// 一次运行的终态摘要。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FlowRunSummary {
    /// 全部声明节点都执行成功才算 ok（跳过=不完整运行，也是黄灯）。
    pub ok: bool,
    pub succeeded: usize,
    pub failed: usize,
    pub skipped: usize,
    pub states: BTreeMap<String, NodeState>,
}

/// 执行一条流：先校验（失败直接返回全部原因，不发事件），再按稳定拓扑序
/// （文档序优先）逐节点执行：汇集上游输出端口值 → 调运行器 → 契约检查 → 记状态。
pub fn execute_flow(
    doc: &FlowDocument,
    executor: &mut dyn FlowExecutor,
    mut on_event: impl FnMut(&FlowEvent),
) -> Result<FlowRunSummary, String> {
    let errors = validate_flow(doc);
    if !errors.is_empty() {
        return Err(errors.join("；"));
    }

    // 入边索引：目标节点 id → [(来源节点, 来源输出端口, 目标输入端口)]。
    let mut incoming: BTreeMap<&str, Vec<(&str, &str, &str)>> = BTreeMap::new();
    let mut indegree: BTreeMap<&str, usize> =
        doc.nodes.iter().map(|n| (n.id.as_str(), 0usize)).collect();
    for edge in &doc.edges {
        incoming.entry(edge.to.as_str()).or_default().push((
            edge.from.as_str(),
            edge.from_port.as_str(),
            edge.to_port.as_str(),
        ));
        if let Some(slot) = indegree.get_mut(edge.to.as_str()) {
            *slot += 1;
        }
    }

    let mut states: BTreeMap<String, NodeState> = doc
        .nodes
        .iter()
        .map(|n| (n.id.clone(), NodeState::Pending))
        .collect();
    // 每个节点的输出端口值（只在 Succeeded 后写入）。
    let mut values: BTreeMap<&str, PortValues> = BTreeMap::new();
    let mut ordered: BTreeSet<&str> = BTreeSet::new();

    loop {
        // 稳定 Kahn：每轮取文档序里第一个未处理且入度为 0 的节点。
        let target = doc.nodes.iter().find(|n| {
            !ordered.contains(n.id.as_str())
                && indegree.get(n.id.as_str()).copied().unwrap_or(0) == 0
        });
        let Some(node) = target else { break };
        ordered.insert(node.id.as_str());
        for edge in &doc.edges {
            if edge.from == node.id {
                if let Some(slot) = indegree.get_mut(edge.to.as_str()) {
                    *slot = slot.saturating_sub(1);
                }
            }
        }

        // 上游失败/跳过 → 本节点跳过（传递性下传）。
        let blocked = incoming
            .get(node.id.as_str())
            .map(|ups| {
                ups.iter().any(|(from, _, _)| {
                    matches!(
                        states.get(*from),
                        Some(NodeState::Failed) | Some(NodeState::Skipped)
                    )
                })
            })
            .unwrap_or(false);
        if blocked {
            states.insert(node.id.clone(), NodeState::Skipped);
            on_event(&FlowEvent::NodeSkipped {
                node: node.id.clone(),
            });
            continue;
        }

        // 汇集上游输出端口值（校验已保证单写、端口齐备）。
        let mut inputs = PortValues::new();
        if let Some(ups) = incoming.get(node.id.as_str()) {
            for (from, from_port, to_port) in ups {
                if let Some(source_outputs) = values.get(from) {
                    if let Some(value) = source_outputs.get(*from_port) {
                        inputs.insert((*to_port).to_string(), value.clone());
                    }
                }
            }
        }

        states.insert(node.id.clone(), NodeState::Running);
        on_event(&FlowEvent::NodeRunning {
            node: node.id.clone(),
        });
        match executor.execute(node, &inputs) {
            Ok(outputs) => {
                // 输出契约：返回键集合必须与声明输出端口一致。
                let declared: BTreeSet<&str> =
                    node.outputs.iter().map(|p| p.name.as_str()).collect();
                let returned: BTreeSet<&str> = outputs.keys().map(|k| k.as_str()).collect();
                let missing: Vec<&str> = declared.difference(&returned).copied().collect();
                let extra: Vec<&str> = returned.difference(&declared).copied().collect();
                if !missing.is_empty() || !extra.is_empty() {
                    let mut detail = Vec::new();
                    if !missing.is_empty() {
                        detail.push(format!("缺少输出端口：{}", missing.join(", ")));
                    }
                    if !extra.is_empty() {
                        detail.push(format!("多出未声明端口：{}", extra.join(", ")));
                    }
                    states.insert(node.id.clone(), NodeState::Failed);
                    on_event(&FlowEvent::NodeFailed {
                        node: node.id.clone(),
                        error: format!("输出契约不匹配：{}", detail.join("；")),
                    });
                } else {
                    values.insert(node.id.as_str(), outputs);
                    states.insert(node.id.clone(), NodeState::Succeeded);
                    on_event(&FlowEvent::NodeSucceeded {
                        node: node.id.clone(),
                    });
                }
            }
            Err(error) => {
                states.insert(node.id.clone(), NodeState::Failed);
                on_event(&FlowEvent::NodeFailed {
                    node: node.id.clone(),
                    error,
                });
            }
        }
    }

    let succeeded = states
        .values()
        .filter(|s| matches!(**s, NodeState::Succeeded))
        .count();
    let failed = states
        .values()
        .filter(|s| matches!(**s, NodeState::Failed))
        .count();
    let skipped = states
        .values()
        .filter(|s| matches!(**s, NodeState::Skipped))
        .count();
    let summary = FlowRunSummary {
        ok: failed == 0 && skipped == 0,
        succeeded,
        failed,
        skipped,
        states,
    };
    on_event(&FlowEvent::FlowFinished {
        succeeded,
        failed,
        skipped,
    });
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doc::{FlowDocument, FlowEdge, NodeKind, PortDef, TYPE_JSON, TYPE_TEXT};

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
            flow_id: "test-flow".into(),
            name: "测试流".into(),
            version: 1,
            nodes,
            edges,
        }
    }

    /// 脚本化执行器：同名端口回声、其余给固定值；可指定失败节点与「返回幽灵端口」节点。
    struct Scripted {
        fail: Vec<String>,
        ghost: Option<(String, String)>,
        seen: Vec<(String, PortValues)>,
    }

    impl Scripted {
        fn new() -> Self {
            Scripted {
                fail: Vec::new(),
                ghost: None,
                seen: Vec::new(),
            }
        }
    }

    impl FlowExecutor for Scripted {
        fn execute(&mut self, node: &FlowNode, inputs: &PortValues) -> Result<PortValues, String> {
            self.seen.push((node.id.clone(), inputs.clone()));
            if self.fail.iter().any(|id| id == &node.id) {
                return Err("boom".into());
            }
            let mut out = PortValues::new();
            for p in &node.outputs {
                let value = inputs
                    .get(&p.name)
                    .cloned()
                    .unwrap_or_else(|| PortValue::Text(format!("{}:ok", p.name)));
                out.insert(p.name.clone(), value);
            }
            if let Some((id, ghost_port)) = &self.ghost {
                if *id == node.id {
                    out.insert(ghost_port.clone(), PortValue::Text("ghost".into()));
                }
            }
            Ok(out)
        }
    }

    fn linear_flow() -> FlowDocument {
        doc(
            vec![
                node("a", NodeKind::Input, vec![], vec![port("v", TYPE_TEXT)]),
                node(
                    "b",
                    NodeKind::Code,
                    vec![port("v", TYPE_TEXT)],
                    vec![port("v", TYPE_TEXT)],
                ),
                node("c", NodeKind::Output, vec![port("v", TYPE_TEXT)], vec![]),
            ],
            vec![edge("a", "v", "b", "v"), edge("b", "v", "c", "v")],
        )
    }

    fn diamond_flow() -> FlowDocument {
        // a →(b 失败)→ d → e；旁支 a → c 照常成功。
        // d 是 Code 节点（两输入一输出），e 才是 Output 汇聚——保证跳过沿 Code 链传递。
        doc(
            vec![
                node("a", NodeKind::Input, vec![], vec![port("v", TYPE_JSON)]),
                node(
                    "b",
                    NodeKind::Code,
                    vec![port("v", TYPE_JSON)],
                    vec![port("v", TYPE_JSON)],
                ),
                node(
                    "c",
                    NodeKind::Code,
                    vec![port("v", TYPE_JSON)],
                    vec![port("v", TYPE_JSON)],
                ),
                node(
                    "d",
                    NodeKind::Code,
                    vec![port("left", TYPE_JSON), port("right", TYPE_JSON)],
                    vec![port("merged", TYPE_JSON)],
                ),
                node("e", NodeKind::Output, vec![port("tail", TYPE_JSON)], vec![]),
            ],
            vec![
                edge("a", "v", "b", "v"),
                edge("a", "v", "c", "v"),
                edge("b", "v", "d", "left"),
                edge("c", "v", "d", "right"),
                edge("d", "merged", "e", "tail"),
            ],
        )
    }

    #[test]
    fn values_flow_port_to_port_along_wires() {
        let flow = linear_flow();
        let mut exec = Scripted::new();
        let summary = execute_flow(&flow, &mut exec, |_| {}).expect("linear flow runs");
        assert!(summary.ok);
        // a 产出 "v:ok"；b 回声；c 收到的就是 a→b 链路传下来的值。
        let (_, c_inputs) = exec
            .seen
            .iter()
            .find(|(id, _)| id == "c")
            .expect("c executed");
        assert_eq!(
            c_inputs.get("v"),
            Some(&PortValue::Text("v:ok".into())),
            "值应沿连线端口传递，实际收到：{c_inputs:?}"
        );
    }

    #[test]
    fn failure_skips_only_downstream_siblings_still_run() {
        let flow = diamond_flow();
        let mut exec = Scripted {
            fail: vec!["b".into()],
            ..Scripted::new()
        };
        let summary = execute_flow(&flow, &mut exec, |_| {}).expect("run completes with skips");
        assert!(!summary.ok, "有跳过节点不应算全绿");
        assert_eq!(summary.states.get("a"), Some(&NodeState::Succeeded));
        assert_eq!(summary.states.get("b"), Some(&NodeState::Failed));
        assert_eq!(
            summary.states.get("c"),
            Some(&NodeState::Succeeded),
            "旁支应照常执行"
        );
        assert_eq!(summary.states.get("d"), Some(&NodeState::Skipped));
        assert_eq!(
            summary.states.get("e"),
            Some(&NodeState::Skipped),
            "跳过应传递到下游"
        );
        assert_eq!(summary.succeeded, 2);
        assert_eq!(summary.failed, 1);
        assert_eq!(summary.skipped, 2);
    }

    #[test]
    fn output_contract_violation_fails_the_node() {
        let flow = linear_flow();
        let mut exec = Scripted {
            ghost: Some(("b".into(), "undeclared".into())),
            ..Scripted::new()
        };
        let mut events = Vec::new();
        let summary = execute_flow(&flow, &mut exec, |e| events.push(e.clone()))
            .expect("run completes with contract failure");
        assert_eq!(summary.states.get("b"), Some(&NodeState::Failed));
        assert_eq!(summary.states.get("c"), Some(&NodeState::Skipped));
        let failed_event = events.iter().find_map(|e| match e {
            FlowEvent::NodeFailed { node, error } if node == "b" => Some(error.clone()),
            _ => None,
        });
        assert!(
            failed_event.expect("b 失败事件").contains("多出未声明端口"),
            "应报告契约不匹配"
        );
    }

    #[test]
    fn invalid_document_is_rejected_without_running_anything() {
        let mut flow = linear_flow();
        flow.edges.clear(); // 制造未连线的输入
        let mut exec = Scripted::new();
        let mut events = Vec::new();
        let err = execute_flow(&flow, &mut exec, |e| events.push(e.clone()))
            .expect_err("校验失败必须直接返回");
        assert!(err.contains("没有连线"), "错误信息：{err}");
        assert!(events.is_empty(), "校验失败不应发出任何运行事件");
        assert!(exec.seen.is_empty(), "校验失败不应调用运行器");
    }

    #[test]
    fn events_follow_document_order_and_finish() {
        let flow = linear_flow();
        let mut exec = Scripted::new();
        let mut events = Vec::new();
        execute_flow(&flow, &mut exec, |e| events.push(e.clone())).expect("run");
        let expected = vec![
            FlowEvent::NodeRunning { node: "a".into() },
            FlowEvent::NodeSucceeded { node: "a".into() },
            FlowEvent::NodeRunning { node: "b".into() },
            FlowEvent::NodeSucceeded { node: "b".into() },
            FlowEvent::NodeRunning { node: "c".into() },
            FlowEvent::NodeSucceeded { node: "c".into() },
            FlowEvent::FlowFinished {
                succeeded: 3,
                failed: 0,
                skipped: 0,
            },
        ];
        assert_eq!(events, expected);
    }

    #[test]
    fn image_values_pass_through_typed_wires() {
        let flow = doc(
            vec![
                node("img", NodeKind::Input, vec![], vec![port("image", "image")]),
                node(
                    "vlm",
                    NodeKind::Model,
                    vec![port("image", "image")],
                    vec![port("boxes", TYPE_JSON)],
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
                edge("vlm", "boxes", "save", "content"),
            ],
        );
        struct ImagePass {
            seen: Vec<(String, PortValues)>,
        }
        impl FlowExecutor for ImagePass {
            fn execute(
                &mut self,
                node: &FlowNode,
                inputs: &PortValues,
            ) -> Result<PortValues, String> {
                self.seen.push((node.id.clone(), inputs.clone()));
                let mut out = PortValues::new();
                for p in &node.outputs {
                    match node.kind {
                        NodeKind::Input => {
                            out.insert(
                                p.name.clone(),
                                PortValue::Image {
                                    mime: "image/png".into(),
                                    data_b64: "aGk=".into(),
                                },
                            );
                        }
                        NodeKind::Model => {
                            out.insert(
                                p.name.clone(),
                                PortValue::Json(serde_json::json!({
                                    "saw_image": inputs.contains_key("image")
                                })),
                            );
                        }
                        _ => {}
                    }
                }
                Ok(out)
            }
        }
        let mut exec = ImagePass { seen: Vec::new() };
        let summary = execute_flow(&flow, &mut exec, |_| {}).expect("run");
        assert!(summary.ok, "状态：{:?}", summary.states);
        // 信息流动的核心承诺：图像值从 img 端口流进 vlm，vlm 的 JSON 结论流进 save。
        let (_, vlm_inputs) = exec
            .seen
            .iter()
            .find(|(id, _)| id == "vlm")
            .expect("vlm ran");
        assert!(matches!(
            vlm_inputs.get("image"),
            Some(PortValue::Image { .. })
        ));
        let (_, save_inputs) = exec
            .seen
            .iter()
            .find(|(id, _)| id == "save")
            .expect("save ran");
        let saw = save_inputs
            .get("content")
            .and_then(|v| match v {
                PortValue::Json(value) => value.get("saw_image").and_then(|b| b.as_bool()),
                _ => None,
            })
            .expect("save 收到 vlm 的 JSON");
        assert!(saw, "vlm 应声明收到了图像输入");
    }
}
