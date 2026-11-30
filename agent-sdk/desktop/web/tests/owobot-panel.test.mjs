import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../panels/owobot.panel.js", import.meta.url), "utf8");
const local = { id: "local", label: "Local model", connection: {
  model: "local", base_url: "http://127.0.0.1:8000/v1", api_format: "openai",
} };
const custom = { id: "custom", label: "Custom model", connection: {
  model: "custom", base_url: "https://example.invalid/v1", api_format: "openai",
  api_key_env: "OWO_CUSTOM_MODEL_SECRET_0123456789abcdef0123456789abcdef",
} };

function harness({ home = local.id, entries = [local, custom], error, session = new Map() } = {}) {
  class Element {
    constructor(tag) { this.tag = tag; }
    children = [];
    handlers = {};
    dataset = {};
    isConnected = true;
    setAttribute() {}
    addEventListener(type, handler) { this.handlers[type] = handler; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) {
      for (const child of this.children) child.isConnected = false;
      this.children = children;
    }
    get firstElementChild() { return this.children[0]; }
    find(tag, match = () => true) {
      if (this.tag === tag && match(this)) return this;
      for (const child of this.children) {
        const found = child.find(tag, match);
        if (found) return found;
      }
    }
  }
  const window = { sessionStorage: { getItem: key => session.get(key), setItem: (key,value) => session.set(key,value) } };
  runInNewContext(source, {
    window,
    document: { createElement: tag => new Element(tag) },
    URL,
    location: { origin: "http://127.0.0.1:43123" },
  });
  const host = new Element("main");
  const panel = window.OwoPanels.owobot;
  const changes = [];
  const requests = [];
  let settings = false;
  const helpers = {
    snapshot: () => ({ workspace: "D:/a-previous-agent-project" }),
    owobotModels: () => ({ home, entries }),
    setHomeModel: model => { home = model; changes.push(model); },
    openModelSettings: () => { settings = true; },
    post: async (path, body) => {
      requests.push([path, body]);
      if (error) throw Error(error);
      return { url: "/owobot/", groupId: "group-1", models: [local.id, custom.id] };
    },
  };
  return {
    host, panel, requests, changes,
    settingsOpened: () => settings,
    checked: () => host.find("input", input => input.checked)?.value,
    choose(id) {
      const radio = host.find("input", input => input.value === id);
      radio.checked = true;
      radio.handlers.change();
    },
    mount: () => panel.mount(host, helpers),
    async submit() {
      host.find("form").handlers.submit({ preventDefault() {} });
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test("normal entry preselects the home model and publishes a credential-free catalog to the Bot editor", async () => {
  const h = harness();
  await h.mount();
  assert.equal(h.checked(), local.id);
  assert.equal(h.requests.length, 0);
  await h.submit();
  assert.equal(h.requests[0][0], "/owobot/open");
  const request = h.requests[0][1];
  assert.equal(request.workspace, undefined);
  assert.equal(new URL(h.host.find("iframe").src).searchParams.get("mode"), "chat");
  assert.equal(request.model, local.id);
  assert.deepEqual(request.connection, local.connection, "keyless loopback keeps the correct endpoint");
  assert.equal(request.model_catalog[1].connection.api_key_env, custom.connection.api_key_env);
  assert.deepEqual(JSON.parse(h.host.find("iframe").dataset.owoModels), {
    home: local.id, entries: [local, custom].map(({ id, label }) => ({ id, label })),
  });
  assert.deepEqual(h.changes, []);
  await h.mount();
  assert.equal(h.host.find("form"), undefined);
  assert.equal(h.requests.length, 2);
});

test("setup survives a reload in one window and reappears in a fresh desktop session", async () => {
  const session = new Map();
  const first = harness({session});
  await first.mount();
  await first.submit();
  const reload = harness({session});
  await reload.mount();
  assert.equal(reload.host.find("form"), undefined);
  assert.equal(reload.requests.length, 1);
  const fresh = harness();
  await fresh.mount();
  assert.equal(fresh.checked(), local.id);
  assert.equal(fresh.requests.length, 0);
});

test("choosing another model updates the home selection after the workbench opens", async () => {
  const h = harness();
  await h.mount();
  h.choose(custom.id);
  await h.submit();
  assert.equal(h.requests[0][1].model, custom.id);
  assert.deepEqual(h.changes, [custom.id]);
});

test("missing models open a setup action without posting a startup request", async () => {
  const h = harness({ home: "", entries: [] });
  await h.mount();
  assert.equal(h.host.find("input"), undefined);
  assert.equal(h.requests.length, 0);
  h.host.find("button", button => button.textContent === "配置模型").handlers.click();
  assert.equal(h.settingsOpened(), true);
});

test("a refused inherited model returns to the chooser with another configured model preselected", async () => {
  const h = harness({ home: custom.id, error: "OwOBot 模型连接不可用，请检查桌面端模型设置" });
  h.panel.open({ thread: "saved-task", workspace: "D:/example" });
  await h.mount();
  assert.equal(h.requests[0][1].workspace, "D:/example");
  assert.equal(h.checked(), local.id);
  assert.match(h.host.find("p", p => p.className === "owobot-launch-error").textContent, /模型连接不可用/);
  assert.deepEqual(h.changes, []);
});

test("a valid deep link restores the selected thread using the home model", async () => {
  const h = harness();
  h.panel.open({ thread: "saved-task", workspace: "D:/example" });
  await h.mount();
  assert.equal(h.host.find("input"), undefined);
  assert.equal(h.requests[0][1].workspace, "D:/example");
  const link = new URL(h.host.find("iframe").src);
  assert.equal(link.searchParams.get("thread"), "saved-task");
  assert.equal(link.searchParams.has("mode"), false);
});

for (const [error, hint] of [
  ["OwOBot 需要一个存在的项目目录", /存在的项目目录/],
  ["当前安装缺少 OwOBot 运行组件", /使用带有 OwOBot 运行组件的版本/],
]) {
  test("real startup errors show a recovery action: " + error, async () => {
    const h = harness({ error });
    await h.mount();
    await h.submit();
    assert.equal(h.requests.length, 1);
    assert.match(h.host.find("p").textContent, hint);
    h.host.find("button", button => button.textContent === "选择模型").handlers.click();
    assert.equal(h.checked(), local.id);
  });
}
