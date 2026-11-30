import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const domain = readFileSync(new URL("../app-domain.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../chatgpt.css", import.meta.url), "utf8");
const mode = readFileSync(new URL("../core/session-mode.js", import.meta.url), "utf8");

test("顶层只提供对话 / Work 两个模式，且切换控件在页面主区", () => {
  assert.match(html, /id="modeSwitch" class="mode-switch" role="tablist"/);
  const buttons = html.match(/data-mode-switch="/g) || [];
  assert.equal(buttons.length, 2, "模式只能有对话与 Work 两个选项");
  assert.match(html, /data-mode-switch="chat" aria-selected="true">对话</);
  assert.match(html, /data-mode-switch="agent" aria-selected="false" tabindex="-1">工作区</);
  assert.match(mode, /label: "对话"/);
  assert.match(mode, /label: "Work"/);
  assert.match(app, /function refreshModeSwitch\(mode\)/);
  assert.match(app, /switchSessionMode\(button\.dataset\.modeSwitch\)/);
  assert.match(css, /\.mode-switch \{/);
});

test("侧栏顶部入口打开当前模式的空白输入页", () => {
  assert.match(html, /id="sidebarNewChat" class="primary workbench-create-task"[\s\S]{0,600}<span>新建对话<\/span>/);
  assert.doesNotMatch(html, /id="sidebarNewChat"[^>]*data-workbench-panel/);
  assert.match(app, /for \(const id of \["railNewChat", "newChatTop", "sidebarNewChat", "newSession"\]\) \{\s*\$\(id\)\?\.addEventListener\("click", startNewConversation\)/);
});

test("侧栏保持 10-30 的单列结构：品牌头 + 工作区 + 新建对话 + 工作入口 + 会话列表", () => {
  // 合并后的页面用 10-30 的样式表；agent-frame 的旧外壳（chatgpt.css / sidebar-rail.css）不再加载。
  assert.doesNotMatch(html, /href="chatgpt\.css"/);
  assert.doesNotMatch(html, /href="sidebar-rail\.css"/);
  assert.doesNotMatch(html, /<nav class="codex-rail"/, "旧图标栏入口已全部并入品牌侧栏");
  assert.match(html, /id="sidebarBrandBtn" class="sidebar-product sidebar-brand"/);
  assert.match(html, /class="sidebar-product-name"[^>]*><strong>O<span class="owo-w">w<\/span>O<\/strong><span>AGENT<\/span>/);
  assert.match(html, /id="sidebarWorkspaceBtn"/);
  assert.match(html, /id="sidebarNewChat"[\s\S]{0,600}<span>新建对话<\/span>[\s\S]{0,160}<kbd class="sidebar-kbd" aria-hidden="true">Ctrl N<\/kbd>/);
  assert.match(html, /<nav class="workbench-shortcuts" aria-label="主要工作入口">/);
  for (const panel of ["task-center", "owobot", "automations", "custom-workflows"]) {
    assert.match(html, new RegExp('data-workbench-panel="' + panel + '"'));
  }
  assert.match(html, /id="sidebarHome"/);
  assert.match(html, /id="sidebarToolsBtn"/);
  assert.match(html, /id="sidebarSearchBtn"[\s\S]{0,200}aria-label="搜索会话"/);
  assert.match(html, /<span class="codex-sessions-head">最近对话<\/span>/);
  assert.match(html, /<ul id="sessionList" class="list codex-sessions"><\/ul>/);
  assert.match(html, /id="codexSettingsEntry" class="codex-footer-btn"/);
  const homeClick = app.split('$("sidebarHome")?.addEventListener("click", () => {')[1].split('\n});')[0];
  assert.match(homeClick, /contains\("settings-open"\)[\s\S]*setSettingsPageVisible\(false\);[\s\S]*return;/);
  assert.match(homeClick, /showHomeView\(\{ preserveSelection: true \}\)/);
  assert.match(app, /for \(const id of \["railNewChat", "newChatTop", "sidebarNewChat", "newSession"\]\) \{\s*\$\(id\)\?\.addEventListener\("click", startNewConversation\)/);
  assert.match(domain, /#sidebar .codex-sidebar \[data-workbench-panel\]/);
});

test("对话示例移到输入框下方，默认隐藏且点击只填入不发送", () => {
  assert.match(html, /id="chatStarters" class="chat-starters home-suggestions hidden"/);
  assert.match(html, /id="workStarters" class="chat-starters home-suggestions hidden"/);
  assert.equal((html.match(/data-chat-starter="/g) || []).length, 4);
  assert.equal((html.match(/data-work-starter="/g) || []).length, 3);
  assert.equal((html.match(/data-workflow-brief="/g) || []).length, 1);
  assert.match(css, /\.home-suggestions \{[\s\S]*order: 4;[\s\S]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(css, /body:has\(#emptyState\.hidden\) \.home-suggestions \{ display: none; \}/);
  assert.match(app, /const chip = event\.target\.closest\("\[data-chat-starter\]"\)/);
  assert.match(app, /input\.value = chip\.dataset\.chatStarter \|\| ""/);
  assert.match(app, /input\.dispatchEvent\(new Event\("input", \{ bubbles: true \}\)\)/);
  assert.doesNotMatch(app, /data-chat-starter[\s\S]{0,400}requestSubmit/);
  // Work 的「一句话生成工作流」直接打开画布并聚焦，不把长度有限的建议当任务发送。
  assert.match(app, /const workflow = event\.target\.closest\("\[data-workflow-brief\]"\)/);
  assert.match(app, /openPanelById\("custom-workflows"\)/);
  assert.match(app, /panel\.focusBrief\(brief\)/);
  assert.doesNotMatch(app, /data-workflow-brief[\s\S]{0,400}requestSubmit/);
});

test("模式切换驱动两套空状态与两套建议", () => {
  assert.match(app, /function syncChatStarters\(mode\)/);
  assert.match(app, /starters\.classList\.toggle\("hidden", !chat\)/);
  assert.match(app, /workStarters\.classList\.toggle\("hidden", chat\)/);
  assert.match(app, /title: "今天想聊点什么？"/);
  assert.match(app, /title: "今天要一起完成什么？"/);
  assert.match(app, /提问、讨论或查资料。/);
  assert.match(app, /function refreshComposerModeChip\(\)[\s\S]*?syncChatStarters\(mode\);/);
});

test("默认进入对话模式，刷新后不用先选工作区", () => {
  assert.match(app, /sessionMode: "chat"/);
  assert.match(app, /const MODE_PREF_KEY = "owo\.homeMode\.v2";/);
  // parse("") 会归一成 agent；没有原始偏好时必须保留默认 chat。
  assert.match(app, /const raw = localStorage\.getItem\(MODE_PREF_KEY\);/);
  assert.match(app, /const saved = raw && window\.OwoSessionMode/);
  // 静态页面写的是 Work 模式的标题；对话模式的标题与说明由 app.js 运行时替换。
  assert.match(html, /<h2 id="emptyStateTitle">你想完成什么？<\/h2>/);
  assert.match(app, /title: "今天想聊点什么？"/);
});

test("对话不选工作区也能开始，Work 仍先要求目录", () => {
  assert.match(domain, /if \(!workspace && mode === "agent"\) \{/);
  assert.match(domain, /const chatMode = typeof currentSessionMode === "function" && currentSessionMode\(\) === "chat";/);
  assert.match(domain, /!chatMode\) \{[\s\S]{0,160}?openWorkspaceMenu/);
  assert.match(app, /const displayName = name \|\| \(chat \? "对话" : "未选择项目"\);/);
  assert.match(app, /const needsWorkspace = !value && !state\.sessionId && !chat;/);
  assert.match(domain, /const workspace = mode === "chat" \? "" :/);
});

test("对话侧栏平铺对话，工作区按项目分组", () => {
  assert.match(domain, /window\.OwoSessionMode\.normalize\(session\.mode\) === mode/);
  assert.match(domain, /const workspaces = chat \? \[\] :/);
  assert.match(domain, /if \(chat\) \{[\s\S]{0,220}renderSession\(session, 0, ""\)/);
  assert.match(app, /const heading = chat \? "最近对话" : "最近任务"/);
  assert.match(domain, /chat \? '<span class="session-kind-icon" data-kind="chat"/);
});

test("切换模式同步入口、项目控件和后台运行提示", () => {
  const match = /function refreshComposerModeChip\(\) \{[\s\S]*?\n\}/.exec(app);
  assert.ok(match);
  const calls = [];
  const refresh = runInNewContext(match[0] + "\nrefreshComposerModeChip;", {
    $: () => null,
    currentSessionMode: () => "chat",
    refreshModeSwitch: mode => calls.push(mode),
    syncChatStarters: () => calls.push("starters"),
    syncProjectChip: () => calls.push("project"),
    refreshModeActivity: () => calls.push("activity"),
  });
  refresh();
  assert.deepEqual(calls, ["chat", "starters", "project", "activity"]);
});
