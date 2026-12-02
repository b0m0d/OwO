// 任务中心（替代项目概览）的契约测试：投影规则、数据源与角标同源、局部失败、
// 按来源跳转、旧路由去向、成果页来源身份、审批「提交中」与共享本地时间。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const plain = value => JSON.parse(JSON.stringify(value));
const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const httpError = (status, text) => Object.assign(new Error(status + ": " + (text || "error")), { status });
function load(files, extra = {}) {
  const root = { ...extra };
  for (const file of files) runInNewContext(read(file), root);
  return root;
}
const CENTER_FILES = ["core/local-time.js", "core/workspace-display.js", "core/task-workbench.js", "core/task-api-client.js", "core/task-center-store.js", "panels/task-center.panel.js"];

function makeStore(root, routes, facts, extra = {}) {
  const calls = [];
  const get = async path => {
    calls.push(path);
    const route = routes[path];
    if (typeof route === "function") return route(path);
    if (route instanceof Error) throw route;
    if (route === undefined) throw httpError(404, "missing " + path);
    return route;
  };
  const store = root.OwoTaskCenterStore.createTaskCenterStore({
    get, facts: () => (typeof facts === "function" ? facts() : facts || {}), workbench: root.OwoTaskWorkbench,
    taskApi: root.OwoTaskApi.createTaskApiClient({ get, post: async () => ({}) }), ...extra,
  });
  return { store, calls };
}
const EMPTY_ROUTES = { "/approvals/pending": { pending: [] }, "/human/inbox": { items: [] }, "/teams": { teams: [] }, "/agent-tasks": { tasks: [] } };
const stepFailure = (step, attempts, createdAt = "2026-11-22T04:00:00Z") => ({
  item_id: "step_retry:team:" + step + ":" + attempts, kind: "step_retry", team_id: "team", target_id: step,
  status: "open", created_at: createdAt, detail: { role: step, attempts },
});
function makeLocalStorage() {
  const items = new Map();
  return {
    get length() { return items.size; },
    key: index => [...items.keys()][index] ?? null,
    getItem: key => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, value),
    removeItem: key => items.delete(key),
  };
}

function fakeHost() {
  const listeners = {}, focused = [];
  const host = {
    innerHTML: "", scrollTop: 0, attrs: {}, listeners, focused,
    setAttribute(name, value) { this.attrs[name] = value; },
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector !== "[data-tc-row]") return [];
      return [...this.innerHTML.matchAll(/data-tc-row="([^"]+)"/g)].map(match => ({
        getAttribute: name => (name === "data-tc-row" ? match[1] : null),
        focus: () => focused.push(match[1]),
      }));
    },
    contains: () => true,
    addEventListener: (name, fn) => { listeners[name] = fn; },
    removeEventListener: (name, fn) => { if (listeners[name] === fn) delete listeners[name]; },
  };
  return host;
}
function click(host, attrs) {
  const button = { disabled: false, getAttribute: name => (name in attrs ? attrs[name] : null), hasAttribute: name => name in attrs };
  return host.listeners.click({ target: { closest: () => button } });
}

// ---------------------------------------------------------------- 投影规则

test("each row states its action kind, one row per task, ordered by deadline, acceptance, then recoverable failures", () => {
  const { OwoTaskWorkbench: w } = load(["core/task-workbench.js"]);
  const now = Date.parse("2026-11-22T04:10:00Z");
  const center = w.buildCenter({
    now, user: "本地用户",
    sessions: [{ id: "svg", title: "用svg画一个骑自行车的鹅鹅", mode: "agent", workspace: "D:\\OwO", active_turn_id: "turn" }],
    approvals: [
      { requestId: "late", sessionId: "svg", tool: "write_file", requestedAt: now - 60000 },
      { requestId: "early", sessionId: "svg", tool: "write_file", requestedAt: now - 120000 },
    ],
    inbox: [
      { item_id: "retry", kind: "step_retry", team_id: "runner", target_id: "step-2", status: "open", created_at: "2026-11-01T04:05:14Z", detail: { role: "runner", attempts: 2 } },
      { item_id: "review", kind: "artifact_review", team_id: "design", project_id: "proj-design", target_id: "art-1", status: "open", created_at: "2026-11-22T03:00:00Z" },
      { item_id: "others", kind: "change_set", team_id: "elsewhere", status: "claimed", assignee: "someone else" },
      { item_id: "mine", kind: "human_result", team_id: "mine", status: "claimed", assignee: "本地用户", created_at: "2026-11-20T00:00:00Z" },
      { item_id: "done", kind: "human_result", team_id: "done", status: "resolved" },
    ],
    teams: [{ team_id: "design", status: "running", objective: "设计活动海报" }, { team_id: "runner", status: "failed" }],
  });
  assert.deepEqual(plain(center.todo.map(row => [row.key, row.kindLabel, row.actionLabel, row.count])), [
    ["session:svg", "审批", "查看审批", 2],
    ["team:mine", "提问", "回答问题", 1],
    ["team:design", "验收", "验收成果", 1],
    ["team:runner", "失败重试", "查看失败步骤", 1],
  ]);
  const svg = center.todo[0];
  assert.equal(svg.target.requestId, "early", "最紧急（最早截止）的审批作为首屏动作");
  assert.equal(svg.deadline, now - 120000 + w.APPROVAL_TIMEOUT_MS);
  assert.equal(svg.projectKey, w.projectKey("d:/owo"));
  assert.equal(center.running.length, 0, "正在等待用户的任务只出现在第一段");
  const runner = center.todo.find(row => row.key === "team:runner");
  assert.equal(runner.sourceLabel + " · " + runner.detail, "团队任务 · runner");
  assert.equal(runner.title, "未命名任务", "缺少目标时不把内部 ID 或角色名当标题");
  assert.equal(runner.projectKey, w.UNASSIGNED);
  assert.deepEqual(plain(center.todo.find(row => row.key === "team:design").target), {
    type: "evidence", request: { mode: "project", id: "proj-design", artifactId: "art-1", teamId: "design" },
  });
  assert.deepEqual(plain(runner.target), { type: "team", id: "runner", focus: "step_retry", itemId: "retry", targetId: "step-2", attempts: 2 });
  assert.equal(w.todoCount(center), 4);
});

test("titles prefer real titles and goals; OwOBot role sessions and task-linked sessions are not double counted", () => {
  const { OwoTaskWorkbench: w } = load(["core/task-workbench.js"]);
  const t = iso => Date.parse(iso);
  const center = w.buildCenter({
    sessions: [
      { id: "auto", title: "会话 55e2dbe4", mode: "agent", workspace: "D:/OwO", active_turn_id: "t1" },
      { id: "chat", title: "闲聊", mode: "chat", active_turn_id: "t2" },
      { id: "worker", title: "OwOBot member session", mode: "agent", workspace: "D:/OwO" },
      { id: "linked", title: "linked", mode: "agent", workspace: "D:/OwO", active_turn_id: "t3" },
    ],
    activeTurns: [
      { sessionId: "auto", phase: "tool", prompt: "整理季度报表\n并生成图表", startedAt: t("2026-11-22T04:00:00Z") },
      { sessionId: "worker", phase: "thinking", startedAt: t("2026-11-22T04:05:00Z") },
    ],
    owobot: { tasks: [{ threadId: "thread-1", title: "整理本周交付清单", workspace: "D:/OwO", sessionIds: ["worker"] }] },
    tasks: [
      { task_id: "task-1", title: "", user_goal: "同步依赖并验证", state: "awaiting_approval", execution_strategy: "single_agent", session_refs: [] },
      { task_id: "task-2", title: "每日构建", state: "running", execution_strategy: "workflow", session_refs: ["linked"], workspace_ref: "D:\\OwO", updated_at: "2026-11-22T03:00:00Z" },
      { task_id: "old", title: "旧失败", state: "failed", session_refs: [] },
      { task_id: "paused", title: "暂停中", state: "paused", session_refs: [] },
    ],
    teams: [{ team_id: "gone", status: "running", interrupted: true }],
  });
  assert.deepEqual(plain(center.running.map(row => [row.key, row.title, row.stage, row.target.type])), [
    ["owobot:thread-1", "整理本周交付清单", "正在理解任务", "owobot"],
    ["session:auto", "整理季度报表", "正在执行操作", "session"],
    ["agent-task:task-2", "每日构建", "执行中", "agent-task"],
  ]);
  assert.deepEqual(plain(center.todo.map(row => [row.key, row.title, row.detail])), [
    ["agent-task:task-1", "同步依赖并验证", "等待确认操作 · 单人执行"],
    ["agent-task:paused", "暂停中", ""],
  ]);
  const paused = center.todo.find(row => row.id === "paused");
  assert.equal(paused.kindLabel, "已暂停");
  assert.equal(paused.actionLabel, "查看暂停任务");
  assert.deepEqual(plain(paused.target), { type: "agent-task", id: "paused" });
  assert.ok(!center.running.some(row => /chat|linked|gone|old|paused/.test(row.key)), "对话回答、已关联会话、中断团队、终态与暂停任务不进进行中");
});

test("the project filter constrains both sections and the badge counts tasks with pending actions", () => {
  const { OwoTaskWorkbench: w } = load(["core/task-workbench.js"]);
  const center = w.buildCenter({
    sessions: [
      { id: "a", title: "A", mode: "agent", workspace: "D:\\OwO\\", active_turn_id: "t" },
      { id: "b", title: "B", mode: "agent", workspace: "E:/other", active_turn_id: "t" },
    ],
    approvals: [{ requestId: "r", sessionId: "b", tool: "run_command", requestedAt: Date.now() }],
    inbox: [{ item_id: "i", kind: "step_retry", team_id: "team", status: "open" }],
    knownProjects: ["d:/owo", "E:\\other\\"],
  });
  const owo = w.filterCenter(center, w.projectKey("D:/OwO"));
  assert.deepEqual(plain(owo.running.map(row => row.id)), ["a"]);
  assert.deepEqual(plain(owo.todo), []);
  const other = w.filterCenter(center, w.projectKey("e:/other"));
  assert.deepEqual(plain(other.todo.map(row => row.id)), ["b"]);
  assert.deepEqual(plain(other.running), []);
  assert.deepEqual(plain(w.filterCenter(center, w.UNASSIGNED).todo.map(row => row.id)), ["team"]);
  assert.equal(w.todoCount(center), center.todo.length);
  assert.equal(w.todoCount(center), 2);
  assert.deepEqual(plain(center.projects.map(p => [p.key, p.todo, p.running]).sort()), [
    [w.UNASSIGNED, 1, 0], ["d:/owo", 0, 1], ["e:/other", 1, 0],
  ]);
});

// ---------------------------------------------------------------- 数据源与角标

test("the badge and the list share one snapshot; a failed source is marked, never shown as empty", async () => {
  const root = load(CENTER_FILES);
  const { store } = makeStore(root, {
    ...EMPTY_ROUTES,
    "/approvals/pending": { pending: [{ request_id: "r", session_id: "s", tool: "write_file", args_summary: "写入 a.svg" }] },
    "/human/inbox": httpError(503, "inbox down"),
    "/teams": { teams: {} },
  }, { sessions: [{ id: "s", title: "画图", mode: "agent", workspace: "D:/OwO" }] });
  const seen = [];
  store.subscribe(snap => seen.push(snap.todoCount));
  const snap = await store.refresh();
  assert.equal(snap.everLoaded, true);
  assert.equal(snap.todoCount, snap.center.todo.length);
  assert.equal(snap.todoCount, 1);
  assert.equal(snap.sources.inbox.status, "error");
  assert.match(snap.sources.inbox.error, /inbox down/);
  assert.equal(snap.sources.teams.status, "error", "格式不符的回复按读取失败处理");
  assert.equal(snap.sources.approvals.status, "ok");
  assert.deepEqual(plain(snap.failed).sort(), ["inbox", "teams"]);
  assert.equal(seen.at(-1), 1);
  assert.equal(snap.center.todo[0].detail, "写入 a.svg");
});

test("an undeployed inbox (404) is an empty source rather than a failure", async () => {
  const root = load(CENTER_FILES);
  const { store } = makeStore(root, { ...EMPTY_ROUTES, "/human/inbox": httpError(404, "not found") }, {});
  const snap = await store.refresh();
  assert.equal(snap.sources.inbox.status, "ok");
  assert.equal(snap.sources.inbox.unsupported, true);
  assert.deepEqual(plain(snap.failed), []);
});

test("reconciliation drops approvals the host no longer has, keeps later arrivals and the local submitting state", async () => {
  const root = load(CENTER_FILES);
  let clock = 10000;
  const local = [
    { requestId: "remote", sessionId: "s1", tool: "write_file", requestedAt: 100, submitting: "allow" },
    { requestId: "fresh", sessionId: "s2", tool: "read_file", requestedAt: 9500 },
    { requestId: "stale", sessionId: "s3", tool: "read_file", requestedAt: 5000 },
  ];
  const { store } = makeStore(root, { ...EMPTY_ROUTES, "/approvals/pending": { pending: [{ request_id: "remote", session_id: "s1", tool: "write_file" }] } },
    () => ({ approvals: local }), { now: () => clock });
  const snap = await store.refresh();
  assert.deepEqual(plain(snap.center.todo.map(row => [row.id, row.submitting, row.actionLabel])).sort(), [
    ["s1", true, "查看审批"], ["s2", false, "查看审批"],
  ]);
  clock = 20000;
  assert.equal(store.recompute().center.todo.length, 2);
});

test("an approval receipt updates the queue and badge even when both older reads return after it", async () => {
  const root = load(CENTER_FILES);
  const pending = [
    { request_id: "r1", session_id: "s1", tool: "write_file" },
    { request_id: "r2", session_id: "s2", tool: "read_file" },
  ];
  const local = new Map(pending.map(item => [item.request_id, { sessionId: item.session_id, tool: item.tool, requestedAt: Date.now() }]));
  const routes = { ...EMPTY_ROUTES, "/approvals/pending": { pending } };
  const { store } = makeStore(root, routes, () => ({
    approvals: [...local].map(([requestId, entry]) => ({ requestId, ...entry })),
  }));
  await store.refresh();
  assert.equal(store.snapshot().todoCount, 2);

  const slow = deferred();
  routes["/approvals/pending"] = () => slow.promise;
  const context = {
    state: { pendingApprovals: local }, taskCenter: store, connectionUnavailableUntil: 0,
    approvalQueueRevision: 0, approvalReadId: 0, appliedApprovalReadId: 0,
    api: path => routes[path](), renderApprovals() {}, setInterval() {},
  };
  const domain = read("app-domain.js");
  const start = domain.indexOf("async function syncPendingApprovals(");
  const end = domain.indexOf("/// B1-5", start);
  runInNewContext(domain.slice(start, end) + "\nthis.poll = syncPendingApprovals; this.remove = removePendingApproval;", context);
  const fromCenter = store.refresh();
  const fromQueue = context.poll();
  context.remove("r1");
  assert.equal(store.snapshot().todoCount, 1);
  assert.equal(store.snapshot().center.todo[0].target.requestId, "r2");
  slow.resolve({ pending });
  await Promise.all([fromCenter, fromQueue]);
  assert.equal(store.snapshot().todoCount, 1);
  assert.ok(!local.has("r1"));
  assert.ok(local.has("r2"));

  routes["/approvals/pending"] = () => ({ pending: [] });
  await context.poll();
  assert.equal(store.snapshot().todoCount, 0);
  assert.equal(local.size, 0);
});

test("dismissing a failure persists for that attempt and immediately reconciles the shared badge", async () => {
  const storage = makeLocalStorage();
  const root = load(CENTER_FILES, { localStorage: storage });
  const old = stepFailure("runner", 1);
  const routes = {
    ...EMPTY_ROUTES,
    "/human/inbox": { items: [old] },
    "/teams": { teams: [{ team_id: "team", status: "failed" }] },
  };
  let user = "本地用户";
  const facts = () => ({ user, sessions: [{ id: "needs-approval" }] });
  const { store } = makeStore(root, routes, facts);
  await store.refresh();
  const id = store.snapshot().center.todo[0].dismissId;
  const seen = [];
  store.subscribe(snap => seen.push(snap.todoCount));
  assert.equal(await store.setRetryDismissed(id, true), true);
  assert.equal(seen.at(-1), 0);
  assert.equal(store.snapshot().center.dismissed[0].target.itemId, old.item_id);

  await store.refresh();
  assert.equal(store.snapshot().todoCount, 0);
  const reloaded = load(CENTER_FILES, { localStorage: storage });
  const other = makeStore(reloaded, routes, facts).store;
  await other.refresh();
  assert.equal(other.snapshot().todoCount, 0);
  assert.equal(other.snapshot().center.dismissed[0].dismissId, id);

  user = "另一个用户";
  other.recompute();
  assert.equal(other.snapshot().todoCount, 1);
  user = "本地用户";
  const retry = stepFailure("runner", 2, "2026-11-22T05:00:00Z");
  routes["/human/inbox"] = { items: [old, retry] };
  routes["/approvals/pending"] = { pending: [{ request_id: "approval", session_id: "needs-approval", tool: "write_file" }] };
  await other.refresh();
  assert.equal(other.snapshot().todoCount, 2);
  assert.equal(other.snapshot().center.todo.find(row => row.source === "team").target.itemId, retry.item_id);
  assert.equal(await other.setRetryDismissed("approval", true), false, "审批仍需在原会话处理");
  assert.equal(await other.setRetryDismissed(id, false), true);
  assert.equal(other.snapshot().center.dismissed.length, 0);
  assert.equal(other.snapshot().center.todo.find(row => row.source === "team").count, 2);
});

test("one failure can be dismissed while another step of its team remains actionable", async () => {
  const root = load(CENTER_FILES, { localStorage: makeLocalStorage() });
  const runner = stepFailure("runner", 1, "2026-11-22T05:00:00Z");
  const checker = stepFailure("checker", 1);
  const { store } = makeStore(root, { ...EMPTY_ROUTES, "/human/inbox": { items: [runner, checker] } }, {});
  await store.refresh();
  assert.equal(store.snapshot().center.todo[0].count, 2);
  assert.equal(await store.setRetryDismissed(store.snapshot().center.todo[0].dismissId, true), true);
  assert.equal(store.snapshot().todoCount, 1);
  assert.equal(store.snapshot().center.todo[0].target.itemId, checker.item_id);
  assert.equal(store.snapshot().center.dismissed[0].target.itemId, runner.item_id);
});

test("desktop dismissals survive a new renderer origin, without hiding a later failure", async () => {
  const hostIds = new Set();
  const taskCenter = {
    list: async () => [...hostIds],
    set: async (id, value) => { if (value) hostIds.add(id); else hostIds.delete(id); },
  };
  const failedOnce = stepFailure("runner", 1);
  const failedAgain = stepFailure("runner", 2);
  const routes = {
    ...EMPTY_ROUTES,
    "/human/inbox": { items: [failedOnce] },
    "/teams": { teams: [{ team_id: "team", status: "awaiting_human" }] },
  };
  const first = load(CENTER_FILES, { localStorage: makeLocalStorage(), owo: { taskCenter } });
  const firstStore = makeStore(first, routes, { user: "本地用户" }).store;
  await firstStore.refresh();
  const id = firstStore.snapshot().center.todo[0].dismissId;
  assert.equal(await firstStore.setRetryDismissed(id, true), true);
  assert.equal(firstStore.snapshot().todoCount, 0, "已移出的失败不能回退为泛化的人工待办");

  const second = load(CENTER_FILES, { localStorage: makeLocalStorage(), owo: { taskCenter } });
  const secondStore = makeStore(second, routes, { user: "本地用户" }).store;
  await secondStore.refresh();
  assert.equal(secondStore.snapshot().todoCount, 0);
  assert.equal(secondStore.snapshot().center.dismissed[0].dismissId, id);
  routes["/human/inbox"] = { items: [failedOnce, failedAgain] };
  await secondStore.refresh();
  assert.equal(secondStore.snapshot().center.todo[0].target.itemId, failedAgain.item_id);
  assert.equal(await secondStore.setRetryDismissed(id, false), true);
  assert.equal(secondStore.snapshot().center.dismissed.length, 0);
  assert.equal(hostIds.size, 0);
});

test("the current origin's legacy dismissal migrates only after the host saves it", async () => {
  const storage = makeLocalStorage();
  const failed = stepFailure("runner", 1);
  const id = "step:" + failed.item_id;
  const legacyKey = "owo.taskCenter.dismissedRetry." + JSON.stringify(["本地用户", id]);
  storage.setItem(legacyKey, "1");
  const ids = new Set();
  let writeFails = true;
  const root = load(CENTER_FILES, { localStorage: storage, owo: { taskCenter: {
    list: async () => [...ids],
    set: async retry => { if (writeFails) throw new Error("disk unavailable"); ids.add(retry); },
  } } });
  const store = makeStore(root, { ...EMPTY_ROUTES, "/human/inbox": { items: [failed] } }, { user: "本地用户" }).store;
  await store.refresh();
  assert.equal(storage.getItem(legacyKey), "1");
  assert.equal(store.snapshot().todoCount, 0);
  assert.match(store.snapshot().dismissalError, /无法读取/);
  writeFails = false;
  await store.refresh();
  assert.equal(storage.getItem(legacyKey), null);
  assert.deepEqual([...ids], [id]);
  assert.equal(store.snapshot().dismissalError, "");
});

test("when local storage writes fail the failure remains actionable", async () => {
  const storage = makeLocalStorage();
  storage.setItem = () => { throw new Error("unavailable"); };
  const root = load(CENTER_FILES, { localStorage: storage });
  const { store } = makeStore(root, { ...EMPTY_ROUTES, "/human/inbox": { items: [stepFailure("runner", 1)] } }, {});
  await store.refresh();
  await assert.rejects(() => store.setRetryDismissed(store.snapshot().center.todo[0].dismissId, true), /无法保存待办状态/);
  assert.equal(store.snapshot().todoCount, 1);
});

test("team rows gain their real goal and project directory; unbound projects stay unassigned without repeat requests", async () => {
  const root = load(CENTER_FILES);
  const { store, calls } = makeStore(root, {
    ...EMPTY_ROUTES,
    "/teams": { teams: [
      { team_id: "design", status: "running", project_space_id: "proj-design", updated_at: "2026-11-22T04:00:00Z" },
      { team_id: "runner", status: "failed", project_space_id: "proj-runner" },
      { team_id: "finished", status: "succeeded", project_space_id: "proj-done" },
    ] },
    "/human/inbox": { items: [{ item_id: "i", kind: "step_retry", team_id: "runner", status: "open" }] },
    "/teams/design": { team: { objective: "设计活动海报" } },
    "/teams/runner": httpError(500, "detail down"),
    "/projects/proj-design/workspace": { workspace: { root: "D:\\OwO" } },
    "/projects/proj-runner/workspace": httpError(404, "未绑定工作区"),
  }, {});
  await store.refresh();
  await flush();
  const center = store.snapshot().center;
  const design = center.running.find(row => row.id === "design");
  assert.equal(design.title, "设计活动海报");
  assert.equal(design.projectKey, "d:/owo");
  const runner = center.todo.find(row => row.id === "runner");
  assert.equal(runner.title, "未命名任务", "详情读取失败不臆造标题或状态");
  assert.equal(runner.projectKey, root.OwoTaskWorkbench.UNASSIGNED);
  assert.ok(!calls.includes("/teams/finished"), "终态团队不额外读取详情");
  const before = calls.length;
  await store.refresh();
  await flush();
  const repeated = calls.slice(before);
  assert.ok(!repeated.includes("/projects/proj-runner/workspace"), "确定未绑定的项目不再重复请求");
  assert.ok(!repeated.includes("/teams/design") && !repeated.includes("/teams/runner"), "已有结果或仍在重试冷却期的详情不重复读取");
});

test("concurrent refreshes collapse into one queued refresh and a disposed store ignores late replies", async () => {
  const root = load(CENTER_FILES);
  const gate = deferred();
  let teamCalls = 0;
  const { store } = makeStore(root, { ...EMPTY_ROUTES, "/teams": async () => { teamCalls++; if (teamCalls === 1) await gate.promise; return { teams: [] }; } }, {});
  const first = store.refresh();
  const second = store.refresh();
  assert.equal(store.snapshot().loading, true);
  gate.resolve();
  await first; await second; await flush(); await flush();
  assert.equal(teamCalls, 2, "第二次请求排队，不并发");
  assert.equal(store.snapshot().loading, false);

  const late = deferred();
  const other = makeStore(root, { ...EMPTY_ROUTES, "/teams": () => late.promise }, {}).store;
  const pending = other.refresh();
  other.dispose();
  late.resolve({ teams: [{ team_id: "x", status: "running" }] });
  await pending;
  assert.equal(other.snapshot().everLoaded, false);
});

// ---------------------------------------------------------------- 页面

test("loading, verified empty and unavailable are three distinct states", async () => {
  const root = load(CENTER_FILES);
  const panel = root.OwoPanels["task-center"];
  panel._test.reset();
  const gate = deferred();
  const { store } = makeStore(root, { ...EMPTY_ROUTES, "/teams": () => gate.promise }, {});
  const host = fakeHost();
  const mounted = panel.mount(host, { taskCenter: store, esc: String });
  assert.match(host.innerHTML, /tc-skeleton/);
  assert.doesNotMatch(host.innerHTML, /暂无需要处理的任务|没有正在运行的任务/);
  gate.resolve({ teams: [] });
  await mounted;
  assert.match(host.innerHTML, /暂无需要处理的任务/);
  assert.match(host.innerHTML, /没有正在运行的任务[\s\S]*data-tc-home>返回首页/);
  panel.dispose();

  const failing = makeStore(root, { ...EMPTY_ROUTES, "/human/inbox": httpError(503), "/teams": httpError(500) }, {}).store;
  const other = fakeHost();
  await panel.mount(other, { taskCenter: failing, esc: String });
  assert.doesNotMatch(other.innerHTML, /暂无需要处理的任务|没有正在运行的任务/);
  assert.match(other.innerHTML, /状态暂不可用/);
  assert.match(other.innerHTML, /团队待办、团队运行暂不可用，其他来源照常显示/);
  assert.match(other.innerHTML, /data-tc-retry/);
  panel.dispose();
});

test("project options merge equivalent Windows paths and distinguish actual same-name directories", async () => {
  const root = load(CENTER_FILES);
  const panel = root.OwoPanels["task-center"], host = fakeHost();
  panel._test.reset();
  const a = "D:\\OwO";
  const b = "D:\\archive\\OwO";
  const { store } = makeStore(root, EMPTY_ROUTES, {
    projects: [a, "\\\\?\\D:\\OWO\\.\\", "d:/owo//", b],
    sessions: [{ id: "s", workspace: a, active_turn_id: "turn" }, { id: "archive", workspace: b, active_turn_id: "turn" }],
  });
  await panel.mount(host, { taskCenter: store, esc: String, openHome: () => { host.openedHome = true; } });
  assert.equal(store.snapshot().center.projects.length, 2);
  assert.match(host.innerHTML, /value="d:\/owo">OwO — D:\\OwO · 1/);
  assert.match(host.innerHTML, /value="d:\/archive\/owo">OwO — D:\\archive\\OwO · 1/);
  host.listeners.change({ target: { value: "d:/owo", hasAttribute: name => name === "data-tc-project" } });
  assert.match(host.innerHTML, /title="D:\\OwO"/);
  assert.match(host.innerHTML, /data-tc-row="session:s"/);
  assert.doesNotMatch(host.innerHTML, /data-tc-row="session:archive"/);
  click(host, { "data-tc-home": "" });
  assert.equal(host.openedHome, true);
  panel.dispose();
});

test("task center has visible record destinations and reversible actions for dismissed failures", async () => {
  const root = load(CENTER_FILES, { localStorage: makeLocalStorage() });
  const panel = root.OwoPanels["task-center"], host = fakeHost();
  panel._test.reset();
  const old = stepFailure("runner", 1);
  const { store } = makeStore(root, { ...EMPTY_ROUTES, "/human/inbox": { items: [old] } }, {});
  const opened = [];
  const helpers = {
    taskCenter: store,
    openPanel: (id, options) => { opened.push([id, options]); },
    openTeam: async (id, options) => { opened.push([id, options]); },
  };
  await panel.mount(host, helpers);
  const id = store.snapshot().center.todo[0].dismissId;
  assert.match(host.innerHTML, /data-tc-view="records"[^>]*>执行记录/);
  assert.match(host.innerHTML, /移出待办/);
  assert.doesNotMatch(host.innerHTML, /class="tc-footer"|在首页查看会话/);
  await click(host, { "data-tc-dismiss": id });
  assert.match(host.innerHTML, /已移出待办[\s\S]*?撤销/);
  assert.doesNotMatch(host.innerHTML, /data-tc-row="team:team"/);
  assert.equal(store.snapshot().todoCount, 0);
  await click(host, { "data-tc-restore": id });
  assert.equal(store.snapshot().todoCount, 1);

  await click(host, { "data-tc-dismiss": id });
  click(host, { "data-tc-view": "records" });
  assert.match(host.innerHTML, /data-tc-open="owobot-history"><span><strong>协作任务记录/);
  assert.match(host.innerHTML, /data-tc-open="agent-tasks"><span><strong>长任务记录/);
  assert.match(host.innerHTML, /已移出的待办[\s\S]*?恢复待办/);
  click(host, { "data-tc-open": "owobot-history" });
  click(host, { "data-tc-open": "agent-tasks" });
  assert.deepEqual(opened.slice(0, 2).map(([page]) => page), ["owobot-history", "agent-tasks"]);
  assert.equal(opened[0][1].back.label, "执行记录");
  opened[0][1].back.run();
  assert.deepEqual(plain(opened[2]), ["task-center", { tab: "records" }]);
  await click(host, { "data-tc-row": store.snapshot().center.dismissed[0].key });
  assert.equal(opened[3][1].itemId, old.item_id);
  assert.equal(opened[3][1].back.label, "执行记录");
  await click(host, { "data-tc-restore": id });
  assert.equal(store.snapshot().todoCount, 1);
  assert.match(host.innerHTML, /暂无移出的待办/);
  panel.dispose();
});

test("rows open the exact source: session card, team detail, evidence identity, durable task or OwOBot thread", async () => {
  const root = load(CENTER_FILES);
  const panel = root.OwoPanels["task-center"];
  panel._test.reset();
  const { store } = makeStore(root, {
    ...EMPTY_ROUTES,
    "/approvals/pending": { pending: [{ request_id: "req-1", session_id: "svg", tool: "write_file" }] },
    "/human/inbox": { items: [
      { item_id: "retry-1", kind: "step_retry", team_id: "runner", target_id: "step-2", status: "open", detail: { role: "runner", attempts: 2 } },
      { item_id: "review-1", kind: "artifact_review", team_id: "design", project_id: "proj-design", target_id: "art-1", status: "open" },
    ] },
    "/agent-tasks": { tasks: [{ task_id: "3f2a8c1e-5b7d-4c9a-8e21-0d4f6a7b8c90", title: "每日构建", state: "paused", session_refs: [] }] },
  }, {
    sessions: [{ id: "svg", title: "画鹅", mode: "agent", workspace: "D:/OwO" }, { id: "worker", title: "w", mode: "agent" }],
    activeTurns: [{ sessionId: "worker", phase: "tool", startedAt: Date.now() }],
    owobot: { tasks: [{ threadId: "thread-1", title: "交付清单", workspace: "D:/OwO", sessionIds: ["worker"] }] },
  });
  const calls = [];
  const helpers = {
    taskCenter: store, esc: String,
    openSessionAt: async (id, options) => { calls.push(["session", id, plain(options)]); },
    openTeam: async (id, options) => { calls.push(["team", id, plain(options)]); },
    openEvidence: async request => { calls.push(["evidence", plain(request)]); },
    openAgentTask: async id => { calls.push(["task", id]); },
    openOwobot: async task => { calls.push(["owobot", plain(task)]); },
  };
  const host = fakeHost();
  await panel.mount(host, helpers);
  assert.match(host.innerHTML, /data-kind="approval"[\s\S]*?审批[\s\S]*?查看审批/);
  assert.match(host.innerHTML, /data-kind="review"[\s\S]*?验收成果/);
  assert.match(host.innerHTML, /data-kind="retry"[\s\S]*?class="tc-title"[^>]*>团队任务<\/span>[\s\S]*?runner[\s\S]*?查看失败步骤/);
  assert.match(host.innerHTML, /data-kind="resume"[\s\S]*?已暂停[\s\S]*?查看暂停任务/);
  for (const key of ["session:svg", "team:runner", "team:design", "agent-task:3f2a8c1e-5b7d-4c9a-8e21-0d4f6a7b8c90", "owobot:thread-1"]) {
    await click(host, { "data-tc-row": key });
  }
  assert.deepEqual(calls, [
    ["session", "svg", { focus: "approval", requestId: "req-1" }],
    ["team", "runner", { focus: "step_retry", itemId: "retry-1", targetId: "step-2", attempts: 2, back: "task-center" }],
    ["evidence", { mode: "project", id: "proj-design", artifactId: "art-1", teamId: "design", back: "task-center", title: "团队任务" }],
    ["task", "3f2a8c1e-5b7d-4c9a-8e21-0d4f6a7b8c90"],
    ["owobot", { thread: "thread-1", workspace: "D:/OwO" }],
  ]);
  panel.dispose();
});

test("a row that cannot be opened explains the source in place and offers a retry; returning restores focus", async () => {
  const root = load(CENTER_FILES);
  const panel = root.OwoPanels["task-center"];
  panel._test.reset();
  const { store } = makeStore(root, { ...EMPTY_ROUTES, "/approvals/pending": { pending: [{ request_id: "r", session_id: "gone", tool: "write_file" }] } }, {});
  const host = fakeHost();
  let attempts = 0;
  await panel.mount(host, { taskCenter: store, esc: String, friendlyError: e => e.message,
    openSessionAt: async () => { attempts++; throw new Error("找不到这条会话，可能已被删除或归档"); } });
  await click(host, { "data-tc-row": "session:gone" });
  await flush();
  assert.equal(attempts, 1);
  assert.match(host.innerHTML, /无法打开（来源：会话）：找不到这条会话/);
  assert.match(host.innerHTML, /data-tc-reopen="session:gone">重试/);
  panel.dispose();
  // 从任务返回：同一行重新获得焦点。
  const back = fakeHost();
  await panel.mount(back, { taskCenter: store, esc: String });
  assert.deepEqual(back.focused, ["session:gone"]);
  assert.equal(panel._test.state().returnKey, "");
  panel.dispose();
});

test("a store from a previous mount cannot paint into the current page", async () => {
  const root = load(CENTER_FILES);
  const panel = root.OwoPanels["task-center"];
  panel._test.reset();
  const sessions = [{ id: "old", title: "旧核心的任务", mode: "agent", active_turn_id: "t" }];
  const oldStore = makeStore(root, EMPTY_ROUTES, () => ({ sessions })).store;
  const first = fakeHost();
  await panel.mount(first, { taskCenter: oldStore, esc: String });
  panel.dispose();
  const next = fakeHost();
  await panel.mount(next, { taskCenter: makeStore(root, EMPTY_ROUTES, {}).store, esc: String });
  await oldStore.refresh();
  assert.doesNotMatch(next.innerHTML, /旧核心的任务/);
  panel.dispose();
});

test("the rail badge shows the task count only after a real result", () => {
  const app = read("app.js");
  const source = /function renderTaskCenterBadge\(snap\) \{[\s\S]*?\n\}/.exec(app)[0];
  const attrs = {};
  const button = { title: "", setAttribute: (name, value) => { attrs[name] = value; } };
  const badge = { hidden: true, textContent: "", closest: () => button };
  const context = { $: id => (id === "taskCenterBadge" ? badge : null) };
  runInNewContext(source + "\nthis.render = renderTaskCenterBadge;", context);
  context.render({ everLoaded: false, todoCount: 3 });
  assert.equal(badge.hidden, true);
  context.render({ everLoaded: true, todoCount: 3 });
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, "3");
  assert.equal(attrs["aria-label"], "任务中心，3 个任务待处理");
  context.render({ everLoaded: true, todoCount: 0 });
  assert.equal(badge.hidden, true);
  assert.equal(attrs["aria-label"], "任务中心");
});

// ---------------------------------------------------------------- 旧路由与成果身份

test("old links land on the new destinations", () => {
  const domain = read("app-domain.js");
  const open = /function openPanelById\(id, options = \{\}\) \{[\s\S]*?\n\}/.exec(domain)[0];
  const fromHash = /function panelFromHash\(\) \{[\s\S]*?\n\}/.exec(domain)[0];
  const nav = load(["core/workbench-navigation.js"]).OwoWorkbenchNavigation;
  const calls = [];
  const sandbox = {
    window: { OwoWorkbenchNavigation: nav, OwoPanels: { "task-center": {}, "project-launcher": {}, permissions: {}, evidence: {}, owobot: {}, workswarm: {} },
      OwoWorkbenchView: { clearGroupFilters() {} } },
    location: { hash: "" }, owobotModeActive: false, nextMountOptions: null, document: { body: {} },
    closeComposerMenu() {}, exitOwobotMode() {}, $: () => null,
    enterOwobotMode: task => { calls.push(["owobot", task]); return true; },
    openSettingsCategory: tab => { calls.push(["settings", tab]); return true; },
    setToolsVisible() {},
  };
  sandbox.mountPanel = id => calls.push(["mount", id, sandbox.nextMountOptions && sandbox.nextMountOptions.tab || ""]);
  runInNewContext(open + "\n" + fromHash + "\nthis.open = openPanelById; this.fromHash = panelFromHash;", sandbox);
  assert.equal(sandbox.open("home"), true);
  assert.equal(sandbox.open("action-center"), true);
  assert.equal(sandbox.open("permissions"), true);
  assert.equal(sandbox.open("permissions", { direct: true, tab: "grants" }), true);
  assert.equal(sandbox.open("project-launcher"), true);
  assert.equal(sandbox.open("owobot"), true);
  assert.equal(sandbox.open("missing-panel"), false);
  assert.deepEqual(plain(calls), [
    ["mount", "task-center", ""], ["mount", "task-center", ""], ["settings", "permissions"],
    ["mount", "permissions", "grants"], ["mount", "project-launcher", ""], ["owobot", null],
  ]);
  sandbox.location.hash = "#home";
  assert.equal(sandbox.fromHash(), "home");
  sandbox.location.hash = "#permissions";
  assert.equal(sandbox.fromHash(), "permissions");
  sandbox.location.hash = "#stale-panel";
  assert.equal(sandbox.fromHash(), null);
  // 文件菜单和输入区菜单都打开协作任务表单。
  const app = read("app.js");
  assert.match(app, /label: "新建协作任务…", action: \(\) => openCollabTask\(\)/);
  assert.match(app, /\{ label: "协作任务", desc: "组长、执行员与评审员分工完成同一个目标", run: \(\) => openCollabTask\(\) \}/);
});

function evidenceSetup(get) {
  const host = { innerHTML: "", addEventListener() {}, removeEventListener() {}, querySelector: () => null, setAttribute() {} };
  const root = { OwoSessionFacts: { fromDetail: () => ({}) }, OwoCompletionRecord: { summarize: () => null } };
  runInNewContext(read("panels/evidence.panel.js"), root);
  const calls = [];
  const helpers = { esc: s => String(s), renderMarkdown: String, friendlyError: e => e.message,
    snapshot: () => ({ sessions: [{ id: "svg", title: "用svg画一个骑自行车的鹅鹅" }] }),
    get: async path => { calls.push(path); return get(path); } };
  return { panel: root.OwoPanels.evidence, state: root.OwoPanels.evidence._test.state, host, helpers, calls };
}

test("results opened from a task carry the session identity and never default to another team project", async () => {
  const r = evidenceSetup(path => path === "/teams" ? { teams: [{ project_space_id: "proj-other", objective: "另一个团队项目" }] } : {});
  r.panel.open({ mode: "session", id: "svg", turnId: "turn-1234567890" });
  await r.panel.mount(r.host, r.helpers);
  await flush();
  assert.equal(r.state.mode, "session");
  assert.equal(r.state.selected, "svg");
  assert.ok(r.calls.includes("/session/svg") && r.calls.includes("/session/svg/diff"));
  assert.ok(!r.calls.some(path => path.startsWith("/projects/")), "不读取任何团队项目的产物");
  assert.match(r.host.innerHTML, /来源<\/span><strong>会话 · 用svg画一个骑自行车的鹅鹅<\/strong><span>回合 turn-123<\/span>/);
  assert.match(r.host.innerHTML, /data-evidence-browse>查找其他任务成果/);
  assert.doesNotMatch(r.host.innerHTML, /data-evidence-mode=/, "来源明确时不显示团队/会话切换");
  r.panel.dispose();
});

test("a requested turn with only a newer host record shows the unavailability explicitly", async () => {
  const r = evidenceSetup(path => path.endsWith("/diff") ? [{ path: "notes.md" }] : { turn_history: { last_turn_id: "new-turn" } });
  r.panel.open({ mode: "session", id: "svg", turnId: "old-turn" });
  await r.panel.mount(r.host, r.helpers);
  assert.match(r.host.innerHTML, /没有读取到指定回合的宿主完成记录/);
  assert.match(r.host.innerHTML, /当前会话累计文件变更[\s\S]*?notes\.md/);
  r.panel.dispose();
});

test("opening results again while the page is still mounted keeps the new source through the remount", async () => {
  const r = evidenceSetup(path => path === "/teams" ? { teams: [{ project_space_id: "proj-other" }] } : {});
  r.panel.open({ mode: "session", id: "svg", turnId: "turn-a" });
  await r.panel.mount(r.host, r.helpers);
  await flush();
  // 页面仍挂着时再次带身份打开：openEvidence 先调用 open，再由 mountPanel 重新挂载。
  r.panel.open({ mode: "session", id: "svg", turnId: "turn-b" });
  r.panel.dispose();
  await r.panel.mount(r.host, r.helpers);
  await flush();
  assert.equal(r.state.mode, "session");
  assert.equal(r.state.selected, "svg");
  assert.equal(r.state.context.turnId, "turn-b");
  assert.match(r.host.innerHTML, /回合 turn-b/);
  // 没有新请求的普通挂载（跨任务查找）不沿用上一次的来源。
  r.panel.dispose();
  await r.panel.mount(r.host, r.helpers);
  await flush();
  assert.equal(r.state.context, null);
  r.panel.dispose();
});

test("acceptance opened from the inbox targets that project and artifact, and explains a missing version in place", async () => {
  const artifacts = { artifacts: [{ artifact_id: "art-0", version: 1 }, { artifact_id: "art-1", version: 2 }] };
  const meta = path => ({ artifact_id: path.split("/")[2], team_id: "design", version: 1, size_bytes: 4 });
  const route = path => path === "/teams" ? { teams: [] } : path.endsWith("/artifacts") ? artifacts : path.endsWith("/history") ? { reviews: [] } : path.endsWith("/content") ? { content: "body" } : meta(path);
  const r = evidenceSetup(route);
  r.panel.open({ mode: "project", id: "proj-design", artifactId: "art-1", teamId: "design" });
  await r.panel.mount(r.host, r.helpers);
  await flush(); await flush();
  assert.equal(r.state.selected, "proj-design", "团队目录里没有该项目时也按请求身份读取");
  assert.equal(r.state.artifactId, "art-1");
  assert.ok(r.calls.includes("/projects/proj-design/artifacts"));
  r.panel.dispose();

  const missing = evidenceSetup(route);
  missing.panel.open({ mode: "project", id: "proj-design", artifactId: "art-9" });
  await missing.panel.mount(missing.host, missing.helpers);
  await flush(); await flush();
  assert.equal(missing.state.artifactId, "");
  assert.match(missing.state.notice, /没有找到指定的产物版本/);
  await missing.panel.refresh();
  assert.equal(missing.state.artifactId, "");
  assert.ok(!missing.calls.some(path => path.startsWith("/artifacts/")), "不会自动打开替代版本");
  missing.panel.dispose();
});

test("work results stay in the session and keep cumulative file previews one click away", () => {
  const html = read("index.html"), app = read("app.js");
  const inspector = html.slice(html.indexOf('<aside id="right"'), html.indexOf("</aside>", html.indexOf('<aside id="right"')));
  assert.doesNotMatch(inspector, /data-workbench-panel="evidence"/);
  assert.match(inspector, /data-session-evidence>查看交付状态/);
  assert.match(inspector, /最近一轮交付状态[\s\S]*?id="taskResultFilesBtn"[^>]*>查看累计变更与预览/);
  assert.match(html, /id="trayFilesBtn" class="context-tray-item"/);
  assert.match(app, /\$\("trayFilesBtn"\)\?\.addEventListener\("click", \(\) => openSessionDiff\(\)\)/);
  assert.match(app, /\$\("taskResultFilesBtn"\)\?\.addEventListener\("click", openSessionDiff\)/);
  const source = /function openSessionReview\(\) \{[\s\S]*?\n\}/.exec(app)[0];
  const messages = [], opened = [];
  const context = { state: { sessionId: "s" }, document: { body: { classList: { contains: () => false } } },
    currentSessionMode: () => "agent", showToast: message => messages.push(message),
    setTaskDetailsVisible: value => opened.push(value), selectInspectorTab: name => opened.push(name),
    openEvidence: () => assert.fail("work results must stay in the session") };
  runInNewContext(source + "\nthis.run = openSessionReview;", context);
  assert.equal(context.run(), true);
  assert.deepEqual(opened, [true, "results"]);
  context.state.sessionId = null;
  assert.equal(context.run(), false);
  assert.match(messages[0], /打开一个任务后/);
});

test("the inline inspector clears one session's recorded evidence when rendering another", () => {
  const root = load(["core/completion-record.js", "views/task-details.view.js"]);
  const nodes = new Map();
  const doc = {
    getElementById: id => nodes.get(id),
    createElement: () => ({ textContent: "" }),
  };
  const details = { hidden: true, open: false };
  const fields = { dataset: {}, children: [], replaceChildren(...children) { this.children = children; } };
  nodes.set("taskResultEvidence", details);
  nodes.set("taskResultEvidenceFields", fields);
  root.OwoTaskDetails.render(doc, { resultFacts: { turnId: "turn-1", lastCompletionRecord: { evidence_receipt_ids: ["receipt-1"], status: "accepted" } } });
  assert.equal(details.hidden, false);
  assert.ok(fields.children.some(node => node.textContent === "turn-1"));
  assert.ok(fields.children.some(node => node.textContent === "receipt-1"));
  details.open = true;
  root.OwoTaskDetails.render(doc, { resultFacts: { turnId: "turn-2" } });
  assert.equal(details.open, false);
  assert.deepEqual(fields.children.map(node => node.textContent), ["回合", "turn-2"]);
  root.OwoTaskDetails.render(doc, {});
  assert.equal(details.hidden, true);
  assert.equal(fields.children.length, 0);
});

// ---------------------------------------------------------------- 审批「提交中」

test("session deep links focus only the matching pending request in the selected session", () => {
  const source = /function locateSessionTarget\(sessionId, options = \{\}\) \{[\s\S]*?\n\}/.exec(read("app-domain.js"))[0];
  const focused = [], notices = [];
  function node(type, id) {
    return {
      dataset: { [type]: id },
      classList: { add() {}, remove() {} },
      scrollIntoView() {},
      querySelector: () => null,
      focus: () => focused.push(id),
    };
  }
  const approvals = [node("rid", "other-session"), node("rid", "r1")];
  const questions = [node("questionId", "q1"), node("questionId", "q2")];
  const state = {
    sessionId: "s1", pendingApprovals: new Map([["other-session", { sessionId: "s2" }], ["r1", { sessionId: "s1" }]]),
    activeTurns: new Map([["s1", { pendingQuestion: "q1" }]]),
  };
  const context = { state, setTimeout() {}, renderApprovals() {}, showToast: text => notices.push(text),
    $: () => ({ querySelectorAll: () => approvals }), sessionView: () => ({ querySelectorAll: () => questions }) };
  runInNewContext(source + "\nthis.locate = locateSessionTarget;", context);
  context.locate("s1", { focus: "approval", requestId: "r1" });
  context.locate("s1", { focus: "question", questionId: "q1" });
  context.locate("s1", { focus: "approval", requestId: "other-session" });
  state.pendingApprovals.delete("r1");
  context.locate("s1", { focus: "approval", requestId: "r1" });
  context.locate("s1", { focus: "question", questionId: "q2" });
  assert.deepEqual(focused, ["r1", "q1"]);
  assert.deepEqual(notices.map(text => text.slice(0, 4)), ["这项审批", "这项审批", "这条提问"]);
});

test("an approval stays visible as submitting until the host acknowledges it, and survives a failed submit", async () => {
  const domain = read("app-domain.js");
  const source = domain.slice(domain.indexOf("function removePendingApproval("), domain.indexOf("// ---------- 用户提问卡"));
  assert.ok(source.includes("async function respondApproval("));
  let reply = deferred();
  const requests = [], renders = [], messages = [];
  const state = { sessionId: "s", activeTurns: new Map(), pendingApprovals: new Map([["r", { tool: "write_file", sessionId: "s" }]]) };
  const context = { state, approvalQueueRevision: 0, taskCenter: null, withTurnOutput: (sid, turn, fn) => fn(),
    api: (path, options) => { requests.push([path, JSON.parse(options.body)]); return reply.promise; },
    renderApprovals: () => renders.push([...state.pendingApprovals.entries()].map(([id, entry]) => [id, entry.submitting || ""])),
    addEventChip() {}, addMessage: (kind, text) => messages.push(text), toolLabel: tool => tool };
  runInNewContext(source + "\nthis.respond = respondApproval;", context);
  const first = context.respond("r", true, "once");
  assert.deepEqual(plain(renders.at(-1)), [["r", "allow"]], "提交中保留原卡片");
  await context.respond("r", true, "once");
  assert.equal(requests.length, 1, "提交中重复点击不会再次请求");
  reply.resolve({});
  await first;
  assert.deepEqual(plain(renders.at(-1)), [], "收到回执后才收起");
  assert.deepEqual(plain(requests[0]), ["/session/s/permission/r", { allow: true, scope: "once" }]);

  state.pendingApprovals.set("r2", { tool: "run_command", sessionId: "s" });
  reply = deferred();
  const failed = context.respond("r2", false);
  reply.reject(httpError(500, "core busy"));
  await failed;
  assert.deepEqual(plain(renders.at(-1)), [["r2", ""]], "提交失败保留卡片供重试");
  assert.match(messages.at(-1), /审批失败/);
  reply = deferred();
  const expired = context.respond("r2", true);
  reply.reject(httpError(404, "gone"));
  await expired;
  assert.deepEqual(plain(renders.at(-1)), [], "宿主已不再等待的审批按回执收起");
});

// ---------------------------------------------------------------- 共享本地时间

test("all pages share one local-time format instead of slicing the raw UTC string", () => {
  const { OwoLocalTime: t } = load(["core/local-time.js"]);
  const pad = n => String(n).padStart(2, "0");
  const raw = "2026-11-21T20:06:15Z";
  const d = new Date(raw);
  const hm = pad(d.getHours()) + ":" + pad(d.getMinutes());
  assert.equal(t.full(raw), d.getFullYear() + "/" + pad(d.getMonth() + 1) + "/" + pad(d.getDate()) + " " + hm + ":" + pad(d.getSeconds()));
  assert.equal(t.short(raw, new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59)), hm);
  assert.equal(t.short(raw, new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 9, 0)), "昨天 " + hm);
  assert.equal(t.short(raw, new Date(d.getFullYear(), d.getMonth(), d.getDate() + 5, 9, 0)), (d.getMonth() + 1) + "月" + d.getDate() + "日 " + hm);
  assert.equal(t.short(raw, new Date(d.getFullYear() + 1, 0, 15)), d.getFullYear() + "年" + (d.getMonth() + 1) + "月" + d.getDate() + "日");
  assert.equal(t.short(d.getTime(), d), t.short(Math.floor(d.getTime() / 1000), d), "毫秒与秒级时间戳同一结果");
  assert.equal(t.relative(d.getTime() - 20000, d), "刚刚");
  assert.equal(t.relative(d.getTime() - 5 * 60000, d), "5 分钟前");
  assert.equal(t.short(""), "");
  assert.equal(t.short("not a time"), "");
  assert.equal(t.iso("bad"), "");
  if (d.getTimezoneOffset() !== 0) assert.notEqual(t.short(raw, d), raw.slice(5, 16).replace("T", " "));
  const app = read("app.js"), domain = read("app-domain.js");
  for (const [name, source] of [["app.js", app], ["app-domain.js", domain]]) {
    assert.doesNotMatch(source, /\.slice\(5, 16\)\.replace\("T"|\.slice\(0, 19\)\.replace\("T", " "\)/, name + " 不再截取原始时间字符串");
  }
  assert.match(app, /const time = localTimeText\(raw\);/, "首页近期列表");
  assert.match(domain, /const updated = localTimeText\(raw\);/, "侧栏会话列表");
  assert.match(domain, /time\.textContent = localTimeText\(raw\);/, "OwOBot 协作任务行");
  const index = read("index.html");
  assert.ok(index.indexOf('<script src="core/local-time.js"></script>') < index.indexOf('<script src="app-domain.js"></script>'));
});
