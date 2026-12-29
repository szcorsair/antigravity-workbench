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
  //
  // Smart Scroll Position Healer:
  // 1. Tracks genuine user mid-conversation reading per cascadeId (wheel/touch/keyboard/scrollbar/nav
  //    interactions that leave `[data-testid="autoscroll-viewport"]` >120px above the bottom).
  // 2. If the user parked mid-conversation, preserves that exact scrollTop across chat switches
  //    (clamping genuine top-of-long-chat reading to 1px so native restore engages cleanly).
  // 3. Otherwise (user was at bottom, chat was running/short/unloaded, or user scrolled back to
  //    bottom / sent a new message), marks the entry with a sentinel `firstStepIndex` so switching
  //    back always lands at the latest message with native `AutoScroll` follow-bottom active.
  if (typeof window.__ag_scroll_healer_cleanup === 'function') {
    try {
      window.__ag_scroll_healer_cleanup();
    } catch (e) {}
    window.__ag_scroll_healer_cleanup = null;
  }

  if (MODULES.deadlockHealer !== false) {
    const SCROLL_SENTINEL_FIRST_STEP_INDEX = Number.MAX_SAFE_INTEGER;
    const SCROLL_ACTION_TYPE = 'conversation/setConversationScrollPosition';
    const MIDWAY_BOTTOM_THRESHOLD_PX = 120;
    const USER_SCROLL_INTENT_WINDOW_MS = 1800;
    const MAX_TRACKED_READING_STATES = 200;
    const NAV_SCROLL_KEYS = new Set([
      'PageUp',
      'PageDown',
      'ArrowUp',
      'ArrowDown',
      'Home',
      'End',
      ' '
    ]);

    let unsubscribeStore = null;
    let attachTimer = null;
    let attachAttempts = 0;
    let isSanitizing = false;
    let lastSeenScrollPositions = null;
    let didInitialActiveRescue = false;
    let activePointerViewport = null;

    // cascadeId -> { scrollTop: number, updatedAt: number }
    const readingStates = new Map();
    const intentUntilByViewport = new WeakMap();

    const setReadingState = (cid, scrollTop) => {
      if (!cid) return;
      const clampedTop = Math.max(1, Math.round(Number(scrollTop) || 1));
      if (readingStates.has(cid)) readingStates.delete(cid);
      readingStates.set(cid, { scrollTop: clampedTop, updatedAt: Date.now() });
      while (readingStates.size > MAX_TRACKED_READING_STATES) {
        const oldestKey = readingStates.keys().next().value;
        if (oldestKey === undefined) break;
        readingStates.delete(oldestKey);
      }
    };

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

    const getActiveCascadeIdFromStore = (store) => {
      const s = store || resolveConversationReduxStore();
      if (!s) return '';
      try {
        const conv = s.getState() && s.getState().conversation;
        return conv && conv.convoState && conv.convoState.type === 'active'
          ? String(conv.convoState.cascadeId || '')
          : '';
      } catch (e) {
        return '';
      }
    };

    const resolveViewportCascadeId = (vp, store) => {
      if (vp && typeof vp.closest === 'function') {
        const host = vp.closest('[data-cascade-id]');
        if (host && typeof host.getAttribute === 'function') {
          const attrCid = String(host.getAttribute('data-cascade-id') || '').trim();
          if (attrCid) return attrCid;
        }
      }
      return getActiveCascadeIdFromStore(store);
    };

    const findViewportForTarget = (target) => {
      if (!target || typeof target.closest !== 'function') return null;
      if (target.closest('[data-testid="agent-input-box"]')) return null;
      const directVp = target.closest('[data-testid="autoscroll-viewport"]');
      if (directVp) return directVp;
      const convView = target.closest('[data-testid="conversation-view"]');
      if (convView && typeof convView.querySelector === 'function') {
        return convView.querySelector('[data-testid="autoscroll-viewport"]');
      }
      return null;
    };

    const markViewportUserIntent = (vp, durationMs = USER_SCROLL_INTENT_WINDOW_MS) => {
      if (!vp || typeof vp !== 'object') return;
      intentUntilByViewport.set(vp, Date.now() + durationMs);
    };

    const isEditableElement = (el) => {
      if (!el || typeof el !== 'object') return false;
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (el.isContentEditable === true) return true;
      if (typeof el.getAttribute === 'function' && el.getAttribute('contenteditable') === 'true') {
        return true;
      }
      if (typeof el.closest === 'function' && el.closest('[data-testid="agent-input-box"]')) {
        return true;
      }
      return false;
    };

    const dispatchSentinelForCascade = (store, cid) => {
      if (!store || !cid || isSanitizing) return;
      let st;
      try {
        st = store.getState();
      } catch (e) {
        return;
      }
      const conv = st && st.conversation;
      const sp = conv && conv.scrollPositions;
      if (!sp || !Object.prototype.hasOwnProperty.call(sp, cid)) return;
      const deletingCounts = (conv && conv.deletingCascadeCounts) || {};
      const notFoundIds = Array.isArray(conv && conv.notFoundCascadeIds) ? conv.notFoundCascadeIds : [];
      if ((deletingCounts[cid] || 0) > 0 || notFoundIds.includes(cid)) return;
      const entry = sp[cid];
      if (entry && entry.firstStepIndex === SCROLL_SENTINEL_FIRST_STEP_INDEX) return;

      isSanitizing = true;
      try {
        store.dispatch({
          type: SCROLL_ACTION_TYPE,
          payload: {
            cascadeId: cid,
            scrollTop: 0,
            firstStepIndex: SCROLL_SENTINEL_FIRST_STEP_INDEX,
            wasFollowingBottomAtIdle: true,
            totalStepsLength: 0
          }
        });
      } catch (e) {
      } finally {
        try {
          const nextSt = store.getState();
          lastSeenScrollPositions =
            (nextSt && nextSt.conversation && nextSt.conversation.scrollPositions) || sp;
        } catch (e) {
          lastSeenScrollPositions = sp;
        }
        isSanitizing = false;
      }
    };

    const clearReadingStateAndHeal = (cid) => {
      if (!cid || !readingStates.has(cid)) return;
      readingStates.delete(cid);
      const store = resolveConversationReduxStore();
      if (store) {
        dispatchSentinelForCascade(store, cid);
      }
    };

    const onWheelCapture = (e) => {
      if (MODULES.deadlockHealer === false) return;
      const vp = findViewportForTarget(e && e.target);
      if (vp) markViewportUserIntent(vp);
    };

    const onTouchMoveCapture = (e) => {
      if (MODULES.deadlockHealer === false) return;
      const vp = findViewportForTarget(e && e.target);
      if (vp) markViewportUserIntent(vp);
    };

    const onPointerDownCapture = (e) => {
      if (MODULES.deadlockHealer === false) return;
      const target = e && e.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('[data-testid="agent-input-box"]')) return;
      const convView = target.closest('[data-testid="conversation-view"]');
      if (!convView || typeof convView.querySelector !== 'function') return;
      const vp = convView.querySelector('[data-testid="autoscroll-viewport"]');
      if (!vp) return;
      // Clicking custom scrollbar, navigator rail, jump-to-top/bottom buttons, or native scrollbar gutter
      const isOutsideStepContent = !target.closest('[data-step-list]');
      const isViewportGutter = target === vp && Number(vp.offsetWidth || 0) > Number(vp.clientWidth || 0);
      if (isOutsideStepContent || isViewportGutter) {
        activePointerViewport = vp;
        markViewportUserIntent(vp, 2500);
      }
    };

    const onPointerEndCapture = () => {
      if (activePointerViewport) {
        markViewportUserIntent(activePointerViewport, 800);
        activePointerViewport = null;
      }
    };

    const onKeyDownCapture = (e) => {
      if (MODULES.deadlockHealer === false || !e) return;
      const target = e.target;
      if (
        e.key === 'Enter' &&
        !e.shiftKey &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.isComposing &&
        target &&
        typeof target.closest === 'function' &&
        target.closest('[data-testid="agent-input-box"]')
      ) {
        const convView = target.closest('[data-testid="conversation-view"]');
        const vp = convView && convView.querySelector ? convView.querySelector('[data-testid="autoscroll-viewport"]') : null;
        const cid = resolveViewportCascadeId(vp, null);
        if (cid) clearReadingStateAndHeal(cid);
        return;
      }
      if (!NAV_SCROLL_KEYS.has(e.key)) return;
      if (isEditableElement(target)) return;
      const vp =
        findViewportForTarget(target) ||
        (typeof document !== 'undefined' && document.querySelector
          ? document.querySelector('[data-testid="autoscroll-viewport"]')
          : null);
      if (vp) markViewportUserIntent(vp);
    };

    const onScrollCapture = (e) => {
      if (MODULES.deadlockHealer === false || !e) return;
      const vp = e.target;
      if (
        !vp ||
        typeof vp.getAttribute !== 'function' ||
        vp.getAttribute('data-testid') !== 'autoscroll-viewport'
      ) {
        return;
      }
      const cid = resolveViewportCascadeId(vp, null);
      if (!cid) return;

      const scrollTop = Math.max(0, Number(vp.scrollTop) || 0);
      const scrollHeight = Math.max(0, Number(vp.scrollHeight) || 0);
      const clientHeight = Math.max(0, Number(vp.clientHeight) || 0);
      const maxScroll = Math.max(0, scrollHeight - clientHeight);
      const distFromBottom = Math.max(0, maxScroll - scrollTop);
      const now = Date.now();
      const hasUserIntent =
        activePointerViewport === vp || (intentUntilByViewport.get(vp) || 0) >= now;
      const existing = readingStates.get(cid);

      if (hasUserIntent) {
        if (maxScroll > MIDWAY_BOTTOM_THRESHOLD_PX && distFromBottom > MIDWAY_BOTTOM_THRESHOLD_PX) {
          setReadingState(cid, scrollTop);
        } else {
          clearReadingStateAndHeal(cid);
        }
        return;
      }

      if (existing) {
        // Only clear an existing midway reading bookmark without direct user scroll intent when
        // the rendered content is already tall enough to have surpassed the saved offset AND the
        // viewport has genuinely been scrolled back to the bottom (e.g. programmatic scroll-to-bottom).
        if (
          distFromBottom <= MIDWAY_BOTTOM_THRESHOLD_PX &&
          maxScroll >= Math.max(MIDWAY_BOTTOM_THRESHOLD_PX + 1, existing.scrollTop)
        ) {
          clearReadingStateAndHeal(cid);
        }
      }
    };

    const rescuePinnedTopActiveViewportOnce = (conv) => {
      if (didInitialActiveRescue) return;
      didInitialActiveRescue = true;
      try {
        const activeCid =
          conv && conv.convoState && conv.convoState.type === 'active'
            ? conv.convoState.cascadeId
            : '';
        if (!activeCid || readingStates.has(activeCid)) return;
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
      const patches = [];
      const keys = Object.keys(sp);
      for (let i = 0; i < keys.length; i++) {
        const cid = keys[i];
        if (!cid) continue;
        if ((deletingCounts[cid] || 0) > 0) continue;
        if (notFoundIds.includes(cid)) continue;
        const entry = sp[cid];
        if (!entry || typeof entry !== 'object') continue;

        const savedRead = readingStates.get(cid);
        if (savedRead) {
          const desiredTop = Math.max(1, Math.round(savedRead.scrollTop || entry.scrollTop || 1));
          const desiredFirstStep =
            entry.firstStepIndex === SCROLL_SENTINEL_FIRST_STEP_INDEX
              ? 0
              : Math.max(0, Number(entry.firstStepIndex) || 0);
          const desiredTotalSteps = Math.max(0, Number(entry.totalStepsLength) || 0);
          const alreadyPreserved =
            Number(entry.scrollTop || 0) > 0 &&
            entry.firstStepIndex === desiredFirstStep &&
            entry.wasFollowingBottomAtIdle === false &&
            Math.abs(Number(entry.scrollTop || 0) - desiredTop) <= 1;
          if (!alreadyPreserved) {
            patches.push({
              cascadeId: cid,
              scrollTop: desiredTop,
              firstStepIndex: desiredFirstStep,
              wasFollowingBottomAtIdle: false,
              totalStepsLength: desiredTotalSteps
            });
          }
        } else if (entry.firstStepIndex !== SCROLL_SENTINEL_FIRST_STEP_INDEX) {
          patches.push({
            cascadeId: cid,
            scrollTop: 0,
            firstStepIndex: SCROLL_SENTINEL_FIRST_STEP_INDEX,
            wasFollowingBottomAtIdle: true,
            totalStepsLength: 0
          });
        }
      }

      if (patches.length === 0) {
        lastSeenScrollPositions = sp;
        return 0;
      }

      isSanitizing = true;
      let healed = 0;
      try {
        for (let i = 0; i < patches.length; i++) {
          store.dispatch({
            type: SCROLL_ACTION_TYPE,
            payload: patches[i]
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

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('wheel', onWheelCapture, { capture: true, passive: true });
      document.addEventListener('touchmove', onTouchMoveCapture, { capture: true, passive: true });
      document.addEventListener('pointerdown', onPointerDownCapture, { capture: true, passive: true });
      document.addEventListener('pointerup', onPointerEndCapture, { capture: true, passive: true });
      document.addEventListener('pointercancel', onPointerEndCapture, { capture: true, passive: true });
      document.addEventListener('keydown', onKeyDownCapture, true);
      document.addEventListener('scroll', onScrollCapture, { capture: true, passive: true });
    }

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
        document.removeEventListener('wheel', onWheelCapture, true);
        document.removeEventListener('touchmove', onTouchMoveCapture, true);
        document.removeEventListener('pointerdown', onPointerDownCapture, true);
        document.removeEventListener('pointerup', onPointerEndCapture, true);
        document.removeEventListener('pointercancel', onPointerEndCapture, true);
        document.removeEventListener('keydown', onKeyDownCapture, true);
        document.removeEventListener('scroll', onScrollCapture, true);
      }
      activePointerViewport = null;
      readingStates.clear();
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
