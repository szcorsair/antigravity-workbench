import test from 'node:test';
import assert from 'node:assert/strict';
import { createQuotaClient, isValidConversationId, normalizeConversationId } from '../core/daemon/quota-client.mjs';
import { createMetricsReader } from '../core/daemon/sqlite-metrics.mjs';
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
function fixture({ fail = false, fallback = false, count = 1, active = true, endpointLost = false } = {}) {
  let now = 100000;
  let currentSteps = Array.from({ length: count }, () => steps).flat();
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
      return { update: { status: active ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE', contextWindowUsage,
        mainTrajectoryUpdate: { stepsUpdate: { totalLength: currentSteps.length, steps: currentSteps, indices: currentSteps.map((_, i) => i) },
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
  return { client, calls, tick: ms => { now += ms; }, append: () => { currentSteps = [...currentSteps, ...steps]; currentGm = [...currentGm, { ...gm, stepIndices: [4] }]; } };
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
