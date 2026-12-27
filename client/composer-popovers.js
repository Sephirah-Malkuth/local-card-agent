import {
  PERMISSION_MODES,
  REASONING_EFFORT_OPTIONS,
} from '../shared/constants.js';
import { renderContextPopoverContent } from './context-meter.js';
import { createIcon } from './icons.js';
import { fetchStChannelModels, listStChannelModels } from './st-bridge.js';
import {
  getActiveApiSchemeSummary,
  getActiveCustomProfile,
  getActiveReasoningEffort,
  getActiveStProfile,
  setActiveCustomProfileModel,
  setActiveReasoningEffort,
  setStModelOverride,
  setStProfileModelOverride,
  updateProfileFetchedModels,
  updateSettings,
  updateStProfileFetchedModels,
} from './storage.js';

/**
 * Shared Composer Popovers Controller used by BOTH `home-view.js` and `chat/at-popovers.js`.
 * Eliminates ~500 lines of duplicated Model / Thinking / Context / Permission popover UI logic
 * while preserving in-place search-input focus during async `/models` fetches and abort safety.
 */
export function createSharedComposerPopovers({
  popoverEl,
  apiClient,
  getSettings,
  isDestroyed,
  isActiveMode,
  close,
  syncControls,
  syncContextRing,
  onOpenSettings,
  onSettingsChanged,
  onCompactSession = null,
}) {
  let modelSearchQuery = '';
  let fetchingModels = false;
  let fetchModelsError = '';
  let stModelsCache = [];
  let stModelsSource = '';
  let activeModelsFetchCtrl = null;
  let modelPickerRefs = null;

  function resetRefs() {
    modelPickerRefs = null;
  }

  function abortModelsFetch(reason = 'ABORTED') {
    activeModelsFetchCtrl?.abort(reason);
    activeModelsFetchCtrl = null;
    fetchingModels = false;
    fetchModelsError = '';
  }

  function updateModelPickerInPlace() {
    if (!modelPickerRefs || !isActiveMode('model')) return;
    const scheme = getActiveApiSchemeSummary();
    const customProf = scheme.isCustom ? getActiveCustomProfile() : null;
    const stProf = scheme.isStProfile ? getActiveStProfile() : null;
    const expectedKey = scheme.isCustom
      ? `custom:${customProf?.id || ''}`
      : (scheme.isStProfile ? `stprof:${stProf?.id || ''}` : `st:${scheme.source || ''}`);
    if (modelPickerRefs.key !== expectedKey) {
      renderModelPicker({ autoFetchIfEmpty: false });
      return;
    }
    const { pullBtn, errSlot, renderList } = modelPickerRefs;
    pullBtn.disabled = fetchingModels;
    pullBtn.textContent = fetchingModels ? '拉取中...' : (scheme.isCustom ? '拉取模型' : '拉取酒馆模型');
    errSlot.innerHTML = '';
    if (fetchModelsError) {
      const errDiv = document.createElement('div');
      errDiv.className = `lca-callout ${scheme.isCustom ? 'is-danger' : 'is-warn'}`;
      errDiv.style.margin = '4px 6px';
      errDiv.textContent = fetchModelsError;
      errSlot.appendChild(errDiv);
    }
    renderList();
  }

  async function fetchStProfileModels() {
    const stProf = getActiveStProfile();
    if (!stProf?.source || fetchingModels) return;
    const targetId = stProf.id;
    fetchingModels = true;
    fetchModelsError = '';
    activeModelsFetchCtrl?.abort();
    const ctrl = new AbortController();
    activeModelsFetchCtrl = ctrl;
    updateModelPickerInPlace();
    try {
      const res = await fetchStChannelModels({
        connectionProfile: stProf,
        signal: ctrl.signal,
      });
      if (isDestroyed() || activeModelsFetchCtrl !== ctrl) return;
      const ids = (res?.models || []).map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean);
      updateStProfileFetchedModels(targetId, ids);
      if (res?.warning && getActiveStProfile()?.id === targetId) {
        fetchModelsError = res.warning;
      } else if (ids.length === 0 && getActiveStProfile()?.id === targetId) {
        fetchModelsError = `酒馆来源「${stProf.source}」未返回模型列表，可直接在上方手动输入模型 ID。`;
      }
    } catch (err) {
      if (isDestroyed() || activeModelsFetchCtrl !== ctrl || err?.name === 'AbortError') return;
      if (getActiveStProfile()?.id === targetId) {
        fetchModelsError = err?.message || '拉取酒馆模型列表失败';
      }
    } finally {
      if (activeModelsFetchCtrl === ctrl) {
        activeModelsFetchCtrl = null;
        fetchingModels = false;
        if (!isDestroyed() && isActiveMode('model')) {
          updateModelPickerInPlace();
        }
      }
    }
  }

  async function fetchStModels() {
    if (fetchingModels) return;
    fetchingModels = true;
    fetchModelsError = '';
    activeModelsFetchCtrl?.abort();
    const ctrl = new AbortController();
    activeModelsFetchCtrl = ctrl;
    updateModelPickerInPlace();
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
        if (!isDestroyed() && isActiveMode('model')) {
          updateModelPickerInPlace();
        }
      }
    }
  }

  async function fetchCustomModels() {
    const prof = getActiveCustomProfile();
    if (!prof?.baseUrl || !apiClient?.fetchCustomModels || fetchingModels) return;
    const targetProfId = prof.id;
    fetchingModels = true;
    fetchModelsError = '';
    activeModelsFetchCtrl?.abort();
    const ctrl = new AbortController();
    activeModelsFetchCtrl = ctrl;
    updateModelPickerInPlace();
    try {
      const res = await apiClient.fetchCustomModels(
        { baseUrl: prof.baseUrl, apiKey: prof.apiKey || '' },
        ctrl.signal,
      );
      if (isDestroyed() || activeModelsFetchCtrl !== ctrl) return;
      const ids = (res?.models || []).map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean);
      updateProfileFetchedModels(targetProfId, ids);
      if (ids.length === 0 && getActiveCustomProfile()?.id === targetProfId) {
        fetchModelsError = '上游返回了空模型列表，可在设置中手动输入模型名。';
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
        if (!isDestroyed() && isActiveMode('model')) {
          updateModelPickerInPlace();
        }
      }
    }
  }

  function renderModelPicker({ autoFetchIfEmpty = true, resetSearch = false } = {}) {
    if (resetSearch) {
      modelSearchQuery = '';
      fetchModelsError = '';
    }
    modelPickerRefs = null;
    popoverEl.innerHTML = '';
    popoverEl.style.display = 'block';

    const scheme = getActiveApiSchemeSummary();
    const customProf = scheme.isCustom ? getActiveCustomProfile() : null;
    const stProf = scheme.isStProfile ? getActiveStProfile() : null;

    const head = document.createElement('div');
    head.className = 'lca-popover-head';
    const title = document.createElement('span');
    title.textContent = scheme.isCustom
      ? `选择模型 · ${scheme.name}（独立）`
      : (scheme.isStProfile
        ? `选择模型 · ${scheme.name}（酒馆穿透:${scheme.source}）`
        : `选择模型 · 跟随酒馆 (${scheme.source || 'st'})`);
    head.appendChild(title);

    const pullBtn = document.createElement('button');
    pullBtn.type = 'button';
    pullBtn.className = 'lca-btn is-sm';
    pullBtn.disabled = fetchingModels;
    pullBtn.textContent = fetchingModels ? '拉取中...' : (scheme.isCustom ? '拉取模型' : '拉取酒馆模型');
    pullBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (scheme.isCustom) fetchCustomModels();
      else if (scheme.isStProfile) fetchStProfileModels();
      else fetchStModels();
    });
    head.appendChild(pullBtn);
    popoverEl.appendChild(head);

    const errSlot = document.createElement('div');

    if (scheme.isStProfile && stProf) {
      const localSt = listStChannelModels({ sourceOverride: stProf.source });

      const followProfileBtn = document.createElement('button');
      followProfileBtn.type = 'button';
      followProfileBtn.className = 'lca-popover-item';
      const followBox = document.createElement('div');
      followBox.style.minWidth = '0';
      followBox.style.flex = '1';
      const fTitle = document.createElement('div');
      fTitle.style.fontWeight = !stProf.modelOverride ? '500' : '400';
      fTitle.textContent = `跟随该连接配置模型 (${stProf.model || '未指定'})`;
      const fSub = document.createElement('div');
      fSub.className = 'lca-popover-item-sub';
      fSub.textContent = '留空局部覆写，默认使用酒馆「插头」中保存的模型';
      followBox.append(fTitle, fSub);
      followProfileBtn.appendChild(followBox);
      if (!stProf.modelOverride) {
        const dot = document.createElement('span');
        dot.className = 'lca-halo-dot';
        followProfileBtn.appendChild(dot);
      }
      followProfileBtn.addEventListener('click', () => {
        setStProfileModelOverride(stProf.id, '');
        close();
        syncControls?.();
        onSettingsChanged?.();
      });
      popoverEl.appendChild(followProfileBtn);

      const listWrap = document.createElement('div');
      listWrap.style.maxHeight = '160px';
      listWrap.style.overflowY = 'auto';

      const renderStProfList = () => {
        listWrap.innerHTML = '';
        const profNow = getActiveStProfile();
        const cached = Array.isArray(profNow?.fetchedModelsCache) ? profNow.fetchedModelsCache : [];
        const localIds = (localSt.models || []).map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean);
        const mergedIds = [];
        const seen = new Set();
        for (const id of [profNow?.modelOverride || '', profNow?.model || '', ...cached, ...localIds]) {
          if (!id || seen.has(id)) continue;
          seen.add(id);
          mergedIds.push(id);
        }
        if (fetchingModels && mergedIds.length === 0) {
          const loadingDiv = document.createElement('div');
          loadingDiv.className = 'lca-muted';
          loadingDiv.style.padding = '8px';
          loadingDiv.textContent = `正在拉取酒馆「${stProf.source}」模型列表...`;
          listWrap.appendChild(loadingDiv);
          return;
        }
        const q = modelSearchQuery.trim().toLowerCase();
        const filtered = q ? mergedIds.filter((id) => id.toLowerCase().includes(q)) : mergedIds;
        if (filtered.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'lca-muted';
          empty.style.padding = '6px 8px';
          empty.textContent = mergedIds.length === 0
            ? '暂无缓存模型，点右上「拉取酒馆模型」或在上方直接输入模型 ID 局部覆写。'
            : '未匹配到已有模型，可点击下方直接使用输入值局部覆写。';
          listWrap.appendChild(empty);
        } else {
          for (const id of filtered.slice(0, 80)) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'lca-popover-item';
            const isCur = Boolean(profNow?.modelOverride) && profNow.modelOverride === id;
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
              setStProfileModelOverride(stProf.id, id);
              close();
              syncControls?.();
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
            setStProfileModelOverride(stProf.id, manualId);
            close();
            syncControls?.();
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
      searchInp.placeholder = '筛选或输入局部覆写模型 ID（不改酒馆连接配置）...';
      searchInp.value = modelSearchQuery;
      searchInp.addEventListener('input', (e) => {
        modelSearchQuery = e.target.value;
        renderStProfList();
      });

      modelPickerRefs = { key: `stprof:${stProf.id}`, pullBtn, errSlot, listWrap, searchInp, renderList: renderStProfList };
      updateModelPickerInPlace();
      popoverEl.append(errSlot, searchInp, listWrap);

      const sep = document.createElement('div');
      sep.className = 'lca-popover-sep';
      const note = document.createElement('div');
      note.className = 'lca-ctx-note';
      note.textContent = '酒馆穿透方案（读取自酒馆「插头 → 连接配置」· 穿透双马尾等拦截插件 · 局部覆写不改酒馆全局设置）。';
      const goBtn = document.createElement('button');
      goBtn.type = 'button';
      goBtn.className = 'lca-popover-item';
      const goLeft = document.createElement('span');
      goLeft.className = 'lca-popover-item-left';
      goLeft.append(createIcon('sliders'), document.createTextNode('前往 API 方案管理...'));
      goBtn.appendChild(goLeft);
      goBtn.addEventListener('click', () => {
        close();
        onOpenSettings?.('api');
      });
      popoverEl.append(sep, note, goBtn);

      const initialCount = (Array.isArray(stProf.fetchedModelsCache) ? stProf.fetchedModelsCache.length : 0)
        + (localSt.models?.length || 0);
      if (autoFetchIfEmpty && initialCount === 0 && !fetchingModels) {
        fetchStProfileModels();
      }
      return;
    }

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
        syncControls?.();
        onSettingsChanged?.();
      });
      popoverEl.appendChild(followBtn);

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
              syncControls?.();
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
            syncControls?.();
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
      updateModelPickerInPlace();
      popoverEl.append(errSlot, searchInp, listWrap);

      const sep = document.createElement('div');
      sep.className = 'lca-popover-sep';
      const note = document.createElement('div');
      note.className = 'lca-ctx-note';
      note.textContent = '跟随酒馆当前 API（穿透双马尾等拦截插件 · 局部覆写仅作用于本插件，不改酒馆全局配置）。';
      const goBtn = document.createElement('button');
      goBtn.type = 'button';
      goBtn.className = 'lca-popover-item';
      const goLeft = document.createElement('span');
      goLeft.className = 'lca-popover-item-left';
      goLeft.append(createIcon('sliders'), document.createTextNode('前往 API 方案管理...'));
      goBtn.appendChild(goLeft);
      goBtn.addEventListener('click', () => {
        close();
        onOpenSettings?.('api');
      });
      popoverEl.append(sep, note, goBtn);
      return;
    }

    if (!customProf?.baseUrl) {
      const warn = document.createElement('div');
      warn.className = 'lca-callout is-warn';
      warn.style.margin = '6px';
      warn.textContent = '当前自定义方案尚未填写 Base URL，请先在设置中配置。';
      popoverEl.appendChild(warn);
      return;
    }

    const listWrap = document.createElement('div');
    listWrap.style.maxHeight = '180px';
    listWrap.style.overflowY = 'auto';

    const renderCustomList = () => {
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
        empty.textContent = cached.length === 0
          ? '暂无缓存模型，点击「拉取模型」获取最新列表。'
          : '未匹配到模型。';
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
          syncControls?.();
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
      renderCustomList();
    });

    modelPickerRefs = { key: `custom:${customProf.id}`, pullBtn, errSlot, listWrap, searchInp, renderList: renderCustomList };
    updateModelPickerInPlace();
    popoverEl.append(errSlot, searchInp, listWrap);

    const customSep = document.createElement('div');
    customSep.className = 'lca-popover-sep';
    const customNote = document.createElement('div');
    customNote.className = 'lca-ctx-note';
    customNote.textContent = '自定义独立 API（独立 Key · 不穿透双马尾等拦截插件 · 静态预设破限仍生效）。';
    const customGoBtn = document.createElement('button');
    customGoBtn.type = 'button';
    customGoBtn.className = 'lca-popover-item';
    const customGoLeft = document.createElement('span');
    customGoLeft.className = 'lca-popover-item-left';
    customGoLeft.append(createIcon('sliders'), document.createTextNode('前往 API 方案管理...'));
    customGoBtn.appendChild(customGoLeft);
    customGoBtn.addEventListener('click', () => {
      close();
      onOpenSettings?.('api');
    });
    popoverEl.append(customSep, customNote, customGoBtn);

    const cachedInitial = Array.isArray(customProf.fetchedModelsCache) ? customProf.fetchedModelsCache : [];
    if (autoFetchIfEmpty && cachedInitial.length === 0 && !fetchingModels) {
      fetchCustomModels();
    }
  }

  function renderThinkingPicker() {
    modelPickerRefs = null;
    popoverEl.innerHTML = '';
    popoverEl.style.display = 'block';

    const head = document.createElement('div');
    head.className = 'lca-popover-head';
    head.textContent = '思考档位（AUTO 默认不传入思考参数）';
    popoverEl.appendChild(head);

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
        syncControls?.();
        onSettingsChanged?.();
      });
      popoverEl.appendChild(btn);
    }
  }

  function renderContextPicker() {
    modelPickerRefs = null;
    popoverEl.style.display = 'block';
    const usage = syncContextRing();
    renderContextPopoverContent(popoverEl, usage, {
      onWindowChanged: () => {
        onSettingsChanged?.();
        renderContextPicker();
      },
      ...(typeof onCompactSession === 'function' ? { onCompactSession } : {}),
    });
  }

  function renderPermissionPicker() {
    modelPickerRefs = null;
    popoverEl.innerHTML = '';
    popoverEl.style.display = 'block';

    const head = document.createElement('div');
    head.className = 'lca-popover-head';
    head.textContent = '工具读写权限档位';
    popoverEl.appendChild(head);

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
        syncControls?.();
        onSettingsChanged?.();
      });
      popoverEl.appendChild(btn);
    }
  }

  return {
    renderModelPicker,
    renderThinkingPicker,
    renderContextPicker,
    renderPermissionPicker,
    resetRefs,
    abortModelsFetch,
    destroy() {
      abortModelsFetch('VIEW_UNMOUNTED');
      modelPickerRefs = null;
    },
  };
}
