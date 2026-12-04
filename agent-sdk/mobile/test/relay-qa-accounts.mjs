import { createServer } from "node:https";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createAccountServer } from "../../services/accounts/server.mjs";

const [, , scratch, tls] = process.argv;
if (!scratch || !tls) throw new Error("Pass private test and TLS directories");
const root = resolve(scratch);
await mkdir(root, { recursive: true, mode: 0o700 });
const release = process.env.OWO_ANDROID_RELEASE_APK;
const releaseBytes = release ? await readFile(release) : null;
const officialOrigin = "https://owo.dafeiyu.homes";
const accounts = createAccountServer({
  origin: release ? officialOrigin : "https://127.0.0.1:18790",
  database: join(root, "accounts.sqlite"), nativeMobileRelay: true,
});
const primary = "android-a@example.test";
const other = "android-b@example.test";
const passwordA = randomBytes(16).toString("hex");
const passwordB = randomBytes(16).toString("hex");
await accounts.store.setAccount(primary, passwordA);
await accounts.store.setAccount(other, passwordB);
const desktop = accounts.store.newSession(primary, "desktop");
const key = await readFile(join(tls, "service.key"));
const cert = await readFile(join(tls, "service.pem"));

const seen = new Set();
const serve = (req, res) => {
  if (releaseBytes && req.method === "GET" && req.url === "/downloads/OwO-0.1.1.apk" &&
      req.socket.servername === "owo.dafeiyu.homes") {
    res.writeHead(200, { "Content-Type": "application/vnd.android.package-archive",
      "Content-Length": releaseBytes.length, "Cache-Control": "no-store" });
    return res.end(releaseBytes);
  }
  const type = req.url.startsWith("/account/api/desktop/native/v2/") ? "desktop" :
    req.url.startsWith("/account/api/mobile/") ? "android" : null;
  if (type) {
    const source = type + " " + req.socket.remoteAddress + " -> " + req.socket.localAddress + " " + req.socket.getProtocol();
    if (!seen.has(source)) {
      seen.add(source);
      console.log(source);
      if (release && type === "android") console.log("Android release SNI " + req.socket.servername);
    }
  }
  accounts.server.emit("request", req, res);
};
const addresses = process.env.OWO_ANDROID_PREFLIGHT_LOCAL === "1" ? ["127.0.0.1"] : ["127.0.0.1", "192.0.2.1"];
const listeners = addresses.map(address => {
  const listener = createServer({ key, cert, requestTimeout: 15_000 }, serve);
  listener.listen(18790, address);
  return listener;
});
await Promise.all(listeners.map(listener => once(listener, "listening")));
await writeFile(join(root, "desktop-session.json"), JSON.stringify(desktop), { mode: 0o600, flag: "wx" });
await writeFile(join(root, "local-test-accounts.json"), JSON.stringify({ primary, other, passwordA, passwordB }),
  { mode: 0o600, flag: "wx" });

for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
  for (const listener of listeners) {
    listener.closeAllConnections();
    listener.close();
  }
  accounts.server.close();
});
