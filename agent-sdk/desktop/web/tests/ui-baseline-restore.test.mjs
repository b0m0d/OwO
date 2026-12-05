import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const BASELINE_HASH = "34794e3d983aa907ed4ee515a3d732ccc319250598cbf896569a3305bb4ea2bf";
const CURRENT_PREFIX_HASH = "5cfd5691d8c1b492c4529aebbb1db38bda04f8fe9ccd83a0affda27e306fd5fb";
// 2026-11-11 对齐 ChatGPT/Codex 参考的增量：标题栏前进/后退、输入框下上下文托盘、
// codex-align.css 精修层。主结构（侧栏/欢迎区/输入框 id 与 data-*）不变。
const ALIGN_PREFIX_HASH = "76904da89f3a20eedbaf3a2e92b1bb478e10baa794a5216585bbfb202b187e70";
// 2026-11-13 品牌清理：单一工作区 owo 横标、紧凑模型选择器，保留原有按钮与工作区状态节点。
// 2026-11-13 提示词优化：输入框工具栏新增闪电按钮，子代理任务框加同款角标；主结构不变。
// 2026-11-13 侧栏：owo 静态化、顶部工作区下拉、独立置顶区；主结构不变。
// 2026-11-13 增强提示词：✨ 改为点击直接回填，工具栏去独立推理 chip、改 data-tip 悬浮说明；主结构不变。
const BRAND_PREFIX_HASH = "bb42cc716c4bafbddbd17966458103cee38005ea358e47c7086b1ccf1a40a1b5";
// 2026-11-14 提示词增强：设置「配置」页新增「提示词增强模型」一行
// （跟随当前模型 / 指定云端 / 指定本地）；主结构（侧栏/欢迎区/输入框 id 与 data-*）不变。
const ENHANCE_MODEL_PREFIX_HASH = "105e9f105b09e7b7a8adf8e6fd71755bb2fa81efa1b6ae9c1e1ba9c0a202c75a";
// 2026-11-15 composer 托盘：运行环境下拉（本地 / 云端 / 工作树 / SSH / WSL），
// 项目选择改为搜索 + 新建 + 项目列表；主结构（侧栏/欢迎区/输入框 id 与 data-*）不变。
const ENV_TRAY_PREFIX_HASH = "fe37c03c84cb3cf5957630b119601138960fd08add7ea86717f2dede48db7d14";
// 2026-11-15 侧栏：去掉顶部「当前工作区」下拉，工作区入口统一走 composer 托盘；
// 置顶区与项目区左对齐。主结构（品牌/新建对话/会话列表）不变。
const CODE_SIDEBAR_PREFIX_HASH = "ff928b316582c870e82a8c3d1c067a20c9056d6aaf854af60547458207dac918";
// 这些哈希都对应同一套冻结结构/样式：后者只多了 2026-11-02 的 logo 与
// UI 精修增量（单独 CSS 文件、不改主结构）。哈希是回退保险，不是禁止增量。
const ALLOWED_PREFIX_HASHES = new Set([
  "962b266fe64e1edc1e72aec5bfc6545cd920157e2b3ecff5eb6551859d93c0c0", // Custom model settings copy and expanded management section.
  "1785eaefc61cdb7eb63a16805adea2f71c13f8ca89a56e5f5317d8b91b11f0b6", // Image capability settings copy only.
  "d1a8fd5de18ccbcbe011bd44f023495c1748504351c8f55b99e3a54484e940a2", // 手机控制设置，不改变欢迎页或输入框。
  "7c603707322a118aebd6aaa26747420f5a0f18f0f868dae3bd805eadf21a4780", // 用量设置改为 7/30 天并说明本机数据来源。
  "5819e36c42ca0f20335cf2207f4b5b300f10ca6ec79d535d85e4ed04fc67da99", // 用量区的试用按钮使用固定 ID。
  "b896d6d368369c26da2a78b615530bc4f42c78c80035359c6cc29143d329bc4b", // 用量区包含按模型汇总。
  "336d992c1181df1dda529d43a06fd2ebd0532b09ca1f3663dcc4d22e3491a76f", // 试用状态和计费时段位于设置正文。
  "a149a1f4fe1163b86775bffa4064ae8457addd0f8caef09729a1d86acbb2f3d9", // 积分与本机用量设置面板。
  "3679d4174e90b1864688024b1e010b9019503cf600546e1de14753531ce79ef0", // Text-only brand and the authenticated account card.
  "c803e3d036e425f206ded273ebb787e560c9a2a7ae4bf6f3c6dda9a3a9f38409", // Restore the welcome composer before the first turn.
  "b8c73291b98f0f9a1a1eb45c6d37f6ab85cf20830819323e6d31a136ec35ec92", // OwOBot shares the workbench title bar and navigation.
  "6a1e2be74d38d6bec4250d69ac106d4cf2d7c9e3b74684a835bf63720f961847", // Flow Studio header and composer controls.
  "3e2ec7ef66837ed786787f517a28e812dac19c2f048d9aa7c5c5cf46db07b766", // WorkBuddy 风格输入面板与上下文托盘。
  BASELINE_HASH,
  CURRENT_PREFIX_HASH,
  ALIGN_PREFIX_HASH,
  BRAND_PREFIX_HASH,
  ENHANCE_MODEL_PREFIX_HASH,
  ENV_TRAY_PREFIX_HASH,
  CODE_SIDEBAR_PREFIX_HASH,
  "21e7103d43b564d1d8849770733fad9661358ce5c4acf822c7bbd5fee34e850a",
  // 2026-11-20 OwOBot 模式：菜单栏新增「返回工作台」按钮。
  "289db7870e72df37ebaf74429361b0b87564ba239a63a9d4197bc71d733697e0",
  // 对话与工作区分别导航，精简会话头和输入栏。
  "7664dbf7a6feb2fa0cc5b75a225becf8402f3a7a9ddc1a2980c4b4c54fc3af76",
  // 会话顶部采用带操作菜单的标题，首页仍有模式入口。
  "5f839c4f1554af7312ab3b5049f4810cb97618371213150a9bae76fb9d651961",
  // 2026-11-22 任务中心：四宫格改为任务中心（含角标），工作台二级导航移除，
  // 设置新增工具与权限、插件与技能、帮助与诊断、高级分类；欢迎区与输入框结构不变。
  "553a74443651ddaa69df56af609eb001795158c4852dd2d111df3bb5c1a3acfe",
  // 2026-11-28 设置导航分组与模型配置列表。
  "a9db82134faf17e4d550af33221cdf5f62426325e8d35093ab7f16563ad60bef",
]);
test("welcome, rail, top bar and composer keep the a01b1bf1 visual baseline", () => {
  const html = read("index.html");
  const rawPrefix = html.slice(0, html.indexOf('  <aside id="right"'));
  const prefix = rawPrefix.replace('  <link rel="stylesheet" href="task-details.css?v=20261101-restore">\n', '');
  const hash = createHash("sha256").update(prefix).digest("hex");
  assert.ok(ALLOWED_PREFIX_HASHES.has(hash), `unexpected frozen home prefix hash: ${hash}`);
  assert.doesNotMatch(prefix, /agent-workspace\.css|task-navigation|composerOptions|taskListHeading/);
  if (hash === CURRENT_PREFIX_HASH || hash === ALIGN_PREFIX_HASH) {
    assert.match(rawPrefix, /brand-logo\.css/);
    assert.match(rawPrefix, /ui-refine\.css/);
    assert.equal(rawPrefix.includes('src="assets/owo-logo-64.png?v=20261102-transparent"'), false);
  }
  if (hash === ALIGN_PREFIX_HASH || hash === BRAND_PREFIX_HASH) {
    assert.match(rawPrefix, /codex-align\.css/);
    assert.match(rawPrefix, /id="navBackBtn"/);
    assert.match(rawPrefix, /id="navForwardBtn"/);
    assert.match(rawPrefix, /id="composerContextTray"/);
  }
});
test("retained task classification separates real running and waiting tasks outside the welcome page", () => {
  const root = {};
  runInNewContext(read("core/task-workbench.js"), root);
  const filter = (sessions, value, facts) => sessions.filter(item => root.OwoTaskWorkbench.matches(item, value, facts));
  const sessions = [{id:"run",facts:{outcome:"running"}},{id:"wait"},{id:"history"},{id:"chat",mode:"chat"}];
  const facts = {approvals:[{sessionId:"wait"}]};
  assert.deepEqual(Array.from(filter(sessions,"",facts), s=>s.id), ["run","wait","history","chat"]);
  assert.deepEqual(Array.from(filter(sessions,"running",facts), s=>s.id), ["run"]);
  assert.deepEqual(Array.from(filter(sessions,"waiting",facts), s=>s.id), ["wait"]);
  assert.deepEqual(Array.from(filter(sessions,"history",facts), s=>s.id), ["history"]);
  assert.deepEqual(Array.from(filter(sessions,"chat",facts), s=>s.id), ["chat"]);
});

test("task center project filter changes neither source sessions nor requests and is inert after leaving the page", async () => {
  const root = {};
  for (const file of ["core/local-time.js", "core/task-workbench.js", "core/task-center-store.js", "panels/task-center.panel.js"]) runInNewContext(read(file), root);
  const sessions = [
    {id:"a",title:"OwO task",mode:"agent",workspace:"D:\\OwO",active_turn_id:"t1"},
    {id:"b",title:"Other task",mode:"agent",workspace:"E:/other",active_turn_id:"t2"},
  ];
  let requests = 0;
  const store = root.OwoTaskCenterStore.createTaskCenterStore({ workbench: root.OwoTaskWorkbench, taskApi: { list: async () => ({ tasks: [] }) },
    get: async path => { requests++; return path === "/approvals/pending" ? { pending: [] } : path === "/human/inbox" ? { items: [] } : { teams: [] }; },
    facts: () => ({ sessions }) });
  await store.refresh();
  const listeners = {};
  const host = { innerHTML:"", scrollTop:0, setAttribute(){}, querySelector:()=>null, querySelectorAll:()=>[], contains:()=>true,
    addEventListener:(k,f)=>{listeners[k]=f;}, removeEventListener:(k,f)=>{if(listeners[k]===f)delete listeners[k];} };
  const panel = root.OwoPanels["task-center"];
  panel._test.reset();
  await panel.mount(host, { taskCenter: store, esc: String });
  assert.match(host.innerHTML, /OwO task/); assert.match(host.innerHTML, /Other task/);
  const before = requests, change = listeners.change;
  const key = root.OwoTaskWorkbench.projectKey("E:/other");
  change({ target: { hasAttribute: name => name === "data-tc-project", value: key } });
  assert.doesNotMatch(host.innerHTML, /OwO task/); assert.match(host.innerHTML, /Other task/);
  assert.equal(requests, before); assert.equal(sessions.length, 2); assert.equal(sessions[0].title, "OwO task");
  const filtered = host.innerHTML;
  panel.dispose();
  change({ target: { hasAttribute: () => true, value: "" } });
  assert.equal(host.innerHTML, filtered);
  assert.equal(listeners.change, undefined);
  panel._test.reset();
});
