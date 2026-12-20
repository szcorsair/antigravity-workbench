import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const rules = JSON.parse(readFileSync(new URL('../config.zh.json', import.meta.url), 'utf8'));
export const defaults = Object.fromEntries(Object.entries(rules.可编辑阈值).map(([key, [, value]]) => [key, value]));

export function adminEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  const [local, domain, extra] = email.split('@');
  if (email.length > 254 || !domain || extra !== undefined || local.length > 64
    || !/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local)
    || !domain.includes('.') || !domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return email;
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
  const team = env.CF_ACCESS_TEAM_DOMAIN?.trim().toLowerCase().replace(/\/$/, '');
  const cfAccessTeamDomain = team?.startsWith('https://') ? team : 'https://' + team;
  if (!/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(cfAccessTeamDomain))
    throw new Error('CF_ACCESS_TEAM_DOMAIN 无效');
  const cfAccessAud = env.CF_ACCESS_AUD?.trim();
  if (!cfAccessAud || !/^[a-zA-Z0-9._-]{16,128}$/.test(cfAccessAud)) throw new Error('CF_ACCESS_AUD 无效');
  const emails = env.CF_ACCESS_ALLOWED_EMAILS?.trim();
  const cfAccessAllowedEmails = emails ? [...new Set(emails.split(',').map(adminEmail))] : [];
  if (cfAccessAllowedEmails.includes(null)) throw new Error('CF_ACCESS_ALLOWED_EMAILS 无效');
  return { reportHost, adminHost, port, bindHost: env.BIND_HOST || rules.监听地址,
    dbPath: env.DB_PATH || resolve('data/family.db'), cfAccessTeamDomain, cfAccessAud,
    cfAccessAllowedEmails, trustCF: env.TRUST_PROXY_CF === '1' };
}
