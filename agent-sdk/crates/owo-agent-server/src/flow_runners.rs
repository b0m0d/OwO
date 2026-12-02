//! Flow Studio 服务端运行器（M2）：实现 `owo_agent_flow::FlowExecutor`。
//!
//! * `input`  产值：params.values[端口] → PortValue（text/json/image）。
//! * `model`  调模型网关：输入值（含图像）+ 输出端口契约 → 一次非流式调用，
//!            模型按契约返回 JSON（键=端口名）；图像走多模态 data URL。
//! * `code`   Python 子进程：stdin JSON（inputs）→ stdout JSON（outputs），
//!            `-I` 隔离模式、独立 scratch 目录、超时上限 300s、kill_on_drop。
//! * `output` 收工件：输入值落 `run_dir/outputs/`（image 解码为二进制文件）。
//!
//! 引擎 trait 是同步的：模型/子进程经 `Handle::block_on` 桥到 tokio 运行时
//!（flow_api 把整个 execute_flow 放进 spawn_blocking，此处不嵌套异步上下文）。

use base64::Engine;
use owo_agent_core::gateway::{ChatMessage, MessageImage, ModelOutput, ModelProvider};
use owo_agent_flow::{FlowExecutor, FlowNode, NodeKind, PortValue, PortValues};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

const MODEL_TIMEOUT: Duration = Duration::from_secs(300);
const CODE_TIMEOUT_DEFAULT_SECS: u64 = 60;
const CODE_TIMEOUT_MAX_SECS: u64 = 300;
/// stdout/stderr 进错误消息的最大长度（防把节点失败原因撑爆 SSE 帧）。
const ERROR_DETAIL_MAX_CHARS: usize = 400;

pub struct ServerFlowRunner {
    provider: Arc<dyn ModelProvider>,
    model_override: Option<String>,
    run_dir: PathBuf,
    handle: tokio::runtime::Handle,
}

impl ServerFlowRunner {
    pub fn new(
        provider: Arc<dyn ModelProvider>,
        model_override: Option<String>,
        run_dir: PathBuf,
        handle: tokio::runtime::Handle,
    ) -> Self {
        Self {
            provider,
            model_override,
            run_dir,
            handle,
        }
    }

    fn outputs_dir(&self) -> PathBuf {
        self.run_dir.join("outputs")
    }

    fn code_dir(&self) -> PathBuf {
        self.run_dir.join("code")
    }
}

/// JSON 值形态 → PortValue（input 节点 params 与 code 节点 stdout 共用）。
fn port_value_from_json(entry: &Value) -> Result<PortValue, String> {
    let kind = entry
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| "值缺少 type 字段（text/json/image 之一）".to_string())?;
    match kind {
        "text" => Ok(PortValue::Text(
            entry
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| "text 值缺少 text 字段".to_string())?
                .to_string(),
        )),
        "json" => Ok(PortValue::Json(
            entry
                .get("json")
                .cloned()
                .ok_or_else(|| "json 值缺少 json 字段".to_string())?,
        )),
        "image" => Ok(PortValue::Image {
            mime: entry
                .get("mime")
                .and_then(Value::as_str)
                .unwrap_or("image/png")
                .to_string(),
            data_b64: entry
                .get("data_b64")
                .and_then(Value::as_str)
                .ok_or_else(|| "image 值缺少 data_b64 字段".to_string())?
                .to_string(),
        }),
        other => Err(format!("未知值类型：{other}（合法：text/json/image）")),
    }
}

/// PortValue → JSON 值形态（code 节点 stdin 共用）。
fn port_value_to_json(value: &PortValue) -> Value {
    match value {
        PortValue::Text(text) => json!({ "type": "text", "text": text }),
        PortValue::Json(inner) => json!({ "type": "json", "json": inner }),
        PortValue::Image { mime, data_b64 } => {
            json!({ "type": "image", "mime": mime, "data_b64": data_b64 })
        }
    }
}

fn truncate_detail(raw: &str) -> String {
    let mut text = raw.to_string();
    if text.chars().count() > ERROR_DETAIL_MAX_CHARS {
        let cut: String = text.chars().take(ERROR_DETAIL_MAX_CHARS).collect();
        text = format!("{cut}…（截断）");
    }
    text
}

/// 按平台返回 Python 解释器候选顺序：
/// Windows 优先 `python`（避免命中 Microsoft Store 的 `python3.exe` 占位 stub），
/// 非 Windows（Linux/macOS）优先 `python3` 并回退 `python`。
fn python_candidates() -> &'static [&'static str] {
    #[cfg(windows)]
    {
        &["python", "python3"]
    }
    #[cfg(not(windows))]
    {
        &["python3", "python"]
    }
}

fn spawn_python_with_candidates(
    candidates: &[&str],
    script_path: &std::path::Path,
    dir: &std::path::Path,
) -> Result<tokio::process::Child, String> {
    let mut last_error: Option<std::io::Error> = None;
    for candidate in candidates {
        match tokio::process::Command::new(candidate)
            .arg("-I")
            .arg(script_path)
            .current_dir(dir)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
        {
            Ok(child) => return Ok(child),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                last_error = Some(error);
            }
            Err(error) => {
                return Err(format!(
                    "启动 {candidate} 失败（{error}）：代码节点需要本机 python 可用"
                ));
            }
        }
    }
    let tried = candidates.join("/");
    let detail = last_error
        .map(|error| error.to_string())
        .unwrap_or_else(|| "未配置可用解释器".to_string());
    Err(format!(
        "启动 python 失败（已尝试 {tried}：{detail}）：代码节点需要本机 python 可用"
    ))
}

impl FlowExecutor for ServerFlowRunner {
    fn execute(&mut self, node: &FlowNode, inputs: &PortValues) -> Result<PortValues, String> {
        match node.kind {
            NodeKind::Input => self.run_input(node),
            NodeKind::Output => self.run_output(node, inputs),
            NodeKind::Model => self.run_model(node, inputs),
            NodeKind::Code => self.run_code(node, inputs),
        }
    }
}

impl ServerFlowRunner {
    /// input：从 params.values 按端口名取值；缺端口 = 节点失败（契约明确）。
    fn run_input(&self, node: &FlowNode) -> Result<PortValues, String> {
        let values = node
            .params
            .get("values")
            .and_then(Value::as_object)
            .ok_or_else(|| {
                format!(
                    "input 节点 {} 缺少 params.values（按输出端口名给值）",
                    node.id
                )
            })?;
        let mut out = PortValues::new();
        for port in &node.outputs {
            let entry = values.get(&port.name).ok_or_else(|| {
                format!("input 节点 {} 缺少输出端口「{}」的值", node.id, port.name)
            })?;
            out.insert(port.name.clone(), port_value_from_json(entry)?);
        }
        Ok(out)
    }

    /// output：把每个输入端口的值落成文件（text/json/image）。
    fn run_output(&self, node: &FlowNode, inputs: &PortValues) -> Result<PortValues, String> {
        let dir = self.outputs_dir();
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("output 节点 {} 创建输出目录失败：{e}", node.id))?;
        for (port, value) in inputs {
            let path = match value {
                PortValue::Text(text) => {
                    let path = dir.join(format!("{port}.txt"));
                    std::fs::write(&path, text.as_bytes())
                        .map_err(|e| format!("写 {port}.txt 失败：{e}"))?;
                    path
                }
                PortValue::Json(inner) => {
                    let path = dir.join(format!("{port}.json"));
                    let raw = serde_json::to_string_pretty(inner)
                        .map_err(|e| format!("序列化 {port}.json 失败：{e}"))?;
                    std::fs::write(&path, raw.as_bytes())
                        .map_err(|e| format!("写 {port}.json 失败：{e}"))?;
                    path
                }
                PortValue::Image { mime, data_b64 } => {
                    let extension = match mime.as_str() {
                        "image/jpeg" => "jpg",
                        "image/webp" => "webp",
                        "image/gif" => "gif",
                        _ => "png",
                    };
                    let path = dir.join(format!("{port}.{extension}"));
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(data_b64.trim())
                        .map_err(|e| format!("端口 {port} 的 base64 无效：{e}"))?;
                    std::fs::write(&path, &bytes)
                        .map_err(|e| format!("写 {port}.{extension} 失败：{e}"))?;
                    path
                }
            };
            tracing::debug!(target: "flow_runners", node = %node.id, artifact = %path.display(), "output 节点落盘");
        }
        Ok(PortValues::new())
    }

    /// model：输入值 + 输出端口契约 → 一次模型调用 → 按端口解析 JSON。
    fn run_model(&self, node: &FlowNode, inputs: &PortValues) -> Result<PortValues, String> {
        let prompt = node
            .params
            .get("prompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(str::to_string)
            .or_else(|| node.title.clone())
            .unwrap_or_else(|| "处理输入值，并严格按输出端口契约返回结果。".to_string());

        let inputs_json: serde_json::Map<String, Value> = inputs
            .iter()
            .map(|(port, value)| (port.clone(), port_value_to_json(value)))
            .collect();

        let contract: Vec<String> = node
            .outputs
            .iter()
            .map(|port| format!("- 端口「{}」：类型 {}", port.name, port.ty))
            .collect();

        let images: Vec<MessageImage> = inputs
            .values()
            .filter_map(|value| match value {
                PortValue::Image { mime, data_b64 } => Some(MessageImage::from_url(format!(
                    "data:{mime};base64,{}",
                    data_b64.trim()
                ))),
                _ => None,
            })
            .collect();

        let system = "你是工作流中的一个模型节点执行器。只输出一个 JSON 对象：\
键为输出端口名，值为该端口类型对应的结果（text 端口给字符串，其余端口给 JSON 值）。\
不要输出解释、注释或 Markdown 代码围栏，只输出 JSON 对象本身。";
        let user_text = format!(
            "任务：{prompt}\n\n输入端口值：\n{}\n\n输出端口契约：\n{}",
            serde_json::to_string_pretty(&Value::Object(inputs_json))
                .map_err(|e| format!("序列化输入失败：{e}"))?,
            contract.join("\n")
        );
        let user = if images.is_empty() {
            ChatMessage::user(user_text)
        } else {
            ChatMessage::user_with_images(user_text, images)
        };
        let messages = vec![ChatMessage::system(system.to_string()), user];

        let provider = Arc::clone(&self.provider);
        let model = self.model_override.clone();
        let result = self.handle.block_on(async {
            tokio::time::timeout(
                MODEL_TIMEOUT,
                provider.complete_with_model(model.as_deref(), &messages, &[]),
            )
            .await
        });
        let text = match result {
            Ok(Ok(ModelOutput::Text(text))) => text,
            Ok(Ok(ModelOutput::ToolCalls(_))) => {
                return Err(format!("模型节点 {} 返回了工具调用（不支持）", node.id))
            }
            Ok(Err(error)) => {
                return Err(format!(
                    "模型节点 {} 调用失败：{}",
                    node.id,
                    truncate_detail(&error)
                ))
            }
            Err(_) => {
                return Err(format!(
                    "模型节点 {} 调用超时（>{}s）",
                    node.id,
                    MODEL_TIMEOUT.as_secs()
                ))
            }
        };

        let Some(json_slice) = owo_agent_core::workflow_draft::extract_json_object(&text) else {
            return Err(format!(
                "模型节点 {} 未返回 JSON 对象：{}",
                node.id,
                truncate_detail(&text)
            ));
        };
        let parsed: Value = serde_json::from_str(json_slice.trim())
            .map_err(|e| format!("模型节点 {} 的 JSON 无效：{e}", node.id))?;
        let object = parsed
            .as_object()
            .ok_or_else(|| format!("模型节点 {} 的返回不是 JSON 对象", node.id))?;

        let mut out = PortValues::new();
        for port in &node.outputs {
            let value = object
                .get(&port.name)
                .ok_or_else(|| format!("模型节点 {} 的返回缺少端口「{}」", node.id, port.name))?;
            if port.ty == "text" {
                let text = value.as_str().ok_or_else(|| {
                    format!(
                        "模型节点 {} 端口「{}」要求 text，返回了非字符串",
                        node.id, port.name
                    )
                })?;
                out.insert(port.name.clone(), PortValue::Text(text.to_string()));
            } else {
                out.insert(port.name.clone(), PortValue::Json(value.clone()));
            }
        }
        Ok(out)
    }

    /// code：Python 子进程，stdin=inputs，stdout=outputs；超时上限 300s。
    fn run_code(&self, node: &FlowNode, inputs: &PortValues) -> Result<PortValues, String> {
        let source = node
            .params
            .get("source")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("code 节点 {} 缺少 params.source", node.id))?
            .to_string();
        let timeout_secs = node
            .params
            .get("timeout_secs")
            .and_then(Value::as_u64)
            .unwrap_or(CODE_TIMEOUT_DEFAULT_SECS)
            .clamp(1, CODE_TIMEOUT_MAX_SECS);

        let dir = self.code_dir();
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("code 节点 {} 创建 scratch 目录失败：{e}", node.id))?;
        let script = dir.join(format!("{}.py", node.id));
        std::fs::write(&script, source.as_bytes())
            .map_err(|e| format!("code 节点 {} 写脚本失败：{e}", node.id))?;

        let payload = json!({
            "inputs": inputs
                .iter()
                .map(|(port, value)| (port.clone(), port_value_to_json(value)))
                .collect::<serde_json::Map<String, Value>>(),
        });
        let payload_bytes = serde_json::to_vec(&payload)
            .map_err(|e| format!("code 节点 {} 序列化输入失败：{e}", node.id))?;
        let script_path = script.clone();
        let timeout = Duration::from_secs(timeout_secs);
        let output = self.handle.block_on(async {
            use tokio::io::AsyncWriteExt;
            let mut child = spawn_python_with_candidates(python_candidates(), &script_path, &dir)?;
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(&payload_bytes).await;
                let _ = stdin.shutdown().await;
                drop(stdin);
            }
            match tokio::time::timeout(timeout, child.wait_with_output()).await {
                Ok(Ok(output)) => Ok(output),
                Ok(Err(error)) => Err(format!("等待 python 进程失败：{error}")),
                Err(_) => Err(format!(
                    "code 节点 {} 超时（>{}s），已终止",
                    node.id, timeout_secs
                )),
            }
        })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "code 节点 {} 退出码 {}：{}",
                node.id,
                output.status.code().unwrap_or(-1),
                truncate_detail(&stderr)
            ));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let parsed: Value = serde_json::from_str(stdout.trim())
            .map_err(|e| format!("code 节点 {} 的 stdout 不是 JSON：{e}", node.id))?;
        let outputs_object = parsed
            .get("outputs")
            .and_then(Value::as_object)
            .ok_or_else(|| format!("code 节点 {} 的 stdout 缺少 outputs 对象", node.id))?;

        let mut out = PortValues::new();
        for port in &node.outputs {
            let entry = outputs_object
                .get(&port.name)
                .ok_or_else(|| format!("code 节点 {} 的返回缺少端口「{}」", node.id, port.name))?;
            out.insert(port.name.clone(), port_value_from_json(entry)?);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use owo_agent_flow::{FlowDocument, FlowEdge, PortDef};

    struct CannedProvider;

    #[async_trait::async_trait]
    impl ModelProvider for CannedProvider {
        async fn complete(
            &self,
            _messages: &[ChatMessage],
            _tools: &[owo_agent_core::ToolSpec],
        ) -> Result<ModelOutput, String> {
            Ok(ModelOutput::Text(
                r#"{"summary": {"instances": 3}, "label": "ok"}"#.to_string(),
            ))
        }
    }

    fn runner(temp: &tempfile::TempDir) -> ServerFlowRunner {
        ServerFlowRunner::new(
            Arc::new(CannedProvider),
            None,
            temp.path().join("run-1"),
            tokio::runtime::Handle::current(),
        )
    }

    fn model_node() -> FlowNode {
        FlowNode {
            id: "vlm".into(),
            kind: NodeKind::Model,
            title: Some("分割".into()),
            inputs: vec![PortDef {
                name: "image".into(),
                ty: "image".into(),
            }],
            outputs: vec![
                PortDef {
                    name: "summary".into(),
                    ty: "json".into(),
                },
                PortDef {
                    name: "label".into(),
                    ty: "text".into(),
                },
            ],
            params: json!({ "prompt": "找出所有实例" }),
            position: None,
        }
    }

    fn node_inputs() -> PortValues {
        let mut inputs = PortValues::new();
        inputs.insert(
            "image".into(),
            PortValue::Image {
                mime: "image/png".into(),
                data_b64: "aGk=".into(),
            },
        );
        inputs
    }

    #[tokio::test]
    async fn input_node_produces_port_values_from_params() {
        let temp = tempfile::tempdir().unwrap();
        let node = FlowNode {
            id: "src".into(),
            kind: NodeKind::Input,
            title: None,
            inputs: vec![],
            outputs: vec![PortDef {
                name: "v".into(),
                ty: "text".into(),
            }],
            params: json!({ "values": { "v": { "type": "text", "text": "你好" } } }),
            position: None,
        };
        let out = runner(&temp).execute(&node, &PortValues::new()).unwrap();
        assert_eq!(out.get("v"), Some(&PortValue::Text("你好".into())));
    }

    #[tokio::test]
    async fn input_node_missing_port_value_is_an_error() {
        let temp = tempfile::tempdir().unwrap();
        let node = FlowNode {
            id: "src".into(),
            kind: NodeKind::Input,
            title: None,
            inputs: vec![],
            outputs: vec![PortDef {
                name: "v".into(),
                ty: "text".into(),
            }],
            params: json!({ "values": {} }),
            position: None,
        };
        let error = runner(&temp)
            .execute(&node, &PortValues::new())
            .unwrap_err();
        assert!(error.contains("缺少输出端口「v」"), "实际：{error}");
    }

    /// 生产路径在 spawn_blocking 线程里执行（flow_api）——测试同形态：
    /// 测试体捕获 Handle 后 await spawn_blocking，避免「runtime from within a runtime」。
    /// handle 必须在 async 上下文捕获后 move 进闭包（阻塞线程上 Handle::current() 不可用）。
    #[tokio::test]
    async fn model_node_calls_provider_and_maps_ports() {
        let temp = tempfile::tempdir().unwrap();
        let node = model_node();
        let inputs = node_inputs();
        let handle = tokio::runtime::Handle::current();
        let run_dir = temp.path().join("run-1").to_path_buf();
        let out = tokio::task::spawn_blocking(move || {
            let mut runner = ServerFlowRunner::new(Arc::new(CannedProvider), None, run_dir, handle);
            runner.execute(&node, &inputs)
        })
        .await
        .expect("spawn_blocking panicked")
        .expect("模型节点执行失败");
        assert_eq!(
            out.get("summary"),
            Some(&PortValue::Json(json!({ "instances": 3 })))
        );
        assert_eq!(out.get("label"), Some(&PortValue::Text("ok".into())));
    }

    #[tokio::test]
    async fn output_node_writes_artifacts_and_image_decodes() {
        let temp = tempfile::tempdir().unwrap();
        let node = FlowNode {
            id: "save".into(),
            kind: NodeKind::Output,
            title: None,
            inputs: vec![
                PortDef {
                    name: "content".into(),
                    ty: "json".into(),
                },
                PortDef {
                    name: "shot".into(),
                    ty: "image".into(),
                },
            ],
            outputs: vec![],
            params: json!({}),
            position: None,
        };
        let mut inputs = PortValues::new();
        inputs.insert("content".into(), PortValue::Json(json!({ "a": 1 })));
        inputs.insert(
            "shot".into(),
            PortValue::Image {
                mime: "image/png".into(),
                data_b64: "aGk=".into(),
            },
        );
        runner(&temp).execute(&node, &inputs).unwrap();
        let outputs = temp.path().join("run-1").join("outputs");
        let saved_json = std::fs::read_to_string(outputs.join("content.json")).unwrap();
        assert!(saved_json.contains("\"a\": 1"));
        let saved_png = std::fs::read(outputs.join("shot.png")).unwrap();
        assert_eq!(saved_png, b"hi", "base64 应解码为原始字节");
    }

    #[tokio::test]
    async fn code_node_runs_python_and_returns_outputs() {
        let temp = tempfile::tempdir().unwrap();
        let node = FlowNode {
            id: "post".into(),
            kind: NodeKind::Code,
            title: None,
            inputs: vec![PortDef {
                name: "boxes".into(),
                ty: "json".into(),
            }],
            outputs: vec![PortDef {
                name: "count".into(),
                ty: "json".into(),
            }],
            params: json!({
                "source": r#"
import json, sys
data = json.load(sys.stdin)
boxes = data["inputs"]["boxes"]["json"]
print(json.dumps({ "outputs": { "count": { "type": "json", "json": { "n": len(boxes) } } } }))
"#
            }),
            position: None,
        };
        let mut inputs = PortValues::new();
        inputs.insert("boxes".into(), PortValue::Json(json!([{"x":1},{"x":2}])));
        let handle = tokio::runtime::Handle::current();
        let run_dir = temp.path().join("run-1").to_path_buf();
        let out = tokio::task::spawn_blocking(move || {
            let mut runner = ServerFlowRunner::new(Arc::new(CannedProvider), None, run_dir, handle);
            runner.execute(&node, &inputs)
        })
        .await
        .expect("spawn_blocking panicked")
        .expect("代码节点执行失败");
        assert_eq!(out.get("count"), Some(&PortValue::Json(json!({ "n": 2 }))));
    }

    #[tokio::test]
    async fn code_node_missing_python_or_bad_stdout_gives_clear_error() {
        let temp = tempfile::tempdir().unwrap();
        let node = FlowNode {
            id: "bad".into(),
            kind: NodeKind::Code,
            title: None,
            inputs: vec![],
            outputs: vec![PortDef {
                name: "v".into(),
                ty: "json".into(),
            }],
            params: json!({ "source": "print('not json')" }),
            position: None,
        };
        let handle = tokio::runtime::Handle::current();
        let run_dir = temp.path().join("run-1").to_path_buf();
        let error = tokio::task::spawn_blocking(move || {
            let mut runner = ServerFlowRunner::new(Arc::new(CannedProvider), None, run_dir, handle);
            runner.execute(&node, &PortValues::new())
        })
        .await
        .expect("spawn_blocking panicked")
        .expect_err("缺 python 或非 JSON stdout 均应失败");
        assert!(
            error.contains("stdout") || error.contains("启动 python 失败"),
            "缺 python 或非 JSON 输出均要可读报错：{error}"
        );
    }

    #[test]
    fn python_candidates_order_matches_platform() {
        #[cfg(windows)]
        assert_eq!(python_candidates(), &["python", "python3"]);
        #[cfg(not(windows))]
        assert_eq!(python_candidates(), &["python3", "python"]);
    }

    #[tokio::test]
    async fn code_node_missing_python_candidates_reports_tried_names() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("noop.py");
        std::fs::write(&script, "print('{}')").unwrap();
        let error = spawn_python_with_candidates(
            &[
                "definitely-missing-python-owo-1",
                "definitely-missing-python-owo-2",
            ],
            &script,
            temp.path(),
        )
        .expect_err("全部候选缺失时应返回错误");
        assert!(error.contains("启动 python 失败"), "实际：{error}");
        assert!(
            error.contains("definitely-missing-python-owo-1"),
            "实际：{error}"
        );
        assert!(
            error.contains("definitely-missing-python-owo-2"),
            "实际：{error}"
        );
        assert!(
            error.contains("代码节点需要本机 python 可用"),
            "实际：{error}"
        );
    }

    #[tokio::test]
    async fn full_segmentation_flow_runs_end_to_end_with_canned_model() {
        use owo_agent_flow::execute_flow;
        let temp = tempfile::tempdir().unwrap();
        let doc = FlowDocument {
            flow_id: "seg".into(),
            name: "分割".into(),
            version: 1,
            nodes: vec![
                FlowNode {
                    id: "img".into(),
                    kind: NodeKind::Input,
                    title: None,
                    inputs: vec![],
                    outputs: vec![PortDef {
                        name: "image".into(),
                        ty: "image".into(),
                    }],
                    params: json!({
                        "values": { "image": { "type": "image", "mime": "image/png", "data_b64": "aGk=" } }
                    }),
                    position: None,
                },
                model_node(),
                FlowNode {
                    id: "save".into(),
                    kind: NodeKind::Output,
                    title: None,
                    inputs: vec![PortDef {
                        name: "content".into(),
                        ty: "json".into(),
                    }],
                    outputs: vec![],
                    params: json!({}),
                    position: None,
                },
            ],
            edges: vec![
                FlowEdge {
                    from: "img".into(),
                    from_port: "image".into(),
                    to: "vlm".into(),
                    to_port: "image".into(),
                },
                FlowEdge {
                    from: "vlm".into(),
                    from_port: "summary".into(),
                    to: "save".into(),
                    to_port: "content".into(),
                },
            ],
        };
        let handle = tokio::runtime::Handle::current();
        let run_dir = temp.path().join("run-2").to_path_buf();
        let summary = tokio::task::spawn_blocking(move || {
            let mut runner = ServerFlowRunner::new(Arc::new(CannedProvider), None, run_dir, handle);
            execute_flow(&doc, &mut runner, |_| {})
        })
        .await
        .expect("spawn_blocking panicked")
        .expect("流执行失败");
        assert!(summary.ok, "状态：{:?}", summary.states);
        let outputs = temp.path().join("run-2").join("outputs");
        assert!(outputs.join("content.json").exists(), "工件应落盘");
    }
}
