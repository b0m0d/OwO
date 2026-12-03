"use strict";

const path = require("node:path");
const { existsSync } = require("node:fs");
const { execFile } = require("node:child_process");

const HTTPS_PORT = 8443;
const LOOPBACK_PORT = 49173;
const TARGET = "http://127.0.0.1:" + LOOPBACK_PORT;
const dnsName = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net$/;

function tailscaleExecutable() {
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean);
  return roots.map(root => path.join(root, "Tailscale", "tailscale.exe")).find(existsSync);
}

function command(args) {
  const exe = tailscaleExecutable();
  if (!exe) return Promise.reject(new Error("请先在 Windows 安装并连接 Tailscale。"));
  return new Promise((resolve, reject) => {
    execFile(exe, args, { windowsHide: true, timeout: 9000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(new Error("Tailscale 未就绪。请检查登录状态和私网的 HTTPS 设置。"));
      resolve(stdout);
    });
  });
}

function hasPublicAccess(config, host) {
  return Boolean(config.AllowFunnel?.[host] || Object.entries(config.AllowFunnel ?? {})
    .some(([address, enabled]) => enabled && address.endsWith(":" + HTTPS_PORT)));
}

function isOwnRoute(config, host) {
  const handlers = config.Web?.[host]?.Handlers;
  return handlers && Object.keys(handlers).length === 1 && handlers["/"]?.Proxy === TARGET;
}

function hasPort(config) {
  return Boolean(config.TCP?.[HTTPS_PORT] ||
    Object.keys(config.Web ?? {}).some(address => address.endsWith(":" + HTTPS_PORT)) ||
    Object.values(config.Foreground ?? {}).some(child => hasPort(child)));
}

function createTailscale(invoke = command) {
  async function config() { return JSON.parse(await invoke(["serve", "status", "--json"])) ?? {}; }

  return {
    async plan() {
      const status = JSON.parse(await invoke(["status", "--json"]));
      const name = status.Self?.DNSName?.replace(/\.$/, "");
      if (status.BackendState !== "Running" || !dnsName.test(name ?? "")) throw new Error("请先连接 Tailscale，并启用私网的 MagicDNS。");
      return "https://" + name + ":" + HTTPS_PORT;
    },
    async start(origin, ownedBefore) {
      const host = new URL(origin).host;
      const current = await config();
      if (hasPublicAccess(current, host) || (hasPort(current) && (!ownedBefore || !isOwnRoute(current, host)))) {
        throw new Error("Tailscale 的 8443 端口已被其他服务使用。");
      }
      if (!isOwnRoute(current, host)) await invoke(["serve", "--bg", "--https=" + HTTPS_PORT, TARGET]);
      const updated = await config();
      if (hasPublicAccess(updated, host) || !isOwnRoute(updated, host)) {
        throw new Error("Tailscale 私网 HTTPS 尚未就绪。");
      }
    },
    async stop(origin) {
      const host = new URL(origin).host;
      const current = await config();
      if (isOwnRoute(current, host) && !hasPublicAccess(current, host)) await invoke(["serve", "--https=" + HTTPS_PORT, "off"]);
    },
  };
}

module.exports = { createTailscale, LOOPBACK_PORT };
