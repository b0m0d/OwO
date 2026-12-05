import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  DEFAULT_UPDATE_ORIGIN,
  compareSemver,
  parseManifest,
  selectUpdateOrigin,
  DesktopUpdater,
} = require("../src/main/app-updater.js");

function sha256Of(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function makeTempDirs(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "owo-updater-test-"));
  const userDataDir = path.join(root, "user");
  const downloadDir = path.join(root, "downloads");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { root, userDataDir, downloadDir };
}

test("compareSemver compares major.minor.patch numerically", () => {
  assert.equal(compareSemver("0.1.1", "0.1.0"), 1);
  assert.equal(compareSemver("0.2.0", "0.1.9"), 1);
  assert.equal(compareSemver("1.0.0", "0.9.99"), 1);
  assert.equal(compareSemver("0.1.1", "0.1.1"), 0);
  assert.equal(compareSemver("0.1.0", "0.1.1"), -1);
  assert.throws(() => compareSemver("0.1", "0.1.0"));
});

test("parseManifest rejects untrusted origins, non-exe paths, and invalid sha256", () => {
  const validHash = "a".repeat(64);
  const parsed = parseManifest({
    version: "0.1.2",
    url: "https://owo.dafeiyu.homes/downloads/OwO-Agent-Setup-0.1.2-x64.exe",
    sha256: validHash.toUpperCase(),
    size: 12345,
    released_at: "2026-12-02T08:00:00Z",
    notes: ["修复若干问题", "新增检查更新"],
  });
  assert.equal(parsed.version, "0.1.2");
  assert.equal(parsed.sha256, validHash);
  assert.equal(parsed.notes.length, 2);

  assert.throws(() => parseManifest({
    version: "0.1.2",
    url: "https://evil.example/downloads/OwO-Agent-Setup-0.1.2-x64.exe",
    sha256: validHash,
  }), /untrusted_url/);

  assert.throws(() => parseManifest({
    version: "0.1.2",
    url: "https://owo.dafeiyu.homes/account/OwO-Agent-Setup-0.1.2-x64.exe",
    sha256: validHash,
  }), /untrusted_url/);

  assert.throws(() => parseManifest({
    version: "0.1.2",
    url: "https://owo.dafeiyu.homes/downloads/setup.zip",
    sha256: validHash,
  }), /untrusted_url/);

  assert.throws(() => parseManifest({
    version: "0.1.2",
    url: "https://owo.dafeiyu.homes/downloads/setup.exe",
    sha256: "short",
  }), /invalid_sha256/);

  assert.equal(selectUpdateOrigin(true, "http://127.0.0.1:9999"), DEFAULT_UPDATE_ORIGIN);
  assert.equal(selectUpdateOrigin(false, "http://127.0.0.1:9999"), "http://127.0.0.1:9999");
});

test("check transitions cleanly for up_to_date, available, and background vs manual errors", async t => {
  const { userDataDir, downloadDir } = makeTempDirs(t);
  let nextResponse = null;
  let clock = 1_000_000;
  const updater = new DesktopUpdater({
    currentVersion: "0.1.1",
    userDataDir,
    downloadDir,
    now: () => clock,
    fetch: async () => nextResponse(),
  });

  nextResponse = () => ({ ok: true, json: async () => ({
    version: "0.1.1",
    url: "https://owo.dafeiyu.homes/downloads/OwO-Agent-Setup-0.1.1-x64.exe",
    sha256: "b".repeat(64),
  }) });
  const same = await updater.check({ manual: true });
  assert.equal(same.phase, "up_to_date");

  nextResponse = () => { throw new Error("network down"); };
  const silentErr = await updater.check({ manual: false });
  assert.equal(silentErr.phase, "up_to_date");
  assert.equal(silentErr.error, null);

  const manualErr = await updater.check({ manual: true });
  assert.equal(manualErr.phase, "error");
  assert.match(manualErr.error, /检查更新失败/);

  nextResponse = () => ({ ok: true, json: async () => ({
    version: "0.1.2",
    url: "https://owo.dafeiyu.homes/downloads/OwO-Agent-Setup-0.1.2-x64.exe",
    sha256: "c".repeat(64),
    size: 4096,
    notes: ["新增自动更新体验"],
  }) });
  const avail = await updater.check({ manual: true });
  assert.equal(avail.phase, "available");
  assert.equal(avail.latest.version, "0.1.2");
  assert.deepEqual(avail.latest.notes, ["新增自动更新体验"]);
});

test("download streams installer, verifies SHA-256, cleans bad part, and install launches EXE", async t => {
  const { userDataDir, downloadDir } = makeTempDirs(t);
  const payload = Buffer.from("MZ-fake-nsis-installer-payload-" + "x".repeat(4096));
  const goodHash = sha256Of(payload);
  let serveBadBytes = true;
  let clock = 1000;
  const launched = [];
  let beforeInstallCalled = 0;

  const updater = new DesktopUpdater({
    currentVersion: "0.1.1",
    userDataDir,
    downloadDir,
    now: () => (clock += 200),
    launchInstaller: async filePath => { launched.push(filePath); },
    onBeforeInstall: () => { beforeInstallCalled += 1; },
    fetch: async url => {
      if (url.endsWith("/latest.json")) {
        return {
          ok: true,
          json: async () => ({
            version: "0.1.2",
            url: "https://owo.dafeiyu.homes/downloads/OwO-Agent-Setup-0.1.2-x64.exe",
            sha256: goodHash,
            size: payload.length,
          }),
        };
      }
      const chunks = serveBadBytes ? [Buffer.from("corrupted")] : [payload.subarray(0, 1024), payload.subarray(1024)];
      return {
        ok: true,
        headers: { get: k => (k.toLowerCase() === "content-length" ? String(payload.length) : null) },
        body: new ReadableStream({
          start(controller) {
            for (const c of chunks) controller.enqueue(c);
            controller.close();
          },
        }),
      };
    },
  });

  await updater.check({ manual: true });
  const failed = await updater.download();
  assert.equal(failed.phase, "error");
  assert.match(failed.error, /校验失败/);
  assert.equal(fs.existsSync(path.join(downloadDir, "OwO-Agent-Setup-0.1.2-x64.exe.part")), false);

  serveBadBytes = false;
  const events = [];
  updater.onChange = s => events.push({ phase: s.phase, percent: s.progress?.percent ?? null });
  const done = await updater.download();
  assert.equal(done.phase, "downloaded");
  assert.equal(done.progress.percent, 100);
  assert.ok(fs.existsSync(done.downloadedPath));
  assert.ok(events.some(e => e.phase === "downloading"));

  await updater.install();
  assert.deepEqual(launched, [done.downloadedPath]);
  assert.equal(beforeInstallCalled, 1);

  // Subsequent instance recognizes verified installer already cached on disk
  const restarted = new DesktopUpdater({
    currentVersion: "0.1.1",
    userDataDir,
    downloadDir,
    fetch: async () => ({
      ok: true,
      json: async () => ({
        version: "0.1.2",
        url: "https://owo.dafeiyu.homes/downloads/OwO-Agent-Setup-0.1.2-x64.exe",
        sha256: goodHash,
        size: payload.length,
      }),
    }),
  });
  const rechecked = await restarted.check({ manual: false });
  assert.equal(rechecked.phase, "downloaded");
  assert.equal(rechecked.downloadedPath, done.downloadedPath);
});

test("startup removes completed installers but preserves newer and unrelated files", t => {
  const { downloadDir, userDataDir } = makeTempDirs(t);
  fs.mkdirSync(downloadDir, { recursive: true });
  const installed = [
    "OwO-Agent-Setup-0.1.4-x64.exe",
    "OwO-Agent-Setup-0.1.6-x64.exe",
    "OwO-Agent-Setup-0.1.7-x64.exe",
    "OwO-Agent-Setup-0.1.10-x64.exe",
  ];
  const retained = [
    "OwO-Agent-Setup-0.1.11-x64.exe",
    "OwO-Agent-Setup-0.1.11-x64.exe.part",
    "OwO-Agent-Setup-0.1.4-x64.exe.backup",
    "OwO-Agent-Setup-0.1.4-x86.exe",
    "manual-download.exe",
  ];
  for (const name of [...installed, ...retained]) fs.writeFileSync(path.join(downloadDir, name), name);
  const updater = new DesktopUpdater({ currentVersion: "0.1.10", userDataDir, downloadDir });
  assert.equal(fs.readdirSync(downloadDir).length, installed.length + retained.length);
  updater.cleanupCompletedInstallers();
  assert.deepEqual(fs.readdirSync(downloadDir).sort(), retained.sort());
  assert.equal(updater.status().phase, "idle");

  // Cleanup is best effort, synchronous and never prevents update checks.
  const missing = new DesktopUpdater({ currentVersion: "0.1.10", userDataDir, downloadDir: path.join(downloadDir, "missing") });
  assert.doesNotThrow(() => missing.cleanupCompletedInstallers());
  assert.equal(missing.status().phase, "idle");
});

test("startup never follows installer-named links or removes directories", t => {
  const { root, downloadDir, userDataDir } = makeTempDirs(t);
  const outside = path.join(root, "outside.exe");
  fs.writeFileSync(outside, "preserve");
  fs.mkdirSync(downloadDir, { recursive: true });
  const name = "OwO-Agent-Setup-0.1.10-x64.exe";
  fs.mkdirSync(path.join(downloadDir, name));
  assert.doesNotThrow(() => new DesktopUpdater({ currentVersion: "0.1.10", userDataDir, downloadDir }).cleanupCompletedInstallers());
  assert.equal(fs.readFileSync(outside, "utf8"), "preserve");
  assert.equal(fs.statSync(path.join(downloadDir, name)).isDirectory(), true);
  if (process.platform === "win32") {
    // Symlink creation may require a developer-mode privilege; skip only that probe.
    try { fs.symlinkSync(outside, path.join(root, "linked.exe"), "file"); }
    catch { t.skip("Windows symlink privilege is unavailable"); return; }
    fs.rmSync(path.join(downloadDir, name), { recursive: true });
    fs.renameSync(path.join(root, "linked.exe"), path.join(downloadDir, name));
  } else {
    fs.rmSync(path.join(downloadDir, name), { recursive: true });
    fs.symlinkSync(outside, path.join(downloadDir, name), "file");
  }
  new DesktopUpdater({ currentVersion: "0.1.10", userDataDir, downloadDir }).cleanupCompletedInstallers();
  assert.equal(fs.lstatSync(path.join(downloadDir, name)).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(outside, "utf8"), "preserve");
});

test("cleanup refuses an installer cache rooted at a directory link", t => {
  const { root, downloadDir, userDataDir } = makeTempDirs(t);
  const outside = path.join(root, "outside-cache");
  fs.mkdirSync(outside);
  const target = path.join(outside, "OwO-Agent-Setup-0.1.10-x64.exe");
  fs.writeFileSync(target, "keep");
  fs.symlinkSync(outside, downloadDir, process.platform === "win32" ? "junction" : "dir");
  const updater = new DesktopUpdater({ currentVersion: "0.1.11", userDataDir, downloadDir });
  updater.cleanupCompletedInstallers();
  assert.equal(fs.readFileSync(target, "utf8"), "keep");
});

test("setAutoCheck persists across DesktopUpdater instances", t => {
  const { userDataDir, downloadDir } = makeTempDirs(t);
  const first = new DesktopUpdater({ currentVersion: "0.1.1", userDataDir, downloadDir });
  assert.equal(first.autoCheckEnabled(), true);
  first.setAutoCheck(false);

  const second = new DesktopUpdater({ currentVersion: "0.1.1", userDataDir, downloadDir });
  assert.equal(second.autoCheckEnabled(), false);
});
