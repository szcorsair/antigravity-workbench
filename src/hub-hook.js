// Executed in the Antigravity main process after its single-instance check.
(function mountWorkbench(hub, app) {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const root = join(process.resourcesPath, 'workbench');
  const attached = new WeakSet();

  function attach(window) {
    if (!window || window.isDestroyed()) return;
    const contents = hub.getHubWebContents(window);
    if (!contents || contents.isDestroyed() || attached.has(contents)) return;
    attached.add(contents);

    async function load() {
      const url = contents.getURL();
      if (!/^https:\/\/127\.0\.0\.1:\d+\//.test(url)) return;
      try {
        const payload = readFileSync(join(root, 'renderer.js'), 'utf8');
        const stateDir = join(app.getPath('appData'), 'Antigravity Workbench');
        const service = await require(join(root, 'backend-service.js')).start({
          publish: false,
          stateDir,
        });
        if (contents.isDestroyed() || contents.getURL() !== url) return;
        const config = JSON.stringify(service.config);
        await contents.executeJavaScript(`window.__AGY_KIT_BRIDGE_CONFIG__ = ${config};\n${payload}`);
      } catch (error) {
        console.warn('[Workbench] 无法挂载增强功能：', error.message);
      }
    }

    contents.on('did-finish-load', load);
    if (!contents.isLoading()) load();
  }

  function scan() {
    for (const window of hub.getHubWindows()) attach(window);
  }

  app.whenReady().then(scan);
  app.on('browser-window-created', (_event, window) => attach(window));
  app.on('web-contents-created', (_event, contents) => contents.once('did-finish-load', scan));
})(utils_1, electron_1.app);
