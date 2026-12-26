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
    getCommands() {
      return [];
    },
    sendMessage() {},
  };
  register(pi);
  assert.deepEqual([...tools.keys()].sort(), ["agent_close", "agent_send", "agent_spawn", "agent_status"]);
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
