import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { CREDIT_SCALE, DAY_MS, creditDate, creditWindows, deepSeekPricing, priceUsage, pricing, usageRate } from "./pricing.mjs";

export const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const GRANT_MS = 2 * 60 * 1000;
const REGISTRATION_MS = 10 * 60 * 1000;
const RESEND_MS = 60_000;
const REGISTRATION_ATTEMPTS = 5;
const EVENT_ID = /^[a-zA-Z0-9._:-]{1,128}$/;
const OPAQUE_ID = /^[a-zA-Z0-9_-]{43}$/;
const AUTHORIZATION_MS = 15 * 60 * 1000;
const derive = promisify(scrypt);
const dummySalt = randomBytes(16);
const dummyHash = randomBytes(64);
export const randomToken = () => randomBytes(32).toString("base64url");
export const digest = value => createHash("sha256").update(value).digest("base64url");

export function normalizeEmail(value) {
  if (typeof value !== "string") return "";
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ? email : "";
}

export function validNewPassword(password) {
  return typeof password === "string" && password.length >= 15 && password.length <= 128;
}

function registrationDigest(key, email, nonce, code) {
  return createHmac("sha256", key).update(JSON.stringify([email, nonce, code])).digest();
}

function validateUsageEvent({ account_id, event_id }) {
  if (typeof account_id !== "string" || !OPAQUE_ID.test(account_id) ||
      typeof event_id !== "string" || !EVENT_ID.test(event_id)) {
    throw new RangeError("invalid_usage");
  }
}

function authorizationReceipt(authorization, duplicate) {
  return {
    allowed: true,
    duplicate,
    authorization_id: authorization.authorization_id,
    reserved_credits: authorization.reserved_units / CREDIT_SCALE,
    at_ms: authorization.at_ms,
    expires_at: new Date(authorization.expires_at).toISOString(),
  };
}

async function passwordHash(password, salt) {
  return derive(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
}

export class AccountStore {
  constructor(file, now = Date.now) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.now = now;
    this.db = new DatabaseSync(file);
    this.db.exec(
      "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;" +
      "CREATE TABLE IF NOT EXISTS accounts (email TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, email TEXT NOT NULL REFERENCES accounts(email), kind TEXT NOT NULL, expires INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS grants (hash TEXT PRIMARY KEY, session_hash TEXT NOT NULL REFERENCES sessions(hash) ON DELETE CASCADE, state TEXT NOT NULL, challenge TEXT NOT NULL, expires INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS registration_codes (email TEXT PRIMARY KEY, nonce TEXT NOT NULL, hash BLOB NOT NULL, sent INTEGER NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0);"
    );
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS account_plans (
        account_id TEXT PRIMARY KEY NOT NULL,
        email TEXT NOT NULL UNIQUE REFERENCES accounts(email) ON DELETE CASCADE,
        base_plan TEXT NOT NULL DEFAULT 'free' CHECK (base_plan IN ('free', 'pro', 'ultra')),
        trial_started_at INTEGER,
        trial_ends_at INTEGER,
        CHECK ((trial_started_at IS NULL AND trial_ends_at IS NULL) OR
               (trial_started_at IS NOT NULL AND trial_ends_at IS NOT NULL AND trial_ends_at > trial_started_at))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS credit_usage (
        account_id TEXT NOT NULL REFERENCES account_plans(account_id) ON DELETE CASCADE,
        event_id TEXT NOT NULL,
        at_ms INTEGER NOT NULL,
        usage_date TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL,
        cached_prompt_tokens INTEGER NOT NULL,
        completion_tokens INTEGER NOT NULL,
        credit_units INTEGER NOT NULL CHECK (credit_units > 0),
        pricing_version TEXT NOT NULL,
        PRIMARY KEY (account_id, event_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS credit_usage_account_date ON credit_usage (account_id, usage_date);
      CREATE TABLE IF NOT EXISTS credit_authorizations (
        account_id TEXT NOT NULL REFERENCES account_plans(account_id) ON DELETE CASCADE,
        event_id TEXT NOT NULL,
        authorization_id TEXT NOT NULL UNIQUE,
        at_ms INTEGER NOT NULL,
        usage_date TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        model TEXT NOT NULL,
        max_prompt_tokens INTEGER NOT NULL,
        max_completion_tokens INTEGER NOT NULL,
        reserved_units INTEGER NOT NULL CHECK (reserved_units > 0),
        rate TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'settled', 'released')),
        PRIMARY KEY (account_id, event_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pending_credit_authorizations
        ON credit_authorizations (account_id, expires_at) WHERE state = 'pending';
    `);
  }

  transaction(action) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async setAccount(email, password) {
    email = normalizeEmail(email);
    if (!email || !validNewPassword(password)) {
      throw new Error("邮箱无效或密码长度不在 15–128 字符之间");
    }
    const salt = randomBytes(16);
    const hash = await passwordHash(password, salt);
    this.transaction(() => {
      this.db.prepare(
        "INSERT INTO accounts (email, salt, hash) VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET salt = excluded.salt, hash = excluded.hash"
      ).run(email, salt.toString("base64url"), hash.toString("base64url"));
      this.db.prepare("DELETE FROM sessions WHERE email = ?").run(email);
    });
  }

  issueRegistrationCode(email, code, key) {
    return this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM accounts WHERE email = ?").get(email)) return null;
      const now = this.now();
      const prior = this.db.prepare("SELECT sent FROM registration_codes WHERE email = ?").get(email);
      if (prior && prior.sent + RESEND_MS > now) return null;
      const nonce = randomToken();
      const hash = registrationDigest(key, email, nonce, code);
      this.db.prepare(
        "INSERT INTO registration_codes (email, nonce, hash, sent, expires) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(email) DO UPDATE SET nonce = excluded.nonce, hash = excluded.hash, " +
        "sent = excluded.sent, expires = excluded.expires, attempts = 0, delivered = 0"
      ).run(email, nonce, hash, now, now + REGISTRATION_MS);
      return nonce;
    });
  }

  markRegistrationDelivered(email, nonce) {
    this.db.prepare("UPDATE registration_codes SET delivered = 1 WHERE email = ? AND nonce = ?").run(email, nonce);
  }

  async register(email, password, code, key) {
    const nonce = this.transaction(() => {
      const record = this.db.prepare(
        "SELECT nonce, hash FROM registration_codes WHERE email = ? AND delivered = 1 AND expires > ? AND attempts < ?"
      ).get(email, this.now(), REGISTRATION_ATTEMPTS);
      if (!record) return null;
      if (timingSafeEqual(record.hash, registrationDigest(key, email, record.nonce, code))) return record.nonce;
      this.db.prepare("UPDATE registration_codes SET attempts = attempts + 1 WHERE email = ?").run(email);
      return null;
    });
    if (!nonce) return null;

    const salt = randomBytes(16);
    const hash = await passwordHash(password, salt);
    return this.transaction(() => {
      const now = this.now();
      const consumed = this.db.prepare(
        "DELETE FROM registration_codes WHERE email = ? AND nonce = ? AND expires > ? AND attempts < ?"
      ).run(email, nonce, now, REGISTRATION_ATTEMPTS);
      if (!consumed.changes) return null;
      const inserted = this.db.prepare(
        "INSERT INTO accounts (email, salt, hash) VALUES (?, ?, ?) ON CONFLICT(email) DO NOTHING"
      ).run(email, salt.toString("base64url"), hash.toString("base64url"));
      if (!inserted.changes) return null;
      const session = this.newSession(email, "browser");
      return { ...session, trial: { status: "eligible", started_at: null, ends_at: null } };
    });
  }

  async login(email, password, kind = "browser") {
    const user = this.db.prepare("SELECT salt, hash FROM accounts WHERE email = ?").get(email);
    const salt = user ? Buffer.from(user.salt, "base64url") : dummySalt;
    const expected = user ? Buffer.from(user.hash, "base64url") : dummyHash;
    const hash = await passwordHash(password, salt);
    if (!timingSafeEqual(hash, expected) || !user) return null;
    // Password resets invalidate concurrent attempts that already started hashing.
    return this.transaction(() => {
      const current = this.db.prepare("SELECT hash FROM accounts WHERE email = ?").get(email);
      return current?.hash === user.hash ? this.newSession(email, kind) : null;
    });
  }

  newSession(email, kind) {
    const token = randomToken();
    const expiresAt = this.now() + SESSION_MS;
    this.db.prepare("INSERT INTO sessions (hash, email, kind, expires) VALUES (?, ?, ?, ?)")
      .run(digest(token), email, kind, expiresAt);
    return { token, email, expiresAt };
  }

  session(token, kind) {
    return this.sessionByHash(digest(token), kind);
  }

  sessionByHash(hash, kind) {
    return this.db.prepare(
      "SELECT email, expires AS expiresAt FROM sessions WHERE hash = ? AND kind = ? AND expires > ?"
    ).get(hash, kind, this.now()) || null;
  }

  signOut(token, kind) {
    this.db.prepare("DELETE FROM sessions WHERE hash = ? AND kind = ?").run(digest(token), kind);
  }

  grant(sessionToken, state, challenge) {
    const code = randomToken();
    this.db.prepare("INSERT INTO grants (hash, session_hash, state, challenge, expires) VALUES (?, ?, ?, ?, ?)")
      .run(digest(code), digest(sessionToken), state, challenge, this.now() + GRANT_MS);
    return code;
  }

  exchange(code, state, verifier) {
    return this.transaction(() => {
      const codeHash = digest(code);
      const grant = this.db.prepare(
        "SELECT sessions.email FROM grants JOIN sessions ON sessions.hash = grants.session_hash " +
        "WHERE grants.hash = ? AND grants.expires > ? AND sessions.expires > ? AND sessions.kind = 'browser' " +
        "AND grants.state = ? AND grants.challenge = ?"
      ).get(codeHash, this.now(), this.now(), state, digest(verifier));
      if (!grant) return null;
      this.db.prepare("DELETE FROM grants WHERE hash = ?").run(codeHash);
      return this.newSession(grant.email, "desktop");
    });
  }

  billingAccount(email) {
    const find = this.db.prepare("SELECT * FROM account_plans WHERE email = ?");
    const account = find.get(email);
    if (account) return account;
    this.db.prepare("INSERT INTO account_plans (account_id, email) VALUES (?, ?) ON CONFLICT(email) DO NOTHING")
      .run(randomToken(), email);
    return find.get(email);
  }

  planSnapshot(account, now) {
    const { account_id, base_plan, trial_started_at, trial_ends_at } = account;
    const active = base_plan === "free" && trial_started_at !== null && trial_started_at <= now && now < trial_ends_at;
    const plan = active ? "pro" : base_plan;
    const trialStatus = base_plan !== "free" ? "unavailable"
      : active ? "active" : trial_started_at === null ? "eligible" : "expired";
    const limits = pricing.plans[plan];
    const { day, weeklyStart, monthlyStart, weeklyReset, monthlyReset } = creditWindows(now);
    const firstDate = weeklyStart < monthlyStart ? weeklyStart : monthlyStart;
    const usage = this.db.prepare(`
      WITH charges AS (
        SELECT usage_date, credit_units AS used, 0 AS held FROM credit_usage
          WHERE account_id = $account AND usage_date BETWEEN $first AND $day
        UNION ALL
        SELECT usage_date, 0, reserved_units FROM credit_authorizations
          WHERE account_id = $account AND state = 'pending' AND expires_at > $now
            AND usage_date BETWEEN $first AND $day
      )
      SELECT COALESCE(SUM(CASE WHEN usage_date >= $week THEN used ELSE 0 END), 0) AS weekly_used,
             COALESCE(SUM(CASE WHEN usage_date >= $month THEN used ELSE 0 END), 0) AS monthly_used,
             COALESCE(SUM(CASE WHEN usage_date >= $week THEN held ELSE 0 END), 0) AS weekly_reserved,
             COALESCE(SUM(CASE WHEN usage_date >= $month THEN held ELSE 0 END), 0) AS monthly_reserved
      FROM charges
    `).get({ $account: account_id, $first: firstDate, $day: day, $now: now, $week: weeklyStart, $month: monthlyStart });
    const quota = (limit, used, reserved, resetsAt) => ({
      limit,
      used: used / CREDIT_SCALE,
      reserved: reserved / CREDIT_SCALE,
      remaining: Math.max(0, limit * CREDIT_SCALE - used - reserved) / CREDIT_SCALE,
      resets_at: new Date(resetsAt).toISOString(),
    });
    return {
      account_id,
      plan,
      base_plan,
      trial: {
        status: trialStatus,
        started_at: trial_started_at === null ? null : new Date(trial_started_at).toISOString(),
        ends_at: trial_ends_at === null ? null : new Date(trial_ends_at).toISOString(),
      },
      timezone: pricing.timezone,
      weekly: quota(limits.weekly_credits, usage.weekly_used, usage.weekly_reserved, weeklyReset),
      monthly: quota(limits.monthly_credits, usage.monthly_used, usage.monthly_reserved, monthlyReset),
    };
  }

  plan(email) {
    return this.planSnapshot(this.billingAccount(email), this.now());
  }

  startTrial(email) {
    return this.transaction(() => {
      const account = this.billingAccount(email);
      const now = this.now();
      if (account.base_plan === "free" && account.trial_started_at === null) {
        account.trial_started_at = now;
        account.trial_ends_at = now + pricing.trial_days * DAY_MS;
        this.db.prepare("UPDATE account_plans SET trial_started_at = ?, trial_ends_at = ? WHERE account_id = ?")
          .run(account.trial_started_at, account.trial_ends_at, account.account_id);
      }
      return this.planSnapshot(account, now);
    });
  }

  usageSummary(email, days) {
    return this.transaction(() => {
      const account = this.billingAccount(email);
      const now = this.now();
      const dates = Array.from({ length: days }, (_, index) => creditDate(now - (days - 1 - index) * DAY_MS));
      const range = [account.account_id, dates[0], dates.at(-1)];
      const totals = this.db.prepare(`
        SELECT usage_date AS date, SUM(credit_units) AS credit_units, COUNT(*) AS calls,
               SUM(prompt_tokens) AS prompt_tokens, SUM(cached_prompt_tokens) AS cached_prompt_tokens,
               SUM(completion_tokens) AS completion_tokens
        FROM credit_usage WHERE account_id = ? AND usage_date BETWEEN ? AND ?
        GROUP BY usage_date
      `).all(...range);
      const byDate = new Map(totals.map(row => [row.date, row]));
      const by_day = dates.map(date => {
        const row = byDate.get(date);
        return {
          date,
          credits: (row?.credit_units ?? 0) / CREDIT_SCALE,
          calls: row?.calls ?? 0,
          prompt_tokens: row?.prompt_tokens ?? 0,
          cached_prompt_tokens: row?.cached_prompt_tokens ?? 0,
          completion_tokens: row?.completion_tokens ?? 0,
        };
      });
      const by_model = this.db.prepare(`
        SELECT model, SUM(credit_units) AS credit_units, COUNT(*) AS calls,
               SUM(prompt_tokens) AS prompt_tokens, SUM(cached_prompt_tokens) AS cached_prompt_tokens,
               SUM(completion_tokens) AS completion_tokens
        FROM credit_usage WHERE account_id = ? AND usage_date BETWEEN ? AND ?
        GROUP BY model
        ORDER BY credit_units DESC, calls DESC, model ASC
      `).all(...range).map(({ credit_units, ...row }) => ({
        ...row,
        credits: credit_units / CREDIT_SCALE,
        total_tokens: row.prompt_tokens + row.completion_tokens,
      }));
      return { ...this.planSnapshot(account, now), deepseek_pricing: deepSeekPricing(now), period_days: days, by_day, by_model };
    });
  }

  creditAuthorization(accountId, eventId) {
    return this.db.prepare("SELECT * FROM credit_authorizations WHERE account_id = ? AND event_id = ?")
      .get(accountId, eventId);
  }

  authorizeCreditUsage(input) {
    validateUsageEvent(input);
    const { account_id, event_id, model, max_prompt_tokens, max_completion_tokens } = input;
    return this.transaction(() => {
      const now = this.now();
      const account = this.db.prepare("SELECT * FROM account_plans WHERE account_id = ?").get(account_id);
      if (!account) return { error: "account_not_found" };

      const previous = this.creditAuthorization(account_id, event_id);
      if (previous) {
        if (previous.model !== model || previous.max_prompt_tokens !== max_prompt_tokens ||
            previous.max_completion_tokens !== max_completion_tokens) return { error: "usage_conflict" };
        if (previous.state === "settled") return { error: "usage_already_recorded" };
        if (previous.state === "released") return { error: "authorization_released" };
        if (previous.expires_at <= now) return { error: "authorization_expired" };
        return authorizationReceipt(previous, true);
      }
      if (this.db.prepare("SELECT 1 FROM credit_usage WHERE account_id = ? AND event_id = ?").get(account_id, event_id)) {
        return { error: "usage_already_recorded" };
      }

      const rate = usageRate(model, now);
      const reservedUnits = priceUsage({
        prompt_tokens: max_prompt_tokens,
        cached_prompt_tokens: 0,
        completion_tokens: max_completion_tokens,
      }, rate);
      const { weekly, monthly } = this.planSnapshot(account, now);
      const limiting = Object.entries({ weekly, monthly })
        .filter(([, quota]) => reservedUnits > Math.round(quota.remaining * CREDIT_SCALE))
        .map(([period]) => period);
      if (limiting.length) {
        return { allowed: false, error: "quota_exceeded", required_credits: reservedUnits / CREDIT_SCALE,
          limiting_periods: limiting, weekly, monthly };
      }

      const authorization = {
        authorization_id: randomToken(), at_ms: now, expires_at: now + AUTHORIZATION_MS, reserved_units: reservedUnits,
      };
      this.db.prepare(`
        INSERT INTO credit_authorizations
          (account_id, event_id, authorization_id, at_ms, usage_date, expires_at, model,
           max_prompt_tokens, max_completion_tokens, reserved_units, rate)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(account_id, event_id, authorization.authorization_id, now, creditDate(now), authorization.expires_at,
        model, max_prompt_tokens, max_completion_tokens, reservedUnits, JSON.stringify(rate));
      return authorizationReceipt(authorization, false);
    });
  }

  recordCreditUsage(input) {
    validateUsageEvent(input);
    const { account_id, event_id, authorization_id, at_ms, model, prompt_tokens, cached_prompt_tokens,
      completion_tokens, outcome = "settled" } = input;
    const release = outcome === "released";
    if (authorization_id === undefined) return { error: "authorization_required" };
    if (typeof authorization_id !== "string" || !OPAQUE_ID.test(authorization_id) ||
        (!release && outcome !== "settled") ||
        (release && [prompt_tokens, cached_prompt_tokens, completion_tokens].some(value => value !== undefined))) {
      throw new RangeError("invalid_usage");
    }

    return this.transaction(() => {
      const authorization = this.creditAuthorization(account_id, event_id);
      if (authorization?.authorization_id !== authorization_id) return { error: "authorization_required" };
      if ((at_ms !== undefined && at_ms !== authorization.at_ms) ||
          (model !== undefined && model !== authorization.model)) return { error: "usage_conflict" };

      if (authorization.state === "settled") {
        const previous = this.db.prepare(`
          SELECT prompt_tokens, cached_prompt_tokens, completion_tokens, credit_units
          FROM credit_usage WHERE account_id = ? AND event_id = ?
        `).get(account_id, event_id);
        const same = !release && previous.prompt_tokens === prompt_tokens &&
          previous.cached_prompt_tokens === cached_prompt_tokens && previous.completion_tokens === completion_tokens;
        return same ? { duplicate: true, outcome, credits: previous.credit_units / CREDIT_SCALE } : { error: "usage_conflict" };
      }
      if (authorization.state === "released") {
        return release ? { duplicate: true, outcome, credits: 0 } : { error: "authorization_released" };
      }
      if (authorization.expires_at <= this.now()) return { error: "authorization_expired" };

      let creditUnits = 0;
      if (!release) {
        const rate = JSON.parse(authorization.rate);
        creditUnits = priceUsage(input, rate);
        if (prompt_tokens > authorization.max_prompt_tokens || completion_tokens > authorization.max_completion_tokens ||
            creditUnits > authorization.reserved_units) return { error: "usage_exceeds_authorization" };
        this.db.prepare(`
          INSERT INTO credit_usage
            (account_id, event_id, at_ms, usage_date, model, prompt_tokens, cached_prompt_tokens,
             completion_tokens, credit_units, pricing_version)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(account_id, event_id, authorization.at_ms, authorization.usage_date, authorization.model, prompt_tokens,
          cached_prompt_tokens, completion_tokens, creditUnits, rate.version);
      }
      this.db.prepare("UPDATE credit_authorizations SET state = ? WHERE account_id = ? AND event_id = ?")
        .run(outcome, account_id, event_id);
      return { duplicate: false, outcome, credits: creditUnits / CREDIT_SCALE };
    });
  }

  prune() {
    this.db.prepare("DELETE FROM registration_codes WHERE expires <= ?").run(this.now());
    this.db.prepare("DELETE FROM grants WHERE expires <= ?").run(this.now());
    this.db.prepare("DELETE FROM sessions WHERE expires <= ?").run(this.now());
  }

  close() {
    this.db.close();
  }
}
