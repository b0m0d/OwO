// OwO extension: managed Bot profile model choices are scoped to their project.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { Store } from "../store.ts";
import { createOwobotRosterRoutes } from "./owobot-roster.ts";
import type { RouteContext } from "./table.ts";

it("saves a Bot model, reopens the project, and clears the override for just that Bot", async () => {
  const defaults = () => ({ instanceId: "owo-agent", model: "agent-default" });
  const store = new Store(defaults);
  const lead = store.createBot({ name: "组长" });
  const other = store.createBot({ name: "其他项目 Bot" });
  const project = store.createGroup("本机项目", [lead.id]);
  const cwd = join(DATA_DIR, "project");
  mkdirSync(cwd, { recursive: true });
  store.patchGroup(project.id, { cwd });
  const route = createOwobotRosterRoutes(store,
    bot => ({ ...bot, avatarUrl: bot.avatarUrl ?? null, tasks: undefined }), 10);
  const roster = `/api/groups/${project.id}/bots`;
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

  const id = randomUUID();
  const input = { requestId: id, name: "资料助手", style: "sky", model: "model-a",owobotSkill:"步骤一",owobotKnowledge:"项目资料" };
  expect(await post(roster, input, false)).toMatchObject({ status: 403 });
  expect(await post(roster, input)).toMatchObject({
    status: 200, body: { bot: { id, owobotModel: "model-a" } },
  });
  expect(await post(roster, { ...input, model: "model-b" })).toMatchObject({
    status: 200, body: { bot: { id, owobotModel: "model-a" } },
  });
  expect(await post(`${roster}/${other.id}`, { style: "sky", model: "model-b" })).toMatchObject({ status: 404 });
  expect(await post(`${roster}/${lead.id}`, { style: "grove", model: "model-b" })).toMatchObject({
    status: 200, body: { bot: { owobotModel: "model-b" } },
  });
  expect(new Store(defaults).bot(id)?.owobotModel).toBe("model-a");
  expect(await post(`${roster}/${id}`, { style: "grove", model: null })).toMatchObject({
    status: 200, body: { bot: { owobotModel: null } },
  });
  const reopened = new Store(defaults);
  expect(reopened.bot(id)?.owobotSkill).toBe("步骤一");
  expect(reopened.bot(id)?.owobotKnowledge).toBe("项目资料");
  expect(reopened.bot(lead.id)?.owobotKnowledge).toBeUndefined();
  expect(reopened.bot(id)?.owobotModel).toBeNull();
  expect(reopened.bot(lead.id)?.owobotModel).toBe("model-b");
  expect(reopened.bot(other.id)?.owobotModel).toBeUndefined();
});
