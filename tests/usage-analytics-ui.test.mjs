/**
 * tests/usage-analytics-ui.test.mjs — Frontend Usage & Analytics + Routing Prediction UI Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

class FakeEl {
  constructor(tag, opts = {}) {
    this.nodeType = 1;
    this.tagName = String(tag || 'DIV').toUpperCase();
    this.id = opts.id || '';
    this.className = opts.className || '';
    this.attrs = new Map(Object.entries(opts.attrs || {}));
    if (this.id) this.attrs.set('id', this.id);
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this.style = { removeProperty() {} };
    this._listeners = new Map();
    this._innerHTML = '';
    this.textContent = '';
    this.value = '';
    this.disabled = false;
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur._isRoot) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  get nextSibling() {
    if (!this.parentElement) return null;
    const i = this.parentElement.children.indexOf(this);
    return i >= 0 ? this.parentElement.children[i + 1] || null : null;
  }
  get nextElementSibling() {
    return this.nextSibling;
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(val) {
    this._innerHTML = String(val || '');
    this.children = [];
    const tagRe = /<(button|tr|input|select|div|span|section)\b([^>]*)>/gi;
    let m;
    while ((m = tagRe.exec(this._innerHTML)) !== null) {
      const tag = m[1].toUpperCase();
      const attrStr = m[2] || '';
      const attrs = {};
      const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        attrs[am[1]] = am[2] !== undefined ? am[2] : '';
      }
      const ch = new FakeEl(tag, { id: attrs.id || '', className: attrs.class || '', attrs });
      this.appendChild(ch);
    }
  }
  appendChild(c) {
    if (c.parentElement) c.parentElement.removeChild(c);
    c.parentElement = this;
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  insertBefore(c, ref) {
    if (c.parentElement) c.parentElement.removeChild(c);
    c.parentElement = this;
    c.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, c);
    else this.children.push(c);
    return c;
  }
  removeChild(c) {
    const i = this.children.indexOf(c);
    if (i >= 0) this.children.splice(i, 1);
    c.parentElement = null;
    c.parentNode = null;
  }
  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
    if (k === 'id') this.id = String(v);
    if (k === 'class') this.className = String(v);
  }
  getAttribute(k) {
    if (k === 'id') return this.id || null;
    if (k === 'class') return this.className || null;
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }
  hasAttribute(k) {
    return this.getAttribute(k) !== null;
  }
  removeAttribute(k) {
    this.attrs.delete(k);
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const l = this._listeners.get(type);
    if (!l) return;
    const i = l.indexOf(fn);
    if (i >= 0) l.splice(i, 1);
  }
  dispatchEvent(ev) {
    const e = Object.assign({ target: this, preventDefault() {}, stopPropagation() {} }, ev);
    let cur = this;
    while (cur) {
      for (const fn of (cur._listeners.get(e.type) || []).slice()) fn(e);
      cur = cur.parentElement;
    }
  }
  click() {
    this.dispatchEvent({ type: 'click' });
  }
  matches(sel) {
    for (let part of String(sel || '').split(',').map((s) => s.trim())) {
      if (this.id && part.includes(':not(#' + this.id + ')')) continue;
      part = part.replace(/:not\(#[\w-]+\)/g, '');
      if (!part) continue;
      if (part.startsWith('#') && this.id === part.slice(1)) return true;
      if (/^[a-z]+$/i.test(part) && this.tagName === part.toUpperCase()) return true;
      const clsMatch = part.match(/^\.([a-zA-Z0-9_-]+)$/);
      if (clsMatch && this.className.split(/\s+/).includes(clsMatch[1])) return true;
      const attrExact = part.match(/^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/);
      if (attrExact && this.getAttribute(attrExact[1]) === attrExact[2]) return true;
      const attrPrefix = part.match(/^\[([a-zA-Z0-9_-]+)\^="([^"]*)"\]$/);
      if (attrPrefix && String(this.getAttribute(attrPrefix[1]) || '').startsWith(attrPrefix[2])) return true;
      const attrPresence = part.match(/^\[([a-zA-Z0-9_-]+)\]$/);
      if (attrPresence && this.hasAttribute(attrPresence[1])) return true;
    }
    return false;
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (cur.matches && cur.matches(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
}

test('69-usage-analytics mounts in Settings modal, renders quota strip & routing prediction card, switches models, and coordinates with Codex Settings tab', async () => {
  const headEl = new FakeEl('head');
  const bodyEl = new FakeEl('body');
  bodyEl._isRoot = true;

  // Build mock Antigravity Settings modal DOM
  const dialog = new FakeEl('div', { className: 'settings-modal-container', attrs: { role: 'dialog', 'data-ag-codex-settings-open': '1' } });
  const split = new FakeEl('div', { className: 'relative flex w-full h-full', attrs: { 'data-split-root': 'true' } });
  const sidebar = new FakeEl('div', { attrs: { 'data-testid': 'settings-sidebar' } });
  const listRoot = new FakeEl('div');
  const navGroup = new FakeEl('div');
  const nativeBtn = new FakeEl('button', { attrs: { 'data-testid': 'settings-nav-item-General' } });
  navGroup.appendChild(nativeBtn);
  listRoot.appendChild(navGroup);
  sidebar.appendChild(listRoot);
  const rightPane = new FakeEl('div');
  const scroller = new FakeEl('div', { attrs: { 'data-testid': 'settings-main-scroller' } });
  rightPane.appendChild(scroller);
  split.appendChild(sidebar);
  split.appendChild(rightPane);
  dialog.appendChild(split);
  bodyEl.appendChild(dialog);

  const docListeners = new Map();
  const fakeDoc = {
    head: headEl,
    body: bodyEl,
    hidden: false,
    activeElement: null,
    documentElement: new FakeEl('html'),
    getElementById(id) {
      return headEl.querySelector(`#${id}`) || bodyEl.querySelector(`#${id}`);
    },
    createElement: (tag) => new FakeEl(tag),
    getElementsByTagName: (t) => (t === 'head' ? [headEl] : []),
    querySelector: (s) => bodyEl.querySelector(s),
    querySelectorAll: (s) => bodyEl.querySelectorAll(s),
    createTreeWalker: () => ({ nextNode: () => false }),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const l = docListeners.get(type);
      if (!l) return;
      const i = l.indexOf(fn);
      if (i >= 0) l.splice(i, 1);
    },
    dispatchEvent(ev) {
      for (const fn of (docListeners.get(ev.type) || []).slice()) fn(ev);
    }
  };

  const sampleResponse = {
    ok: true,
    sqliteAvailable: true,
    generatedAtMs: Date.UTC(2026, 11, 9, 12, 0, 0),
    scanStats: { totalDbs: 10, parsedDbs: 10, cachedDbs: 0, failedDbs: 0, scanMs: 12 },
    range: '7d',
    isHourly: false,
    window: { days: 7, startDay: '2026-12-03', endDay: '2026-12-09', dayKeys: ['2026-12-08', '2026-12-09'] },
    kpis: {
      totalTok: 500000, inTok: 80000, outTok: 40000, thinkTok: 20000, respTok: 20000,
      cacheRead: 380000, cacheWrite: 0, calls: 42, activeChats: 5, cacheHitRate: 82.6, avgTps: 148.4, avgTtftSec: 5.6,
      estCostUsd: 12.34, prevPeriodEstCostUsd: 10.0, pricedCalls: 42, unpricedCalls: 0, unpricedModels: [], hasClaudeNoCacheWrite: true
    },
    quota: {
      source: 'ls-daemon-json',
      fetchedAtMs: Date.UTC(2026, 11, 9, 12, 0, 0),
      activePoolKey: 'gemini',
      pools: {
        gemini: { label: 'Gemini 4 / 3.8', '5h': { remainingPct: 86, resetAtMs: Date.now() + 7200000 }, weekly: { remainingPct: 64, resetAtMs: Date.now() + 86400000 * 3 } },
        claude: { label: 'Claude / GPT', '5h': { remainingPct: 100 }, weekly: { remainingPct: 92 } },
        argon: null
      }
    },
    weeklyLedger: {
      generatedAtMs: Date.UTC(2026, 11, 9, 12, 0, 0),
      activePoolKey: 'gemini',
      formula: { inWeight: 1, cacheWriteWeight: 1.25, cacheReadWeight: 0.1, outWeight: 5 },
      pools: {
        gemini: {
          key: 'gemini',
          label: 'Gemini',
          hasOfficialAnchor: true,
          current: {
            cycleId: 'gemini:cur',
            startMs: Date.UTC(2026, 11, 6, 1, 48, 0),
            endMs: Date.UTC(2026, 11, 13, 1, 48, 0),
            isCurrent: true,
            anchorSource: 'official_quota',
            poolUsedPct: 36,
            poolRemainingPct: 64,
            weightedDeltaPct: 12.5,
            costDeltaPct: 15.6,
            calls: 128,
            chats: 9,
            uncachedInTok: 120000,
            cacheRead: 950000,
            cacheHitRate: 88.8,
            outTok: 62000,
            thinkTok: 28000,
            respTok: 34000,
            weightedTok: 525000,
            estCostUsd: 1.85,
            pricedCalls: 128,
            unpricedCalls: 0,
            hasClaudeNoCacheWrite: false,
            errCount: 1,
            models: [{ model: 'Gemini 4 Neon', calls: 120, outTok: 60000, uncachedInTok: 115000, cacheRead: 920000, weightedTok: 507000, estCostUsd: 1.79, unpricedCalls: 0 }]
          },
          cycles: [
            {
              cycleId: 'gemini:cur',
              startMs: Date.UTC(2026, 11, 6, 1, 48, 0),
              endMs: Date.UTC(2026, 11, 13, 1, 48, 0),
              isCurrent: true,
              anchorSource: 'official_quota',
              poolUsedPct: 36,
              poolRemainingPct: 64,
              weightedDeltaPct: 12.5,
              costDeltaPct: 15.6,
              calls: 128,
              chats: 9,
              uncachedInTok: 120000,
              cacheRead: 950000,
              cacheHitRate: 88.8,
              outTok: 62000,
              thinkTok: 28000,
              respTok: 34000,
              weightedTok: 525000,
              estCostUsd: 1.85,
              pricedCalls: 128,
              unpricedCalls: 0,
              hasClaudeNoCacheWrite: false,
              errCount: 1,
              models: [{ model: 'Gemini 4 Neon', calls: 120, outTok: 60000, uncachedInTok: 115000, cacheRead: 920000, weightedTok: 507000, estCostUsd: 1.79, unpricedCalls: 0 }]
            },
            { cycleId: 'gemini:w1', startMs: Date.UTC(2026, 10, 29, 1, 48, 0), endMs: Date.UTC(2026, 11, 6, 1, 48, 0), isCurrent: false, anchorSource: 'projected_from_anchor', poolUsedPct: null, poolRemainingPct: null, weightedDeltaPct: null, calls: 98, chats: 7, uncachedInTok: 100000, cacheRead: 700000, cacheHitRate: 87.5, outTok: 50000, thinkTok: 22000, respTok: 28000, weightedTok: 420000, errCount: 0, models: [] },
            { cycleId: 'gemini:w2', startMs: Date.UTC(2026, 10, 22, 1, 48, 0), endMs: Date.UTC(2026, 10, 29, 1, 48, 0), isCurrent: false, anchorSource: 'projected_from_anchor', poolUsedPct: null, poolRemainingPct: null, weightedDeltaPct: null, calls: 60, chats: 4, uncachedInTok: 50000, cacheRead: 400000, cacheHitRate: 88.9, outTok: 30000, thinkTok: 12000, respTok: 18000, weightedTok: 240000, errCount: 0, models: [] },
            { cycleId: 'gemini:w3', startMs: Date.UTC(2026, 10, 15, 1, 48, 0), endMs: Date.UTC(2026, 10, 22, 1, 48, 0), isCurrent: false, anchorSource: 'projected_from_anchor', poolUsedPct: null, poolRemainingPct: null, weightedDeltaPct: null, calls: 40, chats: 3, uncachedInTok: 40000, cacheRead: 300000, cacheHitRate: 88.2, outTok: 20000, thinkTok: 8000, respTok: 12000, weightedTok: 170000, errCount: 0, models: [] },
            { cycleId: 'gemini:w4', startMs: Date.UTC(2026, 10, 8, 1, 48, 0), endMs: Date.UTC(2026, 10, 15, 1, 48, 0), isCurrent: false, anchorSource: 'projected_from_anchor', poolUsedPct: null, poolRemainingPct: null, weightedDeltaPct: null, calls: 15, chats: 2, uncachedInTok: 10000, cacheRead: 100000, cacheHitRate: 90.9, outTok: 8000, thinkTok: 3000, respTok: 5000, weightedTok: 60000, errCount: 0, models: [] }
          ]
        },
        claude: {
          key: 'claude',
          label: 'Claude / GPT',
          hasOfficialAnchor: true,
          current: {
            cycleId: 'claude:cur',
            startMs: Date.UTC(2026, 11, 5, 17, 0, 0),
            endMs: Date.UTC(2026, 11, 12, 17, 0, 0),
            isCurrent: true,
            anchorSource: 'official_quota',
            poolUsedPct: 8,
            poolRemainingPct: 92,
            weightedDeltaPct: null,
            calls: 19,
            chats: 3,
            uncachedInTok: 24000,
            cacheRead: 180000,
            cacheHitRate: 88.2,
            outTok: 14000,
            thinkTok: 6000,
            respTok: 8000,
            weightedTok: 112000,
            errCount: 0,
            models: [{ model: 'Claude Opus 5.5', calls: 19, outTok: 14000, uncachedInTok: 24000, cacheRead: 180000, weightedTok: 112000 }]
          },
          cycles: [
            {
              cycleId: 'claude:cur',
              startMs: Date.UTC(2026, 11, 5, 17, 0, 0),
              endMs: Date.UTC(2026, 11, 12, 17, 0, 0),
              isCurrent: true,
              anchorSource: 'official_quota',
              poolUsedPct: 8,
              poolRemainingPct: 92,
              weightedDeltaPct: null,
              calls: 19,
              chats: 3,
              uncachedInTok: 24000,
              cacheRead: 180000,
              cacheHitRate: 88.2,
              outTok: 14000,
              thinkTok: 6000,
              respTok: 8000,
              weightedTok: 112000,
              errCount: 0,
              models: [{ model: 'Claude Opus 5.5', calls: 19, outTok: 14000, uncachedInTok: 24000, cacheRead: 180000, weightedTok: 112000 }]
            }
          ]
        }
      }
    },
    filterOptions: { models: ['Gemini 4 Neon'], projects: ['proj-alpha'], efforts: ['xhigh'] },
    history: {
      days: [
        { date: '2026-12-08', total: 200000, breakdown: {}, detail: { inTok: 30000, cacheRead: 150000, cacheWrite: 0, outTok: 20000, thinkTok: 10000, calls: 20, durSec: 120, avgTps: 140, chats: 3 } },
        { date: '2026-12-09', total: 300000, breakdown: {}, detail: { inTok: 50000, cacheRead: 230000, cacheWrite: 0, outTok: 20000, thinkTok: 10000, calls: 22, durSec: 130, avgTps: 155, chats: 2 } }
      ],
      hours: [],
      series: [],
      grandTotal: 500000
    },
    heatmap: {
      hourly: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ tok: 0, calls: 0 }))),
      calendar: { days: [{ date: '2026-12-09', tok: 300000, calls: 22 }], activeDays: 1, maxStreak: 1, currentStreak: 1 }
    },
    distributions: {
      model: [{ key: 'Gemini 4 Neon', label: 'Gemini 4 Neon', totalTok: 500000, calls: 42, shareTok: 100, shareCalls: 100, estCostUsd: 12.34, shareCost: 100, unpricedCalls: 0 }],
      project: [{ key: 'proj-alpha', label: 'proj-alpha', totalTok: 500000, calls: 42, shareTok: 100, shareCalls: 100, estCostUsd: 12.34, shareCost: 100, unpricedCalls: 0 }],
      effort: [{ key: 'xhigh', label: 'xhigh', totalTok: 500000, calls: 42, shareTok: 100, shareCalls: 100, estCostUsd: 12.34, shareCost: 100, unpricedCalls: 0 }],
      tokenType: [{ key: 'cacheRead', label: 'cacheRead', totalTok: 380000, calls: 0, shareTok: 76, shareCalls: 0 }]
    },
    routingAnalysis: {
      verdict: 'clean',
      summary: { totalCalls: 42, sustSamples: 38, fieldMismatchCount: 0, unexplainedSwitches: 0, unexplainedDowngrades: 0, planModeSwitches: 2, userTurnSwitches: 1, fastClusterVerdict: 'batch_burst' },
      fieldMismatches: { count: 0, samples: [] },
      transitions: {
        total: 2, planModeCount: 2, userTurnCount: 0, unexplainedCount: 0, unexplainedDowngrades: 0,
        samples: [{ chatId: '11111111-1111-4111-8111-111111111111', fallbackTitle: 'Test', ms: Date.UTC(2026, 11, 9, 11, 0, 0), fromModel: 'Gemini 4 Neon (Extra High)', toModel: 'Gemini 4 Neon (Medium)', cause: 'plan_mode', direction: 'downgrade' }]
      },
      models: [
        {
          model: 'Gemini 4 Neon (Extra High)', baseModel: 'Gemini 4 Neon', effort: 'xhigh',
          calls: 36, sustSamples: 32, weightedTps: 145.2,
          tps: { p25: 122, p50: 148.4, p75: 183, p90: 240 },
          buckets: { lt50: 0, b50_100: 3, b100_150: 14, b150_200: 10, b200_300: 4, gt300: 1 },
          ttftP50: 5.6, ttftP90: 8.2, outTokP50: 920, thinkTokP50: 460, thinkRatioP50: 0.52,
          fastAudit: { status: 'batch_burst', threshold: 250, fast: { count: 4, sharePct: 12.5, ttftP50: 5.6, streamP50: 0.9, e2eTpsP50: 46.6, thinkRatioP50: 0.45 }, normal: { count: 28, ttftP50: 5.65, streamP50: 9.8, e2eTpsP50: 87.0, thinkRatioP50: 0.53 } },
          dailySeries: [{ day: '2026-12-08', samples: 16, p50Tps: 144, weightedTps: 141, ttftP50: 5.5, thinkRatioP50: 0.51 }, { day: '2026-12-09', samples: 16, p50Tps: 152, weightedTps: 149, ttftP50: 5.7, thinkRatioP50: 0.54 }],
          drift: { status: 'stable', baselineTps: 142, recentTps: 152, baselineTtft: 5.5, recentTtft: 5.7, baselineThinkRatio: 0.52, recentThinkRatio: 0.54, recentDays: 1 }
        },
        {
          model: 'Claude Opus 5.5 (Medium)', baseModel: 'Claude Opus 5.5', effort: 'medium',
          calls: 6, sustSamples: 6, weightedTps: 118.7,
          tps: { p25: 102, p50: 113.6, p75: 125, p90: 134 },
          buckets: { lt50: 0, b50_100: 1, b100_150: 5, b150_200: 0, b200_300: 0, gt300: 0 },
          ttftP50: 2.0, ttftP90: 2.8, outTokP50: 480, thinkTokP50: null, thinkRatioP50: null,
          fastAudit: { status: 'insufficient', threshold: 250, fast: { count: 0, sharePct: 0 }, normal: { count: 6 } },
          dailySeries: [{ day: '2026-12-09', samples: 6, p50Tps: 113.6, weightedTps: 118.7, ttftP50: 2.0, thinkRatioP50: null }],
          drift: { status: 'insufficient' }
        }
      ],
      localEnv: { promptSuggestionsEnabled: false, promptSuggestionModel: '' },
      signals: [
        { id: 'field_consistency', status: 'pass', metrics: { mismatchCount: 0, totalCalls: 42 } },
        { id: 'mid_turn_switches', status: 'pass', metrics: { unexplainedCount: 0, unexplainedDowngrades: 0, planModeCount: 2, userTurnCount: 1 } },
        { id: 'fast_cluster_audit', status: 'pass', metrics: { verdict: 'batch_burst', threshold: 250, fastCount: 4, fastStreamP50: 0.9, fastTtftP50: 5.6 } },
        { id: 'daily_drift', status: 'pass', metrics: { status: 'stable' } },
        { id: 'local_bg_trace', status: 'pass', metrics: { promptSuggestionsEnabled: false } }
      ]
    },
    logs: {
      items: [
        {
          id: '11111111-1111-4111-8111-111111111111:0',
          chatId: '11111111-1111-4111-8111-111111111111',
          projectId: 'proj-alpha',
          fallbackTitle: 'Test Chat',
          isSubagent: false,
          ms: Date.UTC(2026, 11, 9, 11, 30, 0),
          day: '2026-12-09',
          step: 2,
          model: 'Gemini 4 Neon',
          fullModel: 'Gemini 4 Neon (Extra High)',
          effort: 'xhigh',
          inTok: 1200, cacheRead: 18000, cacheWrite: 0, outTok: 900, thinkTok: 450, respTok: 450,
          ctx: 19200, maxCtx: 256000, ctxPct: 7.5, cacheHitRate: 93.8, ttft: 5.6, stream: 6.0, durSec: 11.6, tps: 150, estCostUsd: 0.0198,
          errCode: 0, errMsg: '', fieldMismatch: { display: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-3.8-flash', planner: '', reason: 'family_mismatch' }
        }
      ],
      totalMatched: 1, totalAll: 1, errorCount: 1, slowCount: 0, page: 1, pageSize: 20, totalPages: 1
    },
    topChats: []
  };

  const requests = [];
  fakeDoc.documentElement.lang = 'zh-CN';
  const code = ['00-head.js', '20-theme-sync.js', '69-usage-analytics.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', f), 'utf8'))
    .join('\n');

  const copiedTexts = [];
  const sandbox = {
    location: { pathname: '/', href: 'http://127.0.0.1/', search: '?settingsOpen=true' },
    navigator: {
      platform: 'MacIntel',
      onLine: true,
      clipboard: {
        writeText(txt) {
          copiedTexts.push(txt);
          return Promise.resolve();
        }
      }
    },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: (fn, ms) => (ms >= 1000 ? 1 : setTimeout(fn, 0)),
    clearTimeout: (id) => clearTimeout(id),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame() {},
    document: fakeDoc,
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    MutationObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(type) { this.type = type; } },
    __agRequestUsageAnalytics(payloadStr) {
      const req = JSON.parse(payloadStr);
      requests.push(req);
      sandbox.__ag_on_usage_analytics(req.reqId, sampleResponse);
    },
    __AG_BOOT_PAYLOAD__: {
      version: '1.4.2-test',
      platform: 'darwin',
      enabled: true,
      cssText: '',
      customCss: '',
      themeVars: {},
      modules: { metrics: false, usageAnalytics: true, promptSuggestions: false },
      selectors: {},
      userConfig: { modules: { usageAnalytics: true }, sshHosts: [] },
      customJs: ''
    }
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${code}`, sandbox);

  const navBtn = fakeDoc.getElementById('ag-analytics-nav-btn');
  const pane = fakeDoc.getElementById('ag-analytics-pane');
  assert.ok(navBtn, 'Analytics nav button must mount in Settings sidebar');
  assert.ok(pane, 'Analytics pane must mount in Settings right pane');
  assert.equal(typeof sandbox.__ag_open_usage_analytics, 'function');

  // Open via programmatic API (e.g., from Codex Settings inline button)
  sandbox.__ag_open_usage_analytics();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(dialog.getAttribute('data-ag-analytics-open'), '1');
  assert.equal(dialog.getAttribute('data-ag-codex-settings-open'), null, 'Opening analytics must close Codex Settings tab');
  assert.equal(requests.length, 1);

  // Verify quota strip, routing prediction card, and mismatch badge rendered
  assert.match(pane.innerHTML, /Gemini 4 \/ 3\.8/);
  assert.match(pane.innerHTML, /Claude \/ GPT/);
  assert.match(pane.innerHTML, /7 天/);
  assert.match(pane.innerHTML, /64%/);
  assert.match(pane.innerHTML, /92%/);
  assert.match(pane.innerHTML, /个人周周期账本（本机）/);
  assert.match(pane.innerHTML, /API 等价金额/);
  assert.match(pane.innerHTML, /\$12\.34/);
  assert.match(pane.innerHTML, /\$1\.85/);
  assert.match(pane.innerHTML, /官方周期/);
  assert.match(pane.innerHTML, /共享总池：/);
  assert.match(pane.innerHTML, /展开全部 5 周/);
  assert.match(pane.innerHTML, /模型路由检测与降级预测/);
  assert.match(pane.innerHTML, /未发现路由异常/);
  assert.match(pane.innerHTML, /批量吐字/);
  assert.match(pane.innerHTML, /观测边界/);
  assert.match(pane.innerHTML, /字段错配/);
  // Field-mismatch-only rows keep real output count & duration instead of fake "—" / "ERR"
  assert.match(pane.innerHTML, />900<\/span>/);
  assert.match(pane.innerHTML, />11\.6s<\/span>/);
  assert.doesNotMatch(pane.innerHTML, /ag-ua-tag-err">ERR<\/span>/);

  // Expand weekly ledger from 4 weeks to all 5 weeks
  const expandBtn = pane.querySelectorAll('button').find((b) => b.getAttribute('data-ua-action') === 'toggle-ledger-expand');
  assert.ok(expandBtn, 'Weekly ledger expand button must exist when >4 weeks');
  expandBtn.click();
  assert.match(pane.innerHTML, /收起至最近 4 周/);

  // Copy weekly summary button copies plain-text summary for family comparison
  const copyBtn = pane.querySelectorAll('button').find((b) => b.getAttribute('data-ua-action') === 'copy-weekly-ledger');
  assert.ok(copyBtn, 'Copy weekly summary button must exist');
  copyBtn.click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(copiedTexts.length, 1);
  assert.match(copiedTexts[0], /Gemini/);
  assert.match(copiedTexts[0], /Claude \/ GPT/);
  assert.match(copiedTexts[0], /API 等价：约 \$1\.85/);
  assert.match(pane.innerHTML, /已复制/);

  // Switch model donut card to USD mode
  const modelUsdBtn = pane.querySelectorAll('button').find(
    (b) => b.getAttribute('data-ua-action') === 'donut-mode' && b.getAttribute('data-ua-value') === 'model:cost'
  );
  assert.ok(modelUsdBtn, 'Model donut USD mode button must exist');
  modelUsdBtn.click();
  assert.match(pane.innerHTML, />USD<\/span><strong>\$12\.34<\/strong>/);

  // Expand log row -> shows per-request API cost estimate
  const logRowBtn = pane.querySelectorAll('button').find((b) => b.getAttribute('data-ua-action') === 'expand-log');
  assert.ok(logRowBtn, 'Log row expand button must exist');
  logRowBtn.click();
  assert.match(pane.innerHTML, /API 估算：\$0\.02/);

  // Switch weekly ledger pool tab to Claude / GPT
  const claudePoolBtn = pane.querySelectorAll('button').find(
    (b) => b.getAttribute('data-ua-action') === 'ledger-pool' && b.getAttribute('data-ua-value') === 'claude'
  );
  assert.ok(claudePoolBtn, 'Claude pool switcher button must exist');
  claudePoolBtn.click();
  assert.match(pane.innerHTML, /Claude Opus 5\.5/);

  // Click second model row in routing table -> switches inspected model to Claude Opus 5.5
  const claudeRow = pane.querySelectorAll('tr').find((r) => r.getAttribute('data-ua-value') === 'Claude Opus 5.5 (Medium)');
  assert.ok(claudeRow, 'Second model row must exist in routing table');
  claudeRow.click();
  assert.match(pane.innerHTML, /暂无超过 250 tok\/s 的高速样本/);

  // Quota heartbeat with identical quota must not blow away pane DOM; real quota updates patch only quota-strip slot
  const quotaSlot = pane.querySelector('[data-ua-slot="quota-strip"]');
  assert.ok(quotaSlot, 'Quota strip slot must exist for targeted updates');
  const prevPaneHtml = pane.innerHTML;
  const prevSlotHtml = quotaSlot.innerHTML;
  fakeDoc.dispatchEvent({ type: 'ag-quota-updated' });
  assert.equal(pane.innerHTML, prevPaneHtml, 'Unchanged quota heartbeat must not rewrite pane innerHTML');
  assert.equal(quotaSlot.innerHTML, prevSlotHtml);

  sandbox.__ag_latest_telemetry_snapshot = {
    quota: {
      source: 'ls-daemon-json',
      fetchedAtMs: Date.UTC(2026, 11, 9, 12, 1, 0),
      activePoolKey: 'gemini',
      pools: {
        gemini: { label: 'Gemini 4 / 3.8', '5h': { remainingPct: 79, resetAtMs: Date.now() + 7200000 }, weekly: { remainingPct: 61, resetAtMs: Date.now() + 86400000 * 3 } },
        claude: { label: 'Claude / GPT', '5h': { remainingPct: 100 }, weekly: { remainingPct: 92 } },
        argon: null
      }
    }
  };
  fakeDoc.dispatchEvent({ type: 'ag-quota-updated' });
  assert.equal(pane.innerHTML, prevPaneHtml, 'Quota change must patch slot in-place without rebuilding whole pane');
  assert.match(quotaSlot.innerHTML, /79%/);
  assert.match(quotaSlot.innerHTML, /61%/);

  // Hot-reload / re-mount while open must preserve active Analytics tab instead of dropping back to native Settings
  assert.equal(sandbox.__ag_analytics_tab_open, true);
  for (const fn of sandbox.__ag_cleanup_fns.splice(0)) fn();
  assert.equal(fakeDoc.getElementById('ag-analytics-pane'), null);
  assert.equal(sandbox.__ag_analytics_tab_open, true, 'Cleanup during hot-reload must keep __ag_analytics_tab_open');
  fakeDoc.documentElement.lang = 'en-US';
  vm.runInContext(code, sandbox);
  assert.match(fakeDoc.getElementById('ag-analytics-nav-btn').innerHTML, /Usage &amp; Analytics/);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(dialog.getAttribute('data-ag-analytics-open'), '1', 'Re-mount must restore active Analytics tab');

  assert.match(fakeDoc.getElementById('ag-analytics-pane').innerHTML, /Personal weekly cycle ledger/);

  // Clicking another Settings sidebar tab clears open state
  nativeBtn.click();
  assert.equal(sandbox.__ag_analytics_tab_open, false);
  assert.equal(dialog.getAttribute('data-ag-analytics-open'), null);

  // Cleanup on unload removes mounted nodes cleanly
  for (const fn of sandbox.__ag_cleanup_fns) fn();
  assert.equal(fakeDoc.getElementById('ag-analytics-pane'), null);
  assert.equal(fakeDoc.getElementById('ag-analytics-nav-btn'), null);
});

test('43-usage-analytics.css keeps tables full-fit without horizontal scrollbars and locks overscroll', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'core/styles/43-usage-analytics.css'), 'utf8');
  assert.match(css, /#ag-analytics-pane\s*\{[^}]*overflow-x:\s*hidden;/s);
  assert.match(css, /#ag-analytics-pane\s*\{[^}]*overscroll-behavior:\s*contain;/s);
  assert.doesNotMatch(css, /overflow-x:\s*auto\b/, 'Analytics tables must fit cleanly without horizontal drag scrollbars');
});
