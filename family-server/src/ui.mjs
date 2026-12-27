import { readFileSync } from 'node:fs';
const css = readFileSync(new URL('./dashboard.css',import.meta.url),'utf8');

export function page(nonce) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Antigravity 家庭组</title>
<style nonce="${nonce}">${css}</style>
<div id="error" role="alert"></div>
<main><header>
<div class="row"><span class="logo">A</span><h1>Antigravity 家庭组</h1><small id="sync"></small>
<select id="interval" aria-label="自动刷新"><option value="30">30s</option><option value="60">60s</option><option value="0">手动</option></select>
<button id="refresh" title="刷新">↻</button></div>
<div class="row filters"><nav id="range" aria-label="统计范围"></nav><nav id="source" aria-label="来源"></nav><select id="device" aria-label="设备筛选"></select></div>
<div class="row"><a id="export" download>导出 CSV</a><button id="theme" aria-label="切换主题"></button>
<button id="admin" class="primary">家庭组管理</button><a id="logout" class="plain" href="/cdn-cgi/access/logout">退出</a></div>
</header><div id="deviceBanner" hidden></div><div id="cards"></div><div class="content">
<section><div class="head"><h2 id="rankingTitle">成员配额与已上报用量</h2><nav id="rankMode" aria-label="排行方式"></nav></div>
<div id="ranking"></div><div id="events"></div></section>
<aside><section><div class="head"><h2 id="chartTitle"></h2><nav id="period"></nav></div><div id="chart"></div></section>
<section><div class="head"><h2>模型使用占比</h2><small id="modelScope"></small></div><div id="models"></div></section></aside></div>
<footer>隐私承诺：客户端仅只读扫描本地 SQLite 数值元数据，绝不上传 Prompt、代码、文件路径或 Google 凭据。</footer>
</main>
<dialog aria-label="家庭组管理"><div class="head"><h1>家庭组管理</h1><button id="close" aria-label="关闭">✕</button></div>
<nav id="tabs"></nav><div id="manage"></div></dialog>
<script nonce="${nonce}">(${dashboard.toString()})()</script></html>`;
}

function dashboard() {
  const $ = selector => document.querySelector(selector);
  const main = $('main'), drawer = $('dialog'), error = $('#error');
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
  const tok = n => n>=1e12 ? (n/1e12).toFixed(2)+'T' : n>=1e9 ? (n/1e9).toFixed(2)+'B' : n>=1e6 ? (n/1e6).toFixed(2)+'M' : n>=1000 ? (n/1000).toFixed(1)+'k' : String(n);
  const names = {gemini:'Gemini',claude:'Claude'};
  const sourceNames = {all:'全部',desktop:'桌面',ide:'IDE',cli:'CLI'};
  const ranges = {today:'今天',week:'本周',month:'本月','24h':'24H','7d':'7D','30d':'30D','90d':'90D'};
  const tabs = ['待批准设备','家庭白名单','已登记设备','价格与阈值'];
  const colors = ['#E85A3C','#5087DA','#28A38D','#9970D7','#E2A33E','#D36692','#5AA6BD','#96A34D'];
  const color = m => colors[m.colorIndex%colors.length];
  const expanded = new Set();
  let range='today',source='all',device='all',rankMode='member',period='hour',tab=0,generation=0,timer,drawerVersion=0;
  function theme(value) {
    document.documentElement.dataset.theme = value;
    $('#theme').textContent = value==='dark'?'☀':'☾';
  }
  // 浏览器禁用站点存储时，仍可手动切换主题。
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
  function showError(e) {
    if (main.hidden) return;
    error.textContent = e.message;
    if (!e.authStatus) return;
    generation++;
    clearInterval(timer);
    drawer.close();
    document.body.prepend(error);
    main.hidden = true;
    if (e.authStatus === 401) error.append(button('重新验证',()=>location.reload()));
  }
  async function api(path,method='GET',body) {
    const response = await fetch('/api/admin/'+path,{method,headers:{
      'X-Requested-With':'family-admin','Content-Type':'application/json'},body:JSON.stringify(body)});
    const message = {401:'CF 验证会话已过期',403:'当前邮箱无管理权限',503:'身份校验服务暂时不可用'}[response.status];
    if (message) throw Object.assign(new Error(message),{authStatus:response.status});
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(({rate_limited:'尝试次数过多，请稍后再试',
      member_has_devices:'该成员仍有关联设备，请先转移设备',email_exists:'邮箱已登记',
      invalid_request:'请检查输入内容'})[data.error] || '请求未完成，请刷新重试'),{status:response.status});
    return data;
  }
  function run(fn) {
    return async event => {
      event?.preventDefault();
      $('#error').textContent = '';
      try { await fn(); } catch (e) { showError(e); }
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
  const status = d => d.revokedAtMs?'已撤销':d.online?'在线':'离线';
  const platform = d => [d.platform,d.arch,d.maskedIp,d.ipCountry].filter(Boolean).join(' · ');
  const selectDevice = id => refresh(range,source,id);
  const statusBadge = d => el('mark',status(d),d.online?'ok':d.revokedAtMs?'':'neutral');
  const deltaLabel = d => d.deltaTokensPct==null?'上期无用量':(d.deltaTokensPct>0?'+':'')+pct(d.deltaTokensPct)+' 较上期';
  const deviceMix = d => Object.entries(d.sourceMix).filter(([,v])=>v>0).map(([k,v])=>sourceNames[k.slice(0,-3)]+' '+pct(v)).join(' · ') || '暂无活跃端';
  function banner(d) {
    const root = $('#deviceBanner');
    root.hidden = !d;
    root.replaceChildren();
    if (d) root.append(box('head',box('row',el('h2',d.label),statusBadge(d)),button('← 返回全部设备',()=>selectDevice('all'))),
      box('row',el('b',d.memberName+' · '+d.memberMaskedEmail),el('small',platform(d)),
        el('small','最后在线 '+time(d.lastSeenMs)),el('b','占全组 '+pct(d.reportedSharePct))));
  }
  function cards({summary:s,pools,selectedDevice:d}) {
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
    const planNote = d ? ' · 占全组 '+pct(s.deviceSharePct)+(s.devicePlanCostCny!=null?' · 摊订阅 '+cny(s.devicePlanCostCny):'') : s.periodPlanCostCny != null
      ? ' · 本期订阅 '+cny(s.periodPlanCostCny)+'（月费 ¥'+Number(s.monthlyPlanCostCny.toFixed(2))+(s.valueMultiple != null ? '，约 '+s.valueMultiple.toFixed(1)+'× 零售价' : '')+'）'
      : ' · 未设月费（管理 → 价格与阈值可配置）';
    card(ranges[range]+(d?' · '+d.label:(/^\d/.test(ranges[range])?' ':'')+'家庭总用量'),times.length?'最近重置 '+countdown(Math.min(...times)):'',box('',total,badge),
      s.calls.toLocaleString()+' 轮 · 参考 '+money(s.costUsd)+'（约 '+cny(s.costCny)+'）'+planNote);
    const alerts = [];
    if (s.totalDropEvents) alerts.push('未归因 '+pct(s.totalUnattributedPct)+' · '+s.totalDropEvents+' 次');
    if (s.overLimitCount) alerts.push(s.overLimitCount+' 人超限');
    const observed = Object.values(pools).some(p=>p.lastObservedAtMs);
    if (d) card('设备状态与周额度',d.memberName,
      box('',box('row',statusBadge(d),...(s.totalDropEvents?[el('mark','全组未归因 '+pct(s.totalUnattributedPct))]:[])),
        weekly(d,pools)),
      platform(d) || '最后在线 '+time(d.lastSeenMs));
    else card('共享池与黑洞状态','在线 '+s.onlineDevices+'/'+s.approvedDevices+' (待批 '+s.pendingCount+')',
      box('row',...(alerts.length?alerts.map(a=>el('mark',a)):[observed?el('mark','●  状态正常','ok'):el('small','等待额度观测')])),
      '按当前重置周期内同池用量分摊');
    const mix = Object.entries(s.sourceMix).map(([k,v])=>sourceNames[k]+' '+Math.round(v.pct)+'%');
    card('缓存命中与端侧',mix.join(' · '),el('div',s.cacheHitPct.toFixed(1)+'%','big'),
      '省约参考 '+(s.unpricedCacheRead && s.unpricedCacheRead===s.cacheRead?'—':money(s.cacheSavedUsd)+'（约 '+cny(s.cacheSavedCny)+'）')+
      (s.unpricedCacheRead?'（仅已定价）':'')+' · 思考 '+tok(s.thinkTok));
  }
  function weekly(entry,pools) {
    const limit = entry.quotaLimitPct ?? 100;
    return box('weekly',...Object.entries(entry.poolBreakdown).map(([key,part])=>{
      const used = part.weeklyPoolPct, over = used > limit;
      const label = pools[key].lastObservedAtMs ? pct(used)+' / '+pct(limit) : '待同步';
      return box(over?'danger':'',box('head',el('span',names[key]),el('b',label+(over?' 超限':''))),
        bar([[100*used/limit,over?'var(--bad)':key==='gemini'?colors[1]:colors[2]]]));
    }));
  }
  const effortNames = {xhigh:'Extra High',high:'High',medium:'Medium',low:'Low',minimal:'Minimal',max:'Max',unspecified:'未记档'};
  const effortLabel = part => effortNames[part.effort]+' '+pct(part.sharePct);
  function modelLabel(m) {
    const label = box('row modelLabel',el('b',m.baseModel),el('span',effortNames[m.effort],'tier'));
    label.title = m.model;
    return label;
  }
  function modelSummary(entry) {
    const node = box('modelSummary');
    for (const m of entry.topModels) node.append(box('head',modelLabel(m),el('span',pct(m.sharePct))));
    if (entry.effortBreakdown.length) node.append(el('small','档次 · '+entry.effortBreakdown.map(effortLabel).join(' · ')));
    else node.append(el('small','暂无模型用量'));
    node.append(el('small',deviceMix(entry)),el('small','缓存命中率 '+pct(entry.cacheHitPct)));
    return node;
  }
  function memberRanking({members,pools,summary:s}) {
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
    row(['家庭成员','本周期周额度','占比与换算金额 ↓','Tokens / 轮次','主要模型与端'],'th');
    for (const m of members) {
      const name = el('button',null,'name');
      const shareCell = box('',el('b',pct(m.reportedSharePct)),el('small',money(m.costUsd)+' · '+cny(m.costCny)));
      if (hasPlan && m.planCostCny != null) shareCell.append(el('small','摊订阅 '+cny(m.planCostCny)));
      shareCell.title = '占比 '+pct(m.reportedSharePct)+' · 参考 '+money(m.costUsd)+'（约 '+cny(m.costCny)+'）'+
        (hasPlan && m.planCostCny != null?' · 摊订阅 '+cny(m.planCostCny):'');
      const tr = row([box('',name,el('small',m.maskedEmail)),weekly(m,pools),
        shareCell,
        box('',el('b',tok(m.totalTokens)),el('small',m.calls+' 轮')),
        modelSummary(m)]);
      tr.className = 'member';
      const list = box('');
      for (const d of m.devices) {
        list.append(box('device',
          box('head',box('row',el('b',d.label),statusBadge(d),el('span','占全组 '+pct(d.reportedSharePct)),el('small',deltaLabel(d))),
            button('查看单机分析 →',()=>selectDevice(d.deviceId))),
          box('deviceStats',box('',el('b','本周期周额度'),weekly(d,pools)),
            box('',el('b',tok(d.totalTokens)+' Tokens · '+d.calls+' 轮'),
              el('span','参考 '+money(d.costUsd)+' / '+cny(d.costCny)+' · 摊订阅 '+(d.planCostCny==null?'未设置':cny(d.planCostCny))),
              el('small','输入 '+tok(d.inTok)+' · 缓存读 '+tok(d.cacheRead)+' · 缓存写 '+tok(d.cacheWrite)),
              el('small','输出 '+tok(d.outTok)+' · 思考 '+tok(d.thinkTok)+' · 缓存命中率 '+pct(d.cacheHitPct))),
            modelSummary(d)),
          el('small',[platform(d),'最后在线 '+time(d.lastSeenMs)].filter(Boolean).join(' · '))));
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
  }
  function eventsFor(pools) {
    const events = $('#events');
    events.replaceChildren();
    const alert = box('alert',el('b','未归因异常掉额时段'));
    for (const [k,p] of Object.entries(pools)) {
      for (const e of p.dropEvents) alert.append(el('p',names[k]+' · '+time(e.startMs)+' — '+time(e.endMs)+
        ' · 掉额 '+pct(e.dropPct)+' · 未归因 '+pct(e.unattributedPct)+' · '+(e.reason==='no_usage_reported'?'无用量上报':'上报用量不足')));
    }
    if (alert.childElementCount>1) events.append(alert);
  }
  function tableFor(headers,rows) {
    const table = el('table');
    for (const [i,cells] of [headers,...rows].entries()) {
      const tr = table.insertRow();
      for (const value of cells) {
        const cell = el(i?'td':'th');
        cell.append(value);
        tr.append(cell);
      }
    }
    return table;
  }
  function deviceRanking(data) {
    const root = $('#ranking'), legend = box('legend','已上报设备占比');
    const stack = data.devices.map(d=>[d.reportedSharePct,color(d),d.label+' · '+d.memberName+' '+pct(d.reportedSharePct)]);
    for (const [,fill,title] of stack) legend.append(box('row',dot(fill),el('span',title)));
    if (!data.devices.length) return root.replaceChildren(el('p','暂无已登记设备，请在家庭组管理中批准设备','empty'));
    const table = tableFor(['设备 / 成员','本周期周额度','占比与换算金额 ↓','Tokens / 轮次','主要模型与端'],
      data.devices.map(d=>[
        box('',box('row',dot(color(d)),button(d.label,()=>selectDevice(d.deviceId),'name')),box('row',dot(d.online?'var(--good)':d.revokedAtMs?'var(--bad)':'var(--dim)'),el('small',status(d)+' · '+d.memberName))),
        weekly(d,data.pools),
        box('',el('b',pct(d.reportedSharePct)),el('small',money(d.costUsd)+' / '+cny(d.costCny)),
          ...(d.planCostCny!=null?[el('small','摊订阅 '+cny(d.planCostCny))]:[])),
        box('',el('b',tok(d.totalTokens)),el('small',d.calls+' 轮'),el('small',deltaLabel(d))),
        modelSummary(d)
      ]));
    [...table.rows].slice(1).forEach((row,i)=>{
      row.className='member';
      row.onclick=run(()=>selectDevice(data.devices[i].deviceId));
      row.querySelector('button').addEventListener('click',event=>event.stopPropagation());
    });
    root.replaceChildren(bar(stack,true),legend,box('scroll',table));
  }
  function deviceDetail(data) {
    const d = data.selectedDevice, root = $('#ranking');
    const table = tableFor(['端侧','Tokens / 占比','输入 / 缓存读 / 缓存写','输出 / 思考','缓存命中 / 轮次','参考金额'],
      Object.entries(d.bySource).map(([k,v])=>[
        el('b',sourceNames[k]),box('',el('b',tok(v.totalTokens)+' · '+pct(v.sharePct)),bar([[v.sharePct,color(d)]])),
        box('',el('small','输入 '+tok(v.inTok)),el('small','读 '+tok(v.cacheRead)),el('small','写 '+tok(v.cacheWrite))),
        box('',el('small','输出 '+tok(v.outTok)),el('small','思考 '+tok(v.thinkTok))),
        box('',el('b',pct(v.cacheHitPct)),el('small',v.calls+' 轮')),
        box('',el('b',money(v.costUsd)),el('small',cny(v.costCny)))
      ]));
    const pools = box('devicePools',...Object.entries(d.poolBreakdown).map(([k,v])=>
      box('poolDetail',el('h2',names[k]+' 池'),el('b',tok(v.totalTokens)+' Tokens · '+v.calls+' 轮'),
        el('small',money(v.costUsd)+' / '+cny(v.costUsd*data.summary.usdCnyRate)),
        el('small','占该池全组 '+pct(v.sharePct)),bar([[v.sharePct,k==='gemini'?colors[1]:colors[0]]]),
        el('b','本周期周额度消耗 '+(data.pools[k].lastObservedAtMs?pct(v.weeklyPoolPct):'待同步')))));
    root.replaceChildren(el('h2','按端侧拆解','subheading'),box('scroll',table),el('h2','模型池周额度','subheading'),pools,
      el('h2','快速切换设备','subheading'),box('row quickDevices',button('全部设备',()=>selectDevice('all')),
        ...data.devices.map(item=>button(item.label+' · '+item.memberName,()=>selectDevice(item.deviceId),item.deviceId===d.deviceId?'selected':''))));
  }
  function ranking(data) {
    $('#rankMode').hidden = !!data.selectedDevice;
    $('#rankingTitle').textContent = data.selectedDevice?'单机明细分析':rankMode==='member'?'成员配额与已上报用量':'设备配额与已上报用量';
    pills('rankMode',{member:'按成员',device:'按设备'},rankMode,k=>{rankMode=k;ranking(data);chart(data);});
    if (data.selectedDevice) deviceDetail(data);
    else if (rankMode==='device') deviceRanking(data);
    else memberRanking(data);
    eventsFor(data.pools);
  }
  function chart(data) {
    pills('period',{hour:'24 小时',day:'按日走势'},period,k=>{period=k;chart(data);});
    const hourly = period==='hour';
    const single = data.selectedDevice, deviceChart = !!single || rankMode==='device';
    $('#chartTitle').textContent = (hourly?'最近 24 小时':'每日')+(single?'设备用量':deviceChart?'设备用量占比':'用量占比')+(hourly?'节律':'走势');
    const points = hourly?data.rhythm24h:data.dailySeries;
    function svg(tag,attrs,text) {
      const node = document.createElementNS('http://www.w3.org/2000/svg',tag);
      for (const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
      if (text!=null) node.textContent = text;
      return node;
    }
    const plot = svg('svg',{viewBox:'0 0 520 185',role:'img','aria-label':$('#chartTitle').textContent});
    const hasData = points.some(p=>p.totalTokens);
    const peak = Math.max(...points.map(p=>p.totalTokens),1);
    const left = single ? 56 : 42;
    for (let p=0;p<=100;p+=single?50:25) {
      const y = 155-p*1.4;
      plot.append(svg('line',{x1:left,y1:y,x2:520,y2:y,stroke:'var(--line)','stroke-dasharray':'4 3'}),
        svg('text',{x:left-6,y:y+4,'text-anchor':'end'},single?(hasData?tok(Math.round(peak*p/100)):p===0?'0':''):p+'%'));
    }
    const step = (516-left)/points.length;
    points.forEach((point,i)=>{
      const x = left+i*step, label = point.label || point.day;
      let bottom = 155;
      if (i%Math.ceil(points.length/8)===0)
        plot.append(svg('text',{x:x+step/2,y:177,'text-anchor':'middle'},hourly?label.slice(0,2):label));
      const key = deviceChart?'deviceId':'memberId';
      const parts = new Map((deviceChart?point.byDevice:point.byMember).map(p=>[p[key],p]));
      for (const m of single?[single]:deviceChart?data.devices:data.members) {
        const part = parts.get(m[key]);
        if (!part?.tokens) continue;
        const height = single?part.tokens/peak*140:part.sharePct*1.4;
        bottom -= height;
        const rect = svg('rect',{x:x+step*.14,y:bottom,width:step*.72,height,rx:1.5,fill:color(m)});
        const rate = data.summary.usdCnyRate || 7.2;
        rect.append(svg('title',{},[label,deviceChart?m.label+' · '+m.memberName:m.displayName,...(single?[]:[pct(part.sharePct)]),tok(part.tokens)+' Tokens',money(part.costUsd)+' / '+cny(part.costUsd*rate)].join(' · ')));
        plot.append(rect);
      }
    });
    if (!hasData) plot.append(svg('text',{x:(left+520)/2,y:75,'text-anchor':'middle'},'暂无上报用量'));
    $('#chart').replaceChildren(plot);
  }
  function models({modelBreakdown,summary:s,selectedDevice}) {
    const scope = selectedDevice?.label ?? '全部设备';
    $('#modelScope').textContent = scope+' · 内置参考定价 · $/1M In/Out/Cache';
    const root = $('#models');
    root.replaceChildren();
    if (!modelBreakdown.length) root.append(el('p','暂无模型用量','empty'));
    for (const m of modelBreakdown) {
      root.append(box('model',box('head',modelLabel(m),el('b',pct(m.sharePct)+' ('+money(m.costUsd)+' / '+cny(m.costCny)+')')),
        bar([[m.sharePct,m.poolKey==='gemini'?colors[1]:colors[0]]]),
        box('head',el('small',tok(m.totalTokens)+' · '+m.calls+' 轮'),el('small',m.pricingLabel || '暂无定价'))));
    }
    const tiers = box('legend');
    const segments = s.effortBreakdown.map(part=>{
      const fill = colors[Object.keys(effortNames).indexOf(part.effort)];
      const text = effortLabel(part);
      tiers.append(box('row',dot(fill),el('span',text)));
      return [part.sharePct,fill,text];
    });
    root.append(box('composition',box('head',el('b','思考档次分布'),el('small',scope)),bar(segments,true),tiers));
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
    root.append(box('composition',box('head',el('b','Token 构成'),el('small',scope)),bar(parts,true),legend));
  }
  async function save(path,method,data) {
    await api(path,method,data);
    await Promise.all([refresh(),loadDrawer()]);
  }
  function editor(parent,title,fields,submit,fn,removeText,remove) {
    const form = el('form');
    const inputs = {};
    let collab, syncRules;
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
        if (key === 'collabEnabled') collab = input;
        if (key === 'collabSyncRules') syncRules = input;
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
    if (collab && syncRules) {
      const update = () => { syncRules.disabled = !collab.checked; };
      collab.onchange = update;
      update();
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
          d.revokedAtMs?'已撤销':pending?'':!d.collabEnabled?'公司协同已关闭':
          d.collabSyncRules===false?'公司协同已开启（不下发规则与技能）':'公司协同已开启'].filter(Boolean).join(' · ');
        editor(root,title,[['memberId','成员',d.memberId,members],['displayLabel','标签',d.displayLabel ?? d.hostname],
          ['isFamilyDedicated','家庭专用',d.isFamilyDedicated],['canReportQuota','可上报额度',d.canReportQuota],
          ['collabEnabled','公司协同',!pending && d.collabEnabled],
          ['collabSyncRules','下发规则与技能',d.collabSyncRules ?? true]],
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
      if (e.authStatus) showError(e);
    }),delay*1000);
  }
  async function refresh(nextRange=range,nextSource=source,nextDevice=device) {
    const current = ++generation;
    const query = '?'+new URLSearchParams({range:nextRange,source:nextSource,device:nextDevice});
    let data;
    try { data = await api('overview'+query); }
    catch (e) {
      if (current!==generation) return;
      if (e.status===404 && nextDevice!=='all') return refresh(nextRange,nextSource,'all');
      throw e;
    }
    if (current!==generation) return;
    range = nextRange;
    source = nextSource;
    device = nextDevice;
    $('#device').replaceChildren(new Option('全部设备 ('+data.devices.length+')','all'),
      ...data.devices.map(d=>new Option(d.label+' · '+d.memberName+' · '+status(d),d.deviceId)));
    $('#device').value = device;
    banner(data.selectedDevice);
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
  $('#device').onchange = run(()=>selectDevice($('#device').value));
  $('#interval').onchange = schedule;
  $('#refresh').onclick = run(refresh);
  run(refresh)();
}
