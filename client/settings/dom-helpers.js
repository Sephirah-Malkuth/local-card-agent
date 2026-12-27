import {
  DEFAULT_LLM_PARAMS,
  REASONING_EFFORT_OPTIONS,
  WINDOW_MODES,
  normalizeLlmParams,
  pickExplicitLlmParams,
} from '../../shared/constants.js';
import { createIcon } from '../icons.js';

export const WINDOW_MODE_NAMES = {
  [WINDOW_MODES.FULLSCREEN]: '全屏',
  [WINDOW_MODES.DRAWER]: '抽屉',
  [WINDOW_MODES.FLOATING]: '浮窗',
};

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k === 'checked') node.checked = Boolean(v);
    else if (k === 'disabled') node.disabled = Boolean(v);
    else if (k === 'open') node.open = Boolean(v);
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

export function maskOrigin(url) {
  try {
    const u = new URL(String(url || '').trim());
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return String(url || '').trim();
  }
}

export function paramInputVal(v) {
  return v === null || v === undefined ? '' : String(v);
}

export function makeSubHeader(title, { backLabel = '返回设置', onBack, rightBadge = null } = {}) {
  return el('div', { className: 'lca-subpage-bar' }, [
    el('button', {
      type: 'button',
      className: 'lca-mini-icon-btn',
      title: backLabel,
      'aria-label': backLabel,
      onClick: onBack,
    }, [createIcon('chevronLeft')]),
    el('strong', { className: 'lca-subpage-title', textContent: title }),
    rightBadge,
  ]);
}

/**
 * Reusable Level-3 collapsible `<details>` block for optional LLM inference parameters.
 * Strict redline: all 6 params default to empty; empty fields are NEVER sent in requests.
 */
export function buildParamsFoldSection({
  foldId = '',
  openFolds = null,
  title = '高级生成参数（默认全留空，不覆盖上游）',
  draftParams,
  onClearAll,
  onSaveInline = null,
}) {
  const explicitCount = Object.keys(pickExplicitLlmParams(draftParams)).length;
  const details = el('details', {
    className: 'lca-fold',
    open: Boolean(foldId && openFolds?.has(foldId)),
    onToggle: (e) => {
      if (!foldId || !openFolds) return;
      if (e.target.open) openFolds.add(foldId);
      else openFolds.delete(foldId);
    },
  });

  const summaryBadge = el('span', {
    className: `lca-pill ${explicitCount > 0 ? 'is-accent' : ''}`,
    textContent: explicitCount > 0 ? `已设 ${explicitCount} 项` : '全部留空',
  });
  details.appendChild(el('summary', { className: 'lca-fold-summary' }, [
    el('span', { textContent: title }),
    summaryBadge,
  ]));

  const body = el('div', { className: 'lca-fold-body' });
  body.appendChild(el('div', {
    className: 'lca-muted',
    style: { marginBottom: '10px' },
    textContent: '以下参数默认全部留空。留空字段绝不会写入请求体，完全交由上游与模型默认策略决定，避免与推理模型冲突。',
  }));

  const grid = el('div', { className: 'lca-param-grid' });

  const numSpecs = [
    ['temperature', 'Temperature', '0', '2', '0.05'],
    ['topP', 'Top P (top_p)', '0', '1', '0.05'],
    ['maxTokens', 'Max Tokens', '1', '131072', '1'],
    ['presencePenalty', 'Presence Penalty', '-2', '2', '0.1'],
    ['frequencyPenalty', 'Frequency Penalty', '-2', '2', '0.1'],
  ];

  const syncBadge = () => {
    const cnt = Object.keys(pickExplicitLlmParams(draftParams)).length;
    summaryBadge.textContent = cnt > 0 ? `已设 ${cnt} 项` : '全部留空';
    summaryBadge.className = `lca-pill ${cnt > 0 ? 'is-accent' : ''}`;
  };

  for (const [key, labelText, min, max, step] of numSpecs) {
    const input = el('input', {
      className: 'lca-input',
      type: 'number',
      min,
      max,
      step,
      placeholder: '留空（不发送）',
      value: paramInputVal(draftParams[key]),
      onInput: (e) => {
        draftParams[key] = e.target.value;
        syncBadge();
      },
    });
    grid.appendChild(el('div', { className: 'lca-field' }, [
      el('label', { textContent: labelText }),
      input,
    ]));
  }

  const effortSelect = el('select', {
    className: 'lca-select',
    onChange: (e) => {
      draftParams.reasoningEffort = e.target.value;
      syncBadge();
    },
  }, REASONING_EFFORT_OPTIONS.map((opt) => el('option', {
    value: opt.value,
    textContent: opt.label,
  })));
  effortSelect.value = draftParams.reasoningEffort || '';

  grid.appendChild(el('div', { className: 'lca-field' }, [
    el('label', { textContent: 'Reasoning Effort' }),
    effortSelect,
  ]));

  body.appendChild(grid);

  const actionRow = el('div', { className: 'lca-row', style: { marginTop: '6px' } });
  if (onSaveInline) {
    actionRow.appendChild(el('button', {
      type: 'button',
      className: 'lca-btn is-sm is-primary',
      textContent: '保存参数',
      onClick: () => onSaveInline(normalizeLlmParams(draftParams)),
    }));
  }
  actionRow.appendChild(el('button', {
    type: 'button',
    className: 'lca-btn is-sm',
    textContent: '一键全部清空恢复默认',
    onClick: () => {
      Object.assign(draftParams, { ...DEFAULT_LLM_PARAMS });
      onClearAll?.();
    },
  }));
  body.appendChild(actionRow);

  details.appendChild(body);
  return details;
}
