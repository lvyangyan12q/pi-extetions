import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  BotStore,
  PiBotError,
  isPiBotError,
  createBotStore,
  buildHcBotName,
  validateTeamName,
  validateBotName,
  validateMemberName,
  validatePresetName,
  validateTaskId,
  MAX_MESSAGE_BODY_BYTES,
  isSystemBlockedAlert,
} from "./store.ts";
import {
  canonicalNativePath,
  comparablePath,
  isInsideOrEqual,
  resolveWorktreeRoot,
  workScopesOverlap,
} from "../_shared/core/repo-scope.ts";
import { redact, redactMultiline } from "../_shared/core/diagnostics.ts";
import { KNOWN_MUTATING_TOOLS } from "../_shared/core/tool-policy.ts";
import { sliceUtf8ByBytes, utf8ByteLength } from "../_shared/core/utf8.ts";
import type {
  BotMessage,
  BotRecord,
  EventFile,
  MessageType,
  PresetBotSpec,
  TaskFile,
  TaskStatus,
  TeamFile,
  TeamPreset,
} from "./store.ts";
import { HcClient, createHcClient } from "./hc-client.ts";
import type { HcTerminalInfo } from "./hc-client.ts";
import { HerdrAppClient, createHerdrAppClient } from "./herdr-app-client.ts";
import {
  PI_BOT_WORKTREE_ENV,
  createWorktree,
  cleanupWorktreeAuto,
  inspectWorktree,
  removeWorktreeExplicit,
} from "../_shared/worktree.ts";
import type {
  CreatedWorktree,
  WorktreeCleanupResult,
} from "../_shared/worktree.ts";

export { PiBotError, isPiBotError };

export type BotMode = "readonly" | "edit";

export interface BotConfirmation {
  team: string;
  epoch: number;
  instance: string | null;
  terminal: string | null;
}

function assertSameBot(file: TeamFile | null, name: string, expected: BotConfirmation): asserts file is TeamFile {
  const bot = file?.bots[name];
  if (!file || !bot || file.team !== expected.team || (file.team_epoch ?? 1) !== expected.epoch ||
      (bot.instance_id ?? null) !== expected.instance || (bot.terminal_id ?? null) !== expected.terminal) {
    throw new PiBotError("Cancelled: team or bot instance changed", "status_mismatch");
  }
}

export interface BotManageInput {
  action:
    | "init_team"
    | "start"
    | "stop"
    | "status"
    | "focus"
    | "open_dashboard"
    | "close_team";
  team?: string;
  name?: string;
  profile?: string;
  role?: string;
  mode?: BotMode;
  cwd?: string;
  isolation?: "none" | "worktree";
  model?: string;
  thinking?: string;
  can_spawn?: boolean;
  remove_worktree?: boolean;
  include_output?: boolean;
}

export interface BotManageResult {
  ok: boolean;
  action: BotManageInput["action"];
  team: string;
  gui_mode?: "herdr_app" | "headless";
  gui_skipped_reason?: string;
  space_id?: string | null;
  bot?: Record<string, unknown>;
  bots?: Array<Record<string, unknown>>;
  tasks_summary?: Record<TaskStatus, number>;
  retained_worktrees?: Array<{
    bot: string;
    worktree_path: string;
    dirty: boolean;
    diff_stat: string;
    cleanup_error?: string;
  }>;
  output?: string;
  message?: string;
  reason?: string;
  available?: boolean;
}

export interface BotTaskInput {
  action: "create" | "list" | "get" | "update";
  team?: string;
  task_id?: string;
  title?: string;
  description?: string;
  assignee?: string;
  depends_on?: string[];
  status?: TaskStatus;
  note?: string;
  artifacts?: string[];
  notify_assignee?: boolean;
  guard_reset_at?: string | null;
  reset_guard?: boolean;
  pair_guard_reset_at?: Record<string, string>;
}

export interface BotTaskResult {
  ok: boolean;
  action: BotTaskInput["action"];
  team: string;
  task?: Record<string, unknown>;
  tasks?: Array<Record<string, unknown>>;
  blocked_by?: string[];
  unblocked_task_ids?: string[];
  delivery?: string;
}

export interface BotSendInput {
  team?: string;
  to: string;
  body: string;
  type?: MessageType;
  task_id?: string;
  reply_to?: string;
  artifacts?: string[];
  wait_ms?: number;
}

export interface BotSendResult {
  ok: boolean;
  team: string;
  message_ids: string[];
  thread_id: string;
  hop: number;
  delivery:
    | "woken_idle"
    | "woken_done"
    | "queued_busy"
    | "queued_coordinator"
    | "queued_target_blocked"
    | "queued_target_error"
    | "target_finished"
    | "broadcast_dispatched";
  reply?: BotMessage | null;
  timed_out?: boolean;
}

export interface BotInboxInput {
  team?: string;
  unread_only?: boolean;
  task_id?: string;
  message_id?: string;
  body_offset?: number;
  mark_read?: boolean;
  limit?: number;
}

export interface BotInboxResult {
  ok: boolean;
  team: string;
  member: string;
  messages: Array<
    BotMessage & {
      truncated?: boolean;
      next_offset?: number;
      total_bytes?: number;
    }
  >;
  marked_read_count: number;
  remaining_unread: number;
}

export interface BotSendOptions {
  signal?: AbortSignal;
  resetPairGuard?: boolean;
  human?: boolean;
  /** Internal attribution override (e.g. unlocked task dispatches are always from coordinator). */
  overrideFrom?: string;
}

export interface WorkerWakeOptions {
  trigger: "agent_end" | "idle_poll";
  isIdle?: boolean;
  previousTurnFailed?: boolean;
  now?: number;
}

export interface WorkerWakeDecision {
  woke: boolean;
  reason?: string;
  msg_id?: string;
  attempts?: number;
  next_allowed_at?: number;
  message?: BotMessage;
  content?: string;
  alert_written?: boolean;
}

export interface CoordinatorUnreadNotice {
  team: string;
  ids: string[];
  unread_count: number;
  latest: BotMessage;
  text: string;
}

export interface ManagerIdentity {
  kind: "coordinator" | "worker";
  team: string;
  member: string;
  role?: string;
  can_spawn: boolean;
  terminal_id: string | null;
  core_id?: string;
  profile?: string | null;
  mode?: BotMode;
  verified?: boolean;
  instance_id?: string | null;
}

export interface PiBotManagerOptions {
  store?: BotStore;
  root?: string;
  hc?: HcClient;
  hcClient?: HcClient;
  herdrApp?: HerdrAppClient;
  herdrAppClient?: HerdrAppClient;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  cwd?: string;
  terminalId?: string;
  identity?: ManagerIdentity;
  idleTtlMinutes?: number;
  workerWakeMaxAttempts?: number;
  workerWakeBackoffInitialMs?: number;
  workerWakeBackoffMaxMs?: number;
  workerIdleMinAgeMs?: number;
  waitPollMs?: number;
  killWaitTimeoutMs?: number;
  killPollIntervalMs?: number;
  killTimeoutMs?: number;
  killPollMs?: number;
  identityRetryDelayMs?: number;
  identityRetryAttempts?: number;
}

export interface GuiSpaceState {
  mode: "herdr_app" | "headless";
  skipped_reason?: string;
  space_id: string | null;
  control_tab_id: string | null;
  control_terminal_id: string | null;
  changed: boolean;
}

const ACTIVE_BOT_LIMIT = 6;
const DEFAULT_IDLE_TTL_MINUTES = 60;
const DEFAULT_WAKE_MAX_ATTEMPTS = 3;
const DEFAULT_WAKE_INITIAL_BACKOFF_MS = 5000;
const DEFAULT_WAKE_MAX_BACKOFF_MS = 30000;
const DEFAULT_IDLE_MIN_AGE_MS = 3000;
const DEFAULT_WAIT_POLL_MS = 250;
const DEFAULT_KILL_WAIT_TIMEOUT_MS = 10_000;
const DEFAULT_KILL_POLL_INTERVAL_MS = 100;
const FOLLOW_UP_MAX_BYTES = 512;
const WAKE_PROMPT = "[pi-bot] Unread mail in bot_inbox. Read and handle now.";

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultBotRoot(): string {
  return path.resolve(path.join(os.homedir(), ".pi", "bots"));
}

function nowIsoFromMs(ms: number): string {
  return new Date(ms).toISOString();
}

function roleSlug(role: string | undefined): string {
  const slug = (role ?? "worker")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return slug || "worker";
}

function extractId(value: unknown): string | null {
  if (typeof value === "string" && value !== "") return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.id === "string" && obj.id !== "") return obj.id;
    if (typeof obj.space_id === "string" && obj.space_id !== "") return obj.space_id;
    if (typeof obj.terminal_id === "string" && obj.terminal_id !== "") return obj.terminal_id;
  }
  return null;
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === "object" && err !== null && "code" in err;
}

function isTerminalGone(err: unknown): err is PiBotError & { code: "not_found" | "finished" } {
  return isPiBotError(err) && (err.code === "not_found" || err.code === "finished");
}

function truncateUtf8(text: string, maxBytes: number, suffix = ""): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  const suffixBytes = utf8ByteLength(suffix);
  const budget = Math.max(0, maxBytes - suffixBytes);
  const slice = sliceUtf8ByBytes(text, 0, budget);
  return `${slice.text}${suffix}`;
}

export class PiBotManager {
  store: BotStore;
  hc: HcClient;
  herdrApp: HerdrAppClient;
  env: NodeJS.ProcessEnv;
  now: () => number;
  cwd: string;
  terminalId: string | null;
  identity: ManagerIdentity | null;
  idleTtlMinutes: number;
  workerWakeMaxAttempts: number;
  workerWakeBackoffInitialMs: number;
  workerWakeBackoffMaxMs: number;
  workerIdleMinAgeMs: number;
  waitPollMs: number;
  killWaitTimeoutMs: number;
  killPollIntervalMs: number;
  identityRetryDelayMs: number;
  identityRetryAttempts: number;
  private workerWakeStates: Map<string, { attempts: number; next_allowed_at: number; alerted?: boolean }>;
  private identityInFlight: Promise<ManagerIdentity> | null;
  private workerIdleHcInFlight: boolean;
  private lastTeam: string;
  private closingTeams: Set<string>;

  constructor(options: PiBotManagerOptions = {}) {
    this.store = options.store ?? createBotStore({ root: options.root ?? options.env?.PI_BOT_ROOT, now: options.now });
    this.hc = options.hc ?? options.hcClient ?? createHcClient({ env: options.env });
    this.herdrApp = options.herdrApp ?? options.herdrAppClient ?? createHerdrAppClient();
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.cwd = path.resolve(options.cwd ?? process.cwd());
    this.terminalId = options.terminalId ?? this.env.HC_TERMINAL_ID ?? null;
    this.identity = options.identity ?? null;
    this.idleTtlMinutes = options.idleTtlMinutes ?? DEFAULT_IDLE_TTL_MINUTES;
    this.workerWakeMaxAttempts = options.workerWakeMaxAttempts ?? DEFAULT_WAKE_MAX_ATTEMPTS;
    this.workerWakeBackoffInitialMs = options.workerWakeBackoffInitialMs ?? DEFAULT_WAKE_INITIAL_BACKOFF_MS;
    this.workerWakeBackoffMaxMs = options.workerWakeBackoffMaxMs ?? DEFAULT_WAKE_MAX_BACKOFF_MS;
    this.workerIdleMinAgeMs = options.workerIdleMinAgeMs ?? DEFAULT_IDLE_MIN_AGE_MS;
    this.waitPollMs = options.waitPollMs ?? DEFAULT_WAIT_POLL_MS;
    this.killWaitTimeoutMs =
      options.killWaitTimeoutMs ?? options.killTimeoutMs ?? DEFAULT_KILL_WAIT_TIMEOUT_MS;
    this.killPollIntervalMs =
      options.killPollIntervalMs ?? options.killPollMs ?? DEFAULT_KILL_POLL_INTERVAL_MS;
    this.identityRetryDelayMs = options.identityRetryDelayMs ?? 100;
    this.identityRetryAttempts = options.identityRetryAttempts ?? 10;
    this.workerWakeStates = new Map();
    this.identityInFlight = null;
    this.workerIdleHcInFlight = false;
    this.lastTeam = "";
    this.closingTeams = new Set();
  }

  private nowMs(): number {
    return this.now();
  }

  private nowIso(): string {
    return nowIsoFromMs(this.nowMs());
  }

  dispose(): void {
    this.workerWakeStates.clear();
  }

  async getIdentity(): Promise<ManagerIdentity> {
    if (this.identity) return this.identity;
    return this.discoverIdentity();
  }

  async discoverIdentity(): Promise<ManagerIdentity> {
    if (this.identity) return this.identity;
    if (this.identityInFlight) return this.identityInFlight;
    const request = this.discoverIdentityInternal();
    this.identityInFlight = request;
    try {
      return await request;
    } finally {
      if (this.identityInFlight === request) this.identityInFlight = null;
    }
  }

  private async discoverIdentityInternal(): Promise<ManagerIdentity> {
    const terminalId = this.terminalId ?? this.env.HC_TERMINAL_ID ?? null;
    if (!terminalId) {
      this.identity = {
        kind: "coordinator",
        team: "",
        member: "coordinator",
        can_spawn: true,
        terminal_id: null,
      };
      return this.identity;
    }
    let info: HcTerminalInfo;
    try {
      info = await this.hc.get(terminalId);
    } catch (err) {
      this.identity = null;
      if (isPiBotError(err)) throw err;
      throw new PiBotError(
        `Failed to verify terminal identity: ${err instanceof Error ? err.message : String(err)}`,
        "gate_failed",
      );
    }
    const labels = info.labels ?? {};
    if (labels.pi_bot_managed !== "true") {
      this.identity = {
        kind: "coordinator",
        team: "",
        member: "coordinator",
        can_spawn: true,
        terminal_id: terminalId,
      };
      return this.identity;
    }
    const team = labels.pi_bot_team;
    const name = labels.pi_bot_name;
    if (typeof team !== "string" || !team || typeof name !== "string" || !name) {
      this.identity = null;
      throw new PiBotError("Managed worker terminal is missing pi_bot_team/pi_bot_name labels", "gate_failed");
    }
    try {
      const labelRoot = typeof labels.pi_bot_root === "string" ? labels.pi_bot_root.trim() : "";
      const envRoot = this.env.PI_BOT_ROOT?.trim();
      if (
        labelRoot &&
        path.isAbsolute(labelRoot) &&
        !envRoot &&
        comparablePath(this.store.root) !== comparablePath(labelRoot)
      ) {
        this.store = new BotStore({ root: path.resolve(labelRoot), now: this.now });
      }
      const status = await this.hc.serverStatus();
      const coreId = status.core.id;
      if (!coreId) {
        throw new PiBotError("hc server status response missing core.id", "gate_failed");
      }
      let teamFile = this.store.readTeam(team);
      let record = teamFile?.bots?.[name] ?? null;
      for (
        let i = 0;
        record &&
        record.status === "starting" &&
        !record.terminal_id &&
        i < this.identityRetryAttempts;
        i++
      ) {
        await delayMs(this.identityRetryDelayMs);
        teamFile = this.store.readTeam(team);
        record = teamFile?.bots?.[name] ?? null;
      }
      const verified = Boolean(
        coreId &&
          record &&
          teamFile?.status === "active" &&
          record.core_id === coreId &&
          record.terminal_id === terminalId &&
          // Strict two-way match: a terminal that carries an instance label must match the record's instance,
          // and a record that has one must be matched by the terminal. A mismatch (or a record without an
          // instance) fails closed as unverified instead of silently granting edit rights.
          (record.instance_id ?? null) === (labels.pi_bot_instance ?? null) &&
          (record.mode === "readonly" || record.mode === "edit") &&
          record.status === "live",
      );
      const mode: BotMode =
        record?.mode ?? (labels.pi_bot_mode === "readonly" ? "readonly" : "edit");
      const identity: ManagerIdentity = {
        kind: "worker",
        team,
        member: name,
        role: record?.role ?? labels.pi_bot_role ?? name,
        verified,
        can_spawn: verified && record?.can_spawn === true,
        terminal_id: terminalId,
        core_id: coreId,
        profile: record?.profile ?? null,
        mode,
        instance_id: labels.pi_bot_instance ?? record?.instance_id ?? null,
      };
      this.identity = identity;
      this.lastTeam = team;
      return identity;
    } catch (err) {
      this.identity = null;
      if (isPiBotError(err)) throw err;
      throw new PiBotError(
        `Failed to verify worker identity: ${err instanceof Error ? err.message : String(err)}`,
        "gate_failed",
      );
    }
  }

  private assertActiveWorkerRecordSync(
    team: string,
    identity: ManagerIdentity,
    liveCoreId: string,
    options: { requireSpawn?: boolean; requireEditSpawn?: boolean } = {},
  ): BotRecord {
    const deny = () =>
      new PiBotError("Worker instance is not active or lacks permission", "permission_denied");
    if (identity.kind !== "worker" || identity.team !== team) throw deny();
    const teamFile = this.store.readTeam(team);
    if (!teamFile || teamFile.status !== "active") throw deny();
    const record = teamFile.bots?.[identity.member];
    if (!record) throw deny();
    if (
      record.status !== "live" ||
      record.core_id !== liveCoreId ||
      (identity.terminal_id != null &&
        record.terminal_id !== identity.terminal_id) ||
      (identity.instance_id != null &&
        (record.instance_id ?? null) !== identity.instance_id)
    ) {
      throw deny();
    }
    if (options.requireSpawn && record.can_spawn !== true) throw deny();
    if (options.requireEditSpawn && record.mode === "readonly") throw deny();
    return record;
  }

  private async assertActiveWorkerIdentity(
    team: string,
    options: { requireSpawn?: boolean; requireEditSpawn?: boolean } = {},
  ): Promise<BotRecord | null> {
    const identity = await this.getIdentity();
    if (identity.kind !== "worker") return null;
    const gate = await this.hc.assertGate();
    return this.assertActiveWorkerRecordSync(team, identity, gate.core.id, options);
  }

  setIdentity(identity: ManagerIdentity): void {
    this.identity = identity;
    if (identity.team) this.lastTeam = identity.team;
  }

  get activeTeam(): string {
    return this.lastTeam || this.identity?.team || "";
  }

  private async requireCoordinator(action: string): Promise<ManagerIdentity> {
    const identity = await this.getIdentity();
    if (identity.kind !== "coordinator") {
      throw new PiBotError(`Only Coordinator may perform ${action}`, "permission_denied");
    }
    return identity;
  }

  private async requireSpawnPrivilege(action: string): Promise<ManagerIdentity> {
    const identity = await this.getIdentity();
    if (identity.kind === "worker" && !identity.can_spawn) {
      throw new PiBotError(
        `Worker ${identity.member} is not authorized for ${action}`,
        "permission_denied",
      );
    }
    return identity;
  }

  async resolveTeam(
    explicit?: string,
    options: { forInit?: boolean } = {},
  ): Promise<string> {
    const identity = await this.getIdentity();
    if (explicit !== undefined) {
      validateTeamName(explicit);
      if (identity.kind === "worker" && identity.team !== explicit) {
        throw new PiBotError(
          `Worker ${identity.member} cannot access team ${explicit}`,
          "permission_denied",
        );
      }
      if (identity.kind === "coordinator" && this.store.readTeam(explicit)) {
        identity.team = explicit;
        this.lastTeam = explicit;
      }
      return explicit;
    }
    if (identity.kind === "worker") {
      if (!identity.team) {
        throw new PiBotError("Worker identity is missing its team", "permission_denied");
      }
      return identity.team;
    }
    const terminalId = this.terminalId ?? this.env.HC_TERMINAL_ID;
    if (terminalId) {
      const session = this.store.readSession(terminalId);
      if (session?.active_team) {
        try {
          if (
            validateTeamName(session.active_team) === session.active_team &&
            this.store.readTeam(session.active_team)
          ) {
            identity.team = session.active_team;
            this.lastTeam = session.active_team;
            return session.active_team;
          }
        } catch {
          // ignore malformed session
        }
      }
    }

    const known: string[] = [];
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(this.store.teamsDir()).sort();
    } catch (err) {
      if (!isErrno(err) || err.code !== "ENOENT") throw err;
    }
    const cwdMatches: string[] = [];
    for (const entry of entries) {
      try {
        validateTeamName(entry);
      } catch {
        continue;
      }
      const team = this.store.readTeam(entry);
      if (!team) continue;
      known.push(entry);
      if (
        team.status === "active" &&
        comparablePath(team.cwd) === comparablePath(this.cwd)
      ) {
        cwdMatches.push(entry);
      }
    }
    if (cwdMatches.length === 1) {
      identity.team = cwdMatches[0];
      this.lastTeam = cwdMatches[0];
      return cwdMatches[0];
    }
    if (options.forInit) {
      if (this.store.readTeam("default")) {
        identity.team = "default";
        this.lastTeam = "default";
      }
      return "default";
    }
    const listed = known.length > 0 ? known.join(", ") : "(none)";
    throw new PiBotError(
      `No active pi-bot team for this session. Known teams: ${listed}`,
      "invalid_input",
    );
  }

  private async discoverCoreAndTerminal(): Promise<{ coreId: string; terminalId: string }> {
    const status = await this.hc.assertGate();
    const terminalId =
      this.terminalId ?? this.hc.terminalId ?? this.env.HC_TERMINAL_ID ?? "coordinator";
    return { coreId: status.core.id, terminalId };
  }

  dashboardArgv(team?: string, options?: { all?: boolean; readonly?: boolean }): string[] {
    const dashboardPath = fileURLToPath(new URL("./dashboard.ts", import.meta.url));
    if (options?.all) {
      return ["node", dashboardPath, "--all", "--root", this.store.root];
    }
    const args = ["node", dashboardPath, "--team", team ?? "default", "--root", this.store.root];
    if (options?.readonly) args.push("--readonly");
    return args;
  }

  private async labelControlTerminal(terminalId: string | null | undefined, team: string): Promise<void> {
    if (!terminalId) return;
    try {
      await this.hc.label(terminalId, { pi_bot_managed: "true", pi_bot_team: team });
    } catch {
      // Best-effort control terminal ownership label.
    }
  }

  private async resolveGuiSpace(
    team: string,
    cwd: string,
    existing: TeamFile | null,
  ): Promise<GuiSpaceState> {
    const fallbackSpace = existing?.space_id ?? null;
    const fallbackTab = existing?.control_tab_id ?? null;
    const fallbackTerminal = existing?.control_terminal_id ?? null;
    const headless = (reason: string): GuiSpaceState => ({
      mode: "headless",
      skipped_reason: reason,
      space_id: fallbackSpace,
      control_tab_id: fallbackTab,
      control_terminal_id: fallbackTerminal,
      changed: false,
    });

    try {
      const availability = await this.herdrApp.checkAvailability();
      if (!availability.available) {
        return headless(availability.detail ?? availability.reason);
      }
      const status = await this.herdrApp.status();
      if (!status.available) {
        return headless(String(status.detail ?? status.reason ?? "herdr_app_unavailable"));
      }
      if (existing?.space_id) {
        const ls = await this.herdrApp.ls();
        if (!ls.available) {
          return headless(String(ls.detail ?? ls.reason ?? "herdr_app_unavailable"));
        }
        const alive = ls.spaces.some((space) => extractId(space) === existing.space_id || space.id === existing.space_id);
        if (alive) {
          return {
            mode: "herdr_app",
            space_id: existing.space_id,
            control_tab_id: existing.control_tab_id,
            control_terminal_id: existing.control_terminal_id,
            changed: false,
          };
        }
      }
      const created = await this.herdrApp.spaceNew({
        name: `bot:${team}`,
        folder: cwd,
        tab: "control",
        argv: this.dashboardArgv(team),
        focus: false,
      });
      if (!created.available || created.ok === false) {
        return headless(String(created.detail ?? created.reason ?? "herdr_app_unavailable"));
      }
      const spaceId = extractId(created.space) ?? extractId(created.space_id);
      const tabId = extractId(created.tab) ?? extractId(created.tab_id) ?? null;
      const terminalId = extractId(created.terminal) ?? extractId(created.terminal_id) ?? null;
      if (!spaceId) {
        return headless("herdr_app_unavailable");
      }
      await this.labelControlTerminal(terminalId, team);
      return {
        mode: "herdr_app",
        space_id: spaceId,
        control_tab_id: tabId,
        control_terminal_id: terminalId,
        changed: true,
      };
    } catch (err) {
      if (isPiBotError(err) && err.code === "invalid_input") throw err;
      return headless(err instanceof Error ? err.message : String(err));
    }
  }

  private tasksSummary(team: string): Record<TaskStatus, number> {
    const summary: Record<TaskStatus, number> = {
      pending: 0,
      in_progress: 0,
      review: 0,
      blocked: 0,
      done: 0,
      cancelled: 0,
    };
    for (const task of this.store.listTasks(team)) summary[task.status]++;
    return summary;
  }

  private botView(team: string, bot: BotRecord): Record<string, unknown> {
    const lastActive = Date.parse(bot.last_active_at);
    const stale =
      bot.status === "live" &&
      Number.isFinite(lastActive) &&
      this.nowMs() - lastActive > this.idleTtlMinutes * 60_000;
    return {
      ...bot,
      ...(stale ? { idle_stale: true } : {}),
    };
  }

  private botsList(team: string, teamFile: TeamFile | null): Array<Record<string, unknown>> {
    return Object.values(teamFile?.bots ?? {})
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((bot) => this.botView(team, bot));
  }

  private appendEventSafe(team: string, event: Omit<EventFile, "schema_version" | "id" | "ts_ms" | "ts" | "team">): void {
    try {
      this.store.appendEvent(team, event);
    } catch {
      // Diagnostic event failure must never fail the main operation.
    }
  }

  private writeStatusAlert(team: string, body: string): void {
    try {
      const tsMs = this.nowMs();
      const message: BotMessage = {
        schema_version: 1,
        id: `msg_${randomUUID()}`,
        ts_ms: tsMs,
        ts: nowIsoFromMs(tsMs),
        team,
        from_member: "coordinator",
        to_member: "coordinator",
        thread_id: `thr_${randomUUID()}`,
        task_id: null,
        reply_to: null,
        type: "status",
        body,
        artifacts: [],
        hop: 1,
        max_hops: 6,
        non_cascading: true,
      };
      this.store.writeImmutableMessage(team, message);
      this.appendEventSafe(team, {
        kind: "alert",
        actor: "coordinator",
        target: "coordinator",
        task_id: null,
        summary: { alert: body },
      });
    } catch {
      // best effort alert
    }
  }

  private async blockTasksAndAlert(
    team: string,
    botName: string,
    reason: string,
    options: { writeAlert?: boolean } = {},
  ): Promise<void> {
    const tasks = this.store
      .listTasks(team)
      .filter((task) => task.assignee === botName && task.status === "in_progress");
    const blockedIds: string[] = [];
    for (const task of tasks) {
      const ts = this.nowIso();
      let transitioned = false;
      this.store.updateTask(team, task.id, (current) => {
        // Re-verify inside lock so concurrent retry/reassignment is never overwritten.
        if (!current || current.assignee !== botName || current.status !== "in_progress") {
          return current as unknown as TaskFile;
        }
        transitioned = true;
        return {
          ...current,
          status: "blocked",
          notes: [
            ...current.notes,
            { ts, by: "coordinator", text: `Bot ${botName} crashed: ${reason}` },
          ],
          status_or_artifact_updated_at: ts,
          updated_at: ts,
        };
      });
      if (transitioned) blockedIds.push(task.id);
    }
    if (options.writeAlert !== false) {
      const suffix = blockedIds.length > 0 ? `; blocked tasks: ${blockedIds.join(", ")}` : "";
      this.writeStatusAlert(team, `[pi-bot] Bot ${botName} crashed: ${reason}${suffix}`);
    }
  }

  private async relabelLiveBotsSpace(team: string, spaceId: string): Promise<void> {
    const teamFile = this.store.readTeam(team);
    if (!teamFile) return;
    for (const bot of Object.values(teamFile.bots)) {
      if (bot.status !== "live" || !bot.terminal_id || !bot.managed) continue;
      try {
        await this.hc.label(bot.terminal_id, { "herdr.space": spaceId });
      } catch {
        // labelling is best-effort during re-attach
      }
    }
  }

  private async findTerminalForBotInLs(
    terminals: HcTerminalInfo[],
    team: string,
    bot: BotRecord,
  ): Promise<HcTerminalInfo | null> {
    const inspect = async (entry: HcTerminalInfo): Promise<HcTerminalInfo> => {
      if (entry.labels && typeof entry.labels === "object" && "pi_bot_instance" in entry.labels) {
        return entry;
      }
      const id = entry.address ?? entry.id;
      if (!id) return entry;
      try {
        const detail = await this.hc.get(id);
        return {
          ...entry,
          ...detail,
          labels: detail.labels ?? entry.labels,
          state: detail.state ?? entry.state,
        };
      } catch (err) {
        if (isTerminalGone(err)) {
          return { ...entry, state: "finished" };
        }
        throw err;
      }
    };

    if (bot.terminal_id) {
      const direct = terminals.find(
        (t) => t.address === bot.terminal_id || t.id === bot.terminal_id,
      );
      if (direct) return await inspect(direct);
    }
    if (!bot.instance_id) return null;
    for (const entry of terminals) {
      if (
        entry.labels &&
        entry.labels.pi_bot_instance === bot.instance_id &&
        (entry.labels.pi_bot_team === undefined || entry.labels.pi_bot_team === team)
      ) {
        return entry;
      }
      if (!entry.labels || !("pi_bot_instance" in entry.labels)) {
        const detail = await inspect(entry);
        if (
          detail.labels?.pi_bot_instance === bot.instance_id &&
          (detail.labels.pi_bot_team === undefined || detail.labels.pi_bot_team === team)
        ) {
          return detail;
        }
      }
    }
    return null;
  }

  private async reconcileBotsWithHc(team: string, skipNames: Set<string> = new Set()): Promise<void> {
    const teamFile = this.store.readTeam(team);
    if (!teamFile) return;
    const ls = await this.hc.ls();
    const terminals = ls.terminals ?? [];
    const dead: Array<{ name: string; reason: string; terminal_id: string | null }> = [];
    const cleanupConverged: Array<{
      name: string;
      terminal_id: string | null;
      instance_id: string | null;
      clearWorktreeFields: boolean;
    }> = [];

    for (const bot of Object.values(teamFile.bots)) {
      if (skipNames.has(bot.name)) continue;
      if (bot.status === "cleanup_pending") {
        if (!bot.terminal_id && !bot.instance_id) continue;
        const found = await this.findTerminalForBotInLs(terminals, team, bot);
        if (found && (typeof found.state !== "string" || found.state !== "finished")) {
          // Terminal is still live (or state unknown); keep occupying its slot/name.
          continue;
        }
        let clearWorktreeFields = true;
        if (bot.worktree_path) {
          let cleanup: WorktreeCleanupResult;
          try {
            cleanup = await cleanupWorktreeAuto(bot.worktree_path, bot.base_head ?? "", bot.worktree_identity);
          } catch (err) {
            cleanup = {
              removed: false,
              retained: true,
              cleanup_error: err instanceof Error ? err.message : String(err),
            };
          }
          clearWorktreeFields = cleanup.removed;
        }
        cleanupConverged.push({
          name: bot.name,
          terminal_id: bot.terminal_id,
          instance_id: bot.instance_id ?? null,
          clearWorktreeFields,
        });
        continue;
      }
      if (bot.status !== "live" && bot.status !== "starting") continue;
      if (bot.status === "starting" && !bot.terminal_id) {
        const createdAt = Date.parse(bot.created_at);
        if (Number.isFinite(createdAt) && this.nowMs() - createdAt < 30_000) continue;
      }
      const terminalId = bot.terminal_id;
      if (!terminalId) {
        dead.push({ name: bot.name, reason: "missing terminal_id", terminal_id: null });
        continue;
      }
      const found = terminals.find(
        (t) =>
          t.address === terminalId ||
          t.id === terminalId ||
          (typeof t.address === "string" && t.address === terminalId),
      );
      if (!found) {
        dead.push({
          name: bot.name,
          reason: "terminal not found in hc ls",
          terminal_id: terminalId,
        });
        continue;
      }
      if (typeof found.state === "string" && found.state !== "live") {
        dead.push({
          name: bot.name,
          reason: `terminal state is ${found.state}`,
          terminal_id: terminalId,
        });
        continue;
      }
      let labels = found.labels;
      if (!labels || typeof labels !== "object" || !("pi_bot_managed" in labels)) {
        try {
          const detail = await this.hc.get(found.address ?? terminalId);
          labels = detail.labels;
        } catch (err) {
          if (isTerminalGone(err)) {
            dead.push({
              name: bot.name,
              reason: "hc get missing terminal",
              terminal_id: terminalId,
            });
            continue;
          }
          throw err;
        }
      }
      if (!labels || labels.pi_bot_managed !== "true" || labels.pi_bot_team !== team) {
        dead.push({
          name: bot.name,
          reason: "managed ownership labels mismatch",
          terminal_id: terminalId,
        });
      }
    }

    if (dead.length === 0 && cleanupConverged.length === 0) return;
    const transitioned: Array<{ name: string; reason: string; terminal_id: string | null }> = [];
    this.store.updateTeam(team, (current) => {
      if (!current) return teamFile;
      const bots = { ...current.bots };
      for (const entry of dead) {
        const bot = bots[entry.name];
        if (!bot) continue;
        if (
          (bot.status !== "live" && bot.status !== "starting") ||
          bot.terminal_id !== entry.terminal_id
        ) {
          continue;
        }
        bots[entry.name] = { ...bot, status: "crashed" };
        transitioned.push(entry);
      }
      for (const entry of cleanupConverged) {
        const bot = bots[entry.name];
        if (!bot || bot.status !== "cleanup_pending") continue;
        if (
          (bot.terminal_id ?? null) !== entry.terminal_id ||
          (bot.instance_id ?? null) !== entry.instance_id
        ) {
          continue;
        }
        let next: BotRecord = { ...bot, status: "stopped" };
        if (entry.clearWorktreeFields) next = this.clearWorktreeFields(next);
        bots[entry.name] = next;
      }
      return { ...current, bots, updated_at: this.nowIso() };
    });
    for (const entry of transitioned) {
      await this.blockTasksAndAlert(team, entry.name, entry.reason);
    }
  }

  private async reconcileTeamState(
    team: string,
    options: { createIfMissing?: boolean; input?: BotManageInput; allowClosedReinit?: boolean } = {},
  ): Promise<{
    teamFile: TeamFile;
    gui: GuiSpaceState | null;
    crashedBots: string[];
  }> {
    const existingRaw = this.store.readTeam(team);
    if (!existingRaw && !options.createIfMissing) {
      throw new PiBotError(`Team not found: ${team}`, "not_found");
    }
    if (existingRaw && existingRaw.status === "closed" && !options.allowClosedReinit) {
      return { teamFile: existingRaw, gui: null, crashedBots: [] };
    }
    if (existingRaw && existingRaw.status === "closing") {
      return { teamFile: existingRaw, gui: null, crashedBots: [] };
    }
    this.store.ensureLayout(team);
    const { coreId, terminalId } = await this.discoverCoreAndTerminal();
    const existing = existingRaw && existingRaw.status === "active" ? existingRaw : null;
    const cwd = path.resolve(
      options.input?.cwd ??
        existing?.cwd ??
        (this.identity?.team === team ? this.cwd : this.cwd),
    );
    const gui = await this.resolveGuiSpace(team, cwd, existing);
    let guiChanged = gui?.changed === true;

    let crashedBots: string[] = [];
    const existingActive = existing;
    const updated = this.store.updateTeam(team, (current) => {
      const ts = this.nowIso();
      if (current && current.status === "active") {
        const bots: Record<string, BotRecord> = { ...current.bots };
        crashedBots = [];
        if (current.core_id !== coreId) {
          for (const bot of Object.values(bots)) {
            if (bot.status === "live" || bot.status === "starting") {
              crashedBots.push(bot.name);
              bots[bot.name] = { ...bot, status: "crashed" };
            }
          }
        }
        return {
          ...current,
          team_epoch: current.team_epoch ?? 1,
          coordinator_terminal_id: terminalId,
          core_id: coreId,
          managed: current.managed !== false,
          cwd: current.cwd || cwd,
          space_id: gui?.changed ? gui.space_id : current.space_id ?? gui?.space_id ?? null,
          control_tab_id: gui?.changed ? gui.control_tab_id : current.control_tab_id ?? gui?.control_tab_id ?? null,
          control_terminal_id: gui?.changed
            ? gui.control_terminal_id
            : current.control_terminal_id ?? gui?.control_terminal_id ?? null,
          bots,
          pair_guard_reset_at: current.pair_guard_reset_at ?? {},
          updated_at: ts,
        };
      }
      return {
        schema_version: 1,
        team,
        status: "active",
        team_epoch: current && current.status === "closed" ? (current.team_epoch ?? 1) + 1 : 1,
        core_id: coreId,
        coordinator_terminal_id: terminalId,
        space_id: gui?.space_id ?? null,
        control_tab_id: gui?.control_tab_id ?? null,
        control_terminal_id: gui?.control_terminal_id ?? null,
        managed: true,
        cwd,
        bots: (() => {
          const preserved: Record<string, BotRecord> = {};
          if (current && current.status === "closed") {
            for (const [botName, bot] of Object.entries(current.bots ?? {})) {
              if (
                (bot.status === "stopped" || bot.status === "crashed") &&
                bot.worktree_path !== null
              ) {
                preserved[botName] = { ...bot };
              }
            }
          }
          return preserved;
        })(),
        pair_guard_reset_at: {},
        created_at: ts,
        updated_at: ts,
      };
    });

    const session = {
      schema_version: 1 as const,
      coordinator_terminal_id: terminalId,
      active_team: team,
      updated_at: this.nowIso(),
    };
    this.store.writeSession(session);

    for (const botName of crashedBots) {
      await this.blockTasksAndAlert(team, botName, "herdr-core restarted (core_id changed)");
    }
    if (crashedBots.length > 0) {
      const crashedSet = new Set(crashedBots);
      await this.reconcileBotsWithHc(team, crashedSet);
    } else {
      await this.reconcileBotsWithHc(team);
    }
    if (guiChanged && gui?.space_id) {
      await this.relabelLiveBotsSpace(team, gui.space_id);
    }
    const finalTeam = this.store.readTeam(team) ?? updated;
    if (this.identity?.kind === "coordinator") {
      this.identity.team = team;
    }
    this.lastTeam = team;
    return { teamFile: finalTeam, gui, crashedBots };
  }

  async initTeam(input: BotManageInput = { action: "init_team" }): Promise<BotManageResult> {
    await this.requireCoordinator("init_team");
    const team = await this.resolveTeam(input.team, { forInit: true });
    const existingForInit = this.store.readTeam(team);
    if (existingForInit?.status === "closing") {
      throw new PiBotError(`Team ${team} is closing`, "invalid_input");
    }
    const { teamFile, gui } = await this.reconcileTeamState(team, {
      createIfMissing: true,
      input,
      allowClosedReinit: true,
    });
    this.appendEventSafe(team, {
      kind: "team",
      actor: "coordinator",
      target: team,
      task_id: null,
      summary: { action: "init_team", gui_mode: gui?.mode, space_id: gui?.space_id },
    });
    return {
      ok: true,
      action: "init_team",
      team,
      gui_mode: gui?.mode ?? (teamFile.space_id ? "herdr_app" : "headless"),
      ...(gui?.skipped_reason ? { gui_skipped_reason: gui.skipped_reason } : {}),
      space_id: teamFile.space_id,
      bots: this.botsList(team, teamFile),
      tasks_summary: this.tasksSummary(team),
      message: `Team ${team} ready`,
    };
  }

  private assertEditableCwd(cwd: string): void {
    const agentDir = this.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
    if (isInsideOrEqual(agentDir, cwd)) {
      throw new PiBotError(`Edit worker cwd cannot be inside agentDir: ${cwd}`, "permission_denied");
    }
    if (isInsideOrEqual(this.store.root, cwd)) {
      throw new PiBotError(`Edit worker cwd cannot be inside PI_BOT_ROOT: ${cwd}`, "permission_denied");
    }
  }

  private async findTerminalByInstanceId(instanceId: string): Promise<string | null> {
    const ls = await this.hc.ls();
    const terminals = ls.terminals ?? [];
    for (const entry of terminals) {
      const id = entry.address ?? entry.id ?? null;
      let labels = entry.labels;
      if (
        !labels ||
        typeof labels !== "object" ||
        !("pi_bot_instance" in labels)
      ) {
        if (!id) continue;
        try {
          const detail = await this.hc.get(id);
          labels = detail.labels;
        } catch (err) {
          if (isTerminalGone(err)) {
            continue;
          }
          throw err;
        }
      }
      if (labels && labels.pi_bot_instance === instanceId) return id;
    }
    return null;
  }

  async startBot(input: BotManageInput, expected?: BotConfirmation): Promise<BotManageResult> {
    const caller = await this.requireSpawnPrivilege("bot_manage[start]");
    if (input.remove_worktree) {
      throw new PiBotError("remove_worktree is only allowed with stop for a single bot", "invalid_input");
    }
    const team = await this.resolveTeam(input.team);
    const name = validateBotName(input.name);
    const profile = input.profile !== undefined ? this.store.loadProfile(input.profile) : null;
    if (
      caller.kind !== "coordinator" &&
      (input.can_spawn === true || profile?.can_spawn === true)
    ) {
      throw new PiBotError("Only Coordinator may grant can_spawn=true", "permission_denied");
    }
    const mode: BotMode = input.mode ?? profile?.mode ?? "edit";
    if (mode !== "readonly" && mode !== "edit") {
      throw new PiBotError(`Invalid mode: ${String(mode)}`, "invalid_input");
    }
    const callerRecord =
      caller.kind === "worker"
        ? await this.assertActiveWorkerIdentity(team, { requireSpawn: true })
        : null;
    if (caller.kind === "worker" && callerRecord?.mode === "readonly" && mode === "edit") {
      throw new PiBotError(
        "Readonly worker cannot start an edit-mode child bot",
        "permission_denied",
      );
    }
    const hcName = `bot-${team}-${name}`;
    if (hcName.length > 32) {
      throw new PiBotError(`hc bot name exceeds 32 chars: ${hcName}`, "invalid_input");
    }
    const { coreId } = await this.discoverCoreAndTerminal();
    const currentTeam = this.store.readTeam(team);
    if (!currentTeam || currentTeam.status !== "active") {
      throw new PiBotError(`Team ${team} is not active; run init_team first`, "invalid_input");
    }
    if (currentTeam.core_id !== coreId) {
      throw new PiBotError(
        `Team ${team} core_id ${currentTeam.core_id} does not match live core ${coreId}; reconcile the team first`,
        "invalid_input",
      );
    }
    if (caller.kind === "coordinator") {
      caller.team = team;
      this.lastTeam = team;
    }
    const isolation = input.isolation ?? profile?.isolation ?? "none";
    if (isolation !== "none" && isolation !== "worktree") {
      throw new PiBotError(`Invalid isolation: ${String(isolation)}`, "invalid_input");
    }
    const canonicalCwd = canonicalNativePath(input.cwd ?? this.cwd);
    if (mode === "edit") {
      this.assertEditableCwd(canonicalCwd);
      const worktreeBase = process.env[PI_BOT_WORKTREE_ENV]?.trim();
      if (isolation === "worktree" && worktreeBase) this.assertEditableCwd(worktreeBase);
    }
    const requestedRepoRoot = resolveWorktreeRoot(canonicalCwd) ?? null;
    const role = input.role ?? profile?.role ?? name;
    const model = input.model ?? profile?.model ?? null;
    const thinking = input.thinking ?? profile?.thinking ?? null;
    const canSpawn =
      caller.kind === "coordinator" ? input.can_spawn ?? profile?.can_spawn ?? false : false;
    const profileName = input.profile ?? null;
    const now = this.nowIso();
    const instanceId = `bot_${randomUUID()}`;
    const placeholder: BotRecord = {
      name,
      hc_name: hcName,
      terminal_id: null,
      core_id: coreId,
      role,
      mode,
      profile: profileName,
      model,
      thinking,
      can_spawn: canSpawn,
      isolation,
      cwd: canonicalCwd,
      worktree_path: null,
      child_cwd: isolation === "worktree" ? null : canonicalCwd,
      base_head: null,
      repo_root: requestedRepoRoot,
      managed: true,
      status: "starting",
      instance_id: instanceId,
      current_task_id: null,
      last_active_at: now,
      created_at: now,
    };
    let launchEpoch = currentTeam.team_epoch ?? 1;

    const teamFileReserved = this.store.updateTeam(team, (current) => {
      if (!current || current.status !== "active") {
        throw new PiBotError(`Team ${team} is not active`, "invalid_input");
      }
      if (expected) assertSameBot(current, name, expected);
      launchEpoch = current.team_epoch ?? 1;
      if (this.closingTeams.has(team)) {
        throw new PiBotError(`Team ${team} is closing`, "invalid_input");
      }
      const bots = { ...current.bots };
      const existing = bots[name];
      if (
        existing &&
        (existing.status === "live" ||
          existing.status === "starting" ||
          existing.status === "cleanup_pending")
      ) {
        throw new PiBotError(`Bot ${name} is already ${existing.status}`, "invalid_input");
      }
      const activeBots = Object.values(bots).filter(
        (b) => b.status === "live" || b.status === "starting" || b.status === "cleanup_pending",
      );
      if (activeBots.length >= ACTIVE_BOT_LIMIT) {
        throw new PiBotError(
          `Team ${team} already has ${ACTIVE_BOT_LIMIT} active bots`,
          "invalid_input",
        );
      }
      if (mode === "edit" && isolation === "none") {
        for (const bot of activeBots) {
          if (bot.mode !== "edit" || bot.isolation !== "none") continue;
          if (workScopesOverlap(canonicalCwd, bot.cwd)) {
            throw new PiBotError(
              `Another edit-mode Bot (${bot.name}) already occupies this repository/path without worktree isolation`,
              "invalid_input",
            );
          }
        }
      }
      bots[name] = placeholder;
      return {
        ...current,
        team_epoch: current.team_epoch ?? 1,
        bots,
        updated_at: now,
      };
    });

    let createdWorktree: CreatedWorktree | null = null;
    let runResult: { terminal_id: string };
    let hcRunInvoked = false;

    const rollbackBeforeLaunch = async (): Promise<void> => {
      let worktreeRemovalFailed = false;
      if (createdWorktree) {
        try {
          const cleanup = await removeWorktreeExplicit(
            createdWorktree.worktree_path,
            createdWorktree.repo_root,
            createdWorktree.worktree_identity,
          );
          worktreeRemovalFailed = !cleanup.removed;
        } catch {
          worktreeRemovalFailed = true;
        }
      }
      this.store.updateTeam(team, (current) => {
        if (!current) return current as unknown as TeamFile;
        const bots = { ...current.bots };
        const bot = bots[name];
        if (bot) {
          if (worktreeRemovalFailed && createdWorktree) {
            bots[name] = {
              ...bot,
              status: "crashed",
              instance_id: bot.instance_id ?? instanceId,
              worktree_path: bot.worktree_path ?? createdWorktree.worktree_path,
              child_cwd: bot.child_cwd ?? createdWorktree.child_cwd,
              worktree_identity: bot.worktree_identity ?? createdWorktree.worktree_identity,
              base_head: bot.base_head ?? createdWorktree.base_head,
              repo_root: bot.repo_root ?? createdWorktree.repo_root,
              isolation: "worktree",
            };
          } else if (bot.status === "starting" && bot.terminal_id === null) {
            delete bots[name];
          }
        }
        return { ...current, bots, updated_at: this.nowIso() };
      });
    };

    const persistPostLaunchBot = async (
      status: "cleanup_pending" | "stopped",
      options: {
        terminalId?: string | null;
        clearWorktreeFields?: boolean;
        removePlaceholder?: boolean;
      } = {},
    ): Promise<void> => {
      this.store.updateTeam(team, (current) => {
        if (!current) return current as unknown as TeamFile;
        const bots = { ...current.bots };
        const bot = bots[name];
        if (options.removePlaceholder) {
          if (
            bot &&
            (bot.status === "starting" ||
              bot.status === "cleanup_pending" ||
              bot.status === "stopped") &&
            (bot.instance_id === instanceId || bot.created_at === now)
          ) {
            delete bots[name];
          }
          return { ...current, bots, updated_at: this.nowIso() };
        }
        if (!bot) return current;
        if (
          bot.instance_id &&
          bot.instance_id !== instanceId &&
          bot.created_at !== now
        ) {
          return current;
        }
        let next: BotRecord = {
          ...bot,
          status,
          instance_id: bot.instance_id ?? instanceId,
          ...(options.terminalId !== undefined ? { terminal_id: options.terminalId } : {}),
          worktree_path: bot.worktree_path ?? createdWorktree?.worktree_path ?? null,
          child_cwd: bot.child_cwd ?? createdWorktree?.child_cwd ?? null,
          worktree_identity: bot.worktree_identity ?? createdWorktree?.worktree_identity,
          base_head: bot.base_head ?? createdWorktree?.base_head ?? null,
          repo_root: bot.repo_root ?? createdWorktree?.repo_root ?? null,
          ...(createdWorktree || bot.worktree_path ? { isolation: "worktree" as const } : {}),
        };
        if (options.clearWorktreeFields) next = this.clearWorktreeFields(next);
        bots[name] = next;
        return { ...current, bots, updated_at: this.nowIso() };
      });
    };

    const cleanupAfterConfirmedStop = async (): Promise<void> => {
      const currentBot = this.store.readTeam(team)?.bots?.[name];
      const worktreePath = createdWorktree?.worktree_path ?? currentBot?.worktree_path ?? null;
      if (worktreePath) {
        let cleanup: WorktreeCleanupResult;
        try {
          cleanup = await cleanupWorktreeAuto(
            worktreePath,
            createdWorktree?.base_head ?? currentBot?.base_head ?? "",
            createdWorktree?.worktree_identity ?? currentBot?.worktree_identity,
          );
        } catch (cleanupErr) {
          cleanup = {
            removed: false,
            retained: true,
            cleanup_error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          };
        }
        if (cleanup.removed) {
          await persistPostLaunchBot("stopped", { removePlaceholder: true });
        } else {
          await persistPostLaunchBot("stopped");
        }
      } else {
        await persistPostLaunchBot("stopped", { removePlaceholder: true });
      }
    };

    const handleUnknownLaunch = async (): Promise<void> => {
      let probeError = false;
      let foundId: string | null = null;
      try {
        foundId = await this.findTerminalByInstanceId(instanceId);
      } catch {
        probeError = true;
      }
      if (probeError) {
        await persistPostLaunchBot("cleanup_pending", { terminalId: foundId });
        return;
      }
      if (foundId) {
        let killed = false;
        try {
          await this.killAndRemoveTerminal(foundId);
          killed = true;
        } catch {
          killed = false;
        }
        if (!killed) {
          await persistPostLaunchBot("cleanup_pending", { terminalId: foundId });
          return;
        }
      }
      await cleanupAfterConfirmedStop();
    };

    try {
      if (isolation === "worktree") {
        createdWorktree = await createWorktree({ cwd: canonicalCwd, envVar: PI_BOT_WORKTREE_ENV });
        const wt = createdWorktree;
        if (mode === "edit") this.assertEditableCwd(wt.child_cwd);
        this.store.updateTeam(team, (current) => {
          if (!current) throw new PiBotError(`Team ${team} disappeared`, "not_found");
          const bots = { ...current.bots };
          const existing = bots[name] ?? placeholder;
          bots[name] = {
            ...existing,
            cwd: canonicalCwd,
            worktree_path: wt.worktree_path,
            child_cwd: wt.child_cwd,
            worktree_identity: wt.worktree_identity,
            base_head: wt.base_head,
            repo_root: wt.repo_root,
            isolation: "worktree",
          };
          return { ...current, bots, updated_at: this.nowIso() };
        });
      }
      try {
        fs.mkdirSync(this.store.mailboxDir(team, name), { recursive: true });
      } catch {
        // mailbox creation best-effort; sendMessage will create on demand
      }

      const labels: Record<string, string> = {
        pi_bot_managed: "true",
        pi_bot_team: team,
        pi_bot_name: name,
        pi_bot_role: roleSlug(role),
        pi_bot_mode: mode,
        pi_bot_instance: instanceId,
      };
      const resolvedStoreRoot = path.resolve(this.store.root);
      if (comparablePath(resolvedStoreRoot) !== comparablePath(defaultBotRoot())) {
        labels.pi_bot_root = resolvedStoreRoot;
      }
      if (teamFileReserved.space_id) labels["herdr.space"] = teamFileReserved.space_id;

      hcRunInvoked = true;
      runResult = await this.hc.run({
        name: hcName,
        cwd: createdWorktree?.child_cwd ?? canonicalCwd,
        labels,
        ...(mode === "readonly"
          ? { piArgs: ["--exclude-tools", KNOWN_MUTATING_TOOLS.join(",")] }
          : {}),
        model,
        thinking,
      });
    } catch (err) {
      if (hcRunInvoked) {
        try {
          await handleUnknownLaunch();
        } catch {
          try {
            await persistPostLaunchBot("cleanup_pending", { terminalId: null });
          } catch {
            // Preserve the original launch error below.
          }
        }
      } else {
        await rollbackBeforeLaunch();
      }
      this.appendEventSafe(team, {
        kind: "bot",
        actor: caller.member,
        target: name,
        task_id: null,
        summary: { action: "start_failed", error: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }

    try {
      const liveAt = this.nowIso();
      const updated = this.store.updateTeam(team, (current) => {
        if (
          !current ||
          current.status !== "active" ||
          (current.team_epoch ?? 1) !== launchEpoch
        ) {
          throw new PiBotError("Team closed or bot placeholder superseded during start", "invalid_input");
        }
        const existing = current.bots[name];
        if (
          !existing ||
          existing.status !== "starting" ||
          existing.instance_id !== instanceId ||
          existing.terminal_id !== null
        ) {
          throw new PiBotError("Team closed or bot placeholder superseded during start", "invalid_input");
        }
        const bots = { ...current.bots };
        bots[name] = {
          ...existing,
          terminal_id: runResult.terminal_id,
          status: "live",
          last_active_at: liveAt,
        };
        return { ...current, bots, updated_at: liveAt };
      });
      this.appendEventSafe(team, {
        kind: "bot",
        actor: caller.member,
        target: name,
        task_id: null,
        summary: {
          action: "start",
          terminal_id: runResult.terminal_id,
          hc_name: hcName,
          instance_id: instanceId,
        },
      });
      return {
        ok: true,
        action: "start",
        team,
        bot: this.botView(team, updated.bots[name]),
        bots: this.botsList(team, updated),
        tasks_summary: this.tasksSummary(team),
      };
    } catch (err) {
      let killed = false;
      try {
        await this.killAndRemoveTerminal(runResult.terminal_id);
        killed = true;
      } catch {
        killed = false;
      }
      if (!killed) {
        await persistPostLaunchBot("cleanup_pending", {
          terminalId: runResult.terminal_id,
        });
      } else {
        await cleanupAfterConfirmedStop();
      }
      throw err;
    }
  }

  private async verifyBotOwnership(
    team: string,
    teamFile: TeamFile,
    bot: BotRecord,
  ): Promise<{ ok: true; info: HcTerminalInfo } | { ok: false; reason: string }> {
    const gate = await this.hc.assertGate();
    const liveCoreId = gate.core.id;
    if (
      !teamFile.managed ||
      !bot.managed ||
      bot.core_id !== teamFile.core_id ||
      bot.core_id !== liveCoreId
    ) {
      throw new PiBotError(
        `Ownership check failed for bot ${bot.name}: managed/core_id mismatch`,
        "permission_denied",
      );
    }
    if (!bot.terminal_id) {
      return { ok: false, reason: "missing terminal_id" };
    }
    let info: HcTerminalInfo;
    try {
      info = await this.hc.get(bot.terminal_id);
    } catch (err) {
      if (isTerminalGone(err)) {
        return { ok: false, reason: err.code };
      }
      throw err;
    }
    const labels = info.labels;
    if (
      !labels ||
      labels.pi_bot_managed !== "true" ||
      labels.pi_bot_team !== team ||
      labels.pi_bot_name !== bot.name
    ) {
      throw new PiBotError(
        `Ownership check failed for bot ${bot.name}: terminal labels do not match`,
        "permission_denied",
      );
    }
    return { ok: true, info };
  }

  async killAndRemoveTerminal(terminalId: string): Promise<void> {
    if (!terminalId) return;
    try {
      await this.hc.kill(terminalId);
    } catch (err) {
      if (!isTerminalGone(err)) throw err;
    }
    const deadline = Date.now() + this.killWaitTimeoutMs;
    let finishedOrMissing = false;
    for (;;) {
      try {
        const info = await this.hc.get(terminalId);
        const state = typeof info.state === "string" ? info.state : "";
        if (state === "finished") finishedOrMissing = true;
      } catch (err) {
        if (isTerminalGone(err)) {
          finishedOrMissing = true;
        } else {
          throw err;
        }
      }
      if (finishedOrMissing) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delayMs(Math.max(1, Math.min(this.killPollIntervalMs, remaining)));
    }
    if (!finishedOrMissing) {
      throw new PiBotError(`Timed out waiting for terminal ${terminalId} to finish`, "timeout");
    }
    try {
      await this.hc.rm(terminalId);
    } catch (err) {
      if (isTerminalGone(err)) return;
      throw err;
    }
  }

  private assertRecordOwnership(
    teamFile: TeamFile,
    bot: BotRecord,
    allowHistoricalCore: boolean = false,
  ): void {
    if (
      !teamFile.managed ||
      !bot.managed ||
      (!allowHistoricalCore && bot.core_id !== teamFile.core_id)
    ) {
      throw new PiBotError(
        `Ownership check failed for bot ${bot.name}: managed/core_id mismatch`,
        "permission_denied",
      );
    }
  }

  private clearWorktreeFields(bot: BotRecord): BotRecord {
    return {
      ...bot,
      worktree_path: null,
      worktree_identity: undefined,
      child_cwd: null,
      base_head: null,
      repo_root: null,
    };
  }

  private retainedWorktreeEntry(
    name: string,
    worktreePath: string,
    cleanup: WorktreeCleanupResult,
  ): NonNullable<BotManageResult["retained_worktrees"]>[number] {
    return {
      bot: name,
      worktree_path: worktreePath,
      dirty: cleanup.info?.dirty ?? true,
      diff_stat: redactMultiline(cleanup.info?.diff_stat ?? ""),
      ...(cleanup.cleanup_error ? { cleanup_error: redact(cleanup.cleanup_error) } : {}),
    };
  }

  private async stopSingleBot(
    team: string,
    name: string,
    options: { removeWorktree?: boolean; actor?: string; expected?: BotConfirmation } = {},
  ): Promise<{
    bot: BotRecord;
    retained_worktrees: NonNullable<BotManageResult["retained_worktrees"]>;
  }> {
    const removeRequested = options.removeWorktree === true;
    validateBotName(name);
    const teamFile = this.store.readTeam(team);
    if (!teamFile) {
      throw new PiBotError(`Team ${team} is not active`, "invalid_input");
    }
    const bot = teamFile.bots[name];
    if (!bot) throw new PiBotError(`Bot not found: ${name}`, "not_found");
    if (options.expected && teamFile.status !== "active") throw new PiBotError("Team no longer active", "status_mismatch");
    const expected = options.expected ?? {
      team, epoch: teamFile.team_epoch ?? 1, instance: bot.instance_id ?? null, terminal: bot.terminal_id ?? null,
    };
    assertSameBot(teamFile, name, expected);
    const closedCleanupAllowed =
      teamFile.status === "closed" &&
      removeRequested &&
      (bot.status === "stopped" || bot.status === "crashed");
    const closingAllowed = teamFile.status === "closing";
    if (teamFile.status !== "active" && !closingAllowed && !closedCleanupAllowed) {
      throw new PiBotError(`Team ${team} is not active`, "invalid_input");
    }
    const retained: NonNullable<BotManageResult["retained_worktrees"]> = [];

    if (bot.status === "stopped" || bot.status === "crashed") {
      let clearFields = false;
      if (removeRequested) {
        this.assertRecordOwnership(teamFile, bot, true);
        if (bot.worktree_path) {
          let cleanup: WorktreeCleanupResult;
          try {
            cleanup = await removeWorktreeExplicit(bot.worktree_path, bot.repo_root ?? undefined, bot.worktree_identity);
          } catch (err) {
            cleanup = {
              removed: false,
              retained: true,
              cleanup_error: err instanceof Error ? err.message : String(err),
            };
          }
          if (cleanup.removed) {
            clearFields = true;
          } else {
            retained.push(this.retainedWorktreeEntry(name, bot.worktree_path, cleanup));
          }
        }
      }
      const updated = this.store.updateTeam(team, (current) => {
        assertSameBot(current, name, expected);
        const bots = { ...current.bots };
        if (bots[name]) {
          let next: BotRecord = { ...bots[name], status: "stopped" };
          if (clearFields) next = this.clearWorktreeFields(next);
          bots[name] = next;
        }
        return { ...current, bots, updated_at: this.nowIso() };
      });
      return { bot: updated.bots[name] ?? bot, retained_worktrees: retained };
    }

    const markCleanupPending = (terminalId: string | null): void => {
      this.store.updateTeam(team, (current) => {
        assertSameBot(current, name, expected);
        const bots = { ...current.bots };
        const existing = bots[name];
        if (!existing) return current;
        bots[name] = {
          ...existing,
          status: "cleanup_pending",
          instance_id: existing.instance_id ?? bot.instance_id ?? null,
          terminal_id: terminalId ?? existing.terminal_id ?? null,
          worktree_path: existing.worktree_path ?? bot.worktree_path ?? null,
          child_cwd: existing.child_cwd ?? bot.child_cwd ?? null,
          base_head: existing.base_head ?? bot.base_head ?? null,
          repo_root: existing.repo_root ?? bot.repo_root ?? null,
          ...(existing.isolation === "worktree" || existing.worktree_path
            ? { isolation: "worktree" as const }
            : {}),
        };
        return { ...current, bots, updated_at: this.nowIso() };
      });
    };

    // live | starting | cleanup_pending: locate terminal by terminal_id or pi_bot_instance.
    let candidateId: string | null = bot.terminal_id;
    if (!candidateId && bot.instance_id) {
      try {
        candidateId = await this.findTerminalByInstanceId(bot.instance_id);
      } catch (err) {
        markCleanupPending(null);
        throw isPiBotError(err)
          ? err
          : new PiBotError(
              `Failed to locate terminal for bot ${name}: ${err instanceof Error ? err.message : String(err)}`,
              "hc_error",
            );
      }
    }

    let ownershipOk = false;
    if (candidateId) {
      if (!teamFile.managed || !bot.managed || bot.core_id !== teamFile.core_id) {
        throw new PiBotError(
          `Ownership check failed for bot ${name}: managed/core_id mismatch`,
          "permission_denied",
        );
      }
      const gate = await this.hc.assertGate();
      if (bot.core_id !== gate.core.id) {
        throw new PiBotError(
          `Ownership check failed for bot ${name}: live core_id mismatch`,
          "permission_denied",
        );
      }
      let info: HcTerminalInfo | null = null;
      try {
        info = await this.hc.get(candidateId);
      } catch (err) {
        if (!isTerminalGone(err)) {
          markCleanupPending(candidateId);
          throw err;
        }
      }
      if (info) {
        const labels = info.labels;
        if (
          !labels ||
          labels.pi_bot_managed !== "true" ||
          labels.pi_bot_team !== team ||
          labels.pi_bot_name !== name
        ) {
          throw new PiBotError(
            `Ownership check failed for bot ${name}: terminal labels do not match`,
            "permission_denied",
          );
        }
        if (
          (labels.pi_bot_instance ?? null) !== (bot.instance_id ?? null)
        ) {
          throw new PiBotError(
            `Ownership check failed for bot ${name}: terminal instance mismatch`,
            "permission_denied",
          );
        }
        ownershipOk = true;
      }
      if (ownershipOk) {
        assertSameBot(this.store.readTeam(team), name, expected);
        try {
          await this.killAndRemoveTerminal(candidateId);
        } catch (err) {
          markCleanupPending(candidateId);
          throw err;
        }
      }
    }

    let clearFields = false;
    if (bot.worktree_path) {
      const worktreePath = bot.worktree_path;
      let cleanup: WorktreeCleanupResult;
      try {
        cleanup = removeRequested
          ? await removeWorktreeExplicit(worktreePath, bot.repo_root ?? undefined, bot.worktree_identity)
          : await cleanupWorktreeAuto(worktreePath, bot.base_head ?? "", bot.worktree_identity);
      } catch (err) {
        cleanup = {
          removed: false,
          retained: true,
          cleanup_error: err instanceof Error ? err.message : String(err),
        };
      }
      if (cleanup.removed) {
        clearFields = true;
      } else {
        retained.push(this.retainedWorktreeEntry(name, worktreePath, cleanup));
      }
    }

    const stoppedAt = this.nowIso();
    const updated = this.store.updateTeam(team, (current) => {
      assertSameBot(current, name, expected);
      const bots = { ...current.bots };
      if (bots[name]) {
        let next: BotRecord = {
          ...bots[name],
          status: "stopped",
          instance_id: bots[name].instance_id ?? bot.instance_id ?? null,
        };
        if (clearFields) next = this.clearWorktreeFields(next);
        bots[name] = next;
      }
      return { ...current, bots, updated_at: stoppedAt };
    });
    this.appendEventSafe(team, {
      kind: "bot",
      actor: options.actor ?? "coordinator",
      target: name,
      task_id: null,
      summary: {
        action: "stop",
        terminal_id: candidateId ?? bot.terminal_id,
        ownership: ownershipOk,
        retained_worktrees: retained.length,
      },
    });
    return { bot: updated.bots[name] ?? bot, retained_worktrees: retained };
  }

  async stopBot(input: BotManageInput, expected?: BotConfirmation): Promise<BotManageResult> {
    const caller = await this.requireSpawnPrivilege("bot_manage[stop]");
    if (input.remove_worktree === true && (!input.name || input.name === "all")) {
      throw new PiBotError(
        "remove_worktree is only allowed with stop for a single named bot",
        "invalid_input",
      );
    }
    await this.hc.assertGate();
    const team = await this.resolveTeam(input.team);
    if (caller.kind === "worker") {
      await this.assertActiveWorkerIdentity(team, { requireSpawn: true });
    }
    if (!input.name) throw new PiBotError("stop requires name or 'all'", "invalid_input");
    this.lastTeam = team;
    if (caller.kind === "coordinator") caller.team = team;
    const stopped: Record<string, unknown>[] = [];
    const retained: NonNullable<BotManageResult["retained_worktrees"]> = [];
    if (input.name === "all") {
      const teamFile = this.store.readTeam(team);
      if (!teamFile) throw new PiBotError(`Team not found: ${team}`, "not_found");
      for (const bot of Object.values(teamFile.bots)) {
        if (
          bot.status === "live" ||
          bot.status === "starting" ||
          bot.status === "cleanup_pending"
        ) {
          const outcome = await this.stopSingleBot(team, bot.name, {
            removeWorktree: false,
            actor: caller.member,
          });
          stopped.push(this.botView(team, outcome.bot));
          retained.push(...outcome.retained_worktrees);
        }
      }
      return {
        ok: true,
        action: "stop",
        team,
        bots: stopped,
        retained_worktrees: retained,
        ...(stopped.length === 1 ? { bot: stopped[0] } : {}),
      };
    }
    const outcome = await this.stopSingleBot(team, input.name, {
      removeWorktree: input.remove_worktree,
      expected,
      actor: caller.member,
    });
    return {
      ok: true,
      action: "stop",
      team,
      bot: this.botView(team, outcome.bot),
      retained_worktrees: outcome.retained_worktrees,
    };
  }

  private async ensureDashboardSpace(
    team: string,
    teamFile: TeamFile,
  ): Promise<
    | { ok: true; teamFile: TeamFile; created: boolean }
    | { ok: false; result: BotManageResult }
  > {
    const fail = (detail?: string) => ({
      ok: false as const,
      result: {
        ok: false,
        action: "open_dashboard" as const,
        team,
        available: false,
        reason: "herdr_app_unavailable",
        ...(detail ? { message: detail } : {}),
      },
    });
    try {
      const availability = await this.herdrApp.checkAvailability();
      if (!availability.available) {
        return fail(String(availability.detail ?? availability.reason ?? "herdr_app_unavailable"));
      }
      const status = await this.herdrApp.status();
      if (!status.available) {
        return fail(String(status.detail ?? status.reason ?? "herdr_app_unavailable"));
      }
      let spaceMatch: Record<string, unknown> | null = null;
      if (teamFile.space_id) {
        const ls = await this.herdrApp.ls();
        if (!ls.available) {
          return fail(String(ls.detail ?? ls.reason ?? "herdr_app_unavailable"));
        }
        spaceMatch =
          (ls.spaces.find(
            (space) => extractId(space) === teamFile.space_id || space.id === teamFile.space_id,
          ) as Record<string, unknown> | undefined) ?? null;
      }
      const alive = spaceMatch !== null;
      let currentTeam = teamFile;
      let created = false;
      if (!alive) {
        const res = await this.herdrApp.spaceNew({
          name: `bot:${team}`,
          folder: teamFile.cwd,
          tab: "control",
          argv: this.dashboardArgv(team),
          focus: false,
        });
        if (!res.available || res.ok === false) {
          return fail(String(res.detail ?? res.reason ?? "herdr_app_unavailable"));
        }
        const spaceId = extractId(res.space) ?? extractId(res.space_id);
        const tabId = extractId(res.tab) ?? extractId(res.tab_id) ?? null;
        const terminalId = extractId(res.terminal) ?? extractId(res.terminal_id) ?? null;
        if (!spaceId) return fail("herdr_app_unavailable");
        const ts = this.nowIso();
        currentTeam = this.store.updateTeam(team, (current) => {
          if (!current) return teamFile;
          return {
            ...current,
            space_id: spaceId,
            control_tab_id: tabId,
            control_terminal_id: terminalId,
            managed: true,
            updated_at: ts,
          };
        });
        await this.labelControlTerminal(terminalId, team);
        await this.relabelLiveBotsSpace(team, spaceId);
        created = true;
      }

      const createControlTab = async (): Promise<
        | { ok: true; teamFile: TeamFile }
        | { ok: false; result: BotManageResult }
      > => {
        const spaceId = currentTeam.space_id;
        if (!spaceId) return fail("herdr_app_unavailable");
        const tabRes = await this.herdrApp.tabNew({
          space: spaceId,
          name: "control",
          folder: currentTeam.cwd,
          argv: this.dashboardArgv(team),
          focus: false,
        });
        if (!tabRes.available || tabRes.ok === false) {
          return fail(String(tabRes.detail ?? tabRes.reason ?? "herdr_app_unavailable"));
        }
        const newTabId = extractId(tabRes.tab) ?? extractId(tabRes.tab_id) ?? null;
        const newTerminalId =
          extractId(tabRes.terminal) ?? extractId(tabRes.terminal_id) ?? null;
        if (!newTabId) return fail("herdr_app_unavailable");
        const ts = this.nowIso();
        currentTeam = this.store.updateTeam(team, (current) => {
          if (!current) return teamFile;
          return {
            ...current,
            space_id: spaceId,
            control_tab_id: newTabId,
            control_terminal_id: newTerminalId,
            updated_at: ts,
          };
        });
        await this.labelControlTerminal(newTerminalId, team);
        try {
          const selectResult = await this.herdrApp.tabSelect(newTabId);
          if (selectResult.available === false || selectResult.ok === false) {
            return fail(String(selectResult.detail ?? selectResult.reason ?? "herdr_app_unavailable"));
          }
        } catch (err) {
          if (isPiBotError(err) && err.code === "invalid_input") throw err;
          return fail(err instanceof Error ? err.message : String(err));
        }
        return { ok: true, teamFile: currentTeam };
      };

      if (alive && spaceMatch) {
        let tabMissing = !currentTeam.control_tab_id;
        const tabs = (spaceMatch as { tabs?: unknown }).tabs;
        if (!tabMissing && Array.isArray(tabs) && currentTeam.control_tab_id) {
          const controlTab = currentTeam.control_tab_id;
          tabMissing = !tabs.some(
            (tab) =>
              tab === controlTab ||
              extractId(tab) === controlTab ||
              (tab && typeof tab === "object" && (tab as { id?: unknown }).id === controlTab),
          );
        }
        if (tabMissing) {
          const recreated = await createControlTab();
          if (!recreated.ok) return recreated.result;
          return { ok: true, teamFile: recreated.teamFile, created };
        }
      }

      if (currentTeam.control_tab_id) {
        let selected = false;
        let selectError: unknown = null;
        try {
          const selectResult = await this.herdrApp.tabSelect(currentTeam.control_tab_id);
          selected = selectResult.available !== false && selectResult.ok !== false;
          if (!selected) selectError = new PiBotError("tabSelect failed", "herdr_app_unavailable");
        } catch (err) {
          selected = false;
          selectError = err;
        }
        if (!selected && alive) {
          const recreated = await createControlTab();
          if (!recreated.ok) return recreated.result;
          return { ok: true, teamFile: recreated.teamFile, created };
        }
        if (!selected) {
          if (isPiBotError(selectError) && selectError.code === "invalid_input") {
            throw selectError;
          }
          return fail(selectError instanceof Error ? selectError.message : "tabSelect failed");
        }
      } else if (currentTeam.space_id) {
        try {
          await this.herdrApp.spaceSelect(currentTeam.space_id);
        } catch (err) {
          if (isPiBotError(err) && err.code === "invalid_input") throw err;
        }
      }
      return { ok: true, teamFile: currentTeam, created };
    } catch (err) {
      if (isPiBotError(err) && err.code === "invalid_input") throw err;
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  async focusBot(input: BotManageInput): Promise<BotManageResult> {
    const caller = await this.requireSpawnPrivilege("bot_manage[focus]");
    await this.hc.assertGate();
    const team = await this.resolveTeam(input.team);
    if (caller.kind === "worker") {
      await this.assertActiveWorkerIdentity(team, { requireSpawn: true });
    }
    const name = input.name ?? "dashboard";
    const teamFile = this.store.readTeam(team);
    if (!teamFile) throw new PiBotError(`Team not found: ${team}`, "not_found");
    if (name === "dashboard") {
      if (teamFile.status !== "active") {
        throw new PiBotError(`Team ${team} is not active`, "invalid_input");
      }
      const dashboard = await this.ensureDashboardSpace(team, teamFile);
      if (!dashboard.ok) return { ...dashboard.result, action: "focus" };
      return {
        ok: true,
        action: "focus",
        team,
        gui_mode: "herdr_app",
        space_id: dashboard.teamFile.space_id,
        message: "Dashboard focused",
      };
    }
    validateBotName(name);
    if (teamFile.status !== "active") {
      throw new PiBotError(`Team ${team} is not active`, "invalid_input");
    }
    const bot = teamFile.bots[name];
    if (!bot) throw new PiBotError(`Bot not found: ${name}`, "not_found");
    if (bot.status !== "live") {
      throw new PiBotError(`Bot ${name} is not live (status: ${bot.status})`, "invalid_input");
    }
    if (!bot.terminal_id) {
      return {
        ok: false,
        action: "focus",
        team,
        bot: this.botView(team, bot),
        available: false,
        reason: "herdr_app_unavailable",
      };
    }
    const result = await this.herdrApp.agentFocus(bot.terminal_id);
    if (!result.available || result.ok === false) {
      return {
        ok: false,
        action: "focus",
        team,
        bot: this.botView(team, bot),
        available: false,
        reason: "herdr_app_unavailable",
      };
    }
    return { ok: true, action: "focus", team, bot: this.botView(team, bot) };
  }

  /** Open or focus the global multi-team `bot:hub` Space (`dashboard.ts --all`). */
  async openHubDashboard(): Promise<BotManageResult> {
    await this.requireCoordinator("open_dashboard");
    await this.hc.assertGate();
    const fail = (detail?: string): BotManageResult => ({
      ok: false,
      action: "open_dashboard",
      team: "hub",
      available: false,
      reason: "herdr_app_unavailable",
      ...(detail ? { message: detail } : {}),
    });
    try {
      const availability = await this.herdrApp.checkAvailability();
      if (!availability.available) {
        return fail(String(availability.detail ?? availability.reason ?? "herdr_app_unavailable"));
      }
      const status = await this.herdrApp.status();
      if (!status.available) {
        return fail(String(status.detail ?? status.reason ?? "herdr_app_unavailable"));
      }
      const ls = await this.herdrApp.ls();
      if (ls.available) {
        const existing = ls.spaces.find((space) => space && typeof space === "object" && (space as { name?: unknown }).name === "bot:hub");
        const existingId = extractId(existing);
        if (existingId) {
          await this.herdrApp.spaceSelect(existingId);
          return {
            ok: true,
            action: "open_dashboard",
            team: "hub",
            gui_mode: "herdr_app",
            space_id: existingId,
            message: "Global hub dashboard focused",
          };
        }
      }
      const res = await this.herdrApp.spaceNew({
        name: "bot:hub",
        folder: this.cwd,
        tab: "hub",
        argv: this.dashboardArgv(undefined, { all: true }),
        focus: true,
      });
      if (!res.available || res.ok === false) {
        return fail(String(res.detail ?? res.reason ?? "herdr_app_unavailable"));
      }
      const spaceId = extractId(res.space) ?? extractId(res.space_id);
      return {
        ok: true,
        action: "open_dashboard",
        team: "hub",
        gui_mode: "herdr_app",
        space_id: spaceId,
        message: "Global hub dashboard created",
      };
    } catch (err) {
      if (isPiBotError(err) && err.code === "invalid_input") throw err;
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  /** Open a read-only dashboard Space for inspecting a closed historical team without mutating its status. */
  async openClosedTeamDashboard(team: string): Promise<BotManageResult> {
    await this.requireCoordinator("open_dashboard");
    await this.hc.assertGate();
    validateTeamName(team);
    const teamFile = this.store.readTeam(team);
    if (!teamFile) throw new PiBotError(`Team not found: ${team}`, "not_found");
    if (teamFile.status === "active") return this.openDashboard({ action: "open_dashboard", team });
    const fail = (detail?: string): BotManageResult => ({
      ok: false,
      action: "open_dashboard",
      team,
      available: false,
      reason: "herdr_app_unavailable",
      ...(detail ? { message: detail } : {}),
    });
    try {
      const availability = await this.herdrApp.checkAvailability();
      if (!availability.available) {
        return fail(String(availability.detail ?? availability.reason ?? "herdr_app_unavailable"));
      }
      const status = await this.herdrApp.status();
      if (!status.available) {
        return fail(String(status.detail ?? status.reason ?? "herdr_app_unavailable"));
      }
      const res = await this.herdrApp.spaceNew({
        name: `bot:${team}`,
        folder: fs.existsSync(teamFile.cwd) ? teamFile.cwd : this.cwd,
        tab: "control",
        argv: this.dashboardArgv(team, { readonly: true }),
        focus: true,
      });
      if (!res.available || res.ok === false) {
        return fail(String(res.detail ?? res.reason ?? "herdr_app_unavailable"));
      }
      const spaceId = extractId(res.space) ?? extractId(res.space_id);
      return {
        ok: true,
        action: "open_dashboard",
        team,
        gui_mode: "herdr_app",
        space_id: spaceId,
        bots: this.botsList(team, teamFile),
        tasks_summary: this.tasksSummary(team),
        message: `Read-only dashboard opened for ${teamFile.status} team ${team}`,
      };
    } catch (err) {
      if (isPiBotError(err) && err.code === "invalid_input") throw err;
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  /** Switch the coordinator's active team binding to an existing team. */
  async useTeam(team: string): Promise<{ team: string; status: TeamFile["status"]; cwd: string }> {
    const caller = await this.requireCoordinator("use_team");
    validateTeamName(team);
    const teamFile = this.store.readTeam(team);
    if (!teamFile) throw new PiBotError(`Team not found: ${team}`, "not_found");
    this.lastTeam = team;
    if (caller.terminal_id) {
      try {
        this.store.writeSession({
          coordinator_terminal_id: caller.terminal_id,
          active_team: team,
          updated_at: this.nowIso(),
        });
      } catch {
        // Best-effort session persistence.
      }
    }
    return { team, status: teamFile.status, cwd: teamFile.cwd };
  }

  /** Safely delete a closed team's directory only when no live bots and no existing worktree directories remain. */
  async pruneTeam(team: string): Promise<{ ok: true; team: string; pruned: boolean }> {
    await this.requireCoordinator("prune_team");
    validateTeamName(team);
    const teamFile = this.store.readTeam(team);
    if (!teamFile) throw new PiBotError(`Team not found: ${team}`, "not_found");
    if (teamFile.status !== "closed") {
      throw new PiBotError(
        `Cannot prune team ${team} while status is ${teamFile.status}. Close the team first.`,
        "invalid_input",
      );
    }
    const blockingBots: string[] = [];
    const retainedWorktrees: string[] = [];
    for (const bot of Object.values(teamFile.bots ?? {})) {
      if (bot.status === "live" || bot.status === "starting" || bot.status === "cleanup_pending") {
        blockingBots.push(`${bot.name}(${bot.status})`);
      }
      if (bot.worktree_path && fs.existsSync(bot.worktree_path)) {
        retainedWorktrees.push(`${bot.name}:${bot.worktree_path}`);
      }
    }
    if (blockingBots.length > 0) {
      throw new PiBotError(
        `Cannot prune team ${team}: active/pending bots remain (${blockingBots.join(", ")})`,
        "invalid_input",
      );
    }
    if (retainedWorktrees.length > 0) {
      throw new PiBotError(
        `Cannot prune team ${team}: retained/dirty worktrees still exist on disk (${retainedWorktrees.join(", ")})`,
        "invalid_input",
      );
    }
    const pruned = this.store.pruneTeamDir(team);
    if (this.lastTeam === team) this.lastTeam = "";
    return { ok: true, team, pruned };
  }

  /** Read and redact recent terminal screen output for a bot. */
  async readBotLogs(
    name: string,
    options: { team?: string; lines?: number } = {},
  ): Promise<{ team: string; name: string; status: string; terminal_id: string; output: string }> {
    await this.getIdentity();
    await this.hc.assertGate();
    validateBotName(name);
    const team = await this.resolveTeam(options.team);
    const teamFile = this.store.readTeam(team);
    if (!teamFile) throw new PiBotError(`Team not found: ${team}`, "not_found");
    const bot = teamFile.bots[name];
    if (!bot) throw new PiBotError(`Bot not found: ${name}`, "not_found");
    if (!bot.terminal_id) {
      throw new PiBotError(`Bot ${name} has no attached terminal (status: ${bot.status})`, "invalid_input");
    }
    const lines = Math.max(1, Math.min(200, options.lines ?? 60));
    const read = await this.hc.read(bot.terminal_id, { lines });
    const safeOutput = redactMultiline(String(read.output ?? ""), lines, 400);
    return {
      team,
      name,
      status: bot.status,
      terminal_id: bot.terminal_id,
      output: safeOutput,
    };
  }

  /**
   * Recover/restart a bot in place: converges any old live/cleanup_pending terminal safely (never deleting
   * dirty worktrees), re-launches with the bot's saved role/mode/profile/model/thinking/isolation/cwd,
   * and notifies it if it still owns an unfinished task.
   */
  async restartBot(
    name: string,
    options: { team?: string; expected?: BotConfirmation } = {},
  ): Promise<BotManageResult & { resumed_task_id?: string | null; resume_error?: string }> {
    await this.requireCoordinator("restart");
    await this.hc.assertGate();
    validateBotName(name);
    const team = await this.resolveTeam(options.team);
    const teamFile = this.store.readTeam(team);
    if (!teamFile) throw new PiBotError(`Team not found: ${team}`, "not_found");
    if (teamFile.status !== "active") {
      throw new PiBotError(`Team ${team} is not active (status: ${teamFile.status})`, "invalid_input");
    }
    const prev = teamFile.bots[name];
    if (!prev) throw new PiBotError(`Bot not found: ${name}`, "not_found");

    const expected = options.expected ?? {
      team, epoch: teamFile.team_epoch ?? 1, instance: prev.instance_id ?? null, terminal: prev.terminal_id ?? null,
    };
    assertSameBot(teamFile, name, expected);
    const prevTaskId = prev.current_task_id ?? null;
    if (prev.status === "live" || prev.status === "starting" || prev.status === "cleanup_pending") {
      await this.stopBot({ action: "stop", team, name, remove_worktree: false }, expected);
    }
    const started = await this.startBot({
      action: "start",
      team,
      name,
      role: prev.role,
      mode: prev.mode,
      profile: prev.profile ?? undefined,
      model: prev.model ?? undefined,
      thinking: prev.thinking ?? undefined,
      can_spawn: prev.can_spawn,
      isolation: prev.isolation,
      cwd: prev.cwd,
    }, expected);

    let resumedTaskId: string | null = null;
    let resumeError: string | undefined;
    if (prevTaskId) {
      const task = this.store.readTask(team, prevTaskId);
      if (task && task.assignee === name && (task.status === "in_progress" || task.status === "blocked")) {
        try {
          await this.send(
            {
              team,
              to: name,
              task_id: task.id,
              type: "task",
              body: `Bot restarted. Continue unfinished task ${task.id}: ${task.title}`,
            },
            { resetPairGuard: true, human: true },
          );
          resumedTaskId = task.id;
        } catch (err) {
          resumeError = redact(err instanceof Error ? err.message : String(err), 200);
        }
      }
    }
    return {
      ...started,
      resumed_task_id: resumedTaskId,
      ...(resumeError ? { resume_error: resumeError } : {}),
    };
  }

  /** Strictly read-only worktree/cwd diff summary for a Bot (never reconciles or deletes files). */
  async inspectBotDiff(
    name: string,
    options: { team?: string } = {},
  ): Promise<{
    ok: true;
    team: string;
    name: string;
    status: BotRecord["status"];
    isolation: BotRecord["isolation"];
    path: string;
    worktree_path: string | null;
    exists: boolean;
    is_git: boolean;
    inspect_state: "ok" | "missing_worktree" | "missing_path" | "non_git" | "inspect_error";
    base_head_recorded: string | null;
    base_head: string | null;
    head: string | null;
    head_moved: boolean;
    dirty: boolean | null;
    clean: boolean | null;
    in_progress: boolean | null;
    locked: boolean | null;
    registered: boolean | null;
    untracked_files: string[];
    diff_stat: string;
    error?: string;
  }> {
    await this.getIdentity();
    validateBotName(name);
    const team = await this.resolveTeam(options.team);
    const teamFile = this.store.readTeam(team);
    if (!teamFile) throw new PiBotError(`Team not found: ${team}`, "not_found");
    const bot = teamFile.bots[name];
    if (!bot) throw new PiBotError(`Bot not found: ${name}`, "not_found");

    const targetPath = bot.worktree_path ?? bot.cwd;
    const baseHeadRecorded = bot.base_head ?? null;
    const baseResult = {
      ok: true as const,
      team,
      name,
      status: bot.status,
      isolation: bot.isolation,
      path: targetPath,
      worktree_path: bot.worktree_path,
      base_head_recorded: baseHeadRecorded,
      base_head: baseHeadRecorded,
      head: null as string | null,
      head_moved: false,
      dirty: null as boolean | null,
      clean: null as boolean | null,
      in_progress: null as boolean | null,
      locked: null as boolean | null,
      registered: null as boolean | null,
      untracked_files: [] as string[],
      diff_stat: "",
    };

    if (!fs.existsSync(targetPath)) {
      return {
        ...baseResult,
        exists: false,
        is_git: false,
        inspect_state: bot.worktree_path ? "missing_worktree" : "missing_path",
      };
    }
    if (!resolveWorktreeRoot(targetPath)) {
      return {
        ...baseResult,
        exists: true,
        is_git: false,
        inspect_state: "non_git",
      };
    }
    try {
      const info = await inspectWorktree(targetPath, baseHeadRecorded ?? undefined);
      return {
        ...baseResult,
        exists: true,
        is_git: true,
        inspect_state: "ok",
        base_head: info.base_head,
        head: info.head,
        head_moved: Boolean(baseHeadRecorded && info.head !== baseHeadRecorded),
        dirty: info.dirty,
        clean: info.clean,
        in_progress: info.in_progress,
        locked: info.locked,
        registered: info.registered,
        untracked_files: info.untracked_files.map((f) => redact(f, 200)),
        diff_stat: redactMultiline(info.diff_stat, 80, 240),
      };
    } catch (err) {
      return {
        ...baseResult,
        exists: true,
        is_git: true,
        inspect_state: "inspect_error",
        error: redact(err instanceof Error ? err.message : String(err), 240),
      };
    }
  }

  /** Strictly read-only team acceptance summary: bots, task totals, artifacts, and worktree statuses. */
  async summarizeTeam(options: { team?: string } = {}): Promise<{
    ok: true;
    team: string;
    status: TeamFile["status"];
    cwd: string;
    bots: Array<Record<string, unknown>>;
    tasks_summary: Record<TaskStatus, number>;
    artifacts: Array<{
      task_id: string;
      title: string;
      status: TaskStatus;
      assignee: string | null;
      artifacts: string[];
    }>;
    worktrees: Array<{
      bot: string;
      status: BotRecord["status"];
      worktree_path: string;
      base_head_recorded: string | null;
      exists: boolean;
      inspect_state: "ok" | "missing_worktree" | "inspect_error";
      dirty: boolean | null;
      head_moved: boolean;
      clean: boolean | null;
      untracked_count: number;
      diff_stat: string;
      error?: string;
    }>;
  }> {
    await this.getIdentity();
    const team = await this.resolveTeam(options.team);
    const teamFile = this.store.readTeam(team);
    if (!teamFile) throw new PiBotError(`Team not found: ${team}`, "not_found");

    const tasks = this.store.listTasks(team);
    const artifacts = tasks
      .filter((task) => Array.isArray(task.artifacts) && task.artifacts.length > 0)
      .map((task) => ({
        task_id: task.id,
        title: redact(task.title, 160),
        status: task.status,
        assignee: task.assignee,
        artifacts: task.artifacts.map((item) => redact(item, 240)),
      }));

    const worktrees: Array<{
      bot: string;
      status: BotRecord["status"];
      worktree_path: string;
      base_head_recorded: string | null;
      exists: boolean;
      inspect_state: "ok" | "missing_worktree" | "inspect_error";
      dirty: boolean | null;
      head_moved: boolean;
      clean: boolean | null;
      untracked_count: number;
      diff_stat: string;
      error?: string;
    }> = [];
    for (const bot of Object.values(teamFile.bots ?? {}).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!bot.worktree_path) continue;
      if (!fs.existsSync(bot.worktree_path)) {
        worktrees.push({
          bot: bot.name,
          status: bot.status,
          worktree_path: bot.worktree_path,
          base_head_recorded: bot.base_head ?? null,
          exists: false,
          inspect_state: "missing_worktree",
          dirty: null,
          head_moved: false,
          clean: null,
          untracked_count: 0,
          diff_stat: "",
        });
        continue;
      }
      try {
        const info = await inspectWorktree(bot.worktree_path, bot.base_head ?? undefined);
        worktrees.push({
          bot: bot.name,
          status: bot.status,
          worktree_path: bot.worktree_path,
          base_head_recorded: bot.base_head ?? null,
          exists: true,
          inspect_state: "ok",
          dirty: info.dirty,
          head_moved: Boolean(bot.base_head && info.head !== bot.base_head),
          clean: info.clean,
          untracked_count: info.untracked_files.length,
          diff_stat: redactMultiline(info.diff_stat, 80, 240),
        });
      } catch (err) {
        worktrees.push({
          bot: bot.name,
          status: bot.status,
          worktree_path: bot.worktree_path,
          base_head_recorded: bot.base_head ?? null,
          exists: true,
          inspect_state: "inspect_error",
          dirty: null,
          head_moved: false,
          clean: null,
          untracked_count: 0,
          diff_stat: "",
          error: redact(err instanceof Error ? err.message : String(err), 200),
        });
      }
    }

    return {
      ok: true,
      team,
      status: teamFile.status,
      cwd: teamFile.cwd,
      bots: this.botsList(team, teamFile),
      tasks_summary: this.tasksSummary(team),
      artifacts,
      worktrees,
    };
  }

  /** Strictly read-only team health diagnostics with actionable `/bot` remediation commands. */
  async diagnoseTeam(options: { team?: string } = {}): Promise<{
    ok: true;
    team: string;
    status: TeamFile["status"];
    healthy: boolean;
    hc_status: "ok" | "unknown";
    gui_status: "ok" | "headless" | "missing" | "unknown" | "not_applicable";
    issues: Array<{
      severity: "error" | "warning" | "info";
      code: string;
      message: string;
      fix: string;
    }>;
  }> {
    await this.getIdentity();
    const team = await this.resolveTeam(options.team);
    const teamFile = this.store.readTeam(team);
    if (!teamFile) throw new PiBotError(`Team not found: ${team}`, "not_found");

    const issues: Array<{
      severity: "error" | "warning" | "info";
      code: string;
      message: string;
      fix: string;
    }> = [];

    let hcStatus: "ok" | "unknown" = "unknown";
    let terminals: HcTerminalInfo[] = [];
    try {
      const ls = await this.hc.ls();
      terminals = ls.terminals ?? [];
      hcStatus = "ok";
    } catch (err) {
      issues.push({
        severity: "warning",
        code: "hc_unavailable",
        message: `herdr-core terminal probe failed: ${redact(err instanceof Error ? err.message : String(err), 160)}`,
        fix: "hc ls",
      });
    }

    let guiStatus: "ok" | "headless" | "missing" | "unknown" | "not_applicable" = "not_applicable";
    if (teamFile.status === "active") {
      if (!teamFile.space_id) {
        guiStatus = "headless";
        issues.push({
          severity: "info",
          code: "gui_headless",
          message: `Team ${team} is running without an attached dashboard Space`,
          fix: `/bot open-dashboard ${team}`,
        });
      } else {
        try {
          const spacesRes = await this.herdrApp.ls();
          if (!spacesRes.available) {
            guiStatus = "unknown";
          } else {
            const alive = spacesRes.spaces.some(
              (space) => extractId(space) === teamFile.space_id || space.id === teamFile.space_id,
            );
            if (alive) {
              guiStatus = "ok";
            } else {
              guiStatus = "missing";
              issues.push({
                severity: "warning",
                code: "gui_space_missing",
                message: `Recorded dashboard Space ${teamFile.space_id} is no longer open`,
                fix: `/bot open-dashboard ${team}`,
              });
            }
          }
        } catch {
          guiStatus = "unknown";
        }
      }
    }

    const bots = Object.values(teamFile.bots ?? {}).sort((a, b) => a.name.localeCompare(b.name));
    for (const bot of bots) {
      if (bot.status === "crashed") {
        issues.push({
          severity: "error",
          code: "bot_crashed",
          message: `Bot ${bot.name} is crashed`,
          fix: `/bot restart ${bot.name} --team ${team}`,
        });
      } else if (bot.status === "cleanup_pending") {
        issues.push({
          severity: "warning",
          code: "bot_cleanup_pending",
          message: `Bot ${bot.name} is stuck in cleanup_pending`,
          fix: `/bot stop ${bot.name}`,
        });
      } else if ((bot.status === "live" || bot.status === "starting") && hcStatus === "ok") {
        const found = bot.terminal_id
          ? terminals.find((t) => t.address === bot.terminal_id || t.id === bot.terminal_id)
          : null;
        if (!bot.terminal_id || !found || (typeof found.state === "string" && found.state !== "live")) {
          issues.push({
            severity: "error",
            code: "bot_terminal_missing",
            message: `Bot ${bot.name} (${bot.status}) has missing or non-live terminal ${bot.terminal_id ?? "-"}`,
            fix: `/bot restart ${bot.name} --team ${team}`,
          });
        }
      }

      if (bot.worktree_path) {
        if (!fs.existsSync(bot.worktree_path)) {
          if (bot.status !== "stopped") {
            issues.push({
              severity: "warning",
              code: "worktree_missing",
              message: `Worktree path for ${bot.name} does not exist on disk: ${redact(bot.worktree_path, 160)}`,
              fix: `/bot diff ${bot.name} --team ${team}`,
            });
          }
        } else {
          try {
            const info = await inspectWorktree(bot.worktree_path, bot.base_head ?? undefined);
            const headMoved = Boolean(bot.base_head && info.head !== bot.base_head);
            if (info.dirty || headMoved || info.in_progress) {
              issues.push({
                severity: "warning",
                code: "worktree_changes",
                message: `Bot ${bot.name} worktree has ${[
                  info.dirty ? "uncommitted changes" : "",
                  headMoved ? "new commits" : "",
                  info.in_progress ? "in-progress git op" : "",
                ].filter(Boolean).join(", ")}`,
                fix: `/bot diff ${bot.name} --team ${team}`,
              });
            }
          } catch (err) {
            issues.push({
              severity: "warning",
              code: "worktree_inspect_unknown",
              message: `Could not inspect worktree for ${bot.name}: ${redact(err instanceof Error ? err.message : String(err), 160)}`,
              fix: `/bot diff ${bot.name} --team ${team}`,
            });
          }
        }
      }
    }

    const tasks = this.store.listTasks(team);
    for (const task of tasks) {
      const owner = task.assignee ? teamFile.bots[task.assignee] : undefined;
      const retry = `/bot retry ${task.id} --team ${team}${owner?.status === "live" ? "" : " --assignee <live-bot>"}`;
      if (task.status === "blocked") {
        issues.push({
          severity: "error",
          code: "task_blocked",
          message: `Task ${task.id} (${redact(task.title, 80)}) is blocked`,
          fix: retry,
        });
      } else if (task.status === "in_progress") {
        const ownerLive = Boolean(owner && owner.status === "live");
        const ownerTerminalMissing =
          hcStatus === "ok" &&
          owner &&
          (!owner.terminal_id || !terminals.some((t) => (t.address === owner.terminal_id || t.id === owner.terminal_id) && (!t.state || t.state === "live")));
        if (!task.assignee || !ownerLive || ownerTerminalMissing) {
          issues.push({
            severity: "error",
            code: "task_orphaned",
            message: `Task ${task.id} is in_progress but assignee ${task.assignee ?? "(none)"} is not live`,
            fix: ownerLive ? `/bot restart ${task.assignee} --team ${team}` : retry,
          });
        }
      }
    }

    const membersToCheck = ["coordinator", ...bots.map((b) => b.name)];
    for (const member of membersToCheck) {
      try {
        const read = new Set(this.store.getReadState(team, member).read_ids);
        const unread = this.store.listMessages(team, member).filter((m) => !read.has(m.id)).length;
        if (unread >= 5) {
          issues.push({
            severity: "warning",
            code: "unread_backlog",
            message: `Member ${member} has ${unread} unread mailbox messages`,
            fix: member === "coordinator" ? `/bot inbox` : `/bot logs ${member} --team ${team}`,
          });
        }
      } catch {
        // ignore mailbox inspection errors
      }
    }

    return {
      ok: true,
      team,
      status: teamFile.status,
      healthy: !issues.some((issue) => issue.severity === "error"),
      hc_status: hcStatus,
      gui_status: guiStatus,
      issues,
    };
  }

  /** Reset a blocked/cancelled or orphaned in_progress task to pending and re-dispatch when ready. */
  async retryTask(
    taskId: string,
    options: {
      team?: string;
      assignee?: string;
      reason?: string;
      expectedEpoch?: number;
      expectedDispatchVersion?: number;
    } = {},
  ): Promise<{
    ok: boolean;
    team: string;
    task: Record<string, unknown>;
    dispatched: boolean;
    delivery?: string;
    pending_deps: boolean;
  }> {
    await this.requireCoordinator("retry_task");
    await this.hc.assertGate();
    validateTaskId(taskId);
    if (options.assignee !== undefined) {
      validateBotName(options.assignee);
    }
    const team = await this.resolveTeam(options.team);

    let scheduledTask: TaskFile | null = null;
    let updatedTask: TaskFile | null = null;
    let previousAssignee: string | null = null;
    let targetAssignee: string | null = null;
    let hasOpenDeps = false;

    this.store.withDagLock(team, () => {
      this.store.withTaskLock(team, taskId, () => {
        const teamFile = this.store.readTeam(team);
        if (!teamFile) throw new PiBotError(`Team not found: ${team}`, "not_found");
        if (teamFile.status !== "active") {
          throw new PiBotError(`Team ${team} is not active (status: ${teamFile.status})`, "invalid_input");
        }
        const teamEpoch = teamFile.team_epoch ?? 1;
        if (options.expectedEpoch !== undefined && options.expectedEpoch !== teamEpoch) {
          throw new PiBotError(
            `Team ${team} epoch changed (${options.expectedEpoch} -> ${teamEpoch}); refresh before retrying`,
            "status_mismatch",
          );
        }

        const current = this.store.readTask(team, taskId);
        if (!current) throw new PiBotError(`Task not found: ${taskId}`, "not_found");
        const currentVersion = current.dispatch_version ?? 0;
        if (
          options.expectedDispatchVersion !== undefined &&
          options.expectedDispatchVersion !== currentVersion
        ) {
          throw new PiBotError(
            `Task ${taskId} changed (dispatch_version ${options.expectedDispatchVersion} -> ${currentVersion}); refresh before retrying`,
            "status_mismatch",
          );
        }

        const currentOwner = current.assignee ? teamFile.bots[current.assignee] : undefined;
        const isOrphanedInProgress =
          current.status === "in_progress" && (!currentOwner || currentOwner.status !== "live");
        const retryable =
          current.status === "blocked" || current.status === "cancelled" || isOrphanedInProgress;
        if (!retryable) {
          throw new PiBotError(
            `Task ${taskId} in status ${current.status} is not retryable`,
            "invalid_input",
          );
        }

        previousAssignee = current.assignee;
        targetAssignee = options.assignee ?? current.assignee;
        hasOpenDeps = current.depends_on.some(
          (dep) => this.store.readTask(team, dep)?.status !== "done",
        );

        if (!targetAssignee) {
          throw new PiBotError(
            `Cannot retry ${taskId}: target assignee is required (pass --assignee <bot>)`,
            "invalid_input",
          );
        }
        if (!hasOpenDeps) {
          const targetBot = teamFile.bots[targetAssignee];
          if (!targetBot || targetBot.status !== "live") {
            const hint = `Run /bot restart ${targetAssignee} --team ${team} or pass --assignee <live-bot>`;
            throw new PiBotError(
              `Cannot retry ${taskId}: target assignee ${targetAssignee} is not live (${targetBot?.status ?? "missing"}). ${hint}`,
              "invalid_input",
            );
          }
        } else if (!teamFile.bots[targetAssignee]) {
          throw new PiBotError(`Bot not found in team: ${targetAssignee}`, "not_found");
        }

        const ts = this.nowIso();
        const nextVersion = currentVersion + 1;
        const noteText = options.reason?.trim()
          ? `Task retried: ${options.reason.trim()}`
          : "Task retried by coordinator";
        const pendingDispatch =
          !hasOpenDeps && targetAssignee
            ? {
                message_id: `msg_${randomUUID()}`,
                ts_ms: this.nowMs(),
                target: targetAssignee,
                target_instance_id: teamFile.bots[targetAssignee]?.instance_id ?? null,
                dispatch_version: nextVersion,
              }
            : null;

        const next: TaskFile = {
          ...current,
          status: "pending",
          assignee: targetAssignee,
          pending_notify: Boolean(hasOpenDeps && targetAssignee),
          dispatch_version: nextVersion,
          pending_dispatch: pendingDispatch,
          guard_reset_at: ts,
          status_or_artifact_updated_at: ts,
          notes: [...current.notes, { ts, by: "coordinator", text: noteText }],
          updated_at: ts,
        };
        this.store.writeJsonAtomic(this.store.taskPath(team, taskId), {
          ...next,
          schema_version: 1,
          team,
          id: taskId,
        });
        updatedTask = next;
        if (pendingDispatch) {
          scheduledTask = next;
        }
      });
    });

    if (targetAssignee) {
      const pairs: Array<[string, string]> = [["coordinator", targetAssignee]];
      if (previousAssignee && previousAssignee !== targetAssignee) {
        pairs.push([previousAssignee, targetAssignee]);
      }
      this.resetPairGuardsForMembers(team, pairs);
    }

    if (previousAssignee && previousAssignee !== targetAssignee) {
      this.clearBotCurrentTask(team, previousAssignee, taskId);
      await this.updateTaskLabel(team, previousAssignee, null);
    }

    let delivery: string | undefined;
    if (scheduledTask && targetAssignee) {
      delivery = await this.dispatchTaskAssignment(team, scheduledTask, targetAssignee);
      if (delivery === "target_finished") {
        this.appendEventSafe(team, {
          kind: "task",
          actor: "coordinator",
          target: taskId,
          task_id: taskId,
          summary: { action: "retry_failed", assignee: targetAssignee, delivery },
        });
        const finalTask = this.store.readTask(team, taskId) ?? updatedTask!;
        return {
          ok: false,
          team,
          task: finalTask as unknown as Record<string, unknown>,
          dispatched: false,
          delivery,
          pending_deps: false,
        };
      }
      if (delivery === "superseded") {
        const finalTask = this.store.readTask(team, taskId) ?? updatedTask!;
        return {
          ok: false,
          team,
          task: finalTask as unknown as Record<string, unknown>,
          dispatched: false,
          delivery,
          pending_deps: false,
        };
      }
    }

    this.appendEventSafe(team, {
      kind: "task",
      actor: "coordinator",
      target: taskId,
      task_id: taskId,
      summary: { action: "retry", assignee: targetAssignee, pending_deps: hasOpenDeps },
    });

    const finalTask = this.store.readTask(team, taskId) ?? updatedTask!;
    return {
      ok: true,
      team,
      task: finalTask as unknown as Record<string, unknown>,
      dispatched: Boolean(scheduledTask),
      ...(delivery ? { delivery } : {}),
      pending_deps: hasOpenDeps,
    };
  }

  private builtinPresets(): TeamPreset[] {
    return [
      {
        name: "dev-pair",
        description: "coder (edit + worktree) + reviewer (readonly)",
        source: "builtin",
        bots: [
          { name: "coder", role: "coder", mode: "edit", isolation: "worktree" },
          { name: "reviewer", role: "reviewer", mode: "readonly", isolation: "none" },
        ],
      },
      {
        name: "review-squad",
        description: "security + reviewer + tester (all readonly)",
        source: "builtin",
        bots: [
          { name: "security", role: "security-reviewer", mode: "readonly", isolation: "none" },
          { name: "reviewer", role: "code-reviewer", mode: "readonly", isolation: "none" },
          { name: "tester", role: "test-reviewer", mode: "readonly", isolation: "none" },
        ],
      },
    ];
  }

  /** List built-in and valid custom presets (~/.pi/bots/presets/*.json). Built-ins cannot be shadowed. */
  listPresets(): TeamPreset[] {
    const builtins = this.builtinPresets();
    const builtinNames = new Set(builtins.map((p) => p.name));
    const customs = this.store.listCustomPresets().filter((p) => !builtinNames.has(p.name));
    return [...builtins, ...customs];
  }

  /** Idempotently apply a team preset with full pre-flight validation before creating or starting any Bot. */
  async applyPreset(
    presetName: string,
    options: { team?: string; cwd?: string } = {},
  ): Promise<{
    ok: boolean;
    team: string;
    preset: string;
    started: string[];
    skipped: string[];
    failed: Array<{ name: string; error: string }>;
  }> {
    await this.requireCoordinator("apply_preset");
    await this.hc.assertGate();
    const validPresetName = validatePresetName(presetName);
    const builtin = this.builtinPresets().find((p) => p.name === validPresetName);
    const preset = builtin ?? this.store.loadCustomPreset(validPresetName);

    const team = await this.resolveTeam(options.team, { forInit: true });
    const existingTeam = this.store.readTeam(team);
    if (existingTeam && existingTeam.status !== "active") {
      throw new PiBotError(
        `Team ${team} is ${existingTeam.status}; cannot apply preset without explicit /bot init`,
        "invalid_input",
      );
    }

    const effectiveCwd = canonicalNativePath(options.cwd ?? existingTeam?.cwd ?? this.cwd);
    const existingBots = existingTeam?.bots ?? {};
    const toStart: Array<{ spec: PresetBotSpec; mode: BotMode; isolation: "none" | "worktree"; role: string; profile: string | null; model: string | null; thinking: string | null; canSpawn: boolean }> = [];
    const skipped: string[] = [];

    for (const spec of preset.bots) {
      buildHcBotName(team, spec.name);
      const loadedProfile = spec.profile !== undefined ? this.store.loadProfile(spec.profile) : null;
      const mode = spec.mode ?? loadedProfile?.mode;
      if (mode !== "readonly" && mode !== "edit") {
        throw new PiBotError(
          `Preset bot ${spec.name} is missing an explicit mode (and profile has no mode)`,
          "invalid_input",
        );
      }
      const isolation = spec.isolation ?? loadedProfile?.isolation ?? "none";
      const role = spec.role || loadedProfile?.role || spec.name;
      const profileName = spec.profile ?? null;
      const model = spec.model ?? loadedProfile?.model ?? null;
      const thinking = spec.thinking ?? loadedProfile?.thinking ?? null;
      const canSpawn = spec.can_spawn ?? loadedProfile?.can_spawn ?? false;

      if (mode === "edit") {
        this.assertEditableCwd(effectiveCwd);
        const wtBase = process.env[PI_BOT_WORKTREE_ENV]?.trim();
        if (isolation === "worktree" && wtBase) this.assertEditableCwd(wtBase);
      }

      const existingBot = existingBots[spec.name];
      if (existingBot) {
        if (existingBot.status === "cleanup_pending") {
          throw new PiBotError(
            `Bot ${spec.name} is cleanup_pending; wait for cleanup before applying preset`,
            "status_mismatch",
          );
        }
        if (existingBot.status === "live" || existingBot.status === "starting") {
          const configMatches =
            existingBot.mode === mode &&
            existingBot.isolation === isolation &&
            existingBot.role === role &&
            comparablePath(existingBot.cwd) === comparablePath(effectiveCwd) &&
            (existingBot.profile ?? null) === profileName &&
            (existingBot.model ?? null) === model &&
            (existingBot.thinking ?? null) === thinking &&
            existingBot.can_spawn === canSpawn;
          if (!configMatches) {
            throw new PiBotError(
              `Bot ${spec.name} is already ${existingBot.status} with conflicting configuration`,
              "status_mismatch",
            );
          }
          skipped.push(spec.name);
          continue;
        }
      }

      toStart.push({ spec, mode, isolation, role, profile: profileName, model, thinking, canSpawn });
    }

    const activeCount = Object.values(existingBots).filter(
      (b) => b.status === "live" || b.status === "starting" || b.status === "cleanup_pending",
    ).length;
    if (activeCount + toStart.length > ACTIVE_BOT_LIMIT) {
      throw new PiBotError(
        `Applying preset ${preset.name} would exceed ${ACTIVE_BOT_LIMIT} active bots (${activeCount} active + ${toStart.length} new)`,
        "invalid_input",
      );
    }

    // Pre-flight check for edit + isolation="none" path overlap against existing active bots AND within preset.
    const editNoWtExisting = Object.values(existingBots).filter(
      (b) =>
        (b.status === "live" || b.status === "starting" || b.status === "cleanup_pending") &&
        b.mode === "edit" &&
        b.isolation === "none",
    );
    const editNoWtNew = toStart.filter((entry) => entry.mode === "edit" && entry.isolation === "none");
    if (editNoWtNew.length > 1) {
      throw new PiBotError(
        `Preset ${preset.name} defines multiple edit bots without worktree isolation on the same path`,
        "invalid_input",
      );
    }
    if (editNoWtNew.length === 1) {
      for (const active of editNoWtExisting) {
        if (workScopesOverlap(effectiveCwd, active.cwd)) {
          throw new PiBotError(
            `Preset bot ${editNoWtNew[0].spec.name} (edit, isolation=none) conflicts with active bot ${active.name}`,
            "invalid_input",
          );
        }
      }
    }

    if (!existingTeam) {
      await this.initTeam({ action: "init_team", team, cwd: effectiveCwd });
    }

    const started: string[] = [];
    const failed: Array<{ name: string; error: string }> = [];
    for (const entry of toStart) {
      try {
        await this.startBot({
          action: "start",
          team,
          name: entry.spec.name,
          role: entry.role,
          mode: entry.mode,
          isolation: entry.isolation,
          ...(entry.profile ? { profile: entry.profile } : {}),
          ...(entry.model ? { model: entry.model } : {}),
          ...(entry.thinking ? { thinking: entry.thinking } : {}),
          can_spawn: entry.canSpawn,
          cwd: effectiveCwd,
        });
        started.push(entry.spec.name);
      } catch (err) {
        failed.push({
          name: entry.spec.name,
          error: redact(err instanceof Error ? err.message : String(err), 240),
        });
      }
    }

    return {
      ok: failed.length === 0,
      team,
      preset: preset.name,
      started,
      skipped,
      failed,
    };
  }

  async openDashboard(input: BotManageInput): Promise<BotManageResult> {
    const caller = await this.requireSpawnPrivilege("bot_manage[open_dashboard]");
    await this.hc.assertGate();
    const team = await this.resolveTeam(input.team);
    if (caller.kind === "worker") {
      await this.assertActiveWorkerIdentity(team, { requireSpawn: true });
    }
    const teamFile = this.store.readTeam(team);
    if (!teamFile) throw new PiBotError(`Team not found: ${team}`, "not_found");
    if (teamFile.status !== "active") {
      throw new PiBotError(`Team ${team} is not active`, "invalid_input");
    }
    const dashboard = await this.ensureDashboardSpace(team, teamFile);
    if (!dashboard.ok) return dashboard.result;
    return {
      ok: true,
      action: "open_dashboard",
      team,
      gui_mode: "herdr_app",
      space_id: dashboard.teamFile.space_id,
      bots: this.botsList(team, dashboard.teamFile),
      tasks_summary: this.tasksSummary(team),
      ...(dashboard.created ? { message: "Dashboard Space created" } : {}),
    };
  }

  async closeTeam(input: BotManageInput = { action: "close_team" }): Promise<BotManageResult> {
    await this.requireCoordinator("close_team");
    if (input.remove_worktree === true) {
      throw new PiBotError("remove_worktree is not allowed with close_team", "invalid_input");
    }
    await this.hc.assertGate();
    const team = await this.resolveTeam(input.team);
    const teamFile = this.store.readTeam(team);
    if (!teamFile) throw new PiBotError(`Team not found: ${team}`, "not_found");
    this.closingTeams.add(team);
    try {
      const retained: NonNullable<BotManageResult["retained_worktrees"]> = [];
      // Atomically persist closing BEFORE stopping any bots; blocks startBot from every manager.
      const afterTransition = this.store.updateTeam(team, (current) => {
        if (!current) throw new PiBotError(`Team not found: ${team}`, "not_found");
        if (current.status === "active" || current.status === "closing") {
          return {
            ...current,
            status: "closing",
            team_epoch: current.team_epoch ?? 1,
            updated_at: this.nowIso(),
          };
        }
        return current;
      });

      if (afterTransition.status !== "closed") {
        // Drain every live/starting/cleanup_pending bot; never skip cleanup_pending.
        for (let pass = 0; pass < 20; pass++) {
          const current = this.store.readTeam(team);
          if (!current) break;
          const pending = Object.values(current.bots).filter(
            (bot) =>
              bot.status === "live" ||
              bot.status === "starting" ||
              bot.status === "cleanup_pending",
          );
          if (pending.length === 0) break;
          for (const bot of pending) {
            const outcome = await this.stopSingleBot(team, bot.name);
            retained.push(...outcome.retained_worktrees);
          }
        }

        const controlTeam = this.store.readTeam(team);
        if (!controlTeam) throw new PiBotError(`Team not found: ${team}`, "not_found");
        const { coreId: liveCoreId } = await this.discoverCoreAndTerminal();
        let controlCleanupNeeded = false;
        if (controlTeam.managed && controlTeam.space_id) {
          try {
            const result = await this.herdrApp.spaceClose(controlTeam.space_id);
            if (result.available === false) controlCleanupNeeded = true;
          } catch (err) {
            if (isPiBotError(err) && err.code === "invalid_input") throw err;
            controlCleanupNeeded = true;
          }
        } else if (controlTeam.managed && !controlTeam.space_id && controlTeam.control_terminal_id) {
          controlCleanupNeeded = true;
        }
        if (
          controlCleanupNeeded &&
          controlTeam.managed &&
          controlTeam.control_terminal_id &&
          controlTeam.core_id === liveCoreId
        ) {
          try {
            const controlInfo = await this.hc.get(controlTeam.control_terminal_id);
            const labels = controlInfo.labels;
            if (
              labels &&
              labels.pi_bot_managed === "true" &&
              labels.pi_bot_team === team
            ) {
              await this.killAndRemoveTerminal(controlTeam.control_terminal_id);
            }
          } catch (err) {
            if (isTerminalGone(err)) {
              // control terminal already gone
            } else {
              throw err;
            }
          }
        }

        const finalCheck = this.store.readTeam(team);
        if (finalCheck) {
          const remaining = Object.values(finalCheck.bots).filter(
            (bot) =>
              bot.status === "live" ||
              bot.status === "starting" ||
              bot.status === "cleanup_pending",
          );
          if (remaining.length > 0) {
            throw new PiBotError(
              `Team ${team} still has active bots: ${remaining
                .map((bot) => `${bot.name}(${bot.status})`)
                .join(", ")}`,
              "timeout",
            );
          }
        }
      }

      const closedAt = this.nowIso();
      const updated = this.store.updateTeam(team, (current) => {
        if (!current) return teamFile;
        if (current.status === "closed") return current;
        const remaining = Object.values(current.bots).filter(
          (bot) =>
            bot.status === "live" ||
            bot.status === "starting" ||
            bot.status === "cleanup_pending",
        );
        if (remaining.length > 0) {
          throw new PiBotError(
            `Team ${team} still has active bots: ${remaining
              .map((bot) => `${bot.name}(${bot.status})`)
              .join(", ")}`,
            "timeout",
          );
        }
        return {
          ...current,
          status: "closed",
          team_epoch: current.team_epoch ?? 1,
          updated_at: closedAt,
        };
      });
      this.appendEventSafe(team, {
        kind: "team",
        actor: "coordinator",
        target: team,
        task_id: null,
        summary: { action: "close_team" },
      });
      const coordinatorTerminalId =
        this.terminalId ?? this.hc.terminalId ?? this.env.HC_TERMINAL_ID ?? null;
      if (coordinatorTerminalId) {
        try {
          const session = this.store.readSession(coordinatorTerminalId);
          if (session?.active_team === team) {
            fs.unlinkSync(this.store.sessionPath(coordinatorTerminalId));
          }
        } catch (err) {
          if (!isErrno(err) || err.code !== "ENOENT") {
            // ignore session cleanup problems
          }
        }
      }
      if (this.identity?.kind === "coordinator" && this.identity.team === team) {
        this.identity.team = "";
      }
      if (this.lastTeam === team) this.lastTeam = "";
      return {
        ok: true,
        action: "close_team",
        team,
        bots: this.botsList(team, updated),
        retained_worktrees: retained,
        message: `Team ${team} closed`,
      };
    } finally {
      this.closingTeams.delete(team);
    }
  }

  async teamStatus(input: BotManageInput): Promise<BotManageResult> {
    await this.getIdentity();
    await this.hc.assertGate();
    const team = await this.resolveTeam(input.team);
    const identity = await this.getIdentity();
    let teamFile: TeamFile;
    let reconciledGui: GuiSpaceState | null = null;
    if (identity.kind === "coordinator") {
      const reconciled = await this.reconcileTeamState(team, { input });
      teamFile = reconciled.teamFile;
      reconciledGui = reconciled.gui;
    } else {
      const current = this.store.readTeam(team);
      if (!current) throw new PiBotError(`Team not found: ${team}`, "not_found");
      teamFile = current;
    }
    let singleBot: Record<string, unknown> | undefined;
    let output: string | undefined;
    if (input.name && input.name !== "all") {
      validateMemberName(input.name);
      const bot = teamFile.bots[input.name];
      if (!bot) throw new PiBotError(`Bot not found: ${input.name}`, "not_found");
      singleBot = this.botView(team, bot);
      if (bot.worktree_path) {
        try {
          singleBot.worktree = await inspectWorktree(bot.worktree_path, bot.base_head ?? undefined);
        } catch {
          // worktree inspection is diagnostic for status output
        }
      }
      if (input.include_output && bot.terminal_id && bot.status === "live") {
        const read = await this.hc.read(bot.terminal_id, { lines: 80 });
        output = read.output;
      }
    }
    return {
      ok: true,
      action: "status",
      team,
      gui_mode: reconciledGui?.mode ?? (teamFile.space_id ? "herdr_app" : "headless"),
      ...(reconciledGui?.skipped_reason
        ? { gui_skipped_reason: reconciledGui.skipped_reason }
        : {}),
      space_id: teamFile.space_id,
      ...(singleBot ? { bot: singleBot } : { bots: this.botsList(team, teamFile) }),
      ...(output !== undefined ? { output } : {}),
      tasks_summary: this.tasksSummary(team),
    };
  }

  async manage(input: BotManageInput): Promise<BotManageResult> {
    if (!input || typeof input.action !== "string") {
      throw new PiBotError("bot_manage requires action", "invalid_input");
    }
    switch (input.action) {
      case "init_team":
        return this.initTeam(input);
      case "start":
        return this.startBot(input);
      case "stop":
        return this.stopBot(input);
      case "status":
        return this.teamStatus(input);
      case "focus":
        return this.focusBot(input);
      case "open_dashboard":
        return this.openDashboard(input);
      case "close_team":
        return this.closeTeam(input);
      default:
        throw new PiBotError(`Unknown bot_manage action: ${String(input.action)}`, "invalid_input");
    }
  }

  // ---- tasks ----

  private detectCycle(
    tasks: Map<string, TaskFile>,
    updatedId: string,
    dependsOn: string[],
  ): boolean {
    const colors = new Map<string, number>();
    const depsOf = (id: string): string[] =>
      id === updatedId ? dependsOn : tasks.get(id)?.depends_on ?? [];
    const dfs = (id: string): boolean => {
      const color = colors.get(id) ?? 0;
      if (color === 1) return true;
      if (color === 2) return false;
      colors.set(id, 1);
      for (const dep of depsOf(id)) {
        if (dfs(dep)) return true;
      }
      colors.set(id, 2);
      return false;
    };
    for (const id of new Set([...tasks.keys(), updatedId])) {
      if (dfs(id)) return true;
    }
    return false;
  }

  private async updateTaskLabel(team: string, member: string, taskId: string | null): Promise<void> {
    const teamFile = this.store.readTeam(team);
    const bot = teamFile?.bots?.[member];
    if (!bot?.terminal_id || (bot.current_task_id ?? null) !== taskId) return;
    if (bot.status !== "live" && bot.status !== "starting") return;
    try {
      await this.hc.label(bot.terminal_id, { pi_bot_task: taskId ?? "" });
    } catch {
      // Label updates are best-effort diagnostics.
    }
  }

  private clearBotCurrentTask(team: string, member: string, taskId: string): void {
    const teamFile = this.store.readTeam(team);
    if (!teamFile?.bots?.[member]) return;
    this.store.updateTeam(team, (current) => {
      if (!current?.bots?.[member]) return current as unknown as TeamFile;
      const bot = current.bots[member];
      if (bot.current_task_id !== taskId) return current;
      const bots = { ...current.bots };
      bots[member] = {
        ...bot,
        current_task_id: null,
        last_active_at: this.nowIso(),
      };
      return { ...current, bots, updated_at: this.nowIso() };
    });
  }

  private touchBotActivity(team: string, member: string): void {
    if (!member || member === "coordinator") return;
    try {
      const teamFile = this.store.readTeam(team);
      if (!teamFile?.bots?.[member]) return;
      this.store.updateTeam(team, (current) => {
        if (!current?.bots?.[member]) return current as unknown as TeamFile;
        const bots = { ...current.bots };
        bots[member] = { ...bots[member], last_active_at: this.nowIso() };
        return { ...current, bots, updated_at: this.nowIso() };
      });
    } catch {
      // activity timestamps are best-effort
    }
  }

  private markTaskDispatchBlocked(
    team: string,
    taskId: string,
    expectedDispatchVersion: number | undefined,
    reason: string,
  ): void {
    this.store.withTaskLock(team, taskId, () => {
      const current = this.store.readTask(team, taskId);
      if (
        !current ||
        current.status !== "pending" ||
        (expectedDispatchVersion !== undefined &&
          (current.dispatch_version ?? 0) !== expectedDispatchVersion)
      ) {
        return;
      }
      const ts = this.nowIso();
      const reverted: TaskFile = {
        ...current,
        status: "blocked",
        pending_notify: false,
        pending_dispatch: null,
        status_or_artifact_updated_at: ts,
        notes: [...current.notes, { ts, by: "coordinator", text: reason }],
        updated_at: ts,
      };
      this.store.writeJsonAtomic(this.store.taskPath(team, taskId), {
        ...reverted,
        schema_version: 1,
        team,
        id: taskId,
      });
    });
  }

  private async dispatchTaskAssignment(
    team: string,
    task: TaskFile,
    target: string,
  ): Promise<string> {
    const teamFile = this.store.readTeam(team);
    if (!teamFile || teamFile.status !== "active") {
      throw new PiBotError(`Team ${team} is not active`, "invalid_input");
    }
    const dispatchVersion = task.dispatch_version;
    const latestBot = teamFile.bots[target];
    let sent: BotMessage | "target_finished" | null;
    try {
      sent = this.store.withTaskLock(team, task.id, () => {
        // Only the scheduling transaction may create a dispatch. Never adopt a replacement.
        const current = this.store.readTask(team, task.id);
        const pending = current?.pending_dispatch;
        if (!current || !pending || !task.pending_dispatch || current.status === "done" || current.status === "cancelled" ||
            current.assignee !== target || pending.target !== target ||
            current.dispatch_version !== task.dispatch_version || pending.dispatch_version !== task.dispatch_version ||
            pending.message_id !== task.pending_dispatch.message_id ||
            pending.target_instance_id !== task.pending_dispatch.target_instance_id ||
            current.depends_on.some(id => this.store.readTask(team, id)?.status !== "done")) {
          return null;
        }
        const liveTeam = this.store.readTeam(team);
        if (!liveTeam || liveTeam.status !== "active" || liveTeam.team_epoch !== teamFile.team_epoch) return null;
        const liveBot = liveTeam.bots[target];
        if (target !== "coordinator" && (!latestBot || !liveBot ||
            liveBot.instance_id !== latestBot.instance_id ||
            liveBot.terminal_id !== latestBot.terminal_id ||
            (liveBot.status !== "live" && liveBot.status !== "starting") ||
            (latestBot.instance_id ?? null) !== (pending.target_instance_id ?? null))) {
          return "target_finished";
        }
        let body = `[task:${task.id}] ${current.title}\n${current.description}`;
        if (utf8ByteLength(body) > MAX_MESSAGE_BODY_BYTES) {
          body = truncateUtf8(body, MAX_MESSAGE_BODY_BYTES, `\n[truncated; see task ${task.id}]`);
        }
        // sendMessage deduplicates persisted messages under .send.lock, including crash replay.
        const message = this.store.sendMessage(team, {
          from_member: "coordinator", to: target, body, type: "task", task_id: task.id,
          reply_to: null, artifacts: [], id: pending.message_id, ts_ms: pending.ts_ms,
        }).messages[0];
        this.store.writeJsonAtomic(this.store.taskPath(team, task.id), {
          ...current, pending_dispatch: null, updated_at: this.nowIso(),
        });
        return message;
      });
    } catch (err) {
      if (isPiBotError(err) && ["loop_guard_triggered", "invalid_input", "permission_denied"].includes(err.code)) {
        this.markTaskDispatchBlocked(team, task.id, dispatchVersion, `Task dispatch rejected: ${err.code}`);
      }
      throw err;
    }
    if (!sent) return "superseded";
    if (sent === "target_finished") {
      this.markTaskDispatchBlocked(team, task.id, dispatchVersion, "Task dispatch failed (target_finished): target bot is not live or changed instance");
      return sent;
    }
    const alreadyRead = this.store.getReadState(team, target).read_ids.includes(sent.id);
    let delivery = "queued_busy";
    if (!alreadyRead) {
      try {
        delivery = await this.deliverToTarget(team, target, sent, latestBot);
      } catch (err) {
        if (isPiBotError(err) && err.code === "permission_denied") {
          this.markTaskDispatchBlocked(team, task.id, dispatchVersion, "Task wake failed: permission_denied");
          throw err;
        }
        // Message persisted; a transient wake failure leaves it queued.
      }
    }
    if (delivery === "target_finished") {
      this.markTaskDispatchBlocked(
        team,
        task.id,
        dispatchVersion,
        "Task dispatch failed (target_finished): target bot exited during delivery",
      );
      return "target_finished";
    }
    if (target === "coordinator") return delivery;
    let committed = false;
    this.store.withTaskLock(team, task.id, () => {
      const latest = this.store.readTask(team, task.id);
      if (!latest || latest.dispatch_version !== dispatchVersion || latest.assignee !== target ||
          latest.status === "done" || latest.status === "cancelled" || latest.status === "blocked") return;
      this.store.updateTeam(team, file => {
        const bot = file?.bots[target];
        if (!file) throw new PiBotError("Team disappeared during dispatch", "not_found");
        if (file.status !== "active" || file.team_epoch !== teamFile.team_epoch ||
            !bot || (bot.status !== "live" && bot.status !== "starting") ||
            bot.instance_id !== latestBot.instance_id || bot.terminal_id !== latestBot.terminal_id ||
            (bot.current_task_id && bot.current_task_id !== latestBot.current_task_id && bot.current_task_id !== task.id)) {
          return file;
        }
        committed = true;
        const ts = this.nowIso();
        return { ...file, updated_at: ts, bots: { ...file.bots, [target]: { ...bot, current_task_id: task.id, last_active_at: ts } } };
      });
    });
    if (!committed) return "superseded";
    await this.updateTaskLabel(team, target, task.id);
    return delivery;
  }

  private async clearTaskFromBot(team: string, task: TaskFile): Promise<void> {
    if (!task.assignee) return;
    this.clearBotCurrentTask(team, task.assignee, task.id);
    await this.updateTaskLabel(team, task.assignee, null);
  }

  async task(input: BotTaskInput): Promise<BotTaskResult> {
    if (!input || typeof input.action !== "string") {
      throw new PiBotError("bot_task requires action", "invalid_input");
    }
    const gateStatus = await this.hc.assertGate();
    const identity = await this.getIdentity();
    const team = await this.resolveTeam(input.team);
    const initialTeamFile = this.store.readTeam(team);
    if (initialTeamFile) {
      this.lastTeam = team;
      if (identity.kind === "coordinator") identity.team = team;
    }

    if (input.action === "list") {
      const tasks = this.store.listTasks(team);
      if (identity.kind === "worker") this.touchBotActivity(team, identity.member);
      return { ok: true, action: "list", team, tasks: tasks as unknown as Array<Record<string, unknown>> };
    }
    if (input.action === "get") {
      if (!input.task_id) throw new PiBotError("bot_task(get) requires task_id", "invalid_input");
      const taskId = validateTaskId(input.task_id);
      const task = this.store.readTask(team, taskId);
      if (!task) throw new PiBotError(`Task not found: ${taskId}`, "not_found");
      const blocked_by = task.depends_on.filter((dep) => this.store.readTask(team, dep)?.status !== "done");
      if (identity.kind === "worker") this.touchBotActivity(team, identity.member);
      return {
        ok: true,
        action: "get",
        team,
        task: task as unknown as Record<string, unknown>,
        blocked_by,
      };
    }

    if (input.action === "create") {
      if (identity.kind === "worker") {
        await this.assertActiveWorkerIdentity(team, { requireSpawn: true });
      }
      if (identity.kind === "worker" && !identity.can_spawn) {
        throw new PiBotError("Worker is not authorized for bot_task(create)", "permission_denied");
      }
      const activeTeam = this.store.readTeam(team);
      if (!activeTeam || activeTeam.status !== "active") {
        throw new PiBotError(`Team ${team} is not active`, "invalid_input");
      }
      const title = input.title?.trim();
      if (!title) throw new PiBotError("bot_task(create) requires title", "invalid_input");
      const description = input.description ?? "";
      const assignee = input.assignee !== undefined ? validateMemberName(input.assignee) : null;
      const dependsOn = [...new Set(input.depends_on ?? [])].map((dep) => validateTaskId(dep));
      const validStatuses: TaskStatus[] = [
        "pending",
        "in_progress",
        "review",
        "blocked",
        "done",
        "cancelled",
      ];
      const createStatus = input.status ?? "pending";
      if (!validStatuses.includes(createStatus)) {
        throw new PiBotError(`Invalid task status: ${String(createStatus)}`, "invalid_input");
      }
      const artifacts = input.artifacts ?? [];
      if (!Array.isArray(artifacts) || artifacts.some((a) => typeof a !== "string")) {
        throw new PiBotError("artifacts must be string[]", "invalid_input");
      }
      let created: TaskFile | undefined;
      let immediateTaskId: string | null = null;
      this.store.withDagLock(team, () => {
        const existing = new Map(this.store.listTasks(team).map((task) => [task.id, task]));
        for (const dep of dependsOn) {
          if (!existing.has(dep)) {
            throw new PiBotError(`Unknown depends_on task: ${dep}`, "invalid_input");
          }
        }
        let taskId = "";
        for (let i = 0; i < 20; i++) {
          const candidate = `tsk_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
          if (!existing.has(candidate) && !this.store.readTask(team, candidate)) {
            taskId = candidate;
            break;
          }
        }
        if (!taskId) throw new PiBotError("Failed to generate task id", "internal_error");
        if (this.detectCycle(new Map(existing), taskId, dependsOn)) {
          throw new PiBotError("Task dependency cycle detected", "invalid_input");
        }
        const ts = this.nowIso();
        const notify = input.notify_assignee ?? true;
        const isTerminalStatus = createStatus === "done" || createStatus === "cancelled";
        const hasOpenDeps = dependsOn.some((dep) => existing.get(dep)?.status !== "done");
        const pendingNotify = Boolean(!isTerminalStatus && assignee && notify && hasOpenDeps);
        const immediate = Boolean(!isTerminalStatus && assignee && notify && !hasOpenDeps);
        const teamForDispatch = immediate ? this.store.readTeam(team) : null;
        const pendingDispatch =
          immediate && assignee
            ? {
                message_id: `msg_${randomUUID()}`,
                ts_ms: this.nowMs(),
                target: assignee,
                target_instance_id:
                  teamForDispatch?.bots?.[assignee]?.instance_id ?? null,
                dispatch_version: 1,
              }
            : null;
        const task: TaskFile = {
          schema_version: 1,
          id: taskId,
          team,
          title,
          description,
          assignee,
          depends_on: dependsOn,
          status: createStatus,
          pending_notify: pendingNotify,
          ...(immediate ? { dispatch_version: 1 } : {}),
          pending_dispatch: pendingDispatch,
          guard_reset_at: null,
          status_or_artifact_updated_at: ts,
          notes: [],
          artifacts: [...artifacts],
          created_at: ts,
          updated_at: ts,
        };
        this.store.withTaskLock(team, taskId, () => {
          this.store.writeJsonAtomic(this.store.taskPath(team, taskId), task);
        });
        created = task;
        if (immediate && assignee) immediateTaskId = taskId;
      });
      let delivery: string | undefined;
      if (created && immediateTaskId) {
        delivery = await this.dispatchTaskAssignment(team, created, created.assignee!);
      }
      if (identity.kind === "worker") this.touchBotActivity(team, identity.member);
      this.appendEventSafe(team, {
        kind: "task",
        actor: identity.member,
        target: created?.id ?? null,
        task_id: created?.id ?? null,
        summary: { action: "create", title },
      });
      return {
        ok: true,
        action: "create",
        team,
        task: (this.store.readTask(team, created!.id) ?? created) as unknown as Record<string, unknown>,
        ...(delivery ? { delivery } : {}),
      };
    }

    if (input.action === "update") {
      if (!input.task_id) throw new PiBotError("bot_task(update) requires task_id", "invalid_input");
      const taskId = validateTaskId(input.task_id);
      const activeTeam = this.store.readTeam(team);
      if (!activeTeam || activeTeam.status !== "active") {
        throw new PiBotError(`Team ${team} is not active`, "invalid_input");
      }
      const existing = this.store.readTask(team, taskId);
      if (!existing) throw new PiBotError(`Task not found: ${taskId}`, "not_found");

      const isWorker = identity.kind === "worker";
      if (isWorker) {
        await this.assertActiveWorkerIdentity(team);
      }
      if (isWorker) {
        if (existing.assignee !== identity.member) {
          throw new PiBotError("Worker may only update tasks assigned to itself", "permission_denied");
        }
        if (input.assignee !== undefined || input.depends_on !== undefined) {
          throw new PiBotError("Worker may not change assignee or depends_on", "permission_denied");
        }
        if (input.title !== undefined || input.description !== undefined) {
          throw new PiBotError("Worker may not change task title/description", "permission_denied");
        }
        if (input.reset_guard || input.guard_reset_at !== undefined || input.pair_guard_reset_at !== undefined) {
          throw new PiBotError("Worker may not reset loop-guard watermarks", "permission_denied");
        }
        if (input.status !== undefined) {
          const allowed = new Set<TaskStatus>(["in_progress", "review", "blocked", "done"]);
          if (!allowed.has(input.status)) {
            throw new PiBotError(
              `Worker cannot set task status to ${String(input.status)}`,
              "permission_denied",
            );
          }
        }
      } else {
        if (input.assignee !== undefined) validateMemberName(input.assignee);
        if (input.depends_on !== undefined) {
          for (const dep of input.depends_on) validateTaskId(dep);
        }
        if (input.status !== undefined) {
          const validStatuses: TaskStatus[] = [
            "pending",
            "in_progress",
            "review",
            "blocked",
            "done",
            "cancelled",
          ];
          if (!validStatuses.includes(input.status)) {
            throw new PiBotError(`Invalid task status: ${String(input.status)}`, "invalid_input");
          }
        }
      }

      let validatedPairReset: Record<string, string> | undefined;
      if (!isWorker && input.pair_guard_reset_at !== undefined) {
        const raw = input.pair_guard_reset_at;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new PiBotError("pair_guard_reset_at must be an object", "invalid_input");
        }
        const out: Record<string, string> = {};
        const memberRe = /^[a-z][a-z0-9_-]{0,19}$/;
        for (const [key, value] of Object.entries(raw)) {
          const parts = key.split("|");
          if (
            parts.length !== 2 ||
            !memberRe.test(parts[0]) ||
            !memberRe.test(parts[1]) ||
            [parts[0], parts[1]].sort().join("|") !== key
          ) {
            throw new PiBotError(`Invalid pair_guard_reset_at key: ${key}`, "invalid_input");
          }
          if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
            throw new PiBotError(`Invalid pair_guard_reset_at timestamp for ${key}`, "invalid_input");
          }
          out[key] = value;
        }
        validatedPairReset = out;
      }

      const needsDag =
        input.depends_on !== undefined ||
        input.assignee !== undefined ||
        input.status === "done" ||
        Boolean(input.reset_guard || input.pair_guard_reset_at);

      let updatedTask: TaskFile | undefined;
      let toDispatch: TaskFile[] = [];
      const unblockedTaskIds: string[] = [];
      let previousAssignee: string | null = existing.assignee;
      let previousDependsOn: string[] = [...existing.depends_on];
      const applyUpdate = () => {
        this.store.withTaskLock(team, taskId, () => {
          const current = this.store.readTask(team, taskId);
          if (!current) throw new PiBotError(`Task not found: ${taskId}`, "not_found");
          if (isWorker) {
            this.assertActiveWorkerRecordSync(team, identity, gateStatus.core.id);
            if (current.assignee !== identity.member) {
              throw new PiBotError("Worker may only update tasks assigned to itself", "permission_denied");
            }
          }
          previousAssignee = current.assignee;
          previousDependsOn = [...current.depends_on];
          const next: TaskFile = { ...current };
          const ts = this.nowIso();
          let statusOrArtifactChanged = false;
          if (input.title !== undefined) next.title = input.title;
          if (input.description !== undefined) next.description = input.description;
          let assigneeChanged = false;
          if (input.assignee !== undefined && input.assignee !== current.assignee) {
            next.assignee = input.assignee;
            assigneeChanged = true;
          }
          if (input.depends_on !== undefined) {
            next.depends_on = [...new Set(input.depends_on)];
          }
          if (input.status !== undefined && input.status !== current.status) {
            next.status = input.status;
            statusOrArtifactChanged = true;
          }
          if (input.artifacts !== undefined) {
            if (!Array.isArray(input.artifacts) || input.artifacts.some((a) => typeof a !== "string")) {
              throw new PiBotError("artifacts must be string[]", "invalid_input");
            }
            const existingArtifacts = new Set(current.artifacts);
            const newArtifacts = input.artifacts.filter((a) => !existingArtifacts.has(a));
            if (newArtifacts.length > 0) {
              next.artifacts = [...current.artifacts, ...newArtifacts];
              statusOrArtifactChanged = true;
            }
          }
          if (input.note !== undefined) {
            next.notes = [...current.notes, { ts, by: identity.member, text: input.note }];
          }
          if (!isWorker && (input.reset_guard || input.guard_reset_at !== undefined)) {
            next.guard_reset_at = input.guard_reset_at ?? ts;
            if (next.pending_dispatch) {
              const pending = next.pending_dispatch;
              const pendingFile = path.join(
                this.store.mailboxDir(team, pending.target),
                this.store.messageFileName({
                  ts_ms: pending.ts_ms,
                  id: pending.message_id,
                }),
              );
              if (!fs.existsSync(pendingFile)) {
                const version = (next.dispatch_version ?? current.dispatch_version ?? 0) + 1;
                next.dispatch_version = version;
                next.pending_dispatch = {
                  ...pending,
                  message_id: `msg_${randomUUID()}`,
                  ts_ms: this.nowMs(),
                  dispatch_version: version,
                };
              }
            }
          }
          if (statusOrArtifactChanged) next.status_or_artifact_updated_at = ts;
          const terminalStatus = next.status === "done" || next.status === "cancelled";
          const notify = input.notify_assignee ?? true;
          if (assigneeChanged) {
            next.dispatch_version = (current.dispatch_version ?? 0) + 1;
            next.pending_dispatch = null;
            if (!notify || terminalStatus) {
              next.pending_notify = false;
            } else {
              const hasOpenDeps = next.depends_on.some(
                (dep) => this.store.readTask(team, dep)?.status !== "done",
              );
              next.pending_notify = hasOpenDeps;
            }
          }
          if (terminalStatus) {
            next.pending_notify = false;
            next.pending_dispatch = null;
          }
          let selfUnblocked = false;
          if (
            !terminalStatus &&
            input.depends_on !== undefined &&
            next.pending_notify &&
            next.assignee &&
            next.depends_on.every(
              (dep) => this.store.readTask(team, dep)?.status === "done",
            )
          ) {
            next.pending_notify = false;
            selfUnblocked = true;
          }
          const shouldScheduleDispatch = Boolean(
            !terminalStatus &&
              next.assignee &&
              ((assigneeChanged && notify && !next.pending_notify) || selfUnblocked),
          );
          if (shouldScheduleDispatch && next.assignee) {
            const currentBots = this.store.readTeam(team)?.bots;
            const version = (current.dispatch_version ?? 0) + 1;
            next.dispatch_version = version;
            next.pending_notify = false;
            next.pending_dispatch = {
              message_id: `msg_${randomUUID()}`,
              ts_ms: this.nowMs(),
              target: next.assignee,
              target_instance_id: currentBots?.[next.assignee]?.instance_id ?? null,
              dispatch_version: version,
            };
          }
          next.updated_at = ts;
          this.store.writeJsonAtomic(this.store.taskPath(team, taskId), {
            ...next,
            schema_version: 1,
            team,
            id: taskId,
          });
          updatedTask = next;
          if (shouldScheduleDispatch && next.pending_dispatch) {
            if (!toDispatch.some((t) => t.id === next.id)) toDispatch.push(next);
          }
          if (!terminalStatus && selfUnblocked) unblockedTaskIds.push(next.id);
        });
      };

      if (needsDag) {
        this.store.withDagLock(team, () => {
          const latest = this.store.readTask(team, taskId);
          if (!latest) throw new PiBotError(`Task not found: ${taskId}`, "not_found");
          if (isWorker) {
            this.assertActiveWorkerRecordSync(team, identity, gateStatus.core.id);
            if (latest.assignee !== identity.member) {
              throw new PiBotError("Worker may only update tasks assigned to itself", "permission_denied");
            }
          }
          previousAssignee = latest.assignee;
          previousDependsOn = [...latest.depends_on];
          const tasksMap = new Map(this.store.listTasks(team).map((t) => [t.id, t]));
          const nextDeps =
            input.depends_on !== undefined ? [...new Set(input.depends_on)] : latest.depends_on;
          for (const dep of nextDeps) {
            if (!tasksMap.has(dep)) {
              throw new PiBotError(`Unknown depends_on task: ${dep}`, "invalid_input");
            }
          }
          if (input.depends_on !== undefined && this.detectCycle(tasksMap, taskId, nextDeps)) {
            throw new PiBotError("Task dependency cycle detected", "invalid_input");
          }
          applyUpdate();
          if (updatedTask?.status === "done") {
            const unlocked = this.collectUnlockedTasks(team, toDispatch);
            for (const task of unlocked) {
              toDispatch.push(task);
              unblockedTaskIds.push(task.id);
            }
          }
        });
      } else {
        applyUpdate();
      }

      const finalTask = updatedTask ?? this.store.readTask(team, taskId)!;
      if (validatedPairReset) {
        this.store.updateTeam(team, (current) => {
          if (!current) return current as unknown as TeamFile;
          return {
            ...current,
            pair_guard_reset_at: {
              ...current.pair_guard_reset_at,
              ...validatedPairReset,
            },
            updated_at: this.nowIso(),
          };
        });
      }
      if (finalTask.status === "done" || finalTask.status === "cancelled") {
        await this.clearTaskFromBot(team, finalTask);
      }
      if (finalTask.assignee && input.assignee !== undefined && input.assignee !== previousAssignee) {
        if (previousAssignee && previousAssignee !== finalTask.assignee) {
          this.clearBotCurrentTask(team, previousAssignee, taskId);
          await this.updateTaskLabel(team, previousAssignee, null);
        }
      }
      let delivery: string | undefined;
      for (const task of toDispatch) {
        if (task.assignee) {
          delivery = await this.dispatchTaskAssignment(team, task, task.assignee);
        }
      }
      if (identity.kind === "worker") this.touchBotActivity(team, identity.member);
      this.appendEventSafe(team, {
        kind: "task",
        actor: identity.member,
        target: taskId,
        task_id: taskId,
        summary: { action: "update", status: finalTask.status },
      });
      return {
        ok: true,
        action: "update",
        team,
        task: (this.store.readTask(team, taskId) ?? finalTask) as unknown as Record<string, unknown>,
        ...(unblockedTaskIds.length > 0
          ? { unblocked_task_ids: unblockedTaskIds }
          : {}),
        ...(delivery ? { delivery } : {}),
      };
    }

    throw new PiBotError(`Unknown bot_task action: ${String(input.action)}`, "invalid_input");
  }

  private collectUnlockedTasks(team: string, already: TaskFile[]): TaskFile[] {
    const toDispatch: TaskFile[] = [];
    const alreadyIds = new Set(already.map((t) => t.id));
    for (const task of this.store.listTasks(team)) {
      if (alreadyIds.has(task.id)) continue;
      if (!task.assignee) continue;
      if (task.status === "done" || task.status === "cancelled") continue;
      const hasPendingDispatch = Boolean(task.pending_dispatch);
      const needsUnlock = Boolean(task.pending_notify && task.depends_on.length > 0);
      if (!hasPendingDispatch && !needsUnlock) continue;
      let selected: TaskFile | null = null;
      this.store.withTaskLock(team, task.id, () => {
        const current = this.store.readTask(team, task.id);
        if (
          !current ||
          !current.assignee ||
          current.status === "done" ||
          current.status === "cancelled"
        ) {
          return;
        }
        const depsDone = current.depends_on.every(
          (dep) => this.store.readTask(team, dep)?.status === "done",
        );
        if (!depsDone) return;
        if (current.pending_dispatch) {
          selected = current;
          return;
        }
        if (!current.pending_notify) return;
        const version = (current.dispatch_version ?? 0) + 1;
        const teamNow = this.store.readTeam(team);
        const next: TaskFile = {
          ...current,
          pending_notify: false,
          dispatch_version: version,
          pending_dispatch: {
            message_id: `msg_${randomUUID()}`,
            ts_ms: this.nowMs(),
            target: current.assignee,
            target_instance_id:
              teamNow?.bots?.[current.assignee]?.instance_id ?? null,
            dispatch_version: version,
          },
          updated_at: this.nowIso(),
        };
        this.store.writeJsonAtomic(this.store.taskPath(team, task.id), {
          ...next,
          schema_version: 1,
          team,
          id: task.id,
        });
        selected = next;
      });
      if (selected) toDispatch.push(selected);
    }
    return toDispatch;
  }

  // ---- messaging ----

  private validateWaitMs(input: BotSendInput, identity: ManagerIdentity): void {
    if (input.wait_ms === undefined) return;
    if (identity.kind !== "coordinator") {
      throw new PiBotError("Only Coordinator may use wait_ms", "permission_denied");
    }
    if (input.to === "all") {
      throw new PiBotError("wait_ms is forbidden with to='all'", "invalid_input");
    }
    if (
      typeof input.wait_ms !== "number" ||
      !Number.isFinite(input.wait_ms) ||
      input.wait_ms < 0 ||
      input.wait_ms > 30000
    ) {
      throw new PiBotError("wait_ms must be between 0 and 30000", "invalid_input");
    }
  }

  private resetPairGuardsForMembers(team: string, pairs: Array<[string, string]>): void {
    if (pairs.length === 0) return;
    const ts = this.nowIso();
    this.store.updateTeam(team, (current) => {
      if (!current) return current as unknown as TeamFile;
      const nextPairs: Record<string, string> = { ...current.pair_guard_reset_at };
      for (const [a, b] of pairs) {
        if (!a || !b || a === b) continue;
        nextPairs[[a, b].sort().join("|")] = ts;
      }
      return { ...current, pair_guard_reset_at: nextPairs, updated_at: ts };
    });
  }

  private resetPairGuard(team: string, target: string): void {
    const ts = this.nowIso();
    this.store.updateTeam(team, (current) => {
      if (!current) return current as unknown as TeamFile;
      const pairs: Record<string, string> = { ...current.pair_guard_reset_at };
      const names = new Set<string>(["coordinator", ...Object.keys(current.bots ?? {})]);
      for (const name of names) {
        if (name === target) continue;
        pairs[[name, target].sort().join("|")] = ts;
      }
      for (const key of Object.keys(current.pair_guard_reset_at ?? {})) {
        if (key.split("|").includes(target)) pairs[key] = ts;
      }
      return { ...current, pair_guard_reset_at: pairs, updated_at: ts };
    });
  }

  private async markBotCrashed(
    team: string,
    botName: string,
    reason: string,
    expectedTerminalId: string | null,
    expectedInstanceId: string | null = null,
  ): Promise<void> {
    const teamFile = this.store.readTeam(team);
    if (!teamFile) return;
    const bot = teamFile.bots[botName];
    if (
      !bot ||
      bot.status !== "live" ||
      bot.terminal_id !== expectedTerminalId ||
      (bot.instance_id ?? null) !== expectedInstanceId
    ) {
      return;
    }
    let transitioned = false;
    this.store.updateTeam(team, (current) => {
      if (!current) return teamFile;
      const bots = { ...current.bots };
      const currentBot = bots[botName];
      if (
        !currentBot ||
        currentBot.status !== "live" ||
        currentBot.terminal_id !== expectedTerminalId ||
        (currentBot.instance_id ?? null) !== expectedInstanceId
      ) {
        return current;
      }
      bots[botName] = { ...currentBot, status: "crashed" };
      transitioned = true;
      return { ...current, bots, updated_at: this.nowIso() };
    });
    if (transitioned) {
      await this.blockTasksAndAlert(team, botName, reason);
    }
  }

  private async deliverToTarget(
    team: string,
    target: string,
    message: BotMessage,
    expectedBot?: BotRecord,
  ): Promise<BotSendResult["delivery"]> {
    if (target === "coordinator") return "queued_coordinator";
    const teamFile = this.store.readTeam(team);
    const bot = teamFile?.bots?.[target];
    if (!bot || (expectedBot && (bot.instance_id !== expectedBot.instance_id || bot.terminal_id !== expectedBot.terminal_id))) return "target_finished";
    if (bot.status === "stopped" || bot.status === "crashed") return "target_finished";
    if (bot.status === "starting" || bot.status === "cleanup_pending") return "queued_busy";
    const expectedInstanceId = bot.instance_id ?? null;
    if (!bot.terminal_id) {
      if (bot.status === "live") {
        await this.markBotCrashed(
          team,
          target,
          "missing terminal_id",
          null,
          expectedInstanceId,
        );
      }
      return "target_finished";
    }
    const expectedTerminalId = bot.terminal_id;
    let info: HcTerminalInfo;
    try {
      info = await this.hc.get(expectedTerminalId);
    } catch (err) {
      if (isTerminalGone(err)) {
        await this.markBotCrashed(
          team,
          target,
          "terminal not found",
          expectedTerminalId,
          expectedInstanceId,
        );
        return "target_finished";
      }
      throw err;
    }
    const state = typeof info.state === "string" ? info.state : "live";
    if (state !== "live") {
      await this.markBotCrashed(
        team,
        target,
        `terminal state is ${state}`,
        expectedTerminalId,
        expectedInstanceId,
      );
      return "target_finished";
    }
    if (
      !teamFile?.managed ||
      !bot.managed ||
      bot.core_id !== teamFile.core_id ||
      info.labels?.pi_bot_managed !== "true" ||
      info.labels?.pi_bot_team !== team ||
      info.labels?.pi_bot_name !== bot.name ||
      (info.labels?.pi_bot_instance ?? null) !== expectedInstanceId
    ) {
      throw new PiBotError(
        `Ownership check failed before send for bot ${target}`,
        "permission_denied",
      );
    }
    const freshBot = this.store.readTeam(team)?.bots?.[target];
    if (
      !freshBot ||
      freshBot.status !== "live" ||
      freshBot.terminal_id !== expectedTerminalId ||
      (freshBot.instance_id ?? null) !== expectedInstanceId
    ) {
      return "target_finished";
    }
    const status = info.status ?? null;
    if (status === "idle") {
      try {
        await this.hc.send(bot.terminal_id, WAKE_PROMPT, {
          if: "idle",
          timeoutMs: 5000,
        });
        return "woken_idle";
      } catch (err) {
        if (isPiBotError(err)) {
          if (err.code === "status_mismatch" || err.code === "timeout") return "queued_busy";
          if (err.code === "blocked") return "queued_target_blocked";
          if (err.code === "finished" || err.code === "not_found") {
            await this.markBotCrashed(
              team,
              target,
              "target finished during send",
              expectedTerminalId,
              expectedInstanceId,
            );
            return "target_finished";
          }
        }
        throw err;
      }
    }
    if (status === "done") {
      try {
        await this.hc.send(bot.terminal_id, WAKE_PROMPT, { timeoutMs: 5000 });
        return "woken_done";
      } catch (err) {
        if (isPiBotError(err)) {
          if (err.code === "timeout" || err.code === "status_mismatch") return "queued_busy";
          if (err.code === "blocked") return "queued_target_blocked";
          if (err.code === "finished" || err.code === "not_found") {
            await this.markBotCrashed(
              team,
              target,
              "target finished during send",
              expectedTerminalId,
              expectedInstanceId,
            );
            return "target_finished";
          }
        }
        throw err;
      }
    }
    if (status === "working") return "queued_busy";
    if (status === "blocked") return "queued_target_blocked";
    if (status === "error") return "queued_target_error";
    return "queued_busy";
  }

  private async dispatchMessage(
    team: string,
    input: BotSendInput,
    options: BotSendOptions = {},
  ): Promise<BotSendResult> {
    await this.hc.assertGate();
    const identity = await this.getIdentity();
    const fromMember =
      options.overrideFrom ?? (identity.kind === "worker" ? identity.member : "coordinator");
    const to = input.to;
    if (typeof to !== "string" || to === "") {
      throw new PiBotError("bot_send requires to", "invalid_input");
    }
    this.validateWaitMs(input, identity);
    const teamFile = this.store.readTeam(team);
    if (!teamFile || teamFile.status !== "active") {
      throw new PiBotError(`Team ${team} is not active`, "invalid_input");
    }
    if (identity.kind === "worker") {
      await this.assertActiveWorkerIdentity(team);
    }
    if (to === "all") {
      if (identity.kind !== "coordinator") {
        throw new PiBotError("Only Coordinator may broadcast to all", "permission_denied");
      }
      if (input.wait_ms !== undefined) {
        throw new PiBotError("wait_ms is forbidden with to='all'", "invalid_input");
      }
    }
    if (identity.kind === "coordinator" && to !== "all" && to !== "coordinator") {
      validateMemberName(to);
    } else if (to !== "all") {
      validateMemberName(to);
    }
    if (to !== "all" && to !== "coordinator" && !teamFile.bots[to]) {
      throw new PiBotError(`Bot not found in team: ${to}`, "not_found");
    }

    if (options.resetPairGuard && input.to !== "all") {
      if (identity.kind !== "coordinator") {
        throw new PiBotError("Only Coordinator may reset pair guard watermarks", "permission_denied");
      }
      this.resetPairGuard(team, input.to);
    }

    const defaultType: MessageType =
      input.type ?? (identity.kind === "coordinator" && !input.reply_to ? "task" : "reply");
    const sendResult = this.store.sendMessage(team, {
      from_member: fromMember,
      to: input.to,
      body: input.body,
      type: defaultType,
      task_id: input.task_id ?? null,
      reply_to: input.reply_to ?? null,
      artifacts: input.artifacts ?? [],
    });
    const sent = sendResult.messages[0];
    if (identity.kind === "worker" && !options.overrideFrom) {
      this.touchBotActivity(team, identity.member);
    }

    if (input.to === "all") {
      for (const target of sendResult.targets) {
        try {
          await this.deliverToTarget(team, target, sendResult.messages.find((m) => m.to_member === target) ?? sent);
        } catch {
          // Message is persisted; per-target wake failures are diagnostics.
        }
      }
      return {
        ok: true,
        team,
        message_ids: sendResult.message_ids,
        thread_id: sendResult.thread_id,
        hop: sendResult.hop,
        delivery: "broadcast_dispatched",
      };
    }

    const delivery = await this.deliverToTarget(team, input.to, sent);
    if (input.wait_ms !== undefined) {
      const reply = await this.waitForReply(
        team,
        sent,
        input.to,
        input.wait_ms,
        options.signal,
      );
      return {
        ok: true,
        team,
        message_ids: sendResult.message_ids,
        thread_id: sendResult.thread_id,
        hop: sendResult.hop,
        delivery,
        reply,
        timed_out: reply === null,
      };
    }
    return {
      ok: true,
      team,
      message_ids: sendResult.message_ids,
      thread_id: sendResult.thread_id,
      hop: sendResult.hop,
      delivery,
    };
  }

  private findReplyMatch(team: string, sent: BotMessage, to: string): BotMessage | null {
    const readIds = new Set(this.store.getReadState(team, "coordinator").read_ids);
    const messages = this.store.listMessages(team, "coordinator");
    for (const message of messages) {
      if (message.id === sent.id) continue;
      if (isSystemBlockedAlert(message)) continue;
      if (message.ts_ms < sent.ts_ms) continue;
      if (readIds.has(message.id)) continue;
      if (
        message.reply_to === sent.id ||
        (message.from_member === to && (message.task_id ?? null) === (sent.task_id ?? null))
      ) {
        return message;
      }
    }
    return null;
  }

  private sleepAbortable(ms: number, signal?: AbortSignal, watcher?: fs.FSWatcher): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        watcher?.off("change", finish);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, ms));
      timer.unref?.();
      signal?.addEventListener("abort", finish, { once: true });
      watcher?.once("change", finish);
    });
  }

  private async waitForReply(
    team: string,
    sent: BotMessage,
    to: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<BotMessage | null> {
    if (signal?.aborted) return null;
    const deadline = Date.now() + waitMs;
    let watcher: fs.FSWatcher | undefined;
    if (waitMs > 0) {
      // Watch the directory before scanning so an atomic rename cannot slip through setup.
      const dir = this.store.mailboxDir(team, "coordinator");
      try {
        fs.mkdirSync(dir, { recursive: true });
        watcher = fs.watch(dir, { persistent: false });
        watcher.on("error", () => {
          watcher?.close();
          watcher = undefined;
        });
      } catch {
        // Some filesystems don't support watch. The deadline-bounded rescan still runs.
      }
    }
    try {
      while (!signal?.aborted) {
        const match = this.findReplyMatch(team, sent, to);
        if (match) {
          this.store.markRead(team, "coordinator", [match.id]);
          return match;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await this.sleepAbortable(Math.min(this.waitPollMs, remaining), signal, watcher);
      }
      return null;
    } finally {
      watcher?.close();
    }
  }

  async send(input: BotSendInput, options: BotSendOptions = {}): Promise<BotSendResult> {
    const team = await this.resolveTeam(input.team);
    const result = await this.dispatchMessage(team, input, options);
    if (this.store.readTeam(team)) {
      this.lastTeam = team;
      const identity = await this.getIdentity();
      if (identity.kind === "coordinator") identity.team = team;
    }
    return result;
  }

  async inbox(input: BotInboxInput): Promise<BotInboxResult> {
    await this.hc.assertGate();
    const identity = await this.getIdentity();
    const team = await this.resolveTeam(input.team);
    if (this.store.readTeam(team)) {
      this.lastTeam = team;
      if (identity.kind === "coordinator") identity.team = team;
    }
    if (identity.kind === "worker") {
      await this.assertActiveWorkerIdentity(team);
    }
    const member = identity.kind === "worker" ? identity.member : "coordinator";
    const result = this.store.inbox(team, member, input);
    if (identity.kind === "worker") this.touchBotActivity(team, identity.member);
    return result;
  }

  // ---- Worker wakeup ----

  private wakeBackoffForAttempt(attempts: number): number {
    return attempts <= 1 ? this.workerWakeBackoffInitialMs : this.workerWakeBackoffMaxMs;
  }

  async checkWorkerWake(options: WorkerWakeOptions): Promise<WorkerWakeDecision> {
    const identity = await this.getIdentity();
    if (identity.kind !== "worker") {
      return { woke: false, reason: "not_worker" };
    }
    const team = identity.team;
    const member = identity.member;
    const now = options.now ?? this.nowMs();
    const readIds = new Set(this.store.getReadState(team, member).read_ids);
    const unread = this.store.listMessages(team, member).filter((m) => !readIds.has(m.id));
    if (unread.length === 0) {
      this.workerWakeStates.clear();
      return { woke: false, reason: "no_unread" };
    }
    const oldest = unread[0];
    let state = this.workerWakeStates.get(oldest.id);
    if (!state) {
      state = { attempts: 0, next_allowed_at: 0 };
      this.workerWakeStates.set(oldest.id, state);
    }

    if (options.trigger === "agent_end") {
      if (options.previousTurnFailed) {
        state.next_allowed_at = Math.max(
          state.next_allowed_at,
          now + this.wakeBackoffForAttempt(Math.max(1, state.attempts)),
        );
        return {
          woke: false,
          reason: "previous_turn_failed",
          msg_id: oldest.id,
          attempts: state.attempts,
          next_allowed_at: state.next_allowed_at,
          message: oldest,
        };
      }
      if (now < state.next_allowed_at) {
        return {
          woke: false,
          reason: "backoff",
          msg_id: oldest.id,
          attempts: state.attempts,
          next_allowed_at: state.next_allowed_at,
          message: oldest,
        };
      }
      if (state.attempts > 0 && state.attempts < this.workerWakeMaxAttempts) {
        state.next_allowed_at = now + this.wakeBackoffForAttempt(state.attempts);
        return {
          woke: false,
          reason: "backoff",
          msg_id: oldest.id,
          attempts: state.attempts,
          next_allowed_at: state.next_allowed_at,
          message: oldest,
        };
      }
    } else {
      if (options.isIdle !== true) {
        return { woke: false, reason: "not_idle", msg_id: oldest.id, message: oldest };
      }
      if (now - oldest.ts_ms < this.workerIdleMinAgeMs) {
        return { woke: false, reason: "too_recent", msg_id: oldest.id, message: oldest };
      }
      if (now < state.next_allowed_at) {
        return {
          woke: false,
          reason: "backoff",
          msg_id: oldest.id,
          attempts: state.attempts,
          next_allowed_at: state.next_allowed_at,
          message: oldest,
        };
      }
      if (!identity.terminal_id) {
        return { woke: false, reason: "missing_terminal", msg_id: oldest.id, message: oldest };
      }
      if (this.workerIdleHcInFlight) {
        return { woke: false, reason: "in_flight", msg_id: oldest.id, message: oldest };
      }
      this.workerIdleHcInFlight = true;
      let info: HcTerminalInfo;
      try {
        info = await this.hc.get(identity.terminal_id);
      } catch {
        return { woke: false, reason: "self_check_failed", msg_id: oldest.id, message: oldest };
      } finally {
        this.workerIdleHcInFlight = false;
      }
      const status = info.status ?? null;
      if (status === "blocked" || status === "error") {
        return {
          woke: false,
          reason: status === "blocked" ? "self_blocked" : "self_error",
          msg_id: oldest.id,
          message: oldest,
        };
      }
      const readAfter = new Set(this.store.getReadState(team, member).read_ids);
      const unreadAfter = this.store
        .listMessages(team, member)
        .filter((m) => !readAfter.has(m.id));
      if (unreadAfter.length === 0) {
        this.workerWakeStates.clear();
        return { woke: false, reason: "no_unread" };
      }
      if (unreadAfter[0].id !== oldest.id) {
        return {
          woke: false,
          reason: "oldest_changed",
          msg_id: unreadAfter[0].id,
          message: unreadAfter[0],
        };
      }
      const refreshedState = this.workerWakeStates.get(oldest.id);
      if (refreshedState) state = refreshedState;
      if (now < state.next_allowed_at) {
        return {
          woke: false,
          reason: "backoff",
          msg_id: oldest.id,
          attempts: state.attempts,
          next_allowed_at: state.next_allowed_at,
          message: oldest,
        };
      }
    }

    if (state.attempts >= this.workerWakeMaxAttempts) {
      let alertWritten = false;
      if (!state.alerted) {
        this.store.writeBlockedAlert(
          team,
          member,
          oldest.task_id,
          oldest.thread_id,
          `worker wake retry cap reached for ${oldest.id}`,
          { msg_id: oldest.id, attempts: state.attempts },
          "wake_retry_cap",
        );
        state.alerted = true;
        alertWritten = true;
      }
      return {
        woke: false,
        reason: "retry_cap",
        msg_id: oldest.id,
        attempts: state.attempts,
        next_allowed_at: state.next_allowed_at,
        message: oldest,
        alert_written: alertWritten,
      };
    }

    state.attempts += 1;
    state.next_allowed_at = now + this.wakeBackoffForAttempt(state.attempts);
    const content = truncateUtf8(
      `[pi-bot] Unread mail for ${team}/${member} (wake ${state.attempts}/${this.workerWakeMaxAttempts}). Call bot_inbox and handle it.`,
      FOLLOW_UP_MAX_BYTES,
    );
    return {
      woke: true,
      msg_id: oldest.id,
      attempts: state.attempts,
      next_allowed_at: state.next_allowed_at,
      message: oldest,
      content,
    };
  }

  // ---- Coordinator notice summary ----

  getCoordinatorUnreadNotice(notifiedIds: Set<string> = new Set()): CoordinatorUnreadNotice | null {
    const team = this.identity?.team || this.lastTeam;
    if (!team) return null;
    const readIds = new Set(this.store.getReadState(team, "coordinator").read_ids);
    const unread = this.store.listMessages(team, "coordinator").filter((m) => !readIds.has(m.id));
    if (unread.length === 0) return null;
    const unnotified = unread.filter((m) => !notifiedIds.has(m.id));
    if (unnotified.length === 0) return null;
    const latest = unread[unread.length - 1];
    const text = truncateUtf8(
      `[pi-bot] team=${team} unread=${unread.length} latest=${latest.from_member}/${latest.type}${
        latest.task_id ? ` task=${latest.task_id}` : ""
      }. Use bot_inbox to read.`,
      FOLLOW_UP_MAX_BYTES,
    );
    return {
      team,
      ids: unnotified.map((m) => m.id),
      unread_count: unread.length,
      latest,
      text,
    };
  }

  // ---- Prompt & status helpers ----

  private readMemoryForIdentity(identity: ManagerIdentity, profileOverride?: string | null): string | null {
    try {
      const memory = this.store.readMemory(
        identity.team,
        identity.member,
        profileOverride ?? identity.profile ?? null,
      );
      if (!memory.exists) return null;
      return memory.text;
    } catch {
      return null;
    }
  }

  private readProfilePrompt(profile: string | null | undefined): string | null {
    if (!profile) return null;
    try {
      const loaded = this.store.loadProfile(profile);
      return typeof loaded.system_prompt === "string" ? loaded.system_prompt : null;
    } catch {
      return null;
    }
  }

  buildWorkerPrompt(): string {
    const identity = this.identity;
    if (!identity || identity.kind !== "worker") return "";
    const teamFile = this.store.readTeam(identity.team);
    const record = teamFile?.bots?.[identity.member] ?? null;
    const role = record?.role ?? identity.role ?? identity.member;
    const profileName = record?.profile ?? identity.profile ?? null;
    const profilePrompt = this.readProfilePrompt(profileName);
    const memory = this.readMemoryForIdentity(identity, profileName);
    const lines: string[] = [
      `You are pi-bot worker "${identity.member}" on team "${identity.team}" (role: ${role}).`,
      "Collaboration protocol: when notified of unread mail, call bot_inbox to read it; use bot_send and bot_task to reply and update progress. Do not use bot_manage to create or destroy teams.",
    ];
    if (profilePrompt) lines.push(profilePrompt);
    if (memory !== null) {
      lines.push(`<pi_bot_memory>\n${memory}\n</pi_bot_memory>`);
    }
    return lines.join("\n");
  }

  listTeams(): Array<{
    team: string;
    status: TeamFile["status"];
    active_bots: number;
    total_bots: number;
    crashed_bots: number;
    open_tasks: number;
    blocked_tasks: number;
    total_tasks: number;
    existing_worktrees: number;
    space_id: string | null;
    cwd: string;
    is_current: boolean;
  }> {
    const current = this.activeTeam;
    const order: Record<TeamFile["status"], number> = {
      active: 0,
      closing: 1,
      closed: 2,
    };
    return this.store
      .listTeams()
      .map((teamFile) => {
        const bots = Object.values(teamFile.bots ?? {});
        const activeBots = bots.filter(
          (bot) =>
            bot.status === "live" ||
            bot.status === "starting" ||
            bot.status === "cleanup_pending",
        ).length;
        const crashedBots = bots.filter((bot) => bot.status === "crashed").length;
        const existingWorktrees = bots.filter(
          (bot) => Boolean(bot.worktree_path) && fs.existsSync(bot.worktree_path!),
        ).length;
        const tasks = this.store.listTasks(teamFile.team);
        const openTasks = tasks.filter(
          (task) => task.status === "pending" || task.status === "in_progress" || task.status === "blocked",
        ).length;
        const blockedTasks = tasks.filter((task) => task.status === "blocked").length;
        return {
          team: teamFile.team,
          status: teamFile.status,
          active_bots: activeBots,
          total_bots: bots.length,
          crashed_bots: crashedBots,
          open_tasks: openTasks,
          blocked_tasks: blockedTasks,
          total_tasks: tasks.length,
          existing_worktrees: existingWorktrees,
          space_id: teamFile.space_id ?? null,
          cwd: teamFile.cwd,
          is_current: current !== "" && teamFile.team === current,
        };
      })
      .sort((a, b) => {
        const diff = (order[a.status] ?? 9) - (order[b.status] ?? 9);
        return diff !== 0 ? diff : a.team.localeCompare(b.team);
      });
  }

  buildStatusBar(team?: string): string | null {
    const resolved = team ?? this.identity?.team ?? this.lastTeam;
    if (!resolved) return null;
    const teamFile = this.store.readTeam(resolved);
    if (!teamFile) return null;
    const bots = Object.values(teamFile.bots);
    const live = bots.filter((bot) => bot.status === "live").length;
    const working = bots.filter(
      (bot) => bot.status === "live" && bot.current_task_id !== null,
    ).length;
    const tasks = this.store.listTasks(resolved);
    const done = tasks.filter((task) => task.status === "done").length;
    const blockedTasks = tasks.filter((task) => task.status === "blocked").length;
    const crashedBots = bots.filter((bot) => bot.status === "crashed").length;
    const idleStale = bots.filter((bot) => {
      if (bot.status !== "live") return false;
      const last = Date.parse(bot.last_active_at);
      return Number.isFinite(last) && this.nowMs() - last > this.idleTtlMinutes * 60_000;
    }).length;
    const warnings = blockedTasks + crashedBots;
    let text = `🤖 ${resolved}: ${working}/${live} bots · ${done}/${tasks.length} tasks`;
    if (warnings > 0) text += ` · ⚠ ${warnings} blocked`;
    if (idleStale > 0) text += ` · ⏳ ${idleStale} idle-stale`;
    return text;
  }
}

export function createPiBotManager(options: PiBotManagerOptions = {}): PiBotManager {
  return new PiBotManager(options);
}
