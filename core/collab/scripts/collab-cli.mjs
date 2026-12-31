#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { text } from 'node:stream/consumers';
import { loadConfig } from '../lib/config.mjs';
import { createKeystore, sanitizeError } from '../lib/hw-keystore.mjs';
import { createCollabClient, matchesImage } from '../lib/collab-client.mjs';
import { diagnosisFields, liveFields, imageExtensions } from '../lib/api-policy.mjs';

const editable = ['title','owner','shop','item','campaign','summary','detail','before-json','after-json',
  'evidence-refs-json','due-date','boss-decision','boss-locked','json'];
const commands = {
  me:[], memory:['shop','item','days','limit'], query:['db','sql','sql-file','limit'],
  diagnose:[...diagnosisFields.map(k => k.replaceAll('_','-')),'run-id','format','json'],
  live:[...liveFields.map(k => k === 'timeout_sec' ? 'timeout' : k.replaceAll('_','-')),'json'],
  media:['kind','sha256'],
  'tasks list':['kind','status','owner','shop','item','q','include-archived','limit'],
  'tasks changes':['shop','item','limit'],
  'tasks get':['task'],
  'tasks check-duplicate':['shop','item','title','days','limit'],
  'tasks create':['kind',...editable,'dedup-checked','force-create'],
  'tasks update':['task','status',...editable],
  'tasks handoff':['task','summary'], 'tasks accept':['task','reason'], 'tasks note':['task','content','kind']
};
const booleanFlags = ['sku','boss-locked','include-archived','only-spent','dedup-checked','force-create'];
const numbers = ['days','limit','item_id','compare_days','layer','top','query_limit','timeout_sec','max_pages'];
const taskKeys = {shop:'shop_code',item:'item_id',owner:'owner_code',kind:'entry_kind',campaign:'campaign_id',
  'evidence-refs-json':'evidence_refs','before-json':'before_snapshot','after-json':'after_snapshot'};
function requireArg(ok) {
  if (!ok) throw Object.assign(new Error('参数缺失或格式错误。'),{code:'INVALID_ARGUMENT'});
}
const nonempty = v => typeof v === 'string' && !!v.trim();
function parseJson(value) {
  let data;
  try { data = JSON.parse(value); }
  catch { requireArg(false); }
  return data;
}
function objectJson(value) {
  const data = parseJson(value);
  requireArg(data && typeof data === 'object' && !Array.isArray(data));
  return data;
}
function integer(s) {
  requireArg(/^\d+$/.test(s) && Number.isSafeInteger(Number(s)) && Number(s)>0);
  return Number(s);
}
function parse(argv) {
  const [name,...args] = argv;
  const cmd = name === 'tasks' ? name+' '+args.shift() : name;
  requireArg(Object.hasOwn(commands,cmd));
  const history = cmd === 'diagnose' && args[0] === 'get';
  if (history) args.shift();
  const options = Object.fromEntries(commands[cmd].map(k => [k,{type:booleanFlags.includes(k)?'boolean':'string'}]));
  let parsed;
  try { parsed = parseArgs({args,options,allowPositionals:cmd === 'media'}); }
  catch { requireArg(false); }
  const {values,positionals} = parsed;
  if (positionals.length) {
    requireArg(positionals.length === 2 && !Object.keys(values).length);
    [values.kind,values.sha256] = positionals;
  }
  const {json,task,format='md','run-id':runId,...flags} = values;
  if (commands[cmd].includes('task')) requireArg(typeof task === 'string' && /^[\w-]{1,48}$/.test(task));
  requireArg(['md','json','full'].includes(format));
  if (history || runId !== undefined)
    requireArg(nonempty(runId) && json === undefined && !Object.keys(flags).length);
  const body = json === undefined ? {} : objectJson(json);
  const aliases = cmd === 'live' ? {timeout:'timeout_sec'} :
    (name === 'tasks' && cmd !== 'tasks note') || name === 'memory' ? taskKeys : {};
  const field = k => aliases[k] ?? k.replaceAll('-','_');
  const allowed = commands[cmd].filter(k => !['json','task','run-id','format'].includes(k)).map(field);
  requireArg(Object.keys(body).every(k => allowed.includes(k)));
  for (const k of ['sku','boss_locked']) {
    if (k in body) requireArg(typeof body[k] === 'boolean');
  }
  if ('evidence_refs' in body) requireArg(Array.isArray(body.evidence_refs));
  for (const k of ['items','deep_items']) {
    if (k in body) requireArg(typeof body[k] === 'string');
  }
  for (const [key,value] of Object.entries(flags)) {
    const k = field(key);
    requireArg(value === true || nonempty(value));
    if (numbers.includes(k)) body[k] = integer(value);
    else if (['before_snapshot','after_snapshot'].includes(k)) body[k] = objectJson(value);
    else if (k === 'evidence_refs') {
      body[k] = parseJson(value);
      requireArg(Array.isArray(body[k]));
    } else if (['shops','campaign','sections'].includes(k)) {
      const parts = value.split(',').map(v => v.trim());
      requireArg(parts.every(nonempty));
      body[k] = parts;
    } else if (k === 'min_bid') {
      requireArg(Number.isFinite(Number(value)) && Number(value)>=0);
      body[k] = Number(value);
    } else body[k] = typeof value === 'string' ? value.trim() : value;
  }
  if (cmd === 'diagnose') {
    if ('shops' in body) requireArg(Array.isArray(body.shops) && body.shops.every(nonempty));
    for (const k of ['items','deep_items']) {
      if (!(k in body)) continue;
      const pattern = k === 'items' ? /^[1-9]\d*$/ : /^(?:[a-z0-9_-]+\/)?[1-9]\d*$/;
      const parts = body[k].split(',').map(v => v.trim());
      requireArg(parts.every(v => pattern.test(v)));
      body[k] = parts.join(',');
    }
    requireArg(body.scope === undefined || ['all','shop','item','cohort'].includes(body.scope));
    requireArg(body.layer === undefined || [1,2].includes(body.layer));
  }
  if (cmd === 'query') {
    requireArg(!!body.sql !== !!body.sql_file);
    requireArg(body.db === undefined || ['main','chat'].includes(body.db));
  }
  if (cmd === 'tasks handoff') requireArg(nonempty(body.summary));
  if (cmd === 'tasks note') requireArg(nonempty(body.content));
  if (body.entry_kind !== undefined) requireArg(['task','change'].includes(body.entry_kind));
  if (cmd === 'tasks create') requireArg(body.entry_kind && nonempty(body.title) && nonempty(body.owner_code));
  if (cmd === 'tasks update') requireArg(Object.keys(body).length);
  if (cmd === 'tasks check-duplicate') requireArg(nonempty(body.title));
  return {cmd,task,runId,format,body};
}

async function privateDir(base,...names) {
  for (const name of names) {
    base = path.join(base,name);
    try { await fs.mkdir(base,{mode:0o700}); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
    const st = await fs.lstat(base);
    if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())) throw Error();
    if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) await fs.chmod(base,0o700);
  }
  return base;
}
async function save(file,data) {
  const temp = file+'.'+randomUUID()+'.tmp';
  try {
    await fs.writeFile(temp,data,{flag:'wx',mode:0o600});
    await fs.rename(temp,file);
  } finally { await fs.rm(temp,{force:true}); }
  return file;
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function media(client,{kind,sha256},tmp) {
  requireArg(['item','chat'].includes(kind) && typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256));
  const dir = await privateDir(tmp,'ag-collab-media',kind);
  const result = (content_type,bytes,file) => ({kind,sha256,content_type,bytes,path:file});
  for (const [mime,ext] of imageExtensions) {
    const file = path.join(dir,sha256+ext);
    let st;
    try { st = await fs.lstat(file); }
    catch (err) { if (err.code === 'ENOENT') continue; throw err; }
    if (!st.isFile() || st.nlink !== 1 || (process.getuid && st.uid !== process.getuid())) continue;
    const cached = await fs.readFile(file);
    if (matchesImage(cached,mime) && digest(cached) === sha256) {
      if (process.platform !== 'win32') await fs.chmod(file,0o600);
      return result(mime,cached.length,file);
    }
  }
  const {buffer,contentType} = await client.getMedia(kind,sha256);
  const ext = imageExtensions.get(contentType);
  if (!ext || digest(buffer) !== sha256) throw Error();
  return result(contentType,buffer.length,await save(path.join(dir,sha256+ext),buffer));
}
async function execute({cmd,body,runId,format,task},client,config,tmp,stdin) {
  switch (cmd) {
    case 'me': {
      const {member_code,display_name,role,device_id,bound_lan_ip,status} = await client.me();
      return {member_code,display_name,role,device_id,bound_lan_ip,status};
    }
    case 'memory': return client.getMemory(body);
    case 'query': {
      const sql = body.sql_file ? await fs.readFile(body.sql_file,'utf8') :
        body.sql === '-' ? (typeof stdin === 'string' ? stdin : await text(stdin)) : body.sql;
      const {db=body.db ?? 'main',row_count,columns,rows} = await client.queryReadonly({db:body.db,limit:body.limit,sql});
      return {db,row_count:Number.isSafeInteger(row_count) ? row_count : (Array.isArray(rows) ? rows.length : 0),
        columns,rows};
    }
    case 'diagnose': {
      const {run_id,role_view,redaction_verified,created_at,report_json,report_md} =
        runId ? await client.getDiagnose(runId) : await client.diagnose(body);
      const meta = {run_id,role_view,redaction_verified,created_at};
      if (format === 'json') return {...meta,report_json};
      if (format === 'full') return {...meta,report_md,report_json};
      if (typeof run_id !== 'string' || !/^[\w-]{1,64}$/.test(run_id)) throw Error();
      const dir = await privateDir(tmp,'ag-collab-cache');
      const file = path.join(dir,'diagnose-'+run_id+'.json');
      await save(file,JSON.stringify(client.sanitizePayload(report_json)));
      return {...meta,report_md,report_json_path:file};
    }
    case 'live': return client.liveQuery(body);
    case 'media': return media(client,body,tmp);
    case 'tasks changes': return {tasks:await client.listTasks({...body,entry_kind:'change'})};
    case 'tasks list': return {tasks:await client.listTasks(body)};
    case 'tasks get': return client.getTask(task);
    case 'tasks check-duplicate': return client.checkDuplicate(body);
    case 'tasks create': return client.createTask(body);
    case 'tasks update': return client.updateTask(task,body);
    case 'tasks handoff':
      requireArg(client.sanitizePayload(body.summary) === body.summary);
      await client.addNote(task,{note_kind:'handoff',content:'待老板验收：'+body.summary});
      await client.updateTask(task,{status:config.handoffStatus});
      return {action:'handoff',task_id:task,status:config.handoffStatus};
    case 'tasks accept':
      await client.archiveTask(task,body.reason ? body : undefined);
      return {action:'accept',task_id:task,status:'archived'};
    case 'tasks note': {
      const {kind='progress',content} = body;
      requireArg(['progress','remark','handoff','boss_note'].includes(kind) &&
        client.sanitizePayload(content) === content);
      await client.addNote(task,{note_kind:kind,content});
      return {action:'note',task_id:task,kind};
    }
  }
}

export async function runCollabCli(argv,{config,keystore,stdin=process.stdin,stdout=process.stdout,
  stderr=process.stderr,tmpdir=os.tmpdir()} = {}) {
  let client;
  try {
    const args = parse(argv);
    config ??= loadConfig();
    if (!config.serverUrl) throw Error();
    client = createCollabClient({serverUrl:config.serverUrl,keystore:keystore ?? createKeystore()});
    if (!(await client.restore()).bound) throw Error();
    const data = await execute(args,client,config,tmpdir,stdin);
    stdout.write(JSON.stringify(client.sanitizePayload({...data,ok:true}))+'\n');
    return 0;
  } catch (err) {
    const bad = err?.code === 'INVALID_ARGUMENT';
    const code = bad ? 'INVALID_ARGUMENT' : err?.serverCode ??
      (err?.code === 'CLIENT_TIMEOUT' ? 'CLIENT_TIMEOUT' : 'CLIENT_ERROR');
    const error = bad ? '参数缺失或格式错误。' : err?.serverError || sanitizeError();
    const result = {ok:false,status:err?.status,code,error,retry_after_sec:err?.retryAfterSec};
    stderr.write(JSON.stringify(client ? client.sanitizePayload(result) : result)+'\n');
    return bad ? 2 : 1;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await runCollabCli(process.argv.slice(2));
