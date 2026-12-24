/**
 * tests/protobuf-telemetry.test.mjs — Unit tests for Protobuf wire decoding, retry log parsing & unified telemetry normalizers
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.AG_DAEMON_LIBRARY = '1';

const {
  parseProto,
  parseGenMetadataRow,
  extractMaxStepIdx,
  extractProtoLeafStrings,
  extractStep17Message,
  isCancelText,
  readRecentLsRetryInfo
} = await import('../core/daemon.mjs');

const { extractStepTimingMs } = await import('../core/daemon/protobuf.mjs');

const {
  fmtTok,
  computeSegPcts,
  classifyContextLevel,
  computeMedian,
  unionIntervalMs,
  buildStepBuckets,
  summarizeSpeedMetrics,
  buildTurnSummaries
} = await import('../core/daemon/telemetry-renderer.mjs');

function encodeVarint(num) {
  const bytes = [];
  let n = BigInt(num);
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function fieldVarint(fn, val) {
  return Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(val)]);
}

function fieldBytes(fn, bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(buf.length), buf]);
}

test('parseGenMetadataRow decodes token usage, TTFT, streaming duration, model name, and step indices', () => {
  const usage = Buffer.concat([
    fieldVarint(2, 2400),
    fieldVarint(3, 600),
    fieldVarint(4, 150),
    fieldVarint(5, 18000),
    fieldVarint(9, 250),
    fieldVarint(10, 350)
  ]);
  const ctxMeta = Buffer.concat([fieldVarint(1, 20400), fieldVarint(4, 512000)]);
  const chatStart = fieldBytes(10, ctxMeta);
  const ttft = Buffer.concat([fieldVarint(1, 1), fieldVarint(2, 250000000)]);
  const stream = Buffer.concat([fieldVarint(1, 2), fieldVarint(2, 500000000)]);
  const meta17 = Buffer.concat([fieldVarint(5, 1), fieldBytes(3, 'Model unavailable')]);
  const chat = Buffer.concat([
    fieldBytes(4, usage),
    fieldBytes(9, chatStart),
    fieldBytes(11, ttft),
    fieldBytes(12, stream),
    fieldBytes(21, 'Gemini 4 Hydrogen (XHigh)'),
    fieldBytes(17, meta17)
  ]);
  const packedSteps = Buffer.concat([encodeVarint(14), encodeVarint(16), encodeVarint(15)]);
  const top = Buffer.concat([fieldBytes(1, chat), fieldBytes(2, packedSteps)]);

  const parsed = parseGenMetadataRow({ idx: 7, data: top });
  assert.equal(parsed.idx, 7);
  assert.equal(parsed.inTok, 2400);
  assert.equal(parsed.outTok, 600);
  assert.equal(parsed.cacheWrite, 150);
  assert.equal(parsed.cacheRead, 18000);
  assert.equal(parsed.ctx, 20550);
  assert.equal(parsed.estimatedCtxUsed, 20400);
  assert.equal(parsed.maxCtx, 512000);
  assert.equal(parsed.maxStepIdx, 16);
  assert.equal(parsed.modelName, 'Gemini 4 Hydrogen (Extra High)');
  assert.equal(parsed.thinkTok, 250);
  assert.equal(parsed.respTok, 350);
  assert.equal(parsed.ttft, 1.25);
  assert.equal(parsed.stream, 2.5);
  assert.equal(parsed.totDur, 3.75);
  assert.equal(parsed.errCode, 1);
  assert.equal(parsed.errMsg, 'Model unavailable');
});

test('extractStepTimingMs decodes createdAt (field 1) and completedAt (field 8) timestamps from step metadata', () => {
  const ts1 = Buffer.concat([fieldVarint(1, 1763968805), fieldVarint(2, 811000000)]);
  const ts8 = Buffer.concat([fieldVarint(1, 1763968807), fieldVarint(2, 311000000)]);
  const meta = Buffer.concat([fieldBytes(1, ts1), fieldBytes(8, ts8)]);
  const timing = extractStepTimingMs(new Uint8Array(meta));
  assert.equal(timing.startMs, 1763968805811);
  assert.equal(timing.completedMs, 1763968807311);
  assert.equal(timing.completedMs - timing.startMs, 1500);
});

test('extractMaxStepIdx handles both single varint and packed varint buffer', () => {
  assert.equal(extractMaxStepIdx(42), 42);
  assert.equal(extractMaxStepIdx(Buffer.concat([encodeVarint(3), encodeVarint(99), encodeVarint(18)])), 99);
  assert.equal(extractMaxStepIdx(Buffer.alloc(0)), -1);
});

test('extractStep17Message extracts clean error leaf string and strips trailing UUID artifacts', () => {
  const uuid = 'a1a51091-fd1b-437d-a034-e4dbc428c4ca-17';
  const innerErr = Buffer.concat([
    fieldBytes(1, 'API error: TLS handshake timeout'),
    fieldBytes(2, uuid)
  ]);
  const payload = fieldBytes(1, innerErr);
  const leaves = extractProtoLeafStrings(new Uint8Array(payload));
  assert.ok(leaves.includes('API error: TLS handshake timeout'));
  assert.ok(!leaves.some((s) => s.includes(uuid)));

  const msg = extractStep17Message({ step_payload: payload });
  assert.equal(msg, 'API error: TLS handshake timeout');
});

test('isCancelText distinguishes user cancellations from real service errors', () => {
  assert.equal(isCancelText('context canceled'), true);
  assert.equal(isCancelText('rpc error: code = Canceled desc = context canceled'), true);
  assert.equal(isCancelText('Cancelled by user'), true);
  assert.equal(isCancelText('API request failed (503 Service Unavailable)'), false);
});

test('readRecentLsRetryInfo parses unanchored google.Init prefix lines and ignores telemetry noise', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-codex-log-'));
  const logFile = path.join(tmpDir, 'language_server.log');
  try {
    const now = new Date();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const hh = String(now.getHours()).padStart(2, '0');
    const mi = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const lines = [
      `ERROR: logging before google.Init: I${mm}${dd} ${hh}:${mi}:${ss}.123456 999 executor.go:42] Run: attempt 6 failed (Model unavailable), retrying in 13s`,
      `I${mm}${dd} ${hh}:${mi}:${ss}.999999 999 llm_monitor.go:10] play.googleapis.com/log CallWithRetry: attempt 1 failed (noise), retrying in 1s`
    ];
    fs.writeFileSync(logFile, lines.join('\n') + '\n', 'utf8');

    const info = readRecentLsRetryInfo(logFile, now.getTime() - 10000, now);
    assert.ok(info);
    assert.equal(info.attempt, 6);
    assert.equal(info.reason, 'Model unavailable');
    assert.equal(info.delay, '13s');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('telemetry normalizers compute unified thresholds, medians, union intervals, stepBuckets, speed, and turns', () => {
  assert.equal(classifyContextLevel(74.9), 'normal');
  assert.equal(classifyContextLevel(75.0), 'warning');
  assert.equal(classifyContextLevel(89.9), 'warning');
  assert.equal(classifyContextLevel(90.0), 'critical');

  assert.equal(computeMedian([300, 100, 200]), 200);
  assert.equal(computeMedian([100, 200, 400, 500]), 300);
  assert.equal(computeMedian([]), null);

  assert.equal(
    unionIntervalMs([
      [1000, 2500],
      [2000, 3500],
      [5000, 6200]
    ]),
    3700
  );

  const buckets = buildStepBuckets({ 14: 3, 15: 12, 23: 1, 101: 4, 132: 18 });
  assert.deepEqual(
    buckets.map((b) => [b.key, b.count]),
    [
      ['user', 3],
      ['planner', 12],
      ['tool', 18],
      ['compaction', 1],
      ['other', 4]
    ]
  );

  const pcts = computeSegPcts([10, 990], 100, 2);
  assert.ok(pcts[0] >= 2);
  assert.ok(Math.abs(pcts[0] + pcts[1] - 100) < 0.3);

  const valid = [
    {
      idx: 0,
      inTok: 1000,
      outTok: 200,
      cacheWrite: 0,
      cacheRead: 9000,
      ctx: 10000,
      estimatedCtxUsed: null,
      maxCtx: 512000,
      maxStepIdx: 3,
      modelName: 'Gemini 4 Hydrogen (Extra High)',
      thinkTok: 50,
      respTok: 150,
      ttft: 0.8,
      stream: 1.0,
      totDur: 1.8
    },
    {
      idx: 1,
      inTok: 500,
      outTok: 300,
      cacheWrite: 100,
      cacheRead: 11400,
      ctx: 12000,
      estimatedCtxUsed: 11900,
      maxCtx: 512000,
      maxStepIdx: 5,
      modelName: 'Gemini 4 Hydrogen (Extra High)',
      thinkTok: 100,
      respTok: 200,
      ttft: 1.2,
      stream: 2.0,
      totDur: 3.2
    }
  ];

  const speed = summarizeSpeedMetrics(valid, 1450);
  // valid[0] has stream=1.0s (<2.0s buffered burst window), so only valid[1] (stream=2.0s, out=300) counts for sustained decode
  assert.equal(speed.latestDecodeTps, 150);
  assert.equal(speed.sessionDecodeTps, 150);
  assert.equal(speed.e2eTps, 100);
  assert.equal(speed.latestE2eTps, 93.8);
  assert.equal(speed.ttftLatestMs, 1200);
  assert.equal(speed.ttftP50Ms, 1000);
  assert.equal(speed.peakDecodeTps, 150);
  assert.equal(speed.modelDurationMs, 5000);
  assert.equal(speed.toolDurationMs, 1450);
  assert.deepEqual(speed.samples, [111.1, 93.8]);

  const turns = buildTurnSummaries(valid, [1], 0, 256000);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].turnIndex, 1);
  assert.equal(turns[0].stepCount, 2);
  assert.equal(turns[0].decodeTps, 150);
  assert.equal(turns[0].e2eTps, 100);
  assert.equal(turns[0].ttftMs, 1200);
  assert.equal(turns[0].totalTokens, 22500);
  // cacheRead=20400 / inputAll=22000 = 92.7%
  assert.equal(turns[0].cacheHitRate, 92.7);
  assert.equal(turns[0].contextUsed, 11900);
  assert.equal(turns[0].contextLevel, 'normal');

  // Server-buffered short tool-call bursts (<2s stream) must not inflate decodeTps / peakDecodeTps
  const burstySession = [
    { outTok: 4347, thinkTok: 4203, respTok: 144, ttft: 8.5, stream: 38.23, totDur: 46.73, maxStepIdx: 2 },
    { outTok: 241, thinkTok: 56, respTok: 185, ttft: 13.19, stream: 0.61, totDur: 13.8, maxStepIdx: 4 },
    { outTok: 177, thinkTok: 28, respTok: 149, ttft: 17.97, stream: 0.61, totDur: 18.58, maxStepIdx: 6 }
  ];
  const burstSpeed = summarizeSpeedMetrics(burstySession, 0);
  assert.equal(burstSpeed.e2eTps, 60.2);
  assert.equal(burstSpeed.latestE2eTps, 9.5);
  assert.equal(burstSpeed.sessionDecodeTps, 113.7);
  assert.equal(burstSpeed.peakDecodeTps, 113.7);
  assert.equal(burstSpeed.latestDecodeTps, null);
  assert.deepEqual(burstSpeed.samples, [93, 17.5, 9.5]);

  // All-short session has honest null decodeTps/peakDecodeTps while preserving real e2eTps
  const shortOnly = summarizeSpeedMetrics([burstySession[1], burstySession[2]], 0);
  assert.equal(shortOnly.e2eTps, 12.9);
  assert.equal(shortOnly.sessionDecodeTps, null);
  assert.equal(shortOnly.peakDecodeTps, null);
  assert.equal(shortOnly.latestDecodeTps, null);

  assert.equal(fmtTok(1500), '1.5k');
  assert.equal(fmtTok(1500000), '1.50M');
  assert.equal(typeof parseProto, 'function');
});
