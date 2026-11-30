// OwO extension: managed Bot profile model choices are scoped to their project.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { Store } from "../store.ts";
import { owobotTeamRoutes, teamForThread } from "./owobot-teams.ts";
import type { RouteContext } from "./table.ts";

it("keeps role and memory snapshots with their task after editing and reopening the team", async () => {
  const defaults = () => ({ instanceId: "owo-agent", model: "agent-default" });
  const store = new Store(defaults);
  const lead = store.createBot({ name: "组长" });
  const other = store.createBot({ name: "其他项目 Bot" });
  const worker = store.createBot({name:"画师"});
  const project = store.createGroup("本机项目", [lead.id,worker.id]);
  const cwd = join(DATA_DIR, "project");
  mkdirSync(cwd, { recursive: true });
  store.patchGroup(project.id, { cwd });
  const route = owobotTeamRoutes(store);
  const roster = `/api/groups/${project.id}/teams`;
  async function post(path: string, input: Record<string, unknown>, admin = true) {
    let response: { status: number; body: unknown } | undefined;
    const scopes: Array<"admin" | "client"> = [admin ? "admin" : "client"];
    await route({
      req: {} as RouteContext["req"],
      res: {} as RouteContext["res"],
      url: new URL(path, "http://fixture.invalid"),
      path,
      method: "POST",
      auth: {
        kind: "session", via: "bearer", scopes,
        session: { id: "desktop", label: "Desktop fixture", tokenHash: "", scopes,
          createdAt: 0, lastSeenAt: 0, expiresAt: Number.MAX_SAFE_INTEGER },
      },
      readBody: (async () => input) as RouteContext["readBody"],
      json: (_res, status, body) => { response = { status, body }; },
    });
    return response;
  }


  const input = {id:randomUUID(), name:"美术", members:[lead.id,worker.id], lead:worker.id, reviewer:lead.id, memory:"透明背景", revision:0};
  expect(await post(roster,input,false)).toMatchObject({status:403});
  expect(await post(roster,{...input,members:[lead.id,other.id]})).toMatchObject({status:400});
  expect(await post(roster,input)).toMatchObject({status:200});
  const thread = randomUUID();
  store.createGroupTask(project.id,"森林斥候",true,thread);
  const bind = roster+"/"+input.id+"/threads";
  expect(await post(bind,{thread})).toMatchObject({status:200});
  expect(await post(roster,{...input,memory:"新约定",revision:1})).toMatchObject({status:200});
  expect(await post(roster,input)).toMatchObject({status:409});
  expect(await post(bind,{thread})).toMatchObject({status:200});
  async function openChannel(kind:string,id:string) {
    const response = await post(roster,{open:kind,id});
    expect(response?.status).toBe(200);
    return (response!.body as {thread:string}).thread;
  }
  const legacy = store.createGroupTask(project.id,"旧会话",false)!.threadId;
  expect(teamForThread(project, legacy,true)?.members).toEqual(project.memberIds);
  expect(teamForThread(project, legacy)).toBeUndefined();
  const dm=await openChannel("dm",worker.id);
  expect(await openChannel("dm",worker.id)).toBe(dm);
  expect(await post(roster,{open:"dm",id:other.id})).toMatchObject({status:404});
  const main=await openChannel("main",project.id);
  const subgroup=await openChannel("group",input.id);
  store.patchGroup(project.id,{memberIds:[lead.id,worker.id,other.id]});
  expect(teamForThread(project,main)?.members).toContain(other.id);
  expect(teamForThread(project,dm)?.members).toEqual([worker.id]);
  expect(new Set([main,dm,subgroup]).size).toBe(3);
  expect(await post(roster,{...input,memory:"当前群约定",revision:2})).toMatchObject({status:200});
  expect(teamForThread(project,subgroup)?.memory).toBe("当前群约定");
  store.appendMessage(subgroup, {role:"user",kind:"text",text:"保留这条群聊消息"});
  const updated = {...input,revision:3,members:[lead.id,other.id],lead:lead.id,reviewer:other.id,memory:"当前群约定"};
  expect(await post(roster,{...updated,lead:worker.id})).toMatchObject({status:400});
  expect(await post(roster,updated)).toMatchObject({status:200});
  expect(await post(roster,updated)).toMatchObject({status:409,body:{code:"owobot_team_revision"}});
  expect(await openChannel("group",input.id)).toBe(subgroup);
  expect(teamForThread(project,subgroup)).toMatchObject({members:updated.members,lead:lead.id,reviewer:other.id});
  expect(teamForThread(project,dm)?.members).toEqual([worker.id]);
  expect(teamForThread(project,main)?.members).toEqual([lead.id,worker.id,other.id]);
  const restored = new Store(defaults);
  const reopened = restored.group(project.id)!;
  expect(teamForThread(reopened,subgroup)?.members).toEqual(updated.members);
  expect(restored.messagesFor(subgroup)).toEqual(expect.arrayContaining([expect.objectContaining({text:"保留这条群聊消息"})]));
  expect(reopened.owobotTeams?.[0]?.memory).toBe("当前群约定");
  expect(reopened.owobotTeamThreads?.[thread]).toMatchObject({memory:"透明背景",lead:worker.id,reviewer:lead.id});
  expect(reopened.defaultResponder).toEqual(project.defaultResponder);
});
