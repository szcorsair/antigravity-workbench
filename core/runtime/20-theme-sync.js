/**
 * Part 20: Light/Dark Theme Mode Sync (Codex Pure White & Codex Dark)
 */
  const PRESETS = {
    CODEX_PURE_WHITE: 'codex-pure-white',
    CODEX_DARK: 'codex-dark'
  };

  if (window.__ag_theme_mode_observer) {
    try { window.__ag_theme_mode_observer.disconnect(); } catch (e) {}
    window.__ag_theme_mode_observer = null;
  }

  function syncThemePreset() {
    if (MODULES.theme === false) {
      document.documentElement.removeAttribute('data-ag-preset');
      document.documentElement.removeAttribute('data-ag-theme-mode');
      return;
    }
    try {
      const bodyEl = document.body;
      const htmlExplicitDark = !!(
        document.documentElement &&
        document.documentElement.classList &&
        document.documentElement.classList.contains('dark')
      );
      const bodyExplicitDark = !!(
        htmlExplicitDark ||
        (bodyEl &&
          (bodyEl.classList.contains('dark') ||
            bodyEl.classList.contains('theme-dark') ||
            bodyEl.classList.contains('dark-theme')))
      );
      const bodyExplicitLight = !!(
        bodyEl &&
        (bodyEl.classList.contains('theme-light') ||
          bodyEl.classList.contains('light-theme') ||
          bodyEl.classList.contains('light'))
      );
      let isDark;
      if (IS_SWARM_PLUGIN_FRAME) {
        const hostMode = window.__ag_host_theme_mode;
        if (hostMode === 'dark' || hostMode === 'light') {
          isDark = hostMode === 'dark';
        } else {
          const docTheme = document.documentElement ? document.documentElement.getAttribute('data-theme') : '';
          isDark =
            docTheme === 'dark' ||
            bodyExplicitDark ||
            Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
        }
      } else {
        isDark = bodyExplicitDark
          ? true
          : bodyExplicitLight
          ? false
          : !!(document.documentElement && document.documentElement.style.colorScheme === 'dark');
      }

      const targetMode = isDark ? 'dark' : 'light';
      const targetPreset = isDark ? PRESETS.CODEX_DARK : PRESETS.CODEX_PURE_WHITE;

      const prevPreset = document.documentElement.getAttribute('data-ag-preset');
      if (prevPreset !== targetPreset) {
        document.documentElement.setAttribute('data-ag-preset', targetPreset);
      }
      const prevMode = document.documentElement.getAttribute('data-ag-theme-mode');
      if (prevMode !== targetMode || prevPreset !== targetPreset) {
        document.documentElement.setAttribute('data-ag-theme-mode', targetMode);
        if (IS_SWARM_PLUGIN_FRAME && document.documentElement) {
          document.documentElement.style.colorScheme = targetMode;
        }
        if (!IS_SWARM_PLUGIN_FRAME && typeof window.__agSyncHostThemeMode === 'function') {
          try {
            window.__agSyncHostThemeMode(targetMode);
          } catch (e) {}
        }
        try {
          const cs = getComputedStyle(document.body || document.documentElement);
          const sidebarBg = cs.getPropertyValue('--sidebar').trim() || (isDark ? '#232323' : '#F9F9F9');
          const fgColor = cs.getPropertyValue('--foreground').trim() || (isDark ? '#FFFFFF' : '#0D0D0D');
          window.electronNative?.setTitleBarOverlay?.({
            color: sidebarBg,
            symbolColor: fgColor
          });
        } catch (e) {}
      }
    } catch (e) {}
  }

  window.__ag_sync_preset_fn = syncThemePreset;
  window.__ag_set_host_theme_mode = function (mode) {
    if (mode !== 'dark' && mode !== 'light') return;
    window.__ag_host_theme_mode = mode;
    syncThemePreset();
  };

  if (MODULES.theme !== false) {
    if (typeof MutationObserver !== 'undefined') {
      try {
        const modeObs = new MutationObserver(() => {
          if (typeof window.__ag_sync_preset_fn === 'function') {
            window.__ag_sync_preset_fn();
          }
        });
        if (document.body) modeObs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
        if (document.documentElement) modeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
        window.__ag_theme_mode_observer = modeObs;
      } catch (e) {}
    }
  }

  syncThemePreset();
  window.__ag_patch_version = PATCH_VERSION;
