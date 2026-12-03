"use strict";
const el=id=>document.getElementById(id);
const ui={balance:el("balance"),trial:el("trial"),send:el("send"),prompt:el("prompt"),status:el("status"),result:el("result"),model:el("model")};
let busy=false, ready=false;
const errors={active_trial_required:"请先开启 Pro 试用。",not_found:"内测未开放或已结束。",upstream_rejected:"模型暂时无法完成请求，未记本次积分。",try_later:"请求过多，请稍后再试。",quota_exceeded:"本周或本月积分不足。"};
async function api(path, options){
 const r=await fetch("/account/api/"+path,{cache:"no-store",...options});
 const x=await r.json();
 if(!r.ok)throw Object.assign(new Error(errors[x.error]||"请求未能完成（"+r.status+"）。"),{status:r.status});
 return x;
}
function buttons(){ui.send.disabled=busy||!ready;ui.trial.disabled=busy;}
async function refresh(){
 try{
  const data=await api("usage/summary");
  ui.balance.textContent="本周剩余 "+data.weekly.remaining+" · 本月剩余 "+data.monthly.remaining+" 积分";
  ui.trial.hidden=data.trial.status!=="eligible";
  ready=data.trial.status==="active"&&data.metering_enabled===true;
 }catch(e){ready=false;ui.trial.hidden=true;ui.balance.textContent=e.status===401?"请先前往账户中心登录，再回到此页。":e.message;}
 buttons();
}
ui.trial.onclick=async()=>{if(busy)return;busy=true;buttons();try{await api("trial/start",{method:"POST"});await refresh();}catch(e){ui.status.textContent=e.message;}finally{busy=false;buttons();}};
ui.send.onclick=async()=>{
 const content=ui.prompt.value.trim();if(busy||!ready||!content)return;
 busy=true;buttons();ui.result.textContent="";ui.status.textContent="正在请求模型…";
 try{
  const ans=await api("hosted/chat/completions",{method:"POST",headers:{"Content-Type":"application/json","Idempotency-Key":crypto.randomUUID()},body:JSON.stringify({model:ui.model.value,messages:[{role:"user",content}],max_completion_tokens:128})});
  ui.result.textContent=ans.choices[0].message.content;
  ui.status.textContent="本条 "+ans.usage.total_tokens+" Token，扣 "+ans.owo_credits+" 积分。";
  await refresh();
 }catch(e){ui.status.textContent=e.message;}finally{busy=false;buttons();}
};
void refresh();