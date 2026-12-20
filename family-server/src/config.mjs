import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const rules = JSON.parse(readFileSync(new URL('../config.zh.json', import.meta.url), 'utf8'));
export const defaults = Object.fromEntries(Object.entries(rules.可编辑阈值).map(([key, [, value]]) => [key, value]));
const format = /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/;

export function hashAdminPassword(password) {
  if (!password) throw new Error('密码不能为空');
  const salt = randomBytes(16).toString('hex');
  return ['scrypt', salt, scryptSync(password, salt, 64).toString('hex')].join('$');
}

export function verifyAdminPassword(password, hash) {
  if (!format.test(hash)) return false;
  const [, salt, digest] = hash.split('$');
  return timingSafeEqual(scryptSync(password, salt, 64), Buffer.from(digest, 'hex'));
}

export function hostName(value) {
  return value?.toLowerCase().replace(/:\d+$/, '');
}

export function loadConfig(env = process.env) {
  const reportHost = hostName(env.REPORT_HOST);
  const adminHost = hostName(env.ADMIN_HOST);
  const port = Number(env.PORT || rules.监听端口);
  if (![reportHost, adminHost].every(h => h && /^[a-z0-9.-]+$/.test(h)) || reportHost === adminHost)
    throw new Error('请设置两个不同的 REPORT_HOST 和 ADMIN_HOST');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT 无效');
  if (!format.test(env.ADMIN_PASSWORD_HASH)) throw new Error('请用 set-password.mjs 生成 ADMIN_PASSWORD_HASH');
  return { reportHost, adminHost, port, bindHost: env.BIND_HOST || rules.监听地址,
    dbPath: env.DB_PATH || resolve('data/family.db'), passwordHash: env.ADMIN_PASSWORD_HASH,
    insecure: env.ALLOW_INSECURE_COOKIE === '1', trustCF: env.TRUST_PROXY_CF === '1' };
}
