import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { createAccountServer } from "./server.mjs";

test("mobile access is bound to two live sessions of the same account and a single desktop lease", async t => {
  let now = Date.now();
  const { server, store } = createAccountServer({
    origin: "https://owo.dafeiyu.homes", database: ":memory:", nativeMobile: true, now: () => now,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const password = randomBytes(16).toString("hex");
  const primary = "mobile-a@example.test";
  const secondary = "mobile-b@example.test";
  await store.setAccount(primary, password);
  await store.setAccount(secondary, password);
  const desktop = store.newSession(primary, "desktop").token;
  const otherDesk = store.newSession(secondary, "desktop").token;

  async function call(path, token, method = "GET", body, extra = {}) {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/account/api/" + path, {
      method, body: body && JSON.stringify(body),
      headers: { ...(token && { Authorization: "Bearer " + token }), ...(body && { "Content-Type": "application/json" }), ...extra },
    });
    return { status: response.status, value: await response.json(), cookie: response.headers.get("set-cookie") };
  }

  const login = (email, extra) => call("mobile/login", null, "POST", { email, password }, extra);
  const signedIn = await login(primary);
  assert.equal(signedIn.status, 200);
  assert.equal(signedIn.cookie, null);
  const phone = signedIn.value.token;
  const otherPhone = (await login(secondary)).value.token;
  const refreshPhone = (await login(primary)).value.token;
  assert.equal((await call("desktop/session", phone)).status, 401);
  assert.equal((await call("mobile/devices", desktop)).status, 401);
  assert.equal((await login(primary, { Origin: "https://owo.dafeiyu.homes" })).status, 403);

  const id = randomUUID(), lease = randomUUID();
  const origin = "https://windows.owo-test.ts.net:8443";
  const presence = { id, lease, name: "OwO QA Windows", origin };
  assert.equal((await call("desktop/native/presence", phone, "POST", presence)).status, 401);
  assert.equal((await call("desktop/native/presence", desktop, "POST",
    { ...presence, origin: "http://127.0.0.1:18793" })).status, 409);
  assert.equal((await call("desktop/native/presence", desktop, "POST", presence)).status, 200);
  assert.deepEqual((await call("mobile/devices", otherPhone)).value.devices, []);
  assert.equal((await call("mobile/access", otherPhone, "POST", { id })).status, 404);

  const claim = (await call("mobile/access", phone, "POST", { id })).value;
  assert.equal(claim.origin, origin);
  const validate = (token, data = { id, lease, access: claim.access }) => call("desktop/native/validate", token, "POST", data);
  assert.equal((await validate(otherDesk)).status, 403);
  assert.equal((await validate(desktop, { id, lease: randomUUID(), access: claim.access })).status, 403);
  assert.equal((await validate(desktop)).status, 200);
  assert.equal((await call("mobile/session", phone, "DELETE")).status, 200);
  assert.equal((await validate(desktop)).status, 403);
  assert.equal((await call("mobile/devices", refreshPhone)).value.devices[0].online, true);

  now += 46_000;
  assert.equal((await call("mobile/devices", refreshPhone)).value.devices[0].online, false);
  assert.equal((await call("mobile/access", refreshPhone, "POST", { id })).status, 404);
  assert.equal((await call("desktop/native/presence", desktop, "POST", presence)).status, 200);
  const next = (await call("mobile/access", refreshPhone, "POST", { id })).value;
  assert.equal((await validate(desktop, { id, lease, access: next.access })).status, 200);
  assert.equal((await call("desktop/native/presence", desktop, "DELETE", { id, lease })).status, 200);
  assert.equal((await validate(desktop, { id, lease, access: next.access })).status, 403);
});
