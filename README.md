# 本地Agent写卡器 (`local-card-agent`)

> 运行在 **SillyTavern 1.19+** 内部的手机端 / 桌面端通用 Agent 写卡工作室。无需启动额外后台进程，在酒馆内直接完成角色卡拆包、多轮协作改写、实时思考与工具流追踪、正则测试、静态预检、红绿 Diff 审阅、多格式导出、版本回滚与原地热回写。

`SillyTavern 1.19+` · `Node.js（零额外 npm 依赖）` · `v0.4.1` · `PolyForm Noncommercial License 1.0.0`

---

## 为什么做它

用 AI 写卡或改卡，通常面临三类痛点：在聊天窗口里来回复制粘贴容易污染主聊天、改坏世界书或 PNG 元数据；使用外部 CLI/Python 工具链在手机（Termux）或云酒馆环境门槛高；改动缺少对比与版本保护，一旦改崩难以恢复。

**本地Agent写卡器**以「ST 原生前端扩展 + 内置异步 `Server Plugin`」的单一纯净形态寄生在 SillyTavern 内部：

- **零额外后台与依赖**：一次启用后端垫片后，日常只需正常启动 SillyTavern；手机 Termux 不装 `python3` 也能用内置纯 Node.js 引擎完整读写 PNG 角色卡。
- **零主聊天污染与灵活穿透**：支持「跟随酒馆当前 API」「酒馆穿透方案」「自定义独立 API」三种模式——前两者走酒馆接口天然穿透破限预设与双马尾等 `window.fetch` 拦截类增强插件，全部三种模式均绝不修改酒馆全局设置、绝不调用酒馆主聊天 `Generate()` / `saveChat()` / `substituteParams()`。
- **工程化且完全可逆**：已有卡入库自动保留永久只读原卡备份，内置零 Token 静态预检与世界书触发模拟，支持单卡 10 步检查点时光机、按文件懒加载红绿 Diff 与单文件撤销、三合一导出（PNG / JSON / 源码 ZIP）、冲突三选一弹窗与原地热回写免 F5。
- **手机与桌面全端流畅体验**：内置浅色 / 深色双主题且对输入框、设置表单、按钮、折叠块与代码框全面样式隔离（彻底防酒馆深色皮肤穿透）；支持全屏 / 抽屉 / 缩小可拖动浮窗切换，手机端提供顶部分段视图，宽屏自动展开三栏 IDE。

---

## 环境要求

| 组件 | 要求 | 说明 |
| :--- | :--- | :--- |
| **SillyTavern** | `1.19.0+` | 需由实例所有者或管理员允许启用 `Server Plugin` |
| **Node.js** | 随酒馆自带 | 全异步原生 ESM，**零 `npm install` 额外依赖** |
| **Python 3** | 可选 | 不安装亦可完整拆包、校验、编辑与热回写 PNG 角色卡；仅在需运行官方完整 `tw_card.py` 工具链时按需安装（如 Termux 执行 `pkg install python`） |

---

## 快速开始

### 第 1 步：安装前端扩展

在 SillyTavern 界面打开 **扩展（Extensions）→ 安装扩展（Install Extension）**，填入本仓库地址完成安装：

```text
https://github.com/Sephirah-Malkuth/local-card-agent
```

### 第 2 步：启用内置后端（`Server Plugin`，仅需一次）

在 **SillyTavern 根目录**（包含 `config.yaml` 与 `server.js` 的目录）按你的运行环境执行对应命令。脚本会自动探测扩展路径、在 `plugins/local-card-agent/index.mjs` 生成轻量化 ESM 加载垫片、备份 `config.yaml` 并开启 `enableServerPlugins: true`：

**Linux / macOS**
```bash
f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"
```

**手机 Termux**
```bash
cd ~/SillyTavern && f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" || echo "[local-card-agent] 未找到脚本：请确认 SillyTavern 目录路径"
```

**Windows（PowerShell）**
```powershell
$f = Get-ChildItem -Path data, public\scripts\extensions -Recurse -Depth 6 -Filter enable-server-plugin.mjs -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName; if ($f) { node $f } else { Write-Host "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录" }
```

<details>
<summary>Docker 容器环境命令</summary>

将 `<容器名>` 替换为实际容器名（请确保 `config.yaml` 与 `plugins/` 目录已挂载持久化卷），执行后重启容器：

```bash
docker exec -it <容器名> sh -c 'f=$(find data public/scripts/extensions -maxdepth 6 -path "*/local-card-agent/scripts/enable-server-plugin.mjs" 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" || echo "[local-card-agent] 未找到脚本"'
docker restart <容器名>
```

</details>

> [!IMPORTANT]
> 执行完成后**必须重启一次 SillyTavern** 才会加载后端插件。此后日常只需正常启动酒馆，无需运行任何额外程序。

### 第 3 步：打开工作台并完成引导

重启酒馆后，可通过任一入口呼出写卡工作台：**顶栏魔杖图标**、**可拖动吸边悬浮球（`LCA`）**、**扩展菜单**或 **扩展设置抽屉**。首次打开将进入 3 步引导：

1. **后端连通自检**：验证 `Server Plugin` 状态与纯 Node PNG 兜底状态（异常时展示分步排错指引）。
2. **接入写卡规范**：一键 0 Token 拉取官方 TavernWeave 工作区；若暂时无网络访问 GitHub，也可一键启用内置轻量 CCV3 兜底清单直接开写。
3. **选择模型与破限预设**：支持 **跟随酒馆当前 API**（默认，免配置穿透拦截插件）、**酒馆穿透方案**（直接拉取酒馆顶栏「插头 → 连接配置」已保存方案，穿透拦截插件并复用该方案对应 Key 与地址）与 **自定义独立 API**（独立 Base URL + 浏览器本地 Key）三种模式，随时可在顶栏或设置切换。

> [!TIP]
> **预设与穿透提醒**：如果你启用了酒馆预设，请在插件「设置 → 预设破限条目」中**仅勾选破限相关条目**（支持按名称筛选、全选与全不选），**不要勾选写作 / 角色扮演（RP）类条目**，避免串戏与浪费 Token。
>
> 像双马尾等基于 `window.fetch` 拦截请求的破限或增强插件，在 **「跟随酒馆当前 API」** 和 **「酒馆穿透方案」** 两种模式下都会自动穿透生效；**「自定义独立 API」** 走独立中转通道，不穿透双马尾等拦截插件，但你在插件内勾选的静态预设破限条目仍会正常生效。

---

## 核心功能

### 1. 工作台与交互体验

- **纯对话 ↔ IDE 双视图**：一键切换两种工作形态——手机窄屏提供顶部 `对话 | 文件 | Diff | 检查点` 分段标签并保持对话常驻；宽屏展开三栏 IDE（文件树 + 源码编辑/Diff/时光机 + 实时对话）。
- **多形态窗口与主题强隔离**：支持 **全屏 / 侧边抽屉 / 缩小可拖动浮窗**（手机窄屏与桌面端均可真正缩小悬浮、顶栏可拖动并自动适配软键盘）一键切换，顶栏自带对应形态图标与切换提示；浅色 / 深色双主题全控件作用域隔离在 `.lca-shell` 内，彻底免疫宿主深色皮肤黑底穿透。
- **实时流式思考、工具流动、会话保活与一键回退重跑**：模型等待期间实时展示脉动阶段条与耗时计数；支持原生思考流与 `<think>` 标签实时可折叠展示并随会话持久化回看；流式输出工具调用时实时预览目标工具名、文件路径与字数，每步工具执行流动卡片即时更新并智能跟底；遇到上游截断或残缺回复时，可在末尾回复或顶部续接横幅点击 **「重试上一轮」** 丢弃残缺内容原地重跑，或在任意历史用户消息下点击 **「从此重跑 / 编辑重发」** 回退上下文（更早历史轮需二次点击防误触，且绝不改动磁盘工作区源码）；收起工作台再重新打开时自动保留运行中或当前对话视图，退出会话回到首页时底部环形上下文指示器自动归零。
- **完整 `@` 只读快捷引用与单点快修**：支持 **单点快修**（在对话输入栏直接按开场白 / 核心字段 / 世界书条目 / 局部正则锁定单条目标，或在 IDE 编辑器点击「AI 快修」，附带全文让 Agent 1 轮直达原地改写，省去多轮扫描等待）以及 `@选文件`、`@最近试玩`、`@前端报错`、`@当前世界书`、`@MVU状态`，全部只读并实时显示 Token 估算；前端体检仅在触发时单次扫描最近视口，平时零 DOM 扫描、零 `MutationObserver`。
- **多模态与资产直传**：支持上传本地文本附件与图片（PNG/JPG/WebP 自动校验压图），并支持在沙箱约束下直接替换角色卡自定义封面或上传 `src/assets/` 资产。
- **3 档工具读写权限**：底栏一键切换 **工作区自动放行** / **严格确认模式**（每次写改弹窗确认并支持中途停止） / **纯只读问答**（屏蔽所有写入与执行工具）。

### 2. 角色卡与世界书全闭环

- **双起点建卡与改卡**：
  - **酒馆已有卡入库**：自动拆包至隔离工作区，保留永久只读原卡备份（`.backups/original.png`），并自动合并角色卡绑定的外部独立世界书。
  - **从零新建空卡**：一键生成标准 CCV3 空白角色卡骨架。
  - **项目安全删除与状态标注**：支持在「卡库与工作区」及首页「项目列表」经二次确认安全删除插件内隔离工作区（绝不触碰酒馆原卡与世界书），并自动识别标注酒馆端已移除的原卡项目。
- **纯异步 Node.js PNG 与世界书编解码**：原生支持 PNG `tEXt`、`iTXt`（含压缩）与 `zTXt` 流式限长解压（防解压炸弹）；卡库列表采用跳过 `IDAT` 像素块的轻量流式读取 + `(mtime, size)` 缓存与按需懒加载，大卡库手机端流畅不卡顿；完整实现 SillyTavern 世界书 `0–7` 位置枚举的无损双向映射。
- **零 Token 静态预检与世界书触发模拟**：内置零成本静态预检（拦截 manifest 断链文件、正则语法错误与未闭合 `<script>`/`<style>`，提示世界书单字/未拆分逗号触发词、损坏宏与未闭合块标签，支持「一键带问题交 Agent 修复」），并内置 0 Token 世界书触发词模拟测试。
- **懒加载红绿 Diff、单文件撤销与三合一导出（PNG / JSON / 源码 ZIP）**：改动汇总默认折叠，点击单文件按需计算精确 Myers Diff（大文件自动 ±5 行折叠，二进制资产免乱码），并支持对单个改动文件或自定义封面独立「撤销」；每张卡滚动保留最多 10 个检查点与永久只读原卡备份；卡库与 Diff 页提供统一的 **「导出 ▾」** 下拉菜单（全程严格只读、零 `.sessions`/密钥泄漏），一眼区分三种导出形态：
  - **导出为 PNG（成品卡）**：自动通过静态预检（阻断坏卡、放行警告并提示），按自定义封面 → 酒馆最新封面 → 原卡备份优先级打包双写 `chara`+`ccv3` 块与完整世界书/正则/脚本，可直接发卡或导入酒馆；
  - **导出为 JSON（成品卡）**：轻量纯文本 V2/V3 双兼容 CCV3 JSON（不含封面图），适合审卡或纯文本导入；
  - **导出为源码 ZIP（开发源码）**：纯异步 Node 打包纯粹 `src/` 目录树（半成品亦可随时导出），配合卡库「复制路径」便于重卡无缝转交电脑端 IDE / Vibe Coding 继续开发。
- **原地热回写免 F5**：确认应用后原地覆盖酒馆角色卡与绑定世界书，绝不产生 `角色A (1)` 副本，并即时刷新 ST 内存缓存；若检测到你在酒馆侧手动修改过该卡，会弹出三选一冲突解决窗口。

### 3. 模型管道与 Agent 能力

- **三种 API 模式与多方案管理**（设置 →「API 与模型方案」及顶栏快捷切换，三种模式清晰标注差异）：
  - **① 跟随酒馆当前 API**（穿透双马尾等拦截插件 · 自动跟随酒馆当前插头 · 免配置）：默认直连酒馆 Chat Completion，可选仅针对本插件局部覆写模型，绝不动酒馆全局配置；
  - **② 酒馆穿透方案**（直接拉取酒馆本体「插头 → 连接配置」已保存方案 · 穿透双马尾等拦截插件 · 复用该方案对应 Key 与地址 · 不改酒馆全局设置）：在酒馆顶栏「插头（API 连接）→ 连接配置」中填好并保存方案后，插件内直接通过**单一「选择酒馆已保存的 API 方案」下拉栏**选用并即时切换（旁附「刷新酒馆配置」按钮，无多余手填表单；支持多个中转站 / 不同厂商各自独立的 `secret-id`、`custom-connection` 快照与命名代理预设，并支持本插件局部模型覆写与 6 项留空参数），同样走酒馆接口完整穿透双马尾等请求拦截插件；
  - **③ 自定义独立 API 方案**（独立 Base URL + 浏览器本地 Key · 不穿透双马尾等拦截插件 · 静态预设破限仍生效）：多方案保存/复制/切换、一键拉取 `/models`、支持 2~3 路并发，且 6 项推理参数默认全留空不覆盖上游。
  - 若酒馆当前主 API 非 Chat Completion，引导、顶栏与报错条均会前置提示，并支持直接改选酒馆已存 Chat Completion 连接配置或一键跳转自定义独立 API。
- **多厂商思考档位**：输入栏支持 `AUTO`（默认不发送）与 `low` / `medium` / `high` / `xhigh` / `max` 共 6 档切换，自动适配 OpenAI、Anthropic 与 Gemini 参数格式（含 Gemini Flash 预算上限与 `maxTokens` 边界保护），并在上游不兼容 `xhigh` 或 `max` 时提供「降级为 `high` / 互切 `xhigh`↔`max` / 切回 `AUTO`」快捷入口。
- **精准上下文监控与可重复自动压缩**：优先采用上游真实 `usage` 统计并自动识别常见模型上下文上限，退出会话回到首页时自动归零（仅在输入待发草稿或添加附件时按待发量递增）；对话达到 72% 占比时自动零 Token 折叠历史只读工具输出，达到 85% 或上游超限时自动归档历史至 `.sessions/` 并生成摘要继续对话（支持长多步循环带冷却重复压缩与单轮长工具链安全切分）。
- **主 / 子代理协作池（支持独立总开关）**：在设置「子代理模型池与联网搜索」中支持一键开启或关闭子代理功能（关闭时不再向模型暴露 `spawn_subagent`、减少系统提示词 Token 并避免额外请求并发）；开启时支持跟随主模型 / 固定方案 / 多模型池自主择优三种模式，单层协作禁止递归、统一并发限流并支持 `AbortController` 一键级联熔断。
- **沙盒正则测试与可选联网搜索**：
  - 内置只读 `test_regex` 工具，在独立 Web Worker 中以 1000ms 硬超时安全测试酒馆正则脚本（受 CSP 限制时严禁回退主线程）。
  - 联网搜索 `web_search` **默认关闭**（关闭时不暴露工具、零搜索出网）；开启后由用户自配搜索引擎 `URL + API Key`，支持 `bearer` / `x-api-key` / `body` 单通道鉴权。

### 4. TavernWeave 生态集成

- **零内嵌纯 JS 异步拉取**：仓库内不含任何 TavernWeave 原文件，无需安装 `git` 或 `tar`，由后端纯 Node.js 流式异步解包直连官方 `LiarMTTT/TavernWeave` 仓库。
- **两种规则库更新方式**（设置 →「TavernWeave 写卡规则库」）：
  - **直接拉取更新（默认，免费 · 0 Token）**：自动创建 `.tw-backup` 备份、保留 `AGENTS.md` 用户自定义区块，并在自检异常时自动回滚。
  - **Agent 智能迁移更新（耗 Token）**：弹窗醒目提示消耗 Token，先拉取至隔离暂存区再由 Agent 协助合并迁移。
- **自定义附加指令与兜底清单**：支持在设置中编写个人写卡附加指令（上限 8000 字），并提供 100% 原创轻量 CCV3 兜底清单（安装官方 TW 后自动退让）。

---

## 安全、隐私与联网边界

1. **沙箱与多用户隔离**：后端严禁开放通用 Shell（`bash`），所有文件、检查点、归档与脚本操作均严格限制在当前登录账号（`req.user.directories.root`）的隔离工作区白名单内，且服务端全链路异步非阻塞。
2. **API Key 仅存浏览器本地**：所有自定义模型与联网搜索 API Key 仅保存于当前浏览器 `localStorage`（`local-card-agent:secrets:v1`），严禁写入 `settings.json`。经由 `Server Plugin` 代理转发以绕过 CORS 时，Key 仅在当次请求内存中透传、用完即弃、错误脱敏、零落盘、零日志。
3. **零遥测与最小联网范围**：插件不存在任何遥测、统计埋点或后台静默上传。对外请求仅限于用户主动触发的 4 类操作：① ST 扩展更新；② 手动拉取/更新官方 TavernWeave；③ 模型推理与 `/models` 拉取；④ 主动开启并自配的联网搜索。
4. **SSRF 防护（实例管理员可配置）**：后端代理默认无条件拦截云元数据地址（如 `169.254.169.254`、`fd00:ec2::254` 等）、链路本地地址与 IPv4-mapped IPv6，并限制重定向最多 3 跳且跨源自动剥离敏感鉴权头。管理员可通过环境变量进一步收紧策略：
   - `LCA_SSRF_POLICY`：`allow_private`（默认，允许局域网反代与本机服务）/ `allow_loopback`（仅允许公网与本机回环）/ `strict`（仅允许公网，适合公开多用户云酒馆）
   - `LCA_PROXY_ALLOWLIST`：逗号或空格分隔的额外放行主机/CIDR 白名单（如 `*.internal.example,10.0.0.0/24`）
5. **导出职责与隐私边界彻底分家**：
   - **角色卡三合一导出（PNG / JSON / 源码 ZIP）**：全程严格只读无副作用（不改动酒馆 `characters/`、`worlds/` 及工作区基线/检查点），严禁包含 `.sessions/` 对话历史、`.backups/`、`.checkpoints/`、`.baseline/`、`.meta.json` 与任何 API Key。
   - **本地配置备份与导入**：用于换设备手动迁移，可由用户显式勾选是否包含本机 API Key，全程本地零上传。
   - **排错诊断报告**：用于在手机无 F12 环境下反馈问题，支持一键复制 Markdown 或下载报告，**永久强制脱敏**（绝不含 API Key、Token、角色卡正文、对话内容、自定义附加指令与破限原文）。

---

## 日常维护：更新、诊断与卸载

### 更新插件

在 SillyTavern **扩展 → 管理扩展** 中直接点击更新即可。由于后端垫片直接指向扩展目录内的 `server/index.mjs`，日常更新无需重跑启用脚本；若更新涉及 `server/` 后端代码，重启一次酒馆即可生效。

### 只读环境自检（`--check`）

如果遇到 `HTTP 404` 或后端未连接，可在 SillyTavern 根目录执行只读诊断命令检查 `config.yaml`、扩展目录与垫片状态：

```bash
f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --check || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"
```

### 彻底卸载与缓存擦除（防误伤）

本插件提供专用卸载脚本 [`scripts/uninstall.mjs`](./scripts/uninstall.mjs)，采用三重指纹校验、符号链接保护与路径边界锁定，**绝不触碰酒馆原角色卡（`characters/`）、世界书（`worlds/`）、聊天记录（`chats/`）、`secrets.json`、其他插件与 `config.yaml`**。

1. **可选：先擦除浏览器本地数据**：在插件「设置 → 彻底卸载与缓存擦除」点击 **「擦除本机浏览器缓存与密钥」**（或在 ST 扩展管理点击 `Clean extension data`）。
2. **预览将要清理的路径（安全零删除）**：
   ```bash
   f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/uninstall.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --dry-run || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"
   ```
3. **执行一键彻底卸载**（完成后重启一次酒馆即可）：
   ```bash
   f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/uninstall.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --yes || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"
   ```

<details>
<summary>更多卸载与停用参数</summary>

- **保留写卡源码工作区，仅删除插件本体与后端垫片**：在上述命令后追加 `--keep-workspaces`
- **多用户云酒馆仅卸载指定账号**：追加 `--user <handle>`
- **指定 SillyTavern 根目录**：追加 `--st-root <目录路径>`
- **仅临时停用后端垫片（不删除插件与数据）**：
  ```bash
  f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/enable-server-plugin.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --disable || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"
  ```

</details>

---

## 项目结构与测试

```text
local-card-agent/
├── .github/workflows/        # Node 20/22 零依赖 GitHub Actions 自动化测试门禁
├── manifest.json             # SillyTavern 1.19+ 扩展清单与生命周期钩子
├── index.js                  # 前端扩展单例入口
├── style.css                 # .lca-shell 作用域隔离的浅色/深色双主题样式
├── shared/                   # 前后端共享常量、配额与防碰撞工具协议
├── client/                   # 工作台 UI、对话/IDE/卡库/Diff/三合一导出/设置、Agent 引擎、上下文压缩与沙盒正则测试
├── server/                   # 异步多用户隔离 Server Plugin（路由、PNG/世界书编解码、静态预检、三合一导出、检查点、TW 拉取、SSRF 代理）
├── scripts/                  # Server Plugin 启用/自检脚本与防误伤卸载脚本
└── tests/                    # Node 原生 node:test 自动化测试与架构红线审计套件（22 套 / 124 项用例）
```

运行全套自动化测试（需 Node.js 18+，无需安装任何依赖）：

```bash
node --test tests/*.test.mjs
```

---

## 最近更新（v0.4.1）

- **三模式 API 与酒馆原生连接配置直读**：新增「酒馆穿透方案」，通过单一下拉栏只读拉取酒馆本体「插头 → 连接配置」已保存方案（支持多套 `secret-id`、`custom-connection` 快照与命名代理预设），无需在插件内重复填写；全界面以小字/括号清晰区分「跟随酒馆当前 API / 酒馆穿透方案 / 自定义独立 API」三种模式及拦截穿透差异。
- **一键重试上一轮与历史节点回退重发**：末尾助手回复下与顶部续接横幅并排提供「重试上一轮」（丢弃截断/残缺回复原地重跑，保留原附件与图片）；每条真实用户消息下提供「从此重跑 / 编辑重发」（更早历史轮需二次点击确认防误触，且绝不改动磁盘工作区源码）。
- **版本与更新提示**：本次为纯前端功能与界面优化（无需重启酒馆后端），在 SillyTavern「扩展 → 管理扩展」点击更新后刷新浏览器页面即可生效。

---

## 开源协议与致谢

- 本项目原创代码采用 **PolyForm Noncommercial License 1.0.0**（非商业开源许可，禁止商业整合包倒卖），完整条款见 [LICENSE](./LICENSE)。
- 写卡工作流规范面向 [**TavernWeave (`LiarMTTT/TavernWeave`)**](https://github.com/LiarMTTT/TavernWeave) 生态设计。本仓库**零内嵌**任何 TavernWeave 原文件，工作区规则与工具由用户在插件内按需直连官方仓库拉取，并请遵守 TavernWeave 的非商业开源许可。
