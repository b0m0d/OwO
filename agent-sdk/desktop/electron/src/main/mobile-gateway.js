"use strict";

const { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } = require("node:crypto");
const { readFileSync } = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const PREFIX = "/mobile/";
const API = PREFIX + "api/v1";
const COOKIE = "__Secure-owo_mobile";
const PAIR_MS = 120_000;
const DEVICE_MS = 30 * 24 * 60 * 60_000;
const MAX_DEVICES = 12;
const sessionPattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const staticFiles = new Map([
  ["", ["index.html", "text/html; charset=utf-8"]],
  ["manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json"]],
  ["sw.js", ["sw.js", "text/javascript; charset=utf-8"]],
  ["app.v1.js", ["app.v1.js", "text/javascript; charset=utf-8"]],
  ["style.v1.css", ["style.v1.css", "text/css; charset=utf-8"]],
  ["icon-192.png", ["icon-192.png", "image/png"]],
  ["icon-512.png", ["icon-512.png", "image/png"]],
  ["icon-maskable.png", ["icon-maskable.png", "image/png"]],
]);

const hash = value => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const csrf = value => createHmac("sha256", value).update("owo-mobile-csrf-v1").digest("base64url");
const fail = (status, error) => Object.assign(new Error(error), { status });
const equal = (left, right) => {
  if (typeof left !== "string" || Buffer.byteLength(left) !== Buffer.byteLength(right)) return false;
  return timingSafeEqual(Buffer.from(left), Buffer.from(right));
};
const nameOf = value => typeof value === "string" ? value.trim().replace(/[\x00-\x1f\x7f]/g, "").slice(0, 40) : "";

function send(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function cookie(value, seconds) {
  return COOKIE + "=" + value + "; Path=/mobile/; Secure; HttpOnly; SameSite=Strict; Max-Age=" + seconds;
}

async function bodyOf(req) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw fail(415, "需要 JSON 请求");
  }
  let size = 0;
  let oversized = false;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 72_000) oversized = true;
    if (!oversized) chunks.push(chunk);
  }
  if (oversized) throw fail(413, "请求过大");
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw fail(400, "请求格式无效"); }
  if (!value || Array.isArray(value) || typeof value !== "object") throw fail(400, "请求格式无效");
  return value;
}

function readToken(req) {
  const values = (req.headers.cookie ?? "").split(";").map(item => item.trim()).filter(item => item.startsWith(COOKIE + "="));
  const value = values.length === 1 ? values[0].slice(COOKIE.length + 1) : "";
  return sessionPattern.test(value) ? value : null;
}

class MobileGateway {
  constructor({ assets, authorizes, workspace, saveDevices, devices, computer, owner, backend, nativeAccess }) {
    Object.assign(this, { assets, authorizes, workspace, saveDevices, computer, owner, backend, nativeAccess });
    this.devices = devices.filter(device => device.expiresAt > Date.now());
    this.connections = new Map();
    this.streams = new Map();
    this.rate = new Map();
    this.offer = null;
    this.claim = null;
  }

  async listen({ origin, port = 49173, tailscale = true }) {
    const url = new URL(origin);
    if (url.origin !== origin || (tailscale && !/^https:\/\/[a-z0-9.-]+\.ts\.net:8443$/.test(origin)) ||
        (!tailscale && (url.hostname !== "127.0.0.1" || url.protocol !== "http:"))) throw fail(400, "手机入口地址无效");
    this.origin = origin;
    this.host = url.host;
    this.tailscale = tailscale;
    this.files = new Map([...staticFiles].map(([key, [file, type]]) => [key, { data: readFileSync(path.join(this.assets, file)), type }]));
    const server = http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 16_384 }, (req, res) => {
      void this.handle(req, res).catch(error => {
        if (res.headersSent || res.destroyed) return res.destroy();
        const code = error.status >= 400 && error.status < 600 ? error.status : 503;
        send(res, code, { error: code === 503 ? "电脑上的 OwOBot 暂不可用" : error.message });
      });
    });
    this.server = server;
    server.maxConnections = 48;
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
    });
    this.recheck = setInterval(() => {
      if (!this.authorizes()) return this.close();
      const now = Date.now();
      for (const id of this.connections.keys()) {
        if (!this.devices.some(device => device.id === id && device.expiresAt > now)) this.closeDevice(id);
      }
    }, 1000);
    this.recheck.unref();
    return server.address().port;
  }

  close() {
    clearInterval(this.recheck);
    this.offer = this.claim = null;
    for (const id of this.connections.keys()) this.closeDevice(id);
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = null;
  }

  closeDevice(id) {
    for (const { abort, res } of this.connections.get(id) ?? []) {
      abort.abort();
      res.destroy();
    }
    this.connections.delete(id);
    this.streams.delete(id);
    this.rate.delete(id);
  }

  revoke(id) {
    const remaining = this.devices.filter(device => device.id !== id && device.expiresAt > Date.now());
    this.saveDevices(remaining);
    this.devices = remaining;
    this.closeDevice(id);
    if (this.claim?.deviceId === id) this.claim = null;
  }

  issueCode() {
    if (!this.authorizes() || !this.server) throw fail(403, "请先启用手机控制");
    if (this.claim?.nativeSession && this.claim.status === "pending" && this.claim.expiresAt > Date.now()) {
      throw fail(409, "请先处理待确认的设备申请");
    }
    this.offer = { code: String(randomInt(0, 1_000_000)).padStart(6, "0"), expiresAt: Date.now() + PAIR_MS, attempts: 5 };
    this.claim = null;
    return { code: this.offer.code, expiresAt: this.offer.expiresAt };
  }

  review(id, accepted) {
    const claim = this.claim;
    if (!this.authorizes() || !claim || claim.id !== id || claim.expiresAt <= Date.now() || claim.status !== "pending") {
      throw fail(409, "配对申请已失效");
    }
    if (!accepted) {
      claim.status = "denied";
      return;
    }
    const devices = this.devices.filter(device => device.expiresAt > Date.now());
    if (devices.length >= MAX_DEVICES) throw fail(409, "请先移除一台已绑定设备");
    const token = claim.nativeSession ? null : secret();
    const device = {
      id: randomUUID(), owner: this.owner, workspaceId: this.workspace.id,
      ...(token ? { hash: hash(token) } : { nativeSession: claim.nativeSession }),
      name: claim.name, createdAt: Date.now(), expiresAt: Math.min(Date.now() + DEVICE_MS, claim.sessionExpires ?? Infinity),
      lastSeen: null,
    };
    this.saveDevices([...devices, device]);
    this.devices = [...devices, device];
    claim.token = token;
    claim.deviceId = device.id;
    claim.status = "approved";
  }

  status() {
    const { claim, offer } = this;
    return {
      pairing: offer && offer.expiresAt > Date.now() ? { code: offer.code, expiresAt: offer.expiresAt } : null,
      pending: claim && claim.expiresAt > Date.now() && claim.status === "pending"
        ? { id: claim.id, name: claim.name, expiresAt: claim.expiresAt } : null,
      devices: this.devices.filter(device => device.expiresAt > Date.now() && device.workspaceId === this.workspace.id)
        .map(({ id, name, createdAt, lastSeen, expiresAt }) => ({ id, name, createdAt, lastSeen, expiresAt })),
    };
  }

  current(req) {
    const token = readToken(req);
    if (!token) return null;
    const tokenHash = hash(token);
    const device = this.devices.find(item => equal(item.hash, tokenHash) && item.owner === this.owner &&
      item.workspaceId === this.workspace.id && item.expiresAt > Date.now());
    return device ? { device, token } : null;
  }

  async pair(req, res, suffix) {
    if (req.method === "POST" && suffix === "/pair/claim") {
      const offer = this.offer;
      if (this.claim?.nativeSession && this.claim.status === "pending" && this.claim.expiresAt > Date.now()) {
        throw fail(409, "请先处理待确认的设备申请");
      }
      if (!offer || offer.expiresAt <= Date.now() || offer.attempts <= 0) throw fail(429, "请在电脑上重新生成配对码");
      const input = await bodyOf(req);
      if (offer !== this.offer || offer.expiresAt <= Date.now() || offer.attempts <= 0) throw fail(409, "请重新配对");
      offer.attempts--;
      const name = nameOf(input.name);
      if (!name || typeof input.code !== "string" || !/^\d{6}$/.test(input.code)) throw fail(400, "请输入设备名称和六位配对码");
      if (!equal(input.code, offer.code)) throw fail(403, "配对码不匹配");
      this.offer = null;
      const claim = { id: randomUUID(), proof: secret(), status: "pending", name, expiresAt: offer.expiresAt };
      this.claim = claim;
      return send(res, 202, { id: claim.id, proof: claim.proof, expires_at: claim.expiresAt });
    }
    const claim = this.claim;
    if (req.method === "GET" && claim?.proof && suffix === "/pair/claim/" + claim.id) {
      const proof = req.headers["x-owo-claim"];
      if (!sessionPattern.test(typeof proof === "string" ? proof : "") || !equal(proof, claim.proof)) throw fail(404, "申请不存在");
      if (claim.expiresAt <= Date.now()) throw fail(410, "配对申请已过期");
      if (claim.status === "approved") res.setHeader("set-cookie", cookie(claim.token, DEVICE_MS / 1000));
      return send(res, 200, { status: claim.status });
    }
    throw fail(404, "申请不存在");
  }

  currentNative(session) {
    return this.devices.find(item => item.nativeSession === session && item.owner === this.owner &&
      item.workspaceId === this.workspace.id && item.expiresAt > Date.now());
  }

  nativeStatus(session) {
    const claim = this.claim?.nativeSession === session && this.claim.expiresAt > Date.now() ? this.claim : null;
    return this.currentNative(session) ? "ready"
      : claim?.status === "pending" ? "pending" : claim?.status === "denied" ? "denied" : "required";
  }

  requestNative(platform, principal) {
    if (!this.authorizes()) throw fail(401, "设备授权已失效");
    if (platform !== "android" && platform !== "ios") throw fail(400, "设备类型无效");
    const status = this.nativeStatus(principal.session);
    if (status === "ready" || status === "pending") return status;
    if (this.claim?.status === "pending" && this.claim.expiresAt > Date.now()) {
      throw fail(409, "请先在电脑上处理已有的设备申请");
    }
    const expiresAt = Math.min(Date.now() + PAIR_MS, principal.expires_at);
    if (expiresAt <= Date.now()) throw fail(401, "设备授权已失效");
    this.claim = { id: randomUUID(), nativeSession: principal.session, sessionExpires: principal.expires_at,
      name: platform === "android" ? "OwO Android" : "OwO iPhone", status: "pending", expiresAt };
    return "pending";
  }

  async connectNative(req, res, principal) {
    if (req.method === "GET") return send(res, 200, { status: this.nativeStatus(principal.session) });
    if (req.method !== "POST") throw fail(404, "接口不存在");
    const { platform } = await bodyOf(req);
    if (res.destroyed) throw fail(401, "设备授权已失效");
    const status = this.requestNative(platform, principal);
    return send(res, status === "pending" ? 202 : 200, { status });
  }

  async handle(req, res) {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    const viaProxy = this.tailscale && req.headers["x-forwarded-host"] === this.host &&
      req.headers.host === "127.0.0.1:" + this.server?.address?.()?.port;
    if ((req.headers.host !== this.host && !viaProxy) || req.socket.remoteAddress !== "127.0.0.1" ||
        (this.tailscale && (req.headers["x-forwarded-proto"] !== "https" || !req.headers["tailscale-user-login"]))) {
      throw fail(403, "请从 Tailscale 私网打开 OwO");
    }
    if (!this.authorizes()) throw fail(503, "电脑上的 OwOBot 暂不可用");
    const site = req.headers["sec-fetch-site"];
    const sameOrigin = req.headers.origin === this.origin;
    if (!req.url?.startsWith("/") || req.url.startsWith("//")) throw fail(404, "页面不存在");
    const url = new URL(req.url, this.origin);
    const native = url.pathname.startsWith(API + "/native/");
    if (native) {
      if (req.headers.origin !== undefined || site !== undefined) throw fail(403, "来源校验未通过");
    } else if ((req.method === "POST" && (!sameOrigin || (site && site !== "same-origin"))) ||
        (req.headers.origin && !sameOrigin)) {
      throw fail(403, "来源校验未通过");
    }
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/mobile") {
      res.writeHead(308, { location: PREFIX });
      return res.end();
    }
    if (!url.pathname.startsWith(API + "/")) {
      const item = url.pathname.startsWith(PREFIX) && this.files.get(url.pathname.slice(PREFIX.length));
      if (!item || (req.method !== "GET" && req.method !== "HEAD")) throw fail(404, "页面不存在");
      res.writeHead(200, { "content-type": item.type, "content-length": item.data.length });
      return res.end(req.method === "HEAD" ? undefined : item.data);
    }

    const suffix = url.pathname.slice((native ? API + "/native" : API).length);
    let device, token, isCurrent;
    if (native) {
      const access = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? "")?.[1];
      if (!access || !this.nativeAccess) throw fail(401, "需要与电脑配对");
      const result = await this.nativeAccess(access);
      if (result.status === "unavailable") throw fail(503, "账号服务暂不可用");
      if (result.status !== "ready") return send(res, 409, { error: "native_access_expired" });
      const principal = result.data;
      if (!sessionPattern.test(principal?.session ?? "") || !Number.isSafeInteger(principal.expires_at) ||
          principal.expires_at <= Date.now() || !this.authorizes() || res.destroyed) {
        throw fail(401, "设备授权已失效");
      }
      if (suffix === "/connect") return this.connectNative(req, res, principal);
      device = this.currentNative(principal.session);
      isCurrent = () => this.currentNative(principal.session)?.id === device?.id && Boolean(device);
    } else {
      if (suffix.startsWith("/pair/")) return this.pair(req, res, suffix);
      ({ device, token } = this.current(req) ?? {});
      isCurrent = () => Boolean(this.current(req));
      if (device && req.method === "POST" && (!sessionPattern.test(req.headers["x-owo-csrf"] ?? "") ||
          !equal(req.headers["x-owo-csrf"], csrf(token)))) throw fail(403, "会话校验未通过");
    }
    if (!device) throw fail(401, "需要与电脑配对");
    this.limit(device.id);
    if (!device.lastSeen || Date.now() - device.lastSeen > 60_000) {
      const updated = this.devices.map(item => item.id === device.id ? { ...item, lastSeen: Date.now() } : item);
      this.saveDevices(updated);
      this.devices = updated;
    }
    if (req.method === "GET" && suffix === "/bootstrap") {
      const response = await this.backend.request("/workspace", { method: "GET" });
      if (!response.ok) throw fail(503, "工作区暂不可用");
      const project = await response.json();
      if (project.id !== device.workspaceId || !isCurrent() || !this.authorizes()) throw fail(403, "工作区授权已失效");
      return send(res, 200, {
        computer: { name: this.computer, state: "online" }, workspace: this.workspace,
        device: { id: device.id, name: device.name, expires_at: device.expiresAt },
        workspaces: [this.workspace],
        ...(native ? { capabilities: ["tasks", "desktop_approval"] }
          : { csrf: csrf(token), capabilities: ["tasks", "sse", "approval_once", "artifacts"] }),
      });
    }
    if (req.method === "POST" && suffix === "/device/disconnect") {
      this.revoke(device.id);
      if (!native) res.setHeader("set-cookie", cookie("", 0));
      return send(res, 200, { ok: true });
    }
    let payload;
    const allowedGet = /^\/(?:threads(?:\/[0-9a-f-]{36}(?:\/events)?)?|commands\/[0-9a-f-]{36}|artifacts\/[A-Za-z0-9._-]{1,200})$/i.test(suffix);
    const nativeGet = /^\/(?:threads(?:\/[0-9a-f-]{36})?|commands\/[0-9a-f-]{36})$/i.test(suffix);
    if (req.method === "POST" && suffix === "/commands") {
      payload = await bodyOf(req);
      if (native && payload.type !== "start" && payload.type !== "follow_up") throw fail(403, "请在电脑上完成此操作");
    } else if (req.method !== "GET" || !(native ? nativeGet : allowedGet)) throw fail(404, "接口不存在");
    if (payload && payload.workspace_id !== device.workspaceId) throw fail(403, "设备未获得此工作区权限");
    if (!isCurrent() || !this.authorizes() || res.destroyed) throw fail(401, "设备授权已失效");
    return this.forward(req, res, device, suffix, url.searchParams, payload, isCurrent);
  }

  limit(id) {
    const now = Date.now();
    const entry = this.rate.get(id);
    if (!entry || entry.until <= now) this.rate.set(id, { until: now + 60_000, count: 1 });
    else if (++entry.count > 240) throw fail(429, "请求过快，请稍后再试");
  }

  async forward(req, res, device, suffix, query, payload, isCurrent) {
    const streaming = suffix.endsWith("/events");
    const file = suffix.startsWith("/artifacts/");
    const abort = new AbortController();
    const key = { abort, res };
    if (streaming) {
      const previous = this.streams.get(device.id);
      previous?.abort.abort();
      previous?.res.destroy();
      this.streams.set(device.id, key);
    }
    const group = this.connections.get(device.id) ?? new Set();
    group.add(key);
    this.connections.set(device.id, group);
    const cleanup = () => {
      abort.abort();
      group.delete(key);
      if (!group.size && this.connections.get(device.id) === group) this.connections.delete(device.id);
      if (this.streams.get(device.id) === key) this.streams.delete(device.id);
    };
    res.once("close", cleanup);
    const forwarded = new URLSearchParams();
    for (const param of ["after", "before", "cursor"]) {
      const value = query.get(param);
      if (value && /^[\w:-]{1,128}$/.test(value)) forwarded.set(param, value);
    }
    const last = req.headers["last-event-id"];
    const headers = { "x-owo-mobile-device": device.id };
    if (streaming && typeof last === "string" && /^[\w:-]{1,128}$/.test(last)) headers["last-event-id"] = last;
    if (payload) headers["content-type"] = "application/json";
    const response = await this.backend.request(suffix + (forwarded.size ? "?" + forwarded : ""), {
      method: req.method, headers, body: payload ? JSON.stringify(payload) : undefined, signal: abort.signal, streaming: streaming || file,
    });
    if (abort.signal.aborted || res.destroyed || !isCurrent() || !this.authorizes()) {
      await response.body?.cancel();
      if (!res.destroyed) res.destroy();
      return;
    }
    const type = response.headers.get("content-type") ?? "";
    if (response.ok && streaming && type.startsWith("text/event-stream")) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" });
      res.flushHeaders();
    } else if (response.ok && file && type === "application/octet-stream") {
      const disposition = response.headers.get("content-disposition");
      const length = response.headers.get("content-length");
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": disposition?.startsWith("attachment") ? disposition : "attachment",
        ...(length && /^\d+$/.test(length) ? { "content-length": length } : {}),
      });
    } else if (type.startsWith("application/json") && !(response.ok && (streaming || file))) {
      res.writeHead(response.status, { "content-type": "application/json; charset=utf-8" });
    } else {
      await response.body?.cancel();
      throw fail(503, "工作区响应无效");
    }
    if (response.body) await pipeline(Readable.fromWeb(response.body), res, { signal: abort.signal });
    else res.end();
  }
}

module.exports = { MobileGateway, uuidPattern };
