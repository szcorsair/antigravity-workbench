import { createPublicKey, verify } from 'node:crypto';
import { adminEmail, rules } from './config.mjs';

export class CfAccessError extends Error {
  constructor(code = 401, error = 'unauthorized', cause) {
    super(error, { cause });
    this.code = code;
    this.error = error;
  }
}

const validKid = kid => typeof kid === 'string' && kid.length <= 128 && kid.trim().length > 0;
const base64url = s => /^[A-Za-z0-9_-]+$/.test(s) && Buffer.from(s, 'base64url').toString('base64url') === s;

function tokenFrom(headers) {
  const assertion = headers['cf-access-jwt-assertion'];
  const values = assertion !== undefined
    ? [assertion].flat().flatMap(value => value.split(',')).map(value => value.trim())
    : (headers.cookie ?? '').split(';').map(item => item.trim())
      .filter(item => item.startsWith('CF_Authorization=')).map(item => item.slice('CF_Authorization='.length));
  const [token] = values;
  if (!token || token.length > 8192 || values.some(value => value !== token)) throw new CfAccessError();
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every(base64url)) throw new CfAccessError();
  return parts;
}

function jsonObject(part) {
  try {
    const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CfAccessError();
    return value;
  } catch (error) {
    if (error instanceof SyntaxError) throw new CfAccessError();
    throw error;
  }
}

export function createCfAccessVerifier(config, options = {}) {
  const { fetchCerts = fetch, now = Date.now } = options;
  const url = config.cfAccessTeamDomain + '/cdn-cgi/access/certs';
  let keys = new Map();
  let expiresAt = 0;
  let lastAttempt = -Infinity;
  let refreshing;

  async function refresh() {
    lastAttempt = now();
    try {
      const response = await fetchCerts(url, {
        signal: AbortSignal.timeout(rules.CF公钥请求超时毫秒), redirect: 'error'
      });
      if (response.status !== 200) throw new Error('JWKS HTTP ' + response.status);
      const data = await response.json();
      if (!Array.isArray(data?.keys)) throw new Error('缺少 JWKS keys');
      const next = new Map();
      for (const jwk of data.keys) {
        if (jwk?.kty !== 'RSA' || !validKid(jwk.kid) || typeof jwk.n !== 'string'
          || typeof jwk.e !== 'string' || !base64url(jwk.n) || !base64url(jwk.e)) continue;
        next.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
      }
      if (!next.size) throw new Error('无可用 RSA 公钥');
      keys = next;
      expiresAt = now() + rules.CF公钥缓存分钟 * 60000;
    } catch (cause) {
      throw new CfAccessError(503, 'auth_unavailable', cause);
    }
  }

  async function keyFor(kid) {
    const time = now();
    if (time < expiresAt && keys.has(kid)) return keys.get(kid);
    // 冷启动、轮换和上游故障共用冷却窗口，避免随机 kid 触发连续拉取。
    if (!refreshing && time - lastAttempt >= rules.CF公钥刷新最小间隔秒 * 1000) {
      refreshing = refresh().finally(() => { refreshing = undefined; });
    }
    if (refreshing) await refreshing;
    if (now() >= expiresAt) throw new CfAccessError(503, 'auth_unavailable');
    if (!keys.has(kid)) throw new CfAccessError();
    return keys.get(kid);
  }

  async function verifyRequest(req) {
    const [headerB64, payloadB64, sigB64] = tokenFrom(req.headers);
    const { alg, kid } = jsonObject(headerB64);
    if (alg !== 'RS256' || !validKid(kid)) throw new CfAccessError();
    const key = await keyFor(kid);
    if (!verify('RSA-SHA256', Buffer.from(headerB64 + '.' + payloadB64), key, Buffer.from(sigB64, 'base64url')))
      throw new CfAccessError();

    const payload = jsonObject(payloadB64);
    const { iss, aud, exp, nbf, iat, type } = payload;
    const email = adminEmail(payload.email);
    const nowSec = now() / 1000;
    const skew = rules.CF令牌时钟容差秒;
    if (iss !== config.cfAccessTeamDomain || !(Array.isArray(aud) ? aud.includes(config.cfAccessAud) : aud === config.cfAccessAud)
      || !Number.isFinite(exp) || nowSec >= exp + skew
      || (nbf !== undefined && (!Number.isFinite(nbf) || nowSec + skew < nbf))
      || (iat !== undefined && (!Number.isFinite(iat) || iat > nowSec + skew))
      || (type !== undefined && type !== 'app') || !email) throw new CfAccessError();
    if (config.cfAccessAllowedEmails.length && !config.cfAccessAllowedEmails.includes(email))
      throw new CfAccessError(403, 'forbidden');
    return { email, sub: payload.sub ?? null, exp };
  }

  return { verifyRequest };
}
