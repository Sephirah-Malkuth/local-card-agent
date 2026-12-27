import { CHANNEL_MODES } from '../shared/constants.js';
import { getMainApi } from './st-bridge.js';
import { getSettings, updateSettings } from './storage.js';

export const ENABLE_ENV_COMMANDS = Object.freeze([
  {
    id: 'termux',
    label: 'Termux (手机)',
    command: `cd ~/SillyTavern && f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" || echo "[local-card-agent] 未找到脚本：请确认 SillyTavern 目录路径"`,
    checkCommand: `cd ~/SillyTavern && f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --check`,
    tip: '手机 Termux 无需安装 python3，本插件已内置纯 Node.js PNG 拆包回写与结构校验兜底；执行后重启一次酒馆即可。',
  },
  {
    id: 'windows',
    label: 'Windows (PowerShell)',
    command: `$f = Get-ChildItem -Path data, public\\scripts\\extensions -Recurse -Depth 6 -Filter enable-server-plugin.mjs -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName; if ($f) { node $f } else { Write-Host "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录" }`,
    checkCommand: `$f = Get-ChildItem -Path data, public\\scripts\\extensions -Recurse -Depth 6 -Filter enable-server-plugin.mjs -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName; if ($f) { node $f --check }`,
    tip: '在 SillyTavern 根目录右键「在终端中打开 (PowerShell)」直接粘贴执行，无需安装 Git Bash。',
  },
  {
    id: 'unix',
    label: 'Linux / macOS',
    command: `f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"`,
    checkCommand: `f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --check`,
    tip: '请在 SillyTavern 根目录（含 config.yaml）执行，完成后重启 SillyTavern 进程生效。',
  },
  {
    id: 'docker',
    label: 'Docker',
    command: `docker exec -it <容器名> sh -c 'f=$(find data public/scripts/extensions -maxdepth 6 -path "*/local-card-agent/scripts/enable-server-plugin.mjs" 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" || echo "[local-card-agent] 未找到脚本"'`,
    checkCommand: `docker exec -it <容器名> sh -c 'f=$(find data public/scripts/extensions -maxdepth 6 -path "*/local-card-agent/scripts/enable-server-plugin.mjs" 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --check'`,
    tip: '请先将 <容器名> 替换为实际容器名，确保 config.yaml 与 plugins/ 目录已挂载持久化卷，执行后 docker restart <容器名>。',
  },
]);

/**
 * Classifies backend health probe failure into actionable step-by-step troubleshooting guidance.
 */
export function classifyHealthError(healthError = '') {
  const msg = String(healthError || '').trim();
  if (/\b404\b|not\s+found/i.test(msg)) {
    return {
      category: 'http_404',
      title: 'HTTP 404 · Server Plugin 路由尚未挂载',
      tone: 'is-warn',
      steps: [
        '① 路径未命中：尚未执行启用脚本，或执行时不在 SillyTavern 根目录（含 config.yaml）。',
        '② 开关未打开：检查 config.yaml 中是否已设置 enableServerPlugins: true。',
        '③ 尚未重启酒馆：执行脚本或改完 config.yaml 后，必须完整重启一次 SillyTavern 才会加载 plugins/local-card-agent。',
      ],
    };
  }
  if (/\b(401|403)\b|unauthorized|forbidden|csrf|用户目录/i.test(msg)) {
    return {
      category: 'http_auth',
      title: 'HTTP 401/403 · 认证或酒馆登录态失效',
      tone: 'is-danger',
      steps: [
        '① 请刷新当前酒馆页面并确认账号已登录（多用户模式下后端严格校验 req.user.directories）。',
        '② 若使用反向代理（Nginx / Cloudflare Tunnel），请确认代理未剥离 Cookie 或 X-CSRF-Token 请求头。',
      ],
    };
  }
  if (/\b5\d\d\b|internal\s+server\s+error/i.test(msg)) {
    return {
      category: 'http_5xx',
      title: 'HTTP 5xx · 后端插件启动或运行异常',
      tone: 'is-danger',
      steps: [
        '① 查看 SillyTavern 终端启动日志中是否有 [local-card-agent] 或 ESM import 报错。',
        '② 在酒馆根目录运行带 --check 参数的只读诊断命令检查垫片指向与权限状态。',
      ],
    };
  }
  return {
    category: 'network',
    title: '网络断连或酒馆进程正在重启中',
    tone: 'is-warn',
    steps: [
      '① 确认 SillyTavern 进程正在运行且当前页面可正常访问酒馆其他功能。',
      '② 若刚刚重启酒馆，等待几秒后点击下方「重新检测」。',
    ],
  };
}

function detectDefaultEnvId() {
  const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
  if (/android/i.test(ua)) return 'termux';
  if (/windows/i.test(ua)) return 'windows';
  return 'unix';
}

/**
 * 0-State 3-Step Onboarding Flow:
 * Step 1: Environment & Server Plugin check (4-environment tabs + step-by-step diagnostics + --check hint)
 * Step 2: Official TW workspace pure-JS async .tar.gz pull + non-commercial attribution & fallback checklist button on error
 * Step 3: API & Preset jailbreak checkbox guidance
 */
export function renderOnboardingView(container, {
  apiClient = null,
  health,
  healthError,
  onRecheckHealth,
  onCopyDiagnostics,
  onOpenSettings,
  onFinishOnboarding,
}) {
  let step = 1;
  let checking = false;
  let pullingTw = false;
  let twPullMsg = '';
  let twPullErr = false;
  let activeEnvId = detectDefaultEnvId();
  let destroyed = false;
  let activePullCtrl = null;

  async function copyCommandText(text, btn, defaultLabel) {
    try {
      await navigator.clipboard.writeText(text);
      if (destroyed) return;
      btn.textContent = '已复制';
      setTimeout(() => { if (!destroyed) btn.textContent = defaultLabel; }, 1500);
    } catch {
      if (!destroyed) btn.textContent = '请手动长按复制';
    }
  }

  function render() {
    if (destroyed) return;
    container.innerHTML = '';
    const scroll = document.createElement('div');
    scroll.className = 'lca-scroll';

    const indicator = document.createElement('div');
    indicator.className = 'lca-step-indicator';
    for (let i = 1; i <= 3; i += 1) {
      const bar = document.createElement('div');
      bar.className = `lca-step-bar ${i < step ? 'is-done' : i === step ? 'is-active' : ''}`;
      indicator.appendChild(bar);
    }
    scroll.appendChild(indicator);

    const card = document.createElement('div');
    card.className = 'lca-card';

    if (step === 1) {
      const connected = Boolean(health?.ok);
      const pyOk = Boolean(health?.python3?.available);

      const title = document.createElement('div');
      title.className = 'lca-card-title';
      const titleSpan = document.createElement('span');
      titleSpan.textContent = '第 1 / 3 步 · 环境与后端连接自检';
      const badgeSpan = document.createElement('span');
      badgeSpan.className = `lca-pill ${connected ? 'is-ok' : 'is-danger'}`;
      badgeSpan.textContent = connected ? '后端已连通' : '待启用后端';
      title.append(titleSpan, badgeSpan);
      card.appendChild(title);

      const statusList = document.createElement('div');
      statusList.className = 'lca-row';
      statusList.style.marginBottom = '10px';

      const pluginPill = document.createElement('span');
      pluginPill.className = `lca-pill ${connected ? 'is-ok' : 'is-danger'}`;
      pluginPill.textContent = connected
        ? `Server Plugin: 正常 (${health.userHandle || 'default-user'})`
        : 'Server Plugin: 未连接';

      const pyPill = document.createElement('span');
      pyPill.className = `lca-pill ${pyOk ? 'is-ok' : 'is-accent'}`;
      pyPill.textContent = pyOk
        ? `python3: ${health.python3.version}`
        : '无 python3 · 纯 Node PNG 兜底已就绪';

      statusList.append(pluginPill, pyPill);
      card.appendChild(statusList);

      if (!connected) {
        const callout = document.createElement('div');
        callout.className = 'lca-callout is-warn';
        callout.textContent =
          '首次安装需启用一次内建 Server Plugin（按下方选择你的运行环境，在 SillyTavern 根目录执行一行命令并重启酒馆，此后日常只需正常启动酒馆，零额外后台进程）：';
        card.appendChild(callout);

        // Step-by-step error diagnosis card
        const diag = classifyHealthError(healthError);
        const diagBox = document.createElement('div');
        diagBox.className = `lca-callout ${diag.tone}`;
        diagBox.style.marginTop = '8px';
        const diagHead = document.createElement('div');
        diagHead.style.fontWeight = '600';
        diagHead.style.marginBottom = '4px';
        diagHead.textContent = `状态诊断：${diag.title}`;
        diagBox.appendChild(diagHead);
        for (const s of diag.steps) {
          const line = document.createElement('div');
          line.style.fontSize = '12px';
          line.style.lineHeight = '1.5';
          line.textContent = s;
          diagBox.appendChild(line);
        }
        if (healthError) {
          const errNote = document.createElement('div');
          errNote.className = 'lca-muted';
          errNote.style.marginTop = '4px';
          errNote.style.fontSize = '11.5px';
          errNote.textContent = `原始探测信息：${healthError}`;
          diagBox.appendChild(errNote);
        }
        card.appendChild(diagBox);

        // 4-environment switcher tabs (Termux / Windows PowerShell / Linux-macOS / Docker)
        const envTabRow = document.createElement('div');
        envTabRow.className = 'lca-row';
        envTabRow.style.gap = '6px';
        envTabRow.style.marginTop = '10px';
        envTabRow.style.flexWrap = 'wrap';
        for (const env of ENABLE_ENV_COMMANDS) {
          const tabBtn = document.createElement('button');
          tabBtn.type = 'button';
          tabBtn.className = `lca-btn is-sm ${activeEnvId === env.id ? 'is-primary' : ''}`;
          tabBtn.setAttribute('data-env-tab', env.id);
          tabBtn.textContent = env.label;
          tabBtn.addEventListener('click', () => {
            activeEnvId = env.id;
            render();
          });
          envTabRow.appendChild(tabBtn);
        }
        card.appendChild(envTabRow);

        const activeEnv = ENABLE_ENV_COMMANDS.find((e) => e.id === activeEnvId) || ENABLE_ENV_COMMANDS[0];
        const codeBox = document.createElement('pre');
        codeBox.className = 'lca-code-box';
        codeBox.style.marginTop = '8px';
        codeBox.textContent = activeEnv.command;
        card.appendChild(codeBox);

        const envTip = document.createElement('div');
        envTip.className = 'lca-muted';
        envTip.style.fontSize = '12px';
        envTip.style.marginBottom = '8px';
        envTip.textContent = activeEnv.tip;
        card.appendChild(envTip);

        const copyRow = document.createElement('div');
        copyRow.className = 'lca-row';
        copyRow.style.flexWrap = 'wrap';

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'lca-btn is-sm';
        copyBtn.textContent = '复制一键命令';
        copyBtn.addEventListener('click', () => copyCommandText(activeEnv.command, copyBtn, '复制一键命令'));

        const copyCheckBtn = document.createElement('button');
        copyCheckBtn.type = 'button';
        copyCheckBtn.className = 'lca-btn is-sm';
        copyCheckBtn.textContent = '复制 --check 自检命令';
        copyCheckBtn.addEventListener('click', () => copyCommandText(activeEnv.checkCommand, copyCheckBtn, '复制 --check 自检命令'));

        const recheckBtn = document.createElement('button');
        recheckBtn.type = 'button';
        recheckBtn.className = 'lca-btn is-sm is-primary';
        recheckBtn.disabled = checking;
        recheckBtn.textContent = checking ? '检测中...' : '重新检测';
        recheckBtn.addEventListener('click', async () => {
          checking = true;
          render();
          await onRecheckHealth();
          checking = false;
          if (!destroyed) render();
        });

        const diagBtn = document.createElement('button');
        diagBtn.type = 'button';
        diagBtn.className = 'lca-btn is-sm';
        diagBtn.textContent = '复制排错报告';
        diagBtn.addEventListener('click', async () => {
          const ok = await onCopyDiagnostics?.();
          if (destroyed) return;
          diagBtn.textContent = ok ? '已复制报告' : '复制失败';
          setTimeout(() => { if (!destroyed) diagBtn.textContent = '复制排错报告'; }, 1500);
        });

        copyRow.append(copyBtn, copyCheckBtn, recheckBtn, diagBtn);
        card.appendChild(copyRow);
      } else {
        const okBox = document.createElement('div');
        okBox.className = 'lca-callout is-info';
        okBox.textContent = `后端已按当前酒馆账号（${health.userHandle}）隔离运行，Node ${health.nodeVersion}，内置纯 Node.js PNG 拆包回写兜底（Termux 无需强制安装 python3）。`;
        card.appendChild(okBox);
      }

      const footer = document.createElement('div');
      footer.className = 'lca-row';
      footer.style.justifyContent = 'flex-end';
      footer.style.marginTop = '14px';
      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'lca-btn is-primary';
      nextBtn.textContent = '下一步：拉取官方 TW';
      nextBtn.addEventListener('click', () => {
        step = 2;
        render();
      });
      footer.appendChild(nextBtn);
      card.appendChild(footer);
    } else if (step === 2) {
      const tw = health?.twWorkspace || {};
      const twInstalled = Boolean(tw.installed);
      const connected = Boolean(health?.ok);
      const checklistEnabled = Boolean(getSettings().enableBuiltinChecklist);

      const title = document.createElement('div');
      title.className = 'lca-card-title';
      const titleText = document.createElement('span');
      titleText.textContent = '第 2 / 3 步 · 官方 TavernWeave 工作区';
      const titleBadge = document.createElement('span');
      titleBadge.className = `lca-pill ${twInstalled ? 'is-ok' : 'is-warn'}`;
      titleBadge.textContent = twInstalled
        ? `已就绪${tw.frontDoorVersion ? ` v${tw.frontDoorVersion}` : ''}`
        : '待拉取';
      title.append(titleText, titleBadge);
      card.appendChild(title);

      const desc = document.createElement('p');
      desc.className = 'lca-muted';
      desc.textContent =
        '直连官方 TavernWeave（LiarMTTT/TavernWeave，PolyForm Noncommercial License 1.0.0）仓库在线拉取规则库与技能：无需安装 git 或 tar，绝不覆盖你的角色卡源码。';
      card.appendChild(desc);

      const updateNotice = document.createElement('div');
      updateNotice.className = 'lca-callout is-info';
      updateNotice.innerHTML = [
        '<b>规则库更新方式说明：</b>',
        '<br>• <b>直接拉取更新（默认，免费 · 0 Token）</b>：直连官方归档解包并自动校验（失败自动回滚）。',
        '<br>• <b>Agent 智能迁移更新（大版本改版用，会消耗已配置 API 的 Token）</b>：先隔离暂存，再发起独立迁移会话协助合并。',
      ].join('');
      card.appendChild(updateNotice);

      if (twPullMsg) {
        const msgEl = document.createElement('div');
        msgEl.className = `lca-callout ${twPullErr ? 'is-danger' : 'is-info'}`;
        msgEl.textContent = twPullMsg;
        card.appendChild(msgEl);
      }

      const pullRow = document.createElement('div');
      pullRow.className = 'lca-row';
      pullRow.style.marginTop = '10px';
      pullRow.style.flexWrap = 'wrap';

      const pullBtn = document.createElement('button');
      pullBtn.type = 'button';
      pullBtn.className = 'lca-btn is-sm is-primary';
      pullBtn.disabled = !connected || pullingTw || !apiClient?.pullTw;
      pullBtn.textContent = pullingTw
        ? '正在直连 GitHub 拉取并纯 JS 异步解包...'
        : (twInstalled ? '重新拉取官方 TW（0 Token）' : '一键拉取官方 TW 工作区（0 Token）');
      pullBtn.addEventListener('click', async () => {
        if (!apiClient?.pullTw || destroyed) return;
        pullingTw = true;
        twPullMsg = '';
        twPullErr = false;
        activePullCtrl = new AbortController();
        render();
        try {
          const res = await apiClient.pullTw(activePullCtrl.signal);
          if (destroyed) return;
          twPullMsg = `官方 TW 拉取成功！已解包 ${res.extractedCount} 个文件（${res.status?.skillCount || 0} 个技能${res.version ? `，版本 v${res.version}` : ''}）。`;
          twPullErr = false;
          await onRecheckHealth?.();
        } catch (err) {
          if (destroyed || err?.name === 'AbortError') return;
          twPullMsg = `拉取失败：${err?.message || err}（也可先启用内置轻量 CCV3 写卡清单兜底，稍后在设置「TavernWeave 写卡规则库」重试）`;
          twPullErr = true;
        } finally {
          activePullCtrl = null;
          pullingTw = false;
          if (!destroyed) render();
        }
      });
      pullRow.appendChild(pullBtn);

      if (twPullErr && !twInstalled) {
        const fallbackBtn = document.createElement('button');
        fallbackBtn.type = 'button';
        fallbackBtn.className = 'lca-btn is-sm';
        fallbackBtn.disabled = checklistEnabled;
        fallbackBtn.textContent = checklistEnabled ? '已开启内置 CCV3 兜底清单' : '一键开启内置轻量 CCV3 兜底清单';
        fallbackBtn.addEventListener('click', () => {
          updateSettings({ enableBuiltinChecklist: true });
          twPullMsg = '已开启 100% 原创内置轻量 CCV3 写卡兜底清单；日后拉取官方 TavernWeave 后会自动退让。';
          twPullErr = false;
          render();
        });
        pullRow.appendChild(fallbackBtn);
      }

      card.appendChild(pullRow);

      const footer = document.createElement('div');
      footer.className = 'lca-row';
      footer.style.justifyContent = 'space-between';
      footer.style.marginTop = '14px';

      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'lca-btn';
      prevBtn.textContent = '上一步';
      prevBtn.addEventListener('click', () => {
        step = 1;
        render();
      });

      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'lca-btn is-primary';
      nextBtn.textContent = twInstalled ? '下一步：API 与预设提醒' : '先跳过，下一步';
      nextBtn.addEventListener('click', () => {
        step = 3;
        render();
      });

      footer.append(prevBtn, nextBtn);
      card.appendChild(footer);
    } else {
      const settings = getSettings();
      const mainApi = getMainApi();
      const stChannelUnsupported = Boolean(mainApi && mainApi !== 'openai');

      const title = document.createElement('div');
      title.className = 'lca-card-title';
      title.innerHTML = '<span>第 3 / 3 步 · API 与预设破限指引</span><span class="lca-pill is-accent">最后一步</span>';
      card.appendChild(title);

      if (stChannelUnsupported) {
        const apiAlert = document.createElement('div');
        apiAlert.className = 'lca-callout is-danger';
        apiAlert.style.marginBottom = '8px';
        const apiAlertText = document.createElement('div');
        apiAlertText.style.marginBottom = '6px';
        apiAlertText.textContent = `检测到当前酒馆主 API 为 "${mainApi}"（非 Chat Completion / openai）。跟随酒馆当前 API 模式仅支持 Chat Completion，建议直接选择酒馆「插头」已保存的 Chat Completion 连接配置，或切换至自定义独立 API。`;
        const switchCustomBtn = document.createElement('button');
        switchCustomBtn.type = 'button';
        switchCustomBtn.className = 'lca-btn is-sm is-primary';
        switchCustomBtn.textContent = '一键切换自定义 API 并前往配置';
        switchCustomBtn.addEventListener('click', () => {
          updateSettings({ channel: CHANNEL_MODES.CUSTOM, onboardingCompleted: true });
          onOpenSettings?.('api');
        });
        apiAlert.append(apiAlertText, switchCustomBtn);
        card.appendChild(apiAlert);
      }

      const warnBox = document.createElement('div');
      warnBox.className = 'lca-callout is-warn';
      warnBox.innerHTML =
        '<b>醒目提醒：</b>如果你启用了酒馆预设，<b>请在插件「设置面板」内只勾选「破限」相关条目，不要勾选写作 / 角色扮演（RP）类条目</b>。本插件不走酒馆主聊天，无需切换酒馆预设，也绝不会污染当前聊天记录。';
      card.appendChild(warnBox);

      const channelWrap = document.createElement('div');
      channelWrap.className = 'lca-field';
      channelWrap.innerHTML = '<label>默认推理模式（3 种模式可随时在顶栏或设置切换）</label>';

      const isCustomSel = settings.channel === CHANNEL_MODES.CUSTOM;
      const isStProfileSel = settings.channel === CHANNEL_MODES.ST_PROFILE;
      const isFollowStSel = !isCustomSel && !isStProfileSel;

      const stOpt = document.createElement('label');
      stOpt.className = 'lca-check-item';
      stOpt.innerHTML = `
        <input type="radio" name="lca_onboard_channel" value="${CHANNEL_MODES.ST}" ${isFollowStSel ? 'checked' : ''} />
        <div class="lca-check-meta">
          <div class="lca-check-title">跟随酒馆当前 API${stChannelUnsupported ? `（当前 ${mainApi} 不兼容）` : '（推荐，默认 · 穿透拦截插件）'}</div>
          <div class="lca-check-preview">${stChannelUnsupported ? '需先将酒馆主 API 切至 Chat Completion (openai)，否则请选择下方自定义独立 API' : '复用酒馆当前来源与模型 · 天然穿透双马尾等请求拦截插件 · 免配置、不碰主聊天'}</div>
        </div>
      `;

      const stProfileOpt = document.createElement('label');
      stProfileOpt.className = 'lca-check-item';
      stProfileOpt.style.marginTop = '6px';
      stProfileOpt.innerHTML = `
        <input type="radio" name="lca_onboard_channel" value="${CHANNEL_MODES.ST_PROFILE}" ${isStProfileSel ? 'checked' : ''} />
        <div class="lca-check-meta">
          <div class="lca-check-title">酒馆穿透方案（读取酒馆「插头」已保存连接配置 · 穿透拦截插件）</div>
          <div class="lca-check-preview">直接拉取你在酒馆顶栏「插头 → 连接配置」保存的方案，穿透双马尾等拦截插件、复用对应 Key 且不改酒馆全局设置（在「设置 → API 与模型方案」点选，未选前自动跟随酒馆）</div>
        </div>
      `;

      const customOpt = document.createElement('label');
      customOpt.className = 'lca-check-item';
      customOpt.style.marginTop = '6px';
      customOpt.innerHTML = `
        <input type="radio" name="lca_onboard_channel" value="${CHANNEL_MODES.CUSTOM}" ${isCustomSel ? 'checked' : ''} />
        <div class="lca-check-meta">
          <div class="lca-check-title">自定义独立 API（独立 Key · 不穿透拦截插件）</div>
          <div class="lca-check-preview">独立配置 Base URL + 浏览器本地 Key（服务端零落盘）；不穿透双马尾等拦截插件，已勾选的静态预设破限条目仍生效</div>
        </div>
      `;

      const onChannelChange = (e) => {
        if (e.target.checked) {
          updateSettings({ channel: e.target.value });
        }
      };
      stOpt.querySelector('input').addEventListener('change', onChannelChange);
      stProfileOpt.querySelector('input').addEventListener('change', onChannelChange);
      customOpt.querySelector('input').addEventListener('change', onChannelChange);

      channelWrap.append(stOpt, stProfileOpt, customOpt);
      card.appendChild(channelWrap);

      const footer = document.createElement('div');
      footer.className = 'lca-row';
      footer.style.justifyContent = 'space-between';
      footer.style.marginTop = '14px';

      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'lca-btn';
      prevBtn.textContent = '上一步';
      prevBtn.addEventListener('click', () => {
        step = 2;
        render();
      });

      const rightBtns = document.createElement('div');
      rightBtns.className = 'lca-row';

      const settingsBtn = document.createElement('button');
      settingsBtn.type = 'button';
      settingsBtn.className = 'lca-btn';
      settingsBtn.textContent = '先去设置勾选破限';
      settingsBtn.addEventListener('click', () => {
        updateSettings({ onboardingCompleted: true });
        onOpenSettings();
      });

      const doneBtn = document.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = 'lca-btn is-primary';
      doneBtn.textContent = '进入写卡首页';
      doneBtn.addEventListener('click', () => {
        updateSettings({ onboardingCompleted: true });
        onFinishOnboarding();
      });

      rightBtns.append(settingsBtn, doneBtn);
      footer.append(prevBtn, rightBtns);
      card.appendChild(footer);
    }

    scroll.appendChild(card);
    container.appendChild(scroll);
  }

  render();

  return {
    updateHealth(nextHealth, nextError) {
      if (destroyed) return;
      health = nextHealth;
      healthError = nextError;
      render();
    },
    destroy() {
      destroyed = true;
      activePullCtrl?.abort('VIEW_UNMOUNTED');
      activePullCtrl = null;
      container.innerHTML = '';
    },
  };
}
