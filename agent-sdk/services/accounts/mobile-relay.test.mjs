import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createAccountServer } from "./server.mjs";

async function start(t, enabled, now) {
  const account = createAccountServer({
    origin: "http://127.0.0.1", database: ":memory:", now, nativeMobileRelay: enabled,
  });
  account.server.listen(0, "127.0.0.1");
  await once(account.server, "listening");
  t.after(() => account.server.close());
  const base = "http://127.0.0.1:" + account.server.address().port + "/account/api/";
  const call = (path, token, method = "GET", body) => fetch(base + path, {
    method, headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { call, store: account.store };
}

test("the relay is opt-in and leaves existing account routes available", async t => {
  const { call } = await start(t, false, Date.now);
  assert.equal((await call("mobile/v2/devices")).status, 404);
  assert.equal((await call("desktop/native/v2/poll", null, "POST", {})).status, 404);
  assert.equal((await call("health")).status, 200);
  assert.equal((await call("session")).status, 200);
});

test("the relay scopes jobs to live mobile and desktop sessions and delivers an operation once", async t => {
  let time = Date.now();
  const { call, store } = await start(t, true, () => time);
  const owner = "relay-owner@example.test", foreign = "relay-other@example.test";
  await store.setAccount(owner, "Test-only passphrase A");
  await store.setAccount(foreign, "Test-only passphrase B");
  const desktop = store.newSession(owner, "desktop").token, rival = store.newSession(owner, "desktop").token;
  const mobile = store.newSession(owner, "mobile").token, peer = store.newSession(owner, "mobile").token;
  const outsider = store.newSession(foreign, "mobile").token;
  const presence = { id: randomUUID(), lease: randomUUID(), name: "Relay-only desktop" };
  const poll = (token = desktop, input = presence) => call("desktop/native/v2/poll", token, "POST", input);
  const operation = { id: presence.id, method: "GET", path: "/threads" };
  const enqueue = (token = mobile, input = operation) => call("mobile/v2/jobs", token, "POST", input);
  const list = token => call("mobile/v2/devices", token).then(response => response.json());
  const claim = id => call("mobile/v2/jobs/" + id, mobile);
  assert.equal((await list(mobile)).devices.length, 0);
  assert.equal((await call("mobile/v2/devices", desktop)).status, 401);
  assert.equal((await call("mobile/devices", mobile)).status, 404);
  assert.equal((await poll(mobile)).status, 401);
  assert.equal((await poll()).status, 200);
  assert.equal((await poll(rival)).status, 409);
  assert.equal((await list(outsider)).devices.length, 0);
  assert.equal((await enqueue(outsider)).status, 503);
  assert.equal((await enqueue(mobile, { ...operation, path: "https://unrelated.test" })).status, 400);
  assert.equal((await enqueue(mobile, { ...operation, path: "/threads/" + randomUUID() + "/events" })).status, 400);
  assert.equal((await enqueue(mobile, { ...operation, method: "POST", path: "/commands", body: {
    type: "approval", command_id: randomUUID(), workspace_id: randomUUID(), payload: { decision: "allow" },
  } })).status, 400);

  const response = await enqueue();
  assert.equal(response.status, 202);
  const { job } = await response.json();
  assert.equal((await claim(job)).status, 202);
  for (const different of [peer, outsider]) assert.equal((await call("mobile/v2/jobs/" + job, different)).status, 503);
  const { job: claimed } = await (await poll()).json();
  assert.equal(claimed.id, job);
  assert.equal(claimed.path, "/threads");
  assert.notEqual(claimed.principal.session, mobile);
  assert.deepEqual(await (await poll()).json(), { job: null });
  const outcome = { ...presence, job, status: 200, body: { threads: [] } };
  assert.equal((await call("desktop/native/v2/complete", rival, "POST", outcome)).status, 409);
  assert.equal((await call("desktop/native/v2/complete", desktop, "POST", outcome)).status, 200);
  assert.deepEqual(await (await claim(job)).json(), { status: 200, body: { threads: [] } });
  assert.equal((await claim(job)).status, 503);

  const pending = await (await enqueue()).json();
  await call("desktop/native/v2/invalidate", desktop, "POST", presence);
  assert.equal((await claim(pending.job)).status, 503);
  await enqueue();
  time += 8_001;
  assert.deepEqual(await (await poll()).json(), { job: null });
  await enqueue();
  await call("mobile/session", mobile, "DELETE");
  assert.deepEqual(await (await poll()).json(), { job: null });
  assert.equal((await enqueue()).status, 401);
  time += 20_001;
  assert.equal((await list(peer)).devices[0].online, false);
  await poll();
  await call("desktop/native/v2/presence", desktop, "DELETE", presence);
  assert.equal((await poll()).status, 409);
  assert.equal((await list(peer)).devices[0].online, false);
  const again = { ...presence, lease: randomUUID() };
  assert.equal((await poll(desktop, again)).status, 200);
  await call("desktop/session", desktop, "DELETE");
  assert.equal((await list(peer)).devices[0].online, false);
});
