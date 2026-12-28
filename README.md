# Antigravity Workbench Enhancements

免改官方应用包的 Antigravity 本地 CDP 增强套件（Node.js `>=22.13.0`，零第三方依赖）。围绕**单一数据源（`UnifiedTelemetrySnapshot`）**提供顶栏三胶囊、融合底栏四详卡、每轮对话尾标、侧边栏项目分类与休眠筛选、跨会话用量分析看板及嵌入式「工作台增强」设置面板；界面语言与外观主题由官方 Antigravity 原生接管。

## 核心功能

- **统一遥测数据层（Single Source of Truth）**：守护进程通过只读 SQLite/WAL（`core/daemon/protobuf.mjs` + `sqlite-metrics.mjs`）与只读本地回环 LS 接口（`core/daemon/quota-client.mjs`，兼容 `2.34.0+` `daemon/*.json` PID+端口双校验与 `<=2.33.x` 传统模式）产出唯一一份 `UnifiedTelemetrySnapshot` 并经 CDP 推给所有视图；对不支持项（如无独立 Argon 池或离线上下文构成）诚实降级，绝不估算造数。
- **顶栏三胶囊**：挂载于标题栏右侧原生控件前，平铺展示 **Gemini 池额度**、**Claude 池额度** 与 **实时生成速度（`tok/s`）** 三个微边框胶囊及悬停/点击详卡，支持首页无会话显示与窄屏防遮挡折叠。
- **输入框融合底栏与四张详卡**：提供四态状态灯、`/compact` 提示与宽屏内嵌 / 窄屏或详细模式自适应布局；内置 **速度**（波形⇄像素猫切换）、**Token 缓存**（显式缓存命中率胶囊）、**额度**（5h/周倒计时、燃烧率耗尽预测与双数字/自动/角标切换）、**上下文**（轮次/步数 5 分类抽屉、宿主 8 分类或 SQLite 降级构成、统一 `>=75%` 黄 / `>=90%` 红预警）4 段独立触发与详卡。
- **每轮对话尾部统计小标（`.ag-turn-metrics`）**：在每条助手回复底部操作栏左侧展示当轮模型、解码速度、累计 Token、缓存命中率与步数，悬停查看当轮明细。
- **侧边栏项目分类与休眠整理（`projectOrganizer`）**：支持自定义分类树、多环境分组隔离、项目/分类休眠折叠与排序，并复用官方侧栏筛选设置。
- **用量分析看板（`usageAnalytics`）**：在设置页提供双池配额水位、每日趋势、活跃热力图、周账本、逐次请求日志与模型路由降级检测。
- **嵌入式「工作台增强」设置面板**：跟随客户端原生深浅色外观与界面语言自动适配；在「设置 → 工作台增强」可视化独立开关顶栏三胶囊、底栏状态栏、每轮尾标、项目整理、用量分析、底栏布局、默认速度视图、额度显示模式，以及可选的输入框下一句预测（`promptSuggestions`，默认关闭）与 SSH Remote 远端只读统计（默认关闭）。
- **可选扩展能力**：支持静默家庭组多设备只读用量上报（`family-server/`）与远程开关受控的团队任务协作抽屉（`core/collab/`）。

> 注：自建中文界面汉化与 Codex 昼夜皮肤已随 Antigravity `2.43.1` 原生中文与官方主题预设正式退场，避免与官方界面冲突。

### 分类卡视图筛选

「分类」和「休眠」页签右上角的滑块按钮与官方侧栏共用设置。仅看已归档默认关闭，开启后暂停其他筛选，退出时恢复。分类页隐藏没有匹配对话的项目和分类，休眠页始终保留全部休眠项目。

- 活跃时间默认不限，可按最近 7、14、21 天筛选，按最后活动时间滚动计算。多环境下可选全部或指定环境。重置会恢复全部环境、显示自动化任务和插件会话，并恢复官方默认开启的自定义筛选。
- 工作树副标题和状态装饰按客户端能力显示。拉取请求默认关闭，开启后使用本机已有的 GitHub 缓存显示状态，点击编号打开对应 PR。

## 安全加固与边界说明

1. **零改包与受控云端同步**：绝不修改/解包/重签名 `/Applications/Antigravity.app` 与 `~/.antigravity/argv.json`；后台 CDP 守护进程不联网自更新；桌面控制台与 `install.mjs sync` 仅从用户指定的本项目 GitHub 仓库（默认 `szcorsair/antigravity-workbench` 的 `main` 分支）拉取源码，强制校验 `core/manifest.json` SHA-256 完整性，同步时保留本机 `user/`（含分类卡与面板开关）与本地 `.git` 开发仓不被覆盖。
2. **CDP 桥接与源校验收口**：严格校验 `127.0.0.1` / `localhost` / `vscode-file://` / `vscode-webview://` / `plugin://` 回环与宿主源，特权绑定锁定顶层主 Frame `executionContextId`（Sidecar/子 WebView 仅做轻量化外观模式同步、不挂载任何特权绑定），`user/custom.js` 默认关闭且仅限顶层窗口运行。
3. **本地 LS 凭据安全**：`quota-client.mjs` 仅以当前 UID 校验存活进程与本地回环监听端口，凭据仅驻留进程内存，绝不写日志、不落盘、不发往非回环地址。
4. **固有前提**：运行期间客户端在本机 `127.0.0.1` 开放动态 CDP 调试端口（`--remote-debugging-port=0` + 用户私有 `DevToolsActivePort`），守护日志写入私有目录 `~/.gemini/antigravity/workbench-theme/logs/`（`0700`）。

## 桌面状态与部署控制端（免终端 APP）

构建并安装原生轻量级 `Antigravity 控制台.app`（纯状态巡检与部署壳层，不包含任何业务功能代码，后续在 `core/` 增改任何功能均无需重编 APP）：

```sh
npm run build:app
```

生成产物默认安装至 `/Applications/Antigravity 控制台.app`（并在 `dist/` 保留副本）。日常无需打开终端，直接在启动台/聚焦搜索打开控制端即可：
- **只读巡检**：查看客户端进程与 CDP 端口状态、`LaunchAgent` 守护进程、窗口实时注入状态，以及源码目录与运行目录的文件差异（检测到改动会自动列出待部署文件）。
- **GitHub 手动 / 5 分钟自动更新（零预装冷启动）**：支持在另一台电脑仅放置控制台 App，直接从 GitHub 拉取最新功能源码并生成部署目录；支持随时手动点按「从 GitHub 更新」或开启「每 5 分钟自动更新」（带 `ETag` 条件检查，仅同步核心功能代码，保留每台电脑独立的分类卡与 `user/config.json` 配置；检测到本地 `.git` 开发仓自动保护防误覆盖）。
- **一键操作**：支持「立即从 GitHub 更新」、「快速部署更新」（热更新生效，无需重启客户端）、「以 CDP 启动/重启客户端」、「单次重推注入」、「回滚上一版」与「停用还原」。

## 首次补全运行环境

- 控制台与一键脚本优先检查 `~/.gemini/antigravity/runtime/node/bin/node`（Windows 为 `%USERPROFILE%\.gemini\antigravity\runtime\node\node.exe`），再检查系统安装。没有 Node.js `>=22.13.0` 时，按本机架构从 `https://nodejs.org/dist` 获取 22.x 官方清单和对应固定版本的便携包。拒绝重定向，清单上限 1 MiB，包上限 128 MiB，下载超时 5 分钟。校验长度、SHA-256、解压路径和可执行版本后才替换，原目录保留在同级 `.bak-*`。
- 源码就绪后，控制台每次会话最多自动安装一次缺失的官方客户端，验证 Google 签名后安装并用本地 CDP 启动。macOS 首次安装无法写入 `/Applications` 时使用 `~/Applications`。失败后可点「重试补全运行环境」或「重试安装官方客户端」。
- 一键脚本的 `--no-relaunch`（Windows 也支持 `-NoRelaunch`）仍补装缺失客户端，跳过 CDP 启动。单独执行 `node install.mjs update-client --no-relaunch` 也可跳过安装后的启动。

## macOS 直接安装（Apple Silicon `.dmg`，免终端 / 无需 Xcode 与 Git）

需要 Apple Silicon（M 系列芯片）和 macOS 13+。首次补全环境时需联网。

1. 从 GitHub Releases 下载 `Antigravity-Workbench-arm64-v1.6.3.dmg` 并双击打开。
2. 将 `Antigravity 控制台.app` 拖入右侧 `Applications` 文件夹。
3. 打开「Antigravity 控制台」，应用会自动从 GitHub 拉取最新核心功能（带 SHA-256 校验）、部署后台自启守护并以 CDP 模式启动 Antigravity；后续通过每 5 分钟自动热更新持续同步，无需再次下载安装包。

> 未经 Apple Developer 公证的 App 首次从浏览器下载打开时，macOS Gatekeeper 可能提示「无法验证开发者」或「已损坏」，在「系统设置 → 隐私与安全性」点按「仍要打开」即可（或终端执行 `xattr -cr "/Applications/Antigravity 控制台.app"`）。

在开发机本地生成 DMG：

```sh
npm run pack:mac
```

## Windows 直接运行（Windows 10/11 x64 单文件 `.exe`，免解压 / 免脚本）

首次补全环境时需联网，无需预装 Node.js、Antigravity、Visual Studio 或 Git。

1. 从 GitHub Releases 下载单文件 `Antigravity-Workbench-x64-v1.6.3.exe`（零外部 DLL 依赖，纯状态与部署壳层）。
2. 直接双击运行：首次打开会自动从 GitHub 拉取最新核心功能（带 SHA-256 校验）、部署运行目录、修补 Antigravity 快捷方式 CDP 参数、注册无电池限制/无 72 小时超时的后台守护任务并以 CDP 模式启动客户端。
3. 如希望常驻系统，点击窗口左下角「安装到本机」即可自动归位至 `%LOCALAPPDATA%\Programs\Antigravity 控制台\` 并创建开始菜单与桌面快捷方式，随后可删除下载目录中的安装包；后续由 5 分钟自动热更新保持最新。

> 首次运行未签名可执行文件如遇 Windows SmartScreen 提示，点击「更多信息 → 仍要运行」即可。

在开发机本地生成单文件 `.exe`（macOS 需 `brew install mingw-w64`）：

```sh
npm run pack:win
```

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

# 检查官网 Hub 稳定版（macOS / Windows），去掉 --check-only 即更新或首次安装
# --reinstall 允许重装，--force 还会跳过 15 秒活跃对话保护。两者均可能降级到官网版本。
# 下载前和关闭前检测到活跃对话时退出码为 2，其他错误为 1。stdout 只输出一份 JSON。
# stderr 逐行输出步骤与平均下载速率。每推进 5 个百分点或收到数据距上次报告满 1 秒时刷新。
# 无总大小时仅显示已下载量和速率。macOS 控制台保留最近 200 行命令日志。
node install.mjs update-client --check-only [--target-dir <dir>]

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
- [nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme)（MIT）— 四态状态机、CDP 守护基座与嵌入式设置面板设计参考（其自建昼夜皮肤已于 `2.43.1` 随官方主题退场）
- [wycocoyu/agy-context-dashboard](https://github.com/wycocoyu/agy-context-dashboard)（MIT）— 融合底栏四详卡交互、本地 LS `2.34.0+` 凭据发现、燃烧率耗尽预测与上下文构成口径
- [elviscjn-cjn/antigravity-context-viewer](https://github.com/elviscjn-cjn/antigravity-context-viewer)（MIT）— 标题栏顶栏三胶囊挂载防遮挡与视觉风格
- [qqxpee/antigravity2-cn](https://github.com/qqxpee/antigravity2-cn)（MIT）— 历史版本中文词典与前端动态汉化参考（已于 `2.43.1` 随官方原生中文退场）
