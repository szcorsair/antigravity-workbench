/**
 * antigravity-codex-theme · Browser Runtime Bundle
 * Part 00: Bootstrap, Lifecycle Cleanup, Stylesheet Injection
 */
((boot) => {
  const IS_SWARM_PLUGIN_FRAME = Boolean(
    window.top !== window &&
      window.location &&
      window.location.protocol === 'plugin:' &&
      /^swarm--/i.test(window.location.hostname || '')
  );
  if (window.top !== window && !IS_SWARM_PLUGIN_FRAME) return;
  if (!boot || typeof boot !== 'object') return;

  const PATCH_VERSION = boot.version || '1.3.2';
  const ENABLED = boot.enabled !== false;
  const CSS_TEXT = boot.cssText || '';
  const CUSTOM_CSS_TEXT = boot.customCss || '';
  const MODULES = Object.assign(
    {
      metrics: true,
      projectOrganizer: true,
      usageAnalytics: true,
      proRoutingGuard: true,
      promptSuggestions: false,
      deadlockHealer: true,
      cdpAutoRelaunch: true,
      customCss: true,
      customJs: false
    },
    boot.modules || {}
  );

  const SELECTORS = Object.assign(
    {
      inputBoxId: 'antigravity.agentSidePanelInputBox',
      branchPillInBox:
        '[data-testid="branch-pill-trigger"], [data-testid="project-selector-trigger"], [data-testid="location-selector-trigger"], [aria-label^="Select project"], [aria-label^="选择项目"]',
      homeGreeting: '[data-testid="home-greeting"]'
    },
    boot.selectors || {}
  );

  if (Array.isArray(window.__ag_cleanup_fns) && window.__ag_cleanup_fns.length > 0) {
    const prevCleanups = window.__ag_cleanup_fns.splice(0, window.__ag_cleanup_fns.length);
    for (let i = 0; i < prevCleanups.length; i++) {
      try {
        if (typeof prevCleanups[i] === 'function') prevCleanups[i]();
      } catch (e) {}
    }
  }
  window.__ag_cleanup_fns = [];
  if (window.__ag_dcl_handler) {
    try {
      window.removeEventListener('DOMContentLoaded', window.__ag_dcl_handler);
    } catch (e) {}
    window.__ag_dcl_handler = null;
  }
  if (window.__ag_turn_metrics_observer) {
    try {
      window.__ag_turn_metrics_observer.disconnect();
    } catch (e) {}
    window.__ag_turn_metrics_observer = null;
  }

  function isOfficialChineseUi() {
    const chinese = /^zh(?:-|_|$)/i;
    return (
      chinese.test(String(window.chrome?.i18n?.getUILanguage?.() || '')) ||
      chinese.test(String(document.documentElement?.lang || ''))
    );
  }

  // A previous bundle can still be active during hot reinjection.
  window.__ag_i18n_observer?.disconnect();
  window.__ag_i18n_lang_observer?.disconnect();
  window.__ag_i18n_observer = window.__ag_i18n_lang_observer = null;
  window.__ag_i18n_on_shadow_root = null;
  delete window.__ag_i18n_dict;
  delete window.__ag_orig_text_map;
  document.getElementById('ag-user-theme-vars')?.remove();
  document.documentElement.removeAttribute('data-ag-custom-font-size');
  for (const key of window.__ag_applied_theme_vars || []) {
    document.documentElement.style.removeProperty(key);
    document.body?.style.removeProperty(key);
  }
  delete window.__ag_applied_theme_vars;

  function setAttrIfChanged(el, name, value) {
    if (el.getAttribute(name) === value) return;
    if (value === null) el.removeAttribute(name);
    else el.setAttribute(name, value);
  }

  if (!ENABLED) {
    document.documentElement.removeAttribute('data-ag-window-hidden');
    for (const id of [
      'ag-codex-theme',
      'ag-user-custom-style',
      'ag-topbar-capsules',
      'ag-topbar-tooltip',
      'ag-live-metrics-pill',
      'ag-side-metrics-pill',
      'ag-live-metrics-tooltip',
      'ag-turn-metrics-tooltip',
      'ag-prompt-model-alert',
      'ag-settings-nav-divider',
      'ag-settings-nav-wrap',
      'ag-settings-pane',
      'ag-settings-model-menu',
      'ag-settings-effort-menu',
      'ag-project-organizer-bar',
      'ag-project-organizer-body',
      'ag-po-menu',
      'ag-po-submenu',
      'ag-po-confirm-backdrop',
      'ag-po-drag-ghost',
      'ag-po-drop-line',
      'ag-sq-header-status',
      'ag-main-header-status',
      'ag-analytics-pane',
      'ag-analytics-nav-btn'
    ]) {
      const el = document.getElementById(id);
      if (el) el.remove();
    }
    document.documentElement.removeAttribute('data-ag-po-dragging');
    document.querySelectorAll('[data-ag-po-host]').forEach((el) => {
      el.removeAttribute('data-ag-po-host');
      el.removeAttribute('data-ag-po-mode');
    });
    document.querySelectorAll('[data-ag-sq-state]').forEach((el) => el.removeAttribute('data-ag-sq-state'));
    document.querySelectorAll('[data-ag-sq-aux-state]').forEach((el) => el.removeAttribute('data-ag-sq-aux-state'));
    document.querySelectorAll('.ag-turn-metrics, .ag-live-metrics-pill, .ag-topbar-capsules, .ag-prompt-ghost-overlay, .ag-main-header-status').forEach((el) => el.remove());
    document.querySelectorAll('[data-ag-has-suggestion]').forEach((el) => el.removeAttribute('data-ag-has-suggestion'));
    document.querySelectorAll('[data-ag-codex-settings-open]').forEach((el) => el.removeAttribute('data-ag-codex-settings-open'));
    document.querySelectorAll('[data-ag-settings-right-pane]').forEach((el) => el.removeAttribute('data-ag-settings-right-pane'));
    window.__ag_analytics_tab_open = false;
    document.querySelectorAll('[data-ag-analytics-open]').forEach((el) => el.removeAttribute('data-ag-analytics-open'));
    document.querySelectorAll('[data-ag-analytics-right-pane]').forEach((el) => el.removeAttribute('data-ag-analytics-right-pane'));
    if (window.__ag_topbar_ro) {
      try { window.__ag_topbar_ro.disconnect(); } catch (e) {}
      window.__ag_topbar_ro = null;
    }
    if (window.__ag_metrics_ro) {
      try { window.__ag_metrics_ro.disconnect(); } catch (e) {}
      window.__ag_metrics_ro = null;
      window.__ag_metrics_ro_target = null;
      window.__ag_metrics_ro_observed = null;
      window.__ag_last_metrics_layout_sig = '';
    }
    if (window.__ag_metrics_route_watcher) {
      try { clearInterval(window.__ag_metrics_route_watcher); } catch (e) {}
      window.__ag_metrics_route_watcher = null;
    }
    if (window.__ag_pending_wait_timer) {
      try { clearInterval(window.__ag_pending_wait_timer); } catch (e) {}
      window.__ag_pending_wait_timer = null;
    }
    if (window.__ag_live_probe_timer) {
      try { clearInterval(window.__ag_live_probe_timer); } catch (e) {}
      window.__ag_live_probe_timer = null;
    }
    if (window.__ag_theme_mode_observer) {
      try { window.__ag_theme_mode_observer.disconnect(); } catch (e) {}
      window.__ag_theme_mode_observer = null;
    }
    window.__ag_zoom_keydown_fn = null;
    window.__ag_settings_click_fn = null;
    window.__ag_body_ready = false;
    for (const attr of ['data-ag-preset', 'data-ag-theme-mode', 'data-ag-page-type', 'data-ag-os', 'data-ag-custom-font-size']) {
      document.documentElement.removeAttribute(attr);
    }
    window.__ag_patch_version = PATCH_VERSION + '-disabled';
    return;
  }

  function syncWindowVisibility() {
    setAttrIfChanged(document.documentElement, 'data-ag-window-hidden', document.hidden ? '1' : null);
  }
  if (!IS_SWARM_PLUGIN_FRAME) {
    syncWindowVisibility();
    document.addEventListener('visibilitychange', syncWindowVisibility);
    window.__ag_cleanup_fns.push(() => {
      document.removeEventListener('visibilitychange', syncWindowVisibility);
      document.documentElement.removeAttribute('data-ag-window-hidden');
    });
  }

  const headTarget = document.head || document.getElementsByTagName('head')[0] || document.documentElement;
  let style = document.getElementById('ag-codex-theme');
  if (!style) {
    style = document.createElement('style');
    style.id = 'ag-codex-theme';
    if (headTarget) headTarget.appendChild(style);
  }
  const nextCssText = CSS_TEXT || '/* antigravity-codex-theme active */';
  if (style && style.textContent !== nextCssText) {
    style.textContent = nextCssText;
  }

  const detectedOs =
    boot.platform || (/Win/i.test(navigator.platform || '') ? 'win32' : /Mac/i.test(navigator.platform || '') ? 'darwin' : 'linux');
  document.documentElement.setAttribute('data-ag-os', detectedOs);
  if (IS_SWARM_PLUGIN_FRAME) {
    document.documentElement.setAttribute('data-ag-page-type', 'plugin');
  }
  let userStyle = document.getElementById('ag-user-custom-style');
  if (MODULES.customCss && CUSTOM_CSS_TEXT.trim()) {
    if (!userStyle) {
      userStyle = document.createElement('style');
      userStyle.id = 'ag-user-custom-style';
      if (headTarget) headTarget.appendChild(userStyle);
    }
    if (userStyle.textContent !== CUSTOM_CSS_TEXT) {
      userStyle.textContent = CUSTOM_CSS_TEXT;
    }
  } else if (userStyle) {
    userStyle.remove();
  }

  function ensureStylesAtEndOfHead() {
    const h = document.head || document.getElementsByTagName('head')[0];
    if (!h) return;
    const base = document.getElementById('ag-codex-theme');
    if (!base) return;
    let needsMove = base.parentNode !== h;
    if (!needsMove) {
      for (let sib = base.nextElementSibling; sib; sib = sib.nextElementSibling) {
        if (
          sib.id !== 'ag-user-custom-style' &&
          (sib.tagName === 'LINK' || sib.tagName === 'STYLE')
        ) {
          needsMove = true;
          break;
        }
      }
    }
    if (needsMove) {
      for (const id of ['ag-codex-theme', 'ag-user-custom-style']) {
        const el = document.getElementById(id);
        if (el) h.appendChild(el);
      }
    }
  }
  ensureStylesAtEndOfHead();
