import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {createRequire} from "node:module";
const require=createRequire(import.meta.url);
const launcher=require("../panels/project-launcher.panel.js");
// 项目概览已撤销：其加载、空态、失败与迟到响应的回归测试迁到 tests/task-center.test.mjs。
test("Clearing or replacing the project path updates the actual create request",()=>{
  const T=launcher._test;
  T.state.root="C:/old";
  T.setRoot({querySelector:selector=>selector==="#pl-root"?{value:""}:null});
  T.syncStateFromDom();
  assert.equal(T.state.root,"");
  assert.ok(T.validateState({...T.state,objective:"goal"}).some(error=>/项目目录/.test(error)));
  T.setRoot({querySelector:selector=>selector==="#pl-root"?{value:"new-project"}:null});
  T.syncStateFromDom();
  assert.equal(T.buildCreateBody(T.state).workspace.root,"new-project");
  launcher.dispose();
});
test("Write path parsing handles prototype names and rejects rooted paths and terminal parent traversal",()=>{
  const T=launcher._test;
  assert.deepEqual(T.parseWritePaths("constructor,__proto__,constructor"),["constructor","__proto__"]);
  for(const value of ["/absolute","\\absolute","\\\\server\\share","src/..","src\\.."])assert.equal(T.pathIsSafe(value),false,value);
  assert.equal(T.pathIsSafe("constructor/file"),true);
});
test("Leaving creation before deferred dispatch sends no POST to an obsolete page",async()=>{
  const T=launcher._test;let calls=0;
  T.state.objective="goal";T.state.root="C:/project";T.state.readOnly=true;T.state.writePathsRaw="";T.state.treeDepth=2;T.state.creating=false;
  T.setRoot({querySelector:()=>null});T.setTransport({post:async()=>{calls++;return {team_id:"wrong"};}});
  const pending=T.doCreate();launcher.dispose();await pending;
  assert.equal(calls,0);assert.equal(T.state.creating,false);
});

test("Catalog refresh clears a template that is no longer installed instead of submitting a hidden stale selection",async()=>{
  const T=launcher._test;
  T.state.selectedTemplate="removed";
  T.setRoot({querySelector:()=>null});
  T.setTransport({get:async()=>({catalog:[{template_id:"removed",installed:false,roles:[]}]})});
  await T.loadCatalog();
  assert.equal(T.state.selectedTemplate,"");
  assert.equal(T.buildCreateBody(T.state).template_id,undefined);
  launcher.dispose();
});
test("Leaving before deferred template installation sends no obsolete write",async()=>{
  const T=launcher._test;let posts=0;
  T.state.installBusy={};
  T.setRoot({querySelector:()=>null});
  T.setTransport({post:async()=>{posts++;return {installed:true};}});
  const pending=T.installTemplate("unused");
  launcher.dispose();await pending;
  assert.equal(posts,0);
  assert.equal(T.state.installBusy.unused,undefined);
});

test("Fresh worker histories and terminals without stats do not throw or invent completion",()=>{
  const root={};
  for(const file of ["core/completion-record.js","core/session-facts.js"])runInNewContext(readFileSync(new URL("../"+file,import.meta.url),"utf8"),root);
  const fresh=root.OwoSessionFacts.fromDetail({turn_history:{last_turn_id:null,last_terminal:null,last_stats:null}});
  assert.equal(fresh.outcome,"");
  assert.equal(fresh.lastExecutionModel,"");
  const failure=root.OwoSessionFacts.fromDetail({turn_history:{last_turn_id:"t",last_terminal:{turn_id:"t",payload:{type:"turn_failed",completion_status:"aborted"}},last_stats:null}});
  assert.equal(failure.outcome,"cancelled");
  assert.equal(failure.stats,null);
  const old = root.OwoSessionFacts.fromDetail({turn_history:{last_turn_id:"new",last_terminal:{turn_id:"old",payload:{type:"turn_stats",model_calls:[{model:"old-model"}]}}}});
  assert.equal(old.outcome,"interrupted");
  assert.equal(old.stats,null);
  assert.equal(old.lastExecutionModel,"");
});
