import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { comparablePath as normalizeForCompare, isStrictlyInside as isInside } from "../_shared/core/repo-scope.ts";
import { sliceUtf8ByBytes, utf8ByteLength } from "../_shared/core/utf8.ts";

export { isInside, normalizeForCompare, sliceUtf8ByBytes, utf8ByteLength };
export type { Utf8Slice } from "../_shared/core/utf8.ts";

export const SCHEMA_VERSION = 1 as const;

export const PI_BOT_ROOT_ENV = "PI_BOT_ROOT";

export const MAX_MESSAGE_BODY_BYTES = 16 * 1024;
export const INBOX_BODY_BUDGET_BYTES = 8 * 1024;
export const MAX_MAILBOX_FILES = 500;
export const MAX_EVENTS = 2000;
export const MAX_MEMORY_BYTES = 8 * 1024;
export const MAX_PRESET_FILE_BYTES = 64 * 1024;
export const DEFAULT_MAX_HOPS = 6;
export const MAX_TASK_MESSAGES = 24;
export const MAX_PAIR_ALTERNATIONS = 8;

export const LOCK_TTL_MS = 60_000;
export const EMPTY_LOCK_GRACE_MS = 1_000;
export const LOCK_TIMEOUT_MS = 3_000;
export const LOCK_POLL_MIN_MS = 15;
export const LOCK_POLL_MAX_MS = 50;
export const RENAME_MAX_RETRIES = 8;
export const RENAME_RETRY_MIN_MS = 10;
export const RENAME_RETRY_MAX_MS = 80;
export const READ_RETRY_DELAY_MS = 20;

export const TEAM_RE = /^[a-z][a-z0-9_-]{0,11}$/;
export const BOT_NAME_RE = /^[a-z][a-z0-9_-]{0,19}$/;
export const MEMBER_NAME_RE = /^[a-z][a-z0-9_-]{0,19}$/;
export const PROFILE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const PRESET_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const TASK_ID_RE = /^tsk_[0-9a-f]{8}$/;
export const MESSAGE_ID_RE = /^msg_[0-9a-f-]{36}$/;
export const SAFE_FILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const RESERVED_BOT_NAMES: ReadonlySet<string> = new Set(["coordinator", "all", "dashboard", "control"]);

export type PiBotErrorCode =
  | "invalid_input"
  | "permission_denied"
  | "gate_failed"
  | "loop_guard_triggered"
  | "not_found"
  | "needs_target"
  | "blocked"
  | "status_mismatch"
  | "finished"
  | "timeout"
  | "hc_error"
  | "hc_unavailable"
  | "invalid_json"
  | "herdr_app_unavailable"
  | "herdr_app_version_unsupported"
  | "lock_timeout"
  | "storage_error"
  | "internal_error"
  | (string & {});

export class PiBotError extends Error {
  code: string;
  details: unknown;

  constructor(message: string, code: PiBotErrorCode = "internal_error", details?: unknown) {
    super(message);
    this.name = "PiBotError";
    this.code = code;
    this.details = details;
  }
}

// ESM and reloaded extension modules can have different PiBotError constructors.
export function isPiBotError(value: unknown): value is PiBotError {
  if (typeof value !== "object" || value === null) return false;
  const error = value as Partial<PiBotError>;
  return error.name === "PiBotError" && typeof error.code === "string" && typeof error.message === "string";
}

export interface SessionFile {
  schema_version: 1;
  coordinator_terminal_id: string;
  active_team: string;
  updated_at: string;
}

export interface ProfileConfig {
  name: string;
  role: string;
  mode?: "readonly" | "edit";
  system_prompt?: string;
  model?: string;
  thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  isolation?: "none" | "worktree";
  can_spawn?: boolean;
}

export const PROFILE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "name",
  "role",
  "mode",
  "system_prompt",
  "model",
  "thinking",
  "isolation",
  "can_spawn",
]);

export const PROFILE_THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export interface PresetBotSpec {
  name: string;
  role: string;
  mode?: "readonly" | "edit";
  isolation?: "none" | "worktree";
  profile?: string;
  model?: string;
  thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  can_spawn?: boolean;
}

export interface TeamPreset {
  name: string;
  description: string;
  bots: PresetBotSpec[];
  source: "builtin" | "custom";
}

export const PRESET_ALLOWED_KEYS: ReadonlySet<string> = new Set(["name", "description", "bots"]);
export const PRESET_BOT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "name",
  "role",
  "mode",
  "isolation",
  "profile",
  "model",
  "thinking",
  "can_spawn",
]);

export interface BotRecord {
  name: string;
  hc_name: string;
  terminal_id: string | null;
  core_id: string;
  role: string;
  mode: "readonly" | "edit";
  profile: string | null;
  model: string | null;
  thinking: string | null;
  can_spawn: boolean;
  isolation: "none" | "worktree";
  cwd: string;
  worktree_path: string | null;
  child_cwd: string | null;
  worktree_identity?: string;
  base_head: string | null;
  repo_root: string | null;
  managed: boolean;
  status: "starting" | "live" | "stopped" | "crashed" | "cleanup_pending";
  instance_id?: string | null;
  current_task_id: string | null;
  last_active_at: string;
  created_at: string;
}

export interface TeamFile {
  schema_version: 1;
  team: string;
  status: "active" | "closing" | "closed";
  team_epoch?: number;
  core_id: string;
  coordinator_terminal_id: string;
  space_id: string | null;
  control_tab_id: string | null;
  control_terminal_id: string | null;
  managed: boolean;
  cwd: string;
  bots: Record<string, BotRecord>;
  pair_guard_reset_at: Record<string, string>;
  created_at: string;
  updated_at: string;
}

export type TaskStatus =
  | "pending"
  | "in_progress"
  | "review"
  | "blocked"
  | "done"
  | "cancelled";

export interface TaskFile {
  schema_version: 1;
  id: string;
  team: string;
  title: string;
  description: string;
  assignee: string | null;
  depends_on: string[];
  status: TaskStatus;
  pending_notify: boolean;
  dispatch_version?: number;
  pending_dispatch?: {
    message_id: string;
    ts_ms: number;
    target: string;
    target_instance_id: string | null;
    dispatch_version: number;
  } | null;
  guard_reset_at: string | null;
  status_or_artifact_updated_at: string;
  notes: Array<{ ts: string; by: string; text: string }>;
  artifacts: string[];
  created_at: string;
  updated_at: string;
}

export type MessageType =
  | "task"
  | "reply"
  | "question"
  | "handoff"
  | "status"
  | "blocked";

export interface BotMessage {
  schema_version: 1;
  id: string;
  ts_ms: number;
  ts: string;
  team: string;
  from_member: string;
  to_member: string;
  thread_id: string;
  task_id: string | null;
  reply_to: string | null;
  type: MessageType;
  body: string;
  artifacts: string[];
  hop: number;
  max_hops: number;
  non_cascading: boolean;
}

export interface ReadStateFile {
  schema_version: 1;
  member: string;
  read_ids: string[];
  updated_at: string;
}

export interface EventFile {
  schema_version: 1;
  id: string;
  ts_ms: number;
  ts: string;
  team: string;
  kind: "team" | "bot" | "task" | "mail" | "alert";
  actor: string;
  target: string | null;
  task_id: string | null;
  summary: Record<string, unknown>;
}

export interface InboxInput {
  unread_only?: boolean;
  task_id?: string;
  message_id?: string;
  body_offset?: number;
  mark_read?: boolean;
  limit?: number;
}

export type InboxMessage = BotMessage & {
  truncated?: boolean;
  next_offset?: number;
  total_bytes?: number;
};

export interface InboxResult {
  ok: boolean;
  team: string;
  member: string;
  messages: InboxMessage[];
  marked_read_count: number;
  remaining_unread: number;
}

export interface SendMessageInput {
  id?: string;
  ts_ms?: number;
  from_member?: string;
  from?: string;
  to?: string;
  to_member?: string;
  body: string;
  type?: MessageType;
  task_id?: string | null;
  reply_to?: string | null;
  artifacts?: string[];
  thread_id?: string;
  hop?: number;
  max_hops?: number;
  non_cascading?: boolean;
}

export interface SendMessageResult {
  ok: true;
  team: string;
  message_ids: string[];
  messages: BotMessage[];
  thread_id: string;
  hop: number;
  targets: string[];
}

export interface EventInput {
  kind: EventFile["kind"];
  actor: string;
  target?: string | null;
  task_id?: string | null;
  summary?: Record<string, unknown>;
  ts_ms?: number;
}

export interface CliFsOptions {
  renameSync?: (oldPath: string, newPath: string) => void;
}

export interface StoreOptions {
  root?: string;
  fs?: CliFsOptions;
  now?: () => number;
  sleep?: (ms: number) => void;
  random?: () => number;
  maxRenameRetries?: number;
  renameRetryMinMs?: number;
  renameRetryMaxMs?: number;
  readRetryDelayMs?: number;
  lockTimeoutMs?: number;
  lockTtlMs?: number;
  emptyLockGraceMs?: number;
  lockPollMinMs?: number;
  lockPollMaxMs?: number;
  pid?: number;
  pidAlive?: (pid: number) => boolean;
}

export interface LockOptions {
  timeoutMs?: number;
  ttlMs?: number;
  emptyGraceMs?: number;
  pollMinMs?: number;
  pollMaxMs?: number;
  now?: () => number;
  sleep?: (ms: number) => void;
  random?: () => number;
  pid?: number;
  pidAlive?: (pid: number) => boolean;
}

export interface AcquiredLock {
  lockPath: string;
  token: string;
  pid: number;
  acquiredAt: number;
}

function defaultSleep(ms: number): void {
  const delay = Math.max(0, Math.trunc(ms));
  if (delay <= 0) return;
  const view = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(view, 0, 0, delay);
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === "object" && err !== null && "code" in err;
}

function randomBetween(min: number, max: number, random: () => number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.floor(lo + random() * (hi - lo + 1));
}

function isPidAliveDefault(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (isErrno(err) && err.code === "ESRCH") return false;
    // EPERM means the process exists but we cannot signal it.
    return true;
  }
}

export function resolveBotRoot(root?: string): string {
  const chosen = root ?? process.env[PI_BOT_ROOT_ENV] ?? path.join(os.homedir(), ".pi", "bots");
  return path.resolve(chosen);
}

function assertIdentifier(value: unknown, re: RegExp, label: string): string {
  if (typeof value !== "string" || !re.test(value)) {
    throw new PiBotError(`Invalid ${label}: ${JSON.stringify(value)}`, "invalid_input");
  }
  return value;
}

export function validateTeamName(team: unknown): string {
  return assertIdentifier(team, TEAM_RE, "team name");
}

export function validateMemberName(member: unknown): string {
  if (member === "coordinator") return member;
  const name = assertIdentifier(member, MEMBER_NAME_RE, "member name");
  if (name === "all" || name === "dashboard" || name === "control") {
    throw new PiBotError(`Reserved member name: ${name}`, "invalid_input");
  }
  return name;
}

export function validateBotName(name: unknown): string {
  const valid = assertIdentifier(name, BOT_NAME_RE, "bot name");
  if (RESERVED_BOT_NAMES.has(valid)) {
    throw new PiBotError(`Reserved bot name: ${valid}`, "invalid_input");
  }
  return valid;
}

export function validateProfileName(profile: unknown): string {
  return assertIdentifier(profile, PROFILE_RE, "profile name");
}

export function validatePresetName(preset: unknown): string {
  return assertIdentifier(preset, PRESET_RE, "preset name");
}

export function validatePresetConfig(raw: unknown, expectedName?: string): TeamPreset {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PiBotError("Preset JSON must be an object", "invalid_input");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!PRESET_ALLOWED_KEYS.has(key)) {
      throw new PiBotError(`Unknown preset field: ${key}`, "invalid_input");
    }
  }
  const name = validatePresetName(obj.name);
  if (expectedName !== undefined && name !== expectedName) {
    throw new PiBotError(
      `Preset name mismatch: file ${expectedName}.json declares ${name}`,
      "invalid_input",
    );
  }
  const description = obj.description === undefined ? "" : obj.description;
  if (typeof description !== "string") {
    throw new PiBotError("Preset description must be a string", "invalid_input");
  }
  if (!Array.isArray(obj.bots) || obj.bots.length === 0) {
    throw new PiBotError("Preset bots must be a non-empty array", "invalid_input");
  }
  if (obj.bots.length > 6) {
    throw new PiBotError("Preset cannot define more than 6 bots", "invalid_input");
  }
  const seen = new Set<string>();
  const bots: PresetBotSpec[] = [];
  for (const entry of obj.bots) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new PiBotError("Preset bot entry must be an object", "invalid_input");
    }
    const botObj = entry as Record<string, unknown>;
    for (const key of Object.keys(botObj)) {
      if (!PRESET_BOT_ALLOWED_KEYS.has(key)) {
        throw new PiBotError(`Unknown preset bot field: ${key}`, "invalid_input");
      }
    }
    const botName = validateBotName(botObj.name);
    if (seen.has(botName)) {
      throw new PiBotError(`Duplicate bot name in preset ${name}: ${botName}`, "invalid_input");
    }
    seen.add(botName);
    if (typeof botObj.role !== "string" || botObj.role.trim() === "") {
      throw new PiBotError(`Preset bot ${botName} requires a non-empty role`, "invalid_input");
    }
    const spec: PresetBotSpec = { name: botName, role: botObj.role.trim() };
    if (botObj.mode !== undefined) {
      if (botObj.mode !== "readonly" && botObj.mode !== "edit") {
        throw new PiBotError(`Invalid preset bot mode: ${String(botObj.mode)}`, "invalid_input");
      }
      spec.mode = botObj.mode;
    }
    if (botObj.isolation !== undefined) {
      if (botObj.isolation !== "none" && botObj.isolation !== "worktree") {
        throw new PiBotError(`Invalid preset bot isolation: ${String(botObj.isolation)}`, "invalid_input");
      }
      spec.isolation = botObj.isolation;
    }
    if (botObj.profile !== undefined) {
      spec.profile = validateProfileName(botObj.profile);
    }
    if (spec.mode === undefined && spec.profile === undefined) {
      throw new PiBotError(
        `Preset bot ${botName} must explicitly specify mode ("readonly" | "edit") when profile is omitted`,
        "invalid_input",
      );
    }
    if (botObj.model !== undefined) {
      if (typeof botObj.model !== "string" || !botObj.model.trim()) {
        throw new PiBotError("Preset bot model must be a non-empty string", "invalid_input");
      }
      spec.model = botObj.model.trim();
    }
    if (botObj.thinking !== undefined) {
      if (typeof botObj.thinking !== "string" || !PROFILE_THINKING_LEVELS.has(botObj.thinking)) {
        throw new PiBotError(`Invalid preset bot thinking: ${String(botObj.thinking)}`, "invalid_input");
      }
      spec.thinking = botObj.thinking as PresetBotSpec["thinking"];
    }
    if (botObj.can_spawn !== undefined) {
      if (typeof botObj.can_spawn !== "boolean") {
        throw new PiBotError("Preset bot can_spawn must be a boolean", "invalid_input");
      }
      spec.can_spawn = botObj.can_spawn;
    }
    bots.push(spec);
  }
  return { name, description, bots, source: "custom" };
}

export function validateProfileConfig(raw: unknown, expectedName?: string): ProfileConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PiBotError("Profile JSON must be an object", "invalid_input");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!PROFILE_ALLOWED_KEYS.has(key)) {
      throw new PiBotError(`Unknown profile field: ${key}`, "invalid_input");
    }
  }
  const name = validateProfileName(obj.name);
  if (expectedName !== undefined && name !== expectedName) {
    throw new PiBotError(
      `Profile name mismatch: file ${expectedName}.json declares ${name}`,
      "invalid_input",
    );
  }
  if (typeof obj.role !== "string" || obj.role.trim() === "") {
    throw new PiBotError("Profile role must be a non-empty string", "invalid_input");
  }
  const profile: ProfileConfig = { name, role: obj.role };
  if (obj.mode !== undefined) {
    if (obj.mode !== "readonly" && obj.mode !== "edit") {
      throw new PiBotError(`Invalid profile mode: ${String(obj.mode)}`, "invalid_input");
    }
    profile.mode = obj.mode;
  }
  if (obj.system_prompt !== undefined) {
    if (typeof obj.system_prompt !== "string") {
      throw new PiBotError("Profile system_prompt must be a string", "invalid_input");
    }
    profile.system_prompt = obj.system_prompt;
  }
  if (obj.model !== undefined) {
    if (typeof obj.model !== "string") {
      throw new PiBotError("Profile model must be a string", "invalid_input");
    }
    profile.model = obj.model;
  }
  if (obj.thinking !== undefined) {
    if (typeof obj.thinking !== "string" || !PROFILE_THINKING_LEVELS.has(obj.thinking)) {
      throw new PiBotError(`Invalid profile thinking level: ${String(obj.thinking)}`, "invalid_input");
    }
    profile.thinking = obj.thinking as ProfileConfig["thinking"];
  }
  if (obj.isolation !== undefined) {
    if (obj.isolation !== "none" && obj.isolation !== "worktree") {
      throw new PiBotError(`Invalid profile isolation: ${String(obj.isolation)}`, "invalid_input");
    }
    profile.isolation = obj.isolation;
  }
  if (obj.can_spawn !== undefined) {
    if (typeof obj.can_spawn !== "boolean") {
      throw new PiBotError("Profile can_spawn must be a boolean", "invalid_input");
    }
    profile.can_spawn = obj.can_spawn;
  }
  return profile;
}

export function validateTaskId(taskId: unknown): string {
  return assertIdentifier(taskId, TASK_ID_RE, "task id");
}

export function validateMessageId(messageId: unknown): string {
  return assertIdentifier(messageId, MESSAGE_ID_RE, "message id");
}

export function validateSafeFileId(value: unknown, label = "file id"): string {
  return assertIdentifier(value, SAFE_FILE_ID_RE, label);
}

export function buildHcBotName(team: string, name: string): string {
  validateTeamName(team);
  validateBotName(name);
  const hcName = `bot-${team}-${name}`;
  if (hcName.length > 32) {
    throw new PiBotError(`hc bot name exceeds 32 chars: ${hcName}`, "invalid_input");
  }
  return hcName;
}

export function isSystemBlockedAlert(message: Pick<BotMessage, "type" | "non_cascading">): boolean {
  return message.type === "blocked" && message.non_cascading === true;
}

const RECLAIM_LOCK_TTL_MS = 2000;

function isRetryableRenameError(err: unknown): boolean {
  if (!isErrno(err)) return false;
  return err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES";
}

interface LockInspection {
  exists: boolean;
  stale: boolean;
  token: string | null;
  kind: "missing" | "empty" | "parsed" | "unreadable";
  pid: number | null;
  age_ms: number | null;
}

function inspectLockState(
  lockPath: string,
  nowMs: number,
  ttlMs: number,
  emptyGraceMs: number,
  pidAlive: (pid: number) => boolean,
): LockInspection {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch (err) {
    if (isErrno(err) && err.code === "ENOENT") {
      return { exists: false, stale: false, token: null, kind: "missing", pid: null, age_ms: null };
    }
    return { exists: true, stale: false, token: null, kind: "unreadable", pid: null, age_ms: null };
  }
  let raw = "";
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (err) {
    if (isErrno(err) && err.code === "ENOENT") {
      return { exists: false, stale: false, token: null, kind: "missing", pid: null, age_ms: null };
    }
    return { exists: true, stale: false, token: null, kind: "unreadable", pid: null, age_ms: null };
  }
  let parsed: { pid?: unknown; token?: unknown; acquired_at?: unknown } | null = null;
  if (raw.trim() !== "") {
    try {
      const value = JSON.parse(raw);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsed = value as { pid?: unknown; token?: unknown; acquired_at?: unknown };
      }
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed.pid !== "number" || typeof parsed.acquired_at !== "number") {
    const age = nowMs - stat.mtimeMs;
    return {
      exists: true,
      stale: age > emptyGraceMs,
      token: null,
      kind: "empty",
      pid: null,
      age_ms: age,
    };
  }
  const age = nowMs - parsed.acquired_at;
  return {
    exists: true,
    stale: age > ttlMs || !pidAlive(parsed.pid),
    token: typeof parsed.token === "string" ? parsed.token : null,
    kind: "parsed",
    pid: parsed.pid,
    age_ms: age,
  };
}

function sameObservedLockState(current: LockInspection, observed: LockInspection): boolean {
  if (!current.exists || !current.stale) return false;
  if (current.kind !== observed.kind) return false;
  return observed.token === null ? current.token === null : current.token === observed.token;
}

function reclaimStaleGuard(
  guardPath: string,
  guardState: LockInspection,
  context: {
    nowMs: number;
    pid: number;
    pidAlive: (pid: number) => boolean;
  },
): boolean {
  const claimPath = `${guardPath}.stale.${context.pid}.${randomUUID().slice(0, 8)}`;
  try {
    fs.renameSync(guardPath, claimPath);
  } catch (err) {
    if (isErrno(err) && (err.code === "ENOENT" || isRetryableRenameError(err))) return false;
    throw new PiBotError(
      `Failed to reclaim stale guard lock ${guardPath}: ${err instanceof Error ? err.message : String(err)}`,
      "storage_error",
      { guardPath },
    );
  }
  try {
    const claimed = inspectLockState(
      claimPath,
      context.nowMs,
      RECLAIM_LOCK_TTL_MS,
      RECLAIM_LOCK_TTL_MS,
      context.pidAlive,
    );
    if (sameObservedLockState(claimed, guardState)) {
      try {
        fs.unlinkSync(claimPath);
      } catch (err) {
        if (!isErrno(err) || err.code !== "ENOENT") {
          // The claim is already isolated from guardPath; leave cleanup best-effort.
        }
      }
      return true;
    }
    // The observed stale guard was already replaced; preserve the newer guard if possible.
    try {
      if (!fs.existsSync(guardPath)) {
        fs.renameSync(claimPath, guardPath);
      }
    } catch {
      // best effort restore
    }
    return false;
  } finally {
    try {
      if (fs.existsSync(claimPath)) fs.unlinkSync(claimPath);
    } catch {
      // best effort claim cleanup
    }
  }
}

function tryAcquireReclaimGuard(
  lockPath: string,
  context: {
    nowMs: number;
    pid: number;
    pidAlive: (pid: number) => boolean;
    sleep: (ms: number) => void;
  },
): AcquiredLock | null {
  const guardPath = `${lockPath}.reclaim.lock`;
  const guardToken = randomUUID();
  const acquiredAt = context.nowMs;
  let fd: number | null = null;
  let created = false;
  try {
    fd = fs.openSync(guardPath, "wx");
    created = true;
    const payload = JSON.stringify({
      pid: context.pid,
      token: guardToken,
      acquired_at: acquiredAt,
    });
    fs.writeSync(fd, payload);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    return { lockPath: guardPath, token: guardToken, pid: context.pid, acquiredAt };
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    if (created) {
      // Never bare-unlink the guard; use token-checked release even on partial creation.
      try {
        releaseFileLock(
          { lockPath: guardPath, token: guardToken, pid: context.pid, acquiredAt },
          { sleep: context.sleep },
        );
      } catch {
        // best effort cleanup
      }
    }
    if (!isErrno(err)) {
      throw new PiBotError(
        `Failed to acquire reclaim lock for ${lockPath}: ${err instanceof Error ? err.message : String(err)}`,
        "storage_error",
        { lockPath },
      );
    }
    if (err.code === "EEXIST") {
      const guardState = inspectLockState(
        guardPath,
        context.nowMs,
        RECLAIM_LOCK_TTL_MS,
        RECLAIM_LOCK_TTL_MS,
        context.pidAlive,
      );
      if (guardState.exists && guardState.stale) {
        reclaimStaleGuard(guardPath, guardState, context);
      }
      return null;
    }
    if (isRetryableRenameError(err)) return null;
    throw new PiBotError(
      `Failed to acquire reclaim lock for ${lockPath}: ${err instanceof Error ? err.message : String(err)}`,
      "storage_error",
      { lockPath },
    );
  }
}

export function acquireFileLock(lockPath: string, options: LockOptions = {}): AcquiredLock {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const pid = options.pid ?? process.pid;
  const pidAlive = options.pidAlive ?? isPidAliveDefault;
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const ttlMs = options.ttlMs ?? LOCK_TTL_MS;
  const emptyGraceMs = options.emptyGraceMs ?? EMPTY_LOCK_GRACE_MS;
  const pollMinMs = options.pollMinMs ?? LOCK_POLL_MIN_MS;
  const pollMaxMs = options.pollMaxMs ?? LOCK_POLL_MAX_MS;

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = now() + timeoutMs;

  for (;;) {
    const token = randomUUID();
    const acquiredAt = now();
    let retryableBusy = false;
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        const payload = JSON.stringify({ pid, token, acquired_at: acquiredAt });
        fs.writeSync(fd, payload);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return { lockPath, token, pid, acquiredAt };
    } catch (err) {
      if (!isErrno(err)) {
        throw new PiBotError(
          `Failed to acquire lock ${lockPath}: ${err instanceof Error ? err.message : String(err)}`,
          "storage_error",
          { lockPath },
        );
      }
      if (err.code === "EEXIST") {
        // Normal contention; inspect the lock below.
      } else if (isRetryableRenameError(err)) {
        retryableBusy = true;
      } else {
        throw new PiBotError(
          `Failed to acquire lock ${lockPath}: ${err instanceof Error ? err.message : String(err)}`,
          "storage_error",
          { lockPath },
        );
      }
    }

    if (now() >= deadline) {
      const timedOut = inspectLockState(lockPath, now(), ttlMs, emptyGraceMs, pidAlive);
      const details: Record<string, unknown> = { lockPath };
      if (timedOut.pid !== null) details.holder_pid = timedOut.pid;
      if (timedOut.age_ms !== null) details.age_ms = timedOut.age_ms;
      throw new PiBotError(`Timed out acquiring lock: ${lockPath}`, "lock_timeout", details);
    }
    if (retryableBusy) {
      sleep(randomBetween(pollMinMs, pollMaxMs, random));
      continue;
    }

    const inspection = inspectLockState(lockPath, now(), ttlMs, emptyGraceMs, pidAlive);
    if (!inspection.exists) continue;
    if (!inspection.stale) {
      sleep(randomBetween(pollMinMs, pollMaxMs, random));
      continue;
    }

    const guardLock = tryAcquireReclaimGuard(lockPath, {
      nowMs: now(),
      pid,
      pidAlive,
      sleep,
    });
    if (!guardLock) {
      sleep(randomBetween(pollMinMs, pollMaxMs, random));
      continue;
    }

    let reclaimed = false;
    try {
      // Re-read while holding the sibling reclaim lock; only unlink if still stale
      // with the exact same token/state observed before reclaiming.
      const current = inspectLockState(lockPath, now(), ttlMs, emptyGraceMs, pidAlive);
      if (sameObservedLockState(current, inspection)) {
        try {
          fs.unlinkSync(lockPath);
          reclaimed = true;
        } catch (err) {
          if (isErrno(err) && err.code === "ENOENT") reclaimed = true;
        }
      }
    } finally {
      // Token-checked release: a successor guard created after TTL takeover is never deleted.
      releaseFileLock(guardLock, { sleep });
    }
    if (reclaimed) continue;
    sleep(randomBetween(pollMinMs, pollMaxMs, random));
  }
}

export function releaseFileLock(lock: AcquiredLock, options: Pick<LockOptions, "sleep"> = {}): boolean {
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 0; attempt < 8; attempt++) {
    let verified = false;
    try {
      const raw = fs.readFileSync(lock.lockPath, "utf8");
      const parsed = JSON.parse(raw) as { token?: unknown };
      if (parsed.token !== lock.token) {
        return false;
      }
      verified = true;
    } catch (err) {
      if (isRetryableRenameError(err) && attempt < 7) {
        sleep(10 * (attempt + 1));
        continue;
      }
      return false;
    }
    if (!verified) return false;
    try {
      fs.unlinkSync(lock.lockPath);
      return true;
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") return false;
      if (isRetryableRenameError(err) && attempt < 7) {
        sleep(10 * (attempt + 1));
        continue;
      }
      return false;
    }
  }
  return false;
}

export function withFileLock<T>(
  lockPath: string,
  fn: () => T,
  options: LockOptions = {},
): T {
  const lock = acquireFileLock(lockPath, options);
  try {
    return fn();
  } finally {
    releaseFileLock(lock, { sleep: options.sleep });
  }
}

function isIgnoredDirEntry(name: string): boolean {
  return name.includes(".tmp.") || name.endsWith(".lock") || name.includes(".reclaim.");
}

export class BotStore {
  root: string;
  maxRenameRetries: number;
  renameRetryMinMs: number;
  renameRetryMaxMs: number;
  readRetryDelayMs: number;
  lockOptions: LockOptions;
  renameSyncImpl: (oldPath: string, newPath: string) => void;
  now: () => number;
  sleep: (ms: number) => void;
  random: () => number;

  constructor(options: string | StoreOptions = {}) {
    const opts: StoreOptions = typeof options === "string" ? { root: options } : options;
    this.root = resolveBotRoot(opts.root);
    this.renameSyncImpl = opts.fs?.renameSync ?? fs.renameSync;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
    this.random = opts.random ?? Math.random;
    this.maxRenameRetries = opts.maxRenameRetries ?? RENAME_MAX_RETRIES;
    this.renameRetryMinMs = opts.renameRetryMinMs ?? RENAME_RETRY_MIN_MS;
    this.renameRetryMaxMs = opts.renameRetryMaxMs ?? RENAME_RETRY_MAX_MS;
    this.readRetryDelayMs = opts.readRetryDelayMs ?? READ_RETRY_DELAY_MS;
    this.lockOptions = {
      timeoutMs: opts.lockTimeoutMs,
      ttlMs: opts.lockTtlMs,
      emptyGraceMs: opts.emptyLockGraceMs,
      pollMinMs: opts.lockPollMinMs,
      pollMaxMs: opts.lockPollMaxMs,
      now: this.now,
      sleep: this.sleep,
      random: this.random,
      pid: opts.pid,
      pidAlive: opts.pidAlive,
    };
  }

  sessionsDir(): string {
    return path.join(this.root, "sessions");
  }

  profilesDir(): string {
    return path.join(this.root, "profiles");
  }

  presetsDir(): string {
    return path.join(this.root, "presets");
  }

  memoryDir(): string {
    return path.join(this.root, "memory");
  }

  teamsDir(): string {
    return path.join(this.root, "teams");
  }

  sessionPath(terminalId: string): string {
    const id = validateSafeFileId(terminalId, "coordinator terminal id");
    const target = path.join(this.sessionsDir(), `${id}.json`);
    if (!isInside(this.root, target)) {
      throw new PiBotError(`Session path escapes root: ${terminalId}`, "invalid_input");
    }
    return target;
  }

  teamDir(team: string): string {
    const t = validateTeamName(team);
    const dir = path.join(this.teamsDir(), t);
    if (!isInside(this.root, dir)) {
      throw new PiBotError(`Team path escapes root: ${team}`, "invalid_input");
    }
    return dir;
  }

  teamJsonPath(team: string): string {
    return path.join(this.teamDir(team), "team.json");
  }

  teamLockPath(team: string): string {
    return `${this.teamJsonPath(team)}.lock`;
  }

  tasksDir(team: string): string {
    return path.join(this.teamDir(team), "tasks");
  }

  taskPath(team: string, taskId: string): string {
    const id = validateTaskId(taskId);
    const target = path.join(this.tasksDir(team), `${id}.json`);
    if (!isInside(this.teamsDir(), target)) {
      throw new PiBotError(`Task path escapes teams root: ${taskId}`, "invalid_input");
    }
    return target;
  }

  dagLockPath(team: string): string {
    return path.join(this.tasksDir(team), ".dag.lock");
  }

  mailboxesDir(team: string): string {
    return path.join(this.teamDir(team), "mailboxes");
  }

  mailboxDir(team: string, member: string): string {
    const m = validateMemberName(member);
    const dir = path.join(this.mailboxesDir(team), m);
    if (!isInside(this.root, dir)) {
      throw new PiBotError(`Mailbox path escapes root: ${member}`, "invalid_input");
    }
    return dir;
  }

  readDir(team: string): string {
    return path.join(this.teamDir(team), "read");
  }

  readStatePath(team: string, member: string): string {
    const m = validateMemberName(member);
    const target = path.join(this.readDir(team), `${m}.json`);
    if (!isInside(this.root, target)) {
      throw new PiBotError(`Read-state path escapes root: ${member}`, "invalid_input");
    }
    return target;
  }

  eventsDir(team: string): string {
    return path.join(this.teamDir(team), "events");
  }

  ensureLayout(team?: string): void {
    fs.mkdirSync(this.root, { recursive: true });
    fs.mkdirSync(this.sessionsDir(), { recursive: true });
    fs.mkdirSync(this.profilesDir(), { recursive: true });
    fs.mkdirSync(path.join(this.memoryDir(), "profiles"), { recursive: true });
    fs.mkdirSync(path.join(this.memoryDir(), "teams"), { recursive: true });
    fs.mkdirSync(this.teamsDir(), { recursive: true });
    if (team !== undefined) {
      validateTeamName(team);
      fs.mkdirSync(this.tasksDir(team), { recursive: true });
      fs.mkdirSync(this.mailboxesDir(team), { recursive: true });
      fs.mkdirSync(this.readDir(team), { recursive: true });
      fs.mkdirSync(this.eventsDir(team), { recursive: true });
    }
  }

  // ---- profiles & memory ----

  profilePath(profile: string): string {
    const valid = validateProfileName(profile);
    const target = path.join(this.profilesDir(), `${valid}.json`);
    if (!isInside(this.root, target)) {
      throw new PiBotError(`Profile path escapes root: ${profile}`, "invalid_input");
    }
    return target;
  }

  loadProfile(profile: string): ProfileConfig {
    const valid = validateProfileName(profile);
    const file = this.profilePath(valid);
    let realFile: string;
    try {
      realFile = fs.realpathSync.native(file);
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") {
        throw new PiBotError(`Profile not found: ${valid}`, "not_found", { profile: valid });
      }
      throw new PiBotError(
        `Failed to resolve profile ${valid}: ${err instanceof Error ? err.message : String(err)}`,
        "storage_error",
        { profile: valid },
      );
    }
    if (!isInside(this.root, realFile)) {
      throw new PiBotError(`Profile path escapes root via symlink: ${valid}`, "invalid_input", {
        profile: valid,
      });
    }
    let text: string;
    try {
      text = fs.readFileSync(realFile, "utf8");
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") {
        throw new PiBotError(`Profile not found: ${valid}`, "not_found", { profile: valid });
      }
      throw new PiBotError(
        `Failed to read profile ${valid}: ${err instanceof Error ? err.message : String(err)}`,
        "storage_error",
        { profile: valid },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new PiBotError(`Invalid JSON in profile ${valid}`, "invalid_input", { profile: valid });
    }
    return validateProfileConfig(parsed, valid);
  }

  presetPath(preset: string): string {
    const valid = validatePresetName(preset);
    const target = path.join(this.presetsDir(), `${valid}.json`);
    if (!isInside(this.root, target)) {
      throw new PiBotError(`Preset path escapes root: ${preset}`, "invalid_input");
    }
    return target;
  }

  loadCustomPreset(preset: string): TeamPreset {
    const valid = validatePresetName(preset);
    const file = this.presetPath(valid);
    let realPresetsDir: string;
    try {
      realPresetsDir = fs.realpathSync.native(this.presetsDir());
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") {
        throw new PiBotError(`Preset not found: ${valid}`, "not_found", { preset: valid });
      }
      throw new PiBotError(
        `Failed to resolve presets directory: ${err instanceof Error ? err.message : String(err)}`,
        "storage_error",
        { preset: valid },
      );
    }
    let realFile: string;
    try {
      realFile = fs.realpathSync.native(file);
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") {
        throw new PiBotError(`Preset not found: ${valid}`, "not_found", { preset: valid });
      }
      throw new PiBotError(
        `Failed to resolve preset ${valid}: ${err instanceof Error ? err.message : String(err)}`,
        "storage_error",
        { preset: valid },
      );
    }
    if (!isInside(realPresetsDir, realFile)) {
      throw new PiBotError(`Preset path escapes presets directory via symlink: ${valid}`, "invalid_input", {
        preset: valid,
      });
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(realFile);
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") {
        throw new PiBotError(`Preset not found: ${valid}`, "not_found", { preset: valid });
      }
      throw new PiBotError(
        `Failed to stat preset ${valid}: ${err instanceof Error ? err.message : String(err)}`,
        "storage_error",
        { preset: valid },
      );
    }
    if (!stat.isFile()) {
      throw new PiBotError(`Preset ${valid} must be a regular file`, "invalid_input", { preset: valid });
    }
    if (stat.size > MAX_PRESET_FILE_BYTES) {
      throw new PiBotError(
        `Preset ${valid} exceeds ${MAX_PRESET_FILE_BYTES} bytes (${stat.size}B)`,
        "invalid_input",
        { preset: valid, size: stat.size, limit: MAX_PRESET_FILE_BYTES },
      );
    }
    let text: string;
    try {
      text = fs.readFileSync(realFile, "utf8");
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") {
        throw new PiBotError(`Preset not found: ${valid}`, "not_found", { preset: valid });
      }
      throw new PiBotError(
        `Failed to read preset ${valid}: ${err instanceof Error ? err.message : String(err)}`,
        "storage_error",
        { preset: valid },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new PiBotError(`Invalid JSON in preset ${valid}`, "invalid_input", { preset: valid });
    }
    return validatePresetConfig(parsed, valid);
  }

  listCustomPresets(): TeamPreset[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.presetsDir());
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") return [];
      throw err;
    }
    const presets: TeamPreset[] = [];
    for (const entry of entries.sort()) {
      if (isIgnoredDirEntry(entry) || !entry.endsWith(".json")) continue;
      const name = entry.slice(0, -".json".length);
      try {
        presets.push(this.loadCustomPreset(name));
      } catch {
        // Skip invalid/corrupt custom presets during listing; explicit load still fails closed.
      }
    }
    return presets;
  }

  memoryPath(team: string, name: string, profile?: string | null): string {
    validateTeamName(team);
    validateBotName(name);
    let target: string;
    if (profile !== undefined && profile !== null) {
      const validProfile = validateProfileName(profile);
      target = path.join(this.memoryDir(), "profiles", validProfile, "MEMORY.md");
    } else {
      target = path.join(this.memoryDir(), "teams", team, name, "MEMORY.md");
    }
    if (!isInside(this.root, target)) {
      throw new PiBotError(`Memory path escapes root: ${name}`, "invalid_input");
    }
    return target;
  }

  readMemory(
    team: string,
    name: string,
    profile?: string | null,
  ): { path: string; exists: boolean; text: string; truncated: boolean; bytes: number } {
    const file = this.memoryPath(team, name, profile);
    let realFile: string;
    try {
      realFile = fs.realpathSync.native(file);
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") {
        return { path: file, exists: false, text: "", truncated: false, bytes: 0 };
      }
      throw new PiBotError(
        `Failed to resolve memory ${file}: ${err instanceof Error ? err.message : String(err)}`,
        "storage_error",
        { file },
      );
    }
    if (!isInside(this.root, realFile)) {
      throw new PiBotError(`Memory path escapes root via symlink: ${name}`, "invalid_input", {
        file,
      });
    }
    let raw: string;
    try {
      raw = fs.readFileSync(realFile, "utf8");
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") {
        return { path: file, exists: false, text: "", truncated: false, bytes: 0 };
      }
      throw new PiBotError(
        `Failed to read memory ${file}: ${err instanceof Error ? err.message : String(err)}`,
        "storage_error",
        { file },
      );
    }
    const bytes = utf8ByteLength(raw);
    if (bytes <= MAX_MEMORY_BYTES) {
      return { path: file, exists: true, text: raw, truncated: false, bytes };
    }
    const suffix = "\n[truncated to 8 KB]";
    const budget = Math.max(0, MAX_MEMORY_BYTES - utf8ByteLength(suffix));
    const slice = sliceUtf8ByBytes(raw, 0, budget);
    const text = `${slice.text}${suffix}`;
    return { path: file, exists: true, text, truncated: true, bytes };
  }

  // ---- generic JSON helpers ----

  readJsonFile<T>(file: string): T | null {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const text = fs.readFileSync(file, "utf8");
        return JSON.parse(text) as T;
      } catch (err) {
        if (
          attempt === 0 &&
          ((isErrno(err) && err.code === "ENOENT") ||
            err instanceof SyntaxError ||
            isRetryableRenameError(err))
        ) {
          this.sleep(this.readRetryDelayMs);
          continue;
        }
        if (isErrno(err) && err.code === "ENOENT") return null;
        if (err instanceof SyntaxError) {
          throw new PiBotError(`Corrupt JSON in ${file}`, "storage_error", { file });
        }
        throw new PiBotError(
          `Failed to read ${file}: ${err instanceof Error ? err.message : String(err)}`,
          "storage_error",
          { file },
        );
      }
    }
    return null;
  }

  private renameWithRetry(from: string, to: string): void {
    let retries = 0;
    for (;;) {
      try {
        this.renameSyncImpl(from, to);
        return;
      } catch (err) {
        if (!isRetryableRenameError(err) || retries >= this.maxRenameRetries) {
          throw new PiBotError(
            `Failed to rename ${from} -> ${to}: ${err instanceof Error ? err.message : String(err)}`,
            "storage_error",
            { from, to, code: isErrno(err) ? err.code : undefined, retries },
          );
        }
        retries++;
        this.sleep(randomBetween(this.renameRetryMinMs, this.renameRetryMaxMs, this.random));
      }
    }
  }

  writeJsonAtomic(file: string, value: unknown, space: number = 2): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = path.join(
      path.dirname(file),
      `${path.basename(file)}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`,
    );
    const content = `${JSON.stringify(value, null, space)}\n`;
    try {
      const fd = fs.openSync(tmp, "w");
      try {
        fs.writeSync(fd, content, 0, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      this.renameWithRetry(tmp, file);
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup errors
      }
      if (isPiBotError(err)) throw err;
      throw new PiBotError(
        `Failed to write ${file}: ${err instanceof Error ? err.message : String(err)}`,
        "storage_error",
        { file },
      );
    }
  }

  // ---- locks ----

  withLockPath<T>(lockPath: string, fn: () => T): T {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    return withFileLock(lockPath, fn, this.lockOptions);
  }

  withTeamLock<T>(team: string, fn: () => T): T {
    return this.withLockPath(this.teamLockPath(team), fn);
  }

  withTaskLock<T>(team: string, taskId: string, fn: () => T): T {
    validateTaskId(taskId);
    return this.withLockPath(`${this.taskPath(team, taskId)}.lock`, fn);
  }

  withDagLock<T>(team: string, fn: () => T): T {
    return this.withLockPath(this.dagLockPath(team), fn);
  }

  // ---- sessions ----

  readSession(terminalId: string): SessionFile | null {
    return this.readJsonFile<SessionFile>(this.sessionPath(terminalId));
  }

  writeSession(session: SessionFile): void {
    validateSafeFileId(session.coordinator_terminal_id, "coordinator terminal id");
    validateTeamName(session.active_team);
    this.writeJsonAtomic(this.sessionPath(session.coordinator_terminal_id), {
      ...session,
      schema_version: 1,
    });
  }

  // ---- teams ----

  listTeams(): TeamFile[] {
    const dir = this.teamsDir();
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") return [];
      throw err;
    }
    const teams: TeamFile[] = [];
    for (const entry of entries.sort()) {
      if (isIgnoredDirEntry(entry) || !TEAM_RE.test(entry)) continue;
      const teamFile = this.readTeam(entry);
      if (teamFile) teams.push(teamFile);
    }
    return teams;
  }

  readTeam(team: string): TeamFile | null {
    const value = this.readJsonFile<TeamFile>(this.teamJsonPath(team));
    if (!value) return null;
    if (!value.bots || typeof value.bots !== "object") value.bots = {};
    if (!value.pair_guard_reset_at || typeof value.pair_guard_reset_at !== "object") {
      value.pair_guard_reset_at = {};
    }
    return value;
  }

  writeTeam(team: string, teamFile: TeamFile): void {
    this.withTeamLock(team, () => this.writeTeamUnlocked(team, teamFile));
  }

  private writeTeamUnlocked(team: string, teamFile: TeamFile): void {
    validateTeamName(team);
    this.writeJsonAtomic(this.teamJsonPath(team), {
      ...teamFile,
      schema_version: 1,
      team,
      bots: teamFile.bots ?? {},
      pair_guard_reset_at: teamFile.pair_guard_reset_at ?? {},
    });
  }

  updateTeam(team: string, updater: (current: TeamFile | null) => TeamFile): TeamFile {
    return this.withTeamLock(team, () => {
      const current = this.readTeam(team);
      const next = updater(current);
      this.writeTeamUnlocked(team, next);
      return next;
    });
  }

  /** Remove a closed team directory after verifying it sits strictly inside teamsDir. */
  pruneTeamDir(team: string): boolean {
    validateTeamName(team);
    const teamsRoot = path.resolve(this.teamsDir());
    const target = path.resolve(this.teamDir(team));
    if (target === teamsRoot || !target.startsWith(`${teamsRoot}${path.sep}`)) {
      throw new PiBotError(`Refusing to prune path outside teams dir: ${team}`, "invalid_input");
    }
    if (!fs.existsSync(target)) return false;
    fs.rmSync(target, { recursive: true, force: true });
    return true;
  }

  // ---- tasks ----

  readTask(team: string, taskId: string): TaskFile | null {
    return this.readJsonFile<TaskFile>(this.taskPath(team, taskId));
  }

  writeTask(team: string, taskId: string, task: TaskFile): void {
    validateTaskId(taskId);
    validateTeamName(team);
    this.withTaskLock(team, taskId, () => {
      this.writeTaskUnlocked(team, task, taskId);
    });
  }

  private writeTaskUnlocked(team: string, task: TaskFile, taskId: string): void {
    this.writeJsonAtomic(this.taskPath(team, taskId), {
      ...task,
      schema_version: 1,
      id: taskId,
      team,
    });
  }

  updateTask(
    team: string,
    taskId: string,
    updater: (current: TaskFile | null) => TaskFile,
  ): TaskFile {
    return this.withTaskLock(team, taskId, () => {
      const current = this.readTask(team, taskId);
      const next = updater(current);
      this.writeTaskUnlocked(team, next, taskId);
      return next;
    });
  }

  listTasks(team: string): TaskFile[] {
    const dir = this.tasksDir(team);
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") return [];
      throw err;
    }
    const tasks: TaskFile[] = [];
    for (const entry of entries.sort()) {
      if (isIgnoredDirEntry(entry)) continue;
      if (!entry.endsWith(".json")) continue;
      const id = entry.slice(0, -".json".length);
      if (!TASK_ID_RE.test(id)) continue;
      const task = this.readJsonFile<TaskFile>(path.join(dir, entry));
      if (task) tasks.push(task);
    }
    return tasks;
  }

  // ---- messages ----

  validateMessageShape(message: BotMessage): BotMessage {
    validateTeamName(message.team);
    validateMessageId(message.id);
    validateMemberName(message.from_member);
    validateMemberName(message.to_member);
    if (message.task_id !== null && message.task_id !== undefined) validateTaskId(message.task_id);
    if (message.reply_to !== null && message.reply_to !== undefined) validateMessageId(message.reply_to);
    if (typeof message.body !== "string") {
      throw new PiBotError("Message body must be a string", "invalid_input");
    }
    if (utf8ByteLength(message.body) > MAX_MESSAGE_BODY_BYTES) {
      throw new PiBotError(
        `Message body exceeds ${MAX_MESSAGE_BODY_BYTES} bytes UTF-8; write it to a file and pass artifacts instead`,
        "invalid_input",
        { bytes: utf8ByteLength(message.body), limit: MAX_MESSAGE_BODY_BYTES },
      );
    }
    if (!Array.isArray(message.artifacts)) {
      throw new PiBotError("Message artifacts must be an array", "invalid_input");
    }
    return message;
  }

  messageFileName(message: Pick<BotMessage, "ts_ms" | "id">): string {
    return `${String(message.ts_ms).padStart(15, "0")}_${message.id}.json`;
  }

  writeImmutableMessage(team: string, message: BotMessage): void {
    this.validateMessageShape(message);
    const dir = this.mailboxDir(team, message.to_member);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, this.messageFileName(message));
    if (!isInside(this.root, target)) {
      throw new PiBotError(`Message path escapes root: ${target}`, "invalid_input");
    }
    this.writeJsonAtomic(target, { ...message, schema_version: 1 });
  }

  private listMessageFiles(team: string, member: string): Array<{ name: string; file: string }> {
    const dir = this.mailboxDir(team, member);
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") return [];
      throw err;
    }
    return entries
      .filter((name) => !isIgnoredDirEntry(name) && name.endsWith(".json"))
      .filter((name) => /^\d+_msg_[0-9a-f-]{36}\.json$/.test(name))
      .sort()
      .map((name) => ({ name, file: path.join(dir, name) }));
  }

  listMessages(team: string, member: string): BotMessage[] {
    const out: BotMessage[] = [];
    for (const entry of this.listMessageFiles(team, member)) {
      const msg = this.readJsonFile<BotMessage>(entry.file);
      if (msg) out.push(msg);
    }
    return out;
  }

  listAllMessages(team: string): BotMessage[] {
    const root = this.mailboxesDir(team);
    let dirs: string[];
    try {
      dirs = fs.readdirSync(root);
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") return [];
      throw err;
    }
    const collected: Array<{ name: string; msg: BotMessage }> = [];
    for (const member of dirs.sort()) {
      if (isIgnoredDirEntry(member)) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(path.join(root, member));
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      if (!MEMBER_NAME_RE.test(member) && member !== "coordinator") continue;
      for (const entry of this.listMessageFiles(team, member)) {
        const msg = this.readJsonFile<BotMessage>(entry.file);
        if (msg) collected.push({ name: entry.name, msg });
      }
    }
    collected.sort((a, b) => {
      if (a.msg.ts_ms !== b.msg.ts_ms) return a.msg.ts_ms - b.msg.ts_ms;
      return a.name.localeCompare(b.name);
    });
    return collected.map((item) => item.msg);
  }

  findMessageById(team: string, messageId: string): BotMessage | null {
    validateMessageId(messageId);
    const mailboxRoot = this.mailboxesDir(team);
    let dirs: string[];
    try {
      dirs = fs.readdirSync(mailboxRoot);
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") return null;
      throw err;
    }
    for (const member of dirs.sort()) {
      if (isIgnoredDirEntry(member)) continue;
      const dir = path.join(mailboxRoot, member);
      let entries: string[];
      try {
        entries = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of entries.sort()) {
        if (isIgnoredDirEntry(name) || !name.endsWith(".json")) continue;
        if (!name.endsWith(`_${messageId}.json`)) continue;
        const msg = this.readJsonFile<BotMessage>(path.join(dir, name));
        if (msg && msg.id === messageId) return msg;
      }
    }
    return null;
  }

  writeBlockedAlert(
    team: string,
    fromMember: string,
    taskId: string | null,
    threadId: string,
    reason: string,
    detail: Record<string, unknown> = {},
    prefix: string = "loop_guard_triggered",
  ): BotMessage {
    const tsMs = this.now();
    const alert: BotMessage = {
      schema_version: 1,
      id: `msg_${randomUUID()}`,
      ts_ms: tsMs,
      ts: new Date(tsMs).toISOString(),
      team,
      from_member: fromMember,
      to_member: "coordinator",
      thread_id: threadId,
      task_id: taskId,
      reply_to: null,
      type: "blocked",
      body: `[pi-bot] ${prefix}: ${reason}`,
      artifacts: [],
      hop: 1,
      max_hops: DEFAULT_MAX_HOPS,
      non_cascading: true,
    };
    this.writeImmutableMessage(team, alert);
    try {
      this.appendEvent(team, {
        kind: "alert",
        actor: fromMember,
        target: "coordinator",
        task_id: taskId,
        summary: { reason, ...detail },
      });
    } catch {
      // alert already persisted; event diagnostics are best effort
    }
    return alert;
  }

  private timeMs(value: string | null | undefined): number {
    if (!value) return 0;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private guardCheck(
    team: string,
    teamFile: TeamFile | null,
    taskFile: TaskFile | null,
    candidate: BotMessage,
    pair: string,
    allMessages: BotMessage[],
  ): void {
    const pairReset = teamFile?.pair_guard_reset_at?.[pair] ?? null;
    const taskReset = taskFile?.guard_reset_at ?? null;
    const taskWatermark = this.timeMs(taskReset);
    const pairWatermark = this.timeMs(pairReset);
    const countable = allMessages.filter((msg) => !isSystemBlockedAlert(msg));
    const relevant = countable.filter((msg) => msg.ts_ms > taskWatermark);

    if (candidate.hop > candidate.max_hops) {
      const reason = `hop ${candidate.hop} exceeds max_hops=${candidate.max_hops}`;
      this.writeBlockedAlert(team, candidate.from_member, candidate.task_id, candidate.thread_id, reason, {
        guard: "max_hops",
        hop: candidate.hop,
        max_hops: candidate.max_hops,
      });
      throw new PiBotError(reason, "loop_guard_triggered", { guard: "max_hops", hop: candidate.hop });
    }

    // Guard 1: per-thread hop budget (reset only by task.guard_reset_at).
    const threadCount = relevant.filter((msg) => msg.thread_id === candidate.thread_id).length;
    if (threadCount >= candidate.max_hops) {
      const reason = `thread ${candidate.thread_id} exceeds max_hops=${candidate.max_hops}`;
      this.writeBlockedAlert(team, candidate.from_member, candidate.task_id, candidate.thread_id, reason, {
        guard: "max_hops",
        count: threadCount + 1,
        max_hops: candidate.max_hops,
      });
      throw new PiBotError(reason, "loop_guard_triggered", { guard: "max_hops" });
    }

    // Guard 2: per-task message budget (24 total; reset only by task.guard_reset_at).
    if (candidate.task_id !== null) {
      const taskMessages = relevant.filter((msg) => msg.task_id === candidate.task_id);
      if (taskMessages.length >= MAX_TASK_MESSAGES) {
        const reason = `task ${candidate.task_id} exceeds ${MAX_TASK_MESSAGES} messages`;
        this.writeBlockedAlert(team, candidate.from_member, candidate.task_id, candidate.thread_id, reason, {
          guard: "task_budget",
          count: taskMessages.length + 1,
          limit: MAX_TASK_MESSAGES,
        });
        throw new PiBotError(reason, "loop_guard_triggered", { guard: "task_budget" });
      }
    }

    // Guard 3: pair ping-pong alternation (4 round trips = 8 consecutive alternating messages).
    // pair_guard_reset_at applies here; task.guard_reset_at and task status/artifact updates also reset it.
    const threshold =
      candidate.task_id !== null
        ? Math.max(
            pairWatermark,
            taskWatermark,
            this.timeMs(taskFile?.status_or_artifact_updated_at),
          )
        : pairWatermark;

    const pairParts = pair.split("|");
    const inPair = (msg: BotMessage): boolean => {
      const a = msg.from_member;
      const b = msg.to_member;
      if (a === b) return false;
      return (
        (a === pairParts[0] && b === pairParts[1]) ||
        (a === pairParts[1] && b === pairParts[0])
      );
    };

    const timeline = countable
      .filter(
        (msg) =>
          msg.ts_ms > threshold &&
          inPair(msg) &&
          (candidate.task_id === null || msg.task_id === candidate.task_id),
      )
      .concat(candidate)
      .sort((a, b) => {
        if (a.ts_ms !== b.ts_ms) return a.ts_ms - b.ts_ms;
        if (a.id === candidate.id) return 1;
        if (b.id === candidate.id) return -1;
        return a.id.localeCompare(b.id);
      });

    let alternating = 0;
    let prev: BotMessage | null = null;
    for (const msg of timeline) {
      if (
        prev &&
        msg.from_member === prev.to_member &&
        msg.to_member === prev.from_member
      ) {
        alternating++;
      } else {
        alternating = 1;
      }
      prev = msg;
    }
    if (alternating >= MAX_PAIR_ALTERNATIONS) {
      const reason = `pair ${pair} reached ${MAX_PAIR_ALTERNATIONS} consecutive alternating messages (4 round trips)`;
      this.writeBlockedAlert(team, candidate.from_member, candidate.task_id, candidate.thread_id, reason, {
        guard: "pair_ping_pong",
        pair,
        count: alternating,
      });
      throw new PiBotError(reason, "loop_guard_triggered", { guard: "pair_ping_pong", pair });
    }
  }

  sendMessage(team: string, input: SendMessageInput): SendMessageResult {
    validateTeamName(team);
    const fromMember = validateMemberName(input.from_member ?? input.from ?? "coordinator");
    const rawTo = input.to ?? input.to_member;
    if (typeof rawTo !== "string" || rawTo === "") {
      throw new PiBotError("Message target is required", "invalid_input");
    }
    if (typeof input.body !== "string") {
      throw new PiBotError("Message body must be a string", "invalid_input");
    }
    if (utf8ByteLength(input.body) > MAX_MESSAGE_BODY_BYTES) {
      throw new PiBotError(
        `Message body exceeds ${MAX_MESSAGE_BODY_BYTES} bytes UTF-8; write it to a file and pass artifacts instead`,
        "invalid_input",
        { bytes: utf8ByteLength(input.body), limit: MAX_MESSAGE_BODY_BYTES },
      );
    }
    if (input.task_id !== undefined && input.task_id !== null) validateTaskId(input.task_id);
    if (input.reply_to !== undefined && input.reply_to !== null) validateMessageId(input.reply_to);
    if (input.artifacts !== undefined) {
      if (!Array.isArray(input.artifacts) || input.artifacts.some((a) => typeof a !== "string")) {
        throw new PiBotError("Message artifacts must be string[]", "invalid_input");
      }
    }
    const requestedId = input.id !== undefined ? validateMessageId(input.id) : undefined;
    let requestedTs: number | undefined;
    if (input.ts_ms !== undefined) {
      if (
        typeof input.ts_ms !== "number" ||
        !Number.isFinite(input.ts_ms) ||
        !Number.isInteger(input.ts_ms) ||
        input.ts_ms < 0
      ) {
        throw new PiBotError("Message ts_ms must be a non-negative integer", "invalid_input");
      }
      requestedTs = input.ts_ms;
    }

    const type: MessageType = input.type ?? "reply";
    const replyTo = input.reply_to ?? null;
    const artifacts = input.artifacts ?? [];
    const isBroadcast = rawTo === "all";

    return this.withLockPath(path.join(this.mailboxesDir(team), ".send.lock"), () => {
      // Inside .send.lock we only read team.json/tasks/*.json; never acquire team/task/dag locks.
      if (isBroadcast && fromMember !== "coordinator") {
        throw new PiBotError("Only coordinator may broadcast to all", "permission_denied");
      }

      if (!isBroadcast && requestedId !== undefined && requestedTs !== undefined) {
        const toMemberExisting = validateMemberName(rawTo);
        const existingFile = path.join(
          this.mailboxDir(team, toMemberExisting),
          this.messageFileName({ ts_ms: requestedTs, id: requestedId }),
        );
        if (fs.existsSync(existingFile)) {
          const existing = this.readJsonFile<BotMessage>(existingFile);
          if (existing) {
            return {
              ok: true as const,
              team,
              message_ids: [existing.id],
              messages: [existing],
              thread_id: existing.thread_id,
              hop: existing.hop,
              targets: [existing.to_member],
            };
          }
        }
      }

      let taskId = input.task_id ?? null;
      const teamFile = this.readTeam(team);
      const allMessages = this.listAllMessages(team);

      let original: BotMessage | null = null;
      if (replyTo !== null) {
        original = this.findMessageById(team, replyTo);
        if (!original) {
          throw new PiBotError(`reply_to message not found: ${replyTo}`, "invalid_input");
        }
        if (taskId === null) {
          taskId = original.task_id ?? null;
        } else if (original.task_id !== null && taskId !== original.task_id) {
          throw new PiBotError(
            `task_id ${taskId} does not match reply_to task ${original.task_id}`,
            "invalid_input",
          );
        }
      }

      if (isBroadcast) {
        const targets = Object.values(teamFile?.bots ?? {})
          .filter((bot) => bot.status === "live" && bot.name !== fromMember)
          .map((bot) => bot.name);
        const taskFile = taskId !== null ? this.readTask(team, taskId) : null;
        const taskResetMs = this.timeMs(taskFile?.guard_reset_at);
        if (taskId !== null) {
          const taskMessages = allMessages.filter(
            (msg) =>
              !isSystemBlockedAlert(msg) &&
              msg.task_id === taskId &&
              msg.ts_ms > taskResetMs,
          );
          if (targets.length > 0 && taskMessages.length + targets.length > MAX_TASK_MESSAGES) {
            const reason = `task ${taskId} exceeds ${MAX_TASK_MESSAGES} messages`;
            const alertThread = original?.thread_id ?? input.thread_id ?? `thr_${randomUUID()}`;
            this.writeBlockedAlert(team, fromMember, taskId, alertThread, reason, {
              guard: "task_budget",
              count: taskMessages.length + targets.length,
              limit: MAX_TASK_MESSAGES,
            });
            throw new PiBotError(reason, "loop_guard_triggered", {
              guard: "task_budget",
              count: taskMessages.length + targets.length,
              limit: MAX_TASK_MESSAGES,
            });
          }
        }
        const hop =
          input.hop ??
          (original
            ? original.ts_ms > taskResetMs
              ? original.hop + 1
              : 1
            : 1);
        const maxHops = input.max_hops ?? original?.max_hops ?? DEFAULT_MAX_HOPS;
        const broadcastThreadId = original?.thread_id ?? input.thread_id ?? `thr_${randomUUID()}`;
        if (hop > maxHops) {
          const reason = `hop ${hop} exceeds max_hops=${maxHops}`;
          this.writeBlockedAlert(team, fromMember, taskId, broadcastThreadId, reason, {
            guard: "max_hops",
            hop,
            max_hops: maxHops,
          });
          throw new PiBotError(reason, "loop_guard_triggered", { guard: "max_hops", hop });
        }
        if (original) {
          const threadCount = allMessages.filter(
            (msg) =>
              !isSystemBlockedAlert(msg) &&
              msg.thread_id === original.thread_id &&
              msg.ts_ms > taskResetMs,
          ).length;
          if (threadCount >= maxHops) {
            const reason = `thread ${original.thread_id} exceeds max_hops=${maxHops}`;
            this.writeBlockedAlert(team, fromMember, taskId, broadcastThreadId, reason, {
              guard: "max_hops",
              count: threadCount + 1,
              max_hops: maxHops,
            });
            throw new PiBotError(reason, "loop_guard_triggered", {
              guard: "max_hops",
              count: threadCount + 1,
              max_hops: maxHops,
            });
          }
        }
        const tsMs = requestedTs ?? this.now();
        const messages: BotMessage[] = [];
        for (const target of targets) {
          const recipientThreadId = input.thread_id
            ? `${input.thread_id}:${target}`
            : `thr_${randomUUID()}`;
          const message: BotMessage = {
            schema_version: 1,
            id: `msg_${randomUUID()}`,
            ts_ms: tsMs,
            ts: new Date(tsMs).toISOString(),
            team,
            from_member: fromMember,
            to_member: target,
            thread_id: recipientThreadId,
            task_id: taskId,
            reply_to: replyTo,
            type,
            body: input.body,
            artifacts: [...artifacts],
            hop,
            max_hops: maxHops,
            non_cascading: true,
          };
          this.writeImmutableMessage(team, message);
          messages.push(message);
        }
        const topThreadId = messages[0]?.thread_id ?? input.thread_id ?? `thr_${randomUUID()}`;
        if (messages.length > 0) {
          try {
            this.appendEvent(team, {
              kind: "mail",
              actor: fromMember,
              target: "all",
              task_id: taskId,
              summary: {
                broadcast: true,
                targets,
                message_ids: messages.map((m) => m.id),
                thread_id: topThreadId,
                thread_ids: messages.map((m) => m.thread_id),
              },
            });
          } catch {
            // Diagnostic event failure must never fail already-persisted messages.
          }
        }
        return {
          ok: true as const,
          team,
          message_ids: messages.map((m) => m.id),
          messages,
          thread_id: topThreadId,
          hop,
          targets,
        };
      }

      const toMember = validateMemberName(rawTo);
      const taskFile = taskId !== null ? this.readTask(team, taskId) : null;
      const taskResetMs = this.timeMs(taskFile?.guard_reset_at);

      let threadId = input.thread_id;
      let hop = input.hop;
      let maxHops = input.max_hops;

      if (replyTo !== null && original) {
        threadId = threadId ?? original.thread_id;
        hop = hop ?? (original.ts_ms > taskResetMs ? original.hop + 1 : 1);
        maxHops = maxHops ?? original.max_hops;
      } else if (taskId !== null) {
        const prior = allMessages.filter(
          (msg) =>
            msg.task_id === taskId &&
            !isSystemBlockedAlert(msg) &&
            msg.ts_ms > taskResetMs,
        );
        if (prior.length > 0) {
          const latest = prior[prior.length - 1];
          threadId = threadId ?? latest.thread_id;
          hop = hop ?? latest.hop + 1;
          maxHops = maxHops ?? latest.max_hops;
        }
      }
      threadId = threadId ?? `thr_${randomUUID()}`;
      hop = hop ?? 1;
      maxHops = maxHops ?? DEFAULT_MAX_HOPS;

      const tsMs = requestedTs ?? this.now();
      const message: BotMessage = {
        schema_version: 1,
        id: requestedId ?? `msg_${randomUUID()}`,
        ts_ms: tsMs,
        ts: new Date(tsMs).toISOString(),
        team,
        from_member: fromMember,
        to_member: toMember,
        thread_id: threadId,
        task_id: taskId,
        reply_to: replyTo,
        type,
        body: input.body,
        artifacts: [...artifacts],
        hop,
        max_hops: maxHops,
        non_cascading: input.non_cascading ?? false,
      };

      const pair = [fromMember, toMember].sort().join("|");
      this.guardCheck(team, teamFile, taskFile, message, pair, allMessages);

      this.writeImmutableMessage(team, message);
      try {
        this.appendEvent(team, {
          kind: "mail",
          actor: fromMember,
          target: toMember,
          task_id: taskId,
          summary: { message_id: message.id, type, thread_id: threadId, hop },
        });
      } catch {
        // Diagnostic event failure must never fail already-persisted messages.
      }

      return {
        ok: true as const,
        team,
        message_ids: [message.id],
        messages: [message],
        thread_id: threadId,
        hop,
        targets: [toMember],
      };
    });
  }

  // ---- read state + inbox ----

  getReadState(team: string, member: string): ReadStateFile {
    validateMemberName(member);
    const state = this.readJsonFile<ReadStateFile>(this.readStatePath(team, member));
    if (!state) {
      return {
        schema_version: 1,
        member,
        read_ids: [],
        updated_at: new Date(this.now()).toISOString(),
      };
    }
    return {
      schema_version: 1,
      member,
      read_ids: Array.isArray(state.read_ids) ? [...new Set(state.read_ids)] : [],
      updated_at: state.updated_at,
    };
  }

  private writeReadStateUnlocked(team: string, member: string, state: ReadStateFile): void {
    this.writeJsonAtomic(this.readStatePath(team, member), {
      ...state,
      schema_version: 1,
      member,
    });
  }

  markRead(team: string, member: string, messageIds: string[]): { marked: string[]; state: ReadStateFile } {
    validateMemberName(member);
    const validIds = messageIds.map((id) => validateMessageId(id));
    const file = this.readStatePath(team, member);
    let state: ReadStateFile;
    let marked: string[] = [];
    state = this.withLockPath(`${file}.lock`, () => {
      const current = this.getReadState(team, member);
      const known = new Set(current.read_ids);
      marked = validIds.filter((id, index) => !known.has(id) && validIds.indexOf(id) === index);
      const merged = [...current.read_ids];
      for (const id of marked) merged.push(id);
      const next: ReadStateFile = {
        schema_version: 1,
        member,
        read_ids: merged,
        updated_at: new Date(this.now()).toISOString(),
      };
      this.writeReadStateUnlocked(team, member, next);
      return next;
    });
    this.pruneMailbox(team, member);
    return { marked, state };
  }

  pruneMailbox(
    team: string,
    member: string,
  ): { deleted: string[]; removed_read_ids: string[]; remaining_files: number } {
    validateMemberName(member);
    const readFile = this.readStatePath(team, member);
    return this.withLockPath(`${readFile}.lock`, () => {
      const files = this.listMessageFiles(team, member);
      if (files.length <= MAX_MAILBOX_FILES) {
        return { deleted: [], removed_read_ids: [], remaining_files: files.length };
      }
      const state = this.getReadState(team, member);
      const readIds = new Set(state.read_ids);
      const protectedIds = new Set<string>();
      try {
        for (const task of this.listTasks(team)) {
          const pendingId = task.pending_dispatch?.message_id;
          if (typeof pendingId === "string" && pendingId) protectedIds.add(pendingId);
        }
      } catch {
        // If task metadata cannot be read, do not prune this mailbox.
        return { deleted: [], removed_read_ids: [], remaining_files: files.length };
      }
      const deleted: string[] = [];
      const removedReadIds: string[] = [];
      let remaining = files.length;
      for (const entry of files) {
        if (remaining <= MAX_MAILBOX_FILES) break;
        const id = entry.name.replace(/^\d+_/, "").replace(/\.json$/, "");
        if (protectedIds.has(id)) continue; // never prune unconfirmed dispatch messages
        if (!readIds.has(id)) continue; // never delete unread messages
        try {
          fs.unlinkSync(entry.file);
        } catch (err) {
          if (!isErrno(err) || err.code !== "ENOENT") continue;
        }
        deleted.push(id);
        // Only after confirming the file is gone do we drop the read id.
        readIds.delete(id);
        removedReadIds.push(id);
        remaining--;
      }
      if (removedReadIds.length > 0) {
        const next: ReadStateFile = {
          schema_version: 1,
          member,
          read_ids: [...readIds],
          updated_at: new Date(this.now()).toISOString(),
        };
        this.writeReadStateUnlocked(team, member, next);
      }
      return { deleted, removed_read_ids: removedReadIds, remaining_files: remaining };
    });
  }

  inbox(team: string, member: string, input: InboxInput = {}): InboxResult {
    validateTeamName(team);
    validateMemberName(member);
    const unreadOnly = input.unread_only ?? true;
    const markReadFlag = input.mark_read ?? true;
    const readState = this.getReadState(team, member);
    const readIds = new Set(readState.read_ids);

    if (input.message_id !== undefined) {
      const messageId = validateMessageId(input.message_id);
      const found = this.findMessageById(team, messageId);
      if (!found || found.to_member !== member) {
        throw new PiBotError(`Message not found in ${member} mailbox: ${messageId}`, "not_found");
      }
      const offset = input.body_offset ?? 0;
      if (!Number.isInteger(offset) || offset < 0) {
        throw new PiBotError("body_offset must be a non-negative integer", "invalid_input");
      }
      const totalBytes = utf8ByteLength(found.body);
      if (offset > totalBytes) {
        throw new PiBotError("body_offset exceeds message body length", "invalid_input");
      }
      const slice = sliceUtf8ByBytes(found.body, offset, INBOX_BODY_BUDGET_BYTES);
      const truncated = slice.next_offset !== null;
      const outMessage: InboxMessage = {
        ...found,
        body: slice.text,
        truncated,
        total_bytes: totalBytes,
      };
      if (truncated) outMessage.next_offset = slice.next_offset ?? slice.end;
      let markedCount = 0;
      if (markReadFlag && !truncated) {
        const result = this.markRead(team, member, [messageId]);
        markedCount = result.marked.length;
      }
      const afterState = this.getReadState(team, member);
      const afterRead = new Set(afterState.read_ids);
      const remainingUnread = this.listMessages(team, member).filter((m) => !afterRead.has(m.id)).length;
      return {
        ok: true,
        team,
        member,
        messages: [outMessage],
        marked_read_count: markedCount,
        remaining_unread: remainingUnread,
      };
    }

    const limitRaw = input.limit ?? 20;
    if (!Number.isFinite(limitRaw) || limitRaw < 1) {
      throw new PiBotError("limit must be a positive integer", "invalid_input");
    }
    const limit = Math.min(50, Math.floor(limitRaw));
    if (input.task_id !== undefined) validateTaskId(input.task_id);

    const candidates = this.listMessages(team, member).filter((msg) => {
      if (unreadOnly && readIds.has(msg.id)) return false;
      if (input.task_id !== undefined && msg.task_id !== input.task_id) return false;
      return true;
    });

    const messages: InboxMessage[] = [];
    const fullIds: string[] = [];
    let usedBytes = 0;
    for (const msg of candidates) {
      if (messages.length >= limit) break;
      const remainingBudget = INBOX_BODY_BUDGET_BYTES - usedBytes;
      if (remainingBudget <= 0) break;
      const totalBytes = utf8ByteLength(msg.body);
      if (totalBytes <= remainingBudget) {
        messages.push({ ...msg });
        usedBytes += totalBytes;
        fullIds.push(msg.id);
      } else {
        const slice = sliceUtf8ByBytes(msg.body, 0, remainingBudget);
        if (slice.text === "" && totalBytes > 0) break;
        const truncatedMsg: InboxMessage = {
          ...msg,
          body: slice.text,
          truncated: true,
          next_offset: slice.next_offset ?? slice.end,
          total_bytes: totalBytes,
        };
        messages.push(truncatedMsg);
        usedBytes += slice.end;
        break;
      }
    }

    let markedCount = 0;
    if (markReadFlag && fullIds.length > 0) {
      const idsToMark = fullIds.filter((id) => !readIds.has(id));
      if (idsToMark.length > 0) {
        const result = this.markRead(team, member, idsToMark);
        markedCount = result.marked.length;
      }
    }

    const afterState = this.getReadState(team, member);
    const afterRead = new Set(afterState.read_ids);
    const remainingUnread = this.listMessages(team, member).filter((m) => !afterRead.has(m.id)).length;

    return {
      ok: true,
      team,
      member,
      messages,
      marked_read_count: markedCount,
      remaining_unread: remainingUnread,
    };
  }

  // ---- events ----

  appendEvent(team: string, input: EventInput): EventFile {
    validateTeamName(team);
    const dir = this.eventsDir(team);
    fs.mkdirSync(dir, { recursive: true });
    const tsMs = input.ts_ms ?? this.now();
    const event: EventFile = {
      schema_version: 1,
      id: `evt_${randomUUID()}`,
      ts_ms: tsMs,
      ts: new Date(tsMs).toISOString(),
      team,
      kind: input.kind,
      actor: input.actor,
      target: input.target ?? null,
      task_id: input.task_id ?? null,
      summary: input.summary ?? {},
    };
    let target = path.join(dir, `${String(tsMs).padStart(15, "0")}_${randomUUID().replace(/-/g, "").slice(0, 8)}.json`);
    for (let i = 0; i < 5; i++) {
      if (!fs.existsSync(target)) break;
      target = path.join(dir, `${String(tsMs).padStart(15, "0")}_${randomUUID().replace(/-/g, "").slice(0, 8)}.json`);
    }
    this.writeJsonAtomic(target, event);
    this.pruneEvents(team);
    return event;
  }

  private listEventFiles(team: string): Array<{ name: string; file: string }> {
    const dir = this.eventsDir(team);
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch (err) {
      if (isErrno(err) && err.code === "ENOENT") return [];
      throw err;
    }
    return entries
      .filter((name) => !isIgnoredDirEntry(name) && name.endsWith(".json"))
      .sort()
      .map((name) => ({ name, file: path.join(dir, name) }));
  }

  pruneEvents(team: string): string[] {
    const files = this.listEventFiles(team);
    if (files.length <= MAX_EVENTS) return [];
    const removeCount = files.length - MAX_EVENTS;
    const removed: string[] = [];
    for (const entry of files.slice(0, removeCount)) {
      try {
        fs.unlinkSync(entry.file);
        removed.push(entry.name);
      } catch (err) {
        if (isErrno(err) && err.code === "ENOENT") removed.push(entry.name);
      }
    }
    return removed;
  }

  listEvents(team: string): EventFile[] {
    const out: EventFile[] = [];
    for (const entry of this.listEventFiles(team)) {
      const event = this.readJsonFile<EventFile>(entry.file);
      if (event) out.push(event);
    }
    return out;
  }
}

export function createBotStore(options?: string | StoreOptions): BotStore {
  return new BotStore(options);
}
