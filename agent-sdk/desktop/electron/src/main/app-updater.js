"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const DEFAULT_UPDATE_ORIGIN = "https://owo.dafeiyu.homes";
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const CHECK_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(String(a || "").trim());
  const mb = SEMVER_RE.exec(String(b || "").trim());
  if (!ma || !mb) throw new Error("updater/invalid_semver");
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function parseManifest(raw, allowedOrigin = DEFAULT_UPDATE_ORIGIN) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("updater/invalid_manifest");
  }
  const version = String(raw.version || "").trim();
  if (!SEMVER_RE.test(version)) {
    throw new Error("updater/invalid_version");
  }
  const sha256 = String(raw.sha256 || "").trim().toLowerCase();
  if (!SHA256_RE.test(sha256)) {
    throw new Error("updater/invalid_sha256");
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(String(raw.url || "").trim());
  } catch {
    throw new Error("updater/invalid_url");
  }
  const expectedOrigin = new URL(allowedOrigin).origin;
  if (
    parsedUrl.origin !== expectedOrigin ||
    !parsedUrl.pathname.startsWith("/downloads/") ||
    !parsedUrl.pathname.toLowerCase().endsWith(".exe")
  ) {
    throw new Error("updater/untrusted_url");
  }
  const sizeNum = Number(raw.size);
  const size = Number.isInteger(sizeNum) && sizeNum > 0 ? sizeNum : null;
  const releasedAt = typeof raw.released_at === "string" && raw.released_at.trim()
    ? raw.released_at.trim()
    : null;
  const notes = Array.isArray(raw.notes)
    ? raw.notes.slice(0, 10).map(item => String(item || "").trim()).filter(Boolean)
    : [];
  return {
    version,
    sha256,
    url: parsedUrl.href,
    size,
    released_at: releasedAt,
    notes,
  };
}

function selectUpdateOrigin(isPackaged, devOrigin) {
  if (isPackaged || !devOrigin) return DEFAULT_UPDATE_ORIGIN;
  const url = new URL(String(devOrigin).trim());
  if (
    url.origin !== String(devOrigin).trim() ||
    url.protocol !== "http:" ||
    (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")
  ) {
    throw new Error("OWO_UPDATE_DEV_ORIGIN must be a loopback HTTP origin");
  }
  return url.origin;
}

async function fileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex").toLowerCase()));
  });
}

class DesktopUpdater {
  constructor({
    currentVersion,
    origin = DEFAULT_UPDATE_ORIGIN,
    userDataDir,
    downloadDir,
    fetch = globalThis.fetch,
    openExternal,
    launchInstaller,
    onBeforeInstall,
    now = Date.now,
    onChange = () => {},
  }) {
    if (!SEMVER_RE.test(String(currentVersion || "").trim())) {
      throw new Error("updater/invalid_current_version");
    }
    this.currentVersion = String(currentVersion).trim();
    this.origin = new URL(origin).origin;
    this.userDataDir = userDataDir;
    this.downloadDir = downloadDir;
    this.fetch = fetch;
    this.openExternal = openExternal;
    this.launchInstaller = launchInstaller;
    this.onBeforeInstall = onBeforeInstall;
    this.now = now;
    this.onChange = onChange;

    this.prefPath = userDataDir ? path.join(userDataDir, "updater-pref.json") : null;
    this.autoCheck = this._readPref();
    this.phase = "idle";
    this.latest = null;
    this.progress = null;
    this.downloadedPath = null;
    this.checkedAt = null;
    this.error = null;
    this._checkInFlight = null;
    this._downloadInFlight = null;
  }

  // Call after the installed client has successfully loaded its window.
  // Remove only installers at or below the running version: a newer pending update
  // must survive, as must unrelated files and failed/in-progress downloads.
  cleanupCompletedInstallers() {
    let names;
    try {
      if (!SEMVER_RE.test(this.currentVersion) || !this.downloadDir || !fs.lstatSync(this.downloadDir).isDirectory()) return;
      names = fs.readdirSync(this.downloadDir);
    } catch { return; }
    for (const name of names) {
      const match = /^OwO-Agent-Setup-(\d+\.\d+\.\d+)-x64\.exe$/.exec(name);
      if (!match || compareSemver(match[1], this.currentVersion) > 0) continue;
      const target = path.join(this.downloadDir, name);
      try {
        // Refuse directories, junctions and links; never recurse out of the cache.
        if (!fs.lstatSync(target).isFile()) continue;
        fs.rmSync(target, { force: true });
        if (this.downloadedPath && path.resolve(this.downloadedPath) === path.resolve(target)) this.downloadedPath = null;
      } catch { /* A locked installer may be retried on the next startup. */ }
    }
  }

  _readPref() {
    if (!this.prefPath) return true;
    try {
      const raw = JSON.parse(fs.readFileSync(this.prefPath, "utf8"));
      if (raw && typeof raw.autoCheck === "boolean") return raw.autoCheck;
    } catch {
      // ignore missing/corrupt pref
    }
    return true;
  }

  _writePref() {
    if (!this.prefPath) return;
    try {
      fs.mkdirSync(path.dirname(this.prefPath), { recursive: true });
      fs.writeFileSync(this.prefPath, JSON.stringify({ autoCheck: this.autoCheck }, null, 2), "utf8");
    } catch {
      // best effort
    }
  }

  autoCheckEnabled() {
    return this.autoCheck;
  }

  setAutoCheck(enabled) {
    this.autoCheck = Boolean(enabled);
    this._writePref();
    const snapshot = this.status();
    this.onChange(snapshot);
    return snapshot;
  }

  status() {
    return {
      currentVersion: this.currentVersion,
      autoCheck: this.autoCheck,
      phase: this.phase,
      latest: this.latest ? { ...this.latest, notes: [...this.latest.notes] } : null,
      progress: this.progress ? { ...this.progress } : null,
      downloadedPath: this.downloadedPath,
      checkedAt: this.checkedAt,
      error: this.error,
    };
  }

  _emit() {
    const snapshot = this.status();
    try {
      this.onChange(snapshot);
    } catch {
      // keep updater resilient
    }
    return snapshot;
  }

  _targetInstallerPath(version) {
    return path.join(this.downloadDir, `OwO-Agent-Setup-${version}-x64.exe`);
  }

  async check({ manual = false } = {}) {
    if (this.phase === "downloading" || this.phase === "installing") {
      return this.status();
    }
    if (this._checkInFlight) {
      return this._checkInFlight;
    }
    this._checkInFlight = this._runCheck({ manual }).finally(() => {
      this._checkInFlight = null;
    });
    return this._checkInFlight;
  }

  async _runCheck({ manual }) {
    const prevPhase = this.phase;
    if (manual || this.phase === "idle" || this.phase === "up_to_date" || this.phase === "error") {
      this.phase = "checking";
      this.error = null;
      this._emit();
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
    try {
      const response = await this.fetch(`${this.origin}/downloads/latest.json`, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response || !response.ok) {
        throw new Error(`updater/http_${response?.status || "failed"}`);
      }
      const raw = await response.json();
      const manifest = parseManifest(raw, this.origin);
      this.checkedAt = new Date(this.now()).toISOString();
      this.latest = manifest;
      this.error = null;
      this.progress = null;

      if (compareSemver(manifest.version, this.currentVersion) > 0) {
        const candidate = this._targetInstallerPath(manifest.version);
        let ready = false;
        if (fs.existsSync(candidate)) {
          try {
            const actualHash = await fileSha256(candidate);
            ready = actualHash === manifest.sha256;
          } catch {
            ready = false;
          }
        }
        this.downloadedPath = ready ? candidate : null;
        this.phase = ready ? "downloaded" : "available";
      } else {
        this.downloadedPath = null;
        this.phase = "up_to_date";
      }
      return this._emit();
    } catch {
      if (manual) {
        this.phase = "error";
        this.error = "检查更新失败，请检查网络连接或前往官网手动下载";
      } else {
        this.phase = prevPhase === "checking" ? "idle" : prevPhase;
        this.error = null;
      }
      return this._emit();
    } finally {
      clearTimeout(timer);
    }
  }

  async download() {
    if (this._downloadInFlight) return this._downloadInFlight;
    if (!this.latest || compareSemver(this.latest.version, this.currentVersion) <= 0) {
      return this.status();
    }
    if (this.phase === "downloaded" && this.downloadedPath && fs.existsSync(this.downloadedPath)) {
      return this.status();
    }
    if (this.phase !== "available" && this.phase !== "error") {
      return this.status();
    }
    this._downloadInFlight = this._runDownload().finally(() => {
      this._downloadInFlight = null;
    });
    return this._downloadInFlight;
  }

  async _runDownload() {
    const targetManifest = this.latest;
    const finalPath = this._targetInstallerPath(targetManifest.version);
    const partPath = `${finalPath}.part`;

    fs.mkdirSync(this.downloadDir, { recursive: true });
    this.phase = "downloading";
    this.error = null;
    this.downloadedPath = null;
    this.progress = { percent: 0, transferred: 0, total: targetManifest.size || 0 };
    this._emit();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    let writer = null;
    try {
      const response = await this.fetch(targetManifest.url, { signal: controller.signal });
      if (!response || !response.ok || !response.body) {
        throw new Error(`updater/download_http_${response?.status || "failed"}`);
      }
      const headerTotal = Number(response.headers?.get?.("content-length") || 0);
      const total = targetManifest.size || (Number.isFinite(headerTotal) && headerTotal > 0 ? headerTotal : 0);

      const hash = createHash("sha256");
      writer = fs.createWriteStream(partPath);
      let transferred = 0;
      let lastEmit = 0;

      const writeChunk = async buf => {
        const chunk = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
        hash.update(chunk);
        transferred += chunk.length;
        if (!writer.write(chunk)) {
          await new Promise((resolve, reject) => {
            writer.once("drain", resolve);
            writer.once("error", reject);
          });
        }
        const nowMs = this.now();
        if (nowMs - lastEmit >= 120) {
          lastEmit = nowMs;
          const percent = total > 0 ? Math.min(99, Math.round((transferred * 100) / total)) : 0;
          this.progress = { percent, transferred, total };
          this._emit();
        }
      };

      if (typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length > 0) await writeChunk(value);
        }
      } else {
        for await (const value of response.body) {
          if (value && value.length > 0) await writeChunk(value);
        }
      }

      await new Promise((resolve, reject) => {
        writer.once("finish", resolve);
        writer.once("error", reject);
        writer.end();
      });
      writer = null;

      const digest = hash.digest("hex").toLowerCase();
      if (digest !== targetManifest.sha256) {
        await fs.promises.rm(partPath, { force: true }).catch(() => {});
        this.phase = "error";
        this.progress = null;
        this.downloadedPath = null;
        this.error = "安装包校验失败，请重试或通过浏览器手动下载";
        return this._emit();
      }

      await fs.promises.rm(finalPath, { force: true }).catch(() => {});
      await fs.promises.rename(partPath, finalPath);

      this.phase = "downloaded";
      this.downloadedPath = finalPath;
      this.progress = { percent: 100, transferred, total: total || transferred };
      this.error = null;
      return this._emit();
    } catch {
      if (writer) {
        try { writer.destroy(); } catch {}
      }
      await fs.promises.rm(partPath, { force: true }).catch(() => {});
      this.phase = "error";
      this.progress = null;
      this.downloadedPath = null;
      this.error = "下载更新失败，请重试或通过浏览器手动下载";
      return this._emit();
    } finally {
      clearTimeout(timer);
    }
  }

  async install() {
    if (!this.downloadedPath || !this.latest || !fs.existsSync(this.downloadedPath)) {
      this.phase = "error";
      this.downloadedPath = null;
      this.error = "未找到已下载的安装包，请重新下载";
      return this._emit();
    }
    try {
      const digest = await fileSha256(this.downloadedPath);
      if (digest !== this.latest.sha256) {
        await fs.promises.rm(this.downloadedPath, { force: true }).catch(() => {});
        this.phase = "error";
        this.downloadedPath = null;
        this.error = "安装包校验失败，请重试或通过浏览器手动下载";
        return this._emit();
      }
    } catch {
      this.phase = "error";
      this.error = "无法读取本地安装包，请重新下载";
      return this._emit();
    }

    this.phase = "installing";
    this.error = null;
    this._emit();

    await this.launchInstaller(this.downloadedPath);
    if (typeof this.onBeforeInstall === "function") {
      this.onBeforeInstall();
    }
    return this.status();
  }

  openDownload() {
    const target = this.latest?.url || `${this.origin}/#download`;
    return this.openExternal?.(target);
  }
}

module.exports = {
  DEFAULT_UPDATE_ORIGIN,
  compareSemver,
  parseManifest,
  selectUpdateOrigin,
  DesktopUpdater,
};
