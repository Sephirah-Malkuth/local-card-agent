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
 * Manages mobile soft-keyboard lift (visualViewport) + 3 window modes (fullscreen/drawer/floating).
 */
export function createViewportController(shellEl, headerEl, { onViewportChange } = {}) {
  let mode = WINDOW_MODES.FULLSCREEN;
  let floatPos = { left: 48, top: 48 };
  let dragState = null;
  const disposers = [];

  function syncViewport() {
    const vv = getVisibleViewport();
    const layoutHeight = globalThis.innerHeight || vv.height;
    const keyboardLikelyOpen = layoutHeight - vv.height > 120;

    shellEl.style.setProperty('--lca-vv-width', `${Math.round(vv.width)}px`);
    shellEl.style.setProperty('--lca-vv-height', `${Math.round(vv.height)}px`);
    shellEl.style.setProperty('--lca-vv-top', `${Math.round(vv.top)}px`);
    shellEl.style.setProperty('--lca-vv-left', `${Math.round(vv.left)}px`);
    shellEl.classList.toggle('is-keyboard-open', keyboardLikelyOpen);

    // On narrow mobile screens, floating automatically behaves like fullscreen to prevent off-screen trapping
    const effectiveMode = mode === WINDOW_MODES.FLOATING && vv.width < 640
      ? WINDOW_MODES.FULLSCREEN
      : mode;

    shellEl.classList.remove('mode-fullscreen', 'mode-drawer', 'mode-floating');
    shellEl.classList.add(`mode-${effectiveMode}`);

    if (effectiveMode === WINDOW_MODES.FLOATING) {
      clampFloatingPosition(vv);
    }

    onViewportChange?.({ vv, keyboardLikelyOpen, effectiveMode });
  }

  function clampFloatingPosition(vv = getVisibleViewport()) {
    const rect = shellEl.getBoundingClientRect();
    const w = rect.width || Math.min(620, vv.width - 24);
    const h = rect.height || Math.min(760, vv.height - 24);
    const maxLeft = Math.max(8, vv.left + vv.width - w - 8);
    const maxTop = Math.max(8, vv.top + vv.height - h - 8);
    floatPos.left = Math.max(vv.left + 8, Math.min(maxLeft, floatPos.left));
    floatPos.top = Math.max(vv.top + 8, Math.min(maxTop, floatPos.top));
    shellEl.style.setProperty('--lca-float-left', `${Math.round(floatPos.left)}px`);
    shellEl.style.setProperty('--lca-float-top', `${Math.round(floatPos.top)}px`);
  }

  function setMode(nextMode) {
    mode = Object.values(WINDOW_MODES).includes(nextMode) ? nextMode : WINDOW_MODES.FULLSCREEN;
    syncViewport();
  }

  // Floating window drag by header
  function onPointerDown(e) {
    if (mode !== WINDOW_MODES.FLOATING) return;
    if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (e.target?.closest?.('button, select, input, a')) return;
    const rect = shellEl.getBoundingClientRect();
    dragState = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originLeft: rect.left,
      originTop: rect.top,
    };
    try {
      headerEl.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  }

  function onPointerMove(e) {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    floatPos.left = dragState.originLeft + (e.clientX - dragState.startX);
    floatPos.top = dragState.originTop + (e.clientY - dragState.startY);
    clampFloatingPosition();
  }

  function finishDrag(e) {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    try {
      headerEl.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    dragState = null;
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

  const onResize = () => syncViewport();
  globalThis.addEventListener('resize', onResize);
  globalThis.addEventListener('orientationchange', onResize);
  disposers.push(() => {
    globalThis.removeEventListener('resize', onResize);
    globalThis.removeEventListener('orientationchange', onResize);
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
