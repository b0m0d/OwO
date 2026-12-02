# OwO 套餐与积分

## 套餐与周期

| 套餐 | 月费（USD） | 每月积分 | 每周上限 |
| --- | ---: | ---: | ---: |
| Free | $0 | 100 | 50 |
| Pro | $10 | 1,000 | 500 |
| Ultra | $30 | 3,000 | 1,500 |

同一笔积分计入所属自然周和自然月。周额度在北京时间（Asia/Shanghai）每周一 00:00 重置，月额度在每月 1 日 00:00 重置。周与月分别计算，月初重置月额度，跨月的自然周继续累计。余额不结转。Pro 与 Ultra 的订阅入口显示即将开放。

通过邮箱验证注册后，账号是 Free，试用状态为 `eligible`。在注册成功对话框点击「开始 14 天 Pro 试用」，网页会以当前登录会话开启试用。成功后对话框显示北京时间到期时间，失败后可重试。选择「暂不需要」或关闭对话框后，可通过定价页进入账号套餐页，或在 OwO 桌面端「用量与计费」领取。由桌面发起的注册在试用开启成功或用户关闭对话框后继续 PKCE 交接。

桌面登录后会向 `trial.status` 为 `eligible` 的账号展示一次试用对话框。Electron 在本机用户配置中按账号 ID 保存提示记录。选择「暂不需要」即关闭提示，仍可通过「设置 → 用量与计费」中的「开启 14 天 Pro 试用」按钮领取。对话框和用量页都通过 `account.startTrial()` 由 Electron 主进程使用桌面 Bearer 会话开启试用。

试用从服务端首次成功写入时起算。起止时间绑定账号，到结束时刻切回 Free。重试、重复登录和换设备沿用原起止时间。试用使用 Pro 额度，每月 1,000 积分，每周最多 500 积分。

试用、升级和降级沿用自然周和自然月内的积分流水，额度按当前生效的套餐计算，剩余积分最低为 0。

## 结算

每次托管模型调用按服务端收到的原始用量计算。输入总量包含缓存命中量，先从输入总量里减去缓存命中量，再计算权重。

~~~text
加权 Token = 未命中缓存的输入 Token + 0.1 × 命中缓存的输入 Token + 4 × 输出 Token
基础积分 = 加权 Token ÷ 10,000
扣点 = max(0.01, 四舍五入至 0.01(基础积分 × 模型倍率 × 时段倍率))
~~~

| 模型 | 模型 ID | 低峰有效倍率 | 高峰有效倍率 |
| --- | --- | ---: | ---: |
| DeepSeek V4.1 Flash Economy | `deepseek-v4.1-flash-economy` | 0.10 | 0.20 |
| DeepSeek V4.1 Flash | `deepseek-v4.1-flash` | 0.15 | 0.30 |
| Kimi 3.1 Pro | `kimi-k3.1-pro` | 1.00 | 1.00 |

DeepSeek 高峰时段是周一至周五 UTC 01:00–04:00 和 06:00–10:00，也就是北京时间 09:00–12:00 和 14:00–18:00。区间包含起点，结束时刻进入低峰。周末（含调休补班的周六和周日）和中国节假日全天按低峰计算。倍率用于计算 OwO 积分。节假日规则取各年度公布的放假区间。 [DeepSeek 模型与价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)，[国务院办公厅 2026 年放假安排](https://www.beijing.gov.cn/cs/gncs/zcwj/202603/t20260327_4568275.html)，[国务院办公厅 2027 年放假安排](https://big5.www.gov.cn/gate/big5/www.gov.cn/zhengce/content/202611/content_7085101.htm)。

[定价配置](../agent-sdk/services/accounts/pricing.json) 保存套餐额度、Token 权重、模型倍率、高峰区间和 2026、2027 年放假日期。缺少某年的日历时，DeepSeek 采用低峰倍率。上线新的节假日日历时更新配置版本。已入账积分和使用的配置版本随事件保存。

例子都使用总输入 12,000（其中缓存命中 2,000）和输出 1,000 Token，加权后为 14,200 Token，即 1.42 基础积分。

| 例子 | 结算过程 | 扣点 |
| --- | --- | ---: |
| DeepSeek Flash Economy 低峰 | 1.42 × 0.10 × 1 = 0.142 | 0.14 |
| DeepSeek Flash 高峰 | 1.42 × 0.15 × 2 = 0.426 | 0.43 |
| Kimi 3.1 Pro | 1.42 × 1.00 × 1 = 1.42 | 1.42 |

Kiro 的用量文档说明，请求总 Token 较多时可能消耗超过一个积分。WorkBuddy 将模型 Token 定价和任务复杂度用于说明积分消耗。上表、权重与取整规则定义 OwO 自己的积分。 [Kiro Billing](https://kiro.dev/docs/billing/related-questions/)，[WorkBuddy 积分说明](https://cloud.tencent.com/document/product/1831/134339)。

## 账号 API

| 路径（前缀 `/account/api/`） | 使用者 | 返回或行为 |
| --- | --- | --- |
| `POST register` | 同源网页请求和有效的邮箱验证码 | 创建 Free 账号和网页登录会话，响应包含 `trial.status = "eligible"` |
| `GET plan` | 网页会话或桌面 Bearer 会话 | `account_id`、生效套餐、试用状态及 `weekly`、`monthly` 两个额度快照 |
| `POST trial/start` | 同源网页会话或有效桌面 Bearer 会话 | 用户点击后开启一次 Pro 试用，重复请求返回当前状态及原起止时间 |
| `GET usage/summary?days=14` | 网页会话或桌面 Bearer 会话 | 套餐快照、DeepSeek 当前计费时段，以及同一北京时间日期窗口的 `by_day` 和 `by_model`，默认 14，支持 1–30 个自然日 |
| `POST usage/authorize` | 可信托管服务 | 在发出模型请求前检查周/月剩余额度，并为本次调用预留积分 |
| `POST usage/record` | 可信托管服务 | 凭同一授权结算实际用量，或释放确认未产生用量的预留 |

额度快照包含 `limit`、`used`、`reserved`、`remaining` 和 `resets_at`。`remaining` 从额度中减去已入账和有效预留的积分，最低为 0。试用起止、额度重置和授权过期使用 ISO 8601 UTC 时间戳。

`trial/start` 校验网页会话及其请求的 `Origin`，或验证通过 PKCE 换取的桌面 Bearer 会话。受信工作台通过定向 IPC 发起请求，Bearer 留在 Electron 主进程。

`usage/summary` 的 `deepseek_pricing` 包含 `period`（`peak` 或 `off_peak`）、评估时间 `as_of`、下一处已知切换时间 `next_change_at` 和当前 `model_multipliers`。服务端使用计量所用的时段与节假日配置计算这些字段。已配置的日历没有下一处切换时，`next_change_at` 为 `null`。

`by_model` 按模型汇总已入账的 `credits`、`calls`、`prompt_tokens`、`cached_prompt_tokens`、`completion_tokens` 和 `total_tokens`。总 Token 为输入加输出，缓存命中量包含在输入中。模型先按积分倒序，再按调用次数倒序和模型 ID 升序排列。

桌面「用量与计费」使用同一个 14／30 天选择同时刷新积分趋势和模型明细。试用状态、到期时间、周/月用量及 DeepSeek 当前倍率来自账号服务。本机核心 `/usage` 和 `/usage/report` 提供本机 Token、成本与预算诊断。

### 托管用量接入

两个写接口使用 `Authorization: Bearer <OWO_ACCOUNT_USAGE_TOKEN>`。令牌从托管服务的环境注入。托管服务从已验证的 OwO 会话取得 `account_id`，并为每次上游调用生成一个在账号内唯一的 `event_id`。

1. 发出模型请求前，向 `usage/authorize` 提交模型和 Token 上界。请求方需估计完整输入并将输出上界应用到实际请求，包含服务商返回的推理 Token。服务端按输入全为缓存未命中估算，在一个 SQLite 事务内检查周、月余额并预留相同金额。两个周期均需有足够可用额度。
2. HTTP 201 返回 `allowed: true`、`authorization_id`、`reserved_credits`、`at_ms` 和 `expires_at`。预留有效期为 15 分钟。相同参数重试得到 HTTP 200 和同一授权。在收到允许结果后，每个事件只发出一次上游请求。
3. 任一周期的剩余额度不足时，HTTP 402 返回 `allowed: false`、`error: "quota_exceeded"`、`required_credits`、`limiting_periods` 及周/月快照。托管端应把拒绝结果返回调用者并停止本次上游请求。

~~~json
{
  "account_id": "<已验证的 OwO 账号 ID>",
  "event_id": "<本次调用的事件 ID>",
  "model": "deepseek-v4.1-flash",
  "max_prompt_tokens": 12000,
  "max_completion_tokens": 1000
}
~~~

上游返回实际用量后，向 `usage/record` 提交原始 Token 计数。结算使用授权时冻结的模型倍率、日期和时段。实际计数须在授权上界内，成功后用实际扣点替换预留，并释放差额。

~~~json
{
  "account_id": "<已验证的 OwO 账号 ID>",
  "event_id": "<原事件 ID>",
  "authorization_id": "<authorize 返回的授权 ID>",
  "prompt_tokens": 12000,
  "cached_prompt_tokens": 2000,
  "completion_tokens": 1000
}
~~~

确认上游未产生用量时，可提交相同三个 ID 和 `"outcome": "released"` 释放预留。运行超过授权时限前，应结束对应上游请求。服务端在截止时间回收余额，拒绝对已过期授权首次结算。已成功完成的请求可继续用原参数幂等重试，请求参数冲突、授权不匹配或实际量超过上界返回 HTTP 409。既有账本流水继续按新周期汇总。

本仓库的 Agent 调用由核心按当前模型连接直接发往服务商，Electron 主进程通过桌面会话开启试用并读取套餐与用量。配额控制已在账号服务的两个接口实现，线上管控需要实际持有托管凭据的网关在上游调用两侧接线。自带 API Key 的调用由相应服务商计量。
