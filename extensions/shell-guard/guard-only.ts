import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatDiagnostic, isProbe } from "../_shared/core/diagnostics.ts";
import { extractErrorSignature, normalizeCommandKey, type RetryCheck } from "../_shared/core/retry-guard.ts";
import { detectActiveCapabilities } from "../_shared/pi/capabilities.ts";
import { registerGovernance } from "../_shared/pi/governance.ts";
import { applyPromptSection } from "../_shared/pi/prompt-section.ts";
import { loadConfig, type ScopeGuardMode, type ShellGuardConfig } from "./config.ts";
import { enhanceTruncatedShellOutput } from "./head-tail.ts";
import { buildSyncSleepBlock, inspectShellCommand, resolveDefaultTimeout, type ScopeGuardDecision, type ShellKind } from "./scope-guard.ts";

const POLICY_SECTION_KEY = "shell_guard_policy";

const PURE_FOREGROUND_POLICY = [
  "Shell execution guidelines:",
  "- Never run unbounded root/drive recursive scans (such as find /, rg --files /c, or du -sh /). Check project configuration first to locate and scope exact directories.",
  "- Never run unbounded find or recursive grep (grep -r, grep -R) at a Git repository root, including after cd. Avoid scanning .worktrees. Prefer dedicated search tools or git grep / rg (which respect .gitignore and skip build/target directories) over GNU find or grep -r.",
  "- Do not pipe build or test commands (such as mvn, npm test, pytest, cargo test) through head or tail—piping hides exit codes and drops the first compiler error; truncated shell outputs automatically keep the head preview, first error anchor, and tail. Use shell-side filtering only for read-only log inspection or data slicing.",
].join("\n");

const INTERACTIVE_BACKGROUND_POLICY = [
  PURE_FOREGROUND_POLICY,
  "- For long commands, use background: true or yield_time_ms and monitor them with shell_task.",
  "- Never wait for a background command or asynchronous subagent/subtask with synchronous sleep loops (such as sleep 60, sleep 240, or sleep 60 followed by tail). Check shell_task briefly. Only end the current turn to await a wake-up notification when it is armed (notify_on_exit: true or wake_armed=true).",
].join("\n");

interface ShellToolInput {
  command?: unknown;
  timeout?: unknown;
  background?: boolean;
  yield_time_ms?: number;
}

export interface RegisterShellGuardOptions {
  configOverride?: ShellGuardConfig;
  includeBackgroundPolicy?: boolean;
}

function isConfig(value: ShellGuardConfig | RegisterShellGuardOptions | undefined): value is ShellGuardConfig {
  const candidate = value as Partial<ShellGuardConfig> | undefined;
  return Boolean(candidate && typeof candidate === "object" && candidate.scopeGuard && candidate.timeouts && candidate.policy);
}

function getShellKind(toolName: string): ShellKind | null {
  if (toolName === "bash") return "bash";
  if (toolName === "powershell") return "powershell";
  return null;
}

/** Allowed shell calls awaiting their result, so the failure breaker can time and attribute the outcome. */
const MAX_IN_FLIGHT = 64;
interface InFlightCall {
  commandKey: string;
  command: string;
  startedAt: number;
}

function buildRetryBreakBlock(check: Extract<RetryCheck, { blocked: true }>): ScopeGuardDecision {
  return {
    action: "block",
    rule: "retry-break",
    matchedTarget: check.errorSignature,
    reason: formatDiagnostic("shell-guard", "retry-break",
      `同一命令已连续失败 ${check.count} 次（阈值 ${check.threshold}），错误签名: ${check.errorSignature}。` +
      "停止盲目重试：先分析根因并修改代码或方案，或向用户汇报外部环境/配置阻塞。"),
  };
}

/** Collect the textual outcome of a shell tool result (content parts and common detail fields). */
function resultText(content: unknown, details: unknown): string {
  const parts: string[] = [];
  if (typeof content === "string") parts.push(content);
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
        parts.push(String((part as { text?: unknown }).text ?? ""));
      }
    }
  }
  if (details && typeof details === "object") {
    const record = details as Record<string, unknown>;
    for (const key of ["error", "stderr", "message", "output", "reason"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) parts.push(value);
    }
  }
  return parts.filter(Boolean).join("\n");
}

const TIMED_OUT_PATTERN = /\btimed?\s?out\b|\btimeout\b|\btime limit\b/i;
const SHELL_SEARCH_CMD_PATTERN = /(?:^|[;&|]\s*)(?:find|grep|egrep|fgrep|Get-ChildItem|gci|Select-String)\b/i;

export function registerShellGuard(
  pi: ExtensionAPI,
  optionsOrConfig?: RegisterShellGuardOptions | ShellGuardConfig,
): void {
  const options: RegisterShellGuardOptions = isConfig(optionsOrConfig)
    ? { configOverride: optionsOrConfig, includeBackgroundPolicy: false }
    : (optionsOrConfig ?? {});
  const governance = registerGovernance(pi);
  const configOverride = options.configOverride;
  let modeOverride: ScopeGuardMode | undefined;
  let config = configOverride ?? loadConfig();
  const inFlight = new Map<string, InFlightCall>();

  function hints() {
    const { hasFff, hasShellTask } = detectActiveCapabilities(pi);
    return {
      background: options.includeBackgroundPolicy && hasShellTask,
      search: hasFff
        ? "Search first with fffind for paths and ffgrep for symbols or content. Fall back to Pi native grep/find when available."
        : "Prefer Pi native grep/find when available for code and file searches.",
    };
  }

  pi.on("session_start", () => {
    config = configOverride ?? loadConfig();
    if (modeOverride) config = { ...config, scopeGuard: { ...config.scopeGuard, mode: modeOverride } };
  });
  pi.on("session_shutdown", () => { modeOverride = undefined; inFlight.clear(); });

  pi.on("before_agent_start", (event) => {
    if (!config.policy.enabled) return;
    const { background, search } = hints();
    const policy = background ? INTERACTIVE_BACKGROUND_POLICY : PURE_FOREGROUND_POLICY;
    return applyPromptSection(event, POLICY_SECTION_KEY, `${policy}\n- ${search}`);
  });

  pi.on("tool_call", async (event, ctx) => {
    const { polls, retries, diagnostics } = governance(ctx);
    const probe = isProbe(event.toolCallId);
    const shell = getShellKind(event.toolName);
    const input = event.input as ShellToolInput | undefined;
    if (!shell || !input || typeof input.command !== "string" || input.command.trim() === "") {
      if (!probe) polls.sleep(0);
      return;
    }
    const commandKey = normalizeCommandKey(shell, input.command);

    const managed = input.background === true || input.yield_time_ms != null;
    const immediate = options.includeBackgroundPolicy === true && managed && (input.yield_time_ms ?? 0) === 0;
    let decision = inspectShellCommand(shell, input.command, config, ctx?.cwd, immediate);
    if (!probe && config.scopeGuard.mode !== "off") {
      const retry = retries.check(commandKey);
      if (retry.blocked) decision = buildRetryBreakBlock(retry);
      else if (decision.action === "allow" && polls.sleep(decision.pureSleepSeconds ?? 0) === "break") {
        decision = buildSyncSleepBlock("连续纯等待累计至少 30 秒");
      }
    }
    if (decision.action === "block") {
      const { background, search } = hints();
      const hint = decision.rule === "sync-sleep"
        ? (background ? "等待后台命令请用 shell_task 短暂检查进度。" : "")
        : decision.rule === "retry-break" ? "" : search;
      const reason = hint ? `${decision.reason}\n${hint}` : decision.reason;
      const title = decision.rule === "sync-sleep"
        ? "Shell Guard: 检测到同步长等待/轮询"
        : decision.rule === "retry-break" ? "Shell Guard: 检测到同类命令连续失败" : "Shell Guard: 检测到无边界递归扫描";
      const approved = config.scopeGuard.mode === "confirm" && ctx?.hasUI &&
        await ctx.ui.confirm(title, `${reason}\n\n命令: ${input.command}\n\n确认放行该命令吗？`);
      if (!approved) {
        diagnostics.record("shell-guard", decision.rule, reason, event.toolCallId);
        return { block: true, reason };
      }
    }

    // 2. Tiered default timeout injection / upper-bound clamp
    const hasValidTimeout =
      typeof input.timeout === "number" &&
      Number.isFinite(input.timeout) &&
      input.timeout > 0;
    if (!hasValidTimeout) {
      input.timeout = managed ? config.timeouts.buildSeconds : resolveDefaultTimeout(shell, input.command, config).timeoutSeconds;
    } else if ((input.timeout as number) > config.timeouts.maxSeconds) {
      input.timeout = config.timeouts.maxSeconds;
    }
    if (!probe) {
      if (inFlight.size >= MAX_IN_FLIGHT) {
        const oldest = inFlight.keys().next().value;
        if (oldest !== undefined) inFlight.delete(oldest);
      }
      inFlight.set(event.toolCallId, { commandKey, command: input.command, startedAt: Date.now() });
    }
  });

  pi.on("tool_result", (event, ctx) => {
    if (!getShellKind(event.toolName) || isProbe(event.toolCallId)) return;
    const enhanced = enhanceTruncatedShellOutput(event.content, event.details);
    let nextContent = enhanced?.content;
    const call = inFlight.get(event.toolCallId);
    if (call) {
      inFlight.delete(event.toolCallId);
      const text = resultText(event.content, event.details);
      const timedOut = TIMED_OUT_PATTERN.test(text);
      if (event.isError) {
        const evidence = enhanced ? enhanced.scanned + "\n" + text : text;
        governance(ctx).retries.recordFailure(call.commandKey, extractErrorSignature(evidence), {
          durationMs: Date.now() - call.startedAt,
          timedOut,
        });
        // Redirect timed-out shell grep/find calls to indexed/gitignore-aware search tools before the model retries.
        if (timedOut && SHELL_SEARCH_CMD_PATTERN.test(call.command) && Array.isArray(nextContent ?? event.content)) {
          const base = [...(nextContent ?? event.content)];
          const hint = formatDiagnostic("shell-guard", "search-timeout",
            `Shell find/grep timed out (often caused by crawling build/target dirs on disk). ${hints().search} Or use git grep / rg with an explicit module path.`);
          base.push({ type: "text", text: `\n${hint}` });
          nextContent = base;
        }
      } else {
        governance(ctx).retries.recordSuccess(call.commandKey);
      }
    }
    return nextContent ? { content: nextContent as typeof event.content } : undefined;
  });

  pi.registerCommand("shell-guard", {
    description: "查看或调整 shell-guard 拦截模式（用法: /shell-guard [status|mode <block|confirm|off>|reload]）",
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "status").toLowerCase();

      if (sub === "reload") {
        modeOverride = undefined;
        config = configOverride ?? loadConfig();
        ctx.ui.notify(
          `shell-guard 配置已重载，会话模式覆盖已清除 (mode=${config.scopeGuard.mode}, timeout=${config.timeouts.defaultSeconds}/${config.timeouts.searchSeconds}/${config.timeouts.buildSeconds}s, max=${config.timeouts.maxSeconds}s)`,
          "info",
        );
        return;
      }

      if (sub === "mode") {
        const nextMode = parts[1]?.toLowerCase();
        if (nextMode !== "block" && nextMode !== "confirm" && nextMode !== "off") {
          ctx.ui.notify("用法: /shell-guard mode <block|confirm|off>", "warning");
          return;
        }
        modeOverride = nextMode;
        config = { ...config, scopeGuard: { ...config.scopeGuard, mode: nextMode } };
        ctx.ui.notify(`shell-guard 拦截模式已切换为: ${nextMode}（当前会话生效）`, "info");
        return;
      }

      ctx.ui.notify(
        `shell-guard: mode=${config.scopeGuard.mode}, timeouts(default/search/build/max)=${config.timeouts.defaultSeconds}/${config.timeouts.searchSeconds}/${config.timeouts.buildSeconds}/${config.timeouts.maxSeconds}s, policy=${config.policy.enabled ? "on" : "off"}\n${governance(ctx).diagnostics.summary()}`,
        "info",
      );
    },
  });
}

/** Pure guard-only extension entry: scan protection, timeout injection and /shell-guard only. */
export default async function shellGuardOnlyExtension(pi: ExtensionAPI): Promise<void> {
  registerShellGuard(pi);
}
