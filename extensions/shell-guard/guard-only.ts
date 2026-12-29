import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig, type ScopeGuardMode, type ShellGuardConfig } from "./config.ts";
import { inspectShellCommand, resolveDefaultTimeout, type ShellKind } from "./scope-guard.ts";

const POLICY_SECTION_KEY = "shell_guard_policy";

const PURE_FOREGROUND_POLICY = [
  "Shell execution guidelines:",
  "- Never run unbounded root/drive recursive scans (such as find /, rg --files /c, or du -sh /). Check project configuration first to locate and scope exact directories.",
  "- Never run unbounded find or recursive grep (grep -r, grep -R) at a Git repository root, including after cd. Avoid scanning .worktrees. Scope shell searches to a module or use git grep or rg with a specific path.",
  "- For filtering, counting, comparisons, and long logs, prefer shell-side filtering with concise output.",
].join("\n");

const INTERACTIVE_BACKGROUND_POLICY = [
  PURE_FOREGROUND_POLICY,
  "- For long commands, use background: true or yield_time_ms and monitor them with shell_task.",
  "- Never wait with synchronous sleep loops for a running background command or asynchronous subagent/subtask (such as sleep 60, sleep 240, or sleep 60; tail ...). Use shell_task (wait/status/output) for background commands, or end the current turn and wait for the asynchronous wake-up notification (notify_on_exit: true).",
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

export function registerShellGuard(
  pi: ExtensionAPI,
  optionsOrConfig?: RegisterShellGuardOptions | ShellGuardConfig,
): void {
  const options: RegisterShellGuardOptions = isConfig(optionsOrConfig)
    ? { configOverride: optionsOrConfig, includeBackgroundPolicy: false }
    : (optionsOrConfig ?? {});
  const configOverride = options.configOverride;
  const basePolicy = options.includeBackgroundPolicy ? INTERACTIVE_BACKGROUND_POLICY : PURE_FOREGROUND_POLICY;
  function searchPolicy() {
    const tools = pi.getActiveTools?.() ?? [];
    if (tools.includes("fffind") && tools.includes("ffgrep")) {
      return "Search first with fffind for paths and ffgrep for symbols or content. Fall back to Pi native grep/find when available.";
    }
    return "Prefer Pi native grep/find when available for code and file searches.";
  }
  let config: ShellGuardConfig = configOverride ?? loadConfig();

  pi.on("session_start", () => {
    if (!configOverride) {
      config = loadConfig();
    }
  });

  pi.on("before_agent_start", (event) => {
    if (!config.policy.enabled) return;

    const policyText = `${basePolicy}\n- ${searchPolicy()}`;
    const promptOptions = event.systemPromptOptions;
    if (
      promptOptions &&
      typeof promptOptions.sections === "object" &&
      promptOptions.sections !== null &&
      promptOptions.forceSystemPrompt === undefined
    ) {
      promptOptions.sections[POLICY_SECTION_KEY] = policyText;
      return;
    }

    return {
      systemPrompt: `${event.systemPrompt}\n\n<${POLICY_SECTION_KEY}>\n${policyText}\n</${POLICY_SECTION_KEY}>`,
    };
  });

  pi.on("tool_call", async (event, ctx) => {
    const shell = getShellKind(event.toolName);
    if (!shell) return;

    const input = event.input as ShellToolInput | undefined;
    if (!input || typeof input.command !== "string" || input.command.trim() === "") {
      return;
    }

    // 1. High-confidence unbounded recursive scan guard (using ctx.cwd for relative targets)
    const decision = inspectShellCommand(shell, input.command, config, ctx?.cwd);
    if (decision.action === "block") {
      const isSyncSleep = decision.rule === "sync-sleep";
      const reason = isSyncSleep ? decision.reason : `${decision.reason}\n${searchPolicy()}`;
      if (config.scopeGuard.mode === "confirm" && ctx?.hasUI) {
        const ok = await ctx.ui.confirm(
          isSyncSleep ? "Shell Guard: 检测到同步长等待/轮询" : "Shell Guard: 检测到无边界递归扫描",
          `${reason}\n\n命令: ${input.command}\n\n确认放行该命令吗？`,
        );
        if (!ok) return { block: true, reason };
      } else {
        // Default mode "block", or fail closed when no UI is available (-p / JSON mode).
        return { block: true, reason };
      }
    }

    // 2. Tiered default timeout injection / upper-bound clamp
    const hasValidTimeout =
      typeof input.timeout === "number" &&
      Number.isFinite(input.timeout) &&
      input.timeout > 0;
    if (!hasValidTimeout) {
      const managed = shell === "bash" && (input.background || input.yield_time_ms != null);
      input.timeout = managed ? config.timeouts.buildSeconds : resolveDefaultTimeout(shell, input.command, config).timeoutSeconds;
    } else if ((input.timeout as number) > config.timeouts.maxSeconds) {
      input.timeout = config.timeouts.maxSeconds;
    }
  });

  pi.registerCommand("shell-guard", {
    description: "查看或调整 shell-guard 拦截模式（用法: /shell-guard [status|mode <block|confirm|off>|reload]）",
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "status").toLowerCase();

      if (sub === "reload") {
        config = configOverride ?? loadConfig();
        ctx.ui.notify(
          `shell-guard 配置已重载 (mode=${config.scopeGuard.mode}, timeout=${config.timeouts.defaultSeconds}/${config.timeouts.searchSeconds}/${config.timeouts.buildSeconds}s, max=${config.timeouts.maxSeconds}s)`,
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
        config = {
          ...config,
          scopeGuard: {
            ...config.scopeGuard,
            mode: nextMode as ScopeGuardMode,
          },
        };
        ctx.ui.notify(`shell-guard 拦截模式已切换为: ${nextMode}（当前会话生效）`, "info");
        return;
      }

      ctx.ui.notify(
        `shell-guard: mode=${config.scopeGuard.mode}, timeouts(default/search/build/max)=${config.timeouts.defaultSeconds}/${config.timeouts.searchSeconds}/${config.timeouts.buildSeconds}/${config.timeouts.maxSeconds}s, policy=${config.policy.enabled ? "on" : "off"}`,
        "info",
      );
    },
  });
}

/** Pure guard-only extension entry: scan protection, timeout injection and /shell-guard only. */
export default async function shellGuardOnlyExtension(pi: ExtensionAPI): Promise<void> {
  registerShellGuard(pi);
}
