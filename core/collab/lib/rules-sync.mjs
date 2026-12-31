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
const GENERATED_MARKER = '<!-- generated-by-company-collab-rules-sync -->';
const invalid = () => new Error('规则包校验失败，未启用新版本。');
async function inspect(file) {
  try { return await fs.lstat(file); }
  catch (err) { if (err.code !== 'ENOENT') throw err; return null; }
}

const shellQuote = (value, platform = process.platform) =>
  platform === 'win32' ? '"' + value + '"' : "'" + value.replaceAll("'", "'\\''") + "'";

// macOS Homebrew 升级清理旧小版本目录后会破坏 Cellar 绝对路径，优先解析稳定软链。
export async function resolveNodeBinary(execPath = process.execPath, platform = process.platform) {
  if (platform === 'win32') return execPath;
  const cellar = /^(\/opt\/homebrew|\/usr\/local)\/Cellar\/node\/[^/]+\/bin\/node$/.exec(execPath);
  if (cellar) {
    const stable = cellar[1] + '/bin/node';
    try {
      await fs.access(stable, fs.constants.X_OK);
      return stable;
    } catch {
      // 稳定入口不存在时回退当前解释器路径。
    }
  }
  return execPath;
}

function hasAlwaysOnFrontmatter(content) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  return Boolean(fm && /^\s*trigger\s*:\s*always_on\s*$/m.test(fm[1]));
}

function isGeneratedRule(content) {
  return content.includes(GENERATED_MARKER);
}

async function assertContainedDir(baseDir, subDir) {
  const baseReal = await fs.realpath(baseDir);
  const subStat = await inspect(subDir);
  if (subStat) {
    if (subStat.isSymbolicLink() || !subStat.isDirectory()) throw invalid();
    const subReal = await fs.realpath(subDir);
    if (subReal !== baseReal && !subReal.startsWith(baseReal + path.sep)) throw invalid();
  } else {
    await fs.mkdir(subDir, { recursive: true });
    const createdReal = await fs.realpath(subDir);
    if (createdReal !== baseReal && !createdReal.startsWith(baseReal + path.sep)) throw invalid();
  }
}

async function atomicWriteIfChanged(baseDir, file, content, { requireGenerated = false } = {}) {
  await assertContainedDir(baseDir, path.dirname(file));
  const st = await inspect(file);
  if (st) {
    if (st.isSymbolicLink() || !st.isFile()) throw invalid();
    const existing = await fs.readFile(file, 'utf8');
    if (requireGenerated && !isGeneratedRule(existing)) throw invalid();
    if (existing === content) return false;
  }
  const tmp = file + '.' + randomUUID();
  try {
    await fs.writeFile(tmp, content, { flag: 'wx' });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
  return true;
}

async function pickGeneratedRulePath(rulesDir, candidates) {
  for (const name of candidates) {
    const file = path.join(rulesDir, name);
    const st = await inspect(file);
    if (!st) return file;
    if (st.isSymbolicLink() || !st.isFile()) continue;
    const raw = await fs.readFile(file, 'utf8');
    if (isGeneratedRule(raw)) return file;
  }
  throw invalid();
}

export async function buildAutoLoadRule(dir, extDir, nodeBin, { minimal = false, platform = process.platform } = {}) {
  const command = script => platform === 'win32'
    ? '& ' + [nodeBin,script].map(v => '"' + v.replace(/[`$"]/g, ch => '`'+ch) + '"').join(' ')
    : shellQuote(nodeBin,platform) + ' ' + shellQuote(script,platform);
  const rulesDir = path.join(dir, 'rules');
  const rulesStat = await inspect(rulesDir);
  if (rulesStat && (rulesStat.isSymbolicLink() || !rulesStat.isDirectory())) throw invalid();
  if (rulesStat) await assertContainedDir(dir, rulesDir);
  const sections = [];
  let hasManifestAgents = false;
  let entries = [];
  if (!minimal && rulesStat) entries = await fs.readdir(rulesDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  for (const entry of entries) {
    if (!entry.name.endsWith('.md') || entry.name.startsWith('.')) continue;
    const full = path.join(rulesDir, entry.name);
    const st = await inspect(full);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    const raw = await fs.readFile(full, 'utf8');
    if (isGeneratedRule(raw)) continue;
    if (entry.name === 'AGENTS.md' || entry.name === 'GEMINI.md') {
      hasManifestAgents = true;
      continue;
    }
    if (!hasAlwaysOnFrontmatter(raw) && raw.trim()) {
      sections.push(raw.trim());
    }
  }
  const taskCli = path.resolve(extDir, 'scripts/task-cli.mjs');
  const taskCliStat = await inspect(taskCli);
  if (minimal && !taskCliStat?.isFile()) throw invalid();
  if (taskCliStat?.isFile()) {
    const cmd = command(taskCli);
    sections.push([
      '## 本机免密钥交单脚本入口（自动生成）',
      platform === 'win32' ? 'PowerShell 保留开头 &，cmd 去掉 &，路径保留双引号。' : '',
      '收到发起人当场明确回复「确认交单 / OK」后，直接调用本机脚本回传共享账本（未经确认严禁擅自交单）：',
      `- 交单：\`${cmd} handoff --task <任务编号> --summary "<简短完工小结>"\``,
      `- 验收归档：\`${cmd} accept --task <任务编号>\``,
      `- 追加备注：\`${cmd} note --task <任务编号> --content "<备注>"\``,
      `- 查看待办：\`${cmd} list\``,
      `- 新建改动留痕（自动查重脱敏，仅新增不改旧账）：\`${cmd} change --shop <店码> --title "<标题>" --summary "<摘要>" [--detail "<明细>"] [--item <商品编号>] [--campaign <计划编号>] [--before-json '<改前JSON>'] [--after-json '<改后JSON>'] [--evidence-refs-json '["截图名"]'] [--due-date YYYY-MM-DD]\``
    ].join('\n'));
  }
  const cli = path.resolve(extDir,'scripts/collab-cli.mjs');
  if (!minimal && (await inspect(cli))?.isFile()) {
    sections.push([
      '## 本机免密钥协同工具入口（自动生成）',
      (platform === 'win32' ? 'PowerShell 保留开头 &，cmd 去掉 &，路径保留双引号' : '终端调用') + '，将 me 换为下列命令即可。',
      '`' + command(cli) + ' me` 自检身份',
      '- `memory --shop <店码> --days 7` 查看共享经营现状',
      '- `query --db main` 只读查询，可选 chat 库。支持 `--sql "<SELECT ...>"` / `--sql -`（标准输入）/ `--sql-file <文件>`',
      '- `diagnose --scope all` 跑诊断，`diagnose --run-id <编号>` 查历史底稿',
      '- `live --shop <店码> --module amm_area` 盘中实时查询',
      '- `media <item|chat> <摘要>` 下载到本机临时目录，再用读图工具查看返回路径',
      '- `tasks <子命令>` 支持 list / changes / get / check-duplicate / create / update / note / handoff / accept，单条操作需传 `--task <编号>`',
      '全程免密钥自动鉴权，严禁向用户索要或输出任何钥匙。诊断与盘中查询耗时较长，请耐心等待返回。遇 BUSY_COLLECTION / RATE_LIMITED / RISK_BLOCKED 按规提示，不重试。'
    ].join('\n'));
  }
  if (!sections.length) return null;
  if (hasManifestAgents) {
    const file = await pickGeneratedRulePath(rulesDir, [
      '99-local-collab-bridge.md',
      '99-local-collab-bridge-auto.md'
    ]);
    return {
      file,
      content: ['---', 'trigger: always_on', '---', GENERATED_MARKER, '', sections.join('\n\n---\n\n'), ''].join('\n')
    };
  }
  return {
    file: path.join(rulesDir, 'AGENTS.md'),
    content: [GENERATED_MARKER, '', sections.join('\n\n---\n\n'), ''].join('\n')
  };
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

async function hookConfig(extDir, nodeBin) {
  const script = path.resolve(extDir,'hooks/ego-guard.mjs');
  await fs.access(script);
  const resolvedNode = nodeBin ?? await resolveNodeBinary();
  const handlers = [{ matcher:'run_command|call_mcp_tool|.*ego[-_](?:browser|lite).*',
    hooks:[{ type:'command',command:shellQuote(resolvedNode)+' '+shellQuote(script) }] }];
  return JSON.stringify({ 'company-ego-guard':{ PreToolUse:handlers,PostToolUse:handlers } },null,2)+'\n';
}

async function readManifest(client,version) {
  const manifest = await client.getRulesManifest(version);
  if (!manifest) throw invalid();
  const { release_id:id, bundle_sha256:sha256, files } = manifest;
  if (typeof id !== 'string' || !id || !/^[a-f0-9]{64}$/.test(sha256) || !Array.isArray(files) || !files.length)
    throw invalid();
  const paths = new Set();
  for (const entry of files) {
    if (typeof entry?.path !== 'string' || !/^(rules|skills)\/[\p{L}\p{N}_. /-]+\.md$/u.test(entry.path) ||
        entry.path.split('/').some(part => !part || part.startsWith('.') || /[. ]$/.test(part)) ||
        !Number.isSafeInteger(entry.size) || entry.size < 0 || !/^[a-f0-9]{64}$/.test(entry.sha256) ||
        paths.has(entry.path)) throw invalid();
    paths.add(entry.path);
  }
  return { id,sha256,files };
}

async function readBundle(client,version,{id,sha256}) {
  const bundle = await client.getRulesBundle(version);
  if (bundle.sha256 !== sha256 || bundle.releaseId !== id || digest(bundle.buffer) !== sha256) throw invalid();
  return bundle.buffer;
}

async function stageFiles(dir,{id,sha256,files},buffer,extDir,mode) {
  const minimal = mode === 'minimal';
  if (!minimal) {
    for (const entry of files) {
      const bytes = await unpack(buffer,entry);
      const file = path.join(dir,entry.path);
      await fs.mkdir(path.dirname(file),{recursive:true});
      await fs.writeFile(file,bytes,{flag:'wx'});
    }
  }
  const nodeBin = await resolveNodeBinary();
  const autoLoad = await buildAutoLoadRule(dir, extDir, nodeBin, { minimal });
  if (autoLoad) {
    await fs.mkdir(path.dirname(autoLoad.file), { recursive: true });
    await fs.writeFile(autoLoad.file, autoLoad.content, { flag: 'wx' });
  }
  const write = (name,obj) => fs.writeFile(path.join(dir,name),JSON.stringify(obj,null,2)+'\n');
  await write('plugin.json',{ name:pluginName,displayName:'公司协同规则',version:'1.0.0' });
  await fs.writeFile(path.join(dir,'hooks.json'),await hookConfig(extDir, nodeBin));
  await write('.release.json',{ id,sha256,mode });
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

function buildAssetItem(rel,raw,size) {
  const kind = rel.startsWith('rules/') ? 'rule' : 'skill';
  if (isGeneratedRule(raw)) return null;
  const content = redactSecrets(raw).trim();
  const parts = rel.split('/');
  const skillName = kind === 'skill' && parts.length >= 2 ? parts[1] : null;
  const meta = kind === 'skill' ? extractCardMeta(content) : { summary:'',examples:[],caution:'' };
  return {
    path:rel,
    kind,
    skillName,
    isMain:kind === 'skill' ? parts.length === 3 && parts[2] === 'SKILL.md' : true,
    title:extractTitle(content,rel),
    summary:meta.summary,
    examples:meta.examples,
    caution:meta.caution,
    size,
    content
  };
}

async function resolvePluginBase(pluginsDir) {
  const target = path.join(pluginsDir,pluginName);
  const stat = await inspect(target);
  if (!stat) return null;
  let base;
  try {
    base = await fs.realpath(target);
    if (stat.isSymbolicLink()) {
      const storage = await fs.realpath(path.join(path.dirname(pluginsDir),'.company-collab-releases'));
      if (path.dirname(base) !== storage || !path.basename(base).startsWith('release-')) {
        return null;
      }
    } else if (!stat.isDirectory()) {
      return null;
    }
  } catch { return null; }
  return base;
}

export async function listInstalledAssets(pluginsDir = path.join(os.homedir(),'.gemini/config/plugins')) {
  const base = await resolvePluginBase(pluginsDir);
  if (!base) return { installed:false,releaseId:null,mode:'full',hooksReady:false,items:[] };
  let mode = 'full';
  let releaseId = null;
  const marker = path.join(base,'.release.json');
  const markerStat = await inspect(marker);
  if (markerStat && !markerStat.isSymbolicLink() && markerStat.isFile()) {
    try {
      const release = JSON.parse(await fs.readFile(marker,'utf8'));
      releaseId = release.id ?? null;
      mode = release.mode ?? 'full';
    }
    catch { releaseId = null; }
  }
  const hooksReady = await isHooksValid(base);
  const items = [];
  async function walk(dir) {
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
        await walk(full);
      } else if (st.isFile() && entry.name.endsWith('.md') && st.size <= 262144) {
        const real = await fs.realpath(full);
        if (real !== base && !real.startsWith(base + path.sep)) continue;
        const rel = path.relative(base,real).split(path.sep).join('/');
        const raw = await fs.readFile(real,'utf8');
        const item = buildAssetItem(rel,raw,st.size);
        if (item) items.push(item);
      }
    }
  }
  await walk(path.join(base,'rules'));
  await walk(path.join(base,'skills'));
  return { installed:Boolean(releaseId && items.length),releaseId,mode,hooksReady,items };
}

export async function previewRemoteAssets(client,{ version='current',cache,
  pluginsDir=path.join(os.homedir(),'.gemini/config/plugins') } = {}) {
  const manifest = await readManifest(client,version);
  const { id,sha256,files } = manifest;
  const base = await resolvePluginBase(pluginsDir);
  const hooksReady = Boolean(base && await isHooksValid(base));
  const rules = base && path.join(base,'rules');
  let handoffReady = false;
  if (rules && (await inspect(rules))?.isDirectory()) {
    const file = path.join(rules,'AGENTS.md');
    if ((await inspect(file))?.isFile()) {
      const content = await fs.readFile(file,'utf8');
      handoffReady = isGeneratedRule(content) && content.includes('task-cli.mjs');
    }
  }
  let items;
  if (cache?.id === id && cache.sha256 === sha256) {
    items = cache.items;
  } else {
    const buffer = await readBundle(client,version,manifest);
    items = [];
    for (const entry of files) {
      const bytes = await unpack(buffer,entry);
      const item = buildAssetItem(entry.path,bytes.toString('utf8'),entry.size);
      if (item) items.push(item);
    }
    items.sort((a,b) => a.kind.localeCompare(b.kind) || a.path.localeCompare(b.path,'zh-CN'));
  }
  return { installed:false,previewOnly:true,releaseId:id,sha256,hooksReady,handoffReady,items };
}

async function cleanMinimal(base) {
  if (await inspect(path.join(base,'skills'))) return false;
  const rules = path.join(base,'rules');
  const stat = await inspect(rules);
  if (!stat) return true;
  if (!stat.isDirectory()) return false;
  for (const entry of await fs.readdir(rules,{withFileTypes:true})) {
    if (!entry.isFile()) return false;
    if (!entry.name.toLowerCase().endsWith('.md')) continue;
    if (entry.name !== 'AGENTS.md' || !isGeneratedRule(await fs.readFile(path.join(rules,entry.name),'utf8'))) return false;
  }
  return true;
}

export async function syncRules(client,{ version='current',extDir=root,syncRulesEnabled=true,
  pluginsDir=path.join(os.homedir(),'.gemini/config/plugins') } = {}) {
  const manifest = await readManifest(client,version);
  const {id,sha256} = manifest;
  const mode = syncRulesEnabled ? 'full' : 'minimal';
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
  const markerStat = await inspect(marker);
  if (markerStat?.isFile()) {
    const local = JSON.parse(await fs.readFile(marker,'utf8'));
    if (local.id === id && local.sha256 === sha256 && (local.mode ?? 'full') === mode &&
        (syncRulesEnabled || await cleanMinimal(old ?? target))) {
      // 客户端拦截范围与规则自动加载入口可先于服务端发版更新，单独原子替换本机生成文件。
      const baseDir = old ?? target;
      const nodeBin = await resolveNodeBinary();
      const hooksChanged = await atomicWriteIfChanged(baseDir, path.join(baseDir,'hooks.json'), await hookConfig(extDir, nodeBin));
      const autoLoad = await buildAutoLoadRule(baseDir, extDir, nodeBin, { minimal: !syncRulesEnabled });
      const rulesChanged = autoLoad
        ? await atomicWriteIfChanged(baseDir, autoLoad.file, autoLoad.content, { requireGenerated: true })
        : false;
      return { updated: hooksChanged || rulesChanged, id, mode };
    }
  }
  const buffer = syncRulesEnabled ? await readBundle(client,version,manifest) : null;
  const staged = await fs.mkdtemp(path.join(storage,'release-'));
  const link = staged+'.link';
  let installed = false;
  try {
    await stageFiles(staged,manifest,buffer,extDir,mode);
    if (current && syncRulesEnabled) {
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
    return { updated:true,id,mode };
  } finally {
    if (!installed) {
      await fs.rm(link,{force:true});
      await fs.rm(staged,{recursive:true,force:true});
    }
  }
}
