/**
 * core/daemon/telemetry-renderer.mjs — Pure Data Normalizers, Formatters & UnifiedTelemetrySnapshot Builder
 *
 * Single Source of Truth normalizer consumed by sqlite-metrics.mjs and cdp-bridge.mjs.
 * Contains zero DOM/HTML template generation for telemetry cards or status bars.
 */

export const STEP_BUCKET_DEFS = Object.freeze([
  { key: 'user', label: '用户输入' },
  { key: 'planner', label: '模型回复' },
  { key: 'tool', label: '工具调用' },
  { key: 'compaction', label: '上下文压缩' },
  { key: 'other', label: '其他步骤' }
]);

const SUSTAINED_DECODE_DUR_SEC = 2.0;
const SUSTAINED_DECODE_MIN_TOKENS = 100;
const MAX_SANITY_TPS = 3000;
const MAX_SPEED_SAMPLES = 16;
const MAX_CONTEXT_TREND_POINTS = 48;

function round1(value) {
  return Math.round(value * 10) / 10;
}

export function fmtTok(n) {
  if (!n || n <= 0) return '0';
  if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
  if (n >= 10000) return Math.round(n / 1000) + 'k';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(Math.round(n));
}

export function fmtNum(n) {
  return (n || 0).toLocaleString('en-US');
}

export function formatContextLimitLabel(tokens) {
  if (!tokens || tokens <= 0) return '0k';
  if (tokens >= 1000000) {
    if (tokens === 1000000 || tokens === 1048576) return '1M';
    return (tokens / 1000000).toFixed(2).replace(/\.?0+$/, '') + 'M';
  }
  return Math.round(tokens / 1000) + 'k';
}

export function classifyContextLevel(pct) {
  if (!Number.isFinite(pct)) return 'normal';
  if (pct >= 90) return 'critical';
  if (pct >= 75) return 'warning';
  return 'normal';
}

export function computeMedian(values) {
  const nums = (Array.isArray(values) ? values : []).filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (nums.length === 0) return null;
  nums.sort((a, b) => a - b);
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

export function unionIntervalMs(intervals) {
  const valid = (Array.isArray(intervals) ? intervals : [])
    .filter((pair) => Array.isArray(pair) && Number.isFinite(pair[0]) && Number.isFinite(pair[1]) && pair[1] >= pair[0])
    .sort((a, b) => a[0] - b[0]);
  if (valid.length === 0) return 0;
  let total = 0;
  let curStart = valid[0][0];
  let curEnd = valid[0][1];
  for (let i = 1; i < valid.length; i++) {
    const [a, b] = valid[i];
    if (a <= curEnd) {
      if (b > curEnd) curEnd = b;
    } else {
      total += curEnd - curStart;
      curStart = a;
      curEnd = b;
    }
  }
  total += curEnd - curStart;
  return Math.max(0, Math.round(total));
}

export function computeSegPcts(values, targetTotalPct = 100, minVisiblePct = 1.6) {
  const sum = values.reduce((acc, v) => acc + (v > 0 ? v : 0), 0);
  const clampedTotal = Math.max(0, Math.min(100, targetTotalPct));
  if (sum <= 0 || clampedTotal <= 0) {
    return values.map(() => 0);
  }
  const raw = values.map((v) => (v > 0 ? (v / sum) * clampedTotal : 0));
  const nonZeroIdxs = [];
  for (let i = 0; i < values.length; i++) {
    if (values[i] > 0) nonZeroIdxs.push(i);
  }
  if (nonZeroIdxs.length > 1 && clampedTotal > minVisiblePct * nonZeroIdxs.length) {
    let deficit = 0;
    let flexibleSum = 0;
    for (const idx of nonZeroIdxs) {
      if (raw[idx] < minVisiblePct) {
        deficit += minVisiblePct - raw[idx];
        raw[idx] = minVisiblePct;
      } else {
        flexibleSum += raw[idx] - minVisiblePct;
      }
    }
    if (deficit > 0 && flexibleSum > 0) {
      const ratio = Math.min(1, deficit / flexibleSum);
      for (const idx of nonZeroIdxs) {
        if (raw[idx] > minVisiblePct) {
          raw[idx] -= (raw[idx] - minVisiblePct) * ratio;
        }
      }
    }
  }
  return raw.map((pct) => Number(pct.toFixed(1)));
}

export function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatTurnModelName(gens) {
  const models = [];
  for (let i = 0; i < gens.length; i++) {
    const m = gens[i]?.modelName;
    if (m && !models.includes(m)) {
      models.push(m);
    }
  }
  if (models.length === 0) return '';
  if (models.length === 1) return models[0];
  const first = models[0];
  let last = models[models.length - 1];
  if (/^Orchestrator\b/i.test(first)) {
    last = last.replace(/\s*\(Orchestrator\)\s*$/i, '').trim();
  }
  return last && last !== first ? `${first} → ${last}` : first;
}

/**
 * Classify SQLite numeric step_type counts into the 5 canonical step buckets.
 * Verified on Antigravity 2.35.0:
 *   14  -> USER_INPUT (user)
 *   15  -> PLANNER_RESPONSE (planner)
 *   23  -> CHECKPOINT / COMPACTION (compaction)
 *   17  -> ERROR_MESSAGE (other)
 *   101 -> SYSTEM_MESSAGE (other)
 *   132 (and remaining execution step types) -> tool calls (tool)
 */
export function classifySqliteStepBucket(stepType) {
  const t = Number(stepType);
  if (t === 14) return 'user';
  if (t === 15) return 'planner';
  if (t === 23) return 'compaction';
  if (t === 17 || t === 101 || t <= 0) return 'other';
  return 'tool';
}

export function buildStepBuckets(rawCounts = {}) {
  const totals = { user: 0, planner: 0, tool: 0, compaction: 0, other: 0 };
  if (rawCounts instanceof Map) {
    for (const [k, v] of rawCounts.entries()) {
      const n = Math.max(0, Number(v) || 0);
      if (Object.prototype.hasOwnProperty.call(totals, k)) {
        totals[k] += n;
      } else {
        totals[classifySqliteStepBucket(k)] += n;
      }
    }
  } else if (rawCounts && typeof rawCounts === 'object') {
    for (const [k, v] of Object.entries(rawCounts)) {
      const n = Math.max(0, Number(v) || 0);
      if (Object.prototype.hasOwnProperty.call(totals, k)) {
        totals[k] += n;
      } else {
        totals[classifySqliteStepBucket(k)] += n;
      }
    }
  }
  return STEP_BUCKET_DEFS.map(({ key, label }) => ({
    key,
    label,
    count: totals[key]
  }));
}

export function buildComposition({ hostContext = null, latestGen = null, contextUsed = 0, contextLimit = 0 } = {}) {
  const safeLimit = Math.max(0, Number(contextLimit) || 0);

  if (
    hostContext &&
    Number.isFinite(hostContext.usedTokens) &&
    hostContext.maxTokens > 0 &&
    Array.isArray(hostContext.groups) &&
    hostContext.groups.length > 0
  ) {
    const used = Math.max(0, Number(hostContext.usedTokens) || Number(contextUsed) || 0);
    const max = Math.max(0, Number(hostContext.maxTokens) || safeLimit);
    const items = [];
    let accounted = 0;
    for (const grp of hostContext.groups ?? []) {
      const tokens = Math.max(0, Number(grp?.tokens) || 0);
      if (tokens <= 0) continue;
      accounted += tokens;
      items.push({
        key: String(grp.key || 'other'),
        label: String(grp.label || grp.key || '其他'),
        tokens,
        pct: used > 0 ? round1((tokens / used) * 100) : 0,
        limitPct: max > 0 ? round1((tokens / max) * 100) : 0
      });
    }
    if (used > accounted) {
      const otherTok = used - accounted;
      items.push({
        key: 'other',
        label: '其他上下文',
        tokens: otherTok,
        pct: used > 0 ? round1((otherTok / used) * 100) : 0,
        limitPct: max > 0 ? round1((otherTok / max) * 100) : 0
      });
    }
    return {
      mode: 'host-8cat',
      usedTokens: used,
      maxTokens: max,
      source: hostContext.source || 'StreamAgentStateUpdates',
      items
    };
  }

  // Honest SQLite fallback: display only real measured components from the latest gen_metadata row.
  const used = Math.max(0, Number(contextUsed) || 0);
  const rawBuckets = [];
  if (latestGen) {
    const inTok = Math.max(0, Number(latestGen.inTok) || 0);
    const cacheRead = Math.max(0, Number(latestGen.cacheRead) || 0);
    const cacheWrite = Math.max(0, Number(latestGen.cacheWrite) || 0);
    const thinkTok = Math.max(0, Number(latestGen.thinkTok) || 0);
    const respTok = Math.max(0, Number(latestGen.respTok) || 0);
    const outTok = Math.max(0, Number(latestGen.outTok) || 0);
    if (inTok > 0) rawBuckets.push({ key: 'uncachedInput', label: '新增输入', tokens: inTok });
    if (cacheRead > 0) rawBuckets.push({ key: 'cacheRead', label: '缓存读取', tokens: cacheRead });
    if (cacheWrite > 0) rawBuckets.push({ key: 'cacheWrite', label: '缓存写入', tokens: cacheWrite });
    if (thinkTok > 0 || respTok > 0) {
      if (thinkTok > 0) rawBuckets.push({ key: 'thinking', label: '思考输出', tokens: thinkTok });
      if (respTok > 0) rawBuckets.push({ key: 'response', label: '正文输出', tokens: respTok });
    } else if (outTok > 0) {
      rawBuckets.push({ key: 'output', label: '模型输出', tokens: outTok });
    }
  }
  const totalMeasured = rawBuckets.reduce((acc, b) => acc + b.tokens, 0);
  const denomPct = totalMeasured > 0 ? totalMeasured : used;
  const items = rawBuckets.map((b) => ({
    key: b.key,
    label: b.label,
    tokens: b.tokens,
    pct: denomPct > 0 ? round1((b.tokens / denomPct) * 100) : 0,
    limitPct: safeLimit > 0 ? round1((b.tokens / safeLimit) * 100) : 0
  }));

  return {
    mode: 'sqlite-fallback',
    usedTokens: used,
    maxTokens: safeLimit,
    source: 'sqlite-gen-metadata',
    items
  };
}

export function summarizeSpeedMetrics(validItems, toolDurationMs = 0) {
  const list = Array.isArray(validItems) ? validItems : [];
  let outputTokens = 0;
  let thinkingTokens = 0;
  let responseTokens = 0;
  let modelSecSum = 0;
  let e2eOutSum = 0;
  let e2eDurSum = 0;

  const ttftMsList = [];
  const sustainedSamples = [];
  const e2eSamples = [];

  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    if (!it) continue;
    const out = Math.max(0, Number(it.outTok) || 0);
    const think = Math.max(0, Number(it.thinkTok) || 0);
    const resp = Math.max(0, Number(it.respTok) || 0);
    const ttft = Math.max(0, Number(it.ttft) || 0);
    const stream = Math.max(0, Number(it.stream) || 0);
    const totDur = Math.max(0, Number(it.totDur) || ttft + stream);

    outputTokens += out;
    thinkingTokens += think;
    responseTokens += resp;
    modelSecSum += totDur;

    if (ttft > 0) {
      ttftMsList.push(ttft * 1000);
    }
    if (out > 0 && totDur > 0) {
      e2eOutSum += out;
      e2eDurSum += totDur;
      const stepE2e = out / totDur;
      if (Number.isFinite(stepE2e) && stepE2e > 0 && stepE2e <= MAX_SANITY_TPS) {
        e2eSamples.push(round1(stepE2e));
      }
    }
    if (out >= SUSTAINED_DECODE_MIN_TOKENS && stream >= SUSTAINED_DECODE_DUR_SEC) {
      const tps = out / stream;
      if (Number.isFinite(tps) && tps > 0 && tps <= MAX_SANITY_TPS) {
        sustainedSamples.push({ out, stream, tps });
      }
    }
  }

  let sampledOut = 0;
  let sampledStream = 0;
  let peakDecodeTps = null;
  for (let i = 0; i < sustainedSamples.length; i++) {
    const s = sustainedSamples[i];
    sampledOut += s.out;
    sampledStream += s.stream;
    if (peakDecodeTps === null || s.tps > peakDecodeTps) {
      peakDecodeTps = s.tps;
    }
  }

  const last = list.length > 0 ? list[list.length - 1] : null;
  let latestDecodeTps = null;
  if (last && last.outTok >= SUSTAINED_DECODE_MIN_TOKENS && last.stream >= SUSTAINED_DECODE_DUR_SEC) {
    const raw = last.outTok / last.stream;
    if (Number.isFinite(raw) && raw > 0 && raw <= MAX_SANITY_TPS) {
      latestDecodeTps = round1(raw);
    }
  }
  const latestE2eTps =
    last && last.outTok > 0 && last.totDur > 0 && Number.isFinite(last.outTok / last.totDur)
      ? round1(last.outTok / last.totDur)
      : null;

  const sessionDecodeTps = sampledStream > 0 ? round1(sampledOut / sampledStream) : null;
  const e2eTps = e2eDurSum > 0 ? round1(e2eOutSum / e2eDurSum) : null;
  const ttftLatestMs = last && last.ttft > 0 ? Math.round(last.ttft * 1000) : null;
  const medianTtft = computeMedian(ttftMsList);
  const ttftP50Ms = medianTtft !== null ? Math.round(medianTtft) : null;
  const samples = e2eSamples.slice(-MAX_SPEED_SAMPLES);

  return {
    latestDecodeTps,
    sessionDecodeTps,
    e2eTps,
    latestE2eTps,
    ttftLatestMs,
    ttftP50Ms,
    peakDecodeTps: peakDecodeTps !== null ? round1(peakDecodeTps) : null,
    modelDurationMs: Math.round(modelSecSum * 1000),
    toolDurationMs: Math.max(0, Math.round(Number(toolDurationMs) || 0)),
    outputTokens,
    thinkingTokens,
    responseTokens,
    samples
  };
}

export function buildTurnSummaries(valid, userStepIdxs, manualLim, fallbackLim) {
  if (!valid || valid.length === 0 || !valid.some((it) => it.maxStepIdx >= 0)) {
    return [];
  }
  const bucketMap = new Map();
  for (let i = 0; i < valid.length; i++) {
    const item = valid[i];
    const si = item.maxStepIdx;
    if (si < 0) continue;
    let lo = 0;
    let hi = userStepIdxs.length - 1;
    let foundIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (userStepIdxs[mid] <= si) {
        foundIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const key = foundIdx >= 0 ? foundIdx : -1;
    let arr = bucketMap.get(key);
    if (!arr) {
      arr = [];
      bucketMap.set(key, arr);
    }
    arr.push(item);
  }

  const keys = Array.from(bucketMap.keys()).sort((a, b) => a - b);
  const turns = [];

  for (let ki = 0; ki < keys.length; ki++) {
    const k = keys[ki];
    const gens = bucketMap.get(k);
    if (!gens || gens.length === 0) continue;

    const startStepIdx = k >= 0 ? userStepIdxs[k] : -1;
    const nextUserStep = k + 1 < userStepIdxs.length ? userStepIdxs[k + 1] : Infinity;
    const endStepIdx = Number.isFinite(nextUserStep) ? nextUserStep - 1 : -1;

    let inTokSum = 0;
    let cacheWriteSum = 0;
    let cacheReadSum = 0;
    let outTokSum = 0;
    let thinkTokSum = 0;
    let respTokSum = 0;
    let streamSum = 0;
    let totDurSum = 0;
    let sustainedOutSum = 0;
    let sustainedStreamSum = 0;
    let nativeMaxCtx = 0;
    const ttftMsVals = [];

    for (let j = 0; j < gens.length; j++) {
      const g = gens[j];
      const gOut = g.outTok || 0;
      const gStream = g.stream || 0;
      inTokSum += g.inTok || 0;
      cacheWriteSum += g.cacheWrite || 0;
      cacheReadSum += g.cacheRead || 0;
      outTokSum += gOut;
      thinkTokSum += g.thinkTok || 0;
      respTokSum += g.respTok || 0;
      streamSum += gStream;
      totDurSum += g.totDur || 0;
      if (gOut >= SUSTAINED_DECODE_MIN_TOKENS && gStream >= SUSTAINED_DECODE_DUR_SEC) {
        const gTps = gOut / gStream;
        if (Number.isFinite(gTps) && gTps > 0 && gTps <= MAX_SANITY_TPS) {
          sustainedOutSum += gOut;
          sustainedStreamSum += gStream;
        }
      }
      if (g.ttft > 0) ttftMsVals.push(g.ttft * 1000);
      if (g.maxCtx > 0) nativeMaxCtx = g.maxCtx;
    }

    const firstG = gens[0];
    const lastG = gens[gens.length - 1];
    const contextUsed =
      lastG.estimatedCtxUsed != null && lastG.estimatedCtxUsed > 0 ? lastG.estimatedCtxUsed : lastG.ctx;
    const contextLimit = manualLim > 0 ? manualLim : nativeMaxCtx > 0 ? nativeMaxCtx : fallbackLim;
    const contextPct = contextLimit > 0 ? round1((contextUsed / contextLimit) * 100) : 0;
    const contextLevel = classifyContextLevel(contextPct);

    const rawDecode = sustainedStreamSum > 0 && sustainedOutSum > 0 ? sustainedOutSum / sustainedStreamSum : null;
    const decodeTps =
      rawDecode !== null && Number.isFinite(rawDecode) && rawDecode > 0 && rawDecode <= MAX_SANITY_TPS
        ? round1(rawDecode)
        : null;
    const rawE2e = totDurSum > 0 && outTokSum > 0 ? outTokSum / totDurSum : null;
    const e2eTps = rawE2e !== null && Number.isFinite(rawE2e) && rawE2e > 0 ? round1(rawE2e) : null;
    const ttftMs = ttftMsVals.length > 0 ? Math.round(ttftMsVals[ttftMsVals.length - 1]) : null;

    // agy-context-dashboard accounting: inputTokens = uncachedInput + cacheRead + cacheWrite (no double-counting).
    const inputAll = inTokSum + cacheWriteSum + cacheReadSum;
    const totalTokens = inputAll + outTokSum;
    const cacheHitRate = inputAll > 0 ? round1((cacheReadSum / inputAll) * 100) : null;
    const model = formatTurnModelName(gens);

    turns.push({
      turnIndex: k >= 0 ? k + 1 : 0,
      startStepIdx,
      endStepIdx,
      minGenIdx: firstG.idx,
      maxGenIdx: lastG.idx,
      model,
      stepCount: gens.length,
      contextUsed,
      contextLimit,
      contextPct,
      contextLevel,
      decodeTps,
      e2eTps,
      ttftMs,
      streamDurationMs: Math.round(streamSum * 1000),
      totalDurationMs: Math.round(totDurSum * 1000),
      totalTokens,
      cacheRead: cacheReadSum,
      cacheWrite: cacheWriteSum,
      uncachedInput: inTokSum,
      output: outTokSum,
      thinking: thinkTokSum,
      response: respTokSum,
      cacheHitRate
    });
  }

  return turns;
}

export function normalizeQuotaSnapshot(quota) {
  if (quota && typeof quota === 'object' && quota.pools && typeof quota.pools === 'object') {
    return {
      source: quota.source || 'unavailable',
      lsVersion: quota.lsVersion || null,
      fetchedAtMs: Number.isFinite(quota.fetchedAtMs) ? quota.fetchedAtMs : null,
      activePoolKey: quota.activePoolKey || null,
      error: quota.error || null,
      pools: {
        gemini: quota.pools.gemini || null,
        claude: quota.pools.claude || null,
        argon: quota.pools.argon || null
      }
    };
  }
  return {
    source: 'unavailable',
    lsVersion: null,
    fetchedAtMs: null,
    activePoolKey: null,
    error: null,
    pools: {
      gemini: null,
      claude: null,
      argon: null
    }
  };
}

export function buildQuotaOnlySnapshot(quota, updatedAtMs = Date.now()) {
  const normQuota = normalizeQuotaSnapshot(quota);
  return {
    cid: '',
    cascadeId: '',
    hasData: false,
    sig: `quota-only:${normQuota.source}:${normQuota.fetchedAtMs || 0}`,
    updatedAtMs,
    session: {
      id: '',
      model: '',
      status: 'ready',
      compacting: false,
      compactedPending: false,
      compactSummaryKb: 0,
      compactionCount: 0,
      contextUsed: 0,
      contextLimit: 0,
      contextPct: 0,
      contextLevel: 'normal',
      rounds: 0,
      steps: 0,
      stepBuckets: buildStepBuckets({}),
      composition: {
        mode: 'sqlite-fallback',
        usedTokens: 0,
        maxTokens: 0,
        source: 'sqlite-gen-metadata',
        items: []
      },
      contextTrend: []
    },
    speed: {
      latestDecodeTps: null,
      sessionDecodeTps: null,
      e2eTps: null,
      latestE2eTps: null,
      ttftLatestMs: null,
      ttftP50Ms: null,
      peakDecodeTps: null,
      modelDurationMs: 0,
      toolDurationMs: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      responseTokens: 0,
      samples: []
    },
    tokens: {
      totalTokens: 0,
      inputAll: 0,
      cacheRead: 0,
      cacheWrite: 0,
      uncachedInput: 0,
      output: 0,
      thinking: 0,
      response: 0,
      cacheHitRate: null,
      latestCacheHitRate: null,
      todayTotal: null,
      monthTotal: null
    },
    quota: normQuota,
    status: {
      pendingKind: 'idle',
      pendingStepIdx: -1,
      pendingStartedAtMs: 0,
      pendingPayloadLen: 0,
      pendingRetrying: false,
      pendingRetryCount: 0,
      retryReason: '',
      lastErrorMsg: '',
      totalSteps: 0,
      totalGenerations: 0,
      lastModelLabel: ''
    },
    turns: []
  };
}

export function buildUnifiedTelemetrySnapshot({
  cid = '',
  sig = '',
  updatedAtMs = Date.now(),
  validItems = [],
  allItems = [],
  userStepIdxs = [],
  totalStepsCount = 0,
  stepCounts = {},
  compactionCount = 0,
  compacting = false,
  compactedPending = false,
  compactSummaryKb = 0,
  manualLim = 0,
  fallbackLim = 256000,
  toolDurationMs = 0,
  todayTotal = null,
  monthTotal = null,
  hostContext = null,
  quota = null,
  status = null
} = {}) {
  const valid = Array.isArray(validItems) ? validItems : [];
  const rawAll = Array.isArray(allItems) ? allItems : [];
  const tailRaw = rawAll.length > 0 ? rawAll[rawAll.length - 1] : null;
  const hasHostCtx = Boolean(
    Number.isFinite(hostContext?.usedTokens) && hostContext.usedTokens >= 0 && hostContext.maxTokens > 0
  );
  const hasEstimatedStartCtx = Boolean(
    tailRaw && Number.isFinite(tailRaw.estimatedCtxUsed) && tailRaw.estimatedCtxUsed > 0
  );
  const hasActiveRun = Boolean(
    compacting || (status && status.pendingKind && status.pendingKind !== 'idle') || status?.pendingRetrying
  );
  if (valid.length === 0 && !hasHostCtx && !hasEstimatedStartCtx && !hasActiveRun) {
    const empty = buildQuotaOnlySnapshot(quota, updatedAtMs);
    empty.cid = cid;
    empty.cascadeId = cid;
    empty.session.id = cid;
    empty.sig = sig || `empty:${cid}`;
    return empty;
  }

  const last = valid[valid.length - 1] || tailRaw || {};
  let nativeContextLimit = last.maxCtx > 0 ? last.maxCtx : 0;
  if (!nativeContextLimit) {
    for (let i = valid.length - 1; i >= 0; i--) {
      if (valid[i].maxCtx > 0) {
        nativeContextLimit = valid[i].maxCtx;
        break;
      }
    }
  }
  if (!nativeContextLimit && Array.isArray(allItems)) {
    for (let i = allItems.length - 1; i >= 0; i--) {
      if (allItems[i]?.maxCtx > 0) {
        nativeContextLimit = allItems[i].maxCtx;
        break;
      }
    }
  }

  const hostUsed = hostContext && Number.isFinite(hostContext.usedTokens) ? hostContext.usedTokens : null;
  const hostMax = hostContext && Number.isFinite(hostContext.maxTokens) && hostContext.maxTokens > 0 ? hostContext.maxTokens : 0;
  const hasMeasuredContext = Boolean(
    hostUsed !== null || (last.estimatedCtxUsed != null && last.estimatedCtxUsed > 0) || (last.ctx != null && last.ctx > 0)
  );
  const contextLimit = !hasMeasuredContext
    ? 0
    : manualLim > 0
    ? manualLim
    : hostMax > 0
    ? hostMax
    : nativeContextLimit > 0
    ? nativeContextLimit
    : fallbackLim;
  const contextUsed =
    hostUsed !== null
      ? hostUsed
      : last.estimatedCtxUsed != null && last.estimatedCtxUsed > 0
      ? last.estimatedCtxUsed
      : last.ctx || 0;
  const contextPct = contextLimit > 0 ? round1((contextUsed / contextLimit) * 100) : 0;
  const contextLevel = classifyContextLevel(contextPct);

  let uncachedInput = 0;
  let cacheWrite = 0;
  let cacheRead = 0;
  let output = 0;
  let thinking = 0;
  let response = 0;
  const contextTrend = [];

  for (let i = 0; i < valid.length; i++) {
    const it = valid[i];
    uncachedInput += it.inTok || 0;
    cacheWrite += it.cacheWrite || 0;
    cacheRead += it.cacheRead || 0;
    output += it.outTok || 0;
    thinking += it.thinkTok || 0;
    response += it.respTok || 0;
    const reqCtx = it.estimatedCtxUsed != null && it.estimatedCtxUsed > 0 ? it.estimatedCtxUsed : it.ctx;
    if (reqCtx > 0) contextTrend.push(reqCtx);
  }

  const inputAll = uncachedInput + cacheRead + cacheWrite;
  const totalTokens = inputAll + output;
  const cacheHitRate = inputAll > 0 ? round1((cacheRead / inputAll) * 100) : null;
  const latestInputAll = (last.inTok || 0) + (last.cacheRead || 0) + (last.cacheWrite || 0);
  const latestCacheHitRate = latestInputAll > 0 ? round1(((last.cacheRead || 0) / latestInputAll) * 100) : null;

  const speed = summarizeSpeedMetrics(valid, toolDurationMs);
  const turns = buildTurnSummaries(valid, userStepIdxs, manualLim, hostMax > 0 ? hostMax : fallbackLim);
  const stepBuckets = buildStepBuckets(stepCounts);
  const composition = buildComposition({
    hostContext,
    latestGen: last,
    contextUsed,
    contextLimit
  });

  const statusObj = status && typeof status === 'object'
    ? {
        pendingKind: status.pendingKind || 'idle',
        pendingStepIdx: Number.isInteger(status.pendingStepIdx) ? status.pendingStepIdx : -1,
        pendingStartedAtMs: Number(status.pendingStartedAtMs) || 0,
        pendingPayloadLen: Number(status.pendingPayloadLen) || 0,
        pendingRetrying: Boolean(status.pendingRetrying),
        pendingRetryCount: Number(status.pendingRetryCount) || 0,
        retryReason: String(status.retryReason || ''),
        lastErrorMsg: String(status.lastErrorMsg || ''),
        totalSteps: Number(status.totalSteps ?? totalStepsCount) || 0,
        totalGenerations: Number(status.totalGenerations ?? valid.length) || 0,
        lastModelLabel: String(status.lastModelLabel || last.modelName || '')
      }
    : {
        pendingKind: 'idle',
        pendingStepIdx: -1,
        pendingStartedAtMs: 0,
        pendingPayloadLen: 0,
        pendingRetrying: false,
        pendingRetryCount: 0,
        retryReason: '',
        lastErrorMsg: '',
        totalSteps: totalStepsCount,
        totalGenerations: valid.length,
        lastModelLabel: last.modelName || ''
      };

  const sessionStatus = statusObj.lastErrorMsg
    ? 'error'
    : statusObj.pendingRetrying
    ? 'waiting'
    : statusObj.pendingKind !== 'idle' || compacting
    ? 'running'
    : 'ready';

  return {
    cid,
    cascadeId: cid,
    hasData: true,
    sig,
    updatedAtMs,
    session: {
      id: cid,
      model: last.modelName || '',
      status: sessionStatus,
      compacting: Boolean(compacting),
      compactedPending: Boolean(compactedPending),
      compactSummaryKb: Number(compactSummaryKb) || 0,
      compactionCount: Math.max(0, Number(compactionCount) || 0),
      contextUsed,
      contextLimit,
      contextPct,
      contextLevel,
      rounds: Array.isArray(userStepIdxs) ? userStepIdxs.length : 0,
      steps: Math.max(0, Number(totalStepsCount) || 0),
      stepBuckets,
      composition,
      contextTrend: contextTrend.slice(-MAX_CONTEXT_TREND_POINTS)
    },
    speed,
    tokens: {
      totalTokens,
      inputAll,
      cacheRead,
      cacheWrite,
      uncachedInput,
      output,
      thinking,
      response,
      cacheHitRate,
      latestCacheHitRate,
      todayTotal: typeof todayTotal === 'number' && Number.isFinite(todayTotal) ? todayTotal : null,
      monthTotal: typeof monthTotal === 'number' && Number.isFinite(monthTotal) ? monthTotal : null
    },
    quota: normalizeQuotaSnapshot(quota),
    status: statusObj,
    turns
  };
}
