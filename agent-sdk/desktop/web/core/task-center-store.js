/* 任务中心数据源：复用宿主已有接口（/approvals/pending、/human/inbox、/teams、
 * /agent-tasks）与页面已知的会话事实（回合事件、提问、OwOBot 归属）。
 *
 * 左侧角标与任务中心列表读取同一份结果。某个来源读取失败时只标注该来源，
 * 不伪造空状态；只有取到有效结果后才会显示「暂无…」。不持有第二套任务库。
 */
(function (root) {
  "use strict";

  const SOURCES = Object.freeze(["approvals", "inbox", "teams", "tasks"]);
  const SOURCE_LABELS = Object.freeze({ approvals: "会话审批", inbox: "团队待办", teams: "团队运行", tasks: "持久任务" });
  const ENRICH_LIMIT = 8;
  const RETRY_ENRICH_MS = 120000;
  const LEGACY_RETRY_PREFIX = "owo.taskCenter.dismissedRetry.";

  function isNotFound(error) {
    return Number(error && error.status) === 404 || /^404\b/.test(String((error && error.message) || ""));
  }
  function errorText(error) {
    const text = String((error && error.message) || error || "").trim();
    return text.length > 160 ? text.slice(0, 159) + "…" : text || "读取失败";
  }

  function createTaskCenterStore(options) {
    const opts = options || {};
    if (typeof opts.get !== "function") throw new TypeError("task center store needs get(path)");
    const get = opts.get;
    const retryStorage = root.owo?.taskCenter;
    const retryWrites = new Set();
    let savedRetryIds = new Set(), retriesLoaded = false, dismissalError = "", retryLoad = null;
    const facts = typeof opts.facts === "function" ? opts.facts : () => ({});
    const workbench = opts.workbench || root.OwoTaskWorkbench;
    const clock = typeof opts.now === "function" ? opts.now : Date.now;
    const taskApi = opts.taskApi || (root.OwoTaskApi && typeof root.OwoTaskApi.createTaskApiClient === "function"
      ? root.OwoTaskApi.createTaskApiClient({ get: path => get(path), post: () => Promise.reject(new Error("任务中心只读取任务")) })
      : null);
    const listeners = new Set();
    const teamCache = new Map();
    const remote = { approvals: null, inbox: null, teams: null, tasks: null };
    const sources = {};
    for (const key of SOURCES) sources[key] = { status: "idle", error: "", label: SOURCE_LABELS[key] };
    let center = workbench.buildCenter({ now: clock() });
    let generation = 0, inflight = null, queued = false, disposed = false;
    let loading = false, everLoaded = false, loadedAt = 0, signature = "";
    let approvalRevision = 0, approvalsFetchedAt = 0;

    function snapshot() {
      return {
        center, loading, everLoaded, loadedAt, dismissalError,
        sources: Object.fromEntries(SOURCES.map(key => [key, Object.assign({}, sources[key])])),
        todoCount: workbench.todoCount(center),
        available: SOURCES.some(key => sources[key].status === "ok"),
        failed: SOURCES.filter(key => sources[key].status === "error"),
      };
    }
    function emit() {
      const snap = snapshot();
      for (const listener of [...listeners]) {
        try { listener(snap); } catch (_) { /* 订阅方的渲染错误不影响其他订阅方 */ }
      }
    }
    function signatureOf(value) {
      const rows = value.todo.concat(value.running, value.dismissed).map(row => [row.key, row.section, row.kind, row.count, row.detail, row.stage,
        row.submitting, row.title, row.projectKey, row.updatedAt, row.deadline, row.target, row.dismissId, row.summary]);
      return JSON.stringify([rows, value.projects.map(p => [p.key, p.path, p.todo, p.running, p.dismissed]), loading, dismissalError,
        SOURCES.map(key => sources[key].status + sources[key].error)]);
    }

    // 本地审批来自回合事件与 5 秒对账；远端列表用来补齐和清除已失效的卡片。
    function mergeApprovals(local) {
      const localList = Array.isArray(local) ? local.filter(item => item && item.requestId) : [];
      if (!Array.isArray(remote.approvals)) return localList;
      const byId = new Map(localList.map(item => [String(item.requestId), item]));
      const merged = [];
      const seen = new Set();
      for (const item of remote.approvals) {
        const id = String(item && item.request_id || "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const mine = byId.get(id);
        merged.push({ requestId: id, sessionId: String(item.session_id || (mine && mine.sessionId) || ""),
          tool: item.tool || (mine && mine.tool) || "", reason: (mine && mine.reason) || "",
          summary: item.args_summary || "", requestedAt: mine ? mine.requestedAt : 0, submitting: Boolean(mine && mine.submitting) });
      }
      // 在上次对账之后才到达的本地审批仍然有效；更早的本地条目已被宿主收起。
      for (const item of localList) {
        if (seen.has(String(item.requestId))) continue;
        if (Number(item.requestedAt) >= approvalsFetchedAt - 1000) merged.push(item);
      }
      return merged;
    }

    function enrichment() {
      const objectives = {}, roots = {};
      for (const [id, entry] of teamCache) {
        if (entry.objective) objectives[id] = entry.objective;
        if (entry.root) roots[id] = entry.root;
      }
      return { objectives, roots };
    }

    function dismissalKey(user, id) {
      return LEGACY_RETRY_PREFIX + JSON.stringify([user || "", id]);
    }

    function legacyRetryEntries(user) {
      const entries = [];
      try {
        const storage = root.localStorage;
        for (let i = 0; i < storage?.length; i += 1) {
          const key = storage.key(i);
          if (!key?.startsWith(LEGACY_RETRY_PREFIX) || storage.getItem(key) !== "1") continue;
          try {
            const [owner, id] = JSON.parse(key.slice(LEGACY_RETRY_PREFIX.length));
            if (owner === (user || "") && typeof id === "string" && id.length <= 512 && /^(?:step|task):[^\x00-\x1f\x7f]+$/.test(id)) entries.push([key, id]);
          } catch (_) { /* unrelated or invalid legacy data */ }
        }
      } catch (_) { /* the current origin may deny localStorage */ }
      return entries;
    }

    function removeLegacyKey(key) {
      try { root.localStorage?.removeItem(key); } catch (_) { /* the desktop copy is already saved */ }
    }

    function loadRetryDismissals() {
      if (!retryStorage || retriesLoaded) return;
      if (retryLoad) return retryLoad;
      retryLoad = (async () => {
        try {
          const ids = await retryStorage.list();
          if (!Array.isArray(ids)) throw new TypeError("invalid retry dismissals");
          savedRetryIds = new Set(ids);
          for (const [key, id] of legacyRetryEntries((facts() || {}).user)) {
            if (!savedRetryIds.has(id)) {
              await retryStorage.set(id, true);
              savedRetryIds.add(id);
            }
            removeLegacyKey(key);
          }
          retriesLoaded = true;
          dismissalError = "";
        } catch (_) {
          dismissalError = "暂时无法读取已移出的待办。";
        }
      })().finally(() => { retryLoad = null; });
      return retryLoad;
    }

    function isRetryDismissed(user, id) {
      if (retryStorage && retriesLoaded) return savedRetryIds.has(id);
      if (savedRetryIds.has(id)) return true;
      try { return root.localStorage?.getItem(dismissalKey(user, id)) === "1"; } catch (_) { return false; }
    }

    async function setRetryDismissed(id, dismissed) {
      if (disposed || !id || retryWrites.has(id)) return false;
      const rows = dismissed ? center.todo : center.dismissed;
      if (!rows.some(row => row.dismissId === id)) return false;
      const key = dismissalKey((facts() || {}).user, id);
      retryWrites.add(id);
      try {
        if (retryStorage) {
          await retryLoad;
          await retryStorage.set(id, dismissed);
          if (dismissed) savedRetryIds.add(id);
          else savedRetryIds.delete(id);
          removeLegacyKey(key);
        } else if (dismissed) root.localStorage.setItem(key, "1");
        else root.localStorage.removeItem(key);
      } catch (_) {
        throw new Error("无法保存待办状态，请重试。");
      } finally {
        retryWrites.delete(id);
      }
      recompute();
      return true;
    }

    function recompute(force) {
      if (disposed) return snapshot();
      const local = facts() || {};
      const extra = enrichment();
      const next = workbench.buildCenter({
        now: clock(), user: local.user, toolLabel: local.toolLabel,
        isRetryDismissed: id => isRetryDismissed(local.user, id),
        sessions: local.sessions, prompts: local.prompts, owobot: local.owobot,
        activeTurns: local.activeTurns, questions: local.questions,
        approvals: mergeApprovals(local.approvals),
        inbox: remote.inbox || [], teams: remote.teams || [], tasks: remote.tasks || [],
        teamObjectives: extra.objectives, teamWorkspaces: extra.roots, knownProjects: local.projects,
      });
      const sig = signatureOf(next);
      center = next;
      if (force || sig !== signature) {
        signature = sig;
        emit();
      }
      return snapshot();
    }

    function settle(key, result, pick, allowNotFound) {
      if (result.status === "fulfilled") {
        const value = pick(result.value);
        if (value) {
          remote[key] = value;
          sources[key] = { status: "ok", error: "", label: SOURCE_LABELS[key] };
          return;
        }
        remote[key] = null;
        sources[key] = { status: "error", error: "宿主返回了无法识别的数据", label: SOURCE_LABELS[key] };
        return;
      }
      if (allowNotFound && isNotFound(result.reason)) {
        remote[key] = [];
        sources[key] = { status: "ok", error: "", label: SOURCE_LABELS[key], unsupported: true };
        return;
      }
      remote[key] = null;
      sources[key] = { status: "error", error: errorText(result.reason), label: SOURCE_LABELS[key] };
    }

    function updateApprovals(pending, startedAt) {
      if (disposed) return;
      approvalRevision += 1;
      approvalsFetchedAt = startedAt;
      settle("approvals", { status: "fulfilled", value: pending }, value => value, false);
      recompute();
    }

    function removeApprovals({ requestId, sessionId }) {
      if (disposed) return;
      // A snapshot started before this receipt cannot make the request pending again.
      approvalRevision += 1;
      if (Array.isArray(remote.approvals)) {
        remote.approvals = remote.approvals.filter(item => requestId ? item?.request_id !== requestId : item?.session_id !== sessionId);
      }
      recompute();
    }

    function mergeTeam(id, patch) {
      teamCache.set(id, Object.assign({}, teamCache.get(id) || {}, patch));
    }

    async function enrichTeams(g) {
      const teams = Array.isArray(remote.teams) ? remote.teams : [];
      const inboxTeams = new Set((remote.inbox || []).map(item => item && item.team_id).filter(Boolean).map(String));
      const relevant = teams.filter(team => {
        if (!team || !team.team_id) return false;
        const status = String(team.status || "").toLowerCase();
        return inboxTeams.has(String(team.team_id)) || (!team.interrupted && /^(running|awaiting_?human)$/.test(status));
      }).slice(0, ENRICH_LIMIT);
      const now = clock(), jobs = [];
      for (const team of relevant) {
        const id = String(team.team_id), cached = teamCache.get(id) || {};
        const due = !cached.retryAt || cached.retryAt <= now;
        if (!team.objective && cached.objective === undefined && due) {
          jobs.push(async () => {
            try { mergeTeam(id, { objective: workbench.teamObjective(await get("/teams/" + encodeURIComponent(id))) || "", retryAt: 0 }); }
            catch (_) { mergeTeam(id, { retryAt: clock() + RETRY_ENRICH_MS }); }
          });
        }
        const pid = team.project_space_id;
        if (pid && cached.root === undefined && due) {
          jobs.push(async () => {
            try {
              const body = await get("/projects/" + encodeURIComponent(pid) + "/workspace");
              mergeTeam(id, { root: String((body && body.workspace && body.workspace.root) || "") });
            } catch (error) {
              // 404 = 该项目没有绑定工作区：确定的「未关联项目」，不再重复请求。
              if (isNotFound(error)) mergeTeam(id, { root: "" });
              else mergeTeam(id, { retryAt: clock() + RETRY_ENRICH_MS });
            }
          });
        }
      }
      for (let i = 0; i < jobs.length; i += 2) {
        await Promise.all(jobs.slice(i, i + 2).map(job => job()));
        if (g !== generation || disposed) return;
      }
      if (jobs.length) recompute();
    }

    function refresh() {
      if (disposed) return Promise.resolve(snapshot());
      if (inflight) { queued = true; return inflight; }
      const g = ++generation;
      loading = true;
      recompute(true);
      inflight = (async () => {
        const startedAt = clock();
        const revision = approvalRevision;
        const results = await Promise.allSettled([
          get("/approvals/pending"),
          get("/human/inbox"),
          get("/teams"),
          taskApi ? taskApi.list() : Promise.reject(new Error("任务客户端未加载")),
          loadRetryDismissals(),
        ]);
        if (g !== generation || disposed) return snapshot();
        if (revision === approvalRevision) {
          settle("approvals", results[0], value => Array.isArray(value && value.pending) ? value.pending : null, false);
          approvalsFetchedAt = startedAt;
        }
        settle("inbox", results[1], value => Array.isArray(value && value.items) ? value.items.filter(item => item && typeof item === "object") : null, true);
        settle("teams", results[2], value => Array.isArray(value && value.teams) ? value.teams.filter(team => team && team.team_id) : null, false);
        settle("tasks", results[3], value => Array.isArray(value && value.tasks) ? value.tasks.filter(task => task && typeof task === "object") : null, false);
        loading = false;
        everLoaded = true;
        loadedAt = clock();
        recompute(true);
        await enrichTeams(g);
        return snapshot();
      })().catch(() => {
        loading = false;
        recompute(true);
        return snapshot();
      }).finally(() => {
        inflight = null;
        if (queued && !disposed) { queued = false; void refresh(); }
      });
      return inflight;
    }

    return Object.freeze({
      refresh,
      updateApprovals,
      removeApprovals,
      setRetryDismissed,
      recompute: () => recompute(false),
      snapshot,
      subscribe(listener) {
        if (typeof listener !== "function") return () => {};
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispose() {
        disposed = true;
        generation += 1;
        listeners.clear();
      },
    });
  }

  const api = Object.freeze({ createTaskCenterStore, SOURCES, SOURCE_LABELS });
  root.OwoTaskCenterStore = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
