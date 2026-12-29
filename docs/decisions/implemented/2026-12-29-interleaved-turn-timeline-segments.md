# DR: 按有序时间线分段展示 ACP 回合中的交错文本与工具调用

Status: implemented

## Problem

在 [右侧任务台与异步任务分发](./2026-11-26-acp-task-pane-and-async-delegation.md) 初版实现中，单个回合（Turn）在 `TaskManager` 中仅以 `thought`、`toolCalls`、`text` 三个扁平字段存储，前端也固定按「思考 → 全量工具折叠组 → 单一回复卡片」三段式渲染。

当 Claude Code 等外部 Agent 在同一回合内分多批次交替输出“过程说明 + 工具调用”时（每批文本末尾通常不含换行符），所有批次的 `agent_message_chunk` 会被无缝拼接成一整段连续文本，既丢失了“说了什么 → 调了什么工具”的真实执行时序，也导致大量短句首尾粘连、难以阅读。

## Decision

在回合数据模型与任务台渲染层引入有序时间线分段（`turn.segments`），同时保持扁平字段与旧持久化数据的向后兼容：

- **后端有序分段录制（`server/task-manager.mjs`）**：为每个回合维护有序 `segments` 数组（元素类型为 `text`、`tools`、`thought`，单回合上限 400 段）。连续同类型流式块合并到当前末尾段；当文本与工具调用交替时开启新段；`tool_call_update` 更新已有 `toolCallId` 时仅原地刷新工具状态，不新开工具段。
- **扁平文本边界自动分段（`server/task-manager.mjs`、`server/acp-hub.mjs`）**：在跨工具/思考批次追加新文本段时，对扁平 `turn.text` 以及同步 `acp_prompt` 汇总文本自动补齐 `\n\n`（当上一段不以换行结尾且新段不以换行开头时），确保 `acp_wait_task`、复制结论、回报主对话均不再出现粘连。
- **前端按时间线交错渲染与视觉分层（`server/ui/task-pane.mjs`、`server/ui/task-pane.html`）**：
  - 将固定三槽位替换为 `.turn-timeline`，按 `segments` 顺序交错渲染思考块、批次折叠工具组（`.tool-group`）与文本段。
  - 区分**过程播报文本**（后随工具调用的 `text` 段，以轻量左边框块 `.timeline-step-text` 紧凑呈现）与**最终回复卡片**（末尾且后无工具调用的 `text` 段，沿用完整 `.assistant-card` 承载角色徽章、展开/收起与复制操作）。
  - 平滑帧追赶流式游标改为跨全回合 `text` / `thought` 段累计推进，已完成的先前段落 DOM 签名稳定不重绘；历史持久化数据无 `segments` 时自动合成回退分段。
- **主对话回报去噪（`server/task-pane-resource.mjs`、`server/ui/task-pane.mjs`）**：`acp_wait_task` 与面板「回报给主对话 / 附为下条上下文 / 复制结论」优先仅提取最后一批工具调用之后的最终结论段（若任务中途取消/超时未产出结论段，则自动回退完整分段文本）；同时 `acp_wait_task` 的 `tool_calls` 摘要改为按工具名聚合计数（如 `Grep×42, Read×31`），并将修改/删除的文件排在 `files_touched` 前列，避免百余次过程旁白与重复工具枚举污染主对话上下文。

## Alternatives considered

- **保留静态三槽位，仅在跨工具边界插入 `\n\n` 分段** —— 虽然能缓解文字粘连，但所有工具调用仍堆叠在顶部单个折叠组中，无法对照看出每一句说明触发了哪些工具，割裂了多步推理的上下文。
- **把每一批 `text` 段都包装成完整的 `.assistant-card` 卡片** —— Claude Code 单轮常包含十余批一两句话的过程说明，若每批都带厚重卡片头与操作按钮，视觉噪音过大且严重挤压可视高度。

## Consequences

- 代价：`acp-tasks.json` 中每个回合新增 `segments` 序列化数组（工具段仅存 `toolCallIds` 引用以控制体积）；前端流式游标需按段切片计算显示进度。
- 换来：任务台真实还原 Claude Code 等 ACP Agent 的分批输出与工具调用交错节奏，过程播报轻盈紧凑、最终结论主次分明，同时同步/异步回传给主对话的文本自动分段可读。
