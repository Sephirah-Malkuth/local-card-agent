# NEXT · 本地Agent写卡器（`local-card-agent`）项目交接与全功能验收手册

> 本文件为「本地Agent写卡器（`local-card-agent`）」的唯一权威进度与真机验收交接手册。
> **核心结论**：**Phase 1 → Phase 1.5 → Phase 2 → Phase 3 → Phase 4 全部代码端模块、真机实测前总检排雷、Antigravity 极简浅色/深色双主题 UI 视觉重塑、第 5 节全部 P0 / P1 / P2-7 代码项、全链路运行态交互/DOM/接口契约/异步竞态专项排雷、Batch 1 ～ Batch 5 修正优化、Batch 6 审计加固与轻量化迭代包、「导出 ▾（PNG / JSON / 源码 ZIP）」三合一导出优化、SillyTavern `v1.20.1` 定向兼容性修复与 TW `v3.3.2` / 无 Python 本地全链路模拟验收、手机真机首轮实测反馈专项修复（含全控件深浅主题隔离、缩小浮窗、实时流式思考/工具流动/粘滞跟底、子代理开关、项目安全删除与 UI 文案去内部术语）、「三模式 API 方案（跟随酒馆当前 API / 酒馆穿透方案 / 自定义独立 API）」，以及「一键重试上一轮与历史节点回退重发」均已落盘收口**，全仓库语法零报错、`node --test tests/*.test.mjs` **124 / 124（22 套测试套件）全部通过**（当前版本 `v0.4.1`）。

---

## 1. 仓库与当前状态快照

- **项目名称 / 插件 ID**：本地Agent写卡器 / `local-card-agent`
- **当前版本**：`0.4.1`（`manifest.json` 与 `shared/constants.js` 一致）
- **作者**：`AnomTokyo`
- **本地工作区根目录**：`/root/workspace/基于TW的酒馆内Agent写卡插件/`
- **GitHub 公开仓库**：`https://github.com/Sephirah-Malkuth/local-card-agent`（`origin` 已绑定，`main` 分支）
- **本地推送说明（仅本地存在、已被 `.gitignore` 严格排除）**：`GIT_LOCAL.md`（**严禁取消忽略或提交进 Git 仓库**）
- **开源协议**：**PolyForm Noncommercial License 1.0.0**（[LICENSE](./LICENSE) 已收录 SPDX 官方全文，与官方 `LiarMTTT/TavernWeave` 同款标准非商业开源许可）
- **只读参考工作区**：`/root/workspace/TW写卡/`（全程严格只读，零改动）
- **当前代码端交付总览（截至 2026-12-27）**：
  - ✅ **Phase 1**：0 状态 ST 1.19+ UI 壳 + 纯 ESM `Server Plugin` + 兼容态主管道 + 防碰撞哨兵截停文本工具协议 + 永久脱敏诊断报告 + 防误伤卸载工具；
  - ✅ **Phase 1.5**：AGY 默认首页 + 可折叠跨工作区会话管理 + 分级/三级菜单设置 + 多方案 API / `/llm/models` 拉取模型 / 6 项空默认可调推理参数 + 常驻滚动防回顶 + 预设全选/全不选 + 兼容态破限穿透手机真机实测通过；
  - ✅ **Phase 2**：纯 JS 异步 `.tar.gz` 官方 TW 拉取器（零 npm、零 `git`/`tar`、零同步压缩，支持 PAX 长路径）+ 纯异步 Node.js PNG `chara`/`ccv3` 读写与结构校验兜底（解决 Termux 无 `python3`）+ 卡库双起点（已有卡入库永久只读原卡备份并自动合并外部绑定世界书 / 从零新建 CCV3 空白卡）+ 单卡 ≤10 个滚动检查点与时光倒流 + 懒加载红绿 Diff（>50KB/1500 行自动 ±5 行上下文折叠）+ HTTP 409 冲突三选一与原地热回写免 F5；
  - ✅ **Phase 3**：零平时负载按需前端视口体检（仅 2 个被动错误监听 30 条环形缓冲、零 `MutationObserver`、零平时 DOM 扫描）+ 完整 `@` 快捷激活菜单（`@选文件`/`@最近试玩`/`@前端报错`/`@当前世界书`/`@MVU状态`，全部只读并附 Token 估算）+ 主/子代理三模式多模型池（跟随 / 固定方案 / 多模型池，`spawn_subagent` 硬限深度 1 + 统一并发限流 + `AbortController` 级联熔断）+ 默认关闭的自配 `URL + API Key` 联网搜索（`web_search`，未开启不暴露、Key 仅存浏览器 `localStorage` 内存透传零落盘）；
  - ✅ **Phase 4**：纯对话 ↔ IDE 一键双视图（手机顶部分段标签 `对话 | 文件 | Diff | 检查点`，宽屏经典三栏 + 源码编辑 + 检查点时光机）+ TW 官方直连双轨更新（轨道 1 默认 0 Token 含 `.tw-backup` 备份、`AGENTS.md` 用户区保留与 `check-client.mjs` 自检自动回滚；轨道 2 Agent 智能更新弹窗醒目提示耗 Token 并隔离暂存发起迁移会话）+ 全套红线静态审计；
  - ✅ **真机实测前总检排雷（结构审查 + 代码深审 + 全链路数字模拟）**：修复了真实 Node 18/20+ Express 下 `req.on('close')` 提前掐断自定义 API SSE 流、`./.meta.json` 与 `./.backups/original.png` 绕过保护目录守卫、Termux/Docker 符号链接根目录 `list_files`/`search_files` 相对路径异常、5000 行大文件分散改动 Diff 退化（升级精确 Myers O(ND) 算法）、ST 世界书 `null` 变 `0`/重复 `uid`/扩展字段无损往返、PNG `iTXt` 块与对象型 `character_book.entries` 兼容、IDE 截断大文件只读锁防覆盖截断、TW 双目录布局与原子替换锁、子代理池容错与中止传播、`onboarding`/`settings`/`chat`/`ide` 销毁守卫与 XSS/循环 MVU 防护等 18 项实锤缺陷，新增 `tests/digital-simulation.test.mjs` 全链路数字模拟套件；
  - ✅ **UI 视觉体系重塑（Antigravity 极简浅色/深色双主题）**：
    - 全面重写 `style.css`：全部 CSS 变量严格隔离于 `.lca-shell` / `.lca-shell[data-theme="dark"]`（零 `:root` 泄漏、零 `backdrop-filter: blur()`，彻底防止被 SillyTavern 深色宿主皮肤串色），新增统一 `1.5px` 单色细线内联 SVG 图标库 `client/icons.js`（零 Emoji）；
    - 顶栏改为 52px 极简结构（彩色徽标 + 浅描边 API 方案下拉胶囊 + 设置/刷新/窗口形态/**右上角日间月亮·夜间太阳主题切换键**/关闭，已去除头像圈）；
    - 首页采用无边框细线导航 + `项目列表 ∨` 分组工作区会话树（蓝芯浅蓝光晕圆点 + 紧凑相对时间 + `···` 轻量菜单）+ 底部双层柔边大圆角悬浮输入盒；**「TW 官方工作区与双轨更新」已从首页移回「设置」二级子页**；
    - 首页与对话底部输入栏统一升级：`+` 号菜单支持**上传本地文本附件**（`client/attachment-upload.js`）与 `@` 快捷引用；新增单行**思考档位选择器**（默认 `AUTO` 不发送思考参数 + `low` / `medium` / `high` / `xhigh` / `max` 共 6 档）；盾形图标绑定真实**工具读写权限档位**（`workspace_auto` 工作区自动放行 / `strict` 严格确认模式 / `read_only` 纯只读问答）；纯黑圆形白色箭头发送键（**默认点击按钮发送，键盘回车仅换行**）；
  - ✅ **全链路运行态审计、DOM 防重建与接口契约排雷（2026-12-27）**：
    - **零重建保焦/IME 稳定**：重构 `home-view.js` 底部输入盒为常驻 DOM（弹层开关、模型拉取、`loadData` 均绝不销毁 `<textarea>`，并接入实时环状上下文更新）；`home-view` / `chat-view` 模型选择器在异步 `/models` 拉取期间原位保留搜索框不失焦；`ide-view.js` 保存源码与静默重载原位保留编辑器 `<textarea>` 滚动与光标；`settings-panel.js` API Key 显示/隐藏、拉模型列表与顶栏切主题不再销毁正在编辑的表单；
    - **全局浮层互斥、软键盘防抢滚与流式稳定**：打通 `workbench` 顶栏方案弹层 ↔ `home`/`chat`/`ide` 底栏弹层 ↔ 会话 `···` 菜单的互斥关闭与 `Escape` 逐级拦截；聚焦输入框自动收起弹层；`@` 自动弹出仅在行首或空白后触发；修复手机 `visualViewport` 滚动时反复强拉回底及弹层顶部裁切；`chat-view.js` 补全 `rAF`/节流清理、完成后保留上滑滚动位置与用户展开的工具步骤条、发送连点防重锁与环状 SVG 原位属性更新；
    - **前后端契约与中止竞态闭环**：`agent-runner.js` 与 `chat-view.js` 严格模式确认弹窗接入 `AbortSignal` 彻底消除停止死锁，支持运行中实时切换 `read_only`/`strict` 与媒体水合中止；`card-library.mjs` & `diff-view.js` 实现二进制资产免乱码/免 Myers 行 Diff 与仅上传自定义封面时 `hasChanges` 准确上报；`session-store.mjs` 二次落盘保留 `lca-media://` 图片宽高与总大小预算守卫；`llm-dispatcher.js` 修复 Anthropic 对象型 SSE 错误帧 `[object Object]`；补齐 `workbench`/`home`/`ide`/`card-library`/`diff`/`settings` 异步序列号与销毁守卫、`sandbox-tools.mjs` 单文件搜索与 `edit_file` 4MB/目录防护、`api-client.js` 非 JSON 2xx 拦截、`storage.js` 删空方案回退及 `/llm/models` 断连取消；在 `tests/digital-simulation.test.mjs` 新增 `SIMULATION 7 / 8 / 9`；
  - ✅ **v0.4.0 → 下一阶段修正修复与优化实施（Batch 1 ～ Batch 5，2026-12-27，84 / 84 全绿）**：
    - **Batch 1（P0 安全与代理加固）**：新建 `server/net-guard.mjs` 统一 SSRF 防护（无条件拦截云元数据、链路本地与 IPv4-mapped IPv6、异步 `dns.promises.lookup` 全记录校验、手动重定向最多 3 跳且跨源剥离 `Authorization`/`X-API-Key`；默认 `LCA_SSRF_POLICY=allow_private`，支持 `allow_loopback`/`strict` 与 `LCA_PROXY_ALLOWLIST`，并在 `/health` 只读透出 `ssrfPolicy`）；收敛 `web_search` 鉴权为单通道 `authMode`（`bearer` | `x-api-key` | `body`，默认 `bearer`，GET+`body` 返回 400），全链路贯通 `constants`/`storage`/`agent-runner`/`settings-panel`/`web-search`；
    - **Batch 2（P1 PNG 异步解压与世界书 0–7 权威映射）**：`server/png-card.mjs` 新增流式异步限长解压 `inflateBufferBoundedAsync`（`zlib.createInflate()` 零 `*Sync` 阻塞，边解压边限长拦截 40MB 解压炸弹 413 `CARD_TOO_LARGE`），全面支持 `zTXt` 与压缩 `iTXt`（优先级 `tEXt > iTXt > zTXt`），`readCardFromPngBuffer` 升级为 `async` 并同步加 `await` 到全仓调用点；严格按 SillyTavern `world-info.js` 真实枚举（`0=before_char, 1=after_char, 2=before_an, 3=after_an, 4=at_depth, 5=before_em, 6=after_em, 7=outlet`）实现世界书无损双向转换与 `compileSrcToCard` 缺失 `extensions.position` 自动回填；
    - **Batch 3（P1 核心 Agent 能力补齐）**：① `context-meter.js` 移除写死的 `1250`，改为基于 `buildBaseSystemPrompt` 实时动态估算 System Prompt Token；② 新增只读沙盒工具 `test_regex`（`client/regex-tester.js`，一次性 Blob Web Worker + 1000ms 硬超时强杀 + `AbortSignal` 级联中止 + 零宽死循环防护 + CSP 禁用 Worker 时严禁回退主线程，`read_only` 模式亦可用）；③ 新增双层长会话上下文自动折叠与压缩（`client/context-compactor.js` + `POST /sessions/:sessionId/archive`：72% 触发零 Token 非破坏性只读输出折叠；85% 或上游报上下文超长时自动归档至 `.sessions/<sid>.archive.<ts>.json` 并生成 LLM/零 Token 确定性兜底摘要，`deleteSession` 同步清理归档且列表自动过滤 `.archive.` 文件）；
    - **Batch 4（P2 体验打磨与死代码清理）**：① 新增自定义写卡附加指令（上限 8000 字，诊断报告严禁泄露正文）与 100% 原创轻量 CCV3 兜底清单（安装官方 TW 后自动退让，收纳于设置二级子页折叠区，引导第 2 步拉取失败提供一键启用）；② 引导页步骤 1 升级为 4 环境标签（Termux / Windows PowerShell / Linux-macOS / Docker）+ 分步状态诊断卡片，`scripts/enable-server-plugin.mjs` 新增只读 `--check` 参数；③ 彻底清理未使用的 `extensionPrompts` / `listExtensionPrompts` / `selectedExtensionPromptKeys` 死代码（保留 `probeStCapabilities().hasExtensionPrompts` 探针与老配置文件导入静默兼容）；
    - **Batch 5（P3 单体大文件模块化拆分）**：逐个拆分 `server/card-library.mjs`（→ `server/card-library/{worldbook-codec,src-codec,diff-engine,st-sync}.mjs`）、`client/chat-view.js`（→ `client/chat/{message-renderer,at-popovers}.js`）、`client/settings-panel.js`（→ `client/settings/{dom-helpers,api-pages,presets-tw-pages,subagent-search-page,agent-ui-storage-pages}.js`），原文件完整保留全部具名导出与零重建保焦/浮层互斥行为。
  - ✅ **Batch 6（审计加固与轻量化迭代包，2026-12-27，93 / 93 全绿）**：
    - **P0 性能缓存与归档过滤**：`server/png-card.mjs` 新增纯异步 `readCardMetadataFromPngFile`（`fs.open` 跳过 `IDAT` 多兆像素块直读 `chara`/`ccv3`）；`server/card-library/st-sync.mjs` 为 `listStCharacters` 建立 `(mtimeMs, size)` 轻量元数据缓存与单次 `worldsDir` 批量检测，`client/card-library-view.js` 切到「酒馆卡入库」页签才懒拉取；修复 `server/routes/workspaces.mjs` 漏过滤 `.archive.` 导致活跃会话数虚增，并为 `server/session-store.mjs` 会话摘要读取加上 `(mtimeMs, size)` 缓存与变更自动失效；
    - **P0 长循环可重复压缩**：将 `client/agent-runner.js` 单次锁定 `compactedThisRun` 升级为带 `CONTEXT_COMPACT_COOLDOWN_STEPS`（3 步）冷却的可重复压缩与按步隔离的上游溢出兜底；修复 `client/context-compactor.js` `selectCompactionSplit` 在“单条用户输入 + 多步工具调用”长链下的死区（保留用户核心目标并归档早期成对工具调用）；
    - **P1 引导与 CI**：`client/st-bridge.js` 为非 `openai` 主 API 标记结构化错误码 `ST_MAIN_API_UNSUPPORTED`，在 `onboarding.js` 第 3 步、`workbench.js` 顶栏弹层与 `chat-view.js` 报错条提供前置警示与一键跳转自定义 API；新增零依赖 `.github/workflows/test.yml`（Node 20/22 自动运行 `node --test tests/*.test.mjs`）；
    - **零 Token 静态预检 + 世界书触发模拟**：新建 `server/card-library/card-linter.mjs`，内置 manifest 断链文件硬拦截（根治 `src-codec` 缺文件静默清空写回风险）、局部正则语法编译检查、`<script>`/`<style>` 未闭合阻断、世界书单字/未拆分逗号串误触发词、损坏宏与白名单块标签提示，外加 0 Token 世界书触发模拟（`POST /cards/:ws/simulate-worldbook`）与「一键带问题交 Agent 修复」闭环；
    - **Diff 单文件撤销 + 纯 Node `.zip` 重卡逃生舱**：新增 `POST /cards/:ws/diff/revert-file`（支持单文件回退至 `.baseline/`、删新增文件、清待应用自定义封面）与 `server/card-library/zip-exporter.mjs`（`GET /cards/:ws/export-zip`，纯异步 `deflateRaw` + `crc32` + UTF-8 文件名，严格仅含 `src/` 零 `.sessions`/`.backups`/`.checkpoints` 泄漏），卡库新增导出与「复制脱敏路径」按钮（随后在下方三合一导出中升级收拢为「导出 ▾」）；
    - **协议宽容解析 + 单点快修 + 去重瘦身**：`shared/tool-protocol.js` 支持剥离外层 Markdown 围栏、兼容全角冒号、支持防碰撞自定义 EOF 后缀（如 `<<<LCA_ARG:content:EOF1>>>`）并坚持拒收截断块；新增 `GET /cards/:ws/quick-targets` 与「单点快修（开场白 / 世界书 / 正则）」+ IDE「AI 快修」按钮（附带全文跳过全库扫描 1 轮直达修改）；新建共享模块 `client/composer-popovers.js` 消除 `home-view.js` 与 `chat/at-popovers.js` 约 500 行重复代码；顺带修复 `client/chat-view.js` 调用异步 `createChatChangeSummaryCard` 漏加 `await` 的真实缺陷。
  - ✅ **定向功能优化 · 三合一导出「导出 ▾（PNG / JSON / 源码 ZIP）」（2026-12-27，97 / 97 全绿）**：
    - **后端统一只读导出引擎（`server/card-library/card-exporter.mjs` + `zip-exporter.mjs` + `routes/cards.mjs`）**：新增统一路由 `GET /cards/:workspaceId/export?format=png|json|zip`（非法 `format` 返回 `400 INVALID_EXPORT_FORMAT`），完整保留旧路由 `GET /cards/:workspaceId/export-zip` 与 `exportWorkspaceSrcZip`/`buildZipBufferAsync` 具名导出向后兼容；全程严格只读无副作用（零创建目录、零修改酒馆 `characters/`/`worlds/`、工作区 `src/`、`.baseline/`、`.meta.json` 与检查点），零隐私泄漏（严禁包含 `.sessions/`、`.backups/`、`.checkpoints/`、`.baseline/`、`.meta.json` 或密钥）；
      - `format=png`：导出前运行 `lintWorkspaceManifestLinks` + `compileSrcToCard` + `lintCompiledCard`，仅阻断错误返回 `400 CARD_VALIDATION_FAILED`，仅有警告正常放行并仅通过响应头 `X-LCA-Lint-Warnings` 回传纯数字计数；按 `.backups/custom-cover.png` → 绑定酒馆原卡最新 PNG → `.backups/original.png` → `.backups/cover.png` → `createMinimalPngBuffer()` 严格只读优先级解析封面，双写 `chara`（V2）+ `ccv3`（V3）块无损打包完整世界书（0–7 映射）、`regex_scripts`、`tavern_helper` 与 `residual`；
      - `format=json`：同校验策略输出 V2/V3 双兼容标准 JSON（不含封面像素）；
      - `format=zip`：允许半成品（即使存在校验错误或缺少 `card.json`）随时导出纯 `src/` 目录树逃生交接至电脑端 IDE / Vibe Coding；
    - **前端 API 与「导出 ▾」收拢下拉菜单（`client/api-client.js` + `client/export-menu.js` + `card-library-view.js` + `diff-view.js` + `ide-view.js` + `workbench.js` + `style.css`）**：新增 `downloadCardExport(workspaceId, format)`（保留 `downloadCardSrcZip` 兼容封装），将卡库与 Diff 页独立的「导出源码 ZIP」收拢为紧凑的 **「导出 ▾」** 下拉浮层（固定 3 项清晰区分「PNG 成品卡 / JSON 成品卡 / 源码 ZIP 开发源码」），完整接入同屏及跨视图浮层互斥、点击外部与 `Escape` 关闭、下载期按钮防连点禁用、不重置 `.lca-scroll` 滚动位置、成品导出含 warning 温和提示与 360px 窄屏/深浅双主题 `.lca-shell` 样式隔离，并保留卡库「复制路径」按钮；新增 `tests/tri-format-card-export.test.mjs` 全链路验收测试。
  - ✅ **定向兼容性修复、排错诊断包加固与本地全链路模拟验收（对照 SillyTavern `v1.20.1` + 官方 TavernWeave `v3.3.2`，2026-12-27，103 / 103 全绿）**：
    - **ST 通道思考与系统提示词字段对齐（`client/st-bridge.js`）**：对照 ST `v1.20.1` `public/scripts/openai.js`（L2858）与 `src/endpoints/backends/chat-completions.js`（L253/359/499/579/1147/2356/2596/2619），在 `buildStGeneratePayload` 补齐 **`include_reasoning`**（显式非空 `reasoning_effort` 或 `oai.show_thoughts === true` 时传 `true`，`AUTO` 留空时忠实透传 `Boolean` 值 `oai.show_thoughts`，并保留 `show_thoughts` 兼容老拦截器），同时补齐 ST 1.19+/1.20.1 统一后的 `use_sysprompt`（兼容旧键 `claude_use_sysprompt`/`use_makersuite_sysprompt`）与 `vertexai_*` 鉴权字段透传；逐源核验 `claude` / `makersuite` / `vertexai` / `openai` / `custom` 均不误拒或冲突我们附带的 `reasoning_effort` / `thinking` / `thinkingConfig`；
    - **工作台 `z-index` 层级冲突修复 + 360px 窄屏 & ST 宿主样式隔离体检（`style.css` + `client/workbench.js`）**：保持 `.lca-orb: 9990`（高于顶栏 `3005`/`4005`、低于弹窗 `9999`），将 `.lca-backdrop` 升至 `10010`、`.lca-shell` 升至 `10011`（安全压过 `.swipe_left`/`9999` 与 `.ui-front`/`10000`，低于 `.popup .popper-modal`/`29999`）；补齐对 ST 全局 `input[type="checkbox"]`/`select`/`code`/`a`/`hr`/`textarea:focus-visible` 的 `.lca-shell` 样式防御，修复 360px 窄屏顶栏方案胶囊与 `envPopover`（`left: 48px` → `12px`）、底栏长模型名挤压思考档位按钮裁切、聊天顶条长工作区徽标与 IDE 编辑头换行溢出，新增 `@media (max-width: 420px)` 紧凑适配；
    - **ST `v1.20.1` 热回写事件与 `worldInfoCache` 缓存刷新闭环（`client/st-bridge.js` + `server/card-library/st-sync.mjs`）**：对照 ST `v1.20.1` `public/script.js`（L1332, L10353）、`public/scripts/world-info.js`（L1050, L2083, L2109, L4425, L4442）与 `src/endpoints/worldinfo.js`（L154），核实 `CHARACTER_EDITED`（`{ detail: { id, character } }`）与 `WORLDINFO_UPDATED`（`name, data`）签名完全一致，并修复 `loadWorldInfo` 命中陈旧 `worldInfoCache` 不重拉的实锤隐患——通过 `/api/worldinfo/get` 直读磁盘最新 JSON 并调用 ST 官方 `ctx.saveWorldInfo(worldName, freshData, true)` 立即刷新 `worldInfoCache`（同步配合 `ctx.reloadWorldInfoEditor(worldName, false)` 且避免重复 emit），同时将 `st-sync.mjs` 写盘世界书缩进由 2 空格对齐为 ST 原生 4 空格，彻底杜绝后续热回写哈希漂移误报 409；
    - **离线单测、排错诊断包盲区补强与本地全链路模拟闭环**：为 `client/api-client.js` 接入统一 `setApiDiagnosticsSink(diagnostics)`（将 TW 拉取/更新、入库/热回写、三合一导出、`/llm/models` 等全部后端 API 非 2xx/网络异常纳入排错报告，不再被 UI toast 静默吞掉），并在 `diagnostics.js` + `llm-dispatcher.js` 补齐 `model`/`reasoningEffort`/`includeReasoning`/`streamChars`/`reasoningChars`/`chunkCount`/`code`/`status`/`ssrfPolicy`/`stShowThoughts` 排错元数据（严守永久脱敏零正文/零密钥）；新增离线测试套件 `tests/st-v120-compat.test.mjs` 与 `diagnostics.test.mjs` 真实故障用例；在隔离 `/tmp` 完成**真实官方 `LiarMTTT/TavernWeave` `v3.3.2`（541 文件 / 24 技能）双轨更新 + `check-client.mjs` 自检 + 回滚模拟**，以及**屏蔽 `python3`（模拟 Termux 无 Python）真实 Node HTTP 路由全链路模拟**（入库 → 改源码 → `run_tw_card check` 纯 Node 兜底 + 静态预检 + 世界书模拟 → 单文件撤销 → 三合一导出 PNG/JSON/ZIP 读回 → 409 冲突三选一全覆盖 → 原地热回写零副本 → 检查点时光机与永久原卡还原）。
  - ✅ **真机实测反馈专项修复（输入框黑底隔离 + 真正缩小浮窗 + 实时流式思考/工具流动/粘滞跟底 + 流畅度优化，2026-12-27，108 / 108 全绿）**：
    - **全工作台与设置页 ST 宿主深色皮肤穿透根治（`style.css`）**：针对 `:where(.lca-shell)` 零特异性及单类名控件被 ST 深色皮肤全局样式击穿问题，为 `.lca-shell` 内的全部输入框（`input` / `textarea` / `select` / `option` / `checkbox` / `radio` 及 `::before`/`::after`）、按钮（`.lca-menu-item` / `.lca-btn` / `.lca-tab-btn` / 图标与弹层按钮）、卡片/折叠块/勾选行（`.lca-card` / `details.lca-fold` / `summary` / `label.lca-check-item`）与代码框（`pre` / `.lca-code-box`）全面加固 `.lca-shell` 高特异性锁色，彻底消除首页、对话与设置全部子页面的黑底穿透；
    - **Agent 子代理总开关（`client/storage.js` + `client/agent-runner.js` + `client/context-meter.js` + `client/diagnostics.js` + `client/settings-panel.js` + `client/settings/subagent-search-page.js`）**：新增 `subagent.enabled` 总开关（默认 `true` 兼容旧配置）；在设置「子代理模型池与联网搜索」页一键开关，关闭时自动收起策略与模型池表单、不再向 Agent 工具协议暴露 `spawn_subagent` 与模型池说明、减少系统提示词 Token、并在运行时纵深拦截；
    - **卡库与首页项目安全删除 + 孤儿卡提示（`server/routes/workspaces.mjs` + `server/session-store.mjs` + `client/api-client.js` + `client/card-library-view.js` + `client/home-view.js` + `client/workbench.js`）**：新增全异步 `DELETE /workspaces/:workspaceId`（单卡锁保护、禁删默认沙箱 `_sandbox`、符号链接防越权与多用户隔离、清理会话摘要缓存、绝不触碰酒馆 `characters/` 与 `worlds/`），同时补齐 `stAvatarExists` 孤儿卡状态检测与 `session-store.mjs` `meta.reasoning` 落盘保留；前端在「卡库与工作区」与首页「项目列表」双入口提供带防误触二次确认弹窗的删除功能（支持 `Escape` 取消，删除当前活动工作区自动回退 `_sandbox` 并刷新侧栏），并在卡库标注「酒馆原卡已移除」；
    - **浮窗模式在手机端真正缩小生效（`client/viewport.js` + `style.css` + `client/workbench.js` + `client/icons.js` + `client/settings/agent-ui-storage-pages.js`）**：移除 `viewport.js` 中 `vv.width < 640` 将 `FLOATING` 静默强转回 `FULLSCREEN` 的限制，改为全端真正缩小悬浮（手机 `360×650` 缩小至 `min(318px, 100dvw-36px) × ~60%` 高度、桌面缩小至 `520×580`，首次切入自动居中定位、软键盘自动收拢防遮挡、顶栏增加居中拖拽短杠与 `rAF` 丝滑拖动边界钳制）；顶栏形态按钮升级为全屏/抽屉/浮窗 3 套独立 SVG 图标 + 1.5s 轻提示浮签，文案统一称呼为「浮窗」；
    - **对话实时流式更新、思考过程、工具流动与重开保活（`client/chat-view.js` + `client/chat/message-renderer.js` + `client/agent-runner.js` + `client/llm-dispatcher.js` + `shared/tool-protocol.js` + `client/workbench.js` + `client/ide-view.js`）**：
      - 根治“等待中看不到更新、关掉重开才看到完整对话”双根因：① 修复先改 DOM 撑高再测 `isNearBottom()` 导致假流式/大块输出永久丢跟底的缺陷，改为**DOM 变更前采样 `sampleShouldFollowBeforeMutation()` + `lastKnownScrollTop` 比对**，既保证内容暴涨丝滑跟底又严格尊重用户手动上滑；② 修复 `workbench.open()` 再次打开时把正在运行或已完成的 `chat`/`ide` 视图强行踢回 `home` 并销毁 `chatViewInstance` 的问题，改为保留已挂载视图并通知 `onWorkbenchReopened()`；
      - 完整接入 `onReasoningDelta`（原生 `reasoning_content`/`reasoning`/`thinking`/`thought`、数组型 `content[].thought` 与 Anthropic `thinking` 块）及工具块外层 `<think>`/`<thinking>`/`<thought>` 标签提取，实时渲染可折叠思考流卡片（流式纯 `textContent` 更新零 `morphdom`）并随 `meta.reasoning` 持久化到会话历史；
      - 新增每轮轻量脉动阶段状态条（`.lca-live-status`，含 `1s` 单文本节点耗时跳动，消除假流式长等待死寂感），流式解析 `<<<LCA_TOOL_CALL>>>` 实时显示目标工具名/路径与字数增长，每步工具调用流动记录实时渲染并保留；
    - **UI 文案去内部黑话净化（`client/settings-panel.js` + `client/settings/*.js` + `client/card-library-view.js` + `client/onboarding.js` + `client/entries.js`）**：全面清理用户界面中残留的内部设计文档术语（`方案 1A`、`导出 1`/`导出 2`、`起点 1`/`起点 2`、`轨道 1`/`轨道 2`、`层级收纳`、`双导出彻底分家`、`Antigravity`/`AGY`、`安全沙箱红线`、`纯血`、`Mobile-First` 等），统一改写为自然直观的产品文案，并补充自动化防泄漏单测门禁；
    - **移动端运行态流畅度优化、退出会话圆环归零 & 跨工作区 404 消除（`client/viewport.js` + `client/chat/message-renderer.js` + `client/context-meter.js` + `client/home-view.js` + `client/chat-view.js` + `client/storage.js` + `style.css`）**：`viewport.js` 缓存视口值并 `rAF` 合帧消除 `visualViewport.scroll` 高频回流；全屏模式移除 56px GPU 大阴影、滚动区启用 `contain: layout style`；`renderSafeMarkdownHtml` 新增 80 条 LRU 缓存与 `updateBubbleContentIncremental` 去重；`context-meter.js` 缓存 `buildBaseSystemPrompt` Token 估算，并新增 `hasActiveSession` 区分「已退出会话 / 首页」与「会话内」，退出会话回到首页时环形指示器与进度条严格归零（仅在首页输入草稿/加附件时按待发量递增，系统/预设基底仅作参考明细）；手机窄屏跳过重建不可见桌面侧栏；`storage.js` 切换 `activeWorkspaceId` 时自动清空过期 `activeSessionId` 消除 `SESSION_NOT_FOUND` 404 诊断噪音；新增 `tests/mobile-ux-and-streaming.test.mjs`。
  - ✅ **三模式 API 方案升级：新增「酒馆穿透方案（直接拉取酒馆本体插头连接配置）」并与「跟随酒馆当前 API / 自定义独立 API」清晰区分（2026-12-28，120 / 120 全绿）**：
    - **原生读取酒馆「插头 → 连接配置」（`client/st-bridge.js` + `client/storage.js` + `client/llm-dispatcher.js` + `client/agent-runner.js` + `client/diagnostics.js`）**：严格只读拉取 `SillyTavern.getContext().extensionSettings.connectionManager.profiles`（自动过滤并提示非 Chat Completion 或已排除连接），无需用户在插件内重复填写；完整支持经典 ST 1.19–1.20.1 连接配置（`secret-id`、`api-url`、命名 `proxy` 反代预设、`openrouter-providers`、`prompt-post-processing`、`additional-parameters`）与 ST 新版原子 `custom-connection` 快照（`custom_auth` + `custom_include_*`），同时支持按连接配置独立保存仅作用于本插件的局部模型覆写与 6 项空默认参数（`stProfileOverrides`，绝不修改酒馆全局配置或连接配置）；统一经 `window.fetch('/api/backends/chat-completions/generate')`（串行并发 1）发出，100% 穿透双马尾等请求拦截插件且排错诊断永不泄露 `secret_id`/`proxy_password`；
    - **全链路 UI 清晰区分三种模式（`client/settings-panel.js` + `client/settings/api-pages.js` + `client/settings/presets-tw-pages.js` + `client/settings/subagent-search-page.js` + `client/settings/agent-ui-storage-pages.js` + `client/workbench.js` + `client/composer-popovers.js` + `client/onboarding.js`）**：在设置 API 页（单一 `<select>` 下拉栏直接选用 +「刷新酒馆配置」，无多余手填表单）、顶栏方案下拉、底部模型选择器、子代理方案池、预设破限说明与引导第 3 步均用醒目小字/括号区分三种模式——① **跟随酒馆当前 API**（穿透双马尾等拦截插件 · 自动跟随当前插头 · 免配置）、② **酒馆穿透方案**（直接拉取酒馆本体「插头 → 连接配置」已保存方案 · 穿透双马尾等拦截插件 · 复用该方案对应 Key 与地址 · 不改酒馆全局设置）、③ **自定义独立 API 方案**（独立 Base URL + 浏览器本地 Key · 不穿透双马尾等拦截插件 · 静态预设破限条目仍生效）；配套 `tests/st-profile-mode.test.mjs` 全链路端到端模拟。
  - ✅ **对话一键「重试上一轮」与历史节点「从此重跑 / 编辑重发」（2026-12-28，124 / 124 全绿，纯前端改动免重启酒馆）**：
    - **会话精准回退与重试引擎（`client/agent-runner.js`）**：新增 `isRealUserMessage` / `findLastRealUserMessageIndex` / `extractEditableUserText`、`rewindSession` 与 `retryLastTurn`，严格跳过内部 `tool_result` / `format_correction` / `compaction_summary` 定位真实用户轮次；回退时经既有 `POST /sessions/:sessionId/step` 原子截断落盘、清空过期 `lastUsage` 与 `resumeState` 并重算 `stepCount`，「重试上一轮 / 从此重跑」原样保留该条消息附件与 `lca-media://` 图片引用并自动水合重跑，且绝不改动磁盘工作区源码；
    - **紧凑消息操作条与防误触（`client/chat/message-renderer.js` + `client/chat-view.js` + `style.css`）**：末尾助手回复下与顶部续接横幅并排新增「重试上一轮」一键丢弃残缺/截断回复重跑；每条真实用户消息下新增「从此重跑」「编辑重发」（最新轮一步触发，更早历史轮采用原地二次点击确认 + 点空白取消防手机滑屏误触，运行中自动禁用），样式严格限定 `.lca-shell` 内（零 `:root` / 零 `backdrop-filter`）；新增 `tests/session-rewind-retry.test.mjs`（全仓 **124 / 124** 全绿）。

---

## 2. 已坚守的全部核心架构红线（经自动化红线审计门禁验证）

1. **绝不触碰 `.dsh-go/` 与 `GIT_LOCAL.md`**（二者继续保持 `.gitignore` 严格排除，零改动、零引用）。
2. **绝不调用 ST 主聊天 `Generate()` / `generateQuietPrompt()` / `generateRaw()` / `saveChat()` / `substituteParams()`**；发 `/api/backends/chat-completions/generate` 绝不传 `dryRun: true` / `type: 'quiet'` / `body.tools` / `response_format`。
3. **后端 `server/` 零同步阻塞 I/O**：全仓库 `server/` 严格采用 `node:fs/promises`、流式异步 `zlib.createGunzip`/`zlib.createInflate`、异步 `zlib.deflate`/`zlib.deflateRaw` 与异步 `execFile`（零 `*Sync` 调用），严禁开放通用 Shell（`bash`）。
4. **API Key（自定义模型 + 可选联网搜索）严格仅存浏览器 `localStorage`**：服务端 `extensionSettings` 强制剥离任何 `apiKey` 字段，后端代理仅单次请求内存透传、用完即弃、错误脱敏、零落盘、零日志。
5. **联网搜索默认关闭**：`webSearch.enabled === false` 时绝不向 Agent 协议暴露 `web_search`（彻底零搜索出网）。
6. **方案 1A 存储锁定 & 双导出彻底分家**：前端不开放任意服务器路径选择；排错诊断报告永久强制脱敏（无“含密钥”选项）。
7. **前端体检平时零 DOM 扫描、零 `MutationObserver`**：仅在触发 `@前端报错` 或按需检查时单次只读扫描最近 1–3 楼可见视口。
8. **设置页坚持分级折叠收纳 + 空默认推理参数 + 常驻 `.lca-scroll` 防回顶 + 极简对话输入栏**（输入框 + `@` + 发送/停止）。

---

## 3. 完整代码目录与模块索引

| 路径 | 职责 |
| :--- | :--- |
| `manifest.json` / `index.js` / `style.css` | ST 1.19+ 扩展清单（`v0.4.1` + 生命周期钩子）、单例入口、Antigravity 极简浅色/深色隔离样式（`.lca-shell` 作用域、零模糊） |
| `client/icons.js` / `client/attachment-upload.js` / `client/context-meter.js` | 统一 `1.5px` 单色细线内联 SVG 图标集、本地文本附件读取估算器与底栏环状上下文/总 Token 查看器 |
| `shared/constants.js` | 全局配额（检查点 10、大文件 Diff 50KB/1500 行 ±5 折叠、子代理深度 1、搜索 8000 字截断）、三模式渠道常量 `CHANNEL_MODES`（`st`/`st_profile`/`custom`）、工具开关解析 `resolveEnabledTools`、空默认推理参数工具 |
| `shared/tool-protocol.js` | 防碰撞纯文本工具协议、跨 chunk `createSentinelScanner`、支持 `spawn_subagent`（含模型池提示）与按需暴露的 `web_search` |
| `client/st-bridge.js` | ST 1.19+ 能力探测、预设条目读取、只读拉取酒馆原生插头连接配置 `listStConnectionProfiles` 与代理预设 `hydrateStProxyPresets`、`buildStGeneratePayload` / `fetchStChannelModels`（支持原生 `secret_id`/`custom_auth`/反代预设且零修改 ST 全局设置）、只读 `readMvuVariablesSnapshot`、原地热回写免 F5 缓存刷新 `refreshStCachesAfterApply` |
| `client/storage.js` | `extensionSettings` 非敏感偏好 + `localStorage` 本地密钥分仓（选中的酒馆连接配置 ID + 插件局部覆写 `stProfileOverrides` 零 Key + 自定义独立 API Key + `webSearchApiKey` 强制零落盘）、子代理总开关/策略/模型池与 `workbenchViewMode` |
| `client/frontend-inspector.js` | Phase 3 零平时负载按需前端视口体检器（30 条错误环形缓冲、单次扫最近 1–3 楼布局溢出/破图/同源 iframe/异常资源，零 `MutationObserver`） |
| `client/diagnostics.js` | 纯内存环形缓冲 + 永久脱敏 + 去内容 SSE 骨架 + 7 区块排错报告（含子代理/搜索/视图元数据脱敏摘要） |
| `client/api-client.js` | 同源 `/api/plugins/local-card-agent/*` 全量封装（`health`/`workspaces`/`sessions`/`tools`/`web-search`/`llm`/`tw`/`cards`，含三合一导出 `downloadCardExport` 与兼容 `downloadCardSrcZip`） |
| `client/prompt-assembler.js` | 干净写卡消息体拼装（前/后/深度 `injection_depth` & `injection_order`、子代理系统角色、5 类 `@` 只读引用块格式化） |
| `client/llm-dispatcher.js` | ST 兼容态 `window.fetch` SSE + 自定义独立 API 代理统一调度器（主/子代理共享串行 1 / 并发 2–3 限流器） |
| `client/agent-runner.js` / `client/regex-tester.js` / `client/context-compactor.js` | 多轮工具循环、2 次格式自愈、每步落盘、严格模式确认、会话回退与重试上一轮（`rewindSession`/`retryLastTurn`）、单层子代理 `spawn_subagent`、按需 `web_search`、只读沙盒 Worker 正则测试 `test_regex`（1000ms 硬超时/禁回退主线程）与双层长会话上下文自动折叠/归档压缩 |
| `client/diff-view.js` / `client/export-menu.js` | 改动汇总折叠卡片、单文件懒加载红绿 Diff（大文件 ±5 行折叠横幅、单文件撤销）、409 冲突三选一弹窗、原地热回写流、检查点时光机面板，以及共享三合一「导出 ▾（PNG / JSON / 源码 ZIP）」下拉菜单控制器 |
| `client/card-library-view.js` | Phase 2 完整卡库（起点 1：选酒馆已有卡入库含原卡永久备份与外部世界书合并；起点 2：从零新建 CCV3 空白卡；隔离工作区快捷进对话/Diff/IDE/三合一「导出 ▾」/复制脱敏路径） |
| `client/chat-view.js` + `client/chat/*` + `client/composer-popovers.js` | 极简纯对话视图顶层协调、常驻输入盒与流式 rAF 节流 + 模块化 `message-renderer.js` / `at-popovers.js`（含语义化「单点快修」与 `@` 5 项菜单）+ 首页/对话共享底栏弹层 `composer-popovers.js` |
| `client/ide-view.js` | Phase 4 IDE 双视图（手机顶部标签 `对话 \| 文件 \| Diff \| 检查点` 保持对话常驻；宽屏经典三栏：源码/TW只读文件树 + 编辑器/Diff/检查点时光机 + 实时对话） |
| `client/home-view.js` | Antigravity 极简首页（无框细线入口、`项目列表 ∨` 分组会话树与蓝晕圆点/`···` 菜单、底部双层大圆角输入盒含上传附件/思考档位/读写权限盾/箭头发送键） |
| `client/onboarding.js` | 0 状态 3 步引导（步骤 1 含 4 环境一键命令 + 分步状态诊断卡片 + `--check` 自检提示；步骤 2 接入一键 0 Token 纯 JS 官方 TW 拉取及失败兜底清单开关） |
| `client/settings-panel.js` + `client/settings/*` | 分组折叠 + 二级/三级菜单设置（已按 `dom-helpers` / `api-pages` / `presets-tw-pages` / `subagent-search-page` / `agent-ui-storage-pages` 拆分，含自定义写卡附加指令与内置 CCV3 兜底清单折叠区、`web_search` 单通道 `authMode`、6 档 `AUTO..xhigh/max` 思考参数、日间/夜间主题、双导出分家与防误伤卸载引导） |
| `client/workbench.js` | 总控路由（`onboarding/home/library/chat/ide/diff/settings`）、宽屏可折叠 AGY 侧栏、挂载/清理被动错误监听 |
| `server/net-guard.mjs` | 服务端统一 SSRF 防护与 `safeFetch` 包装器（云元数据/链路本地/IPv4-mapped IPv6 无条件拦截、异步 DNS 全记录校验、3 跳手动重定向跨源剥离鉴权头、`LCA_SSRF_POLICY` 分级与 `LCA_PROXY_ALLOWLIST` 白名单） |
| `server/tw-updater.mjs` + `server/routes/tw.mjs` | 纯 JS 异步 `.tar.gz` 官方 TW 拉取与双轨更新器（流式 `createGunzip` + POSIX ustar/PAX/GNU LongName、符号链接与路径穿越拦截、`AGENTS.md` 标记区合并、`.tw-backup` 与 `check-client.mjs` 自检自动回滚、`tw-staging/` 隔离暂存） |
| `server/png-card.mjs` | 纯异步 Node.js PNG `chara`+`ccv3` 读写（支持 `tEXt`/未压缩与压缩 `iTXt`/`zTXt` 流式异步限长防解压炸弹）、IEEE CRC32 校验、占位封面异步生成与 CCV2/CCV3 结构校验兜底 |
| `server/checkpoints.mjs` | 永久只读 `.backups/original.png` 保护 + 单卡最多 10 个滚动检查点创建/淘汰/时光倒流恢复 |
| `server/card-library.mjs` + `server/card-library/*` + `server/routes/cards.mjs` | 公共兼容入口 + 7 子模块（`worldbook-codec` 权威 0–7 位置双向映射 / `src-codec` 拆包编译与单点快修目标 / `diff-engine` Myers Diff ±5 折叠与单文件撤销 / `st-sync` 轻量缓存扫描、入库/建空卡/热回写/409冲突/封面资产上传 / `card-linter` 零 Token 静态预检与世界书触发模拟 / `zip-exporter` 纯异步 Node `src/` ZIP 逃生舱导出 / `card-exporter` 统一只读 PNG/JSON/ZIP 三合一导出引擎） |
| `server/web-search.mjs` | 默认关闭的自配 `URL + API Key` 搜索代理（`bearer`/`x-api-key`/`body` 单通道鉴权、SSRF `safeFetch` 防护、内存透传零落盘、错误脱敏、15s 超时、8000 字截断） |
| `server/sandbox-tools.mjs` / `session-store.mjs` / `llm-proxy.mjs` / `user-workspace.mjs` | 全异步多用户隔离安全沙箱（含无 `python3` 自动降级纯 Node.js `check`）、会话原子落盘与 `.sessions/*.archive.*.json` 归档压缩、SSRF 防护自定义 API 流式与 `/models` 代理 |
| `scripts/enable-server-plugin.mjs` & `scripts/uninstall.mjs` | 双路径 ESM 垫片一键启用（支持只读 `--check` 诊断与 `--disable`）与三重指纹校验防误伤一键卸载脚本 |
| `tests/*.test.mjs` + `.github/workflows/test.yml` | **22 套 `node:test` 自动化测试（124 项用例全部通过）** + 零依赖 GitHub Actions CI（Node 20/22 自动门禁），覆盖全仓库红线审计、三模式 API（跟随酒馆 / 酒馆穿透方案 / 自定义独立 API）全链路与拦截穿透、手机端输入框隔离/缩小浮窗/实时思考流/工具流动/粘滞跟底/项目删除/子代理开关与文案净化、ST `v1.20.1` `include_reasoning`/跨源契约/`worldInfoCache` 刷新/4 空格对齐与 `z-index`/360px CSS 防护、排错诊断包全链路故障采集与永久脱敏、SSRF 与单通道搜索鉴权、PNG 跳过 IDAT 轻量读取与限长解压、0–7 世界书枚举、`test_regex` 沙盒、可重复双层上下文压缩、零 Token 静态预检与世界书触发模拟、单文件撤销、三合一导出（PNG / JSON / 源码 ZIP）只读隔离与封面优先级、协议容错解析、单点快修与端到端数字模拟套件 |

---

## 4. 全功能真机验收清单（代码端已收官，推送后按表逐项实测）

### 升级与安装步骤（SillyTavern 根目录）
1. 在 SillyTavern 更新扩展（`扩展 → 管理扩展 → 检查更新` 或安装 `https://github.com/Sephirah-Malkuth/local-card-agent`）。
2. 如首次安装或从旧版升级后端，在 SillyTavern 根目录执行一行命令并重启酒馆：
   ```bash
   f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"
   ```

### 逐模块验收状态（本地全链路模拟已闭环 vs 剩余极少数真机肉眼项）

> 标注说明：**[本地模拟+源码对照已验]** 表示已对照 SillyTavern `v1.20.1` / 官方 TavernWeave `v3.3.2` 源码，并通过真实 Node HTTP 路由 + 屏蔽 `python3` 子进程 + 离线 103 项自动化测试闭环验证；未勾选 `[ ]` 为仍需在真实手机/桌面浏览器中肉眼确认视觉或第三方宿主交互的最小清单。

- [x] **A. 后端健康与纯 Node 兜底** *(本地模拟+源码对照已验：无 `python3` 隔离环境 `/health` 返回 `python3.available=false`、`nodePngFallbackAvailable=true`，`run_tw_card check` 自动降级 `engine: "node-fallback"` 零报错)*
- [x] **B. 官方 TW 纯 JS 拉取与双轨更新（Phase 2 + 4）** *(本地模拟+源码对照已验：直连真实 GitHub `LiarMTTT/TavernWeave` `v3.3.2` 实测通过)*：
  - [x] **轨道 1 · 直接拉取更新（0 Token）**：纯 Node 异步流式解包拉取 541 文件 / 24 技能、保留 `AGENTS.md` 用户区、生成 `.tw-backup`、通过官方 `check-client.mjs`（0 错误 0 警告）且零触碰 `cards/`；
  - [x] **从备份回滚**：`rollbackTwFromBackup` 精确恢复 `.tw-backup` 且零触碰 `cards/`；
  - [x] **轨道 2 · Agent 智能更新**：`stageTwSmartUpdate` 隔离暂存至 `tw-staging/` 并生成差异摘要，`applyStagedTwUpdate` 保留用户区并通过自检后自动清理暂存（前端 Token 警告弹窗经 DOM 单测覆盖）。
- [x] **C. 卡库双起点 + 外部世界书合并 + 懒加载 Diff + 热回写契约 + 409 冲突 + 三合一导出（Phase 2）** *(后端全链路无 Python 真实 HTTP 模拟 + ST `v1.20.1` 源码对照已验)*：
  - [x] **起点 1（已有卡入库） & 起点 2（新建空卡）**：带外部世界书+局部正则+16×16 封面 PNG 无损入库、保留永久只读原卡备份并合并外部世界书；新建 CCV3 空白卡全通；
  - [x] **静态预检、世界书触发模拟、单文件撤销与三合一「导出 ▾」**：`check` 零 Token 预检、`simulate-worldbook` 触发模拟、`diff/revert-file` 单文件撤销、`export?format=png|json|zip` 读回校验（PNG 双写 `chara`+`ccv3` 与封面优先级、JSON V3 完整、ZIP 仅含 `src/` 零内部目录/密钥泄漏）全部通过；
  - [x] **原地热回写零副本 + 409 冲突三选一 + 检查点时光机**：真实 HTTP 实测无 `角色A (1)` 副本、外部世界书 4 空格格式与 ST `src/endpoints/worldinfo.js` 字节对齐零 409 漂移、409 三选一（①/②/③）全部跑通、检查点还原与永久原卡还原通过；ST `v1.20.1` `refreshStCachesAfterApply` 已对齐 `worldInfoCache` 刷新与 `CHARACTER_EDITED`/`WORLDINFO_UPDATED` 签名；
  - [ ] **真机肉眼终验 C-UI**：在真实 SillyTavern `v1.20.1` 页面确认原地热回写后关闭插件抽屉、无需 F5 立即在聊天/世界书编辑器中看到最新修改，并确认「导出 PNG」拖入酒馆原生导入正常。
- [x] **D. 按需前端体检 + `@` 菜单 + 多模型子代理池 + 可选搜索（Phase 3）** *(自动化单测与数字模拟已验)*：
  - [x] 静态红线审计确认零 `MutationObserver`、零平时 DOM 扫描；`@` 5 项只读引用、子代理深度 1 / ST 串行防死锁 / `AbortController` 级联中止、`web_search` 默认关闭零暴露与 `authMode` 单通道脱敏代理均经 103 项自动化测试覆盖；
  - [x] **真机反馈：穿透已通；思考流 UI 渲染已补齐** *(用户真机确认破限穿透正常，本次已补齐原生 `onReasoningDelta` 与 `<think>` 实时流式思考展示)*；仍可在真机下复核支持原生 `reasoning_content` 的模型实网思考流效果。
- [ ] **E. 纯对话 ↔ IDE 双视图 & 360px 移动端真机视觉终验（Phase 4 + P2-8）**：
  - [x] 已完成 `style.css` `z-index` 层级修复（`10010`/`10011` 压过 ST `9999`/`10000`）+ ST 宿主全局输入框深浅对比度强制隔离 + 手机/桌面真正缩小可拖浮窗 + 360px 窄屏静态布局与运行态流畅度优化；
  - [ ] **真机肉眼终验 E-UI**：在真实手机（Android Edge / Chrome / SillyDroid `360×650`）与桌面宽屏（≥860px）复核本轮修复：① 浅/深双主题下输入框背景与字色清晰可读；② 切换「浮窗」确实缩小为可拖动悬浮小窗；③ 等待/思考/工具调用实时跳动跟底流畅无卡顿、关闭重开不丢视图；④ 手机端 IDE 4 标签与宽屏三栏交互流畅。
- [x] **F. 排错诊断与防误伤卸载** *(自动化单测与红线审计已验：已补强 `api-client` 全路由故障入包 + LLM 思考/流长度/SSE 骨架/SSRF 策略元数据，永久脱敏零密钥/零正文泄漏，`scripts/uninstall.mjs --dry-run` 与全量卸载路径精确无误伤)*。

---

## 5. 待修正与后续增强清单（P0 & P1 已全部闭环）

> P0 前端接线缺口与 P1 后端/协议增强已全部实现并补齐 `node:test` 自动化验证（当时 64/64，现全仓累计 103/103 全绿）；下方保留闭环记录与剩余 P2 可选/真机终验项：

### P0 · 前端联动与接口接线缺口（✅ 已全部闭环）
1. **✅ 顶栏切 API 方案 ↔ Chat / IDE 底栏实时同步 & `onOpenSettings('api')` 直达**
   - 已在 [client/workbench.js](./client/workbench.js) 的 `showView('chat')` 绑定 `activeViewInstance = chatViewInstance`，为 [client/chat-view.js](./client/chat-view.js) 与 [client/ide-view.js](./client/ide-view.js) 补齐 `refresh()`，打通 `workbench → ide-view → chat-view` 的 `onSettingsChanged` 双向联动，并支持 `onOpenSettings('api')` 直达 API 方案页。

2. **✅ 仅上传附件 / `@` 引用芯片（正文留空）时允许正常发送**
   - 已修复 [client/chat-view.js](./client/chat-view.js) 的 `handleSendOrStop()` 与 `activate()` 及 [client/workbench.js](./client/workbench.js) 的 `onQuickStartPrompt`，在仅携带上传附件或 `@` 芯片时自动补齐简短默认引导语并正常发起会话。

---

### P1 · 底层协议与后端路由增强（✅ 已全部闭环）
3. **✅ `+` 号「上传本地附件」→ 图片多模态消息 & 受沙箱约束的封面/资产直传**
   - [x] **多模态图片消息支持（PNG/JPG/WebP）**：改造 [client/attachment-upload.js](./client/attachment-upload.js)（魔数校验、浏览器 Canvas 限流压图、Token 估算）、[client/prompt-assembler.js](./client/prompt-assembler.js)、[client/st-bridge.js](./client/st-bridge.js)、[server/llm-proxy.mjs](./server/llm-proxy.mjs)、[server/session-store.mjs](./server/session-store.mjs) 与 [client/agent-runner.js](./client/agent-runner.js)；纯文本消息严格保持 `content: string` 兼容，带图时组装标准多模态 `content: [{ type: 'text' }, { type: 'image_url' }]`，会话落盘自动外置至 `.sessions/media/` 并在会话 JSON 中仅存轻量 `lca-media://` 引用（支持 `GET /sessions/:sessionId/media/:mediaId` 按需水合）。
   - [x] **工作区资产 / 角色卡封面直传路由**：在 [server/card-library.mjs](./server/card-library.mjs) 与 [server/routes/cards.mjs](./server/routes/cards.mjs) 新增 `POST /cards/:workspaceId/upload`（`mode: 'cover'` 更新 `.backups/custom-cover.png` 并零触碰永久原卡 `.backups/original.png`；`mode: 'asset'` 受 `assertSafePath(..., { forbidReserved: true })`、魔数与 2.5MB 体积上限约束写入 `src/assets/`），并在对话 `+` 菜单接入入口。

4. **✅ 底栏「模型选择器」→ 酒馆通道（ST）模型列表只读拉取与局部覆写**
   - [x] **酒馆通道模型列表读取与局部覆写**：在 [client/st-bridge.js](./client/st-bridge.js) 新增只读 `listStChannelModels()` 与同源 `fetchStChannelModels()`（严禁修改 ST 全局配置），在 [client/storage.js](./client/storage.js) + `buildStGeneratePayload` + [client/llm-dispatcher.js](./client/llm-dispatcher.js) + [client/agent-runner.js](./client/agent-runner.js) 接入可选 `stModelOverride`（留空跟随酒馆、非空仅作用于本插件请求），并在首页与对话底栏模型菜单支持直接筛选、拉取、局部覆写与恢复跟随。

5. **✅ 底栏「思考档位」→ `xhigh` / `max` 跨厂商参数映射、自定义通道 Claude 4.7+ 守卫与 400 双向降级提示**
   - [x] **6 档多厂商思考参数适配与守卫**：在 [shared/constants.js](./shared/constants.js)、[client/st-bridge.js](./client/st-bridge.js) 与 [server/llm-proxy.mjs](./server/llm-proxy.mjs) 补齐 `AUTO` / `low` / `medium` / `high` / `xhigh` / `max` 共 6 档，并映射到 OpenAI（`reasoning_effort`）、Anthropic（`thinking.budget_tokens`：2K/8K/16K/32K/64K + `max_tokens` 边界保护）、Gemini（Gemini 2.5 Pro 最高 32768 / Flash 钳位 24576 `thinkingConfig.thinkingBudget`，Gemini 3 `thinkingConfig.thinkingLevel`）；`AUTO` 留空绝不写入请求体，配置值统一小写归一化；代理端同步补齐 Claude 4.7+ 采样守卫与旧代理不识别 `thinking`/`thinkingConfig` 的无感重试。
   - [x] **`xhigh` / `max` 兼容性与双向降级提示**：新增 `formatReasoningEffortUnsupportedHint`（保留 `formatXhighUnsupportedHint` 向后兼容别名），在 [server/llm-proxy.mjs](./server/llm-proxy.mjs) 与 [client/llm-dispatcher.js](./client/llm-dispatcher.js) 识别上游对 `xhigh` 或 `max` 返回的 HTTP 400，输出脱敏后的清晰中文降级提示与结构化错误码（`REASONING_XHIGH_UNSUPPORTED` / `REASONING_MAX_UNSUPPORTED`、`suggestedReasoningEffort: 'high'`、`alternateReasoningEffort: 'max' | 'xhigh'`），并在 [client/chat-view.js](./client/chat-view.js) 提供「一键降级为 high / 改试 max(或 xhigh) / 切换为 AUTO 默认」快捷按钮（真机 ST 1.19+ 透传行为随第 4 节真机终验一并复核）。

6. **✅ 底栏「环状上下文查看器」→ 上游真实 `usage` 精确回传与自动窗口上限**
   - [x] **上游真实 `usage` 采集与会话落盘**：[server/llm-proxy.mjs](./server/llm-proxy.mjs) 安全附带 `stream_options: { include_usage: true }`（若旧反代返回 HTTP 400 自动剔除重试）并在流末回传真实 `usage`；[client/llm-dispatcher.js](./client/llm-dispatcher.js) 统一解析 OpenAI `usage` / Anthropic `message_start`+`message_delta` / Gemini `usageMetadata`，经 [client/agent-runner.js](./client/agent-runner.js) 与 [server/session-store.mjs](./server/session-store.mjs) 持久化 `lastUsage`，[client/context-meter.js](./client/context-meter.js) 优先展示真实 `prompt`/`completion`/`total` 用量（叠加当前草稿与附件增量），无 `usage` 时平滑回退字符估算。
   - [x] **按模型 ID 自动匹配窗口上限 & 高占比摘要入口**：在 [shared/constants.js](./shared/constants.js) 与 [client/context-meter.js](./client/context-meter.js) 补齐常见模型默认窗口上限自动识别（`contextWindowAuto` 支持 `自动` 与手动 `32K..1M` 切换），并在占比 ≥ 80% 时提供一键请求阶段摘要压缩入口。

---

### P2 · 可选增强与真机终验
7. **✅ 底栏「读写权限盾形图标」→ 第三档「纯只读问答（`read_only`）」**
   - [x] 已在 [shared/constants.js](./shared/constants.js) 扩展 `PERMISSION_MODES.READ_ONLY` 与 `MUTATING_TOOL_NAMES`，并在 `resolveEnabledTools`、[client/prompt-assembler.js](./client/prompt-assembler.js) 与 [client/agent-runner.js](./client/agent-runner.js)（含主/子代理与运行时纵深拦截）全面屏蔽 `write_file` / `edit_file` / `run_tw_card`；[client/home-view.js](./client/home-view.js)、[client/chat-view.js](./client/chat-view.js) 与 [client/settings-panel.js](./client/settings-panel.js) 均已接入 3 档切换与独立单色锁盾图标 `shieldLock`。

8. **全端真机样式与交互终验**
   - [ ] 在真实手机（Android Edge / Chrome / SillyDroid `360×650`）与桌面宽屏复核软键盘抬升时双层输入盒贴合度、浅色/深色主题下与 ST 原生抽屉/弹窗 `z-index` 层级及极窄屏底栏单行显示效果。
