import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import dismissals from "../src/main/task-center-dismissals.js";

test("retry dismissals are idempotent, independent, and scoped to their data directory", t => {
  const root = mkdtempSync(join(tmpdir(), "owo-task-center-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "daily");
  const otherProfile = join(root, "preview");
  const retry = "step:step_retry:team:s-1:1";
  const nextRetry = "step:step_retry:team:s-1:2";
  const task = "task:task-1:3:2026-11-30T00:00:00Z";

  assert.deepEqual(dismissals.list(profile), []);
  dismissals.set(profile, retry, true);
  dismissals.set(profile, retry, true);
  dismissals.set(profile, task, true);
  assert.deepEqual(dismissals.list(profile).sort(), [retry, task].sort());
  assert.deepEqual(dismissals.list(otherProfile), []);
  dismissals.set(profile, nextRetry, false);
  dismissals.set(profile, retry, false);
  dismissals.set(profile, retry, false);
  assert.deepEqual(dismissals.list(profile), [task]);
  assert.throws(() => dismissals.set(profile, "../unrelated", true), /无效的待办记录/);
  assert.throws(() => dismissals.set(profile, task, "false"), /无效的待办记录/);
  assert.deepEqual(dismissals.list(profile), [task]);
});
