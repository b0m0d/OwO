/* 任务中心：跨会话查看「待我处理」与「进行中」，点一次回到具体任务和卡片。
 *
 * 数据只来自 core/task-center-store.js（与左侧角标同一份结果）。本页负责项目筛选、
 * 展示与按来源跳转；审批、回答、验收和重试仍在原会话、持久任务或团队详情里完成，
 * 按各来源已有的权限、版本和生命周期执行。 */
(function (root) {
  "use strict";
  root.OwoPanels = root.OwoPanels || {};

  const UNASSIGNED = "__unassigned__";
  let host = null, H = {}, unsubscribe = null, lifecycle = 0, latest = null;
  let filterKey = "";            // 跨挂载保留：从任务返回时恢复原筛选
  let viewKey = "work", feedback = null;
  let returnKey = "";            // 最近打开的行：返回时把焦点放回这一行
  const rowErrors = new Map();   // row.key -> 打开失败的说明（留在当前上下文）
  const busyRows = new Set();

  const svg = (body, size) => '<svg viewBox="0 0 16 16" width="' + (size || 14) + '" height="' + (size || 14) + '" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + "</svg>";
  const ICONS = {
    arrow: svg('<path d="M6 3.8 10.2 8 6 12.2"/>', 13),
    folder: svg('<path d="M2.2 4.6c0-.7.5-1.2 1.2-1.2h2.3l1.3 1.5h5.6c.7 0 1.2.5 1.2 1.2v5.4c0 .7-.5 1.2-1.2 1.2H3.4c-.7 0-1.2-.5-1.2-1.2z"/>'),
    chevron: svg('<path d="m4.6 6.4 3.4 3.4 3.4-3.4"/>', 12),
    refresh: svg('<path d="M13.2 5.6A5.4 5.4 0 0 0 3.4 4.4M2.8 10.4a5.4 5.4 0 0 0 9.8 1.2"/><path d="M13.4 2.6v3.2h-3.2M2.6 13.4v-3.2h3.2"/>'),
    check: svg('<circle cx="8" cy="8" r="5.6"/><path d="m5.6 8.1 1.7 1.7 3.2-3.4"/>', 18),
    idle: svg('<path d="M2.6 8h2.6l1.4-3 2.8 6 1.4-3h2.6"/>', 18),
    warn: svg('<path d="M8 2.6 14 13H2z"/><path d="M8 6.6v2.8M8 11.3v.01"/>', 14),
  };

  function esc(value) {
    const text = value == null ? "" : String(value);
    if (H && typeof H.esc === "function") return H.esc(text);
    return text.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function friendly(error) {
    if (H && typeof H.friendlyError === "function") return H.friendlyError(error);
    return String((error && error.message) || error || "未知错误");
  }
  function projectName(key, path) {
    if (!key || key === UNASSIGNED) return "未关联项目";
    const alias = root.OwoWorkspaceDisplay && typeof root.OwoWorkspaceDisplay.alias === "function" ? root.OwoWorkspaceDisplay.alias(path || key) : "";
    return alias || path || key;
  }
  function timeHtml(value, mode) {
    const clock = root.OwoLocalTime;
    const iso = clock ? clock.iso(value) : "";
    if (!iso) return "";
    const text = mode === "deadline" ? "截止 " + clock.format(value, "clock") : clock.format(value, mode === "progress" ? "relative" : "short");
    return '<time class="tc-time" datetime="' + esc(iso) + '" title="' + esc((mode === "deadline" ? "截止于 " : "") + clock.full(value) + "（本地时间）") + '">' + esc(text) + "</time>";
  }

  function store() { return H && H.taskCenter; }
  function projectsOf(center) {
    const list = (center && center.projects) || [];
    return list.slice().sort((a, b) => {
      if (a.key === UNASSIGNED) return 1;
      if (b.key === UNASSIGNED) return -1;
      return projectName(a.key, a.path).localeCompare(projectName(b.key, b.path), "zh-CN") || a.key.localeCompare(b.key);
    });
  }

  function filterHtml(projects) {
    const names = projectNames(projects);
    const option = (value, label) => '<option value="' + esc(value) + '"' + (value === filterKey ? " selected" : "") + ">" + esc(label) + "</option>";
    const selected = projects.find(project => project.key === filterKey);
    const count = project => viewKey === "records" ? project.dismissed : project.todo + project.running;
    return '<label class="tc-filter"><span class="tc-filter-icon">' + ICONS.folder + '</span><span class="sr-only">按项目筛选</span>' +
      '<select data-tc-project aria-label="按项目筛选"' + (selected?.path ? ' title="' + esc(selected.path) + '"' : "") + '>' + option("", "全部项目") +
      projects.map(p => option(p.key, names.get(p.key) + (count(p) ? " · " + count(p) : ""))).join("") +
      '</select><span class="tc-filter-chevron">' + ICONS.chevron + "</span></label>";
  }

  function projectNames(projects) {
    const names = new Map(projects.map(project => [project.key, projectName(project.key, project.path)]));
    const counts = new Map();
    for (const name of names.values()) {
      const key = name.toLocaleLowerCase();
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    for (const project of projects) {
      const name = names.get(project.key);
      if (project.path && counts.get(name.toLocaleLowerCase()) > 1) names.set(project.key, name + " — " + project.path);
    }
    return names;
  }

  function isUntitledTeam(row) {
    return row.source === "team" && row.title === "未命名任务";
  }

  function rowTitle(row) {
    return isUntitledTeam(row)
      ? (row.projectPath ? projectName(row.projectKey, row.projectPath) + " · 团队任务" : "团队任务")
      : row.title;
  }

  function rowMeta(row) {
    return isUntitledTeam(row) && row.projectPath ? [] : [projectName(row.projectKey, row.projectPath), isUntitledTeam(row) ? "" : row.sourceLabel];
  }

  // 次级文字：项目、来源、具体动作等片段统一用同一种间隔分开。
  function metaHtml(parts) {
    const pieces = [];
    for (const part of parts) for (const piece of String(part || "").split(" · ")) if (piece.trim()) pieces.push(piece.trim());
    return '<span class="tc-meta">' + pieces.map(part => "<span>" + esc(part) + "</span>").join("") + "</span>";
  }
  function errorHtml(row) {
    const message = rowErrors.get(row.key);
    if (!message) return "";
    return '<p class="tc-row-error" role="alert"><span>' + esc(message) + '</span><button type="button" class="tc-link" data-tc-reopen="' + esc(row.key) + '">重试</button></p>';
  }
  function taskRowHtml(row) {
    const running = row.section === "running";
    const dismissed = row.section === "dismissed";
    const kind = running ? "running" : dismissed ? "dismissed" : row.kind;
    const stage = String(row.stage || "");
    const label = running ? (stage && stage.length <= 3 ? stage : "执行中") : dismissed ? "已移出" : row.kindLabel;
    const action = running ? "查看进展" : row.submitting ? "提交中…" : row.actionLabel;
    const title = rowTitle(row);
    const extra = row.count > 1 ? "另有 " + (row.count - 1) + " 项待处理" : "";
    const summary = row.summary || [running && stage !== label ? stage : "", row.detail].filter(Boolean).join(" · ");
    const when = row.deadline ? timeHtml(row.deadline, "deadline") : timeHtml(row.updatedAt, running ? "progress" : "");
    const toggleLabel = dismissed ? "恢复待办" : "移出待办";
    const toggle = row.dismissId
      ? '<button type="button" class="tc-secondary" ' + (dismissed ? "data-tc-restore" : "data-tc-dismiss") +
        '="' + esc(row.dismissId) + '" aria-label="' + esc(toggleLabel + " · " + title) + '">' + toggleLabel + "</button>"
      : "";
    return '<li class="tc-item" data-kind="' + esc(kind) + '">' +
      '<div class="tc-item-head"><div class="tc-main"><span class="tc-title" title="' + esc(title) + '">' + esc(title) + "</span>" +
      metaHtml([...rowMeta(row), extra]) + "</div>" +
      '<span class="tc-kind" data-kind="' + esc(kind) + '"><span class="tc-kind-mark" aria-hidden="true"></span>' + esc(label) + "</span></div>" +
      (summary ? '<p class="tc-summary" title="' + esc(summary) + '">' + esc(summary) + "</p>" : "") +
      '<div class="tc-item-footer">' + when + '<div class="tc-item-actions">' + toggle +
      '<button type="button" class="tc-row" data-tc-row="' + esc(row.key) + '" aria-label="' + esc(action + " · " + title) + '"' +
      (row.submitting ? ' aria-busy="true"' : "") + ">" + esc(action) + ICONS.arrow + "</button></div></div>" + errorHtml(row) + "</li>";
  }
  function skeletonHtml() {
    return '<ul class="tc-list tc-skeleton" aria-hidden="true"><li><span class="panel-skeleton"></span></li><li><span class="panel-skeleton"></span></li></ul>';
  }
  function emptyHtml(kind, dismissedCount) {
    if (kind === "dismissed") return '<p class="tc-records-empty">暂无移出的待办。</p>';
    if (kind === "todo") {
      return '<div class="tc-empty"><span class="tc-empty-icon is-ok">' + ICONS.check + '</span><div class="tc-empty-text"><strong>暂无需要处理的任务</strong>' +
        (dismissedCount
          ? '<button type="button" class="tc-link" data-tc-view="records">查看已移出的待办（' + dismissedCount + '）</button>'
          : "<span>新的审批、提问和验收请求会出现在这里。</span>") + "</div></div>";
    }
    return '<div class="tc-empty"><span class="tc-empty-icon">' + ICONS.idle + '</span><div class="tc-empty-text"><strong>没有正在运行的任务</strong>' +
      '<span>在首页写下目标即可开始一项工作。</span></div><button type="button" class="tc-empty-action" data-tc-home>返回首页</button></div>';
  }
  function unavailableHtml(labels) {
    return '<div class="tc-empty is-error" role="status"><span class="tc-empty-icon">' + ICONS.warn + '</span><div class="tc-empty-text"><strong>状态暂不可用</strong>' +
      "<span>" + esc(labels.join("、")) + "读取失败，暂时无法确认这里是否为空。</span></div>" +
      '<button type="button" class="tc-empty-action" data-tc-retry>重试</button></div>';
  }
  function countText(shown, total, dismissed) {
    const unit = dismissed ? " 条" : " 个";
    const text = shown + unit + (dismissed ? "记录" : "任务");
    return shown === total ? text : text + " · 全部项目共 " + total + unit;
  }
  function sectionHtml(id, title, rows, total, snap, relevant, dismissedCount = 0) {
    const failed = relevant.filter(key => snap.sources[key] && snap.sources[key].status === "error");
    let body;
    if (!snap.everLoaded && !rows.length) body = skeletonHtml();
    else if (rows.length) body = '<ul class="tc-list" role="list">' + rows.map(taskRowHtml).join("") + "</ul>";
    else if (failed.length) body = unavailableHtml(failed.map(key => snap.sources[key].label));
    else body = emptyHtml(id, dismissedCount);
    const count = snap.everLoaded || rows.length ? '<span class="tc-count">' + esc(countText(rows.length, total, id === "dismissed")) + "</span>" : "";
    return '<section class="tc-section" data-tc-section="' + id + '" aria-labelledby="tc-' + id + '-title">' +
      '<header class="tc-section-head"><h3 id="tc-' + id + '-title">' + esc(title) + "</h3>" + count + "</header>" + body + "</section>";
  }
  function noticeHtml(snap) {
    const failed = (snap.failed || []).map(key => snap.sources[key]).filter(Boolean);
    const messages = failed.length ? [failed.map(source => source.label).join("、") + "暂不可用，其他来源照常显示。"] : [];
    if (snap.dismissalError) messages.push(snap.dismissalError);
    if (!messages.length || !snap.everLoaded) return "";
    return '<div class="tc-notice" role="status"><span class="tc-notice-icon">' + ICONS.warn + "</span><span>" +
      esc(messages.join(" ")) + "</span>" +
      '<button type="button" class="tc-link" data-tc-retry>重试</button></div>';
  }
  function updatedText(snap) {
    if (snap.loading) return "正在更新…";
    if (!snap.loadedAt || !root.OwoLocalTime) return "";
    return "更新于 " + root.OwoLocalTime.format(snap.loadedAt, "clock");
  }

  function viewSwitchHtml() {
    const button = (key, label) => '<button type="button" data-tc-view="' + key + '" aria-pressed="' + (viewKey === key) + '">' + label + "</button>";
    return '<div class="tc-views" role="group" aria-label="任务中心视图">' + button("work", "待办与进展") + button("records", "执行记录") + "</div>";
  }

  function recordLinksHtml() {
    const link = (id, title, description) => '<button type="button" class="tc-record-link" data-tc-open="' + id + '">' +
      '<span><strong>' + title + "</strong><small>" + description + "</small></span>" + ICONS.arrow + "</button>";
    return '<div class="tc-record-links" aria-label="执行记录入口">' +
      link("owobot-history", "协作任务记录", "按目录查看 OwOBot 任务与交付。") +
      link("agent-tasks", "长任务记录", "查看可暂停的任务、执行进度与验证记录。") + "</div>";
  }

  function feedbackHtml() {
    if (!feedback) return "";
    const undo = feedback.undoId ? '<button type="button" class="tc-secondary" data-tc-restore="' + esc(feedback.undoId) + '">撤销</button>' : "";
    return '<div class="tc-feedback"><span role="' + (feedback.error ? "alert" : "status") + '">' +
      esc(feedback.text) + "</span>" + undo + "</div>";
  }

  function view(snap) {
    const workbench = root.OwoTaskWorkbench;
    const center = snap.center || { todo: [], running: [], dismissed: [], projects: [] };
    const projects = projectsOf(center);
    if (filterKey && !projects.some(p => p.key === filterKey)) filterKey = "";
    const shown = workbench.filterCenter(center, filterKey);
    const heavier = shown.todo.length > shown.running.length ? "todo" : shown.running.length > shown.todo.length ? "running" : "balanced";
    const emptyBoard = !shown.todo.length && !shown.running.length && snap.everLoaded && !snap.failed?.length;
    const content = viewKey === "records"
      ? recordLinksHtml() + sectionHtml("dismissed", "已移出的待办", shown.dismissed, center.dismissed.length, snap, ["inbox", "tasks"])
      : '<div class="tc-board" data-wider="' + heavier + '">' +
        sectionHtml("todo", "待我处理", shown.todo, center.todo.length, snap, ["approvals", "inbox", "teams", "tasks"], shown.dismissed.length) +
        sectionHtml("running", "进行中", shown.running, center.running.length, snap, ["teams", "tasks"]) + "</div>" +
        (emptyBoard ? '<section class="tc-history-shortcuts"><h3>查找以往任务</h3>' + recordLinksHtml() + "</section>" : "");
    return '<section data-panel="task-center" data-layout="custom" class="tc-page">' +
      '<div class="tc-toolbar">' + viewSwitchHtml() + '<div class="tc-toolbar-actions">' + filterHtml(projects) +
      '<span class="tc-updated" role="status" aria-live="polite">' + esc(updatedText(snap)) + "</span>" +
      '<button type="button" class="tc-refresh" data-tc-refresh aria-label="刷新任务中心" title="刷新"' + (snap.loading ? " disabled" : "") + ">" + ICONS.refresh + "</button></div></div>" +
      feedbackHtml() + noticeHtml(snap) + content + "</section>";
  }

  function render(snap) {
    if (!host) return;
    latest = snap || latest || (store() ? store().snapshot() : null);
    if (!latest) return;
    const doc = host.ownerDocument;
    const active = doc && doc.activeElement && host.contains && host.contains(doc.activeElement) ? doc.activeElement : null;
    const focusAttr = active && ["data-tc-row", "data-tc-view", "data-tc-project", "data-tc-dismiss", "data-tc-restore", "data-tc-open"]
      .find(attribute => active.hasAttribute(attribute));
    const scroll = host.scrollTop;
    host.innerHTML = view(latest);
    host.setAttribute && host.setAttribute("aria-busy", String(Boolean(latest.loading)));
    if (focusAttr) {
      const value = active.getAttribute(focusAttr);
      const next = [...host.querySelectorAll("[" + focusAttr + "]")].find(control => control.getAttribute(focusAttr) === value);
      next?.focus({ preventScroll: true });
    }
    host.scrollTop = scroll;
  }
  function rowButtons() { return host ? Array.from(host.querySelectorAll("[data-tc-row]")) : []; }
  function focusRowByKey(key) {
    const button = rowButtons().find(item => item.getAttribute("data-tc-row") === key);
    if (button) button.focus({ preventScroll: false });
    return Boolean(button);
  }
  function findRow(key) {
    const center = latest && latest.center;
    if (!center) return null;
    return center.todo.concat(center.running, center.dismissed).find(row => row.key === key) || null;
  }

  function returnTarget() {
    return viewKey === "records"
      ? { label: "执行记录", run: () => H.openPanel("task-center", { tab: "records" }) }
      : "task-center";
  }

  async function activate(key) {
    const row = findRow(key);
    if (!row || busyRows.has(key)) return;
    const mine = lifecycle, target = row.target || {};
    const back = returnTarget();
    rowErrors.delete(key);
    returnKey = key;
    busyRows.add(key);
    try {
      if (target.type === "session") await H.openSessionAt(target.id, { focus: target.focus, requestId: target.requestId, questionId: target.questionId });
      else if (target.type === "team") await H.openTeam(target.id, {
        focus: target.focus, itemId: target.itemId, targetId: target.targetId, attempts: target.attempts, back,
      });
      else if (target.type === "agent-task") await H.openAgentTask(target.id, { back });
      else if (target.type === "owobot") await H.openOwobot({ thread: target.thread, workspace: target.workspace });
      else if (target.type === "evidence") await H.openEvidence(Object.assign({}, target.request, { back, title: rowTitle(row) }));
      else throw new Error("这条记录没有可打开的位置");
    } catch (error) {
      rowErrors.set(key, "无法打开（来源：" + row.sourceLabel + "）：" + friendly(error));
      if (mine === lifecycle) render();
    } finally {
      busyRows.delete(key);
    }
  }

  async function changeRetryVisibility(id, dismissed, button) {
    const mine = lifecycle;
    button.disabled = true;
    let result;
    try {
      const changed = await store().setRetryDismissed(id, dismissed);
      result = !changed ? { text: "这条待办的状态已更新。" }
        : dismissed ? { text: "已移出待办，可在执行记录中恢复。", undoId: id } : { text: "已恢复到待我处理。" };
    } catch (error) {
      result = { text: friendly(error), error: true };
    }
    if (mine !== lifecycle) return;
    feedback = result;
    render();
    const next = host.querySelector(".tc-feedback [data-tc-restore]") || host.querySelector('[data-tc-view][aria-pressed="true"]');
    next?.focus({ preventScroll: true });
  }

  function onClick(event) {
    const button = event.target && event.target.closest ? event.target.closest("button") : null;
    if (!button || !host || !host.contains(button) || button.disabled) return;
    const nextView = button.getAttribute("data-tc-view");
    if (nextView === "work" || nextView === "records") {
      if (nextView !== viewKey) {
        viewKey = nextView;
        feedback = null;
        host.scrollTop = 0;
        render();
      }
      return;
    }
    const dismiss = button.getAttribute("data-tc-dismiss");
    const restore = button.getAttribute("data-tc-restore");
    if (dismiss || restore) return changeRetryVisibility(dismiss || restore, Boolean(dismiss), button);
    const key = button.getAttribute("data-tc-row");
    if (key) return void activate(key);
    if (button.hasAttribute("data-tc-refresh") || button.hasAttribute("data-tc-retry")) return void (store() && store().refresh());
    const reopen = button.getAttribute("data-tc-reopen");
    if (reopen) {
      const mine = lifecycle;
      return void Promise.resolve(store() && store().refresh()).then(() => { if (mine === lifecycle) activate(reopen); });
    }
    if (button.hasAttribute("data-tc-home")) return void (H.openHome && H.openHome());
    const panel = button.getAttribute("data-tc-open");
    if (panel && H.openPanel) H.openPanel(panel, { back: returnTarget() });
  }
  function onChange(event) {
    if (!event.target || !event.target.hasAttribute || !event.target.hasAttribute("data-tc-project")) return;
    filterKey = String(event.target.value || "");
    render();
  }
  function onKeydown(event) {
    const key = event.target && event.target.getAttribute ? event.target.getAttribute("data-tc-row") : null;
    if (!key || event.altKey || event.ctrlKey || event.metaKey) return;
    const rows = rowButtons(), index = rows.indexOf(event.target);
    let next = -1;
    if (event.key === "ArrowDown") next = Math.min(rows.length - 1, index + 1);
    else if (event.key === "ArrowUp") next = Math.max(0, index - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = rows.length - 1;
    else return;
    event.preventDefault();
    if (rows[next]) rows[next].focus();
  }

  function dispose() {
    lifecycle += 1;
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    if (host) {
      host.removeEventListener("click", onClick);
      host.removeEventListener("change", onChange);
      host.removeEventListener("keydown", onKeydown);
    }
    host = null;
  }

  function mount(rootEl, helpers) {
    dispose();
    const mine = lifecycle;
    host = rootEl;
    H = helpers || {};
    viewKey = H.initialTab === "records" ? "records" : "work";
    feedback = null;
    const data = store();
    if (!data || !root.OwoTaskWorkbench) {
      host.innerHTML = '<section data-panel="task-center" data-layout="custom" class="tc-page"><div class="tc-empty is-error" role="alert"><div class="tc-empty-text"><strong>任务中心暂不可用</strong><span>任务数据模块未加载，请刷新页面后重试。</span></div></div></section>';
      return;
    }
    host.addEventListener("click", onClick);
    host.addEventListener("change", onChange);
    host.addEventListener("keydown", onKeydown);
    unsubscribe = data.subscribe(snap => { if (mine === lifecycle) render(snap); });
    render(data.snapshot());
    if (returnKey) {
      // 从任务返回：焦点回到原来那一行，筛选和滚动位置保持不变。
      const key = returnKey;
      returnKey = "";
      focusRowByKey(key);
    }
    return data.refresh();
  }

  root.OwoPanels["task-center"] = {
    id: "task-center",
    title: "任务中心",
    mount,
    dispose,
    refresh: () => (store() ? store().refresh() : Promise.resolve()),
    _test: {
      view, render, activate,
      state: () => ({ filterKey, returnKey, viewKey, rowErrors: new Map(rowErrors) }),
      setFilter(value) { filterKey = String(value || ""); },
      reset() { filterKey = ""; returnKey = ""; viewKey = "work"; feedback = null; rowErrors.clear(); busyRows.clear(); latest = null; },
    },
  };
  if (typeof module !== "undefined" && module.exports) module.exports = root.OwoPanels["task-center"];
})(typeof window !== "undefined" ? window : globalThis);
