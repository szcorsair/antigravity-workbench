import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, openSync, closeSync } from 'node:fs';
import { dirname } from 'node:path';
import { defaults, rules } from './config.mjs';

export function openDb(path) {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
  }
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS members(
      id INTEGER PRIMARY KEY, display_name TEXT NOT NULL, email TEXT UNIQUE NOT NULL CHECK(email=lower(email)),
      is_primary INTEGER NOT NULL DEFAULT 0, notes TEXT NOT NULL DEFAULT '', created_at_ms INTEGER, updated_at_ms INTEGER);
    CREATE TABLE IF NOT EXISTS pending_devices(
      device_id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, member_id INTEGER NOT NULL REFERENCES members ON DELETE CASCADE,
      email TEXT, hostname TEXT, platform TEXT, arch TEXT, sources_json TEXT, is_family_dedicated INTEGER,
      last_ip TEXT, ip_country TEXT, created_at_ms INTEGER, expires_at_ms INTEGER);
    CREATE TABLE IF NOT EXISTS devices(
      device_id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, member_id INTEGER NOT NULL REFERENCES members,
      email TEXT, display_label TEXT, hostname TEXT, platform TEXT, arch TEXT, sources_json TEXT,
      is_family_dedicated INTEGER, can_report_quota INTEGER, collab_enabled INTEGER NOT NULL DEFAULT 0,
      collab_sync_rules INTEGER NOT NULL DEFAULT 1, revoked_at_ms INTEGER, approved_at_ms INTEGER,
      last_seen_ms INTEGER, last_ip TEXT, ip_country TEXT);
    CREATE TABLE IF NOT EXISTS device_organizers(
      device_id TEXT PRIMARY KEY REFERENCES devices ON DELETE CASCADE,
      member_id INTEGER NOT NULL REFERENCES members ON DELETE CASCADE,
      config_json TEXT NOT NULL,
      project_ids_json TEXT NOT NULL DEFAULT '[]',
      updated_at_ms INTEGER NOT NULL,
      updated_by_device_id TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS device_organizers_member ON device_organizers(member_id);
    CREATE TABLE IF NOT EXISTS usage_hourly(
      device_id TEXT REFERENCES devices, source TEXT, hour_bucket TEXT, model TEXT, pool_key TEXT,
      in_tok INTEGER, cache_read INTEGER, cache_write INTEGER, out_tok INTEGER, think_tok INTEGER,
      calls INTEGER, est_cost_usd REAL, weighted_tok INTEGER, updated_at_ms INTEGER,
      PRIMARY KEY(device_id,source,hour_bucket,model));
    CREATE INDEX IF NOT EXISTS usage_time ON usage_hourly(hour_bucket,pool_key);
    CREATE TABLE IF NOT EXISTS quota_snapshots(
      id INTEGER PRIMARY KEY AUTOINCREMENT, pool_key TEXT, cycle_key TEXT, cycle_start_ms INTEGER,
      reset_at_ms INTEGER, remaining_pct REAL, used_pct REAL, reported_cost_usd REAL, reported_weighted_tok INTEGER,
      reported_calls INTEGER, observed_at_ms INTEGER, device_id TEXT REFERENCES devices);
    CREATE INDEX IF NOT EXISTS quota_time ON quota_snapshots(pool_key,observed_at_ms);
    CREATE TABLE IF NOT EXISTS drop_events(
      id INTEGER PRIMARY KEY AUTOINCREMENT, pool_key TEXT, cycle_key TEXT, start_ms INTEGER, end_ms INTEGER,
      drop_pct REAL, reported_cost_delta_usd REAL, reported_weighted_delta INTEGER,
      unattributed_pct REAL, reason TEXT, created_at_ms INTEGER);
    CREATE TABLE IF NOT EXISTS chat_conversations(
      device_id TEXT NOT NULL REFERENCES devices,
      source TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      member_id INTEGER NOT NULL REFERENCES members,
      workspace_name TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(device_id,source,conversation_id));
    CREATE INDEX IF NOT EXISTS chat_conv_member_time ON chat_conversations(member_id,updated_at_ms);
    CREATE TABLE IF NOT EXISTS chat_messages(
      device_id TEXT NOT NULL REFERENCES devices,
      source TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      step_idx INTEGER NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user','assistant')),
      created_at_ms INTEGER NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      content_truncated INTEGER NOT NULL DEFAULT 0,
      original_chars INTEGER NOT NULL DEFAULT 0,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      model TEXT NOT NULL DEFAULT '',
      received_at_ms INTEGER NOT NULL,
      PRIMARY KEY(device_id,source,conversation_id,step_idx),
      FOREIGN KEY(device_id,source,conversation_id)
        REFERENCES chat_conversations(device_id,source,conversation_id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS chat_msg_time ON chat_messages(created_at_ms);
    CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY, value_json TEXT, updated_at_ms INTEGER);
  `);
  transaction(db, () => {
    for (const [table, columns] of Object.entries({
      members: { quota_limit_pct: 'REAL' },
      devices: { collab_enabled: 'INTEGER NOT NULL DEFAULT 0', collab_sync_rules: 'INTEGER NOT NULL DEFAULT 1' },
      quota_snapshots: {
        remaining_5h_pct: 'REAL', reset_5h_at_ms: 'INTEGER',
        observed_cost_usd: 'REAL', observed_weighted_tok: 'INTEGER'
      }
    })) {
      const existing = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
      for (const [name,type] of Object.entries(columns))
        if (!existing.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  });
  return db;
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function prune(db, now) {
  const cutoff = now - rules.数据保留天数 * 86400000;
  db.prepare('DELETE FROM pending_devices WHERE expires_at_ms<=?').run(now);
  db.prepare('DELETE FROM usage_hourly WHERE hour_bucket<?').run(new Date(cutoff).toISOString());
  db.prepare('DELETE FROM quota_snapshots WHERE observed_at_ms<?').run(cutoff);
  db.prepare('DELETE FROM drop_events WHERE end_ms<?').run(cutoff);
  // 聊天记录表（chat_conversations / chat_messages）按配置永久保存，不参与定期清理。
}

export function settings(db) {
  return { ...defaults, ...Object.fromEntries(db.prepare('SELECT * FROM app_settings').all()
    .map(row => [row.key, JSON.parse(row.value_json)])) };
}

const numeric = ['in_tok','cache_read','cache_write','out_tok','think_tok','calls','est_cost_usd','weighted_tok','updated_at_ms'];
export const upsertUsage = `INSERT INTO usage_hourly VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(device_id,source,hour_bucket,model) DO UPDATE SET
  ${numeric.map(k => k+'=MAX('+k+',excluded.'+k+')').join(',')}`;

export function members(db) {
  return db.prepare('SELECT id, display_name displayName,email,is_primary isPrimary,notes,quota_limit_pct quotaLimitPct FROM members').all()
    .map(m => ({ ...m, isPrimary: !!m.isPrimary }));
}

export function devices(db, pending = false) {
  const extra = pending ? 'created_at_ms createdAtMs, expires_at_ms expiresAtMs' :
    'display_label displayLabel,can_report_quota canReportQuota,collab_enabled collabEnabled,collab_sync_rules collabSyncRules,approved_at_ms approvedAtMs,revoked_at_ms revokedAtMs,last_seen_ms lastSeenMs';
  return db.prepare(`SELECT device_id deviceId,member_id memberId,email,hostname,platform,arch,sources_json,
    is_family_dedicated isFamilyDedicated,last_ip lastIp,ip_country ipCountry,${extra}
    FROM ${pending ? 'pending_devices' : 'devices'}`).all().map(({ sources_json, ...d }) => ({
      ...d, sources: JSON.parse(sources_json), isFamilyDedicated: !!d.isFamilyDedicated,
      canReportQuota: !!d.canReportQuota, collabEnabled: !!d.collabEnabled,
      collabSyncRules: d.collabSyncRules == null ? true : !!d.collabSyncRules,
      status: pending ? 'pending' : d.revokedAtMs ? 'revoked' : 'approved'
    }));
}
