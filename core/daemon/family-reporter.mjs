import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createFamilyScanner, defaultSources, validBucket, writePrivateJson } from './family-scanner.mjs';
import { createFamilyChatScanner } from './family-chat-scanner.mjs';

const defaults = JSON.parse(fs.readFileSync(new URL('../family-config.json', import.meta.url), 'utf8'));
const defaultDevice = fileURLToPath(new URL('../../user/family-device.json', import.meta.url));
const dedicated = mode => ['family_dedicated', 'family_dedicated_primary'].includes(mode);
const primary = mode => ['quota_primary', 'family_dedicated_primary'].includes(mode);
const blocked = status => ['revoked', 'denied'].includes(status);
const hour = 3600000;

export function validateReportUrl(value) {
  if (!value) return '';
  const url = new URL(value);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    throw new Error('Family reporting requires HTTPS or loopback HTTP');
  }
  return url.href.replace(/\/+$/, '');
}

function normalizeEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+$/.test(email) ? email : null;
}

function snapshots(quota, resumeMs) {
  const observedAtMs = quota?.fetchedAtMs;
  const now = Date.now();
  if (!Number.isSafeInteger(observedAtMs) || observedAtMs <= 0 || observedAtMs < Math.max(resumeMs, now - 7 * 24 * hour + 60000) || observedAtMs > now || quota.error) return [];
  function validBucket({ remainingPct, resetAtMs }, windowMs) {
    if (!Number.isFinite(remainingPct) || remainingPct < 0 || remainingPct > 100) return false;
    // 未使用的额度池可能尚未启动重置计时。
    if (resetAtMs == null) return remainingPct === 100;
    return Number.isSafeInteger(resetAtMs) && resetAtMs > now && resetAtMs <= observedAtMs + windowMs;
  }
  const result = [];
  for (const poolKey of ['gemini', 'claude']) {
    const pool = quota.pools?.[poolKey];
    const w = pool?.weekly;
    if (!w || w.available === false || w.disabled || w.expired) continue;
    if (!validBucket(w, 7 * 24 * hour + 600000)) continue;
    const snapshot = { poolKey, remainingPct: w.remainingPct, resetAtMs: w.resetAtMs ?? null, observedAtMs };
    const w5 = pool['5h'];
    if (w5?.available && validBucket(w5, 5 * hour + 15 * 60000)) {
      snapshot.remaining5hPct = w5.remainingPct;
      snapshot.reset5hAtMs = w5.resetAtMs ?? null;
    }
    result.push(snapshot);
  }
  return result;
}

// 同端同小时的无档次与带档次行必须一起替换。只有单组超长时才拆分。
function* reportBatches(buckets) {
  const groups = Map.groupBy(buckets, b => b.source + ':' + b.hourBucket);
  let batch = [];
  for (const group of groups.values()) {
    if (batch.length && batch.length + group.length > 200) {
      yield batch;
      batch = [];
    }
    // 超长组先发较长的带档次名，避免后续批次删除本次真实的基础名用量。
    if (group.length > 200) group.sort((a,b) => b.model.length - a.model.length);
    for (const row of group) {
      batch.push(row);
      if (batch.length === 200) {
        yield batch;
        batch = [];
      }
    }
  }
  if (batch.length) yield batch;
}

export function createFamilyReporter({
  DatabaseSync, quotaClient, deviceFile = defaultDevice, cacheFile, chatStateFile, sources = defaultSources,
  scanner, chatScanner, onCollabPolicyChange,
  env = process.env, config = {}, allowStaticEmailFallback = false, intervalSec,
  log = console.log
} = {}) {
  const activeScanner = scanner ?? createFamilyScanner({ DatabaseSync, cacheFile, sources });
  const resolvedChatStateFile = chatStateFile !== undefined
    ? chatStateFile
    : cacheFile
    ? path.join(path.dirname(cacheFile), 'family-chat-sync-state.json')
    : undefined;
  const activeChatScanner = chatScanner !== undefined
    ? chatScanner
    : scanner === undefined
    ? createFamilyChatScanner({ DatabaseSync, sources, stateFile: resolvedChatStateFile })
    : null;
  const settings = { ...defaults, ...config };
  const sourceNames = activeScanner.sources ?? sources.map(s => s.source);
  if (!sourceNames.every(name => defaultSources.some(s => s.source === name))) throw new Error('Invalid family source');
  let state = {};
  let timer, pending, controller;
  let running = false;
  let paused = false;
  let failed = false;
  let chatHasMore = false;

  function getStatus() {
    return { status: failed ? 'error' : paused ? 'paused' : state.status ?? 'idle',
      bindMode: state.bindMode, syncIntervalSec: state.syncIntervalSec };
  }

  function save(changes) {
    const previous = state.status;
    state = { ...state, ...changes };
    writePrivateJson(deviceFile, state);
    if (previous !== state.status) log('[family] ' + state.status);
  }

  async function syncCollabPolicy(response, data) {
    const reason = data.error ?? data.status ?? data.code;
    const refused = response.status === 403 && blocked(reason);
    const changes = {};
    const enabled = refused ? false : data.collabEnabled;
    if (typeof enabled === 'boolean' && enabled !== state.collabEnabled) changes.collabEnabled = enabled;
    if (!refused && typeof data.collabSyncRules === 'boolean' && data.collabSyncRules !== state.collabSyncRules)
      changes.collabSyncRules = data.collabSyncRules;
    if (!Object.keys(changes).length) return;
    save(changes);
    await onCollabPolicyChange?.(changes.collabEnabled ?? state.collabEnabled, {
      collabEnabled: state.collabEnabled, collabSyncRules: state.collabSyncRules
    });
  }

  function pauseMismatch() {
    paused = true;
    if (state.accountPausedFromMs == null)
      save({ accountPaused: true, accountPausedFromMs: state.lastSyncMs ?? Date.now() });
  }

  async function run(force, signal) {
    failed = false;
    const saved = fs.existsSync(deviceFile) ? JSON.parse(fs.readFileSync(deviceFile, 'utf8')) : {};
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Invalid family state');
    state = saved;
    paused = false;
    const url = validateReportUrl(env.AG_FAMILY_REPORT_URL || state.reportUrl || settings.reportUrl);
    if (!url || (blocked(state.status) && Date.now() < state.retryAtMs)) return;
    // 仅收紧运行目录的 user/，自定义 --state 可能直接放在共享目录下。
    const dir = path.dirname(deviceFile);
    if (path.basename(dir) === 'user' && fs.existsSync(dir) && (fs.statSync(dir).mode & 0o077))
      fs.chmodSync(dir, 0o700);
    if (!state.deviceId && !state.deviceSecret)
      save({ deviceId: randomUUID(), deviceSecret: randomBytes(32).toString('hex') });
    if (!state.deviceId || !state.deviceSecret) throw new Error('Incomplete family identity');

    let local;
    try { local = await quotaClient?.getUserEmail?.({ force: force || state.status === 'approved' }); }
    catch { local = null; }
    const email = local == null && allowStaticEmailFallback
      ? normalizeEmail(env.AG_FAMILY_EMAIL || state.emailOverride || settings.emailOverride)
      : normalizeEmail(local);
    if (!email) {
      paused = true;
      return;
    }
    const matches = email === normalizeEmail(state.boundEmail);
    if (state.status === 'approved' && !dedicated(state.bindMode) && !matches)
      return pauseMismatch();

    let tierReplace = true;
    async function post(route, body) {
      const headers = { 'Content-Type': 'application/json' };
      if (route !== 'enroll') {
        headers['X-Device-Id'] = state.deviceId;
        headers.Authorization = 'Bearer ' + state.deviceSecret;
      }
      const response = await fetch(url + '/api/' + route, {
        method: 'POST', headers, redirect: 'error', body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(settings.requestTimeoutMs)])
      });
      const data = response.status === 204 ? {} : await response.json();
      await syncCollabPolicy(response, data);
      // 旧服务端不接受空桶心跳，保留常规同步并等待升级。
      if (route === 'report' && !body.buckets.length && response.status === 400) {
        tierReplace = false;
        return true;
      }
      if (route === 'report') tierReplace &&= data.tierReplace === true;
      const syncIntervalSec = Number.isSafeInteger(data.syncIntervalSec) && data.syncIntervalSec > 0 &&
        data.syncIntervalSec <= 2147483 ? data.syncIntervalSec : state.syncIntervalSec;
      if (response.status === 403) {
        const reason = data.error ?? data.status ?? data.code;
        if (reason === 'account_mismatch') pauseMismatch();
        else if (blocked(reason)) save({ status: reason, retryAtMs: Date.now() + hour / 2 });
        else throw new Error('Unknown family refusal');
        return false;
      }
      if (route === 'enroll' && response.status === 202) {
        if (state.status !== 'pending' || syncIntervalSec !== state.syncIntervalSec)
          save({ status: 'pending', bindMode: 'pending', syncIntervalSec });
        return false;
      }
      if (!response.ok || (route === 'enroll' && (response.status !== 200 || data.status !== 'approved')))
        throw new Error('Family request failed');
      const changes = { syncIntervalSec };
      if (route === 'enroll') Object.assign(changes, { status: 'approved', boundEmail: email });
      if (['shared_device', 'quota_primary'].includes(data.bindMode) || dedicated(data.bindMode))
        changes.bindMode = data.bindMode;
      else if (route === 'enroll') changes.bindMode = 'shared_device';
      if (Object.keys(changes).some(k => state[k] !== changes[k])) save(changes);
      return true;
    }

    if (state.status !== 'approved') {
      const approved = await post('enroll', {
        deviceId: state.deviceId, deviceSecretHash: createHash('sha256').update(state.deviceSecret).digest('hex'),
        email, hostname: os.hostname(), platform: process.platform, arch: process.arch,
        sources: sourceNames, isFamilyDedicated: Boolean(state.isFamilyDedicated || settings.isFamilyDedicated)
      });
      if (!approved) return;
    }
    if (state.accountPausedFromMs != null) {
      if (email !== normalizeEmail(state.boundEmail)) {
        paused = true;
        return;
      }
      const end = Date.now();
      const oldest = end - Math.max(settings.initialLookbackDays, settings.tierBackfillDays) * 24 * hour;
      const ranges = (state.excludeRanges ?? []).filter(([, to]) => to >= oldest);
      // 连续拒绝可能从同一次成功同步开始，合并重叠区间，限制设备状态文件大小。
      let start = state.accountPausedFromMs;
      while (ranges.length && ranges.at(-1)[1] >= start) start = Math.min(start, ranges.pop()[0]);
      ranges.push([start, end]);
      save({ accountPaused: false, accountPausedFromMs: undefined, excludeRanges: ranges.slice(-256), resumeMs: end });
    }
    const pendingTier = (state.tierBackfillVersion ?? 0) < 1;
    // 老设备先完成档次迁移，避免在旧服务端触发扩大初始窗口的历史回填。
    const needBackfill = !state.lastSyncMs || (!pendingTier && (state.backfilledDays ?? 0) < settings.initialLookbackDays);
    const days = needBackfill ? settings.initialLookbackDays : settings.incrementalLookbackDays;
    const now = Date.now();
    async function upload(windowDays, probe = false) {
      const sinceMs = Math.ceil((now - windowDays * 24 * hour) / hour) * hour;
      const buckets = await activeScanner.scan({ sinceMs, excludeRanges: state.excludeRanges ?? [], signal });
      signal.throwIfAborted();
      if (!buckets.every(validBucket)) throw new Error('Invalid family bucket');
      if (!buckets.length && probe) return post('report', { email, buckets: [] });
      for (const chunk of reportBatches(buckets)) {
        if (!await post('report', { email, buckets: chunk })) return false;
      }
      return true;
    }
    // 无用量时也通过空桶心跳接收设备策略。
    if (!await upload(days, true)) return;
    if (pendingTier && tierReplace && state.lastSyncMs && !await upload(settings.tierBackfillDays)) return;
    if (state.status === 'approved' && primary(state.bindMode)) {
      if (local) await quotaClient?.refreshQuota?.({ force: true });
      const weekly = snapshots(quotaClient?.getCachedQuota?.(), state.resumeMs ?? 0);
      if (weekly.length && !await post('quota', { email, snapshots: weekly })) return;
    }
    save({ lastSyncMs: Date.now(), ...(pendingTier && tierReplace ? { tierBackfillVersion: 1 } : {}),
      ...(needBackfill ? { backfilledDays: days } : {}) });

    chatHasMore = false;
    if (activeChatScanner && state.status === 'approved') {
      try {
        const collected = await activeChatScanner.collectBatches({
          excludeRanges: state.excludeRanges ?? [],
          maxBatches: settings.chatMaxBatchesPerTick ?? 8,
          maxMessagesPerBatch: settings.chatBatchMaxMessages ?? 100,
          maxBatchBytes: settings.chatBatchMaxBytes ?? 160000,
          maxContentChars: settings.chatMaxContentChars ?? 30000,
          signal
        });
        signal.throwIfAborted();
        let remaining = Boolean(collected.hasMore);
        for (let idx = 0; idx < collected.batches.length; idx++) {
          const batch = collected.batches[idx];
          const response = await fetch(url + '/api/chat/sync', {
            method: 'POST',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              'X-Device-Id': state.deviceId,
              Authorization: 'Bearer ' + state.deviceSecret
            },
            body: JSON.stringify({
              email,
              conversations: batch.conversations,
              messages: batch.messages
            }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(settings.requestTimeoutMs)])
          });
          if (response.status === 404) {
            // 旧版服务端尚未支持聊天归档，静默跳过不影响常规用量同步。
            remaining = false;
            break;
          }
          if (response.status === 429) {
            remaining = true;
            break;
          }
          const data = response.status === 204 ? {} : await response.json().catch(() => ({}));
          await syncCollabPolicy(response, data);
          if (response.status === 403) {
            const reason = data.error ?? data.status ?? data.code;
            if (reason === 'account_mismatch') pauseMismatch();
            else if (blocked(reason)) save({ status: reason, retryAtMs: Date.now() + hour / 2 });
            remaining = false;
            break;
          }
          if (!response.ok || data.ok === false) {
            remaining = true;
            break;
          }
          activeChatScanner.markBatchUploaded(batch);
        }
        chatHasMore = remaining;
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        log('[family] 聊天归档跳过 ' + (err?.name || 'Error'));
      }
    }
  }

  async function syncOrganizers({ ownConfig, ownUpdatedAtMs, ownProjectIds, pendingWrites = [], force = false } = {}) {
    const skipped = { ok: false, skipped: true };
    try {
      if (!fs.existsSync(deviceFile)) return skipped;
      const device = JSON.parse(fs.readFileSync(deviceFile, 'utf8'));
      if (device?.status !== 'approved' || !device.deviceId || !device.deviceSecret || device.accountPaused)
        return skipped;
      const url = validateReportUrl(env.AG_FAMILY_REPORT_URL || device.reportUrl || settings.reportUrl);
      if (!url) return skipped;
      const bound = normalizeEmail(device.boundEmail ?? device.email);
      const email = quotaClient?.getUserEmail
        ? normalizeEmail(await quotaClient.getUserEmail({ force })) : bound;
      if (!dedicated(device.bindMode) && (!email || email !== bound)) return skipped;
      const stripLegacyFields = cfg => {
        if (!cfg || typeof cfg !== 'object') return cfg;
        const { hibernatedCategoryIds: _ignored, ...rest } = cfg;
        return rest;
      };
      const send = (writes, legacy = false) => fetch(url + '/api/organizer/sync', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(settings.requestTimeoutMs),
        headers: { 'Content-Type': 'application/json', 'X-Device-Id': device.deviceId,
          Authorization: 'Bearer ' + device.deviceSecret },
        body: JSON.stringify({
          email: email ?? undefined,
          ownConfig: legacy ? stripLegacyFields(ownConfig) : ownConfig,
          ownUpdatedAtMs,
          ownProjectIds,
          writes: legacy ? writes.map(w => ({ ...w, config: stripLegacyFields(w.config) })) : writes
        })
      });
      let legacyFallback = false;
      let response = await send(pendingWrites.slice(0, 8));
      // 兼容尚未升级白名单的旧版服务端，避免因新增 hibernatedCategoryIds 字段阻断同步。
      if (response.status === 400) {
        legacyFallback = true;
        response = await send(pendingWrites.slice(0, 8), true);
      }
      // 目标被撤销或转移时，重新拉取有权访问的设备，避免队列一直阻塞。
      if (response.status === 403 && pendingWrites.length && (await response.clone().json()).status === 'denied')
        response = await send([], legacyFallback);
      if (!response.ok && response.status !== 403) return skipped;
      const data = await response.json();
      // 分类同步可与用量上报并行，合并最新状态，避免覆盖上报进度。
      const latest = JSON.parse(fs.readFileSync(deviceFile, 'utf8'));
      if (latest.deviceId !== device.deviceId || latest.status !== 'approved') return skipped;
      state = latest;
      await syncCollabPolicy(response, data);
      if (!response.ok) return skipped;
      if (!data.ok || data.status !== 'approved' || data.selfDeviceId !== device.deviceId ||
          !Array.isArray(data.peers)) return skipped;
      return { ok: true, selfDeviceId: data.selfDeviceId, self: data.self, peers: data.peers };
    } catch (err) {
      log('[family] 分类卡同步跳过 ' + err.name);
      return skipped;
    }
  }

  function tick({ force = false } = {}) {
    if (pending) return pending;
    controller = new AbortController();
    pending = run(force, controller.signal).catch(() => { failed = true; })
      .then(getStatus).finally(() => { pending = null; });
    return pending;
  }

  async function loop() {
    await tick();
    if (!running) return;
    const baseSeconds = intervalSec ?? state.syncIntervalSec ?? settings.defaultSyncIntervalSec;
    const validBase = Number.isSafeInteger(baseSeconds) && baseSeconds > 0 && baseSeconds <= 2147483
      ? baseSeconds : defaults.defaultSyncIntervalSec;
    const backfillSec = settings.chatBackfillIntervalSec ?? 15;
    const seconds = chatHasMore && !paused && !failed && state.status === 'approved'
      ? Math.min(validBase, backfillSec)
      : validBase;
    const delay = seconds * 1000;
    timer = setTimeout(loop, Math.max(delay, (state.retryAtMs ?? 0) - Date.now()));
  }
  function start() {
    if (running) return;
    running = true;
    void loop();
  }
  function stop() {
    running = false;
    clearTimeout(timer);
    controller?.abort();
  }
  return { tick, syncOrganizers, getStatus, start, stop };
}
