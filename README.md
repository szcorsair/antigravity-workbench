# Antigravity Workbench

Antigravity Workbench 在 macOS 本机把 Antigravity 中文界面和 agy-kit 工作流增强构建到同一个应用副本中。当前构建目标为 **Antigravity 2.33.0**。

- **中文界面**覆盖汉化源支持的应用菜单、设置、托盘、伴生面板及原生弹窗，可选简体或繁体词库。
- **工作流增强**包含上下文和配额 HUD、Token 使用统计、最近任务、折叠项目状态及原地撤回编辑。增强设置入口在 Antigravity 设置中的 **AGY-KIT**。
- 构建将两套功能写入同一个 ASAR，校验包内文件、JavaScript 语法和 macOS 签名，再输出应用副本。启动通过客户端窗口事件完成，无需开放调试端口。

## 本机构建

需要 macOS、Node.js 18.18+、Git，以及 Antigravity 2.33.0。官方客户端和带有同版本 `app.asar.bak` 的 qqxpee 汉化客户端均可作为输入。以下命令在本项目根目录运行。

```sh
mkdir -p .upstreams
git clone https://github.com/qqxpee/antigravity2-cn.git .upstreams/antigravity2-cn
git -C .upstreams/antigravity2-cn checkout --detach 91529e3d6f31e854e4d85d478f108d7786a0343d
git clone https://github.com/fxzer/agy-kit.git .upstreams/agy-kit
git -C .upstreams/agy-kit checkout --detach 024e7ee2ac8606443f7f1382b17bba4aa4cf2154
npm run build
```

默认产物为 `dist/Antigravity Workbench.app`。可以通过 `--app`、`--output`、`--localization`、`--kit` 指定路径。加 `--tw` 可用繁体宿主词库，agy-kit 自带文案保留上游用词。已有输出时，可以用 `--output` 指向新文件名。

```sh
node cli.js build --tw --output "dist/Antigravity Workbench TW.app"
npm test
```

先退出当前 Antigravity，再打开生成的应用。副本沿用 Antigravity 的应用标识和单实例行为，可以使用原有客户端账号和会话。切回原版时，退出副本，重新打开原来的 Antigravity 即可。官方客户端升级后，请确认新版本适配情况，再从对应应用重新构建。

## 上游与本地数据

汉化来自 [qqxpee/antigravity2-cn](https://github.com/qqxpee/antigravity2-cn)，增强功能来自 [fxzer/agy-kit](https://github.com/fxzer/agy-kit)（MIT）。上游源码、词库、客户端和构建产物由用户在本机准备或生成。本仓库只包含组合构建、窗口挂载和汉化兼容代码。

用量统计读取 Antigravity 本机历史，增强开关和新采集的计数归档保存在 macOS 用户应用支持目录下的 `Antigravity Workbench` 中。统计服务在应用进程内运行，监听随机本机端口并校验请求令牌。
