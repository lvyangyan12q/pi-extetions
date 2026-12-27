import { execFile, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { PiBotError, validateTeamName } from "./store.ts";

export { PiBotError };

export const HC_ENV_TERMINAL_ID = "HC_TERMINAL_ID";
export const HC_ENV_TERMINAL_SOCKET = "HC_TERMINAL_SOCKET";
export const HC_MIN_VERSION = "0.1.23";

export const HC_DEFAULT_TIMEOUT_MS = 5000;
export const HC_LONG_TIMEOUT_MS = 15000;
export const HC_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

export interface CliRunOptions {
  timeout?: number;
  timeoutMs?: number;
  maxBuffer?: number;
  windowsHide?: boolean;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  signal?: AbortSignal;
}

export interface CliRunResult {
  exitCode?: number | null;
  code?: number | string | null;
  ok?: boolean;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
  error?: unknown;
  timedOut?: boolean;
  signal?: string | null;
}

export type CliRunner = (
  command: string,
  args: string[],
  options?: CliRunOptions,
) => CliRunResult | Promise<CliRunResult>;

export interface StreamProcess {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  on(event: string, listener: (...args: any[]) => void): unknown;
  kill(signal?: NodeJS.Signals | number): unknown;
}

export interface StreamRunOptions {
  env?: NodeJS.ProcessEnv;
  windowsHide?: boolean;
}

export type StreamRunner = (
  command: string,
  args: string[],
  options?: StreamRunOptions,
) => StreamProcess;

export interface HcServerStatus {
  core: { id: string; [key: string]: unknown };
  version: string;
  live: unknown;
  pid?: unknown;
  raw: Record<string, unknown>;
}

export interface HcTerminalInfo {
  address?: string;
  id?: string;
  state?: string;
  status?: string | null;
  status_detail?: Record<string, unknown> | null;
  turn?: number;
  cwd?: string;
  foreground?: unknown;
  labels?: Record<string, string>;
  [key: string]: unknown;
}

export function normalizeHcTerminalInfo(raw: Record<string, unknown>): HcTerminalInfo {
  const info = { ...raw } as HcTerminalInfo;
  const statusValue = raw.status;
  if (typeof statusValue === "string") {
    info.status = statusValue;
    info.status_detail = null;
  } else if (statusValue && typeof statusValue === "object" && !Array.isArray(statusValue)) {
    const detail = statusValue as Record<string, unknown>;
    info.status_detail = detail;
    info.status = typeof detail.state === "string" ? detail.state : null;
  } else {
    info.status = null;
    info.status_detail = null;
  }
  return info;
}

export interface HcLsResult {
  terminals: HcTerminalInfo[];
  [key: string]: unknown;
}

export interface HcRunParams {
  name: string;
  cwd: string;
  labels?: Record<string, string>;
  piArgs?: string[];
  model?: string | null;
  thinking?: string | null;
}

export interface HcRunResult {
  terminal_id: string;
  address: string;
  raw: Record<string, unknown>;
}

export interface HcSendOptions {
  /** "idle" emits `--if idle`; omit for the done/plain send branch. */
  if?: "idle" | "working";
  ifIdle?: boolean;
  timeoutMs?: number;
}

export interface HcReadOptions {
  lines?: number;
  timeoutMs?: number;
}

export interface HcReadResult {
  output: string;
  raw: unknown;
}

export interface HcEventStreamOptions {
  signal?: AbortSignal;
  onEvent: (event: Record<string, unknown>) => void;
  onError?: (error: PiBotError) => void;
}

export interface HcEventStreamHandle {
  stop: () => void;
  done: Promise<void>;
}

export interface HcClientOptions {
  runner?: CliRunner;
  streamRunner?: StreamRunner;
  env?: NodeJS.ProcessEnv;
  minVersion?: string;
  defaultTimeoutMs?: number;
  longTimeoutMs?: number;
  maxBuffer?: number;
}

interface NormalizedCliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error: unknown;
  timedOut: boolean;
}

export function normalizeCliResult(raw: CliRunResult | null | undefined): NormalizedCliResult {
  if (!raw || typeof raw !== "object") {
    return { exitCode: 1, stdout: "", stderr: "", error: new Error("Empty CLI result"), timedOut: false };
  }
  const error = raw.error ?? null;
  const stdout = Buffer.isBuffer(raw.stdout) ? raw.stdout.toString("utf8") : String(raw.stdout ?? "");
  const stderr = Buffer.isBuffer(raw.stderr) ? raw.stderr.toString("utf8") : String(raw.stderr ?? "");
  let exitCode: number | null;
  if (typeof raw.exitCode === "number") {
    exitCode = raw.exitCode;
  } else if (typeof raw.exitCode === "string" && /^\d+$/.test(raw.exitCode)) {
    exitCode = Number(raw.exitCode);
  } else if (typeof raw.code === "number") {
    exitCode = raw.code;
  } else if (typeof raw.code === "string" && /^\d+$/.test(raw.code)) {
    exitCode = Number(raw.code);
  } else if (raw.ok === true) {
    exitCode = 0;
  } else if (raw.ok === false) {
    exitCode = 1;
  } else if (error && typeof (error as { code?: unknown }).code === "number") {
    exitCode = (error as { code: number }).code;
  } else if (error) {
    exitCode = 1;
  } else if (typeof raw.code === "string" && raw.code !== "") {
    exitCode = 1;
  } else {
    exitCode = 0;
  }
  const errObj = (error && typeof error === "object" ? error : {}) as Record<string, unknown>;
  const excludedTimeout =
    errObj.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
    errObj.code === "ABORT_ERR" ||
    errObj.name === "AbortError";
  const timedOut = Boolean(
    raw.timedOut ??
      (error &&
        !excludedTimeout &&
        (errObj.killed === true || errObj.code === "ETIMEDOUT" || /timed?\s*out/i.test(String(errObj.message ?? "")))),
  );
  return { exitCode, stdout, stderr, error, timedOut };
}

export function execFileCliRunner(
  command: string,
  args: string[],
  options: CliRunOptions = {},
): Promise<CliRunResult> {
  const timeout = options.timeout ?? options.timeoutMs;
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        windowsHide: options.windowsHide ?? true,
        timeout,
        maxBuffer: options.maxBuffer ?? HC_MAX_BUFFER_BYTES,
        env: options.env,
        cwd: options.cwd,
        signal: options.signal,
      },
      (error, stdout, stderr) => {
        let exitCode: number | null = 0;
        let timedOut = false;
        if (error) {
          const err = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: string;
            name?: string;
          };
          if (typeof err.code === "number") exitCode = err.code;
          else exitCode = err.killed ? null : 1;
          const excludedTimeout =
            err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
            err.code === "ABORT_ERR" ||
            err.name === "AbortError";
          timedOut =
            !excludedTimeout &&
            Boolean(err.killed && (err.signal === "SIGTERM" || err.code === null || err.code === undefined));
        }
        resolve({
          exitCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          error,
          timedOut,
        });
      },
    );
  });
}

export function spawnCliRunner(
  command: string,
  args: string[],
  options: StreamRunOptions = {},
): StreamProcess {
  return spawn(command, args, {
    windowsHide: options.windowsHide ?? true,
    stdio: ["ignore", "pipe", "pipe"],
    env: options.env,
  }) as unknown as StreamProcess;
}

export function parseSemver(input: unknown): [number, number, number] | null {
  if (typeof input !== "string") return null;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(input);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return Number.NaN;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function versionAtLeast(version: string, minimum: string): boolean {
  const cmp = compareSemver(version, minimum);
  return !Number.isNaN(cmp) && cmp >= 0;
}

export function mapExitCodeToKind(exitCode: number | null): string {
  switch (exitCode) {
    case 3:
      return "not_found";
    case 7:
      return "needs_target";
    case 9:
      return "blocked";
    case 10:
      return "status_mismatch";
    case 11:
      return "finished";
    default:
      return "hc_error";
  }
}

interface ParsedStderr {
  kind?: string;
  message?: string;
  hint?: string;
}

export function parseHcStderr(stderr: string): ParsedStderr {
  const trimmed = stderr.trim();
  if (trimmed === "") return {};
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const err = parsed.error;
    if (err && typeof err === "object" && !Array.isArray(err)) {
      const obj = err as Record<string, unknown>;
      return {
        kind: typeof obj.kind === "string" ? obj.kind : undefined,
        message: typeof obj.message === "string" ? obj.message : undefined,
        hint: typeof obj.hint === "string" ? obj.hint : undefined,
      };
    }
    if (typeof err === "string") return { message: err };
    if (typeof parsed.message === "string") {
      return {
        kind: typeof parsed.kind === "string" ? parsed.kind : undefined,
        message: parsed.message,
        hint: typeof parsed.hint === "string" ? parsed.hint : undefined,
      };
    }
  } catch {
    // Non-JSON stderr: preserve trimmed raw text as message.
  }
  return { message: trimmed.length > 2000 ? `${trimmed.slice(0, 2000)}…` : trimmed };
}

function validateHcArgs(args: string[]): void {
  let beforeSeparator = true;
  for (const arg of args) {
    if (arg === "--") {
      beforeSeparator = false;
      continue;
    }
    if (!beforeSeparator) continue;
    if (arg === "--force" || arg.startsWith("--force=") || arg === "-f") {
      throw new PiBotError("hc --force is forbidden", "permission_denied");
    }
  }
  const separator = args.indexOf("--");
  const head = separator >= 0 ? args.slice(0, separator) : args;
  for (let i = 0; i < head.length; i++) {
    if (head[i] !== "server") continue;
    for (let j = i + 1; j < head.length; j++) {
      if (head[j] === "stop" || head[j] === "restart") {
        throw new PiBotError(`hc server ${head[j]} is forbidden`, "permission_denied");
      }
      if (!head[j].startsWith("-")) break;
    }
  }
}

function assertHcTarget(target: string, command: string): void {
  if (typeof target !== "string" || target === "") {
    throw new PiBotError(`hc ${command} requires a target terminal`, "needs_target");
  }
  if (target.startsWith("-")) {
    throw new PiBotError(`hc ${command} target must not start with '-'`, "invalid_input");
  }
}

function detectErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export class HcClient {
  runner: CliRunner;
  streamRunner: StreamRunner;
  env?: NodeJS.ProcessEnv;
  minVersion: string;
  defaultTimeoutMs: number;
  longTimeoutMs: number;
  maxBuffer: number;

  private serverStatusCache: HcServerStatus | null = null;
  private serverStatusInFlight: Promise<HcServerStatus> | null = null;

  constructor(options: HcClientOptions = {}) {
    this.runner = options.runner ?? execFileCliRunner;
    this.streamRunner = options.streamRunner ?? spawnCliRunner;
    this.env = options.env;
    this.minVersion = options.minVersion ?? HC_MIN_VERSION;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? HC_DEFAULT_TIMEOUT_MS;
    this.longTimeoutMs = options.longTimeoutMs ?? HC_LONG_TIMEOUT_MS;
    this.maxBuffer = options.maxBuffer ?? HC_MAX_BUFFER_BYTES;
  }

  private currentEnv(): NodeJS.ProcessEnv {
    return this.env ?? process.env;
  }

  get terminalId(): string | undefined {
    const value = this.currentEnv()[HC_ENV_TERMINAL_ID];
    return value && value.trim() !== "" ? value : undefined;
  }

  assertHerdrCoreEnv(): { terminalId: string; socket: string } {
    const env = this.currentEnv();
    const terminalId = env[HC_ENV_TERMINAL_ID];
    const socket = env[HC_ENV_TERMINAL_SOCKET];
    if (!terminalId || terminalId.trim() === "") {
      throw new PiBotError(`Missing ${HC_ENV_TERMINAL_ID}; pi-bot controls require a herdr-core managed terminal`, "gate_failed", {
        variable: HC_ENV_TERMINAL_ID,
      });
    }
    if (!socket || socket.trim() === "") {
      throw new PiBotError(`Missing ${HC_ENV_TERMINAL_SOCKET}; pi-bot controls require a herdr-core managed terminal`, "gate_failed", {
        variable: HC_ENV_TERMINAL_SOCKET,
      });
    }
    return { terminalId, socket };
  }

  invalidateServerStatusCache(): void {
    this.serverStatusCache = null;
    this.serverStatusInFlight = null;
  }

  private async execute(
    args: string[],
    timeoutMs: number,
  ): Promise<{ parsed: Record<string, unknown>; stdout: string; stderr: string }> {
    validateHcArgs(args);
    let raw: CliRunResult | null;
    try {
      raw = await this.runner("hc", args, {
        timeout: timeoutMs,
        timeoutMs,
        windowsHide: true,
        maxBuffer: this.maxBuffer,
        env: this.currentEnv(),
      });
    } catch (err) {
      this.invalidateServerStatusCache();
      const code = detectErrorCode(err);
      if (code === "ENOENT") {
        throw new PiBotError("hc executable not found", "hc_unavailable", { args });
      }
      throw new PiBotError(`hc invocation failed: ${errorMessage(err)}`, "hc_error", { args });
    }

    const result = normalizeCliResult(raw);
    if (result.error && detectErrorCode(result.error) === "ENOENT") {
      this.invalidateServerStatusCache();
      throw new PiBotError("hc executable not found", "hc_unavailable", { args });
    }

    if (result.timedOut) {
      this.invalidateServerStatusCache();
      throw new PiBotError(`hc ${args[0] ?? ""} timed out after ${timeoutMs} ms`, "timeout", {
        args,
        timeoutMs,
        stderr: result.stderr,
      });
    }

    if (result.exitCode !== 0) {
      this.invalidateServerStatusCache();
      const parsedErr = parseHcStderr(result.stderr);
      const kind = parsedErr.kind ?? mapExitCodeToKind(result.exitCode);
      const fallbackMessage =
        result.stderr.trim() !== ""
          ? result.stderr.trim()
          : result.error
            ? errorMessage(result.error)
            : `hc exited with code ${result.exitCode}`;
      const message = parsedErr.message ?? fallbackMessage;
      throw new PiBotError(message, kind, {
        args,
        exitCode: result.exitCode,
        kind,
        hint: parsedErr.hint,
        stdout: result.stdout,
        stderr: result.stderr,
      });
    }

    const stdout = result.stdout.trim();
    if (stdout === "") return { parsed: {}, stdout: result.stdout, stderr: result.stderr };
    try {
      const value = JSON.parse(stdout);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return { parsed: value as Record<string, unknown>, stdout: result.stdout, stderr: result.stderr };
      }
      return { parsed: { value }, stdout: result.stdout, stderr: result.stderr };
    } catch {
      this.invalidateServerStatusCache();
      throw new PiBotError(`Invalid JSON from hc ${args.join(" ")}: ${stdout.slice(0, 200)}`, "invalid_json", {
        args,
        stdout: result.stdout.slice(0, 2000),
        stderr: result.stderr,
      });
    }
  }

  async serverStatus(): Promise<HcServerStatus> {
    if (this.serverStatusCache) return this.serverStatusCache;
    if (this.serverStatusInFlight) return this.serverStatusInFlight;
    const request = this.execute(["server", "status", "--json"], this.defaultTimeoutMs)
      .then(({ parsed }) => {
        const core = parsed.core;
        const version = typeof parsed.version === "string" ? parsed.version : "";
        if (!core || typeof core !== "object" || typeof (core as { id?: unknown }).id !== "string") {
          throw new PiBotError("hc server status response missing core.id", "hc_error", { response: parsed });
        }
        const status: HcServerStatus = {
          core: { ...(core as Record<string, unknown>), id: (core as { id: string }).id },
          version,
          live: parsed.live,
          pid: parsed.pid,
          raw: parsed,
        };
        if (this.serverStatusInFlight === request) {
          this.serverStatusCache = status;
        }
        return status;
      })
      .finally(() => {
        if (this.serverStatusInFlight === request) this.serverStatusInFlight = null;
      });
    this.serverStatusInFlight = request;
    return request;
  }

  async assertGate(): Promise<HcServerStatus> {
    this.assertHerdrCoreEnv();
    const status = await this.serverStatus();
    if (!versionAtLeast(status.version, this.minVersion)) {
      // Never cache an unsupported server as a successful gate result.
      this.serverStatusCache = null;
      throw new PiBotError(
        `herdr-core hc version ${status.version || "(unknown)"} is below required ${this.minVersion}`,
        "gate_failed",
        { version: status.version, minimum: this.minVersion },
      );
    }
    return status;
  }

  async ls(): Promise<HcLsResult> {
    await this.assertGate();
    const { parsed } = await this.execute(["ls", "--json"], this.defaultTimeoutMs);
    const rawTerminals = Array.isArray(parsed.terminals)
      ? parsed.terminals
      : Array.isArray(parsed.value)
        ? (parsed.value as unknown[])
        : [];
    const terminals = rawTerminals
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
      .map((item) => normalizeHcTerminalInfo(item));
    return { ...parsed, terminals };
  }

  async get(target: string): Promise<HcTerminalInfo> {
    await this.assertGate();
    assertHcTarget(target, "get");
    const { parsed } = await this.execute(["get", target, "--json"], this.defaultTimeoutMs);
    return normalizeHcTerminalInfo(parsed);
  }

  async label(target: string, labels: Record<string, string>): Promise<Record<string, unknown>> {
    assertHcTarget(target, "label");
    const entries = Object.entries(labels ?? {});
    if (entries.length === 0) {
      throw new PiBotError("hc label requires at least one label", "invalid_input");
    }
    await this.assertGate();
    const args = ["label", target, "--json"];
    for (const [key, value] of entries) {
      args.push(`${key}=${String(value)}`);
    }
    const { parsed } = await this.execute(args, this.defaultTimeoutMs);
    return parsed;
  }

  async send(target: string, text: string, options: HcSendOptions = {}): Promise<Record<string, unknown>> {
    await this.assertGate();
    assertHcTarget(target, "send");
    if (typeof text !== "string" || text === "") {
      throw new PiBotError("hc send requires non-empty text", "invalid_input");
    }
    const args = ["send"];
    const ifMode = options.if ?? (options.ifIdle ? "idle" : undefined);
    if (ifMode === "idle" || ifMode === "working") {
      args.push("--if", ifMode);
    }
    args.push("--json", target, text);
    const { parsed } = await this.execute(args, options.timeoutMs ?? this.defaultTimeoutMs);
    return parsed;
  }

  async read(target: string, options: HcReadOptions = {}): Promise<HcReadResult> {
    assertHcTarget(target, "read");
    const lines = options.lines ?? 80;
    if (!Number.isInteger(lines) || lines <= 0) {
      throw new PiBotError("hc read lines must be a positive integer", "invalid_input");
    }
    await this.assertGate();
    const { parsed, stdout } = await this.execute(
      ["read", "--lines", String(lines), "--json", target],
      options.timeoutMs ?? this.defaultTimeoutMs,
    );
    let output = "";
    if (typeof parsed.output === "string") output = parsed.output;
    else if (typeof parsed.text === "string") output = parsed.text;
    else if (typeof parsed.content === "string") output = parsed.content;
    else if (typeof parsed.body === "string") output = parsed.body;
    else if (typeof parsed.value === "string") output = parsed.value;
    else output = (typeof stdout === "string" ? stdout : "").trim();
    return { output, raw: parsed };
  }

  async kill(target: string): Promise<Record<string, unknown>> {
    await this.assertGate();
    assertHcTarget(target, "kill");
    const { parsed } = await this.execute(["kill", "--json", target], this.longTimeoutMs);
    return parsed;
  }

  async rm(target: string): Promise<Record<string, unknown>> {
    await this.assertGate();
    assertHcTarget(target, "rm");
    const { parsed } = await this.execute(["rm", "--json", target], this.defaultTimeoutMs);
    return parsed;
  }

  async run(params: HcRunParams): Promise<HcRunResult> {
    await this.assertGate();
    if (!params || typeof params.name !== "string" || params.name === "") {
      throw new PiBotError("hc run requires --name", "invalid_input");
    }
    if (typeof params.cwd !== "string" || params.cwd === "") {
      throw new PiBotError("hc run requires --cwd", "invalid_input");
    }
    const args = [
      "run",
      "--bg",
      "--json",
      "--name",
      params.name,
      "--cwd",
      params.cwd,
      "--outlive-parent",
      "--no-notify",
    ];
    for (const [key, value] of Object.entries(params.labels ?? {})) {
      args.push("--label", `${key}=${String(value)}`);
    }
    args.push("--", "pi");
    const piArgs = [...(params.piArgs ?? [])];
    if (params.model && !piArgs.includes("--model")) {
      piArgs.push("--model", params.model);
    }
    if (params.thinking && !piArgs.includes("--thinking")) {
      piArgs.push("--thinking", params.thinking);
    }
    args.push(...piArgs);
    const { parsed } = await this.execute(args, this.longTimeoutMs);
    const terminalObj =
      parsed.terminal && typeof parsed.terminal === "object" ? (parsed.terminal as Record<string, unknown>) : {};
    const candidate =
      parsed.address ??
      parsed.terminal_id ??
      parsed.id ??
      terminalObj.address ??
      terminalObj.id;
    if (typeof candidate !== "string" || candidate === "") {
      throw new PiBotError("hc run response missing address/id", "hc_error", { response: parsed });
    }
    return { terminal_id: candidate, address: candidate, raw: parsed };
  }

  spawnEvents(team: string, options: HcEventStreamOptions): HcEventStreamHandle {
    validateTeamName(team);
    const args = ["events", "--json", "--label", `pi_bot_team=${team}`];
    validateHcArgs(args);

    const EVENT_STREAM_STOP_TIMEOUT_MS = 500;
    let settled = false;
    let aborted = false;
    let stopping = false;
    let child: StreamProcess | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let removeAbortListener: (() => void) | null = null;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    let handlers: {
      stdoutData?: (chunk: string | Buffer) => void;
      stderrData?: (chunk: string | Buffer) => void;
      error?: (err: unknown) => void;
      close?: (code: number | null) => void;
    } = {};

    const removeListener = (emitter: any, event: string, listener: any) => {
      if (!emitter || !listener) return;
      if (typeof emitter.off === "function") emitter.off(event, listener);
      else if (typeof emitter.removeListener === "function") emitter.removeListener(event, listener);
    };
    const detachChildDataListeners = () => {
      if (!child) return;
      removeListener(child.stdout, "data", handlers.stdoutData);
      removeListener(child.stderr, "data", handlers.stderrData);
      handlers.stdoutData = undefined;
      handlers.stderrData = undefined;
    };
    const detachAll = () => {
      if (child) {
        detachChildDataListeners();
        removeListener(child, "error", handlers.error);
        removeListener(child, "close", handlers.close);
      }
      handlers = {};
      if (removeAbortListener) {
        removeAbortListener();
        removeAbortListener = null;
      }
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    };
    const settle = () => {
      if (settled) return;
      settled = true;
      detachAll();
      resolveDone();
    };
    const reportError = (err: PiBotError) => {
      if (settled || aborted) return;
      if (options.onError) {
        try {
          options.onError(err);
        } catch {
          // ignore consumer callback failure
        }
      }
    };

    const stop = () => {
      if (settled || stopping) return;
      stopping = true;
      aborted = true;
      if (removeAbortListener) {
        removeAbortListener();
        removeAbortListener = null;
      }
      detachChildDataListeners();
      if (child) {
        try {
          child.kill("SIGTERM");
        } catch {
          try {
            child.kill();
          } catch {
            // ignore
          }
        }
      }
      if (settled) return;
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null;
        settle();
      }, EVENT_STREAM_STOP_TIMEOUT_MS);
    };

    const onAbort = () => {
      stop();
    };

    if (options.signal?.aborted) {
      settle();
      return { stop: () => undefined, done };
    }

    try {
      child = this.streamRunner("hc", args, {
        windowsHide: true,
        env: this.currentEnv(),
      });
    } catch (err) {
      const code = detectErrorCode(err);
      reportError(
        new PiBotError(
          code === "ENOENT" ? "hc executable not found" : `Failed to spawn hc events: ${errorMessage(err)}`,
          code === "ENOENT" ? "hc_unavailable" : "hc_error",
          { args },
        ),
      );
      settle();
      return { stop, done };
    }

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => options.signal?.removeEventListener("abort", onAbort);
    }

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdoutBuffer = "";
    let stderrBuffer = "";

    const handleLine = (line: string) => {
      if (settled || aborted) return;
      const trimmed = line.trim();
      if (trimmed === "") return;
      try {
        const value = JSON.parse(trimmed);
        if (value && typeof value === "object" && !Array.isArray(value)) {
          options.onEvent(value as Record<string, unknown>);
        } else {
          options.onEvent({ value });
        }
      } catch {
        const err = new PiBotError(`Invalid NDJSON event line: ${trimmed.slice(0, 200)}`, "invalid_json");
        reportError(err);
      }
    };

    const consumeStdout = (chunk: string) => {
      if (settled || aborted) return;
      stdoutBuffer += chunk;
      let idx = stdoutBuffer.indexOf("\n");
      while (idx !== -1) {
        const line = stdoutBuffer.slice(0, idx).replace(/\r$/, "");
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        handleLine(line);
        idx = stdoutBuffer.indexOf("\n");
      }
    };

    handlers.stdoutData = (chunk: string | Buffer) => {
      if (settled || aborted) return;
      consumeStdout(typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk));
    };
    handlers.stderrData = (chunk: string | Buffer) => {
      if (settled || aborted) return;
      const text = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
      stderrBuffer = (stderrBuffer + text).slice(-4000);
    };
    handlers.error = (err: unknown) => {
      if (settled || aborted) return;
      const code = detectErrorCode(err);
      reportError(
        new PiBotError(
          code === "ENOENT" ? "hc executable not found" : `hc events stream error: ${errorMessage(err)}`,
          code === "ENOENT" ? "hc_unavailable" : "hc_error",
          { args },
        ),
      );
      settle();
    };
    handlers.close = (code: number | null) => {
      if (settled) return;
      if (!aborted) {
        const tail = stdoutDecoder.end();
        if (tail) consumeStdout(tail);
        if (stdoutBuffer.trim() !== "") handleLine(stdoutBuffer);
        stdoutBuffer = "";
        if (code !== 0 && code !== null) {
          const parsed = parseHcStderr(stderrBuffer);
          reportError(
            new PiBotError(
              parsed.message ?? `hc events exited with code ${code}`,
              parsed.kind ?? "hc_error",
              { args, exitCode: code, stderr: stderrBuffer },
            ),
          );
        }
      }
      settle();
    };

    child.stdout?.on("data", handlers.stdoutData);
    child.stderr?.on("data", handlers.stderrData);
    child.on("error", handlers.error);
    child.on("close", handlers.close);

    return { stop, done };
  }
}

export function createHcClient(options?: HcClientOptions): HcClient {
  return new HcClient(options);
}
