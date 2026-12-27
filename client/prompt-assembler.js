import {
  DEFAULT_LIMITS,
  PERMISSION_MODES,
  PHASE1_DEFAULT_TOOLS,
  isValidImageDataUrl,
  normalizeMessageContentForUpstream,
} from '../shared/constants.js';
import { buildToolProtocolPrompt } from '../shared/tool-protocol.js';

/**
 * 100% original lightweight CCV3 card-writing fallback checklist.
 * Activated ONLY when `!twInstalled && enableBuiltinChecklist === true`;
 * automatically yields whenever official TavernWeave (`tw-workspace`) is installed.
 */
export const BUILTIN_CCV3_CHECKLIST_MARKDOWN = [
  '## 内置轻量 CCV3 写卡速查清单（未安装官方 TW 时的兜底参考）',
  '1. **工作区源码结构（`src/`）**：`card.json`（角色名/标签/版本/扩展元数据）、`description.md`、`personality.md`、`scenario.md`、`mes_example.md`、`greetings/manifest.json` + `greetings/*.md`、`worldbook/meta.json` + `worldbook/entries/*.md`、`regex/manifest.json` + `regex/*.json`、`assets/`。',
  '2. **CCV3 结构必填项**：`data.name` 不可为空；建议补齐 `first_mes`；`extensions` 与 `character_book.extensions` 必须为 JSON 对象；世界书条目 `id` 不可重复，非常驻（`constant: false`）启用条目必须配置 `keys`。',
  '3. **SillyTavern 世界书 `extensions.position` 权威枚举（0–7）**：`0=before_char`（角色定义前）、`1=after_char`（角色定义后）、`2=before_an`（作者注释前）、`3=after_an`（作者注释后）、`4=at_depth`（聊天深度 `@D`，配合 `depth`/`role`）、`5=before_em`（示例对话前）、`6=after_em`（示例对话后）、`7=outlet`（插槽）。',
  '4. **宏与前端代码保护**：原样保留 `{{char}}`、`{{user}}`、`{{getvar::...}}`、`<%_ ... _%>` 等宏语法；写 HTML/CSS/JS 时直接用工具原始多行块，不要做 JSON 转义。',
  '5. **改后必检闭环**：编写或修改酒馆局部正则后，先用 `test_regex` 沙盒工具用真实样例验证匹配与替换；准备回写酒馆前先运行 `run_tw_card`（`subcommand: check`）确认结构零报错。',
].join('\n');

export function buildBaseSystemPrompt({
  workspaceId = '_sandbox',
  twInstalled = false,
  enabledTools = PHASE1_DEFAULT_TOOLS,
  subagentPool = [],
  isSubagent = false,
  permissionMode = PERMISSION_MODES.WORKSPACE_AUTO,
  customSystemPrompt = '',
  enableBuiltinChecklist = false,
} = {}) {
  const twNote = twInstalled
    ? '当前用户工作区已安装官方 TavernWeave（`scope: tw` 只读），编写正式角色卡时可查阅其中的 `.agents/skills/` 与 `AGENTS.md`。'
    : '当前用户尚未拉取官方 TavernWeave 规则库（可在设置「TW 官方工作区」一键 0 Token 拉取）；你现在可以在当前卡工作区（`scope: card`，默认 `src/` 子目录）自由进行文件读写与结构校验。';

  const roleHeader = isSubagent
    ? '你是「本地Agent写卡器」派发的受控单层辅助子代理（嵌套深度 = 1，禁止再次派发子代理）。请专注高效地完成主代理委派的具体子任务，并输出清晰、可直接汇总的结果。'
    : '你是运行在 SillyTavern 内部的「本地Agent写卡器」专业助手，负责协助用户规划、编写、修改与排查 SillyTavern 角色卡源码与前端文件。';

  const isReadOnly = permissionMode === PERMISSION_MODES.READ_ONLY;
  const permissionLine = isReadOnly
    ? `- 当前处于「纯只读问答（read_only）」权限模式：工作区 \`${workspaceId}\` 下完全禁写，已屏蔽 write_file / edit_file / run_tw_card，仅可只读检索源码、查看上下文并输出分析或代码片段建议。`
    : `- 当前活动工作区 ID：\`${workspaceId}\`（所有写入/编辑仅限当前卡工作区内，严禁触碰 .sessions / .backups / .checkpoints / .baseline / .meta.json 内部目录与元数据）。`;

  const sections = [
    roleHeader,
    '',
    '## 工作区与安全边界',
    permissionLine,
    `- ${twNote}`,
    '- 无通用 Shell（bash）权限；请只使用下方白名单工具完成文件检索、读写、编辑与上下文查看。',
    '- 回复简洁清晰，默认使用中文；修改文件前先读清楚相关上下文，完成后明确汇报改动路径与结果。',
  ];

  // Built-in lightweight CCV3 checklist automatically yields whenever official TW is installed
  if (!twInstalled && enableBuiltinChecklist) {
    sections.push('', BUILTIN_CCV3_CHECKLIST_MARKDOWN);
  }

  const trimmedCustom = typeof customSystemPrompt === 'string'
    ? customSystemPrompt.trim().slice(0, DEFAULT_LIMITS.CUSTOM_SYSTEM_PROMPT_MAX_CHARS)
    : '';
  if (trimmedCustom) {
    sections.push('', '## 用户自定义写卡附加指令', trimmedCustom);
  }

  sections.push('', buildToolProtocolPrompt(enabledTools, { subagentPool }));

  return sections.join('\n');
}

function normalizeRole(role) {
  const r = String(role || 'system').toLowerCase();
  if (r === 'user' || r === 'assistant' || r === 'system') return r;
  return 'system';
}

/**
 * Pure message assembly function for the unified compatible pipeline.
 * Order:
 * 1. Selected preset relative prompts (before_history)
 * 2. Base card-writing Agent system prompt + optional fallback checklist/custom instructions + tool protocol
 * 3. Session conversation history (with In-Chat depth injections spliced by depth & order)
 * 4. Selected preset relative prompts (after_history, e.g. jailbreak/PHI)
 */
export function assembleAgentMessages({
  workspaceId = '_sandbox',
  twInstalled = false,
  enabledTools = PHASE1_DEFAULT_TOOLS,
  subagentPool = [],
  isSubagent = false,
  permissionMode = PERMISSION_MODES.WORKSPACE_AUTO,
  customSystemPrompt = '',
  enableBuiltinChecklist = false,
  presetEntries = [],
  selectedPresetPromptIds = [],
  sessionMessages = [],
  resolveMediaUrl = null,
} = {}) {
  const selectedPresetSet = new Set(selectedPresetPromptIds || []);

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

  const baseSystem = {
    role: 'system',
    content: buildBaseSystemPrompt({
      workspaceId,
      twInstalled,
      enabledTools,
      subagentPool,
      isSubagent,
      permissionMode,
      customSystemPrompt,
      enableBuiltinChecklist,
    }),
  };

  // Build clean history array (preserves `content: string` when pure text;
  // emits standard OpenAI multimodal array ONLY when valid image_url parts exist)
  const history = [];
  for (const m of (sessionMessages || [])) {
    if (!m) continue;
    if (typeof m.content === 'string') {
      if (m.content.trim().length > 0) {
        history.push({ role: normalizeRole(m.role), content: m.content });
      }
      continue;
    }
    if (Array.isArray(m.content) && m.content.length > 0) {
      const normalized = normalizeMessageContentForUpstream(m.content, { resolveMediaUrl });
      if (typeof normalized === 'string') {
        if (normalized.trim().length > 0) {
          history.push({ role: normalizeRole(m.role), content: normalized });
        }
      } else if (Array.isArray(normalized) && normalized.length > 0) {
        history.push({ role: normalizeRole(m.role), content: normalized });
      }
    }
  }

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

  const imageAtts = [];
  const textAtts = [];
  for (const att of attachments) {
    if (!att || typeof att !== 'object') continue;
    if (att.kind === 'uploaded_image' && isValidImageDataUrl(att.dataUrl)) {
      if (imageAtts.length < DEFAULT_LIMITS.MULTIMODAL_MAX_IMAGES_PER_MSG) {
        imageAtts.push(att);
      }
    } else {
      textAtts.push(att);
    }
  }

  const textBlocks = textAtts.map((att) => {
    const label = att.label || att.path || '上下文引用';
    const kind = att.kind || 'file';
    if (kind === 'quick_edit_target') {
      const metaLine = att.metaSummary ? `\n元数据摘要：${att.metaSummary}` : '';
      return [
        `[定向单点快修目标: ${att.path}${att.range ? ` (${att.range})` : ''}]`,
        `说明：用户已锁定此目标文件并提供完整全文，除非确需查阅关联条目，请直接调用 edit_file 或 write_file 修改该文件，避免多余的 list_files / read_file 往返。${metaLine}`,
        '```',
        att.content,
        '```',
      ].join('\n');
    }
    const prefix = kind === 'file'
      ? `[引用文件: ${att.path}${att.range ? ` (${att.range})` : ''}]`
      : `[${label}${att.range ? ` (${att.range})` : ''}]`;
    return `${prefix}\n\`\`\`\n${att.content}\n\`\`\``;
  });

  const combinedText = [cleanText, ...textBlocks].filter(Boolean).join('\n\n');

  // Strict compatibility: when NO image attachments exist, always return plain `string`
  if (imageAtts.length === 0) {
    return combinedText;
  }

  const parts = [];
  parts.push({
    type: 'text',
    text: combinedText || '请查看我附加的图片内容并给出建议。',
  });
  for (const img of imageAtts) {
    parts.push({
      type: 'image_url',
      image_url: { url: img.dataUrl },
      name: String(img.path || 'image').slice(0, 120),
      mimeType: String(img.mimeType || 'image/png'),
      byteLength: Number(img.byteLength) || 0,
      ...(img.width ? { width: Number(img.width) } : {}),
      ...(img.height ? { height: Number(img.height) } : {}),
    });
  }
  return parts;
}
