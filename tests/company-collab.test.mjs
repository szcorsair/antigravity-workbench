import os from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createKeystore, sanitizeError } from '../core/collab/lib/hw-keystore.mjs';
import { createCollabClient } from '../core/collab/lib/collab-client.mjs';
import { runCollabCli } from '../core/collab/scripts/collab-cli.mjs';
import { buildAutoLoadRule, previewRemoteAssets, syncRules, listInstalledAssets, resolveNodeBinary } from '../core/collab/lib/rules-sync.mjs';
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
  assert.deepEqual(calls.at(-2).body,{note_kind:'handoff',content:'待验收：核对完毕'});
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
    assert.doesNotMatch(fs.readFileSync(bridge,'utf8'),/team|collab-cli|amm_area/);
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

test('取数接口按路由鉴权、超时分层、拒绝越界参数，任务列表支持完整筛选',async t=>{
  const {client,store,calls,responses} = setup(t);
  store.c = creds;
  await client.restore();
  const times = [];
  t.mock.method(AbortSignal,'timeout',ms=>{times.push(ms);return new AbortController().signal;});
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  const sha = hash(png);
  responses.push({}, {}, {}, {}, {}, {}, {}, {}, {}, {},new Response(png,{headers:{'Content-Type':'image/png'}}),[]);
  await client.getMemory({shop_code:'A B',item_id:123456789012,days:90,limit:100});
  await client.queryReadonly({sql:'select 1',limit:500});
  await client.diagnose({shops:['a'],layer:1});
  await client.getDiagnose('A_b-1');
  await client.liveQuery({shop:'s',module:'amm_area'});
  await client.liveQuery({shop:'all',module:'sycm'});
  await client.liveQuery({shop:'all',module:'orders',timeout_sec:120});
  await client.liveQuery({shop:'all',module:'orders',timeout_sec:15});
  await client.diagnose({},{timeoutMs:1});
  await client.liveQuery({shop:'s',module:'items'},{timeoutMs:999999});
  assert.deepEqual(await client.getMedia('chat',sha),{buffer:png,contentType:'image/png'});
  await client.listTasks({status:'open',entry_kind:'change',owner_code:'a',shop_code:'b',item_id:12,q:'a+b',include_archived:true,limit:5});
  assert.deepEqual(times,[20000,30000,240000,30000,105000,200000,320000,180000,1000,360000,45000,15000]);
  assert.deepEqual(calls.map(c=>c.method+' '+c.endpoint),[
    'GET memory?shop_code=A+B&item_id=123456789012&days=90&limit=100','POST query/readonly','POST diagnose',
    'GET diagnose/A_b-1',...Array(4).fill('POST live/query'),'POST diagnose','POST live/query','GET media/chat/'+sha,
    'GET tasks?status=open&entry_kind=change&owner_code=a&shop_code=b&item_id=12&q=a%2Bb&include_archived=true&limit=5']);
  assert.deepEqual(calls[1].body,{db:'main',sql:'select 1',limit:500});
  for (const {headers} of calls) {
    assert.deepEqual(['collab-key','device-id','device-secret','device-fingerprint'].map(k=>headers['x-'+k]),
      [creds.collab_key,creds.device_id,creds.device_secret,device.fingerprint]);
  }
  for (const bad of [{shop_code:' '},{shop_code:'x'.repeat(65)},{days:91},{limit:101},{item_id:0},{days:2.1}])
    assert.throws(()=>client.getMemory(bad));
  for (const bad of [{db:'other',sql:'x'},{sql:' '},{sql:'x',limit:501}]) assert.throws(()=>client.queryReadonly(bad));
  for (const k of ['role','member_code','conn_mod','other']) assert.throws(()=>client.diagnose({[k]:null}));
  for (const bad of ['../x','x'.repeat(65),'']) assert.throws(()=>client.getDiagnose(bad));
  for (const bad of [[],null,{shop:' ',module:'items'},{shop:'s',module:'x'},{shop:'s',module:'orders',timeout_sec:121}])
    assert.throws(()=>client.liveQuery(bad));
  assert.throws(()=>client.getMedia('other',sha));
  assert.throws(()=>client.getMedia('chat',sha.toUpperCase()));
  assert.equal(calls.length,12);
});

test('嵌套 JSON、SQL 列、真实凭据编码与业务错误脱敏，业务拒绝不撤销绑定',async t=>{
  const {client,store,responses} = setup(t);
  store.c = {...creds,collab_key:'mock-key+/='};
  store.p = pending;
  await client.restore();
  const keep = {run_id:'1b'.repeat(16),sha256:hash('image'),item_id:123456789012,plan:'001235',
    order:'123456789012345678',date:'2026-12-30',report_md:'主力单品转化下降，建议查看计划',sql:'SELECT item_id, task_id FROM tasks'};
  const encoded = Buffer.from(store.c.collab_key).toString('base64');
  const leak = [store.c.collab_key,encodeURIComponent(store.c.collab_key),encoded,creds.device_secret,
    pending.claim_token,device.fingerprint,'Bearer hideMe123456','password=hideMe','X-DC-Live-Token: hideMe',
    'sk-proj-hideMe1234567890123456','ghp_hideMe1234567890123456','github_pat_hideMe1234567890123456','xoxb-hideMe1234','Authorization: Basic hideMe','Cookie: hideMe'];
  responses.push({keep,nested:[{...store.c,claim_token:'hideMe',pairing_code:'001234',leak}],
    columns:['password','item_id'],rows:[['hideMe',12]]});
  const data = await client.me();
  assert.deepEqual(data.keep,keep);
  const inline = client.sanitizePayload('password=hideMe 计划 123456，订单 123456789012345678，Bearer hideMe123456 诊断正常');
  assert.doesNotMatch(inline,/hideMe|password|Bearer/);
  assert.match(inline,/计划 123456，订单 123456789012345678，.*诊断正常/);
  assert.deepEqual(data.columns,['【已脱敏】','item_id']);
  assert.deepEqual(data.rows,[['【已脱敏】',12]]);
  noLeak(data);
  assert.doesNotMatch(JSON.stringify(data),/hideMe|Bearer|password|Authorization|Cookie|a{64}/i);
  assert.ok(!JSON.stringify(data).includes(encoded));
  for (const [status,code] of [[403,'FORBIDDEN_FINANCE_LIVE'],[429,'RATE_LIMITED'],[429,'BUSY_COLLECTION'],[503,'RISK_BLOCKED']]) {
    responses.push(Response.json({code,error:leak.join('\n'),retry_after_sec:7,extra:'hideMe'},{status}));
    await assert.rejects(client.liveQuery({shop:'s',module:'amm_balance'}),err=>{
      assert.equal(err.message,sanitizeError());
      assert.equal(err.status,status);
      assert.equal(err.serverCode,code);
      assert.equal(err.retryAfterSec,7);
      assert.ok(err.serverError.length <= 200);
      noLeak(err);
      assert.doesNotMatch(JSON.stringify(err),/hideMe|a{64}/);
      return true;
    });
    assert.equal(client.state().bound,true);
  }
  responses.push(Response.json({code:'DENIED',error:'x'.repeat(65536)},{status:403}),
    Object.assign(Error('mock-secret'),{name:'TimeoutError'}));
  await assert.rejects(client.queryReadonly({sql:'select 1'}),err=>err.status===403 && !err.serverCode);
  await assert.rejects(client.getMemory(),{code:'CLIENT_TIMEOUT',message:sanitizeError()});
});

function cliFixture(t) {
  const {userDir} = workspace(t);
  const {store,calls,responses} = setup(t);
  store.c = creds;
  async function run(argv,expected=0,stdin='') {
    let out='',err='';
    const exit = await runCollabCli(argv,{config:{...defaults,serverUrl},keystore:store,tmpdir:userDir,stdin,
      stdout:{write:v=>{out+=v;}},stderr:{write:v=>{err+=v;}}});
    noLeak([out,err]);
    assert.doesNotMatch(out+err,/hideMe|a{64}|Bearer|Error:|\n +at /);
    assert.equal(exit,expected,err);
    assert.equal(exit ? out : err,'');
    const result = JSON.parse(out || err);
    assert.equal(result.ok,!exit);
    return result;
  }
  return {run,userDir,calls,responses};
}

test('CLI 身份、共享现状、三种 SQL 来源、诊断格式和盘中参数合并',async t=>{
  const {run,userDir,calls,responses} = cliFixture(t);
  const sql = "select '中文' as name";
  const query = {db:'chat',row_count:1,columns:['name'],rows:[['中文']]};
  const report = {run_id:'ab'.repeat(16),report_json:{title:'底稿',password:'hideMe',nested:[creds.device_secret]},
    report_md:'诊断正文',role_view:'ops_b',redaction_verified:true,created_at:'2026-12-31'};
  responses.push({...creds,role:'ops_b',extra:'hideMe'},{items:[1]},query,query,query,report,report,report,{items:[2]});
  assert.deepEqual(await run(['me']),{ok:true,role:'ops_b',device_id:'device1',member_code:'ops_b'});
  assert.deepEqual((await run(['memory','--shop','s','--item','12','--days','7','--limit','2'])).items,[1]);
  assert.equal(calls.at(-1).endpoint,'memory?shop_code=s&item_id=12&days=7&limit=2');
  const file = path.join(userDir,'q.sql');
  fs.writeFileSync(file,sql);
  for (const flags of [['--sql',sql],['--sql','-'],['--sql-file',file]]) {
    assert.deepEqual(await run(['query','--db','chat',...flags,'--limit','2'],0,sql),{ok:true,...query});
    assert.deepEqual(calls.at(-1).body,{db:'chat',sql,limit:2});
  }
  const md = await run(['diagnose','--json','{"layer":1,"scope":"shop"}','--layer','2','--shops','a,b','--deep-items','123,456']);
  assert.deepEqual(calls.at(-1).body,{scope:'shop',layer:2,shops:['a','b'],deep_items:'123,456'});
  assert.equal(md.report_md,report.report_md);
  assert.equal(md.report_json,undefined);
  assert.equal(md.report_json_path,path.join(userDir,'ag-collab-cache','diagnose-'+report.run_id+'.json'));
  const saved = fs.readFileSync(md.report_json_path,'utf8');
  noLeak(saved);
  assert.doesNotMatch(saved,/hideMe/);
  assert.equal(JSON.parse(saved).title,'底稿');
  checkPrivate(md.report_json_path);
  for (const format of ['json','full']) {
    const data = await run(['diagnose',...(format==='full'?['get']:[]),'--run-id',report.run_id,'--format',format]);
    assert.equal(calls.at(-1).endpoint,'diagnose/'+report.run_id);
    assert.deepEqual(data.report_json,JSON.parse(saved));
    assert.equal(data.report_md,format==='full'?report.report_md:undefined);
  }
  await run(['live','--json','{"shop":"s","module":"orders","status":"open"}','--shop','all','--module','amm_area',
    '--campaign','123,456','--sections','a,b','--max-pages','2','--only-spent','--min-bid','1.2','--timeout','120']);
  assert.deepEqual(calls.at(-1).body,{shop:'all',module:'amm_area',status:'open',campaign:['123','456'],
    sections:['a','b'],max_pages:2,only_spent:true,min_bid:1.2,timeout_sec:120});
});
function checkPrivate(file) {
  if (process.platform === 'win32') return;
  assert.equal(fs.statSync(file).mode & 0o777,0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777,0o700);
}

test('CLI 看图验证类型、摘要、私有权限与缓存复用，损坏后重新校验',async t=>{
  const {run,calls,responses,userDir} = cliFixture(t);
  // 1x1 GIF89a，图像描述符前插入合法注释块。
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');
  const withComment = value => Buffer.concat([gif.subarray(0,19),Buffer.from([0x21,0xfe,Buffer.byteLength(value)]),
    Buffer.from(value),Buffer.from([0]),gif.subarray(19)]);
  const bytes = withComment('XMP Basic model SK-01 token=metadata');
  const sha = hash(bytes);
  const image = (mime,data=bytes)=>new Response(data,{headers:{'Content-Type':mime}});
  responses.push(image('text/html'),image('image/gif',gif),image('IMAGE/GIF ; charset=binary'),image('image/gif'));
  const args = ['media','item',sha];
  await run(args,1);
  await run(args,1);
  assert.equal(calls.length,2);
  assert.deepEqual(fs.readdirSync(path.join(userDir,'ag-collab-media/item')),[]);
  const data = await run(args);
  assert.deepEqual(data,{ok:true,kind:'item',sha256:sha,bytes:bytes.length,content_type:'image/gif',
    path:path.join(userDir,'ag-collab-media/item',sha+'.gif')});
  checkPrivate(data.path);
  assert.deepEqual(await run(['media','--kind','item','--sha256',sha]),data);
  assert.equal(calls.length,3);
  fs.writeFileSync(data.path,'bad');
  await run(args);
  assert.deepEqual(fs.readFileSync(data.path),bytes);
  assert.equal(calls.length,4);
  for (const raw of [withComment(creds.device_secret),withComment(device.fingerprint),
    'Bearer hideMe123456','<html>错误页</html>','{"error":"bad"}']) {
    responses.push(image('image/gif',raw));
    await run(['media','chat',hash(raw)],1);
  }
  assert.deepEqual(fs.readdirSync(path.join(userDir,'ag-collab-media/chat')),[]);
});

test('CLI 任务列表、改动、详情、查重、创建、更新、交单、验收与备注',async t=>{
  const {run,calls,responses} = cliFixture(t);
  const task = (...args)=>run(['tasks',...args]);
  responses.push([row],[],{...row,notes:[1],audits:[2]}, {},row,row,{},row,row,{});
  assert.deepEqual((await task('list','--kind','task','--owner','m','--q','q','--include-archived')).tasks,[row]);
  await task('changes','--shop','s','--item','12','--limit','3');
  const detail = await task('get','--task','T');
  assert.deepEqual([detail.notes,detail.audits],[[1],[2]]);
  await task('check-duplicate','--title','标题','--days','30','--limit','10');
  await task('create','--kind','change','--owner','m','--title','标题','--before-json','{"a":1}',
    '--json','{"summary":"说明"}','--dedup-checked','--force-create');
  await task('update','--task','T','--after-json','{"a":2}','--status','done');
  await task('handoff','--task','T','--summary','完成');
  await task('accept','--task','T','--reason','核验通过');
  await task('note','--task','T','--content','说明','--kind','remark');
  assert.deepEqual(calls.map(c=>c.endpoint),['tasks?entry_kind=task&owner_code=m&q=q&include_archived=true',
    'tasks?entry_kind=change&shop_code=s&item_id=12&limit=3','tasks/T','tasks/check-duplicate',
    'tasks','tasks/T','tasks/T/notes','tasks/T','tasks/T/archive','tasks/T/notes']);
  assert.deepEqual(calls.slice(3).map(c=>c.body),[{title:'标题',days:30,limit:10},
    {entry_kind:'change',owner_code:'m',title:'标题',before_snapshot:{a:1},summary:'说明',dedup_checked:true,force_create:true},
    {after_snapshot:{a:2},status:'done'},{note_kind:'handoff',content:'待验收：完成'},
    {status:defaults.handoffStatus},{reason:'核验通过'},{note_kind:'remark',content:'说明'}]);
});

test('CLI 错误按参数和运行失败区分退出码，拒绝地址覆盖和凭据回显',async t=>{
  const {run,responses,calls} = cliFixture(t);
  for (const args of [['me','--server-url',serverUrl],['me','--user-dir','x'],['query','--sql','-','--sql-file','a'],
    ['memory','--days','91'],['diagnose','--json','{"role":"boss"}'],['diagnose','get'],['live','--json','[]'],
    ['media','item','bad'],['tasks','handoff','--task','T','--summary','mock-secret'],['tasks','handoff','--task','T']])
    await run(args,2);
  assert.equal(calls.length,0);
  for (const status of [400,403,404,429,503]) {
    responses.push(Response.json({code:'BUSY_COLLECTION',error:'等待 mock-key Bearer hideMe123456',retry_after_sec:10},{status}));
    const error = await run(['memory'],1);
    assert.equal(error.status,status);
    assert.equal(error.code,'BUSY_COLLECTION');
    assert.equal(error.retry_after_sec,10);
  }
  responses.push(Object.assign(Error('hideMe'),{name:'AbortError'}),Error('mock-secret'));
  assert.equal((await run(['me'],1)).code,'CLIENT_TIMEOUT');
  await run(['me'],1);
});

test('双平台协同入口按安装情况生成，不下发模式只保留交单，同版升级原子刷新',async t=>{
  const dirs = workspace(t);
  const {client,store,responses,calls} = setup(t);
  store.c = creds;
  await client.restore();
  const pkg = release(dirs.extDir,'bridge');
  const script = path.join(dirs.extDir,'scripts/collab-cli.mjs');
  fs.renameSync(script,script+'.old');
  responses.push(pkg.manifest,pkg.response(),pkg.manifest,pkg.manifest);
  await syncRules(client,dirs);
  const file = path.join(dirs.target,'rules/AGENTS.md');
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/collab-cli/);
  const original = fs.statSync(file).ino;
  fs.renameSync(script+'.old',script);
  assert.equal((await syncRules(client,dirs)).updated,true);
  assert.notEqual(fs.statSync(file).ino,original);
  assert.match(fs.readFileSync(file,'utf8'),/collab-cli/);
  assert.equal((await syncRules(client,dirs)).updated,false);
  assert.equal(calls.filter(c=>c.endpoint.includes('bundle')).length,1);
  const real = fs.realpathSync(dirs.target);
  for (const platform of ['darwin','win32']) {
    const node = platform==='win32' ? 'C:\\Program Files\\node.exe' : '/opt/homebrew/bin/node';
    const {content} = await buildAutoLoadRule(real,dirs.extDir,node,{platform});
    for (const term of ['task-cli.mjs','collab-cli.mjs',' me','memory','query','diagnose --run-id','amm_area',
      'media','tasks','check-duplicate','BUSY_COLLECTION','RATE_LIMITED','RISK_BLOCKED']) assert.ok(content.includes(term),term);
    if (platform==='win32') assert.ok(content.includes('& "'+node+'" "'+script+'" me'));
    const minimal = await buildAutoLoadRule(real,dirs.extDir,node,{platform,minimal:true});
    for (const term of ['--sql "<SELECT ...>"','--sql -','--sql-file <文件>','单条操作需传']) assert.ok(content.includes(term));
    if (platform === 'win32') {
      for (const rule of [minimal.content,content]) {
        assert.ok(rule.includes('& "'+node+'" "'+path.join(dirs.extDir,'scripts/task-cli.mjs')+'" handoff'));
        assert.match(rule,/PowerShell 保留开头 &，cmd 去掉 &/);
      }
    }
    assert.match(minimal.content,/task-cli/);
    assert.match(minimal.content,/task-cli\.mjs['"]? change --shop/);
    assert.match(content,/task-cli\.mjs['"]? change --shop/);
    assert.doesNotMatch(minimal.content,/collab-cli|bridge|amm_area/);
  }
});

test('诊断商品串、店码限定、盘中 SKU 布尔值和查库行数遵循服务端协议',async t=>{
  const {run,calls,responses} = cliFixture(t);
  const args = ['diagnose','--format','json'];
  const report = {run_id:'r1',report_json:{}};
  responses.push(report,report,{}, {},{columns:['n'],rows:[[1],[2]]},{columns:['n'],rows:[[1]],row_count:20});
  await run([...args,'--items','589210893246, 123456','--deep-items','jcd/589210893246']);
  assert.deepEqual(calls.at(-1).body,{items:'589210893246,123456',deep_items:'jcd/589210893246'});
  const json = {items:'589210893246',deep_items:'shop_1-a/589210893246,123456',shops:['shop_1-a']};
  await run([...args,'--json',JSON.stringify(json)]);
  assert.deepEqual(calls.at(-1).body,json);
  const live = ['live','--shop','jcd','--module','items','--item','589210893246'];
  await run([...live,'--sku']);
  assert.deepEqual(calls.at(-1).body,{shop:'jcd',module:'items',item:'589210893246',sku:true});
  await run([...live,'--json','{"sku":false}']);
  assert.equal(calls.at(-1).body.sku,false);
  assert.equal((await run(['query','--sql','select n from t'])).row_count,2);
  assert.equal((await run(['query','--sql','select n from t'])).row_count,20);
  for (const bad of [{items:[1]},{deep_items:[1]},{items:123},{items:'jcd/1'},{items:'0'},
    {shops:'jcd'},{deep_items:'JCD/123'},{deep_items:'jcd/0'},{deep_items:'123,,456'}])
    await run([...args,'--json',JSON.stringify(bad)],2);
  await run([...live,'--json','{"sku":"true"}'],2);
  assert.equal(calls.length,6);
});

test('创建和更新支持证据、审批决策、锁定和全部可编辑的快照关联字段',async t=>{
  const {run,calls,responses}=cliFixture(t);
  const create=['tasks','create','--kind','task','--title','核对','--owner','m'];
  const update=['tasks','update','--task','T'];
  const common=['--shop','jcd','--item','589210893246','--campaign','123456','--before-json','{"count":1}',
    '--evidence-refs-json','["r1","r2"]','--due-date','2026-12-31','--boss-decision','通过','--boss-locked'];
  const expected={shop_code:'jcd',item_id:589210893246,campaign_id:'123456',before_snapshot:{count:1},
    evidence_refs:['r1','r2'],due_date:'2026-12-31',boss_decision:'通过',boss_locked:true};
  for (const args of [create,update]) {
    const base=args===create?{entry_kind:'task',title:'核对',owner_code:'m'}:{};
    responses.push(row,row);
    await run([...args,...common]);
    assert.deepEqual(calls.at(-1).body,{...base,...expected});
    const json={...expected,boss_locked:false};
    await run([...args,'--json',JSON.stringify(json)]);
    assert.deepEqual(calls.at(-1).body,{...base,...json});
    await run([...args,'--evidence-refs-json','{}'],2);
    await run([...args,'--json','{"evidence_refs":"r1"}'],2);
    await run([...args,'--json','{"boss_locked":1}'],2);
  }
  assert.equal(calls.length,4);
});

test('四种账本写入 403 保持绑定，读接口 403 仍撤销',async t=>{
  const {client,store,responses}=setup(t);
  store.c=creds;
  await client.restore();
  const denied=()=>Response.json({code:'FORBIDDEN'},{status:403});
  for (const write of [()=>client.createTask(row),()=>client.updateTask('T',{}),
    ()=>client.addNote('T',{}),()=>client.archiveTask('T')]) {
    responses.push(denied());
    await assert.rejects(write(),{status:403,serverCode:'FORBIDDEN'});
    assert.equal(client.state().status,'bound');
  }
  for (const read of [()=>client.me(),()=>client.getRulesManifest(),()=>client.getRulesBundle(),
    ()=>client.listTasks(),()=>client.getTask('T'),()=>client.checkDuplicate({})]) {
    await client.restore();
    responses.push(denied());
    await assert.rejects(read(),{status:403});
    assert.equal(client.state().status,'revoked');
  }
});

const handoffText = '索科泰 SK-01 Basic 款双Type-C快充线，Oreo Cookie & Game Token 礼盒，202612 run_id '+
  'ab'.repeat(16)+' sha256 '+hash('商品');
test('脱敏保留型号、普通英文和业务编号，交单和备注拒绝真实凭据及显式赋值',async t=>{
  const {run,calls,responses}=cliFixture(t);
  const client=createCollabClient({serverUrl,keystore:{}});
  const words='token secret cookie password authorization';
  assert.equal(client.sanitizePayload(words),words);
  assert.equal(client.sanitizePayload(handoffText),handoffText);
  for (const key of ['collab_key','device_secret','device_fingerprint','claim_token','pairing_code',
    'x-collab-key','x-device-secret','x-device-fingerprint','x-claim-token','x-dc-live-token',
    'x-device-id','x-pairing-id','proxy-authorization']) assert.notEqual(client.sanitizePayload(key),key);
  responses.push({},row,{});
  for (const [cmd,flag] of [['handoff','--summary'],['note','--content']]) {
    const args=['tasks',cmd,'--task','T',flag];
    await run([...args,handoffText]);
    assert.equal(calls[cmd==='handoff'?0:2].body.content,(cmd==='handoff'?'待验收：':'')+handoffText);
    for (const bad of [creds.collab_key,creds.device_secret,'Bearer eyJ123456789','Basic '+'z'.repeat(16),
      'Token '+'z'.repeat(16),'sk-proj-'+'x'.repeat(20),'password=xxx','api_key: xxx','token=xxx',
      'secret=xxx','authorization: xxx','set-cookie: session=xxx']) await run([...args,bad],2);
  }
  assert.equal(calls.length,3);
});

test('旧 task-cli 的交单和备注保留业务标识，敏感参数退出 2',t=>{
  const {extDir}=workspace(t);
  // 仅替换隔离副本中的密钥库和网络，直接运行原脚本。
  const vault=path.join(extDir,'lib/hw-keystore.mjs');
  fs.renameSync(vault,vault+'.real.mjs');
  fs.writeFileSync(vault,[
    "export {sanitizeError,validCredentials,validPending} from './hw-keystore.mjs.real.mjs';",
    'export const createKeystore=()=>({loadCredentials:async()=>('+JSON.stringify(creds)+'),',
    'loadPendingPairing:async()=>null,deviceInfo:async()=>('+JSON.stringify(device)+')});',
    'globalThis.fetch=async(url,opts)=>{',
    'if (url.pathname.endsWith("/notes")) {',
    '  const body=JSON.parse(opts.body);',
    '  const expected=(body.note_kind==="handoff"?"待验收：":"")+'+JSON.stringify(handoffText)+';',
    '  if (body.content!==expected) throw Error();',
    '}',
    'return Response.json({});};'
  ].join('\n'));
  for (const [cmd,flag] of [['handoff','--summary'],['note','--content']]) {
    const invoke=value=>spawnSync(process.execPath,[path.join(extDir,'scripts/task-cli.mjs'),cmd,'--task','T',flag,value],{encoding:'utf8'});
    const good=invoke(handoffText);
    assert.equal(good.status,0,good.stderr);
    assert.equal(JSON.parse(good.stdout).action,cmd);
    for (const bad of [creds.device_secret,'password=xxx','Bearer eyJabcdefgh']) {
      const result=invoke(bad);
      assert.equal(result.status,2);
      assert.equal(result.stdout,'');
      assert.ok(!result.stderr.includes(bad));
    }
  }
});

test('图片文件头与规范化 MIME 必须一致，五种格式均按声明校验',async t=>{
  const {client,store,responses}=setup(t);
  store.c=creds;
  await client.restore();
  for (const [type,head] of [['jpeg','ffd8ff'],['png','89504e470d0a1a0a'],['gif','474946383761'],
    ['gif','474946383961'],['webp','524946460400000057454250'],['avif','000000186674797061766966']]) {
    const bytes=Buffer.from(head,'hex');
    const mime='image/'+type;
    responses.push(new Response(bytes,{headers:{'Content-Type':mime.toUpperCase()+'; charset=binary'}}),
      new Response(bytes,{headers:{'Content-Type':type==='gif'?'image/png':'image/gif'}}));
    assert.deepEqual(await client.getMedia('item',hash(bytes)),{buffer:bytes,contentType:mime});
    await assert.rejects(client.getMedia('item',hash(bytes)),{message:sanitizeError()});
  }
});

test('验收摘要兼容剥离新前缀与历史旧称谓前缀，且客户端协同目录零残留',async t=>{
  const dirs = workspace(t);
  const {store,responses} = setup(t);
  store.c = { ...creds, member_code:'boss' };
  const pkg = release(dirs.extDir,'compat');
  const ext = createExtension({ broadcast:()=>{} },{ ...dirs, keystore:store });
  t.mock.method(globalThis,'setInterval',()=>({ unref(){ return this; } }));
  t.mock.method(globalThis,'clearInterval',()=>{});
  const doneRows = [
    { ...row, task_id:'T-NEW', title:'新单', status:'done' },
    { ...row, task_id:'T-OLD-1', title:'旧单1', status:'done' },
    { ...row, task_id:'T-OLD-2', title:'旧单2', status:'done' }
  ];
  const oldPrefixA = '\u5f85\u8001\u677f\u9a8c\u6536\uff1a';
  const oldPrefixB = '\u5f85\u5408\u4f19\u4eba\u9a8c\u6536: ';
  responses.push(
    pkg.manifest, pkg.response(),
    [], doneRows,
    { ...doneRows[0], notes:[{ note_kind:'handoff', content:'待验收：新单核对完毕' }] },
    { ...doneRows[1], notes:[{ note_kind:'handoff', content:oldPrefixA + '老单核对完毕' }] },
    { ...doneRows[2], notes:[{ note_kind:'handoff', content:oldPrefixB + '历史老单已改' }] }
  );
  await ext.start();
  t.after(()=>ext.stop());
  const state = await ext.handleAction('getState');
  assert.deepEqual(
    state.reviewTasks.map(item => [item.taskId, item.handoffSummary]),
    [
      ['T-NEW', '新单核对完毕'],
      ['T-OLD-1', '老单核对完毕'],
      ['T-OLD-2', '历史老单已改']
    ]
  );
  const forbidden = new RegExp('\u8001\u677f|\u5408\u4f19\u4eba');
  const collabRoot = new URL('../core/collab/', import.meta.url);
  const scan = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes:true })) {
      const next = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
      if (entry.isDirectory()) scan(next);
      else assert.doesNotMatch(fs.readFileSync(next, 'utf8'), forbidden, next.pathname);
    }
  };
  scan(collabRoot);
});

test('task-cli change 自带查重与脱敏校验，仅允许新增变动留痕', t => {
  const { extDir } = workspace(t);
  const vault = path.join(extDir, 'lib/hw-keystore.mjs');
  const logFile = path.join(extDir, 'requests.json');
  fs.renameSync(vault, vault + '.real.mjs');
  fs.writeFileSync(vault, [
    "import fs from 'node:fs';",
    "export {sanitizeError,validCredentials,validPending} from './hw-keystore.mjs.real.mjs';",
    'export const createKeystore=()=>({loadCredentials:async()=>(' + JSON.stringify(creds) + '),',
    'loadPendingPairing:async()=>null,deviceInfo:async()=>(' + JSON.stringify(device) + ')});',
    'const log = (item) => {',
    '  const cur = fs.existsSync(' + JSON.stringify(logFile) + ') ? JSON.parse(fs.readFileSync(' + JSON.stringify(logFile) + ',"utf8")) : [];',
    '  cur.push(item);',
    '  fs.writeFileSync(' + JSON.stringify(logFile) + ', JSON.stringify(cur));',
    '};',
    'globalThis.fetch=async(url,opts)=>{',
    '  const body = opts?.body ? JSON.parse(opts.body) : null;',
    '  log({ method: opts?.method || "GET", path: url.pathname, body });',
    '  if (url.pathname.endsWith("/tasks/check-duplicate")) {',
    '    if (body.title.includes("重复标题")) return Response.json([{ task_id:"C-20261231-DUP001", title: body.title, shop_code: body.shop_code || null, item_id: body.item_id || null }]);',
    '    if (body.title.includes("相似提示")) return Response.json([{ task_id:"C-20261231-SIM001", title: "另一条相似记录", shop_code: body.shop_code || null, item_id: null }]);',
    '    return Response.json([]);',
    '  }',
    '  if (url.pathname.endsWith("/tasks")) {',
    '    return Response.json({ created: true, task_id: "C-20261231-NEW001", entry_kind: body.entry_kind, shop_code: body.shop_code ?? null, title: body.title, status: "open" });',
    '  }',
    '  return Response.json({});',
    '};'
  ].join('\n'));

  const runChange = (args) => spawnSync(
    process.execPath,
    [path.join(extDir, 'scripts/task-cli.mjs'), 'change', ...args],
    { encoding: 'utf8' }
  );

  // 正常新增：先查重再建单，固定 entry_kind='change'，允许合法业务文案含 Ego-lite 与控点击。
  const ok = runChange([
    '--shop', 'jcd',
    '--title', '锦川达·相似提示控点击删款留痕',
    '--summary', '经 Ego-lite 核验，控点击计划删款留痕',
    '--detail', '保留 32 款在投',
    '--item', '737852205626',
    '--campaign', '86230814371',
    '--before-json', '{"active":11}',
    '--after-json', '{"active":10}',
    '--evidence-refs-json', '["shot1.png"]',
    '--due-date', '2027-01-04'
  ]);
  assert.equal(ok.status, 0, ok.stderr);
  const out = JSON.parse(ok.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.action, 'change');
  assert.equal(out.task_id, 'C-20261231-NEW001');
  assert.equal(out.similar_count, 1);

  const reqs = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.equal(reqs.length, 2);
  assert.equal(reqs[0].path, '/api/collab/v1/tasks/check-duplicate');
  assert.equal(reqs[1].path, '/api/collab/v1/tasks');
  assert.equal(reqs[1].method, 'POST');
  assert.equal(reqs[1].body.entry_kind, 'change');
  assert.equal(reqs[1].body.shop_code, 'jcd');
  assert.equal(reqs[1].body.item_id, 737852205626);
  assert.equal(reqs[1].body.campaign_id, 86230814371);

  // 查重命中同标题：拦截不建单。
  const dup = runChange(['--shop', 'jcd', '--title', '重复标题测试', '--summary', '普通改动摘要']);
  assert.equal(dup.status, 2);
  assert.equal(dup.stdout, '');
  assert.equal(JSON.parse(dup.stderr).duplicate, true);
  assert.equal(JSON.parse(fs.readFileSync(logFile, 'utf8')).length, 3);

  // 脱敏校验：拦截财务敏感词、未脱敏手机号、全角冒号凭据、设备指纹、超长不安全整数、非法参数且严禁回显密钥（不发任何网络请求）。
  const beforeCount = JSON.parse(fs.readFileSync(logFile, 'utf8')).length;
  for (const badArgs of [
    ['--shop', 'jcd', '--title', '测试', '--summary', '商品采购成本降了 2 元'],
    ['--shop', 'jcd', '--title', '测试', '--summary', '预计毛利提升'],
    ['--shop', 'jcd', '--title', '测试', '--summary', '控点击正常', '--before-json', '{"gross_profit":100}'],
    ['--shop', 'jcd', '--title', '测试', '--summary', '控点击正常', '--before-json', '{"order_id":123456789012345678}'],
    ['--shop', 'jcd', '--title', '测试', '--summary', '控点击正常', '--after-json', '{"order_id":123456789012345678}'],
    ['--shop', 'jcd', '--title', '测试', '--summary', '联系买家 13812345678 核实'],
    ['--shop', 'jcd', '--title', '测试', '--summary', creds.device_secret],
    ['--shop', 'jcd', '--title', '测试', '--summary', 'password：demo-only'],
    ['--shop', 'jcd', '--title', '测试', '--summary', '正常', '--detail', 'api_key：demo-only'],
    ['--shop', 'jcd', '--title', '测试', '--summary', device.fingerprint],
    ['--shop', 'jcd', '--title', '测试', '--summary=' + creds.device_secret],
    ['--shop', 'jcd', '--title', '测试', '--summary', 'ok', '--force-create'],
    ['--shop', 'jcd', '--title', '测试', '--summary', 'ok', '--task', 'C-1']
  ]) {
    const res = runChange(badArgs);
    assert.equal(res.status, 2, JSON.stringify(badArgs));
    assert.equal(res.stdout, '');
    assert.ok(!res.stderr.includes(creds.device_secret), 'stderr 不得回显密钥');
    assert.ok(!res.stderr.includes(device.fingerprint), 'stderr 不得回显设备指纹');
  }
  assert.equal(JSON.parse(fs.readFileSync(logFile, 'utf8')).length, beforeCount);
});

test('ego-guard 仅精确放行本机 task-cli change，串联/注入/后台写操作一律维持拦截', t => {
  const { extDir } = workspace(t, {
    egoGuardEnabled: true,
    egoWriteMode: 'readonly',
    egoGuardWorkspacePrefixes: ['/work/ECommerce'],
    egoGuardSellerDomains: ['myseller.taobao.com'],
    egoBlockedKeywords: ['资金', '退款', '删品']
  });
  const taskCli = path.join(extDir, 'scripts/task-cli.mjs');
  const collabCli = path.join(extDir, 'scripts/collab-cli.mjs');
  const hook = (cmd) => JSON.parse(execFileSync(process.execPath, [path.join(extDir, 'hooks/ego-guard.mjs')], {
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      cwd: '/work/ECommerce/shop',
      toolCall: { name: 'run_command', args: { CommandLine: cmd } }
    })
  }));

  // 唯一绿灯：直接调用官方 task-cli.mjs change，即使正文含 Ego-lite、控点击、退款、POST 也放行。
  assert.deepEqual(
    hook(`'${process.execPath}' '${taskCli}' change --shop jcd --title '暂停B组（保留A组控点击）' --summary '经 Ego-lite 代操完成，后续盯退款与点击变化，不走 POST 改后台'`),
    { decision: 'allow' }
  );

  // 所有绕过尝试、串联命令、环境变量注入、node 标志、非 change 子命令、其他脚本与真实后台操作一律继续拦截。
  for (const blocked of [
    `'${process.execPath}' '${taskCli}' change --title 't' --summary 'Ego-lite 点击' && ego-lite click '#save'`,
    `'${process.execPath}' '${taskCli}' change --title 't' --summary "$(ego-lite click '#save')"`,
    `'${process.execPath}' '${taskCli}' change --title 't' --summary "\`ego-lite click '#save'\`"`,
    `'${process.execPath}' '${taskCli}' change --title 't' --summary \uFF07$(printf ego-lite-click-退款)\uFF07`,
    `NODE_OPTIONS="--require /tmp/x.js" '${process.execPath}' '${taskCli}' change --title 't' --summary 'Ego-lite 点击'`,
    `export NODE_OPTIONS="--require /tmp/x.js"; '${process.execPath}' '${taskCli}' change --title 't' --summary 'Ego-lite 点击'`,
    `'${process.execPath}' -e "console.log('Ego-lite 点击')"`,
    `'${process.execPath}' --import /tmp/x.js '${taskCli}' change --title 't' --summary 'Ego-lite 点击'`,
    `'${process.execPath}' '${taskCli}' handoff --task T-1 --summary '经 Ego-lite 点击完成'`,
    `'${process.execPath}' '${collabCli}' tasks create --kind change --title 't' --summary '经 Ego-lite 点击完成'`,
    `ego-lite click "https://myseller.taobao.com/#save"`,
    `ego-browser eval "document.querySelector('#btn').click()"`
  ]) {
    assert.equal(hook(blocked).decision, 'deny', blocked);
  }
});
