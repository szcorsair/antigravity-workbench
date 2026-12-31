/**
 * Part 70: Claude Code-style Prompt Suggestions (Ghost Text + Tab/RightArrow Accept)
 */
  function cleanupPromptSuggestionsDom() {
    try {
      document.querySelectorAll('.ag-prompt-ghost-overlay, .ag-prompt-manual-btn').forEach((el) => {
        if (el.parentElement) el.parentElement.removeAttribute('data-ag-has-suggestion');
        el.remove();
      });
      document.querySelectorAll('[data-ag-has-suggestion]').forEach((el) => {
        el.removeAttribute('data-ag-has-suggestion');
      });
      const alertEl = document.getElementById('ag-prompt-model-alert');
      if (alertEl) alertEl.remove();
    } catch {}
    try {
      delete window.__ag_on_prompt_suggestion;
      delete window.__ag_on_prompt_model_invalid;
    } catch {
      window.__ag_on_prompt_suggestion = null;
      window.__ag_on_prompt_model_invalid = null;
    }
  }

  function mountPromptSuggestions() {
    cleanupPromptSuggestionsDom();
    if (IS_SWARM_PLUGIN_FRAME || !ENABLED || !MODULES.promptSuggestions) return;
    if (!document.body) return;
    (function initPromptSuggestions() {
      const OVERLAY_CLASS = 'ag-prompt-ghost-overlay';
      const MANUAL_BTN_CLASS = 'ag-prompt-manual-btn';
      const HAS_SUGGESTION_ATTR = 'data-ag-has-suggestion';
      const CANCEL_BTN_SELECTOR =
        '[data-testid="input-cancel-button"], [data-testid="side-question-tab-stop"], [data-tooltip-id="input-send-button-cancel-tooltip"], [aria-label^="Cancel ("], [aria-label^="取消生成"]';
      const SIDE_CONTAINER_SELECTOR = '[data-testid="side-question-tab-content"]';
      const SIDE_COMPOSER_SELECTOR = '[data-testid="side-question-tab-composer"]';
      const SUBAGENT_CONTAINER_SELECTOR = '[data-media-drop-scope="subpane"]';
      const SUBAGENT_COMPOSER_SELECTOR = '[data-testid="subagent-tab-composer"]';
      const SUBAGENT_CONV_SELECTOR = '[data-testid="subagent-tab-conversation"]';
      const CONV_VIEW_SELECTOR = '[data-testid="conversation-view"]';
      const USER_MSG_SELECTOR = '[data-testid="user-message-content"], .agy-user-bubble';
      const SLASH_CMD_PILL_SELECTOR = '[data-uri^="slashCommand:"], [data-uri^="slashCommand;"]';
      const COMPACT_CMD_RE = /^(?:\/compact(?:\s|$)|\[\/?compact\]\(slashCommand[;:][^)]*\))/i;
      const MAX_DISMISSED_CACHE = 64;
      const MAX_SCOPE_SUGGESTION_CACHE = 32;
      const ASSISTANT_MAX_CHARS = 3200;
      const ASSISTANT_HEAD_CHARS = 1000;
      const ASSISTANT_TAIL_CHARS = 2150;
      const INFLIGHT_TIMEOUT_MS = 90000;
      const RETRY_BACKOFF_MS = 2500;
      const MANUAL_FEEDBACK_MS = 2600;
      const CASCADE_PLACEHOLDER_RE =
        /^(?:conversation|new|draft|empty|none|null|undefined|unknown|placeholder|default|pending)$/i;
      const CASCADE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const CASCADE_ID_RE = /^[0-9a-zA-Z_-]{8,128}$/;
      const RC_CASCADE_ID_RE = /^rc~[a-zA-Z0-9._:-]+~[a-zA-Z0-9._~:-]+$/;

      let disposed = false;
      const MODEL_ALERT_ID = 'ag-prompt-model-alert';
      let pausedInvalidModel = '';

      function removeInvalidModelAlert() {
        const el = document.getElementById(MODEL_ALERT_ID);
        if (el) el.remove();
      }

      function showInvalidModelAlert(modelId) {
        const badModel = String(modelId || '').trim();
        if (!badModel || !document.body) return;
        pausedInvalidModel = badModel;
        if (window.__ag_dismissed_invalid_prompt_model === badModel) return;
        let box = document.getElementById(MODEL_ALERT_ID);
        if (box && box.getAttribute('data-model') === badModel) return;
        if (box) box.remove();

        const isZh = isOfficialChineseUi();
        box = document.createElement('div');
        box.id = MODEL_ALERT_ID;
        box.className = 'ag-prompt-model-alert notranslate';
        box.setAttribute('role', 'status');
        box.setAttribute('data-model', badModel);

        const title = document.createElement('div');
        title.className = 'ag-prompt-model-alert-title';
        title.textContent = isZh ? '提示词预测模型已下架' : 'Prompt suggestion model unavailable';

        const desc = document.createElement('div');
        desc.className = 'ag-prompt-model-alert-desc';
        desc.textContent = isZh
          ? `当前配置的模型「${badModel}」在新版本中已不可用，已暂停预测。请前往设置手动重新选择。`
          : `Model "${badModel}" is no longer available in this version. Suggestions are paused until you select another model in Settings.`;

        const actions = document.createElement('div');
        actions.className = 'ag-prompt-model-alert-actions';

        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'ag-prompt-model-alert-btn ag-prompt-model-alert-btn-primary';
        openBtn.textContent = isZh ? '前往设置修改' : 'Open Settings';
        openBtn.addEventListener('click', () => {
          removeInvalidModelAlert();
          if (typeof window.__ag_open_codex_settings_tab === 'function') {
            window.__ag_open_codex_settings_tab();
          } else {
            window.__ag_settings_tab_open = true;
            const btn = document.querySelector('[data-testid="settings-button"]');
            if (btn && typeof btn.click === 'function') btn.click();
          }
        });

        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'ag-prompt-model-alert-btn';
        dismissBtn.textContent = isZh ? '稍后处理' : 'Dismiss';
        dismissBtn.addEventListener('click', () => {
          window.__ag_dismissed_invalid_prompt_model = badModel;
          removeInvalidModelAlert();
        });

        actions.appendChild(openBtn);
        actions.appendChild(dismissBtn);
        box.appendChild(title);
        box.appendChild(desc);
        box.appendChild(actions);
        document.body.appendChild(box);
      }
      let reqSeq = 0;
      let isComposing = false;
      let isAccepting = false;
      let scanTimer = null;
      let fastReconcileRafId = null;
      const paneStates = new Map();
      const scopeSuggestionCache = new Map();
      const dismissedFingerprints = new Set();
      const createdOverlays = new Set();
      const createdManualBtns = new Set();
      const pendingRafs = new Set();

      function isValidCascadeId(raw) {
        const s = String(raw || '').trim();
        if (!s || s.length > 200 || s.includes('..') || CASCADE_PLACEHOLDER_RE.test(s)) return false;
        return CASCADE_UUID_RE.test(s) || CASCADE_ID_RE.test(s) || RC_CASCADE_ID_RE.test(s);
      }

      function extractNativeRemoteCascadeId(cid) {
        const s = String(cid || '').trim();
        if (!s.startsWith('rc~')) return '';
        const idx = s.indexOf('~', 3);
        if (idx <= 3) return '';
        const rest = s.slice(idx + 1);
        return rest && !rest.startsWith('rc~') ? rest : '';
      }

      function isSameCascadeId(expectedCid, candidateCid) {
        const a = String(expectedCid || '').trim();
        const b = String(candidateCid || '').trim();
        if (!a || !b) return true;
        if (a === b || a.toLowerCase() === b.toLowerCase()) return true;
        const natA = extractNativeRemoteCascadeId(a);
        const natB = extractNativeRemoteCascadeId(b);
        if (natA && (natA === b || natA.toLowerCase() === b.toLowerCase())) return true;
        if (natB && (natB === a || natB.toLowerCase() === a.toLowerCase())) return true;
        return false;
      }

      function isSamePaneScopeKey(scopeA, scopeB) {
        if (!scopeA || !scopeB) return false;
        if (scopeA === scopeB) return true;
        const mA = String(scopeA).match(/^([a-z]+)\|cid:(.+)$/);
        const mB = String(scopeB).match(/^([a-z]+)\|cid:(.+)$/);
        if (!mA || !mB || mA[1] !== mB[1]) return false;
        return isSameCascadeId(mA[2], mB[2]);
      }

      function preferQualifiedScopeKey(scopeA, scopeB) {
        if (!scopeA) return scopeB || '';
        if (!scopeB) return scopeA;
        if (!isSamePaneScopeKey(scopeA, scopeB)) return scopeB;
        if (String(scopeA).includes('|cid:rc~') && !String(scopeB).includes('|cid:rc~')) return scopeA;
        return scopeB;
      }

      function upgradeRemoteCascadeId(kind, editor, cascadeId, routeCid = '') {
        let cid = String(cascadeId || '').trim();
        if (!cid || cid.startsWith('rc~')) return cid;
        if (routeCid && routeCid.startsWith('rc~') && isSameCascadeId(cid, routeCid)) {
          return routeCid;
        }
        const prevSt = editor ? paneStates.get(editor) : null;
        const prefix = `${kind}|cid:`;
        if (prevSt && prevSt.scopeKey && prevSt.scopeKey.startsWith(prefix + 'rc~')) {
          const prevCid = prevSt.scopeKey.slice(prefix.length);
          if (isValidCascadeId(prevCid) && isSameCascadeId(cid, prevCid)) {
            return prevCid;
          }
        }
        return cid;
      }

      function markDismissed(fp) {
        if (!fp) return;
        dismissedFingerprints.delete(fp);
        dismissedFingerprints.add(fp);
        if (dismissedFingerprints.size > MAX_DISMISSED_CACHE) {
          const oldest = dismissedFingerprints.values().next().value;
          dismissedFingerprints.delete(oldest);
        }
      }

      function rememberScopeSuggestion(scopeKey, fingerprint, suggestion) {
        if (!scopeKey || !fingerprint || !suggestion) return;
        scopeSuggestionCache.delete(scopeKey);
        scopeSuggestionCache.set(scopeKey, { fingerprint, suggestion });
        if (scopeSuggestionCache.size > MAX_SCOPE_SUGGESTION_CACHE) {
          const oldest = scopeSuggestionCache.keys().next().value;
          scopeSuggestionCache.delete(oldest);
        }
      }

      function forgetScopeSuggestion(scopeKey) {
        if (!scopeKey) return;
        scopeSuggestionCache.delete(scopeKey);
      }

      function truncateHeadTailText(text, maxChars, headChars, tailChars) {
        if (!text || text.length <= maxChars) return text;
        let headEnd = headChars;
        const lastHeadCode = text.charCodeAt(headEnd - 1);
        if (lastHeadCode >= 0xd800 && lastHeadCode <= 0xdbff) {
          headEnd -= 1;
        }
        let tailStart = text.length - tailChars;
        const firstTailCode = text.charCodeAt(tailStart);
        if (firstTailCode >= 0xdc00 && firstTailCode <= 0xdfff) {
          tailStart += 1;
        }
        return `${text.slice(0, headEnd)}\n...\n${text.slice(tailStart)}`;
      }

      function truncateAssistantText(text) {
        return truncateHeadTailText(text, ASSISTANT_MAX_CHARS, ASSISTANT_HEAD_CHARS, ASSISTANT_TAIL_CHARS);
      }

      function createPaneState(scopeKey) {
        return {
          scopeKey: scopeKey || '',
          currentSuggestion: '',
          currentFingerprint: '',
          inflightFingerprint: '',
          inflightReqId: '',
          inflightManual: false,
          inflightTimer: null,
          retryFingerprint: '',
          retryAfterMs: 0,
          retryCount: 0,
          retryTimer: null,
          manualFeedbackText: '',
          manualFeedbackTimer: null,
          wasGenerating: false
        };
      }

      function getOrCreatePaneState(pane) {
        let state = paneStates.get(pane.editor);
        if (!state) {
          state = createPaneState(pane.scopeKey);
          paneStates.set(pane.editor, state);
        }
        return state;
      }

      function clearInflightState(state) {
        if (!state) return;
        if (state.inflightTimer) {
          clearTimeout(state.inflightTimer);
          state.inflightTimer = null;
        }
        state.inflightReqId = '';
        state.inflightFingerprint = '';
        state.inflightManual = false;
      }

      function clearManualFeedback(state) {
        if (!state) return;
        if (state.manualFeedbackTimer) {
          clearTimeout(state.manualFeedbackTimer);
          state.manualFeedbackTimer = null;
        }
        state.manualFeedbackText = '';
      }

      function setManualFeedback(state, text) {
        if (!state || disposed) return;
        clearManualFeedback(state);
        state.manualFeedbackText = String(text || '');
        if (!state.manualFeedbackText) return;
        state.manualFeedbackTimer = setTimeout(() => {
          state.manualFeedbackTimer = null;
          state.manualFeedbackText = '';
          if (!disposed) syncOverlays();
        }, MANUAL_FEEDBACK_MS);
      }

      function clearRetryState(state) {
        if (!state) return;
        if (state.retryTimer) {
          clearTimeout(state.retryTimer);
          state.retryTimer = null;
        }
        state.retryFingerprint = '';
        state.retryAfterMs = 0;
        state.retryCount = 0;
      }

      function scheduleRetryAfterBackoff(state, fp, delayMs = RETRY_BACKOFF_MS) {
        if (!state || !fp || disposed) return;
        const nextCount = state.retryFingerprint === fp ? state.retryCount + 1 : 1;
        if (state.retryTimer) {
          clearTimeout(state.retryTimer);
          state.retryTimer = null;
        }
        state.retryFingerprint = fp;
        state.retryCount = nextCount;
        state.retryAfterMs = Date.now() + delayMs;
        // Automatically retry once after backoff for transient drops/warmup; subsequent retries wait for organic ticks
        if (nextCount <= 1) {
          state.retryTimer = setTimeout(() => {
            state.retryTimer = null;
            if (state.retryFingerprint === fp) {
              state.retryAfterMs = 0;
            }
            if (!disposed) tick();
          }, delayMs);
        }
      }

      function clearPaneState(state, { clearInflight = true } = {}) {
        if (!state) return;
        state.currentSuggestion = '';
        state.currentFingerprint = '';
        clearRetryState(state);
        clearManualFeedback(state);
        if (clearInflight) {
          clearInflightState(state);
        }
      }

      function prunePaneStates(panes) {
        const activeEditors = new Set();
        for (let i = 0; i < panes.length; i++) {
          activeEditors.add(panes[i].editor);
        }
        for (const editor of Array.from(paneStates.keys())) {
          if (!activeEditors.has(editor)) {
            const st = paneStates.get(editor);
            clearInflightState(st);
            clearRetryState(st);
            clearManualFeedback(st);
            paneStates.delete(editor);
          }
        }
      }

      function hasVisibleOverlay() {
        for (const ov of createdOverlays) {
          if (ov && !ov.hidden) return true;
        }
        return false;
      }

      function paneHasRenderableSuggestion(state) {
        return Boolean(
          state &&
            state.currentSuggestion &&
            state.currentFingerprint &&
            !dismissedFingerprints.has(state.currentFingerprint)
        );
      }

      function paneNeedsFastReconcile(state) {
        return Boolean(state && (state.inflightReqId || paneHasRenderableSuggestion(state)));
      }

      function hasAnyRenderableSuggestion() {
        if (hasVisibleOverlay()) return true;
        for (const state of paneStates.values()) {
          if (paneHasRenderableSuggestion(state)) return true;
        }
        return false;
      }

      function needsFastReconcile() {
        if (hasVisibleOverlay()) return true;
        for (const state of paneStates.values()) {
          if (paneNeedsFastReconcile(state)) return true;
        }
        return false;
      }

      function isElementHidden(el) {
        if (!el) return false;
        try {
          if (el.closest && el.closest('[hidden]')) return true;
          if (typeof getComputedStyle === 'function') {
            const cs = getComputedStyle(el);
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
          }
        } catch {}
        return false;
      }

      function isVisibleNode(el) {
        if (!el || isElementHidden(el)) return false;
        try {
          const rect = el.getBoundingClientRect();
          return rect.height > 0;
        } catch {
          return false;
        }
      }

      function getNodeText(el) {
        if (!el) return '';
        const raw = el.innerText !== undefined && el.innerText !== null ? el.innerText : el.textContent || '';
        return String(raw).trim();
      }

      function isRedundantOuterUserBubble(el) {
        if (!el || !el.querySelector) return false;
        if (el.getAttribute && el.getAttribute('data-testid') === 'user-message-content') return false;
        return Boolean(el.querySelector('[data-testid="user-message-content"]'));
      }

      function extractLeadingSlashPillName(el, rawText) {
        if (!el || !el.querySelector) return '';
        const text = rawText !== undefined ? rawText : getNodeText(el);
        if (!text) return '';
        const pill = el.querySelector(SLASH_CMD_PILL_SELECTOR);
        if (pill && pill.getAttribute) {
          const uri = String(pill.getAttribute('data-uri') || '').trim();
          const m = uri.match(/^slashCommand[:;]([^?#&\s]+)/i);
          if (m && m[1]) {
            let cmd = m[1];
            try {
              cmd = decodeURIComponent(cmd);
            } catch {}
            const lowerText = text.toLowerCase();
            const lowerCmd = cmd.toLowerCase();
            if (lowerText.startsWith('/' + lowerCmd) || lowerText.startsWith('@' + lowerCmd)) {
              const nextCh = text.charAt(lowerCmd.length + 1);
              if (!nextCh || /\s/.test(nextCh)) return cmd;
            }
            if (lowerText.startsWith(lowerCmd)) {
              const nextCh = text.charAt(lowerCmd.length);
              if (!nextCh || /\s/.test(nextCh)) return cmd;
            }
          }
        }
        if (/^compact(?:\s|$)/i.test(text) && el.querySelector('svg[data-symbol-name="collapse_all"]')) {
          return 'compact';
        }
        return '';
      }

      function getUserMessageText(el) {
        const text = getNodeText(el);
        if (!text) return '';
        const pillCmd = extractLeadingSlashPillName(el, text);
        if (pillCmd && !text.startsWith('/') && !text.startsWith('@')) {
          return '/' + text;
        }
        return text;
      }

      function isCompactUserMessage(el, normalizedText) {
        const text = normalizedText !== undefined ? normalizedText : getUserMessageText(el);
        return Boolean(text && COMPACT_CMD_RE.test(text));
      }

      function hashText(str) {
        let h = 2166136261;
        for (let i = 0; i < str.length; i++) {
          h ^= str.charCodeAt(i);
          h = Math.imul(h, 16777619);
        }
        return (h >>> 0).toString(36);
      }

      function hasVisibleHomeGreeting() {
        try {
          const homeEl = document.querySelector('[data-testid="home-greeting"]');
          return Boolean(homeEl && !isElementHidden(homeEl));
        } catch {
          return false;
        }
      }

      function extractNodeFiberCascadeId(node, boundaryEl) {
        try {
          if (!node) return '';
          const fk = Object.keys(node).find(
            (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
          );
          let cur = fk ? node[fk] : null;
          for (let i = 0; i < 80 && cur; i++, cur = cur.return) {
            if (
              boundaryEl &&
              cur.stateNode &&
              cur.stateNode.nodeType === 1 &&
              cur.stateNode !== boundaryEl &&
              (!boundaryEl.contains || !boundaryEl.contains(cur.stateNode))
            ) {
              break;
            }
            const props = cur.memoizedProps;
            if (!props) continue;
            const val = props.value;
            const asp =
              val &&
              ((val.cascadeContext && val.cascadeContext.state && val.cascadeContext.state.agentStateProvider) ||
                val.agentStateProvider);
            if (asp && typeof asp.getState === 'function') {
              const st = asp.getState();
              const cid = st && st.conversationId ? String(st.conversationId).trim() : '';
              if (isValidCascadeId(cid)) return cid;
            }
            const directCid = props.cascadeId || props.conversationId;
            if (typeof directCid === 'string' && isValidCascadeId(directCid)) {
              return directCid.trim();
            }
          }
        } catch {}
        return '';
      }

      function extractRouteCascadeId() {
        try {
          const pathStr = String((window.location && window.location.pathname) || '');
          const mRoute = pathStr.match(/\/c\/([^/?#]+)/i);
          if (mRoute && mRoute[1]) {
            const routeCid = decodeURIComponent(mRoute[1]).trim();
            if (isValidCascadeId(routeCid)) return routeCid;
          }
          const mainViews = Array.from(document.querySelectorAll(CONV_VIEW_SELECTOR)).filter(
            (el) => !isElementHidden(el)
          );
          if (mainViews.length === 1) {
            const viewCid = String(
              mainViews[0].getAttribute('data-cascade-id') ||
                mainViews[0].getAttribute('data-quotable-pane-cascade-id') ||
                ''
            ).trim();
            if (isValidCascadeId(viewCid)) return viewCid;
          }
          if (!hasVisibleHomeGreeting()) {
            const selRow = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
            const selCid = selRow ? String(selRow.getAttribute('data-cascade-id') || '').trim() : '';
            if (isValidCascadeId(selCid)) return selCid;
          }
        } catch {}
        return '';
      }

      function extractMainPaneCascadeId(editor, convView, cidHolder, allowGlobalFallback) {
        try {
          if (convView) {
            const attrCid = String(
              convView.getAttribute('data-cascade-id') ||
                convView.getAttribute('data-quotable-pane-cascade-id') ||
                ''
            ).trim();
            if (isValidCascadeId(attrCid)) return attrCid;
          }
          if (cidHolder) {
            const holderCid = String(
              cidHolder.getAttribute('data-cascade-id') ||
                cidHolder.getAttribute('data-quotable-pane-cascade-id') ||
                ''
            ).trim();
            if (isValidCascadeId(holderCid)) return holderCid;
          }
          const nearCid =
            editor && editor.closest ? editor.closest('[data-cascade-id], [data-quotable-pane-cascade-id]') : null;
          if (
            nearCid &&
            (!nearCid.closest ||
              (!nearCid.closest(SIDE_CONTAINER_SELECTOR) &&
                !nearCid.closest(SUBAGENT_COMPOSER_SELECTOR) &&
                !nearCid.closest(SUBAGENT_CONV_SELECTOR) &&
                !nearCid.closest(SUBAGENT_CONTAINER_SELECTOR)))
          ) {
            const nearVal = String(
              nearCid.getAttribute('data-cascade-id') ||
                nearCid.getAttribute('data-quotable-pane-cascade-id') ||
                ''
            ).trim();
            if (isValidCascadeId(nearVal)) return nearVal;
          }
          const inputBox =
            editor && editor.closest ? editor.closest('[id="antigravity.agentSidePanelInputBox"]') : null;
          const fiberCid =
            extractNodeFiberCascadeId(editor, null) ||
            extractNodeFiberCascadeId(inputBox, null) ||
            extractNodeFiberCascadeId(convView, null);
          if (isValidCascadeId(fiberCid)) return fiberCid;
        } catch {}
        return allowGlobalFallback ? extractRouteCascadeId() : '';
      }

      function extractSidePaneCascadeId(sideContent, editor) {
        try {
          const convEl = sideContent ? sideContent.querySelector('[data-testid="side-question-tab-conversation"]') : null;
          if (sideContent) {
            const attrCid = convEl ? String(convEl.getAttribute('data-cascade-id') || '').trim() : '';
            if (isValidCascadeId(attrCid)) return attrCid;
            const selfCid = String(sideContent.getAttribute('data-cascade-id') || '').trim();
            if (isValidCascadeId(selfCid)) return selfCid;
          }
          const holder =
            editor && editor.closest ? editor.closest('[data-cascade-id], [data-quotable-pane-cascade-id]') : null;
          if (holder && (!sideContent || sideContent.contains(holder))) {
            const holderCid = String(
              holder.getAttribute('data-cascade-id') ||
                holder.getAttribute('data-quotable-pane-cascade-id') ||
                ''
            ).trim();
            if (isValidCascadeId(holderCid)) return holderCid;
          }
          if (!sideContent || !sideContent.querySelector('[data-testid="side-question-tab-empty"]')) {
            const fiberCid =
              extractNodeFiberCascadeId(convEl, sideContent) ||
              extractNodeFiberCascadeId(editor, sideContent) ||
              extractNodeFiberCascadeId(sideContent, sideContent);
            if (isValidCascadeId(fiberCid)) return fiberCid;
          }
        } catch {}
        return '';
      }

      function extractSubagentPaneCascadeId(subpane, editor) {
        try {
          const convEl = subpane ? subpane.querySelector(SUBAGENT_CONV_SELECTOR) : null;
          if (subpane) {
            const attrCid = convEl ? String(convEl.getAttribute('data-cascade-id') || '').trim() : '';
            if (isValidCascadeId(attrCid)) return attrCid;
            const selfCid = String(subpane.getAttribute('data-cascade-id') || '').trim();
            if (isValidCascadeId(selfCid)) return selfCid;
          }
          const holder =
            editor && editor.closest ? editor.closest('[data-cascade-id], [data-quotable-pane-cascade-id]') : null;
          if (holder && (!subpane || subpane.contains(holder))) {
            const holderCid = String(
              holder.getAttribute('data-cascade-id') ||
                holder.getAttribute('data-quotable-pane-cascade-id') ||
                ''
            ).trim();
            if (isValidCascadeId(holderCid)) return holderCid;
          }
          const fiberCid =
            extractNodeFiberCascadeId(convEl, subpane) ||
            extractNodeFiberCascadeId(editor, subpane) ||
            extractNodeFiberCascadeId(subpane, subpane);
          if (isValidCascadeId(fiberCid)) return fiberCid;
        } catch {}
        return '';
      }

      function buildPaneScopeKey(kind, cascadeId, fallbackIndex) {
        if (cascadeId) {
          return `${kind}|cid:${cascadeId}`;
        }
        const pathStr = String((window.location && window.location.pathname) || '');
        const searchStr = String((window.location && window.location.search) || '');
        const titleStr = String(document.title || '');
        return `${kind}|idx:${fallbackIndex}|${pathStr}|${searchStr}|${titleStr}`;
      }

      function discoverPanes() {
        const rawEditors = Array.from(document.querySelectorAll('[data-lexical-editor="true"]')).filter((ed) => {
          if (isElementHidden(ed)) return false;
          try {
            const rect = ed.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          } catch {
            return false;
          }
        });

        const mainEntries = [];
        const sideEntries = [];
        const subagentEntries = [];

        for (let i = 0; i < rawEditors.length; i++) {
          const editor = rawEditors[i];
          const sideContent = editor.closest ? editor.closest(SIDE_CONTAINER_SELECTOR) : null;
          const sideComposer = editor.closest ? editor.closest(SIDE_COMPOSER_SELECTOR) : null;
          const subagentComposer =
            !sideContent && !sideComposer && editor.closest ? editor.closest(SUBAGENT_COMPOSER_SELECTOR) : null;
          if (sideContent || sideComposer) {
            const container = sideContent || (sideComposer ? sideComposer.parentElement : null);
            if (container && isElementHidden(container)) continue;
            sideEntries.push({ editor, sideContent, container });
          } else if (subagentComposer) {
            const subpane =
              (subagentComposer.closest ? subagentComposer.closest(SUBAGENT_CONTAINER_SELECTOR) : null) ||
              subagentComposer.parentElement ||
              null;
            if (subpane && isElementHidden(subpane)) continue;
            subagentEntries.push({ editor, subpane, container: subpane });
          } else {
            const convView = editor.closest ? editor.closest(CONV_VIEW_SELECTOR) : null;
            const cidHolder =
              !convView && editor.closest
                ? editor.closest('[data-cascade-id], [data-quotable-pane-cascade-id]')
                : null;
            const safeCidHolder =
              cidHolder &&
              (!cidHolder.closest ||
                (!cidHolder.closest(SIDE_CONTAINER_SELECTOR) &&
                  !cidHolder.closest(SUBAGENT_COMPOSER_SELECTOR) &&
                  !cidHolder.closest(SUBAGENT_CONV_SELECTOR) &&
                  !cidHolder.closest(SUBAGENT_CONTAINER_SELECTOR)))
                ? cidHolder
                : null;
            const container = convView || safeCidHolder || null;
            if (container && isElementHidden(container)) continue;
            mainEntries.push({ editor, convView, cidHolder: safeCidHolder, container });
          }
        }

        const allowRouteFallback = mainEntries.length === 1;
        const routeCascadeId = allowRouteFallback ? extractRouteCascadeId() : '';
        const panes = [];

        for (let i = 0; i < mainEntries.length; i++) {
          const entry = mainEntries[i];
          const container = entry.container || (mainEntries.length === 1 ? document : null);
          const rawCascadeId = extractMainPaneCascadeId(
            entry.editor,
            entry.convView,
            entry.cidHolder,
            allowRouteFallback
          );
          const cascadeId = upgradeRemoteCascadeId('main', entry.editor, rawCascadeId, routeCascadeId);
          const scopeKey = buildPaneScopeKey('main', cascadeId, i);
          panes.push({
            kind: 'main',
            paneSlot: `main:${i}`,
            editor: entry.editor,
            container,
            cascadeId,
            scopeKey,
            conversationId: cascadeId || `main:${hashText(scopeKey)}`,
            generating: undefined,
            turn: undefined
          });
        }

        for (let i = 0; i < sideEntries.length; i++) {
          const entry = sideEntries[i];
          const rawCascadeId = extractSidePaneCascadeId(entry.sideContent, entry.editor);
          const cascadeId = upgradeRemoteCascadeId('side', entry.editor, rawCascadeId);
          const scopeKey = buildPaneScopeKey('side', cascadeId, i);
          panes.push({
            kind: 'side',
            paneSlot: `side:${i}`,
            editor: entry.editor,
            container: entry.container,
            cascadeId,
            scopeKey,
            conversationId: cascadeId || `side:${hashText(scopeKey)}`,
            generating: undefined,
            turn: undefined
          });
        }

        for (let i = 0; i < subagentEntries.length; i++) {
          const entry = subagentEntries[i];
          const rawCascadeId = extractSubagentPaneCascadeId(entry.subpane, entry.editor);
          const cascadeId = upgradeRemoteCascadeId('subagent', entry.editor, rawCascadeId);
          const scopeKey = buildPaneScopeKey('subagent', cascadeId, i);
          panes.push({
            kind: 'subagent',
            paneSlot: `subagent:${i}`,
            editor: entry.editor,
            container: entry.container,
            cascadeId,
            scopeKey,
            conversationId: cascadeId || `subagent:${hashText(scopeKey)}`,
            generating: undefined,
            turn: undefined
          });
        }

        return panes;
      }

      function belongsToPane(el, pane) {
        if (!el || !pane || !pane.container) return false;
        if (pane.kind === 'side') {
          if (el.closest && el.closest(SUBAGENT_COMPOSER_SELECTOR + ', ' + SUBAGENT_CONV_SELECTOR)) {
            return false;
          }
          const closestSide = el.closest ? el.closest(SIDE_CONTAINER_SELECTOR) : null;
          if (closestSide && pane.container !== document && closestSide !== pane.container) {
            return false;
          }
          return true;
        }
        if (pane.kind === 'subagent') {
          if (el.closest && el.closest(SIDE_CONTAINER_SELECTOR + ', ' + SIDE_COMPOSER_SELECTOR)) {
            return false;
          }
          const closestSub = el.closest ? el.closest(SUBAGENT_CONTAINER_SELECTOR) : null;
          if (closestSub && pane.container !== document && closestSub !== pane.container) {
            return false;
          }
          if (pane.container !== document && pane.container.contains && !pane.container.contains(el)) {
            return false;
          }
          return true;
        }
        if (
          el.closest &&
          el.closest(
            SIDE_CONTAINER_SELECTOR +
              ', ' +
              SIDE_COMPOSER_SELECTOR +
              ', ' +
              SUBAGENT_COMPOSER_SELECTOR +
              ', ' +
              SUBAGENT_CONV_SELECTOR +
              ', ' +
              SUBAGENT_CONTAINER_SELECTOR
          )
        ) {
          return false;
        }
        if (pane.container !== document) {
          const containerTestId = pane.container.getAttribute ? pane.container.getAttribute('data-testid') : '';
          if (containerTestId === 'conversation-view' && el.closest) {
            const closestConv = el.closest(CONV_VIEW_SELECTOR);
            if (closestConv && closestConv !== pane.container) return false;
          }
        }
        return true;
      }

      function hasVisibleNativeSuggestion(composerRoot) {
        if (!composerRoot) return false;
        for (const badge of composerRoot.querySelectorAll('[data-testid="suggested-input-tab-badge"]')) {
          if (isElementHidden(badge)) continue;
          // jsdom 没有布局，文档根节点也没有矩形。
          if (!document.documentElement?.getClientRects?.().length) return true;
          const rect = badge.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) return true;
        }
        return false;
      }

      function nativeSuggestionActive(editor) {
        return hasVisibleNativeSuggestion(editor.closest('.surface-composer, #antigravity\\.agentSidePanelInputBox'));
      }

      function isPaneDictating(pane) {
        if (!pane || !pane.editor) return false;
        const composer =
          (pane.editor.closest && pane.editor.closest('#antigravity\\.agentSidePanelInputBox, .surface-composer, [data-testid="agent-input-box"]')) ||
          pane.container;
        if (!composer || !composer.querySelector) return false;
        return Boolean(
          composer.querySelector(
            'button[aria-label="Stop recording"], button[aria-label="停止录音"], [data-testid="chat-composer-dictation-finalizing"], [data-tooltip-id="input-send-button-finalizing-tooltip"]'
          )
        );
      }

      function countNonDaemonBgTasks(aspState) {
        if (!aspState || !Array.isArray(aspState.backgroundTasks) || aspState.backgroundTasks.length === 0) {
          return 0;
        }
        let n = 0;
        for (let i = 0; i < aspState.backgroundTasks.length; i++) {
          const item = aspState.backgroundTasks[i];
          if (!item || typeof item !== 'object') continue;
          if ([3, 6, 7].includes(Number(item.step?.status || 0))) continue;
          if (item.taskDetails && item.taskDetails.isDaemon === true) continue;
          const snap = item.taskSnapshot;
          if (snap && typeof snap === 'object') {
            if (snap.isDaemon !== true) n++;
          } else if (item.isDaemon !== true) {
            n++;
          }
        }
        return n;
      }

      function countActivePendingMsgs(aspState) {
        if (!aspState || aspState.fullyIdle === true || !Array.isArray(aspState.pendingAgentMessages)) {
          return 0;
        }
        let n = 0;
        for (let i = 0; i < aspState.pendingAgentMessages.length; i++) {
          const m = aspState.pendingAgentMessages[i];
          if (!m || typeof m !== 'object') continue;
          const prio = m.priority;
          if (prio === 1 || prio === 'LOW' || prio === 'MESSAGE_PRIORITY_LOW') continue;
          const delivery = m.deliveryStrategy;
          if (delivery === 1 || delivery === 'NEXT_INVOCATION' || delivery === 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION') continue;
          if (m.hideFromUser === true && (prio === undefined || prio === 0 || prio === 'UNSPECIFIED' || prio === 'MESSAGE_PRIORITY_UNSPECIFIED')) continue;
          n++;
        }
        return n;
      }

      function probePaneLiveActiveState(pane) {
        const result = { active: false, bgOnly: false };
        if (!pane) return result;
        const expectedCid = String(pane.cascadeId || '').trim();
        const nativeExpectedCid = extractNativeRemoteCascadeId(expectedCid);
        let aspState = null;
        let reduxStore = null;
        let registry = null;
        try {
          const seed = pane.editor || pane.container;
          const fk =
            seed &&
            Object.keys(seed).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
          let cur = fk ? seed[fk] : null;
          for (let i = 0; i < 120 && cur; i++, cur = cur.return) {
            const val = cur.memoizedProps && cur.memoizedProps.value;
            if (!val || typeof val !== 'object') continue;
            if (!aspState && i < 80) {
              const asp =
                (val.cascadeContext && val.cascadeContext.state && val.cascadeContext.state.agentStateProvider) ||
                val.agentStateProvider;
              if (asp && typeof asp.getState === 'function') {
                const s = asp.getState();
                const provCid = s && s.conversationId ? String(s.conversationId).trim() : '';
                if (!expectedCid || !provCid || isSameCascadeId(expectedCid, provCid)) {
                  aspState = s;
                }
              }
            }
            if (!reduxStore && val.store && typeof val.store.getState === 'function') {
              reduxStore = val.store;
            }
            if (!registry && val.registry && typeof val.registry.peek === 'function') {
              registry = val.registry;
            }
            if (aspState && reduxStore && registry) break;
          }
        } catch {}

        if (!reduxStore && typeof window !== 'undefined' && window.__ag_redux_store && typeof window.__ag_redux_store.getState === 'function') {
          reduxStore = window.__ag_redux_store;
        }
        if (!registry && typeof window !== 'undefined' && window.__ag_trajectories_registry && typeof window.__ag_trajectories_registry.peek === 'function') {
          registry = window.__ag_trajectories_registry;
        }

        if (!aspState && registry && expectedCid) {
          try {
            let entry = registry.peek(expectedCid);
            if (!entry && nativeExpectedCid) {
              entry = registry.peek(nativeExpectedCid);
            }
            if (!entry && typeof registry.getAgentStates === 'function') {
              const states = registry.getAgentStates();
              const list =
                states && typeof states.entries === 'function'
                  ? Array.from(states.entries())
                  : states && typeof states === 'object'
                  ? Object.entries(states)
                  : [];
              for (let i = 0; i < list.length; i++) {
                const [k, v] = list[i];
                if (!v) continue;
                if (k && isSameCascadeId(expectedCid, k)) {
                  entry = v;
                  break;
                }
              }
            }
            if (entry) {
              const directProvider =
                typeof entry.getState === 'function'
                  ? entry
                  : entry.provider && typeof entry.provider.getState === 'function'
                  ? entry.provider
                  : null;
              if (directProvider) {
                const rawSt = directProvider.getState();
                aspState = rawSt && rawSt.agentState && typeof rawSt.agentState === 'object' ? rawSt.agentState : rawSt;
              } else {
                const opt =
                  entry.optimisticState && typeof entry.optimisticState.getState === 'function'
                    ? entry.optimisticState.getState()
                    : null;
                const tru =
                  entry.trueState && typeof entry.trueState.getState === 'function'
                    ? entry.trueState.getState()
                    : null;
                const optAg = opt && opt.agentState;
                const truAg = tru && tru.agentState;
                const isBusyAg = (ag) => {
                  if (!ag || typeof ag !== 'object') return false;
                  const st = Number(ag.status || 0);
                  const loop = Number(ag.executorLoopStatus || 0);
                  if (st === 2 || st === 3 || st === 4 || loop === 2 || loop === 3 || loop === 4) return true;
                  if (countNonDaemonBgTasks(ag) > 0) return true;
                  if (countActivePendingMsgs(ag) > 0) return true;
                  return false;
                };
                if (isBusyAg(truAg)) aspState = truAg;
                else if (isBusyAg(optAg)) aspState = optAg;
                else aspState = truAg || optAg || null;
              }
            }
          } catch {}
        }

        if (aspState) {
          const aspStatus = Number(aspState.status || 0);
          const loopStatus = Number(aspState.executorLoopStatus || 0);
          const eff = aspState.executorLoopStatus !== undefined && loopStatus !== 0 ? loopStatus : aspStatus;
          const execCase =
            aspState.executionStatus && aspState.executionStatus.status && aspState.executionStatus.status.case
              ? String(aspState.executionStatus.status.case)
              : '';
          if (eff === 2 || eff === 3 || eff === 4 || execCase === 'modelRequest') {
            result.active = true;
            return result;
          }
          const bgCount = countNonDaemonBgTasks(aspState);
          const pendingMsgs = countActivePendingMsgs(aspState);
          if (bgCount > 0 || pendingMsgs > 0) {
            result.active = true;
            result.bgOnly = true;
            return result;
          }
        }

        if (reduxStore && expectedCid) {
          try {
            const rs = reduxStore.getState();
            const ts = rs && rs.trajectorySummaries;
            const provCid = aspState && aspState.conversationId ? String(aspState.conversationId).trim() : '';
            const candidateCids = [expectedCid, nativeExpectedCid, provCid].filter(Boolean);
            let sum = null;
            for (let i = 0; i < candidateCids.length; i++) {
              const hit = ts && ts.summaries && ts.summaries[candidateCids[i]];
              if (hit) {
                sum = hit;
                break;
              }
            }
            if (sum && !sum.killed) {
              const st = Number(sum.status || 0);
              if (st === 2 || st === 3 || st === 4) {
                result.active = true;
                return result;
              }
              if (sum.hasRunningSubagents === true || sum.hasActiveChildren === true) {
                result.active = true;
                result.bgOnly = true;
                return result;
              }
              if (!aspState && sum.notFullyIdle === true && Number(sum.backgroundTaskCount || 0) > 0) {
                result.active = true;
                result.bgOnly = true;
                return result;
              }
            }
            const subMap = ts && ts.indexes && ts.indexes.activeSubagentsByParent;
            if (subMap && typeof subMap === 'object') {
              for (let i = 0; i < candidateCids.length; i++) {
                const activeSubs = subMap[candidateCids[i]];
                if (activeSubs && typeof activeSubs === 'object' && Object.keys(activeSubs).length > 0) {
                  result.active = true;
                  result.bgOnly = true;
                  return result;
                }
              }
            }
          } catch {}
        }

        return result;
      }

      function isPaneGenerating(pane) {
        if (!pane || !pane.container || !pane.container.querySelectorAll) return false;
        pane.bgWaiting = false;
        const buttons = pane.container.querySelectorAll(CANCEL_BTN_SELECTOR);
        for (let i = 0; i < buttons.length; i++) {
          const btn = buttons[i];
          if (belongsToPane(btn, pane) && !isElementHidden(btn)) return true;
        }
        const liveState = probePaneLiveActiveState(pane);
        if (liveState.active) {
          pane.bgWaiting = Boolean(liveState.bgOnly);
          return true;
        }
        return false;
      }

      function hasOpenPopupMenu() {
        const menus = document.querySelectorAll('[role="listbox"], [role="menu"], .agy-fastpick');
        for (const m of menus) {
          try {
            const rect = m.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) return true;
          } catch {}
        }
        return false;
      }

      function isEditorEmpty(editor) {
        if (!editor) return false;
        const raw =
          editor.innerText !== undefined && editor.innerText !== null ? editor.innerText : editor.textContent || '';
        const text = String(raw)
          .replace(/[\u200B-\u200D\uFEFF\n\r]/g, '')
          .trim();
        return text.length === 0;
      }

      function buildManualFallbackFingerprint(pane) {
        if (!pane || !pane.scopeKey) return '';
        return `${hashText(pane.scopeKey)}_manual`;
      }

      function buildManualFallbackTurn(pane) {
        if (!pane || !pane.cascadeId || hasVisibleHomeGreeting()) return null;
        return {
          fingerprint: buildManualFallbackFingerprint(pane),
          conversationId: pane.conversationId,
          paneSlot: pane.paneSlot || `${pane.kind || 'main'}:0`,
          scopeKey: pane.scopeKey,
          lastUser: '',
          lastAssistant: '',
          justCompacted: false,
          isManualFallback: true
        };
      }

      function isMatchingTurnFingerprint(pane, fp) {
        if (!pane || !fp) return false;
        if (pane.turn) {
          return pane.turn.fingerprint === fp;
        }
        return Boolean(pane.cascadeId && !hasVisibleHomeGreeting() && fp === buildManualFallbackFingerprint(pane));
      }

      // 与 daemon 的同名函数保持一致，注入脚本不能导入 Node 模块。
      function selectSubstantiveAssistantReply(parts) {
        const last = parts.at(-1) ?? '';
        const prev = parts.at(-2);
        return prev && last.length < 120 && (prev.length >= 160 || prev.length > last.length * 1.5)
          ? `${prev}\n\n${last}`
          : last;
      }

      // Extract lightweight DOM multi-turn fallback context WITHOUT calling getBoundingClientRect()
      function extractDomFallbackContext(pane, lastUserEl, lastAssistantEl) {
        const empty = { initialGoal: '', recentHistory: [] };
        if (!pane || !pane.container || !pane.container.querySelectorAll) return empty;

        const rawUserNodes = pane.container.querySelectorAll(USER_MSG_SELECTOR);
        const rawAssistantNodes = pane.container.querySelectorAll('[data-markdown-root]');
        const items = [];
        for (let i = 0; i < rawUserNodes.length; i++) {
          const el = rawUserNodes[i];
          if (isRedundantOuterUserBubble(el)) continue;
          if (!belongsToPane(el, pane) || isElementHidden(el)) continue;
          const text = getUserMessageText(el);
          if (!text || isCompactUserMessage(el, text)) continue;
          items.push({ role: 'user', el, text });
        }
        for (let i = 0; i < rawAssistantNodes.length; i++) {
          const el = rawAssistantNodes[i];
          if (!belongsToPane(el, pane) || isElementHidden(el)) continue;
          if (
            el.closest &&
            el.closest(USER_MSG_SELECTOR + ', [data-lexical-editor="true"], [data-testid="markdown-code-block-preview"]')
          ) {
            continue;
          }
          if (el.parentElement && el.parentElement.closest && el.parentElement.closest('[data-markdown-root]')) {
            continue;
          }
          const text = getNodeText(el);
          if (!text) continue;
          items.push({ role: 'assistant', el, text });
        }

        const FOLLOWING_BIT = (typeof Node !== 'undefined' && Node.DOCUMENT_POSITION_FOLLOWING) || 4;
        const PRECEDING_BIT = (typeof Node !== 'undefined' && Node.DOCUMENT_POSITION_PRECEDING) || 2;
        if (items.length > 1 && typeof items[0].el.compareDocumentPosition === 'function') {
          items.sort((a, b) => {
            if (a.el === b.el) return 0;
            const pos = a.el.compareDocumentPosition(b.el);
            if (pos & FOLLOWING_BIT) return -1;
            if (pos & PRECEDING_BIT) return 1;
            return 0;
          });
        }

        const turns = [];
        let cur = null;
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          if (it.role === 'user') {
            cur = { userEl: it.el, assistantEl: null, user: it.text, assistantParts: [] };
            turns.push(cur);
          } else {
            if (!cur) {
              cur = { userEl: null, assistantEl: it.el, user: '', assistantParts: [it.text] };
              turns.push(cur);
            } else {
              cur.assistantEl = it.el;
              cur.assistantParts.push(it.text);
            }
          }
        }

        const completed = turns.filter((t) => t.assistantParts.length > 0);
        const latest = completed.find((t) => t.assistantEl === lastAssistantEl || (lastUserEl && t.userEl === lastUserEl));
        const history = latest ? completed.slice(0, completed.indexOf(latest)) : completed.slice(0, -1);
        const recentHistory = history.slice(-8).map((t, i, window) => {
          const near = window.length - i <= 3;
          const reply = selectSubstantiveAssistantReply(t.assistantParts);
          return {
            user: t.user.slice(near ? -500 : -320),
            assistant: near ? truncateHeadTailText(reply, 900, 300, 580) : truncateHeadTailText(reply, 450, 150, 290)
          };
        });
        const initialGoal = completed.length > 9 ? completed[0].user.slice(0, 480) : '';
        const lastAssistant = latest ? truncateAssistantText(selectSubstantiveAssistantReply(latest.assistantParts)) : '';
        return { initialGoal, recentHistory, lastAssistant };
      }

      function extractLatestTurn(pane) {
        if (!pane || !pane.container || !pane.container.querySelectorAll) return null;

        const rawAssistantNodes = pane.container.querySelectorAll('[data-markdown-root]');
        let lastAssistantEl = null;
        let lastAssistant = '';
        for (let i = rawAssistantNodes.length - 1; i >= 0; i--) {
          const el = rawAssistantNodes[i];
          if (!belongsToPane(el, pane)) continue;
          if (
            el.closest &&
            el.closest(USER_MSG_SELECTOR + ', [data-lexical-editor="true"], [data-testid="markdown-code-block-preview"]')
          ) {
            continue;
          }
          if (el.parentElement && el.parentElement.closest && el.parentElement.closest('[data-markdown-root]')) {
            continue;
          }
          if (!isVisibleNode(el)) continue;
          const text = getNodeText(el);
          if (text.length > 0) {
            lastAssistantEl = el;
            lastAssistant = text;
            break;
          }
        }

        const rawUserNodes = pane.container.querySelectorAll(USER_MSG_SELECTOR);
        const userNodes = [];
        for (let i = 0; i < rawUserNodes.length; i++) {
          const el = rawUserNodes[i];
          if (isRedundantOuterUserBubble(el)) continue;
          if (!belongsToPane(el, pane)) continue;
          userNodes.push(el);
        }

        let lastUserEl = null;
        let lastUserIdx = -1;
        for (let i = userNodes.length - 1; i >= 0; i--) {
          const el = userNodes[i];
          if (!isVisibleNode(el)) continue;
          lastUserEl = el;
          lastUserIdx = i;
          break;
        }

        if (!lastAssistantEl || !lastAssistant) {
          if (!pane.cascadeId || hasVisibleHomeGreeting() || !lastUserEl) return null;
          const trailingOnlyUserText = getUserMessageText(lastUserEl);
          if (!isCompactUserMessage(lastUserEl, trailingOnlyUserText)) return null;
          let prevUserEl = null;
          for (let i = lastUserIdx - 1; i >= 0; i--) {
            const el = userNodes[i];
            if (isElementHidden(el)) continue;
            const prevText = getUserMessageText(el);
            if (!prevText || isCompactUserMessage(el, prevText)) continue;
            prevUserEl = el;
            break;
          }
          const prevUserText = prevUserEl ? getUserMessageText(prevUserEl) : '';
          const compactSig = `|compact:${userNodes.length}:${hashText(trailingOnlyUserText)}`;
          const fingerprint = `${hashText(pane.scopeKey)}_${hashText(prevUserText + '||' + compactSig)}`;
          return {
            fingerprint,
            conversationId: pane.conversationId,
            paneSlot: pane.paneSlot || `${pane.kind || 'main'}:0`,
            scopeKey: pane.scopeKey,
            lastUser: truncateHeadTailText(prevUserText, 1500, 500, 950),
            lastAssistant: '',
            justCompacted: true,
            lastUserEl: prevUserEl,
            lastAssistantEl: null
          };
        }

        const FOLLOWING_BIT = (typeof Node !== 'undefined' && Node.DOCUMENT_POSITION_FOLLOWING) || 4;
        let justCompacted = false;
        let compactSig = '';
        if (
          lastUserEl &&
          typeof lastAssistantEl.compareDocumentPosition === 'function' &&
          (lastAssistantEl.compareDocumentPosition(lastUserEl) & FOLLOWING_BIT)
        ) {
          const trailingUserText = getUserMessageText(lastUserEl);
          if (!isCompactUserMessage(lastUserEl, trailingUserText)) {
            return null;
          }
          justCompacted = true;
          compactSig = `|compact:${userNodes.length}:${hashText(trailingUserText)}`;
          lastUserEl = null;
          for (let i = lastUserIdx - 1; i >= 0; i--) {
            const el = userNodes[i];
            if (isElementHidden(el)) continue;
            const prevText = getUserMessageText(el);
            if (!prevText || isCompactUserMessage(el, prevText)) continue;
            lastUserEl = el;
            break;
          }
        }

        const lastUser = lastUserEl ? getUserMessageText(lastUserEl) : '';
        const fingerprint = `${hashText(pane.scopeKey)}_${hashText(lastUser + '||' + lastAssistant + compactSig)}`;
        return {
          fingerprint,
          conversationId: pane.conversationId,
          paneSlot: pane.paneSlot || `${pane.kind || 'main'}:0`,
          scopeKey: pane.scopeKey,
          lastUser: truncateHeadTailText(lastUser, 1500, 500, 950),
          lastAssistant: truncateAssistantText(lastAssistant),
          justCompacted,
          lastUserEl,
          lastAssistantEl
        };
      }

      function evaluatePane(pane) {
        pane.generating = isPaneGenerating(pane);
        pane.turn = pane.generating ? null : extractLatestTurn(pane);
        return pane;
      }

      function reconcilePaneState(pane, state) {
        const scopeChanged = Boolean(
          state.scopeKey && pane.scopeKey && !isSamePaneScopeKey(state.scopeKey, pane.scopeKey)
        );
        state.scopeKey = scopeChanged ? pane.scopeKey : preferQualifiedScopeKey(state.scopeKey, pane.scopeKey);

        if (scopeChanged) {
          clearPaneState(state, { clearInflight: true });
        }

        if (pane.generating) {
          state.wasGenerating = true;
          if (pane.scopeKey) forgetScopeSuggestion(pane.scopeKey);
          clearPaneState(state, { clearInflight: true });
          return;
        }

        state.wasGenerating = false;
        const turn = pane.turn;
        if (!turn) {
          const keepManualCurrent = Boolean(
            state.currentFingerprint && isMatchingTurnFingerprint(pane, state.currentFingerprint)
          );
          const keepManualInflight = Boolean(
            state.inflightFingerprint && isMatchingTurnFingerprint(pane, state.inflightFingerprint)
          );
          if (!keepManualCurrent) {
            state.currentSuggestion = '';
            state.currentFingerprint = '';
            clearRetryState(state);
          }
          if (!keepManualInflight) {
            clearInflightState(state);
          }
          if (!keepManualCurrent && !keepManualInflight && pane.scopeKey) {
            const manualFp = buildManualFallbackFingerprint(pane);
            const cached = manualFp ? scopeSuggestionCache.get(pane.scopeKey) : null;
            if (cached && cached.fingerprint === manualFp && cached.suggestion && !dismissedFingerprints.has(manualFp)) {
              state.currentFingerprint = cached.fingerprint;
              state.currentSuggestion = cached.suggestion;
            }
          }
          return;
        }

        if (state.currentFingerprint && state.currentFingerprint !== turn.fingerprint) {
          clearPaneState(state, { clearInflight: false });
        }
        if (state.inflightFingerprint && state.inflightFingerprint !== turn.fingerprint) {
          clearInflightState(state);
        }
        if (state.retryFingerprint && state.retryFingerprint !== turn.fingerprint) {
          clearRetryState(state);
        }

        if (
          !state.currentSuggestion &&
          !state.inflightReqId &&
          !dismissedFingerprints.has(turn.fingerprint) &&
          pane.scopeKey
        ) {
          const cached = scopeSuggestionCache.get(pane.scopeKey);
          if (cached && cached.fingerprint === turn.fingerprint && cached.suggestion) {
            state.currentFingerprint = cached.fingerprint;
            state.currentSuggestion = cached.suggestion;
          }
        }
      }

      window.__ag_on_prompt_model_invalid = (modelId) => {
        if (disposed) return;
        showInvalidModelAlert(modelId || (boot && boot.userConfig && boot.userConfig.promptSuggestionModel) || '');
      };

      window.__ag_on_prompt_suggestion = (reqId, payload) => {
        if (disposed || !reqId) return;
        const panes = discoverPanes();
        prunePaneStates(panes);

        let matchedPane = null;
        let matchedState = null;
        for (let i = 0; i < panes.length; i++) {
          const st = paneStates.get(panes[i].editor);
          if (st && st.inflightReqId === reqId) {
            matchedPane = panes[i];
            matchedState = st;
            break;
          }
        }
        if (!matchedPane || !matchedState) return;

        const expectedFp = matchedState.inflightFingerprint;
        const wasManual = Boolean(matchedState.inflightManual);
        clearInflightState(matchedState);

        evaluatePane(matchedPane);
        if (
          matchedPane.generating ||
          !expectedFp ||
          !isMatchingTurnFingerprint(matchedPane, expectedFp) ||
          (matchedState.scopeKey && !isSamePaneScopeKey(matchedState.scopeKey, matchedPane.scopeKey))
        ) {
          reconcilePaneState(matchedPane, matchedState);
          syncOverlays(panes);
          return;
        }

        matchedState.scopeKey = preferQualifiedScopeKey(matchedState.scopeKey, matchedPane.scopeKey);
        if (payload && payload.modelInvalid) {
          matchedState.currentFingerprint = '';
          matchedState.currentSuggestion = '';
          clearRetryState(matchedState);
          clearManualFeedback(matchedState);
          showInvalidModelAlert(payload.invalidModel || (boot && boot.userConfig && boot.userConfig.promptSuggestionModel) || '');
          syncOverlays(panes);
          return;
        }
        if (!payload || !payload.ok || payload.completed === false) {
          matchedState.currentFingerprint = '';
          matchedState.currentSuggestion = '';
          if (wasManual) {
            setManualFeedback(matchedState, isOfficialChineseUi() ? '未生成，重试' : 'Retry');
          } else {
            scheduleRetryAfterBackoff(matchedState, expectedFp);
          }
          syncOverlays(panes);
          return;
        }

        if (pausedInvalidModel) {
          pausedInvalidModel = '';
          removeInvalidModelAlert();
        }
        clearRetryState(matchedState);
        clearManualFeedback(matchedState);
        const nextSuggestion = payload.suggestion ? String(payload.suggestion).trim() : '';
        matchedState.currentFingerprint = expectedFp;
        matchedState.currentSuggestion = nextSuggestion;
        if (nextSuggestion) {
          rememberScopeSuggestion(matchedPane.scopeKey, expectedFp, nextSuggestion);
        } else {
          forgetScopeSuggestion(matchedPane.scopeKey);
          if (wasManual) {
            setManualFeedback(matchedState, isOfficialChineseUi() ? '未生成，重试' : 'Retry');
          }
        }
        syncOverlays(panes);
      };

      function requestSuggestion(pane, state, turn, { force = false, manual = false } = {}) {
        if (!pane || !state || !turn || !turn.fingerprint) return false;
        if (pausedInvalidModel || nativeSuggestionActive(pane.editor)) return false;
        if (
          !force &&
          (turn.fingerprint === state.currentFingerprint ||
            dismissedFingerprints.has(turn.fingerprint) ||
            turn.fingerprint === state.inflightFingerprint ||
            (state.retryFingerprint === turn.fingerprint && state.retryAfterMs > Date.now()))
        ) {
          return false;
        }
        if (force && state.inflightReqId) {
          return false;
        }
        if (typeof window.__agRequestPromptSuggestion !== 'function') return false;

        clearInflightState(state);
        clearManualFeedback(state);
        reqSeq += 1;
        const reqId = `ps-${Date.now()}-${reqSeq}`;
        state.inflightReqId = reqId;
        state.inflightFingerprint = turn.fingerprint;
        state.inflightManual = Boolean(manual);
        state.inflightTimer = setTimeout(() => {
          state.inflightTimer = null;
          if (state.inflightReqId !== reqId) return;
          const timedOutFp = state.inflightFingerprint;
          const timedOutManual = Boolean(state.inflightManual);
          state.inflightReqId = '';
          state.inflightFingerprint = '';
          state.inflightManual = false;
          if (timedOutManual) {
            setManualFeedback(state, isOfficialChineseUi() ? '超时，重试' : 'Timed out');
            if (!disposed) syncOverlays();
          } else if (timedOutFp && !disposed) {
            scheduleRetryAfterBackoff(state, timedOutFp, 250);
          }
        }, INFLIGHT_TIMEOUT_MS);

        const domCtx = turn.isManualFallback
          ? { initialGoal: '', recentHistory: [] }
          : extractDomFallbackContext(pane, turn.lastUserEl, turn.lastAssistantEl);

        try {
          window.__agRequestPromptSuggestion(
            JSON.stringify({
              reqId,
              fingerprint: turn.fingerprint,
              conversationId: turn.conversationId,
              paneSlot: turn.paneSlot || pane.paneSlot || `${pane.kind || 'main'}:0`,
              lastUser: turn.lastUser,
              lastAssistant: domCtx.lastAssistant || turn.lastAssistant,
              initialGoal: domCtx.initialGoal,
              recentHistory: domCtx.recentHistory,
              justCompacted: Boolean(turn.justCompacted),
              force: Boolean(force),
              manual: Boolean(manual)
            })
          );
          return true;
        } catch {
          if (state.inflightReqId === reqId) {
            clearInflightState(state);
          }
          return false;
        }
      }

      function triggerManualSuggestion(editor) {
        if (disposed || !editor || pausedInvalidModel || !isEditorEmpty(editor) || isComposing) return false;
        const panes = discoverPanes();
        prunePaneStates(panes);
        const pane = panes.find((p) => p.editor === editor);
        if (!pane || nativeSuggestionActive(editor) || isPaneDictating(pane)) return false;
        const state = getOrCreatePaneState(pane);
        if (state.inflightReqId) return false;

        evaluatePane(pane);
        if (pane.generating) {
          reconcilePaneState(pane, state);
          syncOverlays(panes);
          return false;
        }

        const targetTurn = pane.turn || buildManualFallbackTurn(pane);
        if (!targetTurn) {
          syncOverlays(panes);
          return false;
        }

        state.scopeKey = pane.scopeKey;
        dismissedFingerprints.delete(targetTurn.fingerprint);
        forgetScopeSuggestion(pane.scopeKey);
        clearRetryState(state);
        clearManualFeedback(state);
        state.currentSuggestion = '';
        state.currentFingerprint = '';

        const started = requestSuggestion(pane, state, targetTurn, { force: true, manual: true });
        syncOverlays(panes);
        return started;
      }

      function insertTextIntoLexical(editor, text, onDone) {
        if (!editor || !text || isAccepting) return false;
        isAccepting = true;
        try {
          editor.focus();
        } catch {}

        try {
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            const target = editor.querySelector('p') || editor;
            range.selectNodeContents(target);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        } catch {}

        try {
          editor.dispatchEvent(
            new InputEvent('beforeinput', {
              inputType: 'insertText',
              data: text,
              bubbles: true,
              cancelable: true
            })
          );
        } catch {}

        const rafFn =
          typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame
            : (cb) => setTimeout(cb, 0);
        let rafId = null;
        rafId = rafFn(() => {
          pendingRafs.delete(rafId);
          if (disposed) {
            isAccepting = false;
            return;
          }
          if (isEditorEmpty(editor)) {
            try {
              const dt = new DataTransfer();
              dt.setData('text/plain', text);
              editor.dispatchEvent(
                new ClipboardEvent('paste', {
                  clipboardData: dt,
                  bubbles: true,
                  cancelable: true
                })
              );
            } catch {}
          }
          isAccepting = false;
          if (typeof onDone === 'function') onDone(!isEditorEmpty(editor));
        });
        pendingRafs.add(rafId);
        return true;
      }

      function syncOverlays(existingPanes) {
        if (disposed) return;
        const panes = Array.isArray(existingPanes) ? existingPanes : discoverPanes();
        prunePaneStates(panes);
        const activeOverlays = new Set();
        const activeManualBtns = new Set();

        for (let i = 0; i < panes.length; i++) {
          const pane = panes[i];
          const editor = pane.editor;
          const host = editor.parentElement;
          if (!host) continue;

          const state = paneStates.get(editor);
          let overlay = host.querySelector('.' + OVERLAY_CLASS);
          let manualBtn = host.querySelector('.' + MANUAL_BTN_CLASS);
          let activeText = '';
          const editorEmpty = isEditorEmpty(editor);
          const editorBlocked = isComposing || nativeSuggestionActive(editor) || isPaneDictating(pane);

          if (
            state &&
            state.currentSuggestion &&
            state.currentFingerprint &&
            !dismissedFingerprints.has(state.currentFingerprint) &&
            !editorBlocked &&
            editorEmpty
          ) {
            if (pane.turn === undefined || pane.generating === undefined) {
              evaluatePane(pane);
            }
            const scopeMatches = !state.scopeKey || isSamePaneScopeKey(state.scopeKey, pane.scopeKey);
            const fpMatches = isMatchingTurnFingerprint(pane, state.currentFingerprint);
            if (!pane.generating && scopeMatches && fpMatches) {
              activeText = state.currentSuggestion;
            } else {
              reconcilePaneState(pane, state);
            }
          }

          const paneGenerating =
            pane.generating !== undefined
              ? pane.generating
              : !activeText && editorEmpty && !editorBlocked
              ? isPaneGenerating(pane)
              : false;
          const hasManualContext = Boolean(
            pane.turn || (pane.cascadeId && !hasVisibleHomeGreeting())
          );
          const showManualBtn = Boolean(
            !activeText &&
              !pausedInvalidModel &&
              !editorBlocked &&
              editorEmpty &&
              !paneGenerating &&
              hasManualContext
          );

          if (showManualBtn) {
            if (!manualBtn) {
              try {
                if (typeof getComputedStyle === 'function' && getComputedStyle(host).position === 'static') {
                  host.style.position = 'relative';
                }
              } catch {}
              manualBtn = document.createElement('button');
              manualBtn.type = 'button';
              manualBtn.className = MANUAL_BTN_CLASS;
              manualBtn.addEventListener('mousedown', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
              });
              manualBtn.addEventListener('click', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                const liveEditor = host.querySelector('[data-lexical-editor="true"]') || editor;
                triggerManualSuggestion(liveEditor);
              });
              host.appendChild(manualBtn);
              createdManualBtns.add(manualBtn);
            }
            manualBtn._agEditor = editor;
            const isLoading = Boolean(state && state.inflightReqId);
            const feedbackText = !isLoading && state && state.manualFeedbackText ? state.manualFeedbackText : '';
            const nextState = isLoading ? 'loading' : feedbackText ? 'retry' : 'idle';
            const nextLabel = isLoading
              ? isOfficialChineseUi()
                ? '预测中…'
                : 'Thinking…'
              : feedbackText || (isOfficialChineseUi() ? '✦ 生成预测' : '✦ Suggest');
            const nextTitle = isLoading
              ? isOfficialChineseUi()
                ? '正在基于对话上下文生成下一句预测'
                : 'Generating next-prompt suggestion from conversation context'
              : isOfficialChineseUi()
              ? '手动基于当前对话上下文生成下一句预测'
              : 'Manually generate next-prompt suggestion from conversation context';
            if (manualBtn.getAttribute('data-state') !== nextState) {
              manualBtn.setAttribute('data-state', nextState);
            }
            manualBtn.disabled = isLoading;
            if (manualBtn.textContent !== nextLabel) {
              manualBtn.textContent = nextLabel;
            }
            if (manualBtn.title !== nextTitle) {
              manualBtn.title = nextTitle;
            }
            try {
              if (typeof getComputedStyle === 'function') {
                const cs = getComputedStyle(editor);
                if (cs && cs.paddingTop) {
                  manualBtn.style.top = cs.paddingTop;
                }
              }
            } catch {}
            manualBtn.hidden = false;
            activeManualBtns.add(manualBtn);
          } else if (manualBtn) {
            manualBtn.hidden = true;
          }

          if (!activeText) {
            if (overlay) {
              overlay.hidden = true;
              const staleTextEl = overlay.querySelector('.ag-prompt-ghost-text');
              if (staleTextEl && staleTextEl.textContent) staleTextEl.textContent = '';
            }
            host.removeAttribute(HAS_SUGGESTION_ATTR);
            continue;
          }

          if (!overlay) {
            try {
              if (typeof getComputedStyle === 'function' && getComputedStyle(host).position === 'static') {
                host.style.position = 'relative';
              }
            } catch {}
            overlay = document.createElement('div');
            overlay.className = OVERLAY_CLASS;

            const textEl = document.createElement('div');
            textEl.className = 'ag-prompt-ghost-text';
            // 外层浮层禁用指针事件，灰字单独接收悬停并把点击焦点交还输入框。
            textEl.style.pointerEvents = 'auto';
            textEl.style.cursor = 'text';
            textEl.addEventListener('mousedown', (ev) => {
              if (ev.button !== 0) return;
              ev.preventDefault();
              const liveEditor = host.querySelector('[data-lexical-editor="true"]') || editor;
              liveEditor.focus();
            });

            const kbd = document.createElement('kbd');
            kbd.className = 'ag-prompt-ghost-kbd';
            kbd.textContent = 'Tab';
            kbd.title = isOfficialChineseUi() ? '按 Tab 或 → 填入预测输入' : 'Press Tab or → to accept suggestion';
            kbd.addEventListener('mousedown', (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              const liveEditor = host.querySelector('[data-lexical-editor="true"]') || editor;
              acceptSuggestion(liveEditor);
            });

            overlay.appendChild(textEl);
            overlay.appendChild(kbd);
            host.appendChild(overlay);
            createdOverlays.add(overlay);
          }

          try {
            if (typeof getComputedStyle === 'function') {
              const cs = getComputedStyle(editor);
              if (cs) {
                overlay.style.paddingTop = cs.paddingTop;
                overlay.style.paddingLeft = cs.paddingLeft;
                overlay.style.paddingRight = cs.paddingRight;
                overlay.style.fontSize = cs.fontSize;
                overlay.style.lineHeight = cs.lineHeight;
              }
            }
          } catch {}

          const textEl = overlay.querySelector('.ag-prompt-ghost-text');
          if (textEl && textEl.textContent !== activeText) {
            textEl.textContent = activeText;
            textEl.title = activeText;
          }

          overlay.hidden = false;
          host.setAttribute(HAS_SUGGESTION_ATTR, 'true');
          activeOverlays.add(overlay);
        }

        for (const ov of Array.from(createdOverlays)) {
          if (!activeOverlays.has(ov)) {
            ov.hidden = true;
            if (ov.parentElement) ov.parentElement.removeAttribute(HAS_SUGGESTION_ATTR);
            if (!ov.isConnected) createdOverlays.delete(ov);
          }
        }
        for (const btn of Array.from(createdManualBtns)) {
          if (!activeManualBtns.has(btn)) {
            btn.hidden = true;
            if (!btn.isConnected) createdManualBtns.delete(btn);
          }
        }
      }

      function acceptSuggestion(editor) {
        if (disposed || !editor || isAccepting || !isEditorEmpty(editor)) return false;
        const panes = discoverPanes();
        prunePaneStates(panes);
        const pane = panes.find((p) => p.editor === editor);
        if (!pane) return false;
        const state = paneStates.get(editor);
        if (!state || !state.currentSuggestion || !state.currentFingerprint) return false;
        if (dismissedFingerprints.has(state.currentFingerprint)) return false;

        evaluatePane(pane);
        if (
          pane.generating ||
          !isMatchingTurnFingerprint(pane, state.currentFingerprint) ||
          (state.scopeKey && !isSamePaneScopeKey(state.scopeKey, pane.scopeKey))
        ) {
          reconcilePaneState(pane, state);
          syncOverlays(panes);
          return false;
        }

        const fp = state.currentFingerprint;
        const text = state.currentSuggestion;
        state.currentSuggestion = '';
        syncOverlays(panes);
        const started = insertTextIntoLexical(editor, text, (inserted) => {
          if (disposed) return;
          if (inserted) {
            markDismissed(fp);
            forgetScopeSuggestion(pane.scopeKey);
          } else if (
            paneStates.get(editor) === state &&
            state.currentFingerprint === fp &&
            !state.currentSuggestion
          ) {
            state.currentSuggestion = text;
          }
          syncOverlays();
        });
        if (!started) {
          state.currentSuggestion = text;
          syncOverlays(panes);
        }
        return started;
      }

      function cancelScheduledFastReconcile() {
        if (fastReconcileRafId === null) return;
        const rafId = fastReconcileRafId;
        fastReconcileRafId = null;
        pendingRafs.delete(rafId);
        try {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        } catch {}
      }

      function scheduleFastReconcile() {
        if (disposed || fastReconcileRafId !== null) return;
        if (typeof requestAnimationFrame !== 'function') {
          reconcileAllPanesFast();
          return;
        }
        let rafId = null;
        let settled = false;
        rafId = requestAnimationFrame(() => {
          settled = true;
          if (rafId !== null) pendingRafs.delete(rafId);
          if (fastReconcileRafId === rafId || rafId === null) {
            fastReconcileRafId = null;
          }
          reconcileAllPanesFast();
        });
        if (!settled) {
          fastReconcileRafId = rafId;
          pendingRafs.add(rafId);
        }
      }

      function reconcileAllPanesFast() {
        cancelScheduledFastReconcile();
        if (disposed) return;
        const panes = discoverPanes();
        prunePaneStates(panes);
        for (let i = 0; i < panes.length; i++) {
          const pane = panes[i];
          const state = paneStates.get(pane.editor);
          if (!paneNeedsFastReconcile(state)) continue;
          if (state.scopeKey && pane.scopeKey && !isSamePaneScopeKey(state.scopeKey, pane.scopeKey)) {
            state.scopeKey = pane.scopeKey;
            clearPaneState(state, { clearInflight: true });
            continue;
          }
          evaluatePane(pane);
          reconcilePaneState(pane, state);
        }
        syncOverlays(panes);
      }

      function tick() {
        cancelScheduledFastReconcile();
        if (disposed) return;
        const panes = discoverPanes();
        prunePaneStates(panes);

        let anyBgWaiting = false;
        for (let i = 0; i < panes.length; i++) {
          const pane = panes[i];
          const state = getOrCreatePaneState(pane);
          evaluatePane(pane);
          reconcilePaneState(pane, state);
          if (pane.bgWaiting) anyBgWaiting = true;
          if (pane.generating || !pane.turn) continue;
          if (
            pane.turn.fingerprint !== state.currentFingerprint &&
            !dismissedFingerprints.has(pane.turn.fingerprint)
          ) {
            requestSuggestion(pane, state, pane.turn);
          }
        }

        syncOverlays(panes);
        if (anyBgWaiting && !scanTimer) {
          scheduleTick(1200);
        }
      }

      function scheduleTick(delayMs = 260) {
        if (disposed) return;
        if (scanTimer) clearTimeout(scanTimer);
        scanTimer = setTimeout(() => {
          scanTimer = null;
          tick();
        }, delayMs);
      }

      function onKeyDown(e) {
        if (disposed || e.isComposing || isComposing) return;

        const activeEl = document.activeElement;
        const editor =
          (activeEl && activeEl.closest && activeEl.closest('[data-lexical-editor="true"]')) || null;
        if (!editor || !isEditorEmpty(editor) || nativeSuggestionActive(editor)) return;

        const panes = discoverPanes();
        prunePaneStates(panes);
        const pane = panes.find((p) => p.editor === editor);
        if (!pane) return;
        const state = paneStates.get(editor);
        if (
          !state ||
          !state.currentSuggestion ||
          !state.currentFingerprint ||
          dismissedFingerprints.has(state.currentFingerprint)
        ) {
          return;
        }

        evaluatePane(pane);
        if (
          pane.generating ||
          !isMatchingTurnFingerprint(pane, state.currentFingerprint) ||
          (state.scopeKey && !isSamePaneScopeKey(state.scopeKey, pane.scopeKey))
        ) {
          reconcilePaneState(pane, state);
          syncOverlays(panes);
          return;
        }

        if (
          (e.key === 'Tab' || e.key === 'ArrowRight') &&
          !e.shiftKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey
        ) {
          if (hasOpenPopupMenu()) return;
          e.preventDefault();
          e.stopPropagation();
          acceptSuggestion(editor);
          return;
        }

        if (e.key === 'Escape') {
          markDismissed(state.currentFingerprint);
          forgetScopeSuggestion(pane.scopeKey);
          state.currentSuggestion = '';
          syncOverlays(panes);
        }
      }

      function onCompositionStart() {
        isComposing = true;
        for (const btn of createdManualBtns) {
          if (btn && !btn.hidden) btn.hidden = true;
        }
        if (hasAnyRenderableSuggestion()) {
          syncOverlays();
        }
      }

      function onCompositionEnd() {
        isComposing = false;
        scheduleTick(60);
      }

      function onInput() {
        if (disposed) return;
        for (const btn of createdManualBtns) {
          if (btn && !btn.hidden && btn._agEditor && !isEditorEmpty(btn._agEditor)) {
            btn.hidden = true;
          }
        }
        if (!hasAnyRenderableSuggestion()) return;
        syncOverlays();
      }

      function onNavigationChange() {
        if (disposed) return;
        if (needsFastReconcile()) {
          reconcileAllPanesFast();
        }
        scheduleTick(80);
      }

      function onFocusIn() {
        if (disposed) return;
        if (needsFastReconcile()) {
          reconcileAllPanesFast();
        }
        scheduleTick(120);
      }

      function isOwnOverlayMutation(records) {
        if (!Array.isArray(records) || records.length === 0) return false;
        const ownSelector = '.' + OVERLAY_CLASS + ', .' + MANUAL_BTN_CLASS;
        for (let i = 0; i < records.length; i++) {
          const r = records[i];
          if (!r) return false;
          const target = r.target;
          if (target && target.closest && target.closest(ownSelector)) continue;
          if (r.type === 'attributes') return false;
          const nodes = [];
          if (r.addedNodes) {
            for (let j = 0; j < r.addedNodes.length; j++) nodes.push(r.addedNodes[j]);
          }
          if (r.removedNodes) {
            for (let j = 0; j < r.removedNodes.length; j++) nodes.push(r.removedNodes[j]);
          }
          if (nodes.length === 0) return false;
          const allOwn = nodes.every(
            (n) =>
              n &&
              n.nodeType === 1 &&
              n.classList &&
              (n.classList.contains(OVERLAY_CLASS) || n.classList.contains(MANUAL_BTN_CLASS))
          );
          if (!allOwn) return false;
        }
        return true;
      }

      function isEditorOnlyMutation(records) {
        if (!Array.isArray(records) || records.length === 0) return false;
        for (let i = 0; i < records.length; i++) {
          const r = records[i];
          if (!r || r.type === 'attributes') return false;
          const target = r.target;
          const targetEl = target && target.nodeType === 1 ? target : target && target.parentElement;
          if (!targetEl || !targetEl.closest || !targetEl.closest('[data-lexical-editor="true"]')) {
            return false;
          }
        }
        return true;
      }

      const observer =
        typeof MutationObserver !== 'undefined'
          ? new MutationObserver((records) => {
              if (disposed || isOwnOverlayMutation(records)) return;
              if (!isEditorOnlyMutation(records) && needsFastReconcile()) {
                scheduleFastReconcile();
              }
              scheduleTick(280);
            })
          : null;
      if (observer && document.body) {
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-cascade-id', 'data-quotable-pane-cascade-id', 'hidden']
        });
      }

      if (!window.__ag_route_hooked && typeof history !== 'undefined' && history) {
        const alreadyHadLegacyHook = Boolean(window.__ag_history_hooked);
        window.__ag_route_hooked = true;
        window.__ag_history_hooked = true;
        const origPush = typeof history.pushState === 'function' ? history.pushState : null;
        const origReplace = typeof history.replaceState === 'function' ? history.replaceState : null;
        const notifyRoute = () => {
          try {
            if (typeof window.dispatchEvent === 'function') {
              const ev = typeof Event === 'function' ? new Event('ag-route-change') : { type: 'ag-route-change' };
              window.dispatchEvent(ev);
            }
          } catch {}
          if (!alreadyHadLegacyHook) {
            setTimeout(() => window.__ag_on_route_change && window.__ag_on_route_change(), 40);
          }
        };
        if (origPush) {
          history.pushState = function () {
            const res = origPush.apply(this, arguments);
            notifyRoute();
            return res;
          };
        }
        if (origReplace) {
          history.replaceState = function () {
            const res = origReplace.apply(this, arguments);
            notifyRoute();
            return res;
          };
        }
      }

      document.addEventListener('keydown', onKeyDown, true);
      document.addEventListener('compositionstart', onCompositionStart, true);
      document.addEventListener('compositionend', onCompositionEnd, true);
      document.addEventListener('input', onInput, true);
      document.addEventListener('focusin', onFocusIn, true);
      if (typeof window.addEventListener === 'function') {
        window.addEventListener('ag-route-change', onNavigationChange);
        window.addEventListener('popstate', onNavigationChange);
        window.addEventListener('hashchange', onNavigationChange);
      }

      scheduleTick(400);

      window.__ag_cleanup_fns.push(() => {
        disposed = true;
        if (scanTimer) {
          clearTimeout(scanTimer);
          scanTimer = null;
        }
        cancelScheduledFastReconcile();
        for (const rafId of pendingRafs) {
          try {
            if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
            else clearTimeout(rafId);
          } catch {}
        }
        pendingRafs.clear();
        isAccepting = false;
        if (observer) observer.disconnect();
        document.removeEventListener('keydown', onKeyDown, true);
        document.removeEventListener('compositionstart', onCompositionStart, true);
        document.removeEventListener('compositionend', onCompositionEnd, true);
        document.removeEventListener('input', onInput, true);
        document.removeEventListener('focusin', onFocusIn, true);
        if (typeof window.removeEventListener === 'function') {
          window.removeEventListener('ag-route-change', onNavigationChange);
          window.removeEventListener('popstate', onNavigationChange);
          window.removeEventListener('hashchange', onNavigationChange);
        }
        for (const st of paneStates.values()) {
          clearInflightState(st);
          clearRetryState(st);
          clearManualFeedback(st);
        }
        paneStates.clear();
        scopeSuggestionCache.clear();
        dismissedFingerprints.clear();
        for (const ov of createdOverlays) {
          if (ov.parentElement) ov.parentElement.removeAttribute(HAS_SUGGESTION_ATTR);
          ov.remove();
        }
        createdOverlays.clear();
        for (const btn of createdManualBtns) {
          btn.remove();
        }
        createdManualBtns.clear();
        cleanupPromptSuggestionsDom();
      });
    })();
  }
