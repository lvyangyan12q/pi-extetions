import assert from "node:assert/strict";
import os from "node:os";
import { test } from "node:test";
import { displayWidth } from "../../_shared/core/display.ts";
import { delay, loadExtensionModule, waitFor } from "./test-utils.ts";

test("index registers 4 tools and /agents, handles status bar cleanup, and rejects invalid spawn synchronously", async () => {
  const mod = await loadExtensionModule("../index.ts");
  const register = mod.default;
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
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
      return { shellPath: "D:/software/Git/bin/bash.exe" };
    },
    getActiveTools() { return []; },
    getCommands() {
      return [];
    },
    sendMessage() {},
  };
  const sourceInfo = { path: "user/fff.ts", scope: "user", origin: "package", source: "npm:@ff-labs/pi-fff" };
  const active = ["fffind", "ffgrep"];
  const parent = { ...pi, getActiveTools: () => active, getAllTools: () => active.map((name) => ({ name, sourceInfo })) };
  assert.equal(mod.activeFffPath(parent), sourceInfo.path);
  sourceInfo.scope = "project";
  assert.equal(mod.activeFffPath(parent), undefined);
  sourceInfo.scope = "user";
  active.pop();
  assert.equal(mod.activeFffPath(parent), undefined);
  register(pi);
  assert.deepEqual([...tools.keys()].sort(), ["agent_close", "agent_send", "agent_spawn", "agent_status"]);
  const spawnNotify = tools.get("agent_spawn").parameters.properties.notify_on_exit.description;
  const sendNotify = tools.get("agent_send").parameters.properties.notify_on_exit.description;
  const waitMs = tools.get("agent_status").parameters.properties.wait_ms.description;
  for (const description of [spawnNotify, sendNotify]) {
    assert.match(description, /default true/i);
    assert.match(description, /auto-wake/i);
    assert.match(description, /end your turn/i);
    assert.match(description, /bash sleep/i);
    assert.match(description, /loop polling/i);
  }
  assert.match(waitMs, /brief wait/i);
  assert.match(waitMs, /never call repeatedly in a loop/i);
  assert.match(waitMs, /auto-wake/i);
  // agent_send: message is optional, max_turns is an optional 1..100 budget applied live or to the next run.
  const sendParameters = tools.get("agent_send").parameters;
  assert.deepEqual(sendParameters.required, ["agent_id"]);
  assert.equal(sendParameters.properties.message.type, "string");
  assert.equal(sendParameters.properties.max_turns.type, "integer");
  assert.equal(sendParameters.properties.max_turns.minimum, 1);
  assert.equal(sendParameters.properties.max_turns.maximum, 100);
  const sendDescription = tools.get("agent_send").description;
  assert.match(sendDescription, /raise max_turns live without interrupting/);
  assert.match(sendDescription, /message may be omitted/);
  assert.match(sendDescription, /resumable: true/);
  assert.match(sendDescription, /reusing context and worktree/);
  for (const toolName of ["agent_spawn", "agent_status"]) {
    const description = tools.get(toolName).description;
    assert.doesNotMatch(description, /wakes the parent in a new turn/, toolName);
    assert.doesNotMatch(description, /loop agent_status\(wait_ms\) polling/, toolName);
  }
  // Auto-wake guidance has one home (the system prompt section); descriptions keep only their own core rules.
  const spawnDescription = tools.get("agent_spawn").description;
  assert.match(spawnDescription, /edit\+none is limited to 1/);
  assert.match(spawnDescription, /readonly agents/i);
  assert.match(spawnDescription, /never occupy edit\+none\/edit\+worktree write slots/);
  assert.match(spawnDescription, /global max 4 active/);
  const statusDescription = tools.get("agent_status").description;
  assert.match(statusDescription, /brief waits/);
  assert.match(statusDescription, /result_offset pagination/);
  assert.match(statusDescription, /auto-wake/);
  assert.match(statusDescription, /circuit breaker/);
  assert.doesNotMatch(statusDescription, /never occupy edit\+none/);
  assert.ok(commands.has("agents"));
  const ctx: any = {
    cwd: os.tmpdir(),
    hasUI: true,
    model: { provider: "p", id: "m" },
    thinkingLevel: "high",
    ui: {
      setStatus: (_key: string, value: string | undefined) => statuses.push(value),
      notify: (text: string, level: string) => notifications.push({ text, level }),
    },
  };
  for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start", reason: "startup" }, ctx);
  assert.equal(statuses.at(-1), undefined);

  const start = async (event: any) => {
    for (const handler of handlers.get("before_agent_start") ?? []) {
      const result = await handler(event, ctx);
      if (result?.systemPrompt) event.systemPrompt = result.systemPrompt;
    }
    return event;
  };
  const structured = await start({ systemPrompt: "base", systemPromptOptions: { sections: { existing: "keep" } } });
  assert.equal(structured.systemPromptOptions.sections.existing, "keep");
  assert.match(structured.systemPromptOptions.sections.mini_subagent_policy, /auto-wake.*loop agent_status\(wait_ms\) polling/);
  assert.equal(structured.systemPrompt, "base");
  const forced = await start(await start({ systemPrompt: "base", systemPromptOptions: { sections: {}, forceSystemPrompt: "base" } }));
  assert.equal(forced.systemPrompt.match(/<mini_subagent_policy>/g)?.length, 1);
  assert.match(forced.systemPrompt, /^base[\s\S]*worktree/);

  const list = await tools.get("agent_status").execute("call-1", {}, undefined, undefined, ctx);
  assert.deepEqual(list.structuredContent, { agents: [] });
  await commands.get("agents").handler("list", ctx);
  assert.match(notifications.at(-1)?.text ?? "", /^No subagents\n.*0 次/);
  await commands.get("agents").handler("close all", ctx);
  assert.equal(notifications.at(-1)?.text, "No subagents");
  await commands.get("agents").handler("close-all", ctx);
  assert.equal(notifications.at(-1)?.text, "No subagents");
  await commands.get("agents").handler("close-all --remove-worktree", ctx);
  assert.equal(notifications.at(-1)?.level, "error");
  assert.match(notifications.at(-1)?.text ?? "", /single agent_id/);

  const { parseAgentsCommand } = mod;
  const send = parseAgentsCommand("send agent-1 line one\n  indented line\n");
  assert.equal(send.sub, "send");
  assert.equal(send.id, "agent-1");
  assert.equal(send.message, "line one\n  indented line\n");
  assert.equal(parseAgentsCommand("close all").all, true);
  assert.equal(parseAgentsCommand("close-all --remove-worktree").removeWorktree, true);
  assert.equal(parseAgentsCommand("close agent-1 --remove-worktree").removeWorktree, true);

  // Non-UI context must be ignored safely by /agents.
  const beforeNoUi = notifications.length;
  await commands.get("agents").handler("list", { ...ctx, hasUI: false });
  assert.equal(notifications.length, beforeNoUi);

  await assert.rejects(
    tools.get("agent_spawn").execute("call-2", { role: "x", prompt: "x", mode: "readonly", isolation: "worktree" }, undefined, undefined, ctx),
    /readonly.*worktree/i,
  );
  await assert.rejects(
    tools.get("agent_spawn").execute("call-3", { role: "x", prompt: "x", max_turns: 101 }, undefined, undefined, ctx),
    /max_turns/,
  );
  assert.equal(statuses.at(-1), undefined);

  for (const handler of handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown", reason: "fork" }, ctx);
  assert.equal(statuses.at(-1), undefined);
});

test("index guards throwing sendMessage callbacks without crashing", async () => {
  const mod = await loadExtensionModule("../index.ts");
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const pi: any = {
    on(event: string, handler: any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    getSettings() { return { shellPath: "D:/software/Git/bin/bash.exe" }; },
    getActiveTools() { return []; },
    getCommands() { return []; },
    sendMessage() { throw new Error("sendMessage boom"); },
  };
  mod.default(pi);
  const ctx: any = {
    cwd: os.tmpdir(),
    hasUI: false,
    model: { provider: "p", id: "m" },
    thinkingLevel: "high",
  };
  const spawned = await tools.get("agent_spawn").execute("call-throw", { role: "r", prompt: "p", notify_on_exit: true }, undefined, undefined, ctx);
  assert.equal(spawned.structuredContent.status, "starting");
  for (let i = 0; i < 40; i++) {
    const st = await tools.get("agent_status").execute("call-st", { agent_id: spawned.structuredContent.agent_id }, undefined, undefined, ctx);
    if (st.structuredContent.status === "failed") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  for (const handler of handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown", reason: "quit" }, ctx);
});

test("agent_status breaker covers no-wait checks on a running subagent and leaves finished-result pagination alone", { timeout: 10000 }, async () => {
  const mod = await loadExtensionModule("../index.ts");
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const notifications: Array<{ text: string; level: string }> = [];
  const pi: any = {
    on(event: string, handler: any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(name: string, definition: any) { commands.set(name, definition); },
    getSettings() { return { shellPath: "D:/software/Git/bin/bash.exe" }; },
    getActiveTools() { return []; },
    getCommands() { return []; },
    sendMessage() {},
  };
  // A child that stays "running" until the test completes it with a long, paged result.
  const listeners: Array<(event: any) => void> = [];
  const pending: Array<() => void> = [];
  const session: any = {
    state: { messages: [] as any[] },
    prompts: [] as string[],
    usage: { tokens: 120, contextWindow: 1000, percent: 12 },
    extensionRunner: { emit: async () => {} },
    modelRuntime: { dispose: async () => {} },
    subscribe(listener: (event: any) => void) {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
    emit(event: any) { for (const listener of [...listeners]) listener(event); },
    prompt(text: string) {
      session.prompts.push(text);
      return new Promise<void>((resolve) => pending.push(resolve));
    },
    abort: async () => {},
    dispose() {},
    getContextUsage() { return session.usage; },
    complete(text = "done") {
      session.state.messages.push({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });
      pending.shift()?.();
    },
  };
  mod.default(pi, {
    createRuntime: async () => ({
      session,
      modelRuntime: session.modelRuntime,
      loader: {},
      settingsManager: {},
      model: { provider: "p", id: "m" },
      thinking: "high",
      guards: {},
    }),
  });
  const ctx: any = {
    cwd: os.tmpdir(),
    hasUI: true,
    model: { provider: "p", id: "m" },
    thinkingLevel: "high",
    sessionManager: { getSessionId: () => "breaker-session" },
    ui: {
      setStatus() {},
      notify: (text: string, level: string) => notifications.push({ text, level }),
    },
  };
  const fire = async (event: string, payload: Record<string, unknown> = {}) => {
    for (const handler of handlers.get(event) ?? []) await handler({ type: event, ...payload }, ctx);
  };
  await fire("session_start", { reason: "startup" });
  const status = (input: Record<string, unknown>) => tools.get("agent_status").execute("call-st", input, undefined, undefined, ctx);

  const spawned = await tools.get("agent_spawn").execute("call-sp", { role: "r", prompt: "p", mode: "readonly", notify_on_exit: false }, undefined, undefined, ctx);
  assert.equal(spawned.structuredContent.max_turns, 60);
  const id = spawned.structuredContent.agent_id;
  await waitFor(() => session.prompts.length === 1, 2000, "prompt called");
  await waitFor(async () => (await status({ agent_id: id })).structuredContent.status === "running", 2000, "running");
  await fire("input", { source: "interactive" }); // start the sequence from a clean ledger

  const first = await status({ agent_id: id });
  assert.equal(first.structuredContent.circuit_breaker, undefined);
  assert.equal(first.isError, undefined);
  const second = await status({ agent_id: id });
  assert.match(second.structuredContent.warning, /^\[mini-subagent:poll_warn\] agent_status .*no progress/);
  assert.equal(second.structuredContent.circuit_breaker, false);
  assert.equal(second.isError, undefined);
  const third = await status({ agent_id: id });
  assert.match(third.structuredContent.warning, /^\[mini-subagent:poll_break\] /);
  assert.equal(third.structuredContent.circuit_breaker, true);
  assert.equal(third.isError, true);
  assert.equal(third.structuredContent.status, "running", "the breaker still returns the current status");
  // Switching the log on is a new read, not a repeat of the same answer.
  const log = await status({ agent_id: id, include_log: true });
  assert.equal(log.structuredContent.circuit_breaker, undefined);

  // Finished agents page freely: only active runs are tracked.
  session.complete("x".repeat(9000));
  await waitFor(async () => (await status({ agent_id: id })).structuredContent.status === "completed", 2000, "completed");
  for (const result_offset of [0, 4096, 8192, 0, 0, 0]) {
    const page = await status({ agent_id: id, result_offset });
    assert.equal(page.structuredContent.circuit_breaker, undefined, `offset ${result_offset}`);
    assert.equal(page.isError, undefined);
  }
  await commands.get("agents").handler("list", ctx);
  assert.match(notifications.at(-1)!.text, /本会话阻断\/熔断 1 次，最近一次 \[mini-subagent:poll_break\]/);
  await fire("session_shutdown", { reason: "quit" });
});

test("progress widget and /agents view overlay follow live agents and clear on session end", { timeout: 10000 }, async () => {
  const mod = await loadExtensionModule("../index.ts");
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const notifications: Array<{ text: string; level: string }> = [];
  const widgets = new Map<string, any>();
  const overlays: Array<{ options?: unknown; lines?: string[]; narrow?: string[]; result?: unknown }> = [];
  const pi: any = {
    on(event: string, handler: any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(name: string, definition: any) { commands.set(name, definition); },
    getSettings() { return { shellPath: "D:/software/Git/bin/bash.exe" }; },
    getActiveTools() { return []; },
    getCommands() { return []; },
    sendMessage() {},
  };
  const listeners: Array<(event: any) => void> = [];
  const pending: Array<() => void> = [];
  const session: any = {
    state: { messages: [] as any[] },
    prompts: [] as string[],
    disposed: false,
    usage: { tokens: 120, contextWindow: 1000, percent: 12 },
    extensionRunner: { emit: async () => {} },
    modelRuntime: { dispose: async () => {} },
    subscribe(listener: (event: any) => void) {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
    emit(event: any) { for (const listener of [...listeners]) listener(event); },
    prompt(text: string) {
      session.prompts.push(text);
      return new Promise<void>((resolve) => pending.push(resolve));
    },
    abort: async () => {},
    dispose() { session.disposed = true; },
    getContextUsage() { return session.usage; },
    complete(text = "done") {
      session.state.messages.push({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });
      pending.shift()?.();
    },
  };
  mod.default(pi, {
    createRuntime: async () => ({
      session,
      modelRuntime: session.modelRuntime,
      loader: {},
      settingsManager: {},
      model: { provider: "p", id: "m" },
      thinking: "high",
      guards: {},
    }),
  });
  const ctx: any = {
    cwd: os.tmpdir(),
    hasUI: true,
    model: { provider: "p", id: "m" },
    thinkingLevel: "high",
    sessionManager: { getSessionId: () => "widget-session" },
    ui: {
      setStatus() {},
      notify: (text: string, level: string) => notifications.push({ text, level }),
      setWidget(key: string, factory: unknown) {
        if (factory === undefined) widgets.delete(key);
        else widgets.set(key, factory);
      },
      // Overlay host: build the component, render at 100 and 40 columns, leave with Esc, dispose.
      async custom(factory: any, options: unknown) {
        overlays.push({ options });
        const component = factory({ requestRender() {} }, { fg: (_color: string, text: string) => text }, {}, (result: unknown) => overlays.push({ result }));
        overlays.push({ lines: component.render(100), narrow: component.render(40) });
        component.handleInput("\x1b");
        component.dispose();
      },
    },
  };
  const fire = async (event: string, payload: Record<string, unknown> = {}) => {
    for (const handler of handlers.get(event) ?? []) await handler({ type: event, ...payload }, ctx);
  };
  await fire("session_start", { reason: "startup" });
  assert.equal(typeof widgets.get("mini-subagent"), "function", "the widget factory is installed at session start");
  let renders = 0;
  const widget = () => widgets.get("mini-subagent")({ requestRender: () => { renders++; } }, { fg: (_color: string, text: string) => text });
  assert.deepEqual(widget().render(40), [], "no agents, no widget lines");

  await commands.get("agents").handler("view", ctx);
  assert.equal(notifications.at(-1)?.text, "No subagents");

  const spawned = await tools.get("agent_spawn").execute("call-sp", { role: "reviewer", prompt: "p", mode: "readonly", notify_on_exit: false }, undefined, undefined, ctx);
  const id = spawned.structuredContent.agent_id;
  await waitFor(() => session.prompts.length === 1, 2000, "prompt called");
  session.state.messages.push({ role: "user", content: "task p" }, { role: "assistant", content: [{ type: "text", text: "working 中文" }] });
  session.emit({ type: "tool_execution_start", toolCallId: "c", toolName: "ffgrep", args: { pattern: "TODO", api_key: "zzz" } });
  let lines = widget().render(80);
  assert.equal(lines.length, 2);
  assert.match(lines[0], new RegExp(`^● ${id} \\[running 0/60t \\d+s\\] reviewer · tool>ffgrep pattern=TODO$`), "tool args are summarized, never the raw API key");
  assert.equal(lines[1], "/agents view [id]");
  assert.equal(widget().render(60)[0], `● ${id} [running 0/60t 0s] reviewer · tool>ffgrep …`);

  // Manager events reach the TUI through one throttled requestRender; no polling.
  const rendersBefore = renders;
  session.emit({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "x" } });
  session.emit({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "y" } });
  await waitFor(() => renders > rendersBefore, 1000, "widget refresh requested");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(renders, rendersBefore + 1, "burst events coalesce into a single requestRender inside the throttle window");
  assert.match(widget().render(80)[0], / · writing$/);

  // /agents view <id> opens the overlay focused on that agent and shows the live transcript.
  overlays.length = 0;
  await commands.get("agents").handler(`view ${id}`, ctx);
  assert.deepEqual(overlays[0].options, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%" } });
  lines = overlays[1].lines!;
  assert.equal(lines[0], `▶ 1 ${id}`);
  assert.match(lines[1], new RegExp(`^${id} · reviewer · readonly · running · 0/60t · \\d+(\\.\\d+)?s · ctx 120/12% · writing$`));
  assert.ok(lines.includes("  working 中文"));
  assert.ok(overlays[1].narrow!.every((line) => displayWidth(line) <= 40));
  assert.equal(overlays[1].narrow![0], `▶ 1 ${id}`, "the tab bar survives narrow widths");
  assert.deepEqual(overlays.at(-1)?.result, { agent_id: id }, "Esc leaves the overlay with the focused agent");

  // watch is an alias; without an id it focuses the first tab.
  overlays.length = 0;
  await commands.get("agents").handler("watch", ctx);
  assert.match(overlays[1].lines![0], /^▶ 1 agent-/);
  assert.match(overlays[1].lines![1], new RegExp(`^${id} · `));

  // Hosts without overlay support degrade to the text view.
  const withoutOverlay = { ...ctx, ui: { ...ctx.ui, custom: undefined } };
  await commands.get("agents").handler(`view ${id}`, withoutOverlay);
  assert.match(notifications.at(-1)!.text, new RegExp(`"agent_id": "${id}"`));
  assert.match(notifications.at(-1)!.text, /"status": "running"/);
  assert.equal(overlays.length, 3, "no overlay was opened for the fallback");

  // Finished agents leave the widget; session end removes it together with the status entry.
  session.complete("done");
  await waitFor(async () => (await tools.get("agent_status").execute("call-st", { agent_id: id }, undefined, undefined, ctx)).structuredContent.status === "completed", 2000, "completed");
  assert.deepEqual(widget().render(40), []);
  overlays.length = 0;
  await commands.get("agents").handler("view", ctx);
  assert.equal(overlays[1].lines![0], `▶ 1 ${id}·done`);
  assert.ok(overlays[1].lines![1].includes("completed"), "a finished agent stays viewable");
  assert.ok(overlays[1].lines!.includes("  done"), "the frozen transcript is still readable after the session ended");
  await fire("session_shutdown", { reason: "quit" });
  assert.equal(widgets.has("mini-subagent"), false);
  await commands.get("agents").handler("view", ctx);
  assert.equal(notifications.at(-1)?.text, "No subagents");
});

test("receipts finished during a parent turn are held until agent_end and dropped once consumed, closed or muted", { timeout: 15000 }, async () => {
  const mod = await loadExtensionModule("../index.ts");
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const sent: Array<{ message: any; options: any }> = [];
  const pi: any = {
    on(event: string, handler: any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    getSettings() { return { shellPath: "D:/software/Git/bin/bash.exe" }; },
    getActiveTools() { return []; },
    getCommands() { return []; },
    sendMessage(message: any, options: any) { sent.push({ message, options }); },
  };
  const sessions: any[] = [];
  const fakeSession = () => {
    const listeners: Array<(event: any) => void> = [];
    const pending: Array<() => void> = [];
    const session: any = {
      state: { messages: [] as any[] },
      prompts: [] as string[],
      usage: { tokens: 120, contextWindow: 1000, percent: 12 },
      extensionRunner: { emit: async () => {} },
      modelRuntime: { dispose: async () => {} },
      subscribe(listener: (event: any) => void) { listeners.push(listener); return () => listeners.splice(listeners.indexOf(listener), 1); },
      emit(event: any) { for (const listener of [...listeners]) listener(event); },
      prompt(text: string) { session.prompts.push(text); return new Promise<void>((resolve) => pending.push(resolve)); },
      abort: async () => {},
      dispose() {},
      getContextUsage() { return session.usage; },
      complete(text = "done") {
        session.state.messages.push({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });
        pending.shift()?.();
      },
    };
    sessions.push(session);
    return session;
  };
  mod.default(pi, {
    createRuntime: async () => {
      const session = fakeSession();
      return { session, modelRuntime: session.modelRuntime, loader: {}, settingsManager: {}, model: { provider: "p", id: "m" }, thinking: "high", guards: {} };
    },
  });
  const ctx: any = {
    cwd: os.tmpdir(), hasUI: false, model: { provider: "p", id: "m" }, thinkingLevel: "high",
    sessionManager: { getSessionId: () => "receipt-session" },
    ui: { setStatus() {}, notify() {} },
  };
  const fire = async (event: string, payload: Record<string, unknown> = {}) => {
    for (const handler of handlers.get(event) ?? []) await handler({ type: event, ...payload }, ctx);
  };
  const spawn = async (role: string, index: number) => {
    const spawned = await tools.get("agent_spawn").execute(`call-${role}`, { role, prompt: "p", mode: "readonly", notify_on_exit: true }, undefined, undefined, ctx);
    await waitFor(() => sessions[index]?.prompts.length === 1, 2000, `${role} prompt`);
    return spawned.structuredContent.agent_id as string;
  };
  const finish = async (index: number) => {
    sessions[index].complete(`${index} done`);
    await waitFor(() => sessions[index].state.messages.length === 1, 2000, `${index} done`);
    await delay(20);
  };
  await fire("session_start", { reason: "startup" });

  // Idle parent: the receipt goes out at once as a triggering follow-up carrying the run token.
  const idle = await spawn("idle", 0);
  await finish(0);
  await waitFor(() => sent.length === 1, 2000, "idle receipt sent");
  assert.equal(sent[0].options.deliverAs, "followUp");
  assert.equal(sent[0].options.triggerTurn, true);
  assert.deepEqual({ ...sent[0].message.details, agent_id: idle }, { agent_id: idle, role: "idle", status: "completed", run_token: 1 });

  // Streaming parent: held until agent_end, then dropped because the parent read the result by id.
  await fire("agent_start");
  const held = await spawn("held", 1);
  await finish(1);
  assert.equal(sent.length, 1, "held while the parent streams");
  await tools.get("agent_status").execute("call-read", { agent_id: held }, undefined, undefined, ctx);
  await fire("agent_end");
  assert.equal(sent.length, 1, "dropped: the parent already consumed that run");

  // Streaming parent, unread: released on agent_end.
  await fire("agent_start");
  const released = await spawn("released", 2);
  await finish(2);
  assert.equal(sent.length, 1);
  await fire("agent_end");
  await waitFor(() => sent.length === 2, 2000, "released on agent_end");
  assert.equal(sent[1].message.details.agent_id, released);

  // Closed while held: the receipt is dropped even though the parent never read it.
  await fire("agent_start");
  const closed = await spawn("closed", 3);
  await finish(3);
  await tools.get("agent_close").execute("call-close", { agent_id: closed }, undefined, undefined, ctx);
  await fire("agent_end");
  await delay(20);
  assert.equal(sent.length, 2, "closed agents never wake the parent");

  // Muted live through agent_send while streaming: no receipt at all, and the view reflects it.
  await fire("agent_start");
  const muted = await spawn("muted", 4);
  const mutedView = await tools.get("agent_send").execute("call-mute", { agent_id: muted, notify_on_exit: false }, undefined, undefined, ctx);
  assert.equal(mutedView.structuredContent.notify_on_exit, false);
  assert.match(tools.get("agent_send").description, /notify_on_exit: false to mute the current run/);
  await finish(4);
  await fire("agent_end");
  await delay(20);
  assert.equal(sent.length, 2, "muted runs never notify");

  // Session boundaries forget held receipts.
  await fire("agent_start");
  await spawn("orphan", 5);
  await fire("session_shutdown", { reason: "quit" });
  sessions[5].complete("late");
  await delay(20);
  assert.equal(sent.length, 2);
});

test("held receipts are keyed by agent and run token, and the breaker tells the truth about an explicitly muted run", { timeout: 15000 }, async () => {
  const mod = await loadExtensionModule("../index.ts");
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const sent: Array<{ message: any; options: any }> = [];
  const pi: any = {
    on(event: string, handler: any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    getSettings() { return { shellPath: "D:/software/Git/bin/bash.exe" }; },
    getActiveTools() { return []; },
    getCommands() { return []; },
    sendMessage(message: any, options: any) { sent.push({ message, options }); },
  };
  const listeners: Array<(event: any) => void> = [];
  const pending: Array<() => void> = [];
  const session: any = {
    state: { messages: [] as any[] },
    prompts: [] as string[],
    usage: { tokens: 120, contextWindow: 1000, percent: 12 },
    extensionRunner: { emit: async () => {} },
    modelRuntime: { dispose: async () => {} },
    subscribe(listener: (event: any) => void) { listeners.push(listener); return () => listeners.splice(listeners.indexOf(listener), 1); },
    emit(event: any) { for (const listener of [...listeners]) listener(event); },
    prompt(text: string) { session.prompts.push(text); return new Promise<void>((resolve) => pending.push(resolve)); },
    abort: async () => {},
    dispose() {},
    getContextUsage() { return session.usage; },
    complete(text = "done") {
      session.state.messages.push({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });
      pending.shift()?.();
    },
  };
  mod.default(pi, {
    createRuntime: async () => ({ session, modelRuntime: session.modelRuntime, loader: {}, settingsManager: {}, model: { provider: "p", id: "m" }, thinking: "high", guards: {} }),
  });
  const ctx: any = {
    cwd: os.tmpdir(), hasUI: false, model: { provider: "p", id: "m" }, thinkingLevel: "high",
    sessionManager: { getSessionId: () => "twice-session" },
    ui: { setStatus() {}, notify() {} },
  };
  const fire = async (event: string, payload: Record<string, unknown> = {}) => {
    for (const handler of handlers.get(event) ?? []) await handler({ type: event, ...payload }, ctx);
  };
  const status = (input: Record<string, unknown>) => tools.get("agent_status").execute(`call-${input.agent_id}-p`, input, undefined, undefined, ctx);
  const finish = async (run: number) => {
    session.complete(`run ${run} done`);
    await waitFor(() => session.state.messages.length === run, 2000, `run ${run} finished`);
    await delay(20);
  };
  await fire("session_start", { reason: "startup" });

  // Two finished runs of one agent while the parent streams: both receipts are held and both are released.
  const spawned = await tools.get("agent_spawn").execute("call-sp", { role: "twice", prompt: "p", mode: "readonly", notify_on_exit: true }, undefined, undefined, ctx);
  const id = spawned.structuredContent.agent_id;
  await waitFor(() => session.prompts.length === 1, 2000, "first prompt");
  await fire("agent_start");
  await finish(1);
  assert.equal(sent.length, 0, "first receipt held");
  await tools.get("agent_send").execute("call-again", { agent_id: id, message: "again" }, undefined, undefined, ctx);
  await waitFor(() => session.prompts.length === 2, 2000, "second prompt");
  await finish(2);
  assert.equal(sent.length, 0, "second receipt held too");
  await fire("agent_end");
  await waitFor(() => sent.length === 2, 2000, "both receipts released");
  assert.deepEqual(sent.map((entry) => entry.message.details.run_token), [1, 2], "the first run's receipt was not overwritten by the second");
  assert.ok(sent.every((entry) => entry.message.details.agent_id === id));

  // Explicit mute: the breaker still trips, but never claims an auto-wake the parent turned off.
  const muted = await tools.get("agent_spawn").execute("call-muted", { role: "quiet", prompt: "p", mode: "readonly", notify_on_exit: false }, undefined, undefined, ctx);
  const mutedId = muted.structuredContent.agent_id;
  await waitFor(() => session.prompts.length === 3, 2000, "muted prompt");
  await waitFor(async () => (await status({ agent_id: mutedId })).structuredContent.status === "running", 2000, "muted running");
  await fire("input", { source: "interactive" });
  await status({ agent_id: mutedId });
  const warn = await status({ agent_id: mutedId });
  assert.match(warn.structuredContent.warning, /^\[mini-subagent:poll_warn\] agent_status .*no progress\. Repeated checks will be stopped\. Auto-wake is muted for this run \(notify_on_exit: false\)\. Do not tight-poll: call agent_send with notify_on_exit: true to re-arm auto-wake before waiting, or check again only after other work makes progress\.$/);
  assert.doesNotMatch(warn.structuredContent.warning, /Auto-wake is enabled/);
  assert.doesNotMatch(warn.structuredContent.warning, /end your turn/i, "never advise ending the turn without an armed wake-up");
  assert.equal(warn.structuredContent.notify_on_exit, false, "the breaker did not undo the explicit mute");
  assert.equal(warn.isError, undefined);
  const broken = await status({ agent_id: mutedId });
  assert.match(broken.structuredContent.warning, /^\[mini-subagent:poll_break\] .*no progress\. Circuit breaker stopped this check\. Auto-wake is muted/);
  assert.equal(broken.isError, true, "muted or not, the breaker stops the loop");
  assert.equal(broken.structuredContent.notify_on_exit, false);
  // Explicit re-arm: the next cycle promises the wake-up again and keeps the run armed.
  await tools.get("agent_send").execute("call-rearm", { agent_id: mutedId, notify_on_exit: true }, undefined, undefined, ctx);
  await fire("input", { source: "interactive" });
  await status({ agent_id: mutedId });
  const armed = await status({ agent_id: mutedId });
  assert.match(armed.structuredContent.warning, /Auto-wake is enabled\. End your turn when idle and wait for notification\. Do not sleep or poll again\.$/);
  assert.equal(armed.structuredContent.notify_on_exit, true);
  await fire("session_shutdown", { reason: "quit" });
});

test("index end-to-end: when queued run #2 also finishes during run #1's worktree await, agent_end emits only unconsumed #1 once and never duplicates #2", async () => {
  const mod = await loadExtensionModule("../index.ts");
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const sent: Array<{ message: any; options: any }> = [];
  const pi: any = {
    on(event: string, handler: any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(definition: any) { tools.set(definition.name, definition); },
    registerCommand() {},
    sendMessage(message: any, options: any) { sent.push({ message, options }); },
    getActiveTools: () => [],
    getAllTools: () => [],
    getSettings: () => ({}),
    getCommands: () => [],
    getThinkingLevel: () => "high",
  };
  const pending: Array<() => void> = [];
  const session: any = {
    state: { messages: [] as any[] },
    modelRuntime: { activeModel: { provider: "p", id: "m" }, activeThinkingLevel: "high", dispose() {} },
    prompts: [] as string[],
    subscribe() { return () => {}; },
    prompt(text: string) { session.prompts.push(text); return new Promise<void>((resolve) => pending.push(resolve)); },
    abort: async () => {},
    dispose() {},
    getContextUsage() { return { tokens: 100, contextWindow: 1000, percent: 10 }; },
    complete(text: string) {
      session.state.messages.push({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });
      pending.shift()?.();
    },
  };
  let inspectCalls = 0;
  let gate: Promise<void> | undefined;
  mod.default(pi, {
    createRuntime: async () => ({ session, modelRuntime: session.modelRuntime, loader: {}, settingsManager: {}, model: { provider: "p", id: "m" }, thinking: "high", guards: {} }),
    createWorktree: async () => ({ path: os.tmpdir(), repoRoot: os.tmpdir(), baseHead: "deadbeef", branch: null, relativeCwd: "" }),
    inspectWorktree: async (wtPath: string) => {
      inspectCalls++;
      if (gate) await gate;
      return { path: wtPath, head: "deadbeef", baseHead: "deadbeef", dirty: false, untracked: 0, modified: 0, staged: 0, newCommits: 0, locked: false, diffStat: "" };
    },
    cleanupWorktreeAuto: async () => ({ removed: true, retained: false, reason: "clean" }),
  });
  const ctx: any = {
    cwd: os.tmpdir(), hasUI: false, model: { provider: "p", id: "m" }, thinkingLevel: "high",
    sessionManager: { getSessionId: () => "e2e-overlap-session" },
    ui: { setStatus() {}, notify() {} },
  };
  const fire = async (event: string, payload: Record<string, unknown> = {}) => {
    for (const handler of handlers.get(event) ?? []) await handler({ type: event, ...payload }, ctx);
  };
  await fire("session_start", { reason: "startup" });

  // Spawn edit+worktree run #1 and queue run #2 while parent is streaming.
  const spawned = await tools.get("agent_spawn").execute("call-sp", {
    role: "coder", prompt: "run1", mode: "edit", isolation: "worktree", notify_on_exit: true,
  }, undefined, undefined, ctx);
  const id = spawned.structuredContent.agent_id;
  await waitFor(() => session.prompts.length === 1, 2000, "run 1 prompt");
  await waitFor(async () => (await tools.get("agent_status").execute("call-r", { agent_id: id }, undefined, undefined, ctx)).structuredContent.status === "running", 2000, "run 1 running");
  await tools.get("agent_send").execute("call-q", { agent_id: id, message: "run2", notify_on_exit: true }, undefined, undefined, ctx);

  // Parent enters streaming turn and waits on run #1 via agent_status(wait_ms).
  await fire("agent_start");
  let releaseGate!: () => void;
  gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const inspectsBefore = inspectCalls;
  const waiting = tools.get("agent_status").execute("call-wait", { agent_id: id, wait_ms: 2000 }, undefined, undefined, ctx);

  // Run #1 completes -> wakes wait_ms -> status() parks inside inspectWorktree while queued run #2 starts and ALSO completes.
  session.complete("run 1 done");
  await waitFor(() => inspectCalls > inspectsBefore, 2000, "status entered worktree inspect gate");
  await waitFor(() => session.prompts.length === 2, 2000, "queued run 2 started during worktree inspect");
  session.complete("run 2 done");
  await waitFor(() => session.state.messages.length === 2, 2000, "queued run 2 also finished during worktree inspect");
  await delay(20);
  assert.equal(sent.length, 0, "while parent streams, neither receipt fires early");

  // Release inspectWorktree: agent_status delivers completed #2 (consuming #2) and flushes deferred #1 into pendingReceipts.
  releaseGate();
  gate = undefined;
  const view = await waiting;
  assert.equal(view.structuredContent.status, "completed");
  assert.equal(view.structuredContent.result, "run 2 done", "agent_status delivered run #2");
  assert.equal(sent.length, 0, "still held until agent_end");

  // Parent finishes turn -> agent_end flushes pendingReceipts: ONLY unconsumed run #1 is sent once; #2 is filtered out.
  await fire("agent_end");
  await delay(20);
  assert.equal(sent.length, 1, "only the unconsumed run #1 triggers pi.sendMessage");
  assert.equal(sent[0].message.details.agent_id, id);
  assert.equal(sent[0].message.details.run_token, 1, "run #2 was already delivered and must not duplicate wake");

  await fire("session_shutdown", { reason: "quit" });
});
