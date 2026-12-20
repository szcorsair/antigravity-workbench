import { settings, devices, members } from './db.mjs';
import { buildOverview, windowBounds, pools, poolCard, detectDrop, tolerance, cycleMs, effectiveRowCostUsd } from './analytics.mjs';

const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
function priorRate(db, pool, start) {
  const row = db.prepare(`SELECT reported_cost_usd cost, used_pct used FROM quota_snapshots
    WHERE pool_key=? AND reset_at_ms BETWEEN ? AND ? ORDER BY observed_at_ms DESC LIMIT 1`)
    .get(pool, start - tolerance, start + tolerance);
  return row?.used && row.cost > 0 ? row.cost / row.used : null;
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
    ORDER BY observed_at_ms DESC LIMIT 1`).get(poolKey, cycle);
  // 迟到或重试的快照不能倒推已经确认的掉额区间。
  if (prev && observedAtMs <= prev.observed_at_ms) return;
  let cost = 0, weighted = 0, calls = 0;
  if (resetAtMs) {
    const usageRows = db.prepare(`SELECT hour_bucket hourBucket, model, in_tok inTok, cache_write cacheWrite,
      cache_read cacheRead, out_tok outTok, est_cost_usd costUsd, weighted_tok weightedTok, calls
      FROM usage_hourly WHERE pool_key=? AND hour_bucket>=? AND hour_bucket<=? AND hour_bucket<?`)
      .all(poolKey, iso(start), iso(observedAtMs), iso(start + cycleMs));
    for (const u of usageRows) {
      cost += effectiveRowCostUsd(u, Date.parse(u.hourBucket));
      weighted += u.weightedTok;
      calls += u.calls;
    }
  }
  db.prepare(`INSERT INTO quota_snapshots(pool_key,cycle_key,cycle_start_ms,reset_at_ms,remaining_pct,used_pct,
    reported_cost_usd,reported_weighted_tok,reported_calls,observed_at_ms,device_id,remaining_5h_pct,reset_5h_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(poolKey, cycle, start, resetAtMs, remainingPct, 100-remainingPct, cost, weighted, calls, observedAtMs, device, remaining5hPct, reset5hAtMs);
  if (!resetAtMs) return;
  const event = detectDrop(prev, {...snapshot, cost, weighted}, priorRate(db,poolKey,start), config);
  if (event) db.prepare('INSERT INTO drop_events VALUES(NULL,?,?,?,?,?,?,?,?,?,?)')
    .run(poolKey,cycle,prev.observed_at_ms,observedAtMs,event.drop,event.cost,event.weighted,event.unattributed,event.reason,now);
}

export function overview(db, range, now, source='all') {
  const cards = {};
  const config = settings(db);
  for (const pool of pools) {
    const latest = db.prepare('SELECT * FROM quota_snapshots WHERE pool_key=? ORDER BY observed_at_ms DESC,id DESC LIMIT 1').get(pool);
    const events = latest ? db.prepare(`SELECT start_ms startMs,end_ms endMs,drop_pct dropPct,
      reported_cost_delta_usd reportedCostDeltaUsd,reported_weighted_delta reportedWeightedDelta,
      unattributed_pct unattributedPct,reason FROM drop_events WHERE pool_key=? AND cycle_key=? ORDER BY end_ms DESC`)
      .all(pool,latest.cycle_key) : [];
    cards[pool] = poolCard(latest, latest?.reset_at_ms ? priorRate(db,pool,latest.cycle_start_ms) : null, events, config);
  }
  const bounds = windowBounds(range,now);
  const rows = db.prepare(`SELECT device_id deviceId,source,pool_key pool,hour_bucket hourBucket,model,
    in_tok inTok,cache_read cacheRead,cache_write cacheWrite,out_tok outTok,think_tok thinkTok,calls,
    est_cost_usd costUsd,weighted_tok weightedTokens FROM usage_hourly
    WHERE hour_bucket BETWEEN ? AND ? AND (?='all' OR source=?)`)
    .all(iso(Math.min(bounds.previous,bounds.firstDay)),iso(now),source,source);
  const pendingCount = db.prepare('SELECT count(*) n FROM pending_devices WHERE expires_at_ms>?').get(now).n;
  return buildOverview({range,source,now,bounds,cards,members:members(db),devices:devices(db),rows,pendingCount,config});
}
