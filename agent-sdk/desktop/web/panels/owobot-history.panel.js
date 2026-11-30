(function (root) {
  "use strict";

  const PAGE_SIZE = 40;

  function mount(host, helpers) {
    const { esc } = helpers;
    host.innerHTML = '<section class="owo-collab-history">' +
      '<div class="owo-collab-history-bar">' +
      '<button type="button" class="primary" data-collab-new>新建协作任务</button>' +
      '<button type="button" data-collab-refresh>刷新</button></div>' +
      '<div class="owo-collab-history-filters">' +
      '<input type="search" placeholder="搜索目标或目录" aria-label="搜索协作任务" data-collab-search>' +
      '<select aria-label="按项目目录筛选" data-collab-folder></select></div>' +
      '<p class="hint" role="status" data-collab-status></p>' +
      '<div class="owo-collab-history-list" data-collab-list></div>' +
      '<button type="button" data-collab-more hidden>显示更多</button>' +
      '<footer class="owo-collab-history-footer">' +
      '<button type="button" data-collab-legacy>旧版团队记录</button></footer></section>';

    const query = selector => host.querySelector(selector);
    const search = query("[data-collab-search]");
    const folder = query("[data-collab-folder]");
    const status = query("[data-collab-status]");
    const list = query("[data-collab-list]");
    const refresh = query("[data-collab-refresh]");
    const more = query("[data-collab-more]");
    let tasks = [];
    let limit = PAGE_SIZE;

    function create(objective) {
      helpers.openCollabTask({
        objective: objective || "",
        back: { label: "协作任务记录", run: () => helpers.openPanel("owobot-history") },
      });
    }

    function render() {
      const needle = search.value.trim().toLocaleLowerCase();
      const matching = tasks.filter(task =>
        (!folder.value || task.folderKey === folder.value) &&
        (!needle || [task.title, task.workspace, task.folderName].some(text => text.toLocaleLowerCase().includes(needle))));
      list.innerHTML = matching.slice(0, limit).map(task => {
        const time = helpers.formatTime(task.updatedAt, "full");
        return '<article class="owo-collab-record">' +
          '<div class="owo-collab-record-meta">' +
          '<h3 title="' + esc(task.title) + '">' + esc(task.title.split(/\r?\n/)[0] || "未命名协作任务") + '</h3>' +
          '<p><strong>' + esc(task.folderName) + '</strong><span title="' + esc(task.displayPath) +
          '">' + esc(task.displayPath) + '</span></p>' +
          (time ? '<small>上次活动 ' + esc(time) + '</small>' : '') + '</div>' +
          '<div class="owo-collab-record-actions">' +
          '<button type="button" data-collab-open="' + task.index + '">打开任务</button>' +
          (task.objective ? '<button type="button" data-collab-reuse="' + task.index + '">复用目标</button>' : '') +
          '</div></article>';
      }).join("");
      status.textContent = matching.length ? matching.length + " 条协作任务"
        : tasks.length ? "没有符合条件的任务。" : "选定目录并新建任务后，记录会显示在这里。";
      more.hidden = matching.length <= limit;
    }

    async function load() {
      refresh.disabled = true;
      status.textContent = "正在加载协作任务…";
      try {
        const response = await helpers.get("/owobot/worker-sessions");
        if (!host.isConnected) return;
        if (!Array.isArray(response?.tasks)) throw new Error("协作任务记录格式无效");
        tasks = response.tasks
          .filter(task => typeof task?.threadId === "string" && task.threadId &&
            typeof task.workspace === "string" && task.workspace.trim())
          .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
          .map((task, index) => {
            const workspace = task.workspace.trim();
            const objective = typeof task.title === "string" && !task.title.startsWith("你是 OwOBot") ? task.title.trim() : "";
            const displayPath = helpers.workspacePathLabel(workspace);
            return { index, workspace, displayPath, objective, thread: task.threadId, updatedAt: task.updatedAt,
              title: objective || "未命名协作任务", folderKey: helpers.workspaceKey(displayPath),
              folderName: helpers.workspaceName(workspace) };
          });
        const dirs = new Map(tasks.map(task => [task.folderKey, task]));
        const selected = folder.value;
        folder.innerHTML = '<option value="">全部目录</option>' +
          [...dirs].map(([key, task]) => '<option value="' + esc(key) + '">' +
            esc(task.folderName + " · " + task.displayPath) + '</option>').join("");
        folder.value = dirs.has(selected) ? selected : "";
        render();
      } catch (error) {
        if (host.isConnected) status.textContent = "无法读取协作任务。" + helpers.friendlyError(error);
      } finally {
        refresh.disabled = false;
      }
    }

    query("[data-collab-new]").addEventListener("click", () => create(""));
    query("[data-collab-legacy]").addEventListener("click", () => helpers.openPanel("project-history"));
    refresh.addEventListener("click", load);
    function filter() { limit = PAGE_SIZE; render(); }
    search.addEventListener("input", filter);
    folder.addEventListener("change", filter);
    more.addEventListener("click", () => { limit += PAGE_SIZE; render(); });
    list.addEventListener("click", event => {
      const button = event.target.closest("[data-collab-open], [data-collab-reuse]");
      if (!button) return;
      const task = tasks[Number(button.dataset.collabOpen ?? button.dataset.collabReuse)];
      if (!task) return;
      if ("collabOpen" in button.dataset) helpers.openOwobot({ thread: task.thread, workspace: task.workspace });
      else create(task.objective);
    });
    return load();
  }

  root.OwoPanels = root.OwoPanels || {};
  root.OwoPanels["owobot-history"] = { id: "owobot-history", title: "协作任务记录", mount };
})(window);
