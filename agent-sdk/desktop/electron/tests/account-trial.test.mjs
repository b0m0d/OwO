import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import accountModule from "../src/main/account-session.js";

test("trial prompt is claimed once per eligible account across restarts and logins", async t => {
  const dir = mkdtempSync(join(tmpdir(), "owo-account-trial-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = "http://127.0.0.1:5207";
  const token = () => randomBytes(32).toString("base64url");
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: text => Buffer.from(text),
    decryptString: buffer => buffer.toString(),
  };
  const requests = [];
  function signIn(accountId, trialStatus = "eligible", email = "test@example.test") {
    const bearer = token();
    const client = new accountModule.DesktopAccount({
      origin, dir, safeStorage,
      fetch: async (url, options) => {
        requests.push({ url, method: options.method, authorized: options.headers.Authorization === "Bearer " + bearer });
        return Response.json({ account_id: accountId, trial: { status: trialStatus } });
      },
    });
    client.activate(bearer, { email, expiresAt: Date.now() + 60_000 });
    return client;
  }

  const firstId = token();
  const first = signIn(firstId);
  const concurrent = await Promise.all([first.takeTrialPrompt(), first.takeTrialPrompt()]);
  assert.deepEqual(concurrent.sort(), [false, true]);
  assert.equal(await signIn(firstId, "eligible", "changed@example.test").takeTrialPrompt(), false);

  const secondId = token();
  assert.equal(await signIn(secondId).takeTrialPrompt(), true);
  assert.equal(await signIn(secondId).takeTrialPrompt(), false);
  assert.equal(await signIn(token(), "active").takeTrialPrompt(), false);
  assert.equal(await signIn(token(), "expired").takeTrialPrompt(), false);
  assert.ok(requests.every(({ url, method, authorized }) =>
    url === origin + "/account/api/plan" && method === "GET" && authorized));
});

test("trial prompt IPC is scoped to the signed-in workbench main frame", () => {
  const read = name => readFileSync(new URL("../src/main/" + name, import.meta.url), "utf8");
  const main = read("main.js");
  const preload = read("preload.js");
  const channel = "account:take-trial-prompt";
  const channels = /^const ACCOUNT_CHANNELS = new Set\(\[[\s\S]*?^\]\);/m.exec(main)?.[0];
  const source = /^function isTrustedIpcSender\([\s\S]*?^\}/m.exec(main)?.[0];
  assert.ok(channels && source);
  const ACCOUNT_URL = "file:///account/index.html";
  const content = { mainFrame: { url: "http://127.0.0.1:5207/" } };
  let signedIn = true;
  const guard = vm.runInNewContext(channels + "\n" + source + "\nisTrustedIpcSender", {
    ACCOUNT_URL,
    mainWindow: { isDestroyed: () => false, webContents: content },
    accountAuthorized: () => signedIn,
    coreState: { port: 5207 },
    webUiUrl: port => "http://127.0.0.1:" + port + "/",
  });
  const event = { sender: content, senderFrame: content.mainFrame };
  assert.equal(guard(event, channel), true);
  assert.equal(guard({ ...event, senderFrame: { ...event.senderFrame } }, channel), false);
  signedIn = false;
  assert.equal(guard(event, channel), false);
  content.mainFrame.url = ACCOUNT_URL;
  assert.equal(guard(event, channel), false);
  assert.match(main, /ipcMain\.handle\("account:take-trial-prompt", \(\) => desktopAccount\.takeTrialPrompt\(\)\)/);
  assert.match(preload, /takeTrialPrompt: \(\) => ipcRenderer\.invoke\("account:take-trial-prompt"\)/);
});


test("desktop account usage accepts every range offered by the shipped renderer", async t => {
  const dir = mkdtempSync(join(tmpdir(), "owo-account-usage-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const page = readFileSync(new URL("../../web/index.html", import.meta.url), "utf8");
  const select = /<select data-credit-days>([\s\S]*?)<\/select>/.exec(page)?.[1];
  assert.ok(select, "usage period selector");
  const days = [...select.matchAll(/<option value="([0-9]+)"/g)].map(match => Number(match[1]));
  assert.deepEqual(days, [7, 30]);
  const origin = "http://127.0.0.1:5207";
  const bearer = randomBytes(32).toString("base64url");
  const client = new accountModule.DesktopAccount({
    origin, dir,
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value) },
    fetch: async (url, options) => {
      const endpoint = new URL(url);
      assert.equal(endpoint.pathname, "/account/api/usage/summary");
      assert.equal(options.headers.Authorization, "Bearer " + bearer);
      const count = Number(endpoint.searchParams.get("days"));
      return Response.json({ by_day: Array.from({length: count}, () => ({ calls: 0 })) });
    },
  });
  client.activate(bearer, { email: "test@example.test", expiresAt: Date.now() + 60_000 });
  for (const daysInWindow of days) {
    const result = await client.usageSummary(daysInWindow);
    assert.equal(result.status, "ready");
    assert.equal(result.usage.by_day.length, daysInWindow);
  }
  await assert.rejects(client.usageSummary(31), /invalid_usage_period/);
});
