import { readFileSync } from 'node:fs';
const css = readFileSync(new URL('./dashboard.css',import.meta.url),'utf8');

export function page(nonce) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Antigravity 家庭组</title>
<style nonce="${nonce}">${css}</style>
<div id="error" role="alert"></div>
<form id="login"><div class="row"><span class="logo">A</span><h1>Antigravity 家庭组</h1></div>
<input aria-label="管理密码" type="password" autocomplete="current-password" placeholder="管理密码" required>
<button type="submit">登录</button></form>
<main hidden><header>
<div class="row"><span class="logo">A</span><h1>Antigravity 家庭组</h1><small id="sync"></small>
<select id="interval" aria-label="自动刷新"><option value="30">30s</option><option value="60">60s</option><option value="0">手动</option></select>
<button id="refresh" title="刷新">↻</button></div>
<div class="row filters"><nav id="range" aria-label="统计范围"></nav><nav id="source" aria-label="来源"></nav></div>
<div class="row"><a id="export" download>导出 CSV</a><button id="theme" aria-label="切换主题"></button>
<button id="admin" class="primary">家庭组管理</button><button id="logout" class="plain">退出</button></div>
</header><div id="cards"></div><div class="content">
<section><div class="head"><h2>成员配额与已上报用量</h2><small>点击成员展开设备明细</small></div>
<div id="ranking"></div><div id="events"></div></section>
<aside><section><div class="head"><h2 id="chartTitle"></h2><nav id="period"></nav></div><div id="chart"></div></section>
<section><div class="head"><h2>模型使用占比</h2><small>内置参考定价 · $/1M In/Out/Cache</small></div><div id="models"></div></section></aside></div>
<footer>隐私承诺：客户端仅只读扫描本地 SQLite 数值元数据，绝不上传 Prompt、代码、文件路径或 Google 凭据。</footer>
</main>
<dialog aria-label="家庭组管理"><div class="head"><h1>家庭组管理</h1><button id="close" aria-label="关闭">✕</button></div>
<nav id="tabs"></nav><div id="manage"></div></dialog>
<script nonce="${nonce}">(${dashboard.toString()})()</script></html>`;
}

function dashboard() {
  const $ = selector => document.querySelector(selector);
  const login = $('#login'), main = $('main'), drawer = $('dialog'), error = $('#error');
  function el(tag,text,cls) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }
  function box(cls,...children) {
    const node = el('div',null,cls);
    node.append(...children);
    return node;
  }
  const time = ms => ms ? new Date(ms).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}) : '暂无';
  const pct = v => v == null ? '—' : Number(v.toFixed(1))+'%';
  const money = v => '$'+v.toFixed(2);
  const cny = v => '¥'+v.toFixed(2);
  const tok = n => n>=1e6 ? (n/1e6).toFixed(2)+'M' : n>=1000 ? (n/1000).toFixed(1)+'k' : String(n);
  const names = {gemini:'Gemini',claude:'Claude'};
  const sourceNames = {all:'全部',desktop:'桌面',ide:'IDE',cli:'CLI'};
  const ranges = {today:'今日',week:'本周','30d':'近 30 天'};
  const tabs = ['待批准设备','家庭白名单','已登记设备','价格与阈值'];
  const colors = ['#E85A3C','#5087DA','#28A38D','#9970D7','#E2A33E','#D36692','#5AA6BD','#96A34D'];
  const color = m => colors[m.colorIndex%colors.length];
  const expanded = new Set();
  let range='today',source='all',period='hour',tab=0,generation=0,timer,drawerVersion=0;
  function theme(value) {
    document.documentElement.dataset.theme = value;
    $('#theme').textContent = value==='dark'?'☀':'☾';
  }
  // 浏览器禁用站点存储时，仍可登录和手动切换主题。
  function storedTheme(value) {
    try {
      if (value) localStorage.setItem('family-theme',value);
      return localStorage.getItem('family-theme');
    } catch (e) {
      if (!['SecurityError','QuotaExceededError'].includes(e.name)) throw e;
      return null;
    }
  }
  theme(storedTheme()==='dark'?'dark':'light');
  $('#theme').onclick = ()=>{
    theme(document.documentElement.dataset.theme==='dark'?'light':'dark');
    storedTheme(document.documentElement.dataset.theme);
  };
  function loggedIn(value) {
    main.hidden = !value;
    login.hidden = value;
    if (!value) {
      generation++;
      clearInterval(timer);
      drawer.close();
      document.body.prepend(error);
      expanded.clear();
      for (const id of ['cards','events','ranking','manage','models','chart','period','tabs','sync']) $('#'+id).replaceChildren();
      $('#admin').textContent = '家庭组管理';
    }
  }
  async function api(path,method='GET',body) {
    const response = await fetch('/api/admin/'+path,{method,headers:{
      'X-Requested-With':'family-admin','Content-Type':'application/json'},body:JSON.stringify(body)});
    const data = await response.json();
    if (response.status === 401) loggedIn(false);
    if (!response.ok) throw new Error(({invalid_password:'密码错误',rate_limited:'尝试次数过多，请稍后再试',
      member_has_devices:'该成员仍有关联设备，请先转移设备',email_exists:'邮箱已登记',
      unauthorized:'登录已过期',invalid_request:'请检查输入内容'})[data.error] || '请求未完成，请刷新重试');
    return data;
  }
  function run(fn) {
    return async event => {
      event?.preventDefault();
      $('#error').textContent = '';
      try { await fn(); } catch (error) { $('#error').textContent = error.message; }
    };
  }
  function button(text,fn,cls='') {
    const node = el('button',text);
    node.type = 'button';
    node.className = cls;
    node.onclick = run(fn);
    return node;
  }
  function pills(id,choices,value,change) {
    $('#'+id).replaceChildren(...Object.entries(choices).map(([k,label])=>
      button(label,()=>change(k),value===k?'active':'')));
  }
  function dot(fill) {
    const node = el('i',null,'dot');
    node.style.backgroundColor = fill;
    return node;
  }
  function bar(parts,large=false) {
    const node = box(large?'bar large':'bar');
    for (const [width,fill,title] of parts) {
      if (!(width>0)) continue;
      const segment = el('span');
      segment.style.width = Math.min(100,width)+'%';
      segment.style.backgroundColor = fill;
      segment.title = title || pct(width);
      node.append(segment);
    }
    return node;
  }
  function countdown(ms) {
    if (!ms) return '—';
    const minutes = Math.ceil((ms-Date.now())/60000);
    if (minutes<=0) return '待刷新';
    return minutes>=1440 ? Math.floor(minutes/1440)+'天'+Math.floor(minutes%1440/60)+'时'
      : (minutes>=60?Math.floor(minutes/60)+'时':'')+minutes%60+'分';
  }
  function cards({summary:s,pools}) {
    const root = $('#cards');
    root.replaceChildren();
    function card(title,hint,body,foot) {
      const node = el('article');
      node.append(box('head',el('h2',title),el('small',hint)),body,el('small',foot));
      root.append(node);
    }
    const quota = box(''), resets = [], times = [];
    for (const [key,name] of Object.entries(names)) {
      const p = pools[key];
      function meter(label,value,at,fill) {
        const remaining = value===100 && !at?'满额待计时':countdown(at);
        const node = box('',box('head',el('b',label),el('small',remaining),el('b',pct(value))),bar([[value,fill]]));
        node.title = at?'重置 '+time(at):remaining;
        if (at>Date.now()) times.push(at);
        return node;
      }
      quota.append(box('pool',el('b',name),meter('5h',p.remaining5hPct,p.reset5hAtMs,colors[1]),
        meter('周',p.remainingPct,p.resetAtMs,colors[0])));
      if (p.resetAtMs) resets.push(name+' '+time(p.resetAtMs));
    }
    card('主号订阅额度',s.primaryEmailMasked,quota,
      (Object.values(pools).some(p=>p.lastObservedAtMs)?'主号实时同步':'等待主号同步')+(resets.length?' · 周重置 '+resets.join(' / '):''));
    const total = el('div',tok(s.totalTokens),'big');
    total.append(el('small','Tokens'));
    const delta = s.deltaTokensPct;
    const badge = delta==null ? el('small','上期无用量') :
      el('mark',(delta>0?'↑ +':delta<0?'↓ ':'')+pct(delta)+' 较上期',delta<=0?'ok':'');
    const planNote = s.periodPlanCostCny != null
      ? ' · 本期订阅 '+cny(s.periodPlanCostCny)+'（月费 ¥'+Number(s.monthlyPlanCostCny.toFixed(2))+(s.valueMultiple != null ? '，约 '+s.valueMultiple.toFixed(1)+'× 零售价' : '')+'）'
      : ' · 未设月费（管理 → 价格与阈值可配置）';
    card(ranges[range]+'家庭总用量',times.length?'最近重置 '+countdown(Math.min(...times)):'',box('',total,badge),
      s.calls.toLocaleString()+' 轮 · 参考 '+money(s.costUsd)+'（约 '+cny(s.costCny)+'）'+planNote);
    const alerts = [];
    if (s.totalDropEvents) alerts.push('未归因 '+pct(s.totalUnattributedPct)+' · '+s.totalDropEvents+' 次');
    if (s.overLimitCount) alerts.push(s.overLimitCount+' 人超限');
    const observed = Object.values(pools).some(p=>p.lastObservedAtMs);
    card('共享池与黑洞状态','在线 '+s.onlineDevices+'/'+s.approvedDevices+' (待批 '+s.pendingCount+')',
      box('row',...(alerts.length?alerts.map(a=>el('mark',a)):[observed?el('mark','●  状态正常','ok'):el('small','等待额度观测')])),
      '按同模型池上报用量估算个人份额');
    const mix = Object.entries(s.sourceMix).map(([k,v])=>sourceNames[k]+' '+Math.round(v.pct)+'%');
    card('缓存命中与端侧',mix.join(' · '),el('div',s.cacheHitPct.toFixed(1)+'%','big'),
      '省约参考 '+(s.unpricedCacheRead && s.unpricedCacheRead===s.cacheRead?'—':money(s.cacheSavedUsd)+'（约 '+cny(s.cacheSavedCny)+'）')+
      (s.unpricedCacheRead?'（仅已定价）':'')+' · 思考 '+tok(s.thinkTok));
  }
  function ranking({members,pools,summary:s}) {
    const hasQuota = Object.values(pools).some(p=>p.lastObservedAtMs);
    const hasPlan = s.periodPlanCostCny != null;
    const root = $('#ranking'), legend = box('legend','已上报用量占比');
    const stack = members.map(m=>[m.reportedSharePct,color(m),m.displayName+' '+pct(m.reportedSharePct)]);
    for (const [,fill,text] of stack) {
      const item = el('span');
      item.append(dot(fill),' '+text);
      legend.append(item);
    }
    root.replaceChildren(bar(stack,true),legend);
    const table = el('table');
    function row(cells,tag='td') {
      const tr = table.insertRow();
      for (const value of cells) {
        const cell = el(tag);
        cell.append(value);
        tr.append(cell);
      }
      return tr;
    }
    row(['家庭成员','估算份额与进度','占比与换算金额 ↓','Tokens / 轮次','主要模型与端'],'th');
    for (const m of members) {
      const name = el('button',null,'name');
      const limit = m.quotaLimitPct, used = m.estimatedWeeklyPoolPct;
      const progress = box('',el('b',(hasQuota?pct(used):'待同步')+(limit?' / '+pct(limit):'')),
        bar([[100*used/(limit??100),m.overLimitRatio?colors[0]:color(m)]]));
      progress.title = Object.entries(m.poolBreakdown).map(([k,v])=>names[k]+' '+pct(v.estimatedPoolPct)).join(' · ');
      if (m.overLimitRatio) progress.append(el('small','超限 · '+m.overLimitRatio.toFixed(1)+'×','danger'));
      const mix = Object.entries(m.sourceMix).filter(([,v])=>v>0).map(([k,v])=>sourceNames[k.slice(0,-3)]+' '+pct(v));
      const shareCell = box('',el('b',pct(m.reportedSharePct)),el('small',money(m.costUsd)+' · '+cny(m.costCny)));
      if (hasPlan && m.planCostCny != null) shareCell.append(el('small','摊订阅 '+cny(m.planCostCny)));
      shareCell.title = '占比 '+pct(m.reportedSharePct)+' · 参考 '+money(m.costUsd)+'（约 '+cny(m.costCny)+'）'+
        (hasPlan && m.planCostCny != null?' · 摊订阅 '+cny(m.planCostCny):'');
      const tr = row([box('',name,el('small',m.maskedEmail)),progress,
        shareCell,
        box('',el('b',tok(m.totalTokens)),el('small',m.calls+' 轮')),
        box('',el('b',m.topModel?m.topModel+' '+pct(m.topModelPct):'—'),el('small',mix.join(' · ')))]);
      tr.className = 'member';
      tr.cells[4].title = [m.topModel,...mix].join(' · ');
      const list = box('');
      for (const d of m.devices) {
        list.append(box('device',box('head',el('b',d.label+(d.revokedAtMs?' · 已撤销':'')),
          el('span',tok(d.totalTokens)+' Tokens · '+d.calls+' 轮 · '+money(d.costUsd)+' / '+cny(d.costCny)+
            (hasPlan && d.planCostCny != null?' · 摊订阅 '+cny(d.planCostCny):''))),
          el('small',[d.platform,d.arch,d.maskedIp,d.ipCountry,d.sources.join('/'),'最后在线 '+time(d.lastSeenMs)].filter(Boolean).join(' · '))));
      }
      if (!m.devices.length) list.append(el('p','尚未登记设备','device'));
      const fold = box('fold',list);
      const detail = row([fold]);
      detail.className = 'devices';
      detail.cells[0].colSpan = 5;
      function render() {
        const open = expanded.has(m.memberId);
        fold.classList.toggle('open',open);
        fold.setAttribute('aria-hidden',!open);
        name.setAttribute('aria-expanded',open);
        name.replaceChildren(open?'⌄ ':'› ',dot(color(m)),' '+m.displayName+(m.isPrimary?' · 主号':''));
        name.title = m.displayName+' · '+m.deviceCount+' 台';
      }
      tr.onclick = ()=>{
        if (expanded.has(m.memberId)) expanded.delete(m.memberId);
        else expanded.add(m.memberId);
        render();
      };
      render();
    }
    root.append(members.length?box('scroll',table):el('p','暂无成员，请在家庭组管理中添加白名单','empty'));
    const events = $('#events');
    events.replaceChildren();
    const alert = box('alert',el('b','未归因异常掉额时段'));
    for (const [k,p] of Object.entries(pools)) {
      for (const e of p.dropEvents) alert.append(el('p',names[k]+' · '+time(e.startMs)+' — '+time(e.endMs)+
        ' · 掉额 '+pct(e.dropPct)+' · 未归因 '+pct(e.unattributedPct)+' · '+(e.reason==='no_usage_reported'?'无用量上报':'上报用量不足')));
    }
    if (alert.childElementCount>1) events.append(alert);
  }
  function chart(data) {
    pills('period',{hour:'24 小时',day:'按日走势'},period,k=>{period=k;chart(data);});
    const hourly = period==='hour';
    $('#chartTitle').textContent = hourly?'最近 24 小时用量占比节律':'每日用量占比走势';
    const points = hourly?data.rhythm24h:data.dailySeries;
    function svg(tag,attrs,text) {
      const node = document.createElementNS('http://www.w3.org/2000/svg',tag);
      for (const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
      if (text!=null) node.textContent = text;
      return node;
    }
    const plot = svg('svg',{viewBox:'0 0 520 185',role:'img','aria-label':'北京时间各成员 Token 占比'});
    for (let p=0;p<=100;p+=25) {
      const y = 155-p*1.4;
      plot.append(svg('line',{x1:42,y1:y,x2:520,y2:y,stroke:'var(--line)','stroke-dasharray':'4 3'}),
        svg('text',{x:36,y:y+4,'text-anchor':'end'},p+'%'));
    }
    const step = 474/points.length;
    points.forEach((point,i)=>{
      const x = 42+i*step, label = point.label || point.day;
      let bottom = 155;
      if (i%Math.ceil(points.length/8)===0)
        plot.append(svg('text',{x:x+step/2,y:177,'text-anchor':'middle'},hourly?label.slice(0,2):label));
      const parts = new Map(point.byMember.map(p=>[p.memberId,p]));
      for (const m of data.members) {
        const part = parts.get(m.memberId);
        if (!part?.tokens) continue;
        const height = part.sharePct*1.4;
        bottom -= height;
        const rect = svg('rect',{x:x+step*.14,y:bottom,width:step*.72,height,rx:1.5,fill:color(m)});
        const rate = data.summary.usdCnyRate || 7.2;
        rect.append(svg('title',{},[label,m.displayName,pct(part.sharePct),part.tokens+' Tokens',money(part.costUsd)+' / '+cny(part.costUsd*rate)].join(' · ')));
        plot.append(rect);
      }
    });
    if (!points.some(p=>p.totalTokens)) plot.append(svg('text',{x:270,y:75,'text-anchor':'middle'},'暂无上报用量'));
    $('#chart').replaceChildren(plot);
  }
  function models({modelBreakdown,summary:s}) {
    const root = $('#models');
    root.replaceChildren();
    if (!modelBreakdown.length) root.append(el('p','暂无模型用量','empty'));
    for (const m of modelBreakdown) {
      root.append(box('model',box('head',el('b',m.model),el('b',pct(m.sharePct)+' ('+money(m.costUsd)+' / '+cny(m.costCny)+')')),
        bar([[m.sharePct,m.poolKey==='gemini'?colors[1]:colors[0]]]),
        box('head',el('small',tok(m.totalTokens)+' · '+m.calls+' 轮'),el('small',m.pricingLabel || '暂无定价'))));
    }
    // 思考是输出的子集，构成图只计算一次。
    const think = Math.min(s.thinkTok,s.outTok);
    const legend = box('legend');
    const parts = [s.cacheRead+s.cacheWrite,s.inTok,s.outTok-think,think].map((n,i)=>{
      const text = ['Cache','In','Out','Think'][i]+' '+tok(n);
      const item = el('span');
      item.append(dot(colors[i]),' '+text);
      legend.append(item);
      return [s.totalTokens?n/s.totalTokens*100:0,colors[i],text];
    });
    root.append(box('composition',el('b','Token 构成'),bar(parts,true),legend));
  }
  async function save(path,method,data) {
    await api(path,method,data);
    await Promise.all([refresh(),loadDrawer()]);
  }
  function editor(parent,title,fields,submit,fn,removeText,remove) {
    const form = el('form');
    const inputs = {};
    if (title) form.append(el('b',title));
    for (const [key,label,value,options] of fields) {
      const wrap = el('label',label);
      const input = el(options ? 'select' : 'input');
      if (options) {
        for (const m of options) input.add(new Option(m.displayName+' · '+m.email,m.id));
        input.value = value;
      } else if (typeof value === 'boolean') {
        input.type = 'checkbox';
        input.checked = value;
      } else {
        input.type = typeof value === 'number' || key==='quotaLimitPct' ? 'number' : key === 'email' ? 'email' : 'text';
        input.step = 'any';
        input.min = '0';
        input.required = !['notes','displayLabel','quotaLimitPct'].includes(key);
        if (key==='quotaLimitPct') { input.min='1'; input.max='100'; }
        if (key==='usdCnyRate') { input.min='0.01'; input.max='1000'; }
        input.value = value ?? '';
      }
      inputs[key] = () => typeof value === 'boolean' ? input.checked : (typeof value === 'number' || input.type==='number') ? (input.value===''?null:Number(input.value)) : input.value;
      wrap.append(input);
      form.append(wrap);
    }
    const action = el('button',submit);
    action.type = 'submit';
    form.append(action);
    form.onsubmit = run(()=>fn(Object.fromEntries(Object.entries(inputs).map(([k,get])=>[k,get()]))));
    if (remove) form.append(button(removeText,()=>confirm('确认'+removeText+'？') && remove(),'danger'));
    parent.append(form);
  }
  function management(members,devices,config) {
    const root = $('#manage');
    root.replaceChildren();
    $('#tabs').replaceChildren(...tabs.map((name,i)=>button(name,()=>{
      tab = i;
      management(members,devices,config);
    },i===tab?'active':'')));
    $('#tabs').firstElementChild.append(el('span',devices.pending.length,'badge'));
    if (tab === 1) {
      for (const m of [{displayName:'',email:'',isPrimary:false,notes:''},...members]) {
        const path = m.id ? 'members/'+m.id : 'members';
        editor(root,'',[['displayName','名称',m.displayName],['email','邮箱',m.email],['isPrimary','主账号',m.isPrimary],
          ['quotaLimitPct','限额 %',m.quotaLimitPct],['notes','备注',m.notes]],m.id?'保存':'新增',b=>save(path,m.id?'PATCH':'POST',b),'删除成员',m.id && (()=>save(path,'DELETE')));
      }
    } else if (tab === 3) {
      editor(root,'',Object.entries(config.config).map(([k,v])=>[k,config.labels[k],v]),'保存设置',b=>save('config','PATCH',b));
    } else {
      const pending = tab === 0;
      const list = pending ? devices.pending : devices.devices;
      if (!list.length) root.append(el('p','暂无设备'));
      for (const d of list) {
        const path = (pending?'pending/':'devices/')+encodeURIComponent(d.deviceId);
        const title = [d.hostname,d.platform,d.arch,d.sources.join('/'),d.email,d.lastIp,d.ipCountry,time(d.lastSeenMs || d.createdAtMs),
          d.revokedAtMs?'已撤销':''].filter(Boolean).join(' · ');
        editor(root,title,[['memberId','成员',d.memberId,members],['displayLabel','标签',d.displayLabel ?? d.hostname],
          ['isFamilyDedicated','家庭专用',d.isFamilyDedicated],['canReportQuota','可上报额度',d.canReportQuota]],
          pending?'批准':'保存',b=>save(path+(pending?'/approve':''),pending?'POST':'PATCH',b),
          pending?'拒绝登记':'撤销设备',!d.revokedAtMs && (()=>save(path+(pending?'/reject':'/revoke'),'POST')));
      }
    }
  }
  async function loadDrawer() {
    if (!drawer.open) return;
    const version = ++drawerVersion;
    const [m,d,c] = await Promise.all([api('members'),api('devices'),api('config')]);
    if (drawer.open && version===drawerVersion) management(m.members,d,c);
  }
  $('#admin').onclick = run(async()=>{
    drawer.prepend(error);
    drawer.showModal();
    await loadDrawer();
  });
  $('#close').onclick = ()=>drawer.close();
  drawer.onclick = event=>{if (event.clientX<drawer.getBoundingClientRect().left && event.target===drawer) drawer.close();};
  drawer.onclose = ()=>{
    drawerVersion++;
    document.body.prepend(error);
    $('#manage').replaceChildren();
    $('#tabs').replaceChildren();
  };
  function schedule() {
    clearInterval(timer);
    const delay = Number($('#interval').value);
    if (delay) timer = setInterval(()=>refresh().catch(e=>{
      $('#sync').className = 'stale';
      $('#sync').textContent = '同步失败';
      if (main.hidden) error.textContent = e.message;
    }),delay*1000);
  }
  async function refresh(nextRange=range,nextSource=source) {
    const current = ++generation;
    const query = '?range='+nextRange+'&source='+nextSource;
    const data = await api('overview'+query);
    if (current!==generation) return;
    range = nextRange;
    source = nextSource;
    loggedIn(true);
    schedule();
    $('#sync').className = '';
    $('#sync').textContent = '同步 '+new Date().toLocaleTimeString('zh-CN',{hour12:false});
    $('#export').href = '/api/admin/export.csv'+query;
    $('#admin').textContent = '家庭组管理';
    if (data.summary.pendingCount) $('#admin').append(el('span',data.summary.pendingCount,'badge'));
    pills('range',ranges,range,k=>refresh(k,source));
    pills('source',sourceNames,source,k=>refresh(range,k));
    cards(data);
    ranking(data);
    chart(data);
    models(data);
  }
  login.onsubmit = run(async()=>{
    await api('login','POST',{password:login.querySelector('input').value});
    login.reset();
    await refresh();
  });
  $('#interval').onchange = schedule;
  $('#refresh').onclick = run(refresh);
  $('#logout').onclick = run(async()=>{await api('logout','POST');loggedIn(false);});
  run(async()=>{
    const res = await fetch('/api/admin/session');
    if (res.ok) await refresh();
  })();
}
