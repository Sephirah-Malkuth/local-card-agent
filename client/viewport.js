import { WINDOW_MODES } from '../shared/constants.js';

export function getVisibleViewport() {
  const vv = globalThis.visualViewport;
  if (vv) {
    return {
      left: vv.offsetLeft || 0,
      top: vv.offsetTop || 0,
      width: vv.width || globalThis.innerWidth || 375,
      height: vv.height || globalThis.innerHeight || 667,
    };
  }
  return {
    left: 0,
    top: 0,
    width: globalThis.innerWidth || 375,
    height: globalThis.innerHeight || 667,
  };
}

/**
 * Computes compact floating window dimensions matching CSS rules so initial placement
 * and drag clamping stay exact even before layout measurement.
 */
export function computeFloatingDimensions(vv = getVisibleViewport(), keyboardLikelyOpen = false) {
  const vw = Math.max(240, Number(vv.width) || 375);
  const vh = Math.max(240, Number(vv.height) || 667);
  if (vw < 640) {
    if (keyboardLikelyOpen) {
      return {
        width: Math.min(340, Math.max(240, vw - 16)),
        height: Math.min(380, Math.max(220, vh - 16)),
      };
    }
    return {
      width: Math.min(318, Math.max(240, vw - 36)),
      height: Math.min(410, Math.max(280, Math.round(vh * 0.60))),
    };
  }
  return {
    width: Math.min(520, Math.max(320, vw - 48)),
    height: Math.min(580, Math.max(340, vh - 80)),
  };
}

/**
 * Manages mobile soft-keyboard lift (visualViewport) + 3 window modes (fullscreen/drawer/floating).
 * - Respects floating mode on BOTH mobile and desktop (shrinks compactly instead of forcing fullscreen).
 * - Deduplicates CSS custom property writes & batches resize/scroll/drag via rAF to prevent mobile jank.
 */
export function createViewportController(shellEl, headerEl, { onViewportChange } = {}) {
  let mode = WINDOW_MODES.FULLSCREEN;
  let floatPos = null; // null until first floating layout so we center cleanly in current viewport
  let dragState = null;
  let syncRafId = null;
  let dragRafId = null;
  let pendingDragCoords = null;
  let lastApplied = {
    width: null,
    height: null,
    top: null,
    left: null,
    keyboardLikelyOpen: null,
    effectiveMode: null,
    floatLeft: null,
    floatTop: null,
  };
  const disposers = [];

  const scheduleFrame = (fn) => {
    if (typeof globalThis.requestAnimationFrame === 'function') {
      return globalThis.requestAnimationFrame(fn);
    }
    fn();
    return null;
  };
  const cancelFrame = (id) => {
    if (id !== null && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(id);
    }
  };

  function writeFloatVars(left, top) {
    const rLeft = Math.round(left);
    const rTop = Math.round(top);
    if (lastApplied.floatLeft !== rLeft) {
      lastApplied.floatLeft = rLeft;
      shellEl.style.setProperty('--lca-float-left', `${rLeft}px`);
    }
    if (lastApplied.floatTop !== rTop) {
      lastApplied.floatTop = rTop;
      shellEl.style.setProperty('--lca-float-top', `${rTop}px`);
    }
  }

  function clampFloatingPosition(vv = getVisibleViewport(), keyboardLikelyOpen = false, cachedDims = null) {
    const rect = cachedDims ? null : shellEl.getBoundingClientRect?.();
    const fallbackDims = computeFloatingDimensions(vv, keyboardLikelyOpen);
    const w = cachedDims?.width || (rect && rect.width > 0 ? rect.width : fallbackDims.width);
    const h = cachedDims?.height || (rect && rect.height > 0 ? rect.height : fallbackDims.height);
    const margin = 8;

    if (!floatPos) {
      floatPos = {
        left: vv.left + Math.max(margin, (vv.width - w) / 2),
        top: vv.top + Math.max(margin, Math.round((vv.height - h) * 0.42)),
      };
    }

    const minLeft = vv.left + margin;
    const maxLeft = Math.max(minLeft, vv.left + vv.width - w - margin);
    const minTop = vv.top + margin;
    const maxTop = Math.max(minTop, vv.top + vv.height - h - margin);

    floatPos.left = Math.max(minLeft, Math.min(maxLeft, floatPos.left));
    floatPos.top = Math.max(minTop, Math.min(maxTop, floatPos.top));
    writeFloatVars(floatPos.left, floatPos.top);
  }

  function syncViewport() {
    const vv = getVisibleViewport();
    const layoutHeight = globalThis.innerHeight || vv.height;
    const keyboardLikelyOpen = layoutHeight - vv.height > 120;
    const rWidth = Math.round(vv.width);
    const rHeight = Math.round(vv.height);
    const rTop = Math.round(vv.top);
    const rLeft = Math.round(vv.left);

    let changed = false;
    if (lastApplied.width !== rWidth) {
      lastApplied.width = rWidth;
      shellEl.style.setProperty('--lca-vv-width', `${rWidth}px`);
      changed = true;
    }
    if (lastApplied.height !== rHeight) {
      lastApplied.height = rHeight;
      shellEl.style.setProperty('--lca-vv-height', `${rHeight}px`);
      changed = true;
    }
    if (lastApplied.top !== rTop) {
      lastApplied.top = rTop;
      shellEl.style.setProperty('--lca-vv-top', `${rTop}px`);
      changed = true;
    }
    if (lastApplied.left !== rLeft) {
      lastApplied.left = rLeft;
      shellEl.style.setProperty('--lca-vv-left', `${rLeft}px`);
      changed = true;
    }
    if (lastApplied.keyboardLikelyOpen !== keyboardLikelyOpen) {
      lastApplied.keyboardLikelyOpen = keyboardLikelyOpen;
      shellEl.classList.toggle('is-keyboard-open', keyboardLikelyOpen);
      changed = true;
    }

    // Floating mode stays genuinely compact & draggable on BOTH mobile and desktop viewports
    const effectiveMode = mode;
    if (lastApplied.effectiveMode !== effectiveMode) {
      lastApplied.effectiveMode = effectiveMode;
      shellEl.classList.remove('mode-fullscreen', 'mode-drawer', 'mode-floating');
      shellEl.classList.add(`mode-${effectiveMode}`);
      changed = true;
    }

    if (effectiveMode === WINDOW_MODES.FLOATING && changed) {
      clampFloatingPosition(vv, keyboardLikelyOpen);
    }

    if (changed) {
      onViewportChange?.({ vv, keyboardLikelyOpen, effectiveMode });
    }
  }

  function scheduleSyncViewport() {
    if (syncRafId !== null) return;
    syncRafId = scheduleFrame(() => {
      syncRafId = null;
      syncViewport();
    });
  }

  function setMode(nextMode) {
    const validNext = Object.values(WINDOW_MODES).includes(nextMode) ? nextMode : WINDOW_MODES.FULLSCREEN;
    const enteringFloating = validNext === WINDOW_MODES.FLOATING && mode !== WINDOW_MODES.FLOATING;
    mode = validNext;
    if (enteringFloating && !floatPos) {
      const vv = getVisibleViewport();
      const kb = (globalThis.innerHeight || vv.height) - vv.height > 120;
      const dims = computeFloatingDimensions(vv, kb);
      floatPos = {
        left: vv.left + Math.max(8, (vv.width - dims.width) / 2),
        top: vv.top + Math.max(8, Math.round((vv.height - dims.height) * 0.42)),
      };
    }
    syncViewport();
  }

  // Floating window drag by header (rAF-batched, zero per-pixel layout thrashing)
  function onPointerDown(e) {
    if (mode !== WINDOW_MODES.FLOATING) return;
    if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (e.target?.closest?.('button, select, input, a')) return;
    const rect = shellEl.getBoundingClientRect();
    const vv = getVisibleViewport();
    dragState = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originLeft: rect.left,
      originTop: rect.top,
      width: rect.width,
      height: rect.height,
      vv,
    };
    shellEl.classList.add('is-dragging');
    try {
      headerEl.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  }

  function applyPendingDrag() {
    dragRafId = null;
    if (!dragState || !pendingDragCoords) return;
    const { left, top } = pendingDragCoords;
    pendingDragCoords = null;
    if (!floatPos) floatPos = { left, top };
    else {
      floatPos.left = left;
      floatPos.top = top;
    }
    clampFloatingPosition(dragState.vv, Boolean(lastApplied.keyboardLikelyOpen), {
      width: dragState.width,
      height: dragState.height,
    });
  }

  function onPointerMove(e) {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    pendingDragCoords = {
      left: dragState.originLeft + (e.clientX - dragState.startX),
      top: dragState.originTop + (e.clientY - dragState.startY),
    };
    if (dragRafId === null) {
      dragRafId = scheduleFrame(applyPendingDrag);
    }
  }

  function finishDrag(e) {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    if (dragRafId !== null) {
      cancelFrame(dragRafId);
      applyPendingDrag();
    }
    shellEl.classList.remove('is-dragging');
    try {
      headerEl.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    dragState = null;
    pendingDragCoords = null;
  }

  headerEl.addEventListener('pointerdown', onPointerDown);
  headerEl.addEventListener('pointermove', onPointerMove);
  headerEl.addEventListener('pointerup', finishDrag);
  headerEl.addEventListener('pointercancel', finishDrag);
  disposers.push(() => {
    headerEl.removeEventListener('pointerdown', onPointerDown);
    headerEl.removeEventListener('pointermove', onPointerMove);
    headerEl.removeEventListener('pointerup', finishDrag);
    headerEl.removeEventListener('pointercancel', finishDrag);
  });

  const onResize = () => scheduleSyncViewport();
  globalThis.addEventListener?.('resize', onResize);
  globalThis.addEventListener?.('orientationchange', onResize);
  disposers.push(() => {
    globalThis.removeEventListener?.('resize', onResize);
    globalThis.removeEventListener?.('orientationchange', onResize);
  });

  if (globalThis.visualViewport) {
    globalThis.visualViewport.addEventListener('resize', onResize);
    globalThis.visualViewport.addEventListener('scroll', onResize);
    disposers.push(() => {
      globalThis.visualViewport.removeEventListener('resize', onResize);
      globalThis.visualViewport.removeEventListener('scroll', onResize);
    });
  }

  syncViewport();

  return {
    setMode,
    getMode: () => mode,
    syncViewport,
    destroy() {
      cancelFrame(syncRafId);
      syncRafId = null;
      cancelFrame(dragRafId);
      dragRafId = null;
      while (disposers.length) {
        try {
          disposers.pop()();
        } catch {
          // ignore
        }
      }
    },
  };
}
