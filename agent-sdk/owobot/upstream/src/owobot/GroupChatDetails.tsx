import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, ChevronDown, Plus, UserMinus, UsersRound, X } from "lucide-react";
import { ApiError } from "@/state/api";
import type { Bot } from "@/state/store";
import { BotMark } from "./BotMark";
import type { Team } from "./TeamStudio";
import "./group-chat.css";

type Member = Pick<Bot, "id" | "name" | "color">;

export function GroupMark({ members, main = false }: { members: Member[]; main?: boolean }) {
  const icons = members.slice(0, 4);
  return <span className="owo-group-mark" data-members={main ? 0 : icons.length} aria-hidden="true">
    {main || !icons.length ? <UsersRound size="52%" strokeWidth={1.7} /> : <>
      {icons.map(bot => <BotMark key={bot.id} color={bot.color} name={bot.name} size={16} />)}
      {icons.length === 1 && <UsersRound className="owo-group-mark-corner" size={13} strokeWidth={1.8} />}
    </>}
  </span>;
}

export function GroupChatHeader({ name, members, leadId, working, main, onMembers }: {
  name: string; members: Member[]; leadId?: string; working?: string; main: boolean; onMembers: () => void;
}) {
  const leader = members.find(bot => bot.id === leadId);
  return <header className="owo-group-header">
    <button className="owo-group-heading" type="button" onClick={onMembers} aria-label={`${name}群成员`} aria-haspopup="dialog">
      <GroupMark members={members} main={main} />
      <span className="owo-group-heading-copy">
        <strong>{name}</strong>
        <small>{main ? "全体 Bot" : `${members.length} 位 Bot`}{leader && ` · 组长 ${leader.name}`}</small>
      </span>
      <ChevronDown size={14} strokeWidth={1.7} aria-hidden="true" />
    </button>
    <button className="owo-group-member-link" type="button" onClick={onMembers} aria-label="群成员" aria-haspopup="dialog">
      <UsersRound size={16} strokeWidth={1.7} aria-hidden="true" /><span>群成员</span>
    </button>
    {working && <span className="owo-group-working" role="status">{working} 正在回复</span>}
  </header>;
}

export function DirectChatHeader({ bot, model, working }: { bot: Member; model: string; working: boolean }) {
  return <header className="owo-group-header owo-direct-header">
    <BotMark color={bot.color} name={bot.name} size={36} />
    <span className="owo-group-heading-copy"><strong>{bot.name}</strong><small>私聊 · {model}</small></span>
    {working && <span className="owo-group-working" role="status">正在回复</span>}
  </header>;
}

type Props = {
  initial: Team; bots: Member[]; main?: boolean; onClose: () => void;
  save: (draft: Team) => Promise<void>; reload: () => Promise<Team | undefined>;
};

export function GroupChatDetails({ initial, bots, main = false, onClose, save, reload }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const busy = useRef(false);
  const [draft, setDraft] = useState(initial);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const roster = main ? bots : draft.members.flatMap(id => bots.find(bot => bot.id === id) ?? []);
  const candidates = bots.filter(bot => !draft.members.includes(bot.id));
  const filteredCandidates = candidates.filter(bot => bot.name.toLowerCase().includes(query.trim().toLowerCase()));
  const creating = !draft.revision;
  const title = main ? "主群成员" : creating ? "新建群聊" : "群聊设置";

  useEffect(() => {
    const panel = dialog.current;
    const previous = document.activeElement;
    panel?.showModal();
    return () => {
      panel?.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  function remove(id: string) {
    setDraft(current => {
      const ids = current.members.filter(member => member !== id);
      if (!ids.length) return current;
      const lead = current.lead === id ? ids[0]! : current.lead;
      const reviewer = current.reviewer === id || current.reviewer === lead ? null : current.reviewer;
      return { ...current, members: ids, lead, reviewer };
    });
  }

  async function run(operation: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    setError("");
    try {
      await operation();
    } catch (failure) {
      setConflict(failure instanceof ApiError && failure.body?.code === "owobot_team_revision");
      setError(failure instanceof Error ? failure.message : "暂时无法保存，请重试。");
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!main && draft.name.trim() && draft.lead) {
      void run(() => save({ ...draft, name: draft.name.trim() }));
    }
  }

  return <dialog ref={dialog} className="owo-group-details" aria-labelledby="owo-group-details-title"
    onCancel={event => { event.preventDefault(); if (!busy.current) onClose(); }}>
    <form onSubmit={submit}>
      <header>
        <GroupMark members={roster} main={main} />
        <div><h2 id="owo-group-details-title">{title}</h2>{draft.name && <p>{draft.name}</p>}</div>
        <button type="button" className="owobot-icon-button" aria-label="关闭" disabled={saving} onClick={onClose}><X size={17} /></button>
      </header>
      <div className="owo-group-details-body">
        {!main && <label className="owo-group-field">群名
          <input autoFocus={creating} required maxLength={40} placeholder="例如 美术组" disabled={saving}
            value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} />
        </label>}
        <section aria-labelledby="owo-group-roster-title">
          <div className="owo-group-section-heading">
            <h3 id="owo-group-roster-title">群成员</h3>
            {!main && <button type="button" className="owobot-secondary-button" disabled={saving} aria-expanded={adding}
              onClick={() => { setAdding(!adding); setQuery(""); }}><Plus size={15} />添加成员</button>}
          </div>
          {main && <p className="owo-group-note">新建的 Bot 会自动加入主群。</p>}
          <ul className="owo-group-roster">
            {roster.map(bot => <li key={bot.id}>
              <BotMark color={bot.color} name={bot.name} size={29} />
              <span className="owo-group-person-name">{bot.name}</span>
              <small>{bot.id === draft.lead ? "组长" : bot.id === draft.reviewer ? "审查员" : "组员"}</small>
              {!main && <button type="button" className="owo-group-remove" disabled={saving || roster.length < 2}
                aria-label={`移除 ${bot.name}`} title={roster.length < 2 ? "群内至少保留一位成员" : `移除 ${bot.name}`}
                onClick={() => remove(bot.id)}><UserMinus size={15} strokeWidth={1.7} />移除</button>}
            </li>)}
          </ul>
          {adding && <div className="owo-group-picker">
            {candidates.length > 5 && <input value={query} placeholder="搜索 Bot" aria-label="搜索可添加的 Bot"
              onChange={event => setQuery(event.target.value)} />}
            {filteredCandidates.length ? <ul className="owo-group-roster">
              {filteredCandidates.map(bot => <li key={bot.id}>
                <BotMark color={bot.color} name={bot.name} size={27} />
                <span className="owo-group-person-name">{bot.name}</span>
                <button type="button" className="owobot-secondary-button" aria-label={`添加 ${bot.name}`}
                  disabled={saving} onClick={() => setDraft(current => ({ ...current, members: [...current.members, bot.id],
                    lead: current.lead || bot.id }))}><Plus size={15} />添加</button>
              </li>)}
            </ul> : <p className="owo-group-note">{candidates.length ? "找不到匹配的 Bot。" : "所有 Bot 都已在这个群里。"}</p>}
          </div>}
        </section>
        {!main && <>
          <div className="owo-group-roles">
            <label className="owo-group-field">组长<select value={draft.lead} disabled={saving}
              onChange={event => setDraft({ ...draft, lead: event.target.value, reviewer: draft.reviewer === event.target.value ? null : draft.reviewer })}>
              {roster.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select></label>
            <label className="owo-group-field">审查员<select value={draft.reviewer ?? ""} disabled={saving}
              onChange={event => setDraft({ ...draft, reviewer: event.target.value || null })}>
              <option value="">按任务决定</option>
              {roster.filter(bot => bot.id !== draft.lead).map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select></label>
          </div>
          <label className="owo-group-field">组记忆
            <textarea rows={3} maxLength={4000} placeholder="这个群长期沿用的约定" disabled={saving}
              value={draft.memory} onChange={event => setDraft({ ...draft, memory: event.target.value })} />
          </label>
        </>}
        {error && <p role="alert" className="owo-group-error">{error}</p>}
      </div>
      <footer>
        {conflict && <button className="owobot-secondary-button" disabled={saving} type="button" onClick={() => void run(async () => {
          const latest = await reload();
          if (!latest) throw Error("找不到这个群聊");
          setDraft(latest);
          setConflict(false);
        })}>加载最新设置</button>}
        <button className="owobot-secondary-button" disabled={saving} type="button" onClick={onClose}>{main ? "完成" : "取消"}</button>
        {!main && <button className="owobot-primary-button" disabled={saving || !draft.name.trim() || !draft.lead || conflict}>
          <Check size={15} />{creating ? "创建群聊" : "保存修改"}
        </button>}
      </footer>
    </form>
  </dialog>;
}
