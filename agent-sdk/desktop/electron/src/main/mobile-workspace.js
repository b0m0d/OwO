"use strict";

const { uuidPattern } = require("./mobile-gateway.js");

class MobileWorkspace {
  constructor({ core, open, get, workspace, fetch = globalThis.fetch }) {
    Object.assign(this, { core, open, get, workspace, fetch });
  }

  async connect() {
    if (!this.pending) {
      this.pending = this.discover().finally(() => { this.pending = null; });
    }
    return this.pending;
  }

  async discover() {
    const core = this.core();
    if (!core?.port || !core.token) throw new Error("OwO 核心尚未连接。");
    const existing = this.binding;
    if (existing?.core === core) {
      const data = await this.descriptor(core, existing.cookie, this.group);
      if (data) return this.bind(core, existing.cookie, data);
    }
    const target = await this.open(core.port, "/owobot/open", { Authorization: "Bearer " + core.token }, this.workspace);
    const cookie = (target.headers["set-cookie"] ?? []).map(line => line.split(";")[0]).find(line => /^owo_collaboration=[A-Za-z0-9_-]+$/.test(line));
    const { groupId } = target.data ?? {};
    if (!cookie || !uuidPattern.test(groupId ?? "")) throw new Error("无法打开授权的 OwOBot 项目。");
    const data = await this.descriptor(core, cookie, groupId);
    if (!data) throw new Error("此安装中的 OwOBot 组件缺少手机控制服务。");
    return this.bind(core, cookie, data);
  }

  async descriptor(core, cookie, groupId) {
    const entry = "/owobot/api/groups/" + groupId + "?view=owo-mobile-bridge&owoProject=" + groupId;
    const result = await this.get(core.port, entry, { Cookie: cookie });
    const data = result.status === 200 ? JSON.parse(result.body) : null;
    return data?.version === 1 && data.workspace_id === groupId && Number.isInteger(data.port) && data.port > 0 &&
      data.port <= 65535 && /^[\w-]{43}$/.test(data.token ?? "") ? data : null;
  }

  bind(core, cookie, data) {
    if (this.core() !== core) throw new Error("OwO 核心正在重启。");
    if (this.group && this.group !== data.workspace_id) throw new Error("工作区身份已变化，需要在电脑端重新授权。");
    this.group = data.workspace_id;
    return this.binding = { core, cookie, port: data.port, token: data.token, expires: Date.now() + 10 * 60_000 };
  }

  async request(route, init = {}) {
    const { streaming, signal, ...request } = init;
    let binding = this.binding;
    if (!binding || binding.core !== this.core() || binding.expires <= Date.now()) binding = await this.connect();
    const use = (active) => this.fetch("http://127.0.0.1:" + active.port + "/_owo_mobile/v1" + route, {
      ...request, redirect: "error", cache: "no-store",
      headers: { ...request.headers, Authorization: "Bearer " + active.token },
      signal: streaming ? signal : AbortSignal.any([AbortSignal.timeout(9000), ...(signal ? [signal] : [])]),
    });
    const first = await use(binding);
    if (first.status !== 401) return first;
    await first.body?.cancel();
    return use(await this.connect());
  }
}

module.exports = { MobileWorkspace };
