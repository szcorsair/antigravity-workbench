#!/usr/bin/env node
import { loadConfig } from '../lib/config.mjs';
import { createCollabClient } from '../lib/collab-client.mjs';
import { createKeystore, sanitizeError } from '../lib/hw-keystore.mjs';

function parseArgs(argv) {
  const [cmd = '', ...rest] = argv;
  const flags = {};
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
    }
  }
  return { cmd, flags };
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (!['handoff', 'accept', 'list', 'note'].includes(cmd)) {
    console.error('用法：task-cli.mjs <handoff|accept|list|note> [--task <编号>] [--summary <小结>] [--content <备注>]');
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

  const print = (data,indent) => console.log(JSON.stringify(client.sanitizePayload(data),null,indent));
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
    await client.addNote(taskId, { note_kind: 'handoff', content: '待老板验收：' + summary });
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
  console.error(sanitizeError(err));
  process.exit(1);
});
