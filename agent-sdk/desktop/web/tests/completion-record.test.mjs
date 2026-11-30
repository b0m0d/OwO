import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import "../core/completion-record.js";
import "../core/turn-sse.js";

const api = globalThis.OwoCompletionRecord;

test("completion evidence summary keeps host decision and candidate binding visible", () => {
  const result = api.summarize({
    status: "accepted",
    task_id: "task-1",
    attempt_id: "attempt-2",
    evidence_receipt_ids: ["workspace-accepted", "validation-accepted"],
    candidate_version_sha256: "0123456789abcdef0123456789abcdef",
  });
  assert.equal(result.status, "验收通过");
  assert.match(result.compact, /回执 2 项/);
  assert.match(result.compact, /候选 0123456789ab…/);
  assert.deepEqual(result.details, [
    ["任务", "task-1"],
    ["尝试", "attempt-2"],
    ["验收回执", "workspace-accepted、validation-accepted"],
    ["候选 SHA-256", "0123456789abcdef0123456789abcdef"],
  ]);
});

test("missing durable record stays absent and malformed receipt entries are ignored", () => {
  assert.equal(api.summarize(null), null);
  assert.equal(api.summarize(undefined), null);
  const result = api.summarize({ status: "unknown", evidence_receipt_ids: ["id", 3, null] });
  assert.equal(result.status, "状态未知");
  assert.equal(result.compact, "完成记录：状态未知 · 回执 1 项");
  assert.deepEqual(result.details, [["验收回执", "id"]]);
});


test("expanded receipt details stay bounded while preserving the total count", () => {
  const receipts = Array.from({ length: 12 }, (_, index) => `receipt-${index}`);
  const result = api.summarize({ status: "accepted", evidence_receipt_ids: receipts });
  assert.match(result.compact, /回执 12 项/);
  assert.match(result.details[0][1], /等 12 项/);
  assert.equal((result.details[0][1].match(/receipt-/g) || []).length, 8);
});

test("turn duration uses only recorded milliseconds", () => {
  assert.equal(api.formatTurnDuration(400), "不到 1 秒");
  assert.equal(api.formatTurnDuration(228900), "3 分钟 48 秒");
  assert.equal(api.formatTurnDuration(3720000), "1 小时 2 分钟");
  for (const missing of [null, undefined, Infinity, -1, "5000"]) {
    assert.equal(api.formatTurnDuration(missing), "");
  }
});

test("historical duration is rendered only on the matching final reply", async () => {
  const domain = readFileSync(new URL("../app-domain.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const source = domain.match(/async function restoreHistoricalTurnDuration\(id, node, text, facts\) \{[\s\S]*?\n\}/)[0];
  const rendered = [];
  const receipt = { duration_ms: 228000 };
  const node = { isConnected: true };
  const restore = runInNewContext(source + "\nrestoreHistoricalTurnDuration;", {
    window: { OwoCompletionRecord: api, OwoTurnSse: globalThis.OwoTurnSse },
    state: { sessionId: "visible-session" },
    api: async path => {
      assert.equal(path, "/session/old-session/turn/events?turn_id=turn-one&after_seq=10&limit=16");
      return { events: [{ turn_id: "turn-one", seq: 25, payload: { type: "final", text: "留存的回答" } }] };
    },
    attachTurnDuration: (target, stats) => rendered.push({ target, stats }),
    followScroll: () => rendered.push("scroll"),
  });
  const facts = { outcome: "completed", turnId: "turn-one", stats: receipt,
    terminal: { seq: 26, payload: { type: "turn_stats" } } };
  await restore("old-session", node, "其他回合", facts);
  await restore("old-session", { isConnected: false }, "留存的回答", facts);
  await restore("old-session", node, "留存的回答", facts);
  assert.deepEqual(rendered, [{ target: node, stats: receipt }]);
});
