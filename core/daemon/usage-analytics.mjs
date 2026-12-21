/** Read-only calendar day & per-request rollups of conversation usage. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToDaemon } from 'node:timers/promises';
import { extractStepStartMs, parseGenMetadataRow, parseProto } from './protobuf.mjs';

export const CACHE_SCHEMA_VERSION = 8;
export const WEEKLY_LEDGER_SCHEMA_VERSION = 1;
export const REQUEST_RETENTION_DAYS = 182;
const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const CYCLE_MATCH_TOLERANCE_MS = 10 * 60 * 1000;
const MAX_LEDGER_CYCLES_PER_POOL = 52;
const LEDGER_SAVE_THROTTLE_MS = 10 * 60 * 1000;
const LEDGER_POOL_LABELS = { gemini: 'Gemini', claude: 'Claude / GPT', argon: 'Argon' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_FIELDS = ['inTok', 'cacheRead', 'cacheWrite', 'outTok'];
const MODEL_FIELDS = [...TOKEN_FIELDS, 'thinkTok', 'respTok', 'totalTok', 'effectiveTok', 'calls', 'durSec', 'errCount'];
const EFFORT_FIELDS = ['calls', 'totalTok', 'effectiveTok', 'inTok', 'cacheRead', 'outTok', 'durSec'];
const SUM_FIELDS = [...MODEL_FIELDS, 'ttftSum', 'ttftCount', 'streamSum', 'streamOutTok'];
const STEP_FIELDS = ['userTurns', 'toolCalls', 'compactions', 'errorSteps', 'modelSteps'];
const DETAIL_FIELDS = [...TOKEN_FIELDS, 'thinkTok', 'calls', 'durSec', 'streamSum', 'streamOutTok'];
const STEP_NAMES = { 14: 'userTurns', 15: 'modelSteps', 17: 'errorSteps', 23: 'compactions', 101: 'toolCalls', 132: 'toolCalls' };
const SLOW_REQ_SEC = 15;
const SSH_BATCH_SIZE = 16;

const dict = () => Object.create(null);
const zeros = fields => Object.fromEntries(fields.map(field => [field, 0]));
const percent = (part, whole) => whole > 0 ? 100 * part / whole : 0;
const blankTotals = () => ({ ...zeros(SUM_FIELDS), maxCtxSeen: 0, maxCtxLimit: 0 });
const blankDay = () => ({ ...blankTotals(), ...zeros(STEP_FIELDS), byModel: dict(), byEffort: dict() });
const scanStats = () => ({ totalDbs: 0, parsedDbs: 0, cachedDbs: 0, failedDbs: 0, scanMs: 0 });
const decodeHex = hex => Buffer.from(hex ?? '', 'hex');

export function formatLocalDayKey(ms) {
  const d = new Date(ms);
  return [String(d.getFullYear()).padStart(4, '0'), String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0')].join('-');
}

export function resolveQuotaPoolKey(modelName, hasArgonPool = false) {
  const s = String(modelName || '').trim();
  if (!s) return null;
  if (/(?:^|[^a-z])argon(?:$|[^a-z])/i.test(s)) {
    return hasArgonPool ? 'argon' : 'gemini';
  }
  if (
    /claude|sonnet|opus|haiku|anthropic|gpt|openai|perplexity|fable/i.test(s) ||
    /(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/i.test(s) ||
    /^3p(?:$|[-_])/i.test(s)
  ) {
    return 'claude';
  }
  if (/gemini|hydrogen|helium|carbon|neon|orchestrator/i.test(s)) {
    return 'gemini';
  }
  return null;
}

export function computeWeightedTokens({ inTok = 0, cacheWrite = 0, cacheRead = 0, outTok = 0 } = {}) {
  const i = Number(inTok) || 0;
  const cw = Number(cacheWrite) || 0;
  const cr = Number(cacheRead) || 0;
  const o = Number(outTok) || 0;
  return Math.round(i + cw * 1.25 + cr * 0.1 + o * 5);
}

const DEC_1_2026_UTC = Date.UTC(2026, 11, 1, 0, 0, 0);
const JAN_1_2027_UTC = Date.UTC(2027, 0, 1, 0, 0, 0);

export function resolveModelPricingUsd(modelName, ms = Date.now()) {
  let fam = canonicalModelFamily(modelName);
  if (!fam) return null;
  fam = fam.replace(/(?:-(?:tiered|extra-high|xhigh|high|medium|low|minimal|max|n|thinking|preview|latest|\d{8}))+$/i, '');
  const hasTs = Number.isFinite(ms) && ms > 0;
  if (fam === 'gemini-4-carbon' || fam === 'gemini-4-argon' || fam === 'orchestrator-carbon') {
    return hasTs && ms < DEC_1_2026_UTC
      ? { in: 2.0, cacheWrite: 2.0, cacheRead: 0.10, out: 10.0, provider: 'google', tier: 'promo' }
      : { in: 4.0, cacheWrite: 4.0, cacheRead: 0.20, out: 20.0, provider: 'google', tier: 'standard' };
  }
  if (fam === 'gemini-4-neon' || fam === 'orchestrator-neon') {
    return { in: 3.0, cacheWrite: 3.0, cacheRead: 0.15, out: 15.0, provider: 'google', tier: 'standard' };
  }
  if (fam === 'gemini-4-hydrogen' || fam === 'gemini-4-helium' || fam === 'gemini-helium') {
    return { in: 1.5, cacheWrite: 1.5, cacheRead: 0.075, out: 7.5, provider: 'google', tier: 'standard' };
  }
  if (fam === 'gemini-3-5-flash-lite') {
    return { in: 0.3, cacheWrite: 0.3, cacheRead: 0.03, out: 2.5, provider: 'google', tier: 'standard' };
  }
  if (fam === 'gemini-3-8-flash' || fam === 'gemini-3-6-flash') {
    return hasTs && ms < JAN_1_2027_UTC
      ? { in: 0.75, cacheWrite: 0.75, cacheRead: 0.075, out: 3.75, provider: 'google', tier: 'promo' }
      : { in: 1.5, cacheWrite: 1.5, cacheRead: 0.15, out: 7.5, provider: 'google', tier: 'standard' };
  }
  if (fam === 'claude-opus-5-5') {
    return { in: 4.0, cacheWrite: 5.0, cacheRead: 0.20, out: 20.0, provider: 'anthropic', tier: 'standard' };
  }
  if (fam === 'claude-sonnet-5-5') {
    return { in: 2.0, cacheWrite: 2.5, cacheRead: 0.10, out: 10.0, provider: 'anthropic', tier: 'standard' };
  }
  if (fam === 'claude-opus-4-6') {
    return { in: 5.0, cacheWrite: 6.25, cacheRead: 0.50, out: 25.0, provider: 'anthropic', tier: 'standard' };
  }
  if (fam === 'claude-sonnet-4-6') {
    return { in: 3.0, cacheWrite: 3.75, cacheRead: 0.30, out: 15.0, provider: 'anthropic', tier: 'standard' };
  }
  if (fam === 'claude-haiku-4-5') {
    return { in: 1.0, cacheWrite: 1.25, cacheRead: 0.10, out: 5.0, provider: 'anthropic', tier: 'standard' };
  }
  if (fam === 'gpt-6-3-astra' || fam === 'gpt-6-3') {
    return { in: 4.0, cacheWrite: 4.0, cacheRead: 0.20, out: 20.0, provider: 'openai', tier: 'standard' };
  }
  if (fam === 'gpt-5-4') {
    return { in: 2.5, cacheWrite: 2.5, cacheRead: 0.25, out: 15.0, provider: 'openai', tier: 'standard' };
  }
  if (fam === 'gpt-5') {
    return { in: 1.25, cacheWrite: 1.25, cacheRead: 0.125, out: 10.0, provider: 'openai', tier: 'standard' };
  }
  if (fam === 'gpt-5-mini') {
    return { in: 0.25, cacheWrite: 0.25, cacheRead: 0.025, out: 2.0, provider: 'openai', tier: 'standard' };
  }
  if (fam === 'gpt-5-nano') {
    return { in: 0.05, cacheWrite: 0.05, cacheRead: 0.005, out: 0.4, provider: 'openai', tier: 'standard' };
  }
  if (fam === 'gpt-oss-120b') {
    return { in: 0.15, cacheWrite: 0.15, cacheRead: 0.075, out: 0.6, provider: 'openai', tier: 'standard' };
  }
  return null;
}

export function estimateRequestCostUsd({ model, ms = 0, inTok = 0, cacheWrite = 0, cacheRead = 0, outTok = 0 } = {}) {
  const rate = resolveModelPricingUsd(model, ms);
  if (!rate) return null;
  const i = Number(inTok) || 0;
  const cw = Number(cacheWrite) || 0;
  const cr = Number(cacheRead) || 0;
  const o = Number(outTok) || 0;
  return (i * rate.in + cw * rate.cacheWrite + cr * rate.cacheRead + o * rate.out) / 1e6;
}

function createBlankLedgerState() {
  return {
    version: WEEKLY_LEDGER_SCHEMA_VERSION,
    pools: {
      gemini: { cycles: [] },
      claude: { cycles: [] },
      argon: { cycles: [] }
    }
  };
}

function nextLocalMondayMs(nowMs) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  const offsetFromMon = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - offsetFromMon + 7);
  return d.getTime();
}

function aggregatePoolWindowRequests(poolReqs, startMs, endMs) {
  let calls = 0;
  let inTok = 0;
  let cacheWrite = 0;
  let cacheRead = 0;
  let outTok = 0;
  let thinkTok = 0;
  let respTok = 0;
  let errCount = 0;
  let estCostSum = 0;
  let pricedCalls = 0;
  let unpricedCalls = 0;
  let claudeNoCacheWriteCalls = 0;
  const chatSet = new Set();
  const byModel = new Map();

  for (const item of poolReqs) {
    const req = item.req;
    if (req.ms < startMs || req.ms >= endMs) continue;
    calls++;
    if (item.chatId) chatSet.add(item.chatId);
    const i = req.inTok || 0;
    const cw = req.cacheWrite || 0;
    const cr = req.cacheRead || 0;
    const o = req.outTok || 0;
    const th = req.thinkTok || 0;
    const rs = req.respTok || 0;
    inTok += i;
    cacheWrite += cw;
    cacheRead += cr;
    outTok += o;
    thinkTok += th;
    respTok += rs;
    if (req.errMsg || req.errCode) errCount++;

    const reqCost = estimateRequestCostUsd(req);
    if (reqCost !== null) {
      estCostSum += reqCost;
      pricedCalls++;
      if (resolveQuotaPoolKey(req.model) === 'claude' && !(cw > 0) && i > 0) {
        claudeNoCacheWriteCalls++;
      }
    } else {
      unpricedCalls++;
    }

    const mKey = baseModelName(req.model);
    let m = byModel.get(mKey);
    if (!m) {
      m = { model: mKey, calls: 0, outTok: 0, uncachedInTok: 0, cacheRead: 0, weightedTok: 0, costSum: 0, pricedCalls: 0, unpricedCalls: 0 };
      byModel.set(mKey, m);
    }
    m.calls++;
    m.outTok += o;
    m.uncachedInTok += i + cw;
    m.cacheRead += cr;
    m.weightedTok += computeWeightedTokens({ inTok: i, cacheWrite: cw, cacheRead: cr, outTok: o });
    if (reqCost !== null) {
      m.costSum += reqCost;
      m.pricedCalls++;
    } else {
      m.unpricedCalls++;
    }
  }

  const uncachedInTok = inTok + cacheWrite;
  const totalTok = uncachedInTok + cacheRead + outTok;
  const weightedTok = computeWeightedTokens({ inTok, cacheWrite, cacheRead, outTok });
  const cacheHitRate = round1(percent(cacheRead, uncachedInTok + cacheRead)) ?? 0;
  const models = [...byModel.values()]
    .sort((a, b) => b.weightedTok - a.weightedTok || b.calls - a.calls || a.model.localeCompare(b.model))
    .slice(0, 6)
    .map((m) => ({
      model: m.model,
      calls: m.calls,
      outTok: m.outTok,
      uncachedInTok: m.uncachedInTok,
      cacheRead: m.cacheRead,
      weightedTok: m.weightedTok,
      estCostUsd: m.pricedCalls > 0 ? round4(m.costSum) : (m.calls === 0 ? 0 : null),
      unpricedCalls: m.unpricedCalls
    }));

  return {
    calls,
    chats: chatSet.size,
    inTok,
    cacheWrite,
    cacheRead,
    outTok,
    thinkTok,
    respTok,
    totalTok,
    uncachedInTok,
    cacheHitRate,
    weightedTok,
    estCostUsd: pricedCalls > 0 ? round4(estCostSum) : (calls === 0 ? 0 : null),
    pricedCalls,
    unpricedCalls,
    hasClaudeNoCacheWrite: claudeNoCacheWriteCalls > 0,
    errCount,
    models
  };
}

export function buildWeeklyQuotaLedger({
  entries = [],
  quota = null,
  ledgerState = null,
  nowMs = Date.now(),
  maxWeeks = 12,
  retentionCutoffMs = null
} = {}) {
  const hasArgon = Boolean(
    quota?.pools?.argon ||
    (ledgerState?.pools?.argon?.cycles && ledgerState.pools.argon.cycles.length > 0)
  );
  const poolKeys = hasArgon ? ['gemini', 'claude', 'argon'] : ['gemini', 'claude'];
  const poolReqsMap = { gemini: [], claude: [], argon: [] };

  for (const [chatId, entry] of entries) {
    if (!entry || entry.empty || !Array.isArray(entry.requests)) continue;
    for (const req of entry.requests) {
      if (!Number.isFinite(req?.ms)) continue;
      const pk = resolveQuotaPoolKey(req.model, hasArgon);
      if (pk && poolReqsMap[pk]) {
        poolReqsMap[pk].push({ chatId, req });
      }
    }
  }

  const frozenUpdates = [];
  const poolsOut = {};
  const fallbackEndMs = nextLocalMondayMs(nowMs);
  const effectiveRetentionCutoff = Number.isFinite(retentionCutoffMs)
    ? retentionCutoffMs
    : nowMs - REQUEST_RETENTION_DAYS * 86400000;

  for (const poolKey of poolKeys) {
    const reqs = poolReqsMap[poolKey] || [];
    const liveWeekly = quota?.pools?.[poolKey]?.weekly || null;
    const liveResetMs = Number.isFinite(liveWeekly?.resetAtMs) && liveWeekly.resetAtMs > 0
      ? liveWeekly.resetAtMs
      : null;

    const storedCycles = Array.isArray(ledgerState?.pools?.[poolKey]?.cycles)
      ? ledgerState.pools[poolKey].cycles
          .filter((c) => c && Number.isFinite(c.startMs) && Number.isFinite(c.endMs) && c.endMs > c.startMs)
          .map((c) => ({ ...c }))
      : [];

    // Ensure current live quota cycle is represented even when ledgerState wasn't updated beforehand.
    if (liveResetMs !== null) {
      const liveRemainingPct = typeof liveWeekly.remainingPct === 'number' && Number.isFinite(liveWeekly.remainingPct)
        ? round1(liveWeekly.remainingPct)
        : (typeof liveWeekly.remainingFraction === 'number' && Number.isFinite(liveWeekly.remainingFraction)
            ? round1(liveWeekly.remainingFraction * 100)
            : null);
      const liveUsedPct = typeof liveWeekly.usedPct === 'number' && Number.isFinite(liveWeekly.usedPct)
        ? round1(liveWeekly.usedPct)
        : (liveRemainingPct !== null ? round1(Math.max(0, 100 - liveRemainingPct)) : null);
      const existing = storedCycles.find((c) => Math.abs(c.endMs - liveResetMs) <= CYCLE_MATCH_TOLERANCE_MS);
      if (existing) {
        if (liveRemainingPct !== null) existing.poolRemainingPct = liveRemainingPct;
        if (liveUsedPct !== null) existing.poolUsedPct = liveUsedPct;
        existing.lastObservedAtMs = Math.max(existing.lastObservedAtMs || 0, quota?.fetchedAtMs || nowMs);
      } else {
        storedCycles.push({
          cycleId: `${poolKey}:${liveResetMs}`,
          startMs: liveResetMs - ONE_WEEK_MS,
          endMs: liveResetMs,
          anchorSource: 'official_quota',
          firstObservedAtMs: quota?.fetchedAtMs || nowMs,
          lastObservedAtMs: quota?.fetchedAtMs || nowMs,
          poolRemainingPct: liveRemainingPct,
          poolUsedPct: liveUsedPct,
          minRemainingPct: liveRemainingPct,
          maxUsedPct: liveUsedPct,
          archivedMetrics: null
        });
      }
    }

    storedCycles.sort((a, b) => b.endMs - a.endMs);
    const hasOfficialAnchor = storedCycles.length > 0;
    const anchorEndMs = liveResetMs !== null
      ? liveResetMs
      : (storedCycles[0]?.endMs || fallbackEndMs);

    // Step backward from anchorEndMs to cover up to maxWeeks weeks without overlapping observed official cycles.
    const combined = [...storedCycles];
    const overlapsExisting = (sMs, eMs) =>
      combined.some((c) => Math.abs(c.endMs - eMs) <= CYCLE_MATCH_TOLERANCE_MS || (sMs < c.endMs - CYCLE_MATCH_TOLERANCE_MS && eMs > c.startMs + CYCLE_MATCH_TOLERANCE_MS));

    let cursorEnd = anchorEndMs;
    while (cursorEnd + ONE_WEEK_MS <= nowMs) {
      cursorEnd += ONE_WEEK_MS;
    }
    for (let step = 0; step < maxWeeks; step++) {
      const eMs = cursorEnd - step * ONE_WEEK_MS;
      const sMs = eMs - ONE_WEEK_MS;
      if (!overlapsExisting(sMs, eMs)) {
        const isRecent = step < 4;
        const hasReqs = isRecent || reqs.some((x) => x.req.ms >= sMs && x.req.ms < eMs);
        if (hasReqs) {
          combined.push({
            cycleId: `${poolKey}:${eMs}`,
            startMs: sMs,
            endMs: eMs,
            anchorSource: hasOfficialAnchor ? 'projected_from_anchor' : 'calendar_fallback',
            firstObservedAtMs: null,
            lastObservedAtMs: null,
            poolRemainingPct: null,
            poolUsedPct: null,
            minRemainingPct: null,
            maxUsedPct: null,
            archivedMetrics: null
          });
        }
      }
    }

    combined.sort((a, b) => b.endMs - a.endMs);
    const trimmed = combined.slice(0, maxWeeks);

    const cycles = trimmed.map((c) => {
      const isClosed = c.endMs <= nowMs;
      const useArchived = Boolean(
        isClosed &&
        c.archivedMetrics &&
        c.startMs < effectiveRetentionCutoff
      );
      const metrics = useArchived
        ? c.archivedMetrics
        : aggregatePoolWindowRequests(reqs, c.startMs, c.endMs);

      if (
        isClosed &&
        c.anchorSource === 'official_quota' &&
        (!c.archivedMetrics || typeof c.archivedMetrics.estCostUsd !== 'number') &&
        c.startMs >= effectiveRetentionCutoff
      ) {
        frozenUpdates.push({ poolKey, cycleId: c.cycleId, endMs: c.endMs, metrics });
      }

      const poolUsedPct = c.anchorSource === 'official_quota'
        ? (typeof c.poolUsedPct === 'number' && Number.isFinite(c.poolUsedPct) ? round1(c.poolUsedPct) : null)
        : null;
      const poolRemainingPct = c.anchorSource === 'official_quota'
        ? (typeof c.poolRemainingPct === 'number' && Number.isFinite(c.poolRemainingPct) ? round1(c.poolRemainingPct) : null)
        : null;

      return {
        cycleId: c.cycleId,
        startMs: c.startMs,
        endMs: c.endMs,
        isCurrent: nowMs >= c.startMs && nowMs < c.endMs,
        anchorSource: c.anchorSource,
        poolUsedPct,
        poolRemainingPct,
        poolObservedAtMs: c.anchorSource === 'official_quota' ? (c.lastObservedAtMs || null) : null,
        weightedDeltaPct: null,
        costDeltaPct: null,
        ...metrics
      };
    });

    for (let i = 0; i < cycles.length - 1; i++) {
      const cur = cycles[i];
      const prev = cycles[i + 1];
      if (prev && prev.weightedTok > 0) {
        cur.weightedDeltaPct = round1(((cur.weightedTok - prev.weightedTok) / prev.weightedTok) * 100);
      }
      if (prev && typeof prev.estCostUsd === 'number' && prev.estCostUsd > 0 && typeof cur.estCostUsd === 'number') {
        cur.costDeltaPct = round1(((cur.estCostUsd - prev.estCostUsd) / prev.estCostUsd) * 100);
      }
    }

    poolsOut[poolKey] = {
      key: poolKey,
      label: LEDGER_POOL_LABELS[poolKey] || poolKey,
      hasOfficialAnchor,
      current: cycles.find((c) => c.isCurrent) || cycles[0] || null,
      cycles
    };
  }

  const activePoolKey =
    (quota?.activePoolKey && poolsOut[quota.activePoolKey] ? quota.activePoolKey : null) ||
    (poolsOut.gemini ? 'gemini' : poolKeys[0]);

  return {
    ledger: {
      generatedAtMs: nowMs,
      activePoolKey,
      formula: { inWeight: 1, cacheWriteWeight: 1.25, cacheReadWeight: 0.1, outWeight: 5 },
      pools: poolsOut
    },
    frozenUpdates
  };
}

function baseModelName(model) {
  return String(model || 'Unknown')
    .replace(/\s*\((?:Extra High|XHigh|High|Medium|Low|Minimal)\)\s*$/i, '')
    .trim() || 'Unknown';
}

export function canonicalModelFamily(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/\s*\((?:extra[\s_-]*high|x[\s_-]*high|high|medium|low|minimal|max)\)\s*$/i, '');
  s = s.replace(/[().\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  s = s.replace(/(?:-(?:tiered|extra-high|xhigh|high|medium|low|minimal|max|n))+$/i, '');
  s = s.replace(/^gemini-(neon|carbon|hydrogen|argon|helium)$/, 'gemini-4-$1');
  return s;
}

export function extractExplicitEffort(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  const paren = s.match(/\(\s*(extra[\s_-]*high|x[\s_-]*high|high|medium|low|minimal|max)\s*\)\s*$/i);
  const tail = paren ? paren[1] : s.match(/(?:^|[-_\s])(extra[-_\s]*high|x[-_\s]*high|high|medium|low|minimal|max)$/i)?.[1];
  if (!tail) return '';
  const norm = tail.replace(/[\s_-]+/g, '');
  if (norm === 'extrahigh' || norm === 'xhigh') return 'xhigh';
  return norm;
}

export function detectModelFieldMismatch(displayRaw, idRaw, plannerRaw) {
  const display = String(displayRaw || '').trim();
  const modelId = String(idRaw || '').trim();
  const planner = String(plannerRaw || '').trim();
  const fields = [display, modelId, planner].filter(Boolean);
  if (fields.length < 2) return null;
  const families = new Set(fields.map(canonicalModelFamily).filter(Boolean));
  if (families.size > 1) {
    return { display, modelId, planner, reason: 'family_mismatch' };
  }
  const efforts = new Set(fields.map(extractExplicitEffort).filter(Boolean));
  if (efforts.size > 1) {
    return { display, modelId, planner, reason: 'effort_mismatch' };
  }
  return null;
}

export function classifyModelTierRank(modelName) {
  const fam = canonicalModelFamily(modelName);
  const effort = extractExplicitEffort(modelName);
  let familyRank = 0;
  if (/(?:^|-)(?:opus|neon)(?:-|$)/i.test(fam)) familyRank = 4;
  else if (/(?:^|-)(?:sonnet|carbon|pro)(?:-|$)/i.test(fam)) familyRank = 3;
  else if (/(?:^|-)(?:hydrogen|helium|argon)(?:-|$)/i.test(fam)) familyRank = 2;
  else if (/(?:^|-)(?:flash|haiku|mini|lite)(?:-|$)/i.test(fam)) familyRank = 1;
  const effortRankMap = { max: 6, xhigh: 5, high: 4, medium: 3, low: 2, minimal: 1 };
  const effortRank = effortRankMap[effort] || 0;
  return { family: fam, familyRank, effortRank };
}

function compareTransitionDirection(fromModel, toModel) {
  const a = classifyModelTierRank(fromModel);
  const b = classifyModelTierRank(toModel);
  if (a.family && b.family && a.family === b.family) {
    if (a.effortRank && b.effortRank && a.effortRank !== b.effortRank) {
      return b.effortRank < a.effortRank ? 'downgrade' : 'upgrade';
    }
    return 'lateral';
  }
  if (a.familyRank && b.familyRank && a.familyRank !== b.familyRank) {
    return b.familyRank < a.familyRank ? 'downgrade' : 'upgrade';
  }
  return 'lateral';
}

function hasStepInRange(sortedIdxs, loExclusive, hiInclusive) {
  if (!sortedIdxs.length || hiInclusive <= loExclusive) return false;
  let lo = 0;
  let hi = sortedIdxs.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (sortedIdxs[mid] <= loExclusive) lo = mid + 1;
    else hi = mid;
  }
  return lo < sortedIdxs.length && sortedIdxs[lo] <= hiInclusive;
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function round1(v) {
  return v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10;
}

function round2(v) {
  return v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100;
}

function round3(v) {
  return v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000;
}

function round4(v) {
  return v == null || !Number.isFinite(v) ? null : Math.round(v * 10000) / 10000;
}

function sanitizeErrorMsg(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s
    .replace(/file:\/\/[^\s"'`<>)]+/gi, '<path>')
    .replace(/(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp|private|opt|etc)\/)[^\s"'`<>),;:]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function localDayStartMs(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
}

function localDayEndMs(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
}

function addFields(target, source, fields) {
  for (const field of fields) target[field] += source[field] || 0;
}

function addTotals(target, source) {
  addFields(target, source, SUM_FIELDS);
  // Preserve the matching context limit from the call with the highest occupancy.
  const peak = percent(source.maxCtxSeen, source.maxCtxLimit);
  const current = percent(target.maxCtxSeen, target.maxCtxLimit);
  if (peak > current || (peak === current && source.maxCtxSeen > target.maxCtxSeen)) {
    target.maxCtxSeen = source.maxCtxSeen;
    target.maxCtxLimit = source.maxCtxLimit;
  }
}

function addSeries(target, key, source, fields) {
  if (!Object.hasOwn(target, key)) target[key] = zeros(fields);
  addFields(target[key], source, fields);
}

function addDay(target, day) {
  addTotals(target, day);
  addFields(target, day, STEP_FIELDS);
  for (const [key, data] of Object.entries(day.byModel)) addSeries(target.byModel, key, data, MODEL_FIELDS);
  for (const [key, data] of Object.entries(day.byEffort)) addSeries(target.byEffort, key, data, EFFORT_FIELDS);
}

function timestampAt(steps, idx, fallback) {
  if (!steps.length) return fallback;
  let low = 0;
  let high = steps.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (steps[mid][0] <= idx) low = mid + 1;
    else high = mid;
  }
  return steps[Math.max(0, low - 1)][1];
}

function stringField(proto, key) {
  const value = proto.get(key);
  return value instanceof Uint8Array ? Buffer.from(value).toString('utf8').trim() : '';
}

function foreignParentCutoff(refs, selfId, presentIds) {
  return refs.reduce((cutoff, ref) => ref.refCascadeId !== selfId && presentIds.has(ref.refCascadeId)
    ? Math.max(cutoff, ref.forkStepIdx) : cutoff, -1);
}

function firstUserTitle(db, cutoff) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'step_payload'").get()) return '';
  const rows = db.prepare('SELECT step_payload FROM steps WHERE step_type = 14 AND idx > ? ORDER BY idx').iterate(cutoff);
  for (const { step_payload } of rows) {
    // User input lives in field 19. Other payload fields contain IDs, attachments and system context.
    const user = parseProto(parseProto(step_payload || []).get(19) || []);
    const text = stringField(user, 2) || stringField(parseProto(user.get(3) || []), 1);
    const line = text.split(/\r?\n/, 1)[0].trim();
    if (!line || UUID.test(line) || /^\$(?:uuid\b|[0-9a-f]{8}-)/i.test(line) ||
        /^(?:<identity\b|<context_summary\b|<system[_-]|[~/]|[a-z]:[\\/]|file:\/\/|\.{1,2}\/)/i.test(line) ||
        /[\x00-\x1f\ufffd]/.test(line)) continue;
    return [...line].slice(0, 80).join('');
  }
  return '';
}

function readPlanModeSteps(db, cutoff) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'step_payload'").get()) return [];
  const rows = db.prepare('SELECT idx, step_payload FROM steps WHERE step_type = 101 AND idx > ? ORDER BY idx').iterate(cutoff);
  const out = [];
  for (const { idx, step_payload } of rows) {
    if (!step_payload) continue;
    const buf = Buffer.isBuffer(step_payload) ? step_payload : Buffer.from(step_payload);
    if (buf.includes('plan_mode_handoff') || buf.includes('plan_mode_handback')) {
      out.push(idx);
    }
  }
  return out;
}

function readLocalRollup(db, sig, mtimeMs, selfId, presentIds, retentionCutoffMs) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const trajectoryType = tables.has('trajectory_meta')
    ? db.prepare('SELECT trajectory_type FROM trajectory_meta LIMIT 1').get()?.trajectory_type ?? 4 : 4;
  const metadata = tables.has('trajectory_metadata_blob')
    ? db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get()?.data : null;
  const parentRefs = tables.has('parent_references')
    ? db.prepare('SELECT data FROM parent_references ORDER BY rowid').all().map(row => row.data) : [];
  const steps = db.prepare('SELECT idx, step_type, metadata FROM steps WHERE step_type IN (14, 15, 17, 23, 101, 132) AND idx > ? ORDER BY idx');
  const generations = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx');
  return readRollup({
    trajectoryType,
    metadata,
    referenceBlobs: parentRefs,
    stepsAfter: function* (cutoff) {
      for (const { idx, step_type, metadata } of steps.iterate(cutoff)) {
        yield [idx, step_type, extractStepStartMs(metadata)];
      }
    },
    planModeStepsAfter: cutoff => readPlanModeSteps(db, cutoff),
    generations: generations.iterate(),
    titleAfter: cutoff => firstUserTitle(db, cutoff)
  }, sig, mtimeMs, selfId, presentIds, retentionCutoffMs);
}

function readRemoteRollup(snapshot, sig, mtimeMs, selfId, presentIds, retentionCutoffMs) {
  const remotePlanMode = Array.isArray(snapshot.planModeSteps) ? snapshot.planModeSteps : [];
  return readRollup({
    trajectoryType: snapshot.trajectoryType,
    metadata: decodeHex(snapshot.metadata),
    referenceBlobs: snapshot.parentRefs.map(decodeHex),
    stepsAfter: function* (cutoff) {
      for (const [idx, kind, meta] of snapshot.steps) {
        if (idx > cutoff) yield [idx, kind, extractStepStartMs(decodeHex(meta))];
      }
    },
    planModeStepsAfter: cutoff => remotePlanMode.filter(idx => Number.isInteger(idx) && idx > cutoff).sort((a, b) => a - b),
    generations: (function* () {
      for (const [idx, data] of snapshot.generations) yield { idx, data: decodeHex(data) };
    })(),
    titleAfter: () => ''
  }, sig, mtimeMs, selfId, presentIds, retentionCutoffMs);
}

function readRollup({ trajectoryType, metadata, referenceBlobs, stepsAfter, planModeStepsAfter, generations, titleAfter },
  sig, mtimeMs, selfId, presentIds, retentionCutoffMs) {
  const proto = parseProto(metadata || []);
  const ts = parseProto(proto.get(2) || []);
  const createdMs = ts.get(1) > 0 ? ts.get(1) * 1000 + Math.floor((ts.get(2) || 0) / 1e6) : mtimeMs;
  const parentRefs = [];
  for (const data of referenceBlobs) {
    const ref = parseProto(data || []);
    const refCascadeId = stringField(ref, 6).toLowerCase();
    // Protobuf omits scalar zero, which is a valid fork at the first step.
    const forkStepIdx = ref.get(2) ?? 0;
    if (UUID.test(refCascadeId) && Number.isSafeInteger(forkStepIdx) && forkStepIdx >= 0)
      parentRefs.push({ refCascadeId, forkStepIdx });
  }
  const dedupCutoffStepIdx = foreignParentCutoff(parentRefs, selfId, presentIds);
  const rootCascadeId = stringField(proto, 6).toLowerCase();
  const fallbackTitle = trajectoryType === 4 && (!rootCascadeId || rootCascadeId === selfId)
    ? titleAfter(dedupCutoffStepIdx) : '';
  const identity = { sig, trajectoryType, createdMs, projectId: stringField(proto, 18),
    parentCascadeId: stringField(proto, 5).toLowerCase(), rootCascadeId, subagentKind: proto.get(17) || 0,
    parentRefs, dedupCutoffStepIdx, fallbackTitle };
  const totals = blankTotals();
  const daily = dict();
  const byModel = dict();
  const byEffort = dict();
  const counts = zeros(STEP_FIELDS);
  const requests = [];
  const transitions = [];
  let lastActiveMs = 0;
  const stepTimes = [];
  const userStepIdxs = [];
  const steps = [...stepsAfter(dedupCutoffStepIdx)];
  for (const [idx, kind, ms] of steps) {
    if (kind === 15 && ms > 0) stepTimes.push([idx, ms]);
    if (kind === 14) userStepIdxs.push(idx);
    counts[STEP_NAMES[kind]]++;
  }
  const planModeStepIdxs = typeof planModeStepsAfter === 'function' ? planModeStepsAfter(dedupCutoffStepIdx) : [];
  function dayAt(ms) {
    lastActiveMs = Math.max(lastActiveMs, ms);
    const day = daily[formatLocalDayKey(ms)] ??= blankDay();
    day.lastActiveMs = Math.max(day.lastActiveMs || 0, ms);
    return day;
  }
  let prevModel = '';
  let prevStep = -1;
  for (const row of generations) {
    const p = parseGenMetadataRow(row);
    if (p.maxStepIdx >= 0 && p.maxStepIdx <= dedupCutoffStepIdx) continue;
    if (!p.ctx && !p.outTok && !p.totDur) continue;
    const ms = timestampAt(stepTimes, p.maxStepIdx, createdMs);
    const dayKey = formatLocalDayKey(ms);
    const day = dayAt(ms);
    const model = p.modelName || 'Unknown';
    const tag = model.match(/\((Extra High|XHigh|High|Medium|Low|Minimal)\)\s*$/i)?.[1]?.toLowerCase();
    const effort = tag === 'extra high' ? 'xhigh' : tag || 'standard';
    const validStream = p.stream >= 0.5 && p.outTok > 0 && p.outTok / p.stream <= 1000;
    const fieldMismatch = detectModelFieldMismatch(p.modelDisplayRaw, p.modelIdRaw, p.plannerModelRaw);
    const data = { ...p, calls: 1, totalTok: p.ctx + p.outTok, effectiveTok: p.inTok + p.cacheWrite + p.outTok,
      durSec: p.totDur, errCount: Number(Boolean(p.errMsg || p.errCode)), ttftSum: p.ttft, ttftCount: Number(p.ttft > 0),
      streamSum: validStream ? p.stream : 0, streamOutTok: validStream ? p.outTok : 0, maxCtxSeen: p.ctx, maxCtxLimit: p.maxCtx };
    addTotals(totals, data);
    addTotals(day, data);
    for (const group of [byModel, day.byModel]) addSeries(group, model, data, MODEL_FIELDS);
    for (const group of [byEffort, day.byEffort]) addSeries(group, effort, data, EFFORT_FIELDS);
    if (model !== 'Unknown') {
      if (prevModel && prevModel !== model && ms >= retentionCutoffMs) {
        const curStep = p.maxStepIdx;
        let cause = 'unexplained';
        if (hasStepInRange(planModeStepIdxs, prevStep, curStep)) {
          cause = 'plan_mode';
        } else if (hasStepInRange(userStepIdxs, prevStep, curStep)) {
          cause = 'user_turn';
        }
        transitions.push({
          ms,
          day: dayKey,
          fromModel: prevModel,
          toModel: model,
          fromStep: prevStep,
          toStep: curStep,
          cause,
          direction: compareTransitionDirection(prevModel, model)
        });
      }
      prevModel = model;
      prevStep = p.maxStepIdx;
    }
    if (ms >= retentionCutoffMs) {
      const reqItem = {
        ms,
        idx: p.idx,
        step: p.maxStepIdx,
        model,
        effort,
        inTok: p.inTok,
        cacheRead: p.cacheRead,
        outTok: p.outTok,
        respTok: p.respTok,
        maxCtx: p.maxCtx,
        ttft: Math.round(p.ttft * 100) / 100,
        stream: Math.round(p.stream * 100) / 100
      };
      if (p.cacheWrite) reqItem.cacheWrite = p.cacheWrite;
      if (p.thinkTok) reqItem.thinkTok = p.thinkTok;
      if (p.hasThinking) reqItem.hasThinking = true;
      if (validStream) reqItem.tps = Math.round((p.outTok / p.stream) * 10) / 10;
      if (p.errCode) reqItem.errCode = p.errCode;
      const safeErr = sanitizeErrorMsg(p.errMsg);
      if (safeErr) reqItem.errMsg = safeErr;
      if (fieldMismatch) reqItem.fieldMismatch = fieldMismatch;
      requests.push(reqItem);
    }
  }
  // Attribute each step to its timestamp, falling back to nearby model activity.
  for (const [idx, kind, ms] of steps) {
    dayAt(ms || timestampAt(stepTimes, idx, createdMs))[STEP_NAMES[kind]]++;
  }
  if (!lastActiveMs) return { ...identity, empty: true, lastActiveMs: createdMs };
  return { ...identity, lastActiveMs, ...counts, totals, byModel, byEffort, daily, requests, transitions };
}

function calendarWindow(nowMs, days, offsetDays) {
  const end = new Date(nowMs);
  end.setHours(12, 0, 0, 0);
  end.setDate(end.getDate() - offsetDays - days + 1);
  const dayKeys = [];
  for (let i = 0; i < days; i++) {
    dayKeys.push(formatLocalDayKey(end));
    end.setDate(end.getDate() + 1);
  }
  return { days, offsetDays, startDay: dayKeys[0], endDay: dayKeys.at(-1), dayKeys };
}

function dayKeysBetween(startMs, endMs) {
  const start = new Date(startMs);
  start.setHours(12, 0, 0, 0);
  const end = new Date(endMs);
  end.setHours(12, 0, 0, 0);
  const keys = [];
  while (start.getTime() <= end.getTime() && keys.length < 400) {
    keys.push(formatLocalDayKey(start));
    start.setDate(start.getDate() + 1);
  }
  return keys.length ? keys : [formatLocalDayKey(endMs)];
}

function resolveRangeWindow(nowMs, opts) {
  const rawRange = String(opts.range || '').trim().toLowerCase();
  const validRanges = new Set(['today', 'week', 'month', '24h', '7d', '30d', '90d']);
  if (!validRanges.has(rawRange)) {
    const days = [7, 30, 90].includes(opts.days) ? opts.days : 7;
    const offsetDays = Number.isSafeInteger(opts.offsetDays) && opts.offsetDays >= 0 ? Math.min(opts.offsetDays, 700000) : 0;
    const window = calendarWindow(nowMs, days, offsetDays);
    const previous = calendarWindow(nowMs, days, offsetDays + days);
    return {
      range: days + 'd',
      explicitRange: false,
      isHourly: false,
      startMs: localDayStartMs(window.startDay),
      endMs: offsetDays > 0 ? localDayEndMs(window.endDay) : nowMs,
      prevStartMs: localDayStartMs(previous.startDay),
      prevEndMs: localDayEndMs(previous.endDay),
      window,
      previous
    };
  }
  const now = new Date(nowMs);
  let startMs, endMs = nowMs, prevStartMs, prevEndMs, isHourly = false;
  if (rawRange === 'today') {
    isHourly = true;
    startMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 0, 0, 0, 0);
    prevStartMs = yest.getTime();
    prevEndMs = startMs - 1;
  } else if (rawRange === '24h') {
    isHourly = true;
    startMs = nowMs - 24 * 3600000;
    prevStartMs = startMs - 24 * 3600000;
    prevEndMs = startMs - 1;
  } else if (rawRange === 'week') {
    const dow = (now.getDay() + 6) % 7; // Mon = 0
    startMs = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow, 0, 0, 0, 0).getTime();
    const span = Math.max(1, endMs - startMs);
    prevStartMs = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow - 7, 0, 0, 0, 0).getTime();
    prevEndMs = prevStartMs + span;
  } else if (rawRange === 'month') {
    startMs = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0).getTime();
    const prevMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
    prevStartMs = prevMonthStart.getTime();
    prevEndMs = startMs - 1;
  } else {
    const days = rawRange === '90d' ? 90 : rawRange === '30d' ? 30 : 7;
    const window = calendarWindow(nowMs, days, 0);
    const previous = calendarWindow(nowMs, days, days);
    return {
      range: rawRange,
      explicitRange: true,
      isHourly: false,
      startMs: localDayStartMs(window.startDay),
      endMs: nowMs,
      prevStartMs: localDayStartMs(previous.startDay),
      prevEndMs: localDayEndMs(previous.endDay),
      window,
      previous
    };
  }
  const dayKeys = dayKeysBetween(startMs, endMs);
  const prevKeys = dayKeysBetween(prevStartMs, prevEndMs);
  return {
    range: rawRange,
    explicitRange: true,
    isHourly,
    startMs,
    endMs,
    prevStartMs,
    prevEndMs,
    window: { days: dayKeys.length, offsetDays: 0, startDay: dayKeys[0], endDay: dayKeys.at(-1), dayKeys },
    previous: { days: prevKeys.length, offsetDays: dayKeys.length, startDay: prevKeys[0], endDay: prevKeys.at(-1), dayKeys: prevKeys }
  };
}

function derived(t) {
  return { cacheHitRate: percent(t.cacheRead, t.inTok + t.cacheWrite + t.cacheRead),
    avgTps: t.streamSum > 0 ? t.streamOutTok / t.streamSum : (t.durSec > 0 ? t.outTok / t.durSec : 0),
    avgTtftSec: t.ttftCount ? t.ttftSum / t.ttftCount : 0,
    peakCtxPct: percent(t.maxCtxSeen, t.maxCtxLimit), peakCtxTokens: t.maxCtxSeen, peakCtxLimit: t.maxCtxLimit };
}

function historyBreakdown(day, projectId, breakdown, metric) {
  if (breakdown === 'project') return [[projectId || 'Unknown', day[metric]]];
  if (breakdown === 'tokenType') {
    // Calls and time belong to the whole request. They cannot be split by token type.
    if (metric === 'calls' || metric === 'durSec') return [[metric, day[metric]]];
    return TOKEN_FIELDS.filter(k => metric !== 'effectiveTok' || k !== 'cacheRead').map(k => [k, day[k]]);
  }
  return Object.entries(breakdown === 'effort' ? day.byEffort : day.byModel).map(([key, data]) => [key, data[metric]]);
}

// Type-4 forks own their post-fork activity. Only internal snapshots follow a fork reference.
function topLevelOwner(id, entries) {
  const visited = new Set();
  while (!visited.has(id)) {
    visited.add(id);
    const entry = entries.get(id);
    if (!entry) return null;
    const root = entry.rootCascadeId;
    if (root && root !== id && entries.has(root)) {
      id = root;
    } else if (entry.trajectoryType === 22) {
      const parent = entry.parentRefs?.findLast(ref => ref.refCascadeId !== id && entries.has(ref.refCascadeId));
      if (!parent) return null;
      id = parent.refCascadeId;
    } else {
      return (!entry.trajectoryType || entry.trajectoryType === 4) && (!root || root === id) ? id : null;
    }
  }
  return null;
}

function hasActivity(day) {
  return day.calls > 0 || STEP_FIELDS.some(field => day[field] > 0);
}

function rankDistribution(map, totalTok, totalCalls, maxItems = 4, totalCostUsd = 0) {
  const entries = [...map.entries()].sort((a, b) => b[1].tok - a[1].tok || b[1].calls - a[1].calls || a[0].localeCompare(b[0]));
  if (entries.length > maxItems + 1) {
    const otherIdx = entries.findIndex(([k]) => k === 'Other');
    const existingOther = otherIdx >= 0 ? entries.splice(otherIdx, 1) : [];
    const tail = entries.splice(maxItems).concat(existingOther);
    let tok = 0, calls = 0, costUsd = 0, pricedCalls = 0, unpricedCalls = 0;
    for (const [, v] of tail) {
      tok += v.tok;
      calls += v.calls;
      costUsd += v.costUsd || 0;
      pricedCalls += v.pricedCalls || 0;
      unpricedCalls += v.unpricedCalls || 0;
    }
    entries.push(['Other', { tok, calls, costUsd, pricedCalls, unpricedCalls }]);
  }
  return entries.map(([key, v]) => ({
    key,
    label: key,
    totalTok: v.tok,
    calls: v.calls,
    shareTok: percent(v.tok, totalTok),
    shareCalls: percent(v.calls, totalCalls),
    estCostUsd: (v.pricedCalls || 0) > 0 ? round4(v.costUsd || 0) : (v.calls === 0 ? 0 : null),
    shareCost: percent(v.costUsd || 0, totalCostUsd),
    unpricedCalls: v.unpricedCalls || 0
  }));
}

function requestTotalsPayload(req) {
  const inTok = req.inTok || 0;
  const cacheRead = req.cacheRead || 0;
  const cacheWrite = req.cacheWrite || 0;
  const outTok = req.outTok || 0;
  const thinkTok = req.thinkTok || 0;
  const respTok = req.respTok || 0;
  const ctx = inTok + cacheWrite + cacheRead;
  const durSec = (req.ttft || 0) + (req.stream || 0);
  const validStream = (req.tps || 0) > 0 && (req.stream || 0) >= 0.5 && outTok > 0;
  return {
    inTok,
    cacheRead,
    cacheWrite,
    outTok,
    thinkTok,
    respTok,
    totalTok: ctx + outTok,
    effectiveTok: inTok + cacheWrite + outTok,
    calls: 1,
    durSec,
    errCount: Number(Boolean(req.errMsg || req.errCode)),
    ttftSum: req.ttft || 0,
    ttftCount: Number((req.ttft || 0) > 0),
    streamSum: validStream ? req.stream : 0,
    streamOutTok: validStream ? outTok : 0,
    maxCtxSeen: ctx,
    maxCtxLimit: req.maxCtx || 0
  };
}

function summarizeGroupMetrics(group) {
  if (!group.length) {
    return { count: 0, ttftP50: null, streamP50: null, e2eTpsP50: null, thinkRatioP50: null };
  }
  const ttfts = group.map(x => x.ttft).filter(v => v > 0).sort((a, b) => a - b);
  const streams = group.map(x => x.stream).filter(v => v > 0).sort((a, b) => a - b);
  const e2es = group.map(x => x.e2eTps).filter(v => v !== null && v > 0).sort((a, b) => a - b);
  const thinks = group.map(x => x.thinkRatio).filter(v => v !== null).sort((a, b) => a - b);
  return {
    count: group.length,
    ttftP50: round2(quantile(ttfts, 0.5)),
    streamP50: round2(quantile(streams, 0.5)),
    e2eTpsP50: round1(quantile(e2es, 0.5)),
    thinkRatioP50: round3(quantile(thinks, 0.5))
  };
}

export function computeRoutingAnalysis({
  scopedReqs = [],
  historyReqs = null,
  transitions = [],
  localEnv = null
} = {}) {
  const histSource = Array.isArray(historyReqs) ? historyReqs : scopedReqs;

  // 1. Hard evidence: field mismatches
  const fieldMismatchSamples = [];
  let fieldMismatchCount = 0;
  for (const item of scopedReqs) {
    const req = item.req || item;
    if (req.fieldMismatch) {
      fieldMismatchCount++;
      if (fieldMismatchSamples.length < 10) {
        fieldMismatchSamples.push({
          chatId: item.ownerId || '',
          fallbackTitle: item.fallbackTitle || '',
          ms: req.ms || 0,
          display: req.fieldMismatch.display || '',
          modelId: req.fieldMismatch.modelId || '',
          planner: req.fieldMismatch.planner || '',
          reason: req.fieldMismatch.reason || 'family_mismatch'
        });
      }
    }
  }

  // 2. Within-conversation transitions
  let planModeCount = 0;
  let userTurnCount = 0;
  let unexplainedCount = 0;
  let unexplainedDowngrades = 0;
  for (const tr of transitions) {
    if (tr.cause === 'plan_mode') planModeCount++;
    else if (tr.cause === 'user_turn') userTurnCount++;
    else {
      unexplainedCount++;
      if (tr.direction === 'downgrade') unexplainedDowngrades++;
    }
  }
  const causePriority = { unexplained: 0, plan_mode: 1, user_turn: 2 };
  const transitionSamples = [...transitions]
    .sort((a, b) => (causePriority[a.cause] ?? 3) - (causePriority[b.cause] ?? 3) || b.ms - a.ms)
    .slice(0, 12)
    .map(tr => ({
      chatId: tr.chatId || '',
      fallbackTitle: tr.fallbackTitle || '',
      ms: tr.ms || 0,
      fromModel: tr.fromModel,
      toModel: tr.toModel,
      cause: tr.cause,
      direction: tr.direction
    }));

  // 3. Per-model behavioral profiles
  const byModel = new Map();
  let totalSustSamples = 0;
  for (const item of scopedReqs) {
    const req = item.req || item;
    const model = req.model || 'Unknown';
    if (model === 'Unknown') continue;
    let stat = byModel.get(model);
    if (!stat) {
      stat = {
        model,
        baseModel: item.reqBaseModel || baseModelName(model),
        effort: req.effort || 'standard',
        calls: 0,
        sustSamples: [],
        sustOutSum: 0,
        sustStreamSum: 0,
        ttfts: [],
        outToks: [],
        thinkToks: [],
        thinkRatios: [],
        buckets: { lt50: 0, b50_100: 0, b100_150: 0, b150_200: 0, b200_300: 0, gt300: 0 }
      };
      byModel.set(model, stat);
    }
    stat.calls++;
    const outTok = req.outTok || 0;
    const thinkTok = req.thinkTok || 0;
    const ttft = req.ttft || 0;
    const stream = req.stream || 0;
    const totDur = ttft + stream;
    const hasThinking = Boolean(req.hasThinking || thinkTok > 0);
    if (ttft > 0) stat.ttfts.push(ttft);
    if (outTok > 0) {
      stat.outToks.push(outTok);
      if (hasThinking) {
        stat.thinkToks.push(thinkTok);
        stat.thinkRatios.push(Math.min(1, thinkTok / outTok));
      }
    }
    if (outTok >= 20 && stream >= 0.5 && outTok / stream <= 3000) {
      const tps = outTok / stream;
      const e2eTps = totDur >= 0.5 ? outTok / totDur : null;
      const thinkRatio = hasThinking && outTok > 0 ? Math.min(1, thinkTok / outTok) : null;
      stat.sustSamples.push({ tps, ttft, stream, e2eTps, thinkRatio, outTok });
      stat.sustOutSum += outTok;
      stat.sustStreamSum += stream;
      totalSustSamples++;
      if (tps < 50) stat.buckets.lt50++;
      else if (tps < 100) stat.buckets.b50_100++;
      else if (tps < 150) stat.buckets.b100_150++;
      else if (tps < 200) stat.buckets.b150_200++;
      else if (tps < 300) stat.buckets.b200_300++;
      else stat.buckets.gt300++;
    }
  }

  // Group history by model -> day for baseline drift (up to 14 active days per model)
  const historyByModelDay = new Map();
  for (const item of histSource) {
    const req = item.req || item;
    const model = req.model || 'Unknown';
    if (!byModel.has(model)) continue;
    const outTok = req.outTok || 0;
    const stream = req.stream || 0;
    if (!(outTok >= 20 && stream >= 0.5 && outTok / stream <= 3000)) continue;
    const day = item.reqDay || req.day || formatLocalDayKey(req.ms);
    let dayMap = historyByModelDay.get(model);
    if (!dayMap) {
      dayMap = new Map();
      historyByModelDay.set(model, dayMap);
    }
    let d = dayMap.get(day);
    if (!d) {
      d = { day, tps: [], outSum: 0, streamSum: 0, ttfts: [], thinkRatios: [], samples: 0 };
      dayMap.set(day, d);
    }
    d.samples++;
    d.tps.push(outTok / stream);
    d.outSum += outTok;
    d.streamSum += stream;
    if ((req.ttft || 0) > 0) d.ttfts.push(req.ttft);
    const thinkTok = req.thinkTok || 0;
    if ((req.hasThinking || thinkTok > 0) && outTok > 0) {
      d.thinkRatios.push(Math.min(1, thinkTok / outTok));
    }
  }

  const models = [...byModel.values()]
    .sort((a, b) => b.calls - a.calls || a.model.localeCompare(b.model))
    .slice(0, 8)
    .map(stat => {
      const sortedTps = stat.sustSamples.map(x => x.tps).sort((a, b) => a - b);
      const sortedTtft = [...stat.ttfts].sort((a, b) => a - b);
      const sortedOut = [...stat.outToks].sort((a, b) => a - b);
      const sortedThink = [...stat.thinkToks].sort((a, b) => a - b);
      const sortedThinkRatio = [...stat.thinkRatios].sort((a, b) => a - b);
      const p25 = round1(quantile(sortedTps, 0.25));
      const p50 = round1(quantile(sortedTps, 0.5));
      const p75 = round1(quantile(sortedTps, 0.75));
      const p90 = round1(quantile(sortedTps, 0.9));

      const threshold = p50 && p50 >= 220 ? Math.max(250, Math.round((p75 || p50) * 1.5)) : 250;
      const fastList = stat.sustSamples.filter(x => x.tps > threshold);
      const normalList = stat.sustSamples.filter(x => x.tps <= threshold);
      const fastMetrics = summarizeGroupMetrics(fastList);
      const normalMetrics = summarizeGroupMetrics(normalList);
      const fastSharePct = round1(percent(fastList.length, stat.sustSamples.length));

      let fastStatus = 'normal';
      if (stat.sustSamples.length < 10) {
        fastStatus = 'insufficient';
      } else if (fastList.length < 3 || normalList.length < 5) {
        fastStatus = 'normal';
      } else if (
        fastMetrics.streamP50 !== null &&
        fastMetrics.streamP50 <= 1.8 &&
        (normalMetrics.ttftP50 === null ||
          normalMetrics.ttftP50 <= 0 ||
          (fastMetrics.ttftP50 !== null && fastMetrics.ttftP50 >= normalMetrics.ttftP50 * 0.65) ||
          (fastMetrics.e2eTpsP50 !== null && normalMetrics.e2eTpsP50 !== null && fastMetrics.e2eTpsP50 <= normalMetrics.e2eTpsP50 * 1.15))
      ) {
        fastStatus = 'batch_burst';
      } else if (
        fastList.length >= 5 &&
        fastSharePct >= 8 &&
        fastMetrics.streamP50 !== null &&
        fastMetrics.streamP50 > 1.8 &&
        normalMetrics.ttftP50 !== null &&
        normalMetrics.ttftP50 > 0 &&
        fastMetrics.ttftP50 !== null &&
        fastMetrics.ttftP50 < normalMetrics.ttftP50 * 0.55 &&
        (normalMetrics.thinkRatioP50 === null ||
          fastMetrics.thinkRatioP50 === null ||
          fastMetrics.thinkRatioP50 < normalMetrics.thinkRatioP50 * 0.55)
      ) {
        fastStatus = 'suspect_lightweight';
      } else if (fastSharePct >= 15) {
        fastStatus = 'mixed';
      }

      const dayMap = historyByModelDay.get(stat.model);
      const dailyRaw = dayMap
        ? [...dayMap.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-14)
        : [];
      const dailySeries = dailyRaw.map(d => {
        const dtps = [...d.tps].sort((a, b) => a - b);
        const dttft = [...d.ttfts].sort((a, b) => a - b);
        const dtr = [...d.thinkRatios].sort((a, b) => a - b);
        return {
          day: d.day,
          samples: d.samples,
          p50Tps: round1(quantile(dtps, 0.5)),
          weightedTps: d.streamSum > 0 ? round1(d.outSum / d.streamSum) : null,
          ttftP50: round2(quantile(dttft, 0.5)),
          thinkRatioP50: dtr.length ? round3(quantile(dtr, 0.5)) : null
        };
      });

      // Baseline drift: compare latest 1-2 active days vs earlier >=3 active days
      let drift = {
        status: 'insufficient',
        baselineTps: null,
        recentTps: null,
        baselineTtft: null,
        recentTtft: null,
        baselineThinkRatio: null,
        recentThinkRatio: null,
        recentDays: 0
      };
      if (dailyRaw.length >= 4) {
        const recentCount = dailyRaw[dailyRaw.length - 1].samples >= 8 ? 1 : 2;
        const recentSlice = dailyRaw.slice(-recentCount);
        const baseSlice = dailyRaw.slice(0, dailyRaw.length - recentCount);
        const recentSamples = recentSlice.reduce((s, d) => s + d.samples, 0);
        const baseSamples = baseSlice.reduce((s, d) => s + d.samples, 0);
        if (baseSlice.length >= 3 && baseSamples >= 10 && recentSamples >= 8) {
          const baseTps = quantile(baseSlice.flatMap(d => d.tps).sort((a, b) => a - b), 0.5);
          const recTps = quantile(recentSlice.flatMap(d => d.tps).sort((a, b) => a - b), 0.5);
          const baseTtft = quantile(baseSlice.flatMap(d => d.ttfts).sort((a, b) => a - b), 0.5);
          const recTtft = quantile(recentSlice.flatMap(d => d.ttfts).sort((a, b) => a - b), 0.5);
          const baseTr = quantile(baseSlice.flatMap(d => d.thinkRatios).sort((a, b) => a - b), 0.5);
          const recTr = quantile(recentSlice.flatMap(d => d.thinkRatios).sort((a, b) => a - b), 0.5);
          let driftStatus = 'stable';
          const tpsSurge = baseTps > 0 && recTps >= baseTps * 1.45;
          const ttftDrop = baseTtft > 0 && recTtft !== null && recTtft <= baseTtft * 0.6;
          const thinkCollapse = baseTr !== null && baseTr >= 0.15 && recTr !== null && recTr <= baseTr * 0.55;
          const thinkDrop = baseTr !== null && baseTr >= 0.15 && recTr !== null && recTr <= baseTr * 0.65;
          if (tpsSurge && ttftDrop && (baseTr === null || recTr === null || thinkCollapse)) {
            driftStatus = 'suspect_drift';
          } else if (thinkDrop || tpsSurge) {
            driftStatus = 'watch';
          }
          drift = {
            status: driftStatus,
            baselineTps: round1(baseTps),
            recentTps: round1(recTps),
            baselineTtft: round2(baseTtft),
            recentTtft: round2(recTtft),
            baselineThinkRatio: round3(baseTr),
            recentThinkRatio: round3(recTr),
            recentDays: recentCount
          };
        }
      }

      return {
        model: stat.model,
        baseModel: stat.baseModel,
        effort: stat.effort,
        calls: stat.calls,
        sustSamples: stat.sustSamples.length,
        weightedTps: stat.sustStreamSum > 0 ? round1(stat.sustOutSum / stat.sustStreamSum) : null,
        tps: { p25, p50, p75, p90 },
        buckets: stat.buckets,
        ttftP50: round2(quantile(sortedTtft, 0.5)),
        ttftP90: round2(quantile(sortedTtft, 0.9)),
        outTokP50: sortedOut.length ? Math.round(quantile(sortedOut, 0.5)) : null,
        thinkTokP50: sortedThink.length ? Math.round(quantile(sortedThink, 0.5)) : null,
        thinkRatioP50: sortedThinkRatio.length ? round3(quantile(sortedThinkRatio, 0.5)) : null,
        fastAudit: {
          status: fastStatus,
          threshold,
          fast: { ...fastMetrics, sharePct: fastSharePct },
          normal: normalMetrics
        },
        dailySeries,
        drift
      };
    });

  const hasSuspectFast = models.some(m => m.fastAudit.status === 'suspect_lightweight');
  const hasMixedFast = models.some(m => m.fastAudit.status === 'mixed');
  const hasBatchBurst = models.some(m => m.fastAudit.status === 'batch_burst');
  const hasSuspectDrift = models.some(m => m.drift.status === 'suspect_drift');
  const hasWatchDrift = models.some(m => m.drift.status === 'watch');
  const fastSeverity = { suspect_lightweight: 4, mixed: 3, batch_burst: 2, normal: 1, insufficient: 0 };
  const driftSeverity = { suspect_drift: 3, watch: 2, stable: 1, insufficient: 0 };
  const fastAuditModel = models.reduce((best, cur) => {
    if (!best) return cur;
    const bs = fastSeverity[best.fastAudit?.status] ?? 0;
    const cs = fastSeverity[cur.fastAudit?.status] ?? 0;
    return cs > bs ? cur : best;
  }, null);
  const driftModel = models.reduce((best, cur) => {
    if (!best) return cur;
    const bs = driftSeverity[best.drift?.status] ?? 0;
    const cs = driftSeverity[cur.drift?.status] ?? 0;
    return cs > bs ? cur : best;
  }, null);

  let verdict = 'clean';
  if (fieldMismatchCount > 0 || unexplainedDowngrades >= 2) {
    verdict = 'detected';
  } else if (hasSuspectFast || hasSuspectDrift || unexplainedDowngrades > 0) {
    verdict = 'suspect';
  } else if (unexplainedCount > 0 || hasMixedFast || hasWatchDrift) {
    verdict = 'watch';
  } else if (totalSustSamples < 10) {
    verdict = 'insufficient';
  }

  const fastClusterVerdict = hasSuspectFast
    ? 'suspect_lightweight'
    : hasMixedFast
    ? 'mixed'
    : hasBatchBurst
    ? 'batch_burst'
    : totalSustSamples < 10
    ? 'insufficient'
    : 'normal';

  const driftOverall = hasSuspectDrift
    ? 'suspect_drift'
    : hasWatchDrift
    ? 'watch'
    : models.some(m => m.drift.status === 'stable')
    ? 'stable'
    : 'insufficient';

  const normalizedLocalEnv =
    localEnv && typeof localEnv === 'object'
      ? {
          promptSuggestionsEnabled: Boolean(localEnv.promptSuggestionsEnabled),
          promptSuggestionModel: String(localEnv.promptSuggestionModel || '').trim()
        }
      : null;

  const signals = [
    {
      id: 'field_consistency',
      status: fieldMismatchCount > 0 ? 'alert' : scopedReqs.length > 0 ? 'pass' : 'info',
      metrics: { mismatchCount: fieldMismatchCount, totalCalls: scopedReqs.length }
    },
    {
      id: 'mid_turn_switches',
      status: unexplainedDowngrades > 0 ? 'alert' : unexplainedCount > 0 ? 'warn' : 'pass',
      metrics: {
        unexplainedCount,
        unexplainedDowngrades,
        planModeCount,
        userTurnCount
      }
    },
    {
      id: 'fast_cluster_audit',
      status:
        fastClusterVerdict === 'suspect_lightweight'
          ? 'alert'
          : fastClusterVerdict === 'mixed'
          ? 'warn'
          : fastClusterVerdict === 'insufficient'
          ? 'info'
          : 'pass',
      metrics: {
        verdict: fastClusterVerdict,
        model: fastAuditModel?.model || '',
        threshold: fastAuditModel?.fastAudit?.threshold || 250,
        fastCount: fastAuditModel?.fastAudit?.fast?.count || 0,
        fastStreamP50: fastAuditModel?.fastAudit?.fast?.streamP50 ?? null,
        fastTtftP50: fastAuditModel?.fastAudit?.fast?.ttftP50 ?? null,
        normalTtftP50: fastAuditModel?.fastAudit?.normal?.ttftP50 ?? null
      }
    },
    {
      id: 'daily_drift',
      status:
        driftOverall === 'suspect_drift'
          ? 'alert'
          : driftOverall === 'watch'
          ? 'warn'
          : driftOverall === 'insufficient'
          ? 'info'
          : 'pass',
      metrics: {
        status: driftOverall,
        model: driftModel?.model || '',
        baselineTps: driftModel?.drift?.baselineTps ?? null,
        recentTps: driftModel?.drift?.recentTps ?? null,
        baselineThinkRatio: driftModel?.drift?.baselineThinkRatio ?? null,
        recentThinkRatio: driftModel?.drift?.recentThinkRatio ?? null
      }
    },
    {
      id: 'local_bg_trace',
      status: normalizedLocalEnv?.promptSuggestionsEnabled ? 'info' : 'pass',
      metrics: normalizedLocalEnv || { promptSuggestionsEnabled: false, promptSuggestionModel: '', isRemote: true }
    }
  ];

  return {
    verdict,
    summary: {
      totalCalls: scopedReqs.length,
      sustSamples: totalSustSamples,
      fieldMismatchCount,
      unexplainedSwitches: unexplainedCount,
      unexplainedDowngrades,
      planModeSwitches: planModeCount,
      userTurnSwitches: userTurnCount,
      fastClusterVerdict
    },
    fieldMismatches: {
      count: fieldMismatchCount,
      samples: fieldMismatchSamples
    },
    transitions: {
      total: transitions.length,
      planModeCount,
      userTurnCount,
      unexplainedCount,
      unexplainedDowngrades,
      samples: transitionSamples
    },
    models,
    localEnv: normalizedLocalEnv,
    signals
  };
}

function summarize(entries, opts, sqliteAvailable, scanStats) {
  const nowMs = Number.isFinite(opts.nowMs) && !Number.isNaN(new Date(opts.nowMs).getTime()) ? opts.nowMs : Date.now();
  const rw = resolveRangeWindow(nowMs, opts);
  const { window, previous, range, isHourly, startMs, endMs, prevStartMs, prevEndMs } = rw;
  const metric = ['effectiveTok', 'calls', 'durSec'].includes(opts.metric) ? opts.metric : 'totalTok';
  const filters = {
    model: String(opts.filters?.model || '').trim(),
    project: String(opts.filters?.project || '').trim(),
    effort: String(opts.filters?.effort || '').trim(),
    source: String(opts.filters?.source || '').trim()
  };
  const hasFilters = Boolean(filters.model || filters.project || filters.effort || filters.source);
  const useRequestAggregation = rw.explicitRange || hasFilters;
  const selectedDay = opts.selectedDay && /^\d{4}-\d{2}-\d{2}$/.test(opts.selectedDay) ? opts.selectedDay : null;
  const selectedInWindow = selectedDay && window.dayKeys.includes(selectedDay) ? selectedDay : null;

  const totals = blankDay();
  const prev = blankTotals();
  const buckets = new Map(window.dayKeys.map(date => [date, { date, total: 0, breakdown: dict(),
    detail: { ...zeros(DETAIL_FIELDS), chats: 0, estCostUsd: 0 } }]));
  const seriesTotals = dict();
  const byId = new Map(entries);
  const chats = new Map();
  const activeOwners = new Set();
  const dailyOwners = new Map(window.dayKeys.map(date => [date, new Set()]));
  let activeSubagents = 0;
  let chatDenominator = 0;

  // V7 observability accumulators
  const hourlyHeatmap = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ tok: 0, calls: 0 })));
  const calWindow = calendarWindow(nowMs, 182, 0);
  const calMap = new Map(calWindow.dayKeys.map(date => [date, { date, tok: 0, calls: 0 }]));
  const filterModels = new Map();
  const filterProjects = new Map();
  const filterEfforts = new Map();
  const distModel = new Map();
  const distProject = new Map();
  const distEffort = new Map();
  const distSource = new Map([
    ['main', { tok: 0, calls: 0, costUsd: 0, pricedCalls: 0, unpricedCalls: 0 }],
    ['subagent', { tok: 0, calls: 0, costUsd: 0, pricedCalls: 0, unpricedCalls: 0 }]
  ]);
  let curCostSum = 0;
  let curPricedCalls = 0;
  let curUnpricedCalls = 0;
  let curClaudeNoCacheWrite = 0;
  const curUnpricedModels = new Set();
  let prevCostSum = 0;
  let prevPricedCalls = 0;
  let prevUnpricedCalls = 0;
  const scopedLogs = [];
  const routingScopedReqs = [];
  const routingHistoryReqs = [];
  const scopedTransitions = [];
  const filteredActiveOwners = new Set();
  const filteredSubagents = new Set();

  // Hourly trend buckets (24 slots for 'today' or rolling '24h')
  const hourBuckets = [];
  const hourBucketIndex = new Map();
  if (isHourly) {
    const baseHour = new Date(startMs);
    baseHour.setMinutes(0, 0, 0);
    for (let i = 0; i < 24; i++) {
      const slotMs = baseHour.getTime() + i * 3600000;
      const d = new Date(slotMs);
      const label = String(d.getHours()).padStart(2, '0') + ':00';
      const slotKey = formatLocalDayKey(slotMs) + 'T' + String(d.getHours()).padStart(2, '0');
      hourBucketIndex.set(slotKey, i);
      hourBuckets.push({
        key: slotKey,
        hour: d.getHours(),
        label,
        inTok: 0,
        cacheRead: 0,
        cacheWrite: 0,
        outTok: 0,
        totalTok: 0,
        calls: 0,
        durSec: 0,
        streamSum: 0,
        streamOutTok: 0,
        cacheHitRate: 0,
        avgTps: 0,
        estCostUsd: 0
      });
    }
  }

  function addMapStat(map, key, tok, calls, costUsd = null) {
    let cur = map.get(key);
    if (!cur) { cur = { tok: 0, calls: 0, costUsd: 0, pricedCalls: 0, unpricedCalls: 0 }; map.set(key, cur); }
    cur.tok += tok;
    cur.calls += calls;
    if (costUsd !== null && Number.isFinite(costUsd)) {
      cur.costUsd += costUsd;
      cur.pricedCalls += calls;
    } else if (costUsd === null) {
      cur.unpricedCalls += calls;
    }
  }

  const baseModelCache = new Map();
  const resolveBaseModel = (m) => {
    let b = baseModelCache.get(m);
    if (b === undefined) { b = baseModelName(m); baseModelCache.set(m, b); }
    return b;
  };

  function matchesFilters(req, reqBaseModel, projectId, isSubagent) {
    if (filters.model && reqBaseModel !== filters.model && req.model !== filters.model) return false;
    if (filters.project && projectId !== filters.project) return false;
    if (filters.effort && req.effort !== filters.effort) return false;
    if (filters.source === 'main' && isSubagent) return false;
    if (filters.source === 'subagent' && !isSubagent) return false;
    return true;
  }

  for (const [id, entry] of entries) {
    if (entry.empty) continue;
    const ownerId = topLevelOwner(id, byId);
    const owner = byId.get(ownerId);
    const isSubagent = entry.trajectoryType !== 22 && Boolean(ownerId && ownerId !== id);
    const projectId = entry.projectId || owner?.projectId || 'Unassigned';
    const fallbackTitle = owner?.fallbackTitle || entry.fallbackTitle || '';

    // Legacy daily rollup path (exact preservation when not using range/filters)
    if (!useRequestAggregation) {
      const scoped = blankDay();
      let lastActiveMs = 0;
      let active = false;
      for (const [date, day] of Object.entries(entry.daily)) {
        const bucket = buckets.get(date);
        if (bucket) {
          addTotals(totals, day);
          addFields(totals, day, STEP_FIELDS);
          if (hasActivity(day) && (entry.trajectoryType !== 22 || entry.totals.calls)) {
            active = true;
            if (ownerId) dailyOwners.get(date).add(ownerId);
          }
          bucket.total += day[metric];
          addFields(bucket.detail, day, DETAIL_FIELDS);
          for (const [key, value] of historyBreakdown(day, entry.projectId || owner?.projectId, opts.breakdown, metric)) {
            if (!value) continue;
            bucket.breakdown[key] = (bucket.breakdown[key] || 0) + value;
            seriesTotals[key] = (seriesTotals[key] || 0) + value;
          }
        } else if (date >= previous.startDay && date <= previous.endDay) addTotals(prev, day);
        if (selectedInWindow ? selectedInWindow === date : (opts.chatScope === 'all' || bucket)) {
          addDay(scoped, day);
          lastActiveMs = Math.max(lastActiveMs, day.lastActiveMs || entry.lastActiveMs);
        }
      }
      if (active && ownerId) {
        activeOwners.add(ownerId);
        if (isSubagent) activeSubagents++;
      }
      chatDenominator += scoped[metric];
      if (owner && hasActivity(scoped) && (entry.trajectoryType !== 22 || entry.totals.calls)) {
        let chat = chats.get(ownerId);
        if (!chat) {
          chat = { id: ownerId, projectId: owner.projectId, fallbackTitle: owner.fallbackTitle || '',
            createdMs: owner.createdMs, lastActiveMs: 0, subagentCount: 0, subagentTok: 0, ...blankDay() };
          chats.set(ownerId, chat);
        }
        addDay(chat, scoped);
        chat.lastActiveMs = Math.max(chat.lastActiveMs, lastActiveMs);
        if (isSubagent) {
          chat.subagentCount++;
          chat.subagentTok += scoped.totalTok;
        }
      }
    } else {
      // Preserve step counts for unfiltered explicit ranges
      if (!hasFilters) {
        for (const [date, day] of Object.entries(entry.daily)) {
          if (buckets.has(date)) addFields(totals, day, STEP_FIELDS);
        }
      }
    }

    // Per-request stream for heatmaps, distributions, logs & filtered v7 views
    const reqs = Array.isArray(entry.requests) ? entry.requests : [];
    for (let i = 0; i < reqs.length; i++) {
      const req = reqs[i];
      const reqDay = req.day || formatLocalDayKey(req.ms);
      const reqBaseModel = req.baseModel || resolveBaseModel(req.model);
      const reqTok = (req.inTok || 0) + (req.cacheWrite || 0) + (req.cacheRead || 0) + (req.outTok || 0);
      const inCurrentRange = req.ms >= startMs && req.ms <= endMs;
      const inPrevRange = req.ms >= prevStartMs && req.ms <= prevEndMs;

      if (inCurrentRange) {
        addMapStat(filterModels, reqBaseModel, reqTok, 1);
        addMapStat(filterProjects, projectId, reqTok, 1);
        addMapStat(filterEfforts, req.effort, reqTok, 1);
      }

      if (!matchesFilters(req, reqBaseModel, projectId, isSubagent)) continue;

      if (req.ms <= endMs) {
        routingHistoryReqs.push({ req, reqDay, reqBaseModel, ownerId: ownerId || id, projectId, fallbackTitle, isSubagent });
      }

      const calCell = calMap.get(reqDay);
      if (calCell) {
        calCell.tok += reqTok;
        calCell.calls += 1;
      }

      const reqCost = (inCurrentRange || inPrevRange) ? estimateRequestCostUsd(req) : null;

      if (inPrevRange) {
        if (reqCost !== null) {
          prevCostSum += reqCost;
          prevPricedCalls++;
        } else {
          prevUnpricedCalls++;
        }
        if (useRequestAggregation) {
          addTotals(prev, requestTotalsPayload(req));
        }
      }

      if (!inCurrentRange) {
        // If calendar selectedDay lies outside current range, still include its requests in logs
        if (selectedDay && reqDay === selectedDay) {
          scopedLogs.push({ req, reqDay, reqBaseModel, ownerId: ownerId || id, projectId, fallbackTitle, isSubagent });
        }
        continue;
      }

      if (reqCost !== null) {
        curCostSum += reqCost;
        curPricedCalls++;
        if (resolveQuotaPoolKey(req.model) === 'claude' && !(req.cacheWrite > 0) && (req.inTok || 0) > 0) {
          curClaudeNoCacheWrite++;
        }
        const dayBucket = buckets.get(reqDay);
        if (dayBucket) dayBucket.detail.estCostUsd += reqCost;
      } else {
        curUnpricedCalls++;
        curUnpricedModels.add(reqBaseModel);
      }

      routingScopedReqs.push({ req, reqDay, reqBaseModel, ownerId: ownerId || id, projectId, fallbackTitle, isSubagent });

      const dObj = new Date(req.ms);
      const hCell = hourlyHeatmap[dObj.getDay()][dObj.getHours()];
      hCell.tok += reqTok;
      hCell.calls += 1;

      addMapStat(distModel, reqBaseModel, reqTok, 1, reqCost);
      addMapStat(distProject, projectId, reqTok, 1, reqCost);
      addMapStat(distEffort, req.effort, reqTok, 1, reqCost);
      addMapStat(distSource, isSubagent ? 'subagent' : 'main', reqTok, 1, reqCost);

      const reqPayload = (isHourly || useRequestAggregation) ? requestTotalsPayload(req) : null;
      if (isHourly) {
        const slotKey = reqDay + 'T' + String(dObj.getHours()).padStart(2, '0');
        const hIdx = hourBucketIndex.get(slotKey);
        if (hIdx !== undefined) {
          const hb = hourBuckets[hIdx];
          hb.inTok += req.inTok || 0;
          hb.cacheRead += req.cacheRead || 0;
          hb.cacheWrite += req.cacheWrite || 0;
          hb.outTok += req.outTok || 0;
          hb.totalTok += reqTok;
          hb.calls += 1;
          hb.durSec += reqPayload.durSec;
          hb.streamSum += reqPayload.streamSum;
          hb.streamOutTok += reqPayload.streamOutTok;
          if (reqCost !== null) hb.estCostUsd += reqCost;
        }
      }

      if (useRequestAggregation) {
        const payload = reqPayload;
        addTotals(totals, payload);
        if (ownerId) {
          filteredActiveOwners.add(ownerId);
          if (isSubagent) filteredSubagents.add(id);
        }
        const bucket = buckets.get(reqDay);
        if (bucket) {
          bucket.total += payload[metric];
          addFields(bucket.detail, payload, DETAIL_FIELDS);
          if (ownerId) dailyOwners.get(reqDay).add(ownerId);
          const bKey = opts.breakdown === 'project' ? projectId
            : opts.breakdown === 'effort' ? req.effort
            : req.model;
          bucket.breakdown[bKey] = (bucket.breakdown[bKey] || 0) + payload[metric];
          seriesTotals[bKey] = (seriesTotals[bKey] || 0) + payload[metric];
        }
      }

      if (!selectedDay || reqDay === selectedDay) {
        scopedLogs.push({ req, reqDay, reqBaseModel, ownerId: ownerId || id, projectId, fallbackTitle, isSubagent });
      }
    }

    const trans = Array.isArray(entry.transitions) ? entry.transitions : [];
    for (let i = 0; i < trans.length; i++) {
      const tr = trans[i];
      if (tr.ms < startMs || tr.ms > endMs) continue;
      if (filters.project && projectId !== filters.project) continue;
      if (filters.source === 'main' && isSubagent) continue;
      if (filters.source === 'subagent' && !isSubagent) continue;
      if (filters.model) {
        const fFrom = resolveBaseModel(tr.fromModel);
        const fTo = resolveBaseModel(tr.toModel);
        if (fFrom !== filters.model && tr.fromModel !== filters.model && fTo !== filters.model && tr.toModel !== filters.model) {
          continue;
        }
      }
      scopedTransitions.push({
        ...tr,
        chatId: ownerId || id,
        projectId,
        fallbackTitle
      });
    }
  }

  for (const [date, owners] of dailyOwners) buckets.get(date).detail.chats = owners.size;
  for (const day of buckets.values()) {
    const d = day.detail;
    d.avgTps = d.streamSum > 0 ? d.streamOutTok / d.streamSum : (d.durSec > 0 ? d.outTok / d.durSec : 0);
    d.estCostUsd = round4(d.estCostUsd) ?? 0;
  }
  for (const hb of hourBuckets) {
    const inp = hb.inTok + hb.cacheWrite + hb.cacheRead;
    hb.cacheHitRate = percent(hb.cacheRead, inp);
    hb.avgTps = hb.streamSum > 0 ? hb.streamOutTok / hb.streamSum : (hb.durSec > 0 ? hb.outTok / hb.durSec : 0);
    hb.estCostUsd = round4(hb.estCostUsd) ?? 0;
  }

  const grandTotal = totals[metric];
  const ranked = Object.entries(seriesTotals).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (ranked.length > 8) {
    // A project or model can literally be called Other. Merge it into the tail bucket too.
    const i = ranked.findIndex(([key]) => key === 'Other');
    const existingOther = i >= 0 ? ranked.splice(i, 1) : [];
    const tail = ranked.splice(7).concat(existingOther);
    ranked.push(['Other', tail.reduce((sum, [, value]) => sum + value, 0)]);
    for (const day of buckets.values()) {
      let other = 0;
      for (const [key] of tail) {
        other += day.breakdown[key] || 0;
        delete day.breakdown[key];
      }
      if (other) day.breakdown.Other = other;
    }
  }
  const series = ranked.map(([key, total]) => ({ key, label: key, total, share: percent(total, grandTotal) }));
  const topChats = [...chats.values()].sort((a, b) => b[metric] - a[metric] || b.lastActiveMs - a.lastActiveMs || a.id.localeCompare(b.id))
    .slice(0, 50).map(chat => ({ ...chat, ...derived(chat), sharePct: percent(chat[metric], chatDenominator) }));

  const prevDerived = derived(prev);
  const kpis = {
    ...Object.fromEntries([...MODEL_FIELDS, ...STEP_FIELDS].map(k => [k, totals[k]])),
    ...derived(totals),
    activeChats: useRequestAggregation ? filteredActiveOwners.size : activeOwners.size,
    activeSubagents: useRequestAggregation ? filteredSubagents.size : activeSubagents,
    prevPeriodTotalTok: prev.totalTok,
    prevPeriodEffectiveTok: prev.effectiveTok,
    prevPeriodInTok: prev.inTok,
    prevPeriodOutTok: prev.outTok,
    prevPeriodCacheRead: prev.cacheRead,
    prevPeriodCacheHitRate: prevDerived.cacheHitRate,
    prevPeriodCalls: prev.calls,
    prevPeriodDurSec: prev.durSec,
    estCostUsd: curPricedCalls > 0 ? round4(curCostSum) : (totals.calls === 0 ? 0 : null),
    prevPeriodEstCostUsd: prevPricedCalls > 0 ? round4(prevCostSum) : (prev.calls === 0 ? 0 : null),
    pricedCalls: curPricedCalls,
    unpricedCalls: curUnpricedCalls,
    unpricedModels: [...curUnpricedModels].sort().slice(0, 6),
    hasClaudeNoCacheWrite: curClaudeNoCacheWrite > 0
  };

  // Calendar streak statistics
  const calDays = [...calMap.values()];
  let activeDays = 0, maxStreak = 0, runStreak = 0;
  for (const d of calDays) {
    if (d.calls > 0) {
      activeDays++;
      runStreak++;
      if (runStreak > maxStreak) maxStreak = runStreak;
    } else {
      runStreak = 0;
    }
  }
  let currentStreak = 0;
  for (let i = calDays.length - 1; i >= 0; i--) {
    if (calDays[i].calls > 0) currentStreak++;
    else if (i === calDays.length - 1) continue; // Today may still be quiet before first prompt
    else break;
  }

  // Distributions (4 Donut cards)
  const distTotalTok = totals.totalTok;
  const distTotalCalls = totals.calls;
  const thinkingTok = Math.min(totals.thinkTok, totals.outTok);
  const responseTok = Math.max(0, totals.outTok - thinkingTok);
  const tokPartsTotal = totals.cacheRead + totals.cacheWrite + totals.inTok + responseTok + thinkingTok;
  const distributions = {
    model: rankDistribution(distModel, distTotalTok, distTotalCalls, 4, curCostSum),
    project: rankDistribution(distProject, distTotalTok, distTotalCalls, 4, curCostSum),
    effort: rankDistribution(distEffort, distTotalTok, distTotalCalls, 5, curCostSum),
    tokenType: [
      ['cacheRead', totals.cacheRead],
      ['cacheWrite', totals.cacheWrite],
      ['inTok', totals.inTok],
      ['respTok', responseTok],
      ['thinkTok', thinkingTok]
    ].filter(([, v]) => v > 0).map(([key, totalTok]) => ({
      key,
      label: key,
      totalTok,
      calls: 0,
      shareTok: percent(totalTok, tokPartsTotal),
      shareCalls: 0
    })),
    source: rankDistribution(distSource, distTotalTok, distTotalCalls, 2, curCostSum).filter(item => item.calls > 0)
  };

  // Paginated per-request logs
  const logChatId = String(opts.logChatId || '').trim().toLowerCase();
  const logFilter = ['error', 'slow'].includes(opts.logFilter) ? opts.logFilter : 'all';
  const logSearch = String(opts.logSearch || '').trim().toLocaleLowerCase();
  const logChatIds = Array.isArray(opts.logChatIds) ? new Set(opts.logChatIds.map(s => String(s).toLowerCase())) : null;
  let errorCount = 0;
  let slowCount = 0;
  const baseLogs = logChatId ? scopedLogs.filter(item => item.ownerId === logChatId) : scopedLogs;
  for (const item of baseLogs) {
    if (item.req.errCode || item.req.errMsg || item.req.fieldMismatch) errorCount++;
    if ((item.req.ttft + item.req.stream) >= SLOW_REQ_SEC) slowCount++;
  }
  const filteredLogs = baseLogs.filter(({ req, ownerId, projectId, fallbackTitle }) => {
    if (logFilter === 'error' && !req.errCode && !req.errMsg && !req.fieldMismatch) return false;
    if (logFilter === 'slow' && (req.ttft + req.stream) < SLOW_REQ_SEC) return false;
    if (logSearch) {
      const hitTitle = logChatIds && logChatIds.has(ownerId);
      const hay = (req.model + ' ' + projectId + ' ' + fallbackTitle + ' ' + (req.errMsg || '') + ' ' + (req.errCode || '') + ' ' + ownerId).toLocaleLowerCase();
      if (!hitTitle && !hay.includes(logSearch)) return false;
    }
    return true;
  });
  filteredLogs.sort((a, b) => b.req.ms - a.req.ms || b.req.step - a.req.step || b.req.idx - a.req.idx);
  const pageSize = Math.min(100, Math.max(5, Number(opts.logPageSize) || 20));
  const totalMatched = filteredLogs.length;
  const totalPages = Math.max(1, Math.ceil(totalMatched / pageSize));
  const page = Math.min(totalPages, Math.max(1, Number(opts.logPage) || 1));
  const offset = (page - 1) * pageSize;
  const logItems = filteredLogs.slice(offset, offset + pageSize).map(({ req, reqDay, reqBaseModel, ownerId, projectId, fallbackTitle, isSubagent }) => {
    const inTok = req.inTok || 0;
    const cacheRead = req.cacheRead || 0;
    const cacheWrite = req.cacheWrite || 0;
    const outTok = req.outTok || 0;
    const thinkTok = req.thinkTok || 0;
    const respTok = req.respTok || 0;
    const ctx = inTok + cacheWrite + cacheRead;
    const estCost = estimateRequestCostUsd(req);
    return {
      id: ownerId + ':' + req.idx,
      chatId: ownerId,
      projectId,
      fallbackTitle,
      isSubagent,
      ms: req.ms,
      day: reqDay,
      step: req.step,
      model: reqBaseModel,
      fullModel: req.model,
      effort: req.effort,
      inTok,
      cacheRead,
      cacheWrite,
      outTok,
      thinkTok,
      respTok,
      ctx,
      maxCtx: req.maxCtx,
      ctxPct: percent(ctx, req.maxCtx),
      cacheHitRate: percent(cacheRead, ctx),
      ttft: req.ttft || 0,
      stream: req.stream || 0,
      durSec: Math.round(((req.ttft || 0) + (req.stream || 0)) * 100) / 100,
      tps: req.tps || 0,
      estCostUsd: estCost !== null ? round4(estCost) : null,
      errCode: req.errCode || 0,
      errMsg: req.errMsg || '',
      fieldMismatch: req.fieldMismatch || null
    };
  });

  const routingAnalysis = computeRoutingAnalysis({
    scopedReqs: routingScopedReqs,
    historyReqs: routingHistoryReqs,
    transitions: scopedTransitions,
    localEnv: opts.localEnv || null
  });

  const sortKeys = map => [...map.entries()].sort((a, b) => b[1].tok - a[1].tok || a[0].localeCompare(b[0])).map(([k]) => k);

  return {
    ok: true,
    sqliteAvailable,
    generatedAtMs: nowMs,
    scanStats,
    range,
    isHourly,
    window,
    kpis,
    filterOptions: {
      models: sortKeys(filterModels),
      projects: sortKeys(filterProjects),
      efforts: sortKeys(filterEfforts)
    },
    history: {
      days: [...buckets.values()],
      hours: hourBuckets,
      series,
      grandTotal
    },
    heatmap: {
      hourly: hourlyHeatmap,
      calendar: {
        days: calDays,
        activeDays,
        maxStreak,
        currentStreak
      }
    },
    distributions,
    routingAnalysis,
    logs: {
      items: logItems,
      totalMatched,
      totalAll: baseLogs.length,
      errorCount,
      slowCount,
      page,
      pageSize,
      totalPages
    },
    topChats
  };
}

export function createUsageAnalyticsReader({ getDatabaseSync, cacheFile = null, ledgerFile = null }) {
  let entries;
  let cacheTimezone;
  let dirty = false;
  let ledgerState = null;
  let ledgerDirty = false;
  let lastLedgerSaveMs = 0;
  let ledgerSaveChain = Promise.resolve();
  let queue = Promise.resolve();
  let remoteTimezone;
  const remoteEntries = new Map();
  const remoteSnapshots = new Map();
  const remoteScans = new Map();
  function loadLedger() {
    if (ledgerState) return ledgerState;
    ledgerState = createBlankLedgerState();
    if (!ledgerFile) return ledgerState;
    try {
      const data = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
      if (data && data.version === WEEKLY_LEDGER_SCHEMA_VERSION && data.pools && typeof data.pools === 'object') {
        for (const pk of ['gemini', 'claude', 'argon']) {
          const list = Array.isArray(data.pools[pk]?.cycles) ? data.pools[pk].cycles : [];
          ledgerState.pools[pk].cycles = list
            .filter((c) => c && typeof c.cycleId === 'string' && Number.isFinite(c.startMs) && Number.isFinite(c.endMs) && c.endMs > c.startMs)
            .sort((a, b) => b.endMs - a.endMs)
            .slice(0, MAX_LEDGER_CYCLES_PER_POOL);
        }
      }
    } catch { /* Missing or unreadable ledger starts fresh. */ }
    return ledgerState;
  }
  function saveLedger() {
    if (!ledgerDirty || !ledgerFile) return Promise.resolve();
    const stateToWrite = loadLedger();
    ledgerDirty = false;
    lastLedgerSaveMs = Date.now();
    const serialized = JSON.stringify(stateToWrite);
    const run = ledgerSaveChain.then(async () => {
      const temp = ledgerFile + '.' + randomUUID() + '.tmp';
      try {
        await fs.promises.mkdir(path.dirname(ledgerFile), { recursive: true, mode: 0o700 });
        await fs.promises.writeFile(temp, serialized, { mode: 0o600, flag: 'wx' });
        await fs.promises.rename(temp, ledgerFile);
      } catch {
        try { await fs.promises.unlink(temp); } catch {}
      }
    });
    ledgerSaveChain = run.catch(() => {});
    return run;
  }
  function recordQuotaSnapshot(quota, nowMs = Date.now()) {
    if (!quota || !quota.source || quota.source === 'unavailable' || !quota.pools || typeof quota.pools !== 'object') {
      return false;
    }
    const state = loadLedger();
    let structureChanged = false;
    let significantChange = false;
    const observedAt = Number.isFinite(quota.fetchedAtMs) ? quota.fetchedAtMs : nowMs;

    for (const pk of ['gemini', 'claude', 'argon']) {
      const w = quota.pools[pk]?.weekly;
      if (!w || !Number.isFinite(w.resetAtMs) || w.resetAtMs <= 0) continue;
      const resetAtMs = w.resetAtMs;
      const remainingPct = typeof w.remainingPct === 'number' && Number.isFinite(w.remainingPct)
        ? round1(w.remainingPct)
        : (typeof w.remainingFraction === 'number' && Number.isFinite(w.remainingFraction)
            ? round1(w.remainingFraction * 100)
            : null);
      const usedPct = typeof w.usedPct === 'number' && Number.isFinite(w.usedPct)
        ? round1(w.usedPct)
        : (remainingPct !== null ? round1(Math.max(0, 100 - remainingPct)) : null);

      const cycles = state.pools[pk].cycles;
      const existing = cycles.find((c) => Math.abs(c.endMs - resetAtMs) <= CYCLE_MATCH_TOLERANCE_MS);
      if (!existing) {
        cycles.push({
          cycleId: `${pk}:${resetAtMs}`,
          startMs: resetAtMs - ONE_WEEK_MS,
          endMs: resetAtMs,
          anchorSource: 'official_quota',
          firstObservedAtMs: observedAt,
          lastObservedAtMs: observedAt,
          poolRemainingPct: remainingPct,
          poolUsedPct: usedPct,
          minRemainingPct: remainingPct,
          maxUsedPct: usedPct,
          archivedMetrics: null
        });
        cycles.sort((a, b) => b.endMs - a.endMs);
        if (cycles.length > MAX_LEDGER_CYCLES_PER_POOL) {
          cycles.length = MAX_LEDGER_CYCLES_PER_POOL;
        }
        structureChanged = true;
      } else {
        const prevUsed = existing.poolUsedPct;
        existing.lastObservedAtMs = Math.max(existing.lastObservedAtMs || 0, observedAt);
        if (remainingPct !== null) {
          existing.poolRemainingPct = remainingPct;
          existing.minRemainingPct = existing.minRemainingPct === null
            ? remainingPct
            : Math.min(existing.minRemainingPct, remainingPct);
        }
        if (usedPct !== null) {
          existing.poolUsedPct = usedPct;
          existing.maxUsedPct = existing.maxUsedPct === null
            ? usedPct
            : Math.max(existing.maxUsedPct, usedPct);
          if (prevUsed === null || Math.abs(usedPct - prevUsed) >= 0.5) {
            significantChange = true;
          }
        }
      }
    }

    if (structureChanged || significantChange || (lastLedgerSaveMs > 0 && nowMs - lastLedgerSaveMs >= LEDGER_SAVE_THROTTLE_MS)) {
      ledgerDirty = true;
      void saveLedger();
      return true;
    }
    return false;
  }
  function syncRemoteTimezone() {
    const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (remoteTimezone === localTimezone) return;
    remoteTimezone = localTimezone;
    remoteEntries.clear();
    remoteSnapshots.clear();
  }
  function load() {
    const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (entries && cacheTimezone === localTimezone) return;
    cacheTimezone = localTimezone;
    entries = new Map();
    if (!cacheFile) return;
    try {
      const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (data.version === CACHE_SCHEMA_VERSION && data.timezone === cacheTimezone) {
        for (const [file, item] of Object.entries(data.entries)) {
          if (item?.sig && (item.empty || (item.daily && item.totals && Array.isArray(item.requests) && Array.isArray(item.transitions)))) entries.set(file, item);
        }
      }
    } catch { /* A missing or incomplete cache is rebuilt from the databases. */ }
  }
  async function save() {
    if (!dirty || !cacheFile) return;
    const temp = cacheFile + '.' + randomUUID() + '.tmp';
    try {
      await fs.promises.mkdir(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
      await yieldToDaemon();
      const serialized = JSON.stringify({
        version: CACHE_SCHEMA_VERSION,
        timezone: cacheTimezone,
        entries: Object.fromEntries(entries)
      });
      await fs.promises.writeFile(temp, serialized, { mode: 0o600, flag: 'wx' });
      await fs.promises.rename(temp, cacheFile);
      dirty = false;
    } catch {
      try { await fs.promises.unlink(temp); } catch {}
    }
  }
  async function query(dir, opts) {
    const start = Date.now();
    const nowMs = Number.isFinite(opts?.nowMs) && !Number.isNaN(new Date(opts.nowMs).getTime()) ? opts.nowMs : Date.now();
    const retentionCutoffMs = nowMs - REQUEST_RETENTION_DAYS * 86400000;
    const stats = scanStats();
    const DatabaseSync = getDatabaseSync?.();
    const result = [];
    if (DatabaseSync && dir) {
      load();
      const directory = path.resolve(dir);
      let files;
      try { files = fs.readdirSync(directory, { withFileTypes: true }); }
      catch (err) {
        if (err.code !== 'ENOENT') throw err;
        files = [];
      }
      const present = new Set();
      const databases = files.filter(file => file.isFile() && file.name.endsWith('.db') && UUID.test(file.name.slice(0, -3)));
      const presentIds = new Set(databases.map(file => file.name.slice(0, -3).toLowerCase()));
      for (const file of databases) {
        const id = file.name.slice(0, -3).toLowerCase();
        const filename = path.join(directory, file.name);
        present.add(filename);
        stats.totalDbs++;
        try {
          const st = fs.statSync(filename);
          const wal = fs.statSync(filename + '-wal', { throwIfNoEntry: false });
          const sig = st.mtimeMs + ':' + st.size + '|' + (wal?.mtimeMs || 0) + ':' + (wal?.size || 0);
          let entry = entries.get(filename);
          if (entry?.sig === sig && entry.dedupCutoffStepIdx === foreignParentCutoff(entry.parentRefs, id, presentIds)) {
            if (Array.isArray(entry.requests) && entry.requests.length > 0 && entry.requests[0].ms < retentionCutoffMs) {
              entry.requests = entry.requests.filter(r => r.ms >= retentionCutoffMs);
              dirty = true;
            }
            stats.cachedDbs++;
          } else {
            const db = new DatabaseSync(filename, { readOnly: true, timeout: 150 });
            try {
              db.exec('BEGIN');
              entry = readLocalRollup(db, sig, st.mtimeMs, id, presentIds, retentionCutoffMs);
            } finally { db.close(); }
            entries.set(filename, entry);
            dirty = true;
            stats.parsedDbs++;
            await yieldToDaemon();
          }
          result.push([id, entry]);
        } catch {
          stats.failedDbs++;
          /* A locked or incomplete database can be retried on the next request. */
        }
      }
      for (const filename of entries.keys()) {
        if (path.dirname(filename) === directory && !present.has(filename)) {
          entries.delete(filename);
          dirty = true;
        }
      }
      await save();
    }
    stats.scanMs = Date.now() - start;
    if (opts?.quota) {
      recordQuotaSnapshot(opts.quota, nowMs);
    }
    const summary = summarize(result, opts, Boolean(DatabaseSync), stats);
    const { ledger, frozenUpdates } = buildWeeklyQuotaLedger({
      entries: result,
      quota: opts?.quota || null,
      ledgerState: loadLedger(),
      nowMs,
      retentionCutoffMs
    });
    if (frozenUpdates.length > 0) {
      const state = loadLedger();
      for (const u of frozenUpdates) {
        const target = state.pools[u.poolKey]?.cycles?.find(
          (c) => c.cycleId === u.cycleId || Math.abs(c.endMs - u.endMs) <= CYCLE_MATCH_TOLERANCE_MS
        );
        if (target && (!target.archivedMetrics || typeof target.archivedMetrics.estCostUsd !== 'number')) {
          target.archivedMetrics = u.metrics;
          ledgerDirty = true;
        }
      }
    }
    if (ledgerDirty) {
      await saveLedger();
    }
    summary.weeklyLedger = ledger;
    return summary;
  }

  async function scanRemote(host, request, nowMs) {
    const start = Date.now();
    syncRemoteTimezone();
    const list = await request({ usage: 'list' });
    if (!list?.dbs) throw new Error('ssh-unavailable');
    const stats = scanStats();
    stats.totalDbs = list.dbs.length;
    const previous = remoteEntries.get(host) ?? new Map();
    const current = new Map();
    const present = new Set(list.dbs.map(([cid]) => cid.toLowerCase()));
    const changed = [];
    const retentionCutoffMs = nowMs - REQUEST_RETENTION_DAYS * 86400000;
    for (const [cid, sig, mtimeMs] of list.dbs) {
      const id = cid.toLowerCase();
      const entry = previous.get(id);
      if (entry?.sig === sig && entry.dedupCutoffStepIdx === foreignParentCutoff(entry.parentRefs, id, present)) {
        if (entry.requests?.[0]?.ms < retentionCutoffMs) {
          entry.requests = entry.requests.filter(req => req.ms >= retentionCutoffMs);
        }
        current.set(id, entry);
        stats.cachedDbs++;
      } else {
        changed.push({ cid, id, sig, mtimeMs });
      }
    }
    let completed = false;
    try {
      for (let i = 0; i < changed.length; i += SSH_BATCH_SIZE) {
        const batch = changed.slice(i, i + SSH_BATCH_SIZE);
        const response = await request({ usage: 'read', cids: batch.map(({ cid }) => cid) });
        if (!response?.snapshots) throw new Error('ssh-unavailable');
        for (const [index, { id, sig, mtimeMs }] of batch.entries()) {
          const snapshot = response.snapshots[index];
          if (!snapshot) {
            stats.failedDbs++;
            continue;
          }
          try {
            current.set(id, readRemoteRollup(snapshot, sig, mtimeMs, id, present, retentionCutoffMs));
            stats.parsedDbs++;
          } catch {
            stats.failedDbs++;
          }
        }
        await yieldToDaemon();
      }
      completed = true;
    } finally {
      if (completed || stats.parsedDbs > 0) remoteEntries.set(host, current);
    }
    stats.scanMs = Date.now() - start;
    const result = { entries: [...present].flatMap(id => current.has(id) ? [[id, current.get(id)]] : []), stats };
    remoteSnapshots.set(host, result);
    return result;
  }

  return {
    recordQuotaSnapshot,
    getUsageAnalytics(dir, opts = {}) {
      const pending = queue.then(() => query(dir, opts || {}));
      queue = pending.catch(() => {});
      return pending;
    },
    async getRemoteUsageAnalytics(host, request, opts = {}) {
      syncRemoteTimezone();
      let pending = remoteScans.get(host);
      if (!pending && opts?.reuseRemoteSnapshot && remoteSnapshots.has(host)) {
        const cached = remoteSnapshots.get(host);
        return summarize(cached.entries, opts, true, {
          ...cached.stats,
          cachedDbs: cached.entries.length,
          parsedDbs: 0,
          scanMs: 0
        });
      }
      if (!pending) {
        const nowMs = Number.isFinite(opts?.nowMs) && !Number.isNaN(new Date(opts.nowMs).getTime()) ? opts.nowMs : Date.now();
        pending = scanRemote(host, request, nowMs).finally(() => remoteScans.delete(host));
        remoteScans.set(host, pending);
      }
      const { entries, stats } = await pending;
      return summarize(entries, opts, true, stats);
    },
    syncRemoteHosts(allowedHosts = []) {
      if (remoteEntries.size === 0 && remoteSnapshots.size === 0) return;
      const allowed = new Set(
        Array.isArray(allowedHosts) ? allowedHosts.map(h => String(h || '').trim()).filter(Boolean) : []
      );
      for (const host of [...remoteEntries.keys()]) {
        if (!allowed.has(host)) remoteEntries.delete(host);
      }
      for (const host of [...remoteSnapshots.keys()]) {
        if (!allowed.has(host)) remoteSnapshots.delete(host);
      }
    }
  };
}
