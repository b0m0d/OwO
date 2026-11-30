import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowUpRight, BookOpen, Check, ChevronRight, Folder, Layers, Pencil, Plus, Users } from "lucide-react";
import "./team-studio.css";

export type Team = { id:string; name:string; members:string[]; lead:string; reviewer:string|null; memory:string; revision:number };
export type StudioBot = {id:string; name:string; model:string};
type Task = {id:string; title:string};
export type TeamData = {teams:Team[]; threads:Record<string,string>};
type Props = {
  bots:StudioBot[]; tasks:Task[]; data:TeamData; onClose:()=>void;
  save:(team:Team)=>Promise<Team>; start:(team:Team, goal:string, id:string)=>Promise<void>;
  enterGroup?:(id:string)=>void;
  open:(id:string)=>void; sample?:(team:Team)=>ReactNode; preview?:boolean;
};

export function TeamStudio({bots,tasks,data,onClose,save,start,open,sample,preview,enterGroup}:Props) {
  const [selected,select] = useState(data.teams[0]?.id ?? "");
  const [draft,edit] = useState<Team|null>(null);
  const [goal,setGoal] = useState("");
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const lock = useRef(false);
  const retry = useRef<{team:string; goal:string; id:string}|null>(null);
  const team = data.teams.find(t=>t.id === selected) ?? data.teams[0];
  const members = bots.filter(b=>team?.members.includes(b.id));
  const groupedTasks = tasks.filter(t=>data.threads[t.id] === team?.id && team);
  function newTeam() {
    setError("");
    const lead = bots.find(b=>b.name==="组长")?.id ?? bots[0]?.id ?? "";
    edit({id:crypto.randomUUID(),name:"",revision:0,memory:"",members:lead?[lead]:[],lead,reviewer:null});
  }
  async function run(action:()=>Promise<void>) {
    if(lock.current) return;
    lock.current=true; setBusy(true); setError("");
    try { await action(); } catch(e) { setError(e instanceof Error ? e.message : "操作失败，请重试"); }
    finally { lock.current=false; setBusy(false); }
  }
  function toggle(id:string) {
    if(!draft) return;
    const ids=draft.members.includes(id)?draft.members.filter(x=>x!==id):[...draft.members,id];
    const lead=ids.includes(draft.lead)?draft.lead:ids[0]??"";
    edit({...draft,members:ids,lead,reviewer:draft.reviewer && ids.includes(draft.reviewer) && draft.reviewer!==lead ? draft.reviewer:null});
  }
  useEffect(()=>{ setGoal(""); retry.current=null; },[selected]);
  return <section className="team-studio" aria-label="Bot 分组工作台">
    <aside className="ts-nav"><button className="ts-back" onClick={onClose}><ArrowLeft/> {preview?"预览首页":"返回会话"}</button>
      <div className="ts-brand"><Layers/><b>Bot 分组</b></div>
      <button className="ts-new" onClick={newTeam} disabled={busy}><Plus/>新建分组</button>
      <small>项目分组</small>{data.teams.map(t=><button key={t.id} className="ts-link" aria-current={team?.id===t.id?"page":undefined} disabled={busy}
        onClick={()=>{select(t.id); edit(null); setError("");}}><Folder/>{t.name}</button>)}
    </aside>
    <main className="ts-main"><div className="ts-crumb">项目协作 <ChevronRight/> {preview?"交互预览":"Bot 分组"}</div>
      {draft ? <form className="ts-editor" onSubmit={e=>{e.preventDefault();void run(async()=>{
        const saved=await save({...draft,name:draft.name.trim()});select(saved.id);edit(null);
      });}}><h1>{draft.revision?"编辑分组":"新建分组"}</h1>
        <label>组名<input autoFocus required maxLength={40} value={draft.name} onChange={e=>edit({...draft,name:e.target.value})} placeholder="例如 美术组"/></label>
        <fieldset><legend>从项目 Bot 中选择成员</legend>{bots.map(b=><label key={b.id} className="ts-choice"><input type="checkbox" checked={draft.members.includes(b.id)} onChange={()=>toggle(b.id)}/>{b.name}<span>{b.model}</span></label>)}</fieldset>
        <div className="ts-pair"><label>组长<select value={draft.lead} onChange={e=>edit({...draft,lead:e.target.value,reviewer:draft.reviewer===e.target.value?null:draft.reviewer})}>{bots.filter(b=>draft.members.includes(b.id)).map(b=><option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
        <label>审查员<select value={draft.reviewer??""} onChange={e=>edit({...draft,reviewer:e.target.value||null})}><option value="">按任务决定</option>{bots.filter(b=>draft.members.includes(b.id)&&b.id!==draft.lead).map(b=><option key={b.id} value={b.id}>{b.name}</option>)}</select></label></div>
        <label>组记忆<textarea rows={4} maxLength={4000} placeholder="写下本组需要跨任务沿用的约定" value={draft.memory} onChange={e=>edit({...draft,memory:e.target.value})}/></label>
        <div className="ts-actions"><button type="button" disabled={busy} onClick={()=>{edit(null);setError("");}}>取消</button><button className="ts-primary" disabled={busy||!draft.name.trim()||!draft.lead}><Check/>保存分组</button></div>
      </form> : team ? <>
        <header className="ts-head"><div><h1>{team.name}</h1><p>{members.length} 位成员 · 组长 {bots.find(b=>b.id===team.lead)?.name??"待配置"}</p></div>
        <button onClick={()=>edit({...team})} disabled={busy}><Pencil/>编辑分组</button></header>
        {sample?.(team)}
        {enterGroup && <button className="ts-primary" onClick={()=>enterGroup(team.id)}>进入群聊<ArrowUpRight/></button>}
        <section className="ts-card"><h2>新任务</h2><form onSubmit={e=>{e.preventDefault();void run(async()=>{
          const text=goal.trim();if(!text)return;
          if(retry.current?.team!==team.id||retry.current?.goal!==text) retry.current={team:team.id,goal:text,id:crypto.randomUUID()};
          await start(team,text,retry.current.id);retry.current=null;setGoal("");
        });}}><textarea required rows={2} maxLength={2000} value={goal} onChange={e=>setGoal(e.target.value)} placeholder="写下目标和验收条件…"/>
        <div className="ts-actions"><button className="ts-primary" disabled={busy||!goal.trim()}>交给组长<ArrowUpRight/></button></div></form></section>
        <section className="ts-history"><h2>组内任务</h2>{groupedTasks.length?groupedTasks.map(t=><button key={t.id} onClick={()=>open(t.id)}><span>{t.title}</span><ChevronRight/></button>):<p>还没有组内任务</p>}</section>
      </> : <div className="ts-empty"><Users/><h1>组建你的第一支团队</h1><p>选择项目里的 Bot，为这个组设置负责人和长期约定。</p><button className="ts-primary" onClick={newTeam}><Plus/>新建分组</button></div>}
      {error&&<p role="alert" className="ts-error">{error}</p>}
    </main>
    {team && !draft && <aside className="ts-details"><h2><Users/>组员</h2>{members.map(b=><div className="ts-person" key={b.id}><i>{b.name.slice(0,1)}</i><div><strong>{b.name}</strong><small>{b.model}</small></div><em>{b.id===team.lead?"组长":b.id===team.reviewer?"审查":"执行"}</em></div>)}
      <h2><BookOpen/>组记忆</h2><p className="ts-memory">{team.memory||"暂无组内约定"}</p></aside>}
  </section>;
}
