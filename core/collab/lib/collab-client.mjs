import { isDeepStrictEqual } from 'node:util';
import { createKeystore, sanitizeError, validCredentials, validPending } from './hw-keystore.mjs';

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
      sensitive.add(pending.claim_token);
      status = 'pending';
    } else status = 'open';
    return state();
  }

  async function request(path, method = 'GET', body, pairingHeaders, binary = false) {
    const business = !pairingHeaders;
    if (business && status !== 'bound') throw invalid();
    device ??= await keystore.deviceInfo();
    const headers = { 'X-Device-Fingerprint':device.fingerprint, ...(pairingHeaders ?? {
      'X-Collab-Key':credentials.collab_key, 'X-Device-Id':credentials.device_id,
      'X-Device-Secret':credentials.device_secret
    }) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(new URL('/api/collab/v1/'+path,base), {
      method, headers, body:JSON.stringify(body), redirect:'error', cache:'no-store', signal:AbortSignal.timeout(15000)
    }).catch(() => { throw invalid(); });
    if (response.status === 403 && business) {
      status = 'revoked';
      onRevoked(state());
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(invalid(),{ status:response.status });
    }
    if (binary) return { buffer:Buffer.from(await response.arrayBuffer()),
      sha256:response.headers.get('X-Content-SHA256'), releaseId:response.headers.get('X-Release-Id') };
    return response.json().catch(() => { throw invalid(); });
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
      return fail('APPLY_UNKNOWN','申请结果未确认，请先联系老板核对，勿连续申请。');
    }
    const { pairing_id, device_id, member_code, claim_token } = data;
    if (data.status !== 'pending' || ![pairing_id,device_id,member_code,claim_token].every(valid)) throw invalid();
    sensitive.add(claim_token);
    const entry = { pairing_id, device_id, member_code, claim_token, mode, explicitFallbackConsent:!tpmAvailable };
    try {
      await keystore.savePendingPairing(entry,entry);
      if (!isDeepStrictEqual(await keystore.loadPendingPairing(),entry)) throw invalid();
    } catch {
      return fail('PENDING_STORE_FAILED','申请已提交但暂存失败，请老板作废申请并检查密钥库后重新配对。');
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
      return { ...fail('PAIRING_ENDED',status === 'claimed' ? '已领取但本机未保存，请老板停用原设备并重新配对。'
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
      catch { return fail('CLAIM_UNKNOWN','领取结果未知，请先查询状态并联系老板核对，勿重复领取。'); }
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
    return request('rules/'+file+'?version='+version,'GET',undefined,undefined,file === 'bundle.tar.gz');
  }
  function task(id) {
    if (!valid(id) || !/^[\w-]+$/.test(id)) throw invalid();
    return 'tasks/'+id;
  }
  function listTasks(filters = {}) {
    const query = new URLSearchParams();
    for (const key of ['status','entry_kind','owner_code','limit'])
      if (filters[key] !== undefined) query.set(key,filters[key]);
    return request('tasks'+(query.size ? '?'+query : ''));
  }
  function safeConversationId(id) {
    if (!valid(id) || [...sensitive].some(secret => id.includes(secret))) return false;
    return /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id) || (/^[\w-]+$/.test(id) && !isSensitive(id));
  }
  return { state, safeText, safeConversationId, restore, resetPairing, applyPairing, pollPairing, claimPairing,
    detectKeystore:keystore.detectKeystoreCapability, me:() => request('me'),
    getRulesManifest:v => rules('manifest',v), getRulesBundle:v => rules('bundle.tar.gz',v),
    listTasks, checkDuplicate:body => request('tasks/check-duplicate','POST',body),
    createTask:body => request('tasks','POST',body), getTask:id => request(task(id)),
    updateTask:(id,body) => request(task(id),'PATCH',body),
    addNote:(id,body) => request(task(id)+'/notes','POST',body),
    archiveTask:(id,body) => request(task(id)+'/archive','POST',body) };
}
