/**
 * tests/quota-client.test.mjs — Unit Tests for Read-Only Local LS Discovery, Quota Pools,
 * Burn-Rate Depletion Prediction & Host 8-Category Context Composition
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parsePsOutput,
  parseLsofOutput,
  parseProcNetOutput,
  parseNetstatOutput,
  parseHttpLogPorts,
  resolveDaemonCredential,
  selectVerifiedServer,
  computeQuotaForecast,
  parseQuotaResponse,
  resolveActivePoolKey,
  parseHostContextUsage,
  createQuotaClient
} from '../core/daemon/quota-client.mjs';

test('parsePsOutput, parseLsofOutput, parseProcNetOutput, parseNetstatOutput & parseHttpLogPorts extract loopback listeners safely', () => {
  const psText = [
    '  30997 501 /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --subclient_type hub --override_ide_version 2.35.0 --app_data_dir antigravity',
    '  40100 502 /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --subclient_type hub',
    '  40200 501 /usr/bin/python3 worker.py'
  ].join('\n');
  const procs = parsePsOutput(psText, 501);
  assert.equal(procs.length, 1);
  assert.equal(procs[0].pid, 30997);

  const lsofText = [
    'p30997',
    'n127.0.0.1:57103',
    'n127.0.0.1:57104',
    'n192.168.1.50:9999',
    'n[::1]:57105'
  ].join('\n');
  const lsofPorts = parseLsofOutput(lsofText);
  assert.deepEqual(lsofPorts.get(30997), [57103, 57104, 57105]);

  const procNet = '   0: 0100007F:DF10 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 98765 1';
  assert.deepEqual(parseProcNetOutput(procNet), [{ inode: '98765', port: 0xdf10 }]);

  const netstat = [
    '  TCP    127.0.0.1:57104        0.0.0.0:0              LISTENING       30997',
    '  TCP    10.0.0.5:8080          0.0.0.0:0              LISTENING       30997',
    '  TCP    127.0.0.1:57105        127.0.0.1:443          ESTABLISHED     30997'
  ].join('\n');
  assert.deepEqual(parseNetstatOutput(netstat).get(30997), [57104]);

  const logText = [
    'I1124 14:00:00 listening on random port at 51001 for HTTP',
    'I1124 14:57:00 listening on random port at 57104 for HTTP'
  ].join('\n');
  assert.deepEqual(parseHttpLogPorts(logText), [57104, 51001]);
});

test('selectVerifiedServer dual-verifies 2.34.0+ daemon/*.json (PID + listening port), prefers hub among multiple LS processes, and supports <=2.33.x legacy fallback', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ls-disc-'));
  try {
    const daemonDir = path.join(tmpHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    // Stale metadata from an old dead PID
    fs.writeFileSync(
      path.join(daemonDir, 'hub_65307.json'),
      JSON.stringify({ pid: 92772, httpsPort: 65306, httpPort: 65307, lsVersion: '2.34.0', csrfToken: 'stale-token' })
    );
    // Live hub metadata matching PID 30997 & listening port 57104
    fs.writeFileSync(
      path.join(daemonDir, 'hub_57104.json'),
      JSON.stringify({ pid: 30997, httpsPort: 57103, httpPort: 57104, lsVersion: '2.35.0', csrfToken: 'live-csrf-token' })
    );

    const server = await selectVerifiedServer(
      [
        { pid: 40682, commandLine: '/bin/language_server --standalone --app_data_dir antigravity-cli', ports: [51922] },
        {
          pid: 30997,
          commandLine: '/bin/language_server --standalone --override_ide_name antigravity --subclient_type hub --override_ide_version 2.35.0 --app_data_dir antigravity',
          ports: [57103, 57104]
        }
      ],
      { home: tmpHome }
    );
    assert.ok(server);
    assert.equal(server.source, 'ls-daemon-json');
    assert.equal(server.pid, 30997);
    assert.equal(server.port, 57104);
    assert.equal(server.lsVersion, '2.35.0');
    assert.equal(server.csrf, 'live-csrf-token');

    // Port mismatch must fail dual verification!
    const unverified = await resolveDaemonCredential({
      commandLine: '/bin/language_server --standalone --app_data_dir antigravity',
      pid: 30997,
      ports: [59999],
      home: tmpHome
    });
    assert.equal(unverified, null);

    // <=2.33.x legacy fallback via --csrf_token + verified log port
    const legacy = await selectVerifiedServer(
      [
        {
          pid: 12345,
          commandLine: '/bin/language_server --standalone --override_ide_version 2.33.2 --csrf_token legacy-tok',
          ports: [52001, 52002]
        }
      ],
      { logPorts: [52002, 51000], home: tmpHome }
    );
    assert.ok(legacy);
    assert.equal(legacy.source, 'ls-legacy');
    assert.equal(legacy.port, 52002);
    assert.equal(legacy.csrf, 'legacy-tok');
    assert.equal(legacy.lsVersion, '2.33.2');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('parseQuotaResponse parses Gemini & Claude pools, keeps argon=null when absent, and parses dedicated Argon pool when returned', () => {
  const nowMs = Date.parse('2026-11-24T08:13:51Z');
  const liveLikeResponse = {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon, Gemini 3.8 Flash',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.8673, resetTime: '2026-12-01T05:00:51Z' },
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.4815, resetTime: '2026-11-24T10:00:51Z' }
          ]
        },
        {
          displayName: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.2068, resetTime: '2026-11-25T09:29:09Z' },
            { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '2026-11-24T13:13:11Z' }
          ]
        }
      ]
    }
  };

  const parsed = parseQuotaResponse(liveLikeResponse, {
    nowMs,
    source: 'ls-daemon-json',
    lsVersion: '2.35.0',
    activeModel: 'Gemini 4 Argon (High)'
  });

  assert.equal(parsed.source, 'ls-daemon-json');
  assert.equal(parsed.lsVersion, '2.35.0');
  assert.equal(parsed.pools.argon, null, 'Argon must remain null when host does not expose an independent Argon pool');
  assert.equal(parsed.activePoolKey, 'gemini', 'Argon model falls back to shared gemini pool when pools.argon is null');

  assert.equal(parsed.pools.gemini['5h'].remainingPct, 48.2);
  assert.equal(parsed.pools.gemini['5h'].level, 'ok');
  assert.equal(parsed.pools.gemini.weekly.remainingPct, 86.7);
  assert.equal(parsed.pools.claude['5h'].remainingPct, 100);
  assert.equal(parsed.pools.claude.weekly.remainingPct, 20.7);
  assert.equal(parsed.pools.claude.weekly.level, 'warn');
  assert.equal(parsed.pools.claude.weekly.cycleTokens, null);

  // Dedicated Argon pool response (e.g. account tier with separate Argon weekly quota)
  const withArgon = parseQuotaResponse(
    {
      groups: [
        ...liveLikeResponse.response.groups,
        {
          displayName: 'Gemini 4 Argon',
          buckets: [{ bucketId: 'gemini-argon-weekly', window: 'weekly', remainingFraction: 0.08, resetTime: '2026-11-28T08:13:51Z' }]
        }
      ]
    },
    { nowMs, activeModel: 'Gemini 4 Argon (High)' }
  );
  assert.ok(withArgon.pools.argon);
  assert.equal(withArgon.pools.argon.weekly.remainingPct, 8);
  assert.equal(withArgon.pools.argon.weekly.level, 'danger');
  assert.equal(withArgon.activePoolKey, 'argon');
  assert.equal(resolveActivePoolKey('Claude Opus 5.5 (High)', withArgon.pools), 'claude');
});

test('computeQuotaForecast calculates burn-rate depletion prediction accurately for idle, warmingUp, ok, tight, and exhaust states', () => {
  const nowMs = Date.parse('2026-11-24T08:00:00Z');
  const fiveH = 5 * 60 * 60 * 1000;

  // 1. Idle (100% remaining)
  const idle = computeQuotaForecast({ available: true, disabled: false, remainingFraction: 1, resetAtMs: nowMs + fiveH - 600000 }, '5h', nowMs);
  assert.equal(idle.outlook, 'idle');
  assert.equal(idle.willExhaust, false);

  // 2. Warming up (<5m elapsed and <10% used)
  const warm = computeQuotaForecast({ available: true, disabled: false, remainingFraction: 0.96, resetAtMs: nowMs + fiveH - 120000 }, '5h', nowMs);
  assert.equal(warm.warmingUp, true);
  assert.equal(warm.forecastReady, false);

  // 3. Exhausting fast: 1 hour elapsed (20% of 5h), 60% already used -> projected 300% -> exhausts in ~40m
  const exhaust = computeQuotaForecast(
    { available: true, disabled: false, remainingFraction: 0.4, resetAtMs: nowMs + 4 * 3600000 },
    '5h',
    nowMs
  );
  assert.equal(exhaust.outlook, 'exhaust');
  assert.equal(exhaust.willExhaust, true);
  assert.equal(exhaust.pace, 'fast');
  assert.equal(exhaust.critical, true);
  assert.equal(exhaust.exhaustInMs, 2400000); // 1h * (0.4 / 0.6) = 40m
  assert.equal(exhaust.etaText, '40m');

  // 4. Steady & ok: 2.5h elapsed (50%), 30% used -> projected 60% used (40% remaining)
  const ok = computeQuotaForecast(
    { available: true, disabled: false, remainingFraction: 0.7, resetAtMs: nowMs + 2.5 * 3600000 },
    '5h',
    nowMs
  );
  assert.equal(ok.outlook, 'ok');
  assert.equal(ok.willExhaust, false);
  assert.equal(ok.projectedRemainingPct, 40);
});

test('parseHostContextUsage normalizes 8-category tokenGroups and createQuotaClient degrades gracefully when LS is offline', async () => {
  const hostCtx = parseHostContextUsage({
    update: {
      contextWindowUsage: {
        generatorMetadataIndex: 6,
        lastStepIndex: 46,
        estimatedTokensUsed: 179177,
        maxContextTokens: 512000,
        tokenGroups: [
          { name: 'Chat Messages', type: 'TOKEN_TYPE_CHAT_MESSAGES', numTokens: 158411 },
          { name: 'System Prompt', type: 'TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 6332 },
          { name: 'Tools', type: 'TOKEN_TYPE_TOOLS', numTokens: 9237 },
          { name: 'Rules', type: 'TOKEN_TYPE_RULES', numTokens: 1084 }
        ]
      }
    }
  });
  assert.ok(hostCtx);
  assert.equal(hostCtx.usedTokens, 179177);
  assert.equal(hostCtx.maxTokens, 512000);
  // Canonical order: systemPrompt -> rules -> tools -> chatMessages
  assert.deepEqual(
    hostCtx.groups.map((g) => g.key),
    ['systemPrompt', 'rules', 'tools', 'chatMessages']
  );

  // Antigravity 2.39.0 added TOKEN_TYPE_WORKFLOWS and TOKEN_TYPE_FLOWS
  const hostCtx239 = parseHostContextUsage({
    update: {
      contextWindowUsage: {
        estimatedTokensUsed: 185000,
        maxContextTokens: 512000,
        tokenGroups: [
          { name: 'Workflows', type: 'TOKEN_TYPE_WORKFLOWS', numTokens: 1200 },
          { name: 'Flows', type: 'TOKEN_TYPE_FLOWS', numTokens: 800 },
          { name: 'Chat Messages', type: 'TOKEN_TYPE_CHAT_MESSAGES', numTokens: 183000 }
        ]
      }
    }
  });
  assert.ok(hostCtx239);
  assert.deepEqual(
    hostCtx239.groups.map((g) => g.key),
    ['workflows', 'flows', 'chatMessages']
  );

  // Offline LS graceful degradation (no crash, honest source='unavailable')
  const offlineClient = createQuotaClient({
    discoverProcessesFn: async () => []
  });
  const q = await offlineClient.refreshQuota({ force: true, activeModel: 'Claude Sonnet 5.5' });
  assert.equal(q.source, 'unavailable');
  assert.equal(q.pools.gemini, null);
  assert.equal(q.pools.claude, null);
  assert.equal(q.pools.argon, null);
  const hc = await offlineClient.fetchHostContextComposition('61717dfd-1b23-4959-b443-e1caeda3d24b');
  assert.equal(hc, null);
  offlineClient.stop();
});
