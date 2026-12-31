#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../lib/config.mjs';

const EGO = /ego[-_](?:browser|lite)/i;
const EGO_TOKEN = /^ego[-_](?:browser|lite)(?:\.(?:cmd|exe|bat|mjs|js))?$/i;
const INTERPRETER = /^(?:bash|zsh|sh|dash|ksh|fish|cmd|powershell|pwsh|node|deno|bun|python(?:\d+(?:\.\d+)*)?|perl|ruby|osascript|npx|uvx|eval|xargs|source|\.)(?:\.exe)?$/i;
const WRAPPERS = new Set(['env', 'command', 'exec', 'nohup', 'sudo', 'time', 'nice', 'timeout']);
const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'select', 'case', 'in', 'coproc', '!', '{', '}']);
const REDIR_ONLY = /^(?:\d+)?(?:<<-?|<<<|[<>]&?|[<>]\|?|&[>>]?)$/;
const REDIR_WITH_TARGET = /^(?:\d+)?(?:<<-?|<<<|[<>]&?|[<>]\|?|&[>>]?).+$/;
const META_KEYS = new Set(['toolSummary', 'WaitMsBeforeAsync', 'NotificationTimeoutSeconds', 'IsDaemon']);
const DEFAULTS_FILE = new URL('../config.default.json', import.meta.url);
const TASK_CLI_PATH = (() => {
  const candidate = fileURLToPath(new URL('../scripts/task-cli.mjs', import.meta.url));
  try { return normalizePath(realpathSync(candidate)); }
  catch { return normalizePath(path.resolve(candidate)); }
})();
const NODE_REAL_PATH = (() => {
  try { return normalizePath(realpathSync(process.execPath)); }
  catch { return normalizePath(path.resolve(process.execPath)); }
})();

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripOuterQuotes(token) {
  if (token.length >= 2 && ((token[0] === '"' && token.at(-1) === '"') || (token[0] === "'" && token.at(-1) === "'"))) {
    return token.slice(1, -1);
  }
  return token;
}

// 按未引用的 shell 控制分隔符拆段，避免命令参数里的字符串或非 ego 命令误触发。
function splitShellSegments(commandLine) {
  const segments = [];
  let buf = '';
  let quote = '';
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    const next = commandLine[i + 1] ?? '';
    if (quote) {
      buf += ch;
      if (ch === '\\' && quote === '"' && i + 1 < commandLine.length) {
        buf += commandLine[++i];
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '\\' && i + 1 < commandLine.length) {
      buf += ch + commandLine[++i];
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (buf.trim()) segments.push(buf.trim());
      buf = '';
      i++;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r' || ch === '&') {
      if (buf.trim()) segments.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) segments.push(buf.trim());
  return segments;
}

function tokenizeSegment(segment) {
  const tokens = [];
  let buf = '';
  let quote = '';
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      buf += ch;
      if (ch === '\\' && quote === '"' && i + 1 < segment.length) buf += segment[++i];
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      buf += segment[++i];
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (buf) {
        tokens.push(buf);
        buf = '';
      }
      continue;
    }
    buf += ch;
  }
  if (buf) tokens.push(buf);
  return tokens;
}

function commandHead(segment) {
  const cleaned = segment.replace(/^[({!\s]+/, '');
  const tokens = tokenizeSegment(cleaned);
  let i = 0;
  while (i < tokens.length) {
    const raw = stripOuterQuotes(tokens[i]);
    if (!raw) {
      i++;
      continue;
    }
    if (SHELL_KEYWORDS.has(raw)) {
      i++;
      continue;
    }
    if (REDIR_ONLY.test(raw)) {
      i += 2;
      continue;
    }
    if (REDIR_WITH_TARGET.test(raw)) {
      i++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      i++;
      continue;
    }
    const base = path.posix.basename(raw.replaceAll('\\', '/')).toLowerCase();
    if (WRAPPERS.has(base)) {
      i++;
      if (base === 'timeout' || base === 'nice') {
        while (i < tokens.length && stripOuterQuotes(tokens[i]).startsWith('-')) i++;
        if (i < tokens.length && /^\d/.test(stripOuterQuotes(tokens[i]))) i++;
      } else {
        while (i < tokens.length && stripOuterQuotes(tokens[i]).startsWith('-')) i++;
      }
      continue;
    }
    return base;
  }
  return '';
}

// 仅放行单条直接调用官方 task-cli.mjs change 的只增留痕命令，严禁任何串联、环境变量注入、node 标志或嵌套命令替换。
function isSafeTaskCliChangeCommand(commandLine) {
  let raw = String(commandLine ?? '').trim();
  if (!raw) return false;
  if (process.platform === 'win32' && /^&\s+/.test(raw)) {
    raw = raw.slice(1).trim();
  }
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1] ?? '';
    if (quote === "'") {
      if (ch === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < raw.length) {
        i++;
        continue;
      }
      if (ch === '`') return false;
      if (ch === '$' && next === '(') return false;
      if (ch === '"') quote = '';
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r' ||
        ch === '(' || ch === ')' || ch === '{' || ch === '}' || ch === '<' || ch === '>' || ch === '`') {
      return false;
    }
    if (ch === '$' && next === '(') return false;
  }
  if (quote) return false;

  const tokens = tokenizeSegment(raw);
  if (tokens.length < 3) return false;
  const bin = stripOuterQuotes(tokens[0]);
  if (!bin || bin.includes('=') || bin.includes('$')) return false;
  const binNorm = bin.replaceAll('\\', '/');
  const binBase = path.posix.basename(binNorm).toLowerCase();
  if (!/^node(?:\.exe)?$/.test(binBase)) return false;
  if (binNorm.includes('/')) {
    if (!path.isAbsolute(bin)) return false;
    try {
      if (normalizePath(realpathSync(bin)) !== NODE_REAL_PATH) return false;
    } catch {
      return false;
    }
  }

  const scriptArg = stripOuterQuotes(tokens[1]);
  if (!scriptArg || scriptArg.startsWith('-') || scriptArg.includes('$') || !path.isAbsolute(scriptArg)) return false;
  let resolvedScript = '';
  try {
    resolvedScript = normalizePath(realpathSync(scriptArg));
  } catch {
    return false;
  }
  if (resolvedScript !== TASK_CLI_PATH) return false;

  return stripOuterQuotes(tokens[2]) === 'change';
}

// 识别命令本身或其内联脚本/命令替换中是否真的在调用 ego-browser / ego-lite。
function extractEgoShellText(commandLine, rawOriginal = commandLine) {
  if (!EGO.test(commandLine)) return '';
  if (isSafeTaskCliChangeCommand(rawOriginal)) return '';
  const hits = [];
  for (const segment of splitShellSegments(commandLine)) {
    if (!EGO.test(segment)) continue;
    const head = commandHead(segment);
    const hasSubshellEgo = /\$\([^)]*ego[-_](?:browser|lite)|`[^`]*ego[-_](?:browser|lite)/i.test(segment);
    if (EGO_TOKEN.test(head) || INTERPRETER.test(head) || hasSubshellEgo) {
      hits.push(segment);
    }
  }
  return hits.join('\n');
}

function serializeNonMetaArgs(args) {
  if (typeof args === 'string') return args;
  if (!args || typeof args !== 'object') return '';
  if (Array.isArray(args)) return JSON.stringify(args);
  const filtered = {};
  for (const [k, v] of Object.entries(args)) {
    if (!META_KEYS.has(k)) filtered[k] = v;
  }
  return JSON.stringify(filtered);
}

function normalizePath(value) {
  const cleaned = String(value ?? '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function matchesWorkspacePrefix(workspaces, prefixes) {
  const normalizedPrefixes = prefixes.map(normalizePath).filter(Boolean);
  if (!normalizedPrefixes.length) return true;
  return workspaces.some((ws) => {
    const target = normalizePath(ws);
    if (!target) return false;
    return normalizedPrefixes.some((prefix) => target === prefix || target.startsWith(prefix + '/'));
  });
}

function matchesSellerDomain(text, domains) {
  if (!Array.isArray(domains) || !domains.length) return false;
  const lower = text.toLowerCase();
  return domains.some((raw) => {
    const domain = String(raw ?? '').trim().toLowerCase();
    if (!domain) return false;
    return new RegExp(`(?:^|[^a-z0-9-])${escapeRegex(domain)}(?:$|[^a-z0-9-])`, 'i').test(lower);
  });
}

function inGuardScope(input, text, config) {
  const domains = Array.isArray(config.egoGuardSellerDomains) ? config.egoGuardSellerDomains.filter(Boolean) : [];
  if (domains.length && matchesSellerDomain(text, domains)) return true;
  const prefixes = Array.isArray(config.egoGuardWorkspacePrefixes)
    ? config.egoGuardWorkspacePrefixes.filter((v) => typeof v === 'string' && v.trim())
    : [];
  if (!prefixes.length) return true;
  const workspaces = [
    ...(typeof input.cwd === 'string' && input.cwd.trim() ? [input.cwd] : []),
    ...(Array.isArray(input.workspacePaths) ? input.workspacePaths.filter((v) => typeof v === 'string' && v.trim()) : [])
  ];
  if (!workspaces.length) return true;
  return matchesWorkspacePrefix(workspaces, prefixes);
}

function collectWritePatterns(config) {
  const patterns = new Set();
  if (existsSync(DEFAULTS_FILE)) {
    const defaults = JSON.parse(readFileSync(DEFAULTS_FILE, 'utf8'));
    for (const pattern of defaults.egoWritePatterns ?? []) patterns.add(pattern);
  }
  const baseline = new URL('./ego-write-patterns.json', import.meta.url);
  if (existsSync(baseline)) {
    for (const pattern of JSON.parse(readFileSync(baseline, 'utf8'))) patterns.add(pattern);
  }
  for (const pattern of config.egoWritePatterns ?? []) patterns.add(pattern);
  return [...patterns];
}

function decide(input) {
  const event = input.hookEventName;
  const name = String(input.toolCall?.name ?? input.toolName ?? '');
  const args = input.toolCall?.args ?? input.toolInput;
  const post = event === 'PostToolUse';
  const neutral = post ? {} : { decision: 'allow' };

  let text = '';
  let scopeText = '';
  if (EGO.test(name)) {
    text = serializeNonMetaArgs(args).normalize('NFKC');
    scopeText = text;
  } else if (name === 'call_mcp_tool') {
    text = serializeNonMetaArgs(args).normalize('NFKC');
    if (!EGO.test(text)) return neutral;
    scopeText = text;
  } else if (name === 'run_command') {
    const rawOriginal = typeof args === 'string' ? args : String(args?.CommandLine ?? args?.command ?? '');
    const rawCmd = rawOriginal.normalize('NFKC');
    text = extractEgoShellText(rawCmd, rawOriginal);
    if (!text) return neutral;
    // 确认本条命令确实在调用 ego 后，对整条可执行命令核对卖家域名与永久禁区（防变量前段绕过）。
    scopeText = rawCmd;
  } else {
    return neutral;
  }

  const config = loadConfig();
  if (config.egoGuardEnabled === false) return neutral;
  if (!inGuardScope(input, scopeText, config)) return neutral;

  const compact = scopeText.replace(/[\s\\'"\u200b-\u200d]+/g, '');
  if (!post && (config.egoBlockedKeywords ?? []).some((word) => word && compact.includes(word))) {
    return { decision: 'deny', reason: '命中公司永久禁区，严禁AI操作' };
  }
  const action = name.replace(EGO, '').replace(/[_-]/g, ' ');
  const command = action + ' ' + text.replace(/ego[-_](?:browser|lite)[-_]/ig, ' ');
  if (!collectWritePatterns(config).some((pattern) => new RegExp(pattern, 'i').test(command))) return neutral;
  if (post) return { overwriteResult: (input.result ?? '') + '\n请回查实际结果，核对目标对象和改动前后差异并写入改动账本。' };
  return config.egoWriteMode === 'confirm'
    ? { decision: 'force_ask', reason: 'AI代改后台需人工逐次单步确认，请核对目标对象与改动前后对比' }
    : { decision: 'deny', reason: '当前为只读保护模式，未测稳前禁止AI代改后台' };
}

try {
  process.stdout.write(JSON.stringify(decide(JSON.parse(readFileSync(0, 'utf8')))));
} catch {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason: '保护配置或输入异常，请先检查' }));
}
