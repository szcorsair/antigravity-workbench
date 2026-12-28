import test from 'node:test';
import assert from 'node:assert/strict';
import { createQuotaClient, isValidConversationId, normalizeConversationId, parseHostContextUsage } from '../core/daemon/quota-client.mjs';
import { createMetricsReader, parseLsStepsSummary } from '../core/daemon/sqlite-metrics.mjs';
import { isSupportedCascadeId } from '../core/daemon/cdp-bridge.mjs';
import { createBundleController } from '../core/daemon/paths.mjs';
import { buildUnifiedTelemetrySnapshot } from '../core/daemon/telemetry-renderer.mjs';

const cid = 'rc~Instance-1~Native.ID:42';
const contextWindowUsage = {
  estimatedTokensUsed: 8000, maxContextTokens: 10000,
  tokenGroups: ['SYSTEM_PROMPT', 'MCP_TOOLS', 'SUBAGENTS', 'SKILLS', 'PLUGINS', 'WORKFLOWS', 'TOOLS', 'CHAT_MESSAGES']
    .map(type => ({ type: 'TOKEN_TYPE_' + type, numTokens: 1000 }))
};
const usage = { inputTokens: '1000', cacheReadTokens: '500', outputTokens: '200', thinkingOutputTokens: '50', responseOutputTokens: '150' };
const gm = { stepIndices: [1], chatModel: { modelDisplayName: 'Gemini High', usage, timeToFirstToken: '1s', streamingDuration: { seconds: '2', nanos: 0 } } };
const steps = [
  { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE' },
  { type: 15, status: 3, metadata: { modelUsage: usage, generatorModel: 'Gemini High', createdAt: '2026-01-01T00:00:00Z', viewableAt: '2026-01-01T00:00:01Z', finishedGeneratingAt: '2026-01-01T00:00:03Z' } },
  { type: 132, status: 3, metadata: { startedAt: '2026-01-01T00:00:03Z', completedAt: '2026-01-01T00:00:05Z' } }
];
function fixture({ fail = false, fallback = false, count = 1, active = true, endpointLost = false, initialSteps = null } = {}) {
  let now = 100000;
  let fullyIdle = false;
  let currentSteps = initialSteps ?? Array.from({ length: count }, () => steps).flat();
  let currentGm = Array.from({ length: count }, (_, i) => ({ ...gm, stepIndices: [i * 3 + 1] }));
  const calls = [];
  const client = createQuotaClient({
    nowFn: () => now,
    discoverProcessesFn: async () => [{ pid: 42, ports: [12345] }],
    resolveCredentialFn: async () => ({ pid: 42, port: 12345, source: 'ls-daemon-json' }),
    streamFrameFn: async (server, method, body, options) => {
      calls.push({ method, body, options });
      if (endpointLost && calls.length === 1) throw Object.assign(new Error('endpoint lost'), { code: 'ECONNREFUSED' });
      if (fail) throw new Error('unavailable');
      return { update: { status: active ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE', fullyIdle, contextWindowUsage,
        mainTrajectoryUpdate: { stepsUpdate: { totalLength: currentSteps.length, steps: currentSteps.slice(-12), indices: currentSteps.map((_, i) => i).slice(-12) },
          generatorMetadatasUpdate: { totalLength: currentGm.length } } } };
    },
    rpcFn: async (server, method, body, options) => {
      calls.push({ method, body, options });
      if (method === 'GetCascadeTrajectory') return { trajectory: { generatorMetadata: currentGm, steps: currentSteps } };
      if (fallback) throw new Error('pagination failed');
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') return { generatorMetadata: currentGm.slice(body.generatorMetadataOffset, body.generatorMetadataOffset + 1) };
      if (method === 'GetCascadeTrajectorySteps') return { steps: currentSteps.slice(body.stepOffset, body.stepOffset + 2) };
      throw new Error(method);
    }
  });
  return { client, calls, finishStep: idx => { currentSteps[idx] = { ...currentSteps[idx], status: 3 }; fullyIdle = true; active = false; }, tick: ms => { now += ms; }, append: () => { currentSteps = [...currentSteps, ...steps]; currentGm = [...currentGm, { ...gm, stepIndices: [4] }]; } };
}

test('conversation IDs validate paths and preserve remote case', () => {
  const uuid = 'ABCD1234-AAAA-BBBB-CCCC-123456789ABC';
  assert.equal(normalizeConversationId(uuid), uuid.toLowerCase());
  assert.equal(normalizeConversationId(cid), cid);
  assert.equal(isSupportedCascadeId(cid), true);
  for (const invalid of ['rc~a~../b', 'rc~a~..b', 'rc~a~/b', 'rc~~b', 'rc~a~' + 'x'.repeat(200)]) {
    assert.equal(isValidConversationId(invalid), false);
    assert.equal(isSupportedCascadeId(invalid), false);
    assert.equal(normalizeConversationId(invalid), null);
  }
});

test('LS probe paginates, throttles, skips unchanged RPCs and increments', async () => {
  const f = fixture();
  const first = await f.client.fetchHostConversationMetrics(cid);
  assert.deepEqual(first.steps, steps);
  assert.deepEqual(first.generatorMetadata, [gm]);
  assert.equal(f.calls[0].body.conversationId, cid);
  assert.deepEqual(f.calls[0].body.initialStepsPageBounds, { startIndex: -12 });
  assert.equal(f.calls[0].options.timeoutMs, 6000);
  const count = f.calls.length;
  assert.equal(await f.client.fetchHostConversationMetrics(cid), first);
  assert.equal(f.calls.length, count);
  f.tick(2001);
  assert.equal(await f.client.fetchHostConversationMetrics(cid), first);
  assert.equal(f.calls.length, count + 1);
  f.append();
  f.tick(2001);
  const next = await f.client.fetchHostConversationMetrics(cid);
  assert.equal(next.generatorMetadata.length, 2);
  assert.equal(next.steps.length, 6);
  assert.notEqual(next.sig, first.sig);
  f.client.stop();
});

test('LS fallback trajectory only once and failed probes back off', async () => {
  const f = fixture({ fallback: true });
  const result = await f.client.fetchHostConversationMetrics(cid);
  assert.deepEqual(result.generatorMetadata, [gm]);
  assert.deepEqual(result.steps, steps);
  assert.equal(f.calls.filter(x => x.method === 'GetCascadeTrajectory').length, 1);
  const failed = fixture({ fail: true });
  assert.equal(await failed.client.fetchHostConversationMetrics(cid), null);
  assert.equal(await failed.client.fetchHostConversationMetrics(cid), null);
  assert.equal(failed.calls.length, 1);
  failed.tick(8001);
  assert.equal(await failed.client.fetchHostConversationMetrics(cid), null);
  assert.equal(failed.calls.length, 2);
});

test('DEBUG metadata and PROD_UI step usage produce unified remote metrics', async () => {
  const { client } = fixture();
  const data = await client.fetchHostConversationMetrics(cid);
  const reader = createMetricsReader({ getConfig: () => ({}) });
  for (const lsData of [data, { ...data, sig: 'redacted', generatorMetadata: [{ chatModel: {} }] }]) {
    const snapshot = reader.buildLsConversationMetrics(cid, lsData);
    assert.equal(snapshot.hasData, true);
    assert.equal(snapshot.speed.latestDecodeTps, 100);
    assert.equal(snapshot.tokens.totalTokens, 1700);
    assert.equal(snapshot.speed.toolDurationMs, 2000);
    assert.equal(snapshot.session.contextUsed, 8000);
    assert.equal(snapshot.session.composition.mode, 'host-8cat');
    assert.equal(snapshot.session.composition.items.length, 8);
    assert.equal(snapshot.session.rounds, 1);
    assert.equal(snapshot.turns.length, 1);
    assert.equal(snapshot.session.status, 'running');
    assert.equal(snapshot.tokens.todayTotal, null);
  }
  const empty = buildUnifiedTelemetrySnapshot({ cid, hostContext: data.hostContext, userStepIdxs: [0], totalStepsCount: 3, status: { pendingKind: 'llm' } });
  assert.equal(empty.hasData, true);
  assert.equal(empty.session.contextPct, 80);
  assert.equal(empty.session.rounds, 1);
  assert.equal(empty.session.steps, 3);
  assert.equal(empty.session.status, 'running');
  assert.equal(empty.speed.latestDecodeTps, null);
  assert.equal(empty.tokens.totalTokens, 0);
  assert.equal(buildUnifiedTelemetrySnapshot({ cid }).hasData, false);
});

test('LS reconnects once, implements idle throttle and resumes nonzero offsets', async () => {
  const f = fixture({ count: 4, active: false, endpointLost: true });
  const first = await f.client.fetchHostConversationMetrics(cid);
  assert.equal(first.steps.length, 12);
  assert.equal(f.calls.filter(x => x.method === 'StreamAgentStateUpdates').length, 2);
  const previousCalls = f.calls.length;
  f.tick(3499);
  assert.equal(await f.client.fetchHostConversationMetrics(cid), first);
  assert.equal(f.calls.length, previousCalls);
  f.append();
  f.tick(1);
  const result = await f.client.fetchHostConversationMetrics(cid);
  assert.equal(result.steps.length, 15);
  const incremental = f.calls.slice(previousCalls);
  assert.equal(incremental.find(x => x.method === 'GetCascadeTrajectoryGeneratorMetadata').body.generatorMetadataOffset, 3);
  assert.equal(incremental.find(x => x.method === 'GetCascadeTrajectorySteps').body.stepOffset, 6);
  f.client.stop();
  await f.client.fetchHostConversationMetrics(cid);
  assert.ok(f.calls.length > previousCalls + incremental.length);
});

test('LS telemetry surfaces stay enabled without node SQLite', () => {
  const controller = createBundleController({ safeMode: true, hasSqlite: false, hasLsMetrics: true });
  controller.rebuildBundleIfNeeded(true);
  const { modules } = controller.getState().activeConfig;
  assert.equal(modules.metrics, true);
  assert.equal(modules.bottomStatusBar, true);
  assert.equal(modules.turnMetrics, true);
  assert.equal(modules.sshRemote, false);
});

test('LS pagination rewinds to a previously running current-turn step outside the overlap', async () => {
  const initialSteps = [steps[0], { type: 132, status: 'CORTEX_STEP_STATUS_RUNNING' }, ...Array(14).fill(steps[2])];
  const f = fixture({ initialSteps, active: false });
  const first = await f.client.fetchHostConversationMetrics(cid);
  assert.equal(first.fullyIdle, false);
  assert.equal(first.steps[1].status, 'CORTEX_STEP_STATUS_RUNNING');
  const count = f.calls.length;
  f.finishStep(1);
  f.tick(3501);
  const next = await f.client.fetchHostConversationMetrics(cid);
  assert.equal(next.fullyIdle, true);
  assert.equal(next.steps[1].status, 3);
  assert.equal(f.calls.slice(count).find(x => x.method === 'GetCascadeTrajectorySteps').body.stepOffset, 1);
  f.client.stop();
});

test('LS metrics distinguish fully idle, previous-turn stale steps and current-turn tools', () => {
  const tool = { type: 132, status: 2, metadata: { startedAt: '2026-01-01T00:00:00Z' } };
  const reader = createMetricsReader({ getConfig: () => ({}) });
  const runStatus = 'CASCADE_RUN_STATUS_IDLE';
  const cases = [
    { steps: [steps[0], tool, steps[1], { type: 23, status: 2 }], fullyIdle: true, expected: 'idle', idx: -1 },
    { steps: [steps[0], tool, steps[0], steps[1]], fullyIdle: false, expected: 'idle', idx: -1 },
    { steps: [steps[0], tool, steps[1]], fullyIdle: false, expected: 'tool', idx: 1 },
    { steps: [steps[0], steps[1], { type: 15, status: 2, metadata: { startedAt: '2026-01-01T00:00:00Z' } }], fullyIdle: false, expected: 'llm', idx: 2 }
  ];
  for (const [i, data] of cases.entries()) {
    const summary = parseLsStepsSummary(data.steps, runStatus, { fullyIdle: data.fullyIdle });
    assert.equal(summary.status.pendingKind, data.expected);
    assert.equal(summary.compacting, false);
    assert.equal(summary.status.pendingStepIdx, data.idx);
    assert.equal(summary.status.pendingStartedAtMs, data.expected === 'idle' ? 0 : Date.parse(tool.metadata.startedAt));
    const snapshot = reader.buildLsConversationMetrics(cid, { ...data, sig: `idle-${i}`, runStatus, generatorMetadata: [gm] });
    assert.equal(snapshot.status.pendingKind, data.expected);
    assert.equal(snapshot.session.status, data.expected === 'idle' ? 'ready' : 'running');
  }
});

test('parseHostContextUsage accepts numeric TokenType and empty tokenGroups without losing used/max tokens', () => {
  const numeric = parseHostContextUsage({
    update: {
      contextWindowUsage: {
        estimatedTokensUsed: 124600,
        maxContextTokens: 1000000,
        tokenGroups: [
          { type: 1, numTokens: 4000 },
          { type: 2, numTokens: 12000 },
          { type: 7, numTokens: 108600 }
        ]
      }
    }
  });
  assert.ok(numeric);
  assert.equal(numeric.usedTokens, 124600);
  assert.equal(numeric.maxTokens, 1000000);
  assert.deepEqual(
    numeric.groups.map((g) => [g.key, g.tokens]),
    [
      ['systemPrompt', 4000],
      ['tools', 12000],
      ['chatMessages', 108600]
    ]
  );

  const withoutGroups = parseHostContextUsage({
    contextWindowUsage: { estimatedTokensUsed: 180000, maxContextTokens: 512000 }
  });
  assert.ok(withoutGroups);
  assert.equal(withoutGroups.usedTokens, 180000);
  assert.equal(withoutGroups.maxTokens, 512000);
  assert.deepEqual(withoutGroups.groups, []);

  // When hostContext has no tokenGroups, snapshot still honors host used/max (and propagates max to turns) while composition degrades honestly.
  const reader = createMetricsReader({ getConfig: () => ({}) });
  const snap = reader.buildLsConversationMetrics(cid, {
    sig: 'no-groups-remote',
    runStatus: 'CASCADE_RUN_STATUS_IDLE',
    fullyIdle: true,
    totalSteps: steps.length,
    totalGm: 1,
    hostContext: withoutGroups,
    generatorMetadata: [gm],
    steps
  });
  assert.equal(snap.session.contextUsed, 180000);
  assert.equal(snap.session.contextLimit, 512000);
  assert.equal(snap.session.composition.mode, 'sqlite-fallback');
  assert.equal(snap.turns[0].contextLimit, 512000);
});

test('fetchHostConversationMetrics preserves cached hostContext across partial frames at the same generation count', async () => {
  let now = 100000;
  let includeCtx = true;
  const client = createQuotaClient({
    nowFn: () => now,
    discoverProcessesFn: async () => [{ pid: 42, ports: [12345] }],
    resolveCredentialFn: async () => ({ pid: 42, port: 12345, source: 'ls-daemon-json' }),
    streamFrameFn: async () => ({
      update: {
        status: 'CASCADE_RUN_STATUS_IDLE',
        fullyIdle: true,
        ...(includeCtx ? { contextWindowUsage } : {}),
        mainTrajectoryUpdate: {
          stepsUpdate: { totalLength: steps.length, steps, indices: [0, 1, 2] },
          generatorMetadatasUpdate: { totalLength: 1 }
        }
      }
    }),
    rpcFn: async (server, method) => {
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') return { generatorMetadata: [gm] };
      if (method === 'GetCascadeTrajectorySteps') return { steps };
      throw new Error(method);
    }
  });
  const first = await client.fetchHostConversationMetrics(cid);
  assert.equal(first.hostContext?.usedTokens, 8000);
  assert.equal(first.hostContext?.maxTokens, 10000);
  includeCtx = false;
  now += 4000;
  const second = await client.fetchHostConversationMetrics(cid);
  assert.equal(second.hostContext?.usedTokens, 8000);
  assert.equal(second.hostContext?.maxTokens, 10000);
  client.stop();
});

test('fetchHostConversationMetrics strips heavy prompt and step payloads from remote cache', async () => {
  const heavyGm = {
    stepIndices: [1],
    chatModel: {
      modelDisplayName: 'Gemini High',
      usage,
      systemPrompt: 'X'.repeat(50000),
      promptSections: [{ title: 'rules', content: 'Y'.repeat(50000) }],
      chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 8000, maxContextTokens: 512000 }, extraBlob: 'Z'.repeat(20000) },
      timeToFirstToken: '1s',
      streamingDuration: { seconds: '2', nanos: 0 }
    },
    customMetadata: { huge: 'M'.repeat(10000) }
  };
  const heavyStep = {
    type: 132,
    status: 3,
    metadata: { startedAt: '2026-01-01T00:00:03Z', completedAt: '2026-01-01T00:00:05Z', giantTrace: 'T'.repeat(20000) },
    runCommand: { output: 'O'.repeat(50000) }
  };
  const client = createQuotaClient({
    discoverProcessesFn: async () => [{ pid: 42, ports: [12345] }],
    resolveCredentialFn: async () => ({ pid: 42, port: 12345, source: 'ls-daemon-json' }),
    streamFrameFn: async () => ({
      update: {
        status: 'CASCADE_RUN_STATUS_IDLE',
        fullyIdle: true,
        contextWindowUsage,
        mainTrajectoryUpdate: {
          stepsUpdate: { totalLength: 1, steps: [heavyStep], indices: [0] },
          generatorMetadatasUpdate: { totalLength: 1 }
        }
      }
    }),
    rpcFn: async (server, method) => {
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') return { generatorMetadata: [heavyGm] };
      if (method === 'GetCascadeTrajectorySteps') return { steps: [heavyStep] };
      throw new Error(method);
    }
  });
  const res = await client.fetchHostConversationMetrics(cid);
  assert.equal(res.generatorMetadata[0].chatModel.systemPrompt, undefined);
  assert.equal(res.generatorMetadata[0].chatModel.promptSections, undefined);
  assert.equal(res.generatorMetadata[0].chatModel.chatStartMetadata.contextWindowMetadata.maxContextTokens, 512000);
  assert.equal(res.steps[0].runCommand, undefined);
  assert.equal(res.steps[0].metadata.giantTrace, undefined);
  assert.equal(res.steps[0].metadata.completedAt, '2026-01-01T00:00:05Z');
  client.stop();
});

test('multi-frame stream preserves initial trajectory totals across delta frames, auto-rehydrates cold sessions, and emits fast onPartial preview', async () => {
  const http = await import('node:http');
  const encodeConnectFrame = (obj, flags = 0) => {
    const raw = obj === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(obj), 'utf8');
    const buf = Buffer.alloc(5 + raw.length);
    buf[0] = flags;
    buf.writeUInt32BE(raw.length, 1);
    raw.copy(buf, 5);
    return buf;
  };

  let streamCallCount = 0;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      if (req.url.endsWith('/StreamAgentStateUpdates')) {
        streamCallCount += 1;
        const jsonStart = body.indexOf('{');
        const parsedReq = jsonStart >= 0 ? JSON.parse(body.slice(jsonStart)) : {};
        res.writeHead(200, { 'Content-Type': 'application/connect+json' });
        if (parsedReq.disableRehydration === true) {
          // Cold unhydrated remote conversation returns empty frame on disableRehydration: true
          res.end(encodeConnectFrame({ update: { status: 'CASCADE_RUN_STATUS_IDLE', fullyIdle: true } }));
          return;
        }
        // Rehydrated stream: frame 0 empty keepalive, frame 1 trajectory totals without context, frame 2 delta context with empty stepsUpdate
        res.write(encodeConnectFrame(null, 0));
        res.write(
          encodeConnectFrame({
            update: {
              status: 'CASCADE_RUN_STATUS_IDLE',
              fullyIdle: true,
              mainTrajectoryUpdate: {
                stepsUpdate: { totalLength: 6, steps: steps.slice(-2), indices: [4, 5] },
                generatorMetadatasUpdate: { totalLength: 2, generatorMetadatas: [gm], indices: [1] }
              }
            }
          })
        );
        setTimeout(() => {
          res.write(
            encodeConnectFrame({
              update: {
                contextWindowUsage,
                mainTrajectoryUpdate: { stepsUpdate: {} }
              }
            })
          );
          res.end(encodeConnectFrame({}, 2));
        }, 15);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.end(JSON.stringify({ generatorMetadata: [gm, { ...gm, stepIndices: [4] }] }));
      } else if (req.url.endsWith('/GetCascadeTrajectorySteps')) {
        res.end(JSON.stringify({ steps: [...steps, ...steps] }));
      } else {
        res.end('{}');
      }
    });
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  try {
    const client = createQuotaClient({
      discoverProcessesFn: async () => [{ pid: 99, ports: [port] }],
      resolveCredentialFn: async () => ({ pid: 99, port, csrf: 'tok', source: 'ls-daemon-json' }),
      probePortFn: async () => true
    });
    const partials = [];
    const res = await client.fetchHostConversationMetrics(cid, {
      force: true,
      onPartial: (p) => partials.push(p)
    });
    assert.equal(streamCallCount, 2, 'should retry once with disableRehydration=false when cold session returns empty');
    assert.equal(partials.length, 1, 'should emit immediate partial preview before full history pagination');
    assert.equal(partials[0].hostContext?.usedTokens, 8000);
    assert.ok(res);
    assert.equal(res.totalSteps, 6, 'delta frame must not wipe first frame totalSteps');
    assert.equal(res.totalGm, 2, 'delta frame must not wipe first frame totalGm');
    assert.equal(res.steps.length, 6);
    assert.equal(res.generatorMetadata.length, 2);
    assert.equal(res.hostContext?.usedTokens, 8000);
    client.stop();
  } finally {
    srv.close();
  }
});

test('SQLite parseConversationMetrics surfaces running status and hostContext for newly started first-turn conversations', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-first-turn-'));
  const localCid = '11111111-2222-3333-4444-555555555555';
  const dbFile = path.join(tmpDir, `${localCid}.db`);
  try {
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, size INTEGER, data BLOB);');
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB, error_details BLOB);');
    db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)').run(0, 14, 3);
    db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)').run(1, 15, 2);
    db.close();

    const reader = createMetricsReader({
      getDatabaseSync: () => DatabaseSync,
      getConfig: () => ({})
    });
    const hostCtx = {
      usedTokens: 18500,
      maxTokens: 512000,
      groups: [{ key: 'systemPrompt', label: '系统提示词', tokens: 18500 }]
    };
    const snap = reader.parseConversationMetrics(localCid, tmpDir, {
      hostContext: hostCtx,
      includePeriodTotals: false
    });
    assert.equal(snap.hasData, true);
    assert.equal(snap.session.status, 'running');
    assert.equal(snap.status.pendingKind, 'llm');
    assert.equal(snap.session.contextUsed, 18500);
    assert.equal(snap.session.contextLimit, 512000);
    assert.equal(snap.session.rounds, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
