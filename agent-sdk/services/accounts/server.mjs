import { randomInt, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AccountStore, digest, normalizeEmail, SESSION_MS, validNewPassword } from "./store.mjs";
import { registrationFromEnv } from "./mailer.mjs";
import { createMobileRegistry } from "./mobile-registry.mjs";
import { createMobileRelay, RELAY_RESULT_BYTES } from "./mobile-relay.mjs";
import { createArkTransport, hostedCompletion, MAX_HOSTED_BODY } from "./hosted-completion.mjs";
import { hostedWorkCompletion } from "./hosted-work.mjs";

const TOKEN = /^[a-zA-Z0-9_-]{43}$/;
const MAX_BODY = 4096;
const REGISTRATION_CODE = /^\d{6}$/;
const REGISTRATION_EMAIL = /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const MAX_DELIVERIES = 4;
const SCHEME = "homes.dafeiyu.owo";
const RATE_WINDOW = 10 * 60 * 1000;
const SITE = fileURLToPath(new URL("../../../website/", import.meta.url));
const STATIC_TYPES = new Map([
  [".html", "text/html; charset=utf-8"], [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"], [".svg", "image/svg+xml"], [".png", "image/png"],
  [".woff2", "font/woff2"],
]);

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

function reply(res, status, body, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

async function json(req, maxBody = MAX_BODY) {
  if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
    throw new HttpError(415, "json_required");
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) {
      req.resume();
      throw new HttpError(413, "request_too_large");
    }
    chunks.push(chunk);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpError(400, "invalid_request");
  return parsed;
}

function tokenValue(value) {
  return typeof value === "string" && TOKEN.test(value) ? value : "";
}

function requestIp(req, trustProxy) {
  const forwarded = req.headers["x-real-ip"];
  const loopback = req.socket.remoteAddress === "127.0.0.1" || req.socket.remoteAddress === "::1";
  return trustProxy && loopback && typeof forwarded === "string" && isIP(forwarded)
    ? forwarded
    : req.socket.remoteAddress || "unknown";
}

function createLimit(now, window = RATE_WINDOW) {
  const attempts = new Map();
  return (bucket, limit) => {
    const currentTime = now();
    if (attempts.size >= 4096) {
      for (const [key, entry] of attempts) if (entry.until <= currentTime) attempts.delete(key);
      if (!attempts.has(bucket) && attempts.size >= 4096) return false;
    }
    const entry = attempts.get(bucket);
    if (!entry || entry.until <= currentTime) {
      attempts.set(bucket, { count: 1, until: currentTime + window });
      return true;
    }
    if (entry.count >= limit) return false;
    entry.count += 1;
    return true;
  };
}

async function staticFile(req, res, pathname, siteRoot) {
  if (!siteRoot || !["GET", "HEAD"].includes(req.method)) return false;
  const requested = decodeURIComponent(pathname);
  const candidate = resolve(siteRoot, "." + (requested.endsWith("/") ? requested + "index.html" : requested));
  const type = STATIC_TYPES.get(extname(candidate));
  if (!candidate.startsWith(siteRoot + sep) || !type) return false;
  try {
    if (!(await stat(candidate)).isFile()) return false;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return false;
    throw error;
  }
  const content = await readFile(candidate);
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": content.length,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": pathname.startsWith("/account/") ? "no-store" : "no-cache",
    ...(pathname.startsWith("/account/") ? { "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" } : {}),
  });
  res.end(req.method === "HEAD" ? undefined : content);
  return true;
}

export function createAccountServer({
  origin, database, serveSite = false, trustProxy = false, now = Date.now, registration = null, usageToken = "", usagePilotAccountId = "", hostedUpstream = null, hostedWorkEnabled = false, hostedTrialUntil = 0, sharedHostedTest = false, nativeMobile = false, nativeMobileRelay = false,
}) {
  if (usageToken && !tokenValue(usageToken)) throw new Error("OWO_ACCOUNT_USAGE_TOKEN 必须是 32 字节随机值的 Base64URL 表示");
  if (usagePilotAccountId && (!usageToken || !tokenValue(usagePilotAccountId))) {
    throw new Error("OWO_ACCOUNT_USAGE_PILOT_ACCOUNT_ID requires a valid account ID and metering token");
  }
  if (hostedTrialUntil && (!Number.isSafeInteger(hostedTrialUntil) || hostedTrialUntil < 0 || hostedTrialUntil > now() + 24 * 60 * 60 * 1000)) {
    throw new Error("Hosted trial must expire within 24 hours");
  }
  if (sharedHostedTest && (!hostedUpstream || !usageToken || usagePilotAccountId || hostedTrialUntil)) {
    throw new Error("Shared hosted test requires a metered upstream and cannot combine with other rollout modes");
  }
  if (hostedUpstream && ((!usagePilotAccountId && !hostedTrialUntil && !sharedHostedTest) || !usageToken)) {
    throw new Error("Hosted completion requires an explicit metering pilot or expiring trial");
  }
  const usageKey = usageToken ? Buffer.from(usageToken) : null;
  const canMeter = accountId => Boolean(usageKey && (!usagePilotAccountId || accountId === usagePilotAccountId));
  const withMetering = snapshot => ({ ...snapshot, metering_enabled: canMeter(snapshot.account_id) });
  const publicUrl = new URL(origin);
  const loopback = publicUrl.hostname === "127.0.0.1" || publicUrl.hostname === "localhost";
  if (publicUrl.origin !== origin || (publicUrl.protocol !== "https:" && !(loopback && publicUrl.protocol === "http:"))) {
    throw new Error("OWO_ACCOUNT_ORIGIN 必须是无路径的 HTTPS 站点");
  }
  const secure = publicUrl.protocol === "https:";
  const cookie = secure ? "__Host-owo_account" : "owo_account_local";
  const siteRoot = serveSite ? resolve(SITE) : null;
  const store = new AccountStore(database, now);
  const mobile = nativeMobile ? createMobileRegistry({ now, store, loopback: !secure && loopback }) : null;
  const relay = nativeMobileRelay ? createMobileRelay({ now, store }) : null;
  const limit = createLimit(now);
  const limitHosted = createLimit(now, 60_000);
  const limitMail = createLimit(now, 60 * 60 * 1000);
  let deliveries = 0;
  let closed = false;
  let hashing = 0;
  const prune = setInterval(() => {
    try { store.prune(); relay?.prune(); }
    catch (error) { console.error("OwO accounts session cleanup failed:", error.code || error.name); }
  }, 60_000);
  prune.unref();

  function requireOrigin(req) {
    if (req.headers.origin !== origin) throw new HttpError(403, "origin_required");
  }

  function browserToken(req) {
    const value = req.headers.cookie?.split(";").map(part => part.trim())
      .find(part => part.startsWith(cookie + "="))?.slice(cookie.length + 1);
    return tokenValue(value);
  }

  function desktopToken(req) {
    return tokenValue(req.headers.authorization?.match(/^Bearer ([a-zA-Z0-9_-]+)$/i)?.[1]);
  }

  function requireNative(req, enabled = mobile) {
    if (!enabled) throw new HttpError(404, "not_found");
    if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
      throw new HttpError(403, "native_client_required");
    }
  }

  function requireMobileSession(req, enabled = mobile || relay) {
    requireNative(req, enabled);
    const session = store.session(desktopToken(req), "mobile");
    if (!session) throw new HttpError(401, "login_required");
    return session;
  }

  function requireDesktopSession(req) {
    const session = store.session(desktopToken(req), "desktop");
    if (!session) throw new HttpError(401, "login_required");
    return session;
  }

  function requireSession(req) {
    if (req.headers.authorization !== undefined) return requireDesktopSession(req);
    const session = store.session(browserToken(req), "browser");
    if (!session) throw new HttpError(401, "login_required");
    return session;
  }

  function setCookie(value, maxAge) {
    return cookie + "=" + value + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAge + (secure ? "; Secure" : "");
  }

  function replySignedIn(req, res, session, status = 200) {
    store.signOut(browserToken(req), "browser");
    const body = { user: { email: session.email, expiresAt: session.expiresAt } };
    if (session.trial) body.trial = session.trial;
    return reply(res, status, body, { "Set-Cookie": setCookie(session.token, SESSION_MS / 1000) });
  }

  function readRegistrationEmail(input) {
    const email = normalizeEmail(input.email);
    if (!REGISTRATION_EMAIL.test(email) || email.indexOf("@") > 64) throw new HttpError(400, "invalid_email");
    return email;
  }

  async function deliverCode(email, nonce, code) {
    try {
      await registration.sendCode(email, code);
      if (!closed) store.markRegistrationDelivered(email, nonce);
    } catch (error) {
      console.error("OwO accounts verification delivery failed:", error.name);
    } finally {
      deliveries -= 1;
    }
  }

  async function handle(req, res) {
    const { pathname, searchParams } = new URL(req.url, origin);
    const route = req.method + " " + pathname;
    if (pathname.startsWith("/account/api/mobile/v2/") || pathname.startsWith("/account/api/desktop/native/v2/")) {
      return handleRelay(req, res, pathname);
    }
    switch (route) {
      case "GET /account/api/health":
        return reply(res, 200, { ok: true });
      case "GET /account/api/session":
        return reply(res, 200, {
          user: store.session(browserToken(req), "browser"),
          registrationEnabled: Boolean(registration),
        });
      case "POST /account/api/hosted/chat/completions": {
        if (!hostedUpstream || (hostedTrialUntil && now() >= hostedTrialUntil)) throw new HttpError(404, "not_found");
        if (req.headers.authorization === undefined) requireOrigin(req);
        const { email } = requireSession(req);
        const account = store.plan(email);
        if (!canMeter(account.account_id)) throw new HttpError(403, "metering_not_enabled_for_account");
        if (account.trial.status !== "active") throw new HttpError(403, "active_trial_required");
        if (!limitHosted(account.account_id, 6) || ((hostedTrialUntil || sharedHostedTest) && !limitHosted("all-hosted-trial", 12))) throw new HttpError(429, "try_later");
        const input = await json(req, MAX_HOSTED_BODY);
        const current = requireSession(req);
        if (current.email !== email) throw new HttpError(401, "login_required");
        const answer = await hostedCompletion({ store, account, eventId: req.headers["idempotency-key"], input, upstream: hostedUpstream });
        return reply(res, answer.status, answer.body);
      }
      case "POST /account/api/hosted/work/completions": {
        if (!hostedWorkEnabled || !hostedUpstream || (hostedTrialUntil && now() >= hostedTrialUntil)) {
          throw new HttpError(404, "hosted_work_not_enabled");
        }
        const { email } = requireDesktopSession(req);
        const account = store.plan(email);
        if (!canMeter(account.account_id)) throw new HttpError(403, "metering_not_enabled_for_account");
        if (account.trial.status !== "active") throw new HttpError(403, "active_trial_required");
        if (!limitHosted("work:" + account.account_id, 16) || !limitHosted("all-hosted-work", 32)) {
          throw new HttpError(429, "try_later");
        }
        const input = await json(req, MAX_HOSTED_BODY);
        if (requireDesktopSession(req).email !== email) throw new HttpError(401, "login_required");
        const answer = await hostedWorkCompletion({ store, account, eventId: req.headers["idempotency-key"], input, upstream: hostedUpstream });
        return reply(res, answer.status, answer.body);
      }
      case "GET /account/api/plan": {
        const { email } = requireSession(req);
        const plan = withMetering(store.plan(email));
        return reply(res, 200, { ...plan,
          hosted_work_available: Boolean(hostedWorkEnabled && hostedUpstream && plan.metering_enabled &&
            (!hostedTrialUntil || now() < hostedTrialUntil)),
        });
      }
      case "POST /account/api/trial/start": {
        if (req.headers.authorization === undefined) requireOrigin(req);
        const { email } = requireSession(req);
        return reply(res, 200, withMetering(store.startTrial(email)));
      }
      case "GET /account/api/usage/summary": {
        const { email } = requireSession(req);
        const days = searchParams.get("days") ?? "14";
        if (!/^(?:[1-9]|[12][0-9]|30)$/.test(days)) throw new HttpError(400, "invalid_days");
        return reply(res, 200, withMetering(store.usageSummary(email, Number(days))));
      }
      case "POST /account/api/usage/authorize":
      case "POST /account/api/usage/record": {
        if (!usageKey) throw new HttpError(404, "not_found");
        const secret = desktopToken(req);
        if (!secret || !timingSafeEqual(Buffer.from(secret), usageKey)) throw new HttpError(401, "metering_required");
        const input = await json(req);
        if (usagePilotAccountId && !canMeter(input?.account_id)) throw new HttpError(403, "metering_not_enabled_for_account");
        let result;
        const authorizing = pathname.endsWith("/authorize");
        try {
          result = authorizing ? store.authorizeCreditUsage(input) : store.recordCreditUsage(input);
        } catch (error) {
          if (error instanceof RangeError && error.message === "invalid_usage") throw new HttpError(400, "invalid_usage");
          throw error;
        }
        if (result.error === "quota_exceeded") return reply(res, 402, result);
        if (result.error) throw new HttpError(result.error === "account_not_found" ? 404 : 409, result.error);
        return reply(res, result.duplicate ? 200 : 201, result);
      }
      case "POST /account/api/register/code": {
        requireOrigin(req);
        if (!registration) throw new HttpError(404, "not_found");
        const email = readRegistrationEmail(await json(req));
        if (!limit("register-code-ip:" + requestIp(req, trustProxy), 8) ||
            !limit("register-code-email:" + email, 5) || deliveries >= MAX_DELIVERIES ||
            !limitMail("mail-total", 60)) {
          return reply(res, 429, { error: "try_later" }, { "Retry-After": "60" });
        }
        const code = String(randomInt(1_000_000)).padStart(6, "0");
        const nonce = store.issueRegistrationCode(email, code, registration.key);
        if (nonce) {
          deliveries += 1;
          setImmediate(() => void deliverCode(email, nonce, code));
        }
        return reply(res, 202, { ok: true });
      }
      case "POST /account/api/register": {
        requireOrigin(req);
        if (!registration) throw new HttpError(404, "not_found");
        const input = await json(req);
        const email = readRegistrationEmail(input);
        if (!validNewPassword(input.password) || typeof input.code !== "string" || !REGISTRATION_CODE.test(input.code)) {
          throw new HttpError(400, "invalid_registration");
        }
        if (!limit("register-ip:" + requestIp(req, trustProxy), 20) || hashing >= 4) {
          return reply(res, 429, { error: "try_later" }, { "Retry-After": "60" });
        }
        hashing += 1;
        let session;
        try { session = await store.register(email, input.password, input.code, registration.key); }
        finally { hashing -= 1; }
        if (!session) throw new HttpError(400, "invalid_code");
        return replySignedIn(req, res, session, 201);
      }
      case "POST /account/api/login":
      case "POST /account/api/mobile/login": {
        const isMobile = pathname.endsWith("/mobile/login");
        if (isMobile) requireNative(req, mobile || relay);
        else requireOrigin(req);
        const input = await json(req);
        const email = normalizeEmail(input.email);
        const password = input.password;
        if (!email || typeof password !== "string" || !password || password.length > 128) {
          throw new HttpError(400, "invalid_login");
        }
        if (!limit("ip:" + requestIp(req, trustProxy), 25) || !limit("email:" + email, 8) || hashing >= 4) {
          return reply(res, 429, { error: "try_later" }, { "Retry-After": "60" });
        }
        hashing += 1;
        let session;
        try { session = await store.login(email, password, isMobile ? "mobile" : "browser"); }
        finally { hashing -= 1; }
        if (!session) throw new HttpError(401, "invalid_login");
        return isMobile ? reply(res, 200, session) : replySignedIn(req, res, session);
      }
      case "GET /account/api/mobile/session":
        return reply(res, 200, requireMobileSession(req));
      case "DELETE /account/api/mobile/session":
        requireNative(req, mobile || relay);
        relay?.signOut(digest(desktopToken(req)));
        store.signOut(desktopToken(req), "mobile");
        return reply(res, 200, { ok: true });
      case "GET /account/api/mobile/devices": {
        const { email } = requireMobileSession(req, mobile);
        return reply(res, 200, { devices: mobile.list(email) });
      }
      case "POST /account/api/mobile/access": {
        const { email } = requireMobileSession(req, mobile);
        const sessionHash = digest(desktopToken(req));
        if (!limitHosted("native-access:" + sessionHash, 12)) throw new HttpError(429, "try_later");
        const input = await json(req);
        if (requireMobileSession(req).email !== email) throw new HttpError(401, "login_required");
        const claim = mobile.issue(email, sessionHash, input.id);
        if (!claim) throw new HttpError(404, "desktop_unavailable");
        return reply(res, 200, claim);
      }
      case "POST /account/api/desktop/native/presence":
      case "DELETE /account/api/desktop/native/presence":
      case "POST /account/api/desktop/native/validate": {
        requireNative(req);
        requireDesktopSession(req);
        const input = await json(req);
        const { email } = requireDesktopSession(req);
        const sessionHash = digest(desktopToken(req));
        if (pathname.endsWith("/validate")) {
          const principal = mobile.validate(email, sessionHash, input);
          if (!principal) throw new HttpError(403, "invalid_access");
          return reply(res, 200, principal);
        }
        if (req.method === "DELETE") mobile.unpublish(email, sessionHash, input);
        else if (!mobile.publish(email, sessionHash, input)) throw new HttpError(409, "presence_conflict");
        return reply(res, 200, { ok: true });
      }
      case "POST /account/api/logout":
        requireOrigin(req);
        store.signOut(browserToken(req), "browser");
        return reply(res, 200, { ok: true }, { "Set-Cookie": setCookie("", 0) });
      case "POST /account/api/desktop/authorize": {
        requireOrigin(req);
        const browser = browserToken(req);
        if (!store.session(browser, "browser")) throw new HttpError(401, "login_required");
        if (!limit("desktop:" + digest(browser), 20)) throw new HttpError(429, "try_later");
        const input = await json(req);
        const state = tokenValue(input.state);
        const challenge = tokenValue(input.code_challenge);
        if (!state || !challenge) throw new HttpError(400, "invalid_request");
        // The request may have awaited its body while another tab signed out.
        if (!store.session(browser, "browser")) throw new HttpError(401, "login_required");
        const code = store.grant(browser, state, challenge);
        const redirect = new URL(SCHEME + "://auth/callback");
        redirect.searchParams.set("code", code);
        redirect.searchParams.set("state", state);
        return reply(res, 200, { redirect: redirect.href });
      }
      case "POST /account/api/desktop/exchange": {
        const input = await json(req);
        const code = tokenValue(input.code);
        const state = tokenValue(input.state);
        const verifier = tokenValue(input.code_verifier);
        if (!code || !state || !verifier) throw new HttpError(400, "invalid_request");
        const session = store.exchange(code, state, verifier);
        if (!session) throw new HttpError(401, "invalid_grant");
        return reply(res, 200, session);
      }
      case "GET /account/api/desktop/session":
        return reply(res, 200, requireDesktopSession(req));
      case "DELETE /account/api/desktop/session":
        relay?.signOut(digest(desktopToken(req)));
        store.signOut(desktopToken(req), "desktop");
        return reply(res, 200, { ok: true });
      default:
        if (await staticFile(req, res, pathname, siteRoot)) return;
        throw new HttpError(404, "not_found");
    }
  }

  async function handleRelay(req, res, pathname) {
    requireNative(req, relay);
    const desktop = pathname.startsWith("/account/api/desktop/");
    const action = pathname.slice((desktop ? "/account/api/desktop/native/v2/" : "/account/api/mobile/v2/").length);
    const authenticate = () => (desktop ? requireDesktopSession(req) : requireMobileSession(req, relay)).email;
    const email = authenticate();
    const session = digest(desktopToken(req));
    if (!limitHosted("relay:" + session + ":" + req.method, req.method === "GET" ? 240 : 100)) {
      throw new HttpError(429, "try_later");
    }
    if (!desktop && req.method === "GET") {
      if (action === "devices") return reply(res, 200, { devices: relay.list(email) });
      const id = /^jobs\/([0-9a-f-]{36})$/.exec(action)?.[1];
      if (id) {
        const result = relay.result(email, session, id);
        if (!result) throw new HttpError(503, "job_unavailable");
        return reply(res, result.pending ? 202 : 200, result);
      }
    }
    if (!desktop && req.method === "POST" && action === "jobs") {
      const input = await json(req, 100_000);
      authenticate();
      const queued = relay.enqueue(email, session, input);
      if (!queued.id) throw new HttpError(queued.status, queued.error);
      return reply(res, 202, { job: queued.id });
    }
    if (desktop && req.method === "POST" && ["poll", "complete", "invalidate"].includes(action)) {
      const input = await json(req, action === "complete" ? RELAY_RESULT_BYTES + 1024 : MAX_BODY);
      authenticate();
      if (action === "poll") {
        const next = relay.poll(email, session, input);
        if (!next) throw new HttpError(409, "presence_conflict");
        return reply(res, 200, next);
      }
      if (action === "complete" && !relay.complete(email, session, input)) throw new HttpError(409, "job_unavailable");
      if (action === "invalidate") relay.close(email, session, input, false);
      return reply(res, 200, { ok: true });
    }
    if (desktop && req.method === "DELETE" && action === "presence") {
      const input = await json(req);
      authenticate();
      relay.close(email, session, input, true);
      return reply(res, 200, { ok: true });
    }
    throw new HttpError(404, "not_found");
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, (req, res) => {
    handle(req, res).catch(error => {
      if (res.headersSent || res.destroyed) return;
      if (error instanceof HttpError) reply(res, error.status, { error: error.message });
      else if (error instanceof SyntaxError || error instanceof URIError) reply(res, 400, { error: "invalid_request" });
      else {
        console.error("OwO accounts request failed:", error.code || error.name);
        reply(res, 500, { error: "server_error" });
      }
    });
  });
  server.on("close", () => { closed = true; clearInterval(prune); store.close(); });
  return { server, store };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const { OWO_ACCOUNT_ORIGIN, OWO_ACCOUNT_DB, OWO_ACCOUNT_PORT = "8790", OWO_ACCOUNT_PREVIEW, OWO_ACCOUNT_TRUST_PROXY } = process.env;
  if (!OWO_ACCOUNT_ORIGIN || !OWO_ACCOUNT_DB) {
    console.error("需要配置 OWO_ACCOUNT_ORIGIN 和 OWO_ACCOUNT_DB");
    process.exit(1);
  }
  const { server } = createAccountServer({
    origin: OWO_ACCOUNT_ORIGIN, database: OWO_ACCOUNT_DB,
    serveSite: OWO_ACCOUNT_PREVIEW === "1", trustProxy: OWO_ACCOUNT_TRUST_PROXY === "1",
    nativeMobile: process.env.OWO_NATIVE_MOBILE_ENABLED === "1",
    nativeMobileRelay: process.env.OWO_NATIVE_MOBILE_RELAY_ENABLED === "1",
    registration: await registrationFromEnv(process.env),
    usageToken: process.env.OWO_ACCOUNT_USAGE_TOKEN,
    usagePilotAccountId: process.env.OWO_ACCOUNT_USAGE_PILOT_ACCOUNT_ID,
    sharedHostedTest: process.env.OWO_HOSTED_SHARED_TEST === "1",
    hostedTrialUntil: process.env.OWO_HOSTED_TRIAL_UNTIL
      ? (Date.parse(process.env.OWO_HOSTED_TRIAL_UNTIL) || -1) : 0,
    hostedWorkEnabled: process.env.OWO_HOSTED_WORK === "1",
    hostedUpstream: process.env.OWO_HOSTED_ARK_MODEL_API_KEY
      ? createArkTransport(process.env.OWO_HOSTED_ARK_MODEL_API_KEY, process.env.OWO_HOSTED_ARK_MODE) : null,
  });
  server.listen(Number(OWO_ACCOUNT_PORT), "127.0.0.1", () => {
    console.log("OwO accounts listening at 127.0.0.1:" + server.address().port);
  });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => server.close());
}
