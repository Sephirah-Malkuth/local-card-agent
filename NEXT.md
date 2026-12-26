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
  - **Phase 1.5（AGY 默认首页 + 可折叠会话管理 + 卡库入口 + 折叠/二级/三级菜单设置 + 多方案 API/拉模型/空默认推理参数）已完成编码与真机首轮体验微调**：
    - 真机反馈已就地修复：**常驻 `.lca-scroll` 滚动保持 + 静默刷新 + `<details>` 折叠态记忆**（彻底解决手机端点击归档/删除/重命名/收起等按钮后自动回顶问题）；
    - 真机反馈已就地简化与增强：**设置「预设破限条目」页移除冗余的 `extensionPrompts` 区块**（经只读机制核验，双马尾等常用上下文接管/破限插件通过 `window.fetch` 拦截生效、不走 `extensionPrompts`，兼容态主管道已自动穿透接管，无需在设置内多余列举），并补齐**「全选 / 全选当前」**与实时计数联动；
  - 自动化验证：`node --test tests/*.test.mjs` **32 / 32 全部通过**，全仓库 `.js`/`.mjs` `node --check` 零语法错误（覆盖 `POST /llm/models` 拉取与脱敏、自定义/ST 双通道留空参数零透传与 Claude 4.7+ 采样保护、会话重命名/归档/跨工作区 `scope=all`、`/workspaces` 多用户隔离、`storage.js` 多方案与 Key 零落盘红线）；
  - **ST 1.19+ 手机真机已验证项**（Android Edge 360×650 + Termux Node `v25.8.2`）：
    - `Server Plugin` 健康检查 `ok: true`、`isolationActive: true`、只读路径 `./data/default-user/local-card-agent` 正常；
    - 兼容态主管道（`channel: "st"`, `stChatCompletionSource: "custom"`, `stExplicitParamKeys: []`）+ 10 条已勾选静态破限预设 + 已装 `window.fetch` 拦截类上下文接管插件实测穿透接管成功，直发 `/api/backends/chat-completions/generate` 返回 HTTP 200 SSE、会话落盘正常、0 报错；
    - 真机环境观察：`python3.available: false`（手机 Termux 默认未装 python3，已据此在 v3.8 计划中将「无 Python3 纯 Node.js 轻量 PNG `chara`/`ccv3` 拆包回写兜底」提前并入 Phase 2 核心交付）；
  - **当前关卡 → 本次体验微调已就绪并推送，立即开启下一会话一口气完成 Phase 2 → Phase 3 → Phase 4 全部代码端计划，全部代码收官后再统一开展全功能真机验收**。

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
3. **单一兼容态主管道 + 防碰撞哨兵截停纯文本工具协议 + 天然免禁宏**：
   - **绝不调用酒馆主聊天 `Generate()` / `generateQuietPrompt()` / `generateRaw()` / `substituteParams()`**，绝不碰 `context.chat` 与 `saveChat()`（架构级 100% 零楼层污染、零游玩变量污染；写卡文本里的 `{{getvar::...}}` / `<%_ ... _%>` / `{{char}}` 天然原样保留，无需禁用酒馆宏或酒馆助手变量宏）；
   - 默认复用酒馆同款 API：浏览器直发 `window.fetch('/api/backends/chat-completions/generate')`（带 `getRequestHeaders()`，**严禁传 `dryRun: true` 或 `type: 'quiet'`**，校验 `main_api === 'openai'`），天然穿透兼容静态预设破限（设置页仅留预设读取与搜索/全选/全不选，不列举冗余 `extensionPrompts`）与已装 `window.fetch` 拦截类破限/上下文接管插件（如双马尾）；切自定义 API 沿用同一消息拼装与工具协议经后端转发；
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
| `client/st-bridge.js` | `SillyTavern.getContext()` 能力检测、预设条目提取、`buildStGeneratePayload`、`isFetchWrapped`、`probeStCapabilities` | **ST 1.19 真机高发排查区**：不同渠道 `chat_completion_source` 模型键名、反代字段、空参数不覆盖、Claude 4.7+ 采样保护、破限插件放行 |
| `client/storage.js` | `extensionSettings` 非敏感偏好 + `localStorage` 本地密钥严格分仓 + 多方案 CRUD/复制 + UI 折叠态 + 配置导入导出 | 严防 `apiKey` 混入 `extensionSettings`、所有新方案参数默认全空 |
| `client/diagnostics.js` | 纯内存环形缓冲 + `redactSensitiveText` + `buildSseSkeleton` + 7 区块 Markdown/JSON 报告 | 排错报告脱敏边界与 SSE 骨架采样 |
| `client/api-client.js` | `/api/plugins/local-card-agent/*` 同源封装（含 `/llm/models`、`/sessions` `scope=all` & `/meta`、`/workspaces`） | 带 `getRequestHeaders()` 与统一错误处理 |
| `client/prompt-assembler.js` | 干净写卡消息体拼装（前/后/深度 `injection_depth` & `injection_order`） | 破限条目落位顺序与 Claude/Gemini 角色兼容 |
| `client/llm-dispatcher.js` | 统一 LLM 调度器（ST 兼容态 `window.fetch` SSE + 自定义 API 后端代理 + 并发限流 + SSE 解析） | 各家反代/推理模型 SSE 帧兼容（已验证 `delta.reasoning_content`）、留空参数不发送 |
| `client/agent-runner.js` | 多轮工具循环、2 次格式自愈、每步落盘、严格模式确认、停止与续接 | 切屏中断恢复、步数上限 |
| `client/viewport.js` | `visualViewport` 软键盘同步抬升 + 全屏/抽屉/浮窗三态 | Android WebView / SillyDroid / iOS 键盘高度计算 |
| `client/entries.js` | 命令注册表 + Pointer Events 吸边悬浮球 + 顶栏按钮 + 扩展菜单 + 扩展设置抽屉 | ST 宿主 DOM 选择器（`#top-settings-holder` / `#extensionsMenu` / `#extensions_settings2`） |
| `client/onboarding.js` | 0 状态 3 步引导（含 `-maxdepth 6` 一键命令复制 + 失败时一键复制排错报告） | 首次安装引导体验，完成后进入默认首页 |
| `client/home-view.js` | AGY 风格默认首页（状态与快捷续接卡片、2×2 模块入口网格、可折叠/可归档/可内联重命名/二步删除会话管理列表；常驻滚动容器防回顶 + 静默刷新） | 360px 单栏体验、跨工作区会话管理与折叠态持久化 |
| `client/card-library-view.js` | 卡库与用户隔离工作区管理视图（列举/切换/新建空白工作区 + Phase 2 预留槽 + 方案 1A 只读路径；常驻滚动容器防回顶） | 无缝衔接 Phase 2 正式卡入库与原地热回写 |
| `client/settings-panel.js` | 分组折叠 + 二级/三级菜单设置面板（一级 6 分组入口 + API 多方案/复制/一键拉取搜索模型 + 三级折叠空默认参数 + 预设条目筛选/全选/全不选 + 双导出分家；常驻滚动容器防回顶 + `<details>` 展开态记忆；移除冗余 `extensionPrompts` 区块） | 360px 窄屏层级清爽、预设筛选保焦、零平铺堆砌 |
| `client/chat-view.js` | 极简纯对话视图（精简顶条：返回首页 / 会话标题 / 归档关闭；100ms 节流 `morphdom`；极简输入栏） | 手机端流畅度、严守输入栏仅 `@`+框+发送/停止 |
| `client/workbench.js` | 工作台总控（`onboarding/home/library/chat/settings` 视图路由、默认首屏 `home`、重开首页原位静默刷新防回顶、宽屏 ≥860px 可折叠 AGY 侧栏、健康探测、`destroy()`） | 多视图切换、侧栏同步与单栏降级 |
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
- ✅ **已通过**：
  - 后端 `Server Plugin` 连通与多用户隔离（`./data/default-user/local-card-agent`）；
  - ST 兼容态主管道（`stExplicitParamKeys: []` 零多余参数覆盖）+ 10 条静态破限预设 + 已装 `window.fetch` 拦截类上下文接管插件实测穿透接管，HTTP 200 SSE 正常、会话落盘正常、0 报错；
  - AGY 首页、分级设置面板与真机交互微调（局部刷新防回顶、预设全选/全不选、精简冗余扩展注入项）已落地。
- ⏳ **待最终确认后进 Phase 2**：
  1. 复测本次防回顶与预设「全选 / 全不选」交互；
  2. 跑通一次多步工具读写任务（`write_file` → `read_file` → `edit_file` + `<<<LCA_WAIT_TOOL>>>` 哨兵截停）与自定义独立 API 拉模型闭环。

---

## 6. 分阶段开发总览与剩余全量代码端施工蓝图（Phase 2 → 3 → 4）

### 阶段总览
- **Phase 1（✅ 已完成并真机跑通）**：0 状态前端壳 + 纯 ESM `Server Plugin`（`f606a46`）+ 兼容态流式对话 + 防碰撞纯文本工具协议 + 脱敏诊断导出 + 防误伤卸载工具。
- **Phase 1.5（✅ 已完成并完成首轮真机体验微调，32/32 单测全绿）**：AGY 结构默认首页 + 可折叠跨工作区会话管理 + 卡库工作区入口 + 折叠/二级/三级菜单设置面板 + 多方案 API / 一键拉取 `/models` / 6 项空默认可调推理参数 + 滚动防回顶 + 预设全选/全不选 + 精简冗余 `extensionPrompts` + 兼容态破限预设与 `window.fetch` 拦截插件真机实测穿透通过。
- **Phase 2（🚀 下一会话立即连续施工）**：TW 纯 JS 异步 `.tar.gz` 拉取 + 卡库完整闭环（已有卡入库含外部世界书合并 / 从零新建空卡）+ 异步 `tw_card.py` 校验 **+ 手机无 `python3` 纯 Node.js 轻量 PNG `chara`/`ccv3` 读写兜底** + 懒加载红绿 Diff（>50KB/1500 行 ±5 行折叠）+ 滚动检查点（≤10 个 + 1 永久备份）+ 冲突三选一 + 原地热回写免 F5。
- **Phase 3（🚀 下一会话紧接着施工）**：按需零平时负载内建前端体检（复用 30 条环形缓冲 + `@前端报错` 单次视口快照）+ 完整 `@` 快捷激活菜单（`@选文件`/`@最近试玩`/`@前端报错`/`@当前世界书`/`@MVU状态`）+ 主/子代理三模式多模型池（复用多方案 API、`spawn_subagent` 硬限深度 1 & 并发熔断）+ 设置内默认关闭的自配 `URL + API` 搜索（`web_search`）。
- **Phase 4（🚀 下一会话一并收官）**：纯对话 ↔ IDE 双视图（手机标签页 `对话 | 文件 | Diff | 检查点`，宽屏三栏 + 检查点时光机）+ TW 直连双轨更新（0 Token 直接拉取含自检回滚 / Agent 智能更新醒目提示耗 Token）+ 全面自动化测试门禁、合规核验与文档同步，完成全部代码端开发后转入全端真机验收。

---

### Phase 2 详细工程落点（TW 拉取 + 卡库闭环 + 纯 Node PNG 兜底 + 懒加载 Diff + 原地热回写）

1. **纯 JS 异步官方 TW `.tar.gz` 拉取器（`server/tw-updater.mjs` + `server/routes/tw.mjs`）**：
   - 使用 Node.js 20+ 原生 `fetch` + 全异步 `zlib.gunzip`（**严禁同步 `gunzipSync`**）+ 轻量纯 JS POSIX ustar/PAX tar 解析器（零 npm 依赖、无需 `git`/`tar` 命令）；
   - 直连官方 `LiarMTTT/TavernWeave` 归档，仅提取写卡必需文件（`.agents/skills/`、`AGENTS.md`、`tw_card.py` 及必要脚本），严格路径防穿越与符号链接过滤，**绝不触碰 `cards/` 与 `.sessions/`**；
   - 挂载 `GET /tw/status`、`POST /tw/pull`，接入 3 步引导第 2 步与首页 `TW 工作区` 卡片一键拉取（保留非商署名与双轨更新说明）。
2. **纯 Node.js 轻量 PNG `chara`/`ccv3` 读写兜底（`server/png-card.mjs`）**：
   - 针对手机 Termux 实测 `python3.available: false`，编写纯异步 Node.js PNG chunk 解析/写入器（支持 `tEXt` `ccv3` & `chara` Base64 JSON 读取/回写与 CRC32 校验，零外部依赖）；
   - 在有 `python3` + `tw_card.py` 时支持异步白名单调用 `tw_card.py check`，无 `python3` 时自动无缝降级为内置纯 Node.js 拆包、结构校验与打包回写（并给出可选 Termux `pkg install python` 提示）。
3. **卡库双起点、滚动检查点、懒加载 Diff 与原地热回写（`server/card-library.mjs` + `server/checkpoints.mjs` + `server/routes/cards.mjs`）**：
   - **已有卡入库**（`POST /cards/import-from-st`）：从 `req.user.directories.characters` 读取酒馆角色卡 PNG → 永久只读备份至 `cards/<ws>/.backups/original.png`（永不覆盖）→ 自动读取并合并酒馆绑定的外部独立世界书（`req.user.directories.worlds/<world>.json`）→ 解包为 `cards/<ws>/src/` 可读源码文件（`card.json`、开场白、世界书条目、局部正则等）并写入绑定映射与基线哈希（`.meta.json`）；
   - **从零新建空白卡**（`POST /cards/create-blank`）：生成标准 CCV3 空白卡源码骨架；
   - **滚动检查点**（`GET /cards/:ws/checkpoints`、`POST /cards/:ws/checkpoints/:id/restore`）：每次回写前自动备份，单卡滚动最多保留 **10 个**检查点（超限自动淘汰最旧）+ 1 个永久只读原卡备份；
   - **懒加载红绿 Diff**（`GET /cards/:ws/diff`、`GET /cards/:ws/diff/file?path=...`）：默认折叠仅返回改动文件列表与增删行数，点单文件时才计算 Diff；单文件 >50KB 或 >1500 行自动切换「改动处 ±5 行上下文折叠视图」；
   - **冲突三选一 & 原地热回写免 F5**（`POST /cards/:ws/apply`）：检测酒馆端外部手改哈希变化时返回 `409 CONFLICT` 引导三选一（`overwrite_src_from_st` / `overwrite_st_from_src` 先备份酒馆现状 / `save_as_new`）；常规回写原地更新酒馆角色卡 PNG 与绑定外部世界书（绝不产生 `角色A (1)` 副本），前端调用 ST 1.19 能力探测刷新角色与世界书内存缓存免 F5；
   - **前端落地**：升级 `client/card-library-view.js`（选酒馆已有卡入库 / 新建空卡 / 工作区状态）、新增 `client/diff-view.js`（改动汇总卡片 + 懒加载 Diff + 冲突三选一弹窗 + 确认应用回酒馆）、在 `client/chat-view.js` 写卡完成后展示折叠改动汇总卡片。

---

### Phase 3 详细工程落点（按需前端体检 + 完整 `@` 菜单 + 主/子代理多模型池 + 可选搜索）

1. **按需零平时负载内建前端体检（`client/frontend-inspector.js`）**：
   - 平时 0 DOM 扫描、0 常驻 `MutationObserver`，复用现有 30 条报错环形缓冲；
   - 仅在触发 `@前端报错` 或手动点体检时执行单次只读视口快照（仅扫最近 1–3 楼可见区布局溢出、资源加载失败、同源 iframe 异常与报错摘要，绝不改写宿主 DOM 或游玩变量）。
2. **完整 `@` 快捷激活菜单（升级 `client/chat-view.js`）**：
   - 全量解锁 `@选文件`、`@最近试玩`（只读最近 1–5 楼）、`@前端报错`（按需单次体检快照）、`@当前世界书`（只读绑定世界书摘要）、`@MVU状态`（只读变量快照，绝不修改游玩状态），均附 Token 估算芯片；严守对话输入栏极简铁律不变。
3. **主/子代理三模式多模型池与 `spawn_subagent`（升级 `shared/tool-protocol.js` / `client/storage.js` / `client/agent-runner.js` / `client/settings-panel.js`）**：
   - 直接复用 Phase 1.5 多方案 API 模型，在设置面板新增二级子页「子代理模型池与联网搜索」；
   - 子代理三选一：① 跟随主模型（默认）/ ② 固定指定方案 / ③ 模型池（勾选多套方案并填特长备注，主模型调 `spawn_subagent(task, model_id)` 自主择优）；
   - 硬限嵌套深度 = **1**（子代理不可再派发子代理），统一复用 `llmDispatcher` 并发限流（ST 渠道串行 1 / 独立 API 默认 2、最高 3）与 `AbortController` 随时熔断。
4. **默认关闭的可选联网搜索 `web_search`（`server/web-search.mjs` + `server/routes/tools.mjs` + 设置页）**：
   - 默认关闭，未开启时不向 Agent 工具协议暴露 `web_search`（彻底零搜索出网）；
   - 开启后由用户自配搜索引擎 `URL + API Key`（Key 严格仅存浏览器 `localStorage`，调用时内存透传、用完即弃、零落盘零日志），返回正文强制截断防撑爆上下文、错误脱敏。

---

### Phase 4 详细工程落点（IDE 双视图 + TW 双轨更新 + 终验门禁与发布准备）

1. **纯对话 ↔ IDE 双视图（`client/ide-view.js` + `client/workbench.js` + `style.css`）**：
   - 一键切换 `纯对话 ↔ IDE`（手机默认纯对话，记忆偏好）；
   - 手机窄屏折叠为顶部标签页（`对话 | 文件 | Diff | 检查点`），宽屏/平板展开经典三栏（只读/可编辑文件树 + 源码/Diff + 对话 + 检查点时光机一键回滚）。
2. **TW 官方直连双轨更新（扩展 `server/tw-updater.mjs` + `server/routes/tw.mjs` + 前端更新面板）**：
   - **轨道 1 · 直接拉取更新（默认、0 Token）**：更新前自动备份 `.tw-backup`，确定性替换 `.agents/skills/` 与 `AGENTS.md` 标记区块 → 运行自检（失败自动回滚），绝不触碰 `cards/`、`.sessions/` 与用户自定义区；
   - **轨道 2 · Agent 智能更新**：拉取新版至临时隔离目录 → 弹窗**醒目提示会消耗已配置 API 的 Token** → 确认后发起独立一次性迁移会话。
3. **最终验证与合规门禁**：
   - 补充覆盖 Phase 2 / 3 / 4 的全部自动化单测（tar 解包、纯 Node PNG `chara`/`ccv3`、入库合并外部世界书、滚动 10 检查点、大文件 ±5 行折叠 Diff、冲突三选一、子代理深度 1 限制、`web_search` 默认关闭与 Key 零落盘、TW 双轨更新回滚）；
   - 全仓库 `node --check` 与 `node --test tests/*.test.mjs` 100% 全绿；
   - 严检零同步 I/O、零 `Generate()`/`saveChat()`/`substituteParams()`、零 Key 服务端落盘、零 `.dsh-go/` 与 `GIT_LOCAL.md` 污染，核对 `LICENSE`（PolyForm Noncommercial 1.0.0），同步更新 `NEXT.md`、`项目计划书.md`、`README.md`，给出完整端到端实测清单，**推送 GitHub 前先向用户确认**。

---

## 7. 新会话一键续接指令（一口气完成全部代码端计划 · 直接复制发给新窗口）

开启新会话并打开工作区 `/root/workspace/基于TW的酒馆内Agent写卡插件/` 后，直接发送：

> 继续开发「本地Agent写卡器（`local-card-agent`）」。本轮目标是**一口气连续完成剩余全部代码端计划（Phase 2 → Phase 3 → Phase 4 全部编码与全套自动化测试门禁）**，把代码端所有模块一次性收官落地，完成后我们再统一开展全功能真机实测。
>
> 请先完整阅读本工作区的 `NEXT.md`（重点看第 2、4、6 节的完整工程落点）与 `项目计划书.md`（v3.8），严格遵守全部已拍板架构与红线（勿重复讨论已定方案、勿加回已砍需求、严禁触碰或提交 `.dsh-go/` 与 `GIT_LOCAL.md`；绝不调 ST `Generate()` / `saveChat()` / `substituteParams()`；严禁在 `server/` 使用同步阻塞 I/O；严禁开放通用 Shell；严禁 API Key 落盘服务器或写入 `extensionSettings`；严禁设置页平铺堆砌或给留空推理参数强塞默认值；保持常驻滚动容器防回顶与极简输入栏铁律）。
>
> 当前 Phase 1 + Phase 1.5 已完成并通过手机真机首轮实测与交互微调（AGY 默认首页、可折叠跨工作区会话管理、卡库入口、折叠/二级/三级菜单设置、多方案 API + `/llm/models` 拉取模型 + 6 项空默认推理参数、预设全选/全不选、防回顶、兼容态破限穿透实测 HTTP 200 SSE 0 报错，32/32 自动化测试全绿）。
>
> 请按 `NEXT.md` 第 6 节的顺序连续落地并逐阶段跑测试验证，直至全部完成：
> 1. **Phase 2（TW 拉取 + 卡库完整闭环 + 纯 Node PNG 兜底 + 懒加载 Diff + 原地热回写）**：
>    - 实现纯 JS 异步 `.tar.gz` 官方 TW 拉取器（`server/tw-updater.mjs` + `server/routes/tw.mjs`，零 npm 依赖、零 `git`/`tar` 命令、零同步压缩）并接入引导与首页 TW 入口；
>    - 实现纯异步 Node.js PNG `chara`/`ccv3` 读写兜底（`server/png-card.mjs`，彻底解决 Termux `python3.available: false` 问题，有 `python3` 时兼容 `tw_card.py`）；
>    - 实现卡库双起点（已有卡入库：永久只读原卡备份 + 自动合并酒馆绑定外部世界书；从零新建空白卡）、单卡最多 10 个滚动检查点与时光倒流（`server/checkpoints.mjs`）、改动汇总与单文件懒加载红绿 Diff（>50KB/1500 行 ±5 行上下文折叠）、冲突三选一弹窗与原地热回写酒馆（免 F5 刷新 ST 内存缓存、零重复副本）。
> 2. **Phase 3（按需零平时负载前端体检 + 完整 `@` 菜单 + 主/子代理多模型池 + 默认关闭的自配搜索）**：
>    - 实现按需单次视口快照前端体检（`client/frontend-inspector.js`，平时零 DOM 扫描、零 `MutationObserver`）；
>    - 解锁完整 `@` 快捷激活菜单（`@选文件` / `@最近试玩` / `@前端报错` / `@当前世界书` / `@MVU状态`，全部只读并附 Token 估算）；
>    - 复用 Phase 1.5 多方案 API 模型实现主/子代理三模式配置（跟随 / 固定方案 / 多模型池）与 `spawn_subagent` 工具（硬限嵌套深度 1 + 并发限流 + `AbortController` 熔断）；
>    - 在设置二级子页新增默认关闭的可选搜索配置（用户自配 `URL + API Key`，Key 仅存浏览器 `localStorage` 内存透传零落盘，未开启时不暴露 `web_search` 工具）。
> 3. **Phase 4（纯对话 ↔ IDE 双视图 + TW 双轨更新 + 全量测试与文档收口）**：
>    - 实现纯对话 ↔ IDE 一键切换（`client/ide-view.js`，手机顶部标签页 `对话 | 文件 | Diff | 检查点`，宽屏三栏 + 检查点时光机）；
>    - 实现 TW 官方直连双轨更新（0 Token 直接拉取含备份与自检回滚 / Agent 智能更新醒目提示耗 Token）；
>    - 补齐覆盖 Phase 2 / 3 / 4 全部新增后端、前端、安全沙箱与红线不变量的 `node:test` 自动化测试；确保全仓库 `node --check` 与 `node --test tests/*.test.mjs` 100% 全绿；同步更新 `NEXT.md`、`项目计划书.md`、`README.md` 并给出完整的全功能实测验收清单。**推送 GitHub 前先向我确认**（本地推送方式见未入库的 `GIT_LOCAL.md`）。
