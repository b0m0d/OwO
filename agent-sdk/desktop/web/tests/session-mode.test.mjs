import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, "..");
const source = readFileSync(join(web, "core", "session-mode.js"), "utf8");
const sandbox = { window: {} };
vm.runInNewContext(source, sandbox);
const mode = sandbox.window.OwoSessionMode;

test("模式解析与后端线格式一致", () => {
  assert.equal(mode.normalize("chat"), "chat");
  assert.equal(mode.normalize("CHAT"), "chat");
  assert.equal(mode.normalize("conversation"), "chat");
  assert.equal(mode.normalize("agent"), "agent");
  assert.equal(mode.normalize("default"), "agent");
  assert.equal(mode.normalize(""), "agent");
  assert.equal(mode.normalize(undefined), "agent");
  // 未知值不冒充合法值：parse 返回空串，normalize 才回退 agent。
  assert.equal(mode.parse("telepathy"), "");
  assert.equal(mode.isChat("chat"), true);
  assert.equal(mode.isChat("agent"), false);
});

test("纯对话模式必须给出「不碰本机文件」的可见提示", () => {
  assert.match(mode.notice("chat"), /不会读取或修改本机文件/);
  assert.equal(mode.notice("agent"), "");
  assert.match(mode.describe("chat").description, /不读写本地文件/);
  assert.match(mode.describe("agent").description, /读写工作区/);
  // 跨 realm 数组原型不同，deepEqual 会报"结构相同但非同一原型"，逐项断言。
  const options = mode.options();
  assert.equal(options.length, 2);
  assert.equal(options[0].id, "agent");
  assert.equal(options[1].id, "chat");
});

const app = readFileSync(join(web, "app.js"), "utf8").replace(/\r\n/g, "\n");
const domain = readFileSync(join(web, "app-domain.js"), "utf8").replace(/\r\n/g, "\n");
const html = readFileSync(join(web, "index.html"), "utf8");

function functionSource(source, declaration) {
  const start = source.indexOf(declaration);
  assert.ok(start >= 0, declaration);
  return source.slice(start, source.indexOf("\n}", start) + 2);
}

function navigationFixture() {
  const sessions = [
    { id: "chat-one", mode: "chat", title: "对话历史", workspace: "D:/legacy" },
    { id: "work-one", mode: "agent", title: "工作历史", workspace: "D:/project" },
  ];
  const reads = [];
  const stored = new Map([
    ["owo.lastSession.chat", "chat-one"],
    ["owo.lastSession.agent", "work-one"],
  ]);
  const views = new Map(sessions.map(session => [session.id, { replaceChildren() {} }]));
  const input = {
    value: "继续聊天", selectionStart: 2, selectionEnd: 4, focus() {},
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
  };
  const scroll = { scrollTop: 74, querySelector: selector => views.get(selector.split('"')[1]) };
  const chatAttachment = { id: "draft-attachment" };
  const activeTurns = new Map([["work-one", { startedAt: 42 }]]);
  const state = {
    sessionId: "chat-one", sessionMode: "chat", sessionWorkspace: "D:/legacy", selectionVersion: 0,
    composerDrafts: new Map([["work-one", { text: "继续任务", start: 0, end: 0, attachments: [] }]]),
    sessionIndex: sessions, sessionMeta: new Map(), sessionScroll: new Map([["work-one", 119]]), sessionsKnown: true,
    sessionPlans: new Map(), lastSessionPrompts: new Map(), activeTurns, attachments: [chatAttachment],
  };
  const shown = [];
  const details = new Map();
  const nav = {
    modeSwitch: { dataset: {}, hidden: true, querySelectorAll: () => [], contains: () => false },
    sessionHeader: { hidden: false },
    sessionKindMark: { dataset: {} },
  };
  const ctx = {
    state, window: { OwoSessionMode: mode },
    document: { body: { classList: { contains: () => false, toggle() {} } } },
    localStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
    $: id => nav[id] || ({ prompt: input, messages: scroll, workspace: { value: "D:/project" } }[id]),
    api: path => {
      reads.push(path);
      const entry = sessions.find(item => path === "/session/" + item.id);
      assert.ok(entry, "only the destination session is read; there is no mode write");
      return details.get(entry.id) || Promise.resolve({ ...entry, messages: [] });
    },
    closeComposerMenu() {}, closeSessionTitleMenu() {}, renderAttachmentChips() {}, updateComposerHint() {}, renderSessionList() {},
    refreshComposerModeChip: () => run.refreshModeSwitch(state.sessionMode),
    refreshComposerModelChip() {}, refreshComposerPromptChip() {},
    setTaskDetailsVisible() {}, syncTaskDetails() {}, syncSessionWelcome() {}, renderApprovals() {},
    showSessionView: id => shown.push(id), restoreSessionFacts: () => ({}), restoreSessionScroll: id => {
      scroll.scrollTop = state.sessionScroll.get(id) ?? 0;
      state.restoringScroll = false;
    },
    sessionView: id => views.get(id), currentTurn: () => activeTurns.get(state.sessionId),
    startRunStatus() {}, stopRunStatus() {}, updateComposerRunning() {}, updateScrollBottomBtn() {},
    refreshSessionPanels: async () => {}, sendQueuedFollowup() {}, friendlyError: error => error.message,
    showToast(message) { throw new Error(message); }, owoSessionHasAutoTitle: () => false,
    workspacePathKey: path => path,
  };
  const sources = [
    [app, 'function rememberSessionMode('], [app, 'function currentSessionMode('],
    [app, 'function cacheSessionMeta('], [app, 'function showHomeView('], [app, 'function switchSessionMode('],
    [app, 'function refreshModeSwitch('],
    [domain, 'function composerDraftKey('], [domain, 'function saveComposerDraft('], [domain, 'function restoreComposerDraft('],
    [domain, 'function rememberModeSession('], [domain, 'function rememberedModeSession('], [domain, 'async function selectSession('],
    [domain, 'function withTurnOutput('],
  ].map(([source, header]) => functionSource(source, header));
  const run = vm.runInNewContext('const MODE_PREF_KEY = "owo.homeMode.v2";\nlet writeTargetSid = null;\n' +
    sources.join("\n") + "\n({switchSessionMode, showHomeView, refreshModeSwitch, withTurnOutput, writeTarget: () => writeTargetSid});", ctx);
  return { ...run, nav, reads, state, input, scroll, shown, stored, details, chatAttachment, activeTurns };
}

test("tabs navigate to independent sessions without modifying their mode or dropping composer state", async () => {
  assert.equal((app.match(/switchSessionMode\(button\.dataset\.modeSwitch\)/g) || []).length, 1);
  assert.doesNotMatch(app, /\/session\/\$\{state\.sessionId\}\/mode/);
  assert.match(html, /id="modeSwitch" class="mode-switch" role="tablist"/);
  const ui = navigationFixture();
  ui.switchSessionMode("agent");
  await new Promise(setImmediate);
  assert.deepEqual(ui.shown, ["work-one"]);
  assert.equal(ui.state.sessionMode, "agent");
  assert.equal(ui.input.value, "继续任务");
  assert.equal(ui.scroll.scrollTop, 119);
  assert.equal(ui.state.attachments.length, 0);

  ui.input.value = "任务草稿更新";
  ui.switchSessionMode("chat");
  await new Promise(setImmediate);
  assert.equal(ui.state.sessionId, "chat-one");
  assert.equal(ui.input.value, "继续聊天");
  assert.equal(ui.input.selectionStart, 2);
  assert.equal(ui.state.attachments[0], ui.chatAttachment);
  assert.equal(ui.scroll.scrollTop, 74);
  assert.equal(ui.activeTurns.get("work-one").startedAt, 42);
  ui.switchSessionMode("agent");
  await new Promise(setImmediate);
  assert.equal(ui.input.value, "任务草稿更新");
  assert.deepEqual(ui.reads, ["/session/work-one", "/session/chat-one", "/session/work-one"]);
});

test("returning home restores the mode tabs and keeps both remembered sessions", async () => {
  const ui = navigationFixture();
  ui.showHomeView({ focus: false, preserveSelection: true });
  assert.equal(ui.nav.modeSwitch.hidden, false);
  assert.equal(ui.nav.sessionHeader.hidden, true);
  assert.equal(ui.stored.get("owo.lastSession.chat"), "chat-one");
  assert.equal(ui.stored.get("owo.lastSession.agent"), "work-one");

  ui.switchSessionMode("agent");
  await new Promise(setImmediate);
  assert.equal(ui.nav.modeSwitch.hidden, true);
  assert.equal(ui.nav.sessionHeader.hidden, false);
  assert.equal(ui.nav.sessionKindMark.dataset.kind, "agent");
});

test("a late Work response cannot change the active chat or its draft", async () => {
  const ui = navigationFixture();
  let finish;
  ui.details.set("work-one", new Promise(resolve => { finish = resolve; }));
  ui.switchSessionMode("agent");
  ui.switchSessionMode("chat");
  finish({ mode: "agent", workspace: "D:/project", messages: [] });
  await new Promise(setImmediate);
  assert.equal(ui.state.sessionId, "chat-one");
  assert.equal(ui.state.sessionMode, "chat");
  assert.equal(ui.input.value, "继续聊天");
  assert.equal(ui.shown.at(-1), "chat-one");
});

test("a new Work draft stays blank on first visit and returns independently of a Chat draft", async () => {
  const ui = navigationFixture();
  ui.stored.set("owo.lastSession.agent", "");
  ui.switchSessionMode("agent");
  assert.equal(ui.state.sessionId, null);
  assert.equal(ui.input.value, "");
  ui.input.value = "新任务草稿";
  ui.switchSessionMode("chat");
  await new Promise(setImmediate);
  ui.switchSessionMode("agent");
  assert.equal(ui.input.value, "新任务草稿");
  assert.deepEqual(ui.reads, ["/session/chat-one"]);
});

test("background execution keeps its own transcript target and tool timeline", () => {
  const ui = navigationFixture();
  const work = { toolRun: { owner: "work-one" } };
  const chat = { toolRun: { owner: "chat-one" } };
  ui.withTurnOutput("work-one", work, () => {
    assert.equal(ui.writeTarget(), "work-one");
    assert.equal(ui.state.toolRun.owner, "work-one");
    ui.withTurnOutput("chat-one", chat, () => {
      assert.equal(ui.writeTarget(), "chat-one");
      assert.equal(ui.state.toolRun.owner, "chat-one");
      ui.state.toolRun = { owner: "new-chat-output" };
    });
    assert.equal(ui.state.toolRun.owner, "work-one");
  });
  assert.equal(ui.writeTarget(), null);
  assert.equal(chat.toolRun.owner, "new-chat-output");
  assert.notEqual(work.toolRun, chat.toolRun);
});

test("title actions apply to the selected conversation even if navigation changes while a dialog is open", async () => {
  const requests = [];
  const state = { sessionId: "chat-one" };
  const run = vm.runInNewContext(functionSource(domain, "async function runSessionAction(") + "\nrunSessionAction;", {
    state,
    owoSessionHasAutoTitle: () => false,
    setDeferredTitle() {},
    owoSessionDisplayTitle: session => session.title,
    askText: async () => {
      state.sessionId = "work-one";
      return "新标题";
    },
    askConfirm: async () => false,
    api: async (path, options) => requests.push([path, options.method, options.body]),
    refreshSessions: async id => requests.push(["refresh", id]),
  });
  const opened = { id: "chat-one", title: "旧标题", mode: "chat" };
  await run("rename", opened);
  await run("delete", opened);
  assert.deepEqual(requests, [
    ["/session/chat-one/rename", "POST", '{"title":"新标题"}'],
    ["refresh", "work-one"],
  ]);
});
