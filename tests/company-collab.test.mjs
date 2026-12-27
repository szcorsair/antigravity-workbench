import os from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createKeystore, sanitizeError } from '../core/collab/lib/hw-keystore.mjs';
import { createCollabClient } from '../core/collab/lib/collab-client.mjs';
import { previewRemoteAssets, syncRules, listInstalledAssets, resolveNodeBinary } from '../core/collab/lib/rules-sync.mjs';
import { createExtensionHost, loadExtensionClientAssets } from '../core/daemon/extensions.mjs';
import { createExtension } from '../core/collab/daemon.mjs';

const root = fileURLToPath(new URL('../core/collab/',import.meta.url));
const defaults = JSON.parse(fs.readFileSync(path.join(root,'config.default.json')));
const serverUrl = 'https://collab.invalid';
const device = { fingerprint:'a'.repeat(64),hostname:'test',os_info:'Test',cpu_model:'Test' };
const pending = { pairing_id:'pair1',claim_token:'mock-claim',device_id:'device1',member_code:'ops_b',status:'pending' };
const creds = { device_id:'device1',member_code:'ops_b',collab_key:'mock-key',device_secret:'mock-secret' };
const row = { task_id:'T-20261227-1A2B3C',title:'核对记录',status:'open',owner_code:'ops_b' };
const hash = input => createHash('sha256').update(input).digest('hex');
function noLeak(value) {
  assert.doesNotMatch(JSON.stringify(value),/claim_token|pairing_code|device_secret|collab_key|mock-(claim|secret|key)|001234/i);
}
function workspace(t,config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ag-collab-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const extDir = path.join(dir,'core/collab');
  const userDir = path.join(dir,'user');
  fs.mkdirSync(userDir,{recursive:true});
  fs.cpSync(root,extDir,{recursive:true});
  fs.writeFileSync(path.join(userDir,'company-collab.json'),JSON.stringify({serverUrl,egoBlockedKeywords:['测试禁区'],...config}));
  const pluginsDir = path.join(dir,'plugins');
  return {extDir,userDir,pluginsDir,target:path.join(pluginsDir,'company-collab-rules')};
}
function setup(t) {
  const calls = [], events = [], responses = [];
  const store = {
    deviceInfo:async () => device,
    detectKeystoreCapability:async () => ({mode:'ftpm',tpmAvailable:true}),
    async saveCredentials(v) { events.push('save'); store.c = structuredClone(v); },
    async loadCredentials() { events.push('load'); return store.c; },
    async clearCredentials() { events.push('clear'); delete store.c; },
    async savePendingPairing(v) { store.p = structuredClone(v); },
    async loadPendingPairing() { return store.p; },
    async clearPendingPairing() { events.push('forget'); delete store.p; }
  };
  t.mock.method(globalThis,'fetch',async (url,opts) => {
    const req = new Request(url,opts);
    assert.equal(req.redirect,'error');
    assert.match(url.pathname,/^\/api\/collab\/v1\//);
    const endpoint = url.pathname.slice('/api/collab/v1/'.length)+url.search;
    const body = await req.text();
    calls.push({ endpoint,method:req.method,headers:Object.fromEntries(req.headers),body:body && JSON.parse(body) });
    events.push(endpoint);
    if (!responses.length) throw Error('unexpected request');
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json(next);
  });
  const client = createCollabClient({serverUrl,keystore:store});
  return {client,store,calls,events,responses};
}
const apply = {pairingCode:'001234'};
const ready = {status:'ready'};
test('配置、六位码、降级确认、暂存恢复、三头领钥顺序和四头自检',async t => {
  const {client,store,calls,events,responses} = setup(t);
  assert.equal(defaults.serverUrl,'');
  assert.deepEqual([defaults.rulesSyncIntervalMs,defaults.tasksPollIntervalMs],[300000,45000]);
  store.detectKeystoreCapability = async () => ({mode:'dpapi_fallback',tpmAvailable:false});
  for (const pairingCode of [123456,'12345','00000x']) assert.equal((await client.applyPairing({pairingCode})).code,'INVALID_CODE');
  for (const explicitFallbackConsent of [undefined,1,'true',false])
    assert.equal((await client.applyPairing({...apply,explicitFallbackConsent})).code,'FALLBACK_CONSENT_REQUIRED');
  assert.equal(calls.length,0);
  responses.push(pending,{status:'pending'},ready,creds,{...creds});
  noLeak(await client.applyPairing({...apply,explicitFallbackConsent:true,applyNote:'测试'}));
  assert.deepEqual(calls[0].body,{pairing_code:'001234',key_store_mode:'dpapi_fallback',hostname:'test',
    cpu_model:'Test',os_info:'Test',apply_note:'[降级DPAPI本机加密-已人工确认]测试'});
  assert.equal(calls[0].headers['x-device-fingerprint'],device.fingerprint);
  assert.equal(calls[0].headers['x-claim-token'],undefined);
  await client.restore();
  assert.equal((await client.pollPairing()).status,'pending');
  assert.equal((await client.pollPairing()).status,'ready');
  events.length=0;
  const result = await client.claimPairing();
  assert.equal(result.bound,true);
  noLeak(result);
  assert.deepEqual(events,['pairing/claim','save','load','forget','me']);
  for (const call of calls.slice(1,4)) {
    assert.equal(call.headers['x-pairing-id'],'pair1');
    assert.equal(call.headers['x-claim-token'],pending.claim_token);
    assert.equal(call.headers['x-device-fingerprint'],device.fingerprint);
    assert.equal(call.body,'');
  }
  assert.equal(calls[3].method,'POST');
  assert.equal(store.p,undefined);
  assert.deepEqual(store.c,creds);
  assert.deepEqual(await client.claimPairing(),result);
  assert.equal(calls.length,5);
});
for (const issue of ['device_id','member_code','lost','save','read']) {
  test('一次领取失败不循环 '+issue,async t => {
    const {client,store,responses,calls} = setup(t);
    responses.push(pending,ready,issue === 'lost' ? Error('mock-secret') : {...creds,[issue]:'wrong'},{status:'claimed'});
    if (issue === 'save') store.saveCredentials = async () => { throw Error('mock-secret'); };
    if (issue === 'read') store.loadCredentials = async () => ({});
    await client.applyPairing(apply);
    const result = await client.claimPairing();
    noLeak(result);
    assert.match(result.message,/停用原设备/);
    assert.equal(store.p,undefined);
    assert.equal(store.c,undefined);
    await client.claimPairing();
    assert.equal(calls.length,4);
  });
}
test('过期、作废、断网未知、保存后自检断网',async t => {
  const {client,store,responses} = setup(t);
  for (const status of ['expired','revoked']) {
    responses.push(pending,{status});
    await client.applyPairing(apply);
    assert.equal((await client.pollPairing()).status,status);
    assert.equal(store.p,undefined);
  }
  responses.push(pending,ready,Error(),Error(),ready,creds,Error());
  await client.applyPairing(apply);
  assert.equal((await client.claimPairing()).code,'CLAIM_UNKNOWN');
  assert.ok(store.p);
  assert.equal((await client.claimPairing()).code,'CHECK_FAILED');
  assert.deepEqual(store.c,creds);
  assert.equal(store.p,undefined);
});
test('任务所有路由、过滤条件、业务鉴权及 403 停用',async t => {
  const {client,store,responses,calls} = setup(t);
  store.c = creds;
  await client.restore();
  responses.push([],[],row,row,row,{},row,new Response(null,{status:403}));
  await client.listTasks({status:'open',entry_kind:'task',owner_code:'ops_b',limit:9});
  await client.checkDuplicate({title:'查重'});
  await client.createTask(row);
  await client.getTask('T');
  await client.updateTask('T',{status:'done'});
  await client.addNote('T',{content:'说明'});
  await client.archiveTask('T');
  await assert.rejects(client.me());
  await assert.rejects(client.listTasks());
  assert.equal(client.state().status,'revoked');
  assert.deepEqual(calls.map(c => c.method+' '+c.endpoint),[
    'GET tasks?status=open&entry_kind=task&owner_code=ops_b&limit=9','POST tasks/check-duplicate',
    'POST tasks','GET tasks/T','PATCH tasks/T','POST tasks/T/notes','POST tasks/T/archive','GET me']);
  for (const {headers} of calls) {
    assert.deepEqual(['collab-key','device-id','device-secret','device-fingerprint'].map(k => headers['x-'+k]),
      [creds.collab_key,creds.device_id,creds.device_secret,device.fingerprint]);
    assert.equal(headers['x-claim-token'],undefined);
  }
});
test('模拟 Windows TPM 与 DPAPI，失败禁止自动降级',async () => {
  let ready = true, saved;
  const vault = createKeystore({platform:'win32',run:async (_,args,input) => {
    switch(args.at(-2)) {
      case 'detect':return ready ? 'ftpm':'unavailable';
      case 'save':saved = input; break;
      case 'load':return saved;
    }
  }});
  assert.equal((await vault.detectKeystoreCapability()).mode,'ftpm');
  await vault.saveCredentials(creds);
  assert.equal(JSON.parse(saved).mode,'ftpm');
  noLeak(saved);
  assert.deepEqual(await vault.loadCredentials(),creds);
  ready = false;
  const fallback = await vault.detectKeystoreCapability();
  assert.equal(fallback.requiresExplicitFallbackConsent,true);
  await assert.rejects(vault.saveCredentials(creds,fallback));
  await vault.saveCredentials(creds,{...fallback,explicitFallbackConsent:true});
  assert.equal(JSON.parse(saved).mode,'dpapi_fallback');
  assert.deepEqual(await vault.loadCredentials(),creds);
  const modes = [];
  const broken = createKeystore({platform:'win32',run:async (_,args,input) => {
    modes.push(JSON.parse(input).mode); throw Error('TPM denied');
  }});
  await assert.rejects(broken.saveCredentials(creds));
  assert.deepEqual(modes,['ftpm']);
});
test('模拟 Keychain 增查删，硬件指纹稳定且进程参数无密钥',async () => {
  const db = new Map();
  const vault = createKeystore({platform:'darwin',run:async (cmd,args,input) => {
    noLeak(args);
    if (cmd.endsWith('ioreg')) return '"IOPlatformUUID" = "abc12345-abcd-abcd-abcd-123456789abc"';
    if (args[0] === 'default-keychain') return 'login';
    if (args[0] === '-i') return db.set(input.split(' ')[4],input.trim().split(' ').at(-1));
    if (args[0].startsWith('find')) return db.get(args[4]) ?? null;
    db.delete(args[4]);
  }});
  assert.equal((await vault.detectKeystoreCapability()).label,'macOS Keychain');
  assert.equal((await vault.deviceInfo()).fingerprint,hash('abc12345-abcd-abcd-abcd-123456789abc'));
  await vault.saveCredentials(creds);
  await vault.savePendingPairing(pending);
  assert.deepEqual(await vault.loadCredentials(),creds);
  assert.deepEqual(await vault.loadPendingPairing(),pending);
  await vault.clearPendingPairing();
  await vault.clearCredentials();
  assert.equal(db.size,0);
  noLeak(sanitizeError(Error(JSON.stringify({...creds,...pending}))));
});

function release(dir,id,extras={}) {
  const name = 'rules/公司规则.md';
  fs.mkdirSync(path.join(dir,'rules'),{recursive:true});
  fs.writeFileSync(path.join(dir,name),id);
  for (const [rel,content] of Object.entries(extras)) {
    fs.mkdirSync(path.dirname(path.join(dir,rel)),{recursive:true});
    fs.writeFileSync(path.join(dir,rel),content);
  }
  const paths = [name,...Object.keys(extras)];
  const bytes = execFileSync('tar',['-czf','-',...paths],{cwd:dir,env:{...process.env,COPYFILE_DISABLE:'1'}});
  const manifest = {release_id:id,bundle_sha256:hash(bytes),files:paths.map(rel=>{
    const content = fs.readFileSync(path.join(dir,rel));
    return {path:rel,sha256:hash(content),size:content.length};
  })};
  const response = (sha = hash(bytes),version = id) => new Response(bytes,
    {headers:{'X-Content-SHA256':sha,'X-Release-Id':version}});
  return {manifest,response,name};
}
test('真实 tar 解压、插件隔离、版本跳过、双摘要、文件清单、备份与回退',async t => {
  const dirs = workspace(t), {target,extDir,pluginsDir} = dirs;
  const {client,store,responses,calls} = setup(t);
  store.c = creds;
  await client.restore();
  fs.mkdirSync(pluginsDir);
  fs.writeFileSync(path.join(pluginsDir,'personal'),'untouched');
  const a = release(extDir,'one'), b = release(extDir,'two');
  const read = dir => fs.readFileSync(path.join(dir,a.name),'utf8');
  responses.push(a.manifest,a.response(),a.manifest);
  assert.equal((await syncRules(client,dirs)).updated,true);
  assert.equal((await syncRules(client,dirs)).updated,false);
  assert.equal(read(target),'one');
  assert.equal(calls.length,3);
  const hooks = JSON.parse(fs.readFileSync(path.join(target,'hooks.json')))['company-ego-guard'];
  for (const key of ['PreToolUse','PostToolUse']) {
    assert.match(hooks[key][0].hooks[0].command,/ego-guard\.mjs/);
    const matcher = new RegExp(hooks[key][0].matcher);
    for (const name of ['run_command','call_mcp_tool','ego-lite','ego_lite_eval','mcp_ego_browser_click','ego-browser'])
      assert.match(name,matcher);
    assert.doesNotMatch('other_tool',matcher);
  }
  const hookFile = path.join(target,'hooks.json');
  fs.writeFileSync(hookFile,'{}');
  responses.push(a.manifest);
  assert.equal((await syncRules(client,dirs)).updated,true);
  assert.deepEqual(JSON.parse(fs.readFileSync(hookFile))['company-ego-guard'],hooks);
  assert.equal(calls.length,4);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target,'plugin.json'))).name,'company-collab-rules');
  for (const [m,r] of [
    [b.manifest,b.response(hash('bad'))],[b.manifest,b.response(undefined,'wrong')],
    [{...b.manifest,bundle_sha256:hash('bad')},b.response(hash('bad'))],
    [{...b.manifest,files:[{...b.manifest.files[0],sha256:hash('bad')}]},b.response()]
  ]) {
    responses.push(m,r);
    await assert.rejects(syncRules(client,dirs));
    assert.equal(read(target),'one');
  }
  responses.push({...b.manifest,files:[{...b.manifest.files[0],path:'rules/../../outside.md'}]});
  await assert.rejects(syncRules(client,dirs));
  assert.equal(read(target),'one');
  responses.push(b.manifest,b.response());
  await syncRules(client,{...dirs,version:'previous'});
  assert.equal(read(target),'two');
  assert.equal(read(path.join(path.dirname(pluginsDir),'.company-collab-releases/rules-backup/previous')),'one');
  assert.equal(fs.readFileSync(path.join(pluginsDir,'personal'),'utf8'),'untouched');
  assert.deepEqual(calls.slice(-2).map(c=>c.endpoint),['rules/manifest?version=previous','rules/bundle.tar.gz?version=previous']);
});
test('Node 钩子原生 camelCase、只读、永久禁区、强制确认与事后提示',t => {
  const {extDir} = workspace(t);
  function hook(command,name='run_command',event='PreToolUse') {
    const input = JSON.stringify({hookEventName:event,toolCall:{name,args:{CommandLine:command}},result:'成功'});
    return JSON.parse(execFileSync(process.execPath,[path.join(extDir,'hooks/ego-guard.mjs')],{input}));
  }
  for (const text of ['snapshot','goto https://example.test','screenshot','page.title()'])
    assert.deepEqual(hook('ego-browser '+text),{decision:'allow'});
  assert.equal(hook('echo click 测试禁区').decision,'allow');
  for (const text of ['.click(','.fill(','.type(','.press(','.selectOption(','mouse.move','keyboard.down','submit','dispatchEvent'])
    assert.deepEqual(hook('ego-browser '+text),{decision:'deny',reason:'当前为只读保护模式，未测稳前禁止AI代改后台'});
  assert.equal(hook('','mcp_ego_browser_click').decision,'deny');
  fs.writeFileSync(path.join(extDir,'../../user/company-collab.json'),JSON.stringify({egoBlockedKeywords:['测试禁区'],egoWriteMode:'confirm'}));
  for (const word of ['测试禁区'])
    assert.deepEqual(hook(word,'ego-browser'),{decision:'deny',reason:'命中公司永久禁区，严禁AI操作'});
  assert.deepEqual(hook('submit','ego_browser'),{decision:'force_ask',reason:'AI代改后台需人工逐次单步确认，请核对目标对象与改动前后对比'});
  assert.match(hook('ego-browser click','run_command','PostToolUse').overwriteResult,/成功.*\n.*回查.*改动账本/);
  assert.deepEqual(hook('ego-browser snapshot','run_command','PostToolUse'),{});
});
test('宿主动作、开工绑定、交接、变更账本、状态脱敏与停用',async t => {
  const dirs = workspace(t,{defaultProjectId:'project'});
  const {store,responses,calls} = setup(t);
  const broadcasts = [],rpc = [];
  const ext = createExtension({broadcast:(...args)=>broadcasts.push(args),
    callConversationService:async (...args)=>{rpc.push(args);return {conversation:{id:'conv1'}};}},{...dirs,keystore:store});
  await ext.start();
  t.after(()=>ext.stop());
  const act = ext.handleAction;
  assert.equal((await act('detectKeystore')).mode,'ftpm');
  responses.push(pending,ready,creds,creds,[{...row,...creds,title:'mock-secret'},{...row,status:'done'}],
    {...row,summary:'  ',detail:'\t\n',boss_decision:'  '},{}, {},{},[row]);
  noLeak(await act('applyPairing',apply));
  assert.equal((await act('pollPairing')).status,'ready');
  const [first,second] = await Promise.all([act('claimPairing'),act('claimPairing')]);
  assert.equal(first.bound,true);
  assert.deepEqual(second,first);
  assert.equal(calls.filter(c=>c.endpoint === 'pairing/claim').length,1);
  assert.equal((await act('refreshData')).todoCount,1);
  noLeak(await act('getState'));
  const taskId = row.task_id;
  assert.equal((await act('startTask',{taskId})).conversationId,'conv1');
  assert.equal(rpc[0][0],'CreateConversation');
  assert.equal(rpc[0][1].projectId,'project');
  assert.equal(rpc[0][1].title,'核对记录');
  assert.match(rpc[0][1].prompt[0].text,/\n核对记录$/);
  assert.equal(rpc[0][1].prompt[0].text.split('\n').length,2);
  assert.equal(calls.at(-1).body.note_kind,'progress');
  assert.equal((await act('submitHandoff',{taskId,summary:'核对完毕'})).ok,true);
  assert.deepEqual(calls.at(-2).body,{note_kind:'handoff',content:'待老板验收：核对完毕'});
  assert.deepEqual(calls.at(-1).body,{status:'done'});
  assert.equal((await act('listRecentChanges')).changes.length,1);
  assert.match(calls.at(-1).endpoint,/entry_kind=change/);
  responses.push(new Response('mock-secret',{status:403}));
  assert.equal((await act('syncRulesNow')).code,'UNAUTHORIZED');
  assert.equal(broadcasts.at(-1)[1].status,'revoked');
  assert.equal((await act('resetPairing')).status,'open');
  noLeak(broadcasts);
});
test('已绑定启动拉取、定时刷新与停止',async t => {
  const dirs = workspace(t);
  const {store,responses,calls} = setup(t);
  store.c = creds;
  const a = release(dirs.extDir,'one');
  const schedules = [];
  t.mock.method(globalThis,'setInterval',(fn,ms) => {
    const timer = {fn,ms,unref(){return this;}};
    schedules.push(timer);
    return timer;
  });
  t.mock.method(globalThis,'clearInterval',timer=>{timer.cleared=true;});
  responses.push(a.manifest,a.response(),[row],a.manifest,[]);
  const ext = createExtension({broadcast:()=>{}},{...dirs,keystore:store});
  await ext.start();
  assert.equal((await ext.handleAction('getState')).todoCount,1);
  assert.deepEqual(schedules.map(timer=>timer.ms),[300000,45000]);
  for (const timer of schedules) await timer.fn();
  assert.equal((await ext.handleAction('getState')).todoCount,0);
  await ext.stop();
  assert.ok(schedules.every(timer=>timer.cleared));
  assert.equal(calls.length,5);
});
test('正式凭据已保存、暂存清理失败时禁止再次领钥，重启清理恢复',async t => {
  const {client,store,responses,calls} = setup(t);
  responses.push(pending,ready,creds);
  await client.applyPairing(apply);
  const clear = store.clearPendingPairing;
  store.clearPendingPairing = async () => { throw Error('mock-claim'); };
  const result = await client.claimPairing();
  assert.equal(result.code,'CLEANUP_FAILED');
  noLeak(result);
  assert.equal((await client.claimPairing()).code,'NO_PENDING');
  assert.equal(calls.length,3);
  store.clearPendingPairing = clear;
  assert.equal((await client.restore()).bound,true);
  assert.equal(store.p,undefined);
  assert.deepEqual(store.c,creds);
});
test('拒绝短码不重试，审批拒绝与业务拒绝分别处理',async t => {
  const {client,store,responses,calls} = setup(t);
  responses.push(new Response(null,{status:403}),pending,ready,creds,new Response(null,{status:403}));
  assert.equal((await client.applyPairing(apply)).code,'APPLY_DENIED');
  assert.equal(calls.length,1);
  assert.equal(client.state().status,'open');
  await client.applyPairing(apply);
  assert.equal((await client.claimPairing()).code,'UNAUTHORIZED');
  assert.equal(client.state().status,'revoked');
  assert.equal(store.p,undefined);
  await assert.rejects(client.getRulesManifest());
  assert.equal(calls.length,5);
});
test('模拟提交换版失败，保持旧版完整可读',async t => {
  const dirs = workspace(t);
  const {client,store,responses} = setup(t);
  store.c = creds;
  await client.restore();
  const a = release(dirs.extDir,'one'), b = release(dirs.extDir,'two');
  responses.push(a.manifest,a.response(),b.manifest,b.response());
  await syncRules(client,dirs);
  if (process.platform !== 'win32') {
    const rename = fs.promises.rename;
    t.mock.method(fs.promises,'rename',async (src,dest) => {
      if (dest === dirs.target) throw new Error('rename failed');
      return rename(src,dest);
    });
  } else {
    // 隔离测试用只读文件锁之外的确定性失败，避免依赖 Windows 文件锁语义。
    fs.writeFileSync(path.join(path.dirname(dirs.pluginsDir),'.company-collab-releases/rules-backup'),'blocked');
  }
  await assert.rejects(syncRules(client,dirs));
  assert.equal(fs.readFileSync(path.join(dirs.target,a.name),'utf8'),'one');
});
test('同一客户端并发领取共用一次请求，已绑定重入不再访问服务端',async t=>{
  const {client,events,responses} = setup(t);
  responses.push(pending,ready,creds,{});
  await client.applyPairing(apply);
  await client.pollPairing();
  events.length = 0;
  const [first,second] = await Promise.all([client.claimPairing(),client.claimPairing()]);
  assert.equal(first.ok,true);
  assert.equal(first.bound,true);
  assert.deepEqual(second,first);
  assert.deepEqual(await client.claimPairing(),first);
  assert.deepEqual(events,['pairing/claim','save','load','forget','me']);
  noLeak(first);
});

test('Windows 探测只接受 ftpm，探测异常或旧标志均要求明确确认', async ()=>{
  for (const output of ['ready','unavailable','',null]) {
    const vault = createKeystore({platform:'win32',run:async ()=>{
      if (output === null) throw Error('CNG unavailable');
      return output;
    }});
    assert.deepEqual(await vault.detectKeystoreCapability(),
      {mode:'dpapi_fallback',tpmAvailable:false,requiresExplicitFallbackConsent:true});
  }
});

for (const mode of ['readonly','confirm']) {
  test('Ego-lite 脚本与选择入口、只读查询及永久禁区 '+mode,t=>{
    const {extDir} = workspace(t,{egoWriteMode:mode});
    function hook(name,command,event='PreToolUse') {
      const input = JSON.stringify({hookEventName:event,toolCall:{name,args:{CommandLine:command}},result:'完成'});
      return JSON.parse(execFileSync(process.execPath,[path.join(extDir,'hooks/ego-guard.mjs')],{input}));
    }
    const expected = mode === 'confirm' ? 'force_ask' : 'deny';
    for (const [name,command] of [
      ['run_command','ego-lite eval "document.title"'],['run_command','ego-browser evaluate "document.title"'],
      ['run_command','ego_lite select option'],['ego-lite','page.selectOption("A")'],
      ['mcp_ego_lite_eval',''],['ego_lite_evaluate',''],['ego-browser-select',''],
      ['call_mcp_tool','ego_lite_eval'],['ego-lite','page.evaluateHandle()']
    ]) assert.equal(hook(name,command).decision,expected,name+' '+command);
    assert.equal(hook('ego-lite','snapshot').decision,'allow');
    assert.equal(hook('run_command','echo eval select').decision,'allow');
    assert.equal(hook('ego_lite','测试禁区 eval').decision,'deny');
    assert.match(hook('ego-lite','evaluate','PostToolUse').overwriteResult,/回查.*账本/);
  });
}

test('内置协同 listInstalledAssets 与 listSharedAssets 读取生效规则技能、拒绝根链接逃逸并脱敏',async t => {
  const {extDir,userDir,pluginsDir,target} = workspace(t);
  const empty = await listInstalledAssets(pluginsDir);
  assert.equal(empty.installed,false);
  assert.deepEqual(empty.items,[]);

  const outside = path.join(extDir,'secret.md');
  fs.writeFileSync(outside,'# 外部秘密\n不应被读出');
  fs.mkdirSync(path.join(target,'rules'),{recursive:true});
  fs.mkdirSync(path.join(target,'skills/ego-browser'),{recursive:true});
  fs.writeFileSync(path.join(target,'.release.json'),JSON.stringify({id:'20261227T131957Z-2ea7b6eb',sha256:'a'.repeat(64)}));
  fs.writeFileSync(path.join(target,'hooks.json'),'{}');
  fs.writeFileSync(path.join(target,'rules/01-团队经营与协作准则.md'),'# 团队经营与协作准则\n平台黑盒思维\n"password": "plain-pass"\n{"apiKey":"demo tail"}\nAuthorization: Bearer secret-bearer\ntoken: Bearer nested-abc');
  fs.writeFileSync(path.join(target,'skills/ego-browser/SKILL.md'),'---\nname: ego-browser\n---\n# 浏览器操作\n- **能帮你干啥**：协助查看网页和截图\n- **常用问法**：`打开后台截个图` | `核对计划出价`\n- **注意事项**：默认只读不改后台');
  fs.symlinkSync(outside,path.join(target,'rules/99-escape.md'));

  const badHooks = await listInstalledAssets(pluginsDir);
  assert.equal(badHooks.hooksReady,false);
  fs.writeFileSync(path.join(target,'hooks.json'),JSON.stringify({'company-ego-guard':{PreToolUse:[{matcher:'x'}],PostToolUse:[{matcher:'x'}]}}));

  const assets = await listInstalledAssets(pluginsDir);
  assert.equal(assets.installed,true);
  assert.equal(assets.hooksReady,true);
  assert.equal(assets.items.length,2);
  assert.match(assets.items[0].content,/平台黑盒思维/);
  assert.doesNotMatch(assets.items[0].content,/plain-pass|secret-bearer|demo|tail|nested-abc/);
  assert.equal(assets.items[1].summary,'协助查看网页和截图');
  assert.deepEqual(assets.items[1].examples,['打开后台截个图','核对计划出价']);
  assert.equal(assets.items[1].caution,'默认只读不改后台');

  const altPlugins = path.join(extDir,'alt-plugins');
  fs.mkdirSync(altPlugins,{recursive:true});
  fs.symlinkSync(extDir,path.join(altPlugins,'company-collab-rules'));
  const escaped = await listInstalledAssets(altPlugins);
  assert.equal(escaped.installed,false);

  const {store} = setup(t);
  store.c = creds;
  const host = { extDir, userDir, broadcast(){}, callConversationService:async()=>({}) };
  const ext = createExtension(host,{keystore:store,pluginsDir,extDir});
  await ext.start();
  const res = await ext.handleAction('listSharedAssets');
  assert.equal(res.ok,true);
  assert.equal(res.installed,true);
  assert.equal(res.rulesCount,1);
  assert.equal(res.skillsCount,1);
  assert.equal(res.versionLabel,'12/27 · 2ea7b');
  await ext.stop();
});

const collab = 'company-collab';

function gateFixture(t, policy, ignoreLocal = false) {
  const { userDir } = workspace(t);
  const configPath = path.join(userDir,'company-collab.json');
  fs.unlinkSync(configPath);
  if (policy !== undefined)
    fs.writeFileSync(path.join(userDir,'family-device.json'),JSON.stringify({collabEnabled:policy}));
  const legacy = path.join(userDir,'extensions',collab);
  fs.mkdirSync(legacy,{recursive:true});
  fs.writeFileSync(path.join(legacy,'runtime.js'),'legacyScript()');
  fs.writeFileSync(path.join(legacy,'runtime.css'),'.legacy-style{}');
  fs.writeFileSync(path.join(legacy,'daemon.mjs'),'throw Error("legacy")');
  const {store,calls,events} = setup(t);
  const original = process.env;
  process.env = {...original,AG_COLLAB_IGNORE_LOCAL:ignoreLocal ? '1' : '0'};
  t.after(()=>{ process.env = original; });
  const host = createExtensionHost({userDir,keystore:store,broadcast(){}});
  t.after(()=>host.stop());
  const assets = () => loadExtensionClientAssets({userDir,collabEnabled:host.collabStarted()});
  return {host,assets,legacy,configPath,calls,events,store};
}

test('总控允许时，内置前后端同时启用，停止后不残留',async t=>{
  const {host,assets,calls} = gateFixture(t,true,true);
  assert.equal(assets().scripts.length,0);
  await host.init();
  await host.start();
  assert.equal((await host.handleAction(collab,'getState')).data.needsServerUrl,true);
  assert.deepEqual(assets().scripts.map(s=>s.id),[collab]);
  assert.match(assets().cssText,/cc-drawer/);
  assert.doesNotMatch(assets().cssText,/legacy-style/);
  assert.doesNotMatch(assets().scripts[0].code,/legacyScript/);
  assert.equal(calls.length,0);
  await host.stop();
  assert.equal(assets().scripts.length,0);
});

test('未放行不加载前后端、不读本地密钥、不请求网络，旧副本无法绕过',async t=>{
  const {host,assets,legacy,calls,events,store,configPath} = gateFixture(t,false);
  fs.writeFileSync(configPath,JSON.stringify({serverUrl}));
  store.c = creds;
  fs.writeFileSync(path.join(legacy,'config.json'),JSON.stringify({serverUrl}));
  await host.init();
  await host.start();
  assert.equal(host.hasExtensions(),false);
  assert.equal((await host.handleAction(collab,'getState')).ok,false);
  assert.deepEqual(assets(),{cssText:'',scripts:[]});
  assert.deepEqual(events,[]);
  assert.deepEqual(calls,[]);
});

test('总控缺少布尔策略时仅沿用本机配置，字符串不能远程授权',async t=>{
  const {host,configPath} = gateFixture(t,'true');
  await host.init();
  await host.start();
  assert.equal(host.collabStarted(),false);
  fs.writeFileSync(configPath,JSON.stringify({serverUrl}));
  assert.deepEqual(await host.reconcileBuiltinCollab(),{changed:true,started:true});
});

test('老路径地址可放行，旧脚本被跳过，新配置优先',async t=>{
  const {host,assets,legacy,configPath} = gateFixture(t);
  const old = path.join(legacy,'config.json');
  fs.writeFileSync(old,JSON.stringify({serverUrl,defaultProjectId:'legacy'}));
  await host.init();
  await host.start();
  const result = await host.handleAction(collab,'getState');
  assert.equal(result.data.needsServerUrl,false);
  assert.equal(result.data.needsProject,false);
  assert.equal(assets().scripts[0].id,collab);
  assert.equal(fs.existsSync(configPath),false);
  assert.equal(JSON.parse(fs.readFileSync(old)).defaultProjectId,'legacy');
  await host.stop();
  fs.writeFileSync(configPath,'{"serverUrl":""}');
  await host.init();
  await host.start();
  assert.equal(host.hasExtensions(),false);
});

for (const [label,record,visible] of [['凭据',{c:creds},true],['待审批',{p:pending},true],['残缺凭据',{c:{device_id:'fake'}},false],['空机器',{},false]]) {
  test('旧总控未下发策略时本机密钥库承接 '+label,async t=>{
    const {host,store,assets,calls} = gateFixture(t);
    Object.assign(store,record);
    await host.init();
    await host.start();
    assert.equal(host.hasExtensions(),visible);
    assert.equal(assets().scripts.length,Number(visible));
    assert.equal(calls.length,0);
  });
}

test('无地址启动和原子保存，保留已有字段，拒绝错误地址及已绑定后切换',async t=>{
  const dirs = workspace(t,{serverUrl:'',defaultProjectId:'local'});
  const {store,events,calls} = setup(t);
  const broadcasts = [];
  const ext = createExtension({broadcast:(event,data)=>broadcasts.push(data)},{...dirs,keystore:store});
  await ext.start();
  t.after(()=>ext.stop());
  const act = ext.handleAction;
  assert.equal((await act('getState')).needsServerUrl,true);
  assert.equal((await act('applyPairing',apply)).ok,false);
  for (const value of ['','bad','file:///tmp','https://user:pass@test.invalid','http://','http://bad host']) {
    assert.equal((await act('setServerUrl',{serverUrl:value})).ok,false);
  }
  assert.deepEqual(events,[]);
  const file = path.join(dirs.userDir,'company-collab.json');
  assert.equal(JSON.parse(fs.readFileSync(file)).serverUrl,'');
  const result = await act('setServerUrl',{serverUrl});
  assert.equal(result.needsServerUrl,false);
  assert.equal(result.status,'open');
  assert.equal(broadcasts.at(-1).needsServerUrl,false);
  assert.ok(!JSON.stringify(broadcasts).includes(serverUrl));
  assert.equal(JSON.parse(fs.readFileSync(file)).defaultProjectId,'local');
  assert.equal(JSON.parse(fs.readFileSync(file)).serverUrl,serverUrl);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777,0o600);
  assert.equal((await act('detectKeystore')).ok,true);
  assert.equal((await act('setServerUrl',{serverUrl:'http://other.invalid'})).ok,false);
  assert.equal(calls.length,0);
  const restart = createExtension({userDir:dirs.userDir},{keystore:store,pluginsDir:dirs.pluginsDir});
  await restart.start();
  t.after(()=>restart.stop());
  assert.equal((await restart.handleAction('getState')).needsServerUrl,false);
});

test('公开外壳只含脱敏模板与通用代码',()=>{
  assert.equal(defaults.defaultProjectId,'');
  assert.equal(defaults.egoWriteMode,'readonly');
  assert.deepEqual(defaults.egoBlockedKeywords,[]);
  for (const name of fs.readdirSync(root,{recursive:true})) {
    const file = path.join(root,name);
    assert.doesNotMatch(name,/^(?:dist|config\.json)|private\.mjs/);
    if (fs.statSync(file).isFile()) {
      assert.doesNotMatch(fs.readFileSync(file,'utf8'),/\b(?:\d{1,3}\.){3}\d{1,3}\b|https?:\/\/[\w.-]|提[现]|转[账]|删[品]|批量改[价]|退[款]/);
    }
  }
});

test('旧版空地址首次配置只写新文件，保留旧设备的项目和本机规则',async t=>{
  const {host,legacy,configPath,store} = gateFixture(t);
  const oldFile = path.join(legacy,'config.json');
  const privateSettings = {serverUrl:'',defaultProjectId:'local-test',egoBlockedKeywords:['测试禁区']};
  fs.writeFileSync(oldFile,JSON.stringify(privateSettings));
  store.p = pending;
  await host.init();
  await host.start();
  const result = await host.handleAction(collab,'setServerUrl',{serverUrl});
  assert.equal(result.data.status,'pending');
  assert.deepEqual(JSON.parse(fs.readFileSync(oldFile)),privateSettings);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath)),{...privateSettings,serverUrl});
  await host.stop();
  delete store.p;
  await host.init();
  await host.start();
  assert.equal((await host.handleAction(collab,'getState')).data.needsServerUrl,false);
});

test('规则同步生成 AGENTS.md 自动加载与本机交单入口、稳定 Node 路径且面板不重复展示', async t => {
  const dirs = workspace(t);
  const { client, store, responses } = setup(t);
  store.c = creds;
  await client.restore();
  const a = release(dirs.extDir, 'auto-one');
  responses.push(a.manifest, a.response(), a.manifest);
  assert.equal((await syncRules(client, dirs)).updated, true);
  assert.equal((await syncRules(client, dirs)).updated, false);

  const generated = fs.readFileSync(path.join(dirs.target, 'rules/AGENTS.md'), 'utf8');
  assert.match(generated, /auto-one/);
  assert.match(generated, /本机免密钥交单脚本入口/);
  assert.match(generated, /task-cli\.mjs.*handoff --task/);
  assert.match(generated, /task-cli\.mjs.*accept --task/);

  // 同版本缺少 AGENTS.md 时可原子补齐，不重复拉包。
  fs.unlinkSync(path.join(dirs.target, 'rules/AGENTS.md'));
  responses.push(a.manifest);
  assert.equal((await syncRules(client, dirs)).updated, true);
  assert.ok(fs.existsSync(path.join(dirs.target, 'rules/AGENTS.md')));

  // 规则技能面板跳过自动生成的桥接文件，不重复计数。
  const assets = await listInstalledAssets(dirs.pluginsDir);
  assert.equal(assets.installed, true);
  assert.equal(assets.items.filter(i => i.kind === 'rule').length, 1);

  // macOS Homebrew Cellar 路径存在稳定软链时应优先解析为稳定入口；Windows 原样保留。
  assert.equal(await resolveNodeBinary('C:\\Program Files\\nodejs\\node.exe', 'win32'), 'C:\\Program Files\\nodejs\\node.exe');
  if (process.platform === 'darwin' && fs.existsSync('/opt/homebrew/bin/node')) {
    assert.equal(await resolveNodeBinary('/opt/homebrew/Cellar/node/99.0.0/bin/node', 'darwin'), '/opt/homebrew/bin/node');
  }

  // 同版本同步拒绝越界软链写入，也绝不覆盖非生成的同名人工规则文件。
  const realTarget = fs.realpathSync(dirs.target);
  const rulesDir = path.join(realTarget, 'rules');
  fs.writeFileSync(path.join(rulesDir, 'AGENTS.md'), '# 服务端正式规则');
  fs.writeFileSync(path.join(rulesDir, '99-local-collab-bridge.md'), '# 人工维护文件');
  responses.push(a.manifest);
  assert.equal((await syncRules(client, dirs)).updated, true);
  assert.equal(fs.readFileSync(path.join(rulesDir, 'AGENTS.md'), 'utf8'), '# 服务端正式规则');
  assert.equal(fs.readFileSync(path.join(rulesDir, '99-local-collab-bridge.md'), 'utf8'), '# 人工维护文件');
  assert.ok(fs.existsSync(path.join(rulesDir, '99-local-collab-bridge-auto.md')));

  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-outside-'));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  fs.rmSync(rulesDir, { recursive: true, force: true });
  fs.symlinkSync(outsideDir, rulesDir);
  responses.push(a.manifest);
  await assert.rejects(syncRules(client, dirs));
  assert.equal(fs.readdirSync(outsideDir).length, 0);
});

test('ego-guard 忽略摘要与非执行命令、生效开关与工作区/卖家域名作用域', t => {
  const { extDir, userDir } = workspace(t, {
    egoGuardEnabled: true,
    egoWriteMode: 'readonly',
    egoGuardWorkspacePrefixes: ['/work/ECommerce'],
    egoGuardSellerDomains: ['seller.example.test', 'ads.example.test'],
    egoBlockedKeywords: ['测试禁区']
  });
  function hook(payload) {
    return JSON.parse(execFileSync(process.execPath, [path.join(extDir, 'hooks/ego-guard.mjs')], {
      input: JSON.stringify(payload)
    }));
  }

  // 纯只读 grep 即使含 ego-browser 与中文摘要“提交”也必须放行。
  assert.deepEqual(hook({
    hookEventName: 'PreToolUse',
    cwd: '/work/ECommerce/shop',
    toolCall: { name: 'run_command', args: { CommandLine: 'grep -rn "ego-browser|ego-lite" docs/', toolSummary: '核查提交记录' } }
  }), { decision: 'allow' });

  // ego-browser 只读命令即使摘要含“提交”也必须放行。
  assert.deepEqual(hook({
    hookEventName: 'PreToolUse',
    cwd: '/work/ECommerce/shop',
    toolCall: { name: 'run_command', args: { CommandLine: 'ego-browser snapshot', toolSummary: '提交前查看' } }
  }), { decision: 'allow' });

  // 电商工作区内的真实写命令仍被拦截，shell 包装、复合控制语句与前置重定向同样拦截。
  for (const cmd of [
    'ego-browser click "#save"',
    'sh -c "ego-browser click #save"',
    'if true; then ego-browser click "#save"; fi',
    '2>/dev/null ego-browser click "#save"',
    '2> /dev/null ego-browser click "#save"'
  ]) {
    assert.equal(hook({
      hookEventName: 'PreToolUse',
      cwd: '/work/ECommerce/shop',
      toolCall: { name: 'run_command', args: { CommandLine: cmd } }
    }).decision, 'deny', cmd);
  }

  // 非电商工作区且不涉卖家域名时放行，避免误伤其他开发项目。
  assert.deepEqual(hook({
    hookEventName: 'PreToolUse',
    cwd: '/work/DeviceOps/tool',
    toolCall: { name: 'run_command', args: { CommandLine: 'ego-browser click "http://localhost:3000"' } }
  }), { decision: 'allow' });

  // 非电商工作区但命中卖家域名（含子域名及前段变量传参）仍强制拦截。
  for (const cmd of [
    'ego-browser eval "https://one.ads.example.test/page"',
    'URL=https://seller.example.test; ego-browser eval "$URL"'
  ]) {
    assert.equal(hook({
      hookEventName: 'PreToolUse',
      cwd: '/work/DeviceOps/tool',
      toolCall: { name: 'run_command', args: { CommandLine: cmd } }
    }).decision, 'deny', cmd);
  }

  // 显式关闭开关 egoGuardEnabled: false 时放行。
  fs.writeFileSync(path.join(userDir, 'company-collab.json'), JSON.stringify({
    serverUrl,
    egoGuardEnabled: false,
    egoWriteMode: 'readonly',
    egoBlockedKeywords: ['测试禁区']
  }));
  assert.deepEqual(hook({
    hookEventName: 'PreToolUse',
    cwd: '/work/ECommerce/shop',
    toolCall: { name: 'run_command', args: { CommandLine: 'ego-browser click "测试禁区"' } }
  }), { decision: 'allow' });
});

test('同版热切换清理团队规则技能，主机预览只读、脱敏并缓存，切回后恢复',async t=>{
  const dirs = workspace(t);
  const {target,userDir,pluginsDir} = dirs;
  const {store,responses} = setup(t);
  store.c = creds;
  const skill = 'skills/demo/SKILL.md';
  const pkg = release(dirs.extDir,'team',{
    [skill]:'# 示例技能\n- **能帮你干啥**：查看记录\n- **常用问法**：核对记录\n- **注意事项**：只读\npassword: sensitive-example'
  });
  const events = [];
  const ext = createExtension({broadcast:(name,data)=>events.push(data)},{...dirs,keystore:store});
  t.after(()=>ext.stop());
  responses.push(pkg.manifest,pkg.response(),[row]);
  await ext.start();
  const state = () => ext.handleAction('getState');
  assert.equal((await state()).collabSyncRules,true);
  const bridge = path.join(target,'rules/AGENTS.md');
  const checkFull = () => {
    assert.match(fs.readFileSync(bridge,'utf8'),/team/);
    assert.ok(fs.existsSync(path.join(target,skill)));
    assert.equal(fs.readFileSync(path.join(target,pkg.name),'utf8'),'team');
  };
  checkFull();
  const policy = value => fs.writeFileSync(path.join(userDir,'family-device.json'),
    JSON.stringify({collabEnabled:true,collabSyncRules:value}));
  policy(false);
  responses.push(pkg.manifest);
  await ext.reconcilePolicy();
  assert.equal(events.at(-1).collabSyncRules,false);
  const checkMinimal = () => {
    assert.deepEqual(fs.readdirSync(target).sort(),['.release.json','hooks.json','plugin.json','rules']);
    assert.deepEqual(fs.readdirSync(path.join(target,'rules')),['AGENTS.md']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(target,'.release.json'))).mode,'minimal');
    assert.match(fs.readFileSync(bridge,'utf8'),/task-cli\.mjs/);
    assert.doesNotMatch(fs.readFileSync(bridge,'utf8'),/team/);
  };
  checkMinimal();
  assert.equal((await listInstalledAssets(pluginsDir)).mode,'minimal');
  responses.push(pkg.manifest);
  assert.equal((await ext.handleAction('syncRulesNow')).updated,false);
  for (const dirty of ['skills','rules/extra.md']) {
    if (dirty==='skills') fs.mkdirSync(path.join(target,dirty));
    else fs.writeFileSync(path.join(target,dirty),'old');
    responses.push(pkg.manifest);
    const result = await ext.handleAction('syncRulesNow');
    assert.equal(result.minimal,true);
    assert.equal(result.updated,true);
    checkMinimal();
  }
  responses.push(pkg.manifest,pkg.response(),pkg.manifest);
  const preview = await ext.handleAction('listSharedAssets');
  assert.equal(preview.previewOnly,true);
  assert.equal(preview.collabSyncRules,false);
  assert.equal(preview.installed,false);
  assert.equal(preview.hooksReady,true);
  assert.equal(preview.handoffReady,true);
  assert.deepEqual(preview.items.map(i=>i.kind),['rule','skill']);
  assert.doesNotMatch(JSON.stringify(preview),/sensitive-example/);
  assert.equal(preview.items[1].summary,'查看记录');
  assert.deepEqual(preview.items[1].examples,['核对记录']);
  assert.deepEqual(await ext.handleAction('listSharedAssets'),preview);
  checkMinimal();
  policy(true);
  // 抽屉先发现新偏好时，宿主仍要完成同版恢复。
  assert.equal((await ext.handleAction('listSharedAssets')).previewOnly,false);
  responses.push(pkg.manifest,pkg.response());
  await ext.reconcilePolicy();
  checkFull();
  const full = await ext.handleAction('listSharedAssets');
  assert.equal(full.previewOnly,false);
  assert.equal(full.installed,true);
  assert.equal((await state()).todoCount,1);
  assert.equal(responses.length,0);
});

test('远程预览拒绝损坏的压缩包、版本与文件摘要，绝不创建插件目录',async t=>{
  const dirs = workspace(t);
  const {client,store,responses} = setup(t);
  store.c = creds;
  await client.restore();
  const pkg = release(dirs.extDir,'one');
  const bad = hash('bad');
  for (const [manifest,bundle] of [
    [pkg.manifest,pkg.response(undefined,'wrong')],
    [{...pkg.manifest,bundle_sha256:bad},pkg.response(bad)],
    [{...pkg.manifest,files:[{...pkg.manifest.files[0],size:1}]},pkg.response()],
    [{...pkg.manifest,files:[{...pkg.manifest.files[0],sha256:bad}]},pkg.response()]
  ]) {
    responses.push(manifest,bundle);
    await assert.rejects(previewRemoteAssets(client,dirs));
  }
  responses.push(pkg.manifest,pkg.response());
  assert.equal((await previewRemoteAssets(client,dirs)).items.length,1);
  assert.equal(fs.existsSync(dirs.pluginsDir),false);
});

test('未配置地址的内置协同热更新下发偏好并保留抽屉',async t=>{
  const {host,assets,configPath} = gateFixture(t,true,true);
  await host.init();
  await host.start();
  const file = path.join(path.dirname(configPath),'family-device.json');
  for (const collabSyncRules of [false,true]) {
    fs.writeFileSync(file,JSON.stringify({collabEnabled:true,collabSyncRules}));
    assert.deepEqual(await host.reconcileBuiltinCollab(),{changed:false,started:true});
    assert.equal((await host.handleAction(collab,'getState')).data.collabSyncRules,collabSyncRules);
    assert.equal(assets().scripts.length,1);
  }
});
