import { defaults, rules } from './config.mjs';

export const pools = ['gemini', 'claude'];
export const ranges = ['today','week','month','24h','7d','30d','90d'];
const day = 86400000;
const hour = 3600000;
const offset = rules.统计时区偏移小时 * hour;
export const cycleMs = rules.额度周期天数 * day;
export const tolerance = rules.重置时间容差分钟 * 60000;

export function resolvePoolKey(model) {
  if (/(?:^|[^a-z])argon(?:$|[^a-z])/i.test(model)) return 'gemini';
  if (/claude|sonnet|opus|haiku|anthropic|gpt|openai|perplexity|fable|(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])|^3p(?:$|[-_])/i.test(model)) return 'claude';
  return /gemini|hydrogen|helium|carbon|neon|orchestrator/i.test(model) ? 'gemini' : null;
}

export function computeWeightedTokens({ inTok, cacheWrite, cacheRead, outTok }) {
  return Math.round(inTok + cacheWrite * 1.25 + cacheRead * 0.1 + outTok * 5);
}

export function rangeStart(range, now) {
  if (range === '24h') return Math.floor(now / hour) * hour - 23 * hour;
  const local = new Date(now + offset);
  const days = {today:0,week:(local.getUTCDay()+6)%7,month:local.getUTCDate()-1,'7d':6,'30d':29,'90d':89};
  return local.setUTCHours(0,0,0,0) - offset - days[range] * day;
}

export function detectDrop(prev, curr, prior, config) {
  if (!prev) return null;
  const drop = prev.remaining_pct - curr.remainingPct;
  if (drop < config.minDropPct || drop <= 0) return null;
  const cost = Math.max(0, curr.cost - prev.reported_cost_usd);
  const weighted = Math.max(0, curr.weighted - prev.reported_weighted_tok);
  if (cost <= config.noUsageCostUsd && weighted <= config.noUsageWeighted)
    return { drop, cost, weighted, unattributed: drop, reason: 'no_usage_reported' };
  if (prior > 0 && cost < drop * prior * (1 - config.explainTolerance))
    return { drop, cost, weighted, unattributed: Math.max(0, drop - cost / prior), reason: 'under_reported_drop' };
  return null;
}

export function poolCard(snapshot, prior, events, config) {
  const usedPct = snapshot?.used_pct ?? 0;
  const cost = snapshot?.observed_cost_usd ?? snapshot?.reported_cost_usd ?? 0;
  const unattributedPct = Math.min(usedPct, events.reduce((sum,e) => sum + e.unattributedPct, 0));
  const attributablePct = usedPct - unattributedPct;
  const isEstimated = !snapshot || cost < config.minCycleCostUsd || usedPct < config.minUsedPct;
  return { remainingPct: snapshot?.remaining_pct ?? null, usedPct, resetAtMs: snapshot?.reset_at_ms || null,
    idleFull: snapshot?.remaining_pct === 100 && !snapshot.reset_at_ms,
    remaining5hPct: snapshot?.remaining_5h_pct ?? null, reset5hAtMs: snapshot?.reset_5h_at_ms ?? null,
    lastObservedAtMs: snapshot?.observed_at_ms ?? null, unattributedPct, attributablePct, isEstimated,
    costPer1PctUsed: isEstimated || !attributablePct ? prior : cost / attributablePct,
    priorCostPer1Pct: prior, dropEvents: events };
}

const sources = ['desktop','ide','cli'];
const percent = (n,d) => d ? n / d * 100 : 0;
const cacheHit = t => percent(t.cacheRead,Math.max(1,t.inTok+t.cacheRead+t.cacheWrite));
const mix = () => Object.fromEntries(sources.map(s => [s,{tokens:0,calls:0}]));
const totals = () => ({totalTokens:0,costUsd:0,weightedTokens:0,calls:0,inTok:0,cacheRead:0,cacheWrite:0,outTok:0,thinkTok:0});
const fields = Object.keys(totals());
const breakdown = () => ({gemini:totals(),claude:totals()});
function add(target,row) {
  for (const key of fields) target[key] += row[key];
}
function share(part,total) {
  const metric = total.costUsd ? 'costUsd' : 'weightedTokens';
  return percent(part[metric],total[metric]);
}

const deviceModelShare = (part,total) => total.costUsd || total.weightedTokens ? share(part,total) : percent(part.totalTokens,total.totalTokens);

export function parseModelEffort(model) {
  const suffix = /-(extra-high|xhigh|high|medium|low|minimal|max)$/i.exec(model);
  if (!suffix) return {baseModel:model,effort:'unspecified'};
  return {baseModel:model.slice(0,suffix.index),effort:suffix[1].toLowerCase().replace('extra-high','xhigh')};
}

function modelStats(target,models,rate) {
  const efforts = new Map();
  const ranked = [...models.values()].map(row=>{
    const {model,totalTokens,calls,costUsd} = row;
    const {baseModel,effort} = parseModelEffort(model);
    if (!efforts.has(effort)) efforts.set(effort,{effort,...totals()});
    add(efforts.get(effort),row);
    return {model,baseModel,effort,totalTokens,calls,costUsd,costCny:costUsd*rate,sharePct:deviceModelShare(row,target)};
  }).sort((a,b)=>b.sharePct-a.sharePct);
  target.effortBreakdown = [...efforts.values()].map(row=>({
    effort:row.effort,totalTokens:row.totalTokens,calls:row.calls,costUsd:row.costUsd,
    costCny:row.costUsd*rate,sharePct:deviceModelShare(row,target)
  })).sort((a,b)=>b.sharePct-a.sharePct);
  target.topModels = ranked.slice(0,3);
  target.topModel = ranked[0]?.model ?? null;
  target.topModelPct = ranked[0]?.sharePct ?? 0;
  return ranked;
}

function usageItem(row) {
  return {...row,costUsd:effectiveRowCostUsd(row),totalTokens:row.inTok+row.cacheRead+row.cacheWrite+row.outTok};
}

function pricing(model,ms) {
  const key = model.toLowerCase().replace(/[()._\s-]+/g,'-').replace(/^-|-$/g,'')
    .replace(/(?:-(?:tiered|extra-high|xhigh|high|medium|low|minimal|max|n|thinking|preview|latest|\d{8}))+$/,'');
  const rates = Object.hasOwn(rules.参考定价,key) ? rules.参考定价[key] : undefined;
  if (!rates) return undefined;
  const until = Object.hasOwn(rules.半价截止日,key) ? rules.半价截止日[key] : undefined;
  return until && ms < Date.parse(until) ? rates.map(x=>x/2) : rates;
}
const maskEmail = email => email.replace(/^([^@]{1,2})[^@]*@/u,'$1***@');
function maskIp(ip) {
  if (!ip) return null;
  const v4 = /^(?:::ffff:)?(\d+\.\d+)\.\d+\.\d+$/i.exec(ip);
  if (v4) return v4[1]+'.*.*';
  return ip.includes(':') ? ip.split(':').slice(0,2).join(':')+':*:*' : '***';
}

export function effectiveRowCostUsd(row, ms = Date.parse(row.hourBucket)) {
  const costUsd = row.costUsd ?? row.estCostUsd ?? 0;
  if (costUsd !== 0) return costUsd;
  const rates = pricing(row.model, ms);
  if (!rates) return costUsd;
  const inTok = row.inTok ?? 0;
  const cacheWrite = row.cacheWrite ?? 0;
  const cacheRead = row.cacheRead ?? 0;
  const outTok = row.outTok ?? 0;
  if (!(inTok || cacheWrite || cacheRead || outTok)) return costUsd;
  const cwRate = /claude|sonnet|opus|haiku|anthropic/i.test(row.model) ? rates[0] * 1.25 : rates[0];
  return (inTok * rates[0] + cacheWrite * cwRate + cacheRead * rates[2] + outTok * rates[1]) / 1e6;
}

export function windowBounds(range,now) {
  const start = rangeStart(range,now);
  const today = rangeStart('today',now);
  const days = range === '90d' ? 90 : ['month','30d'].includes(range) ? 30 : 7;
  const previousDays = {today:1,'24h':1,week:7,'7d':7,'30d':30,'90d':90};
  const previous = range === 'month' ? rangeStart('month',start-day) : start-previousDays[range]*day;
  return {start,previous,days,firstDay:today-(days-1)*day,firstHour:rangeStart('24h',now)};
}

function series(length) {
  return Array.from({length},()=>({totalTokens:0,totalCostUsd:0,parts:new Map(),devices:new Map()}));
}
function accumulate(point,id,deviceId,row) {
  point.totalTokens += row.totalTokens;
  point.totalCostUsd += row.costUsd;
  for (const [map,key,value] of [[point.parts,'memberId',id],[point.devices,'deviceId',deviceId]]) {
    if (!map.has(value)) map.set(value,{[key]:value,tokens:0,costUsd:0});
    const part = map.get(value);
    part.tokens += row.totalTokens;
    part.costUsd += row.costUsd;
  }
}
function finish({totalTokens,totalCostUsd,parts,devices},label) {
  const shares = map => [...map.values()].map(p=>({...p,sharePct:percent(p.tokens,totalTokens)}));
  return {...label,totalTokens,totalCostUsd,byMember:shares(parts),byDevice:shares(devices)};
}

export function buildOverview({range,source,device='all',now,bounds,cards,members,devices,rows,cycleRows=[],pendingCount,config=defaults}) {
  const usdCnyRate = config?.usdCnyRate > 0 ? config.usdCnyRate : 7.2;
  const monthlyPlanCostCny = config?.monthlyPlanCostCny > 0 ? config.monthlyPlanCostCny : 0;
  const planDays = {today:1,'24h':1,week:7,'7d':7,month:30,'30d':30,'90d':90};
  const periodPlanCostCny = monthlyPlanCostCny > 0 ? monthlyPlanCostCny * planDays[range] / 30 : null;
  const all = breakdown(), models = new Map(), byDevice = new Map();
  const hours = series(24), days = series(bounds.days);
  const approved = devices.filter(d=>!d.revokedAtMs);
  const byMember = new Map(members.map(({id,displayName,email,isPrimary,quotaLimitPct})=>[id,{
    memberId:id,displayName,email,maskedEmail:maskEmail(email),isPrimary,quotaLimitPct,colorIndex:id-1,
    ...totals(),poolBreakdown:breakdown(),lastActiveMs:null,devices:[],deviceCount:0,
    models:new Map(),sourceMix:mix()
  }]));
  const summary = {...totals(),prevPeriodTokens:0,cacheSavedUsd:0,unpricedCacheRead:0,
    usdCnyRate,monthlyPlanCostCny,periodPlanCostCny,costCny:0,cacheSavedCny:0,valueMultiple:null,
    sourceMix:mix(),
    approvedDevices:approved.length,onlineDevices:approved.filter(d=>d.lastSeenMs>=now-rules.在线时长小时*hour).length,
    pendingCount,overLimitCount:0,totalUnattributedPct:0,totalDropEvents:0,
    primaryEmailMasked:[...byMember.values()].find(m=>m.isPrimary)?.maskedEmail ?? null};
  for (const card of Object.values(cards)) {
    summary.totalUnattributedPct += card.unattributedPct;
    summary.totalDropEvents += card.dropEvents.length;
  }
  for (const {lastIp,email,...d} of devices) {
    const m = byMember.get(d.memberId);
    const device = {...d,maskedIp:maskIp(lastIp),label:d.displayLabel || d.hostname,...totals(),bySource:Object.fromEntries(sources.map(s=>[s,totals()])),poolBreakdown:breakdown(),
      quotaLimitPct:m.quotaLimitPct,memberName:m.displayName,memberMaskedEmail:m.maskedEmail,memberColorIndex:m.colorIndex,
      online:!d.revokedAtMs && d.lastSeenMs>=now-rules.在线时长小时*hour,
      prevPeriodTokens:0,cacheSavedUsd:0,unpricedCacheRead:0,models:new Map()};
    m.devices.push(device);
    m.deviceCount++;
    if (d.lastSeenMs > m.lastActiveMs) m.lastActiveMs = d.lastSeenMs;
    byDevice.set(d.deviceId,device);
  }
  for (const row of rows) {
    const ms = Date.parse(row.hourBucket);
    const d = byDevice.get(row.deviceId), m = byMember.get(d.memberId);
    const rates = pricing(row.model,ms);
    const item = usageItem(row);
    if ((device==='all' || device===d.deviceId) && ms >= bounds.firstHour) accumulate(hours[(ms-bounds.firstHour)/hour],m.memberId,d.deviceId,item);
    if ((device==='all' || device===d.deviceId) && ms >= bounds.firstDay) accumulate(days[Math.floor((ms-bounds.firstDay)/day)],m.memberId,d.deviceId,item);
    if (ms < bounds.start) {
      if (ms >= bounds.previous) {
        summary.prevPeriodTokens += item.totalTokens;
        d.prevPeriodTokens += item.totalTokens;
      }
      continue;
    }
    for (const target of [summary,d]) {
      if (rates) target.cacheSavedUsd += item.cacheRead*(rates[0]-rates[2])/1e6;
      else target.unpricedCacheRead += item.cacheRead;
    }
    for (const map of [models,d.models]) {
      if (!map.has(item.model)) map.set(item.model,{model:item.model,poolKey:item.pool,...totals(),prices:new Set()});
      const model = map.get(item.model);
      if (rates) model.prices.add(rates.map(x=>'$'+x).join('/'));
      add(model,item);
    }
    if (!m.models.has(item.model)) m.models.set(item.model,{model:item.model,...totals()});
    for (const target of [summary,d,m,d.bySource[item.source],d.poolBreakdown[item.pool],m.poolBreakdown[item.pool],all[item.pool],m.models.get(item.model)])
      add(target,item);
    for (const target of [summary,m]) {
      target.sourceMix[item.source].tokens += item.totalTokens;
      target.sourceMix[item.source].calls += item.calls;
    }
  }
  // 端侧筛选只影响分子，分母始终包含该池当前周期的全部设备和端。
  const cycleTotals = breakdown();
  for (const row of cycleRows) {
    const item = usageItem(row);
    add(cycleTotals[row.pool],item);
    if (source !== 'all' && row.source !== source) continue;
    const d = byDevice.get(row.deviceId);
    for (const entry of [d,byMember.get(d.memberId)]) {
      const part = entry.poolBreakdown[row.pool];
      part.cycle ??= totals();
      add(part.cycle,item);
    }
  }
  for (const entry of [...byMember.values(),...byDevice.values()]) {
    modelStats(entry,entry.models,usdCnyRate);
    for (const pool of pools) {
      const part = entry.poolBreakdown[pool];
      const cycle = part.cycle ?? totals();
      delete part.cycle;
      part.sharePct = share(part,all[pool]);
      part.cycleTokens = cycle.totalTokens;
      part.cycleCostUsd = cycle.costUsd;
      part.cycleWeightedTokens = cycle.weightedTokens;
      part.cycleCalls = cycle.calls;
      part.cycleSharePct = share(cycle,cycleTotals[pool]);
      part.weeklyPoolPct = part.cycleSharePct / 100 * cards[pool].attributablePct;
      part.estimatedPoolPct = part.weeklyPoolPct;
      part.isEstimated = cards[pool].isEstimated;
    }
    entry.estimatedWeeklyPoolPct = Math.max(...pools.map(p=>entry.poolBreakdown[p].weeklyPoolPct));
  }
  const selectedDevice = device==='all' ? null : byDevice.get(device);
  const selectedModels = selectedDevice?.models;
  for (const d of byDevice.values()) {
    d.reportedSharePct = share(d,summary);
    d.cacheHitPct = cacheHit(d);
    d.cacheSavedCny = d.cacheSavedUsd * usdCnyRate;
    d.deltaTokensPct = d.prevPeriodTokens ? percent(d.totalTokens-d.prevPeriodTokens,d.prevPeriodTokens) : null;
    delete d.models;
    for (const src of Object.values(d.bySource)) {
      src.costCny = src.costUsd * usdCnyRate;
      src.cacheHitPct = cacheHit(src);
      src.sharePct = percent(src.totalTokens,d.totalTokens);
    }
    d.sourceMix = Object.fromEntries(sources.map(s=>[s+'Pct',d.bySource[s].sharePct]));
    d.costCny = d.costUsd * usdCnyRate;
    d.planCostCny = periodPlanCostCny != null ? periodPlanCostCny * (share(d,summary) / 100) : null;
  }
  for (const m of byMember.values()) {
    m.reportedSharePct = share(m,summary);
    m.costCny = m.costUsd * usdCnyRate;
    m.planCostCny = periodPlanCostCny != null ? periodPlanCostCny * (m.reportedSharePct / 100) : null;
    m.overLimitPools = pools.filter(p=>m.quotaLimitPct && m.poolBreakdown[p].weeklyPoolPct > m.quotaLimitPct);
    m.overLimitRatio = m.overLimitPools.length ? m.estimatedWeeklyPoolPct/m.quotaLimitPct : null;
    if (m.overLimitRatio) summary.overLimitCount++;
    m.cacheHitPct = cacheHit(m);
    delete m.models;
    m.sourceMix = Object.fromEntries(sources.map(s=>[s+'Pct',percent(m.sourceMix[s].tokens,m.totalTokens)]));
  }
  summary.costCny = summary.costUsd * usdCnyRate;
  summary.cacheSavedCny = summary.cacheSavedUsd * usdCnyRate;
  summary.valueMultiple = (periodPlanCostCny && summary.costCny > 0) ? summary.costCny / periodPlanCostCny : null;
  summary.cacheHitPct = cacheHit(summary);
  summary.deltaTokensPct = summary.prevPeriodTokens ? percent(summary.totalTokens-summary.prevPeriodTokens,summary.prevPeriodTokens) : null;
  for (const src of Object.values(summary.sourceMix)) src.pct = percent(src.tokens,summary.totalTokens);
  const rankedDevices = [...byDevice.values()].sort((a,b)=>b.reportedSharePct-a.reportedSharePct || b.totalTokens-a.totalTokens || (b.lastSeenMs||0)-(a.lastSeenMs||0));
  rankedDevices.forEach((d,i)=>{d.colorIndex=i;});
  for (const m of byMember.values()) m.devices.sort((a,b)=>b.reportedSharePct-a.reportedSharePct || b.totalTokens-a.totalTokens || (b.lastSeenMs||0)-(a.lastSeenMs||0));
  if (selectedDevice) {
    const d = selectedDevice;
    for (const key of [...fields,'prevPeriodTokens','deltaTokensPct','cacheHitPct','cacheSavedUsd','cacheSavedCny','unpricedCacheRead','costCny'])
      summary[key] = d[key];
    summary.sourceMix = Object.fromEntries(sources.map(s=>[s,{tokens:d.bySource[s].totalTokens,calls:d.bySource[s].calls,pct:d.bySource[s].sharePct}]));
    summary.deviceSharePct = d.reportedSharePct;
    summary.devicePlanCostCny = d.planCostCny;
    summary.valueMultiple = (d.planCostCny > 0 && d.costCny > 0) ? d.costCny/d.planCostCny : null;
  }
  const currentModels = selectedModels ?? models;
  const modelBreakdown = modelStats(summary,currentModels,usdCnyRate).map(stats=>{
    const {prices,...row} = currentModels.get(stats.model);
    return {...row,...stats,pricingLabel:[...prices].sort().join(' · ') || null};
  });
  return {range,source,device,devices:rankedDevices,selectedDevice,summary,pools:cards,modelBreakdown,
    members:[...byMember.values()].sort((a,b)=>b.reportedSharePct-a.reportedSharePct),
    rhythm24h:hours.map((point,i)=>{
      const hourUtc = new Date(bounds.firstHour+i*hour).toISOString().replace('.000Z','Z');
      return finish(point,{hourUtc,label:new Date(bounds.firstHour+i*hour+offset).toISOString().slice(11,16)});
    }),
    dailySeries:days.map((point,i)=>finish(point,{day:new Date(bounds.firstDay+i*day+offset).toISOString().slice(5,10).replace('-','/')}))};
}
