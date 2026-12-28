/**
 * Part 68: Sidebar Project Organizer (Categories Tree + Project Hibernation)
 * Renders a 2-level collapsible tree (Category -> Project -> Conversations) and
 * a dedicated Hibernated tab above Antigravity's native sidebar without touching
 * client data or interfering with the native virtualized list.
 */
  function cleanupProjectOrganizerDom() {
    try {
      for (const id of [
        'ag-project-organizer-bar',
        'ag-project-organizer-body',
        'ag-po-menu',
        'ag-po-submenu',
        'ag-po-confirm-backdrop',
        'ag-po-drag-ghost',
        'ag-po-drop-line',
        'ag-sq-header-status',
        'ag-main-header-status'
      ]) {
        const el = document.getElementById(id);
        if (el) el.remove();
      }
      document.querySelectorAll('.ag-main-header-status').forEach((el) => el.remove());
      if (document.documentElement) {
        document.documentElement.removeAttribute('data-ag-po-dragging');
      }
      document.querySelectorAll('[data-ag-po-host]').forEach((el) => {
        el.removeAttribute('data-ag-po-host');
        el.removeAttribute('data-ag-po-mode');
      });
      document.querySelectorAll('[data-ag-sq-state]').forEach((el) => el.removeAttribute('data-ag-sq-state'));
      document.querySelectorAll('[data-ag-sq-aux-state]').forEach((el) => el.removeAttribute('data-ag-sq-aux-state'));
    } catch {}
  }

  function mountProjectOrganizer() {
    if (IS_SWARM_PLUGIN_FRAME || !ENABLED || MODULES.projectOrganizer === false) {
      cleanupProjectOrganizerDom();
      return;
    }
    if (typeof document === 'undefined' || !document.body) return;

    (function initProjectOrganizer() {
      const CONV_DEFAULT_LIMIT = 6;
      // 会话对账：空闲每 2 分钟全量，活跃每 30 秒仅取首页，原生变动最多每 20 秒同步一次（实时状态优先由 Redux 与原生侧栏秒级更新）。
      const REFRESH_IDLE_MS = 120000;
      const REFRESH_ACTIVE_MS = 30000;
      const NATIVE_SYNC_INTERVAL_MS = 20000;
      // 本地状态和路由每秒探测，窗口隐藏时跳过。
      const ROUTE_INTERVAL_MS = 1000;
      const LIVE_PROBE_INTERVAL_MS = 1000;
      const ACTIVE_DONE_HOLD_MS = 12000;
      const VISIBILITY_DONE_HOLD_MS = 5000;
      const SIDE_ACTIVE_DONE_HOLD_MS = 10000;
      const SIDE_ACK_DONE_HOLD_MS = 4500;
      const SIDE_FORK_TRACK_WINDOW_MS = 15 * 60 * 1000;
      const SIDE_MAX_SUBS = 12;
      const RECENT_TRANSITION_WINDOW_MS = 10000;
      const LONG_PRESS_MS = 240;
      const PRESS_MOVE_SLOP = 6;
      const AUTO_SCROLL_EDGE = 36;
      const VALID_ID_RE = /^[a-zA-Z0-9._:~-]{1,200}$/;

      const runtimeState =
        window.__ag_po_runtime_state && typeof window.__ag_po_runtime_state === 'object'
          ? window.__ag_po_runtime_state
          : (window.__ag_po_runtime_state = {
              prevRun: Object.create(null),
              runStartedAt: Object.create(null),
              completed: Object.create(null),
              nativeSawRunning: Object.create(null),
              lastTransitionAt: 0,
              sidePrevRun: Object.create(null),
              sideStartedAt: Object.create(null),
              sideCompleted: Object.create(null),
              sideOwners: Object.create(null)
            });
      if (!runtimeState.prevRun || typeof runtimeState.prevRun !== 'object') {
        runtimeState.prevRun = Object.create(null);
      }
      if (!runtimeState.runStartedAt || typeof runtimeState.runStartedAt !== 'object') {
        runtimeState.runStartedAt = Object.create(null);
      }
      if (!runtimeState.lastRunMeta || typeof runtimeState.lastRunMeta !== 'object') {
        runtimeState.lastRunMeta = Object.create(null);
      }
      if (!runtimeState.completed || typeof runtimeState.completed !== 'object') {
        runtimeState.completed = Object.create(null);
      }
      if (!runtimeState.nativeSawRunning || typeof runtimeState.nativeSawRunning !== 'object') {
        runtimeState.nativeSawRunning = Object.create(null);
      }
      if (!runtimeState.sidePrevRun || typeof runtimeState.sidePrevRun !== 'object') {
        runtimeState.sidePrevRun = Object.create(null);
      }
      if (!runtimeState.sideStartedAt || typeof runtimeState.sideStartedAt !== 'object') {
        runtimeState.sideStartedAt = Object.create(null);
      }
      if (!runtimeState.sideCompleted || typeof runtimeState.sideCompleted !== 'object') {
        runtimeState.sideCompleted = Object.create(null);
      }
      if (!runtimeState.sideOwners || typeof runtimeState.sideOwners !== 'object') {
        runtimeState.sideOwners = Object.create(null);
      }

      let disposed = false;
      let reqSeq = 0;
      let localConfigVersion = 0;
      const pendingReqs = new Map();
      let mountObserver = null;
      let mountRaf = 0;
      let mountedBar = null;
      let mountedBody = null;
      let nativeSidebarObserver = null;
      let nativeObservedEl = null;
      let nativeObsTimer = null;
      let refreshTimer = null;
      let liveProbeTimer = null;
      let routeTimer = null;
      const nameSaveTimers = new Map();
      let cloudConfigVersion = 0;
      let pendingCloudConfig = null;
      let chooseCreateLocation = false;
      const collapseKey = 'ag_po_collapsed_envs_v1';
      const collapsedEnvs = new Set();
      try {
        const saved = JSON.parse(window.localStorage?.getItem(collapseKey) ?? '[]');
        if (Array.isArray(saved)) {
          for (const id of saved) {
            if (typeof id === 'string') collapsedEnvs.add(id);
          }
        }
      } catch (error) {
        console.warn('[分类卡] 无法读取大区折叠状态', error.message);
      }

      function setEnvCollapsed(location, collapsed) {
        if (collapsed === collapsedEnvs.has(location)) return;
        if (collapsed) collapsedEnvs.add(location);
        else collapsedEnvs.delete(location);
        try {
          window.localStorage?.setItem(collapseKey, JSON.stringify([...collapsedEnvs]));
        } catch (error) {
          console.warn('[分类卡] 仅在当前窗口记住折叠状态', error.message);
        }
      }
      let editingLocation = '';
      let locationsSubscription;
      let reduxSubscription;
      let reduxTimer;
      let lastPathname = '';
      let lastActiveConvId = '';
      let activeConvEnteredAt = 0;
      let lastLiveSig = '';
      let lastNativeSyncAt = 0;
      let lastRenderedBarHtml = '';
      let lastRenderedBodyHtml = '';
      let isRefreshing = false;
      let refreshIsManual = false;
      let queuedRefreshPages = 0;
      let queuedManualRefresh = false;
      let lsAvailable = true;
      let conversations = [];
      let cachedRouter = null;
      let cachedProjectManagementService = null;
      let cachedStorageService = null;
      let cachedReduxStore = null;
      let cachedFeatureRegistry = null;
      let cachedAgentService = null;
      let cachedTrajectoryRegistry = null;
      const sideQuestionSubs = new Map();
      let sideEventTimer = null;
      let lastSideHeaderSig = '';

      // Transient UI state (not persisted)
      let creatingCategory = false;
      let createAssignProjectId = '';
      let renamingCatId = '';
      let renamingConvId = '';
      let openMenu = null; // { type: 'project'|'category'|'conversation'|'view'|'mode'|'env', id, anchorId, anchorEl, rowEl, refreshView }
      let lastToolbarState = { hibCount: 0, modeStates: { categories: '', hibernated: '' }, envStates: new Map() };
      let submenuCloseTimer = null;
      let activeSubmenuParentId = '';
      const showAllConvsForProject = new Set();
      const localConvOverrides = new Map(); // convId -> { title?, pinned?, archived?, markedAsUnread?, deleted?, expiresAt }
      let dragState = null;
      let suppressClickUntil = 0;
      let pendingSyncConfig = null;

      function isDragActive() {
        return Boolean(dragState && dragState.phase === 'active');
      }

      function parseRemoteControlScopedId(id) {
        if (typeof id !== 'string' || !VALID_ID_RE.test(id)) return null;
        const match = /^rc~([^~]+)~(.+)$/.exec(id);
        if (!match || match[2].startsWith('rc~')) return null;
        return { locationId: 'rc~' + match[1], peerId: match[1], nativeId: match[2] };
      }

      function isRemoteControlScopedId(id) {
        return parseRemoteControlScopedId(id) !== null;
      }

      function qualifyRemoteControlId(locationId, nativeId) {
        if (typeof nativeId !== 'string' || !VALID_ID_RE.test(nativeId)) return '';
        if (!locationId || locationId === 'local') return nativeId;
        const id = nativeId.startsWith('rc~') ? nativeId : locationId + '~' + nativeId;
        return parseRemoteControlScopedId(id)?.locationId === locationId ? id : '';
      }

      function stripRemotePrefixFromOrganizerConfig(raw, locationId) {
        return normalizeLocalConfig(raw, (id) => {
          if (!id.startsWith('rc~')) return id;
          const parsed = parseRemoteControlScopedId(id);
          return parsed && (!locationId || parsed.locationId === locationId) ? parsed.nativeId : '';
        });
      }

      function scopeOrganizerConfigToLocation(raw, locationId) {
        return normalizeLocalConfig(raw, id => qualifyRemoteControlId(locationId, id));
      }

      function normalizeLocalConfig(raw, mapId = id => id) {
        const src = raw && typeof raw === 'object' ? raw : {};
        const viewMode =
          src.viewMode === 'hibernated' || src.viewMode === 'native' ? src.viewMode : 'categories';
        const categories = [];
        const catIds = new Set();
        if (Array.isArray(src.categories)) {
          for (let i = 0; i < src.categories.length; i++) {
            const c = src.categories[i];
            if (!c || typeof c !== 'object') continue;
            const id = String(c.id || '').trim();
            const name = String(c.name || '').trim().slice(0, 48);
            if (!id || !name || !VALID_ID_RE.test(id) || catIds.has(id)) continue;
            catIds.add(id);
            categories.push({ id, name, collapsed: Boolean(c.collapsed) });
            if (categories.length >= 64) break;
          }
        }
        const hibernatedCategoryIds = [];
        const seenHibCats = new Set();
        if (Array.isArray(src.hibernatedCategoryIds)) {
          for (let i = 0; i < src.hibernatedCategoryIds.length; i++) {
            const cid = typeof src.hibernatedCategoryIds[i] === 'string' ? src.hibernatedCategoryIds[i].trim() : '';
            if (!cid || !catIds.has(cid) || seenHibCats.has(cid)) continue;
            seenHibCats.add(cid);
            hibernatedCategoryIds.push(cid);
            if (hibernatedCategoryIds.length >= 64) break;
          }
        }
        const projectCategory = {};
        if (src.projectCategory && typeof src.projectCategory === 'object') {
          for (const [k, v] of Object.entries(src.projectCategory)) {
            const pid = mapId(k.trim());
            const cid = String(v || '').trim();
            if (pid && VALID_ID_RE.test(pid) && catIds.has(cid)) {
              projectCategory[pid] = cid;
            }
          }
        }
        const dedupIds = (arr, limit) => {
          const out = [];
          const seen = new Set();
          if (!Array.isArray(arr)) return out;
          for (let i = 0; i < arr.length; i++) {
            const id = typeof arr[i] === 'string' ? mapId(arr[i].trim()) : '';
            if (!id || !VALID_ID_RE.test(id) || seen.has(id)) continue;
            seen.add(id);
            out.push(id);
            if (out.length >= limit) break;
          }
          return out;
        };
        const projectNames = {};
        if (src.projectNames && typeof src.projectNames === 'object') {
          for (const [k, v] of Object.entries(src.projectNames)) {
            const pid = mapId(k.trim());
            const nm = String(v || '').trim().slice(0, 120);
            if (pid && nm && VALID_ID_RE.test(pid)) projectNames[pid] = nm;
          }
        }
        return {
          viewMode,
          categories,
          hibernatedCategoryIds,
          projectCategory,
          projectOrder: dedupIds(src.projectOrder, 512),
          hibernatedProjectIds: dedupIds(src.hibernatedProjectIds, 256),
          expandedProjectIds: dedupIds(src.expandedProjectIds, 128),
          uncategorizedCollapsed: Boolean(src.uncategorizedCollapsed),
          projectNames
        };
      }

      function cleanLocalConfig(raw) {
        return normalizeLocalConfig(raw, id => id.startsWith('rc~') ? '' : id);
      }

      let localPoConfig = cleanLocalConfig(boot.projectOrganizer || boot.userConfig?.projectOrganizer);
      let cloudPoConfig = cleanLocalConfig(boot.cloudProjectOrganizer || boot.userConfig?.cloudProjectOrganizer);
      let remoteOrganizersState = boot.remoteOrganizers || boot.userConfig?.remoteOrganizers || {};
      let viewMode = localPoConfig.viewMode;
      let poConfig = localPoConfig;
      let currentLocation = '';
      let remoteVersion = 0;
      const remoteSections = new Map();

      function matchRemotePeerForLocation(locationId, locMeta, nativeProjectIds, peers) {
        const labels = [locMeta?.label, locMeta?.name].map(v => v?.trim().toLowerCase()).filter(Boolean);
        const matches = [];
        let best = null;
        let score = 0;
        for (const peer of Object.values(peers || {})) {
          const cfg = peer.config;
          const known = new Set([...(peer.projectIds || []), ...Object.keys(cfg?.projectCategory || {}),
            ...(cfg?.projectOrder || []), ...Object.keys(cfg?.projectNames || {})]);
          const count = nativeProjectIds.filter(id => known.has(id)).length;
          if (count > score || (count && count === score && peer.locationId === locationId)) {
            best = peer;
            score = count;
          }
          if ([peer.displayLabel, peer.hostname].some(v => v && labels.includes(v.trim().toLowerCase()))) matches.push(peer);
        }
        return best || (matches.length === 1 ? matches[0] : null);
      }

      function selectedLocation() {
        return view?.env === 'env:cloud' ? 'cloud' : view?.env?.startsWith('env:rc~') ? view.env.slice(4) : '';
      }

      function organizerConfigAt(locationId) {
        if (!locationId) return localPoConfig;
        if (locationId === 'cloud') return cloudPoConfig;
        return remoteSections.get(locationId)?.config;
      }

      function selectOrganizer(locationId) {
        const config = organizerConfigAt(locationId);
        if (!config) return false;
        currentLocation = locationId;
        poConfig = config;
        return true;
      }

      function hasMeaningfulContent(cfg) {
        return Boolean(cfg?.categories?.length || cfg?.projectOrder?.length || cfg?.hibernatedProjectIds?.length ||
          Object.keys(cfg?.projectCategory ?? {}).length || Object.keys(cfg?.projectNames ?? {}).length);
      }

      function projectInventory(nativeProjects, managedProjects, convList) {
        const locations = new Map();
        const local = new Set();
        const addLocation = (id, meta) => {
          if (!locations.has(id)) locations.set(id, { id, meta, ids: new Set() });
          return locations.get(id);
        };
        for (const loc of view.deviceList) {
          if (loc.id?.startsWith('rc~')) addLocation(loc.id, loc);
        }
        if (selectedLocation().startsWith('rc~')) addLocation(selectedLocation());
        const knownRemoteLocs = new Set();
        const primaryIds = [...nativeProjects.map(p => p.id), ...managedProjects.map(p => p.id)];
        const addProjectId = (id) => {
          if (!id || !VALID_ID_RE.test(id)) return;
          const scoped = parseRemoteControlScopedId(id);
          const nativeId = scoped ? scoped.nativeId : id;
          if (!nativeId || nativeId === 'outside-of-project' || nativeId === 'default-cli-project') return;
          if (scoped) {
            knownRemoteLocs.add(scoped.locationId);
            addLocation(scoped.locationId).ids.add(nativeId);
          } else if (!id.startsWith('rc~') && projectLocation(id) !== 'cloud') {
            local.add(id);
          }
        };
        for (const id of primaryIds) addProjectId(id);
        for (const c of convList) {
          const scoped = parseRemoteControlScopedId(c?.projectId);
          if (!scoped || knownRemoteLocs.has(scoped.locationId)) continue;
          if (scoped.nativeId === 'outside-of-project' || scoped.nativeId === 'default-cli-project') continue;
          addLocation(scoped.locationId).ids.add(scoped.nativeId);
        }
        const remoteLocations = [];
        for (const { id, meta, ids } of locations.values()) {
          const projectIds = [...ids];
          const peer = matchRemotePeerForLocation(id, meta, projectIds, remoteOrganizersState.peers);
          const fallback = remoteOrganizersState.fallbackByLocation?.[id];
          // 首次配对保留独立分组，已有版本的空配置表示用户主动清空。
          const useFallback = !peer || ((peer.updatedAtMs ?? 0) === 0 &&
            !hasMeaningfulContent(peer.config) && hasMeaningfulContent(fallback?.config));
          const entry = useFallback ? fallback : peer;
          const label = meta?.label || meta?.name || peer?.displayLabel || peer?.hostname || id.slice(3);
          const previous = remoteSections.get(id);
          const config = previous && previous.entry === entry ? previous.config :
            scopeOrganizerConfigToLocation(entry?.config, id);
          remoteSections.set(id, { entry, config, label, deviceId: peer?.deviceId || '' });
          remoteLocations.push({ id, label, projectIds });
          view.environments.set('env:' + id, label);
        }
        return { localProjectIds: [...local], cloudProjectIds: [...view.cloudIds], remoteLocations };
      }

      function escHtml(s) {
        return String(s == null ? '' : s)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function formatRelTime(tsMs) {
        if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
        const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
        if (diffSec < 60) return '刚刚';
        const diffMin = Math.floor(diffSec / 60);
        if (diffMin < 60) return diffMin + '分钟前';
        const diffHr = Math.floor(diffMin / 60);
        if (diffHr < 24) return diffHr + '小时前';
        const diffDay = Math.floor(diffHr / 24);
        if (diffDay < 30) return diffDay + '天前';
        const diffMo = Math.floor(diffDay / 30);
        if (diffMo < 12) return diffMo + '个月前';
        return Math.floor(diffDay / 365) + '年前';
      }

      function extractConversationIdFromPath(pathOrHref) {
        const match = String(pathOrHref || '').match(/^\/c\/([^/?#]+)/);
        if (!match) return '';
        try {
          const id = decodeURIComponent(match[1]);
          return VALID_ID_RE.test(id) ? id : '';
        } catch (error) {
          if (error instanceof URIError) return '';
          throw error;
        }
      }

      function getActiveConversationId() {
        return extractConversationIdFromPath(window.location.pathname);
      }

      function scanNativeSidebarContexts() {
        if (
          cachedRouter &&
          cachedProjectManagementService &&
          cachedStorageService &&
          cachedReduxStore &&
          cachedFeatureRegistry &&
          cachedAgentService &&
          cachedTrajectoryRegistry
        ) {
          return;
        }
        try {
          const seed =
            document.querySelector('[data-testid="conversation-list-sidebar"]') ||
            document.querySelector('[data-testid="conversation-row-sidebar"] a[href]') ||
            document.querySelector('.bg-sidebar') ||
            document.querySelector('[data-testid="aux-pane-split"]') ||
            document.querySelector('[data-testid="side-question-tab-content"]') ||
            document.querySelector('[class*="@container/titlebar"]') ||
            document.querySelector('[data-testid="breadcrumb-segment"]');
          if (!seed) return;
          const fk = Object.keys(seed).find((k) => k.startsWith('__reactFiber'));
          if (!fk) return;
          const inspectValue = (v) => {
            if (!v || typeof v !== 'object') return;
            if (!cachedRouter && typeof v.navigate === 'function' && typeof v.buildLocation === 'function') {
              cachedRouter = v;
            }
            if (!cachedProjectManagementService) {
              if (v.core && v.core.projectManagementService) {
                cachedProjectManagementService = v.core.projectManagementService;
              } else if (typeof v.getProjectStateProvider === 'function') {
                cachedProjectManagementService = v;
              }
            }
            if (!cachedStorageService && v.core && v.core.storageService && typeof v.core.storageService.get === 'function') {
              cachedStorageService = v.core.storageService;
            }
            if (!cachedReduxStore && v.store && typeof v.store.getState === 'function') {
              cachedReduxStore = v.store;
              window.__ag_redux_store = cachedReduxStore;
            }
            if (!cachedFeatureRegistry && typeof v.get === 'function' && v.runtimeEnvironment) {
              cachedFeatureRegistry = v;
            }
            if (
              !cachedAgentService &&
              typeof v.updateConversationAnnotations === 'function' &&
              typeof v.deleteCascadeTrajectory === 'function'
            ) {
              cachedAgentService = v;
            }
            if (
              !cachedTrajectoryRegistry &&
              v.registry &&
              typeof v.registry.subscribe === 'function' &&
              typeof v.registry.peek === 'function'
            ) {
              cachedTrajectoryRegistry = v.registry;
              if (typeof window !== 'undefined' && !window.__ag_trajectories_registry) {
                window.__ag_trajectories_registry = v.registry;
              }
            }
          };
          let f = seed[fk];
          for (let i = 0; i < 160 && f; i++) {
            if (f.memoizedProps && f.memoizedProps.value) {
              inspectValue(f.memoizedProps.value);
            }
            let dep = f.dependencies && f.dependencies.firstContext;
            while (dep) {
              inspectValue(dep.memoizedValue || (dep.context && dep.context._currentValue));
              dep = dep.next;
            }
            if (
              cachedRouter &&
              cachedProjectManagementService &&
              cachedStorageService &&
              cachedReduxStore &&
              cachedFeatureRegistry &&
              cachedAgentService &&
              cachedTrajectoryRegistry
            ) {
              break;
            }
            f = f.return;
          }
        } catch {}
      }

      function findTanStackRouter() {
        if (!cachedRouter || typeof cachedRouter.navigate !== 'function') {
          cachedRouter = null;
          scanNativeSidebarContexts();
        }
        return cachedRouter && typeof cachedRouter.navigate === 'function' ? cachedRouter : null;
      }

      function findProjectManagementService() {
        if (!cachedProjectManagementService) scanNativeSidebarContexts();
        return cachedProjectManagementService;
      }

      function findStorageService() {
        if (!cachedStorageService) scanNativeSidebarContexts();
        return cachedStorageService;
      }

      function findReduxStore() {
        if (!cachedReduxStore) scanNativeSidebarContexts();
        return cachedReduxStore;
      }

      function findFeatureRegistry() {
        if (!cachedFeatureRegistry) scanNativeSidebarContexts();
        return cachedFeatureRegistry;
      }

      function findAgentService() {
        if (!cachedAgentService) scanNativeSidebarContexts();
        return cachedAgentService;
      }

      function findTrajectoryRegistry() {
        if (!cachedTrajectoryRegistry) scanNativeSidebarContexts();
        return cachedTrajectoryRegistry;
      }

      function makeProtoTimestamp(ms) {
        const safeMs = Number.isFinite(ms) ? ms : Date.now();
        const sec = Math.floor(safeMs / 1000);
        const nanos = Math.max(0, Math.floor((safeMs - sec * 1000) * 1e6));
        return {
          seconds: typeof BigInt === 'function' ? BigInt(sec) : sec,
          nanos
        };
      }

      function parseProtoTimestampMs(ts) {
        if (ts === null || ts === undefined) return 0;
        if (typeof ts === 'number') {
          return Number.isFinite(ts) && ts > 0 ? (ts < 1e12 ? Math.round(ts * 1000) : Math.round(ts)) : 0;
        }
        if (typeof ts === 'string') {
          const trimmed = ts.trim();
          if (!trimmed) return 0;
          const num = Number(trimmed);
          if (Number.isFinite(num) && num > 0) return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
          const parsed = Date.parse(trimmed);
          return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
        }
        if (typeof ts === 'object' && ts.seconds !== undefined && ts.seconds !== null) {
          const sec = Number(ts.seconds);
          if (!Number.isFinite(sec) || sec <= 0) return 0;
          const nanos = Number(ts.nanos || 0);
          return Math.round(sec * 1000 + (Number.isFinite(nanos) ? nanos / 1e6 : 0));
        }
        return 0;
      }

      function getMainUserInputKey(cid, reduxState) {
        const sum = reduxState?.trajectorySummaries?.summaries?.[cid] || getReduxSummary(cid);
        const time = sum?.lastUserInputTime;
        const inputMs = parseProtoTimestampMs(time);
        if (!inputMs || sum?.lastUserInputStepIndex == null) return '';
        return String(sum.lastUserInputStepIndex) + ':' + inputMs;
      }

      function resolveMainRunStartMs(cid, prevState, now, reduxState) {
        const existing = Number(runtimeState.runStartedAt[cid] || 0);
        if (existing > 0 && existing <= now + 5000) return existing;
        if (prevState === 'idle') {
          const meta = runtimeState.lastRunMeta[cid];
          const key = getMainUserInputKey(cid, reduxState);
          if (key && meta?.userInputKey === key && now - meta.endedAt <= 5 * 60 * 1000) {
            return meta.startedAt;
          }
          return now;
        }
        const sum =
          (reduxState && reduxState.trajectorySummaries && reduxState.trajectorySummaries.summaries
            ? reduxState.trajectorySummaries.summaries[cid]
            : null) || getReduxSummary(cid);
        const inputMs = sum ? parseProtoTimestampMs(sum.lastUserInputTime) : 0;
        if (inputMs > 0 && inputMs <= now + 5000 && now - inputMs < 2 * 3600 * 1000) {
          return Math.min(inputMs, now);
        }
        return now;
      }

      function getReduxSummary(convId) {
        if (!convId) return null;
        try {
          const store = findReduxStore();
          const st = store && typeof store.getState === 'function' ? store.getState() : null;
          return (st && st.trajectorySummaries && st.trajectorySummaries.summaries && st.trajectorySummaries.summaries[convId]) || null;
        } catch {
          return null;
        }
      }

      function setLocalConvOverride(convId, patch, ttlMs = 8000) {
        if (!convId) return;
        const prev = localConvOverrides.get(convId) || {};
        localConvOverrides.set(convId, Object.assign({}, prev, patch, { expiresAt: Date.now() + ttlMs }));
      }

      function getLocalConvOverride(convId) {
        if (!convId) return null;
        const ov = localConvOverrides.get(convId);
        if (!ov) return null;
        if (ov.expiresAt && Date.now() > ov.expiresAt) {
          localConvOverrides.delete(convId);
          return null;
        }
        return ov;
      }

      function dispatchOptimisticAnnotation(convId, annotations) {
        if (!convId || !annotations) return;
        try {
          const store = findReduxStore();
          if (store && typeof store.dispatch === 'function') {
            store.dispatch({
              type: 'trajectorySummaries/applyOptimisticAnnotation',
              payload: { cascadeId: convId, annotations }
            });
          }
        } catch {}
      }

      function dispatchNativeNotification(payload) {
        try {
          const store = findReduxStore();
          if (store && typeof store.dispatch === 'function') {
            store.dispatch({
              type: 'notifications/addNotification',
              payload
            });
            return true;
          }
        } catch {}
        return false;
      }

      function removeNativeNotification(tag) {
        if (!tag) return;
        try {
          const store = findReduxStore();
          if (store && typeof store.dispatch === 'function') {
            store.dispatch({
              type: 'notifications/removeNotification',
              payload: tag
            });
          }
        } catch {}
      }

      function copyTextToClipboard(text) {
        const str = String(text == null ? '' : text);
        if (!str) return false;
        try {
          if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            Promise.resolve(navigator.clipboard.writeText(str)).catch(() => {});
            return true;
          }
        } catch {}
        try {
          const ta = document.createElement('textarea');
          ta.value = str;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          ta.style.left = '-9999px';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
          return true;
        } catch {
          return false;
        }
      }

      function getPinnedProjectIds() {
        try {
          const storage = findStorageService();
          const raw = storage ? storage.get('pinnedProjectIds') : null;
          if (!raw) return [];
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (!Array.isArray(parsed)) return [];
          return parsed.filter((id) => typeof id === 'string' && id);
        } catch {
          return [];
        }
      }

      function togglePinProject(projectId) {
        if (!projectId || projectId === 'outside-of-project') return false;
        const storage = findStorageService();
        if (!storage || typeof storage.store !== 'function') return false;
        try {
          const cur = getPinnedProjectIds();
          const wasPinned = cur.includes(projectId);
          const next = wasPinned ? cur.filter((id) => id !== projectId) : [...cur, projectId];
          storage.store('pinnedProjectIds', JSON.stringify(next));
          if (wasPinned) {
            try {
              const rawOrder = storage.get('pinned_workspace_row_order');
              if (rawOrder) {
                const orderObj = typeof rawOrder === 'string' ? JSON.parse(rawOrder) : rawOrder;
                if (orderObj && typeof orderObj === 'object' && projectId in orderObj) {
                  const nextOrder = Object.assign({}, orderObj);
                  delete nextOrder[projectId];
                  storage.store('pinned_workspace_row_order', JSON.stringify(nextOrder));
                }
              }
            } catch {}
          }
          return true;
        } catch {
          return false;
        }
      }

      function isConversationUnread(convId, summaryArg, activeConvIdArg, overrideArg) {
        if (!convId) return false;
        const ov = overrideArg !== undefined ? overrideArg : getLocalConvOverride(convId);
        if (ov && typeof ov.markedAsUnread === 'boolean') return ov.markedAsUnread;
        if (runtimeState.completed[convId]) return true;
        const sum = summaryArg !== undefined ? summaryArg : getReduxSummary(convId);
        if (!sum || (sum.annotations && sum.annotations.archived)) return false;
        if (sum.annotations && sum.annotations.markedAsUnread) return true;
        if (sum.notFullyIdle) return false;
        const activeId = activeConvIdArg !== undefined ? activeConvIdArg : getActiveConversationId();
        if (activeId && activeId === convId && !document.hidden) return false;
        try {
          const store = findReduxStore();
          const st = store && typeof store.getState === 'function' ? store.getState() : null;
          const localViewed = Number(
            (st && st.conversation && st.conversation.localLastViewedTimes && st.conversation.localLastViewedTimes[convId]) || 0
          );
          const serverViewed = Number((sum.annotations && sum.annotations.lastUserViewTime && sum.annotations.lastUserViewTime.seconds) || 0);
          const lastMod = Number((sum.lastModifiedTime && sum.lastModifiedTime.seconds) || 0);
          const serverUnreadMap = st && st.trajectorySummaries && st.trajectorySummaries.indexes && st.trajectorySummaries.indexes.serverUnread;
          if (serverUnreadMap) {
            if (!serverUnreadMap[convId]) return false;
            return lastMod > localViewed;
          }
          return lastMod > Math.max(serverViewed, localViewed);
        } catch {
          return false;
        }
      }

      function getConversationWorkspaceName(convId, summaryArg) {
        const sum = summaryArg || getReduxSummary(convId);
        const wsUri =
          (sum &&
            Array.isArray(sum.workspaces) &&
            sum.workspaces[0] &&
            (sum.workspaces[0].workspaceFolderAbsoluteUri || sum.workspaces[0].gitRootAbsoluteUri)) ||
          (sum &&
            sum.trajectoryMetadata &&
            Array.isArray(sum.trajectoryMetadata.workspaceUris) &&
            sum.trajectoryMetadata.workspaceUris[0]) ||
          '';
        if (!wsUri) return '';
        try {
          const decoded = decodeURIComponent(String(wsUri).replace(/\/+$/, ''));
          const segs = decoded.split(/[\\/]/).filter(Boolean);
          return segs.length > 0 ? segs[segs.length - 1] : '';
        } catch {
          return '';
        }
      }

      function isConversationReadOnly(convId) {
        if (!convId) return false;
        try {
          const registry = findFeatureRegistry();
          const convLoc = registry && typeof registry.get === 'function' ? registry.get('conversationLocations') : null;
          if (!convLoc || typeof convLoc.locationIdForConversation !== 'function') return false;
          const locId = convLoc.locationIdForConversation(convId);
          const locs =
            convLoc.locationsProvider && typeof convLoc.locationsProvider.getState === 'function'
              ? convLoc.locationsProvider.getState()
              : null;
          if (locId !== undefined && Array.isArray(locs)) {
            const loc = locs.find((l) => l && l.id === locId);
            if (!loc || loc.availability === 'offline' || loc.readOnlyReason !== undefined) return true;
          }
        } catch {}
        return false;
      }

      function getNativeConversationId(convId) {
        try {
          const registry = findFeatureRegistry();
          const convLoc = registry && typeof registry.get === 'function' ? registry.get('conversationLocations') : null;
          if (convLoc && typeof convLoc.nativeConversationId === 'function') {
            return convLoc.nativeConversationId(convId) || convId;
          }
        } catch {}
        return convId;
      }

      function canForkConversationInWorktree(convId, projectId, summaryArg) {
        try {
          const registry = findFeatureRegistry();
          const convView = registry && typeof registry.get === 'function' ? registry.get('conversationView') : null;
          if (convView && convView.conversationForkingNewWorktree === false) return false;
        } catch {}
        const sum = summaryArg || getReduxSummary(convId);
        if (sum && sum.cloud) return false;
        if (sum && Array.isArray(sum.workspaces)) {
          for (let i = 0; i < sum.workspaces.length; i++) {
            const ws = sum.workspaces[i];
            if (ws && ws.gitRootAbsoluteUri) return true;
          }
        }
        try {
          const store = findReduxStore();
          const st = store && typeof store.getState === 'function' ? store.getState() : null;
          const queries = st && st.repoInfoApi && st.repoInfoApi.queries;
          const uris = [];
          if (sum && sum.trajectoryMetadata && Array.isArray(sum.trajectoryMetadata.workspaceUris)) {
            uris.push(...sum.trajectoryMetadata.workspaceUris);
          }
          if (projectId) uris.push(...getProjectRevealUris(projectId));
          if (queries && uris.length > 0) {
            for (const qVal of Object.values(queries)) {
              const data = qVal && qVal.data;
              if (!data || typeof data !== 'object') continue;
              for (const u of uris) {
                const info = data[u];
                if (info && info.scmType === 1) return true;
              }
            }
          }
        } catch {}
        if (projectId) {
          const pState = getNativeProjectState(projectId);
          const resources = pState && pState.project && pState.project.projectResources && pState.project.projectResources.resources;
          if (Array.isArray(resources) && resources.some((r) => r && r.type && r.type.case === 'gitFolder')) {
            return true;
          }
        }
        return false;
      }

      function findPaneInLayout(node, convId) {
        if (!node || !convId) return null;
        if (node.type === 'pane') {
          return node.cascadeId === convId ? node : null;
        }
        if (Array.isArray(node.children)) {
          for (let i = 0; i < node.children.length; i++) {
            const found = findPaneInLayout(node.children[i], convId);
            if (found) return found;
          }
        }
        return null;
      }

      function countPanesInLayout(node) {
        if (!node) return 0;
        if (node.type === 'pane') return 1;
        if (!Array.isArray(node.children)) return 0;
        let total = 0;
        for (let i = 0; i < node.children.length; i++) {
          total += countPanesInLayout(node.children[i]);
        }
        return total;
      }

      function navigateAwayFromConversation(convId, projectId) {
        try {
          const store = findReduxStore();
          const layout = store && typeof store.getState === 'function' ? store.getState().multiConvoLayout : null;
          if (layout && layout.rootNode && findPaneInLayout(layout.rootNode, convId) && countPanesInLayout(layout.rootNode) > 1) {
            store.dispatch({
              type: 'multiConvoLayout/closePane',
              payload: { targetId: convId, pushHistory: true }
            });
            return;
          }
        } catch {}
        if (convId && convId === getActiveConversationId()) {
          if (projectId) {
            navigateToNewProjectChat(projectId);
            return;
          }
          const router = findTanStackRouter();
          if (router) {
            try {
              router.navigate({ to: '/' });
              return;
            } catch {}
          }
          try {
            window.location.assign('/');
          } catch {}
        }
      }

      function startConversationRename(convId) {
        if (!convId || isConversationReadOnly(convId)) return;
        closeMenu();
        creatingCategory = false;
        createAssignProjectId = '';
        renamingCatId = '';
        renamingConvId = convId;
        renderOrganizer();
        focusInlineInput('ag-po-conv-rename-input', true);
      }

      async function renameConversation(convId, rawTitle) {
        const title = String(rawTitle || '').trim().slice(0, 200);
        if (!convId || !title || isConversationReadOnly(convId)) return false;
        const prevConv = conversations.find((c) => c && c.id === convId);
        if (prevConv && prevConv.title === title) return true;
        setLocalConvOverride(convId, { title });
        if (prevConv) prevConv.title = title;
        dispatchOptimisticAnnotation(convId, { title });
        renderOrganizer();
        const agent = findAgentService();
        if (agent && typeof agent.updateConversationAnnotations === 'function') {
          try {
            await agent.updateConversationAnnotations([convId], { title }, true);
          } catch {
            dispatchNativeNotification({
              tag: 'rename-conversation-error',
              title: '重命名会话失败'
            });
            return false;
          }
        }
        scheduleNextRefresh(350, true);
        return true;
      }

      async function togglePinConversation(convId, nextPinned) {
        if (!convId || isConversationReadOnly(convId)) return false;
        const sum = getReduxSummary(convId);
        const hadGroup = Boolean(sum && sum.annotations && sum.annotations.conversationGroupId);
        const annotations = nextPinned && hadGroup ? { pinned: true, conversationGroupId: '' } : { pinned: Boolean(nextPinned) };
        setLocalConvOverride(convId, { pinned: Boolean(nextPinned) });
        const prevConv = conversations.find((c) => c && c.id === convId);
        if (prevConv) prevConv.pinned = Boolean(nextPinned);
        dispatchOptimisticAnnotation(convId, annotations);
        renderOrganizer();
        const agent = findAgentService();
        if (agent && typeof agent.updateConversationAnnotations === 'function') {
          try {
            await agent.updateConversationAnnotations([convId], annotations, true);
          } catch {
            dispatchNativeNotification({
              tag: (nextPinned ? 'pin' : 'unpin') + '-conversation-error',
              title: nextPinned ? '置顶会话失败' : '取消置顶失败'
            });
            return false;
          }
        }
        scheduleNextRefresh(350, true);
        return true;
      }

      async function markConversationRead(convId) {
        if (!convId) return false;
        delete runtimeState.completed[convId];
        setLocalConvOverride(convId, { markedAsUnread: false });
        dispatchOptimisticAnnotation(convId, { markedAsUnread: false });
        renderOrganizer();
        const agent = findAgentService();
        if (agent && typeof agent.updateConversationAnnotations === 'function') {
          try {
            await agent.updateConversationAnnotations(
              [convId],
              { markedAsUnread: false, lastUserViewTime: makeProtoTimestamp(Date.now()) },
              true
            );
          } catch {}
        }
        return true;
      }

      async function markConversationUnread(convId) {
        if (!convId || isConversationReadOnly(convId)) return false;
        setLocalConvOverride(convId, { markedAsUnread: true });
        dispatchOptimisticAnnotation(convId, { markedAsUnread: true });
        renderOrganizer();
        const agent = findAgentService();
        if (agent && typeof agent.updateConversationAnnotations === 'function') {
          try {
            await agent.updateConversationAnnotations([convId], { markedAsUnread: true }, true);
          } catch {}
        }
        return true;
      }

      async function stopConversation(convId) {
        if (!convId || isConversationReadOnly(convId)) return false;
        const agent = findAgentService();
        if (!agent || typeof agent.forceStopCascadeTree !== 'function') return false;
        try {
          await agent.forceStopCascadeTree({ conversationId: convId });
          scheduleNextRefresh(250, true);
          return true;
        } catch {
          dispatchNativeNotification({
            tag: 'stop-conversation-error',
            title: '停止会话失败'
          });
          return false;
        }
      }

      async function restoreConversation(convId) {
        if (!convId || isConversationReadOnly(convId)) return false;
        setLocalConvOverride(convId, { archived: false });
        const prevConv = conversations.find((c) => c && c.id === convId);
        if (prevConv) prevConv.archived = false;
        dispatchOptimisticAnnotation(convId, { archived: false });
        renderOrganizer();
        const agent = findAgentService();
        if (agent && typeof agent.updateConversationAnnotations === 'function') {
          try {
            await agent.updateConversationAnnotations([convId], { archived: false }, true);
          } catch {
            setLocalConvOverride(convId, { archived: true });
            if (prevConv) prevConv.archived = true;
            dispatchOptimisticAnnotation(convId, { archived: true });
            renderOrganizer();
            dispatchNativeNotification({
              tag: 'restore-conversation-error',
              title: '恢复会话失败'
            });
            return false;
          }
        }
        dispatchNativeNotification({
          tag: 'restore-conversation-' + convId,
          title: '会话已取消归档'
        });
        scheduleNextRefresh(350, true);
        return true;
      }

      async function archiveConversation(convId, projectId) {
        if (!convId || isConversationReadOnly(convId)) return false;
        closeMenu();
        delete runtimeState.completed[convId];
        setLocalConvOverride(convId, { archived: true });
        const prevConv = conversations.find((c) => c && c.id === convId);
        if (prevConv) prevConv.archived = true;
        dispatchOptimisticAnnotation(convId, { archived: true });
        renderOrganizer();
        const agent = findAgentService();
        if (agent && typeof agent.forceStopCascadeTree === 'function') {
          try {
            Promise.resolve(agent.forceStopCascadeTree({ conversationId: convId })).catch(() => {});
          } catch {}
        }
        navigateAwayFromConversation(convId, projectId);
        if (agent && typeof agent.updateConversationAnnotations === 'function') {
          try {
            await agent.updateConversationAnnotations([convId], { archived: true }, true);
          } catch {
            setLocalConvOverride(convId, { archived: false });
            if (prevConv) prevConv.archived = false;
            dispatchOptimisticAnnotation(convId, { archived: false });
            renderOrganizer();
            dispatchNativeNotification({
              tag: 'archive-conversation-error',
              title: '归档会话失败'
            });
            return false;
          }
        }
        dispatchNativeNotification({
          tag: 'archive-conversation-' + convId,
          title: '对话已归档',
          message: '可在侧边栏「自定义侧边栏」查看已归档会话。',
          plainTextFallback: '可在侧边栏「自定义侧边栏」查看已归档会话。',
          primaryAction: { label: '撤销', url: '' },
          actionCallback: () => {
            void restoreConversation(convId);
          }
        });
        scheduleNextRefresh(350, true);
        return true;
      }

      async function deleteConversation(convId, projectId) {
        if (!convId || isConversationReadOnly(convId)) return false;
        delete runtimeState.completed[convId];
        delete runtimeState.prevRun[convId];
        delete runtimeState.runStartedAt[convId];
        delete runtimeState.lastRunMeta[convId];
        delete runtimeState.nativeSawRunning[convId];
        setLocalConvOverride(convId, { deleted: true }, 15000);
        conversations = conversations.filter((c) => !c || c.id !== convId);
        renderOrganizer();
        const agent = findAgentService();
        if (agent && typeof agent.forceStopCascadeTree === 'function') {
          try {
            Promise.resolve(agent.forceStopCascadeTree({ conversationId: convId })).catch(() => {});
          } catch {}
        }
        try {
          if (agent && typeof agent.deleteCascadeTrajectory === 'function') {
            await agent.deleteCascadeTrajectory(convId);
          }
          navigateAwayFromConversation(convId, projectId);
        } catch {
          localConvOverrides.delete(convId);
          dispatchNativeNotification({
            tag: 'delete-conversation-error',
            title: '删除会话失败'
          });
          void fetchOrganizerData(true, { silent: true });
          return false;
        }
        scheduleNextRefresh(350, true);
        return true;
      }

      async function forkConversationAction(convId, targetForkWorkspace = 1) {
        if (!convId) return false;
        const agent = findAgentService();
        if (!agent || typeof agent.forkConversation !== 'function') return false;
        const progressTag = 'conversation-fork-progress:' + convId;
        dispatchNativeNotification({
          tag: progressTag,
          title: targetForkWorkspace === 2 ? '正在为派生会话创建 Git Worktree…' : '正在创建派生会话…',
          autoDismissMs: 0
        });
        try {
          const res = await agent.forkConversation({
            sourceCascadeId: convId,
            forkAtStepIndex: -1,
            targetForkWorkspace
          });
          removeNativeNotification(progressTag);
          if (res && res.newCascadeId) {
            navigateToConversation(res.newCascadeId);
            scheduleNextRefresh(300, true);
            return true;
          }
          dispatchNativeNotification({
            tag: 'conversation-fork-error:' + convId,
            title: '派生会话失败',
            message: '服务端未返回新会话 ID'
          });
          return false;
        } catch (err) {
          removeNativeNotification(progressTag);
          dispatchNativeNotification({
            tag: 'conversation-fork-error:' + convId,
            title: '派生会话失败',
            message: err && err.message ? String(err.message) : '请稍后重试'
          });
          return false;
        }
      }

      function getSplitMenuActions(convId) {
        if (!convId) return [];
        const store = findReduxStore();
        if (!store || typeof store.getState !== 'function' || typeof store.dispatch !== 'function') return [];
        const layout = store.getState().multiConvoLayout;
        if (!layout || !layout.rootNode) return [];
        const existingPane = findPaneInLayout(layout.rootNode, convId);
        const focusedPaneId = layout.focusedPaneId || 'pane-1';
        if (!existingPane) {
          return [
            {
              id: 'split-right',
              label: '向右分屏',
              onClick: () => {
                store.dispatch({
                  type: 'multiConvoLayout/splitPane',
                  payload: { targetPaneId: focusedPaneId, cascadeId: convId, direction: 'horizontal' }
                });
              }
            },
            {
              id: 'split-down',
              label: '向下分屏',
              onClick: () => {
                store.dispatch({
                  type: 'multiConvoLayout/splitPane',
                  payload: { targetPaneId: focusedPaneId, cascadeId: convId, direction: 'vertical' }
                });
              }
            }
          ];
        }
        const actions = [
          {
            id: 'split-right',
            label: '向右分屏',
            onClick: () => {
              store.dispatch({
                type: 'multiConvoLayout/splitPane',
                payload: { targetPaneId: existingPane.id, cascadeId: '_new', direction: 'horizontal' }
              });
            }
          },
          {
            id: 'split-down',
            label: '向下分屏',
            onClick: () => {
              store.dispatch({
                type: 'multiConvoLayout/splitPane',
                payload: { targetPaneId: existingPane.id, cascadeId: '_new', direction: 'vertical' }
              });
            }
          },
          {
            id: 'split-replace',
            label: '替换为新对话',
            onClick: () => {
              store.dispatch({
                type: 'multiConvoLayout/resetPane',
                payload: { paneId: existingPane.id, cascadeId: '_new' }
              });
            }
          }
        ];
        if (countPanesInLayout(layout.rootNode) > 1) {
          actions.push({
            id: 'split-remove',
            label: '移出分屏',
            onClick: () => {
              store.dispatch({
                type: 'multiConvoLayout/closePane',
                payload: existingPane.id
              });
            }
          });
        }
        return actions;
      }

      function closeDeleteConfirmDialog() {
        const bd = document.getElementById('ag-po-confirm-backdrop');
        if (bd) bd.remove();
      }

      function openDeleteConfirmDialog(conv) {
        if (!conv || !conv.id) return;
        closeDeleteConfirmDialog();
        const backdrop = document.createElement('div');
        backdrop.id = 'ag-po-confirm-backdrop';
        backdrop.setAttribute('data-ag-i18n-ignore', '1');
        backdrop.innerHTML =
          '<div id="ag-po-confirm-modal" role="alertdialog" aria-modal="true">' +
          '<div class="ag-po-confirm-title">删除会话</div>' +
          '<div class="ag-po-confirm-desc">确定要永久删除「' +
          escHtml(conv.title || '未命名对话') +
          '」吗？此操作无法撤销。</div>' +
          '<div class="ag-po-confirm-actions">' +
          '<button type="button" class="ag-po-confirm-btn" data-po-confirm-cancel="1">取消</button>' +
          '<button type="button" class="ag-po-confirm-btn" data-po-confirm-ok="1" data-danger="1">删除</button>' +
          '</div>' +
          '</div>';
        backdrop.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const t = ev.target;
          if (t === backdrop || (t && t.closest && t.closest('[data-po-confirm-cancel]'))) {
            closeDeleteConfirmDialog();
            return;
          }
          if (t && t.closest && t.closest('[data-po-confirm-ok]')) {
            closeDeleteConfirmDialog();
            void deleteConversation(conv.id, conv.projectId || '');
          }
        });
        document.body.appendChild(backdrop);
        requestAnimationFrame(() => {
          try {
            const cancelBtn = backdrop.querySelector('[data-po-confirm-cancel]');
            if (cancelBtn && typeof cancelBtn.focus === 'function') cancelBtn.focus();
          } catch {}
        });
      }

      function getNativeProjectState(projectId) {
        if (!projectId) return null;
        const pms = findProjectManagementService();
        if (!pms) return null;
        try {
          if (typeof pms.getProjectStateProvider === 'function') {
            const prov = pms.getProjectStateProvider(projectId);
            const st = prov && typeof prov.getState === 'function' ? prov.getState() : null;
            if (st && st.project) return st;
          }
          if (pms.projectsStateProvider && typeof pms.projectsStateProvider.getState === 'function') {
            const list = pms.projectsStateProvider.getState();
            if (Array.isArray(list)) {
              const found = list.find((item) => item && item.project && item.project.id === projectId);
              if (found) return found;
            }
          }
        } catch {}
        return null;
      }

      function getNativeLocationRestrictions(projectId) {
        const res = { offline: false, hiddenActions: [] };
        if (!projectId) return res;
        const registry = findFeatureRegistry();
        if (!registry || typeof registry.get !== 'function') return res;
        try {
          const convLoc = registry.get('conversationLocations');
          if (!convLoc || typeof convLoc.locationIdForProject !== 'function') return res;
          const locId = convLoc.locationIdForProject(projectId);
          const locs =
            convLoc.locationsProvider && typeof convLoc.locationsProvider.getState === 'function'
              ? convLoc.locationsProvider.getState()
              : null;
          if (locId !== undefined && Array.isArray(locs)) {
            const loc = locs.find((l) => l && l.id === locId);
            if (!loc || loc.availability === 'offline') {
              res.offline = true;
            }
            if (loc && Array.isArray(loc.hiddenProjectActions)) {
              res.hiddenActions = loc.hiddenProjectActions;
            }
          }
        } catch {}
        return res;
      }

      function normalizeLocalFileUri(raw) {
        const s = String(raw || '').trim();
        if (!s) return '';
        if (s.startsWith('/') && !s.startsWith('//')) {
          return (
            'file:///' +
            s
              .slice(1)
              .split('/')
              .map((seg) => encodeURIComponent(seg))
              .join('/')
          );
        }
        if (/^[A-Za-z]:[/\\]/.test(s)) {
          const drive = s.slice(0, 2);
          const rest = s.slice(3).replace(/\\/g, '/');
          return (
            'file:///' +
            drive +
            '/' +
            rest
              .split('/')
              .map((seg) => encodeURIComponent(seg))
              .join('/')
          );
        }
        if (/^file:\/\//i.test(s)) {
          try {
            const u = new URL(s);
            return u.protocol === 'file:' ? u.href : '';
          } catch {
            return '';
          }
        }
        return '';
      }

      function getProjectRevealUris(projectId) {
        if (!projectId) return [];
        const rawUris = [];
        try {
          const store = findReduxStore();
          const st = store && typeof store.getState === 'function' ? store.getState() : null;
          const sp = st && st.sidebarProjects;
          const spList = Array.isArray(sp)
            ? sp
            : sp && Array.isArray(sp.projects)
              ? sp.projects
              : sp && Array.isArray(sp.items)
                ? sp.items
                : [];
          const matched = spList.find((item) => item && item.id === projectId);
          if (matched && Array.isArray(matched.folderUris)) {
            for (let i = 0; i < matched.folderUris.length; i++) {
              rawUris.push(matched.folderUris[i]);
            }
          }
        } catch {}

        if (rawUris.length === 0) {
          const pState = getNativeProjectState(projectId);
          const resources = pState && pState.project && pState.project.projectResources && pState.project.projectResources.resources;
          if (Array.isArray(resources)) {
            for (let i = 0; i < resources.length; i++) {
              const r = resources[i];
              if (!r) continue;
              if (r.type && r.type.case === 'folderUri' && typeof r.type.value === 'string') {
                rawUris.push(r.type.value);
              } else if (r.type && r.type.case === 'gitFolder' && r.type.value) {
                if (typeof r.type.value.folderUri === 'string') rawUris.push(r.type.value.folderUri);
                else if (typeof r.type.value.uri === 'string') rawUris.push(r.type.value.uri);
              } else if (typeof r.folderUri === 'string') {
                rawUris.push(r.folderUri);
              }
            }
          }
        }

        const out = [];
        const seen = new Set();
        for (let i = 0; i < rawUris.length; i++) {
          const uri = normalizeLocalFileUri(rawUris[i]);
          if (uri && !seen.has(uri)) {
            seen.add(uri);
            out.push(uri);
          }
        }
        return out;
      }

      function getNativeRevealFn() {
        const registry = findFeatureRegistry();
        if (registry && typeof registry.get === 'function') {
          try {
            const feat = registry.get('electronNativeFeature');
            if (feat && typeof feat.revealInFilePicker === 'function') {
              return feat.revealInFilePicker;
            }
          } catch {}
        }
        try {
          if (window.sshRemote && window.sshRemote.kind === 'ssh') return null;
          if (window.electronNative && typeof window.electronNative.revealInFilePicker === 'function') {
            return (uri) => window.electronNative.revealInFilePicker(uri);
          }
        } catch {}
        return null;
      }

      function getRevealInFileManagerLabel() {
        try {
          const plat = String((navigator && (navigator.platform || navigator.userAgent)) || '').toLowerCase();
          if (plat.includes('win')) return '在文件资源管理器中显示';
          if (plat.includes('linux')) return '在文件管理器中显示';
        } catch {}
        return '在访达中显示';
      }

      function getProjectNativeCapabilities(projectId) {
        if (!projectId) {
          return { canSettings: false, canReveal: false, revealUris: [], revealFn: null };
        }
        const state = getNativeProjectState(projectId);
        const proj = state && state.project ? state.project : null;
        const isCloudBackend = Boolean(proj && proj.backendType === 3 && !state.isPlaceholder);
        const isRemoteControlBackend = Boolean(proj && proj.backendType === 4);
        const { offline, hiddenActions } = getNativeLocationRestrictions(projectId);
        const canSettings = Boolean(
          !(proj && proj.isWorkspaceOnly) && !isCloudBackend && !offline && !hiddenActions.includes('settings')
        );
        const revealFn = getNativeRevealFn();
        const revealUris =
          revealFn && !isCloudBackend && !isRemoteControlBackend && !offline && !hiddenActions.includes('reveal')
            ? getProjectRevealUris(projectId)
            : [];
        return {
          canSettings,
          canReveal: revealUris.length > 0,
          revealUris,
          revealFn
        };
      }

      function openNativeProjectSettings(projectId) {
        if (!projectId) return false;
        const pms = findProjectManagementService();
        if (pms && typeof pms.enrichProject === 'function') {
          try {
            pms.enrichProject(projectId);
          } catch {}
        }
        const router = findTanStackRouter();
        if (router) {
          try {
            router.navigate({
              search: (prev) => {
                const next = Object.assign({}, prev && typeof prev === 'object' ? prev : {});
                delete next.settingsLocationId;
                delete next.settingsScreen;
                delete next.settingsSection;
                next.settingsOpen = true;
                next.settingsProjectId = projectId;
                return next;
              },
              unsafeRelative: 'path'
            });
            return true;
          } catch {}
        }
        try {
          const curPath = String((window.location && window.location.pathname) || '/');
          const curSearch = String((window.location && window.location.search) || '');
          const curHash = String((window.location && window.location.hash) || '');
          const params = new URLSearchParams(curSearch.startsWith('?') ? curSearch.slice(1) : curSearch);
          params.delete('settingsLocationId');
          params.delete('settingsScreen');
          params.delete('settingsSection');
          params.set('settingsOpen', 'true');
          params.set('settingsProjectId', projectId);
          window.location.assign(curPath + '?' + params.toString() + curHash);
          return true;
        } catch {
          return false;
        }
      }

      function revealProjectInFinder(projectId, precomputedUris, precomputedFn) {
        const fn = typeof precomputedFn === 'function' ? precomputedFn : getNativeRevealFn();
        if (!fn) return false;
        const uris =
          Array.isArray(precomputedUris) && precomputedUris.length > 0
            ? precomputedUris
            : getProjectRevealUris(projectId);
        if (uris.length === 0) return false;
        for (let i = 0; i < uris.length; i++) {
          try {
            Promise.resolve(fn(uris[i])).catch(() => {});
          } catch {}
        }
        return true;
      }

      if (boot.extensions?.length || typeof window.__agExtCall === 'function') {
        window.__ag_navigate_conversation = function (convId) {
          if (typeof convId !== 'string' || !VALID_ID_RE.test(convId) || disposed) return false;
          try {
            const router = findTanStackRouter();
            if (!router) return false;
            Promise.resolve(router.navigate({ to: '/c/' + encodeURIComponent(convId) })).catch(() => {});
            return true;
          } catch {
            return false;
          }
        };
        window.__ag_cleanup_fns.push(() => { delete window.__ag_navigate_conversation; });
      }

      async function navigateToConversation(convId) {
        if (!convId || !VALID_ID_RE.test(convId)) return;
        acknowledgeActiveConversation(convId, getActiveConversationId());
        if (convId !== lastActiveConvId) activeConvEnteredAt = Date.now();
        lastActiveConvId = convId;
        renderOrganizer();
        const router = findTanStackRouter();
        const path = '/c/' + encodeURIComponent(convId);
        if (router) {
          try {
            try {
              await router.navigate({ to: '/c/$cascadeId', params: { cascadeId: convId } });
            } catch {
              await router.navigate({ to: path });
            }
            setTimeout(() => {
              if (!disposed) renderOrganizer();
            }, 80);
            return;
          } catch (error) {
            console.warn('[分类卡] 路由跳转失败，改用页面导航', error.message);
          }
        }
        window.location.assign(path);
      }

      function navigateToNewProjectChat(projectId) {
        if (!projectId) return;
        const router = findTanStackRouter();
        if (router) {
          try {
            router.navigate({ to: '/', search: { project: projectId } });
            return;
          } catch {}
        }
        try {
          window.location.assign('/?project=' + encodeURIComponent(projectId));
        } catch {}
      }

      function discoverNativeProjects() {
        const out = [];
        const seen = new Set();
        const list = document.querySelector('[data-testid="conversation-list-sidebar"]');
        if (list) {
          // 1) Read full virtualizer source items from React fiber (covers off-screen projects too)
          try {
            const fk = Object.keys(list).find((k) => k.startsWith('__reactFiber'));
            let f = fk ? list[fk] : null;
            for (let i = 0; i < 20 && f; i++) {
              const items = f.memoizedProps && f.memoizedProps.items;
              if (Array.isArray(items) && items.length > 0) {
                for (let j = 0; j < items.length; j++) {
                  const it = items[j];
                  if (it && it.type === 'header' && typeof it.id === 'string' && it.id.startsWith('header-')) {
                    const pid = it.id.slice(7).trim();
                    const name = typeof it.label === 'string' ? it.label.trim() : '';
                    if (pid && VALID_ID_RE.test(pid) && !seen.has(pid)) {
                      seen.add(pid);
                      out.push({
                        id: pid,
                        name,
                        nativeCount: Number(it.count || 0),
                        nativeOrder: out.length
                      });
                    }
                  }
                }
                break;
              }
              f = f.return;
            }
          } catch {}

          // 2) Visible DOM fallback
          if (out.length === 0) {
            try {
              const dropEls = list.querySelectorAll('[data-sidebar-section-drop-id]');
              for (let i = 0; i < dropEls.length; i++) {
                const el = dropEls[i];
                const pid = String(el.getAttribute('data-sidebar-section-drop-id') || '').trim();
                if (!pid || pid === 'main-section-header' || pid === 'standalone' || seen.has(pid)) continue;
                const hdr = el.querySelector('[data-project-label]');
                const name = hdr
                  ? String(hdr.getAttribute('data-project-label') || hdr.textContent || '').trim()
                  : '';
                if (!name) continue;
                seen.add(pid);
                out.push({ id: pid, name, nativeCount: 0, nativeOrder: out.length });
              }
            } catch {}
          }
        }
        return out;
      }

      function scrapeVisibleNativeConversations() {
        const out = [];
        try {
          const list = document.querySelector('[data-testid="conversation-list-sidebar"]');
          if (!list) return out;
          const rows = list.querySelectorAll('[data-testid="conversation-row-sidebar"]');
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const link = row.querySelector('a[href^="/c/"]');
            if (!link) continue;
            const href = String(link.getAttribute('href') || '');
            const cid = extractConversationIdFromPath(href);
            if (!cid) continue;
            const secEl = row.closest('[data-sidebar-section-id]');
            const pid = secEl ? String(secEl.getAttribute('data-sidebar-section-id') || '').trim() : '';
            const titleEl = row.querySelector('span.truncate') || link;
            const title = String(titleEl.textContent || '').trim() || '未命名对话';
            const spinning = Boolean(row.querySelector(NATIVE_RUNNING_ICON_SELECTOR));
            out.push({
              id: cid,
              projectId: pid,
              title,
              archived: false,
              pinned: false,
              starred: false,
              runState: spinning ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
              updateTimeMs: 0
            });
          }
        } catch {}
        return out;
      }

      const NATIVE_RUNNING_ICON_SELECTOR =
        '[data-testid="status-loading-spinner"], [data-testid="status-task-running"], [class*="animate-spin"]';

      function isRunningState(runState) {
        return runState === 'RUN_STATE_RUNNING';
      }

      function isReduxSummaryActive(sum, convId, st) {
        if (sum && typeof sum === 'object' && !sum.killed) {
          const status = Number(sum.status || 0);
          if (status === 2 || status === 3 || status === 4) return true;
          if (sum.notFullyIdle === true) return true;
          if (sum.hasRunningSubagents === true || sum.hasActiveChildren === true) return true;
        }
        const indexes = st && st.trajectorySummaries && st.trajectorySummaries.indexes;
        if (indexes && convId) {
          if (indexes.active && indexes.active[convId]) return true;
          const activeSubs = indexes.activeSubagentsByParent && indexes.activeSubagentsByParent[convId];
          if (activeSubs && typeof activeSubs === 'object' && Object.keys(activeSubs).length > 0) return true;
        }
        return false;
      }

      function probeCurrentConversationLiveState(activeConvId) {
        if (!activeConvId || typeof readLiveCascadeRuntimeState !== 'function') return null;
        try {
          const live = readLiveCascadeRuntimeState(activeConvId);
          if (!live || !live.matched) return null;
          const stopBtn = Boolean(live.stopBtnActive);
          const execCase = String(live.execCase || '');
          const hasBgWork = Boolean(
            live.hasBackgroundWork ||
              live.hasActiveBackgroundTasks ||
              live.hasRunningSubagents ||
              Number(live.activeBgTaskCount || 0) > 0
          );
          if (live.hasProvider) {
            const eff = Number(live.effRunStatus || 0);
            if (eff === 2 || eff === 3 || eff === 4 || hasBgWork || execCase === 'modelRequest' || stopBtn) {
              return 'RUN_STATE_RUNNING';
            }
            if (live.hasTrajectory && eff === 1 && !stopBtn && !hasBgWork && execCase !== 'modelRequest') {
              return 'RUN_STATE_IDLE';
            }
            return null;
          }
          if (stopBtn || hasBgWork) return 'RUN_STATE_RUNNING';
          return null;
        } catch {
          return null;
        }
      }

      function readNativeSidebarLiveMap() {
        const map = new Map();
        try {
          const list = document.querySelector('[data-testid="conversation-list-sidebar"]');
          if (!list) return map;
          const rows = list.querySelectorAll('[data-testid="conversation-row-sidebar"]');
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const link = row.querySelector('a[href^="/c/"]');
            if (!link) continue;
            const href = String(link.getAttribute('href') || '');
            const cid = extractConversationIdFromPath(href);
            if (!cid) continue;
            const spinning = Boolean(row.querySelector(NATIVE_RUNNING_ICON_SELECTOR));
            if (spinning) {
              map.set(cid, 'RUN_STATE_RUNNING');
              runtimeState.nativeSawRunning[cid] = true;
            } else {
              map.set(cid, 'RUN_STATE_IDLE');
            }
          }
          const fk = Object.keys(list).find((k) => k.startsWith('__reactFiber'));
          let f = fk ? list[fk] : null;
          for (let i = 0; i < 20 && f; i++) {
            const items = f.memoizedProps && f.memoizedProps.items;
            if (Array.isArray(items) && items.length > 0) {
              for (let j = 0; j < items.length; j++) {
                const it = items[j];
                if (!it || it.type === 'header') continue;
                const cid = String(it.conversationId || it.cascadeId || it.id || '').trim();
                if (!cid || map.has(cid)) continue;
                const rawSt =
                  (typeof it.runState === 'string' && it.runState) ||
                  (it.state && typeof it.state.runState === 'string' && it.state.runState) ||
                  '';
                if (rawSt === 'RUN_STATE_RUNNING' || rawSt === 'RUN_STATE_IDLE') {
                  map.set(cid, rawSt);
                  if (rawSt === 'RUN_STATE_RUNNING') runtimeState.nativeSawRunning[cid] = true;
                }
              }
              break;
            }
            f = f.return;
          }
        } catch {}
        return map;
      }

      // 官方侧栏偏好只写入原生存储。服务尚未挂载时，临时保留本次操作。
      const pendingViewValues = new Map();
      let viewSubscription;
      let projectListSubscription;
      let view;
      const activityOptions = new Map([['any', '不限时间'], ['7', '最近 7 天'], ['14', '最近 14 天'], ['21', '最近 21 天']]);

      function subscribeToDevices(locations, store) {
        const provider = locations?.locationsProvider;
        if (!locationsSubscription && provider?.onDidChange) {
          locationsSubscription = provider.onDidChange(() => renderOrganizer({ fromSilentRefresh: true }));
        }
        if (!reduxSubscription && store?.subscribe) {
          let previous = store.getState()?.trajectorySummaries;
          reduxSubscription = store.subscribe(() => {
            const next = store.getState()?.trajectorySummaries;
            if (next === previous || disposed) return;
            previous = next;
            if (reduxTimer) return;
            reduxTimer = setTimeout(() => {
              reduxTimer = null;
              renderOrganizer({ fromSilentRefresh: true });
            }, 80);
          });
        }
      }

      function syncProjectListSubscription(pms) {
        if (projectListSubscription) return;
        const onDidChange = pms?.projectsStateProvider?.onDidChange;
        if (typeof onDidChange !== 'function') return;
        try {
          projectListSubscription = onDidChange(() => {
            if (disposed) return;
            renderOrganizer({ fromSilentRefresh: true });
          });
        } catch {}
      }

      function isHiddenEmptyNativeProject(pid, state) {
        const nativePid = parseRemoteControlScopedId(pid)?.nativeId || pid;
        if (!pid || nativePid === 'outside-of-project' || nativePid === 'default-cli-project') return true;
        const proj = state && state.project ? state.project : state;
        return Boolean(
          state?.isPlaceholder ||
          proj?.archived ||
          proj?.coordinator ||
          proj?.sidecar
        );
      }

      function listNativeManagedProjects(pms) {
        const raw = pms?.projectsStateProvider?.getState?.();
        if (!Array.isArray(raw)) return [];
        const out = [];
        for (let i = 0; i < raw.length; i++) {
          const item = raw[i];
          const proj = item?.project;
          const pid = typeof proj?.id === 'string' ? proj.id.trim() : '';
          if (!pid || !VALID_ID_RE.test(pid) || isHiddenEmptyNativeProject(pid, item)) continue;
          out.push(proj);
        }
        return out;
      }

      function syncViewStorage(storage) {
        if (!storage) return;
        if (storage.store) {
          for (const [key, value] of pendingViewValues) {
            storage.store(key, value);
            pendingViewValues.delete(key);
          }
        }
        if (!viewSubscription && storage.onDidChange) {
          viewSubscription = storage.onDidChange((event) => {
            const keys = typeof event === 'string' ? [event] :
              typeof event?.key === 'string' ? [event.key] :
              event && typeof event === 'object' ? Object.keys(event) : [];
            if (pendingViewValues.size || (keys.length && !keys.some(key => view?.keys.has(key)))) return;
            renderOrganizer({ fromSilentRefresh: true });
            openMenu?.refreshView?.();
          });
        }
      }

      function writeView(values, keepOpen = false) {
        if (!keepOpen) closeMenu();
        for (const [key, value] of Object.entries(values)) pendingViewValues.set(key, value);
        syncViewStorage(findStorageService());
        renderOrganizer();
        openMenu?.refreshView?.();
      }

      function switchEnvironment(key) {
        const next = view.filters.filter(f => !f.startsWith('env:'));
        if (key) next.push(key);
        creatingCategory = false;
        renamingCatId = '';
        writeView({ projectsFilterBy: JSON.stringify(next) });
      }

      function readView() {
        const storage = findStorageService();
        syncViewStorage(storage);
        const keys = new Set();
        const read = (key) => {
          keys.add(key);
          return pendingViewValues.get(key) ?? storage?.get(key);
        };
        const registry = findFeatureRegistry();
        const pms = findProjectManagementService();
        syncProjectListSubscription(pms);
        const registrations = key => {
          const items = registry?.get(key);
          return items instanceof Map ? [...items.values()] : Object.values(items ?? {});
        };
        const custom = registrations('customFilters').filter(f => f.id && f.id !== 'last_7_days');
        const defaults = ['scheduled', 'plugins', ...custom.filter(f => f.defaultOn).map(f => f.id)];
        const raw = read('projectsFilterBy');
        let filters = defaults;
        if (raw != null) {
          try {
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!Array.isArray(parsed) || !parsed.every(id => typeof id === 'string')) throw new TypeError('预期为字符串数组');
            filters = parsed;
          } catch (error) {
            console.warn('[分类卡] projectsFilterBy 格式异常，使用默认筛选', error.message);
          }
        }
        const storedDays = read('sidebar_last_activity_days') ?? (filters.includes('last_7_days') ? '7' : 'any');
        const days = activityOptions.has(storedDays) ? storedDays : 'any';
        const env = filters.find(id => id.startsWith('env:'));
        const locations = registry?.get('conversationLocations');
        subscribeToDevices(locations, findReduxStore());
        const deviceList = locations?.locationsProvider?.getState?.() ?? [];
        const environments = new Map();
        environments.set('', '全部');
        environments.set('env:local', '本地');
        if (pms?.cloudEnabledProvider?.getState?.() || deviceList.some(loc => loc.id === 'cloud') || env === 'env:cloud') {
          environments.set('env:cloud', '云端');
        }
        const showPlugins = Boolean(registry?.get('extensibility')?.showUISidecars?.getState?.());
        const labels = [];
        if (days !== 'any') labels.push(activityOptions.get(days));
        if (!filters.includes('scheduled')) labels.push('隐藏自动化任务');
        if (showPlugins && !filters.includes('plugins')) labels.push('隐藏插件会话');
        for (const f of custom) {
          if (filters.includes(f.id) !== Boolean(f.defaultOn)) labels.push((filters.includes(f.id) ? '' : '隐藏') + f.label);
        }
        const subtitles = read('projectsSubtitleOptionV3') ?? read('projectsSubtitleOptionV2') ?? read('projectsSubtitleOption');
        const decorators = registrations('decorators')
          .filter(d => d.sidebar?.displayOption?.persistentKey)
          .sort((a, b) => (a.order ?? a.sidebar.order) - (b.order ?? b.sidebar.order))
          .map(({ sidebar: { displayOption: option } }) => ({
            key: option.persistentKey,
            label: option.label === 'Pull Requests' ? '拉取请求' : option.label,
            enabled: (read(option.persistentKey) ?? String(Boolean(option.defaultOn))) === 'true'
          }));
        return {
          storage, keys, filters, defaults, days, env, environments, locations, deviceList, pms, registry, showPlugins, custom, labels, decorators,
          projectsState: pms?.projectsStateProvider?.getState?.(),
          archived: read('projectsArchivedOnlyView') === 'true',
          worktrees: registry?.get('vcsWorkspaceCreation')?.worktrees !== false,
          subtitles: subtitles === 'on',
          state: findReduxStore()?.getState()
        };
      }

      function projectLocation(pid) {
        const remote = parseRemoteControlScopedId(pid);
        if (remote) return remote.locationId;
        return view.cloudIds.has(pid) ? 'cloud' : '';
      }

      function isCloudProject(pid, backendType) {
        const { locations, pms } = view;
        const location = locations?.locationIdForProject?.(pid);
        backendType ??= getNativeProjectState(pid)?.project?.backendType;
        const inGroup = group => group?.has?.(pid) || group?.includes?.(pid);
        return backendType === 2 || backendType === 3 || location === 'cloud' ||
          inGroup(pms?.cloudProjectIds) || inGroup(pms?.enterpriseProjectIds);
      }

      function configProjectIds(cfg) {
        return [...cfg.projectOrder, ...cfg.hibernatedProjectIds, ...cfg.expandedProjectIds,
          ...Object.keys(cfg.projectNames), ...Object.keys(cfg.projectCategory)];
      }

      function matchesProjectEnv(pid, conversationCloud = false) {
        if (!view.env) return true;
        const location = projectLocation(pid);
        return selectedLocation() === (conversationCloud && !location ? 'cloud' : location);
      }

      function splitCloudProjects(ids) {
        if (!ids.size || hasMeaningfulContent(cloudPoConfig)) return;
        const local = localPoConfig;
        const moved = {};
        const lists = ['projectOrder', 'hibernatedProjectIds', 'expandedProjectIds'];
        for (const key of lists) {
          moved[key] = local[key].filter(id => ids.has(id));
        }
        for (const key of ['projectCategory', 'projectNames']) {
          moved[key] = Object.fromEntries(Object.entries(local[key]).filter(([id]) => ids.has(id)));
        }
        if (!hasMeaningfulContent(moved) && !moved.expandedProjectIds.length) return;
        const referenced = new Set(Object.values(moved.projectCategory));
        cloudPoConfig = cleanLocalConfig({
          ...moved,
          expandedProjectIds: [...cloudPoConfig.expandedProjectIds, ...moved.expandedProjectIds],
          uncategorizedCollapsed: local.uncategorizedCollapsed,
          categories: local.categories.filter(cat => referenced.has(cat.id)),
          hibernatedCategoryIds: local.hibernatedCategoryIds.filter(id => referenced.has(id))
        });
        // 云端写入确认后才清理本机项目映射，保留共享分类和本机空分类。
        const version = ++localConfigVersion;
        persistConfig('cloud').then(result => {
          if (disposed) return;
          if (!result?.ok) {
            console.warn('[分类卡] 云端分类迁移未确认', result?.error);
            return;
          }
          if (version !== localConfigVersion) return;
          for (const key of lists) local[key] = local[key].filter(id => !ids.has(id));
          for (const id of ids) {
            delete local.projectCategory[id];
            delete local.projectNames[id];
          }
          persistConfig('');
        });
      }

      function matchesView(c) {
        if (view.archived) return c.archived === true;
        if (c.archived) return false;
        const { days, registry, filters, showPlugins, custom } = view;
        const sum = view.state?.trajectorySummaries?.summaries?.[c.id];
        if (days !== 'any' && (!c.updateTimeMs || Date.now() - c.updateTimeMs > Number(days) * 86400000)) return false;
        if (!matchesProjectEnv(c.projectId, sum?.cloud)) return false;
        const payload = sum?.trajectoryMetadata?.sourceMetadata?.payload;
        if (payload?.case === 'sidecar') {
          const value = payload.value;
          const plugin = value?.config?.hasWebUi || (value?.sidecarId && String(value.sidecarId).includes('/'));
          if (plugin ? showPlugins && !filters.includes('plugins') : !filters.includes('scheduled')) return false;
        }
        if (!sum) return true;
        for (const f of custom) {
          if (!filters.includes(f.id)) continue;
          if (typeof f.filterConversation === 'function') {
            if (!f.filterConversation({
              workspaceUris: (sum.workspaces || []).map(w => w && w.workspaceFolderAbsoluteUri).filter(Boolean),
              activeWorkspaceUri: registry?.get('currentWorkspace')?.workspaceUri,
              lastModifiedTimeMs: c.updateTimeMs
            })) return false;
          } else if (typeof f.predicate === 'function' && !f.predicate(sum)) return false;
        }
        return true;
      }

      function worktreeSubtitle(c) {
        if (!view.worktrees || !view.subtitles) return;
        const sum = view.state?.trajectorySummaries?.summaries?.[c.id];
        const id = sum?.trajectoryMetadata?.environmentId;
        const envs = id && getNativeProjectState(c.projectId)?.project?.environments?.environments;
        const name = envs && (Array.isArray(envs) ? envs.find(env => env.id === id) : envs[id])?.name;
        if (name && name !== 'standalone' && id !== 'standalone') return name;
        const pending = view.state?.newConvoWorkspace?.convosWithPendingCreationEnvs?.[c.id];
        if (pending === 'worktree' || pending?.type === 'worktree') return '正在创建工作树…';
        const ws = sum?.workspaces?.[0];
        if (!ws?.branchName || name === 'standalone' || id === 'standalone') return;
        const folder = normalizeLocalFileUri(ws.workspaceFolderAbsoluteUri).replace(/\/+$/, '');
        const roots = getProjectRevealUris(c.projectId);
        if (!folder || !roots.length || roots.some(root => root.replace(/\/+$/, '') === folder)) return;
        const leaf = getConversationWorkspaceName(c.id, sum);
        if (leaf !== 'standalone') return leaf;
      }

      function parsePr(value) {
        const match = /^(?:https:\/\/([\w.-]+)\/)?([\w.-]+\/[\w.-]+)(?:\/pull\/|#)(\d+)(?:[/?#].*)?$/i.exec(value);
        if (!match) return;
        const [, hostname = 'github.com', repo, number] = match;
        const path = hostname + '/' + repo;
        return { key: path.toLowerCase() + '#' + number, number, url: 'https://' + path + '/pull/' + number };
      }

      function indexPullRequests(queries) {
        const results = new Map();
        for (const [key, query] of Object.entries(queries ?? {})) {
          if (!/^(getGitHubPrStatuses|getGitHubPullRequest)\b/.test(query?.endpointName || key) || !query.data) continue;
          const args = query.originalArgs;
          const data = query.data;
          const rows = query.endpointName === 'getGitHubPullRequest' || key.startsWith('getGitHubPullRequest')
            ? [data.pullRequest ?? data]
            : data.statuses ?? data.pullRequests ?? data;
          for (const [ref, row] of Object.entries(rows)) {
            if (!row) continue;
            const hostname = row.hostname ?? args?.hostname ?? 'github.com';
            const owner = row.owner ?? args?.owner;
            const repo = row.repo ?? args?.repo;
            const number = row.prNumber ?? row.number ?? args?.prNumber ?? args?.pullNumber ?? args?.number;
            const pr = parsePr(row.url) || parsePr(row.htmlUrl) || parsePr(row.codeReviewId) || parsePr(ref) ||
              parsePr(args?.url ?? args) || (owner && repo && parsePr('https://' + hostname + '/' + owner + '/' + repo + '/pull/' + number));
            if (pr) results.set(pr.key, { ...results.get(pr.key), ...row });
          }
        }
        return results;
      }

      function prBadge(cid) {
        if (!view.prs) return '';
        const trajectories = view.state?.trajectorySummaries;
        const children = trajectories?.indexes?.byParent?.[cid];
        const childIds = Array.isArray(children) ? children : Object.keys(children ?? {});
        for (const id of [cid, ...childIds]) {
          for (const ref of trajectories?.summaries?.[id]?.codeReviewIds ?? []) {
            const pr = parsePr(ref);
            if (!pr) continue;
            const info = view.prs.get(pr.key);
            const status = String(info?.reviewState || info?.state || '').toLowerCase();
            const tooltip = [info?.title || pr.key, status].filter(Boolean).join(' · ');
            return '<button type="button" class="ag-po-pr-badge" data-pr-url="' + escHtml(pr.url) +
              '" data-state="' + escHtml(status) + '" title="' + escHtml(tooltip) + '">#' + pr.number + '</button>';
          }
        }
        return '';
      }

      function openViewMenu(anchorEl) {
        const toggleOff = openMenu?.type === 'view';
        closeMenu();
        if (toggleOff || viewMode === 'native') return;
        const actions = new Map();
        const makeMenu = (id, html) => {
          const el = document.createElement('div');
          el.id = id;
          el.setAttribute('role', 'menu');
          el.setAttribute('data-ag-i18n-ignore', '1');
          el.setAttribute('data-view-menu', '1');
          el.innerHTML = html;
          el.addEventListener('click', ev => {
            const btn = ev.target.closest('[data-view-action]');
            if (!btn || btn.disabled) return;
            ev.stopPropagation();
            actions.get(btn.getAttribute('data-view-action'))(btn);
          });
          document.body.appendChild(el);
          return el;
        };
        const menu = makeMenu('ag-po-menu', '');
        menu.addEventListener('mouseover', ev => {
          const btn = ev.target.closest('[data-view-action]');
          if (!btn || btn.hasAttribute('data-sub-open')) return;
          if (!btn.disabled && btn.hasAttribute('data-has-sub')) actions.get(btn.getAttribute('data-view-action'))(btn);
          else closeSubmenu();
        });
        const refreshView = (options = view) => {
          actions.clear();
          menu.innerHTML = viewMenuHtml(options, actions, makeMenu);
          openMenu.anchorEl = document.getElementById('ag-po-view-options-btn') || anchorEl;
        };
        openMenu = { type: 'view', anchorEl, refreshView };
        refreshView(view);
        positionMenu(menu, anchorEl);
      }

      function viewMenuHtml(options, actions, makeMenu) {
        const { archived, days, filters, env, environments, custom, showPlugins, decorators } = options;
        const sub = document.getElementById('ag-po-submenu');
        const activeGroup = sub?.getAttribute('data-view-group');
        const row = (id, label, checked, action, disabled = false) => {
          actions.set(id, action);
          const group = checked == null;
          return '<button type="button" class="ag-po-menu-item" data-view-action="' + escHtml(id) + '"' +
            (disabled ? ' disabled' : '') +
            (group && !disabled && activeGroup === id ? ' data-sub-open="1"' : '') +
            (group ? ' data-has-sub="1"' :
              ' role="' + (id.startsWith('days:') || id.startsWith('env:') ? 'menuitemradio' : 'menuitemcheckbox') +
              '" aria-checked="' + checked + '"') + '><span class="ag-po-menu-label">' + escHtml(label) + '</span>' +
            (group ? '<span class="ag-po-menu-sub-arrow">' + CONV_MENU_ICONS.chev + '</span>' :
              '<span class="ag-po-switch"></span>') + '</button>';
        };
        const group = (id, label, html, disabled) => {
          if (activeGroup === id) {
            if (disabled) closeSubmenu();
            else sub.innerHTML = html;
          }
          return row(id, label, null, btn => {
            if (disabled) return;
            closeSubmenu();
            btn.setAttribute('data-sub-open', '1');
            const submenu = makeMenu('ag-po-submenu', html);
            submenu.setAttribute('data-view-group', id);
            positionSubmenu(submenu, btn);
          }, disabled);
        };
        const toggle = (id, label) => row('filter:' + id, label, filters.includes(id), () => {
          const next = filters.includes(id) ? filters.filter(f => f !== id) : [...filters, id];
          writeView({ projectsFilterBy: JSON.stringify(next) }, true);
        });
        const divider = '<div class="ag-po-menu-div"></div>';
        let filterHtml = '<div class="ag-po-menu-sec">最近活跃时间</div>';
        for (const [d, label] of activityOptions) {
          filterHtml += row('days:' + d, label, days === d, () => writeView({
            sidebar_last_activity_days: d,
            projectsFilterBy: JSON.stringify(filters.filter(f => f !== 'last_7_days'))
          }));
        }
        if (environments.size > 2) {
          filterHtml += divider + '<div class="ag-po-menu-sec">运行环境</div>';
          for (const [id, label] of environments) {
            filterHtml += row(id || 'env:', label, (env ?? '') === id, () => switchEnvironment(id));
          }
        }
        filterHtml += divider + custom.map(f => toggle(f.id, f.label)).join('') + toggle('scheduled', '显示自动化任务');
        if (showPlugins) filterHtml += toggle('plugins', '显示插件会话');
        let html = row('projectsArchivedOnlyView', '仅看已归档', archived, () =>
          writeView({ projectsArchivedOnlyView: String(!archived) }, true)) + divider + group('filters', '筛选', filterHtml, archived);
        if (options.worktrees) {
          html += group('subtitles', '副标题', row('projectsSubtitleOptionV3', '工作树', options.subtitles, () =>
            writeView({ projectsSubtitleOptionV3: options.subtitles ? 'off' : 'on' }, true)));
        }
        if (decorators.length) {
          html += group('decorators', '状态装饰', decorators.map(d =>
            row(d.key, d.label, d.enabled, () => writeView({ [d.key]: String(!d.enabled) }, true))).join(''));
        }
        return html;
      }

      function isTopLevelSidebarSummary(id, sum, indexes, convToProjectFromIndex) {
        const meta = sum?.trajectoryMetadata;
        if (meta?.parentConversationId || (meta?.nestingDepth || 0) > 0 || meta?.isBattleModeFork) return false;
        if (!indexes?.sidebar && !indexes?.archived) return true;
        return Boolean(indexes.sidebar?.[id] || indexes.archived?.[id] ||
          convToProjectFromIndex.has(id) || indexes.topLevel?.[id]);
      }

      function isBackendMetricsRunning(cid, activeConvId) {
        if (!cid || cid !== activeConvId) return false;
        const receivedAt = Number(window.__ag_metrics_received_at?.[cid] || 0);
        if (activeConvEnteredAt > 0 && receivedAt > 0 && receivedAt < activeConvEnteredAt) return false;
        const payload = window.__ag_metrics_by_cid?.[cid];
        return payload?.session?.status === 'running' ||
          ['llm', 'tool', 'compact'].includes(payload?.status?.pendingKind);
      }

      function buildEffectiveConversations() {
        const baseList = conversations.length > 0 ? conversations.slice() : scrapeVisibleNativeConversations();
        const activeConvId = getActiveConversationId();
        const liveActiveState = probeCurrentConversationLiveState(activeConvId);
        const nativeMap = readNativeSidebarLiveMap();
        let reduxState = null;
        try {
          const store = findReduxStore();
          reduxState = store && typeof store.getState === 'function' ? store.getState() : null;
        } catch {}
        const summariesMap = reduxState?.trajectorySummaries?.summaries;
        const indexes = reduxState?.trajectorySummaries?.indexes;
        const convToProjectFromIndex = new Map();
        const convTsFromIndex = new Map();
        for (const [pid, entries] of Object.entries(indexes?.byProject || {})) {
          for (const [key, entry] of Object.entries(entries || {})) {
            const id = Array.isArray(entries)
              ? (typeof entry === 'string' ? entry : entry?.cascadeId || entry?.conversationId || entry?.id)
              : key;
            if (!id) continue;
            convToProjectFromIndex.set(id, pid);
            const time = entry?.updateTimeMs ?? entry?.lastModifiedTime ?? entry;
            convTsFromIndex.set(id, parseProtoTimestampMs(time));
          }
        }
        const known = new Set(baseList.map(c => c?.id));
        for (const [id, sum] of Object.entries(summariesMap || {})) {
          if (!sum || known.has(id) || !VALID_ID_RE.test(id)) continue;
          const projectId = convToProjectFromIndex.get(id) || sum.trajectoryMetadata?.projectId;
          if (!projectId) continue;
          baseList.push({
            id, projectId, title: sum.annotations?.title?.trim() || sum.summary || '未命名对话',
            archived: sum.annotations?.archived ?? Boolean(indexes?.archived?.[id]),
            pinned: Boolean(sum.annotations?.pinned), runState: 'RUN_STATE_IDLE'
          });
        }
        const out = [];
        for (let i = 0; i < baseList.length; i++) {
          let c = baseList[i];
          if (!c) continue;
          const ov = getLocalConvOverride(c.id);
          if (ov && ov.deleted) continue;
          const sum = summariesMap?.[c.id];
          if (sum && !isTopLevelSidebarSummary(c.id, sum, indexes, convToProjectFromIndex)) continue;
          let projectId = c.projectId || convToProjectFromIndex.get(c.id) || sum?.trajectoryMetadata?.projectId;
          const remote = parseRemoteControlScopedId(c.id);
          if (remote && projectId && projectId !== 'outside-of-project') {
            projectId = qualifyRemoteControlId(remote.locationId, convToProjectFromIndex.get(c.id) || projectId);
          }
          const updateTimeMs = c.updateTimeMs || parseProtoTimestampMs(sum?.lastModifiedTime) || convTsFromIndex.get(c.id) || 0;
          if (projectId !== c.projectId || updateTimeMs !== c.updateTimeMs) c = { ...c, projectId, updateTimeMs };
          const summaryActive = isReduxSummaryActive(sum, c.id, reduxState);
          let runState = c.runState;
          if (summaryActive) {
            runState = 'RUN_STATE_RUNNING';
            runtimeState.nativeSawRunning[c.id] = true;
          } else if (nativeMap.has(c.id)) {
            const ns = nativeMap.get(c.id);
            if (ns === 'RUN_STATE_RUNNING') {
              runState = 'RUN_STATE_RUNNING';
            } else if (ns === 'RUN_STATE_IDLE' && (runtimeState.nativeSawRunning[c.id] || (sum && Number(sum.status || 0) === 1))) {
              runState = 'RUN_STATE_IDLE';
            }
          } else if (sum && Number(sum.status || 0) === 1) {
            runState = 'RUN_STATE_IDLE';
          }
          if (activeConvId && c.id === activeConvId && liveActiveState) {
            if (liveActiveState === 'RUN_STATE_RUNNING' || !summaryActive) {
              runState = liveActiveState;
            }
          }
          const liveState = c.id === activeConvId ? liveActiveState : null;
          if (liveState !== 'RUN_STATE_IDLE' && isBackendMetricsRunning(c.id, activeConvId)) {
            runState = 'RUN_STATE_RUNNING';
          }
          const archived =
            ov && typeof ov.archived === 'boolean'
              ? ov.archived
              : sum && sum.annotations && typeof sum.annotations.archived === 'boolean'
                ? sum.annotations.archived
                : Boolean(c.archived || indexes?.archived?.[c.id]);
          const pinned =
            ov && typeof ov.pinned === 'boolean'
              ? ov.pinned
              : sum && sum.annotations && typeof sum.annotations.pinned === 'boolean'
                ? sum.annotations.pinned
                : Boolean(c.pinned);
          const title =
            ov && typeof ov.title === 'string'
              ? ov.title
              : sum && sum.annotations && typeof sum.annotations.title === 'string' && sum.annotations.title.trim()
                ? sum.annotations.title.trim()
                : c.title;
          const isUnread = isConversationUnread(c.id, sum, activeConvId, ov);
          if (
            runState === c.runState &&
            archived === Boolean(c.archived) &&
            pinned === Boolean(c.pinned) &&
            title === c.title &&
            isUnread === Boolean(c.isUnread)
          ) {
            out.push(c);
          } else {
            out.push(Object.assign({}, c, { runState, archived, pinned, title, isUnread }));
          }
        }
        return out;
      }

      function acknowledgeActiveConversation(nextConvId, prevConvId) {
        if (prevConvId && prevConvId !== nextConvId) {
          const prevRec = runtimeState.completed[prevConvId];
          if (prevRec && prevRec.dismissAt > 0) {
            delete runtimeState.completed[prevConvId];
          }
        }
        if (nextConvId && !document.hidden) {
          const rec = runtimeState.completed[nextConvId];
          if (rec && rec.dismissAt === 0) {
            delete runtimeState.completed[nextConvId];
          }
        }
      }

      function onWindowBecameVisible() {
        const now = Date.now();
        const activeConvId = getActiveConversationId();
        if (activeConvId) {
          const rec = runtimeState.completed[activeConvId];
          if (rec && rec.dismissAt === 0) {
            rec.dismissAt = now + VISIBILITY_DONE_HOLD_MS;
          }
        }
        const visibleSideCid = getVisibleSideQuestionCascadeId();
        if (visibleSideCid) {
          const sRec = runtimeState.sideCompleted[visibleSideCid];
          if (sRec && sRec.dismissAt === 0 && (!sRec.ownerId || sRec.ownerId === activeConvId)) {
            sRec.dismissAt = now + VISIBILITY_DONE_HOLD_MS;
            removeNativeNotification('ag-side-question-done-' + visibleSideCid);
          }
        }
      }

      function formatSideElapsed(ms) {
        const sec = Math.floor((Number(ms) || 0) / 1000);
        if (sec < 1) return '';
        if (sec < 60) return sec + 's';
        const m = Math.floor(sec / 60);
        const r = sec % 60;
        return m + 'm' + (r < 10 ? '0' + r : String(r)) + 's';
      }

      function getVisibleSideQuestionCascadeId() {
        try {
          const convEl = document.querySelector('[data-testid="side-question-tab-conversation"][data-cascade-id]');
          const cid = convEl ? String(convEl.getAttribute('data-cascade-id') || '').trim() : '';
          if (cid && VALID_ID_RE.test(cid)) return cid;
        } catch {}
        return '';
      }

      function getSideQuestionTitle(sideCid, ownerId, state) {
        const st = state || null;
        if (st && ownerId) {
          const sum = st.trajectorySummaries && st.trajectorySummaries.summaries && st.trajectorySummaries.summaries[ownerId];
          const titles = sum && sum.annotations && sum.annotations.sideQuestionTitles;
          if (titles && typeof titles[sideCid] === 'string' && titles[sideCid].trim()) {
            return titles[sideCid].trim();
          }
        }
        const fork = st && st.ephemeralFork && st.ephemeralFork.forks && st.ephemeralFork.forks[sideCid];
        if (fork && typeof fork.question === 'string' && fork.question.trim()) {
          const cleaned = fork.question.replace(/\[Quote\]\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
          if (cleaned) return cleaned.length > 36 ? cleaned.slice(0, 36) + '…' : cleaned;
        }
        try {
          const tabBtn = document.querySelector('[data-tab-id="side_question__' + sideCid + '"]');
          if (tabBtn) {
            const t = String(tabBtn.getAttribute('title') || tabBtn.textContent || '').trim();
            if (t) return t;
          }
        } catch {}
        return '旁路提问';
      }

      function isSidePanelOpenInState(state, ownerId) {
        if (!ownerId) return false;
        const pane = state && state.sidePanel && state.sidePanel.conversationPanes && state.sidePanel.conversationPanes[ownerId];
        if (pane && typeof pane.isPaneOpen === 'boolean') return pane.isPaneOpen;
        try {
          const toggleBtn = document.querySelector('[data-testid="toggle-aux-sidebar"]');
          if (toggleBtn) return toggleBtn.getAttribute('aria-expanded') === 'true';
        } catch {}
        return Boolean(getVisibleSideQuestionCascadeId());
      }

      function isAgentStateRunning(agentState) {
        if (!agentState || typeof agentState !== 'object') return false;
        const status = Number(agentState.status || 0);
        const loopStatus = Number(agentState.executorLoopStatus || 0);
        if (status === 2 || status === 3 || status === 4) return true;
        if (loopStatus === 2 || loopStatus === 3 || loopStatus === 4) return true;
        if (agentState.fullyIdle === false) return true;
        if (Array.isArray(agentState.backgroundTasks)) {
          for (let i = 0; i < agentState.backgroundTasks.length; i++) {
            const bt = agentState.backgroundTasks[i];
            if (!bt || typeof bt !== 'object') continue;
            if ([3, 6, 7].includes(Number(bt.step?.status || 0))) continue;
            if (bt.taskDetails && bt.taskDetails.isDaemon === true) continue;
            const snap = bt.taskSnapshot;
            if (snap && typeof snap === 'object') {
              if (snap.isDaemon !== true) return true;
            } else if (bt.isDaemon !== true) {
              return true;
            }
          }
        }
        if (Array.isArray(agentState.backgroundCommands) && agentState.backgroundCommands.some(item =>
          item && typeof item === 'object' && item.isDaemon !== true && item.isRunning !== false &&
          !['done', 'completed', 'exited', 'failed', 'cancelled', 'canceled'].includes(String(item.status).toLowerCase()))) {
          return true;
        }
        if (agentState.fullyIdle !== true && Array.isArray(agentState.pendingAgentMessages)) {
          for (let i = 0; i < agentState.pendingAgentMessages.length; i++) {
            const m = agentState.pendingAgentMessages[i];
            if (!m || typeof m !== 'object') continue;
            const prio = m.priority;
            if (prio === 1 || prio === 'LOW' || prio === 'MESSAGE_PRIORITY_LOW') continue;
            const delivery = m.deliveryStrategy;
            if (delivery === 1 || delivery === 'NEXT_INVOCATION' || delivery === 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION') continue;
            if (m.hideFromUser === true && (prio === undefined || prio === 0 || prio === 'UNSPECIFIED' || prio === 'MESSAGE_PRIORITY_UNSPECIFIED')) continue;
            return true;
          }
        }
        return false;
      }

      function inspectSideQuestionState(sideCid, state, registry, visibleSideCid) {
        let starting = false;
        const startingList = state && state.conversation && state.conversation.startingConversations;
        if (Array.isArray(startingList)) {
          for (let i = 0; i < startingList.length; i++) {
            const it = startingList[i];
            if (it && it.conversationId === sideCid) {
              const st = it.status || 'creating';
              if (st === 'creating' || st === 'sendingInitial') {
                starting = true;
                break;
              }
            }
          }
        }
        let optAgentState = null;
        let truAgentState = null;
        try {
          const sub = sideQuestionSubs.get(sideCid);
          const pair = (sub && sub.handle && sub.handle.state) || (registry && typeof registry.peek === 'function' ? registry.peek(sideCid) : null);
          if (pair) {
            const opt = pair.optimisticState && typeof pair.optimisticState.getState === 'function' ? pair.optimisticState.getState() : null;
            const tru = pair.trueState && typeof pair.trueState.getState === 'function' ? pair.trueState.getState() : null;
            optAgentState = (opt && opt.agentState) || null;
            truAgentState = (tru && tru.agentState) || null;
          }
        } catch {}
        let domStop = false;
        if (visibleSideCid && visibleSideCid === sideCid) {
          try {
            domStop = Boolean(document.querySelector('[data-testid="side-question-tab-stop"]'));
          } catch {}
        }
        if (starting || domStop || isAgentStateRunning(optAgentState) || isAgentStateRunning(truAgentState)) {
          return { running: true, definitive: true };
        }
        const anyAgentState = optAgentState || truAgentState;
        if (anyAgentState && typeof anyAgentState.status === 'number') {
          return { running: false, definitive: true };
        }
        return { running: false, definitive: false };
      }

      function collectTrackedSideQuestions(state, activeConvId) {
        const now = Date.now();
        const byId = new Map();
        const addTarget = (sideCid, ownerId, priority) => {
          if (!sideCid || !VALID_ID_RE.test(sideCid)) return;
          const prev = byId.get(sideCid);
          const resolvedOwner = ownerId || (prev && prev.ownerId) || runtimeState.sideOwners[sideCid] || '';
          if (resolvedOwner) runtimeState.sideOwners[sideCid] = resolvedOwner;
          if (!prev || priority > prev.priority) {
            byId.set(sideCid, { sideCid, ownerId: resolvedOwner, priority });
          } else if (resolvedOwner && !prev.ownerId) {
            prev.ownerId = resolvedOwner;
          }
        };

        // 1) Already observed running side questions always stay tracked until completion
        const prevKeys = Object.keys(runtimeState.sidePrevRun);
        for (let i = 0; i < prevKeys.length; i++) {
          const cid = prevKeys[i];
          if (runtimeState.sidePrevRun[cid] === 'running') {
            addTarget(cid, runtimeState.sideOwners[cid] || '', 100);
          }
        }

        // 2) Active conversation's open side-question tabs in sidePanelV2
        const panes = state && state.sidePanelV2 && state.sidePanelV2.conversationPanes;
        if (panes && typeof panes === 'object') {
          if (activeConvId && panes[activeConvId] && Array.isArray(panes[activeConvId].tabs)) {
            const tabs = panes[activeConvId].tabs;
            for (let i = 0; i < tabs.length; i++) {
              const sq = tabs[i] && tabs[i].content && tabs[i].content.type === 'sideQuestionView' ? tabs[i].content.sideQuestionView : null;
              if (sq && sq.cascadeId) {
                addTarget(sq.cascadeId, sq.parentCascadeId || activeConvId, 90);
              }
            }
          }
        }

        // 3) Visible DOM side-question tabs & current conversation view
        const visibleSideCid = getVisibleSideQuestionCascadeId();
        if (visibleSideCid) {
          addTarget(visibleSideCid, activeConvId || '', 95);
        }
        try {
          const domTabs = document.querySelectorAll('[data-side-panel-strip="true"] [data-tab-id^="side_question__"]');
          for (let i = 0; i < domTabs.length; i++) {
            const raw = String(domTabs[i].getAttribute('data-tab-id') || '');
            const cid = raw.slice('side_question__'.length);
            if (cid && cid !== 'draft') addTarget(cid, activeConvId || '', 85);
          }
        } catch {}

        // 4) Recently initiated ephemeralForks across any conversation in this window
        const forks = state && state.ephemeralFork && state.ephemeralFork.forks;
        if (forks && typeof forks === 'object') {
          const forkEntries = Object.entries(forks)
            .map(([cid, info]) => ({ cid, ownerId: (info && info.parentConversationId) || '', ts: Number((info && info.startTimestamp) || 0) }))
            .filter((it) => it.cid && (!it.ts || now - it.ts <= SIDE_FORK_TRACK_WINDOW_MS))
            .sort((a, b) => b.ts - a.ts);
          for (let i = 0; i < forkEntries.length; i++) {
            addTarget(forkEntries[i].cid, forkEntries[i].ownerId, 60 - Math.min(30, i));
          }
        }

        return Array.from(byId.values())
          .sort((a, b) => b.priority - a.priority)
          .slice(0, SIDE_MAX_SUBS);
      }

      function disposeSideQuestionSub(sideCid) {
        const sub = sideQuestionSubs.get(sideCid);
        if (!sub) return;
        sideQuestionSubs.delete(sideCid);
        try { if (sub.unsubTrue && typeof sub.unsubTrue.dispose === 'function') sub.unsubTrue.dispose(); } catch {}
        try { if (sub.unsubOpt && typeof sub.unsubOpt.dispose === 'function') sub.unsubOpt.dispose(); } catch {}
        try { if (sub.handle && typeof sub.handle.dispose === 'function') sub.handle.dispose(); } catch {}
      }

      function disposeAllSideQuestionSubs() {
        if (sideEventTimer) {
          clearTimeout(sideEventTimer);
          sideEventTimer = null;
        }
        for (const cid of Array.from(sideQuestionSubs.keys())) {
          disposeSideQuestionSub(cid);
        }
      }

      function scheduleSideQuestionTick() {
        if (disposed || sideEventTimer) return;
        sideEventTimer = setTimeout(() => {
          sideEventTimer = null;
          if (!disposed) liveProbeTick(false);
        }, 60);
      }

      function syncSideQuestionSubscriptions(targets, registry) {
        if (!registry || typeof registry.subscribe !== 'function') return;
        const wanted = new Set();
        for (let i = 0; i < targets.length; i++) {
          const t = targets[i];
          wanted.add(t.sideCid);
          if (sideQuestionSubs.has(t.sideCid)) {
            const existing = sideQuestionSubs.get(t.sideCid);
            if (t.ownerId && !existing.ownerId) existing.ownerId = t.ownerId;
            continue;
          }
          try {
            const handle = registry.subscribe(t.sideCid);
            if (!handle) continue;
            const onChange = () => scheduleSideQuestionTick();
            const unsubTrue =
              handle.state && handle.state.trueState && typeof handle.state.trueState.onDidChange === 'function'
                ? handle.state.trueState.onDidChange(onChange)
                : null;
            const unsubOpt =
              handle.state && handle.state.optimisticState && typeof handle.state.optimisticState.onDidChange === 'function'
                ? handle.state.optimisticState.onDidChange(onChange)
                : null;
            sideQuestionSubs.set(t.sideCid, { handle, unsubTrue, unsubOpt, ownerId: t.ownerId || '' });
          } catch {}
        }
        for (const cid of Array.from(sideQuestionSubs.keys())) {
          if (!wanted.has(cid) && runtimeState.sidePrevRun[cid] !== 'running') {
            disposeSideQuestionSub(cid);
          }
        }
      }

      function openSideQuestion(ownerId, sideCid) {
        if (!sideCid) return;
        const targetOwner = ownerId || runtimeState.sideOwners[sideCid] || getActiveConversationId();
        const store = findReduxStore();
        if (targetOwner && store && typeof store.dispatch === 'function') {
          const panelScope = { kind: 'cascadeId', cascadeId: targetOwner };
          const tabId = 'side_question__' + sideCid;
          try {
            store.dispatch({
              type: 'sidePanelV2/setContent',
              payload: {
                panelScope,
                content: {
                  type: 'sideQuestionView',
                  sideQuestionView: { cascadeId: sideCid, parentCascadeId: targetOwner }
                },
                tabId
              }
            });
            store.dispatch({
              type: 'sidePanel/setSidePanelOpen',
              payload: { panelScope, isOpen: true }
            });
          } catch {}
        }
        if (targetOwner && getActiveConversationId() !== targetOwner) {
          navigateToConversation(targetOwner);
        }
        removeNativeNotification('ag-side-question-done-' + sideCid);
        const rec = runtimeState.sideCompleted[sideCid];
        if (rec && rec.dismissAt === 0) {
          rec.dismissAt = Date.now() + SIDE_ACK_DONE_HOLD_MS;
        }
        scheduleSideQuestionTick();
      }

      function reconcileSideQuestions(state, registry) {
        const now = Date.now();
        const activeConvId = getActiveConversationId();
        const visibleSideCid = getVisibleSideQuestionCascadeId();
        const isHidden = Boolean(document.hidden);
        const targets = collectTrackedSideQuestions(state, activeConvId);
        syncSideQuestionSubscriptions(targets, registry);

        const activePaneV2 =
          activeConvId && state && state.sidePanelV2 && state.sidePanelV2.conversationPanes
            ? state.sidePanelV2.conversationPanes[activeConvId]
            : null;
        const activeSideTabId = activePaneV2 && typeof activePaneV2.activeTabId === 'string' ? activePaneV2.activeTabId : '';
        const activePaneOpen = isSidePanelOpenInState(state, activeConvId);

        let changed = false;
        for (let i = 0; i < targets.length; i++) {
          const { sideCid, ownerId } = targets[i];
          const probe = inspectSideQuestionState(sideCid, state, registry, visibleSideCid);
          const prev = runtimeState.sidePrevRun[sideCid];
          const startedAt = Number(runtimeState.sideStartedAt[sideCid] || 0);
          // Grace period: while stream handshake hasn't delivered first agentState yet, keep running state
          const nowRunning =
            probe.running ||
            (prev === 'running' && !probe.definitive && startedAt > 0 && now - startedAt < 1800);

          if (nowRunning) {
            if (runtimeState.sideCompleted[sideCid]) {
              delete runtimeState.sideCompleted[sideCid];
              removeNativeNotification('ag-side-question-done-' + sideCid);
              changed = true;
            }
            if (prev !== 'running') {
              runtimeState.sidePrevRun[sideCid] = 'running';
              runtimeState.sideStartedAt[sideCid] = now;
              changed = true;
            }
          } else if (prev === 'running') {
            runtimeState.sidePrevRun[sideCid] = 'idle';
            delete runtimeState.sideStartedAt[sideCid];
            const title = getSideQuestionTitle(sideCid, ownerId, state);
            const resolvedOwner = ownerId || runtimeState.sideOwners[sideCid] || '';
            const viewingNow = Boolean(
              !isHidden &&
                resolvedOwner &&
                activeConvId === resolvedOwner &&
                activePaneOpen &&
                (activeSideTabId === 'side_question__' + sideCid || visibleSideCid === sideCid)
            );
            runtimeState.sideCompleted[sideCid] = {
              at: now,
              dismissAt: viewingNow ? now + SIDE_ACTIVE_DONE_HOLD_MS : 0,
              ownerId: resolvedOwner,
              title
            };
            changed = true;
            if (!viewingNow) {
              const ownerSum = resolvedOwner ? getReduxSummary(resolvedOwner) : null;
              const ownerTitle =
                ownerSum && ownerSum.annotations && ownerSum.annotations.title
                  ? String(ownerSum.annotations.title).trim()
                  : ownerSum && ownerSum.summary
                    ? String(ownerSum.summary).trim()
                    : '';
              const msg =
                ownerTitle && resolvedOwner !== activeConvId
                  ? title + '（' + ownerTitle + '）'
                  : title;
              dispatchNativeNotification({
                tag: 'ag-side-question-done-' + sideCid,
                title: '旁路提问已完成',
                message: msg,
                autoDismissMs: 9000,
                primaryAction: { label: '查看', url: '' },
                actionCallback: () => openSideQuestion(resolvedOwner, sideCid)
              });
            }
          } else if (!prev) {
            runtimeState.sidePrevRun[sideCid] = 'idle';
          }
        }

        // Acknowledge completed side questions once user switches to view them, and expire timed ones
        const compIds = Object.keys(runtimeState.sideCompleted);
        for (let i = 0; i < compIds.length; i++) {
          const cid = compIds[i];
          const rec = runtimeState.sideCompleted[cid];
          if (!rec) {
            delete runtimeState.sideCompleted[cid];
            changed = true;
            continue;
          }
          const viewingNow = Boolean(
            !isHidden &&
              activePaneOpen &&
              (!rec.ownerId || activeConvId === rec.ownerId) &&
              (activeSideTabId === 'side_question__' + cid || visibleSideCid === cid)
          );
          if (viewingNow && rec.dismissAt === 0) {
            rec.dismissAt = now + SIDE_ACK_DONE_HOLD_MS;
            removeNativeNotification('ag-side-question-done-' + cid);
            changed = true;
          } else if (rec.dismissAt > 0 && now >= rec.dismissAt) {
            delete runtimeState.sideCompleted[cid];
            changed = true;
          }
        }

        return { changed };
      }

      function getOwnerSideQuestionSummary(ownerId) {
        if (!ownerId) return { runningCount: 0, completedCount: 0, state: '', targetSideCid: '' };
        let runningCount = 0;
        let completedCount = 0;
        let runningTarget = '';
        let completedTarget = '';
        const prevKeys = Object.keys(runtimeState.sidePrevRun);
        for (let i = 0; i < prevKeys.length; i++) {
          const cid = prevKeys[i];
          if (runtimeState.sidePrevRun[cid] === 'running' && runtimeState.sideOwners[cid] === ownerId) {
            runningCount += 1;
            if (!runningTarget) runningTarget = cid;
          }
        }
        const compKeys = Object.keys(runtimeState.sideCompleted);
        for (let i = 0; i < compKeys.length; i++) {
          const cid = compKeys[i];
          const rec = runtimeState.sideCompleted[cid];
          if (rec && (rec.ownerId === ownerId || runtimeState.sideOwners[cid] === ownerId)) {
            completedCount += 1;
            if (!completedTarget) completedTarget = cid;
          }
        }
        return {
          runningCount,
          completedCount,
          state: runningCount > 0 ? 'running' : completedCount > 0 ? 'completed' : '',
          targetSideCid: runningTarget || completedTarget
        };
      }

      function syncSideQuestionDomIndicators(activeConvId) {
        const now = Date.now();
        // 1) Right side-panel tab strip badges (.agy-aux-tab)
        try {
          const tabBtns = document.querySelectorAll('[data-side-panel-strip="true"] [data-tab-id^="side_question__"]');
          for (let i = 0; i < tabBtns.length; i++) {
            const btn = tabBtns[i];
            const raw = String(btn.getAttribute('data-tab-id') || '');
            const cid = raw.slice('side_question__'.length);
            const tabEl = typeof btn.closest === 'function' ? btn.closest('.agy-aux-tab') : btn.parentElement;
            if (!tabEl) continue;
            let st = '';
            if (cid && cid !== 'draft') {
              if (runtimeState.sidePrevRun[cid] === 'running') st = 'running';
              else if (runtimeState.sideCompleted[cid]) st = 'completed';
            }
            const cur = tabEl.getAttribute('data-ag-sq-state') || '';
            if (st !== cur) {
              if (st) tabEl.setAttribute('data-ag-sq-state', st);
              else tabEl.removeAttribute('data-ag-sq-state');
            }
          }
        } catch {}

        // 2) Active side-question header status capsule (#ag-sq-header-status)
        try {
          const visibleSideCid = getVisibleSideQuestionCascadeId();
          const headerTitle = document.querySelector('[data-testid="side-question-tab-header-title"]');
          const titleHost = headerTitle && headerTitle.parentElement ? headerTitle.parentElement : null;
          let st = '';
          let label = '';
          if (visibleSideCid && titleHost) {
            if (runtimeState.sidePrevRun[visibleSideCid] === 'running') {
              st = 'running';
              const elapsed = formatSideElapsed(now - Number(runtimeState.sideStartedAt[visibleSideCid] || now));
              label = elapsed ? '进行中 · ' + elapsed : '进行中';
            } else if (runtimeState.sideCompleted[visibleSideCid]) {
              st = 'completed';
              label = '已完成';
            }
          }
          const existing = document.getElementById('ag-sq-header-status');
          if (!st || !titleHost) {
            if (existing) existing.remove();
            lastSideHeaderSig = '';
          } else {
            const sig = st + '|' + label + '|' + visibleSideCid;
            let pill = existing;
            if (!pill) {
              pill = document.createElement('span');
              pill.id = 'ag-sq-header-status';
              pill.setAttribute('data-ag-i18n-ignore', '1');
              pill.setAttribute('role', 'status');
              pill.setAttribute('aria-live', 'polite');
              lastSideHeaderSig = '';
            }
            if (pill.parentElement !== titleHost) {
              titleHost.appendChild(pill);
              lastSideHeaderSig = '';
            }
            if (sig !== lastSideHeaderSig) {
              pill.setAttribute('data-state', st);
              pill.innerHTML =
                '<span class="ag-sq-status-dot" aria-hidden="true"></span>' +
                '<span class="ag-sq-status-text">' +
                escHtml(label) +
                '</span>';
              lastSideHeaderSig = sig;
            }
          }
        } catch {}

        // 3) Top-right aux-sidebar toggle button badge ([data-testid="toggle-aux-sidebar"])
        try {
          const toggleBtn = document.querySelector('[data-testid="toggle-aux-sidebar"]');
          if (toggleBtn) {
            const summary = getOwnerSideQuestionSummary(activeConvId);
            const cur = toggleBtn.getAttribute('data-ag-sq-aux-state') || '';
            if (summary.state !== cur) {
              if (summary.state) toggleBtn.setAttribute('data-ag-sq-aux-state', summary.state);
              else toggleBtn.removeAttribute('data-ag-sq-aux-state');
            }
          }
        } catch {}
      }

      function sideQuestionTick() {
        if (disposed) return false;
        const store = findReduxStore();
        const state = store && typeof store.getState === 'function' ? store.getState() : null;
        const registry = findTrajectoryRegistry();
        const res = reconcileSideQuestions(state, registry);
        const activeConvId = getActiveConversationId();
        if (!document.hidden) {
          syncSideQuestionDomIndicators(activeConvId);
        }
        return res.changed;
      }

      function readTitlebarCascadeId(titlebar) {
        if (!titlebar) return '';
        try {
          const fk = Object.keys(titlebar).find((k) => k.startsWith('__reactFiber'));
          let f = fk ? titlebar[fk] : null;
          for (let i = 0; i < 16 && f; i++) {
            const p = f.memoizedProps;
            if (p && typeof p === 'object') {
              const raw =
                (typeof p.cascadeId === 'string' && p.cascadeId) ||
                (typeof p.conversationId === 'string' && p.conversationId) ||
                '';
              const cid = raw.trim();
              if (cid && VALID_ID_RE.test(cid)) return cid;
            }
            f = f.return;
          }
        } catch {}
        return '';
      }

      function findTitlebarLeftHost(titlebar) {
        if (!titlebar) return null;
        try {
          const seg = typeof titlebar.querySelector === 'function' ? titlebar.querySelector('[data-testid="breadcrumb-segment"]') : null;
          const nav =
            (seg && typeof seg.closest === 'function' ? seg.closest('nav') : null) ||
            (typeof titlebar.querySelector === 'function' ? titlebar.querySelector('nav') : null);
          let cur = nav || seg;
          while (cur && cur.parentElement && cur.parentElement !== titlebar) {
            cur = cur.parentElement;
          }
          if (!cur || cur.parentElement !== titlebar) return null;
          if (cur.getAttribute && cur.getAttribute('data-testid') === 'pane-titlebar-toolbar') return null;
          if (cur.id === 'ag-topbar-capsules') return null;
          return cur;
        } catch {
          return null;
        }
      }

      function collectVisibleMainHeaderTargets(activeConvId) {
        const targets = [];
        const seenHosts = new Set();
        try {
          const tbs =
            typeof document.querySelectorAll === 'function'
              ? Array.from(document.querySelectorAll('[class*="@container/titlebar"]') || [])
              : [];
          if (tbs.length > 0) {
            for (let i = 0; i < tbs.length; i++) {
              const tb = tbs[i];
              const host = findTitlebarLeftHost(tb);
              if (!host || seenHosts.has(host)) continue;
              const cid = readTitlebarCascadeId(tb) || (tbs.length === 1 ? activeConvId : '');
              if (!cid || !VALID_ID_RE.test(cid)) continue;
              seenHosts.add(host);
              targets.push({ host, cid });
            }
            return targets;
          }
          if (activeConvId && VALID_ID_RE.test(activeConvId)) {
            const seg = document.querySelector('[data-testid="breadcrumb-segment"]');
            if (seg) {
              const nav = typeof seg.closest === 'function' ? seg.closest('nav') : null;
              const host =
                (nav && nav.parentElement && nav.parentElement.parentElement) ||
                (nav && nav.parentElement) ||
                seg.parentElement;
              if (host) {
                targets.push({ host, cid: activeConvId });
              }
            }
          }
        } catch {}
        return targets;
      }

      function probeMainConvRunStateFallback(cid, activeConvId, reduxState, nativeMap) {
        if (!cid) return '';
        const sum =
          reduxState && reduxState.trajectorySummaries && reduxState.trajectorySummaries.summaries
            ? reduxState.trajectorySummaries.summaries[cid]
            : null;
        const summaryActive = isReduxSummaryActive(sum, cid, reduxState);
        const liveState = cid === activeConvId ? probeCurrentConversationLiveState(activeConvId) : null;
        if (liveState === 'RUN_STATE_RUNNING' || summaryActive) return 'RUN_STATE_RUNNING';
        if (liveState === 'RUN_STATE_IDLE') return 'RUN_STATE_IDLE';
        if (isBackendMetricsRunning(cid, activeConvId)) return 'RUN_STATE_RUNNING';
        if (nativeMap && nativeMap.has(cid)) return nativeMap.get(cid);
        if (sum) return 'RUN_STATE_IDLE';
        return '';
      }

      function findExistingMainHeaderPill(host) {
        if (!host || !host.children) return null;
        for (let i = 0; i < host.children.length; i++) {
          const ch = host.children[i];
          if (
            ch &&
            ((ch.getAttribute && ch.getAttribute('data-ag-main-header-status') === '1') ||
              ch.id === 'ag-main-header-status')
          ) {
            return ch;
          }
        }
        return null;
      }

      function syncMainHeaderStatusIndicators(activeConvId, precomputedTargets) {
        if (disposed || document.hidden) return;
        try {
          const now = Date.now();
          const targets = Array.isArray(precomputedTargets)
            ? precomputedTargets
            : collectVisibleMainHeaderTargets(activeConvId);
          const desired = [];
          const activeHosts = new Set();
          let primaryHost = null;

          for (let i = 0; i < targets.length; i++) {
            const { host, cid } = targets[i];
            if (!host || !cid) continue;
            let st = '';
            let label = '';
            if (runtimeState.prevRun[cid] === 'running') {
              st = 'running';
              const elapsed = formatSideElapsed(now - Number(runtimeState.runStartedAt[cid] || now));
              label = elapsed ? '进行中 · ' + elapsed : '进行中';
            } else if (runtimeState.completed[cid]) {
              st = 'completed';
              label = '已完成';
            }
            if (!st) continue;
            activeHosts.add(host);
            if (!primaryHost || cid === activeConvId) {
              primaryHost = host;
            }
            desired.push({ host, cid, st, label });
          }

          // Remove stale pills from hosts that are no longer visible or active
          const staleSet = new Set();
          if (typeof document.querySelectorAll === 'function') {
            const existingAll = document.querySelectorAll('.ag-main-header-status');
            for (let i = 0; i < existingAll.length; i++) {
              staleSet.add(existingAll[i]);
            }
          }
          const byId = document.getElementById('ag-main-header-status');
          if (byId) staleSet.add(byId);
          for (let i = 0; i < targets.length; i++) {
            const p = findExistingMainHeaderPill(targets[i].host);
            if (p) staleSet.add(p);
          }
          for (const el of staleSet) {
            if (!el || !activeHosts.has(el.parentElement)) {
              if (el && typeof el.remove === 'function') el.remove();
            }
          }

          for (let i = 0; i < desired.length; i++) {
            const item = desired[i];
            const isPrimary = item.host === primaryHost;
            let pill = findExistingMainHeaderPill(item.host);
            if (!pill) {
              pill = document.createElement('span');
              pill.className = 'ag-main-header-status';
              pill.setAttribute('data-ag-main-header-status', '1');
              pill.setAttribute('data-ag-i18n-ignore', '1');
              pill.setAttribute('role', 'status');
              pill.setAttribute('aria-live', 'polite');
              item.host.appendChild(pill);
            } else if (pill.parentElement !== item.host) {
              item.host.appendChild(pill);
            }
            const sig = item.st + '|' + item.label + '|' + item.cid + '|' + (isPrimary ? '1' : '0');
            if (pill.getAttribute('data-ag-sig') !== sig) {
              if (isPrimary) {
                pill.id = 'ag-main-header-status';
              } else if (pill.id) {
                if (typeof pill.removeAttribute === 'function') pill.removeAttribute('id');
                else pill.id = '';
              }
              pill.setAttribute('data-state', item.st);
              pill.setAttribute('data-cascade-id', item.cid);
              pill.setAttribute('data-ag-sig', sig);
              pill.innerHTML =
                '<span class="ag-sq-status-dot" aria-hidden="true"></span>' +
                '<span class="ag-sq-status-text">' +
                escHtml(item.label) +
                '</span>';
            }
          }
        } catch {}
      }

      function reconcileRunStates(convList, reduxState = null) {
        const now = Date.now();
        const activeConvId = getActiveConversationId();
        const isHidden = Boolean(document.hidden);
        let transitioned = false;
        let changed = false;
        let hasAnyRunning = false;

        for (let i = 0; i < convList.length; i++) {
          const c = convList[i];
          if (!c || !c.id || c.archived) continue;
          const nowRunning = isRunningState(c.runState);
          if (nowRunning) hasAnyRunning = true;
          const prev = runtimeState.prevRun[c.id];
          if (nowRunning) {
            if (runtimeState.completed[c.id]) {
              delete runtimeState.completed[c.id];
              changed = true;
            }
            if (prev !== 'running') {
              if (prev === 'idle') transitioned = true;
              runtimeState.prevRun[c.id] = 'running';
              runtimeState.runStartedAt[c.id] = resolveMainRunStartMs(c.id, prev, now, reduxState);
              changed = true;
            } else if (!runtimeState.runStartedAt[c.id]) {
              runtimeState.runStartedAt[c.id] = resolveMainRunStartMs(c.id, prev, now, reduxState);
            }
            const inputKey = getMainUserInputKey(c.id, reduxState);
            const previousMeta = runtimeState.lastRunMeta[c.id];
            runtimeState.lastRunMeta[c.id] = {
              startedAt: runtimeState.runStartedAt[c.id],
              userInputKey: inputKey || (prev === 'running' ? previousMeta?.userInputKey : '') || '',
              endedAt: 0
            };
          } else if (prev === 'running') {
            const meta = runtimeState.lastRunMeta[c.id];
            runtimeState.lastRunMeta[c.id] = {
              startedAt: runtimeState.runStartedAt[c.id],
              userInputKey: meta?.userInputKey || getMainUserInputKey(c.id, reduxState),
              endedAt: now
            };
            transitioned = true;
            changed = true;
            runtimeState.prevRun[c.id] = 'idle';
            delete runtimeState.runStartedAt[c.id];
            delete runtimeState.nativeSawRunning[c.id];
            const viewingNow = Boolean(!isHidden && activeConvId && c.id === activeConvId);
            runtimeState.completed[c.id] = {
              at: now,
              dismissAt: viewingNow ? now + ACTIVE_DONE_HOLD_MS : 0
            };
          } else if (!prev) {
            runtimeState.prevRun[c.id] = 'idle';
          }
        }

        const compKeys = Object.keys(runtimeState.completed);
        for (let i = 0; i < compKeys.length; i++) {
          const cid = compKeys[i];
          const rec = runtimeState.completed[cid];
          if (!rec || (rec.dismissAt > 0 && now >= rec.dismissAt)) {
            delete runtimeState.completed[cid];
            changed = true;
          }
        }

        if (transitioned) {
          runtimeState.lastTransitionAt = now;
        }
        return { transitioned, changed, hasAnyRunning };
      }

      function buildLiveSignature(convList, activeConvId) {
        const parts = [activeConvId || ''];
        for (let i = 0; i < convList.length; i++) {
          const c = convList[i];
          if (!c || !c.id || c.archived) continue;
          if (isRunningState(c.runState)) {
            parts.push('R:' + c.id);
          } else if (runtimeState.completed[c.id]) {
            parts.push('D:' + c.id);
          }
          const sideSum = getOwnerSideQuestionSummary(c.id);
          if (sideSum.state === 'running') {
            parts.push('SR:' + c.id + ':' + sideSum.runningCount);
          } else if (sideSum.state === 'completed') {
            parts.push('SD:' + c.id + ':' + sideSum.completedCount);
          }
        }
        return parts.join('|');
      }

      function groupConversations(convList) {
        reconcileRunStates(convList);
        const convsByProject = new Map();
        for (let i = 0; i < convList.length; i++) {
          const c = convList[i];
          if (!c || !c.projectId || !matchesView(c)) continue;
          const isCompleted = Boolean(!isRunningState(c.runState) && runtimeState.completed[c.id]);
          const sideSum = getOwnerSideQuestionSummary(c.id);
          const item =
            isCompleted || sideSum.state
              ? Object.assign({}, c, {
                  isCompleted,
                  sideRunState: sideSum.state,
                  sideTargetId: sideSum.targetSideCid,
                  sideRunningCount: sideSum.runningCount,
                  sideCompletedCount: sideSum.completedCount
                })
              : c;
          let arr = convsByProject.get(c.projectId);
          if (!arr) {
            arr = [];
            convsByProject.set(c.projectId, arr);
          }
          arr.push(item);
        }
        for (const arr of convsByProject.values()) {
          arr.sort((a, b) => {
            const aPri =
              isRunningState(a.runState) || a.sideRunState === 'running'
                ? 2
                : a.isCompleted || a.sideRunState === 'completed'
                  ? 1
                  : 0;
            const bPri =
              isRunningState(b.runState) || b.sideRunState === 'running'
                ? 2
                : b.isCompleted || b.sideRunState === 'completed'
                  ? 1
                  : 0;
            if (aPri !== bPri) return bPri - aPri;
            return (b.updateTimeMs || 0) - (a.updateTimeMs || 0);
          });
        }

        return convsByProject;
      }

      function buildProjectCatalog(nativeProjects, managedProjects, convsByProject) {
        const projects = [];
        const seen = new Set();
        let namesDirty = false;

        const summarizeProject = (id, name, pConvs, totalCount, nativeOrder) => {
          let lastUpdateMs = 0;
          let runningCount = 0;
          let completedCount = 0;
          for (let i = 0; i < pConvs.length; i++) {
            const c = pConvs[i];
            if ((c.updateTimeMs || 0) > lastUpdateMs) lastUpdateMs = c.updateTimeMs || 0;
            if (isRunningState(c.runState) || c.sideRunState === 'running') runningCount += 1;
            else if (c.isCompleted || c.sideRunState === 'completed') completedCount += 1;
          }
          return {
            id,
            name,
            convs: pConvs,
            totalCount: view.archived || view.labels.length ? pConvs.length : totalCount,
            lastUpdateMs,
            runningCount,
            completedCount,
            hasRunning: runningCount > 0,
            hasCompleted: completedCount > 0,
            runBadgeState: runningCount > 0 ? 'running' : completedCount > 0 ? 'completed' : '',
            nativeOrder
          };
        };

        if (nativeProjects.length > 0) {
          for (let i = 0; i < nativeProjects.length; i++) {
            const np = nativeProjects[i];
            seen.add(np.id);
            if (np.name && poConfig.projectNames[np.id] !== np.name) {
              poConfig.projectNames[np.id] = np.name;
              namesDirty = true;
            }
            const pConvs = convsByProject.get(np.id) || [];
            projects.push(
              summarizeProject(np.id, np.name || poConfig.projectNames[np.id] || np.id.slice(0, 8), pConvs, Math.max(pConvs.length, np.nativeCount || 0), np.nativeOrder)
            );
          }
        }
        // 原生虚拟列表会隐藏空对话项目且受筛选影响，补齐项目管理服务里的全部正常项目、会话所属项目和休眠项目。
        {
          const pms = findProjectManagementService();
          const managedById = new Map();
          for (let i = 0; i < managedProjects.length; i++) {
            const mp = managedProjects[i];
            managedById.set(mp.id, mp);
          }
          const hibernatedCatSet = new Set(poConfig.hibernatedCategoryIds);
          const hibernatedCatPids = [];
          for (const [pid, cid] of Object.entries(poConfig.projectCategory)) {
            if (hibernatedCatSet.has(cid)) hibernatedCatPids.push(pid);
          }
          const allPids = new Set(nativeProjects.length ? [
            ...managedById.keys(),
            ...poConfig.hibernatedProjectIds,
            ...hibernatedCatPids,
            ...convsByProject.keys()
          ] : [
            ...managedById.keys(),
            ...poConfig.projectOrder,
            ...Object.keys(poConfig.projectNames),
            ...Object.keys(poConfig.projectCategory),
            ...poConfig.hibernatedProjectIds,
            ...convsByProject.keys()
          ]);
          let idx = projects.length;
          for (const pid of allPids) {
            const nativePid = parseRemoteControlScopedId(pid)?.nativeId || pid;
            if (!pid || !VALID_ID_RE.test(pid) || seen.has(pid) || nativePid === 'outside-of-project' || nativePid === 'default-cli-project') continue;
            if (projectLocation(pid) !== currentLocation) continue;
            // 历史对话和排序可能残留已删项目。仅在原生服务不可用或远端项目列表尚未加载时以缓存/会话兜底。
            const managedProj = managedById.get(pid);
            const state = !managedProj && pms ? getNativeProjectState(pid) : null;
            const project = managedProj || state?.project;
            const cachedName = poConfig.projectNames[pid];
            const isHibernated = poConfig.hibernatedProjectIds.includes(pid) || hibernatedCatSet.has(poConfig.projectCategory[pid]);
            const remoteConversation = Boolean(currentLocation.startsWith('rc~') && !managedProjects.length && !nativeProjects.length && convsByProject.has(pid));
            if (!isHibernated && !remoteConversation && !(pms ? project : cachedName)) continue;
            const pConvs = convsByProject.get(pid) || [];
            if (!isHibernated && !pConvs.length && !managedProj && pms && isHiddenEmptyNativeProject(pid, state)) continue;
            if (project && project.name && poConfig.projectNames[pid] !== project.name) {
              poConfig.projectNames[pid] = project.name;
              namesDirty = true;
            }
            const name = project?.name || cachedName || parseRemoteControlScopedId(pid)?.nativeId;
            seen.add(pid);
            projects.push(summarizeProject(pid, name || '项目 ' + pid.slice(0, 6), pConvs, pConvs.length, idx++));
          }
        }

        // Freeze newly discovered projects into persistent projectOrder so running/updates never shuffle them
        let orderDirty = false;
        if (projects.length > 0) {
          const existingOrder = new Set(poConfig.projectOrder);
          const missing = [];
          for (let i = 0; i < projects.length; i++) {
            const pid = projects[i].id;
            if (pid && !existingOrder.has(pid)) {
              existingOrder.add(pid);
              missing.push(projects[i]);
            }
          }
          if (missing.length > 0) {
            missing.sort((a, b) => (a.nativeOrder || 0) - (b.nativeOrder || 0));
            for (let i = 0; i < missing.length; i++) {
              poConfig.projectOrder.push(missing[i].id);
            }
            if (poConfig.projectOrder.length > 512) {
              poConfig.projectOrder = poConfig.projectOrder.slice(0, 512);
            }
            orderDirty = true;
          }
        }

        // 远端名称和排序只补到内存，等用户编辑时一并保存。
        if (!currentLocation.startsWith('rc~') && (namesDirty || orderDirty)) {
          scheduleProjectNamesSave(currentLocation);
        }
        const requireConvs = view.archived || view.days !== 'any';
        if (!requireConvs && !view.env) return projects;
        return projects.filter(p => isProjectHibernated(p.id) ||
          ((!requireConvs || p.convs.length) && matchesProjectEnv(p.id)));
      }

      function sortProjects(list) {
        const rank = new Map();
        for (let i = 0; i < poConfig.projectOrder.length; i++) {
          rank.set(poConfig.projectOrder[i], i);
        }
        return list.slice().sort((a, b) => {
          const ai = rank.has(a.id) ? rank.get(a.id) : 1e9;
          const bi = rank.has(b.id) ? rank.get(b.id) : 1e9;
          if (ai !== bi) return ai - bi;
          return (a.nativeOrder || 0) - (b.nativeOrder || 0);
        });
      }

      function callBinding(bindingName, payloadObj, timeoutMs = 6000) {
        return new Promise((resolve) => {
          const fn = window[bindingName];
          if (typeof fn !== 'function') {
            resolve(null);
            return;
          }
          const reqId = 'po_' + ++reqSeq + '_' + Date.now();
          const timer = setTimeout(() => {
            pendingReqs.delete(reqId);
            resolve(null);
          }, timeoutMs);
          pendingReqs.set(reqId, (res) => {
            clearTimeout(timer);
            resolve(res);
          });
          try {
            fn(JSON.stringify(Object.assign({ reqId }, payloadObj || {})));
          } catch {
            clearTimeout(timer);
            pendingReqs.delete(reqId);
            resolve(null);
          }
        });
      }

      window.__ag_on_project_organizer_data = (reqId, data) => {
        const cb = pendingReqs.get(reqId);
        if (cb) {
          pendingReqs.delete(reqId);
          cb(data);
        }
      };

      window.__ag_on_project_organizer_saved = (reqId, data) => {
        const cb = pendingReqs.get(reqId);
        if (cb) {
          pendingReqs.delete(reqId);
          cb(data);
        }
      };

      window.__ag_on_project_organizer_sync = (nextCfg) => {
        if (disposed || !nextCfg || typeof nextCfg !== 'object') return;
        if (isDragActive()) {
          pendingSyncConfig = nextCfg;
          return;
        }
        localConfigVersion++;
        localPoConfig = cleanLocalConfig(nextCfg);
        if (!selectedLocation()) viewMode = localPoConfig.viewMode;
        applyHostMode();
        renderOrganizer();
      };

      window.__ag_on_cloud_organizer_sync = (nextCfg) => {
        if (disposed || !nextCfg || typeof nextCfg !== 'object') return;
        cloudConfigVersion++;
        if (isDragActive()) {
          pendingCloudConfig = nextCfg;
          return;
        }
        clearTimeout(nameSaveTimers.get('cloud'));
        nameSaveTimers.delete('cloud');
        cloudPoConfig = cleanLocalConfig(nextCfg);
        renderOrganizer({ fromSilentRefresh: true });
      };

      window.__ag_on_remote_organizers_sync = (state) => {
        if (disposed || !state || typeof state !== 'object') return;
        remoteOrganizersState = state;
        remoteVersion++;
        renderOrganizer({ fromSilentRefresh: true });
      };

      function persistConfig(locationId = currentLocation) {
        clearTimeout(nameSaveTimers.get(locationId));
        nameSaveTimers.delete(locationId);
        if (!locationId) {
          localConfigVersion++;
          localPoConfig = cleanLocalConfig(localPoConfig);
          if (!currentLocation) poConfig = localPoConfig;
          void callBinding('__agSaveProjectOrganizerConfig', {
            scope: { kind: 'local' }, projectOrganizer: localPoConfig
          });
          return;
        }
        if (locationId === 'cloud') {
          cloudConfigVersion++;
          cloudPoConfig = cleanLocalConfig(cloudPoConfig);
          if (currentLocation === 'cloud') poConfig = cloudPoConfig;
          return callBinding('__agSaveProjectOrganizerConfig', {
            scope: { kind: 'cloud' }, projectOrganizer: cloudPoConfig
          });
        }
        const section = remoteSections.get(locationId);
        const { deviceId, config } = section;
        const projectOrganizer = stripRemotePrefixFromOrganizerConfig(config, locationId);
        const group = deviceId ? 'peers' : 'fallbackByLocation';
        const entry = { ...remoteOrganizersState[group]?.[deviceId || locationId], deviceId, locationId, config: projectOrganizer };
        section.entry = entry;
        remoteOrganizersState[group] = { ...remoteOrganizersState[group], [deviceId || locationId]: entry };
        if (deviceId) delete remoteOrganizersState.fallbackByLocation?.[locationId];
        remoteVersion++;
        void callBinding('__agSaveProjectOrganizerConfig', {
          scope: { kind: 'remote', locationId, deviceId }, projectOrganizer
        });
      }

      function scheduleProjectNamesSave(location) {
        clearTimeout(nameSaveTimers.get(location));
        nameSaveTimers.set(location, setTimeout(() => {
          if (!disposed) persistConfig(location);
        }, 1200));
      }

      function hasActivePollingNeed() {
        const now = Date.now();
        if (now - (runtimeState.lastTransitionAt || 0) < RECENT_TRANSITION_WINDOW_MS) return true;
        const keys = Object.keys(runtimeState.prevRun);
        for (let i = 0; i < keys.length; i++) {
          if (runtimeState.prevRun[keys[i]] === 'running') return true;
        }
        return false;
      }

      function scheduleNextRefresh(overrideDelayMs = null, forceNext = null, maxPages = null) {
        if (disposed) return;
        if (refreshTimer) {
          clearTimeout(refreshTimer);
          refreshTimer = null;
        }
        const activeNeed = hasActivePollingNeed();
        const delay =
          Number.isFinite(overrideDelayMs) && overrideDelayMs >= 50
            ? overrideDelayMs
            : activeNeed
              ? REFRESH_ACTIVE_MS
              : REFRESH_IDLE_MS;
        const shouldForce = forceNext !== null ? Boolean(forceNext) : activeNeed;
        // 操作后的短延时强刷需要全量对账，避免已删除或归档条目残留。
        const pages = maxPages ?? (activeNeed && overrideDelayMs === null ? 1 : 4);
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          if (disposed) return;
          if (!document.hidden && viewMode !== 'native' && document.getElementById('ag-project-organizer-body')) {
            void fetchOrganizerData(shouldForce, { silent: true, maxPages: pages });
          } else {
            scheduleNextRefresh();
          }
        }, delay);
      }

      async function fetchOrganizerData(force = false, opts = {}) {
        if (disposed) return;
        const silent = Boolean(opts && opts.silent);
        const maxPages = silent && conversations.length > 0 && opts.maxPages === 1 ? 1 : 4;
        if (isRefreshing) {
          if (force && !silent) queuedManualRefresh = true;
          else if (force) queuedRefreshPages = Math.max(queuedRefreshPages, maxPages);
          return;
        }
        const reqVer = localConfigVersion;
        const cloudVer = cloudConfigVersion;
        const remoteVer = remoteVersion;
        isRefreshing = true;
        refreshIsManual = !silent;
        updateRefreshButtonSpin();
        try {
          const res = await callBinding('__agGetProjectOrganizerData', {
            force: Boolean(force),
            ...(!silent && force ? { forceSync: true } : {}),
            ...(view?.inventory),
            maxPages
          }, 8000);
          if (disposed) return;
          if (res && res.ok) {
            if (res.cloudConfig && cloudVer === cloudConfigVersion && !nameSaveTimers.has('cloud') &&
                !creatingCategory && !renamingCatId && !isDragActive()) {
              cloudPoConfig = cleanLocalConfig(res.cloudConfig);
            }
            if (res.remoteOrganizers && remoteVer === remoteVersion) {
              remoteOrganizersState = res.remoteOrganizers;
              remoteVersion++;
            }
            lsAvailable = Boolean(res.lsAvailable);
            if (Array.isArray(res.conversations)) {
              conversations = res.conversations;
            }
            if (
              res.config &&
              typeof res.config === 'object' &&
              reqVer === localConfigVersion &&
              !creatingCategory &&
              !renamingCatId &&
              !renamingConvId &&
              !isDragActive()
            ) {
              const mergedNames = Object.assign({}, res.config.projectNames || {}, localPoConfig.projectNames);
              const mergedOrder = Array.isArray(res.config.projectOrder) ? res.config.projectOrder.slice() : [];
              const orderSeen = new Set(mergedOrder);
              for (let i = 0; i < localPoConfig.projectOrder.length; i++) {
                const pid = localPoConfig.projectOrder[i];
                if (!orderSeen.has(pid)) {
                  orderSeen.add(pid);
                  mergedOrder.push(pid);
                }
              }
              localPoConfig = cleanLocalConfig({ ...res.config, projectNames: mergedNames, projectOrder: mergedOrder });
              if (!selectedLocation()) viewMode = localPoConfig.viewMode;
              applyHostMode();
            }
          }
        } finally {
          isRefreshing = false;
          refreshIsManual = false;
          if (!disposed) {
            updateRefreshButtonSpin();
            renderOrganizer({ fromSilentRefresh: silent });
            if (queuedManualRefresh) {
              queuedManualRefresh = false;
              queuedRefreshPages = 0;
              void fetchOrganizerData(true);
            } else if (queuedRefreshPages) {
              scheduleNextRefresh(120, true, queuedRefreshPages);
              queuedRefreshPages = 0;
            } else {
              scheduleNextRefresh();
            }
          }
        }
      }

      function updateRefreshButtonSpin() {
        const btn = document.getElementById('ag-po-refresh-btn');
        if (btn) btn.classList.toggle('is-spinning', Boolean(isRefreshing && refreshIsManual));
      }

      function liveProbeTick(fromNativeMutation = false) {
        if (disposed || document.hidden) return;
        const sideChanged = sideQuestionTick();
        const activeConvId = getActiveConversationId();
        let activeChanged = false;
        if (activeConvId !== lastActiveConvId) {
          acknowledgeActiveConversation(activeConvId, lastActiveConvId);
          activeConvEnteredAt = Date.now();
          lastActiveConvId = activeConvId;
          activeChanged = true;
        }
        let reduxState = null;
        try {
          const store = findReduxStore();
          reduxState = store && typeof store.getState === 'function' ? store.getState() : null;
        } catch {}
        const headerTargets = collectVisibleMainHeaderTargets(activeConvId);

        if (viewMode === 'native') {
          const seenIds = new Set();
          const nativeMap = headerTargets.length > 0 ? readNativeSidebarLiveMap() : null;
          const syntheticConvs = [];
          for (let i = 0; i < headerTargets.length; i++) {
            const cid = headerTargets[i].cid;
            if (!cid || seenIds.has(cid)) continue;
            seenIds.add(cid);
            const rs = probeMainConvRunStateFallback(cid, activeConvId, reduxState, nativeMap);
            if (rs) syntheticConvs.push({ id: cid, runState: rs, archived: false });
          }
          reconcileRunStates(syntheticConvs, reduxState);
          syncMainHeaderStatusIndicators(activeConvId, headerTargets);
          return;
        }

        const effective = buildEffectiveConversations();
        let reconcileList = effective;
        if (headerTargets.length > 0) {
          const effIds = new Set();
          for (let i = 0; i < effective.length; i++) {
            if (effective[i] && effective[i].id) effIds.add(effective[i].id);
          }
          const extras = [];
          const extraSeen = new Set();
          for (let i = 0; i < headerTargets.length; i++) {
            const cid = headerTargets[i].cid;
            if (!cid || effIds.has(cid) || extraSeen.has(cid)) continue;
            extraSeen.add(cid);
            const rs = probeMainConvRunStateFallback(cid, activeConvId, reduxState, null);
            if (rs) extras.push({ id: cid, runState: rs, archived: false });
          }
          if (extras.length > 0) {
            reconcileList = effective.concat(extras);
          }
        }
        const rec = reconcileRunStates(reconcileList, reduxState);
        syncMainHeaderStatusIndicators(activeConvId, headerTargets);
        const sig = buildLiveSignature(effective, activeConvId);
        const viewChanged = view && (view.state?.trajectorySummaries?.summaries !== reduxState?.trajectorySummaries?.summaries ||
          (view.prs && view.state?.githubApi?.queries !== reduxState?.githubApi?.queries) ||
          (view.subtitles && view.state?.newConvoWorkspace !== reduxState?.newConvoWorkspace) ||
          (!view.storage && findStorageService()) ||
          (!view.pms && findProjectManagementService()) ||
          (view.pms?.projectsStateProvider?.getState?.() !== view.projectsState));
        const changed = viewChanged || sig !== lastLiveSig || rec.changed || activeChanged || sideChanged;
        if (changed) {
          lastLiveSig = sig;
          renderOrganizer({ fromSilentRefresh: true, precomputedConvs: effective });
        }
        const now = Date.now();
        if (rec.transitioned || (fromNativeMutation && now - lastNativeSyncAt >= NATIVE_SYNC_INTERVAL_MS)) {
          lastNativeSyncAt = now;
          void fetchOrganizerData(false, { silent: true, maxPages: 1 });
        } else if (changed && !fromNativeMutation) {
          scheduleNextRefresh();
        }
      }

      function closeSubmenu() {
        if (submenuCloseTimer) {
          clearTimeout(submenuCloseTimer);
          submenuCloseTimer = null;
        }
        const sub = document.getElementById('ag-po-submenu');
        if (sub) sub.remove();
        activeSubmenuParentId = '';
        const menu = document.getElementById('ag-po-menu');
        if (menu) {
          const prev = menu.querySelectorAll('[data-sub-open="1"]');
          for (let i = 0; i < prev.length; i++) prev[i].removeAttribute('data-sub-open');
        }
      }

      function syncDropdownTriggerState() {
        const modeBtn = document.getElementById('ag-po-mode-btn');
        if (modeBtn) {
          const isOpen = openMenu?.type === 'mode';
          setAttrIfChanged(modeBtn, 'aria-expanded', isOpen ? 'true' : 'false');
          setAttrIfChanged(modeBtn, 'data-open', isOpen ? '1' : null);
        }
        const envBtn = document.getElementById('ag-po-env-btn');
        if (envBtn) {
          const isOpen = openMenu?.type === 'env';
          setAttrIfChanged(envBtn, 'aria-expanded', isOpen ? 'true' : 'false');
          setAttrIfChanged(envBtn, 'data-open', isOpen ? '1' : null);
        }
      }

      function closeMenu() {
        closeSubmenu();
        const el = document.getElementById('ag-po-menu');
        if (el) el.remove();
        if (openMenu && openMenu.rowEl) {
          openMenu.rowEl.removeAttribute('data-menu-open');
        }
        openMenu = null;
        syncDropdownTriggerState();
      }

      function isCategoryHibernated(catId, cfg = poConfig) {
        return Boolean(catId && Array.isArray(cfg?.hibernatedCategoryIds) && cfg.hibernatedCategoryIds.includes(catId));
      }

      function isProjectHibernated(projectId, cfg = poConfig) {
        if (!projectId || !cfg) return false;
        if (Array.isArray(cfg.hibernatedProjectIds) && cfg.hibernatedProjectIds.includes(projectId)) return true;
        return isCategoryHibernated(cfg.projectCategory?.[projectId], cfg);
      }

      function getVisibleCategories(hibernatedOnly = viewMode === 'hibernated', cfg = poConfig) {
        const cats = Array.isArray(cfg?.categories) ? cfg.categories : [];
        return cats.filter((c) => isCategoryHibernated(c.id, cfg) === Boolean(hibernatedOnly));
      }

      function createCategory(rawName, assignPid = '') {
        const name = String(rawName || '').trim().slice(0, 48);
        if (!name) return false;
        const existing = poConfig.categories.find((c) => c.name.toLowerCase() === name.toLowerCase());
        let targetId;
        if (existing) {
          targetId = existing.id;
          existing.collapsed = false;
          poConfig.hibernatedCategoryIds = poConfig.hibernatedCategoryIds.filter((id) => id !== existing.id);
        } else {
          targetId = 'cat_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
          poConfig.categories.push({ id: targetId, name, collapsed: false });
        }
        if (assignPid && VALID_ID_RE.test(assignPid)) {
          poConfig.projectCategory[assignPid] = targetId;
          poConfig.hibernatedProjectIds = poConfig.hibernatedProjectIds.filter((id) => id !== assignPid);
          placeProjectAtCategoryEnd(assignPid, targetId);
        }
        viewMode = poConfig.viewMode = 'categories';
        applyHostMode();
        persistConfig();
        return true;
      }

      function renameCategory(catId, rawName) {
        const name = String(rawName || '').trim().slice(0, 48);
        if (!name) return false;
        const cat = poConfig.categories.find((c) => c.id === catId);
        if (!cat) return false;
        cat.name = name;
        persistConfig();
        return true;
      }

      function moveCategory(catId, delta) {
        const visible = getVisibleCategories(isCategoryHibernated(catId));
        const vIdx = visible.findIndex((c) => c.id === catId);
        if (vIdx < 0) return;
        const nextVIdx = vIdx + delta;
        if (nextVIdx < 0 || nextVIdx >= visible.length) return;
        const fromIdx = poConfig.categories.findIndex((c) => c.id === catId);
        const targetId = visible[nextVIdx].id;
        if (fromIdx < 0) return;
        const [item] = poConfig.categories.splice(fromIdx, 1);
        const targetIdx = poConfig.categories.findIndex((c) => c.id === targetId);
        poConfig.categories.splice(delta > 0 ? targetIdx + 1 : targetIdx, 0, item);
        persistConfig();
        renderOrganizer();
      }

      function deleteCategory(catId) {
        const wasHib = isCategoryHibernated(catId);
        poConfig.categories = poConfig.categories.filter((c) => c.id !== catId);
        poConfig.hibernatedCategoryIds = poConfig.hibernatedCategoryIds.filter((id) => id !== catId);
        for (const [pid, cid] of Object.entries(poConfig.projectCategory)) {
          if (cid === catId) {
            if (wasHib && !poConfig.hibernatedProjectIds.includes(pid) && poConfig.hibernatedProjectIds.length < 256) {
              poConfig.hibernatedProjectIds.push(pid);
            }
            delete poConfig.projectCategory[pid];
          }
        }
        persistConfig();
        renderOrganizer();
      }

      function hibernateCategory(catId) {
        if (!catId) return;
        const cat = poConfig.categories.find((c) => c.id === catId);
        if (!cat) return;
        if (!poConfig.hibernatedCategoryIds.includes(catId)) {
          poConfig.hibernatedCategoryIds.push(catId);
        }
        for (const [pid, cid] of Object.entries(poConfig.projectCategory)) {
          if (cid === catId && !poConfig.hibernatedProjectIds.includes(pid) && poConfig.hibernatedProjectIds.length < 256) {
            poConfig.hibernatedProjectIds.push(pid);
          }
        }
        persistConfig();
        renderOrganizer();
      }

      function restoreCategory(catId) {
        if (!catId) return;
        const cat = poConfig.categories.find((c) => c.id === catId);
        if (!cat) return;
        poConfig.hibernatedCategoryIds = poConfig.hibernatedCategoryIds.filter((id) => id !== catId);
        const memberPids = new Set();
        for (const [pid, cid] of Object.entries(poConfig.projectCategory)) {
          if (cid === catId) memberPids.add(pid);
        }
        if (memberPids.size > 0) {
          poConfig.hibernatedProjectIds = poConfig.hibernatedProjectIds.filter((id) => !memberPids.has(id));
        }
        cat.collapsed = false;
        persistConfig();
        renderOrganizer();
      }

      function placeProjectAtCategoryEnd(projectId, catId) {
        if (!projectId) return;
        const targetCat = catId || '';
        const nextOrder = poConfig.projectOrder.filter((id) => id !== projectId);
        let insertAfter = -1;
        for (let i = 0; i < nextOrder.length; i++) {
          const pid = nextOrder[i];
          const pCat = poConfig.projectCategory[pid] || '';
          if (pCat === targetCat) insertAfter = i;
        }
        if (insertAfter >= 0) {
          nextOrder.splice(insertAfter + 1, 0, projectId);
        } else {
          nextOrder.push(projectId);
        }
        poConfig.projectOrder = nextOrder;
      }

      function reorderCategoryToIndex(catId, insertIndex) {
        const visible = getVisibleCategories(isCategoryHibernated(catId));
        const fromVIdx = visible.findIndex((c) => c.id === catId);
        if (fromVIdx < 0) return false;
        let toVIdx = insertIndex > fromVIdx ? insertIndex - 1 : insertIndex;
        if (toVIdx < 0) toVIdx = 0;
        if (toVIdx >= visible.length) toVIdx = visible.length - 1;
        if (toVIdx === fromVIdx) return false;
        const fromIdx = poConfig.categories.findIndex((c) => c.id === catId);
        if (fromIdx < 0) return false;
        const [item] = poConfig.categories.splice(fromIdx, 1);
        const restVisible = visible.filter((c) => c.id !== catId);
        if (toVIdx >= restVisible.length) {
          const anchor = restVisible[restVisible.length - 1];
          const anchorIdx = anchor ? poConfig.categories.findIndex((c) => c.id === anchor.id) : poConfig.categories.length - 1;
          poConfig.categories.splice(anchorIdx + 1, 0, item);
        } else {
          const anchorIdx = poConfig.categories.findIndex((c) => c.id === restVisible[toVIdx].id);
          poConfig.categories.splice(anchorIdx >= 0 ? anchorIdx : poConfig.categories.length, 0, item);
        }
        persistConfig();
        renderOrganizer();
        return true;
      }

      function reorderProjectDrop(projectId, drop) {
        if (!projectId || !drop || drop.isNoop) return false;
        const curCatId = poConfig.projectCategory[projectId] || '';
        if (drop.mode === 'into-category') {
          const targetCatId = drop.targetCatId || '';
          if (curCatId === targetCatId) return false;
          if (targetCatId) {
            poConfig.projectCategory[projectId] = targetCatId;
          } else {
            delete poConfig.projectCategory[projectId];
          }
          placeProjectAtCategoryEnd(projectId, targetCatId);
          persistConfig();
          renderOrganizer();
          return true;
        }
        if (drop.mode === 'insert-project') {
          const targetCatId = drop.targetCatId || '';
          const groupIds = Array.isArray(drop.groupIds) ? drop.groupIds : [];
          const oldIdx = groupIds.indexOf(projectId);
          const sameCat = !drop.updateCategory || curCatId === targetCatId;
          if (sameCat && oldIdx >= 0 && (drop.insertIndex === oldIdx || drop.insertIndex === oldIdx + 1)) {
            return false;
          }
          if (drop.updateCategory) {
            if (targetCatId) {
              poConfig.projectCategory[projectId] = targetCatId;
            } else {
              delete poConfig.projectCategory[projectId];
            }
          }
          const groupWithout = groupIds.filter((id) => id !== projectId);
          const adjIdx = oldIdx >= 0 && drop.insertIndex > oldIdx ? drop.insertIndex - 1 : drop.insertIndex;
          const nextOrder = poConfig.projectOrder.filter((id) => id !== projectId);
          for (let i = 0; i < groupWithout.length; i++) {
            if (!nextOrder.includes(groupWithout[i])) nextOrder.push(groupWithout[i]);
          }
          if (groupWithout.length === 0) {
            nextOrder.push(projectId);
          } else if (adjIdx <= 0) {
            const pos = nextOrder.indexOf(groupWithout[0]);
            nextOrder.splice(pos >= 0 ? pos : 0, 0, projectId);
          } else if (adjIdx < groupWithout.length) {
            const pos = nextOrder.indexOf(groupWithout[adjIdx]);
            nextOrder.splice(pos >= 0 ? pos : nextOrder.length, 0, projectId);
          } else {
            const pos = nextOrder.indexOf(groupWithout[groupWithout.length - 1]);
            nextOrder.splice(pos >= 0 ? pos + 1 : nextOrder.length, 0, projectId);
          }
          poConfig.projectOrder = nextOrder;
          persistConfig();
          renderOrganizer();
          return true;
        }
        return false;
      }

      function assignProjectToCategory(projectId, catId) {
        if (!projectId) return;
        const prevCatId = poConfig.projectCategory[projectId] || '';
        const nextCatId = catId || '';
        if (nextCatId) {
          poConfig.projectCategory[projectId] = nextCatId;
          const cat = poConfig.categories.find((c) => c.id === nextCatId);
          if (cat) cat.collapsed = false;
        } else {
          delete poConfig.projectCategory[projectId];
          poConfig.uncategorizedCollapsed = false;
        }
        if (prevCatId !== nextCatId) {
          placeProjectAtCategoryEnd(projectId, nextCatId);
        }
        persistConfig();
        renderOrganizer();
      }

      function hibernateProject(projectId) {
        if (!projectId) return;
        if (!poConfig.hibernatedProjectIds.includes(projectId)) {
          poConfig.hibernatedProjectIds.push(projectId);
        }
        persistConfig();
        renderOrganizer();
      }

      function restoreProject(projectId) {
        if (!projectId) return;
        poConfig.hibernatedProjectIds = poConfig.hibernatedProjectIds.filter((id) => id !== projectId);
        const catId = poConfig.projectCategory[projectId];
        if (catId && isCategoryHibernated(catId)) {
          delete poConfig.projectCategory[projectId];
          poConfig.uncategorizedCollapsed = false;
          placeProjectAtCategoryEnd(projectId, '');
        } else if (catId) {
          const cat = poConfig.categories.find((c) => c.id === catId);
          if (cat) cat.collapsed = false;
        } else {
          poConfig.uncategorizedCollapsed = false;
        }
        persistConfig();
        renderOrganizer();
      }

      function toggleProjectExpanded(projectId) {
        if (!projectId) return;
        if (poConfig.expandedProjectIds.includes(projectId)) {
          poConfig.expandedProjectIds = poConfig.expandedProjectIds.filter((id) => id !== projectId);
        } else {
          poConfig.expandedProjectIds.push(projectId);
        }
        persistConfig();
        renderOrganizer();
      }

      function toggleCategoryCollapsed(catId) {
        if (catId === '__uncat__') {
          poConfig.uncategorizedCollapsed = !poConfig.uncategorizedCollapsed;
        } else {
          const cat = poConfig.categories.find((c) => c.id === catId);
          if (!cat) return;
          cat.collapsed = !cat.collapsed;
        }
        persistConfig();
        renderOrganizer();
      }

      function setViewMode(mode) {
        if (mode !== 'categories' && mode !== 'hibernated' && mode !== 'native') return;
        closeMenu();
        viewMode = poConfig.viewMode = mode;
        applyHostMode();
        persistConfig();
        renderOrganizer();
        if (mode !== 'native') {
          void fetchOrganizerData(true, { silent: true });
        }
      }

      function positionMenu(menuEl, anchorEl, fallbackRowEl, point, opts) {
        const vw = window.innerWidth || 1200;
        const vh = window.innerHeight || 800;
        menuEl.style.left = '0px';
        menuEl.style.top = '0px';
        const mw = menuEl.offsetWidth || 196;
        const mh = menuEl.offsetHeight || 160;
        if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
          let left = point.x;
          if (left + mw > vw - 8) left = Math.max(8, point.x - mw);
          let top = point.y;
          if (top + mh > vh - 8) top = Math.max(8, vh - mh - 8);
          menuEl.style.left = Math.round(left) + 'px';
          menuEl.style.top = Math.round(top) + 'px';
          return;
        }
        let rect = anchorEl ? anchorEl.getBoundingClientRect() : null;
        if ((!rect || (rect.width === 0 && rect.height === 0)) && fallbackRowEl) {
          rect = fallbackRowEl.getBoundingClientRect();
        }
        if (!rect) rect = { left: 8, right: 200, top: 8, bottom: 32 };
        let left;
        if (opts && opts.align === 'left') {
          left = Math.max(8, Math.min(rect.left, vw - mw - 8));
        } else {
          left = Math.min(rect.right - mw, vw - mw - 8);
          if (left < 8) left = Math.max(8, Math.min(rect.left, vw - mw - 8));
        }
        let top = rect.bottom + 4;
        if (top + mh > vh - 8) {
          top = Math.max(8, rect.top - mh - 4);
        }
        menuEl.style.left = Math.round(left) + 'px';
        menuEl.style.top = Math.round(top) + 'px';
      }

      function positionSubmenu(subEl, triggerEl) {
        const vw = window.innerWidth || 1200;
        const vh = window.innerHeight || 800;
        subEl.style.left = '0px';
        subEl.style.top = '0px';
        const sw = subEl.offsetWidth || 184;
        const sh = subEl.offsetHeight || 120;
        const rect = triggerEl && typeof triggerEl.getBoundingClientRect === 'function'
          ? triggerEl.getBoundingClientRect()
          : { left: 200, right: 200, top: 40, bottom: 68 };
        let left = rect.right + 2;
        if (left + sw > vw - 8) {
          left = Math.max(8, rect.left - sw - 2);
        }
        let top = rect.top - 4;
        if (top + sh > vh - 8) {
          top = Math.max(8, vh - sh - 8);
        }
        subEl.style.left = Math.round(left) + 'px';
        subEl.style.top = Math.round(top) + 'px';
      }

      function openProjectMenu(projectId, anchorEl, rowEl) {
        const location = projectLocation(projectId);
        if (!selectOrganizer(location)) return;
        if (openMenu && openMenu.type === 'project' && openMenu.id === projectId) {
          closeMenu();
          return;
        }
        closeMenu();
        const curCatId = poConfig.projectCategory[projectId] || '';
        const isHib = isProjectHibernated(projectId);
        const nativeCaps = getProjectNativeCapabilities(projectId);
        const menu = document.createElement('div');
        menu.id = 'ag-po-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('data-ag-i18n-ignore', '1');

        const checkSvg =
          '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5L6.5 11.5L12.5 4.5"/></svg>';
        const plusSvg =
          '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>';
        const settingsSvg =
          '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="2.2"/><path d="M13.2 8a5.2 5.2 0 0 0-.08-.9l1.38-1.08-1.3-2.25-1.66.62a5.2 5.2 0 0 0-1.56-.9L9.7 1.75H7.1l-.28 1.74a5.2 5.2 0 0 0-1.56.9l-1.66-.62-1.3 2.25L3.68 7.1a5.2 5.2 0 0 0 0 1.8L2.3 9.98l1.3 2.25 1.66-.62c.47.38 1 .69 1.56.9l.28 1.74h2.6l.28-1.74c.56-.21 1.09-.52 1.56-.9l1.66.62 1.3-2.25-1.38-1.08c.05-.3.08-.6.08-.9z"/></svg>';
        const finderSvg =
          '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.5h4.8A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-7z"/><path d="M7.5 9.5L11 6M8.5 6H11v2.5"/></svg>';
        const sleepSvg =
          '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12.5 9.8A5.2 5.2 0 1 1 6.2 3.5a4.1 4.1 0 0 0 6.3 6.3z"/></svg>';
        const restoreSvg =
          '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8a5 5 0 1 1 1.5 3.6M3 4.5V8h3.5"/></svg>';

        let html = '<div class="ag-po-menu-sec">移至分类</div>';
        const activeCats = getVisibleCategories(false);
        for (let i = 0; i < activeCats.length; i++) {
          const cat = activeCats[i];
          const selected = curCatId === cat.id;
          html +=
            '<button type="button" class="ag-po-menu-item" data-act="assign" data-cat-id="' +
            escHtml(cat.id) +
            '">' +
            '<span class="ag-po-menu-check">' +
            (selected ? checkSvg : '') +
            '</span>' +
            '<span class="ag-po-menu-label">' +
            escHtml(cat.name) +
            '</span>' +
            '</button>';
        }
        if (curCatId) {
          html +=
            '<button type="button" class="ag-po-menu-item" data-act="unassign" data-muted="1">' +
            '<span class="ag-po-menu-check"></span>' +
            '<span class="ag-po-menu-label">移出分类（未分类）</span>' +
            '</button>';
        }
        html +=
          '<button type="button" class="ag-po-menu-item" data-act="new-cat-assign">' +
          '<span class="ag-po-menu-check">' +
          plusSvg +
          '</span>' +
          '<span class="ag-po-menu-label">新建分类并移入…</span>' +
          '</button>' +
          '<div class="ag-po-menu-div"></div>';

        if (nativeCaps.canSettings || nativeCaps.canReveal) {
          if (nativeCaps.canSettings) {
            html +=
              '<button type="button" class="ag-po-menu-item" data-act="project-settings">' +
              '<span class="ag-po-menu-check">' +
              settingsSvg +
              '</span>' +
              '<span class="ag-po-menu-label">项目设置</span>' +
              '</button>';
          }
          if (nativeCaps.canReveal) {
            html +=
              '<button type="button" class="ag-po-menu-item" data-act="reveal-finder">' +
              '<span class="ag-po-menu-check">' +
              finderSvg +
              '</span>' +
              '<span class="ag-po-menu-label">' +
              escHtml(getRevealInFileManagerLabel()) +
              '</span>' +
              '</button>';
          }
          html += '<div class="ag-po-menu-div"></div>';
        }

        if (isHib) {
          html +=
            '<button type="button" class="ag-po-menu-item" data-act="restore">' +
            '<span class="ag-po-menu-check">' +
            restoreSvg +
            '</span>' +
            '<span class="ag-po-menu-label">恢复到活跃列表</span>' +
            '</button>';
        } else {
          html +=
            '<button type="button" class="ag-po-menu-item" data-act="hibernate">' +
            '<span class="ag-po-menu-check">' +
            sleepSvg +
            '</span>' +
            '<span class="ag-po-menu-label">休眠项目（保留对话）</span>' +
            '</button>';
        }

        menu.innerHTML = html;
        menu.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const btn = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
          if (!btn) return;
          const act = btn.getAttribute('data-act');
          closeMenu();
          if (!selectOrganizer(location)) return;
          if (act === 'assign') {
            assignProjectToCategory(projectId, btn.getAttribute('data-cat-id') || '');
          } else if (act === 'unassign') {
            assignProjectToCategory(projectId, '');
          } else if (act === 'new-cat-assign') {
            creatingCategory = true;
            chooseCreateLocation = false;
            setEnvCollapsed(location, false);
            editingLocation = location;
            createAssignProjectId = projectId;
            renamingCatId = '';
            viewMode = poConfig.viewMode = 'categories';
            applyHostMode();
            renderOrganizer();
            focusInlineInput('ag-po-create-input');
          } else if (act === 'project-settings') {
            openNativeProjectSettings(projectId);
          } else if (act === 'reveal-finder') {
            revealProjectInFinder(projectId, nativeCaps.revealUris, nativeCaps.revealFn);
          } else if (act === 'hibernate') {
            hibernateProject(projectId);
          } else if (act === 'restore') {
            restoreProject(projectId);
          }
        });

        if (rowEl) rowEl.setAttribute('data-menu-open', '1');
        document.body.appendChild(menu);
        positionMenu(menu, anchorEl, rowEl);
        openMenu = { type: 'project', id: projectId, anchorEl, rowEl };
      }

      function openCategoryMenu(catId, anchorEl, rowEl) {
        const location = currentLocation;
        if (openMenu?.type === 'category' && openMenu.id === catId && openMenu.location === location) {
          closeMenu();
          return;
        }
        closeMenu();
        const isHib = isCategoryHibernated(catId);
        const visible = getVisibleCategories(isHib);
        const idx = visible.findIndex((c) => c.id === catId);
        if (idx < 0) return;

        const menu = document.createElement('div');
        menu.id = 'ag-po-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('data-ag-i18n-ignore', '1');

        let html =
          '<button type="button" class="ag-po-menu-item" data-act="rename">' +
          '<span class="ag-po-menu-label">重命名分类</span>' +
          '</button>';
        if (idx > 0) {
          html +=
            '<button type="button" class="ag-po-menu-item" data-act="up">' +
            '<span class="ag-po-menu-label">上移</span>' +
            '</button>';
        }
        if (idx < visible.length - 1) {
          html +=
            '<button type="button" class="ag-po-menu-item" data-act="down">' +
            '<span class="ag-po-menu-label">下移</span>' +
            '</button>';
        }
        html += '<div class="ag-po-menu-div"></div>';
        if (isHib) {
          html +=
            '<button type="button" class="ag-po-menu-item" data-act="restore">' +
            '<span class="ag-po-menu-label">恢复分类（含卡内项目）</span>' +
            '</button>';
        } else {
          html +=
            '<button type="button" class="ag-po-menu-item" data-act="hibernate">' +
            '<span class="ag-po-menu-label">休眠分类（含卡内项目）</span>' +
            '</button>';
        }
        html +=
          '<div class="ag-po-menu-div"></div>' +
          '<button type="button" class="ag-po-menu-item" data-act="delete" data-danger="1">' +
          '<span class="ag-po-menu-label">删除分类（保留项目）</span>' +
          '</button>';

        menu.innerHTML = html;
        menu.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const btn = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
          if (!btn) return;
          const act = btn.getAttribute('data-act');
          closeMenu();
          if (!selectOrganizer(location)) return;
          if (act === 'rename') {
            editingLocation = location;
            renamingCatId = catId;
            creatingCategory = false;
            createAssignProjectId = '';
            renderOrganizer();
            focusInlineInput('ag-po-rename-input', true);
          } else if (act === 'up') {
            moveCategory(catId, -1);
          } else if (act === 'down') {
            moveCategory(catId, 1);
          } else if (act === 'hibernate') {
            hibernateCategory(catId);
          } else if (act === 'restore') {
            restoreCategory(catId);
          } else if (act === 'delete') {
            deleteCategory(catId);
          }
        });

        if (rowEl) rowEl.setAttribute('data-menu-open', '1');
        document.body.appendChild(menu);
        positionMenu(menu, anchorEl, rowEl);
        openMenu = { type: 'category', id: catId, location, anchorEl, rowEl };
      }

      const CONV_MENU_ICONS = {
        rename:
          '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11.3 2.5a1.5 1.5 0 0 1 2.1 2.1l-7.5 7.5-2.9.8.8-2.9 7.5-7.5z"/></svg>',
        pin:
          '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.8 2.5l3.7 3.7-1.4 1.4-1-.4-2.5 2.5.4 1.8-1.2 1.2-2.2-2.2-3 3-.6-.6 3-3-2.2-2.2 1.2-1.2 1.8.4 2.5-2.5-.4-1 1.4-1.4z"/></svg>',
        unpin:
          '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.2 2.2l11.6 11.6M9.8 2.5l3.7 3.7-1.4 1.4-1-.4-1.5 1.5M6.1 9.9l-3.5 3.5M4.6 6.7l1.2-1.2 1.8.4"/></svg>',
        read:
          '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.5h11v8h-6.5l-3 2v-2h-1.5z"/><path d="M5.5 7.6l1.7 1.7 3.3-3.4"/></svg>',
        unread:
          '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.8 3.5H2.5v8H4v2l3-2h6.5V7"/><circle cx="12.6" cy="3.8" r="1.8" fill="currentColor" stroke="none"/></svg>',
        copy:
          '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.4"/><path d="M10.5 5.5V3.9A1.4 1.4 0 0 0 9.1 2.5H3.9A1.4 1.4 0 0 0 2.5 3.9v5.2a1.4 1.4 0 0 0 1.4 1.4h1.6"/></svg>',
        fork:
          '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="4.5" cy="3.5" r="1.5"/><circle cx="11.5" cy="3.5" r="1.5"/><circle cx="8" cy="12.5" r="1.5"/><path d="M4.5 5v1.5A2.5 2.5 0 0 0 7 9h2a2.5 2.5 0 0 0 2.5-2.5V5M8 9v2"/></svg>',
        split:
          '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.5"/><path d="M8 2.8v10.4"/></svg>',
        stop:
          '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.5"/><rect x="6" y="6" width="4" height="4" rx="0.6" fill="currentColor" stroke="none"/></svg>',
        archive:
          '<svg width="13" height="13" viewBox="0 -960 960 960" fill="currentColor"><path d="M480-256.16L626.15-402.31L584-444.46l-74,74v-178H450v178l-74-74l-42.15,42.15L480-256.16ZM200-643.85v431.54q0,5.39 3.46,8.85t8.85,3.46H747.69q5.39,0 8.85-3.46t3.46-8.85V-643.85H200ZM215.39-140q-29.92,0-52.65-22.73T140-215.39V-679.77q0-12.85 4.12-24.5t12.35-21.5l56.15-67.92q9.85-12.85 24.62-19.58T268.46-820h422.3q16.46,0 31.42,6.73T747-793.69L803.54-725q8.23,9.85 12.35,21.69T820-678.61v463.23q0,29.92-22.73,52.65T744.61-140H215.39Zm0.23-563.84H744l-43.62-51.92q-1.92-1.92-4.42-3.08T690.77-760H268.85q-2.69,0-5.19,1.15t-4.42,3.08l-43.62,51.92Z"/></svg>',
        delete:
          '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.8 4.2h10.4M6 4.2V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.2M4.3 4.2l.6 8.3A1.2 1.2 0 0 0 6.1 13.6h3.8a1.2 1.2 0 0 0 1.2-1.1l.6-8.3"/></svg>',
        chev:
          '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8 6 12.5"/></svg>'
      };

      function resolveConversationRecord(convId) {
        if (!convId) return { conv: null, projectName: '' };
        const list = buildEffectiveConversations();
        let conv = list.find((c) => c && c.id === convId) || null;
        const sum = getReduxSummary(convId);
        if (!conv && sum) {
          conv = {
            id: convId,
            projectId: (sum.trajectoryMetadata && sum.trajectoryMetadata.projectId) || '',
            title: (sum.annotations && sum.annotations.title) || sum.summary || '未命名对话',
            archived: Boolean(sum.annotations && sum.annotations.archived),
            pinned: Boolean(sum.annotations && sum.annotations.pinned),
            runState: sum.status === 2 ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
            isUnread: isConversationUnread(convId, sum, getActiveConversationId())
          };
        }
        const pid = (conv && conv.projectId) || (sum && sum.trajectoryMetadata && sum.trajectoryMetadata.projectId) || '';
        const config = pid && organizerConfigAt(projectLocation(pid));
        const pState = pid ? getNativeProjectState(pid) : null;
        const projectName =
          (config && config.projectNames[pid]) ||
          (pState && pState.project && pState.project.name) ||
          '';
        return { conv, projectName, sum };
      }

      function isConversationArchivingSupported() {
        try {
          const registry = findFeatureRegistry();
          const cfg = registry && typeof registry.get === 'function' ? registry.get('conversationArchiving') : null;
          if (cfg && cfg.enabled === false) return false;
        } catch {}
        return true;
      }

      function buildConversationMenuItems(conv, projectName, sum) {
        if (!conv || !conv.id) return [];
        const cid = conv.id;
        const pid = conv.projectId || '';
        const readOnly = isConversationReadOnly(cid);
        const isPinned = Boolean(conv.pinned);
        const isUnread = Boolean(conv.isUnread);
        const isRunning = isRunningState(conv.runState);
        const canPinProject = Boolean(pid && pid !== 'outside-of-project' && findStorageService());
        const isProjectPinned = canPinProject && getPinnedProjectIds().includes(pid);
        const items = [];

        items.push({
          id: 'rename',
          label: '重命名',
          icon: CONV_MENU_ICONS.rename,
          disabled: readOnly,
          onClick: () => startConversationRename(cid)
        });

        items.push({
          id: 'pin',
          label: canPinProject ? (isPinned ? '取消置顶此会话' : '置顶此会话') : isPinned ? '取消固定' : '固定',
          icon: isPinned ? CONV_MENU_ICONS.unpin : CONV_MENU_ICONS.pin,
          disabled: readOnly,
          onClick: () => {
            void togglePinConversation(cid, !isPinned);
          }
        });

        if (canPinProject) {
          items.push({
            id: 'pin-workspace',
            label: isProjectPinned ? '取消置顶项目' : '置顶整个项目',
            icon: isProjectPinned ? CONV_MENU_ICONS.unpin : CONV_MENU_ICONS.pin,
            onClick: () => {
              togglePinProject(pid);
            }
          });
        }

        items.push({
          id: 'mark-read',
          label: isUnread ? '标为已读' : '标为未读',
          icon: isUnread ? CONV_MENU_ICONS.read : CONV_MENU_ICONS.unread,
          disabled: !isUnread && readOnly,
          onClick: () => {
            if (isUnread) void markConversationRead(cid);
            else void markConversationUnread(cid);
          }
        });

        // Copy submenu
        const copySub = [];
        if (conv.title) {
          copySub.push({
            id: 'copy-0',
            label: '对话名称',
            onClick: () => copyTextToClipboard(conv.title)
          });
        }
        copySub.push({
          id: 'copy-1',
          label: '会话 ID',
          onClick: () => copyTextToClipboard(getNativeConversationId(cid))
        });
        const wsName = getConversationWorkspaceName(cid, sum);
        if (wsName) {
          copySub.push({
            id: 'copy-ws',
            label: '工作区名称',
            onClick: () => copyTextToClipboard(wsName)
          });
        }
        if (projectName) {
          copySub.push({
            id: 'copy-2',
            label: '项目名称',
            onClick: () => copyTextToClipboard(projectName)
          });
        }

        // Fork submenu
        let forkSub = [];
        let forkingEnabled = true;
        try {
          const registry = findFeatureRegistry();
          const cv = registry && typeof registry.get === 'function' ? registry.get('conversationView') : null;
          if (cv && cv.conversationForkingEnabled === false) forkingEnabled = false;
        } catch {}
        const agent = findAgentService();
        if (forkingEnabled && agent && typeof agent.forkConversation === 'function') {
          forkSub.push({
            id: 'fork-0',
            label: '在当前文件夹派生分支',
            onClick: () => {
              void forkConversationAction(cid, 1);
            }
          });
          if (canForkConversationInWorktree(cid, pid, sum)) {
            forkSub.push({
              id: 'fork-1',
              label: '在新建 Git Worktree 中派生分支',
              onClick: () => {
                void forkConversationAction(cid, 2);
              }
            });
          }
        }

        // Split submenu
        const splitSub = getSplitMenuActions(cid);

        if (copySub.length > 0 || forkSub.length > 0 || splitSub.length > 0) {
          items.push({ type: 'separator', id: 'sep-1' });
        }
        if (copySub.length > 0) {
          items.push({
            id: 'copy',
            type: 'submenu',
            label: '复制',
            icon: CONV_MENU_ICONS.copy,
            items: copySub
          });
        }
        if (forkSub.length > 0) {
          items.push({
            id: 'fork',
            type: 'submenu',
            label: '分叉',
            icon: CONV_MENU_ICONS.fork,
            items: forkSub
          });
        }
        if (splitSub.length > 0) {
          items.push({
            id: 'split',
            type: 'submenu',
            label: '分屏',
            icon: CONV_MENU_ICONS.split,
            items: splitSub
          });
        }

        items.push({ type: 'separator', id: 'sep-2' });

        if (isRunning && agent && typeof agent.forceStopCascadeTree === 'function') {
          items.push({
            id: 'stop',
            label: '停止',
            icon: CONV_MENU_ICONS.stop,
            disabled: readOnly,
            onClick: () => {
              void stopConversation(cid);
            }
          });
        }

        if (isConversationArchivingSupported()) {
          items.push({
            id: 'archive',
            label: conv.archived ? '取消归档' : '归档',
            icon: CONV_MENU_ICONS.archive,
            disabled: readOnly,
            onClick: () => {
              if (conv.archived) void restoreConversation(cid);
              else void archiveConversation(cid, pid);
            }
          });
        }

        items.push({
          id: 'delete',
          label: '删除',
          icon: CONV_MENU_ICONS.delete,
          destructive: true,
          disabled: readOnly,
          onClick: () => openDeleteConfirmDialog(conv)
        });

        return items;
      }

      function shouldUseNativeContextMenu() {
        if (!window.electronNative || typeof window.electronNative.showContextMenu !== 'function') return false;
        try {
          const registry = findFeatureRegistry();
          const cms = registry && typeof registry.get === 'function' ? registry.get('contextMenuSystem') : null;
          if (cms && (cms.enabled === false || cms.useNativeMenu === false)) return false;
        } catch {}
        return true;
      }

      function serializeNativeContextMenuItems(items, cbMap, prefix = 'agpo') {
        return items.map((it, idx) => {
          const id = it.id || prefix + '-' + idx;
          if (it.type === 'separator') {
            return { id, type: 'separator' };
          }
          if (typeof it.onClick === 'function' && !it.disabled) {
            cbMap.set(id, it.onClick);
          }
          const out = {
            id,
            label: it.label,
            type: it.type === 'submenu' ? 'submenu' : it.type === 'checkbox' ? 'checkbox' : 'normal',
            disabled: Boolean(it.disabled)
          };
          if (it.checked !== undefined) out.checked = Boolean(it.checked);
          if (it.accelerator) out.accelerator = it.accelerator;
          if (Array.isArray(it.items) && it.items.length > 0) {
            out.submenu = serializeNativeContextMenuItems(it.items, cbMap, id + '-sub');
          }
          return out;
        });
      }

      function openNativeElectronContextMenu(items, rowEl) {
        const cbMap = new Map();
        const serialized = serializeNativeContextMenuItems(items, cbMap);
        if (rowEl) rowEl.setAttribute('data-menu-open', '1');
        try {
          const promise = window.electronNative.showContextMenu(serialized);
          Promise.resolve(promise)
            .then((selectedId) => {
              if (rowEl) rowEl.removeAttribute('data-menu-open');
              if (selectedId && cbMap.has(selectedId)) {
                try {
                  cbMap.get(selectedId)();
                } catch {}
              }
            })
            .catch(() => {
              if (rowEl) rowEl.removeAttribute('data-menu-open');
            });
          return true;
        } catch {
          if (rowEl) rowEl.removeAttribute('data-menu-open');
          return false;
        }
      }

      function openConversationSubmenu(parentItem, triggerEl) {
        if (!parentItem || !Array.isArray(parentItem.items) || parentItem.items.length === 0) return;
        if (submenuCloseTimer) {
          clearTimeout(submenuCloseTimer);
          submenuCloseTimer = null;
        }
        if (activeSubmenuParentId === parentItem.id && document.getElementById('ag-po-submenu')) {
          return;
        }
        closeSubmenu();
        activeSubmenuParentId = parentItem.id;
        if (triggerEl) triggerEl.setAttribute('data-sub-open', '1');

        const sub = document.createElement('div');
        sub.id = 'ag-po-submenu';
        sub.setAttribute('role', 'menu');
        sub.setAttribute('data-ag-i18n-ignore', '1');
        const subMap = new Map();
        let html = '';
        for (let i = 0; i < parentItem.items.length; i++) {
          const it = parentItem.items[i];
          if (it.type === 'separator') {
            html += '<div class="ag-po-menu-div"></div>';
            continue;
          }
          const subId = it.id || 'sub-' + i;
          subMap.set(subId, it);
          html +=
            '<button type="button" class="ag-po-menu-item" data-sub-act="' +
            escHtml(subId) +
            '"' +
            (it.destructive ? ' data-danger="1"' : '') +
            (it.disabled ? ' disabled' : '') +
            '>' +
            '<span class="ag-po-menu-label">' +
            escHtml(it.label) +
            '</span>' +
            '</button>';
        }
        sub.innerHTML = html;
        sub.addEventListener('mouseenter', () => {
          if (submenuCloseTimer) {
            clearTimeout(submenuCloseTimer);
            submenuCloseTimer = null;
          }
        });
        sub.addEventListener('mouseleave', () => {
          if (submenuCloseTimer) clearTimeout(submenuCloseTimer);
          submenuCloseTimer = setTimeout(() => {
            closeSubmenu();
          }, 180);
        });
        sub.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const btn = ev.target && ev.target.closest ? ev.target.closest('[data-sub-act]') : null;
          if (!btn || btn.disabled) return;
          const it = subMap.get(btn.getAttribute('data-sub-act') || '');
          closeMenu();
          if (it && typeof it.onClick === 'function') it.onClick();
        });
        document.body.appendChild(sub);
        positionSubmenu(sub, triggerEl);
      }

      function openConversationMenu(convId, { anchorEl = null, rowEl = null, point = null, preferNative = false } = {}) {
        if (!preferNative && openMenu && openMenu.type === 'conversation' && openMenu.id === convId) {
          closeMenu();
          return;
        }
        closeMenu();
        const { conv, projectName, sum } = resolveConversationRecord(convId);
        if (!conv) return;
        const items = buildConversationMenuItems(conv, projectName, sum);
        if (items.length === 0) return;

        if (preferNative && shouldUseNativeContextMenu()) {
          if (openNativeElectronContextMenu(items, rowEl)) return;
        }

        const menu = document.createElement('div');
        menu.id = 'ag-po-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('data-ag-i18n-ignore', '1');

        const itemMap = new Map();
        let html = '';
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          if (it.type === 'separator') {
            html += '<div class="ag-po-menu-div"></div>';
            continue;
          }
          const itemId = it.id || 'item-' + i;
          itemMap.set(itemId, it);
          const hasSub = it.type === 'submenu' && Array.isArray(it.items) && it.items.length > 0;
          html +=
            '<button type="button" class="ag-po-menu-item" data-conv-act="' +
            escHtml(itemId) +
            '"' +
            (hasSub ? ' data-has-sub="1"' : '') +
            (it.destructive ? ' data-danger="1"' : '') +
            (it.disabled ? ' disabled' : '') +
            '>' +
            '<span class="ag-po-menu-icon">' +
            (it.icon || '') +
            '</span>' +
            '<span class="ag-po-menu-label">' +
            escHtml(it.label) +
            '</span>' +
            (hasSub ? '<span class="ag-po-menu-sub-arrow">' + CONV_MENU_ICONS.chev + '</span>' : '') +
            '</button>';
        }
        menu.innerHTML = html;

        menu.addEventListener('mouseover', (ev) => {
          const btn = ev.target && ev.target.closest ? ev.target.closest('[data-conv-act]') : null;
          if (!btn) return;
          const it = itemMap.get(btn.getAttribute('data-conv-act') || '');
          if (it && it.type === 'submenu' && Array.isArray(it.items) && it.items.length > 0) {
            openConversationSubmenu(it, btn);
          } else if (activeSubmenuParentId) {
            if (submenuCloseTimer) clearTimeout(submenuCloseTimer);
            submenuCloseTimer = setTimeout(() => {
              closeSubmenu();
            }, 140);
          }
        });

        menu.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const btn = ev.target && ev.target.closest ? ev.target.closest('[data-conv-act]') : null;
          if (!btn || btn.disabled) return;
          const it = itemMap.get(btn.getAttribute('data-conv-act') || '');
          if (!it) return;
          if (it.type === 'submenu' && Array.isArray(it.items) && it.items.length > 0) {
            openConversationSubmenu(it, btn);
            return;
          }
          closeMenu();
          if (typeof it.onClick === 'function') it.onClick();
        });

        if (rowEl) rowEl.setAttribute('data-menu-open', '1');
        document.body.appendChild(menu);
        positionMenu(menu, anchorEl, rowEl, point);
        openMenu = { type: 'conversation', id: convId, anchorEl, rowEl };
      }

      function focusInlineInput(id, selectAll = false) {
        requestAnimationFrame(() => {
          const inp = document.getElementById(id);
          if (!inp) return;
          try {
            inp.focus();
            if (selectAll && typeof inp.select === 'function') inp.select();
          } catch {}
        });
      }

      const SVG_CHEV =
        '<svg class="ag-po-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>';
      const SVG_DROPDOWN_CHEV =
        '<svg class="ag-po-select-caret" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 6.25L8 9.75l3.5-3.5"/></svg>';
      const SVG_MENU_CHECK =
        '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5L6.5 11.5L12.5 4.5"/></svg>';
      const SVG_CAT_FOLDER =
        '<svg class="ag-po-cat-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M1.75 4.25A1.75 1.75 0 0 1 3.5 2.5h2.55c.44 0 .86.17 1.17.48l.9.9c.14.14.33.22.53.22H12.5A1.75 1.75 0 0 1 14.25 5.85v6.4A1.75 1.75 0 0 1 12.5 14h-9A1.75 1.75 0 0 1 1.75 12.25v-8z"/></svg>';
      const SVG_PROJ_FOLDER =
        '<svg class="ag-po-proj-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2 13.4 5.2v5.6L8 13.8 2.6 10.8V5.2L8 2.2Z"/><path d="M2.6 5.2 8 8.1l5.4-2.9M8 8.1v5.7"/></svg>';
      const SVG_PLUS =
        '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg>';
      const SVG_MORE =
        '<svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/></svg>';
      const SVG_MORE_VERT =
        '<svg width="14" height="14" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M480-189.23q-24.75 0-42.37-17.62T420-249.23t17.62-42.37T480-309.23t42.37 17.62T540-249.23t-17.62 42.37T480-189.23ZM480-420q-24.75 0-42.37-17.62T420-480t17.62-42.37T480-540t42.37 17.62T540-480t-17.62 42.37T480-420Zm0-230.77q-24.75 0-42.37-17.62T420-710.77t17.62-42.37T480-770.77t42.37 17.62T540-710.77t-17.62 42.37T480-650.77Z"/></svg>';
      const SVG_REFRESH =
        '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.67M13.5 2.5v2.8h-2.8"/></svg>';
      const SVG_DRAG_GRIP =
        '<svg class="ag-po-drag-grip" width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="5.5" cy="3.5" r="1.25"/><circle cx="10.5" cy="3.5" r="1.25"/><circle cx="5.5" cy="8" r="1.25"/><circle cx="10.5" cy="8" r="1.25"/><circle cx="5.5" cy="12.5" r="1.25"/><circle cx="10.5" cy="12.5" r="1.25"/></svg>';

      function renderProjectNode(proj, { isHibernated = false, origCatName = '', activeConvId = '' } = {}) {
        const expanded = poConfig.expandedProjectIds.includes(proj.id);
        const containsActive = Boolean(activeConvId && (proj.convs || []).some((c) => c.id === activeConvId));
        const chevHtml = SVG_CHEV.replace('class="ag-po-chev"', 'class="ag-po-chev" data-open="' + (expanded ? '1' : '0') + '"');
        const subText = isHibernated && origCatName ? '原属：' + origCatName : '';
        const runBadgeState = proj.runBadgeState || '';

        let metaHtml = '';
        if (proj.hasRunning) {
          metaHtml =
            '<span class="ag-po-dot" data-state="running"></span>' +
            '<span class="ag-po-status-text" data-state="running">' +
            escHtml(proj.runningCount > 1 ? proj.runningCount + ' 运行中' : '运行中') +
            '</span>' +
            (proj.hasCompleted
              ? '<span class="ag-po-dot" data-state="completed" title="另有已完成的对话"></span>'
              : '');
        } else if (proj.hasCompleted) {
          metaHtml =
            '<span class="ag-po-dot" data-state="completed"></span>' +
            '<span class="ag-po-status-text" data-state="completed">' +
            escHtml(proj.completedCount > 1 ? proj.completedCount + ' 已完成' : '已完成') +
            '</span>';
        } else {
          const rel = formatRelTime(proj.lastUpdateMs);
          metaHtml = '<span>' + escHtml(rel || (proj.totalCount ? proj.totalCount + ' 条' : '')) + '</span>';
        }

        let html =
          '<div class="ag-po-proj" data-project-id="' +
          escHtml(proj.id) +
          '">' +
          '<div class="ag-po-proj-head" data-proj-toggle="' +
          escHtml(proj.id) +
          '" data-open="' +
          (expanded ? '1' : '0') +
          '"' +
          (runBadgeState ? ' data-run-state="' + runBadgeState + '"' : '') +
          (containsActive ? ' data-contains-active="1"' : '') +
          (subText ? ' data-has-sub="1"' : '') +
          '>' +
          chevHtml +
          SVG_PROJ_FOLDER +
          '<div class="ag-po-proj-title-wrap">' +
          '<span class="ag-po-proj-name" title="' +
          escHtml(proj.name) +
          '">' +
          escHtml(proj.name) +
          '</span>' +
          (subText ? '<span class="ag-po-proj-sub">' + escHtml(subText) + '</span>' : '') +
          '</div>' +
          '<span class="ag-po-proj-meta">' +
          metaHtml +
          '</span>' +
          '<span class="ag-po-proj-actions">';

        if (isHibernated) {
          html +=
            '<button type="button" class="ag-po-restore-btn" data-proj-restore="' +
            escHtml(proj.id) +
            '" title="恢复到分类列表">恢复</button>';
        }
        html +=
          '<button type="button" class="ag-po-mini-btn" data-proj-new="' +
          escHtml(proj.id) +
          '" title="在此项目中新建对话">' +
          SVG_PLUS +
          '</button>' +
          '<button type="button" class="ag-po-mini-btn" data-proj-menu="' +
          escHtml(proj.id) +
          '" title="项目操作">' +
          SVG_MORE +
          '</button>' +
          '</span>' +
          '</div>';

        if (expanded) {
          const allConvs = proj.convs || [];
          const showAll = showAllConvsForProject.has(proj.id);
          const visibleConvs = showAll ? allConvs : allConvs.slice(0, CONV_DEFAULT_LIMIT);
          html += '<div class="ag-po-convs">';
          if (visibleConvs.length === 0) {
            html +=
              '<div class="ag-po-conv-empty">' +
              (lsAvailable ? '暂无活跃对话' : '暂未获取到会话列表，可点右上角刷新') +
              '</div>';
          } else {
            for (let i = 0; i < visibleConvs.length; i++) {
              const c = visibleConvs[i];
              if (renamingConvId === c.id) {
                html +=
                  '<form class="ag-po-inline-form ag-po-conv-rename-form" id="ag-po-conv-rename-form" data-rename-conv-id="' +
                  escHtml(c.id) +
                  '">' +
                  '<input type="text" id="ag-po-conv-rename-input" class="ag-po-inline-input" maxlength="200" autocomplete="off" spellcheck="false" value="' +
                  escHtml(c.title) +
                  '" />' +
                  '<button type="submit" class="ag-po-inline-ok">保存</button>' +
                  '<button type="button" class="ag-po-inline-cancel" data-po-cancel-conv-rename="1">取消</button>' +
                  '</form>';
                continue;
              }
              const subtitle = worktreeSubtitle(c);
              const isAct = activeConvId && c.id === activeConvId;
              const convRunState = isRunningState(c.runState) ? 'running' : c.isCompleted ? 'completed' : '';
              const sideState = c.sideRunState || '';
              const dotState = convRunState || sideState || (c.pinned ? 'pinned' : c.isUnread ? 'unread' : 'idle');
              const cTime =
                convRunState === 'running'
                  ? '运行中'
                  : convRunState === 'completed'
                    ? '已完成'
                    : formatRelTime(c.updateTimeMs);
              const sideChipHtml = sideState
                ? '<button type="button" class="ag-po-side-chip" data-state="' +
                  sideState +
                  '" data-side-jump-owner="' +
                  escHtml(c.id) +
                  '" data-side-jump-cid="' +
                  escHtml(c.sideTargetId || '') +
                  '" title="' +
                  (sideState === 'running' ? '旁路提问进行中，点击直达' : '旁路提问已完成，点击查看') +
                  '">' +
                  (sideState === 'running' ? '旁路·跑' : '旁路·完') +
                  '</button>'
                : '';
              html +=
                '<div class="ag-po-conv" data-conv-id="' +
                escHtml(c.id) +
                '" data-active="' +
                (isAct ? '1' : '0') +
                '"' +
                (convRunState ? ' data-run-state="' + convRunState + '"' : '') +
                (sideState ? ' data-side-state="' + sideState + '"' : '') +
                (c.archived ? ' data-archived="1"' : '') +
                (c.pinned ? ' data-pinned="1"' : '') +
                (c.isUnread && !convRunState && !sideState ? ' data-unread="1"' : '') +
                ' data-conv-project="' +
                escHtml(c.projectId || proj.id) +
                '" title="' +
                escHtml(c.title) +
                '">' +
                '<span class="ag-po-dot" data-state="' +
                dotState +
                '"></span>' +
                '<span class="ag-po-conv-title">' +
                escHtml(c.title) +
                (subtitle ? '<span class="ag-po-conv-sub">' + escHtml(subtitle) + '</span>' : '') +
                '</span>' +
                prBadge(c.id) +
                sideChipHtml +
                (cTime && !sideChipHtml ? '<span class="ag-po-conv-time">' + escHtml(cTime) + '</span>' : '') +
                '<span class="ag-po-conv-actions">' +
                '<button type="button" class="ag-po-mini-btn" data-conv-menu="' +
                escHtml(c.id) +
                '" title="更多选项" aria-label="更多选项">' +
                SVG_MORE_VERT +
                '</button>' +
                '</span>' +
                '</div>';
            }
            if (allConvs.length > CONV_DEFAULT_LIMIT) {
              const rest = allConvs.length - CONV_DEFAULT_LIMIT;
              html +=
                '<button type="button" class="ag-po-more-btn" data-proj-more="' +
                escHtml(proj.id) +
                '">' +
                (showAll ? '收起部分对话' : '显示另外 ' + rest + ' 个对话…') +
                '</button>';
            }
          }
          html += '</div>';
        }

        html += '</div>';
        return html;
      }

      function renderCategoryStatusHtml(items, hideOnHover) {
        let runningCount = 0;
        let completedCount = 0;
        for (let i = 0; i < items.length; i++) {
          runningCount += items[i].runningCount || 0;
          completedCount += items[i].completedCount || 0;
        }
        const catRunState = runningCount > 0 ? 'running' : completedCount > 0 ? 'completed' : '';
        if (!catRunState) return { catRunState: '', statusHtml: '' };
        const hideAttr = hideOnHover ? ' data-hide-on-hover="1"' : '';
        let statusHtml = '';
        if (runningCount > 0 && completedCount > 0) {
          statusHtml =
            '<span class="ag-po-cat-status" data-state="running"' +
            hideAttr +
            '>' +
            '<span class="ag-po-dot" data-state="running"></span>' +
            '<span class="ag-po-dot" data-state="completed"></span>' +
            '<span>' +
            runningCount +
            '跑·' +
            completedCount +
            '完</span></span>';
        } else if (runningCount > 0) {
          statusHtml =
            '<span class="ag-po-cat-status" data-state="running"' +
            hideAttr +
            '>' +
            '<span class="ag-po-dot" data-state="running"></span>' +
            '<span>' +
            (runningCount > 1 ? runningCount + ' 运行中' : '运行中') +
            '</span></span>';
        } else {
          statusHtml =
            '<span class="ag-po-cat-status" data-state="completed"' +
            hideAttr +
            '>' +
            '<span class="ag-po-dot" data-state="completed"></span>' +
            '<span>' +
            (completedCount > 1 ? completedCount + ' 已完成' : '已完成') +
            '</span></span>';
        }
        return { catRunState, statusHtml };
      }

      const VIEW_MODE_LABELS = { categories: '分类', hibernated: '休眠', native: '原生' };

      function mergeRunState(cur, next) {
        if (cur === 'running' || next === 'running') return 'running';
        if (cur === 'completed' || next === 'completed') return 'completed';
        return '';
      }

      function computeEnvStates(conversations) {
        const states = new Map();
        for (const conv of conversations) {
          if (conv.archived || !conv.projectId) continue;
          const key = 'env:' + (projectLocation(conv.projectId) || 'local');
          if (states.get(key) === 'running') continue;
          const sideState = getOwnerSideQuestionSummary(conv.id).state;
          if (isRunningState(conv.runState) || sideState === 'running') {
            states.set(key, 'running');
          } else if (runtimeState.completed[conv.id] || sideState === 'completed') {
            states.set(key, 'completed');
          }
        }
        return states;
      }

      function summarizeEnvButtonState(envStates) {
        const running = [];
        const completed = [];
        for (const [key, label] of view.environments) {
          if (!key) continue;
          const st = envStates.get(key);
          if (st === 'running') running.push(label);
          else if (st === 'completed') completed.push(label);
        }
        const state = running.length ? 'running' : completed.length ? 'completed' : '';
        const parts = [];
        if (running.length) parts.push('运行中：' + running.join('、'));
        if (completed.length) parts.push('已完成：' + completed.join('、'));
        return { state, detail: parts.join('；') };
      }

      function summarizeModeButtonState(mode, modeStates) {
        if (mode === 'categories') {
          const st = modeStates.hibernated || '';
          return {
            state: st,
            detail: st === 'running' ? '休眠项目中有运行中对话' : st === 'completed' ? '休眠项目中有已完成对话' : ''
          };
        }
        if (mode === 'hibernated') {
          const st = modeStates.categories || '';
          return {
            state: st,
            detail: st === 'running' ? '分类项目中有运行中对话' : st === 'completed' ? '分类项目中有已完成对话' : ''
          };
        }
        const st = mergeRunState(modeStates.categories, modeStates.hibernated);
        return {
          state: st,
          detail: st === 'running' ? '有运行中对话' : st === 'completed' ? '有已完成对话' : ''
        };
      }

      function renderModeDropdownHtml() {
        const { hibCount, modeStates } = lastToolbarState;
        const items = [
          { id: 'categories', label: '分类', state: modeStates.categories || '' },
          { id: 'hibernated', label: '休眠', state: modeStates.hibernated || '', badge: hibCount },
          { id: 'native', label: '原生', state: '' }
        ];
        return items.map((item) => {
          const selected = viewMode === item.id;
          return '<button type="button" class="ag-po-menu-item" role="menuitemradio" aria-checked="' +
            (selected ? 'true' : 'false') + '" data-po-tab="' + item.id + '">' +
            '<span class="ag-po-menu-check">' + (selected ? SVG_MENU_CHECK : '') + '</span>' +
            '<span class="ag-po-menu-label">' + item.label + '</span>' +
            (item.state ? '<span class="ag-po-dot" data-state="' + item.state + '" title="' +
              (item.state === 'running' ? '运行中' : '已完成') + '"></span>' : '') +
            (item.badge > 0 ? '<span class="ag-po-tab-badge">' + item.badge + '</span>' : '') +
            '</button>';
        }).join('');
      }

      function renderEnvDropdownHtml() {
        const { envStates } = lastToolbarState;
        const currentEnv = view.env || '';
        let html = '';
        for (const [key, label] of view.environments) {
          const selected = key === currentEnv;
          const state = key ? envStates.get(key) : '';
          html += '<button type="button" class="ag-po-menu-item" role="menuitemradio" aria-checked="' +
            (selected ? 'true' : 'false') + '" data-po-env="' + escHtml(key) + '">' +
            '<span class="ag-po-menu-check">' + (selected ? SVG_MENU_CHECK : '') + '</span>' +
            '<span class="ag-po-menu-label">' + escHtml(label) + '</span>' +
            (state ? '<span class="ag-po-dot" data-state="' + state + '" title="' +
              (state === 'running' ? '运行中' : '已完成') + '"></span>' : '') +
            '</button>';
        }
        return html;
      }

      function openToolbarDropdown(type, anchorEl) {
        const toggleOff = openMenu?.type === type;
        closeMenu();
        if (toggleOff) return;
        if (type === 'env' && (viewMode === 'native' || view.environments.size <= 2)) return;
        const anchorId = type === 'mode' ? 'ag-po-mode-btn' : 'ag-po-env-btn';
        const menu = document.createElement('div');
        menu.id = 'ag-po-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('data-ag-i18n-ignore', '1');
        menu.setAttribute('data-po-dropdown', type);
        menu.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (type === 'mode') {
            const btn = ev.target?.closest?.('[data-po-tab]');
            if (!btn) return;
            setViewMode(btn.getAttribute('data-po-tab'));
            return;
          }
          const btn = ev.target?.closest?.('[data-po-env]');
          if (!btn) return;
          const envKey = btn.getAttribute('data-po-env');
          closeMenu();
          switchEnvironment(envKey);
        });
        const refreshView = () => {
          if (type === 'env' && (viewMode === 'native' || view.environments.size <= 2)) {
            closeMenu();
            return;
          }
          menu.innerHTML = type === 'mode' ? renderModeDropdownHtml() : renderEnvDropdownHtml();
          if (openMenu && openMenu.type === type) {
            openMenu.anchorEl = document.getElementById(anchorId) || anchorEl;
          }
        };
        document.body.appendChild(menu);
        openMenu = { type, anchorId, anchorEl, refreshView };
        refreshView();
        syncDropdownTriggerState();
        positionMenu(menu, anchorEl, null, null, { align: 'left' });
      }

      function renderEnvSelectTrigger(envStates) {
        if (viewMode === 'native' || view.environments.size <= 2) return '';
        const currentEnv = view.env || '';
        const label = view.environments.get(currentEnv) || '全部';
        const summary = summarizeEnvButtonState(envStates);
        const title = summary.detail ? '运行环境（' + summary.detail + '）' : '切换运行环境';
        return '<button type="button" id="ag-po-env-btn" class="ag-po-select" aria-label="运行环境" aria-haspopup="menu" aria-expanded="false"' +
          ' data-po-env-current="' + escHtml(currentEnv) + '"' +
          (currentEnv ? ' data-filtered="1"' : '') +
          ' title="' + escHtml(title) + '">' +
          (summary.state ? '<span class="ag-po-dot" data-state="' + summary.state + '" title="' + escHtml(summary.detail) + '"></span>' : '') +
          '<span class="ag-po-select-label">' + escHtml(label) + '</span>' +
          SVG_DROPDOWN_CHEV +
          '</button>';
      }

      function renderEnvHeader(location, kind, items, collapsed) {
        const label = view.environments.get('env:' + (location || 'local'));
        const icon = kind === 'local' ? 'M2 3h12v9H2zM5 14h6' :
          kind === 'cloud' ? 'M5 13a3.5 3.5 0 0 1-1-6.85A4.6 4.6 0 0 1 13 7a3 3 0 0 1-1 6Z' :
          'M2 3h12v9H2zM5 14h6M5 7h6M9 5l2 2-2 2';
        const { statusHtml } = renderCategoryStatusHtml(items, false);
        return '<div class="ag-po-env-header"><button type="button" data-po-env-toggle="1" aria-expanded="' +
          !collapsed + '">' + SVG_CHEV.replace('class="ag-po-chev"', 'class="ag-po-chev" data-open="' + (collapsed ? '0' : '1') + '"') +
          '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="' +
          icon + '"/></svg><span class="ag-po-env-name" title="' + escHtml(label) + '">' + escHtml(label) +
          '</span><span class="ag-po-env-count">' + items.length + '</span>' + statusHtml + '</button>' +
          (viewMode === 'categories' ? '<button type="button" class="ag-po-icon-btn" data-po-env-add="1" title="在此环境新建分类">' + SVG_PLUS + '</button>' : '') +
          '</div>';
      }

      function renderToolbar(hibCount, conversations, modeStates = { categories: '', hibernated: '' }) {
        const bar = document.getElementById('ag-project-organizer-bar');
        if (!bar) return;
        const mode = viewMode;
        const envStates = computeEnvStates(conversations);
        lastToolbarState = { hibCount, modeStates, envStates };
        const modeSummary = summarizeModeButtonState(mode, modeStates);
        const modeLabel = VIEW_MODE_LABELS[mode] || '分类';
        const modeTitle = modeSummary.detail ? '视图模式（' + modeSummary.detail + '）' : '切换视图模式';
        const nextBarHtml =
          '<div class="ag-po-selects">' +
          '<button type="button" id="ag-po-mode-btn" class="ag-po-select" aria-label="视图模式" aria-haspopup="menu" aria-expanded="false"' +
          ' data-po-mode-current="' + mode + '"' +
          ' title="' + escHtml(modeTitle) + '">' +
          (modeSummary.state ? '<span class="ag-po-dot" data-state="' + modeSummary.state + '" title="' + escHtml(modeSummary.detail) + '"></span>' : '') +
          '<span class="ag-po-select-label">' + modeLabel + '</span>' +
          (mode === 'hibernated' && hibCount > 0 ? '<span class="ag-po-tab-badge">' + hibCount + '</span>' : '') +
          SVG_DROPDOWN_CHEV +
          '</button>' +
          renderEnvSelectTrigger(envStates) +
          '</div>' +
          '<div class="ag-po-bar-actions">' +
          (mode === 'native' ? '' :
            '<button type="button" id="ag-po-view-options-btn" class="ag-po-icon-btn" title="视图筛选" aria-label="视图筛选" aria-haspopup="menu"' +
            (view.archived || view.labels.length ? ' data-active="1"' : '') +
            '><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.4">' +
            '<path d="M1 3h3m2 0h7M1 7h7m2 0h3M1 11h4m2 0h6M5 1.5v3M9 5.5v3M6 9.5v3"/></svg></button>') +
          '<button type="button" id="ag-po-add-cat-btn" class="ag-po-icon-btn" title="新建项目分类">' +
          SVG_PLUS +
          '</button>' +
          '<button type="button" id="ag-po-refresh-btn" class="ag-po-icon-btn' +
          (isRefreshing && refreshIsManual ? ' is-spinning' : '') +
          '" title="刷新项目与会话时间">' +
          SVG_REFRESH +
          '</button>' +
          '</div>';
        if (nextBarHtml !== lastRenderedBarHtml || !bar.innerHTML) {
          lastRenderedBarHtml = nextBarHtml;
          bar.innerHTML = nextBarHtml;
        }
        syncDropdownTriggerState();
        if (openMenu && (openMenu.type === 'mode' || openMenu.type === 'env')) {
          openMenu.refreshView?.();
        }
      }

      function renderOrganizer(opts = {}) {
        if (disposed) return;
        const fromSilentRefresh = Boolean(opts && opts.fromSilentRefresh);
        if (fromSilentRefresh && (creatingCategory || renamingCatId || renamingConvId || isDragActive())) return;
        const body = document.getElementById('ag-project-organizer-body');
        const bar = document.getElementById('ag-project-organizer-bar');
        if (!body || !bar) return;

        const effectiveConvs = Array.isArray(opts && opts.precomputedConvs)
          ? opts.precomputedConvs
          : buildEffectiveConversations();
        view = readView();
        if (view.decorators.some(d => d.key === 'conversationDecorationPullRequests' && d.enabled)) {
          view.prs = indexPullRequests(view.state?.githubApi?.queries);
        }
        const nativeProjects = discoverNativeProjects();
        const managed = listNativeManagedProjects(view.pms);
        view.cloudIds = new Set(configProjectIds(cloudPoConfig));
        const managedTypes = new Map(managed.map(project => [project.id, project.backendType]));
        const candidates = new Set([...nativeProjects.map(project => project.id), ...managedTypes.keys()]);
        for (const id of configProjectIds(localPoConfig)) candidates.add(id);
        for (const conv of effectiveConvs) {
          if (typeof conv.projectId === 'string' && conv.projectId) candidates.add(conv.projectId);
        }
        for (const id of candidates) {
          if (!id.startsWith('rc~') && isCloudProject(id, managedTypes.get(id))) view.cloudIds.add(id);
        }
        if (view.cloudIds.size || cloudPoConfig.categories.length) view.environments.set('env:cloud', '云端');
        splitCloudProjects(view.cloudIds);
        view.inventory = projectInventory(nativeProjects, managed, effectiveConvs);
        const selected = selectedLocation();
        const locations = view.env ? [selected] : [...view.environments.keys()]
          .filter(key => key.startsWith('env:'))
          .map(key => key === 'env:local' ? '' : key.slice(4));
        const convs = groupConversations(effectiveConvs);
        const sections = [];
        let totalHibernated = 0;
        const modeStates = { categories: '', hibernated: '' };
        for (const location of locations) {
          if (!selectOrganizer(location)) continue;
          const belongs = p => projectLocation(p.id) === location;
          const catalog = buildProjectCatalog(nativeProjects.filter(belongs), managed.filter(belongs), convs);
          const sleepingCats = new Set(poConfig.hibernatedCategoryIds);
          const sleeping = new Set(poConfig.hibernatedProjectIds);
          const isSleepingProj = p => sleeping.has(p.id) || sleepingCats.has(poConfig.projectCategory[p.id]);
          const activeProjects = catalog.filter(p => !isSleepingProj(p));
          const hibernatedProjects = catalog.filter(p => isSleepingProj(p));
          const activeCategories = poConfig.categories.filter(c => !sleepingCats.has(c.id));
          const hibernatedCategories = poConfig.categories.filter(c => sleepingCats.has(c.id));
          const hibProjectCats = new Set(hibernatedProjects.map(p => poConfig.projectCategory[p.id]).filter(Boolean));
          const emptyHibernatedCats = hibernatedCategories.filter(c => !hibProjectCats.has(c.id)).length;
          totalHibernated += hibernatedProjects.length + emptyHibernatedCats;
          for (const p of activeProjects) modeStates.categories = mergeRunState(modeStates.categories, p.runBadgeState);
          for (const p of hibernatedProjects) modeStates.hibernated = mergeRunState(modeStates.hibernated, p.runBadgeState);
          if (!view.env && viewMode === 'hibernated' && !hibernatedProjects.length && !hibernatedCategories.length) continue;
          if (!view.env && viewMode === 'categories' && !activeProjects.length &&
              (!activeCategories.length || view.archived || view.days !== 'any') &&
              !(creatingCategory && !chooseCreateLocation && editingLocation === location)) continue;
          sections.push({ location, activeProjects, hibernatedProjects });
        }
        selectOrganizer(selected);
        renderToolbar(totalHibernated, effectiveConvs, modeStates);
        syncMainHeaderStatusIndicators(getActiveConversationId());
        if (viewMode === 'native') return;

        const prevScroll = body.scrollTop || 0;
        const activeConvId = getActiveConversationId();
        lastLiveSig = buildLiveSignature(effectiveConvs, activeConvId);


        let html = '';

        if (view.archived || view.labels.length) {
          html += '<div class="ag-po-filter-banner"><span>' +
            (view.archived ? '当前仅看已归档对话' : '已筛选：' + escHtml(view.labels.join(' · '))) +
            '</span><button type="button" data-view-reset="1">' + (view.archived ? '退出' : '重置') + '</button></div>';
        }
        const grouped = !view.env && (sections.length > 1 || (creatingCategory && view.environments.size > 2));
        if (creatingCategory && chooseCreateLocation) html += renderCreateForm();
        if (!sections.length && !creatingCategory) {
          html += renderDeviceProjects({ location: '', activeProjects: [], hibernatedProjects: [] }, activeConvId);
        }
        for (const section of sections) {
          const { location, activeProjects, hibernatedProjects } = section;
          selectOrganizer(location);
          const kind = location === 'cloud' ? 'cloud' : location ? 'remote' : 'local';
          const collapsed = grouped && collapsedEnvs.has(location);
          html += '<section data-po-location="' + escHtml(location) + '"' +
            (grouped ? ' class="ag-po-env-section" data-po-env-kind="' + kind + '"' : '') + '>';
          if (grouped) {
            html += renderEnvHeader(location, kind, viewMode === 'hibernated' ? hibernatedProjects : activeProjects, collapsed);
          }
          if (!collapsed) html += renderDeviceProjects(section, activeConvId);
          html += '</section>';
        }
        selectOrganizer(selected);
        if (html === lastRenderedBodyHtml && body.innerHTML) return;
        lastRenderedBodyHtml = html;
        body.innerHTML = html;
        body.scrollTop = prevScroll;
      }

      function renderCreateForm() {
        let picker = '';
        if (chooseCreateLocation) {
          picker = '<select id="ag-po-create-env" aria-label="新分类所属环境">';
          for (const [key, label] of view.environments) {
            if (key) picker += '<option value="' + escHtml(key) + '">' + escHtml(label) + '</option>';
          }
          picker += '</select>';
        }
        const assignName =
          createAssignProjectId && poConfig.projectNames[createAssignProjectId]
            ? '（移入「' + poConfig.projectNames[createAssignProjectId] + '」）'
            : '';
        return '<form class="ag-po-inline-form" id="ag-po-create-form">' + picker +
          '<input type="text" id="ag-po-create-input" class="ag-po-inline-input" maxlength="48" autocomplete="off" spellcheck="false" placeholder="' +
          escHtml('输入分类名' + assignName + '…') +
          '" />' +
          '<button type="submit" class="ag-po-inline-ok">创建</button>' +
          '<button type="button" class="ag-po-inline-cancel" data-po-cancel-create="1">取消</button>' +
          '</form>';
      }

      function renderCategoryCard(cat, items, { location, activeConvId, isHibernated = false }) {
        const isOpen = !cat.collapsed;
        const chevHtml = SVG_CHEV.replace('class="ag-po-chev"', 'class="ag-po-chev" data-open="' + (isOpen ? '1' : '0') + '"');
        const { catRunState, statusHtml } = renderCategoryStatusHtml(items, true);

        let html =
          '<div class="ag-po-cat" data-cat-id="' +
          escHtml(cat.id) +
          '"' +
          (isHibernated ? ' data-hibernated="1"' : '') +
          '>';
        if (renamingCatId === cat.id && editingLocation === location) {
          html +=
            '<form class="ag-po-inline-form" id="ag-po-rename-form" data-rename-cat-id="' +
            escHtml(cat.id) +
            '">' +
            '<input type="text" id="ag-po-rename-input" class="ag-po-inline-input" maxlength="48" autocomplete="off" spellcheck="false" value="' +
            escHtml(cat.name) +
            '" />' +
            '<button type="submit" class="ag-po-inline-ok">保存</button>' +
            '<button type="button" class="ag-po-inline-cancel" data-po-cancel-rename="1">取消</button>' +
            '</form>';
        } else {
          html +=
            '<div class="ag-po-cat-head" data-cat-toggle="' +
            escHtml(cat.id) +
            '" data-open="' +
            (isOpen ? '1' : '0') +
            '"' +
            (catRunState ? ' data-run-state="' + catRunState + '"' : '') +
            '>' +
            chevHtml +
            SVG_CAT_FOLDER +
            '<span class="ag-po-cat-name" title="' +
            escHtml(cat.name) +
            '">' +
            escHtml(cat.name) +
            '</span>' +
            statusHtml +
            '<span class="ag-po-cat-count" data-hide-on-hover="1">' +
            items.length +
            '</span>' +
            '<span class="ag-po-cat-actions">' +
            (isHibernated
              ? '<button type="button" class="ag-po-restore-btn" data-cat-restore="' +
                escHtml(cat.id) +
                '" title="恢复分类及卡内项目">恢复</button>'
              : '') +
            '<button type="button" class="ag-po-mini-btn" data-cat-menu="' +
            escHtml(cat.id) +
            '" title="分类操作">' +
            SVG_MORE +
            '</button>' +
            '</span>' +
            '</div>';
        }

        if (isOpen) {
          html += '<div class="ag-po-cat-list">';
          if (items.length === 0) {
            html +=
              '<div class="ag-po-cat-empty">' +
              (isHibernated ? '暂无项目' : '暂无项目（点项目右侧 ··· 移入）') +
              '</div>';
          } else {
            for (let j = 0; j < items.length; j++) {
              html += renderProjectNode(items[j], { isHibernated, activeConvId });
            }
          }
          html += '</div>';
        }
        html += '</div>';
        return html;
      }

      function renderDeviceProjects({ location, activeProjects, hibernatedProjects }, activeConvId) {
        const filtered = view.archived || view.days !== 'any';
        const catNameById = new Map(poConfig.categories.map(c => [c.id, c.name]));
        const sleepingCatIds = new Set(poConfig.hibernatedCategoryIds);
        const activeCategories = poConfig.categories.filter(c => !sleepingCatIds.has(c.id));
        const hibernatedCategories = poConfig.categories.filter(c => sleepingCatIds.has(c.id));
        let html = '';
        if (creatingCategory && !chooseCreateLocation && editingLocation === location) html += renderCreateForm();
        if (viewMode === 'categories') {
          if (filtered && !activeProjects.length) {
            html += '<div class="ag-po-empty">' + (view.archived ? '暂无已归档对话' : '暂无符合条件的对话') + '</div>';
          }
          if (!filtered && activeCategories.length === 0 && hibernatedCategories.length === 0 && hibernatedProjects.length === 0 && !creatingCategory) {
            html +=
              '<div class="ag-po-tip">点击右上角 <strong>+</strong> 新建分类，悬停分类或项目点 <strong>···</strong> 可归类或休眠（保留全部历史对话）。</div>';
          }

          const byCat = new Map();
          for (let i = 0; i < activeCategories.length; i++) {
            byCat.set(activeCategories[i].id, []);
          }
          const uncat = [];
          for (let i = 0; i < activeProjects.length; i++) {
            const p = activeProjects[i];
            const cid = poConfig.projectCategory[p.id];
            if (cid && byCat.has(cid)) {
              byCat.get(cid).push(p);
            } else {
              uncat.push(p);
            }
          }

          // Render each active user category
          for (let i = 0; i < activeCategories.length; i++) {
            const cat = activeCategories[i];
            const items = sortProjects(byCat.get(cat.id) || []);
            if (filtered && !items.length) continue;
            html += renderCategoryCard(cat, items, { location, activeConvId, isHibernated: false });
          }

          // Render Uncategorized section
          if (uncat.length > 0 || (!filtered && activeCategories.length === 0)) {
            const sortedUncat = sortProjects(uncat);
            const isOpen = !poConfig.uncategorizedCollapsed;
            const chevHtml = SVG_CHEV.replace('class="ag-po-chev"', 'class="ag-po-chev" data-open="' + (isOpen ? '1' : '0') + '"');
            const { catRunState, statusHtml } = renderCategoryStatusHtml(sortedUncat, false);
            html +=
              '<div class="ag-po-cat" data-uncat="1">' +
              '<div class="ag-po-cat-head" data-cat-toggle="__uncat__" data-open="' +
              (isOpen ? '1' : '0') +
              '"' +
              (catRunState ? ' data-run-state="' + catRunState + '"' : '') +
              '>' +
              chevHtml +
              '<span class="ag-po-cat-name">未分类</span>' +
              statusHtml +
              '<span class="ag-po-cat-count">' +
              sortedUncat.length +
              '</span>' +
              '</div>';
            if (isOpen) {
              html += '<div class="ag-po-cat-list">';
              if (sortedUncat.length === 0) {
                html += '<div class="ag-po-cat-empty">暂无未分类项目</div>';
              } else {
                for (let j = 0; j < sortedUncat.length; j++) {
                  html += renderProjectNode(sortedUncat[j], { activeConvId });
                }
              }
              html += '</div>';
            }
            html += '</div>';
          }
        } else if (viewMode === 'hibernated') {
          const hibByCat = new Map();
          for (let i = 0; i < hibernatedCategories.length; i++) {
            hibByCat.set(hibernatedCategories[i].id, []);
          }
          const standaloneHib = [];
          for (let i = 0; i < hibernatedProjects.length; i++) {
            const p = hibernatedProjects[i];
            const cid = poConfig.projectCategory[p.id];
            if (cid && hibByCat.has(cid)) {
              hibByCat.get(cid).push(p);
            } else {
              standaloneHib.push(p);
            }
          }
          const visibleHibCats = hibernatedCategories.filter((cat) => {
            const items = hibByCat.get(cat.id) || [];
            return !filtered || items.length > 0;
          });
          const sortedStandalone = sortProjects(standaloneHib);
          if (visibleHibCats.length === 0 && sortedStandalone.length === 0) {
            html +=
              '<div class="ag-po-empty">' +
              '<div class="ag-po-empty-title">暂无休眠项目</div>' +
              '<div class="ag-po-empty-desc">在「分类」视图点分类或项目右侧 <strong>···</strong> 选择休眠即可暂存这里，不删分类和项目，也不删历史对话，随时恢复。</div>' +
              '</div>';
          } else {
            for (let i = 0; i < visibleHibCats.length; i++) {
              const cat = visibleHibCats[i];
              const items = sortProjects(hibByCat.get(cat.id) || []);
              html += renderCategoryCard(cat, items, { location, activeConvId, isHibernated: true });
            }
            for (let i = 0; i < sortedStandalone.length; i++) {
              const p = sortedStandalone[i];
              const origCatId = poConfig.projectCategory[p.id];
              const origCatName = origCatId ? catNameById.get(origCatId) || '' : '';
              html += renderProjectNode(p, { isHibernated: true, origCatName, activeConvId });
            }
          }
        }

        return html;
      }

      function applyHostMode() {
        const list = document.querySelector('[data-testid="conversation-list-sidebar"]');
        const host = list && list.parentElement;
        if (!host) return;
        setAttrIfChanged(host, 'data-ag-po-host', '1');
        setAttrIfChanged(host, 'data-ag-po-mode', viewMode);
      }

      function attachListenersToBar(bar) {
        bar.addEventListener('click', (ev) => {
          selectOrganizer(selectedLocation());
          const modeBtn = ev.target?.closest?.('#ag-po-mode-btn');
          if (modeBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            openToolbarDropdown('mode', modeBtn);
            return;
          }
          const envBtn = ev.target?.closest?.('#ag-po-env-btn');
          if (envBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            openToolbarDropdown('env', envBtn);
            return;
          }
          const viewBtn = ev.target?.closest?.('#ag-po-view-options-btn');
          if (viewBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            openViewMenu(viewBtn);
            return;
          }
          const addBtn = ev.target && ev.target.closest ? ev.target.closest('#ag-po-add-cat-btn') : null;
          if (addBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            closeMenu();
            creatingCategory = true;
            chooseCreateLocation = !view.env && view.environments.size > 2;
            editingLocation = currentLocation;
            if (!chooseCreateLocation) setEnvCollapsed(currentLocation, false);
            createAssignProjectId = '';
            renamingCatId = '';
            if (viewMode !== 'categories') {
              viewMode = poConfig.viewMode = 'categories';
              applyHostMode();
              persistConfig();
            }
            renderOrganizer();
            focusInlineInput('ag-po-create-input');
            return;
          }
          const refBtn = ev.target && ev.target.closest ? ev.target.closest('#ag-po-refresh-btn') : null;
          if (refBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            void fetchOrganizerData(true);
          }
        });
      }

      function clearDragHighlight() {
        if (dragState && dragState.highlightedHeadEl) {
          dragState.highlightedHeadEl.removeAttribute('data-drop-into');
          dragState.highlightedHeadEl.removeAttribute('data-drop-cat');
          dragState.highlightedHeadEl = null;
        }
      }

      function detachGlobalDragListeners() {
        window.removeEventListener('pointermove', onDragPointerMove, true);
        window.removeEventListener('pointerup', onDragPointerUp, true);
        window.removeEventListener('pointercancel', onDragPointerCancel, true);
        window.removeEventListener('blur', onDragWindowBlur);
      }

      function cleanupDragUi() {
        if (!dragState) return;
        const st = dragState;
        dragState = null;
        if (st.timer) {
          clearTimeout(st.timer);
          st.timer = null;
        }
        if (st.autoScrollRaf) {
          try { cancelAnimationFrame(st.autoScrollRaf); } catch {}
          st.autoScrollRaf = 0;
        }
        if (st.headEl) st.headEl.removeAttribute('data-press-arming');
        if (st.itemEl) st.itemEl.removeAttribute('data-dragging');
        if (st.highlightedHeadEl) {
          st.highlightedHeadEl.removeAttribute('data-drop-into');
          st.highlightedHeadEl.removeAttribute('data-drop-cat');
        }
        if (st.bodyEl) {
          st.bodyEl.removeAttribute('data-ag-po-dragging');
          if (st.capturedPointerId !== undefined && typeof st.bodyEl.releasePointerCapture === 'function') {
            try { st.bodyEl.releasePointerCapture(st.capturedPointerId); } catch {}
          }
        }
        if (document.documentElement) document.documentElement.removeAttribute('data-ag-po-dragging');
        if (st.ghostEl) st.ghostEl.remove();
        if (st.dropLineEl) st.dropLineEl.remove();
        const staleGhost = document.getElementById('ag-po-drag-ghost');
        if (staleGhost) staleGhost.remove();
        const staleLine = document.getElementById('ag-po-drop-line');
        if (staleLine) staleLine.remove();
        detachGlobalDragListeners();
      }

      function flushPendingSyncOrRender(shouldRender) {
        if (disposed) return;
        if (pendingCloudConfig) {
          clearTimeout(nameSaveTimers.get('cloud'));
          nameSaveTimers.delete('cloud');
          cloudPoConfig = cleanLocalConfig(pendingCloudConfig);
          pendingCloudConfig = null;
          shouldRender = true;
        }
        if (pendingSyncConfig) {
          const next = pendingSyncConfig;
          pendingSyncConfig = null;
          localPoConfig = cleanLocalConfig(next);
          if (!selectedLocation()) viewMode = localPoConfig.viewMode;
          applyHostMode();
          renderOrganizer();
          return;
        }
        if (shouldRender) renderOrganizer();
      }

      function cancelDrag() {
        if (!dragState) return;
        const wasActive = dragState.phase === 'active';
        cleanupDragUi();
        if (wasActive) {
          suppressClickUntil = Date.now() + 400;
          flushPendingSyncOrRender(true);
        }
      }

      function showDropLine(lineEl, left, top, width) {
        if (!lineEl) return;
        lineEl.style.display = 'block';
        lineEl.style.left = Math.round(left) + 'px';
        lineEl.style.top = Math.round(top) + 'px';
        lineEl.style.width = Math.max(60, Math.round(width)) + 'px';
      }

      function hideDropLine(lineEl) {
        if (lineEl) lineEl.style.display = 'none';
      }

      function updateDragPosition(clientX, clientY) {
        if (!dragState || dragState.phase !== 'active') return;
        const body = dragState.bodyEl;
        if (!body || typeof body.getBoundingClientRect !== 'function') return;
        const bodyRect = body.getBoundingClientRect();
        const ghost = dragState.ghostEl;
        if (ghost) {
          ghost.style.left = Math.round(bodyRect.left + 8) + 'px';
          ghost.style.top = Math.round(clientY - 16) + 'px';
          ghost.style.width = Math.max(120, Math.round(bodyRect.width - 16)) + 'px';
        }

        clearDragHighlight();
        const line = dragState.dropLineEl;
        if (!dragState.hasMoved) {
          dragState.dropTarget = { isNoop: true };
          hideDropLine(line);
          return;
        }
        const clampY = (y) => Math.max(bodyRect.top + 2, Math.min(bodyRect.bottom - 2, y));

        const section = dragState.section;
        if (section !== body) {
          const rect = section.getBoundingClientRect();
          if (clientY < rect.top || clientY >= rect.bottom || clientX < rect.left || clientX >= rect.right) {
            dragState.dropTarget = null;
            hideDropLine(line);
            return;
          }
        }
        if (dragState.type === 'category') {
          const catEls = Array.from(section.querySelectorAll('.ag-po-cat[data-cat-id]'));
          if (catEls.length < 2) {
            dragState.dropTarget = { insertIndex: dragState.sourceIdxInGroup, isNoop: true };
            hideDropLine(line);
            return;
          }
          let insertIndex = catEls.length;
          for (let i = 0; i < catEls.length; i++) {
            const r = catEls[i].getBoundingClientRect();
            if (clientY < r.top + r.height / 2) {
              insertIndex = i;
              break;
            }
          }
          const isNoop =
            insertIndex === dragState.sourceIdxInGroup || insertIndex === dragState.sourceIdxInGroup + 1;
          dragState.dropTarget = { insertIndex, isNoop };
          if (isNoop) {
            hideDropLine(line);
          } else {
            let lineY;
            if (insertIndex === 0) {
              lineY = catEls[0].getBoundingClientRect().top - 4;
            } else if (insertIndex < catEls.length) {
              lineY =
                (catEls[insertIndex - 1].getBoundingClientRect().bottom +
                  catEls[insertIndex].getBoundingClientRect().top) /
                2;
            } else {
              lineY = catEls[catEls.length - 1].getBoundingClientRect().bottom + 4;
            }
            showDropLine(line, bodyRect.left + 10, clampY(lineY), bodyRect.width - 20);
          }
          return;
        }

        // Project drag
        if (viewMode === 'hibernated') {
          const sourceCatEl = dragState.sourceCatId
            ? Array.from(section.querySelectorAll('.ag-po-cat[data-cat-id]')).find(
                (el) => el.getAttribute('data-cat-id') === dragState.sourceCatId
              )
            : null;
          const projEls = sourceCatEl
            ? Array.from(sourceCatEl.querySelectorAll('.ag-po-proj[data-project-id]'))
            : Array.from(section.querySelectorAll('.ag-po-proj[data-project-id]')).filter(
                (el) => !el.closest('.ag-po-cat')
              );
          if (projEls.length < 2) {
            dragState.dropTarget = { isNoop: true };
            hideDropLine(line);
            return;
          }
          let insertIndex = projEls.length;
          for (let i = 0; i < projEls.length; i++) {
            const r = projEls[i].getBoundingClientRect();
            if (clientY < r.top + r.height / 2) {
              insertIndex = i;
              break;
            }
          }
          const groupIds = projEls.map((el) => el.getAttribute('data-project-id') || '').filter(Boolean);
          const isNoop =
            insertIndex === dragState.sourceIdxInGroup || insertIndex === dragState.sourceIdxInGroup + 1;
          dragState.dropTarget = {
            mode: 'insert-project',
            targetCatId: '',
            insertIndex,
            groupIds,
            updateCategory: false,
            isNoop
          };
          if (isNoop) {
            hideDropLine(line);
          } else {
            let lineY;
            if (insertIndex === 0) {
              lineY = projEls[0].getBoundingClientRect().top - 1;
            } else if (insertIndex < projEls.length) {
              lineY =
                (projEls[insertIndex - 1].getBoundingClientRect().bottom +
                  projEls[insertIndex].getBoundingClientRect().top) /
                2;
            } else {
              lineY = projEls[projEls.length - 1].getBoundingClientRect().bottom + 1;
            }
            showDropLine(line, bodyRect.left + 10, clampY(lineY), bodyRect.width - 20);
          }
          return;
        }

        // Categories view: within-category & cross-category drop
        const allCatEls = Array.from(section.querySelectorAll('.ag-po-cat'));
        if (allCatEls.length === 0) {
          dragState.dropTarget = { isNoop: true };
          hideDropLine(line);
          return;
        }
        let targetCatEl = allCatEls[allCatEls.length - 1];
        for (let i = 0; i < allCatEls.length; i++) {
          const r = allCatEls[i].getBoundingClientRect();
          if (clientY <= r.bottom + 5) {
            targetCatEl = allCatEls[i];
            break;
          }
        }
        const targetCatId = targetCatEl.getAttribute('data-cat-id') || '';
        const catHead = targetCatEl.querySelector('.ag-po-cat-head');
        const catList = targetCatEl.querySelector('.ag-po-cat-list');
        const projEls = catList ? Array.from(catList.querySelectorAll('.ag-po-proj[data-project-id]')) : [];

        if (!catList || projEls.length === 0) {
          const isNoop = targetCatId === dragState.sourceCatId;
          dragState.dropTarget = { mode: 'into-category', targetCatId, isNoop };
          hideDropLine(line);
          if (!isNoop && catHead) {
            catHead.setAttribute('data-drop-into', '1');
            dragState.highlightedHeadEl = catHead;
          }
          return;
        }

        const groupIds = projEls.map((el) => el.getAttribute('data-project-id') || '').filter(Boolean);
        const headRect = catHead && typeof catHead.getBoundingClientRect === 'function' ? catHead.getBoundingClientRect() : null;
        let insertIndex = projEls.length;
        if (headRect && clientY <= headRect.bottom) {
          insertIndex = 0;
        } else {
          for (let i = 0; i < projEls.length; i++) {
            const r = projEls[i].getBoundingClientRect();
            if (clientY < r.top + r.height / 2) {
              insertIndex = i;
              break;
            }
          }
        }
        const isNoop =
          targetCatId === dragState.sourceCatId &&
          (insertIndex === dragState.sourceIdxInGroup || insertIndex === dragState.sourceIdxInGroup + 1);
        dragState.dropTarget = {
          mode: 'insert-project',
          targetCatId,
          insertIndex,
          groupIds,
          updateCategory: true,
          isNoop
        };
        if (isNoop) {
          hideDropLine(line);
        } else {
          let lineY;
          if (insertIndex === 0) {
            lineY = projEls[0].getBoundingClientRect().top - 1;
          } else if (insertIndex < projEls.length) {
            lineY =
              (projEls[insertIndex - 1].getBoundingClientRect().bottom +
                projEls[insertIndex].getBoundingClientRect().top) /
              2;
          } else {
            lineY = projEls[projEls.length - 1].getBoundingClientRect().bottom + 1;
          }
          const listRect = catList.getBoundingClientRect();
          showDropLine(line, listRect.left + 8, clampY(lineY), Math.max(80, listRect.width - 12));
          if (targetCatId !== dragState.sourceCatId && catHead) {
            catHead.setAttribute('data-drop-cat', '1');
            dragState.highlightedHeadEl = catHead;
          }
        }
      }

      function startDragAutoScroll() {
        if (!dragState || dragState.phase !== 'active' || dragState.autoScrollRaf) return;
        const step = () => {
          if (!dragState || dragState.phase !== 'active' || disposed) return;
          const body = dragState.bodyEl;
          if (body && typeof body.getBoundingClientRect === 'function') {
            const rect = body.getBoundingClientRect();
            const y = dragState.lastY;
            let delta = 0;
            if (y < rect.top + AUTO_SCROLL_EDGE && body.scrollTop > 0) {
              const ratio = Math.min(1, (rect.top + AUTO_SCROLL_EDGE - y) / AUTO_SCROLL_EDGE);
              delta = -Math.max(2, Math.round(10 * ratio));
            } else if (
              y > rect.bottom - AUTO_SCROLL_EDGE &&
              body.scrollTop + body.clientHeight < body.scrollHeight
            ) {
              const ratio = Math.min(1, (y - (rect.bottom - AUTO_SCROLL_EDGE)) / AUTO_SCROLL_EDGE);
              delta = Math.max(2, Math.round(10 * ratio));
            }
            if (delta !== 0) {
              body.scrollTop += delta;
              updateDragPosition(dragState.lastX, dragState.lastY);
            }
          }
          dragState.autoScrollRaf = requestAnimationFrame(step);
        };
        dragState.autoScrollRaf = requestAnimationFrame(step);
      }

      function activateDrag() {
        if (!dragState || dragState.phase !== 'armed' || disposed) return;
        dragState.timer = null;
        dragState.phase = 'active';
        dragState.activeStartX = dragState.lastX;
        dragState.activeStartY = dragState.lastY;
        dragState.hasMoved = false;
        closeMenu();
        if (dragState.headEl) dragState.headEl.removeAttribute('data-press-arming');
        if (dragState.itemEl) dragState.itemEl.setAttribute('data-dragging', '1');
        if (dragState.bodyEl) {
          dragState.bodyEl.setAttribute('data-ag-po-dragging', dragState.type);
          if (dragState.pointerId !== undefined && typeof dragState.bodyEl.setPointerCapture === 'function') {
            try {
              dragState.bodyEl.setPointerCapture(dragState.pointerId);
              dragState.capturedPointerId = dragState.pointerId;
            } catch {}
          }
        }
        if (document.documentElement) document.documentElement.setAttribute('data-ag-po-dragging', dragState.type);

        const ghost = document.createElement('div');
        ghost.id = 'ag-po-drag-ghost';
        ghost.setAttribute('data-ag-i18n-ignore', '1');
        ghost.setAttribute('data-drag-type', dragState.type);
        ghost.innerHTML =
          SVG_DRAG_GRIP +
          (dragState.type === 'category' ? SVG_CAT_FOLDER : SVG_PROJ_FOLDER) +
          '<span class="ag-po-drag-ghost-label">' +
          escHtml(dragState.label) +
          '</span>';
        document.body.appendChild(ghost);
        dragState.ghostEl = ghost;

        const line = document.createElement('div');
        line.id = 'ag-po-drop-line';
        line.setAttribute('data-ag-i18n-ignore', '1');
        line.style.display = 'none';
        document.body.appendChild(line);
        dragState.dropLineEl = line;

        updateDragPosition(dragState.lastX, dragState.lastY);
        startDragAutoScroll();
      }

      function onDragPointerMove(ev) {
        if (!dragState) return;
        if (dragState.pointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== dragState.pointerId) {
          return;
        }
        const cx = Number.isFinite(ev.clientX) ? ev.clientX : dragState.lastX;
        const cy = Number.isFinite(ev.clientY) ? ev.clientY : dragState.lastY;
        dragState.lastX = cx;
        dragState.lastY = cy;
        if (dragState.phase === 'armed') {
          const dx = cx - dragState.startX;
          const dy = cy - dragState.startY;
          if (dx * dx + dy * dy > PRESS_MOVE_SLOP * PRESS_MOVE_SLOP) {
            cancelDrag();
          }
          return;
        }
        if (dragState.phase === 'active') {
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          if (!dragState.hasMoved) {
            const dx = cx - dragState.activeStartX;
            const dy = cy - dragState.activeStartY;
            if (dx * dx + dy * dy >= 9) {
              dragState.hasMoved = true;
            }
          }
          updateDragPosition(cx, cy);
        }
      }

      function onDragPointerUp(ev) {
        if (!dragState) return;
        if (dragState.pointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== dragState.pointerId) {
          return;
        }
        if (dragState.phase === 'armed') {
          cleanupDragUi();
          return;
        }
        if (dragState.hasMoved && Number.isFinite(ev.clientY)) updateDragPosition(ev.clientX, ev.clientY);
        const { type, id, dropTarget, location } = dragState;
        selectOrganizer(location);
        suppressClickUntil = Date.now() + 420;
        cleanupDragUi();
        let mutated = false;
        if (type === 'category' && dropTarget && !dropTarget.isNoop) {
          mutated = reorderCategoryToIndex(id, dropTarget.insertIndex);
        } else if (type === 'project' && dropTarget && !dropTarget.isNoop) {
          mutated = reorderProjectDrop(id, dropTarget);
        }
        if (mutated) {
          if (!location) pendingSyncConfig = null;
          if (location === 'cloud') pendingCloudConfig = null;
          flushPendingSyncOrRender(false);
        } else {
          flushPendingSyncOrRender(true);
        }
      }

      function onDragPointerCancel() {
        cancelDrag();
      }

      function onDragWindowBlur() {
        cancelDrag();
      }

      function armLongPressDrag(body, ev) {
        if (disposed || viewMode === 'native') return;
        if (creatingCategory || renamingCatId || renamingConvId) return;
        if (ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.altKey) return;
        const target = ev.target;
        if (!target || !target.closest) return;
        if (
          target.closest('button, input, form, .ag-po-proj-actions, .ag-po-cat-actions, .ag-po-inline-form')
        ) {
          return;
        }

        let type = '';
        let id = '';
        let headEl = null;
        let itemEl = null;
        let label = '';
        let sourceCatId = '';
        let sourceIdxInGroup = -1;

        const section = target.closest('[data-po-location]') || body;
        if (!selectOrganizer(section.getAttribute?.('data-po-location') ?? selectedLocation())) return;
        const projHead = target.closest('.ag-po-proj-head[data-proj-toggle]');
        const catHead = !projHead ? target.closest('.ag-po-cat-head[data-cat-toggle]') : null;

        if (projHead) {
          id = projHead.getAttribute('data-proj-toggle') || '';
          itemEl = projHead.closest('.ag-po-proj[data-project-id]');
          if (!id || !itemEl) return;
          type = 'project';
          headEl = projHead;
          const catEl = itemEl.closest('.ag-po-cat');
          sourceCatId = catEl ? catEl.getAttribute('data-cat-id') || '' : '';
          const siblings = catEl
            ? Array.from(catEl.querySelectorAll('.ag-po-proj[data-project-id]'))
            : Array.from(section.querySelectorAll('.ag-po-proj[data-project-id]')).filter(
                (el) => !el.closest('.ag-po-cat')
              );
          sourceIdxInGroup = siblings.indexOf(itemEl);
          const nameEl = projHead.querySelector('.ag-po-proj-name');
          label = (nameEl && nameEl.textContent ? nameEl.textContent.trim() : '') || poConfig.projectNames[id] || '项目';
        } else if (catHead) {
          id = catHead.getAttribute('data-cat-toggle') || '';
          if (!id || id === '__uncat__' || getVisibleCategories(viewMode === 'hibernated').length < 2) return;
          itemEl = catHead.closest('.ag-po-cat[data-cat-id]');
          if (!itemEl) return;
          type = 'category';
          headEl = catHead;
          const siblings = Array.from(section.querySelectorAll('.ag-po-cat[data-cat-id]'));
          sourceIdxInGroup = siblings.indexOf(itemEl);
          const nameEl = catHead.querySelector('.ag-po-cat-name');
          label = (nameEl && nameEl.textContent ? nameEl.textContent.trim() : '') || '分类';
        } else {
          return;
        }

        if (dragState) cleanupDragUi();
        headEl.setAttribute('data-press-arming', '1');
        const startX = Number.isFinite(ev.clientX) ? ev.clientX : 0;
        const startY = Number.isFinite(ev.clientY) ? ev.clientY : 0;
        dragState = {
          phase: 'armed',
          location: currentLocation,
          section,
          type,
          id,
          pointerId: ev.pointerId,
          startX,
          startY,
          lastX: startX,
          lastY: startY,
          bodyEl: body,
          headEl,
          itemEl,
          label,
          sourceCatId,
          sourceIdxInGroup,
          timer: setTimeout(activateDrag, LONG_PRESS_MS),
          ghostEl: null,
          dropLineEl: null,
          highlightedHeadEl: null,
          dropTarget: null,
          autoScrollRaf: 0
        };
        window.addEventListener('pointermove', onDragPointerMove, true);
        window.addEventListener('pointerup', onDragPointerUp, true);
        window.addEventListener('pointercancel', onDragPointerCancel, true);
        window.addEventListener('blur', onDragWindowBlur);
      }

      function attachListenersToBody(body) {
        body.addEventListener('pointerdown', (ev) => {
          suppressClickUntil = 0;
          armLongPressDrag(body, ev);
        });

        body.addEventListener('dragstart', (ev) => {
          if (dragState) ev.preventDefault();
        });
        body.addEventListener('submit', (ev) => {
          const createForm = ev.target && ev.target.id === 'ag-po-create-form' ? ev.target : null;
          if (createForm) {
            ev.preventDefault();
            ev.stopPropagation();
            const inp = document.getElementById('ag-po-create-input');
            const val = inp ? inp.value : '';
            const assignPid = createAssignProjectId;
            creatingCategory = false;
            createAssignProjectId = '';
            const env = document.getElementById('ag-po-create-env')?.value;
            if (chooseCreateLocation) {
              if (!env || !view.environments.has(env)) {
                renderOrganizer();
                return;
              }
              editingLocation = env === 'env:local' ? '' : env.slice(4);
            }
            if (selectOrganizer(editingLocation)) {
              setEnvCollapsed(editingLocation, false);
              createCategory(val, assignPid);
            }
            renderOrganizer();
            return;
          }
          const renameForm = ev.target && ev.target.id === 'ag-po-rename-form' ? ev.target : null;
          if (renameForm) {
            ev.preventDefault();
            ev.stopPropagation();
            const inp = document.getElementById('ag-po-rename-input');
            const catId = renameForm.getAttribute('data-rename-cat-id') || '';
            renamingCatId = '';
            if (selectOrganizer(editingLocation)) renameCategory(catId, inp ? inp.value : '');
            renderOrganizer();
            return;
          }
          const convRenameForm = ev.target && ev.target.id === 'ag-po-conv-rename-form' ? ev.target : null;
          if (convRenameForm) {
            ev.preventDefault();
            ev.stopPropagation();
            const inp = document.getElementById('ag-po-conv-rename-input');
            const convId = convRenameForm.getAttribute('data-rename-conv-id') || '';
            const nextTitle = inp ? inp.value : '';
            renamingConvId = '';
            void renameConversation(convId, nextTitle);
            renderOrganizer();
          }
        });

        body.addEventListener('keydown', (ev) => {
          if (ev.key === 'Escape') {
            if (creatingCategory || renamingCatId || renamingConvId) {
              ev.preventDefault();
              ev.stopPropagation();
              creatingCategory = false;
              createAssignProjectId = '';
              renamingCatId = '';
              renamingConvId = '';
              renderOrganizer();
            }
          }
        });

        body.addEventListener('contextmenu', (ev) => {
          const target = ev.target;
          if (!target || !target.closest) return;
          if (target.closest('#ag-po-conv-rename-form')) return;
          const convRow = target.closest('.ag-po-conv[data-conv-id]');
          if (!convRow) return;
          ev.preventDefault();
          ev.stopPropagation();
          const cid = convRow.getAttribute('data-conv-id') || '';
          openConversationMenu(cid, {
            rowEl: convRow,
            point: { x: ev.clientX, y: ev.clientY },
            preferNative: true
          });
        });

        body.addEventListener('dblclick', (ev) => {
          const target = ev.target;
          if (!target || !target.closest) return;
          if (target.closest('[data-pr-url]') || target.closest('.ag-po-conv-actions') || target.closest('.ag-po-inline-form')) return;
          const convRow = target.closest('.ag-po-conv[data-conv-id]');
          if (!convRow) return;
          ev.preventDefault();
          ev.stopPropagation();
          const cid = convRow.getAttribute('data-conv-id') || '';
          startConversationRename(cid);
        });

        body.addEventListener('click', (ev) => {
          if (Date.now() < suppressClickUntil) {
            suppressClickUntil = 0;
            ev.preventDefault();
            ev.stopPropagation();
            return;
          }
          const target = ev.target;
          if (!target || !target.closest) return;

          const section = target.closest('[data-po-location]');
          if (!selectOrganizer(section?.getAttribute('data-po-location') ?? selectedLocation())) return;
          const add = target.closest('[data-po-env-add]');
          if (add || target.closest('[data-po-env-toggle]')) {
            ev.preventDefault();
            ev.stopPropagation();
            closeMenu();
            if (add) {
              creatingCategory = true;
              chooseCreateLocation = false;
              editingLocation = currentLocation;
              createAssignProjectId = '';
              renamingCatId = '';
              setEnvCollapsed(currentLocation, false);
            } else {
              setEnvCollapsed(currentLocation, !collapsedEnvs.has(currentLocation));
            }
            renderOrganizer();
            if (add) focusInlineInput('ag-po-create-input');
            return;
          }
          const badge = target.closest('[data-pr-url]');
          if (badge) {
            ev.preventDefault();
            ev.stopPropagation();
            window.open(badge.getAttribute('data-pr-url'), '_blank', 'noopener,noreferrer');
            return;
          }
          if (target.closest('[data-view-reset]')) {
            ev.stopPropagation();
            writeView(view.archived ? { projectsArchivedOnlyView: 'false' } :
              { sidebar_last_activity_days: 'any', projectsFilterBy: JSON.stringify(view.defaults) });
            return;
          }
          if (target.closest('[data-po-cancel-create]')) {
            ev.preventDefault();
            ev.stopPropagation();
            creatingCategory = false;
            createAssignProjectId = '';
            renderOrganizer();
            return;
          }
          if (target.closest('[data-po-cancel-rename]')) {
            ev.preventDefault();
            ev.stopPropagation();
            renamingCatId = '';
            renderOrganizer();
            return;
          }
          if (target.closest('[data-po-cancel-conv-rename]')) {
            ev.preventDefault();
            ev.stopPropagation();
            renamingConvId = '';
            renderOrganizer();
            return;
          }
          if (target.closest('#ag-po-conv-rename-form')) {
            return;
          }

          const convMenuBtn = target.closest('[data-conv-menu]');
          if (convMenuBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            const cid = convMenuBtn.getAttribute('data-conv-menu') || '';
            const rowEl = convMenuBtn.closest('.ag-po-conv');
            openConversationMenu(cid, { anchorEl: convMenuBtn, rowEl, preferNative: false });
            return;
          }

          const sideJumpBtn = target.closest('[data-side-jump-cid]');
          if (sideJumpBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            closeMenu();
            openSideQuestion(
              sideJumpBtn.getAttribute('data-side-jump-owner') || '',
              sideJumpBtn.getAttribute('data-side-jump-cid') || ''
            );
            return;
          }

          const convLink = target.closest('[data-conv-id]');
          if (convLink) {
            ev.preventDefault();
            ev.stopPropagation();
            closeMenu();
            navigateToConversation(convLink.getAttribute('data-conv-id') || '');
            return;
          }

          const moreBtn = target.closest('[data-proj-more]');
          if (moreBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            const pid = moreBtn.getAttribute('data-proj-more') || '';
            if (showAllConvsForProject.has(pid)) showAllConvsForProject.delete(pid);
            else showAllConvsForProject.add(pid);
            renderOrganizer();
            return;
          }

          const catRestoreBtn = target.closest('[data-cat-restore]');
          if (catRestoreBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            closeMenu();
            restoreCategory(catRestoreBtn.getAttribute('data-cat-restore') || '');
            return;
          }

          const restoreBtn = target.closest('[data-proj-restore]');
          if (restoreBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            closeMenu();
            const pid = restoreBtn.getAttribute('data-proj-restore') || '';
            if (selectOrganizer(projectLocation(pid))) restoreProject(pid);
            return;
          }

          const newBtn = target.closest('[data-proj-new]');
          if (newBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            closeMenu();
            navigateToNewProjectChat(newBtn.getAttribute('data-proj-new') || '');
            return;
          }

          const projMenuBtn = target.closest('[data-proj-menu]');
          if (projMenuBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            const pid = projMenuBtn.getAttribute('data-proj-menu') || '';
            const rowEl = projMenuBtn.closest('.ag-po-proj-head');
            openProjectMenu(pid, projMenuBtn, rowEl);
            return;
          }

          const catMenuBtn = target.closest('[data-cat-menu]');
          if (catMenuBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            const cid = catMenuBtn.getAttribute('data-cat-menu') || '';
            const rowEl = catMenuBtn.closest('.ag-po-cat-head');
            openCategoryMenu(cid, catMenuBtn, rowEl);
            return;
          }

          const projToggle = target.closest('[data-proj-toggle]');
          if (projToggle) {
            ev.preventDefault();
            ev.stopPropagation();
            closeMenu();
            const pid = projToggle.getAttribute('data-proj-toggle') || '';
            if (selectOrganizer(projectLocation(pid))) toggleProjectExpanded(pid);
            return;
          }

          const catToggle = target.closest('[data-cat-toggle]');
          if (catToggle) {
            ev.preventDefault();
            ev.stopPropagation();
            closeMenu();
            toggleCategoryCollapsed(catToggle.getAttribute('data-cat-toggle') || '');
          }
        });

        body.addEventListener('scroll', () => {
          if (openMenu) closeMenu();
        }, { passive: true });
      }

      function attachNativeSidebarObserver(list) {
        if (!list || typeof MutationObserver !== 'function') return;
        if (nativeObservedEl === list && nativeSidebarObserver) return;
        if (nativeSidebarObserver) {
          try { nativeSidebarObserver.disconnect(); } catch {}
          nativeSidebarObserver = null;
        }
        nativeObservedEl = list;
        nativeSidebarObserver = new MutationObserver(() => {
          if (disposed || document.hidden || viewMode === 'native') return;
          if (nativeObsTimer) return;
          nativeObsTimer = setTimeout(() => {
            nativeObsTimer = null;
            liveProbeTick(true);
          }, 120);
        });
        try {
          nativeSidebarObserver.observe(list, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-testid', 'class', 'data-state']
          });
        } catch {}
      }

      function ensureMounted() {
        if (disposed) return false;
        const list = document.querySelector('[data-testid="conversation-list-sidebar"]');
        if (!list || !list.parentElement) return false;
        const host = list.parentElement;

        let bar = document.getElementById('ag-project-organizer-bar');
        let body = document.getElementById('ag-project-organizer-body');
        let freshlyMounted = false;

        if (!bar) {
          bar = document.createElement('div');
          bar.id = 'ag-project-organizer-bar';
          bar.setAttribute('data-ag-i18n-ignore', '1');
          attachListenersToBar(bar);
          freshlyMounted = true;
        }
        if (bar.parentElement !== host) {
          host.insertBefore(bar, list);
          freshlyMounted = true;
        }

        if (!body) {
          body = document.createElement('div');
          body.id = 'ag-project-organizer-body';
          body.setAttribute('data-ag-i18n-ignore', '1');
          attachListenersToBody(body);
          freshlyMounted = true;
        }
        if (body.parentElement !== host) {
          host.appendChild(body);
          freshlyMounted = true;
        }

        mountedBar = bar;
        mountedBody = body;
        attachNativeSidebarObserver(list);
        applyHostMode();
        if (freshlyMounted) {
          lastRenderedBarHtml = '';
          lastRenderedBodyHtml = '';
          renderOrganizer();
          void fetchOrganizerData(true, { silent: true });
        }
        sideQuestionTick();
        syncMainHeaderStatusIndicators(getActiveConversationId());
        return true;
      }

      const onDocClick = (ev) => {
        if (!openMenu) return;
        const menu = document.getElementById('ag-po-menu');
        const sub = document.getElementById('ag-po-submenu');
        if (menu && menu.contains(ev.target)) return;
        if (sub && sub.contains(ev.target)) return;
        if (openMenu.anchorEl && openMenu.anchorEl.contains(ev.target)) return;
        closeMenu();
      };

      const onDocKeydown = (ev) => {
        if (ev.key === 'Escape') {
          if (dragState) {
            ev.preventDefault();
            ev.stopPropagation();
            cancelDrag();
            return;
          }
          if (document.getElementById('ag-po-confirm-backdrop')) {
            closeDeleteConfirmDialog();
            return;
          }
          if (openMenu) {
            closeMenu();
          }
        }
      };

      const onPopState = () => {
        if (disposed) return;
        lastPathname = window.location.pathname || '';
        const curCid = getActiveConversationId();
        if (curCid !== lastActiveConvId) {
          acknowledgeActiveConversation(curCid, lastActiveConvId);
          activeConvEnteredAt = Date.now();
          lastActiveConvId = curCid;
        }
        sideQuestionTick();
        renderOrganizer();
        syncMainHeaderStatusIndicators(curCid);
      };

      const onVisChange = () => {
        if (disposed || document.hidden) return;
        onWindowBecameVisible();
        sideQuestionTick();
        liveProbeTick(false);
        if (viewMode !== 'native') {
          void fetchOrganizerData(false, { silent: true, maxPages: 1 });
        }
      };

      document.addEventListener('click', onDocClick, true);
      document.addEventListener('keydown', onDocKeydown, true);
      window.addEventListener('popstate', onPopState);
      document.addEventListener('visibilitychange', onVisChange);

      lastPathname = window.location.pathname || '';
      lastActiveConvId = getActiveConversationId();
      ensureMounted();

      if (typeof MutationObserver === 'function') {
        const sidebarSelector = '[data-testid="conversation-list-sidebar"]';
        mountObserver = new MutationObserver((records) => {
          if (disposed || mountRaf) return;
          // 只检查新增子树，跳过插件自身渲染和原生列表内的行更新。
          const missing = !mountedBar?.isConnected || !mountedBody?.isConnected;
          if (!missing || !nativeObservedEl?.isConnected) {
            const addedSidebar = records.some(({ target, addedNodes }) => {
              if (target === nativeObservedEl || target.closest?.('[id^="ag-"], [class*="ag-"], ' + sidebarSelector)) {
                return false;
              }
              for (const node of addedNodes) {
                if (node.nodeType !== 1 || node.id?.startsWith('ag-')) continue;
                if (node.matches(sidebarSelector) || node.querySelector(sidebarSelector)) return true;
              }
              return false;
            });
            if (!addedSidebar) return;
          }
          mountRaf = requestAnimationFrame(() => {
            mountRaf = 0;
            ensureMounted();
          });
        });
        try {
          mountObserver.observe(document.body, { childList: true, subtree: true });
        } catch {}
      }

      routeTimer = setInterval(() => {
        if (disposed || document.hidden) return;
        const cur = window.location.pathname || '';
        if (cur !== lastPathname) {
          lastPathname = cur;
          const curCid = getActiveConversationId();
          if (curCid !== lastActiveConvId) {
            acknowledgeActiveConversation(curCid, lastActiveConvId);
            activeConvEnteredAt = Date.now();
            lastActiveConvId = curCid;
          }
          sideQuestionTick();
          renderOrganizer();
          syncMainHeaderStatusIndicators(curCid);
          if (viewMode !== 'native') {
            void fetchOrganizerData(false, { silent: true, maxPages: 1 });
          }
        }
      }, ROUTE_INTERVAL_MS);

      liveProbeTimer = setInterval(() => {
        liveProbeTick(false);
      }, LIVE_PROBE_INTERVAL_MS);

      scheduleNextRefresh();

      if (Array.isArray(window.__ag_cleanup_fns)) {
        window.__ag_cleanup_fns.push(() => {
          disposed = true;
          if (typeof viewSubscription === 'function') viewSubscription();
          else viewSubscription?.dispose();
          if (typeof projectListSubscription === 'function') projectListSubscription();
          else projectListSubscription?.dispose();
          cleanupDragUi();
          pendingSyncConfig = null;
          disposeAllSideQuestionSubs();
          closeMenu();
          closeDeleteConfirmDialog();
          localConvOverrides.clear();
          if (mountObserver) {
            try { mountObserver.disconnect(); } catch {}
            mountObserver = null;
          }
          if (mountRaf) {
            try { cancelAnimationFrame(mountRaf); } catch {}
            mountRaf = 0;
          }
          if (nativeSidebarObserver) {
            try { nativeSidebarObserver.disconnect(); } catch {}
            nativeSidebarObserver = null;
          }
          nativeObservedEl = null;
          if (nativeObsTimer) {
            clearTimeout(nativeObsTimer);
            nativeObsTimer = null;
          }
          if (refreshTimer) {
            clearTimeout(refreshTimer);
            refreshTimer = null;
          }
          if (liveProbeTimer) {
            clearInterval(liveProbeTimer);
            liveProbeTimer = null;
          }
          if (routeTimer) {
            clearInterval(routeTimer);
            routeTimer = null;
          }
          for (const timer of nameSaveTimers.values()) clearTimeout(timer);
          clearTimeout(reduxTimer);
          for (const subscription of [locationsSubscription, reduxSubscription]) {
            if (typeof subscription === 'function') subscription();
            else subscription?.dispose?.();
          }
          window.__ag_on_remote_organizers_sync = null;
          document.removeEventListener('click', onDocClick, true);
          document.removeEventListener('keydown', onDocKeydown, true);
          window.removeEventListener('popstate', onPopState);
          document.removeEventListener('visibilitychange', onVisChange);
          pendingReqs.clear();
          window.__ag_on_project_organizer_data = null;
          window.__ag_on_project_organizer_saved = null;
          window.__ag_on_project_organizer_sync = null;
          window.__ag_on_cloud_organizer_sync = null;
          cleanupProjectOrganizerDom();
        });
      }
    })();
  }
