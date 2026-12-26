# NEXT · 项目续接记录

> 本文件为「本地Agent写卡器（`local-card-agent`）」的唯一进度与续接指针。
> **新会话开机必读**：先完整阅读本文件与 `项目计划书.md`（v3.2）。所有已拍板架构直接沿用，勿重复讨论、勿擅自推翻或加戏。

---

## 1. 当前状态与仓库信息

- **项目名称 / 插件 ID**：本地Agent写卡器 / `local-card-agent`
- **项目根目录**：`/root/workspace/基于TW的酒馆内Agent写卡插件/`
- **开源协议**：**PolyForm Noncommercial License 1.0.0**（与官方 `LiarMTTT/TavernWeave` 同款标准非商业开源许可）
- **本地 Git 状态**：已初始化在 `main` 分支（含 `.gitignore`，尚未绑定远程仓库）；**严禁擅自 `git push`，等待用户后续提供远程仓库地址再推送**。
- **当前阶段**：`项目计划书.md`（**v3.2 极简终极定稿版**）已完成全部清理定稿，尚未编写任何业务代码；**无独立 Phase 0，直接进入 Phase 1（最小可运行骨架搭建 + 顺手实测破限穿透）**。
- **只读参考工作区**：仅只读参考 `/root/workspace/TW写卡/`（**严禁修改原工作区任何文件**）。

---

## 2. 已拍板的全部核心架构（v3.2 最终基线）

1. **单一纯净路线（全平台通吃）**：
   - 聚焦 **「ST 1.19+ 原生 UI 扩展 + ST `Server Plugin` 自研轻量 Agent 引擎」**；
   - 主打 **Mobile-First 手机端优先**（Termux 只需启动酒馆，零额外后台程序），同时天然通吃 **云酒馆（含多用户 `req.user.directories` 隔离）** 与电脑/平板浏览器。
2. **单插件 0 状态轻装安装 + 极简 3 步首次引导**：
   - 仓库零内嵌 TW 原文件、零重型第三方依赖；ST 扩展安装 + Termux/服务器一行命令启用 `Server Plugin`（`enableServerPlugins: true`）后，日常只启酒馆即可；
   - **首次引导仅 3 步**：① 环境与连接自检（`Server Plugin` + `python3`）→ ② 一键直连 GitHub 拉取精简 TW 归档（无需 `git` 命令行，附非商署名与双轨更新费用说明）→ ③ API 来源与预设勾选提醒（默认复用酒馆同款；**醒目提醒：若启用了酒馆预设，只需在插件内勾选破限相关条目，不要勾选写作/RP 类条目**）。
3. **单一兼容态主管道 + 统一纯文本工具协议**：
   - **绝不调用酒馆主聊天 `Generate()`**，绝不碰 `context.chat` 与 `saveChat()`（架构级 100% 零楼层污染）；
   - **默认复用酒馆同款 API**：经浏览器 `window.fetch('/api/backends/chat-completions/generate')` 发出，天然兼容「只用静态预设破限」与「已装多项破限/注入插件（含 `extensionPrompts` 与双马尾等 `window.fetch` 拦截脚本，不用时用户自行关闭）」；切自定义独立 API / 独立子代理时沿用完全同一套消息拼装与工具协议，经 `Server Plugin` 直连；
   - **全链路统一「防碰撞纯文本标签工具协议」**：不占 `body.tools` / `response_format`，采用外层防碰撞定界符 + 原始非转义正文块（免 HTML/JS/EJS 转义报错），偶发格式残缺自动纠错（最多 2 次）；每步后端即时持久化（复用酒馆 API 切屏挂起后可点【继续】无损接续，自定义 API 后端持续跑完落盘）。
4. **主模型 + 辅助/子代理（Sub-agent）多模型路由**：
   - 主模型可选 **默认复用酒馆同款** 或 **自定义独立 API**（独立 Key 仅存于按用户隔离的后端 `secrets.json`，前端仅掩码，绝不随卡导出或打日志）；
   - 辅助/子代理模型三选一：**① 默认跟随主模型** / **② 固定指定单个辅助模型** / **③ 提供辅助模型列表（含特长备注）交由主模型调 `spawn_subagent(task, model_id)` 自主派发**；硬限单层嵌套（深度 1）、默认步数上限与随时 `AbortController` 熔断。
5. **云酒馆级安全沙箱工具集**：
   - 仅暴露限定在当前登录用户（`req.user.directories`）专属工作区内的白名单文件工具（防 `../` 越权，TW 技能只读，仅 `cards/<卡ID>/` 可写）、参数化 `execFile` 调用 `tw_card.py`、只读前端体检与受控子代理工具。
6. **交互、零附赠预设、卡库双起点与 TW 双轨更新**：
   - 复刻 AGY 美术（仅换本项目名与图标）；全形态入口（悬浮球/顶栏/扩展菜单）与窗口形态（全屏/抽屉/浮窗）用户自选；`visualViewport` 软键盘同步抬升；纯对话 ↔ IDE 双视图，复用 `SillyTavern.libs`；
   - **零附赠写卡预设**：挂重度 RP 玩卡预设也不串戏、免切预设；仅在插件内按需勾选破限条目（开场引导与面板明确提醒勿勾写作/RP 条目）；
   - 默认**工作区全自动放行 + 回写酒馆前强确认**（改动汇总卡片 + 红绿 Diff + 自动检查点，可选严格模式）；支持「外部卡先导酒馆再入库（永久原卡备份）→ 原地热回写零副本」与「从零新建空白卡 → 写完过检一键导入酒馆」双起点；同步冲突温和三选一（无冲突直接写/新建）；
   - 内建前端体检纯原创只读实现；TW 直连双轨更新（直接拉取 0 Token / Agent 智能更新醒目提示消耗 Token）。

---

## 3. 新会话防踩坑红线（新窗口模型必读！）

> ⚠️ 以下均为前期定稿硬结论，**开发时严禁违背或自作主张“加回”已砍掉的旧包袱**：

1. **严禁碰 `.dsh-go/`**：目录下 `.dsh-go/uploads/` 是前期调研时用户上传的第三方样本，已被 `.gitignore` 排除；**绝不可提交进 Git，绝不可复制其中任何代码**。
2. **严禁擅自拆回模式 A/B 或把自定义 API 改用原生 `body.tools`**：全链路统一使用**防碰撞纯文本工具协议**（防与破限插件伪装 `tools`/JSON 壳撞车 + 通吃不支持 Function Calling 的反代）。
3. **发 `/api/backends/chat-completions/generate` 时严禁加 `dryRun: true` 或 `type: 'quiet'`**：实战验证经典破限插件会跳过 `dryRun` 与 `quiet`；必须携带 `SillyTavern.getContext().getRequestHeaders()` 并前置检测 `main_api === 'openai'`。
4. **严禁调用 ST 主聊天 `Generate()`**：杜绝空白楼层泄漏、`saveChat()` 污染以及酒馆旧版 v1 角色卡与磁盘 v2 源码打架。
5. **严禁给 Agent 开放无限制 `bash` / 通用 Shell 工具**：只允许白名单沙箱文件工具 + `execFile` 参数化执行 `tw_card.py`。
6. **严禁重新加回已明确砍掉的旧需求**：不搞独立 Phase 0、不接 DSH Go / `pi` / 无头 AGY、不附赠空白壳预设、不做冲突插件勾选与发前弹窗打扰。
7. **严禁内嵌 TW 原文件与复制墨月写卡（AFPL v9）**：本仓库只放原创插件代码；TW 由用户运行时直连官方 `LiarMTTT/TavernWeave` 拉取。
8. **注意区分两个 `NEXT.md`**：本文件是插件开发源码根的进度指针；运行时每张卡目录下的 `cards/<卡ID>/NEXT.md` 是单卡创作上下文摘要，互不混淆。

---

## 4. 下一步行动（直接进入 Phase 1）

1. 先按只读参考区 `/root/workspace/TW写卡/.agents/skills/consult-tavernweave-library/references/st-guides/D5_ST扩展开发完整指南.md` 核对 ST 1.19 UI Extension 与 `Server Plugin` 入口规范；
2. 搭建 **Phase 1 最小可运行骨架**（含 `LICENSE` PolyForm NC 1.0.0、`README.md`、前端 0 状态壳、全形态入口与软键盘适配、`Server Plugin` 路由与多用户隔离沙箱工具集、兼容态主管道与防碰撞纯文本工具协议）；
3. 装入目标 ST 1.19+ 实例顺手实测：① `Server Plugin` 与多用户目录挂载；② 浏览器 `window.fetch('/api/backends/chat-completions/generate')` 穿透双马尾等破限插件的实际放行行为与 100% 零主聊天污染；
4. 跑通 Phase 1 闭环后，推进 Phase 2（TW 拉取装配 + 卡库新建/入库 + 实测原地热回写零副本）。

---

## 5. 新窗口一键续接指令（可直接复制发给新会话）

开启纯净新会话并打开工作区 `/root/workspace/基于TW的酒馆内Agent写卡插件/` 后，直接发送：

> 继续「本地Agent写卡器（`local-card-agent`）」。请先完整阅读 `NEXT.md` 与 `项目计划书.md`（v3.2），严格遵守其中的全部已拍板架构与防踩坑红线（勿重复讨论已定方案，勿加回已砍需求）。我们现在直接进入 **Phase 1（最小可运行骨架 + 兼容态自研引擎 + 纯对话闭环）**，请先查只读参考区的 `D5_ST扩展开发完整指南.md` 确认 ST 1.19 扩展与 `Server Plugin` 规范，给出目录结构方案后直接开始编码。
