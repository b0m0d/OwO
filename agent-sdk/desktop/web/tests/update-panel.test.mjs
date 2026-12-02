import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

function makeNode(tag = "div") {
  const node = {
    tagName: tag.toUpperCase(),
    id: "",
    className: "",
    hidden: false,
    disabled: false,
    value: 0,
    textContent: "",
    _innerHTML: "",
    dataset: {},
    attributes: {},
    children: [],
    listeners: new Map(),
    classList: {
      set: new Set(),
      add(...cls) { for (const c of cls) this.set.add(c); },
      toggle(c, force) { force ? this.set.add(c) : this.set.delete(c); },
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k] ?? null; },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    },
    click() {
      for (const fn of this.listeners.get("click") || []) fn({ target: this });
    },
    scrollIntoView() {},
  };
  return node;
}

function makePanelEnv(updater) {
  const container = makeNode("div");
  const body = makeNode("body");
  const cardNodes = {};
  const toastNodes = {};

  function wireCard(root) {
    for (const key of [
      "version", "status", "check", "auto", "progress", "bar", "progress-text",
      "notes", "actions", "primary", "manual",
    ]) {
      cardNodes[key] = makeNode(key === "bar" ? "progress" : "div");
    }
    root.querySelector = sel => {
      const m = /^\[data-update-(.+)\]$/.exec(sel);
      return m ? cardNodes[m[1]] || null : null;
    };
  }

  function wireToast(root) {
    for (const key of ["toast-title", "toast-desc", "toast-view", "toast-close"]) {
      toastNodes[key] = makeNode("div");
    }
    root.querySelector = sel => {
      const m = /^\[data-update-(.+)\]$/.exec(sel);
      return m ? toastNodes[m[1]] || null : null;
    };
  }

  const document = {
    body,
    querySelector: sel => (sel === '[data-settings-tab="general"] .settings-card-list' ? container : null),
    createElement(tag) {
      const node = makeNode(tag);
      let htmlValue = "";
      Object.defineProperty(node, "innerHTML", {
        get: () => htmlValue,
        set(val) {
          htmlValue = String(val);
          if (htmlValue.includes("data-update-version")) wireCard(node);
          if (htmlValue.includes("data-update-toast-title")) wireToast(node);
        },
      });
      return node;
    },
  };

  const window = { document };
  runInNewContext(readFileSync(new URL("../views/update-panel.view.js", import.meta.url), "utf8"), { window });
  const openedTabs = [];
  const api = window.OwoUpdatePanel.mount({
    updater,
    openSettings: tab => openedTabs.push(tab),
    esc: String,
  });
  return { api, container, cardNodes, toastNodes, openedTabs };
}

test("update panel mounts inside general settings and covers available, downloading, downloaded, and error states", async () => {
  const calls = [];
  let listener = null;
  let current = {
    currentVersion: "0.1.1",
    autoCheck: true,
    phase: "up_to_date",
    latest: null,
    progress: null,
    downloadedPath: null,
    checkedAt: "2026-12-02T07:00:00.000Z",
    error: null,
  };
  const updater = {
    status: async () => current,
    check: async () => { calls.push("check"); return current; },
    download: async () => { calls.push("download"); return current; },
    install: async () => { calls.push("install"); return current; },
    setAutoCheck: async val => { calls.push(["auto", val]); current = { ...current, autoCheck: val }; return current; },
    openDownload: async () => { calls.push("openDownload"); },
    onStatus: fn => { listener = fn; return () => { listener = null; }; },
  };

  const { api, container, cardNodes, toastNodes, openedTabs } = makePanelEnv(updater);
  assert.equal(container.children.length, 1);

  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(cardNodes.version.textContent, "v0.1.1");
  assert.match(cardNodes.status.textContent, /已是最新版本/);
  assert.equal(cardNodes.actions.hidden, true);

  cardNodes.auto.click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(calls.at(-1), ["auto", false]);
  assert.equal(cardNodes.auto.getAttribute("aria-checked"), "false");

  listener({
    currentVersion: "0.1.1",
    autoCheck: false,
    phase: "available",
    latest: { version: "0.1.2", notes: ["新增右侧模型倍率", "支持一键下载安装"] },
    progress: null,
    downloadedPath: null,
    error: null,
  });
  assert.match(cardNodes.status.textContent, /发现新版本 v0\.1\.2/);
  assert.equal(cardNodes.actions.hidden, false);
  assert.equal(cardNodes.primary.textContent, "立即下载更新");
  assert.match(cardNodes.notes.innerHTML, /新增右侧模型倍率/);
  assert.match(toastNodes["toast-title"].textContent, /发现新版本 v0\.1\.2/);

  cardNodes.primary.click();
  assert.equal(calls.at(-1), "download");

  listener({
    currentVersion: "0.1.1",
    autoCheck: false,
    phase: "downloading",
    latest: { version: "0.1.2", notes: ["新增右侧模型倍率"] },
    progress: { percent: 45, transferred: 45 * 1024 * 1024, total: 100 * 1024 * 1024 },
    downloadedPath: null,
    error: null,
  });
  assert.equal(cardNodes.progress.hidden, false);
  assert.equal(cardNodes.bar.value, 45);
  assert.match(cardNodes["progress-text"].textContent, /45%.*45\.0 MB \/ 100\.0 MB/);

  listener({
    currentVersion: "0.1.1",
    autoCheck: false,
    phase: "downloaded",
    latest: { version: "0.1.2", notes: ["新增右侧模型倍率"] },
    progress: { percent: 100, transferred: 100, total: 100 },
    downloadedPath: "C:\\temp\\OwO-Agent-Setup-0.1.2-x64.exe",
    error: null,
  });
  assert.equal(cardNodes.primary.textContent, "立即安装并重启");
  cardNodes.primary.click();
  assert.equal(calls.at(-1), "install");

  toastNodes["toast-view"].click();
  assert.deepEqual(openedTabs, ["general"]);

  cardNodes.manual.click();
  assert.equal(calls.at(-1), "openDownload");

  listener({
    currentVersion: "0.1.1",
    autoCheck: false,
    phase: "error",
    latest: { version: "0.1.2", notes: [] },
    error: "安装包校验失败，请重试",
  });
  assert.match(cardNodes.status.textContent, /安装包校验失败/);
  assert.equal(cardNodes.primary.textContent, "重新下载更新");

  api.destroy();
});
