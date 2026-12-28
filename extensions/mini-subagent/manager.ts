import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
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
  defaultMaxTurns: 20,
  maxTurns: 50,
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
  message: string;
  notify_on_exit?: boolean;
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
}

export type CloseWaitMode = "grace" | "full";

export interface ManagerOptions {
  sendFollowUp?: (summary: FollowUpSummary) => void;
  onActiveCountChange?: (activeCount: number) => void;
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
  notifyOnExit: boolean;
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
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  status: AgentStatus;
  error?: string;
  turns: number;
  compactions: number;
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

function clipUtf8Tail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

function clipUtf8Head(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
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

function comparablePath(p: string): string {
  const resolved = path.resolve(p);
  const tail: string[] = [];
  let current = resolved;
  let canonical = resolved;
  while (true) {
    try {
      const real = fs.realpathSync.native(current);
      canonical = tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
      break;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) break;
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function isInsidePath(parent: string, child: string): boolean {
  const relative = path.relative(comparablePath(parent), comparablePath(child));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function gitCommonDir(dir: string): string | undefined {
  let current = comparablePath(dir);
  while (true) {
    const gitEntry = path.join(current, ".git");
    try {
      const stat = fs.statSync(gitEntry);
      if (stat.isDirectory()) return comparablePath(gitEntry);
      const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitEntry, "utf8"));
      if (match) {
        let gitDir = path.resolve(current, match[1].trim());
        // Linked worktrees point at <main>/.git/worktrees/<name>; compare the common store.
        if (path.basename(path.dirname(gitDir)).toLowerCase() === "worktrees") {
          gitDir = path.dirname(path.dirname(gitDir));
        }
        return comparablePath(gitDir);
      }
      return comparablePath(gitEntry);
    } catch {
      // No .git here; keep walking toward the filesystem root.
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function workScopesOverlap(a: string, b: string): boolean {
  if (isInsidePath(a, b) || isInsidePath(b, a)) return true;
  const repoA = gitCommonDir(a);
  const repoB = gitCommonDir(b);
  return repoA !== undefined && repoB !== undefined && repoA === repoB;
}

export class MiniSubagentManager {
  private readonly records = new Map<string, AgentRecord>();
  private deps: Required<Pick<ManagerOptions, "createRuntime" | "createWorktree" | "inspectWorktree" | "cleanupWorktreeAuto" | "removeWorktreeExplicit" | "now">> & ManagerOptions;
  private readonly closeGraceMs: number;
  private readonly evictionPromises = new Set<Promise<void>>();
  private closed = false;
  private lastActiveCount = -1;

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

  private slotConflict(mode: AgentMode, isolation: Isolation, requestedCwd: string, excludeId?: string): string | undefined {
    const active = [...this.records.values()].filter((record) => record.id !== excludeId && isActive(record.status));
    if (isolation === "worktree" && mode !== "edit") return "readonly agents cannot use worktree isolation";
    if (active.length >= MINI_SUBAGENT_LIMITS.maxActive) {
      return `active subagent limit reached (max ${MINI_SUBAGENT_LIMITS.maxActive})`;
    }
    if (mode === "edit" && isolation === "none") {
      const conflicting = active.filter(
        (record) => record.mode === "edit" && record.isolation === "none" && workScopesOverlap(requestedCwd, record.requestedCwd),
      );
      if (conflicting.length >= MINI_SUBAGENT_LIMITS.maxEditNone) {
        return (
          `edit+none conflict: another active edit subagent (${conflicting[0].id}) is working in the same Git repository or an overlapping directory. ` +
          `For concurrent editing in the same repo, use isolation: "worktree" (max ${MINI_SUBAGENT_LIMITS.maxEditWorktree}), ` +
          `or specify a separate cwd per repository for independent parallel edits.`
        );
      }
    }
    if (mode === "edit" && isolation === "worktree") {
      const count = active.filter((record) => record.mode === "edit" && record.isolation === "worktree").length;
      if (count >= MINI_SUBAGENT_LIMITS.maxEditWorktree) return "edit+worktree subagent limit reached (max 2)";
    }
    return undefined;
  }

  spawn(params: SpawnParams, parent: ParentSnapshot): Record<string, unknown> {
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
    if (isInsidePath(agentDir, requestedCwd)) {
      throw new Error(`Working directory cannot be inside agentDir: ${requestedCwd}`);
    }
    const conflict = this.slotConflict(mode, isolation, requestedCwd);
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
      createdAt: this.now(),
      status: "starting",
      turns: 0,
      compactions: 0,
      log: "",
      resultText: "",
      resultCacheTruncated: false,
      lastRunToken: 0,
      runSeq: 0,
      queue: [],
      consumedRunTokens: new Set(),
      notifiedRunTokens: new Set(),
      waiters: new Set(),
      closeRequested: false,
      removeWorktreeRequested: false,
      explicitRemovalAttemptedInClose: false,
      evicted: false,
    };
    this.records.set(id, record);
    this.emitActiveCount();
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
    wakeWaiters(record);
    this.emitActiveCount();
    this.scheduleNotify(record, 0, "failed", record.notifyOnExit);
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
        ? await this.deps.removeWorktreeExplicit(record.worktree.path, record.worktree.repoRoot)
        : await this.deps.cleanupWorktreeAuto(record.worktree.path, record.worktree.baseHead);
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
      this.appendLog(record, `tool>${String(event.toolName ?? "unknown")}`);
      return;
    }
    if (event.type === "tool_execution_end") {
      this.appendLog(record, `tool<${String(event.toolName ?? "unknown")}${event.isError ? " !" : ""}`);
    }
  }

  private appendLog(record: AgentRecord, line: string) {
    record.log = record.log ? `${record.log}\n${line}` : line;
    record.log = clipUtf8Tail(record.log, MINI_SUBAGENT_LIMITS.maxLogBytes);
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
      notifyOnExit,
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
    record.lastRunToken = token;
    record.status = "running";
    record.pendingTerminal = undefined;
    record.error = undefined;
    record.endedAt = undefined;
    record.turns = 0;
    record.resultText = "";
    record.resultCacheTruncated = false;
    record.startedAt ??= run.startedAt;
    const timer = setTimeout(() => this.onTimeout(record, run), record.timeoutSeconds * 1000);
    timer.unref?.();
    run.timeoutHandle = timer;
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
      finalError = maxTurnsError;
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
    wakeWaiters(record);
    this.scheduleNotify(record, token, finalStatus, run.notifyOnExit);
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
    wakeWaiters(record);
    this.scheduleNotify(record, run.token, status, run.notifyOnExit);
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

  private scheduleNotify(record: AgentRecord, token: number, status: AgentStatus, notifyOnExit: boolean) {
    if (!notifyOnExit) return;
    queueMicrotask(() => {
      if (this.closed || record.evicted || record.closeRequested) return;
      if (record.consumedRunTokens.has(token) || record.notifiedRunTokens.has(token)) return;
      record.notifiedRunTokens.add(token);
      this.deps.sendFollowUp?.({ agent_id: record.id, role: record.role, status });
    });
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

  async status(params: StatusParams, signal?: AbortSignal) {
    if (!params.agent_id) {
      const agents = await Promise.all([...this.records.values()].map(async (record) => {
        if (record.status !== "starting") await this.refreshWorktreeInfoOnce(record);
        return this.view(record);
      }));
      return { agents };
    }
    const record = this.getRecord(params.agent_id);
    const waitMs = params.wait_ms ?? 0;
    if (waitMs > 0) await this.waitForRecord(record, waitMs, signal);
    const terminal = isTerminal(record.status);
    if (waitMs > 0 && terminal) record.consumedRunTokens.add(record.lastRunToken);
    if (record.status !== "starting") await this.refreshWorktreeInfoOnce(record);
    return this.fullStatusView(record, params);
  }

  private async refreshWorktreeInfoOnce(record: AgentRecord) {
    if (!record.worktree || record.worktree.removed) return;
    try {
      record.worktree.info = await this.deps.inspectWorktree(record.worktree.path, record.worktree.baseHead);
    } catch (error) {
      if (!record.worktree.cleanupError) record.worktree.cleanupError = errorMessage(error);
    }
  }

  private waitForRecord(record: AgentRecord, waitMs: number, signal?: AbortSignal) {
    const waitToken = record.currentRun?.token;
    const done = () => {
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

  async send(params: SendParams) {
    if (this.closed) throw new Error("mini-subagent manager is shut down");
    if (typeof params.message !== "string" || !params.message.trim()) throw new Error("message must be a non-empty string");
    const record = this.getRecord(params.agent_id);
    const notifyOnExit = params.notify_on_exit ?? true;
    if (record.status === "running") {
      if (record.queue.length >= MINI_SUBAGENT_LIMITS.maxQueuedMessages) {
        throw new Error(`Queued message limit reached (max ${MINI_SUBAGENT_LIMITS.maxQueuedMessages})`);
      }
      record.queue.push({ message: params.message, notifyOnExit });
      return this.spawnView(record);
    }
    if (record.status === "completed") {
      const conflict = this.slotConflict(record.mode, record.isolation, record.requestedCwd, record.id);
      if (conflict) throw new Error(conflict);
      if (!record.child) throw new Error(`Agent ${record.id} cannot accept a new run without a live session`);
      this.startRun(record, params.message, notifyOnExit);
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
    if (record.status === "closed") {
      if (removeWorktree && record.worktree && !record.worktree.removed) {
        await this.cleanupWorktree(record, true);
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
      record.pendingTerminal = undefined;
      record.endedAt = this.now();
      record.currentRun = undefined;
      record.queue = [];
      wakeWaiters(record);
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
    if (record.error) view.error = record.error;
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
      view.diff_stat = info.diff_stat;
      view.untracked_files = info.untracked_files;
    }
    view.worktree_removed = record.worktree.removed;
    if (record.worktree.cleanupError) view.worktree_cleanup_error = record.worktree.cleanupError;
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
    if (record.error) view.error = record.error;
    this.addWorktreeFields(view, record);
    return view;
  }

  private resultPage(record: AgentRecord, offset: number) {
    const bytes = Buffer.from(record.resultText, "utf8");
    const total = bytes.length;
    const requested = Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0;
    let start = Math.min(requested, total);
    while (start < total && (bytes[start] & 0xc0) === 0x80) start++;
    let end = Math.min(start + MINI_SUBAGENT_LIMITS.resultPageBytes, total);
    while (end > start && end < total && (bytes[end] & 0xc0) === 0x80) end--;
    const result = bytes.subarray(start, end).toString("utf8");
    const next = end < total ? end : null;
    return {
      result,
      truncated: next !== null,
      total_bytes: total,
      offset: start,
      next_offset: next,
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
