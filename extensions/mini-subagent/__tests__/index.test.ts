import assert from "node:assert/strict";
import os from "node:os";
import { test } from "node:test";
import { loadExtensionModule } from "./test-utils.ts";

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
  for (const toolName of ["agent_spawn", "agent_status"]) {
    const description = tools.get(toolName).description;
    assert.match(description, /notify_on_exit \(default true\)/i, toolName);
    assert.match(description, /auto-wake/i, toolName);
    assert.match(description, /wakes the parent/i, toolName);
    assert.match(description, /end your turn directly/i, toolName);
    assert.match(description, /bash sleep/i, toolName);
    assert.match(description, /loop agent_status\(wait_ms\) polling/i, toolName);
    assert.match(description, /readonly agents/i, toolName);
    assert.match(description, /never occupy edit\+none\/edit\+worktree write slots/i, toolName);
    assert.match(description, /global max 4 active/i, toolName);
  }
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

  const list = await tools.get("agent_status").execute("call-1", {}, undefined, undefined, ctx);
  assert.deepEqual(list.structuredContent, { agents: [] });
  await commands.get("agents").handler("list", ctx);
  assert.equal(notifications.at(-1)?.text, "No subagents");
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
    tools.get("agent_spawn").execute("call-3", { role: "x", prompt: "x", max_turns: 51 }, undefined, undefined, ctx),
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
