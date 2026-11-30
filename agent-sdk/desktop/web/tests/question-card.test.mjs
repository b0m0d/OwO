import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const read = (file) => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const domain = read("app-domain.js");
const questionSource = domain.slice(domain.indexOf("function showQuestionCard("), domain.indexOf("// ---------- diff 审阅"));
const app = read("app.js");
const phaseSource = app.slice(app.indexOf("function setRunPhase("), app.indexOf("function stopRunStatus("));

function element(tag) {
  const classes = new Set();
  const listeners = new Map();
  return {
    tag, dataset: {}, children: [], className: "", disabled: false,
    classList: {
      add: (name) => classes.add(name),
      contains: (name) => classes.has(name),
      toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); },
    },
    append(...nodes) {
      for (const node of nodes) {
        node.parent = this;
        this.children.push(node);
      }
    },
    appendChild(node) { this.append(node); },
    remove() { this.parent.children = this.parent.children.filter((node) => node !== this); },
    querySelectorAll(selector) {
      const selectors = selector.split(/,\s*/);
      return this.children.flatMap((node) => [
        ...((selectors.includes(node.tag) || selectors.includes("." + node.className)) ? [node] : []),
        ...node.querySelectorAll(selector),
      ]);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    addEventListener(name, listener) { listeners.set(name, listener); },
    fire(name) { return listeners.get(name)({ preventDefault() {} }); },
    focus() {},
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}

function questionCard(api) {
  const questionId = "question-1";
  const turn = { phase: "asking" };
  const state = { sessionId: "first", activeTurns: new Map([["first", turn]]) };
  const label = element("div");
  label.textContent = "等待你的回答";
  const status = element("div");
  const toasts = [];
  let card;
  const sandbox = {
    state, api, writeTargetSid: null,
    document: {
      createElement: element, body: element("body"),
      querySelector: (selector) => selector === '.msg.question[data-question-id="question-1"]' ? card : null,
    },
    CSS: { escape: String },
    newMessageBlock: (node) => { card = node; },
    showToast: (message) => toasts.push(message),
    friendlyError: (error) => error.message,
    RUN_PHASE_DEFAULT: { asking: "等待你的回答", thinking: "正在思考…" },
    $: (id) => id === "runStatus" ? status : label,
  };
  runInNewContext(phaseSource + "\n" + questionSource, sandbox);
  sandbox.showQuestionCard({ question_id: questionId, question: "选哪一种？", options: ["选 A", "选 B"] });
  return { card, label, state, turn, toasts, events: sandbox, questionId };
}

test("a confirmation option submits the question ID and waits for the server before advancing", async () => {
  const requests = [];
  const response = deferred();
  const { card, label, turn } = questionCard((path, options) => {
    requests.push([path, options.method, JSON.parse(options.body)]);
    return response.promise;
  });
  const controls = card.querySelectorAll("button, input");
  const pending = controls[0].fire("click");
  assert.deepEqual(requests, [["/session/first/answer/question-1", "POST", { question_id: "question-1", answer: "选 A" }]]);
  assert(controls.every((control) => control.disabled));
  assert.equal(label.textContent, "等待你的回答");
  assert.equal(turn.pendingQuestion, "question-1");
  controls[1].fire("click");
  assert.equal(requests.length, 1);
  response.resolve({ ok: true });
  await pending;
  assert.equal(turn.pendingQuestion, null);
  assert.equal(label.textContent, "已提交回答，继续执行…");
  assert.equal(card.querySelector(".question-stamp").textContent, "已回答：选 A");
});

test("a rejected free-text answer keeps the draft and the waiting state for retry", async () => {
  const requests = [];
  const { card, turn, label, toasts } = questionCard(async (_path, options) => {
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) throw Object.assign(new Error("422: invalid JSON"), { status: 422 });
    return { ok: true };
  });
  const input = card.querySelector("input");
  input.value = "  在聊天中输出  ";
  const form = card.querySelector("form");
  form.fire("submit");
  await new Promise(setImmediate);
  assert.equal(label.textContent, "等待你的回答");
  assert.equal(turn.pendingQuestion, "question-1");
  assert.match(toasts[0], /回答提交失败/);
  assert.equal(input.value, "  在聊天中输出  ");
  assert(card.querySelectorAll("button, input").every((control) => !control.disabled));
  form.fire("submit");
  await new Promise(setImmediate);
  assert.deepEqual(requests, Array(2).fill({ question_id: "question-1", answer: "在聊天中输出" }));
  assert.equal(card.querySelector(".question-stamp").textContent, "已回答：在聊天中输出");
});

test("an expired question is settled, and a later server event supplies the final result", async () => {
  const { card, turn, events, questionId } = questionCard(async () => {
    throw Object.assign(new Error("404: unavailable"), { status: 404 });
  });
  await card.querySelector("button").fire("click");
  assert.equal(turn.pendingQuestion, null);
  assert.equal(card.querySelectorAll("button, input").length, 0);
  assert.match(card.querySelector(".question-stamp").textContent, /已失效/);
  events.markQuestionAnswered({ question_id: questionId, source: "timeout" });
  assert.match(card.querySelector(".question-stamp").textContent, /长时间未回答/);
});

test("a response completes its original question after the user switches conversations", async () => {
  const response = deferred();
  const { card, state, turn, label } = questionCard(() => response.promise);
  const pending = card.querySelector("button").fire("click");
  const otherTurn = { phase: "tool", phaseText: "另一个会话正在执行" };
  state.activeTurns.set("other", otherTurn);
  state.sessionId = "other";
  label.textContent = otherTurn.phaseText;
  response.resolve({ ok: true });
  await pending;
  assert.equal(turn.pendingQuestion, null);
  assert.equal(turn.phase, "thinking");
  assert.equal(otherTurn.phase, "tool");
  assert.equal(label.textContent, otherTurn.phaseText);
});
