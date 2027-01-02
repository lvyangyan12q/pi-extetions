import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { formatDiagnostic, redact, redactMultiline } from "../_shared/core/diagnostics.ts";
import { isInsideOrEqual, readActivePiBotEditScopes, workScopesOverlap } from "../_shared/core/repo-scope.ts";
import { clipUtf8Head, clipUtf8Tail, sliceUtf8ByBytes } from "../_shared/core/utf8.ts";
import {
  cleanupChildRuntime,
  createChildRuntime,
  resolveModelRequest,
  type AgentMode,
  type ChildRuntime,
  type GuardCommand,
  type ModelRef,
  type ParentSettings,
  type ThinkingLevel,
} from "./runtime.ts";
import {
  cleanupWorktreeAuto,
  createWorktree,
  inspectWorktree,
  removeWorktreeExplicit,
  type WorktreeInfo,
  type WorktreeInspection,
} from "./worktree.ts";

export type Isolation = "none" | "worktree";
export type AgentStatus = "starting" | "running" | "completed" | "failed" | "timed_out" | "closing" | "closed";

export const MINI_SUBAGENT_LIMITS = {
  maxActive: 4,
  maxEditNone: 1,
  maxEditWorktree: 2,
  defaultMaxTurns: 60,
  maxTurns: 100,
  defaultTimeoutSeconds: 300,
  maxTimeoutSeconds: 900,
  maxQueuedMessages: 4,
  maxHistory: 12,
  maxResultBytes: 256 * 1024,
  maxLogBytes: 3 * 1024,
  resultPageBytes: 4096,
} as const;

export interface SpawnParams {
  role: string;
  prompt: string;
  mode?: AgentMode;
  isolation?: Isolation;
  cwd?: string;
  model?: string;
  thinking?: ThinkingLevel;
  max_turns?: number;
  timeout_seconds?: number;
  notify_on_exit?: boolean;
}

export interface SendParams {
  agent_id: string;
  /** Optional when max_turns or notify_on_exit is given: running agents only need the new budget or a mute toggle, max_turns-paused agents get a default continuation. */
  message?: string;
  max_turns?: number;
  /** Running agent: flips the current run's wake-up flag live. Other states: flag for the new run. */
  notify_on_exit?: boolean;
}

/** Prompt used when agent_send resumes a max_turns-paused agent without a message. */
export const RESUME_MESSAGE = "Continue and complete the remaining work.";

/** Readable, redacted, single-line conversation entry shown by `/agents view`. */
export interface TranscriptEntry {
  kind: "user" | "assistant" | "tool_call" | "tool_result";
  text: string;
  name?: string;
  isError?: boolean;
}

export const TRANSCRIPT_LIMITS = {
  maxEntries: 40,
  maxEntryChars: 600,
  argChars: 60,
  resultChars: 160,
  activityChars: 80,
} as const;

const ARG_SUMMARY_KEYS = ["path", "file_path", "pattern", "command", "cmd", "query", "prompt", "role", "agent_id", "text"] as const;

function firstText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" ? String((part as { text?: unknown }).text ?? "") : ""))
    .filter(Boolean)
    .join(" ");
}

/**
 * One-line tool argument summary for activity/transcript display. Shell commands collapse to the program
 * name only; everything else is redacted so tokens and `key=value` secrets never reach the UI.
 */
export function summarizeToolArgs(args: unknown, limit = TRANSCRIPT_LIMITS.argChars): string {
  let summary = "";
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    const key = ARG_SUMMARY_KEYS.find((candidate) => typeof record[candidate] === "string" && (record[candidate] as string).trim());
    if (key === "command" || key === "cmd") {
      const program = String(record[key]).trim().split(/\s+/)[0].slice(0, 24);
      summary = /^[\w./:@+-]+$/.test(program) ? `$ ${program} …` : "$ …";
    } else if (key) {
      summary = `${key}=${String(record[key])}`;
    } else {
      const [firstKey] = Object.keys(record);
      if (firstKey !== undefined && ["string", "number", "boolean"].includes(typeof record[firstKey])) summary = `${firstKey}=${String(record[firstKey])}`;
    }
  }
  if (!summary) {
    try { summary = JSON.stringify(args) ?? ""; } catch { summary = String(args); }
  }
  return redact(summary, limit);
}

/** Extract readable transcript entries from a child session's messages, keeping only the last `limit`. */
export function buildTranscript(messages: readonly unknown[], limit = TRANSCRIPT_LIMITS.maxEntries): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const raw of messages) {
    const message = raw as { role?: string; content?: unknown; toolName?: unknown; isError?: unknown } | null;
    if (!message) continue;
    if (message.role === "user") {
      const text = redact(firstText(message.content), TRANSCRIPT_LIMITS.maxEntryChars);
      if (text) entries.push({ kind: "user", text });
    } else if (message.role === "assistant") {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        const content = block as { type?: string; text?: unknown; name?: unknown; arguments?: unknown } | null;
        if (!content) continue;
        if (content.type === "text") {
          const text = redact(String(content.text ?? ""), TRANSCRIPT_LIMITS.maxEntryChars);
          if (text) entries.push({ kind: "assistant", text });
        } else if (content.type === "toolCall") {
          entries.push({ kind: "tool_call", name: String(content.name ?? "tool"), text: summarizeToolArgs(content.arguments) });
        }
      }
    } else if (message.role === "toolResult") {
      entries.push({
        kind: "tool_result",
        name: String(message.toolName ?? "tool"),
        isError: message.isError === true,
        text: redact(firstText(message.content), TRANSCRIPT_LIMITS.resultChars),
      });
    }
  }
  return entries.slice(-limit);
}

export interface CloseParams {
  agent_id: string;
  remove_worktree?: boolean;
}

export interface StatusParams {
  agent_id?: string;
  wait_ms?: number;
  result_offset?: number;
  include_log?: boolean;
}

export interface ParentSnapshot {
  cwd: string;
  model?: ModelRef;
  thinkingLevel?: string;
  settings: ParentSettings;
  commands: readonly GuardCommand[];
  fffPath?: string;
  agentDir?: string;
}

export interface FollowUpSummary {
  agent_id: string;
  role: string;
  status: AgentStatus;
  /** Run that produced this receipt, so the parent can drop a receipt it already consumed. */
  run_token: number;
}

export type CloseWaitMode = "grace" | "full";

export interface ManagerOptions {
  sendFollowUp?: (summary: FollowUpSummary) => void;
  onActiveCountChange?: (activeCount: number) => void;
  onEditConflict?: (message: string, callId?: string) => void;
  readActivePiBotEditScopes?: typeof readActivePiBotEditScopes;
  createRuntime?: typeof createChildRuntime;
  createWorktree?: typeof createWorktree;
  inspectWorktree?: typeof inspectWorktree;
  cleanupWorktreeAuto?: typeof cleanupWorktreeAuto;
  removeWorktreeExplicit?: typeof removeWorktreeExplicit;
  closeGraceMs?: number;
  now?: () => number;
}

interface RunState {
  token: number;
  turns: number;
  maxTurnsExceeded: boolean;
  aborted: boolean;
  finished: boolean;
  cancelled: boolean;
  timeoutHandle?: NodeJS.Timeout;
  abortTimer?: NodeJS.Timeout;
  startedAt: number;
  startMessageCount: number;
  priorAssistantMessages: Set<unknown>;
}

interface QueuedMessage {
  message: string;
  notifyOnExit: boolean;
}

interface WorktreeRecord {
  path: string;
  identity?: string;
  baseHead: string;
  repoRoot: string;
  info?: WorktreeInfo | WorktreeInspection;
  removed: boolean;
  cleanupError?: string;
  retainReason?: string;
}

interface AgentRecord {
  id: string;
  role: string;
  mode: AgentMode;
  isolation: Isolation;
  requestedCwd: string;
  cwd: string;
  model: ModelRef;
  thinking?: ThinkingLevel;
  maxTurns: number;
  timeoutSeconds: number;
  notifyOnExit: boolean;
  /** The parent muted this run on purpose (notify_on_exit: false); the poll breaker must not re-arm it. */
  mutedExplicitly: boolean;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  status: AgentStatus;
  /** True only after a max_turns abort kept the child session alive for an in-place agent_send resume. */
  resumable?: boolean;
  /** Live one-line activity for UI: `thinking` | `writing` | `idle` | `tool><name> <redacted args>`. */
  currentActivity?: string;
  /** Frozen transcript captured in cleanupChild so `/agents view` still works after the session is gone. */
  archivedTranscript?: TranscriptEntry[];
  error?: string;
  turns: number;
  compactions: number;
  logEvents: number;
  lastPoll?: string;
  log: string;
  resultText: string;
  resultCacheTruncated: boolean;
  child?: ChildRuntime;
  unsubscribe?: () => void;
  currentRun?: RunState;
  lastRunToken: number;
  runSeq: number;
  queue: QueuedMessage[];
  consumedRunTokens: Set<number>;
  notifiedRunTokens: Set<number>;
  /** Refcount of in-flight status() calls awaiting worktree refresh for a given run token (separate from confirmed consumption). */
  pendingStatusReads: Map<number, number>;
  /** Run notifications eligible for delivery that arrived while a status() read was reserved; emitted if no reader delivers that run. */
  deferredNotifies: Map<number, AgentStatus>;
  waiters: Set<() => void>;
  startPromise?: Promise<void>;
  closePromise?: Promise<void>;
  closeRequested: boolean;
  removeWorktreeRequested: boolean;
  explicitRemovalAttemptedInClose: boolean;
  evicted: boolean;
  pendingTerminal?: "failed" | "timed_out";
  childCleanupPromise?: Promise<string[]>;
  contextUsage?: { tokens: number | null; context_window: number; percent: number | null; compactions: number };
  worktree?: WorktreeRecord;
}

const TERMINAL: ReadonlySet<AgentStatus> = new Set(["completed", "failed", "timed_out", "closed"]);
const ACTIVE: ReadonlySet<AgentStatus> = new Set(["starting", "running", "closing"]);

function isActive(status: AgentStatus): boolean {
  return ACTIVE.has(status);
}

function isTerminal(status: AgentStatus): boolean {
  return TERMINAL.has(status);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function extractAssistantText(message: { content?: unknown } | undefined): string {
  if (!message) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

function sessionMessages(session: ChildRuntime["session"] | undefined): unknown[] {
  const state = (session as unknown as { state?: { messages?: unknown[] } } | undefined)?.state;
  return Array.isArray(state?.messages) ? state!.messages : [];
}

function lastAssistantMessage(
  session: ChildRuntime["session"] | undefined,
  startMessageCount = 0,
  priorAssistantMessages?: ReadonlySet<unknown>,
): { content?: unknown; stopReason?: string } | undefined {
  const messages = sessionMessages(session);
  for (let i = messages.length - 1; i >= startMessageCount; i--) {
    const message = messages[i] as { role?: string; content?: unknown; stopReason?: string };
    if (message?.role === "assistant" && !priorAssistantMessages?.has(message)) return message;
  }
  return undefined;
}

export class MiniSubagentManager {
  private readonly records = new Map<string, AgentRecord>();
  private deps: Required<Pick<ManagerOptions, "createRuntime" | "createWorktree" | "inspectWorktree" | "cleanupWorktreeAuto" | "removeWorktreeExplicit" | "now">> & ManagerOptions;
  private readonly closeGraceMs: number;
  private readonly evictionPromises = new Set<Promise<void>>();
  private closed = false;
  private lastActiveCount = -1;
  private readonly listeners = new Set<() => void>();

  constructor(options: ManagerOptions = {}) {
    this.deps = {
      ...options,
      createRuntime: options.createRuntime ?? createChildRuntime,
      createWorktree: options.createWorktree ?? createWorktree,
      inspectWorktree: options.inspectWorktree ?? inspectWorktree,
      cleanupWorktreeAuto: options.cleanupWorktreeAuto ?? cleanupWorktreeAuto,
      removeWorktreeExplicit: options.removeWorktreeExplicit ?? removeWorktreeExplicit,
      now: options.now ?? (() => Date.now()),
    };
    this.closeGraceMs = options.closeGraceMs ?? 1500;
  }

  detachCallbacks(): void {
    this.deps.sendFollowUp = undefined;
    this.deps.onActiveCountChange = undefined;
    this.deps.onEditConflict = undefined;
    this.listeners.clear();
  }

  /** UI subscription: fired (synchronously, unthrottled) whenever any record's visible state changes. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(): void {
    for (const listener of [...this.listeners]) {
      try { listener(); } catch { /* UI listeners must never break the manager */ }
    }
  }

  /** Wake status waiters and UI listeners: the record's visible state changed. */
  private changed(record: AgentRecord) {
    wakeWaiters(record);
    this.notifyListeners();
  }

  /** Synchronous UI snapshot: every record's view plus live activity, active first then newest first. */
  snapshot(): { agents: Array<Record<string, unknown> & { activity: string }> } {
    const agents = [...this.records.values()]
      .sort((left, right) => Number(isActive(right.status)) - Number(isActive(left.status)) || right.createdAt - left.createdAt)
      .map((record) => ({ ...this.view(record), activity: record.currentActivity ?? "idle" }));
    return { agents };
  }

  /** Readable conversation of one agent: live from the child session, or the frozen copy after cleanup. */
  inspectTranscript(agentId: string) {
    const record = this.getRecord(agentId);
    const entries = record.child ? buildTranscript(sessionMessages(record.child.session)) : (record.archivedTranscript ?? []);
    return {
      ...this.view(record),
      activity: record.currentActivity ?? "idle",
      entries,
      log: record.log,
    };
  }

  private get now() {
    return this.deps.now;
  }

  private getRecord(id: string): AgentRecord {
    const record = this.records.get(id);
    if (!record) throw new Error(`Unknown agent_id: ${id}`);
    return record;
  }

  private activeCount(): number {
    return [...this.records.values()].filter((record) => isActive(record.status)).length;
  }

  private emitActiveCount() {
    const count = this.activeCount();
    if (count === this.lastActiveCount) return;
    this.lastActiveCount = count;
    this.deps.onActiveCountChange?.(count);
  }

  private slotConflict(mode: AgentMode, isolation: Isolation, requestedCwd: string, excludeId?: string, callId?: string): string | undefined {
    const active = [...this.records.values()].filter((record) => record.id !== excludeId && isActive(record.status));
    if (isolation === "worktree" && mode !== "edit") return "readonly agents cannot use worktree isolation";
    if (active.length >= MINI_SUBAGENT_LIMITS.maxActive) {
      return `active subagent limit reached (max ${MINI_SUBAGENT_LIMITS.maxActive})`;
    }
    if (mode === "edit" && isolation === "none") {
      const conflicting = active.filter(
        (record) => record.mode === "edit" && record.isolation === "none" && workScopesOverlap(requestedCwd, record.requestedCwd),
      );
      const local = conflicting.length >= MINI_SUBAGENT_LIMITS.maxEditNone ? conflicting[0] : undefined;
      const bot = !local && (this.deps.readActivePiBotEditScopes ?? readActivePiBotEditScopes)()
        .find((scope) => workScopesOverlap(requestedCwd, scope.cwd));
      if (local || bot) {
        const owner = bot
          ? `active pi-bot ${bot.team}/${bot.bot} (cwd ${bot.cwd})`
          : `active edit subagent ${local!.id} (cwd ${local!.requestedCwd})`;
        const release = bot ? `, stop it with /bot stop ${bot.bot}` : "";
        const message = `edit+none conflict with ${owner}: same worktree or an overlapping directory. ` +
          `Use isolation: "worktree" (max ${MINI_SUBAGENT_LIMITS.maxEditWorktree}), specify a separate cwd${release}, or wait for completion.`;
        this.deps.onEditConflict?.(message, callId);
        return formatDiagnostic("mini-subagent", "edit_conflict", message);
      }
    }
    if (mode === "edit" && isolation === "worktree") {
      const count = active.filter((record) => record.mode === "edit" && record.isolation === "worktree").length;
      if (count >= MINI_SUBAGENT_LIMITS.maxEditWorktree) return "edit+worktree subagent limit reached (max 2)";
    }
    return undefined;
  }

  spawn(params: SpawnParams, parent: ParentSnapshot, callId?: string): Record<string, unknown> {
    if (this.closed) throw new Error("mini-subagent manager is shut down");
    const role = params.role?.trim();
    if (!role) throw new Error("role must be a non-empty string");
    if (typeof params.prompt !== "string" || !params.prompt.trim()) throw new Error("prompt must be a non-empty string");
    const mode = params.mode ?? "readonly";
    if (mode !== "readonly" && mode !== "edit") throw new Error(`Invalid mode: ${String(mode)}`);
    const isolation = params.isolation ?? "none";
    if (isolation !== "none" && isolation !== "worktree") throw new Error(`Invalid isolation: ${String(isolation)}`);
    if (mode === "readonly" && isolation === "worktree") {
      throw new Error("readonly agents cannot use worktree isolation");
    }
    const maxTurns = params.max_turns ?? MINI_SUBAGENT_LIMITS.defaultMaxTurns;
    if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > MINI_SUBAGENT_LIMITS.maxTurns) {
      throw new Error(`max_turns must be an integer between 1 and ${MINI_SUBAGENT_LIMITS.maxTurns}`);
    }
    const timeoutSeconds = params.timeout_seconds ?? MINI_SUBAGENT_LIMITS.defaultTimeoutSeconds;
    if (typeof timeoutSeconds !== "number" || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > MINI_SUBAGENT_LIMITS.maxTimeoutSeconds) {
      throw new Error(`timeout_seconds must be greater than 0 and at most ${MINI_SUBAGENT_LIMITS.maxTimeoutSeconds}`);
    }
    const modelRequest = resolveModelRequest(
      { model: params.model, thinking: params.thinking },
      { model: parent.model, thinkingLevel: parent.thinkingLevel },
      parent.settings,
    );
    const requestedCwd = params.cwd ? path.resolve(parent.cwd, params.cwd) : path.resolve(parent.cwd);
    let cwdStat: fs.Stats;
    try {
      cwdStat = fs.statSync(requestedCwd);
    } catch {
      throw new Error(`Working directory does not exist: ${requestedCwd}`);
    }
    if (!cwdStat.isDirectory()) throw new Error(`Working directory is not a directory: ${requestedCwd}`);
    const agentDir = parent.agentDir ?? getAgentDir();
    if (isInsideOrEqual(agentDir, requestedCwd)) {
      throw new Error(`Working directory cannot be inside agentDir: ${requestedCwd}`);
    }
    const conflict = this.slotConflict(mode, isolation, requestedCwd, undefined, callId);
    if (conflict) throw new Error(conflict);

    const id = `agent-${randomUUID().slice(0, 8)}`;
    const record: AgentRecord = {
      id,
      role,
      mode,
      isolation,
      requestedCwd,
      cwd: requestedCwd,
      model: { provider: modelRequest.provider, id: modelRequest.id },
      thinking: modelRequest.thinking,
      maxTurns,
      timeoutSeconds,
      notifyOnExit: params.notify_on_exit ?? true,
      mutedExplicitly: params.notify_on_exit === false,
      createdAt: this.now(),
      status: "starting",
      resumable: false,
      turns: 0,
      compactions: 0,
      logEvents: 0,
      log: "",
      resultText: "",
      resultCacheTruncated: false,
      lastRunToken: 0,
      runSeq: 0,
      queue: [],
      consumedRunTokens: new Set(),
      notifiedRunTokens: new Set(),
      pendingStatusReads: new Map(),
      deferredNotifies: new Map(),
      waiters: new Set(),
      closeRequested: false,
      removeWorktreeRequested: false,
      explicitRemovalAttemptedInClose: false,
      evicted: false,
    };
    this.records.set(id, record);
    this.emitActiveCount();
    this.notifyListeners();
    record.startPromise = Promise.resolve()
      .then(() => this.initializeRecord(record, params, parent))
      .catch((error) => this.onStartupFailure(record, error));
    this.evictHistory();
    return this.spawnView(record);
  }

  private async initializeRecord(record: AgentRecord, params: SpawnParams, parent: ParentSnapshot) {
    try {
      if (record.isolation === "worktree") {
        const created = await this.deps.createWorktree({ cwd: record.requestedCwd });
        record.worktree = {
          path: created.worktree_path,
          identity: created.worktree_identity,
          baseHead: created.base_head,
          repoRoot: created.repo_root,
          info: created,
          removed: false,
        };
        record.cwd = created.child_cwd;
      }
      if (record.closeRequested || record.status === "closing" || this.closed) return;
      const child = await this.deps.createRuntime({
        mode: record.mode,
        cwd: record.cwd,
        parentSettings: parent.settings,
        parentModel: parent.model,
        parentThinking: parent.thinkingLevel,
        model: params.model,
        thinking: params.thinking,
        commands: parent.commands,
        fffPath: parent.fffPath,
        agentDir: parent.agentDir,
      });
      record.child = child;
      record.model = child.model;
      record.thinking = child.thinking;
      record.startedAt = this.now();
      record.unsubscribe = child.session.subscribe((event) => this.onSessionEvent(record, event));
      if (record.closeRequested || (record.status as AgentStatus) === "closing" || this.closed) return;
      record.status = "running";
      this.emitActiveCount();
      this.startRun(record, params.prompt, record.notifyOnExit);
    } catch (error) {
      throw error;
    }
  }

  private async onStartupFailure(record: AgentRecord, error: unknown) {
    const cleanupPromise = this.cleanupChild(record);
    if (this.closed || record.closeRequested || record.status === "closed") {
      await cleanupPromise;
      return;
    }
    record.status = "closing";
    record.pendingTerminal = "failed";
    record.error = errorMessage(error);
    record.contextUsage = this.readContextUsage(record);
    const cleanupErrors = await cleanupPromise;
    if (cleanupErrors.length > 0) record.error = `${record.error}; cleanup failed: ${cleanupErrors.join("; ")}`;
    if (this.closed || record.closeRequested) return;
    await this.cleanupWorktree(record, false);
    if (this.closed || record.closeRequested) return;
    record.pendingTerminal = undefined;
    record.status = "failed";
    record.endedAt = this.now();
    record.currentRun = undefined;
    record.queue = [];
    this.changed(record);
    this.emitActiveCount();
    this.scheduleNotify(record, 0, "failed");
    this.evictHistory();
  }

  private cleanupChild(record: AgentRecord): Promise<string[]> {
    if (record.childCleanupPromise) return record.childCleanupPromise;
    const child = record.child;
    if (!child) {
      record.childCleanupPromise = Promise.resolve([]);
      return record.childCleanupPromise;
    }
    record.child = undefined;
    // Freeze the readable transcript before the session is disposed so /agents view can still show it.
    try { record.archivedTranscript = buildTranscript(sessionMessages(child.session)); } catch { record.archivedTranscript = undefined; }
    record.currentActivity = undefined;
    try { record.unsubscribe?.(); } catch { /* best effort */ }
    record.unsubscribe = undefined;
    let cleanup: Promise<string[]>;
    try {
      cleanup = cleanupChildRuntime(child);
    } catch (error) {
      cleanup = Promise.resolve([errorMessage(error)]);
    }
    record.childCleanupPromise = cleanup.catch((error) => [errorMessage(error)]);
    return record.childCleanupPromise;
  }

  private async cleanupWorktree(record: AgentRecord, explicit: boolean): Promise<void> {
    if (!record.worktree || record.worktree.removed) return;
    try {
      const result = explicit
        ? await this.deps.removeWorktreeExplicit(record.worktree.path, record.worktree.repoRoot, record.worktree.identity)
        : await this.deps.cleanupWorktreeAuto(record.worktree.path, record.worktree.baseHead, record.worktree.identity);
      if (result.info) record.worktree.info = result.info;
      if (result.removed) {
        record.worktree.removed = true;
        record.worktree.cleanupError = undefined;
        record.worktree.retainReason = undefined;
      } else if (result.cleanup_error) {
        record.worktree.cleanupError = result.cleanup_error;
      } else if (result.reason) {
        record.worktree.retainReason = result.reason;
      }
    } catch (error) {
      record.worktree.cleanupError = errorMessage(error);
    }
  }

  private onSessionEvent(record: AgentRecord, event: { type?: string; [key: string]: unknown }) {
    if (!event || typeof event.type !== "string") return;
    if (event.type === "turn_start") {
      record.currentActivity = "thinking";
      this.notifyListeners();
      const run = record.currentRun;
      if (!run || run.finished || record.status !== "running") return;
      if (run.turns >= record.maxTurns && !run.maxTurnsExceeded) {
        run.maxTurnsExceeded = true;
        run.abortTimer = setTimeout(() => {
          run.abortTimer = undefined;
          if (record.currentRun === run && record.status === "running" && !run.finished) {
            run.aborted = true;
            void this.abortSession(record);
          }
        }, 0);
        run.abortTimer.unref?.();
      }
      return;
    }
    if (event.type === "turn_end") {
      const run = record.currentRun;
      if (!run || run.finished || record.status !== "running") return;
      run.turns++;
      record.turns = run.turns;
      record.currentActivity = "idle";
      this.changed(record);
      return;
    }
    if (event.type === "message_update") {
      const delta = (event.assistantMessageEvent as { type?: string } | undefined)?.type;
      if (delta === "text_delta") record.currentActivity = "writing";
      else if (delta === "thinking_delta") record.currentActivity = "thinking";
      this.notifyListeners();
      return;
    }
    if (event.type === "tool_execution_update") {
      this.notifyListeners();
      return;
    }
    if (event.type === "compaction_end") {
      record.compactions++;
      if (record.currentRun && !record.currentRun.finished) {
        // Compaction may rewrite/shrink history after the current run appended an assistant message;
        // reset to 0 and rely on priorAssistantMessages to exclude pre-run assistant objects.
        record.currentRun.startMessageCount = 0;
      }
      this.appendLog(record, "compaction_end");
      return;
    }
    if (event.type === "compaction_start") {
      this.appendLog(record, `compaction_start:${String(event.reason ?? "")}`);
      return;
    }
    if (event.type === "tool_execution_start") {
      record.currentActivity = redact(`tool>${String(event.toolName ?? "unknown")} ${summarizeToolArgs(event.args)}`, TRANSCRIPT_LIMITS.activityChars);
      this.appendLog(record, `tool>${String(event.toolName ?? "unknown")}`);
      this.notifyListeners();
      return;
    }
    if (event.type === "tool_execution_end") {
      record.currentActivity = "idle";
      this.appendLog(record, `tool<${String(event.toolName ?? "unknown")}${event.isError ? " !" : ""}`);
      this.notifyListeners();
    }
  }

  private appendLog(record: AgentRecord, line: string) {
    line = redact(line);
    record.log = record.log ? `${record.log}\n${line}` : line;
    record.log = clipUtf8Tail(record.log, MINI_SUBAGENT_LIMITS.maxLogBytes);
    record.logEvents++;
    this.changed(record);
  }

  private async abortSession(record: AgentRecord) {
    try {
      await record.child?.session.abort();
    } catch {
      // Aborting is best effort; terminal classification is handled by the run state.
    }
  }

  private clearRunTimers(run: RunState) {
    if (run.timeoutHandle) clearTimeout(run.timeoutHandle);
    run.timeoutHandle = undefined;
    if (run.abortTimer) clearTimeout(run.abortTimer);
    run.abortTimer = undefined;
  }

  private startRun(record: AgentRecord, text: string, notifyOnExit: boolean) {
    const token = ++record.runSeq;
    const session = record.child?.session;
    const existingMessages = sessionMessages(session);
    const priorAssistantMessages = new Set<unknown>(
      existingMessages.filter((message) => (message as { role?: string } | undefined)?.role === "assistant"),
    );
    const run: RunState = {
      token,
      turns: 0,
      maxTurnsExceeded: false,
      aborted: false,
      finished: false,
      cancelled: false,
      startedAt: this.now(),
      startMessageCount: existingMessages.length,
      priorAssistantMessages,
    };
    record.currentRun = run;
    record.notifyOnExit = notifyOnExit;
    record.mutedExplicitly = !notifyOnExit;
    record.lastPoll = undefined;
    record.lastRunToken = token;
    record.status = "running";
    record.pendingTerminal = undefined;
    record.resumable = false;
    record.currentActivity = "thinking";
    record.error = undefined;
    record.endedAt = undefined;
    record.turns = 0;
    record.resultText = "";
    record.resultCacheTruncated = false;
    record.startedAt ??= run.startedAt;
    const timer = setTimeout(() => this.onTimeout(record, run), record.timeoutSeconds * 1000);
    timer.unref?.();
    run.timeoutHandle = timer;
    this.changed(record);
    this.emitActiveCount();
    if (!session) {
      run.finished = true;
      clearTimeout(timer);
      this.finishRun(record, run, new Error("Child session is unavailable"));
      return;
    }
    Promise.resolve()
      .then(() => session.prompt(text, { expandPromptTemplates: false }))
      .then(() => this.finishRun(record, run), (error) => this.finishRun(record, run, error));
  }

  private finishRun(record: AgentRecord, run: RunState, error?: unknown) {
    if (run.finished) return;
    run.finished = true;
    this.clearRunTimers(run);
    if (record.currentRun === run) record.currentRun = undefined;
    if (record.status !== "running" || record.closeRequested || this.closed) return;

    let finalStatus: AgentStatus;
    let finalError: string | undefined;
    const session = record.child?.session;
    const assistant = lastAssistantMessage(session, run.startMessageCount, run.priorAssistantMessages);
    const maxTurnsError = `max_turns exceeded (${record.maxTurns})`;
    if (run.maxTurnsExceeded && run.aborted) {
      finalStatus = "failed";
      // The abort was ours; surface a coincident prompt error instead of hiding it behind the budget.
      finalError = error ? `${maxTurnsError}; ${errorMessage(error)}` : maxTurnsError;
    } else if (error) {
      finalStatus = "failed";
      finalError = errorMessage(error);
    } else if (assistant?.stopReason === "stop" && !run.aborted) {
      finalStatus = "completed";
    } else if (run.maxTurnsExceeded) {
      finalStatus = "failed";
      finalError = maxTurnsError;
    } else if (assistant?.stopReason === "stop") {
      finalStatus = "completed";
    } else {
      finalStatus = "failed";
      finalError = `Subagent stopped with stopReason: ${String(assistant?.stopReason ?? "unknown")}`;
    }
    if (assistant) {
      const clipped = clipUtf8Head(extractAssistantText(assistant), MINI_SUBAGENT_LIMITS.maxResultBytes);
      record.resultText = clipped.text;
      record.resultCacheTruncated = clipped.truncated;
    }
    record.contextUsage = this.readContextUsage(record);
    const token = run.token;
    if (finalStatus === "failed") {
      // A max_turns abort leaves the child session intact: the parent may continue it in place via agent_send.
      // Slots are released immediately (status is terminal); close/eviction/shutdown still dispose it through cleanupChild.
      // A real prompt error (not our abort) means the session may be broken, so only clean aborts are preserved.
      if (run.maxTurnsExceeded && run.aborted && !error && record.child && !record.closeRequested && !this.closed) {
        record.status = "failed";
        record.resumable = true;
        record.error = `${maxTurnsError}; session preserved — call agent_send to continue (optionally with a higher max_turns) or agent_close to discard`;
        record.endedAt = this.now();
        record.queue = [];
        this.changed(record);
        this.scheduleNotify(record, token, "failed");
        this.emitActiveCount();
        this.evictHistory();
        return;
      }
      record.status = "closing";
      record.pendingTerminal = "failed";
      record.error = finalError;
      record.queue = [];
      void this.completeTerminalCleanup(record, run, finalStatus, finalError ?? "failed");
      return;
    }
    record.status = finalStatus;
    record.error = finalError;
    record.endedAt = this.now();
    this.changed(record);
    this.scheduleNotify(record, token, finalStatus);
    this.emitActiveCount();
    if (record.queue.length > 0 && !record.closeRequested && !this.closed) {
      queueMicrotask(() => this.deliverQueued(record));
    }
    this.evictHistory();
  }

  private async completeTerminalCleanup(record: AgentRecord, run: RunState, status: "failed" | "timed_out", error: string) {
    const cleanupErrors = await this.cleanupChild(record);
    if (record.closeRequested || this.closed) return;
    if (cleanupErrors.length > 0) error = `${error}; cleanup failed: ${cleanupErrors.join("; ")}`;
    record.pendingTerminal = undefined;
    record.status = status;
    record.error = error;
    record.endedAt = this.now();
    record.currentRun = undefined;
    record.queue = [];
    this.changed(record);
    this.scheduleNotify(record, run.token, status);
    this.emitActiveCount();
    this.evictHistory();
  }

  private deliverQueued(record: AgentRecord) {
    if (record.status !== "completed" || record.queue.length === 0 || record.closeRequested || this.closed) return;
    const conflict = this.slotConflict(record.mode, record.isolation, record.requestedCwd, record.id);
    if (conflict) {
      record.error = `Queued message was not started: ${conflict}`;
      record.queue = [];
      return;
    }
    const next = record.queue.shift()!;
    this.startRun(record, next.message, next.notifyOnExit);
  }

  private onTimeout(record: AgentRecord, run: RunState) {
    if (run.finished || record.status !== "running" || record.currentRun !== run) return;
    run.finished = true;
    this.clearRunTimers(run);
    record.currentRun = undefined;
    record.queue = [];
    const assistant = lastAssistantMessage(record.child?.session, run.startMessageCount, run.priorAssistantMessages);
    if (assistant) {
      const clipped = clipUtf8Head(extractAssistantText(assistant), MINI_SUBAGENT_LIMITS.maxResultBytes);
      record.resultText = clipped.text;
      record.resultCacheTruncated = clipped.truncated;
    }
    record.contextUsage = this.readContextUsage(record);
    record.status = "closing";
    record.pendingTerminal = "timed_out";
    record.error = `Subagent timed out after ${record.timeoutSeconds}s`;
    void this.completeTerminalCleanup(record, run, "timed_out", record.error);
  }

  private emitNotify(record: AgentRecord, token: number, status: AgentStatus) {
    if (this.closed || record.evicted || record.closeRequested) return;
    if (record.consumedRunTokens.has(token) || record.notifiedRunTokens.has(token)) return;
    record.notifiedRunTokens.add(token);
    this.deps.sendFollowUp?.({ agent_id: record.id, role: record.role, status, run_token: token });
  }

  private scheduleNotify(record: AgentRecord, token: number, status: AgentStatus) {
    if (!record.notifyOnExit) return;
    queueMicrotask(() => {
      if (this.closed || record.evicted || record.closeRequested) return;
      if (record.consumedRunTokens.has(token) || record.notifiedRunTokens.has(token)) return;
      if ((record.pendingStatusReads.get(token) ?? 0) > 0) {
        // Defer while an active status() read is refreshing worktree info; preserves this run's notify eligibility
        // even if a later queued run starts with notify_on_exit: false.
        record.deferredNotifies.set(token, status);
        return;
      }
      this.emitNotify(record, token, status);
    });
  }

  /** True when the parent already took (or explicitly gave up on) the result of this run. */
  receiptConsumed(agentId: string, runToken: number): boolean {
    const record = this.records.get(agentId);
    if (!record || record.evicted || record.closeRequested) return true;
    return record.consumedRunTokens.has(runToken);
  }

  private readContextUsage(record: AgentRecord) {
    let usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
    try {
      usage = record.child?.session.getContextUsage();
    } catch {
      usage = undefined;
    }
    if (usage) {
      record.contextUsage = {
        tokens: usage.tokens ?? null,
        context_window: usage.contextWindow,
        percent: usage.percent ?? null,
        compactions: record.compactions,
      };
    }
    return record.contextUsage ?? { tokens: null, context_window: 0, percent: null, compactions: record.compactions };
  }

  // Sample before any wait or Git inspection. Elapsed time and presentation options are not progress.
  private progress(record: AgentRecord): string {
    return `${record.lastRunToken}:${record.status}:${record.turns}:${record.logEvents}:${this.readContextUsage(record).tokens}`;
  }

  beginPoll(id: string) {
    const record = this.getRecord(id);
    if (!isActive(record.status) || record.closeRequested) return;
    const fingerprint = this.progress(record);
    const progressed = record.lastPoll !== undefined && record.lastPoll !== fingerprint;
    record.lastPoll = fingerprint;
    return { fingerprint, progressed };
  }

  /** Second read for the circuit breaker. `unchanged` trips the breaker even for an explicitly muted run; only an un-muted run gets auto-wake re-armed. */
  pollSnapshot(params: StatusParams & { agent_id: string }, armIfUnchanged?: string) {
    const record = this.getRecord(params.agent_id);
    const unchanged = armIfUnchanged !== undefined && !record.closeRequested && isActive(record.status) &&
      this.progress(record) === armIfUnchanged;
    if (unchanged && !record.mutedExplicitly) record.notifyOnExit = true;
    return { unchanged, wakeArmed: record.notifyOnExit, status: this.fullStatusView(record, params) };
  }

  async status(params: StatusParams, signal?: AbortSignal, untilProgress?: string) {
    if (!params.agent_id) {
      const agents = await Promise.all([...this.records.values()].map(async (record) => {
        if (record.status !== "starting") await this.refreshWorktreeInfoOnce(record);
        return this.view(record);
      }));
      return { agents };
    }
    const record = this.getRecord(params.agent_id);
    const waitMs = params.wait_ms ?? 0;
    if (waitMs > 0) await this.waitForRecord(record, waitMs, signal, untilProgress);
    // Reserve the current run token (including token 0 and running runs that may finish during the worktree await)
    // without touching consumedRunTokens. Confirmed consumption only happens after building the actual returned
    // terminal view; releasing the last reservation flushes any deferred notification if no reader delivered it.
    const reservedToken = record.lastRunToken;
    record.pendingStatusReads.set(reservedToken, (record.pendingStatusReads.get(reservedToken) ?? 0) + 1);
    try {
      if (record.status !== "starting") await this.refreshWorktreeInfoOnce(record);
      const view = this.fullStatusView(record, params);
      if (isTerminal(record.status)) {
        const deliveredToken = record.lastRunToken;
        record.consumedRunTokens.add(deliveredToken);
        record.deferredNotifies.delete(deliveredToken);
      }
      return view;
    } finally {
      const remaining = (record.pendingStatusReads.get(reservedToken) ?? 1) - 1;
      if (remaining > 0) {
        record.pendingStatusReads.set(reservedToken, remaining);
      } else {
        record.pendingStatusReads.delete(reservedToken);
        const deferredStatus = record.deferredNotifies.get(reservedToken);
        record.deferredNotifies.delete(reservedToken);
        if (deferredStatus !== undefined) {
          this.emitNotify(record, reservedToken, deferredStatus);
        }
      }
    }
  }

  private async refreshWorktreeInfoOnce(record: AgentRecord) {
    if (!record.worktree || record.worktree.removed) return;
    try {
      record.worktree.info = await this.deps.inspectWorktree(record.worktree.path, record.worktree.baseHead);
    } catch (error) {
      if (!record.worktree.cleanupError) record.worktree.cleanupError = errorMessage(error);
    }
  }

  private waitForRecord(record: AgentRecord, waitMs: number, signal?: AbortSignal, untilProgress?: string) {
    const waitToken = record.currentRun?.token;
    const done = () => {
      if (untilProgress !== undefined && this.progress(record) !== untilProgress) return true;
      if (record.pendingTerminal) return false;
      if (record.status === "closing") return false;
      if (record.status === "closed") return true;
      if (waitToken !== undefined) {
        return record.currentRun?.token !== waitToken || record.status === "timed_out";
      }
      return isTerminal(record.status);
    };
    if (done()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        record.waiters.delete(check);
        signal?.removeEventListener("abort", onAbort);
      };
      const check = () => {
        if (done()) {
          cleanup();
          resolve();
        }
      };
      const onAbort = () => {
        cleanup();
        const error = new Error("Aborted");
        error.name = "AbortError";
        reject(error);
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, Math.min(Math.max(0, waitMs), 30000));
      timer.unref?.();
      if (signal?.aborted) {
        onAbort();
        return;
      }
      record.waiters.add(check);
      signal?.addEventListener("abort", onAbort, { once: true });
      check();
    });
  }

  async send(params: SendParams, callId?: string) {
    if (this.closed) throw new Error("mini-subagent manager is shut down");
    const message = typeof params.message === "string" && params.message.trim() ? params.message : undefined;
    const maxTurns = params.max_turns;
    if (maxTurns !== undefined && (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > MINI_SUBAGENT_LIMITS.maxTurns)) {
      throw new Error(`max_turns must be an integer between 1 and ${MINI_SUBAGENT_LIMITS.maxTurns}`);
    }
    const muteToggle = typeof params.notify_on_exit === "boolean" ? params.notify_on_exit : undefined;
    if (!message && maxTurns === undefined && muteToggle === undefined) {
      throw new Error("message, max_turns or notify_on_exit is required");
    }
    const record = this.getRecord(params.agent_id);
    if (record.status === "running") {
      // Validate everything first, then commit: a rejected call leaves notify/mute/budget/queue untouched.
      if (record.currentRun?.maxTurnsExceeded || record.currentRun?.aborted) {
        throw new Error(`Agent ${record.id} is pausing after exceeding max_turns; wait for status failed (resumable: true) and call agent_send again to continue in place`);
      }
      if (maxTurns !== undefined && (maxTurns < record.turns || (!message && maxTurns <= record.turns))) {
        throw new Error(`max_turns must exceed the ${record.turns} turns already run (got ${maxTurns})`);
      }
      if (message && record.queue.length >= MINI_SUBAGENT_LIMITS.maxQueuedMessages) {
        throw new Error(`Queued message limit reached (max ${MINI_SUBAGENT_LIMITS.maxQueuedMessages})`);
      }
      // Live mute/unmute of the current run; takes effect immediately without interrupting it. An explicit
      // toggle wins over the poll breaker's re-arming until the next run starts.
      if (muteToggle !== undefined) {
        record.notifyOnExit = muteToggle;
        record.mutedExplicitly = muteToggle === false;
        this.changed(record);
      }
      // Live budget change: the next turn_start reads record.maxTurns, so no interrupt or re-dispatch is needed.
      if (maxTurns !== undefined) {
        record.maxTurns = maxTurns;
        this.notifyListeners();
      }
      if (message) record.queue.push({ message, notifyOnExit: muteToggle ?? true });
      return this.spawnView(record);
    }
    const resumable = record.status === "completed" || (record.status === "failed" && record.resumable === true);
    if (resumable) {
      if (record.status === "completed" && !message) throw new Error("message must be a non-empty string");
      if (!message && maxTurns === undefined) throw new Error("message or max_turns is required to resume a max_turns-paused agent");
      const conflict = this.slotConflict(record.mode, record.isolation, record.requestedCwd, record.id, callId);
      if (conflict) throw new Error(conflict);
      if (!record.child) throw new Error(`Agent ${record.id} cannot accept a new run without a live session`);
      if (maxTurns !== undefined) record.maxTurns = maxTurns;
      // Reuses record.child (context and worktree); startRun resets the turn budget for the new run.
      this.startRun(record, message ?? RESUME_MESSAGE, muteToggle ?? true);
      return this.spawnView(record);
    }
    throw new Error(`Cannot send a message while agent ${record.id} is ${record.status}`);
  }

  async close(params: CloseParams, waitMode: CloseWaitMode = "grace") {
    if (params.remove_worktree && params.agent_id === "all") {
      throw new Error("remove_worktree can only be used with a single agent_id");
    }
    if (params.agent_id === "all") {
      const records = [...this.records.values()];
      await Promise.allSettled(records.map((record) => this.requestClose(record, false, waitMode)));
      const agents = await Promise.all(records.map(async (record) => {
        if (record.status !== "starting") await this.refreshWorktreeInfoOnce(record);
        return this.view(record);
      }));
      return { agents };
    }
    const record = this.getRecord(params.agent_id);
    await this.requestClose(record, params.remove_worktree === true, waitMode);
    if (record.status !== "starting") await this.refreshWorktreeInfoOnce(record);
    return this.view(record);
  }

  private async requestClose(record: AgentRecord, removeWorktree: boolean, waitMode: CloseWaitMode): Promise<void> {
    if (removeWorktree) record.removeWorktreeRequested = true;
    // A closed or taken-over agent must never wake the parent afterwards, not even with a receipt already in flight.
    record.notifyOnExit = false;
    record.consumedRunTokens.add(record.lastRunToken);
    record.deferredNotifies.clear();
    if (record.status === "closed") {
      if (record.worktree && !record.worktree.removed) {
        await this.cleanupWorktree(record, removeWorktree);
      }
      return;
    }
    if (!record.closePromise) {
      record.closeRequested = true;
      record.status = "closing";
      record.queue = [];
      if (record.currentRun) {
        record.currentRun.cancelled = true;
        record.currentRun.finished = true;
        this.clearRunTimers(record.currentRun);
        record.currentRun = undefined;
      }
      this.emitActiveCount();
      record.closePromise = this.performClose(record);
    }
    if (waitMode === "full") {
      await record.closePromise;
      return;
    }
    await Promise.race([
      record.closePromise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.closeGraceMs);
        timer.unref?.();
      }),
    ]);
    if (
      (record.status as AgentStatus) === "closed" &&
      removeWorktree &&
      !record.explicitRemovalAttemptedInClose &&
      record.worktree &&
      !record.worktree.removed
    ) {
      record.explicitRemovalAttemptedInClose = true;
      await this.cleanupWorktree(record, true);
    }
  }

  private async performClose(record: AgentRecord) {
    try {
      if (record.startPromise) {
        try { await record.startPromise; } catch { /* startup error is handled by its catch */ }
      }
      if (record.currentRun) {
        record.currentRun.cancelled = true;
        record.currentRun.finished = true;
        this.clearRunTimers(record.currentRun);
        record.currentRun = undefined;
      }
      record.queue = [];
      const cleanupErrors = await this.cleanupChild(record);
      if (cleanupErrors.length > 0) {
        record.error = record.error ?? `cleanup failed: ${cleanupErrors.join("; ")}`;
      }
      if (record.worktree && !record.worktree.removed) {
        const initialExplicit = record.removeWorktreeRequested;
        if (initialExplicit) record.explicitRemovalAttemptedInClose = true;
        await this.cleanupWorktree(record, initialExplicit);
        if (!initialExplicit && record.removeWorktreeRequested && !record.worktree.removed) {
          record.explicitRemovalAttemptedInClose = true;
          await this.cleanupWorktree(record, true);
        }
      }
    } finally {
      record.status = "closed";
      record.resumable = false;
      record.pendingTerminal = undefined;
      record.endedAt = this.now();
      record.currentRun = undefined;
      record.queue = [];
      this.changed(record);
      this.emitActiveCount();
      this.evictHistory();
    }
  }

  private evictHistory() {
    while (this.records.size > MINI_SUBAGENT_LIMITS.maxHistory) {
      const candidates = [...this.records.values()]
        .filter((record) => isTerminal(record.status) && !record.evicted)
        .sort((left, right) => left.createdAt - right.createdAt);
      if (candidates.length === 0) return;
      const oldest = candidates[0];
      oldest.evicted = true;
      this.records.delete(oldest.id);
      const promise = this.disposeEvicted(oldest)
        .catch(() => undefined)
        .finally(() => this.evictionPromises.delete(promise));
      this.evictionPromises.add(promise);
    }
  }

  private async disposeEvicted(record: AgentRecord) {
    record.closeRequested = true;
    record.queue = [];
    if (record.closePromise) {
      try { await record.closePromise; } catch { /* ignore */ }
      return;
    }
    try { await this.performClose(record); } catch { /* ignore */ }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    const records = [...this.records.values()];
    await Promise.allSettled(records.map((record) => this.requestClose(record, false, "full")));
    while (this.evictionPromises.size > 0) {
      await Promise.allSettled([...this.evictionPromises]);
    }
    this.emitActiveCount();
    this.listeners.clear();
  }

  private spawnView(record: AgentRecord): Record<string, unknown> {
    const view: Record<string, unknown> = {
      agent_id: record.id,
      status: record.status,
      role: record.role,
      mode: record.mode,
      isolation: record.isolation,
      cwd: record.cwd,
      model: `${record.model.provider}/${record.model.id}`,
      ...(record.thinking ? { thinking: record.thinking } : {}),
      max_turns: record.maxTurns,
      timeout_seconds: record.timeoutSeconds,
      notify_on_exit: record.notifyOnExit,
      queued_messages: record.queue.length,
      context_usage: record.contextUsage ?? { tokens: null, context_window: 0, percent: null, compactions: record.compactions },
    };
    if (record.error) view.error = redact(record.error);
    if (record.resumable) view.resumable = true;
    this.addWorktreeFields(view, record);
    return view;
  }

  private addWorktreeFields(view: Record<string, unknown>, record: AgentRecord) {
    if (!record.worktree) return;
    view.worktree_path = record.worktree.path;
    view.base_head = record.worktree.baseHead;
    const info = record.worktree.info;
    if (info) {
      view.head = info.head;
      view.dirty = info.dirty;
      view.diff_stat = redactMultiline(info.diff_stat);
      view.untracked_files = info.untracked_files;
    }
    view.worktree_removed = record.worktree.removed;
    if (record.worktree.cleanupError) view.worktree_cleanup_error = redact(record.worktree.cleanupError);
    if (record.worktree.retainReason) view.worktree_retained_reason = record.worktree.retainReason;
  }

  private view(record: AgentRecord): Record<string, unknown> {
    const contextUsage = record.child ? this.readContextUsage(record) : (record.contextUsage ?? { tokens: null, context_window: 0, percent: null, compactions: record.compactions });
    const view: Record<string, unknown> = {
      agent_id: record.id,
      role: record.role,
      status: record.status,
      mode: record.mode,
      isolation: record.isolation,
      cwd: record.cwd,
      model: `${record.model.provider}/${record.model.id}`,
      ...(record.thinking ? { thinking: record.thinking } : {}),
      turns: record.turns,
      max_turns: record.maxTurns,
      timeout_seconds: record.timeoutSeconds,
      notify_on_exit: record.notifyOnExit,
      queued_messages: record.queue.length,
      context_usage: contextUsage,
      elapsed_seconds: Math.round(((record.endedAt ?? this.now()) - record.createdAt) / 100) / 10,
    };
    if (record.error) view.error = redact(record.error);
    if (record.resumable) view.resumable = true;
    this.addWorktreeFields(view, record);
    return view;
  }

  private resultPage(record: AgentRecord, offset: number) {
    const page = sliceUtf8ByBytes(record.resultText, Number.isFinite(offset) ? offset : 0, MINI_SUBAGENT_LIMITS.resultPageBytes);
    return {
      result: page.text,
      truncated: page.next_offset !== null,
      total_bytes: page.total_bytes,
      offset: page.start,
      next_offset: page.next_offset,
      result_cache_truncated: record.resultCacheTruncated,
    };
  }

  private fullStatusView(record: AgentRecord, params: StatusParams) {
    const base = this.view(record);
    const page = this.resultPage(record, params.result_offset ?? 0);
    return {
      ...base,
      ...page,
      ...(params.include_log ? { log: record.log } : {}),
    };
  }

  async details(agentId: string) {
    const record = this.getRecord(agentId);
    if (record.status !== "starting") await this.refreshWorktreeInfoOnce(record);
    return {
      ...this.view(record),
      result: record.resultText,
      log: record.log,
      result_cache_truncated: record.resultCacheTruncated,
    };
  }
}

function wakeWaiters(record: AgentRecord) {
  for (const check of [...record.waiters]) {
    try { check(); } catch { /* waiter cleanup is best effort */ }
  }
}
