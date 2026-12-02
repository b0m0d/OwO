import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { test } from "node:test";
import vm from "node:vm";
import { createAccountServer } from "./server.mjs";
import { digest, randomToken } from "./store.mjs";
import accountModule from "../../desktop/electron/src/main/account-session.js";

const { DesktopAccount, readLaunchLink, selectAccountOrigin } = accountModule;
const origin = "https://owo.dafeiyu.homes";

function request(socketPath, pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...options.headers };
    if (options.body) headers["Content-Length"] = Buffer.byteLength(options.body);
    const client = httpRequest({ socketPath, path: pathname, method: options.method, headers, signal: options.signal }, response => {
      const data = [];
      response.on("data", chunk => data.push(chunk));
      response.on("end", () => resolve(new Response(Buffer.concat(data), {
        status: response.statusCode, headers: response.headers,
      })));
      response.on("error", reject);
    });
    client.on("error", reject);
    client.end(options.body);
  });
}

function testStorage() {
  const key = randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    encryptString(text) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      const content = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), content]);
    },
    decryptString(content) {
      const cipher = createDecipheriv("aes-256-gcm", key, content.subarray(0, 12));
      cipher.setAuthTag(content.subarray(12, 28));
      return Buffer.concat([cipher.update(content.subarray(28)), cipher.final()]).toString("utf8");
    },
  };
}

test("web login and one-time desktop exchange enforce session, origin, state and PKCE", async t => {
  const scratch = mkdtempSync(join(tmpdir(), "owo-account-test-"));
  let timestamp = Date.now();
  const now = () => timestamp;
  const { server, store } = createAccountServer({ origin, database: join(scratch, "accounts.sqlite"), serveSite: true, now });
  const socketPath = process.platform === "win32"
    ? "\\\\.\\pipe\\LOCAL\\owo-accounts-" + randomToken()
    : join(scratch, "accounts.sock");
  server.listen(socketPath);
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await once(server, "close");
    rmSync(scratch, { recursive: true, force: true });
  });

  const email = "test@example.test";
  const password = randomToken();
  await store.setAccount(email, password);
  const call = (route, options) => request(socketPath, "/account/api/" + route, options);
  const post = (route, body, headers = {}) => call(route, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin, ...headers },
    body: JSON.stringify(body),
  });

  const page = await request(socketPath, "/account/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="login-form"/);
  assert.equal((await call("desktop/session")).status, 401);
  assert.equal((await (await call("session")).json()).registrationEnabled, false);
  assert.equal((await post("register/code", { email })).status, 404);

  assert.equal((await post("login", { email, password }, { Origin: "https://other.example" })).status, 403);
  assert.equal((await post("login", { email, password: "wrong" })).status, 401);
  const authorizedWeb = await post("login", { email, password });
  assert.equal(authorizedWeb.status, 200);
  const cookie = authorizedWeb.headers.get("set-cookie");
  assert.match(cookie, /^__Host-owo_account=/);
  assert.match(cookie, /HttpOnly.*SameSite=Lax.*Secure/);
  const browserHeaders = { Cookie: cookie.split(";")[0] };
  assert.deepEqual((await (await call("session", { headers: browserHeaders })).json()).user.email, email);

  const storage = testStorage();
  let browserUrl;
  let trialRequests = 0;
  let failFirstTrialRequest = true;
  const desktop = () => new DesktopAccount({
    origin, dir: scratch, safeStorage: storage, now,
    openExternal: async url => { browserUrl = new URL(url); },
    fetch: (url, options) => {
      const target = new URL(url);
      if (target.pathname.endsWith("/trial/start")) {
        trialRequests += 1;
        assert.equal(options.method, "POST");
        assert.equal(Object.hasOwn(options.headers, "Origin"), false);
        if (failFirstTrialRequest) {
          failFirstTrialRequest = false;
          return Promise.resolve(new Response("", { status: 503 }));
        }
      }
      return request(socketPath, target.pathname + target.search, options);
    },
  });
  const original = desktop();
  await original.restore();
  assert.equal(original.authorized(), false);
  await original.begin();
  assert.equal(browserUrl.origin, origin);
  assert.equal(browserUrl.searchParams.has("code_verifier"), false);
  const state = browserUrl.searchParams.get("state");
  const challenge = browserUrl.searchParams.get("code_challenge");
  const pending = original.pending();
  assert.equal(digest(pending.verifier), challenge);
  assert.equal((await post("desktop/authorize", { state, code_challenge: challenge })).status, 401);

  const handoff = await post("desktop/authorize", { state, code_challenge: challenge }, browserHeaders);
  assert.equal(handoff.status, 200);
  const link = readLaunchLink(["electron", (await handoff.json()).redirect]);
  assert.equal(link.type, "callback");
  assert.equal((await post("desktop/exchange", { code: link.code, state, code_verifier: randomToken() })).status, 401);

  // Simulate browser launching a new process after the initiating client was closed.
  const reopened = desktop();
  await reopened.exchange({ ...link, state: randomToken() });
  assert.equal(reopened.authorized(), false);
  await reopened.exchange(link);
  assert.equal(reopened.status().email, email);
  assert.equal(reopened.authorized(), true);
  assert.equal(readFileSync(join(scratch, "desktop-session.secure")).includes(reopened.session.token), false);
  assert.equal((await post("desktop/exchange", { code: link.code, state, code_verifier: pending.verifier })).status, 401);

  const beforeClick = await reopened.usageSummary(14);
  assert.equal(beforeClick.usage.trial.status, "eligible");
  await reopened.validate();
  const beforeClickRestored = desktop();
  await beforeClickRestored.restore();
  assert.equal((await beforeClickRestored.usageSummary(14)).usage.trial.status, "eligible");
  assert.equal(trialRequests, 0);
  assert.deepEqual(await reopened.startTrial(), { status: "unavailable" });
  assert.equal(reopened.authorized(), true);
  assert.equal((await reopened.usageSummary(14)).usage.trial.status, "eligible");

  timestamp += 1_000;
  const retryTrial = reopened.startTrial();
  assert.equal(reopened.startTrial(), retryTrial);
  const [activation, summaryAfterActivation] = await Promise.all([retryTrial, reopened.usageSummary(30)]);
  assert.deepEqual(activation, {
    status: "ready",
    plan: "pro",
    trial: {
      status: "active",
      started_at: new Date(timestamp).toISOString(),
      ends_at: new Date(timestamp + 14 * 86_400_000).toISOString(),
    },
  });
  assert.deepEqual(summaryAfterActivation.usage.trial, activation.trial);
  assert.equal(trialRequests, 2);
  await reopened.validate();
  assert.equal(trialRequests, 2);

  const restored = desktop();
  await restored.restore();
  assert.equal(restored.authorized(), true);
  assert.deepEqual((await restored.usageSummary(14)).usage.trial, activation.trial);
  assert.equal(trialRequests, 2);
  const desktopToken = restored.session.token;
  await restored.signOut();
  assert.equal(restored.authorized(), false);
  assert.equal((await call("desktop/session", { headers: { Authorization: "Bearer " + desktopToken } })).status, 401);
  assert.equal((await call("trial/start", { method: "POST", headers: { Authorization: "Bearer " + desktopToken } })).status, 401);

  const expiredState = randomToken();
  const expire = await post("desktop/authorize", { state: expiredState, code_challenge: challenge }, browserHeaders);
  const expired = readLaunchLink([(await expire.json()).redirect]);
  timestamp += 120_000;
  assert.equal((await post("desktop/exchange", { code: expired.code, state: expiredState, code_verifier: pending.verifier })).status, 401);

  await post("logout", {}, browserHeaders);
  assert.equal((await (await call("session", { headers: browserHeaders })).json()).user, null);
});

test("verified email registration preserves existing accounts and can authorize the desktop", async t => {
  const scratch = mkdtempSync(join(tmpdir(), "owo-registration-test-"));
  let timestamp = Date.now();
  const delivered = new Map();
  const password = randomToken();
  const existing = "existing@example.test";
  const email = "new@example.test";
  const { server, store } = createAccountServer({
    origin, database: join(scratch, "accounts.sqlite"), serveSite: true, now: () => timestamp,
    registration: {
      key: randomBytes(32),
      sendCode: async (address, code) => {
        delivered.set(address, { code, count: (delivered.get(address)?.count || 0) + 1 });
        if (address === "failed@example.test") throw new Error("mock SMTP delivery failed");
      },
    },
  });
  const socketPath = process.platform === "win32"
    ? "\\\\.\\pipe\\LOCAL\\owo-accounts-" + randomToken()
    : join(scratch, "accounts.sock");
  server.listen(socketPath);
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await once(server, "close");
    rmSync(scratch, { recursive: true, force: true });
  });

  const call = (route, options) => request(socketPath, "/account/api/" + route, options);
  const post = (route, body, headers = {}) => call(route, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin, ...headers },
    body: JSON.stringify(body),
  });
  const send = address => post("register/code", { email: address });
  const register = (address, code) => post("register", { email: address, password, code });
  const wrong = code => code === "111111" ? "222222" : "111111";

  await store.setAccount(existing, password);
  assert.equal((await (await call("session")).json()).registrationEnabled, true);
  assert.match(await (await request(socketPath, "/account/")).text(), /id="register-form"/);
  assert.equal((await post("register/code", { email }, { Origin: "https://other.example" })).status, 403);
  assert.equal((await send("a@example.test,b@example.test")).status, 400);
  assert.equal((await send(existing)).status, 202);
  assert.equal(delivered.has(existing), false);
  assert.equal((await register(existing, "111111")).status, 400);
  assert.equal((await post("login", { email: existing, password })).status, 200);

  assert.equal((await send(email.toUpperCase())).status, 202);
  const initial = delivered.get(email).code;
  assert.match(initial, /^\d{6}$/);
  assert.equal((await send(email)).status, 202);
  assert.equal(delivered.get(email).count, 1);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await register(email, wrong(initial))).status, 400);
  }
  assert.equal((await register(email, initial)).status, 400);

  timestamp += 60_000;
  assert.equal((await send(email)).status, 202);
  assert.equal(delivered.get(email).count, 2);
  const second = delivered.get(email).code;
  timestamp += 10 * 60_000;
  assert.equal((await register(email, second)).status, 400);
  assert.equal((await send(email)).status, 202);
  const code = delivered.get(email).code;
  const attempts = await Promise.all([register(email, code), register(email, code)]);
  assert.deepEqual(attempts.map(result => result.status).sort(), [201, 400]);
  const session = attempts.find(result => result.status === 201);
  const browserHeaders = { Cookie: session.headers.get("set-cookie").split(";")[0] };
  const registered = await session.json();
  assert.equal(registered.user.email, email);
  const eligible = { status: "eligible", started_at: null, ends_at: null };
  assert.deepEqual(registered.trial, eligible);
  assert.equal(Object.hasOwn(registered, "trial_ends_at"), false);
  const planForBrowser = async () => (await call("plan", { headers: browserHeaders })).json();
  const free = await planForBrowser();
  assert.equal(free.plan, "free");
  assert.deepEqual(free.trial, eligible);
  assert.equal((await call("trial/start", { method: "POST", headers: browserHeaders })).status, 403);
  assert.equal((await post("trial/start", {}, { ...browserHeaders, Origin: "https://other.example" })).status, 403);
  const browserToken = browserHeaders.Cookie.split("=", 2)[1];
  assert.equal((await post("trial/start", {}, { ...browserHeaders, Authorization: "Bearer " + browserToken })).status, 401);
  const verifier = randomToken();
  const state = randomToken();
  const authorize = await post("desktop/authorize", { state, code_challenge: digest(verifier) }, browserHeaders);
  assert.equal(authorize.status, 200);
  assert.deepEqual((await planForBrowser()).trial, eligible);
  const link = readLaunchLink([(await authorize.json()).redirect]);
  const exchange = await post("desktop/exchange", { code: link.code, state, code_verifier: verifier });
  assert.equal(exchange.status, 200);
  const desktopSession = await exchange.json();
  assert.equal(desktopSession.email, email);
  const desktopHeaders = { Authorization: "Bearer " + desktopSession.token };
  const desktopPlan = await (await call("plan", { headers: desktopHeaders })).json();
  assert.equal(desktopPlan.plan, "free");
  assert.deepEqual(desktopPlan.trial, eligible);
  assert.deepEqual((await planForBrowser()).trial, eligible);

  timestamp += 60_000;
  const start = () => call("trial/start", { method: "POST", headers: desktopHeaders });
  const activated = await call("trial/start", {
    method: "POST", headers: { ...browserHeaders, Origin: origin },
  });
  assert.equal(activated.status, 200);
  const pro = await activated.json();
  assert.equal(pro.plan, "pro");
  assert.equal(pro.weekly.limit, 500);
  assert.equal(pro.monthly.limit, 1000);
  const trial = pro.trial;
  assert.deepEqual(trial, {
    status: "active",
    started_at: new Date(timestamp).toISOString(),
    ends_at: new Date(timestamp + 14 * 86_400_000).toISOString(),
  });
  assert.equal((await post("login", { email, password })).status, 200);
  assert.deepEqual((await planForBrowser()).trial, trial);
  assert.deepEqual((await (await start()).json()).trial, trial);
  assert.equal((await send("failed@example.test")).status, 202);
  assert.equal((await register("failed@example.test", delivered.get("failed@example.test").code)).status, 400);

  timestamp = Date.parse(trial.ends_at);
  assert.equal((await start()).status, 401);
  const renewedDesktop = store.newSession(email, "desktop");
  const expiredResponse = await call("trial/start", { method: "POST", headers: { Authorization: "Bearer " + renewedDesktop.token } });
  assert.equal(expiredResponse.status, 200);
  const expired = await expiredResponse.json();
  assert.equal(expired.plan, "free");
  assert.deepEqual(expired.trial, { ...trial, status: "expired" });
});

test("packaged clients ignore account origin overrides and accept only declared launch URLs", () => {
  assert.equal(selectAccountOrigin(true, "http://127.0.0.1:9999"), origin);
  assert.throws(() => selectAccountOrigin(false, "http://example.com:9999"));
  const state = randomToken();
  const code = randomToken();
  assert.equal(readLaunchLink(["homes.dafeiyu.owo://other/callback?state=" + state + "&code=" + code]), null);
  assert.equal(readLaunchLink(["homes.dafeiyu.owo://auth/callback?state=" + state + "&code=" + code + "&extra=1"]), null);
  assert.deepEqual(readLaunchLink(["homes.dafeiyu.owo://auth/open"]), { type: "open" });
});

test("Electron restricts startTrial to the workbench action IPC", () => {
  const main = readFileSync(new URL("../../desktop/electron/src/main/main.js", import.meta.url), "utf8");
  const preload = readFileSync(new URL("../../desktop/electron/src/main/preload.js", import.meta.url), "utf8");
  const notify = /^function notifyState\(\) \{[\s\S]*?^\}/m.exec(main)?.[0];
  assert.ok(notify);
  assert.doesNotMatch(notify, /trial/i);
  assert.equal((main.match(/desktopAccount\.startTrial\(/g) || []).length, 1);
  assert.match(main, /ipcMain\.handle\("account:start-trial", \(\) => desktopAccount\.startTrial\(\)\)/);
  assert.match(preload, /startTrial: \(\) => ipcRenderer\.invoke\("account:start-trial"\)/);
});

test("website trial dialog starts through the web session and waits for the PKCE decision", async () => {
  const html = readFileSync(new URL("../../../website/account/index.html", import.meta.url), "utf8");
  const script = readFileSync(new URL("../../../website/assets/js/account.js", import.meta.url), "utf8");
  assert.match(html, /<dialog [^>]*id="trial-ready" aria-modal="true" aria-labelledby="trial-ready-title" aria-describedby="trial-ready-description">/);
  assert.match(html, /注册成功！<\/span>现在可以免费开启 14 天 Pro 试用（每月 1,000 积分，每周最多 500 积分，无需绑卡，到期自动回到 Free）。也可以稍后在定价页或 OwO 桌面端「用量与计费」领取。/);
  assert.match(html, /id="trial-ready-start" type="button">开始 14 天 Pro 试用<\/button>/);
  assert.match(html, /id="trial-ready-later"[^>]*\bautofocus>暂不需要<\/button>/);
  const trial = { status: "eligible", started_at: null, ends_at: null };
  const active = { status: "active", started_at: "2026-12-02T04:00:00.000Z", ends_at: "2026-12-16T04:00:00.000Z" };
  const user = { email: "new@example.test" };
  const state = randomToken();
  const challenge = randomToken();
  const search = "?state=" + state + "&code_challenge=" + challenge;
  const callback = "homes.dafeiyu.owo://auth/callback?code=" + randomToken() + "&state=" + state;
  const startPath = "/account/api/trial/start";
  const authorizePath = "/account/api/desktop/authorize";

  async function registerThroughPage(query) {
    const nodes = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id, {
      addEventListener(event, listener) { this[event] = listener; },
      focus() { this.focused = true; },
      reset() {},
      setAttribute() {},
      removeAttribute() {},
    }]));
    const dialog = nodes.get("trial-ready");
    dialog.open = false;
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => {
      if (!dialog.open) return;
      dialog.open = false;
      return dialog.closeListener();
    };
    dialog.addEventListener = (event, listener) => { dialog[event + "Listener"] = listener; };
    const requests = [];
    let target;
    let attempts = 0;
    const fetch = async (path, options) => {
      requests.push(path);
      switch (path) {
        case "/account/api/session": return Response.json({ user: null, registrationEnabled: true });
        case "/account/api/register": return Response.json({ user, trial });
        case "/account/api/usage/summary?days=7": return Response.json({ by_day: [], metering_enabled: false });
        case "/account/api/plan": return Response.json({ plan: "free", trial, weekly: { limit: 50 }, monthly: { limit: 100 } });
        case startPath:
          assert.equal(options.method, "POST");
          assert.equal(options.credentials, "same-origin");
          assert.equal(options.headers, undefined);
          attempts += 1;
          return attempts === 1 ? Response.json({}, { status: 503 })
            : Response.json({ plan: "pro", trial: active, weekly: { limit: 500 }, monthly: { limit: 1000 } });
        case authorizePath:
          assert.deepEqual(JSON.parse(options.body), { state, code_challenge: challenge });
          return Response.json({ redirect: callback });
        default: assert.fail("unexpected account request " + path);
      }
    };
    vm.runInNewContext(script, {
      fetch, URL, URLSearchParams, AbortController,
      document: { getElementById: id => nodes.get(id), querySelector: () => ({ classList: { toggle() {} } }) },
      window: { location: { search: query, assign(value) { target = value; } } },
    });
    await new Promise(resolve => setImmediate(resolve));
    if (query.includes("state=")) nodes.get("account-mode").click();
    const form = nodes.get("register-form");
    assert.equal(form.hidden, false);
    await form.submit({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    return { nodes, dialog, requests, get target() { return target; } };
  }

  const normal = await registerThroughPage("?mode=register&trial=pro");
  assert.equal(normal.dialog.open, true);
  assert.equal(normal.nodes.get("trial-ready-registered").hidden, false);
  assert.deepEqual(normal.requests, ["/account/api/session", "/account/api/register", "/account/api/usage/summary?days=7", "/account/api/plan"]);
  await normal.nodes.get("trial-ready-later").click();
  assert.equal(normal.dialog.open, false);
  assert.equal(normal.nodes.get("open-app").focused, true);
  assert.ok(!normal.requests.includes(startPath));

  const planStart = normal.nodes.get("account-plan-start-trial");
  assert.equal(planStart.hidden, false);
  planStart.click();
  assert.equal(normal.dialog.open, true);
  assert.equal(normal.nodes.get("trial-ready-registered").hidden, true);
  const start = normal.nodes.get("trial-ready-start");
  const feedback = normal.nodes.get("trial-ready-status");
  const failedAttempt = start.click();
  assert.equal(start.disabled, true);
  await start.click();
  await failedAttempt;
  assert.equal(normal.requests.filter(path => path === startPath).length, 1);
  assert.equal(start.disabled, false);
  assert.match(feedback.textContent, /无法开启 Pro 试用.*重试/);
  await start.click();
  assert.equal(normal.dialog.open, true);
  assert.match(feedback.textContent, /^Pro 试用已开启，北京时间 .*12:00 到期$/);
  assert.equal(start.hidden, true);
  assert.equal(planStart.hidden, true);
  assert.equal(normal.nodes.get("account-plan-name").textContent, "Pro 试用中");

  const desktopDeferred = await registerThroughPage(search);
  assert.equal(desktopDeferred.dialog.open, true);
  assert.equal(desktopDeferred.target, undefined);
  assert.deepEqual(desktopDeferred.requests, ["/account/api/session", "/account/api/register"]);
  await desktopDeferred.nodes.get("trial-ready-later").click();
  assert.equal(desktopDeferred.dialog.open, false);
  assert.deepEqual(desktopDeferred.requests, ["/account/api/session", "/account/api/register", authorizePath]);
  assert.equal(desktopDeferred.target, callback);

  const desktopAccepted = await registerThroughPage(search);
  assert.equal(desktopAccepted.dialog.open, true);
  assert.equal(desktopAccepted.target, undefined);
  await desktopAccepted.nodes.get("trial-ready-start").click();
  assert.equal(desktopAccepted.dialog.open, true);
  assert.equal(desktopAccepted.target, undefined);
  assert.match(desktopAccepted.nodes.get("trial-ready-status").textContent, /重试/);
  await desktopAccepted.nodes.get("trial-ready-start").click();
  assert.match(desktopAccepted.nodes.get("trial-ready-status").textContent, /Pro 试用已开启，北京时间 .*12:00 到期/);
  assert.equal(desktopAccepted.target, callback);
  await desktopAccepted.nodes.get("trial-ready-close").click();
  assert.deepEqual(desktopAccepted.requests, ["/account/api/session", "/account/api/register", startPath, startPath, authorizePath]);
});
