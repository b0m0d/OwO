import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QRCodeSVG } from "qrcode.react";
import { z } from "zod";
import { liveDecisionRefusal } from "../../shared/live-approval.ts";
import { ATTACHMENTS_DIR } from "../attachments.ts";
import { queuedChannelMessage } from "../channel-queue.ts";
import { json, readBody } from "../harness/http.ts";
import { MESSAGE_FILE_DOWNLOAD_MAX_BYTES, messageFileDisposition, openMessageFile } from "../message-file.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { GroupRecord, Message, Store } from "../store.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

const BRIDGE = "/_owo_mobile/v1";
const LEASE_MS = 15 * 60_000;
const PAGE = 24;
const TRANSCRIPT_PAGE = 50;
const id = z.uuidv4();
const text = z.string().trim().min(1).max(16_000);
const command = z.discriminatedUnion("type", [
  z.object({ command_id: id, workspace_id: id, type: z.literal("start"), payload: z.object({ text }).strict() }).strict(),
  z.object({ command_id: id, workspace_id: id, thread_id: id, type: z.literal("follow_up"), payload: z.object({ text }).strict() }).strict(),
  z.object({ command_id: id, workspace_id: id, thread_id: id, type: z.literal("stop"), target_id: id, revision: id }).strict(),
  z.object({ command_id: id, workspace_id: id, thread_id: id, type: z.literal("approval"),
    target_id: z.string().min(1).max(160), revision: z.string().regex(/^[a-f0-9]{64}$/),
    payload: z.object({ decision: z.enum(["allow", "deny"]) }).strict() }).strict(),
]);
type Command = z.infer<typeof command>;
type SessionAuth = Extract<RequestAuth, { kind: "session" }>;
type Lease = { group: string; auth: SessionAuth; expires: number };
type Operation = { id: string; threadId: string; cancelled: boolean; requestMessageId?: string };
type Run = { id: string; state: "running" | "finished" | "stopped"; request: string | null };
type Receipt = {
  command_id: string; thread_id: string; status: "accepted" | "queued" | "stopped" | "resolved" | "interrupted" | "applying" | "rejected";
  run_id?: string; decision?: "allow" | "deny"; error?: string;
};
type Row = { fingerprint: string; receipt: string; code: number; type: Command["type"] };
type Result = { code: number; body: Record<string, unknown> };

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const approval = (card: Message["card"]) => Boolean(card?.requestId && card.requestType === "permission");
const revision = (message: Message) => digest(JSON.stringify([message.id, message.card]));
const failure = (status: number, error: string) => Object.assign(new Error(error), { status });
const validId = (value: unknown): value is string => id.safeParse(value).success;

function attachedFiles(thread: string, message: Message) {
  if (message.role !== "bot") return [];
  return (message.attachments ?? []).flatMap((file, index) => {
    if (file.kind === "audio" || !/^\/api\/attachments\/[A-Za-z0-9._%-]+$/.test(file.path)) return [];
    return [{
      id: [thread, message.id, index, digest(file.path).slice(0, 12)].join("."),
      name: file.name || (file.kind === "image" ? "图片" : "下载文件"),
      path: file.path,
    }];
  });
}

function wireMessage(thread: string, message: Message) {
  if (message.kind === "text") return {
    id: message.id, kind: "text", role: message.role, author: message.from?.name, text: message.text,
    artifacts: attachedFiles(thread, message).map(({ id, name }) => ({ id, name })),
  };
  if (message.kind === "activity" && message.tool) return {
    id: message.id, kind: "step", label: message.tool.label || message.tool.name, ok: message.tool.ok,
  };
  const card = message.card;
  if (card && approval(card)) return {
    id: message.id, kind: "approval", target_id: card.requestId, revision: revision(message),
    title: card.title, detail: card.subtitle, tool: card.tool, held: card.held,
    state: card.answered || (card.expired || card.dismissed || card.stopped ? "unavailable" : "pending"),
  };
  if (card && !card.answered && !card.dismissed && !card.expired) {
    return { id: message.id, kind: "notice", label: "此请求需要在 Windows 上处理", detail: card.title };
  }
  return undefined;
}

async function invoke(route: RouteHandler, ctx: RouteContext, path: string, body: Record<string, unknown>): Promise<Result> {
  let response: Result | undefined;
  await route({
    ...ctx, path, method: "POST", readBody: async () => body,
    json: (_res, code, value) => { response = { code, body: value as Record<string, unknown> }; },
  });
  if (!response) throw failure(503, "协作服务暂不可用");
  return response;
}

export function createOwobotMobile(options: {
  dataDir: string;
  store: Store;
  port: () => number;
  isLive: (session: string) => boolean;
  channels: RouteHandler;
  botMessages: RouteHandler;
  operations: (group: string) => Iterable<Operation>;
}) {
  const { store } = options;
  const epoch = randomUUID();
  const leases = new Map<string, Lease>();
  const groups = new Set<string>();
  const subscribers = new Set<() => void>();
  const activeCommands = new Set<string>();
  const activeDecisions = new Set<string>();
  let seq = 0;
  let database: DatabaseSync | undefined;
  const db = () => {
    if (database) return database;
    database = new DatabaseSync(join(options.dataDir, "owo-mobile.sqlite"));
    database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 3000;");
    database.exec(
      "CREATE TABLE IF NOT EXISTS command_receipts (device TEXT, command TEXT, fingerprint TEXT NOT NULL, type TEXT NOT NULL, receipt TEXT NOT NULL, code INTEGER NOT NULL, PRIMARY KEY(device, command));" +
      "CREATE TABLE IF NOT EXISTS runs (thread TEXT PRIMARY KEY, id TEXT NOT NULL, state TEXT NOT NULL, request TEXT);",
    );
    return database;
  };
  const cursor = () => epoch + ":" + seq;
  const changed = () => {
    seq += 1;
    for (const notify of subscribers) notify();
  };
  const room = (group: string) => {
    const value = store.group(group);
    return value && !value.dm && value.cwd ? value : null;
  };
  const hasTask = (group: GroupRecord, thread: string) =>
    store.groupTaskByThread(group.id, thread) && group.owobotTeamThreads?.[thread]?.channel !== "dm";
  const activeRun = (group: GroupRecord, thread: string) =>
    [...options.operations(group.id)].find(op => op.threadId === thread && !op.cancelled);
  const lastRun = (thread: string) => db().prepare("SELECT id, state, request FROM runs WHERE thread = ?").get(thread) as Run | undefined;
  const workingRun = (group: GroupRecord, thread: string) => {
    const op = activeRun(group, thread);
    return op ? { id: op.id, state: "running" as const, request: op.requestMessageId ?? null } : lastRun(thread);
  };
  const startRun = (group: string, op: Operation) => {
    if (!groups.has(group)) return;
    try {
      db().prepare("INSERT INTO runs (thread,id,state,request) VALUES (?,?,'running',?) ON CONFLICT(thread) DO UPDATE SET id=excluded.id,state=excluded.state,request=excluded.request")
        .run(op.threadId, op.id, op.requestMessageId ?? null);
    } catch { /* The conversation can run when mobile metadata storage is unavailable. */ }
  };
  const endRun = (group: string, op: Operation) => {
    if (!groups.has(group)) return;
    try {
      db().prepare("UPDATE runs SET state=? WHERE thread=? AND id=?").run(op.cancelled ? "stopped" : "finished", op.threadId, op.id);
    } catch { /* Runtime completion still settles the original conversation. */ }
  };
  function summary(group: GroupRecord, thread: string, messages: Message[]) {
    const task = store.groupTaskByThread(group.id, thread)!;
    const run = workingRun(group, thread);
    const latestRequest = messages.findLast(message => message.role === "user" && !message.aside);
    const latestTurn = messages.findLast(message => message.turnTerminal || message.turnSucceeded !== undefined);
    const pending = messages.some(message => approval(message.card) && !liveDecisionRefusal(message.card));
    const active = Boolean(activeRun(group, thread));
    const status = pending && active ? "approval" : active ? "running"
      : run?.state === "stopped" || latestRequest?.requestCancelled ? "stopped"
      : run?.state === "running" || latestRequest?.requestPending ? "interrupted"
      : latestTurn?.turnSucceeded === false ? "failed"
      : latestRequest ? "completed" : "ready";
    return {
      thread_id: thread, title: task.title, updated_at: task.updatedAt ?? task.createdAt ?? 0, status,
      run_id: run?.id ?? null, run_revision: active ? run?.id : null,
    };
  }
  function snapshot(group: GroupRecord, thread: string, before: string | null = null) {
    const messages = store.messagesFor(thread);
    const end = before === null ? messages.length : messages.findIndex(message => message.id === before);
    if (end < 0) throw failure(409, "消息已更新，请重新加载");
    const start = Math.max(0, end - TRANSCRIPT_PAGE);
    return {
      ...summary(group, thread, messages), cursor: cursor(),
      messages: messages.slice(start, end).flatMap(message => {
        const wire = wireMessage(thread, message);
        return wire ? [wire] : [];
      }),
      before: start ? messages[start]?.id ?? null : null,
    };
  }
  function subscribe(ctx: RouteContext, group: GroupRecord, thread: string) {
    const { req, res, url } = ctx;
    const last = req.headers["last-event-id"] ?? url.searchParams.get("after");
    let lastSent = typeof last === "string" && last === cursor() ? last : "";
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store",
      "x-accel-buffering": "no", "x-content-type-options": "nosniff",
    });
    res.write(": connected\n\n");
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const send = () => {
      timeout = undefined;
      if (res.destroyed || res.writableLength > 1_048_576) return res.destroy();
      const current = room(group.id);
      if (ctx.auth.kind !== "session" || !options.isLive(ctx.auth.session.id)) return res.end();
      if (!current || !hasTask(current, thread)) {
        res.write("event: removed\ndata: {}\n\n");
        return res.end();
      }
      if (lastSent === cursor()) return;
      const data = snapshot(current, thread);
      const event = lastSent ? "snapshot" : "reset";
      lastSent = data.cursor;
      res.write("id: " + data.cursor + "\nevent: " + event + "\ndata: " + JSON.stringify(data) + "\n\n");
    };
    const notify = () => { timeout ??= setTimeout(() => { try { send(); } catch { res.destroy(); } }, 150); };
    const ping = setInterval(() => {
      if (ctx.auth.kind !== "session" || !options.isLive(ctx.auth.session.id)) return res.end();
      if (!res.destroyed) res.write(": heartbeat\n\n");
    }, 12_000);
    subscribers.add(notify);
    res.once("close", () => { subscribers.delete(notify); clearTimeout(timeout); clearInterval(ping); });
    send();
  }
  async function decide(ctx: RouteContext, thread: string, target: string, behavior: "allow" | "deny", expected?: string) {
    const message = store.messagesFor(thread).find(row => row.card?.requestId === target);
    if (!message || !approval(message.card) || liveDecisionRefusal(message.card) || (expected && expected !== revision(message))) {
      throw failure(409, "这条审批已处理或过期");
    }
    const key = thread + ":" + target;
    if (activeDecisions.has(key)) throw failure(409, "这条审批正在处理");
    activeDecisions.add(key);
    try {
      const result = await invoke(options.botMessages, ctx, "/api/threads/" + thread + "/respond", { requestId: target, behavior });
      if (result.code >= 400) throw failure(result.code, result.code === 403 ? "这条审批需要在电脑端处理" : "这条审批已处理或过期");
      const outcome = result.body.outcome;
      if (result.body.alreadySettled || outcome !== (behavior === "allow" ? "allowed-once" : "rejected")) throw failure(409, "这条审批已处理或过期");
    } finally { activeDecisions.delete(key); }
  }
  function putReceipt(device: string, result: Receipt, code: number) {
    db().prepare("UPDATE command_receipts SET receipt = ?, code = ? WHERE device = ? AND command = ?")
      .run(JSON.stringify(result), code, device, result.command_id);
  }
  function lookup(device: string, command: string, group: GroupRecord): { row: Row; receipt: Receipt } | null {
    const row = db().prepare("SELECT fingerprint,receipt,code,type FROM command_receipts WHERE device=? AND command=?").get(device, command) as Row | undefined;
    if (!row) return null;
    const receipt = JSON.parse(row.receipt) as Receipt;
    if (receipt.status === "applying" && !activeCommands.has(device + ":" + command)) {
      const match = hasTask(group, receipt.thread_id);
      const message = match && store.messagesFor(receipt.thread_id).find(entry => entry.sendId === command);
      const queued = match && queuedChannelMessage(group.id, receipt.thread_id, command);
      receipt.status = (row.type === "start" || row.type === "follow_up") && message ? "accepted"
        : (row.type === "start" || row.type === "follow_up") && queued ? "queued" : "interrupted";
      const run = workingRun(group, receipt.thread_id);
      if (message && run?.request === message.id) receipt.run_id = run.id;
      row.code = 200;
      putReceipt(device, receipt, row.code);
    } else if (receipt.status === "queued" && hasTask(group, receipt.thread_id)) {
      const message = store.messagesFor(receipt.thread_id).find(entry => entry.sendId === command);
      if (message) {
        receipt.status = "accepted";
        const run = workingRun(group, receipt.thread_id);
        if (run?.request === message.id) receipt.run_id = run.id;
        putReceipt(device, receipt, row.code);
      }
    }
    return { row, receipt };
  }

  async function apply(ctx: RouteContext, group: GroupRecord, device: string, input: Command) {
    const { res } = ctx;
    const commandId = input.command_id;
    const thread = input.type === "start" ? commandId : input.thread_id;
    const fingerprint = digest(JSON.stringify(input));
    const previous = lookup(device, commandId, group);
    if (previous) return previous.row.fingerprint === fingerprint
      ? json(res, previous.row.code, previous.receipt)
      : json(res, 409, { error: "命令编号已被使用" });
    if (input.type !== "start" && !hasTask(group, thread)) return json(res, 403, { error: "设备未获得此会话权限" });

    const receipt: Receipt = { command_id: commandId, thread_id: thread, status: "applying" };
    db().prepare("INSERT INTO command_receipts (device,command,fingerprint,type,receipt,code) VALUES (?,?,?,?,?,202)")
      .run(device, commandId, fingerprint, input.type, JSON.stringify(receipt));
    const key = device + ":" + commandId;
    activeCommands.add(key);
    let code = 200;
    try {
      if (input.type === "start" || input.type === "follow_up") {
        if (input.type === "start" && !store.createGroupTask(group.id, input.payload.text, false, thread)) {
          throw failure(409, "任务编号已存在");
        }
        const result = await invoke(options.channels, ctx, "/api/groups/" + group.id + "/messages", {
          threadId: thread, sendId: commandId, text: input.payload.text,
        });
        if (result.code >= 400) throw failure(result.code, result.body.code === "spend_cap" ? "电脑端模型用量已达上限" : "电脑端未接收这条消息");
        const message = result.body.message as Message | undefined;
        receipt.status = result.body.queued ? "queued" : "accepted";
        const run = workingRun(group, thread);
        if (message && run?.request === message.id) receipt.run_id = run.id;
        code = 202;
      } else if (input.type === "stop") {
        const result = await invoke(options.channels, ctx, "/api/groups/" + group.id + "/interrupt", {
          threadId: thread, expectedRunId: input.target_id, expectedRunRevision: input.revision,
        });
        if (result.code >= 400) throw failure(result.code, "任务已经结束或进入新的一轮");
        receipt.status = "stopped";
        receipt.run_id = input.target_id;
      } else {
        await decide(ctx, thread, input.target_id, input.payload.decision, input.revision);
        receipt.status = "resolved";
        receipt.decision = input.payload.decision;
      }
    } catch (error) {
      const status = (error as { status?: number }).status;
      code = status && status >= 400 && status < 500 ? status : 200;
      receipt.status = code === 200 ? "interrupted" : "rejected";
      receipt.error = code === 200 ? "电脑未能确认操作结果，请查看任务" : (error instanceof Error ? error.message : "操作已被拒绝");
    } finally {
      activeCommands.delete(key);
    }
    putReceipt(device, receipt, code);
    changed();
    return json(res, code, receipt);
  }

  const discovery: RouteHandler = async ctx => {
    const match = /^\/api\/groups\/([\w-]+)(\/messages)?$/.exec(ctx.path);
    if (!match) return PASS;
    const discover = ctx.method === "GET" && !match[2] && ctx.url.searchParams.get("view") === "owo-mobile-bridge";
    const desktopApproval = ctx.method === "POST" && match[2] ? ctx.url.searchParams.get("owoApproval") : null;
    if (!discover && desktopApproval === null) return PASS;
    const group = room(match[1]!);
    if (!group || ctx.auth.kind !== "session" || ctx.auth.via !== "bearer" ||
        !ctx.auth.scopes.includes("admin") || !options.isLive(ctx.auth.session.id) ||
        ctx.req.socket.remoteAddress !== "127.0.0.1" || ctx.req.headers.origin) {
      return json(ctx.res, 403, { error: "桌面工作区会话不可用" });
    }
    ctx.res.setHeader("cache-control", "no-store");
    if (desktopApproval !== null) {
      if (!validId(desktopApproval) || !hasTask(group, desktopApproval)) return json(ctx.res, 404, { error: "会话不存在" });
      const body = await ctx.readBody(ctx.req, 8192);
      if (typeof body?.requestId !== "string" || (body.behavior !== "allow" && body.behavior !== "deny")) {
        return json(ctx.res, 400, { error: "请对本次请求选择允许或拒绝" });
      }
      await decide(ctx, desktopApproval, body.requestId, body.behavior);
      return json(ctx.res, 200, { ok: true, outcome: body.behavior === "allow" ? "allowed-once" : "rejected" });
    }
    groups.add(group.id);
    for (const [key, lease] of leases) {
      if (lease.expires <= Date.now() || lease.auth.session.id === ctx.auth.session.id) leases.delete(key);
    }
    const token = randomBytes(32).toString("base64url");
    leases.set(token, { group: group.id, auth: ctx.auth, expires: Date.now() + LEASE_MS });
    return json(ctx.res, 200, { version: 1, workspace_id: group.id, port: options.port(), token });
  };

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (!url.pathname.startsWith(BRIDGE + "/")) return false;
    res.setHeader("cache-control", "no-store");
    const token = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization ?? "")?.[1];
    const lease = token && leases.get(token);
    const group = lease && room(lease.group);
    if (req.socket.remoteAddress !== "127.0.0.1" || req.headers.origin ||
        req.headers.host !== "127.0.0.1:" + options.port() ||
        !lease || !group || lease.expires <= Date.now() || !options.isLive(lease.auth.session.id)) {
      json(res, 401, { error: "工作区连接需要刷新" });
      return true;
    }
    lease.expires = Date.now() + LEASE_MS;
    const path = url.pathname.slice(BRIDGE.length);
    const ctx: RouteContext = { req, res, url, path, method: req.method ?? "GET", auth: lease.auth, json, readBody };
    try {
      const threadRoute = /^\/threads\/([\w-]+)(\/events)?$/.exec(path);
      const receiptRoute = /^\/commands\/([\w-]+)$/.exec(path);
      if (ctx.method === "GET" && path === "/workspace") {
        json(res, 200, { id: group.id, name: group.name });
      } else if (ctx.method === "GET" && path === "/qr") {
        const link = url.searchParams.get("link") ?? "";
        if (!/^https:\/\/[a-z0-9.-]+\.ts\.net:8443\/mobile\/$/.test(link)) throw failure(400, "链接不可用");
        const svg = renderToStaticMarkup(createElement(QRCodeSVG, { value: link, size: 192, level: "M", marginSize: 4 }));
        json(res, 200, { svg });
      } else if (ctx.method === "GET" && path === "/threads") {
        const tasks = store.groupTasks(group.id).filter(task => !task.archivedAt && hasTask(group, task.threadId))
          .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0) || a.threadId.localeCompare(b.threadId));
        const after = url.searchParams.get("cursor");
        const offset = after ? tasks.findIndex(task => task.threadId === after) + 1 : 0;
        if (after && offset === 0) throw failure(409, "任务清单已有更新");
        const page = tasks.slice(offset, offset + PAGE);
        json(res, 200, {
          threads: page.map(task => summary(group, task.threadId, store.messagesTail(task.threadId, 50).messages)),
          next_cursor: offset + PAGE < tasks.length ? page.at(-1)?.threadId : null,
        });
      } else if (ctx.method === "GET" && threadRoute) {
        const thread = threadRoute[1]!;
        if (!hasTask(group, thread)) throw failure(403, "设备未获得此会话权限");
        if (threadRoute[2]) subscribe(ctx, group, thread);
        else json(res, 200, snapshot(group, thread, url.searchParams.get("before")));
      } else if (ctx.method === "GET" && path.startsWith("/artifacts/")) {
        const artifact = path.slice("/artifacts/".length);
        const [thread, messageId] = artifact.split(".");
        if (!thread || !messageId || !hasTask(group, thread)) throw failure(403, "设备未获得此产物权限");
        const message = store.messagesFor(thread).find(row => row.id === messageId);
        const file = message && attachedFiles(thread, message).find(entry => entry.id === artifact);
        if (!file) throw failure(404, "产物已不可用");
        const opened = await openMessageFile(file.path, [ATTACHMENTS_DIR], MESSAGE_FILE_DOWNLOAD_MAX_BYTES);
        res.writeHead(200, {
          "content-type": "application/octet-stream", "content-length": String(opened.bytes),
          "content-disposition": messageFileDisposition(file.name), "x-content-type-options": "nosniff",
        });
        if (opened.bytes === 0) { await opened.handle.close(); res.end(); }
        else await pipeline(opened.handle.createReadStream(), res);
      } else if ((ctx.method === "POST" && path === "/commands") || (ctx.method === "GET" && receiptRoute)) {
        const device = req.headers["x-owo-mobile-device"];
        if (!validId(device)) throw failure(403, "没有可用的设备授权");
        if (receiptRoute) {
          const result = lookup(device, receiptRoute[1]!, group);
          if (!result) throw failure(404, "电脑还没有这条回执");
          json(res, 200, result.receipt);
        } else {
          const parsed = command.safeParse(await readBody(req, 72_000));
          if (!parsed.success) throw failure(400, "命令格式无效");
          if (parsed.data.workspace_id !== group.id) throw failure(403, "设备未获得此工作区权限");
          await apply(ctx, group, device, parsed.data);
        }
      } else {
        json(res, 404, { error: "接口不存在" });
      }
    } catch (error) {
      if (res.headersSent || res.destroyed) res.destroy();
      else {
        const cause = (error as { status?: number }).status;
        const status = cause && cause >= 400 && cause < 500 ? cause : 503;
        json(res, status, { error: status === 503 ? "OwOBot 暂时无法完成请求" : (error as Error).message });
      }
    }
    return true;
  }
  return { discovery, handle, changed, startRun, endRun };
}
