# NEXT · 项目续接记录

> 本文件为「本地Agent写卡器（`local-card-agent`）」的唯一进度与续接指针。
> **新会话开机必读**：先完整阅读本文件与 `项目计划书.md`（v3.5）。所有已拍板架构、推演封堵方案、隐私零上传与负载红线直接沿用，勿重复讨论、勿擅自推翻或加戏。

---

## 1. 当前状态与仓库信息

- **项目名称 / 插件 ID**：本地Agent写卡器 / `local-card-agent`
- **项目根目录**：`/root/workspace/基于TW的酒馆内Agent写卡插件/`
- **开源协议**：**PolyForm Noncommercial License 1.0.0**（与官方 `LiarMTTT/TavernWeave` 同款标准非商业开源许可）
- **本地 Git 状态**：已初始化在 `main` 分支（含 `.gitignore`，尚未绑定远程仓库）；**严禁擅自 `git push`，等待用户后续提供远程仓库地址再推送**。
- **当前阶段**：**Phase 1 编码、开发排错诊断导出补强与自动化验证已全部完成**（24/24 单测与集成测试全绿、33 个 JS/MJS 语法校验与 81 条相对导入校验通过、27 个生产文件静态红线审计通过）；**当前等待在目标 ST 1.19+ 真机实例完成 Phase 1 实机冒烟与破限穿透实测**，通过后即可进入 Phase 2。
- **只读参考工作区**：仅只读参考 `/root/workspace/TW写卡/`（**严禁修改原工作区任何文件**）。

---

## 2. 已拍板的全部核心架构（v3.5 最终基线）

1. **单一纯净路线（全平台通吃）**：
   - 聚焦 **「ST 1.19+ 原生 UI 扩展 + ST `Server Plugin` 自研轻量 Agent 引擎」**；
   - 主打 **Mobile-First 手机端优先**（Termux 只需启动酒馆，零额外后台程序），同时天然通吃 **云酒馆（含多用户 `req.user.directories` 隔离）** 与电脑/平板浏览器。
2. **单插件 0 状态轻装安装 + 极简 3 步引导 + 纯净输入栏**：
   - 仓库零内嵌 TW 原文件、零重型 npm 依赖；一键启用脚本自动双路径探测 `data/*/extensions/` 与 `public/scripts/extensions/third-party/`；
   - **首次引导仅 3 步**：① 环境与连接自检（`Server Plugin` + `python3`）→ ② 一键拉取官方 TW（纯 JS 解包 `.tar.gz`，零 `git`/`tar` 依赖，附非商署名与双轨更新费用说明）→ ③ API 与预设勾选指引（**醒目提醒：若启用了酒馆预设，请在插件设置面板内只勾选破限相关条目，勿勾选写作/RP 条目**）；
   - **配置与对话彻底分离**：API、预设破限勾选、`extensionPrompts` 勾选、子代理池、可选自配搜索入口等低频设置全放「设置面板」提前配好；**对话输入栏只留直接输入 + `@` 激活快捷功能/引用 + 发送/停止按钮**。
3. **单一兼容态主管道 + 防碰撞哨兵截停纯文本工具协议**：
   - **绝不调用酒馆主聊天 `Generate()`**，绝不碰 `context.chat` 与 `saveChat()`（架构级 100% 零楼层污染）；
   - **默认复用酒馆同款 API**：浏览器 `window.fetch('/api/backends/chat-completions/generate')`（带 `getRequestHeaders()`，不传 `dryRun`/`quiet`，校验 `main_api === 'openai'`），天然兼容只用静态预设破限与已装多项破限插件（不想用用户自己关）；切自定义 API 沿用同一套消息拼装与工具协议经 `Server Plugin` 直连；
   - **统一纯文本工具协议**：不占 `body.tools` / `response_format`，外层防碰撞定界符 + 原始非转义正文块 + **工具结束哨兵（如 `<<<LCA_WAIT_TOOL>>>`）流式命中即 `abort()` 截停防幻觉**，格式残缺最多自动纠错 2 次；每步后端落盘（切屏可续接）。
4. **主模型 + 辅助/子代理多模型统一调度**：
   - 主模型可选「复用酒馆同款」或「自定义独立 API」；**所有独立模型 API Key 与可选搜索 API Key 均基于浏览器本地存储（`localStorage`）保存，后端零落盘**（需要经 `Server Plugin` 绕过浏览器 CORS 转发时仅在当次请求内存透传、用完即弃、绝不写盘、绝不打日志，更适合云酒馆）；
   - 辅助/子代理三选一：**① 默认跟随主模型** / **② 固定单个辅助模型** / **③ 辅助模型列表（含特长备注）供主模型调 `spawn_subagent(task, model_id)` 自选**；
   - 抽象统一 LLM 调度器（酒馆同款由前端 `window.fetch` 代发回传，自定义 API 由后端直连，主/子代理任意互搭）；硬限深度 1、步数上限、并发限流（酒馆同款串行 1 / 独立 API 默认 2）与随时 `AbortController` 熔断。
5. **卡库双起点（含外部世界书合并）+ 原地热回写免 F5**：
   - 支持「外部卡先导酒馆再入库（后端直读 `req.user.directories` 存永久只读备份 + 自动合并外部绑定世界书 `worlds/<name>.json`）」与「从零新建空白卡 → 写完过检一键导入酒馆」；
   - 已有卡原地热回写零副本（同步写回角色卡与外部世界书），并**立即刷新 ST 前端角色/世界书缓存（免整页 F5）**；默认工作区全自动放行 + 回写强确认（改动汇总 + 懒加载 Diff + 滚动检查点，冲突温和三选一）。
6. **交互、可选自配搜索、严格零上传与 TW 双轨更新**：
   - 复刻 AGY 美术；全形态入口与窗口形态自选；`visualViewport` 软键盘抬升；纯对话 ↔ IDE 双视图，复用 `SillyTavern.libs`；
   - **严格联网边界**：除 ST 插件更新、TW 官方工作区更新、用户发消息的模型推理请求、以及用户主动开启并自配 `URL + API` 的可选搜索（默认关闭，不开启不挂载 `web_search` 工具）外，**严禁任何其他联网或上传行为**；
   - 内建前端体检纯原创零常驻负载；TW 直连双轨更新（直接拉取 0 Token / Agent 智能更新醒目提示消耗 Token）。
7. **存储路径锁定（方案 1A）与双导出彻底分家**：
   - **工作区存储位置固定锁死在 `<req.user.directories.root>/local-card-agent/`**，设置面板仅只读展示脱敏路径，**严禁在前端 UI 开放任意服务器路径选择**（保障云酒馆多用户隔离、Docker 持久卷安全与 Termux 文件权限稳定）；
   - **导出 1（配置迁移备份）** 与 **导出 2（开发排错诊断报告）** 彻底分家：排错诊断采用纯内存固定环形缓冲（请求 15 / 工具 15 / 异常 30），支持一键复制 Markdown 或下载 `.md`/`.json`，**强制永久脱敏（严禁含密钥、Token、URL Query、卡正文、对话正文与破限原文）**，仅记录 ST 能力矩阵、健康快照、去内容 SSE 骨架、工具错误码与异常栈（含默认关闭的 ≤500 字解析失败截断片段选项）。

---

## 3. 新会话防踩坑红线 & 推演封堵备忘（新窗口模型必读！）

> ⚠️ 以下均为前期定稿与沙盘推演揪出的硬结论，**编码时严格遵守，严禁违背或自作主张改回老路**：

### A. 架构与合规红线
1. **严禁碰 `.dsh-go/`**：仅是前期调研第三方样本，已被 `.gitignore` 排除；**绝不提交、绝不复制任何代码**。
2. **严禁拆回模式 A/B 或把自定义 API 改用原生 `body.tools`**：全链路统一防碰撞纯文本工具协议。
3. **发 `/api/backends/chat-completions/generate` 严禁带 `dryRun: true` 或 `type: 'quiet'`**：否则破限插件直接跳过；必须带 `getRequestHeaders()` 并检测 `main_api === 'openai'`。
4. **严禁调用 ST 主聊天 `Generate()`**；**严禁开放通用 Shell（`bash`）**；**严禁内嵌 TW 原文件与复制墨月写卡（AFPL v9）**；**严禁任何遥测、埋点、自动上传或未授权后台联网**；**严禁将用户 API Key 落盘到后端服务器或打印进日志**（统一存浏览器 `localStorage`，后端转发仅内存透传用完即弃）。
5. **严禁加回已砍旧需求**：无独立 Phase 0、无 DSH Go / `pi` / 无头 AGY、无附赠空白壳预设、无冲突插件勾选弹窗、**不要把预设勾选塞回对话输入栏（放设置面板）**、**严禁在前端 UI 开放任意服务器工作区路径选择**、**排错诊断导出严禁提供“含密钥”选项或自动上传**。
6. **区分两个 `NEXT.md`**：本文件是插件源码根进度指针；运行时 `cards/<卡ID>/NEXT.md` 是单卡创作进度摘要。

### B. 沙盘推演揪出的 6 项实操封堵 + 5 项负载红线
7. **ST 1.19 扩展目录双路径探测**：一键启用后端脚本必须同时探测 `data/*/extensions/local-card-agent` 与 `public/scripts/extensions/third-party/local-card-agent`。
8. **零 npm 依赖解包 TW 归档**：用 Node.js 20 原生 `fetch` + 异步 `zlib.gunzip` + 约 40 行纯 JS 标准 POSIX tar 解析器解 GitHub `.tar.gz`，不依赖 `git`、`tar` 或 `npm install`。
9. **合并外部绑定世界书 + 回写后免 F5 刷新**：入库时合并酒馆外部 `worlds/<name>.json`；回写时原地同步写回并立即触发 ST 前端刷新角色/世界书内存缓存。
10. **流式工具哨兵截停**：检测到工具调用结束哨兵（如 `<<<LCA_WAIT_TOOL>>>`）立即 `abort()` 丢弃后续幻觉文本。
11. **主/子代理统一 LLM 调度**：当子代理“跟随主模型（复用酒馆同款）”时，同样走前端 `window.fetch` 代发回传，避免后端断路。
12. **5 条手机/酒馆后端负载铁律**：
    - `Server Plugin` **全异步非阻塞**（严禁重型 `readFileSync`/`gunzipSync`/`execFileSync`，`tw_card.py` 加单卡锁与超时，文件读取分页防爆内存）；
    - 前端体检平时仅挂 `error`/`unhandledrejection`（30 条环形缓冲，零 DOM 扫描），布局/iframe 溢出检测仅在用户触发 `@前端报错` 或手动点体检时对视口 1~3 楼做单次快照；
    - 改动 Diff 默认折叠、点单文件才懒加载，单文件 >50KB / 1500 行切换上下文 ±5 行折叠视图；
    - 流式渲染 80~120ms 节流 + `morphdom` 仅更新末尾气泡；
    - 检查点滚动保留（默认单卡最多 10 个 + 1 个永久只读原卡备份）且子代理严格限流（酒馆同款串行 1 / 独立 API 默认并发 2）。

---

## 4. 下一步行动（Phase 1 实机验收 → Phase 2）

1. **Phase 1 已落地模块（自动化证据已就绪，待 ST 1.19+ 真机证据补齐）**：
   - 合规与清单：`LICENSE`（PolyForm NC 1.0.0 官方全文）、`README.md`、`manifest.json`（ST 1.19+ hooks）；
   - 共享协议：`shared/constants.js`、`shared/tool-protocol.js`（行锚定防碰撞纯文本工具协议 + 原始非转义块 + 跨分片 `<<<LCA_WAIT_TOOL>>>` 流式哨兵截停）；
   - 全异步多用户隔离后端：`server/index.js`（CJS 引导壳）、`server/bootstrap.mjs`、`server/user-workspace.mjs`、`server/session-store.mjs`、`server/sandbox-tools.mjs`、`server/llm-proxy.mjs`、`server/routes/*`；
   - 双路径自动探测脚本：`scripts/enable-server-plugin.mjs`（同时探测 `data/*/extensions/` 与 `public/scripts/extensions/third-party/`，生成免软链 CJS 垫片并备份更新 `config.yaml`，支持 `--disable`）；
   - 0 状态 AGY 前端壳与引擎：`index.js`、`style.css`、`client/st-bridge.js`（含 ST 宿主能力矩阵探针）、`client/storage.js`（非敏感偏好与浏览器 `localStorage` 密钥严格分仓）、`client/diagnostics.js`（纯内存环形缓冲 + 去内容 SSE 骨架 + 永久脱敏 7 区块 Markdown/JSON 排错报告）、`client/api-client.js`、`client/prompt-assembler.js`、`client/llm-dispatcher.js`、`client/agent-runner.js`、`client/viewport.js`、`client/entries.js`、`client/onboarding.js`（第 1 步连接失败时亦提供一键复制排错报告）、`client/settings-panel.js`（含方案 1A 只读路径展示 + 双导出分家）、`client/chat-view.js`、`client/workbench.js`；
   - 自动化测试：`tests/tool-protocol.test.mjs`、`tests/sandbox-tools.test.mjs`、`tests/server-routes.test.mjs`、`tests/enable-script.test.mjs`、`tests/client-engine.test.mjs`、`tests/diagnostics.test.mjs`（共 24 项用例全绿）。
2. **当前关卡（Phase 1 真机验收门）**：装入目标 ST 1.19+ 实例实测：
   - 双路径启用脚本挂载 `plugins/local-card-agent/index.js` 与 `GET /api/plugins/local-card-agent/health` 多用户隔离；
   - 浏览器 `window.fetch('/api/backends/chat-completions/generate')` 穿透双马尾等破限插件放行行为、`<<<LCA_WAIT_TOOL>>>` 截停、主聊天 100% 零污染；
   - 手机端软键盘 `visualViewport` 抬升、流式不卡顿与切屏续接。
3. **Phase 1 真机闭环通过后，进入 Phase 2**：
   - Node.js 原生 `fetch` + 异步 `zlib.gunzip` + 纯 JS POSIX tar 解析器直拉官方 TW 工作区；
   - 卡库双起点（已有卡入库永久备份 + 合并外部世界书 `worlds/<name>.json`；从零新建空白卡）；
   - 异步 `tw_card.py` 拆包校验 + 懒加载红绿 Diff + 滚动检查点（最多 10 个）+ 原地热回写并免 F5 刷新 ST 角色/世界书内存缓存。

---

## 5. 新窗口一键续接指令（可直接复制发给新会话）

开启纯净新会话并打开工作区 `/root/workspace/基于TW的酒馆内Agent写卡插件/` 后，直接发送：

> 继续「本地Agent写卡器（`local-card-agent`）」。请先完整阅读 `NEXT.md` 与 `项目计划书.md`（v3.5），严格遵守全部已拍板架构、防踩坑红线、零额外联网上传与负载铁律。Phase 1 代码（含方案 1A 路径锁定与永久脱敏开发排错诊断导出）与 24 项自动化测试已完成，请根据我接下来的 ST 1.19 实机测试反馈（或附上的排错诊断报告）修复兼容细节，或在实机通过后直接规划并推进 **Phase 2（TW 纯 JS 拉取 + 卡库新建/入库合并外部世界书 + 原地热回写免 F5）**。
