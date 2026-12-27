import {
  DEFAULT_LIMITS,
  SUBAGENT_MODES,
  WEB_SEARCH_AUTH_MODES,
} from '../../shared/constants.js';
import { listStConnectionProfiles } from '../st-bridge.js';
import {
  getSettings,
  getWebSearchApiKey,
  setWebSearchApiKey,
  updateSettings,
} from '../storage.js';
import { el, makeSubHeader } from './dom-helpers.js';

export function renderSubagentAndSearchSubPage(scroll, settings, ctx) {
  const { state, render, notifyChange, navigateTo, onSettingsChanged } = ctx;
  const sub = settings.subagent || { mode: SUBAGENT_MODES.FOLLOW_MAIN, fixedProfileId: 'st', pool: [] };
  if (!state.webSearchDraft) {
    const ws = settings.webSearch || {};
    state.webSearchDraft = {
      enabled: Boolean(ws.enabled),
      endpointUrl: ws.endpointUrl || '',
      method: ws.method || 'POST',
      authMode: ws.authMode || WEB_SEARCH_AUTH_MODES.BEARER,
      queryParam: ws.queryParam || 'q',
      maxResults: ws.maxResults || DEFAULT_LIMITS.WEB_SEARCH_DEFAULT_RESULTS,
      apiKey: getWebSearchApiKey(),
    };
  }

  scroll.appendChild(makeSubHeader('子代理模型池与联网搜索', {
    onBack: () => navigateTo('root'),
    rightBadge: el('span', {
      className: `lca-pill ${settings.webSearch?.enabled ? 'is-ok' : ''}`,
      textContent: settings.webSearch?.enabled ? '搜索开' : '搜索关',
    }),
  }));

  if (state.statusBanner) {
    scroll.appendChild(el('div', {
      className: `lca-callout ${state.statusIsError ? 'is-danger' : 'is-info'}`,
      textContent: state.statusBanner,
    }));
  }

  // ── Section 1: Sub-agent Master Toggle + 3-Mode Multi-Model Pool ──
  const subEnabled = sub.enabled !== false;
  const subCard = el('div', { className: 'lca-card' });
  subCard.appendChild(el('div', { className: 'lca-card-title' }, [
    el('span', { textContent: '辅助 / 子代理模型配置（spawn_subagent）' }),
    el('span', {
      className: `lca-pill ${subEnabled ? 'is-accent' : ''}`,
      textContent: subEnabled ? '已开启 · 单层协作' : '已关闭',
    }),
  ]));
  subCard.appendChild(el('div', {
    className: 'lca-muted',
    style: { marginBottom: '10px' },
    textContent: '直接复用已保存的 API 方案。子代理最多允许 1 层嵌套（禁止递归）并统一受并发限流保护，点击【停止】将同步中止所有运行中的子代理。',
  }));

  subCard.appendChild(el('label', { className: 'lca-check-item', style: { marginBottom: '10px' } }, [
    el('input', {
      type: 'checkbox',
      checked: subEnabled,
      onChange: (e) => {
        const nextEnabled = Boolean(e.target.checked);
        updateSettings({ subagent: { ...getSettings().subagent, enabled: nextEnabled } });
        notifyChange(
          nextEnabled
            ? '已开启子代理协作功能：主模型现可按策略派发单层子代理。'
            : '已关闭子代理协作功能：Agent 工具协议不再暴露 spawn_subagent，所有任务均由主模型直接完成。',
        );
      },
    }),
    el('div', { className: 'lca-check-meta' }, [
      el('div', { className: 'lca-check-title', textContent: '启用子代理协作功能（spawn_subagent）' }),
      el('div', {
        className: 'lca-check-preview',
        textContent: subEnabled
          ? '已启用：主模型可按下方策略派发受控单层子代理协助检索或写稿'
          : '已关闭：不向模型暴露子代理工具，省 Token 且避免额外请求并发',
      }),
    ]),
  ]));

  if (!subEnabled) {
    subCard.appendChild(el('div', {
      className: 'lca-callout is-info',
      textContent: '当前已关闭子代理功能：Agent 不会看到 spawn_subagent 工具，也不会派发额外子代理请求；随时可勾回上方开关恢复原有方案配置。',
    }));
  }

  const allSchemes = [
    { id: 'st', label: '跟随酒馆当前 API（穿透拦截插件）' },
    ...listStConnectionProfiles().profiles.map((p) => ({
      id: p.id,
      label: `酒馆连接配置 · ${p.name} (${p.source} / ${p.model || '默认'} · 穿透拦截)`,
    })),
    ...(settings.customProfiles || []).map((p) => ({
      id: p.id,
      label: `自定义独立 · ${p.name} (${p.model || '未填模型'} · 不穿透拦截)`,
    })),
  ];

  const modeOptions = [
    { value: SUBAGENT_MODES.FOLLOW_MAIN, title: '① 跟随主模型（默认，零额外配置）', desc: '子代理使用与当前主模型相同的渠道与方案' },
    { value: SUBAGENT_MODES.FIXED_PROFILE, title: '② 固定指定单个方案', desc: '所有子代理任务固定路由至下方选定的方案' },
    { value: SUBAGENT_MODES.MODEL_POOL, title: '③ 多模型池（主模型按特长自主择优）', desc: '勾选多个可用方案并填写特长备注，主模型调 spawn_subagent 时按任务特征自选' },
  ];

  if (subEnabled) {
    for (const opt of modeOptions) {
      subCard.appendChild(el('label', { className: 'lca-check-item', style: { marginBottom: '6px' } }, [
        el('input', {
          type: 'radio',
          name: 'lca_subagent_mode',
          checked: sub.mode === opt.value,
          onChange: () => {
            updateSettings({ subagent: { ...getSettings().subagent, mode: opt.value } });
            notifyChange(`子代理调度策略已切换为「${opt.title}」。`);
          },
        }),
        el('div', { className: 'lca-check-meta' }, [
          el('div', { className: 'lca-check-title', textContent: opt.title }),
          el('div', { className: 'lca-check-preview', textContent: opt.desc }),
        ]),
      ]));
    }

    if (sub.mode === SUBAGENT_MODES.FIXED_PROFILE) {
      const fixedSelect = el('select', {
        className: 'lca-select',
        onChange: (e) => {
          updateSettings({ subagent: { ...getSettings().subagent, fixedProfileId: e.target.value } });
          notifyChange('固定子代理方案已更新。');
        },
      }, allSchemes.map((s) => el('option', { value: s.id, textContent: s.label })));
      fixedSelect.value = allSchemes.some((s) => s.id === sub.fixedProfileId) ? sub.fixedProfileId : 'st';

      subCard.appendChild(el('div', { className: 'lca-field', style: { marginTop: '10px' } }, [
        el('label', { textContent: '固定子代理使用方案' }),
        fixedSelect,
      ]));
    }

    if (sub.mode === SUBAGENT_MODES.MODEL_POOL) {
      const poolMap = new Map((sub.pool || []).map((item) => [item.profileId, item.specialty || '']));
      const poolWrap = el('div', { style: { marginTop: '10px' } });
      poolWrap.appendChild(el('div', {
        className: 'lca-muted',
        style: { marginBottom: '6px' },
        textContent: '勾选加入模型池的方案，并可备注各自特长（如“便宜高速-适合检索校验”或“强文笔-适合开场白”）：',
      }));

      for (const scheme of allSchemes) {
        const isInPool = poolMap.has(scheme.id);
        const row = el('div', { className: 'lca-session-item', style: { marginBottom: '6px' } });
        row.appendChild(el('label', { className: 'lca-row', style: { cursor: 'pointer', marginBottom: isInPool ? '6px' : '0' } }, [
          el('input', {
            type: 'checkbox',
            checked: isInPool,
            onChange: (e) => {
              const nextPool = (getSettings().subagent?.pool || []).filter((x) => x.profileId !== scheme.id);
              if (e.target.checked) {
                nextPool.push({ profileId: scheme.id, specialty: '' });
              }
              updateSettings({ subagent: { ...getSettings().subagent, pool: nextPool } });
              notifyChange(`已更新子代理模型池（当前 ${nextPool.length} 个方案）。`);
            },
          }),
          el('span', { style: { fontSize: '13px', fontWeight: '500' }, textContent: scheme.label }),
        ]));

        if (isInPool) {
          row.appendChild(el('input', {
            className: 'lca-input',
            placeholder: '填写特长备注（供主模型择优参考）...',
            value: poolMap.get(scheme.id) || '',
            onChange: (e) => {
              const nextPool = (getSettings().subagent?.pool || []).map((x) =>
                x.profileId === scheme.id ? { ...x, specialty: e.target.value } : x);
              updateSettings({ subagent: { ...getSettings().subagent, pool: nextPool } });
              onSettingsChanged?.();
            },
          }));
        }
        poolWrap.appendChild(row);
      }
      subCard.appendChild(poolWrap);
    }
  }
  scroll.appendChild(subCard);

  // ── Section 2: Opt-in Disabled-by-Default User-Configured Web Search ──
  const draft = state.webSearchDraft;
  const searchCard = el('div', { className: 'lca-card' });
  searchCard.appendChild(el('div', { className: 'lca-card-title' }, [
    el('span', { textContent: '可选联网搜索（web_search）' }),
    el('span', {
      className: `lca-pill ${draft.enabled ? 'is-ok' : ''}`,
      textContent: draft.enabled ? '已启用' : '默认关闭',
    }),
  ]));

  searchCard.appendChild(el('div', {
    className: 'lca-callout is-info',
    textContent: '默认关闭。未开启时绝不向 Agent 暴露 web_search 工具（零额外联网）；开启后需自行配置兼容搜索引擎 URL 与 API Key，Key 严守仅存当前浏览器 localStorage、请求时内存透传用完即弃、零服务端落盘。',
  }));

  searchCard.appendChild(el('label', { className: 'lca-check-item', style: { marginBottom: '10px' } }, [
    el('input', {
      type: 'checkbox',
      checked: draft.enabled,
      onChange: (e) => {
        draft.enabled = e.target.checked;
        if (!draft.enabled) {
          updateSettings({
            webSearch: {
              ...getSettings().webSearch,
              enabled: false,
            },
          });
          notifyChange('已关闭联网搜索：Agent 工具协议不再暴露 web_search。');
        } else {
          render();
        }
      },
    }),
    el('div', { className: 'lca-check-meta' }, [
      el('div', { className: 'lca-check-title', textContent: '启用自定义联网搜索工具（web_search）' }),
      el('div', { className: 'lca-check-preview', textContent: '开启并保存有效 URL 后生效；结果自动截断防撑爆上下文' }),
    ]),
  ]));

  if (draft.enabled) {
    const methodSelect = el('select', {
      className: 'lca-select',
      onChange: (e) => {
        draft.method = e.target.value;
        render();
      },
    }, [
      el('option', { value: 'POST', textContent: 'POST JSON（Tavily / Exa / Serper / 自定义代理）' }),
      el('option', { value: 'GET', textContent: 'GET Query（Brave / SearXNG / 含 {query} 模板）' }),
    ]);
    methodSelect.value = draft.method;

    const authModeSelect = el('select', {
      className: 'lca-select',
      onChange: (e) => {
        draft.authMode = e.target.value;
        render();
      },
    }, [
      el('option', { value: WEB_SEARCH_AUTH_MODES.BEARER, textContent: 'Bearer Header（默认，Authorization: Bearer）' }),
      el('option', { value: WEB_SEARCH_AUTH_MODES.X_API_KEY, textContent: 'X-API-Key Header（如 Serper / Brave）' }),
      el('option', { value: WEB_SEARCH_AUTH_MODES.BODY, textContent: 'POST JSON Body（api_key 字段，如 Tavily）' }),
    ]);
    authModeSelect.value = draft.authMode || WEB_SEARCH_AUTH_MODES.BEARER;

    const isGetEffective = draft.method === 'GET'
      || /(?:\{query\}|%7bquery%7d)/i.test(draft.endpointUrl || '');

    const searchKeyInput = el('input', {
      className: 'lca-input',
      type: state.showSearchKeyPlain ? 'text' : 'password',
      autocomplete: 'off',
      placeholder: 'tvly-... / sk-...（留空表示无需密钥）',
      value: draft.apiKey,
      onInput: (e) => { draft.apiKey = e.target.value; },
    });
    const toggleSearchKeyBtn = el('button', {
      type: 'button',
      className: 'lca-btn is-sm',
      textContent: state.showSearchKeyPlain ? '隐藏' : '显示',
      onClick: () => {
        state.showSearchKeyPlain = !state.showSearchKeyPlain;
        searchKeyInput.type = state.showSearchKeyPlain ? 'text' : 'password';
        toggleSearchKeyBtn.textContent = state.showSearchKeyPlain ? '隐藏' : '显示';
      },
    });

    searchCard.append(
      el('div', { className: 'lca-field' }, [
        el('label', { textContent: '搜索引擎 Endpoint URL（必填）' }),
        el('input', {
          className: 'lca-input',
          placeholder: '例如：https://api.tavily.com/search 或 https://search.example.com/search?q={query}',
          value: draft.endpointUrl,
          onInput: (e) => { draft.endpointUrl = e.target.value; },
        }),
      ]),
      el('div', { className: 'lca-field' }, [
        el('label', { textContent: 'API Key（可选，严格仅存浏览器 localStorage，零落盘）' }),
        el('div', { className: 'lca-input-with-btn' }, [
          searchKeyInput,
          toggleSearchKeyBtn,
        ]),
      ]),
      el('div', { className: 'lca-field' }, [
        el('label', { textContent: '密钥传递方式（严格单通道发送，绝不重复外泄）' }),
        authModeSelect,
      ]),
      isGetEffective && draft.authMode === WEB_SEARCH_AUTH_MODES.BODY
        ? el('div', {
            className: 'lca-callout is-warn',
            textContent: '提示：POST JSON Body（api_key）仅适用于 POST 请求。当前为 GET 模式或 URL 含 {query}，请改选 Bearer Header 或 X-API-Key Header。',
          })
        : null,
      el('div', { className: 'lca-param-grid' }, [
        el('div', { className: 'lca-field' }, [
          el('label', { textContent: '请求方式' }),
          methodSelect,
        ]),
        el('div', { className: 'lca-field' }, [
          el('label', { textContent: `最多结果条数 (1–${DEFAULT_LIMITS.WEB_SEARCH_MAX_RESULTS})` }),
          el('input', {
            className: 'lca-input',
            type: 'number',
            min: '1',
            max: String(DEFAULT_LIMITS.WEB_SEARCH_MAX_RESULTS),
            value: String(draft.maxResults),
            onInput: (e) => { draft.maxResults = e.target.value; },
          }),
        ]),
      ]),
      draft.method === 'GET'
        ? el('div', { className: 'lca-field' }, [
            el('label', { textContent: 'GET 查询参数名（URL 不含 {query} 时使用）' }),
            el('input', {
              className: 'lca-input',
              placeholder: 'q',
              value: draft.queryParam,
              onInput: (e) => { draft.queryParam = e.target.value; },
            }),
          ])
        : null,
      el('div', { className: 'lca-row', style: { marginTop: '8px' } }, [
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm is-primary',
          textContent: '保存搜索配置',
          onClick: () => {
            const url = draft.endpointUrl.trim();
            if (!url) {
              notifyChange('开启联网搜索前请填写有效的搜索引擎 URL。', true);
              return;
            }
            try {
              const parsed = new URL(url);
              if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                throw new Error('bad protocol');
              }
            } catch {
              notifyChange('搜索 URL 格式无效，必须以 http:// 或 https:// 开头。', true);
              return;
            }
            const effGet = draft.method === 'GET'
              || /(?:\{query\}|%7bquery%7d)/i.test(url);
            if (effGet && draft.authMode === WEB_SEARCH_AUTH_MODES.BODY && draft.apiKey.trim()) {
              notifyChange('GET 请求不支持 body 传递 API Key，请改用 Bearer Header 或 X-API-Key Header。', true);
              return;
            }
            updateSettings({
              webSearch: {
                enabled: true,
                endpointUrl: url,
                method: draft.method,
                authMode: draft.authMode || WEB_SEARCH_AUTH_MODES.BEARER,
                queryParam: draft.queryParam,
                maxResults: Number(draft.maxResults) || DEFAULT_LIMITS.WEB_SEARCH_DEFAULT_RESULTS,
              },
            });
            setWebSearchApiKey(draft.apiKey);
            notifyChange('已保存联网搜索配置（API Key 仅存于本机浏览器 localStorage）。');
          },
        }),
      ]),
    );
  }

  scroll.appendChild(searchCard);
}
