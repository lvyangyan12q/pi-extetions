import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

function piSdk() {
  try {
    return import.meta.resolve("@earendil-works/pi-coding-agent");
  } catch {
    const global = process.env.APPDATA && join(process.env.APPDATA, "npm/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
    if (global && existsSync(global)) return pathToFileURL(global).href;
  }
}

const sdk = piSdk();
test("Pi loads bash and shell_task, supports pipe interaction, and stops the process tree on reload", {
  skip: sdk ? false : "Pi SDK unavailable", timeout: 30000,
}, async (t) => {
  const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import(sdk!);
  const cwd = join(import.meta.dirname, "..");
  const agentDir = mkdtempSync(join(tmpdir(), "pi-shell-test-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const settings = join(homedir(), ".pi/agent/settings.json");
  const shellPath = existsSync(settings) ? JSON.parse(readFileSync(settings, "utf8")).shellPath : undefined;
  const settingsManager = SettingsManager.inMemory({ shellPath, extensions: [join(cwd, "index.ts")] });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  await session.bindExtensions({});
  const call = async (name: string, input: Record<string, unknown>) => {
    const tool = session.agent.state.tools.find((entry: { name: string }) => entry.name === name);
    assert.ok(tool, `Tool not active: ${name}`);
    const gate = await session.extensionRunner.emitToolCall({ type: "tool_call", toolName: name, toolCallId: "test", input });
    assert.ok(!gate?.block, gate?.reason);
    return (await tool.execute("test", input)).structuredContent;
  };

  const sync = await call("bash", { command: "printf sync; exit 7" });
  assert.equal(sync.exit_code, 7);
  assert.equal(sync.output, "sync");
  assert.equal(sync.task_id, undefined);
  const job = await call("bash", { command: 'read -r line; echo "$line"; cat', background: true, interactive: true });
  assert.equal(job.status, "running");
  assert.equal(job.exit_code, null);
  await call("shell_task", { task_id: job.task_id, action: "stdin", data: "你好\nworld\n", eof: true });
  const done = await call("shell_task", { task_id: job.task_id, action: "wait" });
  assert.equal(done.exit_code, 0);
  assert.equal(done.output, "你好\nworld\n");

  const tree = await call("bash", {
    command: `node -e 'console.log(process.pid); setTimeout(() => {}, 15000)'; echo finished`, yield_time_ms: 500,
  });
  let output = tree.output;
  for (let n = 0; !output && n < 10; n++) {
    output = (await call("shell_task", { task_id: tree.task_id, action: "wait", wait_ms: 200 })).output;
  }
  assert.match(output, /^\d+\s*$/);
  const childPid = Number(output);
  process.kill(childPid, 0);
  await session.reload();
  assert.throws(() => process.kill(childPid, 0));
  assert.equal(existsSync(tree.log_path), false);
  assert.deepEqual((await call("shell_task", { action: "list" })).tasks, []);
});
