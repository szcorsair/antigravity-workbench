import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../core/collab/runtime.js',import.meta.url),'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attrs = {};
    this.value = this.content = this.className = '';
    this.classList = {toggle:(name,on)=>{
      const names = new Set(this.className.split(' '));
      if (on) names.add(name); else names.delete(name);
      this.className = [...names].join(' ');
    }};
  }
  setAttribute(key,v) { this.attrs[key] = v; }
  append(...nodes) {
    for (const node of nodes) {
      node.remove();
      this.children.push(node);
      node.parentElement = this;
    }
  }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(n=>n!==this);
    this.parentElement = null;
  }
  after(node) {
    node.remove();
    const p = this.parentElement;
    p.children.splice(p.children.indexOf(this)+1,0,node);
    node.parentElement = p;
  }
  get nextElementSibling() {
    const kids = this.parentElement.children;
    return kids[kids.indexOf(this)+1];
  }
  replaceChildren() {
    for (const child of [...this.children]) child.remove();
    this.content = '';
  }
  set textContent(value) { this.replaceChildren(); this.content = value; }
  get textContent() { return this.content+this.children.map(n=>n.textContent).join(''); }
  all() { return [this,...this.children.flatMap(child=>child.all())]; }
  contains(child) { return this.all().includes(child); }
  async click() { if (!this.disabled) await this.onclick(); }
}
const task = {taskId:'t1',title:'核查库存'};
const bound = {status:'bound',bound:true,todoCount:1,tasks:[task],memberCode:'ops_b',rulesVersion:'v1',egoWriteMode:'readonly'};
function mount(initial,actions={}) {
  const calls = [],nav = [],logs = [],listeners = new Set(),timers = new Map();
  const body = new Element('body'), bar = new Element('header'), host = new Element('div'), native = new Element('button');
  bar.append(host,native);
  body.append(bar);
  let cleanup,listener,observer;
  const document = {body,createElement:tag=>new Element(tag),getElementById:id=>id==='ag-topbar-capsules'?host:null,
    addEventListener:(key,fn,{signal})=>{
      listeners.add(fn);
      signal.addEventListener('abort',()=>listeners.delete(fn));
    }};
  const ctx = {
    onCleanup:fn=>{cleanup=fn;},
    onExtensionEvent:(id,fn)=>{listener=fn;return ()=>{listener=null;};},
    callExtension:async (id,name,payload)=>{
      calls.push({id,name,payload});
      if (name === 'getState') return {ok:true,...initial};
      return actions[name]?.(payload) ?? {ok:true};
    },
    navigateToConversation:id=>{nav.push(id);return true;}
  };
  const context = {document,ctx,extId:'company-collab',window:{__AG_CODEX_CTX__:ctx},AbortController,
    setTimeout:(fn,ms)=>{timers.set(fn,ms);return fn;},clearTimeout:key=>timers.delete(key),
    MutationObserver:class {observe(){observer=this;} disconnect(){observer=null;}},
    console:new Proxy({},{get:()=>v=>logs.push(v)})};
  vm.runInNewContext('(function(ctx,extId){'+code+'\n})(ctx,extId)',context);
  const find = tag => body.all().find(n=>n.tag===tag);
  const button = text => body.all().find(n=>n.tag==='button' && n.textContent===text);
  const pill = host.nextElementSibling;
  const drawer = find('section');
  const safe = () => {
    const fields = body.all().map(n=>[n.content,n.attrs,n.value,n.className]);
    assert.doesNotMatch(JSON.stringify([fields,logs]),/mock-(key|secret|claim)|collab_key|claim_token|device_secret|001234|sk-unsafe/);
  };
  return {context,calls,nav,timers,pill,drawer,button,find,safe,event:data=>listener('state',data),
    stop:()=>{
      cleanup();
      assert.equal(listeners.size+timers.size,0);
      assert.equal(observer,null);
      assert.equal(listener,null);
      assert.deepEqual(body.children,[bar]);
      assert.deepEqual(bar.children,[host,native]);
    }};
}

test('热撤回时清理已打开的抽屉、顶栏入口和未完成的状态请求',async()=>{
  const detection = Promise.withResolvers();
  const ui = mount({status:'open',bound:false},{detectKeystore:()=>detection.promise});
  const opening = ui.pill.click();
  assert.equal(ui.drawer.hidden,false);
  assert.equal(ui.calls.at(-1).name,'detectKeystore');
  const before = ui.calls.length;
  ui.stop();
  detection.resolve({ok:true,tpmAvailable:true});
  await opening;
  await flush();
  assert.equal(ui.pill.parentElement,null);
  assert.equal(ui.drawer.parentElement,null);
  assert.equal(ui.timers.size,0);
  assert.equal(ui.calls.length,before);
});

test('胶囊红点、停用、零待办、状态订阅与卸载',async () => {
  const ui = mount(bound);
  await flush();
  assert.equal(ui.pill.textContent,'协同1');
  await ui.event({...bound,todoCount:0});
  assert.equal(ui.pill.children.length,0);
  await ui.event({status:'revoked',bound:false,device_secret:'mock-secret'});
  assert.equal(ui.pill.textContent,'协同停用');
  assert.match(ui.pill.children[0].className,/cc-red/);
  ui.safe();
  ui.stop();
});
test('无 TPM 必须手动勾选，保留前导零，待审批自动轮询，领钥只执行一次',async () => {
  const initial = {status:'open',bound:false};
  const ui = mount(initial,{
    detectKeystore:()=>({ok:true,tpmAvailable:false}),
    applyPairing:()=>({ok:true,status:'pending',bound:false,claim_token:'mock-claim'}),
    pollPairing:()=>({ok:true,status:'ready',bound:false}),
    claimPairing:()=>Object.assign(initial,{ok:true,...bound,collab_key:'mock-key'}),
    refreshData:()=>({ok:true,...bound}),
    syncRulesNow:()=>({ok:true})
  });
  await flush();
  assert.equal(ui.pill.textContent,'协同');
  assert.doesNotMatch(ui.pill.children[0].className,/cc-red/);
  await ui.pill.click();
  const field = ui.find('input');
  assert.equal(field.type,'password');
  field.value='001234';
  await field.oninput();
  const submit = ui.button('提交申请');
  assert.equal(submit.disabled,true);
  await submit.onclick();
  assert.ok(!ui.calls.some(c=>c.name==='applyPairing'));
  const box = ui.find('label').children[0];
  assert.match(ui.find('label').textContent,/提交管理员审批核对/);
  box.checked=true;
  await box.onchange();
  await submit.click();
  assert.match(ui.drawer.textContent,/等待管理员审批/);
  const request = ui.calls.find(c=>c.name==='applyPairing');
  assert.equal(request.payload.pairingCode,'001234');
  assert.equal(request.payload.explicitFallbackConsent,true);
  assert.equal(field.value,'');
  ui.safe();
  assert.equal(ui.timers.size,1);
  const poll = [...ui.timers.keys()][0];
  await Promise.all([poll(),poll()]);
  assert.equal(ui.calls.filter(c=>c.name==='claimPairing').length,1);
  assert.equal(ui.timers.size,0);
  assert.ok(ui.button('开工'));
  ui.safe();
  ui.stop();
});
test('四个页签、规则技能查看、交单、只读改动、自动切窗和凭据隔离',async () => {
  const ui = mount({...bound,claim_token:'mock-claim'},{
    listRecentChanges:()=>({ok:true,changes:[{time:'今天',actor:'运营',title:'调价',before:'20',after:'23',device_secret:'mock-secret'},
      {time:'今天',actor:'运营',title:'sk-unsafe',before:'claim_token=mock-claim',after:'23'}]}),
    listSharedAssets:()=>({ok:true,installed:true,releaseId:'20261227T131957Z-2ea7b6eb',versionLabel:'12/27 · 2ea7b',
      hooksReady:true,rulesCount:1,skillsCount:1,items:[
        {path:'rules/01-团队经营与协作准则.md',kind:'rule',skillName:null,isMain:true,title:'团队经营与协作准则',size:42,content:'# 团队经营与协作准则\n平台黑盒思维'},
        {path:'skills/ego-browser/SKILL.md',kind:'skill',skillName:'ego-browser',isMain:true,title:'浏览器操作（ego-browser）',
          summary:'协助查看网页和截图',examples:['打开后台截个图'],caution:'默认只读',size:36,content:'# 浏览器操作\n默认只读'}
      ]}),
    refreshData:()=>({ok:true,...bound}),
    startTask:()=>({ok:true,conversationId:'conv1',collab_key:'mock-key'})
  });
  await flush();
  await ui.pill.click();
  assert.equal(ui.find('nav').children.length,4);
  assert.match(ui.drawer.textContent,/ops_b规则 v1立即同步只读保护中/);
  await ui.button('最近改动').click();
  assert.match(ui.drawer.textContent,/今天 · 运营调价20 → 23/);
  ui.safe();
  await ui.button('规则技能').click();
  assert.match(ui.drawer.textContent,/已生效 · 版本 12\/27 · 2ea7b · 1 份规则 · 1 套技能 · 安全护栏已启用/);
  assert.match(ui.drawer.textContent,/团队经营与协作准则/);
  assert.match(ui.drawer.textContent,/浏览器操作（ego-browser）/);
  assert.match(ui.drawer.textContent,/协助查看网页和截图/);
  assert.ok(ui.button('打开后台截个图'));
  await ui.button('查看').click();
  assert.match(ui.drawer.className,/cc-drawer-wide/);
  assert.match(ui.drawer.textContent,/平台黑盒思维/);
  await ui.button('收起').click();
  assert.doesNotMatch(ui.drawer.className,/cc-drawer-wide/);
  await ui.button('交单验收').click();
  const area = ui.find('textarea');
  area.value='库存已核对';
  await area.oninput();
  await ui.button('确认交单').click();
  assert.equal(ui.calls.find(c=>c.name==='submitHandoff').payload.summary,'库存已核对');
  assert.match(ui.drawer.textContent,/已交单，待验收。/);
  await ui.button('待办').click();
  await ui.button('开工').click();
  const request = ui.calls.find(c=>c.name==='startTask');
  assert.equal(request.id,'company-collab');
  assert.equal(request.payload.taskId,'t1');
  assert.deepEqual(ui.nav,['conv1']);
  assert.equal(ui.drawer.hidden,true);
  ui.safe();
  ui.stop();
});
test('领钥失联后停止自动轮询，不回显异常与令牌',async () => {
  const ui = mount({status:'pending',bound:false},{
    detectKeystore:()=>({ok:true,tpmAvailable:true}),
    pollPairing:()=>({ok:true,status:'ready'}),
    claimPairing:()=>{throw Error('mock-claim');}
  });
  await flush();
  await ui.pill.click();
  await ui.button('查询审批').click();
  assert.match(ui.drawer.textContent,/领钥结果未知，请联系管理员核对设备，勿重复领取。/);
  assert.ok(ui.button('重新配对'));
  assert.equal(ui.timers.size,0);
  ui.safe();
  ui.stop();
});

test('首次保存公司服务器地址后显示六位配对码',async()=>{
  const ui = mount({status:'unconfigured',needsServerUrl:true,bound:false},{
    setServerUrl:()=>({ok:true,status:'open',needsServerUrl:false,bound:false}),
    detectKeystore:()=>({ok:true,tpmAvailable:true})
  });
  await flush();
  await ui.pill.click();
  assert.match(ui.drawer.textContent,/公司服务器地址/);
  assert.equal(ui.button('提交申请'),undefined);
  const field = ui.find('input');
  field.value = ' https://collab.invalid ';
  await ui.button('保存地址').click();
  assert.equal(ui.calls.find(c=>c.name==='setServerUrl').payload.serverUrl,'https://collab.invalid');
  assert.equal(ui.find('input').type,'password');
  assert.ok(ui.button('提交申请'));
  ui.stop();
});

test('抽屉热切到预览时只读展开技能与规则，保留待办、交单与改动',async()=>{
  const initial = {...bound,collabSyncRules:true};
  const ui = mount(initial,{
    listSharedAssets:()=>({ok:true,previewOnly:!initial.collabSyncRules,installed:initial.collabSyncRules,
      versionLabel:'v1',hooksReady:true,handoffReady:true,rulesCount:1,skillsCount:1,items:[
        {path:'rules/r.md',kind:'rule',title:'团队规则',content:'规则全文'},
        {path:'skills/demo/SKILL.md',kind:'skill',title:'团队技能',isMain:true,examples:['只读样例'],content:'技能全文'}
      ]}),
    syncRulesNow:()=>({ok:true,minimal:true}),
    listRecentChanges:()=>({ok:true,changes:[]})
  });
  await flush();
  await ui.pill.click();
  await ui.button('规则技能').click();
  assert.ok(ui.button('只读样例'));
  initial.collabSyncRules = false;
  await ui.event(initial);
  await flush();
  assert.match(ui.drawer.textContent,/本机已设不下发，仅预览队友端生效内容/);
  assert.match(ui.drawer.textContent,/共享技能（队友端生效 · 只读预览）/);
  assert.match(ui.drawer.textContent,/共享规则（队友端全局生效 · 本机未加载）/);
  assert.match(ui.drawer.textContent,/只读样例/);
  assert.doesNotMatch(ui.drawer.textContent,/已生效/);
  assert.equal(ui.button('只读样例'),undefined);
  assert.ok(ui.button('仅预览 v1'));
  await ui.button('完整说明').click();
  assert.match(ui.drawer.textContent,/技能全文/);
  await ui.button('收起').click();
  await ui.button('查看').click();
  assert.match(ui.drawer.textContent,/规则全文/);
  await ui.button('立即同步').click();
  assert.match(ui.drawer.textContent,/本机已设不下发，已同步安全护栏与交单入口/);
  await ui.button('最近改动').click();
  await ui.button('交单验收').click();
  assert.ok(ui.find('textarea'));
  await ui.button('待办').click();
  assert.ok(ui.button('开工'));
  ui.safe();
  ui.stop();
});

const topics = ['盯主力单品','盘中异动追因','全店体检止血','竞品与大促咨询','退货快递与聊天排查'];
const cards = topics.map((title,i)=>({title,kind:'skill',isMain:true,path:'skills/'+i+'/SKILL.md',
  examples:['今天怎么样？','跟昨天比呢？','先看哪里？','下一步做什么？'].map(q=>title+'，'+q)}));

async function cardUI(mode,previewOnly=false) {
  const ui = mount({...bound,collabSyncRules:!previewOnly},{
    listSharedAssets:()=>({ok:true,installed:!previewOnly,previewOnly,items:cards,skillsCount:5,rulesCount:0})
  });
  const {context}=ui;
  const {document}=context;
  const events=[];
  const paragraph = new Element('p');
  paragraph.content='\u200b \ufeff';
  const editor = new Element('div');
  editor.append(paragraph);
  editor.focus=()=>{document.activeElement=editor;};
  editor.querySelector=()=>paragraph;
  editor.getBoundingClientRect=()=>({width:200,height:50});
  editor.dispatchEvent=e=>{
    events.push(e.type);
    if (mode===e.type) paragraph.content=e.data ?? e.clipboardData.value;
  };
  const hidden = {getBoundingClientRect:()=>({width:200,height:0})};
  document.querySelectorAll=sel=>sel.includes('lexical')?[editor,hidden,{closest:()=>true}]:[];
  document.createRange=()=>({selectNodeContents:n=>events.push(n===paragraph?'p':'wrong'),collapse:v=>events.push(v)});
  context.window.getSelection=()=>({removeAllRanges(){},addRange(){}});
  context.InputEvent=context.ClipboardEvent=class {constructor(type,opts){this.type=type;Object.assign(this,opts);}};
  context.DataTransfer=class {setData(type,value){this.value=value;}};
  context.requestAnimationFrame=fn=>setImmediate(fn);
  context.navigator={clipboard:{writeText:v=>events.push('copy '+v)}};
  document.execCommand=(cmd,_,value)=>{events.push(cmd);if(mode===cmd) paragraph.content=value;};
  await flush();
  await ui.pill.click();
  await ui.button('规则技能').click();
  assert.equal(ui.button('发任务'),undefined);
  return {ui,events,editor,paragraph};
}

test('五组各四问完整展示，无 main 时优先写 Lexical，保护草稿和只读预览',async()=>{
  for (const preview of [false,true]) {
    const {ui,events,editor,paragraph}=await cardUI('beforeinput',preview);
    const articles=ui.drawer.all().filter(n=>n.tag==='article');
    assert.equal(articles.length,5);
    cards.forEach(({title,examples},i)=>{
      assert.ok(articles[i].textContent.includes(title));
      assert.equal(articles[i].all().filter(n=>n.className==='cc-example-btn').length,preview?0:4);
      for (const q of examples) {
        assert.ok(articles[i].textContent.includes(q));
        assert.equal(!!ui.button(q),!preview);
      }
    });
    assert.deepEqual(events,[]);
    if (!preview) {
      const q=cards[4].examples[3];
      paragraph.content='我的草稿';
      await ui.button(q).click();
      assert.equal(editor.textContent,'我的草稿');
      assert.equal(ui.drawer.hidden,false);
      assert.match(ui.drawer.textContent,/已有草稿/);
      assert.deepEqual(events,['copy '+q]);
      paragraph.content='\u200d ';
      await ui.button(q).click();
      assert.deepEqual(events.slice(1),['p',false,'beforeinput']);
      assert.equal(editor.textContent,q);
      assert.equal(ui.drawer.hidden,true);
    }
    ui.stop();
  }
});
test('Lexical 逐帧回退粘贴、插入、剪贴板，保留原段落节点',async()=>{
  for (const mode of ['paste','insertText','none']) {
    const {ui,events,editor,paragraph}=await cardUI(mode);
    const q=cards[0].examples[0];
    await ui.button(q).click();
    assert.equal(editor.children[0],paragraph);
    assert.deepEqual(events,['p',false,'beforeinput','paste',...(mode==='paste'?[]:['insertText']),
      ...(mode==='none'?['copy '+q]:[])]);
    assert.equal(ui.drawer.hidden,mode!=='none');
    if (mode!=='none') assert.equal(editor.textContent,q);
    ui.stop();
  }
});

test('主会话优先于三种副窗，段落获焦和无尺寸接口可写，只有副窗时仍可回退',async()=>{
  for (const pane of ['side-question-tab-composer','subagent-tab-composer','subagent-conversation-pane']) {
    const {ui,editor,paragraph,events}=await cardUI('beforeinput');
    const {document}=ui.context;
    delete editor.getBoundingClientRect;
    editor.focus=()=>{document.activeElement=paragraph;};
    const side=new Element('div');
    side.closest=selector=>selector.includes(pane)?side:null;
    side.focus=()=>{document.activeElement=side;};
    side.dispatchEvent=e=>{side.content=e.data;};
    document.querySelectorAll=()=>[editor,side];
    const q=cards[1].examples[0];
    await ui.button(q).click();
    assert.equal(editor.textContent,q);
    assert.equal(side.textContent,'');
    assert.deepEqual(events,['p',false,'beforeinput']);
    ui.stop();
  }
  const {ui,editor}=await cardUI('beforeinput');
  editor.closest=selector=>selector.includes('subagent-conversation-pane')?editor:null;
  await ui.button(cards[2].examples[0]).click();
  assert.equal(editor.textContent,cards[2].examples[0]);
  ui.stop();
});
