// The native app talks to the real account service, desktop gateway and OwOBot mobile route.
// Only the agent provider and desktop confirmation gestures are driven by this local test harness.
import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAccountServer } from "../../services/accounts/server.mjs";
import accountModule from "../../desktop/electron/src/main/account-session.js";
import gatewayModule from "../../desktop/electron/src/main/mobile-gateway.js";
import directoryModule from "../../desktop/electron/src/main/mobile-directory.js";
import workspaceModule from "../../desktop/electron/src/main/mobile-workspace.js";

const root = process.argv[2] && resolve(process.argv[2]);
if (!root) throw new Error("Pass a private test output directory");
await mkdir(root, { recursive: true, mode: 0o700 });
process.env.OMB_DATA_DIR = join(root, "owobot");
await mkdir(process.env.OMB_DATA_DIR, { recursive: true, mode: 0o700 });

const { createOwobotMobile } = await import("../../owobot/upstream/server/routes/owo-mobile.ts");
const { json, readBody } = await import("../../owobot/upstream/server/harness/http.ts");
const { DesktopAccount } = accountModule;
const { MobileGateway } = gatewayModule;
const { MobileDirectoryConnection } = directoryModule;
const { MobileWorkspace } = workspaceModule;

const accountOrigin = "http://127.0.0.1:18790";
const desktopOrigin = "http://127.0.0.1:18793";
const accounts = createAccountServer({ origin: accountOrigin, database: join(root, "accounts.sqlite"), nativeMobile: true });
const primary = "android-a@example.test";
const other = "android-b@example.test";
const passwordA = randomBytes(16).toString("hex");
const passwordB = randomBytes(16).toString("hex");
await accounts.store.setAccount(primary, passwordA);
await accounts.store.setAccount(other, passwordB);
await listen(accounts.server, 18790);

const desktopAccount = new DesktopAccount({ origin: accountOrigin, dir: () => root });
const desktopSession = accounts.store.newSession(primary, "desktop");
desktopAccount.activate(desktopSession.token, desktopSession);
const refresh = setInterval(() => {
  void desktopAccount.checkSession(desktopSession.token, desktopAccount.revision).catch(() => {});
}, 30_000);
refresh.unref();
const directory = new MobileDirectoryConnection({
  request: (...args) => desktopAccount.sessionRequest(...args), id: randomUUID(), name: "OwO QA Windows",
  origin: desktopOrigin,
});

const workspace = { id: randomUUID(), cwd: root, name: "OwO QA 工作区" };
const tasks = new Map();
const messages = new Map();
const operations = new Map();
const checks = { accepted: 0, decisions: 0, thread: null, run: null };
const store = {
  group: id => id === workspace.id ? workspace : null,
  groupTasks: () => [...tasks.values()],
  groupTaskByThread: (_group, id) => tasks.get(id),
  createGroupTask(_group, title, _activate, threadId) {
    if (tasks.has(threadId)) return null;
    const task = { title, threadId, updatedAt: Date.now() };
    tasks.set(threadId, task);
    return task;
  },
  messagesFor: id => messages.get(id) ?? [],
  messagesTail: (id, limit) => ({ messages: (messages.get(id) ?? []).slice(-limit) }),
};

const knownDesk = { kind: "session", via: "bearer", scopes: ["admin"], session: { id: "native-qa-desktop" } };
const localPort = 18792;
const route = createOwobotMobile({
  dataDir: process.env.OMB_DATA_DIR, store, port: () => localPort,
  isLive: id => id === knownDesk.session.id, operations: () => operations.values(),
  async channels(ctx) {
    const body = await ctx.readBody(ctx.req);
    if (!ctx.path.endsWith("/messages") || !tasks.has(body.threadId)) return ctx.json(ctx.res, 403, {});
    checks.accepted++;
    checks.thread = body.threadId;
    const rows = store.messagesFor(body.threadId);
    const message = { id: randomUUID(), role: "user", kind: "text", text: body.text, sendId: body.sendId, at: Date.now() };
    const approval = { id: randomUUID(), role: "bot", kind: "options", at: Date.now(),
      card: { requestId: randomUUID(), requestType: "permission", tool: "qa-read", title: "测试工作区审批",
        subtitle: "由桌面授权一次测试操作", options: ["Allow", "Deny"] } };
    messages.set(body.threadId, [...rows, message, approval]);
    const op = { id: randomUUID(), threadId: body.threadId, cancelled: false, requestMessageId: message.id };
    checks.run = op.id;
    operations.set(body.threadId, op);
    route.startRun(workspace.id, op);
    return ctx.json(ctx.res, 202, { threadId: body.threadId, message });
  },
  async botMessages(ctx) {
    const { requestId, behavior } = await ctx.readBody(ctx.req);
    const thread = ctx.path.split("/")[3];
    const rows = store.messagesFor(thread);
    const card = rows.find(message => message.card?.requestId === requestId);
    if (!card || card.card.answered) return ctx.json(ctx.res, 409, {});
    checks.decisions++;
    card.card.answered = behavior;
    rows.push({ id: randomUUID(), role: "bot", kind: "text", text: "OwO QA 已完成", at: Date.now(), turnTerminal: true });
    route.endRun(workspace.id, operations.get(thread));
    operations.delete(thread);
    return ctx.json(ctx.res, 200, { outcome: behavior === "allow" ? "allowed-once" : "rejected" });
  },
});

const localOrigin = "http://127.0.0.1:" + localPort;
const groupPath = "/api/groups/" + workspace.id;
const owobot = createServer((req, res) => {
  const url = new URL(req.url, localOrigin);
  const ctx = { req, res, url, path: url.pathname, method: req.method, auth: knownDesk, json, readBody };
  const handle = url.pathname.startsWith("/_owo_mobile/v1/")
    ? route.handle(req, res, url)
    : route.discovery(ctx);
  Promise.resolve(handle).catch(error => json(res, error.status ?? 500, { error: "test route failed" }));
});
await listen(owobot, localPort);
const binding = await (await fetch(localOrigin + groupPath + "?view=owo-mobile-bridge")).json();
const core = { port: localPort };
const bridge = new MobileWorkspace({ core: () => core });
bridge.binding = { core, port: binding.port, token: binding.token, expires: Date.now() + 10 * 60_000 };

const gateway = new MobileGateway({
  assets: fileURLToPath(new URL("../../desktop/electron/src/mobile/", import.meta.url)),
  workspace, computer: "OwO QA Windows", owner: primary, devices: [], saveDevices: () => {},
  authorizes: () => true, nativeAccess: access => directory.authorize(access), backend: bridge,
});
await gateway.listen({ origin: desktopOrigin, port: 18793, tailscale: false });
directory.start();

const control = createServer((req, res) => {
  void (async () => {
    if (req.method === "GET" && req.url === "/status") return json(res, 200, { ...checks, online: directory.online });
    if (req.method !== "POST") return json(res, 404, {});
    if (req.url === "/pair/allow") {
      const claim = gateway.status().pending;
      if (!claim) return json(res, 409, {});
      gateway.review(claim.id, true);
      return json(res, 200, {});
    }
    if (req.url === "/task/allow") {
      const pending = store.messagesFor(checks.thread).findLast(message => message.card && !message.card.answered);
      if (!pending) return json(res, 409, {});
      const reply = await fetch(localOrigin + groupPath + "/messages?owoApproval=" + checks.thread, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ requestId: pending.card.requestId, behavior: "allow" }),
      });
      return json(res, reply.status, await reply.json());
    }
    if (req.url === "/offline") {
      gateway.close();
      return json(res, 200, {});
    }
    if (req.url === "/online") {
      await gateway.listen({ origin: desktopOrigin, port: 18793, tailscale: false });
      return json(res, 200, {});
    }
    if (req.url === "/revoke") {
      for (const device of gateway.status().devices) gateway.revoke(device.id);
      return json(res, 200, {});
    }
    return json(res, 404, {});
  })().catch(() => json(res, 500, { error: "test control failed" }));
});
await listen(control, 18794);
const loginFile = join(root, "local-test-accounts.json");
await writeFile(loginFile, JSON.stringify({ primary, other, passwordA, passwordB }), { mode: 0o600, flag: "wx" });
await chmod(loginFile, 0o600);
console.log("Native mobile QA ready on loopback");

for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
  void directory.stop().finally(() => {
    gateway.close();
    clearInterval(refresh);
    owobot.closeAllConnections();
    owobot.close();
    accounts.server.closeAllConnections();
    accounts.server.close();
    control.close();
  });
});

function listen(server, port) {
  server.listen(port, "127.0.0.1");
  return once(server, "listening");
}
