// Account-authenticated tool inference only. No tool executes on this service.
import { hostedModelId, readUsageResponse } from "./hosted-completion.mjs";

export const MAX_WORK_BODY = 128 * 1024;
const MAX_OUTPUT = 4096;
const EVENT = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-(?:[1-9]|1[0-2])$/i;
const NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const CALL_ID = /^[a-zA-Z0-9_.:-]{1,200}$/;
const only = (x, keys) => x && typeof x === "object" && !Array.isArray(x) && Object.keys(x).every(key => keys.includes(key));
const fail = (status, error) => ({ status, body: { error } });

function toolCall(call) {
  if (!only(call, ["id", "type", "function"]) || typeof call.id !== "string" || !CALL_ID.test(call.id) ||
      call.type !== "function" || !only(call.function, ["name", "arguments"]) ||
      typeof call.function.name !== "string" || !NAME.test(call.function.name) ||
      typeof call.function.arguments !== "string" || call.function.arguments.length > 32 * 1024) return false;
  try { const args = JSON.parse(call.function.arguments); return args !== null && typeof args === "object" && !Array.isArray(args); }
  catch { return false; }
}

function validTool(tool) {
  return only(tool, ["type", "function"]) && tool.type === "function" &&
    only(tool.function, ["name", "description", "parameters"]) &&
    typeof tool.function.name === "string" && NAME.test(tool.function.name) &&
    typeof tool.function.description === "string" && tool.function.description.length <= 8192 &&
    tool.function.parameters?.type === "object";
}

export function validWorkTranscript(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 256) return false;
  let user = false;
  const pending = new Set();
  for (const m of messages) {
    if (!only(m, ["role", "content", "tool_calls", "tool_call_id"])) return false;
    if (pending.size && m.role !== "tool") return false;
    switch (m.role) {
      case "system":
        if (!only(m, ["role", "content"]) || typeof m.content !== "string") return false;
        break;
      case "user":
        if (!only(m, ["role", "content"]) || typeof m.content !== "string") return false;
        user = true;
        break;
      case "assistant":
        if (!user || !only(m, ["role", "content", "tool_calls"])) return false;
        if (m.tool_calls === undefined) {
          if (typeof m.content !== "string") return false;
        } else {
          if ((m.content != null && typeof m.content !== "string") ||
              !Array.isArray(m.tool_calls) || !m.tool_calls.length || m.tool_calls.length > 16) return false;
          for (const call of m.tool_calls) {
            if (!toolCall(call) || pending.has(call.id)) return false;
            pending.add(call.id);
          }
        }
        break;
      case "tool":
        if (!only(m, ["role", "content", "tool_call_id"]) ||
            typeof m.content !== "string" || !pending.delete(m.tool_call_id)) return false;
        break;
      default:
        return false;
    }
  }
  return user && !pending.size && ["user", "tool", "system"].includes(messages.at(-1).role);
}

export async function hostedWorkCompletion({ store, account, eventId, input, upstream }) {
  if (account.trial.status !== "active") return fail(403, "active_trial_required");
  if (typeof eventId !== "string" || !EVENT.test(eventId)) return fail(400, "idempotency_key_required");
  const { model, messages, tools, stream } = input;
  const upstreamModel = hostedModelId(model);
  if (!upstreamModel) return fail(400, "unsupported_hosted_model");
  if (!only(input, ["model", "messages", "tools", "stream"]) || stream !== false ||
      !Array.isArray(tools) || tools.length > 96 || !tools.every(validTool) ||
      !validWorkTranscript(messages)) return fail(400, "unsupported_hosted_work_request");
  const allowedNames = new Set(tools.map(tool => tool.function.name));
  if (allowedNames.size !== tools.length) return fail(400, "unsupported_hosted_work_request");
  const inputBytes = Buffer.byteLength(JSON.stringify(input));
  if (inputBytes > MAX_WORK_BODY) return fail(413, "hosted_work_context_too_large");
  // Budget the UTF-8 wire size plus provider framing. Unknown outcomes retain the
  // reservation until expiry; duplicate IDs never contact the provider twice.
  const identity = { account_id: account.account_id, event_id: "hosted-work:" + eventId };
  const authorization = store.authorizeCreditUsage({
    ...identity, model, max_prompt_tokens: inputBytes + 8192, max_completion_tokens: MAX_OUTPUT,
  });
  if (authorization.error === "quota_exceeded") return { status: 402, body: authorization };
  if (authorization.error || authorization.duplicate) return fail(409, "request_already_started");
  const ref = { ...identity, authorization_id: authorization.authorization_id };
  let result;
  try {
    const response = await upstream({
      model: upstreamModel, messages, max_completion_tokens: MAX_OUTPUT, stream: false,
      thinking: { type: "disabled" }, store: false, ...(tools.length ? { tools } : {}),
    }, { work: true });
    if (!response.ok) {
      await response.body?.cancel();
      if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
        store.recordCreditUsage({ ...ref, outcome: "released" });
      }
      return fail(502, "upstream_rejected");
    }
    result = await readUsageResponse(response);
  } catch {
    return fail(502, "upstream_unavailable");
  }
  const u = result?.usage;
  const prompt = u?.prompt_tokens;
  const output = u?.completion_tokens;
  const cached = u?.prompt_tokens_details?.cached_tokens ?? 0;
  if (![prompt, output, cached].every(n => Number.isSafeInteger(n) && n >= 0) || !prompt || cached > prompt) {
    return fail(502, "provider_usage_invalid");
  }
  // Charge actual validated usage even when the completion's structure is unusable.
  const receipt = store.recordCreditUsage({
    ...ref, prompt_tokens: prompt, completion_tokens: output, cached_prompt_tokens: cached,
  });
  if (receipt.error) return fail(502, "settlement_failed");
  const choice = Array.isArray(result.choices) && result.choices.length === 1 ? result.choices[0] : null;
  const m = choice?.message;
  const base = { id: "work-" + eventId, model, owo_credits: receipt.credits,
    usage: { prompt_tokens: prompt, completion_tokens: output, total_tokens: prompt + output,
      prompt_tokens_details: { cached_tokens: cached } } };
  const calls = m?.tool_calls;
  let issue;
  if (choice?.finish_reason === "length") {
    issue = "hosted_work_output_limit";
  } else if (m?.role !== "assistant" || (calls !== undefined && calls !== null &&
      (choice.finish_reason !== "tool_calls" || !Array.isArray(calls) || !calls.length || calls.length > 16 ||
       !calls.every(call => toolCall(call) && allowedNames.has(call.function.name)) ||
       new Set(calls.map(call => call.id)).size !== calls.length)) ||
      ((calls === undefined || calls === null) && (choice.finish_reason !== "stop" ||
       typeof m.content !== "string" || !m.content.trim()))) {
    issue = "hosted_work_reply_invalid";
  }
  if (issue) return { status: 502, body: { ...base, error: issue } };
  const message = Array.isArray(calls)
    ? { role: "assistant", tool_calls: calls } : { role: "assistant", content: m.content };
  return { status: 200, body: { ...base, choices: [{ index: 0, message, finish_reason: choice.finish_reason }] } };
}
