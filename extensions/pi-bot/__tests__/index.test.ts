import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BotStore, PiBotError } from "../store.ts";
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

  await assert.rejects(
    () =>
      mock.tools
        .get("bot_manage")
        .execute("call-1", { action: "init_team" }, undefined, undefined, mock.ctx),
    (err: any) => err?.code === "gate_failed",
  );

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
    systemPromptOptions: { sections: {} },
  };
  for (const handler of mock.handlers.get("before_agent_start") ?? []) {
    handler(beforeEvent, mock.ctx);
  }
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
