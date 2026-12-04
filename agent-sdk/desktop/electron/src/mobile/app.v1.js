"use strict";

const API = "/mobile/api/v1";
const KEY = "owo-mobile:v1";
const $ = id => document.getElementById(id);
const clock = value => new Date(value).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
const connectionText = { checking: "连接中", online: "在线", offline: "暂不可达", unpaired: "尚未配对" };
const taskText = { ready: "等待任务", running: "执行中", approval: "等待你确认", completed: "已完成",
  interrupted: "执行已中断", failed: "执行失败", stopped: "已停止" };
const statusOf = row => taskText[row.status] || "查看任务";
let saved;
try { saved = JSON.parse(localStorage.getItem(KEY)) || {}; } catch { saved = {}; }
saved.drafts ||= {};
function persist() {
  try { localStorage.setItem(KEY, JSON.stringify(saved)); return true; } catch { return false; }
}

const state = {
  phase: "checking", info: null, thread: saved.thread || null, snapshot: null,
  tasks: [], next: null, earlier: [], before: null, busy: false, pair: null, error: "",
  reading: false, message: "", canRetry: false,
};
let stream, streamThread, refresh, healthTimer, pairTimer, threadGeneration = 0, pageGeneration = 0;
const session = () => state.info || saved.info;
const draftKey = () => state.thread || "home";

function element(tag, value = "", className) {
  const node = document.createElement(tag);
  if (value) node.textContent = value;
  if (className) node.className = className;
  return node;
}
function button(label, action, className = "text-button") {
  const node = element("button", label, className);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

async function request(path, { method = "GET", data, headers = {} } = {}) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 11_000);
  try {
    const response = await fetch(API + path, {
      method, cache: "no-store", credentials: "same-origin", redirect: "error", signal: abort.signal,
      headers: { ...headers, ...(data ? { "content-type": "application/json" } : {}),
        ...(method === "POST" && state.info?.csrf ? { "x-owo-csrf": state.info.csrf } : {}) },
      body: data ? JSON.stringify(data) : undefined,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(result.error || "请求暂不可用"), { status: response.status, result });
    return result;
  } finally { clearTimeout(timer); }
}

function clearSession() {
  stream?.close();
  clearTimeout(pairTimer);
  saved = { drafts: {} };
  persist();
  ++threadGeneration;
  ++pageGeneration;
  Object.assign(state, { info: null, phase: "unpaired", thread: null, snapshot: null, tasks: [], pair: null, earlier: [], message: "", next: null });
  $("history").close();
  $("devices").close();
  render(true);
}

function scheduleHealth(delay) {
  clearTimeout(healthTimer);
  if (!document.hidden) healthTimer = setTimeout(() => void connect(), delay);
}
function offline(delay = 8500) {
  stream?.close();
  state.phase = "offline";
  render();
  scheduleHealth(delay);
}

async function connect() {
  if (refresh) return refresh;
  refresh = (async () => {
    try {
      const info = await request("/bootstrap");
      if (saved.info?.device?.id && saved.info.device.id !== info.device.id) {
        saved = { drafts: {} };
        state.thread = null;
        state.snapshot = null;
        state.earlier = [];
      }
      state.info = info;
      state.phase = "online";
      state.pair = null;
      state.error = "";
      saved.info = { computer: info.computer, device: info.device, workspace: info.workspace };
      saved.lastOnline = Date.now();
      persist();
      render();
      const confirmation = await settleDelivery();
      await Promise.all([loadTasks(), state.thread ? fetchThread(state.thread) : null]);
      if (state.phase === "online") scheduleHealth(confirmation === "applying" ? 1800 : 30_000);
    } catch (error) {
      if (error.status === 401) {
        if (!state.pair && (state.phase !== "unpaired" || saved.info)) clearSession();
      } else offline();
    }
  })().finally(() => { refresh = null; });
  return refresh;
}

async function loadTasks(more = false) {
  if (state.phase !== "online" || (more && !state.next)) return;
  const gen = ++pageGeneration;
  try {
    const page = await request("/threads" + (more ? "?cursor=" + encodeURIComponent(state.next) : ""));
    if (gen !== pageGeneration) return;
    state.tasks = more ? [...new Map([...state.tasks, ...page.threads].map(row => [row.thread_id, row])).values()] : page.threads;
    state.next = page.next_cursor;
    renderHistory();
    if (!state.thread) displayContent();
  } catch (error) {
    if (gen !== pageGeneration) return;
    if (error.status === 401) clearSession();
    else if (!error.status || error.status >= 500) offline();
    else if (more && error.status === 409) void loadTasks();
  }
}

function receive(data) {
  state.snapshot = data;
  if (!state.earlier.length) state.before = data.before;
  const index = state.tasks.findIndex(task => task.thread_id === data.thread_id);
  if (index >= 0) state.tasks[index] = data;
  else if (state.tasks.length < 24) state.tasks.unshift(data);
  render();
}
function subscribe(id, cursor) {
  if (document.hidden || state.phase !== "online") return;
  if (stream?.readyState === EventSource.OPEN && streamThread === id) return;
  stream?.close();
  const source = new EventSource(API + "/threads/" + id + "/events?after=" + encodeURIComponent(cursor));
  stream = source;
  streamThread = id;
  const apply = event => {
    if (source !== stream || state.thread !== id || event.lastEventId === state.snapshot?.cursor) return;
    const data = JSON.parse(event.data);
    if (data.thread_id !== id) return;
    if (state.snapshot?.cursor?.split(":")[0] !== data.cursor?.split(":")[0]) state.earlier = [];
    receive(data);
  };
  source.addEventListener("snapshot", apply);
  source.addEventListener("reset", apply);
  source.addEventListener("removed", () => { if (state.thread === id) openThread(null); });
  source.onerror = () => { if (source === stream && !document.hidden) offline(1300); };
}

async function fetchThread(id, fromStart = false) {
  const gen = ++threadGeneration;
  try {
    const data = await request("/threads/" + id);
    if (gen !== threadGeneration || state.thread !== id) return;
    if (fromStart || state.snapshot?.cursor?.split(":")[0] !== data.cursor?.split(":")[0]) state.earlier = [];
    const current = state.snapshot?.cursor?.split(":");
    const fresh = data.cursor.split(":");
    if (current?.[0] !== fresh[0] || Number(current[1]) <= Number(fresh[1])) receive(data);
    subscribe(id, state.snapshot.cursor);
  } catch (error) {
    if (gen !== threadGeneration) return;
    if (error.status === 401) clearSession();
    else if (error.status === 403 || error.status === 404) {
      openThread(null);
      state.message = "此任务已从授权工作区移除。";
      render();
    } else offline();
  }
}
async function older() {
  const { thread, before } = state;
  if (!thread || !before || state.reading || state.phase !== "online") return;
  state.reading = true;
  try {
    const page = await request("/threads/" + thread + "?before=" + encodeURIComponent(before));
    if (state.thread !== thread) return;
    state.earlier = [...page.messages, ...state.earlier];
    state.before = page.before;
    displayContent();
  } catch (error) {
    if (error.status === 401) clearSession();
    else if (error.status === 409) void fetchThread(thread, true);
    else offline();
  } finally { state.reading = false; }
}
function openThread(id) {
  ++threadGeneration;
  stream?.close();
  Object.assign(state, { thread: id, snapshot: null, earlier: [], before: null, message: "" });
  saved.thread = id;
  persist();
  $("history").close();
  render(true);
  $("content").scrollTop = 0;
  if (id && state.phase === "online") void fetchThread(id, true);
  else if (!id) void loadTasks();
}

function rememberPrompt() {
  const field = $("prompt");
  const value = field.value;
  const key = draftKey();
  if (value.trim()) saved.drafts[key] = value;
  else delete saved.drafts[key];
  const keys = Object.keys(saved.drafts);
  if (keys.length > 12) delete saved.drafts[keys.find(name => name !== key)];
  persist();
  if (!CSS.supports("field-sizing", "content")) {
    field.rows = Math.max(1, Math.min(5, value.split("\n").length + Math.floor(value.length / 45)));
  }
  renderComposer();
}
async function sendCommand(input) {
  if (state.busy || state.phase !== "online" || !state.info || saved.pending) return;
  const pending = { ...input, command_id: crypto.randomUUID(), workspace_id: state.info.workspace.id,
    ...(input.type === "start" ? {} : { thread_id: state.thread }) };
  if (pending.thread_id === null) return;
  saved.pending = pending;
  if (!persist()) state.message = "当前浏览器无法保存回执，请保持页面打开。";
  await postPending();
}
async function postPending() {
  const pending = saved.pending;
  if (!pending || state.busy || state.phase !== "online") return;
  state.busy = true;
  state.canRetry = false;
  render();
  try {
    receipt(await request("/commands", { method: "POST", data: pending }), pending);
  } catch (error) {
    if (error.result?.status === "rejected") receipt(error.result, pending);
    else if (error.status === 401) clearSession();
    else if (!error.status || error.status >= 500) offline();
    else {
      delete saved.pending;
      persist();
      state.message = error.message;
      if (state.thread) void fetchThread(state.thread);
    }
  } finally { state.busy = false; render(); }
}
async function settleDelivery() {
  const pending = saved.pending;
  if (!pending || state.busy || state.phase !== "online") return;
  try {
    return receipt(await request("/commands/" + pending.command_id), pending);
  } catch (error) {
    if (error.status === 404) { state.canRetry = true; render(); }
    else if (error.status === 401) clearSession();
    else if (!error.status || error.status >= 500) offline();
  }
}
function receipt(result, pending) {
  if (saved.pending?.command_id !== pending.command_id || result.command_id !== pending.command_id) return;
  if (result.status === "applying") { scheduleHealth(1800); return "applying"; }
  delete saved.pending;
  state.canRetry = false;
  const key = pending.thread_id || "home";
  const delivered = result.status === "accepted" || result.status === "queued";
  if (delivered && saved.drafts[key]?.trim() === pending.payload?.text) delete saved.drafts[key];
  persist();
  if (delivered && result.thread_id && (state.thread === null || state.thread === pending.thread_id)) {
    if (state.thread !== result.thread_id) openThread(result.thread_id);
    else $("prompt").value = saved.drafts[key] || "";
  }
  if (state.thread) void fetchThread(state.thread);
  state.message = result.error || (result.status === "queued" ? "已送达，当前任务结束后处理这条补充要求。" : "");
  render();
}

function pairForm() {
  const wrap = element("section", "", "setup");
  wrap.append(element("h2", "连接你的电脑"), element("p", "在手机上给 Windows 里的 OwOBot 发任务，并查看同一条对话。", "muted"));
  if (state.phase === "offline" && !state.pair) {
    wrap.append(element("p", "电脑暂不可达，请确认 OwO 和 Tailscale 正在运行。", "muted"),
      button("重新连接", () => void connect(), "text-button primary"));
    return wrap;
  }
  if (state.phase === "checking") {
    wrap.append(element("p", "正在检查已有设备授权…", "muted"));
    return wrap;
  }
  if (state.pair) {
    const box = element("div", "", "notice");
    box.append(element("strong", "等待 Windows 确认"), element("p", "在电脑的「设置 → 手机控制」中允许这台手机访问。"));
    wrap.append(box, button("返回配对", () => {
      clearTimeout(pairTimer);
      state.pair = null;
      render();
    }));
    return wrap;
  }
  if (!(matchMedia("(display-mode: standalone)").matches || navigator.standalone)) {
    const install = element("div", "", "install");
    install.append(element("strong", "添加到主屏幕"),
      element("p", "iPhone 在 Safari 分享菜单中选择「添加到主屏幕」。Android 在 Chrome 菜单中选择「安装应用」。", "muted"));
    wrap.append(install);
  }
  const form = element("form");
  const nameLabel = element("label", "设备名称");
  const name = element("input");
  name.required = true;
  name.maxLength = 40;
  name.value = /iPhone|iPad/.test(navigator.userAgent) ? "我的 iPhone" : /Android/.test(navigator.userAgent) ? "我的 Android" : "我的手机";
  nameLabel.append(name);
  const numberLabel = element("label", "Windows 上的六位配对码");
  const code = element("input");
  Object.assign(code, { required: true, inputMode: "numeric", pattern: "[0-9]{6}", maxLength: 6, autocomplete: "one-time-code", placeholder: "输入配对码" });
  numberLabel.append(code);
  const submit = element("button", "申请连接", "text-button primary");
  submit.type = "submit";
  const formError = element("p", state.error, "form-message");
  formError.setAttribute("role", "status");
  form.append(nameLabel, numberLabel, submit, formError);
  form.onsubmit = async event => {
    event.preventDefault();
    submit.disabled = true;
    formError.textContent = "";
    try {
      state.pair = await request("/pair/claim", { method: "POST", data: { code: code.value, name: name.value } });
      render();
      void pollPair();
    } catch (error) {
      formError.textContent = error.message;
      submit.disabled = false;
    }
  };
  wrap.append(form);
  return wrap;
}

async function pollPair() {
  clearTimeout(pairTimer);
  const pair = state.pair;
  if (!pair) return;
  try {
    const result = await request("/pair/claim/" + pair.id, { headers: { "x-owo-claim": pair.proof } });
    if (state.pair !== pair) return;
    if (result.status === "approved") {
      state.pair = null;
      state.phase = "checking";
      await connect();
      return;
    }
    if (result.status === "denied") throw new Error("电脑拒绝了这次申请。");
  } catch (error) {
    if (state.pair !== pair) return;
    if (error.status === 410 || error.status === 404 || error.message === "电脑拒绝了这次申请。") {
      state.pair = null;
      state.error = error.message;
      render();
      return;
    }
  }
  if (state.pair === pair && Date.now() >= pair.expires_at) {
    state.error = "配对申请已过期，请在电脑上重新生成配对码。";
    state.pair = null;
    render();
    return;
  }
  if (state.pair === pair) pairTimer = setTimeout(() => void pollPair(), 1400);
}

function taskButton(task, className) {
  const row = button("", () => openThread(task.thread_id), className);
  if (task.thread_id === state.thread) row.setAttribute("aria-current", "page");
  row.append(element("strong", task.title), element("small", statusOf(task)));
  return row;
}
function offlineCard() {
  const area = element("section", "", "notice");
  area.append(element("strong", "电脑暂不可达"),
    element("p", saved.lastOnline ? "上次连接于 " + clock(saved.lastOnline) + "。重连后可发送草稿。" : "重连后可发送草稿。"),
    button("重新连接", () => {
      state.phase = "checking";
      render();
      void connect();
    }));
  return area;
}
function home() {
  const view = element("section", "", "home");
  view.append(element("h2", "新任务"));
  const workspace = element("div", "", "workspace");
  workspace.append(element("span", "工作区"), element("strong", session().workspace.name));
  view.append(workspace);
  if (state.phase === "offline") { view.prepend(offlineCard()); return view; }
  const recent = element("section", "", "recent");
  const active = state.tasks.filter(row => row.status !== "ready");
  if (active.length) {
    recent.append(element("h3", "继续工作"));
    for (const task of [...active].sort((a, b) => rank(a) - rank(b)).slice(0, 3)) recent.append(taskButton(task, "row"));
    view.append(recent);
  }
  return view;
}
function messageCard(row) {
  if (row.kind === "text") {
    const wrap = element("article", "", "message " + (row.role === "user" ? "user" : "bot"));
    if (row.role !== "user") wrap.append(element("strong", row.author || "OwO", "author"));
    if (row.text) wrap.append(element("p", row.text));
    for (const file of row.artifacts || []) {
      const anchor = element("a", file.name, "download");
      anchor.href = API + "/artifacts/" + encodeURIComponent(file.id);
      anchor.download = file.name;
      wrap.append(anchor);
    }
    return wrap;
  }
  if (row.kind === "step") return element("div", row.label, "step" + (row.ok === false ? " error-step" : ""));
  if (row.kind === "notice") {
    const status = element("article", "", "notice");
    status.append(element("strong", row.label), element("p", row.detail));
    return status;
  }
  const pending = row.state === "pending";
  const card = element("article", "", "approval" + (pending ? "" : " resolved"));
  card.append(element("h3", pending ? "需要你确认" : row.state === "unavailable" ? "审批已过期" : "审批已处理"),
    element("p", row.detail || row.title), element("small", "范围 · " + session().workspace.name + (row.tool ? " · " + row.tool : ""), "muted"));
  if (row.held) card.append(element("small", row.held, "muted"));
  if (pending) {
    const actions = element("div", "", "approval-actions");
    for (const [label, decision, style] of [["拒绝", "deny", "text-button"], ["允许本次", "allow", "text-button primary"]]) {
      const control = button(label, () => void sendCommand({ type: "approval", target_id: row.target_id, revision: row.revision, payload: { decision } }), style);
      control.disabled = state.phase !== "online" || state.busy || Boolean(saved.pending);
      actions.append(control);
    }
    card.append(actions);
  }
  return card;
}
function conversation() {
  const view = element("section", "", "thread");
  if (state.phase === "offline") view.append(offlineCard());
  const snapshot = state.snapshot;
  if (!snapshot) {
    if (state.phase === "online") view.append(element("p", "正在读取电脑上的会话…", "muted"));
    return view;
  }
  const status = element("div", statusOf(snapshot), "thread-status");
  status.dataset.status = snapshot.status;
  view.append(status);
  if (snapshot.status === "interrupted") view.append(element("p", "检查已有步骤，再补充需要继续的工作。", "muted"));
  if (state.before && state.phase === "online") view.append(button("查看更早消息", () => void older()));
  const all = new Map([...state.earlier, ...snapshot.messages].map(row => [row.id, row]));
  for (const row of all.values()) view.append(messageCard(row));
  return view;
}
function displayContent() {
  const scroll = $("content");
  const position = scroll.scrollTop;
  const nearBottom = scroll.scrollHeight - scroll.clientHeight - position < 90;
  const active = document.activeElement;
  const restore = active && $("mainView").contains(active) && active.type === "button" ? active.textContent : null;
  $("mainView").replaceChildren(!session() ? pairForm() : state.thread ? conversation() : home());
  if (state.thread && nearBottom) scroll.scrollTop = scroll.scrollHeight;
  else scroll.scrollTop = position;
  if (restore) [...$("mainView").querySelectorAll("button")].find(node => node.textContent === restore)?.focus({ preventScroll: true });
}
function rank(row) {
  return row.status === "approval" ? 0 : row.status === "running" ? 1 : 2;
}
function renderHistory() {
  if (!$("history").open) return;
  const list = $("historyList");
  const position = list.scrollTop;
  list.replaceChildren();
  const groups = [["待确认", []], ["进行中", []], ["最近任务", []]];
  for (const task of state.tasks) groups[rank(task)][1].push(task);
  for (const [label, rows] of groups) {
    if (!rows.length) continue;
    list.append(element("h3", label));
    for (const task of rows) list.append(taskButton(task, "history-item"));
  }
  if (!list.childElementCount) list.append(element("p", state.phase === "online" ? "你的任务将出现在这里。" : "重连后可查看历史。", "muted"));
  if (state.next) list.append(button("加载更多", () => void loadTasks(true), "text-button more"));
  list.scrollTop = position;
}

function renderComposer() {
  const prompt = $("prompt");
  const online = state.phase === "online";
  const send = $("send");
  $("composerWrap").hidden = !session();
  $("composer").classList.toggle("compact", Boolean(state.thread));
  prompt.placeholder = state.thread ? "补充要求…" : "告诉 OwO 要做什么…";
  $("sendText").hidden = online;
  send.setAttribute("aria-label", online ? (state.thread ? "发送补充要求" : "发送任务") : "保存草稿");
  send.disabled = !prompt.value.trim() || (online && (state.busy || Boolean(saved.pending)));
  const outbox = $("outbox");
  outbox.hidden = !saved.pending;
  outbox.replaceChildren();
  if (saved.pending) {
    outbox.append(element("strong", "正在确认送达"));
    if (online && state.canRetry && !state.busy) {
      outbox.append(element("p", "电脑暂时没有这条回执。"), button("重试提交", () => void postPending()));
    }
  }
  $("formMessage").hidden = !state.message;
  $("formMessage").textContent = state.message;
}
function render(draft = false) {
  const device = session();
  const title = state.snapshot?.title || state.tasks.find(task => task.thread_id === state.thread)?.title;
  $("pageTitle").textContent = title || "OwO";
  $("connection").dataset.phase = state.phase;
  $("connection").querySelector("span").textContent = (device ? device.computer.name + " · " : "") + connectionText[state.phase];
  $("brand").hidden = Boolean(device);
  $("openHistory").hidden = !device;
  $("stop").hidden = !state.snapshot?.run_revision;
  $("stop").disabled = state.phase !== "online" || state.busy || Boolean(saved.pending);
  if (draft) $("prompt").value = saved.drafts[draftKey()] || "";
  displayContent();
  renderComposer();
  renderHistory();
}

$("composer").onsubmit = event => {
  event.preventDefault();
  const value = $("prompt").value.trim();
  if (!value) return;
  if (state.phase !== "online") {
    rememberPrompt();
    state.message = "草稿已保存。";
    renderComposer();
    return;
  }
  void sendCommand({ type: state.thread ? "follow_up" : "start", payload: { text: value } });
};
$("prompt").oninput = () => { state.message = ""; rememberPrompt(); };
$("stop").onclick = () => {
  if (state.snapshot?.run_revision) void sendCommand({ type: "stop", target_id: state.snapshot.run_id, revision: state.snapshot.run_revision });
};
$("openHistory").onclick = () => { $("history").showModal(); renderHistory(); void loadTasks(); };
$("closeHistory").onclick = () => $("history").close();
$("newTask").onclick = () => openThread(null);
$("openDevices").onclick = () => {
  $("history").close();
  const current = session();
  if (!current) return;
  $("deviceDetails").replaceChildren(
    element("p", current.computer.name + " · " + connectionText[state.phase]),
    element("p", "已授权工作区 · " + current.workspace.name, "muted"),
    element("p", "此设备 · " + current.device.name, "muted"),
    element("p", saved.lastOnline ? "最近连接 · " + clock(saved.lastOnline) : "", "muted"),
  );
  $("disconnect").disabled = state.phase !== "online";
  $("devices").showModal();
};
$("closeDevices").onclick = () => $("devices").close();
$("disconnect").onclick = async () => {
  try {
    await request("/device/disconnect", { method: "POST", data: {} });
    clearSession();
  } catch (error) {
    if (error.status === 401) clearSession();
    else offline();
  }
};
for (const modal of [$("history"), $("devices")]) {
  modal.addEventListener("click", event => {
    const rect = modal.getBoundingClientRect();
    if (event.target === modal && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) modal.close();
  });
}
window.addEventListener("online", () => void connect());
window.addEventListener("offline", () => offline());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { stream?.close(); clearTimeout(healthTimer); }
  else if (state.pair) void pollPair();
  else void connect();
});
window.addEventListener("pageshow", event => { if (event.persisted) void connect(); });

if (window.visualViewport) {
  const resize = () => {
    document.querySelector(".app").style.height = Math.round(window.visualViewport.height) + "px";
  };
  window.visualViewport.addEventListener("resize", resize);
}
if ("serviceWorker" in navigator && window.isSecureContext) {
  void navigator.serviceWorker.register("./sw.js", { scope: "/mobile/" }).catch(() => {});
}
render(true);
void connect();
