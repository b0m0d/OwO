/* Pure projections of host facts. No HTTP, synthetic stages, or independent task store. */
(function (root) {
  "use strict";
  function category(session, facts = {}) {
    const pending = (facts.approvals || []).some(item => item.sessionId === session.id);
    const active = facts.activeTurns?.get(session.id);
    if (pending || (facts.questionSessionId === session.id) || /^(waiting|asking)$/.test(active?.phase || "")) return "waiting";
    if (active || session.active_turn_id || session.facts?.outcome === "running") return "running";
    return session.mode === "chat" ? "chat" : "history";
  }
  function matches(session, filter, facts) {
    if (!filter) return true;
    if (filter === "all") return session.mode !== "chat";
    return category(session, facts) === filter;
  }
  function toolKind(tool) {
    if (/^(run_command|exec_command|shell|terminal|execute_command)$/.test(tool || "")) return "terminal";
    if (/^(write_file|edit_file|apply_patch|delete_file)$/.test(tool || "")) return "write";
    if (/^(read_file|list_files|list_directory|list_dir|search|grep|glob|search_files)$/.test(tool || "")) return "read";
    if (/plan/.test(tool || "")) return "plan";
    return "tool";
  }
  function completion(facts = {}) {
    const record = facts.lastCompletionRecord;
    const labels = { response_complete: "回答完成", candidate: "候选待验收", accepted: "验收通过", unverified: "尚未验证", blocked: "执行受阻", aborted: "已取消" };
    const status = record?.status || facts.lastCompletionStatus;
    const receipts = Array.isArray(record?.evidence_receipt_ids) ? record.evidence_receipt_ids.filter(x => typeof x === "string" && x) : [];
    const label = status === "accepted" && (!record || !receipts.length) ? "回答完成 · 未验证" : labels[status];
    return { label: label || (facts.outcome === "failed" ? "执行失败" : facts.outcome === "cancelled" ? "已取消" : "尚无完成记录"),
      hint: receipts.length ? `已记录 ${receipts.length} 项验收回执。` : status ? "暂无验收回执，可在对话中复核任务输出。" : "执行结束后，在这里查看验收结果。" };
  }
  // ---------- 任务中心：现有来源的真实记录 → 「待我处理 / 进行中」两段 ----------
  // 纯投影，不发请求、不持有任务库。每行按任务汇总；同一来源以真实 ID 去重，
  // 跨来源只使用显式关联字段（持久任务的 session_refs、OwOBot 的 sessionIds）。
  const TODO_KINDS = Object.freeze({
    approval: Object.freeze({ label: "审批", action: "查看审批", rank: 0 }),
    question: Object.freeze({ label: "提问", action: "回答问题", rank: 0 }),
    review: Object.freeze({ label: "验收", action: "验收成果", rank: 1 }),
    retry: Object.freeze({ label: "失败重试", action: "查看失败步骤", rank: 2 }),
    resume: Object.freeze({ label: "已暂停", action: "查看暂停任务", rank: 3 }),
  });
  const SOURCE_LABELS = Object.freeze({ session: "会话", owobot: "OwOBot 协作", team: "团队任务", "agent-task": "持久任务" });
  const UNASSIGNED = "__unassigned__";
  const APPROVAL_TIMEOUT_MS = 300000;
  const PHASE_LABELS = { thinking: "正在理解任务", reasoning: "正在整理思路", tool: "正在执行操作", answering: "正在整理结果", stopping: "正在停止" };
  // 持久任务状态 → [段落/类别, 现状说明, 可选的主操作文字]
  const TASK_STATES = {
    queued: ["running", "排队中"], planning: ["running", "规划中"], running: ["running", "执行中"],
    verifying: ["running", "校验中"], repairing: ["running", "修复中"], cancel_requested: ["running", "取消中"],
    awaiting_approval: ["approval", "等待确认操作"], needs_user_input: ["question", "需要补充信息"],
    clarifying: ["question", "等待澄清目标"], interrupted: ["retry", "已中断，可重新开始", "查看中断位置"],
    paused: ["resume", ""],
  };
  const STRATEGY_LABELS = { single_agent: "单人执行", work_swarm: "团队协作", computer_use: "桌面操作", workflow: "工作流", cloud_remote: "云端执行" };
  const INBOX_KINDS = {
    step_retry: ["retry", "失败步骤待重试"],
    artifact_review: ["review", "产物待验收"],
    change_set: ["approval", "变更待审批"],
    human_result: ["question", "等待人工结果"],
  };

  function projectKey(path) {
    let value = String(path || "").trim().replace(/\\/g, "/");
    value = value.replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\/(?=[a-z]:\/)/i, "");
    const windows = /^(?:[a-z]:|\/\/)/i.test(value);
    const prefix = value.startsWith("//") ? "//" : value.startsWith("/") ? "/" : "";
    let key = prefix + value.split("/").filter(part => part && part !== ".").join("/");
    if (/^[a-z]:$/i.test(key) && value[2] === "/") key += "/";
    return windows ? key.toLowerCase() : key;
  }
  function timeOf(value) {
    if (value == null || value === "") return 0;
    if (typeof value === "number") return Number.isFinite(value) && value > 0 ? (value < 1e11 ? value * 1000 : value) : 0;
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : 0;
  }
  function firstLine(text, max) {
    const limit = max || 72;
    const line = String(text || "").split(/\r?\n/).map(part => part.trim()).find(Boolean) || "";
    return line.length > limit ? line.slice(0, limit - 1) + "…" : line;
  }
  function placeholderTitle(title, id) {
    const value = String(title || "").trim();
    if (!value || value === "新对话" || value === "新任务" || value === "未命名任务") return true;
    const sid = String(id || "");
    if (sid && value.length >= 8 && (value === sid || sid.startsWith(value))) return true;
    return /^会话[\s_-]*[0-9a-f]{6,}$/i.test(value) || /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
  }
  /** 可读标题：真实标题 → 真实任务目标 → 「未命名任务」；内部 ID 只留给详情诊断。 */
  function readableTitle(title, id, fallbacks) {
    if (!placeholderTitle(title, id)) return firstLine(title, 120);
    for (const text of fallbacks || []) {
      const line = firstLine(text, 120);
      if (line && !placeholderTitle(line, id)) return line;
    }
    return "未命名任务";
  }
  /** 团队目标：详情里的 objective，或审计尾部的「目标 …」/「目标达成：…」。 */
  function teamObjective(detail) {
    const direct = detail && (detail.objective || (detail.team && detail.team.objective));
    if (typeof direct === "string" && direct.trim()) return direct.trim();
    const tail = Array.isArray(detail && detail.audit_tail) ? detail.audit_tail : [];
    const start = tail.find(item => /^目标\s+/.test(String(item && item.detail || "")));
    if (start) return String(start.detail).replace(/^目标\s+/, "").trim();
    const end = tail.find(item => item && item.event === "team.succeeded" && /^目标达成[：:]/.test(String(item.detail || "")));
    return end ? String(end.detail).replace(/^目标达成[：:]\s*/, "").trim() : "";
  }
  function normTeamStatus(status) {
    const value = String(status == null ? "" : status).toLowerCase();
    return value === "awaitinghuman" ? "awaiting_human" : value;
  }
  function looksLikePath(value) { return /[\\/]|^[a-z]:/i.test(String(value || "")); }
  function deadlineOrder(a, b) {
    if (a.deadline && b.deadline) return a.deadline - b.deadline;
    if (a.deadline) return -1;
    if (b.deadline) return 1;
    return 0;
  }
  function compareItems(a, b) {
    return (a.submitting ? 1 : 0) - (b.submitting ? 1 : 0) || TODO_KINDS[a.kind].rank - TODO_KINDS[b.kind].rank ||
      deadlineOrder(a, b) || b.updatedAt - a.updatedAt || String(a.id).localeCompare(String(b.id));
  }

  /**
   * @param {object} input 宿主事实：sessions / prompts / activeTurns / questions / approvals /
   *   owobot / inbox / teams / teamObjectives / teamWorkspaces / tasks / knownProjects / user / now / isRetryDismissed
   * @returns {{todo: object[], running: object[], dismissed: object[], projects: object[], generatedAt: number}}
   */
  function buildCenter(input) {
    const facts = input || {};
    const now = Number(facts.now) || Date.now();
    const user = String(facts.user || "");
    const toolLabel = typeof facts.toolLabel === "function" ? facts.toolLabel : tool => String(tool || "工具调用");
    const sessions = Array.isArray(facts.sessions) ? facts.sessions.filter(item => item && item.id) : [];
    const sessionById = new Map(sessions.map(item => [String(item.id), item]));
    const prompts = facts.prompts instanceof Map ? facts.prompts : new Map(Object.entries(facts.prompts || {}));
    const turns = new Map((Array.isArray(facts.activeTurns) ? facts.activeTurns : [])
      .filter(turn => turn && turn.sessionId).map(turn => [String(turn.sessionId), turn]));
    const threads = new Map();
    for (const task of Array.isArray(facts.owobot && facts.owobot.tasks) ? facts.owobot.tasks : []) {
      if (!task || !task.threadId) continue;
      for (const id of Array.isArray(task.sessionIds) ? task.sessionIds : []) threads.set(String(id), task);
    }
    const rows = new Map();

    function sessionHolder(sessionId) {
      const id = String(sessionId || "");
      const thread = threads.get(id);
      if (thread) {
        return { key: "owobot:" + thread.threadId, source: "owobot", id: String(thread.threadId),
          title: readableTitle(thread.title, thread.threadId, []), projectPath: String(thread.workspace || ""),
          updatedAt: timeOf(thread.updatedAt), owobot: { thread: String(thread.threadId), workspace: String(thread.workspace || "") } };
      }
      const session = sessionById.get(id) || null;
      const turn = turns.get(id);
      return { key: "session:" + id, source: "session", id,
        title: readableTitle(session && session.title, id, [turn && turn.prompt, prompts.get(id)]),
        projectPath: session && session.mode !== "chat" ? String(session.workspace || "") : "",
        updatedAt: timeOf(session && (session.updated_at || session.created_at)), known: Boolean(session) };
    }
    function addTodo(holder, item) {
      const dismissed = item.dismissId && facts.isRetryDismissed?.(item.dismissId);
      const key = dismissed ? "dismissed:" + item.dismissId : holder.key;
      const section = dismissed ? "dismissed" : "todo";
      let row = rows.get(key);
      if (!row || row.section !== section) {
        row = Object.assign({}, holder, { key, section, items: [] });
        rows.set(key, row);
      }
      row.items.push(item);
      if (item.updatedAt > row.updatedAt) row.updatedAt = item.updatedAt;
      return row;
    }
    function addRunning(holder, info) {
      if (rows.has(holder.key)) return rows.get(holder.key);
      const row = Object.assign({}, holder, { section: "running" }, info);
      rows.set(holder.key, row);
      return row;
    }

    // ① 会话审批：卡片在原会话的审批条里，跳转时按请求 ID 定位。
    for (const approval of Array.isArray(facts.approvals) ? facts.approvals : []) {
      if (!approval || !approval.requestId || !approval.sessionId) continue;
      const requestedAt = timeOf(approval.requestedAt);
      addTodo(sessionHolder(approval.sessionId), {
        kind: "approval", id: String(approval.requestId),
        detail: firstLine(approval.summary || [toolLabel(approval.tool), approval.reason].filter(Boolean).join(" · "), 90) || "等待你确认操作",
        deadline: requestedAt ? requestedAt + APPROVAL_TIMEOUT_MS : 0,
        updatedAt: requestedAt || now, submitting: Boolean(approval.submitting),
        target: { type: "session", id: String(approval.sessionId), focus: "approval", requestId: String(approval.requestId) },
      });
    }
    // ② 会话提问：只有仍在事件流中等待的提问；超时或已作废的留在原时间线。
    for (const question of Array.isArray(facts.questions) ? facts.questions : []) {
      if (!question || !question.sessionId || !question.questionId) continue;
      const turn = turns.get(String(question.sessionId));
      addTodo(sessionHolder(question.sessionId), {
        kind: "question", id: String(question.questionId),
        detail: firstLine(question.text, 90) || "助手在等你回答", deadline: 0,
        updatedAt: timeOf(question.askedAt) || timeOf(turn && turn.startedAt) || now,
        target: { type: "session", id: String(question.sessionId), focus: "question", questionId: String(question.questionId) },
      });
    }

    const teams = Array.isArray(facts.teams) ? facts.teams.filter(team => team && team.team_id) : [];
    const teamById = new Map(teams.map(team => [String(team.team_id), team]));
    const objectives = facts.teamObjectives || {};
    const teamRoots = facts.teamWorkspaces || {};
    function teamHolder(teamId) {
      const id = String(teamId);
      const team = teamById.get(id) || {};
      return { key: "team:" + id, source: "team", id,
        title: readableTitle(team.objective || objectives[id], "", []),
        projectPath: String(teamRoots[id] || ""), updatedAt: timeOf(team.updated_at || team.created_at) };
    }
    const teamsWithInboxItems = new Set();
    // ③ 人工收件箱：只收可操作的事项（未处理，且未被其他人领取）。
    for (const item of Array.isArray(facts.inbox) ? facts.inbox : []) {
      if (!item || !item.item_id || !item.team_id || !INBOX_KINDS[item.kind]) continue;
      const status = String(item.status || "open").toLowerCase();
      if (status === "resolved" || status === "cancelled") continue;
      teamsWithInboxItems.add(String(item.team_id));
      if (status === "claimed" && item.assignee && user && String(item.assignee) !== user) continue;
      const mapping = INBOX_KINDS[item.kind];
      const role = item.detail && typeof item.detail.role === "string" ? item.detail.role.trim() : "";
      const target = mapping[0] === "review" && item.project_id
        ? { type: "evidence", request: { mode: "project", id: String(item.project_id), artifactId: String(item.target_id || ""), teamId: String(item.team_id) } }
        : { type: "team", id: String(item.team_id), focus: String(item.kind), itemId: String(item.item_id) };
      if (item.kind === "step_retry") {
        target.targetId = String(item.target_id || item.detail?.step_id || "");
        if (Number.isInteger(item.detail?.attempts)) target.attempts = item.detail.attempts;
      }
      addTodo(teamHolder(item.team_id), {
        kind: mapping[0], id: String(item.item_id), detail: item.kind === "step_retry" ? role : [mapping[1], role].filter(Boolean).join(" · "),
        dismissId: item.kind === "step_retry" ? "step:" + item.item_id : "",
        summary: firstLine(item.summary, 90), deadline: 0, updatedAt: timeOf(item.created_at),
        claimed: status === "claimed", target,
      });
    }
    // ④ 团队运行：等待人工的团队进待办，真实运行中的进「进行中」；中断与终态留给历史。
    for (const team of teams) {
      const id = String(team.team_id);
      const status = normTeamStatus(team.status);
      if (team.interrupted || team.active === false) continue;
      if (status === "awaiting_human") {
        if (!teamsWithInboxItems.has(id)) {
          addTodo(teamHolder(id), { kind: "question", id: "team:" + id, detail: "团队等待人工处理", deadline: 0,
            updatedAt: timeOf(team.updated_at || team.created_at), target: { type: "team", id } });
        }
      } else if (status === "running") {
        const roles = Array.isArray(team.members) ? team.members.map(member => member && member.role).filter(Boolean) : [];
        addRunning(teamHolder(id), { stage: "执行中", detail: roles.slice(0, 3).join("、"), target: { type: "team", id } });
      }
    }
    // ⑤ 持久任务：可处理的暂停、阻断进待办；排队、执行、校验中的进「进行中」。
    const linkedSessions = new Set();
    for (const task of Array.isArray(facts.tasks) ? facts.tasks : []) {
      if (!task || !task.task_id) continue;
      const mapping = TASK_STATES[String(task.state || "")];
      if (!mapping) continue;
      const id = String(task.task_id);
      for (const ref of Array.isArray(task.session_refs) ? task.session_refs : []) linkedSessions.add(String(ref));
      const holder = { key: "agent-task:" + id, source: "agent-task", id,
        title: readableTitle(task.title, id, [task.user_goal]),
        projectPath: looksLikePath(task.workspace_ref) ? String(task.workspace_ref) : "",
        updatedAt: timeOf(task.updated_at || task.created_at) };
      const strategy = STRATEGY_LABELS[String(task.execution_strategy || "")] || "";
      if (mapping[0] === "running") {
        addRunning(holder, { stage: mapping[1], detail: strategy, target: { type: "agent-task", id } });
      } else {
        const dismissId = task.state === "interrupted" && Number.isInteger(task.current_attempt)
          ? ["task", id, task.current_attempt, task.updated_at || ""].join(":") : "";
        addTodo(holder, { kind: mapping[0], id, detail: [mapping[1], strategy].filter(Boolean).join(" · "), action: mapping[2] || "",
          dismissId, deadline: 0, updatedAt: holder.updatedAt, target: { type: "agent-task", id } });
      }
    }
    // ⑥ 运行中的工作会话回合；对话模式的回答不算任务。
    const live = new Set(turns.keys());
    for (const session of sessions) if (session.active_turn_id) live.add(String(session.id));
    for (const id of live) {
      if (linkedSessions.has(id)) continue;
      const session = sessionById.get(id);
      const turn = turns.get(id);
      const mode = (turn && turn.mode) || (session && session.mode) || "";
      if (mode === "chat" || (!session && !turn)) continue;
      const holder = sessionHolder(id);
      const progressAt = timeOf(turn && (turn.lastEventAt || turn.startedAt));
      addRunning(holder, {
        stage: PHASE_LABELS[turn && turn.phase] || "正在执行", detail: "",
        updatedAt: Math.max(holder.updatedAt, progressAt),
        target: holder.source === "owobot"
          ? { type: "owobot", thread: holder.owobot.thread, workspace: holder.owobot.workspace }
          : { type: "session", id },
      });
    }

    const sections = { todo: [], running: [], dismissed: [] };
    for (const row of rows.values()) {
      row.projectKey = projectKey(row.projectPath) || UNASSIGNED;
      row.sourceLabel = SOURCE_LABELS[row.source] || "任务";
      if (row.items) {
        row.items.sort(compareItems);
        const primary = row.items[0], kind = TODO_KINDS[primary.kind];
        Object.assign(row, { kind: primary.kind, kindLabel: kind.label, actionLabel: primary.action || kind.action,
          detail: primary.detail, summary: primary.summary || "", deadline: primary.deadline || 0, target: primary.target,
          count: row.items.length, rank: kind.rank, submitting: Boolean(primary.submitting), dismissId: primary.dismissId || "" });
      }
      sections[row.section].push(row);
    }
    const recentFirst = (a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key);
    sections.todo.sort((a, b) => a.rank - b.rank || deadlineOrder(a, b) || recentFirst(a, b));
    sections.running.sort(recentFirst);
    sections.dismissed.sort(recentFirst);
    const projects = new Map();
    for (const path of Array.isArray(facts.knownProjects) ? facts.knownProjects : []) {
      const key = projectKey(path);
      if (key && !projects.has(key)) projects.set(key, { key, path: String(path), todo: 0, running: 0, dismissed: 0 });
    }
    for (const row of Object.values(sections).flat()) {
      const entry = projects.get(row.projectKey) || { key: row.projectKey, path: row.projectPath, todo: 0, running: 0, dismissed: 0 };
      entry[row.section] += 1;
      if (!entry.path && row.projectPath) entry.path = row.projectPath;
      projects.set(row.projectKey, entry);
    }
    return { ...sections, projects: [...projects.values()], generatedAt: now };
  }

  function filterCenter(center, key) {
    const byProject = rows => (Array.isArray(rows) ? rows : []).filter(row => !key || row.projectKey === key);
    return { todo: byProject(center?.todo), running: byProject(center?.running), dismissed: byProject(center?.dismissed) };
  }

  /** 角标口径：有待办的任务数（与「待我处理」全部项目列表同一组数据）。 */
  function todoCount(center) {
    return center && Array.isArray(center.todo) ? center.todo.length : 0;
  }

  const api = { category, matches, toolKind, completion, buildCenter, filterCenter, todoCount, projectKey,
    readableTitle, teamObjective, TODO_KINDS, SOURCE_LABELS, UNASSIGNED, APPROVAL_TIMEOUT_MS };
  root.OwoTaskWorkbench = Object.freeze(api);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
