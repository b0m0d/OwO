import test from "node:test";
import assert from "node:assert/strict";
import routing from "../core/model-routing.js";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const modelDisplaySource = readFileSync(new URL("../core/model-display.js", import.meta.url), "utf8");

function mountModelPickerInTest(context, entry) {
  context.ModelRouting = { ...routing, ...context.ModelRouting };
  for (const source of ["../core/model-display.js", "../core/markdown.js", "../views/model-picker.view.js"]) {
    runInNewContext(readFileSync(new URL(source, import.meta.url), "utf8"), context);
  }
  context.window.OwoModelPickerView.bind = () => {};
  let menuHtml = "";
  context.document = { createElement: () => ({ dataset: {}, setAttribute() {} }) };
  context.mountComposerMenu = menu => { menuHtml = menu.innerHTML; };
  context.selectEffort = () => {};
  runInNewContext(entry + "\nopenModelMenu();", context);
  return menuHtml;
}
test("runtime model wins over stale saved-model value", () => {
  assert.equal(routing.effectiveDefaultModel({model:"qwen3.8-max",runtime:{model:"glm-5.3-flash"}}),"glm-5.3-flash");
  assert.equal(routing.effectiveDefaultModel({model:"deepseek-chat"}),"deepseek-chat");
  assert.equal(routing.effectiveDefaultModel({}),"");
});
test("deleted and explicitly empty defaults never silently select another service", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const source = /function getDefaultModel\(catalog = composerModelCatalog\(\)\) \{[\s\S]*?\n\}/.exec(app);
  assert.ok(source);
  const entries = [{ id: "other-service" }, { id: "custom-to-delete" }];
  const context = {
    state: { settings: { model: "custom-to-delete", runtime: { model: "custom-to-delete" } } },
    ModelRouting: routing,
  };
  runInNewContext(source[0], context);
  const catalog = { entries, customModels: [] };
  assert.equal(context.getDefaultModel(catalog), "custom-to-delete");
  context.state.settings = { model: "custom-to-delete", runtime: { model: "custom-to-delete" } };
  assert.equal(context.getDefaultModel({ entries: [entries[0]], customModels: [] }), "");
  context.state.settings = { model: "", runtime: { model: "custom-to-delete" } };
  assert.equal(context.getDefaultModel(catalog), "");
  context.state.settings = { model: null, runtime: { model: "other-service" } };
  assert.equal(context.getDefaultModel(catalog), "other-service", "环境注入且未保存默认模型时保持原行为");
  context.state.settings = { runtime: { model: "other-service" } };
  assert.equal(context.getDefaultModel(catalog), "other-service");
});

test("an unselected default keeps the settings picker usable", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const source = /function syncProviderModels\(presetOverride\) \{[\s\S]*?\n\}/.exec(app);
  assert.ok(source);
  const option = (value, dataset = {}) => ({ value, dataset, hidden: false, disabled: false, textContent: value, remove() {} });
  const select = {
    value: "", disabled: true,
    options: [option("other-service"), option("__owo_add_model__", { addModel: "1" })],
    querySelector(selector) {
      const value = selector.match(/option\[value="(.*)"\]/)?.[1];
      if (value) return this.options.find(item => item.value === value) || null;
      if (selector === "option[data-model-placeholder]") return this.options.find(item => item.dataset.modelPlaceholder) || null;
      return null;
    },
    prepend(item) { this.options.unshift(item); },
    appendChild(item) { this.options.push(item); },
  };
  const context = {
    state: { settings: { model: "", runtime: { provider: "bigmodel" }, provider: {} } },
    window: { OwoProviderPresets: { presets: () => [{ id: "bigmodel", models: ["other-service"] }] } },
    ModelRouting: routing,
    CSS: { escape: value => value },
    document: { createElement: () => option("") },
    isReasoningModel: () => false,
    loadCustomModels: () => [],
    composerModelCatalog: () => ({ entries: [{ id: "other-service" }] }),
    providerGateMissing: () => false,
    getDefaultModel: () => "",
    refreshComposerModelChip: () => {},
    $: id => id === "settingsModel" ? select : null,
  };
  runInNewContext(source[0] + "\nsyncProviderModels();", context);
  assert.equal(select.disabled, false);
  assert.equal(select.value, "");
  assert.equal(select.options[0].textContent, "请选择默认模型");
  assert.equal(select.options.find(item => item.value === "other-service").hidden, false);
});

test("deleting a custom model clears its persisted selections without falling back", async () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const source = /function renderCustomModels\(\) \{[\s\S]*?\n\}/.exec(app);
  assert.ok(source);
  const removed = { id: "custom-to-delete", label: "deleted", apiFormat: "openai" };
  const buttons = {};
  const row = {
    innerHTML: "",
    querySelector(selector) {
      const action = selector.match(/data-act="(.*)"/)?.[1];
      return { addEventListener(_, handler) { buttons[action] = handler; } };
    },
  };
  const list = { innerHTML: "", appendChild() {} };
  let dialog = null;
  let remaining = [removed];
  let homeCleared = 0;
  let refreshed = 0;
  const settingsSelect = { value: removed.id, options: [], appendChild() {} };
  const context = {
    state: {
      settings: { model: removed.id },
      selectedModel: removed.id,
      homeModelPreference: removed.id,
    },
    window: {
      OwoCustomModels: { async remove(id) { assert.equal(id, removed.id); remaining = []; }, status: () => ({}) },
      OwoModelDisplay: { label: id => id },
    },
    document: { createElement: tag => tag === "option" ? { dataset: {} } : row },
    loadCustomModels: () => remaining,
    $: id => id === "customModelList" ? list : id === "settingsModel" ? settingsSelect : null,
    esc: String,
    ModelRouting: routing,
    getComposerModel: () => removed.id,
    confirmModal(value) { dialog = value; },
    async saveSettings(options) {
      assert.equal(options.clearDefaultModel, true);
      return { ok: true };
    },
    rememberHomeModel(value) { assert.equal(value, ""); homeCleared += 1; },
    renderCustomModels() {},
    refreshComposerModelChip() { refreshed += 1; },
    updateModelGate() {},
    showToast() {},
    friendlyError: String,
    openCustomModelDialog() {},
  };
  runInNewContext(source[0] + "\nrenderCustomModels();", context);
  assert.deepEqual(buttons.default ? Object.keys(buttons).sort() : [], ["default", "edit", "remove"]);
  await buttons.remove();
  assert.equal(dialog.title, "删除自定义模型");
  assert.match(dialog.message, /本机连接和已保存的密钥/);
  await dialog.onConfirm();
  assert.equal(context.state.settings.model, "");
  assert.equal(context.state.selectedModel, "");
  assert.equal(homeCleared, 1);
  assert.equal(refreshed, 1);
});
test("empty session model clears the override", () => {
  assert.deepEqual(routing.buildSessionModelRequest("  "),{model:null});
  assert.deepEqual(routing.buildSessionModelRequest("glm-5.3-flash"),{model:"glm-5.3-flash"});
});
test("new sessions inherit no previous override", () => {
  assert.deepEqual(routing.buildCreateSessionRequest("D:\\work\\app",null),{workspace:"D:\\work\\app"});
  assert.deepEqual(routing.buildCreateSessionRequest("D:\\work\\app","glm-5.3-flash"),{workspace:"D:\\work\\app",model:"glm-5.3-flash"});
});


test("provider aliases resolve environment-only Qwen runtime to the DashScope model catalog", () => {
  const dashscope = { id: "dashscope", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", models: ["qwen3.8-max"] };
  assert.equal(routing.normalizeProviderId("qwen"), "dashscope");
  assert.equal(routing.normalizeProviderId(" QWEN "), "dashscope");
  assert.equal(routing.findProviderPreset("qwen", [dashscope], ""), dashscope);
  assert.equal(routing.findProviderPreset("openai-compatible", [dashscope], dashscope.baseUrl), dashscope);
  assert.equal(routing.findProviderPreset("unknown", [dashscope], ""), null);
});

test("DashScope catalog includes currently documented Qwen 3.8 models", () => {
  const source = readFileSync(new URL("../config/provider-presets.js", import.meta.url), "utf8");
  assert.match(source, /"qwen3\.8-max"/);
  assert.match(source, /"qwen3\.8-flash"/);
});

test("known provider model lists hide incompatible choices but preserve an invalid current model with warning state", () => {
  assert.deepEqual(routing.providerModelOptionState("glm-5.3-flash", ["glm-5.3-flash"], "glm-5.3-flash"), {
    hidden: false, disabled: false,
  });
  assert.deepEqual(routing.providerModelOptionState("qwen3.8-max", ["glm-5.3-flash"], "glm-5.3-flash"), {
    hidden: true, disabled: false,
  });
  assert.deepEqual(routing.providerModelOptionState("qwen3.8-max", ["glm-5.3-flash"], "qwen3.8-max"), {
    hidden: false, disabled: true,
  });
  assert.deepEqual(routing.providerModelOptionState("custom-id", ["glm-5.3-flash"], "custom-id", true), {
    hidden: false, disabled: false,
  });
  assert.deepEqual(routing.providerModelOptionState("ollama-local", [], "ollama-local"), {
    hidden: false, disabled: false,
  });
});


test("settings model list adds supported options and marks only the incompatible current choice", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const match = /function syncProviderModels\(presetOverride\) \{[\s\S]*?\n\}/.exec(app);
  assert.ok(match, "syncProviderModels must remain testable as a bounded function");
  const option = (value) => ({ value, dataset: {}, hidden: false, disabled: false, textContent: value });
  const select = {
    value: "qwen3.8-max",
    options: [option("qwen3.8-max"), option("qwen3.7-max"), option("glm-5.2")],
    querySelector(selector) {
      const value = selector.match(/option\[value="(.*)"\]/)?.[1];
      return this.options.find((item) => item.value === value) || null;
    },
    appendChild(item) { this.options.push(item); },
  };
  const hint = { hidden: true, textContent: "" };
  const context = {
    state: { settings: { runtime: { provider: "bigmodel" }, provider: { base_url: "https://open.bigmodel.cn/api/paas/v4" } } },
    window: { OwoProviderPresets: { presets: () => [{ id: "bigmodel", baseUrl: "https://open.bigmodel.cn/api/paas/v4", models: ["glm-5.3-flash", "glm-z1-flash"] }] } },
    ModelRouting: routing,
    CSS: { escape: (value) => value },
    document: { createElement: () => option("") },
    isReasoningModel: () => false,
    getDefaultModel: () => select.value,
    providerGateMissing: () => false,
    loadCustomModels: () => [],
    refreshComposerModelChip: () => {},
    $: (id) => id === "settingsModel" ? select : id === "modelCompatibilityHint" ? hint : null,
  };
  runInNewContext(modelDisplaySource, context);
  const sync = runInNewContext(match[0] + "\nsyncProviderModels;", context);
  sync();
  const byId = (id) => select.options.find((item) => item.value === id);
  assert.equal(byId("glm-5.3-flash").textContent, "GLM-5.3-Flash");
  assert.equal(byId("glm-5.3-flash").hidden, false);
  assert.equal(byId("qwen3.7-max").hidden, true);
  assert.equal(byId("qwen3.8-max").hidden, false);
  assert.equal(byId("qwen3.8-max").disabled, true);
  assert.equal(hint.hidden, false);
  select.value = "glm-5.3-flash";
  sync();
  assert.equal(byId("qwen3.8-max").hidden, true);
  assert.equal(byId("glm-5.3-flash").disabled, false);
  assert.equal(hint.hidden, true);
});

test("Qwen runtime alias filters composer/settings choices even when endpoint came from environment", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const match = /function syncProviderModels\(presetOverride\) \{[\s\S]*?\n\}/.exec(app);
  assert.ok(match);
  const composerCatalog = /function composerModelCatalog\(\) \{[\s\S]*?\n\}/.exec(app);
  assert.ok(composerCatalog);
  assert.match(composerCatalog[0], /ModelRouting\.findProviderPreset/, "会话模型菜单与设置页必须共用服务商别名解析（含自定义连接端点）");
  const option = (value) => ({ value, dataset: {}, hidden: false, disabled: false, textContent: value });
  const select = {
    value: "qwen3.8-max",
    options: [option("qwen3.8-max"), option("deepseek-v4-pro-0813"), option("glm-5.2")],
    querySelector(selector) {
      const value = selector.match(/option\[value="(.*)"\]/)?.[1];
      return this.options.find((item) => item.value === value) || null;
    },
    appendChild(item) { this.options.push(item); },
  };
  const context = {
    state: { settings: { runtime: { provider: "qwen" }, provider: {} } },
    window: { OwoProviderPresets: { presets: () => [{ id: "dashscope", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", models: ["qwen3.8-max", "qwen3.8-flash"] }] } },
    ModelRouting: routing,
    CSS: { escape: (value) => value },
    document: { createElement: () => option("") },
    isReasoningModel: () => false,
    getDefaultModel: () => select.value,
    providerGateMissing: () => false,
    loadCustomModels: () => [],
    refreshComposerModelChip: () => {},
    $: (id) => id === "settingsModel" ? select : null,
  };
  runInNewContext(modelDisplaySource, context);
  runInNewContext(match[0] + "\nsyncProviderModels();", context);
  const byId = (id) => select.options.find((item) => item.value === id);
  assert.equal(byId("qwen3.8-max").hidden, false);
  assert.equal(byId("qwen3.8-max").disabled, false);
  assert.equal(byId("qwen3.8-flash").textContent, "Qwen3.8-Flash");
  assert.equal(byId("qwen3.8-flash").hidden, false);
  assert.equal(byId("deepseek-v4-pro-0813").hidden, true);
  assert.equal(byId("glm-5.2").hidden, true);
});

test("same-session model updates are serialized and only latest selection reports current", async () => {
  let releaseFirst;
  const requests = [];
  const queue = routing.createSessionModelUpdateQueue((sessionId, request) => {
    requests.push({ sessionId, request });
    if (request.model === "model-a") {
      return new Promise((resolve) => { releaseFirst = resolve; });
    }
    return Promise.resolve();
  });

  const first = queue.enqueue("session-1", "model-a");
  await Promise.resolve();
  const second = queue.enqueue("session-1", "model-b");
  await Promise.resolve();
  assert.equal(requests.length, 1, "第二次变更等待第一次结束");
  releaseFirst();
  const [oldChoice, latestChoice] = await Promise.all([first, second]);

  assert.deepEqual(requests, [
    { sessionId: "session-1", request: { model: "model-a" } },
    { sessionId: "session-1", request: { model: "model-b" } },
  ]);
  assert.equal(oldChoice.latest, false);
  assert.equal(latestChoice.latest, true);
});

test("failed older model choice does not block newer choice or surface as current", async () => {
  const requests = [];
  const queue = routing.createSessionModelUpdateQueue((sessionId, request) => {
    requests.push(request.model);
    if (request.model === "bad") return Promise.reject(new Error("model rejected"));
    return Promise.resolve();
  });
  const oldChoice = queue.enqueue("session-2", "bad");
  const latestChoice = queue.enqueue("session-2", "good");
  const [oldResult, latestResult] = await Promise.all([oldChoice, latestChoice]);
  assert.deepEqual(requests, ["bad", "good"]);
  assert.equal(oldResult.latest, false);
  assert.match(oldResult.error.message, /model rejected/);
  assert.equal(latestResult.latest, true);
  assert.equal(latestResult.error, null);
});

test("provider compatibility distinguishes unsupported choices from custom endpoints and models", () => {
  assert.deepEqual(routing.providerModelCompatibility("qwen3.8-max", ["glm-5.3-flash"]), { known: true, compatible: false });
  assert.deepEqual(routing.providerModelCompatibility("glm-5.3-flash", ["glm-5.3-flash"]), { known: true, compatible: true });
  assert.deepEqual(routing.providerModelCompatibility("local-model", ["glm-5.3-flash"], true), { known: false, compatible: true });
  assert.deepEqual(routing.providerModelCompatibility("local-model", []), { known: false, compatible: true });
});

test("composer menu flags the unsupported current model and keeps details collapsed", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const match = /function openModelMenu\(\) \{[\s\S]*?\n\}/.exec(app);
  const catalogSource = /function composerModelCatalog\(\) \{[\s\S]*?\n\}/.exec(app)?.[0];
  assert.ok(match && catalogSource);
  const context = {
    state: { sessionId: "s1", selectedModel: "qwen3.8-max", settings: { runtime: { provider: "bigmodel" }, provider: {} } },
    window: { OwoProviderPresets: { presets: () => [{ id: "bigmodel", label: "BigModel", models: ["glm-5.3-flash"] }] } },
    ModelRouting: routing,
    EFFORT_MODES: [
      { id: "", label: "默认", desc: "跟随模型自身默认" },
      { id: "high", label: "高", desc: "尽量深入思考" },
    ],
    getEffort: () => "",
    loadCustomModels: () => [{ id: "my-local-model", label: "本地模型", baseUrl: "http://127.0.0.1:9999/v1", disabled: false }],
    providerGateMissing: () => false,
    $: (id) => id === "modelChip" ? {} : null,
    getComposerModel: () => "qwen3.8-max",
    getDefaultModel: () => "glm-5.3-flash",
    esc: (value) => String(value),
    escapeAttribute: (value) => String(value),
    closeComposerMenu() {},
    selectModel() {},
    setSettingsPageVisible() {},
    setSettingsTab() {},
    composerMenuEl: null,
  };
  const menuHtml = mountModelPickerInTest(context, catalogSource + "\n" + match[0]);
  // 当前模型不在可用目录里：给出可读提示，但不把它当成一个可选项再列一遍。
  assert.match(menuHtml, /当前模型不可用/);
  assert.match(menuHtml, /没有可用连接/);
  assert.match(menuHtml, /Qwen3\.8-Max/i);
  assert.doesNotMatch(menuHtml, /data-model="qwen3\.8-max"/);
  assert.match(menuHtml, /glm-5\.3-flash/);
  assert.match(menuHtml, /my-local-model/);
  assert.doesNotMatch(menuHtml, /智谱|自定义/);
  assert.match(menuHtml, /思考强度/);
  assert.match(menuHtml, /data-effort/);
  assert.match(menuHtml, /data-effort-segment/);
  const modes = /const EFFORT_MODES = \[[\s\S]*?\];/.exec(app);
  const ids = runInNewContext(modes[0] + "\nEFFORT_MODES.map(mode => mode.id).join(',');");
  assert.equal(ids, "low,medium,high");
  assert.doesNotMatch(menuHtml, /data-model-default|跟随默认|data-model-detail-provider/);
  assert.match(menuHtml, /model-picker-browser/);
  assert.match(menuHtml, /data-model-info aria-expanded="false"/);
  assert.match(menuHtml, /data-model-effort-panel[^>]* hidden>/);
  assert.match(menuHtml, /data-model-back/);
  assert.match(menuHtml, /data-model-use>/);
  assert.match(menuHtml, /data-model-choice data-model=/);
  assert.match(menuHtml, /data-model-reasoning-feature/);
  assert.match(menuHtml, /data-model-image-feature/);
  assert.match(menuHtml, /可用功能/);
  assert.doesNotMatch(menuHtml, /composer-model-arrow/);
  assert.doesNotMatch(menuHtml, /悬停或聚焦模型/);
  assert.doesNotMatch(menuHtml, /aria-haspopup/);
  // 不足 6 个模型时不渲染搜索框，列表直接露出。
  assert.doesNotMatch(menuHtml, /data-model-search-input/);
});

test("custom model connection routes provider compatibility through its own endpoint", () => {
  const presets = [
    { id: "openai", baseUrl: "https://api.openai.com/v1", models: ["gpt-4o-mini", "gpt-4o", "o3-mini"] },
    { id: "deepseek", baseUrl: "https://api.deepseek.com/v1", models: ["deepseek-flash", "deepseek-chat", "deepseek-reasoner"] },
  ];
  assert.equal(routing.findProviderPreset("", presets, "https://api.deepseek.com/")?.id, "deepseek");
  assert.equal(
    routing.findModelProviderPreset(
      "deepseek-flash",
      [{ id: "deepseek-flash", baseUrl: "https://api.deepseek.com/" }],
      "openai-compatible", presets, "https://api.openai.com/v1"
    )?.id,
    "deepseek"
  );
  // 运行时 provider 还停在别的服务商（bigmodel）时，自定义连接自己的端点仍然优先。
  assert.equal(
    routing.findModelProviderPreset(
      "deepseek-flash",
      [{ id: "deepseek-flash", baseUrl: "https://api.deepseek.com/" }],
      "bigmodel", presets, "https://open.bigmodel.cn/api/paas/v4"
    )?.id,
    "deepseek"
  );
  assert.equal(routing.findModelProviderPreset("other", [], "openai-compatible", presets, "https://api.openai.com/v1")?.id, "openai");
});

test("composer menu keeps the catalog clean when a custom connection drives the current model", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const match = /function openModelMenu\(\) \{[\s\S]*?\n\}/.exec(app);
  const catalogSource = /function composerModelCatalog\(\) \{[\s\S]*?\n\}/.exec(app)?.[0];
  assert.ok(match && catalogSource);
  const context = {
    state: { sessionId: null, pendingModelOverride: null, settings: { runtime: { provider: "openai-compatible" }, provider: { base_url: "https://api.openai.com/v1" } } },
    window: { OwoProviderPresets: { presets: () => [
      { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", models: ["gpt-4o-mini", "gpt-4o", "o3-mini"] },
      { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", models: ["deepseek-flash", "deepseek-chat", "deepseek-reasoner"] },
    ] } },
    ModelRouting: routing,
    EFFORT_MODES: [{ id: "", label: "默认", desc: "跟随模型自身默认" }],
    getEffort: () => "",
    loadCustomModels: () => [{ id: "deepseek-flash", label: "deepseek", baseUrl: "https://api.deepseek.com/", apiFormat: "openai",
      apiKeyEnv: "OWO_CUSTOM_MODEL_SECRET_0123456789abcdef0123456789abcdef" }],
    // 只配了 deepseek-flash 一条独立连接，服务商本身未就绪。
    providerGateMissing: () => true,
    $: (id) => id === "modelChip" ? {} : null,
    getComposerModel: () => "deepseek-flash",
    getDefaultModel: () => "deepseek-flash",
    esc: (value) => String(value),
    escapeAttribute: (value) => String(value),
    closeComposerMenu() {},
    selectModel() {},
    setSettingsPageVisible() {},
    setSettingsTab() {},
    composerMenuEl: null,
  };
  const menuHtml = mountModelPickerInTest(context, catalogSource + "\n" + match[0]);
  assert.doesNotMatch(menuHtml, /不匹配/);
  // 目录里没有连接过的模型（DeepSeek 预设的其它型号、OpenAI 的型号）都不该出现。
  assert.doesNotMatch(menuHtml, /gpt-4o/);
  assert.doesNotMatch(menuHtml, /deepseek-chat/);
  assert.match(menuHtml, /data-model="deepseek-flash"/);
  // 唯一可用模型就是默认模型时，不再重复一条「默认 · deepseek-flash」。
  assert.doesNotMatch(menuHtml, /data-model-default/);
});

test("model menu keeps a way back when the current model has no connection", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const match = /function openModelMenu\(\) \{[\s\S]*?\n\}/.exec(app);
  const catalogSource = /function composerModelCatalog\(\) \{[\s\S]*?\n\}/.exec(app)?.[0];
  assert.ok(match && catalogSource);
  const context = {
    state: {
      sessionId: "s1",
      selectedModel: "deepseek-chat",
      settings: {
        runtime: { provider: "openai-compatible", provider_ready: false },
        provider: { base_url: "https://api.openai.com/v1" },
      },
    },
    window: { OwoProviderPresets: { presets: () => [
      { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", models: ["gpt-4o-mini"] },
      { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", models: ["deepseek-flash", "deepseek-chat"] },
    ] } },
    ModelRouting: routing,
    EFFORT_MODES: [{ id: "", label: "默认", desc: "跟随模型自身默认" }],
    getEffort: () => "",
    loadCustomModels: () => [{ id: "deepseek-flash", label: "deepseek", baseUrl: "https://api.deepseek.com/", apiFormat: "openai",
      apiKeyEnv: "OWO_CUSTOM_MODEL_SECRET_0123456789abcdef0123456789abcdef" }],
    providerGateMissing: () => true,
    $: (id) => id === "modelChip" ? {} : null,
    getComposerModel: () => "deepseek-chat",
    getDefaultModel: () => "deepseek-flash",
    esc: (value) => String(value),
    escapeAttribute: (value) => String(value),
    closeComposerMenu() {},
    selectModel() {},
    setSettingsPageVisible() {},
    setSettingsTab() {},
    composerMenuEl: null,
  };
  const menuHtml = mountModelPickerInTest(context, catalogSource + "\n" + match[0]);
  // 当前模型没有连接时，菜单仍打开并给出切回可用模型的入口。
  assert.match(menuHtml, /当前模型不可用/);
  assert.match(menuHtml, /DeepSeek-Chat 没有可用连接/);
  assert.doesNotMatch(menuHtml, /data-model="deepseek-chat"/);
  assert.match(menuHtml, /data-model="deepseek-flash"/);
});

test("custom selection carries its own connection instead of only the model id", () => {
  const models = [{ id: "custom-x", baseUrl: "http://127.0.0.1:9876/complete",
    apiFormat: "openai", useFullUrl: true, temperature: 0, timeoutSecs: 9 }];
  assert.deepEqual(routing.buildCustomModelConnection("custom-x", models, { "custom-x": "fixture-key" }), {
    model: "custom-x", base_url: "http://127.0.0.1:9876/complete", api_format: "openai",
    use_full_url: true, api_key: "fixture-key", temperature: 0, timeout_secs: 9,
  });
  assert.equal(routing.buildCustomModelConnection("ordinary", models, {}), null);
  assert.throws(() => routing.buildCustomModelConnection("custom-x", [{...models[0], unlockFailed: true}], {}), /重新填写 API Key/);
  assert.equal(routing.buildCustomModelConnection("alt", [{id:"alt",baseUrl:"http://localhost:7777/v1",apiFormat:"anthropic"}], {}).api_format, "anthropic");
  assert.equal(models[0].api_key, undefined);
});
test("invalid custom configuration fails before submitting a turn", () => {
  for (const patch of [{baseUrl:""}, {baseUrl:"file:///tmp"}, {baseUrl:"https://user:secret@example.com"},
    {baseUrl:"https://example.com/?api_key=secret"}, {temperature:NaN}, {timeoutSecs:0}, {apiFormat:"unknown"}]) {
    assert.throws(() => routing.buildCustomModelConnection("x", [{id:"x",baseUrl:"https://example.com/v1", ...patch}], {}));
  }
});

test("image declaration is bound to endpoint, model, protocol and URL mode", () => {
  const binding={model:"vision",base_url:"https://EXAMPLE.com:443/v1/",api_format:"openai",image_input:true};
  assert.equal(routing.imageInputDeclaration({...binding,base_url:"https://example.com/v1"},[binding]),"supported");
  for(const change of [{model:"other"},{base_url:"https://example.com/V1"},{api_format:"anthropic"},{use_full_url:true}]) {
    assert.equal(routing.imageInputDeclaration({...binding,...change},[binding]),"unknown");
  }
  assert.equal(routing.imageInputDeclaration(binding,[{...binding,image_input:false}]),"unsupported");
  assert.equal(routing.imageInputDeclaration(binding,[]),"unknown");
  assert.equal(routing.imageInputLabel("unknown"), "默认允许图片");
  assert.equal(routing.imageInputLabel("unsupported"), "不支持图片");
});
test("custom connections carry exact declarations and reject stale declarations", () => {
  const model={id:"vision",baseUrl:"https://example.com/v1",apiFormat:"anthropic",inputCapabilities:{model:"vision",base_url:"https://example.com/v1",api_format:"anthropic",image_input:true}};
  assert.deepEqual(routing.buildCustomModelConnection("vision",[model],{}).input_capabilities,model.inputCapabilities);
  assert.throws(()=>routing.buildCustomModelConnection("changed",[{...model,id:"changed"}],{}),/声明.*不匹配/);
  assert.equal(routing.buildCustomModelConnection("unknown",[{id:"unknown",baseUrl:model.baseUrl}],{}).input_capabilities,undefined);
});


test("deleted home model stays unselected instead of switching to the first connection", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const functions = ["getDefaultModel", "getHomeModel", "getComposerModel", "modelGateMissing", "composerModelCatalog"]
    .map(name => new RegExp("function " + name + "\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}").exec(app)[0]).join("\n");
  const state = { homeModelPreference: "removed", settings: { model: "removed", runtime: { model: "removed" } } };
  const records = [
    { id: "removed", disabled: true, baseUrl: "http://127.0.0.1:9999/v1" },
    { id: "unreachable-credential", unlockFailed: true, baseUrl: "https://example.invalid/v1" },
    { id: "keyless-cloud", baseUrl: "https://example.invalid/v1" },
    { id: "local-first", baseUrl: "http://127.0.0.1:9999/v1" },
    { id: "local-second", baseUrl: "http://127.0.0.1:9999/v1" },
  ];
  const context = { state, window: {}, ModelRouting: routing, loadCustomModels: () => records, providerGateMissing: () => true };
  const get = runInNewContext(functions + "\n(() => [getComposerModel(), getHomeModel(), modelGateMissing()]);", context);
  assert.deepEqual([...get()], ["", "", true]);
  state.settings = { model: "local-second" };
  state.homeModelPreference = "";
  assert.equal(context.getHomeModel(), "", "explicit clear does not fall back to a different provider");
  state.homeModelPreference = null;
  assert.equal(context.getHomeModel(), "local-second", "a never-selected home can follow the default");
  state.homeModelPreference = "local-second";
  assert.deepEqual([...get()], ["local-second", "local-second", false]);
  state.sessionId = "existing";
  state.selectedModel = "removed";
  assert.deepEqual([...get()], ["removed", "local-second", true]);
});

test("configured provider model is selectable even when the provider has no preset", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const catalog = /function composerModelCatalog\(\) \{[\s\S]*?\n\}/.exec(app)[0];
  const entries = runInNewContext(catalog + "\ncomposerModelCatalog().entries;", {
    state: { settings: { runtime: { model: "gateway-model", provider: "openai-compatible" } } },
    window: {},
    ModelRouting: routing,
    loadCustomModels: () => [],
    providerGateMissing: () => false,
  });
  assert.deepEqual(entries.map(entry => entry.id).join(","), "gateway-model");
});

test("model display formats raw IDs without changing their routing or capability declarations", () => {
  const context = { window: {} };
  runInNewContext(readFileSync(new URL("../core/model-display.js", import.meta.url), "utf8"), context);
  const { describe, label } = context.window.OwoModelDisplay;
  for (const [raw, name, tags] of [
    ["deepseek-v4.1-flash-economy", "DeepSeek-V4.1-Flash-Economy", []],
    ["kimi-k3.1-pro", "Kimi-K3.1-Pro", []],
    ["deepseek-v4.1-flash", "DeepSeek-V4.1-Flash", []],
    ["vendor/deepseek-v4-pro", "DeepSeek-V4-Pro", []],
    ["kimi-k3.1-pro-highspeed", "Kimi-K3.1-Pro-Highspeed", []],
    ["kimi-k3", "Kimi-K3", []],
    ["vendor/custom_model-vision-preview", "Custom-Model", ["视觉", "预览"]],
    ["deepseek-chat", "DeepSeek-Chat", []],
    ["preview", "preview", ["预览"]],
  ]) {
    const result = describe(raw);
    assert.equal(result.name, name);
    assert.deepEqual([...result.tags], tags);
  }
  assert.equal(label("kimi-k3.1-pro", "Kimik3.1pro"), "Kimi-K3.1-Pro");
  assert.equal(label("ep-local-deployment", "内网模型"), "内网模型");
});

test("model pricing computes peak/off-peak rates, honors server overrides, and renders right-aligned Trae-style picker rows", () => {
  const context = { window: {} };
  runInNewContext(readFileSync(new URL("../core/markdown.js", import.meta.url), "utf8"), context);
  runInNewContext(readFileSync(new URL("../core/model-display.js", import.meta.url), "utf8"), context);
  runInNewContext(readFileSync(new URL("../views/model-picker.view.js", import.meta.url), "utf8"), context);
  const { pricing, setServerPricing } = context.window.OwoModelDisplay;

  // 2026-12-02 10:30 Beijing (02:30Z) -> Wednesday morning peak
  const peakAt = Date.parse("2026-12-02T02:30:00.000Z");
  assert.equal(pricing("deepseek-v4.1-flash-economy", peakAt).multiplierText, "0.20x");
  assert.equal(pricing("deepseek-v4.1-flash", peakAt).multiplierText, "0.30x");
  assert.equal(pricing("deepseek-v4.1-flash", peakAt).offPeakDiscount, false);
  assert.equal(pricing("kimi-k3.1-pro", peakAt).multiplierText, "1.00x");

  // 2026-12-02 22:00 Beijing (14:00Z) -> off-peak discount; custom model returns null
  const offPeakAt = Date.parse("2026-12-02T14:00:00.000Z");
  const flashOffPeak = pricing("deepseek-v4.1-flash", offPeakAt);
  assert.equal(flashOffPeak.multiplierText, "0.15x");
  assert.equal(flashOffPeak.offPeakDiscount, true);
  assert.equal(flashOffPeak.badgeText, "闲时折扣");
  assert.equal(pricing("custom-byok-model", offPeakAt), null);

  // Server pricing overrides local holiday/time calculation while before next_change_at
  setServerPricing({
    period: "off_peak",
    next_change_at: "2026-12-02T04:00:00.000Z",
    model_multipliers: { "deepseek-v4.1-flash-economy": 0.1, "deepseek-v4.1-flash": 0.15 },
  });
  assert.equal(pricing("deepseek-v4.1-flash", peakAt).multiplierText, "0.15x");
  assert.equal(pricing("deepseek-v4.1-flash", peakAt).offPeakDiscount, true);

  const html = context.window.OwoModelPickerView.render({
    models: [
      { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash", tags: [{ text: "闲时折扣", tone: "discount" }], pricing: flashOffPeak },
      { id: "kimi-k3.1-pro", name: "Kimi-K3.1-Pro", tags: [], pricing: pricing("kimi-k3.1-pro", offPeakAt) },
      { id: "local-custom", name: "Local-Model", tags: [], pricing: null },
    ],
    appliedId: "deepseek-v4.1-flash",
    scope: "默认模型",
    unavailableName: "",
    effortModes: [],
  });
  assert.match(html, /class="model-picker-tag is-discount">闲时折扣</);
  assert.match(html, /class="model-picker-price"[^>]*>0\.15x</);
  assert.match(html, /class="model-picker-price"[^>]*>1\.00x</);
  assert.equal((html.match(/class="model-picker-check-slot"/g) || []).length, 3);
});

test("the actual main picker displays rates for the canonical custom trio without rating arbitrary aliases", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const picker = /function openModelMenu\(\) \{[\s\S]*?\n\}/.exec(app)[0];
  const ids = ["deepseek-v4.1-flash-economy", "kimi-k3.1-pro", "deepseek-v4.1-flash", "vendor/deepseek-v4.1-flash", "my-custom-id"];
  const customModels = ids.map(id => ({ id, baseUrl: "https://personal.example/v1" }));
  const context = {
    state: { sessionId: null },
    window: {},
    composerModelCatalog: () => ({
      customModels, presets: [],
      entries: ids.map(id => ({ id, label: id, custom: true, connection: { base_url: "https://personal.example/v1" } })),
    }),
    getComposerModel: () => ids[1], getEffort: () => "", EFFORT_MODES: [],
    ModelRouting: { findProviderPreset: () => null },
    selectModel() {}, selectEffort() {}, closeComposerMenu() {},
    $: () => ({}),
  };
  const html = mountModelPickerInTest(context, picker);
  assert.equal((html.match(/class="model-picker-price"/g) || []).length, 3);
  assert.match(html, />\s*(0\.10|0\.20)x<\/span>/);
  assert.match(html, />\s*1\.00x<\/span>/);
  assert.match(html, />\s*(0\.15|0\.30)x<\/span>/);
  assert.match(html, /不是 OwO 扣费/);
  assert.doesNotMatch(html, /\u53c2\u8003/);
  for (const id of ids) assert.ok(html.includes('data-model="' + id + '"'));
  const { pickerPricing } = context.window.OwoModelDisplay;
  const at = Date.parse("2026-12-03T02:00:00Z");
  assert.equal(pickerPricing(ids[0], { baseUrl: "https://owo.dafeiyu.homes/v1/" }, at).referenceOnly, false);
  assert.equal(pickerPricing(ids[0], { custom: true, baseUrl: "https://owo.dafeiyu.homes/v1" }, at).referenceOnly, true);
  assert.equal(pickerPricing(ids[0], { baseUrl: "https://owo.dafeiyu.homes.invalid/v1" }, at).referenceOnly, true);
  assert.equal(pickerPricing(ids[3], { baseUrl: "https://owo.dafeiyu.homes/v1" }, at), null);
});

test("chat replaces only the legacy OwO relay entries and preserves existing preferences", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const functions = ["getDefaultModel", "getHomeModel", "getComposerModel", "composerModelCatalog"]
    .map(name => new RegExp("function " + name + "\\([^\\n]*?\\n[\\s\\S]*?\\n\\}").exec(app)[0]).join("\n");
  const flash = "deepseek-v4.1-flash", economy = "deepseek-v4.1-flash-economy", kimi = "kimi-k3.1-pro";
  const records = [
    {id: flash, baseUrl: "https://owo.dafeiyu.homes/v1", apiKeyEnv: "OWO_CUSTOM_MODEL_SECRET_" + "a".repeat(32)},
    {id: economy, baseUrl: "https://owo.dafeiyu.homes/v1/chat/completions", useFullUrl: true},
    {id: kimi, baseUrl: "http://127.0.0.1:4000/v1"},
  ];
  let mode = "chat";
  const state = {settings: {provider: {base_url: "https://owo.dafeiyu.homes/v1"}}, homeModelPreference: flash};
  const context = {
    state, ModelRouting: routing, providerGateMissing: () => false, loadCustomModels: () => records,
    currentSessionMode: () => mode, window: {owo: {account: {hostedChatGrant() {}}}},
  };
  const inspect = runInNewContext(functions + "\n(() => [composerModelCatalog().entries, getComposerModel()]);", context);
  let [entries, selected] = inspect();
  assert.deepEqual(Array.from(entries, it => [it.id, it.hosted || "BYOK"]), [
    [kimi, "BYOK"], ["owo-hosted:" + economy, economy], ["owo-hosted:" + flash, flash], ["owo-hosted:" + kimi, kimi],
  ]);
  assert.equal(selected, "owo-hosted:" + flash);
  assert.equal(routing.buildCustomModelConnection(selected, records), null);
  state.sessionId = "existing-session";
  state.selectedModel = economy;
  assert.equal(inspect()[1], "owo-hosted:" + economy);
  state.selectedModel = kimi;
  assert.equal(inspect()[1], kimi);
  mode = "agent";
  [entries] = inspect();
  assert.ok(entries.some(it => it.id === flash && it.custom && !it.hosted));
  mode = "chat";
  records.shift();
  state.selectedModel = "owo-hosted:" + flash;
  assert.equal(inspect()[1], flash);
});

test("hosted picker shows OwO metering without direct-provider copy even when no old endpoint is configured", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const picker = /function openModelMenu\(\) \{[\s\S]*?\n\}/.exec(app)[0];
  const id = "deepseek-v4.1-flash";
  const context = {
    state: {sessionId: null}, window: {},
    composerModelCatalog: () => ({customModels: [], presets: [],
      entries: [{id: "owo-hosted:" + id, label: id, hosted: id}]}),
    getComposerModel: () => "owo-hosted:" + id, getEffort: () => "", EFFORT_MODES: [],
    ModelRouting: {findProviderPreset: () => null},
    selectModel() {}, selectEffort() {}, closeComposerMenu() {}, $: () => ({}),
  };
  const html = mountModelPickerInTest(context, picker);
  assert.match(html, /OwO 积分/);
  assert.match(html, /按本次对话实际用量扣除套餐积分/);
  assert.doesNotMatch(html, /个人连接|不是 OwO 扣费/);
});

test("Work picker exposes hosted models with separate IDs and preserves identical BYOK aliases", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const functions = ["getDefaultModel", "getHomeModel", "getComposerModel", "composerModelCatalog"]
    .map(name => new RegExp("function " + name + "\\([^\\n]*?\\n[\\s\\S]*?\\n\\}").exec(app)[0]).join("\n");
  const flash = "deepseek-v4.1-flash";
  const economy = "deepseek-v4.1-flash-economy";
  const kimi = "kimi-k3.1-pro";
  const models = [{id: flash, baseUrl: "https://byok.example/v1", apiKeyEnv: "OWO_CUSTOM_MODEL_SECRET_" + "b".repeat(32)},
    {id: economy, baseUrl: "https://owo.dafeiyu.homes/v1"}];
  const context = {state: {settings: {}}, ModelRouting: routing, loadCustomModels: () => models,
    currentSessionMode: () => "agent", providerGateMissing: () => true,
    window: {owo: {account: {hostedWorkGrant() {}}}}};
  const inspect = runInNewContext(functions + "\n(() => [composerModelCatalog(), getComposerModel()]);", context);
  const [result] = inspect();
  assert.deepEqual(Array.from(result.entries, item => [item.id, item.hosted || "BYOK"]), [
    [flash, "BYOK"], ["owo-hosted:" + economy, economy], ["owo-hosted:" + flash, flash], ["owo-hosted:" + kimi, kimi],
  ]);
  assert.equal(result.legacyChatAliases.get(economy), "owo-hosted:" + economy);
  assert.equal(routing.buildCustomModelConnection("owo-hosted:" + flash, models), null);
  assert.equal(routing.buildCustomModelConnection(flash, models).base_url, "https://byok.example/v1");
  // Explicit denial removes hosted choices without switching an existing
  // hosted preference to a personal and potentially billable connection.
  context.state.homeModelPreference = "owo-hosted:" + flash;
  context.state.hostedWorkAvailable = false;
  const [disabled, selected] = inspect();
  assert.deepEqual(Array.from(disabled.entries, item => item.id), [flash]);
  assert.equal(selected, "owo-hosted:" + flash);
  context.state.homeModelPreference = economy; // migrated obsolete OwO relay
  assert.equal(inspect()[1], "owo-hosted:" + economy);
  context.state.homeModelPreference = flash; // actual personal connection
  assert.equal(inspect()[1], flash);
  context.state.hostedWorkAvailable = null; // offline is not explicit denial
  assert.equal(inspect()[0].entries.filter(item => item.hosted).length, 3);
});
