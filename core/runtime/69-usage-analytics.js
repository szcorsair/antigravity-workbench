/** Part 69: Usage analytics & model routing prediction inside Settings. */
  function usageAnalyticsShare(pct) {
    const value = Number(pct) || 0;
    return value > 0 && value < 0.1 ? '<0.1%' : value.toFixed(1).replace(/\.0$/, '') + '%';
  }

  function niceChartCeiling(rawMax, metric) {
    if (!Number.isFinite(rawMax) || rawMax <= 0) return 3;
    const targetStep = rawMax / 3;
    if (metric === 'durSec') {
      const seconds = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400];
      const timeStep = seconds.find(step => step >= targetStep);
      return timeStep ? timeStep * 3 : niceChartCeiling(rawMax / 86400) * 86400;
    }
    const scale = 10 ** Math.floor(Math.log10(targetStep));
    const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map(n => n * scale)
      .find(n => n >= targetStep && (!['calls', 'totalTok', 'effectiveTok'].includes(metric) || Number.isInteger(n)));
    return 3 * (step ?? Math.ceil(targetStep));
  }

  function findUsageAnalyticsContext() {
    const result = { store: null, router: null };
    for (const selector of ['[data-testid="conversation-list-sidebar"]', '[data-testid="conversation-row-sidebar"]', '[data-testid="settings-sidebar"]', 'body']) {
      const el = document.querySelector(selector);
      if (!el) continue;
      const key = Object.keys(el).find((name) => name.startsWith('__reactFiber$') || name.startsWith('__reactInternalInstance$'));
      let fiber = el[key];
      for (let depth = 0; fiber && depth < 240; depth++, fiber = fiber.return) {
        const value = fiber.memoizedProps?.value;
        if (typeof value?.store?.getState === 'function') result.store ??= value.store;
        if (value?.routesByPath && typeof value.navigate === 'function') result.router ??= value;
        if (result.store && result.router) return result;
      }
    }
    return result;
  }

  function formatUsageProjectLabel(projectId, isZh) {
    const raw = String(projectId || '').trim();
    if (!raw || raw === 'Unassigned' || raw === 'outside-of-project') {
      return isZh ? '项目外' : 'Outside of Project';
    }
    if (raw === 'default-cli-project') {
      return isZh ? 'CLI 项目' : 'CLI Project';
    }
    return raw;
  }

  function usageAnalyticsChatInfo(chat, state, untitled, isZh = false) {
    const summary = state?.trajectorySummaries?.summaries?.[chat.id];
    const projectId = summary?.trajectoryMetadata?.projectId || summary?.projectId || chat.projectId;
    const project = state?.sidebarProjects?.projects?.find((p) => p?.id === projectId);
    let workspace = '';
    if (projectId === 'outside-of-project' || projectId === 'default-cli-project') {
      workspace = formatUsageProjectLabel(projectId, isZh);
    } else if (project?.name) {
      workspace = String(project.name).trim();
    } else if (projectId) {
      workspace = formatUsageProjectLabel(projectId, isZh);
    }
    return {
      title: [summary?.annotations?.title, summary?.summary, summary?.title, chat.fallbackTitle]
        .find((value) => typeof value === 'string' && value.trim())?.trim() || untitled,
      workspace
    };
  }

  function createUsageAnalyticsPane({ root, request, isZhUi, openChat, sshHosts }) {
    const t = (en, zh) => isZhUi() ? zh : en;
    const locale = () => isZhUi() ? 'zh-CN' : 'en-US';
    const esc = (str) => String(str ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[c]);
    const num = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
    const compact = (n) => num(n).toLocaleString(locale(), { notation: 'compact', maximumFractionDigits: 1 });
    const exact = (n) => num(n).toLocaleString(locale(), { maximumFractionDigits: 1 });
    const intFmt = (n) => Math.round(num(n)).toLocaleString(locale());
    function formatUsd(amount, { compactSmall = false, compactLarge = false } = {}) {
      if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) return '—';
      const v = Number(amount);
      if (v === 0) return '$0.00';
      if (v > 0 && v < 0.01) return compactSmall ? '<$0.01' : ('$' + v.toFixed(4));
      if (compactLarge && v >= 1000) {
        return '$' + (v >= 10000 ? (v / 1000).toFixed(0) : (v / 1000).toFixed(1).replace(/\.0$/, '')) + 'K';
      }
      return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    const D_COL = ['var(--ag-ua-d1)', 'var(--ag-ua-d2)', 'var(--ag-ua-d3)', 'var(--ag-ua-d4)', 'var(--ag-ua-d6)'];
    const TOK_COL = {
      cacheRead: 'var(--ag-ua-d1)',
      cacheWrite: 'var(--ag-ua-d3)',
      inTok: 'var(--ag-ua-d6)',
      respTok: 'var(--ag-ua-d2)',
      thinkTok: 'var(--ag-ua-d4)'
    };

    const state = {
      host: '',
      range: '7d',
      filters: { model: '', project: '', effort: '', source: '' },
      selectedDay: '',
      trendMetric: 'tok',
      hmMode: 'hourly',
      donuts: { model: 'tok', project: 'tok', effort: 'tok', tokenType: 'tok' },
      routingModel: '',
      ledgerPool: '',
      ledgerExpanded: false,
      logFilter: 'all',
      logSearch: '',
      logChatId: '',
      logPage: 1,
      logPageSize: 20
    };
    let result = null, ticket = 0, destroyed = false, loading = false;
    let expandedLog = '', searchTimer = null;
    let ledgerCopied = false, ledgerCopyTimer = null;
    let composingSearch = false, pendingRender = false, pendingFullRender = false;
    let cachedStore = null, lastQuotaSig = '';

    function currentStore() {
      try {
        if (typeof cachedStore?.getState === 'function') return cachedStore.getState();
      } catch {
        cachedStore = null;
      }
      try {
        const found = findUsageAnalyticsContext().store;
        if (typeof found?.getState === 'function') {
          cachedStore = found;
          return found.getState();
        }
      } catch {}
      return null;
    }
    function projectLabel(projectId, store) {
      const raw = String(projectId || '').trim();
      if (!raw || raw === 'Unassigned' || raw === 'outside-of-project' || raw === 'default-cli-project') {
        return formatUsageProjectLabel(raw, isZhUi());
      }
      const proj = store?.sidebarProjects?.projects?.find((p) => p?.id === raw);
      return proj?.name ? String(proj.name).trim() : raw;
    }
    function effortLabel(key) {
      const map = {
        xhigh: t('Extra High', '极高'),
        high: t('High', '高'),
        medium: t('Medium', '中'),
        low: t('Low', '低'),
        minimal: t('Minimal', '最低'),
        standard: t('Standard', '标准')
      };
      return Object.hasOwn(map, key) ? map[key] : key;
    }
    function distItemLabel(groupKey, key, fallback, store) {
      if (key === 'Other') return t('Other', '其他');
      if (key === 'Unknown') return t('Unknown', '未知');
      if (groupKey === 'project') return projectLabel(key, store);
      if (groupKey === 'effort') return effortLabel(key);
      if (groupKey === 'source') return key === 'subagent' ? t('Subagent', '子智能体') : t('Main chat', '主对话');
      const tokMap = {
        cacheRead: t('Cache read', '缓存读取'),
        cacheWrite: t('Cache write', '缓存写入'),
        inTok: t('Uncached input', '未缓存输入'),
        respTok: t('Response', '回复输出'),
        thinkTok: t('Thinking', '思考输出')
      };
      if (groupKey === 'tokenType' && Object.hasOwn(tokMap, key)) return tokMap[key];
      return fallback || key;
    }
    function iconSvg(name) {
      const paths = {
        trend: '<path d="M2 11l3.5-4 3 2.5L13 4"/>',
        cal: '<rect x="2" y="3" width="11" height="10" rx="1.5"/><path d="M2 6.5h11M5 1.8v2.2M10 1.8v2.2"/>',
        cpu: '<rect x="4" y="4" width="7" height="7" rx="1"/><path d="M6 1.5v2M9 1.5v2M6 11.5v2M9 11.5v2M1.5 6h2M1.5 9h2M11.5 6h2M11.5 9h2"/>',
        folder: '<path d="M2 4.5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.3 1.5H12A1.5 1.5 0 0 1 13.5 6v5.5A1.5 1.5 0 0 1 12 13H3.5A1.5 1.5 0 0 1 2 11.5z"/>',
        sliders: '<path d="M2 4.5h11M2 10.5h11"/><circle cx="5.5" cy="4.5" r="1.5" fill="var(--ag-ua-card)"/><circle cx="10" cy="10.5" r="1.5" fill="var(--ag-ua-card)"/>',
        layers: '<path d="M7.5 2L13 5l-5.5 3L2 5zM2 8l5.5 3L13 8M2 11l5.5 3L13 11"/>'
      };
      return '<span class="ag-ua-ch-ico" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round">' +
        (paths[name] || '') + '</svg></span>';
    }
    function dateOf(key) { return new Date(key + 'T12:00:00'); }
    function shortDay(key) {
      if (!key) return '';
      const d = dateOf(key);
      return (d.getMonth() + 1) + '/' + d.getDate();
    }
    function prettyDay(key) {
      return key ? dateOf(key).toLocaleDateString(locale(), { month: 'short', day: 'numeric' }) : '';
    }
    function formatLogDateTime(ms) {
      const d = new Date(num(ms));
      if (Number.isNaN(d.getTime())) return '—';
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      if (isZhUi()) return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hh + ':' + mm;
      return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' ' + hh + ':' + mm;
    }
    function deltaHtml(cur, prev, isPoints = false) {
      const p = num(prev);
      if (isPoints) {
        if (!p && !cur) return '';
        let diff = num(cur) - p;
        if (Math.abs(diff) < 0.05) diff = 0;
        const sign = diff > 0 ? '+' : '';
        return '<span class="ag-ua-kpi-delta">' + esc(sign + exact(diff) + '%') + '</span>';
      }
      if (p <= 0) return '';
      let pct = (num(cur) - p) / p * 100;
      if (Math.abs(pct) < 0.05) pct = 0;
      const sign = pct > 0 ? '+' : '';
      const fullText = sign + exact(pct) + '%';
      const display = pct > 999 ? '>999%' : pct < -999 ? '<-999%' : fullText;
      const title = display !== fullText ? ' title="' + esc(fullText) + '"' : '';
      return '<span class="ag-ua-kpi-delta"' + title + '>' + esc(display) + '</span>';
    }
    function heatLevel(val, maxVal) {
      if (!val || maxVal <= 0) return 0;
      const r = val / maxVal;
      if (r >= 0.8) return 5;
      if (r >= 0.6) return 4;
      if (r >= 0.4) return 3;
      if (r >= 0.2) return 2;
      return 1;
    }

    function filterBar(store) {
      const ranges = [
        ['today', t('Today', '今天')],
        ['week', t('Week', '本周')],
        ['month', t('Month', '本月')],
        ['24h', '24H'],
        ['7d', '7D'],
        ['30d', '30D'],
        ['90d', '90D']
      ];
      const opts = result?.filterOptions || { models: [], projects: [], efforts: [] };
      const allLabel = t('All', '全部');
      function pillSelect(control, label, items, curVal, mapLabel, emptyLabel = allLabel) {
        const list = curVal && !items.includes(curVal) ? [curVal, ...items] : items;
        return '<label class="ag-ua-filter-pill' + (curVal ? ' is-active' : '') + '"><span>' + esc(label) +
          '</span><select data-ua-control="' + control + '" aria-label="' + esc(label) + '"><option value="">' + esc(emptyLabel) + '</option>' +
          list.map((k) => '<option value="' + esc(k) + '"' + (k === curVal ? ' selected' : '') + '>' + esc(mapLabel ? mapLabel(k) : k) + '</option>').join('') +
          '</select><span class="ag-ua-chev" aria-hidden="true">⌄</span></label>';
      }
      const hasAnyFilter = Boolean(state.filters.model || state.filters.project || state.filters.effort || state.filters.source || state.selectedDay || state.logChatId);
      const updated = result?.generatedAtMs ? new Date(result.generatedAtMs).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) : '';
      return '<div class="ag-ua-filterbar"><div class="ag-ua-range-group" role="group" aria-label="' + t('Time range', '时间范围') + '">' +
        ranges.map(([key, name]) => '<button type="button" data-ua-action="range" data-ua-value="' + key + '" aria-pressed="' + (state.range === key) + '">' + esc(name) + '</button>').join('') +
        '</div>' +
        (sshHosts.length ? pillSelect('host', t('Host', '主机'), sshHosts, state.host, null, t('Local', '本机')) : '') +
        pillSelect('filter-model', t('Model', '模型'), opts.models || [], state.filters.model) +
        pillSelect('filter-project', t('Project', '项目'), opts.projects || [], state.filters.project, (id) => projectLabel(id, store)) +
        pillSelect('filter-effort', t('Effort', '强度'), opts.efforts || [], state.filters.effort, effortLabel) +
        pillSelect('filter-source', t('Source', '来源'), ['main', 'subagent'], state.filters.source, (k) => k === 'subagent' ? t('Subagent', '子智能体') : t('Main', '主对话')) +
        (hasAnyFilter ? '<button type="button" class="ag-ua-pill-btn ag-ua-pill-btn--acc" data-ua-action="clear-filters">' + t('Reset ×', '重置 ×') + '</button>' : '') +
        '<div class="ag-ua-filter-r">' +
        (updated ? '<span class="ag-ua-updated">' + t('Updated ', '更新于 ') + esc(updated) + '</span>' : '') +
        '<button type="button" class="ag-ua-pill-btn" data-ua-action="refresh"' +
        (updated ? ' title="' + esc(t('Updated ', '更新于 ') + updated) + '"' : '') + '>' + t('Refresh', '刷新') + '</button></div></div>';
    }

    function kpiRow(k) {
      const outTok = num(k.outTok);
      const thinking = Math.min(num(k.thinkTok), outTok);
      const resp = Math.max(0, outTok - thinking);
      const thinkPct = outTok > 0 ? Math.round(thinking / outTok * 100) : 0;
      const hitPct = num(k.cacheHitRate);
      const totalTok = num(k.totalTok);
      const inShare = totalTok > 0 ? usageAnalyticsShare(num(k.inTok) / totalTok * 100) : '0%';
      const inSub = totalTok > 0
        ? t('Share of total ', '占总量 ') + inShare
        : t('No input yet', '暂无输入');
      const cacheSub = num(k.cacheWrite) > 0
        ? t('Write ', '写入 ') + compact(k.cacheWrite) + ' · ' + t('Eff ', '非缓存 ') + compact(k.effectiveTok)
        : t('Non-cached ', '非缓存 ') + compact(k.effectiveTok);
      const outSubFull = t('Think ', '思考 ') + intFmt(thinking) + t(' · Reply ', ' · 回复 ') + intFmt(resp);
      const outSubShort = thinking > 0
        ? (isZhUi() ? '含思考 ' + compact(thinking) + ' (' + thinkPct + '%)' : 'Think ' + compact(thinking) + ' (' + thinkPct + '%)')
        : (outTok > 0 ? t('Reply output only', '纯回复输出') : t('No output yet', '暂无输出'));
      const unpricedCalls = num(k.unpricedCalls);
      const unpricedModels = Array.isArray(k.unpricedModels) ? k.unpricedModels : [];
      const costSub = unpricedCalls > 0
        ? t('USD · ' + intFmt(unpricedCalls) + ' unpriced', '美元 · ' + intFmt(unpricedCalls) + ' 次未定价')
        : k.hasClaudeNoCacheWrite
          ? t('USD std API · excl. Claude cache write', '官方标准价 · Claude 不含写缓存')
          : t('USD · official standard API rates', '美元 · 官方 API 标准价折算');
      const costTip = t(
        'Estimated API value in USD using official paid-tier standard rates (Gemini 4 implicit cache, thinking billed as output; Claude excludes cache-write surcharge; not official subscription billing).' +
          (unpricedModels.length ? ' Unpriced models excluded: ' + unpricedModels.join(', ') + '.' : ''),
        '按官方付费标准 API 美元单价折算的等价金额（Gemini 4 隐式缓存、思考计入输出；Claude 未含写缓存溢价；非 Antigravity 订阅真实扣费账单）。' +
          (unpricedModels.length ? '以下未收录模型未计入金额：' + unpricedModels.join('、') + '。' : '')
      );
      return '<section class="ag-ua-kpi-row ag-ua-num">' +
        '<div class="ag-ua-card ag-ua-kpi-card"><div class="ag-ua-kpi-hd"><span>' + t('Total tokens', '总 Token') + '</span>' +
          deltaHtml(k.totalTok, k.prevPeriodTotalTok) + '</div>' +
          '<div class="ag-ua-kpi-val">' + esc(compact(k.totalTok)) + '</div>' +
          '<div class="ag-ua-kpi-sub">' + esc(intFmt(k.calls)) + t(' calls · ', ' 次 · ') + esc(intFmt(k.activeChats)) + t(' chats', ' 对话') + '</div></div>' +
        '<div class="ag-ua-card ag-ua-kpi-card"><div class="ag-ua-kpi-hd"><span>' + t('Input tokens', '输入 Token') + '</span>' +
          deltaHtml(k.inTok, k.prevPeriodInTok) + '</div>' +
          '<div class="ag-ua-kpi-val">' + esc(compact(k.inTok)) + '</div>' +
          '<div class="ag-ua-kpi-sub">' + esc(inSub) + '</div></div>' +
        '<div class="ag-ua-card ag-ua-kpi-card"><div class="ag-ua-kpi-hd"><span>' + t('Output tokens', '输出 Token') + '</span>' +
          deltaHtml(k.outTok, k.prevPeriodOutTok) + '</div>' +
          '<div class="ag-ua-kpi-val">' + esc(compact(outTok)) + '</div>' +
          '<div class="ag-ua-kpi-sub" title="' + esc(outSubFull) + '">' + esc(outSubShort) + '</div></div>' +
        '<div class="ag-ua-card ag-ua-kpi-card"><div class="ag-ua-kpi-hd"><span>' + t('Cache read', '缓存 Token') + '</span>' +
          deltaHtml(k.cacheRead, k.prevPeriodCacheRead) + '</div>' +
          '<div class="ag-ua-kpi-val">' + esc(compact(k.cacheRead)) + '</div>' +
          '<div class="ag-ua-kpi-sub">' + esc(cacheSub) + '</div></div>' +
        '<div class="ag-ua-card ag-ua-kpi-card"><div class="ag-ua-kpi-hd"><span>' + t('Cache hit rate', '缓存命中率') + '</span>' +
          deltaHtml(k.cacheHitRate, k.prevPeriodCacheHitRate, true) + '</div>' +
          '<div class="ag-ua-kpi-val">' + esc(usageAnalyticsShare(hitPct)) + '</div>' +
          '<div class="ag-ua-kpi-sub">' + esc(intFmt(Math.round(num(k.avgTps)))) + ' tok/s · ' + t('TTFT ', '首字 ') + esc(exact(k.avgTtftSec)) + 's</div></div>' +
        '<div class="ag-ua-card ag-ua-kpi-card" title="' + esc(costTip) + '"><div class="ag-ua-kpi-hd"><span>' + t('Est. API value', 'API 等价金额') + '</span>' +
          (typeof k.estCostUsd === 'number' ? deltaHtml(k.estCostUsd, k.prevPeriodEstCostUsd) : '') + '</div>' +
          '<div class="ag-ua-kpi-val">' + esc(formatUsd(k.estCostUsd, { compactSmall: true })) + '</div>' +
          '<div class="ag-ua-kpi-sub">' + esc(costSub) + '</div></div>' +
        '</section>';
    }

    function pickFreshestQuota() {
      const a = result?.quota && typeof result.quota === 'object' ? result.quota : null;
      const b = window.__ag_latest_telemetry_snapshot?.quota && typeof window.__ag_latest_telemetry_snapshot.quota === 'object'
        ? window.__ag_latest_telemetry_snapshot.quota
        : null;
      if (!a) return b;
      if (!b) return a;
      const aOk = a.source && a.source !== 'unavailable';
      const bOk = b.source && b.source !== 'unavailable';
      if (aOk !== bOk) return aOk ? a : b;
      return num(b.fetchedAtMs) > num(a.fetchedAtMs) ? b : a;
    }

    function quotaSignature(snap) {
      if (!snap || typeof snap !== 'object') return 'none';
      const pools = snap.pools && typeof snap.pools === 'object' ? snap.pools : {};
      const poolSig = ['gemini', 'claude', 'argon'].map((k) => {
        const p = pools[k];
        if (!p || typeof p !== 'object') return k + ':0';
        const fmtW = (w) => w
          ? [w.remainingPct ?? '', w.remainingFraction ?? '', w.resetAtMs ?? '', w.disabled ? 1 : 0, w.available === false ? 0 : 1].join(',')
          : '-';
        return k + ':' + (p.label || p.displayName || '') + '|' + fmtW(p['5h']) + '|' + fmtW(p.weekly || p['7d']);
      }).join(';');
      return [snap.source || '', snap.fetchedAtMs || 0, snap.activePoolKey || '', poolSig].join('#');
    }

    function formatQuotaCountdownLocal(win) {
      if (!win) return '—';
      const nowMs = Date.now();
      let ms = null;
      if (typeof win.resetAtMs === 'number' && Number.isFinite(win.resetAtMs)) {
        ms = win.resetAtMs - nowMs;
      } else if (typeof win.countdownMs === 'number' && Number.isFinite(win.countdownMs)) {
        ms = win.countdownMs;
      }
      if (ms === null) return '—';
      if (ms <= 0) return t('Resetting…', '即将重置');
      const totalMin = Math.ceil(ms / 60000);
      if (totalMin < 1) return t('Resets in <1m', '距重置 <1m');
      const days = Math.floor(totalMin / 1440);
      const hours = Math.floor((totalMin % 1440) / 60);
      const mins = totalMin % 60;
      const dur = days >= 1 ? (days + (isZhUi() ? '天 ' : 'd ') + hours + 'h')
        : hours >= 1 ? (hours + 'h ' + mins + 'm')
        : (mins + 'm');
      return t('Resets in ', '距重置 ') + dur;
    }

    function quotaStrip() {
      const snap = pickFreshestQuota();
      const poolsObj = snap?.pools && typeof snap.pools === 'object' ? snap.pools : null;
      const poolList = [];
      if (poolsObj) {
        for (const k of ['gemini', 'claude', 'argon']) {
          if (poolsObj[k] && typeof poolsObj[k] === 'object') {
            poolList.push({ key: k, pool: poolsObj[k] });
          }
        }
      }
      if (!poolList.length) {
        return '<section class="ag-ua-card ag-ua-quota-strip is-single"><span style="font-size:12px;color:var(--ag-ua-muted)">' +
          t('Model quotas: waiting for local Language Server quota data…', '模型配额：正在等候本地语言服务配额数据…') +
          '</span><button type="button" class="ag-ua-pill-btn" data-ua-action="refresh-quota" style="margin-left:auto">' +
          t('Refresh quota', '刷新配额') + '</button></section>';
      }
      let activeKey = snap?.activePoolKey || '';
      if (!activeKey && typeof getSelectedModelLabel === 'function') {
        const ml = String(getSelectedModelLabel() || '').toLowerCase();
        if (/claude|anthropic|sonnet|opus|haiku|gpt|openai/i.test(ml)) activeKey = 'claude';
        else if (/argon/i.test(ml) && poolsObj.argon) activeKey = 'argon';
        else if (/gemini|hydrogen|carbon|neon|orchestrator/i.test(ml)) activeKey = 'gemini';
      }
      const ordered = poolList.map(({ key, pool }) => ({ key, pool, active: key === activeKey }));
      const activeIdx = ordered.findIndex(x => x.active);
      if (activeIdx > 0) {
        const [cur] = ordered.splice(activeIdx, 1);
        ordered.unshift(cur);
      }
      return '<section class="ag-ua-card ag-ua-quota-strip' + (ordered.length === 1 ? ' is-single' : '') + '">' +
        ordered.map(({ key, pool, active }) => {
          const fallbackTitle = key === 'gemini' ? 'Gemini 4 / 3.8' : key === 'claude' ? 'Claude / GPT' : 'Argon';
          const title = pool.label || pool.displayName || fallbackTitle;
          const windows = [
            [pool['5h'], t('5-hour', '5 小时')],
            [pool.weekly || pool['7d'], t('7-day', '7 天')]
          ].filter(([b]) => Boolean(b));
          return '<div class="ag-ua-q-col"><div class="ag-ua-q-title"><b>' + esc(title) + '</b><span>' +
            (active ? '<i class="ag-ua-q-dot" aria-hidden="true"></i>' + t('Active', '当前使用') : t('Idle', '未在使用')) +
            '</span></div><div class="ag-ua-q-wins">' +
            windows.map(([b, name]) => {
              const disabled = Boolean(b.disabled || b.available === false);
              const rawPct = typeof b.remainingPct === 'number' && Number.isFinite(b.remainingPct)
                ? b.remainingPct
                : num(b.remainingFraction) * 100;
              const pct = Math.max(0, Math.min(100, Math.round(rawPct)));
              const lvl = disabled ? 'disabled' : pct <= 10 ? 'bad' : pct <= 30 ? 'warn' : 'good';
              const pctCls = disabled ? '' : pct <= 10 ? ' class="is-bad"' : pct <= 30 ? ' class="is-warn"' : '';
              const label = disabled ? (isZhUi() ? name + ' (暂停)' : name + ' (Paused)') : name;
              const tip = disabled ? ' title="' + esc(isZhUi() ? '周限额已耗尽，当前窗口暂不生效' : (b.disabledReason || 'Paused while weekly limit is reached')) + '"' : '';
              const resetText = disabled ? '—' : pct >= 100 ? t('Full', '已满') : formatQuotaCountdownLocal(b);
              return '<div class="ag-ua-q-win' + (disabled ? ' is-disabled' : '') + '"' + tip + '>' +
                '<div class="ag-ua-q-top"><span>' + esc(label) + '</span><b' + pctCls + '>' + (disabled ? '—' : pct + '%') + '</b></div>' +
                '<div class="ag-ua-q-bar"><i style="width:' + (disabled ? 0 : pct) + '%" data-level="' + lvl + '"></i></div>' +
                '<div class="ag-ua-q-rst">' + esc(resetText) + '</div></div>';
            }).join('') + '</div></div>';
        }).join('') + '</section>';
    }

    function formatCyclePoint(ms) {
      const d = new Date(num(ms));
      if (Number.isNaN(d.getTime())) return '—';
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      if (isZhUi()) return String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getDate()).padStart(2, '0') + ' ' + hh + ':' + mm;
      return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' ' + hh + ':' + mm;
    }

    function formatCycleRange(startMs, endMs) {
      return formatCyclePoint(startMs) + ' – ' + formatCyclePoint(endMs);
    }

    function ledgerAnchorTag(anchorSource) {
      if (anchorSource === 'official_quota') {
        return '<span class="ag-ua-wl-tag is-official">' + t('Official cycle', '官方周期') + '</span>';
      }
      if (anchorSource === 'projected_from_anchor') {
        return '<span class="ag-ua-wl-tag">' + t('Projected', '按锚点推算') + '</span>';
      }
      return '<span class="ag-ua-wl-tag">' + t('Calendar week', '自然周兜底') + '</span>';
    }

    function formatWeightedDelta(pct) {
      if (typeof pct !== 'number' || !Number.isFinite(pct)) return '';
      const rounded = Math.abs(pct) < 0.05 ? 0 : pct;
      const sign = rounded > 0 ? '+' : '';
      const txt = rounded > 999 ? '>999%' : rounded < -999 ? '<-999%' : (sign + exact(rounded) + '%');
      return '<span class="ag-ua-wl-delta">' + esc(txt) + '</span>';
    }

    function buildWeeklyLedgerCopyText(ledger) {
      if (!ledger || !ledger.pools) return '';
      const lines = [];
      const genTime = formatCyclePoint(ledger.generatedAtMs || Date.now());
      lines.push(t('Antigravity Local Weekly Usage Summary (' + genTime + ')', 'Antigravity 本机周周期用量摘要（' + genTime + '）'));
      for (const pk of Object.keys(ledger.pools)) {
        const pool = ledger.pools[pk];
        const cur = pool?.current;
        if (!cur) continue;
        const poolLine = [
          '[' + (pool.label || pk) + ']',
          formatCycleRange(cur.startMs, cur.endMs),
          cur.anchorSource === 'official_quota' ? t('(Official)', '（官方周期）') : t('(Fallback)', '（推算/自然周）')
        ].join(' ');
        lines.push(poolLine);
        const costPartEn = typeof cur.estCostUsd === 'number'
          ? ' | Est. API: ' + formatUsd(cur.estCostUsd, { compactSmall: true }) + (num(cur.unpricedCalls) > 0 ? ' (' + intFmt(cur.unpricedCalls) + ' unpriced)' : '')
          : '';
        const costPartZh = typeof cur.estCostUsd === 'number'
          ? '｜API 等价：约 ' + formatUsd(cur.estCostUsd, { compactSmall: true }) + (num(cur.unpricedCalls) > 0 ? '（' + intFmt(cur.unpricedCalls) + ' 次未定价）' : '')
          : '';
        lines.push(
          t(
            '  Local: ' + intFmt(cur.calls) + ' calls (' + intFmt(cur.chats) + ' chats) | Uncached In: ' + compact(cur.uncachedInTok) +
              ' | Out: ' + compact(cur.outTok) + ' (Think ' + compact(cur.thinkTok) + ') | Cache Read: ' + compact(cur.cacheRead) +
              ' | Weighted: ' + compact(cur.weightedTok) + costPartEn,
            '  本机：' + intFmt(cur.calls) + ' 次调用（' + intFmt(cur.chats) + ' 对话）｜非缓存输入 ' + compact(cur.uncachedInTok) +
              '｜输出 ' + compact(cur.outTok) + '（含思考 ' + compact(cur.thinkTok) + '）｜缓存读 ' + compact(cur.cacheRead) +
              '｜加权当量 ' + compact(cur.weightedTok) + costPartZh
          )
        );
        if (Array.isArray(cur.models) && cur.models.length) {
          lines.push(
            t('  Models: ', '  主要模型：') +
              cur.models.slice(0, 4).map((m) =>
                m.model + ' ×' + intFmt(m.calls) + ' (' + t('Out ', '输出 ') + compact(m.outTok) +
                  (typeof m.estCostUsd === 'number' ? ', ' + formatUsd(m.estCostUsd, { compactSmall: true }) : '') + ')'
              ).join(', ')
          );
        }
        if (typeof cur.poolUsedPct === 'number' && Number.isFinite(cur.poolUsedPct)) {
          lines.push(
            t(
              '  Shared family pool ref: ' + exact(cur.poolUsedPct) + '% used / ' + exact(cur.poolRemainingPct) + '% left',
              '  家庭组共享总池参考：已用 ' + exact(cur.poolUsedPct) + '% · 剩余 ' + exact(cur.poolRemainingPct) + '%'
            )
          );
        }
      }
      lines.push(t(
        'Weight formula: 1x uncached input + 1.25x cache write + 0.1x cache read + 5x output. Est. API USD uses official standard rates (excl. Claude cache-write surcharge).',
        '加权公式：1×未缓存输入 + 1.25×缓存写 + 0.1×缓存读 + 5×输出。API 等价金额按官方标准美元单价折算，仅供价值参考；Claude 未含写缓存溢价。'
      ));
      return lines.join('\n');
    }

    function weeklyLedgerSection() {
      if (state.host) return '';
      const ledger = result?.weeklyLedger;
      if (!ledger || !ledger.pools || typeof ledger.pools !== 'object') return '';
      const poolKeys = Object.keys(ledger.pools).filter((k) => ledger.pools[k] && Array.isArray(ledger.pools[k].cycles));
      if (!poolKeys.length) return '';
      const selectedKey = (state.ledgerPool && ledger.pools[state.ledgerPool])
        ? state.ledgerPool
        : (ledger.activePoolKey && ledger.pools[ledger.activePoolKey] ? ledger.activePoolKey : poolKeys[0]);
      const pool = ledger.pools[selectedKey];
      const cur = pool.current || pool.cycles[0];
      if (!cur) return '';

      const formulaTip = t(
        'Weighted equivalent = 1x uncached input + 1.25x cache write + 0.1x cache read + 5x output (incl. thinking). Useful for week-over-week personal tracking or comparing totals across family members.',
        '加权当量 = 1×未缓存输入 + 1.25×缓存写 + 0.1×缓存读 + 5×输出(含思考)。便于个人历周对比或家庭组成员间同周期对账，不代表精确美元成本。'
      );

      const sharedRef = typeof cur.poolUsedPct === 'number' && Number.isFinite(cur.poolUsedPct)
        ? '<span class="ag-ua-wl-shared" title="' + esc(t('Shared family/subscription pool from passive local LS cache — cannot be split per member from one device', '来自本地语言服务被动缓存的家庭组共享总池数据，单端无法拆分成员精确占比')) + '">' +
            t('Shared pool: ', '共享总池：') + '<b>' + t('Used ', '已用 ') + esc(exact(cur.poolUsedPct)) + '%</b> · ' +
            t('Left ', '剩余 ') + esc(exact(cur.poolRemainingPct)) + '%</span>'
        : '<span class="ag-ua-wl-shared">' + t('Shared pool: waiting for official reset anchor', '共享总池：等待官方周重置锚点') + '</span>';

      const wlCostSub = num(cur.unpricedCalls) > 0
        ? t('USD · ' + intFmt(cur.unpricedCalls) + ' unpriced', '美元 · ' + intFmt(cur.unpricedCalls) + ' 次未定价')
        : cur.hasClaudeNoCacheWrite
          ? t('USD · excl. cache write', '美元 · 不含写缓存溢价')
          : t('USD · standard API rates', '美元 · 官方 API 标准价');
      const wlCostTip = t(
        'Estimated API value in USD at official paid-tier standard rates (not official subscription billing; Claude excludes cache-write surcharge).',
        '按官方标准 API 美元单价折算的本机等价金额（非订阅真实扣费账单；Claude 未含写缓存溢价）。'
      );

      const kpisHtml =
        '<div class="ag-ua-wl-kpis ag-ua-num">' +
          '<div class="ag-ua-wl-kpi"><div class="ag-ua-wl-kpi-l"><span>' + t('Local calls', '本机调用') + '</span></div>' +
            '<div class="ag-ua-wl-kpi-v">' + esc(intFmt(cur.calls)) + '</div>' +
            '<div class="ag-ua-wl-kpi-s">' + esc(intFmt(cur.chats)) + t(' chats', ' 个对话') + (cur.errCount ? ' · ' + esc(intFmt(cur.errCount)) + t(' err', ' 异常') : '') + '</div></div>' +
          '<div class="ag-ua-wl-kpi"><div class="ag-ua-wl-kpi-l"><span>' + t('Local output', '本机输出') + '</span></div>' +
            '<div class="ag-ua-wl-kpi-v">' + esc(compact(cur.outTok)) + '</div>' +
            '<div class="ag-ua-wl-kpi-s">' + t('Think ', '思考 ') + esc(compact(cur.thinkTok)) + ' · ' + t('Reply ', '回复 ') + esc(compact(cur.respTok)) + '</div></div>' +
          '<div class="ag-ua-wl-kpi"><div class="ag-ua-wl-kpi-l"><span>' + t('Uncached in / Cache', '非缓存输入 / 缓存读') + '</span></div>' +
            '<div class="ag-ua-wl-kpi-v">' + esc(compact(cur.uncachedInTok)) + '</div>' +
            '<div class="ag-ua-wl-kpi-s">' + t('Cache ', '缓存读 ') + esc(compact(cur.cacheRead)) + ' · ' + t('Hit ', '命中 ') + esc(usageAnalyticsShare(cur.cacheHitRate)) + '</div></div>' +
          '<div class="ag-ua-wl-kpi" title="' + esc(formulaTip) + '"><div class="ag-ua-wl-kpi-l"><span>' + t('Weighted equiv.', '本机加权当量') + '</span>' + formatWeightedDelta(cur.weightedDeltaPct) + '</div>' +
            '<div class="ag-ua-wl-kpi-v">' + esc(compact(cur.weightedTok)) + '</div>' +
            '<div class="ag-ua-wl-kpi-s">' + t('1×In · 0.1×Cache · 5×Out', '1×输入 · 0.1×缓存读 · 5×输出') + '</div></div>' +
          '<div class="ag-ua-wl-kpi" title="' + esc(wlCostTip) + '"><div class="ag-ua-wl-kpi-l"><span>' + t('Est. API value', 'API 等价金额') + '</span>' + formatWeightedDelta(cur.costDeltaPct) + '</div>' +
            '<div class="ag-ua-wl-kpi-v">' + esc(formatUsd(cur.estCostUsd, { compactSmall: true })) + '</div>' +
            '<div class="ag-ua-wl-kpi-s">' + esc(wlCostSub) + '</div></div>' +
        '</div>';

      const modelsHtml = Array.isArray(cur.models) && cur.models.length
        ? '<div class="ag-ua-wl-models ag-ua-num">' +
            cur.models.map((m) =>
              '<span class="ag-ua-wl-mchip" title="' + esc(t('Uncached in ', '非缓存输入 ') + intFmt(m.uncachedInTok) + ' · ' + t('Cache read ', '缓存读 ') + intFmt(m.cacheRead) + ' · ' + t('Weighted ', '加权 ') + intFmt(m.weightedTok) + (typeof m.estCostUsd === 'number' ? ' · ' + t('Est. API ', 'API 等价 ') + formatUsd(m.estCostUsd) : '')) + '">' +
                '<b>' + esc(m.model) + '</b> ' + esc(intFmt(m.calls)) + t(' calls', ' 次') + ' · ' + t('Out ', '输出 ') + esc(compact(m.outTok)) +
                (typeof m.estCostUsd === 'number' ? ' · ' + esc(formatUsd(m.estCostUsd, { compactSmall: true })) : '') +
              '</span>'
            ).join('') +
          '</div>'
        : '';

      const allCycles = pool.cycles || [];
      const visibleCycles = state.ledgerExpanded ? allCycles : allCycles.slice(0, 4);
      const rowsHtml = visibleCycles.map((c) => {
        const poolCell = typeof c.poolUsedPct === 'number' && Number.isFinite(c.poolUsedPct)
          ? t('Used ', '已用 ') + esc(exact(c.poolUsedPct)) + '%'
          : '—';
        const hasUnpriced = num(c.unpricedCalls) > 0;
        const costTipRow = hasUnpriced
          ? ' title="' + esc(t(intFmt(c.unpricedCalls) + ' unpriced calls excluded', '含 ' + intFmt(c.unpricedCalls) + ' 次未定价调用未计入')) + '"'
          : '';
        const costCell = typeof c.estCostUsd === 'number'
          ? '<b>' + esc(formatUsd(c.estCostUsd, { compactSmall: true })) + '</b>' + (hasUnpriced ? '<span class="ag-ua-wl-delta">*</span>' : '')
          : '—';
        return '<tr' + (c.isCurrent ? ' class="is-current"' : '') + '>' +
          '<td><div class="ag-ua-wl-range"><span class="ag-ua-wl-range-txt">' + esc(formatCycleRange(c.startMs, c.endMs)) + '</span>' +
            (c.isCurrent ? '<span class="ag-ua-wl-tag is-cur">' + t('Current', '本周') + '</span>' : ledgerAnchorTag(c.anchorSource)) +
          '</div></td>' +
          '<td class="r">' + esc(intFmt(c.calls)) + '</td>' +
          '<td class="r">' + esc(compact(c.uncachedInTok)) + '</td>' +
          '<td class="r"><b>' + esc(compact(c.outTok)) + '</b></td>' +
          '<td class="r">' + esc(compact(c.cacheRead)) + '</td>' +
          '<td class="r ag-ua-wl-weighted"><b>' + esc(compact(c.weightedTok)) + '</b> ' + formatWeightedDelta(c.weightedDeltaPct) + '</td>' +
          '<td class="r"' + costTipRow + '>' + costCell + '</td>' +
          '<td class="r ag-ua-wl-pool-col">' + poolCell + '</td>' +
        '</tr>';
      }).join('');

      const expandBtn = allCycles.length > 4
        ? '<div class="ag-ua-wl-more"><button type="button" class="ag-ua-pill-btn" data-ua-action="toggle-ledger-expand">' +
            (state.ledgerExpanded
              ? t('Show recent 4 weeks', '收起至最近 4 周')
              : t('Show all ' + allCycles.length + ' weeks', '展开全部 ' + allCycles.length + ' 周')) +
          '</button></div>'
        : '';

      return '<section class="ag-ua-card ag-ua-wl-card">' +
        '<div class="ag-ua-wl-hd">' +
          '<div class="ag-ua-wl-hd-l">' +
            '<h4>' + t('Personal weekly cycle ledger (this device)', '个人周周期账本（本机）') + '</h4>' +
            '<div class="ag-ua-seg" role="group" aria-label="' + t('Quota pool', '配额池') + '">' +
              poolKeys.map((k) =>
                '<button type="button" data-ua-action="ledger-pool" data-ua-value="' + esc(k) + '" aria-pressed="' + (k === selectedKey) + '">' +
                  esc(ledger.pools[k].label || k) +
                '</button>'
              ).join('') +
            '</div>' +
          '</div>' +
          '<button type="button" class="ag-ua-pill-btn' + (ledgerCopied ? ' ag-ua-pill-btn--acc' : '') + '" data-ua-action="copy-weekly-ledger">' +
            (ledgerCopied ? t('Copied', '已复制') : t('Copy weekly summary', '复制本周摘要')) +
          '</button>' +
        '</div>' +
        '<div class="ag-ua-wl-meta ag-ua-num">' +
          '<div class="ag-ua-wl-meta-l"><span>' + t('Active cycle: ', '当前账期：') + '<b>' + esc(formatCycleRange(cur.startMs, cur.endMs)) + '</b></span>' +
            ledgerAnchorTag(cur.anchorSource) + '</div>' +
          sharedRef +
        '</div>' +
        kpisHtml +
        modelsHtml +
        '<div class="ag-ua-wl-table-wrap"><table class="ag-ua-wl-table ag-ua-num"><thead><tr>' +
          '<th>' + t('Weekly cycle', '周周期') + '</th>' +
          '<th class="r">' + t('Calls', '本机调用') + '</th>' +
          '<th class="r">' + t('Uncached In', '非缓存输入') + '</th>' +
          '<th class="r">' + t('Output', '本机输出') + '</th>' +
          '<th class="r">' + t('Cache Read', '缓存读') + '</th>' +
          '<th class="r">' + t('Weighted', '加权当量') + '</th>' +
          '<th class="r">' + t('Est. USD', 'API 等价') + '</th>' +
          '<th class="r">' + t('Shared pool', '共享总池末值') + '</th>' +
        '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div>' +
        expandBtn +
        '<div class="ag-ua-wl-note">' +
          t(
            'Pure local SQLite ledger with zero extra Google RPC requests. Because family plans share one collective pool, this device cannot compute an exact personal % of the pool; weighted equivalent tracks your own weekly trend, and Est. USD converts local tokens using official standard API rates (with Gemini promo/standard date splits; Claude excludes cache-write surcharge; unpriced models excluded).',
            '仅统计本机 SQLite 记录，未新增任何 Google 接口请求；家庭组共享池无法由单端拆分个人精确百分比。加权当量便于历周对比，API 等价金额按官方标准美元单价折算（含 Gemini 促销/标准价日期分段；Claude 未含写缓存溢价；未收录模型不计入金额），仅供价值参考。'
          ) +
        '</div>' +
      '</section>';
    }

    function trendCard() {
      const isHourly = Boolean(result?.isHourly && result?.history?.hours?.length);
      const raw = isHourly ? result.history.hours : (result?.history?.days || []);
      const metric = state.trendMetric;
      const items = raw.map((item) => {
        if (isHourly) {
          const inp = num(item.inTok) + num(item.cacheWrite);
          return {
            key: item.key,
            day: '',
            label: item.label,
            inTok: inp,
            outTok: num(item.outTok),
            cacheRead: num(item.cacheRead),
            totalTok: num(item.totalTok),
            calls: num(item.calls),
            hit: num(item.cacheHitRate),
            tps: num(item.avgTps),
            estCostUsd: num(item.estCostUsd)
          };
        }
        const d = item.detail || {};
        const inp = num(d.inTok) + num(d.cacheWrite);
        const cacheR = num(d.cacheRead);
        const outT = num(d.outTok);
        const denom = inp + cacheR;
        const tps = Number.isFinite(Number(d.avgTps)) ? Number(d.avgTps)
          : (num(d.streamSum) > 0 ? num(d.streamOutTok) / num(d.streamSum) : (num(d.durSec) > 0 ? outT / num(d.durSec) : 0));
        return {
          key: item.date,
          day: item.date,
          label: shortDay(item.date),
          inTok: inp,
          outTok: outT,
          cacheRead: cacheR,
          totalTok: inp + cacheR + outT,
          calls: num(d.calls),
          hit: denom > 0 ? 100 * cacheR / denom : 0,
          tps,
          estCostUsd: num(d.estCostUsd)
        };
      });
      const hasData = items.some((x) => x.totalTok > 0 || x.calls > 0);
      let svgHtml = '';
      if (!hasData) {
        svgHtml = '<div class="ag-ua-empty">' + t('No usage in this period.', '此周期内暂无用量。') + '</div>';
      } else {
        const W = 430, H = 168, padL = 44, padR = 8, padT = 10, padB = 22;
        const cw = W - padL - padR, ch = H - padT - padB;
        const st = cw / items.length;
        const tickEvery = items.length <= 7 ? 1 : items.length <= 14 ? 2 : Math.ceil(items.length / 6);
        let marks = '';
        if (metric === 'hit' || metric === 'tps') {
          const isTps = metric === 'tps';
          const ceil = isTps ? niceChartCeiling(Math.max(...items.map((it) => it.tps), 10)) : 100;
          const yVals = isTps ? [0, ceil / 2, ceil] : [0, 50, 100];
          yVals.forEach((val) => {
            const y = padT + ch * (1 - val / ceil);
            const lbl = isTps ? (val === 0 ? '0' : Math.round(val) + '/s') : (val + '%');
            marks += '<line class="ag-ua-gridline" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1) + '"/>' +
              '<text class="ag-ua-tick" text-anchor="end" x="' + (padL - 7) + '" y="' + (y + 3.5).toFixed(1) + '">' + esc(lbl) + '</text>';
          });
          const pts = [];
          items.forEach((it, idx) => {
            const cx = padL + st * (idx + 0.5);
            const active = isTps ? it.tps > 0 : it.calls > 0;
            if (active) pts.push({ x: cx, y: padT + ch * (1 - Math.min(ceil, isTps ? it.tps : it.hit) / ceil), it });
            if (idx === 0 || idx === items.length - 1 || (idx % tickEvery === 0 && idx < items.length - Math.max(1, Math.floor(tickEvery * 0.5)))) {
              marks += '<text class="ag-ua-tick" text-anchor="middle" x="' + cx.toFixed(1) + '" y="' + (H - 5) + '">' + esc(it.label) + '</text>';
            }
          });
          if (pts.length > 1) {
            const linePath = pts.map((p, i) => (i ? 'L' : 'M') + p.x.toFixed(1) + ' ' + p.y.toFixed(1)).join(' ');
            marks += '<path fill="var(--ag-ua-acc)" fill-opacity="0.08" d="' + linePath +
              ' L' + pts.at(-1).x.toFixed(1) + ' ' + (padT + ch) + ' L' + pts[0].x.toFixed(1) + ' ' + (padT + ch) + ' Z"/>';
            marks += '<path fill="none" stroke="var(--ag-ua-acc)" stroke-width="1.8" stroke-linejoin="round" d="' + linePath + '"/>';
          }
          items.forEach((it, idx) => {
            const cx = padL + st * (idx + 0.5);
            const selected = Boolean(it.day && state.selectedDay === it.day);
            const active = isTps ? it.tps > 0 : it.calls > 0;
            const tip = isTps
              ? (it.tps > 0
                ? it.label + ' · ' + t('Avg ', '均速 ') + intFmt(Math.round(it.tps)) + ' tok/s\n' + t('Out ', '输出 ') + compact(it.outTok) + ' · ' + intFmt(it.calls) + t(' calls', ' 次调用')
                : it.label + ' · ' + t('No speed data', '无速度样本'))
              : (it.calls > 0
                ? it.label + ' · ' + t('Cache hit ', '缓存命中 ') + usageAnalyticsShare(it.hit) + '\n' + intFmt(it.calls) + t(' calls', ' 次调用')
                : it.label + ' · ' + t('No activity', '无调用'));
            const py = padT + ch * (1 - Math.min(ceil, isTps ? it.tps : it.hit) / ceil);
            marks += '<g' + (it.day ? ' role="button" tabindex="0" data-ua-action="day" data-ua-value="' + esc(it.day) + '" aria-pressed="' + selected + '"' : ' tabindex="0"') +
              ' data-ua-tip="' + esc(tip) + '" aria-label="' + esc(tip) + '">' +
              '<rect class="ag-ua-hit" fill="transparent" x="' + (cx - st / 2).toFixed(1) + '" y="' + padT + '" width="' + st.toFixed(1) + '" height="' + ch + '"/>' +
              (active ? '<circle cx="' + cx.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="3.2" fill="var(--ag-ua-card)" stroke="var(--ag-ua-acc)" stroke-width="1.8"/>' : '') +
              '</g>';
          });
        } else {
          const vals = items.map((it) => metric === 'calls' ? it.calls : it.totalTok);
          const ceil = niceChartCeiling(Math.max(...vals, 1), metric === 'calls' ? 'calls' : 'totalTok');
          const bw = Math.min(28, Math.max(3, st * (items.length <= 12 ? 0.56 : 0.72)));
          [0, ceil / 2, ceil].forEach((val) => {
            const y = padT + ch * (1 - val / ceil);
            const lbl = val === 0 ? '0' : compact(val);
            marks += '<line class="ag-ua-gridline" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1) + '"/>' +
              '<text class="ag-ua-tick" text-anchor="end" x="' + (padL - 7) + '" y="' + (y + 3.5).toFixed(1) + '">' + esc(lbl) + '</text>';
          });
          items.forEach((it, idx) => {
            const cx = padL + st * (idx + 0.5);
            const selected = Boolean(it.day && state.selectedDay === it.day);
            const tip = metric === 'calls'
              ? it.label + ' · ' + intFmt(it.calls) + t(' calls', ' 次调用')
              : it.label + ' · ' + t('Total ', '总计 ') + compact(it.totalTok) +
                (it.estCostUsd > 0 ? ' · ≈' + formatUsd(it.estCostUsd, { compactSmall: true }) : '') +
                '\n' + t('Cache ', '缓存 ') + compact(it.cacheRead) + ' · ' + t('In ', '输入 ') + compact(it.inTok) + ' · ' + t('Out ', '输出 ') + compact(it.outTok);
            marks += '<g' + (it.day ? ' role="button" tabindex="0" data-ua-action="day" data-ua-value="' + esc(it.day) + '" aria-pressed="' + selected + '"' : ' tabindex="0"') +
              ' data-ua-tip="' + esc(tip) + '" aria-label="' + esc(tip) + '">' +
              '<rect class="ag-ua-hit" fill="transparent" x="' + (cx - st / 2).toFixed(1) + '" y="' + padT + '" width="' + st.toFixed(1) + '" height="' + ch + '"/>';
            if (metric === 'calls') {
              const bh = ch * it.calls / ceil;
              if (bh > 0.4) {
                marks += '<rect x="' + (cx - bw / 2).toFixed(1) + '" y="' + (padT + ch - bh).toFixed(1) + '" width="' + bw.toFixed(1) +
                  '" height="' + Math.max(1.5, bh).toFixed(1) + '" rx="2" fill="var(--ag-ua-acc)" opacity="0.88"/>';
              }
            } else if (it.totalTok > 0) {
              const totalH = Math.min(ch, Math.max(2, ch * it.totalTok / ceil));
              const segs = [
                [it.cacheRead, 'var(--ag-ua-bar-cache)', 1.2],
                [it.inTok, 'var(--ag-ua-bar-in)', 1.8],
                [it.outTok, 'var(--ag-ua-bar-out)', 2.0]
              ].filter(([v]) => v > 0);
              let heights = segs.map(([v, , minH]) => Math.max(minH, ch * v / ceil));
              const sumH = heights.reduce((a, b) => a + b, 0);
              if (sumH > totalH && sumH > 0) {
                // Keep top thin slices visible by trimming the tallest slice first
                const excess = sumH - totalH;
                const maxI = heights.reduce((bi, h, i) => h > heights[bi] ? i : bi, 0);
                if (heights[maxI] - excess >= 1.5) heights[maxI] -= excess;
                else heights = heights.map((h) => h * totalH / sumH);
              }
              let y = padT + ch;
              segs.forEach(([, col], i) => {
                const hh = heights[i];
                y -= hh;
                marks += '<rect x="' + (cx - bw / 2).toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) +
                  '" height="' + Math.max(1, hh - 0.5).toFixed(1) + '" fill="' + col + '"/>';
              });
            }
            marks += '</g>';
            if (idx === 0 || idx === items.length - 1 || (idx % tickEvery === 0 && idx < items.length - Math.max(1, Math.floor(tickEvery * 0.5)))) {
              marks += '<text class="ag-ua-tick" text-anchor="middle" x="' + cx.toFixed(1) + '" y="' + (H - 5) + '">' + esc(it.label) + '</text>';
            }
          });
        }
        svgHtml = '<div class="ag-ua-chart-wrap"><svg class="ag-ua-chart" viewBox="0 0 ' + W + ' ' + H + '" role="group" aria-label="' + t('Usage trend', '用量趋势') + '">' + marks + '</svg></div>';
      }
      return '<div class="ag-ua-card"><div class="ag-ua-ch"><div class="ag-ua-ch-l">' + iconSvg('trend') +
        '<h4>' + (isHourly ? t('Hourly trend', '小时趋势') : t('Daily trend', '每日趋势')) + '</h4>' +
        (metric === 'tok'
          ? '<div class="ag-ua-ch-legend"><span><i style="background:var(--ag-ua-bar-out)"></i>' + t('Out', '输出') +
            '</span><span><i style="background:var(--ag-ua-bar-in)"></i>' + t('In', '输入') +
            '</span><span><i style="background:var(--ag-ua-bar-cache)"></i>' + t('Cache', '缓存') + '</span></div>'
          : '') +
        '</div><div class="ag-ua-seg">' +
        [['tok', 'Token'], ['calls', t('Calls', '调用')], ['hit', t('Hit %', '命中率')], ['tps', t('Speed', '速度')]].map(([k, lbl]) =>
          '<button type="button" data-ua-action="trend-metric" data-ua-value="' + k + '" aria-pressed="' + (metric === k) + '">' + esc(lbl) + '</button>'
        ).join('') + '</div></div>' + svgHtml + '</div>';
    }

    function heatmapCard() {
      const hm = result?.heatmap;
      const mode = state.hmMode;
      const scaleHtml = '<span class="ag-ua-hm-scale"><span>' + t('Less', '少') + '</span>' +
        [0, 1, 2, 3, 4, 5].map((lv) => '<i style="background:var(--ag-ua-hm' + lv + ')"></i>').join('') +
        '<span>' + t('More', '多') + '</span></span>';
      let body = '';
      if (mode === 'hourly') {
        const matrix = hm?.hourly || Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ tok: 0, calls: 0 })));
        const dayNames = isZhUi() ? ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        let maxTok = 0, totalCalls = 0;
        const hourTotals = new Array(24).fill(0);
        for (let d = 0; d < 7; d++) {
          for (let h = 0; h < 24; h++) {
            const cell = matrix[d]?.[h] || { tok: 0, calls: 0 };
            if (cell.tok > maxTok) maxTok = cell.tok;
            totalCalls += cell.calls;
            hourTotals[h] += cell.tok;
          }
        }
        // Find peak 4-hour block
        let bestStart = 0, bestSum = 0;
        for (let h = 0; h < 24; h++) {
          let sum = 0;
          for (let k = 0; k < 4; k++) sum += hourTotals[(h + k) % 24];
          if (sum > bestSum) { bestSum = sum; bestStart = h; }
        }
        const peakRange = bestSum > 0
          ? String(bestStart).padStart(2, '0') + ':00–' + String((bestStart + 4) % 24).padStart(2, '0') + ':00'
          : '—';
        let cells = '';
        for (let d = 0; d < 7; d++) {
          cells += '<div class="ag-ua-hm7-day">' + dayNames[d] + '</div>';
          for (let h = 0; h < 24; h++) {
            const cell = matrix[d]?.[h] || { tok: 0, calls: 0 };
            const lv = heatLevel(cell.tok, maxTok);
            const tip = dayNames[d] + ' ' + String(h).padStart(2, '0') + ':00 · ' +
              (cell.calls ? compact(cell.tok) + ' Token · ' + intFmt(cell.calls) + t(' calls', ' 次调用') : t('No activity', '无活动'));
            cells += '<button type="button" class="ag-ua-hm7-cell" data-lv="' + lv + '" data-ua-tip="' + esc(tip) + '" aria-label="' + esc(tip) + '"></button>';
          }
        }
        const hrs = '<div></div>' + Array.from({ length: 24 }, (_, h) => '<div>' + (h % 3 === 0 ? String(h).padStart(2, '0') : '') + '</div>').join('');
        body = '<div class="ag-ua-hm-body"><div class="ag-ua-hm7-grid ag-ua-num">' + cells + '</div>' +
          '<div class="ag-ua-hm7-hrs ag-ua-num">' + hrs + '</div></div>' +
          '<div class="ag-ua-hm-foot ag-ua-num"><span>' + t('Peak ', '高峰时段 ') + '<b>' + peakRange + '</b> · ' +
          intFmt(totalCalls) + t(' calls', ' 次调用') + '</span>' + scaleHtml + '</div>';
      } else {
        const cal = hm?.calendar || { days: [], activeDays: 0, currentStreak: 0 };
        const dayMap = new Map((cal.days || []).map((d) => [d.date, d]));
        let maxTok = 0;
        for (const d of cal.days || []) if (d.tok > maxTok) maxTok = d.tok;
        const endDate = cal.days?.length ? dateOf(cal.days.at(-1).date) : new Date(result?.generatedAtMs || Date.now());
        const startDate = new Date(endDate);
        startDate.setDate(endDate.getDate() - 181);
        startDate.setDate(startDate.getDate() - ((startDate.getDay() + 6) % 7));
        const months = new Array(26).fill('');
        let prevM = -1;
        const grid = Array.from({ length: 7 }, () => []);
        for (let w = 0; w < 26; w++) {
          for (let r = 0; r < 7; r++) {
            const d = new Date(startDate);
            d.setDate(startDate.getDate() + w * 7 + r);
            if (r === 0 && d.getMonth() !== prevM) {
              prevM = d.getMonth();
              months[w] = isZhUi() ? (d.getMonth() + 1) + '月' : d.toLocaleDateString('en-US', { month: 'short' });
            }
            const key = [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
            const fut = d.getTime() > endDate.getTime() + 43200000;
            const info = dayMap.get(key) || { date: key, tok: 0, calls: 0 };
            grid[r].push({ key, fut, tok: info.tok, calls: info.calls, lv: heatLevel(info.tok, maxTok) });
          }
        }
        const rowLbls = isZhUi() ? ['一', '', '三', '', '五', '', '日'] : ['M', '', 'W', '', 'F', '', 'S'];
        let cells = '';
        for (let r = 0; r < 7; r++) {
          cells += '<div class="ag-ua-hmcal-day">' + rowLbls[r] + '</div>';
          for (let w = 0; w < 26; w++) {
            const c = grid[r][w];
            if (c.fut) cells += '<div></div>';
            else {
              const tip = prettyDay(c.key) + ' · ' + (c.calls ? compact(c.tok) + ' Token · ' + intFmt(c.calls) + t(' calls', ' 次调用') : t('No activity', '无活动'));
              cells += '<button type="button" class="ag-ua-hmcal-cell" data-lv="' + c.lv + '" data-ua-action="day" data-ua-value="' + esc(c.key) +
                '" aria-pressed="' + (state.selectedDay === c.key) + '" data-ua-tip="' + esc(tip) + '" aria-label="' + esc(tip) + '"></button>';
            }
          }
        }
        body = '<div class="ag-ua-hm-body"><div class="ag-ua-hmcal-months ag-ua-num"><div></div>' + months.map((m) => '<div>' + esc(m) + '</div>').join('') + '</div>' +
          '<div class="ag-ua-hmcal-grid">' + cells + '</div></div>' +
          '<div class="ag-ua-hm-foot ag-ua-num"><span>' + t('26w active ', '近 26 周活跃 ') + '<b>' + intFmt(cal.activeDays) + t('d', ' 天') + '</b> · ' +
          t('Streak ', '连续 ') + '<b>' + intFmt(cal.currentStreak) + t('d', ' 天') + '</b></span>' + scaleHtml + '</div>';
      }
      return '<div class="ag-ua-card"><div class="ag-ua-ch"><div class="ag-ua-ch-l">' + iconSvg('cal') +
        '<h4>' + (mode === 'hourly' ? t('Hourly activity', '分时活跃') : t('Calendar activity', '日历活跃')) + '</h4></div>' +
        '<div class="ag-ua-seg">' +
        '<button type="button" data-ua-action="hm-mode" data-ua-value="hourly" aria-pressed="' + (mode === 'hourly') + '">' + t('Hourly', '分时') + '</button>' +
        '<button type="button" data-ua-action="hm-mode" data-ua-value="calendar" aria-pressed="' + (mode === 'calendar') + '">' + t('Calendar', '日历') + '</button>' +
        '</div></div>' + body + '</div>';
    }

    function donutCard(groupKey, title, iconName, store) {
      const supportsCost = groupKey === 'model' || groupKey === 'project' || groupKey === 'effort';
      const rawMode = state.donuts[groupKey] || 'tok';
      const mode = rawMode === 'cost' && !supportsCost ? 'tok' : rawMode;
      const dist = result?.distributions || {};
      const isSourceMode = groupKey === 'tokenType' && mode === 'calls';
      const activeGroup = isSourceMode ? 'source' : groupKey;
      const rawItems = Array.isArray(dist[activeGroup]) ? dist[activeGroup] : [];
      const useCalls = mode === 'calls';
      const useCost = mode === 'cost';
      const items = useCost
        ? [...rawItems].sort((a, b) => {
            if (a.key === 'Other') return 1;
            if (b.key === 'Other') return -1;
            return num(b.estCostUsd) - num(a.estCostUsd) || num(b.totalTok) - num(a.totalTok);
          })
        : rawItems;
      const hasAnyPriced = items.some((it) => typeof it.estCostUsd === 'number');
      const total = useCost
        ? items.reduce((s, it) => s + (typeof it.estCostUsd === 'number' ? it.estCostUsd : 0), 0)
        : items.reduce((s, it) => s + num(useCalls ? it.calls : it.totalTok), 0);
      const colorFor = (key, idx) => {
        if (activeGroup === 'tokenType' && Object.hasOwn(TOK_COL, key)) return TOK_COL[key];
        if (key === 'Other') return 'var(--ag-ua-d6)';
        return D_COL[idx % D_COL.length];
      };
      let acc = 0;
      const circles = items.map((it, idx) => {
        const pct = useCost ? num(it.shareCost) : (useCalls ? num(it.shareCalls) : num(it.shareTok));
        if (pct <= 0) return '';
        const dash = Math.max(0.6, pct - 0.8);
        const offset = -acc;
        acc += pct;
        const lbl = distItemLabel(activeGroup, it.key, it.label, store);
        const tip = useCost
          ? lbl + ' · ' + formatUsd(it.estCostUsd, { compactSmall: true }) + ' (' + usageAnalyticsShare(pct) + ')'
          : lbl + ' · ' + intFmt(useCalls ? it.calls : it.totalTok) + ' (' + usageAnalyticsShare(pct) + ')' +
              (typeof it.estCostUsd === 'number' ? ' · ' + formatUsd(it.estCostUsd, { compactSmall: true }) : '');
        return '<circle cx="46" cy="46" r="35" fill="none" stroke="' + colorFor(it.key, idx) + '" stroke-width="10" pathLength="100" stroke-dasharray="' +
          dash.toFixed(2) + ' 100" stroke-dashoffset="' + offset.toFixed(2) + '" transform="rotate(-90 46 46)" data-ua-tip="' + esc(tip) + '"/>';
      }).join('');
      const filterMap = { model: 'model', project: 'project', effort: 'effort', source: 'source' };
      const filterKey = filterMap[activeGroup] || '';
      const rows = items.map((it, idx) => {
        const lbl = distItemLabel(activeGroup, it.key, it.label, store);
        const val = useCost ? it.estCostUsd : (useCalls ? it.calls : it.totalTok);
        const pct = useCost ? num(it.shareCost) : (useCalls ? num(it.shareCalls) : num(it.shareTok));
        const canFilter = Boolean(filterKey && it.key !== 'Other');
        const active = canFilter && state.filters[filterKey] === it.key;
        const valText = useCost ? formatUsd(val, { compactSmall: true }) : (useCalls ? intFmt(val) : compact(val));
        const valTitle = useCost
          ? formatUsd(val)
          : intFmt(val) + (typeof it.estCostUsd === 'number' ? ' · ' + formatUsd(it.estCostUsd, { compactSmall: true }) : '');
        const inner = '<span class="ag-ua-d-l"><i class="ag-ua-d-dot" style="background:' + colorFor(it.key, idx) + '"></i>' +
          '<span class="ag-ua-ellipsis" title="' + esc(lbl) + '">' + esc(lbl) + '</span></span>' +
          '<span class="ag-ua-d-r"><span title="' + esc(valTitle) + '">' + esc(valText) + '</span><b>' + esc(usageAnalyticsShare(pct)) + '</b></span>';
        if (canFilter) {
          return '<button type="button" class="ag-ua-d-row" data-ua-action="toggle-filter" data-ua-value="' + esc(filterKey + ':' + it.key) +
            '" aria-pressed="' + active + '">' + inner + '</button>';
        }
        return '<div class="ag-ua-d-row">' + inner + '</div>';
      }).join('');
      const centerSub = useCost ? 'USD' : (isSourceMode ? t('Calls', '请求') : (useCalls ? t('Calls', '调用') : 'Token'));
      const centerVal = useCost ? formatUsd(total, { compactSmall: true, compactLarge: true }) : compact(total);
      const centerTitle = useCost ? ' title="' + esc(formatUsd(total)) + '"' : '';
      const altBtnLabel = groupKey === 'tokenType' ? t('Source', '来源') : t('Calls', '调用');
      return '<div class="ag-ua-card"><div class="ag-ua-ch"><div class="ag-ua-ch-l">' + iconSvg(iconName) + '<h4>' + esc(title) + '</h4></div>' +
        '<div class="ag-ua-seg">' +
        '<button type="button" data-ua-action="donut-mode" data-ua-value="' + groupKey + ':tok" aria-pressed="' + (mode === 'tok') + '">Token</button>' +
        '<button type="button" data-ua-action="donut-mode" data-ua-value="' + groupKey + ':calls" aria-pressed="' + (mode === 'calls') + '">' + esc(altBtnLabel) + '</button>' +
        (supportsCost ? '<button type="button" data-ua-action="donut-mode" data-ua-value="' + groupKey + ':cost" aria-pressed="' + (mode === 'cost') + '">USD</button>' : '') +
        '</div></div>' +
        (!items.length
          ? '<div class="ag-ua-empty">' + t('No data in this period.', '此周期内暂无数据。') + '</div>'
          : (useCost && !hasAnyPriced
            ? '<div class="ag-ua-empty">' + t('No officially priced models in this period.', '当前范围内暂无已定价模型数据。') + '</div>'
            : '<div class="ag-ua-donut-body ag-ua-num"><div class="ag-ua-donut-ring"><svg width="92" height="92" viewBox="0 0 92 92" style="display:block">' +
              '<circle cx="46" cy="46" r="35" fill="none" stroke="var(--ag-ua-sub)" stroke-width="10"/>' + circles +
              '</svg><div class="ag-ua-donut-mid"' + centerTitle + '><span>' + esc(centerSub) + '</span><strong>' + esc(centerVal) + '</strong></div></div>' +
              '<div class="ag-ua-donut-rows">' + rows + '</div></div>')) +
        '</div>';
    }

    function fmtSecOrDash(v) {
      return v !== null && v !== undefined && Number.isFinite(Number(v)) ? exact(v) + 's' : '—';
    }

    function fmtTpsOrDash(v) {
      return v !== null && v !== undefined && Number.isFinite(Number(v)) ? exact(v) : '—';
    }

    function fmtThinkPct(v) {
      return v !== null && v !== undefined && Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) + '%' : '—';
    }

    function routingSection(store) {
      const ra = result?.routingAnalysis;
      if (!ra) return '';
      const verdictMap = {
        clean: { cls: 'is-good', label: t('No routing anomalies', '未发现路由异常') },
        insufficient: { cls: 'is-muted', label: t('Insufficient samples', '样本不足') },
        watch: { cls: 'is-warn', label: t('Signals to watch', '存在关注信号') },
        suspect: { cls: 'is-bad', label: t('Suspected downgrade', '疑似降级路由') },
        detected: { cls: 'is-bad', label: t('Routing anomaly detected', '检测到明面路由异常') }
      };
      const vMeta = verdictMap[ra.verdict] || verdictMap.insufficient;
      const sum = ra.summary || {};

      function renderSignalCard(sig) {
        const m = sig.metrics || {};
        let title = '', desc = '';
        if (sig.id === 'field_consistency') {
          title = t('Model field consistency', '模型字段一致性');
          desc = m.mismatchCount > 0
            ? t(m.mismatchCount + ' display vs internal ID mismatches', '发现 ' + m.mismatchCount + ' 次展示名与内部模型 ID 错配')
            : t('0 mismatches across ' + intFmt(m.totalCalls) + ' calls', intFmt(m.totalCalls) + ' 次调用中 0 次字段错配（chat.21 / chat.19 / planner.28）');
        } else if (sig.id === 'mid_turn_switches') {
          title = t('Mid-turn model switches', '同轮次异常切模');
          desc = m.unexplainedCount > 0
            ? t(m.unexplainedCount + ' unexplained (' + m.unexplainedDowngrades + ' downgrades)', '不明切换 ' + m.unexplainedCount + ' 次（其中降级 ' + m.unexplainedDowngrades + ' 次）')
            : t('0 unexplained · ' + m.planModeCount + ' Plan Mode · ' + m.userTurnCount + ' user', '0 次不明切换（已自动排除 ' + m.planModeCount + ' 次 Plan Mode 交接与 ' + m.userTurnCount + ' 次用户切换）');
        } else if (sig.id === 'fast_cluster_audit') {
          title = t('High-speed cluster audit', '高速样本验真');
          const mPrefix = m.model ? m.model + (isZhUi() ? '：' : ': ') : '';
          if (m.verdict === 'batch_burst') {
            desc = t(mPrefix + m.fastCount + ' calls >' + m.threshold + ' tok/s: short stream ' + fmtSecOrDash(m.fastStreamP50) + ', normal TTFT ' + fmtSecOrDash(m.fastTtftP50) + ' (batch flush)',
              mPrefix + m.fastCount + ' 条 >' + m.threshold + ' tok/s 样本流式仅 ' + fmtSecOrDash(m.fastStreamP50) + '、首字 ' + fmtSecOrDash(m.fastTtftP50) + '，判定为短流批量吐字');
          } else if (m.verdict === 'suspect_lightweight') {
            desc = t(mPrefix + 'Sustained high-TPS cluster with low TTFT & reduced thinking',
              mPrefix + '高速样本持续流式且首字骤降、思考深度偏低，疑似切到轻量模型');
          } else if (m.verdict === 'mixed') {
            desc = t(mPrefix + 'Elevated high-TPS share; inspect model breakdown below',
              mPrefix + '高速样本占比较高，请查看下方高速/常规对比');
          } else if (m.verdict === 'insufficient') {
            desc = t('Need >=10 sustained samples to classify', '需至少 10 条持续解码样本才可做速率验真');
          } else {
            desc = t('Single-peak decode speed distribution', '解码速率分布平稳，无异常高速集群');
          }
        } else if (sig.id === 'daily_drift') {
          title = t('Daily baseline drift', '按日基线漂移');
          const mPrefix = m.model ? m.model + (isZhUi() ? '：' : ': ') : '';
          if (m.status === 'suspect_drift') {
            desc = t(mPrefix + 'Recent TPS ' + fmtTpsOrDash(m.recentTps) + ' vs base ' + fmtTpsOrDash(m.baselineTps) + ', think ' + fmtThinkPct(m.recentThinkRatio),
              mPrefix + '近期速率飙升至 ' + fmtTpsOrDash(m.recentTps) + '（基线 ' + fmtTpsOrDash(m.baselineTps) + '）且思考占比降至 ' + fmtThinkPct(m.recentThinkRatio));
          } else if (m.status === 'watch') {
            desc = t(mPrefix + 'Recent TPS ' + fmtTpsOrDash(m.recentTps) + ' (base ' + fmtTpsOrDash(m.baselineTps) + '), think ' + fmtThinkPct(m.recentThinkRatio) + ' (base ' + fmtThinkPct(m.baselineThinkRatio) + ')',
              mPrefix + '近期速率 ' + fmtTpsOrDash(m.recentTps) + '（基线 ' + fmtTpsOrDash(m.baselineTps) + '）、思考占比 ' + fmtThinkPct(m.recentThinkRatio) + '（基线 ' + fmtThinkPct(m.baselineThinkRatio) + '）');
          } else if (m.status === 'stable') {
            desc = t('TPS & thinking depth steady vs history', '近期速率与思考占比相对历史基线稳定');
          } else {
            desc = t('Need >=4 active days for drift baseline', '需至少 4 个活跃日以建立按日基线');
          }
        } else {
          title = t('Local background trace', '本机额外请求痕迹');
          if (m.isRemote) {
            desc = t('Remote host view · local config not applicable', '远端主机视图（不检查本机后台补全配置）');
          } else if (m.promptSuggestionsEnabled) {
            desc = t('Prompt suggestions ON (' + (m.promptSuggestionModel || 'low-tier') + ') · runs in separate agy process',
              '已开启输入框补全（' + (m.promptSuggestionModel || '轻量模型') + '），仅独立后台子进程运行，不改写主对话模型');
          } else {
            desc = t('Prompt suggestions OFF · zero background model calls', '输入框补全已关闭，无额外后台模型请求');
          }
        }
        const badgeTxt = sig.status === 'alert' ? t('Alert', '异常')
          : sig.status === 'warn' ? t('Watch', '关注')
          : sig.status === 'info' ? t('Note', '提示')
          : t('Pass', '正常');
        return '<div class="ag-ua-rt-sig is-' + esc(sig.status) + '">' +
          '<div class="ag-ua-rt-sig-top"><span>' + esc(title) + '</span><b class="ag-ua-rt-pill is-' + esc(sig.status) + '">' + esc(badgeTxt) + '</b></div>' +
          '<div class="ag-ua-rt-sig-desc">' + esc(desc) + '</div></div>';
      }

      const models = Array.isArray(ra.models) ? ra.models : [];
      const selectedModelObj = models.find(m => m.model === state.routingModel) || models[0] || null;

      function auditBadgeHtml(status) {
        if (status === 'suspect_lightweight') return '<span class="ag-ua-rt-pill is-alert">' + t('Suspect', '疑似降级') + '</span>';
        if (status === 'batch_burst') return '<span class="ag-ua-rt-pill is-pass">' + t('Batch flush', '批量吐字') + '</span>';
        if (status === 'mixed') return '<span class="ag-ua-rt-pill is-warn">' + t('Watch', '需关注') + '</span>';
        if (status === 'insufficient') return '<span class="ag-ua-rt-pill is-info">' + t('Low N', '样本少') + '</span>';
        return '<span class="ag-ua-rt-pill is-pass">' + t('Normal', '正常') + '</span>';
      }

      const modelTableHtml = models.length
        ? '<div class="ag-ua-rt-table-wrap"><table class="ag-ua-rt-table ag-ua-num"><thead><tr>' +
            '<th>' + t('Model (select to inspect)', '模型（点击切换深查）') + '</th>' +
            '<th class="r">' + t('Calls', '调用') + '</th>' +
            '<th class="r">' + t('Sust.', '持续样本') + '</th>' +
            '<th class="r">' + t('Weighted', '加权 tok/s') + '</th>' +
            '<th class="r">P25 / P50 / P75 / P90</th>' +
            '<th class="r">' + t('TTFT P50', '首字中位') + '</th>' +
            '<th class="r">' + t('Think %', '思考占比') + '</th>' +
            '<th class="r">' + t('Audit', '验真') + '</th>' +
          '</tr></thead><tbody>' +
          models.map(m => {
            const active = selectedModelObj && selectedModelObj.model === m.model;
            return '<tr class="ag-ua-rt-row' + (active ? ' is-active' : '') + '" data-ua-action="routing-model" data-ua-value="' + esc(m.model) + '" tabindex="0">' +
              '<td class="ag-ua-ellipsis" title="' + esc(m.model) + '">' + esc(m.model) + '</td>' +
              '<td class="r">' + esc(intFmt(m.calls)) + '</td>' +
              '<td class="r">' + esc(intFmt(m.sustSamples)) + '</td>' +
              '<td class="r"><b>' + esc(fmtTpsOrDash(m.weightedTps)) + '</b></td>' +
              '<td class="r" style="color:var(--ag-ua-fg2)">' + esc(fmtTpsOrDash(m.tps?.p25)) + ' / <b>' + esc(fmtTpsOrDash(m.tps?.p50)) + '</b> / ' + esc(fmtTpsOrDash(m.tps?.p75)) + ' / ' + esc(fmtTpsOrDash(m.tps?.p90)) + '</td>' +
              '<td class="r">' + esc(fmtSecOrDash(m.ttftP50)) + '</td>' +
              '<td class="r">' + esc(fmtThinkPct(m.thinkRatioP50)) + '</td>' +
              '<td class="r">' + auditBadgeHtml(m.fastAudit?.status) + '</td>' +
            '</tr>';
          }).join('') +
          '</tbody></table></div>'
        : '<div class="ag-ua-empty">' + t('No model samples in current range.', '当前时间范围内暂无模型调用样本。') + '</div>';

      let detailHtml = '';
      if (selectedModelObj) {
        const b = selectedModelObj.buckets || {};
        const bucketDefs = [
          ['<50', b.lt50 || 0],
          ['50–100', b.b50_100 || 0],
          ['100–150', b.b100_150 || 0],
          ['150–200', b.b150_200 || 0],
          ['200–300', b.b200_300 || 0],
          ['>300', b.gt300 || 0]
        ];
        const totalB = Math.max(1, selectedModelObj.sustSamples || 0);
        const maxB = Math.max(1, ...bucketDefs.map(x => x[1]));
        const histHtml = '<div class="ag-ua-rt-subcard"><div class="ag-ua-rt-subhd"><span>' +
          t('Decode speed buckets (tok/s)', '解码速率分桶（tok/s）') + '</span><span class="ag-ua-muted">' + esc(selectedModelObj.model) + '</span></div>' +
          '<div class="ag-ua-rt-bars ag-ua-num">' +
          bucketDefs.map(([lbl, cnt]) => {
            const w = Math.round(cnt / maxB * 100);
            const pct = selectedModelObj.sustSamples > 0 ? usageAnalyticsShare(cnt / totalB * 100) : '0%';
            return '<div class="ag-ua-rt-bar-row"><span class="ag-ua-rt-bar-lbl">' + esc(lbl) + '</span>' +
              '<div class="ag-ua-rt-bar-track"><i style="width:' + w + '%"></i></div>' +
              '<span class="ag-ua-rt-bar-val">' + esc(intFmt(cnt)) + ' (' + esc(pct) + ')</span></div>';
          }).join('') +
          '</div>';

        const fa = selectedModelObj.fastAudit || {};
        const fast = fa.fast || {};
        const norm = fa.normal || {};
        const compareHtml = '<div class="ag-ua-rt-cmp ag-ua-num">' +
          '<div class="ag-ua-rt-cmp-hd"><span>' + t('Fast (>' + (fa.threshold || 250) + ' tok/s) vs Normal', '高速（>' + (fa.threshold || 250) + ' tok/s）vs 常规样本验真') + '</span>' + auditBadgeHtml(fa.status) + '</div>' +
          (fast.count > 0
            ? '<div class="ag-ua-rt-cmp-grid">' +
                '<div><span>' + t('Samples', '样本数') + '</span><b>' + esc(intFmt(fast.count)) + ' (' + esc(usageAnalyticsShare(fast.sharePct)) + ') vs ' + esc(intFmt(norm.count)) + '</b></div>' +
                '<div><span>' + t('TTFT P50', '首字延迟中位') + '</span><b>' + esc(fmtSecOrDash(fast.ttftP50)) + ' vs ' + esc(fmtSecOrDash(norm.ttftP50)) + '</b></div>' +
                '<div><span>' + t('Stream P50', '流式时长中位') + '</span><b>' + esc(fmtSecOrDash(fast.streamP50)) + ' vs ' + esc(fmtSecOrDash(norm.streamP50)) + '</b></div>' +
                '<div><span>' + t('E2E TPS / Think', '端到端速率 / 思考') + '</span><b>' + esc(fmtTpsOrDash(fast.e2eTpsP50)) + ' vs ' + esc(fmtTpsOrDash(norm.e2eTpsP50)) + ' · ' + esc(fmtThinkPct(fast.thinkRatioP50)) + ' / ' + esc(fmtThinkPct(norm.thinkRatioP50)) + '</b></div>' +
              '</div>'
            : '<div class="ag-ua-rt-cmp-empty">' + t('No samples exceeded ' + (fa.threshold || 250) + ' tok/s.', '暂无超过 ' + (fa.threshold || 250) + ' tok/s 的高速样本。') + '</div>') +
          '</div></div>';

        const daily = Array.isArray(selectedModelObj.dailySeries) ? selectedModelObj.dailySeries.slice(-10) : [];
        const dr = selectedModelObj.drift || {};
        const driftBadge = dr.status === 'suspect_drift'
          ? '<span class="ag-ua-rt-pill is-alert">' + t('Drift alert', '疑似漂移') + '</span>'
          : dr.status === 'watch'
          ? '<span class="ag-ua-rt-pill is-warn">' + t('Watch', '波动') + '</span>'
          : dr.status === 'stable'
          ? '<span class="ag-ua-rt-pill is-pass">' + t('Stable', '平稳') + '</span>'
          : '<span class="ag-ua-rt-pill is-info">' + t('Low days', '天数不足') + '</span>';
        const dailyHtml = '<div class="ag-ua-rt-subcard"><div class="ag-ua-rt-subhd"><span>' +
          t('Recent daily baseline (up to 10 active days)', '近期按日基线趋势（最多 10 个活跃日）') + '</span>' + driftBadge + '</div>' +
          (daily.length
            ? '<table class="ag-ua-rt-mini-tbl ag-ua-num"><thead><tr>' +
                '<th>' + t('Day', '日期') + '</th><th class="r">' + t('N', '样本') + '</th><th class="r">P50 tok/s</th><th class="r">' + t('Weighted', '加权') + '</th><th class="r">' + t('TTFT', '首字') + '</th><th class="r">' + t('Think %', '思考占比') + '</th>' +
              '</tr></thead><tbody>' +
              daily.map(d => '<tr><td>' + esc(d.day.slice(5)) + '</td><td class="r">' + esc(intFmt(d.samples)) + '</td><td class="r"><b>' + esc(fmtTpsOrDash(d.p50Tps)) + '</b></td><td class="r">' + esc(fmtTpsOrDash(d.weightedTps)) + '</td><td class="r">' + esc(fmtSecOrDash(d.ttftP50)) + '</td><td class="r">' + esc(fmtThinkPct(d.thinkRatioP50)) + '</td></tr>').join('') +
              '</tbody></table>'
            : '<div class="ag-ua-empty">' + t('No sustained daily samples.', '暂无按日持续样本。') + '</div>') +
          '</div>';

        detailHtml = '<div class="ag-ua-grid-2 ag-ua-rt-detail-grid">' + histHtml + compareHtml + dailyHtml + '</div>';
      }

      const transSamples = Array.isArray(ra.transitions?.samples) ? ra.transitions.samples : [];
      const transHtml = transSamples.length
        ? '<div class="ag-ua-rt-switches"><div class="ag-ua-rt-subhd"><span>' +
            t('Model switches in range', '当前范围内模型切换记录') + '</span><span class="ag-ua-muted">' +
            t('Unexplained ', '不明 ') + (ra.transitions.unexplainedCount || 0) + ' · Plan Mode ' + (ra.transitions.planModeCount || 0) + ' · ' + t('User ', '用户 ') + (ra.transitions.userTurnCount || 0) +
          '</span></div><div class="ag-ua-rt-sw-list">' +
          transSamples.slice(0, 6).map(tr => {
            const causeCls = tr.cause === 'unexplained' ? 'is-alert' : tr.cause === 'plan_mode' ? 'is-info' : 'is-pass';
            const causeTxt = tr.cause === 'unexplained'
              ? (tr.direction === 'downgrade' ? t('Unexplained ↓', '不明降级') : t('Unexplained', '不明切换'))
              : tr.cause === 'plan_mode' ? t('Plan Mode', 'Plan Mode 交接') : t('User switch', '用户切模');
            const chatInfo = state.host
              ? { title: t('Chat ', '对话 ') + String(tr.chatId || '').slice(0, 8) }
              : usageAnalyticsChatInfo({ id: tr.chatId, fallbackTitle: tr.fallbackTitle }, store, t('Untitled chat', '未命名对话'), isZhUi());
            return '<div class="ag-ua-rt-sw-item">' +
              '<span class="ag-ua-rt-pill ' + causeCls + '">' + esc(causeTxt) + '</span>' +
              '<span class="ag-ua-rt-sw-models ag-ua-ellipsis">' + esc(tr.fromModel) + ' → <b>' + esc(tr.toModel) + '</b></span>' +
              '<span class="ag-ua-muted ag-ua-num">' + esc(formatLogDateTime(tr.ms)) + '</span>' +
              (!state.host && tr.chatId ? '<button type="button" class="ag-ua-rt-jump" data-ua-action="open" data-ua-value="' + esc(tr.chatId) + '" title="' + esc(chatInfo.title) + '">' + t('Open →', '打开 →') + '</button>' : '') +
            '</div>';
          }).join('') + '</div></div>'
        : '';

      return '<section class="ag-ua-card ag-ua-rt-card">' +
        '<div class="ag-ua-rt-head">' +
          '<div class="ag-ua-rt-head-l"><h3>' + t('Model routing & downgrade prediction', '模型路由检测与降级预测') + '</h3>' +
            '<span class="ag-ua-rt-verdict ' + vMeta.cls + '">' + esc(vMeta.label) + '</span></div>' +
          '<div class="ag-ua-rt-head-r ag-ua-num">' +
            t('Mismatches ', '字段错配 ') + '<b>' + esc(intFmt(sum.fieldMismatchCount || 0)) + '</b> · ' +
            t('Unexplained ', '不明切换 ') + '<b>' + esc(intFmt(sum.unexplainedSwitches || 0)) + '</b> · ' +
            t('Sustained ', '持续样本 ') + '<b>' + esc(intFmt(sum.sustSamples || 0)) + '</b>' +
          '</div>' +
        '</div>' +
        '<div class="ag-ua-rt-sigs">' + (Array.isArray(ra.signals) ? ra.signals.map(renderSignalCard).join('') : '') + '</div>' +
        modelTableHtml +
        detailHtml +
        transHtml +
        '<div class="ag-ua-rt-boundary">' +
          t('Boundary: local telemetry detects explicit switches, field mismatches, and clear TPS/TTFT/thinking shifts; server-side shadow routing keeping the same model name and latency profile is only a risk warning.',
            '观测边界：本地数据库可排查明面模型切换、字段错配及明显的速率/首字/思考深度异常；若服务端在保持相同模型名且延迟与思考分布接近的前提下做“同壳暗降”，本地统计仅作风险预警参考。') +
        '</div></section>';
    }

    function logDetailHtml(item, chatTitle, wsLabel) {
      const dur = num(item.durSec);
      const ttftPct = dur > 0 ? Math.min(100, Math.max(0, num(item.ttft) / dur * 100)) : 100;
      const isErr = Boolean(item.errCode || item.errMsg);
      const fm = item.fieldMismatch || null;
      const ctxPct = Math.min(100, num(item.ctxPct));
      return '<div class="ag-ua-log-detail ag-ua-num">' +
        (isErr
          ? '<div class="ag-ua-err-note"><strong>ERROR ' + esc(item.errCode || '') + '</strong><span class="ag-ua-mono">' + esc(item.errMsg || t('Request failed', '请求失败')) + '</span></div>'
          : '') +
        (fm
          ? '<div class="ag-ua-err-note"><strong>' + t('MODEL MISMATCH', '模型字段错配') + '</strong><span class="ag-ua-mono">display=' + esc(fm.display || '—') + ' | id=' + esc(fm.modelId || '—') + ' | planner=' + esc(fm.planner || '—') + '</span></div>'
          : '') +
        '<div class="ag-ua-detail-grid">' +
          '<div><div class="ag-ua-ld-k">' + t('Latency split (total ', '延迟拆分（总计 ') + esc(exact(dur)) + 's' + t(')', '）') + '</div>' +
            '<div class="ag-ua-ld-v">' + t('TTFT ', '首字 ') + esc(exact(item.ttft)) + 's · ' + t('Stream ', '流式 ') + esc(exact(item.stream)) + 's</div>' +
            '<div class="ag-ua-wf-mini" aria-hidden="true">' +
            (isErr
              ? '<i style="width:100%;background:var(--ag-ua-bad)"></i>'
              : '<i style="width:' + ttftPct.toFixed(1) + '%;background:var(--ag-ua-d3)"></i><i style="width:' + (100 - ttftPct).toFixed(1) + '%;background:var(--ag-ua-d1)"></i>') +
            '</div></div>' +
          '<div><div class="ag-ua-ld-k">' + t('Output split', '输出拆分') + '</div>' +
            '<div class="ag-ua-ld-v">' + (isErr ? t('No output', '无输出') : t('Think ', '思考 ') + esc(intFmt(item.thinkTok)) + t(' · Reply ', ' · 回复 ') + esc(intFmt(item.respTok))) + '</div>' +
            '<div class="ag-ua-ld-sub">' + (num(item.tps) > 0 ? t('Stream speed ', '流式速度 ') + esc(exact(item.tps)) + ' tok/s' : (isErr ? t('Request incomplete', '请求未完成') : '—')) + '</div></div>' +
          '<div><div class="ag-ua-ld-k">' + (num(item.cacheWrite) > 0 ? t('Cache write & context', '缓存写入与上下文') : t('Context window', '上下文占用')) + '</div>' +
            '<div class="ag-ua-ld-v">' + (num(item.cacheWrite) > 0
              ? t('Write ', '写入 ') + esc(intFmt(item.cacheWrite)) + ' · ' + t('Context ', '上下文 ') + esc(usageAnalyticsShare(ctxPct))
              : esc(usageAnalyticsShare(ctxPct))) + '</div>' +
            '<div class="ag-ua-ld-sub">' + esc(intFmt(item.ctx)) + ' / ' + esc(intFmt(item.maxCtx)) + '</div></div>' +
          '<div><div class="ag-ua-ld-k">' + t('Origin & step', '归属与步骤') + '</div>' +
            '<div class="ag-ua-ld-v">' + (item.isSubagent ? t('Subagent call', '子智能体调用') : t('Main chat call', '主对话调用')) + ' · #' + esc(item.step) + '</div>' +
            '<div class="ag-ua-ld-sub ag-ua-ellipsis" title="' + esc(chatTitle) + '">' + esc(chatTitle) + '</div></div>' +
        '</div>' +
        '<div class="ag-ua-detail-foot"><span>' + t('Project: ', '项目：') + esc(wsLabel) + ' · ' + t('Effort: ', '推理强度：') + esc(effortLabel(item.effort)) +
          ' · ' + t('Est. API: ', 'API 估算：') + esc(formatUsd(item.estCostUsd)) + '</span>' +
          '<span class="ag-ua-detail-acts">' +
          '<button type="button" class="is-acc" data-ua-action="filter-chat" data-ua-value="' + esc(item.chatId) + '">' +
            (state.logChatId === item.chatId ? t('Show all chats', '查看全部对话') : t('Only this chat', '只看此对话请求')) + '</button>' +
          (state.host ? '' : '<button type="button" data-ua-action="open" data-ua-value="' + esc(item.chatId) + '">' + t('Open chat →', '打开对话 →') + '</button>') +
          '</span></div></div>';
    }

    function buildPageList(cur, total) {
      if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
      if (cur <= 4) return [1, 2, 3, 4, 5, '…', total];
      if (cur >= total - 3) return [1, '…', total - 4, total - 3, total - 2, total - 1, total];
      return [1, '…', cur - 1, cur, cur + 1, '…', total];
    }

    function buildLogsParts(store) {
      const logs = result?.logs || { items: [], totalMatched: 0, totalAll: 0, errorCount: 0, slowCount: 0, page: 1, pageSize: 20, totalPages: 1 };
      const startIdx = logs.totalMatched > 0 ? (logs.page - 1) * logs.pageSize + 1 : 0;
      const endIdx = Math.min(logs.totalMatched, logs.page * logs.pageSize);
      const rows = logs.items.map((item) => {
        const info = state.host
          ? { title: t('Chat ', '对话 ') + item.chatId.slice(0, 8), workspace: '' }
          : usageAnalyticsChatInfo({ id: item.chatId, projectId: item.projectId, fallbackTitle: item.fallbackTitle }, store, t('Untitled chat', '未命名对话'), isZhUi());
        const ws = info.workspace || projectLabel(item.projectId, store);
        const projChat = ws ? ws + ' · ' + info.title : info.title;
        const isReqErr = Boolean(item.errCode || item.errMsg);
        const hasMismatch = Boolean(item.fieldMismatch);
        const isAbnormal = isReqErr || hasMismatch;
        const hit = num(item.cacheHitRate);
        const hitCls = hit >= 75 ? 'is-good' : hit >= 40 ? 'is-warn' : 'is-bad';
        const dur = num(item.durSec);
        const open = expandedLog === item.id;
        return '<div class="ag-ua-log-item' + (open ? ' is-open' : '') + (isAbnormal ? ' is-err' : '') + '">' +
          '<button type="button" class="ag-ua-log-row" data-ua-action="expand-log" data-ua-value="' + esc(item.id) + '" aria-expanded="' + open + '">' +
            '<span style="color:var(--ag-ua-muted);font-size:11.5px">' + esc(formatLogDateTime(item.ms)) + '</span>' +
            '<span style="display:flex;align-items:center;gap:5px;min-width:0"><span class="ag-ua-ellipsis" style="font-weight:500" title="' + esc(item.fullModel || item.model) + '">' + esc(item.model) + '</span>' +
              (item.isSubagent ? '<span class="ag-ua-tag-sub">' + t('Sub', '子智能体') + '</span>' : '') +
              (hasMismatch ? '<span class="ag-ua-tag-err">' + t('Mismatch', '字段错配') + '</span>' : '') + '</span>' +
            '<span class="ag-ua-ellipsis" style="color:var(--ag-ua-muted);font-size:11.5px" title="' + esc(projChat) + '">' + esc(projChat) + '</span>' +
            '<span class="r" style="color:var(--ag-ua-fg2)">' + esc(intFmt(item.inTok)) + '</span>' +
            '<span class="r" style="font-weight:550">' + (isReqErr && !num(item.outTok) ? '—' : esc(intFmt(item.outTok))) + '</span>' +
            '<span class="r" style="color:var(--ag-ua-muted)">' + esc(intFmt(item.cacheRead)) + '</span>' +
            '<span class="r ' + hitCls + '" style="font-weight:500">' + esc(usageAnalyticsShare(hit)) + '</span>' +
            '<span class="r">' + (isReqErr ? '<span class="ag-ua-tag-err">' + esc(item.errCode || 'ERR') + '</span>' : '<span' + (dur >= 15 ? ' class="is-warn"' : '') + '>' + esc(exact(dur)) + 's</span>') + '</span>' +
          '</button>' + (open ? logDetailHtml(item, info.title, ws) : '') + '</div>';
      }).join('');

      const pageItems = buildPageList(logs.page, logs.totalPages);
      const pageSizes = [10, 20, 50, 100];
      const pageButtons = '<div class="ag-ua-pg-list" role="navigation" aria-label="' + t('Pagination', '分页') + '">' +
        '<button type="button" class="ag-ua-pg-btn" data-ua-action="log-page" data-ua-value="' + Math.max(1, logs.page - 1) + '" aria-label="' + t('Previous page', '上一页') + '"' + (logs.page <= 1 ? ' disabled' : '') + '>‹</button>' +
        pageItems.map((p) => p === '…'
          ? '<span class="ag-ua-pg-dots" aria-hidden="true">···</span>'
          : '<button type="button" class="ag-ua-pg-btn" data-ua-action="log-page" data-ua-value="' + p + '"' + (p === logs.page ? ' aria-current="page"' : '') + '>' + p + '</button>'
        ).join('') +
        '<button type="button" class="ag-ua-pg-btn" data-ua-action="log-page" data-ua-value="' + Math.min(logs.totalPages, logs.page + 1) + '" aria-label="' + t('Next page', '下一页') + '"' + (logs.page >= logs.totalPages ? ' disabled' : '') + '>›</button></div>';
      const sizeSelect = '<label class="ag-ua-pg-size"><select data-ua-control="log-page-size" aria-label="' + t('Rows per page', '每页条数') + '">' +
        pageSizes.map((sz) => '<option value="' + sz + '"' + (sz === logs.pageSize ? ' selected' : '') + '>' + sz + t(' / page', ' 条/页') + '</option>').join('') +
        '</select><span class="ag-ua-chev" aria-hidden="true">⌄</span></label>';
      const jumpBox = logs.totalPages > 7
        ? '<label class="ag-ua-pg-jump"><span>' + t('Go to', '跳至') + '</span><input type="number" min="1" max="' + logs.totalPages + '" data-ua-control="log-jump" aria-label="' + t('Jump to page', '跳转页码') + '" placeholder="' + logs.page + '"><span>' + t('', '页') + '</span></label>'
        : '';

      const filterSeg =
        '<button type="button" data-ua-action="log-filter" data-ua-value="all" aria-pressed="' + (state.logFilter === 'all') + '">' + t('All', '全部') + '</button>' +
        '<button type="button" data-ua-action="log-filter" data-ua-value="error" aria-pressed="' + (state.logFilter === 'error') + '">' + t('Errors ', '仅异常 ') + intFmt(logs.errorCount) + '</button>' +
        '<button type="button" data-ua-action="log-filter" data-ua-value="slow" aria-pressed="' + (state.logFilter === 'slow') + '">' + t('Slow', '慢请求') + (logs.slowCount ? ' ' + intFmt(logs.slowCount) : '') + '</button>';
      const summary = logs.totalMatched
        ? t('Showing ', '显示 ') + startIdx + '–' + endIdx + t(' of ', ' 条，共 ') + intFmt(logs.totalMatched) + t(' requests', ' 条')
        : t('0 requests', '共 0 条');
      const card =
        '<div class="ag-ua-log-cols">' +
          '<span>' + t('Time ↓', '时间 ↓') + '</span><span>' + t('Model', '模型') + '</span><span>' + t('Project / Chat', '项目 / 对话') + '</span>' +
          '<span class="r">' + t('Input', '输入 TOKEN') + '</span><span class="r">' + t('Output', '输出 TOKEN') + '</span><span class="r">' + t('Cache', '缓存 TOKEN') + '</span>' +
          '<span class="r">' + t('Hit %', '命中率') + '</span><span class="r">' + t('Latency', '耗时 / 状态') + '</span>' +
        '</div>' +
        (rows || '<div class="ag-ua-empty">' + t('No matching requests.', '没有匹配的请求记录。') + '</div>') +
        '<div class="ag-ua-log-pager ag-ua-num"><span>' + t('Page ', '第 ') + logs.page + ' / ' + logs.totalPages + t('', ' 页') + '</span>' +
          '<div class="ag-ua-pager-ctrl">' + pageButtons + sizeSelect + jumpBox + '</div></div>';

      return { filterSeg, summary, card };
    }

    function logsSection(store) {
      const placeholder = state.host
        ? t('Filter by chat ID, model, project or error code…', '筛选对话 ID、模型、项目或错误码…')
        : t('Filter by chat, model, project or error…', '筛选对话、模型、项目或报错…');
      const parts = buildLogsParts(store);
      return '<section><div class="ag-ua-log-hd"><div class="ag-ua-log-hd-l"><h4>' + t('Request logs', '详细记录') + '</h4>' +
        '<input type="search" class="ag-ua-log-search" data-ua-control="log-search" value="' + esc(state.logSearch) + '" placeholder="' + esc(placeholder) + '" aria-label="' + esc(placeholder) + '">' +
        '<div class="ag-ua-seg" data-ua-slot="log-filter-seg">' + parts.filterSeg + '</div>' +
        (state.selectedDay ? '<button type="button" class="ag-ua-pill-btn ag-ua-pill-btn--acc" data-ua-action="day" data-ua-value="' + esc(state.selectedDay) + '">' + esc(prettyDay(state.selectedDay)) + t(' ×', ' ×') + '</button>' : '') +
        (state.logChatId ? '<button type="button" class="ag-ua-pill-btn ag-ua-pill-btn--acc" data-ua-action="filter-chat" data-ua-value="' + esc(state.logChatId) + '">' + t('Single chat ×', '单对话筛选 ×') + '</button>' : '') +
        '</div><span class="ag-ua-num" data-ua-slot="log-summary" style="font-size:12px;color:var(--ag-ua-muted)">' + parts.summary + '</span></div>' +
        '<div class="ag-ua-log-hint">' + t('Click any row to inspect latency split, thinking/reply output and raw errors', '点击任意行可查看单次请求的延迟拆分、思考/回复输出与原始报错') + '</div>' +
        '<div class="ag-ua-card ag-ua-log-card" data-ua-slot="log-card">' + parts.card + '</div></section>';
    }

    function notice() {
      if (loading && !result) {
        return '<div class="ag-ua-notice ag-ua-skeleton" role="status">' +
          (state.host ? t('Reading usage from ', '正在读取远程用量 · ') + esc(state.host) + '…'
            : t('Building local usage index… First scan may take a few seconds on large histories.', '正在构建本地用量索引… 历史对话较多时首次扫描可能需要几秒钟。')) + '</div>';
      }
      if (!loading && !result?.ok) {
        return '<div class="ag-ua-notice" role="status">' +
          (state.host ? t('Could not read usage from ', '暂时无法读取远程用量 · ') + esc(state.host) +
            t('. Check the SSH connection and refresh.', '。请检查 SSH 连接后刷新。')
            : t('Local usage could not be read. Try refreshing.', '暂时无法读取本地用量，请刷新重试。')) + '</div>';
      }
      if (result && result.sqliteAvailable === false) {
        return '<div class="ag-ua-notice" role="status">' +
          t('Local analytics needs Node.js 22.13 or later. Live model quotas above remain available.',
            '本地分析需要 Node.js 22.13 或更高版本。上方实时模型配额仍可正常查看。') + '</div>';
      }
      const ss = result?.scanStats;
      if (ss && ss.totalDbs > 0 && ss.failedDbs >= ss.totalDbs) {
        return '<div class="ag-ua-notice" role="status">' +
          (state.host
            ? t('Remote conversation databases could not be parsed (' + ss.failedDbs + '/' + ss.totalDbs + '). Try refreshing.',
              '未能解析远程会话数据库（' + ss.failedDbs + '/' + ss.totalDbs + '），请稍后刷新重试。')
            : t('Local conversation databases could not be parsed (' + ss.failedDbs + '/' + ss.totalDbs + '). Antigravity may have updated its schema or locked the files — try refreshing.',
              '未能解析本地会话数据库（' + ss.failedDbs + '/' + ss.totalDbs + '），可能是 Antigravity 更新了数据结构或文件正被占用，请稍后刷新重试。')) + '</div>';
      }
      return '';
    }

    function partialScanBanner() {
      const ss = result?.scanStats;
      if (!ss || !ss.failedDbs || ss.failedDbs >= ss.totalDbs) return '';
      return '<div class="ag-ua-notice" role="status">' +
        t('Skipped ' + ss.failedDbs + ' of ' + ss.totalDbs + (state.host ? ' remote' : ' local') + ' databases (locked or unrecognized schema).',
          '已跳过 ' + ss.failedDbs + ' / ' + ss.totalDbs + ' 个无法读取或结构不兼容的' + (state.host ? '远程' : '本地') + '会话库。') + '</div>';
    }

    let tooltip = null, tooltipTarget = null;
    let tipBounds = null, tipSize = null, tipTextCache = '';
    let tipRaf = 0, pendingTipPos = null;

    function cancelTipRaf() {
      if (tipRaf) {
        cancelAnimationFrame(tipRaf);
        tipRaf = 0;
      }
      pendingTipPos = null;
    }

    function applyTipPosition(clientX, clientY, anchorEl) {
      if (!tooltip) return;
      if (!tipBounds) tipBounds = root.getBoundingClientRect();
      if (!tipSize) {
        const box = tooltip.getBoundingClientRect();
        tipSize = { w: box.width || 160, h: box.height || 36 };
      }
      let x, y;
      if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
        x = clientX - tipBounds.left;
        y = clientY - tipBounds.top;
      } else if (anchorEl) {
        const a = anchorEl.getBoundingClientRect();
        x = (a.left + a.right) / 2 - tipBounds.left;
        y = (a.top + a.bottom) / 2 - tipBounds.top;
      } else {
        return;
      }
      const cw = root.clientWidth || tipBounds.width || 800;
      const ch = root.clientHeight || tipBounds.height || 600;
      const rawLeft = x + 12 + tipSize.w <= cw - 8 ? x + 12 : x - tipSize.w - 12;
      const rawTop = y + 12 + tipSize.h <= ch - 8 ? y + 12 : y - tipSize.h - 12;
      const left = Math.round((root.scrollLeft || 0) + Math.max(8, Math.min(rawLeft, Math.max(8, cw - tipSize.w - 8))));
      const top = Math.round((root.scrollTop || 0) + Math.max(8, Math.min(rawTop, Math.max(8, ch - tipSize.h - 8))));
      tooltip.style.transform = 'translate3d(' + left + 'px,' + top + 'px,0)';
    }

    function hideTooltip() {
      cancelTipRaf();
      tooltipTarget?.removeAttribute('aria-describedby');
      tooltip?.remove();
      tooltip = tooltipTarget = tipBounds = tipSize = null;
      tipTextCache = '';
    }

    function showTooltip(event) {
      const el = event.target.closest?.('[data-ua-tip]');
      if (!el) return;
      const text = el.getAttribute('data-ua-tip');
      if (!text) return;
      if (el === tooltipTarget && tooltip) {
        applyTipPosition(event.clientX, event.clientY, el);
        return;
      }
      cancelTipRaf();
      tooltipTarget?.removeAttribute('aria-describedby');
      tooltipTarget = el;
      if (!tooltip) {
        tooltip = document.createElement('div');
        tooltip.id = 'ag-ua-tooltip';
        tooltip.setAttribute('role', 'tooltip');
        root.appendChild(tooltip);
        tipBounds = root.getBoundingClientRect();
      }
      if (text !== tipTextCache) {
        tooltip.textContent = text;
        tipTextCache = text;
        tipSize = null;
      }
      el.setAttribute('aria-describedby', tooltip.id);
      applyTipPosition(event.clientX, event.clientY, el);
    }

    function moveTooltip(event) {
      if (!tooltip || !tooltipTarget) return;
      pendingTipPos = [event.clientX, event.clientY];
      if (tipRaf) return;
      tipRaf = requestAnimationFrame(() => {
        tipRaf = 0;
        if (!pendingTipPos || !tooltip) return;
        const [cx, cy] = pendingTipPos;
        pendingTipPos = null;
        applyTipPosition(cx, cy, tooltipTarget);
      });
    }

    function leaveTooltip(event) {
      if (!tooltipTarget || !tooltipTarget.contains(event.target)) return;
      const next = event.relatedTarget;
      if (next && (tooltipTarget.contains(next) || next.closest?.('[data-ua-tip]'))) return;
      hideTooltip();
    }

    function render({ logsOnly = false } = {}) {
      if (destroyed) return;
      if (composingSearch) {
        pendingRender = true;
        if (!logsOnly) pendingFullRender = true;
        return;
      }
      const needFull = !logsOnly || pendingFullRender;
      pendingRender = false;
      pendingFullRender = false;
      hideTooltip();
      const store = currentStore();
      const bodyNotice = notice();
      if (!needFull && !bodyNotice) {
        const segSlot = root.querySelector?.('[data-ua-slot="log-filter-seg"]');
        const sumSlot = root.querySelector?.('[data-ua-slot="log-summary"]');
        const cardSlot = root.querySelector?.('[data-ua-slot="log-card"]');
        if (segSlot && sumSlot && cardSlot) {
          const parts = buildLogsParts(store);
          segSlot.innerHTML = parts.filterSeg;
          sumSlot.innerHTML = parts.summary;
          cardSlot.innerHTML = parts.card;
          return;
        }
      }
      const searchActive = document.activeElement?.getAttribute?.('data-ua-control') === 'log-search';
      const selStart = searchActive ? document.activeElement.selectionStart : null;
      const selEnd = searchActive ? document.activeElement.selectionEnd : selStart;
      const prevScrollTop = typeof root.scrollTop === 'number' ? root.scrollTop : 0;
      const quota = state.host ? '' : '<div data-ua-slot="quota-strip">' + quotaStrip() + '</div>';
      lastQuotaSig = state.host ? '' : quotaSignature(pickFreshestQuota());
      const mainBody = bodyNotice
        ? quota + bodyNotice
        : partialScanBanner() +
          kpiRow(result.kpis) +
          quota +
          weeklyLedgerSection() +
          '<div class="ag-ua-grid-2">' + trendCard() + heatmapCard() + '</div>' +
          '<div class="ag-ua-grid-2">' +
            donutCard('model', t('Models', '模型分布'), 'cpu', store) +
            donutCard('project', t('Projects', '项目分布'), 'folder', store) +
          '</div>' +
          '<div class="ag-ua-grid-2">' +
            donutCard('effort', t('Reasoning effort', '推理强度分布'), 'sliders', store) +
            donutCard('tokenType', t('Token breakdown', 'Token 构成'), 'layers', store) +
          '</div>' +
          routingSection(store) +
          logsSection(store);
      root.innerHTML = '<div class="ag-ua-layout">' + filterBar(store) + mainBody + '</div>';
      if (prevScrollTop > 0 && typeof root.scrollTop === 'number') {
        root.scrollTop = prevScrollTop;
      }
      if (searchActive) {
        const input = root.querySelector('input[data-ua-control="log-search"]');
        if (input && typeof input.focus === 'function') {
          input.focus();
          if (typeof selStart === 'number' && typeof input.setSelectionRange === 'function') {
            input.setSelectionRange(selStart, typeof selEnd === 'number' ? selEnd : selStart);
          }
        }
      }
    }

    function matchingReduxChatIds(term) {
      const q = String(term || '').trim().toLocaleLowerCase();
      if (!q) return [];
      const store = currentStore();
      const summaries = store?.trajectorySummaries?.summaries;
      if (!summaries || typeof summaries !== 'object') return [];
      const out = [];
      for (const cid of Object.keys(summaries)) {
        const info = usageAnalyticsChatInfo({ id: cid }, store, '', isZhUi());
        if ((info.title + ' ' + info.workspace).toLocaleLowerCase().includes(q)) {
          out.push(cid);
          if (out.length >= 200) break;
        }
      }
      return out;
    }

    async function refresh(reuseRemote = false, { logsOnly = false, forceQuota = false } = {}) {
      if (destroyed) return;
      const current = ++ticket;
      const hadResult = Boolean(result);
      loading = true;
      if (!hadResult) render();
      try {
        const payload = {
          host: state.host,
          reuseRemoteSnapshot: Boolean(reuseRemote && state.host),
          forceQuota: Boolean(forceQuota && !state.host),
          range: state.range,
          filters: { ...state.filters },
          selectedDay: state.selectedDay,
          logFilter: state.logFilter,
          logSearch: state.logSearch,
          logChatIds: !state.host && state.logSearch ? matchingReduxChatIds(state.logSearch) : [],
          logChatId: state.logChatId,
          logPage: state.logPage,
          logPageSize: state.logPageSize
        };
        const next = await request(payload);
        if (current === ticket) result = next;
      } catch {
        if (current === ticket) result = null;
      } finally {
        if (current === ticket && !destroyed) {
          loading = false;
          render({ logsOnly: Boolean(logsOnly && hadResult) });
        }
      }
    }

    function show() {
      if (destroyed) return;
      window.__ag_load_overview_quota?.();
      return refresh();
    }

    function onClick(event) {
      const el = event.target.closest?.('[data-ua-action]');
      if (!el || el.disabled) return;
      const action = el.getAttribute('data-ua-action');
      const value = el.getAttribute('data-ua-value') || '';
      if (action === 'open') { openChat(value); return; }
      if (action === 'routing-model') { state.routingModel = value; render(); return; }
      if (action === 'ledger-pool') { state.ledgerPool = value; render(); return; }
      if (action === 'toggle-ledger-expand') { state.ledgerExpanded = !state.ledgerExpanded; render(); return; }
      if (action === 'copy-weekly-ledger') {
        const text = buildWeeklyLedgerCopyText(result?.weeklyLedger);
        if (text) {
          const markCopied = () => {
            if (destroyed) return;
            ledgerCopied = true;
            clearTimeout(ledgerCopyTimer);
            ledgerCopyTimer = setTimeout(() => {
              ledgerCopied = false;
              ledgerCopyTimer = null;
              if (!destroyed) render();
            }, 1800);
            render();
          };
          if (navigator?.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(text).then(markCopied).catch(() => {});
          } else {
            try {
              const ta = document.createElement('textarea');
              ta.value = text;
              ta.setAttribute('readonly', '');
              ta.style.position = 'fixed';
              ta.style.opacity = '0';
              document.body.appendChild(ta);
              ta.select();
              document.execCommand('copy');
              ta.remove();
              markCopied();
            } catch {}
          }
        }
        return;
      }
      if (action === 'refresh-quota') {
        try { if (typeof window.__agRequestQuotaRefresh === 'function') window.__agRequestQuotaRefresh(''); } catch {}
        refresh(false, { forceQuota: true });
        return;
      }
      if (action === 'trend-metric') { state.trendMetric = value; render(); return; }
      if (action === 'hm-mode') { state.hmMode = value; render(); return; }
      if (action === 'donut-mode') {
        const [groupKey, mode] = value.split(':');
        if (groupKey && mode) { state.donuts[groupKey] = mode; render(); }
        return;
      }
      if (action === 'expand-log') {
        expandedLog = expandedLog === value ? '' : value;
        render();
        return;
      }
      if (action === 'refresh') {
        try { if (typeof window.__agRequestQuotaRefresh === 'function') window.__agRequestQuotaRefresh(''); } catch {}
        if (typeof CustomEvent === 'function') document.dispatchEvent(new CustomEvent('ag-quota-refresh'));
        refresh(false, { forceQuota: true });
        return;
      }
      if (action === 'clear-filters') {
        state.filters = { model: '', project: '', effort: '', source: '' };
        state.selectedDay = '';
        state.logChatId = '';
        state.logPage = 1;
        expandedLog = '';
        refresh(true);
        return;
      }
      if (action === 'toggle-filter') {
        const sep = value.indexOf(':');
        if (sep > 0) {
          const fk = value.slice(0, sep), fv = value.slice(sep + 1);
          if (Object.hasOwn(state.filters, fk)) {
            state.filters[fk] = state.filters[fk] === fv ? '' : fv;
            state.logPage = 1;
            expandedLog = '';
            refresh(true);
          }
        }
        return;
      }
      if (action === 'range') {
        state.range = value;
        state.selectedDay = '';
        state.logPage = 1;
        expandedLog = '';
        refresh(true);
        return;
      }
      if (action === 'day') {
        state.selectedDay = state.selectedDay === value ? '' : value;
        state.logPage = 1;
        expandedLog = '';
        refresh(true);
        return;
      }
      if (action === 'log-filter') {
        state.logFilter = value;
        state.logPage = 1;
        expandedLog = '';
        refresh(true);
        return;
      }
      if (action === 'filter-chat') {
        state.logChatId = state.logChatId === value ? '' : value;
        state.logPage = 1;
        expandedLog = '';
        refresh(true);
        return;
      }
      if (action === 'log-page') {
        const nextPage = Math.max(1, Number(value) || 1);
        if (nextPage !== state.logPage) {
          state.logPage = nextPage;
          expandedLog = '';
          refresh(true);
        }
      }
    }

    function jumpToLogPage(raw) {
      const total = Math.max(1, num(result?.logs?.totalPages) || 1);
      const n = Math.floor(Number(raw));
      if (!Number.isFinite(n) || n < 1) return;
      const clamped = Math.min(total, Math.max(1, n));
      if (clamped !== state.logPage) {
        state.logPage = clamped;
        expandedLog = '';
        refresh(true);
      }
    }

    function onChange(event) {
      const control = event.target.getAttribute?.('data-ua-control');
      if (!control) return;
      if (control === 'host') {
        state.host = event.target.value;
        state.filters = { model: '', project: '', effort: '', source: '' };
        state.selectedDay = '';
        state.logSearch = '';
        state.logChatId = '';
        state.logPage = 1;
        expandedLog = '';
        result = null;
        clearTimeout(searchTimer);
        refresh();
        return;
      }
      if (control === 'log-page-size') {
        const nextSize = Math.min(100, Math.max(10, Number(event.target.value) || 20));
        if (nextSize !== state.logPageSize) {
          state.logPageSize = nextSize;
          state.logPage = 1;
          expandedLog = '';
          refresh(true);
        }
        return;
      }
      if (control === 'log-jump') {
        jumpToLogPage(event.target.value);
        return;
      }
      if (!control.startsWith('filter-')) return;
      const key = control.slice(7);
      if (Object.hasOwn(state.filters, key)) {
        state.filters[key] = event.target.value || '';
        state.logPage = 1;
        expandedLog = '';
        refresh(true);
      }
    }

    function scheduleLogSearch(rawValue) {
      const next = String(rawValue || '');
      state.logSearch = next;
      state.logPage = 1;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchTimer = null;
        refresh(true, { logsOnly: true });
      }, 160);
    }

    function onCompositionStart(event) {
      if (event.target?.getAttribute?.('data-ua-control') !== 'log-search') return;
      composingSearch = true;
      clearTimeout(searchTimer);
      searchTimer = null;
    }

    function onCompositionEnd(event) {
      if (event.target?.getAttribute?.('data-ua-control') !== 'log-search') return;
      composingSearch = false;
      const next = String(event.target.value || '');
      if (next !== state.logSearch) {
        scheduleLogSearch(next);
      } else if (pendingRender) {
        render({ logsOnly: !pendingFullRender });
      }
    }

    function onInput(event) {
      if (event.target.getAttribute?.('data-ua-control') !== 'log-search') return;
      if (composingSearch || event.isComposing) {
        clearTimeout(searchTimer);
        searchTimer = null;
        clearTimeout(ledgerCopyTimer);
        ledgerCopyTimer = null;
        ledgerCopied = false;
        return;
      }
      scheduleLogSearch(event.target.value);
    }

    function onFocusOut(event) {
      if (composingSearch && event.target?.getAttribute?.('data-ua-control') === 'log-search') {
        composingSearch = false;
        const next = String(event.target.value || '');
        if (next !== state.logSearch) {
          scheduleLogSearch(next);
        } else if (pendingRender) {
          render({ logsOnly: !pendingFullRender });
        }
      }
      leaveTooltip(event);
    }

    function onKey(event) {
      if (event.isComposing || composingSearch) return;
      if (event.key === 'Escape' && tooltip) { hideTooltip(); event.stopPropagation(); return; }
      if (event.key === 'Enter' && event.target.getAttribute?.('data-ua-control') === 'log-jump') {
        event.preventDefault();
        jumpToLogPage(event.target.value);
        return;
      }
      if ((event.key === 'Enter' || event.key === ' ') && (
        (event.target.getAttribute?.('data-ua-action') === 'day' && event.target.tagName.toLowerCase() === 'g') ||
        event.target.getAttribute?.('data-ua-action') === 'routing-model'
      )) {
        event.preventDefault();
        onClick(event);
      }
    }

    function onQuota() {
      if (destroyed || state.host) return;
      const nextSig = quotaSignature(pickFreshestQuota());
      if (nextSig === lastQuotaSig) return;
      lastQuotaSig = nextSig;
      const quotaSlot = root.querySelector?.('[data-ua-slot="quota-strip"]');
      if (quotaSlot) {
        quotaSlot.innerHTML = quotaStrip();
        return;
      }
      if (result) render();
    }

    const handlers = {
      click: onClick,
      change: onChange,
      input: onInput,
      compositionstart: onCompositionStart,
      compositionend: onCompositionEnd,
      keydown: onKey,
      pointerover: showTooltip,
      pointermove: moveTooltip,
      focusin: showTooltip,
      pointerout: leaveTooltip,
      focusout: onFocusOut,
      scroll: hideTooltip
    };
    for (const [name, fn] of Object.entries(handlers)) root.addEventListener(name, fn);
    document.addEventListener('ag-quota-updated', onQuota);
    return {
      show,
      refresh,
      destroy() {
        destroyed = true;
        ticket++;
        cachedStore = null;
        composingSearch = false;
        pendingRender = false;
        pendingFullRender = false;
        clearTimeout(searchTimer);
        searchTimer = null;
        clearTimeout(ledgerCopyTimer);
        ledgerCopyTimer = null;
        ledgerCopied = false;
        hideTooltip();
        document.removeEventListener('ag-quota-updated', onQuota);
        for (const [name, fn] of Object.entries(handlers)) root.removeEventListener(name, fn);
        root.innerHTML = '';
      }
    };
  }

  function mountUsageAnalytics() {
    if (!ENABLED || IS_SWARM_PLUGIN_FRAME || !MODULES.usageAnalytics || !document.body) return;
    const pending = new Map();
    let sequence = 0;
    let modal, sidebar, nav, root, pane, cachedRouter = null;
    let openRequested = false, watchUntil = 0;
    let disposed = false;

    function reply(reqId, payload) {
      const entry = pending.get(reqId);
      if (!entry) return;
      pending.delete(reqId);
      clearTimeout(entry.timer);
      entry.resolve(payload);
    }

    function request(options) {
      if (disposed || typeof window.__agRequestUsageAnalytics !== 'function') {
        return Promise.resolve({ ok: false, error: 'unavailable' });
      }
      const reqId = 'usage-' + Date.now() + '-' + (++sequence);
      return new Promise((resolve) => {
        const timer = setTimeout(() => reply(reqId, { ok: false, error: 'timeout' }), options.host ? 120000 : 30000);
        pending.set(reqId, { resolve, timer });
        try {
          window.__agRequestUsageAnalytics(JSON.stringify({ ...options, reqId }));
        } catch {
          reply(reqId, { ok: false, error: 'unavailable' });
        }
      });
    }

    function closeSettings() {
      window.__ag_analytics_tab_open = false;
      const close = modal?.querySelector('button[data-testid*="close" i], button[aria-label^="Close" i], button[aria-label^="关闭"]');
      if (close) close.click();
      else if (modal) modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    }

    async function openChat(id) {
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return false;
      const link = document.querySelector('a[href="/c/' + id + '"]');
      let router = typeof cachedRouter?.navigate === 'function' ? cachedRouter : null;
      if (!router) {
        const found = findUsageAnalyticsContext().router;
        if (typeof found?.navigate === 'function') {
          cachedRouter = found;
          router = found;
        }
      }
      if (!router && !link) return false;
      closeSettings();
      if (router) {
        try {
          await router.navigate({ to: '/c/$cascadeId', params: { cascadeId: id } });
          return true;
        } catch {
          cachedRouter = null;
        }
      }
      if (link) link.click();
      return Boolean(link);
    }

    function deactivate(event) {
      const button = event.target.closest?.('button');
      if (button && button !== nav) {
        window.__ag_analytics_tab_open = false;
        modal.removeAttribute('data-ag-analytics-open');
        nav.setAttribute('aria-current', 'false');
      }
    }

    function deactivateOnSearch(event) {
      if (!window.__ag_analytics_tab_open || event.isComposing || event.key !== 'Enter') return;
      const searchInput = event.target?.closest?.('input[data-settings-search="true"], [data-testid="settings-search-input"]');
      if (searchInput && String(searchInput.value || '').trim()) {
        window.__ag_analytics_tab_open = false;
        modal?.removeAttribute('data-ag-analytics-open');
        nav?.setAttribute('aria-current', 'false');
      }
    }

    function activate() {
      modal.removeAttribute('data-ag-codex-settings-open');
      window.__ag_settings_tab_open = false;
      window.__ag_analytics_tab_open = true;
      modal.setAttribute('data-ag-analytics-open', '1');
      nav.setAttribute('aria-current', 'page');
      openRequested = false;
      pane.show();
    }

    function detach() {
      sidebar?.removeEventListener('click', deactivate, true);
      sidebar?.removeEventListener('keydown', deactivateOnSearch, true);
      nav?.removeEventListener('click', activate);
      modal?.removeAttribute('data-ag-analytics-open');
      root?.parentElement?.removeAttribute('data-ag-analytics-right-pane');
      pane?.destroy();
      for (const id of pending.keys()) reply(id, { ok: false, error: 'closed' });
      root?.remove();
      nav?.remove();
      sidebar = modal = root = nav = pane = cachedRouter = null;
    }

    function sync() {
      if (disposed) return;
      const next = document.querySelector('[data-testid="settings-sidebar"]');
      const group = Array.from(next?.firstElementChild?.children || []).find(el =>
        el.querySelector('[data-testid^="settings-nav-item-"]:not(#ag-settings-nav-btn):not(#ag-analytics-nav-btn)')
      );
      const wrap = group?.querySelector('#ag-settings-nav-wrap');
      if (group && next === sidebar && root?.isConnected && nav?.parentElement === group) {
        if (wrap && wrap.nextElementSibling !== nav) {
          wrap.parentElement.insertBefore(nav, wrap.nextElementSibling || null);
        }
        return;
      }
      if (sidebar) detach();
      if (!next) {
        window.__ag_analytics_tab_open = false;
        return;
      }
      if (!group) return;
      const dialog = next.closest('.settings-modal-container') || next.closest('[role="dialog"]');
      const split =
        next.closest('[data-split-root="true"]') ||
        next.closest('.relative.flex.w-full.h-full') ||
        dialog?.querySelector('[data-split-root="true"]') ||
        dialog?.querySelector('.relative.flex.w-full.h-full');
      let right = null;
      const containsSidebar = (node) => Boolean(node && (node === next || (typeof node.contains === 'function' && node.contains(next))));
      const mainScroller = dialog?.querySelector('[data-testid="settings-main-scroller"]');
      if (mainScroller && split && typeof split.contains === 'function' && split.contains(mainScroller)) {
        let cur = mainScroller;
        while (cur && cur.parentElement && cur.parentElement !== split) {
          cur = cur.parentElement;
        }
        if (cur && cur.parentElement === split && !containsSidebar(cur)) right = cur;
      }
      if (!right && split?.children?.length > 0) {
        const lastChild = split.children[split.children.length - 1];
        right = lastChild && !containsSidebar(lastChild) ? lastChild : split.children[1];
      }
      if (!dialog || !right) return;
      sidebar = next;
      modal = dialog;
      nav = document.createElement('button');
      nav.type = 'button';
      nav.id = 'ag-analytics-nav-btn';
      nav.setAttribute('data-testid', 'settings-nav-item-UsageAnalytics');
      nav.innerHTML = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 13h12M4 10V7m4 3V3m4 7V5"/></svg><span>' +
        (isOfficialChineseUi() ? '用量与分析' : 'Usage &amp; Analytics') + '</span>';
      group.insertBefore(nav, wrap?.nextSibling || null);
      root = document.createElement('div');
      root.id = 'ag-analytics-pane';
      right.setAttribute('data-ag-analytics-right-pane', '1');
      right.appendChild(root);
      const rawSshHosts = MODULES.sshRemote && Array.isArray(boot.userConfig?.sshHosts) ? boot.userConfig.sshHosts : [];
      const sshHosts = Array.from(
        new Set(
          rawSshHosts
            .map(host => String(host || '').trim())
            .filter(host => host && !host.startsWith('-') && /^[a-zA-Z0-9_@][a-zA-Z0-9._:@-]{0,127}$/.test(host))
        )
      );
      pane = createUsageAnalyticsPane({ root, request, isZhUi: isOfficialChineseUi, openChat, sshHosts });
      sidebar.addEventListener('click', deactivate, true);
      sidebar.addEventListener('keydown', deactivateOnSearch, true);
      nav.addEventListener('click', activate);
      if (openRequested || window.__ag_analytics_tab_open) activate();
    }

    function open() {
      watchUntil = Date.now() + 2000;
      openRequested = true;
      sync();
      if (!openRequested) return;
      if (nav) nav.click();
      else {
        const trigger = document.querySelector('[data-testid="settings-button"]');
        if (trigger) trigger.click();
        else openRequested = false;
      }
    }

    window.__ag_on_usage_analytics = reply;
    window.__ag_open_usage_analytics = open;
    let syncTimer = null, delayedSyncTimer = null;
    function scheduleSync(delay) {
      if (syncTimer === null) syncTimer = setTimeout(() => { syncTimer = null; sync(); }, delay);
    }
    function onDocClick(event) {
      if (disposed || !event.target?.closest?.('[data-testid="settings-button"]')) return;
      watchUntil = Date.now() + 2000;
      clearTimeout(syncTimer);
      syncTimer = null;
      scheduleSync(40);
      clearTimeout(delayedSyncTimer);
      delayedSyncTimer = setTimeout(() => { delayedSyncTimer = null; sync(); }, 160);
    }
    function onMutation(records) {
      if (disposed) return;
      if (records.some(r => r.target.closest?.('[data-testid="settings-sidebar"]'))) {
        sync();
        return;
      }
      if (sidebar) {
        if (!sidebar.isConnected || !root?.isConnected || !nav?.isConnected) sync();
        return;
      }
      if (openRequested) {
        sync();
        return;
      }
      if (syncTimer !== null) return;
      if (Date.now() < watchUntil || window.location?.search?.includes('settingsOpen=true') ||
          records.some(record => record.target === document.body && record.addedNodes?.length > 0)) {
        scheduleSync(40);
      }
    }
    document.addEventListener('click', onDocClick, true);
    const observer = new MutationObserver(onMutation);
    observer.observe(document.body, { childList: true, subtree: true });
    sync();
    window.__ag_cleanup_fns.push(() => {
      disposed = true;
      document.removeEventListener('click', onDocClick, true);
      clearTimeout(syncTimer);
      clearTimeout(delayedSyncTimer);
      observer.disconnect();
      detach();
      delete window.__ag_open_usage_analytics;
      delete window.__ag_on_usage_analytics;
    });
  }
