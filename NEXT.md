# NEXT · 本地Agent写卡器（`local-card-agent`）项目交接与全功能验收手册

> 本文件为「本地Agent写卡器（`local-card-agent`）」的唯一权威进度与真机验收交接手册。
> **核心结论**：**Phase 1 → Phase 1.5 → Phase 2 → Phase 3 → Phase 4 全部代码端模块及真机实测前总检排雷（结构再审查 + 深度代码审查 + 全链路数字模拟与故障注入）均已完成收口（`v0.4.0`）**，全仓库语法零报错、`node --test tests/*.test.mjs` **55 / 55 全部通过**，现已具备进入手机 Termux / 云酒馆全功能真机验收的条件。

---

## 1. 仓库与当前状态快照

- **项目名称 / 插件 ID**：本地Agent写卡器 / `local-card-agent`
- **当前版本**：`0.4.0`（`manifest.json` 与 `shared/constants.js` 一致）
- **作者**：`AnomTokyo`
- **本地工作区根目录**：`/root/workspace/基于TW的酒馆内Agent写卡插件/`
- **GitHub 公开仓库**：`https://github.com/Sephirah-Malkuth/local-card-agent`（`origin` 已绑定，`main` 分支；**推送前先由用户确认**）
- **本地推送说明（仅本地存在、已被 `.gitignore` 严格排除）**：`GIT_LOCAL.md`（**严禁取消忽略或提交进 Git 仓库**）
- **开源协议**：**PolyForm Noncommercial License 1.0.0**（[LICENSE](./LICENSE) 已收录 SPDX 官方全文，与官方 `LiarMTTT/TavernWeave` 同款标准非商业开源许可）
- **只读参考工作区**：`/root/workspace/TW写卡/`（全程严格只读，零改动）
- **当前代码端交付总览（2026-12-26）**：
  - ✅ **Phase 1**：0 状态 ST 1.19+ UI 壳 + 纯 ESM `Server Plugin` + 兼容态主管道 + 防碰撞哨兵截停文本工具协议 + 永久脱敏诊断报告 + 防误伤卸载工具；
  - ✅ **Phase 1.5**：AGY 默认首页 + 可折叠跨工作区会话管理 + 分级/三级菜单设置 + 多方案 API / `/llm/models` 拉取模型 / 6 项空默认可调推理参数 + 常驻滚动防回顶 + 预设全选/全不选 + 兼容态破限穿透手机真机实测通过；
  - ✅ **Phase 2**：纯 JS 异步 `.tar.gz` 官方 TW 拉取器（零 npm、零 `git`/`tar`、零同步压缩，支持 PAX 长路径）+ 纯异步 Node.js PNG `chara`/`ccv3` 读写与结构校验兜底（解决 Termux 无 `python3`）+ 卡库双起点（已有卡入库永久只读原卡备份并自动合并外部绑定世界书 / 从零新建 CCV3 空白卡）+ 单卡 ≤10 个滚动检查点与时光倒流 + 懒加载红绿 Diff（>50KB/1500 行自动 ±5 行上下文折叠）+ HTTP 409 冲突三选一与原地热回写免 F5；
  - ✅ **Phase 3**：零平时负载按需前端视口体检（仅 2 个被动错误监听 30 条环形缓冲、零 `MutationObserver`、零平时 DOM 扫描）+ 完整 `@` 快捷激活菜单（`@选文件`/`@最近试玩`/`@前端报错`/`@当前世界书`/`@MVU状态`，全部只读并附 Token 估算）+ 主/子代理三模式多模型池（跟随 / 固定方案 / 多模型池，`spawn_subagent` 硬限深度 1 + 统一并发限流 + `AbortController` 级联熔断）+ 默认关闭的自配 `URL + API Key` 联网搜索（`web_search`，未开启不暴露、Key 仅存浏览器 `localStorage` 内存透传零落盘）；
  - ✅ **Phase 4**：纯对话 ↔ IDE 一键双视图（手机顶部分段标签 `对话 | 文件 | Diff | 检查点`，宽屏经典三栏 + 源码编辑 + 检查点时光机）+ TW 官方直连双轨更新（轨道 1 默认 0 Token 含 `.tw-backup` 备份、`AGENTS.md` 用户区保留与 `check-client.mjs` 自检自动回滚；轨道 2 Agent 智能更新弹窗醒目提示耗 Token 并隔离暂存发起迁移会话）+ 全套红线静态审计；
  - ✅ **真机实测前总检排雷（结构审查 + 代码深审 + 全链路数字模拟）**：修复了真实 Node 18/20+ Express 下 `req.on('close')` 提前掐断自定义 API SSE 流、`./.meta.json` 与 `./.backups/original.png` 绕过保护目录守卫、Termux/Docker 符号链接根目录 `list_files`/`search_files` 相对路径异常、5000 行大文件分散改动 Diff 退化（升级精确 Myers O(ND) 算法）、ST 世界书 `null` 变 `0`/重复 `uid`/扩展字段无损往返、PNG `iTXt` 块与对象型 `character_book.entries` 兼容、IDE 截断大文件只读锁防覆盖截断、TW 双目录布局与原子替换锁、子代理池容错与中止传播、`onboarding`/`settings`/`chat`/`ide` 销毁守卫与 XSS/循环 MVU 防护等 18 项实锤缺陷，新增 `tests/digital-simulation.test.mjs` 全链路数字模拟套件（**55 / 55 全绿**）。

---

## 2. 已坚守的全部核心架构红线（经自动化红线审计门禁验证）

1. **绝不触碰 `.dsh-go/` 与 `GIT_LOCAL.md`**（二者继续保持 `.gitignore` 严格排除，零改动、零引用）。
2. **绝不调用 ST 主聊天 `Generate()` / `generateQuietPrompt()` / `generateRaw()` / `saveChat()` / `substituteParams()`**；发 `/api/backends/chat-completions/generate` 绝不传 `dryRun: true` / `type: 'quiet'` / `body.tools` / `response_format`。
3. **后端 `server/` 零同步阻塞 I/O**：全仓库 `server/` 严格采用 `node:fs/promises`、流式异步 `zlib.createGunzip`、异步 `zlib.deflate` 与异步 `execFile`（零 `*Sync` 调用），严禁开放通用 Shell（`bash`）。
4. **API Key（自定义模型 + 可选联网搜索）严格仅存浏览器 `localStorage`**：服务端 `extensionSettings` 强制剥离任何 `apiKey` 字段，后端代理仅单次请求内存透传、用完即弃、错误脱敏、零落盘、零日志。
5. **联网搜索默认关闭**：`webSearch.enabled === false` 时绝不向 Agent 协议暴露 `web_search`（彻底零搜索出网）。
6. **方案 1A 存储锁定 & 双导出彻底分家**：前端不开放任意服务器路径选择；排错诊断报告永久强制脱敏（无“含密钥”选项）。
7. **前端体检平时零 DOM 扫描、零 `MutationObserver`**：仅在触发 `@前端报错` 或按需检查时单次只读扫描最近 1–3 楼可见视口。
8. **设置页坚持分级折叠收纳 + 空默认推理参数 + 常驻 `.lca-scroll` 防回顶 + 极简对话输入栏**（输入框 + `@` + 发送/停止）。

---

## 3. 完整代码目录与模块索引

| 路径 | 职责 |
| :--- | :--- |
| `manifest.json` / `index.js` / `style.css` | ST 1.19+ 扩展清单（`v0.4.0` + 生命周期钩子）、单例入口、AGY Mobile-First 深色样式（纯对话 + Diff + IDE 三栏/手机标签页） |
| `shared/constants.js` | 全局配额（检查点 10、大文件 Diff 50KB/1500 行 ±5 折叠、子代理深度 1、搜索 8000 字截断）、工具开关解析 `resolveEnabledTools`、空默认推理参数工具 |
| `shared/tool-protocol.js` | 防碰撞纯文本工具协议、跨 chunk `createSentinelScanner`、支持 `spawn_subagent`（含模型池提示）与按需暴露的 `web_search` |
| `client/st-bridge.js` | ST 1.19 能力探测、预设条目读取、`buildStGeneratePayload`、只读 `readMvuVariablesSnapshot`、原地热回写免 F5 缓存刷新 `refreshStCachesAfterApply` |
| `client/storage.js` | `extensionSettings` 非敏感偏好 + `localStorage` 本地密钥分仓（多方案 API Key + `webSearchApiKey` 强制零落盘）、子代理策略/模型池与 `workbenchViewMode` |
| `client/frontend-inspector.js` | Phase 3 零平时负载按需前端视口体检器（30 条错误环形缓冲、单次扫最近 1–3 楼布局溢出/破图/同源 iframe/异常资源，零 `MutationObserver`） |
| `client/diagnostics.js` | 纯内存环形缓冲 + 永久脱敏 + 去内容 SSE 骨架 + 7 区块排错报告（含子代理/搜索/视图元数据脱敏摘要） |
| `client/api-client.js` | 同源 `/api/plugins/local-card-agent/*` 全量封装（`health`/`workspaces`/`sessions`/`tools`/`web-search`/`llm`/`tw`/`cards`） |
| `client/prompt-assembler.js` | 干净写卡消息体拼装（前/后/深度 `injection_depth` & `injection_order`、子代理系统角色、5 类 `@` 只读引用块格式化） |
| `client/llm-dispatcher.js` | ST 兼容态 `window.fetch` SSE + 自定义独立 API 代理统一调度器（主/子代理共享串行 1 / 并发 2–3 限流器） |
| `client/agent-runner.js` | 多轮工具循环、2 次格式自愈、每步落盘、严格模式确认、单层子代理 `spawn_subagent`（硬限深度 1 + `AbortController` 级联熔断）、按需 `web_search` 与按需前端体检 |
| `client/diff-view.js` | 改动汇总折叠卡片、单文件懒加载红绿 Diff（大文件 ±5 行折叠横幅）、409 冲突三选一弹窗、原地热回写流与检查点时光机面板 |
| `client/card-library-view.js` | Phase 2 完整卡库（起点 1：选酒馆已有卡入库含原卡永久备份与外部世界书合并；起点 2：从零新建 CCV3 空白卡；隔离工作区快捷进对话/Diff/IDE） |
| `client/chat-view.js` | 极简纯对话视图（完整 5 项只读 `@` 菜单含 Token 估算、100ms 节流 `morphdom`、写卡完成后自动附折叠改动汇总卡片、纯对话↔IDE 一键切换） |
| `client/ide-view.js` | Phase 4 IDE 双视图（手机顶部标签 `对话 \| 文件 \| Diff \| 检查点` 保持对话常驻；宽屏经典三栏：源码/TW只读文件树 + 编辑器/Diff/检查点时光机 + 实时对话） |
| `client/home-view.js` | AGY 默认首页（状态/续接卡、2×2 模块入口、官方 TW 双轨更新面板含 0 Token 直接拉取/备份回滚 & 耗 Token 二次确认 Agent 智能更新、可折叠跨工作区会话管理） |
| `client/onboarding.js` | 0 状态 3 步引导（步骤 2 已接入一键 0 Token 纯 JS 官方 TW 拉取与纯 Node PNG 兜底状态提示） |
| `client/settings-panel.js` | 分组折叠 + 二级/三级菜单设置（7 大分组含「子代理模型池与联网搜索」子页、三级折叠空默认参数、预设筛选全选/全不选、双导出分家、防误伤卸载引导） |
| `client/workbench.js` | 总控路由（`onboarding/home/library/chat/ide/diff/settings`）、宽屏可折叠 AGY 侧栏、挂载/清理被动错误监听 |
| `server/tw-updater.mjs` + `server/routes/tw.mjs` | 纯 JS 异步 `.tar.gz` 官方 TW 拉取与双轨更新器（流式 `createGunzip` + POSIX ustar/PAX/GNU LongName、符号链接与路径穿越拦截、`AGENTS.md` 标记区合并、`.tw-backup` 与 `check-client.mjs` 自检自动回滚、`tw-staging/` 隔离暂存） |
| `server/png-card.mjs` | 纯异步 Node.js PNG `chara`+`ccv3` 双块读写、IEEE CRC32 校验、占位封面异步生成与 CCV2/CCV3 结构校验兜底 |
| `server/checkpoints.mjs` | 永久只读 `.backups/original.png` 保护 + 单卡最多 10 个滚动检查点创建/淘汰/时光倒流恢复 |
| `server/card-library.mjs` + `server/routes/cards.mjs` | 已有卡入库合并外部世界书、空白 CCV3 建卡、双向世界书转换、懒加载 Diff（>50KB/1500 行 ±5 折叠）、409 冲突三选一与零副本原地热回写 |
| `server/web-search.mjs` | 默认关闭的自配 `URL + API Key` 搜索代理（POST JSON / GET Query、内存透传零落盘、错误脱敏、15s 超时、8000 字截断） |
| `server/sandbox-tools.mjs` / `session-store.mjs` / `llm-proxy.mjs` / `user-workspace.mjs` | 全异步多用户隔离安全沙箱（含无 `python3` 自动降级纯 Node.js `check`）、会话原子落盘、自定义 API 流式与 `/models` 代理 |
| `scripts/enable-server-plugin.mjs` & `scripts/uninstall.mjs` | 双路径 ESM 垫片一键启用与三重指纹校验防误伤一键卸载脚本 |
| `tests/*.test.mjs` | **12 套 `node:test` 自动化测试（55 项用例全部通过）**，含红线静态审计门禁与全链路数字模拟/故障注入套件 |

---

## 4. 全功能真机验收清单（代码端已收官，推送后按表逐项实测）

### 升级与安装步骤（SillyTavern 根目录）
1. 在 SillyTavern 更新扩展（`扩展 → 管理扩展 → 检查更新` 或安装 `https://github.com/Sephirah-Malkuth/local-card-agent`）。
2. 如首次安装或从旧版升级后端，在 SillyTavern 根目录执行一行命令并重启酒馆：
   ```bash
   f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"
   ```

### 逐模块真机验收项（手机 Termux + 桌面/云酒馆）
- [ ] **A. 后端健康与纯 Node 兜底**：打开工作台首页 → 确认绿点连通、用户隔离路径只读展示；手机 Termux 无 `python3` 时确认显示「纯 Node PNG 兜底已就绪」。
- [ ] **B. 官方 TW 纯 JS 拉取与双轨更新（Phase 2 + 4）**：
  - [ ] 引导第 2 步或首页「TW 工作区」点击 **「轨道 1 · 直接拉取更新（0 Token）」** → 验证无需 `git`/`tar` 成功拉取 `.agents/skills/` 与 `AGENTS.md`，版本号与技能数正确更新，且已有 `cards/` 不受任何影响；
  - [ ] 点击 **「从备份回滚」** 验证备份恢复正常；
  - [ ] 点击 **「轨道 2 · Agent 智能更新」** → 验证先弹出**醒目消耗 Token 警告弹窗**，确认后拉取至隔离暂存目录并可一键发起迁移会话或 0 Token 直接应用。
- [ ] **C. 卡库双起点 + 外部世界书合并 + 懒加载 Diff + 热回写免 F5（Phase 2）**：
  - [ ] **起点 1（已有卡入库）**：进入「卡库 → 酒馆卡入库」，选一张带外部绑定世界书的角色卡点「入库改造」→ 确认生成隔离工作区、保留永久原卡备份并合并外部世界书条目；
  - [ ] **起点 2（新建空卡）**：进入「卡库 → + 新建空卡」，输入角色名创建标准 CCV3 空白卡骨架；
  - [ ] 在对话中让 Agent 修改 `src/description.md` 与世界书条目（观察 `<<<LCA_WAIT_TOOL>>>` 哨兵截停与工具步骤条）→ 完成后展开底部**折叠改动汇总卡片** → 点击单文件名懒加载红绿 Diff（测试大文件自动 ±5 行折叠）；
  - [ ] 点击 **「确认应用回酒馆（热回写免 F5）」** → 验证酒馆角色卡与外部世界书已原地更新、**无 `角色A (1)` 副本**、关掉插件抽屉免 F5 即刻生效；
  - [ ] **冲突三选一**：在酒馆原界面手动改一下角色描述后再次点击应用 → 验证弹出「酒馆端外部手改冲突三选一」弹窗，测试①/②/③及「检查点时光机」还原至任意检查点与「永久原卡备份」。
- [ ] **D. 按需前端体检 + 完整 `@` 菜单 + 多模型子代理池 + 可选搜索（Phase 3）**：
  - [ ] 平时正常玩卡验证流畅零卡顿（零 DOM 扫描）；在对话输入栏点 `@` → 依次实测 `@选文件`、`@最近试玩`（1/3/5 楼）、`@前端报错`（按需单次视口快照）、`@当前世界书`、`@MVU状态`，均显示 Token 估算芯片且完全只读不污染聊天；
  - [ ] 进入「设置 → 子代理模型池与联网搜索」：测试「跟随主模型 / 固定方案 / 多模型池（填特长备注）」，发指令让主模型调用 `spawn_subagent` 协作，测试中途点击【停止】能瞬间熔断子代理；
  - [ ] 验证联网搜索**默认关闭**（Agent 不可见 `web_search`）；主动开启并填写自配搜索引擎 `URL + API Key` 后验证 `web_search` 可用，且导出的排错报告与 `settings.json` 中绝不出现该 Key。
- [ ] **E. 纯对话 ↔ IDE 双视图（Phase 4）**：
  - [ ] 手机窄屏（360px）点击对话顶条「IDE」→ 顶部出现 **`对话 | 文件 | Diff | 检查点`** 4 标签页，切去编辑文件/看 Diff/看检查点再切回「对话」不丢失状态；点「切回纯对话」记忆偏好；
  - [ ] 宽屏（≥860px）展开三栏 IDE（左文件树含 `卡源码 / TW 只读`、中编辑器/Diff/检查点时光机、右实时对话），手动改源码保存并热回写验证通过。
- [ ] **F. 排错诊断与防误伤卸载**：复制 Markdown 排错报告核验零密钥/零正文泄漏；用 `scripts/uninstall.mjs --dry-run` 核验所有清理路径精确无误伤。
