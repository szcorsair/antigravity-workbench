import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { defaults, hostName, rules, verifyAdminPassword } from './config.mjs';
import { devices, members, prune, settings, transaction, upsertUsage } from './db.mjs';
import { computeWeightedTokens, cycleMs, effectiveRowCostUsd, pools, resolvePoolKey, tolerance } from './analytics.mjs';
import { overview, recordSnapshot } from './ledger.mjs';
import { page } from './ui.mjs';

const hour = 3600000;
const MAX_LIMIT_KEYS = rules.限流键数上限;
const windowMs = rules.限流窗口分钟 * 60000;
const sha = value => createHash('sha256').update(value).digest();
const sources = ['desktop','ide','cli'];
const identifier = s => typeof s === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(s);
const string = s => typeof s === 'string' && s.trim() && s.length <= 256;
const email = s => string(s) && /^[^@\s]+@[^@\s]+$/.test(s) ? s.trim().toLowerCase() : null;
const bool = x => typeof x === 'boolean';
const count = x => Number.isSafeInteger(x) && x >= 0;
const amount = x => Number.isFinite(x) && x >= 0 && x <= Number.MAX_SAFE_INTEGER;
const list = x => Array.isArray(x) && x.length > 0;
class RequestError extends Error {
  constructor(code, body) { super(); this.code = code; this.body = body; }
}
function fail(code, error) { throw new RequestError(code, {ok:false,error}); }
function check(valid) { if (!valid) fail(400,'invalid_request'); }
function only(obj, fields) {
  check(obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(k => fields.includes(k)));
}
function deny(status = 'denied') { throw new RequestError(403,{ok:false,status}); }

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > rules.请求体上限字节) fail(413,'too_large');
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch (error) { if (error instanceof SyntaxError) fail(400,'invalid_json'); throw error; }
}

function minimal(d, status = 'approved') {
  const primary = d?.is_primary || d?.can_report_quota;
  const bindMode = !d ? 'pending' : d.is_family_dedicated
    ? (primary ? 'family_dedicated_primary' : 'family_dedicated')
    : (primary ? 'quota_primary' : 'shared_device');
  return {ok: status !== 'account_mismatch', status, bindMode, syncIntervalSec: rules.同步间隔秒};
}

function lookup(db,id) {
  return db.prepare(`SELECT d.*,m.email bound_email,m.is_primary FROM devices d JOIN members m ON d.member_id=m.id
    WHERE d.device_id=?`).get(id);
}
function enroll(db,b,ip,country,now) {
  only(b,['deviceId','deviceSecretHash','email','hostname','platform','arch','sources','isFamilyDedicated']);
  check(identifier(b.deviceId) && typeof b.deviceSecretHash === 'string' && /^[a-f0-9]{64}$/.test(b.deviceSecretHash)
    && email(b.email) && [b.hostname,b.platform,b.arch].every(string) && list(b.sources)
    && b.sources.every(s => sources.includes(s)) && (b.isFamilyDedicated === undefined || bool(b.isFamilyDedicated)));
  const member = db.prepare('SELECT id FROM members WHERE email=?').get(email(b.email));
  if (!member) deny();
  const d = lookup(db,b.deviceId);
  if (d?.revoked_at_ms) deny('revoked');
  if (d) {
    if (!timingSafeEqual(Buffer.from(d.secret_hash),Buffer.from(b.deviceSecretHash))) deny();
    return minimal(d);
  }
  db.prepare('DELETE FROM pending_devices WHERE expires_at_ms<=?').run(now);
  const existing = db.prepare('SELECT * FROM pending_devices WHERE device_id=?').get(b.deviceId);
  if (existing) {
    if (existing.member_id !== member.id || !timingSafeEqual(Buffer.from(existing.secret_hash),Buffer.from(b.deviceSecretHash))) deny();
  } else {
    if (db.prepare('SELECT count(*) n FROM pending_devices').get().n >= rules.待批上限) fail(429,'queue_full');
    db.prepare('INSERT INTO pending_devices VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(b.deviceId,b.deviceSecretHash,
      member.id,email(b.email),b.hostname,b.platform,b.arch,JSON.stringify(b.sources),Number(b.isFamilyDedicated ?? false),
      ip,country,now,now+rules.待批有效小时*hour);
  }
  return minimal(null,'pending');
}

const counters = ['inTok','cacheRead','cacheWrite','outTok','thinkTok','calls'];
function validateBucket(b,now) {
  only(b,['source','hourBucket','model','estCostUsd',...counters]);
  check(sources.includes(b.source) && identifier(b.model) && /^[a-z0-9]/i.test(b.model) && resolvePoolKey(b.model)
    && counters.every(k => count(b[k])) && count(computeWeightedTokens(b)) && amount(b.estCostUsd)
    && typeof b.hourBucket === 'string' && /^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(b.hourBucket));
  const ms = Date.parse(b.hourBucket);
  check(ms <= now + rules.允许未来观测分钟*60000 && ms >= now - rules.数据保留天数*24*hour
    && new Date(ms).toISOString() === b.hourBucket.replace('Z','.000Z'));
}
function validateSnapshot(s,now) {
  only(s,['poolKey','remainingPct','resetAtMs','observedAtMs','remaining5hPct','reset5hAtMs']);
  check(pools.includes(s.poolKey) && amount(s.remainingPct) && s.remainingPct <= 100
    && count(s.observedAtMs) && s.observedAtMs <= now + rules.允许未来观测分钟*60000
    && s.observedAtMs >= now - rules.观测有效天数*24*hour
    && (s.remaining5hPct == null || amount(s.remaining5hPct) && s.remaining5hPct <= 100)
    && (s.reset5hAtMs == null || count(s.reset5hAtMs) && s.reset5hAtMs > 0)
    && (s.resetAtMs === null ? s.remainingPct === 100 :
      count(s.resetAtMs) && s.resetAtMs >= s.observedAtMs && s.resetAtMs <= s.observedAtMs + cycleMs + tolerance));
}

function report(db,req,b,quota,ip,country,now,limit) {
  const id = req.headers['x-device-id'];
  const secret = /^Bearer (\S+)$/.exec(req.headers.authorization)?.[1];
  if (!secret || !identifier(id)) deny();
  const d = lookup(db,id);
  if (!d || !timingSafeEqual(sha(secret),Buffer.from(d.secret_hash,'hex'))) deny();
  if (d.revoked_at_ms) deny('revoked');
  limit('device:'+id,now,rules.单设备上报次数);
  only(b,['email',quota ? 'snapshots' : 'buckets']);
  if (b.email !== undefined) check(typeof b.email === 'string');
  if (!d.is_family_dedicated && email(b.email) !== d.bound_email)
    throw new RequestError(403,minimal(d,'account_mismatch'));
  if (b.email !== undefined) check(email(b.email));
  if (quota) {
    if (!d.is_primary && !d.can_report_quota) deny();
    check(list(b.snapshots));
    b.snapshots.forEach(s => validateSnapshot(s,now));
  } else {
    check(list(b.buckets));
    b.buckets.forEach(row => validateBucket(row,now));
  }
  transaction(db, () => {
    if (quota) {
      const config = settings(db);
      for (const s of b.snapshots.sort((a,b) => a.observedAtMs-b.observedAtMs)) recordSnapshot(db,s,id,now,config);
    } else {
      const stmt = db.prepare(upsertUsage);
      for (const row of b.buckets) {
        const estCostUsd = row.estCostUsd === 0
          ? effectiveRowCostUsd({ ...row, costUsd: row.estCostUsd }, Date.parse(row.hourBucket))
          : row.estCostUsd;
        stmt.run(id,row.source,row.hourBucket,row.model,resolvePoolKey(row.model),
          ...counters.map(k => row[k]),estCostUsd,computeWeightedTokens(row),now);
      }
    }
    db.prepare('UPDATE devices SET last_seen_ms=?,last_ip=?,ip_country=? WHERE device_id=?').run(now,ip,country,id);
  });
  return minimal(d);
}

function found(row) { if (!row) fail(404,'not_found'); return row; }
function manage(db,method,path,b,now,url) {
  const ok = {ok:true};
  if (method === 'GET') {
    if (path === 'overview' || path === 'export.csv') {
      const range = url.searchParams.get('range') ?? 'today';
      check(['today','week','30d'].includes(range));
      const source = url.searchParams.get('source') ?? 'all';
      check(source === 'all' || sources.includes(source));
      return {...ok,...overview(db,range,now,source)};
    }
    if (path === 'devices') {
      db.prepare('DELETE FROM pending_devices WHERE expires_at_ms<=?').run(now);
      return {...ok,devices:devices(db),pending:devices(db,true)};
    }
    if (path === 'members') return {...ok,members:members(db)};
    if (path === 'config') {
      const labels = Object.fromEntries(Object.entries(rules.可编辑阈值).map(([k,[label]]) => [k,label]));
      return {...ok,config:settings(db),labels};
    }
  }
  if (path === 'config' && method === 'PATCH') {
    only(b,Object.keys(defaults));
    for (const [key,value] of Object.entries(b)) {
      check(amount(value) && (!key.endsWith('Pct') || value <= 100) && (key !== 'explainTolerance' || value <= 1)
        && (key !== 'usdCnyRate' || value > 0 && value <= 1000));
      db.prepare('INSERT OR REPLACE INTO app_settings VALUES(?,?,?)').run(key,JSON.stringify(value),now);
    }
    return {...ok,config:settings(db)};
  }
  const match = /^members\/(\d+)$/.exec(path);
  if ((method === 'POST' && path === 'members') || (match && ['PATCH','DELETE'].includes(method))) {
    const id = match ? Number(match[1]) : null;
    const old = id === null ? {isPrimary:false,notes:'',quotaLimitPct:null} : found(members(db).find(m => m.id === id));
    if (method === 'DELETE') {
      if (db.prepare('SELECT 1 FROM devices WHERE member_id=?').get(id)) fail(409,'member_has_devices');
      db.prepare('DELETE FROM members WHERE id=?').run(id);
      return ok;
    }
    only(b,['displayName','email','isPrimary','notes','quotaLimitPct']);
    const m = {...old,...b};
    check(m.quotaLimitPct === null || Number.isFinite(m.quotaLimitPct) && m.quotaLimitPct >= 1 && m.quotaLimitPct <= 100);
    const address = email(m.email);
    check(string(m.displayName) && address && bool(m.isPrimary) && typeof m.notes === 'string');
    if (db.prepare('SELECT 1 FROM members WHERE email=? AND id IS NOT ?').get(address,id)) fail(409,'email_exists');
    const values = [m.displayName,address,Number(m.isPrimary),m.notes,m.quotaLimitPct,now];
    if (id === null) {
      const result = db.prepare('INSERT INTO members(display_name,email,is_primary,notes,quota_limit_pct,updated_at_ms,created_at_ms) VALUES(?,?,?,?,?,?,?)')
        .run(...values,now);
      return {...ok,id:result.lastInsertRowid};
    }
    db.prepare('UPDATE members SET display_name=?,email=?,is_primary=?,notes=?,quota_limit_pct=?,updated_at_ms=? WHERE id=?').run(...values,id);
    if (address !== old.email) {
      db.prepare('UPDATE devices SET email=? WHERE member_id=?').run(address,id);
      db.prepare('DELETE FROM pending_devices WHERE member_id=?').run(id);
    }
    return ok;
  }
  const action = /^(pending|devices)\/([^/]+)(?:\/(approve|reject|revoke))?$/.exec(path);
  if (!action) fail(404,'not_found');
  const [,kind,raw,verb] = action;
  const id = decodeURIComponent(raw);
  const pending = kind === 'pending';
  if (pending ? method !== 'POST' || !['approve','reject'].includes(verb)
    : !(method === 'PATCH' && !verb || method === 'POST' && verb === 'revoke')) fail(404,'not_found');
  const d = found(pending ? db.prepare('SELECT * FROM pending_devices WHERE device_id=? AND expires_at_ms>?').get(id,now) : lookup(db,id));
  if (verb === 'reject') {
    db.prepare('DELETE FROM pending_devices WHERE device_id=?').run(id);
    return ok;
  }
  if (verb === 'revoke') {
    db.prepare('UPDATE devices SET revoked_at_ms=? WHERE device_id=?').run(now,id);
    return ok;
  }
  only(b,['memberId','displayLabel','isFamilyDedicated','canReportQuota']);
  const {memberId=d.member_id,displayLabel=d.display_label ?? d.hostname,
    isFamilyDedicated=!!d.is_family_dedicated,canReportQuota=!!d.can_report_quota} = b;
  check(count(memberId) && typeof displayLabel === 'string' && displayLabel.length <= 256 && bool(isFamilyDedicated) && bool(canReportQuota));
  const member = found(db.prepare('SELECT email FROM members WHERE id=?').get(memberId));
  if (pending) {
    db.prepare(`INSERT INTO devices SELECT device_id,secret_hash,?,?,?,hostname,platform,arch,sources_json,
      ?,?,NULL,?,NULL,last_ip,ip_country FROM pending_devices WHERE device_id=?`)
      .run(memberId,member.email,displayLabel,+isFamilyDedicated,+canReportQuota,now,id);
    db.prepare('DELETE FROM pending_devices WHERE device_id=?').run(id);
    return minimal(lookup(db,id));
  }
  db.prepare('UPDATE devices SET member_id=?,email=?,display_label=?,is_family_dedicated=?,can_report_quota=? WHERE device_id=?')
    .run(memberId,member.email,displayLabel,+isFamilyDedicated,+canReportQuota,id);
  return ok;
}

export function createFamilyServer(config, db, options = {}) {
  const { maxLimitKeys = MAX_LIMIT_KEYS } = options;
  if (!count(maxLimitKeys)) throw new RangeError('限流键数上限无效');
  const limits = new Map();
  function pruneLimits(now) {
    for (const [key,times] of limits) if (times.at(-1) <= now-windowMs) limits.delete(key);
  }
  function limit(key, now, max, increment = true) {
    if (!limits.has(key) && limits.size >= maxLimitKeys) {
      pruneLimits(now);
      if (limits.size >= maxLimitKeys) fail(429,'rate_limited');
    }
    const times = (limits.get(key) || []).filter(t => t > now - windowMs);
    if (times.length >= max) fail(429,'rate_limited');
    if (increment) limits.set(key,[...times,now]);
  }

  prune(db,Date.now());
  const timer = setInterval(() => {
    const now = Date.now();
    pruneLimits(now);
    prune(db,now);
  },windowMs).unref();
  const server = createServer(async (req,res) => {
    function send(code, body) {
      res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
      res.end(JSON.stringify(body));
    }
    try {
      const {method,headers} = req;
      const host = hostName(headers.host);
      const admin = host === config.adminHost;
      if (!admin && host !== config.reportHost) fail(404,'not_found');
      const nonce = randomBytes(18).toString('base64');
      if (admin) {
        res.setHeader('X-Frame-Options','DENY');
        res.setHeader('X-Content-Type-Options','nosniff');
        res.setHeader('Referrer-Policy','no-referrer');
        res.setHeader('Content-Security-Policy',`default-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
      }
      const path = req.url.split('?')[0];
      const ip = (config.trustCF && headers['cf-connecting-ip']) || req.socket.remoteAddress;
      const rawCountry = headers['cf-ipcountry'];
      const country = config.trustCF && typeof rawCountry === 'string' && /^[A-Z]{2}$/i.test(rawCountry)
        ? rawCountry.toUpperCase() : null;
      if (method === 'GET' && path === '/api/health') return send(200,{ok:true});
      if (!admin) {
        if (method !== 'POST' || !['/api/enroll','/api/report','/api/quota'].includes(path)) fail(404,'not_found');
        if (path === '/api/enroll') {
          limit('ip:'+ip,Date.now(),rules.单IP登记次数);
          const body = await readJson(req);
          const result = enroll(db,body,ip,country,Date.now());
          return send(result.status === 'pending' ? 202 : 200,result);
        }
        return send(200,report(db,req,await readJson(req),path === '/api/quota',ip,country,Date.now(),limit));
      }
      if (path === '/' && method === 'GET') {
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
        return res.end(page(nonce));
      }
      if (!path.startsWith('/api/admin/')) fail(404,'not_found');
      const route = path.slice('/api/admin/'.length);
      const login = route === 'login' && method === 'POST';
      const token = /(?:^|;\s*)family_session=([a-f0-9]{64})(?:;|$)/.exec(headers.cookie)?.[1];
      const digest = token && sha(token).toString('hex');
      const authenticated = () => digest && db.prepare('SELECT 1 FROM admin_sessions WHERE token_hash=? AND expires_at_ms>?').get(digest,Date.now());
      if (!login && !authenticated()) fail(401,'unauthorized');
      if (method !== 'GET') {
        const origin = headers.origin;
        const same = origin !== undefined ? (origin === 'https://'+headers.host.toLowerCase()
          || config.insecure && origin === 'http://'+headers.host.toLowerCase()) : headers['x-requested-with'] === 'family-admin';
        if (!same) fail(403,'csrf');
      }
      const body = method === 'GET' ? null : await readJson(req);
      const now = Date.now();
      const cookie = (value,seconds) => res.setHeader('Set-Cookie',`family_session=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${seconds}${config.insecure ? '' : '; Secure'}`);
      if (login) {
        only(body,['password']);
        check(typeof body.password === 'string');
        const key = 'login:'+ip;
        limit(key,now,rules.单IP登录失败次数,false);
        if (!verifyAdminPassword(body.password,config.passwordHash)) {
          limit(key,now,rules.单IP登录失败次数);
          fail(401,'invalid_password');
        }
        limits.delete(key);
        const value = randomBytes(32).toString('hex');
        const ttl = rules.会话有效小时 * hour;
        db.prepare('INSERT INTO admin_sessions VALUES(?,?,?,?)').run(sha(value).toString('hex'),now,now+ttl,ip);
        cookie(value,ttl/1000);
        return send(200,{ok:true});
      }
      if (!authenticated()) fail(401,'unauthorized');
      if (route === 'session' && method === 'GET') return send(200,{ok:true,authenticated:true});
      if (route === 'logout' && method === 'POST') {
        db.prepare('DELETE FROM admin_sessions WHERE token_hash=?').run(digest);
        cookie('',0);
        return send(200,{ok:true});
      }
      const run = () => manage(db,method,route,body,now,new URL(req.url,'http://localhost'));
      if (route === 'export.csv' && method === 'GET') {
        const data = run();
        res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Cache-Control':'no-store',
          'Content-Disposition':`attachment; filename="family-${data.range}-${data.source}.csv"`});
        return res.end(exportCsv(data));
      }
      send(200,method === 'GET' ? run() : transaction(db,run));
    } catch (err) {
      if (err instanceof RequestError) send(err.code,err.body);
      else if (err instanceof URIError) send(400,{ok:false,error:'invalid_path'});
      else {
        console.error('请求处理异常',err.code ?? err.name);
        send(500,{ok:false,error:'internal_error'});
      }
    }
  });
  server.once('close',() => clearInterval(timer));
  return server;
}

function exportCsv({members,range,source}) {
  function cell(value) {
    const text = String(value ?? '');
    return '"' + (/^[\s\uFEFF]*[=+@\t\r\n-]/.test(text) ? "'" : '') + text.replaceAll('"','""') + '"';
  }
  const lines = [['范围','来源','成员','邮箱','层级','设备','平台','IP','Tokens','输入','缓存读','缓存写','输出','思考','轮次','参考美元','参考人民币','分摊订阅费(人民币)']];
  for (const m of members) {
    for (const item of [m,...m.devices]) {
      lines.push([range,source,m.displayName,m.maskedEmail,item===m?'成员':'设备',item.label,item.platform,item.maskedIp,
        item.totalTokens,item.inTok,item.cacheRead,item.cacheWrite,item.outTok,item.thinkTok,item.calls,item.costUsd,
        item.costCny != null ? item.costCny.toFixed(4) : '',
        item.planCostCny != null ? Number(item.planCostCny.toFixed(4)) : '']);
    }
  }
  return '\uFEFF'+lines.map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n';
}
