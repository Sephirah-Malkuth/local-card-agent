import { CHANNEL_MODES } from '../shared/constants.js';
import { getSettings, updateSettings } from './storage.js';

const ENABLE_ONE_LINER =
  `f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"`;

/**
 * 0-State 3-Step Onboarding Flow:
 * Step 1: Environment & Server Plugin check (with 1-line dual-path enable script)
 * Step 2: Official TW workspace pure-JS async .tar.gz pull + non-commercial attribution & dual-track notice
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
  let destroyed = false;
  let activePullCtrl = null;

  async function copyEnableCommand(btn) {
    try {
      await navigator.clipboard.writeText(ENABLE_ONE_LINER);
      if (destroyed) return;
      btn.textContent = '已复制';
      setTimeout(() => { if (!destroyed) btn.textContent = '复制一键命令'; }, 1500);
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
      title.innerHTML = `<span>第 1 / 3 步 · 环境与后端连接自检</span><span class="lca-pill ${connected ? 'is-ok' : 'is-danger'}">${connected ? '后端已连通' : '待启用后端'}</span>`;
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
          '首次安装需启用一次内建 Server Plugin（在 SillyTavern 根目录执行下方一行命令并重启酒馆，之后只需正常启动酒馆，无需任何额外后台进程）：';
        card.appendChild(callout);

        if (healthError) {
          const errNote = document.createElement('div');
          errNote.className = 'lca-muted';
          errNote.textContent = `当前探测信息：${healthError}`;
          card.appendChild(errNote);
        }

        const codeBox = document.createElement('pre');
        codeBox.className = 'lca-code-box';
        codeBox.textContent = ENABLE_ONE_LINER;
        card.appendChild(codeBox);

        const copyRow = document.createElement('div');
        copyRow.className = 'lca-row';
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'lca-btn is-sm';
        copyBtn.textContent = '复制一键命令';
        copyBtn.addEventListener('click', () => copyEnableCommand(copyBtn));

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

        copyRow.append(copyBtn, recheckBtn, diagBtn);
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
        '遵循纯血 TavernWeave（LiarMTTT/TavernWeave，PolyForm Noncommercial License 1.0.0）路线：仓库零内嵌原文件，点击下方按钮直连 GitHub 官方归档纯 JS 异步解包（零 git/tar 依赖，绝不覆盖你的卡源码）。';
      card.appendChild(desc);

      const updateNotice = document.createElement('div');
      updateNotice.className = 'lca-callout is-info';
      updateNotice.innerHTML = [
        '<b>TW 直连双轨更新说明：</b>',
        '<br>• <b>直接拉取更新（默认，0 Token）</b>：直连官方归档纯 JS 异步解包并跑自检（失败自动回滚）。',
        '<br>• <b>Agent 智能更新（大版本迁移用，会消耗已配置 API 的 Token）</b>：隔离暂存后发起一次性独立迁移会话。',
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
          twPullMsg = `拉取失败：${err?.message || err}（也可先跳过，稍后在设置「TW 官方工作区与双轨更新」重试）`;
          twPullErr = true;
        } finally {
          activePullCtrl = null;
          pullingTw = false;
          if (!destroyed) render();
        }
      });
      pullRow.appendChild(pullBtn);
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

      const title = document.createElement('div');
      title.className = 'lca-card-title';
      title.innerHTML = '<span>第 3 / 3 步 · API 与预设破限指引</span><span class="lca-pill is-accent">最后一步</span>';
      card.appendChild(title);

      const warnBox = document.createElement('div');
      warnBox.className = 'lca-callout is-warn';
      warnBox.innerHTML =
        '<b>醒目提醒：</b>如果你启用了酒馆预设，<b>请在插件「设置面板」内只勾选「破限」相关条目，不要勾选写作 / 角色扮演（RP）类条目</b>。本插件不走酒馆主聊天，无需切换酒馆预设，也绝不会污染当前聊天记录。';
      card.appendChild(warnBox);

      const channelWrap = document.createElement('div');
      channelWrap.className = 'lca-field';
      channelWrap.innerHTML = '<label>默认推理渠道</label>';

      const stOpt = document.createElement('label');
      stOpt.className = 'lca-check-item';
      stOpt.innerHTML = `
        <input type="radio" name="lca_onboard_channel" value="${CHANNEL_MODES.ST}" ${settings.channel !== CHANNEL_MODES.CUSTOM ? 'checked' : ''} />
        <div class="lca-check-meta">
          <div class="lca-check-title">复用酒馆同款 API（推荐，默认）</div>
          <div class="lca-check-preview">直接经由浏览器同源接口复用酒馆模型、反代与已装破限插件</div>
        </div>
      `;

      const customOpt = document.createElement('label');
      customOpt.className = 'lca-check-item';
      customOpt.style.marginTop = '6px';
      customOpt.innerHTML = `
        <input type="radio" name="lca_onboard_channel" value="${CHANNEL_MODES.CUSTOM}" ${settings.channel === CHANNEL_MODES.CUSTOM ? 'checked' : ''} />
        <div class="lca-check-meta">
          <div class="lca-check-title">自定义独立 API</div>
          <div class="lca-check-preview">独立配置 Base URL + Key（仅存本机浏览器 localStorage，服务端零落盘）</div>
        </div>
      `;

      const onChannelChange = (e) => {
        if (e.target.checked) {
          updateSettings({ channel: e.target.value });
        }
      };
      stOpt.querySelector('input').addEventListener('change', onChannelChange);
      customOpt.querySelector('input').addEventListener('change', onChannelChange);

      channelWrap.append(stOpt, customOpt);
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
