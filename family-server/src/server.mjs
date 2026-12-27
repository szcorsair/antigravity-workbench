import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { defaults, hostName, rules } from './config.mjs';
import { CfAccessError, createCfAccessVerifier } from './cf-access.mjs';
import { devices, members, prune, settings, transaction, upsertUsage } from './db.mjs';
import { computeWeightedTokens, cycleMs, effectiveRowCostUsd, parseModelEffort, pools, ranges, resolvePoolKey, tolerance } from './analytics.mjs';
import { overview, reconcileRecentDrops, recordSnapshot } from './ledger.mjs';
import { page } from './ui.mjs';

const hour = 3600000;
const MAX_LIMIT_KEYS = rules.限流键数上限;
const windowMs = rules.限流窗口分钟 * 60000;
const sha = value => createHash('sha256').update(value).digest();
const sources = ['desktop','ide','cli'];
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const dataImagePattern = /data:image\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]{16,})/gi;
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
function deny(status = 'denied') { throw new RequestError(403,{ok:false,status,collabEnabled:false,collabSyncRules:false}); }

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
  const collabEnabled = status === 'approved' && Boolean(d?.collab_enabled);
  const collabSyncRules = collabEnabled && (d?.collab_sync_rules == null ? true : Boolean(d.collab_sync_rules));
  return {ok: status !== 'account_mismatch', status, bindMode, collabEnabled, collabSyncRules,
    syncIntervalSec: rules.同步间隔秒};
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

function authenticateDevice(db,req,b,now,limit,route) {
  const id = req.headers['x-device-id'];
  const secret = /^Bearer (\S+)$/.exec(req.headers.authorization)?.[1];
  if (!secret || !identifier(id)) deny();
  const d = lookup(db,id);
  if (!d || !timingSafeEqual(sha(secret),Buffer.from(d.secret_hash,'hex'))) deny();
  if (d.revoked_at_ms !== null) deny('revoked');
  if (route === 'organizer') {
    limit('org:'+id,now,rules.单设备分类卡同步次数 ?? 180);
    only(b,['email','ownConfig','ownUpdatedAtMs','ownProjectIds','writes']);
  } else if (route === 'chat') {
    limit('chat:'+id,now,rules.单设备聊天同步次数 ?? 600);
    only(b,['email','conversations','messages']);
  } else {
    limit('device:'+id,now,rules.单设备上报次数);
    only(b,['email',route === 'quota' ? 'snapshots' : 'buckets']);
  }
  if (b.email !== undefined) check(typeof b.email === 'string');
  if (!d.is_family_dedicated && email(b.email) !== d.bound_email)
    throw new RequestError(403,minimal(d,'account_mismatch'));
  if (b.email !== undefined) check(email(b.email));
  return d;
}

const organizerId = id => typeof id === 'string' && /^[a-zA-Z0-9._:~-]{1,200}$/.test(id);
function nativeId(id) {
  check(organizerId(id));
  return !id.startsWith('rc~');
}
function projectIds(ids, max) {
  check(Array.isArray(ids) && ids.length <= max);
  return [...new Set(ids.filter(nativeId))];
}

// 服务端独立部署，只接收分类卡字段，版本以请求外层时间为准。
function cleanOrganizer(raw) {
  only(raw,['categories','hibernatedCategoryIds','viewMode','projectCategory','projectOrder','hibernatedProjectIds',
    'expandedProjectIds','uncategorizedCollapsed','projectNames','updatedAtMs']);
  const {categories=[],hibernatedCategoryIds=[],viewMode='categories',projectCategory={},projectNames={},projectOrder=[],
    hibernatedProjectIds=[],expandedProjectIds=[],uncategorizedCollapsed=false} = raw;
  check(Array.isArray(categories) && categories.length <= 64
    && Array.isArray(hibernatedCategoryIds) && hibernatedCategoryIds.length <= 64
    && bool(uncategorizedCollapsed)
    && ['categories','hibernated','native'].includes(viewMode)
    && (raw.updatedAtMs === undefined || count(raw.updatedAtMs)));
  const seen = new Set();
  const cards = categories.map(item => {
    only(item,['id','name','collapsed']);
    const {id,name,collapsed=false} = item;
    check(organizerId(id) && !seen.has(id) && string(name) && bool(collapsed));
    seen.add(id);
    return {id,name:name.trim().slice(0,48),collapsed};
  });
  const hibCats = [...new Set(hibernatedCategoryIds.filter(id => {
    check(organizerId(id));
    return seen.has(id);
  }))];
  function entries(map) {
    check(map && typeof map === 'object' && !Array.isArray(map) && Object.keys(map).length <= 512);
    return Object.entries(map).filter(([id]) => nativeId(id));
  }
  return {categories:cards,hibernatedCategoryIds:hibCats,viewMode,uncategorizedCollapsed,
    projectCategory:Object.fromEntries(entries(projectCategory).filter(([,cat]) => seen.has(cat))),
    projectNames:Object.fromEntries(entries(projectNames).map(([id,name]) => {
      check(string(name));
      return [id,name.trim().slice(0,120)];
    })),
    projectOrder:projectIds(projectOrder,512),hibernatedProjectIds:projectIds(hibernatedProjectIds,256),
    expandedProjectIds:projectIds(expandedProjectIds,128)};
}

function syncOrganizers(db,req,b,ip,country,now,limit) {
  const d = authenticateDevice(db,req,b,now,limit,'organizer');
  const id = d.device_id;
  const {ownUpdatedAtMs=0,ownProjectIds=[],writes=[]} = b;
  check(count(ownUpdatedAtMs) && Array.isArray(writes) && writes.length <= 8);
  const ids = projectIds(ownProjectIds,Number.MAX_SAFE_INTEGER);
  const own = cleanOrganizer(b.ownConfig === undefined ? {} : b.ownConfig);
  const meaningful = own.categories.length || own.projectOrder.length || own.hibernatedProjectIds.length ||
    Object.keys(own.projectCategory).length || Object.keys(own.projectNames).length;
  return transaction(db,() => {
    const put = db.prepare(`INSERT INTO device_organizers
      (device_id,member_id,config_json,updated_at_ms,updated_by_device_id) VALUES(?,?,?,?,?)
      ON CONFLICT(device_id) DO UPDATE SET config_json=excluded.config_json,
      updated_at_ms=excluded.updated_at_ms,updated_by_device_id=excluded.updated_by_device_id
      WHERE excluded.updated_at_ms > device_organizers.updated_at_ms`);
    if (meaningful || ids.length || ownUpdatedAtMs > 0)
      put.run(id,d.member_id,JSON.stringify(own),ownUpdatedAtMs,id);
    // 项目清单独立刷新，旧版本和空清单都不能抹掉新分类。
    if (ids.length) {
      const json = JSON.stringify(ids);
      db.prepare('UPDATE device_organizers SET project_ids_json=? WHERE device_id=? AND project_ids_json<>?')
        .run(json,id,json);
    }
    for (const write of writes) {
      only(write,['targetDeviceId','config','updatedAtMs']);
      const {targetDeviceId,config,updatedAtMs} = write;
      check(identifier(targetDeviceId) && count(updatedAtMs));
      const target = lookup(db,targetDeviceId);
      if (!target || target.revoked_at_ms !== null || target.member_id !== d.member_id) deny();
      put.run(targetDeviceId,d.member_id,JSON.stringify(cleanOrganizer(config)),updatedAtMs,id);
    }
    db.prepare('UPDATE devices SET last_seen_ms=?,last_ip=?,ip_country=? WHERE device_id=?').run(now,ip,country,id);
    const rows = db.prepare(`SELECT d.device_id deviceId,d.hostname,d.display_label displayLabel,d.platform,
      o.project_ids_json,o.config_json,o.updated_at_ms updatedAtMs,o.updated_by_device_id updatedByDeviceId
      FROM devices d LEFT JOIN device_organizers o ON d.device_id=o.device_id AND d.member_id=o.member_id
      WHERE d.member_id=? AND d.revoked_at_ms IS NULL ORDER BY d.device_id`).all(d.member_id);
    let self = null;
    const peers = [];
    for (const {project_ids_json,config_json,...device} of rows) {
      const row = {...device,updatedAtMs:device.updatedAtMs ?? 0,
        projectIds:JSON.parse(project_ids_json ?? '[]'),config:config_json ? JSON.parse(config_json) : null};
      if (device.deviceId !== id) peers.push(row);
      else if (config_json) self = row;
    }
    const {collabEnabled,collabSyncRules} = minimal(d);
    return {ok:true,status:'approved',collabEnabled,collabSyncRules,selfDeviceId:id,self,peers};
  });
}

function cleanChatAttachment(raw) {
  only(raw,['kind','name','mime','ref']);
  check(['file','image'].includes(raw.kind) && typeof raw.name === 'string' && raw.name.trim().length > 0 && raw.name.length <= 256);
  const item = {kind:raw.kind,name:raw.name.trim()};
  if (raw.mime !== undefined) {
    check(typeof raw.mime === 'string' && raw.mime.length <= 128 && !/[\r\n]/.test(raw.mime));
    if (raw.mime.trim()) item.mime = raw.mime.trim();
  }
  if (raw.ref !== undefined) {
    check(typeof raw.ref === 'string' && raw.ref.length <= 256 && !/^data:/i.test(raw.ref.trim()) && !/[\r\n]/.test(raw.ref));
    if (raw.ref.trim()) item.ref = raw.ref.trim();
  }
  return item;
}

function sanitizeChatMessage(raw, now, maxChars, maxAttachments) {
  only(raw,['source','conversationId','stepIdx','role','createdAtMs','content','contentTruncated','originalChars','attachments','model']);
  const futureLimit = now + rules.允许未来观测分钟 * 60000;
  check(sources.includes(raw.source)
    && typeof raw.conversationId === 'string' && uuidPattern.test(raw.conversationId)
    && count(raw.stepIdx)
    && ['user','assistant'].includes(raw.role)
    && count(raw.createdAtMs) && raw.createdAtMs > 0 && raw.createdAtMs <= futureLimit
    && typeof raw.content === 'string' && raw.content.length <= maxChars
    && (raw.contentTruncated === undefined || bool(raw.contentTruncated))
    && (raw.originalChars === undefined || count(raw.originalChars))
    && (raw.attachments === undefined || (Array.isArray(raw.attachments) && raw.attachments.length <= maxAttachments))
    && (raw.model === undefined || (typeof raw.model === 'string' && raw.model.length <= 128)));
  const attachments = (raw.attachments ?? []).map(cleanChatAttachment);
  const seen = new Set(attachments.map(a => `${a.kind}:${a.ref ?? a.name}`));
  // 服务端二次兜底剥离任何残余 base64 图片数据，确保库内只留图片标识。
  const content = raw.content.replace(dataImagePattern, (_all, subType, payload) => {
    const hash8 = createHash('sha256').update(payload.replace(/\s+/g,'')).digest('hex').slice(0,8);
    const id = 'inline-' + hash8;
    const key = 'image:' + id;
    if (!seen.has(key) && attachments.length < maxAttachments) {
      seen.add(key);
      attachments.push({kind:'image',name:id,mime:'image/'+String(subType).toLowerCase(),ref:id});
    }
    return `[图片:${id}]`;
  });
  return {
    source: raw.source,
    conversationId: raw.conversationId,
    stepIdx: raw.stepIdx,
    role: raw.role,
    createdAtMs: raw.createdAtMs,
    content,
    contentTruncated: raw.contentTruncated ? 1 : 0,
    originalChars: raw.originalChars ?? content.length,
    attachmentsJson: JSON.stringify(attachments),
    model: (raw.model ?? '').trim()
  };
}

function syncChat(db,req,b,ip,country,now,limit) {
  const d = authenticateDevice(db,req,b,now,limit,'chat');
  const id = d.device_id;
  const maxMsgs = rules.聊天单批消息上限 ?? 200;
  const maxChars = rules.聊天单条正文上限字数 ?? 30000;
  const maxAttachments = rules.聊天单条附件上限 ?? 32;
  const futureLimit = now + rules.允许未来观测分钟 * 60000;
  const conversations = b.conversations ?? [];
  const messages = b.messages ?? [];
  check(Array.isArray(conversations) && conversations.length <= maxMsgs
    && Array.isArray(messages) && messages.length <= maxMsgs);
  const cleanConvs = conversations.map(c => {
    only(c,['source','conversationId','workspaceName','createdAtMs','updatedAtMs']);
    check(sources.includes(c.source)
      && typeof c.conversationId === 'string' && uuidPattern.test(c.conversationId)
      && (c.workspaceName === undefined || (typeof c.workspaceName === 'string' && c.workspaceName.length <= 128))
      && (c.createdAtMs === undefined || (count(c.createdAtMs) && c.createdAtMs <= futureLimit))
      && (c.updatedAtMs === undefined || (count(c.updatedAtMs) && c.updatedAtMs <= futureLimit)));
    return {
      source: c.source,
      conversationId: c.conversationId,
      workspaceName: (c.workspaceName ?? '').trim(),
      createdAtMs: c.createdAtMs ?? 0,
      updatedAtMs: c.updatedAtMs ?? 0
    };
  });
  const cleanMsgs = messages.map(m => sanitizeChatMessage(m,now,maxChars,maxAttachments));
  transaction(db,() => {
    const upsertConv = db.prepare(`INSERT INTO chat_conversations
      (device_id,source,conversation_id,member_id,workspace_name,created_at_ms,updated_at_ms)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(device_id,source,conversation_id) DO UPDATE SET
      member_id=excluded.member_id,
      workspace_name=CASE WHEN excluded.workspace_name<>'' THEN excluded.workspace_name ELSE chat_conversations.workspace_name END,
      created_at_ms=CASE WHEN chat_conversations.created_at_ms=0 THEN excluded.created_at_ms
        WHEN excluded.created_at_ms=0 THEN chat_conversations.created_at_ms
        ELSE MIN(chat_conversations.created_at_ms,excluded.created_at_ms) END,
      updated_at_ms=MAX(chat_conversations.updated_at_ms,excluded.updated_at_ms)`);
    const upsertMsg = db.prepare(`INSERT INTO chat_messages
      (device_id,source,conversation_id,step_idx,role,created_at_ms,content,content_truncated,original_chars,attachments_json,model,received_at_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(device_id,source,conversation_id,step_idx) DO UPDATE SET
      role=excluded.role,
      created_at_ms=excluded.created_at_ms,
      content=excluded.content,
      content_truncated=excluded.content_truncated,
      original_chars=excluded.original_chars,
      attachments_json=excluded.attachments_json,
      model=CASE WHEN excluded.model<>'' THEN excluded.model ELSE chat_messages.model END,
      received_at_ms=excluded.received_at_ms`);
    const convSeen = new Set();
    for (const c of cleanConvs) {
      upsertConv.run(id,c.source,c.conversationId,d.member_id,c.workspaceName,c.createdAtMs,c.updatedAtMs);
      convSeen.add(c.source+':'+c.conversationId);
    }
    for (const m of cleanMsgs) {
      const key = m.source+':'+m.conversationId;
      if (!convSeen.has(key)) {
        upsertConv.run(id,m.source,m.conversationId,d.member_id,'',m.createdAtMs,m.createdAtMs);
        convSeen.add(key);
      }
      upsertMsg.run(id,m.source,m.conversationId,m.stepIdx,m.role,m.createdAtMs,m.content,
        m.contentTruncated,m.originalChars,m.attachmentsJson,m.model,now);
    }
    db.prepare('UPDATE devices SET last_seen_ms=?,last_ip=?,ip_country=? WHERE device_id=?').run(now,ip,country,id);
  });
  return {...minimal(d),accepted:cleanMsgs.length,chatSync:true};
}

function stripTrailingEffort(model) {
  const {baseModel, effort} = parseModelEffort(model);
  return effort === 'unspecified' ? null : baseModel;
}

function report(db,req,b,quota,ip,country,now,limit) {
  const d = authenticateDevice(db,req,b,now,limit,quota ? 'quota' : 'report');
  const id = d.device_id;
  if (quota) {
    if (!d.is_primary && !d.can_report_quota) deny();
    check(list(b.snapshots));
    b.snapshots.forEach(s => validateSnapshot(s,now));
  } else {
    check(Array.isArray(b.buckets)); // 允许无近期用量的设备探测档次替换能力。
    b.buckets.forEach(row => validateBucket(row,now));
  }
  transaction(db, () => {
    if (quota) {
      const config = settings(db);
      for (const s of b.snapshots.sort((a,b) => a.observedAtMs-b.observedAtMs)) recordSnapshot(db,s,id,now,config);
    } else {
      const stmt = db.prepare(upsertUsage);
      const poolsSeen = new Set();
      const remove = db.prepare('DELETE FROM usage_hourly WHERE device_id=? AND source=? AND hour_bucket=? AND model=?');
      for (const group of Map.groupBy(b.buckets, row => row.source + ':' + row.hourBucket).values()) {
        const {source,hourBucket} = group[0];
        const replacedBases = new Set(group.map(row => stripTrailingEffort(row.model)).filter(Boolean));
        for (const base of replacedBases) remove.run(id,source,hourBucket,base);
        for (const row of group) {
          const poolKey = resolvePoolKey(row.model);
          const estCostUsd = row.estCostUsd === 0
            ? effectiveRowCostUsd({ ...row, costUsd: row.estCostUsd }, Date.parse(row.hourBucket))
            : row.estCostUsd;
          stmt.run(id,row.source,row.hourBucket,row.model,poolKey,
            ...counters.map(k => row[k]),estCostUsd,computeWeightedTokens(row),now);
          poolsSeen.add(poolKey);
        }
      }
      const config = settings(db);
      for (const poolKey of poolsSeen) reconcileRecentDrops(db, poolKey, id, now, config);
    }
    db.prepare('UPDATE devices SET last_seen_ms=?,last_ip=?,ip_country=? WHERE device_id=?').run(now,ip,country,id);
  });
  return quota ? minimal(d) : {...minimal(d),tierReplace:true};
}

function found(row) { if (!row) fail(404,'not_found'); return row; }
function manage(db,method,path,b,now,url) {
  const ok = {ok:true};
  if (method === 'GET') {
    if (path === 'overview' || path === 'export.csv') {
      const range = url.searchParams.get('range') ?? 'today';
      check(ranges.includes(range));
      const source = url.searchParams.get('source') ?? 'all';
      check(source === 'all' || sources.includes(source));
      const device = url.searchParams.get('device') ?? 'all';
      if (device !== 'all') {
        check(identifier(device));
        found(db.prepare('SELECT 1 FROM devices WHERE device_id=?').get(device));
      }
      return {...ok,...overview(db,range,now,source,device)};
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
  only(b,['memberId','displayLabel','isFamilyDedicated','canReportQuota','collabEnabled','collabSyncRules']);
  const {memberId=d.member_id,displayLabel=d.display_label ?? d.hostname,
    isFamilyDedicated=!!d.is_family_dedicated,canReportQuota=!!d.can_report_quota,collabEnabled=!!d.collab_enabled,
    collabSyncRules=d.collab_sync_rules == null ? true : !!d.collab_sync_rules} = b;
  check(count(memberId) && typeof displayLabel === 'string' && displayLabel.length <= 256 && bool(isFamilyDedicated)
    && bool(canReportQuota) && bool(collabEnabled) && bool(collabSyncRules));
  const member = found(db.prepare('SELECT email FROM members WHERE id=?').get(memberId));
  if (pending) {
    db.prepare(`INSERT INTO devices(device_id,secret_hash,member_id,email,display_label,hostname,platform,arch,
      sources_json,is_family_dedicated,can_report_quota,collab_enabled,collab_sync_rules,approved_at_ms,last_ip,ip_country)
      SELECT device_id,secret_hash,?,?,?,hostname,platform,arch,sources_json,
      ?,?,?,?,?,last_ip,ip_country FROM pending_devices WHERE device_id=?`)
      .run(memberId,member.email,displayLabel,+isFamilyDedicated,+canReportQuota,+collabEnabled,+collabSyncRules,now,id);
    db.prepare('DELETE FROM pending_devices WHERE device_id=?').run(id);
    return minimal(lookup(db,id));
  }
  db.prepare('UPDATE devices SET member_id=?,email=?,display_label=?,is_family_dedicated=?,can_report_quota=?,collab_enabled=?,collab_sync_rules=? WHERE device_id=?')
    .run(memberId,member.email,displayLabel,+isFamilyDedicated,+canReportQuota,+collabEnabled,+collabSyncRules,id);
  db.prepare('UPDATE device_organizers SET member_id=? WHERE device_id=?').run(memberId,id);
  db.prepare('UPDATE chat_conversations SET member_id=? WHERE device_id=?').run(memberId,id);
  return ok;
}

export function createFamilyServer(config, db, options = {}) {
  const { maxLimitKeys = MAX_LIMIT_KEYS } = options;
  if (!count(maxLimitKeys)) throw new RangeError('限流键数上限无效');
  const verifier = createCfAccessVerifier(config, options.cfAccess);
  const limits = new Map();
  function pruneLimits(now) {
    for (const [key,times] of limits) if (times.at(-1) <= now-windowMs) limits.delete(key);
  }
  function limit(key, now, max) {
    if (!limits.has(key) && limits.size >= maxLimitKeys) {
      pruneLimits(now);
      if (limits.size >= maxLimitKeys) fail(429,'rate_limited');
    }
    const times = (limits.get(key) || []).filter(t => t > now - windowMs);
    if (times.length >= max) fail(429,'rate_limited');
    limits.set(key,[...times,now]);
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
        if (method !== 'POST' || !['/api/enroll','/api/report','/api/quota','/api/organizer/sync','/api/chat/sync'].includes(path)) fail(404,'not_found');
        if (path === '/api/enroll') {
          limit('ip:'+ip,Date.now(),rules.单IP登记次数);
          const body = await readJson(req);
          const result = enroll(db,body,ip,country,Date.now());
          return send(result.status === 'pending' ? 202 : 200,result);
        }
        if (path === '/api/organizer/sync')
          return send(200,syncOrganizers(db,req,await readJson(req),ip,country,Date.now(),limit));
        if (path === '/api/chat/sync')
          return send(200,syncChat(db,req,await readJson(req),ip,country,Date.now(),limit));
        return send(200,report(db,req,await readJson(req),path === '/api/quota',ip,country,Date.now(),limit));
      }
      const identity = await verifier.verifyRequest(req);
      if (path === '/' && method === 'GET') {
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
        return res.end(page(nonce));
      }
      if (!path.startsWith('/api/admin/')) fail(404,'not_found');
      const route = path.slice('/api/admin/'.length);
      if (method !== 'GET') {
        const same = headers.origin !== undefined
          ? headers.origin === 'https://'+headers.host.toLowerCase()
          : headers['x-requested-with'] === 'family-admin';
        if (!same) fail(403,'csrf');
      }
      if (route === 'session' && method === 'GET') return send(200,{ok:true,authenticated:true,email:identity.email});
      const body = method === 'GET' ? null : await readJson(req);
      const now = Date.now();
      const run = () => manage(db,method,route,body,now,new URL(req.url,'http://localhost'));
      if (route === 'export.csv' && method === 'GET') {
        const data = run();
        res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Cache-Control':'no-store',
          'Content-Disposition':`attachment; filename="family-${data.range}-${data.source}${data.device==='all'?'':'-'+data.device}.csv"`});
        return res.end(exportCsv(data));
      }
      send(200,method === 'GET' ? run() : transaction(db,run));
    } catch (err) {
      if (err instanceof CfAccessError) {
        if (req.method === 'GET' && req.url.split('?')[0] === '/') {
          res.writeHead(err.code,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});
          return res.end(err.error);
        }
        return send(err.code,{ok:false,error:err.error});
      }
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

function exportCsv({members,range,source,selectedDevice}) {
  function cell(value) {
    const text = String(value ?? '');
    return '"' + (/^[\s\uFEFF]*[=+@\t\r\n-]/.test(text) ? "'" : '') + text.replaceAll('"','""') + '"';
  }
  const lines = [['范围','来源','成员','邮箱','层级','设备','平台','IP','Tokens','输入','缓存读','缓存写','输出','思考','轮次','参考美元','参考人民币','分摊订阅费(人民币)']];
  for (const m of members) {
    for (const item of [m,...m.devices]) {
      if (selectedDevice && item.deviceId !== selectedDevice.deviceId) continue;
      lines.push([range,source,m.displayName,m.maskedEmail,item===m?'成员':'设备',item.label,item.platform,item.maskedIp,
        item.totalTokens,item.inTok,item.cacheRead,item.cacheWrite,item.outTok,item.thinkTok,item.calls,item.costUsd,
        item.costCny != null ? item.costCny.toFixed(4) : '',
        item.planCostCny != null ? Number(item.planCostCny.toFixed(4)) : '']);
    }
  }
  return '\uFEFF'+lines.map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n';
}
