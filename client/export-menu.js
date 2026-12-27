import { createIcon } from './icons.js';

export const EXPORT_MENU_OPTIONS = Object.freeze([
  Object.freeze({
    format: 'png',
    title: '导出为 PNG（成品卡）',
    description: '含封面与完整世界书/正则，可直接发卡或导入酒馆',
    badge: '成品卡',
    badgeClass: 'is-ok',
    busyLabel: '导出 PNG 中...',
    formatLabel: '成品 PNG',
    separatorAfter: false,
  }),
  Object.freeze({
    format: 'json',
    title: '导出为 JSON（成品卡）',
    description: '轻量纯文本 CCV3，不含封面图，适合审卡或纯文本导入',
    badge: '成品卡',
    badgeClass: 'is-accent',
    busyLabel: '导出 JSON 中...',
    formatLabel: '成品 JSON',
    separatorAfter: true,
  }),
  Object.freeze({
    format: 'zip',
    title: '导出为源码 ZIP（开发源码）',
    description: '仅含 src/ 目录，供电脑端 IDE / Vibe Coding 继续开发',
    badge: '开发源码',
    badgeClass: '',
    busyLabel: '打包 ZIP 中...',
    formatLabel: '源码 ZIP',
    separatorAfter: false,
  }),
]);

export function formatExportSuccessMessage({ format, filename, warningCount = 0 }) {
  const safeName = String(filename || '');
  const warnings = Number(warningCount) || 0;
  if (format === 'png') {
    if (warnings > 0) {
      return `已导出成品角色卡 PNG「${safeName}」，含 ${warnings} 条静态预检提示，可在预检查看。`;
    }
    return `已导出成品角色卡 PNG「${safeName}」（含封面与完整世界书/正则，不含会话与密钥）。`;
  }
  if (format === 'json') {
    if (warnings > 0) {
      return `已导出成品角色卡 JSON「${safeName}」，含 ${warnings} 条静态预检提示，可在预检查看。`;
    }
    return `已导出成品角色卡 JSON「${safeName}」（轻量纯文本 CCV3，不含封面图与会话/密钥）。`;
  }
  return `已导出开发源码 ZIP「${safeName}」（仅含 src/ 目录，不含会话记录与密钥）。`;
}

export function triggerBlobDownload(blob, filename) {
  if (typeof URL?.createObjectURL !== 'function' || typeof document?.createElement !== 'function') return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body?.appendChild?.(a);
  a.click?.();
  a.remove?.();
  const timer = setTimeout(() => {
    try {
      URL.revokeObjectURL?.(url);
    } catch {
      // ignore
    }
  }, 1000);
  timer?.unref?.();
}

function positionExportMenu(btnEl, menuEl, scrollContainerEl, align = 'auto') {
  menuEl.classList.remove('is-align-right', 'is-up');
  menuEl.style.left = '';
  menuEl.style.right = '';

  const btnRect = btnEl.getBoundingClientRect?.();
  const menuRect = menuEl.getBoundingClientRect?.();
  const boundsEl = scrollContainerEl || document.documentElement;
  const boundsRect = boundsEl?.getBoundingClientRect?.();

  if (!btnRect || !menuRect || !boundsRect || menuRect.width <= 0 || boundsRect.width <= 0) {
    if (align === 'right') menuEl.classList.add('is-align-right');
    return;
  }

  // Flip upward when space below is tight inside the scroll viewport
  const spaceBelow = boundsRect.bottom - btnRect.bottom;
  const spaceAbove = btnRect.top - boundsRect.top;
  if (spaceBelow < menuRect.height + 10 && spaceAbove > spaceBelow) {
    menuEl.classList.add('is-up');
  }

  // Keep menu strictly inside container width (especially 360px mobile narrow screens)
  const pad = 8;
  const fitsLeft = btnRect.left + menuRect.width <= boundsRect.right - pad;
  const fitsRight = btnRect.right - menuRect.width >= boundsRect.left + pad;

  if (align === 'right') {
    if (fitsRight) {
      menuEl.classList.add('is-align-right');
      return;
    }
    if (fitsLeft) return;
  } else {
    if (fitsLeft) return;
    if (fitsRight) {
      menuEl.classList.add('is-align-right');
      return;
    }
  }

  // Narrow viewport fallback: clamp horizontal offset inside scroll bounds
  const minLeft = boundsRect.left + pad - btnRect.left;
  const maxLeft = boundsRect.right - pad - menuRect.width - btnRect.left;
  const clamped = Math.max(minLeft, Math.min(0, maxLeft));
  menuEl.style.left = `${Math.round(clamped)}px`;
  menuEl.style.right = 'auto';
}

/**
 * Shared 「导出 ▾」 (PNG / JSON / Source ZIP) popover dropdown controller for Card Library & Diff View:
 * - Same-screen & cross-view mutual exclusion
 * - Outside click & Escape dismissal without resetting `.lca-scroll`
 * - Anti-double-click busy lock during download
 */
export function createExportMenuController({
  apiClient,
  getScrollContainer = () => null,
  onCloseGlobalPopovers = null,
  onSuccess = null,
  onError = null,
}) {
  let openKey = '';
  let busyKey = '';
  let busyFormat = '';
  let destroyed = false;
  const registry = new Map(); // key -> { wrapEl, btnEl, labelEl, chevEl, menuEl, itemBtns }

  function hasExportSupport() {
    return typeof apiClient?.downloadCardExport === 'function'
      || typeof apiClient?.downloadCardSrcZip === 'function';
  }

  function getOptionMeta(format) {
    return EXPORT_MENU_OPTIONS.find((opt) => opt.format === format) || EXPORT_MENU_OPTIONS[0];
  }

  function syncTriggerDom(key, entry) {
    if (!entry) return;
    const isBusy = busyKey === key;
    const isAnyBusy = Boolean(busyKey);
    const isOpen = openKey === key && !isAnyBusy;
    const opt = isBusy ? getOptionMeta(busyFormat) : null;

    entry.btnEl.disabled = isAnyBusy;
    entry.btnEl.classList.toggle('is-open', isOpen);
    entry.btnEl.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    entry.labelEl.textContent = isBusy ? (opt?.busyLabel || '导出中...') : '导出';
    if (entry.chevEl) {
      entry.chevEl.style.display = isBusy ? 'none' : '';
    }
    entry.menuEl.classList.toggle('is-open', isOpen);
    for (const itemBtn of entry.itemBtns) {
      const fmt = itemBtn.dataset.exportFormat;
      const supported = fmt === 'zip'
        ? (typeof apiClient?.downloadCardExport === 'function' || typeof apiClient?.downloadCardSrcZip === 'function')
        : typeof apiClient?.downloadCardExport === 'function';
      itemBtn.disabled = isAnyBusy || !supported;
    }
  }

  function syncAllDom() {
    for (const [k, entry] of registry.entries()) {
      syncTriggerDom(k, entry);
    }
  }

  function close() {
    if (!openKey) return false;
    const prevKey = openKey;
    openKey = '';
    syncTriggerDom(prevKey, registry.get(prevKey));
    return true;
  }

  function open(key, align = 'auto') {
    if (destroyed || busyKey) return;
    if (openKey === key) {
      close();
      return;
    }
    if (openKey) {
      close();
    }
    onCloseGlobalPopovers?.();
    openKey = key;
    const entry = registry.get(key);
    if (!entry) return;
    syncTriggerDom(key, entry);
    positionExportMenu(entry.btnEl, entry.menuEl, getScrollContainer?.(), align);
  }

  async function runExport(key, workspaceId, format) {
    if (destroyed || busyKey) return;
    close();
    busyKey = key;
    busyFormat = format;
    syncAllDom();

    const opt = getOptionMeta(format);
    try {
      let res;
      if (typeof apiClient?.downloadCardExport === 'function') {
        res = await apiClient.downloadCardExport(workspaceId, format);
      } else if (format === 'zip' && typeof apiClient?.downloadCardSrcZip === 'function') {
        const legacy = await apiClient.downloadCardSrcZip(workspaceId, { includePng: false });
        res = { ...legacy, format: 'zip', warningCount: 0 };
      } else {
        throw new Error(`当前客户端未启用 ${opt.formatLabel} 导出接口。`);
      }

      if (destroyed) return;
      triggerBlobDownload(res.blob, res.filename);
      const warningCount = Number(res.warningCount) || 0;
      const message = formatExportSuccessMessage({
        format,
        filename: res.filename,
        warningCount,
      });
      busyKey = '';
      busyFormat = '';
      syncAllDom();
      onSuccess?.({
        workspaceId,
        format,
        filename: res.filename,
        warningCount,
        message,
      });
    } catch (err) {
      if (destroyed) return;
      busyKey = '';
      busyFormat = '';
      syncAllDom();
      onError?.({
        workspaceId,
        format,
        error: err,
        message: `导出 ${opt.formatLabel} 失败：${err?.message || String(err)}`,
      });
    }
  }

  const onDocClick = (e) => {
    if (destroyed || !openKey) return;
    const activeEntry = registry.get(openKey);
    if (!activeEntry || !activeEntry.wrapEl.contains(e.target)) {
      close();
    }
  };

  const onDocKeyDown = (e) => {
    if (destroyed || !openKey) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onDocKeyDown);

  return {
    hasExportSupport,
    beginRender() {
      openKey = '';
      registry.clear();
    },
    createDropdown(workspaceId, { key = workspaceId, align = 'auto' } = {}) {
      const wrapEl = document.createElement('div');
      wrapEl.className = 'lca-export-dropdown';

      const labelEl = document.createElement('span');
      const chevEl = createIcon('chevronDown');
      const btnEl = document.createElement('button');
      btnEl.type = 'button';
      btnEl.className = 'lca-btn is-sm lca-export-trigger';
      btnEl.title = '导出成品角色卡（PNG / JSON）或开发源码 ZIP';
      btnEl.setAttribute('aria-haspopup', 'menu');
      btnEl.setAttribute('aria-expanded', 'false');
      btnEl.append(labelEl, chevEl);

      btnEl.addEventListener('click', (e) => {
        e.stopPropagation();
        open(key, align);
      });

      const menuEl = document.createElement('div');
      menuEl.className = 'lca-export-menu';
      menuEl.setAttribute('role', 'menu');
      menuEl.addEventListener('click', (e) => e.stopPropagation());

      const itemBtns = [];
      for (const opt of EXPORT_MENU_OPTIONS) {
        const itemBtn = document.createElement('button');
        itemBtn.type = 'button';
        itemBtn.className = 'lca-export-item';
        itemBtn.setAttribute('role', 'menuitem');
        itemBtn.dataset.exportFormat = opt.format;

        const head = document.createElement('div');
        head.className = 'lca-export-item-head';
        const titleEl = document.createElement('span');
        titleEl.className = 'lca-export-item-title';
        titleEl.textContent = opt.title;
        const badgeEl = document.createElement('span');
        badgeEl.className = `lca-pill ${opt.badgeClass}`.trim();
        badgeEl.textContent = opt.badge;
        head.append(titleEl, badgeEl);

        const descEl = document.createElement('span');
        descEl.className = 'lca-export-item-desc';
        descEl.textContent = opt.description;

        itemBtn.append(head, descEl);
        itemBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          runExport(key, workspaceId, opt.format);
        });

        itemBtns.push(itemBtn);
        menuEl.appendChild(itemBtn);

        if (opt.separatorAfter) {
          const sep = document.createElement('div');
          sep.className = 'lca-popover-sep';
          menuEl.appendChild(sep);
        }
      }

      wrapEl.append(btnEl, menuEl);
      const entry = { wrapEl, btnEl, labelEl, chevEl, menuEl, itemBtns };
      registry.set(key, entry);
      syncTriggerDom(key, entry);
      return wrapEl;
    },
    close,
    handleEscape() {
      return close();
    },
    isOpen() {
      return Boolean(openKey);
    },
    destroy() {
      destroyed = true;
      openKey = '';
      busyKey = '';
      busyFormat = '';
      registry.clear();
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onDocKeyDown);
    },
  };
}
