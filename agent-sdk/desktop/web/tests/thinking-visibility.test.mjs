import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// 仓库里部分文件是 CRLF：断言按逻辑行匹配，先归一化行尾再读。
const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const app = read("app.js");
const domain = read("app-domain.js");
const experience = read("experience.css");
const finalLayer = read("frontend-visual-system.css");

const sliceFn = (source, header) => {
  const start = source.indexOf(header);
  assert.ok(start >= 0, `缺少 ${header}`);
  const end = source.indexOf("\n}\n", start);
  return source.slice(start, end < 0 ? source.length : end);
};

test("live and historical task views expose public progress only", () => {
  const phase = domain.slice(domain.indexOf('case "reasoning_delta"'), domain.indexOf('case "token_delta"', domain.indexOf('case "reasoning_delta"')));
  assert.match(phase, /setRunPhase\("reasoning"\)/);
  assert.doesNotMatch(phase, /payload\.delta/);
  assert.doesNotMatch(domain, /reasoning_replay\.content/);
  assert.doesNotMatch(app, /function addHistoricalThinking/);
});

test("tool steps report real execution state, not rebuild time", () => {
  const step = sliceFn(app, "function createToolStep(payload = {})");
  assert.match(step, /const historical = Boolean\(payload\.historical\)/);
  assert.match(step, /historical \? \(ok \? "" : "失败"\)/);
  assert.match(app, /historical: true,/);
});

test("assistant replies have no avatar and the workspace still has a progress indicator", () => {
  assert.doesNotMatch(experience, /agent-avatar|owo-x-avatar/);
  assert.match(experience, /\.msg\.assistant::after \{ content: none; \}/);
  assert.match(experience, /animation: run-spin \.85s linear infinite/);
  assert.match(finalLayer, /#messages \.thinking-block \.thinking-body \{/);
  assert.match(finalLayer, /font-variant-numeric: tabular-nums/);
});

test("command outcomes prefer host receipts and support older complete previews", () => {
  const parse = runInNewContext(sliceFn(app,"function commandOutcome(payload)") + "\n}\ncommandOutcome");
  assert.equal(parse({tool:"run_command",exit_code:7,duration_ms:31,preview:"{truncated"}).exit_code,7);
  assert.equal(parse({tool:"run_command",preview:'{"exit_code":0}'}).exit_code,0);
  assert.equal(parse({tool:"read_file",preview:'{"exit_code":1}'}),null);
});
