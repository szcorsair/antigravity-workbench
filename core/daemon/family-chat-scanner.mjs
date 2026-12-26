import fs from 'node:fs';
import { DatabaseSync as SQLite } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setImmediate as yieldToDaemon } from 'node:timers/promises';
import { defaultSources, writePrivateJson } from './family-scanner.mjs';
import { parseProto, parseProtoEntries, parseGenMetadataRow, extractStepStartMs } from './protobuf.mjs';

const base = path.join(os.homedir(), '.gemini');
const databaseName = /^([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.db$/i;
const validTime = ms => Number.isFinite(ms) && ms > 0 && ms < 253402300800000;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|heic|heif|avif|svg|ico)$/i;
const DATA_IMAGE_RE = /data:image\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]{16,})/gi;
const MD_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const HTML_IMG_RE = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/gi;
const IMAGE_PATH_IN_TOOL_RE = /(?:file:\/\/\/|[A-Za-z]:\\|\/)[^\s"'<>|]+?\.(?:png|jpe?g|webp|gif|bmp|heic|heif|avif|svg)(?=[?#\s"'<>|]|$)/gi;
const IMAGE_GEN_HINT_RE = /(?:image-generator|generate_image|nano[\s_-]*banana|generated_image|save_image)/i;
const MAX_ATTACHMENTS = 32;

function decodeUtf8(buf) {
  if (!(buf instanceof Uint8Array) || !buf.length) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return '';
  }
}

function cleanShort(value, maxLen = 256) {
  const s = String(value ?? '').replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function safeBaseName(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  s = s.replace(/[?#].*$/, '');
  if (/^file:\/\//i.test(s)) {
    try { s = decodeURIComponent(s.replace(/^file:\/\//i, '')); } catch { s = s.replace(/^file:\/\//i, ''); }
  } else if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      s = decodeURIComponent(u.pathname || '');
    } catch {}
  } else {
    try { s = decodeURIComponent(s); } catch {}
  }
  s = s.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = s.lastIndexOf('/');
  return cleanShort(idx >= 0 ? s.slice(idx + 1) : s, 256);
}

function isLocalPath(target) {
  const t = String(target ?? '').trim();
  return /^file:\/\//i.test(t) || t.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(t);
}

function isImageMimeOrName(mime, name) {
  return String(mime ?? '').toLowerCase().startsWith('image/') || IMAGE_EXT_RE.test(String(name ?? ''));
}

function extractImageId(target, fallbackName = '') {
  const trimmed = String(target ?? '').trim();
  if (!trimmed) return cleanShort(fallbackName, 256) || 'image';
  const baseName = safeBaseName(trimmed);
  if (baseName && baseName !== '.' && baseName !== '..') return baseName;
  if (fallbackName) return cleanShort(fallbackName, 256);
  const hash8 = createHash('sha256').update(trimmed).digest('hex').slice(0, 8);
  return 'img-' + hash8;
}

function pushAttachment(list, seen, item) {
  if (list.length >= MAX_ATTACHMENTS) return;
  const name = cleanShort(item.name, 256);
  if (!name) return;
  const kind = item.kind === 'image' ? 'image' : 'file';
  const clean = { kind, name };
  const mime = cleanShort(item.mime, 128);
  if (mime) clean.mime = mime;
  const ref = cleanShort(item.ref, 256);
  if (ref && !/^data:/i.test(ref)) clean.ref = ref;
  const key = `${clean.kind}:${clean.ref || clean.name}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push(clean);
}

export function sanitizeChatContent(rawText, attachments, seen, maxContentChars = 30000) {
  let text = String(rawText ?? '');
  // 1. 剥离内联 base64 图片，替换为轻量图片标识。
  text = text.replace(DATA_IMAGE_RE, (_all, subType, payload) => {
    const hash8 = createHash('sha256').update(payload.replace(/\s+/g, '')).digest('hex').slice(0, 8);
    const id = 'inline-' + hash8;
    pushAttachment(attachments, seen, {
      kind: 'image',
      name: id,
      mime: 'image/' + String(subType).toLowerCase(),
      ref: id
    });
    return `[图片:${id}]`;
  });
  // 2. 提取 Markdown 图片标识，并将本地绝对路径收敛为图片标识。
  text = text.replace(MD_IMAGE_RE, (full, alt, target) => {
    if (/^\[图片:/.test(target)) return full;
    const id = extractImageId(target, alt);
    pushAttachment(attachments, seen, { kind: 'image', name: id, ref: id });
    return isLocalPath(target) ? `![${alt}]([图片:${id}])` : full;
  });
  // 3. 提取 HTML <img> 标签图片标识。
  text = text.replace(HTML_IMG_RE, (full, src1, src2) => {
    const target = src1 || src2 || '';
    if (!target || /^\[图片:/.test(target)) return full;
    const id = extractImageId(target);
    pushAttachment(attachments, seen, { kind: 'image', name: id, ref: id });
    return isLocalPath(target) ? `[图片:${id}]` : full;
  });

  const originalChars = text.length;
  let contentTruncated = false;
  if (originalChars > maxContentChars) {
    text = text.slice(0, maxContentChars);
    contentTruncated = true;
  }
  return { content: text, contentTruncated, originalChars };
}

function extractUserMessage(stepPayload, maxContentChars) {
  const top = parseProtoEntries(stepPayload);
  const f19Entry = top.find(([fn, wt]) => fn === 19 && wt === 2);
  if (!f19Entry) return null;
  const sub = parseProtoEntries(f19Entry[2]);
  let rawText = '';
  const textParts = [];
  const attachments = [];
  const seen = new Set();

  for (const [fn, wt, val] of sub) {
    if (wt !== 2) continue;
    if (fn === 2 && !rawText) {
      rawText = decodeUtf8(val);
    } else if (fn === 3) {
      const part = decodeUtf8(parseProto(val).get(1));
      if (part) textParts.push(part);
    } else if (fn === 9) {
      // 仅提取附件元数据（MIME、文件名、路径标识），严禁读取 field(6) 二进制数据。
      const media = parseProto(val);
      const mime = cleanShort(decodeUtf8(media.get(1)), 128);
      const rawName = decodeUtf8(media.get(4));
      const rawUri = decodeUtf8(media.get(5)) || decodeUtf8(media.get(25));
      const name = safeBaseName(rawName) || safeBaseName(rawUri);
      const uriBase = safeBaseName(rawUri);
      if (isImageMimeOrName(mime, name || uriBase)) {
        const ref = uriBase || name || 'image';
        pushAttachment(attachments, seen, { kind: 'image', name: name || ref, mime, ref });
      } else {
        pushAttachment(attachments, seen, { kind: 'file', name: name || uriBase || 'file', mime });
      }
    } else if (fn === 7) {
      // 引用/附加的本地文件 URI，仅保留文件名。
      const refProto = parseProto(val);
      const uri = decodeUtf8(refProto.get(1));
      const name = safeBaseName(uri);
      if (name) {
        if (isImageMimeOrName('', name)) {
          pushAttachment(attachments, seen, { kind: 'image', name, ref: name });
        } else {
          pushAttachment(attachments, seen, { kind: 'file', name });
        }
      }
    }
  }

  const chosenText = rawText || textParts.join('');
  const { content, contentTruncated, originalChars } = sanitizeChatContent(
    chosenText,
    attachments,
    seen,
    maxContentChars
  );
  if (!content.trim() && attachments.length === 0) return null;
  return { role: 'user', content, contentTruncated, originalChars, attachments };
}

function extractToolImageRefs(stepPayload) {
  if (!stepPayload || !stepPayload.length) return [];
  const rawBuf = Buffer.from(stepPayload);
  const latin = rawBuf.toString('latin1');
  if (!IMAGE_GEN_HINT_RE.test(latin)) return [];
  const utf8Text = rawBuf.toString('utf8');
  const refs = [];
  const seen = new Set();
  for (const match of utf8Text.matchAll(IMAGE_PATH_IN_TOOL_RE)) {
    const id = safeBaseName(match[0]);
    if (id && !seen.has(id)) {
      seen.add(id);
      refs.push({ kind: 'image', name: id, ref: id });
    }
  }
  return refs;
}

function extractAssistantMessage(stepPayload, pendingToolImages, maxContentChars) {
  const top = parseProtoEntries(stepPayload);
  const f20Entry = top.find(([fn, wt]) => fn === 20 && wt === 2);
  if (!f20Entry) return null;
  const sub = parseProto(f20Entry[2]);
  // 仅取回复正文（field 1 兜底 field 8），忽略思考过程（field 3）与工具调用明细（field 7）。
  const rawText = decodeUtf8(sub.get(1)) || decodeUtf8(sub.get(8));
  const attachments = [];
  const seen = new Set();
  for (const img of pendingToolImages) {
    pushAttachment(attachments, seen, img);
  }
  const { content, contentTruncated, originalChars } = sanitizeChatContent(
    rawText,
    attachments,
    seen,
    maxContentChars
  );
  if (!content.trim() && attachments.length === 0) return null;
  return { role: 'assistant', content, contentTruncated, originalChars, attachments };
}

function extractWorkspaceName(metaBuf) {
  if (!metaBuf || !metaBuf.length) return '';
  const meta = parseProto(metaBuf);
  const candidates = [meta.get(7), meta.get(1)];
  for (const buf of candidates) {
    if (!(buf instanceof Uint8Array) || !buf.length) continue;
    const text = decodeUtf8(buf);
    if (!text) continue;
    const uriMatch = text.match(/file:\/\/[^\s\x00-\x1f]+/i);
    const name = safeBaseName(uriMatch ? uriMatch[0] : text);
    if (name) return cleanShort(name, 120);
  }
  return '';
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
      const sig = ['c1', stat.ino, stat.size, stat.mtimeMs, wal?.size ?? 0, wal?.mtimeMs ?? 0].join(':');
      if (!files.has(id) || mtimeMs > files.get(id).mtimeMs) {
        files.set(id, { id, file, source, sig, mtimeMs });
      }
    }
  }
  return files;
}

function cutoff(refs, present) {
  return refs.reduce((max, [id, idx]) => (present.has(id) ? Math.max(max, idx) : max), -1);
}

function messageHash(msg) {
  return createHash('sha256')
    .update(JSON.stringify([
      msg.role,
      msg.createdAtMs,
      msg.content,
      msg.contentTruncated,
      msg.originalChars,
      msg.attachments,
      msg.model
    ]))
    .digest('hex')
    .slice(0, 12);
}

function readConversation(db, info, allPresentIds, excludeRanges, maxContentChars) {
  db.exec('BEGIN');
  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name)
  );
  const refs = [];
  if (tables.has('parent_references')) {
    for (const { data } of db.prepare('SELECT data FROM parent_references').all()) {
      const ref = parseProto(data);
      const parent = ref.get(6);
      if (!(parent instanceof Uint8Array)) continue;
      const uuid = Buffer.from(parent).toString().trim().toLowerCase();
      const idx = ref.get(2) ?? 0;
      if (uuid !== info.id && databaseName.test(uuid + '.db') && Number.isSafeInteger(idx) && idx >= 0) {
        refs.push([uuid, idx]);
      }
    }
  }
  const dedupCutoffStepIdx = cutoff(refs, allPresentIds);

  let createdAtMs = 0;
  let workspaceName = '';
  if (tables.has('trajectory_metadata_blob')) {
    const meta = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get()?.data;
    if (meta) {
      const ts = parseProto(parseProto(meta).get(2) || []);
      const candidate = ts.get(1) * 1000 + Math.floor((ts.get(2) ?? 0) / 1e6);
      if (validTime(candidate)) createdAtMs = candidate;
      workspaceName = extractWorkspaceName(meta);
    }
  }

  const stepModels = new Map();
  if (tables.has('gen_metadata')) {
    for (const row of db.prepare('SELECT data FROM gen_metadata').all()) {
      const p = parseGenMetadataRow(row);
      const model = cleanShort(p.modelIdRaw || p.modelName || p.plannerModelRaw, 128);
      if (p.maxStepIdx >= 0 && model) stepModels.set(p.maxStepIdx, model);
    }
  }

  const messages = [];
  if (tables.has('steps')) {
    const stepCols = new Set(db.prepare('PRAGMA table_info(steps)').all().map(c => c.name));
    if (stepCols.has('step_type') && stepCols.has('step_payload')) {
      const rows = db
        .prepare('SELECT idx, step_type, metadata, step_payload FROM steps WHERE idx > ? AND step_type IN (14, 15, 132) ORDER BY idx ASC')
        .all(dedupCutoffStepIdx);
      let pendingToolImages = [];
      for (const r of rows) {
        if (r.step_type === 132) {
          const toolImgs = extractToolImageRefs(r.step_payload);
          if (toolImgs.length) pendingToolImages.push(...toolImgs);
          continue;
        }
        const rawMs = extractStepStartMs(r.metadata);
        const tsMs = validTime(rawMs)
          ? rawMs
          : validTime(createdAtMs)
          ? createdAtMs
          : Math.round(info.mtimeMs);
        if (!validTime(tsMs)) continue;
        if (excludeRanges.some(([start, end]) => tsMs >= start && tsMs <= end)) {
          pendingToolImages = [];
          continue;
        }
        if (r.step_type === 14) {
          pendingToolImages = [];
          const parsed = extractUserMessage(r.step_payload, maxContentChars);
          if (!parsed) continue;
          messages.push({
            source: info.source,
            conversationId: info.id,
            stepIdx: r.idx,
            role: 'user',
            createdAtMs: tsMs,
            content: parsed.content,
            contentTruncated: parsed.contentTruncated,
            originalChars: parsed.originalChars,
            attachments: parsed.attachments,
            model: ''
          });
        } else if (r.step_type === 15) {
          const parsed = extractAssistantMessage(r.step_payload, pendingToolImages, maxContentChars);
          if (!parsed) continue;
          pendingToolImages = [];
          messages.push({
            source: info.source,
            conversationId: info.id,
            stepIdx: r.idx,
            role: 'assistant',
            createdAtMs: tsMs,
            content: parsed.content,
            contentTruncated: parsed.contentTruncated,
            originalChars: parsed.originalChars,
            attachments: parsed.attachments,
            model: stepModels.get(r.idx) || ''
          });
        }
      }
    }
  }

  let updatedAtMs = Math.round(info.mtimeMs);
  for (const m of messages) {
    if (m.createdAtMs > updatedAtMs) updatedAtMs = m.createdAtMs;
    if (!createdAtMs || m.createdAtMs < createdAtMs) createdAtMs = m.createdAtMs;
  }

  return {
    refs,
    dedupCutoffStepIdx,
    conversation: {
      source: info.source,
      conversationId: info.id,
      workspaceName,
      createdAtMs: validTime(createdAtMs) ? Math.round(createdAtMs) : 0,
      updatedAtMs: validTime(updatedAtMs) ? Math.round(updatedAtMs) : 0
    },
    messages
  };
}

export function createFamilyChatScanner({
  DatabaseSync = SQLite,
  sources = defaultSources,
  stateFile = path.join(base, 'antigravity/cache/workbench-theme/family-chat-sync-state.json')
} = {}) {
  if (!sources.length || sources.some(s => !defaultSources.some(d => d.source === s.source) || !s.dir)) {
    throw new Error('Invalid family chat sources');
  }
  let state;

  function loadState() {
    if (state) return state;
    try {
      const parsed = stateFile ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
      state = parsed && parsed.version === 1 && parsed.files && typeof parsed.files === 'object'
        ? parsed
        : { version: 1, files: {} };
    } catch (err) {
      if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
      state = { version: 1, files: {} };
    }
    return state;
  }

  function persistState() {
    if (stateFile && state) writePrivateJson(stateFile, state);
  }

  async function collectBatches({
    excludeRanges = [],
    maxBatches = 8,
    maxMessagesPerBatch = 100,
    maxBatchBytes = 160000,
    maxContentChars = 30000,
    signal
  } = {}) {
    const store = loadState();
    const files = inventory(sources);
    const allPresentIds = new Set(files.keys());

    // 清理已不存在的旧文件游标，控制状态文件体积。
    let stateDirty = false;
    const activePaths = new Set([...files.values()].map(f => f.file));
    for (const cachedPath of Object.keys(store.files)) {
      if (!activePaths.has(cachedPath)) {
        delete store.files[cachedPath];
        stateDirty = true;
      }
    }

    // 优先同步最新修改的会话，保证实时对话快速落库同时稳步回传全量历史。
    const ordered = [...files.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
    const batches = [];
    let currentConvs = new Map();
    let currentMsgs = [];
    let currentCommits = [];
    let currentBytes = 64;
    let hasMore = false;

    function flushBatch() {
      if (!currentMsgs.length) return;
      batches.push({
        conversations: [...currentConvs.values()],
        messages: currentMsgs,
        commits: currentCommits
      });
      currentConvs = new Map();
      currentMsgs = [];
      currentCommits = [];
      currentBytes = 64;
    }

    for (let i = 0; i < ordered.length; i++) {
      const info = ordered[i];
      const cached = store.files[info.file];
      const expectedCutoff = cached?.refs ? cutoff(cached.refs, allPresentIds) : null;
      if (
        cached &&
        cached.sig === info.sig &&
        cached.source === info.source &&
        cached.complete === true &&
        cached.dedupCutoffStepIdx === expectedCutoff
      ) {
        continue;
      }

      if (batches.length >= maxBatches) {
        hasMore = true;
        break;
      }

      await yieldToDaemon();
      signal?.throwIfAborted();

      let db;
      let parsed;
      try {
        db = new DatabaseSync(info.file, { readOnly: true });
        parsed = readConversation(db, info, allPresentIds, excludeRanges, maxContentChars);
      } catch (err) {
        if (err.code === 'ERR_SQLITE_ERROR') continue;
        throw err;
      } finally {
        db?.close();
      }

      const prevSteps =
        cached && cached.source === info.source && cached.dedupCutoffStepIdx === parsed.dedupCutoffStepIdx
          ? cached.syncedSteps || {}
          : {};
      const pending = [];
      for (const msg of parsed.messages) {
        const hash = messageHash(msg);
        if (prevSteps[String(msg.stepIdx)] !== hash) {
          pending.push({ msg, hash });
        }
      }

      if (!pending.length) {
        store.files[info.file] = {
          sig: info.sig,
          source: info.source,
          id: info.id,
          refs: parsed.refs,
          dedupCutoffStepIdx: parsed.dedupCutoffStepIdx,
          syncedSteps: prevSteps,
          complete: true
        };
        stateDirty = true;
        continue;
      }

      const convKey = info.source + ':' + info.id;
      const convBytes = Buffer.byteLength(JSON.stringify(parsed.conversation)) + 4;
      const singleMsgLimit = Math.max(4096, maxBatchBytes - convBytes - 512);

      for (let j = 0; j < pending.length; j++) {
        const { msg, hash } = pending[j];
        let msgBytes = Buffer.byteLength(JSON.stringify(msg)) + 4;
        if (msgBytes > singleMsgLimit && msg.content.length > 0) {
          let lo = 0;
          let hi = msg.content.length;
          while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            const probe = { ...msg, content: msg.content.slice(0, mid), contentTruncated: true };
            if (Buffer.byteLength(JSON.stringify(probe)) + 4 <= singleMsgLimit) lo = mid;
            else hi = mid - 1;
          }
          msg.content = msg.content.slice(0, lo);
          msg.contentTruncated = true;
          msgBytes = Buffer.byteLength(JSON.stringify(msg)) + 4;
        }
        const addConvBytes = currentConvs.has(convKey) ? 0 : convBytes;
        const wouldExceed =
          currentMsgs.length >= maxMessagesPerBatch ||
          (currentMsgs.length > 0 && currentBytes + addConvBytes + msgBytes > maxBatchBytes);

        if (wouldExceed) {
          flushBatch();
          if (batches.length >= maxBatches) {
            hasMore = true;
            break;
          }
        }

        if (!currentConvs.has(convKey)) {
          currentConvs.set(convKey, parsed.conversation);
          currentBytes += convBytes;
        }
        currentMsgs.push(msg);
        currentBytes += msgBytes;
        currentCommits.push({
          file: info.file,
          sig: info.sig,
          source: info.source,
          id: info.id,
          refs: parsed.refs,
          dedupCutoffStepIdx: parsed.dedupCutoffStepIdx,
          stepIdx: String(msg.stepIdx),
          hash,
          isFileLast: j === pending.length - 1
        });
      }

      if (hasMore) break;
    }

    if (batches.length < maxBatches) {
      flushBatch();
    } else if (currentMsgs.length) {
      hasMore = true;
    }

    if (stateDirty) persistState();
    return { batches, hasMore };
  }

  function markBatchUploaded(batch) {
    if (!batch || !Array.isArray(batch.commits) || !batch.commits.length) return;
    const store = loadState();
    for (const c of batch.commits) {
      const existing = store.files[c.file];
      const syncedSteps =
        existing && existing.source === c.source && existing.dedupCutoffStepIdx === c.dedupCutoffStepIdx
          ? { ...(existing.syncedSteps || {}) }
          : {};
      syncedSteps[c.stepIdx] = c.hash;
      store.files[c.file] = {
        sig: c.sig,
        source: c.source,
        id: c.id,
        refs: c.refs,
        dedupCutoffStepIdx: c.dedupCutoffStepIdx,
        syncedSteps,
        complete: c.isFileLast ? true : Boolean(existing?.complete && existing?.sig === c.sig)
      };
    }
    persistState();
  }

  return { collectBatches, markBatchUploaded, sources: [...new Set(sources.map(s => s.source))] };
}
