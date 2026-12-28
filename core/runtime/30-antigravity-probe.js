/**
 * Part 30: Antigravity Live State Adapter (isolated for 2.31.x+ compatibility)
 * Pure helpers (isSupersededStepError, selectBestLoadingText, normalizeModelMatchKey)
 * have no DOM dependencies so unit tests can import/evaluate this file cleanly.
 */
  function cleanModelLabel(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    s = s
      .replace(/^(?:Select model|Model(?:\s+selector)?)(?:,\s*current)?:\s*/i, '')
      .replace(/^(?:选择模型|模型(?:选择器)?)(?:[，,]\s*当前)?[：:]\s*/, '')
      .trim();
    s = s
      .replace(/\.\s+(?:Applies\s+to|Model\s+cannot|Cannot\s+be|Disabled|Locked)[\s\S]*$/i, '')
      .replace(/[。.]\s*(?:适用于|智能体运行期间|会话中途无法)[\s\S]*$/, '')
      .replace(/,\s*(?:Model\s+cannot\s+be\s+changed|Cannot\s+be\s+changed|Disabled|Locked)[\s\S]*$/i, '')
      .replace(
        /\s*[（(]\s*(?:Model\s+cannot\s+be\s+changed|Cannot\s+be\s+changed|智能体运行期间无法切换模型|会话中途无法更改)[^）)]*[）)]\s*$/i,
        ''
      )
      .replace(/\s*,\s*[^,]+$/i, (m) =>
        /(?:cannot|while|running|disabled|locked|unavailable|无法|运行期间)/i.test(m) ? '' : m
      )
      .trim();
    if (/^(?:Select model|No Model Selected|Choose model|选择模型|未选择模型)$/i.test(s)) return '';
    return s;
  }

  function normalizeModelMatchKey(label) {
    return cleanModelLabel(label)
      .toLowerCase()
      .replace(/\(\s*extra[\s_-]*high\s*\)|\bextra[\s_-]*high\b/g, 'extrahigh')
      .replace(/\(\s*x[\s_-]*high\s*\)|\bx[\s_-]*high\b/g, 'extrahigh')
      .replace(/\(\s*extra\s*\)|\bextra\b/g, 'extrahigh')
      .replace(/[^a-z0-9]+/g, '');
  }

  function isSupersededStepError({ lastStepType = 0, stepsTail = [], totalStepsLen = 0, errorId = '' } = {}) {
    const tail = Array.isArray(stepsTail) ? stepsTail : [];
    const tailLast = tail.length > 0 ? tail[tail.length - 1] : null;
    const isTailErrorStep =
      Number(lastStepType) === 17 ||
      (tailLast && (Number(tailLast.type) === 17 || Number(tailLast.status) === 7));
    if (isTailErrorStep) return false;
    const mErrIdx = errorId ? String(errorId).match(/-(\d+)$/) : null;
    const errStepIdx = mErrIdx ? Number(mErrIdx[1]) : -1;
    if (errStepIdx >= 0 && Number(totalStepsLen) > 0 && Number(totalStepsLen) - 1 - errStepIdx >= 2) {
      return true;
    }
    if (tailLast && Number(tailLast.status) === 3 && Number(tailLast.type) !== 17) {
      return true;
    }
    return false;
  }

  function selectBestLoadingText(texts) {
    const list = (Array.isArray(texts) ? texts : []).map((t) => String(t || '').trim()).filter(Boolean);
    return (
      list.find((t) => /(?:retrying|Model unavailable|attempt\s*\d+\/\d+|重试|暂不可用|不可用)/i.test(t)) ||
      list[0] ||
      ''
    );
  }

  function countActiveNonDaemonBackgroundTasks(aspState) {
    const tasks = Array.isArray(aspState?.backgroundTasks) ? aspState.backgroundTasks : [];
    const commands = Array.isArray(aspState?.backgroundCommands) ? aspState.backgroundCommands : [];
    return tasks.filter(item => item && typeof item === 'object' &&
      item.isDaemon !== true && item.taskSnapshot?.isDaemon !== true && item.taskDetails?.isDaemon !== true &&
      ![3, 6, 7].includes(Number(item.step?.status || 0))).length +
      commands.filter(item => item && typeof item === 'object' &&
        item.isDaemon !== true && item.isRunning !== false &&
        !['done', 'completed', 'exited', 'failed', 'cancelled', 'canceled'].includes(String(item.status).toLowerCase())).length;
  }

  function countActivePendingAgentMessages(aspState) {
    if (!aspState || aspState.fullyIdle === true) return 0;
    const msgs = Array.isArray(aspState.pendingAgentMessages) ? aspState.pendingAgentMessages : [];
    let count = 0;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || typeof m !== 'object') continue;
      const prio = m.priority;
      if (prio === 1 || prio === 'LOW' || prio === 'MESSAGE_PRIORITY_LOW') continue;
      const delivery = m.deliveryStrategy;
      if (
        delivery === 1 ||
        delivery === 'NEXT_INVOCATION' ||
        delivery === 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION'
      ) {
        continue;
      }
      if (
        m.hideFromUser === true &&
        (prio === undefined || prio === 0 || prio === 'UNSPECIFIED' || prio === 'MESSAGE_PRIORITY_UNSPECIFIED')
      ) {
        continue;
      }
      count++;
    }
    return count;
  }

  function findProbeReduxStore(seedEl) {
    const isReduxStore = store => {
      if (!store || typeof store.getState !== 'function') return false;
      try {
        const st = store.getState();
        return Boolean(st && typeof st === 'object' && 'trajectorySummaries' in st);
      } catch {
        return false;
      }
    };
    const cache = typeof window !== 'undefined' ? window : null;
    if (isReduxStore(cache?.__ag_redux_store)) return cache.__ag_redux_store;
    const inspect = fiber => {
      const props = fiber.memoizedProps;
      const candidates = [props?.value?.store, props?.store];
      for (let dep = fiber.dependencies?.firstContext; dep; dep = dep.next) {
        const value = dep.memoizedValue || dep.context?._currentValue;
        candidates.push(value?.store, value);
      }
      return candidates.find(isReduxStore);
    };
    const fiberOf = el => {
      const key = el && Object.keys(el).find(k => k.startsWith('__reactFiber$') ||
        k.startsWith('__reactInternalInstance$') || k.startsWith('__reactContainer$'));
      return key ? el[key] : null;
    };
    const remember = store => {
      if (cache) cache.__ag_redux_store = store;
      return store;
    };
    for (let f = fiberOf(seedEl); f; f = f.return) {
      const store = inspect(f);
      if (store) return remember(store);
    }
    if (typeof document === 'undefined') return null;
    for (const selector of ['[data-testid="conversation-list-sidebar"]', '#root']) {
      const el = document.querySelector(selector);
      const seedFiber = fiberOf(el);
      const root = seedFiber?.stateNode?.current || seedFiber;
      if (!root) continue;
      for (let f = root; f; f = f.return) {
        const store = inspect(f);
        if (store) return remember(store);
      }
      const queue = [{ fiber: root, depth: 0 }];
      for (let i = 0; i < queue.length && i < 500; i++) {
        const { fiber, depth } = queue[i];
        const store = inspect(fiber);
        if (store) return remember(store);
        if (depth >= 8) continue;
        for (let child = fiber.child; child; child = child.sibling) {
          queue.push({ fiber: child, depth: depth + 1 });
        }
      }
    }
    return null;
  }

  function getSelectedModelLabel(scopeEl) {
    try {
      const el =
        (scopeEl && scopeEl.querySelector ? scopeEl.querySelector('[data-testid="model-selector-trigger"]') : null) ||
        document.querySelector('[data-testid="model-selector-trigger"]');
      if (!el) return '';
      if (el.getAttribute && el.getAttribute('data-model-selected') === 'false') return '';
      const directModelLabel = el.getAttribute && el.getAttribute('data-model-label');
      if (directModelLabel) {
        const cleanedDirect = cleanModelLabel(directModelLabel);
        if (cleanedDirect) return cleanedDirect;
      }
      const fk = Object.keys(el).find(
        (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
      );
      if (fk && el[fk]) {
        let f = el[fk];
        for (let i = 0; i < 6 && f; i++, f = f.return) {
          const al = f.memoizedProps && f.memoizedProps['aria-label'];
          if (typeof al === 'string' && /^(?:Select model|Model(?:\s+selector)?)(?:,\s*current)?:/i.test(al)) {
            const cleaned = cleanModelLabel(al);
            if (cleaned) return cleaned;
          }
        }
      }
      const origAl = el.getAttribute('data-ag-orig-aria-label');
      if (origAl) {
        const cleaned = cleanModelLabel(origAl);
        if (cleaned) return cleaned;
      }
      const curAl = el.getAttribute('aria-label');
      if (curAl) {
        const cleaned = cleanModelLabel(curAl);
        if (cleaned) return cleaned;
      }
      return cleanModelLabel(el.innerText || '');
    } catch {
      return '';
    }
  }

  const LIVE_CONTEXT_CATEGORIES = [
    { id: 'systemPrompt', label: '系统提示词', numType: 1, types: ['TOKEN_TYPE_SYSTEM_PROMPT', 'system_prompt', 'system prompt'] },
    { id: 'tools', label: '内置工具', numType: 2, types: ['TOKEN_TYPE_TOOLS', 'tools'] },
    { id: 'rules', label: '规则', numType: 3, types: ['TOKEN_TYPE_RULES', 'rules'] },
    { id: 'mcpTools', label: 'MCP 工具', numType: 4, types: ['TOKEN_TYPE_MCP_TOOLS', 'mcp_tools', 'mcp tools'] },
    { id: 'skills', label: '技能', numType: 5, types: ['TOKEN_TYPE_SKILLS', 'skills'] },
    { id: 'subagents', label: '子代理', numType: 6, types: ['TOKEN_TYPE_SUBAGENTS', 'subagents'] },
    { id: 'chatMessages', label: '对话消息', numType: 7, types: ['TOKEN_TYPE_CHAT_MESSAGES', 'chat_messages', 'chat messages'] },
    { id: 'workflows', label: '工作流', numType: 8, types: ['TOKEN_TYPE_WORKFLOWS', 'workflows'] },
    { id: 'plugins', label: '插件', numType: 9, types: ['TOKEN_TYPE_PLUGINS', 'plugins'] },
    { id: 'flows', label: '流程', numType: 10, types: ['TOKEN_TYPE_FLOWS', 'flows'] }
  ];

  const LIVE_CONTEXT_ORDER = [
    'systemPrompt',
    'mcpTools',
    'subagents',
    'skills',
    'plugins',
    'workflows',
    'flows',
    'rules',
    'tools',
    'chatMessages'
  ];

  function extractNativeRemoteConversationId(cid) {
    const s = String(cid || '').trim();
    if (!s.startsWith('rc~')) return '';
    const idx = s.indexOf('~', 3);
    if (idx <= 3) return '';
    const rest = s.slice(idx + 1);
    return rest && !rest.startsWith('rc~') ? rest : '';
  }

  function isSameConversationId(expectedCid, candidateCid) {
    const a = String(expectedCid || '').trim();
    const b = String(candidateCid || '').trim();
    if (!a || !b) return true;
    if (a === b) return true;
    if (a.toLowerCase() === b.toLowerCase()) return true;
    const natA = extractNativeRemoteConversationId(a);
    const natB = extractNativeRemoteConversationId(b);
    if (natA && (natA === b || natA.toLowerCase() === b.toLowerCase())) return true;
    if (natB && (natB === a || natB.toLowerCase() === a.toLowerCase())) return true;
    return false;
  }

  function lookupLiveContextCategory(rawType, rawName) {
    const num = typeof rawType === 'number' ? rawType : (typeof rawType === 'string' && /^\d+$/.test(rawType.trim()) ? Number(rawType) : NaN);
    if (Number.isInteger(num) && num > 0) {
      for (let i = 0; i < LIVE_CONTEXT_CATEGORIES.length; i++) {
        if (LIVE_CONTEXT_CATEGORIES[i].numType === num) return LIVE_CONTEXT_CATEGORIES[i];
      }
    }
    const tStr = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
    const nStr = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
    for (let i = 0; i < LIVE_CONTEXT_CATEGORIES.length; i++) {
      const cat = LIVE_CONTEXT_CATEGORIES[i];
      if (tStr && (tStr === cat.id.toLowerCase() || cat.types.indexOf(tStr) !== -1)) return cat;
      if (nStr && (nStr === cat.id.toLowerCase() || cat.types.indexOf(nStr) !== -1)) return cat;
    }
    return null;
  }

  function safeLiveTokenCount(value) {
    if (typeof value === 'bigint') {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
    }
    if (typeof value === 'number') {
      return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
    }
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      const n = Number(value.trim());
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    }
    return null;
  }

  function parseLiveContextWindowUsage(aspState) {
    const usage = aspState && typeof aspState === 'object' ? aspState.contextWindowUsage : null;
    if (!usage || typeof usage !== 'object') return null;
    const usedTokens = safeLiveTokenCount(usage.estimatedTokensUsed ?? usage.usedTokens);
    const maxTokens = safeLiveTokenCount(usage.maxContextTokens ?? usage.maxTokens);
    if (usedTokens === null || !maxTokens || maxTokens <= 0) return null;

    const lastStepIndex = safeLiveTokenCount(usage.lastStepIndex);
    const generatorMetadataIndex = safeLiveTokenCount(usage.generatorMetadataIndex);
    const byId = Object.create(null);
    const rawGroups = Array.isArray(usage.tokenGroups) ? usage.tokenGroups : [];
    for (let i = 0; i < rawGroups.length; i++) {
      const grp = rawGroups[i];
      if (!grp || typeof grp !== 'object') continue;
      const cat = lookupLiveContextCategory(grp.type, grp.name);
      const tokens = safeLiveTokenCount(grp.numTokens ?? grp.tokens);
      if (!cat || tokens === null) continue;
      if (byId[cat.id]) {
        byId[cat.id].tokens += tokens;
      } else {
        byId[cat.id] = {
          key: cat.id,
          label: cat.label,
          rawName: typeof grp.name === 'string' && grp.name.trim() ? grp.name.trim() : cat.id,
          type: grp.type != null ? String(grp.type) : null,
          tokens
        };
      }
    }
    const groups = [];
    for (let i = 0; i < LIVE_CONTEXT_ORDER.length; i++) {
      const key = LIVE_CONTEXT_ORDER[i];
      if (byId[key] && byId[key].tokens > 0) groups.push(byId[key]);
    }

    const stepsInSlice = aspState.trajectorySlice && Array.isArray(aspState.trajectorySlice.stepsInSlice)
      ? aspState.trajectorySlice.stepsInSlice
      : [];
    let compactedSinceLastCall = false;
    if (stepsInSlice.length > 0 && lastStepIndex !== null) {
      for (let i = stepsInSlice.length - 1; i >= 0; i--) {
        const step = stepsInSlice[i];
        const stepIdx = step && step.metadata && step.metadata.sourceTrajectoryStepInfo &&
          typeof step.metadata.sourceTrajectoryStepInfo.stepIndex === 'number'
          ? step.metadata.sourceTrajectoryStepInfo.stepIndex
          : -1;
        if (stepIdx >= 0 && stepIdx < lastStepIndex) break;
        const stepType = Number(step && step.type);
        const stepStatus = Number(step && step.status);
        const isIntentOnly = Boolean(
          step && step.step && step.step.case === 'checkpoint' && step.step.value && step.step.value.intentOnly
        );
        if (stepIdx >= 0 && stepType === 23 && stepStatus === 3 && !isIntentOnly) {
          compactedSinceLastCall = true;
          break;
        }
      }
    }

    return {
      usedTokens,
      maxTokens,
      lastStepIndex,
      generatorMetadataIndex,
      groups,
      compactedSinceLastCall,
      hasStepsSlice: stepsInSlice.length > 0,
      source: 'AgentStateProvider'
    };
  }

  function findProbeTrajectoriesRegistry(seedEl) {
    const isRegistry = (val) =>
      Boolean(val && typeof val === 'object' && typeof val.peek === 'function' && typeof val.getAgentStates === 'function');
    const cache = typeof window !== 'undefined' ? window : null;
    if (isRegistry(cache?.__ag_trajectories_registry)) return cache.__ag_trajectories_registry;
    const now = Date.now();
    const fiberOf = (el) => {
      const key = el && Object.keys(el).find((k) => k.startsWith('__reactFiber$') ||
        k.startsWith('__reactInternalInstance$') || k.startsWith('__reactContainer$'));
      return key ? el[key] : null;
    };
    const inspect = (fiber) => {
      const val = fiber && fiber.memoizedProps ? fiber.memoizedProps.value : null;
      if (isRegistry(val)) return val;
      for (let dep = fiber && fiber.dependencies ? fiber.dependencies.firstContext : null; dep; dep = dep.next) {
        const mv = dep.memoizedValue || (dep.context && dep.context._currentValue);
        if (isRegistry(mv)) return mv;
      }
      return null;
    };
    const remember = (reg) => {
      if (cache) {
        cache.__ag_trajectories_registry = reg;
        delete cache.__ag_trajectories_registry_miss_until;
        delete cache.__ag_trajectories_registry_miss_el;
      }
      return reg;
    };
    const skipSeed = Boolean(
      cache &&
      seedEl &&
      cache.__ag_trajectories_registry_miss_el === seedEl &&
      typeof cache.__ag_trajectories_registry_miss_until === 'number' &&
      now < cache.__ag_trajectories_registry_miss_until
    );
    if (seedEl && !skipSeed) {
      for (let f = fiberOf(seedEl), i = 0; f && i < 400; f = f.return, i++) {
        const reg = inspect(f);
        if (reg) return remember(reg);
      }
    }
    const skipRootBfs = Boolean(
      cache &&
      typeof cache.__ag_trajectories_registry_miss_until === 'number' &&
      now < cache.__ag_trajectories_registry_miss_until
    );
    if (!skipRootBfs && typeof document !== 'undefined') {
      const rootEl = document.getElementById('root');
      const seedFiber = fiberOf(rootEl);
      const root = seedFiber?.stateNode?.current || seedFiber;
      if (root) {
        const queue = [{ fiber: root, depth: 0 }];
        for (let i = 0; i < queue.length && i < 600; i++) {
          const { fiber, depth } = queue[i];
          const reg = inspect(fiber);
          if (reg) return remember(reg);
          if (depth >= 12) continue;
          for (let child = fiber.child; child; child = child.sibling) {
            queue.push({ fiber: child, depth: depth + 1 });
          }
        }
      }
    }
    if (cache) {
      cache.__ag_trajectories_registry_miss_until = now + 500;
      if (seedEl) cache.__ag_trajectories_registry_miss_el = seedEl;
    }
    return null;
  }

  function findLiveAgentStateProvider(expectedCid, scopeBox) {
    const cid = String(expectedCid || '').trim();
    const box =
      scopeBox ||
      (typeof document !== 'undefined'
        ? document.getElementById(SELECTORS.inputBoxId) || document.querySelector('[data-testid="model-selector-trigger"]')
        : null);
    if (cid) {
      const reg = findProbeTrajectoriesRegistry(box);
      if (reg) {
        try {
          const direct = reg.peek(cid);
          if (direct && typeof direct.getState === 'function') return direct;
          const nativeCid = extractNativeRemoteConversationId(cid);
          if (nativeCid) {
            const byNative = reg.peek(nativeCid);
            if (byNative && typeof byNative.getState === 'function') return byNative;
          }
          if (typeof reg.getAgentStates === 'function') {
            const states = reg.getAgentStates();
            const entries =
              states && typeof states.entries === 'function'
                ? Array.from(states.entries())
                : states && typeof states === 'object'
                ? Object.entries(states)
                : [];
            for (let i = 0; i < entries.length; i++) {
              const [key, rawEntry] = entries[i];
              const candidate =
                rawEntry && typeof rawEntry.getState === 'function'
                  ? rawEntry
                  : rawEntry && rawEntry.provider && typeof rawEntry.provider.getState === 'function'
                  ? rawEntry.provider
                  : null;
              if (!candidate) continue;
              if (key && isSameConversationId(cid, key)) return candidate;
              try {
                const stCid = String(candidate.getState()?.conversationId || '').trim();
                if (stCid && isSameConversationId(cid, stCid)) return candidate;
              } catch {}
            }
          }
        } catch {}
      }
    }
    if (box) {
      if (cid && typeof box.closest === 'function') {
        try {
          const convView = box.closest('[data-testid="conversation-view"]');
          const viewCid = convView
            ? String(convView.getAttribute('data-cascade-id') || convView.getAttribute('data-quotable-pane-cascade-id') || '').trim()
            : '';
          if (viewCid && !isSameConversationId(cid, viewCid)) {
            return null;
          }
        } catch {}
      }
      const fk = Object.keys(box).find(
        (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
      );
      let cur = fk ? box[fk] : null;
      for (let i = 0; i < 120 && cur; i++, cur = cur.return) {
        const val = cur.memoizedProps && cur.memoizedProps.value;
        if (!val || typeof val !== 'object') continue;
        const asp =
          (val.cascadeContext && val.cascadeContext.state && val.cascadeContext.state.agentStateProvider) ||
          val.agentStateProvider;
        if (asp && typeof asp.getState === 'function') {
          try {
            const st = asp.getState();
            const providerCid = String(st?.conversationId || '').trim();
            if (!cid || !providerCid || isSameConversationId(cid, providerCid)) {
              return asp;
            }
          } catch {}
        }
      }
    }
    return null;
  }

  function readLiveContextWindowUsage(expectedCid, scopeBox, scopeContainer) {
    try {
      const isSideDraft = Boolean(
        !expectedCid &&
          scopeContainer &&
          scopeContainer.getAttribute &&
          scopeContainer.getAttribute('data-testid') === 'side-question-tab-content'
      );
      if (isSideDraft) return null;
      const asp = findLiveAgentStateProvider(expectedCid, scopeBox);
      if (!asp || typeof asp.getState !== 'function') return null;
      const aspState = asp.getState();
      if (!aspState) return null;
      const providerCid = String(aspState.conversationId || '').trim();
      if (expectedCid && providerCid && !isSameConversationId(expectedCid, providerCid)) {
        return null;
      }
      return parseLiveContextWindowUsage(aspState);
    } catch {
      return null;
    }
  }

  function readLiveCascadeRuntimeState(expectedCid, scopeBox, scopeContainer) {
    try {
      const box =
        scopeBox ||
        document.getElementById(SELECTORS.inputBoxId) ||
        document.querySelector('[data-testid="model-selector-trigger"]');
      const queryRoot = scopeContainer && scopeContainer.querySelectorAll ? scopeContainer : document;
      const isSideDraft = Boolean(
        !expectedCid &&
          scopeContainer &&
          scopeContainer.getAttribute &&
          scopeContainer.getAttribute('data-testid') === 'side-question-tab-content'
      );

      let aspState = null;
      const reduxStore = findProbeReduxStore(box);
      if (!isSideDraft) {
        const asp = findLiveAgentStateProvider(expectedCid, box);
        if (asp && typeof asp.getState === 'function') {
          aspState = asp.getState();
        }
      }

      const loadingText = selectBestLoadingText(
        Array.from(queryRoot.querySelectorAll('[data-testid="agent-loading"]')).map(
          (el) => el.innerText || el.textContent || ''
        )
      );
      const stopScope = box || document.getElementById(SELECTORS.inputBoxId);
      const stopBtnSelector =
        '[data-testid="input-cancel-button"], [data-testid="side-question-tab-stop"], [data-tooltip-id="input-send-button-cancel-tooltip"], [aria-label^="Cancel ("], [aria-label^="取消生成"], [aria-label^="取消 ("]';
      const stopBtnActive = Boolean(
        (stopScope && stopScope.querySelector(stopBtnSelector)) ||
          (queryRoot &&
            queryRoot !== stopScope &&
            queryRoot !== document &&
            queryRoot.querySelector('[data-testid="side-question-tab-stop"]'))
      );

      if (!aspState) {
        return {
          hasProvider: false,
          matched: !expectedCid,
          loadingText,
          stopBtnActive,
          activeBgTaskCount: 0,
          hasActiveBackgroundTasks: false,
          hasRunningSubagents: false,
          hasBackgroundWork: false,
          contextWindowUsage: null
        };
      }

      const providerCid = String(aspState.conversationId || '').trim();
      const matched = !expectedCid || !providerCid || isSameConversationId(expectedCid, providerCid);
      if (!matched) {
        return {
          hasProvider: true,
          matched: false,
          cid: providerCid,
          loadingText: '',
          stopBtnActive: false,
          activeBgTaskCount: 0,
          hasActiveBackgroundTasks: false,
          hasRunningSubagents: false,
          hasBackgroundWork: false,
          contextWindowUsage: null
        };
      }

      const liveContextUsage = parseLiveContextWindowUsage(aspState);

      const execStatus = aspState.executionStatus && aspState.executionStatus.status;
      const execCase = execStatus && execStatus.case ? String(execStatus.case) : '';
      const execVal = execStatus && execStatus.value;
      const retryTs = execVal && execVal.retryAt;
      let retryAtMs = 0;
      if (retryTs && typeof retryTs.seconds !== 'undefined') {
        retryAtMs = Number(retryTs.seconds) * 1000 + Math.floor(Number(retryTs.nanos || 0) / 1e6);
      }

      const traj = aspState.trajectorySlice;
      const rawErr = traj && traj.lastStepError;
      const lastStepType = traj ? Number(traj.lastStepType || 0) : 0;
      const errSuperseded = isSupersededStepError({
        lastStepType,
        stepsTail: traj && Array.isArray(traj.stepsInSlice) ? traj.stepsInSlice.slice(-4) : [],
        totalStepsLen: traj && typeof traj.totalStepsLength === 'number' ? traj.totalStepsLength : 0,
        errorId: rawErr && rawErr.errorId ? rawErr.errorId : ''
      });
      let lastStepErrorMsg = '';
      if (rawErr && !rawErr.isBenign && !errSuperseded) {
        lastStepErrorMsg = String(
          rawErr.shortError || rawErr.userErrorMessage || rawErr.modelErrorMessage || rawErr.fullError || ''
        ).trim();
      }

      const aspStatus = Number(aspState.status || 0);
      const execLoopStatus = Number(aspState.executorLoopStatus || 0);
      const effRunStatus =
        aspState.executorLoopStatus !== undefined && execLoopStatus !== 0 ? execLoopStatus : aspStatus;
      const aspBgCount = countActiveNonDaemonBackgroundTasks(aspState);
      let reduxBgCount = 0;
      let reduxNotFullyIdle = false;
      const pendingAgentMessageCount = countActivePendingAgentMessages(aspState);
      let hasRunningSubagents = false;
      if (reduxStore && typeof reduxStore.getState === 'function' && (expectedCid || providerCid)) {
        try {
          const rs = reduxStore.getState();
          const ts = rs && rs.trajectorySummaries;
          const summaryKey =
            expectedCid && ts && ts.summaries && ts.summaries[expectedCid] ? expectedCid : providerCid;
          const sum = ts && ts.summaries && summaryKey ? ts.summaries[summaryKey] : null;
          if (!sum?.killed) {
            reduxNotFullyIdle = sum?.notFullyIdle === true || Boolean(summaryKey && ts?.indexes?.active?.[summaryKey]);
            if (reduxNotFullyIdle) {
              reduxBgCount = Number(sum?.backgroundTaskCount || 0);
              if (!(reduxBgCount > 0)) reduxBgCount = 0;
            }
            const activeSubs = summaryKey ? ts?.indexes?.activeSubagentsByParent?.[summaryKey] : null;
            hasRunningSubagents = sum?.hasRunningSubagents === true || sum?.hasActiveChildren === true ||
              Boolean(activeSubs && typeof activeSubs === 'object' && Object.keys(activeSubs).length > 0);
          }
        } catch {}
      }
      const activeBgTaskCount = Math.max(aspBgCount, reduxBgCount);
      const hasActiveBackgroundTasks = activeBgTaskCount > 0 || pendingAgentMessageCount > 0 || reduxNotFullyIdle;
      const hasBackgroundWork = Boolean(hasActiveBackgroundTasks || hasRunningSubagents);

      return {
        hasProvider: true,
        matched: true,
        cid: providerCid,
        aspStatus,
        execLoopStatus,
        effRunStatus,
        fullyIdle: aspState.fullyIdle !== false,
        activeBgTaskCount,
        hasActiveBackgroundTasks,
        hasRunningSubagents,
        hasBackgroundWork,
        hasTrajectory: Boolean(traj),
        execCase,
        execAttempt: execVal && typeof execVal.attempt === 'number' ? execVal.attempt : 0,
        execMaxAttempts: execVal && typeof execVal.maxAttempts === 'number' ? execVal.maxAttempts : 0,
        execRetryAtMs: retryAtMs,
        execInitText: execCase === 'initialization' && typeof execVal === 'string' ? execVal : '',
        lastStepType,
        lastStepErrorMsg,
        loadingText,
        stopBtnActive,
        contextWindowUsage: liveContextUsage
      };
    } catch {
      return { hasProvider: false, matched: false, loadingText: '', stopBtnActive: false, contextWindowUsage: null };
    }
  }

  function readActiveStreamProgressLen(scopeContainer) {
    try {
      const root = scopeContainer && scopeContainer.querySelectorAll ? scopeContainer : document;
      const nodes = root.querySelectorAll('[data-markdown-root], .prose');
      if (!nodes.length) return 0;
      const lastNode = nodes[nodes.length - 1];
      const txtLen = lastNode && lastNode.textContent ? lastNode.textContent.length : 0;
      return nodes.length * 100000 + txtLen;
    } catch {
      return 0;
    }
  }
