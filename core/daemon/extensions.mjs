import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function extensionDirs(userDir) {
  const root = path.join(userDir, 'extensions');
  try {
    if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
    return fs.readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(entry.name))
      .map(entry => path.join(root, entry.name))
      .sort();
  } catch {
    // 目录可能在热更新扫描期间被移走或失去读取权限。
    return [];
  }
}

export function extensionClientFiles(userDir) {
  const files = [];
  for (const dir of extensionDirs(userDir)) {
    for (const name of ['runtime.js', 'runtime.css']) {
      const file = path.join(dir, name);
      try {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile() && stat.size > 0) files.push(file);
      } catch {
        // 单个文件不可访问时继续扫描其他扩展。
      }
    }
  }
  return files;
}

export function loadExtensionClientAssets({ userDir, safeMode, files }) {
  const styles = [];
  const scripts = [];
  if (!safeMode) {
    for (const file of files ?? extensionClientFiles(userDir)) {
      try {
        const code = fs.readFileSync(file, 'utf8');
        if (!code.trim()) continue;
        if (file.endsWith('.css')) styles.push(code);
        else scripts.push({ id: path.basename(path.dirname(file)), code });
      } catch {
        // 文件可能在扫描后被删除。
      }
    }
  }
  return { cssText: styles.join('\n'), scripts };
}

export function createExtensionHost({ userDir, cacheDir, quotaClient, getConfig, broadcast, safeMode, runOnce }) {
  const extensions = new Map();

  async function init() {
    if (safeMode || runOnce) return;
    for (const extDir of extensionDirs(userDir)) {
      const extId = path.basename(extDir);
      const file = path.join(extDir, 'daemon.mjs');
      try {
        if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
        const mod = await import(pathToFileURL(file).href);
        const instance = await mod.createExtension({
          extId,
          extDir,
          userDir,
          cacheDir,
          getConfig,
          broadcast: (event, data) => broadcast(extId, event, data),
          callConversationService: (method, body, opts) => quotaClient.callConversationService(method, body, opts)
        });
        if (instance && typeof instance === 'object') extensions.set(extId, instance);
      } catch {
        // 加载失败仅跳过当前扩展，避免输出私有模块内容。
      }
    }
  }

  async function start() {
    for (const [id, instance] of extensions) {
      try {
        await instance.start?.();
      } catch {
        extensions.delete(id);
        await stopInstance(instance);
      }
    }
  }

  async function stopInstance(instance) {
    try {
      await instance.stop?.();
    } catch {
      // 一个扩展退出失败时仍需释放其他扩展。
    }
  }

  async function stop() {
    const instances = [...extensions.values()];
    extensions.clear();
    await Promise.all(instances.map(stopInstance));
  }

  async function handleAction(extId, action, payload) {
    try {
      const instance = extensions.get(extId);
      if (typeof instance?.handleAction !== 'function') return { ok: false, error: 'Extension unavailable' };
      const data = await instance.handleAction(action, payload);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Extension action failed' };
    }
  }

  function hasExtensions() {
    return !safeMode && (extensions.size > 0 || extensionClientFiles(userDir).length > 0);
  }

  return { init, hasExtensions, start, stop, handleAction };
}
