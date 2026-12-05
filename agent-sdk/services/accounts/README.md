# OwO 账号服务

官网的登录页位于 /account/。本服务处理 /account/api/ 下的账号请求，通过 SQLite 保存账号、会话和短效桌面授权码。支持由管理员创建账号，也可在配置 SMTP 后启用邮箱验证码自助注册。Windows 客户端在主进程验证会话后启动核心。

## 邮箱验证码注册

账号服务默认提供邮箱加密码登录。配置以下服务端环境变量，并重新启动账号服务，即可显示自助注册入口。可以使用车管家现有的发信邮箱和 SMTP 服务。通过服务器的私有环境配置注入凭证，页面和仓库均无需存放邮箱授权码。

| 环境变量 | 作用 |
| --- | --- |
| `OWO_ACCOUNT_REGISTRATION` | 设为 `1` 时开放自助注册 |
| `OWO_ACCOUNT_SMTP_HOST` | 邮箱服务商的 SMTP 主机 |
| `OWO_ACCOUNT_SMTP_PORT` | 默认为 `465`（隐式 TLS），也支持 `587`（强制 STARTTLS） |
| `OWO_ACCOUNT_SMTP_USER` | 发信邮箱的 SMTP 登录账号 |
| `OWO_ACCOUNT_SMTP_PASSWORD` | 邮箱服务商签发的 SMTP 授权码或应用专用密码 |
| `OWO_ACCOUNT_SMTP_FROM` | 发信地址，默认取 SMTP 登录账号 |
| `OWO_ACCOUNT_REGISTRATION_KEY` | 账号服务专用的 64 字符十六进制随机值，用于保护验证码存储，可用 `openssl rand -hex 32` 生成 |

在服务器的账号服务目录放置这次更新的 `package.json`、`package-lock.json` 和 `mailer.mjs`，执行 `npm ci --omit=dev` 安装 SMTP 依赖。验证码为 6 位数字，有效期 10 分钟，同一邮箱 60 秒内只发送一次。累计输错 5 次后该码失效。注册成功后直接建立网页登录会话，试用状态为 `eligible`。注册成功对话框提供「开始 14 天 Pro 试用」和「暂不需要」。由桌面发起的注册在试用开启成功或用户关闭对话框后继续 PKCE 授权。

## 套餐、试用与积分

通过 `GET /account/api/plan` 和 `GET /account/api/usage/summary` 可读取当前套餐、试用状态、周/月额度和按日用量。用量响应以 `by_day` 和 `by_model` 返回同一日期窗口的已入账积分、调用次数和 Token，并提供按服务器时间计算的 DeepSeek 峰谷、倍率和下一次已知切换时间。北京时间每周一 00:00 重置周额度，每月 1 日 00:00 重置月额度。

网页账号页、桌面首次试用提示和「用量与计费」的试用按钮都调用 `POST /account/api/trial/start`。接口支持同源网页会话和有效桌面 Bearer 会话。试用起止时间保存在账号 SQLite 文件中，同一账号的重复请求沿用原时间。请求失败时可再次点击。

可信托管服务使用 `OWO_ACCOUNT_USAGE_TOKEN` 调用 `POST /account/api/usage/authorize` 和 `POST /account/api/usage/record`，分别预留额度和结算。配置值为 32 字节随机数据的 Base64URL 表示，仅在服务端注入。拒绝授权时停止上游请求。接口及调用链见 [OwO 套餐与积分](../../../docs/pricing-credits.md)。

## 验证

在仓库根目录用 Node.js 22.13 或更新版本运行：

~~~sh
node --test agent-sdk/services/accounts/accounts.test.mjs agent-sdk/services/accounts/pricing.test.mjs
~~~

## 上线

1. 将 website/ 里的静态站点文件同步到现有官网目录。将本目录中的运行时 .mjs 文件、pricing.json 及依赖清单部署到 Web 根目录之外。
2. 以独立服务账号运行 server.mjs。设置 OWO_ACCOUNT_ORIGIN 为 https://owo.dafeiyu.homes，设置 OWO_ACCOUNT_DB 为独立、可持久化的私有 SQLite 文件绝对路径。服务默认监听 127.0.0.1:8790。
3. 在现有 HTTPS 虚拟主机中添加以下规则，使用现有站点根目录和 TLS 配置。现有其他路径继续使用当前反代配置。

~~~nginx
location /account/api/ {
    proxy_pass http://127.0.0.1:8790;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_cache off;
    client_max_body_size 4k;
}
location /account/ {
    add_header X-Frame-Options DENY always;
    add_header Referrer-Policy no-referrer always;
    add_header Cache-Control no-store always;
    try_files $uri $uri/ =404;
}
~~~

启用上述 IP 覆写后可设置 OWO_ACCOUNT_TRUST_PROXY=1，让登录限速按真实客户端 IP 生效。在重载前执行 nginx -t，先测试 /account/api/health，再在官网和 Windows 客户端完成登录与退出验证。

4. 在服务端交互式终端以服务账号运行 node admin.mjs 用户邮箱，使用与服务相同的 OWO_ACCOUNT_DB。输入初始密码时屏幕不会回显。重新设置该账号的密码会撤销既有会话。

服务及站点测试可用 OWO_ACCOUNT_PREVIEW=1 在回环地址直接提供网页。开发模式下客户端可用 OWO_ACCOUNT_DEV_ORIGIN 指向相同的本地 HTTP 源，发布包固定使用官网 HTTPS。

### Single-account metering rollout

Set `OWO_ACCOUNT_USAGE_PILOT_ACCOUNT_ID` together with `OWO_ACCOUNT_USAGE_TOKEN`
to restrict both reservation and settlement to one immutable account ID. Other
accounts keep their existing sign-in, plan, and trial behavior, report
`metering_enabled: false`, and cannot be charged through these routes.
Never give the metering token to a client.

Enable both variables only after a trusted gateway has been verified to bind
requests to that account and record provider-reported usage. Route custom API-key
traffic outside the credit ledger. Verify a successful hosted settlement, a
duplicate retry, and a custom-model call with no credit change before rollout.
To stop metering, remove **both** variables and restart the account service;
removing only the pilot account ID while leaving the token broadens metering.

### First hosted trial request (server integration)

The pilot exposes `POST /account/api/hosted/chat/completions` only when
`OWO_HOSTED_ARK_MODEL_API_KEY` is set together with the two metering-pilot
variables. It uses the standard Ark model API, not personal Coding Plan
credentials. Do not enable it until the service owner has confirmed upstream
model access and authorized the provider's usage charges. The key stays only
in the server environment; there is no automatic fallback to a local proxy or
another upstream.

Authenticate with a desktop bearer or a same-origin browser session from the
pilot account, with an active Pro trial. Send a unique `Idempotency-Key`
(16–96 letters, digits, underscores or hyphens) and the OwO model ID. Send up
to eight messages, with a 4 KiB limit on JSON excluding inline image data URLs.
User messages can contain text and inline PNG, JPEG, WebP or GIF images in
OpenAI `image_url` content parts. Image requests are bounded by
`max_multimodal_request_bytes` in `agent-sdk/config/hosted-work-policy.json`.
The endpoint returns a nonstreaming response.

The endpoint reserves weekly and monthly quota before contacting Ark,
reconciles the reported usage before returning the reply, and returns
`owo_credits` plus the provider token counts. It never settles custom models.
Known upstream rejections release the reserve; an ambiguous provider outcome
holds the reservation until expiry without inventing usage. A duplicate
request ID does not send a second upstream request. Review the matching
usage summary and both quota balances when validating the first real call.

### Temporary Coding Plan transport

The default upstream remains the separate Ark model API. Set
`OWO_HOSTED_ARK_MODE=coding-plan` to explicitly select the fixed Ark Coding Plan
endpoint, with no fallback to the model API. For a time-boxed trial without an
account allowlist, configure `OWO_ACCOUNT_USAGE_TOKEN` and set
`OWO_HOSTED_TRIAL_UNTIL` to an ISO timestamp at most 24 hours in the future.
Only authenticated accounts with an active trial can call the text endpoint;
the endpoint rejects new calls once the trial window expires. Stored credit
receipts remain visible. The provider credential is server-side only and
must not be put in the app, a public response, or source control.

### Persistent shared billing test

For an explicitly enabled shared test on a trusted server, set
`OWO_HOSTED_SHARED_TEST=1` with a configured hosted upstream and metering token.
Do not combine it with the single-account pilot or a gateway expiry. This mode
is off by default. Only signed-in trial accounts can send the three supported
models; account credit windows and per-account and shared rate limits remain in
force. Turning off the flag disables this route if no other rollout is set.
Existing personal model connections do not debit OwO points.

### Hosted Work-mode QA (opt-in)

Work is separate from the normal text endpoint. Use a dedicated QA origin/port
and a fresh private SQLite database, with only the QA account and active trial
seeded. Set the normal pilot metering token and QA account ID. Enable
`OWO_HOSTED_WORK=1` and `OWO_HOSTED_ARK_MODE=coding-plan` on **that service**
only, with the authorized Coding Plan provider secret injected through the
server's secret manager. Do not enable shared testing or a paid fallback. Do
not reuse a production database, production sessions, or real workspaces.

Sign into the QA service in a test build of the desktop app. In Work mode,
select one of the three OwO-credit models and run the full acceptance task on
an isolated fixture project: **read a file, modify a file, then run the
project's test command**, with the real tool results feeding the next model
request. A text-only answer or a model name in the reply does not qualify.
Repeat independently for all three aliases.

Per model, record: the ordered tool calls actually executed locally, the file
diff, the test command and its real exit code, and each settled
`work-<turn-id>-<index>` receipt. Compare the turn's summed receipts to the
independent weekly/monthly ledger; the turn footer must show the same total.
Verify a duplicate turn ID settles once, a custom/personal model records tokens
with no credit change, and OwO quota exhaustion, upstream balance exhaustion,
authentication failure, rate limiting and output truncation each surface as
distinct sanitized errors. Stop on an unknown outcome or missing usage and
inspect only sanitized status. Check the same task can be rejected by the local
workspace policy without executing the tool. A passing mock, fixture transcript
or read-only smoke does not qualify as upstream tool support.

Mock/fixture tests and real-model acceptance are separate evidence classes and
must be reported separately. Do not deploy from QA.

The Work gateway accepts desktop bearer sessions only. It validates a bounded,
nonstreaming OpenAI tool transcript, restricts upstream routing to the existing
three OwO aliases, and reserves/settles each call independently. User messages
can include the same inline images as Chat within the shared size limit. Local tool
execution and permission policies are unchanged; the gateway never executes
tools. The desktop authorizes a short-lived, ordered per-turn grant, not the
account bearer. Model/tool failures do not silently route to another model.

Per-model single-reply output, context window and whole-task token budget are
declared in `agent-sdk/config/hosted-work-policy.json`, the single source read
by the desktop shell, the account service and the Rust Work provider. The
account service rejects any `max_completion_tokens` above the model's hard cap
and reserves against that same value. A turn is limited to
`max_calls_per_turn` ordered grants; reaching it or the task token budget stops
at a recoverable checkpoint rather than reporting completion.
Sign out after QA and turn off the isolated service.
