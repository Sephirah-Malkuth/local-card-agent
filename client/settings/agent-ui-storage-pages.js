import {
  DEFAULT_LIMITS,
  PERMISSION_MODES,
  THEME_MODES,
  WINDOW_MODES,
  WORKBENCH_VIEW_MODES,
} from '../../shared/constants.js';
import { estimateTextTokens } from '../context-meter.js';
import { BUILTIN_CCV3_CHECKLIST_MARKDOWN } from '../prompt-assembler.js';
import {
  cleanAllLocalExtensionData,
  exportLocalConfigBundle,
  getSettings,
  importLocalConfigBundle,
  updateSettings,
} from '../storage.js';
import { el, makeSubHeader } from './dom-helpers.js';

export function renderUiSubPage(scroll, settings, ctx) {
  const { state, notifyChange, navigateTo, onResetOrb } = ctx;
  scroll.appendChild(makeSubHeader('主题、入口与窗口', {
    onBack: () => navigateTo('root'),
  }));
  if (state.statusBanner) {
    scroll.appendChild(el('div', { className: 'lca-callout is-info', textContent: state.statusBanner }));
  }

  const themeSelect = el('select', {
    className: 'lca-select',
    onChange: (e) => {
      updateSettings({ theme: e.target.value });
      notifyChange(e.target.value === THEME_MODES.DARK ? '已切换至夜间深色模式。' : '已切换至日间极简浅色模式。');
    },
  }, [
    el('option', { value: THEME_MODES.LIGHT, textContent: '日间极简浅色（Antigravity 默认）' }),
    el('option', { value: THEME_MODES.DARK, textContent: '夜间深色模式' }),
  ]);
  themeSelect.value = settings.theme === THEME_MODES.DARK ? THEME_MODES.DARK : THEME_MODES.LIGHT;

  const card = el('div', { className: 'lca-card' });
  card.appendChild(el('div', { className: 'lca-field' }, [
    el('label', { textContent: '界面日间 / 夜间主题（也可在顶栏右上角一键切换）' }),
    themeSelect,
  ]));
  card.appendChild(el('div', { className: 'lca-card-title', style: { marginTop: '12px' }, textContent: '启动入口开关' }));

  const entryItems = [
    ['orb', '可拖吸边悬浮球（空闲半透明）'],
    ['topbar', '酒馆顶栏快捷按钮'],
    ['extensionMenu', '酒馆扩展菜单（魔棒区）入口'],
  ];
  for (const [key, labelText] of entryItems) {
    card.appendChild(el('label', { className: 'lca-check-item', style: { marginBottom: '6px' } }, [
      el('input', {
        type: 'checkbox',
        checked: Boolean(settings.entries[key]),
        onChange: (e) => {
          updateSettings({ entries: { ...getSettings().entries, [key]: e.target.checked } });
          notifyChange('入口显示设置已更新。');
        },
      }),
      el('span', { textContent: labelText }),
    ]));
  }

  const windowSelect = el('select', {
    className: 'lca-select',
    onChange: (e) => {
      updateSettings({ windowMode: e.target.value });
      notifyChange('窗口形态已切换。');
    },
  }, [
    el('option', { value: WINDOW_MODES.FULLSCREEN, textContent: '全屏工作台（专注写卡，防误触）' }),
    el('option', { value: WINDOW_MODES.DRAWER, textContent: '半屏 / 侧边抽屉（边玩边改）' }),
    el('option', { value: WINDOW_MODES.FLOATING, textContent: '可拖动浮窗（缩小悬浮，手机 / 桌面通用）' }),
  ]);
  windowSelect.value = settings.windowMode;

  card.appendChild(el('div', { className: 'lca-field', style: { marginTop: '12px' } }, [
    el('label', { textContent: '默认窗口形态' }),
    windowSelect,
  ]));

  card.appendChild(el('label', { className: 'lca-check-item', style: { marginBottom: '10px' } }, [
    el('input', {
      type: 'checkbox',
      checked: settings.workbenchViewMode === WORKBENCH_VIEW_MODES.IDE,
      onChange: (e) => {
        updateSettings({
          workbenchViewMode: e.target.checked ? WORKBENCH_VIEW_MODES.IDE : WORKBENCH_VIEW_MODES.CHAT,
        });
        notifyChange(e.target.checked ? '默认对话视图已设为 IDE 模式。' : '默认对话视图已设为纯粹对话模式（手机推荐）。');
      },
    }),
    el('span', { textContent: '进入写卡时默认打开 IDE 视图（手机端推荐保持关闭即纯对话模式）' }),
  ]));

  card.appendChild(el('label', { className: 'lca-check-item', style: { marginBottom: '10px' } }, [
    el('input', {
      type: 'checkbox',
      checked: Boolean(settings.sidebarCollapsed),
      onChange: (e) => {
        updateSettings({ sidebarCollapsed: e.target.checked });
        notifyChange('宽屏侧栏默认状态已更新。');
      },
    }),
    el('span', { textContent: '宽屏模式（≥860px）默认折叠 AGY 左侧边栏' }),
  ]));

  card.appendChild(el('div', { className: 'lca-row' }, [
    el('button', {
      type: 'button',
      className: 'lca-btn is-sm',
      textContent: '重置悬浮球位置',
      onClick: () => {
        onResetOrb?.();
        notifyChange('悬浮球已重置到默认右侧位置。');
      },
    }),
  ]));

  scroll.appendChild(card);
}

export function renderAgentSubPage(scroll, settings, ctx) {
  const { state, currentHealth, notifyChange, navigateTo } = ctx;
  scroll.appendChild(makeSubHeader('Agent 权限与运行限额', {
    onBack: () => navigateTo('root'),
  }));
  if (state.statusBanner) {
    scroll.appendChild(el('div', { className: 'lca-callout is-info', textContent: state.statusBanner }));
  }

  const card = el('div', { className: 'lca-card' });

  const permSelect = el('select', {
    className: 'lca-select',
    onChange: (e) => {
      updateSettings({ permissionMode: e.target.value });
      notifyChange('工具执行权限策略已更新。');
    },
  }, [
    el('option', { value: PERMISSION_MODES.WORKSPACE_AUTO, textContent: '工作区自动放行 + 酒馆回写强确认（推荐，默认）' }),
    el('option', { value: PERMISSION_MODES.STRICT, textContent: '严格模式（每次写/改文件或跑校验均弹窗确认）' }),
    el('option', { value: PERMISSION_MODES.READ_ONLY, textContent: '纯只读问答（完全禁写，屏蔽 write_file / edit_file / run_tw_card）' }),
  ]);
  permSelect.value = settings.permissionMode;

  const stepsInput = el('input', {
    className: 'lca-input',
    type: 'number',
    min: String(DEFAULT_LIMITS.MIN_AGENT_STEPS),
    max: String(DEFAULT_LIMITS.MAX_ALLOWED_AGENT_STEPS),
    value: String(settings.maxSteps || DEFAULT_LIMITS.MAX_AGENT_STEPS),
    onChange: (e) => {
      const clamped = Math.max(
        DEFAULT_LIMITS.MIN_AGENT_STEPS,
        Math.min(DEFAULT_LIMITS.MAX_ALLOWED_AGENT_STEPS, Number(e.target.value) || DEFAULT_LIMITS.MAX_AGENT_STEPS),
      );
      updateSettings({ maxSteps: clamped });
      notifyChange(`单次任务最大工具步数已设为 ${clamped} 步。`);
    },
  });

  const concInput = el('input', {
    className: 'lca-input',
    type: 'number',
    min: '1',
    max: String(DEFAULT_LIMITS.CUSTOM_CHANNEL_MAX_CONCURRENCY),
    value: String(settings.customConcurrency || DEFAULT_LIMITS.CUSTOM_CHANNEL_CONCURRENCY),
    onChange: (e) => {
      const clamped = Math.max(
        1,
        Math.min(DEFAULT_LIMITS.CUSTOM_CHANNEL_MAX_CONCURRENCY, Number(e.target.value) || DEFAULT_LIMITS.CUSTOM_CHANNEL_CONCURRENCY),
      );
      updateSettings({ customConcurrency: clamped });
      notifyChange(`自定义独立 API 并发上限已设为 ${clamped}（酒馆同款通道固定串行 1 防撞限流）。`);
    },
  });

  card.append(
    el('div', { className: 'lca-field' }, [
      el('label', { textContent: '工具执行权限策略' }),
      permSelect,
    ]),
    el('div', { className: 'lca-field' }, [
      el('label', { textContent: `单次任务最大工具步数（${DEFAULT_LIMITS.MIN_AGENT_STEPS}–${DEFAULT_LIMITS.MAX_ALLOWED_AGENT_STEPS}）` }),
      stepsInput,
    ]),
    el('div', { className: 'lca-field' }, [
      el('label', { textContent: `自定义独立 API 最大并发数（1–${DEFAULT_LIMITS.CUSTOM_CHANNEL_MAX_CONCURRENCY}，默认 2）` }),
      concInput,
    ]),
    el('div', {
      className: 'lca-muted',
      textContent: '安全沙箱红线：严禁开放通用 Shell，仅允许白名单文件工具与 tw_card.py 在当前账号隔离工作区内运行。',
    }),
  );

  scroll.appendChild(card);

  // Level-3 collapsible fold for custom writing instructions & built-in lightweight CCV3 checklist
  if (state.customPromptDraft === null) {
    state.customPromptDraft = settings.customSystemPrompt || '';
  }
  const h = currentHealth();
  const twInstalled = Boolean(h?.twWorkspace?.installed);
  const hasCustom = Boolean(state.customPromptDraft.trim());
  const checklistOn = Boolean(settings.enableBuiltinChecklist);

  const promptDetails = el('details', {
    className: 'lca-fold',
    style: { marginTop: '10px' },
    open: state.openFolds.has('agent-prompt'),
    onToggle: (e) => {
      if (e.target.open) state.openFolds.add('agent-prompt');
      else state.openFolds.delete('agent-prompt');
    },
  });
  const foldBadge = el('span', {
    className: `lca-pill ${hasCustom || checklistOn ? 'is-accent' : ''}`,
    textContent: hasCustom && checklistOn
      ? '附加指令 + 兜底开'
      : (hasCustom ? '已配附加指令' : (checklistOn ? '兜底清单开' : '默认')),
  });
  promptDetails.appendChild(el('summary', { className: 'lca-fold-summary' }, [
    el('span', { textContent: '写卡附加指令与内置 CCV3 兜底清单' }),
    foldBadge,
  ]));

  const foldBody = el('div', { className: 'lca-fold-body' });
  const counterEl = el('div', {
    className: 'lca-muted',
    style: { fontSize: '12px', marginTop: '4px' },
    textContent: `当前 ${state.customPromptDraft.length} / ${DEFAULT_LIMITS.CUSTOM_SYSTEM_PROMPT_MAX_CHARS} 字（约 ${estimateTextTokens(state.customPromptDraft)} tok）· 诊断报告永不导出正文`,
  });

  const promptTextarea = el('textarea', {
    className: 'lca-textarea',
    rows: '4',
    maxlength: String(DEFAULT_LIMITS.CUSTOM_SYSTEM_PROMPT_MAX_CHARS),
    placeholder: '例如：写角色描述时优先使用结构化分段，世界书条目统一使用第三人称，开场白保留互动悬念...（留空表示不追加）',
    value: state.customPromptDraft,
    onInput: (e) => {
      state.customPromptDraft = e.target.value.slice(0, DEFAULT_LIMITS.CUSTOM_SYSTEM_PROMPT_MAX_CHARS);
      counterEl.textContent = `当前 ${state.customPromptDraft.length} / ${DEFAULT_LIMITS.CUSTOM_SYSTEM_PROMPT_MAX_CHARS} 字（约 ${estimateTextTokens(state.customPromptDraft)} tok）· 诊断报告永不导出正文`;
    },
  });
  promptTextarea.value = state.customPromptDraft;

  foldBody.append(
    el('div', { className: 'lca-field' }, [
      el('label', { textContent: '自定义写卡附加指令（自动注入 Agent 系统提示词末尾）' }),
      promptTextarea,
      counterEl,
    ]),
    el('div', { className: 'lca-row', style: { marginBottom: '12px' } }, [
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm is-primary',
        textContent: '保存附加指令',
        onClick: () => {
          updateSettings({ customSystemPrompt: state.customPromptDraft });
          notifyChange(state.customPromptDraft.trim() ? '已保存自定义写卡附加指令。' : '已清空自定义写卡附加指令。');
        },
      }),
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        textContent: '一键重置',
        onClick: () => {
          state.customPromptDraft = '';
          updateSettings({ customSystemPrompt: '' });
          notifyChange('已重置自定义写卡附加指令为空。');
        },
      }),
    ]),
    el('label', { className: 'lca-check-item', style: { marginBottom: '8px' } }, [
      el('input', {
        type: 'checkbox',
        checked: checklistOn,
        onChange: (e) => {
          updateSettings({ enableBuiltinChecklist: e.target.checked });
          notifyChange(
            e.target.checked
              ? (twInstalled
                ? '已开启内置兜底清单（检测到官方 TW 已安装，当前自动退让，仅在未装 TW 时生效）。'
                : '已开启未装 TW 时的内置轻量 CCV3 写卡清单。')
              : '已关闭内置轻量 CCV3 写卡清单。',
          );
        },
      }),
      el('div', { className: 'lca-check-meta' }, [
        el('div', { className: 'lca-check-title', textContent: '未安装官方 TW 时启用内置轻量 CCV3 写卡清单' }),
        el('div', {
          className: 'lca-check-preview',
          textContent: twInstalled
            ? '当前已安装官方 TavernWeave，内置兜底清单会自动退让以官方规范为准'
            : '100% 原创速查清单（含 src/ 结构、0–7 世界书枚举与 test_regex/check 自检），拉取官方 TW 后自动退让',
        }),
      ]),
    ]),
  );

  const previewFold = el('details', { className: 'lca-fold' });
  previewFold.appendChild(el('summary', { className: 'lca-fold-summary' }, [
    el('span', { textContent: '预览内置轻量 CCV3 写卡清单内容' }),
    el('span', { className: 'lca-pill', textContent: `约 ${estimateTextTokens(BUILTIN_CCV3_CHECKLIST_MARKDOWN)} tok` }),
  ]));
  previewFold.appendChild(el('div', { className: 'lca-fold-body' }, [
    el('pre', { className: 'lca-code-box', style: { whiteSpace: 'pre-wrap' }, textContent: BUILTIN_CCV3_CHECKLIST_MARKDOWN }),
  ]));
  foldBody.appendChild(previewFold);

  promptDetails.appendChild(foldBody);
  scroll.appendChild(promptDetails);
}

export function renderStorageSubPage(scroll, ctx) {
  const { state, currentHealth, diagnostics, buildDiagnosticBundle, notifyChange, navigateTo } = ctx;
  scroll.appendChild(makeSubHeader('存储、备份与排错诊断', {
    onBack: () => navigateTo('root'),
  }));
  if (state.statusBanner) {
    scroll.appendChild(el('div', {
      className: `lca-callout ${state.statusIsError ? 'is-danger' : 'is-info'}`,
      textContent: state.statusBanner,
    }));
  }

  const triggerDownload = (filename, content, mime) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // Scheme 1A locked read-only path
  const h = currentHealth();
  const storagePathText = h?.workspacePathDisplay || '<酒馆用户数据目录>/local-card-agent';
  scroll.appendChild(el('div', { className: 'lca-card' }, [
    el('div', { className: 'lca-card-title' }, [
      el('span', { textContent: '工作区存储位置（方案 1A 锁定只读）' }),
      el('span', { className: 'lca-pill is-ok', textContent: '多用户隔离' }),
    ]),
    el('div', { className: 'lca-code-box', textContent: storagePathText }),
    el('div', {
      className: 'lca-muted',
      textContent: '为守住云酒馆多用户防越权、Docker 卷持久化与手机 Termux 权限安全，存储目录固定不可改；外部编辑请通过导出卡/源码包获取。',
    }),
  ]));

  // Export 2: Development Diagnostics Report
  const counts = diagnostics?.getCounts?.() || { requests: 0, tools: 0, errors: 0, hasParseSnippet: false };
  const snippetCb = el('input', {
    type: 'checkbox',
    checked: state.includeParseSnippet,
    onChange: (e) => { state.includeParseSnippet = e.target.checked; },
  });

  scroll.appendChild(el('div', { className: 'lca-card' }, [
    el('div', { className: 'lca-card-title' }, [
      el('span', { textContent: '导出 2 · 开发排错诊断报告' }),
      el('span', { className: 'lca-pill is-accent', textContent: '永久脱敏' }),
    ]),
    el('div', {
      className: 'lca-muted',
      style: { marginBottom: '8px' },
      textContent: `严禁包含 API Key、Token、角色卡正文、对话内容与破限原文；仅记录 ST 能力矩阵、健康态、去内容 SSE 骨架、工具错误码与异常栈。缓冲：请求 ${counts.requests} · 工具 ${counts.tools} · 异常 ${counts.errors}。`,
    }),
    el('label', { className: 'lca-row', style: { fontSize: '12px', marginBottom: '10px', cursor: 'pointer' } }, [
      snippetCb,
      el('span', {
        textContent: `附带最后一次工具解析失败的脱敏截断片段（≤500字，默认关闭${counts.hasParseSnippet ? '，有记录' : '，无记录'}）`,
      }),
    ]),
    el('div', { className: 'lca-row' }, [
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm is-primary',
        textContent: '一键复制报告 (Markdown)',
        onClick: async () => {
          if (!buildDiagnosticBundle) return;
          const { markdown } = buildDiagnosticBundle({ includeLastParseSnippet: state.includeParseSnippet });
          try {
            await navigator.clipboard.writeText(markdown);
            if (state.destroyed) return;
            notifyChange('排错诊断报告（Markdown，已脱敏）已复制到剪贴板。');
          } catch {
            if (state.destroyed) return;
            triggerDownload(
              `local-card-agent-diagnostics-${new Date().toISOString().slice(0, 10)}.md`,
              markdown,
              'text/markdown;charset=utf-8',
            );
            notifyChange('剪贴板受限，已自动下载 Markdown 排错报告。');
          }
        },
      }),
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        textContent: '下载 .md',
        onClick: () => {
          if (!buildDiagnosticBundle) return;
          const { markdown } = buildDiagnosticBundle({ includeLastParseSnippet: state.includeParseSnippet });
          triggerDownload(`local-card-agent-diagnostics-${new Date().toISOString().slice(0, 10)}.md`, markdown, 'text/markdown;charset=utf-8');
        },
      }),
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        textContent: '下载 .json',
        onClick: () => {
          if (!buildDiagnosticBundle) return;
          const { report } = buildDiagnosticBundle({ includeLastParseSnippet: state.includeParseSnippet });
          triggerDownload(`local-card-agent-diagnostics-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(report, null, 2), 'application/json;charset=utf-8');
        },
      }),
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        textContent: '清空缓冲',
        onClick: () => {
          diagnostics?.clearBuffers?.();
          notifyChange('已清空本次内存诊断记录。');
        },
      }),
    ]),
  ]));

  // Export 1: Collapsible Local Config Backup / Migration
  const includeKeyCb = el('input', { type: 'checkbox', checked: false });
  const fileInput = el('input', {
    type: 'file',
    accept: '.json,application/json',
    style: { display: 'none' },
    onChange: async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        if (state.destroyed) return;
        importLocalConfigBundle(text);
        notifyChange('已成功导入本地配置文件。');
      } catch (err) {
        if (state.destroyed) return;
        notifyChange(`导入失败：${err.message}`, true);
      } finally {
        fileInput.value = '';
      }
    },
  });

  const backupFold = el('details', {
    className: 'lca-fold',
    open: state.openFolds.has('export-backup'),
    onToggle: (e) => {
      if (e.target.open) state.openFolds.add('export-backup');
      else state.openFolds.delete('export-backup');
    },
  }, [
    el('summary', { className: 'lca-fold-summary' }, [
      el('span', { textContent: '导出 1 · 本地配置备份 / 迁移（JSON）' }),
      el('span', { className: 'lca-pill', textContent: '零云同步' }),
    ]),
    el('div', { className: 'lca-fold-body' }, [
      el('label', { className: 'lca-row', style: { fontSize: '12px', marginBottom: '8px', cursor: 'pointer' } }, [
        includeKeyCb,
        el('span', { textContent: '导出时包含本机浏览器保存的 API Key（请妥善保管导出文件）' }),
      ]),
      el('div', { className: 'lca-row' }, [
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '导出本地 JSON',
          onClick: () => {
            const json = exportLocalConfigBundle({ includeSecrets: includeKeyCb.checked });
            triggerDownload(`local-card-agent-config-${new Date().toISOString().slice(0, 10)}.json`, json, 'application/json');
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '导入本地 JSON',
          onClick: () => fileInput.click(),
        }),
        fileInput,
      ]),
    ]),
  ]);

  scroll.appendChild(backupFold);
}

export function renderUninstallSubPage(scroll, ctx) {
  const { state, diagnostics, render, notifyChange, navigateTo } = ctx;
  scroll.appendChild(makeSubHeader('彻底卸载与缓存擦除', {
    onBack: () => navigateTo('root'),
    rightBadge: el('span', { className: 'lca-pill is-danger', textContent: '防误伤' }),
  }));
  if (state.statusBanner) {
    scroll.appendChild(el('div', { className: 'lca-callout is-info', textContent: state.statusBanner }));
  }

  const UNINSTALL_PREVIEW_CMD =
    `f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/uninstall.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --dry-run || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"`;
  const UNINSTALL_RUN_CMD =
    `f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/uninstall.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --yes || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"`;

  const cleanBrowserBtn = el('button', {
    type: 'button',
    className: 'lca-btn is-sm is-danger',
    textContent: state.armedBrowserClean ? '再点一次确认擦除（不可恢复）' : '1. 擦除本机浏览器缓存与密钥',
    onClick: async () => {
      if (!state.armedBrowserClean) {
        state.armedBrowserClean = true;
        render();
        return;
      }
      await cleanAllLocalExtensionData();
      if (state.destroyed) return;
      diagnostics?.clearBuffers?.();
      state.armedBrowserClean = false;
      notifyChange('已擦除本机浏览器 localStorage（API Key / 悬浮球位置）、localforage 缓存与内存诊断记录。');
    },
  });

  scroll.appendChild(el('div', { className: 'lca-card' }, [
    el('div', { className: 'lca-callout is-danger' }, [
      el('div', { style: { fontWeight: '600', marginBottom: '4px' }, textContent: '两步彻底卸载（三重指纹校验，零误伤）' }),
      el('div', {
        className: 'lca-muted',
        style: { color: 'var(--lca-danger)' },
        textContent: '第一步擦除浏览器本地 Key 与缓存；第二步在 SillyTavern 根目录运行一键卸载脚本即可清除扩展本体、后端垫片、工作区及 settings.json 残留键——绝不误伤酒馆原角色卡、世界书、聊天记录与其他插件（加 --keep-workspaces 可保留卡源码）。',
      }),
    ]),
    el('div', { className: 'lca-code-box', textContent: UNINSTALL_RUN_CMD }),
    el('div', { className: 'lca-row' }, [
      cleanBrowserBtn,
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        textContent: '复制预览命令 (--dry-run)',
        onClick: async () => {
          try {
            await navigator.clipboard.writeText(UNINSTALL_PREVIEW_CMD);
            notifyChange('已复制 --dry-run 预览命令，可先安全查看所有将删除的路径。');
          } catch {
            notifyChange('剪贴板不可用，请手动复制命令行。');
          }
        },
      }),
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        textContent: '复制完整卸载命令 (--yes)',
        onClick: async () => {
          try {
            await navigator.clipboard.writeText(UNINSTALL_RUN_CMD);
            notifyChange('已复制一键完整卸载命令，在 ST 根目录执行并重启酒馆即可彻底卸载。');
          } catch {
            notifyChange('剪贴板不可用，请手动复制上方命令行。');
          }
        },
      }),
    ]),
  ]));
}
