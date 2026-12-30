import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BotStore } from "../store.ts";
import type { BotRecord, TeamFile } from "../store.ts";
import { HcClient } from "../hc-client.ts";
import { HerdrAppClient } from "../herdr-app-client.ts";
import { PiBotManager } from "../manager.ts";
import {
  createMockCliRunner,
  delay,
  loadExtensionModule,
  setupTempBotRoot,
  waitFor,
} from "./test-utils.ts";

interface PiMock {
  pi: any;
  handlers: Map<string, Array<(event: any, ctx: any) => any>>;
  tools: Map<string, any>;
  commands: Map<string, any>;
  sent: Array<{ message: any; options: any }>;
  statuses: Array<string | undefined>;
  notifications: Array<{ text: string; level: string }>;
  ctx: any;
}

function createPiMock(cwd: string): PiMock {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const sent: Array<{ message: any; options: any }> = [];
  const statuses: Array<string | undefined> = [];
  const notifications: Array<{ text: string; level: string }> = [];
  const pi: any = {
    on(event: string, handler: any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, definition: any) {
      commands.set(name, definition);
    },
    getSettings() {
      return {};
    },
    getCommands() {
      return [];
    },
    sendMessage(message: any, options: any) {
      sent.push({ message, options });
    },
  };
  const ctx: any = {
    cwd,
    hasUI: true,
    model: { provider: "p", id: "m" },
    thinkingLevel: "high",
    isIdle: () => true,
    ui: {
      setStatus: (_key: string, value: string | undefined) => statuses.push(value),
      notify: (text: string, level: string) => notifications.push({ text, level }),
    },
  };
  return { pi, handlers, tools, commands, sent, statuses, notifications, ctx };
}

function makeTeam(team: string, root: string, cwd: string, bots: Record<string, BotRecord> = {}): TeamFile {
  const now = new Date().toISOString();
  return {
    schema_version: 1,
    team,
    status: "active",
    core_id: "core-1",
    coordinator_terminal_id: "term_coord",
    space_id: null,
    control_tab_id: null,
    control_terminal_id: null,
    managed: true,
    cwd,
    bots,
    pair_guard_reset_at: {},
    created_at: now,
    updated_at: now,
  };
}

function makeBot(name: string, team: string, cwd: string, overrides: Partial<BotRecord> = {}): BotRecord {
  const now = new Date().toISOString();
  return {
    name,
    hc_name: `bot-${team}-${name}`,
    terminal_id: `term_${name}`,
    core_id: "core-1",
    role: name,
    mode: "readonly",
    profile: null,
    model: null,
    thinking: null,
    can_spawn: false,
    isolation: "none",
    cwd,
    worktree_path: null,
    child_cwd: cwd,
    base_head: null,
    repo_root: null,
    managed: true,
    status: "live",
    current_task_id: null,
    last_active_at: now,
    created_at: now,
    ...overrides,
  };
}

function createHcRunner(overrides: { coreId?: string; workerLabels?: Record<string, string> } = {}) {
  const calls: string[][] = [];
  const coreId = overrides.coreId ?? "core-1";
  const runner = createMockCliRunner(async (call: any) => {
    calls.push([...call.args]);
    if (call.args[0] === "server" && call.args[1] === "status") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ core: { id: coreId }, version: "0.1.23", live: 1, pid: 1 }),
        stderr: "",
      };
    }
    if (call.args[0] === "ls") {
      return { exitCode: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
    }
    if (call.args[0] === "get") {
      const labels = overrides.workerLabels ?? {};
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          address: call.args[1],
          state: "live",
          status: { app: "pi", state: "idle" },
          labels,
        }),
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  return { runner, calls };
}

function createHerdrRunner() {
  const calls: string[][] = [];
  const runner = createMockCliRunner(async (call: any) => {
    calls.push([...call.args]);
    if (call.args[0] === "--version") {
      return { exitCode: 0, stdout: "herdr-app 0.1.21\n", stderr: "" };
    }
    if (call.args[0] === "status") {
      return { exitCode: 0, stdout: JSON.stringify({ running: true }), stderr: "" };
    }
    if (call.args[0] === "ls") {
      return { exitCode: 0, stdout: JSON.stringify({ spaces: [] }), stderr: "" };
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  return { runner, calls };
}

test("loads via lazy jiti, registers 4 tools + /bot with schema <= 4.5 KB, and fails closed outside hc", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  assert.equal(typeof register, "function");

  const root = setupTempBotRoot(t, "pi-bot-index-");
  const previousId = process.env.HC_TERMINAL_ID;
  const previousSocket = process.env.HC_TERMINAL_SOCKET;
  delete process.env.HC_TERMINAL_ID;
  delete process.env.HC_TERMINAL_SOCKET;
  t.after(() => {
    if (previousId === undefined) delete process.env.HC_TERMINAL_ID;
    else process.env.HC_TERMINAL_ID = previousId;
    if (previousSocket === undefined) delete process.env.HC_TERMINAL_SOCKET;
    else process.env.HC_TERMINAL_SOCKET = previousSocket;
  });

  const mock = createPiMock(root);
  register(mock.pi);
  assert.deepEqual([...mock.tools.keys()].sort(), [
    "bot_inbox",
    "bot_manage",
    "bot_send",
    "bot_task",
  ]);
  assert.ok(mock.commands.has("bot"));

  let schemaBytes = 0;
  for (const tool of mock.tools.values()) {
    schemaBytes += Buffer.byteLength(JSON.stringify(tool.parameters), "utf8");
  }
  assert.ok(schemaBytes > 0);
  assert.ok(schemaBytes <= 4.5 * 1024, `serialized tool schemas are ${schemaBytes} bytes`);

  // Loading outside hc must not throw.
  for (const handler of mock.handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, mock.ctx);
  }

  // Outside hc the control tools fail closed with a structured, redacted error result.
  const closed = await mock.tools
    .get("bot_manage")
    .execute("call-1", { action: "init_team" }, undefined, undefined, mock.ctx);
  assert.equal(closed.isError, true);
  assert.equal(closed.structuredContent.ok, false);
  assert.equal(closed.structuredContent.code, "gate_failed");
  assert.match(closed.structuredContent.diagnostic, /^\[pi-bot:gate_failed\] /);
  assert.equal(closed.structuredContent.message, closed.structuredContent.diagnostic.slice("[pi-bot:gate_failed] ".length));

  for (const handler of mock.handlers.get("session_shutdown") ?? []) {
    await handler({ type: "session_shutdown", reason: "quit" }, mock.ctx);
  }
  assert.equal(mock.statuses.at(-1), undefined);
});

test("Worker identity via hc get labels injects pi_bot_worker prompt and memory, and agent_end wakes with backoff", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const root = setupTempBotRoot(t, "pi-bot-index-worker-");
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const store = new BotStore({ root });
  store.ensureLayout("default");
  store.writeTeam(
    "default",
    makeTeam("default", root, cwd, {
      coder: makeBot("coder", "default", cwd, {
        terminal_id: "term_worker",
        role: "Backend Reviewer",
        mode: "readonly",
      }),
    }),
  );
  const memoryDir = path.join(store.memoryDir(), "teams", "default", "coder");
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.writeFileSync(path.join(memoryDir, "MEMORY.md"), "remember worker memory");

  const env = { HC_TERMINAL_ID: "term_worker", HC_TERMINAL_SOCKET: "mock-socket" };
  const hcMock = createHcRunner({
    workerLabels: {
      pi_bot_managed: "true",
      pi_bot_team: "default",
      pi_bot_name: "coder",
      pi_bot_role: "backend-reviewer",
    },
  });
  const herdrMock = createHerdrRunner();
  const manager = new PiBotManager({
    store,
    hc: new HcClient({ env, runner: hcMock.runner }),
    herdrApp: new HerdrAppClient({ runner: herdrMock.runner }),
    env,
    cwd,
    identity: null,
    identityRetryDelayMs: 1,
  });

  const mock = createPiMock(cwd);
  register(mock.pi, { manager, enableWatchers: false });
  for (const handler of mock.handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, mock.ctx);
  }
  assert.equal(manager.identity?.kind, "worker");
  assert.equal(manager.identity?.member, "coder");

  const beforeEvent: any = {
    type: "before_agent_start",
    systemPrompt: "BASE PROMPT",
    systemPromptOptions: { sections: { other_extension: "keep me" } },
  };
  for (const handler of mock.handlers.get("before_agent_start") ?? []) {
    handler(beforeEvent, mock.ctx);
  }
  assert.equal(beforeEvent.systemPromptOptions.sections.other_extension, "keep me");
  const prompt = beforeEvent.systemPromptOptions.sections.pi_bot_worker;
  assert.equal(typeof prompt, "string");
  assert.match(prompt, /pi-bot worker "coder"/);
  assert.match(prompt, /team "default"/);
  assert.match(prompt, /Backend Reviewer/);
  assert.match(prompt, /<pi_bot_memory>[\s\S]*remember worker memory[\s\S]*<\/pi_bot_memory>/);

  // forceSystemPrompt fallback appends a wrapped section instead.
  const forcedEvent: any = {
    type: "before_agent_start",
    systemPrompt: "FORCED BASE",
    systemPromptOptions: { sections: {}, forceSystemPrompt: "forced" },
  };
  let forcedResult: any;
  for (const handler of mock.handlers.get("before_agent_start") ?? []) {
    forcedResult = handler(forcedEvent, mock.ctx);
  }
  assert.match(String(forcedResult?.systemPrompt), /<pi_bot_worker>[\s\S]*<\/pi_bot_worker>/);

  // agent_end wakes once, then backoff / failed turn suppress immediate retrigger.
  store.sendMessage("default", { from_member: "coordinator", to: "coder", body: "unread task" });
  for (const handler of mock.handlers.get("agent_end") ?? []) {
    await handler({ type: "agent_end", messages: [] }, mock.ctx);
  }
  assert.equal(mock.sent.length, 1);
  assert.equal(mock.sent[0].message.customType, "pi-bot");
  assert.ok(Buffer.byteLength(mock.sent[0].message.content, "utf8") <= 512);
  assert.equal(mock.sent[0].options.deliverAs, "followUp");
  assert.equal(mock.sent[0].options.triggerTurn, true);

  for (const handler of mock.handlers.get("agent_end") ?? []) {
    await handler({ type: "agent_end", messages: [] }, mock.ctx);
  }
  assert.equal(mock.sent.length, 1);

  for (const handler of mock.handlers.get("agent_end") ?? []) {
    await handler(
      { type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] },
      mock.ctx,
    );
  }
  assert.equal(mock.sent.length, 1);

  for (const handler of mock.handlers.get("session_shutdown") ?? []) {
    await handler({ type: "session_shutdown", reason: "quit" }, mock.ctx);
  }
  assert.equal(mock.statuses.at(-1), undefined);
});

test("/bot command parses quoted args, --readonly, multi-word send, aliases, and error messages", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const root = setupTempBotRoot(t, "pi-bot-index-cmd-");
  const calls: Array<{ method: string; input?: any; options?: any }> = [];
  const fakeManager: any = {
    identity: {
      kind: "coordinator",
      team: "default",
      member: "coordinator",
      can_spawn: true,
      terminal_id: "term_coord",
    },
    lastTeam: "default",
    activeTeam: "default",
    store: { mailboxDir: (_team: string, member: string) => path.join(root, member) },
    async discoverIdentity() {
      return this.identity;
    },
    async resolveTeam() {
      return "default";
    },
    async manage(input: any) {
      calls.push({ method: "manage", input });
      if (input.action === "status") {
        return {
          ok: true,
          action: "status",
          team: "default",
          gui_mode: "headless",
          bots: [{ name: "coder", status: "live" }],
          tasks_summary: { pending: 1 },
        };
      }
      if (input.action === "focus" && input.name === "dashboard") {
        return { ok: true, action: "focus", team: "default", gui_mode: "herdr_app", space_id: "sp_1" };
      }
      if (input.action === "start") {
        return { ok: true, action: "start", team: "default", bot: { name: input.name, mode: input.mode ?? "edit" } };
      }
      if (input.action === "init_team") {
        return { ok: true, action: "init_team", team: input.team ?? "default", gui_mode: "headless", space_id: null, bots: [], tasks_summary: {} };
      }
      if (input.action === "stop") {
        return { ok: true, action: "stop", team: "default", bot: { name: input.name, status: "stopped" } };
      }
      if (input.action === "close_team") {
        return { ok: true, action: "close_team", team: "default", bots: [], retained_worktrees: [] };
      }
      if (input.action === "focus") {
        return { ok: true, action: "focus", team: "default", bot: { name: input.name } };
      }
      return { ok: true, action: input.action, team: "default" };
    },
    async task(input: any) {
      calls.push({ method: "task", input });
      if (input.action === "list") {
        return {
          ok: true,
          action: "list",
          team: "default",
          tasks: [{ id: "tsk_1234abcd", status: "pending", assignee: "coder", title: "Task One" }],
        };
      }
      return { ok: true, action: input.action, team: "default" };
    },
    async send(input: any, options?: any) {
      calls.push({ method: "send", input, options });
      return {
        ok: true,
        team: "default",
        message_ids: ["msg_12345678-1234-abcd-ef00-1234567890ab"],
        thread_id: "thr_1",
        hop: 1,
        delivery: "queued_coordinator",
      };
    },
    async inbox(input: any) {
      calls.push({ method: "inbox", input });
      return {
        ok: true,
        team: "default",
        member: "coordinator",
        messages: [],
        marked_read_count: 0,
        remaining_unread: 0,
      };
    },
    buildStatusBar() {
      return "🤖 default: 0/0 bots · 0/0 tasks";
    },
    dispose() {},
  };

  const mock = createPiMock(root);
  register(mock.pi, { manager: fakeManager, enableWatchers: false });
  const handler = mock.commands.get("bot").handler;

  await handler('start coder --role "Backend Reviewer" --readonly --model m1 --thinking high', mock.ctx);
  const startCall = calls.at(-1)!;
  assert.equal(startCall.method, "manage");
  assert.deepEqual(startCall.input, {
    action: "start",
    name: "coder",
    role: "Backend Reviewer",
    mode: "readonly",
    model: "m1",
    thinking: "high",
  });

  await handler("send coder hello there world", mock.ctx);
  const sendCall = calls.at(-1)!;
  assert.equal(sendCall.method, "send");
  assert.deepEqual(sendCall.input, { to: "coder", body: "hello there world" });
  assert.equal(sendCall.options?.resetPairGuard, true);
  assert.equal(sendCall.options?.human, true);

  await handler("send coder Don't edit lockfile", mock.ctx);
  assert.deepEqual(calls.at(-1)!.input, { to: "coder", body: "Don't edit lockfile" });
  await handler('send coder "unbalanced quote stays literal', mock.ctx);
  assert.deepEqual(calls.at(-1)!.input, {
    to: "coder",
    body: '"unbalanced quote stays literal',
  });

  await handler("init myteam", mock.ctx);
  assert.deepEqual(calls.at(-1)!.input, { action: "init_team", team: "myteam" });

  await handler("status", mock.ctx);
  assert.match(mock.notifications.at(-1)?.text ?? "", /🤖 default/);

  await handler("tasks", mock.ctx);
  assert.match(mock.notifications.at(-1)?.text ?? "", /tsk_1234abcd/);

  await handler("inbox", mock.ctx);
  assert.equal(calls.at(-1)!.method, "inbox");

  await handler("focus coder", mock.ctx);
  assert.deepEqual(calls.at(-1)!.input, { action: "focus", name: "coder" });

  await handler("stop all --bogus", mock.ctx);
  assert.equal(mock.notifications.at(-1)?.level, "error");
  assert.match(mock.notifications.at(-1)?.text ?? "", /Unknown stop option: --bogus/);
  assert.notEqual(calls.at(-1)?.input?.action, "stop");

  await handler("stop all --remove-worktree", mock.ctx);
  assert.deepEqual(calls.at(-1)!.input, {
    action: "stop",
    name: "all",
    remove_worktree: true,
  });

  await handler("close-team", mock.ctx);
  assert.equal(calls.at(-1)!.input.action, "close_team");
  await handler("destroy", mock.ctx);
  assert.equal(calls.at(-1)!.input.action, "close_team");

  await handler("focus dashboard", mock.ctx);
  assert.equal(calls.at(-1)?.input?.action, "focus");
  assert.equal(calls.at(-1)?.input?.name, "dashboard");
  assert.equal(mock.notifications.at(-1)?.level, "info");
  assert.match(mock.notifications.at(-1)?.text ?? "", /Focused dashboard/i);

  await handler("start workerbot --profile coder --worktree --role \"Work Tree\"", mock.ctx);
  const worktreeStart = calls.at(-1)!;
  assert.equal(worktreeStart.input.action, "start");
  assert.equal(worktreeStart.input.name, "workerbot");
  assert.equal(worktreeStart.input.profile, "coder");
  assert.equal(worktreeStart.input.isolation, "worktree");
  assert.equal(worktreeStart.input.role, "Work Tree");

  await handler('start coder --role "unterminated', mock.ctx);
  assert.equal(mock.notifications.at(-1)?.level, "error");
  assert.match(mock.notifications.at(-1)?.text ?? "", /Unterminated quote/i);

  await handler("unknown-command", mock.ctx);
  assert.equal(mock.notifications.at(-1)?.level, "warning");
  assert.match(mock.notifications.at(-1)?.text ?? "", /Usage: \/bot/);

  // Tool result contract wrapper.
  const toolResult = await mock.tools
    .get("bot_inbox")
    .execute("call-1", {}, undefined, undefined, mock.ctx);
  assert.equal(toolResult.details, undefined);
  assert.deepEqual(JSON.parse(toolResult.content[0].text), toolResult.structuredContent);
});

test("Coordinator watcher debounce, agent_end dedup, <=512B followUp, and session_shutdown cleanup without killing bots", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const root = setupTempBotRoot(t, "pi-bot-index-coord-");
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const store = new BotStore({ root });
  store.ensureLayout("default");
  store.writeTeam(
    "default",
    makeTeam("default", root, cwd, {
      coder: makeBot("coder", "default", cwd, { terminal_id: "term_coder" }),
    }),
  );
  store.writeSession({
    schema_version: 1,
    coordinator_terminal_id: "term_coord",
    active_team: "default",
    updated_at: new Date().toISOString(),
  });
  const env = { HC_TERMINAL_ID: "term_coord", HC_TERMINAL_SOCKET: "mock-socket" };
  const hcMock = createHcRunner();
  const herdrMock = createHerdrRunner();
  const manager = new PiBotManager({
    store,
    hc: new HcClient({ env, runner: hcMock.runner }),
    herdrApp: new HerdrAppClient({ runner: herdrMock.runner }),
    env,
    cwd,
    identity: {
      kind: "coordinator",
      team: "",
      member: "coordinator",
      can_spawn: true,
      terminal_id: "term_coord",
    },
  });

  const mock = createPiMock(cwd);
  register(mock.pi, {
    manager,
    debounceMs: 20,
    pollIntervalMs: 30,
    enableWatchers: true,
  });
  for (const handler of mock.handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, mock.ctx);
  }
  assert.equal(manager.identity?.team, "default");
  assert.equal(manager.activeTeam, "default");

  // Rapid writes are debounced into one followUp with proper byte cap.
  store.sendMessage("default", { from_member: "coder", to: "coordinator", body: "one" });
  store.sendMessage("default", { from_member: "coder", to: "coordinator", body: "two" });
  store.sendMessage("default", { from_member: "coder", to: "coordinator", body: "three" });
  await waitFor(() => mock.sent.length >= 1, 1500, "coordinator followUp");
  await delay(70);
  assert.equal(mock.sent.length, 1);
  const firstNotice = mock.sent[0].message;
  assert.equal(firstNotice.customType, "pi-bot");
  assert.match(firstNotice.content, /team=default/);
  assert.match(firstNotice.content, /unread=3/);
  assert.match(firstNotice.content, /bot_inbox/);
  assert.ok(Buffer.byteLength(firstNotice.content, "utf8") <= 512);
  assert.equal(mock.sent[0].options.deliverAs, "followUp");
  assert.equal(mock.sent[0].options.triggerTurn, true);

  // agent_end dedups already-notified message IDs.
  for (const handler of mock.handlers.get("agent_end") ?? []) {
    await handler({ type: "agent_end", messages: [] }, mock.ctx);
  }
  assert.equal(mock.sent.length, 1);

  // A new unread message notifies once via agent_end, then dedups again.
  store.sendMessage("default", { from_member: "coder", to: "coordinator", body: "four" });
  for (const handler of mock.handlers.get("agent_end") ?? []) {
    await handler({ type: "agent_end", messages: [] }, mock.ctx);
  }
  assert.equal(mock.sent.length, 2);
  assert.match(mock.sent[1].message.content, /unread=4/);
  for (const handler of mock.handlers.get("agent_end") ?? []) {
    await handler({ type: "agent_end", messages: [] }, mock.ctx);
  }
  assert.equal(mock.sent.length, 2);

  // shutdown disposes watcher/timers/status bar and never kills outlive-parent bots.
  for (const handler of mock.handlers.get("session_shutdown") ?? []) {
    await handler({ type: "session_shutdown", reason: "reload" }, mock.ctx);
  }
  assert.equal(mock.statuses.at(-1), undefined);
  const countAfterShutdown = mock.sent.length;
  store.sendMessage("default", { from_member: "coder", to: "coordinator", body: "after shutdown" });
  await delay(100);
  assert.equal(mock.sent.length, countAfterShutdown);
  assert.equal(store.readTeam("default")!.bots.coder.status, "live");
  assert.equal(
    hcMock.calls.some((args) => args[0] === "kill" || args[0] === "rm"),
    false,
  );
});

test("workerIdlePoll enforces re-entrancy lock and checks ctx.isIdle after await", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const root = setupTempBotRoot(t, "pi-bot-index-poll-");

  let resolveWake!: (value: any) => void;
  const pending = new Promise<any>((resolve) => {
    resolveWake = resolve;
  });
  let wakeCalls = 0;
  const fakeManager: any = {
    identity: {
      kind: "worker",
      team: "default",
      member: "coder",
      can_spawn: false,
      terminal_id: "term_coder",
    },
    lastTeam: "default",
    activeTeam: "default",
    async discoverIdentity() {
      return this.identity;
    },
    async checkWorkerWake() {
      wakeCalls++;
      return pending;
    },
    buildStatusBar() {
      return "🤖 default";
    },
    dispose() {},
  };

  const mock = createPiMock(root);
  register(mock.pi, { manager: fakeManager, workerPollIntervalMs: 5, enableWatchers: true });
  for (const handler of mock.handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, mock.ctx);
  }
  await waitFor(() => wakeCalls === 1, 500, "first worker idle poll");
  await delay(40);
  assert.equal(wakeCalls, 1, "poll timer must not re-enter while checkWorkerWake is pending");

  resolveWake({ woke: true, content: "wake up worker" });
  await waitFor(() => mock.sent.length >= 1, 500, "worker wake message");
  assert.equal(mock.sent[0].message.content, "wake up worker");

  for (const handler of mock.handlers.get("session_shutdown") ?? []) {
    await handler({ type: "session_shutdown", reason: "quit" }, mock.ctx);
  }
});

test("workerIdlePoll post-await ctx.isIdle check suppresses wake when the session became busy", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const root = setupTempBotRoot(t, "pi-bot-index-poll-idle-");
  let idle = true;
  let wakeCalls = 0;
  const fakeManager: any = {
    identity: {
      kind: "worker",
      team: "default",
      member: "coder",
      can_spawn: false,
      terminal_id: "term_coder",
    },
    lastTeam: "default",
    activeTeam: "default",
    async discoverIdentity() {
      return this.identity;
    },
    async checkWorkerWake() {
      wakeCalls++;
      idle = false;
      return { woke: true, content: "must not be delivered while busy" };
    },
    buildStatusBar() {
      return "🤖 default";
    },
    dispose() {},
  };
  const mock = createPiMock(root);
  mock.ctx.isIdle = () => idle;
  register(mock.pi, { manager: fakeManager, workerPollIntervalMs: 5, enableWatchers: true });
  for (const handler of mock.handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, mock.ctx);
  }
  await waitFor(() => wakeCalls === 1, 500, "worker idle poll start");
  await delay(30);
  assert.equal(wakeCalls, 1);
  assert.equal(mock.sent.length, 0);
  for (const handler of mock.handlers.get("session_shutdown") ?? []) {
    await handler({ type: "session_shutdown", reason: "quit" }, mock.ctx);
  }
});

test("workerGeneration guard drops an in-flight worker poll after session_shutdown", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const root = setupTempBotRoot(t, "pi-bot-index-poll-gen-");
  let resolveWake!: (value: any) => void;
  const pending = new Promise<any>((resolve) => {
    resolveWake = resolve;
  });
  let wakeCalls = 0;
  const fakeManager: any = {
    identity: {
      kind: "worker",
      team: "default",
      member: "coder",
      can_spawn: false,
      terminal_id: "term_coder",
    },
    lastTeam: "default",
    activeTeam: "default",
    async discoverIdentity() {
      return this.identity;
    },
    async checkWorkerWake() {
      wakeCalls++;
      return pending;
    },
    buildStatusBar() {
      return "🤖 default";
    },
    dispose() {},
  };
  const mock = createPiMock(root);
  register(mock.pi, { manager: fakeManager, workerPollIntervalMs: 5, enableWatchers: true });
  for (const handler of mock.handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, mock.ctx);
  }
  await waitFor(() => wakeCalls === 1, 500, "in-flight worker poll");
  for (const handler of mock.handlers.get("session_shutdown") ?? []) {
    await handler({ type: "session_shutdown", reason: "reload" }, mock.ctx);
  }
  resolveWake({ woke: true, content: "stale wake after shutdown" });
  await delay(30);
  assert.equal(mock.sent.length, 0);
});

test("session_start skips team resolution, watcher, and status bar outside herdr-core and aborts mid-startup", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const root = setupTempBotRoot(t, "pi-bot-index-start-");
  let resolveTeamCalls = 0;
  let mailboxCalls = 0;
  let statusBarCalls = 0;

  const outsideManager: any = {
    identity: {
      kind: "coordinator",
      team: "",
      member: "coordinator",
      can_spawn: true,
      terminal_id: null,
    },
    lastTeam: "",
    activeTeam: "",
    store: {
      mailboxDir(team: string, member: string) {
        mailboxCalls++;
        return path.join(root, `${team}-${member}`);
      },
    },
    async discoverIdentity() {
      return this.identity;
    },
    async resolveTeam() {
      resolveTeamCalls++;
      return "default";
    },
    buildStatusBar() {
      statusBarCalls++;
      return "bar";
    },
    dispose() {},
  };
  const outsideMock = createPiMock(root);
  register(outsideMock.pi, { manager: outsideManager, enableWatchers: true, pollIntervalMs: 10 });
  for (const handler of outsideMock.handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, outsideMock.ctx);
  }
  assert.equal(resolveTeamCalls, 0);
  assert.equal(mailboxCalls, 0);
  assert.equal(statusBarCalls, 0);
  assert.equal(outsideMock.statuses.length, 0);

  // Shutdown while discoverIdentity is still pending.
  let resolveIdentity!: (value: any) => void;
  const pendingIdentity = new Promise<any>((resolve) => {
    resolveIdentity = resolve;
  });
  const pendingIdentityManager: any = {
    identity: {
      kind: "coordinator",
      team: "",
      member: "coordinator",
      can_spawn: true,
      terminal_id: "term_coord",
    },
    lastTeam: "",
    activeTeam: "",
    store: {
      mailboxDir() {
        mailboxCalls++;
        return path.join(root, "never-created");
      },
    },
    async discoverIdentity() {
      return pendingIdentity;
    },
    async resolveTeam() {
      resolveTeamCalls++;
      return "default";
    },
    buildStatusBar() {
      statusBarCalls++;
      return "bar";
    },
    dispose() {},
  };
  const pendingMock = createPiMock(root);
  register(pendingMock.pi, { manager: pendingIdentityManager, enableWatchers: true });
  const startPromise = (async () => {
    for (const handler of pendingMock.handlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, pendingMock.ctx);
    }
  })();
  await delay(0);
  for (const handler of pendingMock.handlers.get("session_shutdown") ?? []) {
    await handler({ type: "session_shutdown", reason: "reload" }, pendingMock.ctx);
  }
  resolveIdentity(pendingIdentityManager.identity);
  await startPromise;
  assert.equal(resolveTeamCalls, 0);
  assert.equal(mailboxCalls, 0);
  assert.equal(statusBarCalls, 0);
  assert.ok(pendingMock.statuses.every((value) => value === undefined));

  // Shutdown while resolveTeam is still pending.
  let resolveTeam!: (value: string) => void;
  const pendingTeam = new Promise<string>((resolve) => {
    resolveTeam = resolve;
  });
  const pendingTeamManager: any = {
    identity: {
      kind: "coordinator",
      team: "",
      member: "coordinator",
      can_spawn: true,
      terminal_id: "term_coord",
    },
    lastTeam: "",
    activeTeam: "",
    store: {
      mailboxDir() {
        mailboxCalls++;
        return path.join(root, "never-created-team");
      },
    },
    async discoverIdentity() {
      return this.identity;
    },
    async resolveTeam() {
      resolveTeamCalls++;
      return pendingTeam;
    },
    buildStatusBar() {
      statusBarCalls++;
      return "bar";
    },
    dispose() {},
  };
  const teamMock = createPiMock(root);
  register(teamMock.pi, { manager: pendingTeamManager, enableWatchers: true });
  const teamStartPromise = (async () => {
    for (const handler of teamMock.handlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, teamMock.ctx);
    }
  })();
  await delay(0);
  for (const handler of teamMock.handlers.get("session_shutdown") ?? []) {
    await handler({ type: "session_shutdown", reason: "reload" }, teamMock.ctx);
  }
  resolveTeam("default");
  await teamStartPromise;
  assert.equal(resolveTeamCalls, 1);
  assert.equal(mailboxCalls, 0);
  assert.equal(statusBarCalls, 0);
  assert.ok(teamMock.statuses.every((value) => value === undefined));
});

test("/bot inbox/status/tasks/stop/close-team render rich output and status starts coordinator watcher", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const root = setupTempBotRoot(t, "pi-bot-index-rich-");
  const calls: Array<{ method: string; input: any }> = [];
  const mailboxCalls: Array<[string, string]> = [];
  let inboxMessages: any[] = [];
  const fakeManager: any = {
    identity: {
      kind: "coordinator",
      team: "default",
      member: "coordinator",
      can_spawn: true,
      terminal_id: "term_coord",
    },
    lastTeam: "default",
    activeTeam: "default",
    store: {
      mailboxDir(team: string, member: string) {
        mailboxCalls.push([team, member]);
        return path.join(root, `mailbox-${team}-${member}`);
      },
    },
    async discoverIdentity() {
      return this.identity;
    },
    async resolveTeam() {
      return "default";
    },
    async manage(input: any) {
      calls.push({ method: "manage", input });
      if (input.action === "status") {
        return {
          ok: true,
          action: "status",
          team: "default",
          gui_mode: "herdr_app",
          bots: [
            {
              name: "coder",
              status: "live",
              role: "builder",
              current_task_id: "tsk_11112222",
              worktree_path: "/wt/coder",
            },
            { name: "tester", status: "finished", role: "qa" },
          ],
          tasks_summary: { pending: 1 },
        };
      }
      if (input.action === "stop") {
        return {
          ok: true,
          action: "stop",
          team: "default",
          bot: { name: input.name, status: "stopped" },
          retained_worktrees: [
            { bot: input.name, worktree_path: "/wt/dirty", dirty: true, diff_stat: "1 file changed" },
          ],
        };
      }
      if (input.action === "close_team") {
        return {
          ok: true,
          action: "close_team",
          team: "default",
          bots: [],
          retained_worktrees: [
            { bot: "coder", worktree_path: "/wt/keep", cleanup_error: "dirty worktree" },
          ],
        };
      }
      return { ok: true, action: input.action, team: "default" };
    },
    async task(input: any) {
      calls.push({ method: "task", input });
      return {
        ok: true,
        action: "list",
        team: "default",
        tasks: [
          {
            id: "tsk_11112222",
            status: "pending",
            assignee: "coder",
            title: "Build core",
            depends_on: ["tsk_aaaa0001", "tsk_bbbb0002"],
          },
        ],
      };
    },
    async send() {
      return {
        ok: true,
        team: "default",
        message_ids: [],
        thread_id: "thr_1",
        hop: 1,
        delivery: "queued_coordinator",
      };
    },
    async inbox() {
      calls.push({ method: "inbox", input: {} });
      return {
        ok: true,
        team: "default",
        member: "coordinator",
        messages: inboxMessages,
        marked_read_count: 0,
        remaining_unread: 2,
      };
    },
    buildStatusBar() {
      return "🤖 default";
    },
    dispose() {},
  };

  const mock = createPiMock(root);
  register(mock.pi, { manager: fakeManager, enableWatchers: true, pollIntervalMs: 1000 });
  const handler = mock.commands.get("bot").handler;

  await handler("status", mock.ctx);
  const statusText = mock.notifications.at(-1)?.text ?? "";
  assert.match(statusText, /worktree=\/wt\/coder/);
  assert.match(statusText, /task=tsk_11112222/);
  assert.ok(mailboxCalls.some(([team, member]) => team === "default" && member === "coordinator"));

  await handler("tasks", mock.ctx);
  assert.match(mock.notifications.at(-1)?.text ?? "", /deps=tsk_aaaa0001,tsk_bbbb0002/);

  inboxMessages = [
    {
      id: "msg_12345678-1234-abcd-ef00-1234567890ab",
      from_member: "coder",
      type: "task",
      task_id: "tsk_11112222",
      body: "line one\n   line two with   spaces",
      truncated: true,
    },
  ];
  await handler("inbox", mock.ctx);
  const inboxText = mock.notifications.at(-1)?.text ?? "";
  assert.match(inboxText, /Inbox: 1 message\(s\), 2 unread remaining/);
  assert.match(
    inboxText,
    /msg_12345678-1234-abcd-ef00-1234567890ab from=coder type=task task=tsk_11112222 :: line one line two with spaces \[truncated\]/,
  );

  await handler("stop coder", mock.ctx);
  assert.match(mock.notifications.at(-1)?.text ?? "", /Retained worktrees: coder@\/wt\/dirty/);

  await handler("close-team", mock.ctx);
  assert.match(
    mock.notifications.at(-1)?.text ?? "",
    /Retained worktrees: coder@\/wt\/keep \(dirty worktree\)/,
  );

  for (const closeHandler of mock.handlers.get("session_shutdown") ?? []) {
    await closeHandler({ type: "session_shutdown", reason: "quit" }, mock.ctx);
  }
});

test("/bot rejects unknown flags/extra args and formats PiBotError with its code", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const root = setupTempBotRoot(t, "pi-bot-index-args-");
  const calls: Array<{ method: string; input: any }> = [];
  const fakeManager: any = {
    identity: {
      kind: "coordinator",
      team: "default",
      member: "coordinator",
      can_spawn: true,
      terminal_id: "term_coord",
    },
    lastTeam: "default",
    activeTeam: "default",
    store: { mailboxDir: () => path.join(root, "mailbox") },
    async discoverIdentity() {
      return this.identity;
    },
    async manage(input: any) {
      calls.push({ method: "manage", input });
      return { ok: true, action: input.action, team: "default" };
    },
    async task(input: any) {
      calls.push({ method: "task", input });
      return { ok: true, action: input.action, team: "default", tasks: [] };
    },
    async send() {
      calls.push({ method: "send", input: {} });
      return { ok: true, team: "default", message_ids: [], thread_id: "thr", hop: 1, delivery: "queued" };
    },
    async inbox() {
      calls.push({ method: "inbox", input: {} });
      const extManager = await loadExtensionModule("../manager.ts");
      const ExtPiBotError = extManager.PiBotError;
      throw new ExtPiBotError("Loop guard stopped delivery", "loop_guard_triggered");
    },
    buildStatusBar() {
      return "🤖 default";
    },
    dispose() {},
  };
  const mock = createPiMock(root);
  register(mock.pi, { manager: fakeManager, enableWatchers: false });
  const handler = mock.commands.get("bot").handler;

  const invalidCases: Array<[string, RegExp]> = [
    ["status team1 extra", /Unexpected argument for \/bot status: extra/],
    ["init team extra", /Unexpected argument for \/bot init: extra/],
    ["use", /Usage: \/bot use/],
    ["prune-team", /Usage: \/bot prune-team/],
    ["open-dashboard a b", /Unexpected argument for \/bot open-dashboard: b/],
    ["logs", /Usage: \/bot logs/],
    ["restart", /Usage: \/bot restart/],
    ["start coder --bogus", /Unknown start option: --bogus/],
    ["start coder --profile", /--profile requires a value/],
    ["start", /Usage: \/bot start/],
    ["tasks extra", /Unexpected argument for \/bot tasks: extra/],
    ["inbox extra", /Unexpected argument for \/bot inbox: extra/],
    ["focus", /Usage: \/bot focus/],
    ["focus coder extra", /Unexpected argument for \/bot focus: extra/],
    ["stop", /Usage: \/bot stop/],
    ["stop coder --bogus", /Unknown stop option: --bogus/],
    ["close-team team1 extra", /Unexpected argument for \/bot close-team: extra/],
    ["destroy team1 extra", /Unexpected argument for \/bot destroy: extra/],
  ];
  for (const [command, pattern] of invalidCases) {
    const before = calls.length;
    await handler(command, mock.ctx);
    assert.equal(mock.notifications.at(-1)?.level, "error", command);
    assert.match(mock.notifications.at(-1)?.text ?? "", pattern, command);
    assert.equal(calls.length, before, `no manager call for ${command}`);
  }

  await handler("inbox", mock.ctx);
  assert.equal(mock.notifications.at(-1)?.level, "error");
  assert.equal(
    mock.notifications.at(-1)?.text,
    "loop_guard_triggered: Loop guard stopped delivery",
  );
});

test("tool execute forwards AbortSignal to bot_send and bot_task returns structured content", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const root = setupTempBotRoot(t, "pi-bot-index-tools-");
  const calls: Array<{ method: string; input: any; options?: any }> = [];
  const fakeManager: any = {
    identity: {
      kind: "coordinator",
      team: "default",
      member: "coordinator",
      can_spawn: true,
      terminal_id: "term_coord",
    },
    lastTeam: "default",
    activeTeam: "default",
    store: { mailboxDir: () => path.join(root, "mailbox") },
    async discoverIdentity() {
      return this.identity;
    },
    async task(input: any) {
      calls.push({ method: "task", input });
      return { ok: true, action: input.action, team: "default", tasks: [] };
    },
    async send(input: any, options: any) {
      calls.push({ method: "send", input, options });
      return {
        ok: true,
        team: "default",
        message_ids: [],
        thread_id: "thr",
        hop: 1,
        delivery: "queued_coordinator",
      };
    },
    buildStatusBar() {
      return "🤖 default";
    },
    dispose() {},
  };
  const mock = createPiMock(root);
  register(mock.pi, { manager: fakeManager, enableWatchers: false });

  const controller = new AbortController();
  const taskResult = await mock.tools
    .get("bot_task")
    .execute("call-task", { action: "list" }, controller.signal, undefined, mock.ctx);
  assert.deepEqual(calls.at(-1), { method: "task", input: { action: "list" } });
  assert.deepEqual(JSON.parse(taskResult.content[0].text), taskResult.structuredContent);

  const sendResult = await mock.tools
    .get("bot_send")
    .execute("call-send", { to: "coder", body: "hello" }, controller.signal, undefined, mock.ctx);
  assert.equal(calls.at(-1)?.method, "send");
  assert.deepEqual(calls.at(-1)?.input, { to: "coder", body: "hello" });
  assert.equal(calls.at(-1)?.options?.signal, controller.signal);
  assert.deepEqual(JSON.parse(sendResult.content[0].text), sendResult.structuredContent);
});

test("tool_call guard: readonly workers are default-denied and unverified workers get the read-only core only", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const root = setupTempBotRoot(t, "pi-bot-index-readonly-");
  const fakeManager: any = {
    identity: {
      kind: "worker",
      team: "default",
      member: "coder",
      can_spawn: false,
      terminal_id: "term_coder",
      mode: "readonly",
    },
    lastTeam: "default",
    activeTeam: "default",
    async discoverIdentity() {
      return this.identity;
    },
    buildStatusBar() {
      return "bar";
    },
    buildWorkerPrompt() {
      return "prompt";
    },
    getCoordinatorUnreadNotice() {
      return null;
    },
    dispose() {},
  };
  const previousId = process.env.HC_TERMINAL_ID;
  process.env.HC_TERMINAL_ID = "term_coder";
  t.after(() => {
    if (previousId === undefined) delete process.env.HC_TERMINAL_ID;
    else process.env.HC_TERMINAL_ID = previousId;
  });
  const mock = createPiMock(root);
  register(mock.pi, { manager: fakeManager, enableWatchers: false });
  const restart = async () => {
    for (const handler of mock.handlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, mock.ctx);
    }
  };
  await restart();
  const toolCallHandlers = mock.handlers.get("tool_call") ?? [];
  assert.ok(toolCallHandlers.length >= 1);
  const guard = async (toolName: string, input: Record<string, unknown> = {}) => {
    let result: any;
    for (const handler of toolCallHandlers) {
      result = await handler({ type: "tool_call", toolName, toolCallId: "tc", input }, mock.ctx);
    }
    return result;
  };

  // Verified readonly worker: default-deny. Unknown MCP tools and search tools without
  // verified provenance are denied just like the known mutating tools.
  for (const toolName of [
    "edit",
    "write",
    "bash",
    "powershell",
    "agent_spawn",
    "agent_send",
    "agent_close",
    "shell_task",
    "codemode",
    "mcp__codebase-memory__store",
    "fffind",
    "ffgrep",
  ]) {
    assert.deepEqual(
      await guard(toolName),
      { block: true, reason: `[pi-bot:readonly] Readonly worker cannot invoke ${toolName}` },
      toolName,
    );
  }

  // Collaboration is allowed only in shapes that cannot mutate the team or block the worker.
  for (const [toolName, input] of [
    ["read", {}],
    ["grep", {}],
    ["find", {}],
    ["ls", {}],
    ["agent_status", {}],
    ["bot_manage", { action: "status" }],
    ["bot_task", { action: "list" }],
    ["bot_send", { to: "coder" }],
    ["bot_inbox", {}],
  ] as const) {
    assert.equal(await guard(toolName, input), undefined, toolName);
  }
  for (const [toolName, input] of [
    ["bot_manage", { action: "stop" }],
    ["bot_manage", { action: "start", mode: "edit" }],
    ["bot_task", { action: "cancel" }],
    ["bot_send", { to: "all" }],
    ["bot_send", { to: "coder", wait_ms: 1000 }],
  ] as const) {
    assert.equal((await guard(toolName, input))?.block, true, `${toolName} ${JSON.stringify(input)}`);
  }

  // Identity whose live terminal no longer matches the team record: nothing but the read-only core.
  fakeManager.identity = { ...fakeManager.identity, verified: false };
  await restart();
  for (const toolName of ["edit", "write", "bash", "fffind", "agent_status", "bot_send", "bot_inbox", "bot_manage"]) {
    assert.deepEqual(
      await guard(toolName, { action: "status" }),
      { block: true, reason: `[pi-bot:identity_unverified] Worker identity unverified. Cannot invoke ${toolName}` },
      toolName,
    );
  }
  for (const toolName of ["read", "grep", "find", "ls"]) {
    assert.equal(await guard(toolName), undefined, toolName);
  }

  // Edit workers and coordinators are not governed by this guard.
  fakeManager.identity = { ...fakeManager.identity, verified: true, mode: "edit" };
  await restart();
  for (const toolName of ["edit", "write", "bash", "powershell", "bot_send"]) {
    assert.equal(await guard(toolName), undefined, toolName);
  }
  fakeManager.identity = { kind: "coordinator", team: "default", member: "coordinator", can_spawn: true, terminal_id: "term_coord" };
  await restart();
  for (const toolName of ["edit", "bash", "agent_spawn", "bot_manage"]) {
    assert.equal(await guard(toolName, { action: "stop" }), undefined, toolName);
  }

});

test("/bot teams lists active and closed teams, marks current team, and rejects extra args", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const root = setupTempBotRoot(t, "pi-bot-index-teams-");
  const store = new BotStore({ root });
  const manager = new PiBotManager({ store, cwd: root });
  const mock = createPiMock(root);
  register(mock.pi, { manager, enableWatchers: false });
  const botCmd = mock.commands.get("bot")!;

  // Empty root -> (no teams)
  await botCmd.handler("teams", mock.ctx);
  assert.equal(mock.notifications.at(-1)?.text, "(no teams)");

  const now = "2026-12-27T11:00:00.000Z";
  store.writeTeam("old-team", {
    schema_version: 1,
    team: "old-team",
    status: "closed",
    team_epoch: 1,
    core_id: "core-1",
    coordinator_terminal_id: "t1",
    space_id: null,
    control_tab_id: null,
    control_terminal_id: null,
    managed: true,
    cwd: "D:/repo/old",
    bots: {},
    pair_guard_reset_at: {},
    created_at: now,
    updated_at: now,
  });
  store.writeTeam("alpha", {
    schema_version: 1,
    team: "alpha",
    status: "active",
    team_epoch: 1,
    core_id: "core-1",
    coordinator_terminal_id: "t1",
    space_id: "sp_alpha",
    control_tab_id: "tb_1",
    control_terminal_id: "t2",
    managed: true,
    cwd: "D:/repo/alpha",
    bots: {
      coder: {
        name: "coder",
        hc_name: "bot-alpha-coder",
        terminal_id: "t3",
        core_id: "core-1",
        role: "coder",
        mode: "edit",
        profile: null,
        model: null,
        thinking: null,
        can_spawn: false,
        isolation: "none",
        cwd: "D:/repo/alpha",
        worktree_path: null,
        child_cwd: "D:/repo/alpha",
        base_head: null,
        repo_root: null,
        managed: true,
        status: "live",
        current_task_id: null,
        last_active_at: now,
        created_at: now,
      },
    },
    pair_guard_reset_at: {},
    created_at: now,
    updated_at: now,
  });
  manager.setIdentity({
    kind: "coordinator",
    team: "alpha",
    member: "coordinator",
    can_spawn: true,
    terminal_id: "t1",
  });

  await botCmd.handler("teams", mock.ctx);
  const output = mock.notifications.at(-1)?.text ?? "";
  const lines = output.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\* alpha \[active\] bots=1\/1 space=sp_alpha cwd=D:\/repo\/alpha$/);
  assert.match(lines[1], /^  old-team \[closed\] bots=0\/0 space=- cwd=D:\/repo\/old$/);

  await botCmd.handler("teams extra", mock.ctx);
  assert.equal(mock.notifications.at(-1)?.level, "error");
  assert.match(mock.notifications.at(-1)?.text ?? "", /Unexpected argument for \/bot teams/);
});

test("/bot diff, summary, doctor, retry, and preset subcommands dispatch cleanly and validate arguments", async (t) => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const root = setupTempBotRoot(t, "pi-bot-index-v4-");
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const fakeManager: any = {
    identity: { kind: "coordinator", team: "alpha", member: "coordinator", can_spawn: true, terminal_id: "t1" },
    lastTeam: "alpha",
    activeTeam: "alpha",
    store: {} as any,
    async discoverIdentity() { return this.identity; },
    buildStatusBar() { return "🤖 alpha"; },
    dispose() {},
    async inspectBotDiff(name: string, opts: any) {
      calls.push({ method: "inspectBotDiff", args: [name, opts] });
      return { ok: true, team: "alpha", name, status: "live", isolation: "worktree", path: "/wt", worktree_path: "/wt", exists: true, is_git: true, inspect_state: "ok", base_head_recorded: "abc", base_head: "abc", head: "def", head_moved: true, dirty: true, clean: false, in_progress: false, locked: false, registered: true, untracked_files: [], diff_stat: " 1 file changed" };
    },
    async summarizeTeam(opts: any) {
      calls.push({ method: "summarizeTeam", args: [opts] });
      return { ok: true, team: "alpha", status: "active", cwd: "/repo", bots: [], tasks_summary: { pending: 0, in_progress: 0, review: 0, blocked: 1, done: 0, cancelled: 0 }, artifacts: [], worktrees: [] };
    },
    async diagnoseTeam(opts: any) {
      calls.push({ method: "diagnoseTeam", args: [opts] });
      return { ok: true, team: "alpha", status: "active", healthy: true, hc_status: "ok", gui_status: "ok", issues: [] };
    },
    async retryTask(id: string, opts: any) {
      calls.push({ method: "retryTask", args: [id, opts] });
      return { ok: true, team: "alpha", task: {}, dispatched: true, delivery: "woken_idle", pending_deps: false };
    },
    listPresets() {
      calls.push({ method: "listPresets", args: [] });
      return [{ name: "dev-pair", description: "pair", source: "builtin", bots: [{ name: "coder", role: "coder" }, { name: "reviewer", role: "reviewer" }] }];
    },
    async applyPreset(name: string, opts: any) {
      calls.push({ method: "applyPreset", args: [name, opts] });
      return { ok: true, team: "alpha", preset: name, started: ["coder"], skipped: ["reviewer"], failed: [] };
    },
  };

  const mock = createPiMock(root);
  register(mock.pi, { manager: fakeManager, enableWatchers: false });
  const botCmd = mock.commands.get("bot")!;

  await botCmd.handler("diff coder --team alpha", mock.ctx);
  assert.match(mock.notifications.at(-1)?.text ?? "", /Diff alpha\/coder/);

  await botCmd.handler("summary alpha", mock.ctx);
  assert.match(mock.notifications.at(-1)?.text ?? "", /Summary alpha/);

  await botCmd.handler("doctor alpha", mock.ctx);
  assert.match(mock.notifications.at(-1)?.text ?? "", /Doctor alpha \[active\] healthy=true/);

  await botCmd.handler("retry tsk_12345678 --assignee coder --team alpha", mock.ctx);
  assert.match(mock.notifications.at(-1)?.text ?? "", /Retried alpha\/tsk_12345678/);

  await botCmd.handler("preset list", mock.ctx);
  assert.match(mock.notifications.at(-1)?.text ?? "", /dev-pair \[builtin\]/);

  await botCmd.handler("preset dev-pair --team alpha", mock.ctx);
  assert.match(mock.notifications.at(-1)?.text ?? "", /Preset dev-pair on alpha/);

  assert.equal(calls.length, 6);
  await botCmd.handler("diff", mock.ctx);
  assert.equal(mock.notifications.at(-1)?.level, "error");
});
