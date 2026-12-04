"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash, randomUUID } = require("node:crypto");
const { MobileGateway, uuidPattern } = require("./mobile-gateway.js");
const { MobileWorkspace } = require("./mobile-workspace.js");
const { MobileRelayConnection } = require("./mobile-relay-connection.js");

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
  constructor({ directory, currentOwner, accountRequest, workspaceOptions, powerMonitor, powerSaveBlocker }) {
    Object.assign(this, { directory, currentOwner, accountRequest, workspaceOptions, powerMonitor, powerSaveBlocker });
    this.gateway = null;
    this.serial = Promise.resolve();
    this.epoch = 0;
    this.error = "";
    this.blocker = null;
  }

  file(owner) {
    return path.join(this.directory(), "mobile-relay-v2", createHash("sha256").update(owner).digest("hex") + ".json");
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
      pending: gateway?.status().pending ?? null,
      devices: gateway?.status().devices ?? savedDevices,
    };
  }

  async activate(owner, settings) {
    const epoch = this.epoch;
    const authorizes = () => this.epoch === epoch && this.currentOwner() === owner;
    if (!authorizes()) throw new Error("请先登录桌面端。");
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
    if (settings.workspaceId && settings.workspaceId !== project.id) {
      throw new Error("工作区身份已变化，请关闭并重新开启手机控制。");
    }
    const devices = settings.devices.filter(device => device.workspaceId === project.id);
    const gateway = new MobileGateway({
      authorizes, workspace: project, computer: os.hostname(), owner, devices, backend,
      saveDevices: devices => this.update(owner, { devices }),
    });
    const discovery = new MobileRelayConnection({
      request: (route, method, body) => (method === "DELETE" ? this.currentOwner() === owner : authorizes())
        ? this.accountRequest(route, method, body) : Promise.resolve({ status: "signed_out" }),
      id: desktopId, name: os.hostname(), gateway,
    });
    this.update(owner, {
      enabled: true, desktopId, project: settings.project, workspaceId: project.id,
      keepAwake: settings.keepAwake, devices,
    });
    this.owner = owner;
    this.gateway = gateway;
    this.discovery = discovery;
    discovery.start();
    this.error = "";
    this.syncPower();
    return this.status();
  }

  enable(input) {
    return this.run(async () => {
      const owner = this.currentOwner();
      if (!owner) throw new Error("请先登录桌面端。");
      if (this.gateway) return this.status();
      const saved = this.read(owner);
      return this.activate(owner, { ...saved, workspaceId: saved.enabled ? saved.workspaceId : null,
        project: validateSelection(input), keepAwake: input.keepAwake === true });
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
      this.update(owner, { enabled: false, devices: [] });
      await this.pause();
      return this.status();
    });
  }

  pause() {
    this.epoch++;
    const discovery = this.discovery;
    this.discovery = null;
    this.gateway?.close();
    this.gateway = null;
    this.owner = null;
    this.error = "";
    this.syncPower();
    return discovery?.stop().catch(() => {});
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

  review(id, accepted) {
    if (!this.gateway || this.owner !== this.currentOwner()) throw new Error("配对服务暂不可用。");
    this.gateway.review(id, accepted === true);
    return this.status();
  }

  async revoke(id) {
    const owner = this.currentOwner();
    if (!owner || !uuidPattern.test(id)) throw new Error("设备编号无效。");
    if (this.gateway && this.owner === owner) {
      this.gateway.revoke(id);
      await this.discovery?.invalidate();
    } else this.update(owner, { devices: this.read(owner).devices.filter(device => device.id !== id) });
    return this.status();
  }
}

module.exports = { MobileControl };
