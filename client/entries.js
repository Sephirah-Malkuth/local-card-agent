import { PLUGIN_DISPLAY_NAME } from '../shared/constants.js';
import {
  loadOrbPlacement,
  resetOrbPlacement,
  saveOrbPlacement,
} from './storage.js';
import { getVisibleViewport } from './viewport.js';

const DRAG_THRESHOLD_PX = 5;
const ORB_SIZE = 48;
const EDGE_MARGIN = 10;

export function createCommandRegistry() {
  const commands = new Map();

  function register(id, handler) {
    commands.set(id, handler);
    return () => commands.delete(id);
  }

  function dispatch(id, payload = {}) {
    const fn = commands.get(id);
    if (!fn) return undefined;
    return fn(payload);
  }

  return { register, dispatch };
}

/**
 * Multi-form entry launcher (Orb + ST Top Bar + Extensions Menu + Extensions Settings Drawer).
 * Follows C11 4-layer decoupled architecture with unified Pointer Events & full destroy cleanup.
 */
export function createEntryManager(commandRegistry, { getSettings }) {
  const disposers = [];
  let orbEl = null;
  let topbarBtn = null;
  let extMenuBtn = null;
  let extDrawerEl = null;
  let orbState = loadOrbPlacement();
  let gesture = null;

  function clampOrbCoords(x, y) {
    const vv = getVisibleViewport();
    const minX = vv.left + EDGE_MARGIN;
    const maxX = Math.max(minX, vv.left + vv.width - ORB_SIZE - EDGE_MARGIN);
    const minY = vv.top + 48;
    const maxY = Math.max(minY, vv.top + vv.height - ORB_SIZE - EDGE_MARGIN);
    return {
      x: Math.max(minX, Math.min(maxX, x)),
      y: Math.max(minY, Math.min(maxY, y)),
      vv,
      minX,
      maxX,
      minY,
      maxY,
    };
  }

  function applyOrbFromState() {
    if (!orbEl) return;
    const vv = getVisibleViewport();
    const rawX = orbState.docked
      ? (orbState.side === 'left' ? vv.left + EDGE_MARGIN : vv.left + vv.width - ORB_SIZE - EDGE_MARGIN)
      : vv.left + orbState.fx * Math.max(1, vv.width - ORB_SIZE);
    const rawY = vv.top + orbState.fy * Math.max(1, vv.height - ORB_SIZE);
    const clamped = clampOrbCoords(rawX, rawY);
    orbEl.style.left = `${Math.round(clamped.x)}px`;
    orbEl.style.top = `${Math.round(clamped.y)}px`;
  }

  function mountOrb() {
    document.getElementById('lca-floating-orb')?.remove();
    orbEl = document.createElement('button');
    orbEl.id = 'lca-floating-orb';
    orbEl.type = 'button';
    orbEl.className = 'lca-orb';
    orbEl.setAttribute('aria-label', `打开${PLUGIN_DISPLAY_NAME}`);
    orbEl.title = `${PLUGIN_DISPLAY_NAME}（点击打开，拖动可吸边）`;

    const badge = document.createElement('span');
    badge.className = 'lca-orb-badge';
    badge.textContent = 'LCA';
    orbEl.appendChild(badge);

    const onPointerDown = (e) => {
      if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
      if (gesture) return;
      const rect = orbEl.getBoundingClientRect();
      gesture = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: rect.left,
        originY: rect.top,
        currentX: rect.left,
        currentY: rect.top,
        dragging: false,
      };
      try {
        orbEl.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    };

    const onPointerMove = (e) => {
      if (!gesture || e.pointerId !== gesture.pointerId) return;
      const dist = Math.hypot(e.clientX - gesture.startX, e.clientY - gesture.startY);
      if (dist > DRAG_THRESHOLD_PX) {
        gesture.dragging = true;
        orbEl.classList.add('is-dragging');
      }
      if (gesture.dragging) {
        const clamped = clampOrbCoords(
          gesture.originX + (e.clientX - gesture.startX),
          gesture.originY + (e.clientY - gesture.startY),
        );
        gesture.currentX = clamped.x;
        gesture.currentY = clamped.y;
        orbEl.style.left = `${Math.round(clamped.x)}px`;
        orbEl.style.top = `${Math.round(clamped.y)}px`;
      }
    };

    const finishGesture = (e, cancelled) => {
      if (!gesture || e.pointerId !== gesture.pointerId) return;
      const snapshot = gesture;
      gesture = null;
      orbEl.classList.remove('is-dragging');
      try {
        orbEl.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      if (cancelled) {
        applyOrbFromState();
        return;
      }
      if (snapshot.dragging) {
        const vv = getVisibleViewport();
        const centerX = snapshot.currentX + ORB_SIZE / 2;
        const side = centerX < vv.left + vv.width / 2 ? 'left' : 'right';
        const fy = Math.max(0, Math.min(1, (snapshot.currentY - vv.top) / Math.max(1, vv.height - ORB_SIZE)));
        orbState = {
          version: 1,
          side,
          docked: true,
          fx: side === 'left' ? 0.02 : 0.96,
          fy,
        };
        saveOrbPlacement(orbState);
        applyOrbFromState();
      } else {
        commandRegistry.dispatch('workbench.toggle', { source: 'orb' });
      }
    };

    const onKeyDown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        commandRegistry.dispatch('workbench.toggle', { source: 'orb-key' });
      }
    };

    const onPointerUp = (e) => finishGesture(e, false);
    const onPointerCancel = (e) => finishGesture(e, true);

    orbEl.addEventListener('pointerdown', onPointerDown);
    orbEl.addEventListener('pointermove', onPointerMove);
    orbEl.addEventListener('pointerup', onPointerUp);
    orbEl.addEventListener('pointercancel', onPointerCancel);
    orbEl.addEventListener('keydown', onKeyDown);

    document.body.appendChild(orbEl);
    applyOrbFromState();

    const onResize = () => applyOrbFromState();
    globalThis.addEventListener('resize', onResize);
    globalThis.visualViewport?.addEventListener('resize', onResize);

    disposers.push(() => {
      orbEl?.removeEventListener('pointerdown', onPointerDown);
      orbEl?.removeEventListener('pointermove', onPointerMove);
      orbEl?.removeEventListener('pointerup', onPointerUp);
      orbEl?.removeEventListener('pointercancel', onPointerCancel);
      orbEl?.removeEventListener('keydown', onKeyDown);
      globalThis.removeEventListener('resize', onResize);
      globalThis.visualViewport?.removeEventListener('resize', onResize);
      orbEl?.remove();
      orbEl = null;
    });
  }

  function mountTopbarButton() {
    document.getElementById('lca-topbar-btn')?.remove();
    const holder = document.getElementById('top-settings-holder');
    if (!holder) return;

    topbarBtn = document.createElement('div');
    topbarBtn.id = 'lca-topbar-btn';
    topbarBtn.className = 'drawer lca-topbar-btn';
    topbarBtn.setAttribute('role', 'button');
    topbarBtn.setAttribute('tabindex', '0');
    topbarBtn.title = PLUGIN_DISPLAY_NAME;

    const icon = document.createElement('div');
    icon.className = 'drawer-icon fa-solid fa-wand-magic-sparkles fa-fw closedIcon interactable';
    topbarBtn.appendChild(icon);

    const onClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      commandRegistry.dispatch('workbench.toggle', { source: 'topbar' });
    };
    const onKey = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        commandRegistry.dispatch('workbench.toggle', { source: 'topbar-key' });
      }
    };
    topbarBtn.addEventListener('click', onClick);
    topbarBtn.addEventListener('keydown', onKey);
    holder.appendChild(topbarBtn);

    disposers.push(() => {
      topbarBtn?.removeEventListener('click', onClick);
      topbarBtn?.removeEventListener('keydown', onKey);
      topbarBtn?.remove();
      topbarBtn = null;
    });
  }

  function mountExtensionMenu() {
    document.getElementById('lca-ext-menu-item')?.remove();
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;

    extMenuBtn = document.createElement('div');
    extMenuBtn.id = 'lca-ext-menu-item';
    extMenuBtn.className = 'list-group-item flex-container flexGap5 interactable';
    extMenuBtn.setAttribute('role', 'button');
    extMenuBtn.setAttribute('tabindex', '0');

    const icon = document.createElement('i');
    icon.className = 'fa-solid fa-code fa-fw';
    const label = document.createElement('span');
    label.textContent = PLUGIN_DISPLAY_NAME;
    extMenuBtn.append(icon, label);

    const onClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      commandRegistry.dispatch('workbench.open', { source: 'ext-menu' });
    };
    extMenuBtn.addEventListener('click', onClick);
    menu.appendChild(extMenuBtn);

    disposers.push(() => {
      extMenuBtn?.removeEventListener('click', onClick);
      extMenuBtn?.remove();
      extMenuBtn = null;
    });
  }

  function mountStSettingsLauncher() {
    document.getElementById('lca-st-settings-drawer')?.remove();
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) return;

    extDrawerEl = document.createElement('div');
    extDrawerEl.id = 'lca-st-settings-drawer';
    extDrawerEl.className = 'inline-drawer';

    const header = document.createElement('div');
    header.className = 'inline-drawer-toggle inline-drawer-header';
    const title = document.createElement('b');
    title.textContent = PLUGIN_DISPLAY_NAME;
    const chevron = document.createElement('div');
    chevron.className = 'inline-drawer-icon fa-solid fa-circle-chevron-down down';
    header.append(title, chevron);

    const content = document.createElement('div');
    content.className = 'inline-drawer-content';
    const desc = document.createElement('small');
    desc.textContent = 'Mobile-First 酒馆内自研 Agent 写卡工作室。所有详细配置位于工作台「设置面板」内。';

    const actions = document.createElement('div');
    actions.className = 'lca-ext-drawer-actions';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'menu_button';
    openBtn.textContent = '打开写卡工作台';
    openBtn.addEventListener('click', () => commandRegistry.dispatch('workbench.open', { source: 'st-drawer' }));

    const settingsBtn = document.createElement('button');
    settingsBtn.type = 'button';
    settingsBtn.className = 'menu_button';
    settingsBtn.textContent = '打开设置面板';
    settingsBtn.addEventListener('click', () => commandRegistry.dispatch('workbench.openSettings', { source: 'st-drawer' }));

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'menu_button';
    resetBtn.textContent = '重置悬浮球位置';
    resetBtn.addEventListener('click', () => commandRegistry.dispatch('orb.reset', { source: 'st-drawer' }));

    actions.append(openBtn, settingsBtn, resetBtn);
    content.append(desc, actions);
    extDrawerEl.append(header, content);
    host.appendChild(extDrawerEl);

    disposers.push(() => {
      extDrawerEl?.remove();
      extDrawerEl = null;
    });
  }

  function applyVisibility() {
    const entries = getSettings()?.entries || { orb: true, topbar: true, extensionMenu: true };
    if (orbEl) {
      orbEl.classList.toggle('is-hidden', !entries.orb);
    }
    if (topbarBtn) {
      topbarBtn.style.display = entries.topbar ? '' : 'none';
    }
    if (extMenuBtn) {
      extMenuBtn.style.display = entries.extensionMenu ? '' : 'none';
    }
  }

  function resetOrb() {
    orbState = resetOrbPlacement();
    applyOrbFromState();
  }

  function setWorkbenchOpenState(isOpen) {
    if (orbEl) {
      orbEl.classList.toggle('is-active', Boolean(isOpen));
    }
  }

  function mountAll() {
    mountOrb();
    mountTopbarButton();
    mountExtensionMenu();
    mountStSettingsLauncher();
    applyVisibility();
  }

  return {
    mountAll,
    applyVisibility,
    resetOrb,
    setWorkbenchOpenState,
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
