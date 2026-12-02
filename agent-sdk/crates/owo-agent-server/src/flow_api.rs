//! Flow Studio HTTP API（M2 v1，ComfyUI 式节点流）。
//!
//! 路由（前缀 /flows）：
//!   GET    /flows                      列表（轻量摘要 + 损坏文件如实上报）
//!   POST   /flows                      新建/更新（校验先行：非法 422 附全部原因；version 服务端自增）
//!   GET    /flows/{id}                 完整文档 + 校验结果
//!   DELETE /flows/{id}                 删除（不存在 404）
//!   POST   /flows/{id}/run {model?}    → 201 {run_id}（后台执行，事件入 run 级 SSE）
//!   GET    /flows/run/{run_id}         状态快照 {states, summary}
//!   GET    /flows/run/{run_id}/events  run 级 SSE（历史重放 + 实时；帧 = FlowEvent 序列化）
//!
//! 运行态：模块内 OnceLock 注册表（run_id → FlowRunEntry）；execute_flow 放
//! tokio::spawn_blocking（引擎 trait 同步，模型/子进程经 Handle::block_on 桥回运行时）；
//! 工作目录 data_root/flow-runs/<run_id>/{outputs,code}/。
//!
//! 错误统一 (StatusCode, Json({error}))；不给 AppState 加字段。

use crate::flow_runners::ServerFlowRunner;
use crate::flow_store;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::Json;
use owo_agent_flow::{
    execute_flow, validate_flow, FlowDocument, FlowEvent, FlowRunSummary, NodeState,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, OnceLock};

type ApiResult<T> = Result<Json<T>, (StatusCode, Json<Value>)>;

fn api_err(status: StatusCode, message: impl Into<String>) -> (StatusCode, Json<Value>) {
    (status, Json(json!({ "error": message.into() })))
}

/// 一次运行的注册表条目：事件流（SSE）+ 节点状态 + 终态摘要。
pub struct FlowRunEntry {
    pub run_id: String,
    pub flow_id: String,
    pub events: Arc<crate::workflow_api::workflow_backend::WfEvents>,
    pub states: Arc<Mutex<BTreeMap<String, NodeState>>>,
    pub summary: Arc<Mutex<Option<FlowRunSummary>>>,
}

type FlowRunRegistry = Arc<Mutex<BTreeMap<String, Arc<FlowRunEntry>>>>;

fn runs_registry() -> FlowRunRegistry {
    static RUNS: OnceLock<FlowRunRegistry> = OnceLock::new();
    RUNS.get_or_init(|| Arc::new(Mutex::new(BTreeMap::new())))
        .clone()
}

fn flow_summary_row(doc: &FlowDocument) -> Value {
    json!({
        "flow_id": doc.flow_id,
        "name": doc.name,
        "version": doc.version,
        "nodes": doc.nodes.len(),
        "edges": doc.edges.len(),
    })
}

async fn list_flows(State(state): State<Arc<crate::AppState>>) -> ApiResult<Value> {
    let listing = flow_store::list_flows(&state.data_root)
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(Json(json!({
        "count": listing.flows.len(),
        "flows": listing.flows.iter().map(flow_summary_row).collect::<Vec<_>>(),
        "broken": listing.broken.iter().map(|(file, error)| json!({
            "file": file, "error": error,
        })).collect::<Vec<_>>(),
    })))
}

async fn get_flow(
    State(state): State<Arc<crate::AppState>>,
    Path(flow_id): Path<String>,
) -> ApiResult<Value> {
    let doc = flow_store::load_flow(&state.data_root, &flow_id)
        .map_err(|e| api_err(StatusCode::NOT_FOUND, e))?;
    let errors = validate_flow(&doc);
    Ok(Json(json!({
        "flow": doc,
        "valid": errors.is_empty(),
        "errors": errors,
    })))
}

async fn upsert_flow(
    State(state): State<Arc<crate::AppState>>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let raw = serde_json::to_string(&body)
        .map_err(|e| api_err(StatusCode::BAD_REQUEST, format!("请求体无效：{e}")))?;
    let doc: FlowDocument =
        flow_store::parse_flow_document(&raw).map_err(|e| api_err(StatusCode::BAD_REQUEST, e))?;
    let errors = validate_flow(&doc);
    if !errors.is_empty() {
        return Err((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": "流文档校验未通过", "errors": errors })),
        ));
    }
    let saved = flow_store::save_flow(&state.data_root, &doc)
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(Json(json!({
        "ok": true,
        "flow_id": saved.flow_id,
        "version": saved.version,
    })))
}

async fn delete_flow(
    State(state): State<Arc<crate::AppState>>,
    Path(flow_id): Path<String>,
) -> ApiResult<Value> {
    let existed = flow_store::delete_flow(&state.data_root, &flow_id)
        .map_err(|e| api_err(StatusCode::BAD_REQUEST, e))?;
    if !existed {
        return Err(api_err(
            StatusCode::NOT_FOUND,
            format!("流不存在：{flow_id}"),
        ));
    }
    Ok(Json(json!({ "ok": true, "flow_id": flow_id })))
}

/// 启动一次运行：校验通过的文档 + 可选模型覆盖；后台执行，立即返回 run_id。
async fn run_flow(
    State(state): State<Arc<crate::AppState>>,
    Path(flow_id): Path<String>,
    body: Option<Json<Value>>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    let doc = flow_store::load_flow(&state.data_root, &flow_id)
        .map_err(|e| api_err(StatusCode::NOT_FOUND, e))?;
    let errors = validate_flow(&doc);
    if !errors.is_empty() {
        return Err((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": "流文档校验未通过，先修复再运行", "errors": errors })),
        ));
    }
    let model_override = body.map(|Json(value)| value).and_then(|value| {
        value
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(str::to_string)
    });

    let run_id = format!("run-{}", uuid::Uuid::new_v4().simple());
    let run_dir = state.data_root.join("flow-runs").join(&run_id);
    for sub in ["outputs", "code"] {
        std::fs::create_dir_all(run_dir.join(sub)).map_err(|e| {
            api_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("创建运行目录失败：{e}"),
            )
        })?;
    }

    let entry = Arc::new(FlowRunEntry {
        run_id: run_id.clone(),
        flow_id: flow_id.clone(),
        events: Arc::new(crate::workflow_api::workflow_backend::WfEvents::new(256)),
        states: Arc::new(Mutex::new(
            doc.nodes
                .iter()
                .map(|n| (n.id.clone(), NodeState::Pending))
                .collect(),
        )),
        summary: Arc::new(Mutex::new(None)),
    });
    runs_registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(run_id.clone(), Arc::clone(&entry));

    let provider = state.agent.provider();
    let handle = tokio::runtime::Handle::current();
    let events = Arc::clone(&entry.events);
    let states_sink = Arc::clone(&entry.states);
    let summary_sink = Arc::clone(&entry.summary);
    let flow_for_log = doc.name.clone();
    tokio::task::spawn_blocking(move || {
        let mut runner = ServerFlowRunner::new(provider, model_override, run_dir.clone(), handle);
        let result = execute_flow(&doc, &mut runner, |event: &FlowEvent| {
            if let Ok(value) = serde_json::to_value(event) {
                let name = value
                    .get("event")
                    .and_then(Value::as_str)
                    .unwrap_or("flow_event")
                    .to_string();
                events.push(&name, &value);
            }
            match event {
                FlowEvent::NodeRunning { node } => {
                    if let Ok(mut states) = states_sink.lock() {
                        states.insert(node.clone(), NodeState::Running);
                    }
                }
                FlowEvent::NodeSucceeded { node } => {
                    if let Ok(mut states) = states_sink.lock() {
                        states.insert(node.clone(), NodeState::Succeeded);
                    }
                }
                FlowEvent::NodeFailed { node, .. } => {
                    if let Ok(mut states) = states_sink.lock() {
                        states.insert(node.clone(), NodeState::Failed);
                    }
                }
                FlowEvent::NodeSkipped { node } => {
                    if let Ok(mut states) = states_sink.lock() {
                        states.insert(node.clone(), NodeState::Skipped);
                    }
                }
                FlowEvent::FlowFinished { .. } => {}
            }
        });
        match result {
            Ok(summary) => {
                if let Ok(mut slot) = summary_sink.lock() {
                    *slot = Some(summary);
                }
                tracing::info!(
                    target: "flow_api",
                    flow = %flow_for_log,
                    ok = true,
                    "流运行完成"
                );
            }
            Err(error) => {
                // execute_flow 只在文档校验失败时 Err（运行前已校验过；防御性兜底）。
                if let Ok(mut states) = states_sink.lock() {
                    for state in states.values_mut() {
                        *state = NodeState::Skipped;
                    }
                }
                events.push("flow_error", &json!({ "error": error }));
            }
        }
    });

    Ok((
        StatusCode::CREATED,
        Json(json!({ "run_id": run_id, "flow_id": flow_id })),
    ))
}

async fn run_snapshot(Path(run_id): Path<String>) -> ApiResult<Value> {
    let entry = runs_registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&run_id)
        .cloned()
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, format!("运行不存在：{run_id}")))?;
    let states = entry
        .states
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let summary = entry
        .summary
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    Ok(Json(json!({
        "run_id": entry.run_id,
        "flow_id": entry.flow_id,
        "states": states,
        "summary": summary,
    })))
}

/// run 级 SSE：历史重放 + 实时（与 /workflow/run/…/events 同一套帧格式）。
async fn run_events(
    Path(run_id): Path<String>,
) -> Result<
    axum::response::Sse<
        impl tokio_stream::Stream<Item = Result<axum::response::sse::Event, std::convert::Infallible>>,
    >,
    (StatusCode, Json<Value>),
> {
    use tokio_stream::StreamExt;
    let entry = runs_registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&run_id)
        .cloned()
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, format!("运行不存在：{run_id}")))?;
    let history = entry.events.history();
    let receiver = entry.events.subscribe();
    let stream = tokio_stream::iter(
        history
            .into_iter()
            .map(|frame| Ok(axum::response::sse::Event::default().data(frame))),
    )
    .chain(
        tokio_stream::wrappers::BroadcastStream::new(receiver)
            .map(|item| Ok(axum::response::sse::Event::default().data(item.unwrap_or_default()))),
    );
    Ok(axum::response::Sse::new(stream).keep_alive(
        axum::response::sse::KeepAlive::new().interval(std::time::Duration::from_secs(15)),
    ))
}

pub fn router(state: Arc<crate::AppState>) -> axum::Router {
    axum::Router::new()
        .route("/flows", get(list_flows).post(upsert_flow))
        .route("/flows/{id}", get(get_flow).delete(delete_flow))
        .route("/flows/{id}/run", post(run_flow))
        .route("/flows/run/{run_id}", get(run_snapshot))
        .route("/flows/run/{run_id}/events", get(run_events))
        .with_state(state)
}
