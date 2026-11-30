import test from "node:test";
import { runInNewContext } from "node:vm";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const domain = readFileSync(join(here, "..", "app-domain.js"), "utf8");
const keySource = /function workspacePathKey\(workspace\) \{[\s\S]*?\n\}/.exec(domain)?.[0];
const adoptSource = /function adoptSessionWorkspace\(workspace\) \{[\s\S]*?\n\}/.exec(domain)?.[0];
const restoreSource = /async function restoreLastSession\(\) \{[\s\S]*?\n\}/.exec(domain)?.[0];
const titleSource = /function owoSessionHasAutoTitle\(session\) \{[\s\S]*?\n\}/.exec(domain)?.[0];
const rememberedSource = /function rememberedModeSession\(mode, sessions = [^\n]*\n[\s\S]*?\n\}/.exec(domain)?.[0];

test("opening a session adopts its workspace into the current-workspace chip", () => {
  assert.ok(keySource && adoptSource);
  const input = { value: "D:\\OwO", dataset: {} };
  const stored = [];
  let persisted = null;
  let chipSyncs = 0;
  let headerSyncs = 0;
  const context = {
    $: (id) => (id === "workspace" ? input : null),
    localStorage: { setItem: (key, value) => stored.push([key, value]) },
    rememberWorkspace: () => {},
    syncProjectChip: () => { chipSyncs += 1; },
    syncTaskDetails: () => { headerSyncs += 1; },
    persistWorkspace: (target) => { persisted = target; return Promise.resolve(); },
    showToast: () => {},
    Promise,
  };
  const adopt = runInNewContext(
    keySource + "\n" + adoptSource + "\nadoptSessionWorkspace;",
    context
  );
  assert.equal(adopt("D:\\牛来"), true);
  assert.equal(input.value, "D:\\牛来");
  assert.equal(input.dataset.path, "D:\\牛来");
  assert.deepEqual(stored, [["owo.workspace", "D:\\牛来"]]);
  assert.equal(persisted, "D:\\牛来");
  assert.equal(chipSyncs, 1);
  assert.equal(headerSyncs, 1);
  assert.equal(adopt("D:\\牛来\\"), false);
  assert.equal(chipSyncs, 1);
  assert.equal(persisted, "D:\\牛来");
});

async function restoreNavigation({ mode = "agent", workspace = "D:/OwO", sessions, storage }) {
  let selected = null;
  const context = {
    state: { sessionId: null, sessionMeta: new Map() },
    api: async () => sessions,
    $: id => id === "workspace" ? { value: workspace } : null,
    currentSessionMode: () => mode,
    window: { OwoSessionMode: { normalize: value => value || "agent" } },
    localStorage: { getItem: key => storage[key] ?? null },
    selectSession: async (id, _force, options) => { selected = { id, mode: options.mode }; },
  };
  const restore = runInNewContext(
    [keySource, titleSource, rememberedSource, restoreSource, "restoreLastSession;"].join("\n"), context
  );
  await restore();
  return selected && [selected.id, selected.mode];
}

const examples = [
  { id: "niu", mode: "agent", workspace: "D:/niu", title: "牛来任务" },
  { id: "owo", mode: "agent", workspace: "D:/OwO", title: "OwO 任务" },
  { id: "chat", mode: "chat", workspace: "", title: "一次对话" },
  { id: "empty", mode: "agent", workspace: "D:/OwO", title: "会话 084d869b" },
  { id: "archived", mode: "agent", workspace: "D:/OwO", title: "已归档", archived: true },
];

test("startup restores a mode's explicitly selected session even when Chat has no project", async () => {
  const storage = { "owo.lastSession.chat": "chat", "owo.lastSession.agent": "niu" };
  assert.deepEqual(await restoreNavigation({ mode: "chat", workspace: "", sessions: examples, storage }), ["chat", "chat"]);
  assert.deepEqual(await restoreNavigation({ sessions: examples, storage }), ["niu", "agent"]);
});

test("startup never imports history from the other mode or guesses a project", async () => {
  for (const storage of [
    {},
    { "owo.lastSession": "niu" },
    { "owo.lastSession": "empty" },
    { "owo.lastSession.agent": "chat" },
    { "owo.lastSession.agent": "archived" },
    { "owo.lastSession.agent": "", "owo.lastSession": "owo" },
  ]) {
    assert.equal(await restoreNavigation({ sessions: examples, storage }), null);
  }
  assert.deepEqual(await restoreNavigation({ sessions: examples, storage: { "owo.lastSession": "owo" } }), ["owo", "agent"]);
});

test("selected task shows its own workspace and ordinary Chat hides the project", () => {
  assert.match(domain, /state\.sessionWorkspace = String\(detail\.workspace \|\| ""\)\.trim\(\);/);
  assert.match(app, /const value = chat \? "" : \(state\.sessionId && state\.sessionWorkspace/);
});
