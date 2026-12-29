<div align="center">

<img src="./assets/logo.svg" width="64" height="64" alt="acp-hub icon" />

# acp-hub

**Vendor-neutral multi-harness ACP orchestrator, live interleaved Task Pane, delegated subagent approvals & 1:N task multiplexer for [Google Antigravity](https://antigravity.google).**

<p>
  <a href="https://antigravity.google/docs/plugins"><img src="https://img.shields.io/badge/Antigravity-Plugin-2563eb?logo=google&logoColor=white" alt="Antigravity Plugin" height="20" /></a>
  <a href="./plugin.json"><img src="https://img.shields.io/badge/version-v2.1.0-0ea5e9" alt="version v2.1.0" height="20" /></a>
  <a href="https://agentclientprotocol.com"><img src="https://img.shields.io/badge/protocol-ACP-10b981" alt="ACP Protocol" height="20" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D20-6366f1" alt="Node.js >= 20" height="20" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/LaoYueHanNi/antigravity-acp-hub" alt="MIT License" height="20" /></a>
</p>

[简体中文](./README.zh-CN.md) · **English**

[Install](#install) · [Highlights](#highlights) · [Features](#features) · [MCP Tools](#mcp-tools) · [Harnesses](#built-in-harness-presets) · [Configuration](#configuration) · [Development](#development)

</div>

<p align="center">
  <img src="docs/images/hero.png" alt="acp-hub — Multi-Harness ACP Orchestrator, Live Task Pane & Delegated Approvals for Antigravity" width="100%" />
</p>

---

## Highlights

| Capability | What you get |
| --- | --- |
| **Dual MCP App Panels** | Left-hand global **ACP Hub** dashboard for harness discovery & health probing, paired with a right-hand **ACP Task Pane** (`aux_pane`) for live subagent-style orchestration. |
| **Interleaved Timeline Streaming** | Renders thinking traces, lightweight step narrations, batched collapsible tool groups, and a highlighted final reply card in true chronological order instead of mashing chunks together. |
| **Clean Main-Chat Handoff** | `acp_wait_task` and panel handoff/copy actions extract only the model's final conclusion segment (falling back to segmented text if interrupted) and compact tool logs into counts (e.g. `Read×6, Bash×1`). |
| **Interactive & Delegated Approvals** | Fail-closed `interactive` mode pauses edits/deletes/shell commands for human approval in the Task Pane, or lets a watcher subagent auto-resolve within explicit guardrails via `acp_resolve_approval` (blocking `allow_all_turn` escalation) with full UI audit trails. |
| **1:N Multiplexed Watching** | Pass `task_ids` to `acp_wait_task` so a single background watcher subagent monitors and triages approvals across N concurrent ACP tasks simultaneously. |
| **30-Minute Turn Timeout & Resume** | Generous 1800s default turn timeout for real build/test runs, atomic disk persistence (`~/.gemini/config/acp-tasks.json`), and seamless cross-restart continuation via ACP `loadSession`. |
| **6 Built-in Harness Presets** | Auto-discovers **Claude Code**, **Codex CLI**, **Gemini CLI**, **OpenCode**, **Goose**, and **Cursor Agent** from `PATH` with 60s caching—plus custom ACP agents via JSON config. |
| **Zero-Dependency Bundle** | Ships a self-contained `dist/mcp-server.mjs` (protocols + both UI panels inlined); works out of the box with Node.js ≥ 20 and zero `npm install`. |

---

## Install

Requires **Node.js ≥ 20** and at least one locally installed ACP-compatible CLI/adapter (e.g. Claude Code, Codex CLI, Gemini CLI).

### Option 1: Install from GitHub via Antigravity CLI (Recommended)

```bash
agy plugin install https://github.com/LaoYueHanNi/antigravity-acp-hub
```

> [!TIP]
> After installing or updating, restart `acp-hub_bridge` under Antigravity **MCP Servers** settings to load the latest bundle.

### Option 2: Local Clone & Team Sharing

```bash
# Install from a local directory via Antigravity CLI
agy plugin install ./antigravity-acp-hub

# Or use the bundled validator & installer (physical copy, excludes node_modules/.git)
node scripts/install-plugin.mjs
```

<details>
<summary>Team workspace sharing</summary>

Copy the plugin into `.agents/plugins/acp-hub/` in your repository or reference it in `.agents/plugins.json` so teammates load it automatically on workspace open.

</details>

---

## Features

### 1. Left Dashboard & Right Task Pane (MCP Apps)

- **Global Management Dashboard — `ACP Hub`** (`ui://acp-hub/dashboard.html`): view installation status, live connection state, and negotiated ACP capabilities across all presets and custom harnesses; enable/disable harnesses, switch the default target, or run a live `initialize` handshake probe in one click.
- **Right-Hand Execution Monitor — `ACP Task Pane`** (`ui://acp-hub/task-pane.html`):
  - **Interleaved timeline**: displays step narration blocks, per-batch collapsible tool groups, thinking boxes, and the final assistant reply card in true execution order with smooth chunk streaming.
  - **Sticky Plan & file preview**: top drawers aggregate the live Plan and touched files; click any file chip to open it directly in the Antigravity side-pane file viewer.
  - **Direct follow-ups & handoff**: send multi-turn follow-ups directly in the pane, cancel/close sessions, copy clean conclusions, or hand results back to the main chat with one click.

### 2. Human-in-the-Loop & Delegated Agent Approvals

- **Fail-closed by default**: permissions are evaluated primarily by standard ACP `toolCall.kind` across `read_only`, `interactive`, `accept_edits`, `allow_all`, and `reject_all`.
- **Interactive UI cards**: in `interactive` mode, read-only tools pass silently while writes, deletes, and shell commands pause with a pinned diff/command preview card (`Allow Once` / `Allow Edits This Turn` / `Allow All This Turn` / `Reject`, 180s fail-closed timeout).
- **Unattended watcher delegation**: `acp_wait_task` defaults to `return_on_approval: true` and returns full command/diff previews to the watcher subagent. The watcher can call `acp_resolve_approval` (`allow_once` / `allow_edits_turn` / `reject`) within user-delegated safety boundaries—`allow_all_turn` remains strictly human-only in the UI (`visibility: ["app"]`). Every agent decision is logged in the collapsible **Agent Approval Audit** section of the turn.

### 3. Multi-Harness Pool & 1:N Multiplexing

- **Composite session routing**: persistent lazy connections per harness routed via `<harness>:<nativeSessionId>`, with per-session serial locks and full cross-session / cross-harness parallelism.
- **1:N task multiplexing**: `acp_wait_task(task_ids: [...])` wakes immediately when any watched task hits `waiting_approval` (prioritized) or reaches a terminal state, letting one lightweight watcher handle N concurrent external agents.

---

## MCP Tools

Exposes **11 model-visible tools** (plus **13 `acp_ui_*` app-only tools** strictly hidden from LLMs):

| Tool | Purpose |
| :--- | :--- |
| `acp_open_dashboard` | Open the left-hand global **ACP Hub** management dashboard |
| `acp_dispatch_task` | Dispatch an async ACP task and open/focus the right-hand **ACP Task Pane** |
| `acp_wait_task` | Wait for one `task_id` or multiplex multiple `task_ids` (`return_on_approval` defaults to `true`, max 150s) |
| `acp_resolve_approval` | Resolve a pending approval from a watcher subagent (`allow_once` / `allow_edits_turn` / `reject`) with audit trail |
| `acp_list_harnesses` | List configured harnesses, install/connection status, and negotiated capabilities |
| `acp_new_session` | Create a stateful ACP session on a target harness |
| `acp_prompt` | Send a synchronous prompt turn to an existing session |
| `acp_load_session` | Resume a persisted session via ACP `loadSession` |
| `acp_list_sessions` | List active sessions (and optionally query backend history) |
| `acp_cancel` | Interrupt an ongoing ACP turn |
| `acp_close_session` | Close an active session and release client-proxy terminals |

---

## Built-in Harness Presets

| Harness ID | Target Agent | Auto-Discovery Command / Adapter | Install Reference |
| :--- | :--- | :--- | :--- |
| `claude` | Claude Code | `claude-agent-acp` → local pkg → `claude-code-acp` | `npm i -g @agentclientprotocol/claude-agent-acp` |
| `codex` | Codex CLI | `codex-acp` → local pkg | `npm i -g @agentclientprotocol/codex-acp` |
| `gemini` | Gemini CLI | `gemini --acp` | `npm i -g @google/gemini-cli` |
| `opencode` | OpenCode | `opencode acp` | https://opencode.ai |
| `goose` | Goose | `goose acp` | https://block.github.io/goose |
| `cursor` | Cursor Agent | `cursor-agent acp` | https://cursor.com/cli |

---

## Configuration

Besides toggling presets in the **ACP Hub** dashboard, you can edit `~/.gemini/config/acp-harnesses.json` (override with `ACP_HUB_CONFIG`), with automatic hot-reload:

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
      "displayName": "My Custom ACP Agent",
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

> Task history persists atomically to `~/.gemini/config/acp-tasks.json` (override via `ACP_HUB_TASKS_PATH`).

---

## Development

```bash
# 1. Install dev & build dependencies
cd server && npm install

# 2. Syntax check, rebuild dist/mcp-server.mjs, and run full test suite
npm run check
npm run build
npm test

# 3. Validate ADRs and Antigravity plugin manifest (strict mode)
cd ..
node docs/decisions/check.mjs
agy plugin validate --strict .

# 4. Optional read-only smoke test against a real local harness (e.g. HARNESS=claude)
cd server && node test/smoke-real-harness.mjs
```

<details>
<summary>Project layout</summary>

```text
antigravity-acp-hub/
├── assets/logo.svg                # 1:1 square plugin icon
├── dist/mcp-server.mjs            # Self-contained zero-dependency bundle
├── docs/
│   ├── images/hero.png            # README hero banner
│   └── decisions/                 # Architecture Decision Records (ADRs) + validator
├── scripts/install-plugin.mjs     # Local validator & installer
├── server/                        # Core MCP/ACP bridge, TaskManager, UI sources & tests
├── skills/acp-hub/SKILL.md        # Antigravity orchestration & watcher guide
├── plugin.json                    # Antigravity plugin manifest (name: acp-hub)
├── mcp_config.json                # Plugin MCP stdio configuration (${PLUGIN_ROOT})
├── LICENSE                        # MIT License
├── README.md                      # English documentation (default)
└── README.zh-CN.md                # Simplified Chinese documentation
```

</details>

See [Architecture Decision Records](docs/decisions/README.md) for design rationale.

## License

[MIT](./LICENSE)
