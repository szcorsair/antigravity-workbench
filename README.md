# Antigravity Workbench Theme

免改官方应用包的 Antigravity 本地 CDP 增强套件（Node.js `>=22.13.0`，零第三方依赖）。围绕**单一数据源（`UnifiedTelemetrySnapshot`）**融合 Codex 昼夜主题、顶栏三胶囊、融合底栏四详卡、每轮对话尾标与全面中文 Web UI 汉化。

## 核心功能

- **统一遥测数据层（Single Source of Truth）**：守护进程通过只读 SQLite/WAL（`core/daemon/protobuf.mjs` + `sqlite-metrics.mjs`）与只读本地回环 LS 接口（`core/daemon/quota-client.mjs`，兼容 `2.34.0+` `daemon/*.json` PID+端口双校验与 `<=2.33.x` 传统模式）产出唯一一份 `UnifiedTelemetrySnapshot` 并经 CDP 推给所有视图；对不支持项（如无独立 Argon 池或离线上下文构成）诚实降级，绝不估算造数。
- **顶栏三胶囊**：挂载于标题栏右侧原生控件前，平铺展示 **Gemini 池额度**、**Claude 池额度** 与 **实时生成速度（`tok/s`）** 三个微边框胶囊及悬停/点击详卡，支持首页无会话显示与窄屏防遮挡折叠。
- **输入框融合底栏与四张详卡**：保留 Codex 四态状态灯、昼夜纯白/炭灰配色、`/compact` 提示与宽屏内嵌 / 窄屏或详细模式底部虚线独立行自适应；内部提供 **速度**（波形⇄像素猫切换）、**Token 缓存**（显式缓存命中率胶囊）、**额度**（5h/周倒计时、燃烧率耗尽预测与双数字/自动/角标切换）、**上下文**（轮次/步数 5 分类抽屉、宿主 8 分类或 SQLite 降级构成、统一 `>=75%` 黄 / `>=90%` 红预警）4 段独立触发与详卡。
- **每轮对话尾部统计小标（`.ag-turn-metrics`）**：在每条助手回复底部操作栏左侧展示当轮模型、解码速度、累计 Token、缓存命中率与步数，悬停查看当轮明细。
- **全面中文界面汉化（`i18n`）**：合并 `5,400+` 分模块词条并内置纯 CDP 动态汉化引擎（正则模板、Shadow DOM 穿透、Tooltip/`aria-label` 属性翻译、Sidecar/Swarm 子目标同步、代码区与遥测数值隔离），支持 `user/i18n.override.json` 覆盖或随时一键切回英文（窗口内全量 Web UI 汉化，macOS 原生顶部系统菜单与托盘遵循零改包边界保持原样）。
- **Codex 昼夜主题与嵌入式设置面板**：纯白浅色（`codex-pure-white`）与中性炭灰深色（`codex-dark`）自动跟随客户端外观切换；在「设置 → Codex 主题」可视化独立开关顶栏三胶囊、底栏状态栏、每轮尾标、底栏布局、默认速度视图、额度显示模式，以及可选的输入框下一句预测（`suggest`，默认关闭）与 SSH Remote 远端只读统计（默认关闭）。

## 安全加固与边界说明

1. **零改包与受控云端同步**：绝不修改/解包/重签名 `/Applications/Antigravity.app` 与 `~/.antigravity/argv.json`；后台 CDP 守护进程不联网自更新；桌面控制台与 `install.mjs sync` 仅从用户指定的本项目 GitHub 仓库（默认 `szcorsair/antigravity-workbench` 的 `main` 分支）拉取源码，强制校验 `core/manifest.json` SHA-256 完整性，同步时保留本机 `user/`（含分类卡与面板开关）与本地 `.git` 开发仓不被覆盖。
2. **CDP 桥接与源校验收口**：严格校验 `127.0.0.1` / `localhost` / `vscode-file://` / `vscode-webview://` / `plugin://` 回环与宿主源，特权绑定锁定顶层主 Frame `executionContextId`（Sidecar/子 WebView 仅注轻量化汉化脚本、不挂载任何特权绑定），`user/custom.js` 默认关闭且仅限顶层窗口运行。
3. **本地 LS 凭据安全**：`quota-client.mjs` 仅以当前 UID 校验存活进程与本地回环监听端口，凭据仅驻留进程内存，绝不写日志、不落盘、不发往非回环地址。
4. **固有前提**：运行期间客户端在本机 `127.0.0.1` 开放动态 CDP 调试端口（`--remote-debugging-port=0` + 用户私有 `DevToolsActivePort`），守护日志写入私有目录 `~/.gemini/antigravity/workbench-theme/logs/`（`0700`）。

## 桌面状态与部署控制端（免终端 APP）

构建并安装原生轻量级 `Antigravity 控制台.app`（纯状态巡检与部署壳层，不包含任何业务功能代码，后续在 `core/` 增改任何功能均无需重编 APP）：

```sh
npm run build:app
```

生成产物默认安装至 `/Applications/Antigravity 控制台.app`（并在 `dist/` 保留副本）。日常无需打开终端，直接在启动台/聚焦搜索打开控制端即可：
- **只读巡检**：查看客户端进程与 CDP 端口状态、`LaunchAgent` 守护进程、窗口实时注入状态，以及源码目录与运行目录的文件差异（检测到改动会自动列出待部署文件）。
- **GitHub 手动 / 5 分钟自动更新（零预装冷启动）**：支持在另一台电脑仅放置控制台 App（需 Node.js `>=22.13.0`）直接从 GitHub 拉取最新功能源码并生成部署目录；支持随时手动点按「从 GitHub 更新」或开启「每 5 分钟自动更新」（带 `ETag` 条件检查，仅同步核心功能代码，保留每台电脑独立的分类卡与 `user/config.json` 配置；检测到本地 `.git` 开发仓自动保护防误覆盖）。
- **一键操作**：支持「立即从 GitHub 更新」、「快速部署更新」（热更新生效，无需重启客户端）、「以 CDP 启动/重启客户端」、「单次重推注入」、「回滚上一版」与「停用还原」。

## 跨 Mac 一键安装（Apple Silicon，无需 Xcode / Git）

在当前开发机打包包含预编译控制台的 Release 压缩包（传 `--with-local-user` 可附带本机 `~/.gemini/antigravity/workbench-theme/user/` 开关）：

```sh
npm run pack:mac
# 或附带本机当前开关配置：
npm run pack:mac -- --with-local-user
```

在另一台 M 系列芯片 Mac（已安装 Node.js `>=22.13.0` 与官方 `Antigravity.app`）从 GitHub Releases 下载并解压 `antigravity-workbench-macos-arm64-v*.zip` 后，在终端执行一行命令即可完成全部安装（固定源码目录、安装控制台并清除隔离属性、自动绑定路径、注册守护服务并以 CDP 启动客户端）：

```sh
bash ~/Downloads/antigravity-workbench-macos-arm64-v1.5.0/install-mac.sh
```

> 装完即可删除「下载」目录中的压缩包与解压文件夹；后续升级只需下载新版 Release 并重新执行同一条命令（默认保留目标机已修改的 `user/config.json`，如需覆盖可追加 `--sync-user`）。

## Windows 一键安装与原生桌面控制台（Windows 10/11 x64）

Windows 版沿用同一套零改包本地 CDP 业务核心（`core/`、`user/`），附带零外部依赖的原生 Win32 控制端 `Antigravity 控制台.exe`（纯状态巡检与快速部署壳层，禁止内置业务代码）：

在开发机打包包含预编译 `Antigravity 控制台.exe` 的 Windows 离线 Release 包（macOS 上需 `brew install mingw-w64`；传 `--with-local-user` 可附带本机配置）：

```sh
npm run build:win
npm run pack:win
# 或附带本机当前开关配置：
npm run pack:win -- --with-local-user
```

在目标 Windows 10/11 (x64) 电脑（已安装 Node.js `>=22.13.0` 与官方 Antigravity 客户端）解压 `antigravity-workbench-windows-x64-v1.5.0.zip` 后，直接双击 **`一键安装.bat`**（或在 PowerShell 执行 `powershell -ExecutionPolicy Bypass -File .\install-win.ps1`）即可完成全部部署：
- 同步源码至固定目录 `%USERPROFILE%\.gemini\antigravity\workbench-source`（装完可删除解压目录）
- 安装 `Antigravity 控制台.exe` 至 `%LOCALAPPDATA%\Programs\Antigravity 控制台\` 并创建开始菜单与桌面快捷方式
- 部署运行目录至 `%USERPROFILE%\.gemini\antigravity\workbench-theme`，修补 Antigravity `.lnk` 快捷方式附加 `--remote-debugging-port=0`，并通过 Task Scheduler XML 注册免电池限制、无 72 小时超时的后台自启守护服务
- 自动以 CDP 模式重启 Antigravity 并打开桌面控制台（如正在进行 Agent 对话将自动保护并跳过强制重启）

## 命令行参考

```sh
# 只读输出环境、守护服务、待部署差异、GitHub 同步记录与实时窗口状态 JSON
node install.mjs status

# 从 GitHub 拉取最新已验证核心源码并热部署（默认保留本机 user/ 分类卡与个人开关）
node install.mjs sync [--repo szcorsair/antigravity-workbench] [--branch main] [--check-only] [--force]

# 安装并同步最新源码至 ~/.gemini/antigravity/workbench-theme（热更新生效）
node install.mjs install

# 启动或重启官方 Antigravity 并附带 --remote-debugging-port=0 接入
node install.mjs relaunch

# 诊断本机环境与实时注入状态
node install.mjs doctor
node install.mjs verify

# 停止守护进程、移除自启服务并恢复原生界面（保留 user/ 配置）
node install.mjs uninstall

# 本地开发语法检查与单元测试
npm run check
npm test
```

## 开源许可与致谢

本项目采用 [MIT License](LICENSE)，融合借鉴以下 MIT 开源项目并基于本地 CDP 路线统一重构：
- [nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme)（MIT）— Codex 昼夜双主题、四态状态机、CDP 守护基座与嵌入式设置面板
- [wycocoyu/agy-context-dashboard](https://github.com/wycocoyu/agy-context-dashboard)（MIT）— 融合底栏四详卡交互、本地 LS `2.34.0+` 凭据发现、燃烧率耗尽预测与上下文构成口径
- [elviscjn-cjn/antigravity-context-viewer](https://github.com/elviscjn-cjn/antigravity-context-viewer)（MIT）— 标题栏顶栏三胶囊挂载防遮挡与视觉风格
- [qqxpee/antigravity2-cn](https://github.com/qqxpee/antigravity2-cn)（MIT）— 5,129+ 分模块中文词典与前端动态汉化规则
