import {
  DEFAULT_LIMITS,
  PERMISSION_MODES,
  REASONING_EFFORT_OPTIONS,
  TOOL_NAMES,
} from '../../shared/constants.js';
import { ASSET_UPLOAD_ACCEPT_ATTR } from '../attachment-upload.js';
import { renderContextPopoverContent } from '../context-meter.js';
import { createIcon } from '../icons.js';
import {
  fetchStChannelModels,
  inspectStContextSnapshot,
  listStChannelModels,
  readMvuVariablesSnapshot,
} from '../st-bridge.js';
import {
  getActiveApiSchemeSummary,
  getActiveCustomProfile,
  getActiveReasoningEffort,
  setActiveCustomProfileModel,
  setActiveReasoningEffort,
  setStModelOverride,
  updateProfileFetchedModels,
  updateSettings,
} from '../storage.js';
import { estimateTokens, safeJsonPreview } from './message-renderer.js';

/**
 * Manages all chat composer popovers (`@` 5-item quick mentions, file/asset upload menu,
 * ST/Custom model picker with in-place search-focus preservation, thinking effort selector,
 * context usage meter, and permission mode selector).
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
  let atPopoverMode = 'root'; // 'root' | 'files' | 'recent' | 'upload-asset' | 'model' | 'thinking' | 'context' | 'permission'
  let modelSearchQuery = '';
  let fetchingModels = false;
  let fetchModelsError = '';
  let stModelsCache = [];
  let stModelsSource = '';
  let pendingAssetUploadMode = 'asset'; // 'cover' | 'asset'
  let activeModelsFetchCtrl = null;
  let modelPickerRefs = null;

  function close() {
    atPopoverOpen = false;
    atPopoverMode = 'root';
    modelPickerRefs = null;
    atPopover.style.display = 'none';
    syncPopoverButtonStates();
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

  function updateChatModelPickerInPlace() {
    if (!modelPickerRefs || !atPopoverOpen || atPopoverMode !== 'model') {
      return;
    }
    const scheme = getActiveApiSchemeSummary();
    const customProf = scheme.isCustom ? getActiveCustomProfile() : null;
    const expectedKey = scheme.isCustom ? `custom:${customProf?.id || ''}` : `st:${scheme.source || ''}`;
    if (modelPickerRefs.key !== expectedKey) {
      openModelPicker(false);
      return;
    }
    const { pullBtn, errSlot, renderList } = modelPickerRefs;
    pullBtn.disabled = fetchingModels;
    pullBtn.textContent = fetchingModels ? '拉取中...' : (scheme.isCustom ? '拉取模型' : '拉取酒馆模型');
    errSlot.innerHTML = '';
    if (fetchModelsError) {
      const errDiv = document.createElement('div');
      errDiv.className = `lca-callout ${scheme.isCustom ? 'is-danger' : 'is-warn'}`;
      errDiv.textContent = fetchModelsError;
      errSlot.appendChild(errDiv);
    }
    renderList();
  }

  async function fetchStModelsForChatPicker() {
    if (fetchingModels) return;
    fetchingModels = true;
    fetchModelsError = '';
    activeModelsFetchCtrl?.abort();
    const ctrl = new AbortController();
    activeModelsFetchCtrl = ctrl;
    updateChatModelPickerInPlace();
    try {
      const res = await fetchStChannelModels({ signal: ctrl.signal });
      if (isDestroyed() || activeModelsFetchCtrl !== ctrl) return;
      stModelsSource = res.source;
      stModelsCache = res.models || [];
      if (res.warning) fetchModelsError = res.warning;
    } catch (err) {
      if (isDestroyed() || activeModelsFetchCtrl !== ctrl || err?.name === 'AbortError') return;
      fetchModelsError = err?.message || '拉取酒馆模型列表失败';
    } finally {
      if (activeModelsFetchCtrl === ctrl) {
        activeModelsFetchCtrl = null;
        fetchingModels = false;
        if (!isDestroyed() && atPopoverOpen && atPopoverMode === 'model') {
          updateChatModelPickerInPlace();
        }
      }
    }
  }

  async function fetchModelsForChatPicker() {
    const prof = getActiveCustomProfile();
    if (!prof?.baseUrl || !apiClient?.fetchCustomModels || fetchingModels) return;
    const targetProfId = prof.id;
    fetchingModels = true;
    fetchModelsError = '';
    activeModelsFetchCtrl?.abort();
    const ctrl = new AbortController();
    activeModelsFetchCtrl = ctrl;
    updateChatModelPickerInPlace();
    try {
      const res = await apiClient.fetchCustomModels(
        { baseUrl: prof.baseUrl, apiKey: prof.apiKey || '' },
        ctrl.signal,
      );
      if (isDestroyed() || activeModelsFetchCtrl !== ctrl) return;
      const ids = (res?.models || []).map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean);
      updateProfileFetchedModels(targetProfId, ids);
      if (ids.length === 0 && getActiveCustomProfile()?.id === targetProfId) {
        fetchModelsError = '上游返回了空模型列表，可在设置中手动输入。';
      }
    } catch (err) {
      if (isDestroyed() || activeModelsFetchCtrl !== ctrl || err?.name === 'AbortError') return;
      if (getActiveCustomProfile()?.id === targetProfId) {
        fetchModelsError = err?.message || '拉取模型列表失败';
      }
    } finally {
      if (activeModelsFetchCtrl === ctrl) {
        activeModelsFetchCtrl = null;
        fetchingModels = false;
        if (!isDestroyed() && atPopoverOpen && atPopoverMode === 'model') {
          updateChatModelPickerInPlace();
        }
      }
    }
  }

  function openModelPicker(autoFetchIfEmpty = true, { resetSearch = false } = {}) {
    if (resetSearch) {
      modelSearchQuery = '';
      fetchModelsError = '';
    }
    onCloseGlobalPopovers?.();
    atPopoverOpen = true;
    atPopoverMode = 'model';
    modelPickerRefs = null;
    atPopover.style.display = 'block';
    atPopover.innerHTML = '';
    syncPopoverButtonStates();

    const scheme = getActiveApiSchemeSummary();
    const customProf = scheme.isCustom ? getActiveCustomProfile() : null;

    const head = document.createElement('div');
    head.className = 'lca-popover-head';
    const title = document.createElement('span');
    title.textContent = scheme.isCustom ? `选择模型 · ${scheme.name}` : `选择模型 · 酒馆通道 (${scheme.source || 'st'})`;
    head.appendChild(title);

    const pullBtn = document.createElement('button');
    pullBtn.type = 'button';
    pullBtn.className = 'lca-btn is-sm';
    pullBtn.disabled = fetchingModels;
    pullBtn.textContent = fetchingModels ? '拉取中...' : (scheme.isCustom ? '拉取模型' : '拉取酒馆模型');
    pullBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (scheme.isCustom) fetchModelsForChatPicker();
      else fetchStModelsForChatPicker();
    });
    head.appendChild(pullBtn);
    atPopover.appendChild(head);

    const errSlot = document.createElement('div');

    if (!scheme.isCustom) {
      const localSt = listStChannelModels();
      if (stModelsSource !== localSt.source || stModelsCache.length === 0) {
        stModelsSource = localSt.source;
        stModelsCache = localSt.models;
      }

      const followBtn = document.createElement('button');
      followBtn.type = 'button';
      followBtn.className = 'lca-popover-item';
      const followBox = document.createElement('div');
      followBox.style.minWidth = '0';
      followBox.style.flex = '1';
      const fTitle = document.createElement('div');
      fTitle.style.fontWeight = !scheme.isModelOverridden ? '500' : '400';
      fTitle.textContent = `跟随酒馆当前模型 (${scheme.stFollowModel || '未检测到'})`;
      const fSub = document.createElement('div');
      fSub.className = 'lca-popover-item-sub';
      fSub.textContent = '留空局部覆写，默认跟随酒馆自身模型';
      followBox.append(fTitle, fSub);
      followBtn.appendChild(followBox);
      if (!scheme.isModelOverridden) {
        const dot = document.createElement('span');
        dot.className = 'lca-halo-dot';
        followBtn.appendChild(dot);
      }
      followBtn.addEventListener('click', () => {
        setStModelOverride('');
        close();
        syncComposerControls();
        onSettingsChanged?.();
      });
      atPopover.appendChild(followBtn);

      const listWrap = document.createElement('div');
      listWrap.style.maxHeight = '160px';
      listWrap.style.overflowY = 'auto';

      const renderStList = () => {
        listWrap.innerHTML = '';
        const liveScheme = getActiveApiSchemeSummary();
        const stIds = stModelsCache.map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean);
        const q = modelSearchQuery.trim().toLowerCase();
        const filtered = q ? stIds.filter((id) => id.toLowerCase().includes(q)) : stIds;
        if (filtered.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'lca-muted';
          empty.style.padding = '6px 8px';
          empty.textContent = stIds.length === 0
            ? '未从酒馆面板读取到模型列表，可点右上「拉取酒馆模型」或在上方直接输入模型 ID 局部覆写。'
            : '未匹配到已有模型，可点击下方选项直接使用输入值覆写。';
          listWrap.appendChild(empty);
        } else {
          for (const id of filtered.slice(0, 80)) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'lca-popover-item';
            const isCur = liveScheme.isModelOverridden && liveScheme.stModelOverride === id;
            const lbl = document.createElement('span');
            lbl.style.fontFamily = 'var(--lca-mono)';
            lbl.style.fontSize = '12px';
            lbl.style.fontWeight = isCur ? '500' : '400';
            lbl.style.overflow = 'hidden';
            lbl.style.textOverflow = 'ellipsis';
            lbl.style.whiteSpace = 'nowrap';
            lbl.textContent = id;
            btn.appendChild(lbl);
            if (isCur) {
              const dot = document.createElement('span');
              dot.className = 'lca-halo-dot';
              btn.appendChild(dot);
            }
            btn.addEventListener('click', () => {
              setStModelOverride(id);
              close();
              syncComposerControls();
              onSettingsChanged?.();
            });
            listWrap.appendChild(btn);
          }
        }
        const manualId = modelSearchQuery.trim();
        if (manualId && !filtered.includes(manualId)) {
          const manualBtn = document.createElement('button');
          manualBtn.type = 'button';
          manualBtn.className = 'lca-popover-item';
          manualBtn.textContent = `使用局部覆写：${manualId}`;
          manualBtn.addEventListener('click', () => {
            setStModelOverride(manualId);
            close();
            syncComposerControls();
            onSettingsChanged?.();
          });
          listWrap.appendChild(manualBtn);
        }
      };

      const searchInp = document.createElement('input');
      searchInp.className = 'lca-input';
      searchInp.style.height = '32px';
      searchInp.style.margin = '4px 0 6px';
      searchInp.style.fontSize = '12.5px';
      searchInp.placeholder = '筛选或输入局部覆写模型 ID（不改酒馆设置）...';
      searchInp.value = modelSearchQuery;
      searchInp.addEventListener('input', (e) => {
        modelSearchQuery = e.target.value;
        renderStList();
      });

      modelPickerRefs = { key: `st:${scheme.source || ''}`, pullBtn, errSlot, listWrap, searchInp, renderList: renderStList };
      updateChatModelPickerInPlace();
      atPopover.append(errSlot, searchInp, listWrap);

      const sep = document.createElement('div');
      sep.className = 'lca-popover-sep';
      const note = document.createElement('div');
      note.className = 'lca-ctx-note';
      note.textContent = '局部覆写仅作用于本插件，严禁修改酒馆全局配置。';
      const goBtn = document.createElement('button');
      goBtn.type = 'button';
      goBtn.className = 'lca-popover-item';
      goBtn.textContent = '前往 API 方案管理...';
      goBtn.addEventListener('click', () => {
        close();
        onOpenSettings?.('api');
      });
      atPopover.append(sep, note, goBtn);
      return;
    }

    if (!customProf?.baseUrl) {
      const warn = document.createElement('div');
      warn.className = 'lca-callout is-warn';
      warn.textContent = '当前自定义方案尚未填写 Base URL，请先在设置中配置。';
      atPopover.appendChild(warn);
      return;
    }

    const listWrap = document.createElement('div');
    listWrap.style.maxHeight = '180px';
    listWrap.style.overflowY = 'auto';

    const renderList = () => {
      listWrap.innerHTML = '';
      const profNow = getActiveCustomProfile();
      const cached = Array.isArray(profNow?.fetchedModelsCache) ? profNow.fetchedModelsCache : [];
      if (fetchingModels && cached.length === 0) {
        const loadingDiv = document.createElement('div');
        loadingDiv.className = 'lca-muted';
        loadingDiv.style.padding = '8px';
        loadingDiv.textContent = '正在拉取上游 /models 列表...';
        listWrap.appendChild(loadingDiv);
        return;
      }
      const q = modelSearchQuery.trim().toLowerCase();
      const filtered = q ? cached.filter((id) => id.toLowerCase().includes(q)) : cached;
      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'lca-muted';
        empty.style.padding = '8px';
        empty.textContent = cached.length === 0 ? '暂无缓存模型，点击「拉取模型」获取最新列表。' : '未匹配到模型。';
        listWrap.appendChild(empty);
        return;
      }
      for (const id of filtered.slice(0, 80)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lca-popover-item';
        const isCur = id === (profNow?.model || '');
        const lbl = document.createElement('span');
        lbl.style.fontFamily = 'var(--lca-mono)';
        lbl.style.fontSize = '12px';
        lbl.style.fontWeight = isCur ? '500' : '400';
        lbl.style.overflow = 'hidden';
        lbl.style.textOverflow = 'ellipsis';
        lbl.style.whiteSpace = 'nowrap';
        lbl.textContent = id;
        btn.appendChild(lbl);
        if (isCur) {
          const dot = document.createElement('span');
          dot.className = 'lca-halo-dot';
          btn.appendChild(dot);
        }
        btn.addEventListener('click', () => {
          setActiveCustomProfileModel(id);
          close();
          syncComposerControls();
          onSettingsChanged?.();
        });
        listWrap.appendChild(btn);
      }
    };

    const searchInp = document.createElement('input');
    searchInp.className = 'lca-input';
    searchInp.style.height = '32px';
    searchInp.style.margin = '4px 0 6px';
    searchInp.style.fontSize = '12.5px';
    searchInp.placeholder = '筛选模型名称...';
    searchInp.value = modelSearchQuery;
    searchInp.addEventListener('input', (e) => {
      modelSearchQuery = e.target.value;
      renderList();
    });

    modelPickerRefs = { key: `custom:${customProf.id}`, pullBtn, errSlot, listWrap, searchInp, renderList };
    updateChatModelPickerInPlace();
    atPopover.append(errSlot, searchInp, listWrap);

    const cachedInitial = Array.isArray(customProf.fetchedModelsCache) ? customProf.fetchedModelsCache : [];
    if (autoFetchIfEmpty && cachedInitial.length === 0 && !fetchingModels) {
      fetchModelsForChatPicker();
    }
  }

  function openThinking() {
    onCloseGlobalPopovers?.();
    atPopoverOpen = true;
    atPopoverMode = 'thinking';
    modelPickerRefs = null;
    atPopover.style.display = 'block';
    atPopover.innerHTML = '';
    syncPopoverButtonStates();

    const head = document.createElement('div');
    head.className = 'lca-popover-head';
    head.textContent = '思考档位（AUTO 默认不传入思考参数）';
    atPopover.appendChild(head);

    const currentEffort = getActiveReasoningEffort();
    for (const opt of REASONING_EFFORT_OPTIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lca-popover-item';
      const active = (currentEffort || '') === opt.value;
      const lbl = document.createElement('span');
      lbl.style.fontWeight = active ? '500' : '400';
      lbl.textContent = opt.label;
      btn.appendChild(lbl);
      if (active) {
        const dot = document.createElement('span');
        dot.className = 'lca-halo-dot';
        btn.appendChild(dot);
      }
      btn.addEventListener('click', () => {
        setActiveReasoningEffort(opt.value);
        close();
        syncComposerControls();
        onSettingsChanged?.();
      });
      atPopover.appendChild(btn);
    }
  }

  function openContext() {
    onCloseGlobalPopovers?.();
    atPopoverOpen = true;
    atPopoverMode = 'context';
    modelPickerRefs = null;
    atPopover.style.display = 'block';
    syncPopoverButtonStates();
    const usage = syncContextRing();
    renderContextPopoverContent(atPopover, usage, {
      onWindowChanged: () => {
        onSettingsChanged?.();
        openContext();
      },
      onCompactSession: () => {
        close();
        textarea.value = '请基于目前已完成的工作和源码变动，输出一份精炼的阶段进展与待办摘要（列出已改动文件路径、核心设定与下一步计划），方便我开启新会话继续开发。';
        autoResizeTextarea();
        syncContextRing();
        textarea.focus();
      },
    });
  }

  function openPermission() {
    onCloseGlobalPopovers?.();
    atPopoverOpen = true;
    atPopoverMode = 'permission';
    modelPickerRefs = null;
    atPopover.style.display = 'block';
    atPopover.innerHTML = '';
    syncPopoverButtonStates();

    const head = document.createElement('div');
    head.className = 'lca-popover-head';
    head.textContent = '工具读写权限档位';
    atPopover.appendChild(head);

    const curPerm = getSettings()?.permissionMode || PERMISSION_MODES.WORKSPACE_AUTO;
    const perms = [
      {
        value: PERMISSION_MODES.WORKSPACE_AUTO,
        title: '工作区自动放行（推荐）',
        desc: '源码内自动读写与校验，回写酒馆前仍需确认',
      },
      {
        value: PERMISSION_MODES.STRICT,
        title: '严格确认模式',
        desc: '每次写文件、改文件或执行校验均弹窗批准',
      },
      {
        value: PERMISSION_MODES.READ_ONLY,
        title: '纯只读问答（完全禁写）',
        desc: '仅可只读检索源码与上下文，屏蔽 write / edit / 校验工具',
      },
    ];
    for (const pm of perms) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lca-popover-item';
      const active = curPerm === pm.value;
      const box = document.createElement('div');
      box.style.minWidth = '0';
      box.style.flex = '1';
      const t = document.createElement('div');
      t.style.fontWeight = active ? '500' : '400';
      t.textContent = pm.title;
      const d = document.createElement('div');
      d.className = 'lca-popover-item-sub';
      d.textContent = pm.desc;
      box.append(t, d);
      btn.appendChild(box);
      if (active) {
        const dot = document.createElement('span');
        dot.className = 'lca-halo-dot';
        btn.appendChild(dot);
      }
      btn.addEventListener('click', () => {
        updateSettings({ permissionMode: pm.value });
        close();
        syncComposerControls();
        onSettingsChanged?.();
      });
      atPopover.appendChild(btn);
    }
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
    modelPickerRefs = null;
    atPopover.style.display = 'block';
    atPopover.innerHTML = '';
    syncPopoverButtonStates();

    const items = [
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
      activeModelsFetchCtrl?.abort('SCHEME_CHANGED');
      activeModelsFetchCtrl = null;
      fetchingModels = false;
      fetchModelsError = '';
    }
    if (atPopoverOpen) {
      if (atPopoverMode === 'model') openModelPicker(false);
      else if (atPopoverMode === 'thinking') openThinking();
      else if (atPopoverMode === 'context') openContext();
      else if (atPopoverMode === 'permission') openPermission();
    }
  }

  function destroy() {
    activeModelsFetchCtrl?.abort('VIEW_UNMOUNTED');
    activeModelsFetchCtrl = null;
    modelPickerRefs = null;
  }

  return {
    isOpen: () => atPopoverOpen,
    getMode: () => atPopoverMode,
    getPendingAssetUploadMode: () => pendingAssetUploadMode,
    close,
    openRoot,
    openModelPicker,
    openThinking,
    openContext,
    openPermission,
    refreshActivePopover,
    destroy,
  };
}
