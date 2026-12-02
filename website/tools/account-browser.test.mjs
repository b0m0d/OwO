import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { test } from "node:test";
import { createAccountServer } from "../../agent-sdk/services/accounts/server.mjs";
import { randomToken } from "../../agent-sdk/services/accounts/store.mjs";

// Use the app's real HTTP service, a temporary SQLite file, and a Chromium browser.
// Set OWO_PLAYWRIGHT to the full path to playwright-core/index.mjs and
// OWO_BROWSER to the installed Chrome/Edge executable before running node --test.
const { chromium } = await import(pathToFileURL(process.env.OWO_PLAYWRIGHT).href);
const password = randomToken();
const first = "first@example.test";
const second = "second@example.test";
const fresh = "new@example.test";
const samples = { prompt_tokens: 12_000, cached_prompt_tokens: 2_000, completion_tokens: 1_000 };
const billableModel = "deepseek-v4.1-flash-economy";
const oneDay = 24 * 60 * 60 * 1000;

async function fixture(t, { meter = true } = {}) {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  const origin = "http://127.0.0.1:" + port;
  const dir = mkdtempSync(join(tmpdir(), "owo-web-usage-"));
  const inbox = new Map();
  const today = Date.parse("2026-12-03T06:00:00Z");
  let clock = today - 10 * oneDay;
  const { server, store } = createAccountServer({
    origin, database: join(dir, "accounts.sqlite"), serveSite: true,
    now: () => clock, usageToken: meter ? randomToken() : "",
    registration: { key: randomBytes(32), sendCode: async (email, code) => { inbox.set(email, code); } },
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
  });
  await store.setAccount(first, password);
  await store.setAccount(second, password);
  const account_id = store.plan(first).account_id;
  function seed(event_id) {
    const auth = store.authorizeCreditUsage({ account_id, event_id, model: billableModel,
      max_prompt_tokens: 12_000, max_completion_tokens: 1_000 });
    assert.equal(auth.allowed, true);
    store.recordCreditUsage({ account_id, event_id, authorization_id: auth.authorization_id, ...samples });
  }
  if (meter) seed("ordered-older");
  clock = today;
  if (meter) seed("ordered-recent");
  return { inbox, origin, expire: () => { clock += 40 * oneDay; } };
}

async function pageFor(t, options = {}) {
  const browser = await chromium.launch({ executablePath: process.env.OWO_BROWSER, headless: true });
  t.after(() => browser.close());
  return browser.newPage(options);
}

async function login(page, email) {
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  await page.locator("#login-button").click();
  await page.locator("#account-overview").waitFor({ state: "visible" });
  assert.equal(await page.locator("#account-email").textContent(), email);
}

async function waitText(page, id, value) {
  await page.locator(id).filter({ hasText: value }).waitFor({ state: "visible" });
}

test("real account usage shows different 7/30-day data, isolates accounts, and clears on expiry", { timeout: 50_000 }, async t => {
  const f = await fixture(t);
  const page = await pageFor(t, { viewport: { width: 1440, height: 900 } });
  assert.equal((await page.request.get(f.origin + "/account/api/usage/summary?days=7")).status(), 401);
  await page.goto(f.origin + "/account/");
  await page.locator("#login-form").waitFor();
  assert.equal(await page.locator("#account-usage").isVisible(), false);
  await login(page, first);
  await waitText(page, "#account-plan-name", "Free");
  await waitText(page, "#usage-input", "12,000");
  await waitText(page, "#usage-output", "1,000");
  await waitText(page, "#usage-cached", "2,000");
  await page.locator("#usage-month").click();
  await waitText(page, "#usage-input", "24,000");
  assert.equal(await page.locator("#usage-month").getAttribute("aria-pressed"), "true");
  await page.locator("#sign-out").click();
  await page.locator("#login-form").waitFor();
  assert.equal(await page.locator("#account-email").textContent(), "");
  assert.equal(await page.locator("#usage-input").textContent(), "");
  await login(page, second);
  await waitText(page, "#usage-state", "没有已记录的用量");
  assert.equal(await page.locator("#usage-metrics").isVisible(), false);
  f.expire();
  await page.locator("#usage-month").click();
  await waitText(page, "#account-error", "登录已过期");
  assert.equal(await page.locator("#account-usage").isVisible(), false);
});

test("mobile registration, disabled metering, and authenticated desktop handoff", { timeout: 50_000 }, async t => {
  const f = await fixture(t, { meter: false });
  const page = await pageFor(t, { viewport: { width: 390, height: 844 }, colorScheme: "dark" });
  await page.goto(f.origin + "/account/?mode=register");
  await page.locator("#register-email").fill(fresh);
  const codeResponse = page.waitForResponse(r => r.url().endsWith("/register/code"));
  await page.locator("#send-code").click();
  assert.ok((await codeResponse).ok());
  await page.locator("#register-code").fill(f.inbox.get(fresh));
  await page.locator("#register-password").fill(password);
  await page.locator("#register-button").click();
  await page.locator("#trial-ready").waitFor();
  await page.locator("#trial-ready-later").click();
  await waitText(page, "#account-email", fresh);
  await waitText(page, "#usage-state", "计量尚未启用");
  assert.equal(await page.locator("#usage-metrics").isVisible(), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const state = randomToken();
  const challenge = randomToken();
  await page.goto(f.origin + "/account/?state=" + state + "&code_challenge=" + challenge);
  await page.locator("#continue-app").waitFor();
  assert.equal(await page.locator("#account-usage").isVisible(), false);
  const response = page.waitForResponse(r => r.url().endsWith("/desktop/authorize"));
  await page.locator("#continue-app").click();
  const callback = new URL((await (await response).json()).redirect);
  assert.equal(callback.protocol, "homes.dafeiyu.owo:");
  assert.equal(callback.searchParams.get("state"), state);
});
