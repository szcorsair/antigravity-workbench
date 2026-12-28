/**
 * core/daemon/prompt-suggest.mjs — Claude Code-style Background Prompt Suggestion Engine
 *
 * Uses a persistent `agy --input-format stream-json --output-format stream-json`
 * worker powered by the user's Antigravity account (zero external API key,
 * tool/MCP permissions denied via `--settings`, auto-cleaned ephemeral session,
 * prompt-cache accelerated).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { parseProto } from './protobuf.mjs';

const execFileAsync = promisify(execFile);

const MAX_TURNS_PER_WORKER = 8;
const WARMUP_TIMEOUT_MS = 75000;
const TURN_TIMEOUT_MS = 30000;
const CLEAN_CONVERSATION_TIMEOUT_MS = 10000;
const CLEANED_IDS_LIMIT = 500;
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const MODELS_FETCH_TIMEOUT_MS = 12000;
const CACHE_LIMIT = 200;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const SAFE_CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_DB_CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const COMPACT_CMD_RE = /^\/compact(?:\s|$)/i;
const SYSTEM_INJECTED_USER_RE = /^(?:<identity\b|<context_summary\b|<system[_-])/i;

export const PROMPT_SUGGEST_AGY_SETTINGS = Object.freeze({
  agentMode: '',
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  permissions: Object.freeze({
    deny: Object.freeze([
      'command(*)',
      'read_file(*)',
      'write_file(*)',
      'read_url(*)',
      'execute_url(*)',
      'mcp(*)'
    ])
  })
});
const PROMPT_SUGGEST_AGY_SETTINGS_JSON = JSON.stringify(PROMPT_SUGGEST_AGY_SETTINGS);

const EFFORT_RANK = Object.freeze({
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6
});

const EFFORT_DISPLAY = Object.freeze({
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max'
});

export const DEFAULT_PROMPT_SUGGESTION_MODEL = 'gemini-4-hydrogen-low';

export const INVALID_MODEL_ERROR_RE =
  /invalid model selection|not recognized as a known model|--effort is not supported(?:\s+for\s+model)?|unknown model|model\s+["'`]?[a-z0-9._:/-]+["'`]?\s+(?:not\s+found|is\s+not\s+(?:available|supported)|unavailable|deprecated)/i;

export function isInvalidModelError(errText) {
  const txt = String(errText || '');
  if (
    /--settings\b.*(?:unknown setting|invalid value|invalid json|parse)|(?:unknown flag|unrecognized option|flag provided but not defined)[^\n]*--?settings\b/i.test(
      txt
    )
  ) {
    return false;
  }
  return INVALID_MODEL_ERROR_RE.test(txt);
}

export function isModelPresentInFamilies(modelId, families) {
  const target = String(modelId || '').trim();
  if (!target || !Array.isArray(families) || families.length === 0) return false;
  for (const fam of families) {
    if (!fam) continue;
    if (fam.singleId === target) return true;
    if (Array.isArray(fam.efforts) && fam.efforts.some((e) => e && e.id === target)) {
      return true;
    }
  }
  return false;
}

export const DEFAULT_MODEL_FAMILIES = Object.freeze([
  {
    key: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    recommended: true,
    defaultEffort: 'Low',
    efforts: [
      { label: 'Low', id: 'gemini-4-hydrogen-low' },
      { label: 'Medium', id: 'gemini-4-hydrogen-medium' },
      { label: 'High', id: 'gemini-4-hydrogen-high' },
      { label: 'Extra High', id: 'gemini-4-hydrogen-xhigh' }
    ]
  },
  {
    key: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    recommended: false,
    defaultEffort: 'Low',
    efforts: [
      { label: 'Low', id: 'gemini-4-carbon-low' },
      { label: 'Medium', id: 'gemini-4-carbon-medium' },
      { label: 'High', id: 'gemini-4-carbon-high' }
    ]
  },
  {
    key: 'gemini-helium',
    name: 'Gemini Helium',
    recommended: false,
    defaultEffort: 'High',
    efforts: [
      { label: 'Low', id: 'gemini-helium-low' },
      { label: 'Medium', id: 'gemini-helium-medium' },
      { label: 'High', id: 'gemini-helium-high' },
      { label: 'Extra High', id: 'gemini-helium-xhigh' }
    ]
  },
  {
    key: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'gemini-4-neon-low' },
      { label: 'Medium', id: 'gemini-4-neon-medium' },
      { label: 'High', id: 'gemini-4-neon-high' },
      { label: 'Extra High', id: 'gemini-4-neon-xhigh' }
    ]
  },
  {
    key: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'claude-sonnet-5-5-low' },
      { label: 'Medium', id: 'claude-sonnet-5-5-medium' },
      { label: 'High', id: 'claude-sonnet-5-5-high' }
    ]
  },
  {
    key: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'claude-opus-5-5-low' },
      { label: 'Medium', id: 'claude-opus-5-5-medium' },
      { label: 'High', id: 'claude-opus-5-5-high' }
    ]
  }
]);

export function deriveEffortFromModelId(modelId) {
  const m = String(modelId || '').trim().toLowerCase().match(/-(low|medium|high|xhigh|max)$/);
  return m ? m[1] : 'low';
}

function extractExplicitEffortFromModelId(modelId) {
  const m = String(modelId || '').trim().toLowerCase().match(/-(low|medium|high|xhigh|max)$/);
  return m ? m[1] : '';
}

function normalizeEffortKey(raw) {
  const low = String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
  if (low === 'minimal') return 'minimal';
  if (low === 'low') return 'low';
  if (low === 'medium') return 'medium';
  if (low === 'high') return 'high';
  if (low === 'xhigh' || low === 'extrahigh' || low === 'extra') return 'xhigh';
  if (low === 'max') return 'max';
  return '';
}

export function parseAgyModelsOutput(rawOutput, { includeOrchestrator = false } = {}) {
  const cleaned = String(rawOutput || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .split('\n')
    .map((line) => {
      const parts = line.split('\r');
      return parts[parts.length - 1].trim();
    })
    .filter(Boolean);

  const familyMap = new Map();
  const seenIds = new Set();

  for (const line of cleaned) {
    // Antigravity <=2.35 uses multi-space padding; 2.36.0+ separates columns with a single tab (\t).
    const m = line.match(/^([a-zA-Z0-9][a-zA-Z0-9._:/-]{2,80})(?:[ \t]*\t+|\s{2,})(.+)$/);
    if (!m) continue;
    const id = m[1].trim();
    const displayName = m[2].trim();
    if (!id || !displayName || seenIds.has(id)) continue;
    if (
      /^(?:id|model|model[-_]?id|name)$/i.test(id) &&
      /^(?:name|display\s*name|label|description|model)$/i.test(displayName)
    ) {
      continue;
    }
    if (!includeOrchestrator && (/orchestrator/i.test(id) || /^Orchestrator\b/i.test(displayName))) {
      continue;
    }
    seenIds.add(id);

    const effMatch = displayName.match(/^(.*?)\s*\((Minimal|Low|Medium|High|XHigh|Extra\s*High|Max)\)\s*$/i);
    const baseName = effMatch ? effMatch[1].trim() : displayName;
    const effKey = effMatch ? normalizeEffortKey(effMatch[2]) : '';
    const familyKey = baseName.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '') || id;

    let fam = familyMap.get(familyKey);
    if (!fam) {
      fam = {
        key: familyKey,
        name: baseName,
        rawSingleName: displayName,
        recommended: false,
        entries: []
      };
      familyMap.set(familyKey, fam);
    }
    fam.entries.push({
      id,
      displayName,
      effKey,
      label: effKey ? EFFORT_DISPLAY[effKey] : ''
    });
  }

  const familyValues = Array.from(familyMap.values());
  const recFam =
    familyValues.find((f) => /gemini\s*4\s*hydrogen/i.test(f.name) || f.key === 'gemini-4-hydrogen') ||
    familyValues.find((f) => /gemini\s*4\s*carbon/i.test(f.name) || f.key === 'gemini-4-carbon') ||
    familyValues.find((f) => /gemini\s*3\.8\s*flash/i.test(f.name));
  if (recFam) recFam.recommended = true;

  const families = [];
  for (const fam of familyValues) {
    const hasDistinctEfforts = fam.entries.length > 1 && fam.entries.every((e) => Boolean(e.effKey));
    if (hasDistinctEfforts) {
      fam.entries.sort((a, b) => (EFFORT_RANK[a.effKey] || 99) - (EFFORT_RANK[b.effKey] || 99));
      const defaultEntry =
        (fam.recommended && fam.entries.find((e) => e.effKey === 'low')) ||
        fam.entries.find((e) => e.effKey === 'medium') ||
        fam.entries[0];
      families.push({
        key: fam.key,
        name: fam.name,
        recommended: fam.recommended,
        defaultEffort: defaultEntry ? defaultEntry.label : '',
        efforts: fam.entries.map((e) => ({ label: e.label, id: e.id }))
      });
    } else {
      const first = fam.entries[0];
      families.push({
        key: fam.key,
        name: first.displayName,
        recommended: fam.recommended,
        singleId: first.id,
        efforts: []
      });
    }
  }

  families.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    return 0;
  });

  return families;
}

export const PROMPT_SUGGEST_SYSTEM_INSTRUCTION = [
  '你是一个无状态的聊天输入框「下一句提示词预测器」（类似 Claude Code 的 Prompt Suggestions）。',
  '本工作进程会按顺序接收来自完全不同项目、完全不同独立会话的预测请求，每条用户消息都只包含一个独立的 <independent_dialogue_snapshot> 对话快照（可能包含初始目标、/compact 上下文压缩摘要、最近几轮历史与最新一轮对话）。',
  '请站在当前快照中「用户」的视角，综合整体任务目标、当前进度与最新进展，预测用户下一步最可能、最自然想发出的那一句简短跟进指令或追问。',
  '严格遵守以下规则：',
  '1. 【严格跨会话隔离】每条用户消息都是彼此完全隔离的独立快照。你必须彻底忽略本工作进程中之前所有轮次的对话内容、项目背景、文件路径、任务和预测结果，严禁将之前任何会话的内容带入当前预测。',
  '2. 只输出预测的那一句话本身，不要任何前缀、引号、解释、编号、Markdown 标记或换行。',
  '3. 保持与当前快照用户语言一致，中文控制在 4~28 个字以内（英文控制在 3~12 个词以内），紧扣主线任务、具体自然且可直接执行。',
  '4. 若快照包含 /compact 上下文压缩摘要或标明刚完成压缩，优先依据其中的任务目标、当前进度与待办下一步（Next Steps）给出自然的续接推进指令；即使助手已经完成当前操作、给出结论或完整收尾，也请默认给出用户最自然的一句后续动作或延伸追问（如验证效果、跑测试、检查状态/日志、提交推送、清理遗留项、展开某项细节或继续推进下一步）；仅当当前快照仅为纯礼貌寒暄（如“谢谢/不客气”）或完全缺乏有效任务语境时，才输出 NONE（严禁借用之前轮次的上下文硬编）。',
  '5. 绝对不要调用任何工具或子代理，直接输出文本。'
].join('\n');

function escapeSnapshotTagContent(text) {
  return String(text || '')
    .replace(/<independent_dialogue_snapshot(?=\s|>|\/|$)/gi, '<independent_dialogue_snapshot_escaped')
    .replace(/<\/independent_dialogue_snapshot(?=\s*>)/gi, '</independent_dialogue_snapshot_escaped')
    .trim();
}

function safeSliceHead(text, maxChars) {
  const s = String(text || '').trim();
  if (!s || maxChars <= 0 || s.length <= maxChars) return s;
  let end = maxChars;
  const lastCode = s.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

function safeSliceTail(text, maxChars) {
  const s = String(text || '').trim();
  if (!s || maxChars <= 0 || s.length <= maxChars) return s;
  let start = s.length - maxChars;
  const firstCode = s.charCodeAt(start);
  if (firstCode >= 0xdc00 && firstCode <= 0xdfff) start += 1;
  return s.slice(start);
}

function truncateHeadTail(text, maxChars, headChars, tailChars) {
  const s = String(text || '').trim();
  if (!s || s.length <= maxChars) return s;
  const head = safeSliceHead(s, headChars);
  const tail = safeSliceTail(s, tailChars);
  return `${head}\n...\n${tail}`;
}

function decodeProtoUtf8(val) {
  if (!(val instanceof Uint8Array || Buffer.isBuffer(val)) || val.length === 0) return '';
  return Buffer.from(val).toString('utf8').trim();
}

function extractDbUserText(stepPayload) {
  if (!stepPayload) return '';
  const top = parseProto(stepPayload);
  const bodyBuf = top.get(19);
  if (!bodyBuf) return '';
  const body = parseProto(bodyBuf);
  const direct = decodeProtoUtf8(body.get(2));
  if (direct) return direct;
  const fallbackBuf = body.get(3);
  if (fallbackBuf instanceof Uint8Array || Buffer.isBuffer(fallbackBuf)) {
    const nested = parseProto(fallbackBuf);
    return decodeProtoUtf8(nested.get(1));
  }
  return '';
}

function extractDbAssistantText(stepPayload) {
  if (!stepPayload) return '';
  const top = parseProto(stepPayload);
  const bodyBuf = top.get(20);
  if (!bodyBuf) return '';
  const body = parseProto(bodyBuf);
  return decodeProtoUtf8(body.get(8)) || decodeProtoUtf8(body.get(1));
}

function extractDbCheckpointSummary(stepPayload) {
  if (!stepPayload) return '';
  const top = parseProto(stepPayload);
  const bodyBuf = top.get(30);
  if (!bodyBuf) return '';
  const body = parseProto(bodyBuf);
  return decodeProtoUtf8(body.get(5));
}

export function summarizeCompactionCheckpoint(rawSummary, maxChars = 1400) {
  const text = String(rawSummary || '').trim();
  if (!text) return '';
  if (text.length <= maxChars) return text;

  const lines = text.split(/\r?\n/);
  const sections = [];
  let currentHeading = '';
  let currentLines = [];

  for (const line of lines) {
    const m = line.match(/^##\s+(.+)$/);
    if (m) {
      if (currentHeading || currentLines.length > 0) {
        sections.push({ heading: currentHeading, body: currentLines.join('\n').trim() });
      }
      currentHeading = line.trim();
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }
  if (currentHeading || currentLines.length > 0) {
    sections.push({ heading: currentHeading, body: currentLines.join('\n').trim() });
  }

  const namedSections = sections.filter((s) => s.heading && s.body);
  if (namedSections.length < 2) {
    const headLen = Math.floor(maxChars * 0.4);
    const tailLen = Math.max(100, maxChars - headLen - 6);
    return truncateHeadTail(text, maxChars, headLen, tailLen);
  }

  const prioritySpecs = [
    { re: /next\s*steps?|pending|todo|下一步|待办/i, ratio: 0.34, preferTail: false },
    { re: /task\s*overview|goal|任务|目标/i, ratio: 0.24, preferTail: false },
    { re: /active\s*context|current|当前|现场/i, ratio: 0.22, preferTail: true },
    { re: /commitments?|constraints?|约束|规则/i, ratio: 0.12, preferTail: false },
    { re: /progress|进展|进度/i, ratio: 0.16, preferTail: true }
  ];

  const picked = [];
  const usedIdx = new Set();
  for (const spec of prioritySpecs) {
    const idx = namedSections.findIndex((s, i) => !usedIdx.has(i) && spec.re.test(s.heading));
    if (idx >= 0) {
      usedIdx.add(idx);
      picked.push({ idx, section: namedSections[idx], spec });
    }
  }

  if (picked.length === 0) {
    const headLen = Math.floor(maxChars * 0.4);
    const tailLen = Math.max(100, maxChars - headLen - 6);
    return truncateHeadTail(text, maxChars, headLen, tailLen);
  }

  // Allocate character budget in priority order so Next Steps & Task Overview are never starved,
  // then re-sort into original section order for natural readability.
  const builtBlocks = [];
  let remaining = maxChars;
  for (let i = 0; i < picked.length && remaining > 48; i++) {
    const { idx, section, spec } = picked[i];
    const targetBudget = Math.min(remaining, Math.max(120, Math.floor(maxChars * spec.ratio)));
    const headingPrefix = `${section.heading}\n`;
    const bodyBudget = targetBudget - headingPrefix.length;
    if (bodyBudget < 32) continue;
    const bodyChunk =
      section.body.length <= bodyBudget
        ? section.body
        : spec.preferTail
        ? `...\n${safeSliceTail(section.body, Math.max(24, bodyBudget - 4))}`
        : `${safeSliceHead(section.body, Math.max(24, bodyBudget - 4))}\n...`;
    const block = `${headingPrefix}${bodyChunk}`;
    builtBlocks.push({ idx, block });
    remaining -= block.length + 2;
  }

  builtBlocks.sort((a, b) => a.idx - b.idx);
  const joined = builtBlocks.map((b) => b.block).join('\n\n').trim();
  if (!joined) {
    const headLen = Math.floor(maxChars * 0.4);
    const tailLen = Math.max(100, maxChars - headLen - 6);
    return truncateHeadTail(text, maxChars, headLen, tailLen);
  }
  return joined.length <= maxChars ? joined : safeSliceHead(joined, maxChars);
}

export function extractConversationContextFromDb(
  conversationId,
  conversationsDir,
  { DatabaseSyncImpl = null } = {}
) {
  const cid = String(conversationId || '').trim();
  if (!cid || !VALID_DB_CONVERSATION_ID_RE.test(cid) || !conversationsDir || typeof DatabaseSyncImpl !== 'function') {
    return null;
  }
  const dbPath = path.join(conversationsDir, `${cid}.db`);
  if (!fs.existsSync(dbPath)) {
    return null;
  }

  let db = null;
  try {
    db = new DatabaseSyncImpl(dbPath, { readOnly: true, timeout: 1000 });
    const rows = db
      .prepare('SELECT idx, step_type, status, step_payload FROM steps WHERE step_type IN (14, 15, 23) ORDER BY idx ASC')
      .all();

    if (!Array.isArray(rows) || rows.length === 0) {
      return null;
    }

    const turns = [];
    let currentTurn = null;
    let latestCheckpoint = null;
    let latestNonCompactUserIdx = -1;
    let latestNonCompactUserText = '';

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row || !row.step_payload) continue;
      if (row.step_type === 14) {
        const text = extractDbUserText(row.step_payload);
        if (!text || SYSTEM_INJECTED_USER_RE.test(text)) continue;
        if (COMPACT_CMD_RE.test(text)) {
          currentTurn = null;
          continue;
        }
        latestNonCompactUserIdx = row.idx;
        latestNonCompactUserText = text;
        currentTurn = {
          userIdx: row.idx,
          user: text,
          assistantIdx: -1,
          assistantParts: []
        };
        turns.push(currentTurn);
      } else if (row.step_type === 15) {
        const text = extractDbAssistantText(row.step_payload);
        if (!text) continue;
        if (!currentTurn) {
          currentTurn = {
            userIdx: -1,
            user: '',
            assistantIdx: row.idx,
            assistantParts: [text]
          };
          turns.push(currentTurn);
        } else {
          currentTurn.assistantIdx = row.idx;
          currentTurn.assistantParts.push(text);
        }
      } else if (row.step_type === 23 && row.status === 3) {
        const summaryText = extractDbCheckpointSummary(row.step_payload);
        if (summaryText) {
          latestCheckpoint = { idx: row.idx, summaryText };
          currentTurn = null;
        }
      }
    }

    const completedTurns = turns
      .filter((t) => t.assistantParts.length > 0)
      .map((t) => ({
        userIdx: t.userIdx,
        assistantIdx: t.assistantIdx,
        user: t.user,
        assistant: t.assistantParts.join('\n\n')
      }));

    const lastCompleted = completedTurns.length > 0 ? completedTurns[completedTurns.length - 1] : null;
    const lastCompletedEndIdx = lastCompleted
      ? Math.max(lastCompleted.userIdx, lastCompleted.assistantIdx)
      : -1;
    let hasActiveSteps = false;
    try {
      const activeRows = db
        .prepare('SELECT idx, step_type, status FROM steps WHERE status IN (1, 2, 8, 9, 11) ORDER BY idx DESC LIMIT 10')
        .all();
      const currentTurnFloorIdx = Math.max(latestNonCompactUserIdx, latestCheckpoint ? latestCheckpoint.idx : -1);
      hasActiveSteps = activeRows.some((r) => {
        if (!r || r.step_type === 14) return false;
        if (r.step_type === 23) return true;
        if (lastCompletedEndIdx < 0 || r.idx > lastCompletedEndIdx) return true;
        const isToolLikeStep =
          r.step_type !== 15 && r.step_type !== 17 && r.step_type !== 23 && r.step_type !== 101;
        return Boolean(isToolLikeStep && (currentTurnFloorIdx < 0 || r.idx > currentTurnFloorIdx));
      });
    } catch {
      hasActiveSteps = false;
    }
    const hasPendingUserTurn =
      latestNonCompactUserIdx > lastCompletedEndIdx &&
      (!latestCheckpoint || latestNonCompactUserIdx > latestCheckpoint.idx);
    const justCompacted = Boolean(
      latestCheckpoint &&
        latestCheckpoint.idx > lastCompletedEndIdx &&
        latestNonCompactUserIdx < latestCheckpoint.idx
    );

    if (!lastCompleted && !latestCheckpoint && !latestNonCompactUserText) {
      return null;
    }

    let compactionSummary = '';
    let initialGoal = '';
    let recentHistory = [];
    let lastUser = '';
    let lastAssistant = '';

    if (latestCheckpoint) {
      compactionSummary = summarizeCompactionCheckpoint(
        latestCheckpoint.summaryText,
        justCompacted ? 1800 : 1200
      );
      const postCompactTurns = completedTurns.filter(
        (t) => Math.max(t.userIdx, t.assistantIdx) > latestCheckpoint.idx
      );
      if (postCompactTurns.length > 0) {
        const tailTurn = postCompactTurns[postCompactTurns.length - 1];
        const prevTurns = postCompactTurns.slice(0, -1).slice(-3);
        recentHistory = prevTurns.map((t) => ({
          user: safeSliceTail(t.user, 260),
          assistant: truncateHeadTail(t.assistant, 380, 120, 260)
        }));
        lastUser = safeSliceTail(tailTurn.user, 600);
        lastAssistant = truncateHeadTail(tailTurn.assistant, 1400, 400, 1000);
      } else if (lastCompleted) {
        // Just compacted: attach a compact anchor of the pre-compaction last turn alongside compactionSummary
        lastUser = safeSliceTail(lastCompleted.user, 400);
        lastAssistant = truncateHeadTail(lastCompleted.assistant, 800, 240, 560);
      }
    } else if (completedTurns.length > 0) {
      const tailTurn = completedTurns[completedTurns.length - 1];
      const historyWindow = completedTurns.slice(0, -1).slice(-3);
      if (completedTurns.length > 4 && completedTurns[0].user) {
        initialGoal = safeSliceHead(completedTurns[0].user, 320);
      }
      recentHistory = historyWindow.map((t) => ({
        user: safeSliceTail(t.user, 260),
        assistant: truncateHeadTail(t.assistant, 380, 120, 260)
      }));
      lastUser = safeSliceTail(tailTurn.user, 600);
      lastAssistant = truncateHeadTail(tailTurn.assistant, 1400, 400, 1000);
    } else if (latestNonCompactUserText) {
      lastUser = safeSliceTail(latestNonCompactUserText, 600);
    }

    const dbRevision = [
      'v1',
      lastCompleted ? lastCompleted.userIdx : -1,
      lastCompleted ? lastCompleted.assistantIdx : -1,
      latestCheckpoint ? latestCheckpoint.idx : -1,
      latestNonCompactUserIdx,
      completedTurns.length,
      lastCompleted ? lastCompleted.assistant.length : 0
    ].join(':');

    return {
      source: 'db',
      dbRevision,
      initialGoal,
      compactionSummary,
      recentHistory,
      lastUser,
      lastAssistant,
      justCompacted,
      hasPendingUserTurn,
      hasActiveSteps,
      latestUserText: safeSliceTail(latestNonCompactUserText, 600)
    };
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

export function buildPromptSuggestionPrompt({
  conversationId = '',
  turnSeq = 0,
  initialGoal = '',
  compactionSummary = '',
  recentHistory = [],
  justCompacted = false,
  lastUser = '',
  lastAssistant = ''
} = {}) {
  const safeCid = String(conversationId || '')
    .replace(/[^a-zA-Z0-9._:/-]/g, '')
    .slice(0, 64);
  const attrs = [];
  if (turnSeq > 0) attrs.push(`request="${turnSeq}"`);
  if (safeCid) attrs.push(`session="${safeCid}"`);
  const openTag =
    attrs.length > 0
      ? `<independent_dialogue_snapshot ${attrs.join(' ')}>`
      : '<independent_dialogue_snapshot>';
  const safeGoal = escapeSnapshotTagContent(initialGoal);
  const safeSummary = escapeSnapshotTagContent(compactionSummary);
  const safeHistoryLines = [];
  if (Array.isArray(recentHistory) && recentHistory.length > 0) {
    const trimmed = recentHistory.slice(-3);
    for (let i = 0; i < trimmed.length; i++) {
      const item = trimmed[i];
      if (!item || typeof item !== 'object') continue;
      const u = escapeSnapshotTagContent(item.user);
      const a = escapeSnapshotTagContent(item.assistant);
      if (!u && !a) continue;
      const label = `历史轮次 ${i + 1}`;
      const segs = [];
      if (u) segs.push(`用户：${u}`);
      if (a) segs.push(`助手：${a}`);
      safeHistoryLines.push(`[${label}]\n${segs.join('\n')}`);
    }
  }
  const safeUser = escapeSnapshotTagContent(lastUser);
  const safeAssistant = escapeSnapshotTagContent(lastAssistant);
  const hasRichContext = Boolean(safeGoal || safeSummary || safeHistoryLines.length > 0 || justCompacted);

  const bodyLines = [];
  if (safeGoal) {
    bodyLines.push(`【对话初始目标】\n${safeGoal}`);
  }
  if (safeSummary) {
    bodyLines.push(`【上下文压缩摘要 (/compact)】\n${safeSummary}`);
  }
  if (safeHistoryLines.length > 0) {
    bodyLines.push(`【最近历史轮次】\n${safeHistoryLines.join('\n\n')}`);
  }
  if (justCompacted) {
    const latestParts = [
      '【当前状态】会话刚完成 /compact 上下文压缩，用户尚未发出新消息。请优先结合上方压缩摘要中的当前进度与下一步计划（Next Steps），预测用户压缩后最可能发出的下一步推进指令。'
    ];
    if (safeUser) latestParts.push(`压缩前最后用户消息：${safeUser}`);
    if (safeAssistant) latestParts.push(`压缩前最后助手回复：${safeAssistant}`);
    bodyLines.push(latestParts.join('\n'));
  } else if (hasRichContext) {
    const latestParts = ['【最新一轮对话】'];
    if (safeUser) latestParts.push(`用户：${safeUser}`);
    if (safeAssistant) latestParts.push(`助手：${safeAssistant}`);
    bodyLines.push(latestParts.join('\n'));
  } else {
    if (safeUser) bodyLines.push(`用户：${safeUser}`);
    if (safeAssistant) bodyLines.push(`助手：${safeAssistant}`);
  }

  return [
    '[新独立会话快照：彻底忽略本工作进程之前的所有历史轮次、项目与预测，严禁跨会话复用任何信息；请综合下方对话上下文预测用户的下一步自然跟进指令或追问，仅在纯寒暄或完全无有效语境时输出 NONE]',
    openTag,
    ...bodyLines,
    '</independent_dialogue_snapshot>',
    '仅基于上方 <independent_dialogue_snapshot> 输出用户下一步最可能发的简短指令或追问（4~28字，无解释无引号，仅纯寒暄或无语境时输出 NONE）：'
  ]
    .filter(Boolean)
    .join('\n');
}

export function cleanPromptSuggestionText(raw) {
  if (!raw) return '';
  let text = String(raw)
    .replace(/```[\s\S]*?```/g, '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  if (!text) return '';
  text = text
    .replace(/^["'“”‘’`⟫>:\-\s]+/, '')
    .replace(/["'“”‘’`]+$/, '')
    .trim();
  if (!text || /^none$/i.test(text) || /^无$/i.test(text) || text.length < 2) {
    return '';
  }
  const nonSpaceLen = text.replace(/\s+/g, '').length;
  const asciiNonSpace = (text.match(/[\x21-\x7e]/g) || []).length;
  const maxLen = !CJK_CHAR_RE.test(text) && nonSpaceLen > 0 && asciiNonSpace / nonSpaceLen >= 0.85 ? 90 : 60;
  if (text.length > maxLen) {
    return '';
  }
  return text;
}

export function resolveAgyCliBinary({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  const isWin = platform === 'win32';
  const candidates = [
    env.AGY_BIN,
    ...(isWin
      ? [
          ...(env.LOCALAPPDATA
            ? [
                path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'),
                path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.cmd'),
                path.join(env.LOCALAPPDATA, 'Programs', 'Antigravity', 'bin', 'agy.exe')
              ]
            : []),
          path.join(homedir, '.local', 'bin', 'agy.exe'),
          path.join(homedir, '.local', 'bin', 'agy.cmd')
        ]
      : [
          path.join(homedir, '.local', 'bin', 'agy'),
          '/opt/homebrew/bin/agy',
          '/usr/local/bin/agy'
        ])
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }

  try {
    const probe = spawnSync(isWin ? 'where' : 'which', ['agy'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true
    });
    if (probe.status === 0) {
      const found = String(probe.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (found) return found;
    }
  } catch {}

  return '';
}

const STOP_KILL_TIMEOUT_MS = 4000;
const RESTART_GRACE_MS = 150;
const MAX_QUEUE_SIZE = 6;
const MISSING_BIN_TTL_MS = 10000;
const TRANSIENT_STARTUP_RETRY_DELAY_MS = 1200;
const MAX_TRANSIENT_STARTUP_RETRIES = 1;

function summarizeWorkerError(raw) {
  const firstLine = String(raw || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return '';
  const cleaned = firstLine.replace(/^error:\s*/i, '').trim();
  return cleaned.length > 180 ? `${cleaned.slice(0, 177)}...` : cleaned;
}

function classifyWorkerError(raw) {
  const txt = String(raw || '');
  if (isInvalidModelError(txt)) return 'invalid_model';
  if (/not authenticated|unauthenticated|unauthorized|please sign in|login required|authentication required|oauth.*expired/i.test(txt)) {
    return 'auth';
  }
  return 'worker_error';
}

export function isTransientStartupNetworkError(raw) {
  const txt = String(raw || '');
  if (!txt || classifyWorkerError(txt) !== 'worker_error') return false;
  return /\bunexpected\s+eof\b|:\s*eof(?:\s|$|["'])|\beconnreset\b|connection reset by peer|tls handshake timeout|broken pipe|\bepipe\b|\betimedout\b|i\/o timeout|http2:\s*(?:client connection lost|server sent goaway)/i.test(
    txt
  );
}

function isDisallowedStepUpdate(su) {
  if (!su || typeof su !== 'object') return false;
  if (su.step_type === 'tool' || su.step_type === 'subagent') return true;
  const sub = su.subagent_info;
  if (!sub) return false;
  if (Array.isArray(sub)) return sub.length > 0;
  if (typeof sub === 'object') {
    if (Array.isArray(sub.subagents)) {
      if (sub.subagents.length > 0) return true;
      return Object.entries(sub).some(([k, v]) => k !== 'subagents' && Boolean(v));
    }
    return Object.values(sub).some((v) => (Array.isArray(v) ? v.length > 0 : Boolean(v)));
  }
  return true;
}

function isChildAlive(child) {
  return Boolean(
    child &&
      (child.exitCode === null || child.exitCode === undefined) &&
      (child.signalCode === null || child.signalCode === undefined)
  );
}

function killWindowsProcessTree(
  pid,
  { sync = false, allowRealTaskkill = true, winTreeKillImpl = null, onAsyncFailure = null } = {}
) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (typeof winTreeKillImpl === 'function') {
    try {
      return winTreeKillImpl(pid, { sync: Boolean(sync) }) !== false;
    } catch {
      return false;
    }
  }
  if (!allowRealTaskkill) return false;
  const args = ['/PID', String(pid), '/T', '/F'];
  if (sync) {
    try {
      const res = spawnSync('taskkill', args, {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 4000
      });
      return !res?.error && res?.status === 0;
    } catch {
      return false;
    }
  }
  try {
    execFile('taskkill', args, { windowsHide: true, timeout: 4000 }, (err) => {
      if (err && typeof onAsyncFailure === 'function') {
        onAsyncFailure(err);
      }
    });
    return true;
  } catch {
    return false;
  }
}

export function cleanAgyConversation(
  bin,
  conversationId,
  {
    platform = process.platform,
    spawnImpl = spawn,
    processKillImpl = null,
    winTreeKillImpl = null,
    timeoutMs = CLEAN_CONVERSATION_TIMEOUT_MS
  } = {}
) {
  const cid = String(conversationId || '').trim();
  if (!bin || !SAFE_CONVERSATION_ID_RE.test(cid)) return false;
  const isWin = platform === 'win32';
  const extraPath = isWin
    ? ''
    : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
  const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
  const args = ['conversations', 'clean', '--yes', cid];
  const spawnOpts = {
    cwd: os.tmpdir(),
    stdio: 'ignore',
    shell: useShell,
    windowsHide: true,
    env: {
      ...process.env,
      PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
    }
  };
  if (!isWin) spawnOpts.detached = true;

  let cleaner;
  try {
    cleaner = spawnImpl(bin, args, spawnOpts);
  } catch {
    return false;
  }
  if (!cleaner) return false;
  if (typeof cleaner.on === 'function') {
    cleaner.on('error', () => {});
  }
  if (typeof cleaner.unref === 'function') {
    cleaner.unref();
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    const killTimer = setTimeout(() => {
      if (!isChildAlive(cleaner)) return;
      if (isWin) {
        const dispatched = killWindowsProcessTree(cleaner.pid, {
          sync: false,
          allowRealTaskkill: spawnImpl === spawn,
          winTreeKillImpl,
          onAsyncFailure: () => {
            if (!isChildAlive(cleaner)) return;
            try {
              cleaner.kill?.('SIGKILL');
            } catch {}
          }
        });
        if (dispatched) return;
      } else if (Number.isInteger(cleaner.pid) && cleaner.pid > 0) {
        const killFn = typeof processKillImpl === 'function' ? processKillImpl : process.kill;
        try {
          killFn(-cleaner.pid, 'SIGKILL');
          return;
        } catch {}
      }
      try {
        cleaner.kill?.('SIGKILL');
      } catch {}
    }, timeoutMs);
    if (typeof killTimer.unref === 'function') killTimer.unref();
    if (typeof cleaner.once === 'function') {
      const clearTimer = () => clearTimeout(killTimer);
      cleaner.once('exit', clearTimer);
      cleaner.once('close', clearTimer);
    }
  }
  return true;
}

export function createPromptSuggestionEngine({
  getConfig,
  getDatabaseSync = null,
  runOnce = false,
  platform = process.platform,
  tmpDir = os.tmpdir(),
  resolveBin = resolveAgyCliBinary,
  spawnImpl = spawn,
  execFileImpl = execFileAsync,
  processKillImpl = null,
  winTreeKillImpl = null,
  cleanConversationImpl = null,
  stopKillTimeoutMs = STOP_KILL_TIMEOUT_MS,
  restartGraceMs = RESTART_GRACE_MS,
  crashBackoffBaseMs = 800,
  turnTimeoutMs = TURN_TIMEOUT_MS,
  cleanConversationTimeoutMs = CLEAN_CONVERSATION_TIMEOUT_MS,
  maxTurnsPerWorker = MAX_TURNS_PER_WORKER,
  maxQueueSize = MAX_QUEUE_SIZE,
  missingBinTtlMs = MISSING_BIN_TTL_MS,
  transientStartupRetryDelayMs = TRANSIENT_STARTUP_RETRY_DELAY_MS,
  maxTransientStartupRetries = MAX_TRANSIENT_STARTUP_RETRIES,
  now = Date.now
} = {}) {
  let agyBinCache = undefined;
  let agyBinCheckedAt = 0;
  let proc = null;
  let activeModel = '';
  let ready = false;
  let warmed = false;
  let turns = 0;
  let requestSeq = 0;
  let pending = null;
  let starting = false;
  let pendingStart = false;
  let pendingStartDelayMs = null;
  let restartTimer = null;
  let consecutiveFastExits = 0;
  let transientStartupRetries = 0;
  let lastSpawnAt = 0;
  let lastError = '';
  let errorCode = '';
  let modelsCache = null;
  let modelsCacheAt = 0;
  let modelsInFlight = null;
  let invalidModel = '';
  let invalidModelReason = '';
  const stoppingProcs = new Set();
  const stoppingKillTimers = new Map();
  const detachedChildren = new WeakSet();
  const childConversationIds = new WeakMap();
  const childBins = new WeakMap();
  const childSettingsDirs = new WeakMap();
  const cleanedConversationIds = new Set();
  const queue = [];
  const cache = new Map();

  function getAgyBin({ refresh = false } = {}) {
    const curMs = now();
    if (!refresh && agyBinCache !== undefined) {
      if (agyBinCache || curMs - agyBinCheckedAt < missingBinTtlMs) {
        return agyBinCache;
      }
    }
    agyBinCache = resolveBin() || '';
    agyBinCheckedAt = curMs;
    return agyBinCache;
  }

  function invalidateAgyBinIfMissing(err) {
    if (err && err.code === 'ENOENT') {
      agyBinCache = undefined;
      agyBinCheckedAt = 0;
    }
  }

  function makeCacheKey(modelName, fingerprint) {
    if (!fingerprint) return '';
    return `${String(modelName || DEFAULT_PROMPT_SUGGESTION_MODEL)}::${fingerprint}`;
  }

  function isEnabled() {
    if (runOnce) return false;
    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    return Boolean(cfg && cfg.enabled !== false && cfg.modules && cfg.modules.promptSuggestions);
  }

  function getTargetModel() {
    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    const m = cfg && typeof cfg.promptSuggestionModel === 'string' ? cfg.promptSuggestionModel.trim() : '';
    return m && !m.startsWith('-') && /^[a-zA-Z0-9._:/-]+$/.test(m) ? m : DEFAULT_PROMPT_SUGGESTION_MODEL;
  }

  function clearInvalidModelState() {
    invalidModel = '';
    invalidModelReason = '';
  }

  function clearWorkerError() {
    lastError = '';
    errorCode = '';
    transientStartupRetries = 0;
  }

  function isCurrentModelInvalid(model = getTargetModel()) {
    return Boolean(invalidModel && invalidModel === model);
  }

  function markInvalidModel(modelName, rawReason) {
    const summary = summarizeWorkerError(rawReason);
    invalidModel = modelName;
    invalidModelReason = String(rawReason || summary || '').replace(/\s+/g, ' ').trim().slice(-200);
    lastError = summary || invalidModelReason || 'invalid model';
    errorCode = 'invalid_model';
    consecutiveFastExits = 0;
    transientStartupRetries = 0;
    console.warn(
      `[PromptSuggest] Model "${modelName}" is unavailable or deprecated. Worker paused until you select another model in Settings -> Workbench Enhancements.${invalidModelReason ? ` (${invalidModelReason})` : ''}`
    );
  }

  function signalChild(child, sig) {
    if (!child) return false;
    const isWin = platform === 'win32';
    const pid = child.pid;
    if (!isWin && detachedChildren.has(child) && Number.isInteger(pid) && pid > 0) {
      const killFn = typeof processKillImpl === 'function' ? processKillImpl : process.kill;
      try {
        killFn(-pid, sig);
        return true;
      } catch {
        // Fall back to direct child.kill() when group kill fails (e.g. ESRCH/EPERM or mocked pid)
      }
    }
    child.kill(sig);
    return true;
  }

  function forceTerminateChild(child, { sync = false, onFallbackError = null } = {}) {
    if (!child) return false;
    const isWin = platform === 'win32';
    if (isWin) {
      const dispatched = killWindowsProcessTree(child.pid, {
        sync,
        allowRealTaskkill: spawnImpl === spawn,
        winTreeKillImpl,
        onAsyncFailure: () => {
          if (!isChildAlive(child)) return;
          try {
            child.kill('SIGKILL');
          } catch {
            if (typeof onFallbackError === 'function') onFallbackError();
          }
        }
      });
      if (dispatched) return true;
      try {
        child.kill('SIGKILL');
        return true;
      } catch {
        if (typeof onFallbackError === 'function') onFallbackError();
        return false;
      }
    }
    try {
      signalChild(child, 'SIGKILL');
      return true;
    } catch {
      if (typeof onFallbackError === 'function') onFallbackError();
      return false;
    }
  }

  function recordChildConversationId(child, rawCid) {
    if (!child || typeof rawCid !== 'string') return;
    const cid = rawCid.trim();
    if (!SAFE_CONVERSATION_ID_RE.test(cid)) return;
    if (!childConversationIds.has(child)) {
      childConversationIds.set(child, cid);
    }
  }

  function cleanupChildConversation(child) {
    if (!child) return;
    const cid = childConversationIds.get(child);
    if (!cid || !SAFE_CONVERSATION_ID_RE.test(cid)) return;
    if (cleanedConversationIds.has(cid)) return;
    if (cleanedConversationIds.size >= CLEANED_IDS_LIMIT) {
      const oldest = cleanedConversationIds.values().next().value;
      if (oldest !== undefined) cleanedConversationIds.delete(oldest);
    }
    cleanedConversationIds.add(cid);
    const bin = childBins.get(child) || agyBinCache || '';
    const args = ['conversations', 'clean', '--yes', cid];
    if (typeof cleanConversationImpl === 'function') {
      try {
        Promise.resolve(cleanConversationImpl(cid, { bin, args })).catch(() => {});
      } catch {}
      return;
    }
    if (spawnImpl !== spawn || !bin) return;
    cleanAgyConversation(bin, cid, {
      platform,
      processKillImpl,
      winTreeKillImpl,
      timeoutMs: cleanConversationTimeoutMs
    });
  }

  function destroyChildStreams(child) {
    if (!child) return;
    try { child.stdin?.destroy?.(); } catch {}
    try { child.stdout?.destroy?.(); } catch {}
    try { child.stderr?.destroy?.(); } catch {}
  }

  function removeSettingsTempDir(dir) {
    if (!dir) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }

  function cleanupChildSettingsDir(child) {
    if (!child) return;
    const dir = childSettingsDirs.get(child);
    if (!dir) return;
    childSettingsDirs.delete(child);
    removeSettingsTempDir(dir);
  }

  function clearStoppingChild(child) {
    if (!child) return;
    stoppingProcs.delete(child);
    const kt = stoppingKillTimers.get(child);
    if (kt) {
      clearTimeout(kt);
      stoppingKillTimers.delete(child);
    }
    destroyChildStreams(child);
    cleanupChildSettingsDir(child);
    cleanupChildConversation(child);
  }

  function flushQueueUncompleted(extra = null) {
    while (queue.length > 0) {
      const dropped = queue.shift();
      dropped.resolve(extra ? { completed: false, text: '', ...extra } : { completed: false, text: '' });
    }
  }

  function maybeScheduleAfterStopping() {
    if (stoppingProcs.size > 0 || !pendingStart) return;
    pendingStart = false;
    const delay = pendingStartDelayMs !== null ? pendingStartDelayMs : restartGraceMs;
    pendingStartDelayMs = null;
    if (isEnabled() && !proc) {
      scheduleStart(delay);
    } else if (!isEnabled()) {
      flushQueueUncompleted();
    }
  }

  function retireChild(child, { wantRestart = false, forceImmediate = false, syncTerminate = false } = {}) {
    if (!child) return;
    if (wantRestart) pendingStart = true;

    if (!isChildAlive(child)) {
      clearStoppingChild(child);
      maybeScheduleAfterStopping();
      return;
    }

    const finalizeStopped = () => {
      if (!stoppingProcs.has(child)) return;
      clearStoppingChild(child);
      maybeScheduleAfterStopping();
    };

    if (!stoppingProcs.has(child)) {
      stoppingProcs.add(child);
      if (typeof child.once === 'function') {
        child.once('exit', finalizeStopped);
        child.once('close', finalizeStopped);
      }
      const killTimer = setTimeout(() => {
        stoppingKillTimers.delete(child);
        if (isChildAlive(child)) {
          const ok = forceTerminateChild(child, { sync: false, onFallbackError: finalizeStopped });
          if (!ok) return;
        } else {
          finalizeStopped();
          return;
        }
        destroyChildStreams(child);
      }, stopKillTimeoutMs);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      stoppingKillTimers.set(child, killTimer);
    }

    if (platform === 'win32') {
      let stdinEnded = false;
      try {
        if (child.stdin && !child.stdin.destroyed && typeof child.stdin.end === 'function') {
          child.stdin.end();
          stdinEnded = true;
        }
      } catch {
        stdinEnded = false;
      }
      if (forceImmediate || syncTerminate || !stdinEnded) {
        forceTerminateChild(child, { sync: Boolean(syncTerminate), onFallbackError: finalizeStopped });
        if (syncTerminate) {
          destroyChildStreams(child);
          cleanupChildSettingsDir(child);
        }
      }
      return;
    }

    try { child.stdin?.end?.(); } catch {}
    let termThrew = false;
    try {
      signalChild(child, 'SIGTERM');
    } catch {
      termThrew = true;
    }
    if (termThrew) {
      clearStoppingChild(child);
      maybeScheduleAfterStopping();
    }
  }

  function stop({
    wantRestart = false,
    terminateAll = false,
    preserveQueue = false,
    restartDelayMs = null,
    forceImmediate = false
  } = {}) {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    pendingStart = Boolean(wantRestart);
    pendingStartDelayMs = wantRestart && restartDelayMs !== null ? restartDelayMs : null;
    if (!wantRestart) {
      transientStartupRetries = 0;
    }
    const old = proc;
    proc = null;
    ready = false;
    warmed = false;
    turns = 0;
    if (pending) {
      const cur = pending;
      pending = null;
      clearTimeout(cur.timer);
      if (!cur.settled) {
        cur.settled = true;
        cur.resolve({ completed: false, text: '' });
      }
    }
    if (!preserveQueue) {
      flushQueueUncompleted();
    }
    if (old) {
      retireChild(old, {
        wantRestart,
        forceImmediate: Boolean(forceImmediate || terminateAll),
        syncTerminate: Boolean(terminateAll)
      });
    } else if (wantRestart && stoppingProcs.size === 0 && isEnabled()) {
      pendingStart = false;
      const delay = pendingStartDelayMs !== null ? pendingStartDelayMs : restartGraceMs;
      pendingStartDelayMs = null;
      scheduleStart(delay);
    }
    if (terminateAll) {
      for (const lingering of [...stoppingProcs]) {
        if (lingering === old) continue;
        try { lingering.stdin?.end?.(); } catch {}
        if (platform === 'win32') {
          forceTerminateChild(lingering, { sync: true });
          destroyChildStreams(lingering);
          cleanupChildSettingsDir(lingering);
        } else {
          try { signalChild(lingering, 'SIGTERM'); } catch {}
        }
      }
    }
  }

  function scheduleStart(delayMs) {
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (isEnabled()) {
        if (!ensureStarted()) flushQueueUncompleted();
      } else {
        flushQueueUncompleted();
      }
    }, delayMs);
    if (typeof restartTimer.unref === 'function') restartTimer.unref();
  }

  function tryRetryTransientStartup(rawMsg, { isExiting = false } = {}) {
    const limit = Math.max(0, Number(maxTransientStartupRetries) || 0);
    if (!isEnabled() || transientStartupRetries >= limit || !isTransientStartupNetworkError(rawMsg)) {
      return false;
    }
    transientStartupRetries += 1;
    const delay = Math.max(0, Number(transientStartupRetryDelayMs) || 0);
    if (isExiting) {
      if (stoppingProcs.size > 0) {
        pendingStart = true;
        pendingStartDelayMs = delay;
      } else {
        scheduleStart(delay);
      }
    } else {
      stop({ wantRestart: true, preserveQueue: true, restartDelayMs: delay });
    }
    return true;
  }

  function restart({ preserveQueue = false } = {}) {
    const enabled = isEnabled();
    stop({ wantRestart: enabled, preserveQueue: Boolean(preserveQueue && enabled) });
  }

  function sendWarmup() {
    if (pending || warmed || !proc) return;
    const owner = proc;
    const warmupPrompt = `${PROMPT_SUGGEST_SYSTEM_INSTRUCTION}\n\n收到以上规则请只回复：OK`;
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.isWarmup && pending.owner === owner) {
        pending = null;
        restart({ preserveQueue: queue.length > 0 });
      }
    }, WARMUP_TIMEOUT_MS);

    pending = {
      owner,
      model: activeModel || getTargetModel(),
      isWarmup: true,
      settled: true,
      chunks: [],
      resolve: () => {},
      timer
    };

    try {
      owner.stdin.write(JSON.stringify({ event: 'user', message: { content: warmupPrompt } }) + '\n');
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) pending = null;
      if (proc === owner) restart({ preserveQueue: queue.length > 0 });
    }
  }

  function drain() {
    if (pending || !warmed || queue.length === 0) return;
    const runModel = activeModel || getTargetModel();
    while (queue.length > 0 && !queue[0].force && queue[0].cacheFingerprint) {
      const hitKey = makeCacheKey(runModel, queue[0].cacheFingerprint);
      if (!cache.has(hitKey)) break;
      const hit = queue.shift();
      hit.resolve({ completed: true, text: cache.get(hitKey), model: runModel, fromCache: true });
    }
    if (queue.length === 0) return;
    if (!proc || proc.killed || proc.exitCode !== null) {
      ensureStarted();
      return;
    }
    const owner = proc;
    const item = queue.shift();
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.owner === owner && pending.resolve === item.resolve) {
        const cur = pending;
        pending = null;
        if (!cur.settled) {
          cur.settled = true;
          item.resolve({ completed: false, text: '' });
        }
        restart();
      }
    }, turnTimeoutMs);

    pending = {
      owner,
      model: runModel,
      isWarmup: false,
      settled: false,
      chunks: [],
      resolve: item.resolve,
      timer
    };

    try {
      owner.stdin.write(JSON.stringify({ event: 'user', message: { content: item.promptText } }) + '\n');
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) {
        pending.settled = true;
        pending = null;
      }
      item.resolve({ completed: false, text: '' });
      if (proc === owner) restart();
    }
  }

  function ensureStarted({ refreshBin = false } = {}) {
    if (!isEnabled()) return false;
    const model = getTargetModel();
    if (invalidModel && invalidModel !== model) {
      clearInvalidModelState();
      clearWorkerError();
    }
    if (isCurrentModelInvalid(model)) {
      flushQueueUncompleted({
        modelInvalid: true,
        invalidModel,
        errorReason: invalidModelReason
      });
      return false;
    }
    if (proc && !proc.killed && proc.exitCode === null) {
      if (activeModel === model) return true;
      // Model changed: retire old worker and wait for exit before spawning the replacement
      clearWorkerError();
      stop({ wantRestart: true });
      return true;
    }
    if (stoppingProcs.size > 0) {
      pendingStart = true;
      return true;
    }
    if (starting) return true;
    const bin = getAgyBin({ refresh: refreshBin });
    if (!bin) {
      flushQueueUncompleted();
      return false;
    }

    starting = true;
    pendingStart = false;
    activeModel = model;
    ready = false;
    warmed = false;
    turns = 0;

    let child;
    let settingsTempDir = '';
    const isWin = platform === 'win32';
    try {
      const extraPath = isWin
        ? ''
        : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
      const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
      const effortFlag = extractExplicitEffortFromModelId(model);
      let settingsArg = PROMPT_SUGGEST_AGY_SETTINGS_JSON;
      if (useShell) {
        settingsTempDir = fs.mkdtempSync(path.join(tmpDir || os.tmpdir(), 'ag-agy-settings-'));
        const settingsFile = path.join(settingsTempDir, 'settings.json');
        fs.writeFileSync(settingsFile, PROMPT_SUGGEST_AGY_SETTINGS_JSON, { encoding: 'utf8', mode: 0o600 });
        settingsArg = /[\s&()^%!;,=]/.test(settingsFile) ? `"${settingsFile}"` : settingsFile;
      }
      const spawnArgs = ['--model', model];
      if (effortFlag) {
        spawnArgs.push('--effort', effortFlag);
      }
      spawnArgs.push(
        '--settings',
        settingsArg,
        '--disable-slash-commands',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json'
      );
      const spawnOpts = {
        cwd: os.tmpdir(),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: useShell,
        windowsHide: true,
        env: {
          ...process.env,
          PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
        }
      };
      if (!isWin) spawnOpts.detached = true;
      child = spawnImpl(bin, spawnArgs, spawnOpts);
    } catch (err) {
      removeSettingsTempDir(settingsTempDir);
      invalidateAgyBinIfMissing(err);
      if (err && err.code !== 'ENOENT') {
        lastError = summarizeWorkerError(err.message || 'Failed to spawn agy');
        errorCode = classifyWorkerError(lastError);
      }
      starting = false;
      flushQueueUncompleted();
      return false;
    }

    if (!isWin) detachedChildren.add(child);
    if (settingsTempDir) childSettingsDirs.set(child, settingsTempDir);
    childBins.set(child, bin);
    proc = child;
    starting = false;
    lastSpawnAt = now();
    let childBuf = '';
    let childStderrTail = '';
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => {
        const s = String(chunk || '');
        if (!s) return;
        childStderrTail = (childStderrTail + s).slice(-1024);
      });
    } else if (child.stderr && typeof child.stderr.resume === 'function') {
      child.stderr.resume();
    }

    child.stdout.on('data', (chunk) => {
      if (proc !== child) return;
      childBuf += chunk.toString('utf8');
      const lines = childBuf.split('\n');
      childBuf = lines.pop() || '';
      for (const line of lines) {
        if (proc !== child) return;
        if (!line.trim()) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }
        const rawCid =
          (typeof evt.conversation_id === 'string' && evt.conversation_id) ||
          (evt.init && typeof evt.init.conversation_id === 'string' && evt.init.conversation_id) ||
          (evt.step_update && typeof evt.step_update.conversation_id === 'string' && evt.step_update.conversation_id) ||
          (evt.result && typeof evt.result.conversation_id === 'string' && evt.result.conversation_id) ||
          '';
        if (rawCid) recordChildConversationId(child, rawCid);

        if (evt.event === 'init') {
          ready = true;
          sendWarmup();
        } else if (evt.event === 'step_update') {
          const su = evt.step_update;
          if (isDisallowedStepUpdate(su)) {
            const cur = pending && pending.owner === child ? pending : null;
            const wasWarmup = Boolean(cur && cur.isWarmup);
            if (cur) {
              pending = null;
              clearTimeout(cur.timer);
              if (!cur.settled) {
                cur.settled = true;
                cur.resolve({ completed: false, text: '' });
              }
            }
            if (wasWarmup) {
              lastError = 'agy attempted disallowed tool call during warmup';
              errorCode = 'worker_error';
              stop({ wantRestart: false, preserveQueue: false, forceImmediate: true });
            } else {
              const keepQueued = queue.length > 0 && isEnabled();
              stop({ wantRestart: isEnabled(), preserveQueue: keepQueued, forceImmediate: true });
            }
            return;
          }
          if (su && su.step_type === 'agent_response' && pending && pending.owner === child) {
            if (su.text_delta) pending.chunks.push(String(su.text_delta));
            if (su.state === 'DONE' && !pending.settled && pending.chunks.length > 0) {
              pending.settled = true;
              pending.resolve({
                completed: true,
                text: pending.chunks.join('').trim(),
                model: pending.model || activeModel
              });
            }
          }
        } else if (evt.event === 'result') {
          const cur = pending && pending.owner === child ? pending : null;
          const resStatus = String((evt.result && evt.result.status) || '').toUpperCase();
          const resErrText = String((evt.result && evt.result.error) || evt.error || '').trim();
          const hasErr = Boolean(
            evt.is_error ||
              resStatus === 'ERROR' ||
              (evt.result && (evt.result.is_error || (resErrText && !evt.result.response)))
          );
          if (cur) {
            pending = null;
            clearTimeout(cur.timer);
            if (!cur.settled) {
              cur.settled = true;
              const raw = String((evt.result && evt.result.response) || cur.chunks.join('') || '').trim();
              cur.resolve({ completed: !hasErr, text: hasErr ? '' : raw, model: cur.model || activeModel });
            }
          }
          if (hasErr && (!ready || (cur && cur.isWarmup))) {
            const errMsg = resErrText || childStderrTail || 'agy worker failed during startup';
            if (isInvalidModelError(errMsg)) {
              markInvalidModel(activeModel || model, errMsg);
              stop({ wantRestart: false, preserveQueue: false });
              flushQueueUncompleted({
                modelInvalid: true,
                invalidModel,
                errorReason: invalidModelReason
              });
              return;
            }
            if (tryRetryTransientStartup(errMsg, { isExiting: false })) {
              return;
            }
            lastError = summarizeWorkerError(errMsg);
            errorCode = classifyWorkerError(errMsg);
            consecutiveFastExits += 1;
            if (consecutiveFastExits >= 4) {
              stop({ wantRestart: false, preserveQueue: false });
            } else {
              const baseMs = Math.max(10, Number(crashBackoffBaseMs) || 800);
              const backoffMs = Math.min(15000, baseMs * Math.pow(2, Math.max(0, consecutiveFastExits - 1)));
              stop({ wantRestart: isEnabled(), preserveQueue: queue.length > 0 && isEnabled(), restartDelayMs: backoffMs });
            }
            return;
          }
          if (!warmed) {
            if (ready && (!cur || cur.isWarmup) && !hasErr) {
              warmed = true;
              consecutiveFastExits = 0;
              clearWorkerError();
            } else {
              continue;
            }
          } else {
            turns += 1;
            consecutiveFastExits = 0;
          }
          if (turns >= maxTurnsPerWorker) {
            restart({ preserveQueue: true });
            return;
          }
          drain();
        }
      }
    });

    child.on('error', (err) => {
      invalidateAgyBinIfMissing(err);
      if (child.pid === undefined || (err && err.code === 'ENOENT')) {
        cleanupChildSettingsDir(child);
      }
      if (proc !== child) return;
      if (err && err.code !== 'ENOENT') {
        lastError = summarizeWorkerError(err.message || childStderrTail);
        errorCode = classifyWorkerError(err.message || childStderrTail);
      }
      stop();
    });
    child.on('exit', (code, signal) => {
      destroyChildStreams(child);
      cleanupChildSettingsDir(child);
      cleanupChildConversation(child);
      if (proc !== child) return;
      const wasWarmed = warmed;
      const exitedModel = activeModel;
      const uptimeMs = lastSpawnAt > 0 ? now() - lastSpawnAt : 0;
      ready = false;
      warmed = false;
      proc = null;
      const errHint = childStderrTail.replace(/\s+/g, ' ').trim();
      const modelFailed = isInvalidModelError(errHint);
      if (modelFailed) {
        markInvalidModel(exitedModel, errHint);
      }
      if (pending && pending.owner === child) {
        const cur = pending;
        pending = null;
        clearTimeout(cur.timer);
        if (!cur.settled) {
          cur.settled = true;
          cur.resolve(
            modelFailed
              ? { completed: false, text: '', modelInvalid: true, invalidModel, errorReason: invalidModelReason }
              : { completed: false, text: '' }
          );
        }
      }
      if (modelFailed) {
        flushQueueUncompleted({
          modelInvalid: true,
          invalidModel,
          errorReason: invalidModelReason
        });
        return;
      }
      if (!wasWarmed && errHint && tryRetryTransientStartup(errHint, { isExiting: true })) {
        return;
      }
      if (!wasWarmed || uptimeMs < 15000) {
        consecutiveFastExits += 1;
        if (errHint || (typeof code === 'number' && code !== 0)) {
          lastError = summarizeWorkerError(errHint || `agy exited (${signal || `code ${code}`})`);
          errorCode = classifyWorkerError(errHint || lastError);
          console.warn(
            `[PromptSuggest] Worker exited early (code=${code ?? 'null'}, signal=${signal || 'none'}, streak=${consecutiveFastExits})${errHint ? `: ${errHint.slice(-200)}` : ''}`
          );
        }
      } else {
        consecutiveFastExits = 0;
      }
      if (queue.length > 0 && isEnabled()) {
        if (consecutiveFastExits >= 4) {
          flushQueueUncompleted();
        } else {
          const baseMs = Math.max(10, Number(crashBackoffBaseMs) || 800);
          const backoffMs = Math.min(15000, baseMs * Math.pow(2, Math.max(0, consecutiveFastExits - 1)));
          scheduleStart(backoffMs);
        }
      } else if (queue.length > 0) {
        flushQueueUncompleted();
      }
    });

    return true;
  }

  function syncState({ refreshBin = false } = {}) {
    if (!isEnabled()) {
      clearWorkerError();
      stop();
      return;
    }
    ensureStarted({ refreshBin });
  }

  async function suggestWithMeta({
    fingerprint = '',
    conversationId = '',
    conversationsDir = '',
    scopeId = '',
    initialGoal = '',
    recentHistory = [],
    justCompacted = false,
    force = false,
    manual = false,
    lastUser = '',
    lastAssistant = ''
  } = {}) {
    if (!isEnabled()) {
      return { completed: false, suggestion: '' };
    }
    const targetModel = getTargetModel();
    if (invalidModel && invalidModel !== targetModel) {
      clearInvalidModelState();
      clearWorkerError();
    }
    if (isCurrentModelInvalid(targetModel)) {
      return {
        completed: false,
        suggestion: '',
        modelInvalid: true,
        invalidModel,
        errorReason: invalidModelReason
      };
    }

    const startedAt = now();
    const shortCid =
      String(conversationId || '')
        .replace(/[^a-zA-Z0-9._:/-]/g, '')
        .slice(0, 8) || 'none';

    const domLastUser = String(lastUser || '').trim();
    const domLastAssistant = String(lastAssistant || '').trim();
    const domInitialGoal = String(initialGoal || '').trim();
    const domRecentHistory = Array.isArray(recentHistory) ? recentHistory : [];
    const DatabaseSyncImpl = typeof getDatabaseSync === 'function' ? getDatabaseSync() : null;
    const dbCtx =
      conversationId && conversationsDir && DatabaseSyncImpl
        ? extractConversationContextFromDb(conversationId, conversationsDir, { DatabaseSyncImpl })
        : null;

    let effectiveInitialGoal = domInitialGoal;
    let effectiveCompactionSummary = '';
    let effectiveRecentHistory = domRecentHistory;
    let effectiveLastUser = domLastUser;
    let effectiveLastAssistant = domLastAssistant;
    let effectiveJustCompacted = Boolean(justCompacted);
    let cacheFingerprint = String(fingerprint || '').trim();
    let ctxSource = 'dom';

    if (dbCtx) {
      if (!manual && dbCtx.hasActiveSteps) {
        return { completed: false, suggestion: '' };
      }
      const dbLagsBehindDom = Boolean(
        domLastAssistant &&
          (dbCtx.hasPendingUserTurn || (!dbCtx.lastAssistant && !dbCtx.justCompacted))
      );
      ctxSource = dbLagsBehindDom ? 'db+dom' : 'db';
      effectiveInitialGoal = dbCtx.initialGoal || domInitialGoal;
      effectiveCompactionSummary = dbCtx.compactionSummary || '';
      if (dbLagsBehindDom) {
        // Preserve DB full history/compaction summary while using freshly rendered DOM final turn
        const mergedHistory = [...(dbCtx.recentHistory || [])];
        if (dbCtx.lastAssistant) {
          mergedHistory.push({
            user: safeSliceTail(dbCtx.lastUser, 260),
            assistant: truncateHeadTail(dbCtx.lastAssistant, 380, 120, 260)
          });
        }
        effectiveRecentHistory = mergedHistory.slice(-3);
        effectiveLastUser = domLastUser || dbCtx.latestUserText || dbCtx.lastUser;
        effectiveLastAssistant = domLastAssistant;
        effectiveJustCompacted = false;
        if (fingerprint) {
          cacheFingerprint = `${fingerprint}|${dbCtx.dbRevision}`;
        }
      } else {
        effectiveRecentHistory = dbCtx.recentHistory || [];
        effectiveLastUser = dbCtx.lastUser || domLastUser;
        effectiveLastAssistant = dbCtx.lastAssistant || domLastAssistant;
        effectiveJustCompacted = Boolean(dbCtx.justCompacted || justCompacted);
        cacheFingerprint = `db:${conversationId}:${dbCtx.dbRevision}`;
      }
    }

    const compactMode = effectiveJustCompacted
      ? 'just'
      : effectiveCompactionSummary
      ? 'summary'
      : 'none';
    const histLabel = `${effectiveRecentHistory.length}${effectiveInitialGoal ? '+goal' : ''}`;
    const logMetric = ({ usedModel = targetModel, cacheState, promptChars = 0, outLen = 0, status }) => {
      const elapsedMs = Math.max(0, Math.round(now() - startedAt));
      console.log(
        `[PromptSuggest] cid=${shortCid} model=${usedModel} src=${ctxSource} cache=${cacheState} compact=${compactMode} hist=${histLabel} chars=${promptChars} outLen=${outLen} manual=${manual ? 1 : 0} status=${status} ms=${elapsedMs}`
      );
    };

    const hasUsableContext = Boolean(
      effectiveLastAssistant ||
        effectiveCompactionSummary ||
        (manual && (effectiveLastUser || effectiveInitialGoal || effectiveRecentHistory.length > 0))
    );
    if (!hasUsableContext) {
      return { completed: false, suggestion: '' };
    }

    const initialCacheKey = makeCacheKey(targetModel, cacheFingerprint);
    if (!force && initialCacheKey && cache.has(initialCacheKey)) {
      const cachedText = cache.get(initialCacheKey);
      logMetric({
        cacheState: 'hit',
        promptChars: 0,
        outLen: cachedText.length,
        status: cachedText ? 'ok' : 'empty'
      });
      return { completed: true, suggestion: cachedText };
    }

    requestSeq += 1;
    const effectiveScope = String(scopeId || conversationId || '').trim();
    const promptText = buildPromptSuggestionPrompt({
      conversationId,
      turnSeq: requestSeq,
      initialGoal: effectiveInitialGoal,
      compactionSummary: effectiveCompactionSummary,
      recentHistory: effectiveRecentHistory,
      justCompacted: effectiveJustCompacted,
      lastUser: effectiveLastUser,
      lastAssistant: effectiveLastAssistant
    });

    const outcome = await new Promise((resolve) => {
      if (!ensureStarted()) {
        resolve(
          isCurrentModelInvalid()
            ? { completed: false, text: '', modelInvalid: true, invalidModel, errorReason: invalidModelReason }
            : { completed: false, text: '' }
        );
        return;
      }
      // Supersede older queued requests ONLY for the same pane slot / scope so split-screen panes do not drop each other.
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].scopeKey === effectiveScope) {
          const [dropped] = queue.splice(i, 1);
          dropped.resolve({ completed: false, text: '' });
        }
      }
      const cap = Math.max(1, Number(maxQueueSize) || MAX_QUEUE_SIZE);
      while (queue.length >= cap) {
        const evicted = queue.shift();
        evicted.resolve({ completed: false, text: '' });
      }
      queue.push({
        scopeKey: effectiveScope,
        fingerprint,
        cacheFingerprint,
        force: Boolean(force),
        promptText,
        resolve
      });
      if (warmed) drain();
    });

    if (outcome && outcome.modelInvalid) {
      logMetric({
        usedModel: outcome.invalidModel || invalidModel || targetModel,
        cacheState: force ? 'bypass' : 'miss',
        promptChars: promptText.length,
        outLen: 0,
        status: 'model_invalid'
      });
      return {
        completed: false,
        suggestion: '',
        modelInvalid: true,
        invalidModel: outcome.invalidModel || invalidModel || targetModel,
        errorReason: outcome.errorReason || invalidModelReason
      };
    }

    if (outcome && outcome.fromCache) {
      const cachedText = typeof outcome.text === 'string' ? outcome.text : '';
      logMetric({
        usedModel: outcome.model || targetModel,
        cacheState: 'hit',
        promptChars: promptText.length,
        outLen: cachedText.length,
        status: cachedText ? 'ok' : 'empty'
      });
      return {
        completed: true,
        suggestion: cachedText
      };
    }
    const completed = Boolean(outcome && outcome.completed);
    const raw = outcome && typeof outcome.text === 'string' ? outcome.text : '';
    const suggestion = completed ? cleanPromptSuggestionText(raw) : '';
    const usedModel = (outcome && outcome.model) || targetModel;
    const storeCacheKey = makeCacheKey(usedModel, cacheFingerprint);
    if (completed && storeCacheKey) {
      if (cache.size >= CACHE_LIMIT) {
        const oldestKey = cache.keys().next().value;
        cache.delete(oldestKey);
      }
      cache.set(storeCacheKey, suggestion);
    }
    logMetric({
      usedModel,
      cacheState: force ? 'bypass' : 'miss',
      promptChars: promptText.length,
      outLen: suggestion.length,
      status: !completed ? 'incomplete' : suggestion ? 'ok' : 'empty'
    });
    return { completed, suggestion };
  }

  async function suggest(params = {}) {
    const res = await suggestWithMeta(params);
    return res.suggestion;
  }

  async function listModels({ force = false } = {}) {
    const curMs = now();
    const bin = getAgyBin({ refresh: force });
    if (!bin) {
      return {
        available: false,
        fetched: false,
        families: DEFAULT_MODEL_FAMILIES
      };
    }
    if (!force && modelsCache && curMs - modelsCacheAt < MODELS_CACHE_TTL_MS) {
      return {
        available: true,
        fetched: true,
        cached: true,
        families: modelsCache
      };
    }
    if (modelsInFlight) return modelsInFlight;

    modelsInFlight = (async () => {
      try {
        const isWin = platform === 'win32';
        const extraPath = isWin
          ? ''
          : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
        const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
        const { stdout } = await execFileImpl(bin, ['models'], {
          cwd: os.tmpdir(),
          timeout: MODELS_FETCH_TIMEOUT_MS,
          maxBuffer: 512 * 1024,
          shell: useShell,
          windowsHide: true,
          env: {
            ...process.env,
            PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
          }
        });
        const parsed = parseAgyModelsOutput(stdout);
        if (parsed.length > 0) {
          modelsCache = parsed;
          modelsCacheAt = now();
          const curTarget = getTargetModel();
          if (!isModelPresentInFamilies(curTarget, parsed)) {
            invalidModel = curTarget;
            if (!invalidModelReason) {
              invalidModelReason = `Model "${curTarget}" is no longer listed in agy models`;
            }
          } else if (invalidModel === curTarget) {
            clearInvalidModelState();
          }
          return {
            available: true,
            fetched: true,
            cached: false,
            families: parsed
          };
        }
      } catch (err) {
        invalidateAgyBinIfMissing(err);
        if (err && err.code === 'ENOENT') {
          return {
            available: false,
            fetched: false,
            families: modelsCache || DEFAULT_MODEL_FAMILIES
          };
        }
      }
      return {
        available: true,
        fetched: false,
        families: modelsCache || DEFAULT_MODEL_FAMILIES
      };
    })();

    try {
      return await modelsInFlight;
    } finally {
      modelsInFlight = null;
    }
  }

  return {
    syncState,
    suggest,
    suggestWithMeta,
    stop,
    listModels,
    getStatus: ({ refresh = false } = {}) => {
      const targetModel = getTargetModel();
      const isInvalid = isCurrentModelInvalid(targetModel);
      return {
        available: Boolean(getAgyBin({ refresh })),
        running: Boolean(proc && !proc.killed && proc.exitCode === null),
        starting: Boolean(starting || (stoppingProcs.size > 0 && pendingStart) || restartTimer),
        stoppingCount: stoppingProcs.size,
        ready,
        warmed,
        turns,
        activeModel,
        targetModel,
        modelInvalid: isInvalid,
        invalidModel: isInvalid ? invalidModel : '',
        invalidModelReason: isInvalid ? invalidModelReason : '',
        errorCode: isInvalid ? 'invalid_model' : errorCode,
        lastError: isInvalid ? invalidModelReason : lastError,
        cacheSize: cache.size
      };
    }
  };
}
