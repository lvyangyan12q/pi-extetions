import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, loadConfig, MAX_CONFIG_MAX_SECONDS, mergeConfig } from "../config.ts";
import { extractErrorSignature } from "../../_shared/core/retry-guard.ts";
import { enhanceTruncatedShellOutput } from "../head-tail.ts";
import { windowsDescendants } from "../shell-tasks.ts";
import * as guardOnly from "../guard-only.ts";
import { registerShellGuard } from "../index.ts";
import { inspectShellCommand, isBroadRootPath, resolveDefaultTimeout } from "../scope-guard.ts";

const piRoot = join(process.env.APPDATA ?? "", "npm/node_modules/@earendil-works/pi-coding-agent");
const { createJiti } = await import(pathToFileURL(join(piRoot, "node_modules/jiti/lib/jiti.mjs")).href);
const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-coding-agent": join(piRoot, "dist/index.js"),
    typebox: join(piRoot, "node_modules/typebox/build/index.mjs"),
  },
});
const { isBareInteractiveShell } = await jiti.import(join(import.meta.dirname, "../background.ts")) as typeof import("../background.ts");
const indexModule = await jiti.import(join(import.meta.dirname, "../index.ts")) as { default: (pi: ExtensionAPI) => Promise<void> };

function harness(register: (pi: ExtensionAPI) => void, configOverride = mergeConfig(undefined)) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi = {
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
  } as unknown as ExtensionAPI;
  if (register === (registerShellGuard as any)) registerShellGuard(pi, configOverride);
  else register(pi);
  return { handlers, tools, commands };
}

test("guard-only default entry registers only pure guard hooks and /shell-guard", async () => {
  const pure = harness(guardOnly.default as any);
  assert.deepEqual([...pure.tools.keys()], []);
  assert.deepEqual([...pure.commands.keys()], ["shell-guard"]);
  const sections: Record<string, string> = {};
  for (const handler of pure.handlers.get("before_agent_start") ?? []) {
    await handler({ systemPrompt: "", systemPromptOptions: { sections } }, {});
  }
  const policy = sections.shell_guard_policy;
  assert.ok(policy);
  assert.doesNotMatch(policy, /background: true/);
  assert.doesNotMatch(policy, /shell_task/);
  assert.doesNotMatch(policy, /notify_on_exit/);

  const input: Record<string, unknown> = { command: "git status" };
  for (const handler of pure.handlers.get("tool_call") ?? []) {
    await handler({ type: "tool_call", toolName: "bash", toolCallId: "1", input }, { cwd: "E:\\work\\projects\\dcom", hasUI: false });
  }
  assert.equal(input.timeout, 60);
  const denied = await pure.handlers.get("tool_call")![0]({ type: "tool_call", toolName: "bash", toolCallId: "2", input: { command: "find /" } }, { cwd: "E:\\work", hasUI: false });
  assert.equal(denied?.block, true);
  const sleep = await pure.handlers.get("tool_call")![0]({ type: "tool_call", toolName: "bash", toolCallId: "3", input: { command: "sleep 240" } }, {});
  assert.match(sleep.reason, /\[shell-guard:sync-sleep\]/);
  assert.doesNotMatch(sleep.reason, /shell_task|background|notify_on_exit|自动唤醒/);

  // /shell-guard command must safely no-op when hasUI is false.
  let notifyCalls = 0;
  await pure.commands.get("shell-guard").handler("status", {
    hasUI: false,
    ui: { notify() { notifyCalls++; } },
  });
  assert.equal(notifyCalls, 0);

  const interactive = harness(registerShellGuard as any);
  assert.deepEqual([...interactive.tools.keys()], []);
  const indexTools = new Map<string, any>();
  const indexCommands = new Map<string, any>();
  const indexHandlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const indexPi = {
    getActiveTools: () => [...indexTools.keys()],
    on(event: string, handler: any) {
      const list = indexHandlers.get(event) ?? [];
      list.push(handler);
      indexHandlers.set(event, list);
      return () => {};
    },
    registerTool(tool: any) {
      indexTools.set(tool.name, tool);
    },
    registerCommand(name: string, definition: any) {
      indexCommands.set(name, definition);
    },
  } as unknown as ExtensionAPI;
  await indexModule.default(indexPi);
  assert.deepEqual([...indexTools.keys()].sort(), ["bash", "powershell", "shell_task"]);
  assert.deepEqual([...indexCommands.keys()].sort(), ["bg", "shell-guard"]);
  const indexSections: Record<string, string> = {};
  for (const handler of indexHandlers.get("before_agent_start") ?? []) {
    await handler({ systemPrompt: "", systemPromptOptions: { sections: indexSections } }, {});
  }
  assert.match(indexSections.shell_guard_policy, /background: true/);
  assert.match(indexSections.shell_guard_policy, /shell_task/);
});

test("isBareInteractiveShell blocks every segment, cmd /k, PowerShell NoExit, nice values, +o/+O, and env -S", () => {
  const blocked = [
    "bash",
    "true && bash",
    "cd . ; sh",
    "cmd /k",
    "cmd /k echo hi",
    "cmd /d /k",
    "powershell -NoExit -Command \"\"",
    "pwsh -NoExit -Command \"Get-ChildItem\"",
    "nice -n 10 bash",
    'nice "-n" 10 bash',
    "nice -10 sh",
    "env -u FOO bash",
    "env -C /tmp bash",
    'env -S "bash"',
    'env -S"bash"',
    'env --split-string="FOO=1 sh"',
    "exec bash",
    "bash +o vi",
    "bash -O extglob",
    "bash +iO extglob",
    "bash +eo pipefail",
    "FOO=1 bash",
  ];
  for (const command of blocked) assert.equal(isBareInteractiveShell(command), true, command);
  const allowed = [
    "bash -c 'echo hi'",
    "bash script.sh",
    "echo bash",
    "true && echo bash",
    "cmd /c echo hi",
    "cmd /c xcopy src dst /k",
    "powershell -NoProfile -Command 'Get-ChildItem'",
    "pwsh -NoExit:$false -Command 'echo hi'",
    "pwsh -File deploy.ps1 -NoExit",
    "nice -n 10 echo hi",
    "env -C /tmp echo hi",
    'env -S "echo bash"',
  ];
  for (const command of allowed) assert.equal(isBareInteractiveShell(command), false, command);
});

test("scope-guard uses the final depth, handles comments/escapes, sticky params, wrappers, grouping, redirections, and root variants", () => {
  for (const command of [
    "find / -maxdepth 1 -maxdepth 999 -name foo",
    "find C:\\ -maxdepth 2 -maxdepth 99",
    "tree -L 1 -L 999 /",
    "tree -L999 /",
  ]) {
    assert.equal(inspectShellCommand("bash", command, DEFAULT_CONFIG).action, "block", command);
  }
  assert.equal(inspectShellCommand("bash", "find / -maxdepth 999 -maxdepth 1", DEFAULT_CONFIG).action, "allow");
  assert.equal(inspectShellCommand("bash", "tree -L 999 -L 2 /", DEFAULT_CONFIG).action, "allow");
  // Escaped parentheses and `{}` placeholders in POSIX find must not split `-maxdepth` off into a separate segment.
  assert.equal(
    inspectShellCommand("bash", "find / \\( -name '*.jar' -o -name '*.xml' \\) -maxdepth 2", DEFAULT_CONFIG).action,
    "allow",
  );
  assert.equal(
    inspectShellCommand("bash", "find / -exec stat {} + -maxdepth 1", DEFAULT_CONFIG).action,
    "allow",
  );
  // Brace expansions and `&>` / `<&` redirections must not split into stray segments.
  assert.equal(inspectShellCommand("bash", 'find {src,lib} -name "*.ts"', DEFAULT_CONFIG, "C:\\").action, "allow");
  assert.deepEqual(resolveDefaultTimeout("bash", "rg foo {src,lib}", DEFAULT_CONFIG), {
    timeoutSeconds: 30,
    category: "search",
  });
  assert.deepEqual(resolveDefaultTimeout("bash", "rg foo src &> out.log", DEFAULT_CONFIG), {
    timeoutSeconds: 30,
    category: "search",
  });
  assert.deepEqual(resolveDefaultTimeout("bash", "grep -rn foo src <&0", DEFAULT_CONFIG), {
    timeoutSeconds: 30,
    category: "search",
  });

  assert.equal(inspectShellCommand("bash", "cat \\<<EOF\nfind / -name foo\nEOF", DEFAULT_CONFIG).action, "block");
  assert.equal(inspectShellCommand("powershell", "# @\"\nGet-ChildItem C:\\ -Recurse", DEFAULT_CONFIG).action, "block");
  assert.equal(inspectShellCommand("powershell", "Write-Output ok # @\"\nGet-ChildItem C:\\ -Recurse", DEFAULT_CONFIG).action, "block");
  assert.equal(inspectShellCommand("powershell", "Write-Output ok # @'\nGet-ChildItem C:\\ -Recurse", DEFAULT_CONFIG).action, "block");
  assert.equal(inspectShellCommand("powershell", "Write-Output (1)# @\"\nGet-ChildItem C:\\ -Recurse", DEFAULT_CONFIG).action, "block");
  assert.equal(inspectShellCommand("powershell", "& {Write-Output ok}# @\"\nGet-ChildItem D:\\ -Recurse", DEFAULT_CONFIG).action, "block");
  for (const psScriptBlock of [
    "& {Get-ChildItem C:\\ -Recurse}",
    "& {gci -Recurse C:\\}",
    "1 | ForEach-Object {gci -Recurse C:\\}",
    "&{gci -Recurse C:\\}",
    "gci -Recurse ${HOME}",
    "gci -Recurse ${env:USERPROFILE}",
    "gci -Recurse ${env:USERPROFILE}\\*",
  ]) {
    assert.equal(inspectShellCommand("powershell", psScriptBlock, DEFAULT_CONFIG, "E:\\work\\projects\\dcom").action, "block", psScriptBlock);
  }
  // Backslash-separated home anchors must still resolve as broad roots when initialCwd is set.
  for (const backslashHome of [
    "Get-ChildItem -Recurse $env:USERPROFILE\\",
    "Get-ChildItem -Recurse ~\\*",
    "Get-ChildItem -Recurse ~\\..",
    "Get-ChildItem -Recurse $HOME\\",
    "Get-ChildItem -Recurse ${HOME}\\",
  ]) {
    assert.equal(inspectShellCommand("powershell", backslashHome, DEFAULT_CONFIG, "E:\\work\\projects\\dcom").action, "block", backslashHome);
  }
  assert.equal(inspectShellCommand("powershell", "gci -Recurse:$true C:\\", DEFAULT_CONFIG).action, "block");
  assert.equal(inspectShellCommand("powershell", "gci -Path:C:\\ -Recurse:$true", DEFAULT_CONFIG).action, "block");
  assert.equal(inspectShellCommand("powershell", "gci -Path:src -Recurse:$true", DEFAULT_CONFIG).action, "allow");
  assert.equal(inspectShellCommand("powershell", "gci -Path:C:\\ -Recurse:$false", DEFAULT_CONFIG).action, "allow");

  for (const command of [
    "true & find /",
    "(find / -name foo)",
    "{ find /; }",
    "(echo $(find / -name foo))",
    "readonly = 1; exec find /",
    "env -u HOME -C /tmp find /",
    'env -S "find /"',
    'env -S"find /"',
    'env --split-string="find / -name foo"',
    "nice -n 10 find /",
    'nice "-n" 10 find /',
    'nice "-10" find /',
    "nice -5 find /",
    "grep -rn -- -ePATTERN /",
    "grep -r -ePATTERN /",
    "rg -ePATTERN /",
    "rg -iePATTERN /",
    "ls -R --color /",
  ]) {
    assert.equal(inspectShellCommand("bash", command, DEFAULT_CONFIG).action, "block", command);
  }
  assert.equal(inspectShellCommand("bash", "tree -I node_modules -P '*.js' -L 999 /", DEFAULT_CONFIG).action, "block");
  assert.equal(inspectShellCommand("bash", "ls -I node_modules -R /", DEFAULT_CONFIG).action, "block");
  assert.equal(inspectShellCommand("bash", "grep -rn -ePATTERN src/", DEFAULT_CONFIG).action, "allow");
  assert.equal(inspectShellCommand("bash", "rg -ePATTERN src/", DEFAULT_CONFIG).action, "allow");

  const roots = [
    "/*",
    "C:\\*",
    "/c/*",
    "~/*",
    "~/..",
    "\\\\?\\C:\\",
    "\\\\.\\C:\\",
  ];
  for (const root of roots) {
    assert.equal(isBroadRootPath(root, "E:\\work\\projects\\dcom", []), true, root);
  }
  assert.equal(isBroadRootPath("E:\\work\\projects\\dcom\\src", "E:\\work\\projects\\dcom", []), false);
});

test("tool_call timeout treats non-positive, NaN, and Infinity as omitted", async () => {
  const h = harness(guardOnly.default as any);
  const handlers = h.handlers.get("tool_call") ?? [];
  for (const timeout of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const input: Record<string, unknown> = { command: "git status", timeout };
    for (const handler of handlers) await handler({ type: "tool_call", toolName: "bash", toolCallId: "t", input }, { cwd: "E:\\work\\projects\\dcom", hasUI: false });
    assert.equal(input.timeout, 60, String(timeout));
  }
  const bgInput: Record<string, unknown> = { command: "node server.js", background: true, timeout: 0 };
  for (const handler of handlers) await handler({ type: "tool_call", toolName: "bash", toolCallId: "t2", input: bgInput }, { cwd: "E:\\work\\projects\\dcom", hasUI: false });
  assert.equal(bgInput.timeout, 600);
});

test("config clamps maxSeconds, caches patterns, and warns on corrupt JSON", () => {
  const clamped = mergeConfig({ timeouts: { maxSeconds: 9999999 } });
  assert.equal(clamped.timeouts.maxSeconds, MAX_CONFIG_MAX_SECONDS);
  assert.ok(clamped.timeouts.maxSeconds <= 86400);
  assert.equal(mergeConfig({ timeouts: { maxSeconds: 120 } }).timeouts.maxSeconds, 120);

  const dir = mkdtempSync(join(tmpdir(), "shell-guard-config-"));
  const file = join(dir, "broken.json");
  writeFileSync(file, "{not valid json");
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    const loaded = loadConfig(file);
    assert.equal(loaded.timeouts.defaultSeconds, DEFAULT_CONFIG.timeouts.defaultSeconds);
    const loadedFromDir = loadConfig(dir);
    assert.equal(loadedFromDir.timeouts.defaultSeconds, DEFAULT_CONFIG.timeouts.defaultSeconds);
  } finally {
    console.warn = originalWarn;
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(warnings.some((line) => /invalid JSON/i.test(line) && line.includes(file)));
  assert.ok(warnings.some((line) => /failed to read config/i.test(line) && line.includes(dir)));
});

test("scope-guard source files stay plugin-agnostic and guard-only is present in source checks", () => {
  const sourceDir = join(import.meta.dirname, "..");
  for (const file of ["guard-only.ts", "index.ts", "scope-guard.ts", "background.ts", "shell-tasks.ts", "config.ts"]) {
    const source = readFileSync(join(sourceDir, file), "utf8");
    if (file !== "guard-only.ts") assert.ok(!source.includes("ffgrep"), `${file}: search preferences belong in the prompt hook`);
    for (const forbidden of ["pi-lens", "ctx_execute", "ctx_batch", "ctx_search", "cc-safety-net"]) {
      assert.ok(!source.includes(forbidden), `${file}: stale reference ${forbidden}`);
    }
  }
});

test("Windows cleanup rejects a reused root PID and impossible creation order", () => {
  const entry = (pid: number, parent: number, ms: number) => ({
    pid, parent, born: String((BigInt(ms) + 11644473600000n) * 10000n),
  });
  const rows = [entry(100001, 100000, 12), entry(100002, 100001, 11), entry(100003, 100000, 21)];
  assert.deepEqual(windowsDescendants(rows, 100000, 10, 20), [rows[0]]);
  assert.deepEqual(windowsDescendants([...rows, entry(100000, 1, 25)], 100000, 10, 20), []);
});

test("only immediate managed execution exempts long sleep from the foreground guard", async () => {
  const run = async (register: any, yield_time_ms: number) => {
    const [call] = harness(register).handlers.get("tool_call")!;
    return call({ toolName: "bash", toolCallId: "sleep-test", input: { command: "sleep 60", background: true, yield_time_ms } }, { cwd: process.cwd() });
  };
  assert.equal((await run(registerShellGuard, 0))?.block, undefined);
  assert.equal((await run(registerShellGuard, 100))?.block, true);
  assert.equal((await run(guardOnly.default, 0))?.block, true);
});

test("retry evidence excludes presentation labels, protects heredocs and preserves UTF-8 error anchors", t => {
  assert.doesNotMatch(extractErrorSignature("command: cat <<END\nERROR: private-data\nEND"), /private-data/);
  const dir = mkdtempSync(join(tmpdir(), "shell-head-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fullOutputPath = join(dir, "output");
  const signatures = ["alpha", "beta"].map(cause => {
    const log = "x".repeat(12000) + "\nERROR " + cause + "界";
    writeFileSync(fullOutputPath, log);
    const preview = enhanceTruncatedShellOutput([{ type: "text", text: "tail" }],
      { fullOutputPath, truncation: { truncated: true } })!;
    assert.match((preview.content[0] as any).text, /ERROR (alpha|beta)界/);
    return extractErrorSignature(preview.scanned);
  });
  assert.notEqual(signatures[0], signatures[1]);
});
