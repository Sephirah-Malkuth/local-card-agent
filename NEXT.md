# NEXT · 本地Agent写卡器（`local-card-agent`）详细项目交接文档

> 本文件为「本地Agent写卡器（`local-card-agent`）」的唯一权威进度与新会话交接手册。
> **新会话开机必读**：先完整阅读本文件与 [项目计划书.md](./项目计划书.md)（v3.8）。所有已拍板架构、推演封堵方案、隐私零上传、方案 1A 存储锁定、双导出分家、AGY 风格默认首页与可折叠会话管理、设置面板二级/三级层级收纳、多方案 API/拉模型/空默认参数与负载红线直接沿用，**勿重复讨论、勿擅自推翻或加回已砍需求**。

---

## 1. 仓库与当前状态快照

- **项目名称 / 插件 ID**：本地Agent写卡器 / `local-card-agent`
- **作者**：`AnomTokyo`
- **本地工作区根目录**：`/root/workspace/基于TW的酒馆内Agent写卡插件/`
- **GitHub 公开仓库**：`https://github.com/Sephirah-Malkuth/local-card-agent`（`origin` 已绑定，`main` 分支）
- **本地推送说明（仅本地存在、已被 `.gitignore` 严格排除）**：`GIT_LOCAL.md`（含本地推送命令与单仓库令牌备忘，**严禁取消忽略或提交进 Git 仓库**）
- **开源协议**：**PolyForm Noncommercial License 1.0.0**（[LICENSE](./LICENSE) 已收录 SPDX 官方全文，与官方 `LiarMTTT/TavernWeave` 同款标准非商业开源许可）
- **只读参考工作区**：`/root/workspace/TW写卡/`（**严禁修改原工作区任何文件**）
- **当前进度（2026-12-26 最新）**：
  - **Phase 1.5（AGY 默认首页 + 可折叠会话管理 + 卡库入口 + 折叠/二级/三级菜单设置 + 多方案 API/拉模型/空默认推理参数）全部编码与自动化验证已完成**；
  - 自动化验证：`node --test tests/*.test.mjs` **32 / 32 全部通过**，全仓库 `.js`/`.mjs` `node --check` 零语法错误（新增覆盖 `POST /llm/models` 拉取与脱敏、自定义/ST 双通道留空参数零透传与 Claude 4.7+ 采样保护、会话重命名/归档/跨工作区 `scope=all`、`/workspaces` 多用户隔离、`storage.js` 多方案与 Key 零落盘红线）；
  - **ST 1.19+ 手机真机首测基础已跑通**（Android Edge 360×650 + Termux Node `v25.8.2`）：
    - `Server Plugin` 健康检查 `ok: true`、`isolationActive: true`、只读路径 `./data/default-user/local-card-agent` 正常；
    - 兼容态主管道（`channel: "st"`, `stChatCompletionSource: "custom"`）直发 `/api/backends/chat-completions/generate` 返回 HTTP 200 SSE（实测含 `delta.reasoning_content` 推理帧与正文），简单对话闭环正常、会话落盘正常、0 报错；
    - 真机环境观察：`python3.available: false`（手机 Termux 默认未装 python3，已据此在 v3.8 计划中将「无 Python3 纯 Node.js 轻量 PNG `chara`/`ccv3` 拆包回写兜底」提前并入 Phase 2 核心交付）；
  - **当前关卡 → 待用户确认后提交/推送并开展 Phase 1.5 真机验收**（含多步工具调用 + 哨兵截停 + 破限穿透 + 自定义 API 拉模型闭环），通过后进入 **Phase 2**。

---

## 2. 已拍板的全部核心架构基线（v3.8，禁止推翻）

1. **单一纯净路线（全平台通吃，Mobile-First 手机优先）**：
   - ST 1.19+ 原生 UI Extension + 全异步多用户隔离 ST `Server Plugin`；
   - 手机 Termux 只需启动酒馆，零额外后台程序；天然通吃云酒馆（`req.user.directories.root` 隔离）与电脑/平板浏览器。
2. **0 状态轻装安装 + 极简 3 步引导 + AGY 默认首页 + 纯净输入栏**：
   - 零内嵌 TW 原文件、零重型 npm 依赖、零前端构建链；
   - 双路径自动探测脚本 `scripts/enable-server-plugin.mjs` 同时探测 `data/*/extensions/` 与 `public/scripts/extensions/third-party/`，写入免软链纯 ESM 垫片（`plugins/local-card-agent/index.mjs`，兼容 ST `"type": "module"` 后端并自动清理旧版 `index.js` 垫片）并备份更新 `config.yaml`；配套防误伤一键卸载脚本 `scripts/uninstall.mjs`（三重指纹校验、符号链接保护、精确删除 `settings.json` 单一键、绝不误伤酒馆原卡/世界书/聊天/其他插件与 `config.yaml`）及前端一键擦除浏览器缓存与密钥入口；
   - 首次引导仅 3 步：① 环境与后端自检 → ② 官方 TW 工作区说明（Phase 2 接入纯 JS `.tar.gz` 拉取）→ ③ API 与预设勾选指引（**醒目提醒：若启用酒馆预设，请在设置面板内只勾选破限条目，勿勾选写作/RP 条目**）；
   - **AGY 风格默认首页 + 配置与对话彻底分离 + 设置面板层级收纳**：引导完成后**打开插件第一时间进入「首页（Home）」**（聚合**卡库**、**写卡对话**、**TW 工作区**、**设置**等模块入口，以及支持折叠/关闭/归档/重命名/删除管理的**会话管理列表**）；所有低频配置全放设置面板，设置面板采用**折叠分组 + 二级/三级菜单**（手机窄屏友好，严禁大剌剌平铺）；API 支持多方案保存/切换与一键拉取上游模型列表，可调推理参数收纳于二级/三级菜单且**默认全为空（留空不发送）**；**对话输入栏只留文本框 + `@` 快捷激活 + 发送/停止按钮**。
3. **单一兼容态主管道 + 防碰撞哨兵截停纯文本工具协议**：
   - **绝不调用酒馆主聊天 `Generate()`**，绝不碰 `context.chat` 与 `saveChat()`（架构级 100% 零楼层污染）；
   - 默认复用酒馆同款 API：浏览器直发 `window.fetch('/api/backends/chat-completions/generate')`（带 `getRequestHeaders()`，**严禁传 `dryRun: true` 或 `type: 'quiet'`**，校验 `main_api === 'openai'`），天然穿透兼容静态预设破限与已装破限插件；切自定义 API 沿用同一消息拼装与工具协议经后端转发；
   - 统一纯文本工具协议（不占 `body.tools` / `response_format`）：行锚定 `<<<LCA_TOOL_CALL>>>` + `<<<LCA_ARG:...>>>` 原始非转义正文块 + `<<<LCA_WAIT_TOOL>>>` 流式哨兵命中即 `abort()` 防幻觉；残缺格式最多自动纠错 2 次；每步原子落盘支持手机切屏【继续执行】。
4. **密钥浏览器本地化 + 零额外联网上传红线**：
   - **API Key 零服务端落盘**：非敏感偏好存 ST `extensionSettings['local-card-agent']`，所有自定义 API Key（及 Phase 3 可选搜索 Key）**严格仅存浏览器 `localStorage`（`local-card-agent:secrets:v1`）**，后端转发（含推理流与 `/llm/models` 模型拉取）仅单次请求内存透传、用完即弃、绝不写盘、绝不打日志；
   - **严格联网边界**：零遥测、零埋点、零自动上传；允许的出网行为严格仅限用户主动触发的 ST 扩展更新、TW 官方拉取/更新、模型推理与模型列表拉取请求、以及 Phase 3 默认关闭的用户自配搜索。
5. **方案 1A（工作区存储路径锁定）与双导出彻底分家**：
   - 工作区目录固定隔离在 `<req.user.directories.root>/local-card-agent/`，**严禁在前端 UI 开放任意服务器路径选择**，设置面板仅只读展示脱敏路径；
   - **导出 1（本地配置迁移备份）** 与 **导出 2（开发排错诊断报告）** 彻底分家：排错诊断采用纯内存固定环形缓冲（请求 15 / 工具 15 / 异常 30），支持一键复制 Markdown 或下载 `.md`/`.json`，**永久自动脱敏（严禁提供“含密钥”选项，自动剥离 Key/Token/CSRF/URL Query/卡正文/聊天正文/破限原文）**，仅记录 ST 能力矩阵、健康快照、去内容 SSE 骨架、工具错误码与异常栈（含默认关闭的 ≤500 字解析失败截断片段选项）。
6. **5 条手机与酒馆后端负载铁律**：
   - `Server Plugin` **全异步非阻塞**（零同步文件/压缩/子进程阻塞，`tw_card.py` 加单卡互斥锁与 30s 超时，`read_file` 分页 400 行 / 24KB 封顶）；
   - 前端体检平时零 DOM 扫描（仅轻量 `error`/`unhandledrejection` 30 条环形缓冲，Phase 3 按需单次视口快照）；
   - 流式渲染 100ms 节流 + `requestAnimationFrame` + `morphdom` 仅局部更新末尾气泡；
   - Phase 2 Diff 默认折叠懒加载（>50KB/1500 行切换上下文 ±5 行折叠）；
   - 单卡检查点滚动最多保留 10 个 + 1 个永久只读原卡备份，子代理硬限深度 1 且严格并发限流（ST 渠道串行 1 / 独立 API 默认并发 2）。

---

## 3. 代码目录与模块索引（供新会话快速定位修 Bug 与扩展）

| 路径 | 职责 | 排查 / 扩展关注点 |
| :--- | :--- | :--- |
| `manifest.json` | ST 1.19+ 扩展清单（`hooks` + `homePage`） | ST 版本加载兼容性、hook 超时（5s） |
| `index.js` | 前端入口（`onActivate`/`onEnable`/`onDisable`/`onClean` + 单例防重挂） | 冷启动初始化时机、禁用后残留清理 |
| `style.css` | AGY 深色样式（全 `.lca-*` 命名空间，无移动端重型 `blur`） | 手机 360px 窄屏布局、首页/二级设置层级样式、软键盘遮挡（`z-index: 9990–9995`） |
| `shared/constants.js` | 插件 ID、分页/步数/并发上限、`tw_card.py` 白名单子命令、空默认推理参数规范化工具（`DEFAULT_LLM_PARAMS`/`normalizeLlmParams`/`pickExplicitLlmParams`/`toUpstreamLlmParams`） | 全局配额、空参数零透传不变量 |
| `shared/tool-protocol.js` | 防碰撞纯文本工具协议、跨 chunk `createSentinelScanner`、解析与自愈提示 | 模型工具块解析、哨兵误触或截停边界 |
| `client/st-bridge.js` | `SillyTavern.getContext()` 能力检测、预设条目提取、`buildStGeneratePayload`、`probeStCapabilities` | **ST 1.19 真机高发排查区**：不同渠道 `chat_completion_source` 模型键名、反代字段、空参数不覆盖、Claude 4.7+ 采样保护、破限插件放行 |
| `client/storage.js` | `extensionSettings` 非敏感偏好 + `localStorage` 本地密钥严格分仓 + 多方案 CRUD/复制 + UI 折叠态 + 配置导入导出 | 严防 `apiKey` 混入 `extensionSettings`、所有新方案参数默认全空 |
| `client/diagnostics.js` | 纯内存环形缓冲 + `redactSensitiveText` + `buildSseSkeleton` + 7 区块 Markdown/JSON 报告 | 排错报告脱敏边界与 SSE 骨架采样 |
| `client/api-client.js` | `/api/plugins/local-card-agent/*` 同源封装（含 `/llm/models`、`/sessions` `scope=all` & `/meta`、`/workspaces`） | 带 `getRequestHeaders()` 与统一错误处理 |
| `client/prompt-assembler.js` | 干净写卡消息体拼装（前/后/深度 `injection_depth` & `injection_order`） | 破限条目落位顺序与 Claude/Gemini 角色兼容 |
| `client/llm-dispatcher.js` | 统一 LLM 调度器（ST 兼容态 `window.fetch` SSE + 自定义 API 后端代理 + 并发限流 + SSE 解析） | 各家反代/推理模型 SSE 帧兼容（已验证 `delta.reasoning_content`）、留空参数不发送 |
| `client/agent-runner.js` | 多轮工具循环、2 次格式自愈、每步落盘、严格模式确认、停止与续接 | 切屏中断恢复、步数上限 |
| `client/viewport.js` | `visualViewport` 软键盘同步抬升 + 全屏/抽屉/浮窗三态 | Android WebView / SillyDroid / iOS 键盘高度计算 |
| `client/entries.js` | 命令注册表 + Pointer Events 吸边悬浮球 + 顶栏按钮 + 扩展菜单 + 扩展设置抽屉 | ST 宿主 DOM 选择器（`#top-settings-holder` / `#extensionsMenu` / `#extensions_settings2`） |
| `client/onboarding.js` | 0 状态 3 步引导（含 `-maxdepth 6` 一键命令复制 + 失败时一键复制排错报告） | 首次安装引导体验，完成后进入默认首页 |
| `client/home-view.js` | AGY 风格默认首页（状态与快捷续接卡片、2×2 模块入口网格、可折叠/可归档/可内联重命名/二步删除会话管理列表） | 360px 单栏体验、跨工作区会话管理与折叠态持久化 |
| `client/card-library-view.js` | 卡库与用户隔离工作区管理视图（列举/切换/新建空白工作区 + Phase 2 预留槽 + 方案 1A 只读路径） | 无缝衔接 Phase 2 正式卡入库与原地热回写 |
| `client/settings-panel.js` | 分组折叠 + 二级/三级菜单设置面板（一级 6 分组入口 + API 多方案/复制/一键拉取搜索模型 + 三级折叠空默认参数 + 双导出分家） | 360px 窄屏层级清爽、预设筛选保焦、零平铺堆砌 |
| `client/chat-view.js` | 极简纯对话视图（精简顶条：返回首页 / 会话标题 / 归档关闭；100ms 节流 `morphdom`；极简输入栏） | 手机端流畅度、严守输入栏仅 `@`+框+发送/停止 |
| `client/workbench.js` | 工作台总控（`onboarding/home/library/chat/settings` 视图路由、默认首屏 `home`、宽屏 ≥860px 可折叠 AGY 侧栏、健康探测、`destroy()`） | 多视图切换、侧栏同步与单栏降级 |
| `server/index.mjs` (`server/index.js`) | ST `Server Plugin` 纯 ESM 入口（直连 `bootstrap.mjs`，兼容 ST `"type": "module"`） | ST `plugin-loader.js` 加载兼容（已真机验证） |
| `server/bootstrap.mjs` | Express 路由挂载（`health`/`workspaces`/`sessions`/`tools`/`llm`）、安全异步 JSON 解析兜底、`req.user` 鉴权中间件 | 401/413/JSON 解析兼容 |
| `server/user-workspace.mjs` | `req.user.directories.root` 多用户隔离、`assertSafePath`（防 `../` 与 symlink 逃逸）、原子写入 | 路径沙箱安全边界 |
| `server/routes/workspaces.mjs` | 当前用户隔离工作区列表（`GET /workspaces`）与新建空白工作区（`POST /workspaces`） | 全异步扫描、默认 `_sandbox` 保障与多用户隔离 |
| `server/session-store.mjs` | 会话 `.sessions/<id>.json` 每步原子落盘、`archived` 归档、`updateSessionMeta` 重命名/归档、`listAllRecentSessions` 跨工作区汇总 | 兼容 `PATCH /sessions/:id` 与 `POST /sessions/:id/meta` |
| `server/sandbox-tools.mjs` | 全异步沙箱工具集 + `tw_card.py` 白名单与单卡互斥锁 | 零同步 I/O、零通用 Shell |
| `server/llm-proxy.mjs` | 自定义独立 API SSE 转发（6 项可选推理参数留空不发）+ `fetchCustomModelsProxy`（`POST /llm/models` 内存透传拉取 `/models`、15s 超时、错误脱敏、零落盘零日志） | 防 CORS、严守 Key 用完即弃零留存 |
| `scripts/enable-server-plugin.mjs` | 双路径探测写纯 ESM `index.mjs` 垫片（自动清理旧 `index.js`）+ 备份改 `config.yaml` + `--disable` | Termux / Docker / 多用户安装探测 |
| `scripts/uninstall.mjs` | 防误伤一键彻底卸载（扩展本体 + 后端垫片 + 工作区/缓存 + `settings.json` 单一键），支持 `--dry-run`/`--yes`/`--keep-workspaces`/`--user` | 校验指纹、符号链接保护与零误伤边界 |
| `tests/*.test.mjs` | 7 套 `node:test` 自动化测试（32 项用例，零外部依赖） | 每次修改后必跑回归门禁 |

---

## 4. 新会话防踩坑红线（不可违背）

1. **严禁碰 `.dsh-go/` 与 `GIT_LOCAL.md`**：二者均已由 `.gitignore` 严格排除；**绝不提交、绝不复制 `.dsh-go/` 任何代码、绝不把 `GIT_LOCAL.md` 或任何 Token 写入可提交文件或打印进公开日志**。
2. **严禁调用 ST 主聊天 `Generate()` / `generateQuietPrompt()` / `generateRaw()` / `saveChat()`**；发 `/api/backends/chat-completions/generate` **严禁带 `dryRun: true` 或 `type: 'quiet'`**，**严禁占 `body.tools` / `response_format`**。
3. **严禁拆回模式 A/B、严禁开放通用 Shell（`bash`）、严禁在前端 UI 开放任意服务器存储路径选择、严禁排错诊断导出提供“含密钥”选项或自动上传**。
4. **严禁 API Key 写入 ST `extensionSettings`（会落盘服务端 `settings.json`）或写入 `Server Plugin` 磁盘/日志**（包括 `/llm/models` 拉取接口）。
5. **严禁在 `server/` 使用重型同步阻塞 I/O**；**严禁复制墨月写卡（AFPL v9）或内嵌 TW 原文件**。
6. **严禁在设置面板平铺堆砌全部配置、严禁给留空的推理参数强塞默认值覆盖上游**（所有可调推理参数默认留空，留空时不写入请求体）。
7. **区分两个 `NEXT.md`**：本文件是插件源码根进度指针；运行时 `cards/<卡ID>/NEXT.md` 是单卡创作进度摘要。
8. **修改后验证纪律**：任何代码改动后必跑 `node --test tests/*.test.mjs` 与全文件 `node --check` 语法检查；**未经用户明确指示不擅自 `git push`**。

---

## 5. ST 1.19+ 真机安装与验收清单

### 安装与更新启用命令（在 SillyTavern 根目录执行）
1. 在 SillyTavern 打开 **扩展（Extensions）→ 安装扩展（Install Extension）**，填入：
   `https://github.com/Sephirah-Malkuth/local-card-agent`
2. 首次启用后端（或从旧版升级）在 SillyTavern 根目录运行一行命令并**重启一次酒馆**：
   ```bash
   f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"
   ```

### 真机验收进度与待测项（遇到异常直接复制「排错诊断报告 (Markdown)」）
- ✅ **已通过**：后端 `Server Plugin` 连通与多用户隔离（`./data/default-user/local-card-agent`）、ST 兼容态简单对话（HTTP 200 SSE 含 `delta.reasoning_content`）、会话落盘、0 报错。
- ⏳ **待 Phase 1.5 落地后一并真机验收**：
  1. **AGY 默认首页与会话管理**：打开插件直达首页、首页模块入口、会话管理列表一键折叠/展开、新建/重命名/关闭归档/删除；
  2. **层级设置与多方案 API**：360px 手机端二级/三级菜单清晰不拥挤、多套 API 方案切换、一键拉取 `/models` 模型列表点选、二级/三级高级参数默认全空且留空不覆盖、服务器 `data/` 下零 Key 落盘；
  3. **兼容态多步工具 & 破限穿透 & 主聊天零污染**：挂静态破限预设 + 已装破限插件，仅勾选破限条目，发多步任务（新建含 `<script>` 的 HTML → 读取 → `edit_file` 修改），确认破限放行、`<<<LCA_WAIT_TOOL>>>` 即刻截停、主聊天零新增楼层与零 DOM 污染；
  4. **手机端交互**：悬浮球吸边、全屏/抽屉/浮窗切换、软键盘弹出抬升、流式不卡顿、切后台/停止后【继续执行】无损续接。

---

## 6. 重编后的分阶段开发计划与 Phase 1.5 施工蓝图（v3.8）

### 阶段总览
- **Phase 1（✅ 基础闭环与手机真机首测已通）**：0 状态前端壳 + 纯 ESM `Server Plugin`（`f606a46`）+ 兼容态流式对话 + 防碰撞纯文本工具协议 + 脱敏诊断导出 + 防误伤卸载工具（28 项单测全绿）。
- **Phase 1.5（✅ 编码与 32 项自动化测试已全绿，待真机验收）**：AGY 结构首页 + 可折叠会话管理 + 卡库入口骨架 + 折叠/二级/三级菜单设置面板 + 多方案 API 管理 / 一键拉取 `/models` 模型列表 / 空默认可调推理参数 + 收口 Phase 1 剩余真机工具与破限实测。
- **Phase 2（⏳ 下一阶段）**：TW 纯 JS 异步 `.tar.gz` 拉取 + 卡库完整闭环（已有卡入库含外部世界书合并 / 从零新建空卡）+ 异步 `tw_card.py` 校验 **+ 手机无 `python3` 纯 Node.js 轻量 PNG `chara`/`ccv3` 读写兜底** + 懒加载红绿 Diff（>50KB/1500 行 ±5 行折叠）+ 滚动检查点（≤10 个）+ 冲突三选一 + 原地热回写免 F5。
- **Phase 3**：按需零平时负载内建前端体检（30 条环形缓冲 + `@前端报错` 单次视口快照）+ 完整 `@` 快捷激活菜单 + 设置内默认关闭的自配 `URL + API` 搜索 + 主/子代理三模式多模型池（直接复用 Phase 1.5 多方案 API 模型）与并发熔断。
- **Phase 4**：纯对话 ↔ IDE 模式 + TW 直连双轨更新（直接拉取 0 Token / Agent 智能更新提示耗 Token）+ 全端性能终验与官方 `LiarMTTT/TavernWeave` `LICENSE` 复核正式发布。

### Phase 1.5 详细工程落点（供下一窗口按 A → B → C → D → E 顺序直接施工）

#### 模块 A · 后端轻量增量（全异步、严守零 Key 落盘与路径沙箱）
1. **自定义 API 模型列表代理 & 完整可选推理参数**：
   - `server/llm-proxy.mjs` 新增 `fetchCustomModelsProxy(body)`：校验 `baseUrl`（仅 `http://`/`https://`），规范化推导 `<baseUrl>/models`（兼容用户填根路径、`/v1` 或 `/v1/chat/completions`），附带 `Authorization: Bearer <apiKey>`（仅单次请求内存透传、用完即弃、绝不写盘、绝不打日志、错误脱敏），15s 超时 `AbortSignal`，解析 OpenAI 标准 `{ data: [{ id, owned_by, ... }] }` 与常见反代数组格式，去重排序返回 `{ ok: true, models: [{ id, label }] }`；
   - `server/routes/llm.mjs` 挂载 `POST /llm/models`；
   - `server/llm-proxy.mjs` 的 `streamCustomLlmProxy` 同步支持可选推理参数：`temperature`、`topP`（`top_p`）、`maxTokens`（`max_tokens`）、`presencePenalty`（`presence_penalty`）、`frequencyPenalty`（`frequency_penalty`）、`reasoningEffort`（`reasoning_effort`）——**严守仅当传入值为非空有效值时才写入上游请求体，留空/`null`/`undefined` 一律不发送**。
2. **会话管理增强 & 用户隔离工作区列表接口**：
   - `server/session-store.mjs` 在会话结构中增加轻量字段 `archived: boolean`（默认 `false`），新增 `updateSessionMeta(userCtx, workspaceId, sessionId, { title, archived })` 与 `listAllRecentSessions(userCtx, { includeArchived, limit })`（全异步扫描 `cards/*/.sessions/*.json`）；
   - `server/routes/sessions.mjs` 新增 `PATCH /sessions/:sessionId`（同时兼容 `POST /sessions/:sessionId/meta` 防部分反代拦截 PATCH）用于重命名与关闭/归档/恢复，并扩展 `GET /sessions?scope=all&includeArchived=1` 供首页会话管理列表使用；
   - 新增 `server/routes/workspaces.mjs`（并在 `server/bootstrap.mjs` 挂载）：提供 `GET /workspaces`（全异步列出 `<userRoot>/local-card-agent/cards/*` 下的工作区，附带会话数与最近更新时间，保证默认 `_sandbox` 存在）与 `POST /workspaces`（按 `validateWorkspaceId` 创建新空白工作区），为首页与卡库入口提供数据支撑，无缝衔接 Phase 2 正式卡库。

#### 模块 B · 前端存储与调度层升级（严守 API Key 仅存 `localStorage`）
1. **`client/storage.js`**：
   - 保留向后兼容，自动迁移现有 `channel` / `customProfiles` 配置；
   - 统一「API 方案」管理模型：内置默认方案 `st`（「复用酒馆同款」），支持任意套自定义方案 `customProfiles[]`，每套含 `{ id, name, baseUrl, model, fetchedModelsCache?: string[], params: { temperature: null, topP: null, maxTokens: null, presencePenalty: null, frequencyPenalty: null, reasoningEffort: '' } }`（同时支持「复用酒馆同款」方案单独的可选覆盖参数 `stParams`，同样**全部默认为空、留空不覆盖**）；**严禁 `apiKey` 进入 `extensionSettings`**；
   - 新增 UI 偏好字段：`homeSessionsCollapsed: false`（记住首页会话列表折叠状态）、`showArchivedSessions: false`、`sidebarCollapsed: false`；
   - `client/api-client.js` 新增封装：`fetchCustomModels({ baseUrl, apiKey })`、`updateSessionMeta(workspaceId, sessionId, patch)`、`listAllSessions({ includeArchived })`、`listWorkspaces()`、`createWorkspace(workspaceId)`。
2. **`client/st-bridge.js` & `client/llm-dispatcher.js`**：
   - 确保 ST 兼容态与自定义独立 API 两条通路均严格遵循「**推理参数留空绝对不附带对应键**」，仅当用户显式填写有效值时透传 `temperature` / `top_p` / `max_tokens` / `presence_penalty` / `frequency_penalty` / `reasoning_effort`（保留 Claude 4.7+ 采样参数保护，**严禁传 `dryRun`、`type: 'quiet'`、`tools`、`response_format`**）。

#### 模块 C · AGY 结构工作台：默认首页 + 可折叠会话管理 + 卡库入口
1. **新建 `client/home-view.js`（AGY Agent Manager 风格默认首页）**：
   - 引导完成后，**打开插件第一时间进入 `home` 视图**（不再直接进入裸对话页）；
   - 结构由上至下（360px 手机端单栏紧凑排布，零拥挤）：
     1. **顶部状态与快捷操作卡片**：后端连通状态灯 + 当前激活 API 方案 + 当前活动工作区 + 主按钮「新建写卡会话」；若存在可续接或最近活跃会话，醒目展示「继续上次会话」入口；
     2. **AGY 模块入口区（2×2 紧凑卡片网格）**：
        - `卡库`（显示工作区数，进入 `library` 视图）
        - `写卡对话`（直达当前活跃会话或新建）
        - `TW 工作区`（显示 `已就绪 / 待拉取`，说明 Phase 2 纯 JS 直连拉取与 `python3` 状态）
        - `设置与诊断`（进入层级设置面板）
     3. **可折叠「会话管理列表」区块**：
        - 标题栏带**折叠/展开按钮**（点击收起或展开并持久化状态）+ 活跃会话计数 + 「新建」按钮 + 「显示已关闭/归档」切换；
        - 展开后按最近更新时间列出各工作区会话（标题、工作区标签、状态徽标：运行中 / 可续接 / 已完成 / 已归档、消息数与相对时间），每条支持：**点击直接打开对话、重命名、关闭/归档收起（或重新打开）、删除（二次确认）**。
2. **新建 `client/card-library-view.js`（Phase 1.5 卡库入口骨架，无缝衔接 Phase 2）**：
   - 顶部返回栏（`< 返回首页`）；
   - 列出当前用户隔离 `cards/` 下的所有工作区（含 `_sandbox`），支持切换活动工作区、一键新建空白工作区并立即开启写卡会话；
   - 清晰展示 Phase 2「从酒馆已有卡入库（含外部绑定世界书合并）」与「原地热回写」的预留入口说明，以及方案 1A 只读隔离路径展示。
3. **改造 `client/workbench.js` 与 `client/chat-view.js`**：
   - 视图集合扩展为 `'onboarding' | 'home' | 'library' | 'chat' | 'settings'`；引导完成后默认打开 `'home'`；
   - 顶栏增加快捷「首页」按钮（非首页时一键回首页），并保持窗口形态切换、设置与收起按钮紧凑不拥挤；宽屏（`>= 860px`）可配合渲染 AGY 风格可折叠左侧边栏（模块快捷导航 + 可折叠会话列表），手机 360px 窄屏保持单栏与清晰返回导航；
   - `chat-view.js` 严守极简输入栏铁律不变（只留文本框 + `@` 激活 + 发送/停止），会话顶条精简为「返回首页 / 当前会话标题 / 关闭归档本会话」。

#### 模块 D · 设置面板重构（折叠分组 + 二级/三级菜单 + API 多方案与拉取模型）
1. **重构 `client/settings-panel.js` & `style.css`**：
   - **一级设置页**：彻底告别大剌剌平铺表单，改为紧凑清晰的分组导航列表（每行图标/标题 + 当前配置摘要徽标 + `>` 箭头）：
     - `API 与模型方案`（摘要：当前方案名 & 模型）
     - `预设破限与扩展注入`（摘要：已勾选条数，含醒目提醒只勾破限勿勾 RP）
     - `入口、窗口与交互`（悬浮球 / 顶栏 / 扩展菜单 / 默认窗口形态）
     - `Agent 权限与运行限额`（工作区自动 / 严格模式、最大步数、自定义并发）
     - `存储位置、备份与排错诊断`（方案 1A 只读路径、双导出分家）
     - `彻底卸载与缓存擦除`（一键卸载命令、浏览器缓存与密钥擦除）
   - **二级子页「API 与模型方案」**：
     - 顶部统一返回栏（`< 返回设置`）；
     - 方案管理列表：内置「复用酒馆同款」方案卡片 + 用户已保存的多套自定义 API 方案卡片（点击即切换激活，支持新建、编辑、复制、删除）；
     - 自定义方案编辑区：方案名、Base URL、API Key（醒目注明仅存本机 `localStorage`）、**「拉取模型列表」按钮**（点击调用 `POST /llm/models` → 展开可搜索过滤的模型选择面板点选填入，同时保留下方手动输入模型名输入框兜底）；
     - **三级折叠菜单 `<details>`「高级生成参数（默认全留空，不覆盖上游）」**：默认收起不占屏，展开后提供 `temperature`、`top_p`、`max_tokens`、`presence_penalty`、`frequency_penalty`、`reasoning_effort` 输入控件 + 「一键全部清空恢复默认」按钮；明确标注「留空则绝不随请求发送」。
   - 其他二级子页同步采用统一 `< 返回设置` 顶栏 + 低频项 `<details>` 折叠，确保 360px 手机端触控顺手、零视觉压迫。

#### 模块 E · 自动化测试与红线验证
- 补充/扩展 `tests/` 自动化测试：
  1. `POST /llm/models` 代理拉取模型列表（OpenAI 标准响应 & 反代数组解析、URL 规范化、错误脱敏、断言 API Key 零写盘）；
  2. 自定义 API 与 ST 兼容态推理参数边界（默认全空时请求体**绝对不含** `temperature`/`top_p`/`max_tokens`/`presence_penalty`/`frequency_penalty`/`reasoning_effort`，仅填写有效值时发送）；
  3. 会话重命名、关闭/归档（`archived`）、跨工作区列举（`scope=all`）、工作区列举与新建 + 多用户隔离；
  4. `storage.js` 多方案 CRUD、参数默认全空、配置导入导出与 **API Key 严禁进入 `extensionSettings`** 不变量；
- 运行 `node --test tests/*.test.mjs` 与全仓库 JS/MJS `node --check` 全部通过；
- 更新 `NEXT.md` 第 1 节与第 3 节模块索引与测试计数，汇报结果并**在推送 GitHub 前向用户确认**。

---

## 7. 新会话一键续接指令（直接复制发给新窗口）

开启新会话并打开工作区 `/root/workspace/基于TW的酒馆内Agent写卡插件/` 后，直接发送：

> 继续开发「本地Agent写卡器（`local-card-agent`）」，立即开始 **Phase 1.5** 编码施工。
>
> 请先完整阅读本工作区的 `NEXT.md`（重点看第 6 节「Phase 1.5 详细工程落点」）与 `项目计划书.md`（v3.8），严格遵守全部已拍板架构、防踩坑红线、方案 1A 存储锁定、双导出分家、隐私零上传与手机/后端负载铁律（勿重复讨论已定方案，勿加回已砍需求，严禁触碰或提交 `.dsh-go/` 与 `GIT_LOCAL.md`）。
>
> 当前 Phase 1 已在 SillyTavern 1.19+ 手机真机跑通后端纯 ESM `Server Plugin`（`f606a46`）与兼容态简单对话，28 项自动化测试全部通过。
>
> 请直接按 `NEXT.md` 第 6 节的 **模块 A → B → C → D → E** 顺序接着开发，一次性把 Phase 1.5 落地并测通：
> 1. **模块 A（后端增量）**：在 `server/llm-proxy.mjs` 与 `server/routes/llm.mjs` 新增 `POST /llm/models`（内存透传 Key 拉取上游 `/models`、防 CORS、用完即弃零落盘零日志、错误脱敏），扩展 `streamCustomLlmProxy` 支持 `temperature`/`top_p`/`max_tokens`/`presence_penalty`/`frequency_penalty`/`reasoning_effort` 且**留空绝对不发送**；在 `server/session-store.mjs` 与 `server/routes/sessions.mjs` 补齐会话重命名、关闭/归档（`archived`）、跨工作区最近会话列举（`scope=all`），并新增 `server/routes/workspaces.mjs`（挂载到 `server/bootstrap.mjs`）提供当前用户隔离工作区列表与新建空白工作区接口。
> 2. **模块 B（前端存储与调度）**：升级 `client/storage.js`、`client/api-client.js`、`client/st-bridge.js`、`client/llm-dispatcher.js`，完善多套 API 方案管理（含内置「复用酒馆同款」与多套自定义方案）、首页会话折叠状态持久化、模型拉取与会话/工作区接口封装，并确保所有可调推理参数默认全为空且留空时绝不写入请求体（严守 Key 仅存 `localStorage`）。
> 3. **模块 C（AGY 默认首页 + 可折叠会话管理 + 卡库入口）**：新增 `client/home-view.js` 与 `client/card-library-view.js`，改造 `client/workbench.js` 与 `client/chat-view.js`——引导完成后**打开插件第一时间进入首页**；首页聚合状态/快捷续接条、**卡库 / 写卡对话 / TW 工作区 / 设置**模块入口以及**可一键折叠/展开、支持新建/打开续接/重命名/关闭归档/删除的会话管理列表**（360px 手机单栏清爽 + 宽屏可选 AGY 可折叠侧栏；对话输入栏严守极简铁律不变）。
> 4. **模块 D（设置面板层级重构）**：重构 `client/settings-panel.js` 与 `style.css` 为「折叠分组 + 二级/三级菜单」结构；在二级子页实现 API 多方案保存/复制/编辑/删除/一键切换与自定义方案「一键拉取模型列表并搜索选择（含手填兜底）」，将可调推理参数收纳至二级/三级折叠菜单且**默认全为空**。
> 5. **模块 E（验证门禁）**：补充对应自动化测试覆盖新增路由、空默认参数不透传、会话归档/重命名、工作区隔离、多方案存储与 Key 零落盘红线；运行 `node --test tests/*.test.mjs` 与全文件 `node --check` 全部通过，并同步更新 `NEXT.md` 模块索引与进度。**推送 GitHub 前先向我确认**（本地推送方式见未入库的 `GIT_LOCAL.md`）。
