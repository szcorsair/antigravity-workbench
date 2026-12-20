import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { hashAdminPassword } from './config.mjs';

const input = process.stdin;
if (input.isTTY) process.stderr.write('请输入新密码（隐藏输入）\n');
// 终端保留退格和行编辑功能，但不回显密码。
const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
const lines = createInterface({ input, output, terminal: !!input.isTTY, historySize: 0 });
let password = '';
for await (const line of lines) {
  password = line;
  break;
}
lines.close();
input.pause();
if (!password) {
  process.stderr.write('密码不能为空\n');
  process.exitCode = 1;
} else console.log(hashAdminPassword(password));
