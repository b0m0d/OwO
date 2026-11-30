import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const domain = readFileSync(new URL("../app-domain.js", import.meta.url), "utf8");

function inputHarness(slash = false, running = false) {
  let handler;
  const calls = { sent: 0, queued: 0, command: 0, closed: 0, prevented: 0 };
  const match = app.match(/\$\("prompt"\)\.addEventListener\("keydown", \(event\) => \{[\s\S]*?\n\}\);/);
  assert.ok(match);
  runInNewContext(match[0], {
    $: () => ({ addEventListener: (_type, fn) => { handler = fn; } }),
    composerMenuEl: slash ? { dataset: { owner: "slash" } } : null,
    slashActiveIndex: 0,
    slashMatches: [{ name: "new" }],
    currentTurn: () => running ? {} : null,
    sendPrompt: () => calls.sent++,
    queueFollowup: () => calls.queued++,
    runSlashCommand: () => calls.command++,
    closeSlashMenu: () => calls.closed++,
    refreshSlashMenu() {},
    updateComposerHint() {},
  });
  return {
    calls,
    key: (overrides = {}) => handler({
      key: "Enter", shiftKey: false, isComposing: false, keyCode: 13,
      preventDefault: () => calls.prevented++, ...overrides,
    }),
  };
}

test("confirming Chinese IME candidates never sends a turn or executes a slash command", () => {
  for (const slash of [false, true]) {
    const h = inputHarness(slash);
    h.key({ isComposing: true });
    h.key({ keyCode: 229 });
    assert.deepEqual(h.calls, { sent: 0, queued: 0, command: 0, closed: 0, prevented: 0 });
  }
});

test("Enter sends once, Shift+Enter preserves a newline, and slash Enter executes only the command", () => {
  const h = inputHarness();
  h.key({ shiftKey: true });
  assert.equal(h.calls.sent, 0);
  assert.equal(h.calls.prevented, 0);
  h.key();
  assert.equal(h.calls.sent, 1);
  assert.equal(h.calls.prevented, 1);
  const slash = inputHarness(true);
  slash.key();
  assert.equal(slash.calls.command, 1);
  assert.equal(slash.calls.sent, 0);
});

test("Enter queues a follow-up during a turn without sending a second request", () => {
  const h = inputHarness(false, true);
  h.key({ shiftKey: true });
  h.key({ isComposing: true });
  h.key();
  assert.deepEqual(h.calls, { sent: 0, queued: 1, command: 0, closed: 0, prevented: 1 });
});

test("withdraw clears the queue, restores empty input, and preserves an existing draft", () => {
  const wiring = app.match(/\$\("withdrawFollowupBtn"\)\.addEventListener\("click", \(\) => \{[\s\S]*?\n\}\);/);
  assert.ok(wiring);
  for (const start of ["", "a different draft"]) {
    let click;
    const input = { value: start, focus() {} };
    const state = {
      sessionId: "one", attachments: [],
      queuedFollowups: new Map([["one", { prompt: "queued text" }], ["two", { prompt: "other session" }]]),
    };
    runInNewContext(wiring[0], {
      state, $: id => id === "prompt" ? input : { addEventListener: (_type, handler) => { click = handler; } },
      updateComposerHint() {}, updateComposerRunning() {},
    });
    click();
    assert.equal(input.value, start || "queued text");
    assert.deepEqual([...state.queuedFollowups.keys()], ["two"]);
  }
});

test("only the queued text is rendered, and the send action appears for held messages", () => {
  const ids = ["queueFollowupBtn", "prompt", "queuedFollowup", "queuedFollowupStatus",
    "queuedFollowupText", "sendFollowupBtn"];
  const elements = Object.fromEntries(ids.map(id => [id, { value: "new draft", removeAttribute() {} }]));
  const source = domain.slice(domain.indexOf("function followupHasAttachments("), domain.indexOf("function queueFollowup("));
  const render = runInNewContext(source + "\nrenderFollowupQueue;", {
    $: id => elements[id], state: { attachments: [] },
  });
  render({ turnId: "turn" }, null);
  assert.equal(elements.queueFollowupBtn.hidden, false);
  assert.equal(elements.queuedFollowup.hidden, true);
  const prompt = "<draft & review>";
  render({ turnId: "turn" }, { prompt, status: "waiting" });
  assert.equal(elements.queueFollowupBtn.hidden, true);
  assert.equal(elements.queuedFollowupText.textContent, prompt);
  assert.equal(elements.sendFollowupBtn.hidden, true);
  render(null, { prompt, status: "held" });
  assert.equal(elements.sendFollowupBtn.hidden, false);
  assert.equal(elements.prompt.value, "new draft");
});

test("a session's project context cannot be replaced by the new-session workspace target", () => {
  const elements = Object.fromEntries([
    "workspace", "composerProjectName", "sidebarWorkspaceName", "composerProjectBtn",
    "sidebarWorkspaceBtn", "emptyState", "emptyStateTitle", "emptyStateDescription", "emptyStateWorkspaceBtn",
  ].map(id => [id, { value: "D:\\next-project", textContent: "", classList: { toggle() {} } }]));
  const state = { sessionId: "current", sessionWorkspace: "C:\\projects\\active-project" };
  elements.emptyStateTitle.replaceChildren = function (...parts) { this.textContent = parts.map(part => part.textContent || part).join(""); };
  const sync = runInNewContext(app.match(/function syncProjectChip\(\) \{[\s\S]*?\n\}/)[0] + "\nsyncProjectChip;", {
    $: id => elements[id], state, currentSessionMode: () => "agent",
    document: { querySelector: () => null, createElement: () => ({ setAttribute() {}, addEventListener() {} }) },
    workspaceLabel: path => path.split(/[\\/]/).at(-1),
    EMPTY_STATE_COPY: { agent: { title: "开始", description: "目标" } },
  });
  sync();
  assert.equal(elements.composerProjectName.textContent, "active-project");
  assert.equal(elements.emptyStateTitle.textContent, "在 active-project 中开始构建");
  assert.equal(elements.workspace.value, "D:\\next-project", "showing the session never changes the next-session target");
  state.sessionId = null;
  sync();
  assert.equal(elements.composerProjectName.textContent, "next-project");
});

test("new Work conversations prefer the chosen next project and otherwise retain the current session's project", async () => {
  const domain = readFileSync(new URL("../app-domain.js", import.meta.url), "utf8");
  const input = { value: "" };
  const state = { sessionWorkspace: "C:\\projects\\active", sessionMode: "agent" };
  const workspaces = [];
  const create = runInNewContext(domain.match(/async function newSession\(workspaceOverride, [^\n]*\n[\s\S]*?\n\}/)[0] + "\nnewSession;", {
    $: () => input, state, currentSessionMode: () => "agent",
    localStorage: { setItem() {} },
    getHomeModel: () => "",
    ModelRouting: {
      effectiveDefaultModel: () => "",
      buildCreateSessionRequest: workspace => { workspaces.push(workspace); return { workspace }; },
    },
    api: async () => ({ id: "created" }), selectSession: async () => {},
    syncSessionWelcome() {}, showToast() {}, persistWorkspace: async () => true,
  });
  await create();
  input.value = "D:\\next-project";
  await create();
  await create("E:\\explicit-project");
  await create("E:\\explicit-project", { mode: "chat" });
  assert.deepEqual(workspaces, ["C:\\projects\\active", "D:\\next-project", "E:\\explicit-project", ""]);
});

test("the send control exposes Stop only for the current session and reports cancellation in flight", () => {
  let turn = null;
  const attributes = {};
  let iconWrites = 0;
  const button = {
    classList: { toggle() {} },
    dataset: {},
    getAttribute: (name) => attributes[name],
    setAttribute: (name, value) => { attributes[name] = value; },
    set innerHTML(_icon) { iconWrites += 1; },
  };
  const update = runInNewContext(app.match(/function updateComposerRunning\(\) \{[\s\S]*?\n\}/)[0] + "\nupdateComposerRunning;", {
    $: () => button, currentTurn: () => turn, currentSessionMode: () => "chat", STOP_SVG: "stop", SEND_SVG: "send",
    refreshModeActivity() {},
    document: { body: { classList: { contains: () => false } } },
    state: { queuedFollowups: new Map(), attachments: [] }, renderFollowupQueue() {},
  });
  update();
  assert.equal(attributes["aria-label"], "发送");
  turn = {};
  update();
  assert.equal(attributes["aria-label"], "中断当前回合");
  assert.equal(button.disabled, false);
  turn.stopping = true;
  update();
  assert.equal(button.disabled, true);
  assert.equal(attributes["aria-busy"], "true");
  update();
  assert.equal(iconWrites, 2, "repeated updates and cancellation do not replace an unchanged icon");
  turn = null;
  update();
  assert.equal(attributes["aria-label"], "发送");
  assert.equal(attributes["aria-busy"], "false");
});
