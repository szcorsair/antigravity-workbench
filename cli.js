#!/usr/bin/env node
'use strict';

const { parseArgs } = require('node:util');
const { build } = require('./src/build.cjs');

const usage = `Antigravity Workbench

  node cli.js build [--app 路径] [--output 路径] [--localization 路径] [--kit 路径] [--tw]

默认原应用：/Applications/Antigravity.app
默认输出：dist/Antigravity Workbench.app
默认上游：.upstreams/antigravity2-cn 和 .upstreams/agy-kit
--tw 使用繁体中文宿主词库
`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      app: { type: 'string', default: '/Applications/Antigravity.app' },
      output: { type: 'string', default: 'dist/Antigravity Workbench.app' },
      localization: { type: 'string', default: '.upstreams/antigravity2-cn' },
      kit: { type: 'string', default: '.upstreams/agy-kit' },
      tw: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help || positionals.length === 0) {
    process.stdout.write(usage);
  } else {
    if (positionals.length !== 1 || positionals[0] !== 'build') {
      throw new Error('使用 node cli.js --help 查看可用命令。');
    }
    const { output, version } = build(values);
    console.log(`已构建 Antigravity ${version} 增强版：${output}`);
  }
} catch (error) {
  const details = error.stderr?.toString().trim();
  console.error(details ? `${error.message}\n${details}` : error.message);
  process.exitCode = 1;
}
