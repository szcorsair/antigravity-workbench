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
  const cost = snapshot?.reported_cost_usd ?? 0;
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
  return Array.from({length},()=>({totalTokens:0,totalCostUsd:0,parts:new Map()}));
}
function accumulate(point,id,row) {
  point.totalTokens += row.totalTokens;
  point.totalCostUsd += row.costUsd;
  if (!point.parts.has(id)) point.parts.set(id,{memberId:id,tokens:0,costUsd:0});
  const part = point.parts.get(id);
  part.tokens += row.totalTokens;
  part.costUsd += row.costUsd;
}
function finish({totalTokens,totalCostUsd,parts},label) {
  const byMember = [...parts.values()].map(p=>({...p,sharePct:percent(p.tokens,totalTokens)}));
  return {...label,totalTokens,totalCostUsd,byMember};
}

export function buildOverview({range,source,now,bounds,cards,members,devices,rows,pendingCount,config=defaults}) {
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
    const device = {...d,maskedIp:maskIp(lastIp),label:d.displayLabel || d.hostname,...totals(),bySource:{},poolBreakdown:breakdown()};
    m.devices.push(device);
    m.deviceCount++;
    if (d.lastSeenMs > m.lastActiveMs) m.lastActiveMs = d.lastSeenMs;
    byDevice.set(d.deviceId,device);
  }
  for (const row of rows) {
    const ms = Date.parse(row.hourBucket);
    const d = byDevice.get(row.deviceId), m = byMember.get(d.memberId);
    const rates = pricing(row.model,ms);
    const costUsd = effectiveRowCostUsd(row,ms);
    const item = {...row,costUsd,totalTokens:row.inTok+row.cacheRead+row.cacheWrite+row.outTok};
    if (ms >= bounds.firstHour) accumulate(hours[(ms-bounds.firstHour)/hour],m.memberId,item);
    if (ms >= bounds.firstDay) accumulate(days[Math.floor((ms-bounds.firstDay)/day)],m.memberId,item);
    if (ms < bounds.start) {
      if (ms >= bounds.previous) summary.prevPeriodTokens += item.totalTokens;
      continue;
    }
    if (rates) summary.cacheSavedUsd += item.cacheRead*(rates[0]-rates[2])/1e6;
    else summary.unpricedCacheRead += item.cacheRead;
    if (!models.has(item.model)) models.set(item.model,{model:item.model,poolKey:item.pool,...totals(),prices:new Set()});
    const model = models.get(item.model);
    if (rates) model.prices.add(rates.map(x=>'$'+x).join('/'));
    if (!m.models.has(item.model)) m.models.set(item.model,{model:item.model,...totals()});
    const src = d.bySource[item.source] ??= totals();
    for (const target of [summary,d,m,src,d.poolBreakdown[item.pool],m.poolBreakdown[item.pool],all[item.pool],model,m.models.get(item.model)])
      add(target,item);
    for (const target of [summary,m]) {
      target.sourceMix[item.source].tokens += item.totalTokens;
      target.sourceMix[item.source].calls += item.calls;
    }
  }
  for (const entry of [...byMember.values(),...byDevice.values()]) {
    for (const pool of pools) {
      const part = entry.poolBreakdown[pool];
      part.sharePct = share(part,all[pool]);
      part.estimatedPoolPct = part.sharePct / 100 * cards[pool].attributablePct;
      part.isEstimated = cards[pool].isEstimated;
    }
  }
  for (const d of byDevice.values()) {
    d.costCny = d.costUsd * usdCnyRate;
    d.planCostCny = periodPlanCostCny != null ? periodPlanCostCny * (share(d,summary) / 100) : null;
  }
  for (const m of byMember.values()) {
    m.reportedSharePct = share(m,summary);
    m.costCny = m.costUsd * usdCnyRate;
    m.planCostCny = periodPlanCostCny != null ? periodPlanCostCny * (m.reportedSharePct / 100) : null;
    m.estimatedWeeklyPoolPct = pools.reduce((sum,p)=>sum+m.poolBreakdown[p].estimatedPoolPct,0);
    m.overLimitRatio = m.quotaLimitPct && m.estimatedWeeklyPoolPct > m.quotaLimitPct ? m.estimatedWeeklyPoolPct/m.quotaLimitPct : null;
    if (m.overLimitRatio) summary.overLimitCount++;
    m.cacheHitPct = cacheHit(m);
    const top = [...m.models.values()].sort((a,b)=>share(b,m)-share(a,m))[0];
    m.topModel = top?.model ?? null;
    m.topModelPct = top ? share(top,m) : 0;
    delete m.models;
    m.sourceMix = Object.fromEntries(sources.map(s=>[s+'Pct',percent(m.sourceMix[s].tokens,m.totalTokens)]));
  }
  summary.costCny = summary.costUsd * usdCnyRate;
  summary.cacheSavedCny = summary.cacheSavedUsd * usdCnyRate;
  summary.valueMultiple = (periodPlanCostCny && summary.costCny > 0) ? summary.costCny / periodPlanCostCny : null;
  summary.cacheHitPct = cacheHit(summary);
  summary.deltaTokensPct = summary.prevPeriodTokens ? percent(summary.totalTokens-summary.prevPeriodTokens,summary.prevPeriodTokens) : null;
  for (const src of Object.values(summary.sourceMix)) src.pct = percent(src.tokens,summary.totalTokens);
  const modelBreakdown = [...models.values()].map(({prices,...m})=>({...m,sharePct:share(m,summary),
    costCny:m.costUsd*usdCnyRate,
    pricingLabel:[...prices].sort().join(' · ') || null})).sort((a,b)=>b.sharePct-a.sharePct);
  return {range,source,summary,pools:cards,modelBreakdown,
    members:[...byMember.values()].sort((a,b)=>b.reportedSharePct-a.reportedSharePct),
    rhythm24h:hours.map((point,i)=>{
      const hourUtc = new Date(bounds.firstHour+i*hour).toISOString().replace('.000Z','Z');
      return finish(point,{hourUtc,label:new Date(bounds.firstHour+i*hour+offset).toISOString().slice(11,16)});
    }),
    dailySeries:days.map((point,i)=>finish(point,{day:new Date(bounds.firstDay+i*day+offset).toISOString().slice(5,10).replace('-','/')}))};
}
