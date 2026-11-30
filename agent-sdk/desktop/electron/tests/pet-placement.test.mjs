// 桌宠避让契约：桌宠不遮挡工作台右上方的主要操作、首行待办与预览控制。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const { avoidance, protectedZone, PROTECTED_TOP, MARGIN } = createRequire(import.meta.url)("../src/main/pet-placement.js");
const main = readFileSync(new URL("../src/main/main.js", import.meta.url), "utf8");
const area = { x: 0, y: 0, width: 1280, height: 750 };
const maximized = { x: 0, y: 0, width: 1280, height: 750 };
const pet = (x, y) => ({ x, y, width: 120, height: 120 });

test("the protected zone is the top of the workbench's right half", () => {
  assert.deepEqual(protectedZone(maximized), { x: 640, y: 0, width: 640, height: PROTECTED_TOP });
  assert.deepEqual(protectedZone({ x: 100, y: 50, width: 900, height: 300 }), { x: 550, y: 50, width: 450, height: 300 });
  assert.equal(protectedZone(null), null);
  assert.equal(protectedZone({ x: 0, y: 0, width: 0, height: 10 }), null);
});

test("a pet over the header actions or first task rows moves below them and keeps its column", () => {
  // 截图里的位置：最大化工作台右上方，盖住右栏状态与详情文字。
  const shift = avoidance(pet(1060, 210), maximized, area);
  assert.deepEqual(shift, { dx: 0, dy: PROTECTED_TOP + MARGIN - 210 });
  const moved = pet(1060 + shift.dx, 210 + shift.dy);
  assert.equal(avoidance(moved, maximized, area), null, "移动后不再遮挡");
});

test("pets outside the zone, beside the window or in the default bottom-right corner stay put", () => {
  assert.equal(avoidance(pet(1140, 610), maximized, area), null, "默认右下角不在操作区");
  assert.equal(avoidance(pet(200, 100), maximized, area), null, "左侧标题区域不受影响");
  assert.equal(avoidance(pet(1100, 100), { x: 0, y: 0, width: 900, height: 700 }, area), null, "桌宠在工作台窗口之外");
});

test("a short workbench sends the pet to the left of the zone instead of off screen", () => {
  const short = { x: 0, y: 0, width: 1280, height: 360 };
  const shift = avoidance(pet(1000, 100), short, { x: 0, y: 0, width: 1280, height: 400 });
  assert.deepEqual(shift, { dx: 640 - MARGIN - 120 - 1000, dy: 0 });
});

test("the shell applies the rule on focus, maximize, resize end and drag release, and remembers the new spot", () => {
  assert.match(main, /const petPlacement = require\("\.\/pet-placement\.js"\);/);
  assert.match(main, /for \(const event of \["focus", "maximize", "resized", "show"\]\) \{\s*mainWindow\.on\(event, \(\) => keepPetClearOfWorkbench\(\{ requireFocus: event !== "show" \}\)\);/);
  const body = /function keepPetClearOfWorkbench\(options = \{\}\) \{[\s\S]*?\n\}/.exec(main)?.[0];
  assert.ok(body, "避让函数必须存在");
  assert.match(body, /petDragging\.has\(win\)/, "拖动中不打断用户");
  assert.match(body, /petPlacement\.avoidance\(content, windowBounds, area\)/);
  assert.match(body, /clampToWorkArea\(r\.x \+ shift\.dx, r\.y \+ shift\.dy, win\)/, "移动后仍留在工作区内");
  assert.match(body, /schedulePetBoundsSave\(\)/, "记住新位置");
  const drag = /function setPetDragging\(win, value\) \{[\s\S]*?\n\}/.exec(main)?.[0];
  assert.match(drag, /petDragging\.delete\(win\);[\s\S]*?keepPetClearOfWorkbench\(\);/);
});
