import { createExportMenuController } from './export-menu.js';
import { createIcon } from './icons.js';
import { refreshStCachesAfterApply } from './st-bridge.js';

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k === 'disabled') node.disabled = Boolean(v);
    else if (k === 'value') node.value = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child == null) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function formatTime(ts) {
  const n = Number(ts) || 0;
  if (!n) return '未知时间';
  const d = new Date(n);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 3-Choice Conflict Resolution Modal when ST character/worldbook was externally modified.
 * Returns `{ resolution, newCardName }` or `null` if cancelled.
 */
export function showConflictResolutionModal(parentEl, conflict, { signal = null } = {}) {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const overlay = el('div', { className: 'lca-confirm-modal' });
    let newNameDraft = '';

    const changedParts = [];
    if (conflict?.cardChangedExternally) changedParts.push(`角色卡 PNG (${conflict.stAvatar})`);
    if (conflict?.worldChangedExternally) changedParts.push(`绑定世界书 (${conflict.boundWorldName})`);

    const nameInput = el('input', {
      className: 'lca-input',
      placeholder: '另存为新卡时的可选新名称（留空则自动编号）',
      onInput: (e) => { newNameDraft = e.target.value; },
    });

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(null);
      }
    };
    const onAbort = () => close(null);

    const close = (result) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeyDown, true);
      signal?.removeEventListener?.('abort', onAbort);
      overlay.remove();
      resolve(result);
    };

    document.addEventListener('keydown', onKeyDown, true);
    signal?.addEventListener?.('abort', onAbort, { once: true });

    const dialog = el('div', { className: 'lca-confirm-dialog' }, [
      el('div', { className: 'lca-card-title' }, [
        el('span', { textContent: '检测到酒馆端外部手改冲突' }),
        el('span', { className: 'lca-pill is-warn', textContent: '三选一' }),
      ]),
      el('div', {
        className: 'lca-callout is-warn',
        textContent: `以下文件在你上次同步后被酒馆端修改过：${changedParts.join('、') || '目标角色卡'}。请选择处理方案（所有覆盖前均自动打滚动检查点）：`,
      }),
      el('div', { className: 'lca-conflict-choices' }, [
        el('button', {
          type: 'button',
          className: 'lca-btn',
          style: { width: '100%', justifyContent: 'flex-start' },
          textContent: '① 以酒馆最新覆盖当前源码（放弃未应用改动，先备份源码）',
          onClick: () => close({ resolution: 'overwrite_src_from_st' }),
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-primary',
          style: { width: '100%', justifyContent: 'flex-start' },
          textContent: '② 以当前源码覆盖酒馆（先自动备份酒馆现状再原地回写）',
          onClick: () => close({ resolution: 'overwrite_st_from_src' }),
        }),
        el('div', { className: 'lca-field', style: { marginTop: '4px', marginBottom: '0' } }, [
          nameInput,
        ]),
        el('button', {
          type: 'button',
          className: 'lca-btn',
          style: { width: '100%', justifyContent: 'flex-start' },
          textContent: '③ 另存为一张新的酒馆角色卡（不覆盖酒馆原卡）',
          onClick: () => close({ resolution: 'save_as_new', newCardName: newNameDraft.trim() }),
        }),
      ]),
      el('div', { className: 'lca-row', style: { justifyContent: 'flex-end', marginTop: '10px' } }, [
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '取消',
          onClick: () => close(null),
        }),
      ]),
    ]);

    overlay.appendChild(dialog);
    (parentEl || document.body).appendChild(overlay);
  });
}

/**
 * Renders a single file's red-green hunks cleanly (with ±5 large-file folding notice).
 */
export function renderDiffHunksElement(diffData) {
  const box = el('div', { className: 'lca-diff-body' });

  if (diffData.binary) {
    box.appendChild(el('div', {
      className: 'lca-callout is-info',
      style: { margin: '8px' },
      textContent: diffData.binaryNotice || `二进制资产文件（${Math.max(1, Math.round((diffData.bytes || 0) / 1024))} KB），跳过行级文本 Diff。`,
    }));
    return box;
  }

  if (diffData.largeFile) {
    box.appendChild(el('div', {
      className: 'lca-diff-fold-banner',
      textContent: `大文件自动折叠模式（${Math.round(diffData.bytes / 1024)}KB / ${diffData.totalLines} 行）：仅显示改动处 ±${diffData.contextLines} 行上下文以防手机卡顿。`,
    }));
  }

  if (!Array.isArray(diffData.hunks) || diffData.hunks.length === 0) {
    box.appendChild(el('div', { className: 'lca-muted', style: { padding: '8px' }, textContent: '内容无行级差异。' }));
    return box;
  }

  for (const hunk of diffData.hunks) {
    if (hunk.skippedBefore > 0) {
      box.appendChild(el('div', {
        className: 'lca-diff-hunk-sep',
        textContent: `⋯ 省略未改动 ${hunk.skippedBefore} 行 (@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@) ⋯`,
      }));
    } else {
      box.appendChild(el('div', {
        className: 'lca-diff-hunk-sep',
        textContent: `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`,
      }));
    }

    for (const line of hunk.lines || []) {
      const cls = line.type === 'add' ? 'is-add' : (line.type === 'del' ? 'is-del' : 'is-ctx');
      const prefix = line.type === 'add' ? '+' : (line.type === 'del' ? '-' : ' ');
      const lnText = line.type === 'del'
        ? String(line.oldLine ?? '')
        : String(line.newLine ?? line.oldLine ?? '');

      box.appendChild(el('div', { className: `lca-diff-line ${cls}` }, [
        el('span', { className: 'lca-diff-ln', textContent: lnText }),
        el('span', { className: 'lca-diff-sign', textContent: prefix }),
        el('span', { className: 'lca-diff-code', textContent: line.text }),
      ]));
    }

    if (hunk.skippedAfter > 0) {
      box.appendChild(el('div', {
        className: 'lca-diff-hunk-sep',
        textContent: `⋯ 省略文末未改动 ${hunk.skippedAfter} 行 ⋯`,
      }));
    }
  }

  return box;
}

function buildLintFixPrompt(chk) {
  const lines = ['请帮我修复以下零 Token 静态预检发现的问题（请先核对对应文件再精准修改，修完后重新校验）：'];
  if (Array.isArray(chk?.errors) && chk.errors.length > 0) {
    lines.push('', '【阻断错误（必须修复）】');
    chk.errors.forEach((e, idx) => lines.push(`${idx + 1}. ${e}`));
  }
  if (Array.isArray(chk?.warnings) && chk.warnings.length > 0) {
    lines.push('', '【高频坑提示（请酌情优化）】');
    chk.warnings.slice(0, 12).forEach((w, idx) => lines.push(`${idx + 1}. ${w}`));
  }
  return lines.join('\n');
}

function renderLintResultCallout(chk, { onFixWithAgent = null } = {}) {
  const errCount = Array.isArray(chk?.errors) ? chk.errors.length : 0;
  const warnCount = Array.isArray(chk?.warnings) ? chk.warnings.length : 0;
  const tone = !chk?.valid ? 'is-danger' : (warnCount > 0 ? 'is-warn' : 'is-info');
  const box = el('div', { className: `lca-callout ${tone}` });

  const head = el('div', {
    style: { fontWeight: '600', marginBottom: (errCount + warnCount > 0) ? '4px' : '0' },
    textContent: chk?.valid
      ? `零 Token 静态预检通过：开场白 ${chk.stats?.greetings || 1}、世界书 ${chk.stats?.worldbookEntries || 0} 条、正则 ${chk.stats?.regexScripts || 0} 条${warnCount > 0 ? `（含 ${warnCount} 条提示）` : ''}`
      : `静态预检发现 ${errCount} 个阻断错误${warnCount > 0 ? `、${warnCount} 条提示` : ''}`,
  });
  box.appendChild(head);

  if (errCount > 0) {
    for (const errText of chk.errors.slice(0, 8)) {
      box.appendChild(el('div', { style: { fontSize: '12px', lineHeight: '1.45' }, textContent: `• [错误] ${errText}` }));
    }
  }
  if (warnCount > 0) {
    for (const warnText of chk.warnings.slice(0, 8)) {
      box.appendChild(el('div', { style: { fontSize: '12px', lineHeight: '1.45' }, textContent: `• [提示] ${warnText}` }));
    }
  }

  if ((errCount > 0 || warnCount > 0) && typeof onFixWithAgent === 'function') {
    box.appendChild(el('div', { className: 'lca-row', style: { marginTop: '8px' } }, [
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm is-primary',
        textContent: '一键带问题交 Agent 修复',
        onClick: () => onFixWithAgent(buildLintFixPrompt(chk)),
      }),
    ]));
  }
  return box;
}

/**
 * Lazy-loading collapsible Diff file item: does NOT fetch file diff until user clicks to expand!
 * Includes a two-click per-file Revert action to discard individual file changes back to `.baseline/`.
 */
export function createLazyDiffFileRow({ apiClient, workspaceId, file, onReverted = null }) {
  let loaded = false;
  let loading = false;
  let confirmRevert = false;
  let reverting = false;

  const statusBadge = file.status === 'added'
    ? { text: '新增', cls: 'is-ok' }
    : (file.status === 'deleted' ? { text: '删除', cls: 'is-danger' } : { text: '修改', cls: 'is-accent' });

  const bodySlot = el('div', { className: 'lca-diff-file-slot' });

  const revertBtn = typeof apiClient?.revertCardFileDiff === 'function'
    ? el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        style: { padding: '2px 7px', fontSize: '11px', marginLeft: '4px' },
        title: '仅撤销此单个文件的改动（恢复至上次同步基线）',
        textContent: '撤销',
        onClick: async (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (reverting) return;
          if (!confirmRevert) {
            confirmRevert = true;
            revertBtn.classList.add('is-danger');
            revertBtn.textContent = '确认撤销';
            setTimeout(() => {
              if (confirmRevert && !reverting) {
                confirmRevert = false;
                revertBtn.classList.remove('is-danger');
                revertBtn.textContent = '撤销';
              }
            }, 3500);
            return;
          }
          reverting = true;
          revertBtn.disabled = true;
          revertBtn.textContent = '撤销中...';
          try {
            const res = await apiClient.revertCardFileDiff(workspaceId, file.path);
            onReverted?.(res);
          } catch (err) {
            confirmRevert = false;
            reverting = false;
            revertBtn.disabled = false;
            revertBtn.classList.remove('is-danger');
            revertBtn.textContent = '撤销';
            bodySlot.replaceChildren(el('div', {
              className: 'lca-callout is-danger',
              textContent: `单文件撤销失败：${err?.message || err}`,
            }));
          }
        },
      })
    : null;

  const details = el('details', { className: 'lca-diff-file' }, [
    el('summary', { className: 'lca-diff-file-summary' }, [
      el('div', { className: 'lca-diff-file-left' }, [
        el('span', { className: `lca-pill ${statusBadge.cls}`, textContent: statusBadge.text }),
        el('span', { className: 'lca-diff-file-path', textContent: file.path }),
      ]),
      el('div', { className: 'lca-diff-file-stats' }, [
        file.binary
          ? el('span', { className: 'lca-pill', textContent: `二进制 · ${Math.max(1, Math.round((file.bytes || 0) / 1024))}KB` })
          : null,
        !file.binary && file.largeFile ? el('span', { className: 'lca-pill is-warn', textContent: '±5折叠' }) : null,
        !file.binary ? el('span', { className: 'lca-diff-stat-add', textContent: `+${file.addedLines}` }) : null,
        !file.binary ? el('span', { className: 'lca-diff-stat-del', textContent: `-${file.removedLines}` }) : null,
        revertBtn,
      ]),
    ]),
    bodySlot,
  ]);

  details.addEventListener('toggle', async () => {
    if (!details.open || loaded || loading) return;
    loading = true;
    bodySlot.innerHTML = '<div class="lca-muted" style="padding:8px;">正在懒加载单文件红绿 Diff...</div>';
    try {
      const diffData = await apiClient.getCardFileDiff(workspaceId, file.path);
      if (details.parentNode === null) return;
      loaded = true;
      bodySlot.replaceChildren(renderDiffHunksElement(diffData));
    } catch (err) {
      if (details.parentNode === null) return;
      bodySlot.replaceChildren(el('div', {
        className: 'lca-callout is-danger',
        textContent: `加载 Diff 失败：${err.message}`,
      }));
    } finally {
      loading = false;
    }
  });

  return details;
}

/**
 * Unified hot-apply handler with 409 conflict 3-choice prompt + instant ST cache refresh.
 */
export async function executeHotApplyFlow({ apiClient, workspaceId, modalParent, signal = null }) {
  try {
    const res = await apiClient.applyCardToSt(workspaceId, {});
    if (signal?.aborted) return { cancelled: true };
    const refresh = await refreshStCachesAfterApply(res.refreshHint || {});
    return { ...res, cacheRefresh: refresh };
  } catch (err) {
    if (signal?.aborted) return { cancelled: true };
    if (err?.status === 409 && err?.code === 'ST_CONFLICT' && err?.data?.conflict) {
      const choice = await showConflictResolutionModal(modalParent, err.data.conflict, { signal });
      if (!choice || signal?.aborted) {
        return { cancelled: true };
      }
      const res = await apiClient.applyCardToSt(workspaceId, choice);
      if (signal?.aborted) return { cancelled: true };
      const refresh = res.refreshHint
        ? await refreshStCachesAfterApply(res.refreshHint)
        : null;
      return { ...res, cacheRefresh: refresh };
    }
    throw err;
  }
}

/**
 * Compact collapsible Change Summary Card embedded inside Chat View after Agent writes files.
 */
export async function createChatChangeSummaryCard({
  apiClient,
  workspaceId,
  summary: prefetchedSummary = null,
  modalParent,
  signal = null,
  onApplied,
  onFixWithAgent = null,
}) {
  const summary = prefetchedSummary || await apiClient.getCardDiffSummary(workspaceId);
  if (signal?.aborted || !summary?.hasChanges) return null;

  let applying = false;
  const statusEl = el('div');

  const card = el('div', { className: 'lca-card lca-change-summary-card' });

  const details = el('details', { className: 'lca-fold' });
  const summaryTitleParts = [];
  if (summary.fileCount > 0) summaryTitleParts.push(`${summary.fileCount} 个文件`);
  if (summary.hasCustomCover) summaryTitleParts.push('自定义封面 PNG');
  details.appendChild(el('summary', { className: 'lca-fold-summary' }, [
    el('span', { textContent: `改动汇总（${summaryTitleParts.join(' + ')}待确认）` }),
    el('div', { className: 'lca-row', style: { gap: '6px' } }, [
      summary.hasCustomCover ? el('span', { className: 'lca-pill is-accent', textContent: '新封面' }) : null,
      el('span', { className: 'lca-diff-stat-add', textContent: `+${summary.totalAdded}` }),
      el('span', { className: 'lca-diff-stat-del', textContent: `-${summary.totalRemoved}` }),
    ]),
  ]));

  const listWrap = el('div', { className: 'lca-fold-body' });
  if (summary.hasCustomCover) {
    listWrap.appendChild(el('div', {
      className: 'lca-callout is-info',
      style: { marginTop: '0', marginBottom: '8px' },
      textContent: '待应用的自定义角色卡封面 PNG（.backups/custom-cover.png），原卡永久备份不受影响。',
    }));
  }
  if (summary.files.length > 0) {
    listWrap.appendChild(el('div', {
      className: 'lca-muted',
      style: { marginBottom: '6px' },
      textContent: '默认折叠，点击任意文件名才懒加载红绿 Diff（支持单文件撤销）。确认无误后点击下方按钮原地热回写酒馆：',
    }));
    for (const file of summary.files) {
      const row = createLazyDiffFileRow({
        apiClient,
        workspaceId,
        file,
        onReverted: () => {
          row.remove();
          statusEl.replaceChildren(el('div', {
            className: 'lca-callout is-info',
            textContent: `已撤销「${file.path}」的未应用改动（恢复至上次同步基线）。`,
          }));
          onApplied?.({ action: 'reverted_single_file', path: file.path });
        },
      });
      listWrap.appendChild(row);
    }
  }
  details.appendChild(listWrap);

  const applyBtn = el('button', {
    type: 'button',
    className: 'lca-btn is-sm is-primary',
    textContent: '确认应用回酒馆（热回写免 F5）',
    onClick: async () => {
      if (applying) return;
      applying = true;
      applyBtn.disabled = true;
      applyBtn.textContent = '正在校验并热回写...';
      statusEl.innerHTML = '';
      try {
        const result = await executeHotApplyFlow({ apiClient, workspaceId, modalParent, signal });
        if (signal?.aborted) return;
        if (result?.cancelled) {
          applyBtn.disabled = false;
          applyBtn.textContent = '确认应用回酒馆（热回写免 F5）';
          applying = false;
          return;
        }
        const msg = result.action === 'overwrote_src_from_st'
          ? `已以酒馆最新覆盖工作区源码（原源码已备份至检查点 ${result.checkpointId}）。`
          : `已热回写至酒馆「${result.stAvatar}」${result.worldUpdated ? `及外部世界书「${result.boundWorldName}」` : ''}，已自动打检查点 ${result.checkpointId}${result.cacheRefresh?.refreshedCharacters ? '并即时刷新酒馆内存缓存（免 F5）' : ''}。`;
        statusEl.replaceChildren(el('div', { className: 'lca-callout is-info', textContent: msg }));
        applyBtn.textContent = '已应用回酒馆';
        onApplied?.(result);
      } catch (err) {
        if (signal?.aborted) return;
        statusEl.replaceChildren(el('div', { className: 'lca-callout is-danger', textContent: `回写失败：${err.message}` }));
        applyBtn.disabled = false;
        applyBtn.textContent = '确认应用回酒馆（热回写免 F5）';
      } finally {
        applying = false;
      }
    },
  });

  const checkBtn = el('button', {
    type: 'button',
    className: 'lca-btn is-sm',
    textContent: '0 Token 静态预检',
    onClick: async () => {
      statusEl.innerHTML = '';
      try {
        const chk = await apiClient.checkCard(workspaceId);
        statusEl.replaceChildren(renderLintResultCallout(chk, { onFixWithAgent }));
      } catch (err) {
        statusEl.replaceChildren(el('div', { className: 'lca-callout is-danger', textContent: `预检失败：${err.message}` }));
      }
    },
  });

  card.append(
    details,
    el('div', { className: 'lca-row', style: { marginTop: '8px', justifyContent: 'flex-end' } }, [checkBtn, applyBtn]),
    statusEl,
  );
  return card;
}

/**
 * Full standalone / IDE-tab Diff & Checkpoint Time-Machine Panel.
 */
export function createDiffAndCheckpointsView(container, {
  apiClient,
  workspaceId,
  initialTab = 'diff', // 'diff' | 'checkpoints'
  showHeader = true,
  onBack = null,
  onApplied = null,
  onRestored = null,
  onFixWithAgent = null,
  onCloseGlobalPopovers = null,
}) {
  let tab = initialTab;
  let diffSummary = null;
  let cpData = null;
  let lastLintResult = null;
  let wbSimInput = '';
  let wbSimResult = null;
  let wbSimBusy = false;
  let loading = true;
  let loadSeq = 0;
  let banner = '';
  let bannerIsErr = false;
  let confirmRestoreId = '';
  let applying = false;
  let destroyed = false;
  const viewAbortCtrl = new AbortController();

  container.innerHTML = '';
  const scrollEl = el('div', { className: 'lca-scroll' });
  container.appendChild(scrollEl);

  const exportMenu = createExportMenuController({
    apiClient,
    getScrollContainer: () => scrollEl,
    onCloseGlobalPopovers,
    onSuccess: ({ message }) => {
      if (destroyed) return;
      banner = message;
      bannerIsErr = false;
      render();
    },
    onError: ({ message }) => {
      if (destroyed) return;
      banner = message;
      bannerIsErr = true;
      render();
    },
  });

  async function loadAll({ silent = false } = {}) {
    const seq = ++loadSeq;
    if (!silent) {
      loading = true;
      render();
    }
    try {
      const [diffRes, cpRes] = await Promise.all([
        apiClient.getCardDiffSummary(workspaceId),
        apiClient.listCardCheckpoints(workspaceId),
      ]);
      if (destroyed || seq !== loadSeq) return;
      diffSummary = diffRes;
      cpData = cpRes;
    } catch (err) {
      if (destroyed || seq !== loadSeq) return;
      banner = `加载失败：${err.message}`;
      bannerIsErr = true;
    } finally {
      if (!destroyed && seq === loadSeq) {
        loading = false;
        render();
      }
    }
  }

  function render() {
    if (destroyed) return;
    exportMenu.beginRender();
    const prevTop = scrollEl.scrollTop;
    const frag = document.createDocumentFragment();

    if (showHeader) {
      frag.appendChild(el('div', { className: 'lca-subpage-bar' }, [
        onBack
          ? el('button', { type: 'button', className: 'lca-mini-icon-btn', title: '返回', 'aria-label': '返回', onClick: onBack }, [createIcon('chevronLeft')])
          : null,
        el('strong', { className: 'lca-subpage-title', textContent: `改动与检查点 · ${workspaceId}` }),
        el('button', { type: 'button', className: 'lca-mini-icon-btn', title: '刷新', 'aria-label': '刷新', onClick: () => loadAll() }, [createIcon('refresh')]),
      ]));

      frag.appendChild(el('div', { className: 'lca-tabs-bar', style: { marginBottom: '10px' } }, [
        el('button', {
          type: 'button',
          className: `lca-tab-btn ${tab === 'diff' ? 'is-active' : ''}`,
          textContent: `红绿 Diff (${diffSummary?.fileCount ?? 0})`,
          onClick: () => { tab = 'diff'; render(); },
        }),
        el('button', {
          type: 'button',
          className: `lca-tab-btn ${tab === 'checkpoints' ? 'is-active' : ''}`,
          textContent: `检查点时光机 (${cpData?.checkpoints?.length ?? 0}/${cpData?.maxCheckpoints ?? 10})`,
          onClick: () => { tab = 'checkpoints'; render(); },
        }),
      ]));
    }

    if (banner) {
      frag.appendChild(el('div', {
        className: `lca-callout ${bannerIsErr ? 'is-danger' : 'is-info'}`,
        textContent: banner,
      }));
    }

    if (loading) {
      frag.appendChild(el('div', { className: 'lca-muted', textContent: '正在扫描改动与检查点...' }));
    } else if (tab === 'diff') {
      const card = el('div', { className: 'lca-card' });
      const meta = diffSummary?.meta;
      card.appendChild(el('div', { className: 'lca-card-title' }, [
        el('span', { textContent: meta?.cardName ? `${meta.cardName} · 待回写改动` : '工作区待回写改动' }),
        el('div', { className: 'lca-row', style: { gap: '6px' } }, [
          meta?.stAvatar ? el('span', { className: 'lca-pill is-accent', textContent: `绑定: ${meta.stAvatar}` }) : el('span', { className: 'lca-pill', textContent: '新建未绑定' }),
        ]),
      ]));

      if (!diffSummary?.hasChanges) {
        card.appendChild(el('div', {
          className: 'lca-empty-inline',
          textContent: '当前源码与上次同步基线一致，没有未应用的改动。',
        }));
      } else {
        if (diffSummary.hasCustomCover) {
          const coverRow = el('div', {
            className: 'lca-callout is-info',
            style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
          }, [
            el('span', { textContent: '检测到已上传的自定义角色卡封面 PNG（.backups/custom-cover.png），原卡永久备份不受影响。' }),
            typeof apiClient?.revertCardFileDiff === 'function'
              ? el('button', {
                  type: 'button',
                  className: 'lca-btn is-sm',
                  textContent: '撤销封面',
                  onClick: async () => {
                    try {
                      await apiClient.revertCardFileDiff(workspaceId, '.backups/custom-cover.png');
                      if (destroyed) return;
                      banner = '已撤销待应用的自定义封面 PNG。';
                      bannerIsErr = false;
                      await loadAll({ silent: true });
                    } catch (err) {
                      if (destroyed) return;
                      banner = `撤销封面失败：${err.message}`;
                      bannerIsErr = true;
                      render();
                    }
                  },
                })
              : null,
          ]);
          card.appendChild(coverRow);
        }
        if (diffSummary.files.length > 0) {
          card.appendChild(el('div', {
            className: 'lca-muted',
            style: { marginBottom: '8px' },
            textContent: `共 ${diffSummary.fileCount} 个文件变更（+${diffSummary.totalAdded} / -${diffSummary.totalRemoved}）。点击单个文件按需加载 Diff，可按文件单独撤销：`,
          }));
          for (const f of diffSummary.files) {
            card.appendChild(createLazyDiffFileRow({
              apiClient,
              workspaceId,
              file: f,
              onReverted: async () => {
                if (destroyed) return;
                banner = `已撤销「${f.path}」的未应用改动（已恢复至基线）。`;
                bannerIsErr = false;
                onRestored?.({ action: 'reverted_single_file', path: f.path });
                await loadAll({ silent: true });
              },
            }));
          }
        }
      }

      if (lastLintResult) {
        card.appendChild(renderLintResultCallout(lastLintResult, {
          onFixWithAgent: typeof onFixWithAgent === 'function'
            ? (prompt) => onFixWithAgent({ workspaceId, prompt })
            : null,
        }));
      }

      card.appendChild(el('div', { className: 'lca-row', style: { marginTop: '12px', justifyContent: 'flex-end', flexWrap: 'wrap' } }, [
        exportMenu.hasExportSupport()
          ? exportMenu.createDropdown(workspaceId, { key: `diff:${workspaceId}`, align: 'right' })
          : null,
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '0 Token 静态预检',
          onClick: async () => {
            try {
              const chk = await apiClient.checkCard(workspaceId);
              if (destroyed) return;
              lastLintResult = chk;
              banner = '';
              render();
            } catch (err) {
              if (destroyed) return;
              banner = `预检出错：${err.message}`;
              bannerIsErr = true;
              render();
            }
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm is-primary',
          disabled: applying,
          textContent: applying ? '正在热回写...' : '确认应用回酒馆（免 F5）',
          onClick: async () => {
            applying = true;
            render();
            try {
              const res = await executeHotApplyFlow({
                apiClient,
                workspaceId,
                modalParent: container,
                signal: viewAbortCtrl.signal,
              });
              if (destroyed) return;
              if (!res?.cancelled) {
                lastLintResult = null;
                banner = res.action === 'overwrote_src_from_st'
                  ? `已以酒馆最新覆盖源码（检查点 ${res.checkpointId}）。`
                  : `已原地热回写至酒馆「${res.stAvatar}」${res.worldUpdated ? ` + 世界书「${res.boundWorldName}」` : ''}，已自动创建检查点 ${res.checkpointId}。`;
                bannerIsErr = false;
                onApplied?.(res);
                await loadAll({ silent: true });
              }
            } catch (err) {
              if (destroyed) return;
              banner = `应用回写失败：${err.message}`;
              bannerIsErr = true;
            } finally {
              applying = false;
              if (!destroyed) render();
            }
          },
        }),
      ]));
      frag.appendChild(card);

      // Compact collapsible 0-Token Worldbook Trigger Simulator
      if (typeof apiClient?.simulateCardWorldbook === 'function') {
        const simCard = el('div', { className: 'lca-card' });
        const simFold = el('details', { className: 'lca-fold', open: Boolean(wbSimResult) });
        simFold.appendChild(el('summary', { className: 'lca-fold-summary' }, [
          el('span', { textContent: '0 Token 世界书触发词模拟' }),
          el('span', { className: 'lca-pill', textContent: wbSimResult ? `命中 ${wbSimResult.triggeredCount} 条 (~${wbSimResult.estimatedTokens} tok)` : '零消耗' }),
        ]));
        const simBody = el('div', { className: 'lca-fold-body' });
        simBody.appendChild(el('div', {
          className: 'lca-muted',
          style: { marginBottom: '6px' },
          textContent: '输入一句模拟玩家台词，本地 0 Token 实测会激活哪些常驻/关键词世界书条目及 Token 占用：',
        }));
        const simRow = el('div', { className: 'lca-row', style: { gap: '6px', marginBottom: '8px' } }, [
          el('input', {
            className: 'lca-input',
            style: { flex: '1', minWidth: '0' },
            placeholder: '例如：我抽出黑刀，问起昨夜旧城区的线索...',
            value: wbSimInput,
            onInput: (e) => { wbSimInput = e.target.value; },
          }),
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm is-primary',
            disabled: wbSimBusy,
            textContent: wbSimBusy ? '模拟中...' : '立即测试',
            onClick: async () => {
              wbSimBusy = true;
              render();
              try {
                wbSimResult = await apiClient.simulateCardWorldbook(workspaceId, wbSimInput);
              } catch (err) {
                if (!destroyed) {
                  banner = `触发模拟失败：${err.message}`;
                  bannerIsErr = true;
                }
              } finally {
                wbSimBusy = false;
                if (!destroyed) render();
              }
            },
          }),
        ]);
        simBody.appendChild(simRow);

        if (wbSimResult) {
          simBody.appendChild(el('div', {
            className: 'lca-muted',
            style: { marginBottom: '6px' },
            textContent: `启用条目 ${wbSimResult.enabledEntries}/${wbSimResult.totalEntries} · 命中 ${wbSimResult.triggeredCount} 条（常驻 ${wbSimResult.constantCount} + 关键词 ${wbSimResult.keywordCount}）· 预计注入 ~${wbSimResult.estimatedTokens} tok`,
          }));
          if (wbSimResult.triggered.length === 0) {
            simBody.appendChild(el('div', { className: 'lca-empty-inline', textContent: '当前样本文本未触发任何世界书条目。' }));
          } else {
            const trigList = el('div', { className: 'lca-session-list' });
            for (const item of wbSimResult.triggered.slice(0, 30)) {
              trigList.appendChild(el('div', { className: 'lca-session-item', style: { padding: '6px 10px' } }, [
                el('div', { className: 'lca-session-title-row' }, [
                  el('span', { className: 'lca-session-title', textContent: item.comment }),
                  el('span', { className: `lca-pill ${item.reason === 'constant' ? 'is-accent' : 'is-ok'}`, textContent: item.reason === 'constant' ? '常驻' : `命中: ${(item.matchedKeys || []).slice(0, 3).join(', ')}` }),
                ]),
                el('div', { className: 'lca-muted', style: { fontSize: '11.5px', marginTop: '2px' }, textContent: `位置=${item.position} · 顺序=${item.order} · ~${item.tokens} tok (${item.charLength} 字)` }),
              ]));
            }
            simBody.appendChild(trigList);
          }
        }
        simFold.appendChild(simBody);
        simCard.appendChild(simFold);
        frag.appendChild(simCard);
      }
    } else {
      // Checkpoints Time Machine
      const cpCard = el('div', { className: 'lca-card' });
      cpCard.appendChild(el('div', { className: 'lca-card-title' }, [
        el('span', { textContent: `滚动检查点（上限 ${cpData?.maxCheckpoints || 10} 个，超限自动淘汰最旧）` }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm is-primary',
          textContent: '+ 手动打检查点',
          onClick: async () => {
            try {
              const res = await apiClient.createCardCheckpoint(workspaceId, '手动快照');
              if (destroyed) return;
              banner = `已创建手动检查点 ${res.checkpoint?.id}。`;
              bannerIsErr = false;
              await loadAll({ silent: true });
            } catch (err) {
              if (destroyed) return;
              banner = `创建检查点失败：${err.message}`;
              bannerIsErr = true;
              render();
            }
          },
        }),
      ]));

      if (cpData?.hasOriginalBackup) {
        const isConfirmOrig = confirmRestoreId === 'original';
        cpCard.appendChild(el('div', { className: 'lca-session-item is-selected', style: { marginBottom: '8px' } }, [
          el('div', { className: 'lca-session-title-row' }, [
            el('span', { className: 'lca-session-title', textContent: '永久只读原卡备份 (.backups/original.png)' }),
            el('span', { className: 'lca-pill is-ok', textContent: '永不覆盖' }),
          ]),
          el('div', {
            className: 'lca-muted',
            style: { margin: '4px 0 8px 0' },
            textContent: `原卡：${cpData.originalMeta?.stAvatar || 'original.png'}${cpData.originalMeta?.hasExternalWorld ? ` · 含原外部世界书 (${cpData.originalMeta.worldName})` : ''}`,
          }),
          el('button', {
            type: 'button',
            className: `lca-btn is-sm ${isConfirmOrig ? 'is-danger' : ''}`,
            textContent: isConfirmOrig ? '再点确认还原至原卡初始态' : '一键还原至入库原卡',
            onClick: async () => {
              if (!isConfirmOrig) {
                confirmRestoreId = 'original';
                render();
                return;
              }
              try {
                const res = await apiClient.restoreCardCheckpoint(workspaceId, 'original');
                if (destroyed) return;
                confirmRestoreId = '';
                banner = `已将源码还原至永久原卡备份（还原前已自动保存快照 ${res.safetyCheckpointId}）。`;
                bannerIsErr = false;
                onRestored?.(res);
                await loadAll({ silent: true });
              } catch (err) {
                if (destroyed) return;
                banner = `还原失败：${err.message}`;
                bannerIsErr = true;
                render();
              }
            },
          }),
        ]));
      }

      const list = cpData?.checkpoints || [];
      if (list.length === 0) {
        cpCard.appendChild(el('div', { className: 'lca-empty-inline', textContent: '暂无滚动检查点。' }));
      } else {
        const listEl = el('div', { className: 'lca-session-list' });
        for (const cp of list) {
          const isArmed = confirmRestoreId === cp.id;
          listEl.appendChild(el('div', { className: 'lca-session-item' }, [
            el('div', { className: 'lca-session-title-row' }, [
              el('span', { className: 'lca-session-title', textContent: cp.label || cp.id }),
              el('span', { className: 'lca-pill', textContent: formatTime(cp.createdAt) }),
            ]),
            el('div', {
              className: 'lca-muted',
              style: { margin: '4px 0 8px 0' },
              textContent: `ID: ${cp.id} · ${cp.fileCount} 个文件${cp.hasStSnapshot ? ' · 含酒馆原快照' : ''}`,
            }),
            el('button', {
              type: 'button',
              className: `lca-btn is-sm ${isArmed ? 'is-danger' : ''}`,
              textContent: isArmed ? '确认时光倒流到此检查点' : '时光倒流恢复',
              onClick: async () => {
                if (!isArmed) {
                  confirmRestoreId = cp.id;
                  render();
                  return;
                }
                try {
                  const res = await apiClient.restoreCardCheckpoint(workspaceId, cp.id);
                  if (destroyed) return;
                  confirmRestoreId = '';
                  banner = `已时光倒流恢复至 ${cp.id}（恢复前已自动保存安全快照 ${res.safetyCheckpointId}）。`;
                  bannerIsErr = false;
                  onRestored?.(res);
                  await loadAll({ silent: true });
                } catch (err) {
                  if (destroyed) return;
                  banner = `恢复失败：${err.message}`;
                  bannerIsErr = true;
                  render();
                }
              },
            }),
          ]));
        }
        cpCard.appendChild(listEl);
      }

      frag.appendChild(cpCard);
    }

    scrollEl.replaceChildren(frag);
    scrollEl.scrollTop = prevTop;
  }

  return {
    activate() {
      return loadAll();
    },
    refresh() {
      return loadAll({ silent: true });
    },
    setTab(nextTab) {
      tab = nextTab;
      render();
    },
    closePopovers() {
      exportMenu.close();
    },
    handleEscape() {
      return exportMenu.handleEscape();
    },
    destroy() {
      destroyed = true;
      exportMenu.destroy();
      viewAbortCtrl.abort('VIEW_UNMOUNTED');
      container.innerHTML = '';
    },
  };
}
