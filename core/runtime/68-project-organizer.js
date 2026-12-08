/**
 * Part 68: Sidebar Project Organizer (Categories Tree + Project Hibernation)
 * Renders a 2-level collapsible tree (Category -> Project -> Conversations) and
 * a dedicated Hibernated tab above Antigravity's native sidebar without touching
 * client data or interfering with the native virtualized list.
 */
  function cleanupProjectOrganizerDom() {
    try {
      for (const id of ['ag-project-organizer-bar', 'ag-project-organizer-body', 'ag-po-menu']) {
        const el = document.getElementById(id);
        if (el) el.remove();
      }
      document.querySelectorAll('[data-ag-po-host]').forEach((el) => {
        el.removeAttribute('data-ag-po-host');
        el.removeAttribute('data-ag-po-mode');
      });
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
      const REFRESH_INTERVAL_MS = 25000;
      const VALID_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

      let disposed = false;
      let reqSeq = 0;
      let localConfigVersion = 0;
      const pendingReqs = new Map();
      let mountObserver = null;
      let mountRaf = 0;
      let refreshTimer = null;
      let routeTimer = null;
      let saveNamesTimer = null;
      let lastPathname = '';
      let isRefreshing = false;
      let lsAvailable = true;
      let conversations = [];
      let cachedRouter = null;

      // Transient UI state (not persisted)
      let creatingCategory = false;
      let createAssignProjectId = '';
      let renamingCatId = '';
      let openMenu = null; // { type: 'project'|'category', id, anchorEl }
      const showAllConvsForProject = new Set();

      function normalizeLocalConfig(raw) {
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
        const projectCategory = {};
        if (src.projectCategory && typeof src.projectCategory === 'object') {
          for (const [k, v] of Object.entries(src.projectCategory)) {
            const pid = String(k || '').trim();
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
            const id = String(arr[i] || '').trim();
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
            const pid = String(k || '').trim();
            const nm = String(v || '').trim().slice(0, 120);
            if (pid && nm && VALID_ID_RE.test(pid)) projectNames[pid] = nm;
          }
        }
        return {
          viewMode,
          categories,
          projectCategory,
          hibernatedProjectIds: dedupIds(src.hibernatedProjectIds, 256),
          expandedProjectIds: dedupIds(src.expandedProjectIds, 128),
          uncategorizedCollapsed: Boolean(src.uncategorizedCollapsed),
          projectNames
        };
      }

      let poConfig = normalizeLocalConfig(
        boot.projectOrganizer || (boot.userConfig && boot.userConfig.projectOrganizer) || {}
      );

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

      function getActiveConversationId() {
        try {
          const m = String(window.location.pathname || '').match(/^\/c\/([a-zA-Z0-9_-]+)/);
          return m ? m[1] : '';
        } catch {
          return '';
        }
      }

      function findTanStackRouter() {
        if (cachedRouter && typeof cachedRouter.navigate === 'function') return cachedRouter;
        try {
          const seed =
            document.querySelector('[data-testid="conversation-row-sidebar"] a[href]') ||
            document.querySelector('[data-testid="conversation-list-sidebar"]') ||
            document.querySelector('.bg-sidebar');
          if (!seed) return null;
          const fk = Object.keys(seed).find((k) => k.startsWith('__reactFiber'));
          if (!fk) return null;
          let f = seed[fk];
          for (let i = 0; i < 80 && f; i++) {
            let dep = f.dependencies && f.dependencies.firstContext;
            while (dep) {
              const v = dep.memoizedValue || (dep.context && dep.context._currentValue);
              if (v && typeof v === 'object' && typeof v.navigate === 'function' && typeof v.buildLocation === 'function') {
                cachedRouter = v;
                return v;
              }
              dep = dep.next;
            }
            f = f.return;
          }
        } catch {}
        return null;
      }

      function navigateToConversation(convId) {
        if (!convId) return;
        const router = findTanStackRouter();
        if (router) {
          try {
            router.navigate({ to: '/c/' + convId });
            setTimeout(() => {
              if (!disposed) renderOrganizer();
            }, 80);
            return;
          } catch {}
        }
        try {
          window.location.assign('/c/' + encodeURIComponent(convId));
        } catch {}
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
                        name: name || poConfig.projectNames[pid] || pid.slice(0, 8),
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
            const m = href.match(/^\/c\/([a-zA-Z0-9_-]+)/);
            if (!m) continue;
            const secEl = row.closest('[data-sidebar-section-id]');
            const pid = secEl ? String(secEl.getAttribute('data-sidebar-section-id') || '').trim() : '';
            const titleEl = row.querySelector('span.truncate') || link;
            const title = String(titleEl.textContent || '').trim() || '未命名对话';
            out.push({
              id: m[1],
              projectId: pid,
              title,
              archived: false,
              pinned: false,
              starred: false,
              runState: row.querySelector('[data-testid="status-loading-spinner"]') ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
              updateTimeMs: 0
            });
          }
        } catch {}
        return out;
      }

      function buildProjectCatalog() {
        const nativeProjects = discoverNativeProjects();
        const convList = conversations.length > 0 ? conversations : scrapeVisibleNativeConversations();
        const convsByProject = new Map();
        for (let i = 0; i < convList.length; i++) {
          const c = convList[i];
          if (!c || !c.projectId || c.archived) continue;
          let arr = convsByProject.get(c.projectId);
          if (!arr) {
            arr = [];
            convsByProject.set(c.projectId, arr);
          }
          arr.push(c);
        }
        for (const arr of convsByProject.values()) {
          arr.sort((a, b) => {
            const aRun = a.runState === 'RUN_STATE_RUNNING' ? 1 : 0;
            const bRun = b.runState === 'RUN_STATE_RUNNING' ? 1 : 0;
            if (aRun !== bRun) return bRun - aRun;
            return (b.updateTimeMs || 0) - (a.updateTimeMs || 0);
          });
        }

        const projects = [];
        const seen = new Set();
        let namesDirty = false;

        if (nativeProjects.length > 0) {
          for (let i = 0; i < nativeProjects.length; i++) {
            const np = nativeProjects[i];
            seen.add(np.id);
            if (np.name && poConfig.projectNames[np.id] !== np.name) {
              poConfig.projectNames[np.id] = np.name;
              namesDirty = true;
            }
            const pConvs = convsByProject.get(np.id) || [];
            const lastUpdateMs = pConvs.reduce((mx, c) => Math.max(mx, c.updateTimeMs || 0), 0);
            const hasRunning = pConvs.some((c) => c.runState === 'RUN_STATE_RUNNING');
            projects.push({
              id: np.id,
              name: np.name,
              convs: pConvs,
              totalCount: Math.max(pConvs.length, np.nativeCount || 0),
              lastUpdateMs,
              hasRunning,
              nativeOrder: np.nativeOrder
            });
          }
        } else {
          // Fallback when native sidebar is grouped by Status or None
          const allPids = new Set([
            ...Object.keys(poConfig.projectNames),
            ...Object.keys(poConfig.projectCategory),
            ...poConfig.hibernatedProjectIds,
            ...convsByProject.keys()
          ]);
          let idx = 0;
          for (const pid of allPids) {
            if (!pid || !VALID_ID_RE.test(pid) || seen.has(pid)) continue;
            const pConvs = convsByProject.get(pid) || [];
            const name = poConfig.projectNames[pid];
            if (!name && pConvs.length === 0) continue;
            seen.add(pid);
            const lastUpdateMs = pConvs.reduce((mx, c) => Math.max(mx, c.updateTimeMs || 0), 0);
            const hasRunning = pConvs.some((c) => c.runState === 'RUN_STATE_RUNNING');
            projects.push({
              id: pid,
              name: name || '项目 ' + pid.slice(0, 6),
              convs: pConvs,
              totalCount: pConvs.length,
              lastUpdateMs,
              hasRunning,
              nativeOrder: idx++
            });
          }
        }

        if (namesDirty) scheduleProjectNamesSave();
        return projects;
      }

      function sortProjects(list) {
        return list.slice().sort((a, b) => {
          if (a.hasRunning !== b.hasRunning) return a.hasRunning ? -1 : 1;
          if ((b.lastUpdateMs || 0) !== (a.lastUpdateMs || 0)) {
            return (b.lastUpdateMs || 0) - (a.lastUpdateMs || 0);
          }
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
        poConfig = normalizeLocalConfig(nextCfg);
        applyHostMode();
        renderOrganizer();
      };

      function persistConfig() {
        localConfigVersion += 1;
        poConfig = normalizeLocalConfig(poConfig);
        void callBinding('__agSaveProjectOrganizerConfig', { projectOrganizer: poConfig });
      }

      function scheduleProjectNamesSave() {
        if (saveNamesTimer) clearTimeout(saveNamesTimer);
        saveNamesTimer = setTimeout(() => {
          saveNamesTimer = null;
          if (!disposed) persistConfig();
        }, 1200);
      }

      async function fetchOrganizerData(force = false) {
        if (disposed || isRefreshing) return;
        const reqVer = localConfigVersion;
        isRefreshing = true;
        updateRefreshButtonSpin();
        try {
          const res = await callBinding('__agGetProjectOrganizerData', { force: Boolean(force) }, 8000);
          if (disposed) return;
          if (res && res.ok) {
            lsAvailable = Boolean(res.lsAvailable);
            if (Array.isArray(res.conversations)) {
              conversations = res.conversations;
            }
            if (
              res.config &&
              typeof res.config === 'object' &&
              reqVer === localConfigVersion &&
              !creatingCategory &&
              !renamingCatId
            ) {
              const mergedNames = Object.assign({}, res.config.projectNames || {}, poConfig.projectNames || {});
              poConfig = normalizeLocalConfig(Object.assign({}, res.config, { projectNames: mergedNames }));
              applyHostMode();
            }
          }
        } finally {
          isRefreshing = false;
          if (!disposed) {
            updateRefreshButtonSpin();
            renderOrganizer();
          }
        }
      }

      function updateRefreshButtonSpin() {
        const btn = document.getElementById('ag-po-refresh-btn');
        if (btn) btn.classList.toggle('is-spinning', isRefreshing);
      }

      function closeMenu() {
        const el = document.getElementById('ag-po-menu');
        if (el) el.remove();
        if (openMenu && openMenu.rowEl) {
          openMenu.rowEl.removeAttribute('data-menu-open');
        }
        openMenu = null;
      }

      function createCategory(rawName, assignPid = '') {
        const name = String(rawName || '').trim().slice(0, 48);
        if (!name) return false;
        const existing = poConfig.categories.find((c) => c.name.toLowerCase() === name.toLowerCase());
        let targetId;
        if (existing) {
          targetId = existing.id;
          existing.collapsed = false;
        } else {
          targetId = 'cat_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
          poConfig.categories.push({ id: targetId, name, collapsed: false });
        }
        if (assignPid && VALID_ID_RE.test(assignPid)) {
          poConfig.projectCategory[assignPid] = targetId;
          poConfig.hibernatedProjectIds = poConfig.hibernatedProjectIds.filter((id) => id !== assignPid);
        }
        poConfig.viewMode = 'categories';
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
        const idx = poConfig.categories.findIndex((c) => c.id === catId);
        if (idx < 0) return;
        const nextIdx = idx + delta;
        if (nextIdx < 0 || nextIdx >= poConfig.categories.length) return;
        const [item] = poConfig.categories.splice(idx, 1);
        poConfig.categories.splice(nextIdx, 0, item);
        persistConfig();
        renderOrganizer();
      }

      function deleteCategory(catId) {
        poConfig.categories = poConfig.categories.filter((c) => c.id !== catId);
        for (const [pid, cid] of Object.entries(poConfig.projectCategory)) {
          if (cid === catId) delete poConfig.projectCategory[pid];
        }
        persistConfig();
        renderOrganizer();
      }

      function assignProjectToCategory(projectId, catId) {
        if (!projectId) return;
        if (catId) {
          poConfig.projectCategory[projectId] = catId;
          const cat = poConfig.categories.find((c) => c.id === catId);
          if (cat) cat.collapsed = false;
        } else {
          delete poConfig.projectCategory[projectId];
          poConfig.uncategorizedCollapsed = false;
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
        if (catId) {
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
        poConfig.viewMode = mode;
        applyHostMode();
        persistConfig();
        renderOrganizer();
        if (mode !== 'native') {
          void fetchOrganizerData(false);
        }
      }

      function positionMenu(menuEl, anchorEl, fallbackRowEl) {
        let rect = anchorEl ? anchorEl.getBoundingClientRect() : null;
        if ((!rect || (rect.width === 0 && rect.height === 0)) && fallbackRowEl) {
          rect = fallbackRowEl.getBoundingClientRect();
        }
        if (!rect) rect = { left: 8, right: 200, top: 8, bottom: 32 };
        const vw = window.innerWidth || 1200;
        const vh = window.innerHeight || 800;
        menuEl.style.left = '0px';
        menuEl.style.top = '0px';
        const mw = menuEl.offsetWidth || 190;
        const mh = menuEl.offsetHeight || 160;
        let left = Math.min(rect.right - mw, vw - mw - 8);
        if (left < 8) left = Math.max(8, rect.left);
        let top = rect.bottom + 4;
        if (top + mh > vh - 8) {
          top = Math.max(8, rect.top - mh - 4);
        }
        menuEl.style.left = Math.round(left) + 'px';
        menuEl.style.top = Math.round(top) + 'px';
      }

      function openProjectMenu(projectId, anchorEl, rowEl) {
        if (openMenu && openMenu.type === 'project' && openMenu.id === projectId) {
          closeMenu();
          return;
        }
        closeMenu();
        const curCatId = poConfig.projectCategory[projectId] || '';
        const isHib = poConfig.hibernatedProjectIds.includes(projectId);
        const menu = document.createElement('div');
        menu.id = 'ag-po-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('data-ag-i18n-ignore', '1');

        const checkSvg =
          '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5L6.5 11.5L12.5 4.5"/></svg>';
        const plusSvg =
          '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>';
        const sleepSvg =
          '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12.5 9.8A5.2 5.2 0 1 1 6.2 3.5a4.1 4.1 0 0 0 6.3 6.3z"/></svg>';
        const restoreSvg =
          '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8a5 5 0 1 1 1.5 3.6M3 4.5V8h3.5"/></svg>';

        let html = '<div class="ag-po-menu-sec">移至分类</div>';
        for (let i = 0; i < poConfig.categories.length; i++) {
          const cat = poConfig.categories[i];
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
          if (act === 'assign') {
            assignProjectToCategory(projectId, btn.getAttribute('data-cat-id') || '');
          } else if (act === 'unassign') {
            assignProjectToCategory(projectId, '');
          } else if (act === 'new-cat-assign') {
            creatingCategory = true;
            createAssignProjectId = projectId;
            renamingCatId = '';
            poConfig.viewMode = 'categories';
            applyHostMode();
            renderOrganizer();
            focusInlineInput('ag-po-create-input');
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
        if (openMenu && openMenu.type === 'category' && openMenu.id === catId) {
          closeMenu();
          return;
        }
        closeMenu();
        const idx = poConfig.categories.findIndex((c) => c.id === catId);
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
        if (idx < poConfig.categories.length - 1) {
          html +=
            '<button type="button" class="ag-po-menu-item" data-act="down">' +
            '<span class="ag-po-menu-label">下移</span>' +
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
          if (act === 'rename') {
            renamingCatId = catId;
            creatingCategory = false;
            createAssignProjectId = '';
            renderOrganizer();
            focusInlineInput('ag-po-rename-input', true);
          } else if (act === 'up') {
            moveCategory(catId, -1);
          } else if (act === 'down') {
            moveCategory(catId, 1);
          } else if (act === 'delete') {
            deleteCategory(catId);
          }
        });

        if (rowEl) rowEl.setAttribute('data-menu-open', '1');
        document.body.appendChild(menu);
        positionMenu(menu, anchorEl, rowEl);
        openMenu = { type: 'category', id: catId, anchorEl, rowEl };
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
      const SVG_CAT_FOLDER =
        '<svg class="ag-po-cat-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.7l1.3 1.5h5A1.5 1.5 0 0 1 14 6v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V4.5z"/></svg>';
      const SVG_PROJ_FOLDER =
        '<svg class="ag-po-proj-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.2 4.6A1.4 1.4 0 0 1 3.6 3.2h2.5l1.2 1.3h5.1a1.4 1.4 0 0 1 1.4 1.4v5.7a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4V4.6z"/></svg>';
      const SVG_PLUS =
        '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg>';
      const SVG_MORE =
        '<svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/></svg>';
      const SVG_REFRESH =
        '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.67M13.5 2.5v2.8h-2.8"/></svg>';

      function renderProjectNode(proj, { isHibernated = false, origCatName = '', activeConvId = '' } = {}) {
        const expanded = poConfig.expandedProjectIds.includes(proj.id);
        const containsActive = Boolean(activeConvId && (proj.convs || []).some((c) => c.id === activeConvId));
        const rel = proj.hasRunning ? '运行中' : formatRelTime(proj.lastUpdateMs);
        const chevHtml = SVG_CHEV.replace('class="ag-po-chev"', 'class="ag-po-chev" data-open="' + (expanded ? '1' : '0') + '"');
        const subText = isHibernated && origCatName ? '原属：' + origCatName : '';

        let html =
          '<div class="ag-po-proj" data-project-id="' +
          escHtml(proj.id) +
          '">' +
          '<div class="ag-po-proj-head" data-proj-toggle="' +
          escHtml(proj.id) +
          '"' +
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
          (proj.hasRunning ? '<span class="ag-po-dot" data-state="running"></span>' : '') +
          '<span>' +
          escHtml(rel || (proj.totalCount ? proj.totalCount + ' 条' : '')) +
          '</span>' +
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
          '" title="归类 / 休眠">' +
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
              const isAct = activeConvId && c.id === activeConvId;
              const dotState =
                c.runState === 'RUN_STATE_RUNNING' ? 'running' : c.pinned ? 'pinned' : 'idle';
              const cTime = c.runState === 'RUN_STATE_RUNNING' ? '进行中' : formatRelTime(c.updateTimeMs);
              html +=
                '<a class="ag-po-conv" href="/c/' +
                escHtml(c.id) +
                '" data-conv-id="' +
                escHtml(c.id) +
                '" data-active="' +
                (isAct ? '1' : '0') +
                '" title="' +
                escHtml(c.title) +
                '">' +
                '<span class="ag-po-dot" data-state="' +
                dotState +
                '"></span>' +
                '<span class="ag-po-conv-title">' +
                escHtml(c.title) +
                '</span>' +
                (cTime ? '<span class="ag-po-conv-time">' + escHtml(cTime) + '</span>' : '') +
                '</a>';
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

      function renderToolbar(hibCount) {
        const bar = document.getElementById('ag-project-organizer-bar');
        if (!bar) return;
        const mode = poConfig.viewMode;
        bar.innerHTML =
          '<div class="ag-po-tabs" role="tablist">' +
          '<button type="button" class="ag-po-tab" role="tab" data-po-tab="categories" data-active="' +
          (mode === 'categories' ? '1' : '0') +
          '">分类</button>' +
          '<button type="button" class="ag-po-tab" role="tab" data-po-tab="hibernated" data-active="' +
          (mode === 'hibernated' ? '1' : '0') +
          '"><span>休眠</span>' +
          (hibCount > 0 ? '<span class="ag-po-tab-badge">' + hibCount + '</span>' : '') +
          '</button>' +
          '<button type="button" class="ag-po-tab" role="tab" data-po-tab="native" data-active="' +
          (mode === 'native' ? '1' : '0') +
          '">原生</button>' +
          '</div>' +
          '<div class="ag-po-bar-actions">' +
          '<button type="button" id="ag-po-add-cat-btn" class="ag-po-icon-btn" title="新建项目分类">' +
          SVG_PLUS +
          '</button>' +
          '<button type="button" id="ag-po-refresh-btn" class="ag-po-icon-btn' +
          (isRefreshing ? ' is-spinning' : '') +
          '" title="刷新项目与会话时间">' +
          SVG_REFRESH +
          '</button>' +
          '</div>';
      }

      function renderOrganizer() {
        if (disposed) return;
        const body = document.getElementById('ag-project-organizer-body');
        const bar = document.getElementById('ag-project-organizer-bar');
        if (!body || !bar) return;

        const catalog = buildProjectCatalog();
        const hibSet = new Set(poConfig.hibernatedProjectIds);
        const activeProjects = [];
        const hibernatedProjects = [];
        for (let i = 0; i < catalog.length; i++) {
          const p = catalog[i];
          if (hibSet.has(p.id)) {
            hibernatedProjects.push(p);
          } else {
            activeProjects.push(p);
          }
        }

        renderToolbar(hibernatedProjects.length);
        if (poConfig.viewMode === 'native') return;

        const prevScroll = body.scrollTop || 0;
        const activeConvId = getActiveConversationId();
        const catNameById = new Map(poConfig.categories.map((c) => [c.id, c.name]));

        let html = '';

        if (creatingCategory) {
          const assignName =
            createAssignProjectId && poConfig.projectNames[createAssignProjectId]
              ? '（移入「' + poConfig.projectNames[createAssignProjectId] + '」）'
              : '';
          html +=
            '<form class="ag-po-inline-form" id="ag-po-create-form">' +
            '<input type="text" id="ag-po-create-input" class="ag-po-inline-input" maxlength="48" autocomplete="off" spellcheck="false" placeholder="' +
            escHtml('输入分类名' + assignName + '…') +
            '" />' +
            '<button type="submit" class="ag-po-inline-ok">创建</button>' +
            '<button type="button" class="ag-po-inline-cancel" data-po-cancel-create="1">取消</button>' +
            '</form>';
        }

        if (poConfig.viewMode === 'categories') {
          if (poConfig.categories.length === 0 && hibernatedProjects.length === 0 && !creatingCategory) {
            html +=
              '<div class="ag-po-tip">点击右上角 <strong>+</strong> 新建分类，悬停项目点 <strong>···</strong> 可归类或休眠（保留全部历史对话）。</div>';
          }

          const byCat = new Map();
          for (let i = 0; i < poConfig.categories.length; i++) {
            byCat.set(poConfig.categories[i].id, []);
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

          // Render each user category
          for (let i = 0; i < poConfig.categories.length; i++) {
            const cat = poConfig.categories[i];
            const items = sortProjects(byCat.get(cat.id) || []);
            const isOpen = !cat.collapsed;
            const chevHtml = SVG_CHEV.replace('class="ag-po-chev"', 'class="ag-po-chev" data-open="' + (isOpen ? '1' : '0') + '"');

            html += '<div class="ag-po-cat" data-cat-id="' + escHtml(cat.id) + '">';
            if (renamingCatId === cat.id) {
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
                '">' +
                chevHtml +
                SVG_CAT_FOLDER +
                '<span class="ag-po-cat-name" title="' +
                escHtml(cat.name) +
                '">' +
                escHtml(cat.name) +
                '</span>' +
                '<span class="ag-po-cat-count" data-hide-on-hover="1">' +
                items.length +
                '</span>' +
                '<span class="ag-po-cat-actions">' +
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
                html += '<div class="ag-po-cat-empty">暂无项目（点项目右侧 ··· 移入）</div>';
              } else {
                for (let j = 0; j < items.length; j++) {
                  html += renderProjectNode(items[j], { activeConvId });
                }
              }
              html += '</div>';
            }
            html += '</div>';
          }

          // Render Uncategorized section
          if (uncat.length > 0 || poConfig.categories.length === 0) {
            const sortedUncat = sortProjects(uncat);
            const isOpen = !poConfig.uncategorizedCollapsed;
            const chevHtml = SVG_CHEV.replace('class="ag-po-chev"', 'class="ag-po-chev" data-open="' + (isOpen ? '1' : '0') + '"');
            html +=
              '<div class="ag-po-cat" data-uncat="1">' +
              '<div class="ag-po-cat-head" data-cat-toggle="__uncat__">' +
              chevHtml +
              '<span class="ag-po-cat-name">未分类</span>' +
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
        } else if (poConfig.viewMode === 'hibernated') {
          const sortedHib = sortProjects(hibernatedProjects);
          if (sortedHib.length === 0) {
            html +=
              '<div class="ag-po-empty">' +
              '<div class="ag-po-empty-title">暂无休眠项目</div>' +
              '<div class="ag-po-empty-desc">在「分类」视图点项目右侧 <strong>···</strong> 选择休眠即可暂存这里，不删项目也不删历史对话，随时恢复。</div>' +
              '</div>';
          } else {
            for (let i = 0; i < sortedHib.length; i++) {
              const p = sortedHib[i];
              const origCatId = poConfig.projectCategory[p.id];
              const origCatName = origCatId ? catNameById.get(origCatId) || '' : '';
              html += renderProjectNode(p, { isHibernated: true, origCatName, activeConvId });
            }
          }
        }

        body.innerHTML = html;
        body.scrollTop = prevScroll;
      }

      function applyHostMode() {
        const list = document.querySelector('[data-testid="conversation-list-sidebar"]');
        const host = list && list.parentElement;
        if (!host) return;
        host.setAttribute('data-ag-po-host', '1');
        host.setAttribute('data-ag-po-mode', poConfig.viewMode);
      }

      function attachListenersToBar(bar) {
        bar.addEventListener('click', (ev) => {
          const tabBtn = ev.target && ev.target.closest ? ev.target.closest('[data-po-tab]') : null;
          if (tabBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            setViewMode(tabBtn.getAttribute('data-po-tab'));
            return;
          }
          const addBtn = ev.target && ev.target.closest ? ev.target.closest('#ag-po-add-cat-btn') : null;
          if (addBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            closeMenu();
            creatingCategory = true;
            createAssignProjectId = '';
            renamingCatId = '';
            if (poConfig.viewMode !== 'categories') {
              poConfig.viewMode = 'categories';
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

      function attachListenersToBody(body) {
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
            createCategory(val, assignPid);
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
            renameCategory(catId, inp ? inp.value : '');
            renderOrganizer();
          }
        });

        body.addEventListener('keydown', (ev) => {
          if (ev.key === 'Escape') {
            if (creatingCategory || renamingCatId) {
              ev.preventDefault();
              ev.stopPropagation();
              creatingCategory = false;
              createAssignProjectId = '';
              renamingCatId = '';
              renderOrganizer();
            }
          }
        });

        body.addEventListener('click', (ev) => {
          const target = ev.target;
          if (!target || !target.closest) return;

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

          const restoreBtn = target.closest('[data-proj-restore]');
          if (restoreBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            closeMenu();
            restoreProject(restoreBtn.getAttribute('data-proj-restore') || '');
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
            toggleProjectExpanded(projToggle.getAttribute('data-proj-toggle') || '');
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

        applyHostMode();
        if (freshlyMounted) {
          renderOrganizer();
          void fetchOrganizerData(false);
        }
        return true;
      }

      const onDocClick = (ev) => {
        if (!openMenu) return;
        const menu = document.getElementById('ag-po-menu');
        if (menu && menu.contains(ev.target)) return;
        if (openMenu.anchorEl && openMenu.anchorEl.contains(ev.target)) return;
        closeMenu();
      };

      const onDocKeydown = (ev) => {
        if (ev.key === 'Escape' && openMenu) {
          closeMenu();
        }
      };

      const onPopState = () => {
        if (disposed) return;
        lastPathname = window.location.pathname || '';
        renderOrganizer();
      };

      const onVisChange = () => {
        if (disposed || document.hidden) return;
        if (poConfig.viewMode !== 'native') {
          void fetchOrganizerData(false);
        }
      };

      document.addEventListener('click', onDocClick, true);
      document.addEventListener('keydown', onDocKeydown, true);
      window.addEventListener('popstate', onPopState);
      document.addEventListener('visibilitychange', onVisChange);

      ensureMounted();

      if (typeof MutationObserver === 'function') {
        mountObserver = new MutationObserver(() => {
          if (disposed || mountRaf) return;
          mountRaf = requestAnimationFrame(() => {
            mountRaf = 0;
            ensureMounted();
          });
        });
        try {
          mountObserver.observe(document.body, { childList: true, subtree: true });
        } catch {}
      }

      lastPathname = window.location.pathname || '';
      routeTimer = setInterval(() => {
        if (disposed) return;
        const cur = window.location.pathname || '';
        if (cur !== lastPathname) {
          lastPathname = cur;
          renderOrganizer();
          if (poConfig.viewMode !== 'native') {
            void fetchOrganizerData(false);
          }
        }
      }, 650);

      refreshTimer = setInterval(() => {
        if (disposed || document.hidden) return;
        if (poConfig.viewMode !== 'native' && document.getElementById('ag-project-organizer-body')) {
          void fetchOrganizerData(false);
        }
      }, REFRESH_INTERVAL_MS);

      if (Array.isArray(window.__ag_cleanup_fns)) {
        window.__ag_cleanup_fns.push(() => {
          disposed = true;
          closeMenu();
          if (mountObserver) {
            try { mountObserver.disconnect(); } catch {}
            mountObserver = null;
          }
          if (mountRaf) {
            try { cancelAnimationFrame(mountRaf); } catch {}
            mountRaf = 0;
          }
          if (refreshTimer) {
            clearInterval(refreshTimer);
            refreshTimer = null;
          }
          if (routeTimer) {
            clearInterval(routeTimer);
            routeTimer = null;
          }
          if (saveNamesTimer) {
            clearTimeout(saveNamesTimer);
            saveNamesTimer = null;
          }
          document.removeEventListener('click', onDocClick, true);
          document.removeEventListener('keydown', onDocKeydown, true);
          window.removeEventListener('popstate', onPopState);
          document.removeEventListener('visibilitychange', onVisChange);
          pendingReqs.clear();
          window.__ag_on_project_organizer_data = null;
          window.__ag_on_project_organizer_saved = null;
          window.__ag_on_project_organizer_sync = null;
          cleanupProjectOrganizerDom();
        });
      }
    })();
  }
