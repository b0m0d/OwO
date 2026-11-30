import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createRequire } from "node:module";
const nav = createRequire(import.meta.url)("../core/workbench-navigation.js");
const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");

test("the workbench has one navigation layer and every former entry has a destination", () => {
  const html = read("index.html");
  // 二级侧栏、功能搜索框和「＋ 新任务」都已移除；四宫格改为任务中心并带角标。
  assert.doesNotMatch(html, /id="panelNav"|id="panelSearch"|workbench-panel-rail|id="workbenchPanelNewTask"/);
  assert.match(html, /<button type="button" data-workbench-panel="task-center" aria-label="任务中心"[^>]*>[\s\S]*?<span>任务中心<\/span><small id="taskCenterBadge" class="rail-badge" aria-hidden="true" hidden><\/small><\/button>/);
  assert.match(html, /class="workbench-shortcuts"[^>]*>[\s\S]*?data-workbench-panel="owobot"/);
  assert.equal(nav.sections, undefined, "导航目录不再分组成二级侧栏");
  const ids = nav.entries.map(item => item.id);
  assert.equal(new Set(ids).size, ids.length);
  // 计划第三节的 19 个旧入口：先接通新位置，旧 ID 仍能解析到它。
  const destinations = {
    home: ["task-center", "左侧导航"], "project-launcher": ["project-launcher", "新建"],
    "action-center": ["task-center", "左侧导航"], "project-history": ["project-history", "协作任务记录"],
    evidence: ["evidence", "高级查找"], goal: ["goal", "项目菜单"], notes: ["notes", "项目菜单"],
    team: ["team", "设置 · 插件与技能"], "agent-tasks": ["agent-tasks", "任务中心"], "plugin-market": ["plugin-market", "设置"],
    permissions: ["permissions", "设置"], command: ["command", "设置 · 高级"], observability: ["observability", "设置 · 帮助与诊断"],
    "diagnostics-ledger": ["diagnostics-ledger", "设置 · 帮助与诊断"], capabilities: ["capabilities", "设置 · 帮助与诊断"],
    memory: ["memory", "设置 · 个性化"], eval: ["eval", "设置 · 高级"], "product-eval": ["product-eval", "设置 · 高级"],
    fleet: ["fleet", "设置 · 高级"],
  };
  assert.equal(Object.keys(destinations).length, 19);
  for (const [legacy, [id, group]] of Object.entries(destinations)) {
    assert.equal(nav.find(legacy)?.id, id, legacy);
    assert.equal(nav.find(legacy).group, group, legacy);
  }
  assert.equal(nav.find("project-launcher").title, "新建协作任务");
  assert.equal(nav.find("home").title, "任务中心");
  // 设置里的去向必须有真实分类与入口按钮。
  for (const id of ["plugin-market", "team", "fleet", "permissions", "command", "observability", "diagnostics-ledger", "capabilities", "memory", "eval", "product-eval"]) {
    const parent = nav.parentOf(id);
    assert.equal(parent.kind, "settings", id);
    assert.match(html, new RegExp('<div class="settings-tab" data-settings-tab="' + parent.tab + '"'), id);
    assert.match(html, new RegExp('class="settings-nav-item" data-settings-tab="' + parent.tab + '"'), id);
    if (id !== "plugin-market") assert.match(html, new RegExp('data-settings-page="' + id + '"'), id);
  }
  assert.match(html, /data-settings-page="plugin-market"/);
  assert.equal(nav.parentOf("owobot-history").kind, "owobot");
  assert.equal(nav.parentOf("project-history").id, "owobot-history");
  assert.equal(nav.parentOf("agent-tasks").id, "task-center");
  assert.equal(nav.railFor("agent-tasks"), "task-center");
  assert.equal(nav.railFor("permissions"), "settings");
});

test("legacy routes land on their new destinations and quick open lists the new locations", () => {
  assert.deepEqual({ ...nav.resolve("#home") }, { kind: "panel", id: "task-center", legacy: true });
  assert.deepEqual({ ...nav.resolve("action-center") }, { kind: "panel", id: "task-center", legacy: true });
  // 旧权限链接进入设置的对应分类；设置里的入口用 direct 打开具体页面。
  assert.deepEqual({ ...nav.resolve("permissions") }, { kind: "settings", tab: "permissions", id: "permissions", legacy: true });
  assert.deepEqual({ ...nav.resolve("permissions", { direct: true }) }, { kind: "panel", id: "permissions", legacy: false });
  assert.deepEqual({ ...nav.resolve("project-launcher") }, { kind: "panel", id: "project-launcher", legacy: false });
  assert.equal(nav.resolve(""), null);
  assert.deepEqual([...nav.legacyRoutes()].sort(), ["action-center", "home"]);
  assert.deepEqual(nav.search("权限").map(item => item.id), ["permissions"]);
  assert.deepEqual(nav.search("诊断").map(item => item.id).sort(), ["about", "capabilities", "diagnostics-ledger", "observability"]);
  assert.deepEqual(nav.search("OwOBot").map(item => item.id), ["owobot-history", "owobot"]);
  assert.deepEqual(nav.search("", ["notes"]).map(item => item.id), ["notes"]);
  assert.deepEqual(nav.search("project", ["notes"]), []);
  // 命令面板（Ctrl+K）是唯一的跨功能查找入口，每一项都标出新位置。
  const domain = read("app-domain.js"), app = read("app.js");
  assert.match(domain, /function openWorkbenchSearch\(\)[\s\S]*?esc\(item\.description\) \+ " · " \+ esc\(item\.group\)/);
  assert.match(app, /if \(key === "k"\) \{[\s\S]{0,160}openWorkbenchSearch\(\);/);
  assert.doesNotMatch(app + domain, /focusWorkbenchSearch|filterPanelNavigation|panelSearch|panelNav/);
});

test("empty-session entrance survives administrative notices but yields to work, failures and running turns", () => {
  const state = { sessionId: "empty" };
  const hidden = new Set();
  const views = { empty: { querySelector: () => null }, worked: { querySelector: () => ({}) }, failed: { querySelector: () => ({}) } };
  let running = null;
  const empty = { classList: { toggle: (name,on) => on ? hidden.add(name) : hidden.delete(name) } };
  const messages = { querySelector: selector => views[selector.match(/data-sid="([^"]+)"/)[1]] };
  const source = read("app.js").match(/function syncSessionWelcome\(\) \{[\s\S]*?\n\}/)[0];
  const sync = runInNewContext(source + "\nsyncSessionWelcome;", { state, $: id => id === "emptyState" ? empty : messages, currentTurn: () => running, syncEmptyLayout() {}, Boolean });
  sync(); assert.equal(hidden.has("hidden"), false);
  state.sessionId = "worked"; sync(); assert.equal(hidden.has("hidden"), true);
  state.sessionId = "empty"; sync(); assert.equal(hidden.has("hidden"), false);
  running = {}; sync(); assert.equal(hidden.has("hidden"), true);
  running = null; state.sessionId = "failed"; sync(); assert.equal(hidden.has("hidden"), true);
  state.sessionId = null; sync(); assert.equal(hidden.has("hidden"), false);
});
