import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readCollabSyncRules, defaultUserDir, loadConfig, saveServerUrl } from './lib/config.mjs';
import { createCollabClient } from './lib/collab-client.mjs';
import { sanitizeError } from './lib/hw-keystore.mjs';
import { syncRules, installedVersion, listInstalledAssets, previewRemoteAssets } from './lib/rules-sync.mjs';

const proGuardPath = new URL('../daemon/pro-routing-guard.mjs', import.meta.url);
const proGuardMod = fs.existsSync(fileURLToPath(proGuardPath))
  ? await import(proGuardPath.href).catch(() => null)
  : null;
const PRO_ROUTING_GUARD_MODEL = proGuardMod?.PRO_ROUTING_GUARD_MODEL ?? 'gemini-4-neon-high';
const PRO_ROUTING_GUARD_DEFAULT_ENABLED = proGuardMod?.PRO_ROUTING_GUARD_DEFAULT_ENABLED ?? true;

const fail = message => ({ ok:false,message });

export function createExtension(hostCtx, { keystore = hostCtx.keystore, pluginsDir, extDir = hostCtx.extDir, userDir = hostCtx.userDir ?? defaultUserDir } = {}) {
  const config = loadConfig(userDir);
  const timers = [];
  let rulesVersion = null, previewCache;
  let syncRulesEnabled = readCollabSyncRules(userDir);
  let tasks = [], reviewTasks = [], convToTask = {}, rulesError = false, active = false;
  // 列表可能先于宿主通知读到新偏好，只有成功换版后才确认磁盘模式。
  let appliedSyncRules = syncRulesEnabled;
  const policyAction = Symbol('policy');
  let queue = Promise.resolve();
  let client;
  async function connect(serverUrl) {
    const next = createCollabClient({ serverUrl, keystore, onRevoked });
    await next.restore();
    return next;
  }
  function onRevoked() {
    tasks = [];
    reviewTasks = [];
    convToTask = {};
    publish();
  }
  function releaseLabel(id) {
    const match = /^\d{4}(\d\d)(\d\d)T\d{6}Z-([a-f0-9]{8})$/.exec(id);
    return match ? match[1]+'/'+match[2]+' · '+match[3].slice(0,5) : client.safeText(id);
  }
  function state() {
    if (!client) return { collabSyncRules:syncRulesEnabled, status:'unconfigured', needsServerUrl:true, bound:false };
    const info = client.state();
    return { ...info, collabSyncRules:syncRulesEnabled, needsServerUrl:false, rulesError, rulesVersion, needsProject:!config.defaultProjectId,
      egoWriteMode:config.egoWriteMode === 'confirm' ? 'confirm' : 'readonly',
      pairingPollIntervalMs:config.pairingPollIntervalMs, tasks:structuredClone(tasks),
      reviewTasks:structuredClone(reviewTasks), convToTask:{ ...convToTask },
      todoCount:tasks.length };
  }
  function publish() {
    if (active) hostCtx.broadcast?.('state',state());
  }
  function taskView(row) {
    if (!/^[\w-]{1,48}$/.test(row.task_id)) throw new Error(sanitizeError());
    return { taskId:client.safeText(row.task_id),title:client.safeText(row.title),
      status:client.safeText(row.status),ownerCode:client.safeText(row.owner_code) };
  }
  function snapshot(value) {
    if (value == null) return '未记录';
    if (typeof value === 'string') return value.trim() ? client.safeText(value).slice(0,100) : '未记录';
    const items = Object.entries(value).filter(([key,v]) =>
      !/key|secret|token|password|pairing|credential|密码|密钥|令牌/i.test(key) &&
      ['string','number','boolean'].includes(typeof v));
    return items.length ? client.safeText(items.map(([k,v]) => k+' '+v).join('，')).slice(0,100) : '未记录';
  }
  function changeView(row) {
    return { title:client.safeText(row.title), actor:client.safeText(row.created_by ?? row.owner_code),
      time:row.created_at ? new Date(row.created_at).toLocaleString('zh-CN') : '时间未记录',
      before:snapshot(row.before_snapshot),after:snapshot(row.after_snapshot) };
  }
  async function refresh() {
    const member = client.state().memberCode;
    const rows = await client.listTasks({entry_kind:'task',owner_code:member});
    tasks = rows.filter(row => config.todoStatuses.includes(row.status)).map(taskView);
    if (member === 'boss') {
      const doneRows = await client.listTasks({entry_kind:'task',status:config.handoffStatus,limit:20});
      const reviews = [];
      for (const row of doneRows) {
        const item = { ...taskView(row), handoffSummary: '', conversationId: '' };
        try {
          const detail = await client.getTask(row.task_id);
          const notes = Array.isArray(detail?.notes) ? detail.notes : [];
          for (let i = notes.length - 1; i >= 0; i--) {
            const n = notes[i];
            if (!item.handoffSummary && n?.note_kind === 'handoff' && typeof n.content === 'string') {
              // 兼容剥离新前缀与历史旧称谓前缀，避免影响老单摘要显示。
              item.handoffSummary = client.safeText(n.content.replace(/^待(?:\u8001\u677f|\u5408\u4f19\u4eba)?验收[：:]\s*/, '')).slice(0, 200);
            }
            if (!item.conversationId && typeof n?.content === 'string') {
              const m = /对话\s+([0-9a-f-]{8,}|rc~[\w.:~-]+)/i.exec(n.content);
              if (m && client.safeConversationId(m[1])) item.conversationId = m[1];
            }
          }
        } catch {
          item.handoffSummary = '无法读取详情，请刷新后核对。';
        }
        reviews.push(item);
      }
      reviewTasks = reviews;
    } else {
      reviewTasks = [];
    }
    publish();
    return { ok:true,...state() };
  }
  function refreshPolicy() {
    const next = readCollabSyncRules(userDir);
    if (next === syncRulesEnabled) return;
    syncRulesEnabled = next;
    previewCache = undefined;
    publish();
  }
  async function sync(version) {
    refreshPolicy();
    previewCache = undefined;
    try {
      const result = await syncRules(client,{ extDir,pluginsDir,version,syncRulesEnabled });
      appliedSyncRules = syncRulesEnabled;
      rulesVersion = releaseLabel(result.id);
      rulesError = false;
      return { ok:true,updated:result.updated,minimal:!syncRulesEnabled,mode:result.mode };
    } catch (err) {
      rulesError = true;
      throw err;
    } finally { publish(); }
  }
  async function startTask({taskId,projectId = config.defaultProjectId}) {
    if (typeof projectId !== 'string' || !projectId.trim()) return fail('请选择绑定项目。');
    const row = await client.getTask(taskId);
    if (row.status === 'archived') return fail('该任务已归档。');
    const initialMessage = ['请开始公司任务 '+taskId+'，先核对范围与现状，遵守公司禁区，完成后提交验收小结。',
      ...[row.title,row.summary,row.detail,row.boss_decision].filter(v => typeof v === 'string' && v.trim()).map(client.safeText)].join('\n');
    const title = typeof row.title === 'string' && row.title.trim() ? client.safeText(row.title) : ('公司任务 ' + taskId);
    const hostCfg = typeof hostCtx.getConfig === 'function' ? hostCtx.getConfig() : null;
    const lockModel = hostCfg && hostCfg.enabled === false
      ? false
      : typeof hostCfg?.modules?.proRoutingGuard === 'boolean'
        ? hostCfg.modules.proRoutingGuard
        : PRO_ROUTING_GUARD_DEFAULT_ENABLED;
    const createPayload = {
      projectId,
      title,
      prompt: [{ text: initialMessage }],
      ...(lockModel ? { model: PRO_ROUTING_GUARD_MODEL } : {})
    };
    const created = await hostCtx.callConversationService('CreateConversation', createPayload);
    const conversationId = created?.conversation?.id || created?.conversationId || '';
    if (!client.safeConversationId(conversationId)) throw new Error(sanitizeError());
    convToTask[conversationId] = taskId;
    try {
      await client.addNote(taskId,{ note_kind:'progress',content:'已开工，对话 '+conversationId });
    } catch {
      return { ...fail('对话已创建，开工备注未确认，请核对账本，勿重复开工。'),conversationId };
    }
    publish();
    return { ok:true,conversationId };
  }
  async function acceptTask({taskId}) {
    if (typeof taskId !== 'string' || !/^[\w-]{1,48}$/.test(taskId)) return fail('无效任务编号。');
    await client.archiveTask(taskId);
    reviewTasks = reviewTasks.filter(t => t.taskId !== taskId);
    tasks = tasks.filter(t => t.taskId !== taskId);
    publish();
    return { ok:true };
  }
  async function submitHandoff({taskId,summary}) {
    if (typeof summary !== 'string' || !summary.trim() || client.safeText(summary) !== summary)
      return fail('请填写不含敏感信息的完工小结。');
    await client.addNote(taskId,{ note_kind:'handoff',content:'待验收：'+summary.trim() });
    try { await client.updateTask(taskId,{status:config.handoffStatus}); }
    catch { return fail('交接备注已提交，任务状态未确认，请核对账本。'); }
    tasks = tasks.filter(task => task.taskId !== taskId);
    publish();
    return { ok:true };
  }
  async function setServerUrl(value) {
    if (client) return fail('已有服务器地址，请在本机私有配置中修改。');
    const address = typeof value === 'string' ? value.trim() : '';
    const url = URL.canParse(address) ? new URL(address) : null;
    if (!/^https?:\/\/[^/\\\s]/i.test(address) || !url || url.username || url.password ||
        /^https?:\/\/[^/]*@/i.test(address) || url.search || url.hash || /[\s\\]/.test(address)) {
      return fail('请填写有效的 HTTP 或 HTTPS 服务器地址，地址中不能包含账号密码、查询参数或片段。');
    }
    const next = await connect(address);
    saveServerUrl(userDir, address);
    client = next;
    beginPolling();
    publish();
    return { ok:true,...state() };
  }
  async function dispatch(action,payload) {
    if (action === policyAction) {
      refreshPolicy();
      if (appliedSyncRules !== syncRulesEnabled && client?.state().bound) return sync();
      return { ok:true };
    }
    if (action === 'setServerUrl') return setServerUrl(payload.serverUrl);
    if (!client && action !== 'getState') return fail('请先保存公司服务器地址。');
    switch (action) {
      case 'getState': return {ok:true,...state()};
      case 'detectKeystore': return {ok:true,...await client.detectKeystore()};
      case 'applyPairing':
      case 'pollPairing':
      case 'claimPairing':
      case 'resetPairing': {
        const result = await client[action](payload);
        if (action === 'resetPairing') { tasks = []; reviewTasks = []; convToTask = {}; rulesError = false; }
        publish();
        return result;
      }
      case 'syncRulesNow': return sync(payload.version);
      case 'refreshData': return refresh();
      case 'startTask': return startTask(payload);
      case 'submitHandoff': return submitHandoff(payload);
      case 'acceptTask': return acceptTask(payload);
      case 'listRecentChanges': {
        const rows = await client.listTasks({entry_kind:'change',limit:payload.limit});
        return {ok:true,changes:rows.map(changeView)};
      }
      case 'listSharedAssets': {
        refreshPolicy();
        const assets = syncRulesEnabled
          ? await listInstalledAssets(pluginsDir)
          : await previewRemoteAssets(client,{ pluginsDir,cache:previewCache });
        if (assets.previewOnly) {
          previewCache = { id:assets.releaseId,sha256:assets.sha256,items:assets.items };
          rulesVersion = releaseLabel(assets.releaseId);
        }
        const rulesCount = assets.items.filter(item => item.kind === 'rule').length;
        const skillNames = new Set(assets.items.filter(item => item.kind === 'skill').map(item => item.skillName || item.path));
        return {
          ok:true,
          installed:assets.installed,
          previewOnly:!syncRulesEnabled,
          collabSyncRules:syncRulesEnabled,
          releaseId:assets.releaseId,
          versionLabel:assets.releaseId ? releaseLabel(assets.releaseId) : '待同步',
          hooksReady:assets.hooksReady,
          handoffReady:assets.handoffReady,
          rulesCount,
          skillsCount:skillNames.size,
          items:assets.items
        };
      }
      default: return fail('不支持的操作。');
    }
  }
  // 串行处理，避免单次领取、重置和定时刷新相互覆盖。
  function reconcilePolicy() {
    return handleAction(policyAction);
  }
  function handleAction(action,payload = {}) {
    queue = queue.then(async () => {
      if (!active) return fail('扩展未启动。');
      try { return await dispatch(action,payload); }
      catch (err) {
        if (client?.state().status === 'revoked') return { ...fail('授权已失效，请检查固定 IP 与权限。'),code:'UNAUTHORIZED' };
        return fail(sanitizeError(err));
      }
    });
    return queue;
  }
  async function start() {
    if (active) return;
    if (config.serverUrl?.trim()) client = await connect(config.serverUrl.trim());
    try {
      const id = await installedVersion(pluginsDir);
      if (id) rulesVersion = releaseLabel(id);
    } catch { rulesError = true; }
    active = true;
    if (client) beginPolling();
    publish();
  }
  function beginPolling() {
    for (const [action,ms] of [['syncRulesNow',config.rulesSyncIntervalMs],['refreshData',config.tasksPollIntervalMs]]) {
      let busy = false;
      const tick = async () => {
        if (!active || busy || !client.state().bound) return;
        busy = true;
        try { await handleAction(action); } finally { busy = false; }
      };
      timers.push(setInterval(tick,ms).unref());
      void tick();
    }
  }
  async function stop() {
    active = false;
    for (const timer of timers.splice(0)) clearInterval(timer);
    await queue;
  }
  return { start,stop,handleAction,reconcilePolicy };
}
