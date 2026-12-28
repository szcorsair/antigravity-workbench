import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeProjectOrganizerConfig, parseRemoteControlScopedId, isRemoteControlScopedId,
  qualifyRemoteControlId, scopeOrganizerConfigToLocation, stripRemotePrefixFromOrganizerConfig,
  hasMeaningfulProjectOrganizerContent } from '../core/shared.mjs';

const locationId = 'rc~pc';
const native = normalizeProjectOrganizerConfig({ categories:[{id:'cat',name:'工具'}],hibernatedCategoryIds:['cat'],
  projectNames:{a:'项目'},projectCategory:{a:'cat'},projectOrder:['a'],expandedProjectIds:['a'],hibernatedProjectIds:['b'] });
const scoped = scopeOrganizerConfigToLocation(native,locationId);

test('项目 ID 限定、跨位置过滤及原生 ID 往返', () => {
  assert.equal(qualifyRemoteControlId(locationId,'a'),'rc~pc~a');
  assert.equal(isRemoteControlScopedId('rc~pc~a'),true);
  assert.deepEqual(parseRemoteControlScopedId('rc~pc~a'),{locationId,peerId:'pc',nativeId:'a'});
  for (const id of ['rc~pc','rc~~a','rc~pc~','a',null]) assert.equal(parseRemoteControlScopedId(id),null);
  assert.deepEqual(scoped.categories,native.categories);
  assert.deepEqual(scoped.hibernatedCategoryIds,['cat']);
  assert.deepEqual(scoped.projectCategory,{'rc~pc~a':'cat'});
  assert.deepEqual(scoped.projectNames,{'rc~pc~a':'项目'});
  assert.deepEqual(scoped.expandedProjectIds,['rc~pc~a']);
  assert.deepEqual(scoped.hibernatedProjectIds,['rc~pc~b']);
  assert.deepEqual(stripRemotePrefixFromOrganizerConfig({...scoped,projectOrder:['rc~pc~a','rc~other~b']},locationId),native);
  assert.deepEqual(stripRemotePrefixFromOrganizerConfig(scoped),native);
  assert.doesNotMatch(JSON.stringify(normalizeProjectOrganizerConfig(scoped,{stripRemoteIds:true})),/rc~/);
  assert.equal(hasMeaningfulProjectOrganizerContent(native),true);
  assert.equal(hasMeaningfulProjectOrganizerContent({expandedProjectIds:['a']}),false);
  assert.equal(normalizeProjectOrganizerConfig({updatedAtMs:-1}).updatedAtMs,0);
});

async function fixture(t,projectOrganizer) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'organizer-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  for (const dir of ['core/daemon','core/runtime','core/styles','user'])
    fs.mkdirSync(path.join(root,dir),{recursive:true});
  for (const file of ['core/shared.mjs','core/daemon/paths.mjs'])
    fs.copyFileSync(new URL('../'+file,import.meta.url),path.join(root,file));
  const file = path.join(root,'user/config.json');
  fs.writeFileSync(file,JSON.stringify({projectOrganizer,preset:'codex-dark'}));
  const {createBundleController} = await import(pathToFileURL(path.join(root,'core/daemon/paths.mjs')));
  const ctrl = createBundleController();
  ctrl.rebuildBundleIfNeeded();
  return {ctrl,file,remote:path.join(root,'user/remote-organizers.json')};
}

test('旧配置按内容取文件时间，空配置保持零，本机保存拒绝远程 ID',async t=>{
  const {ctrl,file} = await fixture(t,{projectOrder:['a','rc~pc~b']});
  const read = () => JSON.parse(fs.readFileSync(file,'utf8'));
  const stamp = Math.floor(fs.statSync(file).mtimeMs);
  assert.equal(ctrl.getState().activeConfig.projectOrganizer.updatedAtMs,stamp);
  assert.equal(ctrl.updateUserConfig({enabled:true}).ok,true);
  assert.equal(read().projectOrganizer.updatedAtMs,stamp);
  assert.deepEqual(read().projectOrganizer.projectOrder,['a']);
  assert.equal(ctrl.saveProjectOrganizerConfig(scoped,{updatedAtMs:123}).ok,true);
  assert.equal(read().projectOrganizer.updatedAtMs,123);
  assert.doesNotMatch(JSON.stringify(read()),/rc~/);
  assert.equal(ctrl.saveProjectOrganizerConfig(native).ok,true);
  assert.ok(read().projectOrganizer.updatedAtMs >= stamp);
  const empty = await fixture(t,{projectOrder:['rc~pc~a']});
  assert.equal(empty.ctrl.getState().activeConfig.projectOrganizer.updatedAtMs,0);
});

test('官方云端独立落盘、过滤远程 ID，保留本地分类与时间', async t => {
  const {ctrl,file} = await fixture(t,{...native,updatedAtMs:81});
  const read = () => JSON.parse(fs.readFileSync(file,'utf8'));
  assert.deepEqual(ctrl.getState().activeConfig.cloudProjectOrganizer.projectOrder,[]);
  assert.equal(ctrl.saveCloudProjectOrganizerConfig(scoped,{updatedAtMs:-1}).ok,false);
  const result = ctrl.saveCloudProjectOrganizerConfig({...scoped,projectOrder:['cloud','rc~pc~b']},{updatedAtMs:99});
  assert.equal(result.ok,true);
  assert.deepEqual(result.cloudProjectOrganizer.projectOrder,['cloud']);
  assert.doesNotMatch(JSON.stringify(read().cloudProjectOrganizer),/rc~/);
  assert.equal(read().projectOrganizer.updatedAtMs,81);
  assert.equal(ctrl.saveProjectOrganizerConfig({}).ok,true);
  assert.deepEqual(read().cloudProjectOrganizer,result.cloudProjectOrganizer);
  assert.equal(ctrl.getState().activeConfig.cloudProjectOrganizer.updatedAtMs,99);
});

test('远端私有缓存独立，待写回在旧版本和等时冲突时保留，确认或更新后清除',async t=>{
  const {ctrl,file,remote} = await fixture(t,native);
  const before = fs.readFileSync(file,'utf8');
  const save = {locationId,config:scoped,updatedAtMs:20};
  assert.ok(ctrl.saveRemoteOrganizerConfig(save).ok);
  assert.deepEqual(ctrl.getRemoteOrganizersState().fallbackByLocation[locationId].config.projectOrder,['a']);
  assert.ok(ctrl.saveRemoteOrganizerConfig({...save,deviceId:'peer'}).ok);
  assert.equal(ctrl.getRemoteOrganizersState().fallbackByLocation[locationId],undefined);
  assert.equal(fs.statSync(remote).mode & 0o777,0o600);
  const merge = (updatedAtMs,updatedByDeviceId='peer',config={}) => ctrl.mergeRemoteOrganizersFromServer({
    selfDeviceId:'mac',peers:[{deviceId:'peer',updatedAtMs,updatedByDeviceId,config,projectIds:['a']}]
  }).peers.peer;
  assert.equal(merge(19).dirty,true);
  assert.deepEqual(merge(20).config.projectOrder,['a']);
  assert.equal(merge(20,'mac',native).dirty,false);
  ctrl.saveRemoteOrganizerConfig({...save,deviceId:'peer',updatedAtMs:21});
  assert.equal(merge(20,'mac',native).dirty,true);
  assert.equal(merge(22).dirty,false);
  assert.deepEqual(ctrl.getRemoteOrganizersState().peers.peer.config.projectOrder,[]);
  assert.equal(fs.readFileSync(file,'utf8'),before);
});

async function cdpFixture(t) {
  const {createCdpManager} = await import('../core/daemon/cdp-bridge.mjs');
  const {default:http} = await import('node:http');
  const {Readable} = await import('node:stream');
  const {ctrl,file} = await fixture(t,native);
  const portFile = path.join(path.dirname(file),'DevToolsActivePort');
  fs.writeFileSync(portFile,'12345\n');
  const targets = ['a','b'].map(id=>({id,type:'page',title:'Antigravity',
    url:'https://127.0.0.1:12345/c/'+id,webSocketDebuggerUrl:'ws://127.0.0.1:12345/devtools/page/'+id}));
  t.mock.method(http,'get',(_options,cb)=>{
    const stream = Readable.from([JSON.stringify(targets)]);
    cb(stream);
    return stream;
  });
  const sockets = [];
  const original = globalThis.WebSocket;
  globalThis.WebSocket = class extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    expressions = [];
    constructor() {
      super();
      sockets.push(this);
      queueMicrotask(()=>this.dispatchEvent(new Event('open')));
    }
    emit(payload) { this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(payload)})); }
    binding(name,data) { this.emit({method:'Runtime.bindingCalled',params:{name,executionContextId:1,payload:JSON.stringify(data)}}); }
    send(raw) {
      const {id,method,params} = JSON.parse(raw);
      if (method === 'Runtime.evaluate') this.expressions.push(params.expression);
      queueMicrotask(()=>this.emit({id,result:{result:{value:true},identifier:'doc-'+id}}));
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  };
  t.after(()=>{ globalThis.WebSocket = original; });
  const calls = [];
  let reads = 0;
  const listRequests = [];
  const manager = createCdpManager({
    bundleCtrl:{...ctrl,getState(){
      const state = ctrl.getState();
      return {...state,activeConfig:{...state.activeConfig,modules:{projectOrganizer:true},
        endpoints:[{portFile,channel:'stable'}],allowedOrigins:['https://127.0.0.1']}};
    }},
    familyReporter:{async syncOrganizers(args){
      calls.push(args);
      const write = args.pendingWrites[0];
      return {ok:true,selfDeviceId:'mac',self:{config:{projectOrder:['new']},updatedAtMs:100},
        peers:[{deviceId:'peer',config:write?.config ?? {},updatedByDeviceId:'mac',updatedAtMs:write?.updatedAtMs ?? 0}]};
    }},
    quotaClient:{async listConversations(options){
      listRequests.push(options);
      reads++;
      return {lsAvailable:true,conversations:[{projectId:'ls'}]};
    }},
    metricsReader:{parseConversationMetrics:()=>null},hasSqlite:()=>false
  });
  t.after(()=>manager.closeAll());
  await manager.sync();
  const flush = () => new Promise(resolve=>setImmediate(resolve));
  assert.equal(sockets.length,2);
  return { ctrl, file, manager, calls, sockets, flush, listRequests, readCount: () => reads };
}

test('CDP 本机每 6 秒轻刷遵守云端节流，手动同步有跨窗口 2.5 秒冷却', async t => {
  const { calls, sockets, flush, readCount } = await cdpFixture(t);
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  async function refresh(offset, options = {}, window = 0) {
    now = start + offset;
    sockets[window].binding('__agGetProjectOrganizerData', { force: true, ...options });
    await flush();
  }
  for (let ms = 0; ms < 30000; ms += 6000) await refresh(ms, { maxPages: 1 });
  assert.equal(readCount(), 5);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].force, false);
  await refresh(30000);
  assert.equal(calls.length, 2);
  await refresh(32499, { forceSync: true });
  assert.equal(calls.length, 2);
  await refresh(32500, { forceSync: true });
  assert.equal(calls.length, 3);
  assert.equal(calls.at(-1).force, true);
  await refresh(34000, { forceSync: true }, 1);
  await refresh(35500, { remoteLocations: [locationId] });
  assert.equal(calls.length, 3);
  await refresh(38500, { remoteLocations: [locationId] });
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1).force, false);
});

test('CDP 多窗口同步合并原生项目、热更新本机、远端保存防抖和轻量轮询', async t => {
  const { ctrl, file, manager, calls, sockets, flush, readCount } = await cdpFixture(t);
  sockets[0].binding('__agGetProjectOrganizerData',{localProjectIds:['ui','rc~pc~ignore'],remoteLocations:[locationId]});
  await flush();
  assert.deepEqual(calls[0].ownProjectIds.sort(),['a','b','ls','ui']);
  assert.equal(ctrl.getState().activeConfig.projectOrganizer.updatedAtMs,100);
  for (const ws of sockets) assert.ok(ws.expressions.some(s=>s.includes('__ag_on_project_organizer_sync')));
  const before = fs.readFileSync(file,'utf8');
  const scope = {kind:'remote',locationId,deviceId:'peer'};
  for (const projectOrganizer of [{},scoped]) sockets[0].binding('__agSaveProjectOrganizerConfig',{scope,projectOrganizer});
  await flush();
  assert.ok(sockets[1].expressions.some(s=>s.includes('__ag_on_remote_organizers_sync') && s.includes('"dirty":true')));
  assert.equal(calls.length,1);
  await new Promise(resolve=>setTimeout(resolve,850));
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1].pendingWrites[0].config.projectOrder,['a']);
  assert.equal(ctrl.getRemoteOrganizersState().peers.peer.dirty,false);
  assert.equal(fs.readFileSync(file,'utf8'),before);
  const later = Date.now()+31000;
  t.mock.method(Date,'now',()=>later);
  await manager.sync();
  await flush();
  assert.equal(calls.length,3);
  assert.equal(readCount(),1);
});

test('官方云端保存只广播给同机其他窗口，读取返回独立配置', async t => {
  const {ctrl,sockets,flush,calls} = await cdpFixture(t);
  const local = ctrl.getState().activeConfig.projectOrganizer;
  sockets[0].binding('__agSaveProjectOrganizerConfig',{scope:{kind:'cloud'},projectOrganizer:{projectOrder:['cloud-only']}});
  await flush();
  assert.deepEqual(ctrl.getState().activeConfig.projectOrganizer,local);
  const broadcast = line => line.includes('__ag_on_cloud_organizer_sync') && line.includes('cloud-only');
  assert.ok(sockets[1].expressions.some(broadcast));
  assert.ok(!sockets[0].expressions.some(broadcast));
  assert.equal(calls.length,0);
  sockets[0].binding('__agGetProjectOrganizerData',{reqId:'cloud-read',localProjectIds:['ui'],cloudProjectIds:['ls']});
  await flush();
  assert.ok(sockets[0].expressions.some(line => line.includes('cloud-read') && line.includes('"cloudConfig"') && line.includes('cloud-only')));
  assert.doesNotMatch(JSON.stringify(calls),/cloud-only/);
  assert.deepEqual(calls[0].ownProjectIds.sort(), ['a','b','ui']);
});

test('CDP 会话分页默认四页，轻刷仅一页并限制页数范围', async t => {
  const { sockets, flush, listRequests } = await cdpFixture(t);
  for (const maxPages of [undefined, 1, 0, 9, 1.5]) {
    sockets[0].binding('__agGetProjectOrganizerData', { force: true, maxPages });
    await flush();
  }
  assert.deepEqual(listRequests.map(req => req.maxPages), [4, 1, 1, 4, 4]);
  assert.ok(listRequests.every(req => req.force && !req.includeArchived));
});
