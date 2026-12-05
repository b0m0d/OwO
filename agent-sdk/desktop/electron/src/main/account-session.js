"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomBytes, randomUUID } = require("node:crypto");

const ACCOUNT_ORIGIN = "https://owo.dafeiyu.homes";
const SCHEME = "homes.dafeiyu.owo";
const OPEN_LINK = SCHEME + "://auth/open";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const REQUEST_MS = 10 * 60 * 1000;
const VALIDATION_MS = 2 * 60 * 1000;

function readLaunchLink(argv) {
  for (const input of argv) {
    if (typeof input !== "string" || !input.startsWith(SCHEME + "://")) continue;
    try {
      const url = new URL(input);
      if (url.protocol !== SCHEME + ":" || url.host !== "auth" || url.username || url.password || url.hash) continue;
      if (url.pathname === "/open" && !url.search) return { type: "open" };
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (url.pathname === "/callback" && url.searchParams.size === 2 && TOKEN.test(code) && TOKEN.test(state)) {
        return { type: "callback", code, state };
      }
    } catch {
      continue;
    }
  }
  return null;
}

function selectAccountOrigin(isPackaged, devOrigin) {
  if (isPackaged || !devOrigin) return ACCOUNT_ORIGIN;
  const url = new URL(devOrigin);
  if (url.origin !== devOrigin || url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
    throw new Error("OWO_ACCOUNT_DEV_ORIGIN must be a loopback HTTP origin");
  }
  return url.origin;
}

class DesktopAccount {
  constructor({ origin, dir, safeStorage, openExternal, fetch = globalThis.fetch, now = Date.now, onChange = () => {} }) {
    this.origin = origin;
    this.dir = dir;
    this.codec = safeStorage;
    this.openExternal = openExternal;
    this.fetch = fetch;
    this.now = now;
    this.onChange = onChange;
    this.session = null;
    this.trialRequest = null;
    this.revision = 0;
    this.phase = "checking";
  }

  authorized() {
    return Boolean(this.session && this.now() < this.session.validUntil);
  }

  status() {
    return {
      phase: this.phase,
      email: this.authorized() ? this.session.email : "",
    };
  }

  update(phase) {
    this.phase = phase;
    this.onChange(this.status());
  }

  read(name) {
    let encrypted;
    try { encrypted = fs.readFileSync(path.join(this.dir, name + ".secure")); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    this.requireEncryption();
    const record = JSON.parse(this.codec.decryptString(encrypted));
    return record.origin === this.origin ? record : null;
  }

  requireEncryption() {
    if (!this.codec.isEncryptionAvailable() || this.codec.getSelectedStorageBackend?.() === "basic_text") {
      throw new Error("account/encryption_unavailable");
    }
  }

  write(name, value) {
    this.requireEncryption();
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const target = path.join(this.dir, name + ".secure");
    const temporary = target + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temporary, this.codec.encryptString(JSON.stringify({ ...value, origin: this.origin })), { mode: 0o600 });
      fs.renameSync(temporary, target);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  remove(name) {
    try { fs.rmSync(path.join(this.dir, name + ".secure"), { force: true }); }
    catch { /* Server validation still governs session access. */ }
  }

  async request(route, options = {}) {
    return this.fetch(this.origin + "/account/api/" + route, {
      ...options, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8_000),
    });
  }

  activate(token, user) {
    if (!TOKEN.test(token) || typeof user.email !== "string" || !Number.isSafeInteger(user.expiresAt) ||
        user.expiresAt <= this.now()) throw new Error("account/invalid_session");
    if (this.session?.token !== token) this.trialRequest = null;
    this.session = { token, email: user.email, validUntil: Math.min(user.expiresAt, this.now() + VALIDATION_MS) };
    this.update("signed_in");
  }

  pending() {
    const record = this.read("login-request");
    return record && TOKEN.test(record.state) && TOKEN.test(record.verifier) && record.expiresAt > this.now()
      ? record : null;
  }

  async restore() {
    if (this.running || this.authorized()) return;
    this.running = true;
    this.update("checking");
    try {
      let saved;
      try { saved = this.read("desktop-session"); }
      catch { this.update("storage_error"); return; }
      if (saved && TOKEN.test(saved.token)) {
        await this.checkSession(saved.token, this.revision);
      } else {
        this.update(this.pending() ? "waiting" : "signed_out");
      }
    } catch {
      this.update("unavailable");
    } finally {
      this.running = false;
    }
  }

  async begin() {
    if (this.running || this.authorized()) return;
    const verifier = randomBytes(32).toString("base64url");
    const state = randomBytes(32).toString("base64url");
    const url = new URL("/account/", this.origin);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
    try {
      this.write("login-request", { state, verifier, expiresAt: this.now() + REQUEST_MS });
    } catch {
      this.update("storage_error");
      return;
    }
    this.update("waiting");
    try { await this.openExternal(url.href); }
    catch { if (this.phase === "waiting") this.update("browser_error"); }
  }

  async exchange({ state, code }) {
    if (this.running || this.authorized()) return;
    this.running = true;
    try {
      let pending;
      try { pending = this.pending(); }
      catch { this.update("storage_error"); return; }
      if (!pending || pending.state !== state) {
        this.update("invalid_callback");
        return;
      }
      this.update("verifying");
      const response = await this.request("desktop/exchange", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state, code, code_verifier: pending.verifier }),
      });
      if (response.status === 401 || response.status === 400) {
        this.update("invalid_callback");
        return;
      }
      if (!response.ok) throw new Error("account/exchange_unavailable");
      const user = await response.json();
      if (!TOKEN.test(user.token) || typeof user.email !== "string" || !Number.isSafeInteger(user.expiresAt) ||
          user.expiresAt <= this.now()) throw new Error("account/invalid_session");
      try { this.write("desktop-session", { token: user.token }); }
      catch {
        await this.revoke(user.token);
        this.update("storage_error");
        return;
      }
      this.remove("login-request");
      this.activate(user.token, user);
    } catch {
      this.update("unavailable");
    } finally {
      this.running = false;
    }
  }

  async checkSession(token, revision) {
    const response = await this.request("desktop/session", { headers: { Authorization: "Bearer " + token } });
    if (revision !== this.revision) return;
    if (response.status === 401) {
      this.session = null;
      this.remove("desktop-session");
      this.update("signed_out");
      return;
    }
    if (!response.ok) throw new Error("account/session_unavailable");
    const user = await response.json();
    if (revision === this.revision) this.activate(token, user);
  }

  async validate() {
    if (this.running || !this.session) return;
    this.running = true;
    const revision = this.revision;
    try { await this.checkSession(this.session.token, revision); }
    catch {
      if (revision === this.revision && !this.authorized()) {
        this.session = null;
        this.update("unavailable");
      }
    } finally {
      this.running = false;
    }
  }

  async sessionRequest(route, method = "GET", body) {
    if (!this.authorized()) return { status: "signed_out" };
    const { token } = this.session;
    const sameSession = () => this.session?.token === token && this.authorized();
    try {
      const headers = { Authorization: "Bearer " + token };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const response = await this.request(route, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!sameSession() || response.status === 401) return { status: "signed_out" };
      if (route === "desktop/native/validate" && response.status === 403) return { status: "denied" };
      if (!response.ok) return { status: "unavailable" };
      const data = await response.json();
      if (!sameSession()) return { status: "signed_out" };
      if (!data || typeof data !== "object") return { status: "unavailable" };
      return { status: "ready", data };
    } catch {
      return { status: sameSession() ? "unavailable" : "signed_out" };
    }
  }

  async hostedWorkAvailability() {
    if (!this.authorized()) return null;
    const revision = this.revision;
    const { token } = this.session;
    const saved = this.hostedWorkPlan;
    if (saved?.revision === revision && saved.token === token && saved.until > this.now()) {
      return saved.enabled;
    }
    const { status, data } = await this.sessionRequest("plan");
    if (revision !== this.revision || token !== this.session?.token || !this.authorized() ||
        status !== "ready") return null;
    // An older reachable Accounts service has no hosted Work route.
    const enabled = data.hosted_work_available === true;
    this.hostedWorkPlan = { revision, token, enabled, until: this.now() + 30_000 };
    return enabled;
  }

  async hostedCompletion(body, eventId, work = false) {
    const error = (status, code) => ({ status, body: { error: code } });
    if (!this.authorized()) return error(401, "login_required");
    const { token } = this.session;
    const revision = this.revision;
    if (typeof eventId !== "string" || !/^[A-Za-z0-9_-]{16,96}$/.test(eventId)) {
      return error(400, "idempotency_key_required");
    }
    try {
      const response = await this.fetch(this.origin + (work ? "/account/api/hosted/work/completions" : "/account/api/hosted/chat/completions"), {
        method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(work ? 120_000 : 57_000),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Idempotency-Key": eventId },
        body,
      });
      const result = await response.json();
      if (revision !== this.revision || token !== this.session?.token) return error(401, "login_required");
      if (!result || typeof result !== "object") return error(502, "hosted_response_invalid");
      return { status: response.status, body: result };
    } catch {
      return error(502, "hosted_outcome_unknown");
    }
  }

  async takeTrialPrompt() {
    const token = this.session?.token;
    const { status, data } = await this.sessionRequest("plan");
    if (status !== "ready" || this.session?.token !== token ||
        data.trial?.status !== "eligible" || typeof data.account_id !== "string" ||
        !TOKEN.test(data.account_id)) return false;

    try {
      const shown = this.read("trial-prompts")?.accountIds ?? [];
      if (shown.includes(data.account_id)) return false;
      this.write("trial-prompts", { accountIds: [...shown, data.account_id] });
      return true;
    } catch {
      return false;
    }
  }

  startTrial() {
    if (!this.authorized()) return Promise.resolve({ status: "signed_out" });
    if (this.trialRequest) return this.trialRequest;
    const pending = this.sessionRequest("trial/start", "POST").then(({ status, data }) =>
      status === "ready" ? { status, plan: data.plan, trial: data.trial } : { status }
    ).finally(() => {
      if (this.trialRequest === pending) this.trialRequest = null;
    });
    this.trialRequest = pending;
    return pending;
  }

  async usageSummary(days) {
    if (days !== 7 && days !== 14 && days !== 30) throw new RangeError("account/invalid_usage_period");
    if (this.trialRequest) {
      const token = this.session?.token;
      await this.trialRequest;
      if (this.session?.token !== token) return { status: "signed_out" };
    }
    const { status, data } = await this.sessionRequest("usage/summary?days=" + days);
    if (status !== "ready") return { status };
    const { plan, trial, weekly, monthly, by_day, by_model, metering_enabled, deepseek_pricing } = data;
    return { status, usage: { plan, trial, weekly, monthly, by_day, by_model, metering_enabled, deepseek_pricing } };
  }

  async revoke(token) {
    try { await this.request("desktop/session", { method: "DELETE", headers: { Authorization: "Bearer " + token } }); }
    catch { /* The local session has already been discarded. */ }
  }

  async signOut() {
    this.revision += 1;
    const binding = this.session;
    this.session = null;
    this.trialRequest = null;
    this.remove("desktop-session");
    this.remove("login-request");
    this.update("signed_out");
    if (binding) await this.revoke(binding.token);
  }
}

module.exports = { DesktopAccount, OPEN_LINK, SCHEME, readLaunchLink, selectAccountOrigin };
