// Modified for OwO: a roster and conversation list share the local workbench.
import { useEffect, useMemo, useRef, useState } from "react";
import { Layers, MessageCircle, Plus, SlidersHorizontal } from "lucide-react";
import { GroupView } from "@/components/GroupView";
import { DesktopCapabilitiesProvider } from "@/components/DesktopCapabilities";
import { ThreadRefsProvider } from "@/components/ThreadRefs";
import { t } from "@/lib/i18n";
import { localizedTaskTitle } from "@/lib/task-title";

import { StoreProvider, openRoomThread, useStore, type Bot } from "@/state/store";
import { isOwobotCustomBot } from "../../shared/owobot-profiles";
import { BotMark } from "./BotMark";
import { DirectChatHeader, GroupChatDetails, GroupChatHeader, GroupMark } from "./GroupChatDetails";
import { BotProfileDialog } from "./BotProfileDialog";
import { readOwobotModels } from "./surface";
import { api } from "@/state/api";
import { TeamStudio, type Team, type TeamData } from "./TeamStudio";
import { DeliveryPanel } from "./DeliveryPanel";
import "./workbench.css";

function profileSummary(bot: Bot, project: boolean) {
  if (isOwobotCustomBot(bot)) return bot.description?.trim() || bot.soul?.trim();
  if (!project) return undefined;
  if (bot.name === "组长") return t("owo.role.lead");
  if (bot.name === "执行员") return t("owo.role.worker");
  if (bot.name === "评审员") return t("owo.role.reviewer");
  return bot.title?.trim() || bot.description?.trim();
}

function OwobotRoom({ groupId, requestedThread, project }: {
  groupId: string; requestedThread: string | null; project: boolean;
}) {
  const { state, dispatch } = useStore();
  const [profile, setProfile] = useState<"new" | Bot | null>(null);
  const [teams, setTeams] = useState<TeamData|null>(null);
  const [groupSettings, setGroupSettings] = useState<{team: Team; main?: boolean} | null>(null);
  const [teamError, setTeamError] = useState("");
  const teamRoute = `/api/groups/${encodeURIComponent(groupId)}`;
  type Channel = {thread:string;id:string;kind:"dm"|"group"|"main"};
  type Directory = TeamData & {channels:Channel[]};
  const [directory,setDirectory] = useState<Directory|null>(null);
  const [opening,setOpening] = useState(false);
  const openingLock = useRef(false);
  useEffect(()=>{
    if(!state.connected)return;
    let live=true;
    api<Directory>(teamRoute+"/teams").then(d=>{if(live)setDirectory(d);}).catch(()=>{if(live)setTeamError("无法读取群聊列表");});
    return ()=>{live=false;};
  },[state.connected,teamRoute]);
  async function enter(kind:Channel["kind"],id:string) {
    if(openingLock.current)return;
    openingLock.current=true;setOpening(true);setTeamError("");
    try {
      const {thread}=await api<{thread:string}>(teamRoute+"/teams",{method:"POST",body:JSON.stringify({open:kind,id})});
      setDirectory(d=>d && {...d,channels:[...d.channels.filter(c=>c.thread!==thread),{thread,kind,id}]});
      dispatch({type:"switchGroupTask",groupId,threadId:thread});
      setTeams(null);
    } catch {setTeamError("无法打开会话，请重新点击打开");}
    finally {openingLock.current=false;setOpening(false);}
  }
  async function saveTeam(team: Team) {
    const { team: saved } = await api<{team: Team}>(teamRoute + "/teams", {
      method: "POST",
      body: JSON.stringify(team),
    });
    function update<T extends TeamData>(data: T | null): T | null {
      if (!data) return data;
      const teams = data.teams.some(t => t.id === saved.id)
        ? data.teams.map(t => t.id === saved.id ? saved : t) : [...data.teams, saved];
      return { ...data, teams };
    }
    setTeams(update);
    setDirectory(update);
    return saved;
  }

  async function openTeams() {
    setTeamError("");
    try { setTeams(await api<TeamData>(teamRoute + "/teams")); }
    catch { setTeamError("无法加载分组，请检查协作服务版本和连接。"); }
  }
  const [models] = useState(readOwobotModels);
  const group = state.groups.find((candidate) => candidate.id === groupId);
  const snippets = useMemo(() => {
    const latest = new Map<string, string>();
    for (const message of group?.messages ?? []) {
      if (message.from?.botId && message.role === "bot" && message.kind === "text" && message.text?.trim()) {
        latest.set(message.from.botId, message.text.trim().slice(0, 120));
      }
    }
    return latest;
  }, [group?.messages]);
  const requestedSwitch = useRef(false);
  const reachedRequestedTask = useRef(false);
  if (requestedThread && group?.threadId === requestedThread) reachedRequestedTask.current = true;
  const openingRequestedTask = requestedThread && !reachedRequestedTask.current;
  const hasRequestedThread = group?.tasks?.some((task) => task.threadId === requestedThread);
  useEffect(() => {
    if (!requestedThread || !openingRequestedTask || !hasRequestedThread || requestedSwitch.current) return;
    requestedSwitch.current = true;
    dispatch({ type: "switchGroupTask", groupId, threadId: requestedThread });
  }, [dispatch, groupId, hasRequestedThread, openingRequestedTask, requestedThread]);
  const initialRoom = useRef("");
  useEffect(()=>{
    if(project || requestedThread || !directory || !group || initialRoom.current===groupId)return;
    initialRoom.current=groupId;
    if(!group.messages.length && !directory.channels.some(c=>c.thread===group.threadId) &&
       !directory.threads[group.threadId]) void enter("main",groupId);
  },[directory,group,groupId,project,requestedThread]);
  if (!group || openingRequestedTask) {
    return <p className="owobot-connection" role="status">
      {!state.connected ? "正在连接 OwOBot…"
        : openingRequestedTask && group && !hasRequestedThread ? "无法找到这条会话。"
          : "正在读取会话…"}
    </p>;
  }

  const tasks = (group.tasks ?? [])
    .filter((task) => !task.archivedAt)
    .sort((a, b) => (b.lastThreadOrderAt ?? b.createdAt) - (a.lastThreadOrderAt ?? a.createdAt));
  const botsById = new Map(state.bots.map((bot) => [bot.id, bot]));
  const members = group.memberIds.flatMap((id) => botsById.get(id) ?? []);
  const threadId = group.threadId;
  const channel=directory?.channels.find(c=>c.thread===threadId);
  const activeTeam=channel?.kind==="group" ? directory?.teams.find(t=>t.id===channel.id) : undefined;
  const visibleIds=channel?.kind==="dm"?[channel.id]:activeTeam?.members??group.memberIds;
  const leadId=channel?.kind==="dm"?channel.id:activeTeam?.lead;
  const title=channel?.kind==="main"?"主群":channel?.kind==="dm"?botsById.get(channel.id)?.name:activeTeam?.name;
  const visibleMembers = visibleIds.flatMap(id => botsById.get(id) ?? []);
  const defaultLead = group.defaultResponder.kind === "member" ? group.defaultResponder.botId : group.memberIds[0];
  const directBot = channel?.kind === "dm" ? visibleMembers[0] : undefined;
  const isMain = channel?.kind === "main";
  const workingName = group.working && group.busyBotId ? botsById.get(group.busyBotId)?.name : undefined;
  const canManage = state.connected && Boolean(directory) && !opening;
  const mainTeam = {id: groupId, name: "主群", members: group.memberIds, lead: defaultLead ?? "", reviewer: null, memory: "", revision: 1};

  function newGroup() {
    const lead = defaultLead ?? "";
    setGroupSettings({team: {id: crypto.randomUUID(), name: "", members: lead ? [lead] : [], lead, reviewer: null, memory: "", revision: 0}});
  }

  function channelRow(team: Team, main = false) {
    const kind = main ? "main" : "group";
    const active = channel?.kind === kind && channel.id === team.id;
    const members = team.members.flatMap(id => botsById.get(id) ?? []);
    return <li key={team.id}>
      <button type="button" className="owobot-conversation owo-group-nav-row" disabled={!canManage}
        aria-current={active ? "page" : undefined} onClick={() => void enter(kind, team.id)}>
        <GroupMark members={members} main={main} />
        <span>{main ? "主群 · 全体成员" : team.name}</span>
      </button>
    </li>;
  }

  const modelName = (id?: string | null) => {
    const modelId = id || models.home;
    return models.entries.find(entry => entry.id === modelId)?.label || modelId || "默认模型";
  };
  const conversationHeader = directBot
    ? <DirectChatHeader bot={directBot} model={modelName(directBot.owobotModel)} working={group.working === true} />
    : (isMain || activeTeam) && title
      ? <GroupChatHeader name={title} members={visibleMembers} leadId={leadId ?? defaultLead}
          main={isMain} working={workingName} onMembers={() => setGroupSettings({team: activeTeam ?? mainTeam, main: isMain})} />
      : undefined;
  if (teams) return <TeamStudio enterGroup={id=>void enter("group",id)} data={teams} bots={members.map(bot=>({id:bot.id,name:bot.name,model:modelName(bot.owobotModel)}))}
    tasks={tasks.map(t=>({id:t.threadId,title:localizedTaskTitle(t.title)}))}
    onClose={()=>setTeams(null)} open={id=>{openRoomThread(dispatch,{groupId,threadId:id},state.groups);setTeams(null);}}
    save={saveTeam} start={async (team,goal,id)=>{
      const post=(url:string,body:unknown)=>api(teamRoute+url,{method:"POST",body:JSON.stringify(body)});
      const {task}=await post("/tasks",{title:goal.slice(0,80),requestId:id});
      if(task?.threadId!==id) throw new Error("创建任务失败，请重试");
      await post("/teams/"+team.id+"/threads",{thread:id});
      await post("/messages",{text:goal,mentions:[team.lead],threadId:id,sendId:id});
      dispatch({type:"switchGroupTask",groupId,threadId:id});setTeams(null);
    }}/>;
  return <div className="owobot-workbench">
    <aside className="owobot-task-list" aria-label={project ? "项目会话和 Bot" : "会话和 Bot"}>
      {teamError && <p role="alert">{teamError}</p>}
      <nav className="owobot-conversations owo-group-nav" aria-labelledby="owobot-groups-title">
        <div className="owobot-sidebar-heading">
          <h2 id="owobot-groups-title">群聊</h2>
          <button type="button" className="owobot-icon-button" aria-label="新建群聊" title="新建群聊"
            disabled={!canManage} onClick={newGroup}><Plus size={16} strokeWidth={1.7} /></button>
        </div>
        <ul>
          {channelRow(mainTeam, true)}
          {directory?.teams.map(team => channelRow(team))}
        </ul>
      </nav>
      <section className="owobot-roster" aria-labelledby="owobot-roster-title">
        <div className="owobot-sidebar-heading">
          <h2 id="owobot-roster-title">{project ? "项目 Bot 私聊" : "Bot 私聊"}</h2>
          <button className="owobot-add-bot" type="button" aria-label="新建 Bot" title="新建 Bot"
            disabled={!state.connected} onClick={() => setProfile("new")}><Plus size={17} aria-hidden="true" /></button>
        </div>
        <ul className="owobot-roster-list">
          {members.map((bot) => {
            const preview = snippets.get(bot.id) || profileSummary(bot, project);
            return <li key={bot.id} className="owobot-roster-row">
            <button className="owobot-mention-bot" type="button" disabled={opening||!state.connected} aria-current={channel?.kind==="dm"&&channel.id===bot.id?"page":undefined} aria-label={`私聊 ${bot.name}`}
              title={`与 ${bot.name} 私聊`} onClick={() => void enter("dm",bot.id)}>
              <BotMark color={bot.color} name={bot.name} size={38} />
              <span className="owobot-roster-copy"><span className="owobot-roster-name">{bot.name}</span>
                {preview && <small>{preview}</small>}
              </span>
              {group.working && group.busyBotId === bot.id
                ? <span className="owobot-bot-working" title="回复中" aria-label="回复中" />
                : null}
            </button>
            <button type="button" className="owobot-icon-button owobot-style-button" disabled={!state.connected}
              aria-label={`配置 ${bot.name}`} title={`配置 ${bot.name} 的模型与外观`}
              onClick={() => setProfile(bot)}><SlidersHorizontal size={15} strokeWidth={1.5} aria-hidden="true" /></button>
          </li>;
          })}
        </ul>
      </section>
      <nav className="owobot-conversations" aria-labelledby="owobot-conversations-title">
        <div className="owobot-sidebar-heading"><h2 id="owobot-conversations-title">会话记录</h2><button type="button" className="owobot-icon-button" title="新建会话" aria-label="新建会话" onClick={()=>dispatch({type:"newGroupTask",groupId})}><Plus size={15}/></button></div>
        <ul>
          {tasks.filter(task=>directory && !directory.channels.some(c=>c.thread===task.threadId)).map((task) => <li key={task.threadId}>
            <button type="button" className="owobot-conversation" aria-current={task.threadId === group.threadId ? "page" : undefined}
              onClick={() => openRoomThread(dispatch, { groupId, threadId: task.threadId }, state.groups)}>
              <MessageCircle size={15} aria-hidden="true" />
              <span>{task.title === "New task" ? "新会话" : localizedTaskTitle(task.title)}</span>
              {task.working && <small>执行中</small>}
            </button>
          </li>)}
        </ul>
      </nav>
      {project && <button type="button" className="ts-entry" disabled={!state.connected} onClick={() => void openTeams()}><Layers />分组任务</button>}
    </aside>
    <div className="owobot-transcript">
      {!state.connected && <p className="owobot-connection" role="status">正在恢复连接…</p>}
      <GroupView key={threadId} conversationTitle={title} conversationHeader={conversationHeader} direct={channel?.kind==="dm"}
        group={channel?{...group,name:title??group.name,memberIds:visibleIds,
          defaultResponder:leadId?{kind:"member",botId:leadId}:group.defaultResponder}:group} />
    </div>
    {project && <DeliveryPanel names={new Map(members.map(bot=>[bot.id,bot.name]))} key={group.threadId} thread={group.threadId} working={group.working === true} message={group.messages.at(-1)?.id} />}
    {groupSettings && <GroupChatDetails key={groupSettings.team.id} initial={groupSettings.team} main={groupSettings.main} bots={members}
      onClose={() => setGroupSettings(null)} save={async team => {
        const saved = await saveTeam(team);
        setGroupSettings(null);
        if (!team.revision) await enter("group", saved.id);
      }}
      reload={async () => {
        const latest = await api<Directory>(teamRoute + "/teams");
        setDirectory(latest);
        return latest.teams.find(team => team.id === groupSettings.team.id);
      }} />}
    {profile && <BotProfileDialog key={profile === "new" ? "new" : profile.id} groupId={groupId}
      bot={profile === "new" ? undefined : profile} models={models} onClose={() => setProfile(null)} />}
  </div>;
}

export function OwOBotWorkbench() {
  const params = new URLSearchParams(location.search);
  const groupId = params.get("group");
  if (!groupId) return <p className="owobot-connection">请从 OwO 桌面工作台打开 OwOBot。</p>;
  return <DesktopCapabilitiesProvider>
    <StoreProvider>
      <ThreadRefsProvider>
        <OwobotRoom groupId={groupId} requestedThread={params.get("thread")} project={params.get("mode") !== "chat"} />
      </ThreadRefsProvider>
    </StoreProvider>
  </DesktopCapabilitiesProvider>;
}
