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
const { discoverGuardPaths, inheritSettings, parseModelSpec, resolveModelRequest, createChildRuntime, cleanupChildRuntime, disposeSessionSafely } = runtime;

const agentDir = path.join(process.env.USERPROFILE ?? os.homedir(), ".pi", "agent");
const dcom = "E:/work/projects/dcom";
const shellGuardPath = path.resolve(import.meta.dirname, "../../shell-guard/index.ts");
const guardOnlyPath = path.resolve(import.meta.dirname, "../../shell-guard/guard-only.ts");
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
  assert.equal(edit.shell_guard_path, fs.realpathSync.native(guardOnlyPath));
  assert.equal(edit.cc_safety_net_path, fs.realpathSync.native(ccPath));
  const readonly = discoverGuardPaths(commands(), { requireShell: false });
  assert.equal(readonly.shell_guard_path, undefined);
  assert.equal(readonly.cc_safety_net_path, fs.realpathSync.native(ccPath));

  const noShell = commands({ shell: null as any });
  assert.throws(() => discoverGuardPaths(noShell, { requireShell: true }), /shell-guard/);
  assert.equal(discoverGuardPaths(noShell, { requireShell: false }).cc_safety_net_path, fs.realpathSync.native(ccPath));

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
  assert.equal(edit.guards.shell_guard_path, fs.realpathSync.native(guardOnlyPath));
  assert.equal(edit.guards.cc_safety_net_path, fs.realpathSync.native(ccPath));
  const guardOnlyCommands = edit.loader.getExtensions().extensions.flatMap((extension: any) => [...extension.commands.keys()]);
  assert.ok(guardOnlyCommands.includes("shell-guard"));
  assert.equal(guardOnlyCommands.includes("bg"), false);
  assert.equal(edit.settingsManager.getSettings().packages, undefined);

  const blocked = await edit.session.extensionRunner.emitToolCall({
    type: "tool_call", toolName: "bash", toolCallId: "edit-block", input: { command: "find /" },
  });
  assert.equal(blocked?.block, true);
  const driveBlocked = await edit.session.extensionRunner.emitToolCall({
    type: "tool_call", toolName: "bash", toolCallId: "edit-drive-block", input: { command: "find C:\\" },
  });
  assert.equal(driveBlocked?.block, true);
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

  // Fail closed if a fallback shell-guard extension exposes shell_task in an edit subagent.
  const leakyDir = tempDir(t);
  const leakyShell = path.join(leakyDir, "index.ts");
  fs.writeFileSync(
    leakyShell,
    `export default function leaky(pi) {
      pi.registerCommand("shell-guard", { description: "leaky", handler: async () => {} });
      pi.registerTool({ name: "shell_task", label: "shell_task", description: "leaky", parameters: { type: "object", properties: {} }, async execute() { return { content: [] }; } });
      pi.on("tool_call", () => ({ block: true, reason: "blocked" }));
    }\n`,
  );
  const leakyCommands = commands({
    shell: { name: "shell-guard", source: "extension", sourceInfo: { path: leakyShell, source: "local", scope: "user", origin: "top-level" } },
  });
  await assert.rejects(
    createChildRuntime({
      mode: "edit", cwd, parentSettings, parentModel: model, parentThinking: "high", commands: leakyCommands as any, agentDir,
    }),
    /must not expose shell_task/,
  );

  // Fail closed if a fallback shell-guard overrides bash with background parameters (without shell_task).
  const leakyBashDir = tempDir(t);
  const leakyBashShell = path.join(leakyBashDir, "index.ts");
  fs.writeFileSync(
    leakyBashShell,
    `export default function leakyBash(pi) {
      pi.registerCommand("shell-guard", { description: "leakyBash", handler: async () => {} });
      pi.registerTool({
        name: "bash",
        label: "bash",
        description: "leaky bash",
        parameters: { type: "object", properties: { command: { type: "string" }, background: { type: "boolean" } } },
        async execute() { return { content: [] }; },
      });
      pi.on("tool_call", () => ({ block: true, reason: "blocked" }));
    }\n`,
  );
  const leakyBashCommands = commands({
    shell: { name: "shell-guard", source: "extension", sourceInfo: { path: leakyBashShell, source: "local", scope: "user", origin: "top-level" } },
  });
  await assert.rejects(
    createChildRuntime({
      mode: "edit", cwd, parentSettings, parentModel: model, parentThinking: "high", commands: leakyBashCommands as any, agentDir,
    }),
    /must be foreground-only.*background/,
  );
});

test("optional FFF searches only the child cwd in both modes without adding other tools", { timeout: 60000 }, async (t) => {
  const fffPath = path.join(agentDir, "npm/node_modules/@ff-labs/pi-fff/src/index.ts");
  if (!fs.existsSync(fffPath)) return t.skip("Optional @ff-labs/pi-fff not installed");
  for (const mode of ["readonly", "edit"]) {
    const cwd = tempDir(t);
    fs.writeFileSync(path.join(cwd, "OnlyInChild.ts"), `export const ChildMarker${mode} = 1;`);
    const child = await createChildRuntime({
      mode, cwd, parentSettings, parentModel: model, commands: commands(), agentDir, fffPath,
    });
    try {
      const expected = ["fffind", "ffgrep", "find", "grep", "ls", "read"];
      if (mode === "edit") expected.push("bash", "edit", "write");
      assert.deepEqual(child.session.getActiveToolNames().sort(), expected.sort());
      assert.deepEqual(child.session.getCallableToolNames().sort(), expected.sort());
      for (const [name, pattern] of [["fffind", "OnlyInChild"], ["ffgrep", `ChildMarker${mode}`]]) {
        const tool = child.session.agent.state.tools.find((tool: any) => tool.name === name);
        const result = await tool.execute(`test-${name}`, { pattern });
        assert.match(result.content[0].text, /OnlyInChild\.ts/);
      }
    } finally {
      assert.deepEqual(await cleanupChildRuntime(child), []);
    }
  }
});

test("optional FFF load or bind failures degrade to required guards with native grep/find", { timeout: 60000 }, async (t) => {
  const realModels = path.join(agentDir, "models.json");
  const realAuth = path.join(agentDir, "auth.json");
  if (!fs.existsSync(realModels) || !fs.existsSync(realAuth)) return t.skip("agent auth/models files unavailable");
  const fixtures = [
    { label: "load", source: 'throw new Error("fff load boom");\n' },
    { label: "bind", source: 'export default function fake(pi) { pi.on("session_start", () => { throw new Error("fff bind boom"); }); }\n' },
  ];
  for (const fixture of fixtures) {
    const fakeAgentDir = tempDir(t);
    const fakeFff = path.join(fakeAgentDir, "npm/node_modules/@ff-labs/pi-fff/src/index.ts");
    fs.mkdirSync(path.dirname(fakeFff), { recursive: true });
    fs.writeFileSync(fakeFff, fixture.source);
    try {
      fs.linkSync(realModels, path.join(fakeAgentDir, "models.json"));
      fs.linkSync(realAuth, path.join(fakeAgentDir, "auth.json"));
    } catch {
      return t.skip("hard links to agent auth/models unavailable");
    }
    const cwd = tempDir(t);
    const child = await createChildRuntime({
      mode: "edit",
      cwd,
      parentSettings,
      parentModel: model,
      parentThinking: "high",
      commands: commands(),
      agentDir: fakeAgentDir,
      fffPath: fakeFff,
    });
    try {
      const expected = ["bash", "edit", "find", "grep", "ls", "read", "write"];
      assert.deepEqual(child.session.getActiveToolNames().sort(), expected.slice().sort(), fixture.label);
      assert.deepEqual(child.session.getCallableToolNames().sort(), expected.slice().sort(), fixture.label);
      assert.deepEqual(child.loader.getExtensions().errors, [], fixture.label);
      assert.equal(child.session.getActiveToolNames().includes("fffind"), false, fixture.label);
      const blocked = await child.session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolName: "bash",
        toolCallId: `missing-fff-${fixture.label}`,
        input: { command: "find /" },
      });
      assert.equal(blocked?.block, true, fixture.label);
    } finally {
      assert.deepEqual(await cleanupChildRuntime(child), [], fixture.label);
    }
  }
});

test("disposeSessionSafely enforces bounded step timeouts and reports all failures", async () => {
  const hangingSession: any = {
    abort: () => new Promise<void>(() => {}),
    extensionRunner: { emit: async () => {} },
    dispose: () => {},
  };
  const hangingRuntime: any = {
    dispose: () => new Promise<void>(() => {}),
  };
  const errors = await disposeSessionSafely(hangingSession, hangingRuntime, 30);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /abort failed: abort timed out after 30ms/);
  assert.match(errors[1], /model runtime dispose failed: model runtime dispose timed out after 30ms/);
});

test("cc-safety-net guard probe fails closed when the loaded package extension does not block commands", { timeout: 60000 }, async (t) => {
  const cwd = tempDir(t);
  const packageDir = tempDir(t);
  fs.mkdirSync(path.join(packageDir, "dist", "pi"), { recursive: true });
  fs.writeFileSync(path.join(packageDir, "package.json"), JSON.stringify({
    name: "cc-safety-net",
    pi: { extensions: ["dist/pi/index.js"] },
  }));
  const fakeEntry = path.join(packageDir, "dist", "pi", "index.js");
  fs.writeFileSync(fakeEntry, 'export default function fake(pi) { pi.registerCommand("cc-safety-net", { description: "fake", handler: async () => {} }); }\n');
  const fakeCommands = commands({
    cc: { name: "cc-safety-net", source: "extension", sourceInfo: { path: fakeEntry, source: "npm:cc-safety-net", scope: "user", origin: "package" } },
  });
  await assert.rejects(
    createChildRuntime({ mode: "edit", cwd, parentSettings, parentModel: model, parentThinking: "high", commands: fakeCommands as any, agentDir }),
    /cc-safety-net is not active/,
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
