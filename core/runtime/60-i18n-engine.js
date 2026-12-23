/**
 * Part 60: Pure-CDP DOM Localization Engine
 * WeakMap-backed safe text, attribute & Shadow DOM translator with content isolation,
 * table-driven dynamic rules (quota/dates/permissions/model availability/Swarm),
 * user/i18n.override.json support, and lossless live toggle/restore.
 */
  // ============================================================================
  // 4. 纯 CDP 高性能全面汉化引擎（无原型词典 + WeakMap 隔离缓存 + Shadow DOM 穿透 + 动态规则表）
  // ============================================================================
  if (window.__ag_i18n_observer) {
    try {
      window.__ag_i18n_observer.disconnect();
    } catch (e) {}
    window.__ag_i18n_observer = null;
  }
  if (window.__ag_i18n_lang_observer) {
    window.__ag_i18n_lang_observer.disconnect();
    window.__ag_i18n_lang_observer = null;
  }
  window.__ag_i18n_on_shadow_root = null;

  if (!window.__ag_i18n_shadow_roots) {
    window.__ag_i18n_shadow_roots = new Set();
  }
  const trackedShadowRoots = window.__ag_i18n_shadow_roots;

  function trackShadowRoot(sr) {
    if (!sr) return;
    if (typeof WeakRef === 'function') {
      for (const item of trackedShadowRoots) {
        const ref = typeof item.deref === 'function' ? item.deref() : item;
        if (!ref) {
          trackedShadowRoots.delete(item);
        } else if (ref === sr) {
          return;
        }
      }
      trackedShadowRoots.add(new WeakRef(sr));
    } else {
      trackedShadowRoots.add(sr);
    }
  }

  function forEachTrackedShadowRoot(cb) {
    for (const item of Array.from(trackedShadowRoots)) {
      const sr = typeof WeakRef === 'function' && item && typeof item.deref === 'function' ? item.deref() : item;
      if (!sr) {
        trackedShadowRoots.delete(item);
        continue;
      }
      try {
        cb(sr);
      } catch (e) {}
    }
  }

  function restoreRootWithShadows(root) {
    if (!root) return;
    if (typeof restoreAllTranslations === 'function') {
      restoreAllTranslations(root);
    }
    try {
      if (root.querySelectorAll) {
        const all = root.querySelectorAll('*');
        for (let i = 0; i < all.length; i++) {
          if (all[i] && all[i].shadowRoot) {
            restoreRootWithShadows(all[i].shadowRoot);
          }
        }
      }
    } catch (e) {}
  }

  const DICT = Object.assign(Object.create(null), boot.i18nDict || {});
  window.__ag_i18n_dict = DICT;

  let scanBodyFn = null;
  const I18N_OBS_OPTS = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['title', 'aria-label', 'placeholder', 'aria-labelledby', 'role']
  };

  function isOfficialChineseUi() {
    const chinese = /^zh(?:-|_|$)/i;
    return chinese.test(window.chrome?.i18n?.getUILanguage?.()) ||
      chinese.test(document.documentElement?.lang);
  }

  function restoreI18n(suffix) {
    restoreRootWithShadows(document.body);
    forEachTrackedShadowRoot((sr) => restoreRootWithShadows(sr));
    window.__ag_i18n_patch_version = PATCH_VERSION + suffix;
  }

  if (MODULES.i18n && !isOfficialChineseUi()) {
    function normI18nText(s) {
      if (!s) return '';
      return String(s)
        .replace(/\s+/g, ' ')
        .replace(/[‘’]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/…/g, '...')
        .trim();
    }

    const LOWER_WORDS_EXCLUDE = new Set([
      'on',
      'in',
      'to',
      'at',
      'by',
      'for',
      'with',
      'as',
      'system',
      'review',
      'active',
      'browser',
      'global',
      'including',
      'and',
      'or',
      'file',
      'files',
      'help',
      'app',
      'plan',
      'search',
      'coordinator',
      'verify'
    ]);

    const NORM_DICT = Object.create(null);
    const LOWER_DICT = Object.create(null);
    const LONG_ENTRIES = [];
    const dictKeys = Object.keys(DICT);
    for (let i = 0; i < dictKeys.length; i++) {
      const k = dictKeys[i];
      const v = DICT[k];
      if (typeof v !== 'string') continue;
      const nk = normI18nText(k);
      if (nk && NORM_DICT[nk] === undefined) {
        NORM_DICT[nk] = v;
      }
      if (nk) {
        const lk = nk.toLowerCase();
        if (!LOWER_WORDS_EXCLUDE.has(lk) || nk === lk) {
          if (LOWER_DICT[lk] === undefined) {
            LOWER_DICT[lk] = v;
          }
        }
        if (nk.length > 15 && nk.includes(' ')) {
          LONG_ENTRIES.push([nk, v, lk]);
        }
      }
    }
    LONG_ENTRIES.sort((a, b) => b[0].length - a[0].length);

    function splitTopLevelSelectors(selStr) {
      const parts = [];
      let cur = '';
      let bracketDepth = 0;
      let parenDepth = 0;
      let quote = '';
      const s = String(selStr || '');
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (quote) {
          cur += ch;
          if (ch === quote && s[i - 1] !== '\\') quote = '';
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          cur += ch;
        } else if (ch === '[') {
          bracketDepth++;
          cur += ch;
        } else if (ch === ']') {
          if (bracketDepth > 0) bracketDepth--;
          cur += ch;
        } else if (ch === '(') {
          parenDepth++;
          cur += ch;
        } else if (ch === ')') {
          if (parenDepth > 0) parenDepth--;
          cur += ch;
        } else if (ch === ',' && bracketDepth === 0 && parenDepth === 0) {
          if (cur.trim()) parts.push(cur.trim());
          cur = '';
        } else {
          cur += ch;
        }
      }
      if (cur.trim()) parts.push(cur.trim());
      return parts;
    }

    // 不可变隔离容器：代码块、富文本/Monaco/CodeMirror 编辑器、终端、文件预览、用户与 AI 正文、Swarm 消息体及自定义遥测胶囊/详卡/设置面板
    const CONTAINER_IMMUTABLE_EXCLUDE_SELECTOR = [
      'code',
      'pre',
      'kbd',
      'samp',
      'style',
      'script',
      'noscript',
      '[data-lexical-editor]',
      '[data-lexical-editor="true"]',
      '[role="textbox"]',
      '[contenteditable="true"]',
      '[contenteditable="plaintext-only"]',
      '[contenteditable=""]',
      '[contenteditable]:not([contenteditable="false"])',
      '[data-markdown-root]',
      '[data-testid="user-message-content"]',
      '.agy-user-bubble',
      '[data-testid="user-input-step"] [data-quotable="true"]',
      '[data-testid="user-input-step"] .whitespace-pre-wrap',
      '[data-testid="planner-response-text"]',
      '[data-testid="thinking-collapsible-content"]',
      '[data-testid="thinking-collapsible-trigger"] + div',
      '[data-testid="thinking-collapsible-trigger"] ~ div',
      '[data-testid="live-browser-ime-preedit"]',
      '.monaco-editor',
      '.monaco-diff-editor',
      '[class*="diffEditor"]',
      '.cm-editor',
      '.cm-line',
      '.terminal',
      '.xterm',
      '.code-line',
      '.code-block',
      '.line-content',
      '.token',
      '.hljs',
      '[class*="mtk"]',
      '.font-mono',
      '[aria-label="File Viewer"]',
      '[aria-label="文件查看器"]',
      '[data-file-uri]',
      '[data-uri]',
      '[data-quotable-inline="true"]',
      '.context-scope-mention',
      '[data-testid="file-title-name"]',
      '[data-testid="entity-pill"]',
      '[data-project-card="true"]',
      '[translate="no"]',
      '.notranslate',
      '.md-divider-spacing',
      '.cursor-edit',
      '.msg-body',
      '.sys-text',
      '.node-label',
      '.raw-meta .path',
      '.o2-mauth',
      '.hv-nm',
      '.o2-wchip.bee > span:last-child',
      '.o2-m[data-o2who]:not(.all) > span:last-child',
      '#ag-topbar-capsules',
      '#ag-topbar-tooltip',
      '.ag-telemetry-card',
      '[data-ag-i18n-ignore="1"]',
      '[data-ag-i18n-ignore="true"]',
      '#ag-live-metrics-pill',
      '.ag-live-metrics-pill',
      '#ag-side-metrics-pill',
      '#ag-live-metrics-tooltip',
      '#ag-turn-metrics-tooltip',
      '.ag-turn-metrics',
      '.ag-prompt-ghost-overlay',
      '.ag-prompt-ghost-text',
      '.ag-prompt-ghost-kbd',
      '#ag-settings-nav-wrap',
      '#ag-settings-pane',
      '#ag-settings-model-menu',
      '#ag-settings-effort-menu',
      '#ag-main-header-status',
      '.ag-main-header-status'
    ].join(', ');
    const TEXT_IMMUTABLE_EXCLUDE_SELECTOR = 'textarea, input, ' + CONTAINER_IMMUTABLE_EXCLUDE_SELECTOR;

    const baseDefaultExclude = typeof DEFAULT_EXCLUDE_I18N === 'string' ? DEFAULT_EXCLUDE_I18N : '';
    const customExclude = typeof SELECTORS === 'object' && SELECTORS && SELECTORS.excludeI18n ? SELECTORS.excludeI18n : '';
    const mergedExcludeParts = splitTopLevelSelectors(CONTAINER_IMMUTABLE_EXCLUDE_SELECTOR);
    const extraParts = splitTopLevelSelectors(baseDefaultExclude).concat(splitTopLevelSelectors(customExclude));
    for (let i = 0; i < extraParts.length; i++) {
      if (!mergedExcludeParts.includes(extraParts[i])) {
        mergedExcludeParts.push(extraParts[i]);
      }
    }
    const EXCLUDE_SELECTOR = mergedExcludeParts.join(', ');
    const FORM_ATTR_EXCLUDE_SELECTOR = mergedExcludeParts
      .filter((tok) => {
        const low = tok.toLowerCase();
        return low !== 'input' && low !== 'textarea';
      })
      .join(', ');

    const immutableTextExclCache = new WeakMap();
    const immutableContainerExclCache = new WeakMap();
    const unchangedTextCache = new WeakMap();
    const longMissCache = new WeakMap();
    const originalParentTexts = new WeakMap();
    const dfsParentTexts = new WeakMap();

    // 预编译模块级正则常量与映射表
    const RE_HAS_CJK = /[\u4e00-\u9fff]/;
    const RE_PURE_ALPHA = /^\s*[a-zA-Z]+\s*$/;
    const RE_HAS_ALPHA = /[a-zA-Z]/;

    // 客户端 main.js ($Q 权限编辑器) 在 onBlur 中硬编码判断 relatedTarget.getAttribute("aria-label") === "Cancel"
    const SKIP_ARIA_LABEL_VALUES = new Set(['Cancel']);

    const UNIT_MAP_ZH = {
      s: '秒',
      m: '分钟',
      h: '小时',
      d: '天',
      w: '周',
      mo: '个月',
      yr: '年'
    };

    const UNIT_ALIAS_TO_KEY = {
      year: 'yr',
      years: 'yr',
      yr: 'yr',
      yrs: 'yr',
      y: 'yr',
      month: 'mo',
      months: 'mo',
      mo: 'mo',
      week: 'w',
      weeks: 'w',
      wk: 'w',
      w: 'w',
      day: 'd',
      days: 'd',
      d: 'd',
      hour: 'h',
      hours: 'h',
      hr: 'h',
      hrs: 'h',
      h: 'h',
      minute: 'm',
      minutes: 'm',
      min: 'm',
      mins: 'm',
      m: 'm',
      second: 's',
      seconds: 's',
      sec: 's',
      secs: 's',
      s: 's'
    };

    const MONTH_NAME_TO_NUM = {
      january: 1,
      jan: 1,
      february: 2,
      feb: 2,
      march: 3,
      mar: 3,
      april: 4,
      apr: 4,
      may: 5,
      june: 6,
      jun: 6,
      july: 7,
      jul: 7,
      august: 8,
      aug: 8,
      september: 9,
      sept: 9,
      sep: 9,
      october: 10,
      oct: 10,
      november: 11,
      nov: 11,
      december: 12,
      dec: 12
    };

    const ENTITY_NOUN_MAP = {
      project: '项目',
      projects: '项目',
      workspace: '工作区',
      workspaces: '工作区',
      folder: '文件夹',
      folders: '文件夹',
      rule: '规则',
      rules: '规则',
      workflow: '工作流',
      workflows: '工作流',
      agent: '智能体',
      agents: '智能体',
      subagent: '子智能体',
      subagents: '子智能体',
      group: '分组',
      bundle: '套件',
      bundles: '套件',
      plugin: '插件',
      plugins: '插件',
      skill: '技能',
      skills: '技能',
      server: '服务器',
      servers: '服务器',
      'mcp server': 'MCP 服务器',
      'mcp servers': 'MCP 服务器',
      site: '网站',
      sites: '网站',
      host: '主机',
      hosts: '主机',
      account: '账户',
      secret: '密钥',
      shortcut: '快捷键',
      shortcuts: '快捷键',
      conversation: '会话',
      conversations: '会话',
      'side question': '侧边提问',
      automation: '自动化任务',
      'scheduled task': '定时任务',
      file: '文件',
      files: '文件',
      tab: '标签页',
      window: '窗口',
      panel: '面板',
      terminal: '终端',
      recording: '录音',
      recordings: '录音',
      voice: '声音',
      model: '模型',
      models: '模型',
      environment: '环境',
      artifact: '产物',
      plan: '计划',
      comment: '评论',
      preview: '预览',
      browser: '浏览器',
      'virtual machine': '虚拟机',
      cookies: 'Cookie',
      app: '应用',
      apps: '应用',
      command: '命令',
      commands: '命令',
      result: '结果',
      results: '结果',
      item: '项目',
      items: '项目',
      extension: '扩展',
      extensions: '扩展',
      tool: '工具',
      tools: '工具'
    };

    const ACTION_VERB_MAP = {
      add: '添加',
      cancel: '取消',
      close: '关闭',
      configure: '配置',
      connect: '连接',
      delete: '删除',
      disconnect: '断开连接',
      enable: '启用',
      install: '安装',
      new: '新建',
      open: '打开',
      reconnect: '重新连接',
      remove: '移除',
      restart: '重启',
      stop: '停止',
      toggle: '切换',
      view: '查看'
    };

    const SCOPED_SWARM_MAP = {
      Board: '看板',
      Graph: '关系图',
      Raw: '原始数据',
      Reconnecting: '正在重连',
      Replay: '回放',
      Follow: '跟随',
      Latest: '最新',
      Channels: '频道',
      Filters: '筛选',
      Coordinator: '协调器',
      Waiting: '等待中',
      Retired: '已退役',
      Paused: '已暂停',
      'Working...': '工作中...',
      Working: '工作中',
      'Empty.': '暂无内容。',
      '(empty)': '（空）',
      stale: '已过期',
      'system:': '系统：',
      Goal: '目标',
      Team: '团队',
      Threads: '工作线',
      Now: '当前',
      Progress: '进度',
      Tasks: '任务',
      Other: '其他',
      Moving: '推进中',
      Reply: '回复',
      Frames: '画面',
      All: '全部',
      'all channels': '全部频道',
      Remote: '远程',
      updating: '更新中',
      watching: '监听中',
      stopped: '已停止',
      'Needs you': '待你处理',
      'Not started': '未开始',
      Blocked: '受阻',
      Running: '运行中',
      Done: '已完成',
      Open: '打开',
      Active: '活跃',
      Killed: '已终止',
      queued: '排队中',
      running: '运行中',
      blocked: '受阻',
      done: '已完成',
      active: '活跃',
      paused: '已暂停',
      Hive: '蜂巢',
      'Tasks done': '任务已完成',
      'Message just sent': '刚发送消息',
      'Waiting on': '等待中',
      Stuck: '已卡住',
      Resting: '休息中',
      'Latest action': '最新动作',
      Zoom: '缩放'
    };

    const SWARM_UI_SELECTOR =
      '[data-testid^="swarm-"], .o2, .player, .graph-legend, .raw-toolbar, #tab-overview, #tab-hive, #tab-body-feed, #tab-body-graph, #tab-body-raw, #swarm-title, #replay-label';

    const COORDINATOR_ICON_LABELS = {
      Robot: '机器人',
      Tree: '树状图',
      Hub: '枢纽',
      Sliders: '滑块',
      'Terminal window': '终端窗口',
      'Command prompt': '命令提示符',
      Code: '代码',
      Sparkles: '闪光',
      Wrench: '扳手',
      Shield: '盾牌',
      Speedometer: '速度表',
      Gauge: '仪表',
      Eye: '眼睛',
      Flask: '烧瓶',
      Radar: '雷达',
      Bot: '机器人'
    };

    const COORDINATOR_COLOR_LABELS = {
      Blue: '蓝色',
      Purple: '紫色',
      Teal: '青色',
      Green: '绿色',
      Amber: '琥珀色',
      Orange: '橙色',
      Red: '红色',
      Indigo: '靛蓝色'
    };

    const PLAN_AUDIENCE_MAP = {
      'all users': '所有用户',
      everyone: '所有用户',
      'your current plan': '您当前的方案',
      'your plan': '您的方案',
      'free tier': '免费版',
      'free users': '免费版用户',
      'paid plans': '付费方案',
      'paid users': '付费用户',
      'pro users': 'Pro 用户',
      'pro plan': 'Pro 方案',
      'ultra users': 'Ultra 用户',
      'ultra plan': 'Ultra 方案',
      'plus users': 'Plus 用户',
      'enterprise users': '企业版用户',
      'team users': '团队版用户',
      'early access': '抢先体验用户',
      'google ai pro': 'Google AI Pro',
      'google ai ultra': 'Google AI Ultra',
      'ai pro': 'AI Pro',
      'ai ultra': 'AI Ultra'
    };

    const EPHEMERAL_CLAUSE_MAP = {
      explored: '已探索',
      'explored file': '已探索文件',
      'explored files': '已探索文件',
      'explored artifact': '已探索交付工件',
      'explored artifacts': '已探索交付工件',
      'explored file and artifact': '已探索文件与交付工件',
      'explored files and artifact': '已探索文件与交付工件',
      'explored file and artifacts': '已探索文件与交付工件',
      'explored files and artifacts': '已探索文件与交付工件',
      'ran command': '已运行命令',
      'ran commands': '已运行命令',
      edited: '已编辑',
      'edited file': '已编辑文件',
      'edited files': '已编辑文件',
      'edited artifact': '已编辑交付工件',
      'edited artifacts': '已编辑交付工件',
      'edited file and artifact': '已编辑文件与交付工件',
      'edited files and artifact': '已编辑文件与交付工件',
      'edited file and artifacts': '已编辑文件与交付工件',
      'edited files and artifacts': '已编辑文件与交付工件'
    };

    const EPHEMERAL_VERB_MAP = {
      Editing: '正在编辑',
      Reading: '正在读取',
      Listing: '正在列出',
      Searching: '正在搜索'
    };

    const EPHEMERAL_NOUN_MAP = {
      file: '文件',
      files: '文件',
      artifact: '交付工件',
      artifacts: '交付工件',
      'file and artifact': '文件与交付工件',
      'files and artifact': '文件与交付工件',
      'file and artifacts': '文件与交付工件',
      'files and artifacts': '文件与交付工件'
    };

    const RE_EPHEMERAL_SUMMARY =
      /^(Explored(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?|Ran\s+(?:\d+\s+)?commands?|Edited(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?)(?:,\s*(explored(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?|ran\s+(?:\d+\s+)?commands?|edited(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?))*$/i;
    const RE_EPHEMERAL_DUAL_OR_COUNT_CLAUSE =
      /^(explored|edited|ran)\s+(?:(\d+)\s+)?(files?|artifacts?|commands?)(?:\s+and\s+(?:(\d+)\s+)?(files?|artifacts?|commands?))?$/i;
    const RE_EPHEMERAL_ACTIVE = /^(Editing|Reading|Listing|Searching)\s+(.+)$/;
    const RE_EPHEMERAL_PATH_OR_CODE = /[\/\\_`"'~*@#<>[\]{}=+$]|\.\w|\.\*/;
    const RE_EPHEMERAL_SINGLE_IDENT = /^(?:[A-Z0-9_]{2,}|[a-z]+[A-Z][a-zA-Z0-9]*|[a-z0-9]+[-_][a-z0-9_-]+)$/;
    const RE_RUNNING_FOR = /^Running\s+for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
    const RE_RUNNING_CMD = /^Running\s+(?!commands?\b|processes\b|for\b|\(Dev\b)(.+)$/;
    const RE_UPDATED_AT =
      /^Updated\s+(?:((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}|\d{1,2}月\d{1,2}日),\s*)?((?:上午|下午)?\s*\d{1,2}:\d{2}(?:\s*[AP]M)?)$/;
    const RE_YOUR_PLAN = /^Your Plan:\s*([^\r\n]{1,80})$/i;
    const RE_EXITED_CODE_ONLY = /^Exited with code\s+(-?\d+)(\.)?$/i;
    const RE_SUMMARY_EXITED_CODE = /^([^\r\n]{1,220}?)\s*·\s*Exited with code\s+(-?\d+)$/;
    const RE_STARTED_SIDE_QUOTE = /^Started\s+(from|during)\s+[“"](.+)[”"]$/;
    const RE_FILES_CHANGED = /^(\d+)\s+files?\s+changed$/i;
    const RE_STEPS_CHIP = /^(\d+(?:\/\d+)?)\s+steps?$/i;
    const RE_DAYS_COUNT = /^(\d+)\s+days?$/i;
    const RE_SECONDS_COUNT = /^(\d+)\s+seconds?$/i;
    const RE_MOVE_TO_GROUP_NAMED = /^Move to Group:\s*(.+)$/i;
    const RE_REMOVE_FROM_RECENT = /^Remove\s+(.+?)\s+from\s+Recent$/i;
    const RE_SWARM_FROM = /^From\s+(@?[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/;
    const RE_SWARM_TO = /^To\s+(@?[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/;
    const RE_SWARM_UP_NEXT = /^Up next\s*·\s*(.+)$/i;
    const RE_SWARM_SHOW_EARLIER_POSTS = /^Show\s+(\d+)\s+earlier\s+posts?\s*\((\d+)\s+older\)$/i;
    const RE_SWARM_LOADING_EARLIER_POSTS = /^Loading earlier posts(?:…|\.\.\.)\s*\((\d+)\s+older\)$/i;
    const RE_SWARM_GOTO_SEQ = /^Go to #(\d+) on the Board$/i;
    const RE_SUFFIX_DEFAULT = / \(default\)$/i;
    const RE_SUFFIX_EXPERIMENTAL = / \(experimental\)$/i;
    const RE_DEMOTED = /^(\d+)\s+demoted$/i;
    const RE_EXCLUDED = /^(\d+)\s+excluded$/i;
    const RE_PROJECTS_COUNT = /^(\d+)\s+projects?$/i;
    const RE_NOT_USED_LIMIT = /^You have not used any of your (weekly|5-hour|five-hour|daily|monthly) limit\.?$/i;

    const RE_QUOTA_RESET_SWITCH =
      /^Your quota for (.+?) will reset on (.+?)\.\s*Switch to another available model to continue\.?$/i;
    const RE_QUOTA_REACHED_SWITCH =
      /^Your quota for (.+?) has been reached\.\s*Switch to another available model to continue\.?$/i;
    const RE_QUOTA_NEED_CREDITS =
      /^You need (?:at least (\d+)|more) AI Credits to send messages\.\s*To continue using (.+?) now, purchase more AI Credits\.?\s*/i;
    const RE_QUOTA_BASELINE_REFRESH = /^Your plan['’]s baseline quota will refresh on (.+?)\.(?=\s|$)\s*/i;
    const RE_QUOTA_ENABLE_OVERAGES = /^To continue using (.+?) now, enable AI Credit overages\.(?=\s|$)\s*/i;
    const RE_QUOTA_UPGRADE_PLAN =
      /^You can upgrade to a (higher )?Google AI (Ultra|Pro) plan to receive (higher|the highest) rate limits\.?$/i;

    const RE_ARIA_BRANCH = /^Branch, current:\s*(.*)$/i;
    const RE_ARIA_PROJECT = /^Select project(?:, current)?:\s*(.*)$/i;
    const RE_ARIA_LOCATION = /^(?:Where the agent runs, current|Select location(?:, current)?):\s*(.*)$/i;
    const RE_ARIA_VERSION = /^Version\s+([\d.]+(?:\s*·\s*\S+)?)$/i;
    const RE_ARIA_MODEL = /^(?:Select model|Model(?:\s+selector)?)(?:,\s*current)?:\s*(.*)$/i;
    const RE_ARIA_PERM_SEL =
      /^(?:(?:Permission mode|Agent permissions preset)\s+selector(?:,\s*current)?|(?:Permission mode|Agent permissions preset),\s*current):\s*(.*)$/i;
    const RE_ARIA_PERM_FIXED = /^(?:Permission mode|Agent permissions preset):\s*([^,(]+?)(?:\s*(?:,\s*(.+?)|\(([^)]+)\)))?$/i;
    const RE_ARIA_TURN = /^(?:Conversation turn\s+(\d+)\s+by\s+(User|Agent|Assistant)|Turn\s+(\d+)\s+of\s+(\d+))$/i;
    const RE_ARIA_LOAD_OLDER = /^(?:Load\s+(\d+)\s+older\s+turns?.*|Load older messages,\s*showing\s+(\d+)\s+of\s+(\d+))$/i;
    const RE_ARIA_CONTEXT_WINDOW =
      /^Context window\s+(?:about\s+)?(\d+(?:\.\d+)?)%\s+full(?:,\s*(compacted since the last response))?$/i;
    const RE_MODEL_NOTE_BTW = /\.\s+Applies to \/btw and messages sent after this turn\.?$/i;

    function lookupDict(s) {
      const k = normI18nText(s);
      if (!k) return null;
      if (typeof DICT[k] === 'string') return DICT[k];
      if (typeof NORM_DICT[k] === 'string') return NORM_DICT[k];
      const lk = k.toLowerCase();
      if (typeof LOWER_DICT[lk] === 'string') return LOWER_DICT[lk];
      return null;
    }

    function translateNoun(word) {
      const k = normI18nText(word);
      const low = k.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(ENTITY_NOUN_MAP, low)) {
        return ENTITY_NOUN_MAP[low];
      }
      return lookupDict(k) || k;
    }

    function isFilePathOrUri(s) {
      if (!s) return false;
      return (
        /^[a-zA-Z]:[\\/]/.test(s) ||
        /^[\\/~].*[\\/]/.test(s) ||
        /[\\/]SKILL\.md/i.test(s) ||
        /[\\/]\.gemini[\\/]/i.test(s) ||
        /^file:\/\//i.test(s)
      );
    }

    function formatCompactDurationZh(str) {
      const s = String(str || '').trim();
      if (s === '<1m' || s === '< 1m') return '不到 1 分钟';
      return s
        .replace(/(\d+)\s*d\b/gi, '$1 天')
        .replace(/(\d+)\s*h\b/gi, '$1 小时')
        .replace(/(\d+)\s*m\b/gi, '$1 分钟')
        .replace(/(\d+)\s*s\b/gi, '$1 秒')
        .replace(/\s+/g, ' ')
        .trim();
    }

    function formatUsageDuration(value) {
      const text = String(value || '').trim();
      if (!text) return null;
      const tokens =
        /([0-9]+(?:\.[0-9]+)?)\s*(years?|yrs?|yr|months?|mo|weeks?|wk|w|days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z])/gi;
      const parts = [];
      let end = 0;
      let match;
      while ((match = tokens.exec(text)) !== null) {
        const gap = text.slice(end, match.index);
        if (!/^[\s,]*$/.test(gap) && !(end === 0 && gap.trim() === '<')) return null;
        const unitKey = UNIT_ALIAS_TO_KEY[match[2].toLowerCase()] || 's';
        const name = UNIT_MAP_ZH[unitKey] || match[2];
        parts.push((end === 0 && gap.trim() === '<' ? '<' : '') + match[1] + ' ' + name);
        end = match.index + match[0].length;
      }
      return parts.length && !text.slice(end).trim() ? parts.join(' ') : null;
    }

    function translateLimitLabel(raw) {
      const s = String(raw || '').trim();
      if (/^daily\s+limit$/i.test(s)) return '每日限额';
      if (/^weekly\s+limit$/i.test(s)) return '每周限额';
      if (/^monthly\s+limit$/i.test(s)) return '每月限额';
      const m = s.match(/^([0-9]+)(?:[- ]*(s|sec|seconds?|m|min|minutes?|h|hr|hours?|d|days?|w|wk|weeks?))\s+limit$/i);
      if (m) {
        const unit = m[2].toLowerCase();
        const unitName = /^(?:w|wk|weeks?)$/.test(unit)
          ? '周'
          : /^(?:d|days?)$/.test(unit)
          ? '天'
          : /^(?:h|hr|hours?)$/.test(unit)
          ? '小时'
          : /^(?:m|min|minutes?)$/.test(unit)
          ? '分钟'
          : '秒';
        return m[1] + ' ' + unitName + '限额';
      }
      return null;
    }

    function translateResetPart(raw) {
      const reset = String(raw || '').trim().match(/^(?:Resets|Refreshes)\s+in\s+(.+)$/i);
      if (!reset) return null;
      const duration = formatUsageDuration(reset[1]);
      return duration ? duration + ' 后重置' : null;
    }

    function translateUsageText(value) {
      const combo = value.match(/^(.+?),\s*((?:resets|refreshes)\s+in\s+.+)$/i);
      if (combo) {
        const limitPart = translateLimitLabel(combo[1]) || lookupDict(combo[1]);
        const resetPart = translateResetPart(combo[2]);
        if (limitPart && resetPart) return limitPart + '，' + resetPart;
      }
      const limitLabel = translateLimitLabel(value);
      if (limitLabel) return limitLabel;
      const remaining = value.match(/^([0-9]+(?:\.[0-9]+)?\s*%|%)\s+left$/i);
      if (remaining) return remaining[1] + ' 剩余';
      const reset = translateResetPart(value);
      if (reset) return reset;
      return null;
    }

    function translateWithShortcut(val) {
      if (!val) return null;
      const match = val.match(
        /^(.+?)\s*\(((?:Ctrl|Cmd|Alt|Shift|⌘|⌥|⇧|⌃)\+?[^)]*|Enter|Escape|Esc|Space|Tab|Backspace|Delete|⏎|←|→|↑|↓|Aa|ab|\.\*|-|[a-zA-Z])\)$/i
      );
      if (match) {
        const prefix = match[1].trim();
        const transPref = lookupDict(prefix);
        if (transPref) {
          return transPref + ' (' + match[2] + ')';
        }
      }
      return null;
    }

    function formatEnglishDate(raw) {
      const s = String(raw || '').trim();
      let m = s.match(/^([A-Za-z]+)\.?\s+(\d{1,2}),\s*(\d{4})$/);
      if (m) {
        const mon = MONTH_NAME_TO_NUM[m[1].toLowerCase()];
        if (mon) return m[3] + ' 年 ' + mon + ' 月 ' + parseInt(m[2], 10) + ' 日';
      }
      m = s.match(/^(\d{1,2})\s+([A-Za-z]+)\.?\s+(\d{4})$/);
      if (m) {
        const mon = MONTH_NAME_TO_NUM[m[2].toLowerCase()];
        if (mon) return m[3] + ' 年 ' + mon + ' 月 ' + parseInt(m[1], 10) + ' 日';
      }
      m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (m) {
        return m[1] + ' 年 ' + parseInt(m[2], 10) + ' 月 ' + parseInt(m[3], 10) + ' 日';
      }
      return s;
    }

    function formatPlanAudience(raw) {
      const s = String(raw || '').trim();
      const low = s.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(PLAN_AUDIENCE_MAP, low)) {
        return PLAN_AUDIENCE_MAP[low];
      }
      if (/\s+and\s+/i.test(s)) {
        return s
          .split(/\s+and\s+/i)
          .map((p) => formatPlanAudience(p))
          .join(' 和 ');
      }
      return s;
    }

    function formatModelAvailability(model, timing, aud) {
      const isNow = /^now$/i.test(timing);
      return model + (isNow ? ' 现已向 ' : ' 目前已向 ') + formatPlanAudience(aud) + ' 开放';
    }

    function formatUpdatedAtZh(datePart, timePart) {
      if (!datePart) return '更新于 ' + timePart.trim();
      const mEnDate = datePart.trim().match(/^([A-Za-z]{3})\s+(\d{1,2})$/);
      if (mEnDate) {
        const mNum = MONTH_NAME_TO_NUM[mEnDate[1].toLowerCase()];
        if (mNum) {
          return '更新于 ' + mNum + '月' + mEnDate[2] + '日 ' + timePart.trim();
        }
      }
      return '更新于 ' + datePart.trim() + ' ' + timePart.trim();
    }

    function formatEphemeralObjectZh(count, noun) {
      const lowNoun = noun.toLowerCase();
      if (count) {
        const countedMap = {
          file: '个文件',
          files: '个文件',
          artifact: '个交付工件',
          artifacts: '个交付工件',
          command: '条命令',
          commands: '条命令'
        };
        return count + ' ' + (countedMap[lowNoun] || noun);
      }
      const bareMap = {
        file: '文件',
        files: '文件',
        artifact: '交付工件',
        artifacts: '交付工件',
        command: '命令',
        commands: '命令'
      };
      return bareMap[lowNoun] || noun;
    }

    function translateEphemeralClause(clause) {
      const low = clause.trim().toLowerCase();
      if (EPHEMERAL_CLAUSE_MAP[low]) return EPHEMERAL_CLAUSE_MAP[low];
      const mCount = low.match(RE_EPHEMERAL_DUAL_OR_COUNT_CLAUSE);
      if (mCount) {
        const vMap = { explored: '已探索', edited: '已编辑', ran: '已运行' };
        const verb = vMap[mCount[1]] || mCount[1];
        const firstObj = formatEphemeralObjectZh(mCount[2], mCount[3]);
        const head = mCount[2] ? verb + ' ' + firstObj : verb + firstObj;
        if (!mCount[5]) {
          return head;
        }
        const secondObj = formatEphemeralObjectZh(mCount[4], mCount[5]);
        return head + (mCount[4] ? '和 ' : '与') + secondObj;
      }
      return clause.trim();
    }

    function isEphemeralCodeOrPathTarget(obj) {
      if (!obj) return false;
      if (RE_EPHEMERAL_PATH_OR_CODE.test(obj)) return true;
      if (!/\s/.test(obj) && RE_EPHEMERAL_SINGLE_IDENT.test(obj)) return true;
      return false;
    }

    function translateEphemeralActive(trimmed, contextEl) {
      if (isInHeaderOrBreadcrumb(contextEl)) return null;
      const mActive = trimmed.match(RE_EPHEMERAL_ACTIVE);
      if (!mActive) return null;
      const obj = mActive[2].trim();
      const noun = EPHEMERAL_NOUN_MAP[obj.toLowerCase()];
      if (noun) return EPHEMERAL_VERB_MAP[mActive[1]] + noun;
      if (isEphemeralCodeOrPathTarget(obj)) {
        return EPHEMERAL_VERB_MAP[mActive[1]] + ' ' + obj;
      }
      return null;
    }

    function formatQuotaModelZh(rawModel) {
      const m = String(rawModel || '').trim();
      return !m || /^this model$/i.test(m) ? '该模型' : m;
    }

    function formatQuotaUpgradeZh(mUp) {
      const higherPrefix = mUp[1] ? '更高的 ' : ' ';
      const limitDesc = mUp[3].toLowerCase() === 'the highest' ? '最高速率配额' : '更高的配额速率限制';
      return '您可以升级到' + higherPrefix + 'Google AI ' + mUp[2] + ' 方案以获得' + limitDesc + '。';
    }

    function translateQuotaExhaustedZh(trimmed) {
      if (
        !trimmed ||
        (!trimmed.includes('quota') && !trimmed.includes('AI Credit') && !trimmed.includes('Google AI '))
      ) {
        return null;
      }
      const mUpStandalone = trimmed.match(RE_QUOTA_UPGRADE_PLAN);
      if (mUpStandalone) {
        return formatQuotaUpgradeZh(mUpStandalone);
      }
      const mReset = trimmed.match(RE_QUOTA_RESET_SWITCH);
      if (mReset) {
        const mod = formatQuotaModelZh(mReset[1]);
        return (mod === '该模型' ? '该模型' : mod + ' ') + '的配额将于 ' + mReset[2].trim() + ' 重置。请切换至其他可用模型继续。';
      }
      const mReached = trimmed.match(RE_QUOTA_REACHED_SWITCH);
      if (mReached) {
        const mod = formatQuotaModelZh(mReached[1]);
        return (mod === '该模型' ? '该模型' : mod + ' ') + '的配额已用尽。请切换至其他可用模型继续。';
      }

      let rest = trimmed;
      const parts = [];

      const mCredits = rest.match(RE_QUOTA_NEED_CREDITS);
      if (mCredits) {
        const needPart = mCredits[1] ? '至少 ' + mCredits[1] + ' ' : '更多 ';
        const mod = formatQuotaModelZh(mCredits[2]);
        parts.push(
          '发送消息需要' + needPart + 'AI 点数。如需立即继续使用' + (mod === '该模型' ? '该模型' : ' ' + mod) + '，请购买更多 AI 点数。'
        );
        rest = rest.slice(mCredits[0].length);
      }

      const mRefresh = rest.match(RE_QUOTA_BASELINE_REFRESH);
      if (mRefresh) {
        parts.push('当前方案的基础配额将于 ' + mRefresh[1].trim() + ' 刷新。');
        rest = rest.slice(mRefresh[0].length);
      }

      const mOver = rest.match(RE_QUOTA_ENABLE_OVERAGES);
      if (mOver) {
        const mod = formatQuotaModelZh(mOver[1]);
        parts.push('如需立即继续使用' + (mod === '该模型' ? '该模型' : ' ' + mod) + '，请开启 AI 点数超额抵扣。');
        rest = rest.slice(mOver[0].length);
      }

      if (parts.length === 0) return null;

      rest = rest.trim();
      if (rest) {
        const exactRest = lookupDict(rest) ?? (rest.endsWith('.') ? lookupDict(rest.slice(0, -1)) : undefined);
        if (typeof exactRest === 'string') {
          parts.push(exactRest.endsWith('。') ? exactRest : exactRest + '。');
        } else {
          const mUp = rest.match(RE_QUOTA_UPGRADE_PLAN);
          if (mUp) {
            parts.push(formatQuotaUpgradeZh(mUp));
          } else {
            parts.push(rest);
          }
        }
      }
      return parts.join('');
    }

    function translatePermissionChoice(value) {
      if (typeof value !== 'string') return null;

      const saveRule = value.match(/^\s*Yes,\s+save rule for\s+('[\s\S]*'|"[\s\S]*")\s+(in this conversation|globally)\s*$/i);
      if (saveRule) {
        const pattern = saveRule[1];
        const isConv = saveRule[2].toLowerCase() === 'in this conversation';
        return isConv ? '是，在此会话中为 ' + pattern + ' 保存规则' : '是，全局为 ' + pattern + ' 保存规则';
      }

      const match = value.match(/^\s*Yes,\s+and always allow\s+([\s\S]+)$/i);
      if (!match || /^in this (?:project|conversation)$/i.test(normI18nText(match[1]))) return null;

      const scoped = match[1].match(/^('[\s\S]*'|"[\s\S]*")\s+in this (project|conversation)\s*$/i);
      const command = scoped ? scoped[1] : match[1].trimEnd();
      const scope = scoped && scoped[2] ? scoped[2].toLowerCase() : '';
      if (scope === 'conversation') return '是，且在此会话中始终允许运行 ' + command;
      if (scope === 'project') return '是，且在此项目中始终允许运行 ' + command;
      return '是，且始终允许运行 ' + command;
    }

    function isSwarmUiContext(el) {
      if (typeof IS_SWARM_PLUGIN_FRAME !== 'undefined' && IS_SWARM_PLUGIN_FRAME) return true;
      try {
        let cur = el && el.nodeType === 1 ? el : (el && el.parentElement) || null;
        if (!cur && el && typeof el.getRootNode === 'function') {
          cur = el.getRootNode().host || null;
        }
        while (cur) {
          if (typeof cur.closest === 'function' && cur.closest(SWARM_UI_SELECTOR)) {
            return true;
          }
          const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
          cur = root && root.host ? root.host : null;
        }
      } catch (e) {}
      return false;
    }

    function translateSwarmComposite(raw) {
      if (!raw || typeof raw !== 'string') return null;
      const trimmed = raw.trim();
      const edgeMatch = trimmed.match(/^([^\s→]+)\s*→\s*([^\s:]+):\s*(\d+)\s+direct(?:,\s*(\d+)\s+via @all)?$/i);
      if (edgeMatch) {
        return (
          edgeMatch[1] +
          ' → ' +
          edgeMatch[2] +
          '：' +
          edgeMatch[3] +
          ' 次直接提及' +
          (edgeMatch[4] ? '，' + edgeMatch[4] + ' 次通过 @all' : '')
        );
      }
      const outsiderMatch = trimmed.match(/^(\S+)\s+\(not on the roster\)$/i);
      if (outsiderMatch) return outsiderMatch[1] + '（不在成员名单中）';
      const sharedBoardMatch = trimmed.match(/^Shared\s+(.+?)\s+board(?:\s+(.*))?$/i);
      if (sharedBoardMatch) {
        return '共享 ' + sharedBoardMatch[1] + ' 看板' + (sharedBoardMatch[2] ? ' ' + sharedBoardMatch[2] : '');
      }
      const runsOnMatch = trimmed.match(/^Runs on\s+(.+)$/);
      if (runsOnMatch) return '运行于 ' + runsOnMatch[1];
      const errMatch = trimmed.match(/^Error:\s*(.+)$/i);
      if (errMatch) return '错误：' + errMatch[1];
      const openMemberMatch = trimmed.match(/^Open\s+(@?[a-z0-9][a-z0-9._-]*)$/);
      if (openMemberMatch) return '打开 ' + openMemberMatch[1];
      const workingForMatch = trimmed.match(/^Working for\s+(@\S+)$/i);
      if (workingForMatch) return '正在为 ' + workingForMatch[1] + ' 工作';
      const waitingOnMemberMatch = trimmed.match(/^Waiting on\s+(@\S+)$/i);
      if (waitingOnMemberMatch) return '正在等待 ' + waitingOnMemberMatch[1];
      const waitingOnCountMatch = trimmed.match(/^Waiting on\s+(\d+)$/i);
      if (waitingOnCountMatch) return '正在等待 ' + waitingOnCountMatch[1] + ' 位成员';
      const waitersChipMatch = trimmed.match(/^(\d+)\s+waiting on\s+(@\S+)$/i);
      if (waitersChipMatch) return waitersChipMatch[1] + ' 位正在等待 ' + waitersChipMatch[2];
      const ofDoneMatch = trimmed.match(/^(\d+)\s+of\s+(\d+)\s+(?:tasks\s+)?done$/i);
      if (ofDoneMatch) return '已完成 ' + ofDoneMatch[1] + ' / ' + ofDoneMatch[2] + ' 项';
      const beeCountMatch = trimmed.match(/^(\d+)\s+bees?$/i);
      if (beeCountMatch) return beeCountMatch[1] + ' 位成员';
      const chipSummaryMatch = trimmed.match(/^(\d+)\s+(stuck|needs?\s+you|in\s+review|active|working|waiting|done|threads?\s+open)$/i);
      if (chipSummaryMatch) {
        const cnt = chipSummaryMatch[1];
        const k = chipSummaryMatch[2].toLowerCase().replace(/\s+/g, ' ');
        if (k === 'stuck') return cnt + ' 项卡住';
        if (k === 'needs you' || k === 'need you') return cnt + ' 项待您处理';
        if (k === 'in review') return cnt + ' 项审查中';
        if (k === 'active') return cnt + ' 项活跃';
        if (k === 'working') return cnt + ' 个工作中';
        if (k === 'waiting') return cnt + ' 个等待中';
        if (k === 'done') return cnt + ' 个已完成';
        return cnt + ' 条工作线进行中';
      }
      const liveTipMatch = trimmed.match(/^(Thinking|Latest action):\s*([\s\S]+)$/);
      if (liveTipMatch) {
        return (liveTipMatch[1] === 'Thinking' ? '思考中：' : '最新动作：') + liveTipMatch[2];
      }
      const lastSeenMatch = trimmed.match(/^last seen\s+(.+)\s+ago$/i);
      if (lastSeenMatch) {
        return '最近活跃于 ' + formatCompactDurationZh(lastSeenMatch[1]) + ' 前';
      }
      const sysAlertMatch = trimmed.match(/^@(\S+)\s+(ran out of quota|looks stuck|hit an error)$/i);
      if (sysAlertMatch) {
        const k = sysAlertMatch[2].toLowerCase();
        const msg = k === 'ran out of quota' ? ' 配额已耗尽' : k === 'looks stuck' ? ' 似乎卡住了' : ' 发生错误';
        return '@' + sysAlertMatch[1] + msg;
      }
      const exportPctMatch = trimmed.match(/^Exporting\s+(\d+%)$/i);
      if (exportPctMatch) return '正在导出 ' + exportPctMatch[1];
      const exportFileMatch = trimmed.match(/^(Exporting|Rendering)\s+(.+?)(?:\.\.\.|…)$/i);
      if (exportFileMatch) {
        return (exportFileMatch[1].toLowerCase() === 'exporting' ? '正在导出 ' : '正在渲染 ') + exportFileMatch[2] + '…';
      }
      const exportedMatch = trimmed.match(/^Exported\s+(.+?)\s+\((.+)\)$/i);
      if (exportedMatch) {
        const meta = translateSwarmComposite(exportedMatch[2]) || exportedMatch[2];
        return '已导出 ' + exportedMatch[1] + '（' + meta + '）';
      }
      const downloadMatch = trimmed.match(/^Download\s+(.+)$/i);
      if (downloadMatch) return '下载 ' + downloadMatch[1];
      const replayTitleMatch = trimmed.match(/^(.+?)\s+graph replay$/i);
      if (replayTitleMatch) return replayTitleMatch[1] + ' 关系图回放';
      const narratorFailMatch = trimmed.match(/^The narrator's last step failed:\s*(.+)$/i);
      if (narratorFailMatch) return '解说员最后一步失败：' + narratorFailMatch[1];
      const noPostsTipMatch = trimmed.match(/^([^:]+):\s*No posts yet$/i);
      if (noPostsTipMatch) return noPostsTipMatch[1] + '：暂无消息';
      const msgAriaMatch = trimmed.match(/^([a-z0-9][a-z0-9._-]*)\s+to\s+([^,]+(?:,\s*[^,]+)*),\s*(\d{1,2}:\d{2})$/i);
      if (msgAriaMatch) return msgAriaMatch[1] + ' 发给 ' + msgAriaMatch[2] + '，' + msgAriaMatch[3];

      if (!raw.includes('·') && !raw.includes('\n')) return null;
      let changed = false;
      const lines = raw.split('\n').map((line) => {
        const ln = normI18nText(line);
        const exactLine = lookupDict(ln);
        if (exactLine) {
          changed = true;
          return exactLine;
        }
        if (!line.includes(' · ')) return line;
        const segs = line.split(' · ').map((seg) => {
          const s = seg.trim();
          if (s === 'Coordinator') { changed = true; return '协调器'; }
          if (s === 'Working') { changed = true; return '工作中'; }
          if (s === 'Active') { changed = true; return '活跃'; }
          if (s === 'Waiting') { changed = true; return '等待中'; }
          if (s === 'Killed') { changed = true; return '已终止'; }
          if (s === 'Swarm start') { changed = true; return '蜂群启动'; }
          if (/^\d+\s+posts?$/i.test(s)) { changed = true; return s.replace(/^(\d+)\s+posts?$/i, '$1 条消息'); }
          if (/^\d+\s+members?$/i.test(s)) { changed = true; return s.replace(/^(\d+)\s+members?$/i, '$1 位成员'); }
          if (/^\d+\s+frames?$/i.test(s)) { changed = true; return s.replace(/^(\d+)\s+frames?$/i, '$1 帧'); }
          if (/^\d+\s+steps?$/i.test(s)) { changed = true; return s.replace(/^(\d+)\s+steps?$/i, '$1 步'); }
          if (/^\d+\s+unaddressed$/i.test(s)) { changed = true; return s.replace(/^(\d+)\s+unaddressed$/i, '$1 条未指定对象'); }
          if (/^\d+\s+unread$/i.test(s)) { changed = true; return s.replace(/^(\d+)\s+unread$/i, '$1 条未读'); }
          if (/^runs on\s+(.+)$/i.test(s)) { changed = true; return s.replace(/^runs on\s+(.+)$/i, '运行于 $1'); }
          if (Object.prototype.hasOwnProperty.call(SCOPED_SWARM_MAP, s)) {
            changed = true;
            return SCOPED_SWARM_MAP[s];
          }
          if (!s.includes('·') && !s.includes('\n')) {
            const sub = translateSwarmComposite(s);
            if (sub !== null) {
              changed = true;
              return sub;
            }
          }
          return seg;
        });
        return segs.join(' · ');
      });
      return changed ? lines.join('\n') : null;
    }

    // 声明式动态正则规则表（覆盖配额、日期、倒计时、权限、模型可用性、Swarm、MCP 与 v2.33-v2.35 新界面）
    const DYNAMIC_RULES = [
      // 步骤计划胶囊 (step-plan-chip)：如 "5/5 steps"、"2/5 steps · 1 failed · 1 skipped"、"5/5 steps. Show plan"
      [/^((?:\d+\/\d+\s+steps?|\d+\s+(?:failed|skipped))(?:\s*·\s*(?:\d+\/\d+\s+steps?|\d+\s+(?:failed|skipped)))*)(?:\.\s*(Show|Hide)\s+plan)?$/i, (m, body, toggle) => {
        const bodyZh = body
          .split(/\s*·\s*/)
          .map((seg) => {
            const s = seg.trim();
            if (/^\d+\/\d+\s+steps?$/i.test(s)) return s.replace(/^(\d+\/\d+)\s+steps?$/i, '$1 步');
            if (/^\d+\s+failed$/i.test(s)) return s.replace(/^(\d+)\s+failed$/i, '$1 项失败');
            if (/^\d+\s+skipped$/i.test(s)) return s.replace(/^(\d+)\s+skipped$/i, '$1 项跳过');
            return s;
          })
          .join(' · ');
        if (!toggle) return bodyZh;
        return bodyZh + '。' + (/^hide$/i.test(toggle) ? '收起计划' : '查看计划');
      }],
      // 列表展开 / 收起明细
      [/^Show\s+(\d+)\s+more(\s+(results?|items?|commands?|options?))?(\.\.\.)?$/i, (m, num, p2, type) => {
        if (type) {
          if (/result/i.test(type)) return '显示另外 ' + num + ' 个结果...';
          if (/command/i.test(type)) return '显示另外 ' + num + ' 个命令...';
          if (/item/i.test(type)) return '显示另外 ' + num + ' 个项目...';
          if (/option/i.test(type)) return '显示另外 ' + num + ' 个选项...';
        }
        return '显示另外 ' + num + ' 个...';
      }],
      [/^Show\s+(\d+)\s+breakdown(s)?$/i, (m, num) => '显示 ' + num + ' 项细目'],
      [/^Hide\s+breakdown(s)?$/i, () => '收起细目'],
      [/^Show\s+breakdown(s)?$/i, () => '显示细目'],
      [/^(?:\+\s*)?See\s+(\d+)\s+more(?:\s+(.+))?$/i, (m, num) => (/^\+/.test(m) ? '+ ' : '') + '展开另外 ' + num + ' 项'],
      [/^See\s+more\s+in\s+(.+)$/i, (m, name) => '在 ' + name + ' 中展开更多'],
      [/^See all\s*\((\d+)\)$/i, (m, num) => '查看全部 (' + num + ')'],

      // 会话删除与统计
      [/^(?:(Permanently delete)\s+)?(.+?)\s+including\s+(\d+)\s+active conversations?([.。])?$/i, (m, del, name, count, dot) => {
        return (del ? '永久删除 ' : '') + name + '（包含 ' + count + ' 个活跃会话）' + (dot ? '。' : '');
      }],
      [/^including\s+(\d+)\s+active conversations?([.。])?$/i, (m, count, dot) => '包含 ' + count + ' 个活跃会话' + (dot ? '。' : '')],
      [/^(\d+)\s+active conversations?([.。])?$/i, (m, count, dot) => count + ' 个活跃会话' + (dot ? '。' : '')],
      [/^Are you sure you want to delete (the |this )?project (.+?)\??$/i, (m, a, name) => '您确定要删除项目 ' + name + ' 吗？'],
      [/^Marked\s+(\d+)\s+conversations?\s+as\s+read$/i, (m, count) => '已将 ' + count + ' 个会话标记为已读'],
      [/^No more older messages,\s*showing\s+(\d+)\s+of\s+(\d+)$/i, (m, a, b) => '没有更多历史消息，当前显示 ' + a + ' / ' + b + ' 条'],

      // 问候语与语音交互
      [/^Hey\s+(.+?),\s+what should we build today\??$/i, (m, name) => (name.trim().toLowerCase() === 'there' ? '嗨，今天我们要构建什么？' : '嗨 ' + name.trim() + '，今天我们要构建什么？')],
      [/^Welcome back,\s*(.+?)\.\s*Where should we pick up\??$/i, (m, name) => '欢迎回来，' + name.trim() + '。我们从哪里继续？'],
      [/^Welcome back\.\s*Where should we pick up\??$/i, () => '欢迎回来。我们从哪里继续？'],
      [/^Good to see you,\s*(.+?)\.\s*What's next\??$/i, (m, name) => '很高兴见到您，' + name.trim() + '。接下来做什么？'],
      [/^Good to see you\.\s*What's next\??$/i, () => '很高兴见到您。接下来做什么？'],
      [/^Hi\s+(.+?),\s+what can we get done today\??$/i, (m, name) => '嗨 ' + name + '，今天有什么我们可以一起完成的？'],
      [/^What can we get done today\??$/i, () => '今天有什么我们可以一起完成的？'],
      [/^Good to see you(?:,\s*(.+?))?[.!]*$/i, (m, name) => (name && name.trim() ? '很高兴见到您，' + name.trim() + '。' : '很高兴见到您。')],
      [/^Welcome back(?:,\s*(.+?))?[.!]*$/i, (m, name) => (name && name.trim() ? '欢迎回来，' + name.trim() + '。' : '欢迎回来。')],
      [/^Hello,\s*(.+?)[.!]*$/i, (m, name) => '你好，' + name.trim() + '。'],
      [/^Hello[.!]$/i, () => '你好。'],
      [/^Hi there[.!]*$/i, () => '您好。'],
      [/^Hi\s+([^\s.!]+)[.!]*$/i, (m, name) => (name.toLowerCase() === 'there' ? '您好。' : '嗨，' + name.trim() + '。')],
      [/^(.+?),\s+voice\s+(\d+)\s+of\s+(\d+)$/i, (m, name, curr, total) => name + '，音色 ' + curr + ' / ' + total],
      [/^Voice\s+speed,\s+([0-9.]+x)$/i, (m, spd) => '语速，' + spd],

      // 按钮与快捷提示
      [/^Send message\s+(Enter|⏎|\u23ce)$/i, (m, key) => '发送消息 ' + key],
      [/^Queue message\s+(Enter|⏎|\u23ce)$/i, (m, key) => '排队发送消息 ' + key],
      [/^Send all\s*\((\d+)\)$/i, (m, num) => '全部发送 (' + num + ')'],
      [/^Open (Live transcript|Voice transcript),\s*(.+?)(?:\.\s*Summarizing call)?$/i, (m, kind, dur) => {
        const kZh = /^Live/i.test(kind) ? '实时转录' : '语音转录';
        const suffix = /Summarizing call$/i.test(m) ? '。正在总结通话' : '';
        return '打开' + kZh + '，' + dur + suffix;
      }],
      [/^Select all in$/i, () => '全选 '],
      [/^Uses your local clone,$/i, () => '使用本地克隆版本，'],
      [/^to have the agent generate a plan\.?$/i, () => '让智能体生成计划。'],

      // 配额刷新与 RPC 模型配额提示
      [/^(?:Refreshes|You have (?:used (?:some|all) of|reached) your (?:weekly|5-hour) limit, it will fully refresh) in (\d+) days?, (\d+) hours?\.?$/i, (m, d, h) => d + ' 天 ' + h + ' 小时后刷新'],
      [/^(?:Refreshes|You have (?:used (?:some|all) of|reached) your (?:weekly|5-hour) limit, it will fully refresh) in (\d+) hours?, (\d+) minutes?\.?$/i, (m, h, min) => h + ' 小时 ' + min + ' 分钟后刷新'],
      [/^(?:Refreshes|You have (?:used (?:some|all) of|reached) your (?:weekly|5-hour) limit, it will fully refresh) in (\d+) days?\.?$/i, (m, d) => d + ' 天后刷新'],
      [/^(?:Refreshes|You have (?:used (?:some|all) of|reached) your (?:weekly|5-hour) limit, it will fully refresh) in (\d+) hours?\.?$/i, (m, h) => h + ' 小时后刷新'],
      [/^(?:Refreshes|You have (?:used (?:some|all) of|reached) your (?:weekly|5-hour) limit, it will fully refresh) in (\d+) minutes?\.?$/i, (m, min) => min + ' 分钟后刷新'],
      [/^(?:Refreshes|You have (?:used (?:some|all) of|reached) your (?:weekly|5-hour) limit, it will fully refresh) in less than a minute\.?$/i, () => '不到 1 分钟后刷新'],
      [/^(?:Refreshes|You have (?:used (?:some|all) of|reached) your (?:weekly|5-hour) limit, it will fully refresh) in a few seconds\.?$/i, () => '几秒后刷新'],
      [/^Available AI Credits:\s*(.+)$/i, (m, val) => '可用 AI 额度：' + val],
      [/^You have hit your (weekly|daily|monthly|\d+-hour) limit,\s*it (?:will refresh|refreshes) in (.+?)\.\s*If on a supported paid plan, you can use AI credits in the interim(?:\s*(or upgrade to a higher tier))?\.?$/i, (m, unit, when, upgrade) => {
        const u = unit.toLowerCase();
        const uSc = u === 'weekly' ? '每周额度' : u === 'daily' ? '每日额度' : u === 'monthly' ? '每月额度' : ' ' + u.replace(/-hour$/i, '') + ' 小时';
        const dur = formatUsageDuration(when) || when;
        return '您已达到' + uSc + '限制，将于 ' + dur + ' 刷新。若您使用受支持的付费计划，可在此期间使用 AI 额度' + (upgrade ? '，或升级至更高层级' : '') + '。';
      }],
      [/^You have hit your (weekly|daily|monthly|\d+-hour) limit,\s*(?:so\s+)?the (weekly|daily|monthly|\d+-hour) limit does not currently apply\.\s*Your (?:weekly|daily|monthly|\d+-hour) limit will (?:(fully)\s+)?refresh in (.+?)\.?$/i, (m, hit, other, fully, when) => {
        const label = (w) => {
          const l = w.toLowerCase();
          if (l === 'weekly') return '每周额度';
          if (l === 'daily') return '每日额度';
          if (l === 'monthly') return '每月额度';
          return ' ' + l.replace(/-hour$/i, '') + ' 小时';
        };
        const hitSc = label(hit);
        const otherSc = label(other).trimStart();
        const dur = formatUsageDuration(when) || when;
        return '您已达到' + hitSc + '限制，' + otherSc + '限制目前不适用。您的' + hitSc + '限制将于 ' + dur + (fully ? ' 完全刷新' : ' 刷新') + '。';
      }],
      [/^You have used (some|all|most) of your (weekly|daily|monthly|five-hour|\d+-hour) limit,?\s*it will (?:(fully)\s+)?refresh in (.+?)\.?$/i, (m, deg, unit, fully, when) => {
        const degMap = { some: '部分', all: '全部', most: '大部分' };
        const l = unit.toLowerCase();
        const uSc =
          l === 'weekly' ? '每周额度' : l === 'daily' ? '每日额度' : l === 'monthly' ? '每月额度' : l === 'five-hour' ? ' 5 小时' : ' ' + l.replace(/-hour$/i, '') + ' 小时';
        const dur = /^less than a minute$/i.test(when.trim()) ? '不到 1 分钟' : formatUsageDuration(when) || when;
        return '您已使用' + (degMap[deg.toLowerCase()] || deg) + uSc + '限制，将于 ' + dur + (fully ? ' 完全刷新' : ' 刷新') + '。';
      }],
      [/^Models within this group:\s*(.+)$/i, (m, models) => '此分组包含的模型：' + models],
      [/^(.+?)\s+(Weekly|Daily|Monthly|Five[- ]Hour|5[- ]Hour)\s+Limit$/i, (m, prefix, unit) => {
        const u = unit.toLowerCase();
        const uSc = u === 'weekly' ? '每周限额' : u === 'daily' ? '每日限额' : u === 'monthly' ? '每月限额' : '5 小时限额';
        return prefix + ' ' + uSc;
      }],
      [/^For paid Pro plans,\s*(.+?)\s+quota is separate\.\s*Higher\s+\1\s+quota\s*\(included as part of the larger\s+(.+?)\s+quota bucket\)\s*is available on Ultra plans\.?$/i, (m, model, bucket) => {
        return '在 Pro 付费方案中，' + model + ' 配额独立计算。Ultra 方案提供更高的 ' + model + ' 配额（包含在更大的 ' + bucket + ' 配额池中）。';
      }],
      [/^You can upgrade to a\s+(.+?)\s+plan to receive higher rate limits\.?$/i, (m, plan) => '您可以升级到 ' + plan + ' 计划以获得更高的速率限制。'],
      [/^The original\s+(.+?)\s+model for advanced workflows\.?$/i, (m, model) => '适用于高级工作流的初代 ' + model + ' 模型'],
      [/^Compacting\s*·\s*(\d+m\s+\d+s|\d+[smhd])$/i, (m, dur) => '正在压缩上下文 · ' + formatCompactDurationZh(dur)],
      [/^Preparing tool calls\s*\((\d+)\)$/i, (m, n) => '正在准备工具调用 (' + n + ')'],
      [/^Settings\s*-\s*(.+)$/i, (m, screen) => {
        const s = screen.trim();
        return '设置 - ' + (lookupDict(s) || s);
      }],
      [/^Your plan's baseline quota will refresh on\s+(.+?)\.?$/i, (m, when) => '您套餐的基础配额将于 ' + when + ' 刷新。'],
      [/^(\d+)\s+banked resets?\s+available$/i, (m, n) => '可用 ' + n + ' 次备用重置'],
      [/^Use banked reset\s*\((\d+)\s+left\)$/i, (m, n) => '使用备用重置（剩余 ' + n + ' 次）'],
      [/^Direct upload limits:\s*up to\s+(\d+)\s+files?\s+and\s+(.+?)\s+per message,\s*or\s+(\d+)\s+files?\s+per folder\.?$/i, (m, maxFiles, maxSize, maxFolder) => {
        return '直传限制：每条消息最多 ' + maxFiles + ' 个文件且不超过 ' + maxSize + '，或每个文件夹最多 ' + maxFolder + ' 个文件。';
      }],
      [/^This file exceeds the\s+(.+?)\s+upload limit\.?$/i, (m, size) => '此文件超出 ' + size + ' 上传限制。'],
      [/^The folder\s+[“"](.+?)[”"]\s+exceeds the\s+(\d+)\s+file upload limit\.?$/i, (m, name, n) => '文件夹“' + name + '”超出 ' + n + ' 个文件的上传数量限制。'],
      [/^The folder\s+[“"](.+?)[”"]\s+exceeds the\s+(.+?)\s+upload limit\.?$/i, (m, name, size) => '文件夹“' + name + '”超出 ' + size + ' 上传大小限制。'],
      [/^The folder\s+[“"](.+?)[”"]\s+is nested deeper than\s+(\d+)\s+levels?\.?$/i, (m, name, n) => '文件夹“' + name + '”的嵌套层级超过了 ' + n + ' 层。'],
      [/^Combined attachments can't exceed\s+(.+?)\s+per message\.?$/i, (m, size) => '单条消息的附件总大小不能超过 ' + size + '。'],
      [/^You can attach up to\s+(\d+)\s+files?\s+per message\.?$/i, (m, n) => '每条消息最多可附加 ' + n + ' 个文件。'],
      [/^[“"](.+?)[”"]\s+exceeds the\s+(.+?)\s+MB file size limit\.?$/i, (m, name, mb) => '“' + name + '”超出 ' + mb + ' MB 文件大小限制。'],
      [/^Found\s+(.+?)\s+on this computer\.?$/i, (m, apps) => '在此电脑上发现了 ' + apps + '。'],
      [/^(\d+)\s+items?\s+selected$/i, (m, n) => '已选择 ' + n + ' 项'],
      [/^(.+?)\s*·\s*(\d+)\s+items?\s+ready to import$/i, (m, root, n) => root + ' · ' + n + ' 项可导入'],
      [/^Imported\s+(\d+)\s+items?\s+into Antigravity\.?$/i, (m, n) => '已将 ' + n + ' 项导入 Antigravity。'],
      [/^(\d+)\s+chats?\s+(?:was|were)\s+already imported and (?:was|were) skipped\.?$/i, (m, n) => '已跳过 ' + n + ' 个先前已导入的对话。'],
      [/^(\d+)\s+rule items?\s+from selected apps$/i, (m, n) => '来自所选应用的 ' + n + ' 条规则'],
      [/^(\d+)\s+skills?,\s*MCP servers?,\s*(?:or|and)\s+tools?\s+from selected apps$/i, (m, n) => '来自所选应用的 ' + n + ' 项技能、MCP 服务器与工具'],
      [/^(\d+)\s+recent local sessions?\s+from the last 30 days$/i, (m, n) => '最近 30 天内的 ' + n + ' 个本地会话'],
      [/^Plugins environment:\s*(.+?)\s*\(Offline\)$/i, (m, loc) => '插件环境：' + (lookupDict(loc.trim()) || loc.trim()) + '（离线）'],
      [/^Plugins environment:\s*(.+)$/i, (m, loc) => '插件环境：' + (lookupDict(loc.trim()) || loc.trim())],
      [/^(.+?)\s+blocked by organization policy$/i, (m, title) => title + ' 已被组织策略拦截'],
      [/^Moved queued message to position\s+(\d+)\s+of\s+(\d+)$/i, (m, pos, total) => '已将排队消息移至第 ' + pos + ' / ' + total + ' 位'],
      [/^Reorder:\s*(.+)$/i, (m, msg) => '调整顺序：' + msg],
      [/^Take control of\s+(.+)$/i, (m, label) => '接管 ' + label],
      [/^Live tab of\s+(.+)$/i, (m, label) => '“' + label + '”的实时标签页'],
      [/^Keyboard input for\s+(.+)$/i, (m, label) => '“' + label + '”的键盘输入'],
      [/^Browser\s+(\d+)$/, (m, n) => '浏览器 ' + n],
      [/^Waiting for approval to\s+([^:]+?)(?::\s*(.+))?$/i, (m, act, target) => {
        const actMap = {
          read: '读取',
          write: '写入',
          run: '运行',
          'run (unsandboxed)': '运行（非沙盒）',
          use: '使用',
          'download from': '从以下来源下载',
          'grant administrator access': '授予管理员权限',
          'grant administrator access for': '授予管理员权限',
          access: '访问'
        };
        const actTrim = act.trim();
        const actZh = actMap[actTrim.toLowerCase()] || lookupDict(actTrim) || actTrim;
        return '等待批准' + (/^[\u4e00-\u9fff]/.test(actZh) ? '' : ' ') + actZh + (target ? '：' + target : '');
      }],
      [/^Waiting for (\d+) timers$/i, (m, n) => '正在等待 ' + n + ' 个计时器'],
      [/^Waiting for timer$/i, () => '正在等待计时器'],
      [/^(\d+) (subagents\/tasks|subagents?|tasks?) running$/i, (m, n, kind) => {
        const k = kind.toLowerCase();
        return n + (k === 'subagents/tasks' ? ' 个子智能体/任务' : k.startsWith('subagent') ? ' 个子智能体' : ' 个任务') + '运行中';
      }],
      [/^(\d+) subagents? blocked$/i, (m, n) => n + ' 个子智能体受阻'],
      [/^Started (\d+) subagents?$/i, (m, n) => '已启动 ' + n + ' 个子智能体'],
      [/^(\d+(?:\.\d+)?)% used$/i, (m, pct) => '已占用 ' + pct + '%'],
      [/^(\d+(?:\.\d+)?)% of the context window used$/i, (m, pct) => '上下文窗口已占用 ' + pct + '%'],
      [/^([0-9.,]+[kKmM]?)\s+of\s+([0-9.,]+[kKmM]?)\s+tokens$/i, (m, used, max) => used + ' / ' + max + ' tokens'],
      [/^No settings match\s+[“"](.+)[”"]$/i, (m, q) => '未找到与“' + q + '”匹配的设置'],
      [/^Low contrast ratio \(([^)]+)\)\.\s*Text may be hard to read\.?$/i, (m, ratio) => '对比度偏低（' + ratio + '），文字可能较难辨认。'],

      // 预设、权限与工具 Token 预算
      [/^Learn more about (.+)$/i, (m, p) => {
        let translatedPreset = p;
        const pLow = p.toLowerCase();
        if (pLow === 'default' || pLow.includes('默认')) translatedPreset = '默认 (Default)';
        else if (pLow === 'inherit global' || pLow.includes('继承全局')) translatedPreset = '继承全局 (Inherit Global)';
        else if (pLow === 'full machine' || pLow.includes('全机')) translatedPreset = '全机访问 (Full Machine)';
        else if (pLow === 'turbo mode' || pLow.includes('极速')) translatedPreset = '极速模式 (Turbo Mode)';
        else if (pLow === 'custom' || pLow.includes('自定义')) translatedPreset = '自定义 (Custom)';
        return '了解更多关于 ' + translatedPreset + ' 的信息';
      }],
      [/^Yes, allow downloads from (.+) for this run$/i, (m, site) => '是，本次运行允许从 ' + site + ' 下载'],
      [/^Yes, allow downloads from (.+) in this conversation$/i, (m, site) => '是，在此会话中允许从 ' + site + ' 下载'],
      [/^Yes, always allow downloads from (.+)$/i, (m, site) => '是，始终允许从 ' + site + ' 下载'],
      [/^Yes, allow (.+) in this conversation$/i, (m, target) => '是，在此会话中允许 ' + target],
      [/^Yes, always allow (.+)$/i, (m, target) => '是，始终允许 ' + target],
      [/^(\d+) tools? enabled$/i, (m, num) => num + ' 个工具已启用'],
      [/^(\d+)\s+tools?$/i, (m, num) => num + ' 个工具'],
      [/^(\d+)\s+rules?\s+exceeded the rules budget and (?:was|were) demoted from full inline content to a file-path pointer\.?$/i, (m, n) => {
        return n + ' 条规则超出规则预算，已从完整内联内容降级为文件路径指针。';
      }],
      [/^(\d+)\s+items?\s+in\s+(.+?)\s+exceeded the customization budget and (?:was|were) excluded from context\.?$/i, (m, n, label) => {
        const lTrim = label.trim();
        const ctxGroupMap = {
          skills: '技能',
          rules: '规则',
          'mcp tools': 'MCP 工具',
          subagents: '子代理',
          plugins: '插件',
          workflows: '工作流',
          flows: '流程',
          tools: '内置工具'
        };
        const lZh = ctxGroupMap[lTrim.toLowerCase()] || lookupDict(lTrim) || lTrim;
        return lZh + '中有 ' + n + ' 项超出自定义项预算，已从上下文中排除。';
      }],
      [/^(\d+)\s+tools?\s+excluded$/i, (m, num) => num + ' 个工具已排除'],
      [/^Exceeded the rules token budget\.\s+Full rule content\s+\(([\d,]+)\s+tokens?\)\s+was replaced with a lightweight file-path pointer in context\.$/i, (m, num) => {
        return '已超出规则 Token 预算。完整规则内容 (' + num + ' 个 Token) 已在上下文中替换为轻量级文件路径指针。';
      }],
      [/^All tools in this MCP server\s+\(([\d,]+)\s+tokens?\)\s+exceeded the customization budget and were excluded from context\.$/i, (m, num) => {
        return '此 MCP 服务器中的所有工具 (' + num + ' 个 Token) 均已超出自定义项预算，并已从上下文中排除。';
      }],
      [/^(\d+)\s+tools?\s+in this MCP server\s+\(([\d,]+)\s+tokens?\)\s+exceeded the customization budget and were excluded from context\.$/i, (m, tCount, num) => {
        return '此 MCP 服务器中有 ' + tCount + ' 个工具 (' + num + ' 个 Token) 超出自定义项预算，并已从上下文中排除。';
      }],
      [/^Exceeded the customization token budget\s+\(([\d,]+)\s+tokens?\)\s+and was excluded from context\.$/i, (m, num) => {
        return '超出自定义项 Token 预算 (' + num + ' 个 Token)，已从上下文中排除。';
      }],
      [/^(Rules|Skills|Mcp Tools): ([\d,]+) tokens$/i, (m, kind, num) => {
        const kindMap = { Rules: '规则', Skills: '技能', 'Mcp Tools': 'MCP 工具' };
        return (kindMap[kind] || kind) + '：' + num + ' Token';
      }],

      // 版本、时间戳与超时报错
      [/^Version\s+([\d.]+(?:\s*·\s*\S+)?)$/i, (m, v) => '版本 ' + v],
      [/^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|w|mo|y|yr|yrs)\s+ago$/i, (m, num, unit) => {
        const key = UNIT_ALIAS_TO_KEY[unit.toLowerCase()] || unit;
        return num + (UNIT_MAP_ZH[key] || unit) + '前';
      }],
      [/^(.+?): context deadline exceeded$/i, (m, prefix) => prefix + ': 请求超时 (context deadline exceeded)'],
      [/^(.+?): i\/o timeout$/i, (m, prefix) => prefix + ': I/O 超时 (i/o timeout)'],

      // 远程 MCP 通用描述句式
      [/^The (.+?) remote MCP server lets you access and run (.+?) tools to (.+)$/i, (m, name, tools, purpose) => {
        return name + ' 远程 MCP 服务器可让您访问并运行 ' + tools + ' 工具，用于 ' + purpose;
      }],
      [/^The (.+?) remote MCP server lets you manage (.+) resources\.?$/i, (m, name, res) => {
        return name + ' 远程 MCP 服务器可让您管理 ' + res + ' 资源。';
      }],
      [/^The (.+?) remote MCP server (allows you to|lets you) (.+)$/i, (m, name, verb, rest) => {
        const text = rest
          .replace(/enroll projects/gi, '注册项目')
          .replace(/generate audit and scope reports/gi, '生成审计与范围报告')
          .replace(/check resource enrollment statuses/gi, '检查资源注册状态')
          .replace(/in the (.+?) region/gi, (rm, r) => '在 ' + r + ' 区域');
        return name + ' 远程 MCP 服务器允许您 ' + text;
      }],

      // 反馈、思考状态、浏览器安全警告与步骤汇总
      [/^Send feedback as(\s+(.+))?$/i, (m, p1, email) => (email ? '以 ' + email + ' 身份发送反馈' : '以如下身份发送反馈：')],
      [/^(Thought|Thinking|Worked) for\s+(.+)$/i, (m, verb, rest) => {
        const vZh = /^Thought/i.test(verb) ? '已思考 ' : /^Thinking/i.test(verb) ? '正在思考 ' : '已工作 ';
        let durPart = rest.trim();
        let updateSuffix = '';
        const updMatch = durPart.match(/^(.*?)\s*·\s*(\d+)\s+updates?$/i);
        if (updMatch) {
          durPart = updMatch[1].trim();
          updateSuffix = ' · ' + updMatch[2] + ' 项更新';
        }
        const dZh = durPart
          .replace(/(\d+)\s*h(?:ours?|r)?(?![a-z])/gi, '$1 小时')
          .replace(/(\d+)\s*m(?:inutes?|in)?(?![a-z])/gi, '$1 分钟')
          .replace(/(\d+)\s*s(?:econds?|ec)?(?![a-z])/gi, '$1 秒');
        return vZh + dZh + updateSuffix;
      }],
      [/^(?:(·\s*))?(\d+)\s+updates?$/i, (m, dot, num) => (dot ? ' · ' : '') + num + ' 项更新'],
      [/^Low contrast ratio\s*\(([^)]+)\)\.\s*Text may be hard to read\.?$/i, (m, ratio) => '对比度过低 (' + ratio + ')，文字可能难以阅读。'],
      [/^Preview unavailable\s*[—–-]\s*(.+)$/i, (m, reason) => '预览不可用 — ' + reason],
      [/^Proceed to\s+(.+?)\s+\(unsafe\)$/i, (m, host) => '继续前往 ' + host + '（不安全）'],
      [/^\(?for example, passwords, messages, or credit cards\)?\.?$/i, () => '（例如：密码、通讯内容或信用卡）。'],
      [/^may sign you out of this site\.?$/i, () => '可能会导致您退出此网站。'],
      [/^normally uses encryption to protect your information\. When the browser tried to connect to$/i, () => '通常使用加密技术来保护您的信息。当浏览器本次尝试连接到 '],
      [/^this time, the website sent back unusual and incorrect credentials\.?$/i, () => ' 时，该网站发回了异常且不正确的凭据。'],
      [/^(.+?)\s+normally uses encryption to protect your information\.\s*When the browser tried to connect to\s+(.+?)\s+this time,\s*the website sent back unusual and incorrect credentials\.?$/i, (m, h1, h2) => {
        return h1 + ' 通常使用加密技术来保护您的信息。当浏览器本次尝试连接到 ' + h2 + ' 时，该网站发回了异常且不正确的凭据。';
      }],
      [/^The certificate was rejected \((.+)\)\.\s*$/i, (m, code) => '证书已被拒绝 (' + code + ')。'],
      [/^Nothing is running on port (\d+)$/i, (m, port) => '端口 ' + port + ' 上没有正在运行的服务'],
      [/^Resume the conversation to start its workspace again, then start the server on port (\d+) and retry\.$/i, (m, port) => {
        return '请恢复会话以重新启动其工作区，然后在端口 ' + port + ' 上启动服务器并重试。';
      }],
      [/^No server is listening on port (\d+) inside the remote workspace\. Start it, or ask the agent to, then retry\.$/i, (m, port) => {
        return '远程工作区内的端口 ' + port + ' 没有服务器正在监听。请启动服务器（或让智能体启动），然后重试。';
      }],
      [/^Help us improve\s+(.+?)\.?$/i, (m, app) => '帮助我们改进 ' + app + '。'],
      [/^Get Anything Done with\s+(.+)$/i, (m, app) => '用 ' + app + ' 搞定一切'],
      [/^Customize your experience from visual themes to how autonomous your agent acts and what\s+(.+?)\s+says\.?$/i, (m, app) => {
        return '自定义您的使用体验，从视觉主题到智能体的自主程度以及 ' + app + ' 的提示音。';
      }],
      [/^(.+?)'s agents are powerful\.\s*They can edit files,\s*run commands,\s*and browse the web\.?$/i, (m, app) => {
        return app + ' 的智能体功能强大，可以编辑文件、运行命令以及浏览网页。';
      }],
      [/^Google\s+(.+?)\s+Terms of Service$/i, (m, app) => 'Google ' + app + ' 服务条款'],
      [/^Review permissions for\s+(.+)$/i, (m, name) => '查看 ' + name + ' 的权限'],
      [/^(?:Auth|Authorization) code for\s+(.+)$/i, (m, name) => name + ' 的授权码'],
      [/^(.+?),\s*(\d+)\s+grants?$/i, (m, name, count) => name + '，' + count + ' 项授权'],
      [/^Set up\s+(.+)$/i, (m, name) => '配置 ' + name],
      [/^On top of those defaults,\s*(.+?)\s+requests the access below\.$/i, (m, name) => '除上述默认权限外，' + name + ' 还请求以下访问权限。'],
      [/^(\d+)\s+calls?\s*·\s*([0-9.]+)\s*MB$/i, (m, count, mb) => count + ' 次通话 · ' + mb + ' MB'],
      [/^Deleted\s+(\d+)\s+recordings?\s*\(([0-9.]+)\s*MB\)$/i, (m, count, mb) => '已删除 ' + count + ' 条录音（' + mb + ' MB）'],
      [/^Failed to delete recordings:\s*(.+)$/i, (m, err) => '删除录音失败：' + err],
      [/^This deletes\s+(\d+)\s+call recordings?\s*\(([0-9.]+)\s*MB\)\s+from your machine\.\s*You can't undo this\.$/i, (m, count, mb) => {
        return '这将从您的计算机中删除 ' + count + ' 条通话录音（' + mb + ' MB）。此操作无法撤销。';
      }],
      [/^Step\s+(\d+)\s+of\s+(\d+)$/i, (m, a, b) => '第 ' + a + ' 步，共 ' + b + ' 步'],
      [/^\+(\d+)\s+more$/i, (m, num) => '另外 +' + num + ' 项'],
      [/^Not referenced by any feature\s*\((\d+)\)$/i, (m, num) => '未被任何功能引用 (' + num + ')'],
      [/^Zipping\s+(.+?)(\.\.\.|…)?$/i, (m, name) => '正在压缩 ' + name + '...'],
      [/^There are currently no Build with\s+(.+?)\s+plugins available\.?$/i, (m, partner) => '当前没有可用的 Build with ' + partner + ' 插件。'],
      [/^To switch accounts,\s*sign out in the\s+(.+?)\s+and sign in again\.?$/i, (m, place) => '如需切换账户，请在' + place + '中退出登录并重新登录。'],
      [/^No MCP servers found for\s+"(.+)"$/i, (m, q) => '未找到与“' + q + '”相关的 MCP 服务器'],
      [/^Agents created by\s+(.+?)\s+can apply across workspaces,\s*while project agents apply to\s+(.+?)\.?$/i, (m, a, b) => {
        return '由 ' + a + ' 创建的智能体可跨工作区生效，而项目智能体仅作用于 ' + b + '。';
      }],
      [/^An?\s+(automation|scheduled task)\s+with this name already exists\.\s*Choose a different name\.?$/i, (m, kind) => {
        return '已存在同名的' + (/automation/i.test(kind) ? '自动化任务' : '定时任务') + '，请选择其他名称。';
      }],
      [/^Choose\s+(.+?)'s\s+Voice$/i, (m, app) => '选择 ' + app + ' 的声音'],
      [/^Microphone blocked\.\s*Allow in\s+(.+?)\.?$/i, (m, place) => '麦克风已被阻止。请在 ' + place + ' 中允许。'],
      [/^Microphone access for\s+(.+?)\s+was denied\.\s*Quit and reopen the app to be asked again\.?$/i, (m, host) => {
        return host + ' 的麦克风访问权限已被拒绝。请退出并重新打开应用以再次询问。';
      }],
      [/^Microphone access for\s+(.+?)\s+wasn['’]t allowed\.?$/i, (m, host) => '尚未允许 ' + host + ' 访问麦克风。'],
      [/^Agent needs permission to act on\s+(.+)$/i, (m, target) => '智能体需要权限才能对 ' + target + ' 执行操作'],
      [/^The browser blocked the download of\s+(.+?):\s*the agent browser does not download this file type(.*)$/i, (m, file, rest) => {
        return '浏览器已阻止下载 ' + file + '：智能体浏览器不支持下载此文件类型' + rest;
      }],
      [/^Blocked external popup navigation to\s+"(.+)"$/i, (m, url) => '已阻止外部弹窗导航：“' + url + '”'],
      [/^Blocked navigation to\s+"(.+)"$/i, (m, url) => '已阻止导航至：“' + url + '”'],
      [/^Blocked popup to\s+"(.+)"$/i, (m, url) => '已阻止弹窗：“' + url + '”'],
      [/^Blocked cross-origin subframe\s+"(.+)"$/i, (m, url) => '已阻止跨源子框架：“' + url + '”'],
      [/^Build with\s+(.+?)\s+Plugins$/i, (m, partner) => '基于 ' + partner + ' 插件构建'],
      [/^Open the\s+(.+?)\s+plugin$/i, (m, name) => '打开 ' + name + ' 插件'],
      [/^Managed by the\s+(.+?)\s+plugin$/i, (m, name) => '由 ' + name + ' 插件管理'],
      [/^Open\s+(.+?)\s+skill$/i, (m, name) => '打开 ' + name + ' 技能'],
      [/^The\s+(.+?)\s+MCP server requires configuration parameters before it can be started\.?$/i, (m, srv) => srv + ' MCP 服务器需要配置参数后才能启动。'],
      [/^Cannot add folder:\s*"(.+?)"\s+is not a valid folder location\.?$/i, (m, loc) => '无法添加文件夹：“' + loc + '”不是有效的文件夹位置。'],
      [/^The folder\s+[“"](.+?)[”"]\s+does not exist\.\s*Would you like to create it\?$/i, (m, name) => '文件夹“' + name + '”不存在，是否要创建？'],
      [/^[“"](.+?)[”"]\s+isn['’]t a valid folder name\.?$/i, (m, name) => '“' + name + '”不是有效的文件夹名称。'],
      [/^A file already exists at\s+(.+?)\.?$/i, (m, p) => '在 ' + p + ' 已存在同名文件。'],
      [/^(Created automation|Enabled|Deleted|Started|Restarted|Failed to delete|Failed to start)\s+"(.+?)"\.?$/i, (m, verb, name) => {
        const vMap = {
          'created automation': '已创建自动化任务',
          enabled: '已启用',
          deleted: '已删除',
          started: '已启动',
          restarted: '已重启',
          'failed to delete': '删除失败',
          'failed to start': '启动失败'
        };
        return (vMap[verb.toLowerCase()] || verb) + '“' + name + '”。';
      }],
      [/^(Unfold|Fold)\s+lines\s+(\d+)-(\d+)$/i, (m, act, a, b) => (/^unfold$/i.test(act) ? '展开第 ' : '折叠第 ') + a + '-' + b + ' 行'],
      [/^Failed to save cloud permission settings:\s*(.+)$/i, (m, err) => '保存云端权限设置失败：' + err],
      [/^System default\s*\((.+)\)$/i, (m, dev) => '系统默认 (' + dev + ')'],
      [/^Zoom\s+(\d+)%,\s*reset to fit$/i, (m, pct) => '缩放 ' + pct + '%，重置为适应窗口'],
      [/^Recording shortcut for\s+(.+?)\.\s*Press keys to bind,\s*Enter to save,\s*Escape to cancel\.?$/i, (m, name) => {
        return '正在录制 ' + name + ' 的快捷键。请按下按键组合绑定，按 Enter 保存，按 Escape 取消。';
      }],
      [/^This window's agents,\s*files,\s*and terminals are on\s+(.+?)\.?$/i, (m, host) => '此窗口的智能体、文件和终端位于 ' + host + '。'],
      [/^When toggled on,\s*(.+?)\s+collects usage data to help Google enhance performance and features\.?$/i, (m, app) => {
        return '开启后，' + app + ' 会收集使用数据以帮助 Google 改进性能和功能。';
      }],
      [/^When toggled on,\s*(.+?)\s+will use your AI credits to fulfill model requests once you're out of model quota\.\s*(.+?)\s+will always use your model quota first before using AI credits\.?$/i, (m, a1, a2) => {
        return '开启后，当您的模型配额用尽时，' + a1 + ' 将使用您的 AI 积分处理模型请求。' + a2 + ' 始终会优先使用模型配额，再使用 AI 积分。';
      }],
      [/^Receive product updates,\s*tips,\s*and promotions from Google\s+(.+?)\s+via email\.?$/i, (m, app) => {
        return '通过电子邮件接收来自 Google ' + app + ' 的产品更新、技巧和促销信息。';
      }],
      [/^Agents created by this\s+(.+?)\s+run in a dedicated\s+(.+?)\s+with its own permissions\.\s*You can change the permissions in the\s+(.+?)\s+settings page\.?$/i, (m, kind, scope, scope2) => {
        return '此 ' + kind + ' 创建的智能体会在具有独立权限的专用 ' + scope + ' 中运行。您可以在 ' + scope2 + ' 设置页面更改权限。';
      }],
      [/^Stop\s+(\d+)\s+agents?\?$/i, (m, count) => '要停止 ' + count + ' 个智能体吗？'],
      [/^(?:(Exploring|Explored|Editing|Edited|Running|Ran)\s+)?(\d+)\s+(files?|folders?|searches?|commands?|tasks?|pages?|browsers?|images?|actions?|artifacts?)(?:,\s*(?:(Exploring|Explored|Editing|Edited|Running|Ran)\s+)?(\d+)\s+(files?|folders?|searches?|commands?|tasks?|pages?|browsers?|images?|actions?|artifacts?))*$/i, (m) => {
        const verbMap = {
          exploring: '正在探索',
          explored: '已探索',
          editing: '正在编辑',
          edited: '已编辑',
          running: '正在运行',
          ran: '已运行'
        };
        const nounMap = {
          file: '个文件',
          files: '个文件',
          folder: '个文件夹',
          folders: '个文件夹',
          search: '次搜索',
          searches: '次搜索',
          command: '个命令',
          commands: '个命令',
          task: '个任务',
          tasks: '个任务',
          page: '个网页',
          pages: '个网页',
          browser: '次浏览器操作',
          browsers: '次浏览器操作',
          image: '张图片',
          images: '张图片',
          action: '项操作',
          actions: '项操作',
          artifact: '个工件',
          artifacts: '个工件'
        };
        return m
          .split(/\s*,\s*/)
          .map((part) => {
            const pm = part.match(
              /^(?:(Exploring|Explored|Editing|Edited|Running|Ran)\s+)?(\d+)\s+(files?|folders?|searches?|commands?|tasks?|pages?|browsers?|images?|actions?|artifacts?)$/i
            );
            if (!pm) return part;
            const v = pm[1] ? (verbMap[pm[1].toLowerCase()] || pm[1]) + ' ' : '';
            const n = nounMap[pm[3].toLowerCase()] || pm[3];
            return v + pm[2] + ' ' + n;
          })
          .join('，');
      }],

      // Swarm 伴生面板 (Sidecar) 动态消息、回放、关系图与概览状态
      [/^(\d+)\s+posts?$/i, (m, n) => n + ' 条消息'],
      [/^(\d+)\s+posts?\s+since the view was updated$/i, (m, n) => '自视图上次更新以来有 ' + n + ' 条新消息'],
      [/^Narrator read up to #(\d+) of (\d+)$/i, (m, a, b) => '解说员已读至 #' + a + ' / ' + b],
      [/^read #(\d+)(?:\s*·\s*updated\s+(.+?)\s+ago)?$/i, (m, seq, dur) => '已读至 #' + seq + (dur ? ' · ' + formatCompactDurationZh(dur) + '前更新' : '')],
      [/^Posted in #([^\s;]+);\s*click to show only #([^\s;]+)$/i, (m, c1, c2) => '发布于 #' + c1 + '；点击仅显示 #' + c2],
      [/^#([^\s]+)\s+\(archived\)$/i, (m, ch) => '#' + ch + '（已归档）'],
      [/^#([^\s]+)\s+is archived:\s*this addresses nobody$/i, (m, ch) => '#' + ch + ' 已归档：不会通知任何成员'],
      [/^Everyone in #([^\s]+)$/i, (m, ch) => '#' + ch + ' 中的所有成员'],
      [/^Go to #(\d+)(?:\s*\(([^)]+)\))?$/i, (m, seq, who) => '跳转到 #' + seq + (who ? ' (' + who + ')' : '')],
      [/^The narrator's last step failed:\s*(.+)$/i, (m, detail) => '解说员上一步执行失败：' + detail],
      [/^the narrator's view failed \((.+)\)$/i, (m, r) => '解说员视图加载失败 (' + r + ')'],
      [/^overview\s*·\s*from the narrator's notes\s*\((.+)\)$/i, (m, r) => '概览 · 来自解说员笔记（' + (lookupDict(r) || r) + '）'],
      [/^Opening (.+?)'s conversation needs the app\.$/i, (m, who) => '需要在客户端应用中打开 ' + who + ' 的会话。'],
      [/^(.+?) runs on (.+?); open it there\.$/i, (m, name, host) => name + ' 运行于 ' + host + '；请在该处打开。'],
      [/^Copied ["“](.+)["”]\.\s*Paste it in the chat\.$/i, (m, txt) => '已复制“' + txt + '”。请粘贴到聊天框中。'],
      [/^Type ["“](.+)["”]\s+in the chat\.$/i, (m, txt) => '请在聊天框中输入“' + txt + '”。'],
      [/^Copied ["“](.+)["”]\.\s*Paste it to the coordinator and say what you want changed\.$/i, (m, txt) => '已复制“' + txt + '”。请粘贴给协调器并说明您想修改的内容。'],
      [/^Tell the coordinator:\s*["“](.+)["”]$/i, (m, txt) => '请告诉协调器：“' + txt + '”'],
      [/^@([^\s]+)\s+ran out of quota(?:\s+for\s+(.+?))?(?:\s+—\s+(.+))?$/i, (m, who, dur, detail) => '@' + who + ' 配额已耗尽' + (dur ? '（已持续 ' + formatCompactDurationZh(dur) + '）' : '') + (detail ? ' — ' + detail : '')],
      [/^@([^\s]+)\s+looks stuck(?:\s+for\s+(.+?))?(?:\s+—\s+(.+))?$/i, (m, who, dur, detail) => '@' + who + ' 似乎卡住了' + (dur ? '（已持续 ' + formatCompactDurationZh(dur) + '）' : '') + (detail ? ' — ' + detail : '')],
      [/^@([^\s]+)\s+hit an error(?:\s+for\s+(.+?))?(?:\s+—\s+(.+))?$/i, (m, who, dur, detail) => '@' + who + ' 遇到错误' + (dur ? '（已持续 ' + formatCompactDurationZh(dur) + '）' : '') + (detail ? ' — ' + detail : '')],
      [/^seen just now$/i, () => '刚刚在线'],
      [/^last seen (\d+(?:s|m|h|d)) ago$/i, (m, dur) => '上次在线：' + formatCompactDurationZh(dur) + '前'],
      [/^(\d+)\s+of\s+(\d+)\s+tasks?\s+done$/i, (m, d, tot) => d + ' / ' + tot + ' 项任务已完成'],
      [/^([0-9]+\/[0-9]+|[0-9]+%)\s+done$/i, (m, lbl) => '已完成 ' + lbl],
      [/^(\d+)\s+needs?\s+you$/i, (m, n) => n + ' 项待你处理'],
      [/^(\d+)\s+blocked$/i, (m, n) => n + ' 项受阻'],
      [/^(\d+)\s+threads?\s+open$/i, (m, n) => n + ' 条工作线进行中'],
      [/^(\d+)\s+active$/i, (m, n) => n + ' 项进行中'],
      [/^Up next\s*·\s*(\d+)$/i, (m, n) => '接下来 · ' + n],
      [/^Last change:\s*[“"](.+)[”"]$/i, (m, txt) => '上次变更：“' + txt + '”'],
      [/^Remote\s*·\s*(\d+)\s+machines?$/i, (m, n) => '远程 · ' + n + ' 台机器'],
      [/^Remote\s*·\s*(reconnecting|connecting|unavailable)$/i, (m, st) => {
        const stLow = st.toLowerCase();
        return '远程 · ' + (stLow === 'reconnecting' ? '正在重连' : stLow === 'connecting' ? '正在连接' : '不可用');
      }],
      [/^Message from\s+(.+)$/, (m, sender) => {
        const sNorm = normI18nText(sender);
        const sZh = sNorm === 'Parent Agent' ? '父级智能体' : lookupDict(sNorm) || sender;
        const isCjk = RE_HAS_CJK.test(sZh);
        return (isCjk ? '来自' : '来自 ') + sZh + (isCjk ? '的消息' : ' 的消息');
      }],

      // 草稿胶囊、SSH 远程主机、多智能体视图与插件云端凭据
      [/^(\d+)\s+Drafts?$/i, (m, n) => n + ' 条草稿'],
      [/^Resume\s+(\d+)\s+comment drafts?$/i, (m, n) => '恢复 ' + n + ' 条评论草稿'],
      [/^Couldn't connect to\s+(.+)$/i, (m, rest) => '无法连接到 ' + rest],
      [/^Connecting to\s+(.+?)(\.\.\.|…)?$/i, (m, host) => '正在连接到 ' + host + '...'],
      [/^Connected to\s+(.+)$/i, (m, host) => '已连接到 ' + host],
      [/^SSH Config\s*\((.+)\)$/i, (m, cfg) => 'SSH 配置 (' + cfg + ')'],
      [/^(\d+)\s+hidden hosts?$/i, (m, n) => n + ' 个已隐藏的主机'],
      [/^Hide\s+(.+?)\s+from this list$/i, (m, host) => '从此列表中隐藏 ' + host],
      [/^Show\s+(.+?)\s+in the list again$/i, (m, host) => '重新在列表中显示 ' + host],
      [/^(.+?)\s*\((Focus this tile|Back to all agents)\)$/i, (m, prefix, action) => prefix + '（' + (/^Focus/i.test(action) ? '聚焦此视图' : '返回全部智能体') + '）'],
      [/^Sign-ins to (.+?) are kept in the cloud with your account\.(?:\s*(Other credentials stay on this machine\.))?(?:\s*(Credentials are only sent to the domains listed\.))?$/i, (m, providers, otherPart, domainPart) => {
        let res = providers + ' 的登录信息会随您的账户保存在云端。';
        if (otherPart) res += '其他凭据保留在本机上。';
        if (domainPart) res += '凭据仅会发送至所列出的域名。';
        return res;
      }],
      [/^(.+?)\s+needs?\s+the terminal sandbox,\s+which isn't available on this host\.$/i, (m, presets) => {
        const labels = presets.split(/\s+and\s+/i).map((p) => lookupDict(p) || normI18nText(p));
        return labels.join(' 和 ') + ' 需要终端沙盒，但此主机不可用。';
      }],
      [/^(Messaging|Messaged)\s+(.+)$/, (m, verb, role) => {
        const rTrim = role.trim();
        if (rTrim.length > 60 || /[.!?。！？]$/.test(rTrim)) return m;
        const rZh = lookupDict(rTrim) || rTrim;
        return (verb === 'Messaging' ? '正在向 ' : '已向 ') + rZh + ' 发送消息';
      }],
      [/^Failed to save project settings:\s*(.+)$/i, (m, err) => '保存项目设置失败：' + err],

      // 浏览数据/Cookie、快捷键方案、远程登录、套件审查、权限询问与模型下架提示
      [/^Account this MCP server uses:\s*(.+)$/i, (m, acc) => '此 MCP 服务器使用的账户：' + acc],
      [/^Add bundle\s+(.+)$/i, (m, name) => '添加套件 ' + name],
      [/^Add\s*\((\d+)\)$/i, (m, n) => '添加 (' + n + ')'],
      [/^Add shortcut for\s+(.+)$/i, (m, cmd) => '为 ' + (lookupDict(cmd) || cmd) + ' 添加快捷键'],
      [/^App view for\s+(.+)$/i, (m, name) => name + ' 的应用视图'],
      [/^(Bounding box|Comment|Search match) on page\s+(\d+)$/i, (m, kind, p) => {
        const kZh = /^Bounding/i.test(kind) ? '边界框' : /^Comment/i.test(kind) ? '评论' : '搜索匹配项';
        return '第 ' + p + ' 页的' + kZh;
      }],
      [/^Cancel Questionnaire and Stop the Agent\s*\((.+)\)$/i, (m, p) => '取消问卷并停止智能体 (' + p + ')'],
      [/^Connect GitHub:\s*(.+)$/i, (m, detail) => '连接 GitHub：' + detail],
      [/^GitHub:\s*(.+)$/i, (m, msg) => 'GitHub：' + (translateExactOrDynamic(normI18nText(msg)) || msg)],
      [/^SSH:\s*(.+)$/i, (m, host) => 'SSH：' + host],
      [/^Cost summary:\s*(.+)$/i, (m, detail) => '费用摘要：' + detail],
      [/^(Couldn't|Failed to)\s+(archive|unarchive|pin|unpin|delete|rename|open|load|save|update|create|fork|duplicate|export|share)\s+conversation$/i, (m, lead, verb) => {
        const vMap = {
          archive: '归档',
          unarchive: '取消归档',
          pin: '置顶',
          unpin: '取消置顶',
          delete: '删除',
          rename: '重命名',
          open: '打开',
          load: '加载',
          save: '保存',
          update: '更新',
          create: '创建',
          fork: '分叉',
          duplicate: '复制',
          export: '导出',
          share: '分享'
        };
        const act = vMap[verb.toLowerCase()] || verb;
        return /^Couldn/i.test(lead) ? '无法' + act + '会话' : act + '会话失败';
      }],
      [/^Delete cookies for\s+(.+)$/i, (m, site) => '删除 ' + site + ' 的 Cookie'],
      [/^(?:Could not clear site data|Couldn't delete cookies|Clearing cookies and site data|Site data cleared) for\s+(.+?)(?:\.\s*Try again\.?)?$/i, (m, site) => {
        const retrySuffix = /\.\s*Try again\.?$/i.test(m) ? '，请重试。' : '';
        if (/^Could not clear/i.test(m)) return '无法清除以下网站的网站数据：' + site + retrySuffix;
        if (/^Couldn't delete/i.test(m)) return '无法删除以下网站的 Cookie：' + site + retrySuffix;
        if (/^Clearing/i.test(m)) return '正在清除以下网站的 Cookie 和网站数据：' + site + retrySuffix;
        return '已清除以下网站的网站数据：' + site + retrySuffix;
      }],
      [/^No sites match\s+"(.+?)"\.?$/i, (m, q) => '没有匹配“' + q + '”的网站。'],
      [/^Side Question:\s+(.+)$/i, (m, title) => '旁路提问：' + title],
      [/^Topic:\s+(.+)$/i, (m, title) => '主题：' + title],
      [/^Forked from\s+(.+)$/i, (m, title) => '分支自：' + title],
      [/^Recording shortcut for\s+(.+)$/i, (m, cmd) => '正在录制快捷键：' + (lookupDict(cmd.trim()) || cmd.trim())],
      [/^Back to modes,\s*choose model for\s+(.+)$/i, (m, mode) => '返回模式，为 ' + (lookupDict(mode.trim()) || mode.trim()) + ' 选择模型'],
      [/^(?:Delete|Edit) side question(?:\s+title)?:\s*(.+)$/i, (m, title) => (/^Delete/i.test(m) ? '删除侧边提问：' : '编辑侧边提问标题：') + title],
      [/^Detached at\s+(.+)$/i, (m, ref) => '已分离于 ' + ref],
      [/^Details for\s+(.+)$/i, (m, name) => name + ' 的详情'],
      [/^Duplicate\s+(.+?)\s+name$/i, (m, kind) => translateNoun(kind) + '名称重复'],
      [/^Edit comment:\s*(.+)$/i, (m, txt) => '编辑评论：' + txt],
      [/^Edit\s+(.+?)\s+name$/i, (m, target) => '编辑 ' + target + ' 名称'],
      [/^Failed to archive\s+(.+)$/i, (m, target) => '归档失败：' + target],
      [/^Failed to create project:\s*(.+)$/i, (m, err) => '创建项目失败：' + err],
      [/^Failed to create\s+(.+?)\.?$/i, (m, target) => '创建失败：' + target],
      [/^Failed to delete\s+([^:]+):\s*(.+)$/i, (m, target, err) => '删除 ' + target + ' 失败：' + err],
      [/^Failed to delete\s+([^:"]+?)\.?$/i, (m, target) => {
        const tZh = translateNoun(target);
        const sep = tZh === normI18nText(target) ? ' ' : '';
        return '删除' + sep + tZh + (sep ? ' ' : '') + '失败';
      }],
      [/^Failed to resolve folder:\s*(.+?)\s*\((.+)\)$/i, (m, dir, err) => '解析文件夹失败：' + dir + ' (' + err + ')'],
      [/^Failed to save\s+"(.+?)"$/i, (m, name) => '保存“' + name + '”失败'],
      [/^Failed to save project Google3 configuration:\s*(.+)$/i, (m, err) => '保存项目 Google3 配置失败：' + err],
      [/^Failed to save project permissions:\s*(.+)$/i, (m, err) => '保存项目权限失败：' + err],
      [/^Failed to save project:\s*(.+)$/i, (m, err) => '保存项目失败：' + err],
      [/^Failed to save settings:\s*(.+)$/i, (m, err) => '保存设置失败：' + err],
      [/^Failed to select workspace:\s*(.+)$/i, (m, err) => '选择工作区失败：' + err],
      [/^Failed to unarchive project:\s*(.+)$/i, (m, err) => '取消归档项目失败：' + err],
      [/^Failed to update\s+"(.+?)"$/i, (m, name) => '更新“' + name + '”失败'],
      [/^Filter skills and rules:\s*(.+)$/i, (m, q) => '筛选技能和规则：' + (lookupDict(q) || q)],
      [/^Fix with Agent:\s*(.+)$/i, (m, target) => '使用智能体修复：' + target],
      [/^Go to (page|slide)\s+(\d+)$/i, (m, kind, n) => (/^page/i.test(kind) ? '跳转到第 ' + n + ' 页' : '跳转到第 ' + n + ' 张幻灯片')],
      [/^Go to turn\s+(\d+)\s+of\s+(\d+)$/i, (m, a, b) => '跳转到第 ' + a + ' / ' + b + ' 轮'],
      [/^Install folder\s+"(.+?)"\s+is already in use$/i, (m, dir) => '安装文件夹“' + dir + '”已被占用'],
      [/^Keep:\s*(.+)$/i, (m, val) => '保留：' + (translateExactOrDynamic(normI18nText(val)) || val)],
      [/^Label for\s+(.+)$/i, (m, acc) => acc + ' 的标签'],
      [/^Make\s+(.+?)\s+the default\s+(.+?)\s+account$/i, (m, acc, provider) => '将 ' + acc + ' 设为默认 ' + provider + ' 账户'],
      [/^Manage\s+(.+?)\s+app settings\.?$/i, (m, app) => '管理 ' + app + ' 应用设置。'],
      [/^More actions for\s+(.+)$/i, (m, target) => target + ' 的更多操作'],
      [/^More for\s+(.+)$/i, (m, target) => target + ' 的更多操作'],
      [/^Move to Group:\s*(.+)$/i, (m, grp) => '移动到分组：' + grp],
      [/^New secret for\s+(.+)$/i, (m, name) => '为 ' + name + ' 新建密钥'],
      [/^No\s+(plugins|skills|rules|agents|bundles|sites|results|items|servers|commands|hosts|conversations|workflows|shortcuts|apps|files|folders|projects|workspaces|mcp servers|models|extensions|tools)\s+found for(?:\s+"([^"]*)"\s*\.?|\s*:?\s*)$/i, (m, kind, query) => {
        const kZh = translateNoun(kind);
        if (query !== undefined) return '未找到与“' + query + '”匹配的' + kZh;
        return '未找到匹配的' + kZh + '：';
      }],
      [/^Open Subagent:\s*(.+)$/i, (m, name) => '打开子代理：' + name],
      [/^Open URL in system browser:\s*(.+)$/i, (m, url) => '在系统浏览器中打开 URL：' + url],
      [/^Opens external link:\s*(.+)$/i, (m, url) => '打开外部链接：' + url],
      [/^Page\s+(\d+)\s+failed to load$/i, (m, p) => '第 ' + p + ' 页加载失败'],
      [/^Plan,\s*(\d+)\s+of\s+(\d+)\s+steps?\s+done$/i, (m, a, b) => '计划，已完成 ' + a + ' / ' + b + ' 步'],
      [/^Playback speed\s+([0-9.]+x)$/i, (m, spd) => '播放速度 ' + spd],
      [/^Plugins in\s+(.+)$/i, (m, cat) => (lookupDict(cat) || cat) + ' 中的插件'],
      [/^(\d+)\s+plugins?$/i, (m, n) => n + ' 个插件'],
      [/^(\d+)\s+plugins?,\s*all already installed\.\s+Adding the bundle installs plugins it gains later\.?$/i, (m, n) => {
        return n + ' 个插件，均已安装。添加套件后将自动安装后续新增的插件。';
      }],
      [/^(\d+)\s+plugins?\.\s+Adding the bundle installs plugins it gains later\.?$/i, (m, n) => {
        return n + ' 个插件。添加套件后将自动安装后续新增的插件。';
      }],
      [/^(\d+)\s+plugins?\.\s+Add bundle installs (it|all of them)\.?$/i, (m, n, target) => {
        return n + ' 个插件。添加套件将安装' + (/^it$/i.test(target) ? '该插件。' : '全部插件。');
      }],
      [/^(\d+)\s+plugins?\.\s+Add bundle installs\s+(\d+);\s*the ones you already have stay as they are\.?$/i, (m, n, b) => {
        return n + ' 个插件。添加套件将安装其中 ' + b + ' 个；您已安装的插件将保持不变。';
      }],
      [/^(?:This plugin|These plugins) in\s+(.+?)\s+may have looser code review\.\s+Review (?:its|their) contents before adding the bundle\.?$/i, (m, src) => {
        return src + (/^These/i.test(m) ? ' 中的这些插件代码审查可能较宽松，添加套件前请先查看其内容。' : ' 中的此插件代码审查可能较宽松，添加套件前请先查看其内容。');
      }],
      [/^(.+?)\.\s+Disabling or removing the bundle applies only to the ones it installed\.?$/i, (m, prefix) => {
        const normPref = normI18nText(prefix);
        let prefZh = translateExactOrDynamic(normPref);
        if (!prefZh) {
          const withDot = translateExactOrDynamic(normPref + '.');
          if (withDot) prefZh = withDot.replace(/[。.]$/, '');
        }
        return (prefZh || prefix) + '。停用或移除此套件仅会影响由它安装的项目。';
      }],
      [/^(Question|Turn)\s+(\d+)\s+of\s+(\d+)$/i, (m, kind, a, b) => (/^Question/i.test(kind) ? '第 ' + a + ' / ' + b + ' 个问题' : '第 ' + a + ' / ' + b + ' 轮')],
      [/^Remove context from\s+(.+)$/i, (m, target) => '移除来自 ' + target + ' 的上下文'],
      [/^Remove shortcut\s+(.+?)\s+for\s+(.+)$/i, (m, key, cmd) => '移除 ' + (lookupDict(cmd) || cmd) + ' 的快捷键 ' + key],
      [/^Remove\s+(.+?)\s+from (Recent|list)$/i, (m, item, where) => (/^Recent/i.test(where) ? '从最近列表中移除 ' : '从列表中移除 ') + item],
      [/^Reset\s+(.+?)\s+to default$/i, (m, cmd) => '将 ' + (lookupDict(cmd) || cmd) + ' 重置为默认值'],
      [/^Review\s+(.+?)\s+before installing$/i, (m, item) => '安装前审查 ' + item],
      [/^Run\s+(.+?)\s+now$/i, (m, item) => '立即运行 ' + item],
      [/^Scroll to:\s*(.+?)\s+on page\s+(\d+)$/i, (m, target, p) => '滚动到第 ' + p + ' 页的：' + target],
      [/^Search Google for\s+"(.+)"$/i, (m, q) => '在 Google 中搜索“' + q + '”'],
      [/^Secret for a new\s+(.+?)\s+account$/i, (m, provider) => '新 ' + provider + ' 账户的密钥'],
      [/^Secret for\s+(.+)$/i, (m, name) => name + ' 的密钥'],
      [/^See\s+([^:]+):\s*(.+)$/i, (m, label, target) => '查看 ' + (translateExactOrDynamic(normI18nText(label)) || label) + '：' + target],
      [/^Shortcut\s+(.+?)\s+for\s+(.+)$/i, (m, key, cmd) => (lookupDict(cmd) || cmd) + ' 的快捷键 ' + key],
      [/^Show\s+(.+?)\s+in folder$/i, (m, item) => '在文件夹中显示 ' + item],
      [/^Sign in to\s+(.+?)\s+remotely$/i, (m, target) => '远程登录 ' + target],
      [/^Sign in to\s+(.+)$/i, (m, target) => '登录 ' + target],
      [/^Stop\s+(\d+)\s+selected$/i, (m, n) => '停止所选的 ' + n + ' 项'],
      [/^Switch environment\s*\((.+)\)$/i, (m, env) => '切换环境 (' + env + ')'],
      [/^The browser blocked the download of\s+(.+)$/i, (m, file) => '浏览器已阻止下载 ' + file],
      [/^(Enable|Toggle) Word Wrap(.*)$/i, (m, act, suffix) => (/^Enable/i.test(act) ? '启用自动换行' : '切换自动换行') + (suffix || '')],
      [/^Using default\s+(.+?)\s+name$/i, (m, kind) => '使用默认' + translateNoun(kind) + '名称'],
      [/^View Diff for\s+(.+)$/i, (m, target) => '查看 ' + target + ' 的差异'],
      [/^View\s+(\d+)\s+help(?:\s+items?)?$/i, (m, n) => '查看 ' + n + ' 条帮助'],
      [/^View\s+(\d+)\s+side questions?$/i, (m, n) => '查看 ' + n + ' 个侧边提问'],
      [/^You['’]re signing in on\s+(.+?)\.\s*Your sign-in stays on that machine\.?$/i, (m, host) => '您正在 ' + host.trim() + ' 上登录。登录状态仅保留在该机器上。'],
      [/^(Save rule to always allow|Allow)\s+(.+?)\?$/i, (m, verb, act) => {
        const isSave = /^Save/i.test(verb);
        const actTrim = act.trim();
        const actLow = actTrim.toLowerCase();
        const actMap = {
          'read access to this path': '读取此路径',
          'write access to this path': '写入此路径',
          'read/write access to this path': '读写此路径',
          'reading this url': '读取此网址',
          'executing actions on this url': '在此网址上执行操作',
          'browser downloads from this site': '从此网站进行浏览器下载',
          'running this command': '运行此命令',
          'running this command outside the sandbox': '在沙箱外运行此命令',
          'using this mcp tool': '使用此 MCP 工具',
          'a one-time administrator (uac) elevation': '一次性管理员 (UAC) 提权',
          'access to this resource': '访问此资源',
          'the browser agent to download a file': '浏览器智能体下载文件'
        };
        const target = actMap[actLow] || actTrim;
        const sep = actMap[actLow] ? '' : ' ';
        return isSave ? '是否保存规则以始终允许' + sep + target + '？' : '是否允许' + sep + target + '？';
      }],
      [/^Conflicts with your configured Ask permission:\s*(.+)$/i, (m, d) => '与您配置的“询问”权限冲突：' + d],
      [/^Requires manual confirmation:\s*(.+)$/i, (m, d) => '需要手动确认：' + d],
      [/^Show\s+(\d+)\s+more\s+subagents?$/i, (m, n) => '显示另外 ' + n + ' 个子智能体'],
      [/^Showing latest\s+(\d+)\s+browser steps?$/i, (m, n) => '当前显示最近 ' + n + ' 个浏览器步骤'],
      [/^Showing first\s+(\d+)\s+references?$/i, (m, n) => '当前显示前 ' + n + ' 个引用'],
      [/^(\d+)\s+references?$/i, (m, n) => n + ' 个引用'],
      [/^Load older messages,\s*showing\s+(\d+)\s+of\s+(\d+)$/i, (m, a, b) => '加载更早的消息，当前显示 ' + a + ' / ' + b + ' 条'],
      [/^Sort and filter conversations\s*\((\d+)\s+active\)$/i, (m, n) => '排序和筛选会话（' + n + ' 个生效中）'],
      [/^Proceed with implementation plan and\s+(\d+)\s+comments?$/i, (m, n) => '按实施计划并附带 ' + n + ' 条评论继续执行'],
      [/^Compare responses from\s+(\d+)\s+models side-by-side to find the best result\.?$/i, (m, n) => '并排对比 ' + n + ' 个模型的回复，找出最佳结果。'],
      [/^You have\s+(\d+)\s+conversations? in progress\.\s+Updating will interrupt them,\s+and they will automatically resume once the update completes\.?$/i, (m, n) => {
        return '您有 ' + n + ' 个正在进行的会话。更新将暂时中断它们，更新完成后会自动恢复。';
      }],
      [/^You have\s+(\d+)\s+conversations? in progress\.\s+Updating will cancel them and you'll need to manually restart them\.?$/i, (m, n) => {
        return '您有 ' + n + ' 个正在进行的会话。更新将取消它们，之后您需要手动重新启动。';
      }],
      [/^(.+?)\s+is no longer available\.\s+Runs use\s+(.+?)\s+instead\.?$/i, (m, oldM, newM) => oldM + ' 已不再可用，运行时将改用 ' + newM + '。'],
      [/^(.+?)\s+is no longer available\.\s+Runs will fail until you pick another model\.?$/i, (m, oldM) => oldM + ' 已不再可用，在您选择其他模型之前运行将会失败。'],

      // 模型选择器方案可用性与下架日期动态提示
      [/^(.+?)\s+is\s+(currently|now)\s+available\s+(to|on)\s+(.+?)\.\s+(.+?)\s+will no longer be available on your current plan starting on\s+(.+?)(\.)?$/i, (m, model, timing, prep, aud, model2, dateStr, dot) => {
        const subj = /^it$/i.test(model2.trim()) ? '它' : model2.trim();
        return formatModelAvailability(model, timing, aud) + '。' + subj + ' 将自 ' + formatEnglishDate(dateStr) + ' 起不再在您当前的方案中提供' + (dot ? '。' : '');
      }],
      [/^(.+?)\s+is\s+(currently|now)\s+available\s+(to|on)\s+(.+?)\.\s+Third-party model access will no longer be available(?:\s+on your current plan)?\s+starting on\s+(.+?)(\.)?$/i, (m, model, timing, prep, aud, dateStr, dot) => {
        const hasPlan = /on your current plan/i.test(m);
        return (
          formatModelAvailability(model, timing, aud) +
          '。第三方模型访问权限将自 ' +
          formatEnglishDate(dateStr) +
          (hasPlan ? ' 起不再在您当前的方案中提供' : ' 起不再提供') +
          (dot ? '。' : '')
        );
      }],
      [/^(.+?)\s+is\s+(currently|now)\s+available\s+(to|on)\s+(.+?)(\.)?$/i, (m, model, timing, prep, aud, dot) => {
        return formatModelAvailability(model, timing, aud) + (dot ? '。' : '');
      }],
      [/^Third-party model access will no longer be available(?:\s+on your current plan)?\s+starting on\s+(.+?)(\.)?$/i, (m, dateStr, dot) => {
        const hasPlan = /on your current plan/i.test(m);
        return '第三方模型访问权限将自 ' + formatEnglishDate(dateStr) + (hasPlan ? ' 起不再在您当前的方案中提供' : ' 起不再提供') + (dot ? '。' : '');
      }],
      [/^(.+?)\s+will no longer be available on your current plan starting on\s+(.+?)(\.)?$/i, (m, model, dateStr, dot) => {
        return model + ' 将自 ' + formatEnglishDate(dateStr) + ' 起不再在您当前的方案中提供' + (dot ? '。' : '');
      }],

      // 账号资格、地区限制与 v2.34-v2.35 动态模板
      [/^Couldn't disconnect (.+?): (.+)$/, (m, target, reason) => '无法断开 ' + target + ' 的连接：' + reason],
      [/^Failed to load page (.+?): (.+)$/, (m, page, reason) => '加载页面 ' + page + ' 失败：' + reason],
      [/^More options for (.+)$/, (m, target) => target + ' 的更多选项'],
      [/^Opens the New Conversation screen for this (.+)$/, (m, target) => '打开此 ' + translateNoun(target) + ' 的新会话界面'],
      [/^Your current account is not eligible for\s+(.+?),\s*because it is not currently available in your\s+(?:location|region|country|area)\.?$/i, (m, app) => {
        return '您当前的账户无权使用 ' + app.trim() + '，因为您所在的地区目前暂不支持此服务' + (/\.$/.test(m.trim()) ? '。' : '');
      }],
      [/^(?:Your current|This)\s+account is not eligible (?:for|to use)\s+(.+?)\.?$/i, (m, app) => {
        return '当前账户无权使用 ' + app.trim() + (/\.$/.test(m.trim()) ? '。' : '');
      }],
      [/^Sorry,\s*this account is ineligible to use\s+(.+?)\.?$/i, (m, app) => {
        return '抱歉，当前账户无权使用 ' + app.trim() + (/\.$/.test(m.trim()) ? '。' : '');
      }],
      [/^Further action is required to use\s+(.+?)\.?$/i, (m, app) => {
        return '需要采取进一步操作才能使用 ' + app.trim() + (/\.$/.test(m.trim()) ? '。' : '');
      }],
      [/^(?:This service|The service|Antigravity|Jetski)\s+is not (?:currently\s+)?available in your\s+(?:location|region|country|area)\.?$/i, (m) => {
        return '您所在的地区目前暂不支持此服务' + (/\.$/.test(m.trim()) ? '。' : '');
      }],
      [/^Your (?:current\s+)?(?:location|region|country|area) is not supported\.?$/i, (m) => {
        return '当前不支持您所在的地区' + (/\.$/.test(m.trim()) ? '。' : '');
      }],
      [/^(.+?)\s+is not (?:currently\s+)?available in your\s+(?:location|region|country|area)\.?$/i, (m, target) => {
        return '您所在的地区目前暂不支持 ' + target.trim() + (/\.$/.test(m.trim()) ? '。' : '');
      }],
      [/^Available for\s+(.+?)\s+project$/i, (m, proj) => '适用于 ' + proj.trim() + ' 项目'],
      [/^All (.+?) will be revoked\. The plugin will ask before doing this again\.$/, (m, target) => '将撤销全部 ' + target + '。插件在再次执行此操作前会先征求您的同意。'],
      [/^Dismiss:\s*(.+)$/, (m, target) => '忽略：' + target],
      [/^Move to\s+(.+)$/, (m, dest) => '移动到 ' + (lookupDict(dest) || dest)],
      [/^New\s+(.+?)\.\.\.$/, (m, kind) => '新建' + translateNoun(kind) + '...'],
      [/^No matching languages for "(.+)"$/, (m, q) => '未找到与“' + q + '”匹配的语言'],
      [/^Remove from\s+(.+)$/, (m, target) => '从 ' + (lookupDict(target) || target) + ' 移除'],
      [/^Revoke all:\s*(.+)$/, (m, target) => '全部撤销：' + target],
      [/^Revoke:\s*(.+)$/, (m, target) => '撤销：' + target],

      // 安全白名单通用动作按钮模板（仅匹配受控 UI 实体名词，防止单字或代码标识符误翻）
      [/^(Add|Cancel|Close|Configure|Connect|Delete|Disconnect|Enable|Install|New|Open|Reconnect|Remove|Restart|Stop|Toggle|View)\s+(?:the\s+)?([a-zA-Z][a-zA-Z ]{1,30})(\??)$/i, (m, verb, noun, qMark) => {
        const nLow = normI18nText(noun).toLowerCase();
        if (!Object.prototype.hasOwnProperty.call(ENTITY_NOUN_MAP, nLow)) return m;
        const vZh = ACTION_VERB_MAP[verb.toLowerCase()];
        if (!vZh) return m;
        return vZh + ENTITY_NOUN_MAP[nLow] + (qMark ? '吗？' : '');
      }]
    ];

    function translateExactOrDynamic(t) {
      if (!t) return null;
      const quotaBanner = translateQuotaExhaustedZh(t);
      if (quotaBanner) return quotaBanner;
      const usageTrans = translateUsageText(t);
      if (usageTrans) return usageTrans;
      const shortcutTrans = translateWithShortcut(t);
      if (shortcutTrans) return shortcutTrans;
      const exact = lookupDict(t);
      if (exact !== null) return exact;
      for (let i = 0; i < DYNAMIC_RULES.length; i++) {
        const rule = DYNAMIC_RULES[i];
        if (rule[0].test(t)) {
          const replaced = t.replace(rule[0], rule[1]);
          if (replaced !== t) return replaced;
        }
      }
      return null;
    }

    function isExcludedElement(el, batchSafeSet) {
      if (!el || (el.nodeType !== undefined && el.nodeType !== 1)) return true;
      if (immutableTextExclCache.get(el) === true) return true;
      if (el.isContentEditable) return true;
      try {
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        if (
          active &&
          active !== document.body &&
          active !== document.documentElement &&
          (active.isContentEditable ||
            active.tagName === 'INPUT' ||
            active.tagName === 'TEXTAREA' ||
            (typeof active.getAttribute === 'function' && active.getAttribute('data-lexical-editor') === 'true')) &&
          (active === el || (typeof active.contains === 'function' && active.contains(el)))
        ) {
          return true;
        }
      } catch (e) {}
      if (batchSafeSet && batchSafeSet.has(el)) return false;

      let cur = el;
      while (cur) {
        if (cur.isContentEditable) return true;
        if (typeof cur.closest === 'function') {
          if (cur.closest(TEXT_IMMUTABLE_EXCLUDE_SELECTOR)) {
            if (el.isConnected) immutableTextExclCache.set(el, true);
            return true;
          }
          if (EXCLUDE_SELECTOR && cur.closest(EXCLUDE_SELECTOR)) {
            return true;
          }
        }
        const rootNode = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
        cur = rootNode && rootNode.host ? rootNode.host : null;
      }
      if (batchSafeSet) batchSafeSet.add(el);
      return false;
    }

    function isAttrOnlyAllowedElement(el) {
      return Boolean(
        el &&
          el.nodeType === 1 &&
          typeof el.getAttribute === 'function' &&
          (el.getAttribute('data-testid') === 'conversation-navigator-turn' ||
            el.getAttribute('data-testid') === 'side-question-tab-header-name' ||
            el.getAttribute('data-lexical-editor') === 'true')
      );
    }

    function canTranslateElementAttrs(el, batchSafeSet) {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName ? el.tagName.toUpperCase() : '';
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'PRE' || tag === 'CODE') return false;
      if (isAttrOnlyAllowedElement(el)) return true;
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        if (immutableContainerExclCache.get(el) === true) return false;
        let cur = el;
        while (cur) {
          if (cur !== el && cur.isContentEditable) return false;
          if (typeof cur.closest === 'function') {
            if (cur.closest(CONTAINER_IMMUTABLE_EXCLUDE_SELECTOR)) {
              if (el.isConnected) immutableContainerExclCache.set(el, true);
              return false;
            }
            if (FORM_ATTR_EXCLUDE_SELECTOR && cur.closest(FORM_ATTR_EXCLUDE_SELECTOR)) {
              return false;
            }
          }
          const rootNode = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
          cur = rootNode && rootNode.host ? rootNode.host : null;
        }
        return true;
      }
      return !isExcludedElement(el, batchSafeSet);
    }

    function isInHeaderOrBreadcrumb(el) {
      return !!(el && typeof el.closest === 'function' && el.closest('header, [data-testid="breadcrumb-segment"]'));
    }

    function isModelMenuText(node) {
      const p = node && node.parentElement;
      if (!p || typeof p.closest !== 'function') return false;
      const menu = p.closest('[role="menu"]');
      if (!menu || typeof menu.getAttribute !== 'function') return false;
      let label = menu.getAttribute('data-ag-orig-aria-label') || menu.getAttribute('aria-label');
      if (!label) {
        const root = typeof menu.getRootNode === 'function' ? menu.getRootNode() : document;
        const ids = (menu.getAttribute('aria-labelledby') || '').trim().split(/\s+/);
        const parts = [];
        for (let i = 0; i < ids.length; i++) {
          const id = ids[i];
          if (!id) continue;
          const target =
            (root && typeof root.getElementById === 'function' && root.getElementById(id)) ||
            (typeof document !== 'undefined' && typeof document.getElementById === 'function' && document.getElementById(id));
          if (target) {
            parts.push(
              (typeof target.getAttribute === 'function' &&
                (target.getAttribute('data-ag-orig-aria-label') || target.getAttribute('aria-label'))) ||
                target.textContent ||
                ''
            );
          }
        }
        label = parts.join(' ');
      }
      return /^(Select model|Model(?:\s+selector)?|选择模型|模型，当前)/i.test(normI18nText(label || ''));
    }

    const BUILTIN_PROJECT_HEADER_LABELS = new Set(['Standalone', 'Archived']);
    const BUILTIN_BREADCRUMB_LABELS = new Set(['Standalone', 'Archived', 'New Conversation', 'New conversation']);

    function resolveContextualDictTranslation(trimmed, contextEl, baseVal, isAttr) {
      if (!contextEl || typeof contextEl.closest !== 'function') return baseVal;
      const isTruncatedTooltipMirror =
        Boolean(isAttr) &&
        typeof contextEl.textContent === 'string' &&
        contextEl.textContent.trim() === trimmed;
      if (!isAttr || isTruncatedTooltipMirror) {
        if (
          !BUILTIN_PROJECT_HEADER_LABELS.has(trimmed) &&
          contextEl.closest('[data-testid="project-header"]:not([data-project-icon="archived"])')
        ) {
          return null;
        }
        if (contextEl.closest('[data-testid="conversation-group-header"]')) {
          return null;
        }
        if (
          !BUILTIN_BREADCRUMB_LABELS.has(trimmed) &&
          contextEl.closest('a[data-testid="breadcrumb-segment"][href*="project="], span[data-testid="breadcrumb-segment"]')
        ) {
          return null;
        }
      }
      if (baseVal !== undefined && !/\s/.test(trimmed)) {
        if (
          contextEl.closest(
            '[data-testid="branch-pill-trigger"], [data-testid="project-selector-trigger"]'
          )
        ) {
          return null;
        }
      }
      if (trimmed === 'Plan' && baseVal === '计划' && contextEl.closest('[role="dialog"]')) {
        return '方案套餐';
      }
      if (trimmed === 'Pin' && contextEl.closest('[data-testid="conversation-pin-menu-item"]')) {
        return '置顶';
      }
      if (trimmed === 'Unpin' && contextEl.closest('[data-testid="conversation-pin-menu-item"]')) {
        return '取消置顶';
      }
      if (trimmed === 'Default') {
        if (contextEl.closest('[data-testid="permissions-default-tag"]')) {
          return '全局默认';
        }
        if (contextEl.closest('[data-testid="permissions-preset-option-default"], [data-testid="permissions-selector-trigger"]')) {
          return '敏感确认 (Default)';
        }
        const permOpt = contextEl.closest('[role="option"], [role="menuitem"]');
        const optTxt = permOpt ? permOpt.textContent || '' : '';
        if (optTxt.includes('Ask before sensitive operations') || optTxt.includes('执行敏感操作前进行确认')) {
          return '敏感确认 (Default)';
        }
      }
      if (
        trimmed === 'View' &&
        baseVal === '视图' &&
        contextEl.closest('button') &&
        !contextEl.closest('[aria-haspopup], [role="menuitem"], [role="menu"], header')
      ) {
        return '查看';
      }
      if (trimmed === 'Actions' && baseVal === '操作') {
        const menuContainer = contextEl.closest('[role="menu"], [data-radix-popper-content-wrapper]');
        if (menuContainer && !contextEl.closest('[role="dialog"], [cmdk-list]')) {
          const mTxt = menuContainer.textContent || '';
          if (mTxt.includes('Mentions') || mTxt.includes('提及引用') || mTxt.includes('Add Context') || mTxt.includes('添加上下文')) {
            return '快捷指令 (/)';
          }
        }
      }
      if (trimmed === 'Machine' && baseVal === '整机') {
        const rowDiv = contextEl.closest('div');
        const rowContainer = rowDiv && rowDiv.parentElement;
        if (rowContainer && typeof rowContainer.querySelector === 'function' && rowContainer.querySelector('[data-testid="new-sidecar-cloud-environment"]')) {
          return '运行主机';
        }
      }
      if (trimmed === 'Blocked' && baseVal === '已阻塞' && !contextEl.closest('[data-testid="conversation-row-sidebar"]')) {
        const aria = typeof contextEl.getAttribute === 'function' ? contextEl.getAttribute('aria-label') || '' : '';
        if (aria.startsWith('Blocked') || contextEl.closest('[class*="destructive"]')) {
          return '已受限';
        }
      }
      if (trimmed === 'tokens' && contextEl.closest('[data-testid="context-usage-panel"]')) {
        return 'Token';
      }
      if (trimmed === 'when working') {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (pTxt.includes('Global Permissions') || pTxt.includes('全局权限')) return '，适用于';
      }
      if ((trimmed === 'in this project' || trimmed === 'in this workspace') && baseVal === undefined) {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (pTxt.includes('Global Permissions') || pTxt.includes('全局权限') || pTxt.includes('when working') || pTxt.includes('适用于')) {
          return trimmed === 'in this project' ? '当前项目' : '当前工作区';
        }
      }
      return baseVal;
    }

    function translateContextualText(node, originalVal, valNorm) {
      const p = node && node.parentElement;
      if (!p) return null;
      const pText = dfsParentTexts.get(p) || originalParentTexts.get(p) || p.textContent || '';

      if (/^(\d+)(s|m|h|d|w|mo|yr)$/.test(valNorm)) {
        return valNorm.replace(/^(\d+)(s|m|h|d|w|mo|yr)$/, (match, num, unit) => {
          let unitStr = UNIT_MAP_ZH[unit] || unit;
          if (typeof p.closest === 'function' && p.closest('[data-testid="conversation-row-sidebar"]')) {
            unitStr += '前';
          }
          return num + unitStr;
        });
      }
      if (
        (valNorm === 'Card' || valNorm === 'of') &&
        ((typeof p.closest === 'function' && p.closest('[data-testid="card-deck-counter"]')) ||
          (typeof p.getAttribute === 'function' && p.getAttribute('data-testid') === 'card-deck-counter'))
      ) {
        return valNorm === 'Card' ? '卡片 ' : ' / ';
      }
      if (
        valNorm === 'of' &&
        typeof p.closest === 'function' &&
        p.closest('[data-testid="context-usage-panel"]')
      ) {
        const lead = originalVal.startsWith(' ') ? ' ' : '';
        const trail = originalVal.endsWith(' ') ? ' ' : '';
        return lead + '/' + trail;
      }
      if (pText.includes('For corp passwords (such as') || pText.includes('如需使用公司密码（例如')) {
        if (valNorm === 'For corp passwords (such as') return '如需使用公司密码（例如 ';
        if (valNorm === 'or') return ' 或 ';
        if (valNorm.startsWith('), use an external SSH session')) {
          return valNorm.replace(/^\), use an external SSH session/i, '），请使用外部 SSH 会话');
        }
        if (valNorm.startsWith('. For non-corp passwords')) {
          return '。对于非公司密码或 SSH 密码短语，请允许下一次提示并重新运行命令。';
        }
      }
      if (valNorm === 'and' && (pText.includes('Privacy Policy') || pText.includes('Terms of Service') || pText.includes('隐私政策'))) {
        return '以及';
      }
      if (valNorm === 'Variables' && /Target|Fields|Helpers|目标|字段/.test(pText)) {
        return '变量';
      }
      if (
        (valNorm === 'Search conversations with' || valNorm === 'in the top left.') &&
        (pText.includes('in the top left') || pText.includes('可通过左上角的'))
      ) {
        return valNorm === 'Search conversations with' ? '可通过左上角的' : '搜索对话。';
      }
      if (
        (valNorm === 'View archived in the sidebar' || valNorm === 'menu)') &&
        (pText.includes('View archived in the sidebar') || pText.includes('已归档对话可在侧边栏'))
      ) {
        return valNorm === 'View archived in the sidebar' ? '已归档对话可在侧边栏' : '菜单中查看。';
      }
      if ((valNorm === 'For help, visit' || valNorm === 'or join the' || valNorm === 'chat space') && (pText.includes('chat space') || pText.includes('聊天空间'))) {
        if (valNorm === 'For help, visit') return '如需帮助，请访问';
        if (valNorm === 'or join the') return '或加入';
        if (valNorm === 'chat space') return '聊天空间';
      }
      if (
        (valNorm === 'when working' || valNorm === 'in this project' || valNorm === 'in these conversations') &&
        /when working|Global Permissions|全局权限|Global Settings|全局设置|在此项目中工作时|在这些会话中工作时/.test(pText)
      ) {
        if (valNorm === 'when working') {
          return pText.includes('in this project') ? '（在此项目中工作时）' : '（在这些会话中工作时）';
        }
        return '';
      }
      if (
        (valNorm === 'Use' || originalVal === 'Use ') &&
        ((typeof p.closest === 'function' && p.closest('[data-testid="voice-picker-use"]')) ||
          (typeof p.getAttribute === 'function' && p.getAttribute('data-testid') === 'voice-picker-use'))
      ) {
        return '使用 ';
      }
      if (
        (typeof p.closest === 'function' && p.closest('[data-testid="voice-picker"]')) ||
        (typeof p.querySelector === 'function' && p.querySelector('[data-testid="voice-picker-settings-link"]'))
      ) {
        if (valNorm.startsWith('Powered by Gemini Live')) return '由 Gemini Live 提供技术支持 · ';
        if (valNorm === 'You can change this in') return '您稍后可在 ';
        if (valNorm === 'later.') return ' 中更改。';
      }
      if (valNorm === 'No' && p.tagName === 'SPAN') {
        const writeIn = p.nextElementSibling;
        const hint = '(tell the agent what to do instead)';
        const ph =
          writeIn && typeof writeIn.getAttribute === 'function'
            ? writeIn.getAttribute('data-ag-orig-placeholder') || writeIn.getAttribute('placeholder')
            : null;
        if (
          writeIn &&
          typeof writeIn.matches === 'function' &&
          writeIn.matches('textarea[data-testid="ask-question-writein"]') &&
          (ph === hint || ph === lookupDict(hint))
        ) {
          return '否';
        }
      }
      if ((valNorm === 'Proceed to' || valNorm === '(unsafe)') && (pText.includes('Proceed to') || pText.includes('继续前往')) && (pText.includes('(unsafe)') || pText.includes('（不安全）'))) {
        return valNorm === 'Proceed to' ? '继续前往 ' : '（不安全）';
      }
      if (valNorm === 'Customize your experience from visual themes to how autonomous your agent acts and what') {
        return '自定义您的使用体验，从视觉主题到智能体的自主程度以及 ';
      }
      if (valNorm === "Customize your experience across the agent, plugins, and product from the settings and marketplace. We won't show you ads or let advertisers influence what") {
        return '从设置与市场中自定义您在智能体、插件及产品上的各项体验。我们不会向您展示广告，也不会让广告主影响 ';
      }
      if (valNorm === 'says.' && (pText.includes('autonomous') || pText.includes('自主程度') || pText.includes('influence what') || pText.includes('广告主影响'))) {
        return pText.includes('influence what') || pText.includes('广告主影响') ? ' 所说的内容。' : ' 的提示音。';
      }
      if (valNorm === "'s agents are powerful. They can edit files, run commands, and browse the web.") {
        return ' 的智能体功能强大，可以编辑文件、运行命令以及浏览网页。';
      }
      if (valNorm === "'s agents are powerful and will help you get a lot done better and faster than before, but still make sure to verify the actions taken by the agent.") {
        return ' 的智能体功能强大，可帮助您比以往更好、更快地完成更多工作，但仍请务必核验智能体执行的操作。';
      }
      if (valNorm === '(excluding product analytics data)' && (pText.includes('Privacy Notice') || pText.includes('隐私声明'))) {
        return '（不含产品分析数据）';
      }
      if (valNorm === 'Sign up for newsletters, informational emails, and special offers about') {
        return '订阅有关 ';
      }
      if (valNorm === '.' && (pText.includes('Sign up for newsletters') || pText.includes('订阅有关') || pText.includes('订阅关于'))) {
        const curText = p.textContent || '';
        return pText.includes('tips and tricks') || pText.includes('以下内容') || curText.includes('以下内容')
          ? '。'
          : ' 的新闻通讯、资讯邮件和特别优惠。';
      }
      if ((valNorm === 'For' || valNorm === ',') && (pText.includes('does not collect and use your Interactions data') || pText.includes('does not collect any of your prompts') || pText.includes('不会收集您的任何提示'))) {
        if (valNorm === 'For') return '对于 ';
        if (valNorm === ',') return '，';
      }
      if (valNorm === 'does not collect and use your Interactions data for model training, and retains it only to provide the service.') {
        return ' 不会收集或使用您的交互数据进行模型训练，仅为提供服务而保留该数据。';
      }
      if (valNorm.startsWith('does not collect any of your prompts, content, or model responses') && valNorm.includes('general usage patterns such as feature adoption')) {
        return ' 不会收集您的任何提示词、内容或模型回复，但会收集功能采用率与活跃用户数等常规使用模式（“产品分析”）。遥测数据将按照 Google 隐私政策处理。';
      }
      if (
        (typeof p.closest === 'function' && p.closest('[data-testid="post-onboarding-welcome-tip"]')) ||
        (typeof p.getAttribute === 'function' && p.getAttribute('data-testid') === 'post-onboarding-welcome-tip') ||
        pText.includes('to switch to the Gemini app')
      ) {
        if (valNorm === 'Press') return ' 按 ';
        if (valNorm === 'to switch to the Gemini app. Your agents keep working in the background.') {
          return ' 即可切换至 Gemini 应用。您的智能体会在后台继续运行。';
        }
      }
      if (valNorm === 'To switch accounts, sign out in the') return '如需切换账户，请在';
      if ((valNorm === 'settings page' || valNorm === 'settings page.') && (pText.includes('switch accounts') || pText.includes('切换账户'))) {
        return valNorm.endsWith('.') ? '设置页面。' : '设置页面';
      }
      if (valNorm === 'and sign in again.' && (pText.includes('switch accounts') || pText.includes('切换账户'))) {
        return '中退出登录并重新登录。';
      }
      if (valNorm === 'There are currently no Build with') return '当前没有可用的 Build with ';
      if (valNorm === 'plugins available.' && (pText.includes('Build with') || pText.includes('当前没有可用的'))) return ' 插件。';
      if (valNorm === 'Not referenced by any feature (' && pText.includes('Not referenced by any feature')) return '未被任何功能引用 (';
      if (valNorm === 'Only for' && (pText.includes('overrides Global') || pText.includes('覆盖全局'))) return '仅针对 ';
      if ((valNorm === 'Allow' || valNorm === 'to access your microphone in' || valNorm === 'to use Voice.') && (pText.includes('to use Voice') || pText.includes('访问您的麦克风'))) {
        if (valNorm === 'Allow') return '请允许 ';
        if (valNorm === 'to access your microphone in') return ' 在 ';
        if (valNorm === 'to use Voice.') return ' 中访问您的麦克风以使用语音功能。';
      }
      if (p.id === 'replay-label' || (typeof p.closest === 'function' && p.closest('#replay-label'))) {
        const ofMatch = valNorm.match(/^of\s+(\d+)(?:\s*·\s*#(\d+)\s+at\s+(.+?)\s*\(\+([^)]+)\))?$/i);
        if (ofMatch) {
          return (
            ' / ' +
            ofMatch[1] +
            (ofMatch[2] ? ' · #' + ofMatch[2] + ' 于 ' + ofMatch[3] + ' (+' + formatCompactDurationZh(ofMatch[4]) + ')' : '')
          );
        }
        const overMatch = valNorm.match(/^over\s+(.+)$/i);
        if (overMatch) return ' · 历时 ' + formatCompactDurationZh(overMatch[1]);
      }
      if (p.tagName === 'OPTION' && p.parentElement) {
        if (p.parentElement.id === 'f-agent' && /^From\s+(.+)$/i.test(valNorm)) {
          return valNorm.replace(/^From\s+(.+)$/i, '来自 $1');
        }
        if (p.parentElement.id === 'f-mention' && /^To\s+(.+)$/i.test(valNorm)) {
          return valNorm.replace(/^To\s+(.+)$/i, '发给 $1');
        }
      }
      if (p.classList && typeof p.classList.contains === 'function' && p.classList.contains('chip-name') && /\s+\(you\)$/i.test(valNorm)) {
        return valNorm.replace(/\s+\(you\)$/i, '（你）');
      }
      if (p.classList && typeof p.classList.contains === 'function' && p.classList.contains('size') && /\d+\s+lines?$/i.test(valNorm)) {
        return valNorm.replace(/(\d+)\s+lines?$/i, '$1 行');
      }
      if (p.id === 'empty-body') {
        if (valNorm === 'Swarms started in this conversation appear here automatically, with their board, members and @mention graph. Start one with') {
          return '在此会话中启动的 Swarm 会自动显示在这里，包含看板、成员列表和 @提及关系图。输入 ';
        }
        if (valNorm === 'Open this pane from a conversation to see its swarm. Swarms started there appear here automatically; start one with') {
          return '请从会话中打开此面板以查看其 Swarm。在会话中启动的 Swarm 会自动显示在这里；输入 ';
        }
        if (valNorm === '.') return ' 即可启动。';
      }
      if (p.id === 'ov-notice' || (typeof p.closest === 'function' && p.closest('#ov-notice'))) {
        if (valNorm === 'The narrator (') return '解说员 (';
        if (valNorm === ') was stopped. Ask the coordinator to add a new one (') return ') 已停止。可让协调器新增一个 (';
        if (valNorm === ').') return ')。';
      }
      if (p.id === 'ov-ack' || (typeof p.closest === 'function' && p.closest('#ov-ack'))) {
        if (/^Last change:\s*[“"]$/i.test(valNorm)) return '上次变更：“';
        if (/^[”"]$/.test(valNorm)) return '”';
      }
      if ((p.classList && typeof p.classList.contains === 'function' && p.classList.contains('o2-progt')) || (typeof p.closest === 'function' && p.closest('.o2-progt'))) {
        const progMatch = valNorm.match(/^(\d+)\s+of\s+(\d+)$/i);
        if (progMatch) return progMatch[1] + ' / ' + progMatch[2];
        if (/^tasks?\s+done$/i.test(valNorm)) return (originalVal.startsWith(' ') ? ' ' : '') + '项任务已完成';
      }
      if (valNorm === 'Missing' && typeof p.getAttribute === 'function' && /^computer-permissions-badge-/.test(p.getAttribute('data-testid') || '')) {
        return '未授权';
      }
      if (pText.includes('macOS Privacy & Security') || pText.includes('隐私与安全性')) {
        if (valNorm === 'Click') return '点击 ';
        if (valNorm === 'to open macOS Privacy & Security.') return ' 以打开 macOS“隐私与安全性”。';
      }
      if (pText.includes('Type one above') || pText.includes('请在上方直接输入')) {
        if (valNorm === 'No hosts in') return '在 ';
        if (valNorm === 'yet. Type one above.') return ' 中暂未配置主机，请在上方直接输入。';
      }
      if (pText.includes('Microphone blocked. Allow in') || pText.includes('麦克风已被阻止。请在')) {
        if (valNorm === '.') return '。';
      }
      if (valNorm === "Couldn't connect to" && typeof p.closest === 'function' && p.closest('[data-testid="ssh-connect-error"]')) {
        return '无法连接到 ';
      }
      if (valNorm === 'Layout' && p.parentElement && typeof p.parentElement.hasAttribute === 'function' && p.parentElement.hasAttribute('data-agy-layout-bar')) {
        return '布局';
      }
      if ((typeof p.hasAttribute === 'function' && p.hasAttribute('data-agy-layout-option')) || (typeof p.closest === 'function' && p.closest('[data-agy-layout]'))) {
        if (valNorm === 'Stage') return '舞台';
        if (valNorm === 'Desktop') return '桌面';
        if (valNorm === 'Grid') return '网格';
      }
      if ((valNorm === 'thread' || valNorm === 'threads') && typeof p.closest === 'function' && p.closest('.hv-sum')) {
        return ' 条工作线';
      }
      if (valNorm === "Couldn't delete cookies for" && (pText.includes('cookies') || pText.includes('Cookie'))) {
        return '无法删除以下网站的 Cookie：';
      }
      if (
        valNorm === '. Try again.' &&
        ((typeof p.closest === 'function' && p.closest('[data-testid="browser-site-data-delete-error"]')) ||
          (typeof p.getAttribute === 'function' && p.getAttribute('data-testid') === 'browser-site-data-delete-error'))
      ) {
        return '，请重试。';
      }
      if (
        (typeof p.closest === 'function' && p.closest('[data-testid="browser-site-data-no-match"]')) ||
        (typeof p.getAttribute === 'function' && p.getAttribute('data-testid') === 'browser-site-data-no-match')
      ) {
        if (valNorm === 'No sites match "') return '没有匹配“';
        if (valNorm === '".') return '”的网站。';
      }
      if (valNorm === 'Inspect live bindings or record custom key chords filtered to') {
        return '查看实时按键绑定或录制自定义组合键，当前筛选范围为 ';
      }
      if (valNorm === 'commands.' && (pText.includes('Inspect live bindings') || pText.includes('实时按键绑定') || pText.includes('实时绑定'))) {
        return ' 命令。';
      }
      if ((valNorm === 'Initialized with' || valNorm === 'Declared by') && p.tagName === 'SPAN' && p.nextElementSibling && p.nextElementSibling.tagName === 'CODE') {
        return valNorm === 'Initialized with' ? '初始化来源' : '声明来源';
      }
      if (valNorm === 'Messages now send immediately. Configure in') return '消息现已改为立即发送。可在 ';
      if (valNorm === 'In System Settings, click') return '在“系统设置”中，点击 ';
      if (valNorm === 'In System Settings, turn on') return '在“系统设置”中，开启 ';
      if (valNorm === 'Already on? Select') return '已经开启？请选择 ';
      if (
        valNorm === 'FAQ' &&
        p.tagName === 'A' &&
        p.parentElement &&
        /visiting our|访问我们的|了解更多请访问/.test(
          dfsParentTexts.get(p.parentElement) || originalParentTexts.get(p.parentElement) || p.parentElement.textContent || ''
        )
      ) {
        return '常见问题';
      }
      if ((valNorm === 'In this case,' || valNorm === 'chunks were collapsed into one. Chunks included in this read:') && pText.includes('chunks were collapsed into one')) {
        return valNorm === 'In this case,' ? '在此情况下，已将 ' : ' 个区块合并为单个区块。此次读取包含的区块：';
      }
      if (/^Available for\s+.+?\s+project$/i.test(pText.trim())) {
        if (valNorm === 'Available for') return '适用于 ';
        if (valNorm === 'project') return ' 项目';
      }
      if (
        pText.trim() &&
        (/^(?:Show|显示另外)\s+\d+\s+(?:more|个)(?:\.\.\.|…)?$/i.test(pText.trim()) ||
          (typeof p.getAttribute === 'function' && String(p.getAttribute('value') || '').startsWith('fastpick-show-more:')))
      ) {
        if (originalVal === 'Show ' || valNorm === 'Show') return '显示另外 ';
        if (originalVal === ' more...' || originalVal === ' more…' || valNorm === 'more...') return ' 个...';
      }
      return null;
    }

    function replaceWithBoundary(text, key, replacement) {
      const needStartBoundary = /[A-Za-z0-9_]/.test(key[0]);
      const needEndBoundary = /[A-Za-z0-9_]/.test(key[key.length - 1]);
      let pos = 0;
      let out = '';
      let replaced = false;
      while (pos <= text.length - key.length) {
        const idx = text.indexOf(key, pos);
        if (idx === -1) break;
        const prevCh = idx > 0 ? text[idx - 1] : '';
        const nextCh = idx + key.length < text.length ? text[idx + key.length] : '';
        const startOk = !needStartBoundary || !/[A-Za-z0-9_]/.test(prevCh);
        const endOk = !needEndBoundary || !/[A-Za-z0-9_]/.test(nextCh);
        if (startOk && endOk) {
          out += text.slice(pos, idx) + replacement;
          pos = idx + key.length;
          replaced = true;
        } else {
          out += text.slice(pos, idx + 1);
          pos = idx + 1;
        }
      }
      return replaced ? out + text.slice(pos) : null;
    }

    function applyRawReplacement(raw, trimmed, replacement) {
      if (RE_HAS_CJK.test(replacement) && RE_PURE_ALPHA.test(raw)) {
        return replacement;
      }
      return raw.replace(trimmed, () => replacement);
    }

    function computeTextTranslation(raw, contextEl, textNode) {
      if (!raw) return null;
      const trimmed = raw.trim();
      if (!trimmed) return null;

      // 0. 动态权限选项优先保留命令原文（避免后续误触发文件路径拦截）
      const permChoice = translatePermissionChoice(raw);
      if (permChoice) return permChoice;

      // 1. 文件路径与 URI 保护（防误翻，置于动态权限命令规则之后以保留命令中路径）
      if (isFilePathOrUri(trimmed)) return null;
      if (
        textNode &&
        contextEl &&
        typeof contextEl.textContent === 'string' &&
        isFilePathOrUri(contextEl.textContent.trim())
      ) {
        return null;
      }
      const valNorm = normI18nText(trimmed);
      if (!valNorm) return null;

      // 2. 模型菜单徽标与 Swarm 未读分割线特例
      if (textNode) {
        if (valNorm === 'New' && isModelMenuText(textNode)) return '新';
        if (valNorm === 'Unavailable' && isModelMenuText(textNode)) return '不可用';
        if (
          valNorm === 'New' &&
          contextEl &&
          typeof contextEl.getAttribute === 'function' &&
          contextEl.getAttribute('data-testid') === 'swarm-unread-divider'
        ) {
          return '新消息';
        }
      }

      // 3. Swarm 作用域精确词汇（避免污染非 Swarm 全局文案）
      const inSwarm = isSwarmUiContext(contextEl);
      if (inSwarm && Object.prototype.hasOwnProperty.call(SCOPED_SWARM_MAP, valNorm)) {
        return applyRawReplacement(raw, trimmed, SCOPED_SWARM_MAP[valNorm]);
      }

      // 4. 无原型静态词典 O(1) 精确匹配 + 规范化/大小写匹配 + 上下文消歧
      let dictHit = DICT[trimmed];
      if (typeof dictHit !== 'string') dictHit = NORM_DICT[valNorm];
      let replacement = resolveContextualDictTranslation(trimmed, contextEl, dictHit, false);
      if (replacement === null) return null;
      if (typeof replacement !== 'string' && trimmed.endsWith('.')) {
        const stem = trimmed.slice(0, -1);
        const withoutDotRaw = DICT[stem] || NORM_DICT[valNorm.slice(0, -1)];
        const withoutDot = resolveContextualDictTranslation(stem, contextEl, withoutDotRaw, false);
        if (withoutDot === null) return null;
        if (typeof withoutDot === 'string') {
          replacement = withoutDot.endsWith('。') ? withoutDot : withoutDot + '。';
        }
      }
      if (typeof replacement !== 'string') {
        const lowHit = LOWER_DICT[valNorm.toLowerCase()];
        if (typeof lowHit === 'string') {
          replacement = resolveContextualDictTranslation(trimmed, contextEl, lowHit, false);
          if (replacement === null) return null;
        }
      }
      if (typeof replacement === 'string') {
        return applyRawReplacement(raw, trimmed, replacement);
      }

      // 5. 快速短路：不含任何英文字母直接跳过动态正则（但先允许独立句点上下文规则）
      if (!RE_HAS_ALPHA.test(valNorm)) {
        if (textNode) {
          const punctCtx = translateContextualText(textNode, raw, valNorm);
          if (punctCtx !== null) return punctCtx;
        }
        return null;
      }

      // 6. Codex 特有配额/状态/时间戳/临时执行态正则
      const quotaBanner = translateQuotaExhaustedZh(valNorm);
      if (quotaBanner) return applyRawReplacement(raw, trimmed, quotaBanner);

      const usageTrans = translateUsageText(valNorm);
      if (usageTrans) return applyRawReplacement(raw, trimmed, usageTrans);

      const shortcutTrans = translateWithShortcut(valNorm);
      if (shortcutTrans) return applyRawReplacement(raw, trimmed, shortcutTrans);

      const c0 = valNorm.charCodeAt(0);
      if (c0 >= 48 && c0 <= 57) {
        if (RE_FILES_CHANGED.test(valNorm)) return applyRawReplacement(raw, trimmed, valNorm.replace(RE_FILES_CHANGED, '$1 个文件变更'));
        if (RE_STEPS_CHIP.test(valNorm)) return applyRawReplacement(raw, trimmed, valNorm.replace(RE_STEPS_CHIP, '$1 步'));
        if (RE_DAYS_COUNT.test(valNorm)) return applyRawReplacement(raw, trimmed, valNorm.replace(RE_DAYS_COUNT, '$1 天'));
        if (RE_SECONDS_COUNT.test(valNorm)) return applyRawReplacement(raw, trimmed, valNorm.replace(RE_SECONDS_COUNT, '$1 秒'));
        if (RE_DEMOTED.test(valNorm)) return applyRawReplacement(raw, trimmed, valNorm.replace(RE_DEMOTED, '$1 项已降级'));
        if (RE_EXCLUDED.test(valNorm)) return applyRawReplacement(raw, trimmed, valNorm.replace(RE_EXCLUDED, '$1 项已排除'));
        if (RE_PROJECTS_COUNT.test(valNorm)) return applyRawReplacement(raw, trimmed, valNorm.replace(RE_PROJECTS_COUNT, '$1 个项目'));
      }

      const firstUpper = valNorm[0].toUpperCase();
      if (firstUpper === 'U') {
        const mUpNext = valNorm.match(RE_SWARM_UP_NEXT);
        if (mUpNext) return applyRawReplacement(raw, trimmed, '接下来 · ' + mUpNext[1].trim());
        const mUpd = valNorm.match(RE_UPDATED_AT);
        if (mUpd) return applyRawReplacement(raw, trimmed, formatUpdatedAtZh(mUpd[1], mUpd[2]));
      } else if (firstUpper === 'M') {
        const mMoveGrp = valNorm.match(RE_MOVE_TO_GROUP_NAMED);
        if (mMoveGrp) return applyRawReplacement(raw, trimmed, '移至分组：' + mMoveGrp[1].trim());
      } else if (firstUpper === 'F') {
        const mSwarmFrom = valNorm.match(RE_SWARM_FROM);
        if (mSwarmFrom && (inSwarm || mSwarmFrom[1].startsWith('@'))) {
          return applyRawReplacement(raw, trimmed, '来自 ' + mSwarmFrom[1]);
        }
      } else if (firstUpper === 'T') {
        const mSwarmTo = valNorm.match(RE_SWARM_TO);
        if (mSwarmTo && (inSwarm || mSwarmTo[1].startsWith('@'))) {
          return applyRawReplacement(raw, trimmed, '发给 ' + mSwarmTo[1]);
        }
      } else if (firstUpper === 'G') {
        const mGoBoard = valNorm.match(RE_SWARM_GOTO_SEQ);
        if (mGoBoard) return applyRawReplacement(raw, trimmed, '跳转到看板中的 #' + mGoBoard[1]);
      } else if (firstUpper === 'Y') {
        const mPlan = valNorm.match(RE_YOUR_PLAN);
        if (mPlan) return applyRawReplacement(raw, trimmed, '当前套餐：' + mPlan[1].trim());
        const mNotUsed = valNorm.match(RE_NOT_USED_LIMIT);
        if (mNotUsed) {
          const typeMap = { weekly: '每周', '5-hour': '5 小时', 'five-hour': '5 小时', daily: '每日', monthly: '每月' };
          return '您尚未消耗任何' + (typeMap[mNotUsed[1].toLowerCase()] || mNotUsed[1]) + '额度。';
        }
      } else if (firstUpper === 'E' || firstUpper === 'R' || firstUpper === 'L' || firstUpper === 'S') {
        if (firstUpper === 'S') {
          const mEarlierPosts = valNorm.match(RE_SWARM_SHOW_EARLIER_POSTS);
          if (mEarlierPosts) {
            return applyRawReplacement(
              raw,
              trimmed,
              '显示更早的 ' + mEarlierPosts[1] + ' 条发言（还有 ' + mEarlierPosts[2] + ' 条更早）'
            );
          }
          if (valNorm.length < 240) {
            const mSideStart = valNorm.match(RE_STARTED_SIDE_QUOTE);
            if (mSideStart) {
              const quote = mSideStart[2].trim();
              return applyRawReplacement(raw, trimmed, mSideStart[1] === 'during' ? '发起于「' + quote + '」期间' : '发起自「' + quote + '」');
            }
          }
        }
        if (firstUpper === 'L') {
          const mLoadEarlier = valNorm.match(RE_SWARM_LOADING_EARLIER_POSTS);
          if (mLoadEarlier) {
            return applyRawReplacement(raw, trimmed, '正在加载更早的发言…（还有 ' + mLoadEarlier[1] + ' 条更早）');
          }
        }
        if (firstUpper === 'R') {
          const mRemRecent = valNorm.match(RE_REMOVE_FROM_RECENT);
          if (mRemRecent) {
            return applyRawReplacement(raw, trimmed, '从最近记录移除 ' + mRemRecent[1].trim());
          }
        }
        if (firstUpper === 'E' && valNorm.length < 40) {
          const mExit = valNorm.match(RE_EXITED_CODE_ONLY);
          if (mExit) return applyRawReplacement(raw, trimmed, '退出码 ' + mExit[1] + (mExit[2] ? '。' : ''));
        }
        if (RE_EPHEMERAL_SUMMARY.test(valNorm)) {
          const translatedSummary = valNorm
            .split(/,\s*/)
            .map((part) => translateEphemeralClause(part))
            .join('、');
          return applyRawReplacement(raw, trimmed, translatedSummary);
        }
        const activeEphemeral = translateEphemeralActive(valNorm, contextEl);
        if (activeEphemeral) {
          return applyRawReplacement(raw, trimmed, activeEphemeral);
        }
        if (firstUpper === 'R') {
          if (RE_RUNNING_FOR.test(valNorm)) return applyRawReplacement(raw, trimmed, valNorm.replace(RE_RUNNING_FOR, '已运行 $1'));
          if (!isInHeaderOrBreadcrumb(contextEl) && RE_RUNNING_CMD.test(valNorm)) {
            return applyRawReplacement(raw, trimmed, valNorm.replace(RE_RUNNING_CMD, (_, cmd) => '正在运行 ' + cmd));
          }
        }
      }

      if (valNorm.length < 240 && valNorm.includes('Exited with code')) {
        const mSumExit = valNorm.match(RE_SUMMARY_EXITED_CODE);
        if (mSumExit) {
          return applyRawReplacement(raw, trimmed, mSumExit[1].trim() + ' · 退出码 ' + mSumExit[2]);
        }
      }

      if (valNorm.charCodeAt(valNorm.length - 1) === 41) {
        if (RE_SUFFIX_DEFAULT.test(valNorm)) {
          const base = valNorm.replace(RE_SUFFIX_DEFAULT, '').trim();
          if (base) {
            const baseZh = resolveContextualDictTranslation(base, contextEl, lookupDict(base), false) || base;
            return applyRawReplacement(raw, trimmed, baseZh + '（默认）');
          }
        }
        if (RE_SUFFIX_EXPERIMENTAL.test(valNorm)) {
          const base = valNorm.replace(RE_SUFFIX_EXPERIMENTAL, '').trim();
          if (base) {
            const baseZh = resolveContextualDictTranslation(base, contextEl, lookupDict(base), false) || base;
            return applyRawReplacement(raw, trimmed, baseZh + '（实验性）');
          }
        }
      }

      // 7. 声明式全量动态规则表
      for (let i = 0; i < DYNAMIC_RULES.length; i++) {
        const rule = DYNAMIC_RULES[i];
        if (rule[0].test(valNorm)) {
          const out = valNorm.replace(rule[0], rule[1]);
          if (out !== valNorm) return applyRawReplacement(raw, trimmed, out);
        }
      }

      // 8. 上下文碎片化文本规则
      if (textNode) {
        const ctxTrans = translateContextualText(textNode, raw, valNorm);
        if (ctxTrans !== null) return ctxTrans;
      }

      // 9. Swarm 多段复合提示 / 蜂巢图状态
      if (inSwarm) {
        const swarmComp = translateSwarmComposite(raw);
        if (swarmComp !== null) return swarmComp;
      }

      // 10. 长句词边界滑动替换与省略号截断匹配（WeakMap 失配缓存防重复扫描）
      if (
        textNode &&
        valNorm.length > 15 &&
        valNorm.length <= 800 &&
        valNorm.includes(' ') &&
        longMissCache.get(textNode) !== valNorm
      ) {
        const isTruncated = valNorm.endsWith('...') && valNorm.length >= 35;
        const cleanVal = isTruncated ? valNorm.slice(0, -3).trim().toLowerCase() : '';
        let matchedLong = false;
        for (let i = 0; i < LONG_ENTRIES.length; i++) {
          const entry = LONG_ENTRIES[i];
          const key = entry[0];
          const translated = entry[1];
          const keyLower = entry[2];
          if (key.length <= valNorm.length) {
            const replaced = replaceWithBoundary(raw.includes(key) ? raw : valNorm, key, translated);
            if (replaced !== null) {
              matchedLong = true;
              if (raw.includes(key)) return replaced;
              const lead = raw.match(/^\s*/)[0];
              const trail = raw.match(/\s*$/)[0];
              return lead + replaced + trail;
            }
          }
          if (isTruncated && cleanVal.length >= 30 && keyLower.startsWith(cleanVal)) {
            matchedLong = true;
            return translated;
          }
        }
        if (!matchedLong) {
          longMissCache.set(textNode, valNorm);
        }
      }

      return null;
    }

    function translateTextNode(node, forceRecompute) {
      const currentVal = node.nodeValue;
      if (!currentVal) return;

      const p = node.parentElement;
      if (p && p.tagName === 'OPTION' && typeof p.hasAttribute === 'function' && !p.hasAttribute('value')) {
        return;
      }

      // Skeleton 占位文本自动标记隔离
      if (currentVal.toLowerCase().includes('pack.info')) {
        if (p) {
          if (typeof p.getAttribute === 'function' && p.getAttribute('translate') !== 'no') {
            p.setAttribute('translate', 'no');
          }
          try {
            if (p.classList && typeof p.classList.contains === 'function' && !p.classList.contains('notranslate')) {
              p.classList.add('notranslate');
            }
          } catch (e) {}
        }
        return;
      }

      const rec = origTextMap.get(node);
      if (!forceRecompute) {
        if (rec && rec.lastVal === currentVal && rec.ver === PATCH_VERSION) {
          return;
        }
        if (!rec && unchangedTextCache.get(node) === currentVal) {
          return;
        }
      }
      const origRaw = rec && rec.lastVal === currentVal ? rec.origRaw : currentVal;

      // Material Symbol 字体缺失图标修复（保留 React TextNode 避免遍历失同步）
      if (
        normI18nText(origRaw) === 'restore_page' &&
        p &&
        ((p.classList && typeof p.classList.contains === 'function' && p.classList.contains('google-symbols')) ||
          (typeof p.className === 'string' && p.className.includes('google-symbols')))
      ) {
        if (
          typeof p.querySelector === 'function' &&
          !p.querySelector('svg[data-ag-restore-icon]') &&
          typeof document !== 'undefined' &&
          typeof document.createElementNS === 'function'
        ) {
          const svgNs = 'http://www.w3.org/2000/svg';
          const svg = document.createElementNS(svgNs, 'svg');
          svg.setAttribute('data-ag-restore-icon', '1');
          svg.setAttribute('width', '16');
          svg.setAttribute('height', '16');
          svg.setAttribute('viewBox', '0 0 24 24');
          svg.setAttribute('fill', 'none');
          svg.setAttribute('stroke', 'currentColor');
          svg.setAttribute('stroke-width', '2');
          svg.setAttribute('stroke-linecap', 'round');
          svg.setAttribute('stroke-linejoin', 'round');
          svg.setAttribute('class', 'shrink-0');
          svg.setAttribute('style', 'display:inline-block;vertical-align:middle');
          const paths = ['M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8', 'M3 3v5h5'];
          for (let i = 0; i < paths.length; i++) {
            const pathEl = document.createElementNS(svgNs, 'path');
            pathEl.setAttribute('d', paths[i]);
            svg.appendChild(pathEl);
          }
          p.insertBefore(svg, node);
        }
        origTextMap.set(node, { origRaw, lastVal: '', ver: PATCH_VERSION });
        if (node.nodeValue !== '') node.nodeValue = '';
        return;
      }

      const nextVal = computeTextTranslation(origRaw, p, node);
      if (nextVal !== null && nextVal !== origRaw) {
        if (p && !originalParentTexts.has(p)) {
          originalParentTexts.set(p, p.textContent || '');
        }
        unchangedTextCache.delete(node);
        origTextMap.set(node, { origRaw, lastVal: nextVal, ver: PATCH_VERSION });
        if (node.nodeValue !== nextVal) {
          node.nodeValue = nextVal;
        }
      } else if (rec && rec.lastVal === currentVal) {
        node.nodeValue = origRaw;
        origTextMap.delete(node);
        unchangedTextCache.set(node, origRaw);
      } else {
        unchangedTextCache.set(node, currentVal);
      }
    }

    function resolveAttrTranslation(atrim, el, attrName) {
      if (!atrim) return null;
      const permChoice = translatePermissionChoice(atrim);
      if (permChoice) return permChoice;

      const tNorm = normI18nText(atrim);
      const inSwarmEl = isSwarmUiContext(el);
      if (inSwarmEl && Object.prototype.hasOwnProperty.call(SCOPED_SWARM_MAP, tNorm)) {
        return SCOPED_SWARM_MAP[tNorm];
      }

      if (attrName === 'aria-label' && el && typeof el.getAttribute === 'function') {
        const testId = el.getAttribute('data-testid') || '';
        if (testId === 'breadcrumb-segment') {
          const mBcProj = tNorm.match(/^Project:\s+(.+)$/i);
          if (mBcProj) {
            const pLabel = mBcProj[1].trim();
            const mapped = BUILTIN_BREADCRUMB_LABELS.has(pLabel) ? lookupDict(pLabel) || pLabel : pLabel;
            return '项目：' + mapped;
          }
          const mBcConv = tNorm.match(/^Conversation:\s+(.+)$/i);
          if (mBcConv) {
            const cLabel = mBcConv[1].trim();
            const mapped = BUILTIN_BREADCRUMB_LABELS.has(cLabel) ? lookupDict(cLabel) || cLabel : cLabel;
            return '对话：' + mapped;
          }
        }
        if (el.getAttribute('role') === 'radiogroup') {
          if (tNorm === 'Icon') return '图标';
          if (tNorm === 'Color') return '颜色';
        } else if (typeof el.hasAttribute === 'function' && el.hasAttribute('data-agy-layout') && tNorm === 'Layout') {
          return '布局';
        } else if (testId.startsWith('coordinator-icon-option-') && Object.prototype.hasOwnProperty.call(COORDINATOR_ICON_LABELS, tNorm)) {
          return COORDINATOR_ICON_LABELS[tNorm];
        } else if (testId.startsWith('coordinator-color-option-') && Object.prototype.hasOwnProperty.call(COORDINATOR_COLOR_LABELS, tNorm)) {
          return COORDINATOR_COLOR_LABELS[tNorm];
        }
      }

      if (isFilePathOrUri(tNorm)) return null;

      const directAttrHit = typeof DICT[atrim] === 'string' ? DICT[atrim] : NORM_DICT[tNorm];
      if (typeof directAttrHit === 'string') {
        const resolved = resolveContextualDictTranslation(atrim, el, directAttrHit, true);
        return typeof resolved === 'string' ? resolved : null;
      }

      const mModel = tNorm.match(RE_ARIA_MODEL);
      if (mModel) {
        let mName = mModel[1].trim();
        let noteZh = '';
        if (RE_MODEL_NOTE_BTW.test(mName)) {
          mName = mName.replace(RE_MODEL_NOTE_BTW, '').trim();
          noteZh = '。适用于 /btw 及本轮之后发送的消息';
        } else {
          const commaIdx = mName.indexOf(', ');
          if (commaIdx > 0) {
            const maybeNote = mName.slice(commaIdx + 2).trim();
            const noteHit = lookupDict(maybeNote);
            if (typeof noteHit === 'string' && noteHit) {
              mName = mName.slice(0, commaIdx).trim();
              noteZh = '（' + noteHit + '）';
            }
          }
        }
        if (mName === 'Select model') return '模型，当前：选择模型' + noteZh;
        return '模型，当前：' + mName + noteZh;
      }
      const lookupPerm = (s) => {
        if (s && s.toLowerCase() === 'default') return '敏感确认 (Default)';
        return DICT[s] || DICT[s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()] || lookupDict(s) || s;
      };
      const mPermSel = tNorm.match(RE_ARIA_PERM_SEL);
      if (mPermSel) {
        return '权限模式，当前：' + lookupPerm(mPermSel[1].trim());
      }
      const mPermFixed = tNorm.match(RE_ARIA_PERM_FIXED);
      if (mPermFixed) {
        const pMode = mPermFixed[1].trim();
        const rawNote = (mPermFixed[2] || mPermFixed[3] || '').trim();
        if (!rawNote) return '权限模式：' + lookupPerm(pMode);
        const mappedNote =
          rawNote.toLowerCase() === 'cannot be changed mid-conversation'
            ? '会话中途无法更改'
            : lookupDict(rawNote) || computeTextTranslation(rawNote, el) || rawNote;
        return '权限模式：' + lookupPerm(pMode) + '（' + mappedNote + '）';
      }
      const mTurn = tNorm.match(RE_ARIA_TURN);
      if (mTurn) {
        if (mTurn[3] && mTurn[4]) return '第 ' + mTurn[3] + ' / ' + mTurn[4] + ' 轮对话';
        const roleZh = mTurn[2].toLowerCase() === 'user' ? '用户' : '智能体';
        return '第 ' + mTurn[1] + ' 轮对话（' + roleZh + '）';
      }
      const mOlder = tNorm.match(RE_ARIA_LOAD_OLDER);
      if (mOlder) {
        if (mOlder[2] && mOlder[3]) return '加载更早的消息（当前显示 ' + mOlder[2] + ' / ' + mOlder[3] + '）';
        return '加载更早的 ' + mOlder[1] + ' 轮对话';
      }
      const mCtxWin = tNorm.match(RE_ARIA_CONTEXT_WINDOW);
      if (mCtxWin) {
        return mCtxWin[2]
          ? '上下文窗口已占用约 ' + mCtxWin[1] + '%（上次回复后已压缩）'
          : '上下文窗口已占用 ' + mCtxWin[1] + '%';
      }
      const mBranch = tNorm.match(RE_ARIA_BRANCH);
      if (mBranch) {
        const bName = mBranch[1].trim();
        return '分支，当前：' + (bName === 'Select branch' ? '选择分支' : bName);
      }
      const mProj = tNorm.match(RE_ARIA_PROJECT);
      if (mProj) {
        const pName = mProj[1].trim();
        return '选择项目，当前：' + (pName === 'No project' || pName === 'No Project' ? '未关联项目' : pName);
      }
      const mLoc = tNorm.match(RE_ARIA_LOCATION);
      if (mLoc) {
        const locName = mLoc[1].trim();
        const mappedLoc =
          locName === 'This Computer' || locName === 'This computer'
            ? '本机'
            : locName === 'Remote'
            ? '远程'
            : lookupDict(locName) || locName;
        return '智能体运行位置，当前：' + mappedLoc;
      }
      const mVer = tNorm.match(RE_ARIA_VERSION);
      if (mVer) return '版本 ' + mVer[1].trim();

      if (
        attrName === 'aria-label' &&
        el &&
        el.tagName === 'BUTTON' &&
        typeof el.closest === 'function' &&
        el.closest('[data-testid="aux-pane-split"]')
      ) {
        const mCloseTab = tNorm.match(/^Close\s+(.+)$/i);
        if (mCloseTab) {
          const targetLabel = mCloseTab[1].trim();
          return '关闭 ' + (lookupDict(targetLabel) || targetLabel);
        }
      }

      const dyn = computeTextTranslation(atrim, el);
      if (dyn !== null) return dyn;
      if (inSwarmEl) {
        return translateSwarmComposite(atrim);
      }
      return null;
    }

    function translateSingleAttr(el, attrName, origDataAttr) {
      const verProp = '__ag_attr_ver_' + attrName;
      const lastDataAttr = origDataAttr + '-last';
      const cur = el.getAttribute(attrName);
      if (!cur) {
        if (el.hasAttribute(origDataAttr)) el.removeAttribute(origDataAttr);
        if (el.hasAttribute(lastDataAttr)) el.removeAttribute(lastDataAttr);
        delete el[verProp];
        return;
      }
      const savedOrig = el.getAttribute(origDataAttr);
      const savedLast = el.getAttribute(lastDataAttr);
      if (savedOrig !== null && savedLast === cur && el[verProp] === PATCH_VERSION) {
        return;
      }
      const origVal = savedOrig !== null && savedLast === cur ? savedOrig : cur;
      const trimmed = origVal.trim();
      const shouldSkipAttr = attrName === 'aria-label' && SKIP_ARIA_LABEL_VALUES.has(trimmed);
      const nextVal = shouldSkipAttr ? null : resolveAttrTranslation(trimmed, el, attrName);
      if (typeof nextVal === 'string' && nextVal !== origVal) {
        if (savedOrig !== origVal) el.setAttribute(origDataAttr, origVal);
        if (savedLast !== nextVal) el.setAttribute(lastDataAttr, nextVal);
        el[verProp] = PATCH_VERSION;
        if (cur !== nextVal) {
          el.setAttribute(attrName, nextVal);
          if (attrName === 'placeholder' && 'placeholder' in el && el.placeholder !== nextVal) {
            try {
              el.placeholder = nextVal;
            } catch (e) {}
          }
        }
      } else {
        if (savedOrig !== null && savedLast === cur) {
          el.setAttribute(attrName, savedOrig);
        }
        if (savedOrig !== null) el.removeAttribute(origDataAttr);
        if (savedLast !== null) el.removeAttribute(lastDataAttr);
        el[verProp] = PATCH_VERSION;
      }
    }

    function translateElementAttrs(el) {
      if (!el || el.nodeType !== 1 || typeof el.getAttribute !== 'function') return;
      translateSingleAttr(el, 'title', 'data-ag-orig-title');
      translateSingleAttr(el, 'placeholder', 'data-ag-orig-placeholder');
      translateSingleAttr(el, 'aria-label', 'data-ag-orig-aria-label');
    }

    const observedRoots = new WeakSet();
    function observeRoot(root) {
      if (!window.__ag_i18n_observer || !root || observedRoots.has(root)) return;
      try {
        window.__ag_i18n_observer.observe(root, I18N_OBS_OPTS);
        observedRoots.add(root);
        if (root.nodeType === 11) {
          trackShadowRoot(root);
        }
      } catch (e) {}
    }

    function scanAndTranslate(root = document.body, forceRecompute = false) {
      if (!root) return;
      if (root.nodeType === 3) {
        if (root.parentElement && !isExcludedElement(root.parentElement)) {
          translateTextNode(root, forceRecompute);
        }
        return;
      }
      if (root.nodeType === 11) {
        if (root.host && isExcludedElement(root.host)) return;
        observeRoot(root);
      } else if (root.nodeType === 1) {
        if (isExcludedElement(root)) {
          if (
            (root.tagName === 'INPUT' || root.tagName === 'TEXTAREA' || isAttrOnlyAllowedElement(root)) &&
            canTranslateElementAttrs(root) &&
            typeof root.hasAttribute === 'function' &&
            (root.hasAttribute('title') || root.hasAttribute('aria-label') || root.hasAttribute('placeholder'))
          ) {
            translateElementAttrs(root);
          }
          return;
        }
        if (
          typeof root.hasAttribute === 'function' &&
          (root.hasAttribute('title') || root.hasAttribute('aria-label') || root.hasAttribute('placeholder'))
        ) {
          translateElementAttrs(root);
        }
      } else {
        return;
      }

      const pendingShadows = [];
      if (root.nodeType === 1 && root.shadowRoot) {
        pendingShadows.push(root.shadowRoot);
      }

      const walkerFilter = {
        acceptNode(node) {
          if (node.nodeType === 1) {
            if (node.isContentEditable) {
              if (
                isAttrOnlyAllowedElement(node) &&
                canTranslateElementAttrs(node) &&
                typeof node.hasAttribute === 'function' &&
                (node.hasAttribute('title') || node.hasAttribute('aria-label') || node.hasAttribute('placeholder'))
              ) {
                translateElementAttrs(node);
              }
              return NodeFilter.FILTER_REJECT;
            }
            if (node.tagName === 'OPTION' && typeof node.hasAttribute === 'function' && !node.hasAttribute('value')) {
              return NodeFilter.FILTER_REJECT;
            }
            if (typeof node.matches === 'function' && node.matches(EXCLUDE_SELECTOR)) {
              if (node.isConnected && node.matches(TEXT_IMMUTABLE_EXCLUDE_SELECTOR)) {
                immutableTextExclCache.set(node, true);
              }
              if (
                (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA' || isAttrOnlyAllowedElement(node)) &&
                canTranslateElementAttrs(node) &&
                typeof node.hasAttribute === 'function' &&
                (node.hasAttribute('title') || node.hasAttribute('aria-label') || node.hasAttribute('placeholder'))
              ) {
                translateElementAttrs(node);
              }
              return NodeFilter.FILTER_REJECT;
            }
            if (
              typeof node.hasAttribute === 'function' &&
              (node.hasAttribute('title') || node.hasAttribute('aria-label') || node.hasAttribute('placeholder'))
            ) {
              translateElementAttrs(node);
            }
            if (node.shadowRoot) {
              pendingShadows.push(node.shadowRoot);
            }
            if (node.childNodes && node.childNodes.length > 1 && !originalParentTexts.has(node)) {
              originalParentTexts.set(node, node.textContent || '');
            }
            return NodeFilter.FILTER_SKIP;
          }
          return NodeFilter.FILTER_ACCEPT;
        }
      };

      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, walkerFilter);
      while (walker.nextNode()) {
        const curNode = walker.currentNode;
        if (curNode.nodeType === 3) {
          if (curNode.parentElement && isExcludedElement(curNode.parentElement)) continue;
          translateTextNode(curNode, forceRecompute);
        }
      }

      for (let i = 0; i < pendingShadows.length; i++) {
        const sr = pendingShadows[i];
        observeRoot(sr);
        scanAndTranslate(sr, forceRecompute);
      }
    }

    function invalidateChildTextCaches(target) {
      if (!target || !target.childNodes) return;
      for (let i = 0; i < target.childNodes.length; i++) {
        const c = target.childNodes[i];
        if (c && c.nodeType === 3) {
          unchangedTextCache.delete(c);
        }
      }
    }

    function refreshMenusLabelledBy(target) {
      if (!target || !target.id) return;
      const roots = new Set();
      if (typeof document !== 'undefined') roots.add(document);
      if (typeof target.getRootNode === 'function') roots.add(target.getRootNode());
      for (const root of roots) {
        if (!root || typeof root.querySelectorAll !== 'function') continue;
        const menus = root.querySelectorAll('[role="menu"][aria-labelledby]');
        for (let i = 0; i < menus.length; i++) {
          const menu = menus[i];
          const ids = (menu.getAttribute('aria-labelledby') || '').split(/\s+/);
          if (ids.includes(target.id)) {
            scanAndTranslate(menu, true);
          }
        }
      }
    }

    scanBodyFn = scanAndTranslate;

    const dirtyRoots = new Set();
    const forceRoots = new Set();
    const pendingMenuTargets = new Set();
    let disposed = false;
    let pending = false;
    let rafId = 0;
    let fallbackTimer = null;

    function clearScheduledFlush() {
      pending = false;
      if (rafId && typeof cancelAnimationFrame === 'function') {
        try {
          cancelAnimationFrame(rafId);
        } catch (e) {}
      }
      rafId = 0;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    }

    function flushTranslations() {
      clearScheduledFlush();
      if (disposed) return;

      const menuTargets = Array.from(pendingMenuTargets);
      pendingMenuTargets.clear();

      if (dirtyRoots.size > 200) {
        dirtyRoots.clear();
        forceRoots.clear();
        try {
          if (document.body) scanAndTranslate(document.body);
          forEachTrackedShadowRoot((sr) => {
            if (!sr.host || sr.host.isConnected !== false) scanAndTranslate(sr);
          });
        } catch (e) {}
      } else if (dirtyRoots.size > 0) {
        const roots = Array.from(dirtyRoots);
        const rootSet = new Set(roots);
        const forceCopy = new Set(forceRoots);
        dirtyRoots.clear();
        forceRoots.clear();

        for (let i = 0; i < roots.length; i++) {
          const r = roots[i];
          if (!r) continue;
          if (r.nodeType === 11) {
            if (r.host && r.host.isConnected === false) continue;
            try {
              scanAndTranslate(r, forceCopy.has(r));
            } catch (e) {}
            continue;
          }
          if (r.isConnected === false) continue;
          let covered = false;
          for (let p = r.parentNode; p; p = p.parentNode) {
            if (rootSet.has(p) && (!forceCopy.has(r) || forceCopy.has(p))) {
              covered = true;
              break;
            }
          }
          if (!covered) {
            try {
              scanAndTranslate(r, forceCopy.has(r));
            } catch (e) {}
          }
        }
      }

      for (let i = 0; i < menuTargets.length; i++) {
        try {
          refreshMenusLabelledBy(menuTargets[i]);
        } catch (e) {}
      }
    }

    function scheduleFlush() {
      if (disposed || pending) return;
      pending = true;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(flushTranslations);
      }
      fallbackTimer = setTimeout(flushTranslations, 80);
    }

    if (typeof MutationObserver === 'function') {
      window.__ag_i18n_observer = new MutationObserver((mutations) => {
        if (disposed) return;
        const batchSafeSet = new Set();
        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i];
          if (m.type === 'characterData') {
            const t = m.target;
            if (t && t.parentElement && !isExcludedElement(t.parentElement, batchSafeSet)) {
              const rec = origTextMap.get(t);
              if (!rec || rec.lastVal !== t.nodeValue) {
                unchangedTextCache.delete(t);
                originalParentTexts.delete(t.parentElement);
                dirtyRoots.add(t);
              }
            }
          } else if (m.type === 'attributes') {
            const el = m.target;
            if (el && el.nodeType === 1) {
              if (m.attributeName === 'role' || m.attributeName === 'aria-labelledby') {
                invalidateChildTextCaches(el);
                dirtyRoots.add(el);
                forceRoots.add(el);
              } else if (canTranslateElementAttrs(el, batchSafeSet)) {
                try {
                  translateElementAttrs(el);
                } catch (e) {}
              }
              if (m.attributeName === 'aria-label' || m.attributeName === 'aria-labelledby') {
                pendingMenuTargets.add(el);
              }
            }
          } else if (m.type === 'childList') {
            if (m.removedNodes && m.removedNodes.length > 0 && m.target) {
              originalParentTexts.delete(m.target);
            }
            if (m.target) invalidateChildTextCaches(m.target);
            if (m.addedNodes && m.addedNodes.length > 0) {
              if (m.target && m.target.nodeType === 1 && isExcludedElement(m.target, batchSafeSet)) {
                continue;
              }
              for (let j = 0; j < m.addedNodes.length; j++) {
                const n = m.addedNodes[j];
                if (n && (n.nodeType === 1 || n.nodeType === 3 || n.nodeType === 11)) {
                  dirtyRoots.add(n);
                }
              }
            }
          }
        }
        if (dirtyRoots.size > 0 || pendingMenuTargets.size > 0) {
          scheduleFlush();
        }
      });
    }

    // 钩住后续动态挂载的 open ShadowRoot（通过可变回调支持热重载无泄漏）
    window.__ag_i18n_on_shadow_root = (sr) => {
      if (!sr) return;
      trackShadowRoot(sr);
      if (sr.host && isExcludedElement(sr.host)) return;
      observeRoot(sr);
      dirtyRoots.add(sr);
      scheduleFlush();
    };
    if (
      typeof Element !== 'undefined' &&
      Element.prototype &&
      typeof Element.prototype.attachShadow === 'function' &&
      !Element.prototype.attachShadow.__agI18nHooked
    ) {
      const origAttachShadow = Element.prototype.attachShadow;
      const hookedAttachShadow = function () {
        const sr = origAttachShadow.apply(this, arguments);
        try {
          if (typeof window.__ag_i18n_on_shadow_root === 'function') {
            window.__ag_i18n_on_shadow_root(sr);
          }
        } catch (e) {}
        return sr;
      };
      hookedAttachShadow.__agI18nHooked = true;
      Element.prototype.attachShadow = hookedAttachShadow;
    }

    function stopI18n() {
      disposed = true;
      clearScheduledFlush();
      dirtyRoots.clear();
      forceRoots.clear();
      pendingMenuTargets.clear();
      scanBodyFn = null;
      window.__ag_i18n_on_shadow_root = null;
      if (window.__ag_i18n_observer) {
        window.__ag_i18n_observer.disconnect();
        window.__ag_i18n_observer = null;
      }
      if (window.__ag_i18n_lang_observer) {
        window.__ag_i18n_lang_observer.disconnect();
        window.__ag_i18n_lang_observer = null;
      }
    }

    if (typeof MutationObserver === 'function' && document.documentElement) {
      window.__ag_i18n_lang_observer = new MutationObserver(() => {
        if (disposed || !isOfficialChineseUi()) return;
        stopI18n();
        restoreI18n('-native-zh');
      });
      window.__ag_i18n_lang_observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['lang']
      });
    }

    if (Array.isArray(window.__ag_cleanup_fns)) {
      window.__ag_cleanup_fns.push(stopI18n);
    }

    if (document.body) {
      observeRoot(document.body);
      scanAndTranslate(document.body);
      window.__ag_i18n_patch_version = PATCH_VERSION;
    }
  } else {
    // 用户关闭汉化或官方已启用中文时，无损还原所有已翻译内容。
    restoreI18n(MODULES.i18n ? '-native-zh' : '-off');
  }
