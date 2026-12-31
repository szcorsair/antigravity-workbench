#!/usr/bin/env node
import { isDeepStrictEqual } from 'node:util';
import { loadConfig } from '../lib/config.mjs';
import { createCollabClient } from '../lib/collab-client.mjs';
import { createKeystore, sanitizeError } from '../lib/hw-keystore.mjs';

const CHANGE_FLAGS = new Set([
  'shop', 'title', 'summary', 'detail', 'owner', 'item', 'campaign',
  'before-json', 'after-json', 'evidence-refs-json', 'due-date'
]);
const MOBILE_RE = /(?<!\d)(?:\+?86[- ]?)?(1[3-9]\d)[- ]?\d{4}[- ]?(\d{4})(?!\d)/;
const FINANCE_TERMS = [
  '成本', '底价', '毛利', '净利', '利润', '进货', '房租', '人工费', '税费', '固定费',
  '采购价', '采购成本', '采购底价', '支付宝手续费', '支付宝费率', '保本', '余留', '边际',
  '亏损额', '全成本留存', '未录成本', '实账锚点', '固定费清单', '窗口分摊', '单均毛利',
  'metric.v1_company_month'
];
const FINANCE_TOKENS = new Set([
  'profit_truth_v1', 'purchase_cost', 'gross_profit', 'gross_margin', 'gross_margin_5',
  'profit_margin', 'profit_margin_5', 'fixed_cost', 'fixed_rate', 'fixed_rate_pct',
  'pack_cost', 'ship_cost', 'tax_cost', 'alipay_fee', 'break_even_roi', 'breakeven_roi',
  'retained_after_ad', 'retained_after_ad_pct', 'retained_after_ad_rate', 'marginal_retained',
  'full_cost_retained', 'unit_cost_band', 'avg_unit_cost', 'zero_big_rate', 'matched_fee',
  'unmatched_fee', 'recorded_gp', 'fixed_cost_alloc', 'retained_rate', 'zero_big_retained',
  'zero_big_fixed', 'gross_costed', 'net_costed', 'net_uncosted', 'uncosted_exposure',
  'big_alipay', 'profit_pack_ids', 'shop_avg_regular_margin', 'thin_margin_floor',
  'thin_margin_ceil', 'marginal_rate'
]);
const DENIED_KEYS = new Set([
  ...FINANCE_TOKENS, 'fixed', 'rates', 'purchase', 'pack', 'shipping', 'platform', 'other',
  'tax', 'profit', 'gap', 'regular_change', 'full_change'
]);
const NUMERIC_ID_KEYS = new Set([
  'item_id', 'campaign_id', 'target_id', 'item_key', 'plan_id', 'action_id', 'watch_id',
  'note_id', 'manual_id', 'task_id', 'adgroup_id', 'order_id', 'refund_id', 'punish_id'
]);

function parseArgs(argv) {
  const [cmd = '', ...rest] = argv;
  const flags = {};
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next != null && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { cmd, flags, positionals };
}

function exitInvalid(message) {
  console.error(message);
  process.exit(2);
}

function parseJsonObject(raw, label) {
  let data;
  let unsafeBigInt = false;
  try {
    data = JSON.parse(raw, (_key, value, ctx) => {
      if (typeof value === 'number' && ctx?.source && /^-?\d+$/.test(ctx.source)) {
        if (!Number.isSafeInteger(value) || String(value) !== String(BigInt(ctx.source))) {
          unsafeBigInt = true;
        }
      }
      return value;
    });
  } catch { exitInvalid(`${label} 必须为合法 JSON 对象。`); }
  if (unsafeBigInt) {
    exitInvalid(`${label} 包含超出安全精度范围的长整数编号，请改用字符串传入。`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    exitInvalid(`${label} 必须为合法 JSON 对象。`);
  }
  return data;
}

function parseJsonStringArray(raw, label) {
  let data;
  try { data = JSON.parse(raw); }
  catch { exitInvalid(`${label} 必须为合法 JSON 字符串数组。`); }
  if (!Array.isArray(data) || !data.every((item) => typeof item === 'string' && item.trim().length > 0)) {
    exitInvalid(`${label} 必须为非空字符串数组。`);
  }
  return data.map((item) => item.trim());
}

function parsePositiveId(raw, label) {
  const value = String(raw || '').trim();
  if (!/^[1-9]\d*$/.test(value)) exitInvalid(`${label} 必须为正整数编号。`);
  const num = Number(value);
  return Number.isSafeInteger(num) ? num : value;
}

function normalizeNode(node) {
  if (typeof node === 'string') return node.normalize('NFKC');
  if (Array.isArray(node)) return node.map(normalizeNode);
  if (node && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k.normalize('NFKC'), normalizeNode(v)]));
  }
  return node;
}

function secretVariants(secret) {
  if (typeof secret !== 'string' || secret.length < 6) return [];
  const encoded = encodeURIComponent(secret);
  const bytes = Buffer.from(secret);
  return [...new Set([
    secret, encoded, encoded.replaceAll('%20', '+'),
    bytes.toString('base64'), bytes.toString('base64url'), bytes.toString('base64').replace(/=+$/, '')
  ])];
}

function containsAnySecret(node, variants) {
  if (!variants.length || node == null) return false;
  if (typeof node === 'string' || typeof node === 'number') {
    const text = String(node);
    const norm = text.normalize('NFKC');
    return variants.some((v) => text.includes(v) || norm.includes(v));
  }
  if (Array.isArray(node)) return node.some((item) => containsAnySecret(item, variants));
  if (typeof node === 'object') {
    return Object.entries(node).some(([k, v]) => containsAnySecret(k, variants) || containsAnySecret(v, variants));
  }
  return false;
}

function hasUnsafeLedgerContent(node, keyName = '') {
  if (node == null) return false;
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    const text = String(node).normalize('NFKC');
    const lower = text.toLowerCase();
    if (FINANCE_TERMS.some((term) => lower.includes(term))) return true;
    const tokens = lower.match(/[a-z0-9_]+/g) ?? [];
    if (tokens.some((token) => FINANCE_TOKENS.has(token))) return true;
    const isNumericId = NUMERIC_ID_KEYS.has(keyName) && /^[0-9]+$/.test(text);
    if (!isNumericId && MOBILE_RE.test(text)) return true;
    return false;
  }
  if (Array.isArray(node)) {
    return node.some((item) => hasUnsafeLedgerContent(item));
  }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      const normKey = String(k).normalize('NFKC').toLowerCase();
      if (DENIED_KEYS.has(normKey) || hasUnsafeLedgerContent(k)) return true;
      if (hasUnsafeLedgerContent(v, normKey)) return true;
    }
  }
  return false;
}

function isSameChangeRecord(row, { shop_code, item_id, title }) {
  if (!row || typeof row !== 'object') return false;
  if (item_id !== undefined && row.shop_code === shop_code && String(row.item_id ?? '') === String(item_id)) {
    return true;
  }
  return typeof row.title === 'string' && row.title.trim().toLowerCase() === title.trim().toLowerCase();
}

async function main() {
  const { cmd, flags, positionals } = parseArgs(process.argv.slice(2));
  if (!['handoff', 'accept', 'list', 'note', 'change'].includes(cmd)) {
    console.error('用法：task-cli.mjs <handoff|accept|list|note|change> [--task <编号>] [--summary <小结>] [--content <备注>]');
    process.exit(2);
  }
  const config = loadConfig();
  if (!config.serverUrl) {
    console.error('请先在公司协同中保存公司服务器地址。');
    process.exit(1);
  }
  const keystore = createKeystore();
  const client = createCollabClient({ serverUrl: config.serverUrl, keystore });
  await client.restore();
  const st = client.state();
  if (!st.bound) {
    console.error('本机尚未绑定公司协同，请先完成配对。');
    process.exit(1);
  }

  const print = (data, indent) => console.log(JSON.stringify(client.sanitizePayload(data), null, indent));
  if (cmd === 'list') {
    const rows = await client.listTasks({ entry_kind: 'task', limit: 30 });
    const out = rows.map((r) => ({
      task_id: client.safeText(r.task_id),
      title: client.safeText(r.title),
      status: client.safeText(r.status),
      owner_code: client.safeText(r.owner_code)
    }));
    print({ ok: true, member: st.memberCode, tasks: out }, 2);
    return;
  }

  if (cmd === 'change') {
    if (positionals.length > 0) exitInvalid('不支持多余位置参数，请按 --参数名 值 格式传入。');
    for (const key of Object.keys(flags)) {
      if (!CHANGE_FLAGS.has(key)) exitInvalid('存在不支持的参数名或格式，请按 --参数名 值 格式传入。');
    }
    const title = typeof flags.title === 'string' ? flags.title.trim() : '';
    const summary = typeof flags.summary === 'string' ? flags.summary.trim() : '';
    if (!title) exitInvalid('请提供改动标题（--title）。');
    if (!summary) exitInvalid('请提供改动摘要（--summary）。');

    const ownerCode = typeof flags.owner === 'string' && flags.owner.trim() ? flags.owner.trim() : st.memberCode;
    if (!/^[\w-]{1,64}$/.test(ownerCode)) exitInvalid('请提供合法的主责人编码（--owner）。');
    const payload = {
      entry_kind: 'change',
      title,
      summary,
      owner_code: ownerCode
    };
    if (flags.shop !== undefined) {
      const shop = typeof flags.shop === 'string' ? flags.shop.trim() : '';
      if (!/^[\w-]{1,64}$/.test(shop)) exitInvalid('请提供合法的店铺编码（--shop）。');
      payload.shop_code = shop;
    }
    if (flags.detail !== undefined) {
      const detail = typeof flags.detail === 'string' ? flags.detail.trim() : '';
      if (!detail) exitInvalid('明细内容不能为空（--detail）。');
      payload.detail = detail;
    }
    if (flags.item !== undefined) payload.item_id = parsePositiveId(flags.item, '--item');
    if (flags.campaign !== undefined) payload.campaign_id = parsePositiveId(flags.campaign, '--campaign');
    if (flags['before-json'] !== undefined) {
      if (typeof flags['before-json'] !== 'string') exitInvalid('--before-json 必须为合法 JSON 对象。');
      payload.before_snapshot = parseJsonObject(flags['before-json'], '--before-json');
    }
    if (flags['after-json'] !== undefined) {
      if (typeof flags['after-json'] !== 'string') exitInvalid('--after-json 必须为合法 JSON 对象。');
      payload.after_snapshot = parseJsonObject(flags['after-json'], '--after-json');
    }
    if (flags['evidence-refs-json'] !== undefined) {
      if (typeof flags['evidence-refs-json'] !== 'string') exitInvalid('--evidence-refs-json 必须为非空字符串数组。');
      payload.evidence_refs = parseJsonStringArray(flags['evidence-refs-json'], '--evidence-refs-json');
    }
    if (flags['due-date'] !== undefined) {
      const due = typeof flags['due-date'] === 'string' ? flags['due-date'].trim() : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) exitInvalid('--due-date 必须为 YYYY-MM-DD 格式。');
      payload.due_date = due;
    }

    const normalizedPayload = normalizeNode(payload);
    const device = await keystore.deviceInfo();
    const fpVariants = secretVariants(device?.fingerprint);
    if (!isDeepStrictEqual(client.sanitizePayload(payload), payload) ||
        !isDeepStrictEqual(client.sanitizePayload(normalizedPayload), normalizedPayload) ||
        containsAnySecret(payload, fpVariants)) {
      exitInvalid('改动内容含敏感凭据，已拒绝写入共享改动账本。');
    }
    if (hasUnsafeLedgerContent(payload)) {
      exitInvalid('改动内容含财务敏感词或未脱敏手机号，已拒绝写入共享改动账本。');
    }

    const dupQuery = { title };
    if (payload.shop_code !== undefined) dupQuery.shop_code = payload.shop_code;
    if (payload.item_id !== undefined) dupQuery.item_id = payload.item_id;
    const duplicates = await client.checkDuplicate(dupQuery);
    const list = Array.isArray(duplicates) ? duplicates : [];
    const exactHits = list.filter((row) => isSameChangeRecord(row, payload));
    if (exactHits.length > 0) {
      console.error(JSON.stringify(client.sanitizePayload({
        ok: false,
        duplicate: true,
        error: '共享改动账本已存在相同未归档记录，已拦截防重录。',
        duplicates: exactHits.map((r) => ({
          task_id: r.task_id,
          title: r.title,
          shop_code: r.shop_code ?? null,
          item_id: r.item_id ?? null
        }))
      })));
      process.exit(2);
    }

    const created = await client.createTask(payload);
    if (created?.created === false || created?.duplicate_warning) {
      console.error(JSON.stringify(client.sanitizePayload({
        ok: false,
        duplicate: true,
        error: '服务端查重命中相同未归档记录，已拦截防重录。',
        duplicates: (Array.isArray(created.duplicates) ? created.duplicates : []).map((r) => ({
          task_id: r.task_id,
          title: r.title,
          shop_code: r.shop_code ?? null,
          item_id: r.item_id ?? null
        }))
      })));
      process.exit(2);
    }

    print({
      ok: true,
      action: 'change',
      task_id: created.task_id,
      entry_kind: 'change',
      shop_code: created.shop_code ?? null,
      title: created.title,
      status: created.status,
      similar_count: list.length
    });
    return;
  }

  const taskId = String(flags.task || '').trim();
  if (!/^[\w-]{1,48}$/.test(taskId)) {
    console.error('请提供合法的任务编号（--task）。');
    process.exit(2);
  }

  if (cmd === 'handoff') {
    const summary = String(flags.summary || '').trim();
    if (!summary || client.sanitizePayload(summary) !== summary) {
      console.error('请提供不含敏感信息的简短完工小结（--summary）。');
      process.exit(2);
    }
    await client.addNote(taskId, { note_kind: 'handoff', content: '待验收：' + summary });
    await client.updateTask(taskId, { status: config.handoffStatus });
    print({ ok: true, action: 'handoff', task_id: taskId, status: config.handoffStatus });
    return;
  }

  if (cmd === 'accept') {
    await client.archiveTask(taskId);
    print({ ok: true, action: 'accept', task_id: taskId, status: 'archived' });
    return;
  }

  if (cmd === 'note') {
    const content = String(flags.content || '').trim();
    const kind = ['progress', 'remark', 'handoff', 'boss_note'].includes(flags.kind) ? flags.kind : 'progress';
    if (!content || client.sanitizePayload(content) !== content) {
      console.error('请提供不含敏感信息的备注内容（--content）。');
      process.exit(2);
    }
    await client.addNote(taskId, { note_kind: kind, content });
    print({ ok: true, action: 'note', task_id: taskId, kind });
  }
}

main().catch((err) => {
  console.error(err?.serverError || sanitizeError(err));
  process.exit(1);
});
