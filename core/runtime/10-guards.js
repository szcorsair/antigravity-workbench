/**
 * Part 10: TanStack Router Settings Deadlock Healer & Conversation Scroll Position Healer
 */
  if (typeof IS_SWARM_PLUGIN_FRAME === 'undefined' || !IS_SWARM_PLUGIN_FRAME) {
  // Neutralize any legacy zoomShortcuts keydown hook left in long-lived windows;
  // official Antigravity (dist/hubZoom.js + dist/menu.js) handles zoom natively.
  window.__ag_zoom_keydown_fn = null;

  window.__ag_settings_click_fn = (e) => {
    if (MODULES.deadlockHealer === false) return;
    const btn = e.target && e.target.closest && e.target.closest('[data-testid="settings-button"]');
    if (!btn) return;

    const hasDialog = !!document.querySelector('[role="dialog"]');
    const urlHasSettings = window.location.search.includes('settingsOpen=true');

    if (!hasDialog && urlHasSettings) {
      const url = new URL(window.location.href);
      url.searchParams.delete('settingsOpen');
      url.searchParams.delete('settingsScreen');
      url.searchParams.delete('settingsProjectId');
      url.searchParams.delete('settingsSection');
      url.searchParams.delete('settingsLocationId');
      window.history.replaceState(window.history.state, '', url.toString());
    }
  };

  if (!window.__ag_settings_guard_installed) {
    window.__ag_settings_guard_installed = true;
    document.addEventListener(
      'click',
      (e) => {
        if (typeof window.__ag_settings_click_fn === 'function') {
          window.__ag_settings_click_fn(e);
        }
      },
      true
    );
  }

  // Official Antigravity (v2.43.x) saves conversation.scrollPositions on unmount with
  // `wasFollowingBottomAtIdle: isFollowing && isIdle` and restores old `scrollTop` (often 0)
  // whenever `!wasFollowingBottomAtIdle || saved.totalStepsLength !== currentSteps`, disabling
  // `initialAutoScroll` and pinning switched chats to the top or a stale mid-stream offset.
  // Marking cached entries with a sentinel `firstStepIndex` causes `ConversationView` to resolve
  // `storedScrollPosition` as `undefined` on switch-in so native `AutoScroll` starts at bottom
  // while keeping manual scroll-up inside the active conversation untouched.
  if (typeof window.__ag_scroll_healer_cleanup === 'function') {
    try {
      window.__ag_scroll_healer_cleanup();
    } catch (e) {}
    window.__ag_scroll_healer_cleanup = null;
  }

  if (MODULES.deadlockHealer !== false) {
    const SCROLL_SENTINEL_FIRST_STEP_INDEX = Number.MAX_SAFE_INTEGER;
    const SCROLL_ACTION_TYPE = 'conversation/setConversationScrollPosition';
    let unsubscribeStore = null;
    let attachTimer = null;
    let attachAttempts = 0;
    let isSanitizing = false;
    let lastSeenScrollPositions = null;
    let didInitialActiveRescue = false;

    const isConversationReduxStore = (store) => {
      if (
        !store ||
        typeof store.getState !== 'function' ||
        typeof store.dispatch !== 'function' ||
        typeof store.subscribe !== 'function'
      ) {
        return false;
      }
      try {
        const st = store.getState();
        return Boolean(
          st &&
            typeof st === 'object' &&
            st.conversation &&
            typeof st.conversation === 'object' &&
            'scrollPositions' in st.conversation
        );
      } catch (e) {
        return false;
      }
    };

    const resolveConversationReduxStore = () => {
      if (isConversationReduxStore(window.__ag_redux_store)) {
        return window.__ag_redux_store;
      }
      if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
        return null;
      }
      const inspectFiber = (fiber) => {
        if (!fiber) return null;
        const props = fiber.memoizedProps;
        const candidates = [props && props.value && props.value.store, props && props.store];
        for (let dep = fiber.dependencies && fiber.dependencies.firstContext; dep; dep = dep.next) {
          const val = dep.memoizedValue || (dep.context && dep.context._currentValue);
          candidates.push(val && val.store, val);
        }
        for (let i = 0; i < candidates.length; i++) {
          if (isConversationReduxStore(candidates[i])) return candidates[i];
        }
        return null;
      };
      const getFiber = (el) => {
        if (!el || typeof el !== 'object') return null;
        const keys = Object.keys(el);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          if (
            k.startsWith('__reactFiber$') ||
            k.startsWith('__reactInternalInstance$') ||
            k.startsWith('__reactContainer$')
          ) {
            return el[k];
          }
        }
        return null;
      };
      const selectors = [
        '[data-testid="autoscroll-viewport"]',
        '[data-testid="conversation-list-sidebar"]',
        '#root'
      ];
      for (let s = 0; s < selectors.length; s++) {
        const el = document.querySelector(selectors[s]);
        const seed = getFiber(el);
        const root = (seed && seed.stateNode && seed.stateNode.current) || seed;
        if (!root) continue;
        for (let f = root; f; f = f.return) {
          const found = inspectFiber(f);
          if (found) {
            window.__ag_redux_store = found;
            return found;
          }
        }
        const queue = [{ fiber: root, depth: 0 }];
        for (let q = 0; q < queue.length && q < 500; q++) {
          const item = queue[q];
          const found = inspectFiber(item.fiber);
          if (found) {
            window.__ag_redux_store = found;
            return found;
          }
          if (item.depth >= 8) continue;
          for (let child = item.fiber.child; child; child = child.sibling) {
            queue.push({ fiber: child, depth: item.depth + 1 });
          }
        }
      }
      return null;
    };

    const rescuePinnedTopActiveViewportOnce = (conv) => {
      if (didInitialActiveRescue) return;
      didInitialActiveRescue = true;
      try {
        const activeCid =
          conv && conv.convoState && conv.convoState.type === 'active'
            ? conv.convoState.cascadeId
            : '';
        if (!activeCid) return;
        const entry = conv.scrollPositions && conv.scrollPositions[activeCid];
        if (!entry || typeof entry !== 'object') return;
        const wasCorruptedTop =
          entry.firstStepIndex !== SCROLL_SENTINEL_FIRST_STEP_INDEX &&
          entry.wasFollowingBottomAtIdle === false &&
          Number(entry.scrollTop) <= 2;
        if (!wasCorruptedTop) return;
        if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
        const vp = document.querySelector('[data-testid="autoscroll-viewport"]');
        if (!vp || vp.scrollTop > 2) return;
        const maxTop = Number(vp.scrollHeight || 0) - Number(vp.clientHeight || 0);
        if (maxTop <= 20) return;
        if (typeof vp.scrollTo === 'function') {
          vp.scrollTo({ top: vp.scrollHeight, behavior: 'instant' });
        } else {
          vp.scrollTop = vp.scrollHeight;
        }
      } catch (e) {}
    };

    const sanitizeScrollPositions = (store) => {
      if (isSanitizing || MODULES.deadlockHealer === false) return 0;
      let st;
      try {
        st = store.getState();
      } catch (e) {
        return 0;
      }
      const conv = st && st.conversation;
      const sp = conv && conv.scrollPositions;
      if (!sp || typeof sp !== 'object') return 0;
      if (!didInitialActiveRescue) {
        rescuePinnedTopActiveViewportOnce(conv);
      }
      if (sp === lastSeenScrollPositions) return 0;

      const deletingCounts = (conv && conv.deletingCascadeCounts) || {};
      const notFoundIds = Array.isArray(conv && conv.notFoundCascadeIds) ? conv.notFoundCascadeIds : [];
      const pendingIds = [];
      const keys = Object.keys(sp);
      for (let i = 0; i < keys.length; i++) {
        const cid = keys[i];
        if (!cid) continue;
        if ((deletingCounts[cid] || 0) > 0) continue;
        if (notFoundIds.includes(cid)) continue;
        const entry = sp[cid];
        if (entry && typeof entry === 'object' && entry.firstStepIndex !== SCROLL_SENTINEL_FIRST_STEP_INDEX) {
          pendingIds.push(cid);
        }
      }

      if (pendingIds.length === 0) {
        lastSeenScrollPositions = sp;
        return 0;
      }

      isSanitizing = true;
      let healed = 0;
      try {
        for (let i = 0; i < pendingIds.length; i++) {
          store.dispatch({
            type: SCROLL_ACTION_TYPE,
            payload: {
              cascadeId: pendingIds[i],
              scrollTop: 0,
              firstStepIndex: SCROLL_SENTINEL_FIRST_STEP_INDEX,
              wasFollowingBottomAtIdle: true,
              totalStepsLength: 0
            }
          });
          healed++;
        }
      } catch (e) {
      } finally {
        try {
          const nextState = store.getState();
          lastSeenScrollPositions =
            (nextState && nextState.conversation && nextState.conversation.scrollPositions) || sp;
        } catch (e) {
          lastSeenScrollPositions = sp;
        }
        isSanitizing = false;
      }
      return healed;
    };

    const tryAttachScrollHealer = () => {
      if (unsubscribeStore || MODULES.deadlockHealer === false) return true;
      const store = resolveConversationReduxStore();
      if (!store) return false;
      if (attachTimer) {
        clearInterval(attachTimer);
        attachTimer = null;
      }
      sanitizeScrollPositions(store);
      unsubscribeStore = store.subscribe(() => {
        sanitizeScrollPositions(store);
      });
      return true;
    };

    const onUserInteractionRetry = () => {
      if (tryAttachScrollHealer() && typeof document !== 'undefined' && document.removeEventListener) {
        document.removeEventListener('pointerdown', onUserInteractionRetry, true);
        document.removeEventListener('keydown', onUserInteractionRetry, true);
      }
    };

    const cleanupScrollHealer = () => {
      if (attachTimer) {
        clearInterval(attachTimer);
        attachTimer = null;
      }
      if (typeof unsubscribeStore === 'function') {
        try {
          unsubscribeStore();
        } catch (e) {}
        unsubscribeStore = null;
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('pointerdown', onUserInteractionRetry, true);
        document.removeEventListener('keydown', onUserInteractionRetry, true);
      }
      lastSeenScrollPositions = null;
      isSanitizing = false;
    };

    window.__ag_scroll_healer_cleanup = cleanupScrollHealer;
    if (Array.isArray(window.__ag_cleanup_fns)) {
      window.__ag_cleanup_fns.push(() => {
        cleanupScrollHealer();
        if (window.__ag_scroll_healer_cleanup === cleanupScrollHealer) {
          window.__ag_scroll_healer_cleanup = null;
        }
      });
    }

    if (!tryAttachScrollHealer()) {
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('pointerdown', onUserInteractionRetry, true);
        document.addEventListener('keydown', onUserInteractionRetry, true);
      }
      attachTimer = setInterval(() => {
        attachAttempts++;
        if (tryAttachScrollHealer() || attachAttempts >= 40) {
          if (attachTimer) {
            clearInterval(attachTimer);
            attachTimer = null;
          }
        }
      }, 250);
    }
  }
  }
