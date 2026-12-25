import { rules } from './config.mjs';
import { settings, devices, members } from './db.mjs';
import { buildOverview, windowBounds, pools, poolCard, detectDrop, tolerance, cycleMs, effectiveRowCostUsd } from './analytics.mjs';

const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
// 小时桶无法按分钟拆分，重置所在小时整桶归新周期，相邻周期共用同一边界。
const cycleHour = ms => iso(Math.floor(ms / 3600000) * 3600000);
function priorRate(db, pool, start) {
  const row = db.prepare(`SELECT COALESCE(observed_cost_usd, reported_cost_usd) cost, used_pct used FROM quota_snapshots
    WHERE pool_key=? AND reset_at_ms BETWEEN ? AND ? ORDER BY observed_at_ms DESC LIMIT 1`)
    .get(pool, start - tolerance, start + tolerance);
  return row?.used && row.cost > 0 ? row.cost / row.used : null;
}

function graceWindowMs() {
  return (rules.用量补报宽限分钟 ?? 15) * 60000;
}

function effectiveBaseline(baseline, observedAtMs, graceMs) {
  if (!baseline || observedAtMs - baseline.observed_at_ms <= graceMs) return baseline;
  // 超过宽限期仍未继续扣额时，不再结转旧快照留存的结余，防止估算偏差掩盖后续无用量掉额。
  return {
    ...baseline,
    reported_cost_usd: Math.max(baseline.reported_cost_usd, baseline.observed_cost_usd ?? baseline.reported_cost_usd),
    reported_weighted_tok: Math.max(baseline.reported_weighted_tok, baseline.observed_weighted_tok ?? baseline.reported_weighted_tok)
  };
}

function effectiveRate(db, poolKey, cycle, start, baseline, config) {
  const prior = priorRate(db, poolKey, start);
  if (prior > 0) return prior;
  if (!baseline) return null;
  const obsCost = Math.max(baseline.reported_cost_usd, baseline.observed_cost_usd ?? baseline.reported_cost_usd);
  if (baseline.used_pct < config.minUsedPct || obsCost < config.minCycleCostUsd) return null;
  const unattr = db.prepare('SELECT COALESCE(SUM(unattributed_pct), 0) s FROM drop_events WHERE pool_key=? AND cycle_key=?')
    .get(poolKey, cycle).s;
  const attrPct = baseline.used_pct - unattr;
  return attrPct >= config.minUsedPct ? obsCost / attrPct : null;
}

function absorbedTotals(baseline, drop, cost, weighted, calls, rate) {
  if (!(rate > 0) || !(drop > 0)) return { cost, weighted, calls };
  const deltaCost = Math.max(0, cost - baseline.reported_cost_usd);
  const maxAbsorb = drop * rate;
  if (deltaCost <= maxAbsorb) return { cost, weighted, calls };
  const ratio = deltaCost > 0 ? Math.min(1, maxAbsorb / deltaCost) : 1;
  return {
    cost: baseline.reported_cost_usd + maxAbsorb,
    weighted: baseline.reported_weighted_tok + Math.round(Math.max(0, weighted - baseline.reported_weighted_tok) * ratio),
    calls: baseline.reported_calls + Math.round(Math.max(0, calls - baseline.reported_calls) * ratio)
  };
}

function cycleUsage(db, poolKey, start, untilMs) {
  let cost = 0, weighted = 0, calls = 0;
  const usageRows = db.prepare(`SELECT hour_bucket hourBucket, model, in_tok inTok, cache_write cacheWrite,
    cache_read cacheRead, out_tok outTok, est_cost_usd costUsd, weighted_tok weightedTok, calls
    FROM usage_hourly WHERE pool_key=? AND hour_bucket>=? AND hour_bucket<=? AND hour_bucket<?`)
    .all(poolKey, cycleHour(start), iso(untilMs), cycleHour(start + cycleMs));
  for (const u of usageRows) {
    cost += effectiveRowCostUsd(u, Date.parse(u.hourBucket));
    weighted += u.weightedTok;
    calls += u.calls;
  }
  return { cost, weighted, calls };
}

export function recordSnapshot(db, snapshot, device, now, config) {
  const {poolKey, remainingPct, observedAtMs, remaining5hPct=null, reset5hAtMs=null} = snapshot;
  // 兼容旧库 NOT NULL。未启动的周期单独记账，不与实际周期共用基线。
  const resetAtMs = snapshot.resetAtMs ?? 0;
  const anchor = resetAtMs ? db.prepare(`SELECT cycle_key,cycle_start_ms FROM quota_snapshots
    WHERE pool_key=? AND reset_at_ms > 0 AND cycle_start_ms BETWEEN ? AND ? LIMIT 1`)
    .get(poolKey, resetAtMs - cycleMs - tolerance, resetAtMs - cycleMs + tolerance) : null;
  const start = anchor?.cycle_start_ms ?? (resetAtMs ? resetAtMs - cycleMs : 0);
  const cycle = anchor?.cycle_key ?? poolKey + ':' + resetAtMs;
  const prev = db.prepare(`SELECT * FROM quota_snapshots WHERE pool_key=? AND cycle_key=?
    ORDER BY observed_at_ms DESC, id DESC LIMIT 1`).get(poolKey, cycle);
  // 迟到或重试的快照不能倒推已经确认的掉额区间。
  if (prev && observedAtMs <= prev.observed_at_ms) return;
  // 用历史最低剩余水位过滤滞后设备旧缓存回弹，同最低水位取首次快照以归集先于额度刷新的用量。
  const baseline = resetAtMs ? db.prepare(`SELECT * FROM quota_snapshots WHERE pool_key=? AND cycle_key=?
    ORDER BY remaining_pct ASC, observed_at_ms ASC, id ASC LIMIT 1`).get(poolKey, cycle) : null;
  const startSnap = baseline ? db.prepare(`SELECT observed_at_ms FROM quota_snapshots
    WHERE pool_key=? AND cycle_key=? AND remaining_pct <= ? ORDER BY observed_at_ms DESC, id DESC LIMIT 1`)
    .get(poolKey, cycle, baseline.remaining_pct) : null;
  const { cost, weighted, calls } = resetAtMs ? cycleUsage(db, poolKey, start, observedAtMs) : { cost: 0, weighted: 0, calls: 0 };
  const effBaseline = resetAtMs ? effectiveBaseline(baseline, observedAtMs, graceWindowMs()) : null;
  const prior = resetAtMs ? priorRate(db, poolKey, start) : null;
  const event = resetAtMs ? detectDrop(effBaseline, {...snapshot, cost, weighted}, prior, config) : null;
  let snapCost = cost, snapWeighted = weighted, snapCalls = calls;
  if (resetAtMs && !event && effBaseline && remainingPct < effBaseline.remaining_pct) {
    // 额度小幅下降或刚刷新时，仅吸收本次降幅对应的用量，将先上报未扣额的结余留给紧随其后的延迟扣额。
    const absorbRate = effectiveRate(db, poolKey, cycle, start, effBaseline, config);
    const absorbed = absorbedTotals(effBaseline, effBaseline.remaining_pct - remainingPct, cost, weighted, calls, absorbRate);
    snapCost = absorbed.cost;
    snapWeighted = absorbed.weighted;
    snapCalls = Math.min(calls, absorbed.calls);
  }
  db.prepare(`INSERT INTO quota_snapshots(pool_key,cycle_key,cycle_start_ms,reset_at_ms,remaining_pct,used_pct,
    reported_cost_usd,reported_weighted_tok,reported_calls,observed_at_ms,device_id,remaining_5h_pct,reset_5h_at_ms,
    observed_cost_usd,observed_weighted_tok)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(poolKey, cycle, start, resetAtMs, remainingPct, 100-remainingPct, snapCost, snapWeighted, snapCalls,
      observedAtMs, device, remaining5hPct, reset5hAtMs, cost, weighted);
  if (!resetAtMs) return;
  if (event) db.prepare('INSERT INTO drop_events VALUES(NULL,?,?,?,?,?,?,?,?,?,?)')
    .run(poolKey,cycle,startSnap?.observed_at_ms ?? baseline.observed_at_ms,observedAtMs,event.drop,event.cost,event.weighted,event.unattributed,event.reason,now);
}

export function reconcileRecentDrops(db, poolKey, reportDeviceId, now, config) {
  const graceMs = graceWindowMs();
  const events = db.prepare(`SELECT * FROM drop_events WHERE pool_key=? AND end_ms >= ?
    ORDER BY end_ms ASC, id ASC`).all(poolKey, now - graceMs);
  for (const event of events) {
    const endSnap = db.prepare(`SELECT * FROM quota_snapshots WHERE pool_key=? AND cycle_key=? AND observed_at_ms=?
      ORDER BY id DESC LIMIT 1`).get(poolKey, event.cycle_key, event.end_ms);
    // 同一设备自己后续新上报的用量属于后续活动，不得错误冲抵自己此前报出的掉额。
    if (!endSnap || endSnap.device_id === reportDeviceId) continue;
    const baseline = db.prepare(`SELECT * FROM quota_snapshots WHERE pool_key=? AND cycle_key=? AND observed_at_ms <= ?
      ORDER BY remaining_pct ASC, observed_at_ms ASC, id ASC LIMIT 1`).get(poolKey, event.cycle_key, event.start_ms);
    if (!baseline) continue;
    const effBaseline = effectiveBaseline(baseline, endSnap.observed_at_ms, graceMs);
    const { cost, weighted, calls } = cycleUsage(db, poolKey, baseline.cycle_start_ms, Math.max(now, endSnap.observed_at_ms));
    if (cost <= endSnap.reported_cost_usd && weighted <= endSnap.reported_weighted_tok) continue;
    const prior = priorRate(db, poolKey, baseline.cycle_start_ms);
    const next = detectDrop(effBaseline, { remainingPct: endSnap.remaining_pct, cost, weighted }, prior, config);
    let fillCost = cost, fillWeighted = weighted, fillCalls = calls;
    if (!next) {
      db.prepare('DELETE FROM drop_events WHERE id=?').run(event.id);
      const absorbRate = effectiveRate(db, poolKey, event.cycle_key, baseline.cycle_start_ms, effBaseline, config);
      if (absorbRate > 0) {
        // 撤销掉额时最多按 drop_pct * rate 吸收本事件用量，保留超出部分给后续未扣额消耗。
        const absorbed = absorbedTotals(effBaseline, event.drop_pct, cost, weighted, calls, absorbRate);
        fillCost = absorbed.cost;
        fillWeighted = absorbed.weighted;
        fillCalls = Math.max(endSnap.reported_calls, absorbed.calls);
      }
    } else if (next.unattributed < event.unattributed_pct - 1e-9 || next.reason !== event.reason
      || next.cost > event.reported_cost_delta_usd + 1e-9 || next.weighted > event.reported_weighted_delta) {
      db.prepare(`UPDATE drop_events SET reported_cost_delta_usd=?, reported_weighted_delta=?,
        unattributed_pct=?, reason=? WHERE id=?`)
        .run(next.cost, next.weighted, next.unattributed, next.reason, event.id);
    } else {
      continue;
    }
    // 将已用于核销的累计用量回填到 end_ms 及之后的同周期快照，防止后续无用量掉额重复抵扣。
    db.prepare(`UPDATE quota_snapshots SET
      reported_cost_usd=MAX(reported_cost_usd, ?),
      reported_weighted_tok=MAX(reported_weighted_tok, ?),
      reported_calls=MAX(reported_calls, ?),
      observed_cost_usd=MAX(COALESCE(observed_cost_usd, reported_cost_usd), ?),
      observed_weighted_tok=MAX(COALESCE(observed_weighted_tok, reported_weighted_tok), ?)
      WHERE pool_key=? AND cycle_key=? AND observed_at_ms >= ?`)
      .run(fillCost, fillWeighted, fillCalls, cost, weighted, poolKey, event.cycle_key, event.end_ms);
  }
}

export function overview(db, range, now, source='all', device='all') {
  const cards = {}, cycleRows = [];
  const usage = `SELECT device_id deviceId,source,pool_key pool,hour_bucket hourBucket,model,
    in_tok inTok,cache_read cacheRead,cache_write cacheWrite,out_tok outTok,think_tok thinkTok,calls,
    est_cost_usd costUsd,weighted_tok weightedTokens FROM usage_hourly`;
  const cycleQuery = db.prepare(`${usage} WHERE pool_key=? AND hour_bucket>=? AND hour_bucket<?`);
  const config = settings(db);
  for (const pool of pools) {
    const latest = db.prepare('SELECT * FROM quota_snapshots WHERE pool_key=? ORDER BY observed_at_ms DESC,id DESC LIMIT 1').get(pool);
    if (latest?.reset_at_ms > 0 && now < latest.reset_at_ms) {
      for (const row of cycleQuery.iterate(pool,cycleHour(latest.cycle_start_ms),cycleHour(latest.reset_at_ms))) cycleRows.push(row);
    }
    const events = latest ? db.prepare(`SELECT start_ms startMs,end_ms endMs,drop_pct dropPct,
      reported_cost_delta_usd reportedCostDeltaUsd,reported_weighted_delta reportedWeightedDelta,
      unattributed_pct unattributedPct,reason FROM drop_events WHERE pool_key=? AND cycle_key=? ORDER BY end_ms DESC`)
      .all(pool,latest.cycle_key) : [];
    cards[pool] = poolCard(latest, latest?.reset_at_ms ? priorRate(db,pool,latest.cycle_start_ms) : null, events, config);
  }
  const bounds = windowBounds(range,now);
  const rows = db.prepare(`${usage}
    WHERE hour_bucket BETWEEN ? AND ? AND (?='all' OR source=?)`)
    .all(iso(Math.min(bounds.previous,bounds.firstDay)),iso(now),source,source);
  const pendingCount = db.prepare('SELECT count(*) n FROM pending_devices WHERE expires_at_ms>?').get(now).n;
  return buildOverview({range,source,device,now,bounds,cards,members:members(db),devices:devices(db),rows,cycleRows,pendingCount,config});
}
