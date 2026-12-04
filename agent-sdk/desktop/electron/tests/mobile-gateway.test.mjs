import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import gatewayModule from "../src/main/mobile-gateway.js";
import relayModule from "../src/main/mobile-relay-connection.js";
import tailscaleModule from "../src/main/mobile-tailscale.js";

const { MobileGateway } = gatewayModule;
const { MobileRelayConnection } = relayModule;
const { createTailscale, LOOPBACK_PORT } = tailscaleModule;
const project = { id: randomUUID(), name: "Desktop project" };
const origin = "https://computer.test.ts.net:8443";
const host = new URL(origin).host;
const base = "/mobile/api/v1";

class Output extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.output = "";
    this.statusCode = 0;
  }
  setHeader(name, value) { this.headers[name] = value; }
  writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers); this.headersSent = true; }
  flushHeaders() {}
  _write(data, _encoding, done) { this.output += data.toString(); done(); }
  json() { return JSON.parse(this.output); }
}

function call(gateway, route, { body, headers = {}, noProxy = false } = {}) {
  const request = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
    method: body ? "POST" : "GET", url: base + route, socket: { remoteAddress: "127.0.0.1" },
    headers: {
      host, ...(noProxy ? {} : { "x-forwarded-proto": "https", "tailscale-user-login": "local-fixture" }),
      ...(body ? { "content-type": "application/json", origin } : {}), ...headers,
    },
  });
  const result = new Output();
  const finished = gateway.handle(request, result).catch(error => {
    if (!result.destroyed && !result.headersSent) {
      result.writeHead(error.status ?? 503);
      result.end(JSON.stringify({ error: error.message }));
    }
  });
  return { result, finished };
}

function fixture({ simulateListener = true } = {}) {
  let records = [];
  let auth = true;
  const calls = [];
  const backend = {
    async request(route, init) {
      calls.push({ route, ...init });
      if (route === "/workspace") return Response.json(project);
      if (route.endsWith("/events")) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("event: snapshot\ndata: {}\n\n"));
            init.signal.addEventListener("abort", () => controller.close(), { once: true });
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ accepted: true });
    },
  };
  const gateway = new MobileGateway({ authorizes: () => auth, workspace: project, computer: "Windows",
    owner: "fixture-user", devices: [], saveDevices: value => { records = value; }, backend });
  if (simulateListener) Object.assign(gateway, { origin, host, tailscale: true, server: {} });
  async function send(route, init) {
    const { result, finished } = call(gateway, route, init);
    await finished;
    return result;
  }
  return { gateway, send, calls, records: () => records, signOut: () => { auth = false; } };
}

async function pair({ gateway, send }) {
  const { code } = gateway.issueCode();
  const claim = await send("/pair/claim", { body: { code, name: "Android" } });
  assert.equal(claim.statusCode, 202);
  const { id, proof } = claim.json();
  const pending = await send("/pair/claim/" + id, { headers: { "x-owo-claim": proof } });
  assert.equal(pending.json().status, "pending");
  assert.equal(pending.headers["set-cookie"], undefined);
  gateway.review(id, true);
  const approved = await send("/pair/claim/" + id, { headers: { "x-owo-claim": proof } });
  assert.match(approved.headers["set-cookie"], /; Secure; HttpOnly; SameSite=Strict;/);
  const cookie = approved.headers["set-cookie"].split(";")[0];
  const boot = await send("/bootstrap", { headers: { cookie } });
  assert.equal(boot.statusCode, 200);
  return { cookie, ...boot.json() };
}

test("only tailnet-origin requests reach the single-use paired workspace, and writes require CSRF", async () => {
  const fixtureState = fixture();
  const { gateway, send, calls, records } = fixtureState;
  assert.equal((await send("/bootstrap", { noProxy: true })).statusCode, 403);
  assert.equal((await send("/bootstrap")).statusCode, 401);
  const auth = await pair(fixtureState);
  const token = auth.cookie.split("=")[1];
  assert.ok(!JSON.stringify(records()).includes(token));
  assert.equal(auth.workspace.id, project.id);
  const body = { command_id: randomUUID(), type: "start", workspace_id: project.id, payload: { text: "One task" } };
  const headers = { cookie: auth.cookie, "x-owo-csrf": auth.csrf };
  assert.equal((await send("/commands", { body, headers: { cookie: auth.cookie } })).statusCode, 403);
  assert.equal((await send("/commands", { body, headers: { ...headers, origin: "https://wrong.test" } })).statusCode, 403);
  assert.equal((await send("/commands", { body: { ...body, workspace_id: randomUUID() }, headers })).statusCode, 403);
  assert.equal((await send("/commands", { body, headers })).statusCode, 200);
  assert.equal(calls.filter(item => item.route === "/commands").length, 1);
  assert.equal((await send("/pair/claim", { body: { code: "000000", name: "Other" } })).statusCode, 429);
  fixtureState.signOut();
  assert.equal((await send("/bootstrap", { headers })).statusCode, 503);
  assert.equal(gateway.status().devices.length, 1);
});

test("Windows revocation closes the bound event stream immediately and invalidates the device", async () => {
  const runtime = fixture();
  const auth = await pair(runtime);
  const { result, finished } = call(runtime.gateway, "/threads/" + randomUUID() + "/events",
    { headers: { cookie: auth.cookie, "last-event-id": "epoch:3" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.statusCode, 200);
  assert.match(result.output, /snapshot/);
  runtime.gateway.revoke(auth.device.id);
  await finished;
  assert.equal(result.destroyed, true);
  assert.equal((await runtime.send("/bootstrap", { headers: { cookie: auth.cookie } })).statusCode, 401);
  assert.deepEqual(runtime.records(), []);
});

test("pairing expires, blocks guesses, and allows a new code after rate limits", async () => {
  const { gateway, send } = fixture();
  const { code } = gateway.issueCode();
  const wrong = code === "000000" ? "000001" : "000000";
  for (let count = 0; count < 5; count++) {
    assert.equal((await send("/pair/claim", { body: { code: wrong, name: "Phone" } })).statusCode, 403);
  }
  assert.equal((await send("/pair/claim", { body: { code, name: "Phone" } })).statusCode, 429);
  const renewed = gateway.issueCode();
  gateway.offer.expiresAt = Date.now() - 1;
  assert.equal((await send("/pair/claim", { body: { code: renewed.code, name: "Phone" } })).statusCode, 429);
});

test("private Serve refuses an occupied HTTPS port and confirms the local binding", async () => {
  const calls = [];
  const tailnetHost = "computer.test.ts.net:8443";
  const proxy = "http://127.0.0.1:" + LOOPBACK_PORT;
  let config = { TCP: { 8443: { HTTPS: true } }, Web: { [tailnetHost]: { Handlers: { "/elsewhere": { Proxy: "http://127.0.0.1:12" } } } } };
  const tailscale = createTailscale(async args => {
    calls.push(args);
    if (args[0] === "status") return JSON.stringify({ BackendState: "Running", Self: { DNSName: "computer.test.ts.net." } });
    if (args[1] === "status") return JSON.stringify(config);
    config = { Web: { [tailnetHost]: { Handlers: { "/": { Proxy: proxy } } } } };
    return "";
  });
  assert.equal(await tailscale.plan(), origin);
  await assert.rejects(tailscale.start(origin, false), /8443/);
  config = {};
  await tailscale.start(origin, false);
  assert.ok(calls.some(args => args[1] === "--bg" && args.at(-1) === proxy));
  config.AllowFunnel = { [tailnetHost]: true };
  await assert.rejects(tailscale.start(origin, true), /8443/);
});

test("native devices must be approved in the workbench and cannot decide tool approvals", async () => {
  const { gateway, send, calls } = fixture();
  const access = "A".repeat(43);
  const headers = { authorization: "Bearer " + access };
  const noBrowser = { ...headers, origin: undefined };
  let valid = true;
  gateway.nativeAccess = async key => key === access && valid
    ? { status: "ready", data: { session: "B".repeat(43), expires_at: Date.now() + 60_000 } }
    : { status: "denied" };
  const task = { workspace_id: project.id, command_id: randomUUID(), type: "start", payload: { text: "One task" } };

  assert.equal((await send("/native/connect", { headers, body: { platform: "android" } })).statusCode, 403);
  assert.equal((await send("/native/connect", { headers: noBrowser, body: { platform: "android" } })).statusCode, 202);
  assert.equal((await send("/native/threads", { headers })).statusCode, 401);
  const pending = gateway.status().pending;
  assert.ok(pending);
  gateway.review(pending.id, true);
  const device = (await send("/native/bootstrap", { headers })).json();
  assert.deepEqual(device.capabilities, ["tasks", "desktop_approval"]);
  assert.equal(device.csrf, undefined);
  for (const type of ["approval", "stop", "shell"]) {
    assert.equal((await send("/native/commands", { headers: noBrowser, body: { ...task, type } })).statusCode, 403);
  }
  assert.equal((await send("/native/commands", { headers: noBrowser, body: { ...task, workspace_id: randomUUID() } })).statusCode, 403);
  assert.equal((await send("/native/commands", { headers: noBrowser, body: task })).statusCode, 200);
  assert.equal(calls.filter(item => item.route === "/commands").length, 1);

  valid = false;
  assert.equal((await send("/native/threads", { headers })).json().error, "native_access_expired");
  valid = true;
  gateway.revoke(device.device.id);
  assert.equal((await send("/native/threads", { headers })).statusCode, 401);
});

test("the outbound relay authorizes one workspace, rejects approval operations and revokes locally", async () => {
  const { gateway, calls, signOut } = fixture({ simulateListener: false });
  const relay = new MobileRelayConnection({ gateway, id: randomUUID(), name: "Windows" });
  const principal = { session: "R".repeat(43), expires_at: Date.now() + 60_000 };
  const request = (method, path, body, session = principal) => relay.execute({
    method, path, body, principal: session, expires_at: Date.now() + 20_000,
  }, new AbortController().signal);
  assert.equal(gateway.server, undefined);
  assert.equal((await request("GET", "/threads")).status, 401);
  assert.equal((await request("POST", "/connect", { platform: "android" })).body.status, "pending");
  assert.equal((await request("GET", "/bootstrap")).status, 401);
  gateway.review(gateway.status().pending.id, true);
  assert.deepEqual((await request("GET", "/bootstrap")).body.workspace, project);
  assert.equal((await request("GET", "/threads", undefined, { ...principal, session: "S".repeat(43) })).status, 401);
  const task = { workspace_id: project.id, command_id: randomUUID(), type: "start", payload: { text: "One task" } };
  assert.equal((await request("POST", "/commands", { ...task, workspace_id: randomUUID() })).status, 403);
  for (const type of ["approval", "stop", "shell"]) {
    assert.equal((await request("POST", "/commands", { ...task, type })).status, 403);
  }
  assert.equal((await request("GET", "/threads/" + randomUUID() + "/events")).status, 403);
  assert.equal((await request("POST", "/commands", task)).status, 200);
  assert.equal(calls.filter(item => item.route === "/commands").length, 1);
  gateway.revoke(gateway.status().devices[0].id);
  assert.equal((await request("POST", "/commands", task)).status, 401);
  signOut();
  assert.equal((await request("POST", "/connect", { platform: "android" })).status, 403);
});
