import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const defaultUserDir = fileURLToPath(new URL('../../../user/', import.meta.url));
const template = new URL('../config.default.json', import.meta.url);

export function readCollabSyncRules(userDir = defaultUserDir) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(userDir, 'family-device.json'), 'utf8'));
    return typeof state?.collabSyncRules === 'boolean' ? state.collabSyncRules : true;
  } catch (err) {
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
    return true;
  }
}

export function readPrivateConfig(userDir) {
  const files = [
    path.join(userDir, 'company-collab.json'),
    path.join(userDir, 'extensions/company-collab/config.json')
  ];
  for (const file of files) {
    try {
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('协同配置格式错误');
      return config;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return {};
}

export function loadConfig(userDir = defaultUserDir) {
  return { ...JSON.parse(fs.readFileSync(template, 'utf8')), ...readPrivateConfig(userDir) };
}

export function saveServerUrl(userDir, serverUrl) {
  const data = { ...readPrivateConfig(userDir), serverUrl };
  fs.mkdirSync(userDir, { recursive: true, mode: 0o700 });
  const file = path.join(userDir, 'company-collab.json');
  const temp = path.join(userDir, '.company-collab-' + randomUUID() + '.tmp');
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
