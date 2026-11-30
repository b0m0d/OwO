// OwO extension: create or configure a project Bot.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, X } from "lucide-react";
import { api, ApiError } from "@/state/api";
import type { Bot } from "@/state/store";
import { OWOBOT_STYLES, OWOBOT_STYLE_IDS, owobotStyleForColor, type OwobotStyle } from "../../shared/owobot-profiles";
import { BotMark } from "./BotMark";
import type { OwobotModels } from "./surface";

export function BotProfileDialog({ groupId, bot, models, onClose }: {
  groupId: string; bot?: Bot; models: OwobotModels; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const requestId = useRef<string | null>(null);
  const [name, setName] = useState(bot?.name ?? "");
  const [instructions, setInstructions] = useState("");
  const [skill,setSkill] = useState(bot?.owobotSkill ?? "");
  const [knowledge,setKnowledge] = useState(bot?.owobotKnowledge ?? "");
  const [model, setModel] = useState(bot?.owobotModel ?? "");
  const modelUnavailable = model !== "" && !models.entries.some(entry => entry.id === model);
  const [style, setStyle] = useState<OwobotStyle>(bot ? owobotStyleForColor(bot.color, bot.name) : "sky");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const modal = dialog.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    modal?.showModal();
    return () => {
      modal?.close();
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);
    setError("");
    requestId.current ??= crypto.randomUUID();
    const route = `/api/groups/${encodeURIComponent(groupId)}/bots`;
    try {
      await api(bot ? `${route}/${encodeURIComponent(bot.id)}` : route, {
        method: "POST",
        body: JSON.stringify(bot ? { style, model: model || null, owobotSkill:skill,owobotKnowledge:knowledge }
          : { requestId: requestId.current, name: name.trim(), instructions, style, owobotSkill:skill,owobotKnowledge:knowledge,model: model || null }),
      });
      onClose();
    } catch (failure) {
      setError(failure instanceof ApiError && failure.status >= 400 && failure.status < 500 && failure.status !== 403
        ? failure.message
        : "暂时无法保存。请检查本机工作台连接后重试。");
      setSaving(false);
    }
  }

  return <dialog ref={dialog} className="owobot-profile-dialog" aria-labelledby="owobot-profile-title"
    onCancel={(event) => { event.preventDefault(); if (!saving) onClose(); }}>
    <form onSubmit={(event) => void save(event)}>
      <header className="owobot-profile-header">
        <h2 id="owobot-profile-title">{bot ? "Bot 设置" : "新建 Bot"}</h2>
        <button className="owobot-icon-button" type="button" aria-label="关闭" disabled={saving} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div className="owobot-profile-preview">
        <BotMark color={OWOBOT_STYLES[style].color} size={56} />
        <div><strong>{name.trim() || "新 Bot"}</strong><span>{OWOBOT_STYLES[style].name}</span></div>
      </div>
      {!bot && <div className="owobot-profile-fields">
        <label>
          名称
          <input value={name} onChange={(event) => setName(event.target.value)} maxLength={24}
            placeholder="例如 资料助手" autoFocus required disabled={saving} />
        </label>
        <label>
          工作职责 <span>选填</span>
          <textarea value={instructions} onChange={(event) => setInstructions(event.target.value)} maxLength={400}
            rows={3} placeholder="例如 整理项目资料，回答时注明出处" disabled={saving} />
        </label>
      </div>}
      <div className="owobot-profile-fields">
        <label>
          模型
          <select value={model} onChange={(event) => setModel(event.target.value)} disabled={saving}>
            <option value="">{models.home ? `使用默认模型 · ${models.entries.find(entry => entry.id === models.home)?.label ?? models.home}` : "使用默认模型"}</option>
            {modelUnavailable && <option value={model}>{model}（当前不可用）</option>}
            {models.entries.map(({ id, label }) => <option key={id} value={id}>
              {label}
            </option>)}
          </select>
        </label>
        {modelUnavailable && <p className="owobot-model-hint" role="status">暂时使用主页模型。可在这里切换。</p>}
      </div>
      <div className="owobot-profile-fields">{[
        {label:"专属 Skill",value:skill,set:setSkill,limit:16000,hint:"填写操作流程，或导入 SKILL.md"},
        {label:"专属知识库",value:knowledge,set:setKnowledge,limit:32000,hint:"填写或导入这位 Bot 需要参考的资料"},
      ].map(field=><label key={field.label}>{field.label}
        <textarea rows={3} value={field.value} placeholder={field.hint} maxLength={field.limit} disabled={saving} onChange={e=>field.set(e.target.value)}/>
        <input type="file" accept=".md,.txt" disabled={saving} aria-label={`导入${field.label}`} onChange={async e=>{
          const file=e.target.files?.[0]; e.target.value=""; if(!file)return;
          try {
            if(file.size>field.limit*4) throw Error("文件过大");
            const next=[field.value,await file.text()].filter(Boolean).join("\n\n");
            if(next.length>field.limit) throw Error("内容超过字数上限");
            field.set(next);setError("");
          } catch(err){setError(err instanceof Error?err.message:"读取文件失败");}
        }}/>
      </label>)}</div>
      <fieldset className="owobot-style-picker" disabled={saving}>
        <legend>外观</legend>
        <div className="owobot-style-grid">
          {OWOBOT_STYLE_IDS.map((id) => <label key={id} className="owobot-style-choice">
            <input className="sr-only" type="radio" name="appearance" value={id} checked={style === id}
              onChange={() => setStyle(id)} />
            <BotMark color={OWOBOT_STYLES[id].color} size={36} />
            <span>{OWOBOT_STYLES[id].name}</span>
            {id === style && <Check size={12} className="owobot-style-selected" aria-hidden="true" />}
          </label>)}
        </div>
      </fieldset>
      {error && <p className="owobot-profile-error" role="alert">{error}</p>}
      <footer className="owobot-profile-actions">
        <button className="owobot-secondary-button" type="button" disabled={saving} onClick={onClose}>取消</button>
        <button className="owobot-primary-button" type="submit" disabled={saving || !name.trim()}>
          {saving ? "保存中…" : bot ? "保存设置" : "创建 Bot"}
        </button>
      </footer>
    </form>
  </dialog>;
}
