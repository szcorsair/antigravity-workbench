#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { createQuotaClient } from './quota-client.mjs';
import { createFamilyScanner, defaultSources } from './family-scanner.mjs';
import { createFamilyChatScanner } from './family-chat-scanner.mjs';
import { createFamilyReporter, validateReportUrl } from './family-reporter.mjs';

function parseSources(list) {
  if (Array.isArray(list)) return list;
  if (!list) return defaultSources;
  return list.split(',').map(item => {
    const [source, ...dir] = item.trim().split('=');
    const preset = defaultSources.find(d => d.source === source);
    if (!preset) throw new Error('Invalid source');
    return dir.length ? { source, dir: dir.join('=') } : preset;
  });
}

async function main() {
  const string = { type: 'string' };
  const { values } = parseArgs({ options: {
    once: { type: 'boolean' }, dedicated: { type: 'boolean' }, config: string, state: string,
    'report-url': string, email: string, sources: string, interval: string
  } });
  const config = values.config ? JSON.parse(fs.readFileSync(values.config, 'utf8')) : {};
  const env = { ...process.env };
  if (values['report-url']) env.AG_FAMILY_REPORT_URL = values['report-url'];
  if (values.email) env.AG_FAMILY_EMAIL = values.email;
  if (values.dedicated) config.isFamilyDedicated = true;
  validateReportUrl(env.AG_FAMILY_REPORT_URL || config.reportUrl);
  const intervalSec = values.interval === undefined ? config.intervalSec : Number(values.interval);
  if (intervalSec !== undefined && (!Number.isSafeInteger(intervalSec) || intervalSec <= 0 || intervalSec > 2147483))
    throw new Error('Invalid interval');
  const sources = parseSources(values.sources ?? config.sources);
  const scanner = createFamilyScanner({ DatabaseSync, sources, cacheFile: config.cacheFile });
  const chatScanner = createFamilyChatScanner({ DatabaseSync, sources, stateFile: config.chatStateFile });
  const quotaClient = createQuotaClient();
  const reporter = createFamilyReporter({ quotaClient, scanner, chatScanner, env, config, intervalSec,
    deviceFile: values.state ?? config.deviceFile, allowStaticEmailFallback: true });
  function shutdown() {
    reporter.stop();
    quotaClient.stop();
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  if (values.once) {
    const result = await reporter.tick({ force: true });
    shutdown();
    if (result.status === 'error') process.exitCode = 1;
  } else reporter.start();
}

main().catch(() => {
  console.error('[family] 请检查命令参数与本地配置');
  process.exitCode = 1;
});
