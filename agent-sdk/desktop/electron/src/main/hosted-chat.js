"use strict";

const { createServer } = require("node:http");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const policyPath = [path.join(__dirname, "../../../../config/hosted-work-policy.json"),
  process.resourcesPath && path.join(process.resourcesPath, "config/hosted-work-policy.json")]
  .filter(Boolean).find(file => fs.existsSync(file));
if (!policyPath) throw new Error("hosted_work_policy_missing");
const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
const MAX_WORK_CALLS = policy.max_calls_per_turn;

const LIMIT = 4096;
const WORK_LIMIT = 128 * 1024;
const MODELS = new Set(["deepseek-v4.1-flash-economy", "deepseek-v4.1-flash", "kimi-k3.1-pro"]);
const EVENT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function startHostedChatBridge(account) {
  const grants = new Map();
  const reply = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const server = createServer(async (req, res) => {
    const nonce = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    const grant = grants.get(nonce);
    const work = req.url === "/work-completion";
    const limit = work ? WORK_LIMIT : LIMIT;
    const eventId = work && grant ? grant.eventId + "-" + grant.nextCall : grant?.eventId;
    if (req.method !== "POST" || (!work && req.url !== "/completion") ||
        !grant || grant.work !== work || grant.expires < Date.now() ||
        grant.token !== account.session?.token || grant.revision !== account.revision ||
        (work && grant.nextCall > MAX_WORK_CALLS) || req.headers["idempotency-key"] !== eventId) {
      reply(res, 404, { error: "not_found" });
      return;
    }
    if (Number(req.headers["content-length"]) > limit) {
      reply(res, 413, { error: "hosted_request_too_large" });
      return;
    }
    let body;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) {
          reply(res, 413, { error: "hosted_request_too_large" });
          return;
        }
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks).toString("utf8");
    } catch {
      return;
    }
    let model;
    try { model = JSON.parse(body).model; } catch { /* invalid request */ }
    if (model !== grant.model || grants.get(nonce) !== grant || grant.expires < Date.now() ||
        (work && grant.eventId + "-" + grant.nextCall !== eventId) ||
        grant.token !== account.session?.token || grant.revision !== account.revision) {
      reply(res, 403, { error: "hosted_grant_invalid" });
      return;
    }
    if (work) grant.nextCall++;
    if (!work || grant.nextCall > MAX_WORK_CALLS) grants.delete(nonce);
    try {
      const result = await account.hostedCompletion(body, eventId, work);
      reply(res, result.status, result.body);
    } catch {
      reply(res, 502, { error: "hosted_outcome_unknown" });
    }
  });
  server.requestTimeout = policy.request_timeout_seconds * 1000;
  server.headersTimeout = 15_000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  server.unref();
  return {
    env: {
      OWO_DESKTOP_HOSTED_CHAT_PORT: String(server.address().port),
    },
    grant(model, eventId, work = false) {
      if (typeof work !== "boolean") return null;
      if (!MODELS.has(model) || typeof eventId !== "string" || !EVENT_ID.test(eventId) || !account.authorized()) return null;
      const now = Date.now();
      for (const [key, value] of grants) if (value.expires < now || value.revision !== account.revision) grants.delete(key);
      if (grants.size >= 64) return null;
      const nonce = randomBytes(32).toString("hex");
      // Keep an individual grant bound to just one model and account revision.
      // Work requests are limited to ordered call IDs; neither IPC nor the core holds an account token.
      grants.set(nonce, { model, eventId, work, nextCall: 1, token: account.session?.token,
        revision: account.revision, expires: now + (work ? 60 * 60_000 : 30_000) });
      return nonce;
    },
    close: () => server.close(),
  };
}

module.exports = { startHostedChatBridge };
