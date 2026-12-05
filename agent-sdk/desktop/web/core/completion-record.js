(function (root) {
  "use strict";
  const statusLabels = {
    response_complete: "回答完成",
    candidate: "候选待验收",
    accepted: "验收通过",
    unverified: "未验证",
    blocked: "存在阻断",
    aborted: "已取消",
  };
  const short = (value, limit) => Array.from(String(value || "")).slice(0, limit).join("");
  function summarize(record) {
    if (!record || typeof record !== "object") return null;
    const taskId = typeof record.task_id === "string" ? record.task_id : "";
    const attemptId = typeof record.attempt_id === "string" ? record.attempt_id : "";
    const receipts = Array.isArray(record.evidence_receipt_ids)
      ? record.evidence_receipt_ids.filter((id) => typeof id === "string" && id.length > 0)
      : [];
    const candidate = typeof record.candidate_version_sha256 === "string"
      ? record.candidate_version_sha256
      : "";
    const status = statusLabels[record.status] || "状态未知";
    const details = [];
    if (taskId) details.push(["任务", taskId]);
    if (attemptId) details.push(["尝试", attemptId]);
    const shownReceipts = receipts.slice(0, 8);
    const receiptText = shownReceipts.join("、") + (receipts.length > shownReceipts.length ? ` 等 ${receipts.length} 项` : "");
    details.push(["验收回执", receiptText || "无"]);
    if (candidate) details.push(["候选 SHA-256", candidate]);
    const compact = [
      `完成记录：${status}`,
      `回执 ${receipts.length} 项`,
      candidate ? `候选 ${short(candidate, 12)}…` : "",
    ].filter(Boolean).join(" · ");
    return { status, compact, details };
  }
  function fromTurnStats(stats) {
    const value = stats && typeof stats === "object" ? stats : {};
    const calls = Array.isArray(value.model_calls) ? value.model_calls : [];
    const reported = calls.filter(call => call && typeof call.model === "string" && call.model.trim());
    return { lastExecutionModel: reported.length ? reported[reported.length - 1].model.trim() : "",
      lastCompletionStatus: typeof value.completion_status === "string" ? value.completion_status : "",
      lastCompletionRecord: value.completion_record && typeof value.completion_record === "object" ? value.completion_record : null };
  }
  const tokens = new Intl.NumberFormat("zh-CN");
  const count = value => Number.isSafeInteger(value) && value >= 0;
  function usageFromTurnStats(stats) {
    const calls = Array.isArray(stats?.model_calls) ? stats.model_calls : [];
    const keyed = new Map();
    const unkeyed = [];
    for (const call of calls) {
      const id = typeof call?.request_id === "string" ? call.request_id.trim() : "";
      if (!id) { unkeyed.push(call); continue; }
      const key = JSON.stringify([call.model || "", id]);
      const usage = call.usage;
      if (!keyed.has(key)) { keyed.set(key, call); continue; }
      const previous = keyed.get(key);
      // Conflicting receipts cannot be counted as an exact request result.
      if (previous?.conflict) continue;
      if (count(usage?.total_tokens)) {
        if (!count(previous?.usage?.total_tokens)) keyed.set(key, call);
        else if (["total_tokens", "prompt_tokens", "completion_tokens"].some(
          field => previous.usage[field] !== usage[field],
        )) keyed.set(key, { conflict: true });
      }
    }
    const distinct = [...keyed.values(), ...unkeyed];
    const known = distinct.filter(call => count(call?.usage?.total_tokens));
    if (!known.length) return { text: "用量未知", known: 0, total: distinct.length };
    const exact = known.length === distinct.length;
    const sum = field => known.every(call => count(call.usage[field]))
      ? known.reduce((value, call) => value + call.usage[field], 0) : null;
    const total = sum("total_tokens");
    return {
      text: (exact ? "" : "已知 ") + tokens.format(total) + " Tokens"
        + (exact ? "" : " · 已计量 " + known.length + "/" + distinct.length),
      known: known.length,
      total: distinct.length,
      input: sum("prompt_tokens"),
      output: sum("completion_tokens"),
    };
  }
  function hostedReceiptFromTurnStats(stats) {
    const calls = Array.isArray(stats?.model_calls) ? stats.model_calls : [];
    const byId = new Map();
    const receipts = [];
    for (const call of calls) {
      const receipt = call?.hosted_credit_receipt;
      // A rejected tool reply can still carry an authoritative provider settlement.
      if (!receipt) continue;
      if (!count(receipt.centi_credits)) return { conflict: true };
      const id = typeof call.request_id === "string" ? call.request_id.trim() : "";
      if (!id) { receipts.push(receipt); continue; }
      const key = JSON.stringify([call.model || "", id]);
      if (!byId.has(key)) { byId.set(key, receipt); continue; }
      const previous = byId.get(key);
      if (previous && (previous.centi_credits !== receipt.centi_credits ||
          previous.cached_prompt_tokens !== receipt.cached_prompt_tokens ||
          Boolean(previous.output_truncated) !== Boolean(receipt.output_truncated))) {
        byId.set(key, null);
      }
    }
    if ([...byId.values()].includes(null)) return { conflict: true };
    receipts.push(...byId.values());
    if (!receipts.length) return null;
    if (receipts.length > 1 && receipts.length !== byId.size) return { conflict: true };
    const credits = receipts.reduce((sum, r) => sum + r.centi_credits, 0);
    if (!count(credits)) return { conflict: true };
    return {
      centi_credits: credits,
      calls: receipts.length,
      cached_prompt_tokens: receipts.every(r => count(r.cached_prompt_tokens))
        ? receipts.reduce((sum, r) => sum + r.cached_prompt_tokens, 0) : null,
      output_truncated: receipts.some(r => r.output_truncated === true),
    };
  }
  function formatTurnDuration(durationMs) {
    if (!Number.isFinite(durationMs) || durationMs < 0) return "";
    const seconds = Math.floor(durationMs / 1000);
    if (!seconds) return "不到 1 秒";
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    const remainder = seconds % 60;
    return [
      hours && `${hours} 小时`,
      minutes && `${minutes} 分钟`,
      remainder && `${remainder} 秒`,
    ].filter(Boolean).join(" ");
  }
  root.OwoCompletionRecord = Object.freeze({ summarize, fromTurnStats, usageFromTurnStats, hostedReceiptFromTurnStats, formatTurnDuration });
})(globalThis);
