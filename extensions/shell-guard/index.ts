import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig, type ScopeGuardMode, type ShellGuardConfig } from "./config.ts";
import { inspectShellCommand, resolveDefaultTimeout, type ShellKind } from "./scope-guard.ts";

const POLICY_SECTION_KEY = "shell_guard_policy";

const SHELL_GUARD_POLICY = [
  "Shell execution guidelines:",
  "- Never run unbounded root/drive recursive scans (such as find /, rg --files /c, or du -sh /). Check project configuration first to locate and scope exact directories.",
  "- On Windows, avoid grep -R over .worktrees or whole repositories; prefer rg, git grep, or Pi native grep/find.",
  "- For filtering, counting, comparisons, and long logs, prefer shell-side filtering with concise output. Run long commands with background: true or yield_time_ms and monitor them with shell_task.",
  "- Never poll a running background command with synchronous sleep loops (such as sleep 60; tail ...). Use shell_task (wait/status/output) or set notify_on_exit: true instead.",
].join("\n");

interface ShellToolInput {
  command?: unknown;
  timeout?: unknown;
  background?: boolean;
  yield_time_ms?: number;
}

function getShellKind(toolName: string): ShellKind | null {
  if (toolName === "bash") return "bash";
  if (toolName === "powershell") return "powershell";
  return null;
}

export function registerShellGuard(pi: ExtensionAPI, configOverride?: ShellGuardConfig): void {
  let config: ShellGuardConfig = configOverride ?? loadConfig();

  pi.on("session_start", () => {
    if (!configOverride) {
      config = loadConfig();
    }
  });

  pi.on("before_agent_start", (event) => {
    if (!config.policy.enabled) return;

    const options = event.systemPromptOptions;
    if (
      options &&
      typeof options.sections === "object" &&
      options.sections !== null &&
      options.forceSystemPrompt === undefined
    ) {
      options.sections[POLICY_SECTION_KEY] = SHELL_GUARD_POLICY;
      return;
    }

    return {
      systemPrompt: `${event.systemPrompt}\n\n<${POLICY_SECTION_KEY}>\n${SHELL_GUARD_POLICY}\n</${POLICY_SECTION_KEY}>`,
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
      if (config.scopeGuard.mode === "confirm" && ctx?.hasUI) {
        const ok = await ctx.ui.confirm(
          "Shell Guard: 检测到全盘/根目录递归扫描",
          `${decision.reason}\n\n命令: ${input.command}\n\n确认放行该命令吗？`,
        );
        if (!ok) {
          return { block: true, reason: decision.reason };
        }
      } else {
        // Default mode "block", or fail closed when no UI is available (-p / JSON mode).
        return { block: true, reason: decision.reason };
      }
    }

    // 2. Tiered default timeout injection / upper-bound clamp
    if (input.timeout === undefined) {
      const managed = shell === "bash" && (input.background || input.yield_time_ms != null);
      input.timeout = managed ? config.timeouts.buildSeconds : resolveDefaultTimeout(shell, input.command, config).timeoutSeconds;
    } else if (
      typeof input.timeout === "number" &&
      Number.isFinite(input.timeout) &&
      input.timeout > config.timeouts.maxSeconds
    ) {
      input.timeout = config.timeouts.maxSeconds;
    }
  });

  pi.registerCommand("shell-guard", {
    description: "查看或调整 shell-guard 拦截模式（用法: /shell-guard [status|mode <block|confirm|off>|reload]）",
    handler: async (args, ctx) => {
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

export default async function shellGuardExtension(pi: ExtensionAPI): Promise<void> {
  registerShellGuard(pi);
  const { registerBackgroundShell } = await import("./background.ts");
  registerBackgroundShell(pi);
}
