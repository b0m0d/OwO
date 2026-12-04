import { randomBytes } from "node:crypto";
import { digest } from "./store.mjs";

const ONLINE_MS = 45_000;
const RETAIN_MS = 24 * 60 * 60_000;
const ACCESS_MS = 5 * 60_000;
const LIMIT_DEVICES = 500;
const LIMIT_ACCESS = 3000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const TAILNET = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net:8443$/;

function validOrigin(input, loopback) {
  if (typeof input !== "string" || input.length > 280) return false;
  try {
    const url = new URL(input);
    return url.origin === input && (TAILNET.test(input) ||
      (loopback && url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port));
  } catch {
    return false;
  }
}

export function createMobileRegistry({ now, store, loopback }) {
  const desktops = new Map();
  const accessKeys = new Map();
  const keyOf = (email, id) => JSON.stringify([email, id]);
  const online = row => row?.lease && now() - row.seen < ONLINE_MS &&
    store.sessionByHash(row.desktopSession, "desktop")?.email === row.email;

  function prune() {
    const time = now();
    for (const [key, row] of desktops) if (time - row.seen >= RETAIN_MS) desktops.delete(key);
    for (const [key, row] of accessKeys) if (time >= row.expires) accessKeys.delete(key);
  }

  return {
    publish(email, desktopSession, input) {
      if (!UUID.test(input.id ?? "") || !UUID.test(input.lease ?? "") ||
          typeof input.name !== "string" || !input.name.trim() || input.name.length > 64 ||
          /[\p{Cc}\p{Cf}]/u.test(input.name) || !validOrigin(input.origin, loopback)) return false;
      prune();
      const key = keyOf(email, input.id);
      const existing = desktops.get(key);
      if (online(existing) && (existing.desktopSession !== desktopSession || existing.lease !== input.lease)) return false;
      if (!existing && (desktops.size >= LIMIT_DEVICES ||
          [...desktops.values()].filter(row => row.email === email).length >= 12)) return false;
      desktops.set(key, { id: input.id, lease: input.lease, origin: input.origin, name: input.name.trim(),
        seen: now(), email, desktopSession });
      return true;
    },

    unpublish(email, desktopSession, input) {
      const row = desktops.get(keyOf(email, input.id));
      if (row?.lease === input.lease && row?.desktopSession === desktopSession) {
        row.lease = null;
      }
    },

    list(email) {
      prune();
      return Array.from(desktops.values())
        .filter(row => row.email === email)
        .map(row => ({ id: row.id, name: row.name, online: Boolean(online(row)), last_seen_at: row.seen }))
        .sort((a, b) => Number(b.online) - Number(a.online) || b.last_seen_at - a.last_seen_at);
    },

    issue(email, mobileSession, id) {
      if (!UUID.test(id ?? "")) return null;
      const row = desktops.get(keyOf(email, id));
      if (!online(row)) return null;
      prune();
      if (accessKeys.size >= LIMIT_ACCESS) return null;
      const access = randomBytes(32).toString("base64url");
      accessKeys.set(digest(access), { id, lease: row.lease, email, mobileSession, expires: now() + ACCESS_MS });
      return { access, origin: row.origin };
    },

    validate(email, desktopSession, input) {
      if (!UUID.test(input.id ?? "") || !UUID.test(input.lease ?? "") || !TOKEN.test(input.access ?? "")) return null;
      const claim = accessKeys.get(digest(input.access));
      const row = desktops.get(keyOf(email, input.id));
      if (!claim || claim.expires <= now() || claim.id !== input.id || claim.email !== email ||
          claim.lease !== input.lease || row?.lease !== input.lease || row.desktopSession !== desktopSession ||
          !online(row)) return null;
      const mobile = store.sessionByHash(claim.mobileSession, "mobile");
      return mobile?.email === email ? { session: claim.mobileSession, expires_at: mobile.expiresAt } : null;
    },
  };
}
