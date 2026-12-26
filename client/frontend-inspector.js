import { redactSensitiveText } from './diagnostics.js';

const MAX_RUNTIME_ERRORS = 30;
const MAX_ISSUES_PER_CATEGORY = 15;

/**
 * Zero-Idle-Cost On-Demand Frontend Inspector (Phase 3).
 *
 * Strict performance & safety redlines:
 * - ZERO DOM scanning at idle, ZERO `MutationObserver`, ZERO polling timers.
 * - Idle footprint is strictly two passive listeners (`error` / `unhandledrejection`) writing into
 *   a fixed 30-entry ring buffer without touching the DOM.
 * - Full viewport inspection runs ONLY when explicitly triggered by `@前端报错` or manual button,
 *   scanning ONLY the last 1–3 visible message floors in `#chat` in strictly read-only mode.
 */
export function createFrontendInspector({ maxErrors = MAX_RUNTIME_ERRORS } = {}) {
  const runtimeErrors = [];
  let attached = false;
  let onError = null;
  let onRejection = null;

  function pushError(entry) {
    runtimeErrors.push({
      ts: new Date().toISOString(),
      source: String(entry.source || 'runtime'),
      message: redactSensitiveText(String(entry.message || '')).slice(0, 300),
      location: entry.location ? redactSensitiveText(String(entry.location)).slice(0, 180) : null,
      stack: entry.stack ? redactSensitiveText(String(entry.stack)).slice(0, 500) : null,
    });
    if (runtimeErrors.length > maxErrors) {
      runtimeErrors.splice(0, runtimeErrors.length - maxErrors);
    }
  }

  function attach() {
    if (attached || typeof globalThis.addEventListener !== 'function') return;
    attached = true;

    onError = (event) => {
      const msg = event?.message || event?.error?.message || 'Script error';
      const loc = event?.filename ? `${event.filename}:${event.lineno || 0}:${event.colno || 0}` : null;
      const stack = event?.error?.stack ? String(event.error.stack).split('\n').slice(0, 5).join('\n') : null;
      pushError({ source: 'window.error', message: msg, location: loc, stack });
    };

    onRejection = (event) => {
      const reason = event?.reason;
      const msg = reason instanceof Error ? reason.message : String(reason ?? 'Unhandled promise rejection');
      const stack = reason instanceof Error && reason.stack
        ? String(reason.stack).split('\n').slice(0, 5).join('\n')
        : null;
      pushError({ source: 'unhandledrejection', message: msg, stack });
    };

    globalThis.addEventListener('error', onError);
    globalThis.addEventListener('unhandledrejection', onRejection);
  }

  function detach() {
    if (!attached || typeof globalThis.removeEventListener !== 'function') return;
    if (onError) globalThis.removeEventListener('error', onError);
    if (onRejection) globalThis.removeEventListener('unhandledrejection', onRejection);
    onError = null;
    onRejection = null;
    attached = false;
  }

  function clearErrors() {
    runtimeErrors.length = 0;
  }

  function getBufferedErrors() {
    return runtimeErrors.slice();
  }

  /**
   * Single on-demand read-only viewport snapshot (last 1–3 visible floors).
   * Strictly NEVER mutates host DOM or gameplay variables.
   */
  function inspectViewportOnDemand({
    doc = globalThis.document,
    win = globalThis.window,
    maxFloors = 3,
  } = {}) {
    const capFloors = Math.max(1, Math.min(3, Number(maxFloors) || 3));
    const viewportW = Number(win?.innerWidth) || 0;
    const viewportH = Number(win?.innerHeight) || 0;

    const layoutIssues = [];
    const brokenImages = [];
    const iframes = [];
    const scannedFloors = [];

    if (doc && (typeof doc.getElementById === 'function' || typeof doc.querySelectorAll === 'function')) {
      const chatRoot = doc.getElementById?.('chat') || doc;
      const allMes = [...(chatRoot.querySelectorAll?.('.mes') || [])];

      // Pick up to `capFloors` most recent visible (or trailing) floors
      const visibleCandidates = [];
      for (let i = allMes.length - 1; i >= 0 && visibleCandidates.length < capFloors; i -= 1) {
        const node = allMes[i];
        const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
        const inView = !rect || viewportH === 0 || (rect.bottom >= -120 && rect.top <= viewportH + 120);
        if (inView) {
          visibleCandidates.push({ node, index: i });
        }
      }
      const targetFloors = visibleCandidates.length > 0
        ? visibleCandidates.reverse()
        : allMes.slice(-capFloors).map((node, idx) => ({ node, index: Math.max(0, allMes.length - capFloors) + idx }));

      for (const { node, index } of targetFloors) {
        const mesId = node.getAttribute?.('mesid') ?? String(index);
        scannedFloors.push(mesId);

        // 1. Check horizontal overflow inside the floor (read-only metrics)
        const textContainer = node.querySelector?.('.mes_text') || node;
        const cw = Number(textContainer.clientWidth) || 0;
        const sw = Number(textContainer.scrollWidth) || 0;
        if (cw > 0 && sw > cw + 6 && layoutIssues.length < MAX_ISSUES_PER_CATEGORY) {
          layoutIssues.push({
            floor: mesId,
            kind: 'horizontal_overflow',
            clientWidth: cw,
            scrollWidth: sw,
            overflowPx: sw - cw,
          });
        }

        // Check direct custom widgets / tables / divs causing overflow
        const styledChildren = [...(textContainer.querySelectorAll?.('div, table, section, pre') || [])].slice(0, 40);
        for (const child of styledChildren) {
          if (layoutIssues.length >= MAX_ISSUES_PER_CATEGORY) break;
          const ccw = Number(child.clientWidth) || 0;
          const csw = Number(child.scrollWidth) || 0;
          if (ccw > 0 && csw > ccw + 16) {
            layoutIssues.push({
              floor: mesId,
              kind: 'child_overflow',
              tag: String(child.tagName || '').toLowerCase(),
              className: String(child.className || '').slice(0, 60),
              overflowPx: csw - ccw,
            });
          }
        }

        // 2. Check broken images
        const imgs = [...(textContainer.querySelectorAll?.('img') || [])].slice(0, 30);
        for (const img of imgs) {
          if (brokenImages.length >= MAX_ISSUES_PER_CATEGORY) break;
          if (img.complete && Number(img.naturalWidth) === 0) {
            brokenImages.push({
              floor: mesId,
              src: redactSensitiveText(img.getAttribute?.('src') || img.src || '').slice(0, 160),
              alt: String(img.getAttribute?.('alt') || '').slice(0, 60),
            });
          }
        }

        // 3. Same-origin iframe read-only inspection
        const frameEls = [...(textContainer.querySelectorAll?.('iframe') || [])].slice(0, 10);
        for (const frame of frameEls) {
          if (iframes.length >= MAX_ISSUES_PER_CATEGORY) break;
          const rect = typeof frame.getBoundingClientRect === 'function' ? frame.getBoundingClientRect() : null;
          const info = {
            floor: mesId,
            width: rect ? Math.round(rect.width) : Number(frame.clientWidth) || 0,
            height: rect ? Math.round(rect.height) : Number(frame.clientHeight) || 0,
            sameOrigin: false,
            issues: [],
          };
          if (info.height === 0 || info.width === 0) {
            info.issues.push('iframe_zero_size');
          }
          try {
            const fDoc = frame.contentDocument;
            if (fDoc && fDoc.body) {
              info.sameOrigin = true;
              const bodyText = String(fDoc.body.textContent || '').trim();
              if (!bodyText && (fDoc.body.children?.length || 0) === 0) {
                info.issues.push('iframe_empty_body');
              }
              const fCw = Number(fDoc.documentElement?.clientWidth || fDoc.body.clientWidth) || 0;
              const fSw = Number(fDoc.documentElement?.scrollWidth || fDoc.body.scrollWidth) || 0;
              if (fCw > 0 && fSw > fCw + 8) {
                info.issues.push(`iframe_overflow_${fSw - fCw}px`);
              }
            }
          } catch {
            info.sameOrigin = false;
          }
          iframes.push(info);
        }
      }
    }

    // 4. Optional read-only failed resource check via Performance API
    const failedResources = [];
    try {
      const perfEntries = win?.performance?.getEntriesByType?.('resource') || [];
      for (const entry of perfEntries.slice(-80)) {
        if (failedResources.length >= 10) break;
        if (typeof entry.responseStatus === 'number' && entry.responseStatus >= 400) {
          failedResources.push({
            name: redactSensitiveText(entry.name || '').slice(0, 160),
            initiatorType: entry.initiatorType || '',
            status: entry.responseStatus,
          });
        }
      }
    } catch {
      // ignore
    }

    const errorsSnap = runtimeErrors.slice(-20);
    const totalFindings =
      layoutIssues.length + brokenImages.length + failedResources.length + errorsSnap.length
      + iframes.filter((f) => f.issues.length > 0).length;

    const lines = [
      `## 前端按需视口体检快照（仅扫描最近 ${scannedFloors.length} 楼，零常驻负载）`,
      `- 视口尺寸：${viewportW}×${viewportH}｜扫描楼层：[${scannedFloors.join(', ') || '无'}]｜发现问题总数：${totalFindings}`,
    ];

    if (errorsSnap.length > 0) {
      lines.push(`\n### 运行时报错缓冲（最近 ${errorsSnap.length} 条）`);
      for (const e of errorsSnap) {
        lines.push(`- [${e.source}] ${e.message}${e.location ? ` (${e.location})` : ''}`);
      }
    } else {
      lines.push('- 运行时报错缓冲：0 条');
    }

    if (layoutIssues.length > 0) {
      lines.push(`\n### 布局溢出（${layoutIssues.length} 处）`);
      for (const l of layoutIssues) {
        lines.push(`- 楼层 #${l.floor} [${l.kind}] 溢出 +${l.overflowPx}px${l.tag ? ` (<${l.tag} class="${l.className}">)` : ''}`);
      }
    }

    if (brokenImages.length > 0) {
      lines.push(`\n### 加载失败图片（${brokenImages.length} 张）`);
      for (const b of brokenImages) {
        lines.push(`- 楼层 #${b.floor} src=${b.src || '(空)'}`);
      }
    }

    if (iframes.length > 0) {
      lines.push(`\n### 角色卡 iframe 状态（${iframes.length} 个）`);
      for (const f of iframes) {
        lines.push(`- 楼层 #${f.floor} ${f.width}×${f.height} (${f.sameOrigin ? '同源' : '跨源'}) ${f.issues.length ? `异常: ${f.issues.join(', ')}` : '正常'}`);
      }
    }

    if (failedResources.length > 0) {
      lines.push(`\n### 异常资源请求（${failedResources.length} 条）`);
      for (const r of failedResources) {
        lines.push(`- HTTP ${r.status} (${r.initiatorType}): ${r.name}`);
      }
    }

    return {
      ok: true,
      viewport: { width: viewportW, height: viewportH },
      scannedFloors,
      totalFindings,
      layoutIssues,
      brokenImages,
      iframes,
      failedResources,
      runtimeErrors: errorsSnap,
      summaryMarkdown: lines.join('\n'),
    };
  }

  return {
    attach,
    detach,
    pushError,
    clearErrors,
    getBufferedErrors,
    inspectViewportOnDemand,
    isAttached: () => attached,
  };
}
