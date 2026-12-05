import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import desktopModule from "../../desktop/electron/src/main/account-session.js";
import { createAccountServer } from "./server.mjs";
import { createArkTransport, hostedCompletion } from "./hosted-completion.mjs";
import { AccountStore, randomToken } from "./store.mjs";
import { DAY_MS, creditWindows, deepSeekPricing, isDeepSeekPeak, priceUsage, pricing, usageRate } from "./pricing.mjs";

const origin = "https://owo.dafeiyu.homes";
const sample = { prompt_tokens: 12_000, cached_prompt_tokens: 2_000, completion_tokens: 1_000 };
const economy = "deepseek-v4.1-flash-economy";
const flash = "deepseek-v4.1-flash";
const kimi = "kimi-k3.1-pro";

test("DeepSeek windows observe Shanghai holidays and half-open endpoints", () => {
  for (const [timestamp, expected] of [
    ["2026-12-02T00:59:59.999Z", false],
    ["2026-12-02T01:00:00.000Z", true],
    ["2026-12-02T03:59:59.999Z", true],
    ["2026-12-02T04:00:00.000Z", false],
    ["2026-12-02T06:00:00.000Z", true],
    ["2026-12-02T10:00:00.000Z", false],
    ["2026-10-05T02:00:00.000Z", false],
    ["2026-10-10T02:00:00.000Z", false],
    ["2027-02-05T02:00:00.000Z", false],
    ["2027-09-15T02:00:00.000Z", false],
    ["2027-09-16T02:00:00.000Z", true],
    ["2028-01-04T02:00:00.000Z", false],
  ]) {
    assert.equal(isDeepSeekPeak(Date.parse(timestamp)), expected, timestamp);
  }
});

test("DeepSeek quotes reuse billing rates and expose the next known peak change", () => {
  const values = [
    ["2026-12-02T00:59:59.999Z", "off_peak", "2026-12-02T01:00:00.000Z", 0.10, 0.15],
    ["2026-12-02T01:00:00.000Z", "peak", "2026-12-02T04:00:00.000Z", 0.20, 0.30],
    ["2026-12-02T04:00:00.000Z", "off_peak", "2026-12-02T06:00:00.000Z", 0.10, 0.15],
    ["2026-12-04T10:00:00.000Z", "off_peak", "2026-12-07T01:00:00.000Z", 0.10, 0.15],
    ["2027-09-15T02:00:00.000Z", "off_peak", "2027-09-16T01:00:00.000Z", 0.10, 0.15],
    ["2028-01-04T02:00:00.000Z", "off_peak", null, 0.10, 0.15],
  ];
  for (const [time, period, next, economyRate, flashRate] of values) {
    assert.deepEqual(deepSeekPricing(Date.parse(time)), {
      period, as_of: time, next_change_at: next,
      model_multipliers: { [economy]: economyRate, [flash]: flashRate },
    });
  }
});

test("China credit weeks start on Monday and roll independently of months and years", () => {
  for (const [at, week, month, weekReset, monthReset] of [
    ["2026-11-29T15:59:59.999Z", "2026-11-23", "2026-11-01", "2026-11-29T16:00:00Z", "2026-11-30T16:00:00Z"],
    ["2026-11-29T16:00:00.000Z", "2026-11-30", "2026-11-01", "2026-12-06T16:00:00Z", "2026-11-30T16:00:00Z"],
    ["2026-11-30T16:00:00.000Z", "2026-11-30", "2026-12-01", "2026-12-06T16:00:00Z", "2026-12-31T16:00:00Z"],
    ["2026-12-31T16:00:00.000Z", "2026-12-28", "2027-01-01", "2027-01-03T16:00:00Z", "2027-01-31T16:00:00Z"],
  ]) {
    const windows = creditWindows(Date.parse(at));
    assert.equal(windows.weeklyStart, week);
    assert.equal(windows.monthlyStart, month);
    assert.equal(windows.weeklyReset, Date.parse(weekReset));
    assert.equal(windows.monthlyReset, Date.parse(monthReset));
  }
});

test("credit settlement weighs cached input once, then rounds and applies the minimum", () => {
  const peak = Date.parse("2026-12-02T01:00:00.000Z");
  const offPeak = Date.parse("2026-12-02T04:00:00.000Z");
  for (const [model, at, expected] of [
    [economy, offPeak, 14],
    [economy, peak, 28],
    [flash, offPeak, 21],
    [flash, peak, 43],
    [kimi, peak, 142],
    [kimi, offPeak, 142],
  ]) {
    assert.equal(priceUsage(sample, usageRate(model, at)), expected);
  }
  const charge = prompt_tokens => priceUsage({
    prompt_tokens, cached_prompt_tokens: 0, completion_tokens: 0,
  }, usageRate(kimi, peak));
  assert.equal(charge(0), 1);
  assert.equal(charge(149), 1);
  assert.equal(charge(150), 2);
  assert.throws(() => priceUsage({ ...sample, cached_prompt_tokens: 12_001 }, usageRate(flash, peak)), /invalid_usage/);
  assert.throws(() => usageRate("other", offPeak), /invalid_usage/);
});

function requestApi(socketPath, path, options = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...options.headers };
    if (options.body) headers["Content-Length"] = Buffer.byteLength(options.body);
    const req = request({ socketPath, path, method: options.method, headers }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode })));
      response.on("error", reject);
    });
    req.on("error", reject);
    req.end(options.body);
  });
}

const existing = "legacy@example.test";
const other = "other@example.test";
const bearer = token => ({ Authorization: "Bearer " + token });

async function accountFixture(t, timestamp, serveSite = false, pilot = false, hostedUpstream = null, hostedTrialUntil = 0, sharedHostedTest = false, hostedWorkEnabled = false) {
  const root = resolve(tmpdir());
  const scratch = mkdtempSync(join(root, "owo-pricing-test-"));
  const database = join(scratch, "accounts.sqlite");
  const legacy = new DatabaseSync(database);
  legacy.exec("CREATE TABLE accounts (email TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL)");
  for (const email of [existing, other]) {
    legacy.prepare("INSERT INTO accounts VALUES (?, ?, ?)").run(email, "fixture", "fixture");
  }
  legacy.close();

  const now = () => timestamp;
  const setNow = at => { timestamp = at; };
  const usageToken = randomToken();
  let usagePilotAccountId;
  if (pilot) {
    const seed = new AccountStore(database, now);
    try { usagePilotAccountId = seed.plan(existing).account_id; }
    finally { seed.close(); }
  }
  const { server, store } = createAccountServer({ origin, database, now, serveSite, usageToken, usagePilotAccountId, hostedUpstream, hostedTrialUntil, sharedHostedTest, hostedWorkEnabled });
  const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\LOCAL\\owo-pricing-" + randomToken() : join(scratch, "accounts.sock");
  server.listen(socketPath);
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await once(server, "close");
    assert.ok(resolve(scratch).startsWith(root + sep));
    rmSync(scratch, { recursive: true, force: true });
  });

  const call = (path, options) => requestApi(socketPath, "/account/api/" + path, options);
  const get = async (path, headers) => {
    const response = await call(path, { headers });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const post = (path, headers, body) => call(path, {
    method: "POST",
    headers: { Origin: origin, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const browser = email => ({ Cookie: "__Host-owo_account=" + store.newSession(email, "browser").token });
  const meter = bearer(usageToken);
  const authorize = body => post("usage/authorize", meter, body);
  const record = body => post("usage/record", meter, body);
  return { store, database, socketPath, call, get, post, browser, authorize, record, now, setNow };
}

test("pricing is served with the existing site; trials and records survive login and rollover", async t => {
  const started = Date.parse("2026-11-30T15:59:59.999Z");
  const { store, database, socketPath, call, get, post, browser, authorize, record, now, setNow } =
    await accountFixture(t, started, true);
  const page = await requestApi(socketPath, "/pricing/");
  assert.equal(page.status, 200);
  const html = await page.text();
  for (const id of ["pricing-title", "compare", "credits", "pricing-faq-title"]) assert.ok(html.includes('id="' + id + '"'));
  for (const { weekly_credits, monthly_credits } of Object.values(pricing.plans)) {
    for (const limit of [weekly_credits, monthly_credits]) assert.ok(html.includes("<dd>" + limit.toLocaleString("en-US") + "</dd>"));
  }
  assert.match(html, /每周一 00:00/);
  assert.match(html, /可在网页或 OwO 桌面端开启 14 天 Pro 试用/);
  assert.match(html, /href="\/account\/\?mode=register&amp;trial=pro#account-plan">领取 14 天 Pro 试用/);
  assert.doesNotMatch(html, /注册即享|新注册自动开启/);
  assert.doesNotMatch(html, /每日上限|重置日额度/);
  const home = readFileSync(new URL("../../../website/index.html", import.meta.url), "utf8");
  assert.match(home, /<a href="\/pricing\/">定价<\/a>/);

  const web = browser(existing);
  assert.equal((await call("plan")).status, 401);
  assert.equal((await call("usage/summary")).status, 401);
  assert.equal((await call("trial/start", { method: "POST", headers: web })).status, 403);
  assert.equal((await post("trial/start", { ...web, Origin: "https://elsewhere.example" })).status, 403);
  assert.equal((await post("trial/start", { Origin: origin })).status, 401);
  assert.equal((await call("usage/summary?days=31", { headers: web })).status, 400);
  assert.equal((await call("plan", { headers: { ...web, ...bearer(randomToken()) } })).status, 401);
  const free = await get("plan", web);
  assert.equal(free.plan, "free");
  assert.deepEqual(free.trial, { status: "eligible", started_at: null, ends_at: null });
  assert.equal(Object.hasOwn(free, "daily"), false);
  assert.deepEqual(free.weekly, { limit: 50, used: 0, reserved: 0, remaining: 50, resets_at: "2026-12-06T16:00:00.000Z" });
  assert.deepEqual(free.monthly, { limit: 100, used: 0, reserved: 0, remaining: 100, resets_at: "2026-11-30T16:00:00.000Z" });
  const desktop = store.newSession(existing, "desktop");

  const key = { account_id: free.account_id, event_id: "event-1" };
  const estimate = { ...key, model: economy, max_prompt_tokens: 12_000, max_completion_tokens: 1_000 };
  assert.equal((await post("usage/record", web, key)).status, 401);
  assert.equal((await post("usage/record", bearer(desktop.token), key)).status, 401);
  assert.equal((await post("usage/authorize", web, estimate)).status, 401);
  assert.equal((await post("usage/authorize", bearer(desktop.token), estimate)).status, 401);
  assert.equal((await authorize({ ...estimate, account_id: randomToken() })).status, 404);
  const reservations = await Promise.all([authorize(estimate), authorize(estimate)]);
  assert.deepEqual(reservations.map(response => response.status).sort(), [200, 201]);
  const [first, second] = await Promise.all(reservations.map(response => response.json()));
  assert.equal(first.authorization_id, second.authorization_id);
  assert.equal(first.reserved_credits, 0.16);
  assert.equal((await authorize({ ...estimate, max_completion_tokens: 2_000 })).status, 409);
  const event = { ...key, authorization_id: first.authorization_id, ...sample };
  const missing = await record({ ...key, ...sample });
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).error, "authorization_required");
  assert.equal((await record({ ...event, authorization_id: randomToken() })).status, 409);
  assert.equal((await record({ ...event, model: flash })).status, 409);
  assert.equal((await record({ ...event, cached_prompt_tokens: 12_001 })).status, 400);
  const held = await get("plan", web);
  assert.equal(held.weekly.reserved, 0.16);
  assert.equal(held.monthly.reserved, 0.16);
  assert.equal(held.weekly.used, 0);
  const restored = new AccountStore(database, now);
  try {
    assert.equal(restored.plan(existing).weekly.reserved, 0.16);
    assert.deepEqual(restored.authorizeCreditUsage(estimate), { ...first, duplicate: true });
  } finally {
    restored.close();
  }

  const anotherDesktop = store.newSession(existing, "desktop");
  const start = token => call("trial/start", { method: "POST", headers: bearer(token) });
  const starts = await Promise.all([start(desktop.token), start(anotherDesktop.token)]);
  for (const response of starts) assert.equal(response.status, 200);
  const trial = await starts[0].json();
  assert.deepEqual(await starts[1].json(), trial);
  assert.equal(trial.account_id, free.account_id);
  assert.equal(trial.plan, "pro");
  assert.equal(trial.trial.status, "active");
  assert.equal(Date.parse(trial.trial.started_at), started);
  assert.equal(Date.parse(trial.trial.ends_at), started + 14 * DAY_MS);
  assert.equal(trial.weekly.limit, 500);
  assert.equal(trial.monthly.limit, 1000);
  assert.equal(trial.weekly.reserved, 0.16);

  const desktopAccount = new desktopModule.DesktopAccount({
    origin, now,
    fetch: (url, options) => {
      const target = new URL(url);
      assert.equal(target.origin, origin);
      return requestApi(socketPath, target.pathname + target.search, options);
    },
  });
  desktopAccount.activate(desktop.token, desktop);
  assert.equal((await desktopAccount.usageSummary(14)).usage.by_day.at(-1).date, "2026-11-30");
  await assert.rejects(desktopAccount.usageSummary(90), /invalid_usage_period/);
  setNow(started + 1);
  const rollover = (await desktopAccount.usageSummary(30)).usage;
  assert.equal(rollover.weekly.reserved, 0.16);
  assert.equal(rollover.monthly.reserved, 0);
  assert.deepEqual(rollover.by_model, []);
  const records = await Promise.all([record(event), record(event)]);
  assert.deepEqual(records.map(response => response.status).sort(), [200, 201]);
  for (const response of records) assert.equal((await response.json()).credits, 0.14);
  assert.equal((await authorize(estimate)).status, 409);
  const summary = (await desktopAccount.usageSummary(30)).usage;
  assert.equal(summary.by_day.length, 30);
  assert.equal(summary.plan, "pro");
  assert.equal(Object.hasOwn(summary, "account_id"), false);
  assert.equal(summary.weekly.used, 0.14);
  assert.equal(summary.weekly.reserved, 0);
  assert.equal(summary.monthly.used, 0);
  assert.equal(summary.weekly.resets_at, "2026-12-06T16:00:00.000Z");
  assert.equal(summary.monthly.resets_at, "2026-12-31T16:00:00.000Z");
  assert.deepEqual(summary.by_day.at(-2), { date: "2026-11-30", credits: 0.14, calls: 1, ...sample });
  assert.equal(summary.by_day.at(-1).date, "2026-12-01");
  assert.deepEqual(summary.by_model, [{ model: economy, calls: 1, credits: 0.14, total_tokens: 13_000, ...sample }]);
  assert.deepEqual(summary.deepseek_pricing, deepSeekPricing(now()));
  const otherSummary = await get("usage/summary", browser(other));
  assert.equal(otherSummary.by_day.every(day => day.calls === 0), true);
  assert.deepEqual(otherSummary.by_model, []);
  assert.deepEqual(otherSummary.deepseek_pricing, summary.deepseek_pricing);

  // The monthly usage survives the effective plan changing, and the account cannot restart the trial.
  setNow(Date.parse("2026-12-02T03:59:59.999Z"));
  const nextEvent = { ...key, event_id: "event-2" };
  const peakAuth = await authorize({ ...estimate, ...nextEvent, model: flash });
  assert.equal(peakAuth.status, 201);
  const peak = await peakAuth.json();
  assert.equal(peak.reserved_credits, 0.48);
  setNow(now() + 1);
  const dec = await record({ ...nextEvent, authorization_id: peak.authorization_id, ...sample });
  assert.equal(dec.status, 201);
  assert.equal((await dec.json()).credits, 0.43);

  setNow(Date.parse("2026-12-03T04:00:00.000Z"));
  const offPeakEvent = { ...key, event_id: "event-3" };
  const offPeak = await (await authorize({ ...estimate, ...offPeakEvent, model: flash })).json();
  const settled = await record({ ...offPeakEvent, authorization_id: offPeak.authorization_id, ...sample });
  assert.equal(settled.status, 201);
  assert.equal((await settled.json()).credits, 0.21);

  setNow(started + 14 * DAY_MS - 1);
  assert.equal((await get("plan", browser(existing))).plan, "pro");
  setNow(now() + 1);
  const again = await start(store.newSession(existing, "desktop").token);
  assert.equal(again.status, 200);
  const expired = await again.json();
  assert.equal(expired.plan, "free");
  assert.equal(expired.trial.status, "expired");
  assert.equal(expired.trial.started_at, trial.trial.started_at);
  assert.equal(expired.trial.ends_at, trial.trial.ends_at);
  assert.equal(expired.monthly.used, 0.64);
  assert.equal(expired.monthly.remaining, 99.36);
  const lastTwoWeeks = await get("usage/summary?days=14", browser(existing));
  const lastMonth = await get("usage/summary?days=30", browser(existing));
  const flashTotal = {
    model: flash, credits: 0.64, calls: 2, prompt_tokens: 24_000, cached_prompt_tokens: 4_000,
    completion_tokens: 2_000, total_tokens: 26_000,
  };
  assert.deepEqual(lastTwoWeeks.by_model, [flashTotal]);
  assert.deepEqual(lastMonth.by_model, [flashTotal, ...summary.by_model]);
  assert.equal((await record(event)).status, 200);
  assert.equal((await record({ ...event, completion_tokens: 2_000 })).status, 409);

  const reopened = new AccountStore(database, now);
  try {
    assert.deepEqual(reopened.plan(existing), (({ metering_enabled, ...snapshot }) => snapshot)(expired));
    assert.equal(reopened.usageSummary(existing, 30).by_day.filter(day => day.calls > 0).length, 3);
  } finally {
    reopened.close();
  }
});

test("concurrent requests reserve both quotas, and settlement, release and expiry return unused credit", async t => {
  const { get, browser, authorize, record, now, setNow } = await accountFixture(t, Date.parse("2026-12-07T00:00:00Z"));
  const currentPlan = () => get("plan", browser(existing));
  const { account_id } = await currentPlan();
  const estimate = (event_id, max_prompt_tokens) => ({ account_id, event_id, model: kimi, max_prompt_tokens, max_completion_tokens: 0 });
  const settlement = (event_id, authorization_id, prompt_tokens) => ({
    account_id, event_id, authorization_id, prompt_tokens, cached_prompt_tokens: 0, completion_tokens: 0,
  });
  const authorizeOk = async (eventId, tokens) => {
    const response = await authorize(estimate(eventId, tokens));
    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(body.allowed, true);
    return body;
  };
  const deniedBy = async (response, periods) => {
    assert.equal(response.status, 402);
    const body = await response.json();
    assert.equal(body.allowed, false);
    assert.equal(body.error, "quota_exceeded");
    assert.deepEqual(body.limiting_periods, periods);
    return body;
  };

  const events = ["parallel-1", "parallel-2"];
  const races = await Promise.all(events.map(id => authorize(estimate(id, 300_000))));
  assert.deepEqual(races.map(result => result.status).sort(), [201, 402]);
  const grantedIndex = races.findIndex(result => result.status === 201);
  const deniedIndex = 1 - grantedIndex;
  const grantedId = events[grantedIndex];
  const deniedId = events[deniedIndex];
  const granted = await races[grantedIndex].json();
  const blocked = await deniedBy(races[deniedIndex], ["weekly"]);
  assert.equal(blocked.required_credits, 30);
  assert.equal(blocked.weekly.remaining, 20);
  assert.equal((await currentPlan()).weekly.reserved, 30);
  const over = await record(settlement(grantedId, granted.authorization_id, 300_001));
  assert.equal(over.status, 409);
  assert.equal((await over.json()).error, "usage_exceeds_authorization");
  const posted = await record(settlement(grantedId, granted.authorization_id, 200_000));
  assert.equal(posted.status, 201);
  assert.equal((await posted.json()).credits, 20);

  const extra = await authorizeOk(deniedId, 300_000);
  assert.equal((await record(settlement(deniedId, extra.authorization_id, 300_000))).status, 201);
  await deniedBy(await authorize(estimate("next-week", 500_000)), ["weekly"]);
  setNow(now() + 7 * DAY_MS);
  const available = await currentPlan();
  assert.equal(available.weekly.used, 0);
  assert.equal(available.monthly.used, 50);

  const reserve = await authorizeOk("new-week", 500_000);
  const full = await deniedBy(await authorize(estimate("minimum", 1)), ["weekly", "monthly"]);
  assert.equal(full.weekly.reserved, 50);
  assert.equal(full.monthly.reserved, 50);
  const releaseBody = { account_id, event_id: "new-week", authorization_id: reserve.authorization_id, outcome: "released" };
  assert.equal((await record(releaseBody)).status, 201);
  assert.equal((await record(releaseBody)).status, 200);
  const released = await currentPlan();
  assert.equal(released.weekly.reserved, 0);
  assert.equal(released.monthly.remaining, 50);

  const expiring = await authorizeOk("expiring", 500_000);
  setNow(Date.parse(expiring.expires_at));
  const late = await record(settlement("expiring", expiring.authorization_id, 100_000));
  assert.equal(late.status, 409);
  assert.equal((await late.json()).error, "authorization_expired");
  assert.equal((await authorize(estimate("expiring", 500_000))).status, 409);
  assert.equal((await currentPlan()).weekly.remaining, 50);
  const final = await authorizeOk("next-week", 500_000);
  assert.equal((await record(settlement("next-week", final.authorization_id, 500_000))).status, 201);

  setNow(now() + 7 * DAY_MS);
  const monthly = await deniedBy(await authorize(estimate("next-month", 1)), ["monthly"]);
  assert.equal(monthly.weekly.remaining, 50);
  assert.equal(monthly.monthly.used, 100);
  setNow(Date.parse(monthly.monthly.resets_at));
  assert.equal((await authorizeOk("next-month", 1)).reserved_credits, 0.01);
});

test("a pilot meter is advertised and can settle only for its configured account", async t => {
  const { get, post, browser, authorize, record } =
    await accountFixture(t, Date.parse("2026-12-02T02:00:00Z"), false, true);
  const web = browser(existing);
  const outside = browser(other);
  const pilot = await post("trial/start", web);
  assert.equal(pilot.status, 200);
  const plan = await pilot.json();
  assert.equal(plan.metering_enabled, true);
  assert.equal(plan.monthly.limit, 1000);
  assert.equal(plan.weekly.limit, 500);
  const unaffected = await get("plan", outside);
  assert.equal(unaffected.metering_enabled, false);
  const estimate = {
    account_id: plan.account_id, event_id: "pilot-usage", model: flash,
    max_prompt_tokens: 12_000, max_completion_tokens: 1000,
  };
  assert.equal((await authorize({ ...estimate, account_id: unaffected.account_id })).status, 403);
  assert.equal((await authorize({ ...estimate, model: "custom-model" })).status, 400);
  const authorized = await authorize(estimate);
  assert.equal(authorized.status, 201);
  const { authorization_id } = await authorized.json();
  const { model, max_prompt_tokens, max_completion_tokens, ...key } = estimate;
  const usage = { ...key, authorization_id, ...sample };
  assert.equal((await record({ ...usage, account_id: unaffected.account_id })).status, 403);
  assert.equal((await record(usage)).status, 201);
  assert.equal((await record(usage)).status, 200);
  const summary = await get("usage/summary", web);
  assert.equal(summary.metering_enabled, true);
  assert.equal(summary.monthly.used, 0.43);
  assert.equal(summary.by_model[0].total_tokens, 13_000);
  const otherSummary = await get("usage/summary", outside);
  assert.equal(otherSummary.metering_enabled, false);
  assert.equal(otherSummary.monthly.used, 0);
});

test("pilot account restriction rejects invalid or incomplete configuration", () => {
  assert.throws(() => createAccountServer({
    origin, database: ":memory:", usageToken: randomToken(), usagePilotAccountId: "wrong"
  }), /OWO_ACCOUNT_USAGE_PILOT_ACCOUNT_ID/);
  assert.throws(() => createAccountServer({
    origin, database: ":memory:", usagePilotAccountId: randomToken()
  }), /OWO_ACCOUNT_USAGE_PILOT_ACCOUNT_ID/);
});

test("hosted trial chats reconcile provider token usage for each model and reject duplicate or cross-account requests", async t => {
  let calls = 0;
  const seen = [];
  const upstream = async input => {
    calls++;
    seen.push(input);
    await new Promise(resolve => setTimeout(resolve, 15));
    return Response.json({
      id: "fixture", choices: [{ message: {role: "assistant", content: "fixture answer"}, finish_reason: "stop" }],
      usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } },
    });
  };
  const {store, get, post, browser} = await accountFixture(t, Date.parse("2026-12-02T02:00:00Z"), false, true, upstream);
  const path = "hosted/chat/completions";
  const request = model => ({model, messages: [{role: "user", content: "Hello"}], max_completion_tokens: 40});
  const idem = n => ({ "Idempotency-Key": "fixture-request-" + n });
  const owner = browser(existing);
  const outsider = browser(other);
  assert.equal((await post(path, {...owner, ...idem(1)}, request(flash))).status, 403); // Trial not started.
  assert.equal((await post("trial/start", owner)).status, 200);
  assert.equal((await post(path, {...outsider, ...idem(2)}, request(flash))).status, 403);
  assert.equal((await post(path, {...owner, ...idem(3), Origin: "https://elsewhere.example"}, request(flash))).status, 403);
  assert.equal((await post(path, {...owner, ...idem(4)}, request("unconfigured"))).status, 400);
  const desktop = bearer(store.newSession(existing, "desktop").token);
  const requests = await Promise.all([
    post(path, {...desktop, ...idem(10)}, request(flash)),
    post(path, {...desktop, ...idem(10)}, request(flash)),
  ]);
  assert.deepEqual(requests.map(r => r.status).sort(), [200,409]);
  const flashReply = await requests.find(x => x.status === 200).json();
  assert.equal(flashReply.usage.total_tokens, 150);
  assert.equal(flashReply.owo_credits, 0.01);
  const economyReply = await post(path, {...owner, ...idem(11)}, request(economy));
  const kimiReply = await post(path, {...owner, ...idem(12)}, request(kimi));
  assert.equal(economyReply.status, 200);
  assert.equal((await economyReply.json()).owo_credits, 0.01);
  assert.equal(kimiReply.status, 200);
  assert.equal((await kimiReply.json()).owo_credits, 0.02);
  assert.deepEqual(seen.map(x => x.model), [
    "deepseek-v4-1-flash-261017", "deepseek-v4-1-flash-economy-261017", "kimi-k3-1-pro-261024",
  ]);
  assert.ok(seen.every(x => x.max_completion_tokens === 40 && x.stream === false && x.store === false));
  assert.equal(calls, 3);
  const bill = await get("usage/summary", owner);
  assert.equal(bill.monthly.used, 0.04);
  assert.equal(bill.weekly.used, 0.04);
  assert.equal(bill.monthly.reserved, 0);
  assert.equal((await get("usage/summary", outsider)).monthly.used, 0);
});

test("hosted Chat and Work forward inline images larger than their text limits and settle actual usage", async t => {
  const seen = [];
  const upstream = async (input, options) => {
    seen.push({ messages: input.messages, work: options?.work === true });
    return Response.json({
      id: "vision-fixture", choices: [{ message: { role: "assistant", content: "Fixture reply" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 250, completion_tokens: 16 },
    });
  };
  const { store, get, post, browser } = await accountFixture(t, Date.parse("2026-12-02T02:00:00Z"), false, true, upstream, 0, false, true);
  const owner = browser(existing);
  assert.equal((await post("trial/start", owner)).status, 200);
  const desktop = bearer(store.newSession(existing, "desktop").token);
  const content = [{ type: "image_url", image_url: { url: "data:image/png;base64," + "AAAA".repeat(40_000) } }];
  const messages = [{ role: "user", content }];
  for (const work of [false, true]) {
    const route = "hosted/" + (work ? "work" : "chat") + "/completions";
    const id = "00000000-0000-4000-8000-000000000009";
    const request = { model: flash, messages, stream: false, ...(work ? { tools: [] } : {}) };
    const response = await post(route, { ...desktop, "Idempotency-Key": work ? id + "-1" : id }, request);
    const answer = await response.json();
    assert.equal(response.status, 200, JSON.stringify(answer));
    assert.equal(answer.usage.total_tokens, 266);
    assert.equal(answer.choices[0].message.content, "Fixture reply");

    const external = [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.test/image.png" } }] }];
    const rejected = await post(route, { ...desktop, "Idempotency-Key": work ? id + "-2" : id + "-external" }, { ...request, messages: external });
    assert.equal(rejected.status, 400);
  }
  assert.deepEqual(seen, [{ messages, work: false }, { messages, work: true }]);
  const usage = await get("usage/summary", owner);
  assert.ok(usage.monthly.used > 0);
  assert.equal(usage.monthly.reserved, 0);
});

test("Coding Plan transport forwards the server's disabled thinking for ordinary chat", async t => {
  let wire;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.match(url, /\/api\/coding\/v3\/chat\/completions$/);
    wire = JSON.parse(options.body);
    return Response.json({});
  });
  const source = createArkTransport("fixture_key_not_a_secret", "coding-plan");
  await source({
    model: "deepseek-v4-1-flash-261017", messages: [{role: "user", content: "Hello"}],
    max_completion_tokens: 8192, thinking: {type: "disabled"}, stream: false,
  });
  assert.equal(wire.model, flash);
  assert.equal(wire.max_tokens, 8192);
  assert.deepEqual(wire.thinking, {type: "disabled"});
  assert.equal(wire.tools, undefined);
});

test("long hosted reply remains visible and is settled once when capped", async t => {
  const partial = "<section>Retained code</section>\n".repeat(160);
  let calls = 0;
  const upstream = async input => {
    calls++;
    assert.equal(input.max_completion_tokens, 8192);
    return Response.json({
      id: "length-fixture", choices: [{message: {role: "assistant", content: partial}, finish_reason: "length"}],
      usage: {prompt_tokens: 100, completion_tokens: 8192},
    });
  };
  const {get, post, browser} = await accountFixture(t, Date.parse("2026-12-02T02:00:00Z"), false, true, upstream);
  const owner = browser(existing);
  assert.equal((await post("trial/start", owner)).status, 200);
  const path = "hosted/chat/completions";
  const headers = {...owner, "Idempotency-Key": "length-fixture-request"};
  const body = {model: flash, messages: [{role: "user", content: "Write a longer answer"}], max_completion_tokens: 8192};
  assert.equal((await post(path, headers, {...body, model: economy})).status, 400);
  assert.equal((await post(path, headers, {...body, max_completion_tokens: 8193})).status, 400);
  const response = await post(path, headers, body);
  assert.equal(response.status, 200);
  const value = await response.json();
  assert.equal(value.choices[0].message.content, partial);
  assert.equal(value.choices[0].finish_reason, "length");
  assert.equal(value.usage.completion_tokens, 8192);
  const settled = (await get("usage/summary", owner)).monthly;
  assert.equal(settled.used, value.owo_credits);
  assert.ok(settled.used > 0);
  assert.equal(settled.reserved, 0);
  assert.equal((await post(path, headers, body)).status, 409);
  assert.equal((await get("usage/summary", owner)).monthly.used, settled.used);
  assert.equal(calls, 1);
});

test("insufficient room for a long reply uses a smaller authorized budget without retrying upstream", async () => {
  const attempts = [];
  let settled = 0;
  let upstream = 0;
  const result = await hostedCompletion({
    account: {account_id: "fixture", trial: {status: "active"}},
    eventId: "short-reservation-fixture",
    input: {model: flash, messages: [{role: "user", content: "Hi"}], max_completion_tokens: 8192},
    store: {
      authorizeCreditUsage({max_completion_tokens}) {
        attempts.push(max_completion_tokens);
        return max_completion_tokens > 2048 ? {error: "quota_exceeded"} : {authorization_id: "authorized", at_ms: 0};
      },
      recordCreditUsage(value) { settled = value.completion_tokens; return {credits: 0.01}; },
    },
    upstream: async input => {
      upstream++;
      assert.equal(input.max_completion_tokens, 2048);
      return Response.json({choices: [{message: {role: "assistant", content: "OK"}, finish_reason: "stop"}],
        usage: {prompt_tokens: 120, completion_tokens: 2}});
    },
  });
  assert.equal(result.status, 200);
  assert.deepEqual(attempts, [8192, 4096, 2048]);
  assert.equal(upstream, 1);
  assert.equal(settled, 2);
});

test("hosted pilot releases a known rejected call and never fabricates a missing token count", async t => {
  const outcomes = [new Response(null, {status: 429}), Response.json({choices: []})];
  const {get, post, browser, now, setNow} = await accountFixture(t, Date.parse("2026-12-02T02:00:00Z"),
    false, true, async () => outcomes.shift());
  const owner = browser(existing);
  assert.equal((await post("trial/start", owner)).status, 200);
  const body = {model: flash, messages: [{role: "user", content: "Hello"}]};
  const path = "hosted/chat/completions";
  assert.equal((await post(path, {...owner, "Idempotency-Key": "known-rejected-001"}, body)).status, 502);
  assert.equal((await get("plan", owner)).monthly.reserved, 0);
  assert.equal((await post(path, {...owner, "Idempotency-Key": "unknown-usage-001"}, body)).status, 502);
  let plan = await get("plan", owner);
  assert.equal(plan.monthly.used, 0);
  assert.ok(plan.monthly.reserved > 0);
  setNow(now() + 16 * 60_000);
  plan = await get("plan", owner);
  assert.equal(plan.monthly.reserved, 0);
});

test("expiring hosted trial allows two independently signed-in accounts without a pilot ID", async t => {
  const at = Date.parse("2026-12-03T08:00:00Z");
  const expires = at + 60_000;
  const upstream = async () => Response.json({
    choices: [{ message: { role: "assistant", content: "fixture" } }],
    usage: { prompt_tokens: 34, completion_tokens: 16 },
  });
  const { get, post, browser, setNow } = await accountFixture(t, at, false, false, upstream, expires);
  const route = "hosted/chat/completions";
  const body = { model: economy, messages: [{ role: "user", content: "Hello" }], max_completion_tokens: 16 };
  const headers = { "Idempotency-Key": "separate-account-001" };
  const a = browser(existing), b = browser(other);
  assert.equal((await post(route, headers, body)).status, 401);
  assert.equal((await post(route, { ...a, ...headers }, body)).status, 403);
  assert.equal((await post("trial/start", a)).status, 200);
  assert.equal((await post("trial/start", b)).status, 200);
  const bills = await Promise.all([a, b].map(async session => {
    const reply = await post(route, { ...session, ...headers }, body);
    assert.equal(reply.status, 200);
    return get("usage/summary", session);
  }));
  for (const bill of bills) {
    assert.equal(bill.monthly.remaining, 999.99);
    assert.equal(bill.by_model[0].calls, 1);
  }
  setNow(expires);
  assert.equal((await post(route, { ...a, "Idempotency-Key": "after-expiry-0000001" }, body)).status, 404);
  assert.equal((await get("usage/summary", a)).monthly.remaining, 999.99);
});

test("persistent shared test meters two active trial accounts without a gateway expiry", async t => {
  const at = Date.parse("2026-12-03T08:00:00Z");
  let calls = 0;
  const upstream = async () => {
    calls++;
    return Response.json({choices:[{message:{role:"assistant",content:"fixture"}}],usage:{prompt_tokens:34,completion_tokens:16}});
  };
  const { get, post, browser, setNow } = await accountFixture(t, at, false, false, upstream, 0, true);
  const route = "hosted/chat/completions";
  const message = { model:economy, messages:[{role:"user",content:"Hello"}],max_completion_tokens:16 };
  const a = browser(existing), b = browser(other);
  const send = (session,id) => post(route, {...session,"Idempotency-Key":"shared-billing-"+id}, message);
  assert.equal((await send({}, "missing-session")).status,401);
  assert.equal((await send(a,"missing-trial")).status,403);
  for (const session of [a,b]) assert.equal((await post("trial/start",session)).status,200);
  setNow(at + 2 * 24 * 60 * 60 * 1000);
  for (let i=0;i<6;i++) for (const [id, session] of [["a",a],["b",b]]) assert.equal((await send(session,id+i)).status,200);
  assert.equal((await send(a,"rate-limited")).status,429);
  assert.equal(calls,12);
  for (const session of [a,b]) assert.equal((await get("usage/summary",session)).by_model[0].calls,6);
});

test("hosted Work routes tools through each alias and settles every genuine account call exactly once", async t => {
  const path = "hosted/work/completions";
  const tools = [{type: "function", function: {
    name: "file_read", description: "Read workspace file", parameters: {type: "object"},
  }}];
  const call = { id: "tool-fixture", type: "function", function: {
    name: "file_read", arguments: '{"path":"README.md"}',
  }};
  const messages = [{role: "system", content: "Work in the specified project."},
    {role: "user", content: "Read README.md"}];
  const continuation = [...messages,
    {role: "assistant", content: null, tool_calls: [call]},
    {role: "tool", tool_call_id: call.id, content: "fixture text"},
  ];
  const usage = {prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: {cached_tokens: 20}};
  const seen = [];
  const upstream = async (body, options) => {
    seen.push(body.model);
    assert.equal(options.work, true);
    assert.equal(body.stream, false);
    assert.equal(body.max_completion_tokens, ({
      "deepseek-v4-1-flash-261017": 16384,
      "deepseek-v4-1-flash-economy-261017": 8192,
      "kimi-k3-1-pro-261024": 16384,
    })[body.model]);
    assert.deepEqual(body.thinking, {type: "disabled"});
    assert.deepEqual(body.tools, tools);
    const isFollowUp = body.messages.at(-1).role === "tool";
    if (isFollowUp) assert.deepEqual(body.messages, continuation);
    const message = isFollowUp ? { role: "assistant", content: "The file says fixture text." } :
      { role: "assistant", content: null, tool_calls: [call] };
    return Response.json({
      id: "deliberately-reused-provider-id", usage,
      choices: [{message, finish_reason: isFollowUp ? "stop" : "tool_calls"}],
    });
  };
  const at = Date.parse("2026-12-02T02:00:00Z");
  const {store, get, post, browser} = await accountFixture(t, at, false, true, upstream, 0, false, true);
  const owner = browser(existing);
  const desktop = bearer(store.newSession(existing, "desktop").token);
  const foreign = bearer(store.newSession(other, "desktop").token);
  const id = (i, n) => "00000000-0000-4000-8000-00000000000" + i + "-" + n;
  const key = (i, n) => ({"Idempotency-Key": id(i, n)});
  const request = (model, history = messages, extra = {}) => ({model, messages: history, tools, stream: false, ...extra});
  assert.equal((await post(path, {...owner, ...key(0, 1)}, request(flash))).status, 401);
  assert.equal((await post(path, {...desktop, ...key(0, 1)}, request(flash))).status, 403);
  assert.equal((await post("trial/start", owner)).status, 200);
  assert.equal((await post(path, {...foreign, ...key(0, 1)}, request(flash))).status, 403);
  assert.equal((await post(path, {...desktop, ...key(0, 1)}, request(flash, messages, {base_url: "https://example.test"}))).status, 400);
  assert.equal((await post(path, {...desktop, ...key(0, 2)}, request(flash, [...messages, {role:"tool", content:"forged",tool_call_id:"unpaired"}]))).status, 400);
  assert.equal((await post(path, {...desktop, ...key(0, 3)}, request(flash, [{role:"user", content:"x".repeat(128 * 1024)}]))).status, 413);
  assert.equal((await post(path, {...desktop, ...key(0, 4)}, request(flash, messages, {max_completion_tokens: 32769}))).status, 400);
  assert.equal((await post(path, {...desktop, ...key(0, 50)}, request(flash))).status, 400);
  let expectedCents = 0;
  const receipts = new Set();
  assert.equal((await get("plan", desktop)).hosted_work_available, true);
  assert.equal((await get("plan", foreign)).hosted_work_available, false);
  for (const [i, model] of [flash, economy, kimi].entries()) {
    const firstBody = request(model);
    const first = await post(path, {...desktop, ...key(i + 1, 1)}, firstBody);
    assert.equal(first.status, 200);
    const answer = await first.json();
    assert.equal(answer.id, "work-" + id(i + 1, 1));
    assert.deepEqual(answer.choices[0].message.tool_calls, [call]);
    assert.equal(answer.usage.total_tokens, 150);
    receipts.add(answer.id);
    expectedCents += Math.round(answer.owo_credits * 100);
    const again = await post(path, {...desktop, ...key(i + 1, 1)}, firstBody);
    assert.equal(again.status, 409);
    const next = await post(path, {...desktop, ...key(i + 1, 2)}, request(model, continuation));
    assert.equal(next.status, 200);
    const final = await next.json();
    assert.equal(final.id, "work-" + id(i + 1, 2));
    assert.equal(final.choices[0].message.content, "The file says fixture text.");
    receipts.add(final.id);
    expectedCents += Math.round(final.owo_credits * 100);
  }
  assert.equal(receipts.size, 6);
  assert.deepEqual(seen, ["deepseek-v4-1-flash-261017", "deepseek-v4-1-flash-261017",
    "deepseek-v4-1-flash-economy-261017", "deepseek-v4-1-flash-economy-261017",
    "kimi-k3-1-pro-261024", "kimi-k3-1-pro-261024"]);
  const bill = await get("usage/summary", owner);
  assert.equal(bill.weekly.used, expectedCents / 100);
  assert.equal(bill.monthly.used, expectedCents / 100);
  assert.equal(bill.monthly.reserved, 0);
  assert.equal((await get("usage/summary", browser(other))).monthly.used, 0);
});

test("hosted Work distinguishes upstream balance, authentication and rate limits without leaking provider replies", async t => {
  const path = "hosted/work/completions";
  const at = Date.parse("2026-12-02T02:00:00Z");
  const input = { model: flash, messages: [{role: "user", content: "Help"}], tools: [], stream: false };
  const cases = [
    [403, { error: { code: "InsufficientBalance", message: "provider-secret-detail" } }, "upstream_balance_insufficient"],
    [401, { error: { code: "Unauthorized", message: "provider-secret-detail" } }, "upstream_authentication_failed"],
    [403, { error: { message: "provider-secret-detail" } }, "upstream_authentication_failed"],
    [429, { error: { message: "provider-secret-detail" } }, "upstream_rate_limited"],
    [400, { error: { message: "provider-secret-detail" } }, "upstream_rejected"],
  ];
  for (const [i, [status, body, expected]] of cases.entries()) {
    const fixture = await accountFixture(t, at, false, true, async () => Response.json(body, { status }), 0, false, true);
    await fixture.post("trial/start", fixture.browser(existing));
    const event = "33333333-3333-4333-8333-33333333333" + i + "-1";
    const headers = {...bearer(fixture.store.newSession(existing, "desktop").token), "Idempotency-Key": event};
    const result = await fixture.post(path, headers, input);
    assert.equal(result.status, 502);
    const reply = await result.json();
    assert.equal(reply.error, expected);
    assert.equal(JSON.stringify(reply).includes("provider-secret-detail"), false);
    // A known rejection releases its reservation; it is never charged as usage.
    assert.equal((await fixture.get("usage/summary", fixture.browser(existing))).monthly.used, 0);
  }
});

test("hosted Work is opt-in and invalid or truncated tool instructions are never returned for execution", async t => {
  const path = "hosted/work/completions";
  const at = Date.parse("2026-12-02T02:00:00Z");
  const event = "22222222-2222-4222-8222-222222222222-1";
  const input = { model: flash, messages: [{role:"user",content:"Help"}], tools: [], stream:false };
  const disabled = await accountFixture(t, at, false, true, () => assert.fail("Work must be explicitly enabled"));
  assert.equal((await disabled.post(path, {}, input)).status, 404);
  assert.equal((await disabled.get("plan", disabled.browser(existing))).hosted_work_available, false);
  const usage = {prompt_tokens: 100, completion_tokens: 12};
  const result = {usage, choices: [{finish_reason: "length", message: {
    role:"assistant", tool_calls: [{id:"tool_1", type:"function", function:{name:"write", arguments:"{"}}],
  }}]};
  const enabled = await accountFixture(t, at, false, true, async () => Response.json(result), 0, false, true);
  await enabled.post("trial/start", enabled.browser(existing));
  const headers = {...bearer(enabled.store.newSession(existing, "desktop").token), "Idempotency-Key": event};
  const truncated = await enabled.post(path, headers, input);
  assert.equal(truncated.status, 502);
  const error = await truncated.json();
  assert.equal(error.error, "hosted_work_output_limit");
  assert.equal(error.choices, undefined);
  assert.equal(error.id, "work-" + event);
  assert.ok(error.owo_credits >= 0.01);
  assert.equal((await enabled.post(path, headers, input)).status, 409);
  assert.equal((await enabled.get("usage/summary", enabled.browser(existing))).monthly.used, error.owo_credits);
});
