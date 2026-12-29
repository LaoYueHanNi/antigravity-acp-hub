<div align="center">

<img src="./assets/logo.svg" width="64" height="64" alt="acp-hub icon" />

# acp-hub

**基于标准 ACP 协议的厂商中立多后端调度中心，为 [Google Antigravity](https://antigravity.google) 提供交错时间线任务台、分级代理审批与 1:N 多路复用监控。**

<p>
  <a href="https://antigravity.google/docs/plugins"><img src="https://img.shields.io/badge/Antigravity-Plugin-2563eb?logo=google&logoColor=white" alt="Antigravity Plugin" height="20" /></a>
  <a href="./plugin.json"><img src="https://img.shields.io/badge/version-v2.1.0-0ea5e9" alt="version v2.1.0" height="20" /></a>
  <a href="https://agentclientprotocol.com"><img src="https://img.shields.io/badge/protocol-ACP-10b981" alt="ACP Protocol" height="20" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D20-6366f1" alt="Node.js >= 20" height="20" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/LaoYueHanNi/antigravity-acp-hub" alt="MIT License" height="20" /></a>
</p>

**简体中文** · [English](./README.md)

[快速安装](#快速安装) · [核心亮点](#核心亮点) · [功能特性](#功能特性) · [MCP 工具](#mcp-工具) · [内置预设](#内置-harness-预设) · [自定义配置](#自定义配置) · [开发构建](#开发与验证)

</div>

<p align="center">
  <img src="docs/images/hero.png" alt="acp-hub — 基于 ACP 协议的 Antigravity 多后端调度中心与右侧实时任务台" width="100%" />
</p>

---

## 核心亮点

| 能力 | 你能获得什么 |
| --- | --- |
| **左配置、右执行双面板** | 左侧全局 **ACP Hub** 管理面板负责 Harness 发现与探活；右侧 **ACP 任务台**（`aux_pane`）提供原生子代理级实时协同体验。 |
| **交错时间线流式展示** | 按真实执行顺序交错呈现思考过程、轻量过程播报、批次折叠工具调用与末尾主回复卡片，彻底告别多批短句糊成一团。 |
| **主会话回报自动去噪** | `acp_wait_task` 与面板回传/复制优先仅提取模型自己产出的最终结论段（中断时自动回退分段过程），工具日志压缩为聚合计数（如 `Read×6, Bash×1`）。 |
| **人机审批 + 守候代理分级代审** | `interactive` 模式下只读静默放行，写/删/执行挂起审批；无人值守时守候子代理可按红线调用 `acp_resolve_approval` 代审（严禁模型升级 `allow_all_turn`），全量留痕于面板审计栏。 |
| **1:N 多路复用监控** | `acp_wait_task(task_ids)` 支持单个轻量守候子代理同时盯住 N 个并发 ACP 任务并优先唤醒审批事件，无需 1:1 铺张创建子代理。 |
| **30 分钟默认超时与断点续聊** | 默认 1800s 单轮超时适配真实开发单测；任务历史原子落盘至 `~/.gemini/config/acp-tasks.json`，重启后支持通过 ACP `loadSession` 无缝续聊。 |
| **6 个内置 Harness 预设** | 自动从 `PATH` 发现 **Claude Code**、**Codex CLI**、**Gemini CLI**、**OpenCode**、**Goose**、**Cursor Agent**（60s 缓存），同时支持 JSON 配置自定义 ACP Agent。 |
| **零依赖单文件分发** | 内置 `dist/mcp-server.mjs`（协议依赖与双面板静态资源全内联），只需 Node.js ≥ 20，无需 `npm install` 开箱即用。 |

---

## 快速安装

需要本机安装 **Node.js ≥ 20** 及至少一个兼容 ACP 的本地 CLI/适配器（如 Claude Code、Codex CLI、Gemini CLI）。

### 方式一：通过 Antigravity CLI 从 GitHub 一键安装（推荐）

```bash
agy plugin install https://github.com/LaoYueHanNi/antigravity-acp-hub
```

> [!TIP]
> 首次安装或更新后，在 Antigravity 的 **MCP Servers** 设置中重启 `acp-hub_bridge` 即可加载最新构建产物。

### 方式二：本地克隆安装与团队共享

```bash
# 通过 Antigravity CLI 从本地目录安装
agy plugin install ./antigravity-acp-hub

# 或使用仓库自带的校验与安装脚本（物理拷贝，自动排除 node_modules 与 .git）
node scripts/install-plugin.mjs
```

<details>
<summary>团队项目级共享</summary>

将插件目录放置于项目 `.agents/plugins/acp-hub/` 或在 `.agents/plugins.json` 中引用，团队成员打开仓库即可自动加载。

</details>

---

## 功能特性

### 1. 左配置、右执行（MCP Apps 双面板）

- **左侧全局页「ACP Hub」**（`ui://acp-hub/dashboard.html`）：一览所有内置预设与自定义 Harness 的安装状态、连接状态与协商能力，支持一键启停、设默认与 ACP `initialize` 协议探活。
- **右侧扩展栏「ACP 任务台」**（`ui://acp-hub/task-pane.html`）：
  - **交错时间线流式预览**：按真实顺序渲染思考块、过程播报、批次折叠工具组与末尾主回复卡片，支持平滑帧追赶流式输出。
  - **吸顶计划与文件预览**：顶部固定汇总任务计划（Plan）与涉及文件列表，点击文件直达 Antigravity 侧栏源码预览。
  - **直接追问与一键回传**：在面板内直接多轮追问、中断或关闭会话，一键「回报给主对话」「附为下条上下文」或复制纯净结论。

### 2. 人机交互审批与守候子代理分级代审

- **默认 Fail-Closed**：优先依据 ACP 标准 `toolCall.kind` 执行跨 Harness 一致判定，支持每次调用动态指定 `read_only`、`interactive`、`accept_edits`、`allow_all`、`reject_all`。
- **面板可视化审批卡片**：`interactive` 模式下只读操作静默放行，写入/删改/命令执行挂起并置顶弹出含 diff/命令预览的审批卡片（允许本次 / 本轮放行编辑 / 本轮全部放行 / 拒绝，180s 超时自动拒绝）。
- **无人值守代理审批与审计**：`acp_wait_task` 默认开启 `return_on_approval: true` 并附带路径与命令/diff 预览；守候子代理可在授权红线内调用 `acp_resolve_approval`（`allow_once` / `allow_edits_turn` / `reject`）自动处理常规操作，而 `allow_all_turn` 严格限定仅人类在 UI 面板中点击（`visibility: ["app"]`）；每次 Agent 审批均完整展示于回合底部的「Agent 代理审批」折叠审计栏。

### 3. 多后端连接池与 1:N 多路复用

- **常驻连接池与复合路由**：各 Harness 惰性维护独立常驻子进程，统一以 `<harness>:<nativeSessionId>` 路由；同会话串行锁防串线，跨会话/跨 Harness 完全并行。
- **1:N 多任务守候**：`acp_wait_task(task_ids: [...])` 并发监听多个任务，任意一个进入 `waiting_approval`（优先）或终态即刻返回，单次并发派发多个任务只需 1 个轻量守候子代理统一接管。

---

## MCP 工具

服务端共暴露 **11 个主模型可见工具**（及 **13 个仅面板可见的 `acp_ui_*` App-Only 内部控制工具**）：

| 工具名 | 作用 |
| :--- | :--- |
| `acp_open_dashboard` | 打开左侧全局页「ACP Hub」管理面板 |
| `acp_dispatch_task` | 异步派发外部 Harness 任务并唤起右侧「ACP 任务台」 |
| `acp_wait_task` | 等待单个 `task_id` 或 1:N 多路复用监听多个 `task_ids`（默认 `return_on_approval: true`，上限 150s） |
| `acp_resolve_approval` | 供守候子代理在授权红线内执行受限审批（`allow_once` / `allow_edits_turn` / `reject`）并记录审计留痕 |
| `acp_list_harnesses` | 列出所有已配置 Harness、安装状态、连接状态与能力协商结果 |
| `acp_new_session` | 在指定 Harness 中创建新的有状态 ACP 会话 |
| `acp_prompt` | 在已有会话中同步发送一轮消息并返回结构化结果 |
| `acp_load_session` | 在支持 `loadSession` 的 Harness 中恢复历史会话 |
| `acp_list_sessions` | 列出当前活跃会话（可选查询后端持久化会话） |
| `acp_cancel` | 中断正在运行中的 ACP 会话回合 |
| `acp_close_session` | 关闭会话并回收关联终端资源 |

---

## 内置 Harness 预设

| Harness ID | 目标 Agent | 默认自动发现命令 / 适配器 | 安装参考 |
| :--- | :--- | :--- | :--- |
| `claude` | Claude Code | `claude-agent-acp` → 本地包 → `claude-code-acp` | `npm i -g @agentclientprotocol/claude-agent-acp` |
| `codex` | Codex CLI | `codex-acp` → 本地包 | `npm i -g @agentclientprotocol/codex-acp` |
| `gemini` | Gemini CLI | `gemini --acp` | `npm i -g @google/gemini-cli` |
| `opencode` | OpenCode | `opencode acp` | https://opencode.ai |
| `goose` | Goose | `goose acp` | https://block.github.io/goose |
| `cursor` | Cursor Agent | `cursor-agent acp` | https://cursor.com/cli |

---

## 自定义配置

除了在左侧「ACP Hub」面板可视化开关外，也可以直接编辑 `~/.gemini/config/acp-harnesses.json`（或通过 `ACP_HUB_CONFIG` 指定路径），支持热重载：

```json
{
  "defaultHarness": "claude",
  "harnesses": {
    "codex": {
      "allowNpxFallback": true
    },
    "goose": {
      "enabled": false
    },
    "my-custom-acp": {
      "displayName": "我的自定义 ACP Agent",
      "command": "node",
      "args": ["/abs/path/to/my-acp-agent.mjs"],
      "env": { "LOG_LEVEL": "info" },
      "defaultApprovalPolicy": "read_only",
      "timeoutSeconds": 1800,
      "clientCapabilities": {
        "fs": true,
        "terminal": false
      }
    }
  }
}
```

> 任务历史默认原子持久化至 `~/.gemini/config/acp-tasks.json`（可通过 `ACP_HUB_TASKS_PATH` 覆盖）。

---

## 开发与验证

```bash
# 1. 安装开发与构建依赖
cd server && npm install

# 2. 语法检查、重新打包 dist/mcp-server.mjs 并运行全套测试
npm run check
npm run build
npm test

# 3. 决策记录与官方插件严格校验
cd ..
node docs/decisions/check.mjs
agy plugin validate --strict .

# 4. 本机真实 Harness 只读冒烟测试（可选指定 HARNESS=claude）
cd server && node test/smoke-real-harness.mjs
```

<details>
<summary>目录结构</summary>

```text
antigravity-acp-hub/
├── assets/logo.svg                # 1:1 方形插件图标
├── dist/mcp-server.mjs            # 零依赖自包含单文件构建产物
├── docs/
│   ├── images/hero.png            # README 宣传头图
│   ├── 现状与开发规划.md            # 架构说明与阶段演进记录
│   └── decisions/                 # 架构决策记录（ADR）与零依赖校验脚本
├── scripts/install-plugin.mjs     # 本地校验与安装脚本
├── server/                        # MCP/ACP 桥接核心、TaskManager、双面板前端源码与单测
├── skills/acp-hub/SKILL.md        # Antigravity 多 Harness 调度与守候子代理指南
├── plugin.json                    # Antigravity 插件清单（name: acp-hub）
├── mcp_config.json                # Antigravity 插件 MCP 启动配置（${PLUGIN_ROOT}）
├── LICENSE                        # MIT 开源许可证
├── README.md                      # 英文主文档（默认）
└── README.zh-CN.md                # 简体中文文档
```

</details>

详细架构演进请参见 [现状与开发规划](docs/现状与开发规划.md) 及 [架构决策记录](docs/decisions/README.md)。

## 开源许可

本项目采用 [MIT License](./LICENSE) 开源。
