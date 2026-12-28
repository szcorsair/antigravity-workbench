/**
 * Part 20: Mirror official appearance for Workbench UI and Swarm frames.
 */
  window.__ag_theme_mode_observer?.disconnect();

  function syncThemePreset() {
    const root = document.documentElement;
    const body = document.body;
    root.removeAttribute('data-ag-preset');
    const hostMode = IS_SWARM_PLUGIN_FRAME && window.__ag_host_theme_mode;
    const dark = root.classList?.contains('dark') ||
      body?.classList?.contains('dark') || body?.classList?.contains('theme-dark') ||
      root.style.colorScheme === 'dark' || body?.style?.colorScheme === 'dark' ||
      (IS_SWARM_PLUGIN_FRAME && root.getAttribute('data-theme') === 'dark');
    const targetMode = hostMode === 'dark' || hostMode === 'light' ? hostMode : dark ? 'dark' : 'light';
    if (root.getAttribute('data-ag-theme-mode') !== targetMode) {
      root.setAttribute('data-ag-theme-mode', targetMode);
      if (!IS_SWARM_PLUGIN_FRAME) window.__agSyncHostThemeMode?.(targetMode);
    }
  }

  window.__ag_set_host_theme_mode = function (mode) {
    if (mode !== 'dark' && mode !== 'light') return;
    window.__ag_host_theme_mode = mode;
    syncThemePreset();
  };

  function observeThemeBody() {
    if (document.body) window.__ag_theme_mode_observer?.observe(document.body, modeObserverOptions);
  }

  const modeObserverOptions = { attributes: true, attributeFilter: ['class', 'style'] };
  if (typeof MutationObserver !== 'undefined') {
    const observer = new MutationObserver(syncThemePreset);
    observer.observe(document.documentElement, modeObserverOptions);
    window.__ag_theme_mode_observer = observer;
    observeThemeBody();
  }
  syncThemePreset();
  window.__ag_patch_version = PATCH_VERSION;
