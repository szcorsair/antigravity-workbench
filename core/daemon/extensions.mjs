import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const collabId = 'company-collab';
const collabDir = fileURLToPath(new URL('../collab', import.meta.url));
let fingerprint;

async function allowCompanyCollab(userDir, keystore) {
  const ignoreLocal = process.env.AG_COLLAB_IGNORE_LOCAL === '1';
  const forced = process.env.AG_COLLAB_FORCE_FINGERPRINT;
  try {
    if (!ignoreLocal) {
      const { readPrivateConfig } = await import('../collab/lib/config.mjs');
      const { serverUrl } = readPrivateConfig(userDir);
      if (typeof serverUrl === 'string' && serverUrl.trim()) return true;
    }
    const { allowedDeviceFingerprints } = JSON.parse(fs.readFileSync(path.join(collabDir, 'whitelist.json'), 'utf8'));
    const { createKeystore, validCredentials, validPending } = await import('../collab/lib/hw-keystore.mjs');
    const vault = keystore ?? createKeystore();
    // 仅缓存硬件查询，不缓存用户配置和配对状态。硬件不可用时仍允许老设备承接。
    if (forced == null && !fingerprint) {
      fingerprint = vault.deviceInfo().then(device => device.fingerprint).catch(() => null);
    }
    const current = forced ?? await fingerprint;
    if (current && allowedDeviceFingerprints.some(value => value.toLowerCase() === current.toLowerCase())) return true;
    if (ignoreLocal) return false;
    return validCredentials(await vault.loadCredentials()) || validPending(await vault.loadPendingPairing());
  } catch {
    // 读取配置或系统密钥库失败时默认隐藏入口，避免泄露私有内容。
    return false;
  }
}

function extensionDirs(userDir) {
  const root = path.join(userDir, 'extensions');
  try {
    if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
    return fs.readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name !== collabId && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(entry.name))
      .map(entry => path.join(root, entry.name))
      .sort();
  } catch {
    // 目录可能在热更新扫描期间被移走或失去读取权限。
    return [];
  }
}

export function extensionClientFiles(userDir, collabEnabled = false) {
  const files = [];
  const dirs = extensionDirs(userDir);
  if (collabEnabled) dirs.push(collabDir);
  for (const dir of dirs) {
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

export function loadExtensionClientAssets({ userDir, safeMode, files, collabEnabled }) {
  const styles = [];
  const scripts = [];
  if (!safeMode) {
    for (const file of files ?? extensionClientFiles(userDir, collabEnabled)) {
      try {
        const code = fs.readFileSync(file, 'utf8');
        if (!code.trim()) continue;
        if (file.endsWith('.css')) styles.push(code);
        else scripts.push({ id: path.dirname(file) === collabDir ? collabId : path.basename(path.dirname(file)), code });
      } catch {
        // 文件可能在扫描后被删除。
      }
    }
  }
  return { cssText: styles.join('\n'), scripts };
}

export function createExtensionHost({ userDir, cacheDir, quotaClient, getConfig, broadcast, safeMode, runOnce, keystore }) {
  const extensions = new Map();

  let running = false;
  const collabStarted = () => running && extensions.has(collabId);
  async function init() {
    if (safeMode || runOnce) return;
    const dirs = extensionDirs(userDir);
    if (await allowCompanyCollab(userDir, keystore)) dirs.push(collabDir);
    for (const extDir of dirs) {
      const extId = extDir === collabDir ? collabId : path.basename(extDir);
      const file = path.join(extDir, 'daemon.mjs');
      try {
        if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
        const mod = await import(pathToFileURL(file).href);
        const instance = await mod.createExtension({
          ...(extId === collabId && { keystore }),
          extId,
          extDir,
          userDir,
          cacheDir,
          getConfig,
          broadcast: (event, data) => broadcast?.(extId, event, data),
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
    running = true;
  }

  async function stopInstance(instance) {
    try {
      await instance.stop?.();
    } catch {
      // 一个扩展退出失败时仍需释放其他扩展。
    }
  }

  async function stop() {
    running = false;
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

  return { init, collabStarted, hasExtensions, start, stop, handleAction };
}
