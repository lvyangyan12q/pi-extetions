import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import {
  createBashToolDefinition,
  getAgentDir,
  getShellConfig,
  SHELL_COMMAND_ENV_VAR,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { splitShellSegments } from "./scope-guard.ts";
import { ShellTasks } from "./shell-tasks.ts";

type Result = ReturnType<ShellTasks["status"]>;
type Summary = ReturnType<ShellTasks["list"]>[number];
const summaryFields = {
  task_id: Type.String(),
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
  truncated: Type.Boolean(),
  log_path: Type.String(),
  log_truncated: Type.Boolean(),
});
const actions = ["list", "status", "output", "wait", "stdin", "kill"];
const taskParams = Type.Object({
  action: Type.String({ enum: actions }),
  task_id: Type.Optional(Type.String({ description: "Required except for list" })),
  tail_lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Last lines for output, up to 3000 bytes" })),
  wait_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 60000, description: "Wait up to this long, default 10000 ms. Does not cancel the task." })),
  data: Type.Optional(Type.String({ maxLength: 16384, description: "Exact stdin text, include a newline to submit a line. Do not send secrets." })),
  eof: Type.Optional(Type.Boolean({ description: "Close stdin after writing" })),
});

const MAX_FORMAT_BYTES = 3700;
const SHELL_NAMES = new Set(["bash", "sh", "pwsh", "powershell", "cmd"]);

function clipUtf8(text: string, maxBytes: number) {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

function line(s: Summary) {
  return `${s.task_id} ${s.status} (${s.wall_time_seconds}s${s.exit_code === null ? "" : `, exit ${s.exit_code}`}${s.stdin_open ? ", stdin open" : ""})`;
}

function format(s: Result) {
  const text = [
    line(s),
    `Log${s.log_truncated ? " (incomplete)" : ""}: ${s.log_path}`,
    s.error ? clipUtf8(s.error, 500) : undefined,
    s.truncated ? "[output tail]" : undefined,
    s.output,
  ].filter(Boolean).join("\n");
  return clipUtf8(text, MAX_FORMAT_BYTES);
}

function reply(s: Result, isError = s.status === "failed" || s.status === "timed_out") {
  const result: {
    content: { type: "text"; text: string }[];
    structuredContent: Result;
    details: undefined;
    isError?: boolean;
  } = { content: [{ type: "text", text: format(s) }], structuredContent: s, details: undefined };
  if (isError) result.isError = true;
  return result;
}

const usage = "/bg [list | status ID | logs ID | send ID text | eof ID | kill ID | kill-all]";

async function bgCommand(tasks: ShellTasks, args: string) {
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
    case "send": return line(await tasks.input(id, (data ?? "") + "\n", false));
    case "eof": return line(await tasks.input(id, "", true));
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
      pi.sendMessage(
        { customType: "shell-task", content: `Shell task ${line(task)}. Check shell_task output.`, display: true },
        { deliverAs: "followUp", triggerTurn: true },
      );
    }
  });
  return tasks;
}

function shellBaseName(raw: string) {
  const normalized = raw.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return (index >= 0 ? normalized.slice(index + 1) : normalized).toLowerCase().replace(/\.exe$/, "");
}

/**
 * Detect a shell used only as an interactive stdin wrapper. Commands sent through
 * shell_task stdin are not visible to shell-guard or command-level tool_call guards, so reject these.
 */
export function isBareInteractiveShell(command: string): boolean {
  const segments = splitShellSegments(command, "bash");
  if (segments.length !== 1 || segments[0].length === 0) return false;
  const tokens = segments[0].map((token) => token.text);
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    const lower = token.toLowerCase();
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index++;
      continue;
    }
    if (lower === "env") {
      index++;
      while (index < tokens.length && tokens[index].startsWith("-")) {
        const option = tokens[index];
        index++;
        if (["-u", "--unset", "-C", "--chdir"].includes(option) && index < tokens.length) index++;
      }
      continue;
    }
    if (lower === "timeout") {
      index++;
      while (index < tokens.length && tokens[index].startsWith("-")) {
        const option = tokens[index];
        index++;
        if (["-k", "-s", "--kill-after", "--signal"].includes(option) && index < tokens.length) index++;
      }
      if (index < tokens.length) index++; // duration
      continue;
    }
    if (["command", "builtin", "exec", "nohup", "time", "sudo"].includes(lower)) {
      index++;
      continue;
    }
    if (lower === "nice") {
      index++;
      if (index < tokens.length && (tokens[index] === "-n" || tokens[index] === "--adjustment")) index++;
      continue;
    }
    break;
  }
  const rawName = tokens[index];
  if (!rawName) return false;
  const name = shellBaseName(rawName);
  if (!SHELL_NAMES.has(name)) return false;
  const shellArgs = tokens.slice(index + 1);

  if (name === "cmd") {
    for (const arg of shellArgs) {
      const lower = arg.toLowerCase();
      if (/^\/[ck]$/.test(lower)) return false;
      if (!lower.startsWith("/")) return false;
    }
    return true;
  }

  for (let i = 0; i < shellArgs.length; i++) {
    const lower = shellArgs[i].toLowerCase();
    if (lower === "--") return i === shellArgs.length - 1;
    if (!lower.startsWith("-")) return false;
    if (name === "bash" || name === "sh") {
      if (lower === "--command" || /^-[^-]*c/.test(lower)) return false;
      if (lower === "-o" || lower === "+o" || lower === "-O" || lower === "+O" || /^[-+]?[a-z]*[oO]$/.test(lower)) {
        i++;
        continue;
      }
      if (["--rcfile", "--init-file"].includes(lower)) {
        i++;
        continue;
      }
    } else {
      if (
        ["-c", "-command", "--command", "-f", "-file", "-encodedcommand", "--encodedcommand", "-e"].includes(lower) ||
        lower.startsWith("-command:") ||
        lower.startsWith("-file:")
      ) {
        return false;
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
  }
  return true;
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
  let tasks: ShellTasks | undefined;
  const getTasks = (ctx: ExtensionContext) => {
    if (!tasks) tasks = sessionTasks(pi, ctx);
    return tasks;
  };
  const clearTasks = async (ctx?: ExtensionContext) => {
    const current = tasks;
    tasks = undefined;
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
    await clearTasks(ctx);
    tasks = sessionTasks(pi, ctx);
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    await clearTasks(ctx);
  });
  pi.registerCommand("bg", {
    description: usage,
    async handler(args, ctx) {
      try {
        ctx.ui.notify(await bgCommand(getTasks(ctx), args), "info");
      } catch (err) {
        ctx.ui.notify(String(err), "error");
      }
    },
  });

  const native = createBashToolDefinition(process.cwd());
  const syncTools = new Map<string, ReturnType<typeof createBashToolDefinition>>();
  const getSyncBashTool = (cwd: string, shellPath: string | undefined, commandPrefix: string | undefined) => {
    const key = `${shellPath ?? ""}\0${commandPrefix ?? ""}`;
    let tool = syncTools.get(key);
    if (!tool) {
      tool = createBashToolDefinition(cwd, { shellPath, commandPrefix });
      syncTools.set(key, tool);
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
        throw new Error("Cannot start a bare interactive shell in the background; pass the actual command directly so shell-guard and command-level tool_call guards can inspect it. shell_task stdin is not inspected.");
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
        args: argv,
        env,
        cwd: ctx.cwd,
        timeout: args.timeout ?? 600,
        stdinCommand: shell.commandTransport === "stdin" ? command : undefined,
        interactive: args.interactive,
      });
      try {
        const result = await session.wait(id, args.yield_time_ms ?? 0, signal);
        if (result.status === "running" && args.notify_on_exit) session.armNotify(id);
        return reply(result);
      } catch (err) {
        await session.kill(id).catch(() => undefined);
        throw err;
      }
    },
  });

  pi.registerTool({
    name: "shell_task",
    label: "Shell task",
    description: "Manage background bash tasks in this session. list, status, output (tail), wait, stdin (data and/or eof), kill. Terminal states: completed, failed, cancelled, timed_out. Logs retain the first 8 MiB until eviction or session end. stdin is not inspected by shell-guard or command-level tool_call guards.",
    promptSnippet: "Inspect and control background bash tasks: list, status, output, wait, stdin, kill.",
    parameters: taskParams,
    outputSchema: Type.Union([taskSchema, Type.Object({ tasks: Type.Array(Type.Object(summaryFields)) })]),
    async execute(_callId, params, signal, _onUpdate, ctx) {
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
      switch (action) {
        case "status": return reply(session.status(id, 5));
        case "output": return reply(session.status(id, params.tail_lines));
        case "kill": return reply(await session.kill(id));
        case "wait": return reply(await session.wait(id, params.wait_ms ?? 10000, signal));
        case "stdin": {
          if (!params.data && !params.eof) throw new Error("Provide data or eof: true");
          return reply(await session.input(id, params.data ?? "", !!params.eof));
        }
        default: throw new Error(`Unknown action ${action}`);
      }
    },
  });
}
