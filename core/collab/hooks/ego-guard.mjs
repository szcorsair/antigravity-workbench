#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';

import { loadConfig } from '../lib/config.mjs';

function decide(input) {
  const event = input.hookEventName;
  const name = input.toolCall?.name ?? input.toolName;
  const args = input.toolCall?.args ?? input.toolInput;
  const text = JSON.stringify(args ?? {}).normalize('NFKC');
  const ego = /ego[-_](?:browser|lite)/i;
  const post = event === 'PostToolUse';
  const neutral = post ? {} : { decision: 'allow' };
  if (!ego.test(name) && !(['run_command', 'call_mcp_tool'].includes(name) && ego.test(text))) return neutral;
  const config = loadConfig();
  const compact = text.replace(/[\s\\'"\u200b-\u200d]+/g, '');
  if (!post && config.egoBlockedKeywords.some(word => compact.includes(word)))
    return { decision: 'deny', reason: '命中公司永久禁区，严禁AI操作' };
  const action = name.replace(ego, '').replace(/[_-]/g, ' ');
  const baseline = new URL('./ego-write-patterns.json',import.meta.url);
  const patterns = new Set(config.egoWritePatterns);
  if (existsSync(baseline)) {
    for (const pattern of JSON.parse(readFileSync(baseline,'utf8'))) patterns.add(pattern);
  }
  const command = action+' '+text.replace(/ego[-_](?:browser|lite)[-_]/ig,' ');
  if (![...patterns].some(pattern => new RegExp(pattern, 'i').test(command))) return neutral;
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
