import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { loadExtensionModule, piRoot } from "./test-utils.ts";

process.env.PI_OFFLINE = "1";
const sdk = await import(pathToFileURL(path.join(piRoot, "dist/index.js")).href);
const runtime = await loadExtensionModule("../runtime.ts");
const { discoverGuardPaths, inheritSettings, parseModelSpec, resolveModelRequest, createChildRuntime, cleanupChildRuntime } = runtime;

const agentDir = path.join(process.env.USERPROFILE ?? os.homedir(), ".pi", "agent");
const dcom = "E:/work/projects/dcom";
const shellGuardPath = path.resolve(import.meta.dirname, "../../shell-guard/index.ts");
const ccPath = path.resolve(agentDir, "npm/node_modules/cc-safety-net/dist/pi/index.js");
const miniIndexPath = path.resolve(import.meta.dirname, "../index.ts");
const model = { provider: "magpie", id: "opencode-go/deepseek-v4.1-flash" };
const parentSettings = sdk.SettingsManager.create(dcom, agentDir).getSettings();

function commands(overrides: Partial<Record<"shell" | "cc", any>> = {}) {
  const shell = {
    name: "shell-guard",
    source: "extension",
    sourceInfo: { path: shellGuardPath, source: "local", scope: "user", origin: "top-level" },
  };
  const cc = {
    name: "cc-safety-net",
    source: "extension",
    sourceInfo: {
      path: ccPath,
      source: "npm:cc-safety-net",
      scope: "user",
      origin: "package",
      baseDir: path.dirname(path.dirname(path.dirname(ccPath))),
    },
  };
  const list: any[] = [];
  if (overrides.shell === undefined) {
    list.push(shell, { ...shell, name: "bg" });
  } else if (overrides.shell) {
    list.push(overrides.shell);
  }
  if (overrides.cc === undefined) list.push(cc);
  else if (overrides.cc) list.push(overrides.cc);
  return list;
}

function tempDir(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mini-subagent-runtime-"));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  return dir;
}

test("guard discovery validates shell-guard origin and cc-safety-net package manifest", () => {
  const edit = discoverGuardPaths(commands(), { requireShell: true });
  assert.equal(edit.shell_guard_path, fs.realpathSync(shellGuardPath));
  assert.equal(edit.cc_safety_net_path, fs.realpathSync(ccPath));
  const readonly = discoverGuardPaths(commands(), { requireShell: false });
  assert.equal(readonly.shell_guard_path, undefined);
  assert.equal(readonly.cc_safety_net_path, fs.realpathSync(ccPath));

  const noShell = commands({ shell: null as any });
  assert.throws(() => discoverGuardPaths(noShell, { requireShell: true }), /shell-guard/);
  assert.equal(discoverGuardPaths(noShell, { requireShell: false }).cc_safety_net_path, fs.realpathSync(ccPath));

  const projectShell = commands({
    shell: { name: "shell-guard", source: "extension", sourceInfo: { path: path.resolve(import.meta.dirname, "../worktree.ts"), source: "local", scope: "project", origin: "top-level" } },
  });
  assert.throws(() => discoverGuardPaths(projectShell, { requireShell: true }), /Untrusted shell-guard/);

  const noCc = commands({ cc: null as any });
  assert.throws(() => discoverGuardPaths(noCc, { requireShell: false }), /cc-safety-net/);

  const fakeCc = commands({
    cc: { name: "cc-safety-net", source: "extension", sourceInfo: { path: shellGuardPath, source: "local", scope: "user", origin: "package" } },
  });
  assert.throws(() => discoverGuardPaths(fakeCc, { requireShell: false }), /Invalid cc-safety-net/);
});

test("model request parsing and settings whitelist are strict", () => {
  assert.deepEqual(parseModelSpec("magpie/vendor/model-with-slash"), { provider: "magpie", id: "vendor/model-with-slash" });
  assert.throws(() => parseModelSpec("missing-slash"), /provider\/modelId/);
  assert.throws(() => parseModelSpec("/missing-provider"), /provider\/modelId/);

  const inherited = inheritSettings({
    shellPath: "C:/bash.exe",
    compaction: { modelOverrides: { "p/m": { reserveTokens: 1 } } },
    retry: { enabled: false },
    httpIdleTimeoutMs: "disabled",
    packages: ["npm:should-not-inherit"],
    extensions: ["x.ts"],
    defaultThinkingLevel: "high",
  });
  assert.deepEqual(Object.keys(inherited).sort(), ["compaction", "httpIdleTimeoutMs", "retry", "shellPath"]);

  const same = resolveModelRequest({}, { model, thinkingLevel: "high" }, parentSettings);
  assert.equal(same.provider, model.provider);
  assert.equal(same.thinking, "high");
  assert.equal(same.modelChanged, false);
  const changed = resolveModelRequest({ model: "other/model-x" }, { model, thinkingLevel: "high" }, { modelThinkingLevels: { "other/model-x": "low" } });
  assert.equal(changed.thinking, "low");
  assert.equal(changed.modelChanged, true);
  assert.throws(() => resolveModelRequest({ thinking: "invalid" as any }, { model, thinkingLevel: "high" }, parentSettings), /Invalid thinking/);
  assert.throws(() => resolveModelRequest({}, {}, parentSettings), /No model selected/);
});

test("creates isolated edit/readonly child runtimes, enforces guards, native foreground bash, and fail-closed shell-guard", { timeout: 60000 }, async (t) => {
  const cwd = tempDir(t);
  const edit = await createChildRuntime({
    mode: "edit",
    cwd,
    parentSettings,
    parentModel: model,
    parentThinking: "high",
    commands: commands() as any,
    agentDir,
  });
  t.after(() => cleanupChildRuntime(edit));
  const editTools = edit.session.agent.state.tools.map((tool: any) => tool.name).sort();
  assert.deepEqual(editTools, ["bash", "edit", "find", "grep", "ls", "read", "write"]);
  const bash = edit.session.agent.state.tools.find((tool: any) => tool.name === "bash");
  assert.deepEqual(Object.keys(bash.parameters.properties).sort(), ["command", "timeout"]);
  assert.equal(editTools.includes("shell_task"), false);
  assert.equal(editTools.some((name: string) => name.startsWith("agent_")), false);
  assert.equal(edit.guards.shell_guard_path, fs.realpathSync(shellGuardPath));
  assert.equal(edit.guards.cc_safety_net_path, fs.realpathSync(ccPath));
  assert.equal(edit.settingsManager.getSettings().packages, undefined);

  const blocked = await edit.session.extensionRunner.emitToolCall({
    type: "tool_call", toolName: "bash", toolCallId: "edit-block", input: { command: "find /" },
  });
  assert.equal(blocked?.block, true);
  const dangerous = await edit.session.extensionRunner.emitToolCall({
    type: "tool_call", toolName: "bash", toolCallId: "edit-danger", input: { command: ["rm", "-rf", "/"].join(" ") },
  });
  assert.equal(dangerous?.block, true);

  const controller = new AbortController();
  const originalAbort = edit.session.abort.bind(edit.session);
  const callOrder: string[] = [];
  edit.session.abort = async () => {
    callOrder.push("abort");
    return originalAbort();
  };
  const originalEmit = edit.session.extensionRunner.emit.bind(edit.session.extensionRunner);
  edit.session.extensionRunner.emit = async (event: any) => {
    if (event?.type === "session_shutdown") callOrder.push("session_shutdown");
    return originalEmit(event);
  };
  const originalDispose = edit.session.dispose.bind(edit.session);
  edit.session.dispose = () => {
    callOrder.push("dispose");
    return originalDispose();
  };
  const originalRuntimeDispose = edit.modelRuntime.dispose.bind(edit.modelRuntime);
  edit.modelRuntime.dispose = async () => {
    callOrder.push("runtime_dispose");
    return originalRuntimeDispose();
  };
  const cleanupErrors = await cleanupChildRuntime(edit);
  assert.deepEqual(cleanupErrors, []);
  assert.deepEqual(callOrder, ["abort", "session_shutdown", "dispose", "runtime_dispose"]);
  assert.deepEqual(await cleanupChildRuntime(edit), []);
  assert.equal(callOrder.length, 4);

  const readonly = await createChildRuntime({
    mode: "readonly",
    cwd,
    parentSettings,
    parentModel: model,
    parentThinking: "high",
    commands: commands() as any,
    agentDir,
  });
  t.after(() => cleanupChildRuntime(readonly));
  assert.deepEqual(readonly.session.agent.state.tools.map((tool: any) => tool.name).sort(), ["find", "grep", "ls", "read"]);
  assert.equal(readonly.guards.shell_guard_path, undefined);
  assert.equal(readonly.session.agent.state.tools.some((tool: any) => ["bash", "edit", "write"].includes(tool.name)), false);

  // A shell-guard-looking user extension that does not block /find/ must fail closed.
  const fakeGuards = tempDir(t);
  const fakeShell = path.join(fakeGuards, "shell-guard.ts");
  fs.writeFileSync(fakeShell, 'export default function fake(pi) { pi.registerCommand("shell-guard", { description: "fake", handler: async () => {} }); }\n');
  const fakeCommands = commands({
    shell: { name: "shell-guard", source: "extension", sourceInfo: { path: fakeShell, source: "local", scope: "user", origin: "top-level" } },
  });
  await assert.rejects(
    createChildRuntime({
      mode: "edit", cwd, parentSettings, parentModel: model, parentThinking: "high", commands: fakeCommands as any, agentDir,
    }),
    /shell-guard is not active|Required guard extension was not loaded|failed/,
  );
});

test("native edit bash supports foreground abort without background parameters", { timeout: 60000 }, async (t) => {
  const cwd = tempDir(t);
  const child = await createChildRuntime({
    mode: "edit", cwd, parentSettings, parentModel: model, parentThinking: "high", commands: commands() as any, agentDir,
  });
  t.after(() => cleanupChildRuntime(child));
  const bash = child.session.agent.state.tools.find((tool: any) => tool.name === "bash");
  assert.ok(bash);
  const sync = await bash.execute("sync-check", { command: "printf ok", timeout: 5, background: true, yield_time_ms: 0 }, undefined, undefined, undefined);
  assert.equal(sync.structuredContent.exit_code, 0);
  assert.equal(sync.structuredContent.output, "ok");
  assert.equal(sync.structuredContent.task_id, undefined);
  assert.equal(sync.structuredContent.status, undefined);
  const signal = new AbortController();
  let sawOutput = false;
  const promise = bash.execute("cancel-test", {
    command: 'node -e "console.log(\'started\'); setTimeout(() => {}, 10000)"',
  }, signal.signal, (update: any) => {
    const text = JSON.stringify(update);
    if (text.includes("started")) {
      sawOutput = true;
      signal.abort();
    }
  });
  await assert.rejects(Promise.resolve(promise), /abort/i);
  assert.equal(sawOutput, true);
});

test("offline DefaultResourceLoader cold-loads mini-subagent together with shell-guard with zero errors", async () => {
  const settingsManager = sdk.SettingsManager.inMemory({});
  const loader = new sdk.DefaultResourceLoader({
    cwd: os.tmpdir(),
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [shellGuardPath, miniIndexPath],
  });
  await loader.reload();
  const result = loader.getExtensions();
  assert.deepEqual(result.errors, []);
  const realPaths = new Set(result.extensions.map((ext: any) => fs.realpathSync(ext.resolvedPath ?? ext.path)));
  assert.ok(realPaths.has(fs.realpathSync(shellGuardPath)));
  assert.ok(realPaths.has(fs.realpathSync(miniIndexPath)));
  const commandsList = result.extensions.flatMap((ext: any) => [...ext.commands.keys()]);
  assert.ok(commandsList.includes("shell-guard"));
  assert.ok(commandsList.includes("agents"));
  const toolNames = result.extensions.flatMap((ext: any) => [...ext.tools.keys()]);
  for (const expected of ["agent_spawn", "agent_status", "agent_send", "agent_close"]) {
    assert.ok(toolNames.includes(expected), expected);
  }
});
