# NEXT · 项目续接记录

> 本文件为「本地Agent写卡器（`local-card-agent`）」的唯一进度与续接指针。
> 每次开启新会话或切换工作区时，先读取本文件与 `项目计划书.md`，已拍板设计直接沿用，勿重复讨论。

---

## 1. 当前状态

- **项目名称 / 插件 ID**：本地Agent写卡器 / `local-card-agent`
- **项目根目录**：`/root/workspace/基于TW的酒馆内Agent写卡插件/`
- **开源协议**：**PolyForm Noncommercial License 1.0.0**（与官方 TW 同款标准非商开源许可；本地 Git 管理，已配置 `.gitignore` 严格隔离 `.dsh-go/` 与用户敏感文件）
- **当前阶段**：`项目计划书.md` 已收敛终极定稿至 **v3.1**，准备直接进入 **Phase 0 实机接口与兼容态摸底**（尚未编写业务代码）
- **权威文档**：`项目计划书.md`
- **只读参考工作区**：仅只读参考 `/root/workspace/TW写卡/`（严禁修改原文件；彻底放弃 `墨月写卡`、DSH Go、`pi`、无头 AGY 外部主机适配）

---

## 2. 已拍板的全部核心架构（v3.1 最终基线）

1. **单一纯净路线（放弃 DSH Go，全平台通吃）**：
   - 聚焦 **「ST 1.19+ 原生 UI 扩展 + ST `Server Plugin` 自研轻量 Agent 引擎」**；
   - 主打 **Mobile-First 手机端优先**（Termux 只需启动酒馆，零额外后台程序），同时天然通吃 **云酒馆（含多用户账号隔离）** 与电脑/平板浏览器。
2. **单插件 0 状态轻装安装 + 官方 TW 零 git 拉取**：
   - 仓库零内嵌 TW 原文件、零重型依赖；ST 扩展安装 + Termux/服务器一行命令启用 `Server Plugin` 后，日常只启酒馆即可；
   - 首次引导由 Node.js 原生直连 GitHub 拉取官方 `LiarMTTT/TavernWeave` 归档并精简提取（不强依赖 `git` 命令行）。
3. **单一兼容态主管道 + 统一纯文本工具协议（取消模式 A/B 分裂）**：
   - **绝不调用酒馆主聊天 `Generate()`**，架构级杜绝空白楼层泄漏与 `saveChat()` 污染；
   - 统一以兼容态通道为主：默认走浏览器 `window.fetch('/api/backends/chat-completions/generate')` 复用酒馆同款 API，同时兼容「只用静态预设」与「已装多项破限/注入插件（含 `extensionPrompts` 与双马尾等 `window.fetch` 拦截脚本，不用时用户自行关闭）」；切自定义独立 API 时沿用完全同一套消息拼装与工具协议；
   - 全链路统一采用**防碰撞纯文本标签工具协议**（不占 `body.tools`/JSON 壳，正文原样块免转义冲突，同时通吃不支持 Function Calling 的各类中转反代），每步状态由后端即时持久化。
4. **主模型 + 辅助/子代理（Sub-agent）多模型路由**：
   - 主模型可选 **默认复用酒馆同款** 或 **自定义独立 API**（独立 Key 仅存于按用户隔离的后端 `secrets.json`，绝不随卡导出）；
   - 辅助/子代理模型三选一：**① 默认跟随主模型** / **② 固定指定单个辅助模型** / **③ 提供辅助模型列表（含特长备注）交由主模型自主派发**；硬限单层嵌套（深度 1）、步数上限与随时 `AbortController` 熔断。
5. **云酒馆级安全沙箱工具集**：
   - **严禁开放无限制通用 Shell**；仅暴露限定在当前用户（`req.user.directories`）工作区内的白名单文件工具、参数化 `execFile` 调用 `tw_card.py`、只读前端体检与受控子代理工具。
6. **交互、预设方案 C、卡库原地热回写与 TW 双轨更新**：
   - 复刻 AGY 美术，全形态入口（悬浮球/顶栏/扩展菜单）与窗口形态（全屏/抽屉/浮窗）自由切换，`visualViewport` 软键盘抬升，纯对话 ↔ IDE 双视图，复用 `SillyTavern.libs`；
   - **方案 C 预设**：零依赖起手 + 可选极简免维护空白壳（砍掉预设编译器与冗余开关）；
   - 默认工作区全自动 + 回写酒馆前强确认（改动汇总卡片 + 红绿 Diff + 自动检查点）；外部卡先导酒馆再入库、原地热回写零副本、同步冲突温和三选一；
   - 冲突插件温和提醒绝不代关；原创内建前端体检；TW 直连双轨更新（直接拉取 0 Token / Agent 智能更新醒目提示消耗 Token）。

---

## 3. Phase 0 实机摸底清单（开工前必做）

- [ ] **实机核实 1（服务端底座）**：在目标 ST 1.19+（Termux / 云酒馆）验证 `enableServerPlugins: true`、`/api/plugins/local-card-agent/` 同源挂载、多用户 `req.user.directories` 读取及 `python3` 可用性。
- [ ] **实机核实 2（兼容态管道实测）**：验证前端带 `getRequestHeaders()` 直发 `window.fetch('/api/backends/chat-completions/generate')`（校验 `main_api === 'openai'`）在纯静态预设及开启双马尾等 `window.fetch` 破限插件、`extensionPrompts` 下的真实配合/放行条件，确认 100% 零主聊天副作用。
- [ ] **实机核实 3（原地热回写 API）**：核实 ST 1.19 原地更新已有角色卡字段、绑定世界书 JSON 与卡内局部正则且不产生重复副本的准确接口。
- [ ] **实机核实 4（官方 TW 归档）**：确认 GitHub `LiarMTTT/TavernWeave` 最新归档目录结构、精简提取清单与 `check-client.mjs` 校验入口。

---

## 4. 下一步行动（Next Action）

1. 开展 **Phase 0 实机摸底**，逐项验证第 3 节 4 项事实；
2. 产出《首版技术接口契约》并更新本文件；
3. 进入 Phase 1（0 状态前端壳 + `Server Plugin` 兼容态自研引擎闭环编码）。
