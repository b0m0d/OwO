(function (root) {
  "use strict";

  let requestedTask = null;
  const setupKey = "owo.owobot.configured";
  let configured = false;
  try { configured = root.sessionStorage?.getItem(setupKey) === "1"; } catch (_) {}

  // 外壳的浅色/深色偏好映射到 OwOBot 的皮肤：daylight / midnight。
  // 两者同源，直接改 iframe 文档的 data-skin 即时生效，同时写回 localStorage
  // 让下次加载保持一致。
  const SKIN_BY_THEME = { dark: "midnight", light: "daylight" };
  let activeFrame = null;

  function shellSkin() {
    const dark = typeof document !== "undefined" && document.body?.classList?.contains("dark-theme");
    return dark ? SKIN_BY_THEME.dark : SKIN_BY_THEME.light;
  }

  function paintSkin(frame) {
    if (!frame) return;
    try {
      localStorage.setItem("omb-skin", shellSkin());
    } catch (_) {
      // 存储被禁用时只影响记忆，不影响本次显示。
    }
    try {
      const doc = frame.contentDocument;
      if (doc?.documentElement) doc.documentElement.dataset.skin = shellSkin();
    } catch (_) {
      // 跨源时无法直接改文档，下次加载会从 localStorage 读到同样的皮肤。
    }
  }

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("owo:theme-change", () => {
      if (activeFrame?.isConnected) paintSkin(activeFrame);
    });
  }

  function modelConnectionRefused(error) {
    const message = String(error?.message || "");
    return /模型连接不可用|模型与连接不匹配|模型名称无效|模型连接需使用桌面端凭据引用|请先配置可用模型/.test(message);
  }

  async function openOwobot(helpers, workspace, selectedModel) {
    const { home, entries } = helpers.owobotModels();
    const entry = entries.find(item => item.id === (selectedModel || home));
    if (!entry) throw new Error("请先配置可用模型。");
    const opened = await helpers.post("/owobot/open", {
      workspace: workspace || undefined,
      model: entry.id,
      connection: entry.connection || null,
      model_catalog: entries.map(item => ({ model: item.id, connection: item.connection || null })),
    });
    if (opened?.url !== "/owobot/" || typeof opened.groupId !== "string" || !opened.groupId) {
      throw new Error("无法打开 OwOBot 会话。");
    }
    const available = new Set(opened.models || []);
    const models = entries.filter(item => available.has(item.id))
      .map(({ id, label }) => ({ id, label }));
    return { ...opened, selection: entry.id, models };
  }

  async function postToProject(group, path, body) {
    const url = new URL("/owobot/api" + path, location.origin);
    url.searchParams.set("owoProject", group);
    const response = await window.OwoApi.stream(url.pathname + url.search, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "无法完成 OwOBot 操作。");
    return result;
  }

  async function createTask(helpers, workspace, objective, requestId) {
    if (!workspace?.trim()) throw new Error("请指定协作任务的目标目录。");
    const opened = await openOwobot(helpers, workspace);
    const group = opened.groupId;
    const path = "/groups/" + encodeURIComponent(group);
    const { task } = await postToProject(group, path + "/tasks", { title: objective, requestId });
    if (task?.threadId !== requestId) throw new Error("无法核对 OwOBot 任务编号。");
    await postToProject(group, path + "/messages", { text: objective, threadId: requestId, sendId: requestId });
    return { thread: requestId, workspace };
  }

  function showModelPicker(host, helpers, task, error, failedModel) {
    const { home, entries } = helpers.owobotModels();
    const pane = document.createElement("div");
    pane.className = "owobot-settings-page";
    const form = document.createElement("form");
    form.className = "owobot-launch";
    const title = document.createElement("h1");
    title.textContent = "OwOBot 模型设置";
    const icon = document.createElement("div");
    icon.className = "owobot-launch-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="4"/><path d="M12 8V4m-2 9v2m4-2v2M2 12v3m20-3v3"/><circle cx="12" cy="3.5" r=".5"/></svg>';
    const header = document.createElement("header");
    header.className = "owobot-launch-heading";
    header.append(icon, title);
    const layout = document.createElement("div");
    layout.className = "owobot-settings-layout";
    const intro = document.createElement("div");
    intro.className = "owobot-settings-intro";
    const sectionTitle = document.createElement("h2");
    sectionTitle.textContent = "默认模型";
    intro.append(sectionTitle);
    const description = document.createElement("p");
    description.textContent = entries.length ? "选择 OwOBot 和新会话使用的默认模型。" : "先在设置里添加一个模型连接。";
    intro.append(description);
    if (error) {
      const message = document.createElement("p");
      message.className = "owobot-launch-error";
      message.setAttribute("role", "alert");
      message.textContent = error.message;
      form.append(message);
    }
    const actions = document.createElement("div");
    actions.className = "owobot-launch-actions";
    const settings = document.createElement("button");
    settings.type = "button";
    settings.className = entries.length ? "secondary" : "primary";
    settings.textContent = entries.length ? "管理模型" : "配置模型";
    settings.addEventListener("click", helpers.openModelSettings);
    if (entries.length) intro.append(settings);
    else actions.append(settings);
    if (entries.length) {
      const choices = document.createElement("fieldset");
      choices.className = "owobot-launch-models";
      const legend = document.createElement("legend");
      legend.textContent = "可用模型";
      choices.append(legend);
      const initial = [home !== failedModel ? home : "", ...entries.filter(item => item.id !== failedModel).map(item => item.id), home]
        .find(id => entries.some(item => item.id === id));
      let selectedModel = initial;
      for (const { id, label: name } of entries) {
        const label = document.createElement("label");
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "owobot-model";
        radio.value = id;
        radio.checked = id === initial;
        radio.addEventListener("change", () => { if (radio.checked) selectedModel = id; });
        const row = document.createElement("span");
        row.className = "owobot-launch-model";
        const mark = document.createElement("span");
        mark.className = "owobot-launch-model-glyph";
        mark.setAttribute("aria-hidden", "true");
        mark.textContent = Array.from(name)[0] || "·";
        const model = document.createElement("span");
        model.className = "owobot-launch-model-name";
        model.textContent = name;
        const indicator = document.createElement("span");
        indicator.className = "owobot-launch-model-indicator";
        indicator.setAttribute("aria-hidden", "true");
        const identity = document.createElement("span");
        identity.className = "owobot-model-identity";
        identity.append(model);
        if (id !== name) {
          const identifier = document.createElement("small");
          identifier.textContent = id;
          identity.append(identifier);
        }
        row.append(mark, identity, indicator);
        label.append(radio, row);
        choices.append(label);
      }
      form.append(choices);
      const enter = document.createElement("button");
      enter.type = "submit";
      enter.className = "primary";
      enter.textContent = "进入 OwOBot";
      actions.append(enter);
      form.addEventListener("submit", event => {
        event.preventDefault();
        if (form.isConnected) void showWorkbench(host, helpers, task, selectedModel, selectedModel !== home);
      });
    }
    form.append(actions);
    layout.append(intro, form);
    pane.append(header, layout);
    host.replaceChildren(pane);
  }

  async function mount(host, helpers) {
    const task = requestedTask;
    requestedTask = null;
    const workspace = task?.workspace?.trim() || "";
    const scope = document.createElement("div");
    scope.className = "owobot-scope";
    scope.dataset.owobotScope = workspace ? "project" : "chat";
    const context = document.createElement("div");
    context.className = "owobot-scope-context";
    const mode = document.createElement("strong");
    mode.textContent = workspace ? "项目协作" : "普通聊天";
    const directory = document.createElement("span");
    directory.className = "owobot-scope-path";
    directory.textContent = workspace ? (helpers.workspaceName?.(workspace) || workspace) : "无工作区";
    if (workspace) directory.title = helpers.workspacePathLabel?.(workspace) || workspace;
    context.append(mode, directory);

    const action = document.createElement("button");
    action.type = "button";
    action.className = "owobot-scope-action";
    action.textContent = workspace ? "返回普通聊天" : "新建协作任务";
    action.addEventListener("click", () => {
      if (workspace) helpers.openOwobot();
      else helpers.openCollabTask({ back: "owobot" });
    });
    scope.append(context, action);
    const content = document.createElement("div");
    content.className = "owobot-panel-content";
    host.replaceChildren(scope, content);
    const { home } = helpers.owobotModels();
    if (home && (workspace || configured)) return showWorkbench(content, helpers, task, home);
    showModelPicker(content, helpers, task);
  }

  async function showWorkbench(host, helpers, task, model, updateHome = false) {
    const state = document.createElement("div");
    state.className = "owobot-panel-state";
    state.innerHTML =
      '<div class="owobot-panel-loading" role="status" aria-label="正在启动 OwOBot">' +
      '<div class="panel-skeleton owobot-skeleton-title"></div>' +
      '<div class="panel-skeleton owobot-skeleton-row"></div>' +
      '<div class="panel-skeleton owobot-skeleton-row"></div>' +
      '<div class="panel-skeleton owobot-skeleton-row"></div>' +
      '<p class="owobot-panel-caption">正在启动 OwOBot…</p>' +
      '</div>';
    host.replaceChildren(state);

    try {
      const workspace = task?.workspace?.trim();
      const opened = await openOwobot(helpers, workspace, model);
      if (!host.isConnected || host.firstElementChild !== state) return;
      if (updateHome) helpers.setHomeModel(opened.selection);
      if (!workspace) {
        configured = true;
        try { root.sessionStorage?.setItem(setupKey, "1"); } catch (_) {}
      }
      const url = new URL(opened.url, location.origin);
      url.searchParams.set("group", opened.groupId);
      if (!workspace) url.searchParams.set("mode", "chat");
      if (task?.thread) url.searchParams.set("thread", task.thread);
      const frame = document.createElement("iframe");
      frame.className = "owobot-panel-frame";
      frame.title = workspace ? "OwOBot 协作工作台" : "OwOBot 聊天";
      frame.allow = "camera 'none'; microphone 'none'; display-capture 'none'; geolocation 'none'";
      frame.dataset.owoModels = JSON.stringify({ home: opened.selection, entries: opened.models });
      frame.addEventListener("load", () => paintSkin(frame));
      paintSkin(frame);
      frame.src = url.href;
      activeFrame = frame;
      host.replaceChildren(frame);
    } catch (error) {
      if (!host.isConnected || host.firstElementChild !== state) return;
      if (modelConnectionRefused(error)) {
        showModelPicker(host, helpers, task, error, model);
        return;
      }
      const box = document.createElement("div");
      box.className = "owobot-panel-state";
      const card = document.createElement("section");
      card.className = "owobot-launch";
      card.setAttribute("role", "alert");
      const title = document.createElement("h1");
      title.textContent = "OwOBot 启动失败";
      const detail = document.createElement("p");
      const message = error?.message || "无法启动 OwOBot";
      detail.textContent = message.includes("缺少 OwOBot 运行组件")
        ? "请使用带有 OwOBot 运行组件的版本。"
        : message;
      const actions = document.createElement("div");
      actions.className = "owobot-launch-actions";
      const back = document.createElement("button");
      back.type = "button";
      back.className = "secondary";
      back.textContent = "选择模型";
      back.addEventListener("click", () => showModelPicker(host, helpers, task));
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "primary";
      retry.textContent = "重试";
      retry.addEventListener("click", () => showWorkbench(host, helpers, task, model, updateHome), { once: true });
      actions.append(back, retry);
      card.append(title, detail, actions);
      box.append(card);
      host.replaceChildren(box);
    }
  }

  root.OwoPanels = root.OwoPanels || {};
  root.OwoPanels.owobot = {
    title: "OwOBot",
    mount,
    createTask,
    open(task) { requestedTask = task; },
  };
})(window);
