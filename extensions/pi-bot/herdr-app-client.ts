import { PiBotError, versionAtLeast } from "./hc-client.ts";
import {
  execFileCliRunner,
  normalizeCliResult,
  type CliRunner,
  type CliRunOptions,
  type CliRunResult,
} from "./hc-client.ts";

export { PiBotError };
export type { CliRunner, CliRunOptions, CliRunResult };

export const HERDR_APP_MIN_VERSION = "0.1.21";
export const HERDR_APP_TIMEOUT_MS = 5000;
export const HERDR_APP_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

export type HerdrAppUnavailableReason = "herdr_app_unavailable" | "herdr_app_version_unsupported";

export interface HerdrAppAvailable {
  available: true;
  version: string;
}

export interface HerdrAppUnavailable {
  available: false;
  reason: HerdrAppUnavailableReason;
  detail?: string;
  version?: string;
}

export type HerdrAppAvailability = HerdrAppAvailable | HerdrAppUnavailable;

export interface HerdrAppResult {
  ok: boolean;
  available: boolean;
  reason?: HerdrAppUnavailableReason | string;
  detail?: string;
  [key: string]: unknown;
}

export interface HerdrAppStatusResult extends HerdrAppResult {
  version?: string;
}

export interface HerdrAppLsResult extends HerdrAppResult {
  spaces: Array<Record<string, unknown>>;
}

export interface HerdrAppClientOptions {
  runner?: CliRunner;
  env?: NodeJS.ProcessEnv;
  minVersion?: string;
  timeoutMs?: number;
  maxBuffer?: number;
}

export interface HerdrAppSpaceNewInput {
  name: string;
  folder: string;
  tab?: string;
  argv?: string[];
  focus?: boolean;
}

export interface HerdrAppTabNewInput {
  space: string;
  name: string;
  folder: string;
  argv?: string[];
  focus?: boolean;
}

export interface HerdrAppSpaceCloseInput {
  id: string;
  confirmed?: boolean;
}

const UNAVAILABLE_PATTERNS: RegExp[] = [
  /no\s+(?:active\s+|running\s+|open\s+)?window/i,
  /window\s+(?:is\s+)?(?:not\s+(?:running|open|available)|closed|unavailable)/i,
  /not\s+running/i,
  /not\s+available/i,
  /connection\s+(?:refused|closed|lost|reset|failed|dropped)/i,
  /econnrefused|econnreset|epipe|broken\s+pipe|enotfound/i,
  /socket.*(?:closed|unavailable|disconnect)/i,
  /disconnected/i,
  /window\s+closed/i,
  /app\s+not\s+running/i,
  /(?:failed|unable|cannot)\s+to\s+connect/i,
  /named\s+pipe/i,
  /无.*窗口|窗口.*(?:未|关闭|不可用)|连接.*(?:断开|失败)/i,
];

const VALIDATION_PATTERNS: RegExp[] = [
  /unknown\s+(?:command|subcommand|action|field|argument|option)/i,
  /unrecognized\s+(?:command|argument|option|field)/i,
  /unexpected\s+(?:argument|field|token)/i,
  /invalid\s+(?:command|argument|field|payload|json|value|parameter)/i,
  /(?:missing|requires?)\s+(?:required\s+)?(?:argument|field|parameter|property|value)/i,
  /(?:argument|field|parameter)\s+(?:is\s+)?required/i,
  /usage:/i,
  /must\s+be\s+(?:a|an|one of|between)/i,
  /expected\s+(?:a|an|one of|object|string|number|array)/i,
  /validation/i,
  /param(?:eter)?\s+validation/i,
];

export function isWindowUnavailableMessage(text: string): boolean {
  return UNAVAILABLE_PATTERNS.some((re) => re.test(text));
}

export function isValidationErrorMessage(text: string): boolean {
  return VALIDATION_PATTERNS.some((re) => re.test(text));
}

function rawErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "";
}

function errnoCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function extractObjectError(obj: Record<string, unknown>): string | null {
  const err = obj.error;
  if (typeof err === "string" && err !== "") return err;
  if (err && typeof err === "object" && !Array.isArray(err)) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string" && message !== "") return message;
  }
  return null;
}

export class HerdrAppClient {
  runner: CliRunner;
  env?: NodeJS.ProcessEnv;
  minVersion: string;
  timeoutMs: number;
  maxBuffer: number;

  private availabilityCache: HerdrAppAvailability | null = null;
  private availabilityInFlight: Promise<HerdrAppAvailability> | null = null;

  constructor(options: HerdrAppClientOptions = {}) {
    this.runner = options.runner ?? execFileCliRunner;
    this.env = options.env;
    this.minVersion = options.minVersion ?? HERDR_APP_MIN_VERSION;
    this.timeoutMs = options.timeoutMs ?? HERDR_APP_TIMEOUT_MS;
    this.maxBuffer = options.maxBuffer ?? HERDR_APP_MAX_BUFFER_BYTES;
  }

  invalidateAvailabilityCache(): void {
    this.availabilityCache = null;
    this.availabilityInFlight = null;
  }

  private async invoke(args: string[]): Promise<ReturnType<typeof normalizeCliResult>> {
    if (args.length === 0) {
      throw new PiBotError("herdr-app must never be invoked without arguments", "invalid_input");
    }
    let raw: CliRunResult | null;
    try {
      raw = await this.runner("herdr-app", args, {
        timeout: this.timeoutMs,
        timeoutMs: this.timeoutMs,
        windowsHide: true,
        maxBuffer: this.maxBuffer,
        env: this.env,
      });
    } catch (err) {
      const code = errnoCode(err);
      const wrapped = new Error(rawErrorMessage(err) || "herdr-app invocation failed");
      (wrapped as NodeJS.ErrnoException).code = code;
      return normalizeCliResult({ exitCode: 1, stdout: "", stderr: "", error: wrapped });
    }
    return normalizeCliResult(raw);
  }

  async checkAvailability(force: boolean = false): Promise<HerdrAppAvailability> {
    if (!force && this.availabilityCache) return this.availabilityCache;
    if (!force && this.availabilityInFlight) return this.availabilityInFlight;
    const request = this.invoke(["--version"])
      .then((result): HerdrAppAvailability => {
        if (result.error && errnoCode(result.error) === "ENOENT") {
          return { available: false, reason: "herdr_app_unavailable", detail: "herdr-app executable not found" };
        }
        if (result.timedOut) {
          return { available: false, reason: "herdr_app_unavailable", detail: "herdr-app --version timed out" };
        }
        const combined = `${result.stdout}\n${result.stderr}`.trim();
        if (result.exitCode !== 0) {
          return {
            available: false,
            reason: "herdr_app_unavailable",
            detail: combined !== "" ? combined.slice(0, 500) : `herdr-app --version exited with code ${result.exitCode}`,
          };
        }
        const match = /(\d+\.\d+\.\d+)/.exec(combined);
        if (!match) {
          return {
            available: false,
            reason: "herdr_app_unavailable",
            detail: "herdr-app --version output did not contain a semantic version",
          };
        }
        const version = match[1];
        if (!versionAtLeast(version, this.minVersion)) {
          return {
            available: false,
            reason: "herdr_app_version_unsupported",
            version,
            detail: `herdr-app ${version} is below required ${this.minVersion}`,
          };
        }
        return { available: true, version };
      });
    this.availabilityInFlight = request;
    const availability = await request;
    if (this.availabilityInFlight === request) {
      this.availabilityInFlight = null;
      const transientTimedOut =
        !availability.available &&
        availability.reason === "herdr_app_unavailable" &&
        /timed?\s*out/i.test(availability.detail ?? "");
      if (!transientTimedOut) {
        this.availabilityCache = availability;
      }
    }
    return availability;
  }

  private unavailableResult(
    availability: HerdrAppUnavailable,
    extra: Record<string, unknown> = {},
  ): HerdrAppResult {
    return {
      ok: false,
      available: false,
      reason: availability.reason,
      detail: availability.detail,
      ...extra,
    };
  }

  private decodeErrorText(stdout: string, stderr: string, error: unknown): string {
    const parts: string[] = [];
    const stderrTrimmed = stderr.trim();
    if (stderrTrimmed !== "") {
      try {
        const parsed = JSON.parse(stderrTrimmed) as Record<string, unknown>;
        const err = parsed.error;
        if (typeof err === "string") parts.push(err);
        else if (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") {
          parts.push((err as { message: string }).message);
        } else {
          parts.push(stderrTrimmed);
        }
      } catch {
        parts.push(stderrTrimmed);
      }
    }
    const stdoutTrimmed = stdout.trim();
    if (stdoutTrimmed !== "") {
      try {
        const parsed = JSON.parse(stdoutTrimmed) as Record<string, unknown>;
        if (typeof parsed.error === "string") parts.push(parsed.error);
        else if (parsed.error && typeof parsed.error === "object") {
          const msg = (parsed.error as { message?: unknown }).message;
          if (typeof msg === "string") parts.push(msg);
        }
      } catch {
        // plain output; do not treat arbitrary stdout as error text
      }
    }
    const msg = rawErrorMessage(error);
    if (parts.length === 0 && msg !== "") parts.push(msg);
    return parts.join(" ").trim();
  }

  async status(): Promise<HerdrAppStatusResult> {
    const availability = await this.checkAvailability();
    if (!availability.available) {
      return this.unavailableResult(availability);
    }
    const result = await this.invoke(["status"]);
    if (result.error && errnoCode(result.error) === "ENOENT") {
      this.availabilityCache = {
        available: false,
        reason: "herdr_app_unavailable",
        detail: "herdr-app executable not found",
      };
      return this.unavailableResult(this.availabilityCache);
    }
    if (result.timedOut) {
      return {
        ok: false,
        available: false,
        reason: "herdr_app_unavailable",
        detail: "herdr-app status timed out",
        version: availability.version,
      };
    }
    if (result.exitCode !== 0) {
      const detail = this.decodeErrorText(result.stdout, result.stderr, result.error);
      if (isValidationErrorMessage(detail)) {
        throw new PiBotError(detail, "invalid_input", { command: "status" });
      }
      return {
        ok: false,
        available: false,
        reason: "herdr_app_unavailable",
        detail: detail || `herdr-app status exited with code ${result.exitCode}`,
        version: availability.version,
      };
    }
    const text = result.stdout.trim();
    if (text === "") {
      return { ok: true, available: true, version: availability.version };
    }
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const detail = extractObjectError(obj);
        if (detail !== null) {
          if (isValidationErrorMessage(detail)) {
            throw new PiBotError(detail, "invalid_input", { command: "status" });
          }
          return {
            ok: false,
            available: false,
            reason: "herdr_app_unavailable",
            detail,
            version: availability.version,
          };
        }
        return { ...obj, ok: true, available: true, version: availability.version };
      }
      return { ok: true, available: true, version: availability.version, status: parsed };
    } catch (err) {
      if (err instanceof PiBotError) throw err;
      return { ok: true, available: true, version: availability.version, status: text };
    }
  }

  async do(command: string, payload: unknown): Promise<HerdrAppResult> {
    if (typeof command !== "string" || command.trim() === "") {
      throw new PiBotError("herdr-app do requires a command", "invalid_input");
    }
    const availability = await this.checkAvailability();
    if (!availability.available) {
      return this.unavailableResult(availability, { command });
    }
    const result = await this.invoke(["do", command, JSON.stringify(payload ?? {})]);

    if (result.error && errnoCode(result.error) === "ENOENT") {
      this.availabilityCache = {
        available: false,
        reason: "herdr_app_unavailable",
        detail: "herdr-app executable not found",
      };
      return this.unavailableResult(this.availabilityCache, { command });
    }

    if (result.timedOut) {
      return {
        ok: false,
        available: false,
        reason: "herdr_app_unavailable",
        detail: `herdr-app do ${command} timed out`,
        command,
      };
    }

    const stdoutText = result.stdout.trim();
    let parsed: Record<string, unknown> | null = null;
    if (stdoutText !== "") {
      try {
        const value = JSON.parse(stdoutText);
        if (value && typeof value === "object" && !Array.isArray(value)) {
          parsed = value as Record<string, unknown>;
        } else {
          parsed = { value };
        }
      } catch {
        parsed = null;
      }
    }

    if (result.exitCode !== 0) {
      const detail = this.decodeErrorText(result.stdout, result.stderr, result.error);
      if (isValidationErrorMessage(detail)) {
        throw new PiBotError(detail || `herdr-app do ${command} rejected input`, "invalid_input", {
          command,
          exitCode: result.exitCode,
        });
      }
      if (isWindowUnavailableMessage(detail) || detail === "") {
        return {
          ok: false,
          available: false,
          reason: "herdr_app_unavailable",
          detail: detail || `herdr-app do ${command} exited with code ${result.exitCode}`,
          command,
        };
      }
      throw new PiBotError(detail, "herdr_app_error", { command, exitCode: result.exitCode });
    }

    if (parsed) {
      const errorDetail = extractObjectError(parsed);
      if (errorDetail !== null) {
        if (isValidationErrorMessage(errorDetail)) {
          throw new PiBotError(errorDetail, "invalid_input", { command, error: parsed.error });
        }
        if (isWindowUnavailableMessage(errorDetail)) {
          return {
            ok: false,
            available: false,
            reason: "herdr_app_unavailable",
            detail: errorDetail,
            command,
          };
        }
        throw new PiBotError(errorDetail, "herdr_app_error", { command, error: parsed.error });
      }
    }

    if (stdoutText === "") {
      return { ok: true, available: true, command };
    }

    if (parsed === null) {
      // A non-JSON success payload is still usable text output (e.g. human status from a command).
      return { ok: true, available: true, command, text: stdoutText };
    }

    return { ...parsed, ok: true, available: true, command };
  }

  async spaceNew(input: HerdrAppSpaceNewInput): Promise<HerdrAppResult> {
    if (!input || typeof input.name !== "string" || typeof input.folder !== "string") {
      throw new PiBotError("space.new requires name and folder", "invalid_input");
    }
    const payload: Record<string, unknown> = {
      name: input.name,
      folder: input.folder,
      tab: input.tab ?? "control",
      focus: input.focus ?? false,
    };
    if (input.argv !== undefined) payload.argv = input.argv;
    return this.do("space.new", payload);
  }

  async spaceClose(input: string | HerdrAppSpaceCloseInput): Promise<HerdrAppResult> {
    const id = typeof input === "string" ? input : input?.id;
    if (typeof id !== "string" || id === "") {
      throw new PiBotError("space.close requires id", "invalid_input");
    }
    if (typeof input !== "string" && input?.confirmed === false) {
      throw new PiBotError("space.close requires confirmed: true", "invalid_input");
    }
    return this.do("space.close", { id, confirmed: true });
  }

  async spaceSelect(input: string | { id: string }): Promise<HerdrAppResult> {
    const id = typeof input === "string" ? input : input?.id;
    if (typeof id !== "string" || id === "") {
      throw new PiBotError("space.select requires id", "invalid_input");
    }
    return this.do("space.select", { id });
  }

  async tabNew(input: HerdrAppTabNewInput): Promise<HerdrAppResult> {
    if (
      !input ||
      typeof input.space !== "string" ||
      typeof input.name !== "string" ||
      typeof input.folder !== "string"
    ) {
      throw new PiBotError("tab.new requires space, name and folder", "invalid_input");
    }
    const payload: Record<string, unknown> = {
      space: input.space,
      name: input.name,
      folder: input.folder,
      focus: input.focus ?? false,
    };
    if (input.argv !== undefined) payload.argv = input.argv;
    return this.do("tab.new", payload);
  }

  async tabSelect(input: string | { id: string }): Promise<HerdrAppResult> {
    const id = typeof input === "string" ? input : input?.id;
    if (typeof id !== "string" || id === "") {
      throw new PiBotError("tab.select requires id", "invalid_input");
    }
    return this.do("tab.select", { id });
  }

  async agentFocus(input: string | { terminal: string }): Promise<HerdrAppResult> {
    const terminal = typeof input === "string" ? input : input?.terminal;
    if (typeof terminal !== "string" || terminal === "") {
      throw new PiBotError("agent.focus requires terminal", "invalid_input");
    }
    return this.do("agent.focus", { terminal });
  }

  async ls(): Promise<HerdrAppLsResult> {
    const availability = await this.checkAvailability();
    if (!availability.available) {
      return {
        ok: false,
        available: false,
        reason: availability.reason,
        detail: availability.detail,
        spaces: [],
      };
    }
    const result = await this.invoke(["ls"]);
    if (result.error && errnoCode(result.error) === "ENOENT") {
      this.availabilityCache = {
        available: false,
        reason: "herdr_app_unavailable",
        detail: "herdr-app executable not found",
      };
      return {
        ok: false,
        available: false,
        reason: this.availabilityCache.reason,
        detail: this.availabilityCache.detail,
        spaces: [],
      };
    }
    if (result.timedOut || result.exitCode !== 0) {
      const detail = result.timedOut
        ? "herdr-app ls timed out"
        : this.decodeErrorText(result.stdout, result.stderr, result.error);
      if (!result.timedOut && isValidationErrorMessage(detail)) {
        throw new PiBotError(detail, "invalid_input", { command: "ls" });
      }
      return {
        ok: false,
        available: false,
        reason: "herdr_app_unavailable",
        detail: detail || `herdr-app ls exited with code ${result.exitCode}`,
        spaces: [],
      };
    }
    const text = result.stdout.trim();
    if (text === "") return { ok: true, available: true, spaces: [] };
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const detail = extractObjectError(obj);
        if (detail !== null) {
          if (isValidationErrorMessage(detail)) {
            throw new PiBotError(detail, "invalid_input", { command: "ls" });
          }
          return {
            ok: false,
            available: false,
            reason: "herdr_app_unavailable",
            detail,
            spaces: [],
          };
        }
        const spaces = Array.isArray(obj.spaces) ? (obj.spaces as Array<Record<string, unknown>>) : [];
        return { ...obj, ok: true, available: true, spaces };
      }
      if (Array.isArray(parsed)) {
        return { ok: true, available: true, spaces: parsed as Array<Record<string, unknown>> };
      }
      return { ok: true, available: true, spaces: [] };
    } catch (err) {
      if (err instanceof PiBotError) throw err;
      throw new PiBotError("Invalid JSON from herdr-app ls", "invalid_json", { stdout: text.slice(0, 2000) });
    }
  }
}

export function createHerdrAppClient(options?: HerdrAppClientOptions): HerdrAppClient {
  return new HerdrAppClient(options);
}
