"use strict";

const { createServer } = require("node:http");
const { randomBytes } = require("node:crypto");

const LIMIT = 4096;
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
    if (req.method !== "POST" || req.url !== "/completion" ||
        !grant || grant.expires < Date.now() || grant.token !== account.session?.token || grant.revision !== account.revision ||
        req.headers["idempotency-key"] !== grant.eventId) {
      reply(res, 404, { error: "not_found" });
      return;
    }
    if (Number(req.headers["content-length"]) > LIMIT) {
      reply(res, 413, { error: "hosted_request_too_large" });
      return;
    }
    let body;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > LIMIT) {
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
        grant.token !== account.session?.token || grant.revision !== account.revision) {
      reply(res, 403, { error: "hosted_grant_invalid" });
      return;
    }
    grants.delete(nonce);
    try {
      const result = await account.hostedCompletion(body, grant.eventId);
      reply(res, result.status, result.body);
    } catch {
      reply(res, 502, { error: "hosted_outcome_unknown" });
    }
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  server.unref();
  return {
    env: {
      OWO_DESKTOP_HOSTED_CHAT_PORT: String(server.address().port),
    },
    grant(model, eventId) {
      if (!MODELS.has(model) || typeof eventId !== "string" || !EVENT_ID.test(eventId) || !account.authorized()) return null;
      const now = Date.now();
      for (const [key, value] of grants) if (value.expires < now || value.revision !== account.revision) grants.delete(key);
      if (grants.size >= 64) return null;
      const nonce = randomBytes(32).toString("hex");
      grants.set(nonce, { model, eventId, token: account.session?.token, revision: account.revision, expires: now + 30_000 });
      return nonce;
    },
    close: () => server.close(),
  };
}

module.exports = { startHostedChatBridge };
