import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const navigation = require("../core/workbench-navigation.js");
const domain = require("../permissions/permissions.domain.js");

test("panel titles remain unique and the workbench search matches its groups", () => {
  const ids = navigation.entries.map(item => item.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(new Set(navigation.entries.map(item => item.title)).size, ids.length);
  assert.deepEqual(navigation.search("权限").map(item => item.id), ["permissions"]);
  assert.deepEqual(navigation.search("设置 · 高级").map(item => item.id), ["fleet", "command", "eval", "product-eval"]);
  assert.equal(navigation.search("project", ["notes"]).length, 0);
  assert.equal(navigation.find("missing"), null);
  assert.equal(navigation.find("action-center").id, "task-center");
  assert.equal(navigation.railFor("flow-studio"), "custom-workflows");
  assert.deepEqual(navigation.parentOf("flow-studio"), { kind: "panel", id: "custom-workflows", label: "工作流" });
});

test("effective permissions initialize the draft without inventing defaults", () => {
  const overview = { dimensions: [
    { key: "filesystem", effective: "workspace_read" },
    { key: "command", effective: "deny" },
    { key: "network", effective: "allowlisted" },
    { key: "persistence", effective: "once" },
  ] };
  const draft = domain.draftFromOverview(overview);
  assert.deepEqual(draft, { filesystem: "workspace_read", command: "deny", network: "allowlisted", persistence: "once", scopes: [] });
  assert.deepEqual(domain.changesFromDraft(draft, draft), []);
  assert.deepEqual(domain.changesFromDraft({ ...draft, network: "deny" }, draft), ["network"]);
  assert.equal(domain.draftFromOverview({}).filesystem, "");
});

test("controller preserves server effective network value until the user edits it", async () => {
  const window = { OwoPermissionsDomain: domain, setTimeout, clearTimeout };
  runInNewContext(read("permissions/permissions.controller.js"), { window, Date, Map, Set, Promise, JSON });
  const controller = window.OwoPermissionsController.create({ domain, api: { overview: async () => ({
    profile: "workspace", spec: null,
    dimensions: ["filesystem", "command", "network", "persistence"].map((key, i) =>
      ({ key, effective: ["workspace_write", "allowlisted", "allowlisted", "task"][i] })),
  }) } });
  await controller.load();
  assert.equal(controller.snapshot().draft.network, "allowlisted");
  assert.equal(controller.snapshot().changedFields.length, 0);
  controller.setDimension("network", "deny");
  assert.deepEqual(Array.from(controller.snapshot().changedFields), ["network"]);
  controller.dispose();
});

test("tool names and old browser full/auto preferences cannot auto approve", () => {
  const source = read("app-domain.js");
  const start = source.indexOf("function showApproval(payload)");
  const end = source.indexOf("\n// 自动放行记录", start);
  assert.ok(start >= 0 && end > start);
  let rendered = 0;
  const approvals = new Map(), sends = [];
  const sandbox = { state: { sessionId: "s", pendingApprovals: approvals }, writeTargetSid: "s", approvalQueueRevision: 0,
    Date, getAccessMode: () => "full", SAFE_TOOL_PATTERN: /read|diff|view/,
    queueAutoAllowed: tool => sends.push(tool), respondApproval: id => sends.push(id),
    renderApprovals: () => rendered++ };
  runInNewContext(source.slice(start, end) + "\nthis.show=showApproval;", sandbox);
  for (const tool of ["apply_diff", "preview_write", "spreadsheet", "find_and_replace", "read_file"]) {
    sandbox.show({ request_id: tool, tool, level: tool === "read_file" ? "read" : "write" });
  }
  assert.equal(approvals.size, 5);
  assert.equal(rendered, 5);
  assert.deepEqual(sends, []);
});

test("host telemetry supplies last model; missing metrics remain unknown", () => {
  const context = {};
  runInNewContext(read("core/completion-record.js"), context);
  const api = context.OwoCompletionRecord;
  assert.equal(api.fromTurnStats({ model: "picker-default" }).lastExecutionModel, "");
  assert.equal(api.fromTurnStats({ model_calls: [{ model: "first" }, { model: "actual" }] }).lastExecutionModel, "actual");
  assert.equal(api.fromTurnStats({ completion_status: "accepted" }).lastCompletionRecord, null);
});

test("answer completion and host acceptance are different visible states", () => {
  const window = {};
  runInNewContext(read("views/status-bar.view.js"), { window });
  const facts = value => window.OwoStatusBar.computeFacts(value, null);
  assert.equal(facts({ lastTurnOutcome: "completed" })[4].text, "回答完成 · 未验证");
  assert.equal(facts({ lastTurnOutcome: "completed", lastCompletionStatus: "accepted" })[4].text, "回答完成 · 未验证");
  assert.equal(facts({ lastTurnOutcome: "completed", lastCompletionRecord: { status: "accepted", evidence_receipt_ids: ["receipt"] } })[4].text, "验收通过");
  const selected = facts({ selectedModel: "next", lastExecutionModel: "previous", settings: { model: "default" } })[2];
  assert.equal(selected.text, "next");
  assert.match(selected.secondary, /previous/);
  assert.match(selected.detail, /default/);
  assert.match(facts({ selectedModel: "next" })[2].secondary, /未知/);
});

test("usage formatting distinguishes missing usage from a measured zero", () => {
  const source = read("app.js");
  const start = source.indexOf("function formatCount(value)");
  const end = source.indexOf("\nasync function refreshUsage()", start);
  const context = {};
  runInNewContext(source.slice(start, end) + "\nthis.format=formatCount;", context);
  assert.equal(context.format(null), "未知");
  assert.equal(context.format(undefined), "未知");
  assert.equal(context.format("bad"), "未知");
  assert.equal(context.format(0), "0");
  assert.equal(context.format(125), "125");
});

test("wizard stages retain all seven original sections in three steps", () => {
  const launcher = require("../panels/project-launcher.panel.js")._test;
  assert.ok(launcher);
  assert.deepEqual(Array.from({ length: 7 }, (_, i) => launcher.wizardStage(i)), [1, 2, 2, 2, 2, 3, 3]);
  const html = launcher.resultHtml({ team_id: "created", strategy_decision: { mode: "single", reasons: ["coupled <steps>"] } });
  assert.match(html, /single/);
  assert.match(html, /coupled &lt;steps&gt;/);
});

test("absent provider usage cannot be rendered as an aggregate zero", () => {
  const context = {};
  runInNewContext(read("core/completion-record.js"), context);
  const api = context.OwoCompletionRecord;
  const unknown = api.usageFromTurnStats({ total_tokens: 0, model_calls: [{ usage: null }] });
  assert.equal(unknown.text, "用量未知");
  const partial = api.usageFromTurnStats({ model_calls: [{ usage: { total_tokens: 0 } }, { usage: null }] });
  assert.equal(partial.known, 1);
  assert.equal(partial.total, 2);
  assert.match(partial.text, /0 Tokens/);
  assert.match(partial.text, /1\/2/);
});
test("a default zero cost with missing prices is unknown, not free", () => {
  const source = read("app.js"), start = source.indexOf("function formatUsageCost(data)"), end = source.indexOf("\nasync function refreshUsage()", start);
  const context = {};
  runInNewContext(source.slice(start, end) + "\nthis.format=formatUsageCost;", context);
  assert.match(context.format({ cost_usd: 0, budget: { input_price_per_mtok: 0, output_price_per_mtok: 0 } }), /未知/);
  assert.equal(context.format({ cost_usd: 0, budget: { input_price_per_mtok: 1, output_price_per_mtok: 1 } }), "$0.0000");
});

test("mature-workflow slash commands map to settings and keep work review in the inspector", async () => {
  const app = read("app.js");
  const source = app.slice(app.indexOf("function openModelSettings()"), app.indexOf("function runSlashCommand("));
  const calls = [];
  const context = {
    state: { sessionId: "s-1" },
    currentSessionMode: () => "agent",
    document: { body: { classList: { contains: () => false } } },
    setSettingsPageVisible: value => calls.push(["settings", value]),
    setSettingsTab: value => calls.push(["tab", value]),
    refreshProviderImageInput: () => calls.push(["capabilities"]),
    setToolsVisible: value => calls.push(["tools", value]),
    showToast: (...args) => calls.push(["toast", ...args]),
    setTaskDetailsVisible: value => calls.push(["inspector", value]),
    selectInspectorTab: (...args) => calls.push(["inspector-tab", ...args]),
    refreshDiff: async id => calls.push(["diff", id]),
    openPanelById: id => { calls.push(["panel", id]); return id === "evidence"; },
    openEvidence: request => { calls.push(["evidence", JSON.parse(JSON.stringify(request))]); return true; },
  };
  runInNewContext(source + "\nthis.commands={openModelSettings,openSessionDiff,openSessionReview};", context);
  const commands = context.commands;
  commands.openModelSettings();
  await Promise.resolve();
  commands.openSessionDiff();
  commands.openSessionReview();
  await Promise.resolve();
  assert.deepEqual(calls, [
    ["settings", true], ["tab", "models"], ["capabilities"],
    ["inspector", true], ["inspector-tab", "changes", true], ["diff", "s-1"],
    ["inspector", true], ["inspector-tab", "results", true],
  ]);
  const names = app.slice(app.indexOf("const SLASH_COMMANDS = ["), app.indexOf("let slashMatches"));
  for (const name of ["goal", "plan", "model", "diff", "review", "status", "compact"]) {
    assert.match(names, new RegExp('name: "' + name + '"'));
  }
  assert.doesNotMatch(names, /openPanelById\("diff"\)/);
});

test("/compact uses the session compaction route and refreshes the active session", async () => {
  const domain = read("app-domain.js");
  const start = domain.indexOf("async function compactCurrentSession()");
  const end = domain.indexOf("/// 重做：恢复最近一次回退掉的回合。", start);
  assert.ok(start >= 0 && end > start);
  const calls = [];
  const context = {
    state: { sessionId: "session/42" },
    currentTurn: () => false,
    api: async (path, options) => {
      calls.push(["api", path, options]);
      return { compacted: true, tokens_before: 120, tokens_after: 30 };
    },
    selectSession: async id => calls.push(["reload", id]),
    showToast: (...args) => calls.push(["toast", ...args]),
    addMessage: (...args) => calls.push(["message", ...args]),
    friendlyError: error => String(error),
  };
  runInNewContext(domain.slice(start, end) + "\nthis.compact=compactCurrentSession;", context);
  const result = await context.compact();
  assert.equal(result.compacted, true);
  const observed = JSON.parse(JSON.stringify(calls));
  assert.deepEqual(observed[0], ["api", "/session/session%2F42/compact", { method: "POST", body: "{}" }]);
  assert.deepEqual(observed.slice(1), [
    ["toast", "会话已压缩：120 → 30 tokens", "ok"],
    ["message", "system", "会话历史已压缩：120 → 30 tokens，摘要已保留在会话中。"],
    ["reload", "session/42"],
  ]);
});

test("reply usage deduplicates identical provider receipts and does not guess conflicts", () => {
  const context = {};
  runInNewContext(read("core/completion-record.js"), context);
  const usage = context.OwoCompletionRecord.usageFromTurnStats;
  const row = { request_id: "same", model: "m", usage: { total_tokens: 17, prompt_tokens: 13, completion_tokens: 4 } };
  assert.equal(usage({ model_calls: [row, row, { ...row, usage: null }] }).text, "17 Tokens");
  assert.equal(usage({ model_calls: [row] }).input, 13);
  const partial = usage({ model_calls: [row, { ...row, request_id: "missing", usage: null }] });
  assert.match(partial.text, /17 Tokens.*1\/2/);
  const conflict = usage({ model_calls: [row, { ...row, usage: { total_tokens: 18 } }] });
  assert.equal(conflict.text, "用量未知");
  assert.equal(usage({ total_tokens: 0 }).text, "用量未知");
});

test("Work usage totals distinct hosted receipts without counting BYOK", () => {
  const context = {};
  runInNewContext(read("core/completion-record.js"), context);
  const total = context.OwoCompletionRecord.hostedReceiptFromTurnStats;
  const call = (id, credits, cached) => ({ request_id: id, model: "flash", succeeded: true,
    hosted_credit_receipt: {centi_credits: credits, cached_prompt_tokens: cached} });
  const first = call("one", 4, 12);
  const second = { ...call("two", 6, 30), succeeded: false };
  const usage = total({model_calls: [first, first, second, {succeeded: true, model: "BYOK"}]});
  assert.equal(usage.centi_credits, 10);
  assert.equal(usage.cached_prompt_tokens, 42);
  assert.equal(total({model_calls: [first, call("one", 999, 12)]}).conflict, true);
  assert.equal(total({model_calls: [{succeeded: true, model: "BYOK"}]}), null);
});

test("reply footer shows measured tokens without requiring elapsed time or attaching twice", () => {
  const children = [];
  const bubble = {
    querySelector: selector => selector.includes(".turn-duration") ? children[0] : null,
    insertBefore: node => children.push(node),
  };
  const context = { window: {}, document: { createElement: tag => ({
    tag, children: [], append(...nodes) { this.children.push(...nodes); },
  }) } };
  runInNewContext(read("core/completion-record.js"), context);
  context.window.OwoCompletionRecord = context.OwoCompletionRecord;
  const source = read("app.js");
  runInNewContext(source.slice(source.indexOf("function attachTurnDuration("), source.indexOf("function attachAssistantMessageActions(")), context);
  const stats = { model_calls: [{ usage: { total_tokens: 317, prompt_tokens: 300, completion_tokens: 17 } }] };
  context.attachTurnDuration(bubble, stats);
  context.attachTurnDuration(bubble, stats);
  assert.equal(children.length, 1);
  assert.equal(children[0].children[0].textContent, "317 Tokens");
  assert.match(children[0].children[1].textContent, /输入 300 · 输出 17/);
  assert.match(children[0].children[1].textContent, /积分无可归属/);
  children.length = 0;
  context.attachTurnDuration(bubble, { model_calls: [{
    ...stats.model_calls[0], succeeded: true, hosted_credit_receipt: { centi_credits: 4, cached_prompt_tokens: 12, output_truncated: true },
  }] });
  assert.match(children[0].children[0].textContent, /317 Tokens.*OwO 积分扣除 0\.04/);
  assert.match(children[0].children[0].textContent, /输出达到上限，已保留部分回答/);
  assert.match(children[0].children[1].textContent, /缓存 12/);
  assert.doesNotMatch(children[0].children[1].textContent, /积分无可归属/);
  assert.match(read("app-domain.js"), /if \(message.assistant_turn_usage\) attachTurnDuration\(bubble, message.assistant_turn_usage\)/);
});

test("turn credits sum every unique hosted call and never guess conflicting receipts", () => {
  const context = {};
  runInNewContext(read("core/completion-record.js"), context);
  const receipt = context.OwoCompletionRecord.hostedReceiptFromTurnStats;
  const call = (id, cents, cached, succeeded = true) => ({
    model: "kimi-k3.1-pro", request_id: id, succeeded,
    usage: { total_tokens: 10, prompt_tokens: 6, completion_tokens: 4 },
    hosted_credit_receipt: { centi_credits: cents, cached_prompt_tokens: cached },
  });
  const total = receipt({ model_calls: [call("work-1", 4, 12), call("work-2", 6, 30), call("work-2", 6, 30)] });
  assert.equal(total.centi_credits, 10);
  assert.equal(total.cached_prompt_tokens, 42);
  assert.equal(total.calls, 2);
  assert.equal(total.conflict, undefined);
  // A failed call that already settled is real spend and must be counted.
  assert.equal(receipt({ model_calls: [call("work-1", 4, 12), call("work-2", 6, 30, false)] }).centi_credits, 10);
  // Conflicting receipts for one request, or a receipt without a request id, are never summed.
  assert.equal(receipt({ model_calls: [call("work-1", 4, 12), call("work-1", 9, 12)] }).conflict, true);
  assert.equal(receipt({ model_calls: [call("work-1", 4, 12), { ...call("", 6, 30) }] }).conflict, true);
  // A custom model has no hosted receipt: tokens only, no credit ledger entry.
  const custom = receipt({ model_calls: [{ model: "personal", request_id: "local-1", usage: { total_tokens: 10 } }] });
  assert.equal(custom, null);
});
