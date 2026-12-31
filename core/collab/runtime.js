((ctx, extId) => {
  'use strict';
  let alive = true, unsubscribe, observer, timer;
  let state = {status:'loading'}, capability, claimed = false, paused = false, busy = false;
  let assetRequest = 0;
  let tab = 0, changes, assets, openAsset = '', draft = '', selected = '', project = '', message = '';
  const events = new AbortController();
  const el = (tag,text,cls) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  const clean = value => typeof value === 'string' &&
    !/collab[-_ ]?key|device[-_ ]?secret|claim[-_ ]?token|pairing[-_ ]?code|bearer\s|(?:secret|token|password|api.key)\s*[:=]|(?:sk-|ghp_|github_pat_)\S+|[a-z0-9_+/=-]{28,}|(?:^|\D)\d{6}(?!\d)/i.test(value)
    ? value : '已隐藏';
  const currentConvId = () => {
    const m = /^\/c\/([^/?#]+)/.exec(String(window.location?.pathname || ''));
    return m ? decodeURIComponent(m[1]) : '';
  };
  const extractChatSummary = () => {
    try {
      const root = document.querySelector('main') || document.body;
      if (!root || typeof root.querySelectorAll !== 'function') return '';
      const blocks = Array.from(root.querySelectorAll('article, [data-testid*="message"], .prose, .markdown-body'))
        .filter(n => !drawer.contains(n) && (n.textContent || '').trim().length >= 8);
      const last = blocks[blocks.length - 1];
      if (!last) return '';
      const text = String(last.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 180);
      const safe = clean(text);
      return safe === '已隐藏' ? '' : safe;
    } catch { return ''; }
  };
  const fillComposer = async promptText => {
    const text = String(promptText || '').trim();
    if (!text) return false;
    let draftBlocked = false;
    try {
      const visible = selector => Array.from(document.querySelectorAll(selector)).filter(n => {
        if (drawer.contains(n) || n.disabled || n.readOnly || n.closest?.('[role="dialog"], aside, header, nav')) return false;
        if (typeof n.getBoundingClientRect !== 'function') return true;
        const rect = n.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      const editors = visible('[data-lexical-editor="true"]');
      const secondary = '[data-testid="side-question-tab-composer"], [data-testid="subagent-tab-composer"], [data-testid="subagent-conversation-pane"]';
      const lexical = editors.findLast(n => !n.closest?.(secondary)) || editors.at(-1);
      const target = lexical || visible('textarea, [contenteditable="true"], [role="textbox"]').at(-1);
      if (target) {
        const isTextarea = target.tagName === 'TEXTAREA' || target.tag === 'textarea';
        const compact = value => String(value ?? '').replace(/[\s\u200b-\u200d\ufeff]+/g,'');
        const current = () => compact(isTextarea ? target.value : target.textContent);
        if (current() === compact(text)) return true;
        if (current()) {
          draftBlocked = true;
        } else {
          target.focus?.();
          if (lexical) {
            const selection = window.getSelection?.();
            if (selection) {
              const range = document.createRange();
              range.selectNodeContents(target.querySelector('p') || target);
              range.collapse(false);
              selection.removeAllRanges();
              selection.addRange(range);
            }
            const attempts = [
              () => target.dispatchEvent(new InputEvent('beforeinput',{
                inputType:'insertText',data:text,bubbles:true,cancelable:true
              })),
              () => {
                const clipboardData = new DataTransfer();
                clipboardData.setData('text/plain',text);
                target.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
              },
              () => document.execCommand?.('insertText',false,text)
            ];
            for (const attempt of attempts) {
              const focused = document.activeElement;
              if (!alive || target.isConnected === false ||
                  (focused && focused !== target && !target.contains?.(focused))) break;
              try { attempt(); }
              catch { continue; } // 部分客户端不支持构造剪贴板事件。
              await new Promise(resolve => typeof requestAnimationFrame === 'function'
                ? requestAnimationFrame(resolve) : setTimeout(resolve,0));
              if (current()) {
                if (current() === compact(text)) return true;
                draftBlocked = true;
                break;
              }
            }
          } else if (isTextarea) {
            const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLTextAreaElement?.prototype || {}, 'value')?.set;
            if (setter) setter.call(target, text);
            else target.value = text;
            if (typeof target.dispatchEvent === 'function' && typeof Event === 'function') {
              target.dispatchEvent(new Event('input', { bubbles:true }));
            }
            if (String(target.value ?? '').trim() === text) return true;
          } else {
            let wrote = false;
            if (typeof document.execCommand === 'function') {
              try {
                document.execCommand('selectAll', false);
                wrote = Boolean(document.execCommand('insertText', false, text));
              } catch {}
            }
            if (!wrote) {
              target.textContent = text;
              if (typeof target.dispatchEvent === 'function' && typeof Event === 'function') {
                target.dispatchEvent(new Event('input', { bubbles:true }));
              }
            }
            if (String(target.textContent ?? '').trim().includes(text)) return true;
          }
        }
      }
    } catch {}
    try {
      if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(text);
        message = draftBlocked ? '对话框已有草稿，已复制问法到剪贴板，可按需粘贴。' : '已复制问法，粘贴到对话框即可发送。';
        return false;
      }
    } catch {}
    message = draftBlocked ? '对话框已有草稿，请先清空或直接发送这句问法。' : '请直接把这句问法发到聊天框即可。';
    return false;
  };
  const pill = el('button','协同','cc-pill notranslate');
  const drawer = el('section',null,'cc-drawer notranslate');
  const notice = el('div','','cc-notice');
  notice.setAttribute('role','status');
  for (const node of [pill,drawer]) node.setAttribute('data-ag-i18n-ignore','1');
  drawer.setAttribute('aria-label','公司协同');
  drawer.hidden = true;
  const call = async (name,body) => {
    if (!alive) throw Error();
    const result = await ctx.callExtension(extId,name,body);
    if (!alive || !result) throw Error();
    return result;
  };
  function dispose() {
    alive = false;
    clearTimeout(timer);
    events.abort();
    observer?.disconnect();
    drawer.remove();
    pill.remove();
    draft = '';
    try { unsubscribe?.(); } catch { /* 宿主可能已卸载 */ }
  }
  function guard(fn) {
    return async (...args) => {
      if (!alive) return;
      try { await fn(...args); }
      catch {
        if (alive) notice.textContent = '协同暂不可用，请稍后重试。';
      }
    };
  }
  function place() {
    const host = document.getElementById('ag-topbar-capsules');
    const bar = host?.parentElement ?? document.querySelector('[class*="@container/titlebar"]');
    const parent = bar ?? document.body;
    pill.classList.toggle('cc-floating',!bar);
    if (pill.parentElement !== parent || (host && host.nextElementSibling !== pill)) {
      if (host) host.after(pill);
      else parent.append(pill);
    }
  }
  function schedule() {
    clearTimeout(timer);
    if (alive && !paused && !busy && state.status === 'pending')
      timer = setTimeout(guard(() => run(check)),state.pairingPollIntervalMs ?? 10000);
  }
  function accept(data) {
    if (!alive || !data?.status) return;
    if (state.bound && data.bound === false) {
      changes = assets = capability = undefined;
      openAsset = selected = draft = project = '';
      tab = 0;
      if (!drawer.hidden) void guard(detect)();
    }
    const policyChanged = typeof data.collabSyncRules === 'boolean' && data.collabSyncRules !== state.collabSyncRules;
    state = {...state,...data};
    if (policyChanged) {
      assetRequest++;
      assets = undefined;
      openAsset = '';
      message = '';
      if (!drawer.hidden && tab === 3) void guard(async () => {
        await loadAssets();
        if (alive) render();
      })();
    }
    if (state.bound && tab === 1 && selected && data.tasks && !data.tasks.some(t => t.taskId === selected)) {
      selected = draft = '';
      message = '原任务已移出待办，请重新核对交单任务。';
    }
    if (state.status === 'ready' && !busy && !claimed && !paused) {
      void guard(() => run(claim))();
      return;
    }
    render();
    schedule();
  }
  async function run(action) {
    if (busy || !alive) return;
    busy = true;
    message = '';
    clearTimeout(timer);
    try {
      render();
      await action();
    } catch {
      paused = true;
      message = claimed && !state.bound ? '领钥结果未知，请联系管理员核对设备，勿重复领取。' : '操作结果未确认，请检查网络后核对。';
    } finally {
      busy = false;
      if (alive) { render(); schedule(); }
    }
  }
  async function detect() {
    const result = await call('detectKeystore');
    capability = result.ok && typeof result.tpmAvailable === 'boolean' ? result.tpmAvailable : null;
    render();
  }
  async function reload() {
    const data = await call('getState');
    if (!data.ok) throw Error();
    accept(data);
  }
  async function claim() {
    if (claimed) return;
    claimed = true;
    const result = await call('claimPairing');
    if (!result.ok) {
      paused = true;
      message = result.code === 'CHECK_FAILED' ? '已保存凭据，请恢复网络后刷新，勿重新领取。'
        : '领钥未确认，请联系管理员核对并停用失联设备后重新配对。';
      await reload();
      return;
    }
    accept(result);
    await refresh();
    await sync();
  }
  async function check() {
    const result = await call('pollPairing');
    if (!result.ok) {
      paused = true;
      message = result.status === 'claimed' ? '设备已领钥，请联系管理员停用原设备后重新配对。'
        : result.status === 'expired' ? '配对码已过期，请重新配对。'
        : result.status === 'revoked' ? '申请已作废，请重新配对。' : '查询失败，请检查网络后手动查询。';
      if (result.status) accept(result);
      return;
    }
    paused = false;
    accept(result);
    if (result.status === 'ready') await claim();
  }
  async function reset() {
    const result = await call('resetPairing');
    if (!result.ok) throw Error();
    claimed = paused = false;
    capability = undefined;
    accept(result);
    await detect();
  }
  async function refresh() {
    const data = await call('refreshData');
    if (data.ok) accept(data);
    else message = '待办刷新失败，请检查网络和授权。';
  }
  async function loadAssets() {
    const request = ++assetRequest;
    assets = undefined;
    const result = await call('listSharedAssets');
    if (!alive || !state.bound || request !== assetRequest) return;
    if (result.ok) {
      assets = result;
      if (result.previewOnly) state.rulesVersion = result.versionLabel;
    } else if (state.collabSyncRules === false) {
      message = '暂时无法预览队友端版本，请检查网络和授权。';
    } else message = '暂时无法读取已加载的规则与技能。';
  }
  async function sync() {
    const data = await call('syncRulesNow');
    await reload();
    message = !data.ok ? '同步失败，已保留原版。' : data.minimal
      ? '本机已设不下发，已同步安全护栏与交单入口' : '规则与技能已同步';
    if (tab === 3) await loadAssets();
  }
  function button(label,action,cls) {
    const b = el('button',label,cls);
    b.type = 'button';
    b.disabled = busy;
    b.onclick = guard(() => run(action));
    return b;
  }
  function pairing() {
    const status = state.status;
    if (status === 'loading') {
      drawer.append(button('重新连接',reload));
      return;
    }
    if (state.needsServerUrl) {
      const address = el('input');
      address.type = 'url';
      address.placeholder = '公司服务器地址';
      address.autocomplete = 'off';
      address.setAttribute('aria-label',address.placeholder);
      address.disabled = busy;
      drawer.append(el('label',address.placeholder),address,button('保存地址',async () => {
        const result = await call('setServerUrl',{serverUrl:address.value.trim()});
        if (!result.ok) {
          message = result.message;
          return;
        }
        accept(result);
        if (!state.bound) await detect();
      }));
      return;
    }
    const pending = ['pending','ready','stored'].includes(status);
    const tip = {pending:'申请已提交，等待管理员审批。',ready:'审批通过，正在安全领钥。',stored:'凭据已保存，请重启以清理临时状态。',
      revoked:'协同已停用，请核对固定 IP 和授权。',expired:'申请已过期，请重新配对。',claimed:'已领钥但本机缺少凭据，请联系管理员停用原设备。'};
    if (tip[status] && !(paused && status === 'ready')) drawer.append(el('p',tip[status]));
    if (pending) {
      if (!claimed && status === 'pending') drawer.append(button('查询审批',check));
      if (status !== 'stored') drawer.append(button('重新配对',reset));
      return;
    }
    if (status !== 'open' || paused) drawer.append(button('重新配对',reset));
    const code = el('input');
    Object.assign(code,{type:'password',inputMode:'numeric',maxLength:6,autocomplete:'off',placeholder:'6 位一次性配对码'});
    code.setAttribute('aria-label',code.placeholder);
    code.disabled = busy || capability == null;
    drawer.append(code);
    const consent = el('input');
    consent.type = 'checkbox';
    if (capability === false) {
      const label = el('label',null,'cc-warning');
      label.append(consent,el('span','已知晓本机无可用安全芯片，同意降级为 Win11 本机加密锁并提交管理员审批核对'));
      drawer.append(label);
    } else if (capability === null) drawer.append(button('重新检测安全芯片',detect));
    else if (capability === undefined) drawer.append(el('p','正在检测本机密钥库…'));
    const valid = () => !busy && capability != null && (capability || consent.checked) && /^\d{6}$/.test(code.value);
    const submit = el('button','提交申请','cc-primary');
    submit.disabled = true;
    code.oninput = consent.onchange = guard(() => { submit.disabled = !valid(); });
    submit.onclick = guard(() => {
      if (!valid()) return;
      const payload = {pairingCode:code.value,explicitFallbackConsent:capability === false && consent.checked};
      code.value = '';
      return run(async () => {
        if (state.status !== 'open') {
          const cleared = await call('resetPairing');
          if (!cleared.ok) throw Error();
          accept(cleared);
        }
        claimed = paused = false;
        const data = await call('applyPairing',payload);
        if (data.ok) accept(data);
        else {
          message = '申请未成功，请核对网络、短码和审批记录，勿连续尝试。';
          await detect();
        }
      });
    });
    drawer.append(submit);
  }
  async function openTask(taskId) {
    if (state.needsProject && !project) { message = '请先填写项目 ID。'; return; }
    const result = await call('startTask',project ? {taskId,projectId:project} : {taskId});
    if (result.conversationId) {
      if (await ctx.navigateToConversation(result.conversationId) !== false) close();
      else message = '对话已创建，切换失败，请从对话列表打开。';
    } else message = '开工失败，请检查项目和授权。';
  }
  function bound() {
    const tabs = el('nav');
    ['待办','交单验收','最近改动','规则技能'].forEach((name,i) => {
      const b = button(name,async () => {
        tab = i;
        if (i !== 3) openAsset = '';
        if (i === 2) {
          changes = undefined;
          const result = await call('listRecentChanges');
          if (result.ok && state.bound) changes = result.changes;
          else message = '暂时无法读取改动记录。';
        } else if (i === 3) {
          await loadAssets();
        }
      });
      b.setAttribute('aria-pressed',String(tab === i));
      tabs.append(b);
    });
    drawer.append(tabs);
    const list = el('div',null,'cc-list');
    const tasks = state.tasks ?? [];
    if (tab === 3) {
      if (state.collabSyncRules === false || assets?.previewOnly)
        list.append(el('div','本机已设不下发，仅预览队友端生效内容','cc-preview-banner'));
      if (!assets) {
        list.append(el('p',busy ? '读取中…' : '暂未读取到共享规则与技能'));
      } else {
        const preview = state.collabSyncRules === false || assets.previewOnly;
        const statusText = preview
          ? '队友端版本 ' + assets.versionLabel + ' · ' + assets.rulesCount + ' 份规则 · ' + assets.skillsCount + ' 套技能' +
            (assets.hooksReady ? ' · 本机安全护栏已启用' : ' · 本机安全护栏未就绪') +
            (assets.handoffReady ? ' · 本机交单入口已就绪' : ' · 本机交单入口待同步')
          : assets.installed
          ? '已生效 · 版本 ' + assets.versionLabel + ' · ' + assets.rulesCount + ' 份规则 · ' + assets.skillsCount + ' 套技能' + (assets.hooksReady ? ' · 安全护栏已启用' : '')
          : '本机暂未加载共享规则与技能，请点击下方「立即同步」';
        const statusCard = el('div',statusText,'cc-status');
        list.append(statusCard);
        const skillItems = (assets.items || []).filter(i => i.kind === 'skill');
        const ruleItems = (assets.items || []).filter(i => i.kind === 'rule');
        if (skillItems.length) {
          list.append(el('small',preview ? '共享技能（队友端生效 · 只读预览）' : '共享技能（点常用问法直接填入对话框）','cc-group-title'));
          for (const item of skillItems) {
            const expanded = openAsset === item.path;
            const card = el('article',null,'cc-asset');
            const head = el('div',null,'cc-row');
            const tag = !item.isMain ? '清单 · ' : '';
            head.append(el('strong',tag + item.title),button(expanded ? '收起' : '完整说明',async () => {
              openAsset = expanded ? '' : item.path;
            }));
            card.append(head);
            if (item.isMain && item.summary) card.append(el('div',item.summary,'cc-summary'));
            if (item.isMain && Array.isArray(item.examples) && item.examples.length) {
              const exBox = el('div',null,'cc-examples');
              for (const q of item.examples) {
                if (preview) {
                  exBox.append(el('span',q));
                  continue;
                }
                exBox.append(button(q,async () => {
                  const filled = await fillComposer(q);
                  if (filled) close();
                },'cc-example-btn'));
              }
              card.append(exBox);
            }
            if (item.isMain && item.caution) card.append(el('small','注意：' + item.caution,'cc-caution'));
            if (expanded) card.append(el('pre',item.content || '（空内容）','cc-doc'));
            list.append(card);
          }
        }
        if (ruleItems.length) {
          list.append(el('small',preview ? '共享规则（队友端全局生效 · 本机未加载）' : '共享规则（全局自动生效）','cc-group-title'));
          for (const item of ruleItems) {
            const expanded = openAsset === item.path;
            const card = el('article',null,'cc-asset');
            const head = el('div',null,'cc-row');
            head.append(el('strong',item.title),button(expanded ? '收起' : '查看',async () => {
              openAsset = expanded ? '' : item.path;
            }));
            card.append(head);
            if (expanded) card.append(el('pre',item.content || '（空内容）','cc-doc'));
            list.append(card);
          }
        }
      }
    } else if (tab === 2) {
      if (!changes?.length) list.append(el('p',busy ? '读取中…' : '暂无改动记录'));
      for (const item of changes ?? []) {
        const row = el('article');
        row.append(el('small',clean(item.time)+' · '+clean(item.actor)),el('strong',clean(item.title)),
          el('span',clean(item.before)+' → '+clean(item.after)));
        list.append(row);
      }
    } else if (tab === 0) {
      if (!tasks.length) list.append(el('p','暂无待办'));
      else {
        if (state.needsProject) {
          const input = el('input');
          input.placeholder = '请填写项目 ID';
          input.value = project;
          input.oninput = guard(() => { project = input.value.trim(); });
          list.append(input);
        }
        for (const task of tasks) {
          const row = el('article',null,'cc-row');
          row.append(el('span',clean(task.title)),button('开工',() => openTask(task.taskId)));
          list.append(row);
        }
      }
    } else {
      const reviews = Array.isArray(state.reviewTasks) ? state.reviewTasks : [];
      if (state.memberCode === 'boss' && reviews.length) {
        for (const item of reviews) {
          const card = el('article');
          card.append(el('strong',clean(item.title)),
            el('small','主责 '+clean(item.ownerCode)+' · 待验收'),
            el('span',clean(item.handoffSummary || '已交单，无附加小结')));
          const bar = el('div',null,'cc-row');
          if (item.conversationId) {
            bar.append(button('看对话',async () => {
              if (await ctx.navigateToConversation(item.conversationId) !== false) close();
            }));
          }
          bar.append(button('验收归档',async () => {
            const res = await call('acceptTask',{taskId:item.taskId});
            message = res.ok ? '已验收归档。' : '归档失败，请核对账本。';
            await refresh();
          },'cc-primary'));
          card.append(bar);
          list.append(card);
        }
      }
      if (!tasks.length) {
        if (!(state.memberCode === 'boss' && reviews.length)) list.append(el('p','暂无待交单或待验收任务'));
      } else {
        const matchedId = (state.convToTask || {})[currentConvId()] || '';
        if (matchedId && tasks.some(t => t.taskId === matchedId) && !selected) {
          selected = matchedId;
          if (!draft) draft = extractChatSummary();
        }
        const select = el('select'), area = el('textarea');
        select.setAttribute('aria-label','交单任务');
        for (const task of tasks) select.append(el('option',clean(task.title)));
        select.selectedIndex = Math.max(0,tasks.findIndex(t => t.taskId === selected));
        selected = tasks[select.selectedIndex].taskId;
        area.rows = 3;
        area.placeholder = '可点下方抓取当前对话结论，或在聊天里直接回“确认交单”';
        area.value = draft;
        select.onchange = guard(() => {
          selected = tasks[select.selectedIndex].taskId;
          draft = area.value = '';
        });
        area.oninput = guard(() => { draft = area.value; });
        const actions = el('div',null,'cc-row');
        actions.append(button('抓对话结论',async () => {
          const pulled = extractChatSummary();
          if (pulled) { draft = area.value = pulled; message = '已抓取当前对话结论，确认无误直接点交单。'; }
          else message = '未从当前页面抓到可用结论，可直接简写两句。';
        }),button('确认交单',async () => {
          if (!draft.trim()) { message = '请填写完工小结。'; return; }
          const result = await call('submitHandoff',{taskId:selected,summary:draft.trim()});
          if (!result.ok) { message = '交单未确认，请先核对账本，勿重复提交。'; return; }
          selected = draft = '';
          message = '已交单，待验收。';
          await refresh();
        },'cc-primary'));
        list.append(select,area,actions,el('small','提示：干完活直接在聊天里回“确认交单”即可由 AI 自动回传'));
      }
    }
    drawer.append(list);
    const footer = el('footer');
    const verBtn = button((state.collabSyncRules === false ? '仅预览 ' : '规则 ')+clean(state.rulesVersion ?? '待同步'),async () => {
      tab = 3;
      await loadAssets();
    },'cc-link');
    footer.append(el('span',clean(state.memberCode)),verBtn,
      button('立即同步',sync),el('span',state.egoWriteMode === 'confirm' ? '逐次确认中' : '只读保护中'));
    drawer.append(footer);
  }
  function close() {
    drawer.hidden = true;
    drawer.replaceChildren();
    pill.setAttribute('aria-expanded','false');
  }
  function render() {
    if (!alive) return;
    const revoked = state.status === 'revoked';
    pill.textContent = revoked ? '协同停用' : '协同';
    if (!state.bound || state.todoCount > 0) {
      const count = state.bound && Number.isSafeInteger(state.todoCount) ? String(state.todoCount) : '';
      pill.append(el('span',count,revoked || count ? 'cc-dot cc-red' : 'cc-dot'));
    }
    if (drawer.hidden) return;
    const focused = document.activeElement;
    const editing = !busy && drawer.contains(focused) && ['TEXTAREA','INPUT'].includes(focused.tagName)
      && !['checkbox','password'].includes(focused.type);
    drawer.classList.toggle('cc-drawer-wide', tab === 3 && Boolean(openAsset));
    drawer.replaceChildren();
    const header = el('header');
    const exit = el('button','关闭');
    exit.onclick = guard(close);
    header.append(el('strong','公司协同'),exit);
    drawer.append(header);
    notice.textContent = message;
    drawer.append(notice);
    if (state.bound) bound();
    else pairing();
    if (editing) {
      const next = drawer.querySelector(focused.tagName);
      if (next && next.type === focused.type) {
        next.focus();
        next.setSelectionRange(focused.selectionStart,focused.selectionEnd);
      }
    }
  }
  try {
    ctx.onCleanup(dispose);
    document.body.append(drawer);
    place();
    observer = new MutationObserver(guard(place));
    observer.observe(document.body,{childList:true,subtree:true});
    pill.onclick = guard(async () => {
      if (!drawer.hidden) return close();
      drawer.hidden = false;
      pill.setAttribute('aria-expanded','true');
      render();
      if (!state.needsServerUrl && !state.bound && capability == null) await detect();
    });
    document.addEventListener('keydown',guard(e => { if (e.key === 'Escape') close(); }),{signal:events.signal});
    document.addEventListener('pointerdown',guard(e => {
      if (!drawer.hidden && !drawer.contains(e.target) && !pill.contains(e.target)) close();
    }),{signal:events.signal});
    unsubscribe = ctx.onExtensionEvent(extId,guard((name,data) => {
      if (name === 'state') accept(data);
    }));
    render();
    void guard(reload)();
  } catch { dispose(); }
})(ctx ?? window.__AG_CODEX_CTX__,extId);
