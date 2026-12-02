//! Flow Studio `/flows` HTTP 集成测试（M2）。
//!
//! 走真实路由（bearer + tower oneshot）：CRUD + 校验门禁（422 附全部原因）+
//! 后台运行（canned 模型 provider 按端口契约回 JSON）+ 快照轮询 + run 级 SSE 历史帧。
//! 工件落 `data_root/flow-runs/<run_id>/outputs/`。

use owo_agent_core::gateway::{ChatMessage, ModelOutput, ModelProvider};
use owo_agent_core::permissions::Policy;
use owo_agent_core::sqlite_store::SqliteSessionStore;
use owo_agent_core::tools::ToolRegistry;
use owo_agent_core::Agent;
use serde_json::{json, Value};
use std::sync::Arc;
use tower::ServiceExt;

/// 桩 provider：模型节点按输出端口契约返回固定 JSON（label:text + boxes:json）。
struct CannedProvider;

#[async_trait::async_trait]
impl ModelProvider for CannedProvider {
    async fn complete(
        &self,
        _messages: &[ChatMessage],
        _tools: &[owo_agent_core::ToolSpec],
    ) -> Result<ModelOutput, String> {
        Ok(ModelOutput::Text(
            r#"{"label": "ok", "boxes": {"count": 2}}"#.to_string(),
        ))
    }
}

struct Fixture {
    state: Arc<owo_agent_server::AppState>,
    temp: tempfile::TempDir,
}

fn fixture() -> Fixture {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let agent = Agent::new(
        Arc::new(CannedProvider),
        ToolRegistry::new(),
        Policy::new(&workspace),
        Default::default(),
    );
    let store = SqliteSessionStore::open(&workspace.join("index.db")).unwrap();
    let state = Arc::new(owo_agent_server::AppState::new(
        agent,
        store,
        workspace.join("traces"),
        temp.path().to_path_buf(),
        workspace,
    ));
    Fixture { state, temp }
}

async fn call(
    state: &Arc<owo_agent_server::AppState>,
    method: &str,
    path: &str,
    body: Option<&str>,
) -> (u16, Value) {
    use axum::http::{header, Method, Request};
    let app = owo_agent_server::build_router(Arc::clone(state));
    let mut builder = Request::builder()
        .method(Method::from_bytes(method.as_bytes()).unwrap())
        .uri(path)
        .header(
            header::AUTHORIZATION,
            format!("Bearer {}", state.auth_token.token()),
        );
    if body.is_some() {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    let request = match body {
        Some(body) => builder
            .body(axum::body::Body::from(body.to_string()))
            .unwrap(),
        None => builder.body(axum::body::Body::empty()).unwrap(),
    };
    let resp = app.oneshot(request).await.unwrap();
    let status = resp.status().as_u16();
    let bytes = axum::body::to_bytes(resp.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap();
    let value = if bytes.is_empty() {
        json!(null)
    } else {
        serde_json::from_slice(&bytes).unwrap_or(json!(null))
    };
    (status, value)
}

/// 合法的三节点流：input(text) → model(label:text, boxes:json) → output(content:json)。
fn model_flow_body() -> String {
    json!({
        "flow_id": "seg-test",
        "name": "分割测试流",
        "nodes": [
            {
                "id": "src",
                "kind": "input",
                "outputs": [{ "name": "v", "type": "text" }],
                "params": { "values": { "v": { "type": "text", "text": "找出所有实例" } } }
            },
            {
                "id": "vlm",
                "kind": "model",
                "inputs": [{ "name": "v", "type": "text" }],
                "outputs": [
                    { "name": "label", "type": "text" },
                    { "name": "boxes", "type": "json" }
                ],
                "params": { "prompt": "按端口契约输出" }
            },
            {
                "id": "save",
                "kind": "output",
                "inputs": [{ "name": "content", "type": "json" }]
            }
        ],
        "edges": [
            { "from": "src", "from_port": "v", "to": "vlm", "to_port": "v" },
            { "from": "vlm", "from_port": "boxes", "to": "save", "to_port": "content" }
        ]
    })
    .to_string()
}

#[tokio::test]
async fn flows_crud_roundtrip_and_validation_gate() {
    let Fixture { state, temp } = fixture();
    let _ = &temp;

    // 创建 → 版本 1；再存 → 版本 2（服务端自增，忽略客户端 version）。
    let (status, body) = call(&state, "POST", "/flows", Some(&model_flow_body())).await;
    assert_eq!(status, 200, "保存应 200：{body}");
    assert_eq!(body["version"], 1);
    let (status, body) = call(&state, "POST", "/flows", Some(&model_flow_body())).await;
    assert_eq!(status, 200);
    assert_eq!(body["version"], 2, "版本必须服务端自增：{body}");

    // 列表 + 单条读取。
    let (status, list) = call(&state, "GET", "/flows", None).await;
    assert_eq!(status, 200);
    assert_eq!(list["count"], 1, "列表应含一条：{list}");
    assert_eq!(list["flows"][0]["flow_id"], "seg-test");
    let (status, doc) = call(&state, "GET", "/flows/seg-test", None).await;
    assert_eq!(status, 200);
    assert_eq!(doc["valid"], true, "合法流应通过校验：{doc}");

    // 非法流：类型不相容 → 422 附全部原因，不落盘。
    let bad = json!({
        "flow_id": "bad-flow",
        "name": "坏流",
        "nodes": [
            { "id": "a", "kind": "input", "outputs": [{ "name": "v", "type": "text" }] },
            { "id": "b", "kind": "code", "inputs": [{ "name": "v", "type": "json" }],
              "outputs": [{ "name": "r", "type": "json" }] }
        ],
        "edges": [ { "from": "a", "from_port": "v", "to": "b", "to_port": "v" } ]
    })
    .to_string();
    let (status, errors) = call(&state, "POST", "/flows", Some(&bad)).await;
    assert_eq!(status, 422, "非法流必须 422：{errors}");
    assert!(
        errors["errors"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e.as_str().unwrap_or("").contains("类型不相容")),
        "应报告类型错误：{errors}"
    );
    let (status, _) = call(&state, "GET", "/flows/bad-flow", None).await;
    assert_eq!(status, 404, "校验失败的流不得落盘");

    // 不存在/删除。
    let (status, _) = call(&state, "GET", "/flows/no-such", None).await;
    assert_eq!(status, 404);
    let (status, _) = call(&state, "DELETE", "/flows/no-such", None).await;
    assert_eq!(status, 404);
    let (status, _) = call(&state, "DELETE", "/flows/seg-test", None).await;
    assert_eq!(status, 200);
    let (status, _) = call(&state, "GET", "/flows/seg-test", None).await;
    assert_eq!(status, 404, "删除后不可再读");
}

#[tokio::test]
async fn flow_run_executes_nodes_streams_events_and_writes_artifacts() {
    let Fixture { state, temp } = fixture();
    let (status, body) = call(&state, "POST", "/flows", Some(&model_flow_body())).await;
    assert_eq!(status, 200, "预置流失败：{body}");

    let (status, body) = call(&state, "POST", "/flows/seg-test/run", Some("{}")).await;
    assert_eq!(status, 201, "运行应 201 受理：{body}");
    let run_id = body["run_id"].as_str().expect("run_id").to_string();
    assert!(run_id.starts_with("run-"), "run_id 形态：{run_id}");

    // 轮询快照直到终态（canned provider，毫秒级完成）。
    let mut summary = Value::Null;
    for _ in 0..200 {
        let (status, snap) = call(&state, "GET", &format!("/flows/run/{run_id}"), None).await;
        assert_eq!(status, 200, "快照应 200：{snap}");
        if !snap["summary"].is_null() {
            summary = snap["summary"].clone();
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(summary["ok"], true, "三节点链应全绿：{summary}");
    assert_eq!(summary["succeeded"], 3);
    assert_eq!(summary["failed"], 0);
    assert_eq!(summary["skipped"], 0);

    // 工件落盘（output 节点把 boxes json 写进 outputs/content.json）。
    let artifact = temp
        .path()
        .join("flow-runs")
        .join(&run_id)
        .join("outputs")
        .join("content.json");
    let saved = std::fs::read_to_string(&artifact)
        .unwrap_or_else(|e| panic!("工件应落盘 {}：{e}", artifact.display()));
    assert!(
        saved.contains("\"count\": 2"),
        "工件内容应来自模型输出：{saved}"
    );

    // run 级 SSE：历史重放应包含全部节点事件与终态帧。
    let sse = sse_history(&state, &run_id).await;
    assert!(sse.contains("node_running"), "SSE 应含 node_running：{sse}");
    assert!(
        sse.contains("node_succeeded"),
        "SSE 应含 node_succeeded：{sse}"
    );
    assert!(
        sse.contains("flow_finished"),
        "SSE 应含 flow_finished：{sse}"
    );

    // 未知 run → 404（路由在、资源不在）。
    let (status, _) = call(&state, "GET", "/flows/run/no-such-run", None).await;
    assert_eq!(status, 404);
    let (status, _) = call(&state, "GET", "/flows/run/no-such-run/events", None).await;
    assert_eq!(status, 404);
}

/// 读取 SSE 响应的历史帧（读到 flow_finished 或超时即返回；流本身常开不读完）。
async fn sse_history(state: &Arc<owo_agent_server::AppState>, run_id: &str) -> String {
    use axum::http::{header, Method, Request};
    use futures_util::StreamExt;
    let app = owo_agent_server::build_router(Arc::clone(state));
    let request = Request::builder()
        .method(Method::GET)
        .uri(format!("/flows/run/{run_id}/events"))
        .header(
            header::AUTHORIZATION,
            format!("Bearer {}", state.auth_token.token()),
        )
        .body(axum::body::Body::empty())
        .unwrap();
    let resp = app.oneshot(request).await.unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    let content_type = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    assert!(
        content_type.contains("text/event-stream"),
        "SSE content-type：{content_type}"
    );
    let mut stream = resp.into_body().into_data_stream();
    let mut collected = String::new();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while std::time::Instant::now() < deadline {
        let next = tokio::time::timeout(std::time::Duration::from_millis(300), stream.next()).await;
        match next {
            Ok(Some(Ok(bytes))) => {
                collected.push_str(&String::from_utf8_lossy(&bytes));
                if collected.contains("flow_finished") {
                    break;
                }
            }
            _ => break,
        }
    }
    collected
}
