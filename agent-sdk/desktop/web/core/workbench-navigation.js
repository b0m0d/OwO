/* 单层导航的唯一目录：每个功能页的标题、所在位置（左侧图标栏 / 新建 / OwOBot /
 * 设置分类 / 项目菜单）以及旧路由的去向。工作台不再有二级侧栏；跨功能查找走命令面板。 */
(function (root) {
  "use strict";
  // [id, 标题, 说明, 所在位置, 高亮的左侧入口, 返回目标]
  const DESTINATIONS = [
    ["task-center", "任务中心", "处理需要你决定的事项，跟踪正在执行的任务。", "左侧导航", "task-center", ""],
    ["project-launcher", "新建协作任务", "选定项目目录后，组长拆解目标、执行员完成任务、评审员检查成果。", "新建", "", ""],
    ["agent-tasks", "持久任务", "持久任务的状态、检查点与验证记录", "任务中心", "task-center", "task-center"],
    ["evidence", "查找任务成果", "跨任务查找交付文件、版本与验证记录", "高级查找", "", ""],
    ["owobot-history", "协作任务记录", "按目录找到 OwOBot 任务，打开会话查看执行与交付。", "OwOBot", "owobot", "owobot"],
    ["project-history", "旧版团队记录", "查看此前创建的团队运行与交付。", "协作任务记录", "owobot", "owobot-history"],
    ["team", "共享技能", "评审、导入与导出团队技能包", "设置 · 插件与技能", "settings", "settings:plugins"],
    ["fleet", "设备管理", "查看和管理协作设备", "设置 · 高级", "settings", "settings:advanced"],
    ["goal", "项目目标", "维护持久目标与执行计划", "项目菜单", "", "home"],
    ["notes", "项目笔记", "整理 Markdown 文档与项目资料", "项目菜单", "", "home"],
    ["permissions", "工具与权限", "默认策略、已授权范围与审批记录", "设置", "settings", "settings:permissions"],
    ["plugin-market", "插件与技能", "安装和管理能力扩展", "设置", "settings", "settings:plugins"],
    ["command", "工具命令", "按需使用的高级操作入口", "设置 · 高级", "settings", "settings:advanced"],
    ["eval", "模型评测", "检查模型能力与护栏", "设置 · 高级", "settings", "settings:advanced"],
    ["product-eval", "单人 / 团队对比", "区分参考回放与真实模型评测", "设置 · 高级", "settings", "settings:advanced"],
    ["observability", "运行指标", "资源、用量与服务指标", "设置 · 帮助与诊断", "settings", "settings:diagnostics"],
    ["diagnostics-ledger", "诊断记录", "核心连接与调用记录", "设置 · 帮助与诊断", "settings", "settings:diagnostics"],
    ["capabilities", "能力与成熟度", "已登记的能力和使用边界", "设置 · 帮助与诊断", "settings", "settings:diagnostics"],
    ["memory", "记忆管理", "检索时间线与关联信息", "设置 · 个性化", "settings", "settings:personalization"],
    ["about", "帮助与关于", "产品说明和使用指南", "设置 · 帮助与诊断", "settings", "settings:diagnostics"],
    ["owobot", "OwOBot", "普通聊天，也可为项目目录发起协作", "左侧导航", "owobot", ""],
    ["automations", "定时任务", "创建提醒与定期执行任务", "左侧导航", "automations", ""],
    ["custom-workflows", "工作流", "查看、校验、运行和编辑项目工作流", "左侧导航", "custom-workflows", ""],
    ["flow-studio", "流程画布", "编辑节点、配置输入输出并查看实时运行状态", "工作流", "custom-workflows", "custom-workflows"],
    ["playbook", "任务剧本", "按剧本推进并记录每一步的进度", "任务编排", null, null],
    ["sharedcore", "SharedCore", "多 Agent 共享上下文、任务依赖与运行事件", "任务编排", null, null],
  ];
  const entries = Object.freeze(DESTINATIONS.map(([id, title, description, group, rail, parent]) =>
    Object.freeze({ id, title, description, group, rail: rail || null, parent: parent || null })));
  // 旧路由：项目概览与待我处理都并入任务中心；旧链接仍能落到新位置。
  const ALIASES = Object.freeze({ home: "task-center", "action-center": "task-center" });
  // 旧权限链接进入设置的对应分类；设置里的入口再打开具体页面。
  const SETTINGS_REDIRECTS = Object.freeze({ permissions: "permissions" });
  const SETTINGS_CATEGORIES = Object.freeze({
    permissions: "工具与权限", plugins: "插件与技能", advanced: "高级",
    diagnostics: "帮助与诊断", personalization: "个性化",
  });

  function canonical(id) {
    const key = String(id || "").replace(/^#/, "").trim();
    return Object.prototype.hasOwnProperty.call(ALIASES, key) ? ALIASES[key] : key;
  }
  function find(id) {
    const key = canonical(id);
    return entries.find(item => item.id === key) || null;
  }
  /**
   * 路由解析：旧 ID 先映射到新目的地；direct=true 时跳过设置分类重定向
   * （设置页里的入口用它打开具体页面）。
   */
  function resolve(id, options) {
    const raw = String(id || "").replace(/^#/, "").trim();
    if (!raw) return null;
    const key = canonical(raw);
    const direct = Boolean(options && options.direct);
    if (!direct && Object.prototype.hasOwnProperty.call(SETTINGS_REDIRECTS, key)) {
      return { kind: "settings", tab: SETTINGS_REDIRECTS[key], id: key, legacy: true };
    }
    return { kind: "panel", id: key, legacy: raw !== key };
  }
  function parentOf(id) {
    const entry = find(id);
    if (!entry || !entry.parent) return null;
    if (entry.parent.startsWith("settings:")) {
      const tab = entry.parent.slice("settings:".length);
      return { kind: "settings", tab, label: "设置 · " + (SETTINGS_CATEGORIES[tab] || "设置") };
    }
    if (entry.parent === "owobot") return { kind: "owobot", label: "OwOBot" };
    if (entry.parent === "home") return { kind: "home", label: "首页" };
    const parent = find(entry.parent);
    return parent ? { kind: "panel", id: parent.id, label: parent.title } : null;
  }
  function railFor(id) {
    const entry = find(id);
    return entry ? entry.rail : null;
  }
  function search(query, available) {
    const q = String(query || "").trim().toLowerCase();
    return entries.filter(item => (!available || available.includes(item.id)) &&
      (!q || [item.id, item.title, item.description, item.group].join(" ").toLowerCase().includes(q)));
  }
  function legacyRoutes() { return Object.keys(ALIASES); }
  root.OwoWorkbenchNavigation = Object.freeze({
    entries, find, resolve, parentOf, railFor, search, canonical, legacyRoutes,
    aliases: ALIASES, settingsRedirects: SETTINGS_REDIRECTS, settingsCategories: SETTINGS_CATEGORIES,
  });
  if (typeof module !== "undefined" && module.exports) module.exports = root.OwoWorkbenchNavigation;
})(typeof window !== "undefined" ? window : globalThis);
