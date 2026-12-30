import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import {
  createBashToolDefinition,
  createPowerShellToolDefinition,
  getAgentDir,
  getPowerShellConfig,
  getShellConfig,
  SHELL_COMMAND_ENV_VAR,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatDiagnostic, isProbe } from "../_shared/core/diagnostics.ts";
import { clipUtf8Head } from "../_shared/core/utf8.ts";
import { registerGovernance } from "../_shared/pi/governance.ts";
import { baseCommandName, splitShellSegments, unwrapCommandTokens } from "./scope-guard.ts";
import { ShellTasks } from "./shell-tasks.ts";

type Result = ReturnType<ShellTasks["status"]>;
type Summary = ReturnType<ShellTasks["list"]>[number];
const summaryFields = {
  task_id: Type.String(),
  shell: Type.Optional(Type.String({ enum: ["bash", "powershell"] })),
  pid: Type.Number(),
  status: Type.String(),
  exit_code: Type.Union([Type.Number(), Type.Null()]),
  wall_time_seconds: Type.Number(),
  stdin_open: Type.Boolean(),
  error: Type.Optional(Type.String()),
};
const taskSchema = Type.Object({
  ...summaryFields,
  output: Type.String(),
  output_bytes: Type.Number(),
  wake_armed: Type.Boolean(),
  poll: Type.Optional(Type.String({ enum: ["warn", "break"] })),
  truncated: Type.Boolean(),
  log_path: Type.String(),
  log_truncated: Type.Boolean(),
});
const actions = ["list", "status", "output", "wait", "stdin", "kill"];
const taskParams = Type.Object({
  action: Type.String({ enum: actions }),
  task_id: Type.Optional(Type.String({ description: "Required except for list" })),
  tail_lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Last lines for output, up to 3000 bytes" })),
  wait_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 60000, description: "Brief wait (default 10000 ms). Avoid polling. A third unchanged poll skips the wait and arms auto-wake for a running task." })),
  data: Type.Optional(Type.String({ maxLength: 16384, description: "Exact stdin text, include a newline to submit a line. Do not send secrets." })),
  eof: Type.Optional(Type.Boolean({ description: "Close stdin after writing" })),
});

const MAX_FORMAT_BYTES = 3700;
const SHELL_NAMES = new Set(["bash", "sh", "pwsh", "powershell", "cmd"]);

function line(s: Summary) {
  const details = [
    s.shell === "powershell" ? "powershell" : "",
    `${s.wall_time_seconds}s`,
    s.exit_code === null ? "" : `exit ${s.exit_code}`,
    s.stdin_open ? "stdin open" : "",
  ].filter(Boolean).join(", ");
  return `${s.task_id} ${s.status} (${details})`;
}

function format(s: Result) {
  const text = [
    line(s),
    `Log${s.log_truncated ? " (incomplete)" : ""}: ${s.log_path}`,
    s.error,
    s.truncated ? "[output tail]" : undefined,
    s.output,
  ].filter(Boolean).join("\n");
  return clipUtf8Head(text, MAX_FORMAT_BYTES).text;
}

function reply(s: Result, poll?: "warn" | "break", hint?: string) {
  const result: {
    content: { type: "text"; text: string }[];
    structuredContent: Result & { poll?: "warn" | "break" };
    details: undefined;
    isError?: boolean;
  } = {
    content: [{ type: "text", text: hint ? `${hint}\n${format(s)}` : format(s) }],
    structuredContent: poll ? { ...s, poll } : s,
    details: undefined,
  };
  if (poll === "break" || s.status === "failed" || s.status === "timed_out") result.isError = true;
  return result;
}

function progress(s: Result) {
  return [s.status, s.output_bytes, s.exit_code, s.stdin_open];
}

const usage = "/bg [list | status ID | logs ID | send ID text | eof ID | kill ID | kill-all]";

async function bgCommand(tasks: ShellTasks, args: string, onInput: () => void) {
  const [, action = "list", id, data] = /^(\S+)?(?:\s+(\S+))?(?:\s([\s\S]*))?$/.exec(args.trim()) ?? [];
  if (action === "list") return tasks.list().map(line).join("\n") || "No shell tasks";
  if (action === "kill-all") {
    const running = tasks.list().filter((s) => s.status === "running");
    return (await Promise.all(running.map((s) => tasks.kill(s.task_id)))).map(line).join("\n") || "No running tasks";
  }
  if (!id) return usage;
  switch (action) {
    case "status": return line(tasks.status(id));
    case "logs": return format(tasks.status(id));
    case "kill": return line(await tasks.kill(id));
    case "send":
    case "eof": {
      const result = await tasks.input(id, action === "send" ? (data ?? "") + "\n" : "", action === "eof");
      onInput();
      return line(result);
    }
    default: return usage;
  }
}

function sessionTasks(pi: ExtensionAPI, ctx: ExtensionContext) {
  let tasks!: ShellTasks;
  tasks = new ShellTasks((task, notify) => {
    const running = tasks.list().filter((item) => item.status === "running").length;
    if (ctx.hasUI) {
      ctx.ui.setStatus("shell-guard", running > 0 ? `bg ${running} running · ${line(task)}` : undefined);
    }
    if (notify) {
      try {
        pi.sendMessage(
          { customType: "shell-task", content: `Shell task ${line(task)}. Check shell_task output.`, display: true },
          { deliverAs: "followUp", triggerTurn: true },
        );
      } catch {
        // Notification failures must not crash the background task callback.
      }
    }
  });
  return tasks;
}

function shellArgsAreBare(name: string, shellArgs: string[]): boolean {
  if (name === "cmd") {
    for (const arg of shellArgs) {
      const lower = arg.toLowerCase();
      if (lower === "/k") return true;
      if (lower === "/c") return false;
      if (lower.startsWith("/")) continue;
      return false;
    }
    return true;
  }

  if (name === "bash" || name === "sh") {
    for (let i = 0; i < shellArgs.length; i++) {
      const lower = shellArgs[i].toLowerCase();
      if (lower === "--") return i === shellArgs.length - 1;
      if (!lower.startsWith("-") && !lower.startsWith("+")) return false;
      if (lower === "--command" || /^-[^-]*c/.test(lower)) return false;
      if (/^[+-][a-z]*o$/.test(lower)) {
        i++;
        continue;
      }
      if (["--rcfile", "--init-file"].includes(lower)) {
        i++;
        continue;
      }
    }
    return true;
  }

  let noExit = false;
  for (let i = 0; i < shellArgs.length; i++) {
    const lower = shellArgs[i].toLowerCase();
    if (lower === "--") return noExit || i === shellArgs.length - 1;
    if (lower === "-noexit" || (lower.startsWith("-noexit:") && !/:(?:\$?false|0)$/.test(lower))) {
      noExit = true;
      continue;
    }
    if (!lower.startsWith("-")) return noExit;
    if (
      ["-c", "-command", "--command", "-f", "-file", "-encodedcommand", "--encodedcommand", "-e"].includes(lower) ||
      lower.startsWith("-command:") ||
      lower.startsWith("-file:") ||
      lower.startsWith("-encodedcommand:")
    ) {
      return noExit;
    }
    if (
      [
        "-executionpolicy", "-ep", "-windowstyle", "-w", "-workingdirectory", "-wd",
        "-outputformat", "-of", "-inputformat", "-if", "-configurationname",
        "-version", "-custompipename", "-settingsfile", "-psconsolefile",
      ].includes(lower)
    ) {
      i++;
      continue;
    }
  }
  return true;
}

/**
 * Detect a shell used only as an interactive stdin wrapper. Commands sent through
 * shell_task stdin are not visible to shell-guard or command-level tool_call guards, so reject these.
 */
export function isBareInteractiveShell(command: string, shell: "bash" | "powershell" = "bash"): boolean {
  const segments = splitShellSegments(command, shell);
  for (const rawSegment of segments) {
    const tokens = unwrapCommandTokens(rawSegment, shell).map((token) => token.text);
    if (tokens.length === 0) continue;
    let index = 0;
    while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index++;
    const rawName = tokens[index];
    if (!rawName) continue;
    const name = baseCommandName(rawName);
    if (!SHELL_NAMES.has(name)) continue;
    if (shellArgsAreBare(name, tokens.slice(index + 1))) return true;
  }
  return false;
}

function managedEnv(ctx: ExtensionContext): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"]) {
    delete env[key];
  }
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const binDir = join(getAgentDir(), "bin");
  const pathEntries = (env[pathKey] ?? "").split(delimiter).filter(Boolean);
  if (!pathEntries.includes(binDir)) env[pathKey] = [binDir, ...pathEntries].join(delimiter);
  const sessionId = ctx.sessionManager?.getSessionId?.();
  if (sessionId) env.PI_SESSION_ID = sessionId;
  const sessionFile = ctx.sessionManager?.getSessionFile?.();
  if (sessionFile) env.PI_SESSION_FILE = sessionFile;
  if (ctx.model) {
    env.PI_PROVIDER = ctx.model.provider;
    env.PI_MODEL = ctx.model.id;
  }
  if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  return env;
}

async function assertWorkingDirectory(cwd: string) {
  try {
    await access(cwd, constants.F_OK);
  } catch {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }
}

export function registerBackgroundShell(pi: ExtensionAPI) {
  const governance = registerGovernance(pi);
  let tasks: ShellTasks | undefined;
  const syncTools = new Map<string, ReturnType<typeof createBashToolDefinition>>();
  const syncPowerShellTools = new Map<string, ReturnType<typeof createPowerShellToolDefinition>>();
  const getTasks = (ctx: ExtensionContext) => {
    if (!tasks) tasks = sessionTasks(pi, ctx);
    return tasks;
  };
  const clearTasks = async (ctx?: ExtensionContext) => {
    const current = tasks;
    tasks = undefined;
    syncTools.clear();
    syncPowerShellTools.clear();
    if (current) {
      try {
        await current.shutdown();
      } catch {
        // Shutdown must not prevent the next session from being initialized.
      }
    }
    if (ctx?.hasUI) ctx.ui.setStatus("shell-guard", undefined);
  };

  pi.on("session_start", async (_event, ctx) => {
    const previous = tasks;
    tasks = sessionTasks(pi, ctx);
    syncTools.clear();
    syncPowerShellTools.clear();
    if (ctx.hasUI) ctx.ui.setStatus("shell-guard", undefined);
    if (previous) {
      try {
        await previous.shutdown();
      } catch {
        // Shutdown must not prevent the next session from being initialized.
      }
    }
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    await clearTasks(ctx);
  });
  pi.registerCommand("bg", {
    description: usage,
    async handler(args, ctx) {
      if (!ctx.hasUI) return;
      try {
        ctx.ui.notify(await bgCommand(getTasks(ctx), args, () => governance(ctx).polls.reset()), "info");
      } catch (err) {
        ctx.ui.notify(String(err), "error");
      }
    },
  });

  const native = createBashToolDefinition(process.cwd());
  const nativePs = createPowerShellToolDefinition(process.cwd());
  const getSyncBashTool = (cwd: string, shellPath: string | undefined, commandPrefix: string | undefined) => {
    const key = `${cwd}\0${shellPath ?? ""}\0${commandPrefix ?? ""}`;
    let tool = syncTools.get(key);
    if (!tool) {
      tool = createBashToolDefinition(cwd, { shellPath, commandPrefix });
      syncTools.set(key, tool);
    }
    return tool;
  };
  const getSyncPowerShellTool = (cwd: string) => {
    let tool = syncPowerShellTools.get(cwd);
    if (!tool) {
      tool = createPowerShellToolDefinition(cwd);
      syncPowerShellTools.set(cwd, tool);
    }
    return tool;
  };

  pi.registerTool({
    name: "bash",
    label: native.label,
    description: native.description +
      " For long commands set background: true to return a task_id immediately, or yield_time_ms to wait briefly then return a task. Background tasks expire on session shutdown or reload. Background stdin is a plain pipe for the command you pass; do not launch a bare interactive shell (bash/sh/pwsh/powershell/cmd) with interactive: true, because stdin sent through shell_task is not inspected by shell-guard or command-level tool_call guards. Pass the actual command directly.",
    promptSnippet: native.promptSnippet,
    promptGuidelines: [
      ...(native.promptGuidelines ?? []),
      "Use shell_task to monitor background bash. A running task has no exit code; verify completion before relying on its results.",
    ],
    parameters: Type.Object({
      command: native.parameters.properties.command,
      timeout: Type.Optional(Type.Number({ description: "Hard deadline in seconds, defaults to 600 for managed background tasks" })),
      background: Type.Optional(Type.Boolean()),
      yield_time_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 60000, description: "Opt into managed execution, returning a task after this many ms" })),
      interactive: Type.Optional(Type.Boolean({ description: "Keep background stdin open for shell_task stdin (pipe, no PTY)" })),
      notify_on_exit: Type.Optional(Type.Boolean({ description: "Wake the agent on completion or timeout after returning a running task. Default false." })),
    }),
    outputSchema: Type.Union([native.outputSchema!, taskSchema]),
    async execute(callId, args, signal, onUpdate, ctx) {
      const { shellPath, shellCommandPrefix: commandPrefix } = pi.getSettings();
      if (!args.background && args.yield_time_ms == null) {
        if (args.interactive || args.notify_on_exit) {
          throw new Error("Use background: true or yield_time_ms for interaction or notifications");
        }
        return getSyncBashTool(ctx.cwd, shellPath, commandPrefix).execute(callId, args, signal, onUpdate, ctx);
      }
      signal?.throwIfAborted();
      if (args.interactive && isBareInteractiveShell(args.command)) {
        const message = "Cannot start a bare interactive shell in the background. Pass the actual command directly so shell-guard and command-level tool_call guards can inspect it. shell_task stdin is not inspected.";
        governance(ctx).diagnostics.record("shell-guard", "interactive-shell", message, callId);
        throw new Error(formatDiagnostic("shell-guard", "interactive-shell", message));
      }
      await assertWorkingDirectory(ctx.cwd);
      const shell = getShellConfig(shellPath);
      const command = commandPrefix ? `${commandPrefix}\n${args.command}` : args.command;
      const env = managedEnv(ctx);
      const argv = [...shell.args];
      if (shell.commandTransport === "env") env[SHELL_COMMAND_ENV_VAR] = command;
      else if (shell.commandTransport !== "stdin") argv.push(command);
      else if (args.interactive) throw new Error("This shell reserves stdin for its command");

      const session = getTasks(ctx);
      const id = await session.start({
        shell: shell.shell,
        shellKind: "bash",
        args: argv,
        env,
        cwd: ctx.cwd,
        timeout: args.timeout ?? 600,
        stdinCommand: shell.commandTransport === "stdin" ? command : undefined,
        interactive: args.interactive,
      });
      try {
        if (args.notify_on_exit) session.armNotify(id);
        const result = await session.wait(id, args.yield_time_ms ?? 0, signal);
        return reply(result);
      } catch (err) {
        if (args.notify_on_exit) session.disarmNotify(id);
        await session.kill(id).catch(() => undefined);
        throw err;
      }
    },
  });

  pi.registerTool({
    name: "powershell",
    label: nativePs.label,
    description: nativePs.description +
      " For long commands set background: true to return a task_id immediately, or yield_time_ms to wait briefly then return a task. Background tasks expire on session shutdown or reload. Background stdin is a plain pipe for the command you pass; do not launch a bare interactive shell (bash/sh/pwsh/powershell/cmd) with interactive: true, because stdin sent through shell_task is not inspected by shell-guard or command-level tool_call guards. Pass the actual command directly.",
    promptSnippet: nativePs.promptSnippet,
    promptGuidelines: [
      ...(nativePs.promptGuidelines ?? []),
      "Use shell_task to monitor background powershell tasks. A running task has no exit code; verify completion before relying on its results.",
    ],
    parameters: Type.Object({
      command: nativePs.parameters.properties.command,
      timeout: Type.Optional(Type.Number({ description: "Hard deadline in seconds, defaults to 600 for managed background tasks" })),
      background: Type.Optional(Type.Boolean()),
      yield_time_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 60000, description: "Opt into managed execution, returning a task after this many ms" })),
      interactive: Type.Optional(Type.Boolean({ description: "Keep background stdin open for shell_task stdin (pipe, no PTY)" })),
      notify_on_exit: Type.Optional(Type.Boolean({ description: "Wake the agent on completion or timeout after returning a running task. Default false." })),
    }),
    outputSchema: Type.Union([nativePs.outputSchema!, taskSchema]),
    async execute(callId, args, signal, onUpdate, ctx) {
      if (!args.background && args.yield_time_ms == null) {
        if (args.interactive || args.notify_on_exit) {
          throw new Error("Use background: true or yield_time_ms for interaction or notifications");
        }
        return getSyncPowerShellTool(ctx.cwd).execute(callId, args, signal, onUpdate, ctx);
      }
      signal?.throwIfAborted();
      if (args.interactive && isBareInteractiveShell(args.command, "powershell")) {
        const message = "Cannot start a bare interactive shell in the background. Pass the actual command directly so shell-guard and command-level tool_call guards can inspect it. shell_task stdin is not inspected.";
        governance(ctx).diagnostics.record("shell-guard", "interactive-shell", message, callId);
        throw new Error(formatDiagnostic("shell-guard", "interactive-shell", message));
      }
      await assertWorkingDirectory(ctx.cwd);
      const psConfig = getPowerShellConfig();
      const env = managedEnv(ctx);
      if (env.POWERSHELL_TELEMETRY_OPTOUT === undefined) env.POWERSHELL_TELEMETRY_OPTOUT = "1";
      const argv = [...psConfig.args, args.command];

      const session = getTasks(ctx);
      const id = await session.start({
        shell: psConfig.shell,
        shellKind: "powershell",
        args: argv,
        env,
        cwd: ctx.cwd,
        timeout: args.timeout ?? 600,
        interactive: args.interactive,
      });
      try {
        if (args.notify_on_exit) session.armNotify(id);
        const result = await session.wait(id, args.yield_time_ms ?? 0, signal);
        return reply(result);
      } catch (err) {
        if (args.notify_on_exit) session.disarmNotify(id);
        await session.kill(id).catch(() => undefined);
        throw err;
      }
    },
  });

  pi.registerTool({
    name: "shell_task",
    label: "Shell task",
    description: "Manage background bash/powershell tasks in this session. list, status, output (tail), wait, stdin (data and/or eof), kill. Terminal states: completed, failed, cancelled, timed_out. Logs retain the first 8 MiB until eviction or session end. stdin is not inspected by shell-guard or command-level tool_call guards.",
    promptSnippet: "Inspect and control background bash/powershell tasks: list, status, output, wait, stdin, kill.",
    parameters: taskParams,
    outputSchema: Type.Union([taskSchema, Type.Object({ tasks: Type.Array(Type.Object(summaryFields)) })]),
    async execute(callId, params, signal, _onUpdate, ctx) {
      const session = getTasks(ctx);
      const { action, task_id: id } = params;
      if (action === "list") {
        const items = session.list();
        return {
          content: [{ type: "text" as const, text: items.map(line).join("\n") || "No shell tasks" }],
          structuredContent: { tasks: items },
          details: undefined,
        };
      }
      if (!id) throw new Error("task_id required");
      const { polls, diagnostics } = governance(ctx);
      const probe = isProbe(callId);
      switch (action) {
        case "status":
        case "output":
        case "wait": {
          signal?.throwIfAborted();
          // Read live progress before starting a blocking wait. All three actions
          // share a counter, independent of elapsed time and requested tail size.
          const current = session.status(id, action === "status" ? 5 : action === "output" ? params.tail_lines : undefined);
          if (current.status !== "running") return reply(current);
          const fingerprint = progress(current);
          const decision = probe ? "ok" : polls.poll("shell_task", id, fingerprint);
          if (decision === "break") {
            const armed = session.armNotify(id);
            const message = armed
              ? `Task ${id} unchanged, wake_armed=true. Stop polling and end the turn when ready for auto-wake.`
              : `Task ${id} unchanged, wake_armed=false. Wait skipped. Check the task log for details.`;
            diagnostics.record("shell-guard", "poll-break", message, callId);
            return reply({ ...current, wake_armed: armed }, "break", formatDiagnostic("shell-guard", "poll-break", message));
          }
          const result = action === "wait" ? await session.wait(id, params.wait_ms ?? 10000, signal) : current;
          if (decision === "warn" && progress(result).every((value, i) => value === fingerprint[i])) {
            return reply(result, "warn", formatDiagnostic("shell-guard", "poll-warn", "No progress. The next unchanged poll will skip the wait."));
          }
          return reply(result);
        }
        case "kill": return reply(await session.kill(id));
        case "stdin": {
          if (!params.data && !params.eof) throw new Error("Provide data or eof: true");
          const result = await session.input(id, params.data ?? "", !!params.eof, { signal });
          if (!probe) polls.reset();
          return reply(result);
        }
        default: throw new Error(`Unknown action ${action}`);
      }
    },
  });
}
