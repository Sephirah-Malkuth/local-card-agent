import {
  DEFAULT_LIMITS,
  TOOL_NAMES,
} from '../../shared/constants.js';
import { ASSET_UPLOAD_ACCEPT_ATTR } from '../attachment-upload.js';
import { createSharedComposerPopovers } from '../composer-popovers.js';
import { createIcon } from '../icons.js';
import {
  inspectStContextSnapshot,
  readMvuVariablesSnapshot,
} from '../st-bridge.js';
import { estimateTokens, safeJsonPreview } from './message-renderer.js';

/**
 * Manages all chat composer popovers:
 * - Semantic Quick-Edit Target Picker (1-turn direct edit for greetings / worldbook / regex / core fields)
 * - `@` 5-item quick mentions & local file / asset upload menus
 * - Shared Model / Thinking / Context / Permission popovers via `../composer-popovers.js`
 */
export function createChatPopoverController({
  atPopover,
  textarea,
  hiddenUploadInput,
  hiddenAssetInput,
  apiClient,
  frontendInspector = null,
  getSettings,
  getWorkspaceId,
  isDestroyed,
  addAttachment,
  appendSystemNotice,
  syncPopoverButtonStates,
  syncComposerControls,
  syncContextRing,
  autoResizeTextarea,
  onOpenSettings,
  onSettingsChanged,
  onCloseGlobalPopovers,
}) {
  let atPopoverOpen = false;
  let atPopoverMode = 'root'; // 'root' | 'quick-edit' | 'files' | 'recent' | 'upload-asset' | 'model' | 'thinking' | 'context' | 'permission'
  let pendingAssetUploadMode = 'asset'; // 'cover' | 'asset'

  function close() {
    atPopoverOpen = false;
    atPopoverMode = 'root';
    shared.resetRefs();
    atPopover.style.display = 'none';
    syncPopoverButtonStates();
  }

  const shared = createSharedComposerPopovers({
    popoverEl: atPopover,
    apiClient,
    getSettings,
    isDestroyed,
    isActiveMode: (mode) => atPopoverOpen && atPopoverMode === mode,
    close,
    syncControls: syncComposerControls,
    syncContextRing,
    onOpenSettings,
    onSettingsChanged,
    onCompactSession: () => {
      close();
      textarea.value = '请基于目前已完成的工作和源码变动，输出一份精炼的阶段进展与待办摘要（列出已改动文件路径、核心设定与下一步计划），方便我开启新会话继续开发。';
      autoResizeTextarea();
      syncContextRing();
      textarea.focus();
    },
  });

  async function readFullQuickTargetFile(relPath) {
    const chunks = [];
    let startLine = 1;
    let totalLines = 0;
    let endLine = 0;
    for (let page = 0; page < 4; page += 1) {
      const readRes = await apiClient.executeTool(getWorkspaceId(), TOOL_NAMES.READ_FILE, {
        scope: 'card',
        path: relPath,
        start_line: startLine,
        line_count: DEFAULT_LIMITS.READ_MAX_LINES,
      });
      const out = readRes?.output;
      if (!out) break;
      totalLines = Number(out.total_lines) || totalLines;
      endLine = Number(out.end_line) || endLine;
      if (typeof out.content === 'string') chunks.push(out.content);
      if (!out.has_more) break;
      startLine = endLine + 1;
    }
    return {
      content: chunks.join('\n'),
      range: totalLines > 0 ? `L1-${endLine || totalLines}/${totalLines}` : '',
    };
  }

  async function openQuickEditPicker() {
    atPopoverMode = 'quick-edit';
    atPopover.innerHTML = '<div class="lca-muted" style="padding:8px;">正在读取当前角色卡结构（开场白 / 世界书 / 正则）...</div>';
    if (typeof apiClient?.listCardQuickTargets !== 'function') {
      openAtFilePicker();
      return;
    }
    try {
      const resp = await apiClient.listCardQuickTargets(getWorkspaceId());
      if (isDestroyed() || !atPopoverOpen || atPopoverMode !== 'quick-edit') return;
      atPopover.innerHTML = '';

      const backItem = document.createElement('button');
      backItem.type = 'button';
      backItem.className = 'lca-at-item';
      backItem.textContent = '← 返回快捷菜单';
      backItem.addEventListener('click', () => openRoot());
      atPopover.appendChild(backItem);

      const groups = Array.isArray(resp?.groups) ? resp.groups : [];
      if (groups.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'lca-muted';
        empty.style.padding = '8px';
        empty.textContent = '当前工作区尚未拆包角色卡，可先在「卡库」入库或新建空卡。';
        atPopover.appendChild(empty);
        return;
      }

      const tip = document.createElement('div');
      tip.className = 'lca-ctx-note';
      tip.style.padding = '4px 8px 6px';
      tip.textContent = '点选单个条目后将直接附带全文，Agent 可跳过全库扫描、1 轮直达原地修改：';
      atPopover.appendChild(tip);

      const listScroll = document.createElement('div');
      listScroll.style.maxHeight = '230px';
      listScroll.style.overflowY = 'auto';

      for (const grp of groups) {
        const grpHead = document.createElement('div');
        grpHead.className = 'lca-popover-head';
        grpHead.style.padding = '6px 8px 3px';
        grpHead.textContent = grp.label;
        listScroll.appendChild(grpHead);

        for (const item of grp.items || []) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'lca-at-item';
          const left = document.createElement('span');
          left.style.fontWeight = '500';
          left.textContent = item.label;
          const right = document.createElement('span');
          right.className = 'lca-muted';
          right.textContent = item.hint || item.path;
          btn.append(left, right);
          btn.addEventListener('click', async () => {
            close();
            try {
              const { content, range } = await readFullQuickTargetFile(item.path);
              if (isDestroyed()) return;
              const metaSummary = item.entryMeta
                ? `世界书条目 #${item.entryMeta.id}｜${item.entryMeta.constant ? '常驻' : `关键词: ${(item.entryMeta.keys || []).join(', ') || '无'}`}｜位置=${item.entryMeta.position}｜启用=${item.entryMeta.enabled ? '是' : '否'}（元数据位于 ${item.metaPath}）`
                : '';
              addAttachment({
                kind: 'quick_edit_target',
                path: item.path,
                range,
                label: `快修: ${item.label}`,
                chipLabel: `⚡快修:${item.label.slice(0, 14)}`,
                metaSummary,
                content,
                tokens: estimateTokens(content),
              });
              if (!textarea.value.trim()) {
                textarea.value = `请帮我修改「${item.label}」：`;
                autoResizeTextarea();
              }
              textarea.focus();
            } catch (err) {
              if (!isDestroyed()) appendSystemNotice(`读取快修目标失败：${err.message}`, true);
            }
          });
          listScroll.appendChild(btn);
        }
      }
      atPopover.appendChild(listScroll);
    } catch (err) {
      if (isDestroyed() || !atPopoverOpen || atPopoverMode !== 'quick-edit') return;
      atPopover.innerHTML = '';
      const errDiv = document.createElement('div');
      errDiv.className = 'lca-callout is-danger';
      errDiv.textContent = `无法读取单点快修列表：${err.message}`;
      atPopover.appendChild(errDiv);
    }
  }

  async function openAtFilePicker() {
    atPopoverMode = 'files';
    atPopover.innerHTML = '<div class="lca-muted" style="padding:8px;">正在列出当前工作区文件...</div>';
    try {
      const resp = await apiClient.executeTool(getWorkspaceId(), TOOL_NAMES.LIST_FILES, {
        scope: 'card',
        max_depth: 4,
      });
      if (isDestroyed() || !atPopoverOpen || atPopoverMode !== 'files') return;
      const files = (resp?.output?.entries || []).filter((e) => e.type === 'file');
      atPopover.innerHTML = '';
      const backItem = document.createElement('button');
      backItem.type = 'button';
      backItem.className = 'lca-at-item';
      backItem.textContent = '← 返回快捷菜单';
      backItem.addEventListener('click', () => openRoot());
      atPopover.appendChild(backItem);

      if (files.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'lca-muted';
        empty.style.padding = '8px';
        empty.textContent = '当前工作区暂无文件，你可以直接让 Agent 创建新文件。';
        atPopover.appendChild(empty);
        return;
      }

      for (const f of files.slice(0, 60)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lca-at-item';
        const left = document.createElement('span');
        left.textContent = f.path;
        const right = document.createElement('span');
        right.className = 'lca-muted';
        right.textContent = `${f.size || 0} B`;
        btn.append(left, right);
        btn.addEventListener('click', async () => {
          close();
          try {
            const readRes = await apiClient.executeTool(getWorkspaceId(), TOOL_NAMES.READ_FILE, {
              scope: 'card',
              path: f.path,
              start_line: 1,
              line_count: DEFAULT_LIMITS.READ_DEFAULT_LINES,
            });
            if (isDestroyed()) return;
            const out = readRes.output;
            addAttachment({
              path: out.path,
              range: `L${out.start_line}-${out.end_line}/${out.total_lines}`,
              content: out.content,
              tokens: estimateTokens(out.content),
            });
            textarea.focus();
          } catch (err) {
            if (!isDestroyed()) appendSystemNotice(`读取引用文件失败：${err.message}`, true);
          }
        });
        atPopover.appendChild(btn);
      }
    } catch (err) {
      if (isDestroyed() || !atPopoverOpen || atPopoverMode !== 'files') return;
      atPopover.innerHTML = '';
      const errDiv = document.createElement('div');
      errDiv.className = 'lca-callout is-danger';
      errDiv.textContent = `无法读取文件列表（请确认 Server Plugin 已连通）：${err.message}`;
      atPopover.appendChild(errDiv);
    }
  }

  function openAtRecentFloorsMenu() {
    atPopoverMode = 'recent';
    atPopover.innerHTML = '';

    const backItem = document.createElement('button');
    backItem.type = 'button';
    backItem.className = 'lca-at-item';
    backItem.textContent = '← 返回快捷菜单';
    backItem.addEventListener('click', () => openRoot());
    atPopover.appendChild(backItem);

    for (const count of [1, 3, 5]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lca-at-item';
      const left = document.createElement('strong');
      left.textContent = `最近 ${count} 楼试玩记录`;
      const right = document.createElement('span');
      right.className = 'lca-muted';
      right.textContent = '严格只读';
      btn.append(left, right);
      btn.addEventListener('click', () => {
        close();
        const snap = inspectStContextSnapshot({ includeRecentMessages: count });
        if (!snap.available || !Array.isArray(snap.recentMessages) || snap.recentMessages.length === 0) {
          appendSystemNotice('当前酒馆没有可读取的试玩聊天记录。', true);
          return;
        }
        const body = snap.recentMessages
          .map((m) => `[#${m.floor} ${m.isUser ? 'User' : m.name || 'Char'}]\n${m.preview}`)
          .join('\n\n');
        addAttachment({
          kind: 'recent_chat',
          path: `最近试玩(${snap.recentMessages.length}楼)`,
          label: `最近试玩 ${snap.recentMessages.length} 楼（只读）`,
          chipLabel: `@最近试玩(${snap.recentMessages.length}楼)`,
          content: body,
          tokens: estimateTokens(body),
        });
        textarea.focus();
      });
      atPopover.appendChild(btn);
    }
  }

  async function attachFrontendInspectionSnapshot() {
    close();
    if (!frontendInspector?.inspectViewportOnDemand) {
      appendSystemNotice('前端按需体检器未初始化。', true);
      return;
    }
    const snap = frontendInspector.inspectViewportOnDemand({ maxFloors: 3 });
    const content = snap.summaryMarkdown || JSON.stringify(snap, null, 2);
    addAttachment({
      kind: 'frontend_errors',
      path: '前端体检快照',
      label: `按需前端体检快照（发现 ${snap.totalFindings} 项）`,
      chipLabel: `@前端报错(${snap.totalFindings})`,
      content,
      tokens: estimateTokens(content),
    });
    textarea.focus();
  }

  async function attachCurrentWorldbookSummary() {
    close();
    const stSnap = inspectStContextSnapshot({ includeRecentMessages: 0 });
    const boundWorld = stSnap?.character?.boundWorld || '';
    try {
      let summaryText = '';
      let worldLabel = boundWorld || '当前卡世界书';

      if (boundWorld && apiClient?.readStWorldbook) {
        const wb = await apiClient.readStWorldbook(boundWorld);
        if (isDestroyed()) return;
        if (wb?.found) {
          const lines = [
            `酒馆绑定世界书：${wb.name}（共 ${wb.entryCount} 条，严格只读）`,
            ...wb.entries.map((e) => `- [#${e.id}] ${e.comment || '(无标题)'} | ${e.constant ? '常驻' : `关键词:${(e.keys || []).join(',')}`} | ${e.enabled ? '开' : '关'} (${e.charLength}字): ${e.preview}`),
          ];
          summaryText = lines.join('\n');
        }
      }

      if (!summaryText) {
        const readRes = await apiClient.executeTool(getWorkspaceId(), TOOL_NAMES.READ_FILE, {
          scope: 'card',
          path: 'src/worldbook/meta.json',
          start_line: 1,
          line_count: 200,
        }).catch(() => null);
        if (readRes?.output?.content) {
          summaryText = readRes.output.content;
          worldLabel = '工作区 worldbook/meta.json';
        }
      }

      if (!summaryText) {
        if (!isDestroyed()) appendSystemNotice('未检测到当前角色绑定的外部世界书或工作区世界书。', true);
        return;
      }
      if (isDestroyed()) return;

      addAttachment({
        kind: 'worldbook',
        path: worldLabel,
        label: `当前世界书摘要: ${worldLabel}（只读）`,
        chipLabel: `@世界书:${worldLabel.slice(0, 14)}`,
        content: summaryText,
        tokens: estimateTokens(summaryText),
      });
      textarea.focus();
    } catch (err) {
      if (!isDestroyed()) appendSystemNotice(`读取当前世界书失败：${err.message}`, true);
    }
  }

  function attachMvuStateSnapshot() {
    close();
    const snap = readMvuVariablesSnapshot();
    if (!snap.available) {
      appendSystemNotice(snap.note || '当前聊天未检测到 MVU 变量状态。', true);
      return;
    }
    const trimmed = safeJsonPreview(snap, 6000, 6);
    addAttachment({
      kind: 'mvu_state',
      path: 'MVU状态',
      label: `MVU / 变量只读快照 (${snap.sources.join(', ')})`,
      chipLabel: '@MVU状态',
      content: trimmed,
      tokens: estimateTokens(trimmed),
    });
    textarea.focus();
  }

  function openModelPicker(autoFetchIfEmpty = true, { resetSearch = false } = {}) {
    onCloseGlobalPopovers?.();
    atPopoverOpen = true;
    atPopoverMode = 'model';
    syncPopoverButtonStates();
    shared.renderModelPicker({ autoFetchIfEmpty, resetSearch });
  }

  function openThinking() {
    onCloseGlobalPopovers?.();
    atPopoverOpen = true;
    atPopoverMode = 'thinking';
    syncPopoverButtonStates();
    shared.renderThinkingPicker();
  }

  function openContext() {
    onCloseGlobalPopovers?.();
    atPopoverOpen = true;
    atPopoverMode = 'context';
    syncPopoverButtonStates();
    shared.renderContextPicker();
  }

  function openPermission() {
    onCloseGlobalPopovers?.();
    atPopoverOpen = true;
    atPopoverMode = 'permission';
    syncPopoverButtonStates();
    shared.renderPermissionPicker();
  }

  function openAssetUploadMenu() {
    atPopoverOpen = true;
    atPopoverMode = 'upload-asset';
    atPopover.style.display = 'block';
    atPopover.innerHTML = '';

    const backItem = document.createElement('button');
    backItem.type = 'button';
    backItem.className = 'lca-at-item';
    backItem.textContent = '← 返回快捷菜单';
    backItem.addEventListener('click', () => openRoot());
    atPopover.appendChild(backItem);

    const coverBtn = document.createElement('button');
    coverBtn.type = 'button';
    coverBtn.className = 'lca-at-item';
    const cLeft = document.createElement('strong');
    cLeft.textContent = '替换当前角色卡封面 (PNG)';
    const cRight = document.createElement('span');
    cRight.className = 'lca-muted';
    cRight.textContent = '保留原卡永久备份';
    coverBtn.append(cLeft, cRight);
    coverBtn.addEventListener('click', () => {
      close();
      pendingAssetUploadMode = 'cover';
      hiddenAssetInput.accept = '.png,image/png';
      hiddenAssetInput.click();
    });

    const assetBtn = document.createElement('button');
    assetBtn.type = 'button';
    assetBtn.className = 'lca-at-item';
    const aLeft = document.createElement('strong');
    aLeft.textContent = '直传工作区资产至 src/assets/';
    const aRight = document.createElement('span');
    aRight.className = 'lca-muted';
    aRight.textContent = '不占聊天上下文';
    assetBtn.append(aLeft, aRight);
    assetBtn.addEventListener('click', () => {
      close();
      pendingAssetUploadMode = 'asset';
      hiddenAssetInput.accept = ASSET_UPLOAD_ACCEPT_ATTR;
      hiddenAssetInput.click();
    });

    atPopover.append(coverBtn, assetBtn);
  }

  function openRoot() {
    onCloseGlobalPopovers?.();
    atPopoverOpen = true;
    atPopoverMode = 'root';
    shared.resetRefs();
    atPopover.style.display = 'block';
    atPopover.innerHTML = '';
    syncPopoverButtonStates();

    const items = [
      {
        icon: 'spark',
        label: '单点快修（开场白 / 世界书 / 正则）',
        hint: '直接锁定单条目标，跳过全库扫描省 Token',
        enabled: true,
        onClick: () => openQuickEditPicker(),
      },
      {
        icon: 'paperclip',
        label: '上传本地附件（文本 / 图片）',
        hint: '文本源码或 PNG/JPG/WebP 多模态图片',
        enabled: true,
        onClick: () => {
          close();
          hiddenUploadInput.click();
        },
      },
      {
        icon: 'folderPlus',
        label: '上传卡封面 / 工作区资产',
        hint: '受沙箱限制直传，不撑爆上下文',
        enabled: true,
        onClick: () => openAssetUploadMenu(),
      },
      {
        icon: 'file',
        label: '@选文件',
        hint: '引用当前工作区源码文件（附 Token 估算）',
        enabled: true,
        onClick: () => openAtFilePicker(),
      },
      {
        icon: 'chat',
        label: '@最近试玩',
        hint: '只读最近 1–5 楼酒馆试玩记录',
        enabled: true,
        onClick: () => openAtRecentFloorsMenu(),
      },
      {
        icon: 'bug',
        label: '@前端报错',
        hint: '按需单次视口体检（平时零负载）',
        enabled: true,
        onClick: () => attachFrontendInspectionSnapshot(),
      },
      {
        icon: 'book',
        label: '@当前世界书',
        hint: '只读绑定外部世界书 / 源码世界书摘要',
        enabled: true,
        onClick: () => attachCurrentWorldbookSummary(),
      },
      {
        icon: 'database',
        label: '@MVU状态',
        hint: '只读当前试玩 MVU / stat_data 变量快照',
        enabled: true,
        onClick: () => attachMvuStateSnapshot(),
      },
    ];

    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lca-at-item';
      btn.disabled = !item.enabled;
      const leftWrap = document.createElement('span');
      leftWrap.className = 'lca-popover-item-left';
      const ico = createIcon(item.icon);
      ico.style.color = 'var(--lca-text-muted)';
      const left = document.createElement('span');
      left.style.fontWeight = '500';
      left.textContent = item.label;
      leftWrap.append(ico, left);
      const right = document.createElement('span');
      right.className = 'lca-muted';
      right.textContent = item.hint;
      btn.append(leftWrap, right);
      if (item.enabled && item.onClick) {
        btn.addEventListener('click', item.onClick);
      }
      atPopover.appendChild(btn);
    }
  }

  function refreshActivePopover({ schemeOnly = false } = {}) {
    if (schemeOnly) {
      shared.abortModelsFetch('SCHEME_CHANGED');
    }
    if (atPopoverOpen) {
      if (atPopoverMode === 'model') openModelPicker(false);
      else if (atPopoverMode === 'thinking') openThinking();
      else if (atPopoverMode === 'context') openContext();
      else if (atPopoverMode === 'permission') openPermission();
    }
  }

  function destroy() {
    shared.destroy();
  }

  return {
    isOpen: () => atPopoverOpen,
    getMode: () => atPopoverMode,
    getPendingAssetUploadMode: () => pendingAssetUploadMode,
    close,
    openRoot,
    openQuickEditPicker,
    openModelPicker,
    openThinking,
    openContext,
    openPermission,
    refreshActivePopover,
    destroy,
  };
}
