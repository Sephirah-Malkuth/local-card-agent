# NEXT · 项目续接记录

> 本文件为「本地Agent写卡器（`local-card-agent`）」的唯一进度与续接指针。
> **新会话开机必读**：先完整阅读本文件与 `项目计划书.md`（v3.1）。所有已拍板架构直接沿用，勿重复讨论、勿擅自推翻或加戏。

---

## 1. 当前状态与仓库信息

- **项目名称 / 插件 ID**：本地Agent写卡器 / `local-card-agent`
- **项目根目录**：`/root/workspace/基于TW的酒馆内Agent写卡插件/`
- **开源协议**：**PolyForm Noncommercial License 1.0.0**（与官方 `LiarMTTT/TavernWeave` 同款标准非商业开源许可）
- **本地 Git 状态**：已初始化在 `main` 分支（含 `.gitignore`，尚未绑定远程仓库）；**严禁擅自 `git push`，等待用户后续提供远程仓库地址再推送**。
- **当前阶段**：`项目计划书.md`（**v3.1**）已终极定稿，尚未编写任何业务代码；下一步直接进入 **Phase 0 实机接口与兼容态摸底**。
- **只读参考工作区**：仅只读参考 `/root/workspace/TW写卡/`（**严禁修改原工作区任何文件**）。

---

## 2. 已拍板的全部核心架构（v3.1 最终基线）

1. **单一纯净路线（放弃 DSH Go / `pi` / 无头 AGY，全平台通吃）**：
   - 聚焦 **「ST 1.19+ 原生 UI 扩展 + ST `Server Plugin` 自研轻量 Agent 引擎」**；
   - 主打 **Mobile-First 手机端优先**（Termux 只需启动酒馆，零额外后台程序），同时天然通吃 **云酒馆（含多用户账号 `req.user.directories` 隔离）** 与电脑/平板浏览器。
2. **单插件 0 状态轻装安装 + 官方 TW 零 `git` 拉取**：
   - 仓库零内嵌 TW 原文件、零重型第三方依赖；ST 扩展安装 + Termux/服务器一行命令启用 `Server Plugin`（开启 `config.yaml` 中 `enableServerPlugins: true`）后，日常只启酒馆即可；
   - 首次引导由 Node.js 原生直连 GitHub 拉取官方 `LiarMTTT/TavernWeave` 归档并精简提取（只留 `.agents/skills/`、`AGENTS.md`、`tw_card.py` 等必需文件，不强依赖 `git` 命令行）。
3. **单一兼容态主管道 + 统一纯文本工具协议（无模式 A/B 分裂）**：
   - **绝不调用酒馆主聊天 `Generate()`**，绝不碰 `context.chat` 与 `saveChat()`（架构级 100% 零楼层污染）；
   - **默认复用酒馆同款 API**：经浏览器 `window.fetch('/api/backends/chat-completions/generate')` 发出，同时兼容「只用静态预设」与「已装多项破限/注入插件（含 `extensionPrompts` 与双马尾等 `window.fetch` 拦截脚本，不想用某插件用户自行关闭）」；
   - **可选自定义独立 API / 子代理模型**：沿用完全同一套消息拼装与工具协议，经 `Server Plugin` 安全直连；
   - **全链路统一「防碰撞纯文本标签工具协议」**：不占用 `body.tools` 与 `response_format`，采用防碰撞外层定界符 + 原始非转义正文块（写 HTML/JS/EJS 卡前端免转义报错），偶发格式残缺自动反馈纠错（最多 2 次），每步状态由后端即时持久化支持切屏续接。
4. **主模型 + 辅助/子代理（Sub-agent）多模型路由**：
   - 主模型可选 **默认复用酒馆同款** 或 **自定义独立 API（多套配置）**；独立 Key 仅存于按用户隔离的后端 `secrets.json`，前端仅显示掩码，绝不随卡导出或打日志；
   - 辅助/子代理模型三选一：**① 默认跟随主模型** / **② 固定指定单个辅助模型** / **③ 提供辅助模型列表（含特长备注）交由主模型调 `spawn_subagent(task, model_id)` 自主派发**；硬限单层嵌套（深度 1）、默认步数上限与随时 `AbortController` 熔断。
5. **云酒馆级安全沙箱工具集**：
   - 仅暴露限定在当前登录用户（`req.user.directories`）专属工作区内的白名单文件工具（严格防 `../` 越权，TW 技能只读，仅 `cards/<卡ID>/` 可写）、参数化 `execFile` 调用 `tw_card.py`、只读前端体检与受控子代理工具。
6. **交互、预设方案 C、卡库原地热回写与 TW 双轨更新**：
   - 视觉直接复刻 AGY 美术（仅换本项目名与图标）；入口（悬浮球/顶栏/扩展菜单）与窗口形态（全屏/抽屉/浮窗）全量支持、用户自选；基于 `visualViewport` 实现手机软键盘弹出时输入框同步抬升；纯对话 ↔ IDE 双视图，复用 `SillyTavern.libs`；
   - **方案 C 预设**：零依赖起手 + 可选极简免维护空白壳（`[TW-Agent] 极简写卡壳`，加固定前缀防 ST 同名自动切预设；彻底砍掉预设编译器与冗余小眼睛开关）；
   - 默认**工作区全自动放行 + 酒馆回写前强确认**（改动汇总卡片 + 红绿 Diff + 自动检查点，可选严格模式）；外部卡强制先导酒馆再入库、原地热回写零副本、同步冲突温和三选一（无冲突直接写/新建）；
   - 冲突插件仅温和提醒绝不代关；内建前端体检纯原创只读实现；TW 直连双轨更新（直接拉取 0 Token / Agent 智能更新醒目提示消耗 Token）。

---

## 3. 新会话防踩坑红线（新窗口模型必读！）

> ⚠️ 以下均为前期调研踩出的硬结论，**开发时严禁违背或自作主张“优化”回老路**：

1. **严禁碰 `.dsh-go/`**：目录下 `.dsh-go/uploads/` 是前期做破限兼容调研时用户上传的第三方样本，已被 `.gitignore` 严格忽略；**绝不可提交进 Git，绝不可复制其中任何代码**。
2. **严禁擅自拆回“模式 A/B”或把自定义 API 改用原生 `body.tools`**：全链路统一使用**防碰撞纯文本工具协议**，原因有二——① 避免与双马尾等重型破限插件的伪装 `tools` / JSON 流式壳撞车；② 兼容酒馆圈大量不支持 Function Calling 的中转反代。
3. **发 `/api/backends/chat-completions/generate` 时严禁加 `dryRun: true` 或 `type: 'quiet'`**：实战验证经典破限插件会明确跳过 `dryRun` 与 `quiet`；同时必须携带 `SillyTavern.getContext().getRequestHeaders()`（CSRF 鉴权）并前置检测 `main_api === 'openai'`。
4. **严禁调用 ST 主聊天 `Generate()`**：否则不仅容易泄漏空白楼层、污染 `saveChat()`，还会把酒馆内存里的旧版 v1 角色卡和主聊天几十楼 RP 记录塞进上下文，与磁盘上刚改完的 v2 源码打架。
5. **严禁给 Agent 开放无限制 `bash` / 通用 Shell 工具**：本项目面向云酒馆/多用户场景，只允许白名单沙箱文件工具 + `execFile` 参数化执行 `tw_card.py`。
6. **严禁内嵌 TW 原文件与复制墨月写卡（AFPL v9）**：本仓库只放原创插件代码；TW 必须由用户在运行时直连官方 `LiarMTTT/TavernWeave` 拉取。

---

## 4. Phase 0 实机摸底清单（下一阶段立即执行）

- [ ] **实机核实 1（服务端底座）**：在目标 ST 1.19+（Termux / 云酒馆）验证 `enableServerPlugins: true`、`/api/plugins/local-card-agent/` 同源挂载、多用户 `req.user.directories` 读取及 `python3` 可用性。
- [ ] **实机核实 2（兼容态管道实测）**：验证前端带 `getRequestHeaders()` 直发 `window.fetch('/api/backends/chat-completions/generate')`（校验 `main_api === 'openai'`、不带 `dryRun`/`quiet`）在纯静态预设及开启双马尾等 `window.fetch` 破限插件、`extensionPrompts` 下的真实配合/放行条件，确认 100% 零主聊天副作用。
- [ ] **实机核实 3（原地热回写 API）**：核实 ST 1.19 原地更新已有角色卡字段、绑定世界书 JSON 与卡内局部正则且不产生重复副本的准确接口。
- [ ] **实机核实 4（官方 TW 归档）**：确认 GitHub `LiarMTTT/TavernWeave` 最新归档目录结构、精简提取清单与 `check-client.mjs` 校验入口。

---

## 5. 新窗口一键续接指令（可直接复制发给新会话）

开启纯净新会话并打开工作区 `/root/workspace/基于TW的酒馆内Agent写卡插件/` 后，直接发送：

> 继续「本地Agent写卡器（`local-card-agent`）」。请先完整阅读 `NEXT.md` 与 `项目计划书.md`（v3.1），严格遵守其中的全部已拍板架构与防踩坑红线（勿重复讨论已定方案）。我们现在正式进入 **Phase 0 实机接口与兼容态摸底**，请先列出你的 Phase 0 核验计划并与我确认当前测试环境信息。
