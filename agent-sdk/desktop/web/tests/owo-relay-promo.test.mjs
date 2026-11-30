import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, "..");
const source = readFileSync(join(web, "config", "provider-presets.js"), "utf8");
const appSource = readFileSync(join(web, "app.js"), "utf8");
const rustSource = readFileSync(
  join(web, "..", "..", "crates", "owo-agent-core", "src", "gateway", "presets.rs"),
  "utf8"
);

function volcengineRustPreset() {
  const start = rustSource.indexOf('id: "volcengine"');
  assert.ok(start > 0, "Rust 预设缺少 volcengine");
  const next = rustSource.indexOf('id: "', start + 'id: "volcengine"'.length);
  const block = rustSource.slice(start, next > 0 ? next : rustSource.length);
  return block;
}

function load() {
  const sandbox = { window: {} };
  vm.runInNewContext(source, sandbox);
  return sandbox.window.OwoProviderPresets;
}

const registry = load();
const ark = registry.presets().find((preset) => preset.id === "volcengine");

test("火山方舟预设使用 Coding Plan Chat API 端点与截图中的三个模型", () => {
  assert.ok(ark, "缺少 volcengine 预设");
  assert.equal(ark.baseUrl, "https://ark.cn-beijing.volces.com/api/coding/v3");
  assert.deepEqual(
    [...ark.models],
    ["deepseek-v4.1-flash-economy", "kimi-k3.1-pro", "deepseek-v4.1-flash"]
  );
  assert.equal(ark.model, ark.models[0]);
  const rust = volcengineRustPreset();
  const list = rust.match(/models:\s*&\[([\s\S]*?)\]/);
  assert.ok(list, "Rust 的 volcengine 缺少 models 列表");
  assert.deepEqual(
    [...list[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]),
    [...ark.models]
  );
  assert.match(rust, /base_url:\s*"https:\/\/ark\.cn-beijing\.volces\.com\/api\/coding\/v3"/);
});

test("旧 OwO 中转站不再出现在桌面端预设中", () => {
  assert.equal(registry.presets().some((preset) => preset.id === "owo_relay"), false);
  assert.equal(source.includes("owo.dafeiyu.homes"), false);
  assert.equal(rustSource.includes('id: "owo_relay"'), false);
  assert.equal(ark.promo, undefined);
  assert.equal(ark.trialKeyVia, undefined);
});

test("resolvePreset 与 envCommand 支持火山方舟端点", () => {
  assert.equal(registry.resolvePreset("volcengine")?.id, "volcengine");
  assert.equal(registry.resolvePreset(ark.baseUrl)?.id, "volcengine");
  assert.equal(registry.resolvePreset(ark.baseUrl + "/chat/completions")?.id, "volcengine");
  assert.equal(registry.resolvePreset("https://api.deepseek.com/v1")?.id, "deepseek");
  assert.equal(registry.resolvePreset(""), null);
  const command = registry.envCommand(ark);
  assert.match(command, /OPENAI_BASE_URL = "https:\/\/ark\.cn-beijing\.volces\.com\/api\/coding\/v3"/);
  assert.match(command, /OPENAI_MODEL = "deepseek-v4\.1-flash-economy"/);
  assert.match(command, /OPENAI_API_KEY = "<你的 API Key>"/);
  assert.equal(registry.envCommand({ id: "custom", baseUrl: "" }), "");
});

test("预设表不含密钥，模型菜单与设置页继续使用同一注册表", () => {
  assert.equal(/ark-[a-fA-F0-9-]{8,}/.test(source), false);
  assert.equal(/sk-[A-Za-z0-9]{8,}/.test(source), false);
  assert.match(appSource, /window\.OwoProviderPresets\?\.freeBadge\?\.\(preset \|\| catalog\.activePreset, id\)/);
  assert.match(appSource, /registry\.freeBadge\(preset, id\)/);
  assert.match(appSource, /syncProviderModels\(preset\)/);
});
