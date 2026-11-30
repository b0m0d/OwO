import { Window } from "happy-dom";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";


const { api, dispatch } = vi.hoisted(()=>({api:vi.fn(),dispatch:vi.fn()}));
const group = {id:"room",name:"聊天",memberIds:["lead","artist"],threadId:"legacy",defaultResponder:{kind:"member",botId:"lead"},
  tasks:[{threadId:"legacy",defaultResponder:{kind:"member",botId:"lead"},title:"旧会话"}],messages:[{id:"old",role:"user",text:"旧消息"}]};
const bots = [{id:"lead",name:"组长"},{id:"artist",name:"画师"}];
function pass({children}:{children:ReactNode}){return children;}
vi.mock("@/components/DesktopCapabilities",()=>({DesktopCapabilitiesProvider:pass}));
vi.mock("@/components/ThreadRefs",()=>({ThreadRefsProvider:pass}));
vi.mock("@/components/GroupView",()=>({
  GroupView:({conversationHeader,group}:{conversationHeader?:ReactNode;group:{memberIds:string[]}}) =>
    createElement("div",{"data-roster":group.memberIds.join(",")},conversationHeader),
}));
vi.mock("@/state/store",()=>({StoreProvider:pass,openRoomThread:vi.fn(),
  useStore:()=>({state:{connected:true,groups:[group],bots},dispatch})}));
vi.mock("@/state/api",()=>({api,ApiError:Error}));
vi.mock("./DeliveryPanel",()=>({DeliveryPanel:()=>null}));

it("opens the persistent DM from a bot row and a group conversation from the sidebar",async()=>{
  const window = new Window({url:"http://localhost/owobot/?group=room&mode=chat"});
  vi.stubGlobal("window",window);
  vi.stubGlobal("document",window.document);
  vi.stubGlobal("location",window.location);
  vi.stubGlobal("HTMLElement",window.HTMLElement);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const { OwOBotWorkbench } = await import("./Workbench");
  const team={id:"art",name:"美术组",lead:"lead",reviewer:null,members:["lead","artist"],memory:"",revision:1};
  const channel = {thread:"group-thread",id:"art",kind:"group"};
  api.mockImplementation(async (_url,options)=>{
    if (!options) return {teams:[team],channels:[channel],threads:{}};
    const body = JSON.parse(options.body);
    return body.open ? {thread:body.open+"-thread"} : {team:{...body,revision:body.revision+1}};
  });
  const el=document.createElement("div");
  document.body.append(el);
  const root=createRoot(el);
  try {
    await act(async()=>root.render(createElement(OwOBotWorkbench)));
    async function click(selector:string) {
      const target=el.querySelector<HTMLButtonElement>(selector);
      expect(target).toBeTruthy();
      await act(async()=>target!.click());
    }
    await click('button[aria-label="私聊 画师"]');
    expect(dispatch).toHaveBeenLastCalledWith({type:"switchGroupTask",groupId:"room",threadId:"dm-thread"});
    const main=Array.from(el.querySelectorAll("button")).find(b=>b.textContent==="主群 · 全体成员");
    expect(main).toBeTruthy();
    await act(async()=>main!.click());
    expect(dispatch).toHaveBeenLastCalledWith({type:"switchGroupTask",groupId:"room",threadId:"main-thread"});
    const subgroup = Array.from(el.querySelectorAll("button")).find(b=>b.textContent==="美术组");
    expect(subgroup?.querySelector(".owo-group-mark")?.getAttribute("data-members")).toBe("2");
    await act(async()=>subgroup!.click());
    expect(dispatch).toHaveBeenLastCalledWith({type:"switchGroupTask",groupId:"room",threadId:"group-thread"});
    group.threadId = "group-thread";
    await act(async()=>root.render(createElement(OwOBotWorkbench)));
    await click('button[aria-label="群成员"]');
    expect(el.querySelector("dialog h2")?.textContent).toBe("群聊设置");
    await click('button[aria-label="移除 组长"]');
    expect(el.querySelector<HTMLSelectElement>("dialog select")?.value).toBe("artist");
    const button = (label:string) => [...el.querySelectorAll("dialog button")].find(b=>b.textContent===label) as HTMLButtonElement;
    await act(async()=>button("添加成员").click());
    await click('button[aria-label="添加 组长"]');
    await click('button[aria-label="移除 画师"]');
    await act(async()=>button("保存修改").click());
    expect(JSON.parse(api.mock.lastCall?.[1].body)).toMatchObject({id:"art",revision:1,members:["lead"],lead:"lead"});
    expect(el.querySelector('[data-roster="lead"]')).toBeTruthy();
    expect(el.querySelector('.owo-group-nav-row[aria-current="page"] .owo-group-mark')?.getAttribute("data-members")).toBe("1");
    await click('button[aria-label="新建群聊"]');
    expect(el.querySelector("dialog h2")?.textContent).toBe("新建群聊");
  } finally {
    await act(async()=>root.unmount());
    el.remove();
    vi.unstubAllGlobals();
    await window.happyDOM.close();
  }
});
