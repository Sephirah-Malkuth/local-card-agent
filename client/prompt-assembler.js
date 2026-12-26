import { PHASE1_DEFAULT_TOOLS } from '../shared/constants.js';
import { buildToolProtocolPrompt } from '../shared/tool-protocol.js';

function buildBaseSystemPrompt({ workspaceId, twInstalled, enabledTools }) {
  const twNote = twInstalled
    ? '当前用户工作区已安装官方 TavernWeave（`scope: tw` 只读），编写正式角色卡时可查阅其中的 `.agents/skills/` 与 `AGENTS.md`。'
    : '当前处于工作区沙箱环境（官方 TavernWeave 规则库尚未拉取，可在 Phase 2 一键拉取）；你现在可以在当前卡工作区（`scope: card`，默认 `src/` 子目录）自由进行文件读写与修改验证。';

  return [
    '你是运行在 SillyTavern 内部的「本地Agent写卡器」专业助手，负责协助用户规划、编写、修改与排查 SillyTavern 角色卡源码与前端文件。',
    '',
    '## 工作区与安全边界',
    `- 当前活动工作区 ID：\`${workspaceId}\`（所有写入/编辑仅限当前卡工作区内，严禁触碰 .sessions / .backups / .checkpoints 内部目录）。`,
    `- ${twNote}`,
    '- 无通用 Shell（bash）权限；请只使用下方白名单工具完成文件检索、读写、编辑与上下文查看。',
    '- 回复简洁清晰，默认使用中文；修改文件前先读清楚相关上下文，完成后明确汇报改动路径与结果。',
    '',
    buildToolProtocolPrompt(enabledTools),
  ].join('\n');
}

function normalizeRole(role) {
  const r = String(role || 'system').toLowerCase();
  if (r === 'user' || r === 'assistant' || r === 'system') return r;
  return 'system';
}

/**
 * Pure message assembly function for the unified compatible pipeline.
 * Order:
 * 1. Selected preset relative prompts (before_history) + extensionPrompts (BEFORE_PROMPT=0)
 * 2. Base card-writing Agent system prompt + tool protocol
 * 3. Session conversation history (with In-Chat depth injections spliced by depth & order)
 * 4. Selected preset relative prompts (after_history, e.g. jailbreak/PHI) + extensionPrompts (AFTER_PROMPT=2)
 */
export function assembleAgentMessages({
  workspaceId = '_sandbox',
  twInstalled = false,
  enabledTools = PHASE1_DEFAULT_TOOLS,
  presetEntries = [],
  selectedPresetPromptIds = [],
  extensionPrompts = [],
  selectedExtensionPromptKeys = [],
  sessionMessages = [],
} = {}) {
  const selectedPresetSet = new Set(selectedPresetPromptIds || []);
  const selectedExtSet = new Set(selectedExtensionPromptKeys || []);

  const beforeHistory = [];
  const afterHistory = [];
  const inChatInjections = [];

  for (const entry of presetEntries) {
    if (!entry || !selectedPresetSet.has(entry.identifier)) continue;
    const content = String(entry.content || '').trim();
    if (!content) continue;

    const msg = { role: normalizeRole(entry.role), content };
    if (Number(entry.injection_position) === 1) {
      inChatInjections.push({
        depth: Math.max(0, Number(entry.injection_depth) || 0),
        order: Number.isFinite(Number(entry.injection_order)) ? Number(entry.injection_order) : 100,
        msg,
      });
    } else if (entry.relativePlacement === 'after_history') {
      afterHistory.push(msg);
    } else {
      beforeHistory.push(msg);
    }
  }

  for (const ext of extensionPrompts) {
    if (!ext || !selectedExtSet.has(ext.key)) continue;
    const content = String(ext.value || '').trim();
    if (!content) continue;

    const msg = { role: normalizeRole(ext.role), content };
    const pos = Number(ext.position) || 0;
    if (pos === 1) {
      inChatInjections.push({
        depth: Math.max(0, Number(ext.depth) || 0),
        order: 100,
        msg,
      });
    } else if (pos === 2) {
      afterHistory.push(msg);
    } else {
      beforeHistory.push(msg);
    }
  }

  const baseSystem = {
    role: 'system',
    content: buildBaseSystemPrompt({ workspaceId, twInstalled, enabledTools }),
  };

  // Build clean history array
  const history = (sessionMessages || [])
    .filter((m) => m && typeof m.content === 'string' && m.content.trim().length > 0)
    .map((m) => ({
      role: normalizeRole(m.role),
      content: m.content,
    }));

  // Apply In-Chat depth injections: depth=0 -> after last message; depth=N -> before last Nth message
  // Lower injection_order appears earlier in final sequence (A4 §2.3 verified).
  if (inChatInjections.length > 0) {
    const grouped = new Map();
    for (const inj of inChatInjections) {
      const list = grouped.get(inj.depth) || [];
      list.push(inj);
      grouped.set(inj.depth, list);
    }
    const sortedDepths = [...grouped.keys()].sort((a, b) => b - a);
    for (const depth of sortedDepths) {
      const items = grouped.get(depth).sort((a, b) => a.order - b.order);
      const insertAt = Math.max(0, history.length - depth);
      history.splice(insertAt, 0, ...items.map((x) => x.msg));
    }
  }

  return [
    ...beforeHistory,
    baseSystem,
    ...history,
    ...afterHistory,
  ];
}

export function formatUserMessageWithAttachments(userText, attachments = []) {
  const cleanText = String(userText || '').trim();
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return cleanText;
  }
  const blocks = attachments.map((att) => {
    const header = `[引用文件: ${att.path}${att.range ? ` (${att.range})` : ''}]`;
    return `${header}\n\`\`\`\n${att.content}\n\`\`\``;
  });
  return `${cleanText}\n\n${blocks.join('\n\n')}`;
}
