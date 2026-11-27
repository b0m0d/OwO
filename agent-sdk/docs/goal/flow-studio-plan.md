# Flow Studio 工作流重构计划（ComfyUI 式节点流）

> 状态（2026-11-20 上午）：M1 引擎核心完成（14/14 测试绿）；M2 服务端代码完成待编译
> （Smart App Control 拦截构建，等用户关闭后跑 flow_api 集成测试 + route_contract）；
> M3 画布 UI 完成并经桩服务器端到端验证（拖拽连线/删除/检查器/SSE 实时亮灯全绿，
> 证据 docs/qa/evidence/fs-canvas-live-lighting-20261120.png）；
> M4 布局完成并验证：聊天页「流程画布」入口 → 右侧 dock 挂载同一面板、中间对话保留、
> 运行亮灯、关闭恢复（证据 docs/qa/evidence/fs-chat-dock-layout-20261120.png，零页面错误）。
> 检查器结构化编辑器完成并验证（输入节点逐端口值编辑含图片上传 base64、模型提示词、
> 代码源码/超时、JSON 高级视图双向同步；证据 fs-structured-editors-20261120.png）。
> e2e 就绪：真实凭据分割流脚本 + 输入图已备（%TEMP%\owo-pw\flow_e2e_real.py + owo-seg-demo.jpg），
> SAC 关闭 → 重编 → 一条命令点火。
> 待办：M2 编译与真实凭据 e2e、对话内 AI 建流（需服务端）、断点日志、旧模板迁移。
> 本文件是唯一权威口径，代码为准、运行证据为验收。

## 一、用户决策记录（2026-11-20）

1. **Flow 完全替代**旧「自定义工作流」（角色→建队）形态。workswarm 团队协作引擎保留，
   但不再作为工作流入口；存量模板（tech-weekly、github-release-cn-brief 等）走迁移。
2. **代码节点 = Python 子进程**（numpy/cv2 生态，本机 G:\compileTools\Python314 就绪）；
   JS 沙箱以后作为「轻量纯变换」可选运行时。
3. **节点充分自定义**：端口（名字+类型）由节点实例声明；`kind` 只决定「怎么算」。
4. **框架核心 = 信息交互流动**：类型化连线 + 输入输出端口；引擎是数据流调度器。
5. 示例（图片实例分割）只是能力验证用例，架构不绑定任何单一模型/节点。

## 二、核心抽象（crate：owo-agent-flow）

```
FlowDocument { flow_id, name, version, nodes[], edges[] }
  FlowNode { id, kind, title, inputs[PortDef], outputs[PortDef], params, position }
    PortDef { name, type }        ← 完全自定义；type 是自由标签
    NodeKind = input | model | code | output   ← 运行器语义，不是端口形状
  FlowEdge { from, from_port, to, to_port }    ← 类型化数据流
```

**类型系统 v1**：
- 保留形状标签：`image`（mime+b64）/ `text` / `json`（runtime::PortValue 三种值形状）
- 自由标签：节点可声明任意类型名（mask、bbox、embedding…），引擎按**字符串相等**校验连线
- 万能类型 `any`：仅输入侧声明时接受任何来源类型（显式声明「我不在乎」）

**运行契约（引擎强制）**：运行器返回的输出必须**精确覆盖**节点声明的输出端口——
缺端口/多端口都记节点失败。连线即数据契约，校验先行、错误一次性全量返回。

## 三、引擎语义（runtime）

- 拓扑调度（稳定 Kahn，按文档序展开）
- 失败只下传：节点失败 → 仅其下游（传递性）跳过，旁支照常执行
- 事件流：`NodeRunning / NodeSucceeded / NodeFailed / NodeSkipped / FlowFinished`
  → M2 直接映射 SSE，画布按 node id 亮灯
- 值只走连线：上游输出端口 → 下游输入端口，逐节点就位后调用运行器

## 四、运行器路线

| 运行器 | 实现 | 位置 |
|---|---|---|
| `input` | params.value 直接产值 | 引擎内置（M2） |
| `model` | params{model, prompt}；提示词要求模型按**输出端口契约**返回 JSON 对象（键=端口名）；桥到模型网关（VLM/LLM 走 OWO_MODEL_VISION/主模型档位） | server 侧（M2） |
| `code` | params{source, runtime=python}；输入 dict → 输出 dict；子进程 + 超时 + 工作区 IO 限制，复用 tool-safety 档位审批 | server 侧（M2） |
| `output` | 收值记工件（image/text/json 落 data 目录，画布可预览） | server 侧（M2） |
| 后续 | `local_onnx`（SAM/YOLO，走仓库 ORT 基建）、`subteam`（嵌套协作） | M5+ 可插拔 |

## 五、里程碑

- **M1 引擎核心**（本 crate）：文档模型 + 校验 + 拓扑执行 + 事件 + 单测
- **M2 HTTP 层**：`/flows` CRUD（版本化落盘）+ `POST /flows/{id}/run` + run SSE +
  四种运行器真跑；示例：图像输入 → VLM 标注 → 代码后处理 → 工件输出（真实凭据端到端）
- **M3 画布 UI**：ComfyUI 式拖拽/连线/缩放平移 + 运行实时亮灯 + 图像预览
- **M4 对话集成**：中间对话 + 右侧画布布局；AI 会话内增改流（复用校验/采纳门禁）
- **M5 迁移收尾**：存量角色模板 → 流模板迁移器；旧 custom-workflows 面板下线

## 六、安全边界（不变项）

- 默认 deny；模型/代码/输出节点的执行都过策略档位（与工具宿主同一条链）
- code 运行器：子进程 + 超时 + 只许工作区内 IO；高危操作走既有审批
- 凭据只经环境变量；流文档不含任何密钥

## 七、验证口径

每级交付需：单测绿（本 crate）→ 契约测试（server 路由）→ 真实凭据端到端（示例分割流）→
桌面画布实际点验。未验证的级别如实标注，不得互相冒充。
