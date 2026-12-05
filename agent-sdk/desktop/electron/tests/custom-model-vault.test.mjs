
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {createRequire} from "node:module";
const require=createRequire(import.meta.url);
const {CustomModelVault,PREFIX}=require("../src/main/custom-model-vault.js");
const {assertFrame,probe}=require("../src/main/custom-model-broker.js");
const {candidateOrigins}=require("../src/main/legacy-model-migration.js");
function fixture(t) {
 const dir=fs.mkdtempSync(path.join(tmpdir(),"owo-vault-")),file=path.join(dir,"models.json");
 const aes=crypto.randomBytes(32);
 const codec={isEncryptionAvailable:()=>true};
 codec.encryptString=text=>{const iv=crypto.randomBytes(12),c=crypto.createCipheriv("aes-256-gcm",aes,iv);const body=Buffer.concat([c.update(text,"utf8"),c.final()]);return Buffer.concat([iv,c.getAuthTag(),body]);};
 codec.decryptString=bytes=>{const d=crypto.createDecipheriv("aes-256-gcm",aes,bytes.subarray(0,12));d.setAuthTag(bytes.subarray(12,28));return Buffer.concat([d.update(bytes.subarray(28)),d.final()]).toString("utf8");};
 t.after(()=>{assert.ok(path.resolve(dir).startsWith(path.resolve(tmpdir())+path.sep));fs.rmSync(dir,{recursive:true,force:true});});
 return {dir,file,codec,vault:new CustomModelVault(file,codec),model:{id:"fixture-model",baseUrl:"http://127.0.0.1:3999/v1"},secret:crypto.randomBytes(24).toString("hex")};
}
test("encrypted persistence survives a new vault and exposes references only",async t=>{
 const f=fixture(t);const result=await f.vault.upsert({...f.model,apiKey:f.secret});
 const encoded=fs.readFileSync(f.file,"utf8");assert.ok(!encoded.includes(f.secret));
 assert.ok(!JSON.stringify(result).includes(f.secret));assert.match(result.models[0].apiKeyEnv,/^OWO_CUSTOM_MODEL_SECRET_[a-f0-9]{32}$/);
 const reopened=new CustomModelVault(f.file,f.codec);assert.equal(reopened.environment()[result.models[0].apiKeyEnv],f.secret);
 assert.deepEqual(reopened.snapshot(),result);
});
test("endpoint binding tampering cannot decrypt or return the secret",async t=>{
 const f=fixture(t);await f.vault.upsert({...f.model,apiKey:f.secret});
 const data=JSON.parse(fs.readFileSync(f.file));data.models[0].baseUrl="http://127.0.0.1:4000/";fs.writeFileSync(f.file,JSON.stringify(data));
 assert.throws(()=>f.vault.secret(f.vault.read().models[0]),/binding_mismatch/);
 assert.deepEqual(f.vault.environment(), {});
});
test("new endpoint requires explicit reentry and failed save preserves old data",async t=>{
 const f=fixture(t);await f.vault.upsert({...f.model,apiKey:f.secret});const before=fs.readFileSync(f.file,"utf8");
 await assert.rejects(f.vault.upsert({...f.model,baseUrl:"http://127.0.0.1:4000/"}),/reenter_for_new_endpoint/);
 assert.equal(fs.readFileSync(f.file,"utf8"),before);
});
test("no plaintext fallback when native encryption is unavailable",async t=>{
 const f=fixture(t);f.codec.isEncryptionAvailable=()=>false;
 await assert.rejects(f.vault.upsert({...f.model,apiKey:f.secret}),/encryption_unavailable/);assert.equal(fs.existsSync(f.file),false);
});
test("duplicate legacy ids preserve conflicts; explicit deletion removes the encrypted connection",async t=>{
 const f=fixture(t);await f.vault.upsert({...f.model,apiKey:f.secret});
 const r=await f.vault.migrate([f.model,{...f.model,id:"new"}],{[f.model.id]:"different","new":crypto.randomBytes(24).toString("hex")});
 assert.deepEqual(r.conflictedIds,[f.model.id]);assert.deepEqual(r.migratedIds,["new"]);
 const revoked=[];
 await f.vault.remove(f.model.id,async(next,before)=>revoked.push({next:next.map(m=>m.id),before:before.map(m=>m.id)}));
 assert.ok(!Object.values(f.vault.environment()).includes(f.secret));
 assert.equal(f.vault.read().models.filter(m=>m.id==="new").length,1);
 assert.equal(f.vault.read().models.some(m=>m.id===f.model.id),false);
 assert.equal(f.vault.snapshot().models.some(m=>m.id===f.model.id),false);
 assert.deepEqual(revoked,[{next:["new"],before:[f.model.id,"new"]}]);
 assert.equal((await f.vault.remove("not-present")).models.length,1);
});
test("deleted credentials stay erased when a stale legacy store is imported again",async t=>{
 const f=fixture(t);
 await f.vault.upsert({...f.model,apiKey:f.secret});
 let count=0;
 await assert.rejects(f.vault.remove(f.model.id,async()=>{if(++count===1)throw Error("host_failed");}),/host_failed/);
 assert.equal(f.vault.snapshot().models.length,1);
 await f.vault.remove(f.model.id);
 const reopened=new CustomModelVault(f.file,f.codec);
 const erased=reopened.read();
 assert.deepEqual(erased.models,[]);
 assert.deepEqual(erased.removedModelIds,[f.model.id]);
 const migrated=await reopened.migrate([f.model],{[f.model.id]:f.secret});
 assert.deepEqual(migrated.migratedIds,[f.model.id]);
 assert.deepEqual(migrated.models,[]);
 assert.deepEqual(reopened.environment(),{});
 await reopened.upsert({...f.model,apiKey:f.secret});
 assert.equal(reopened.snapshot().models.length,1,"explicit re-add stays available");
});
test("only exact legacy OwO relay records are retired; personal connections survive",async t=>{
 const f=fixture(t);
 // A personal endpoint keeps its own id so it coexists with an exact legacy record.
 const builtIn={id:"deepseek-v4.1-flash",baseUrl:"https://owo.dafeiyu.homes/v1"};
 const personal={id:"my-deepseek",baseUrl:"https://example.test/v1"};
 const chatPath={id:"kimi-k3.1-pro",baseUrl:"https://owo.dafeiyu.homes/v1/chat/completions"};
 await f.vault.upsert({...builtIn,apiKey:f.secret});
 await f.vault.upsert({...personal,apiKey:f.secret});
 await f.vault.upsert({...chatPath,apiKey:f.secret});
 const result=await f.vault.migrateLegacyBuiltIns();
 assert.deepEqual(result.migratedIds.sort(),["deepseek-v4.1-flash","kimi-k3.1-pro"].sort());
 const models=f.vault.snapshot().models;
 assert.equal(models.find(m=>m.id==="kimi-k3.1-pro").disabled,true);
 assert.equal(models.find(m=>m.id==="kimi-k3.1-pro").hasKey,false);
 assert.equal(models.find(m=>m.id==="deepseek-v4.1-flash").disabled,true);
 assert.equal(models.find(m=>m.id==="deepseek-v4.1-flash").hasKey,false);
 assert.equal(models.find(m=>m.id==="my-deepseek").disabled,false);
 assert.equal(models.find(m=>m.id==="my-deepseek").hasKey,true);
 assert.equal(await f.vault.migrateLegacyBuiltIns().then(r=>r.migratedIds.length),0);
});
test("a personal endpoint reusing a built-in model name is never retired",async t=>{
 const f=fixture(t);
 await f.vault.upsert({id:"deepseek-v4.1-flash",baseUrl:"https://example.test/v1",apiKey:f.secret});
 const result=await f.vault.migrateLegacyBuiltIns();
 assert.deepEqual(result.migratedIds,[]);
 const record=f.vault.snapshot().models[0];
 assert.equal(record.disabled,false);
 assert.equal(record.hasKey,true);
});
test("two vault instances serialize writes without losing either model",async t=>{
 const f=fixture(t),other=new CustomModelVault(f.file,f.codec);
 await Promise.all([f.vault.upsert({...f.model,apiKey:f.secret}),other.upsert({...f.model,id:"second",apiKey:f.secret})]);
 assert.equal(f.vault.snapshot().models.length,2);
});
test("partial host synchronization rolls back and never commits a failed update",async t=>{
 const f=fixture(t);await f.vault.upsert({...f.model,apiKey:f.secret});const before=fs.readFileSync(f.file,"utf8"),calls=[];
 await assert.rejects(f.vault.upsert({...f.model,id:"new",apiKey:f.secret},async(next,old)=>{calls.push(next.map(m=>m.id));if(calls.length===1)throw Error("host_failed");}),/host_failed/);
 assert.equal(calls.length,2);assert.deepEqual(calls[1],[f.model.id]);assert.equal(fs.readFileSync(f.file,"utf8"),before);
});
test("public snapshot ignores unrecognized fields rather than returning secrets",async t=>{
 const f=fixture(t);await f.vault.upsert(f.model);const data=JSON.parse(fs.readFileSync(f.file));data.models[0].apiKey=f.secret;fs.writeFileSync(f.file,JSON.stringify(data));assert.ok(!JSON.stringify(f.vault.snapshot()).includes(f.secret));
});
test("IPC refuses child frames, other origins and different web contents",()=>{
 const contents={mainFrame:{routingId:1,processId:2}},win={isDestroyed:()=>false,webContents:contents},core={port:4001};
 const good={sender:contents,senderFrame:{routingId:1,processId:2,url:"http://127.0.0.1:4001/"}};
 assert.doesNotThrow(()=>assertFrame(good,win,core));
 for(const event of [{...good,sender:{}},{...good,senderFrame:{...good.senderFrame,routingId:3}},{...good,senderFrame:{...good.senderFrame,url:"http://127.0.0.1:4002/"}},{...good,senderFrame:{...good.senderFrame,url:"http://127.0.0.1:4001/pet"}}])assert.throws(()=>assertFrame(event,win,core),/untrusted/);
});
test("old port candidates are bounded and never include remote origins",t=>{
 const f=fixture(t),log=path.join(f.dir,"core.log");
 fs.writeFileSync(log,Array.from({length:12},(_,i)=>'[core] '+JSON.stringify({event:"core_ready",port:4100+i})).join("\n"));
 const origins=candidateOrigins(log);assert.equal(origins.length,8);assert.equal(origins[0],"http://127.0.0.1:4111");
});
test("full URL probe makes no request and never claims successful connectivity",async t=>{
 const f=fixture(t);const result=await probe(f.vault,{...f.model,useFullUrl:true,apiKey:f.secret});assert.equal(result.ok,false);assert.match(result.error,/requires_turn/);
});

test("image declarations survive encrypted model storage and cannot move to another endpoint or model",async t=>{
 const f=fixture(t);
 const capability={model:f.model.id,base_url:f.model.baseUrl,api_format:"openai",image_input:true};
 await f.vault.upsert({...f.model,inputCapabilities:capability,apiKey:f.secret});
 const reopened=new CustomModelVault(f.file,f.codec);
 const record=reopened.snapshot().models[0];
 assert.equal(record.inputCapabilities.image_input,true);
 assert.equal(record.inputCapabilities.model,f.model.id);
 assert.equal(record.inputCapabilities.base_url,new URL(f.model.baseUrl).href);
 for(const changed of [{id:"other"},{baseUrl:"http://127.0.0.1:4001/v1"},{apiFormat:"anthropic"},{useFullUrl:true}]) {
   await assert.rejects(f.vault.upsert({...f.model,...changed,inputCapabilities:capability,previousId:f.model.id}),/capability_binding_mismatch/);
 }
 await assert.rejects(f.vault.upsert({...f.model,inputCapabilities:{...capability,verified:true}}),/invalid_capability_declaration/);
 await f.vault.upsert({...f.model,inputCapabilities:{...capability,image_input:false}});
 assert.equal(new CustomModelVault(f.file,f.codec).snapshot().models[0].inputCapabilities.image_input,false);
 await f.vault.upsert({...f.model});
 assert.equal(f.vault.snapshot().models[0].inputCapabilities,undefined);
});

test("unreadable keys do not block healthy credentials, and models can recover one at a time", async t => {
  const {vault, file, model, secret} = fixture(t);
  const brokenIds = [model.id, "second-locked"];
  for (const id of [...brokenIds, "healthy"]) await vault.upsert({...model, id, apiKey: secret});
  const data = vault.read();
  const broken = data.models.filter(record => brokenIds.includes(record.id));
  for (const record of broken) record.sealed = Buffer.from("foreign-ciphertext").toString("base64");
  fs.writeFileSync(file, JSON.stringify(data));

  const saved = await vault.upsert({...model, id: "new", apiKey: secret}, async (next, _before, bindings) => {
    for (const record of next) {
      assert.equal(bindings[PREFIX + record.ref], brokenIds.includes(record.id) ? undefined : secret);
    }
  });
  assert.equal(saved.error, "credentials/unlock_failed");
  assert.deepEqual(saved.models.filter(record => record.unlockFailed).map(record => [record.id, record.hasKey, record.apiKeyEnv]),
    brokenIds.map(id => [id, false, null]));
  assert.deepEqual(vault.read().models.filter(record => brokenIds.includes(record.id)), broken);
  assert.equal(Object.keys(vault.environment()).length, 4);
  await assert.rejects(vault.upsert(model), /credentials\/unlock_failed/);

  const migrated = await vault.migrate([model, {...model, id: "legacy-new"}], {[model.id]: secret, "legacy-new": secret});
  assert.deepEqual(migrated.conflictedIds, [model.id]);
  assert.deepEqual(migrated.migratedIds, ["legacy-new"]);

  const beforeFailure = vault.read();
  let syncCalls = 0;
  await assert.rejects(vault.upsert({...model, apiKey: secret}, async (next, _before, bindings) => {
    const record = next.find(item => item.id === model.id);
    if (++syncCalls === 1) {
      assert.equal(bindings[PREFIX + record.ref], secret);
      throw Error("host_failed");
    }
    assert.equal(bindings[PREFIX + record.ref], undefined);
  }), /host_failed/);
  assert.equal(syncCalls, 2);
  assert.deepEqual(vault.read(), beforeFailure);

  const repair = await vault.upsert({...model, apiKey: secret});
  assert.deepEqual(repair.models.filter(record => record.unlockFailed).map(record => record.id), [brokenIds[1]]);
  assert.equal(repair.models.find(record => record.id === model.id).hasKey, true);
  assert.equal((await vault.remove(brokenIds[1])).error, null);
});

test("native encryption failure preserves the current store and never changes the host", async t => {
  const {vault, codec, file, model, secret} = fixture(t);
  await vault.upsert({...model, apiKey: secret});
  const before = fs.readFileSync(file, "utf8");
  const sync = t.mock.fn();
  for (const encryptString of [() => { throw Error("internal OS error"); }, () => Buffer.alloc(0)]) {
    codec.encryptString = encryptString;
    await assert.rejects(vault.upsert({...model, apiKey: secret}, sync), { message: "credentials/encryption_failed" });
  }
  assert.equal(sync.mock.callCount(), 0);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("a freshly sealed key must unlock before the host changes", async t => {
  const {vault, codec, file, model, secret} = fixture(t);
  codec.encryptString = () => Buffer.from("unreadable");
  const sync = t.mock.fn();
  await assert.rejects(vault.upsert({...model, apiKey: secret}, sync), /credentials\/unlock_failed/);
  assert.equal(sync.mock.callCount(), 0);
  assert.equal(fs.existsSync(file), false);
});
