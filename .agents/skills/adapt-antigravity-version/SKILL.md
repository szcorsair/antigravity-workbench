---
name: adapt-antigravity-version
description: >-
  当 Antigravity 客户端发布新版本，或用户要求“适配新版本”、“版本更新了”、“排查新版本冲突/官方新功能”、“升级适配”时使用。
  按“官方功能优先与主动退场 → 借官方新接口优化现有代码 → 修复非功能冲突与增量补齐 → 验证部署与刷新基线”的固定流程执行只读差异分析与代码适配。
---

# Antigravity 新版本自动适配 SOP

本仓库的大多数模块是因为 Antigravity 官方尚未实现对应功能而做的补位增强。客户端每次迭代不仅会改变 DOM/CSS/文案，还可能**原生上线同类功能**或**提供更稳定的官方接口**。执行版本适配时，必须严格遵守以下优先级顺序，禁止无脑“打补丁硬盖”。

## 不可违反的核心原则

1. **官方功能优先（主动退场，不硬盖）**：每次更新先查官方是否已原生推出与本仓重叠的功能或子功能。凡官方已原生提供且体验可用者，以官方原生功能为优先，推动自研部分退场、降级或让路。
2. **借官方更新主动优化代码**：当官方新增更稳定的原生 `preload` API、IPC、`data-*`/`data-testid` 锚点、CSS 变量或 SQLite 字段时，优先重构替换本仓旧的脆弱 DOM 猜测、样式硬覆盖或轮询 hack，并清理过时兼容分支。
3. **非功能冲突精准避让与优化**：对于非功能重叠的代码冲突（样式串味、新控件遮挡、分屏布局、快捷键/事件冲突、误翻译、断链选择器），采用收窄作用域、对齐官方 token、修复根因的方式优化，拒绝粗暴叠加全局 `!important`。
4. **严守只读红线**：严禁修改、重打包或重签名 `/Applications/Antigravity.app`（及 Windows 安装目录）、`app.asar`、`Info.plist` 或 `~/.antigravity/argv.json`。
5. **汇报必须用中文说清模块作用**：向用户汇报、对比或请用户拍板时，凡提到任何本仓模块、开关名或旧页面标记（如 `projectOrganizer`、`deadlockHealer`、`home-splash-content`），必须用**中文白话说明它的实际作用和对应界面功能**，禁止只甩英文模块名或代码标识符。

---

## 执行流程

### Step 0 · 前置检查与脏工作区保护

1. 运行 `git status -sb` 检查工作区状态。
   - 若工作区存在与本次版本适配无关的未提交改动，**先只执行 Step 1–2 输出扫描与决策报告**，告知用户现状，待确认后再决定是否直接在同一工作区修改代码。
2. 检查客户端版本相对本地基线是否变化：
   ```bash
   node .agents/skills/adapt-antigravity-version/scripts/scan-client-diff.mjs --check-version
   ```
   （退出码 `0` 表示与已存基线版本一致，`2` 表示发现新版本或尚无基线。）

### Step 1 · 运行只读基线采集与增量 Diff

执行扫描脚本：

```bash
node .agents/skills/adapt-antigravity-version/scripts/scan-client-diff.mjs
```

- 脚本会只读解析 Electron `app.asar`、通过已就绪的本地回环 CDP 拉取官方渲染层 JS/CSS 资产、只读抽样本地会话 SQLite schema、拉取官方公开 `changelog.md`（`## Antigravity App` 最新条目），并与本仓 `core/` 当前实际依赖锚点交叉核验。
- 如果输出显示 `Web 渲染层 (CDP): 未采集`，先提示用户客户端未以 CDP 模式运行（可用控制台重启或 `node install.mjs relaunch`），补齐后再复扫，避免漏掉前端 DOM/CSS/文案变化。
- 完整报告会落盘在 `~/.gemini/antigravity/workbench-theme-baselines/reports/`，必要时切片读取大列表。

### Step 2 · 官方新功能审计与“官方优先”退场决策（P1，最高优先级）

读取 [模块与官方能力对照表](./references/module-official-map.md)，结合扫描报告中的 **P1 功能重叠雷达** 与 **官方 Changelog** 逐模块审查：

- **整块模块级重叠/冲突**（官方已原生上线某模块的主体能力，如官方多语言 UI、原生项目分组/休眠、原生用量分析页、原生提示词建议等）：
  - **禁止擅自整块删代码，也禁止静默用旧补丁覆盖官方新界面。**
  - 先向用户输出精简对比表：`模块中文名称与作用（含英文键） | 官方新版已实现 | 本仓现存差集/独有能力 | 推荐动作（整块退场 / 降级仅保留差集 / 默认关闭留开关）`，等用户拍板后再执行改动。
- **局部子功能重叠或官方已原生修复**（如官方修复了某设置死锁 bug 使自愈补丁冗余、或原生菜单已包含某自绘菜单项）：
  - 按“官方优先”原则直接拆除冗余 hack 或让出原生入口，并在最终汇报中逐条注明删除原因与对应的官方原生替代点。

### Step 3 · 借官方接口/锚点更新优化现有代码（P2）

逐项审阅报告中的 **P2 底层接口与语义锚点增量**（新增 `preload` API、IPC 频道、`data-*` 属性、`data-testid`、官方 CSS 变量、SQLite 表/列）：

- 对照本仓 `core/runtime/`、`core/styles/`、`core/daemon/` 中现有的兼容 hack：
  - 若官方新增了稳定语义锚点（例如 `data-cascade-id`、`data-project-id` 类属性）或原生 CSS token，优先改写脆弱的层级选择器/文本猜测逻辑；
  - 若官方新增了原生 `preload` 接口或 SQLite 结构化字段，优先替换手写 DOM 刮取或脆弱二进制推断；
  - 顺手清理因新版变化已彻底失效的旧版兜底分支与死代码。

### Step 4 · 非功能冲突修复与常规增量适配（P0 + P3）

1. **修复全部 P0 破坏性断链**：逐一定位报告中消失或改名的 `data-testid`、官方 CSS 变量、`window.*` API 与 SQLite 表列，按新版官方源码只读查证新名称/新结构后修复。
2. **排查非功能样式与交互冲突**：对照新增 `data-testid`、CSS 变量与 Electron 壳层变化（如新分屏、新顶部横幅、新弹窗、新禁用/录音按钮态、browser-hole 洞口层级），收窄本仓样式与事件作用域，避免误伤官方新控件。
3. **补齐 P3 模型、状态机与汉化增量**：
   - 更新退役/新增模型 ID 与默认回退策略（`core/daemon/prompt-suggest.mjs`、`quota-client.mjs` 等）。
   - 检查新增 Loading / Compacting / Hook 状态提示并同步到 `core/runtime/40-status-machine.js` 与 `30-antigravity-probe.js`。
   - 筛选 P3 未覆盖的真实 UI 英文短语补充至 `core/i18n.json`，动态模板补充到 `core/runtime/60-i18n-engine.js`；**严守规则**：模型名与 effort 等级（`Minimal`/`Low`/`Medium`/`High`/`Extra`/`Extra High`/`XHigh`/`Max`/`Orchestrator` 等）保持英文不译，用户自定义项目名/标题/代码区严禁误译。

### Step 5 · 验证、热部署、基线固化与汇报

1. 为本次退场、重构优化与冲突修复补充或更新回归单测（`tests/`）。
2. 执行完整静态检查与回归测试（全部通过才可部署）：
   ```bash
   npm run check && npm test
   ```
3. 执行本地热部署并确认实机注入状态：
   ```bash
   node install.mjs install && node --disable-warning=ExperimentalWarning install.mjs status
   ```
   核对 `deployment.inSync === true`、`liveWindow.injected === true` 且 daemon 日志无新增报错。
4. **刷新基线快照**（仅当本版适配已无未决退场项且测试/部署通过后执行，避免半成品污染基线）：
   ```bash
   node .agents/skills/adapt-antigravity-version/scripts/scan-client-diff.mjs --save-baseline
   ```
5. **汇报固定包含 4 块**（结论先行、不报流水账，且每项模块/旧标记都必须附中文白话作用说明）：
   - **官方新功能冲突与退场/保留结论**（明确标出需用户拍板的整块模块退场项，或已拆除的冗余子功能）
   - **借官方新接口/锚点完成的代码优化**
   - **非功能冲突修复与增量适配摘要**（含验证结果）
   - **需用户实机肉眼复核的 UI 清单**
6. 默认 **不自动执行 `git commit` / `git push`**，等用户确认实机效果后再提交推送。
