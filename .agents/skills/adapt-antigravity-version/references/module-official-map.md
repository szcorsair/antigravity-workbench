# 本仓自研模块与官方能力演进对照表

用于 `adapt-antigravity-version` Skill 的 **Step 2（官方优先审计）** 与 **Step 3（借新接口优化）**。模块键对应 `core/shared.mjs` 中的 `EDITABLE_MODULE_KEYS`。

| 模块键 | 对应核心文件 | 自研初衷（官方缺失点） | 官方原生替代信号（命中即评估退场/让路） | 冲突与优化重点 |
| :--- | :--- | :--- | :--- | :--- |
| `i18n` | `core/i18n.json`, `core/runtime/60-i18n-engine.js` | 官方客户端默认纯英文界面 | 官方设置出现显示语言/UI Locale 切换、官方内置中文包（`zh-CN` UI 字符串） | 若官方上线完整中文 UI：整块评估退场或降级为“仅补官方未译残缺词条”；若未上线：补增量词条并防误译用户内容与模型名 |
| `theme` | `core/runtime/20-theme-sync.js`, `core/styles/00-base.css`, `10-light-codex.css`, `20-dark-codex.css` | 统一 Codex 浅/深色配色、字号与对比度 | 官方 Appearance / 插件主题系统支持同等纯白/暗灰主题或自定义主题包 | 优先消费官方原生 CSS 变量（`--background`, `--shell-canvas` 等）；严防覆盖官方录音红标、禁用按钮、browser-hole 三层穿透区域 |
| `projectOrganizer` | `core/runtime/68-project-organizer.js`, `core/styles/42-project-organizer.css` | 官方侧边栏缺少项目分类树、休眠折叠、长按排序与部分快捷菜单 | 官方侧边栏上线项目分组/文件夹分类、隐藏/休眠、拖拽排序、原生会话右键菜单补全 | 若官方补齐部分菜单项或状态角标，优先复用/对齐原生菜单动作而非重复造轮子；若官方上线完整分类树，整块评估退场或只留差集 |
| `usageAnalytics` | `core/runtime/69-usage-analytics.js`, `core/daemon/usage-analytics.mjs` | 官方缺少跨会话用量看板、周账本与路由归因统计 | 官方设置/顶栏上线完整 Usage Dashboard、历史消耗明细或导出接口 | 若官方已有 `model-selector-view-usage` 等入口并扩充为完整看板，评估退场或缩减为官方未提供的维度；若 SQLite 新增聚合字段，优先替换手算逻辑 |
| `metrics` / `topbarCapsules` / `bottomStatusBar` / `turnMetrics` | `core/runtime/30-antigravity-probe.js`, `40-status-machine.js`, `50-telemetry-ui.js`, `core/daemon/sqlite-metrics.mjs`, `protobuf.mjs`, `quota-client.mjs` | 官方缺少常驻顶栏配额/速率胶囊、底栏 4 段上下文条与每轮耗时/Token 徽章 | 官方常驻展示上下文百分比（如 `context-usage-indicator` 升级）、常驻配额/速率、每轮统计或完整状态提示 | 检查分屏（split-pane）、公告条占位与官方 `context-usage-indicator` 是否重叠；优先用官方新增 `data-cascade-id` 等稳定锚点绑定当前会话 |
| `promptSuggestions` | `core/runtime/70-prompt-suggestions.js`, `core/styles/40-prompt-suggestions.css`, `core/daemon/prompt-suggest.mjs` | 官方聊天框缺少基于上下文的下一轮提示词建议 | 官方聊天区原生上线 Follow-up / Next-turn 提示词建议（区分插件静态推荐 `plugin-suggested-prompt-list` 与动态多轮建议） | 及时移除退役模型 ID 与失效 CLI 参数（如 `--effort` 变更）；若官方上线动态下一轮建议，优先退场或默认关闭 |
| `sshRemote` | `core/daemon/ssh-remote.mjs` | 补足远程 SSH 会话统计与远端主机联动 | 官方 `window.sshRemote` / `dist/remote/*` 暴露更完整的远端状态与文件读取 API | 优先复用官方原生 `window.sshRemote` 能力，减少重复 SSH 探测 |
| `deadlockHealer` | `core/runtime/10-guards.js` | 修复旧版 TanStack Router 设置弹窗 URL 残留导致点不开的死锁 | 官方修复 `settingsOpen=true` 状态同步或改用无 URL 参数的弹窗机制 | 实测确认官方已彻底修复且无复现风险时，直接拆除冗余兜底代码 |
| `cdpAutoRelaunch` | `core/daemon/cdp-relaunch.mjs` | 辅助重启客户端开启本地回环 CDP | 不涉及业务 UI 替代（属本项目注入基础设施） | 关注官方启动参数、进程名或 `DevToolsActivePort` 路径变化 |
| `settingsUi`（内嵌面板） | `core/runtime/75-settings-ui.js`, `core/styles/45-settings-ui.css` | 统一承载本仓各模块开关与偏好设置 | 官方设置侧边栏结构或路由变化 | 随模块退场同步精简设置项；对齐官方 Settings 搜索过滤与布局变量 |

### 已按官方优先退场的历史模块

- **`zoomShortcuts`（跨平台缩放快捷键补丁）**：已在 Antigravity `2.40.1` 核查确认由官方 `dist/hubZoom.js`、`dist/menu.js`（`CmdOrCtrl+0/+/-/=`）与 `dist/wcvZOrderController.js` 原生全套接管，本仓已拆除。
