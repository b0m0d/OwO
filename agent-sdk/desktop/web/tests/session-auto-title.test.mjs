import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");

function load(name) {
  const source = read("app-domain.js").match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];
  return runInNewContext(source + `\n${name};`, { String, Array, Set, deferredTitleFor: () => null });
}

test("conversation titles strip request prefixes and keep 8-14 readable characters", () => {
  const derive = load("deriveConversationTitle");
  assert.equal(derive("帮我分析一下这个项目的整体结构"), "分析一下这个项目的整体结构");
  assert.equal(derive("请解释什么是向量数据库"), "解释什么是向量数据库");
  assert.equal(derive("  审查最近的改动，\n并给出风险点  "), "审查最近的改动");
  assert.equal(derive("你好，今天天气怎么样"), "你好，今天天气怎么样");
  for (const greeting of ["hi", "Hello!", "你好！", "在吗", "test", "Go", ""]) assert.equal(derive(greeting), "");
  const long = derive("请帮我梳理一下这个仓库里所有和桌宠窗口相关的代码以及它们之间的调用关系");
  assert.ok(Array.from(long).length <= 14, long);
  assert.doesNotMatch(long, /^(帮我|请|麻烦|我想|想请你|能不能|可以|给我|帮忙)/);
});

test("sessions without a real title are treated as unnamed", () => {
  const hasAuto = load("owoSessionHasAutoTitle");
  const display = load("owoSessionDisplayTitle");
  assert.equal(hasAuto({ title: "" }), true);
  assert.equal(hasAuto({ title: "会话 4f9c1a" }), true);
  assert.equal(hasAuto({ id: "7d1c9e0a-1234", title: "7d1c9e0a" }), true);
  assert.equal(hasAuto({ title: "分析项目结构" }), false);
  assert.equal(display({ title: "" }), "新对话");
  assert.equal(display({ title: "会话 4f9c1a" }), "新对话");
  assert.equal(display({ title: "分析项目结构" }), "分析项目结构");
});

test("a greeting stays unnamed until a descriptive message, including after reload", async () => {
  const source = read("app-domain.js");
  const storage = new Map();
  const renamed = [];
  const known = { id: "example", title: "会话 abc123" };
  function open() {
    const context = {
      state: { sessionIndex: [known] },
      localStorage: {
        setItem: (key, value) => storage.set(key, value),
        getItem: key => storage.get(key) ?? null,
        removeItem: key => storage.delete(key),
      },
      api: async (_, options) => { known.title = JSON.parse(options.body).title; renamed.push(known.title); },
      refreshSessions: async () => {},
    };
    const titleFunctions = source.slice(source.indexOf("function deferredTitleFor"), source.indexOf("let sessionListRefreshGeneration"));
    const displayFunctions = source.slice(source.indexOf("function owoSessionDisplayTitle"), source.indexOf("function localTimeText"));
    return runInNewContext(displayFunctions + titleFunctions + "\n({autoTitleSession, owoSessionDisplayTitle})", context);
  }
  await open().autoTitleSession(known.id, "hi");
  assert.deepEqual(renamed, []);
  known.title = "hi"; // The server projects the first message until a title is saved.
  const restored = open();
  assert.equal(restored.owoSessionDisplayTitle(known), "新对话");
  await restored.autoTitleSession(known.id, "帮我检查服务配置");
  assert.deepEqual(renamed, ["检查服务配置"]);
  known.title = "API"; // A user's short custom title remains theirs.
  await open().autoTitleSession(known.id, "这是下一条消息");
  assert.deepEqual(renamed, ["检查服务配置"]);
});
