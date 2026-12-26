import {
  CHANNEL_MODES,
  DEFAULT_LIMITS,
  PERMISSION_MODES,
  WINDOW_MODES,
} from '../shared/constants.js';
import {
  cleanAllLocalExtensionData,
  exportLocalConfigBundle,
  getProfileApiKey,
  getSettings,
  importLocalConfigBundle,
  removeCustomProfile,
  updateSettings,
  upsertCustomProfile,
} from './storage.js';
import {
  getActivePresetName,
  getChatCompletionSettings,
  getMainApi,
  listExtensionPrompts,
  listPresetPromptEntries,
} from './st-bridge.js';

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k === 'checked') node.checked = Boolean(v);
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

export function renderSettingsPanel(container, {
  health = null,
  diagnostics = null,
  buildDiagnosticBundle = null,
  onSettingsChanged,
  onResetOrb,
  onReopenOnboarding,
  onBackToChat,
}) {
  let editingProfileId = null;
  let statusBanner = '';
  let includeParseSnippet = false;

  function notifyChange(msg = '') {
    statusBanner = msg;
    onSettingsChanged?.();
    render();
  }

  function render() {
    const settings = getSettings();
    const presetEntries = listPresetPromptEntries();
    const extPrompts = listExtensionPrompts();
    const activePresetName = getActivePresetName();
    const mainApi = getMainApi();
    const oai = getChatCompletionSettings();

    container.innerHTML = '';
    const scroll = el('div', { className: 'lca-scroll' });

    // Top action row
    scroll.appendChild(
      el('div', { className: 'lca-row', style: { justifyContent: 'space-between', marginBottom: '12px' } }, [
        el('strong', { textContent: '插件设置（低频配置均在此维护，对话输入栏保持极简）' }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm is-primary',
          textContent: '返回对话',
          onClick: () => onBackToChat?.(),
        }),
      ]),
    );

    if (statusBanner) {
      scroll.appendChild(el('div', { className: 'lca-callout is-info', textContent: statusBanner }));
    }

    // ── Section 1: API & Model Channel ──
    const apiCard = el('div', { className: 'lca-card' });
    apiCard.appendChild(el('div', { className: 'lca-card-title' }, [
      el('span', { textContent: '1. 主模型 API 渠道' }),
      el('span', {
        className: `lca-pill ${settings.channel === CHANNEL_MODES.ST ? 'is-accent' : 'is-ok'}`,
        textContent: settings.channel === CHANNEL_MODES.ST ? '复用酒馆同款' : '自定义独立 API',
      }),
    ]));

    const channelRow = el('div', { className: 'lca-row', style: { marginBottom: '10px' } });
    const stBtn = el('button', {
      type: 'button',
      className: `lca-btn is-sm ${settings.channel === CHANNEL_MODES.ST ? 'is-primary' : ''}`,
      textContent: '复用酒馆同款 API（默认）',
      onClick: () => {
        updateSettings({ channel: CHANNEL_MODES.ST });
        notifyChange('已切换为「复用酒馆同款 API」。');
      },
    });
    const customBtn = el('button', {
      type: 'button',
      className: `lca-btn is-sm ${settings.channel === CHANNEL_MODES.CUSTOM ? 'is-primary' : ''}`,
      textContent: '自定义独立 API',
      onClick: () => {
        updateSettings({ channel: CHANNEL_MODES.CUSTOM });
        notifyChange('已切换为「自定义独立 API」。');
      },
    });
    channelRow.append(stBtn, customBtn);
    apiCard.appendChild(channelRow);

    if (settings.channel === CHANNEL_MODES.ST) {
      const source = oai?.chat_completion_source || '未检测到';
      const isOk = !mainApi || mainApi === 'openai';
      apiCard.appendChild(el('div', {
        className: `lca-callout ${isOk ? 'is-info' : 'is-warn'}`,
        textContent: isOk
          ? `当前酒馆 Chat Completion 来源：${source}｜当前预设：${activePresetName || '未命名'}。请求由浏览器直发 /api/backends/chat-completions/generate，天然兼容静态破限与已装破限插件，且 100% 不碰主聊天。`
          : `注意：检测到当前酒馆主 API 为 "${mainApi}"（非 Chat Completion）。请切换酒馆为 Chat Completion，或改为下方的自定义独立 API。`,
      }));
    } else {
      apiCard.appendChild(el('div', {
        className: 'lca-callout is-info',
        textContent: '安全承诺：所有自定义 API Key 仅保存在本机浏览器 localStorage，服务端零落盘、零日志；经 Server Plugin 绕过 CORS 转发时仅在当次请求内存中透传、用完即弃。',
      }));

      // Profile list
      if (settings.customProfiles.length > 0) {
        const list = el('div', { className: 'lca-check-list', style: { marginBottom: '10px' } });
        for (const prof of settings.customProfiles) {
          const isActive = prof.id === settings.activeCustomProfileId;
          const hasKey = Boolean(getProfileApiKey(prof.id));
          const item = el('div', { className: 'lca-check-item' }, [
            el('input', {
              type: 'radio',
              name: 'lca_active_profile',
              checked: isActive,
              onChange: () => {
                updateSettings({ activeCustomProfileId: prof.id });
                notifyChange(`已启用自定义配置：${prof.name}`);
              },
            }),
            el('div', { className: 'lca-check-meta' }, [
              el('div', { className: 'lca-check-title' }, [
                el('span', { textContent: prof.name }),
                el('span', { className: 'lca-pill', textContent: prof.model || '未填模型' }),
                el('span', {
                  className: `lca-pill ${hasKey ? 'is-ok' : 'is-warn'}`,
                  textContent: hasKey ? '本机已有 Key' : '无 Key',
                }),
              ]),
              el('div', { className: 'lca-check-preview', textContent: prof.baseUrl }),
            ]),
            el('button', {
              type: 'button',
              className: 'lca-btn is-sm',
              textContent: '编辑',
              onClick: () => {
                editingProfileId = prof.id;
                render();
              },
            }),
            el('button', {
              type: 'button',
              className: 'lca-btn is-sm is-danger',
              textContent: '删除',
              onClick: () => {
                removeCustomProfile(prof.id);
                if (editingProfileId === prof.id) editingProfileId = null;
                notifyChange(`已删除配置：${prof.name}`);
              },
            }),
          ]);
          list.appendChild(item);
        }
        apiCard.appendChild(list);
      }

      // Add / Edit Profile Form
      const editing = editingProfileId
        ? settings.customProfiles.find((p) => p.id === editingProfileId) || null
        : null;

      const nameInput = el('input', { className: 'lca-input', placeholder: '如：DeepSeek / 反代 Claude', value: editing?.name || '' });
      const urlInput = el('input', { className: 'lca-input', placeholder: 'https://api.example.com/v1', value: editing?.baseUrl || '' });
      const modelInput = el('input', { className: 'lca-input', placeholder: '如：claude-sonnet-4-5 / deepseek-chat', value: editing?.model || '' });
      const keyInput = el('input', {
        className: 'lca-input',
        type: 'password',
        autocomplete: 'off',
        placeholder: 'sk-...（仅存本机浏览器 localStorage）',
        value: editing ? getProfileApiKey(editing.id) : '',
      });
      const maxTokensInput = el('input', {
        className: 'lca-input',
        type: 'number',
        min: '256',
        max: '65536',
        value: String(editing?.maxTokens || 4096),
      });

      const formBox = el('div', { className: 'lca-callout' }, [
        el('div', { className: 'lca-card-title', textContent: editing ? `编辑配置：${editing.name}` : '新增自定义 API 配置（OpenAI 兼容格式）' }),
        el('div', { className: 'lca-field' }, [el('label', { textContent: '名称' }), nameInput]),
        el('div', { className: 'lca-field' }, [el('label', { textContent: 'Base URL' }), urlInput]),
        el('div', { className: 'lca-field' }, [el('label', { textContent: '模型名 (model)' }), modelInput]),
        el('div', { className: 'lca-field' }, [el('label', { textContent: 'API Key（仅浏览器本地保存）' }), keyInput]),
        el('div', { className: 'lca-field' }, [el('label', { textContent: '最大输出 Token (max_tokens)' }), maxTokensInput]),
        el('div', { className: 'lca-row' }, [
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm is-primary',
            textContent: editing ? '保存修改' : '添加并启用',
            onClick: () => {
              if (!urlInput.value.trim() || !modelInput.value.trim()) {
                statusBanner = '请填写 Base URL 和模型名。';
                render();
                return;
              }
              const saved = upsertCustomProfile({
                id: editing?.id,
                name: nameInput.value.trim() || modelInput.value.trim(),
                baseUrl: urlInput.value.trim(),
                model: modelInput.value.trim(),
                apiKey: keyInput.value,
                maxTokens: Number(maxTokensInput.value) || 4096,
              });
              updateSettings({ activeCustomProfileId: saved.id });
              editingProfileId = null;
              notifyChange(`已保存并启用「${saved.name}」（API Key 已仅存于本机浏览器）。`);
            },
          }),
          editing
            ? el('button', {
                type: 'button',
                className: 'lca-btn is-sm',
                textContent: '取消编辑',
                onClick: () => {
                  editingProfileId = null;
                  render();
                },
              })
            : null,
        ]),
      ]);
      apiCard.appendChild(formBox);
    }
    scroll.appendChild(apiCard);

    // ── Section 2: Static Preset Jailbreak & Extension Prompts ──
    const presetCard = el('div', { className: 'lca-card' });
    presetCard.appendChild(el('div', { className: 'lca-card-title' }, [
      el('span', { textContent: `2. 静态预设破限条目勾选（已选 ${settings.selectedPresetPromptIds.length} 项）` }),
      el('div', { className: 'lca-row' }, [
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '刷新列表',
          onClick: () => render(),
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '清空勾选',
          onClick: () => {
            updateSettings({ selectedPresetPromptIds: [] });
            notifyChange('已清空预设条目勾选。');
          },
        }),
      ]),
    ]));

    presetCard.appendChild(el('div', {
      className: 'lca-callout is-warn',
      textContent: '重要提醒：如果启用了酒馆预设，请只勾选「破限」相关条目，不要勾选写作风格、角色扮演（RP）或文风条目，避免干扰写卡与浪费 Token。',
    }));

    if (presetEntries.length === 0) {
      presetCard.appendChild(el('div', {
        className: 'lca-muted',
        textContent: '当前未检测到可勾选的 Chat Completion 预设内容条目（已自动过滤 chatHistory / charDescription 等占位符）。',
      }));
    } else {
      const selectedSet = new Set(settings.selectedPresetPromptIds);
      const list = el('div', { className: 'lca-check-list' });
      for (const entry of presetEntries) {
        const isChecked = selectedSet.has(entry.identifier);
        const posLabel = entry.injection_position === 1
          ? `深度 D=${entry.injection_depth}`
          : (entry.relativePlacement === 'after_history' ? '历史后(PHI)' : '历史前');

        const checkbox = el('input', {
          type: 'checkbox',
          checked: isChecked,
          onChange: (e) => {
            const next = new Set(getSettings().selectedPresetPromptIds);
            if (e.target.checked) next.add(entry.identifier);
            else next.delete(entry.identifier);
            updateSettings({ selectedPresetPromptIds: [...next] });
            onSettingsChanged?.();
          },
        });

        list.appendChild(el('label', { className: 'lca-check-item' }, [
          checkbox,
          el('div', { className: 'lca-check-meta' }, [
            el('div', { className: 'lca-check-title' }, [
              el('span', { textContent: entry.name }),
              el('span', { className: 'lca-pill', textContent: entry.role }),
              el('span', { className: 'lca-pill', textContent: posLabel }),
              entry.enabledInPreset
                ? el('span', { className: 'lca-pill is-ok', textContent: '预设内开启' })
                : el('span', { className: 'lca-pill', textContent: '预设内关闭' }),
            ]),
            el('div', { className: 'lca-check-preview', textContent: entry.preview || '(空内容)' }),
          ]),
        ]));
      }
      presetCard.appendChild(list);
    }

    // extensionPrompts sub-block
    presetCard.appendChild(el('div', {
      className: 'lca-card-title',
      style: { marginTop: '14px' },
    }, [
      el('span', { textContent: `扩展注入块（extensionPrompts，已选 ${settings.selectedExtensionPromptKeys.length} 项）` }),
    ]));

    if (extPrompts.length === 0) {
      presetCard.appendChild(el('div', {
        className: 'lca-muted',
        textContent: '当前酒馆没有非空的 context.extensionPrompts 注入块。',
      }));
    } else {
      const selectedExt = new Set(settings.selectedExtensionPromptKeys);
      const extList = el('div', { className: 'lca-check-list' });
      for (const ext of extPrompts) {
        extList.appendChild(el('label', { className: 'lca-check-item' }, [
          el('input', {
            type: 'checkbox',
            checked: selectedExt.has(ext.key),
            onChange: (e) => {
              const next = new Set(getSettings().selectedExtensionPromptKeys);
              if (e.target.checked) next.add(ext.key);
              else next.delete(ext.key);
              updateSettings({ selectedExtensionPromptKeys: [...next] });
              onSettingsChanged?.();
            },
          }),
          el('div', { className: 'lca-check-meta' }, [
            el('div', { className: 'lca-check-title' }, [
              el('span', { textContent: ext.key }),
              el('span', { className: 'lca-pill', textContent: `${ext.role} · ${ext.length}字` }),
            ]),
            el('div', { className: 'lca-check-preview', textContent: ext.preview }),
          ]),
        ]));
      }
      presetCard.appendChild(extList);
    }
    scroll.appendChild(presetCard);

    // ── Section 3: Entries & Window Mode ──
    const uiCard = el('div', { className: 'lca-card' });
    uiCard.appendChild(el('div', { className: 'lca-card-title', textContent: '3. 入口与窗口形态' }));

    const entryItems = [
      ['orb', '可拖吸边悬浮球（空闲半透明）'],
      ['topbar', '酒馆顶栏快捷按钮'],
      ['extensionMenu', '酒馆扩展菜单（魔棒区）入口'],
    ];
    for (const [key, labelText] of entryItems) {
      uiCard.appendChild(el('label', { className: 'lca-check-item', style: { marginBottom: '6px' } }, [
        el('input', {
          type: 'checkbox',
          checked: Boolean(settings.entries[key]),
          onChange: (e) => {
            const nextEntries = { ...getSettings().entries, [key]: e.target.checked };
            updateSettings({ entries: nextEntries });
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
      el('option', { value: WINDOW_MODES.FULLSCREEN, textContent: '全屏工作台（手机推荐，防误触）' }),
      el('option', { value: WINDOW_MODES.DRAWER, textContent: '半屏 / 侧边抽屉（边玩边改）' }),
      el('option', { value: WINDOW_MODES.FLOATING, textContent: '可拖动浮窗（平板 / 电脑宽屏）' }),
    ]);
    windowSelect.value = settings.windowMode;

    uiCard.appendChild(el('div', { className: 'lca-field', style: { marginTop: '10px' } }, [
      el('label', { textContent: '窗口形态' }),
      windowSelect,
    ]));

    uiCard.appendChild(el('div', { className: 'lca-row' }, [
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
    scroll.appendChild(uiCard);

    // ── Section 4: Engine, Security, Backup & Privacy ──
    const secCard = el('div', { className: 'lca-card' });
    secCard.appendChild(el('div', { className: 'lca-card-title', textContent: '4. 引擎策略、本地迁移与隐私红线' }));

    const permSelect = el('select', {
      className: 'lca-select',
      onChange: (e) => {
        updateSettings({ permissionMode: e.target.value });
        notifyChange('权限策略已更新。');
      },
    }, [
      el('option', { value: PERMISSION_MODES.WORKSPACE_AUTO, textContent: '工作区自动放行 + 酒馆回写强确认（推荐，默认）' }),
      el('option', { value: PERMISSION_MODES.STRICT, textContent: '严格模式（每次写文件/改文件/执行脚本均弹窗确认）' }),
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

    secCard.appendChild(el('div', { className: 'lca-field' }, [
      el('label', { textContent: '工具执行权限策略' }),
      permSelect,
    ]));
    secCard.appendChild(el('div', { className: 'lca-field' }, [
      el('label', { textContent: `单次任务最大工具步数（${DEFAULT_LIMITS.MIN_AGENT_STEPS}–${DEFAULT_LIMITS.MAX_ALLOWED_AGENT_STEPS}）` }),
      stepsInput,
    ]));

    // Read-only workspace storage display (Scheme 1A: locked inside authenticated ST user directory)
    const storagePathText = health?.workspacePathDisplay || '<酒馆用户数据目录>/local-card-agent';
    secCard.appendChild(el('div', { className: 'lca-callout' }, [
      el('div', { style: { fontWeight: '600', marginBottom: '4px' }, textContent: '工作区文件存储位置（固定只读，不可更改）' }),
      el('div', { className: 'lca-code-box', style: { margin: '4px 0 6px 0' }, textContent: storagePathText }),
      el('div', {
        className: 'lca-muted',
        textContent:
          '为守住云酒馆多用户隔离、Docker 卷自动持久化与手机 Termux 文件权限安全，工作区固定隔离在当前酒馆账号目录内；如需在外部编辑或转移，可通过导出卡/源码包获取。',
      }),
    ]));

    // Export 1: Local JSON config backup export / import (zero cloud sync)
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
          importLocalConfigBundle(text);
          notifyChange('已成功导入本地配置文件。');
        } catch (err) {
          statusBanner = `导入失败：${err.message}`;
          render();
        } finally {
          fileInput.value = '';
        }
      },
    });

    secCard.appendChild(el('div', { className: 'lca-callout' }, [
      el('div', { style: { fontWeight: '600', marginBottom: '6px' }, textContent: '导出 1 · 本地配置备份 / 迁移（换设备恢复用，零联网同步）' }),
      el('label', { className: 'lca-row', style: { fontSize: '12px', marginBottom: '8px', cursor: 'pointer' } }, [
        includeKeyCb,
        el('span', { textContent: '导出时包含本机浏览器保存的 API Key（请注意妥善保管导出文件）' }),
      ]),
      el('div', { className: 'lca-row' }, [
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '导出本地 JSON',
          onClick: () => {
            const json = exportLocalConfigBundle({ includeSecrets: includeKeyCb.checked });
            const blob = new Blob([json], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `local-card-agent-config-${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '导入本地 JSON',
          onClick: () => fileInput.click(),
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '重新查看 3 步引导',
          onClick: () => onReopenOnboarding?.(),
        }),
        fileInput,
      ]),
    ]));

    // Export 2: Development Diagnostics Report Export (permanent redaction, zero secrets, zero card prose)
    const counts = diagnostics?.getCounts?.() || { requests: 0, tools: 0, errors: 0, hasParseSnippet: false };
    const snippetCb = el('input', {
      type: 'checkbox',
      checked: includeParseSnippet,
      onChange: (e) => {
        includeParseSnippet = e.target.checked;
      },
    });

    const triggerDownload = (filename, content, mime) => {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    secCard.appendChild(el('div', { className: 'lca-callout is-info' }, [
      el('div', { style: { fontWeight: '600', marginBottom: '4px' }, textContent: '导出 2 · 开发排错诊断报告（修插件 / 报 Bug 专用）' }),
      el('div', {
        className: 'lca-muted',
        style: { marginBottom: '8px' },
        textContent:
          `永久自动脱敏：严禁包含 API Key、Token、角色卡正文、对话内容与私密破限原文，仅记录 ST 能力矩阵、后端健康态、脱敏 SSE 骨架、工具错误码与异常栈。当前内存缓冲：请求 ${counts.requests} 条 · 工具 ${counts.tools} 条 · 异常 ${counts.errors} 条。`,
      }),
      el('label', { className: 'lca-row', style: { fontSize: '12px', marginBottom: '8px', cursor: 'pointer' } }, [
        snippetCb,
        el('span', {
          textContent: `附带最后一次工具格式解析失败的脱敏截断片段（≤500字，默认关闭${counts.hasParseSnippet ? '，当前有记录' : '，当前无记录'}）`,
        }),
      ]),
      el('div', { className: 'lca-row' }, [
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm is-primary',
          textContent: '一键复制排错报告 (Markdown)',
          onClick: async () => {
            if (!buildDiagnosticBundle) return;
            const { markdown } = buildDiagnosticBundle({ includeLastParseSnippet: includeParseSnippet });
            try {
              await navigator.clipboard.writeText(markdown);
              notifyChange('排错诊断报告（Markdown，已脱敏）已复制到剪贴板，可直接粘贴发给开发者或 AI 排查。');
            } catch {
              triggerDownload(
                `local-card-agent-diagnostics-${new Date().toISOString().slice(0, 10)}.md`,
                markdown,
                'text/markdown;charset=utf-8',
              );
              notifyChange('当前浏览器限制剪贴板写入，已自动改为您下载 Markdown 排错报告文件。');
            }
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '下载 .md',
          onClick: () => {
            if (!buildDiagnosticBundle) return;
            const { markdown } = buildDiagnosticBundle({ includeLastParseSnippet: includeParseSnippet });
            triggerDownload(
              `local-card-agent-diagnostics-${new Date().toISOString().slice(0, 10)}.md`,
              markdown,
              'text/markdown;charset=utf-8',
            );
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '下载 .json',
          onClick: () => {
            if (!buildDiagnosticBundle) return;
            const { report } = buildDiagnosticBundle({ includeLastParseSnippet: includeParseSnippet });
            triggerDownload(
              `local-card-agent-diagnostics-${new Date().toISOString().slice(0, 10)}.json`,
              JSON.stringify(report, null, 2),
              'application/json;charset=utf-8',
            );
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

    // Uninstall & Browser Cache Cleanup Box
    const UNINSTALL_PREVIEW_CMD =
      `f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/uninstall.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --dry-run || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"`;
    const UNINSTALL_RUN_CMD =
      `f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/uninstall.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --yes || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"`;

    let armedBrowserClean = false;
    const cleanBrowserBtn = el('button', {
      type: 'button',
      className: 'lca-btn is-sm is-danger',
      textContent: '擦除本机浏览器缓存与密钥',
      onClick: async () => {
        if (!armedBrowserClean) {
          armedBrowserClean = true;
          cleanBrowserBtn.textContent = '再点一次确认擦除（不可恢复）';
          return;
        }
        await cleanAllLocalExtensionData();
        diagnostics?.clearBuffers?.();
        armedBrowserClean = false;
        notifyChange('已擦除本机浏览器 localStorage（API Key / 悬浮球位置）、localforage 缓存与内存诊断记录。');
      },
    });

    const copyUninstallBtn = el('button', {
      type: 'button',
      className: 'lca-btn is-sm',
      textContent: '复制一键完整卸载命令',
      onClick: async () => {
        try {
          await navigator.clipboard.writeText(UNINSTALL_RUN_CMD);
          notifyChange('已复制一键完整卸载命令（先擦除浏览器缓存，再在 ST 根目录执行并重启酒馆即可彻底卸载，绝不误伤原卡与世界书）。');
        } catch {
          notifyChange('剪贴板不可用，请手动复制下方命令行。');
        }
      },
    });

    const copyDryRunBtn = el('button', {
      type: 'button',
      className: 'lca-btn is-sm',
      textContent: '复制预览清单命令 (--dry-run)',
      onClick: async () => {
        try {
          await navigator.clipboard.writeText(UNINSTALL_PREVIEW_CMD);
          notifyChange('已复制 --dry-run 预览命令，可先安全查看所有将删除的路径。');
        } catch {
          notifyChange('剪贴板不可用，请手动复制下方预览命令。');
        }
      },
    });

    secCard.appendChild(el('div', { className: 'lca-callout is-danger' }, [
      el('div', { style: { fontWeight: '600', marginBottom: '4px' }, textContent: '彻底卸载与缓存擦除（防误伤设计）' }),
      el('div', {
        className: 'lca-muted',
        style: { marginBottom: '8px', color: '#fecaca' },
        textContent:
          '第一步点下方按钮擦除浏览器本地 Key 与缓存；第二步在 SillyTavern 根目录执行卸载命令即可一键清除扩展本体、后端垫片、工作区（cards/tw-workspace/.sessions）及 settings.json 残留键——多重指纹校验，绝不误删酒馆原角色卡、世界书、聊天记录与其他插件（加 --keep-workspaces 可保留卡源码）。',
      }),
      el('div', { className: 'lca-code-box', textContent: UNINSTALL_RUN_CMD }),
      el('div', { className: 'lca-row' }, [cleanBrowserBtn, copyDryRunBtn, copyUninstallBtn]),
    ]));

    secCard.appendChild(el('div', {
      className: 'lca-muted',
      textContent:
        '零额外联网红线：本插件绝不收集遥测、不上传日志与卡包、不调用酒馆主聊天 Generate()；辅助子代理模型池与可选自配搜索入口（默认关闭）将在 Phase 3 按同一本地密钥策略接入。',
    }));

    scroll.appendChild(secCard);
    container.appendChild(scroll);
  }

  render();
  return { refresh: render };
}
