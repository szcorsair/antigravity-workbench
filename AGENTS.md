# 项目架构与协作规则

## 1. 注入方式红线（仅限本地 CDP，严禁改写客户端）

- **唯一允许路线**：本项目固定采用本地回环 CDP（`--remote-debugging-port=0` + 用户私有 `DevToolsActivePort`）在运行时向官方客户端动态注入工作台增强样式、项目整理、用量分析、状态统计与协同扩展。
- **严禁触碰客户端包体**：
  - 严禁解包、修改、重打包或重签名 `/Applications/Antigravity.app`（含 `~/Applications` 及 `Insiders` 渠道）内的 `app.asar`、二进制文件、`Info.plist` 或派生克隆 `.app` 副本。
  - 严禁修改 `~/.antigravity/argv.json` 写入固定调试端口（如 `9222`/`9223`），避免在系统范围长期暴露固定端口。
  - 后台 CDP 注入守护进程（`core/daemon/`）严禁引入远程在线自更新链路；仅允许本项目桌面控制台与 `install.mjs sync` 从用户指定的本项目 GitHub 仓库（默认 `szcorsair/antigravity-workbench` 的 `main` 分支）拉取已验证的核心源码，并强制经 `core/manifest.json` SHA-256 完整性校验与 `core.prev` 回滚备份后热部署（默认保护目标机 `user/` 个人配置/分类卡与本地 `.git` 开发仓不被覆盖）。

## 2. 职责分层与桌面控制端边界（状态壳与业务解耦）

- **业务功能层（`core/`、`user/`）**：
  - 所有基础样式与焦点修正（`core/styles/`）、底栏与轮次统计（`core/daemon/protobuf.mjs`、`core/daemon/sqlite-metrics.mjs`、`core/runtime/50-telemetry-ui.js`）、项目分类整理（`core/runtime/68-project-organizer.js`）、用量分析（`core/daemon/usage-analytics.mjs`、`core/runtime/69-usage-analytics.js`）、嵌入式「工作台增强」设置面板（`core/runtime/75-settings-ui.js`）以及协同/家庭上报模块均只在源码仓库维护；界面语言与外观主题由官方客户端原生提供。
  - 部署目标固定为 `~/.gemini/antigravity/workbench-theme`，由后台守护服务 `com.antigravity.workbench-theme` 负责连接与重连注入。
- **跨平台桌面控制端 APP（`macos-app/` -> `Antigravity 控制台.app`、`windows-app/` -> `Antigravity 控制台.exe`）**：
  - **纯状态、GitHub 同步与部署壳层**：控制端 APP 仅负责展示客户端/CDP/守护服务/注入/云端同步状态、检测源码与运行目录差异、按手动或 5 分钟周期触发 GitHub 同步（含零预装冷启动引导），并调用本仓库 `install.mjs` 执行同步（`sync`）、快速部署（`install`）、CDP 启动/重启（`relaunch`）、单次重注入（`verify`）、回滚（`rollback`）与停用还原（`uninstall`）。
  - **禁止内置业务功能**：严禁将主题 CSS、前端注入脚本、词典数据或具体模块功能开关硬编码进控制端 APP，确保后续增改任何业务功能时无需改动或重编译控制端 APP，点按「立即从 GitHub 更新」/「快速部署」或等待 5 分钟自动更新即可同步热生效。

## 3. 增改功能与快速部署规范

1. 在工作区修改 `core/` 或 `user/` 下对应模块后，先运行 `npm run check && npm test` 完成语法与回归校验。
2. 通过 `Antigravity 控制台.app` 点击「快速部署」（或执行 `node install.mjs install`）自动重建 `core/manifest.json`、备份上一版至 `core.prev`、同步至 `~/.gemini/antigravity/workbench-theme` 并即时向已打开的客户端窗口热注入生效（默认保留运行目录 `user/config.json` 中用户在面板内调整的开关）。
3. 若同步更新了 `install.mjs` 子命令，同步修正其帮助输出与对应测试（`tests/`），严禁保留已废弃子命令残留。
4. **完成后自动推送 GitHub**：每次功能或改动完成、通过 `npm run check && npm test` 校验并完成本地部署验活（确保涉及 `core/` 改动时 `core/manifest.json` 已同步更新）后，直接将本次任务相关改动提交并推送到 `origin main`，**不再询问用户是否需要推送**。推送前须确认未夹带密钥、个人配置或与本次任务无关的未完成修改；严禁使用 `--force` 强推或改写远程历史；若遇远端冲突、网络/权限异常或校验未通过，立即中止推送并向用户说明原因。
