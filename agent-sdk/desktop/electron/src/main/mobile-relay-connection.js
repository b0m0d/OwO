"use strict";

const { randomUUID } = require("node:crypto");
const { uuidPattern } = require("./mobile-gateway.js");

const BASE = "desktop/native/v2/";
const MAX_BYTES = 768 * 1024 - 256;
const problem = (status, error) => ({ status, body: { error } });

async function readResult(response) {
  if (!response.headers.get("content-type")?.startsWith("application/json") || !response.body) {
    await response.body?.cancel();
    return problem(503, "workspace_unavailable");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        return problem(503, "workspace_response_large");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return { status: response.status, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
}

class MobileRelayConnection {
  constructor({ request, gateway, id, name }) {
    Object.assign(this, { request, gateway });
    this.presence = { id, lease: randomUUID(), name: name.slice(0, 64) };
    this.closed = false;
    this.online = false;
    this.revision = 0;
  }

  start() {
    if (this.closed || this.active || this.timer) return;
    this.active = this.poll().catch(() => { this.online = false; }).finally(() => {
      this.active = null;
      if (!this.closed) {
        this.timer = setTimeout(() => { this.timer = null; this.start(); }, this.online ? 1500 : 3000);
        this.timer.unref?.();
      }
    });
  }

  async poll() {
    const revision = this.revision;
    const result = await this.request(BASE + "poll", "POST", this.presence);
    if (this.closed) return;
    this.online = result.status === "ready";
    const job = result.data?.job;
    if (!this.online || revision !== this.revision || !job || !uuidPattern.test(job.id ?? "")) return;
    const abort = new AbortController();
    this.processing = abort;
    const response = await this.execute(job, abort.signal).catch(error => error.status
      ? problem(error.status, error.message) : problem(503, "workspace_unavailable"));
    if (this.processing === abort) this.processing = null;
    if (this.closed || revision !== this.revision || !this.gateway.authorizes()) return;
    await this.request(BASE + "complete", "POST", { ...this.presence, job: job.id, ...response });
  }

  async execute(job, signal) {
    const { method, path, body, principal } = job;
    const session = principal?.session;
    const time = Date.now();
    if (!this.gateway.authorizes() || signal.aborted) return problem(403, "desktop_unavailable");
    if (!Number.isSafeInteger(job.expires_at) || job.expires_at <= time ||
        !Number.isSafeInteger(principal?.expires_at) || principal.expires_at <= time ||
        typeof session !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(session)) return problem(401, "device_revoked");
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.min(job.expires_at - time, 10_000))]);
    if (path === "/connect" && (method === "GET" || method === "POST")) {
      if (method === "POST") {
        return { status: 200, body: { status: this.gateway.requestNative(body?.platform, principal) } };
      }
      return { status: 200, body: { status: this.gateway.nativeStatus(session) } };
    }

    const device = this.gateway.currentNative(session);
    if (!device) return problem(401, "device_revoked");
    this.gateway.limit(device.id);
    if (method === "GET" && path === "/bootstrap") {
      const response = await this.gateway.backend.request("/workspace", { signal: deadline });
      const workspace = response.ok ? await response.json() : null;
      if (workspace?.id !== device.workspaceId) return problem(403, "workspace_changed");
      if (deadline.aborted || !this.gateway.authorizes() || this.gateway.currentNative(session)?.id !== device.id) {
        return problem(401, "device_revoked");
      }
      return { status: 200, body: { workspace: this.gateway.workspace } };
    }

    const allowedRead = method === "GET" && typeof path === "string" &&
      (/^\/threads(?:\?cursor=[0-9a-f-]{36})?$/.test(path) || /^\/(threads|commands)\/[0-9a-f-]{36}$/.test(path));
    const allowedWrite = method === "POST" && path === "/commands" &&
      (body?.type === "start" || body?.type === "follow_up");
    if (!allowedRead && !allowedWrite) return problem(403, "operation_forbidden");
    if (allowedWrite && body.workspace_id !== device.workspaceId) return problem(403, "workspace_changed");
    const result = await readResult(await this.gateway.backend.request(path, {
      method, signal: deadline, headers: { "x-owo-mobile-device": device.id,
        ...(allowedWrite ? { "content-type": "application/json" } : {}) },
      body: allowedWrite ? JSON.stringify(body) : undefined,
    }));
    if (deadline.aborted || !this.gateway.authorizes() || this.gateway.currentNative(session)?.id !== device.id) {
      return problem(401, "device_revoked");
    }
    if (!device.lastSeen || Date.now() - device.lastSeen >= 60_000) {
      const devices = this.gateway.devices.map(entry => entry.id === device.id ? { ...entry, lastSeen: Date.now() } : entry);
      this.gateway.saveDevices(devices);
      this.gateway.devices = devices;
    }
    return result;
  }

  async invalidate() {
    this.revision++;
    this.processing?.abort();
    if (!this.closed) await this.request(BASE + "invalidate", "POST", this.presence);
  }

  async stop() {
    this.closed = true;
    this.online = false;
    clearTimeout(this.timer);
    this.processing?.abort();
    await this.active;
    await this.request(BASE + "presence", "DELETE", this.presence);
  }
}

module.exports = { MobileRelayConnection };
