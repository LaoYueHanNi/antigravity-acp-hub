import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  classifyFileAction,
  extractDiffPreview,
  extractPathsFromToolMeta,
} from "./permission-policy.mjs";

const MAX_TASKS = 30;
const MAX_TURNS_PER_TASK = 40;
const MAX_SEGMENTS_PER_TURN = 400;
const MAX_TEXT_CHARS = 120_000;
const MAX_THOUGHT_CHARS = 60_000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 180_000;
const PERSIST_DEBOUNCE_MS = 1_500;
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

export function getDefaultTasksStorePath() {
  return process.env.ACP_HUB_TASKS_PATH || join(homedir(), ".gemini", "config", "acp-tasks.json");
}

function summarizeInput(rawInput) {
  if (rawInput == null) return "";
  try {
    const serialized = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput);
    return serialized.length > 260 ? `${serialized.slice(0, 260)}...` : serialized;
  } catch {
    return String(rawInput);
  }
}

function appendBounded(current, chunk, maxChars, { ensureParagraphBreak = false } = {}) {
  if (!chunk) return current;
  let sep = "";
  if (
    ensureParagraphBreak &&
    current.length > 0 &&
    !current.endsWith("\n") &&
    !chunk.startsWith("\n")
  ) {
    sep = "\n\n";
  } else if (
    ensureParagraphBreak &&
    current.length > 0 &&
    current.endsWith("\n") &&
    !current.endsWith("\n\n") &&
    !chunk.startsWith("\n")
  ) {
    sep = "\n";
  }
  const combined = current + sep + chunk;
  if (combined.length <= maxChars) return combined;
  return combined.slice(combined.length - maxChars);
}

function normalizeRestoredSegments(rawSegments, tcMap) {
  if (!Array.isArray(rawSegments) || rawSegments.length === 0) return [];
  const result = [];
  for (const seg of rawSegments.slice(-MAX_SEGMENTS_PER_TURN)) {
    if (!seg || typeof seg !== "object") continue;
    const id = typeof seg.id === "string" && seg.id ? seg.id : `seg_${result.length + 1}`;
    if (seg.type === "text" || seg.type === "thought") {
      result.push({
        id,
        type: seg.type,
        text: String(seg.text ?? ""),
      });
    } else if (seg.type === "tools" && Array.isArray(seg.toolCallIds)) {
      const validIds = seg.toolCallIds.filter((tid) => typeof tid === "string" && tcMap.has(tid));
      if (validIds.length > 0) {
        result.push({
          id,
          type: "tools",
          toolCallIds: validIds,
        });
      }
    }
  }
  return result;
}

function deriveTaskTitle(prompt, explicitTitle) {
  if (explicitTitle && String(explicitTitle).trim()) {
    return String(explicitTitle).trim().slice(0, 80);
  }
  const firstLine = String(prompt ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "ACP 会话任务";
  return firstLine.length > 56 ? `${firstLine.slice(0, 56)}…` : firstLine;
}

function normalizeFilePath(cwd, rawPath) {
  if (!rawPath || typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  // Ignore glob patterns so the Files Touched list stays clickable for fileView.
  if (/[*?[\]{}]/.test(trimmed)) return null;
  try {
    const abs = isAbsolute(trimmed) ? resolve(trimmed) : cwd ? resolve(cwd, trimmed) : trimmed;
    const displayPath = cwd ? relative(cwd, abs) || abs : abs;
    return {
      key: process.platform === "win32" ? abs.toLowerCase() : abs,
      path: abs,
      displayPath: displayPath.startsWith("..") ? abs : displayPath,
    };
  } catch {
    return null;
  }
}

function selectApprovalOption(options = [], kindPreference = []) {
  for (const kind of kindPreference) {
    const found = options.find((opt) => opt.kind === kind);
    if (found) return found;
  }
  return null;
}

/**
 * Task registry, real-time stream recorder, touched-files aggregator,
 * interactive approval queue, wait-notifier, and atomic JSON persistence
 * for ACP Hub tasks.
 */
function normalizePathKey(rawPath) {
  if (!rawPath || typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  try {
    const abs = resolve(trimmed);
    return process.platform === "win32" ? abs.toLowerCase() : abs;
  } catch {
    return trimmed;
  }
}

function normalizeWorkspaceRoots(workspaceRoots) {
  if (!Array.isArray(workspaceRoots)) return [];
  const seen = new Set();
  const result = [];
  for (const raw of workspaceRoots) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const abs = resolve(raw.trim());
    const key = normalizePathKey(abs);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(abs);
  }
  return result;
}

function isTaskInWorkspaceRoots(task, normalizedRoots) {
  if (!task?.cwd || normalizedRoots.length === 0) return false;
  const taskKey = normalizePathKey(task.cwd);
  if (!taskKey) return false;
  for (const root of normalizedRoots) {
    const rootKey = normalizePathKey(root);
    if (!rootKey) continue;
    if (taskKey === rootKey) return true;
    const prefix = rootKey.endsWith(sep) ? rootKey : `${rootKey}${sep}`;
    if (taskKey.startsWith(prefix)) return true;
  }
  return false;
}

function summarizeAvailableProjects(allOrderedTasks) {
  const byKey = new Map();
  for (const task of allOrderedTasks) {
    const rawCwd = typeof task?.cwd === "string" ? task.cwd.trim() : "";
    if (!rawCwd) continue;
    const key = normalizePathKey(rawCwd);
    if (!key) continue;
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      byKey.set(key, {
        cwd: rawCwd,
        name: basename(rawCwd) || rawCwd,
        count: 1,
      });
    }
  }
  return Array.from(byKey.values());
}

export class TaskManager {
  constructor({
    approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
    persistPath = undefined,
  } = {}) {
    this.approvalTimeoutMs = approvalTimeoutMs;
    // persistPath === null explicitly disables disk persistence (e.g. unit tests)
    this.persistPath = persistPath === undefined ? getDefaultTasksStorePath() : persistPath;
    this.tasks = new Map();
    this.taskOrder = [];
    this.sessionTaskIndex = new Map();
    this.approvals = new Map();
    this.waiters = new Map();
    this.taskSeq = 0;
    this.approvalSeq = 0;
    this.persistTimer = null;
    this.loadWarning = null;

    if (this.persistPath) {
      this.#loadFromDisk();
    }
  }

  #loadFromDisk() {
    if (!this.persistPath || !existsSync(this.persistPath)) return;
    try {
      const raw = readFileSync(this.persistPath, "utf8");
      if (!raw.trim()) return;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.tasks)) return;

      const restoredTasks = parsed.tasks.slice(-MAX_TASKS);
      let maxSeqNum = 0;

      for (const item of restoredTasks) {
        if (!item?.taskId || !item?.harness) continue;
        const seqMatch = String(item.taskId).match(/^task_(\d+)_/);
        if (seqMatch) {
          maxSeqNum = Math.max(maxSeqNum, Number(seqMatch[1]) || 0);
        }

        const wasInterrupted = !TERMINAL_STATUSES.has(item.status);
        const turns = Array.isArray(item.turns)
          ? item.turns.slice(-MAX_TURNS_PER_TASK).map((t, idx) => {
              const tcMap = new Map();
              for (const tc of t.toolCalls ?? []) {
                if (!tc?.toolCallId) continue;
                tcMap.set(tc.toolCallId, tc);
              }
              const turnInterrupted = !TERMINAL_STATUSES.has(t.status);
              const segments = normalizeRestoredSegments(t.segments, tcMap);
              return {
                turnIndex: t.turnIndex ?? idx + 1,
                source: t.source ?? "model",
                prompt: String(t.prompt ?? ""),
                approvalPolicy: t.approvalPolicy ?? item.approvalPolicy ?? "interactive",
                status: turnInterrupted ? "cancelled" : t.status,
                startedAt: t.startedAt ?? item.createdAt ?? Date.now(),
                finishedAt: t.finishedAt ?? item.updatedAt ?? Date.now(),
                text: String(t.text ?? ""),
                thought: String(t.thought ?? ""),
                toolCalls: tcMap,
                segments,
                segmentSeq: segments.length,
                plan: Array.isArray(t.plan) ? t.plan : null,
                deniedPermissions: Array.isArray(t.deniedPermissions)
                  ? t.deniedPermissions
                  : [],
                approvalAudit: Array.isArray(t.approvalAudit) ? t.approvalAudit : [],
                elicitations: Array.isArray(t.elicitations) ? t.elicitations : [],
                warnings: Array.isArray(t.warnings) ? t.warnings : [],
                stopReason: turnInterrupted ? "server_restart" : t.stopReason ?? null,
                error: turnInterrupted
                  ? "ACP Hub 服务重启，运行中回合已中断"
                  : t.error ?? null,
              };
            })
          : [];

        const filesMap = new Map();
        for (const f of item.files ?? []) {
          if (!f?.path) continue;
          const key = process.platform === "win32" ? f.path.toLowerCase() : f.path;
          filesMap.set(key, {
            path: f.path,
            displayPath: f.displayPath || f.path,
            actions: new Set(Array.isArray(f.actions) ? f.actions : ["other"]),
            lastToolName: f.lastToolName || "unknown",
            updatedAt: f.updatedAt ?? item.updatedAt ?? Date.now(),
          });
        }

        const task = {
          taskId: item.taskId,
          sessionId: item.sessionId ?? null,
          harness: item.harness,
          harnessDisplayName: item.harnessDisplayName || item.harness,
          cwd: item.cwd || "",
          title: item.title || "ACP 历史任务",
          status: wasInterrupted ? "cancelled" : item.status,
          sessionClosed: true,
          restoredFromDisk: true,
          createdAt: item.createdAt ?? Date.now(),
          updatedAt: item.updatedAt ?? Date.now(),
          startedAt: item.startedAt ?? item.createdAt ?? Date.now(),
          finishedAt: item.finishedAt ?? item.updatedAt ?? Date.now(),
          mode: item.mode ?? null,
          model: item.model ?? null,
          approvalPolicy: item.approvalPolicy ?? "interactive",
          stopReason: wasInterrupted ? "server_restart" : item.stopReason ?? null,
          error: wasInterrupted
            ? "ACP Hub 服务重启，运行中回合已中断"
            : item.error ?? null,
          turns,
          files: filesMap,
          pendingApprovals: new Map(),
          seq: Math.max(1, Number(item.seq) || 1),
        };

        this.tasks.set(task.taskId, task);
        this.taskOrder.push(task.taskId);
        if (task.sessionId) {
          this.sessionTaskIndex.set(task.sessionId, task.taskId);
        }
      }

      this.taskSeq = Math.max(this.taskSeq, maxSeqNum);
    } catch (err) {
      this.loadWarning = `Failed to load persisted ACP tasks: ${err.message}`;
    }
  }

  #schedulePersist(immediate = false) {
    if (!this.persistPath) return;
    if (immediate) {
      if (this.persistTimer) {
        clearTimeout(this.persistTimer);
        this.persistTimer = null;
      }
      this.#flushPersistSync();
      return;
    }
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.#flushPersistSync();
    }, PERSIST_DEBOUNCE_MS);
  }

  #flushPersistSync() {
    if (!this.persistPath) return;
    try {
      const dir = dirname(this.persistPath);
      mkdirSync(dir, { recursive: true });
      const payload = {
        version: 1,
        savedAt: Date.now(),
        tasks: this.taskOrder
          .map((id) => this.tasks.get(id))
          .filter(Boolean)
          .map((task) => {
            const detail = this.serializeTaskDetail(task);
            // Never persist ephemeral pendingApprovals across restarts
            delete detail.pendingApprovals;
            return detail;
          }),
      };
      const tmpPath = `${this.persistPath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      try {
        renameSync(tmpPath, this.persistPath);
      } catch (renameErr) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
        throw renameErr;
      }
    } catch {
      // Best-effort persistence: never crash live ACP turns on transient disk errors.
    }
  }

  #bumpTask(task, { immediatePersist = false } = {}) {
    task.updatedAt = Date.now();
    task.seq += 1;
    this.#notifyWaiters(task);
    this.#schedulePersist(immediatePersist);
  }

  #notifyWaiters(task) {
    const listeners = this.waiters.get(task.taskId);
    if (!listeners || listeners.size === 0) return;
    for (const listener of Array.from(listeners)) {
      listener(task);
    }
  }

  #evictIfNeeded() {
    while (this.taskOrder.length > MAX_TASKS) {
      // Never evict running or waiting_approval tasks.
      const evictIndex = this.taskOrder.findIndex((id) => {
        const t = this.tasks.get(id);
        return t && TERMINAL_STATUSES.has(t.status) && t.pendingApprovals.size === 0;
      });
      if (evictIndex === -1) {
        break;
      }
      const [evictedId] = this.taskOrder.splice(evictIndex, 1);
      const evicted = this.tasks.get(evictedId);
      if (evicted) {
        this.cancelPendingApprovalsForTask(evictedId, "Task evicted from history cache.");
        if (this.sessionTaskIndex.get(evicted.sessionId) === evictedId) {
          this.sessionTaskIndex.delete(evicted.sessionId);
        }
        this.tasks.delete(evictedId);
        this.waiters.delete(evictedId);
      }
    }
  }

  createTask({
    sessionId,
    harness,
    harnessDisplayName = null,
    cwd,
    title = null,
    prompt = "",
    mode = null,
    model = null,
    approvalPolicy = "read_only",
  }) {
    this.taskSeq += 1;
    const suffix = randomBytes(2).toString("hex");
    const taskId = `task_${this.taskSeq}_${suffix}`;
    const now = Date.now();

    const task = {
      taskId,
      sessionId,
      harness,
      harnessDisplayName: harnessDisplayName || harness,
      cwd,
      title: deriveTaskTitle(prompt, title),
      status: "running",
      sessionClosed: false,
      restoredFromDisk: false,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      finishedAt: null,
      mode,
      model,
      approvalPolicy,
      stopReason: null,
      error: null,
      turns: [],
      files: new Map(),
      pendingApprovals: new Map(),
      seq: 1,
    };

    this.tasks.set(taskId, task);
    this.taskOrder.push(taskId);
    if (sessionId) {
      this.sessionTaskIndex.set(sessionId, taskId);
    }
    this.#evictIfNeeded();
    this.#schedulePersist(true);
    return task;
  }

  getTask(taskId) {
    return this.tasks.get(taskId) ?? null;
  }

  findTaskBySession(sessionId) {
    const taskId = this.sessionTaskIndex.get(sessionId);
    if (!taskId) return null;
    return this.tasks.get(taskId) ?? null;
  }

  getOrCreateTaskForSession({
    sessionId,
    harness,
    harnessDisplayName,
    cwd,
    prompt,
    title,
    mode,
    model,
    approvalPolicy,
  }) {
    const existing = this.findTaskBySession(sessionId);
    if (existing) {
      if (title && String(title).trim()) {
        existing.title = deriveTaskTitle(prompt, title);
      }
      if (mode !== undefined) existing.mode = mode;
      if (model !== undefined) existing.model = model;
      if (approvalPolicy) existing.approvalPolicy = approvalPolicy;
      existing.sessionClosed = false;
      existing.restoredFromDisk = false;
      return existing;
    }
    return this.createTask({
      sessionId,
      harness,
      harnessDisplayName,
      cwd,
      title,
      prompt,
      mode,
      model,
      approvalPolicy,
    });
  }

  markSessionReopened(taskId, { sessionId, mode, model } = {}) {
    const task = this.tasks.get(taskId);
    if (!task) return;
    if (sessionId) {
      task.sessionId = sessionId;
      this.sessionTaskIndex.set(sessionId, taskId);
    }
    task.sessionClosed = false;
    task.restoredFromDisk = false;
    if (mode !== undefined) task.mode = mode;
    if (model !== undefined) task.model = model;
    this.#bumpTask(task, { immediatePersist: true });
  }

  startTurn(taskId, { prompt, source = "model", approvalPolicy, mode, model }) {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown ACP task "${taskId}".`);
    }
    const now = Date.now();
    const lastIdx = task.turns[task.turns.length - 1]?.turnIndex ?? 0;
    const turnIndex = lastIdx + 1;
    const turnRecord = {
      turnIndex,
      source,
      prompt: String(prompt ?? ""),
      approvalPolicy: approvalPolicy ?? task.approvalPolicy,
      status: "running",
      startedAt: now,
      finishedAt: null,
      text: "",
      thought: "",
      toolCalls: new Map(),
      segments: [],
      segmentSeq: 0,
      plan: null,
      deniedPermissions: [],
      approvalAudit: [],
      elicitations: [],
      warnings: [],
      stopReason: null,
      error: null,
    };
    task.turns.push(turnRecord);
    if (task.turns.length > MAX_TURNS_PER_TASK) {
      task.turns.splice(0, task.turns.length - MAX_TURNS_PER_TASK);
    }
    task.status = "running";
    task.stopReason = null;
    task.error = null;
    task.finishedAt = null;
    if (!task.startedAt) task.startedAt = now;
    if (approvalPolicy) task.approvalPolicy = approvalPolicy;
    if (mode !== undefined) task.mode = mode;
    if (model !== undefined) task.model = model;
    this.#bumpTask(task, { immediatePersist: true });
    return turnRecord;
  }

  #getTurn(taskId, turnIndex) {
    const task = this.tasks.get(taskId);
    if (!task) return { task: null, turn: null };
    const turn = task.turns.find((t) => t.turnIndex === turnIndex) ?? null;
    return { task, turn };
  }

  updateTurnPolicy(taskId, turnIndex, policy) {
    const { task, turn } = this.#getTurn(taskId, turnIndex);
    if (!task || !turn || !policy) return;
    turn.approvalPolicy = policy;
    task.approvalPolicy = policy;
    this.#bumpTask(task);
  }

  #pushSegment(turn, segment) {
    turn.segmentSeq = (turn.segmentSeq ?? turn.segments.length) + 1;
    const entry = { id: `seg_${turn.segmentSeq}`, ...segment };
    turn.segments.push(entry);
    if (turn.segments.length > MAX_SEGMENTS_PER_TURN) {
      turn.segments.splice(0, turn.segments.length - MAX_SEGMENTS_PER_TURN);
    }
    return entry;
  }

  appendMessageChunk(taskId, turnIndex, text) {
    if (!text) return;
    const { task, turn } = this.#getTurn(taskId, turnIndex);
    if (!task || !turn) return;
    const lastSeg = turn.segments[turn.segments.length - 1];
    const isNewTextBatch = !lastSeg || lastSeg.type !== "text";
    if (isNewTextBatch) {
      this.#pushSegment(turn, {
        type: "text",
        text: appendBounded("", text, MAX_TEXT_CHARS),
      });
    } else {
      lastSeg.text = appendBounded(lastSeg.text, text, MAX_TEXT_CHARS);
    }
    turn.text = appendBounded(turn.text, text, MAX_TEXT_CHARS, {
      ensureParagraphBreak: isNewTextBatch,
    });
    this.#bumpTask(task);
  }

  appendThoughtChunk(taskId, turnIndex, text) {
    if (!text) return;
    const { task, turn } = this.#getTurn(taskId, turnIndex);
    if (!task || !turn) return;
    const lastSeg = turn.segments[turn.segments.length - 1];
    const isNewThoughtBatch = !lastSeg || lastSeg.type !== "thought";
    if (isNewThoughtBatch) {
      this.#pushSegment(turn, {
        type: "thought",
        text: appendBounded("", text, MAX_THOUGHT_CHARS),
      });
    } else {
      lastSeg.text = appendBounded(lastSeg.text, text, MAX_THOUGHT_CHARS);
    }
    turn.thought = appendBounded(turn.thought, text, MAX_THOUGHT_CHARS, {
      ensureParagraphBreak: isNewThoughtBatch,
    });
    this.#bumpTask(task);
  }

  upsertToolCall(taskId, turnIndex, toolMeta, status) {
    const { task, turn } = this.#getTurn(taskId, turnIndex);
    if (!task || !turn) return;
    const id = toolMeta.toolCallId || `tc_${turn.toolCalls.size + 1}`;
    const existing = turn.toolCalls.get(id);
    const now = Date.now();
    const rawLocations = extractPathsFromToolMeta(toolMeta);
    const resolvedLocations = rawLocations
      .map((rawPath) => normalizeFilePath(task.cwd, rawPath)?.path ?? rawPath)
      .filter(Boolean);
    const preview = extractDiffPreview(toolMeta) ?? existing?.preview ?? null;

    const entry = {
      toolCallId: id,
      toolName: toolMeta.toolName || existing?.toolName || "unknown",
      kind: toolMeta.kind || existing?.kind || "",
      title: toolMeta.title || existing?.title || "",
      status: status || existing?.status || "pending",
      locations:
        resolvedLocations.length > 0 ? resolvedLocations : existing?.locations ?? [],
      inputSummary:
        toolMeta.rawInput != null
          ? summarizeInput(toolMeta.rawInput)
          : existing?.inputSummary ?? "",
      preview,
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
    };
    turn.toolCalls.set(id, entry);

    if (!existing) {
      const lastSeg = turn.segments[turn.segments.length - 1];
      if (lastSeg && lastSeg.type === "tools") {
        if (!lastSeg.toolCallIds.includes(id)) {
          lastSeg.toolCallIds.push(id);
        }
      } else {
        this.#pushSegment(turn, {
          type: "tools",
          toolCallIds: [id],
        });
      }
    }

    const action = classifyFileAction(toolMeta);
    for (const rawPath of rawLocations) {
      const normalized = normalizeFilePath(task.cwd, rawPath);
      if (!normalized) continue;
      const existingFile = task.files.get(normalized.key);
      if (existingFile) {
        existingFile.actions.add(action);
        existingFile.lastToolName = entry.toolName;
        existingFile.updatedAt = now;
      } else {
        task.files.set(normalized.key, {
          path: normalized.path,
          displayPath: normalized.displayPath,
          actions: new Set([action]),
          lastToolName: entry.toolName,
          updatedAt: now,
        });
      }
    }

    this.#bumpTask(task);
  }

  updatePlan(taskId, turnIndex, entries) {
    const { task, turn } = this.#getTurn(taskId, turnIndex);
    if (!task || !turn || !Array.isArray(entries)) return;
    turn.plan = entries.map((e) => ({
      content: String(e?.content ?? ""),
      status: String(e?.status ?? "pending"),
      priority: e?.priority ?? null,
    }));
    this.#bumpTask(task);
  }

  updateSessionMeta(taskId, { mode, model }) {
    const task = this.tasks.get(taskId);
    if (!task) return;
    let changed = false;
    if (mode !== undefined && mode !== task.mode) {
      task.mode = mode;
      changed = true;
    }
    if (model !== undefined && model !== task.model) {
      task.model = model;
      changed = true;
    }
    if (changed) {
      this.#bumpTask(task);
    }
  }

  recordDeniedPermission(taskId, turnIndex, item) {
    const { task, turn } = this.#getTurn(taskId, turnIndex);
    if (!task || !turn) return;
    turn.deniedPermissions.push(item);
    this.#bumpTask(task);
  }

  recordElicitation(taskId, turnIndex, item) {
    const { task, turn } = this.#getTurn(taskId, turnIndex);
    if (!task || !turn) return;
    turn.elicitations.push(item);
    this.#bumpTask(task);
  }

  finishTurn(
    taskId,
    turnIndex,
    { status = "completed", stopReason = null, warnings = [], error = null, mode, model } = {},
  ) {
    const { task, turn } = this.#getTurn(taskId, turnIndex);
    if (!task || !turn) return;
    if (TERMINAL_STATUSES.has(turn.status)) return;

    this.cancelPendingApprovalsForTask(taskId, "Turn finished.");
    const now = Date.now();
    turn.status = status;
    turn.stopReason = stopReason;
    turn.warnings = warnings ?? [];
    turn.error = error;
    turn.finishedAt = now;

    // H3 guard: only mark the overall task terminal if no other turn is still active.
    const hasOtherActiveTurn = task.turns.some(
      (t) => t !== turn && !TERMINAL_STATUSES.has(t.status),
    );
    if (!hasOtherActiveTurn) {
      task.status = status;
      task.stopReason = stopReason;
      task.error = error;
      task.finishedAt = now;
    }
    if (mode !== undefined) task.mode = mode;
    if (model !== undefined) task.model = model;

    this.#bumpTask(task, { immediatePersist: true });
  }

  /**
   * Suspend an ACP session/request_permission callback until a human approves or
   * rejects it in the aux_pane (or until timeout / cancellation fails closed).
   */
  requestInteractiveApproval({
    taskId,
    turnIndex,
    harness,
    toolMeta,
    options = [],
    timeoutMs = this.approvalTimeoutMs,
  }) {
    const { task, turn } = this.#getTurn(taskId, turnIndex);
    if (!task || !turn) {
      return Promise.resolve({
        approved: false,
        decision: "reject",
        outcome: { outcome: "cancelled" },
      });
    }

    this.approvalSeq += 1;
    const approvalId = `apr_${this.approvalSeq}_${randomBytes(2).toString("hex")}`;
    const now = Date.now();
    const effectiveTimeout = Math.max(1_000, timeoutMs ?? this.approvalTimeoutMs);
    const locations = extractPathsFromToolMeta(toolMeta)
      .map((rawPath) => normalizeFilePath(task.cwd, rawPath)?.path ?? rawPath)
      .filter(Boolean);
    const preview = extractDiffPreview(toolMeta);
    const hasAllowOnce = options.some((opt) => opt.kind === "allow_once");

    return new Promise((resolvePromise) => {
      const entry = {
        approvalId,
        taskId,
        turnIndex,
        harness,
        toolCallId: toolMeta.toolCallId ?? "",
        toolName: toolMeta.toolName ?? "unknown",
        kind: toolMeta.kind ?? "",
        title: toolMeta.title ?? "",
        locations,
        inputSummary: summarizeInput(toolMeta.rawInput),
        preview,
        willPersistAllow: !hasAllowOnce && options.some((opt) => opt.kind === "allow_always"),
        options: options.map((opt) => ({
          optionId: opt.optionId,
          name: opt.name ?? opt.kind ?? opt.optionId,
          kind: opt.kind ?? "",
        })),
        createdAt: now,
        expiresAt: now + effectiveTimeout,
        settled: false,
        timer: null,
        resolve: resolvePromise,
      };

      const settle = (result) => {
        if (entry.settled) return;
        entry.settled = true;
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        this.approvals.delete(approvalId);
        task.pendingApprovals.delete(approvalId);
        if (task.pendingApprovals.size === 0 && task.status === "waiting_approval") {
          task.status = "running";
        }
        if (turn.status === "waiting_approval") {
          turn.status = "running";
        }
        this.#bumpTask(task);
        resolvePromise(result);
      };

      entry.settle = settle;
      entry.timer = setTimeout(() => {
        const rejectOpt = selectApprovalOption(entry.options, ["reject_once", "reject_always"]);
        settle({
          approved: false,
          decision: "timeout",
          timedOut: true,
          outcome: rejectOpt
            ? { outcome: "selected", optionId: rejectOpt.optionId }
            : { outcome: "cancelled" },
        });
      }, effectiveTimeout);

      this.approvals.set(approvalId, entry);
      task.pendingApprovals.set(approvalId, entry);
      task.status = "waiting_approval";
      turn.status = "waiting_approval";

      this.#bumpTask(task);
    });
  }

  resolveApproval(approvalId, decision, { actor = "ui", reason = null } = {}) {
    const entry = this.approvals.get(approvalId);
    if (!entry || entry.settled) {
      throw new Error(`Approval "${approvalId}" is no longer pending.`);
    }

    const normalizedActor = actor === "agent" ? "agent" : "ui";
    const allowedDecisions =
      normalizedActor === "agent"
        ? new Set(["allow_once", "allow_edits_turn", "reject"])
        : new Set(["allow_once", "allow_edits_turn", "allow_all_turn", "reject"]);

    if (!allowedDecisions.has(decision)) {
      throw new Error(
        `Invalid approval decision "${decision}" for actor "${normalizedActor}". Expected one of: ${Array.from(allowedDecisions).join(", ")}.`,
      );
    }

    const cleanReason =
      typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 240) : null;

    const recordAudit = (finalDecision, approved) => {
      const { turn } = this.#getTurn(entry.taskId, entry.turnIndex);
      if (!turn) return;
      if (!Array.isArray(turn.approvalAudit)) turn.approvalAudit = [];
      turn.approvalAudit.push({
        approvalId,
        toolName: entry.toolName,
        kind: entry.kind,
        title: entry.title,
        decision: finalDecision,
        approved,
        actor: normalizedActor,
        reason: cleanReason,
        resolvedAt: Date.now(),
      });
    };

    if (decision === "reject") {
      const rejectOpt = selectApprovalOption(entry.options, ["reject_once", "reject_always"]);
      recordAudit("reject", false);
      entry.settle({
        approved: false,
        decision: "reject",
        actor: normalizedActor,
        reason: cleanReason,
        outcome: rejectOpt
          ? { outcome: "selected", optionId: rejectOpt.optionId }
          : { outcome: "cancelled" },
      });
      return {
        resolved: true,
        approvalId,
        taskId: entry.taskId,
        decision,
        approved: false,
        actor: normalizedActor,
        reason: cleanReason,
      };
    }

    const allowOpt = selectApprovalOption(entry.options, ["allow_once", "allow_always"]);
    if (!allowOpt) {
      recordAudit("reject", false);
      entry.settle({
        approved: false,
        decision: "reject",
        actor: normalizedActor,
        reason: cleanReason,
        outcome: { outcome: "cancelled" },
      });
      return {
        resolved: true,
        approvalId,
        taskId: entry.taskId,
        decision: "reject",
        approved: false,
        actor: normalizedActor,
        reason: cleanReason,
      };
    }

    // H2 fix: allow_edits_turn escalates to interactive_edits (auto-allows edits,
    // still prompts interactively for execute/delete/move/unknown).
    const escalateToPolicy =
      decision === "allow_edits_turn"
        ? "interactive_edits"
        : decision === "allow_all_turn"
          ? "allow_all"
          : null;

    recordAudit(decision, true);
    entry.settle({
      approved: true,
      decision,
      actor: normalizedActor,
      reason: cleanReason,
      escalateToPolicy,
      outcome: { outcome: "selected", optionId: allowOpt.optionId },
    });

    return {
      resolved: true,
      approvalId,
      taskId: entry.taskId,
      decision,
      approved: true,
      actor: normalizedActor,
      reason: cleanReason,
      escalateToPolicy,
    };
  }

  cancelPendingApprovalsForTask(taskId, reason = "Cancelled.") {
    const task = this.tasks.get(taskId);
    if (!task) return 0;
    let count = 0;
    for (const entry of Array.from(task.pendingApprovals.values())) {
      count += 1;
      entry.settle({
        approved: false,
        decision: "cancelled",
        cancelled: true,
        reason,
        outcome: { outcome: "cancelled" },
      });
    }
    return count;
  }

  markSessionClosed(sessionId, { reason = "Session closed.", markRunningAsFailed = false } = {}) {
    for (const task of this.tasks.values()) {
      if (task.sessionId !== sessionId) continue;
      task.sessionClosed = true;
      this.cancelPendingApprovalsForTask(task.taskId, reason);
      if (markRunningAsFailed && !TERMINAL_STATUSES.has(task.status)) {
        const lastTurn = task.turns[task.turns.length - 1];
        if (lastTurn && !TERMINAL_STATUSES.has(lastTurn.status)) {
          lastTurn.status = "failed";
          lastTurn.error = reason;
          lastTurn.finishedAt = Date.now();
        }
        task.status = "failed";
        task.error = reason;
        task.finishedAt = Date.now();
      }
      this.#bumpTask(task, { immediatePersist: true });
    }
  }

  waitForTask(taskId, { timeoutSeconds = 120, returnOnApproval = false } = {}) {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown ACP task "${taskId}".`);
    }

    const boundedTimeout = Math.min(Math.max(1, timeoutSeconds ?? 120), 150);

    const isReady = (t) =>
      TERMINAL_STATUSES.has(t.status) ||
      (returnOnApproval && t.status === "waiting_approval");

    if (isReady(task)) {
      return Promise.resolve({
        timedOut: false,
        task: this.serializeTaskDetail(task),
      });
    }

    return new Promise((resolveWait) => {
      let settled = false;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        const set = this.waiters.get(taskId);
        if (set) {
          set.delete(onUpdate);
          if (set.size === 0) this.waiters.delete(taskId);
        }
      };

      const onUpdate = (updatedTask) => {
        if (settled) return;
        if (isReady(updatedTask)) {
          settled = true;
          cleanup();
          resolveWait({
            timedOut: false,
            task: this.serializeTaskDetail(updatedTask),
          });
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const latest = this.tasks.get(taskId) ?? task;
        resolveWait({
          timedOut: true,
          task: this.serializeTaskDetail(latest),
        });
      }, boundedTimeout * 1000);

      let set = this.waiters.get(taskId);
      if (!set) {
        set = new Set();
        this.waiters.set(taskId, set);
      }
      set.add(onUpdate);
    });
  }

  waitForTasks(taskIds, { timeoutSeconds = 120, returnOnApproval = false } = {}) {
    const uniqueIds = Array.from(
      new Set((Array.isArray(taskIds) ? taskIds : []).filter((id) => typeof id === "string" && id.trim())),
    );
    if (uniqueIds.length === 0) {
      throw new Error("task_ids must contain at least one valid task ID.");
    }
    for (const id of uniqueIds) {
      if (!this.tasks.has(id)) {
        throw new Error(`Unknown ACP task "${id}".`);
      }
    }

    const boundedTimeout = Math.min(Math.max(1, timeoutSeconds ?? 120), 150);
    const isReady = (t) =>
      TERMINAL_STATUSES.has(t.status) ||
      (returnOnApproval && t.status === "waiting_approval");

    const buildResult = (triggeredTask, timedOut) => {
      const summaries = uniqueIds
        .map((id) => this.tasks.get(id))
        .filter(Boolean)
        .map((t) => this.serializeTaskSummary(t));
      const pendingTaskIds = summaries
        .filter((s) => !TERMINAL_STATUSES.has(s.status))
        .map((s) => s.taskId);
      return {
        timedOut,
        triggeredTaskId: triggeredTask?.taskId ?? null,
        triggeredTask: triggeredTask ? this.serializeTaskDetail(triggeredTask) : null,
        tasks: summaries,
        pendingTaskIds,
      };
    };

    // Prefer returning an approval-waiting task first so approvals are never starved by completed siblings.
    if (returnOnApproval) {
      const waiting = uniqueIds
        .map((id) => this.tasks.get(id))
        .find((t) => t && t.status === "waiting_approval");
      if (waiting) {
        return Promise.resolve(buildResult(waiting, false));
      }
    }
    const alreadyTerminal = uniqueIds
      .map((id) => this.tasks.get(id))
      .find((t) => t && TERMINAL_STATUSES.has(t.status));
    if (alreadyTerminal) {
      return Promise.resolve(buildResult(alreadyTerminal, false));
    }

    return new Promise((resolveWait) => {
      let settled = false;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        for (const id of uniqueIds) {
          const set = this.waiters.get(id);
          if (set) {
            set.delete(onUpdate);
            if (set.size === 0) this.waiters.delete(id);
          }
        }
      };

      const onUpdate = (updatedTask) => {
        if (settled) return;
        if (isReady(updatedTask)) {
          settled = true;
          cleanup();
          resolveWait(buildResult(updatedTask, false));
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveWait(buildResult(null, true));
      }, boundedTimeout * 1000);

      for (const id of uniqueIds) {
        let set = this.waiters.get(id);
        if (!set) {
          set = new Set();
          this.waiters.set(id, set);
        }
        set.add(onUpdate);
      }
    });
  }

  serializeTaskSummary(task) {
    const lastTurn = task.turns[task.turns.length - 1] ?? null;
    return {
      taskId: task.taskId,
      sessionId: task.sessionId,
      harness: task.harness,
      harnessDisplayName: task.harnessDisplayName,
      cwd: task.cwd,
      title: task.title,
      status: task.status,
      sessionClosed: task.sessionClosed,
      restoredFromDisk: Boolean(task.restoredFromDisk),
      mode: task.mode,
      model: task.model,
      approvalPolicy: task.approvalPolicy,
      turnCount: task.turns.length,
      fileCount: task.files.size,
      pendingApprovalCount: task.pendingApprovals.size,
      stopReason: task.stopReason,
      error: task.error,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      seq: task.seq,
      lastTextPreview: lastTurn?.text ? lastTurn.text.slice(-180) : "",
    };
  }

  serializeTaskDetail(task) {
    const turns = task.turns.map((turn) => ({
      turnIndex: turn.turnIndex,
      source: turn.source,
      prompt: turn.prompt,
      approvalPolicy: turn.approvalPolicy,
      status: turn.status,
      startedAt: turn.startedAt,
      finishedAt: turn.finishedAt,
      text: turn.text,
      thought: turn.thought,
      toolCalls: Array.from(turn.toolCalls.values()),
      segments: (turn.segments ?? []).map((seg) =>
        seg.type === "tools"
          ? { id: seg.id, type: "tools", toolCallIds: [...seg.toolCallIds] }
          : { id: seg.id, type: seg.type, text: seg.text },
      ),
      plan: turn.plan,
      deniedPermissions: turn.deniedPermissions,
      approvalAudit: turn.approvalAudit ?? [],
      elicitations: turn.elicitations,
      warnings: turn.warnings,
      stopReason: turn.stopReason,
      error: turn.error,
    }));

    const files = Array.from(task.files.values())
      .map((f) => ({
        path: f.path,
        displayPath: f.displayPath,
        actions: Array.from(f.actions),
        lastToolName: f.lastToolName,
        updatedAt: f.updatedAt,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);

    const pendingApprovals = Array.from(task.pendingApprovals.values()).map((a) => ({
      approvalId: a.approvalId,
      taskId: a.taskId,
      turnIndex: a.turnIndex,
      harness: a.harness,
      toolCallId: a.toolCallId,
      toolName: a.toolName,
      kind: a.kind,
      title: a.title,
      locations: a.locations,
      inputSummary: a.inputSummary,
      preview: a.preview,
      willPersistAllow: Boolean(a.willPersistAllow),
      options: a.options,
      createdAt: a.createdAt,
      expiresAt: a.expiresAt,
    }));

    return {
      ...this.serializeTaskSummary(task),
      turns,
      files,
      pendingApprovals,
    };
  }

  #selectScopedTasks(workspaceRoots = [], scope = "workspace") {
    const allOrderedTasks = [...this.taskOrder]
      .reverse()
      .map((id) => this.tasks.get(id))
      .filter(Boolean);
    const normalizedRoots = normalizeWorkspaceRoots(workspaceRoots);
    const effectiveScope =
      scope === "workspace" && normalizedRoots.length > 0 ? "workspace" : "all";
    const orderedTasks =
      effectiveScope === "workspace"
        ? allOrderedTasks.filter((t) => isTaskInWorkspaceRoots(t, normalizedRoots))
        : allOrderedTasks;
    return {
      allOrderedTasks,
      orderedTasks,
      normalizedRoots,
      effectiveScope,
    };
  }

  removeTask(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown ACP task "${taskId}".`);
    }
    if (task.status === "running" || task.status === "waiting_approval") {
      throw new Error(`Cannot remove active ACP task "${taskId}". Cancel it first.`);
    }
    this.tasks.delete(taskId);
    this.taskOrder = this.taskOrder.filter((id) => id !== taskId);
    if (task.sessionId && this.sessionTaskIndex.get(task.sessionId) === taskId) {
      this.sessionTaskIndex.delete(task.sessionId);
    }
    this.waiters.delete(taskId);
    this.#schedulePersist();
    return { removed: true, taskId };
  }

  clearCompletedTasks({ workspaceRoots = [], scope = "all" } = {}) {
    const { orderedTasks } = this.#selectScopedTasks(workspaceRoots, scope);
    let removedCount = 0;
    for (const task of orderedTasks) {
      if (task.status === "running" || task.status === "waiting_approval") continue;
      this.tasks.delete(task.taskId);
      this.taskOrder = this.taskOrder.filter((id) => id !== task.taskId);
      if (task.sessionId && this.sessionTaskIndex.get(task.sessionId) === task.taskId) {
        this.sessionTaskIndex.delete(task.sessionId);
      }
      this.waiters.delete(task.taskId);
      removedCount += 1;
    }
    if (removedCount > 0) {
      this.#schedulePersist();
    }
    return { removedCount };
  }

  getWorkspaceSnapshot({
    activeTaskId = null,
    sessionId = null,
    workspaceRoots = [],
    scope = "workspace",
  } = {}) {
    const { allOrderedTasks, orderedTasks, normalizedRoots, effectiveScope } =
      this.#selectScopedTasks(workspaceRoots, scope);

    let active = null;
    if (activeTaskId) {
      const candidate = this.tasks.get(activeTaskId) ?? null;
      if (
        candidate &&
        (effectiveScope === "all" || isTaskInWorkspaceRoots(candidate, normalizedRoots))
      ) {
        active = candidate;
      }
    } else if (sessionId) {
      const candidate = this.findTaskBySession(sessionId);
      if (
        candidate &&
        (effectiveScope === "all" || isTaskInWorkspaceRoots(candidate, normalizedRoots))
      ) {
        active = candidate;
      }
    }
    if (!active && orderedTasks.length > 0) {
      active =
        orderedTasks.find((t) => t.pendingApprovals.size > 0) ??
        orderedTasks.find((t) => t.status === "running") ??
        orderedTasks[0];
    }

    let runningCount = 0;
    let waitingApprovalCount = 0;
    for (const t of orderedTasks) {
      if (t.status === "running" || t.status === "waiting_approval") runningCount += 1;
      if (t.pendingApprovals.size > 0) waitingApprovalCount += t.pendingApprovals.size;
    }

    return {
      serverTime: Date.now(),
      scope: effectiveScope,
      workspaceRoots: normalizedRoots,
      availableProjects: summarizeAvailableProjects(allOrderedTasks),
      allTaskCount: allOrderedTasks.length,
      totalTasks: orderedTasks.length,
      runningCount,
      waitingApprovalCount,
      activeTaskId: active?.taskId ?? null,
      tasks: orderedTasks.map((t) => this.serializeTaskSummary(t)),
      activeTask: active ? this.serializeTaskDetail(active) : null,
    };
  }

  pollTask(taskId = null, { sinceSeq = 0, workspaceRoots = [], scope = "workspace" } = {}) {
    const { allOrderedTasks, orderedTasks, normalizedRoots, effectiveScope } =
      this.#selectScopedTasks(workspaceRoots, scope);

    let target = taskId ? this.tasks.get(taskId) ?? null : null;
    if (
      target &&
      effectiveScope === "workspace" &&
      !isTaskInWorkspaceRoots(target, normalizedRoots)
    ) {
      target = null;
    }
    if (!target && orderedTasks.length > 0) {
      target =
        orderedTasks.find((t) => t.pendingApprovals.size > 0) ??
        orderedTasks.find((t) => t.status === "running") ??
        orderedTasks[0];
    }

    let runningCount = 0;
    let waitingApprovalCount = 0;
    for (const t of orderedTasks) {
      if (t.status === "running" || t.status === "waiting_approval") runningCount += 1;
      if (t.pendingApprovals.size > 0) waitingApprovalCount += t.pendingApprovals.size;
    }

    const unchanged = Boolean(target && target.seq === sinceSeq);

    return {
      serverTime: Date.now(),
      scope: effectiveScope,
      workspaceRoots: normalizedRoots,
      availableProjects: summarizeAvailableProjects(allOrderedTasks),
      allTaskCount: allOrderedTasks.length,
      totalTasks: orderedTasks.length,
      runningCount,
      waitingApprovalCount,
      activeTaskId: target?.taskId ?? null,
      unchanged,
      seq: target?.seq ?? 0,
      tasks: orderedTasks.map((t) => this.serializeTaskSummary(t)),
      activeTask: !target || unchanged ? null : this.serializeTaskDetail(target),
    };
  }

  dispose() {
    for (const taskId of Array.from(this.tasks.keys())) {
      this.cancelPendingApprovalsForTask(taskId, "ACP Hub shutting down.");
    }
    this.#schedulePersist(true);
    for (const set of this.waiters.values()) {
      set.clear();
    }
    this.waiters.clear();
    this.approvals.clear();
  }
}
