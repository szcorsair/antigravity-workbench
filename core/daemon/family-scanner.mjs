import fs from 'node:fs';
import { DatabaseSync as SQLite } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToDaemon } from 'node:timers/promises';
import { parseProto, parseGenMetadataRow, extractStepStartMs } from './protobuf.mjs';
import { extractExplicitEffort, resolveQuotaPoolKey, estimateRequestCostUsd, computeWeightedTokens } from './usage-analytics.mjs';

const base = path.join(os.homedir(), '.gemini');
export const defaultSources = ['desktop', 'ide', 'cli'].map(source => ({
  source, dir: path.join(base, source === 'desktop' ? 'antigravity' : 'antigravity-' + source, 'conversations')
}));
const databaseName = /^([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.db$/i;
const counts = ['inTok', 'cacheRead', 'cacheWrite', 'outTok', 'thinkTok', 'calls'];
const amounts = [...counts, 'estCostUsd'];
const fields = ['source', 'hourBucket', 'model', ...amounts];
const validModel = model => typeof model === 'string' && /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(model) && Boolean(resolveQuotaPoolKey(model));

export function validBucket(b) {
  return b && Object.keys(b).length === fields.length && fields.every(k => Object.hasOwn(b, k)) &&
    ['desktop', 'ide', 'cli'].includes(b.source) && validModel(b.model) &&
    typeof b.hourBucket === 'string' && /^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(b.hourBucket) &&
    Number.isFinite(Date.parse(b.hourBucket)) && new Date(b.hourBucket).toISOString() === b.hourBucket.replace('Z', '.000Z') &&
    counts.every(k => Number.isSafeInteger(b[k]) && b[k] >= 0) && b.calls > 0 && Number.isSafeInteger(computeWeightedTokens(b)) &&
    Number.isFinite(b.estCostUsd) && b.estCostUsd >= 0;
}

export function writePrivateJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function inventory(sources) {
  const files = new Map();
  for (const { source, dir } of sources) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const id = databaseName.exec(entry.name)?.[1].toLowerCase();
      if (!id || !entry.isFile()) continue;
      const file = path.join(dir, entry.name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      const wal = fs.statSync(file + '-wal', { throwIfNoEntry: false });
      const mtimeMs = Math.max(stat.mtimeMs, wal?.mtimeMs ?? 0);
      const sig = ['v4', stat.ino, stat.size, stat.mtimeMs, wal?.size, wal?.mtimeMs].join(':');
      if (!files.has(id) || mtimeMs > files.get(id).mtimeMs) files.set(id, { id, file, source, sig, mtimeMs });
    }
  }
  return files;
}

function cutoff(refs, present) {
  return refs.reduce((max, [id, idx]) => present.has(id) ? Math.max(max, idx) : max, -1);
}

const validTime = ms => Number.isFinite(ms) && ms > 0 && ms < 253402300800000;

function effortFromText(text) {
  const tag = text?.match(/(?:^|[^a-z0-9])((?:extra|x)[ _-]*high|high|medium|low|minimal|max)(?![a-z0-9])/i);
  return tag && extractExplicitEffort(tag[1]);
}

function readEntry(db, { id, sig, source, mtimeMs }, present) {
  db.exec('BEGIN');
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
  const refs = [];
  if (tables.has('parent_references')) {
    for (const { data } of db.prepare('SELECT data FROM parent_references').all()) {
      const ref = parseProto(data);
      const parent = ref.get(6);
      if (!(parent instanceof Uint8Array)) continue;
      const uuid = Buffer.from(parent).toString().trim().toLowerCase();
      const idx = ref.get(2) ?? 0;
      if (uuid !== id && databaseName.test(uuid + '.db') && Number.isSafeInteger(idx) && idx >= 0) refs.push([uuid, idx]);
    }
  }
  const dedupCutoffStepIdx = cutoff(refs, present);
  const meta = tables.has('trajectory_metadata_blob') && db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get()?.data;
  const ts = parseProto(parseProto(meta || []).get(2) || []);
  const created = ts.get(1) * 1000 + Math.floor((ts.get(2) ?? 0) / 1e6);
  const times = new Map();
  for (const r of db.prepare('SELECT idx, metadata FROM steps WHERE idx > ?').all(dedupCutoffStepIdx)) {
    const ms = extractStepStartMs(r.metadata);
    if (validTime(ms)) times.set(r.idx, ms);
  }
  // 缓存逐次用量，滚动窗口落在小时中间时仍可精确过滤。绝不缓存原始 protobuf。
  const rows = [];
  for (const row of db.prepare('SELECT data FROM gen_metadata').all()) {
    const p = parseGenMetadataRow(row);
    if (!p.hasUsage || (p.maxStepIdx >= 0 && p.maxStepIdx <= dedupCutoffStepIdx)) continue;
    const ms = times.get(p.maxStepIdx) ?? (validTime(created) ? created : mtimeMs);
    if (!validTime(ms)) continue;
    // 服务端只接受可归入额度池的模型标识，不透传任意展示文本。
    const label = p.modelName.replace(/[ ()]+/g, '-').replace(/-$/, '');
    const baseModel = [p.modelIdRaw, label, p.plannerModelRaw].find(validModel);
    if (!baseModel) continue;
    const effort = !extractExplicitEffort(baseModel) &&
      [p.plannerModelRaw, p.modelDisplayRaw, p.modelName].map(effortFromText).find(Boolean);
    const model = effort && validModel(baseModel + '-' + effort) ? baseModel + '-' + effort : baseModel;
    const { inTok, cacheRead, cacheWrite, outTok, thinkTok } = p;
    if (![inTok, cacheRead, cacheWrite, outTok, thinkTok].every(n => Number.isSafeInteger(n) && n >= 0)) continue;
    // 没有公开单价时，保留调用量，费用按零计。
    const cost = estimateRequestCostUsd({ model, ms, inTok, cacheRead, cacheWrite, outTok });
    rows.push([ms, model, inTok, cacheRead, cacheWrite, outTok, thinkTok, cost ?? 0]);
  }
  return { sig, source, refs, dedupCutoffStepIdx, rows };
}

export function createFamilyScanner({ DatabaseSync = SQLite, sources = defaultSources,
  cacheFile = path.join(base, 'antigravity/cache/workbench-theme/family-scan-cache.json') } = {}) {
  if (!sources.length || sources.some(s => !defaultSources.some(d => d.source === s.source) || !s.dir))
    throw new Error('Invalid family sources');
  let cache;
  async function scan({ sinceMs = 0, excludeRanges = [], signal } = {}) {
    if (!Number.isFinite(sinceMs)) throw new Error('Invalid family time filter');
    if (!cache) {
      try { cache = cacheFile ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {}; }
      catch (err) {
        if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
        cache = {};
      }
    }
    const files = inventory(sources);
    const allPresentIds = new Set(files.keys());
    const next = {};
    const totals = new Map();
    let dirty = files.size !== Object.keys(cache).length;
    for (const info of files.values()) {
      const { file, source, sig } = info;
      let e = cache[file];
      if (e?.sig !== sig || e.source !== source || e.dedupCutoffStepIdx !== cutoff(e.refs, allPresentIds)) {
        dirty = true;
        await yieldToDaemon();
        signal?.throwIfAborted();
        let db;
        try {
          db = new DatabaseSync(file, { readOnly: true });
          e = readEntry(db, info, allPresentIds);
        } catch (err) {
          if (err.code === 'ERR_SQLITE_ERROR') continue;
          throw err;
        } finally { db?.close(); }
      }
      next[file] = e;
      for (const [ms, model, inTok, cacheRead, cacheWrite, outTok, thinkTok, estCostUsd] of e.rows) {
        if (ms < sinceMs || excludeRanges.some(([start, end]) => ms >= start && ms <= end)) continue;
        const hourBucket = new Date(ms).toISOString().slice(0, 13) + ':00:00Z';
        const key = JSON.stringify([source, hourBucket, model]);
        const row = { source, hourBucket, model, inTok, cacheRead, cacheWrite, outTok, thinkTok, calls: 1, estCostUsd };
        const b = totals.get(key);
        if (!b) totals.set(key, row);
        else for (const k of amounts) b[k] += row[k];
      }
    }
    if (dirty && cacheFile) writePrivateJson(cacheFile, next);
    cache = next;
    return [...totals.values()].filter(validBucket);
  }
  return { scan, sources: [...new Set(sources.map(s => s.source))] };
}
