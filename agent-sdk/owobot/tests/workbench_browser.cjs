const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { app, BrowserWindow, nativeTheme } = require("electron");

const [, , directory, origin] = process.argv;
const deliveryThread = process.env.OWOBOT_SMOKE_DELIVERY_THREAD;
const deliveryWorkspace = process.env.OWOBOT_SMOKE_DELIVERY_WORKSPACE;
const launcherWorkspace = process.env.OWOBOT_SMOKE_LAUNCHER_WORKSPACE;
app.setPath("userData", path.join(directory, "chromium"));

async function exercise(window) {
  const forOrigin = new URL(origin).origin;
  const contents = window.webContents;
  contents.on("console-message", (_event, _level, text) => {
    if (text.startsWith("[panel] mount failed") || text.startsWith("Uncaught")) console.error(text);
  });
  // This smoke case uses an isolated Daemon and no network model or external service.
  contents.session.webRequest.onBeforeRequest(({ url }, respond) => {
    const remote = url.startsWith("http:") || url.startsWith("https:");
    respond({ cancel: remote && new URL(url).origin !== forOrigin });
  });
  const waitForShell = () => contents.executeJavaScript(
    "new Promise(resolve => { const timer = setInterval(() => { if (shellHydrated) { clearInterval(timer); resolve(); } }, 50); })",
  );
  await window.loadURL(origin + "/");
  await waitForShell();
  if (!launcherWorkspace && !deliveryThread) {
    await contents.executeJavaScript('localStorage.setItem("owo.home-model", "removed-smoke-model")');
    await window.loadURL(origin + "/");
    await waitForShell();
    assert.equal(await contents.executeJavaScript(`
      getHomeModel() === state.settings.runtime.model &&
      document.getElementById("modelChipText").textContent === window.OwoModelDisplay.describe(getHomeModel()).name &&
      !document.querySelector("#modelChip .model-warning-badge")
    `), true, "A stale home model must recover on reload");
    console.log("PASS refreshing the homepage recovered from a removed model");
  }
  if (launcherWorkspace) {
    const thread = await contents.executeJavaScript(
      "(" + checkLauncher.toString() + ")(" + JSON.stringify(launcherWorkspace) + ")",
    );
    fs.writeFileSync(path.join(directory, "launcher-thread.txt"), thread, "utf8");
    return;
  }
  if (deliveryThread) {
    await contents.executeJavaScript("enterOwobotMode(" + JSON.stringify({ thread: deliveryThread, workspace: deliveryWorkspace }) + ")");
    const deliveryAction = (approve) => contents.executeJavaScript(
      "(" + applyDelivery.toString() + ")(" + JSON.stringify(deliveryThread) + "," + approve + ")",
    );
    await deliveryAction(false);
    await new Promise((resolve) => setTimeout(resolve, 300));
    fs.writeFileSync(path.join(directory, "owobot-review.png"), (await contents.capturePage()).toPNG());
    await deliveryAction(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    fs.writeFileSync(path.join(directory, "owobot-delivery.png"), (await contents.capturePage()).toPNG());
    return;
  }
  const railPosition = () => contents.executeJavaScript(`[...document.querySelectorAll(
    "#sidebar .workbench-shortcuts > button, #codexSettingsEntry, #themeToggleSide, #codexUserCard"
  )].map(element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return [x, y, width, height];
  })`);
  const beforeOwobot = await railPosition();
  await contents.executeJavaScript('document.querySelector(\'[data-workbench-panel="owobot"]\').click()');
  assert.deepEqual(await railPosition(), beforeOwobot, "Opening OwOBot moved the shared navigation");
  assert.equal(await contents.executeJavaScript(`
    const select = document.querySelector(".owobot-launch input[name=owobot-model]:checked");
    Boolean(select && select.value === getHomeModel() && !document.querySelector(".owobot-panel-frame"))
  `), true, "OwOBot should show the chooser with the home model selected");
  fs.writeFileSync(path.join(directory, "owobot-model-entry.png"), (await contents.capturePage()).toPNG());
  await contents.executeJavaScript('document.querySelector(".owobot-launch button[type=submit]").click()');
  const themed = (mode) => contents.executeJavaScript("(" + setAppearance.toString() + ")(" + JSON.stringify(mode) + ")");
  await contents.executeJavaScript("(" + typeDraft.toString() + ")()");
  assert.equal(await contents.executeJavaScript(`
    const frame = document.querySelector(".owobot-panel-frame");
    new URL(frame.src).searchParams.get("mode") === "chat" &&
      !frame.contentDocument.querySelector(".owobot-delivery") &&
      Boolean(frame.contentDocument.querySelector('button[aria-label="新建会话"]'))
  `), true, "Ordinary OwOBot chat should have no delivery pane");
  assert.deepEqual(await themed("light"), ["light", "rgb(255, 255, 255)", "flex", true]);
  const profileAction = (step) => contents.executeJavaScript(
    "(" + exerciseProfile.toString() + ")(" + JSON.stringify(step) + ")",
  );
  await profileAction("choose");
  contents.invalidate();
  await new Promise((resolve) => setTimeout(resolve, 200));
  fs.writeFileSync(path.join(directory, "owobot-bot-editor.png"), (await contents.capturePage()).toPNG());
  await profileAction("save");
  console.log("PASS desktop profile creation, appearance change and mention preserved the draft");
  await contents.executeJavaScript("(" + typeDraft.toString() + ")()");
  await captureAppearance(contents, "light");
  async function checkShell(narrow) {
    const layout = await contents.executeJavaScript(`(() => {
      const back = document.querySelector("#navBackBtn");
      const forward = document.querySelector("#navForwardBtn");
      const menus = [...document.querySelectorAll("#menubar [data-menu]")].map(button => button.dataset.menu);
      const frame = document.querySelector(".owobot-panel-frame");
      const menu = document.querySelector("#menubar").getBoundingClientRect();
      const chat = frame.getBoundingClientRect();
      const scope = document.querySelector(".owobot-scope").getBoundingClientRect();
      const doc = frame.contentDocument;
      return {
        narrow: innerWidth <= 860,
        back: !back.disabled && back.checkVisibility() && back.getAttribute("aria-label") === "返回工作台",
        forward: forward.disabled && forward.checkVisibility(),
        menus,
        hasTitleBar: !!document.querySelector("#owobotModeBar"),
        scopeGap: Math.round(scope.top - menu.bottom),
        frameGap: Math.round(chat.top - scope.bottom),
        fits: doc.documentElement.scrollWidth <= frame.clientWidth + 1,
      };
    })()`);
    assert.deepEqual(layout, {
      narrow, back: true, forward: true, menus: ["file", "edit", "view", "help"],
      hasTitleBar: false, scopeGap: 0, frameGap: 0, fits: true,
    });
  }
  await checkShell(false);
  const fullSize = window.getContentSize();
  window.setContentSize(580, 720);
  await contents.executeJavaScript("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
  await checkShell(true);
  fs.writeFileSync(path.join(directory, "owobot-narrow.png"), (await contents.capturePage()).toPNG());
  window.setContentSize(...fullSize);

  assert.deepEqual(await themed("dark"), ["dark", "rgb(23, 24, 25)", "flex", true]);
  await captureAppearance(contents, "dark");
  nativeTheme.themeSource = "light";
  assert.deepEqual(await themed("system"), ["light", "rgb(255, 255, 255)", "flex", true]);
  nativeTheme.themeSource = "dark";
  assert.deepEqual(await themed(null), ["dark", "rgb(23, 24, 25)", "flex", true]);
  await contents.executeJavaScript("(" + sendDraft.toString() + ")()");
  assert.ok(await contents.executeJavaScript(`(() => {
    const back = document.querySelector("#navBackBtn");
    back.click();
    return back.getAttribute("aria-label") === "后退" &&
      !document.body.classList.contains("owobot-mode") && !document.querySelector(".owobot-panel-frame");
  })()`), "The menu bar back button must restore the workbench");
  assert.deepEqual(await railPosition(), beforeOwobot, "Returning from OwOBot moved the shared navigation");

  for (const selector of ['.workbench-shortcuts [data-workbench-panel="task-center"]', "#codexSettingsEntry", "#sidebarHome"]) {
    await contents.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).click()`);
    assert.deepEqual(await railPosition(), beforeOwobot, `Navigation moved after opening ${selector}`);
    await contents.executeJavaScript('document.querySelector(\'[data-workbench-panel="owobot"]\').click()');
    assert.deepEqual(await railPosition(), beforeOwobot, `Navigation moved entering OwOBot from ${selector}`);
  }
  console.log("PASS shared navigation stayed in place across OwOBot, home, workbench, and settings");
  await contents.executeJavaScript("(" + exerciseWorkbench.toString() + ")()");
  await new Promise((resolve) => setTimeout(resolve, 200));
  fs.writeFileSync(path.join(directory, "workbench-task-center.png"), (await contents.capturePage()).toPNG());
  console.log("PASS the task center and team history open from the current navigation");
}

async function exerciseWorkbench() {
  const taskCenter = document.querySelector('.workbench-shortcuts [data-workbench-panel="task-center"]');
  taskCenter.click();
  if (document.querySelector("#panelNav")) throw new Error("Old workbench navigation was shown");
  for (const id of ["owobot", "automations", "custom-workflows"]) {
    if (!document.querySelector('.workbench-shortcuts [data-workbench-panel="' + id + '"]')?.checkVisibility()) {
      throw new Error("Missing standalone navigation: " + id);
    }
  }
  const deadline = Date.now() + 10_000;
  const waitFor = async (selector) => {
    while (Date.now() < deadline) {
      const target = document.querySelector(selector);
      if (target) return target;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    throw new Error("Missing current workbench control: " + selector);
  };
  (await waitFor('.tc-page [data-tc-view="records"]')).click();
  (await waitFor('.tc-page [data-tc-open="owobot-history"]')).click();
  (await waitFor("[data-collab-legacy]")).click();
  await waitFor("#ph-list");
  taskCenter.click();
  await waitFor(".tc-page");
}

async function exerciseProfile(step) {
  const { document: doc, frame, area, draft } = window.owobotSmoke;
  const byLabel = (label) => doc.querySelector('button[aria-label="' + label + '"]');
  const until = async (predicate, description) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const result = predicate();
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    throw new Error(description);
  };
  const name = "资料整理助手";
  const dialog = () => doc.querySelector(".owobot-profile-dialog[open]");
  if (step === "choose") {
    if (doc.querySelector(".owobot-delivery")) throw new Error("Empty chat reserved an unnecessary delivery column");
    byLabel("新建 Bot").click();
    const modal = await until(dialog, "Bot profile editor did not open");
    const input = modal.querySelector("input:not([type=radio])");
    Object.getOwnPropertyDescriptor(frame.contentWindow.HTMLInputElement.prototype, "value").set.call(input, name);
    input.dispatchEvent(new frame.contentWindow.Event("input", { bubbles: true }));
    const model = modal.querySelector("select");
    if (model.value !== "" || !model.options[0].textContent.includes("跟随主页") || !model.options[1]) {
      throw new Error("Bot editor did not default to following the home model");
    }
    model.value = model.options[1].value;
    model.dispatchEvent(new frame.contentWindow.Event("change", { bubbles: true }));
    modal.querySelector('input[value="grove"]').click();
    await until(() => modal.querySelector(".owobot-profile-preview [data-style='grove']"), "Appearance preview did not follow the choice");
    return;
  }
  dialog().querySelector('button[type="submit"]').click();
  const member = await until(() => byLabel("提及 " + name), "The created Bot did not appear in the project");
  if (!member.querySelector('[data-style="grove"]')) throw new Error("The saved Bot did not have its chosen appearance");
  byLabel("配置 " + name).click();
  const editor = await until(dialog, "Bot settings did not open");
  const model = editor.querySelector("select");
  if (!model.value || model.value !== model.options[1]?.value) throw new Error("Bot model was not saved");
  model.value = "";
  model.dispatchEvent(new frame.contentWindow.Event("change", { bubbles: true }));
  editor.querySelector('input[value="tide"]').click();
  editor.querySelector('button[type="submit"]').click();
  await until(() => byLabel("提及 " + name)?.querySelector('[data-style="tide"]'), "Appearance change did not reach the roster");
  byLabel("配置 " + name).click();
  const resetEditor = await until(dialog, "Bot settings did not reopen");
  if (resetEditor.querySelector("select").value !== "") throw new Error("Bot model did not return to following the home model");
  resetEditor.querySelector('button[aria-label="关闭"]').click();
  byLabel("提及 " + name).click();
  await until(() => area.value.includes("@" + name) && area.value.includes(draft), "Mention did not preserve the conversation draft");
}

async function checkLauncher(workspace) {
  const until = async (test, description) => {
    const deadline = Date.now() + 23_000;
    while (Date.now() < deadline) {
      const result = test();
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    throw new Error(description + ": " + document.querySelector("#panelRoot")?.innerText.slice(0, 500));
  };
  const openOwobotChat = () => {
    document.querySelector('.workbench-shortcuts [data-workbench-panel="owobot"]').click();
    document.querySelector(".owobot-launch button[type=submit]")?.click();
  };
  showHomeView();
  const input = document.querySelector("#workspace");
  const previousProject = workspace.replace(/Second project$/, "Project with spaces");
  input.value = previousProject;
  input.dispatchEvent(new Event("change"));
  openOwobotChat();
  await until(() => document.querySelector(".owobot-panel-frame"), "Could not open OwOBot chat");
  if (document.querySelector(".owobot-scope").dataset.owobotScope !== "chat") throw new Error("Normal entry must show chat scope");
  window.owo = { ...window.owo, pickCollaborationFolder: async () => workspace };
  document.querySelector(".owobot-scope-action").click();
  const directory = await until(() => document.querySelector("#pl-root"), "The launch form did not open");
  if (directory.value !== "") throw new Error("The launcher inherited the previous workspace");
  document.querySelector("#pl-choose-root").click();
  await until(() => directory.value === workspace, "The selected directory was not shown in the launcher");
  if (input.value !== previousProject) throw new Error("Selecting a collaboration folder modified the workspace chooser");
  const objective = "查看第二个项目的报名资料。";
  document.querySelector("#pl-objective").value = objective;
  const create = await until(() => {
    const button = document.querySelector("#pl-create");
    return button && !button.disabled && button;
  }, "Launcher was unavailable");
  create.click();
  const frame = await until(() => document.querySelector(".owobot-panel-frame"), "Launcher did not open OwOBot");
  const thread = new URL(frame.src).searchParams.get("thread");
  if (!thread) throw new Error("Launcher did not open the created task");
  await until(() => frame.contentDocument?.querySelector(".glass-scroller")?.textContent.includes(objective),
    "The original objective was not sent to the project");
  const group = new URL(frame.src).searchParams.get("group");
  if (!document.querySelector('[data-owobot-scope="project"] .owobot-scope-path').textContent.includes("Second project")) {
    throw new Error("The task workbench must show the selected project folder");
  }
  const createdConversation = await until(() => frame.contentDocument?.querySelector('.owobot-conversation[aria-current="page"]'),
    "The created task was not selected in OwOBot");
  frame.contentDocument.querySelector(".owobot-new-task").click();
  await until(() => {
    const selected = frame.contentDocument?.querySelector('.owobot-conversation[aria-current="page"]');
    return selected && selected !== createdConversation && !selected.textContent.includes(objective);
  }, "OwOBot did not switch to a different task");
  document.querySelector('.workbench-shortcuts [data-workbench-panel="task-center"]').click();
  const records = await until(() => document.querySelector('[data-tc-view="records"]'), "Task center did not open");
  records.click();
  const history = await until(() => document.querySelector('[data-tc-open="owobot-history"]'), "Collaboration history entry was missing");
  history.click();
  const row = await until(() => [...document.querySelectorAll(".owo-collab-record")]
    .find(record => record.querySelector("h3")?.textContent === objective),
    "The saved task goal did not appear in the collaboration history");
  if (!row.textContent.includes("Second project")) throw new Error("The history did not label the task's directory");
  row.querySelector("[data-collab-open]").click();
  const reopened = await until(() => {
    const candidate = document.querySelector(".owobot-panel-frame");
    const link = candidate ? new URL(candidate.src) : null;
    return link?.searchParams.get("group") === group && link.searchParams.get("thread") === thread ? candidate : null;
  }, "The history did not reopen the same project and task");
  const conversation = await until(() => [...(reopened.contentDocument?.querySelectorAll(".owobot-conversation") || [])]
    .find(button => button.textContent.includes(objective)), "OwOBot did not list the created task");
  conversation.click();
  await until(() => reopened.contentDocument?.querySelector(".glass-scroller")?.textContent.includes(objective),
    "OwOBot did not reopen the correct conversation from its list");
  document.querySelector(".owobot-scope-action").click();
  await until(() => {
    const frame = document.querySelector(".owobot-panel-frame");
    return frame && new URL(frame.src).searchParams.get("mode") === "chat"
      && new URL(frame.src).searchParams.get("group") !== group;
  }, "Returning to chat inherited the project");
  return thread;
}

async function applyDelivery(thread, approve) {
  const until = async (pick, context) => {
    const end = Date.now() + 15_000;
    while (Date.now() < end) {
      const answer = pick();
      if (answer) return answer;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    throw new Error(context);
  };
  const panel = () => {
    const doc = document.querySelector(".owobot-panel-frame")?.contentDocument;
    if (doc?.querySelector(".owobot-connection")) return null;
    return doc?.querySelector(".owobot-delivery");
  };
  const loaded = await until(() => {
    const candidate = panel();
    return candidate?.querySelector(".owobot-task-id")?.textContent === "owobot-" + thread ? candidate : null;
  }, "OwOBot did not reopen the reviewed task");
  const files = [...loaded.querySelectorAll(".owobot-delivery-file")];
  if (files.length !== 2 || !loaded.querySelector(".owobot-review")?.textContent.includes("共 12 人")) {
    throw new Error("The review and both delivery previews must be visible before approving");
  }
  for (const file of files) file.open = true;
  const button = loaded.querySelector(".owobot-delivery-actions button:first-child");
  if (button?.textContent.trim() !== "\u6279\u51c6\u5e76\u5e94\u7528") {
    throw new Error("The reviewed task did not offer the approval action");
  }
  if (!approve) return;
  button.click();
  await until(() => panel()?.querySelector(".owobot-delivery-status")?.textContent === "\u5df2\u5e94\u7528",
    "The desktop did not confirm that delivery was applied");
}

async function captureAppearance(contents, theme) {
  const position = await contents.executeJavaScript(`(() => {
    const frame = document.querySelector(".owobot-panel-frame");
    const bounds = frame.getBoundingClientRect();
    if (!frame.checkVisibility() || bounds.height < 360) return null;
    return {
      x: (bounds.left + bounds.width * 0.88) / innerWidth,
      y: (bounds.top + bounds.height * 0.54) / innerHeight,
    };
  })()`);
  assert.ok(position, "The collaboration panel must be visible for capture");
  for (let attempt = 0; attempt < 15; attempt++) {
    contents.invalidate();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const shot = await contents.capturePage();
    if (shot.isEmpty()) continue;
    const { width, height } = shot.getSize();
    const offset = (Math.floor(height * position.y) * width + Math.floor(width * position.x)) * 4;
    const [blue, green, red] = shot.toBitmap().subarray(offset, offset + 3);
    const expected = theme === "dark" ? Math.max(red, green, blue) < 65 : Math.min(red, green, blue) > 235;
    if (expected) {
      fs.writeFileSync(path.join(directory, "owobot-" + theme + ".png"), shot.toPNG());
      return;
    }
  }
  throw new Error("Captured OwOBot panel did not paint the " + theme + " appearance");
}

async function typeDraft() {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const frame = document.querySelector(".owobot-panel-frame");
    const doc = frame?.contentDocument;
    const area = doc?.querySelector("textarea");
    if (area && !area.disabled && !doc.querySelector(".owobot-connection")) {
      const draft = "你好，请用一句话介绍你自己。";
      Object.getOwnPropertyDescriptor(frame.contentWindow.HTMLTextAreaElement.prototype, "value").set.call(area, draft);
      area.dispatchEvent(new frame.contentWindow.Event("input", { bubbles: true }));
      window.owobotSmoke = { document: doc, frame, area, draft };
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("OwOBot composer did not load from the desktop workbench: " +
    document.querySelector("#panelRoot")?.innerText?.slice(0, 200) + " / " +
    document.querySelector(".owobot-panel-frame")?.contentDocument?.body?.innerText?.slice(0, 200));
}

async function setAppearance(mode) {
  const pref = document.querySelector("#prefTheme");
  if (mode) {
    pref.value = mode;
    pref.dispatchEvent(new Event("change"));
  }
  const { document: doc, frame, area, draft } = window.owobotSmoke;
  const hostTheme = () => document.body.classList.contains("dark-theme") ? "dark" : "light";
  const scheme = mode === "system" || mode === null
    ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : mode;
  const end = Date.now() + 3_000;
  while (Date.now() < end && (doc.documentElement.dataset.owoTheme !== scheme || hostTheme() !== scheme)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const theme = doc.documentElement.dataset.owoTheme;
  const style = frame.contentWindow.getComputedStyle.bind(frame.contentWindow);
  const canvas = style(doc.querySelector(".owobot-workbench")).backgroundColor;
  const chat = style(doc.querySelector("main")).display;
  return [theme, canvas, chat, doc === frame.contentDocument && area.isConnected && area.value === draft];
}

async function sendDraft() {
  const { document: doc, frame, area, draft } = window.owobotSmoke;
  doc.querySelector(".owobot-new-task").click();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const newArea = doc.querySelector("textarea");
    if (newArea && newArea !== area && !newArea.disabled) {
      Object.getOwnPropertyDescriptor(frame.contentWindow.HTMLTextAreaElement.prototype, "value")
        .set.call(newArea, draft);
      newArea.dispatchEvent(new frame.contentWindow.Event("input", { bubbles: true }));
      newArea.focus();
      newArea.dispatchEvent(new frame.contentWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      while (Date.now() < deadline) {
        if (doc.querySelector(".glass-scroller")?.textContent.includes(draft)) return;
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      throw new Error("Sent draft did not appear in the task");
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error("New group task was not selected");
}

app.whenReady().then(async () => {
  const window = new BrowserWindow({
    show: false, width: 1360, height: 940,
    webPreferences: { contextIsolation: true, backgroundThrottling: false, offscreen: true },
  });
  try {
    await exercise(window);
    console.log(launcherWorkspace
      ? "PASS OwOBot launches a second project and its task center history link restores the conversation"
      : deliveryThread ? "PASS desktop displayed both previews and the review, then applied with explicit user approval"
      : "PASS desktop light, dark and system appearance; composer draft and new task through the real OwOBot page");
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
});
