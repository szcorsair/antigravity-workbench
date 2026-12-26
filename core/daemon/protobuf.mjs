/**
 * core/daemon/protobuf.mjs — Zero-Dependency Wire Protobuf & Step Metadata Parser
 */
export function parseProtoEntries(buf) {
  let i = 0;
  const out = [];
  if (!buf || typeof buf.length !== 'number') return out;
  while (i < buf.length) {
    let tag = 0;
    let shift = 0;
    while (i < buf.length) {
      const b = buf[i++];
      tag |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
    }
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn <= 0 || fn > 10000) break;
    if (wt === 0) {
      let val = 0;
      let s = 0;
      while (i < buf.length) {
        const b = buf[i++];
        val += (b & 0x7f) * Math.pow(2, s);
        if (!(b & 0x80)) break;
        s += 7;
      }
      out.push([fn, wt, val]);
    } else if (wt === 2) {
      let len = 0;
      let s = 0;
      while (i < buf.length) {
        const b = buf[i++];
        len |= (b & 0x7f) << s;
        if (!(b & 0x80)) break;
        s += 7;
      }
      if (len < 0 || i + len > buf.length) break;
      out.push([fn, wt, buf.subarray(i, i + len)]);
      i += len;
    } else if (wt === 1) {
      if (i + 8 > buf.length) break;
      out.push([fn, wt, buf.subarray(i, i + 8)]);
      i += 8;
    } else if (wt === 5) {
      if (i + 4 > buf.length) break;
      out.push([fn, wt, buf.subarray(i, i + 4)]);
      i += 4;
    } else {
      break;
    }
  }
  return out;
}

export function parseProto(buf) {
  const out = new Map();
  for (const [fn, , val] of parseProtoEntries(buf)) {
    out.set(fn, val);
  }
  return out;
}

export function extractMaxStepIdx(raw) {
  if (typeof raw === 'number') return raw >= 0 ? raw : -1;
  if (!raw || typeof raw.length !== 'number' || raw.length === 0) return -1;
  let i = 0;
  let maxVal = -1;
  while (i < raw.length) {
    let val = 0;
    let s = 0;
    while (i < raw.length) {
      const b = raw[i++];
      val += (b & 0x7f) * Math.pow(2, s);
      if (!(b & 0x80)) break;
      s += 7;
    }
    if (val > maxVal) maxVal = val;
  }
  return maxVal;
}

export function formatDisplayModelName(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s
    .replace(/\(\s*(?:x[\s_-]*high|extra[\s_-]*high)\s*\)/gi, '(Extra High)')
    .replace(/\bx[\s_-]*high\b/gi, 'Extra High');
}

export function parseGenMetadataRow(r) {
  const top = parseProto(r.data);
  const chat = top.has(1) ? parseProto(top.get(1)) : new Map();
  const usage = chat.has(4) ? parseProto(chat.get(4)) : new Map();
  const chatStart = chat.has(9) ? parseProto(chat.get(9)) : new Map();
  const ctxMeta = chatStart.has(10) ? parseProto(chatStart.get(10)) : new Map();
  const ttftMap = chat.has(11) ? parseProto(chat.get(11)) : new Map();
  const streamMap = chat.has(12) ? parseProto(chat.get(12)) : new Map();
  const planner = top.has(3) ? parseProto(top.get(3)) : new Map();

  const inTok = usage.get(2) || 0;
  const outTok = usage.get(3) || 0;
  const cacheWrite = usage.get(4) || 0;
  const cacheRead = usage.get(5) || 0;
  const estimatedCtxUsed = ctxMeta.has(1) ? ctxMeta.get(1) : null;
  const maxCtx = ctxMeta.get(4) || 0;
  const maxStepIdx = extractMaxStepIdx(top.get(2));
  const thinkTok = usage.get(9) || 0;
  const respTok = usage.get(10) || 0;
  const hasUsage = [2, 3, 4, 5, 9, 10].some((k) => usage.has(k));
  const hasThinking = usage.has(9);
  const hasResponse = usage.has(10);
  const effectiveOutTok = usage.has(3) ? outTok : thinkTok + respTok;
  const ttft = (ttftMap.get(1) || 0) + (ttftMap.get(2) || 0) / 1e9;
  const stream = (streamMap.get(1) || 0) + (streamMap.get(2) || 0) / 1e9;
  const modelDisplayRaw = chat.has(21) ? Buffer.from(chat.get(21)).toString('utf8').trim() : '';
  const modelIdRaw = chat.has(19) ? Buffer.from(chat.get(19)).toString('utf8').trim() : '';
  const plannerModelRaw = planner.has(28) ? Buffer.from(planner.get(28)).toString('utf8').trim() : '';
  const rawModelName = modelDisplayRaw || modelIdRaw || plannerModelRaw;
  const modelName = formatDisplayModelName(rawModelName);
  const meta17 = chat.has(17) ? parseProto(chat.get(17)) : null;
  const errCode = meta17 && meta17.has(5) ? meta17.get(5) : 0;
  const errMsg = meta17 && meta17.has(3) ? Buffer.from(meta17.get(3)).toString('utf8').trim() : '';

  return {
    idx: r.idx,
    inTok,
    outTok: effectiveOutTok,
    cacheWrite,
    cacheRead,
    ctx: inTok + cacheWrite + cacheRead,
    estimatedCtxUsed,
    maxCtx,
    maxStepIdx,
    modelName,
    modelDisplayRaw,
    modelIdRaw,
    plannerModelRaw,
    thinkTok,
    respTok,
    hasUsage,
    hasThinking,
    hasResponse,
    ttft,
    stream,
    totDur: ttft + stream,
    errCode,
    errMsg
  };
}

export function parseCheckpointStepInfo(row) {
  if (!row) return null;
  let cpMetaIdx = -1;
  if (row.metadata) {
    const meta = parseProto(row.metadata);
    const stepInfo = meta.has(20) ? parseProto(meta.get(20)) : null;
    const rawMIdx = stepInfo && stepInfo.get(3);
    if (typeof rawMIdx === 'number') {
      cpMetaIdx = rawMIdx;
    }
  }
  let summaryBytes = 0;
  if (row.step_payload) {
    const top = parseProto(row.step_payload);
    const cpBody = top.has(30) ? parseProto(top.get(30)) : null;
    const summaryBuf = cpBody && cpBody.get(5);
    if (summaryBuf && typeof summaryBuf.length === 'number') {
      summaryBytes = summaryBuf.length;
    }
  }
  return {
    idx: row.idx,
    status: row.status,
    cpMetaIdx,
    summaryBytes
  };
}

export function extractStepTimestampParts(metaBuf, fieldNum = 1) {
  if (!metaBuf) return { sec: 0, nanos: 0 };
  const meta = parseProto(metaBuf);
  const ts = meta.has(fieldNum) ? parseProto(meta.get(fieldNum)) : null;
  if (!ts) return { sec: 0, nanos: 0 };
  return { sec: ts.get(1) || 0, nanos: ts.get(2) || 0 };
}

export function extractStepStartMs(metaBuf) {
  const { sec, nanos } = extractStepTimestampParts(metaBuf, 1);
  return sec > 0 ? sec * 1000 + Math.floor(nanos / 1e6) : 0;
}

export function extractStepTimingMs(metaBuf) {
  if (!metaBuf) return { startMs: 0, completedMs: 0 };
  const meta = parseProto(metaBuf);
  const readTs = (fn) => {
    const raw = meta.get(fn);
    if (!raw || typeof raw.length !== 'number') return 0;
    const ts = parseProto(raw);
    const sec = ts.get(1) || 0;
    const nanos = ts.get(2) || 0;
    return sec > 0 ? sec * 1000 + Math.floor(nanos / 1e6) : 0;
  };
  const startMs = readTs(1);
  const completedMs = readTs(8);
  return { startMs, completedMs };
}

export function extractUserStepSig(stepIdx, row) {
  if (stepIdx < 0 || !row) return '';
  const { sec, nanos } = extractStepTimestampParts(row.metadata);
  return `${stepIdx}:${sec}.${nanos}:${row.plen || 0}`;
}

export function isCancelText(msg) {
  return /(\bcontext\s+canceled\b|\bcancell?ed\s+by\s+user\b|\baborted\s+by\s+user\b|\buser\s+cancell?ed\b)/i.test(
    String(msg || '').trim()
  );
}

/**
 * Recursively decode clean UTF-8 leaf strings inside protobuf wire payloads BEFORE descending,
 * avoiding misinterpreted printable ASCII inside error strings as protobuf tags/varints.
 */
export function extractProtoLeafStrings(buf, depth = 0, out = []) {
  if (!buf || !buf.length || depth > 5) return out;
  if (buf.length >= 6) {
    try {
      const dec = new TextDecoder('utf-8', { fatal: true });
      const s = dec.decode(buf).trim();
      if (s && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s) && !/^[0-9a-f-]{32,}(?:-\d+)*$/i.test(s)) {
        out.push(s);
        return out;
      }
    } catch {}
  }
  const fields = parseProto(buf);
  for (const [, val] of fields.entries()) {
    if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
      extractProtoLeafStrings(val, depth + 1, out);
    }
  }
  return out;
}

export function extractStep17Message(row) {
  if (!row) return '';
  const protoStrings = [];
  if (row.step_payload) extractProtoLeafStrings(Buffer.from(row.step_payload), 0, protoStrings);
  if (row.error_details) extractProtoLeafStrings(Buffer.from(row.error_details), 0, protoStrings);
  for (let i = protoStrings.length - 1; i >= 0; i--) {
    if (/(?:API error|request failed|stream|timeout|EOF|tls:|bad record|unavailable|503|429|ECONN|canceled|cancelled)/i.test(protoStrings[i])) {
      return protoStrings[i].slice(0, 200);
    }
  }
  if (protoStrings.length > 0) {
    return protoStrings[protoStrings.length - 1].slice(0, 200);
  }
  const chunks = [];
  if (row.step_payload) chunks.push(Buffer.from(row.step_payload).toString('utf8'));
  if (row.error_details) chunks.push(Buffer.from(row.error_details).toString('utf8'));
  const cleaned = chunks
    .join('\n')
    .replace(/[^\x20-\x7e\u4e00-\u9fff\n]+/g, '\n')
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.length >= 6 && !/^[0-9a-f-]{32,}(?:-\d+)*$/i.test(s));
  for (let i = cleaned.length - 1; i >= 0; i--) {
    if (/(?:API error|request failed|stream|timeout|EOF|tls:|bad record|unavailable|503|429|ECONN)/i.test(cleaned[i])) {
      return cleaned[i].slice(0, 200);
    }
  }
  return cleaned.length > 0 ? cleaned[cleaned.length - 1].slice(0, 200) : '';
}
