# DR: 开放受限的守候子代理代理审批能力（`acp_resolve_approval`）

Status: implemented

## Problem

在 [右侧任务台与异步任务分发](./2026-11-26-acp-task-pane-and-async-delegation.md) 初版设计中，为了防止外部 Agent 诱导大模型私自提权，所有审批决议工具（`acp_ui_resolve_approval`）均被标记为 `visibility: ["app"]` 对大模型隐藏。

但在实际使用中，后台守候子代理常处于无人值守状态，用户并不持续盯着右侧「ACP 任务台」，且 Antigravity 侧栏无系统级弹窗提醒。当 Claude Code 在默认的 `interactive` 模式下请求执行常规写文件或单测命令时，任务会静默挂起至 180 秒后 Fail-Closed 超时拒绝，严重影响自动化委派的可用性；而如果为了避免卡死在派发时直接传 `allow_all`，又会丧失对 `git commit`/`git push`、越界文件与破坏性命令的细粒度风控。

## Decision

保留面板侧人工审批通道（`acp_ui_resolve_approval`）不变，同时新增模型侧受限代理审批工具 `acp_resolve_approval`，让后台守候子代理能够在明确安全红线下充当“智能安全审批员”：

- **丰富待审批上下文（`server/task-pane-resource.mjs`）**：`acp_wait_task(return_on_approval: true)` 在任务进入 `waiting_approval` 时提前返回，并在 `pending_approvals` 输出中补充 `locations` 与 `preview`（具体命令文本或 diff 片段），使守候子代理能准确判断操作风险。
- **分级授权边界（`server/task-manager.mjs`、`server/task-pane-resource.mjs`）**：模型侧 `acp_resolve_approval` 仅允许 `allow_once`、`allow_edits_turn`、`reject` 三种决议，**严格禁止模型将整轮升级为 `allow_all_turn`**（该选项仍仅限人类在右侧面板 UI 中点击）。
- **透明审计留痕（`server/task-manager.mjs`、`server/acp-hub.mjs`、`server/ui/task-pane.mjs`）**：`TaskManager.resolveApproval` 区分 `actor: "agent" | "ui"` 并记录可选 `reason` 至回合 `approvalAudit` 数组（随任务历史持久化）；被 Agent 拒绝的请求在 `deniedPermissions` 中明确标记 `rejected_by_agent`；右侧任务台在对应回合下展示「Agent 代理审批」折叠审计栏，让用户可随时复盘。
- **1:N 多路复用守候（`server/task-manager.mjs`、`server/task-pane-resource.mjs`）**：`acp_wait_task` 扩展支持 `task_ids` 数组（底层 `TaskManager.waitForTasks` 并发监听所有目标任务，优先唤醒 `waiting_approval` 事件或任一终态事件并返回 `remaining_task_ids`），使一次性并发派发 N 个 ACP 任务时仅需 1 个后台守候子代理统一监控与代理审批，避免 1:1 铺张创建守候子代理。
- **守候工作流规范（`skills/acp-hub/SKILL.md`）**：引导主 Agent 派发守候子代理时声明安全红线并开启 `return_on_approval: true`——符合红线秒级放行、触碰红线直接拒绝、拿不准或高危操作则不擅自决议并立即唤醒主对话请用户拍板。

## Alternatives considered

- **继续完全隐藏审批工具，仅让守候子代理唤醒主对话提醒人工点击** —— 虽实现零模型放权，但无人值守跑多步开发任务时每触发一次命令或编辑都会打断用户，无法解决核心痛点。
- **让异步任务默认改用 `allow_all` 策略** —— 会彻底放开破坏性命令与越界风险，违背本项目 Fail-Closed 的安全基线。
- **允许模型也调用 `allow_all_turn`** —— 一旦某次单点误判将整轮升级为全放行，后续高危命令将失去逐条审查机会；将 `allow_all_turn` 限制为仅 UI 人工可点可在自动化效率与安全底线间取得平衡。

## Consequences

- 代价：引入了模型可调用的审批入口，依赖主 Agent 正确传递安全红线以及守候子代理遵循红线判断；`acp-tasks.json` 中每个回合新增 `approvalAudit` 审计字段。
- 换来：无人值守的 ACP 委派任务不再因静默等待审批而无故超时失败，同时兼顾细粒度逐项风控与右侧面板全量透明审计；对 [右侧任务台与异步任务分发](./2026-11-26-acp-task-pane-and-async-delegation.md) 中“审批工具完全隐藏”的旧约束进行了演进补充。
