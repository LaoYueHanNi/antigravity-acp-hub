import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { APPROVAL_POLICIES } from "./permission-policy.mjs";
import { TASK_PANE_HTML } from "./generated/task-pane-html.mjs";

export const TASK_PANE_RESOURCE_URI = "ui://acp-hub/task-pane.html";
export const TASK_PANE_MIME_TYPE = "text/html;profile=mcp-app";

const TASK_PANE_ENTRY_META = Object.freeze({
  ui: {
    resourceUri: TASK_PANE_RESOURCE_URI,
    visibility: ["model", "app"],
  },
  "com.google.antigravity/ui": {
    entrypoints: [{ type: "aux_pane", title: "ACP 任务台" }],
  },
});

const APP_ONLY_META = Object.freeze({
  ui: {
    visibility: ["app"],
  },
});

const approvalPolicySchema = z
  .enum(APPROVAL_POLICIES)
  .optional()
  .describe(
    "Bridge approval policy: interactive (default for dispatched tasks; auto-allows read-only tools and prompts in the right-hand ACP Task Pane for edits/shell/deletes), read_only, accept_edits, allow_all, or reject_all.",
  );

const configOptionsSchema = z
  .record(z.string(), z.union([z.string(), z.boolean()]))
  .optional()
  .describe("Optional ACP session config options passed via session/set_config_option.");

export function loadTaskPaneHtml() {
  const overridePath = process.env.ACP_HUB_TASK_PANE_HTML;
  if (overridePath && existsSync(overridePath)) {
    return readFileSync(overridePath, "utf8");
  }
  return TASK_PANE_HTML;
}

function uiToolError(hub, err, harnessId = null) {
  const stderr = hub.recentStderr(harnessId);
  const detail = stderr ? `${err.message}\n\nRecent ACP stderr:\n${stderr}` : err.message;
  return {
    isError: true,
    content: [{ type: "text", text: detail }],
  };
}

function formatWorkspaceSummary(snapshot) {
  const lines = [
    `ACP 任务台 (${snapshot.totalTasks} tasks | ${snapshot.runningCount} running | ${snapshot.waitingApprovalCount} waiting_approval)`,
  ];
  if (snapshot.activeTask) {
    const t = snapshot.activeTask;
    lines.push(
      `activeTask=${t.taskId} | sessionId=${t.sessionId} | harness=${t.harness} | status=${t.status} | title="${t.title}"`,
    );
  } else {
    lines.push("No active ACP tasks yet. Dispatch a task with acp_dispatch_task.");
  }
  return lines.join("\n");
}

function formatDispatchedSummary(result) {
  const lines = [
    `[ACP Task Dispatched] taskId=${result.taskId} | sessionId=${result.sessionId} | harness=${result.harness} | status=${result.status} | approvalPolicy=${result.approvalPolicy}`,
    `title: ${result.title}`,
    `cwd: ${result.cwd}`,
  ];
  if (result.model) lines.push(`model: ${result.model}`);
  if (result.warnings?.length) {
    lines.push(`warnings:\n- ${result.warnings.join("\n- ")}`);
  }
  lines.push(
    "The right-hand ACP Task Pane has been updated with live streaming progress. Use acp_wait_task(task_id) in a background subagent to await completion without blocking the main conversation.",
  );
  return lines.join("\n");
}

function extractTurnFinalText(turn) {
  if (!turn) return "";
  const segs = Array.isArray(turn.segments) ? turn.segments : [];
  if (segs.length > 0) {
    let lastTextIdx = -1;
    let lastToolIdx = -1;
    for (let i = 0; i < segs.length; i += 1) {
      if (segs[i].type === "text" && (segs[i].text ?? "").trim()) {
        lastTextIdx = i;
      } else if (segs[i].type === "tools" && segs[i].toolCallIds?.length > 0) {
        lastToolIdx = i;
      }
    }
    if (lastTextIdx >= 0 && lastTextIdx > lastToolIdx) {
      return segs[lastTextIdx].text;
    }
  }
  return turn.text ?? "";
}

function summarizeToolCallsCompact(toolCalls) {
  const counts = new Map();
  let failedCount = 0;
  let runningCount = 0;
  for (const tc of toolCalls) {
    const name = tc.toolName || "unknown";
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if (tc.status === "failed") failedCount += 1;
    else if (tc.status === "in_progress" || tc.status === "pending") runningCount += 1;
  }
  const summary = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => `${name}×${n}`)
    .join(", ");
  const extras = [];
  if (runningCount > 0) extras.push(`${runningCount} running`);
  if (failedCount > 0) extras.push(`${failedCount} failed`);
  return `tool_calls (${toolCalls.length}): ${summary}${extras.length ? ` (${extras.join(", ")})` : ""}`;
}

function formatWaitResult(waitRes) {
  const task = waitRes.task;
  const lastTurn = task.turns[task.turns.length - 1] ?? null;
  const header = [
    `[ACP Task:${task.harness}]`,
    `taskId=${task.taskId}`,
    `sessionId=${task.sessionId}`,
    `status=${task.status}`,
    `stopReason=${task.stopReason ?? "none"}`,
    waitRes.timedOut ? "wait=timed_out" : "wait=settled",
  ].join(" | ");

  const lines = [header];
  if (waitRes.timedOut && (task.status === "running" || task.status === "waiting_approval")) {
    lines.push(
      "[Notice] 任务仍在后台运行（尚未结束），请立即再次调用 acp_wait_task 继续守候直至进入终态。",
    );
  }
  if (task.model) lines.push(`model: ${task.model}`);
  if (task.error) lines.push(`error: ${task.error}`);
  if (task.pendingApprovals?.length) {
    lines.push(
      "pending_approvals (waiting for approval; watcher may resolve via acp_resolve_approval within delegated safety rules, or escalate to human):",
    );
    for (const a of task.pendingApprovals) {
      const locStr = a.locations?.length ? ` locations=${a.locations.join(",")}` : "";
      lines.push(
        `- approvalId=${a.approvalId} tool=${a.toolName} kind=${a.kind || "unknown"} title="${a.title}"${locStr} input=${a.inputSummary}`,
      );
      if (a.preview) {
        if (a.preview.type === "command" && a.preview.command) {
          lines.push(`  command: ${String(a.preview.command).slice(0, 400)}`);
        } else if (a.preview.type === "diff") {
          if (a.preview.oldText) {
            lines.push(`  diff_old: ${String(a.preview.oldText).slice(0, 240)}`);
          }
          if (a.preview.newText) {
            lines.push(`  diff_new: ${String(a.preview.newText).slice(0, 240)}`);
          }
        } else if (a.preview.patch || a.preview.content) {
          lines.push(`  preview: ${String(a.preview.patch ?? a.preview.content).slice(0, 400)}`);
        }
      }
    }
  }
  if (task.files?.length) {
    const edited = task.files.filter(
      (f) => f.actions.includes("edit") || f.actions.includes("delete"),
    );
    const readOnly = task.files.filter(
      (f) => !f.actions.includes("edit") && !f.actions.includes("delete"),
    );
    const orderedFiles = [...edited, ...readOnly];
    lines.push(
      `files_touched (${orderedFiles.length}):\n${orderedFiles
        .map((f) => `- [${f.actions.join(",")}] ${f.displayPath}`)
        .join("\n")}`,
    );
  }
  if (lastTurn?.warnings?.length) {
    lines.push(`warnings:\n- ${lastTurn.warnings.join("\n- ")}`);
  }
  if (lastTurn?.deniedPermissions?.length) {
    lines.push("denied_permissions:");
    for (const item of lastTurn.deniedPermissions) {
      lines.push(
        `- tool=${item.toolName} kind=${item.kind || "unknown"} title="${item.title}" reason=${item.reason ?? item.policy}`,
      );
    }
  }
  if (lastTurn?.elicitations?.length) {
    lines.push("agent_questions:");
    for (const q of lastTurn.elicitations) {
      lines.push(`- ${q.message}`);
    }
  }
  if (lastTurn?.toolCalls?.length) {
    lines.push(summarizeToolCallsCompact(lastTurn.toolCalls));
  }
  if (lastTurn?.plan?.length) {
    lines.push(
      `plan:\n${lastTurn.plan.map((p) => `- [${p.status ?? "pending"}] ${p.content}`).join("\n")}`,
    );
  }
  const finalText = extractTurnFinalText(lastTurn);
  if (finalText) {
    lines.push("", finalText);
  } else {
    lines.push("", "(No assistant text produced yet)");
  }
  return lines.join("\n");
}

function formatMultiWaitResult(multiRes) {
  const header = [
    `[ACP Multi-Wait]`,
    `watched=${multiRes.tasks.length}`,
    `remaining=${multiRes.pendingTaskIds.length}`,
    `triggered=${multiRes.triggeredTaskId ?? "none"}`,
    multiRes.timedOut ? "wait=timed_out" : "wait=event",
  ].join(" | ");

  const lines = [header];
  if (multiRes.timedOut && multiRes.pendingTaskIds.length > 0) {
    lines.push(
      `[Notice] 以下任务仍在运行，请继续调用 acp_wait_task(task_ids=${JSON.stringify(
        multiRes.pendingTaskIds,
      )}) 守候。`,
    );
  } else if (multiRes.pendingTaskIds.length > 0) {
    lines.push(
      `remaining_task_ids: ${JSON.stringify(multiRes.pendingTaskIds)}`,
    );
  }
  lines.push("watched_tasks:");
  for (const t of multiRes.tasks) {
    const aprHint = t.pendingApprovalCount > 0 ? ` pendingApprovals=${t.pendingApprovalCount}` : "";
    lines.push(`- ${t.taskId} [${t.status}] (${t.harness}) ${t.title}${aprHint}`);
  }
  if (multiRes.triggeredTask) {
    lines.push(
      "",
      formatWaitResult({ timedOut: false, task: multiRes.triggeredTask }),
    );
  }
  return lines.join("\n");
}

const scopeSchema = z
  .enum(["workspace", "all"])
  .optional()
  .describe("Task list scope filter: workspace (default; current workspace roots) or all.");

const projectCwdSchema = z
  .string()
  .optional()
  .describe("Optional explicit project cwd selected in the task pane filter.");

const ROOTS_CACHE_TTL_MS = 8_000;

function rootUriToPath(uri) {
  if (!uri || typeof uri !== "string") return null;
  if (uri.startsWith("file://")) {
    try {
      return fileURLToPath(uri);
    } catch {
      return null;
    }
  }
  return null;
}

function createScopeResolver(server) {
  let cachedRoots = null;
  let cachedAt = 0;
  let lastExplicitCwd = null;

  return {
    rememberExplicitCwd(cwd) {
      if (typeof cwd === "string" && cwd.trim()) {
        lastExplicitCwd = cwd.trim();
      }
    },
    async resolveWorkspaceRoots(explicitCwd = null) {
      if (typeof explicitCwd === "string" && explicitCwd.trim()) {
        lastExplicitCwd = explicitCwd.trim();
      }

      const now = Date.now();
      const supportsRoots = Boolean(server?.server?.getClientCapabilities?.()?.roots);
      if (supportsRoots) {
        if (cachedRoots && now - cachedAt < ROOTS_CACHE_TTL_MS) {
          if (cachedRoots.length > 0) return cachedRoots;
        } else {
          try {
            const res = await Promise.race([
              server.server.listRoots(),
              new Promise((_, reject) =>
                setTimeout(() => reject(new Error("listRoots timeout")), 1200),
              ),
            ]);
            const paths = (res?.roots ?? [])
              .map((r) => rootUriToPath(r?.uri))
              .filter(Boolean);
            cachedRoots = paths;
            cachedAt = Date.now();
            if (paths.length > 0) return paths;
          } catch {
            // Fall through to explicit cwd fallback
          }
        }
      }

      if (typeof explicitCwd === "string" && explicitCwd.trim()) {
        return [explicitCwd.trim()];
      }
      return lastExplicitCwd ? [lastExplicitCwd] : [];
    },
  };
}

export function registerTaskPaneApp(server, hub) {
  const scopeResolver = createScopeResolver(server);
  const resolveEffectiveRoots = async (projectCwd = null, explicitCwd = null) => {
    if (typeof projectCwd === "string" && projectCwd.trim()) {
      return [projectCwd.trim()];
    }
    return scopeResolver.resolveWorkspaceRoots(explicitCwd);
  };
  server.registerResource(
    "acp-hub-task-pane",
    TASK_PANE_RESOURCE_URI,
    {
      title: "ACP 任务台",
      description:
        "Interactive right-hand side pane (aux_pane) for live ACP task streaming, file preview, interactive permission approvals, follow-ups, and handoff back to the main conversation.",
      mimeType: TASK_PANE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: TASK_PANE_MIME_TYPE,
          text: loadTaskPaneHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    }),
  );

  // Single aux_pane entrypoint tool:
  // - Called with {} (e.g. from the side pane "+" menu) or task_id only -> opens/focuses ACP Task Pane.
  // - Called with prompt -> dispatches an async background ACP task and auto-opens/updates ACP Task Pane.
  server.registerTool(
    "acp_dispatch_task",
    {
      title: "ACP 任务台",
      description:
        "Dispatch an asynchronous ACP task to a configured harness (e.g. Claude Code) and automatically open/update the right-hand ACP Task Pane for live streaming preview, file inspection, interactive permission approvals, and direct follow-ups. When called with empty arguments ({}) or only task_id/session_id, opens or focuses the ACP Task Pane without starting a new turn.",
      inputSchema: {
        prompt: z
          .string()
          .optional()
          .describe(
            "Task prompt to run asynchronously in the background. Omit to simply open or focus the right-hand ACP Task Pane.",
          ),
        harness: z
          .string()
          .optional()
          .describe("Target ACP harness ID (defaults to defaultHarness in acp-harnesses.json)."),
        cwd: z
          .string()
          .optional()
          .describe(
            "Absolute working directory path (required when starting a new session task; also recommended when opening the pane so tasks are scoped to the current workspace).",
          ),
        session_id: z
          .string()
          .optional()
          .describe("Optional existing composite session_id (<harness>:<nativeId>) to reuse."),
        task_id: z
          .string()
          .optional()
          .describe(
            "Optional existing task_id to focus in the pane, or to send a follow-up turn when combined with prompt.",
          ),
        title: z
          .string()
          .optional()
          .describe("Optional concise task title shown in the right-hand ACP Task Pane header."),
        mode: z.string().optional().describe("Optional ACP session mode id."),
        approval_policy: approvalPolicySchema,
        model: z.string().optional().describe("Optional model ID override."),
        config_options: configOptionsSchema,
        additional_directories: z
          .array(z.string())
          .optional()
          .describe("Optional additional absolute directory paths."),
        timeout_seconds: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Turn timeout in seconds (default 1800)."),
      },
      _meta: TASK_PANE_ENTRY_META,
    },
    async (args = {}) => {
      try {
        if (!args.prompt || !args.prompt.trim()) {
          const workspaceRoots = await scopeResolver.resolveWorkspaceRoots(args.cwd ?? null);
          const snapshot = hub.getWorkspaceSnapshot({
            activeTaskId: args.task_id ?? null,
            sessionId: args.session_id ?? null,
            workspaceRoots,
            scope: "workspace",
          });
          return {
            content: [{ type: "text", text: formatWorkspaceSummary(snapshot) }],
            structuredContent: snapshot,
          };
        }

        const dispatched = await hub.dispatchTask({
          harness: args.harness,
          cwd: args.cwd,
          sessionId: args.session_id,
          taskId: args.task_id,
          title: args.title,
          prompt: args.prompt,
          mode: args.mode,
          approvalPolicy: args.approval_policy,
          model: args.model,
          configOptions: args.config_options,
          additionalDirectories: args.additional_directories,
          timeoutSeconds: args.timeout_seconds,
          source: "model",
        });
        const workspaceRoots = await scopeResolver.resolveWorkspaceRoots(dispatched.cwd);
        const workspace = hub.getWorkspaceSnapshot({
          activeTaskId: dispatched.taskId,
          workspaceRoots,
          scope: "workspace",
        });

        return {
          content: [{ type: "text", text: formatDispatchedSummary(dispatched) }],
          structuredContent: workspace,
        };
      } catch (err) {
        return uiToolError(hub, err, args.harness ?? null);
      }
    },
  );

  // Model-callable waiter tool for background subagents to await one or multiple async ACP tasks.
  server.registerTool(
    "acp_wait_task",
    {
      title: "Wait for ACP Task(s)",
      description:
        "Wait for one (task_id) or multiple (task_ids) asynchronous ACP tasks dispatched via acp_dispatch_task. In multi-task mode, returns immediately as soon as ANY watched task settles (completed/failed/cancelled) or enters waiting_approval (when return_on_approval=true), allowing a single watcher subagent to multiplex N concurrent ACP tasks.",
      inputSchema: {
        task_id: z
          .string()
          .min(1)
          .optional()
          .describe("Single task ID returned by acp_dispatch_task (use task_ids to watch multiple tasks concurrently)."),
        task_ids: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe(
            "Multiple task IDs to watch concurrently with a single watcher subagent; returns as soon as any one task settles or needs approval.",
          ),
        timeout_seconds: z
          .number()
          .int()
          .positive()
          .max(150)
          .optional()
          .describe(
            "Maximum seconds to wait in this call before returning current snapshot (default 120, max 150 to stay safely below MCP transport timeout).",
          ),
        return_on_approval: z
          .boolean()
          .optional()
          .describe(
            "Return early if any watched task pauses on waiting_approval so the watcher can evaluate and resolve via acp_resolve_approval or escalate to the user (default true).",
          ),
      },
    },
    async (args = {}) => {
      try {
        const mergedIds = [];
        if (args.task_id) mergedIds.push(args.task_id);
        if (Array.isArray(args.task_ids)) mergedIds.push(...args.task_ids);
        const uniqueIds = Array.from(new Set(mergedIds));
        if (uniqueIds.length === 0) {
          throw new Error("Either task_id or task_ids must be provided.");
        }

        const returnOnApproval = args.return_on_approval ?? true;

        if (uniqueIds.length === 1) {
          const waitRes = await hub.waitTask(uniqueIds[0], {
            timeoutSeconds: args.timeout_seconds ?? 120,
            returnOnApproval,
          });
          return {
            content: [{ type: "text", text: formatWaitResult(waitRes) }],
          };
        }

        const multiRes = await hub.waitTasks(uniqueIds, {
          timeoutSeconds: args.timeout_seconds ?? 120,
          returnOnApproval,
        });
        return {
          content: [{ type: "text", text: formatMultiWaitResult(multiRes) }],
        };
      } catch (err) {
        return uiToolError(hub, err);
      }
    },
  );

  // Model-callable delegated approval tool for watcher subagents.
  // Intentionally excludes allow_all_turn so agents cannot self-escalate a whole turn to allow_all.
  server.registerTool(
    "acp_resolve_approval",
    {
      title: "Resolve Pending ACP Permission Approval (Agent)",
      description:
        "Approve or reject a pending ACP permission request returned by acp_wait_task(return_on_approval=true). Intended for watcher subagents enforcing explicit safety boundaries delegated by the main agent/user. Decisions are audited in the right-hand ACP Task Pane. Escalating an entire turn to allow_all_turn is restricted to human UI clicks.",
      inputSchema: {
        approval_id: z
          .string()
          .min(1)
          .describe("Pending approvalId from acp_wait_task pending_approvals."),
        decision: z
          .enum(["allow_once", "allow_edits_turn", "reject"])
          .describe(
            "Delegated decision: allow_once (approve this single action), allow_edits_turn (allow file edits for the rest of this turn while still prompting for execute/delete), or reject (deny this action).",
          ),
        reason: z
          .string()
          .optional()
          .describe(
            "Short explanation of why this request was allowed or rejected (recorded in the task pane audit trail).",
          ),
      },
    },
    async (args) => {
      try {
        const res = hub.resolveApproval(args.approval_id, args.decision, {
          actor: "agent",
          reason: args.reason ?? null,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  resolved: res.resolved,
                  approvalId: res.approvalId,
                  taskId: res.taskId,
                  decision: res.decision,
                  approved: res.approved,
                  actor: res.actor,
                  reason: res.reason,
                  escalateToPolicy: res.escalateToPolicy ?? null,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return uiToolError(hub, err);
      }
    },
  );

  // --- App-Only tools (strictly hidden from LLM models) ---

  server.registerTool(
    "acp_ui_get_workspace",
    {
      title: "Get ACP Task Workspace Snapshot",
      description: "App-only tool to fetch the full task list and active task detail.",
      inputSchema: {
        task_id: z.string().optional().describe("Optional task ID to focus."),
        scope: scopeSchema,
        project_cwd: projectCwdSchema,
      },
      _meta: APP_ONLY_META,
    },
    async (args = {}) => {
      try {
        const workspaceRoots = await resolveEffectiveRoots(args.project_cwd ?? null);
        const snapshot = hub.getWorkspaceSnapshot({
          activeTaskId: args.task_id ?? null,
          workspaceRoots,
          scope: args.scope ?? "workspace",
        });
        return {
          content: [{ type: "text", text: formatWorkspaceSummary(snapshot) }],
          structuredContent: snapshot,
        };
      } catch (err) {
        return uiToolError(hub, err);
      }
    },
  );

  server.registerTool(
    "acp_ui_poll_task",
    {
      title: "Poll ACP Task Incremental State",
      description:
        "App-only tool for lightweight incremental polling of the focused task and global pending approval counters.",
      inputSchema: {
        task_id: z.string().optional().describe("Focused task ID."),
        since_seq: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Last observed sequence number for task_id."),
        scope: scopeSchema,
        project_cwd: projectCwdSchema,
      },
      _meta: APP_ONLY_META,
    },
    async (args = {}) => {
      try {
        const workspaceRoots = await resolveEffectiveRoots(args.project_cwd ?? null);
        const polled = hub.pollTask(args.task_id ?? null, {
          sinceSeq: args.since_seq ?? 0,
          workspaceRoots,
          scope: args.scope ?? "workspace",
        });
        return {
          content: [
            {
              type: "text",
              text: `poll task=${polled.activeTaskId ?? "none"} seq=${polled.seq} unchanged=${polled.unchanged}`,
            },
          ],
          structuredContent: polled,
        };
      } catch (err) {
        return uiToolError(hub, err);
      }
    },
  );

  server.registerTool(
    "acp_ui_follow_up_task",
    {
      title: "Send Follow-up to ACP Task",
      description:
        "App-only tool allowing the user to send a follow-up prompt directly from the right-hand ACP Task Pane.",
      inputSchema: {
        task_id: z.string().min(1).describe("Target task ID."),
        message: z.string().min(1).describe("Follow-up prompt text."),
        approval_policy: approvalPolicySchema,
        mode: z.string().optional().describe("Optional mode override for this turn."),
        scope: scopeSchema,
        project_cwd: projectCwdSchema,
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await hub.followUpTask({
          taskId: args.task_id,
          message: args.message,
          approvalPolicy: args.approval_policy,
          mode: args.mode,
        });
        const workspaceRoots = await resolveEffectiveRoots(args.project_cwd ?? null);
        const workspace = hub.getWorkspaceSnapshot({
          activeTaskId: res.taskId,
          workspaceRoots,
          scope: args.scope ?? "workspace",
        });
        return {
          content: [{ type: "text", text: formatDispatchedSummary(res) }],
          structuredContent: workspace,
        };
      } catch (err) {
        return uiToolError(hub, err);
      }
    },
  );

  server.registerTool(
    "acp_ui_resolve_approval",
    {
      title: "Resolve Pending ACP Permission Approval",
      description:
        "App-only tool for human users to approve or reject a suspended ACP permission request in the right-hand ACP Task Pane.",
      inputSchema: {
        approval_id: z.string().min(1).describe("Pending approval ID."),
        decision: z
          .enum(["allow_once", "allow_edits_turn", "allow_all_turn", "reject"])
          .describe("Human decision for this pending tool permission request."),
        scope: scopeSchema,
        project_cwd: projectCwdSchema,
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = hub.resolveApproval(args.approval_id, args.decision);
        const workspaceRoots = await resolveEffectiveRoots(args.project_cwd ?? null);
        const workspace = hub.getWorkspaceSnapshot({
          activeTaskId: res.taskId,
          workspaceRoots,
          scope: args.scope ?? "workspace",
        });
        return {
          content: [
            {
              type: "text",
              text: `Approval ${args.approval_id} resolved with decision=${args.decision}.`,
            },
          ],
          structuredContent: workspace,
        };
      } catch (err) {
        return uiToolError(hub, err);
      }
    },
  );

  server.registerTool(
    "acp_ui_cancel_task",
    {
      title: "Cancel Running ACP Task",
      description: "App-only tool to cancel a running ACP task turn from the right-hand pane.",
      inputSchema: {
        task_id: z.string().min(1).describe("Target task ID to cancel."),
        scope: scopeSchema,
        project_cwd: projectCwdSchema,
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        await hub.cancelTask(args.task_id);
        const workspaceRoots = await resolveEffectiveRoots(args.project_cwd ?? null);
        const workspace = hub.getWorkspaceSnapshot({
          activeTaskId: args.task_id,
          workspaceRoots,
          scope: args.scope ?? "workspace",
        });
        return {
          content: [{ type: "text", text: `Cancelled ACP task ${args.task_id}.` }],
          structuredContent: workspace,
        };
      } catch (err) {
        return uiToolError(hub, err);
      }
    },
  );

  server.registerTool(
    "acp_ui_close_task_session",
    {
      title: "Close ACP Task Session",
      description: "App-only tool to close the ACP session backing a task from the right-hand pane.",
      inputSchema: {
        task_id: z.string().min(1).describe("Target task ID whose session should be closed."),
        scope: scopeSchema,
        project_cwd: projectCwdSchema,
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        await hub.closeTaskSession(args.task_id);
        const workspaceRoots = await resolveEffectiveRoots(args.project_cwd ?? null);
        const workspace = hub.getWorkspaceSnapshot({
          activeTaskId: args.task_id,
          workspaceRoots,
          scope: args.scope ?? "workspace",
        });
        return {
          content: [{ type: "text", text: `Closed session for ACP task ${args.task_id}.` }],
          structuredContent: workspace,
        };
      } catch (err) {
        return uiToolError(hub, err);
      }
    },
  );

  server.registerTool(
    "acp_ui_remove_task",
    {
      title: "Remove Finished ACP Task",
      description: "App-only tool to remove a finished/cancelled/failed task from the right-hand pane.",
      inputSchema: {
        task_id: z.string().min(1).describe("Target task ID to remove."),
        scope: scopeSchema,
        project_cwd: projectCwdSchema,
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const workspaceRoots = await resolveEffectiveRoots(args.project_cwd ?? null);
        const res = hub.removeTask(args.task_id, {
          workspaceRoots,
          scope: args.scope ?? "workspace",
        });
        return {
          content: [{ type: "text", text: `Removed ACP task ${args.task_id}.` }],
          structuredContent: res.workspace,
        };
      } catch (err) {
        return uiToolError(hub, err);
      }
    },
  );

  server.registerTool(
    "acp_ui_clear_completed_tasks",
    {
      title: "Clear Completed ACP Tasks",
      description:
        "App-only tool to clear all finished/failed/cancelled tasks in the current task pane scope.",
      inputSchema: {
        scope: scopeSchema,
        project_cwd: projectCwdSchema,
      },
      _meta: APP_ONLY_META,
    },
    async (args = {}) => {
      try {
        const workspaceRoots = await resolveEffectiveRoots(args.project_cwd ?? null);
        const res = hub.clearCompletedTasks({
          workspaceRoots,
          scope: args.scope ?? "workspace",
        });
        return {
          content: [{ type: "text", text: `Cleared ${res.removedCount} finished ACP tasks.` }],
          structuredContent: res.workspace,
        };
      } catch (err) {
        return uiToolError(hub, err);
      }
    },
  );
}
