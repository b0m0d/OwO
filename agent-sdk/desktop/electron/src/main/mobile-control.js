"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash, randomUUID } = require("node:crypto");
const { MobileGateway, uuidPattern } = require("./mobile-gateway.js");
const { createTailscale, LOOPBACK_PORT } = require("./mobile-tailscale.js");
const { MobileWorkspace } = require("./mobile-workspace.js");
const { MobileDirectoryConnection } = require("./mobile-directory.js");

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw new Error("手机控制配置无法读取。");
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const staging = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(staging, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(staging, file);
  } finally { fs.rmSync(staging, { force: true }); }
}

function validateSelection(input) {
  if (typeof input?.folder !== "string" || !path.isAbsolute(input.folder) ||
      typeof input.model !== "string" || !input.model.trim() || input.model.length > 256) {
    throw new Error("请选择一个 OwOBot 工作区并配置默认模型。");
  }
  const workspace = fs.realpathSync.native(input.folder);
  if (!fs.statSync(workspace).isDirectory()) throw new Error("请选择工作区文件夹。");
  const connection = input.connection ?? null;
  if (connection && (typeof connection !== "object" || Array.isArray(connection) || Object.hasOwn(connection, "api_key") ||
      connection.model !== input.model)) throw new Error("该模型需要从桌面凭据设置中重新配置。");
  return { workspace, model: input.model, connection };
}

class MobileControl {
  constructor({ directory, currentOwner, accountRequest, workspaceOptions, powerMonitor, powerSaveBlocker, tailscale = createTailscale() }) {
    Object.assign(this, { directory, currentOwner, accountRequest, workspaceOptions, powerMonitor, powerSaveBlocker, tailscale });
    this.gateway = null;
    this.serial = Promise.resolve();
    this.epoch = 0;
    this.error = "";
    this.blocker = null;
  }

  file(owner) {
    return path.join(this.directory(), "mobile", createHash("sha256").update(owner).digest("hex") + ".json");
  }

  read(owner) {
    return readJson(this.file(owner), { enabled: false, keepAwake: false, devices: [] });
  }

  update(owner, patch) {
    const next = { ...this.read(owner), ...patch };
    writeJson(this.file(owner), next);
    return next;
  }

  run(operation) {
    const next = this.serial.then(operation);
    this.serial = next.catch(() => {});
    return next;
  }

  status() {
    const owner = this.currentOwner();
    if (!owner) return { enabled: false, online: false, devices: [] };
    const settings = this.read(owner);
    const gateway = this.owner === owner ? this.gateway : null;
    const savedDevices = settings.devices.filter(device => device.expiresAt > Date.now() &&
        device.workspaceId === settings.workspaceId).map(({ id, name, createdAt, lastSeen, expiresAt }) => ({ id, name, createdAt, lastSeen, expiresAt }));
    return {
      enabled: settings.enabled, online: Boolean(gateway), nativeOnline: Boolean(this.discovery?.online && gateway), computer: os.hostname(),
      workspace: settings.project?.workspace ?? "",
      workgroup: gateway?.workspace.name ?? "",
      keepAwake: settings.keepAwake, awake: this.blocker !== null, error: this.error,
      link: gateway ? gateway.origin + "/mobile/" : "",
      qr: gateway ? this.qr : "",
      ...(gateway ? gateway.status() : { pairing: null, pending: null, devices: savedDevices }),
    };
  }

  async activate(owner, settings) {
    const epoch = this.epoch;
    const authorizes = () => this.epoch === epoch && this.currentOwner() === owner;
    if (!authorizes()) throw new Error("请先登录桌面端。");
    const origin = await this.tailscale.plan();
    const backend = new MobileWorkspace({ ...this.workspaceOptions, workspace: settings.project });
    await backend.connect();
    const response = await backend.request("/workspace");
    const workspace = response.ok ? await response.json() : null;
    if (!workspace || !uuidPattern.test(workspace.id) || typeof workspace.name !== "string") {
      throw new Error("已选择的 OwOBot 群聊暂不可用。");
    }
    const project = { id: workspace.id, name: path.basename(settings.project.workspace) || workspace.name };
    if (!authorizes()) throw new Error("登录状态已变化。");
    const desktopId = uuidPattern.test(settings.desktopId ?? "") ? settings.desktopId : randomUUID();
    const discovery = this.accountRequest ? new MobileDirectoryConnection({
      request: (route, method, body) => (method === "DELETE" ? this.currentOwner() === owner : authorizes())
        ? this.accountRequest(route, method, body) : Promise.resolve({ status: "signed_out" }),
      id: desktopId, name: os.hostname(), origin,
    }) : null;
    const gateway = new MobileGateway({
      assets: path.join(__dirname, "..", "mobile"), authorizes, workspace: project,
      nativeAccess: discovery ? access => discovery.authorize(access) : null,
      computer: os.hostname(), owner, devices: settings.devices, backend,
      saveDevices: devices => this.update(owner, { devices }),
    });
    let started = false;
    try {
      await gateway.listen({ origin, port: LOOPBACK_PORT });
      if (!authorizes()) throw new Error("登录状态已变化。");
      await this.tailscale.start(origin, settings.origin === origin);
      started = true;
      if (!authorizes()) throw new Error("登录状态已变化。");
      const qr = await backend.request("/qr?link=" + encodeURIComponent(origin + "/mobile/"));
      if (!qr.ok) throw new Error("无法生成手机入口二维码。");
      const { svg } = await qr.json();
      if (typeof svg !== "string" || !svg.startsWith("<svg")) throw new Error("无法生成手机入口二维码。");
      if (!authorizes()) throw new Error("登录状态已变化。");
      this.update(owner, {
        enabled: true, origin, desktopId, project: settings.project, workspaceId: project.id,
        keepAwake: settings.keepAwake, devices: settings.devices,
      });
      this.owner = owner;
      this.gateway = gateway;
      this.discovery = discovery;
      discovery?.start();
      this.qr = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
      this.error = "";
      this.syncPower();
      return this.status();
    } catch (error) {
      gateway.close();
      if (started) await this.tailscale.stop(origin).catch(() => {});
      throw error;
    }
  }

  enable(input) {
    return this.run(async () => {
      const owner = this.currentOwner();
      if (!owner) throw new Error("请先登录桌面端。");
      if (this.gateway) return this.status();
      const saved = this.read(owner);
      return this.activate(owner, { ...saved, project: validateSelection(input), keepAwake: input.keepAwake === true });
    });
  }

  restore() {
    return this.run(async () => {
      const owner = this.currentOwner();
      if (!owner || this.gateway) return;
      try {
        const saved = this.read(owner);
        if (saved.enabled && saved.project) await this.activate(owner, saved);
      } catch (error) {
        this.error = error.message || "手机控制暂不可用。";
      }
    });
  }

  disable() {
    return this.run(async () => {
      const owner = this.currentOwner();
      if (!owner) throw new Error("请先登录桌面端。");
      const { origin } = this.update(owner, { enabled: false });
      this.pause();
      if (origin) await this.tailscale.stop(origin).catch(() => {});
      return this.status();
    });
  }

  pause(removeRoute = false) {
    const origin = this.gateway?.origin;
    if (this.discovery) {
      void this.discovery.stop().catch(() => {});
      this.discovery = null;
    }
    this.epoch++;
    this.gateway?.close();
    this.gateway = null;
    this.owner = null;
    this.error = "";
    this.syncPower();
    if (removeRoute && origin) void this.run(() => this.tailscale.stop(origin)).catch(() => {});
  }

  setPower(keepAwake) {
    const owner = this.currentOwner();
    if (!owner) throw new Error("请先登录桌面端。");
    this.update(owner, { keepAwake: keepAwake === true });
    this.syncPower();
    return this.status();
  }

  syncPower() {
    const shouldKeepAwake = this.gateway && this.owner === this.currentOwner() && this.read(this.owner).keepAwake &&
      !this.powerMonitor.isOnBatteryPower();
    if (shouldKeepAwake && this.blocker === null) this.blocker = this.powerSaveBlocker.start("prevent-app-suspension");
    if (!shouldKeepAwake && this.blocker !== null) {
      this.powerSaveBlocker.stop(this.blocker);
      this.blocker = null;
    }
  }

  issue() {
    if (!this.gateway || this.owner !== this.currentOwner()) throw new Error("请先启用手机控制。");
    this.gateway.issueCode();
    return this.status();
  }

  review(id, accepted) {
    if (!this.gateway || this.owner !== this.currentOwner()) throw new Error("配对服务暂不可用。");
    this.gateway.review(id, accepted === true);
    return this.status();
  }

  revoke(id) {
    const owner = this.currentOwner();
    if (!owner || !uuidPattern.test(id)) throw new Error("设备编号无效。");
    if (this.gateway && this.owner === owner) this.gateway.revoke(id);
    else this.update(owner, { devices: this.read(owner).devices.filter(device => device.id !== id) });
    return this.status();
  }
}

module.exports = { MobileControl };
