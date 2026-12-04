import { randomUUID } from "node:crypto";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const THREAD = /^[0-9a-f-]{36}$/;
const uuid = value => typeof value === "string" && ID.test(value);
const ONLINE_MS = 20_000;
const RETAIN_MS = 24 * 60 * 60_000;
const DISPATCH_MS = 8_000;
const JOB_MS = 22_000;
const RESULT_MS = 8_000;
export const RELAY_RESULT_BYTES = 768 * 1024;

const object = value => value && typeof value === "object" && !Array.isArray(value);

function operationOf(input) {
  const { method, path, body } = input;
  if (typeof path !== "string" || path.length > 96) return null;
  if (method === "GET" && body === undefined) {
    if (path === "/connect" || path === "/bootstrap" || path === "/threads" ||
        /^\/threads\?cursor=[0-9a-f-]{36}$/.test(path) || /^\/(threads|commands)\/[0-9a-f-]{36}$/.test(path)) {
      return { method, path };
    }
  }
  if (method !== "POST" || !object(body)) return null;
  if (path === "/connect" && ["android", "ios"].includes(body.platform) && Object.keys(body).length === 1) {
    return { method, path, body };
  }
  if (path === "/commands" && uuid(body.command_id) && uuid(body.workspace_id) &&
      object(body.payload) && Object.keys(body.payload).length === 1 &&
      typeof body.payload.text === "string" && body.payload.text.trim() && body.payload.text.length <= 16_000 &&
      ((body.type === "start" && Object.keys(body).length === 4 && body.thread_id === undefined) ||
       (body.type === "follow_up" && Object.keys(body).length === 5 && typeof body.thread_id === "string" && THREAD.test(body.thread_id)))) {
    return { method, path, body };
  }
  return null;
}

export function createMobileRelay({ now, store }) {
  const desktops = new Map();
  const jobs = new Map();
  const keyOf = (email, id) => JSON.stringify([email, id]);
  const liveSession = (hash, kind, owner) => store.sessionByHash(hash, kind)?.email === owner;
  const online = row => row?.active && now() - row.seen < ONLINE_MS && liveSession(row.session, "desktop", row.email);

  function cancel(row) {
    for (const [id, job] of jobs) if (job.desktop === row) jobs.delete(id);
  }

  function prune() {
    const time = now();
    for (const [key, row] of desktops) {
      if (time - row.seen >= RETAIN_MS) {
        cancel(row);
        desktops.delete(key);
      }
    }
    for (const [id, job] of jobs) if (time >= job.expires) jobs.delete(id);
  }

  function leased(email, session, input) {
    if (!uuid(input.id) || !uuid(input.lease)) return null;
    const row = desktops.get(keyOf(email, input.id));
    return row?.session === session && row.lease === input.lease && row.active ? row : null;
  }

  return {
    prune,
    list(email) {
      prune();
      return [...desktops.values()].filter(row => row.email === email).map(row => ({
        id: row.id, name: row.name, online: Boolean(online(row)), last_seen_at: row.seen,
      })).sort((a, b) => Number(b.online) - Number(a.online) || b.last_seen_at - a.last_seen_at);
    },

    poll(email, session, input) {
      const { id, lease, name } = input;
      if (!uuid(id) || !uuid(lease) || typeof name !== "string" ||
          !name.trim() || name.length > 64 || /[\p{Cc}\p{Cf}]/u.test(name)) return null;
      prune();
      const key = keyOf(email, id);
      let row = desktops.get(key);
      if (row?.lease !== lease) {
        if (online(row) || (!row && (desktops.size >= 200 ||
            [...desktops.values()].filter(other => other.email === email).length >= 12))) return null;
        if (row) cancel(row);
        row = { id, name: name.trim(), email, session, lease, active: true, seen: now() };
        desktops.set(key, row);
      }
      if (!row.active || row.session !== session) return null;
      row.seen = now();
      for (const [jobId, job] of jobs) {
        if (job.desktop !== row || job.state !== "queued") continue;
        const mobile = store.sessionByHash(job.mobile, "mobile");
        if (now() >= job.dispatchBy || mobile?.email !== email) {
          jobs.delete(jobId);
          continue;
        }
        job.state = "claimed";
        const { op, expires } = job;
        job.op = null;
        return { job: { id: jobId, ...op, principal: { session: job.mobile, expires_at: mobile.expiresAt }, expires_at: expires } };
      }
      return { job: null };
    },

    close(email, session, input, disable) {
      const row = leased(email, session, input);
      if (!row) return;
      if (disable) row.active = false;
      cancel(row);
    },

    enqueue(email, session, input) {
      prune();
      const op = operationOf(input);
      if (!op || !uuid(input.id)) return { error: "invalid_request", status: 400 };
      const desktop = desktops.get(keyOf(email, input.id));
      if (!online(desktop)) return { error: "desktop_unavailable", status: 503 };
      const rows = [...jobs.values()];
      if (jobs.size >= 96 || rows.filter(job => job.mobile === session).length >= 4 ||
          rows.filter(job => job.desktop === desktop).length >= 12) return { error: "try_later", status: 429 };
      const id = randomUUID();
      jobs.set(id, { desktop, mobile: session, op, state: "queued", dispatchBy: now() + DISPATCH_MS, expires: now() + JOB_MS });
      return { id };
    },

    result(email, session, id) {
      prune();
      const job = jobs.get(id);
      if (job?.mobile !== session || job.desktop.email !== email || !online(job.desktop)) return null;
      if (job.state !== "done") return { pending: true };
      jobs.delete(id);
      return job.result;
    },

    complete(email, session, input) {
      prune();
      const row = leased(email, session, input);
      const job = jobs.get(input.job);
      if (!row || job?.desktop !== row || job.state !== "claimed" || !liveSession(job.mobile, "mobile", email)) return false;
      if (!Number.isInteger(input.status) || input.status < 200 || input.status > 599 ||
          !object(input.body) || Buffer.byteLength(JSON.stringify(input.body)) > RELAY_RESULT_BYTES) return false;
      job.result = { status: input.status, body: input.body };
      job.state = "done";
      job.expires = now() + RESULT_MS;
      return true;
    },

    signOut(session) {
      for (const [id, job] of jobs) if (job.mobile === session) jobs.delete(id);
      for (const row of desktops.values()) {
        if (row.session === session) {
          row.active = false;
          cancel(row);
        }
      }
    },
  };
}
