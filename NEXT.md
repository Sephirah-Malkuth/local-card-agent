# NEXT · 本地Agent写卡器（`local-card-agent`）详细项目交接文档

> 本文件为「本地Agent写卡器（`local-card-agent`）」的唯一权威进度与新会话交接手册。
> **新会话开机必读**：先完整阅读本文件与 [项目计划书.md](./项目计划书.md)（v3.5）。所有已拍板架构、推演封堵方案、隐私零上传、方案 1A 存储锁定、双导出分家与负载红线直接沿用，**勿重复讨论、勿擅自推翻或加回已砍需求**。

---

## 1. 仓库与当前状态快照

- **项目名称 / 插件 ID**：本地Agent写卡器 / `local-card-agent`
- **作者**：`AnomTokyo`
- **本地工作区根目录**：`/root/workspace/基于TW的酒馆内Agent写卡插件/`
- **GitHub 公开仓库**：`https://github.com/Sephirah-Malkuth/local-card-agent`（`origin` 已绑定，`main` 分支）
- **本地推送说明（仅本地存在、已被 `.gitignore` 严格排除）**：`GIT_LOCAL.md`（含本地推送命令与单仓库令牌备忘，**严禁取消忽略或提交进 Git 仓库**）
- **开源协议**：**PolyForm Noncommercial License 1.0.0**（[LICENSE](./LICENSE) 已收录 SPDX 官方全文，与官方 `LiarMTTT/TavernWeave` 同款标准非商业开源许可）
- **只读参考工作区**：`/root/workspace/TW写卡/`（**严禁修改原工作区任何文件**）
- **当前进度**：
  - **Phase 1 编码、方案 1A 路径锁定、开发排错诊断导出、防误伤一键卸载工具与自动化验证已全部完成**；
  - 自动化验证：`node --test tests/*.test.mjs` **27 / 27 全部通过**，35 个 JS/MJS 文件语法校验、83 条相对导入校验、28 个生产文件静态红线审计全部通过；
  - **当前关卡**：已在 GitHub 上线首个可安装测试版本，接下来进入 **ST 1.19+ 真机安装 → Phase 1 冒烟与破限穿透实测 → 依据实机/排错诊断报告做修正 → 通过后进入 Phase 2**。

---

## 2. 已拍板的全部核心架构基线（v3.5，禁止推翻）

1. **单一纯净路线（全平台通吃，Mobile-First 手机优先）**：
   - ST 1.19+ 原生 UI Extension + 全异步多用户隔离 ST `Server Plugin`；
   - 手机 Termux 只需启动酒馆，零额外后台程序；天然通吃云酒馆（`req.user.directories.root` 隔离）与电脑/平板浏览器。
2. **0 状态轻装安装 + 极简 3 步引导 + 纯净输入栏**：
   - 零内嵌 TW 原文件、零重型 npm 依赖、零前端构建链；
   - 双路径自动探测脚本 `scripts/enable-server-plugin.mjs` 同时探测 `data/*/extensions/` 与 `public/scripts/extensions/third-party/`，写入免软链纯 ESM 垫片（`plugins/local-card-agent/index.mjs`，兼容 ST `"type": "module"` 后端并自动清理旧版 `index.js` 垫片）并备份更新 `config.yaml`；配套防误伤一键卸载脚本 `scripts/uninstall.mjs`（三重指纹校验、符号链接保护、精确删除 `settings.json` 单一键、绝不误伤酒馆原卡/世界书/聊天/其他插件与 `config.yaml`）及前端一键擦除浏览器缓存与密钥入口；
   - 首次引导仅 3 步：① 环境与后端自检 → ② 官方 TW 工作区说明（Phase 2 接入纯 JS `.tar.gz` 拉取）→ ③ API 与预设勾选指引（**醒目提醒：若启用酒馆预设，请在设置面板内只勾选破限条目，勿勾选写作/RP 条目**）；
   - **配置与对话彻底分离**：所有低频配置全放设置面板，**对话输入栏只留文本框 + `@` 快捷激活 + 发送/停止按钮**。
3. **单一兼容态主管道 + 防碰撞哨兵截停纯文本工具协议**：
   - **绝不调用酒馆主聊天 `Generate()`**，绝不碰 `context.chat` 与 `saveChat()`（架构级 100% 零楼层污染）；
   - 默认复用酒馆同款 API：浏览器直发 `window.fetch('/api/backends/chat-completions/generate')`（带 `getRequestHeaders()`，**严禁传 `dryRun: true` 或 `type: 'quiet'`**，校验 `main_api === 'openai'`），天然穿透兼容静态预设破限与已装破限插件；切自定义 API 沿用同一消息拼装与工具协议经后端转发；
   - 统一纯文本工具协议（不占 `body.tools` / `response_format`）：行锚定 `<<<LCA_TOOL_CALL>>>` + `<<<LCA_ARG:...>>>` 原始非转义正文块 + `<<<LCA_WAIT_TOOL>>>` 流式哨兵命中即 `abort()` 防幻觉；残缺格式最多自动纠错 2 次；每步原子落盘支持手机切屏【继续执行】。
4. **密钥浏览器本地化 + 零额外联网上传红线**：
   - **API Key 零服务端落盘**：非敏感偏好存 ST `extensionSettings['local-card-agent']`，所有自定义 API Key（及 Phase 3 可选搜索 Key）**严格仅存浏览器 `localStorage`（`local-card-agent:secrets:v1`）**，后端转发仅单次请求内存透传、用完即弃、绝不写盘、绝不打日志；
   - **严格联网边界**：零遥测、零埋点、零自动上传；允许的出网行为严格仅限用户主动触发的 ST 扩展更新、TW 官方拉取/更新、模型推理请求、以及 Phase 3 默认关闭的用户自配搜索。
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

## 3. 代码目录与模块索引（供新会话快速定位修 Bug）

| 路径 | 职责 | 排查高频关注点 |
| :--- | :--- | :--- |
| `manifest.json` | ST 1.19+ 扩展清单（`hooks` + `homePage`） | ST 版本加载兼容性、hook 超时（5s） |
| `index.js` | 前端入口（`onActivate`/`onEnable`/`onDisable`/`onClean` + 单例防重挂） | 冷启动初始化时机、禁用后残留清理 |
| `style.css` | AGY 深色样式（全 `.lca-*` 命名空间，无移动端重型 `blur`） | 手机端软键盘遮挡、抽屉/浮窗层级（`z-index: 9990–9995`） |
| `shared/constants.js` | 插件 ID、分页/步数/并发上限、`tw_card.py` 白名单子命令 | 全局配额与常量 |
| `shared/tool-protocol.js` | 防碰撞纯文本工具协议、跨 chunk `createSentinelScanner`、解析与自愈提示 | 模型工具块解析、哨兵误触或截停边界 |
| `client/st-bridge.js` | `SillyTavern.getContext()` 能力检测、预设条目提取、`buildStGeneratePayload`、`probeStCapabilities` | **ST 1.19 真机高发排查区**：不同渠道 `chat_completion_source` 模型键名、反代字段、破限插件放行 |
| `client/storage.js` | `extensionSettings` 非敏感偏好 + `localStorage` 本地密钥严格分仓 + 配置导入导出 | 严防 `apiKey` 混入 `extensionSettings` |
| `client/diagnostics.js` | 纯内存环形缓冲 + `redactSensitiveText` + `buildSseSkeleton` + 7 区块 Markdown/JSON 报告 | 排错报告脱敏边界与 SSE 骨架采样 |
| `client/api-client.js` | `/api/plugins/local-card-agent/*` 同源封装（带 `getRequestHeaders()`） | CSRF 头、Express 路由连通 |
| `client/prompt-assembler.js` | 干净写卡消息体拼装（前/后/深度 `injection_depth` & `injection_order`） | 破限条目落位顺序与 Claude/Gemini 角色兼容 |
| `client/llm-dispatcher.js` | 统一 LLM 调度器（ST 兼容态 `window.fetch` SSE + 自定义 API 后端代理 + 并发限流 + SSE 解析） | **真机高发排查区**：各家反代/破限插件 SSE 数据帧格式兼容、`abort` 信号处理 |
| `client/agent-runner.js` | 多轮工具循环、2 次格式自愈、每步落盘、严格模式确认、停止与续接 | 切屏中断恢复、步数上限 |
| `client/viewport.js` | `visualViewport` 软键盘同步抬升 + 全屏/抽屉/浮窗三态 | Android WebView / SillyDroid / iOS 键盘高度计算 |
| `client/entries.js` | 命令注册表 + Pointer Events 吸边悬浮球 + 顶栏按钮 + 扩展菜单 + 扩展设置抽屉 | ST 宿主 DOM 选择器（`#top-settings-holder` / `#extensionsMenu` / `#extensions_settings2`） |
| `client/onboarding.js` | 0 状态 3 步引导（含一键命令复制 + 失败时一键复制排错报告） | 首次安装引导体验 |
| `client/settings-panel.js` | 设置面板（API/Key、预设破限与 `extensionPrompts` 勾选、只读路径、双导出分家） | 预设条目展示与勾选持久化 |
| `client/chat-view.js` | 极简纯对话视图、100ms 节流 `morphdom` 渲染、AGY 折叠步骤条、`@选文件`、极简输入栏 | 手机端流畅度与滚动体验 |
| `client/workbench.js` | 工作台总控（聚合视图、健康探测、诊断监听生命周期、`destroy()`） | 视图切换与资源销毁 |
| `server/index.mjs` (`server/index.js`) | ST `Server Plugin` 纯 ESM 入口（直连 `bootstrap.mjs`，兼容 ST `"type": "module"`） | ST `plugin-loader.js` 加载兼容 |
| `server/bootstrap.mjs` | Express 路由挂载、安全异步 JSON 解析兜底、`req.user` 鉴权中间件 | 401/413/JSON 解析兼容 |
| `server/user-workspace.mjs` | `req.user.directories.root` 多用户隔离、`assertSafePath`（防 `../` 与 symlink 逃逸）、原子写入 | 路径沙箱安全边界 |
| `server/session-store.mjs` | 会话 `.sessions/<id>.json` 每步原子落盘 | 续接状态持久化 |
| `server/sandbox-tools.mjs` | 全异步沙箱工具集 + `tw_card.py` 白名单与单卡互斥锁 | 零同步 I/O、零通用 Shell |
| `server/llm-proxy.mjs` | 自定义独立 API SSE 转发（Key 内存透传用完即弃、服务端哨兵 `abort`、错误脱敏） | 反代非流式/SSE 兼容、Nginx `X-Accel-Buffering: no` |
| `scripts/enable-server-plugin.mjs` | 双路径探测写垫片 + 备份改 `config.yaml` + `--disable` | Termux / Docker / 多用户安装探测 |
| `scripts/uninstall.mjs` | 防误伤一键彻底卸载（扩展本体 + 后端垫片 + 工作区/缓存 + `settings.json` 单一键），支持 `--dry-run`/`--yes`/`--keep-workspaces`/`--user` | 校验指纹、符号链接保护与零误伤边界 |
| `tests/*.test.mjs` | 7 套 `node:test` 自动化测试（27 项用例，零外部依赖） | 每次修改后必跑回归门禁 |

---

## 4. 新会话防踩坑红线（不可违背）

1. **严禁碰 `.dsh-go/` 与 `GIT_LOCAL.md`**：二者均已由 `.gitignore` 严格排除；**绝不提交、绝不复制 `.dsh-go/` 任何代码、绝不把 `GIT_LOCAL.md` 或任何 Token 写入可提交文件或打印进公开日志**。
2. **严禁调用 ST 主聊天 `Generate()` / `generateQuietPrompt()` / `generateRaw()` / `saveChat()`**；发 `/api/backends/chat-completions/generate` **严禁带 `dryRun: true` 或 `type: 'quiet'`**，**严禁占 `body.tools` / `response_format`**。
3. **严禁拆回模式 A/B、严禁开放通用 Shell（`bash`）、严禁在前端 UI 开放任意服务器存储路径选择、严禁排错诊断导出提供“含密钥”选项或自动上传**。
4. **严禁 API Key 写入 ST `extensionSettings`（会落盘服务端 `settings.json`）或写入 `Server Plugin` 磁盘/日志**。
5. **严禁在 `server/` 使用重型同步阻塞 I/O**；**严禁复制墨月写卡（AFPL v9）或内嵌 TW 原文件**。
6. **区分两个 `NEXT.md`**：本文件是插件源码根进度指针；运行时 `cards/<卡ID>/NEXT.md` 是单卡创作进度摘要。
7. **修改后验证纪律**：任何代码改动后必跑 `node --test tests/*.test.mjs` 与静态红线检查；**未经用户明确指示不擅自 `git push`**。

---

## 5. ST 1.19+ 真机安装与 Phase 1 冒烟验收清单

### 安装步骤（你的酒馆实例）
1. 在 SillyTavern 打开 **扩展（Extensions）→ 安装扩展（Install Extension）**，填入：
   `https://github.com/Sephirah-Malkuth/local-card-agent`
2. 在 SillyTavern 根目录（含 `config.yaml`）运行一行启用命令并**重启一次酒馆**：
   ```bash
   f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"
   ```

### 真机重点验收 4 项（遇到任何异常直接点「一键复制排错报告 (Markdown)」发给新会话）
1. **环境与多用户隔离**：引导第 1 步 `Server Plugin: 正常`、`python3` 状态正确，设置面板只读路径显示正常。
2. **兼容态破限穿透 & 主聊天零污染**：挂上你的静态破限预设与已装破限插件（如双马尾），在插件设置仅勾选破限条目，发多步读写任务（新建含 `<script>` 的 HTML → 读取 → `edit_file` 修改），确认破限正常放行、`<<<LCA_WAIT_TOOL>>>` 即刻截停、主聊天零新增楼层与零 DOM 污染。
3. **自定义独立 API 闭环**：在设置中添加独立 API 测试同一多步任务，确认流式和工具执行正常且服务器 `data/` 下无任何 Key 落盘。
4. **手机端交互**：悬浮球拖拽吸边、全屏/抽屉切换、软键盘弹出抬升、流式不卡顿、点击【停止】或切后台返回后点击【继续执行】无损续接。

---

## 6. 后续阶段路线指针（Phase 1 真机修完后顺序推进）

- **Phase 2（TW 纯 JS 拉取 + 卡库 + 原地热回写免 F5）**：
  - Node.js 原生 `fetch` + 异步 `zlib.gunzip` + 纯 JS POSIX tar 解析器直拉官方 `LiarMTTT/TavernWeave` `.tar.gz`；
  - 已有卡入库（读 `req.user.directories` 存永久只读备份 + 自动合并外部绑定世界书 `worlds/<name>.json`）与从零新建空白卡；
  - 异步 `tw_card.py` 拆包校验 + 懒加载红绿 Diff（>50KB/1500 行上下文 ±5 行折叠）+ 滚动检查点（最多 10 个）+ 冲突三选一 + 原地热回写并立即刷新 ST 角色/世界书内存缓存（免 F5）。
- **Phase 3**：按需零平时负载内建前端体检（复用 30 条报错环形缓冲 + `@前端报错` 单次视口快照）+ 完整 `@` 快捷激活菜单 + 设置内默认关闭的自配 `URL + API` 搜索 + 主/子代理三模式多模型池与并发熔断。
- **Phase 4**：纯对话 ↔ IDE 模式 + TW 直连双轨更新（直接拉取 0 Token / Agent 智能更新提示耗 Token）+ 全端终验。

---

## 7. 新会话一键续接指令（直接复制发给新窗口）

开启新会话并打开工作区 `/root/workspace/基于TW的酒馆内Agent写卡插件/` 后，直接发送：

> 继续维护「本地Agent写卡器（`local-card-agent`）」。请先完整阅读 `NEXT.md` 与 `项目计划书.md`（v3.5），严格遵守全部已拍板架构与红线（勿重复讨论已定方案，勿加回已砍需求，勿碰 `.dsh-go/` 与 `GIT_LOCAL.md`）。Phase 1 代码（含方案 1A 路径锁定、永久脱敏开发排错诊断导出与防误伤一键卸载工具）与 27 项自动化测试已完成。接下来我会把在 SillyTavern 1.19+ 真机实测的反馈或插件导出的「排错诊断报告」发给你，请结合源码定位并修复问题；若需同步推送到 GitHub，本地推送方式见未入库的 `GIT_LOCAL.md`（推送前先向我确认）。
