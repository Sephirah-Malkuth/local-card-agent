# 本地Agent写卡器 (`local-card-agent`)

寄生在 **SillyTavern 1.19+** 内部的 Mobile-First 自研 Agent 写卡工作室。

- **单一纯净架构**：ST 1.19+ 原生 UI Extension + 全异步多用户隔离 ST `Server Plugin`（零额外后台进程、零重型 npm 依赖）。
- **AGY 风格 Mobile-First 工作台**：引导完成后默认直达首页（状态与快捷续接 + 卡库/写卡对话/TW 工作区/设置 2×2 入口 + 可折叠/可归档/可重命名/可删除跨工作区会话管理）；宽屏可选 AGY 可折叠侧栏，360px 手机单栏清爽；设置面板采用折叠分组 + 二级/三级菜单收纳；对话输入栏保持极简（仅输入框 + `@` 激活 + 发送/停止）。
- **兼容态主管道 + 多方案 API 引擎**：默认经由浏览器 `window.fetch('/api/backends/chat-completions/generate')` 复用酒馆同款 API，天然兼容静态预设破限条目与已装 `window.fetch` 拦截类破限/上下文接管插件；同时支持保存/复制/切换多套自定义独立 API 方案、一键拉取上游 `/models` 模型列表并搜索点选（含手填兜底），6 项可调推理参数收纳于三级折叠菜单且**默认全为空（留空绝不发送）**；**绝不调用酒馆主聊天 `Generate()`，主聊天 100% 零楼层污染**。
- **防碰撞纯文本工具协议**：不占 `body.tools` / `response_format`，原始非转义正文块直接写 HTML/CSS/JS/EJS，流式命中结束哨兵 `<<<LCA_WAIT_TOOL>>>` 即刻截停防幻觉。
- **严格零上传与密钥本地化**：无遥测、无埋点、无自动上传；所有自定义独立 API Key 仅保存于浏览器 `localStorage`，后端零落盘、零日志打印。

---

## 安装与启用（一次配置，日常只需启动酒馆）

### 1. 安装前端 UI 扩展
在 SillyTavern 中打开 **扩展（Extensions）→ 安装扩展（Install Extension）**，填入本仓库地址完成安装。

### 2. 启用内置 `Server Plugin`（仅需执行一次）
在你的 SillyTavern 根目录（包含 `config.yaml` 与 `server.js` 的目录）运行下面一行命令（自动双路径探测 `data/*/extensions/` 与 `public/scripts/extensions/third-party/`，写入加载垫片并自动备份 `config.yaml` 后开启 `enableServerPlugins: true`）：

```bash
f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"
```

完成后**重启一次 SillyTavern** 即可。此后在手机 Termux 或云酒馆中正常启动酒馆即可直接使用，无需再启动任何额外后台程序。

### 3. 彻底卸载与缓存擦除（防误伤设计）
本插件提供专用防误伤卸载工具 `scripts/uninstall.mjs`，支持一键清除 **前端扩展本体 + 后端 `Server Plugin` 垫片 + 用户工作区与运行时缓存（`data/<user>/local-card-agent/`）+ `settings.json` 残留配置键**，同时采用多重指纹校验、符号链接保护与路径锁定，**绝不触碰酒馆原角色卡（`characters/`）、世界书（`worlds/`）、聊天记录（`chats/`）、`secrets.json`、其他插件与 `config.yaml`**。

1. **先擦除浏览器本地数据**（卸载前可选）：在插件「设置面板 → 彻底卸载与缓存擦除」点击 **「擦除本机浏览器缓存与密钥」**（或在 ST 扩展管理点击 `Clean extension data`），即可清空浏览器 `localStorage` 中的 API Key / 悬浮球位置及 `localforage` 缓存。
2. **预览将要清理的路径（安全零删除）**：
   ```bash
   f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/uninstall.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --dry-run || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"
   ```
3. **一键彻底卸载**（完成后重启一次酒馆即可）：
   ```bash
   f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/uninstall.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --yes || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"
   ```
   - 如需卸载插件本体但**保留写卡源码工作区**：追加 `--keep-workspaces`；
   - 多用户云酒馆只卸载某个账号：追加 `--user <handle>`；
   - 若仅临时停用后端垫片而不删插件：
     ```bash
     f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --disable || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"
     ```

---

## 预设勾选提醒

> 如果你启用了酒馆预设，**请在插件「设置面板 → 预设破限条目」内只勾选破限相关条目（支持按名称筛选、全选与全不选），不要勾选写作 / 角色扮演（RP）类条目**，避免串戏与浪费 Token。
>
> **兼容说明**：像双马尾等基于 `window.fetch` 拦截上下文的破限或增强插件，在「复用酒馆同款 API」时会自动穿透生效，无需在插件设置里额外列举或勾选（如需停用，直接在酒馆原插件中关闭即可）。本插件无需切换酒馆预设，也绝不会污染当前角色聊天记录。

---

## 安全与联网边界声明

1. **安全说明**：本插件包含 ST `Server Plugin`（Node.js 服务端扩展，仅应由实例所有者或管理员启用）。后端严禁开放通用 Shell（`bash`），所有文件与脚本操作均严格限制在当前登录账号（`req.user.directories.root`）的隔离工作区白名单内。
2. **严格零额外联网 / 零上传**：插件内不存在任何遥测、统计埋点或后台自动上传。对外网络请求仅限用户主动触发的模型推理请求（及后续阶段用户手动点击的官方 TavernWeave 工作区拉取/更新、用户主动开启并自配 `URL + API` 的可选搜索）。
3. **API Key 零服务端落盘**：独立模型 API Key 仅保存在当前浏览器本地存储（`localStorage`）。通过 `Server Plugin` 转发以绕过 CORS 时，Key 仅在当次请求内存中透传、用完即弃，绝不写盘、绝不记录日志。
4. **双导出分家（配置备份 vs 排错诊断）**：
   - **本地配置备份导出**：用于换设备迁移配置（可由用户显式勾选是否包含本机 API Key，零联网同步）。
   - **开发排错诊断导出**：用于在手机无 F12 环境下向开发者/AI 反馈插件 Bug，一键复制 Markdown 或下载 `.md`/`.json`，**永久强制脱敏**（绝不含 API Key、Token、角色卡正文、对话内容与破限原文）。

---

## 开源协议与致谢

- 本项目原创代码采用 **PolyForm Noncommercial License 1.0.0**（非商业开源许可，禁止商业整合包倒卖），详见 [LICENSE](./LICENSE)。
- 写卡工作流规范面向纯血 **TavernWeave（`LiarMTTT/TavernWeave`）** 生态设计；本仓库**零内嵌**任何 TavernWeave 原文件，工作区规则与工具将由用户在插件内直连官方仓库按需拉取，并遵守 TavernWeave 非商业开源许可。
