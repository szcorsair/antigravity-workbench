import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const root = fileURLToPath(new URL('../',import.meta.url));
const pluginName = 'company-collab-rules';
const invalid = () => new Error('规则包校验失败，未启用新版本。');
async function inspect(file) {
  try { return await fs.lstat(file); }
  catch (err) { if (err.code !== 'ENOENT') throw err; return null; }
}

// 系统 tar 只向 stdout 输出清单指定的单个文件，绝不让归档决定落盘路径或创建链接。
function unpack(buffer, entry) {
  return new Promise((resolve,reject) => {
    const child = execFile('tar',['-xzOf','-','--',entry.path],
      { encoding:'buffer',maxBuffer:Math.max(entry.size,1024),windowsHide:true },
      (err,out) => {
        if (err || out.length !== entry.size || digest(out) !== entry.sha256) reject(invalid());
        else resolve(out);
      });
    child.stdin.on('error',err => { if (err.code !== 'EPIPE') reject(invalid()); });
    child.stdin.end(buffer);
  });
}

async function hookConfig(extDir) {
  const script = path.resolve(extDir,'hooks/ego-guard.mjs');
  await fs.access(script);
  const quote = value => process.platform === 'win32' ? '"'+value+'"' : "'"+value.replaceAll("'","'\\''")+"'";
  const handlers = [{ matcher:'run_command|call_mcp_tool|.*ego[-_](?:browser|lite).*',
    hooks:[{ type:'command',command:quote(process.execPath)+' '+quote(script) }] }];
  return JSON.stringify({ 'company-ego-guard':{ PreToolUse:handlers,PostToolUse:handlers } },null,2)+'\n';
}

async function stageFiles(dir,manifest,buffer,extDir) {
  for (const entry of manifest.files) {
    if (!/^(rules|skills)\/[\p{L}\p{N}_. /-]+\.md$/u.test(entry.path) ||
        entry.path.split('/').some(part => !part || part.startsWith('.') || /[. ]$/.test(part)) ||
        !Number.isSafeInteger(entry.size) || entry.size < 0) throw invalid();
    const bytes = await unpack(buffer,entry);
    const file = path.join(dir,entry.path);
    await fs.mkdir(path.dirname(file),{recursive:true});
    await fs.writeFile(file,bytes,{flag:'wx'});
  }
  const write = (name,obj) => fs.writeFile(path.join(dir,name),JSON.stringify(obj,null,2)+'\n');
  await write('plugin.json',{ name:pluginName,displayName:'公司协同规则',version:'1.0.0' });
  await fs.writeFile(path.join(dir,'hooks.json'),await hookConfig(extDir));
  await write('.release.json',{ id:manifest.release_id,sha256:manifest.bundle_sha256 });
}

export async function installedVersion(pluginsDir = path.join(os.homedir(),'.gemini/config/plugins')) {
  const marker = path.join(pluginsDir,pluginName,'.release.json');
  if (!await inspect(marker)) return null;
  return JSON.parse(await fs.readFile(marker,'utf8')).id;
}

function extractTitle(content,relPath) {
  const heading = /^#\s+(.+?)\s*$/m.exec(content);
  if (heading) return heading[1].trim();
  const frontName = /^name:\s*(.+?)\s*$/m.exec(content);
  if (frontName) return frontName[1].trim();
  return path.basename(relPath,'.md');
}

function extractCardMeta(content) {
  const pick = label => {
    const m = new RegExp('^[-*]\\s*\\*\\*' + label + '\\*\\*[：:]\\s*(.+?)\\s*$','m').exec(content);
    return m ? m[1].trim() : '';
  };
  let summary = pick('能帮你干啥');
  if (!summary) {
    const desc = /^description:\s*(.+?)\s*$/m.exec(content);
    if (desc) summary = desc[1].trim().replace(/^["']|["']$/g,'');
  }
  const rawExamples = pick('常用问法');
  const examples = rawExamples
    ? rawExamples.split(/[|｜]/).map(s => s.trim().replace(/^`|`$/g,'').trim()).filter(Boolean).slice(0,4)
    : [];
  const caution = pick('注意事项');
  return { summary, examples, caution };
}

function redactSecrets(text) {
  return String(text ?? '')
    .replace(/(?:sk-|ghp_|github_pat_|xox[baprs]-)\S+|bearer\s+\S+/gi,'【已脱敏】')
    .replace(/["']?(?:password|api[_-]?key|token|secret)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"',}]+)/gi,'【已脱敏】');
}

async function isHooksValid(base) {
  const file = path.join(base,'hooks.json');
  const st = await inspect(file);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > 65536) return false;
  try {
    const parsed = JSON.parse(await fs.readFile(file,'utf8'));
    const guard = parsed?.['company-ego-guard'];
    return Array.isArray(guard?.PreToolUse) && guard.PreToolUse.length > 0
      && Array.isArray(guard?.PostToolUse) && guard.PostToolUse.length > 0;
  } catch { return false; }
}

export async function listInstalledAssets(pluginsDir = path.join(os.homedir(),'.gemini/config/plugins')) {
  const target = path.join(pluginsDir,pluginName);
  const stat = await inspect(target);
  if (!stat) return { installed:false,releaseId:null,hooksReady:false,items:[] };
  let base;
  try {
    base = await fs.realpath(target);
    if (stat.isSymbolicLink()) {
      const storage = await fs.realpath(path.join(path.dirname(pluginsDir),'.company-collab-releases'));
      if (path.dirname(base) !== storage || !path.basename(base).startsWith('release-')) {
        return { installed:false,releaseId:null,hooksReady:false,items:[] };
      }
    } else if (!stat.isDirectory()) {
      return { installed:false,releaseId:null,hooksReady:false,items:[] };
    }
  } catch { return { installed:false,releaseId:null,hooksReady:false,items:[] }; }
  let releaseId = null;
  const marker = path.join(base,'.release.json');
  const markerStat = await inspect(marker);
  if (markerStat && !markerStat.isSymbolicLink() && markerStat.isFile()) {
    try { releaseId = JSON.parse(await fs.readFile(marker,'utf8')).id ?? null; }
    catch { releaseId = null; }
  }
  const hooksReady = await isHooksValid(base);
  const items = [];
  async function walk(dir,kind) {
    let entries;
    try { entries = await fs.readdir(dir,{withFileTypes:true}); }
    catch { return; }
    entries.sort((a,b) => a.name.localeCompare(b.name,'zh-CN'));
    for (const entry of entries) {
      if (items.length >= 100 || entry.name.startsWith('.')) continue;
      const full = path.join(dir,entry.name);
      const st = await inspect(full);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        await walk(full,kind);
      } else if (st.isFile() && entry.name.endsWith('.md') && st.size <= 262144) {
        const real = await fs.realpath(full);
        if (real !== base && !real.startsWith(base + path.sep)) continue;
        const rel = path.relative(base,real).split(path.sep).join('/');
        const raw = await fs.readFile(real,'utf8');
        const content = redactSecrets(raw).trim();
        const parts = rel.split('/');
        const skillName = kind === 'skill' && parts.length >= 2 ? parts[1] : null;
        const meta = kind === 'skill' ? extractCardMeta(content) : { summary:'',examples:[],caution:'' };
        items.push({
          path:rel,
          kind,
          skillName,
          isMain:kind === 'skill' ? parts.length === 3 && parts[2] === 'SKILL.md' : true,
          title:extractTitle(content,rel),
          summary:meta.summary,
          examples:meta.examples,
          caution:meta.caution,
          size:st.size,
          content
        });
      }
    }
  }
  await walk(path.join(base,'rules'),'rule');
  await walk(path.join(base,'skills'),'skill');
  return { installed:Boolean(releaseId && items.length),releaseId,hooksReady,items };
}

export async function syncRules(client,{ version='current',extDir=root,
  pluginsDir=path.join(os.homedir(),'.gemini/config/plugins') } = {}) {
  const manifest = await client.getRulesManifest(version);
  const { release_id:id, bundle_sha256:sha256 } = manifest;
  if (!id || !/^[a-f0-9]{64}$/.test(sha256) || !Array.isArray(manifest.files) || !manifest.files.length)
    throw invalid();
  const target = path.join(pluginsDir,pluginName);
  const storage = path.join(path.dirname(pluginsDir),'.company-collab-releases');
  await fs.mkdir(pluginsDir,{recursive:true});
  await fs.mkdir(storage,{recursive:true});
  const current = await inspect(target);
  let old;
  if (current?.isSymbolicLink()) {
    old = await fs.realpath(target);
    if (path.dirname(old) !== await fs.realpath(storage) || !path.basename(old).startsWith('release-')) throw invalid();
  } else if (current && !current.isDirectory()) throw invalid();
  const marker = path.join(target,'.release.json');
  if (await inspect(marker)) {
    const local = JSON.parse(await fs.readFile(marker,'utf8'));
    if (local.id === id && local.sha256 === sha256) {
      // 客户端拦截范围可先于服务端规则更新，单独原子替换本包生成的钩子。
      const file = path.join(target,'hooks.json');
      const expected = await hookConfig(extDir);
      if ((await inspect(file))?.isFile() && await fs.readFile(file,'utf8') === expected)
        return { updated:false,id };
      const tmp = file+'.'+randomUUID();
      try {
        await fs.writeFile(tmp,expected,{flag:'wx'});
        await fs.rename(tmp,file);
      } finally { await fs.rm(tmp,{force:true}); }
      return { updated:true,id };
    }
  }
  const bundle = await client.getRulesBundle(version);
  if (bundle.sha256 !== sha256 || bundle.releaseId !== id || digest(bundle.buffer) !== sha256) throw invalid();
  const staged = await fs.mkdtemp(path.join(storage,'release-'));
  const link = staged+'.link';
  let installed = false;
  try {
    await stageFiles(staged,manifest,bundle.buffer,extDir);
    if (current) {
      const backup = path.join(storage,'rules-backup');
      await fs.mkdir(backup,{recursive:true});
      const copy = await fs.mkdtemp(path.join(backup,'copy-'));
      await fs.cp(old ?? target,copy,{recursive:true});
      const previous = path.join(backup,'previous');
      await fs.rm(previous,{recursive:true,force:true});
      await fs.rename(copy,previous);
    }
    // Windows 只在支持事务的卷上换版。拒绝退回到先删除再覆盖。
    const displaced = staged+'.old';
    if (process.platform === 'win32') {
      if (current) {
        await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-File',
          path.join(root,'lib/switch-rules.ps1'),target,staged,displaced],{ windowsHide:true });
      } else await fs.rename(staged,target);
    } else {
      await fs.symlink(staged,link,'dir');
      // 仅在首次接管已有普通目录时迁移，之后始终用单次 rename 切换链接。
      if (current && !old) await fs.rename(target,displaced);
      try { await fs.rename(link,target); }
      catch (err) {
        if (current && !old) await fs.rename(displaced,target);
        throw err;
      }
    }
    installed = true;
    if (current && !old) await fs.rm(displaced,{recursive:true});
    if (old) await fs.rm(old,{recursive:true});
    return { updated:true,id };
  } finally {
    if (!installed) {
      await fs.rm(link,{force:true});
      await fs.rm(staged,{recursive:true,force:true});
    }
  }
}
