import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { RequestAuth } from "../request-auth.ts";
import type { GroupRecord, Message, Store } from "../store.ts";
import { createOwobotMobile } from "./owo-mobile.ts";
import type { RouteContext } from "./table.ts";

const port = 12345;
class Reply extends EventEmitter {
  status = 0;
  data = "";
  headersSent = false;
  destroyed = false;
  setHeader() {}
  writeHead(status: number) { this.status = status; this.headersSent = true; }
  write(value: string) { this.data += value; }
  end(value = "") { this.data += value; }
  destroy() { this.destroyed = true; this.emit("close"); }
  json() { return JSON.parse(this.data); }
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "owo-mobile-"));
  const group = { id: randomUUID(), cwd: root, name: "Fixture workspace" } as GroupRecord;
  const messages = new Map<string, Message[]>();
  const tasks = new Map<string, { threadId: string; title: string; updatedAt: number }>();
  const ops = new Map<string, { id: string; threadId: string; cancelled: boolean; requestMessageId: string }>();
  const store = {
    group: (id: string) => id === group.id ? group : undefined,
    groupTasks: () => [...tasks.values()],
    groupTaskByThread: (_group: string, thread: string) => tasks.get(thread),
    createGroupTask: (_group: string, title: string, _activate: boolean, threadId: string) => {
      if (tasks.has(threadId)) return null;
      const task = { threadId, title, updatedAt: Date.now() };
      tasks.set(threadId, task);
      return task;
    },
    messagesFor: (thread: string) => messages.get(thread) ?? [],
  } as unknown as Store;
  const session = { kind: "session", via: "bearer", scopes: ["admin"], session: { id: "desktop" } } as RequestAuth;
  let sends = 0;
  let approvals = 0;
  const service = createOwobotMobile({
    dataDir: root, store, port: () => port, isLive: session => session === "desktop",
    operations: () => ops.values(),
    channels: async ctx => {
      const body = await ctx.readBody(ctx.req);
      if (ctx.path.endsWith("/interrupt")) {
        const op = ops.get(body.threadId);
        if (!op || op.id !== body.expectedRunId) return ctx.json(ctx.res, 409, {});
        op.cancelled = true;
        service.endRun(group.id, op);
        return ctx.json(ctx.res, 200, { ok: true });
      }
      sends++;
      const message: Message = { id: randomUUID(), role: "user", kind: "text", text: body.text, sendId: body.sendId, at: Date.now() };
      messages.set(body.threadId, [...store.messagesFor(body.threadId), message]);
      const op = { id: randomUUID(), threadId: body.threadId, cancelled: false, requestMessageId: message.id };
      ops.set(body.threadId, op);
      service.startRun(group.id, op);
      ctx.json(ctx.res, 202, { threadId: body.threadId, message });
    },
    botMessages: async ctx => {
      const { requestId, behavior } = await ctx.readBody(ctx.req);
      const thread = ctx.path.split("/")[3]!;
      const found = messages.get(thread)?.find(message => message.card?.requestId === requestId);
      approvals++;
      await Promise.resolve();
      if (found?.card) found.card.answered = behavior;
      ctx.json(ctx.res, 200, { outcome: behavior === "allow" ? "allowed-once" : "rejected" });
    },
  });
  const url = new URL("http://127.0.0.1:" + port + "/api/groups/" + group.id + "?view=owo-mobile-bridge");
  const response = new Reply();
  const base = { socket: { remoteAddress: "127.0.0.1" }, headers: { host: url.host } };
  const ctx = { path: url.pathname, url, method: "GET", auth: session, req: base, res: response,
    json: (_: unknown, status: number, body: unknown) => { response.writeHead(status); response.end(JSON.stringify(body)); } } as unknown as RouteContext;

  let token = "";
  const device = randomUUID();
  async function connect() {
    await service.discovery(ctx);
    token = response.json().token;
  }
  async function call(path: string, body?: unknown, auth = token, deviceId = device) {
    const res = new Reply();
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), base, {
      method: body ? "POST" : "GET",
      headers: { ...base.headers, authorization: "Bearer " + auth, "x-owo-mobile-device": deviceId },
    });
    await service.handle(req as unknown as IncomingMessage, res as unknown as ServerResponse, new URL("/_owo_mobile/v1" + path, url));
    return res;
  }
  function card(thread: string) {
    const target = randomUUID();
    messages.get(thread)!.push({ id: randomUUID(), role: "bot", kind: "options", at: Date.now(),
      card: { requestId: target, requestType: "permission", tool: "read", title: "Check project", subtitle: "Open the project fixture", options: ["Allow", "Deny"] } });
  }
  return { group, connect, call, card, count: () => ({ sends, approvals }) };
}

describe("OwOBot mobile workspace", () => {
  it("durably returns one acceptance receipt and checks the scoped thread and run", async () => {
    const f = setup();
    await f.connect();
    expect((await f.call("/workspace", undefined, "invalid")).status).toBe(401);
    const command_id = randomUUID();
    const start = { type: "start", command_id, workspace_id: f.group.id, payload: { text: "Check project" } };
    expect((await f.call("/commands", { ...start, workspace_id: randomUUID() })).status).toBe(403);
    const receipt = (await f.call("/commands", start)).json();
    expect(receipt).toMatchObject({ thread_id: command_id, command_id, status: "accepted" });
    expect((await f.call("/commands", start)).json()).toEqual(receipt);
    expect((await f.call("/commands", { ...start, payload: { text: "Different" } })).status).toBe(409);
    expect((await f.call("/commands/" + command_id)).json()).toEqual(receipt);
    expect((await f.call("/commands/" + command_id, undefined, undefined, randomUUID())).status).toBe(404);
    expect((await f.call("/threads/" + randomUUID())).status).toBe(403);
    expect(f.count().sends).toBe(1);

    const stop = { command_id: randomUUID(), workspace_id: f.group.id, thread_id: command_id, type: "stop",
      target_id: randomUUID(), revision: randomUUID() };
    expect((await f.call("/commands", stop)).status).toBe(409);
    expect((await f.call("/commands", { ...stop, command_id: randomUUID(), target_id: receipt.run_id, revision: receipt.run_id })).json().status).toBe("stopped");
    expect((await f.call("/threads/" + command_id)).json().status).toBe("stopped");
  });

  it("accepts one exact live approval revision and uses the owning conversation", async () => {
    const f = setup();
    await f.connect();
    const thread = randomUUID();
    await f.call("/commands", { command_id: thread, workspace_id: f.group.id, type: "start", payload: { text: "Approval fixture" } });
    f.card(thread);
    const snapshot = (await f.call("/threads/" + thread)).json();
    const approval = snapshot.messages.find((message: { kind: string }) => message.kind === "approval");
    expect(snapshot.status).toBe("approval");
    const decide = { command_id: randomUUID(), workspace_id: f.group.id, thread_id: thread, type: "approval",
      target_id: approval.target_id, revision: approval.revision, payload: { decision: "deny" } };
    const [one, two] = await Promise.all([f.call("/commands", decide),
      f.call("/commands", { ...decide, command_id: randomUUID(), payload: { decision: "allow" } })]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
    expect(f.count().approvals).toBe(1);
    expect((await f.call("/threads/" + thread)).json().messages.find((message: { kind: string }) => message.kind === "approval").state).toBe("deny");
  });
});
