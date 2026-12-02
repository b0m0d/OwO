# OwO Agent 快速回归报告 · Magpie / DeepSeek V4.1 Flash

2026-11-24 20:02:20–20:03:45（北京时间）

批次 `magpie-deepseek-flash-smoke-20261124-200218`

**5/5 通过，40/40 个自动检查通过。** 本次使用 OwO 单 Agent 执行固定快速套件，每题 1 次，修复重跑 0 次。模型为 `tokenfutureowo/cn:deepseek-v4.1-flash`，由本机 Magpie 的 `http://127.0.0.1:3425/v1` 转发。

| 指标 | 结果 |
| --- | ---: |
| 已执行 / 计划 | 5/5 |
| 失败 / 错误 / 超时 / 取消 | 0 / 0 / 0 / 0 |
| 逐题耗时合计 | 84.24 秒 |
| 单题平均 / 中位耗时 | 16.85 / 17.70 秒 |
| 模型调用 / 工具调用 | 20 / 21 |
| 输入 / 输出 / 合计 Token | 25,632 / 5,682 / 31,314 |
| 用量覆盖 | 5/5 |
| 金额 | 未知，未配置网关计费单价 |

| 任务 | 结果 | 耗时 | 模型调用 | 工具调用 | Token | 检查器 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 修复列表求和漏末项 | 通过 | 30.88 秒 | 5 | 6 | 7,574 | 8/8 |
| 修复 slug 规范化 | 通过 | 18.97 秒 | 6 | 6 | 11,072 | 8/8 |
| 多源证据简报 | 通过 | 17.70 秒 | 3 | 3 | 6,264 | 10/10 |
| CSV 销售汇总 | 通过 | 8.37 秒 | 3 | 3 | 3,317 | 7/7 |
| Markdown 文档合并 | 通过 | 8.31 秒 | 3 | 3 | 3,087 | 7/7 |

列表求和耗时最长，slug 题的 Token 和模型调用最多。各题的工具轨迹、检查结果和产物快照可在原始报告中查询。

## 执行证据与复现

- 套件为 [v3-product-smoke-5](../../../evals/v3-product/suite-smoke-5.json)，验收口径见 [Agent 评测标准](../agent-evaluation-standard.md)。
- 原始证据位于 `D:\OwO\artifacts\agent-evals\magpie-deepseek-flash-smoke-20261124-200218\`，包含 `report.json`、`state.jsonl` 及 5 个产物快照。
- 评测 CLI 使用 2026-11-19 的本机预构建调试二进制。SHA-256 已与报告一致性核对，为 `03566dbf46937a6a278b424344442a721648ff0d64adc9ebfd7d6c23ed32f26e`。本批次以此二进制作为基线。
- 本批次观察范围是评测 CLI 的真实单 Agent 路径、文件工具和代码/文档产物；桌面端设置、Computer Use、WorkSwarm 与恢复题另行验收。
- 复跑入口为 [run-magpie-smoke.ps1](../../../scripts/run-magpie-smoke.ps1)。从 OwO 仓库根目录使用 PowerShell 7 运行，`-PreflightOnly` 只检查网关模型列表与 OwO 评测环境。

```powershell
pwsh -NoProfile -File .\agent-sdk\scripts\run-magpie-smoke.ps1
```
