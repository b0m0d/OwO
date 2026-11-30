import test from "node:test";
import { runInNewContext } from "node:vm";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const domain = readFileSync(join(here, "..", "app-domain.js"), "utf8");
const index = readFileSync(join(here, "..", "index.html"), "utf8");
const style = readFileSync(join(here, "..", "style.css"), "utf8");
const modelRouting = readFileSync(join(here, "..", "core", "model-routing.js"), "utf8");
const sessionStartSource = readFileSync(join(here, "..", "core", "session-start.js"), "utf8");
const pickerContext = { window: {} };
for (const file of ["core/markdown.js", "views/model-picker.view.js"]) {
  runInNewContext(readFileSync(join(here, "..", file), "utf8"), pickerContext);
}
const { render, filterChoices, nextChoice } = pickerContext.window.OwoModelPickerView;
test("new sessions use the selected home model instead of previous session overrides", () => {
  assert.match(domain, /const model = getHomeModel\(\)/);
  assert.match(domain, /buildCreateSessionRequest\(\s*workspace,\s*modelOverride,/);
  assert.match(domain, /state\.sessionMode/);
  assert.doesNotMatch(app, /data-model-default/);
  assert.match(app, /sessionModelUpdateQueue\.enqueue\(sessionId, model\)/);
  assert.match(modelRouting, /createSessionModelUpdateQueue/);
  assert.match(modelRouting, /buildSessionModelRequest\(model\)/);
  assert.match(index, /core\/model-routing\.js/);
});
test("sidebar exposes project workspaces and Electron project creation", () => {
  assert.match(index, /id="sidebarWorkspaceBtn"/);
  assert.match(app, /create_project_workspace/);
  assert.match(app, /recentWorkspaces/);
});

test("empty workspace is shown consistently instead of a fake local project", () => {
  assert.match(index, /id="sidebarWorkspaceName" hidden>未选择项目</);
  assert.match(index, /id="composerProjectName">未选择项目</);
  assert.match(index, /当前工作区 <strong>未选择项目<\/strong>/);
  assert.match(app, /composer-project-search[\s\S]*?placeholder="搜索项目"/);
  assert.match(app, /class="composer-menu-item composer-project-new" data-project-action="create"/);
  // 对话没有项目时显示"对话"，不把聊天误报成"未选择项目"。
  assert.match(app, /const displayName = name \|\| \(chat \? "对话" : "未选择项目"\)/);
});



test("model picker states the change scope and provides a searchable model list", () => {
  assert.match(app, /state\.sessionId \? "只影响当前会话" : "新会话默认"/);
  const options = {
    models: Array.from({ length: 6 }, (_, index) => ({ id: "model-" + index, name: "模型 " + index, tags: [] })),
    appliedId: "model-0", scope: "只影响当前会话", effortModes: [],
  };
  assert.match(render(options), /只影响当前会话/);
  assert.match(render(options), /data-model-search-input/);
  assert.doesNotMatch(render({ ...options, models: options.models.slice(0, 5) }), /data-model-search-input/);

  const choices = [
    { dataset: { modelSearch: "glm-5.3-flash BigModel" }, parentElement: { hidden: false } },
    { dataset: { modelSearch: "qwen3.8-max Qwen" }, parentElement: { hidden: false } },
  ];
  assert.equal(filterChoices(choices, " QWEN ")[0], choices[1]);
  assert.deepEqual(choices.map(choice => choice.parentElement.hidden), [true, false]);
  assert.equal(filterChoices(choices, "missing").length, 0);
  assert.deepEqual(choices.map(choice => choice.parentElement.hidden), [true, true]);
  assert.equal(filterChoices(choices, "").length, 2);
});

test("model picker supports keyboard traversal across filtered choices", () => {
  const choices = ["DeepSeek", "Kimi", "DeepSeek Economy"].map(modelSearch => ({
    dataset: { modelSearch }, parentElement: { hidden: false },
  }));
  const visible = filterChoices(choices, "deepseek");
  assert.equal(nextChoice(visible, "ArrowDown", null), choices[0]);
  assert.equal(nextChoice(visible, "ArrowUp", null), choices[2]);
  assert.equal(nextChoice(visible, "ArrowDown", choices[0]), choices[2]);
  assert.equal(nextChoice(visible, "ArrowUp", choices[2]), choices[0]);
  assert.equal(nextChoice(visible, "Home", choices[2]), choices[0]);
  assert.equal(nextChoice(visible, "End", choices[0]), choices[2]);
  assert.equal(nextChoice([], "ArrowDown", null), null);
});

test("composer menu placement uses the final width and keeps a viewport gutter", () => {
  const match = /function composerMenuPosition\(triggerRect, menuRect, viewportWidth\) \{[\s\S]*?\n\}/.exec(app);
  assert.ok(match);
  const position = runInNewContext(match[0] + "\ncomposerMenuPosition;", {});
  const result = position(
    { right: 664, top: 520, bottom: 540 },
    { width: 336, height: 320 },
    664,
  );
  assert.deepEqual({ left: result.left, right: 664 - result.left - 336 }, { left: 316, right: 12 });
});

test("narrow composer keeps per-session model switching reachable", () => {
  const mobile = style.slice(style.indexOf("@media (max-width: 700px)"));
  assert.match(mobile, /#modelChip\s*\{\s*display:\s*inline-flex/);
  assert.match(mobile, /#effortChip\s*\{\s*display:\s*none/);
});


test("model settings warn on mismatched current models and expose provider-compatible choices", () => {
  assert.match(index, /id="modelCompatibilityHint"/);
  assert.match(app, /providerModelOptionState\(/);
  assert.match(app, /syncProviderModels\(preset\)/);
  assert.match(modelRouting, /providerModelOptionState/);
});

test("blank prompt and model setup gates run before automatic session creation", () => {
  const body = /async function sendPrompt\([^)]*\) \{([\s\S]*?)\n\}/.exec(domain)?.[1];
  assert.ok(body);
  const blankInputGate = body.indexOf("if (!prompt && !submittedAttachments.length) return;");
  assert.ok(blankInputGate >= 0 && blankInputGate < body.indexOf("promptSessionStart.run(() => newSession(), sourceSelection)"));
  assert.ok(body.indexOf("if (modelGateMissing())") < body.indexOf("promptSessionStart.run(() => newSession(), sourceSelection)"));
  assert.match(body, /if \(promptInput\.value === promptValue\) promptInput\.value = ""/);
});

test("automatic first-send session creation is single-flight and can retry after failure", async () => {
  const context = {};
  runInNewContext(sessionStartSource, context);
  const gate = context.OwoSessionStart.createSessionStartGate();
  let creates = 0;
  let release;
  const pendingCreate = new Promise((resolve) => { release = resolve; });
  const first = gate.run(() => { creates += 1; return pendingCreate; });
  const second = gate.run(() => { creates += 1; return Promise.resolve("duplicate"); });
  assert.equal(first, second);
  await Promise.resolve();
  assert.equal(creates, 1);
  release("session-1");
  assert.equal(await first, "session-1");
  assert.equal(await gate.run(() => { creates += 1; return "session-2"; }), "session-2");
  assert.equal(creates, 2);

  let fail = true;
  await assert.rejects(gate.run(() => {
    if (fail) { fail = false; throw new Error("creation failed"); }
    return "recovered";
  }), /creation failed/);
  assert.equal(await gate.run(() => "recovered"), "recovered");
});

test("different entry selections can create independently while a duplicate send shares its request", async () => {
  const context = {};
  runInNewContext(sessionStartSource, context);
  const gate = context.OwoSessionStart.createSessionStartGate();
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const chat = gate.run(() => pending, 1);
  const work = gate.run(() => "work-session", 2);
  assert.equal(gate.run(() => "duplicate", 1), chat);
  assert.equal(await work, "work-session");
  release("chat-session");
  assert.equal(await chat, "chat-session");
});

test("first send uses the single-flight automatic session gate", () => {
  assert.match(index, /core\/session-start\.js/);
  assert.match(domain, /const promptSessionStart = OwoSessionStart\.createSessionStartGate\(\)/);
  const body = /async function sendPrompt\([^)]*\) \{([\s\S]*?)\n\}/.exec(domain)?.[1];
  assert.ok(body);
  assert.match(body, /await promptSessionStart\.run\(\(\) => newSession\(\), sourceSelection\)/);
});

test("model changes serialize by session and stale session responses cannot update the current chip", () => {
  assert.match(app, /createSessionModelUpdateQueue/);
  const body = /async function selectModel\(id\) \{([\s\S]*?)\n\}/.exec(app)?.[1];
  assert.ok(body);
  assert.match(body, /const sessionId = state\.sessionId/);
  assert.match(body, /sessionModelUpdateQueue\.enqueue\(sessionId, model\)/);
  assert.match(body, /!result\.latest \|\| state\.sessionId !== sessionId/);
});


test("stale session refreshes cannot overwrite current selection or panels", () => {
  assert.match(domain, /generation !== sessionListRefreshGeneration/);
  assert.match(domain, /selectionVersion === state\.selectionVersion/);
  const renderSession = /const renderSession = \(session, depth, groupWorkspace[^)]*\) => \{([\s\S]*?)\n  \};/.exec(domain)?.[1];
  assert.ok(renderSession);
  assert.doesNotMatch(renderSession, /state\.sessionId\s*=\s*session\.id/);
  const contextRefresh = /async function refreshSessionContext\(sessionId\) \{([\s\S]*?)\n\}/.exec(domain)?.[1];
  const diffRefresh = /async function refreshDiff\(sessionId\) \{([\s\S]*?)\n\}/.exec(domain)?.[1];
  assert.match(contextRefresh, /sessionId !== state\.sessionId/);
  assert.match(diffRefresh, /sessionDiffRefreshGeneration/);
});


test("creating a project keeps the model explicitly selected for the next session", () => {
  const projectFlow = /async function createProjectWorkspace\(\) \{([\s\S]*?)\n\}/.exec(app)?.[1];
  assert.ok(projectFlow);
  assert.match(projectFlow, /await newSession\(undefined, \{ mode: "agent" \}\)/);
  assert.doesNotMatch(projectFlow, /state\.homeModelPreference\s*=/);
});

test("workspace selection requires a desktop persistence result before updating the active workspace", () => {
  const persist = /createWorkspaceSelectionController\(\s*async \(path\) => \{([\s\S]*?)\n  \},/.exec(app)?.[1];
  assert.ok(persist);
  assert.match(persist, /requireWorkspacePersistence\(/);
  assert.match(persist, /未切换本地目录/);
});

test("workspace switches are serialized and new project activation is fenced", () => {
  const routing = readFileSync(join(here, "..", "core", "workspace-routing.js"), "utf8");
  const electronMain = readFileSync(join(here, "..", "..", "electron", "src", "main", "main.js"), "utf8");
  assert.match(app, /workspaceSelection\.select\(target, revision\)/);
  assert.match(app, /create_project_workspace", \{ name, activate: false \}/);
  assert.match(app, /if \(!workspaceSelection\.isCurrent\(revision\)\)/);
  assert.match(electronMain, /args && args\.activate === false/);
  assert.match(routing, /var task = tail\.catch/);
});

test("project folder failures preserve the completed stage in the user-facing message", () => {
  const projectFlow = /async function createProjectWorkspace\(\) \{([\s\S]*?)\n\}/.exec(app)?.[1];
  assert.ok(projectFlow);
  assert.match(projectFlow, /let phase = "create"/);
  assert.match(projectFlow, /phase = "activate"/);
  assert.match(projectFlow, /phase = "session"/);
  assert.match(projectFlow, /projectCreationFailureMessage\(phase, error\)/);
});

test("first-run empty state makes workspace selection explicit and restores the normal welcome after selection", () => {
  assert.match(index, /id="emptyStateWorkspaceBtn"[^>]*hidden/);
  assert.match(app, /emptyStateWorkspaceBtn.*openWorkspaceMenu\(\$\("emptyStateWorkspaceBtn"\)\)/);
  assert.match(app, /applyLocalPrefs\(\);\s*syncProjectChip\(\);\s*initGlobalStatusBar\(\)/);
  assert.match(app, /if \(workspaceInput\) workspaceInput\.value = workspaceConfigured \? workspacePath : \"\";/);
  const match = /function syncProjectChip\(\) \{[\s\S]*?\n\}/.exec(app);
  assert.ok(match, "workspace synchronization must own the first-run empty-state copy");
  const classes = new Set();
  const elements = {
    workspace: { value: "" },
    emptyState: { classList: { toggle: (name, on) => on ? classes.add(name) : classes.delete(name) } },
    emptyStateTitle: { textContent: "" },
    emptyStateDescription: { textContent: "" },
    emptyStateWorkspaceBtn: { hidden: true },
  };
  const context = {
    state: { sessionId: null },
    $: (id) => elements[id] || null,
    document: { querySelector: () => null, createElement: () => ({ setAttribute() {}, addEventListener() {} }) },
    currentSessionMode: () => "agent",
    workspaceLabel: path => path.split(/[\\/]/).at(-1),
    EMPTY_STATE_COPY: {
      agent: {
        title: "今天要一起完成什么？",
        description: "描述目标，OwO 会拆解任务、调用工具并交付可检查的结果。",
      },
      chat: {
        title: "今天想聊点什么？",
        description: "提问、解释、查资料。对话模式不会读写本机文件，也不会执行命令。",
      },
    },
  };
  elements.emptyStateTitle.replaceChildren = function (...parts) { this.textContent = parts.map(part => part.textContent || part).join(""); };
  const sync = runInNewContext(match[0] + "\nsyncProjectChip;", context);
  sync();
  assert.equal(elements.emptyStateTitle.textContent, "先选择一个项目工作区");
  assert.match(elements.emptyStateDescription.textContent, /选择一个项目文件夹/);
  assert.equal(elements.emptyStateWorkspaceBtn.hidden, false);
  assert.equal(elements.emptyStateWorkspaceBtn.textContent, "选择项目文件夹");
  assert.equal(classes.has("needs-workspace"), true);
  elements.workspace.value = "D:\\work\\project";
  sync();
  assert.equal(elements.emptyStateTitle.textContent, "在 project 中开始构建");
  assert.equal(elements.emptyStateWorkspaceBtn.hidden, true);
  assert.equal(classes.has("needs-workspace"), false);
  // 对话会话复用同一份同步逻辑，但有问答专属文案。
  context.currentSessionMode = () => "chat";
  sync();
  assert.equal(elements.emptyStateTitle.textContent, "今天想聊点什么？");
  assert.match(elements.emptyStateDescription.textContent, /对话模式不会读写本机文件/);
});


test("first send without a workspace opens the project picker before the model gate", () => {
  const body = /async function sendPrompt\([^)]*\) \{([\s\S]*?)\n\}/.exec(domain)?.[1];
  assert.ok(body);
  const workspaceGate = body.indexOf('if (!state.sessionId && !$("workspace").value.trim() && !chatMode)');
  const modelGate = body.indexOf("if (modelGateMissing())");
  assert.ok(workspaceGate >= 0);
  assert.ok(modelGate > workspaceGate);
  assert.match(body, /openWorkspaceMenu\(\$\("composerProjectBtn"\)\)/);
  assert.match(body, /if \(!prompt && !submittedAttachments\.length\) return;/);
  // 纯对话不需要工作区：同一道门在 chat 下直接放行。
  assert.match(body, /const chatMode = typeof currentSessionMode === "function" && currentSessionMode\(\) === "chat"/);
});
