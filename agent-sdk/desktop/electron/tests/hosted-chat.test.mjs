import assert from "node:assert/strict";
import test from "node:test";
import accountModule from "../src/main/account-session.js";
import bridgeModule from "../src/main/hosted-chat.js";

const { DesktopAccount } = accountModule;
const { startHostedChatBridge } = bridgeModule;
const model = "kimi-k3.1-pro";
const id = "43ba12ac-c55c-497b-aa56-64528792dcbc";
const accountBearer = "a".repeat(43);
const body = JSON.stringify({ model, messages: [{ role: "user", content: "hello" }] });

test("native hosted chat binds one turn and keeps the account credential in the main process", async t => {
  let calls = 0;
  const account = new DesktopAccount({
    origin: "http://127.0.0.1:8150",
    fetch: async (url, opts) => {
      calls++;
      assert.equal(url, "http://127.0.0.1:8150/account/api/hosted/chat/completions");
      assert.equal(opts.redirect, "error");
      assert.equal(opts.headers.Authorization, "Bearer " + accountBearer);
      assert.equal(opts.headers["Idempotency-Key"], id);
      assert.equal(opts.body, body);
      return Response.json({ choices: [{ message: { content: "world" } }], owo_credits: 0.04 });
    },
  });
  account.session = { token: accountBearer, validUntil: Date.now() + 60_000 };
  const bridge = await startHostedChatBridge(account);
  t.after(() => bridge.close());
  const url = "http://127.0.0.1:" + bridge.env.OWO_DESKTOP_HOSTED_CHAT_PORT + "/completion";
  const send = (grant, eventId = id, data = body) => fetch(url, {
    method: "POST",
    body: data,
    headers: { Authorization: "Bearer " + grant, "Idempotency-Key": eventId },
  });

  assert.equal(bridge.grant("unlisted-model", id), null);
  assert.equal((await send("garbage")).status, 404);
  const grant = bridge.grant(model, id);
  assert.notEqual(grant, accountBearer);
  assert.equal((await send(grant, id.replace("43", "44"))).status, 404);
  assert.equal((await send(grant, id, body.replace(model, "deepseek-v4.1-flash"))).status, 403);
  const result = await send(grant);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).owo_credits, 0.04);
  assert.equal((await send(grant)).status, 404);
  const stale = bridge.grant(model, id);
  account.revision++;
  assert.equal((await send(stale)).status, 404);
  assert.equal(calls, 1);
});

test("signing out during a hosted request cannot return the former account's receipt", async () => {
  let complete;
  const account = new DesktopAccount({
    origin: "http://127.0.0.1:8150",
    fetch: () => new Promise(resolve => { complete = resolve; }),
  });
  account.session = { token: accountBearer, validUntil: Date.now() + 60_000 };
  const pending = account.hostedCompletion(body, id);
  account.revision++;
  account.session = { token: "b".repeat(43), validUntil: Date.now() + 60_000 };
  complete(Response.json({ owo_credits: 0.04 }));
  assert.deepEqual(await pending, { status: 401, body: { error: "login_required" } });
});

test("native Work grants are mode-specific, short-lived, and accept ordered unique calls only", async t => {
  const seen = [];
  const account = new DesktopAccount({
    origin: "http://127.0.0.1:8150",
    fetch: async (url, opts) => {
      assert.equal(url, "http://127.0.0.1:8150/account/api/hosted/work/completions");
      assert.equal(opts.headers.Authorization, "Bearer " + accountBearer);
      seen.push(opts.headers["Idempotency-Key"]);
      return Response.json({ owo_credits: 0.05 });
    },
  });
  account.session = { token: accountBearer, validUntil: Date.now() + 60_000 };
  const bridge = await startHostedChatBridge(account);
  t.after(() => bridge.close());
  const url = "http://127.0.0.1:" + bridge.env.OWO_DESKTOP_HOSTED_CHAT_PORT;
  const send = (grant, i, path = "/work-completion", request = body) => fetch(url + path, {
    method: "POST", body: request,
    headers: { Authorization: "Bearer " + grant, "Idempotency-Key": i === 0 ? id : id + "-" + i },
  });
  const grant = bridge.grant(model, id, true);
  assert.notEqual(grant, accountBearer);
  assert.equal((await send(grant, 0, "/completion")).status, 404);
  assert.equal((await send(bridge.grant(model, id), 1)).status, 404);
  assert.equal((await send(grant, 2)).status, 404);
  assert.equal((await send(grant, 1, "/work-completion", body.replace(model, "deepseek-v4.1-flash"))).status, 403);
  const parallel = await Promise.all([send(grant, 1), send(grant, 1)]);
  assert.equal(parallel.filter(response => response.status === 200).length, 1);
  assert.ok(parallel.every(response => [200, 403, 404].includes(response.status)));
  assert.equal((await send(grant, 2)).status, 200);
  account.revision++;
  assert.equal((await send(grant, 3)).status, 404);
  assert.deepEqual(seen, [id + "-1", id + "-2"]);
});

test("authenticated Work availability is cache-scoped and ignores stale account replies", async () => {
  let now = 1_000, requests = 0, pending;
  const account = new DesktopAccount({
    origin: "http://127.0.0.1:8150",
    now: () => now,
    fetch: async (url, options) => {
      assert.equal(url, "http://127.0.0.1:8150/account/api/plan");
      assert.equal(options.headers.Authorization, "Bearer " + account.session.token);
      requests++;
      if (requests === 1) return Response.json({ hosted_work_available: false });
      if (requests === 2) return new Promise(resolve => { pending = resolve; });
      if (requests === 3) return Response.json({ hosted_work_available: true });
      throw new Error("offline");
    },
  });
  assert.equal(await account.hostedWorkAvailability(), null);
  account.session = { token: accountBearer, validUntil: now + 100_000 };
  assert.equal(await account.hostedWorkAvailability(), false);
  assert.equal(await account.hostedWorkAvailability(), false);
  assert.equal(requests, 1);
  now += 31_000;
  const stale = account.hostedWorkAvailability();
  account.revision++;
  account.session = { token: "b".repeat(43), validUntil: now + 100_000 };
  pending(Response.json({ hosted_work_available: false }));
  assert.equal(await stale, null);
  assert.equal(await account.hostedWorkAvailability(), true);
  now += 31_000;
  assert.equal(await account.hostedWorkAvailability(), null);
  assert.equal(requests, 4);
});
