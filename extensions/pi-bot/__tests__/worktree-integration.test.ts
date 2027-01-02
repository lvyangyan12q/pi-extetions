import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  BotStore,
  PiBotError,
} from "../store.ts";
import { PiBotManager } from "../manager.ts";
import * as sharedWorktree from "../../_shared/worktree.ts";
import * as legacyWorktree from "../../mini-subagent/worktree.ts";
import { setupTempBotRoot } from "./test-utils.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createRepo(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bot-wt-repo-"));
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });
  git(root, "init", "-q");
  git(root, "config", "user.name", "pi-bot-test");
  git(root, "config", "user.email", "pi-bot-test@example.invalid");
  git(root, "config", "core.autocrlf", "false");
  git(root, "config", "extensions.worktreeConfig", "true");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "README.md"), "root readme\n");
  fs.writeFileSync(path.join(root, "src", "keep.txt"), "keep at base\n");
  fs.writeFileSync(path.join(root, ".gitignore"), "ignored.log\noutputs/\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "base");
  // Match the manager's native canonical form so 8.3 short TEMP aliases compare equal.
  return fs.realpathSync.native(root);
}

function makeTempBase(t: TestContext, prefix = "pi-bot-wt-base-"): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });
  return fs.realpathSync(base);
}

function setEnv(t: TestContext, name: string, value: string | undefined): void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

function createFakeHc() {
  const state = {
    coreId: "core-1",
    terminals: new Map<string, any>(),
    ops: [] as string[],
    killed: new Set<string>(),
    getAfterKill: new Map<string, number>(),
    getAfterKillAtRm: new Map<string, number>(),
    runCalls: [] as Array<{ id: string; params: any }>,
    failRunOnce: false,
    onRm: null as ((id: string) => void) | null,
    runCount: 0,
    labels: [] as Array<{ target: string; labels: Record<string, string> }>,
  };
  const hc: any = {
    terminalId: "term_coord",
    async assertGate() {
      return { core: { id: state.coreId }, version: "0.1.23", live: 1 };
    },
    async serverStatus() {
      return { core: { id: state.coreId }, version: "0.1.23", live: 1, raw: {} };
    },
    async ls() {
      return { terminals: Array.from(state.terminals.values()) };
    },
    async get(target: string) {
      const terminal = state.terminals.get(target);
      if (!terminal) throw new PiBotError(`terminal not found: ${target}`, "not_found");
      if (state.killed.has(target)) {
        const count = (state.getAfterKill.get(target) ?? 0) + 1;
        state.getAfterKill.set(target, count);
        if (count >= 2) terminal.state = "finished";
      }
      return { ...terminal, status: "idle" };
    },
    async run(params: any) {
      if (state.failRunOnce) {
        state.failRunOnce = false;
        throw new PiBotError("simulated hc run failure", "hc_error");
      }
      state.runCount++;
      const id = `term_bot_${state.runCount}`;
      const labels = { ...params.labels };
      state.terminals.set(id, {
        address: id,
        state: "live",
        status: { app: "pi", state: "idle" },
        labels,
      });
      state.runCalls.push({ id, params });
      return { terminal_id: id, address: id, raw: { address: id } };
    },
    async kill(target: string) {
      state.ops.push(`kill:${target}`);
      state.killed.add(target);
      const terminal = state.terminals.get(target);
      if (terminal) terminal.state = "live";
    },
    async rm(target: string) {
      state.ops.push(`rm:${target}`);
      state.getAfterKillAtRm.set(target, state.getAfterKill.get(target) ?? 0);
      if (state.onRm) state.onRm(target);
    },
    async label(target: string, labels: Record<string, string>) {
      state.labels.push({ target, labels });
      return {};
    },
    async send() {
      return {};
    },
    async read() {
      return { output: "" };
    },
  };
  return { hc, state };
}

function createFakeHerdr() {
  const state = {
    spaces: [] as Array<{ id: string; name: string }>,
    spaceNewPayloads: [] as any[],
    seq: 0,
  };
  const herdr: any = {
    async checkAvailability() {
      return { available: true, version: "0.1.21" };
    },
    async availability() {
      return { available: true, version: "0.1.21" };
    },
    async status() {
      return { ok: true, available: true };
    },
    async ls() {
      return { ok: true, available: true, spaces: state.spaces };
    },
    async spaceNew(payload: any) {
      state.seq++;
      const id = `sp_${state.seq}`;
      state.spaceNewPayloads.push(payload);
      state.spaces.push({ id, name: payload.name });
      return {
        ok: true,
        available: true,
        space: id,
        tab: `tab_${state.seq}`,
        terminal: `term_ctrl_${state.seq}`,
      };
    },
    async spaceClose(id: string) {
      state.spaces = state.spaces.filter((s) => s.id !== id);
      return { ok: true, available: true };
    },
    async spaceSelect() {
      return { ok: true, available: true };
    },
    async tabSelect() {
      return { ok: true, available: true };
    },
    async agentFocus() {
      return { ok: true, available: true };
    },
  };
  return { herdr, state };
}

function setupWorktreeManager(t: TestContext, base: string) {
  setEnv(t, "PI_BOT_WT_DIR", base);
  const root = setupTempBotRoot(t, "pi-bot-wt-root-");
  const repo = createRepo(t);
  let nowMs = 2_000_000_000;
  const store = new BotStore({ root, now: () => nowMs });
  const hcMock = createFakeHc();
  const herdrMock = createFakeHerdr();
  const env: NodeJS.ProcessEnv = {
    HC_TERMINAL_ID: "term_coord",
    HC_TERMINAL_SOCKET: "sock",
  };
  const makeManager = () =>
    new PiBotManager({
      store,
      hc: hcMock.hc,
      herdrApp: herdrMock.herdr,
      env,
      cwd: repo,
      now: () => nowMs,
      identity: {
        kind: "coordinator",
        team: "",
        member: "coordinator",
        can_spawn: true,
        terminal_id: "term_coord",
      },
      killPollIntervalMs: 1,
      killWaitTimeoutMs: 500,
    });
  const manager = makeManager();
  return { root, repo, store, hcMock, herdrMock, env, manager, makeManager };
}

test("shared worktree module parameterizes envVar and mini-subagent re-exports stay compatible", async (t) => {
  const repo = createRepo(t);
  const base = makeTempBase(t, "pi-bot-wt-shared-");
  setEnv(t, "PI_BOT_WT_DIR", base);

  assert.equal(legacyWorktree.WORKTREE_ENV, "PI_MINI_SUBAGENT_WT_DIR");
  assert.equal(legacyWorktree.createWorktree, sharedWorktree.createWorktree);
  assert.equal(legacyWorktree.inspectWorktree, sharedWorktree.inspectWorktree);
  assert.equal(legacyWorktree.cleanupWorktreeAuto, sharedWorktree.cleanupWorktreeAuto);
  assert.equal(legacyWorktree.removeWorktreeExplicit, sharedWorktree.removeWorktreeExplicit);
  assert.equal(legacyWorktree.getWorktreeBaseForTest, sharedWorktree.getWorktreeBaseForTest);
  assert.equal(typeof legacyWorktree.createWorktree, "function");

  assert.equal(
    sharedWorktree.getWorktreeBaseForTest(repo, "PI_BOT_WT_DIR"),
    path.resolve(base),
  );
  const created = await sharedWorktree.createWorktree({
    cwd: repo,
    envVar: "PI_BOT_WT_DIR",
  });
  assert.equal(path.dirname(created.worktree_path), base);
  assert.equal(created.base_head, git(repo, "rev-parse", "HEAD"));
  assert.equal(fs.existsSync(created.worktree_path), true);
  const cleaned = await sharedWorktree.cleanupWorktreeAuto(
    created.worktree_path,
    created.base_head,
  );
  assert.equal(cleaned.removed, true);
  assert.equal(fs.existsSync(created.worktree_path), false);
});

test("worktree start persists 4 fields, runs hc with child_cwd, and clean stop waits for finished then cleans after rm", async (t) => {
  const base = makeTempBase(t);
  const f = setupWorktreeManager(t, base);
  await f.manager.initTeam({ action: "init_team", team: "default" });
  const baseHead = git(f.repo, "rev-parse", "HEAD");
  const started = await f.manager.startBot({
    action: "start",
    team: "default",
    name: "coder",
    mode: "edit",
    isolation: "worktree",
    cwd: path.join(f.repo, "src"),
  });
  assert.equal(started.bot?.status, "live");
  const record = f.store.readTeam("default")!.bots.coder;
  assert.equal(record.isolation, "worktree");
  assert.ok(record.worktree_path);
  assert.ok(path.dirname(record.worktree_path).startsWith(base));
  assert.equal(fs.existsSync(record.worktree_path), true);
  assert.ok(record.child_cwd);
  assert.equal(path.basename(record.child_cwd!), "src");
  assert.equal(fs.existsSync(record.child_cwd!), true);
  assert.equal(record.base_head, baseHead);
  assert.equal(record.repo_root, f.repo);
  const runCall = f.hcMock.state.runCalls.at(-1)!;
  assert.equal(runCall.params.cwd, record.child_cwd);
  assert.equal(runCall.params.cwd === record.worktree_path, false);
  assert.equal(runCall.params.labels.pi_bot_managed, "true");

  // Simulate Coordinator restart using the persisted four fields.
  const restarted = f.makeManager();
  let worktreeExistsAtRm: boolean | null = null;
  f.hcMock.state.onRm = () => {
    worktreeExistsAtRm = fs.existsSync(record.worktree_path!);
  };
  const stopped = await restarted.stopBot({ action: "stop", team: "default", name: "coder" });
  assert.deepEqual(stopped.retained_worktrees, []);
  const target = runCall.id;
  assert.deepEqual(
    f.hcMock.state.ops.filter((op) => op === `kill:${target}` || op === `rm:${target}`),
    [`kill:${target}`, `rm:${target}`],
  );
  assert.ok((f.hcMock.state.getAfterKillAtRm.get(target) ?? 0) >= 2);
  assert.equal(worktreeExistsAtRm, true);
  assert.equal(fs.existsSync(record.worktree_path!), false);
  const after = f.store.readTeam("default")!.bots.coder;
  assert.equal(after.status, "stopped");
  assert.equal(after.worktree_path, null);
  assert.equal(after.child_cwd, null);
  assert.equal(after.base_head, null);
  assert.equal(after.repo_root, null);
});

test("start failure after createWorktree rolls back the newly created worktree and placeholder", async (t) => {
  const base = makeTempBase(t);
  const f = setupWorktreeManager(t, base);
  await f.manager.initTeam({ action: "init_team", team: "default" });
  assert.deepEqual(fs.readdirSync(base), []);
  f.hcMock.state.failRunOnce = true;
  await assert.rejects(
    () =>
      f.manager.startBot({
        action: "start",
        team: "default",
        name: "coder",
        isolation: "worktree",
        cwd: f.repo,
      }),
    /simulated hc run failure/,
  );
  assert.equal(f.store.readTeam("default")!.bots.coder, undefined);
  assert.deepEqual(fs.readdirSync(base), []);
});

test("stop retains dirty/untracked/ignored/committed/locked worktrees, explicit remove clears stopped tree, and all/close_team reject remove_worktree", async (t) => {
  const base = makeTempBase(t);
  const f = setupWorktreeManager(t, base);
  await f.manager.initTeam({ action: "init_team", team: "default" });

  const startBot = async (name: string) => {
    const res = await f.manager.startBot({
      action: "start",
      team: "default",
      name,
      mode: "edit",
      isolation: "worktree",
      cwd: f.repo,
    });
    assert.equal(res.bot?.status, "live");
    return f.store.readTeam("default")!.bots[name];
  };

  // Dirty tracked changes retained with diff_stat.
  const dirty = await startBot("dirty");
  fs.writeFileSync(path.join(dirty.worktree_path!, "README.md"), "dirty change\n");
  let result = await f.manager.stopBot({ action: "stop", team: "default", name: "dirty" });
  assert.equal(result.retained_worktrees?.length, 1);
  assert.equal(result.retained_worktrees![0].bot, "dirty");
  assert.equal(result.retained_worktrees![0].dirty, true);
  assert.match(result.retained_worktrees![0].diff_stat, /README\.md/);
  assert.equal(result.retained_worktrees![0].worktree_path, dirty.worktree_path);
  assert.equal(fs.existsSync(dirty.worktree_path!), true);
  assert.equal(f.store.readTeam("default")!.bots.dirty.worktree_path, dirty.worktree_path);

  // Untracked and ignored files retain the worktree.
  const untracked = await startBot("untracked");
  fs.writeFileSync(path.join(untracked.worktree_path!, "new-file.txt"), "new\n");
  fs.writeFileSync(path.join(untracked.worktree_path!, "ignored.log"), "ignored\n");
  result = await f.manager.stopBot({ action: "stop", team: "default", name: "untracked" });
  assert.equal(result.retained_worktrees?.length, 1);
  assert.equal(result.retained_worktrees![0].dirty, true);
  assert.equal(fs.existsSync(untracked.worktree_path!), true);

  // New commit beyond baseHead is retained.
  const committed = await startBot("committed");
  fs.writeFileSync(path.join(committed.worktree_path!, "README.md"), "commit change\n");
  git(committed.worktree_path!, "add", "README.md");
  git(committed.worktree_path!, "commit", "-q", "-m", "worktree commit");
  result = await f.manager.stopBot({ action: "stop", team: "default", name: "committed" });
  assert.equal(result.retained_worktrees?.length, 1);
  assert.equal(result.retained_worktrees![0].bot, "committed");
  assert.match(result.retained_worktrees![0].diff_stat, /README\.md/);
  assert.equal(fs.existsSync(committed.worktree_path!), true);

  // Locked clean worktree is retained.
  const locked = await startBot("locked");
  git(f.repo, "worktree", "lock", locked.worktree_path!);
  result = await f.manager.stopBot({ action: "stop", team: "default", name: "locked" });
  assert.equal(result.retained_worktrees?.length, 1);
  assert.equal(result.retained_worktrees![0].bot, "locked");
  assert.equal(fs.existsSync(locked.worktree_path!), true);
  git(f.repo, "worktree", "unlock", locked.worktree_path!);

  // remove_worktree=true forbids name='all' and close_team, without touching trees.
  await assert.rejects(
    () => f.manager.stopBot({ action: "stop", team: "default", name: "all", remove_worktree: true }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  await assert.rejects(
    () => f.manager.closeTeam({ action: "close_team", team: "default", remove_worktree: true }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  assert.equal(fs.existsSync(dirty.worktree_path!), true);

  // Explicit remove on an already stopped bot skips hc kill/rm and clears fields.
  const opsBefore = [...f.hcMock.state.ops];
  const explicit = await f.manager.stopBot({
    action: "stop",
    team: "default",
    name: "dirty",
    remove_worktree: true,
  });
  assert.deepEqual(f.hcMock.state.ops, opsBefore);
  assert.deepEqual(explicit.retained_worktrees, []);
  assert.equal(fs.existsSync(dirty.worktree_path!), false);
  const cleared = f.store.readTeam("default")!.bots.dirty;
  assert.equal(cleared.worktree_path, null);
  assert.equal(cleared.child_cwd, null);
  assert.equal(cleared.base_head, null);
  assert.equal(cleared.repo_root, null);

  // Whitespace-safe removal for other retained trees keeps test cleanup deterministic.
  for (const name of ["untracked", "committed", "locked"]) {
    await f.manager.stopBot({
      action: "stop",
      team: "default",
      name,
      remove_worktree: true,
    });
  }
});

test("close_team retains a dirty worktree and stop remove_worktree can clean it on the closed team", async (t) => {
  const base = makeTempBase(t);
  const f = setupWorktreeManager(t, base);
  await f.manager.initTeam({ action: "init_team", team: "default" });
  await f.manager.startBot({
    action: "start",
    team: "default",
    name: "dirty",
    mode: "edit",
    isolation: "worktree",
    cwd: f.repo,
  });
  const worktreePath = f.store.readTeam("default")!.bots.dirty.worktree_path!;
  fs.writeFileSync(path.join(worktreePath, "README.md"), "dirty closed-team worktree\n");

  const closed = await f.manager.closeTeam({ action: "close_team", team: "default" });
  assert.equal(closed.ok, true);
  assert.equal(closed.retained_worktrees?.length, 1);
  assert.equal(closed.retained_worktrees![0].bot, "dirty");
  assert.equal(closed.retained_worktrees![0].dirty, true);
  assert.equal(fs.existsSync(worktreePath), true);
  let team = f.store.readTeam("default")!;
  assert.equal(team.status, "closed");
  assert.equal(team.bots.dirty.status, "stopped");
  assert.equal(team.bots.dirty.worktree_path, worktreePath);

  // Closed team still rejects default stop without explicit worktree removal.
  await assert.rejects(
    () => f.manager.stopBot({ action: "stop", team: "default", name: "dirty" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  assert.equal(fs.existsSync(worktreePath), true);

  const opsBefore = [...f.hcMock.state.ops];
  const cleaned = await f.manager.stopBot({
    action: "stop",
    team: "default",
    name: "dirty",
    remove_worktree: true,
  });
  assert.deepEqual(f.hcMock.state.ops, opsBefore);
  assert.deepEqual(cleaned.retained_worktrees, []);
  assert.equal(fs.existsSync(worktreePath), false);
  team = f.store.readTeam("default")!;
  assert.equal(team.status, "closed");
  assert.equal(team.bots.dirty.worktree_path, null);
  assert.equal(team.bots.dirty.child_cwd, null);
  assert.equal(team.bots.dirty.base_head, null);
  assert.equal(team.bots.dirty.repo_root, null);
});

test("worktree hardening accepts ..cache paths, refuses redirected explicit removal, and fails closed on git probe errors", async (t) => {
  const repo = createRepo(t);
  const base = makeTempBase(t, "pi-bot-wt-hardening-");
  setEnv(t, "PI_BOT_WT_DIR", base);

  // Directory "..cache" must be considered inside the repo (not confused with "..").
  fs.mkdirSync(path.join(repo, "..cache"), { recursive: true });
  fs.writeFileSync(path.join(repo, "..cache", "x.txt"), "x\n");
  git(repo, "add", "-f", "..cache");
  git(repo, "commit", "-q", "-m", "add ..cache");
  const cacheWt = await sharedWorktree.createWorktree({
    cwd: path.join(repo, "..cache"),
    envVar: "PI_BOT_WT_DIR",
  });
  assert.equal(path.basename(cacheWt.child_cwd), "..cache");

  // A redirected removal must never delete another registered worktree.
  const linkPath = `${cacheWt.worktree_path}-link`;
  fs.symlinkSync(
    cacheWt.worktree_path,
    linkPath,
    process.platform === "win32" ? "junction" : "dir",
  );
  const removedViaLink = await sharedWorktree.removeWorktreeExplicit(linkPath, repo);
  assert.equal(removedViaLink.removed, false);
  assert.equal(fs.existsSync(cacheWt.worktree_path), true);
  assert.equal((await sharedWorktree.removeWorktreeExplicit(cacheWt.worktree_path, repo, "old")).removed, false);
  assert.equal((await sharedWorktree.removeWorktreeExplicit(cacheWt.worktree_path, repo, cacheWt.worktree_identity)).removed, true);
  try {
    fs.unlinkSync(linkPath);
  } catch {
    try {
      fs.rmdirSync(linkPath);
    } catch {
      // best effort cleanup of test link
    }
  }

  // Failed git status must fail closed as dirty and cleanup must retain the tree.
  const statusWt = await sharedWorktree.createWorktree({ cwd: repo, envVar: "PI_BOT_WT_DIR" });
  const indexPath = git(
    statusWt.worktree_path,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "index",
  );
  const originalIndex = fs.readFileSync(indexPath);
  fs.writeFileSync(indexPath, "corrupted index");
  try {
    const inspected = await sharedWorktree.inspectWorktree(statusWt.worktree_path, statusWt.base_head);
    assert.equal(inspected.dirty, true);
    const cleanup = await sharedWorktree.cleanupWorktreeAuto(statusWt.worktree_path, statusWt.base_head);
    assert.equal(cleanup.removed, false);
    assert.equal(cleanup.retained, true);
  } finally {
    fs.writeFileSync(indexPath, originalIndex);
  }
  const removedAfterRestore = await sharedWorktree.removeWorktreeExplicit(statusWt.worktree_path, repo);
  assert.equal(removedAfterRestore.removed, true);

  // Failed rev-parse --git-path probe must report in_progress=true.
  const inProgress = await sharedWorktree.hasInProgressOperation(
    statusWt.worktree_path,
    async () => ({ code: 1, stdout: "", stderr: "probe failed" }),
  );
  assert.equal(inProgress, true);
});

test("post-launch rollback preserves worktree and crashes bot with terminal id when kill fails", async (t) => {
  const base = makeTempBase(t, "pi-bot-wt-postfail-");
  const f = setupWorktreeManager(t, base);
  await f.manager.initTeam({ action: "init_team", team: "default" });
  const originalRun = f.hcMock.hc.run.bind(f.hcMock.hc);
  let marker = "";
  let runTerminalId = "";
  let attemptedKill = false;
  f.hcMock.hc.run = async (params: any) => {
    const result = await originalRun(params);
    runTerminalId = result.terminal_id;
    marker = path.join(params.cwd, "uncommitted.txt");
    fs.writeFileSync(marker, "synthetic work");
    const restoreUpdate = f.store.updateTeam.bind(f.store);
    let injected = false;
    (f.store as any).updateTeam = (...args: any[]) => {
      if (!injected) {
        injected = true;
        (f.store as any).updateTeam = restoreUpdate;
        throw new Error("synthetic post-launch failure");
      }
      return restoreUpdate(...args);
    };
    return result;
  };
  f.hcMock.hc.kill = async () => {
    attemptedKill = true;
    throw new Error("synthetic kill failure");
  };

  await assert.rejects(
    () =>
      f.manager.startBot({
        action: "start",
        team: "default",
        name: "testbot",
        isolation: "worktree",
        cwd: f.repo,
      }),
    /synthetic post-launch failure/,
  );
  assert.equal(attemptedKill, true);
  assert.ok(runTerminalId);
  assert.ok(marker);
  assert.equal(fs.existsSync(marker), true);
  const bot = f.store.readTeam("default")!.bots.testbot;
  assert.equal(bot.status, "cleanup_pending");
  assert.equal(bot.terminal_id, runTerminalId);
  assert.equal(bot.isolation, "worktree");
  assert.ok(bot.worktree_path);
  assert.ok(bot.child_cwd);
  assert.ok(bot.base_head);
  assert.ok(bot.repo_root);
  assert.equal(fs.existsSync(bot.worktree_path!), true);
});

test("post-launch rollback with successful kill uses auto cleanup and preserves dirty worker files", async (t) => {
  const base = makeTempBase(t, "pi-bot-wt-postdirty-");
  const f = setupWorktreeManager(t, base);
  await f.manager.initTeam({ action: "init_team", team: "default" });
  const originalRun = f.hcMock.hc.run.bind(f.hcMock.hc);
  let marker = "";
  let runTerminalId = "";
  f.hcMock.hc.run = async (params: any) => {
    const result = await originalRun(params);
    runTerminalId = result.terminal_id;
    marker = path.join(params.cwd, "uncommitted.txt");
    fs.writeFileSync(marker, "worker dirty file");
    const restoreUpdate = f.store.updateTeam.bind(f.store);
    let injected = false;
    (f.store as any).updateTeam = (...args: any[]) => {
      if (!injected) {
        injected = true;
        (f.store as any).updateTeam = restoreUpdate;
        throw new Error("synthetic post-launch failure");
      }
      return restoreUpdate(...args);
    };
    return result;
  };

  await assert.rejects(
    () =>
      f.manager.startBot({
        action: "start",
        team: "default",
        name: "testbot",
        isolation: "worktree",
        cwd: f.repo,
      }),
    /synthetic post-launch failure/,
  );
  assert.ok(runTerminalId);
  assert.equal(f.hcMock.state.killed.has(runTerminalId), true);
  assert.ok(marker);
  assert.equal(fs.existsSync(marker), true);
  const bot = f.store.readTeam("default")!.bots.testbot;
  assert.equal(bot.status, "stopped");
  assert.ok(bot.worktree_path);
  assert.equal(fs.existsSync(bot.worktree_path!), true);
});

test("unknown launch probes hc.ls by pi_bot_instance and kills the orphan terminal", async (t) => {
  const base = makeTempBase(t);
  const f = setupWorktreeManager(t, base);
  await f.manager.initTeam({ action: "init_team", team: "default" });
  const originalRun = f.hcMock.hc.run.bind(f.hcMock.hc);
  let launchedId = "";
  f.hcMock.hc.run = async (params: any) => {
    const result = await originalRun(params);
    launchedId = result.terminal_id;
    throw new Error("unknown launch outcome");
  };
  await assert.rejects(
    () =>
      f.manager.startBot({
        action: "start",
        team: "default",
        name: "orphan",
        mode: "readonly",
        cwd: f.repo,
      }),
    /unknown launch outcome/,
  );
  assert.ok(launchedId);
  assert.equal(f.hcMock.state.killed.has(launchedId), true);
  assert.equal(f.store.readTeam("default")!.bots.orphan, undefined);
});

test("reconcile cleanup_pending converges only after terminal is confirmed gone and cleans clean worktrees", async (t) => {
  const base = makeTempBase(t);
  const f = setupWorktreeManager(t, base);
  await f.manager.initTeam({ action: "init_team", team: "default" });
  const startWt = async (name: string) => {
    await f.manager.startBot({
      action: "start",
      team: "default",
      name,
      mode: "edit",
      isolation: "worktree",
      cwd: f.repo,
    });
    return f.store.readTeam("default")!.bots[name];
  };
  const clean = await startWt("clean");
  const dirty = await startWt("dirty");
  fs.writeFileSync(path.join(dirty.worktree_path!, "README.md"), "dirty\n");
  f.store.updateTeam("default", (current) => ({
    ...current!,
    bots: {
      ...current!.bots,
      clean: { ...current!.bots.clean, status: "cleanup_pending" },
      dirty: { ...current!.bots.dirty, status: "cleanup_pending" },
    },
  }));

  // Live terminals keep cleanup_pending occupied.
  await f.manager.teamStatus({ action: "status", team: "default" });
  let team = f.store.readTeam("default")!;
  assert.equal(team.bots.clean.status, "cleanup_pending");
  assert.equal(team.bots.dirty.status, "cleanup_pending");
  assert.equal(fs.existsSync(clean.worktree_path!), true);

  // Confirmed gone: clean worktree auto-cleans and clears fields; dirty tree is retained.
  f.hcMock.state.terminals.get(clean.terminal_id!)!.state = "finished";
  f.hcMock.state.terminals.get(dirty.terminal_id!)!.state = "finished";
  await f.manager.teamStatus({ action: "status", team: "default" });
  team = f.store.readTeam("default")!;
  assert.equal(team.bots.clean.status, "stopped");
  assert.equal(team.bots.clean.worktree_path, null);
  assert.equal(fs.existsSync(clean.worktree_path!), false);
  assert.equal(team.bots.dirty.status, "stopped");
  assert.equal(team.bots.dirty.worktree_path, dirty.worktree_path);
  assert.equal(fs.existsSync(dirty.worktree_path!), true);
});
