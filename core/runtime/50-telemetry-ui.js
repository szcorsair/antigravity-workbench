/**
 * Part 50: Unified Telemetry UI — Topbar 3 Capsules, Codex × agy-context-dashboard
 * Fused Bottom Composer Bar (4 Segments + 4 Detail Cards), Per-Turn Trailing Badges,
 * and Live 4-State Probe Loop.
 *
 * Single Source of Truth: consumes UnifiedTelemetrySnapshot pushed via
 * window.__ag_render_metrics(snapshot) from core/daemon/.
 */
  // Remove stale DOM nodes, observers, and timers from any prior bundle version
  try {
    for (const staleId of [
      'ag-topbar-capsules',
      'ag-topbar-tooltip',
      'ag-live-metrics-pill',
      'ag-side-metrics-pill',
      'ag-live-metrics-tooltip',
      'ag-turn-metrics-tooltip'
    ]) {
      const staleEl = document.getElementById(staleId);
      if (staleEl) staleEl.remove();
    }
    document.querySelectorAll('.ag-live-metrics-pill, .ag-topbar-capsules').forEach((el) => el.remove());
    document.querySelectorAll('[data-ag-row-mode]').forEach((el) => el.removeAttribute('data-ag-row-mode'));
    if (window.__ag_pane_states && typeof window.__ag_pane_states === 'object') {
      for (const k of Object.keys(window.__ag_pane_states)) {
        const ps = window.__ag_pane_states[k];
        if (ps && ps.roRaf && typeof cancelAnimationFrame === 'function') {
          try { cancelAnimationFrame(ps.roRaf); } catch (e) {}
        }
        if (ps && ps.ro) {
          try { ps.ro.disconnect(); } catch (e) {}
        }
      }
    }
    if (window.__ag_topbar_ro) {
      try { window.__ag_topbar_ro.disconnect(); } catch (e) {}
      window.__ag_topbar_ro = null;
    }
    if (window.__ag_turn_metrics_observer) {
      try { window.__ag_turn_metrics_observer.disconnect(); } catch (e) {}
      window.__ag_turn_metrics_observer = null;
    }
  } catch (e) {}

  const __agSkipTelemetryFrame = typeof IS_SWARM_PLUGIN_FRAME !== 'undefined' && IS_SWARM_PLUGIN_FRAME;
  const AG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const AG_RC_CID_RE = /^rc~[a-zA-Z0-9._:-]+~[a-zA-Z0-9._~:-]+$/;
  function isSupportedCascadeId(id) {
    return typeof id === 'string' && id.length <= 200 && !id.includes('..') && (AG_UUID_RE.test(id) || AG_RC_CID_RE.test(id));
  }
  const AG_HOVER_DEBOUNCE_MS = 250;
  const AG_CARD_WARM_WINDOW_MS = 350;
  const AG_CARD_LEAVE_GRACE_MS = 120;
  const AG_QUOTA_HOVER_COOLDOWN_MS = 4000;
  const AG_RING_R = 6.5;
  const AG_RING_C = Number((2 * Math.PI * AG_RING_R).toFixed(3));

  const metricsByCid = (window.__ag_metrics_by_cid =
    window.__ag_metrics_by_cid && typeof window.__ag_metrics_by_cid === 'object' ? window.__ag_metrics_by_cid : {});
  const metricsReceivedAt = (window.__ag_metrics_received_at =
    window.__ag_metrics_received_at && typeof window.__ag_metrics_received_at === 'object'
      ? window.__ag_metrics_received_at
      : {});
  const paneStates = (window.__ag_pane_states = {});

  function telIsMetricsEnabled() {
    return !__agSkipTelemetryFrame && MODULES.metrics !== false;
  }

  function telIsTopbarEnabled() {
    return telIsMetricsEnabled() && MODULES.topbarCapsules !== false;
  }

  function telIsBottomBarEnabled() {
    return telIsMetricsEnabled() && MODULES.bottomStatusBar !== false;
  }

  function telIsTurnMetricsEnabled() {
    return telIsMetricsEnabled() && MODULES.turnMetrics !== false;
  }

  function telIsZhUi() {
    return isOfficialChineseUi();
  }

  function telNormalizeLayout(val) {
    return val === 'detailed' ? 'detailed' : 'compact';
  }

  function telNormalizeSpeedView(val) {
    return val === 'cat' ? 'cat' : 'waveform';
  }

  function telNormalizeQuotaDisplay(val) {
    if (val === 'auto' || val === 'compact') return val;
    return 'both';
  }

  const telBootUserCfg = boot.userConfig && typeof boot.userConfig === 'object' ? boot.userConfig : {};
  const telUiState = (window.__ag_telemetry_ui_state = {
    layout: telNormalizeLayout(boot.telemetryLayout || telBootUserCfg.telemetryLayout),
    speedView: telNormalizeSpeedView(
      boot.telemetrySpeedView || telBootUserCfg.telemetrySpeedView || window.__ag_telemetry_speed_view
    ),
    quotaDisplay: telNormalizeQuotaDisplay(
      boot.telemetryQuotaDisplay || telBootUserCfg.telemetryQuotaDisplay || window.__ag_telemetry_quota_display
    ),
    compositionView: window.__ag_composition_view === 'bar' ? 'bar' : 'list',
    stepsDrawerOpen: false,
    chosenQuotaPool: null, // null -> auto-follow activePoolKey/model
    quotaRefreshingUntil: 0,
    lastQuotaHoverRefreshAt: 0,
    latestSnapshot: null,
    latestQuota: null,
    lastDispatchedQuotaSig: '',
    topbarDensity: 'wide',
    topbarObservedEl: null,
    topbarHoverTimer: null,
    topbarHideTimer: null,
    topbarActiveCard: null, // 'gemini' | 'claude' | 'speed'
    topbarPinned: false,
    topbarWarmUntil: 0,
    bottomHoverTimer: null,
    bottomHideTimer: null,
    bottomActiveCard: null, // 'speed' | 'tokens' | 'quota' | 'context'
    bottomOwnerPane: 'main',
    bottomPinned: false,
    bottomWarmUntil: 0,
    bottomAnchorSeg: null,
    prefSeq: 0
  });

  function telPersistPref(patch) {
    try {
      if (typeof window.__agUpdateSettings === 'function') {
        telUiState.prefSeq += 1;
        window.__agUpdateSettings(
          JSON.stringify({
            reqId: 'tel-' + Date.now() + '-' + telUiState.prefSeq,
            patch
          })
        );
      }
    } catch (e) {}
  }

  function telTriggerQuotaRefresh(reason) {
    const now = Date.now();
    if (reason === 'hover') {
      if (now - telUiState.lastQuotaHoverRefreshAt < AG_QUOTA_HOVER_COOLDOWN_MS) return;
      const fetchedAt = telUiState.latestQuota && Number(telUiState.latestQuota.fetchedAtMs);
      if (Number.isFinite(fetchedAt) && fetchedAt > 0 && now - fetchedAt < 15000) return;
      telUiState.lastQuotaHoverRefreshAt = now;
    }
    telUiState.quotaRefreshingUntil = now + 900;
    try {
      if (typeof window.__agRequestQuotaRefresh === 'function') {
        window.__agRequestQuotaRefresh(JSON.stringify({ reason: reason || 'manual', atMs: now }));
      }
    } catch (e) {}
  }

  // ============================================================================
  // Formatting & Pure View Helpers (Single Source of Truth, Zero Fabrication)
  // ============================================================================
  function telIsFiniteNonNeg(v) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0;
  }

  function telFmtCompactTok(n) {
    if (!telIsFiniteNonNeg(n)) return '—';
    const tiers = [
      [1e12, 'T', 0, ''],
      [1e9, 'B', 1e12, 'T'],
      [1e6, 'M', 1e9, 'B'],
      [1e3, 'K', 1e6, 'M']
    ];
    for (let i = 0; i < tiers.length; i++) {
      const [base, suffix, nextBase, nextSuffix] = tiers[i];
      if (n >= base) {
        const scaled = n / base;
        const rounded = Number(scaled.toFixed(1));
        if (nextBase && rounded * base >= nextBase) return '1' + nextSuffix;
        return rounded.toFixed(1).replace(/\.0$/, '') + suffix;
      }
    }
    return String(Math.round(n));
  }

  function telFmtCompactTok1(n) {
    if (!telIsFiniteNonNeg(n)) return '—';
    if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
    return String(Math.round(n));
  }

  function telFmtExactNum(n) {
    return telIsFiniteNonNeg(n) ? Math.round(n).toLocaleString('en-US') : '—';
  }

  function telFmtRate(n) {
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n.toFixed(1) : '—';
  }

  function telFmtPct(n, decimals = 1) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    const clamped = Math.max(0, Math.min(100, n));
    return clamped.toFixed(decimals) + '%';
  }

  function telFmtMs(ms) {
    if (!telIsFiniteNonNeg(ms)) return '—';
    const sec = ms / 1000;
    if (sec < 10) return sec.toFixed(2) + 's';
    if (sec < 60) return sec.toFixed(1) + 's';
    const m = Math.floor(sec / 60);
    const r = Math.floor(sec % 60);
    return m + 'm' + (r > 0 ? String(r).padStart(2, '0') + 's' : '');
  }

  function telFmtCountdownMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
    if (ms <= 0) return '即将刷新';
    const totalMin = Math.ceil(ms / 60000);
    if (totalMin < 1) return '<1m';
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    if (days >= 1) return days + '天 ' + hours + 'h';
    if (hours >= 1) return hours + 'h ' + mins + 'm';
    return mins + 'm';
  }

  function telWindowCountdownText(win, nowMs) {
    if (!win) return '—';
    if (typeof win.resetAtMs === 'number' && Number.isFinite(win.resetAtMs)) {
      return telFmtCountdownMs(win.resetAtMs - nowMs);
    }
    if (typeof win.countdownMs === 'number' && Number.isFinite(win.countdownMs)) {
      return telFmtCountdownMs(win.countdownMs);
    }
    return '—';
  }

  function telContextLevel(pct, fallbackLevel) {
    if (typeof pct === 'number' && Number.isFinite(pct)) {
      if (pct >= 90) return 'critical';
      if (pct >= 75) return 'warning';
      return 'normal';
    }
    if (fallbackLevel === 'critical' || fallbackLevel === 'warning') return fallbackLevel;
    return 'normal';
  }

  function telQuotaRemainingPct(win) {
    if (!win || win.disabled === true || win.available === false) return null;
    if (typeof win.remainingPct === 'number' && Number.isFinite(win.remainingPct)) {
      return Math.max(0, Math.min(100, win.remainingPct));
    }
    if (typeof win.remainingFraction === 'number' && Number.isFinite(win.remainingFraction)) {
      return Math.max(0, Math.min(100, win.remainingFraction * 100));
    }
    return null;
  }

  function telQuotaLevel(remPct, explicitLevel) {
    if (remPct === null) return 'unknown';
    if (remPct <= 10) return 'danger';
    if (remPct <= 25) return 'warn';
    if (explicitLevel === 'danger' || explicitLevel === 'warn' || explicitLevel === 'ok') return explicitLevel;
    return 'ok';
  }

  function telInferPoolKeyFromModel(modelLabel, pools) {
    const s = String(modelLabel || '').toLowerCase();
    if (!s) return null;
    if (
      /claude|anthropic|sonnet|opus|haiku|gpt|openai|perplexity|fable/i.test(s) ||
      /(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/i.test(s) ||
      /^3p(?:$|[-_])/i.test(s)
    ) {
      return 'claude';
    }
    if (/(?:^|[^a-z])argon(?:$|[^a-z])/i.test(s)) {
      return pools && pools.argon ? 'argon' : 'gemini';
    }
    if (/gemini|hydrogen|carbon|neon|orchestrator/i.test(s)) return 'gemini';
    return null;
  }

  function telGetPool(quota, key) {
    if (!quota || !quota.pools || typeof quota.pools !== 'object') return null;
    return quota.pools[key] || null;
  }

  function telListAvailablePools(quota) {
    if (!quota || !quota.pools || typeof quota.pools !== 'object') return [];
    const out = [];
    for (const k of ['gemini', 'claude', 'argon']) {
      if (quota.pools[k] && typeof quota.pools[k] === 'object') {
        out.push(quota.pools[k]);
      }
    }
    return out;
  }

  function telResolveActivePool(quota, modelLabel, preferredKey) {
    if (!quota || !quota.pools) return null;
    if (preferredKey && quota.pools[preferredKey]) return quota.pools[preferredKey];
    if (quota.activePoolKey && quota.pools[quota.activePoolKey]) return quota.pools[quota.activePoolKey];
    const inferred = telInferPoolKeyFromModel(modelLabel, quota.pools);
    if (inferred && quota.pools[inferred]) return quota.pools[inferred];
    return quota.pools.gemini || quota.pools.claude || quota.pools.argon || null;
  }

  function telComputeQuotaRingView(pool, displayMode) {
    if (!pool || typeof pool !== 'object') {
      return { five: null, week: null, show: null, arcPct: null, level: 'unknown', dot: null };
    }
    const fiveWin = pool['5h'] && typeof pool['5h'] === 'object' ? pool['5h'] : null;
    const weekWin = pool.weekly && typeof pool.weekly === 'object' ? pool.weekly : null;
    const fv = telQuotaRemainingPct(fiveWin);
    const wv = telQuotaRemainingPct(weekWin);
    const nums = [fv, wv].filter((v) => v !== null);
    const minVal = nums.length > 0 ? Math.min.apply(null, nums) : null;

    let show = null;
    if (displayMode === 'compact') {
      show = fiveWin ? '5h' : weekWin ? 'weekly' : null;
    } else if (displayMode === 'auto') {
      if (minVal !== null && minVal <= 25) {
        show = fv !== null && fv === minVal ? '5h' : 'weekly';
      } else {
        show = fiveWin ? '5h' : weekWin ? 'weekly' : null;
      }
    } else {
      // 'both': ring emphasizes tighter window
      if (fiveWin && fv !== null && (!weekWin || wv === null || fv <= wv)) {
        show = '5h';
      } else if (wv !== null) {
        show = 'weekly';
      } else {
        show = fiveWin ? '5h' : weekWin ? 'weekly' : null;
      }
    }

    const arcPct = show === '5h' ? fv : show === 'weekly' ? wv : null;
    const level = telQuotaLevel(arcPct, show === '5h' ? fiveWin && fiveWin.level : weekWin && weekWin.level);

    let dot = null;
    if (displayMode === 'compact' && show) {
      const other = show === '5h' ? wv : fv;
      if (other !== null && other <= 25) {
        dot = other <= 10 ? 'danger' : 'warn';
      }
    }

    return {
      five: fiveWin ? { present: true, remainingPct: fv, win: fiveWin } : null,
      week: weekWin ? { present: true, remainingPct: wv, win: weekWin } : null,
      show,
      arcPct,
      level,
      dot
    };
  }

  function telRingSvgHtml(pct, clsName, extraAttrs) {
    const hasVal = typeof pct === 'number' && Number.isFinite(pct);
    const ratio = hasVal ? Math.max(0, Math.min(1, pct / 100)) : 0;
    const dashArray = hasVal ? (AG_RING_C * ratio).toFixed(2) + ' ' + AG_RING_C : '2 2.6';
    return (
      '<svg class="' +
      clsName +
      '" viewBox="0 0 18 18" aria-hidden="true"' +
      (extraAttrs ? ' ' + extraAttrs : '') +
      '>' +
      '<circle class="ag-ring-track" cx="9" cy="9" r="' +
      AG_RING_R +
      '" fill="none" stroke-width="2.2"/>' +
      '<circle class="ag-ring-arc" cx="9" cy="9" r="' +
      AG_RING_R +
      '" fill="none" stroke-width="2.2" stroke-linecap="round" transform="rotate(-90 9 9)" stroke-dasharray="' +
      dashArray +
      '"/>' +
      '</svg>'
    );
  }

  function telSpeedIconSvgHtml(styleView, mood) {
    if (styleView === 'cat') {
      const eyeH = mood === 'sleep' ? 1 : 2;
      const eyeY = mood === 'sleep' ? 6 : 5;
      return (
        '<svg class="ag-cat-badge ag-cat-mood-' +
        escapeStatusHtml(mood || 'idle') +
        '" viewBox="0 0 16 10" aria-hidden="true">' +
        '<path class="ag-cat-outline" d="M3 1h1v1h1v1h6V2h1V1h1v1h1v6h-1v1h-1v1H4V9H3V8H2V2h1z"/>' +
        '<path class="ag-cat-body" d="M3 2h1v1h1v1h6V3h1V2h1v6h-1v1H4V8H3z"/>' +
        '<rect class="ag-cat-pink" x="3" y="2" width="1" height="1"/><rect class="ag-cat-pink" x="12" y="2" width="1" height="1"/>' +
        '<rect class="ag-cat-light" x="6" y="7" width="4" height="1"/>' +
        '<rect class="ag-cat-pink" x="7" y="6" width="2" height="1"/>' +
        '<g class="ag-cat-eyes"><rect class="ag-cat-eye" x="5" y="' +
        eyeY +
        '" width="1" height="' +
        eyeH +
        '"/><rect class="ag-cat-eye" x="10" y="' +
        eyeY +
        '" width="1" height="' +
        eyeH +
        '"/></g>' +
        '</svg>'
      );
    }
    return (
      '<svg class="ag-speed-wave-icon" viewBox="0 0 16 10" aria-hidden="true">' +
      '<path d="M1 5h3l2-4 3 8 2-4h4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
      '</svg>'
    );
  }

  function telBuildWaveformTrailSvg(samples, isLive) {
    const W = 132;
    const H = 46;
    const top = 6;
    const bottom = 3;
    const right = 5;
    const list = (Array.isArray(samples) ? samples : []).filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
    if (list.length === 0) {
      return (
        '<svg class="ag-speed-trail ag-speed-trail-wave" viewBox="0 0 ' +
        W +
        ' ' +
        H +
        '" aria-hidden="true">' +
        '<line class="ag-trail-base" x1="0" y1="' +
        (H - 0.5) +
        '" x2="' +
        W +
        '" y2="' +
        (H - 0.5) +
        '"/>' +
        '<line class="ag-trail-idle-line" x1="6" y1="' +
        Math.round(H * 0.58) +
        '" x2="' +
        (W - 6) +
        '" y2="' +
        Math.round(H * 0.58) +
        '"/>' +
        '</svg>'
      );
    }
    const slots = Math.max(list.length, 10);
    const last = list.length - 1;
    const end = W - right;
    const span = H - top - bottom;
    const hi = Math.max.apply(null, list);
    const lo = Math.min.apply(null, list);
    const flat = hi === lo;
    const maxV = hi * 1.08;
    const minV = lo * 0.7;
    const round1 = (v) => Math.round(v * 10) / 10;
    const xAt = (i) => round1(end - ((last - i) * end) / (slots - 1));
    const yAt = (v) => round1(flat ? top + span * 0.45 : top + span * (1 - (v - minV) / (maxV - minV || 1)));
    const pts = list.map((v, i) => [xAt(i), yAt(v)]);
    if (pts.length === 1) {
      pts.unshift([round1(Math.max(0, end - end / (slots - 1))), pts[0][1]]);
    }
    const lineD = 'M' + pts.map((p) => p[0] + ' ' + p[1]).join('L');
    const areaD = lineD + 'V' + H + 'H' + pts[0][0] + 'Z';
    const endPt = pts[pts.length - 1];
    return (
      '<svg class="ag-speed-trail ag-speed-trail-wave" viewBox="0 0 ' +
      W +
      ' ' +
      H +
      '" aria-hidden="true">' +
      '<line class="ag-trail-base" x1="0" y1="' +
      (H - 0.5) +
      '" x2="' +
      W +
      '" y2="' +
      (H - 0.5) +
      '"/>' +
      '<path class="ag-trail-area" d="' +
      areaD +
      '"/>' +
      '<path class="ag-trail-line" d="' +
      lineD +
      '"/>' +
      '<circle class="ag-trail-dot' +
      (isLive ? ' is-live' : '') +
      '" cx="' +
      endPt[0] +
      '" cy="' +
      endPt[1] +
      '" r="2.6"/>' +
      '</svg>'
    );
  }

  function telBuildPixelCatTrailSvg(samples, mood, strideSec) {
    const W = 132;
    const H = 46;
    const top = 18;
    const endX = W - 18;
    const list = (Array.isArray(samples) ? samples : []).filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
    const snap2 = (v) => Math.round(v / 2) * 2;
    let lineD = '';
    let areaD = '';
    let peakY = null;
    let endY = H - 2;

    if (list.length > 0) {
      const maxV = Math.max.apply(null, list) * 1.06;
      const minV = Math.min.apply(null, list) * 0.8;
      const slots = Math.max(list.length, 10);
      const last = list.length - 1;
      const xAt = (idx) => snap2(endX - ((last - idx) * endX) / (slots - 1));
      const yAt = (val) => snap2(top + (H - top - 3) * (1 - (val - minV) / (maxV - minV || 1)));
      const startX = Math.max(0, snap2(xAt(0) - endX / (slots - 1)));
      lineD = 'M' + startX + ' ' + yAt(list[0]);
      for (let i = 1; i < list.length; i++) {
        lineD += 'H' + xAt(i) + 'V' + yAt(list[i]);
      }
      endY = yAt(list[last]);
      lineD += 'H' + (W - 4);
      areaD = lineD + 'V' + H + 'H' + startX + 'Z';
      if (list.length > 1) peakY = yAt(Math.max.apply(null, list));
    }

    const cx = endX - 6;
    const cy = Math.max(16, endY - 1);
    const strideStyle = '--ag-cat-stride:' + Number(strideSec || 0.34).toFixed(2) + 's';

    // Crisp multi-frame pixel cat sprites anchored at (cx, cy)
    let spriteHtml = '';
    if (mood === 'dash') {
      spriteHtml +=
        '<g class="ag-cat-streaks">' +
        '<line x1="' + (cx - 12) + '" y1="' + (cy - 11) + '" x2="' + (cx - 22) + '" y2="' + (cy - 11) + '"/>' +
        '<line x1="' + (cx - 10) + '" y1="' + (cy - 7) + '" x2="' + (cx - 24) + '" y2="' + (cy - 7) + '"/>' +
        '<line x1="' + (cx - 12) + '" y1="' + (cy - 3) + '" x2="' + (cx - 20) + '" y2="' + (cy - 3) + '"/>' +
        '</g>';
    }
    if (mood === 'sleep') {
      spriteHtml +=
        '<g class="ag-cat-zzz">' +
        '<rect x="' + (cx + 12) + '" y="' + (cy - 14) + '" width="3" height="1"/><rect x="' + (cx + 13) + '" y="' + (cy - 13) + '" width="1" height="1"/><rect x="' + (cx + 12) + '" y="' + (cy - 12) + '" width="3" height="1"/>' +
        '</g>' +
        '<g class="ag-cat-frame is-frame-0">' +
        '<rect class="ag-cat-outline" x="' + (cx - 8) + '" y="' + (cy - 7) + '" width="18" height="7"/>' +
        '<rect class="ag-cat-body" x="' + (cx - 7) + '" y="' + (cy - 6) + '" width="16" height="5"/>' +
        '<rect class="ag-cat-body" x="' + (cx + 2) + '" y="' + (cy - 9) + '" width="6" height="4"/>' +
        '<rect class="ag-cat-pink" x="' + (cx + 3) + '" y="' + (cy - 9) + '" width="1" height="1"/><rect class="ag-cat-pink" x="' + (cx + 6) + '" y="' + (cy - 9) + '" width="1" height="1"/>' +
        '<rect class="ag-cat-eye" x="' + (cx + 4) + '" y="' + (cy - 6) + '" width="3" height="1"/>' +
        '<rect class="ag-cat-shade" x="' + (cx - 7) + '" y="' + (cy - 3) + '" width="10" height="2"/>' +
        '</g>';
    } else if (mood === 'run' || mood === 'dash') {
      // 2-frame gallop/run cycle
      const f0 =
        '<g class="ag-cat-frame is-frame-a">' +
        '<rect class="ag-cat-tail" x="' + (cx - 10) + '" y="' + (cy - 10) + '" width="4" height="2"/>' +
        '<rect class="ag-cat-outline" x="' + (cx - 7) + '" y="' + (cy - 10) + '" width="16" height="7"/>' +
        '<rect class="ag-cat-body" x="' + (cx - 6) + '" y="' + (cy - 9) + '" width="14" height="5"/>' +
        '<rect class="ag-cat-body" x="' + (cx + 4) + '" y="' + (cy - 14) + '" width="7" height="6"/>' +
        '<rect class="ag-cat-pink" x="' + (cx + 5) + '" y="' + (cy - 14) + '" width="1" height="1"/><rect class="ag-cat-pink" x="' + (cx + 9) + '" y="' + (cy - 14) + '" width="1" height="1"/>' +
        '<rect class="ag-cat-eye" x="' + (cx + 7) + '" y="' + (cy - 12) + '" width="1" height="2"/><rect class="ag-cat-eye" x="' + (cx + 9) + '" y="' + (cy - 12) + '" width="1" height="2"/>' +
        '<rect class="ag-cat-light" x="' + (cx - 3) + '" y="' + (cy - 5) + '" width="8" height="1"/>' +
        '<rect class="ag-cat-body" x="' + (cx - 6) + '" y="' + (cy - 3) + '" width="2" height="3"/><rect class="ag-cat-body" x="' + (cx + 6) + '" y="' + (cy - 3) + '" width="2" height="3"/>' +
        '</g>';
      const f1 =
        '<g class="ag-cat-frame is-frame-b">' +
        '<rect class="ag-cat-tail" x="' + (cx - 11) + '" y="' + (cy - 8) + '" width="5" height="2"/>' +
        '<rect class="ag-cat-outline" x="' + (cx - 7) + '" y="' + (cy - 11) + '" width="16" height="7"/>' +
        '<rect class="ag-cat-body" x="' + (cx - 6) + '" y="' + (cy - 10) + '" width="14" height="5"/>' +
        '<rect class="ag-cat-body" x="' + (cx + 4) + '" y="' + (cy - 15) + '" width="7" height="6"/>' +
        '<rect class="ag-cat-pink" x="' + (cx + 5) + '" y="' + (cy - 15) + '" width="1" height="1"/><rect class="ag-cat-pink" x="' + (cx + 9) + '" y="' + (cy - 15) + '" width="1" height="1"/>' +
        '<rect class="ag-cat-eye" x="' + (cx + 7) + '" y="' + (cy - 13) + '" width="1" height="2"/><rect class="ag-cat-eye" x="' + (cx + 9) + '" y="' + (cy - 13) + '" width="1" height="2"/>' +
        '<rect class="ag-cat-light" x="' + (cx - 3) + '" y="' + (cy - 6) + '" width="8" height="1"/>' +
        '<rect class="ag-cat-body" x="' + (cx - 3) + '" y="' + (cy - 4) + '" width="2" height="3"/><rect class="ag-cat-body" x="' + (cx + 3) + '" y="' + (cy - 4) + '" width="2" height="3"/>' +
        '</g>';
      spriteHtml += f0 + f1;
    } else {
      // Cute sitting idle cat
      spriteHtml +=
        '<g class="ag-cat-frame is-frame-0">' +
        '<rect class="ag-cat-tail" x="' + (cx + 6) + '" y="' + (cy - 5) + '" width="4" height="2"/><rect class="ag-cat-tail" x="' + (cx + 9) + '" y="' + (cy - 9) + '" width="2" height="4"/>' +
        '<rect class="ag-cat-outline" x="' + (cx - 5) + '" y="' + (cy - 8) + '" width="11" height="8"/>' +
        '<rect class="ag-cat-body" x="' + (cx - 4) + '" y="' + (cy - 7) + '" width="9" height="6"/>' +
        '<rect class="ag-cat-light" x="' + (cx - 2) + '" y="' + (cy - 6) + '" width="5" height="5"/>' +
        '<rect class="ag-cat-outline" x="' + (cx - 6) + '" y="' + (cy - 16) + '" width="13" height="9"/>' +
        '<rect class="ag-cat-body" x="' + (cx - 5) + '" y="' + (cy - 15) + '" width="11" height="7"/>' +
        '<rect class="ag-cat-body" x="' + (cx - 5) + '" y="' + (cy - 17) + '" width="3" height="2"/><rect class="ag-cat-body" x="' + (cx + 3) + '" y="' + (cy - 17) + '" width="3" height="2"/>' +
        '<rect class="ag-cat-pink" x="' + (cx - 4) + '" y="' + (cy - 16) + '" width="1" height="1"/><rect class="ag-cat-pink" x="' + (cx + 4) + '" y="' + (cy - 16) + '" width="1" height="1"/>' +
        '<g class="ag-cat-eyes"><rect class="ag-cat-eye" x="' + (cx - 3) + '" y="' + (cy - 13) + '" width="2" height="2"/><rect class="ag-cat-eye" x="' + (cx + 2) + '" y="' + (cy - 13) + '" width="2" height="2"/></g>' +
        '<rect class="ag-cat-pink" x="' + cx + '" y="' + (cy - 11) + '" width="1" height="1"/>' +
        '</g>';
    }

    return (
      '<svg class="ag-speed-trail ag-speed-trail-cat ag-cat-mood-' +
      escapeStatusHtml(mood) +
      '" style="' +
      strideStyle +
      '" viewBox="0 0 ' +
      W +
      ' ' +
      H +
      '" aria-hidden="true">' +
      '<line class="ag-trail-base" x1="0" y1="' +
      (H - 0.5) +
      '" x2="' +
      W +
      '" y2="' +
      (H - 0.5) +
      '"/>' +
      (peakY !== null ? '<line class="ag-trail-peak" x1="0" y1="' + peakY + '" x2="' + W + '" y2="' + peakY + '"/>' : '') +
      (areaD ? '<path class="ag-trail-area ag-trail-area-cat" d="' + areaD + '"/>' : '') +
      (lineD ? '<path class="ag-trail-line ag-trail-line-cat" d="' + lineD + '"/>' : '') +
      '<g class="ag-cat-sprite">' +
      spriteHtml +
      '</g>' +
      '</svg>'
    );
  }

  function telComputeCatMoodAndStride(snapshot, isRunning) {
    const sp = snapshot && snapshot.speed ? snapshot.speed : null;
    const samples = sp && Array.isArray(sp.samples) ? sp.samples.filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0) : [];
    let relSpeed = 1;
    if (samples.length >= 2) {
      const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
      if (mean > 0) relSpeed = samples[samples.length - 1] / mean;
    }
    const stride = Number.isFinite(relSpeed) && relSpeed > 0 ? Math.min(0.68, Math.max(0.16, 0.36 / (relSpeed * relSpeed))) : 0.36;
    const updatedAt = snapshot && typeof snapshot.updatedAtMs === 'number' ? snapshot.updatedAtMs : 0;
    const staleIdle = updatedAt > 0 && Date.now() - updatedAt > 1800000;
    const mood = isRunning ? (relSpeed >= 1.1 ? 'dash' : 'run') : staleIdle || samples.length === 0 ? 'sleep' : 'idle';
    return { mood, stride, samples };
  }

  // ============================================================================
  // Shared Detail Card Renderers (Used by BOTH Topbar 3 Capsules & Bottom 4 Segments)
  // ============================================================================
  function telRenderAlertNote(snap) {
    if (!snap) return '';
    if ((snap.visualState === 'slow' || snap.visualState === 'error') && snap.noteHtml) {
      const cls = snap.visualState === 'error' ? ' is-error' : ' is-slow';
      return '<div class="ag-card-alert' + cls + '">' + snap.noteHtml + '</div>';
    }
    return '';
  }

  function telResolvePrimarySpeedTps(sp) {
    if (!sp || typeof sp !== 'object') return null;
    if (telIsFiniteNonNeg(sp.e2eTps) && sp.e2eTps > 0) return sp.e2eTps;
    if (telIsFiniteNonNeg(sp.latestE2eTps) && sp.latestE2eTps > 0) return sp.latestE2eTps;
    if (telIsFiniteNonNeg(sp.sessionDecodeTps) && sp.sessionDecodeTps > 0) return sp.sessionDecodeTps;
    return null;
  }

  function telRenderSpeedCardHtml(snapshot, snap, pinned) {
    const sp = snapshot && snapshot.speed ? snapshot.speed : null;
    const isRunning = Boolean(
      (snap && snap.isExecuting) || (snapshot && snapshot.session && snapshot.session.status === 'running')
    );
    const { mood, stride, samples } = telComputeCatMoodAndStride(snapshot, isRunning);
    const view = telUiState.speedView;
    const heroTps = telResolvePrimarySpeedTps(sp);

    const trailSvg =
      view === 'cat' ? telBuildPixelCatTrailSvg(samples, mood, stride) : telBuildWaveformTrailSvg(samples, isRunning);
    const chipHtml =
      snap && snap.chipText
        ? '<span class="ag-card-live-chip' + (snap.chipClass ? ' ' + snap.chipClass : '') + '">' + escapeStatusHtml(snap.chipText) + '</span>'
        : '';

    const ttftP50Str = sp && telIsFiniteNonNeg(sp.ttftP50Ms) ? telFmtMs(sp.ttftP50Ms) : '—';
    const ttftLastStr = sp && telIsFiniteNonNeg(sp.ttftLatestMs) ? telFmtMs(sp.ttftLatestMs) : '';
    const ttftDisplay = ttftLastStr && ttftLastStr !== ttftP50Str ? ttftP50Str + ' / ' + ttftLastStr : ttftP50Str;

    const modelTime = sp && telIsFiniteNonNeg(sp.modelDurationMs) && sp.modelDurationMs > 0 ? telFmtMs(sp.modelDurationMs) : '—';
    const toolTime = sp && telIsFiniteNonNeg(sp.toolDurationMs) && sp.toolDurationMs > 0 ? telFmtMs(sp.toolDurationMs) : '—';
    const hasSpeedOutBreakdown = Boolean(
      sp &&
        ((telIsFiniteNonNeg(sp.responseTokens) && sp.responseTokens > 0) ||
          (telIsFiniteNonNeg(sp.thinkingTokens) && sp.thinkingTokens > 0))
    );
    const outInfo = hasSpeedOutBreakdown
      ? '正文 ' + telFmtCompactTok(sp.responseTokens || 0) + ' / 思考 ' + telFmtCompactTok(sp.thinkingTokens || 0)
      : '—';

    return (
      '<div class="ag-card-body ag-card-speed" data-speed-view="' +
      escapeStatusHtml(view) +
      '">' +
      '<div class="ag-card-hdr ag-speed-hero">' +
      '<div class="ag-speed-hero-left">' +
      '<div class="ag-card-title-row">' +
      telSpeedIconSvgHtml(view, mood) +
      '<span class="ag-card-title">端到端速度</span>' +
      chipHtml +
      '</div>' +
      '<div class="ag-hero-num-row">' +
      '<strong class="ag-hero-num">' +
      escapeStatusHtml(telFmtRate(heroTps)) +
      '</strong>' +
      '<span class="ag-hero-unit">tok/s</span>' +
      '</div>' +
      '</div>' +
      '<div class="ag-speed-hero-right">' +
      '<div class="ag-seg-toggle ag-speed-view-toggle" role="group" aria-label="速度视图模式">' +
      '<button type="button" class="ag-seg-btn" data-ag-speed-view="waveform" aria-pressed="' +
      (view === 'waveform' ? 'true' : 'false') +
      '" title="波形视图">' +
      '<svg viewBox="0 0 16 10" aria-hidden="true"><path d="M1 5h3l2-4 3 8 2-4h4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
      '</button>' +
      '<button type="button" class="ag-seg-btn" data-ag-speed-view="cat" aria-pressed="' +
      (view === 'cat' ? 'true' : 'false') +
      '" title="像素猫视图">' +
      telSpeedIconSvgHtml('cat', 'idle') +
      '</button>' +
      '</div>' +
      trailSvg +
      '</div>' +
      '</div>' +
      telRenderAlertNote(snap) +
      '<dl class="ag-stats-grid ag-stats-2">' +
      '<div><dt>纯吐字均速</dt><dd><strong>' +
      escapeStatusHtml(telFmtRate(sp && sp.sessionDecodeTps)) +
      '</strong><span> tok/s</span></dd></div>' +
      '<div><dt>纯吐字峰值</dt><dd><strong>' +
      escapeStatusHtml(telFmtRate(sp && sp.peakDecodeTps)) +
      '</strong><span> tok/s</span></dd></div>' +
      '<div><dt>首字延迟 P50 / 最新</dt><dd><strong>' +
      escapeStatusHtml(ttftDisplay) +
      '</strong></dd></div>' +
      '<div><dt>最新单步体感</dt><dd><strong>' +
      escapeStatusHtml(telFmtRate(sp && sp.latestE2eTps)) +
      '</strong><span> tok/s</span></dd></div>' +
      '</dl>' +
      '<div class="ag-card-meta-row">' +
      '<span>模型 / 工具耗时：' +
      escapeStatusHtml(modelTime + ' / ' + toolTime) +
      '</span>' +
      '<span>' +
      escapeStatusHtml(outInfo) +
      '</span>' +
      '</div>' +
      '<div class="ag-card-foot">' +
      '<span>' +
      escapeStatusHtml(samples.length > 0 ? '采样 ' + samples.length + ' 次' : '等待输出采样') +
      '</span>' +
      '<span>' +
      escapeStatusHtml(pinned ? '已固定 · Esc 关闭' : '点击固定 · Esc 关闭') +
      '</span>' +
      '</div>' +
      '</div>'
    );
  }

  function telRenderTokensCardHtml(snapshot, pinned) {
    const tk = snapshot && snapshot.tokens ? snapshot.tokens : null;
    const hasTotal = Boolean(tk && telIsFiniteNonNeg(tk.totalTokens) && tk.totalTokens > 0);
    const totalStr = hasTotal ? (tk.totalTokens >= 1e9 ? telFmtCompactTok1(tk.totalTokens) : telFmtExactNum(tk.totalTokens)) : '—';
    const hitRate = tk && typeof tk.cacheHitRate === 'number' && Number.isFinite(tk.cacheHitRate) ? tk.cacheHitRate : null;
    const latestHit = tk && typeof tk.latestCacheHitRate === 'number' && Number.isFinite(tk.latestCacheHitRate) ? tk.latestCacheHitRate : null;

    const cacheRead = tk && telIsFiniteNonNeg(tk.cacheRead) ? tk.cacheRead : 0;
    const uncached = tk && telIsFiniteNonNeg(tk.uncachedInput) ? tk.uncachedInput : 0;
    const output = tk && telIsFiniteNonNeg(tk.output) ? tk.output : 0;
    const meterSum = cacheRead + uncached + output;
    const pRead = meterSum > 0 ? ((cacheRead / meterSum) * 100).toFixed(1) : '0';
    const pMiss = meterSum > 0 ? ((uncached / meterSum) * 100).toFixed(1) : '0';
    const pOut = meterSum > 0 ? ((output / meterSum) * 100).toFixed(1) : '0';

    const extraRows = [];
    if (tk && telIsFiniteNonNeg(tk.cacheWrite) && tk.cacheWrite > 0) {
      extraRows.push(
        '<div class="ag-kv-row"><span>缓存写入</span><strong>' + escapeStatusHtml(telFmtExactNum(tk.cacheWrite)) + ' tok</strong></div>'
      );
    }
    if (latestHit !== null) {
      extraRows.push(
        '<div class="ag-kv-row"><span>最新一步缓存命中</span><strong>' + escapeStatusHtml(telFmtPct(latestHit, 1)) + '</strong></div>'
      );
    }
    if (tk && telIsFiniteNonNeg(tk.todayTotal)) {
      extraRows.push(
        '<div class="ag-kv-row"><span>今日累计</span><strong>' + escapeStatusHtml(telFmtCompactTok1(tk.todayTotal)) + ' tok</strong></div>'
      );
    }
    if (tk && telIsFiniteNonNeg(tk.monthTotal)) {
      extraRows.push(
        '<div class="ag-kv-row"><span>本月累计</span><strong>' + escapeStatusHtml(telFmtCompactTok1(tk.monthTotal)) + ' tok</strong></div>'
      );
    }

    return (
      '<div class="ag-card-body ag-card-tokens">' +
      '<div class="ag-card-hdr">' +
      '<span class="ag-card-title-row">' +
      '<svg class="ag-card-ico" viewBox="0 0 16 16" aria-hidden="true"><ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v8c0 2 10 2 10 0V4M3 8c0 2 10 2 10 0"/></svg>' +
      '<span class="ag-card-title">Token 与缓存</span>' +
      '</span>' +
      '<span class="ag-cache-rate-pill' +
      (hitRate !== null && hitRate >= 60 ? ' is-good' : '') +
      '">缓存命中 ' +
      escapeStatusHtml(hitRate !== null ? telFmtPct(hitRate, 1) : '—') +
      '</span>' +
      '</div>' +
      '<div class="ag-hero-num-row ag-tokens-hero">' +
      '<strong class="ag-hero-num">' +
      escapeStatusHtml(totalStr) +
      '</strong>' +
      '<span class="ag-hero-unit">tok</span>' +
      '</div>' +
      '<div class="ag-stacked-bar ag-cache-meter" aria-hidden="true">' +
      '<i class="ag-seg-cache-read" style="width:' + pRead + '%"></i>' +
      '<i class="ag-seg-cache-miss" style="width:' + pMiss + '%"></i>' +
      '<i class="ag-seg-cache-out" style="width:' + pOut + '%"></i>' +
      '</div>' +
      '<dl class="ag-stats-grid ag-stats-3">' +
      '<div><dt><i class="ag-dot-swatch ag-seg-cache-read"></i>缓存读取</dt><dd><strong>' +
      escapeStatusHtml(tk && telIsFiniteNonNeg(tk.cacheRead) ? telFmtCompactTok1(tk.cacheRead) : '—') +
      '</strong></dd></div>' +
      '<div><dt><i class="ag-dot-swatch ag-seg-cache-miss"></i>新增输入</dt><dd><strong>' +
      escapeStatusHtml(tk && telIsFiniteNonNeg(tk.uncachedInput) ? telFmtCompactTok1(tk.uncachedInput) : '—') +
      '</strong></dd></div>' +
      '<div><dt><i class="ag-dot-swatch ag-seg-cache-out"></i>累计输出</dt><dd><strong>' +
      escapeStatusHtml(tk && telIsFiniteNonNeg(tk.output) ? telFmtCompactTok1(tk.output) : '—') +
      '</strong></dd></div>' +
      '</dl>' +
      (extraRows.length > 0 ? '<div class="ag-kv-list">' + extraRows.join('') + '</div>' : '') +
      '<div class="ag-card-foot">' +
      '<span>' +
      escapeStatusHtml(
        tk &&
          ((telIsFiniteNonNeg(tk.thinking) && tk.thinking > 0) ||
            (telIsFiniteNonNeg(tk.response) && tk.response > 0))
          ? '思考 ' + telFmtCompactTok(tk.thinking || 0) + ' · 正文 ' + telFmtCompactTok(tk.response || 0)
          : '本会话实测 Token 累计'
      ) +
      '</span>' +
      '<span>' +
      escapeStatusHtml(pinned ? '已固定' : '点击固定') +
      '</span>' +
      '</div>' +
      '</div>'
    );
  }

  function telFormatPaceLabel(pace) {
    if (!pace || !pace.outlook) return '';
    if (pace.outlook === 'exhaust') return '预计耗尽';
    if (pace.outlook === 'tight') return '消耗偏快';
    if (pace.outlook === 'ok') return '余量充裕';
    if (pace.outlook === 'idle') return '空闲';
    return '';
  }

  function telFormatBurnForecast(win) {
    const bp = win && win.burnPrediction ? win.burnPrediction : null;
    if (!bp) return '';
    if (bp.willExhaust) {
      const bareEta =
        typeof bp.etaText === 'string' && bp.etaText.trim() && bp.etaText.trim() !== '—'
          ? bp.etaText.trim()
          : telFmtCountdownMs(bp.exhaustInMs);
      const early =
        telIsFiniteNonNeg(bp.earlyByMs) && bp.earlyByMs > 0
          ? '（提前 ' + telFmtCountdownMs(bp.earlyByMs) + '）'
          : '';
      return '预计 ' + bareEta + ' 后耗尽' + early;
    }
    if (bp.warmingUp) {
      return '预热采样中';
    }
    if (bp.outlook === 'idle') {
      return '本周期暂无消耗';
    }
    if (typeof bp.projectedRemainingPct === 'number' && Number.isFinite(bp.projectedRemainingPct)) {
      return '重置前预计余 ' + telFmtPct(bp.projectedRemainingPct, 1);
    }
    return '';
  }

  function telRenderQuotaCardHtml(quota, activePoolKeyOverride, modelLabel, pinned, showModeSwitcher) {
    const nowMs = Date.now();
    const pool = telResolveActivePool(quota, modelLabel, activePoolKeyOverride || telUiState.chosenQuotaPool);
    const allPools = telListAvailablePools(quota);
    const isBusy = nowMs < telUiState.quotaRefreshingUntil;
    const pace = pool && pool.pace ? pool.pace : null;
    const paceLabel = telFormatPaceLabel(pace);

    const renderWinBlock = (winKey, title) => {
      const win = pool && pool[winKey] ? pool[winKey] : null;
      if (!win) return '';
      const remPct = telQuotaRemainingPct(win);
      const lvl = telQuotaLevel(remPct, win.level);
      const fillWidth = remPct !== null ? remPct.toFixed(1) + '%' : '0%';
      const valText = win.disabled ? '不可用' : remPct !== null ? telFmtPct(remPct, 1) : '—';
      const cdText = telWindowCountdownText(win, nowMs);
      const forecastText = telFormatBurnForecast(win);
      const isAlert = Boolean(win.burnPrediction && (win.burnPrediction.willExhaust || win.burnPrediction.critical));
      const cycleText =
        typeof win.cycleTokens === 'number' && Number.isFinite(win.cycleTokens) && win.cycleTokens > 0
          ? '本周期 ' + telFmtCompactTok1(win.cycleTokens) + ' tok'
          : '';
      return (
        '<div class="ag-quota-win" data-quota-level="' +
        escapeStatusHtml(lvl) +
        '">' +
        '<div class="ag-quota-win-top">' +
        '<span class="ag-quota-win-name">' +
        escapeStatusHtml(title) +
        '</span>' +
        '<span class="ag-quota-win-cd" data-ag-reset-at="' +
        (typeof win.resetAtMs === 'number' && Number.isFinite(win.resetAtMs) ? String(win.resetAtMs) : '') +
        '">' +
        escapeStatusHtml(cdText) +
        '</span>' +
        '<strong class="ag-quota-win-pct">' +
        escapeStatusHtml(valText) +
        '</strong>' +
        '</div>' +
        '<div class="ag-progress-track"><i class="ag-progress-fill" style="width:' +
        fillWidth +
        '"></i></div>' +
        (forecastText || cycleText
          ? '<div class="ag-quota-forecast">' +
            '<span class="ag-quota-forecast-main' +
            (isAlert ? ' is-alert' : '') +
            '">' +
            escapeStatusHtml(forecastText) +
            '</span>' +
            (cycleText ? '<span class="ag-quota-cycle">' + escapeStatusHtml(cycleText) + '</span>' : '') +
            '</div>'
          : '') +
        '</div>'
      );
    };

    const windowsHtml = pool
      ? renderWinBlock('5h', '5 小时额度') + renderWinBlock('weekly', pool.key === 'argon' ? 'Argon 每周额度' : '每周额度')
      : '';

    // Sibling pools — Argon ONLY rendered if quota.pools.argon !== null (excluded automatically by telListAvailablePools!)
    const siblings = pool ? allPools.filter((p) => p.key !== pool.key) : allPools;
    const siblingsHtml =
      siblings.length > 0
        ? '<div class="ag-quota-siblings">' +
          siblings
            .map((sp) => {
              const r5 = telQuotaRemainingPct(sp['5h']);
              const rw = telQuotaRemainingPct(sp.weekly);
              const l5 = telQuotaLevel(r5, sp['5h'] && sp['5h'].level);
              const lw = telQuotaLevel(rw, sp.weekly && sp.weekly.level);
              const metrics = [];
              if (sp['5h']) {
                metrics.push(
                  '<span class="ag-sib-win" data-quota-level="' +
                    l5 +
                    '"><span class="ag-sib-tag">5h</span><strong>' +
                    escapeStatusHtml(r5 !== null ? Math.round(r5) + '%' : '—') +
                    '</strong></span>'
                );
              }
              if (sp.weekly) {
                metrics.push(
                  '<span class="ag-sib-win" data-quota-level="' +
                    lw +
                    '"><span class="ag-sib-tag">周</span><strong>' +
                    escapeStatusHtml(rw !== null ? Math.round(rw) + '%' : '—') +
                    '</strong></span>'
                );
              }
              return (
                '<button type="button" class="ag-quota-sibling" data-ag-quota-pool="' +
                escapeStatusHtml(sp.key) +
                '">' +
                '<span class="ag-sib-name">' +
                escapeStatusHtml(sp.displayName || sp.label || sp.key) +
                '</span>' +
                '<span class="ag-sib-metrics">' +
                metrics.join('') +
                '</span>' +
                '</button>'
              );
            })
            .join('') +
          '</div>'
        : '';

    const modeRowHtml = showModeSwitcher
      ? '<div class="ag-quota-mode-row">' +
        '<span>底栏额度显示</span>' +
        '<div class="ag-seg-toggle" role="group" aria-label="底栏额度显示模式">' +
        [
          ['both', '双数字'],
          ['auto', '自动'],
          ['compact', '角标']
        ]
          .map(
            ([val, lbl]) =>
              '<button type="button" class="ag-seg-btn" data-ag-quota-display="' +
              val +
              '" aria-pressed="' +
              (telUiState.quotaDisplay === val ? 'true' : 'false') +
              '">' +
              lbl +
              '</button>'
          )
          .join('') +
        '</div>' +
        '</div>'
      : '';

    const unavailableHtml =
      !pool || (quota && quota.source === 'unavailable')
        ? '<div class="ag-card-empty">' +
          escapeStatusHtml((quota && quota.error) || '本地语言服务未连接，暂无法读取实时配额') +
          '</div>'
        : '';

    const poolName = pool ? pool.displayName || pool.label || pool.key : '账号额度';
    const srcLabel =
      quota && quota.source === 'ls-daemon-json'
        ? '本地 LS 实时'
        : quota && quota.source === 'ls-legacy'
        ? '本地 LS 兼容'
        : '配额未连接';

    return (
      '<div class="ag-card-body ag-card-quota">' +
      '<div class="ag-card-hdr">' +
      '<span class="ag-card-title-row">' +
      '<span class="ag-pool-dot" data-pool="' +
      escapeStatusHtml(pool ? pool.key : 'none') +
      '"></span>' +
      '<span class="ag-card-title">' +
      escapeStatusHtml(poolName) +
      '</span>' +
      '</span>' +
      '<span class="ag-card-hdr-actions">' +
      (paceLabel
        ? '<span class="ag-pace-badge" data-pace="' +
          escapeStatusHtml(pace.outlook) +
          '"' +
          (pace.critical ? ' data-critical="true"' : '') +
          '>' +
          escapeStatusHtml(paceLabel) +
          '</span>'
        : '') +
      '<button type="button" class="ag-icon-btn' +
      (isBusy ? ' is-busy' : '') +
      '" data-ag-quota-refresh="1" aria-label="刷新额度" title="刷新额度">' +
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.3-3.4M13 2.5v2.8h-2.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
      '</button>' +
      '</span>' +
      '</div>' +
      windowsHtml +
      unavailableHtml +
      siblingsHtml +
      modeRowHtml +
      '<div class="ag-card-foot">' +
      '<span>' +
      escapeStatusHtml(srcLabel + (quota && quota.lsVersion ? ' · ' + quota.lsVersion : '')) +
      '</span>' +
      '<span>' +
      escapeStatusHtml(pinned ? '已固定 · Esc 关闭' : '点击固定') +
      '</span>' +
      '</div>' +
      '</div>'
    );
  }

  function telBuildContextTrendSvg(points) {
    const list = (Array.isArray(points) ? points : []).filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
    if (list.length < 2) return '';
    const W = 280;
    const H = 34;
    const P = 3;
    const maxV = Math.max(1, Math.max.apply(null, list));
    const xAt = (i) => (P + ((W - 2 * P) * i) / (list.length - 1)).toFixed(1);
    const yAt = (v) => (H - P - ((H - 2 * P) * v) / maxV).toFixed(1);
    const d = 'M' + list.map((v, i) => xAt(i) + ' ' + yAt(v)).join('L');
    return (
      '<div class="ag-ctx-trend">' +
      '<div class="ag-sub-hdr"><span>上下文增长趋势</span><span class="ag-sub-tag">' +
      list.length +
      ' 次采样</span></div>' +
      '<svg class="ag-trend-svg" viewBox="0 0 ' +
      W +
      ' ' +
      H +
      '" preserveAspectRatio="none" aria-hidden="true">' +
      '<path class="ag-trend-line" d="' +
      d +
      '"/>' +
      '</svg>' +
      '</div>'
    );
  }

  function telRenderContextCardHtml(snapshot, snap, pinned) {
    const sess = snapshot && snapshot.session ? snapshot.session : null;
    const hasCtx = Boolean(sess && typeof sess.contextPct === 'number' && Number.isFinite(sess.contextPct) && sess.contextLimit > 0);
    const pct = hasCtx ? Math.max(0, Math.min(100, sess.contextPct)) : null;
    const lvl = telContextLevel(pct, sess && sess.contextLevel);
    const modelName = (sess && sess.model) || '—';

    const rounds = sess && telIsFiniteNonNeg(sess.rounds) ? sess.rounds : 0;
    const steps = sess && telIsFiniteNonNeg(sess.steps) ? sess.steps : 0;
    const rawBuckets = sess && Array.isArray(sess.stepBuckets) ? sess.stepBuckets.filter((b) => b && b.count > 0) : [];
    const bucketSum = rawBuckets.reduce((acc, b) => acc + b.count, 0);
    const canExpandSteps = bucketSum > 0;
    const drawerOpen = canExpandSteps && telUiState.stepsDrawerOpen;

    let stepsDrawerHtml = '';
    if (drawerOpen) {
      const segs = rawBuckets
        .map((b) => {
          const w = ((b.count / bucketSum) * 100).toFixed(1);
          return '<i class="ag-step-seg-' + escapeStatusHtml(b.key) + '" style="width:' + w + '%" title="' + escapeStatusHtml(b.label + ': ' + b.count) + '"></i>';
        })
        .join('');
      const chips = rawBuckets
        .map(
          (b) =>
            '<span class="ag-step-chip"><i class="ag-dot-swatch ag-step-seg-' +
            escapeStatusHtml(b.key) +
            '"></i><span>' +
            escapeStatusHtml(b.label) +
            '</span><strong>' +
            escapeStatusHtml(String(b.count)) +
            '</strong></span>'
        )
        .join('');
      stepsDrawerHtml =
        '<div class="ag-steps-drawer" data-ag-steps-drawer="1">' +
        '<div class="ag-steps-drawer-hdr"><span>步数 5 分类统计（共 ' +
        escapeStatusHtml(String(bucketSum)) +
        ' 步）</span><span>' +
        escapeStatusHtml(rounds + ' 轮') +
        '</span></div>' +
        '<div class="ag-stacked-bar ag-steps-bar">' +
        segs +
        '</div>' +
        '<div class="ag-steps-chips">' +
        chips +
        '</div>' +
        '</div>';
    }

    const subPills = [];
    if (rounds > 0 || steps > 0) {
      subPills.push(
        '<button type="button" class="ag-meta-pill ag-ctx-rounds-pill" data-ag-toggle-steps="1" aria-expanded="' +
          (drawerOpen ? 'true' : 'false') +
          '"' +
          (canExpandSteps ? '' : ' disabled') +
          '>' +
          '<span>' +
          escapeStatusHtml(rounds + ' 轮 · ' + steps + ' 步') +
          '</span>' +
          (canExpandSteps ? '<span class="ag-pill-caret">' + (drawerOpen ? '▴' : '▾') + '</span>' : '') +
          '</button>'
      );
    }
    if (sess && telIsFiniteNonNeg(sess.compactionCount) && sess.compactionCount > 0) {
      subPills.push('<span class="ag-meta-pill">已压缩 ' + escapeStatusHtml(String(sess.compactionCount)) + ' 次</span>');
    }
    if (sess && sess.compacting) {
      subPills.push('<span class="ag-meta-pill is-warn">正在 /compact 压缩…</span>');
    } else if (sess && sess.compactedPending) {
      subPills.push('<span class="ag-meta-pill is-ok">已完成 /compact</span>');
    } else if (pct !== null && pct >= 90) {
      subPills.push('<span class="ag-meta-pill is-crit">建议立即 /compact</span>');
    } else if (pct !== null && pct >= 75) {
      subPills.push('<span class="ag-meta-pill is-warn">建议执行 /compact</span>');
    }

    // Honest context composition section (host-8cat vs sqlite-fallback)
    let compHtml = '';
    const comp = sess && sess.composition && typeof sess.composition === 'object' ? sess.composition : null;
    const compItems = comp && Array.isArray(comp.items) ? comp.items.filter((it) => it && telIsFiniteNonNeg(it.tokens) && it.tokens > 0) : [];
    if (comp && compItems.length > 0) {
      const isFallback = comp.mode === 'sqlite-fallback';
      const sourceBadge = isFallback ? '本地实测构成（降级）' : '宿主 8 分类精确构成';
      const compView = telUiState.compositionView;
      const totalItemTok = compItems.reduce((acc, it) => acc + it.tokens, 0) || 1;
      const barSegs = compItems
        .map((it) => {
          const share = typeof it.limitPct === 'number' && Number.isFinite(it.limitPct) && it.limitPct > 0
            ? it.limitPct
            : typeof it.pct === 'number' && Number.isFinite(it.pct) && it.pct > 0
            ? (it.pct * (pct !== null ? pct : 100)) / 100
            : (it.tokens / totalItemTok) * 100;
          return (
            '<i class="ag-comp-seg-' +
            escapeStatusHtml(it.key) +
            '" style="width:' +
            Math.max(0.8, Math.min(100, share)).toFixed(1) +
            '%" title="' +
            escapeStatusHtml(it.label + ': ' + telFmtExactNum(it.tokens) + ' tok') +
            '"></i>'
          );
        })
        .join('');

      const listRows = compItems
        .slice()
        .sort((a, b) => b.tokens - a.tokens)
        .map((it) => {
          const pVal = typeof it.pct === 'number' && Number.isFinite(it.pct) ? it.pct : (it.tokens / totalItemTok) * 100;
          const pStr = pVal < 0.1 ? '<0.1%' : pVal.toFixed(1) + '%';
          return (
            '<div class="ag-comp-row">' +
            '<span class="ag-comp-lbl"><i class="ag-dot-swatch ag-comp-seg-' +
            escapeStatusHtml(it.key) +
            '"></i><span>' +
            escapeStatusHtml(it.label) +
            '</span></span>' +
            '<span class="ag-comp-val">' +
            escapeStatusHtml(telFmtCompactTok1(it.tokens) + ' · ' + pStr) +
            '</span>' +
            '</div>'
          );
        })
        .join('');

      const legendChips = compItems
        .map((it) => {
          const pVal = typeof it.pct === 'number' && Number.isFinite(it.pct) ? it.pct : (it.tokens / totalItemTok) * 100;
          return (
            '<span class="ag-comp-chip"><i class="ag-dot-swatch ag-comp-seg-' +
            escapeStatusHtml(it.key) +
            '"></i>' +
            escapeStatusHtml(it.label + ' ' + Math.round(pVal) + '%') +
            '</span>'
          );
        })
        .join('');

      compHtml =
        '<div class="ag-ctx-composition" data-comp-mode="' +
        escapeStatusHtml(comp.mode || 'sqlite-fallback') +
        '">' +
        '<div class="ag-sub-hdr">' +
        '<span class="ag-sub-title-wrap"><span>上下文构成</span><span class="ag-comp-mode-badge' +
        (isFallback ? ' is-fallback' : '') +
        '">' +
        escapeStatusHtml(sourceBadge) +
        '</span></span>' +
        '<div class="ag-seg-toggle ag-seg-mini" role="group" aria-label="构成视图">' +
        '<button type="button" class="ag-seg-btn" data-ag-comp-view="list" aria-pressed="' +
        (compView === 'list' ? 'true' : 'false') +
        '">列表</button>' +
        '<button type="button" class="ag-seg-btn" data-ag-comp-view="bar" aria-pressed="' +
        (compView === 'bar' ? 'true' : 'false') +
        '">图例</button>' +
        '</div>' +
        '</div>' +
        '<div class="ag-stacked-bar ag-comp-bar">' +
        barSegs +
        '</div>' +
        (compView === 'list'
          ? '<div class="ag-comp-list">' + listRows + '</div>'
          : '<div class="ag-comp-legend">' + legendChips + '</div>') +
        (isFallback
          ? '<div class="ag-comp-fallback-note">当前会话未返回宿主 8 分类明细，已诚实降级展示本地 SQLite 实测构成。</div>'
          : '') +
        '</div>';
    }

    const trendHtml = sess && Array.isArray(sess.contextTrend) ? telBuildContextTrendSvg(sess.contextTrend) : '';

    return (
      '<div class="ag-card-body ag-card-context" data-level="' +
      escapeStatusHtml(lvl) +
      '">' +
      '<div class="ag-card-hdr">' +
      '<span class="ag-card-title-row">' +
      telRingSvgHtml(pct, 'ag-card-ring') +
      '<span class="ag-card-title">上下文窗口</span>' +
      '</span>' +
      '<span class="ag-card-model-tag">' +
      escapeStatusHtml(modelName) +
      '</span>' +
      '</div>' +
      telRenderAlertNote(snap) +
      '<div class="ag-ctx-hero">' +
      '<strong class="ag-hero-num ag-ctx-num">' +
      escapeStatusHtml(pct !== null ? telFmtPct(pct, 1) : '—') +
      '</strong>' +
      '<span class="ag-ctx-ratio">' +
      escapeStatusHtml(
        hasCtx ? telFmtCompactTok1(sess.contextUsed) + ' / ' + telFmtCompactTok1(sess.contextLimit) + ' tok' : '暂无会话上下文'
      ) +
      '</span>' +
      '</div>' +
      (subPills.length > 0 ? '<div class="ag-meta-pills">' + subPills.join('') + '</div>' : '') +
      stepsDrawerHtml +
      '<div class="ag-progress-track ag-ctx-track"><i class="ag-progress-fill" style="width:' +
      (pct !== null ? pct.toFixed(1) : '0') +
      '%"></i></div>' +
      compHtml +
      trendHtml +
      '<div class="ag-card-foot">' +
      '<span>预警阈值：≥75% 黄 · ≥90% 红</span>' +
      '<span>' +
      escapeStatusHtml(pinned ? '已固定 · Esc 关闭' : '点击固定') +
      '</span>' +
      '</div>' +
      '</div>'
    );
  }

  // ============================================================================
  // Topbar Three Capsules (Strictly 3: Gemini Quota, Claude Quota, Speed)
  // ============================================================================
  function telFindHostTitlebar() {
    try {
      const splitTopRight = document.querySelector(
        '[data-split-panes="true"] [data-tiling-pane="top"][data-edge-right] [class*="@container/titlebar"]'
      );
      if (splitTopRight) return splitTopRight;
      const all = document.querySelectorAll ? document.querySelectorAll('[class*="@container/titlebar"]') : null;
      if (all && all.length > 1) {
        let best = null;
        let bestScore = -Infinity;
        for (let i = 0; i < all.length; i++) {
          const el = all[i];
          const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          if (rect && rect.width === 0 && rect.height === 0) continue;
          const right = rect ? rect.right : i;
          const top = rect ? rect.top : 0;
          const score = right - top * 10;
          if (score > bestScore) {
            bestScore = score;
            best = el;
          }
        }
        if (best) return best;
      }
      return document.querySelector('[class*="@container/titlebar"]');
    } catch (e) {
      return null;
    }
  }

  function telComputeTopbarDensity(availWidth, prevDensity) {
    if (!Number.isFinite(availWidth) || availWidth <= 0) return 'wide';
    const cur = prevDensity || 'wide';
    if (cur === 'wide') {
      if (availWidth < 96) return 'hidden';
      if (availWidth < 165) return 'tight';
      if (availWidth < 260) return 'compact';
      return 'wide';
    }
    if (cur === 'compact') {
      if (availWidth >= 276) return 'wide';
      if (availWidth < 96) return 'hidden';
      if (availWidth < 165) return 'tight';
      return 'compact';
    }
    if (cur === 'tight') {
      if (availWidth >= 276) return 'wide';
      if (availWidth >= 181) return 'compact';
      if (availWidth < 96) return 'hidden';
      return 'tight';
    }
    // hidden
    if (availWidth >= 276) return 'wide';
    if (availWidth >= 181) return 'compact';
    if (availWidth >= 112) return 'tight';
    return 'hidden';
  }

  function telMeasureTopbarAvailableWidth(titlebar, host) {
    try {
      if (!titlebar || !titlebar.getBoundingClientRect) return 400;
      const tbRect = titlebar.getBoundingClientRect();
      if (!tbRect || tbRect.width <= 0) return 400;
      const kids = [];
      for (let i = 0; i < titlebar.children.length; i++) {
        if (titlebar.children[i] !== host) kids.push(titlebar.children[i]);
      }
      const titleEl = kids[0];
      const statusPill = titleEl && titleEl.querySelector ? titleEl.querySelector('.ag-main-header-status') : null;
      const statusPillW =
        statusPill && statusPill.getBoundingClientRect ? Math.ceil(statusPill.getBoundingClientRect().width || 0) : 0;
      const baseTitleReserve =
        titleEl && titleEl.getBoundingClientRect
          ? Math.min(200, Math.max(96, Math.round(titleEl.scrollWidth || titleEl.getBoundingClientRect().width || 120)))
          : 120;
      const titleReserve = baseTitleReserve + (statusPillW > 0 ? Math.min(120, statusPillW + 8) : 0);
      let nativeRightW = 0;
      const parent = host && host.parentElement;
      if (parent && parent !== titlebar && parent.children) {
        for (let i = 0; i < parent.children.length; i++) {
          const ch = parent.children[i];
          if (ch !== host && ch.getBoundingClientRect) {
            nativeRightW += Math.ceil(ch.getBoundingClientRect().width || 0);
          }
        }
        for (let i = 1; i < kids.length; i++) {
          const k = kids[i];
          if (k !== parent && (!k.contains || !k.contains(parent)) && k.getBoundingClientRect) {
            nativeRightW += Math.ceil(k.getBoundingClientRect().width || 0);
          }
        }
      } else {
        for (let i = 1; i < kids.length; i++) {
          if (kids[i].getBoundingClientRect) {
            nativeRightW += Math.ceil(kids[i].getBoundingClientRect().width || 0);
          }
        }
      }
      return tbRect.width - titleReserve - nativeRightW - 24;
    } catch (e) {
      return 400;
    }
  }

  function telEnsureTopbarTooltipEl() {
    let tt = document.getElementById('ag-topbar-tooltip');
    if (!tt && document.body) {
      tt = document.createElement('div');
      tt.id = 'ag-topbar-tooltip';
      tt.className = 'ag-telemetry-card ag-topbar-tooltip notranslate';
      tt.setAttribute('role', 'dialog');
      tt.setAttribute('translate', 'no');
      tt.setAttribute('data-ag-i18n-ignore', '1');
      document.body.appendChild(tt);

      tt.addEventListener('mouseenter', () => {
        if (telUiState.topbarHideTimer) {
          clearTimeout(telUiState.topbarHideTimer);
          telUiState.topbarHideTimer = null;
        }
      });
      tt.addEventListener('mouseleave', () => {
        if (telUiState.topbarPinned) return;
        telScheduleHideTopbarTooltip();
      });
      tt.addEventListener('click', (e) => {
        e.stopPropagation();
        telHandleSharedCardClick(e, 'topbar');
      });
    }
    return tt;
  }

  function telPositionTopbarTooltip(capsuleBtn, tt) {
    if (!capsuleBtn || !tt) return;
    try {
      const rect = capsuleBtn.getBoundingClientRect();
      const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      const width = Math.min(328, vw - 24);
      tt.style.width = width + 'px';
      const height = tt.offsetHeight || tt.getBoundingClientRect().height || 220;
      let left = Math.round(rect.right - width);
      if (left < 12) left = Math.max(12, Math.round(rect.left));
      if (left + width > vw - 12) left = Math.max(12, vw - width - 12);
      const top = Math.max(8, Math.min(vh - height - 12, Math.round((rect.bottom || 36) + 8)));
      tt.style.top = top + 'px';
      tt.style.left = left + 'px';
      tt.style.bottom = 'auto';
      tt.style.maxHeight = Math.max(160, vh - top - 16) + 'px';
    } catch (e) {}
  }

  function telHideTopbarTooltip(keepWarm) {
    if (telUiState.topbarHoverTimer) {
      clearTimeout(telUiState.topbarHoverTimer);
      telUiState.topbarHoverTimer = null;
    }
    if (telUiState.topbarHideTimer) {
      clearTimeout(telUiState.topbarHideTimer);
      telUiState.topbarHideTimer = null;
    }
    if (!keepWarm) telUiState.topbarWarmUntil = 0;
    telUiState.topbarActiveCard = null;
    telUiState.topbarPinned = false;
    const tt = document.getElementById('ag-topbar-tooltip');
    if (tt) tt.removeAttribute('data-visible');
    const host = document.getElementById('ag-topbar-capsules');
    if (host) {
      host.querySelectorAll('.ag-top-capsule').forEach((btn) => btn.setAttribute('aria-expanded', 'false'));
    }
  }

  function telScheduleHideTopbarTooltip() {
    if (telUiState.topbarHoverTimer) {
      clearTimeout(telUiState.topbarHoverTimer);
      telUiState.topbarHoverTimer = null;
    }
    if (telUiState.topbarActiveCard) {
      telUiState.topbarWarmUntil = Date.now() + AG_CARD_WARM_WINDOW_MS;
    }
    if (telUiState.topbarHideTimer) clearTimeout(telUiState.topbarHideTimer);
    telUiState.topbarHideTimer = setTimeout(() => {
      telUiState.topbarHideTimer = null;
      if (!telUiState.topbarPinned) {
        telHideTopbarTooltip(true);
      }
    }, AG_CARD_LEAVE_GRACE_MS);
  }

  function telGetManualContextLimit() {
    const raw =
      boot.contextLimit !== undefined
        ? boot.contextLimit
        : telBootUserCfg && telBootUserCfg.contextLimit !== undefined
        ? telBootUserCfg.contextLimit
        : 'auto';
    if (raw === 'auto' || raw === '' || raw === null || raw === undefined) return 0;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  }

  function telBuildLiveComposition(liveCtx, effectiveLimit) {
    if (!liveCtx || !Array.isArray(liveCtx.groups) || liveCtx.groups.length === 0) return null;
    const used = Math.max(0, Number(liveCtx.usedTokens) || 0);
    const max = Math.max(0, Number(effectiveLimit) || Number(liveCtx.maxTokens) || 0);
    const items = [];
    let accounted = 0;
    for (let i = 0; i < liveCtx.groups.length; i++) {
      const grp = liveCtx.groups[i];
      const tokens = Math.max(0, Number(grp && grp.tokens) || 0);
      if (tokens <= 0) continue;
      accounted += tokens;
      items.push({
        key: String(grp.key || 'other'),
        label: String(grp.label || grp.key || '其他'),
        tokens,
        pct: used > 0 ? Math.round((tokens / used) * 1000) / 10 : 0,
        limitPct: max > 0 ? Math.round((tokens / max) * 1000) / 10 : 0
      });
    }
    if (items.length === 0) return null;
    if (used > accounted) {
      const otherTok = used - accounted;
      items.push({
        key: 'other',
        label: '其他上下文',
        tokens: otherTok,
        pct: used > 0 ? Math.round((otherTok / used) * 1000) / 10 : 0,
        limitPct: max > 0 ? Math.round((otherTok / max) * 1000) / 10 : 0
      });
    }
    return {
      mode: 'host-8cat',
      usedTokens: used,
      maxTokens: max,
      source: liveCtx.source || 'AgentStateProvider',
      items
    };
  }

  function telLiveContextSig(liveCtx) {
    if (!liveCtx || !(liveCtx.maxTokens > 0)) return '';
    const grpSig = Array.isArray(liveCtx.groups)
      ? liveCtx.groups.map((g) => g.key + '=' + g.tokens).join(',')
      : '';
    return (
      liveCtx.usedTokens +
      ':' +
      liveCtx.maxTokens +
      ':' +
      (liveCtx.compactedSinceLastCall ? 1 : 0) +
      ':' +
      grpSig
    );
  }

  function telOverlayLiveContext(baseSnapshot, cid, pane, liveCtxOverride) {
    const normCid = String(cid || '').trim();
    if (!normCid) return baseSnapshot;
    const liveCtx =
      liveCtxOverride !== undefined
        ? liveCtxOverride
        : typeof readLiveContextWindowUsage === 'function'
        ? readLiveContextWindowUsage(normCid, pane ? pane.inputBox : null, pane ? pane.container : null)
        : null;
    if (!liveCtx || !telIsFiniteNonNeg(liveCtx.usedTokens) || !(liveCtx.maxTokens > 0)) {
      return baseSnapshot;
    }

    const manualLim = telGetManualContextLimit();
    const contextLimit = manualLim > 0 ? manualLim : liveCtx.maxTokens;
    const contextUsed = liveCtx.usedTokens;
    const contextPct = contextLimit > 0 ? Math.round((contextUsed / contextLimit) * 1000) / 10 : 0;
    const contextLevel = telContextLevel(contextPct, null);
    const baseSess = baseSnapshot && baseSnapshot.session && typeof baseSnapshot.session === 'object' ? baseSnapshot.session : null;
    const liveComp = telBuildLiveComposition(liveCtx, contextLimit);
    const compactedPending = liveCtx.compactedSinceLastCall
      ? true
      : liveCtx.hasStepsSlice
      ? false
      : Boolean(baseSess && baseSess.compactedPending);

    const domBox = pane && pane.domSynced !== false ? pane.inputBox : null;
    const nextSess = Object.assign(
      {
        id: normCid,
        model: (typeof getSelectedModelLabel === 'function' ? getSelectedModelLabel(domBox) : '') || '',
        status: 'ready',
        compacting: false,
        compactedPending: false,
        compactSummaryKb: 0,
        compactionCount: 0,
        rounds: 0,
        steps: 0,
        stepBuckets: [],
        contextTrend: []
      },
      baseSess || {},
      {
        contextUsed,
        contextLimit,
        contextPct,
        contextLevel,
        compactedPending,
        composition:
          liveComp ||
          (baseSess && baseSess.composition) || {
            mode: 'sqlite-fallback',
            usedTokens: contextUsed,
            maxTokens: contextLimit,
            source: liveCtx.source || 'AgentStateProvider',
            items: []
          }
      }
    );
    if (!nextSess.model && domBox && typeof getSelectedModelLabel === 'function') {
      nextSess.model = getSelectedModelLabel(domBox) || '';
    }

    return Object.assign(
      {
        cid: normCid,
        cascadeId: normCid,
        hasData: true,
        updatedAtMs: Date.now(),
        quota: telUiState.latestQuota || null
      },
      baseSnapshot || {},
      {
        cid: normCid,
        cascadeId: normCid,
        hasData: true,
        session: nextSess
      }
    );
  }

  function telGetSnapshotForCid(cid, pane, liveCtxOverride) {
    const normCid = String(cid || '').trim();
    if (normCid) {
      const base = Object.prototype.hasOwnProperty.call(metricsByCid, normCid) ? metricsByCid[normCid] : null;
      return telOverlayLiveContext(base, normCid, pane || null, liveCtxOverride);
    }
    const latest = telUiState.latestSnapshot;
    if (latest && !String(latest.cid || latest.cascadeId || '').trim()) {
      return latest;
    }
    return null;
  }

  function telPickFreshestQuota(snapQuota) {
    const qA = snapQuota && typeof snapQuota === 'object' ? snapQuota : null;
    const qB = telUiState.latestQuota && typeof telUiState.latestQuota === 'object' ? telUiState.latestQuota : null;
    if (qA && !qB) return qA;
    if (!qA && qB) return qB;
    if (!qA && !qB) return null;
    const tA = typeof qA.fetchedAtMs === 'number' && Number.isFinite(qA.fetchedAtMs) ? qA.fetchedAtMs : -1;
    const tB = typeof qB.fetchedAtMs === 'number' && Number.isFinite(qB.fetchedAtMs) ? qB.fetchedAtMs : -1;
    if (tB > tA) return qB;
    if (tA > tB) return qA;
    if (qA.source === 'unavailable' && qB.source !== 'unavailable') return qB;
    return qA;
  }

  function telHydrateTopbarTooltip(cardKey, pinned) {
    const tt = telEnsureTopbarTooltipEl();
    if (!tt) return null;
    const mainCid = extractCascadeId();
    const snapObj = telGetSnapshotForCid(mainCid);
    const quota = telPickFreshestQuota(snapObj && snapObj.quota);
    const ps = paneStates.main;
    let html = '';
    if (cardKey === 'gemini') {
      html = telRenderQuotaCardHtml(quota, 'gemini', '', pinned, false);
    } else if (cardKey === 'claude') {
      html = telRenderQuotaCardHtml(quota, 'claude', '', pinned, false);
    } else {
      html = telRenderSpeedCardHtml(snapObj, ps ? ps.lastSnap : null, pinned);
    }
    tt.setAttribute('data-ag-card-type', cardKey);
    if (tt.getAttribute('data-ag-raw-html') !== html) {
      tt.setAttribute('data-ag-raw-html', html);
      tt.innerHTML = html;
    }
    return tt;
  }

  function telShowTopbarTooltip(cardKey, pinned) {
    const host = document.getElementById('ag-topbar-capsules');
    if (!host) return;
    const btn = host.querySelector('[data-ag-top-capsule="' + cardKey + '"]');
    if (!btn) return;
    if (telUiState.topbarHoverTimer) {
      clearTimeout(telUiState.topbarHoverTimer);
      telUiState.topbarHoverTimer = null;
    }
    if (telUiState.topbarHideTimer) {
      clearTimeout(telUiState.topbarHideTimer);
      telUiState.topbarHideTimer = null;
    }
    telHideBottomTooltip(false);
    telUiState.topbarActiveCard = cardKey;
    telUiState.topbarPinned = Boolean(pinned);
    telUiState.topbarWarmUntil = 0;
    host.querySelectorAll('.ag-top-capsule').forEach((b) => {
      b.setAttribute('aria-expanded', b.getAttribute('data-ag-top-capsule') === cardKey ? 'true' : 'false');
    });
    if (cardKey === 'gemini' || cardKey === 'claude') {
      telTriggerQuotaRefresh('hover');
    }
    const tt = telHydrateTopbarTooltip(cardKey, Boolean(pinned));
    if (tt) {
      tt.setAttribute('data-visible', '1');
      telPositionTopbarTooltip(btn, tt);
    }
  }

  function telRenderTopbarCapsulesContent(host) {
    if (!host) return;
    const mainCid = extractCascadeId();
    const snapObj = telGetSnapshotForCid(mainCid);
    const quota = telPickFreshestQuota(snapObj && snapObj.quota);
    const sp = snapObj && snapObj.speed ? snapObj.speed : null;
    const ps = paneStates.main;
    const isRunning = Boolean((ps && ps.lastSnap && ps.lastSnap.isExecuting) || (snapObj && snapObj.session && snapObj.session.status === 'running'));
    const { mood } = telComputeCatMoodAndStride(snapObj, isRunning);

    const gemPool = telGetPool(quota, 'gemini');
    const claPool = telGetPool(quota, 'claude');
    const gemView = telComputeQuotaRingView(gemPool, 'auto');
    const claView = telComputeQuotaRingView(claPool, 'auto');

    const updateQuotaCapsule = (key, shortLbl, fullLbl, view) => {
      const btn = host.querySelector('[data-ag-top-capsule="' + key + '"]');
      if (!btn) return;
      setAttrIfChanged(btn, 'data-quota-level', view.level);
      const pctText = view.arcPct !== null ? Math.round(view.arcPct) + '%' : '—';
      const winSuffix = view.show === 'weekly' && view.five ? (telIsZhUi() ? '周' : 'Wk') : '';
      const html =
        telRingSvgHtml(view.arcPct, 'ag-top-ring') +
        '<span class="ag-top-lbl-full">' +
        escapeStatusHtml(fullLbl) +
        '</span>' +
        '<span class="ag-top-lbl-short">' +
        escapeStatusHtml(shortLbl) +
        '</span>' +
        '<strong class="ag-top-val">' +
        escapeStatusHtml((winSuffix ? winSuffix + ' ' : '') + pctText) +
        '</strong>';
      if (btn.getAttribute('data-ag-raw-html') !== html) {
        btn.setAttribute('data-ag-raw-html', html);
        btn.innerHTML = html;
      }
      setAttrIfChanged(btn, 'aria-label', fullLbl + ' 池额度 ' + pctText);
    };

    updateQuotaCapsule('gemini', 'G', 'Gemini', gemView);
    updateQuotaCapsule('claude', 'C', 'Claude', claView);

    const speedBtn = host.querySelector('[data-ag-top-capsule="speed"]');
    if (speedBtn) {
      const tpsVal = telResolvePrimarySpeedTps(sp);
      const valStr = tpsVal !== null ? tpsVal.toFixed(1) : '—';
      const html =
        telSpeedIconSvgHtml(telUiState.speedView, mood) +
        '<strong class="ag-top-val">' +
        escapeStatusHtml(valStr) +
        '</strong>' +
        '<span class="ag-top-unit">tok/s</span>';
      if (speedBtn.getAttribute('data-ag-raw-html') !== html) {
        speedBtn.setAttribute('data-ag-raw-html', html);
        speedBtn.innerHTML = html;
      }
      setAttrIfChanged(speedBtn, 'data-running', isRunning ? 'true' : 'false');
      setAttrIfChanged(speedBtn, 'aria-label', '端到端速度 ' + valStr + ' tok/s');
    }

    if (telUiState.topbarActiveCard) {
      const tt = document.getElementById('ag-topbar-tooltip');
      if (tt && tt.getAttribute('data-visible') === '1') {
        telHydrateTopbarTooltip(telUiState.topbarActiveCard, telUiState.topbarPinned);
      }
    }
  }

  function telEnsureTopbarCapsules() {
    if (!telIsTopbarEnabled()) {
      const stale = document.getElementById('ag-topbar-capsules');
      if (stale) stale.remove();
      telHideTopbarTooltip(false);
      if (window.__ag_topbar_ro) {
        try { window.__ag_topbar_ro.disconnect(); } catch (e) {}
        window.__ag_topbar_ro = null;
      }
      telUiState.topbarObservedEl = null;
      return null;
    }

    const titlebar = telFindHostTitlebar();
    if (!titlebar) {
      // Non-conversation fullscreen subviews (e.g., Customizations) have no @container/titlebar;
      // do not slap a floating overlay that could occlude native back/search controls.
      const existing = document.getElementById('ag-topbar-capsules');
      if (existing) existing.remove();
      telHideTopbarTooltip(false);
      return null;
    }

    let host = document.getElementById('ag-topbar-capsules');
    if (!host) {
      host = document.createElement('div');
      host.id = 'ag-topbar-capsules';
      host.className = 'ag-topbar-capsules notranslate';
      host.setAttribute('role', 'group');
      setAttrIfChanged(host, 'aria-label', '额度与速度状态胶囊');
      host.setAttribute('translate', 'no');
      host.setAttribute('data-ag-i18n-ignore', '1');
      host.setAttribute('data-dock', 'flow');

      // Strictly 3 capsules: Gemini pool quota, Claude pool quota, Generation speed
      const specs = [
        ['gemini', 'Gemini 池额度'],
        ['claude', 'Claude 池额度'],
        ['speed', '生成速度']
      ];
      for (let i = 0; i < specs.length; i++) {
        const [capKey, ariaLbl] = specs[i];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ag-top-capsule';
        btn.setAttribute('data-ag-top-capsule', capKey);
        setAttrIfChanged(btn, 'aria-label', ariaLbl);
        btn.setAttribute('aria-expanded', 'false');

        btn.addEventListener('mouseenter', () => {
          if (telUiState.topbarHideTimer) {
            clearTimeout(telUiState.topbarHideTimer);
            telUiState.topbarHideTimer = null;
          }
          if (telUiState.topbarPinned && telUiState.topbarActiveCard !== capKey) return;
          const isWarm = Boolean(telUiState.topbarActiveCard || Date.now() < telUiState.topbarWarmUntil);
          if (isWarm) {
            telShowTopbarTooltip(capKey, telUiState.topbarPinned);
          } else {
            if (telUiState.topbarHoverTimer) clearTimeout(telUiState.topbarHoverTimer);
            telUiState.topbarHoverTimer = setTimeout(() => {
              telUiState.topbarHoverTimer = null;
              if (host.isConnected) telShowTopbarTooltip(capKey, false);
            }, AG_HOVER_DEBOUNCE_MS);
          }
        });

        btn.addEventListener('mouseleave', () => {
          if (telUiState.topbarHoverTimer) {
            clearTimeout(telUiState.topbarHoverTimer);
            telUiState.topbarHoverTimer = null;
          }
          if (!telUiState.topbarPinned) telScheduleHideTopbarTooltip();
        });

        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (telUiState.topbarPinned && telUiState.topbarActiveCard === capKey) {
            telHideTopbarTooltip(false);
          } else {
            telShowTopbarTooltip(capKey, true);
          }
        });

        host.appendChild(btn);
      }
    }

    // Mount into titlebar right-side native controls group BEFORE first native control
    const nonHostKids = [];
    for (let i = 0; i < titlebar.children.length; i++) {
      if (titlebar.children[i] !== host) nonHostKids.push(titlebar.children[i]);
    }
    let targetContainer = titlebar;
    let insertRef = null;
    if (nonHostKids.length >= 2) {
      let rightGroup = null;
      try {
        rightGroup = titlebar.querySelector(':scope > div.shrink-0');
      } catch (e) {}
      if (rightGroup && rightGroup === host) rightGroup = null;
      if (!rightGroup) {
        const last = nonHostKids[nonHostKids.length - 1];
        if (last && last !== nonHostKids[0] && last.tagName === 'DIV') {
          rightGroup = last;
        }
      }
      if (rightGroup && rightGroup !== nonHostKids[0]) {
        targetContainer = rightGroup;
        for (let i = 0; i < rightGroup.children.length; i++) {
          if (rightGroup.children[i] !== host) {
            insertRef = rightGroup.children[i];
            break;
          }
        }
      } else {
        targetContainer = titlebar;
        insertRef = nonHostKids[1];
      }
    }

    if (host.parentElement !== targetContainer || (insertRef && host.nextElementSibling !== insertRef)) {
      if (insertRef) {
        targetContainer.insertBefore(host, insertRef);
      } else {
        targetContainer.appendChild(host);
      }
    }

    const avail = telMeasureTopbarAvailableWidth(titlebar, host);
    const nextDensity = telComputeTopbarDensity(avail, telUiState.topbarDensity);
    telUiState.topbarDensity = nextDensity;
    setAttrIfChanged(host, 'data-top-density', nextDensity);

    if (telUiState.topbarObservedEl !== titlebar && typeof ResizeObserver !== 'undefined') {
      if (window.__ag_topbar_ro) {
        try { window.__ag_topbar_ro.disconnect(); } catch (e) {}
      }
      telUiState.topbarObservedEl = titlebar;
      window.__ag_topbar_ro = new ResizeObserver(() => {
        const curHost = document.getElementById('ag-topbar-capsules');
        const curTb = telFindHostTitlebar();
        if (!curHost || !curTb) return;
        const a = telMeasureTopbarAvailableWidth(curTb, curHost);
        const d = telComputeTopbarDensity(a, telUiState.topbarDensity);
        telUiState.topbarDensity = d;
        setAttrIfChanged(curHost, 'data-top-density', d);
        if (telUiState.topbarActiveCard) {
          const tt = document.getElementById('ag-topbar-tooltip');
          const b = curHost.querySelector('[data-ag-top-capsule="' + telUiState.topbarActiveCard + '"]');
          if (tt && b && tt.getAttribute('data-visible') === '1') {
            telPositionTopbarTooltip(b, tt);
          }
        }
      });
      try { window.__ag_topbar_ro.observe(titlebar); } catch (e) {}
    }

    telRenderTopbarCapsulesContent(host);
    return host;
  }

  // ============================================================================
  // Shared Card Action Handler (Toggles, Drawer, Refresh, Pool Switch)
  // ============================================================================
  function telHandleSharedCardClick(e, surface) {
    const t = e && e.target && e.target.closest ? e.target : null;
    if (!t) return;

    const speedBtn = t.closest('[data-ag-speed-view]');
    if (speedBtn) {
      const next = telNormalizeSpeedView(speedBtn.getAttribute('data-ag-speed-view'));
      if (telUiState.speedView !== next) {
        telUiState.speedView = next;
        window.__ag_telemetry_speed_view = next;
        telPersistPref({ telemetrySpeedView: next });
        telRefreshAllVisibleSurfaces();
      }
      return;
    }

    const qDispBtn = t.closest('[data-ag-quota-display]');
    if (qDispBtn) {
      const next = telNormalizeQuotaDisplay(qDispBtn.getAttribute('data-ag-quota-display'));
      if (telUiState.quotaDisplay !== next) {
        telUiState.quotaDisplay = next;
        window.__ag_telemetry_quota_display = next;
        telPersistPref({ telemetryQuotaDisplay: next });
        telRefreshAllVisibleSurfaces();
      }
      return;
    }

    const poolBtn = t.closest('[data-ag-quota-pool]');
    if (poolBtn) {
      const key = poolBtn.getAttribute('data-ag-quota-pool');
      if (key === 'gemini' || key === 'claude' || key === 'argon') {
        if (surface === 'topbar') {
          if (key === 'gemini' || key === 'claude') {
            telShowTopbarTooltip(key, telUiState.topbarPinned);
          } else {
            telUiState.chosenQuotaPool = key;
            const tt = document.getElementById('ag-topbar-tooltip');
            const mainCid = extractCascadeId();
            const snapObj = telGetSnapshotForCid(mainCid);
            const quota = telPickFreshestQuota(snapObj && snapObj.quota);
            if (tt) {
              const html = telRenderQuotaCardHtml(quota, key, '', telUiState.topbarPinned, false);
              tt.setAttribute('data-ag-raw-html', html);
              tt.innerHTML = html;
            }
          }
        } else {
          telUiState.chosenQuotaPool = key;
          telRefreshAllVisibleSurfaces();
        }
      }
      return;
    }

    const refreshBtn = t.closest('[data-ag-quota-refresh]');
    if (refreshBtn) {
      telTriggerQuotaRefresh('manual');
      telRefreshAllVisibleSurfaces();
      return;
    }

    const stepsBtn = t.closest('[data-ag-toggle-steps]');
    if (stepsBtn) {
      telUiState.stepsDrawerOpen = !telUiState.stepsDrawerOpen;
      telRefreshAllVisibleSurfaces();
      return;
    }

    const compBtn = t.closest('[data-ag-comp-view]');
    if (compBtn) {
      const next = compBtn.getAttribute('data-ag-comp-view') === 'bar' ? 'bar' : 'list';
      if (telUiState.compositionView !== next) {
        telUiState.compositionView = next;
        window.__ag_composition_view = next;
        telRefreshAllVisibleSurfaces();
      }
    }
  }

  function telGetBottomAnchorEl(paneKey, cardType) {
    const pill = document.getElementById(paneKey === 'side' ? 'ag-side-metrics-pill' : 'ag-live-metrics-pill');
    if (!pill) return null;
    if (cardType) {
      const liveSeg = pill.querySelector('.ag-bar-seg[data-ag-card="' + cardType + '"]');
      if (liveSeg) return liveSeg;
    }
    return pill;
  }

  function telRefreshAllVisibleSurfaces() {
    const topHost = document.getElementById('ag-topbar-capsules');
    if (topHost) telRenderTopbarCapsulesContent(topHost);

    const panes = discoverConversationPanes();
    for (let i = 0; i < panes.length; i++) {
      const p = panes[i];
      const pill = document.getElementById(p.pillId);
      const m = telGetSnapshotForCid(p.cid);
      const ps = paneStates[p.key];
      if (pill) {
        syncPillStatuslineContent(pill, m, p.inputBox, ps ? ps.lastSnap : null);
      }
    }

    if (telUiState.bottomActiveCard) {
      const tt = document.getElementById('ag-live-metrics-tooltip');
      if (tt && tt.getAttribute('data-visible') === '1') {
        const res = hydrateTooltipForPane(telUiState.bottomOwnerPane, telUiState.bottomActiveCard, telUiState.bottomPinned);
        if (res && res.tt) {
          const anchor = telGetBottomAnchorEl(telUiState.bottomOwnerPane, telUiState.bottomActiveCard);
          if (anchor) positionMetricsTooltip(anchor, res.tt, res.pane ? res.pane.inputBox : null);
        }
      }
    }
  }

  // ============================================================================
  // Pane Discovery & Bottom Composer Fused Bar (Codex Shell × 4 Segments)
  // ============================================================================
  function getOrCreatePaneState(key) {
    if (!paneStates[key]) {
      paneStates[key] = {
        cid: '',
        unconnStartMs: 0,
        pendingKind: 'idle',
        waitStartMs: 0,
        lastSteps: 0,
        lastGens: 0,
        lastStreamLen: 0,
        rowMode: '',
        layoutSig: '',
        ro: null,
        roObserved: null,
        roRaf: 0,
        lastSnap: null
      };
    }
    return paneStates[key];
  }

  function storeMetricsPayload(cid, payload) {
    if (!cid || !payload) return;
    if (Object.prototype.hasOwnProperty.call(metricsByCid, cid)) {
      delete metricsByCid[cid];
    }
    metricsByCid[cid] = payload;
    metricsReceivedAt[cid] = Date.now();
    const keys = Object.keys(metricsByCid);
    if (keys.length > 12) {
      delete metricsByCid[keys[0]];
      delete metricsReceivedAt[keys[0]];
    }
  }

  function extractCascadeId() {
    try {
      const pathStr = String(window.location && window.location.pathname ? window.location.pathname : '');
      const mRoute = pathStr.match(/^\/c\/([^/?#]+)/i);
      if (mRoute) {
        const id = decodeURIComponent(mRoute[1]);
        if (isSupportedCascadeId(id)) return id;
      }
      const mainView = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
      const viewCid = mainView ? String(mainView.getAttribute('data-cascade-id') || '').trim() : '';
      if (isSupportedCascadeId(viewCid)) return viewCid;
      if (!document.querySelector('[data-testid="home-greeting"]')) {
        const selRow = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
        const selCid = selRow ? selRow.getAttribute('data-cascade-id') || '' : '';
        if (isSupportedCascadeId(selCid)) return selCid;
      }
    } catch (e) {}
    return '';
  }

  function extractSideCascadeId(sideContent) {
    try {
      if (!sideContent) return '';
      const convEl = sideContent.querySelector('[data-testid="side-question-tab-conversation"][data-cascade-id]');
      const attrCid = convEl ? String(convEl.getAttribute('data-cascade-id') || '').trim() : '';
      if (isSupportedCascadeId(attrCid)) return attrCid;
    } catch (e) {}
    return '';
  }

  function extractConvViewCascadeId(box) {
    try {
      const convView = box && box.closest ? box.closest('[data-testid="conversation-view"]') : null;
      const attrCid = convView
        ? String(convView.getAttribute('data-cascade-id') || convView.getAttribute('data-quotable-pane-cascade-id') || '').trim()
        : '';
      return isSupportedCascadeId(attrCid) ? attrCid : '';
    } catch (e) {
      return '';
    }
  }

  function discoverConversationPanes() {
    const panes = [];
    try {
      const boxes = document.querySelectorAll('[id="' + SELECTORS.inputBoxId + '"]');
      const routeCid = extractCascadeId();
      const mainCandidates = [];
      let sideFound = false;
      for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i];
        const sideContent = box.closest ? box.closest('[data-testid="side-question-tab-content"]') : null;
        const inSide = Boolean(
          sideContent || (box.closest && box.closest('[data-testid="side-question-tab-composer"]'))
        );
        if (inSide) {
          if (sideFound) continue;
          sideFound = true;
          panes.push({
            key: 'side',
            pillId: 'ag-side-metrics-pill',
            inputBox: box,
            container: sideContent || box.parentElement || document,
            cid: extractSideCascadeId(sideContent),
            domSynced: true
          });
        } else {
          const container = (box.closest && box.closest('[data-testid="conversation-view"]')) || document;
          const viewCid = extractConvViewCascadeId(box);
          mainCandidates.push({ box, container, viewCid });
        }
      }
      if (mainCandidates.length > 0) {
        let chosen = mainCandidates[0];
        if (mainCandidates.length > 1) {
          const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
          const focused = activeEl
            ? mainCandidates.find(
                (c) =>
                  c.container &&
                  c.container !== document &&
                  typeof c.container.contains === 'function' &&
                  c.container.contains(activeEl)
              )
            : null;
          const matchedRoute = routeCid
            ? mainCandidates.find((c) =>
                c.viewCid &&
                (typeof isSameConversationId === 'function'
                  ? isSameConversationId(routeCid, c.viewCid)
                  : c.viewCid === routeCid)
              )
            : null;
          if (focused && focused.viewCid) {
            chosen = focused;
          } else if (matchedRoute) {
            chosen = matchedRoute;
          } else if (focused) {
            chosen = focused;
          }
        }
        const resolvedCid =
          mainCandidates.length > 1 ? chosen.viewCid || routeCid : routeCid || chosen.viewCid;
        const domSynced = Boolean(
          !chosen.viewCid ||
            !resolvedCid ||
            (typeof isSameConversationId === 'function'
              ? isSameConversationId(resolvedCid, chosen.viewCid)
              : resolvedCid === chosen.viewCid)
        );
        panes.unshift({
          key: 'main',
          pillId: 'ag-live-metrics-pill',
          inputBox: chosen.box,
          container: chosen.container,
          cid: resolvedCid,
          domSynced
        });
      }
    } catch (e) {}
    return panes;
  }

  function getPaneByKey(paneKey) {
    const panes = discoverConversationPanes();
    for (let i = 0; i < panes.length; i++) {
      if (panes[i].key === paneKey) return panes[i];
    }
    return null;
  }

  function getWatchedCascadeIds() {
    const out = [];
    const add = (id) => {
      const s = String(id || '').trim();
      if (isSupportedCascadeId(s) && !out.includes(s)) out.push(s);
    };
    const panes = discoverConversationPanes();
    for (let i = 0; i < panes.length; i++) {
      if (panes[i] && panes[i].cid) add(panes[i].cid);
    }
    add(extractCascadeId());
    try {
      document.querySelectorAll('[data-testid="side-question-tab-content"]').forEach((sc) => {
        add(extractSideCascadeId(sc));
      });
    } catch (e) {}
    return out;
  }

  window.__ag_get_watched_cascade_ids = getWatchedCascadeIds;

  function isMetricsRouteActive(pane) {
    if (!telIsBottomBarEnabled()) return false;
    if (!pane) return false;
    if (pane.cid) return true;
    return Boolean(pane.inputBox);
  }

  function positionMetricsTooltip(anchorEl, tt, inputBox) {
    if (!anchorEl || !tt) return;
    try {
      const anchor = anchorEl.getBoundingClientRect();
      const box = inputBox || (anchorEl.closest && anchorEl.closest('[id="' + SELECTORS.inputBoxId + '"]')) || document.getElementById(SELECTORS.inputBoxId);
      const boxRect = box ? box.getBoundingClientRect() : null;
      const baseRect = anchor && anchor.width > 0 && anchor.height > 0 ? anchor : boxRect;
      if (!baseRect || !baseRect.width) return;

      const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      const width = Math.min(328, vw - 24);
      tt.style.width = width + 'px';
      const ttRect = tt.getBoundingClientRect();
      const height = tt.offsetHeight || ttRect.height || 220;

      const left = Math.round(baseRect.left + (baseRect.width - width) / 2);
      const roomAbove = baseRect.top - 16;
      const roomBelow = vh - baseRect.bottom - 16;
      const useAbove = roomAbove >= height || roomAbove >= roomBelow;
      const top = useAbove ? baseRect.top - height - 8 : baseRect.bottom + 8;

      tt.style.bottom = 'auto';
      tt.style.left = Math.max(12, Math.min(vw - width - 12, left)) + 'px';
      tt.style.top = Math.max(12, Math.min(vh - height - 12, Math.round(top))) + 'px';
      tt.style.maxHeight = Math.max(140, Math.round(useAbove ? roomAbove : roomBelow)) + 'px';
    } catch (e) {}
  }

  function ensureMetricsTooltipEl() {
    let tt = document.getElementById('ag-live-metrics-tooltip');
    if (!tt && document.body) {
      tt = document.createElement('div');
      tt.id = 'ag-live-metrics-tooltip';
      tt.className = 'ag-telemetry-card ag-bottom-card notranslate';
      tt.setAttribute('role', 'dialog');
      tt.setAttribute('translate', 'no');
      tt.setAttribute('data-ag-i18n-ignore', '1');
      document.body.appendChild(tt);

      tt.addEventListener('mouseenter', () => {
        if (telUiState.bottomHideTimer) {
          clearTimeout(telUiState.bottomHideTimer);
          telUiState.bottomHideTimer = null;
        }
      });
      tt.addEventListener('mouseleave', () => {
        if (telUiState.bottomPinned) return;
        telScheduleHideBottomTooltip();
      });
      tt.addEventListener('click', (e) => {
        e.stopPropagation();
        telHandleSharedCardClick(e, 'bottom');
      });
    }
    return tt;
  }

  function telHideBottomTooltip(keepWarm) {
    if (telUiState.bottomHoverTimer) {
      clearTimeout(telUiState.bottomHoverTimer);
      telUiState.bottomHoverTimer = null;
    }
    if (telUiState.bottomHideTimer) {
      clearTimeout(telUiState.bottomHideTimer);
      telUiState.bottomHideTimer = null;
    }
    if (!keepWarm) telUiState.bottomWarmUntil = 0;
    telUiState.bottomActiveCard = null;
    telUiState.bottomPinned = false;
    telUiState.bottomAnchorSeg = null;
    window.__ag_tt_pinned = false;
    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (tt) tt.removeAttribute('data-visible');
    document.querySelectorAll('.ag-live-metrics-pill .ag-bar-seg').forEach((seg) => {
      seg.setAttribute('aria-expanded', 'false');
    });
  }

  function telScheduleHideBottomTooltip() {
    if (telUiState.bottomHoverTimer) {
      clearTimeout(telUiState.bottomHoverTimer);
      telUiState.bottomHoverTimer = null;
    }
    if (telUiState.bottomActiveCard) {
      telUiState.bottomWarmUntil = Date.now() + AG_CARD_WARM_WINDOW_MS;
    }
    if (telUiState.bottomHideTimer) clearTimeout(telUiState.bottomHideTimer);
    telUiState.bottomHideTimer = setTimeout(() => {
      telUiState.bottomHideTimer = null;
      if (!telUiState.bottomPinned) {
        telHideBottomTooltip(true);
      }
    }, AG_CARD_LEAVE_GRACE_MS);
  }

  function hydrateTooltipForPane(paneKey, cardType, pinned) {
    const tt = ensureMetricsTooltipEl();
    if (!tt) return null;
    const pane = getPaneByKey(paneKey);
    const cid = pane ? pane.cid : paneKey === 'main' ? extractCascadeId() : '';
    const m = telGetSnapshotForCid(cid, pane);
    const quota = telPickFreshestQuota(m && m.quota);
    const ps = paneStates[paneKey];
    const snap = ps ? ps.lastSnap : null;
    const curModel =
      (m && m.session && m.session.model) ||
      (typeof getSelectedModelLabel === 'function' ? getSelectedModelLabel(pane ? pane.inputBox : null) : '');

    const activeCard = cardType || telUiState.bottomActiveCard || 'context';
    let html = '';
    let level = 'normal';
    if (activeCard === 'speed') {
      html = telRenderSpeedCardHtml(m, snap, pinned);
    } else if (activeCard === 'tokens') {
      html = telRenderTokensCardHtml(m, pinned);
    } else if (activeCard === 'quota') {
      html = telRenderQuotaCardHtml(quota, null, curModel, pinned, true);
    } else {
      html = telRenderContextCardHtml(m, snap, pinned);
      level = telContextLevel(m && m.session ? m.session.contextPct : null, m && m.session ? m.session.contextLevel : null);
    }

    window.__ag_tt_owner_pane = paneKey;
    tt.setAttribute('data-ag-owner-pane', paneKey);
    tt.setAttribute('data-ag-card-type', activeCard);
    tt.setAttribute('data-level', level);
    if (tt.getAttribute('data-ag-raw-tt') !== html) {
      tt.setAttribute('data-ag-raw-tt', html);
      tt.innerHTML = html;
    }
    return { tt, pane };
  }

  function telShowBottomCard(paneKey, cardType, segBtn, inputBox, pinned) {
    if (telUiState.bottomHoverTimer) {
      clearTimeout(telUiState.bottomHoverTimer);
      telUiState.bottomHoverTimer = null;
    }
    if (telUiState.bottomHideTimer) {
      clearTimeout(telUiState.bottomHideTimer);
      telUiState.bottomHideTimer = null;
    }
    telHideTopbarTooltip(false);
    telUiState.bottomOwnerPane = paneKey;
    telUiState.bottomActiveCard = cardType;
    telUiState.bottomPinned = Boolean(pinned);
    telUiState.bottomWarmUntil = 0;
    telUiState.bottomAnchorSeg = segBtn || null;
    window.__ag_tt_pinned = Boolean(pinned);

    document.querySelectorAll('.ag-live-metrics-pill .ag-bar-seg').forEach((seg) => {
      const isMatch = seg === segBtn;
      seg.setAttribute('aria-expanded', isMatch ? 'true' : 'false');
    });

    if (cardType === 'quota') {
      telTriggerQuotaRefresh('hover');
    }

    const res = hydrateTooltipForPane(paneKey, cardType, Boolean(pinned));
    if (res && res.tt) {
      res.tt.setAttribute('data-visible', '1');
      positionMetricsTooltip(segBtn || document.getElementById(paneKey === 'side' ? 'ag-side-metrics-pill' : 'ag-live-metrics-pill'), res.tt, res.pane ? res.pane.inputBox : inputBox);
    }
  }

  function renderBottomBarSegmentsHtml(snapshot, snap, inputBox) {
    const sess = snapshot && snapshot.session ? snapshot.session : null;
    const sp = snapshot && snapshot.speed ? snapshot.speed : null;
    const tk = snapshot && snapshot.tokens ? snapshot.tokens : null;
    const quota = telPickFreshestQuota(snapshot && snapshot.quota);

    // 1. Codex 4-state status dot
    const vState = (snap && snap.visualState) || (sess && sess.status === 'running' ? 'running' : sess && sess.status === 'error' ? 'error' : sess && sess.status === 'waiting' ? 'slow' : 'idle');
    const dotCls =
      vState === 'error'
        ? 'ag-dot-error'
        : vState === 'slow'
        ? 'ag-dot-slow'
        : vState === 'running'
        ? 'ag-dot-running'
        : 'ag-dot-idle';
    const dotTitle = (snap && snap.dotTitle) || '会话状态：就绪';
    const dotHtml = '<span class="ag-ctx-pending-dot ' + dotCls + '" title="' + escapeStatusHtml(dotTitle) + '"></span>';

    // 2. Speed segment
    const isRunning = Boolean((snap && snap.isExecuting) || (sess && sess.status === 'running'));
    const { mood } = telComputeCatMoodAndStride(snapshot, isRunning);
    const tpsVal = telResolvePrimarySpeedTps(sp);
    const speedText = tpsVal !== null ? tpsVal.toFixed(1) : '—';
    const speedSeg =
      '<button type="button" class="ag-bar-seg" data-ag-card="speed" aria-expanded="' +
      (telUiState.bottomActiveCard === 'speed' ? 'true' : 'false') +
      '" aria-label="端到端速度 ' +
      escapeStatusHtml(speedText) +
      ' tok/s">' +
      telSpeedIconSvgHtml(telUiState.speedView, mood) +
      '<strong>' +
      escapeStatusHtml(speedText) +
      '</strong><span class="ag-bar-unit">tok/s</span>' +
      '</button>';

    // 3. Token & Cache segment
    const totalTok = tk && telIsFiniteNonNeg(tk.totalTokens) && tk.totalTokens > 0 ? telFmtCompactTok1(tk.totalTokens) : '—';
    const tokSeg =
      '<button type="button" class="ag-bar-seg" data-ag-card="tokens" aria-expanded="' +
      (telUiState.bottomActiveCard === 'tokens' ? 'true' : 'false') +
      '" aria-label="Token 与缓存 ' +
      escapeStatusHtml(totalTok) +
      ' tok">' +
      '<svg class="ag-bar-ico" viewBox="0 0 16 16" aria-hidden="true"><ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v8c0 2 10 2 10 0V4M3 8c0 2 10 2 10 0"/></svg>' +
      '<strong>' +
      escapeStatusHtml(totalTok) +
      '</strong><span class="ag-bar-unit">tok</span>' +
      '</button>';

    // 4. Quota segment (both / auto / compact)
    const isZh = telIsZhUi();
    const weekTag = isZh ? '周' : 'Wk';
    const curModel =
      (sess && sess.model) || (typeof getSelectedModelLabel === 'function' ? getSelectedModelLabel(inputBox) : '');
    const pool = telResolveActivePool(quota, curModel, telUiState.chosenQuotaPool);
    const qView = telComputeQuotaRingView(pool, telUiState.quotaDisplay);
    let qTextHtml = '<span class="ag-bar-dim">—</span>';
    if (pool) {
      if (telUiState.quotaDisplay === 'both') {
        const parts = [];
        if (qView.five) {
          const v = qView.five.remainingPct;
          const strong = qView.show === '5h' && v !== null;
          parts.push(
            v !== null
              ? (strong ? '<strong>5h ' + Math.round(v) + '%</strong>' : '<span>5h ' + Math.round(v) + '%</span>')
              : '<span class="ag-bar-dim">5h —</span>'
          );
        }
        if (qView.week) {
          const v = qView.week.remainingPct;
          const strong = qView.show === 'weekly' && v !== null;
          parts.push(
            v !== null
              ? (strong ? '<strong>' + weekTag + ' ' + Math.round(v) + '%</strong>' : '<span>' + weekTag + ' ' + Math.round(v) + '%</span>')
              : '<span class="ag-bar-dim">' + weekTag + ' —</span>'
          );
        }
        qTextHtml = parts.length > 0 ? parts.join('<span class="ag-sep">·</span>') : '<span class="ag-bar-dim">—</span>';
      } else if (qView.show) {
        const tag = qView.show === '5h' ? '5h' : weekTag;
        const v = qView.show === '5h' ? qView.five && qView.five.remainingPct : qView.week && qView.week.remainingPct;
        qTextHtml =
          '<span class="ag-bar-dim">' +
          tag +
          '</span> ' +
          (v !== null ? '<strong>' + Math.round(v) + '%</strong>' : '<span class="ag-bar-dim">—</span>');
      }
    }
    const quotaSeg =
      '<button type="button" class="ag-bar-seg ag-bar-seg-quota" data-ag-card="quota" data-quota-level="' +
      escapeStatusHtml(qView.level) +
      '"' +
      (qView.dot ? ' data-quota-dot="' + escapeStatusHtml(qView.dot) + '"' : '') +
      ' aria-expanded="' +
      (telUiState.bottomActiveCard === 'quota' ? 'true' : 'false') +
      '" aria-label="配额状态">' +
      telRingSvgHtml(qView.arcPct, 'ag-quota-ring') +
      '<span class="ag-quota-seg-text">' +
      qTextHtml +
      '</span>' +
      '</button>';

    // 5. Context segment (unified threshold >=75% warning, >=90% critical; exact integer parity with host circle)
    const hasCtx = Boolean(sess && typeof sess.contextPct === 'number' && Number.isFinite(sess.contextPct) && sess.contextLimit > 0);
    const ctxPct = hasCtx ? Math.max(0, Math.min(100, sess.contextPct)) : null;
    const rawRatioPct =
      hasCtx && telIsFiniteNonNeg(sess.contextUsed) && sess.contextLimit > 0
        ? Math.min(1, sess.contextUsed / sess.contextLimit) * 100
        : null;
    const ctxDisplayPct =
      rawRatioPct !== null && ctxPct !== null && Math.abs(rawRatioPct - ctxPct) <= 0.15
        ? Math.round(rawRatioPct)
        : ctxPct !== null
        ? Math.round(ctxPct)
        : null;
    const ctxLevel = telContextLevel(ctxPct, sess && sess.contextLevel);
    const ctxFill = ctxDisplayPct !== null ? ctxDisplayPct : 0;
    const ctxLabel = isZh ? '上下文' : 'Ctx';
    const ctxCompactedText = isZh ? '已压缩' : 'Compacted';
    const ctxValueHtml =
      sess && sess.compactedPending
        ? '<span class="ag-ctx-compacted">' + ctxCompactedText + '</span>'
        : '<strong>' + escapeStatusHtml(ctxDisplayPct !== null ? ctxDisplayPct + '%' : '—') + '</strong>';
    const ctxSeg =
      '<button type="button" class="ag-bar-seg ag-bar-seg-context" data-ag-card="context" data-level="' +
      escapeStatusHtml(ctxLevel) +
      '" aria-expanded="' +
      (telUiState.bottomActiveCard === 'context' ? 'true' : 'false') +
      '" aria-label="上下文占用 ' +
      escapeStatusHtml(ctxDisplayPct !== null ? ctxDisplayPct + '%' : '—') +
      '">' +
      '<span class="ag-ctx-ring" style="--ag-ctx-fill:' +
      ctxFill +
      '%"></span>' +
      '<span class="ag-bar-dim">' +
      ctxLabel +
      '</span>' +
      ctxValueHtml +
      '</button>';

    const compactChip =
      ctxPct !== null && ctxPct >= 75 && !(sess && sess.compactedPending)
        ? '<span class="ag-compact-hint' + (ctxPct >= 90 ? ' is-crit' : '') + '" title="上下文较高，建议执行 /compact">/compact</span>'
        : '';

    return {
      level: ctxLevel,
      ariaLabel:
        '上下文占用 ' +
        (ctxDisplayPct !== null ? ctxDisplayPct + '%' : '—') +
        '，速度 ' +
        speedText +
        ' tok/s，Token ' +
        totalTok,
      html: dotHtml + speedSeg + tokSeg + quotaSeg + ctxSeg + compactChip
    };
  }

  function syncPillStatuslineContent(pill, m, inputBox, snap) {
    if (!pill) return false;
    const textEl = pill.querySelector('.ag-live-metrics-text');
    if (!textEl) return false;
    const rendered = renderBottomBarSegmentsHtml(m, snap, inputBox);
    let changed = false;
    if (textEl.getAttribute('data-level') !== rendered.level) {
      textEl.setAttribute('data-level', rendered.level);
    }
    if (textEl.getAttribute('data-ag-raw-html') !== rendered.html) {
      textEl.setAttribute('data-ag-raw-html', rendered.html);
      textEl.innerHTML = rendered.html;
      changed = true;
    }
    if (pill.getAttribute('aria-label') !== rendered.ariaLabel) {
      pill.setAttribute('aria-label', rendered.ariaLabel);
    }
    return changed;
  }

  function isMetricsPillEl(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.id === 'ag-live-metrics-pill' || el.id === 'ag-side-metrics-pill') return true;
    return Boolean(el.classList && el.classList.contains('ag-live-metrics-pill'));
  }

  function getNonPillChildren(el) {
    const out = [];
    if (!el || !el.children) return out;
    for (let i = 0; i < el.children.length; i++) {
      const ch = el.children[i];
      if (!isMetricsPillEl(ch)) out.push(ch);
    }
    return out;
  }

  function isHorizontalFlexContainer(el) {
    if (!el || typeof window.getComputedStyle !== 'function') return true;
    try {
      const cs = window.getComputedStyle(el);
      const disp = cs && cs.display ? String(cs.display) : '';
      const dir = cs && cs.flexDirection ? String(cs.flexDirection) : '';
      return disp.includes('flex') && dir.startsWith('row');
    } catch (e) {
      return true;
    }
  }

  function isVerticalFlowContainer(el) {
    if (!el || typeof window.getComputedStyle !== 'function') return true;
    try {
      const cs = window.getComputedStyle(el);
      const disp = cs && cs.display ? String(cs.display) : '';
      const dir = cs && cs.flexDirection ? String(cs.flexDirection) : '';
      if (disp.includes('flex')) return dir.startsWith('column');
      return disp !== 'inline' && disp !== 'inline-block' && !disp.includes('inline-grid');
    } catch (e) {
      return true;
    }
  }

  function clearStaleRowModes(inputBox, activeRow, activePill) {
    if (!inputBox || !inputBox.querySelectorAll) return;
    try {
      inputBox.querySelectorAll('[data-ag-row-mode]').forEach((el) => {
        if (el !== activeRow && el !== activePill) {
          el.removeAttribute('data-ag-row-mode');
        }
      });
    } catch (e) {}
  }

  function findInputToolbarContext(inputBox) {
    if (!inputBox) return null;
    const modelTrigger = inputBox.querySelector('[data-testid="model-selector-trigger"]');
    if (!modelTrigger) return null;

    const extractPair = (candidate) => {
      if (!candidate || candidate === inputBox || !inputBox.contains(candidate) || isMetricsPillEl(candidate)) {
        return null;
      }
      const kids = getNonPillChildren(candidate);
      if (kids.length < 2) return null;
      const leftGroup = kids[0];
      const rightGroup = kids[kids.length - 1];
      if (!leftGroup || !rightGroup || leftGroup === rightGroup) return null;
      if (!leftGroup.contains(modelTrigger)) return null;
      return { row: candidate, leftGroup, rightGroup };
    };

    if (modelTrigger.closest) {
      const explicitRow = modelTrigger.closest('.agy-composer-footer, [data-agent-composer-root]');
      const explicitCtx = extractPair(explicitRow);
      if (explicitCtx) return explicitCtx;
    }

    const boxWidth = inputBox.getBoundingClientRect ? Math.round(inputBox.getBoundingClientRect().width || 0) : 0;
    let best = null;
    let row = modelTrigger.parentElement;
    for (let i = 0; i < 12 && row && row !== inputBox; i++, row = row.parentElement) {
      const ctx = extractPair(row);
      if (!ctx) continue;
      if (!isHorizontalFlexContainer(row)) continue;
      if (row.parentElement && !isVerticalFlowContainer(row.parentElement)) continue;
      if (boxWidth > 0 && row.getBoundingClientRect) {
        const rw = Math.round(row.getBoundingClientRect().width || 0);
        if (rw > 0 && rw < boxWidth * 0.7) continue;
      }
      best = ctx;
    }
    return best;
  }

  function ensureMetricsPillForPane(pane, forceLayout = false, resetHysteresis = false) {
    if (!telIsBottomBarEnabled() || !pane || !pane.inputBox) return null;
    const { key: paneKey, pillId, inputBox, cid } = pane;
    const ctx = findInputToolbarContext(inputBox);
    if (!ctx) return null;
    const { row, leftGroup, rightGroup } = ctx;
    const ps = getOrCreatePaneState(paneKey);

    let pill = document.getElementById(pillId);
    if (!pill) {
      pill = document.createElement('div');
      pill.id = pillId;
      pill.className = 'ag-live-metrics-pill notranslate';
      pill.setAttribute('data-ag-pane', paneKey);
      pill.setAttribute('translate', 'no');
      pill.setAttribute('data-ag-i18n-ignore', '1');
      const textSpanId = paneKey === 'main' ? ' id="ag-live-metrics-text"' : '';
      pill.innerHTML =
        '<div' +
        textSpanId +
        ' class="ag-live-metrics-text ag-fused-bar notranslate" data-level="normal"></div>';
      const cachedM = telGetSnapshotForCid(cid, pane);
      syncPillStatuslineContent(pill, cachedM, inputBox, ps.lastSnap);

      // Event delegation for the 4 independent segments (250ms hover debounce + 350ms fast switch + click-to-pin)
      pill.addEventListener('mouseover', (e) => {
        const seg = e && e.target && e.target.closest ? e.target.closest('.ag-bar-seg[data-ag-card]') : null;
        if (!seg) return;
        const cardType = seg.getAttribute('data-ag-card');
        if (!cardType) return;
        if (telUiState.bottomHideTimer) {
          clearTimeout(telUiState.bottomHideTimer);
          telUiState.bottomHideTimer = null;
        }
        if (telUiState.bottomPinned && (telUiState.bottomOwnerPane !== paneKey || telUiState.bottomActiveCard !== cardType)) {
          return;
        }
        if (telUiState.bottomActiveCard === cardType && telUiState.bottomOwnerPane === paneKey) {
          return;
        }
        const isWarm = Boolean(telUiState.bottomActiveCard || Date.now() < telUiState.bottomWarmUntil);
        if (isWarm) {
          telShowBottomCard(paneKey, cardType, seg, inputBox, telUiState.bottomPinned);
        } else {
          if (telUiState.bottomHoverTimer) clearTimeout(telUiState.bottomHoverTimer);
          telUiState.bottomHoverTimer = setTimeout(() => {
            telUiState.bottomHoverTimer = null;
            if (pill.isConnected) {
              telShowBottomCard(paneKey, cardType, seg, inputBox, false);
            }
          }, AG_HOVER_DEBOUNCE_MS);
        }
      });

      pill.addEventListener('mouseout', (e) => {
        const seg = e && e.target && e.target.closest ? e.target.closest('.ag-bar-seg[data-ag-card]') : null;
        if (!seg) return;
        const rel = e.relatedTarget;
        if (rel && rel.closest && rel.closest('.ag-bar-seg[data-ag-card]') === seg) return;
        if (telUiState.bottomHoverTimer) {
          clearTimeout(telUiState.bottomHoverTimer);
          telUiState.bottomHoverTimer = null;
        }
      });

      pill.addEventListener('mouseleave', () => {
        if (telUiState.bottomHoverTimer) {
          clearTimeout(telUiState.bottomHoverTimer);
          telUiState.bottomHoverTimer = null;
        }
        if (!telUiState.bottomPinned) {
          telScheduleHideBottomTooltip();
        }
      });

      pill.addEventListener('click', (e) => {
        const seg = e && e.target && e.target.closest ? e.target.closest('.ag-bar-seg[data-ag-card]') : null;
        if (!seg) return;
        e.stopPropagation();
        const cardType = seg.getAttribute('data-ag-card');
        if (!cardType) return;
        if (telUiState.bottomPinned && telUiState.bottomOwnerPane === paneKey && telUiState.bottomActiveCard === cardType) {
          telHideBottomTooltip(false);
        } else {
          telShowBottomCard(paneKey, cardType, seg, inputBox, true);
        }
      });
    }

    const boxRect = inputBox.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const rowWidth = Math.round(rowRect.width || boxRect.width || 0);
    if (resetHysteresis) {
      ps.rowMode = '';
      ps.inlineDensity = '';
    }
    const prevMode = ps.rowMode || '';
    const prevDensity = ps.inlineDensity || 'normal';

    let leftUsed = 0;
    for (let i = 0; i < leftGroup.children.length; i++) {
      const ch = leftGroup.children[i];
      if (ch === pill || isMetricsPillEl(ch)) continue;
      leftUsed += Math.ceil(ch.getBoundingClientRect().width || 0);
    }
    const rightUsed = Math.ceil(rightGroup.getBoundingClientRect().width || 0);
    // Reserve 8px total breathing room (4px on each side between native controls and the centered bar)
    const freeWidth = rowWidth - leftUsed - rightUsed - 8;

    const textEl = pill.querySelector('.ag-live-metrics-text');
    const isDetailed = telUiState.layout === 'detailed';
    // Only apply +24px return hysteresis when transitioning FROM bottom back to middle,
    // never on initial mount (prevMode === '') or an already-inline bar.
    const returnHysteresis = prevMode === 'bottom' ? 24 : 0;

    let mode = 'bottom';
    let density = 'normal';
    let chosenNeeded = 210;

    if (!isDetailed && rowWidth > 0) {
      if (pill.hasAttribute('data-ag-inline-density')) {
        pill.removeAttribute('data-ag-inline-density');
      }
      const normalMeasured = textEl ? Math.ceil(textEl.scrollWidth || 0) : 0;
      const normalNeeded = normalMeasured > 24 ? normalMeasured + 8 : 210;
      const normalThreshold = Math.max(164, normalNeeded + returnHysteresis);
      const normalExpandBuffer = prevMode === 'middle' && prevDensity === 'snug' ? 12 : 0;

      if (freeWidth >= normalThreshold + normalExpandBuffer) {
        mode = 'middle';
        density = 'normal';
        chosenNeeded = normalNeeded;
      } else if (textEl && normalMeasured > 24) {
        pill.setAttribute('data-ag-inline-density', 'snug');
        const snugMeasured = Math.ceil(textEl.scrollWidth || 0);
        const snugNeeded = snugMeasured > 24 ? snugMeasured + 6 : normalNeeded;
        const snugThreshold = Math.max(164, snugNeeded + returnHysteresis);
        if (snugMeasured > 24 && snugMeasured < normalMeasured && freeWidth >= snugThreshold) {
          mode = 'middle';
          density = 'snug';
          chosenNeeded = snugNeeded;
        } else {
          mode = 'bottom';
          density = 'normal';
          chosenNeeded = snugMeasured < normalMeasured ? snugNeeded : normalNeeded;
        }
      } else {
        mode = 'bottom';
        density = 'normal';
        chosenNeeded = normalNeeded;
      }

      if (mode === 'middle' && density === 'snug') {
        pill.setAttribute('data-ag-inline-density', 'snug');
      } else if (pill.hasAttribute('data-ag-inline-density')) {
        pill.removeAttribute('data-ag-inline-density');
      }
    } else {
      if (pill.hasAttribute('data-ag-inline-density')) {
        pill.removeAttribute('data-ag-inline-density');
      }
      const measured = textEl ? Math.ceil(textEl.scrollWidth || 0) : 0;
      chosenNeeded = measured > 24 ? measured + 8 : 210;
    }

    const sig = mode + ':' + density + ':' + Math.round(rowWidth / 8) + ':' + Math.round(chosenNeeded / 16);

    const isMountedCorrectly =
      pill.isConnected &&
      inputBox.contains(pill) &&
      row.getAttribute('data-ag-row-mode') === mode &&
      pill.getAttribute('data-ag-row-mode') === mode &&
      (mode === 'middle' && density === 'snug'
        ? pill.getAttribute('data-ag-inline-density') === 'snug'
        : !pill.hasAttribute('data-ag-inline-density')) &&
      (mode === 'middle'
        ? pill.parentElement === leftGroup
        : Boolean(row.parentElement && pill.parentElement === row.parentElement && row.nextElementSibling === pill));

    if (forceLayout || !isMountedCorrectly || ps.rowMode !== mode || ps.inlineDensity !== density || ps.layoutSig !== sig) {
      ps.rowMode = mode;
      ps.inlineDensity = density;
      ps.layoutSig = sig;
      clearStaleRowModes(inputBox, row, pill);
      row.setAttribute('data-ag-row-mode', mode);
      pill.setAttribute('data-ag-row-mode', mode);
      if (mode === 'middle' && density === 'snug') {
        pill.setAttribute('data-ag-inline-density', 'snug');
      } else if (pill.hasAttribute('data-ag-inline-density')) {
        pill.removeAttribute('data-ag-inline-density');
      }
      if (mode === 'middle') {
        if (pill.parentElement !== leftGroup) {
          leftGroup.appendChild(pill);
        }
      } else if (row.parentElement) {
        if (pill.parentElement !== row.parentElement || row.nextElementSibling !== pill) {
          row.parentElement.insertBefore(pill, row.nextSibling);
        }
      }
    }

    if (ps.roObserved !== inputBox && typeof ResizeObserver !== 'undefined') {
      if (ps.roRaf && typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(ps.roRaf); } catch (e) {}
        ps.roRaf = 0;
      }
      if (ps.ro) {
        try { ps.ro.disconnect(); } catch (e) {}
      }
      ps.roObserved = inputBox;
      ps.ro = new ResizeObserver(() => {
        if (ps.roRaf) return;
        const runLayout = () => {
          ps.roRaf = 0;
          const curPane = getPaneByKey(paneKey);
          if (!curPane) return;
          ensureMetricsPillForPane(curPane, false, false);
          const tt = document.getElementById('ag-live-metrics-tooltip');
          const p = document.getElementById(pillId);
          if (tt && p && tt.getAttribute('data-visible') === '1' && telUiState.bottomOwnerPane === paneKey) {
            positionMetricsTooltip(telGetBottomAnchorEl(paneKey, telUiState.bottomActiveCard) || p, tt, curPane.inputBox);
          }
        };
        if (typeof requestAnimationFrame === 'function') {
          ps.roRaf = requestAnimationFrame(runLayout);
        } else {
          runLayout();
        }
      });
      try { ps.ro.observe(inputBox); } catch (e) {}
    }

    return pill;
  }

  function disposePaneLiveContextSub(ps) {
    if (!ps) return;
    if (ps.ctxRaf && typeof cancelAnimationFrame === 'function') {
      try { cancelAnimationFrame(ps.ctxRaf); } catch (e) {}
      ps.ctxRaf = 0;
    }
    if (ps.ctxUnsub) {
      try {
        if (typeof ps.ctxUnsub === 'function') ps.ctxUnsub();
        else if (typeof ps.ctxUnsub.dispose === 'function') ps.ctxUnsub.dispose();
      } catch (e) {}
      ps.ctxUnsub = null;
    }
    ps.ctxProvider = null;
    ps.ctxSig = '';
    ps.ctxRawUsageRef = null;
    ps.ctxStepsLen = -1;
    ps.ctxLastStepRef = null;
  }

  function ensurePaneLiveContextSubscription(pane, ps) {
    if (!pane || !ps || !pane.cid || typeof findLiveAgentStateProvider !== 'function') {
      disposePaneLiveContextSub(ps);
      return;
    }
    const asp = findLiveAgentStateProvider(pane.cid, pane.inputBox);
    if (!asp || typeof asp.onDidChange !== 'function') {
      if (ps.ctxProvider) disposePaneLiveContextSub(ps);
      return;
    }
    if (ps.ctxProvider === asp) return;
    disposePaneLiveContextSub(ps);
    ps.ctxProvider = asp;
    try {
      const initState = asp.getState();
      const initSteps = initState && initState.trajectorySlice && Array.isArray(initState.trajectorySlice.stepsInSlice)
        ? initState.trajectorySlice.stepsInSlice
        : null;
      ps.ctxRawUsageRef = initState ? initState.contextWindowUsage || null : null;
      ps.ctxStepsLen = initSteps ? initSteps.length : 0;
      ps.ctxLastStepRef = initSteps && initSteps.length > 0 ? initSteps[initSteps.length - 1] : null;
      const initialCtx = typeof parseLiveContextWindowUsage === 'function' ? parseLiveContextWindowUsage(initState) : null;
      ps.ctxSig = telLiveContextSig(initialCtx);
      const paneKey = pane.key;
      const paneCid = pane.cid;
      ps.ctxUnsub = asp.onDidChange(() => {
        try {
          if (typeof document !== 'undefined' && document.hidden) return;
          if (ps.cid !== paneCid || ps.ctxProvider !== asp) return;
          const st = asp.getState();
          const rawUsage = st ? st.contextWindowUsage || null : null;
          const stepsInSlice = st && st.trajectorySlice && Array.isArray(st.trajectorySlice.stepsInSlice)
            ? st.trajectorySlice.stepsInSlice
            : null;
          const stepsLen = stepsInSlice ? stepsInSlice.length : 0;
          const lastStep = stepsLen > 0 ? stepsInSlice[stepsLen - 1] : null;
          if (rawUsage === ps.ctxRawUsageRef && stepsLen === ps.ctxStepsLen && lastStep === ps.ctxLastStepRef) {
            return;
          }
          ps.ctxRawUsageRef = rawUsage;
          ps.ctxStepsLen = stepsLen;
          ps.ctxLastStepRef = lastStep;
          const nextCtx = typeof parseLiveContextWindowUsage === 'function' ? parseLiveContextWindowUsage(st) : null;
          const nextSig = telLiveContextSig(nextCtx);
          if (nextSig === ps.ctxSig) return;
          ps.ctxSig = nextSig;
          if (ps.ctxRaf) return;
          const flush = () => {
            ps.ctxRaf = 0;
            if (typeof document !== 'undefined' && document.hidden) return;
            const curPane = getPaneByKey(paneKey);
            if (!curPane || curPane.cid !== paneCid || ps.ctxProvider !== asp) return;
            const latestState = asp.getState();
            const latestCtx =
              typeof parseLiveContextWindowUsage === 'function' ? parseLiveContextWindowUsage(latestState) : null;
            ps.ctxSig = telLiveContextSig(latestCtx);
            const pill = document.getElementById(curPane.pillId);
            if (pill) {
              const liveData = telGetSnapshotForCid(paneCid, curPane, latestCtx);
              const changed = syncPillStatuslineContent(pill, liveData, curPane.inputBox, ps.lastSnap);
              if (changed) ensureMetricsPillForPane(curPane, false, false);
            }
            const tt = document.getElementById('ag-live-metrics-tooltip');
            if (tt && tt.getAttribute('data-visible') === '1' && telUiState.bottomOwnerPane === paneKey && telUiState.bottomActiveCard === 'context') {
              hydrateTooltipForPane(paneKey, 'context', telUiState.bottomPinned);
              if (pill) positionMetricsTooltip(telGetBottomAnchorEl(paneKey, 'context') || pill, tt, curPane.inputBox);
            }
          };
          if (typeof requestAnimationFrame === 'function') {
            ps.ctxRaf = requestAnimationFrame(flush);
          } else {
            flush();
          }
        } catch (e) {}
      });
    } catch (e) {
      disposePaneLiveContextSub(ps);
    }
  }

  function pruneStalePills(activePanes) {
    const activeKeys = new Set(activePanes.map((p) => p.key));
    for (const [k, pid] of [
      ['main', 'ag-live-metrics-pill'],
      ['side', 'ag-side-metrics-pill']
    ]) {
      if (activeKeys.has(k) && telIsBottomBarEnabled()) continue;
      const stale = document.getElementById(pid);
      if (stale) stale.remove();
      const ps = paneStates[k];
      if (ps) {
        disposePaneLiveContextSub(ps);
        if (ps.roRaf && typeof cancelAnimationFrame === 'function') {
          try { cancelAnimationFrame(ps.roRaf); } catch (e) {}
          ps.roRaf = 0;
        }
        if (ps.ro) {
          try { ps.ro.disconnect(); } catch (e) {}
          ps.ro = null;
          ps.roObserved = null;
        }
        if (!activeKeys.has(k)) {
          ps.cid = '';
          ps.lastSnap = null;
          ps.lastIsExecuting = undefined;
          ps.inputBox = null;
          ps.container = null;
        }
        ps.layoutSig = '';
        ps.rowMode = '';
        ps.inlineDensity = '';
      }
      if (telUiState.bottomOwnerPane === k) {
        telHideBottomTooltip(false);
      }
    }
  }

  function ensureMetricsPill(forceLayout = false, resetHysteresis = false) {
    if (!telIsBottomBarEnabled()) {
      pruneStalePills([]);
      return null;
    }
    const panes = discoverConversationPanes();
    pruneStalePills(panes);
    let mainPill = null;
    for (let i = 0; i < panes.length; i++) {
      const pill = ensureMetricsPillForPane(panes[i], forceLayout, resetHysteresis);
      if (panes[i].key === 'main') mainPill = pill;
    }
    return mainPill;
  }

  function applyPendingWaitVisualsForPane(pane, now) {
    const { key: paneKey, pillId, inputBox, container, cid: curCid } = pane;
    const domSynced = pane.domSynced !== false;
    const syncedBox = domSynced ? inputBox : null;
    const syncedContainer = domSynced ? container : null;
    const ps = getOrCreatePaneState(paneKey);
    const m = (curCid && metricsByCid[curCid]) || null;
    const st = m && m.status ? m.status : null;
    const live =
      typeof readLiveCascadeRuntimeState === 'function'
        ? readLiveCascadeRuntimeState(curCid, syncedBox, syncedContainer)
        : null;

    if (ps.cid !== curCid) {
      ps.cid = curCid;
      ps.lastSnap = null;
      ps.lastIsExecuting = undefined;
      ps.unconnStartMs = 0;
      ps.waitStartMs = 0;
      ps.pendingKind = 'idle';
      ps.lastSteps = 0;
      ps.lastGens = 0;
      ps.lastStreamLen = 0;
    }

    const isUnconnNow = Boolean(
      curCid && live && live.matched && live.hasProvider && Number(live.aspStatus) === 0 && !live.hasTrajectory
    );
    if (isUnconnNow) {
      if (!ps.unconnStartMs) ps.unconnStartMs = now;
    } else {
      ps.unconnStartMs = 0;
    }
    const unconnSec = ps.unconnStartMs ? Math.max(0, Math.floor((now - ps.unconnStartMs) / 1000)) : 0;

    const stKind = st && st.pendingKind ? String(st.pendingKind) : 'idle';
    const stSteps = st && typeof st.totalSteps === 'number' ? st.totalSteps : 0;
    const stGens = st && typeof st.totalGenerations === 'number' ? st.totalGenerations : 0;
    const curStreamLen =
      typeof readActiveStreamProgressLen === 'function' ? readActiveStreamProgressLen(container) : 0;

    const activeProbe = Boolean(
      stKind !== 'idle' ||
        (live &&
          live.matched &&
          (live.stopBtnActive ||
            (live.hasProvider &&
              (Number(live.effRunStatus) === 2 ||
                Number(live.effRunStatus) === 3 ||
                Number(live.effRunStatus) === 4 ||
                live.hasBackgroundWork ||
                live.hasActiveBackgroundTasks ||
                live.hasRunningSubagents ||
                Number(live.activeBgTaskCount || 0) > 0 ||
                live.execCase === 'modelRequest'))))
    );

    if (activeProbe) {
      const progressed =
        stSteps > ps.lastSteps ||
        stGens > ps.lastGens ||
        curStreamLen > ps.lastStreamLen + 1;
      if (!ps.waitStartMs || ps.pendingKind !== stKind || progressed) {
        ps.waitStartMs = now;
      }
      ps.pendingKind = stKind;
      ps.lastSteps = Math.max(ps.lastSteps, stSteps);
      ps.lastGens = Math.max(ps.lastGens, stGens);
      ps.lastStreamLen = Math.max(ps.lastStreamLen, curStreamLen);
    } else {
      ps.waitStartMs = 0;
      ps.pendingKind = 'idle';
      ps.lastSteps = stSteps;
      ps.lastGens = stGens;
      ps.lastStreamLen = curStreamLen;
    }

    const waitSec = ps.waitStartMs ? Math.max(0, Math.floor((now - ps.waitStartMs) / 1000)) : 0;
    const snap = computeStatusSnapshot({
      now,
      st,
      live,
      waitSec,
      unconnSec,
      lastHb: window.__ag_last_daemon_hb || 0,
      visibleSince: window.__ag_visible_since || 0,
      documentHidden: Boolean(document.hidden),
      navigatorOnline: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
      hasConversation: Boolean(curCid),
      curModel: syncedBox && typeof getSelectedModelLabel === 'function' ? getSelectedModelLabel(syncedBox) : (m && m.session && m.session.model) || ''
    });
    ps.inputBox = inputBox;
    ps.container = container;
    ps.lastSnap = snap;
    const executionChanged = ps.lastIsExecuting !== snap.isExecuting;
    ps.lastIsExecuting = snap.isExecuting;
    if (executionChanged && telIsTurnMetricsEnabled()) renderTurnMetrics();

    if (!telIsBottomBarEnabled()) return snap;

    const routeVisible =
      isMetricsRouteActive(pane) || snap.visualState === 'error' || snap.visualState === 'slow' || snap.isExecuting;

    let pill = document.getElementById(pillId);
    if (routeVisible && !pill) {
      pill = ensureMetricsPillForPane(pane, false, false);
    }

    if (pill) {
      const liveCtx = live && live.matched && live.contextWindowUsage ? live.contextWindowUsage : undefined;
      const paneData = telGetSnapshotForCid(curCid, pane, liveCtx);
      const hasInlineData = Boolean((m && m.hasData) || (paneData && paneData.hasData));
      const showPill = Boolean(hasInlineData || routeVisible);
      const nextDisplay = showPill ? 'inline-flex' : 'none';
      const displayChanged = pill.style.display !== nextDisplay;
      pill.style.display = nextDisplay;

      const contentChanged = showPill ? syncPillStatuslineContent(pill, paneData, syncedBox, snap) : false;
      if ((contentChanged || displayChanged) && showPill) {
        ensureMetricsPillForPane(pane, false, false);
      }
    }
    ensurePaneLiveContextSubscription(pane, ps);

    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (tt && tt.getAttribute('data-visible') === '1' && telUiState.bottomOwnerPane === paneKey && telUiState.bottomActiveCard) {
      hydrateTooltipForPane(paneKey, telUiState.bottomActiveCard, telUiState.bottomPinned);
      if (pill) positionMetricsTooltip(telGetBottomAnchorEl(paneKey, telUiState.bottomActiveCard) || pill, tt, inputBox);
    }

    return snap;
  }

  function telTickLiveCountdowns() {
    const nowMs = Date.now();
    try {
      document.querySelectorAll('[data-ag-reset-at]').forEach((el) => {
        const raw = el.getAttribute('data-ag-reset-at');
        if (!raw) return;
        const ts = Number(raw);
        if (Number.isFinite(ts) && ts > 0) {
          const next = telFmtCountdownMs(ts - nowMs);
          if (el.textContent !== next) el.textContent = next;
        }
      });
    } catch (e) {}
  }

  function applyPendingWaitVisuals() {
    if (!telIsMetricsEnabled()) return null;
    const now = Date.now();
    telTickLiveCountdowns();
    if (telIsTopbarEnabled()) {
      telEnsureTopbarCapsules();
    }
    const panes = discoverConversationPanes();
    pruneStalePills(panes);
    let mainSnap = null;
    for (let i = 0; i < panes.length; i++) {
      const snap = applyPendingWaitVisualsForPane(panes[i], now);
      if (panes[i].key === 'main') mainSnap = snap;
    }
    return mainSnap;
  }

  window.__ag_refresh_wait_ui = applyPendingWaitVisuals;

  // ============================================================================
  // Per-Turn Trailing Badges (.ag-turn-metrics) — agy-context-dashboard口径
  // Format: 模型名 · ∿ 145.1 tok/s · ⛁ 589.5K tok · [缓存 83.8%] · 16步
  // ============================================================================
  function extractToolbarStepMeta(tb) {
    try {
      const domCidEl = tb.closest ? tb.closest('[data-cascade-id]') : null;
      const domCid = domCidEl ? String(domCidEl.getAttribute('data-cascade-id') || '').trim() : '';

      const fk = Object.keys(tb).find(
        (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
      );
      if (!fk) return null;
      let f = tb[fk];
      let nrcProps = null;
      let iEcProps = null;
      let sliceProps = null;
      for (let i = 0; i < 20 && f; i++) {
        const p = f.memoizedProps;
        if (p) {
          if (!nrcProps && Array.isArray(p.steps) && 'showThumbsUpDown' in p) nrcProps = p;
          if (!iEcProps && p.cascadeId && Array.isArray(p.trajectorySteps) && typeof p.trajectoryLength === 'number') {
            iEcProps = p;
          }
          if (!sliceProps && p.trajectorySlice && Array.isArray(p.trajectorySlice.stepsInSlice)) {
            sliceProps = p;
          }
        }
        if (nrcProps && (iEcProps || sliceProps)) break;
        f = f.return;
      }
      if (!nrcProps) return null;

      const tSteps = iEcProps
        ? iEcProps.trajectorySteps
        : sliceProps && sliceProps.trajectorySlice
        ? sliceProps.trajectorySlice.stepsInSlice
        : [];
      const base = iEcProps
        ? iEcProps.trajectoryLength - tSteps.length
        : sliceProps && sliceProps.trajectorySlice && typeof sliceProps.trajectorySlice.totalStepsLength === 'number'
        ? sliceProps.trajectorySlice.totalStepsLength - tSteps.length
        : 0;

      let maxStep = -1;
      let maxMeta = -1;
      for (let i = 0; i < nrcProps.steps.length; i++) {
        const s = nrcProps.steps[i];
        if (!s) continue;
        const srcInfo = s.metadata && s.metadata.sourceTrajectoryStepInfo;
        let si = srcInfo && typeof srcInfo.stepIndex === 'number' ? srcInfo.stepIndex : -1;
        if (si < 0 && tSteps.length > 0) {
          const pos = tSteps.indexOf(s);
          if (pos >= 0) si = base + pos;
        }
        if (si > maxStep) maxStep = si;
        if (srcInfo && typeof srcInfo.metadataIndex === 'number' && srcInfo.metadataIndex > maxMeta) {
          maxMeta = srcInfo.metadataIndex;
        }
      }
      const fiberCid = iEcProps && iEcProps.cascadeId ? String(iEcProps.cascadeId).trim() : '';
      const resolvedCid = isSupportedCascadeId(domCid) ? domCid : fiberCid;
      if (!resolvedCid && maxStep < 0 && maxMeta < 0) return null;
      return {
        cascadeId: resolvedCid,
        maxStep,
        maxMeta
      };
    } catch {
      return null;
    }
  }

  function matchTurnForToolbar(turns, meta) {
    if (!turns || turns.length === 0 || !meta) return null;
    if (meta.maxStep >= 0) {
      for (let i = 0; i < turns.length; i++) {
        const t = turns[i];
        if (meta.maxStep >= t.startStepIdx && (t.endStepIdx < 0 || meta.maxStep <= t.endStepIdx)) {
          return t;
        }
      }
    }
    if (meta.maxMeta >= 0) {
      for (let i = 0; i < turns.length; i++) {
        const t = turns[i];
        if (meta.maxMeta >= t.minGenIdx && meta.maxMeta <= t.maxGenIdx) {
          return t;
        }
      }
    }
    return null;
  }

  function formatTurnBadgeData(t) {
    if (!t || typeof t !== 'object') return { html: '', tooltipHtml: '' };
    const parts = [];
    if (t.model) {
      parts.push('<span class="ag-turn-model">' + escapeStatusHtml(t.model) + '</span>');
    }

    const decodeTps = typeof t.decodeTps === 'number' && Number.isFinite(t.decodeTps) && t.decodeTps > 0 ? t.decodeTps : null;
    const e2eTps = typeof t.e2eTps === 'number' && Number.isFinite(t.e2eTps) && t.e2eTps > 0 ? t.e2eTps : null;
    const displayTps = e2eTps !== null ? e2eTps : decodeTps;
    if (displayTps !== null) {
      parts.push('<span class="ag-turn-speed">∿ ' + escapeStatusHtml(displayTps.toFixed(1)) + ' tok/s</span>');
    }

    const totalTok = telIsFiniteNonNeg(t.totalTokens) && t.totalTokens > 0 ? t.totalTokens : null;
    if (totalTok !== null) {
      parts.push('<span class="ag-turn-tokens">⛁ ' + escapeStatusHtml(telFmtCompactTok1(totalTok)) + ' tok</span>');
    }

    const cacheHit = typeof t.cacheHitRate === 'number' && Number.isFinite(t.cacheHitRate) ? t.cacheHitRate : null;
    const hasPromptTokens = Boolean(
      (telIsFiniteNonNeg(t.cacheRead) && t.cacheRead > 0) ||
      (telIsFiniteNonNeg(t.uncachedInput) && t.uncachedInput > 0) ||
      (telIsFiniteNonNeg(t.cacheWrite) && t.cacheWrite > 0)
    );
    if (cacheHit !== null && hasPromptTokens) {
      parts.push('<span class="ag-turn-cache-pill">缓存 ' + escapeStatusHtml(telFmtPct(cacheHit, 1)) + '</span>');
    }

    const stepCount = telIsFiniteNonNeg(t.stepCount) && t.stepCount > 0 ? Math.round(t.stepCount) : null;
    if (stepCount !== null) {
      parts.push('<span class="ag-turn-steps">' + escapeStatusHtml(String(stepCount)) + '步</span>');
    }

    const html = parts.join('<span class="ag-sep"> · </span>');

    // Hover detail card rows (using unified >=75% warn / >=90% crit threshold)
    const rows = [];
    const ctxUsed = telIsFiniteNonNeg(t.contextUsed) && t.contextUsed > 0 ? t.contextUsed : null;
    const ctxLimit = telIsFiniteNonNeg(t.contextLimit) && t.contextLimit > 0 ? t.contextLimit : null;
    const ctxPct = typeof t.contextPct === 'number' && Number.isFinite(t.contextPct) ? t.contextPct : null;
    if (ctxUsed !== null) {
      const ctxLvl = telContextLevel(ctxPct, t.contextLevel);
      const ctxCls = ctxLvl === 'critical' ? 'ag-tmt-ctx-crit' : ctxLvl === 'warning' ? 'ag-tmt-ctx-warn' : '';
      const ctxVal =
        '<span class="ag-tmt-nowrap">' +
        escapeStatusHtml(telFmtExactNum(ctxUsed)) +
        (ctxLimit !== null ? ' / ' + escapeStatusHtml(telFmtCompactTok1(ctxLimit)) : '') +
        (ctxPct !== null
          ? ' <span class="' + ctxCls + '">(' + escapeStatusHtml(telFmtPct(ctxPct, 1)) + ')</span>'
          : '') +
        '</span>';
      rows.push('<div class="ag-tmt-row"><span class="ag-tmt-lbl">当前上下文</span><span class="ag-tmt-val">' + ctxVal + '</span></div>');
    }

    if (displayTps !== null || (telIsFiniteNonNeg(t.totalDurationMs) && t.totalDurationMs > 0)) {
      const segs = [];
      if (displayTps !== null) {
        segs.push(
          '<span class="ag-tmt-nowrap">' +
            escapeStatusHtml(displayTps.toFixed(1)) +
            ' tok/s' +
            (e2eTps !== null && decodeTps !== null
              ? ' <span class="ag-tmt-sub">(纯吐字 ' + escapeStatusHtml(decodeTps.toFixed(1)) + ' tok/s)</span>'
              : '') +
            '</span>'
        );
      }
      if (telIsFiniteNonNeg(t.ttftMs) && t.ttftMs > 0) {
        segs.push(
          '<span class="ag-tmt-nowrap">' +
            (telIsZhUi() ? '首字延迟 ' : 'TTFT ') +
            escapeStatusHtml(telFmtMs(t.ttftMs)) +
            '</span>'
        );
      }
      if (telIsFiniteNonNeg(t.streamDurationMs) && telIsFiniteNonNeg(t.totalDurationMs) && (t.streamDurationMs > 0 || t.totalDurationMs > 0)) {
        segs.push(
          '<span class="ag-tmt-nowrap">流式 ' +
            escapeStatusHtml(telFmtMs(t.streamDurationMs)) +
            ' / 总计 ' +
            escapeStatusHtml(telFmtMs(t.totalDurationMs)) +
            '</span>'
        );
      }
      rows.push('<div class="ag-tmt-row"><span class="ag-tmt-lbl">速度与耗时</span><span class="ag-tmt-val">' + segs.join(' · ') + '</span></div>');
    }

    if (totalTok !== null || hasPromptTokens) {
      const tokParts = [];
      if (telIsFiniteNonNeg(t.cacheRead) && t.cacheRead > 0) {
        tokParts.push('<span class="ag-tmt-nowrap">读缓存 ' + escapeStatusHtml(telFmtExactNum(t.cacheRead)) + '</span>');
      }
      if (telIsFiniteNonNeg(t.uncachedInput) && t.uncachedInput > 0) {
        tokParts.push('<span class="ag-tmt-nowrap">新增 ' + escapeStatusHtml(telFmtExactNum(t.uncachedInput)) + '</span>');
      }
      if (telIsFiniteNonNeg(t.cacheWrite) && t.cacheWrite > 0) {
        tokParts.push('<span class="ag-tmt-nowrap">写缓存 ' + escapeStatusHtml(telFmtExactNum(t.cacheWrite)) + '</span>');
      }
      const hitSuffix =
        cacheHit !== null ? ' <span class="ag-tmt-nowrap ag-tmt-sub">(命中 ' + escapeStatusHtml(telFmtPct(cacheHit, 1)) + ')</span>' : '';
      const totalPrefix = totalTok !== null ? '<span class="ag-tmt-nowrap">' + escapeStatusHtml(telFmtExactNum(totalTok)) + '</span>' : '';
      const detail = tokParts.length > 0 ? (totalPrefix ? totalPrefix + ' · ' : '') + tokParts.join(' + ') + hitSuffix : totalPrefix;
      if (detail) {
        rows.push('<div class="ag-tmt-row"><span class="ag-tmt-lbl">本轮 Token</span><span class="ag-tmt-val">' + detail + '</span></div>');
      }
    }

    if (telIsFiniteNonNeg(t.output) && t.output > 0) {
      const think = telIsFiniteNonNeg(t.thinking) ? t.thinking : 0;
      const resp = telIsFiniteNonNeg(t.response) ? t.response : Math.max(0, t.output - think);
      const outVal =
        '<span class="ag-tmt-nowrap">' +
        escapeStatusHtml(telFmtExactNum(t.output)) +
        '</span> <span class="ag-tmt-nowrap ag-tmt-sub">(思考 ' +
        escapeStatusHtml(telFmtExactNum(think)) +
        ' + 正文/工具 ' +
        escapeStatusHtml(telFmtExactNum(resp)) +
        ')</span>';
      rows.push('<div class="ag-tmt-row"><span class="ag-tmt-lbl">本轮输出</span><span class="ag-tmt-val">' + outVal + '</span></div>');
    }

    const hdrHtml =
      t.model || stepCount !== null
        ? '<div class="ag-tmt-hdr"><span class="ag-tmt-model">' +
          escapeStatusHtml(t.model || '当前轮次') +
          '</span>' +
          (stepCount !== null ? '<span class="ag-tmt-chip">' + escapeStatusHtml(String(stepCount)) + ' 步</span>' : '') +
          '</div>'
        : '';
    const tooltipHtml = hdrHtml || rows.length > 0 ? hdrHtml + '<div class="ag-tmt-grid">' + rows.join('') + '</div>' : '';
    return { html, tooltipHtml };
  }

  let activeTurnBadgeEl = null;

  function clearTurnTooltipTimers() {
    if (window.__ag_turn_tt_show_timer) {
      clearTimeout(window.__ag_turn_tt_show_timer);
      window.__ag_turn_tt_show_timer = null;
    }
    if (window.__ag_turn_tt_hide_timer) {
      clearTimeout(window.__ag_turn_tt_hide_timer);
      window.__ag_turn_tt_hide_timer = null;
    }
  }

  function hideTurnMetricsTooltip(immediate = false) {
    if (window.__ag_turn_tt_show_timer) {
      clearTimeout(window.__ag_turn_tt_show_timer);
      window.__ag_turn_tt_show_timer = null;
    }
    const doHide = () => {
      window.__ag_turn_tt_hide_timer = null;
      activeTurnBadgeEl = null;
      const tt = document.getElementById('ag-turn-metrics-tooltip');
      if (tt) tt.removeAttribute('data-visible');
    };
    if (immediate) {
      if (window.__ag_turn_tt_hide_timer) {
        clearTimeout(window.__ag_turn_tt_hide_timer);
        window.__ag_turn_tt_hide_timer = null;
      }
      doHide();
      return;
    }
    if (window.__ag_turn_tt_hide_timer) clearTimeout(window.__ag_turn_tt_hide_timer);
    window.__ag_turn_tt_hide_timer = setTimeout(doHide, 110);
  }

  function ensureTurnMetricsTooltipEl() {
    let tt = document.getElementById('ag-turn-metrics-tooltip');
    if (!tt && document.body) {
      tt = document.createElement('div');
      tt.id = 'ag-turn-metrics-tooltip';
      tt.className = 'ag-telemetry-card ag-turn-tooltip notranslate';
      tt.setAttribute('translate', 'no');
      tt.setAttribute('data-ag-i18n-ignore', '1');
      document.body.appendChild(tt);
      tt.addEventListener('mouseenter', () => {
        if (window.__ag_turn_tt_hide_timer) {
          clearTimeout(window.__ag_turn_tt_hide_timer);
          window.__ag_turn_tt_hide_timer = null;
        }
      });
      tt.addEventListener('mouseleave', () => {
        hideTurnMetricsTooltip(false);
      });
    }
    return tt;
  }

  function positionTurnMetricsTooltip(badge, tt) {
    if (!badge || !tt) return;
    try {
      const rect = badge.getBoundingClientRect();
      const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      tt.style.left = '12px';
      const ttRect = tt.getBoundingClientRect();
      const ttW = tt.offsetWidth || ttRect.width || 320;
      const ttH = tt.offsetHeight || ttRect.height || 130;

      const preferAbove = rect.top >= ttH + 16 || rect.top >= vh - rect.bottom;
      const left = Math.max(12, Math.min(Math.round(rect.left), vw - ttW - 12));
      if (preferAbove) {
        const top = Math.max(12, Math.round(rect.top - ttH - 8));
        tt.setAttribute('data-placement', 'above');
        tt.style.top = top + 'px';
      } else {
        const top = Math.min(vh - ttH - 12, Math.round(rect.bottom + 8));
        tt.setAttribute('data-placement', 'below');
        tt.style.top = Math.max(12, top) + 'px';
      }
      tt.style.left = left + 'px';
    } catch (e) {}
  }

  function scheduleShowTurnMetricsTooltip(badge) {
    if (!badge || !badge.__agTurnTtHtml) return;
    if (window.__ag_turn_tt_hide_timer) {
      clearTimeout(window.__ag_turn_tt_hide_timer);
      window.__ag_turn_tt_hide_timer = null;
    }
    if (activeTurnBadgeEl === badge) {
      const existingTt = document.getElementById('ag-turn-metrics-tooltip');
      if (existingTt && existingTt.getAttribute('data-visible') === '1') return;
    }
    if (window.__ag_turn_tt_show_timer) clearTimeout(window.__ag_turn_tt_show_timer);
    window.__ag_turn_tt_show_timer = setTimeout(() => {
      window.__ag_turn_tt_show_timer = null;
      if (!badge.isConnected || !badge.__agTurnTtHtml) return;
      const tt = ensureTurnMetricsTooltipEl();
      if (!tt) return;
      activeTurnBadgeEl = badge;
      if (tt.getAttribute('data-ag-turn-tt-raw') !== badge.__agTurnTtHtml) {
        tt.setAttribute('data-ag-turn-tt-raw', badge.__agTurnTtHtml);
        tt.innerHTML = badge.__agTurnTtHtml;
      }
      positionTurnMetricsTooltip(badge, tt);
      tt.setAttribute('data-visible', '1');
    }, 80);
  }

  function isConversationExecutingForTurnMetrics(cid, payload) {
    const ps = [paneStates.main, paneStates.side].find(p => p?.cid === cid && p.lastSnap);
    const live = typeof readLiveCascadeRuntimeState === 'function'
      ? readLiveCascadeRuntimeState(cid, ps?.inputBox, ps?.container)
      : null;
    const liveRunning = Boolean(live?.matched && (live.hasBackgroundWork || live.stopBtnActive ||
      [2, 3, 4].includes(Number(live.effRunStatus)) || live.execCase === 'modelRequest'));
    if (ps) return Boolean(ps.lastSnap.isExecuting || liveRunning);
    if (liveRunning) return true;
    if (live?.matched && live.hasProvider && live.hasTrajectory && Number(live.effRunStatus) === 1) return false;
    return Boolean(payload?.session?.status === 'running' ||
      (payload?.status?.pendingKind && payload.status.pendingKind !== 'idle') ||
      window.__ag_po_runtime_state?.prevRun?.[cid] === 'running');
  }

  function renderTurnMetrics(optionalPayload, optionalCid) {
    try {
      if (optionalPayload && typeof optionalPayload === 'object') {
        const pCid = optionalCid || optionalPayload.cid || optionalPayload.cascadeId || '';
        if (pCid) storeMetricsPayload(pCid, optionalPayload);
      }
      const toolbars = document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]');
      if (!toolbars || toolbars.length === 0) return;

      const matches = new Map();
      const winners = new Map();
      for (const tb of toolbars) {
        const meta = extractToolbarStepMeta(tb);
        const cid = meta?.cascadeId;
        const payload = cid ? metricsByCid[cid] : null;
        const turns = payload?.hasData && Array.isArray(payload.turns) ? payload.turns : [];
        const turn = matchTurnForToolbar(turns, meta);
        if (!turn) continue;
        const key = JSON.stringify([cid, turn.turnIndex]);
        const match = { meta, cid, payload, turns, turn, key };
        matches.set(tb, match);
        if (!winners.has(key) || meta.maxStep >= winners.get(key).meta.maxStep) {
          winners.set(key, match);
        }
      }
      for (let i = 0; i < toolbars.length; i++) {
        const tb = toolbars[i];
        tb.querySelectorAll(':scope > button > .ag-turn-metrics').forEach((el) => el.remove());
        const directDivs = tb.querySelectorAll(':scope > div');
        const row = (directDivs.length > 0 ? directDivs[directDivs.length - 1] : null) || tb.lastElementChild;
        if (!row) continue;
        let badge = row.querySelector(':scope > .ag-turn-metrics');
        if (!telIsTurnMetricsEnabled()) {
          if (badge) badge.remove();
          if (row.hasAttribute('data-ag-turn-row')) row.removeAttribute('data-ag-turn-row');
          continue;
        }
        if (row.getAttribute('data-ag-turn-row') !== '1') {
          row.setAttribute('data-ag-turn-row', '1');
        }
        const match = matches.get(tb);
        if (!match || winners.get(match.key) !== match ||
            (match.turn === match.turns[match.turns.length - 1] && match.turn.endStepIdx < 0 &&
              isConversationExecutingForTurnMetrics(match.cid, match.payload))) {
          if (badge) badge.remove();
          continue;
        }
        const { turn } = match;
        const { html, tooltipHtml } = formatTurnBadgeData(turn);
        if (!html) {
          if (badge) badge.remove();
          continue;
        }
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'ag-turn-metrics notranslate';
          badge.setAttribute('translate', 'no');
          badge.setAttribute('data-ag-i18n-ignore', '1');
          badge.setAttribute('data-ag-turn-metrics', '1');
          row.prepend(badge);
        } else if (row.firstElementChild !== badge) {
          row.prepend(badge);
        }
        if (badge.getAttribute('data-ag-turn-html') !== html) {
          badge.setAttribute('data-ag-turn-html', html);
          badge.innerHTML = html;
        }
        if (badge.hasAttribute('title')) badge.removeAttribute('title');
        badge.__agTurnTtHtml = tooltipHtml;
        if (activeTurnBadgeEl === badge) {
          const tt = document.getElementById('ag-turn-metrics-tooltip');
          if (tt && tt.getAttribute('data-visible') === '1' && tt.getAttribute('data-ag-turn-tt-raw') !== tooltipHtml) {
            tt.setAttribute('data-ag-turn-tt-raw', tooltipHtml);
            tt.innerHTML = tooltipHtml;
            positionTurnMetricsTooltip(badge, tt);
          }
        }
      }
    } catch (e) {}
  }

  function ensureTurnMetricsObserver() {
    if (!telIsMetricsEnabled() || !document.body || typeof MutationObserver === 'undefined') return;
    if (window.__ag_turn_metrics_observer) return;
    const scheduleSync = (withPaneCheck) => {
      if (withPaneCheck) window.__ag_turn_sync_needs_pane = true;
      if (window.__ag_turn_sync_raf) return;
      window.__ag_turn_sync_raf = requestAnimationFrame(() => {
        window.__ag_turn_sync_raf = null;
        const needPane = Boolean(window.__ag_turn_sync_needs_pane);
        window.__ag_turn_sync_needs_pane = false;
        if (needPane) {
          checkRouteAndMountMetrics();
        } else {
          renderTurnMetrics();
        }
      });
    };
    window.__ag_turn_metrics_observer = new MutationObserver((mutations) => {
      let hitToolbar = false;
      let hitPane = false;
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (m.type === 'attributes') {
          if (
            m.attributeName === 'data-cascade-id' ||
            m.attributeName === 'data-quotable-pane-cascade-id' ||
            m.attributeName === 'data-tiling-pane' ||
            m.attributeName === 'data-edge-right' ||
            m.attributeName === 'data-selected'
          ) {
            hitPane = true;
            break;
          }
          continue;
        }
        const checkList = (nodes) => {
          if (!nodes || nodes.length === 0) return;
          for (let j = 0; j < nodes.length; j++) {
            const n = nodes[j];
            if (n.nodeType !== 1) continue;
            const tid = n.getAttribute ? n.getAttribute('data-testid') || '' : '';
            const cls = typeof n.className === 'string' ? n.className : '';
            if (
              n.id === SELECTORS.inputBoxId ||
              cls.includes('@container/titlebar') ||
              tid === 'side-question-tab-content' ||
              tid === 'side-question-tab-composer' ||
              tid === 'side-question-tab-conversation' ||
              tid === 'fg-stage-exit-split-button' ||
              tid === 'rc-status-pill' ||
              tid === 'titlebar-service-announcement-slot' ||
              (n.querySelector &&
                n.querySelector(
                  '[data-testid="side-question-tab-content"], [id="' +
                    SELECTORS.inputBoxId +
                    '"], [class*="@container/titlebar"], [data-testid="fg-stage-exit-split-button"], [data-testid="rc-status-pill"], [data-testid="titlebar-service-announcement-slot"]'
                ))
            ) {
              hitPane = true;
              return;
            }
            if (
              tid === 'cascade-system-message-toolbar' ||
              (n.querySelector && n.querySelector('[data-testid="cascade-system-message-toolbar"]'))
            ) {
              hitToolbar = true;
            }
          }
        };
        checkList(m.addedNodes);
        if (!hitPane) checkList(m.removedNodes);
        if (hitPane) break;
      }
      if (hitPane) {
        scheduleSync(true);
      } else if (hitToolbar) {
        scheduleSync(false);
      }
    });
    try {
      window.__ag_turn_metrics_observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          'data-cascade-id',
          'data-quotable-pane-cascade-id',
          'data-tiling-pane',
          'data-edge-right',
          'data-selected'
        ]
      });
    } catch (e) {}
  }

  function telQuotaDispatchSignature(quota) {
    if (!quota || typeof quota !== 'object') return 'none';
    const pools = quota.pools && typeof quota.pools === 'object' ? quota.pools : {};
    const fmtWin = (w) =>
      w && typeof w === 'object'
        ? [
            w.remainingPct ?? '',
            w.remainingFraction ?? '',
            w.resetAtMs ?? '',
            w.disabled ? 1 : 0,
            w.available === false ? 0 : 1
          ].join(',')
        : '-';
    const poolSig = ['gemini', 'claude', 'argon']
      .map((k) => {
        const p = pools[k];
        if (!p || typeof p !== 'object') return k + ':0';
        return k + ':' + (p.label || p.displayName || '') + '|' + fmtWin(p['5h']) + '|' + fmtWin(p.weekly || p['7d']);
      })
      .join(';');
    return [quota.source || '', quota.fetchedAtMs || 0, quota.activePoolKey || '', poolSig].join('#');
  }

  // ============================================================================
  // Single Source of Truth Ingestion Entrypoint: window.__ag_render_metrics
  // ============================================================================
  window.__ag_render_metrics = function (payload) {
    window.__ag_last_daemon_hb = Date.now();
    if (!payload || typeof payload !== 'object') return;
    window.__ag_latest_telemetry_snapshot = payload;
    telUiState.latestSnapshot = payload;
    if (payload.quota && typeof payload.quota === 'object') {
      telUiState.latestQuota = telPickFreshestQuota(payload.quota);
      const nextQuotaSig = telQuotaDispatchSignature(telUiState.latestQuota);
      if (nextQuotaSig !== telUiState.lastDispatchedQuotaSig) {
        telUiState.lastDispatchedQuotaSig = nextQuotaSig;
        try {
          if (typeof CustomEvent === 'function' && typeof document.dispatchEvent === 'function') {
            document.dispatchEvent(new CustomEvent('ag-quota-updated'));
          }
        } catch (e) {}
      }
    }

    const payloadCid = String(payload.cid || payload.cascadeId || '').trim();
    const watched = getWatchedCascadeIds();
    const isWatchedCid = Boolean(payloadCid && watched.includes(payloadCid));

    if (isWatchedCid || (isSupportedCascadeId(payloadCid) && payload.hasData)) {
      storeMetricsPayload(payloadCid, payload);
      const mainCid = extractCascadeId();
      if (payloadCid === mainCid) {
        window.__ag_last_metrics = payload;
      }
    }

    if (!telIsMetricsEnabled()) return;

    // Always update topbar 3 capsules (works even on home page when cid === '' & hasData === false!)
    if (telIsTopbarEnabled()) {
      telEnsureTopbarCapsules();
    }

    if (telIsBottomBarEnabled()) {
      const panes = discoverConversationPanes();
      pruneStalePills(panes);
      for (let i = 0; i < panes.length; i++) {
        const pane = panes[i];
        const isMatchingPane =
          (isWatchedCid && pane.cid === payloadCid) || (!payloadCid && !pane.cid);
        if (!isMatchingPane && !payload.quota) continue;
        const effectiveData = telGetSnapshotForCid(pane.cid, pane);
        const pill = ensureMetricsPillForPane(pane, false, false);
        const ps = paneStates[pane.key];
        if (pill) {
          const changed = syncPillStatuslineContent(pill, effectiveData, pane.inputBox, ps ? ps.lastSnap : null);
          if (changed) ensureMetricsPillForPane(pane, false, false);
        }
        if (telUiState.bottomOwnerPane === pane.key && telUiState.bottomActiveCard) {
          const tt = document.getElementById('ag-live-metrics-tooltip');
          if (tt && tt.getAttribute('data-visible') === '1') {
            hydrateTooltipForPane(pane.key, telUiState.bottomActiveCard, telUiState.bottomPinned);
            if (pill) positionMetricsTooltip(telGetBottomAnchorEl(pane.key, telUiState.bottomActiveCard) || pill, tt, pane.inputBox);
          }
        }
      }
    }

    ensureTurnMetricsObserver();
    if (telIsTurnMetricsEnabled()) {
      renderTurnMetrics();
    }
    applyPendingWaitVisuals();
  };

  const routeFollowUpTimers = [];
  function clearRouteFollowUpTimers() {
    while (routeFollowUpTimers.length > 0) {
      try { clearTimeout(routeFollowUpTimers.pop()); } catch (e) {}
    }
  }

  function scheduleFastRouteFollowUp() {
    clearRouteFollowUpTimers();
    const delays = [60, 180, 450, 1000];
    for (let i = 0; i < delays.length; i++) {
      const delay = delays[i];
      const t = setTimeout(() => {
        const idx = routeFollowUpTimers.indexOf(t);
        if (idx !== -1) routeFollowUpTimers.splice(idx, 1);
        if (!telIsMetricsEnabled()) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        const panes = discoverConversationPanes();
        let allSettled = true;
        const missingIds = [];
        const now = Date.now();
        for (let j = 0; j < panes.length; j++) {
          const p = panes[j];
          if (!p.cid) continue;
          const ps = paneStates[p.key];
          const hasSnap = Boolean(metricsByCid[p.cid]);
          const hasFreshSnap = Boolean(hasSnap && metricsReceivedAt[p.cid] && now - metricsReceivedAt[p.cid] < 5000);
          if (p.domSynced === false || !ps || !ps.ctxProvider || !hasSnap) {
            allSettled = false;
          }
          if (!hasFreshSnap && delay >= 180) {
            missingIds.push(p.cid);
          }
        }
        checkRouteAndMountMetrics();
        if (missingIds.length > 0 && typeof window.__agRequestMetrics === 'function') {
          const watchedSig = getWatchedCascadeIds().join(',');
          if (watchedSig) {
            try { window.__agRequestMetrics(watchedSig); } catch (e) {}
          }
        }
        if (allSettled) {
          clearRouteFollowUpTimers();
        }
      }, delay);
      if (t && typeof t.unref === 'function') t.unref();
      routeFollowUpTimers.push(t);
    }
  }

  function checkRouteAndMountMetrics() {
    if (!telIsMetricsEnabled()) return;
    const mainCid = extractCascadeId();
    const panes = discoverConversationPanes();
    pruneStalePills(panes);

    const watchedIds = getWatchedCascadeIds();
    const watchedSig = watchedIds.join(',');
    const routeChanged = window.__ag_last_watched_sig !== watchedSig;
    window.__ag_watched_cascade_id = (panes[0] && panes[0].key === 'main' && panes[0].cid) || mainCid || '';
    if (routeChanged) {
      window.__ag_last_watched_sig = watchedSig;
      if (typeof window.__agRequestMetrics === 'function') {
        try { window.__agRequestMetrics(watchedSig); } catch (e) {}
      }
    }

    let anyPaneSwitchedOrPending = routeChanged;

    if (telIsTopbarEnabled()) {
      telEnsureTopbarCapsules();
    }

    if (telIsBottomBarEnabled()) {
      for (let i = 0; i < panes.length; i++) {
        const pane = panes[i];
        const ps = getOrCreatePaneState(pane.key);
        if (ps.cid !== pane.cid) {
          anyPaneSwitchedOrPending = true;
          disposePaneLiveContextSub(ps);
          ps.cid = pane.cid;
          ps.lastSnap = null;
          ps.lastIsExecuting = undefined;
          ps.inputBox = null;
          ps.container = null;
          ps.unconnStartMs = 0;
          ps.waitStartMs = 0;
          ps.pendingKind = 'idle';
          ps.lastSteps = 0;
          ps.lastGens = 0;
          ps.lastStreamLen = 0;
          if (pane.key === 'main') {
            window.__ag_last_metrics = pane.cid && metricsByCid[pane.cid] ? metricsByCid[pane.cid] : null;
          }
          if (telUiState.bottomOwnerPane === pane.key) {
            telHideBottomTooltip(false);
          }
          hideTurnMetricsTooltip(true);
          try {
            const scopeRoot = pane.container && pane.container.querySelectorAll ? pane.container : document;
            scopeRoot.querySelectorAll('.ag-turn-metrics').forEach((el) => el.remove());
          } catch (e) {}
          const pill = document.getElementById(pane.pillId);
          if (pill) {
            const cachedM = telGetSnapshotForCid(pane.cid, pane);
            const syncedBox = pane.domSynced !== false ? pane.inputBox : null;
            syncPillStatuslineContent(pill, cachedM, syncedBox, ps.lastSnap);
          }
        } else if (pane.cid && (pane.domSynced === false || !ps.ctxProvider)) {
          anyPaneSwitchedOrPending = true;
        }
        ensurePaneLiveContextSubscription(pane, ps);
        ensureMetricsPillForPane(pane, false, false);
      }
    }

    if (anyPaneSwitchedOrPending && routeFollowUpTimers.length === 0) {
      scheduleFastRouteFollowUp();
    }

    ensureTurnMetricsObserver();
    if (telIsTurnMetricsEnabled()) {
      renderTurnMetrics();
    }
    applyPendingWaitVisuals();
  }

  if (!__agSkipTelemetryFrame) {
  const _triggerImmediateRouteSync = () => {
    checkRouteAndMountMetrics();
    scheduleFastRouteFollowUp();
  };
  window.__ag_on_route_change = checkRouteAndMountMetrics;

  if (!window.__ag_history_hooked && typeof history !== 'undefined' && history) {
    window.__ag_history_hooked = true;
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    if (typeof origPush === 'function') {
      history.pushState = function () {
        const res = origPush.apply(this, arguments);
        setTimeout(() => window.__ag_on_route_change && window.__ag_on_route_change(), 16);
        return res;
      };
    }
    if (typeof origReplace === 'function') {
      history.replaceState = function () {
        const res = origReplace.apply(this, arguments);
        setTimeout(() => window.__ag_on_route_change && window.__ag_on_route_change(), 16);
        return res;
      };
    }
  }

  const _onPopState = () => _triggerImmediateRouteSync();
  const _onAgRouteChange = () => _triggerImmediateRouteSync();
  const _onNavEntryChange = () => _triggerImmediateRouteSync();
  const _onPaneFocusChange = (e) => {
    const t = e && e.target;
    if (!t || !t.closest) return;
    const view = t.closest('[data-testid="conversation-view"]');
    if (!view) return;
    const viewCid = String(view.getAttribute('data-cascade-id') || view.getAttribute('data-quotable-pane-cascade-id') || '').trim();
    if (viewCid && viewCid !== window.__ag_watched_cascade_id) {
      setTimeout(() => checkRouteAndMountMetrics(), 0);
    }
  };
  const _onVisibility = () => {
    if (!document.hidden) {
      window.__ag_visible_since = Date.now();
      applyPendingWaitVisuals();
    }
  };
  const _onNetworkChange = () => applyPendingWaitVisuals();
  const _closeAllTelemetryCards = () => {
    telHideTopbarTooltip(false);
    telHideBottomTooltip(false);
    hideTurnMetricsTooltip(true);
  };
  const _onEscapeKey = (e) => {
    if (e && e.key === 'Escape') {
      _closeAllTelemetryCards();
    }
  };
  const _onDocClick = (e) => {
    const t = e && e.target;
    if (!t || !t.closest) return;
    if (
      t.closest('#ag-topbar-capsules') ||
      t.closest('#ag-topbar-tooltip') ||
      t.closest('.ag-live-metrics-pill') ||
      t.closest('#ag-live-metrics-pill') ||
      t.closest('#ag-live-metrics-tooltip') ||
      t.closest('#ag-turn-metrics-tooltip')
    ) {
      return;
    }
    _closeAllTelemetryCards();
  };
  const _onTurnMouseOver = (e) => {
    if (!telIsTurnMetricsEnabled()) return;
    const t = e && e.target;
    if (!t || !t.closest) return;
    const badge = t.closest('.ag-turn-metrics');
    if (!badge) return;
    scheduleShowTurnMetricsTooltip(badge);
  };
  const _onTurnMouseOut = (e) => {
    const t = e && e.target;
    if (!t || !t.closest) return;
    const badge = t.closest('.ag-turn-metrics');
    if (!badge) return;
    const rel = e.relatedTarget;
    if (rel && rel.closest && (rel.closest('.ag-turn-metrics') === badge || rel.closest('#ag-turn-metrics-tooltip'))) {
      return;
    }
    hideTurnMetricsTooltip(false);
  };
  const _onTurnScroll = () => {
    if (activeTurnBadgeEl || window.__ag_turn_tt_show_timer) {
      hideTurnMetricsTooltip(true);
    }
  };

  window.__ag_tt_pinned = false;
  window.__ag_tt_owner_pane = 'main';
  window.__ag_last_watched_sig = '';

  window.addEventListener('popstate', _onPopState);
  window.addEventListener('ag-route-change', _onAgRouteChange);
  if (typeof window.navigation === 'object' && window.navigation && typeof window.navigation.addEventListener === 'function') {
    try { window.navigation.addEventListener('currententrychange', _onNavEntryChange); } catch (e) {}
  }
  document.addEventListener('focusin', _onPaneFocusChange, true);
  document.addEventListener('pointerdown', _onPaneFocusChange, true);
  document.addEventListener('visibilitychange', _onVisibility);
  window.addEventListener('online', _onNetworkChange);
  window.addEventListener('offline', _onNetworkChange);
  window.addEventListener('keydown', _onEscapeKey, true);
  document.addEventListener('click', _onDocClick, true);
  document.addEventListener('mouseover', _onTurnMouseOver, true);
  document.addEventListener('mouseout', _onTurnMouseOut, true);
  window.addEventListener('scroll', _onTurnScroll, true);

  if (telIsMetricsEnabled()) {
    if (!window.__ag_visible_since) window.__ag_visible_since = Date.now();
    checkRouteAndMountMetrics();
    window.__ag_metrics_route_watcher = setInterval(() => {
      if (!document.hidden) checkRouteAndMountMetrics();
    }, 3000);
    window.__ag_live_probe_timer = setInterval(() => {
      if (!document.hidden) applyPendingWaitVisuals();
    }, 2000);
  } else {
    try {
      _closeAllTelemetryCards();
      document.querySelectorAll('.ag-turn-metrics, .ag-live-metrics-pill, .ag-topbar-capsules').forEach((el) => el.remove());
      document.querySelectorAll('[data-ag-row-mode]').forEach((el) => el.removeAttribute('data-ag-row-mode'));
      document.querySelectorAll('[data-ag-turn-row]').forEach((el) => el.removeAttribute('data-ag-turn-row'));
      for (const k of Object.keys(paneStates)) {
        const ps = paneStates[k];
        disposePaneLiveContextSub(ps);
        if (ps && ps.roRaf && typeof cancelAnimationFrame === 'function') {
          try { cancelAnimationFrame(ps.roRaf); } catch (e) {}
          ps.roRaf = 0;
        }
        if (ps && ps.ro) {
          ps.ro.disconnect();
          ps.ro = null;
          ps.roObserved = null;
        }
      }
    } catch (e) {}
  }

  window.__ag_cleanup_fns.push(() => {
    clearRouteFollowUpTimers();
    window.removeEventListener('popstate', _onPopState);
    window.removeEventListener('ag-route-change', _onAgRouteChange);
    if (typeof window.navigation === 'object' && window.navigation && typeof window.navigation.removeEventListener === 'function') {
      try { window.navigation.removeEventListener('currententrychange', _onNavEntryChange); } catch (e) {}
    }
    document.removeEventListener('focusin', _onPaneFocusChange, true);
    document.removeEventListener('pointerdown', _onPaneFocusChange, true);
    document.removeEventListener('visibilitychange', _onVisibility);
    window.removeEventListener('online', _onNetworkChange);
    window.removeEventListener('offline', _onNetworkChange);
    window.removeEventListener('keydown', _onEscapeKey, true);
    document.removeEventListener('click', _onDocClick, true);
    document.removeEventListener('mouseover', _onTurnMouseOver, true);
    document.removeEventListener('mouseout', _onTurnMouseOut, true);
    window.removeEventListener('scroll', _onTurnScroll, true);
    clearTurnTooltipTimers();
    _closeAllTelemetryCards();
    activeTurnBadgeEl = null;
    try {
      for (const id of ['ag-topbar-capsules', 'ag-topbar-tooltip', 'ag-live-metrics-pill', 'ag-side-metrics-pill', 'ag-live-metrics-tooltip', 'ag-turn-metrics-tooltip']) {
        const el = document.getElementById(id);
        if (el) el.remove();
      }
      document.querySelectorAll('.ag-turn-metrics, .ag-live-metrics-pill, .ag-topbar-capsules').forEach((el) => el.remove());
      document.querySelectorAll('[data-ag-row-mode]').forEach((el) => el.removeAttribute('data-ag-row-mode'));
      document.querySelectorAll('[data-ag-turn-row]').forEach((el) => el.removeAttribute('data-ag-turn-row'));
    } catch (e) {}
    for (const k of Object.keys(paneStates)) {
      const ps = paneStates[k];
      disposePaneLiveContextSub(ps);
      if (ps && ps.roRaf && typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(ps.roRaf); } catch (e) {}
        ps.roRaf = 0;
      }
      if (ps && ps.ro) {
        try { ps.ro.disconnect(); } catch (e) {}
        ps.ro = null;
        ps.roObserved = null;
      }
    }
    delete window.__ag_trajectories_registry;
    delete window.__ag_trajectories_registry_miss_until;
    delete window.__ag_trajectories_registry_miss_el;
    if (window.__ag_topbar_ro) {
      try { window.__ag_topbar_ro.disconnect(); } catch (e) {}
      window.__ag_topbar_ro = null;
    }
    if (window.__ag_turn_metrics_observer) {
      try { window.__ag_turn_metrics_observer.disconnect(); } catch (e) {}
      window.__ag_turn_metrics_observer = null;
    }
    if (window.__ag_metrics_route_watcher) {
      clearInterval(window.__ag_metrics_route_watcher);
      window.__ag_metrics_route_watcher = null;
    }
    if (window.__ag_live_probe_timer) {
      clearInterval(window.__ag_live_probe_timer);
      window.__ag_live_probe_timer = null;
    }
    if (telUiState.topbarHoverTimer) clearTimeout(telUiState.topbarHoverTimer);
    if (telUiState.topbarHideTimer) clearTimeout(telUiState.topbarHideTimer);
    if (telUiState.bottomHoverTimer) clearTimeout(telUiState.bottomHoverTimer);
    if (telUiState.bottomHideTimer) clearTimeout(telUiState.bottomHideTimer);
  });
  }
