/**
 * Part 90: DOMContentLoaded Finalizer, Extension Context Hook & IIFE Closure
 */
  window.__AG_CODEX_CTX__ = {
    version: PATCH_VERSION,
    preset: DEFAULT_PRESET,
    config: boot.userConfig && typeof boot.userConfig === 'object' ? boot.userConfig : {},
    modules: Object.assign({}, MODULES),
    telemetryLayout: boot.telemetryLayout || 'compact',
    themeVars: Object.assign({}, THEME_VARS),
    dict: typeof DICT !== 'undefined' ? DICT : {},
    get metrics() {
      return window.__ag_last_metrics || null;
    },
    syncPreset: typeof syncThemePreset === 'function' ? syncThemePreset : () => {},
    ensureMetricsPill: typeof ensureMetricsPill === 'function' ? ensureMetricsPill : () => null,
    onCleanup(fn) {
      if (typeof fn === 'function' && Array.isArray(window.__ag_cleanup_fns)) {
        window.__ag_cleanup_fns.push(fn);
      }
    }
  };

  function mountExtensions() {
    if (IS_SWARM_PLUGIN_FRAME) return;
    const scripts = boot.extensions || [];
    if (!scripts.length && typeof window.__agExtCall !== 'function') return;
    const ctx = window.__AG_CODEX_CTX__;
    const pending = new Map();
    const listeners = new Map();
    let seq = 0;

    ctx.navigateToConversation = (convId) => window.__ag_navigate_conversation?.(convId) === true;
    ctx.callExtension = (extId, action, payload) => new Promise((resolve, reject) => {
      if (typeof window.__agExtCall !== 'function') return reject(new Error('Extension unavailable'));
      const reqId = PATCH_VERSION + '-' + Date.now() + '-' + (++seq);
      const request = JSON.stringify({ reqId, extId, action, payload });
      pending.set(reqId, { resolve, reject });
      try {
        window.__agExtCall(request);
      } catch (err) {
        pending.delete(reqId);
        reject(err);
      }
    });
    ctx.onExtensionEvent = (extId, handler) => {
      if (typeof handler !== 'function') throw new TypeError('Invalid extension listener');
      if (!listeners.has(extId)) listeners.set(extId, new Set());
      const handlers = listeners.get(extId);
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
        if (!handlers.size) listeners.delete(extId);
      };
    };
    window.__ag_on_ext_res = (reqId, resultJson) => {
      const request = pending.get(reqId);
      if (!request) return;
      pending.delete(reqId);
      try {
        const result = JSON.parse(resultJson);
        if (result.ok) request.resolve(result.data);
        else request.reject(new Error(result.error));
      } catch (err) {
        request.reject(err);
      }
    };
    window.__ag_on_ext_evt = (extId, event, dataJson) => {
      const handlers = listeners.get(extId);
      if (!handlers) return;
      let data;
      try {
        data = JSON.parse(dataJson);
      } catch {
        return;
      }
      for (const handler of handlers) {
        try {
          Promise.resolve(handler(event, data)).catch(() => {});
        } catch {
          // 订阅者异常仅影响本次回调。
        }
      }
    };
    ctx.onCleanup(() => {
      delete window.__ag_on_ext_res;
      delete window.__ag_on_ext_evt;
      listeners.clear();
      for (const request of pending.values()) request.reject(new Error('Extension unloaded'));
      pending.clear();
    });
    for (const { id, code } of scripts) {
      try {
        const run = new Function('ctx', 'extId', code);
        Promise.resolve(run(ctx, id)).catch(() => {});
      } catch {
        // 语法和执行错误均限定在当前扩展内。
      }
    }
  }

  function runUserCustomScript() {
    if (IS_SWARM_PLUGIN_FRAME) return;
    if (!MODULES.customJs || typeof boot.customJs !== 'string' || !boot.customJs.trim()) return;
    try {
      const fn = new Function('ctx', 'themeCtx', boot.customJs);
      fn(window.__AG_CODEX_CTX__, window.__AG_CODEX_CTX__);
    } catch (e) {
      try {
        console.error('[antigravity-codex-theme] user/custom.js error:', e);
      } catch (err) {}
    }
  }

  function finishDomMount() {
    if (MODULES.theme !== false && typeof syncThemePreset === 'function') {
      syncThemePreset();
      if (window.__ag_theme_mode_observer && document.body) {
        try {
          window.__ag_theme_mode_observer.observe(document.body, {
            attributes: true,
            attributeFilter: ['class']
          });
        } catch (e) {}
      }
    } else {
      document.documentElement.removeAttribute('data-ag-preset');
      document.documentElement.removeAttribute('data-ag-theme-mode');
    }
    if (MODULES.i18n && document.body && typeof scanBodyFn === 'function') {
      if (window.__ag_i18n_patch_version !== PATCH_VERSION) {
        scanBodyFn(document.body);
        if (window.__ag_i18n_observer && typeof I18N_OBS_OPTS !== 'undefined') {
          try {
            window.__ag_i18n_observer.observe(document.body, I18N_OBS_OPTS);
          } catch (e) {}
        }
        window.__ag_i18n_patch_version = PATCH_VERSION;
      }
    } else if (document.body) {
      restoreAllTranslations(document.body);
    }
    if (typeof checkRouteAndMountMetrics === 'function') {
      checkRouteAndMountMetrics();
    }
    if (typeof mountPromptSuggestions === 'function') {
      mountPromptSuggestions();
    }
    if (typeof mountProjectOrganizer === 'function') {
      mountProjectOrganizer();
    }
    if (typeof mountCodexSettingsUi === 'function') {
      mountCodexSettingsUi();
    }
    if (typeof mountUsageAnalytics === 'function') {
      mountUsageAnalytics();
    }
    ensureStylesAtEndOfHead();
    mountExtensions();
  }

  if (!document.body) {
    window.__ag_dcl_handler = () => {
      window.__ag_body_ready = true;
      finishDomMount();
      runUserCustomScript();
    };
    window.addEventListener('DOMContentLoaded', window.__ag_dcl_handler, { once: true });
  } else {
    window.__ag_body_ready = true;
    finishDomMount();
    runUserCustomScript();
  }

  window.__ag_patch_version = PATCH_VERSION;
})(__AG_BOOT_PAYLOAD__);
