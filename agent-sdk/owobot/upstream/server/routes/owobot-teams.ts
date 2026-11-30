import { z } from "zod";
import type { GroupRecord, Store } from "../store.ts";
import { PASS, type RouteHandler } from "./table.ts";

const teamSchema = z.object({
  id: z.string().uuid(), name: z.string().trim().min(1).max(40), revision: z.number().int().nonnegative(),
  members: z.array(z.string().min(1)).min(1).max(64), lead: z.string(), reviewer: z.string().nullable(),
  memory: z.string().max(4000),
}).strict();
export type OwobotTeam = z.infer<typeof teamSchema> & {channel?: "dm" | "group" | "main"};
export function teamForThread(room: GroupRecord, thread: string, chat = false) {
  const saved = room.owobotTeamThreads?.[thread];
  if (!saved) {
    if (!chat || room.dm || !room.tasks?.some(task=>task.threadId===thread)) return undefined;
    const lead = room.defaultResponder.kind==="member" ? room.defaultResponder.botId : room.memberIds[0];
    if (!lead) return undefined;
    return {id:room.id,channel:"main" as const,name:"主群",members:room.memberIds,lead,reviewer:null,memory:"",revision:1};
  }
  if (saved.channel === "group") {
    const current = room.owobotTeams?.find(team => team.id === saved.id);
    return current ? { ...current, channel: "group" as const } : saved;
  }
  if (saved.channel === "main") return {...saved, members:room.memberIds};
  return saved;
}

export function owobotTeamRoutes(store: Store): RouteHandler {
  return async ({ path, method, auth, req, res, readBody, json }) => {
    const match = /^\/api\/groups\/([\w-]+)\/teams(?:\/([\w-]+)\/threads)?$/.exec(path);
    if (!match) return PASS;
    if (auth.kind !== "session" || !auth.scopes.includes("admin")) return json(res, 403, {error:"需要桌面项目会话"});
    const room = store.group(match[1]!);
    if (!room || room.dm || !room.cwd) return json(res, 404, {error:"项目不存在"});
    if (method === "GET" && !match[2]) return json(res, 200, {teams: room.owobotTeams ?? [], channels: Object.entries(room.owobotTeamThreads ?? {}).filter(([,t])=>t.channel).map(([thread,t])=>({thread,id:t.id,kind:t.channel})), threads: Object.fromEntries(Object.entries(room.owobotTeamThreads ?? {}).map(([id, team]) => [id, team.id]))});
    if (method !== "POST") return PASS;
    const body = await readBody(req);
    const teams = room.owobotTeams ?? [];
    if (match[2]) {
      const binding = z.object({thread: z.string().uuid()}).strict().safeParse(body);
      const selected = teams.find(t => t.id === match[2]);
      if (!selected || !binding.success || !store.groupTaskByThread(room.id, binding.data.thread)) return json(res, 404, {error:"找不到分组或任务"});
      const thread = binding.data.thread;
      const previous = room.owobotTeamThreads?.[thread];
      if (previous && previous.id !== match[2]) return json(res, 409, {error:"任务已有所属分组"});
      if (!previous && store.messagesFor(thread).some(m => m.role === "user")) return json(res, 409, {error:"只能绑定新的任务"});
      if (!previous) store.patchGroup(room.id, {owobotTeamThreads:{...room.owobotTeamThreads,[thread]:selected}});
      return json(res, 200, {thread});
    }
    const opening = z.object({open:z.enum(["dm","group","main"]), id:z.string().min(1).max(128)}).strict().safeParse(body);
    if (opening.success) {
      const {open, id} = opening.data;
      const member = open === "dm" && room.memberIds.includes(id) ? store.bot(id) : null;
      const lead = room.defaultResponder.kind === "member" ? room.defaultResponder.botId : room.memberIds[0];
      const base = {revision:1,memory:"",reviewer:null};
      const channel:OwobotTeam | undefined = open === "group" ? teams.find(t=>t.id===id)
        : open === "dm" && member ? {...base,id,name:member.name,members:[id],lead:id}
        : open === "main" && id === room.id && lead ? {...base,id,name:"主群",members:room.memberIds,lead}
        : undefined;
      if (!channel) return json(res,404,{error:"找不到该会话"});
      const existing = Object.entries(room.owobotTeamThreads ?? {}).find(([,t])=>t.channel===open && t.id===id);
      if (existing && store.groupTaskByThread(room.id,existing[0])) return json(res,200,{thread:existing[0]});
      const task = store.createGroupTask(room.id,channel.name,false,undefined,{...channel,channel:open});
      if (!task) return json(res,409,{error:"无法打开会话"});
      return json(res,200,{thread:task.threadId});
    }
    const parsed = teamSchema.safeParse(body);
    if (!parsed.success) return json(res, 400, {error:"请检查名称、成员和组记忆"});
    const team = parsed.data;
    if (new Set(team.members).size !== team.members.length || !team.members.every(id => room.memberIds.includes(id)) ||
        !team.members.includes(team.lead) || (team.reviewer !== null && (!team.members.includes(team.reviewer) || team.reviewer === team.lead))) {
      return json(res, 400, {error:"组长和审查员须从组内成员中分别选择"});
    }
    if (teams.some(t => t.id !== team.id && t.name === team.name)) return json(res, 409, {error:"组名已存在"});
    const previous = teams.find(t => t.id === team.id);
    if ((previous?.revision ?? 0) !== team.revision) return json(res, 409, {error:"分组设置有更新，请加载最新设置后再编辑",code:"owobot_team_revision"});
    const saved = {...team, revision:team.revision+1};
    store.patchGroup(room.id, {owobotTeams:previous ? teams.map(t => t.id === saved.id ? saved : t) : [...teams,saved]});
    return json(res, 200, {team:saved});
  };
}
