import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const piRoot = path.join(process.env.APPDATA ?? "", "npm/node_modules/@earendil-works/pi-coding-agent");
const { createJiti } = await import(pathToFileURL(path.join(piRoot, "node_modules/jiti/lib/jiti.mjs")).href);
const alias = {
  "@earendil-works/pi-coding-agent": path.join(piRoot, "dist/index.js"),
  typebox: path.join(piRoot, "node_modules/typebox/build/index.mjs"),
};
const jiti = createJiti(import.meta.url, { alias });
const sharedDir = path.resolve(import.meta.dirname, "..");
const extensionsDir = path.resolve(sharedDir, "..");
const load = (relativePath: string) => jiti.import(pathToFileURL(path.resolve(sharedDir, relativePath)).href) as Promise<any>;

const repoScope = await load("core/repo-scope.ts");
const utf8 = await load("core/utf8.ts");
const { PollGuard } = await load("core/poll-guard.ts");
const { RetryGuard, normalizeCommandKey, extractErrorSignature, RETRY_LIMITS } = await load("core/retry-guard.ts");
const policy = await load("core/tool-policy.ts");
const diagnostics = await load("core/diagnostics.ts");
const { applyPromptSection } = await load("pi/prompt-section.ts");
const { detectActiveCapabilities } = await load("pi/capabilities.ts");
const { registerGovernance } = await load("pi/governance.ts");

function tempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withEnv(t: TestContext, vars: Record<string, string | undefined>): void {
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sourceFiles(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

// ---------------------------------------------------------------- repo-scope

test("repo-scope resolves native aliases, treats a path as inside itself, and never confuses sibling prefixes", (t) => {
  const base = tempDir(t, "gov-scope-");
  const parent = path.join(base, "repo");
  const child = path.join(parent, "src");
  const sibling = path.join(base, "repo-tools");
  const dotCache = path.join(base, "..cache");
  for (const dir of [child, sibling, dotCache, path.join(base, "a..b")]) fs.mkdirSync(dir, { recursive: true });

  // Missing leaves resolve through their nearest existing ancestor.
  assert.equal(repoScope.comparablePath(path.join(child, "not-yet", "file.ts")), path.join(child, "not-yet", "file.ts").toLowerCase());
  if (process.platform === "win32") assert.equal(repoScope.comparablePath(child.toUpperCase()), repoScope.comparablePath(child));

  assert.equal(repoScope.isInsideOrEqual(parent, child), true);
  assert.equal(repoScope.isInsideOrEqual(parent, parent), true);
  assert.equal(repoScope.isStrictlyInside(parent, parent), false);
  assert.equal(repoScope.isStrictlyInside(parent, child), true);
  assert.equal(repoScope.isInsideOrEqual(parent, sibling), false, "repo vs repo-tools share a prefix only");
  assert.equal(repoScope.isInsideOrEqual(base, dotCache), true, "'..cache' is a plain directory name");
  assert.equal(repoScope.isInsideOrEqual(child, parent), false);
  assert.equal(repoScope.isInsideOrEqual(path.join(base, "a..b"), path.join(base, "a")), false);
});

test("write scopes are judged per physical worktree: siblings and nested dirs clash, linked worktrees do not", (t) => {
  const base = tempDir(t, "gov-root-");
  const repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@example.invalid");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  const linked = path.join(base, "linked");
  git(repo, "worktree", "add", "-q", "--detach", linked, "HEAD");
  assert.ok(fs.statSync(path.join(linked, ".git")).isFile(), "linked worktree keeps a .git file");

  const mainSrc = path.join(repo, "src");
  fs.mkdirSync(mainSrc);
  assert.equal(repoScope.resolveWorktreeRoot(mainSrc), fs.realpathSync.native(repo));
  assert.equal(repoScope.resolveWorktreeRoot(linked), fs.realpathSync.native(linked));
  assert.equal(repoScope.resolveWorktreeRoot(base), undefined);

  assert.equal(repoScope.workScopesOverlap(mainSrc, path.join(repo, "docs")), true, "same worktree");
  assert.equal(repoScope.workScopesOverlap(mainSrc, path.join(mainSrc, "deep")), true, "nested directories");
  assert.equal(repoScope.workScopesOverlap(mainSrc, linked), false, "independent linked worktrees run in parallel");
  assert.equal(repoScope.workScopesOverlap(linked, repo), false);
  assert.equal(repoScope.workScopesOverlap(mainSrc, path.join(repo, "src")), true, "aliases of one directory");
  assert.equal(repoScope.workScopesOverlap(mainSrc, base), true, "a parent directory covers the worktree");
});

test("readActivePiBotEditScopes is an advisory, fault-tolerant snapshot of live edit bots without isolation", (t) => {
  const root = tempDir(t, "gov-bots-");
  const write = (team: string, bots: Record<string, unknown>, status = "active") => {
    fs.mkdirSync(path.join(root, "teams", team), { recursive: true });
    fs.writeFileSync(path.join(root, "teams", team, "team.json"), JSON.stringify({ status, bots }));
  };
  const bot = (overrides: Record<string, unknown>) => ({ mode: "edit", isolation: "none", status: "live", cwd: "/work/repo", ...overrides });
  write("alpha", { writer: bot({}), stale: bot({ status: "stopped" }), isolated: bot({ isolation: "worktree" }), reader: bot({ mode: "readonly" }) });
  write("beta", { mine: bot({ terminal_id: "me" }), pending: bot({ status: "cleanup_pending", cwd: "/work/other" }), relative: bot({ cwd: "relative/path" }) });
  write("gamma", {}, "closed");
  fs.mkdirSync(path.join(root, "teams", "broken"));
  fs.writeFileSync(path.join(root, "teams", "broken", "team.json"), "{ not json");
  fs.writeFileSync(path.join(root, "teams", "notes.txt"), "ignored");

  assert.deepEqual(repoScope.readActivePiBotEditScopes({ botRoot: root, excludeTerminalId: "me" }), [
    { team: "alpha", bot: "writer", cwd: "/work/repo", terminalId: undefined },
    { team: "beta", bot: "pending", cwd: "/work/other", terminalId: undefined },
  ]);
  assert.equal(repoScope.readActivePiBotEditScopes({ botRoot: root, excludeTerminalId: "me" }).length, 2);
  assert.equal(repoScope.readActivePiBotEditScopes({ botRoot: path.join(root, "missing") }).length, 0, "no snapshot directory");
  withEnv(t, { PI_BOT_ROOT: root, HC_TERMINAL_ID: "me" });
  assert.equal(repoScope.readActivePiBotEditScopes().length, 2, "env supplies the defaults");
});

// --------------------------------------------------------------------- utf8

test("utf8 helpers page by bytes without splitting code points", () => {
  const text = "ab中文😀tail";
  const total = utf8.utf8ByteLength(text);
  assert.equal(total, 2 + 6 + 4 + 4);
  const page = utf8.sliceUtf8ByBytes(text, 0, 4);
  assert.equal(page.text, "ab", "never exceeds the byte budget");
  assert.equal(page.end, 2, "end backs off to the previous character boundary");
  assert.equal(page.next_offset, 2);
  const rest = utf8.sliceUtf8ByBytes(text, page.next_offset!, total);
  assert.equal(rest.text, "中文😀tail");
  assert.equal(rest.next_offset, null);
  assert.deepEqual(utf8.sliceUtf8ByBytes(text, 0, 5), { text: "ab中", start: 0, end: 5, next_offset: 5, total_bytes: total });
  assert.equal(utf8.sliceUtf8ByBytes(text, 2, 1).text, "", "a window inside a code point yields nothing, never a broken char");
  assert.deepEqual(utf8.clipUtf8Head(text, 2), { text: "ab", truncated: true });
  assert.deepEqual(utf8.clipUtf8Head(text, 100), { text, truncated: false });
  assert.equal(utf8.clipUtf8Tail(text, 7), "tail");
  assert.equal(utf8.clipUtf8Tail(text, 8), "😀tail");
  assert.equal(utf8.clipUtf8Tail(text, 100), text);
});

// ---------------------------------------------------------------- poll-guard

test("PollGuard escalates on identical polls, resets on change, and caps accumulated cross-turn sleep", () => {
  const polls = new PollGuard();
  assert.equal(polls.poll("shell_task", "t1", { status: "running", bytes: 10 }), "ok");
  assert.equal(polls.poll("shell_task", "t1", { status: "running", bytes: 10 }), "warn");
  assert.equal(polls.poll("shell_task", "t1", { bytes: 10, status: "running" }), "break", "key order is irrelevant");
  assert.equal(polls.poll("shell_task", "t1", { status: "running", bytes: 10, extra: undefined }), "ok", "a new field is a change");
  assert.equal(polls.poll("shell_task", "t1", { status: "running", bytes: 11 }), "ok", "output growth is progress");
  assert.equal(polls.poll("shell_task", "t2", { status: "running", bytes: 11 }), "ok", "per target");
  assert.equal(polls.poll("agent_status", "t1", { status: "running", bytes: 11 }), "ok", "per tool");

  polls.poll("bot_send", "pair", "same");
  polls.poll("bot_send", "pair", "same");
  polls.poll("agent_status", "other", "x");
  polls.resetExcept("bot_send", "pair");
  assert.equal(polls.poll("bot_send", "pair", "same"), "break", "an identical send+wait still escalates");
  assert.equal(polls.poll("agent_status", "other", "x"), "ok", "other observers see the send as progress");
  polls.reset();
  assert.equal(polls.poll("bot_send", "pair", "same"), "ok");

  assert.equal(polls.sleep(14), "ok");
  assert.equal(polls.sleep(15), "ok");
  assert.equal(polls.sleep(1), "break", ">= 30s of pure short sleeps in one turn");
  polls.reset();
  assert.equal(polls.sleep(0), "ok", "a non-sleep command clears the accumulator");
  assert.equal(polls.sleep(30), "break");
  polls.reset();
  assert.equal(polls.sleep(29.5), "ok");
});

// ------------------------------------------------------------- retry-guard

test("RetryGuard trips on identical consecutive failures, sooner for slow or timed-out ones, and clears on change or success", () => {
  assert.equal(normalizeCommandKey("bash", "  npm   test \n --silent\t"), "bash:npm test --silent");
  assert.equal(normalizeCommandKey("powershell", "mvn test"), "powershell:mvn test", "the shell is part of the key");
  assert.equal(normalizeCommandKey("bash", "   "), "bash:", "an empty command still yields a stable key");
  // Whitespace inside quotes is part of the argument and stays verbatim; only bare whitespace collapses.
  assert.equal(normalizeCommandKey("bash", 'git  commit -m "fix  the   bug"  --no-verify'), 'bash:git commit -m "fix  the   bug" --no-verify');
  assert.equal(normalizeCommandKey("bash", "echo 'a\t b'   c"), "bash:echo 'a\t b' c");
  assert.equal(normalizeCommandKey("bash", 'say "a \\"  b"'), 'bash:say "a \\"  b"', "an escaped quote does not end the quoted span");
  assert.notEqual(normalizeCommandKey("bash", 'grep "a  b" f'), normalizeCommandKey("bash", 'grep "a b" f'), "different quoted arguments stay different keys");
  assert.notEqual(
    normalizeCommandKey("powershell", 'Write-Output "a `"  b"'),
    normalizeCommandKey("powershell", 'Write-Output "a `" b"'),
    "PowerShell backtick-escaped quotes keep inner spaces distinct",
  );
  // The check result is a discriminated union: the blocked shape carries exactly count/threshold/errorSignature.
  assert.match(fs.readFileSync(path.join(sharedDir, "core/retry-guard.ts"), "utf8"), /export type RetryCheck =\s*\| \{ blocked: false \}\s*\| \{ blocked: true; count: number; threshold: number; errorSignature: string \};/, "Extract<RetryCheck, { blocked: true }> must narrow, not collapse to never");

  assert.equal(extractErrorSignature(""), "");
  assert.equal(extractErrorSignature(undefined), "");
  assert.equal(extractErrorSignature("npm WARN deprecated\nnpm ERR! Failed at build\nnpm ERR! exit status 1"), "npm ERR! Failed at build", "the first error-looking line wins");
  assert.equal(extractErrorSignature("plain output line\nsecond line"), "plain output line", "falls back to the first line");
  const noisy = extractErrorSignature("2026-12-29T10:00:00.123Z [2026-12-29 10:00:00] Error: request failed after 1500ms (pid=4711) at 0x7ffd3a2c src/a.ts:12:34 line 7, col 3");
  const rerun = extractErrorSignature("2026-12-30T11:22:33.456Z [2026-12-30 11:22:33] Error: request failed after 999ms (pid=9999) at 0x7aaa1111 src/a.ts:980:1 line 700, col 30");
  assert.equal(noisy, rerun, "timestamps, durations, pids, addresses and line/column refs are noise");
  assert.match(noisy, /^<ts> \[<ts>\] Error: request failed after <dur> \(<pid>\) at <addr> <dir>\/\w+\.ts:<lc> <lc>, <lc>$/);
  assert.equal(extractErrorSignature("Error: spawn ENOENT: no such file or directory, open 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\pi-shell-abc\\x.json'"), extractErrorSignature("Error: spawn ENOENT: no such file or directory, open '/tmp/pi-shell-zzz/x.json'"), "temp dir prefixes collapse, file names stay");
  assert.equal(extractErrorSignature("failed to fetch http://127.0.0.1:3425/v1"), "failed to fetch http://127.0.0.1:<lc>/v1", "URL paths are not directories");
  assert.equal(extractErrorSignature("Error: token=abc123 while calling api"), "Error: token=[redacted] while calling api");
  assert.ok(extractErrorSignature("Error: " + "x".repeat(500)).length <= RETRY_LIMITS.signatureChars + 1, "signatures are capped");

  const retries = new RetryGuard();
  const fail = (key: string, text: string, options: { durationMs?: number; timedOut?: boolean } = {}) => retries.recordFailure(key, extractErrorSignature(text), options);
  assert.deepEqual(retries.check("bash:npm test"), { blocked: false });
  assert.deepEqual(fail("bash:npm test", "Error: tests failed at 12:34"), { count: 1, threshold: 3, slow: false });
  assert.deepEqual(fail("bash:npm test", "Error: tests failed at 13:45"), { count: 2, threshold: 3, slow: false });
  assert.deepEqual(retries.check("bash:npm test"), { blocked: false });
  assert.deepEqual(fail("bash:npm test", "Error: tests failed at 23:59"), { count: 3, threshold: 3, slow: false });
  assert.deepEqual(retries.check("bash:npm test"), { blocked: true, count: 3, threshold: 3, errorSignature: "Error: tests failed at <time>" });

  fail("bash:npm test", "Error: Cannot find module 'x'");
  assert.deepEqual(retries.check("bash:npm test"), { blocked: false }, "a different error restarts the streak");
  fail("bash:npm test", "Error: tests failed at 12:34");
  assert.deepEqual(retries.check("bash:npm test"), { blocked: false }, "switching back is still a change");
  fail("bash:npm test", "Error: tests failed at 12:34");
  assert.deepEqual(retries.check("bash:npm test"), { blocked: false });
  retries.recordSuccess("bash:npm test");
  fail("bash:npm test", "Error: tests failed at 12:34");
  assert.deepEqual(retries.check("bash:npm test"), { blocked: false }, "a success cleared the streak");

  fail("bash:mvn test", "Command timed out after 60 seconds", { timedOut: true, durationMs: 60_000 });
  fail("bash:mvn test", "Command timed out after 60 seconds", { timedOut: true, durationMs: 60_000 });
  assert.deepEqual(retries.check("bash:mvn test"), { blocked: true, count: 2, threshold: 2, errorSignature: "Command timed out after <dur>" }, "timeouts are slow failures");
  fail("bash:slow build", "Error: build failed", { durationMs: RETRY_LIMITS.slowFailureMs + 1 });
  fail("bash:slow build", "Error: build failed", { durationMs: RETRY_LIMITS.slowFailureMs + 1 });
  assert.deepEqual(retries.check("bash:slow build"), { blocked: true, count: 2, threshold: 2, errorSignature: "Error: build failed" }, "a single failure over 30s is a slow failure");
  fail("bash:exact build", "Error: build failed", { durationMs: RETRY_LIMITS.slowFailureMs });
  fail("bash:exact build", "Error: build failed", { durationMs: RETRY_LIMITS.slowFailureMs });
  assert.deepEqual(retries.check("bash:exact build"), { blocked: false }, "exactly 30s stays a normal failure");
  assert.deepEqual(retries.check("powershell:mvn test"), { blocked: false }, "per shell and command");

  for (let index = 0; index < RETRY_LIMITS.maxTrackedCommands + 5; index++) fail(`bash:cmd-${index}`, "Error: x");
  assert.deepEqual(retries.check("bash:cmd-0"), { blocked: false }, "the oldest records are evicted at the cap");
  fail(`bash:cmd-${RETRY_LIMITS.maxTrackedCommands + 4}`, "Error: x");
  fail(`bash:cmd-${RETRY_LIMITS.maxTrackedCommands + 4}`, "Error: x");
  assert.equal(retries.check(`bash:cmd-${RETRY_LIMITS.maxTrackedCommands + 4}`).blocked, true, "the newest records are kept");

  retries.reset();
  assert.equal(retries.check("bash:mvn test").blocked, false);
});

// -------------------------------------------------------------- tool-policy

test("readonly tool policy is default-deny with role-limited collaboration", () => {
  const allow = (toolName: string, input: Record<string, unknown> = {}, extra: readonly string[] = []) =>
    policy.evaluateReadonlyTool(toolName, input, extra);
  for (const name of ["read", "grep", "find", "ls", "agent_status"]) assert.equal(allow(name), true, name);
  for (const name of policy.KNOWN_MUTATING_TOOLS) assert.equal(allow(name), false, name);
  for (const name of ["mcp__anything__read", "fffind", "ffgrep", "codemode", "write_file", ""]) assert.equal(allow(name), false, name);

  assert.equal(allow("bot_manage", { action: "status" }), true);
  assert.equal(allow("bot_manage", { action: "start", mode: "readonly" }), true);
  assert.equal(allow("bot_manage", { action: "start", mode: "readonly", can_spawn: true }), false);
  assert.equal(allow("bot_manage", { action: "start", mode: "edit" }), false);
  assert.equal(allow("bot_manage", { action: "stop" }), false);
  assert.equal(allow("bot_manage", { action: "close_team" }), false);
  assert.equal(allow("bot_task", { action: "list" }), true);
  assert.equal(allow("bot_task", { action: "create" }), true);
  assert.equal(allow("bot_task", { action: "cancel" }), false);
  assert.equal(allow("bot_inbox", { unread_only: true }), true);
  assert.equal(allow("bot_send", { to: "coder" }), true);
  assert.equal(allow("bot_send", { to: "all" }), false);
  assert.equal(allow("bot_send", { to: "coder", wait_ms: 1000 }), false);
  assert.equal(allow("ffgrep", {}, ["ffgrep"]), true, "explicit whitelist");
  assert.equal(allow("edit", {}, ["edit"]), false, "mutating tools stay denied even if whitelisted");
  assert.deepEqual([...policy.KNOWN_MUTATING_TOOLS].sort(), ["agent_close", "agent_send", "agent_spawn", "bash", "codemode", "edit", "powershell", "shell_task", "write"]);
});

// -------------------------------------------------------------- diagnostics

test("diagnostics redact secrets and commands, keep the [extension:rule] prefix, and retain counts after rotation", () => {
  assert.equal(diagnostics.isProbe("mini-subagent-ab12-probe-3"), true);
  assert.equal(diagnostics.isProbe("call-1"), false);
  assert.equal(diagnostics.isProbe(undefined), false);

  assert.equal(diagnostics.redact("run failed\n   command: bash -c 'rm -rf /'  "), "run failed [redacted]");
  assert.equal(diagnostics.redact("token=abc Bearer xyz sk-live123 --password hunter2 API_KEY=s3cr3t"), "token=[redacted] Bearer [redacted] [redacted] --password [redacted] API_KEY=[redacted]");
  assert.equal(diagnostics.redact("x".repeat(400), 10), "xxxxxxxxxx…");
  // Ordinary `word: value` pairs must survive; only ENV_STYLE names are treated as secrets.
  assert.equal(diagnostics.redact('Use isolation: "worktree" (max 2), specify a separate cwd, or wait for completion.'),
    'Use isolation: "worktree" (max 2), specify a separate cwd, or wait for completion.');
  assert.equal(diagnostics.redact("bot_send polling stopped. wake_armed: true. End this turn."), "bot_send polling stopped. wake_armed: true. End this turn.");
  assert.equal(diagnostics.redact("PI_BOT_ROOT=C:/bots HOME=/home/x"), "PI_BOT_ROOT=[redacted] HOME=[redacted]");
  assert.equal(diagnostics.formatDiagnostic("shell-guard", "sync-sleep", "blocked sleep 60\ncommand: sleep 60"), "[shell-guard:sync-sleep] blocked sleep 60 [redacted]");

  const buffer = new diagnostics.DiagnosticBuffer();
  assert.equal(buffer.summary(), "本会话阻断/熔断 0 次");
  buffer.record("shell-guard", "scan", "find /", "mini-subagent-x-probe-1");
  assert.equal(buffer.history().length, 0, "probe calls are synthetic and never counted");
  for (let i = 0; i < 35; i++) buffer.record("shell-guard", "scan", `blocked ${i}`);
  buffer.record("mini-subagent", "poll_break", "[mini-subagent:poll_break] already formatted");
  const history = buffer.history();
  assert.equal(history.length, 30, "ring buffer");
  assert.equal(history[0], "[shell-guard:scan] blocked 6");
  assert.equal(history.at(-1), "[mini-subagent:poll_break] already formatted", "prefix is not doubled");
  assert.match(buffer.summary(), /^本会话阻断\/熔断 36 次，最近一次 \[mini-subagent:poll_break\] already formatted$/);
});

test("diagnostics redact Bearer tokens after any auth scheme and whole multi-line command blocks", () => {
  // Bearer <token> goes first, then `Authorization: Bearer ...` keeps its scheme but never the token; quotes stay paired.
  assert.equal(diagnostics.redact("Authorization: Bearer abc.def"), "Authorization: Bearer [redacted]");
  assert.equal(diagnostics.redact('curl -H "Authorization: Bearer sk-abc.def" https://x/v1'), 'curl -H "Authorization: Bearer [redacted]" https://x/v1');
  assert.equal(diagnostics.redact("authorization=Basic dXNlcjpwYXNz"), "authorization=Basic [redacted]");
  assert.equal(diagnostics.redact("Bearer eyJhbGciOi.abc.def-ghi"), "Bearer [redacted]");
  assert.equal(diagnostics.redact("Bearer token-abc123"), "Bearer [redacted]", "token-prefixed values are still secrets");
  assert.equal(diagnostics.redact("Bearer token.abc.def"), "Bearer [redacted]", "dotted token.* values are still secrets");
  assert.equal(diagnostics.redact("send a Bearer token."), "send a Bearer token.", "sentence-ending prose survives");
  assert.equal(diagnostics.redact("password='abc123"), "password=[redacted]", "unclosed single-quoted secret is redacted");
  assert.equal(diagnostics.redact('password="abc123'), "password=[redacted]", "unclosed double-quoted secret is redacted");
  assert.equal(diagnostics.redact("use a Bearer token in the header"), "use a Bearer token in the header", "prose survives");
  assert.equal(diagnostics.redact("-H \"X-Api-Key: abc\" -H \"Authorization: Bearer a.b.c\""), "-H \"X-Api-Key: [redacted]\" -H \"Authorization: Bearer [redacted]\"");

  // Command blocks swallow their continuation lines (indented, after \\ ` | && ||, open quote, or one/many heredocs); later prose survives.
  assert.equal(diagnostics.redact("command: npm install\nSECRET=abc second line\nthird line"), "[redacted] SECRET=[redacted] second line third line");
  assert.equal(diagnostics.redact("command: npm test\nExit code 1"), "[redacted] Exit code 1");
  assert.equal(diagnostics.redact("argv: --verbose\n  --secret=abc\nnext: yaml"), "[redacted] next: yaml");
  assert.equal(diagnostics.redact("cmd: echo a &&\n  echo b\ndone"), "[redacted] done");
  assert.equal(diagnostics.redact("command: Write-Host `\nsecret_arg\nsurvives"), "[redacted] survives", "PowerShell backtick continuation");
  assert.equal(diagnostics.redact("cmd: bash -c 'echo a\necho b'\nexit 1"), "[redacted] exit 1");
  assert.equal(diagnostics.redact("cmd: echo \"a\nb\"\nexit 2"), "[redacted] exit 2");
  assert.equal(diagnostics.redact("command: echo \"don't fail\"\nnext line survives"), "[redacted] next line survives", "apostrophe inside double quotes does not leave the block open");
  assert.equal(diagnostics.redact("command: cat <<EOF\nabc123\nEOF\nafter heredoc"), "[redacted] after heredoc", "heredoc body is redacted");
  assert.equal(diagnostics.redact("command: cat <<'EOF'\nabc123\nEOF\nafter quoted heredoc"), "[redacted] after quoted heredoc", "quoted heredoc body is redacted");
  assert.equal(diagnostics.redact("command: cat <<EOF\n  EOF\nabc123\nEOF\nafter"), "[redacted] after", "plain <<EOF ignores indented EOF delimiter");
  assert.equal(diagnostics.redact("command: cat <<-EOF\n\tabc123\n\tEOF\nafter"), "[redacted] after", "<<-EOF strips leading tabs on delimiter");
  assert.equal(diagnostics.redact("command: cat <<A <<B\nx\nA\nsecret\nB\nafter"), "[redacted] after", "multi-heredoc consumes all bodies in order");
  assert.equal(diagnostics.redact("command: cat <<'END.DATA'\nsecret\nEND.DATA\nafter"), "[redacted] after", "quoted dotted heredoc delimiter is supported");
  assert.equal(diagnostics.redact("command: cat <<< 'hi'\nafter"), "[redacted] after", "here-string <<< does not swallow following lines");
  assert.equal(diagnostics.redact('ERROR: token="abc123"'), "ERROR: token=[redacted]", "uppercase ERROR: prefix never swallows inner quoted token");
  assert.equal(diagnostics.redact("ERROR: --password abc123"), "ERROR: --password [redacted]", "uppercase ERROR: prefix never swallows inner CLI secret flag");
  assert.equal(diagnostics.redact("command: ls\n\nnot indented after blank"), "[redacted] not indented after blank");
  assert.equal(diagnostics.redact("before\r\ncommand: dir /s\r\nafter"), "before [redacted] after");

  // Linear-time guard against catastrophic regex backtracking on long repetitive runs.
  const t0 = performance.now();
  diagnostics.redact("a".repeat(8000));
  diagnostics.redact("key".repeat(3000));
  diagnostics.redact("A".repeat(8000));
  assert.ok(performance.now() - t0 < 50, "redact stays linear on 8k-char repetitive inputs");
});

// ---------------------------------------------------------- prompt-section

test("applyPromptSection uses the cache-friendly sections slot and falls back to idempotent XML", () => {
  const sectioned: any = { systemPromptOptions: { sections: { existing: "keep" } } };
  assert.equal(applyPromptSection(sectioned, "pi_bot_coordinator", "policy v1"), undefined);
  assert.deepEqual(sectioned.systemPromptOptions.sections, { existing: "keep", pi_bot_coordinator: "policy v1" });
  applyPromptSection(sectioned, "pi_bot_coordinator", "policy v2");
  assert.equal(sectioned.systemPromptOptions.sections.pi_bot_coordinator, "policy v2");

  const forced: any = { systemPrompt: "base", systemPromptOptions: { forceSystemPrompt: true, sections: {} } };
  let result = applyPromptSection(forced, "pi_bot_worker", "v1");
  assert.equal(result.systemPrompt, "base\n\n<pi_bot_worker>\nv1\n</pi_bot_worker>");
  result = applyPromptSection({ ...forced, systemPrompt: result.systemPrompt }, "pi_bot_worker", "v2");
  assert.equal(result.systemPrompt, "base\n\n<pi_bot_worker>\nv2\n</pi_bot_worker>", "replaces instead of appending");
  assert.equal(applyPromptSection({}, "k", "v").systemPrompt, "\n\n<k>\nv\n</k>");
});

test("detectActiveCapabilities reports hint-level capabilities from the active tool list", () => {
  const pi = (names: string[]) => ({ getActiveTools: () => names }) as any;
  assert.deepEqual(detectActiveCapabilities(pi([])), { hasFff: false, hasShellTask: false, hasMiniSubagent: false, hasPiBot: false });
  assert.deepEqual(detectActiveCapabilities(pi(["fffind", "ffgrep", "shell_task", "agent_spawn", "agent_status", "bot_manage", "bot_inbox"])),
    { hasFff: true, hasShellTask: true, hasMiniSubagent: true, hasPiBot: true });
  assert.deepEqual(detectActiveCapabilities(pi(["fffind", "agent_spawn"])), { hasFff: false, hasShellTask: false, hasMiniSubagent: false, hasPiBot: false }, "pairs must be complete");
  assert.equal(detectActiveCapabilities({} as any).hasShellTask, false);
});

// ------------------------------------------------- governance shared state

function createPiMock() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const pi = {
    on(event: string, handler: (event: any, ctx: any) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
  } as any;
  const fire = async (event: string, payload: Record<string, unknown> = {}, sessionId?: string) => {
    const ctx = { sessionManager: { getSessionId: () => sessionId ?? "session-a" } };
    let last: unknown;
    for (const handler of handlers.get(event) ?? []) last = await handler({ type: event, ...payload }, ctx);
    return last;
  };
  return { pi, fire };
}

test("governance state is per session, shared across double-evaluated modules, and reset only by real progress", async (t) => {
  const { pi, fire } = createPiMock();
  const access = registerGovernance(pi);
  assert.equal(registerGovernance(pi), access, "idempotent per pi instance");

  // A second module evaluation (ESM + jiti) must land on the same registry.
  const freshJiti = createJiti(import.meta.url, { alias });
  const reloaded = await freshJiti.import(pathToFileURL(path.join(sharedDir, "pi/governance.ts")).href) as any;
  const ctxA = { sessionManager: { getSessionId: () => "session-a" } } as any;
  const ctxB = { sessionManager: { getSessionId: () => "session-b" } } as any;
  assert.equal(reloaded.registerGovernance(pi)(ctxA), access(ctxA));
  assert.notEqual(access(ctxB), access(ctxA));

  const { polls, retries, diagnostics } = access(ctxA);
  const failTwice = () => { retries.recordFailure("bash:npm test", "Error: tests failed"); retries.recordFailure("bash:npm test", "Error: tests failed"); };
  const failThrice = () => { failTwice(); retries.recordFailure("bash:npm test", "Error: tests failed"); };
  assert.equal(polls.poll("shell_task", "t", "same"), "ok");
  assert.equal(polls.poll("shell_task", "t", "same"), "warn");
  assert.equal(polls.sleep(20), "ok");
  failThrice();
  assert.equal(retries.check("bash:npm test").blocked, true);

  await fire("before_agent_start", { messageType: "extension" });
  assert.equal(polls.poll("shell_task", "t", "same"), "break", "auto-wake turns keep the ledger");
  assert.equal(polls.sleep(10), "break");
  assert.equal(retries.check("bash:npm test").blocked, true, "...and the retry ledger");
  await fire("before_agent_start", { messageType: "user" });
  assert.equal(polls.poll("shell_task", "t", "same"), "ok", "new user input");
  assert.equal(polls.sleep(1), "ok");
  assert.equal(retries.check("bash:npm test").blocked, false, "...clears the retry ledger too");

  failThrice();
  await fire("tool_result", { toolName: "write", isError: true });
  assert.equal(polls.poll("shell_task", "t", "same"), "warn", "failed writes are not progress");
  assert.equal(retries.check("bash:npm test").blocked, true, "...for retries either");
  await fire("tool_result", { toolName: "write", isError: false, toolCallId: "mini-subagent-1-probe-7" });
  assert.equal(polls.poll("shell_task", "t", "same"), "break", "probe results are not progress");
  assert.equal(retries.check("bash:npm test").blocked, true);
  await fire("tool_result", { toolName: "edit", isError: false });
  assert.equal(polls.poll("shell_task", "t", "same"), "ok", "a successful edit is progress");
  assert.equal(retries.check("bash:npm test").blocked, false, "a green edit after red tests never trips the breaker");

  failThrice();
  await fire("input", { source: "extension" });
  assert.equal(polls.poll("shell_task", "t", "same"), "warn", "extension follow-ups do not reset");
  assert.equal(retries.check("bash:npm test").blocked, true);
  await fire("input", { source: "interactive" });
  assert.equal(polls.poll("shell_task", "t", "same"), "ok");
  assert.equal(retries.check("bash:npm test").blocked, false);

  diagnostics.record("pi-bot", "readonly", "blocked", "call-1");
  await fire("session_shutdown", {}, "session-b");
  assert.equal(access(ctxA).diagnostics.history().length, 1, "other sessions keep their state");
  const registry = (globalThis as any)[Symbol.for("my-pi-extensions.governance.v1")];
  await fire("session_shutdown", {}, "session-a");
  assert.equal(registry.sessions.has("session-a"), false, "shutdown drops the session state (access lazily recreates it)");
  assert.equal(registry.sessions.size, 0);
});

// ------------------------------------------------------ static boundaries

test("_shared/core depends only on Node builtins and itself; _shared/pi imports the SDK as types only", () => {
  const coreDir = path.join(sharedDir, "core");
  const piDir = path.join(sharedDir, "pi");
  for (const file of [...sourceFiles(coreDir), ...sourceFiles(piDir)]) {
    const source = fs.readFileSync(file, "utf8");
    const specs = [...source.matchAll(/^\s*import\s+(type\s+)?[^;]*?from\s+["']([^"']+)["']/gm)].map((match) => ({ typeOnly: !!match[1], spec: match[2] }));
    for (const { typeOnly, spec } of specs) {
      if (spec.startsWith("node:")) continue;
      if (file.startsWith(coreDir)) {
        assert.ok(spec.startsWith("./"), `${file}: core may only import Node builtins and sibling modules, got ${spec}`);
      } else if (spec === "@earendil-works/pi-coding-agent") {
        assert.ok(typeOnly, `${file}: the SDK must stay a type-only import`);
      } else {
        assert.ok(spec.startsWith("../core/"), `${file}: unexpected runtime dependency ${spec}`);
      }
      assert.notEqual(spec, "typebox", `${file}: _shared must not import typebox`);
    }
  }
  assert.deepEqual(fs.readdirSync(sharedDir).sort(), ["__tests__", "core", "pi", "worktree.ts"]);
  assert.equal(fs.existsSync(path.join(coreDir, "index.ts")), false, "no barrel in core");
  assert.equal(fs.existsSync(path.join(piDir, "index.ts")), false, "no barrel in pi");
});

test("extensions never import a sibling extension, and shell-guard's rules stay plugin-agnostic", () => {
  const names = ["shell-guard", "mini-subagent", "pi-bot", "context-trim", "file-outline"];
  for (const name of names) {
    for (const file of sourceFiles(path.join(extensionsDir, name))) {
      const source = fs.readFileSync(file, "utf8");
      for (const match of source.matchAll(/from\s+["'](\.\.?\/[^"']+)["']/g)) {
        const target = path.resolve(path.dirname(file), match[1]);
        for (const sibling of names) {
          if (sibling !== name) assert.ok(!target.startsWith(path.join(extensionsDir, sibling) + path.sep), `${file} imports sibling ${sibling}`);
        }
      }
    }
  }
  for (const file of ["scope-guard.ts", "guard-only.ts"]) {
    const source = fs.readFileSync(path.join(extensionsDir, "shell-guard", file), "utf8");
    assert.doesNotMatch(source, /mini-subagent|agent_status|agent_spawn|bot_manage|bot_send|pi-bot/, `${file} must not name another extension's tools`);
  }
  for (const file of sourceFiles(path.join(sharedDir, "pi"))) {
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /mini-subagent|pi-bot|shell-guard/, `${file} must stay extension-agnostic`);
  }
});

test("pi-bot dashboard.ts stays a pure Node process: its transitive imports never reach the SDK at runtime, typebox, or _shared/pi", () => {
  const graph = new Map<string, Array<{ spec: string; typeOnly: boolean; dynamic: boolean }>>();
  const visit = (file: string) => {
    if (graph.has(file)) return;
    assert.ok(fs.existsSync(file), `missing import target: ${file}`);
    const source = fs.readFileSync(file, "utf8");
    const edges: Array<{ spec: string; typeOnly: boolean; dynamic: boolean }> = [];
    for (const match of source.matchAll(/^\s*import\s+(type\s+)?[^;]*?\bfrom\s+["']([^"']+)["']/gm)) {
      edges.push({ spec: match[2], typeOnly: !!match[1], dynamic: false });
    }
    for (const match of source.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) edges.push({ spec: match[1], typeOnly: false, dynamic: false });
    for (const match of source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) edges.push({ spec: match[1], typeOnly: false, dynamic: true });
    graph.set(file, edges);
    for (const edge of edges) {
      if (!edge.spec.startsWith(".")) continue;
      const target = path.resolve(path.dirname(file), edge.spec);
      visit(fs.existsSync(target) ? target : `${target}.ts`);
    }
  };
  visit(path.join(extensionsDir, "pi-bot/dashboard.ts"));
  const reached = [...graph.keys()].map(file => path.relative(extensionsDir, file).replaceAll("\\", "/"));
  for (const expected of ["pi-bot/dashboard.ts", "pi-bot/store.ts", "pi-bot/hc-client.ts", "pi-bot/herdr-app-client.ts", "pi-bot/manager.ts", "_shared/worktree.ts"]) {
    assert.ok(reached.includes(expected), `dashboard graph must include ${expected}; got ${reached.join(", ")}`);
  }
  for (const [file, edges] of graph) {
    for (const edge of edges) {
      const label = `${path.relative(extensionsDir, file)} -> ${edge.spec}`;
      if (edge.spec === "@earendil-works/pi-coding-agent") assert.ok(edge.typeOnly && !edge.dynamic, `runtime SDK import: ${label}`);
      assert.notEqual(edge.spec, "typebox", `typebox import: ${label}`);
      const target = edge.spec.startsWith(".") ? path.resolve(path.dirname(file), edge.spec) : edge.spec;
      assert.ok(!target.startsWith(path.join(sharedDir, "pi") + path.sep), `_shared/pi reached from the pure-Node dashboard: ${label}`);
    }
  }
});

// --------------------------------------------------------- subset loading

test("each extension registers standalone, and all three share one governance ledger per session", async (t) => {
  const agentDir = tempDir(t, "gov-agent-");
  withEnv(t, { PI_CODING_AGENT_DIR: agentDir, PI_BOT_ROOT: path.join(agentDir, "bots"), HC_TERMINAL_ID: undefined, PI_MINI_SUBAGENT_WT_DIR: path.join(agentDir, "wt") });

  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const tools = new Map<string, any>();
  const pi = {
    on(event: string, handler: (event: any, ctx: any) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(definition: any) { tools.set(definition.name, definition); },
    registerCommand() {},
    sendMessage() {},
    getActiveTools: () => [...tools.keys()],
    getAllTools: () => [],
  } as any;
  const fire = async (event: string, payload: Record<string, unknown> = {}) => {
    const ctx = { cwd: agentDir, hasUI: false, sessionManager: { getSessionId: () => "shared-session" }, ui: { notify() {}, setStatus() {} } };
    const results: unknown[] = [];
    for (const handler of handlers.get(event) ?? []) results.push(await handler({ type: event, ...payload }, ctx));
    return results;
  };

  const shellGuard = await jiti.import(pathToFileURL(path.join(extensionsDir, "shell-guard/index.ts")).href) as any;
  const { mergeConfig } = await jiti.import(pathToFileURL(path.join(extensionsDir, "shell-guard/config.ts")).href) as any;
  shellGuard.registerShellGuard(pi, mergeConfig(undefined));
  const { registerBackgroundShell } = await jiti.import(pathToFileURL(path.join(extensionsDir, "shell-guard/background.ts")).href) as any;
  registerBackgroundShell(pi);
  (await jiti.import(pathToFileURL(path.join(extensionsDir, "mini-subagent/index.ts")).href) as any).default(pi);
  (await jiti.import(pathToFileURL(path.join(extensionsDir, "pi-bot/index.ts")).href) as any).default(pi, { enableWatchers: false });
  assert.deepEqual([...tools.keys()].sort(), ["agent_close", "agent_send", "agent_spawn", "agent_status", "bash", "bot_inbox", "bot_manage", "bot_send", "bot_task", "powershell", "shell_task"]);
  await fire("session_start", { reason: "startup" });

  const blocked = (await fire("tool_call", { toolName: "bash", toolCallId: "call-1", input: { command: "sleep 45" } })).find(result => (result as any)?.block) as any;
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /\[shell-guard:sync-sleep\]/);
  assert.match(blocked.reason, /shell_task/, "redirects to the active background tool");

  const registry = (globalThis as any)[Symbol.for("my-pi-extensions.governance.v1")];
  const state = registry.sessions.get("shared-session");
  assert.equal(state.diagnostics.history().filter((entry: string) => entry.startsWith("[shell-guard:")).length, 1);
  assert.equal(state.diagnostics.summary(), "本会话阻断/熔断 1 次，最近一次 " + state.diagnostics.history().at(-1));
  assert.equal(registry.sessions.size, 1, "three extensions, one session ledger");

  await fire("session_shutdown", { reason: "quit" });
  assert.equal(registry.sessions.has("shared-session"), false);
});

test("redactMultiline strips ANSI/BEL before redacting so colored secrets and heredocs never leak", async () => {
  const { redactMultiline, redact } = await jiti.import(pathToFileURL(path.join(sharedDir, "core/diagnostics.ts")).href) as any;
  const colored = "token\x1b[0m=abc123\n\x1b[31mAuthorization:\x1b[0m Bearer sec.456\nline0\r\ncommand: cat <<EOF\r\n\x1b[32mheredoc_secret\x1b[0m\r\nEOF\r\nsafe\x07line\x1b[31m!";
  const out = redactMultiline(colored, 20, 200);
  assert.doesNotMatch(out, /abc123|sec\.456|heredoc_secret|\x07|\x1b/);
  assert.match(out, /token=\[redacted\]/);
  assert.match(out, /Authorization: Bearer \[redacted\]/);
  assert.match(out, /line0/);
  assert.match(out, /safeline!/);
  assert.doesNotMatch(redact("token\x1b[0m=abc123"), /abc123/);
});
