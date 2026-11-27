//! Flow Studio 流引擎内核：文档模型 + 校验 + 拓扑执行 + 事件流。
//!
//! 范式（用户决策 2026-11-20）：ComfyUI 式**类型化节点数据流**，取代「角色→建队」形态。
//! 节点充分自定义——端口（名字+类型）由节点实例声明，`kind` 只是运行器语义；
//! 框架的核心是信息交互流动：上游输出端口 → 类型化连线 → 下游输入端口。

pub mod doc;
pub mod runtime;

pub use doc::{
    validate_flow, FlowDocument, FlowEdge, FlowNode, NodeKind, PortDef, ANY_TYPE, TYPE_IMAGE,
    TYPE_JSON, TYPE_TEXT,
};
pub use runtime::{
    execute_flow, FlowEvent, FlowExecutor, FlowRunSummary, NodeState, PortValue, PortValues,
};
