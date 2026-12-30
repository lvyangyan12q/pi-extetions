import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, getDefaultConfigPath, loadConfig, mergeConfig, type ShellGuardConfig } from "../config.ts";
import { registerShellGuard } from "../index.ts";
import { inspectShellCommand, resolveDefaultTimeout } from "../scope-guard.ts";

describe("scope-guard: unbounded scan detection", () => {
  it("blocks the original find / incident command", () => {
    const res = inspectShellCommand(
      "bash",
      "find / -name 'model-service-feign-spring-boot-starter*.jar'",
      DEFAULT_CONFIG,
    );
    assert.equal(res.action, "block");
    if (res.action === "block") {
      assert.equal(res.rule, "unbounded-find");
      assert.equal(res.matchedTarget, "/");
    }
  });

  it("blocks Git Bash drive roots, Windows drive roots, home roots, and du even with -s/--max-depth", () => {
    const cases = [
      "find /c -name '*.jar'",
      "find /d/ -name '*.xml'",
      "find C:\\ -name '*.jar'",
      "find ~ -name '*.jar'",
      "find $HOME -type f",
      "grep -rn 'secret' /",
      "grep -R foo /c",
      "rg 'pattern' /",
      "ls -lR /",
      "du /",
      "du /c",
      "du -sh /",
      "du --max-depth=1 /c",
      "du -d 1 /d",
      "tree /",
    ];
    for (const cmd of cases) {
      const res = inspectShellCommand("bash", cmd, DEFAULT_CONFIG);
      assert.equal(res.action, "block", `expected block for: ${cmd}`);
    }
  });

  it("blocks rg --files targeting drive or filesystem roots", () => {
    const cases = [
      "rg --files /c",
      'rg --files -g "*.java" D:/',
      "rg --files /",
    ];
    for (const cmd of cases) {
      const res = inspectShellCommand("bash", cmd, DEFAULT_CONFIG);
      assert.equal(res.action, "block", `expected block for: ${cmd}`);
    }
    assert.equal(inspectShellCommand("bash", "rg --files src/", DEFAULT_CONFIG).action, "allow");
    assert.equal(inspectShellCommand("bash", "rg --files --max-depth 2 /c", DEFAULT_CONFIG).action, "allow");
  });

  it("blocks cd-to-root, drive-root initialCwd, and lexically normalized root paths", () => {
    assert.equal(inspectShellCommand("bash", "cd / && find . -name '*.jar'", DEFAULT_CONFIG).action, "block");
    assert.equal(inspectShellCommand("bash", "cd /d; grep -rn foo .", DEFAULT_CONFIG).action, "block");
    assert.equal(inspectShellCommand("powershell", "cd C:\\; Get-ChildItem -Recurse", DEFAULT_CONFIG).action, "block");

    // Lexical normalization: /c/., /c/foo/.., D:\.
    assert.equal(inspectShellCommand("bash", "find /c/. -name '*.jar'", DEFAULT_CONFIG).action, "block");
    assert.equal(inspectShellCommand("bash", "find /c/sub/.. -name '*.jar'", DEFAULT_CONFIG).action, "block");
    assert.equal(inspectShellCommand("bash", "find D:\\. -name '*.jar'", DEFAULT_CONFIG).action, "block");

    // Initial cwd is drive root D:\
    assert.equal(inspectShellCommand("bash", "find .", DEFAULT_CONFIG, "D:\\").action, "block");
    assert.equal(inspectShellCommand("bash", "rg --files", DEFAULT_CONFIG, "D:\\").action, "block");
    assert.equal(inspectShellCommand("powershell", "Get-ChildItem -Recurse", DEFAULT_CONFIG, "D:\\").action, "block");

    // Parent traversal reaching drive root from D:\work
    assert.equal(inspectShellCommand("bash", "cd .. && find .", DEFAULT_CONFIG, "D:\\work").action, "block");

    // Git-aware rg remains available.
    assert.equal(inspectShellCommand("bash", "rg --files", DEFAULT_CONFIG, "E:\\work\\projects\\dcom").action, "allow");
  });

  it("blocks repository-wide find and recursive grep, including worktrees and cd across repositories", (t) => {
    const root = mkdtempSync(join(tmpdir(), "scan-guard-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "wt"));
    writeFileSync(join(root, "wt", ".git"), "gitdir: ../.git/worktrees/wt");
    const gitPath = root.replace(/\\/g, "/").replace(/^([A-Za-z]):\//, "/$1/");
    for (const cmd of [
      'find . -name "story-batch.py" -not -path "./.worktrees/*" 2>/dev/null | head',
      'find -name "RequestUtil.java"', 'find . -maxdepth 4', 'find * -name foo',
      'grep -rn "class RequestUtil" --include=*.java . 2>/dev/null | head -5',
      'grep -R --include="*.java" foo 2>/dev/null', 'grep --recursive -e foo ./',
      'find "$PWD" -name foo', 'grep --directories=recurse foo .', 'grep -d recurse foo .',
      'cd src && find .. -name foo', 'cd wt && grep -rl foo .',
      `cd src && cd "${gitPath}" && find . -name foo`, `grep -rn foo "${root}"`,
    ]) {
      assert.equal(inspectShellCommand("bash", cmd, DEFAULT_CONFIG, root).action, "block", cmd);
    }
    for (const cmd of ['find . -maxdepth 3', 'find src -name foo', 'cd src && find .',
      'grep -n foo file', 'grep -rn foo src', 'git grep foo', 'rg foo src']) {
      assert.equal(inspectShellCommand("bash", cmd, DEFAULT_CONFIG, root).action, "allow", cmd);
    }
    const cfg = mergeConfig({ scopeGuard: { allowRoots: [root] } });
    assert.equal(inspectShellCommand("bash", "find .", cfg, root).action, "allow");
  });

  it("blocks repo-root PowerShell recursion and redirect-hidden rg/du scans", (t) => {
    const root = mkdtempSync(join(tmpdir(), "scan-guard-boundary-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, ".git"));
    assert.equal(inspectShellCommand("powershell", "Get-ChildItem -Recurse", DEFAULT_CONFIG, root).action, "block");
    assert.equal(inspectShellCommand("powershell", "gci -Recurse -Filter *.jar", DEFAULT_CONFIG, root).action, "block");
    assert.equal(inspectShellCommand("powershell", "Get-ChildItem -Recurse -Depth 2", DEFAULT_CONFIG, root).action, "allow");
    assert.equal(inspectShellCommand("powershell", "Get-ChildItem ./src -Recurse", DEFAULT_CONFIG, root).action, "allow");

    for (const cmd of [
      "rg pattern 2>/dev/null",
      "rg pattern / 2>/dev/null",
      "rg --files 2>/dev/null",
      "du -sh 2>/dev/null",
      "ls -lR 2>/dev/null",
    ]) {
      assert.equal(inspectShellCommand("bash", cmd, DEFAULT_CONFIG, "/").action, "block", cmd);
    }
    assert.equal(inspectShellCommand("bash", "rg pattern src 2>/dev/null", DEFAULT_CONFIG, root).action, "allow");
  });

  it("blocks PowerShell quoted drive roots, unbounded -Depth, and external rg calls", () => {
    const cases = [
      "Get-ChildItem C:\\ -Recurse -Filter *.jar",
      'Get-ChildItem "C:\\" -Recurse',
      'Get-ChildItem -Path "D:\\" -Recurse',
      "Get-ChildItem C:\\ -Depth 9",
      'Get-ChildItem "C:\\" -Depth 9',
      "gci -Path D:\\ -r",
      "dir C:/ -Recurse",
      "rg foo C:\\",
      'rg --files "D:\\"',
      'du -sh "C:\\"',
    ];
    for (const cmd of cases) {
      const res = inspectShellCommand("powershell", cmd, DEFAULT_CONFIG);
      assert.equal(res.action, "block", `expected block for PowerShell: ${cmd}`);
    }
  });

  it("allows scoped scans, bounded depth scans, quoted text, and heredoc / here-string bodies", () => {
    const allowedBash = [
      "find src -name '*.java'",
      "find . -maxdepth 2 -name 'pom.xml'",
      "find D:/Maven/repo -name 'model-service*.jar'",
      "find / -maxdepth 2 -name 'foo'",
      "grep -rn 'OrderService' src/",
      "grep 'foo' /etc/hosts",
      "rg --max-depth 2 'foo' /",
      "du -sh src/",
      "tree -L 2 /",
      'echo "find / -name foo"',
      "git commit -m 'fix find / hang'",
      "cd E:/work/projects/dcom && find process/src -name '*.java'",
      "cat <<'EOF'\n示例文档：不要运行 find / -name '*.jar' 或 du -sh /\nEOF\necho ok",
      "cat <<-END\n\tfind / -name '*.jar'\n\tEND",
    ];
    for (const cmd of allowedBash) {
      const res = inspectShellCommand("bash", cmd, DEFAULT_CONFIG, "E:\\work\\projects\\dcom");
      assert.equal(res.action, "allow", `expected allow for: ${cmd}`);
    }

    // Real command after a closed heredoc is still blocked
    const afterHeredoc = inspectShellCommand(
      "bash",
      "cat <<'EOF'\nhello\nEOF\nfind / -name '*.jar'",
      DEFAULT_CONFIG,
      "E:\\work\\projects\\dcom",
    );
    assert.equal(afterHeredoc.action, "block");

    const allowedPs = [
      "Get-ChildItem .\\src -Recurse",
      "Get-ChildItem C:\\ -Recurse -Depth 2",
      "Get-ChildItem C:\\ -Depth 2",
      "Get-ChildItem D:\\Maven\\repo -Recurse -Filter *.jar",
      'Write-Output "Get-ChildItem C:\\ -Recurse"',
      '$doc = @"\nGet-ChildItem C:\\ -Recurse\nfind / -name foo\n"@\nWrite-Output $doc',
    ];
    for (const cmd of allowedPs) {
      const res = inspectShellCommand("powershell", cmd, DEFAULT_CONFIG, "E:\\work\\projects\\dcom");
      assert.equal(res.action, "allow", `expected allow for PowerShell: ${cmd}`);
    }
  });

  it("uses the final rg depth, including compact -dN, and respects the configured limit", () => {
    const config = mergeConfig({ scopeGuard: { maxAllowedFindDepth: 2 } });
    for (const depth of ["-d2", "-d 2", "--max-depth=2", "-d4 -d2"]) {
      assert.equal(inspectShellCommand("bash", `rg --files ${depth} /c`, config).action, "allow", depth);
    }
    for (const depth of ["-d3", "-d2 --max-depth 4", "--max-depth=1 -d4"]) {
      assert.equal(inspectShellCommand("bash", `rg --files ${depth} /c`, config).action, "block", depth);
    }
  });

  it("recognizes the actual home directory as a target or cwd, but allows children and explicit exceptions", () => {
    const home = homedir();
    const gitHome = home.replace(/\\/g, "/").replace(/^([A-Za-z]):\//, (_, drive) => `/${drive.toLowerCase()}/`);
    assert.equal(inspectShellCommand("bash", "find .", DEFAULT_CONFIG, home).action, "block");
    assert.equal(inspectShellCommand("powershell", "Get-ChildItem -Recurse", DEFAULT_CONFIG, home).action, "block");
    assert.equal(inspectShellCommand("bash", `rg --files "${gitHome}"`, DEFAULT_CONFIG).action, "block");
    assert.equal(inspectShellCommand("powershell", `gci "${home}" -Recurse`, DEFAULT_CONFIG).action, "block");
    assert.equal(inspectShellCommand("bash", "find ./src", DEFAULT_CONFIG, home).action, "allow");
    const config = mergeConfig({ scopeGuard: { allowRoots: [home] } });
    assert.equal(inspectShellCommand("bash", "find .", config, home).action, "allow");
  });

  it("keeps scans and builds after Bash here-strings visible", () => {
    const prefix = 'cat <<< "find /"\n';
    assert.equal(inspectShellCommand("bash", prefix, DEFAULT_CONFIG).action, "allow");
    assert.equal(inspectShellCommand("bash", prefix + "find /", DEFAULT_CONFIG).action, "block");
    assert.equal(resolveDefaultTimeout("bash", prefix + "mvn test", DEFAULT_CONFIG).timeoutSeconds, 600);
  });

  it("ignores PowerShell here-string text but checks commands following the closing marker", () => {
    for (const quote of ["'", '"']) {
      const doc = `$doc = @${quote}\r\nGet-ChildItem C:\\ -Recurse\r\n${quote}@`;
      assert.equal(inspectShellCommand("powershell", doc, DEFAULT_CONFIG).action, "allow");
      for (const separator of ["\r\n", "; "]) {
        const scan = doc + separator + "Get-ChildItem C:\\ -Recurse";
        assert.equal(inspectShellCommand("powershell", scan, DEFAULT_CONFIG).action, "block");
      }
      const build = doc + "\n& .\\.specify\\scripts\\mvn-local.ps1 test";
      assert.equal(resolveDefaultTimeout("powershell", build, DEFAULT_CONFIG).timeoutSeconds, 600);
    }
  });

  it("respects allowRoots and mode=off configuration", () => {
    const withAllow = mergeConfig({ scopeGuard: { allowRoots: ["/d"] } });
    assert.equal(inspectShellCommand("bash", "find /d -name '*.jar'", withAllow).action, "allow");
    assert.equal(inspectShellCommand("bash", "find /c -name '*.jar'", withAllow).action, "block");

    const disabled = mergeConfig({ scopeGuard: { mode: "off" } });
    assert.equal(inspectShellCommand("bash", "find / -name '*.jar'", disabled).action, "allow");
  });
});

describe("scope-guard: synchronous sleep and polling detection", () => {
  it("blocks long sync sleeps, pure waiting, polling loops, PowerShell waits, and Windows timeout", () => {
    const bashBlocked = [
      "sleep 240; echo waited",
      "sleep 300",
      "sleep 4m",
      "sleep 1h",
      "sleep 10 10 10",
      "sleep 15",
      "sleep 20; echo done",
      "sleep 60 && git status",
      "sleep infinity",
      "while true; do sleep 1; echo hi; done",
      "while :; do sleep 1; done",
      "for i in 1 2 3; do sleep 5; done",
      "timeout /t 30",
    ];
    for (const command of bashBlocked) {
      const result = inspectShellCommand("bash", command, DEFAULT_CONFIG);
      assert.equal(result.action, "block", command);
      if (result.action === "block") {
        assert.equal(result.rule, "sync-sleep", command);
        assert.match(result.reason, /\[shell-guard:sync-sleep\]/, command);
      }
    }

    const blocked = inspectShellCommand("bash", "sleep 240", DEFAULT_CONFIG);
    assert.equal(blocked.action, "block");
    if (blocked.action === "block") {
      assert.match(blocked.reason, /240/);
      assert.match(blocked.reason, /阻塞当前回合与异步唤醒通知/);
      assert.doesNotMatch(blocked.reason, /shell_task|结束本轮回复|自动唤醒下一轮|mini-subagent|agent_status/);
    }

    const powershellBlocked = [
      "Start-Sleep 60",
      "Start-Sleep -Seconds 15",
      "Start-Sleep -Seconds 60",
      "Start-Sleep -s 60",
      "Start-Sleep -Milliseconds 30000",
      "Start-Sleep -ms 30000",
      "while ($true) { Start-Sleep -Seconds 1 }",
      "for ($i = 0; $i -lt 3; $i++) { Start-Sleep -Seconds 5 }",
    ];
    for (const command of powershellBlocked) {
      const result = inspectShellCommand("powershell", command, DEFAULT_CONFIG);
      assert.equal(result.action, "block", command);
      if (result.action === "block") {
        assert.equal(result.rule, "sync-sleep", command);
      }
    }
  });

  it("allows short backoff/preheat, ignores quoted/heredoc text, and respects mode off", () => {
    const bashAllowed = [
      "sleep 2 && git status",
      "sleep 5 && curl http://localhost",
      "sleep 5",
      "sleep 0.2",
      "sleep 14 && git status",
      "echo \"sleep 240\"",
      "printf 'sleep 240\\n'",
      "cat <<'EOF'\nsleep 240\nEOF\necho ok",
      "while true; do echo hi; done",
    ];
    for (const command of bashAllowed) {
      assert.equal(inspectShellCommand("bash", command, DEFAULT_CONFIG).action, "allow", command);
    }

    const powershellAllowed = [
      "Start-Sleep -Seconds 2",
      "Start-Sleep -Milliseconds 200",
      "Write-Output 'sleep 240'",
      "Write-Output @'\nsleep 240\n'@",
    ];
    for (const command of powershellAllowed) {
      assert.equal(inspectShellCommand("powershell", command, DEFAULT_CONFIG).action, "allow", command);
    }

    const disabled = mergeConfig({ scopeGuard: { mode: "off" } });
    assert.equal(inspectShellCommand("bash", "sleep 240", disabled).action, "allow");
    assert.equal(inspectShellCommand("powershell", "Start-Sleep 60", disabled).action, "allow");
  });
});

describe("timeout policy & config bounds", () => {
  it("enforces user maxSeconds as a ceiling over tier defaults", () => {
    const cfg = mergeConfig({ timeouts: { maxSeconds: 120 } });
    assert.equal(cfg.timeouts.maxSeconds, 120);
    assert.equal(cfg.timeouts.buildSeconds, 120);
    assert.equal(cfg.timeouts.defaultSeconds, 60);
    assert.equal(cfg.timeouts.searchSeconds, 30);

    const tight = mergeConfig({ timeouts: { maxSeconds: 20 } });
    assert.equal(tight.timeouts.maxSeconds, 20);
    assert.equal(tight.timeouts.defaultSeconds, 20);
    assert.equal(tight.timeouts.searchSeconds, 20);
    assert.equal(tight.timeouts.buildSeconds, 20);
  });

  it("assigns 60s to ordinary commands", () => {
    const res = resolveDefaultTimeout("bash", "git status && git diff --stat", DEFAULT_CONFIG);
    assert.deepEqual(res, { timeoutSeconds: 60, category: "default" });
  });

  it("assigns 30s to search commands including passive pipe filters like head/wc", () => {
    assert.equal(resolveDefaultTimeout("bash", "cd app && grep -rn foo src | head", DEFAULT_CONFIG).timeoutSeconds, 30);
    assert.equal(resolveDefaultTimeout("bash", "cd app && git status && grep -rn foo src", DEFAULT_CONFIG).timeoutSeconds, 60);
    assert.deepEqual(resolveDefaultTimeout("bash", "find src -name '*.java'", DEFAULT_CONFIG), {
      timeoutSeconds: 30,
      category: "search",
    });
    assert.deepEqual(resolveDefaultTimeout("bash", "rg 'FlowService' src/", DEFAULT_CONFIG), {
      timeoutSeconds: 30,
      category: "search",
    });
    assert.deepEqual(resolveDefaultTimeout("bash", "grep -rn 'foo' docs specs | head -20", DEFAULT_CONFIG), {
      timeoutSeconds: 30,
      category: "search",
    });
  });

  it("assigns 600s to build/test commands including PowerShell & call operator with quoted paths", () => {
    const buildCases: Array<["bash" | "powershell", string]> = [
      ["bash", "mvn test | grep ERROR"],
      ["powershell", ".specify/scripts/mvn-local.ps1 test-compile"],
      ["powershell", "& .\\.specify\\scripts\\mvn-local.ps1 test"],
      ["powershell", '& ".\\.specify\\scripts\\mvn-local.ps1" test'],
      ["powershell", "powershell -File .specify/scripts/mvn-local.ps1 test"],
      ["bash", "npm run build"],
      ["bash", "cd app && pytest -q"],
    ];
    for (const [shell, cmd] of buildCases) {
      assert.deepEqual(
        resolveDefaultTimeout(shell, cmd, DEFAULT_CONFIG),
        { timeoutSeconds: 600, category: "build" },
        `expected 600s build timeout for (${shell}): ${cmd}`,
      );
    }
  });

  it("uses the isolated Pi agent directory for shell-guard.json and falls back to the home directory", (t) => {
    const previous = process.env.PI_CODING_AGENT_DIR;
    const dir = mkdtempSync(join(tmpdir(), "shell-config-"));
    t.after(() => {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    });
    process.env.PI_CODING_AGENT_DIR = dir;
    const path = join(dir, "shell-guard.json");
    writeFileSync(path, JSON.stringify({ timeouts: { defaultSeconds: 17 } }));
    assert.equal(getDefaultConfigPath(), path);
    assert.equal(loadConfig().timeouts.defaultSeconds, 17);
    delete process.env.PI_CODING_AGENT_DIR;
    assert.equal(getDefaultConfigPath(), join(homedir(), ".pi", "agent", "shell-guard.json"));
  });

  it("does not misclassify fast npm/go/docker info commands as 600s builds", () => {
    assert.deepEqual(resolveDefaultTimeout("bash", "npm --version", DEFAULT_CONFIG), {
      timeoutSeconds: 60,
      category: "default",
    });
    assert.deepEqual(resolveDefaultTimeout("bash", "docker ps", DEFAULT_CONFIG), {
      timeoutSeconds: 60,
      category: "default",
    });
  });
});

describe("extension entry hooks (index.ts)", () => {
  function createHarness(configOverride?: ShellGuardConfig, activeTools: string[] = []) {
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const commands = new Map<string, { description: string; handler: (args: string, ctx: any) => Promise<void> }>();

    const mockPi = {
      getActiveTools: () => activeTools,
      on(event: string, handler: (event: any, ctx: any) => any) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
      registerCommand(name: string, def: any) {
        commands.set(name, def);
      },
    } as unknown as ExtensionAPI;

    registerShellGuard(mockPi, configOverride ?? mergeConfig(undefined));

    return {
      async emit(event: string, payload = {}, ctx = {}) {
        let last: any;
        for (const fn of handlers.get(event) ?? []) {
          const out = await fn({ type: event, ...payload }, ctx);
          if (out !== undefined) last = out;
        }
        return last;
      },
      async emitToolCall(toolName: string, input: Record<string, unknown>, ctx: Record<string, unknown> = {}, toolCallId = "tc-1") {
        const list = handlers.get("tool_call") ?? [];
        for (const fn of list) {
          const out = await fn({ type: "tool_call", toolName, toolCallId, input }, ctx);
          if (out?.block) return out;
        }
        return undefined;
      },
      async emitBeforeAgentStart(event: Record<string, unknown>, ctx: Record<string, unknown> = {}) {
        const list = handlers.get("before_agent_start") ?? [];
        let last: unknown;
        for (const fn of list) {
          last = await fn(event, ctx);
        }
        return last;
      },
      commands,
    };
  }

  it("injects default timeout, preserves explicit shorter timeout, and clamps excessive timeout", async () => {
    const h = createHarness(mergeConfig({ timeouts: { maxSeconds: 120 } }));

    // Default injection
    const ev1: Record<string, unknown> = { command: "git status" };
    assert.equal(await h.emitToolCall("bash", ev1, { cwd: "E:\\work\\projects\\dcom", hasUI: false }), undefined);
    assert.equal(ev1.timeout, 60);

    // Search pipe injection
    const ev2: Record<string, unknown> = { command: "rg foo src | head -20" };
    await h.emitToolCall("bash", ev2, { cwd: "E:\\work\\projects\\dcom", hasUI: false });
    assert.equal(ev2.timeout, 30);

    // Build capped at user maxSeconds=120
    const ev3: Record<string, unknown> = { command: '& ".\\.specify\\scripts\\mvn-local.ps1" test' };
    await h.emitToolCall("powershell", ev3, { cwd: "E:\\work\\projects\\dcom", hasUI: false });
    assert.equal(ev3.timeout, 120);

    // Explicit shorter timeout preserved
    const ev4: Record<string, unknown> = { command: "git status", timeout: 8 };
    await h.emitToolCall("bash", ev4, { cwd: "E:\\work\\projects\\dcom", hasUI: false });
    assert.equal(ev4.timeout, 8);

    // Explicit excessive timeout clamped to maxSeconds
    const ev5: Record<string, unknown> = { command: "git status", timeout: 9999 };
    await h.emitToolCall("bash", ev5, { cwd: "E:\\work\\projects\\dcom", hasUI: false });
    assert.equal(ev5.timeout, 120);
  });

  it("gives an explicit background command a build-length deadline and still checks its scope", async () => {
    const h = createHarness();
    const input = { command: "node server.js", background: true, timeout: undefined };
    await h.emitToolCall("bash", input);
    assert.equal(input.timeout, 600);
    const bounded = { command: "git status", background: true, timeout: 10 };
    await h.emitToolCall("bash", bounded);
    assert.equal(bounded.timeout, 10);
    const denied = await h.emitToolCall("bash", { command: "find /", background: true });
    assert.equal(denied?.block, true);
  });

  it("uses ctx.cwd to block relative scans launched from a drive root", async () => {
    const h = createHarness();
    const res = await h.emitToolCall("bash", { command: "find ." }, { cwd: "D:\\", hasUI: false });
    assert.equal(res?.block, true);

    const ok = await h.emitToolCall("bash", { command: "find src" }, { cwd: "E:\\work\\projects\\dcom", hasUI: false });
    assert.equal(ok, undefined);
  });

  it("fails closed in confirm mode when hasUI is false, and respects UI decision when hasUI is true", async () => {
    const h = createHarness(mergeConfig({ scopeGuard: { mode: "confirm" } }));

    // Non-interactive (hasUI: false) -> fail closed to block
    const noUi = await h.emitToolCall("bash", { command: "find / -name '*.jar'" }, { cwd: "E:\\work\\projects\\dcom", hasUI: false });
    assert.equal(noUi?.block, true);

    // Interactive user denies -> block
    const denied = await h.emitToolCall(
      "bash",
      { command: "find / -name '*.jar'" },
      { cwd: "E:\\work\\projects\\dcom", hasUI: true, ui: { confirm: async () => false } },
    );
    assert.equal(denied?.block, true);

    // Interactive user approves -> allow and still inject default timeout
    const approvedInput: Record<string, unknown> = { command: "find / -name '*.jar'" };
    const approved = await h.emitToolCall(
      "bash",
      approvedInput,
      { cwd: "E:\\work\\projects\\dcom", hasUI: true, ui: { confirm: async () => true } },
    );
    assert.equal(approved, undefined);
    assert.equal(approvedInput.timeout, 30);
  });

  it("leaves non-shell tools completely untouched", async () => {
    const h = createHarness();
    const readInput: Record<string, unknown> = { path: "/etc/hosts" };
    assert.equal(await h.emitToolCall("read", readInput, { cwd: "D:\\", hasUI: false }), undefined);
    assert.deepEqual(readInput, { path: "/etc/hosts" });

    const otherInput: Record<string, unknown> = { language: "shell", code: "find /" };
    assert.equal(await h.emitToolCall("other_tool", otherInput, { cwd: "D:\\", hasUI: false }), undefined);
    assert.deepEqual(otherInput, { language: "shell", code: "find /" });
  });

  it("blocks sync-sleep without search hints and uses a sync-sleep confirm title", async () => {
    const active = ["fffind", "ffgrep"];
    const h = createHarness(undefined, active);
    const blocked = await h.emitToolCall("bash", { command: "sleep 240" });
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason, /\[shell-guard:sync-sleep\]/);
    assert.doesNotMatch(blocked?.reason, /fffind|ffgrep/);
    const scanBlocked = await h.emitToolCall("bash", { command: "grep -rn foo /" });
    assert.match(scanBlocked?.reason, /fffind.*ffgrep/);

    const confirmHarness = createHarness(mergeConfig({ scopeGuard: { mode: "confirm" } }));
    let sleepTitle = "";
    const denied = await confirmHarness.emitToolCall(
      "bash",
      { command: "sleep 240" },
      {
        cwd: "E:\\work\\projects\\dcom",
        hasUI: true,
        ui: {
          confirm: async (title: string) => {
            sleepTitle = title;
            return false;
          },
        },
      },
    );
    assert.equal(denied?.block, true);
    assert.match(sleepTitle, /检测到同步长等待\/轮询/);
    assert.doesNotMatch(denied?.reason, /fffind|ffgrep/);

    let scanTitle = "";
    await confirmHarness.emitToolCall(
      "bash",
      { command: "find /" },
      {
        cwd: "E:\\work\\projects\\dcom",
        hasUI: true,
        ui: {
          confirm: async (title: string) => {
            scanTitle = title;
            return false;
          },
        },
      },
    );
    assert.match(scanTitle, /检测到无边界递归扫描/);
  });

  it("recommends FFF in prompts and block messages only while its tools are active", async () => {
    const active = ["fffind", "ffgrep"];
    const h = createHarness(undefined, active);
    const sections: Record<string, string> = {};
    await h.emitBeforeAgentStart({ systemPromptOptions: { sections } });
    assert.match(sections.shell_guard_policy, /fffind.*ffgrep/);
    const blocked = await h.emitToolCall("bash", { command: "grep -rn foo /" });
    assert.match(blocked.reason, /fffind.*ffgrep/);
    active.length = 0;
    await h.emitBeforeAgentStart({ systemPromptOptions: { sections } });
    assert.doesNotMatch(sections.shell_guard_policy, /fffind|ffgrep/);
  });

  it("accumulates only pure short waits across turns, ignoring probes and resetting on work and user input", async () => {
    const h = createHarness();
    const sleep = () => h.emitToolCall("bash", { command: "sleep 4 6; echo waited" });
    assert.equal(await sleep(), undefined);
    await h.emit("turn_start");
    assert.equal(await h.emitToolCall("bash", { command: "sleep 14" }, {}, "mini-subagent-shell-probe-1"), undefined);
    assert.equal(await h.emitToolCall("powershell", { command: "Start-Sleep -Milliseconds 10000" }), undefined);
    await h.emitToolCall("bash", { command: "echo probe" }, {}, "mini-subagent-shell-probe-0");
    const blocked = await h.emitToolCall("bash", { command: "timeout /t 10" });
    assert.equal(blocked.block, true);
    assert.match(blocked.reason, /\[shell-guard:sync-sleep\].*30/);
    assert.doesNotMatch(blocked.reason, /shell_task|自动唤醒/);
    for (const reset of [
      () => h.emitToolCall("bash", { command: "sleep 5 && git status" }),
      () => h.emit("input", { source: "interactive" }),
      () => h.emit("tool_result", { toolName: "write", isError: false }),
      () => h.emitBeforeAgentStart({ messageType: "user" }),
    ]) {
      await reset();
      assert.equal(await sleep(), undefined);
      assert.equal(await sleep(), undefined);
      assert.equal((await sleep()).block, true);
    }
  });

  it("breaks identical repeated shell failures with [shell-guard:retry-break], honoring confirm/off modes, probes and real progress", async () => {
    const h = createHarness();
    const ctx = { hasUI: false };
    const run = async (toolCallId: string, command: string, outcome: { isError: boolean; text: string; details?: unknown }) => {
      const blocked = await h.emitToolCall("bash", { command }, ctx, toolCallId);
      if (blocked) return blocked;
      await h.emit("tool_result", {
        toolName: "bash", toolCallId, isError: outcome.isError, content: [{ type: "text", text: outcome.text }], details: outcome.details,
      }, ctx);
      return undefined;
    };
    let stamp = 0;
    const fail = (toolCallId: string, command = "npm test") => run(toolCallId, command, {
      isError: true,
      text: `[2026-12-29 10:00:0${stamp++}] npm ERR! code ELIFECYCLE\nError: tests failed (pid=${1000 + stamp})\n    at <dir>/src/a.ts:12:3${stamp}`.replace("<dir>", "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\pi-shell-abc"),
    });

    assert.equal(await fail("c1"), undefined);
    assert.equal(await fail("c2"), undefined);
    assert.equal(await fail("c3"), undefined, "three identical failures are recorded before the breaker trips");
    const third = await fail("c4");
    assert.equal(third.block, true);
    assert.match(third.reason, /^\[shell-guard:retry-break\] 同一命令已连续失败 3 次（阈值 3），错误签名: Error: tests failed \(<pid>\)。停止盲目重试/);
    assert.equal((await fail("c5")).block, true, "a blocked retry never runs, so the streak stays broken until something changes");

    // Timeouts are slow failures: two strikes are enough.
    const timeout = (id: string) => run(id, "mvn test", { isError: true, text: "Command timed out after 60 seconds", details: { error: "timeout:60" } });
    assert.equal(await timeout("t1"), undefined);
    assert.equal(await timeout("t2"), undefined);
    const slow = await h.emitToolCall("bash", { command: "mvn test" }, ctx, "t3");
    assert.match(slow.reason, /已连续失败 2 次（阈值 2），错误签名: Command timed out after <dur>/);

    // Real progress clears both streaks: a successful write (TDD red -> green), a successful edit, or new user input.
    await h.emit("tool_result", { toolName: "write", isError: true });
    assert.equal((await h.emitToolCall("bash", { command: "mvn test" }, ctx, "t4")).block, true, "failed writes are not progress");
    await h.emit("tool_result", { toolName: "write", isError: false, toolCallId: "mini-subagent-7-probe-3" });
    assert.equal((await h.emitToolCall("bash", { command: "mvn test" }, ctx, "t5")).block, true, "probe results are not the user's progress");
    await h.emit("tool_result", { toolName: "edit", isError: false });
    assert.equal(await h.emitToolCall("bash", { command: "mvn test" }, ctx, "t6"), undefined);
    await h.emit("tool_result", { toolName: "bash", toolCallId: "t6", isError: false, content: [{ type: "text", text: "ok" }] }, ctx);
    assert.equal(await h.emitToolCall("bash", { command: "npm test" }, ctx, "c11"), undefined);
    await h.emit("tool_result", { toolName: "bash", toolCallId: "c11", isError: false, content: [{ type: "text", text: "ok" }] }, ctx);

    // Probes never trip the breaker and their failures never count.
    assert.equal(await h.emitToolCall("bash", { command: "cargo build" }, {}, "mini-subagent-x-probe-1"), undefined);
    assert.equal(await h.emitToolCall("bash", { command: "cargo build" }, {}, "mini-subagent-x-probe-2"), undefined);
    await h.emit("tool_result", { toolName: "bash", toolCallId: "mini-subagent-x-probe-2", isError: true, content: [{ type: "text", text: "Error: build failed" }] });
    assert.equal(await h.emitToolCall("bash", { command: "cargo build" }, ctx, "p1"), undefined, "probe failures are not recorded");

    // Every block so far on this harness was a real, non-probe retry-break and is counted by /shell-guard status.
    let notice = "";
    await h.commands.get("shell-guard")!.handler("status", { hasUI: true, ui: { notify(text: string) { notice = text; } } });
    assert.match(notice, /阻断\/熔断 5 次.*\[shell-guard:retry-break\]/);
    assert.doesNotMatch(notice, /pi-shell-abc/);

    // Confirm mode asks with the dedicated title; approving lets the retry run, declining keeps the block and logs it.
    const titles: string[] = [];
    let approve = true;
    const confirmCtx = { hasUI: true, ui: { notify(text: string) { notice = text; }, confirm: async (title: string) => { titles.push(title); return approve; } } };
    const confirm = createHarness(mergeConfig({ scopeGuard: { mode: "confirm" } }));
    const confirmRun = async (id: string) => {
      const blocked = await confirm.emitToolCall("bash", { command: "cargo build" }, confirmCtx, id);
      if (blocked) return blocked;
      await confirm.emit("tool_result", { toolName: "bash", toolCallId: id, isError: true, content: [{ type: "text", text: "Error: build failed" }] }, confirmCtx);
      return undefined;
    };
    assert.equal(await confirmRun("k1"), undefined);
    assert.equal(await confirmRun("k2"), undefined);
    assert.equal(await confirmRun("k3"), undefined);
    assert.deepEqual(titles, [], "no dialog before the threshold");
    assert.equal(await confirmRun("k4"), undefined, "the user approved this retry");
    await confirm.emit("tool_result", { toolName: "bash", toolCallId: "k4", isError: true, content: [{ type: "text", text: "Error: build failed" }] }, confirmCtx);
    approve = false;
    const declined = await confirmRun("k5");
    assert.match(declined.reason, /^\[shell-guard:retry-break\]/);
    assert.deepEqual(titles, ["Shell Guard: 检测到同类命令连续失败", "Shell Guard: 检测到同类命令连续失败"]);
    await confirm.commands.get("shell-guard")!.handler("status", confirmCtx);
    assert.match(notice, /阻断\/熔断 1 次.*\[shell-guard:retry-break\]/, "an approved retry is not a block");

    // mode off never blocks but keeps recording, so the ledger is warm when the guard comes back.
    const off = createHarness(mergeConfig({ scopeGuard: { mode: "off" } }));
    for (const id of ["o1", "o2", "o3", "o4"]) {
      assert.equal(await off.emitToolCall("bash", { command: "cargo build" }, {}, id), undefined);
      await off.emit("tool_result", { toolName: "bash", toolCallId: id, isError: true, content: [{ type: "text", text: "Error: build failed" }] });
    }
    await off.commands.get("shell-guard")!.handler("mode block", { hasUI: true, ui: { notify() {} } });
    assert.equal((await off.emitToolCall("bash", { command: "cargo build" }, {}, "o5")).block, true, "still recorded while off");

    // Session shutdown drops in-flight bookkeeping; late results are ignored without throwing.
    assert.equal(await h.emitToolCall("bash", { command: "gradle build" }, ctx, "s1"), undefined);
    await h.emit("session_shutdown");
    await h.emit("tool_result", { toolName: "bash", toolCallId: "s1", isError: true, content: [{ type: "text", text: "Error: build failed" }] }, ctx);
    assert.equal(await h.emitToolCall("bash", { command: "gradle build" }, ctx, "s2"), undefined);

    // The in-flight map is bounded; the oldest entries are evicted.
    for (let index = 0; index < 70; index++) assert.equal(await h.emitToolCall("bash", { command: "pnpm install" }, ctx, `b${index}`), undefined);
    await h.emit("tool_result", { toolName: "bash", toolCallId: "b0", isError: true, content: [{ type: "text", text: "Error: install failed" }] }, ctx);
    assert.equal(await h.emitToolCall("bash", { command: "pnpm install" }, ctx, "after"), undefined);
  });

  it("keeps session mode until explicit reload and reports only actual, non-probe blocks", async () => {
    const h = createHarness(mergeConfig({ scopeGuard: { mode: "confirm" } }));
    let notice = "";
    const ctx = { hasUI: true, ui: { notify(text: string) { notice = text; }, confirm: async () => true } };
    const command = (args: string) => h.commands.get("shell-guard")!.handler(args, ctx);
    await command("mode off");
    await h.emit("session_start");
    for (let i = 0; i < 4; i++) assert.equal(await h.emitToolCall("bash", { command: "sleep 10" }), undefined);
    assert.equal(await h.emitToolCall("bash", { command: "find /" }), undefined);
    await command("reload");
    assert.match(notice, /mode=confirm/);
    assert.equal(await h.emitToolCall("bash", { command: "find /" }, ctx), undefined);
    const probe = await h.emitToolCall("bash", { command: "find /" }, {}, "mini-subagent-shell-probe-0");
    assert.equal(probe.block, true);
    await command("status");
    assert.match(notice, /阻断\/熔断 0 次/);
    await h.emitToolCall("bash", { command: "SECRET=private_value find /" });
    await command("status");
    assert.match(notice, /阻断\/熔断 1 次.*\[shell-guard:unbounded-find\]/);
    assert.doesNotMatch(notice, /private_value/);
    await h.emit("session_shutdown");
    await command("status");
    assert.match(notice, /阻断\/熔断 0 次/);
  });

  it("gates background hints on active tools and keeps forced prompts idempotent across blocks", async () => {
    const active = ["bash", "shell_task"];
    const h = createHarness(undefined, active);
    const forced = async (systemPrompt: string) => (await h.emitBeforeAgentStart({
      systemPrompt, systemPromptOptions: { sections: {}, forceSystemPrompt: systemPrompt },
    }) as { systemPrompt: string }).systemPrompt;
    const prompt = await forced("base");
    assert.match(prompt, /shell_task/);
    assert.match((await h.emitToolCall("bash", { command: "sleep 60" })).reason, /shell_task/);
    assert.equal(await forced(prompt), prompt);
    active.pop();
    const next = await forced(prompt);
    assert.equal(next.match(/<shell_guard_policy>/g)?.length, 1);
    assert.doesNotMatch(next, /shell_task|background: true|notify_on_exit|yield_time_ms/);
    assert.doesNotMatch((await h.emitToolCall("bash", { command: "sleep 60" })).reason, /shell_task|自动唤醒/);
  });

  it("preserves existing systemPromptOptions.sections from other extensions", async () => {
    const h = createHarness(undefined, ["bash", "shell_task"]);
    const sections: Record<string, string> = {
      other_extension: "existing instructions",
    };
    await h.emitBeforeAgentStart({ systemPrompt: "", systemPromptOptions: { sections } });
    assert.equal(sections.other_extension, "existing instructions");
    assert.equal(sections.exec_and_read_policy, undefined);
    const policy = sections.shell_guard_policy;
    assert.match(policy, /find \//);
    assert.match(policy, /rg --files \/c/);
    assert.match(policy, /du -sh \//);
    assert.match(policy, /project configuration/);
    assert.match(policy, /grep -R/);
    assert.match(policy, /\.worktrees/);
    assert.match(policy, /Pi native grep\/find/);
    assert.match(policy, /background: true/);
    assert.match(policy, /yield_time_ms/);
    assert.match(policy, /shell_task/);
    assert.match(policy, /sleep/);
    assert.match(policy, /sleep 60/);
    assert.match(policy, /sleep 240/);
    assert.match(policy, /asynchronous subagent\/subtask/);
    assert.match(policy, /end the current turn/);
    assert.match(policy, /wake-up notification/);
    assert.match(policy, /notify_on_exit: true/);
    assert.doesNotMatch(policy, /read\s*\(/);

    const forbidden = [
      ["pi", "-lens"].join(""),
      ["ctx", "_execute"].join(""),
      ["ctx", "_batch"].join(""),
      ["ctx", "_search"].join(""),
      ["ff", "grep"].join(""),
      ["cc", "-safety-net"].join(""),
      ["module", "_report"].join(""),
      ["symbol", "_search"].join(""),
      ["read", "_symbol"].join(""),
      ["read", "_enclosing"].join(""),
    ];
    for (const name of forbidden) assert.ok(!policy.includes(name), `stale tool reference: ${name}`);

    const sourceDir = join(import.meta.dirname, "..");
    for (const file of ["index.ts", "scope-guard.ts", "background.ts", "shell-tasks.ts", "config.ts", "head-tail.ts"]) {
      const source = readFileSync(join(sourceDir, file), "utf8");
      for (const name of forbidden) assert.ok(!source.includes(name), `${file}: stale reference ${name}`);
      assert.ok(!source.includes(["read(path,", " offset, limit)"].join("")), `${file}: stale reading policy`);
    }
  });

  it("enhances truncated bash/powershell output with Head+Tail preview and first error anchor without touching short outputs", async (t) => {
    const h = createHarness();
    const dir = mkdtempSync(join(tmpdir(), "sg-head-tail-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const logPath = join(dir, "mvn.log");

    // 1. Maven-like log: 6 KB of startup info, then the first [ERROR] at ~6.5 KB, followed by 55 KB of cascading tail noise.
    const startup = Array.from({ length: 120 }, (_, i) => `[INFO] Compiling module step ${i} ${"x".repeat(40)}`).join("\n");
    const firstError = "[ERROR] Failed to compile OrderService.java:[42,18] cannot find symbol: RequestUtil\n[ERROR] location: class OrderService";
    const noise = Array.from({ length: 700 }, (_, i) => `    at com.example.Noise.call${i}(Noise.java:${i}) ${"y".repeat(40)}`).join("\n");
    writeFileSync(logPath, `${startup}\n${firstError}\n${noise}\n[INFO] BUILD FAILURE\n`, "utf8");

    // Untruncated short result stays completely untouched.
    const untouched = await h.emit("tool_result", {
      toolName: "bash",
      toolCallId: "short-1",
      content: [{ type: "text", text: "ok" }],
      details: { truncation: { truncated: false }, fullOutputPath: logPath },
      isError: false,
    });
    assert.equal(untouched, undefined);

    // Truncated result gets head preview + first error anchor + original tail.
    const tailOnly = `${noise.slice(-8000)}\n[INFO] BUILD FAILURE\n\n[Showing lines 720-830 of 830. Full output: ${logPath}]`;
    const enhanced = await h.emit("tool_result", {
      toolName: "bash",
      toolCallId: "trunc-1",
      content: [{ type: "text", text: tailOnly }],
      details: { truncation: { truncated: true, totalBytes: 65000, outputBytes: 8100 }, fullOutputPath: logPath },
      isError: true,
    });
    assert.ok(enhanced?.content?.[0]?.text, "returns enhanced content");
    const text = enhanced.content[0].text as string;
    assert.match(text, /^\[shell-guard: head preview/);
    assert.match(text, /\[INFO\] Compiling module step 0/);
    assert.match(text, /\[shell-guard: first error anchor near line/);
    assert.match(text, /cannot find symbol: RequestUtil/);
    assert.match(text, /\[tail\]\n/);
    assert.match(text, /\[INFO\] BUILD FAILURE/);
    assert.ok(text.includes(logPath), "preserves fullOutputPath reference");

    // Missing/unreadable fullOutputPath fails safely and returns undefined.
    const missing = await h.emit("tool_result", {
      toolName: "powershell",
      toolCallId: "trunc-missing",
      content: [{ type: "text", text: tailOnly }],
      details: { truncation: { truncated: true }, fullOutputPath: join(dir, "does-not-exist.log") },
      isError: true,
    });
    assert.equal(missing, undefined);

    // 2. Multi-module Maven reactor log: first COMPILATION ERROR appears ~120 KB into the log (past 64 KiB)
    // and spans 15+ lines of javac symbol/location context — still captured by the 512 KiB scan window.
    const reactorLog = join(dir, "mvn-reactor.log");
    const reactorPrefix = Array.from({ length: 1800 }, (_, i) => `[INFO] Reactor progress line ${i} ${"m".repeat(45)}`).join("\n");
    const javacBlock = [
      "[ERROR] COMPILATION ERROR :",
      "[INFO] -------------------------------------------------------------",
      "[ERROR] /E:/dcom/dcom-service/OrderService.java:[88,12] cannot find symbol",
      "  symbol:   class RequestUtil",
      "  location: class com.example.OrderService",
      "[ERROR] /E:/dcom/dcom-service/OrderService.java:[95,20] package com.external.util does not exist",
      "[INFO] 2 errors",
    ].join("\n");
    writeFileSync(reactorLog, `${reactorPrefix}\n${javacBlock}\n${noise}\n[INFO] BUILD FAILURE\n`, "utf8");
    const reactorEnhanced = await h.emit("tool_result", {
      toolName: "bash",
      toolCallId: "trunc-reactor",
      content: [{ type: "text", text: tailOnly }],
      details: { truncation: { truncated: true, totalBytes: 180000, outputBytes: 8100 }, fullOutputPath: reactorLog },
      isError: true,
    });
    assert.ok(reactorEnhanced?.content?.[0]?.text);
    assert.match(reactorEnhanced.content[0].text, /COMPILATION ERROR/);
    assert.match(reactorEnhanced.content[0].text, /symbol:\s+class RequestUtil/);
    assert.match(reactorEnhanced.content[0].text, /package com\.external\.util does not exist/);

    // 3. Timed-out bash grep/find receives a search-timeout fast-path redirect hint.
    const fffHarness = createHarness(undefined, ["fffind", "ffgrep"]);
    await fffHarness.emitToolCall("bash", { command: "grep -rn OrderService dcom-service/" }, {}, "grep-to-1");
    const toRes = await fffHarness.emit("tool_result", {
      toolName: "bash",
      toolCallId: "grep-to-1",
      content: [{ type: "text", text: "Command timed out after 30 seconds" }],
      details: {},
      isError: true,
    });
    assert.ok(toRes?.content?.length === 2);
    assert.match(toRes.content[1].text, /\[shell-guard:search-timeout\]/);
    assert.match(toRes.content[1].text, /fffind.*ffgrep/);
  });
});
