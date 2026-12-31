import { isDeepStrictEqual } from 'node:util';
import { createKeystore, sanitizeError, validCredentials, validPending } from './hw-keystore.mjs';
import { timeout, liveWait, liveModules, diagnosisFields, limits } from './api-policy.mjs';

const hidden = '【已脱敏】';
const field = String.raw`(?:x[-_])?(?:collab[-_]?key|device[-_.]?(?:secret|fingerprint)|claim[-_]?token|pairing[-_]?code|(?:api|access|secret)[-_]?key|(?:dc[-_]live|access|refresh|auth)[-_]?token|password|authorization|(?:set[-_])?cookie|token|secret)`;
const label = '(?:'+field+'|x-(?:device|pairing)-id|proxy-authorization)';
const credential = new RegExp('^'+label+'$','i');
const fieldName = /\b(?:collab_key|device_secret|device_fingerprint|claim_token|pairing_code|x-(?:collab-key|device-secret|device-fingerprint|claim-token|dc-live-token|device-id|pairing-id)|proxy-authorization)\b/gi;
const cookie = /\b(?:set-)?cookie\b["']?\s*[:=]\s*[^\r\n]+/gi;
const assignment = new RegExp(String.raw`["']?\b${label}\b["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:(?:Bearer|Basic|Token)\s+)?[^\s,;，；}]+)`,'gi');
const token = /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:Basic|Token)\s+[A-Za-z0-9._~+/=-]{16,}|sk-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/gi;

// 下载和命中旧缓存时都核对文件头，避免将错误页当成图片。
export function matchesImage(buffer,mime) {
  const head = buffer.toString('latin1',0,12);
  switch (mime) {
    case 'image/jpeg': return head.startsWith('\xff\xd8\xff');
    case 'image/png': return head.startsWith('\x89PNG\r\n\x1a\n');
    case 'image/webp': return head.startsWith('RIFF') && head.slice(8) === 'WEBP';
    case 'image/gif': return head.startsWith('GIF87a') || head.startsWith('GIF89a');
    case 'image/avif': return head.slice(4,8) === 'ftyp';
    default: return false;
  }
}

function check(ok) {
  if (!ok) throw Object.assign(invalid(),{code:'INVALID_ARGUMENT'});
}
const plain = v => v !== null && typeof v === 'object' && [Object.prototype,null].includes(Object.getPrototypeOf(v));
const positive = (v,max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v > 0 && v <= max;
function filteredPath(path,filters,keys) {
  const query = new URLSearchParams();
  for (const key of keys) if (filters[key] !== undefined) query.set(key,filters[key]);
  return path+(query.size ? '?'+query : '');
}
function networkError(err) {
  const error = invalid();
  if (['TimeoutError','AbortError'].includes(err?.name)) error.code = 'CLIENT_TIMEOUT';
  throw error;
}
async function readError(response) {
  const reader = response.body?.getReader();
  if (!reader) return;
  const chunks = [];
  let size = 0;
  try {
    while (size < 65536) {
      const {done,value} = await reader.read();
      if (done) break;
      if (size+value.length > 65536) return;
      chunks.push(value);
      size += value.length;
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch (err) {
    if (!(err instanceof SyntaxError)) networkError(err);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const fail = (code, message) => ({ ok:false, code, message });
const unauthorized = () => fail('UNAUTHORIZED','授权已失效或访问被拒绝，请核对固定 IP 与权限。');
const invalid = () => new Error(sanitizeError());
const terminal = ['claimed','expired','revoked'];
const valid = value => typeof value === 'string' && value.trim().length > 0;

export function createCollabClient({ serverUrl, keystore = createKeystore(), onRevoked = () => {} }) {
  const base = new URL(serverUrl);
  if (!['http:','https:'].includes(base.protocol) || base.username || base.password) throw invalid();
  let credentials, pending, device, status = 'open';
  const sensitive = new Set();
  function isSensitive(text) {
    return [...sensitive].some(secret => text.includes(secret)) ||
      /collab[-_ ]?key|device[-_ ]?secret|claim[-_ ]?token|pairing[-_ ]?code|bearer\s|(?:password|token|secret|api[-_ ]?key)\s*[:=]|(?:^|\D)\d{6}(?!\d)|(?:sk-|ghp_|github_pat_|xox[baprs]-)\S+|[a-z0-9_+/=-]{28,}/i.test(text);
  }
  function safeText(text) {
    if (!valid(text)) throw invalid();
    if (isSensitive(text))
      return '【敏感内容已隐藏】';
    return text;
  }
  function state() {
    const member = credentials ?? pending;
    return { status, bound: status === 'bound', ...(member && { memberCode: safeText(member.member_code) }) };
  }
  async function restore() {
    credentials = await keystore.loadCredentials();
    pending = await keystore.loadPendingPairing();
    if (valid(pending?.claim_token)) sensitive.add(pending.claim_token);
    if (credentials) {
      if (!validCredentials(credentials)) throw invalid();
      if (pending && (pending.device_id !== credentials.device_id || pending.member_code !== credentials.member_code))
        throw invalid();
      sensitive.add(credentials.collab_key);
      sensitive.add(credentials.device_secret);
      if (pending) {
        await keystore.clearPendingPairing();
        pending = null;
      }
      status = 'bound';
    } else if (pending) {
      if (!validPending(pending)) throw invalid();
      status = 'pending';
    } else status = 'open';
    return state();
  }

  function secretForms() {
    const variants = new Set();
    for (const secret of sensitive) {
      if (secret.length < 6) continue;
      const encoded = encodeURIComponent(secret);
      const bytes = Buffer.from(secret);
      for (const form of [secret,encoded,encoded.replaceAll('%20','+'),bytes.toString('base64'),
        bytes.toString('base64url'),bytes.toString('base64').replace(/=+$/,'')]) variants.add(form);
    }
    return [...variants].sort((a,b) => b.length-a.length);
  }
  function sanitizePayload(value) {
    const secrets = secretForms();
    function scrub(text) {
      let result = text;
      for (const secret of secrets) result = result.replaceAll(secret,hidden);
      return result.replace(cookie,hidden).replace(assignment,hidden).replace(token,hidden).replace(fieldName,hidden);
    }
    function clean(v) {
      if (typeof v === 'string') return scrub(v);
      if (typeof v === 'number' && sensitive.has(String(v))) return hidden;
      if (Array.isArray(v)) return v.map(clean);
      if (!v || typeof v !== 'object') return v;
      const out = Object.fromEntries(Object.entries(v).filter(([key]) => !credential.test(key))
        .map(([key,val]) => [scrub(key),clean(val)]));
      // 按列返回的 SQL 结果也要隐藏凭据列对应的值。
      if (Array.isArray(v.columns) && Array.isArray(out.rows)) {
        v.columns.forEach((name,i) => {
          if (typeof name !== 'string' || !credential.test(name)) return;
          out.columns[i] = hidden;
          for (const row of out.rows) if (Array.isArray(row) && i < row.length) row[i] = hidden;
        });
      }
      return out;
    }
    return clean(value);
  }
  async function request(path, method = 'GET', body, pairingHeaders,
    { binary = false, timeoutMs = timeout.ordinary, revokeOn403 = true } = {}) {
    const business = !pairingHeaders;
    if (business && status !== 'bound') throw invalid();
    device ??= await keystore.deviceInfo();
    sensitive.add(device.fingerprint);
    const headers = { 'X-Device-Fingerprint':device.fingerprint, ...(pairingHeaders ?? {
      'X-Collab-Key':credentials.collab_key, 'X-Device-Id':credentials.device_id,
      'X-Device-Secret':credentials.device_secret
    }) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(new URL('/api/collab/v1/'+path,base), {
      method, headers, body:JSON.stringify(body), redirect:'error', cache:'no-store', signal:AbortSignal.timeout(timeoutMs)
    }).catch(networkError);
    if (response.status === 403 && business && revokeOn403) {
      status = 'revoked';
      onRevoked(state());
    }
    if (!response.ok) {
      const err = Object.assign(invalid(),{ status:response.status });
      const data = await readError(response);
      if (typeof data?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(data.code) && sanitizePayload(data.code) === data.code)
        err.serverCode = data.code;
      if (typeof data?.error === 'string') err.serverError = sanitizePayload(data.error).slice(0,200);
      if (Number.isSafeInteger(data?.retry_after_sec) && data.retry_after_sec >= 0 &&
          sanitizePayload(data.retry_after_sec) === data.retry_after_sec) err.retryAfterSec = data.retry_after_sec;
      throw err;
    }
    if (binary) {
      const buffer = Buffer.from(await response.arrayBuffer().catch(networkError));
      if (binary === 'media') {
        // 图片不能改写字节。拒绝将服务端误回显的凭据写入缓存。
        if (secretForms().some(secret => buffer.includes(secret))) throw invalid();
        const contentType = String(response.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
        if (!matchesImage(buffer,contentType)) throw invalid();
        return {buffer,contentType};
      }
      return {buffer,sha256:response.headers.get('X-Content-SHA256'),releaseId:response.headers.get('X-Release-Id')};
    }
    const data = await response.json().catch(networkError);
    return business && !path.startsWith('rules/') ? sanitizePayload(data) : data;
  }
  function readData(path, body, fallback, opts, binary = false) {
    const ms = opts?.timeoutMs ?? fallback;
    check(Number.isFinite(ms));
    return request(path,body === undefined ? 'GET' : 'POST',body,undefined,{
      binary,revokeOn403:false,timeoutMs:Math.min(timeout.max,Math.max(timeout.min,Math.trunc(ms)))
    });
  }
  function getMemory(filters = {}, opts) {
    check(plain(filters));
    const {shop_code,item_id,days,limit} = filters;
    check(shop_code === undefined || (valid(shop_code) && shop_code.length <= limits.shop));
    check(item_id === undefined || positive(item_id));
    check(days === undefined || positive(days,limits.days));
    check(limit === undefined || positive(limit,limits.memory));
    return readData(filteredPath('memory',filters,['shop_code','item_id','days','limit']),undefined,timeout.memory,opts);
  }
  function queryReadonly(body, opts) {
    check(plain(body));
    const {db='main',sql,limit} = body;
    check(['main','chat'].includes(db) && valid(sql) && (limit === undefined || positive(limit,limits.query)));
    return readData('query/readonly',{db,sql,limit},timeout.query,opts);
  }
  function diagnose(body = {}, opts) {
    check(plain(body) && Object.keys(body).every(k => diagnosisFields.includes(k)));
    return readData('diagnose',body,timeout.diagnose,opts);
  }
  function getDiagnose(id, opts) {
    check(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id));
    return readData('diagnose/'+id,undefined,timeout.history,opts);
  }
  function liveQuery(body, opts) {
    check(plain(body) && valid(body.shop) && liveModules.includes(body.module));
    const {timeout_sec:sec = liveWait.default} = body;
    check(positive(sec,liveWait.max) && sec >= liveWait.min);
    const ms = body.shop === 'all' ? Math.max(liveWait.allMinMs,(sec+liveWait.allExtra)*2000)
      : (sec+liveWait.singleExtra)*1000;
    return readData('live/query',body,ms,opts);
  }
  function getMedia(kind, sha256, opts) {
    check(['item','chat'].includes(kind) && typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256));
    return readData('media/'+kind+'/'+sha256,undefined,timeout.media,opts,'media');
  }
  async function applyPairing({ pairingCode, pairing_code = pairingCode, explicitFallbackConsent, apply_note, applyNote = apply_note }) {
    if (credentials || pending) return fail('RESET_REQUIRED','请先重置原绑定或配对申请。');
    if (typeof pairing_code !== 'string' || !/^\d{6}$/.test(pairing_code))
      return fail('INVALID_CODE','请输入六位数字，保留开头的零。');
    const { mode, tpmAvailable } = await keystore.detectKeystoreCapability();
    if (!tpmAvailable && explicitFallbackConsent !== true)
      return fail('FALLBACK_CONSENT_REQUIRED','TPM 不可用，请人工确认是否使用 DPAPI 本机加密。');
    if (mode !== (tpmAvailable ? 'ftpm' : 'dpapi_fallback')) throw invalid();
    device = await keystore.deviceInfo();
    const { hostname, os_info, cpu_model } = device;
    sensitive.add(pairing_code);
    if (applyNote && (typeof applyNote !== 'string' || isSensitive(applyNote)))
      return fail('INVALID_NOTE','申请说明中请勿包含敏感内容。');
    const note = tpmAvailable ? applyNote : '[降级DPAPI本机加密-已人工确认]' + (applyNote ?? '');
    let data;
    try {
      data = await request('pairing/apply','POST',{ pairing_code, hostname, os_info, cpu_model,
        key_store_mode:mode, apply_note:note },{});
    } catch (err) {
      if (err.status === 403) return fail('APPLY_DENIED','停止重试，请核对网络和短码。');
      return fail('APPLY_UNKNOWN','申请结果未确认，请先联系管理员核对，勿连续申请。');
    }
    const { pairing_id, device_id, member_code, claim_token } = data;
    if (data.status !== 'pending' || ![pairing_id,device_id,member_code,claim_token].every(valid)) throw invalid();
    sensitive.add(claim_token);
    const entry = { pairing_id, device_id, member_code, claim_token, mode, explicitFallbackConsent:!tpmAvailable };
    try {
      await keystore.savePendingPairing(entry,entry);
      if (!isDeepStrictEqual(await keystore.loadPendingPairing(),entry)) throw invalid();
    } catch {
      return fail('PENDING_STORE_FAILED','申请已提交但暂存失败，请联系管理员作废申请并检查密钥库后重新配对。');
    }
    pending = entry;
    status = 'pending';
    return { ok:true,...state() };
  }
  const pairingHeaders = () => ({ 'X-Pairing-Id':pending.pairing_id, 'X-Claim-Token':pending.claim_token });
  async function pollPairing() {
    if (!pending) return fail('NO_PENDING','没有待处理的申请。');
    const data = await request('pairing/status','GET',undefined,pairingHeaders());
    if (!['pending','ready',...terminal].includes(data.status)) throw invalid();
    status = data.status;
    if (terminal.includes(status)) {
      pending = null;
      await keystore.clearCredentials();
      await keystore.clearPendingPairing();
      return { ...fail('PAIRING_ENDED',status === 'claimed' ? '已领取但本机未保存，请联系管理员停用原设备并重新配对。'
        : '申请已过期或作废，请重新配对。'), status };
    }
    return { ok:true,...state() };
  }
  let claiming;
  async function claimPairing() {
    if (claiming) return claiming;
    if (status === 'bound' && credentials) return { ok:true,...state() };
    claiming = claimOnce();
    try { return await claiming; }
    finally { claiming = undefined; }
  }
  async function claimOnce() {
    if (!pending) return fail('NO_PENDING','没有待处理的申请。');
    if (status !== 'ready') {
      const check = await pollPairing();
      if (!check.ok || status !== 'ready') return check.ok ? fail('NOT_READY','请等待审批。') : check;
    }
    let record;
    try {
      const data = await request('pairing/claim','POST',undefined,pairingHeaders());
      const { device_id, member_code, collab_key, device_secret } = data;
      if (device_id !== pending.device_id || member_code !== pending.member_code ||
          !valid(collab_key) || !valid(device_secret)) throw invalid();
      sensitive.add(collab_key);
      sensitive.add(device_secret);
      record = { device_id, member_code, collab_key, device_secret };
      await keystore.saveCredentials(record,pending);
      if (!isDeepStrictEqual(await keystore.loadCredentials(),record)) throw invalid();
    } catch {
      status = 'pending';
      let result;
      try { result = await pollPairing(); }
      catch { return fail('CLAIM_UNKNOWN','领取结果未知，请先查询状态并联系管理员核对，勿重复领取。'); }
      return result.ok ? fail('CLAIM_FAILED','领取未完成，请核对审批、网络与密钥库。') : result;
    }
    credentials = record;
    pending = null;
    status = 'stored';
    try { await keystore.clearPendingPairing(); }
    catch { return fail('CLEANUP_FAILED','凭据已保存，暂存清理失败，请检查密钥库并重启，勿重新领取。'); }
    status = 'bound';
    try { await request('me'); }
    catch { return status === 'revoked' ? unauthorized() : fail('CHECK_FAILED','已安全保存，请恢复网络后刷新，勿重新领取。'); }
    return { ok:true,...state() };
  }
  async function resetPairing() {
    await keystore.clearCredentials();
    await keystore.clearPendingPairing();
    credentials = pending = null;
    status = 'open';
    return { ok:true,...state() };
  }
  function rules(file, version = 'current') {
    if (!['current','previous'].includes(version)) throw invalid();
    return request('rules/'+file+'?version='+version,'GET',undefined,undefined,{binary:file === 'bundle.tar.gz'});
  }
  function task(id) {
    if (!valid(id) || !/^[\w-]+$/.test(id)) throw invalid();
    return 'tasks/'+id;
  }
  function listTasks(filters = {}) {
    return request(filteredPath('tasks',filters,['status','entry_kind','owner_code','shop_code','item_id','q','include_archived','limit']));
  }
  function writeTask(path,method,body) {
    return request(path,method,body,undefined,{revokeOn403:false});
  }
  function safeConversationId(id) {
    if (!valid(id) || [...sensitive].some(secret => id.includes(secret))) return false;
    return /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id) || (/^[\w-]+$/.test(id) && !isSensitive(id));
  }
  return { sanitizePayload, getMemory, queryReadonly, diagnose, getDiagnose, liveQuery, getMedia,
    state, safeText, safeConversationId, restore, resetPairing, applyPairing, pollPairing, claimPairing,
    detectKeystore:keystore.detectKeystoreCapability, me:() => request('me'),
    getRulesManifest:v => rules('manifest',v), getRulesBundle:v => rules('bundle.tar.gz',v),
    listTasks, checkDuplicate:body => request('tasks/check-duplicate','POST',body),
    createTask:body => writeTask('tasks','POST',body), getTask:id => request(task(id)),
    updateTask:(id,body) => writeTask(task(id),'PATCH',body),
    addNote:(id,body) => writeTask(task(id)+'/notes','POST',body),
    archiveTask:(id,body) => writeTask(task(id)+'/archive','POST',body) };
}
