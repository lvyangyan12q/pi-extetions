import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const piRoot = join(process.env.APPDATA ?? "", "npm/node_modules/@earendil-works/pi-coding-agent");
const jitiEntry = join(piRoot, "node_modules/jiti/lib/jiti.mjs");
const { createJiti } = await import(pathToFileURL(jitiEntry).href);
const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-coding-agent": join(piRoot, "dist/index.js"),
    typebox: join(piRoot, "node_modules/typebox/build/index.mjs"),
  },
});
const backgroundModule = await jiti.import(join(import.meta.dirname, "../background.ts")) as any;
const indexModule = await jiti.import(join(import.meta.dirname, "../index.ts")) as any;
const configModule = await jiti.import(join(import.meta.dirname, "../config.ts")) as any;
const { isBareInteractiveShell, registerBackgroundShell } = backgroundModule;
const { registerShellGuard } = indexModule;
const { mergeConfig } = configModule;
type ShellGuardConfig = any;

function configuredShellPath(): string | undefined {
  const settings = join(homedir(), ".pi/agent/settings.json");
  if (!existsSync(settings)) return undefined;
  return JSON.parse(readFileSync(settings, "utf8")).shellPath;
}

function createHarness(options: { withGuard?: boolean; config?: ShellGuardConfig; sendMessageThrows?: boolean } = {}) {
  const handlers = new Map<string, Array<(event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const messages: Array<{ message: Record<string, unknown>; options: Record<string, unknown> }> = [];
  const statuses: Array<string | undefined> = [];
  const notices: Array<{ text: string; level: string }> = [];
  const ctx: Record<string, any> = {
    cwd: process.cwd(),
    hasUI: true,
    ui: {
      setStatus: (_key: string, value: string | undefined) => statuses.push(value),
      notify: (text: string, level: string) => notices.push({ text, level }),
      confirm: async () => true,
    },
    sessionManager: {
      getSessionId: () => "background-test-session",
      getSessionFile: () => undefined,
    },
    model: { provider: "test-provider", id: "test-model" },
    thinkingLevel: "high",
  };
  const pi = {
    on(event: string, handler: (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand(name: string, definition: unknown) {
      commands.set(name, definition);
    },
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    getSettings() {
      return { shellPath: configuredShellPath(), shellCommandPrefix: undefined };
    },
    sendMessage(message: Record<string, unknown>, sendOptions: Record<string, unknown>) {
      if (options.sendMessageThrows) throw new Error("notify failed");
      messages.push({ message, options: sendOptions });
    },
  } as any;

  if (options.withGuard) registerShellGuard(pi, options.config ?? mergeConfig(undefined));
  registerBackgroundShell(pi);

  const fire = async (event: string, payload: Record<string, unknown> = {}) => {
    let last: unknown;
    for (const handler of handlers.get(event) ?? []) {
      last = await handler({ type: event, ...payload }, ctx);
    }
    return last;
  };
  const execute = async (name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name);
    assert.ok(tool, `tool not registered: ${name}`);
    return tool.execute("test-call", args, undefined, undefined, ctx);
  };
  const command = async (name: string, args: string) => {
    const definition = commands.get(name);
    assert.ok(definition, `command not registered: ${name}`);
    await definition.handler(args, ctx);
  };
  return { ctx, handlers, tools, commands, messages, statuses, notices, fire, execute, command };
}

test("background tools initialize lazily before session_start and clear the status bar after completion", async (t) => {
  const h = createHarness();
  t.after(() => h.fire("session_shutdown", { reason: "quit" }));

  const list = await h.execute("shell_task", { action: "list" });
  assert.deepEqual(list.structuredContent, { tasks: [] });

  const managed = await h.execute("bash", { command: 'printf "lazy"; exit 7', yield_time_ms: 3000 });
  assert.equal(managed.isError, true);
  assert.equal(managed.structuredContent.status, "failed");
  assert.equal(managed.structuredContent.exit_code, 7);
  assert.match(managed.content[0].text, /exit 7/);
  assert.equal(h.statuses.at(-1), undefined);

  const sync = await h.execute("bash", { command: "printf sync; exit 9" });
  assert.equal(sync.isError, true);
  assert.equal(sync.structuredContent.exit_code, 9);
  assert.equal(sync.structuredContent.status, undefined);
  assert.equal(sync.structuredContent.output, "sync");
});

test("scope-guard clamps background build defaults and rejects unsafe managed options", async (t) => {
  const h = createHarness({ withGuard: true, config: mergeConfig({ timeouts: { maxSeconds: 120 } }) });
  t.after(() => h.fire("session_shutdown", { reason: "quit" }));
  await h.fire("session_start");

  const blocked = await h.fire("tool_call", { toolName: "bash", toolCallId: "1", input: { command: "find /", background: true } });
  assert.equal((blocked as { block?: boolean } | undefined)?.block, true);
  const input: Record<string, unknown> = { command: "mvn test", background: true };
  await h.fire("tool_call", { toolName: "bash", toolCallId: "2", input });
  assert.equal(input.timeout, 120);

  await assert.rejects(h.execute("bash", { command: "echo hi", interactive: true }), /Use background/);
  await assert.rejects(h.execute("bash", { command: "echo hi", notify_on_exit: true }), /Use background/);
  for (const command of ["bash", "sh", "/bin/bash", "pwsh -NoProfile", "powershell", "cmd /d"]) {
    assert.equal(isBareInteractiveShell(command), true, command);
    await assert.rejects(h.execute("bash", { command, background: true, interactive: true }), /bare interactive shell/i, command);
  }
  for (const command of ["bash -c 'echo hi'", "bash script.sh", "powershell -Command 'Get-ChildItem'", "cmd /c echo hi", "echo bash"]) {
    assert.equal(isBareInteractiveShell(command), false, command);
  }
  assert.match(h.tools.get("bash").description, /stdin is a plain pipe/);
  assert.match(h.tools.get("bash").description, /command-level tool_call guards/);
  assert.match(h.tools.get("shell_task").promptSnippet, /background bash\/powershell tasks/);
  assert.match(h.tools.get("shell_task").description, /command-level tool_call guards/);
  const rejected = await h.execute("bash", { command: "bash", background: true, interactive: true }).then(
    () => undefined,
    (err: unknown) => String(err),
  );
  assert.match(rejected ?? "", /command-level tool_call guards/);
  const forbidden = [
    ["cc", "-safety-net"].join(""),
    ["pi", "-lens"].join(""),
    ["ctx", "_execute"].join(""),
    ["ff", "grep"].join(""),
  ];
  for (const text of [
    h.tools.get("bash").description,
    h.tools.get("shell_task").description,
    h.tools.get("shell_task").promptSnippet,
  ]) {
    for (const name of forbidden) assert.ok(!text.includes(name), `stale plugin reference: ${name}`);
  }
});

test("/bg exposes list, status, logs, send, eof, kill, kill-all and argument errors", async (t) => {
  const h = createHarness();
  t.after(() => h.fire("session_shutdown", { reason: "quit" }));
  await h.fire("session_start");

  const job = await h.execute("bash", { command: "cat", background: true, interactive: true, yield_time_ms: 300 });
  assert.equal(job.structuredContent.status, "running");
  const id = job.structuredContent.task_id;

  await h.command("bg", "list");
  assert.match(h.notices.at(-1)?.text ?? "", new RegExp(id));
  await h.command("bg", `status ${id}`);
  assert.match(h.notices.at(-1)?.text ?? "", new RegExp(`^${id} running`));
  await h.command("bg", `send ${id} hello`);
  assert.equal(h.notices.at(-1)?.level, "info");
  await h.command("bg", `eof ${id}`);
  const done = await h.execute("shell_task", { action: "wait", task_id: id, wait_ms: 2000 });
  assert.equal(done.structuredContent.status, "completed");
  assert.equal(done.structuredContent.output, "hello\n");
  await h.command("bg", `logs ${id}`);
  assert.match(h.notices.at(-1)?.text ?? "", /hello/);

  const first = await h.execute("bash", { command: "sleep 5", background: true, yield_time_ms: 200 });
  await h.command("bg", `kill ${first.structuredContent.task_id}`);
  assert.match(h.notices.at(-1)?.text ?? "", new RegExp(`${first.structuredContent.task_id} cancelled`));
  const second = await h.execute("bash", { command: "sleep 5", background: true, yield_time_ms: 200 });
  const third = await h.execute("bash", { command: "sleep 5", background: true, yield_time_ms: 200 });
  await h.command("bg", "kill-all");
  assert.match(h.notices.at(-1)?.text ?? "", new RegExp(second.structuredContent.task_id));
  assert.match(h.notices.at(-1)?.text ?? "", new RegExp(third.structuredContent.task_id));
  await h.command("bg", "sent-not-an-action");
  assert.match(h.notices.at(-1)?.text ?? "", /\/bg \[list/);
  await h.command("bg", "status missing-task");
  assert.equal(h.notices.at(-1)?.level, "error");
  assert.match(h.notices.at(-1)?.text ?? "", /Unknown shell task/);
});

test("notify_on_exit wakes only after returning a running task and never on kill or quick yield", async (t) => {
  const h = createHarness();
  t.after(() => h.fire("session_shutdown", { reason: "quit" }));
  await h.fire("session_start");

  const quick = await h.execute("bash", { command: "printf quick", yield_time_ms: 3000, notify_on_exit: true });
  assert.equal(quick.structuredContent.status, "completed");
  assert.equal(h.messages.length, 0);

  // Exit while nobody waits: exactly one wake, even if the task is checked afterwards.
  const job = await h.execute("bash", { command: "cat", background: true, interactive: true, notify_on_exit: true, yield_time_ms: 300 });
  assert.equal(job.structuredContent.status, "running");
  assert.equal(h.messages.length, 0);
  await h.execute("shell_task", { action: "stdin", task_id: job.structuredContent.task_id, data: "done\n", eof: true });
  for (let i = 0; i < 300 && h.messages.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0].message.customType, "shell-task");
  assert.deepEqual(h.messages[0].options, { deliverAs: "followUp", triggerTurn: true });
  const done = await h.execute("shell_task", { action: "wait", task_id: job.structuredContent.task_id, wait_ms: 2000 });
  assert.equal(done.structuredContent.status, "completed");
  assert.equal(h.messages.length, 1);

  // Exit while a wait is pending: the wait result already carries the terminal state,
  // so a second followUp would only trigger a redundant turn.
  const watched = await h.execute("bash", { command: "cat", background: true, interactive: true, notify_on_exit: true, yield_time_ms: 300 });
  assert.equal(watched.structuredContent.status, "running");
  const pending = h.execute("shell_task", { action: "wait", task_id: watched.structuredContent.task_id, wait_ms: 3000 });
  await h.execute("shell_task", { action: "stdin", task_id: watched.structuredContent.task_id, data: "done\n", eof: true });
  const consumed = await pending;
  assert.equal(consumed.structuredContent.status, "completed");
  assert.equal(h.messages.length, 1);

  const killing = await h.execute("bash", { command: "sleep 5", background: true, notify_on_exit: true, yield_time_ms: 200 });
  assert.equal(killing.structuredContent.status, "running");
  const beforeKill = h.messages.length;
  const killed = await h.execute("shell_task", { action: "kill", task_id: killing.structuredContent.task_id });
  assert.equal(killed.structuredContent.status, "cancelled");
  assert.equal(h.messages.length, beforeKill);

  const timingOut = await h.execute("bash", { command: "sleep 5", background: true, timeout: 0.1, notify_on_exit: true, yield_time_ms: 0 });
  assert.equal(timingOut.structuredContent.status, "running");
  const timed = await h.execute("shell_task", { action: "wait", task_id: timingOut.structuredContent.task_id, wait_ms: 4000 });
  assert.equal(timed.structuredContent.status, "timed_out");
  assert.equal(timed.isError, true);
  // The wait already delivered the timeout; no extra turn is triggered.
  assert.equal(h.messages.length, beforeKill);
});

test("validates managed cwd and exposes Pi session environment to background commands", async (t) => {
  const h = createHarness();
  t.after(() => h.fire("session_shutdown", { reason: "quit" }));
  await h.fire("session_start");

  const envCheck = await h.execute("bash", {
    command: `node -e "console.log([process.env.PI_PROVIDER,process.env.PI_MODEL,process.env.PI_REASONING_LEVEL,process.env.PATH.split(require('path').delimiter).find(p=>p.toLowerCase()===require('path').join(require('os').homedir(),'.pi','agent','bin').toLowerCase())].join('|'))"`,
    yield_time_ms: 3000,
  });
  assert.equal(envCheck.structuredContent.status, "completed");
  const fields = envCheck.structuredContent.output.trim().split("|");
  assert.deepEqual(fields.slice(0, 3), ["test-provider", "test-model", "high"]);
  const expectedBin = join(homedir(), ".pi/agent/bin").replace(/\\/g, "/").toLowerCase();
  assert.ok(fields[3].replace(/\\/g, "/").toLowerCase().includes(expectedBin));

  const oldCwd = h.ctx.cwd;
  h.ctx.cwd = join(oldCwd, "definitely-missing-pi-shell-guard");
  try {
    await assert.rejects(h.execute("bash", { command: "echo hi", yield_time_ms: 100 }), /Working directory does not exist/);
  } finally {
    h.ctx.cwd = oldCwd;
  }
});

test("sync bash cache keys include cwd and background notifications are guarded", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "shell-guard-cwd-"));
  const dirA = join(root, "alpha");
  const dirB = join(root, "beta");
  for (const dir of [dirA, dirB]) mkdirSync(dir, { recursive: true });
  const h = createHarness();
  t.after(async () => {
    await h.fire("session_shutdown", { reason: "quit" });
    rmSync(root, { recursive: true, force: true });
  });
  await h.fire("session_start");

  const oldCwd = h.ctx.cwd;
  try {
    h.ctx.cwd = dirA;
    const a = await h.execute("bash", { command: "pwd" });
    h.ctx.cwd = dirB;
    const b = await h.execute("bash", { command: "pwd" });
    assert.ok(a.structuredContent.output.toLowerCase().includes("alpha"));
    assert.ok(b.structuredContent.output.toLowerCase().includes("beta"));
  } finally {
    h.ctx.cwd = oldCwd;
  }

  const noUi = createHarness();
  await noUi.fire("session_start");
  try {
    noUi.ctx.hasUI = false;
    const before = noUi.notices.length;
    await noUi.command("bg", "list");
    assert.equal(noUi.notices.length, before);
  } finally {
    await noUi.fire("session_shutdown", { reason: "quit" });
  }

  const throwing = createHarness({ sendMessageThrows: true });
  await throwing.fire("session_start");
  try {
    const job = await throwing.execute("bash", { command: "sleep 0.2", background: true, notify_on_exit: true, yield_time_ms: 0 });
    assert.equal(job.structuredContent.status, "running");
    const waited = await throwing.execute("shell_task", { action: "wait", task_id: job.structuredContent.task_id, wait_ms: 5000 });
    assert.equal(waited.structuredContent.status, "completed");
    assert.equal(throwing.messages.length, 0);
  } finally {
    await throwing.fire("session_shutdown", { reason: "quit" });
  }
});

test("powershell tool supports background execution, shell_task monitoring, and blocks bare interactive shells", async (t) => {
  const h = createHarness();
  t.after(() => h.fire("session_shutdown", { reason: "quit" }));
  await h.fire("session_start");

  // Bare interactive PowerShell with interactive: true is blocked.
  await assert.rejects(
    h.execute("powershell", { command: "pwsh -NoExit", background: true, interactive: true }),
    /\[shell-guard:interactive-shell\]/,
  );

  // Sync invocation rejects background-only flags.
  await assert.rejects(
    h.execute("powershell", { command: "Write-Output hi", notify_on_exit: true }),
    /Use background: true or yield_time_ms/,
  );

  // Background PowerShell task runs, reports shell="powershell", and finishes cleanly via shell_task wait.
  const started = await h.execute("powershell", {
    command: "Write-Output 'ps-bg-ok'",
    background: true,
    yield_time_ms: 0,
  });
  const taskId = started.structuredContent.task_id;
  assert.equal(started.structuredContent.shell, "powershell");
  const waited = await h.execute("shell_task", { action: "wait", task_id: taskId, wait_ms: 10000 });
  assert.equal(waited.structuredContent.status, "completed");
  assert.equal(waited.structuredContent.shell, "powershell");
  assert.match(waited.structuredContent.output, /ps-bg-ok/);
});
