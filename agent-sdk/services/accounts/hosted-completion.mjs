// The production URL and model IDs are never supplied by a client.
import policy from "../../config/hosted-work-policy.json" with { type: "json" };

export const MAX_HOSTED_BODY = policy.max_multimodal_request_bytes;
const MAX_CHAT_TEXT_BODY = 4096;
const MAX_IMAGE_URL_LENGTH = Math.ceil(5 * 1024 * 1024 / 3) * 4 + 32;
const IMAGE_PREFIX = /^data:image\/(?:png|jpeg|webp|gif);base64,/;
const BASE64_IMAGE = /^[A-Za-z0-9+/]+={0,2}$/;
// Reserve for visual tokens independently of compressed file size. Settlement uses actual upstream usage.
const TOKENS_PER_IMAGE_RESERVE = 8192;

export function validHostedUserContent(content) {
  if (typeof content === "string") return true;
  if (!Array.isArray(content) || !content.length || content.length > 9) return false;
  let imageCount = 0;
  let textCount = 0;
  for (const part of content) {
    if (!part || typeof part !== "object" || Object.keys(part).length !== 2) return false;
    if (part.type === "text" && typeof part.text === "string" && ++textCount === 1) continue;
    if (part.type !== "image_url" || ++imageCount > 8) return false;
    const url = part.image_url?.url;
    if (typeof url !== "string" || Object.keys(part.image_url).length !== 1 || url.length > MAX_IMAGE_URL_LENGTH) return false;
    const prefix = IMAGE_PREFIX.exec(url);
    if (!prefix) return false;
    const encoded = url.slice(prefix[0].length);
    if (encoded.length % 4 !== 0 || !BASE64_IMAGE.test(encoded)) return false;
  }
  return imageCount > 0;
}

export function hostedInputBudget(input) {
  let imageBytes = 0;
  let imageCount = 0;
  for (const { content } of input.messages) {
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part.type !== "image_url") continue;
      imageBytes += part.image_url.url.length;
      imageCount++;
    }
  }
  const wireBytes = Buffer.byteLength(JSON.stringify(input));
  return { wireBytes, textBytes: wireBytes - imageBytes, imageTokens: imageCount * TOKENS_PER_IMAGE_RESERVE };
}
const ARK_URL = "https://ark.cn-beijing.volces.com/api/v3/chat/completions";
const MODELS = new Map([
  ["deepseek-v4.1-flash-economy", "deepseek-v4-1-flash-economy-261017"],
  ["deepseek-v4.1-flash", "deepseek-v4-1-flash-261017"],
  ["kimi-k3.1-pro", "kimi-k3-1-pro-261024"],
]);
// Product caps for the metered text route, not claims about upstream model capacity.
const OUTPUT_LIMITS = new Map([
  ["deepseek-v4.1-flash-economy", 4096],
  ["deepseek-v4.1-flash", 8192],
  ["kimi-k3.1-pro", 8192],
]);
const MAX_PROMPT = 8192; // Conservative reservation for the route's 4 KiB JSON and up to eight text messages.
const MAX_RESPONSE_BYTES = 256 * 1024;
const KEY = /^[A-Za-z0-9_-]{1,256}$/;

const ARK_CODING_URL = "https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions";
const CODING_MODELS = new Map([...MODELS].map(([alias, model]) => [model, alias]));

export function createArkTransport(key, mode = "model-api") {
  if (!["model-api", "coding-plan"].includes(mode)) throw new Error("Invalid hosted Ark mode");
  const codingPlan = mode === "coding-plan";
  if (!KEY.test(key)) throw new Error("Invalid OWO_HOSTED_ARK_MODEL_API_KEY");
  return (body, { work = false } = {}) => fetch(codingPlan ? ARK_CODING_URL : ARK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify(codingPlan ? {
      model: CODING_MODELS.get(body.model), messages: body.messages,
      max_tokens: body.max_completion_tokens, stream: false, thinking: body.thinking,
      ...(work && body.tools ? { tools: body.tools } : {}),
    } : body),
    redirect: "error",
    signal: AbortSignal.timeout(50_000),
  });
}

function fail(status, error, extra = {}) {
  return { status, body: { error, ...extra } };
}

export const hostedModelId = alias => MODELS.get(alias);

export async function readUsageResponse(response) {
  if (!response.body) throw new Error("empty_upstream");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE_BYTES) throw new Error("large_upstream");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function hostedCompletion({ store, account, eventId, input, upstream }) {
  if (account.trial.status !== "active") return fail(403, "active_trial_required");
  if (typeof eventId !== "string" || !/^[a-zA-Z0-9_-]{16,96}$/.test(eventId)) {
    return fail(400, "idempotency_key_required");
  }
  const { model, messages, max_completion_tokens = 128, stream } = input;
  if (!MODELS.has(model)) return fail(400, "unsupported_hosted_model");
  const roles = new Set(["system", "user", "assistant"]);
  const allowed = new Set(["model", "messages", "max_completion_tokens", "stream"]);
  if (Object.keys(input).some(key => !allowed.has(key)) ||
      (stream !== undefined && stream !== false) ||
      !Array.isArray(messages) || !messages.length || messages.length > 8 ||
      messages.at(-1)?.role !== "user" ||
      messages.some(m => !m || !roles.has(m.role) || Object.keys(m).length !== 2 ||
        !(typeof m.content === "string" ? m.content.trim() : m.role === "user" && validHostedUserContent(m.content))) ||
      !Number.isInteger(max_completion_tokens) || max_completion_tokens < 1 || max_completion_tokens > OUTPUT_LIMITS.get(model)) {
    return fail(400, "unsupported_pilot_request");
  }

  const { wireBytes, textBytes, imageTokens } = hostedInputBudget(input);
  if (wireBytes > MAX_HOSTED_BODY || textBytes > MAX_CHAT_TEXT_BODY) return fail(413, "hosted_request_too_large");

  const identity = { account_id: account.account_id, event_id: "hosted:" + eventId };
  // If the full output budget does not fit, reserve a smaller tier before
  // contacting the provider. Never retry a billable upstream request.
  let outputBudget = max_completion_tokens;
  let authorization;
  for (;;) {
    authorization = store.authorizeCreditUsage({
      ...identity, model, max_prompt_tokens: MAX_PROMPT + imageTokens, max_completion_tokens: outputBudget,
    });
    if (authorization.error !== "quota_exceeded") break;
    if (outputBudget <= 512) return { status: 402, body: authorization };
    outputBudget = Math.max(512, Math.floor(outputBudget / 2));
  }
  if (authorization.error || authorization.duplicate) return fail(409, authorization.error || "request_already_started");
  const ref = { ...identity, authorization_id: authorization.authorization_id };

  let result;
  try {
    const response = await upstream({
      model: MODELS.get(model), messages, max_completion_tokens: outputBudget, stream: false,
      thinking: { type: "disabled" }, store: false,
    });
    if (!response.ok) {
      await response.body?.cancel();
      // Known validation/auth/rate-limit rejections did not create a completion.
      if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
        store.recordCreditUsage({ ...ref, outcome: "released" });
      }
      return fail(502, "upstream_rejected");
    }
    result = await readUsageResponse(response);
  } catch {
    // Unknown provider outcome: don't invent usage or retry the completion.
    // The reservation is recovered by its normal expiration.
    return fail(502, "upstream_unavailable");
  }

  const u = result?.usage;
  const prompt = u?.prompt_tokens;
  const output = u?.completion_tokens;
  const cached = u?.prompt_tokens_details?.cached_tokens ?? 0;
  if (![prompt, output, cached].every(n => Number.isSafeInteger(n) && n >= 0) ||
      prompt === 0 || cached > prompt || !Array.isArray(result.choices) ||
      result.choices.length !== 1 || result.choices[0]?.message?.role !== "assistant" ||
      typeof result.choices[0]?.message?.content !== "string") {
    return fail(502, "provider_usage_invalid");
  }
  const receipt = store.recordCreditUsage({
    ...ref, prompt_tokens: prompt, completion_tokens: output, cached_prompt_tokens: cached,
  });
  if (receipt.error) return fail(502, "settlement_failed");
  return { status: 200, body: {
    object: "chat.completion", id: typeof result.id === "string" ? result.id : eventId,
    created: Math.floor(authorization.at_ms / 1000), model,
    choices: [{ index: 0,
      message: { role: "assistant", content: result.choices[0].message.content },
      finish_reason: result.choices[0].finish_reason ?? null,
    }],
    usage: { prompt_tokens: prompt, completion_tokens: output, total_tokens: prompt + output,
      prompt_tokens_details: { cached_tokens: cached } },
    owo_credits: receipt.credits,
  } };
}
