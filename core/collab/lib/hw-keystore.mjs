import os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const sanitizeError = () => '操作失败，请检查网络、系统密钥库或服务权限。';

function execute(command, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['pipe','pipe','ignore'] });
    const fail = () => reject(new Error(sanitizeError()));
    child.on('error', fail);
    child.stdin.on('error', fail);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('close', code => {
      if (code === 44 && args[0]?.endsWith('generic-password')) return resolve(null);
      if (code !== 0) return fail();
      resolve(output.trim());
    });
    child.stdin.end(input);
  });
}

const b64 = bytes => bytes.toString('base64');
const decode = str => Buffer.from(str, 'base64');
const valid = value => typeof value === 'string' && value.trim().length > 0;
export function validCredentials(record) {
  return [record?.collab_key,record?.device_secret,record?.device_id,record?.member_code].every(valid);
}

export function validPending(record) {
  return [record?.pairing_id,record?.claim_token,record?.device_id,record?.member_code].every(valid);
}

const fallback = { mode: 'dpapi_fallback', tpmAvailable: false, requiresExplicitFallbackConsent: true };
export function createKeystore({ platform = process.platform, run = execute } = {}) {
  const ps = (action, slot = '', input) => run('powershell.exe', ['-NoProfile','-NonInteractive','-File',
    fileURLToPath(new URL('./keystore.ps1', import.meta.url)), action, slot], input);
  const mac = platform === 'darwin';
  const security = (...args) => run('/usr/bin/security', ...args);
  async function detectKeystoreCapability() {
    if (mac) {
      if (!await security(['default-keychain','-d','user'])) throw new Error(sanitizeError());
      return { mode: 'ftpm', tpmAvailable: true, label: 'macOS Keychain' };
    }
    if (platform !== 'win32') throw new Error(sanitizeError());
    const mode = await ps('detect').catch(() => 'unavailable');
    return mode === 'ftpm' ? { mode: 'ftpm', tpmAvailable: true, label: 'Windows TPM' } : fallback;
  }
  async function detectDpapi() {
    if (platform !== 'win32') return '不适用';
    try { return await ps('probe') === 'ready' ? '可用' : '不可用'; }
    catch { return '检测失败'; }
  }
  async function deviceInfo() {
    const uuid = mac ? (await run('/usr/sbin/ioreg',['-rd1','-c','IOPlatformExpertDevice']))
      .match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1] : await ps('uuid');
    if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(uuid) || /^(0+|f+)$/i.test(uuid.replaceAll('-','')))
      throw new Error(sanitizeError());
    return { fingerprint: createHash('sha256').update(uuid.toLowerCase()).digest('hex'),
      hostname: os.hostname(), os_info: os.type() + ' ' + os.release(), cpu_model: os.cpus()[0].model };
  }
  function slot(name) {
    const attributes = ['-s','com.antigravity.company-collab','-a',name];
    async function load() {
      if (mac) {
        const value = await security(['find-generic-password',...attributes,'-w']);
        return value === null ? null : JSON.parse(decode(value).toString());
      }
      const output = await ps('load',name);
      if (!output) return null;
      const record = JSON.parse(output);
      if (record.mode === 'dpapi_fallback') return JSON.parse(decode(record.data).toString());
      const cipher = createDecipheriv('aes-256-gcm',decode(record.data),decode(record.iv));
      cipher.setAuthTag(decode(record.tag));
      return JSON.parse(Buffer.concat([cipher.update(decode(record.encrypted)),cipher.final()]).toString());
    }
    async function save(value, { mode = 'ftpm', explicitFallbackConsent } = {}) {
      const data = Buffer.from(JSON.stringify(value));
      if (mac && mode === 'ftpm') {
        // 通过交互命令的 stdin 传递，避免密码出现在进程参数。
        await security(['-i'],'add-generic-password ' + attributes.join(' ') + ' -U -w ' + b64(data) + '\n');
        return;
      }
      if (platform !== 'win32') throw new Error(sanitizeError());
      let record;
      if (mode === 'ftpm') {
        // TPM 只封装随机 AES 密钥，避免 RSA 明文长度限制。
        const key = randomBytes(32), iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm',key,iv);
        const encrypted = Buffer.concat([cipher.update(data),cipher.final()]);
        record = { mode, data: b64(key), iv: b64(iv), tag: b64(cipher.getAuthTag()), encrypted: b64(encrypted) };
      } else if (mode === 'dpapi_fallback' && explicitFallbackConsent === true) {
        record = { mode, data: b64(data) };
      } else throw new Error(sanitizeError());
      await ps('save',name,JSON.stringify(record)+'\n');
    }
    const clear = () => mac ? security(['delete-generic-password',...attributes]) : ps('clear',name);
    return { save, load, clear };
  }
  const c = slot('credentials'), p = slot('pending');
  return { deviceInfo, detectKeystoreCapability, detectDpapi,
    saveCredentials: c.save, loadCredentials: c.load, clearCredentials: c.clear,
    savePendingPairing: p.save, loadPendingPairing: p.load, clearPendingPairing: p.clear };
}
export const { deviceInfo, detectKeystoreCapability, detectDpapi, saveCredentials, loadCredentials, clearCredentials,
  savePendingPairing, loadPendingPairing, clearPendingPairing } = createKeystore();
