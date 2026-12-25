import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createFamilyScanner, defaultSources, validBucket, writePrivateJson } from './family-scanner.mjs';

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

export function createFamilyReporter({
  DatabaseSync, quotaClient, deviceFile = defaultDevice, cacheFile, sources = defaultSources,
  scanner = createFamilyScanner({ DatabaseSync, cacheFile, sources }),
  env = process.env, config = {}, allowStaticEmailFallback = false, intervalSec,
  log = console.log
} = {}) {
  const settings = { ...defaults, ...config };
  const sourceNames = scanner.sources ?? sources.map(s => s.source);
  if (!sourceNames.every(name => defaultSources.some(s => s.source === name))) throw new Error('Invalid family source');
  let state = {};
  let timer, pending, controller;
  let running = false;
  let paused = false;
  let failed = false;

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
      const oldest = end - settings.initialLookbackDays * 24 * hour;
      const ranges = (state.excludeRanges ?? []).filter(([, to]) => to >= oldest);
      // 连续拒绝可能从同一次成功同步开始，合并重叠区间，限制设备状态文件大小。
      let start = state.accountPausedFromMs;
      while (ranges.length && ranges.at(-1)[1] >= start) start = Math.min(start, ranges.pop()[0]);
      ranges.push([start, end]);
      save({ accountPaused: false, accountPausedFromMs: undefined, excludeRanges: ranges.slice(-256), resumeMs: end });
    }
    const needBackfill = !state.lastSyncMs || (state.backfilledDays ?? 0) < settings.initialLookbackDays;
    const days = needBackfill ? settings.initialLookbackDays : settings.incrementalLookbackDays;
    const sinceMs = Math.ceil((Date.now() - days * 24 * hour) / hour) * hour;
    const buckets = await scanner.scan({ sinceMs, excludeRanges: state.excludeRanges ?? [], signal });
    signal.throwIfAborted();
    for (let i = 0; i < buckets.length; i += 200) {
      const chunk = buckets.slice(i, i + 200).map(b => ({ ...b }));
      if (!chunk.every(validBucket)) throw new Error('Invalid family bucket');
      if (!await post('report', { email, buckets: chunk })) return;
    }
    if (state.status === 'approved' && primary(state.bindMode)) {
      if (local) await quotaClient?.refreshQuota?.({ force: true });
      const weekly = snapshots(quotaClient?.getCachedQuota?.(), state.resumeMs ?? 0);
      if (weekly.length && !await post('quota', { email, snapshots: weekly })) return;
    }
    save({ lastSyncMs: Date.now(), backfilledDays: Math.max(state.backfilledDays ?? 0, days) });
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
      const send = writes => fetch(url + '/api/organizer/sync', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(settings.requestTimeoutMs),
        headers: { 'Content-Type': 'application/json', 'X-Device-Id': device.deviceId,
          Authorization: 'Bearer ' + device.deviceSecret },
        body: JSON.stringify({ email: email ?? undefined, ownConfig, ownUpdatedAtMs, ownProjectIds, writes })
      });
      let response = await send(pendingWrites.slice(0, 8));
      // 目标被撤销或转移时，重新拉取有权访问的设备，避免队列一直阻塞。
      if (response.status === 403 && pendingWrites.length && (await response.json()).status === 'denied')
        response = await send([]);
      if (!response.ok) return skipped;
      const data = await response.json();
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
    const seconds = intervalSec ?? state.syncIntervalSec ?? settings.defaultSyncIntervalSec;
    const delay = (Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 2147483
      ? seconds : defaults.defaultSyncIntervalSec) * 1000;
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
