/**
 * core/daemon/sqlite-metrics.mjs — Incremental Conversation DB Reader (node:sqlite)
 * Produces UnifiedTelemetrySnapshot (Single Source of Truth) without legacy HTML builders.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  parseGenMetadataRow,
  formatDisplayModelName,
  parseCheckpointStepInfo,
  extractStepStartMs,
  extractStepTimingMs,
  extractUserStepSig,
  extractStep17Message,
  isCancelText
} from './protobuf.mjs';
import { readRecentLsRetryInfo } from './ls-log.mjs';
import {
  unionIntervalMs,
  buildUnifiedTelemetrySnapshot,
  buildQuotaOnlySnapshot
} from './telemetry-renderer.mjs';

export function getDbSignature(cascadeId, conversationsDir) {
  try {
    const dbPath = path.join(conversationsDir, `${cascadeId}.db`);
    const st = fs.statSync(dbPath, { throwIfNoEntry: false });
    if (!st) return null;
    const wst = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    const walSig = wst ? `${wst.mtimeMs}:${wst.size}` : '0:0';
    return `${st.mtimeMs}:${st.size}|${walSig}`;
  } catch {
    return null;
  }
}

function getLocalDateParts(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const monthStartMs = new Date(yyyy, d.getMonth(), 1).getTime();
  return {
    todayKey: `${yyyy}-${mm}-${dd}`,
    monthPrefix: `${yyyy}-${mm}-`,
    monthStartMs
  };
}

function toLocalDateKey(tsMs) {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
  const d = new Date(tsMs);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function buildHostContextSig(hostContext) {
  if (!hostContext || typeof hostContext !== 'object') return 'none';
  const groups = Array.isArray(hostContext.groups) ? hostContext.groups : [];
  return `${hostContext.usedTokens || 0}:${hostContext.maxTokens || 0}:${groups.map((g) => `${g.key}=${g.tokens}`).join(',')}`;
}

function buildQuotaSig(quota) {
  if (!quota || typeof quota !== 'object') return 'none';
  return `${quota.source || 'unavailable'}:${quota.fetchedAtMs || 0}:${quota.activePoolKey || ''}`;
}

const LS_STEP_TYPES = { USER_INPUT: 14, PLANNER_RESPONSE: 15, ERROR_MESSAGE: 17, CHECKPOINT: 23, SYSTEM_MESSAGE: 101 };
const LS_STEP_STATUSES = { PENDING: 1, RUNNING: 2, DONE: 3, ERROR: 7, WAITING: 8, GENERATING: 9, QUEUED: 11 };

function lsStepType(step) {
  const type = step?.type;
  const numeric = Number(type);
  return LS_STEP_TYPES[String(type).replace(/^CORTEX_STEP_TYPE_/, '')] ??
    (Object.values(LS_STEP_TYPES).includes(numeric) ? numeric : 132);
}

function lsStepStatus(step) {
  return LS_STEP_STATUSES[String(step?.status).replace(/^CORTEX_STEP_STATUS_/, '')] ?? Number(step?.status);
}

function lsDuration(value) {
  const seconds = typeof value === 'string' && /^-?\d+(?:\.\d+)?s$/.test(value)
    ? Number(value.slice(0, -1))
    : Number(value?.seconds ?? 0) + Number(value?.nanos ?? 0) / 1e9;
  return Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
}

function lsTime(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : lsDuration(value) * 1000;
  return Number.isFinite(ms) ? ms : 0;
}

function lsElapsed(start, end) {
  const a = lsTime(start);
  const b = lsTime(end);
  return a > 0 && b >= a ? (b - a) / 1000 : 0;
}

function lsTokens(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function lsModelName(...values) {
  return formatDisplayModelName(values.find((value) => typeof value === 'string' && value.trim() &&
    !/^(?:MODEL(?:_|$)|UNSPECIFIED$|UNKNOWN$|\d+$)/i.test(value.trim())));
}

function lsErrorMessage(error) {
  return typeof error === 'string' ? error : error?.message || error?.errorMessage || '';
}

function lsGenerationItem(item, idx) {
  const chat = item.chatModel ?? {};
  const usage = chat.usage ?? {};
  const inTok = lsTokens(usage.inputTokens);
  const thinkTok = lsTokens(usage.thinkingOutputTokens);
  const respTok = lsTokens(usage.responseOutputTokens);
  const outTok = usage.outputTokens != null ? lsTokens(usage.outputTokens) : thinkTok + respTok;
  const cacheRead = lsTokens(usage.cacheReadTokens);
  const cacheWrite = lsTokens(usage.cacheWriteTokens);
  const context = chat.chatStartMetadata?.contextWindowMetadata;
  const indices = Array.isArray(item.stepIndices) ? item.stepIndices.map(Number).filter(Number.isSafeInteger) : [];
  const ttft = lsDuration(chat.timeToFirstToken);
  const stream = lsDuration(chat.streamingDuration);
  const modelDisplayRaw = chat.modelDisplayName || '';
  const modelIdRaw = chat.responseModel || chat.model || '';
  const plannerModelRaw = item.plannerConfig?.modelName || '';
  const error = chat.error || item.error;
  return {
    idx, inTok, outTok, cacheRead, cacheWrite, ctx: inTok + cacheRead + cacheWrite,
    estimatedCtxUsed: context?.estimatedTokensUsed == null ? null : lsTokens(context.estimatedTokensUsed),
    maxCtx: lsTokens(context?.maxContextTokens),
    maxStepIdx: indices.length ? Math.max(...indices) : -1,
    modelName: lsModelName(modelDisplayRaw, chat.responseModel, plannerModelRaw, chat.model),
    modelDisplayRaw, modelIdRaw, plannerModelRaw, thinkTok, respTok,
    hasUsage: ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'thinkingOutputTokens', 'responseOutputTokens'].some((key) => usage[key] != null),
    hasThinking: usage.thinkingOutputTokens != null, hasResponse: usage.responseOutputTokens != null,
    ttft, stream, totDur: ttft + stream, errCode: error ? 1 : 0, errMsg: lsErrorMessage(error)
  };
}

export function parseLsGeneratorMetadataItems(generatorMetadata = [], steps = []) {
  const items = generatorMetadata.flatMap((item, idx) => item ? [lsGenerationItem(item, idx)] : []);
  if (items.some((item) => item.ctx > 0 || item.outTok > 0)) return items;
  const derived = steps.flatMap((step, idx) => {
    const meta = step?.metadata;
    if (lsStepType(step) !== 15 || !meta?.modelUsage) return [];
    const ttft = lsElapsed(meta.createdAt, meta.viewableAt);
    const stream = lsElapsed(meta.viewableAt, meta.finishedGeneratingAt ?? meta.completedAt);
    const item = lsGenerationItem({
      stepIndices: [idx],
      chatModel: {
        usage: meta.modelUsage,
        modelDisplayName: meta.generatorModel,
        timeToFirstToken: { seconds: ttft },
        streamingDuration: { seconds: stream }
      }
    }, idx);
    return item.ctx > 0 || item.outTok > 0 ? [item] : [];
  });
  return derived.length ? derived : items;
}

export function parseLsStepsSummary(steps = [], runStatus, opts = {}) {
  const userStepIdxs = [];
  const stepCounts = {};
  const intervals = [];
  let lastCheckpoint = -1;
  let compactSummaryKb = 0;
  let compactionCount = 0;
  const lastUserStepIdx = steps.findLastIndex(step => lsStepType(step) === 14);
  const lastModelStep = steps.findLastIndex(step => lsStepType(step) === 15);
  const lastDoneModelStep = steps.findLastIndex(step => step && lsStepType(step) === 15 && lsStepStatus(step) === 3);
  const fullyIdle = opts?.fullyIdle === true && runStatus !== 'CASCADE_RUN_STATUS_RUNNING';
  let pendingStepIdx = -1;
  let pendingKind = 'idle';
  let pendingStartedAtMs = 0;
  let lastErrorMsg = '';
  let totalStepsCount = 0;
  let compacting = false;
  steps.forEach((step, idx) => {
    if (!step) return;
    totalStepsCount++;
    const type = lsStepType(step);
    const status = lsStepStatus(step);
    const meta = step.metadata ?? {};
    stepCounts[type] = (stepCounts[type] || 0) + 1;
    if (type === 14) {
      userStepIdxs.push(idx);
      lastErrorMsg = '';
    }
    if (type === 23 && status === 3) {
      compactionCount++;
      lastCheckpoint = idx;
      const summary = step.checkpoint?.summary;
      compactSummaryKb = typeof summary === 'string' ? Number((Buffer.byteLength(summary) / 1024).toFixed(1)) : 0;
    }
    if (type === 132) {
      const start = lsTime(meta.createdAt ?? meta.startedAt);
      const end = lsTime(meta.completedAt);
      if (start > 0 && end >= start) intervals.push([start, end]);
    }
    const isToolLikeStep = type !== 15 && type !== 17 && type !== 23 && type !== 101;
    if (!fullyIdle && type !== 14 && [1, 2, 8, 9, 11].includes(status) &&
        (type === 23 || idx > lastDoneModelStep || (isToolLikeStep && (lastUserStepIdx < 0 || idx > lastUserStepIdx)))) {
      if (type === 23) compacting = true;
      if (pendingKind !== 'compact' || type === 23) {
        pendingKind = type === 23 ? 'compact' : type === 15 ? 'llm' : 'tool';
        pendingStepIdx = idx;
        pendingStartedAtMs = lsTime(meta.startedAt ?? meta.createdAt);
      }
    }
    if (status === 7 || type === 17) {
      const message = lsErrorMessage(step.errorDetails) || '步骤执行失败';
      if (!isCancelText(message)) lastErrorMsg = message;
    } else if (type === 15 && status === 3) lastErrorMsg = '';
  });
  if (runStatus === 'CASCADE_RUN_STATUS_RUNNING' && pendingKind === 'idle') pendingKind = 'llm';
  if (pendingKind !== 'idle') lastErrorMsg = '';
  const compactedPending = lastCheckpoint >= 0 && lastCheckpoint > lastModelStep;
  return {
    userStepIdxs, stepCounts, totalStepsCount, compactionCount, compacting, compactedPending,
    compactSummaryKb: compactedPending ? compactSummaryKb : 0,
    toolDurationMs: unionIntervalMs(intervals),
    status: { pendingKind, pendingStepIdx, pendingStartedAtMs, lastErrorMsg, totalSteps: totalStepsCount }
  };
}

export function createMetricsReader({ getDatabaseSync, getConfig }) {
  const metricsCache = new Map();
  const incrementalMetricsMap = new Map();
  const MAX_METRICS_CACHE_SIZE = 30;

  // Bounded per-DB cache for real timestamped todayTotal / monthTotal across local conversations.
  const periodFileCache = new Map();
  let periodAggregateCache = { dir: '', dayKey: '', computedAtMs: 0, todayTotal: null, monthTotal: null };
  const PERIOD_REFRESH_TTL_MS = 60000;
  const MAX_PERIOD_FILES_SCAN = 48;

  function setMetricsCache(dbPath, entry) {
    if (metricsCache.has(dbPath)) metricsCache.delete(dbPath);
    metricsCache.set(dbPath, entry);
    if (metricsCache.size > MAX_METRICS_CACHE_SIZE) {
      const oldestKey = metricsCache.keys().next().value;
      if (oldestKey) {
        metricsCache.delete(oldestKey);
        incrementalMetricsMap.delete(oldestKey);
      }
    }
  }

  function setIncrementalMetrics(dbPath, state) {
    if (incrementalMetricsMap.has(dbPath)) incrementalMetricsMap.delete(dbPath);
    incrementalMetricsMap.set(dbPath, state);
    if (incrementalMetricsMap.size > MAX_METRICS_CACHE_SIZE) {
      const oldestKey = incrementalMetricsMap.keys().next().value;
      if (oldestKey) incrementalMetricsMap.delete(oldestKey);
    }
  }

  function readDbPeriodTokens(dbPath, dbSig, todayKey, monthPrefix, DatabaseSync) {
    const cacheKey = `${dbPath}|${todayKey}`;
    const cached = periodFileCache.get(cacheKey);
    if (cached && cached.sig === dbSig) {
      return cached;
    }
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 100 });
      const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
      if (!genRows || genRows.length === 0) {
        const res = { sig: dbSig, todayTotal: 0, monthTotal: 0, measuredRows: 0 };
        periodFileCache.set(cacheKey, res);
        return res;
      }
      const stepRows = db.prepare('SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL').all();
      db.close();
      db = null;

      const stepTimeByIdx = new Map();
      for (let i = 0; i < stepRows.length; i++) {
        const ts = extractStepStartMs(stepRows[i].metadata);
        if (ts > 0) stepTimeByIdx.set(stepRows[i].idx, ts);
      }

      let todayTotal = 0;
      let monthTotal = 0;
      let measuredRows = 0;
      for (let i = 0; i < genRows.length; i++) {
        const p = parseGenMetadataRow(genRows[i]);
        const rowTok = (p.inTok || 0) + (p.cacheWrite || 0) + (p.cacheRead || 0) + (p.outTok || 0);
        if (rowTok <= 0 || p.maxStepIdx < 0) continue;
        const tsMs = stepTimeByIdx.get(p.maxStepIdx) || 0;
        if (tsMs <= 0) continue;
        measuredRows += 1;
        const dk = toLocalDateKey(tsMs);
        if (dk.startsWith(monthPrefix)) {
          monthTotal += rowTok;
          if (dk === todayKey) todayTotal += rowTok;
        }
      }
      const res = { sig: dbSig, todayTotal, monthTotal, measuredRows };
      if (periodFileCache.size > 128) {
        const firstKey = periodFileCache.keys().next().value;
        if (firstKey) periodFileCache.delete(firstKey);
      }
      periodFileCache.set(cacheKey, res);
      return res;
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }

  function computeLocalPeriodTotals(conversationsDir, DatabaseSync, nowMs = Date.now()) {
    if (!conversationsDir || !DatabaseSync) return { todayTotal: null, monthTotal: null };
    const { todayKey, monthPrefix, monthStartMs } = getLocalDateParts(nowMs);
    if (
      periodAggregateCache.dir === conversationsDir &&
      periodAggregateCache.dayKey === todayKey &&
      nowMs - periodAggregateCache.computedAtMs < PERIOD_REFRESH_TTL_MS
    ) {
      return {
        todayTotal: periodAggregateCache.todayTotal,
        monthTotal: periodAggregateCache.monthTotal
      };
    }

    let entries;
    try {
      entries = fs.readdirSync(conversationsDir);
    } catch {
      return { todayTotal: null, monthTotal: null };
    }

    const candidates = [];
    for (let i = 0; i < entries.length; i++) {
      const name = entries[i];
      if (!name.endsWith('.db')) continue;
      const fullPath = path.join(conversationsDir, name);
      try {
        const st = fs.statSync(fullPath, { throwIfNoEntry: false });
        if (!st || !st.isFile()) continue;
        const wst = fs.statSync(`${fullPath}-wal`, { throwIfNoEntry: false });
        const latestMtime = Math.max(st.mtimeMs, wst ? wst.mtimeMs : 0);
        if (latestMtime < monthStartMs) continue;
        const sig = `${st.mtimeMs}:${st.size}|${wst ? `${wst.mtimeMs}:${wst.size}` : '0:0'}`;
        candidates.push({ fullPath, sig, latestMtime });
      } catch {}
    }

    if (candidates.length === 0) {
      periodAggregateCache = { dir: conversationsDir, dayKey: todayKey, computedAtMs: nowMs, todayTotal: null, monthTotal: null };
      return { todayTotal: null, monthTotal: null };
    }

    candidates.sort((a, b) => b.latestMtime - a.latestMtime);
    const bounded = candidates.slice(0, MAX_PERIOD_FILES_SCAN);
    let todaySum = 0;
    let monthSum = 0;
    let totalMeasuredRows = 0;

    for (let i = 0; i < bounded.length; i++) {
      const item = bounded[i];
      const rec = readDbPeriodTokens(item.fullPath, item.sig, todayKey, monthPrefix, DatabaseSync);
      if (!rec) continue;
      todaySum += rec.todayTotal;
      monthSum += rec.monthTotal;
      totalMeasuredRows += rec.measuredRows;
    }

    const todayTotal = totalMeasuredRows > 0 ? todaySum : null;
    const monthTotal = totalMeasuredRows > 0 ? monthSum : null;
    periodAggregateCache = {
      dir: conversationsDir,
      dayKey: todayKey,
      computedAtMs: nowMs,
      todayTotal,
      monthTotal
    };
    return { todayTotal, monthTotal };
  }

  function parseConversationMetrics(cascadeId, conversationsDir, extraOpts = {}) {
    const customOpenDb = extraOpts && typeof extraOpts.openDb === 'function' ? extraOpts.openDb : null;
    const DatabaseSync = customOpenDb ? null : getDatabaseSync();
    if (!customOpenDb && !DatabaseSync) return null;
    if (!cascadeId || !/^[0-9a-f-]{36}$/i.test(cascadeId)) return null;

    const cfg = getConfig() || {};
    const dbPath =
      (extraOpts && typeof extraOpts.cacheKey === 'string' && extraOpts.cacheKey) ||
      path.join(conversationsDir, `${cascadeId}.db`);
    const rawDbSig =
      (extraOpts && typeof extraOpts.rawDbSig === 'string' && extraOpts.rawDbSig) ||
      getDbSignature(cascadeId, conversationsDir);
    const hostContext = extraOpts?.hostContext || null;
    const quota = extraOpts?.quota || null;
    const nowMs = Number.isFinite(extraOpts?.nowMs) ? extraOpts.nowMs : Date.now();

    if (!rawDbSig) {
      const empty = buildQuotaOnlySnapshot(quota, nowMs);
      empty.cid = cascadeId;
      empty.cascadeId = cascadeId;
      empty.session.id = cascadeId;
      return empty;
    }

    const manualLim = cfg.manualContextLimit || 0;
    const fallbackLim = cfg.fallbackContextLimit || 256000;
    const lsLogFile = extraOpts && typeof extraOpts.lsLogFile === 'string' ? extraOpts.lsLogFile : '';
    const lsSig = extraOpts && typeof extraOpts.lsSig === 'string' ? extraOpts.lsSig : '';
    const hostSig = buildHostContextSig(hostContext);
    const quotaSig = buildQuotaSig(quota);
    const sig = `${rawDbSig}|lim:${manualLim}:${fallbackLim}|hc:${hostSig}|q:${quotaSig}${lsSig ? `|ls:${lsSig}` : ''}`;

    const cached = metricsCache.get(dbPath);
    if (cached && cached.sig === sig) {
      return cached.payload;
    }

    let db;
    try {
      db = customOpenDb ? customOpenDb() : new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
      const metaStat = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS maxIdx FROM gen_metadata').get();
      const rowCount = metaStat?.cnt ?? 0;
      const maxIdx = metaStat?.maxIdx ?? -1;
      const stepStat = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS maxIdx FROM steps').get();
      const totalStepsCount = stepStat?.cnt ?? 0;
      const maxStepIdxAll = stepStat?.maxIdx ?? -1;
      const hasValidHostCtx = Boolean(
        hostContext && Number.isFinite(hostContext.usedTokens) && hostContext.usedTokens >= 0 && hostContext.maxTokens > 0
      );
      if ((rowCount === 0 || maxIdx < 0) && totalStepsCount === 0 && !hasValidHostCtx) {
        db.close();
        db = null;
        incrementalMetricsMap.delete(dbPath);
        const emptyPayload = buildQuotaOnlySnapshot(quota, nowMs);
        emptyPayload.cid = cascadeId;
        emptyPayload.cascadeId = cascadeId;
        emptyPayload.session.id = cascadeId;
        emptyPayload.sig = sig;
        setMetricsCache(dbPath, { sig, payload: emptyPayload });
        return emptyPayload;
      }

      const userStepRows = db.prepare('SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx ASC').all();
      const userStepIdxs = userStepRows.map((row) => row.idx);
      const userStepsCount = userStepIdxs.length;
      const lastUserStepIdx = userStepsCount > 0 ? userStepIdxs[userStepsCount - 1] : -1;
      const lastUserMetaRow =
        lastUserStepIdx >= 0
          ? db.prepare('SELECT metadata, length(step_payload) AS plen FROM steps WHERE idx = ?').get(lastUserStepIdx)
          : null;
      const lastUserStepSig = extractUserStepSig(lastUserStepIdx, lastUserMetaRow);

      const stepTypeRows = db.prepare('SELECT step_type, COUNT(*) AS cnt FROM steps GROUP BY step_type').all();
      const stepCounts = {};
      for (let i = 0; i < stepTypeRows.length; i++) {
        stepCounts[stepTypeRows[i].step_type] = stepTypeRows[i].cnt || 0;
      }

      const compactionStat = db
        .prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 23 AND status = 3')
        .get();
      const compactionCount = compactionStat?.cnt ?? 0;

      const lastCpRow = db
        .prepare('SELECT idx, status, metadata, step_payload FROM steps WHERE step_type = 23 AND status = 3 ORDER BY idx DESC LIMIT 1')
        .get();
      const lastCheckpoint = parseCheckpointStepInfo(lastCpRow);
      const lastCheckpointIdx = lastCheckpoint ? lastCheckpoint.idx : -1;

      const activeStepRows = db
        .prepare('SELECT idx, step_type, status, metadata, length(step_payload) AS plen, substr(step_payload, 1, 2048) AS payload_head FROM steps WHERE status IN (1, 2, 8, 9, 11) ORDER BY idx DESC LIMIT 10')
        .all();

      const lastModelStepRow = db
        .prepare('SELECT idx, step_type, status, error_details, step_payload, metadata FROM steps WHERE step_type IN (15, 17, 23) ORDER BY idx DESC LIMIT 1')
        .get();

      const latestNonUserStep = db
        .prepare('SELECT idx, step_type, status, error_details, step_payload, metadata FROM steps WHERE step_type != 14 ORDER BY idx DESC LIMIT 1')
        .get();

      const lastGenMetaRow =
        maxIdx >= 0 ? db.prepare('SELECT size, length(data) AS dlen FROM gen_metadata WHERE idx = ?').get(maxIdx) : null;
      const lastGenSig = lastGenMetaRow ? `${maxIdx}:${lastGenMetaRow.size}:${lastGenMetaRow.dlen}` : '';

      // Tool step durations (union of [startMs, completedMs] across tool steps when timestamps exist).
      let toolDurationMs = 0;
      try {
        const toolMetaRows = db
          .prepare('SELECT metadata FROM steps WHERE step_type NOT IN (14, 15, 17, 23, 101) AND metadata IS NOT NULL')
          .all();
        const intervals = [];
        for (let i = 0; i < toolMetaRows.length; i++) {
          const { startMs, completedMs } = extractStepTimingMs(toolMetaRows[i].metadata);
          if (startMs > 0 && completedMs >= startMs) {
            intervals.push([startMs, completedMs]);
          }
        }
        toolDurationMs = unionIntervalMs(intervals);
      } catch {
        // Virtual/remote DB adapters may omit full tool metadata rows; keep toolDurationMs = 0 cleanly.
        toolDurationMs = 0;
      }

      let inc = incrementalMetricsMap.get(dbPath);
      if (
        inc &&
        (typeof inc.totalCacheWrite !== 'number' ||
          (inc.items.length > 0 &&
            (typeof inc.items[0].modelName !== 'string' || typeof inc.items[0].errCode !== 'number')) ||
          typeof inc.lastGenSig !== 'string' ||
          rowCount < inc.rowCount ||
          maxIdx < inc.maxIdx ||
          totalStepsCount < inc.totalStepsCount ||
          maxStepIdxAll < inc.maxStepIdxAll ||
          userStepsCount < inc.userStepsCount ||
          lastUserStepIdx < inc.lastUserStepIdx ||
          lastCheckpointIdx < inc.lastCheckpointIdx ||
          (lastUserStepIdx === inc.lastUserStepIdx && lastUserStepSig !== inc.lastUserStepSig) ||
          (rowCount === inc.rowCount && maxIdx === inc.maxIdx && lastGenSig !== inc.lastGenSig) ||
          (lastUserStepIdx !== inc.lastUserStepIdx && userStepsCount <= inc.userStepsCount))
      ) {
        inc = null;
      }

      if (inc) {
        const startIdx = inc.maxIdx;
        const deltaRows = db.prepare('SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx ASC').all(startIdx);
        while (inc.items.length > 0 && inc.items[inc.items.length - 1].idx >= startIdx) {
          const popped = inc.items.pop();
          inc.totalIn -= popped.inTok;
          inc.totalCacheWrite -= popped.cacheWrite;
          inc.totalCache -= popped.cacheRead;
          inc.totalOut -= popped.outTok;
          inc.totalThink -= popped.thinkTok;
          inc.totalResp -= popped.respTok;
        }
        while (inc.validItems.length > 0 && inc.validItems[inc.validItems.length - 1].idx >= startIdx) {
          inc.validItems.pop();
        }
        if (inc.items.length + deltaRows.length === rowCount) {
          for (let i = 0; i < deltaRows.length; i++) {
            const p = parseGenMetadataRow(deltaRows[i]);
            inc.items.push(p);
            inc.totalIn += p.inTok;
            inc.totalCacheWrite += p.cacheWrite;
            inc.totalCache += p.cacheRead;
            inc.totalOut += p.outTok;
            inc.totalThink += p.thinkTok;
            inc.totalResp += p.respTok;
            if (p.ctx > 0 || p.outTok > 0) {
              inc.validItems.push(p);
            }
          }
          inc.rowCount = rowCount;
          inc.maxIdx = maxIdx;
          inc.userStepsCount = userStepsCount;
          inc.lastUserStepIdx = lastUserStepIdx;
          inc.lastUserStepSig = lastUserStepSig;
          inc.totalStepsCount = totalStepsCount;
          inc.maxStepIdxAll = maxStepIdxAll;
          inc.lastCheckpointIdx = lastCheckpointIdx;
          inc.lastGenSig = lastGenSig;
        } else {
          inc = null;
        }
      }

      if (!inc) {
        const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
        const items = [];
        const validItems = [];
        let totalIn = 0;
        let totalCacheWrite = 0;
        let totalCache = 0;
        let totalOut = 0;
        let totalThink = 0;
        let totalResp = 0;
        for (let i = 0; i < rows.length; i++) {
          const p = parseGenMetadataRow(rows[i]);
          items.push(p);
          totalIn += p.inTok;
          totalCacheWrite += p.cacheWrite;
          totalCache += p.cacheRead;
          totalOut += p.outTok;
          totalThink += p.thinkTok;
          totalResp += p.respTok;
          if (p.ctx > 0 || p.outTok > 0) {
            validItems.push(p);
          }
        }
        inc = {
          rowCount: rows.length,
          maxIdx: rows.length > 0 ? rows[rows.length - 1].idx : -1,
          userStepsCount,
          lastUserStepIdx,
          lastUserStepSig,
          totalStepsCount,
          maxStepIdxAll,
          lastCheckpointIdx,
          lastGenSig,
          items,
          validItems,
          totalIn,
          totalCacheWrite,
          totalCache,
          totalOut,
          totalThink,
          totalResp
        };
      }

      db.close();
      db = null;
      setIncrementalMetrics(dbPath, inc);

      const valid = inc.validItems;
      const fallbackGen = inc.items.length > 0 ? inc.items[inc.items.length - 1] : null;
      if (
        valid.length === 0 &&
        !hasValidHostCtx &&
        !(fallbackGen && fallbackGen.estimatedCtxUsed != null && fallbackGen.estimatedCtxUsed > 0) &&
        activeStepRows.length === 0
      ) {
        const emptyPayload = buildQuotaOnlySnapshot(quota, nowMs);
        emptyPayload.cid = cascadeId;
        emptyPayload.cascadeId = cascadeId;
        emptyPayload.session.id = cascadeId;
        emptyPayload.sig = sig;
        setMetricsCache(dbPath, { sig, payload: emptyPayload });
        return emptyPayload;
      }

      const last = valid.length > 0 ? valid[valid.length - 1] : fallbackGen || { idx: -1, maxStepIdx: -1, modelName: '' };
      const compactedPending = Boolean(
        lastCheckpoint &&
          (last.maxStepIdx >= 0 ? lastCheckpoint.idx > last.maxStepIdx : lastCheckpoint.cpMetaIdx > last.idx)
      );
      const compactSummaryKb =
        compactedPending && lastCheckpoint && lastCheckpoint.summaryBytes > 0
          ? Number((lastCheckpoint.summaryBytes / 1024).toFixed(1))
          : 0;
      const activeCompactRow = activeStepRows.find((r) => r.step_type === 23) || null;
      const compactingNow = Boolean(activeCompactRow);
      const currentTurnFloorIdx = lastUserStepIdx;
      const isDaemonToolStep = (row) => {
        if (!row || !row.payload_head) return false;
        try {
          const text =
            Buffer.isBuffer(row.payload_head) || row.payload_head instanceof Uint8Array
              ? Buffer.from(row.payload_head).toString('utf8')
              : String(row.payload_head);
          return /"IsDaemon"\s*:\s*true\b|"isDaemon"\s*:\s*true\b/.test(text);
        } catch {
          return false;
        }
      };
      const nonUserActive = activeStepRows.filter((r) => {
        if (r.step_type === 14) return false;
        if (last.maxStepIdx < 0 || r.idx > last.maxStepIdx) return true;
        // Background tool/subagent steps launched in the current turn stay status=RUNNING
        // while a subsequent PLANNER_RESPONSE finishes with an interim wait message.
        // Skip explicit daemon commands (IsDaemon: true) once the model has already responded after them.
        const isToolLikeStep =
          r.step_type !== 15 && r.step_type !== 17 && r.step_type !== 23 && r.step_type !== 101;
        return Boolean(
          isToolLikeStep && !isDaemonToolStep(r) && (currentTurnFloorIdx < 0 || r.idx > currentTurnFloorIdx)
        );
      });
      const generatingPending = compactingNow || nonUserActive.length > 0;
      const latestActiveRow = activeCompactRow || nonUserActive[0] || null;
      const pendingKind = !latestActiveRow
        ? 'idle'
        : latestActiveRow.step_type === 23
        ? 'compact'
        : latestActiveRow.step_type === 15
        ? 'llm'
        : 'tool';
      const pendingStepIdx = latestActiveRow ? latestActiveRow.idx : -1;
      const pendingStartedAtMs = latestActiveRow ? extractStepStartMs(latestActiveRow.metadata) : 0;
      const pendingPayloadLen = latestActiveRow ? latestActiveRow.plen || 0 : 0;

      const latestAnyGen = inc.items.length > 0 ? inc.items[inc.items.length - 1] : null;
      let tailRetryErrCount = 0;
      let tailRetryErrMsg = '';
      for (let i = inc.items.length - 1; i >= 0; i--) {
        const it = inc.items[i];
        if (it && it.errCode === 1 && it.errMsg && (it.maxStepIdx < 0 || it.maxStepIdx >= lastUserStepIdx)) {
          tailRetryErrCount++;
          if (!tailRetryErrMsg) tailRetryErrMsg = it.errMsg;
        } else {
          break;
        }
      }

      const step17InTail = Boolean(
        latestNonUserStep &&
          latestNonUserStep.step_type === 17 &&
          (lastUserStepIdx < 0 || latestNonUserStep.idx >= lastUserStepIdx) &&
          (last.maxStepIdx < 0 || latestNonUserStep.idx > last.maxStepIdx)
      );
      const step17RawMsg = step17InTail ? extractStep17Message(latestNonUserStep) : '';
      const step17TailActive = Boolean(step17InTail && !isCancelText(step17RawMsg));
      const step17TsMs = step17TailActive ? extractStepStartMs(latestNonUserStep.metadata) : 0;
      const step17Msg = step17TailActive ? step17RawMsg : '';
      const lsRetrySinceMs = generatingPending ? pendingStartedAtMs : step17TsMs;
      const lsRetryInfo =
        (generatingPending || step17TailActive) && lsLogFile
          ? readRecentLsRetryInfo(lsLogFile, lsRetrySinceMs)
          : null;
      const pendingRetrying = Boolean(
        (generatingPending && (tailRetryErrCount > 0 || (lsRetryInfo && lsRetryInfo.attempt > 0))) ||
          (step17TailActive && lsRetryInfo && lsRetryInfo.attempt > 0 && nowMs - lsRetryInfo.tsMs <= 240000)
      );
      const pendingRetryCount = Math.max(tailRetryErrCount, lsRetryInfo ? lsRetryInfo.attempt : 0);
      const pendingRetryReason = (lsRetryInfo && lsRetryInfo.reason) || tailRetryErrMsg || step17Msg || '';

      let stepErrMsg = '';
      if (lastModelStepRow && lastModelStepRow.idx >= lastUserStepIdx) {
        if (lastModelStepRow.status === 7) {
          const rawDetail = lastModelStepRow.error_details
            ? Buffer.from(lastModelStepRow.error_details)
                .toString('utf8')
                .replace(/[^\x20-\x7e\u4e00-\u9fff]+/g, ' ')
                .trim()
                .slice(0, 180)
            : '步骤执行失败 (ERROR)';
          if (!isCancelText(rawDetail)) stepErrMsg = rawDetail;
        } else if (step17TailActive) {
          stepErrMsg = step17Msg || 'API 调用失败 (ERROR_MESSAGE)';
        }
      }

      const latestGenErrored = Boolean(
        !generatingPending &&
          latestAnyGen &&
          latestAnyGen.errCode === 1 &&
          latestAnyGen.errMsg &&
          !isCancelText(latestAnyGen.errMsg) &&
          (lastUserStepIdx < 0 || latestAnyGen.maxStepIdx < 0 || latestAnyGen.maxStepIdx >= lastUserStepIdx)
      );
      const effectiveExecuting = generatingPending || pendingRetrying;
      const rawLastErrorMsg = !effectiveExecuting
        ? stepErrMsg || (latestGenErrored ? latestAnyGen.errMsg : '')
        : '';
      const lastErrorMsg = rawLastErrorMsg && !isCancelText(rawLastErrorMsg) ? rawLastErrorMsg : '';

      const periodTotals =
        !customOpenDb && extraOpts?.includePeriodTotals !== false
          ? computeLocalPeriodTotals(conversationsDir, DatabaseSync, nowMs)
          : { todayTotal: null, monthTotal: null };

      const payload = buildUnifiedTelemetrySnapshot({
        cid: cascadeId,
        sig,
        updatedAtMs: nowMs,
        validItems: valid,
        allItems: inc.items,
        userStepIdxs,
        totalStepsCount,
        stepCounts,
        compactionCount,
        compacting: compactingNow,
        compactedPending,
        compactSummaryKb,
        manualLim,
        fallbackLim,
        toolDurationMs,
        todayTotal: periodTotals.todayTotal,
        monthTotal: periodTotals.monthTotal,
        hostContext,
        quota,
        status: {
          pendingKind,
          pendingStepIdx,
          pendingStartedAtMs,
          pendingPayloadLen,
          pendingRetrying,
          pendingRetryCount,
          retryReason: pendingRetryReason,
          lastErrorMsg,
          totalSteps: totalStepsCount,
          totalGenerations: valid.length,
          lastModelLabel: last.modelName || ''
        }
      });

      setMetricsCache(dbPath, { sig, payload });
      return payload;
    } catch {
      return {
        cid: cascadeId,
        cascadeId,
        transientError: true,
        cachedPayload: cached?.payload || null
      };
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }

  function buildLsConversationMetrics(cascadeId, lsData, extraOpts = {}) {
    const cfg = getConfig() || {};
    const quota = extraOpts.quota ?? null;
    const manualLim = cfg.manualContextLimit || 0;
    const fallbackLim = cfg.fallbackContextLimit || 256000;
    const sig = `${lsData.sig}|lim:${manualLim}:${fallbackLim}|q:${buildQuotaSig(quota)}`;
    const cacheKey = `ls://${cascadeId}`;
    const cached = metricsCache.get(cacheKey);
    if (cached?.sig === sig) return cached.payload;
    const allItems = parseLsGeneratorMetadataItems(lsData.generatorMetadata, lsData.steps);
    const validItems = allItems.filter((item) => item.ctx > 0 || item.outTok > 0);
    const summary = parseLsStepsSummary(lsData.steps, lsData.runStatus, { fullyIdle: lsData.fullyIdle === true });
    summary.totalStepsCount = lsData.totalSteps ?? summary.totalStepsCount;
    summary.status.totalSteps = summary.totalStepsCount;
    summary.status.totalGenerations = lsData.totalGm ?? validItems.length;
    if (summary.status.pendingKind === 'idle' && !summary.status.lastErrorMsg) {
      const last = allItems.at(-1);
      if (last?.errMsg && !isCancelText(last.errMsg)) summary.status.lastErrorMsg = last.errMsg;
    }
    const payload = buildUnifiedTelemetrySnapshot({
      cid: cascadeId, sig, updatedAtMs: extraOpts.nowMs ?? Date.now(),
      ...summary, validItems, allItems, manualLim, fallbackLim,
      todayTotal: null, monthTotal: null, hostContext: lsData.hostContext, quota
    });
    setMetricsCache(cacheKey, { sig, payload });
    return payload;
  }

  return { parseConversationMetrics, buildLsConversationMetrics };
}
