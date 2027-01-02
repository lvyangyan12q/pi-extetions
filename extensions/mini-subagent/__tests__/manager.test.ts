import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { delay, loadExtensionModule, waitFor } from "./test-utils.ts";

const { MiniSubagentManager, RESUME_MESSAGE, MINI_SUBAGENT_LIMITS } = await loadExtensionModule("../manager.ts");

type Deferred = { resolve: () => void; reject: (error: unknown) => void };

function createFakeSession() {
  const listeners: Array<(event: any) => void> = [];
  const pending: Deferred[] = [];
  const state = { messages: [] as any[] };
  const session: any = {
    state,
    prompts: [] as Array<{ text: string; options: any }>,
    aborts: 0,
    disposed: false,
    shutdownEvents: 0,
    usage: { tokens: 120, contextWindow: 1000, percent: 12 },
    extensionRunner: {
      emit: async (event: any) => {
        if (event?.type === "session_shutdown") session.shutdownEvents++;
      },
    },
    modelRuntime: { dispose: async () => {} },
    subscribe(listener: (event: any) => void) {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    emit(event: any) {
      for (const listener of [...listeners]) listener(event);
    },
    prompt(text: string, options: any) {
      session.prompts.push({ text, options });
      return new Promise<void>((resolve, reject) => pending.push({ resolve, reject }));
    },
    abort: async () => {
      session.aborts++;
    },
    dispose() {
      session.disposed = true;
    },
    getContextUsage() {
      return session.usage;
    },
    complete(text = "done", stopReason = "stop") {
      state.messages.push({ role: "assistant", content: [{ type: "text", text }], stopReason });
      const next = pending.shift();
      next?.resolve();
    },
    fail(error: unknown) {
      const next = pending.shift();
      next?.reject(error);
    },
  };
  return session;
}

function createFakeWorktree(path = "/virtual/worktree") {
  return {
    worktree_path: path,
    base_head: "base123",
    head: "base123",
    dirty: false,
    diff_stat: "",
    untracked_files: [] as string[],
    detached: true,
    in_progress: false,
    registered: true,
    locked: false,
    clean: true,
    child_cwd: path,
    repo_root: "/virtual/repo",
    relative_cwd: "",
    id: "abc123",
  };
}

function createHarness(overrides: Record<string, any> = {}) {
  const sessions: any[] = [];
  const children: any[] = [];
  const notifications: any[] = [];
  const activeCounts: number[] = [];
  const calls: Record<string, any[]> = { createRuntime: [], createWorktree: [], inspect: [], autoCleanup: [], explicitRemove: [] };
  let now = 1000;
  const manager = new MiniSubagentManager({
    readActivePiBotEditScopes: overrides.readActivePiBotEditScopes ?? (() => []),
    sendFollowUp: (summary: any) => notifications.push(summary),
    onActiveCountChange: (count: number) => activeCounts.push(count),
    createRuntime: async (options: any) => {
      calls.createRuntime.push(options);
      if (overrides.createRuntime) return overrides.createRuntime(options);
      const session = overrides.session ? overrides.session(options) : createFakeSession();
      sessions.push(session);
      const child = {
        session,
        modelRuntime: session.modelRuntime,
        loader: {},
        settingsManager: {},
        model: { provider: "p", id: "m" },
        thinking: "high",
        guards: {},
      };
      children.push(child);
      return child;
    },
    createWorktree: async (options: any) => {
      calls.createWorktree.push(options);
      return overrides.createWorktree ? overrides.createWorktree(options) : createFakeWorktree();
    },
    inspectWorktree: async (wtPath: string, baseHead: string) => {
      calls.inspect.push({ wtPath, baseHead });
      return overrides.inspectWorktree ? overrides.inspectWorktree(wtPath, baseHead) : createFakeWorktree(wtPath);
    },
    cleanupWorktreeAuto: async (wtPath: string, baseHead: string) => {
      calls.autoCleanup.push({ wtPath, baseHead });
      return overrides.cleanupWorktreeAuto ? overrides.cleanupWorktreeAuto(wtPath, baseHead) : { removed: true, retained: false };
    },
    removeWorktreeExplicit: async (wtPath: string, repoRoot: string) => {
      calls.explicitRemove.push({ wtPath, repoRoot });
      return overrides.removeWorktreeExplicit ? overrides.removeWorktreeExplicit(wtPath, repoRoot) : { removed: true, retained: false };
    },
    closeGraceMs: overrides.closeGraceMs ?? 30,
    now: () => {
      now += overrides.nowStep ?? 10;
      return now;
    },
  });
  const parent = {
    cwd: os.tmpdir(),
    model: { provider: "p", id: "m" },
    thinkingLevel: "high",
    settings: {},
    commands: [],
  };
  return { manager, sessions, children, notifications, activeCounts, calls, parent };
}

test("spawn returns starting immediately, transitions to running asynchronously, and finishes with context/log/notification", { timeout: 10000 }, async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = createHarness({
    createRuntime: async () => {
      await gate;
      const session = createFakeSession();
      h.sessions.push(session);
      return {
        session,
        modelRuntime: session.modelRuntime,
        loader: {},
        settingsManager: {},
        model: { provider: "magpie", id: "override" },
        thinking: "low",
        guards: {},
      };
    },
  });
  t.after(() => h.manager.shutdown());
  const spawned = h.manager.spawn({ role: "reviewer", prompt: "inspect this" }, h.parent);
  assert.equal(spawned.status, "starting");
  assert.equal(spawned.model, "p/m");
  assert.equal((await h.manager.status({ agent_id: spawned.agent_id })).status, "starting");
  assert.deepEqual(h.activeCounts.slice(-1), [1]);

  release();
  await waitFor(() => h.sessions.length === 1 && h.sessions[0].prompts.length === 1, 2000, "prompt called");
  assert.equal((await h.manager.status({ agent_id: spawned.agent_id })).status, "running");
  assert.equal(h.sessions[0].prompts[0].text, "inspect this");
  assert.deepEqual(h.sessions[0].prompts[0].options, { expandPromptTemplates: false });

  const session = h.sessions[0];
  session.emit({ type: "tool_execution_start", toolName: "read" });
  session.emit({ type: "turn_end" });
  session.emit({ type: "turn_end" });
  session.emit({ type: "compaction_end" });
  session.emit({ type: "tool_execution_end", toolName: "read", isError: false });
  session.complete("final answer");
  await waitFor(() => h.notifications.length === 1, 2000, "completion notification");
  const done = await h.manager.status({ agent_id: spawned.agent_id, include_log: true });
  assert.equal(done.status, "completed");
  assert.equal(done.result, "final answer");
  assert.equal(done.turns, 2);
  assert.equal(done.context_usage.tokens, 120);
  assert.equal(done.context_usage.context_window, 1000);
  assert.equal(done.context_usage.percent, 12);
  assert.equal(done.context_usage.compactions, 1);
  assert.match(done.log, /tool>read/);
  assert.deepEqual(h.notifications[0], { agent_id: spawned.agent_id, role: "reviewer", status: "completed", run_token: 1 });
  assert.equal(h.activeCounts.slice(-1)[0], 0);
});

test("enforces global/edit/worktree slot limits including starting state, and rolls back failed worktree startup", { timeout: 10000 }, async (t) => {
  let activeGate: Promise<void> = Promise.resolve();
  const h = createHarness({
    createRuntime: async () => {
      await activeGate;
      const session = createFakeSession();
      return {
        session, modelRuntime: session.modelRuntime, loader: {}, settingsManager: {},
        model: { provider: "p", id: "m" }, thinking: "high", guards: {},
      };
    },
  });
  t.after(() => h.manager.shutdown());
  const first = h.manager.spawn({ role: "e1", prompt: "e", mode: "edit" }, h.parent);
  assert.equal(first.status, "starting");
  await waitFor(() => h.activeCounts.includes(1));
  assert.throws(() => h.manager.spawn({ role: "e2", prompt: "e", mode: "edit" }, h.parent), /edit\+none/);
  assert.equal(h.manager.spawn({ role: "w1", prompt: "w", mode: "edit", isolation: "worktree" }, h.parent).status, "starting");
  assert.equal(h.manager.spawn({ role: "w2", prompt: "w", mode: "edit", isolation: "worktree" }, h.parent).status, "starting");
  assert.throws(() => h.manager.spawn({ role: "w3", prompt: "w", mode: "edit", isolation: "worktree" }, h.parent), /edit\+worktree/);
  assert.equal(h.manager.spawn({ role: "r1", prompt: "p1" }, h.parent).status, "starting");
  assert.throws(() => h.manager.spawn({ role: "r2", prompt: "r" }, h.parent), /active subagent limit/);
  assert.throws(() => h.manager.spawn({ role: "ro-w", prompt: "x", mode: "readonly", isolation: "worktree" }, h.parent), /readonly.*worktree/i);

  const failing = createHarness({
    createRuntime: async () => { throw new Error("runtime boom"); },
  });
  t.after(() => failing.manager.shutdown());
  const failed = failing.manager.spawn({ role: "bad", prompt: "x", mode: "edit", isolation: "worktree", notify_on_exit: false }, failing.parent);
  await waitFor(() => failing.activeCounts.at(-1) === 0, 2000, "failed slot release");
  const status = await failing.manager.status({ agent_id: failed.agent_id });
  assert.equal(status.status, "failed");
  assert.match(status.error, /runtime boom/);
  assert.equal(failing.calls.autoCleanup.length, 1);
  assert.equal(status.worktree_removed, true);
  assert.equal(failing.notifications.length, 0);
});

test("edit+none conflicts within a Git checkout or overlapping directories, allowing linked worktrees", { timeout: 10000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mini-subagent-write-scope-"));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  const repoA = path.join(root, "repo-a");
  const repoASub = path.join(repoA, "sub");
  const repoASibling = path.join(repoA, "sibling");
  const repoAWorktree = path.join(root, "repo-a-wt");
  const repoB = path.join(root, "repo-b");
  const repoBSub = path.join(repoB, "sub");
  const plainParent = path.join(root, "plain-parent");
  const plainChild = path.join(plainParent, "child");
  const plainOther = path.join(root, "plain-other");
  for (const dir of [repoA, repoASub, repoASibling, repoAWorktree, repoB, repoBSub, plainParent, plainChild, plainOther]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(path.join(repoA, ".git"));
  fs.mkdirSync(path.join(repoB, ".git"));
  fs.writeFileSync(path.join(repoAWorktree, ".git"), "gitdir: ../repo-a/.git/worktrees/wt\n");

  const repos = createHarness();
  t.after(() => repos.manager.shutdown());
  const first = repos.manager.spawn(
    { role: "repo-a", prompt: "edit a", mode: "edit", notify_on_exit: false },
    { ...repos.parent, cwd: repoASibling },
  );
  assert.equal(first.status, "starting");
  assert.throws(
    () => repos.manager.spawn(
      { role: "repo-a-sub", prompt: "edit a sub", mode: "edit", cwd: repoASub, notify_on_exit: false },
      { ...repos.parent, cwd: repoA },
    ),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return /edit\+none/.test(message) && /worktree/.test(message) && /max 2/.test(message) && /cwd/.test(message) &&
        /same worktree or an overlapping directory/.test(message);
    },
  );
  const linked = repos.manager.spawn(
    { role: "repo-a-wt", prompt: "edit a worktree", mode: "edit", cwd: repoAWorktree, notify_on_exit: false },
    { ...repos.parent, cwd: repoA },
  );
  assert.equal(linked.status, "starting");
  const second = repos.manager.spawn(
    { role: "repo-b", prompt: "edit b", mode: "edit", cwd: repoB, notify_on_exit: false },
    { ...repos.parent, cwd: repoA },
  );
  assert.equal(second.status, "starting");
  await waitFor(
    () => repos.sessions.length === 3 && repos.sessions.every((session) => session.prompts.length === 1),
    2000,
    "parallel repo edits start",
  );

  const dirs = createHarness();
  t.after(() => dirs.manager.shutdown());
  const parentEdit = dirs.manager.spawn(
    { role: "plain-parent", prompt: "edit parent", mode: "edit", notify_on_exit: false },
    { ...dirs.parent, cwd: plainParent },
  );
  assert.equal(parentEdit.status, "starting");
  assert.throws(
    () => dirs.manager.spawn(
      { role: "plain-child", prompt: "edit child", mode: "edit", cwd: plainChild, notify_on_exit: false },
      { ...dirs.parent, cwd: plainParent },
    ),
    /edit\+none.*overlapping directory/,
  );
  const sibling = dirs.manager.spawn(
    { role: "plain-other", prompt: "edit other", mode: "edit", cwd: plainOther, notify_on_exit: false },
    { ...dirs.parent, cwd: plainParent },
  );
  assert.equal(sibling.status, "starting");
  await waitFor(
    () => dirs.sessions.length === 2 && dirs.sessions.every((session) => session.prompts.length === 1),
    2000,
    "parallel non-overlapping edits start",
  );
});

test("pi-bot edit scopes are checked at spawn, queued delivery and completed-session reuse", async (t) => {
  const scopes: Array<{ team: string; bot: string; cwd: string }> = [];
  let reads = 0;
  const h = createHarness({ readActivePiBotEditScopes: () => { reads++; return scopes; } });
  t.after(() => h.manager.shutdown());
  const edit = { role: "editor", prompt: "write", mode: "edit", notify_on_exit: false };
  const { agent_id } = h.manager.spawn(edit, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1);
  await h.manager.send({ agent_id, message: "queued" });
  scopes.push({ team: "alpha", bot: "writer", cwd: path.join(h.parent.cwd, "nested") });
  h.sessions[0].complete();
  await waitFor(async () => (await h.manager.status({ agent_id })).error?.includes("Queued message"));
  assert.equal(h.sessions[0].prompts.length, 1);
  const conflict = /\[mini-subagent:edit_conflict\].*pi-bot alpha\/writer.*worktree/;
  await assert.rejects(h.manager.send({ agent_id, message: "retry" }), conflict);
  assert.throws(() => h.manager.spawn(edit, h.parent), conflict);
  const before = reads;
  h.manager.spawn({ ...edit, mode: "readonly" }, h.parent);
  h.manager.spawn({ ...edit, isolation: "worktree" }, h.parent);
  assert.equal(reads, before);
  scopes.length = 0;
  assert.equal((await h.manager.send({ agent_id, message: "clear" })).status, "running");
});

test("agent_send rejects non-running/completed states, queues while running, and reuses completed session", { timeout: 10000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());
  const spawned = h.manager.spawn({ role: "worker", prompt: "first" }, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1, 2000, "first prompt");
  const session = h.sessions[0];
  for (let i = 1; i <= 4; i++) {
    const result = await h.manager.send({ agent_id: spawned.agent_id, message: `queued ${i}` });
    assert.equal(result.queued_messages, i);
  }
  await assert.rejects(h.manager.send({ agent_id: spawned.agent_id, message: "overflow" }), /Queued message limit/);
  session.complete("first done");
  await waitFor(() => session.prompts.length === 2, 2000, "queued prompt delivery");
  assert.equal(session.prompts[1].text, "queued 1");
  session.complete("second done");
  await waitFor(() => session.prompts.length === 3, 2000, "second queued prompt delivery");
  assert.equal(session.prompts[2].text, "queued 2");
  session.fail(new Error("forced failure"));
  await waitFor(async () => (await h.manager.status({ agent_id: spawned.agent_id })).status === "failed", 2000, "failed status");
  assert.equal(session.disposed, true);
  assert.equal(session.shutdownEvents, 1);
  await assert.rejects(h.manager.send({ agent_id: spawned.agent_id, message: "after fail" }), /while agent.*failed/);
  await assert.rejects(h.manager.close({ agent_id: "all", remove_worktree: true }), /single agent_id/);
});

test("startup failure after assigning child cleans up the child runtime", { timeout: 10000 }, async (t) => {
  const h = createHarness({
    session: () => {
      const session = createFakeSession();
      session.subscribe = () => { throw new Error("subscribe boom"); };
      return session;
    },
  });
  t.after(() => h.manager.shutdown());
  const spawned = h.manager.spawn({ role: "bad-subscribe", prompt: "x", notify_on_exit: false }, h.parent);
  await waitFor(async () => (await h.manager.status({ agent_id: spawned.agent_id })).status === "failed", 2000, "startup failed");
  assert.equal(h.sessions[0].disposed, true);
  assert.equal(h.sessions[0].shutdownEvents, 1);
  assert.equal(h.activeCounts.slice(-1)[0], 0);
});

test("max_turns allows an exact-limit normal completion and aborts only when entering the next turn", { timeout: 10000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());
  const exact = h.manager.spawn({ role: "exact", prompt: "finish", max_turns: 1 }, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1, 2000, "exact prompt");
  h.sessions[0].emit({ type: "turn_start" });
  h.sessions[0].emit({ type: "turn_end" });
  assert.equal(h.sessions[0].aborts, 0);
  h.sessions[0].complete("exact done", "stop");
  await waitFor(async () => (await h.manager.status({ agent_id: exact.agent_id })).status === "completed", 2000, "exact completed");
  const exactStatus = await h.manager.status({ agent_id: exact.agent_id });
  assert.equal(exactStatus.status, "completed");
  assert.equal(exactStatus.result, "exact done");

  const maxAgent = h.manager.spawn({ role: "turns", prompt: "loop", max_turns: 2, notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[1]?.prompts.length === 1, 2000, "max turn prompt");
  const maxSession = h.sessions[1];
  maxSession.emit({ type: "turn_start" });
  maxSession.emit({ type: "turn_end" });
  maxSession.emit({ type: "turn_start" });
  maxSession.emit({ type: "turn_end" });
  assert.equal(maxSession.aborts, 0);
  maxSession.emit({ type: "turn_start" });
  await waitFor(() => maxSession.aborts >= 1, 2000, "async abort on next turn");
  maxSession.complete("stopped", "stop");
  await waitFor(async () => (await h.manager.status({ agent_id: maxAgent.agent_id })).status === "failed", 2000, "max turn failed");
  const maxStatus = await h.manager.status({ agent_id: maxAgent.agent_id });
  assert.match(maxStatus.error, /max_turns exceeded/);
});

test("timeout holds its slot until cleanup completes and disposes the child runtime", { timeout: 10000 }, async (t) => {
  let releaseAbort!: () => void;
  let runtimeDisposed = false;
  const h = createHarness({
    session: () => {
      const session = createFakeSession();
      session.abort = () => {
        session.aborts++;
        return new Promise<void>((resolve) => { releaseAbort = resolve; });
      };
      session.extensionRunner.emit = async (event: any) => {
        if (event?.type === "session_shutdown") session.shutdownEvents++;
      };
      session.modelRuntime.dispose = async () => { runtimeDisposed = true; };
      return session;
    },
  });
  t.after(() => h.manager.shutdown());
  const timedOut = h.manager.spawn({ role: "timeout", prompt: "wait", mode: "edit", timeout_seconds: 0.02, notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1, 2000, "timeout prompt");
  const waitPromise = h.manager.status({ agent_id: timedOut.agent_id, wait_ms: 2000 });
  await waitFor(async () => (await h.manager.status({ agent_id: timedOut.agent_id })).status === "closing", 2000, "timeout cleanup phase");
  assert.throws(() => h.manager.spawn({ role: "second-edit", prompt: "x", mode: "edit" }, h.parent), /edit\+none/);
  assert.equal(runtimeDisposed, false);
  assert.equal(h.sessions[0].disposed, false);
  let waitResolved = false;
  waitPromise.then(() => { waitResolved = true; });
  await delay(20);
  assert.equal(waitResolved, false);
  releaseAbort();
  const finished = await waitPromise;
  assert.equal(finished.status, "timed_out");
  assert.match(finished.error, /timed out/);
  assert.equal(runtimeDisposed, true);
  assert.equal(h.sessions[0].disposed, true);
  assert.equal(h.sessions[0].shutdownEvents, 1);
  assert.equal(h.activeCounts.slice(-1)[0], 0);
});

test("closing a completed agent marks closing immediately and blocks agent_send during cleanup", { timeout: 10000 }, async (t) => {
  let releaseAbort!: () => void;
  const h = createHarness({
    session: () => {
      const session = createFakeSession();
      session.abort = () => {
        session.aborts++;
        return new Promise<void>((resolve) => { releaseAbort = resolve; });
      };
      return session;
    },
  });
  t.after(() => h.manager.shutdown());
  const agent = h.manager.spawn({ role: "completed-close", prompt: "work", notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1, 2000, "completed prompt");
  h.sessions[0].complete("done");
  await waitFor(async () => (await h.manager.status({ agent_id: agent.agent_id })).status === "completed", 2000, "completed status");
  const closePromise = h.manager.close({ agent_id: agent.agent_id });
  assert.equal((await h.manager.status({ agent_id: agent.agent_id })).status, "closing");
  await assert.rejects(h.manager.send({ agent_id: agent.agent_id, message: "too late" }), /while agent.*closing/);
  await waitFor(() => typeof releaseAbort === "function", 2000, "cleanup abort started");
  releaseAbort();
  const closed = await closePromise;
  assert.equal(closed.status, "closed");
});

test("wait consumes result per run token, notifications are deduplicated, and failed waits do not kill agents", { timeout: 10000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());
  const waiting = h.manager.spawn({ role: "waiter", prompt: "run one", notify_on_exit: true }, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1, 2000, "wait prompt");
  const waitPromise = h.manager.status({ agent_id: waiting.agent_id, wait_ms: 2000 });
  h.sessions[0].complete("wait result");
  const waited = await waitPromise;
  assert.equal(waited.status, "completed");
  await delay(10);
  assert.equal(h.notifications.length, 0);

  await h.manager.send({ agent_id: waiting.agent_id, message: "run two", notify_on_exit: true });
  await waitFor(() => h.sessions[0].prompts.length === 2, 2000, "second run prompt");
  h.sessions[0].complete("second result");
  await waitFor(() => h.notifications.length === 1, 2000, "second run notification");
  assert.deepEqual(h.notifications[0], { agent_id: waiting.agent_id, role: "waiter", status: "completed", run_token: 2 });

  const abortable = h.manager.spawn({ role: "wait-abort", prompt: "run", notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[1]?.prompts.length === 1, 2000, "abortable prompt");
  const controller = new AbortController();
  const abortedWait = h.manager.status({ agent_id: abortable.agent_id, wait_ms: 5000 }, controller.signal);
  controller.abort();
  await assert.rejects(abortedWait, /Aborted/);
  assert.equal(h.sessions[1].aborts, 0);
  assert.equal((await h.manager.status({ agent_id: abortable.agent_id })).status, "running");
  h.sessions[1].complete("still done");
  await waitFor(async () => (await h.manager.status({ agent_id: abortable.agent_id })).status === "completed", 2000, "still completed");
});

test("result pagination is UTF-8 safe and bounded; result cache and logs are capped", { timeout: 10000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());
  const long = ("中文🙂\n").repeat(900);
  const spawned = h.manager.spawn({ role: "pager", prompt: "output", notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1, 2000, "pager prompt");
  for (let i = 0; i < 200; i++) h.sessions[0].emit({ type: "tool_execution_start", toolName: "read" });
  h.sessions[0].complete(long);
  await waitFor(async () => (await h.manager.status({ agent_id: spawned.agent_id })).status === "completed", 2000, "pager completed");
  const total = Buffer.byteLength(long, "utf8");
  const middle = await h.manager.status({ agent_id: spawned.agent_id, result_offset: 1 });
  assert.equal(middle.offset, 3);
  assert.ok(middle.result.startsWith("文🙂"));
  const end = await h.manager.status({ agent_id: spawned.agent_id, result_offset: total + 100 });
  assert.equal(end.offset, total);
  assert.equal(end.result, "");
  assert.equal(end.next_offset, null);
  let offset: number | null = 0;
  let rebuilt = "";
  let pages = 0;
  while (offset !== null) {
    const page: any = await h.manager.status({ agent_id: spawned.agent_id, result_offset: offset, include_log: true });
    assert.ok(Buffer.byteLength(page.result, "utf8") <= 4096);
    assert.equal(page.total_bytes, total);
    assert.ok(!page.result.includes("\uFFFD"));
    rebuilt += page.result;
    assert.ok(Buffer.byteLength(page.log, "utf8") <= 3072);
    offset = page.next_offset;
    pages++;
    assert.ok(pages < 20);
  }
  assert.equal(rebuilt, long);
  assert.equal(pages > 1, true);

  const huge = "x".repeat(300 * 1024);
  const capped = h.manager.spawn({ role: "cap", prompt: "huge", notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[1]?.prompts.length === 1, 2000, "cap prompt");
  h.sessions[1].complete(huge);
  await waitFor(async () => (await h.manager.status({ agent_id: capped.agent_id })).status === "completed", 2000, "cap completed");
  const capStatus = await h.manager.status({ agent_id: capped.agent_id });
  assert.equal(capStatus.result_cache_truncated, true);
  assert.ok(capStatus.total_bytes <= 256 * 1024);
});

test("close keeps closing until cleanup settles, preserves retained worktrees, retries explicit removal, and history keeps active records", { timeout: 15000 }, async (t) => {
  let abortResolve!: () => void;
  const h = createHarness({
    session: () => {
      const session = createFakeSession();
      session.abort = () => {
        session.aborts++;
        return new Promise<void>((resolve) => { abortResolve = resolve; });
      };
      return session;
    },
  });
  t.after(() => h.manager.shutdown());
  const agent = h.manager.spawn({ role: "close-me", prompt: "work", mode: "edit", isolation: "worktree", notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1, 2000, "close prompt");
  const closing = await h.manager.close({ agent_id: agent.agent_id, remove_worktree: true });
  assert.equal(closing.status, "closing");
  assert.equal(h.activeCounts.slice(-1)[0], 1);
  abortResolve();
  await waitFor(async () => (await h.manager.status({ agent_id: agent.agent_id })).status === "closed", 2000, "closed");
  assert.equal(h.calls.explicitRemove.length, 1);
  assert.equal(h.activeCounts.slice(-1)[0], 0);
  assert.equal(h.sessions[0].disposed, true);
  await assert.rejects(h.manager.close({ agent_id: "all", remove_worktree: true }), /single agent_id/);

  const retainHarness = createHarness({
    cleanupWorktreeAuto: async (wtPath: string) => ({ removed: false, retained: true, reason: "dirty", info: { ...createFakeWorktree(wtPath), dirty: true } }),
    removeWorktreeExplicit: async (wtPath: string) => ({ removed: true, retained: false, info: { ...createFakeWorktree(wtPath) } }),
  });
  t.after(() => retainHarness.manager.shutdown());
  const retainedAgent = retainHarness.manager.spawn({ role: "retain", prompt: "work", mode: "edit", isolation: "worktree", notify_on_exit: false }, retainHarness.parent);
  await waitFor(() => retainHarness.sessions[0]?.prompts.length === 1, 2000, "retain prompt");
  await retainHarness.manager.close({ agent_id: retainedAgent.agent_id });
  const retained = await retainHarness.manager.status({ agent_id: retainedAgent.agent_id });
  assert.equal(retained.status, "closed");
  assert.equal(retained.worktree_removed, false);
  assert.equal(retained.worktree_retained_reason, "dirty");
  await retainHarness.manager.close({ agent_id: retainedAgent.agent_id });
  assert.equal(retainHarness.calls.autoCleanup.length, 2);
  assert.equal(retainHarness.calls.explicitRemove.length, 0);
  const retried = await retainHarness.manager.close({ agent_id: retainedAgent.agent_id, remove_worktree: true });
  assert.equal(retried.worktree_removed, true);
  assert.equal(retainHarness.calls.explicitRemove.length, 1);

  const history = createHarness();
  t.after(() => history.manager.shutdown());
  let firstId = "";
  for (let i = 0; i < 13; i++) {
    const item = history.manager.spawn({ role: `h${i}`, prompt: `p${i}`, notify_on_exit: false }, history.parent);
    if (i === 0) firstId = item.agent_id;
    await waitFor(() => history.sessions[i]?.prompts.length === 1, 2000, `history prompt ${i}`);
    history.sessions[i].complete(`r${i}`);
    await waitFor(async () => (await history.manager.status({ agent_id: item.agent_id })).status === "completed", 2000, `history complete ${i}`);
  }
  const list = await history.manager.status({});
  assert.equal(list.agents.length, 12);
  assert.equal(list.agents.some((entry: any) => entry.agent_id === firstId), false);
});

test("shutdown suppresses pending notifications and closes active agents", { timeout: 10000 }, async (t) => {
  const h = createHarness();
  const spawned = h.manager.spawn({ role: "shutdown", prompt: "work", notify_on_exit: true }, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1, 2000, "shutdown prompt");
  h.sessions[0].complete("done right before shutdown");
  await h.manager.shutdown();
  await delay(20);
  assert.equal(h.notifications.length, 0);
  assert.equal(h.sessions[0].disposed, true);
  assert.equal((await h.manager.status({ agent_id: spawned.agent_id })).status, "closed");
  assert.throws(() => h.manager.spawn({ role: "x", prompt: "x" }, h.parent), /shut down/);
  await assert.rejects(h.manager.send({ agent_id: spawned.agent_id, message: "after" }), /shut down|closed/);
});

test("multi-turn run isolation prevents stale results, survives compaction_end shrinking, and waits through closing", { timeout: 10000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());

  const first = h.manager.spawn({ role: "multi", prompt: "run 1", notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1, 2000, "run 1 prompt");
  h.sessions[0].complete("first-turn-result");
  await waitFor(async () => (await h.manager.status({ agent_id: first.agent_id })).status === "completed", 2000, "run 1 done");

  // Run 2 fails without producing a new assistant message: must not leak Run 1's assistant result.
  await h.manager.send({ agent_id: first.agent_id, message: "run 2", notify_on_exit: false });
  await waitFor(() => h.sessions[0]?.prompts.length === 2, 2000, "run 2 prompt");
  h.sessions[0].fail(new Error("boom"));
  await waitFor(async () => (await h.manager.status({ agent_id: first.agent_id })).status === "failed", 2000, "run 2 failed");
  const failedView = await h.manager.status({ agent_id: first.agent_id });
  assert.equal(failedView.result, "");

  // Compaction shrinks session.state.messages mid-run (including AFTER current assistant message is appended):
  // new assistant message must still be captured while pre-run assistant objects remain excluded.
  const compacted = h.manager.spawn({ role: "compact", prompt: "turn 1", notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[1]?.prompts.length === 1, 2000, "compact run 1");
  h.sessions[1].state.messages.push({ role: "user", content: "turn 1" });
  h.sessions[1].complete("before-compaction-1");
  await waitFor(async () => (await h.manager.status({ agent_id: compacted.agent_id })).status === "completed", 2000, "compact run 1 done");
  await h.manager.send({ agent_id: compacted.agent_id, message: "turn 2", notify_on_exit: false });
  await waitFor(() => h.sessions[1]?.prompts.length === 2, 2000, "compact run 2");
  h.sessions[1].state.messages.push({ role: "user", content: "turn 2" });
  h.sessions[1].complete("before-compaction-2");
  await waitFor(async () => (await h.manager.status({ agent_id: compacted.agent_id })).status === "completed", 2000, "compact run 2 done");
  // Run 3 starts with startMessageCount === 4; simulate compaction retaining [summary, currentAssistant] (length 2 <= 4).
  await h.manager.send({ agent_id: compacted.agent_id, message: "turn 3", notify_on_exit: false });
  await waitFor(() => h.sessions[1]?.prompts.length === 3, 2000, "compact run 3");
  const currentAssistant = { role: "assistant", content: [{ type: "text", text: "after-compaction-result" }], stopReason: "stop" };
  h.sessions[1].state.messages.splice(0, h.sessions[1].state.messages.length, { role: "user", content: "summary" }, currentAssistant);
  h.sessions[1].emit({ type: "compaction_end" });
  // Resolve prompt without appending another assistant message.
  h.sessions[1].state.messages.pop();
  h.sessions[1].complete("after-compaction-result");
  await waitFor(async () => (await h.manager.status({ agent_id: compacted.agent_id })).status === "completed", 2000, "compact run 3 done");
  const compactedView = await h.manager.status({ agent_id: compacted.agent_id });
  assert.equal(compactedView.status, "completed");
  assert.equal(compactedView.result, "after-compaction-result");

  // Also verify compaction AFTER assistant append where prompt resolves directly with [summary, currentAssistant] (len 2 <= 4).
  const compactedAfter = h.manager.spawn({ role: "compact-after", prompt: "turn 1", notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[2]?.prompts.length === 1, 2000, "compact-after run 1");
  h.sessions[2].state.messages.push({ role: "user", content: "u1" }, { role: "user", content: "u2" }, { role: "user", content: "u3" });
  h.sessions[2].complete("prior-turn");
  await waitFor(async () => (await h.manager.status({ agent_id: compactedAfter.agent_id })).status === "completed", 2000, "compact-after run 1 done");
  await h.manager.send({ agent_id: compactedAfter.agent_id, message: "turn 2", notify_on_exit: false });
  await waitFor(() => h.sessions[2]?.prompts.length === 2, 2000, "compact-after run 2");
  const postCompactMsg = { role: "assistant", content: [{ type: "text", text: "post-compact-turn-2" }], stopReason: "stop" };
  h.sessions[2].state.messages.splice(0, h.sessions[2].state.messages.length, { role: "user", content: "compaction-summary" }, postCompactMsg);
  h.sessions[2].emit({ type: "compaction_end" });
  // Resolve pending prompt directly without pushing any additional messages (messages.length remains 2 < initialStartMessageCount 4).
  const origComplete = h.sessions[2].complete;
  h.sessions[2].complete = () => {
    const len = h.sessions[2].state.messages.length;
    origComplete("unused");
    h.sessions[2].state.messages.length = len;
  };
  h.sessions[2].complete();
  await waitFor(async () => (await h.manager.status({ agent_id: compactedAfter.agent_id })).status === "completed", 2000, "compact-after run 2 done");
  const compactedAfterView = await h.manager.status({ agent_id: compactedAfter.agent_id });
  assert.equal(compactedAfterView.status, "completed");
  assert.equal(compactedAfterView.result, "post-compact-turn-2");

  // waitForRecord must wait through closing until status reaches closed.
  let resolveAbort!: () => void;
  const hClose = createHarness({
    session: () => {
      const s = createFakeSession();
      s.abort = () => new Promise<void>((resolve) => { resolveAbort = resolve; });
      return s;
    },
  });
  t.after(() => hClose.manager.shutdown());
  const slowClose = hClose.manager.spawn({ role: "slow-close", prompt: "go", notify_on_exit: false }, hClose.parent);
  await waitFor(() => hClose.sessions[0]?.prompts.length === 1, 2000, "slow-close prompt");
  const closePromise = hClose.manager.close({ agent_id: slowClose.agent_id });
  const waitPromise = hClose.manager.status({ agent_id: slowClose.agent_id, wait_ms: 5000 });
  await delay(30);
  resolveAbort();
  await closePromise;
  const waited = await waitPromise;
  assert.equal(waited.status, "closed");
});

test("spawn rejects agentDir (allowing sibling ..cache), shutdown awaits eviction cleanup, and detachCallbacks silences callbacks", { timeout: 10000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mini-subagent-agentdir-"));
  const fakeAgentDir = path.join(root, "agent");
  const nestedInAgentDir = path.join(fakeAgentDir, "sub");
  const siblingDotDot = path.join(root, "..cache");
  for (const dir of [fakeAgentDir, nestedInAgentDir, siblingDotDot]) fs.mkdirSync(dir, { recursive: true });
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  const h = createHarness();
  t.after(() => h.manager.shutdown());
  assert.throws(
    () => h.manager.spawn({ role: "bad", prompt: "x", cwd: fakeAgentDir }, { ...h.parent, agentDir: fakeAgentDir }),
    /inside agentDir/,
  );
  assert.throws(
    () => h.manager.spawn({ role: "bad2", prompt: "x", cwd: nestedInAgentDir }, { ...h.parent, agentDir: fakeAgentDir }),
    /inside agentDir/,
  );
  // Sibling directory named "..cache" outside agentDir must be allowed.
  const allowed = h.manager.spawn({ role: "ok", prompt: "x", cwd: siblingDotDot, notify_on_exit: false }, { ...h.parent, agentDir: fakeAgentDir });
  assert.equal(allowed.status, "starting");

  // detachCallbacks prevents subsequent active-count and follow-up callbacks.
  const countsBefore = h.activeCounts.length;
  const notesBefore = h.notifications.length;
  h.manager.detachCallbacks();
  await h.manager.shutdown();
  assert.equal(h.activeCounts.length, countsBefore);
  assert.equal(h.notifications.length, notesBefore);

  // shutdown awaits in-flight eviction cleanup.
  let evictionDone = false;
  let releaseEviction!: () => void;
  let evictIndex = 0;
  const hEvict = createHarness({
    session: () => {
      const s = createFakeSession();
      const idx = evictIndex++;
      if (idx === 0) {
        s.abort = () => new Promise<void>((resolve) => {
          releaseEviction = () => {
            evictionDone = true;
            resolve();
          };
        });
      }
      return s;
    },
  });
  for (let i = 0; i < 13; i++) {
    const item = hEvict.manager.spawn({ role: `e${i}`, prompt: `p${i}`, notify_on_exit: false }, hEvict.parent);
    await waitFor(() => hEvict.sessions[i]?.prompts.length === 1, 2000, `evict prompt ${i}`);
    hEvict.sessions[i].complete(`r${i}`);
    await waitFor(async () => (await hEvict.manager.status({ agent_id: item.agent_id })).status === "completed", 2000, `evict done ${i}`);
  }
  const shutdownPromise = hEvict.manager.shutdown();
  await delay(30);
  assert.equal(evictionDone, false);
  releaseEviction();
  await shutdownPromise;
  assert.equal(evictionDone, true);
});

test("explicit removal runs once per close on failure, mid-close escalation works, timeout salvages text, and cleanupErrors are preserved", { timeout: 10000 }, async (t) => {
  // 1. Failed explicit worktree removal must invoke removeWorktreeExplicit exactly ONCE per close() call.
  const hFail = createHarness({
    removeWorktreeExplicit: async (wtPath: string) => ({
      removed: false,
      retained: true,
      cleanup_error: "locked by process",
      info: createFakeWorktree(wtPath),
    }),
  });
  t.after(() => hFail.manager.shutdown());
  const aFail = hFail.manager.spawn({ role: "fail-rm", prompt: "go", mode: "edit", isolation: "worktree", notify_on_exit: false }, hFail.parent);
  await waitFor(() => hFail.sessions[0]?.prompts.length === 1, 2000, "fail-rm prompt");
  const closedFail = await hFail.manager.close({ agent_id: aFail.agent_id, remove_worktree: true });
  assert.equal(closedFail.status, "closed");
  assert.equal(closedFail.worktree_removed, false);
  assert.equal(closedFail.worktree_cleanup_error, "locked by process");
  assert.equal(hFail.calls.explicitRemove.length, 1);

  // Subsequent explicit retry on an already-closed agent runs once more.
  await hFail.manager.close({ agent_id: aFail.agent_id, remove_worktree: true });
  assert.equal(hFail.calls.explicitRemove.length, 2);

  // 2. Mid-close escalation while cleanupWorktreeAuto is in-flight runs removeWorktreeExplicit once.
  let releaseAuto!: () => void;
  const hEscalate = createHarness({
    cleanupWorktreeAuto: async (wtPath: string) => {
      await new Promise<void>((resolve) => { releaseAuto = resolve; });
      return { removed: false, retained: true, reason: "dirty", info: { ...createFakeWorktree(wtPath), dirty: true } };
    },
    removeWorktreeExplicit: async (wtPath: string) => ({
      removed: true,
      retained: false,
      info: createFakeWorktree(wtPath),
    }),
  });
  t.after(() => hEscalate.manager.shutdown());
  const aEsc = hEscalate.manager.spawn({ role: "escalate", prompt: "go", mode: "edit", isolation: "worktree", notify_on_exit: false }, hEscalate.parent);
  await waitFor(() => hEscalate.sessions[0]?.prompts.length === 1, 2000, "escalate prompt");
  const firstClose = hEscalate.manager.close({ agent_id: aEsc.agent_id });
  await waitFor(() => typeof releaseAuto === "function", 2000, "auto cleanup started");
  const escalatedClose = hEscalate.manager.close({ agent_id: aEsc.agent_id, remove_worktree: true });
  releaseAuto();
  const [, escView] = await Promise.all([firstClose, escalatedClose]);
  assert.equal(escView.status, "closed");
  assert.equal(escView.worktree_removed, true);
  assert.equal(hEscalate.calls.explicitRemove.length, 1);

  // 3. onTimeout salvages partial assistant text from the current run and preserves cleanup errors.
  const hTimeout = createHarness({
    session: () => {
      const s = createFakeSession();
      s.modelRuntime = { dispose: async () => { throw new Error("runtime dispose boom"); } };
      return s;
    },
  });
  t.after(() => hTimeout.manager.shutdown());
  const aTo = hTimeout.manager.spawn({ role: "salvage", prompt: "slow", timeout_seconds: 0.05, notify_on_exit: false }, hTimeout.parent);
  await waitFor(() => hTimeout.sessions[0]?.prompts.length === 1, 2000, "salvage prompt");
  hTimeout.sessions[0].state.messages.push({
    role: "assistant",
    content: [{ type: "text", text: "partial progress before timeout" }],
    stopReason: "toolUse",
  });
  await waitFor(async () => (await hTimeout.manager.status({ agent_id: aTo.agent_id })).status === "timed_out", 2000, "salvage timed_out");
  const toView = await hTimeout.manager.status({ agent_id: aTo.agent_id });
  assert.equal(toView.result, "partial progress before timeout");
  assert.match(String(toView.error), /timed out/);
  assert.match(String(toView.error), /runtime dispose boom/);
});

// Drives a fake agent into a max_turns pause: one turn completes, the next turn_start triggers the manager's abort.
async function pauseAtMaxTurns(h: ReturnType<typeof createHarness>, index: number, role: string, notifyOnExit = false) {
  const spawned = h.manager.spawn({ role, prompt: "loop", max_turns: 1, notify_on_exit: notifyOnExit }, h.parent);
  await waitFor(() => h.sessions[index]?.prompts.length === 1, 2000, `${role} prompt`);
  const session = h.sessions[index];
  session.emit({ type: "turn_start" });
  session.emit({ type: "turn_end" });
  session.emit({ type: "turn_start" });
  await waitFor(() => session.aborts >= 1, 2000, `${role} abort`);
  session.complete("partial");
  await waitFor(async () => (await h.manager.status({ agent_id: spawned.agent_id })).resumable === true, 2000, `${role} paused`);
  return { spawned, session };
}

test("agent_send raises max_turns live on a running agent without interrupting it", { timeout: 10000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());
  const spawned = h.manager.spawn({ role: "liver", prompt: "loop", max_turns: 2, notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1, 2000, "prompt");
  const session = h.sessions[0];
  session.emit({ type: "turn_start" });
  session.emit({ type: "turn_end" });
  assert.equal((await h.manager.status({ agent_id: spawned.agent_id })).turns, 1);

  // Budget-only update: no new prompt, no queue entry, no abort.
  const raised = await h.manager.send({ agent_id: spawned.agent_id, max_turns: 4 });
  assert.equal(raised.max_turns, 4);
  assert.equal(raised.queued_messages, 0);
  assert.equal(raised.status, "running");
  assert.equal(session.prompts.length, 1);
  assert.equal(session.aborts, 0);
  // The original budget would have aborted on turn 3; turns 3 and 4 now run through.
  session.emit({ type: "turn_start" });
  session.emit({ type: "turn_end" });
  session.emit({ type: "turn_start" });
  session.emit({ type: "turn_end" });
  assert.equal(session.aborts, 0, "no abort after exceeding the original budget");
  assert.equal((await h.manager.status({ agent_id: spawned.agent_id })).turns, 3, "a third turn ran; the original budget of 2 would have aborted it");
  // A message alongside the budget is still queued for the current run.
  const both = await h.manager.send({ agent_id: spawned.agent_id, message: "and then", max_turns: 6 });
  assert.equal(both.max_turns, 6);
  assert.equal(both.queued_messages, 1);
  assert.equal(session.prompts.length, 1);
  session.complete("done");
  await waitFor(() => session.prompts.length === 2, 2000, "queued follow-up delivered");
  assert.equal(session.prompts[1].text, "and then");
  session.complete("and then done");
  await waitFor(async () => (await h.manager.status({ agent_id: spawned.agent_id })).status === "completed", 2000, "completed");

  // Lowering the budget to (or below) the turns already run is rejected with the current count.
  const second = h.manager.spawn({ role: "liver2", prompt: "loop", max_turns: 3, notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[1]?.prompts.length === 1, 2000, "second prompt");
  h.sessions[1].emit({ type: "turn_start" });
  h.sessions[1].emit({ type: "turn_end" });
  await assert.rejects(h.manager.send({ agent_id: second.agent_id, max_turns: 1 }), /must exceed the 1 turns already run \(got 1\)/);
  await assert.rejects(h.manager.send({ agent_id: second.agent_id, message: "x", max_turns: 0 }), /integer between 1 and 100/);
  await assert.rejects(h.manager.send({ agent_id: second.agent_id, message: "x", max_turns: 1.5 }), /integer between 1 and 100/);
  await assert.rejects(h.manager.send({ agent_id: second.agent_id, message: "   " }), /message, max_turns or notify_on_exit is required/);
  assert.equal((await h.manager.status({ agent_id: second.agent_id })).max_turns, 3, "rejected updates leave the budget untouched");
  // Equal to the turns already run is allowed with a message: the current run finishes, the next one is capped.
  const capped = await h.manager.send({ agent_id: second.agent_id, message: "wrap up", max_turns: 1 });
  assert.equal(capped.max_turns, 1);
  assert.equal(capped.queued_messages, 1);
  h.sessions[1].complete("done");
  await waitFor(() => h.sessions[1].prompts.length === 2, 2000, "capped follow-up delivered");
  assert.equal(h.sessions[1].prompts[1].text, "wrap up");
  h.sessions[1].emit({ type: "turn_start" });
  h.sessions[1].emit({ type: "turn_end" });
  h.sessions[1].emit({ type: "turn_start" });
  await waitFor(() => h.sessions[1].aborts >= 1, 2000, "capped run aborts after one turn");
  h.sessions[1].complete("wrapped");
  await waitFor(async () => (await h.manager.status({ agent_id: second.agent_id })).resumable === true, 2000, "capped run paused");
});

test("max_turns pause keeps the session resumable, releases its slot, and agent_send continues it in place", { timeout: 10000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());
  const { spawned, session } = await pauseAtMaxTurns(h, 0, "paused", true);
  const paused = await h.manager.status({ agent_id: spawned.agent_id });
  assert.equal(paused.status, "failed");
  assert.equal(paused.resumable, true);
  assert.match(String(paused.error), /^max_turns exceeded \(1\); session preserved — call agent_send to continue \(optionally with a higher max_turns\) or agent_close to discard$/);
  assert.equal(paused.turns, 1, "turns run are reported");
  assert.equal(paused.result, "partial");
  assert.equal(session.disposed, false);
  assert.equal(session.shutdownEvents, 0);
  assert.equal(h.activeCounts.slice(-1)[0], 0, "concurrency slot released immediately");
  assert.deepEqual(h.notifications.map((entry) => entry.status), ["failed"]);

  // Resume with a new budget and no message: same session, same worktree, fresh turn budget.
  const resumed = await h.manager.send({ agent_id: spawned.agent_id, max_turns: 3 });
  assert.equal(resumed.status, "running");
  assert.equal(resumed.max_turns, 3);
  assert.equal(resumed.resumable, undefined);
  assert.equal(h.sessions.length, 1, "no re-dispatch");
  await waitFor(() => session.prompts.length === 2, 2000, "resume prompt");
  assert.equal(session.prompts[1].text, RESUME_MESSAGE);
  const running = await h.manager.status({ agent_id: spawned.agent_id });
  assert.equal(running.turns, 0, "turn budget restarts for the new run");
  assert.equal(running.resumable, undefined);
  session.emit({ type: "turn_start" });
  session.emit({ type: "turn_end" });
  session.emit({ type: "turn_start" });
  session.emit({ type: "turn_end" });
  assert.equal(session.aborts, 1, "the raised budget applies to the new run");
  session.complete("resumed done");
  await waitFor(async () => (await h.manager.status({ agent_id: spawned.agent_id })).status === "completed", 2000, "completed");
  const done = await h.manager.status({ agent_id: spawned.agent_id });
  assert.equal(done.status, "completed");
  assert.equal(done.result, "resumed done");
  assert.equal(done.resumable, undefined);
  assert.equal(done.turns, 2);
  assert.equal(session.disposed, false, "completed agents keep their session for reuse");
  assert.deepEqual(h.notifications.map((entry) => entry.status), ["failed", "completed"]);
  // Completed agents still require a message; the optional max_turns sets the next run's budget.
  await assert.rejects(h.manager.send({ agent_id: spawned.agent_id, max_turns: 5 }), /message must be a non-empty string/);
  const again = await h.manager.send({ agent_id: spawned.agent_id, message: "once more", max_turns: 5 });
  assert.equal(again.max_turns, 5);
  assert.equal(again.status, "running");
  await waitFor(() => session.prompts.length === 3, 2000, "third prompt");
  assert.equal(session.prompts[2].text, "once more");

  // A paused agent also resumes with an explicit message instead of the default continuation.
  const other = await pauseAtMaxTurns(h, 1, "paused-with-message");
  const withText = await h.manager.send({ agent_id: other.spawned.agent_id, message: "focus on tests", max_turns: 2 });
  assert.equal(withText.status, "running");
  await waitFor(() => other.session.prompts.length === 2, 2000, "explicit resume prompt");
  assert.equal(other.session.prompts[1].text, "focus on tests");
  await assert.rejects(h.manager.send({ agent_id: other.spawned.agent_id }), /message, max_turns or notify_on_exit is required/, "still validated while running");
});

test("a max_turns-paused session is disposed by agent_close, history eviction and shutdown", { timeout: 15000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());
  const byClose = await pauseAtMaxTurns(h, 0, "by-close");
  await h.manager.close({ agent_id: byClose.spawned.agent_id });
  await waitFor(async () => (await h.manager.status({ agent_id: byClose.spawned.agent_id })).status === "closed", 2000, "closed");
  assert.equal(byClose.session.disposed, true);
  assert.equal(byClose.session.shutdownEvents, 1);
  const closed = await h.manager.status({ agent_id: byClose.spawned.agent_id });
  assert.equal(closed.resumable, undefined);
  await assert.rejects(h.manager.send({ agent_id: byClose.spawned.agent_id, max_turns: 3 }), /while agent.*closed/);

  // Eviction: 12 newer finished records push the oldest paused record out of history.
  const byEvict = await pauseAtMaxTurns(h, 1, "by-evict");
  for (let i = 0; i < MINI_SUBAGENT_LIMITS.maxHistory; i++) {
    const filler = h.manager.spawn({ role: `filler-${i}`, prompt: "x", notify_on_exit: false }, h.parent);
    await waitFor(() => h.sessions[i + 2]?.prompts.length === 1, 2000, `filler ${i} prompt`);
    h.sessions[i + 2].complete("filled");
    await waitFor(async () => (await h.manager.status({ agent_id: filler.agent_id })).status === "completed", 2000, `filler ${i} completed`);
  }
  await waitFor(() => byEvict.session.disposed, 2000, "evicted paused session disposed");
  assert.equal(byEvict.session.shutdownEvents, 1);
  assert.equal((await h.manager.status({})).agents.length, MINI_SUBAGENT_LIMITS.maxHistory);
  assert.equal((await h.manager.status({})).agents.some((agent) => agent.agent_id === byEvict.spawned.agent_id), false);

  const byShutdown = await pauseAtMaxTurns(h, 2 + MINI_SUBAGENT_LIMITS.maxHistory, "by-shutdown");
  assert.equal(byShutdown.session.disposed, false);
  await h.manager.shutdown();
  assert.equal(byShutdown.session.disposed, true);
  assert.equal(byShutdown.session.shutdownEvents, 1);
});

test("ordinary failures still dispose the child immediately and never become resumable", { timeout: 10000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());
  const spawned = h.manager.spawn({ role: "boom", prompt: "x", max_turns: 5 }, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1, 2000, "prompt");
  h.sessions[0].fail(new Error("boom"));
  await waitFor(async () => (await h.manager.status({ agent_id: spawned.agent_id })).status === "failed", 2000, "failed");
  const failed = await h.manager.status({ agent_id: spawned.agent_id });
  assert.equal(failed.resumable, undefined);
  assert.match(String(failed.error), /^boom/);
  assert.equal(h.sessions[0].disposed, true);
  await assert.rejects(h.manager.send({ agent_id: spawned.agent_id, max_turns: 5 }), /while agent.*failed/);
  await assert.rejects(h.manager.send({ agent_id: spawned.agent_id, message: "again" }), /while agent.*failed/);

  // A max_turns abort that coincides with a real prompt error is not preserved: the session may be broken.
  const raced = h.manager.spawn({ role: "raced", prompt: "loop", max_turns: 1, notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[1]?.prompts.length === 1, 2000, "raced prompt");
  h.sessions[1].emit({ type: "turn_start" });
  h.sessions[1].emit({ type: "turn_end" });
  h.sessions[1].emit({ type: "turn_start" });
  await waitFor(() => h.sessions[1].aborts >= 1, 2000, "raced abort");
  h.sessions[1].fail(new Error("runtime crashed"));
  await waitFor(async () => (await h.manager.status({ agent_id: raced.agent_id })).status === "failed", 2000, "raced failed");
  const racedView = await h.manager.status({ agent_id: raced.agent_id });
  assert.equal(racedView.resumable, undefined);
  assert.match(String(racedView.error), /runtime crashed/);
  assert.equal(h.sessions[1].disposed, true);
  await assert.rejects(h.manager.send({ agent_id: raced.agent_id, max_turns: 5 }), /while agent.*failed/);
});

test("agent_send mutes and re-arms a running agent live; reading or closing a finished run consumes its receipt", { timeout: 15000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());
  const running = async (index: number, agentId: string, label: string) => {
    await waitFor(() => h.sessions[index]?.prompts.length === 1, 2000, `${label} prompt`);
    await waitFor(async () => (await h.manager.status({ agent_id: agentId })).status === "running", 2000, `${label} running`);
  };

  // Live mute: no message needed, nothing queued, no interrupt, visible in the view.
  const muted = h.manager.spawn({ role: "muted", prompt: "run", notify_on_exit: true }, h.parent);
  await running(0, muted.agent_id, "muted");
  const mutedView = await h.manager.send({ agent_id: muted.agent_id, notify_on_exit: false });
  assert.equal(mutedView.notify_on_exit, false);
  assert.equal(h.sessions[0].prompts.length, 1, "no new prompt");
  assert.equal(h.sessions[0].aborts, 0, "no interrupt");
  h.sessions[0].complete("muted result");
  await waitFor(async () => (await h.manager.status({ agent_id: muted.agent_id })).status === "completed", 2000, "muted done");
  await delay(20);
  assert.equal(h.notifications.length, 0, "a muted run never notifies");

  // Live re-arm works the same way.
  const rearmed = h.manager.spawn({ role: "rearmed", prompt: "run", notify_on_exit: false }, h.parent);
  await running(1, rearmed.agent_id, "rearmed");
  assert.equal((await h.manager.send({ agent_id: rearmed.agent_id, notify_on_exit: true })).notify_on_exit, true);
  h.sessions[1].complete("rearmed result");
  await waitFor(() => h.notifications.length === 1, 2000, "re-armed run notifies");
  assert.equal(h.notifications[0].agent_id, rearmed.agent_id);

  // Validation: at least one of message / max_turns / notify_on_exit; terminal states reject a bare toggle.
  await assert.rejects(h.manager.send({ agent_id: rearmed.agent_id }), /message, max_turns or notify_on_exit is required/);
  await assert.rejects(h.manager.send({ agent_id: rearmed.agent_id, notify_on_exit: false }), /message must be a non-empty string/);

  // Reading a finished run by id without wait_ms consumes it too, so a receipt in flight is dropped by the parent.
  const rearmedToken = h.notifications[0].run_token;
  assert.equal(h.manager.receiptConsumed(rearmed.agent_id, rearmedToken), false, "not read yet");
  await h.manager.status({ agent_id: rearmed.agent_id });
  assert.equal(h.manager.receiptConsumed(rearmed.agent_id, rearmedToken), true, "manual read consumes the receipt");
  assert.equal(h.manager.receiptConsumed(rearmed.agent_id, rearmedToken + 1), false, "only that run");
  assert.equal(h.manager.receiptConsumed("agent-missing", rearmedToken), true, "unknown agents count as consumed");

  // A paused (resumable) run is read the same way; resuming still works and starts a fresh token.
  const { spawned: paused, session: pausedSession } = await pauseAtMaxTurns(h, 2, "paused", true);
  await waitFor(() => h.notifications.length === 2, 2000, "paused notifies");
  assert.equal(h.notifications[1].status, "failed");
  await h.manager.status({ agent_id: paused.agent_id });
  assert.equal(h.manager.receiptConsumed(paused.agent_id, 1), true, "reading a paused run consumes its receipt");
  await assert.rejects(h.manager.send({ agent_id: paused.agent_id, notify_on_exit: true }), /message or max_turns is required to resume/);
  await h.manager.send({ agent_id: paused.agent_id, max_turns: 3 });
  await waitFor(() => pausedSession.prompts.length === 2, 2000, "resumed prompt");
  assert.equal(pausedSession.prompts[1].text, RESUME_MESSAGE);
  assert.equal(h.manager.receiptConsumed(paused.agent_id, 2), false, "the resumed run has a fresh token");
  pausedSession.emit({ type: "turn_start" });
  pausedSession.emit({ type: "turn_end" });
  pausedSession.complete("resumed result");
  await waitFor(() => h.notifications.length === 3, 2000, "resumed run notifies");

  // Closing consumes the latest run's receipt and mutes the record, even if the receipt is already in flight.
  const closed = h.manager.spawn({ role: "closed", prompt: "run", notify_on_exit: true }, h.parent);
  await waitFor(() => h.sessions[3]?.prompts.length === 1, 2000, "closed prompt");
  h.sessions[3].complete("closed result");
  await waitFor(() => h.notifications.length === 4, 2000, "closed notifies");
  const closedToken = h.notifications[3].run_token;
  assert.equal(h.manager.receiptConsumed(closed.agent_id, closedToken), false);
  await h.manager.close({ agent_id: closed.agent_id });
  assert.equal(h.manager.receiptConsumed(closed.agent_id, closedToken), true, "closing marks the receipt consumed");
  assert.equal((await h.manager.status({ agent_id: closed.agent_id })).notify_on_exit, false);

  // Closing a running agent: a late result or failure from the disposed session never wakes the parent.
  const takenOver = h.manager.spawn({ role: "taken-over", prompt: "run", notify_on_exit: true }, h.parent);
  await waitFor(() => h.sessions[4]?.prompts.length === 1, 2000, "taken-over prompt");
  await waitFor(async () => (await h.manager.status({ agent_id: takenOver.agent_id })).status === "running", 2000, "taken-over running");
  await h.manager.close({ agent_id: takenOver.agent_id }, "full");
  assert.equal((await h.manager.status({ agent_id: takenOver.agent_id })).status, "closed");
  h.sessions[4].complete("late result");
  await delay(20);
  assert.equal(h.notifications.length, 4, "a closed agent never wakes the parent late");
  assert.equal((await h.manager.status({ agent_id: takenOver.agent_id })).notify_on_exit, false);
});

test("an explicit mute survives the breaker's re-arm, status marks the receipt it returns, and agent_send validates before committing", { timeout: 15000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());
  const settled = async (manager: any, agentId: string, status: string) =>
    waitFor(async () => (await manager.status({ agent_id: agentId })).status === status, 2000, `${agentId} ${status}`);

  // Explicit mute at spawn: the breaker sees "unchanged" but must not re-arm; an explicit re-arm lifts the mute.
  const muted = h.manager.spawn({ role: "muted", prompt: "run", notify_on_exit: false }, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1, 2000, "muted prompt");
  await settled(h.manager, muted.agent_id, "running");
  const poll = (manager: any, agentId: string) => {
    const fingerprint = manager.beginPoll(agentId)!.fingerprint;
    const snapshot = manager.pollSnapshot({ agent_id: agentId }, fingerprint);
    return { unchanged: snapshot.unchanged, wakeArmed: snapshot.wakeArmed, notify: snapshot.status.notify_on_exit };
  };
  assert.deepEqual(poll(h.manager, muted.agent_id), { unchanged: true, wakeArmed: false, notify: false }, "explicitly muted: unchanged, not re-armed");
  await h.manager.send({ agent_id: muted.agent_id, notify_on_exit: true });
  assert.deepEqual(poll(h.manager, muted.agent_id), { unchanged: true, wakeArmed: true, notify: true }, "explicit re-arm wins over the mute");
  await h.manager.send({ agent_id: muted.agent_id, notify_on_exit: false });
  assert.deepEqual(poll(h.manager, muted.agent_id), { unchanged: true, wakeArmed: false, notify: false });
  // The mute belongs to one run: the next run starts armed by default and the breaker may re-arm it again.
  h.sessions[0].complete("muted result");
  await settled(h.manager, muted.agent_id, "completed");
  assert.equal((await h.manager.send({ agent_id: muted.agent_id, message: "again" })).notify_on_exit, true);
  await waitFor(() => h.sessions[0].prompts.length === 2, 2000, "second prompt");
  assert.deepEqual(poll(h.manager, muted.agent_id), { unchanged: true, wakeArmed: true, notify: true });
  h.sessions[0].complete("second result");
  await settled(h.manager, muted.agent_id, "completed");

  // A run finishing while status() awaits the worktree refresh is returned as finished and its receipt is consumed.
  let gate: Promise<void> | undefined;
  const gated = createHarness({
    inspectWorktree: async (wtPath: string) => {
      if (gate) await gate;
      return createFakeWorktree(wtPath);
    },
  });
  t.after(() => gated.manager.shutdown());
  const wt = gated.manager.spawn({ role: "wt", prompt: "run", mode: "edit", isolation: "worktree", notify_on_exit: true }, gated.parent);
  await waitFor(() => gated.sessions[0]?.prompts.length === 1, 2000, "worktree prompt");
  await settled(gated.manager, wt.agent_id, "running");
  let open!: () => void;
  gate = new Promise<void>((resolve) => { open = resolve; });
  const pendingStatus = gated.manager.status({ agent_id: wt.agent_id });
  await waitFor(() => gated.calls.inspect.length >= 2, 2000, "refresh started");
  gated.sessions[0].complete("wt result");
  await waitFor(() => gated.sessions[0].state.messages.length === 1, 2000, "finished during the refresh");
  open();
  gate = undefined;
  const lateView = await pendingStatus;
  assert.equal(lateView.status, "completed", "the snapshot reflects the finished run");
  assert.equal(gated.manager.receiptConsumed(wt.agent_id, 1), true, "and that run's receipt is consumed with it");

  // If a newer run starts while status() awaits the worktree refresh, the returned snapshot is the new running
  // run and the previous completed run's receipt must NOT be marked consumed.
  let gate2: Promise<void> | undefined;
  const replaced = createHarness({
    inspectWorktree: async (wtPath: string) => {
      if (gate2) await gate2;
      return createFakeWorktree(wtPath);
    },
  });
  t.after(() => replaced.manager.shutdown());
  const wt2 = replaced.manager.spawn({ role: "wt2", prompt: "run1", mode: "edit", isolation: "worktree", notify_on_exit: true }, replaced.parent);
  await waitFor(() => replaced.sessions[0]?.prompts.length === 1, 2000, "wt2 run 1 prompt");
  await settled(replaced.manager, wt2.agent_id, "running");
  replaced.sessions[0].complete("run1 done");
  await waitFor(() => replaced.sessions[0].state.messages.length === 1, 2000, "wt2 run 1 finished");
  await waitFor(() => replaced.notifications.length === 1, 2000, "run 1 notification delivered");
  assert.equal(replaced.manager.receiptConsumed(wt2.agent_id, 1), false, "run 1 not yet consumed");
  let open2!: () => void;
  gate2 = new Promise<void>((resolve) => { open2 = resolve; });
  const racingStatus = replaced.manager.status({ agent_id: wt2.agent_id });
  await waitFor(() => replaced.calls.inspect.length >= 2, 2000, "wt2 refresh started");
  await replaced.manager.send({ agent_id: wt2.agent_id, message: "run2" });
  await waitFor(() => replaced.sessions[0].prompts.length === 2, 2000, "wt2 run 2 started during refresh");
  open2();
  gate2 = undefined;
  const view2 = await racingStatus;
  assert.equal(view2.status, "running", "snapshot belongs to run 2");
  assert.equal(replaced.manager.receiptConsumed(wt2.agent_id, 1), false, "run 1 receipt was NOT consumed because run 1 snapshot was not returned");

  // Race A: wait_ms wakes on run #1 (notify_on_exit: true), queued run #2 (notify_on_exit: false) starts during
  // worktree refresh -> status() returns running #2, run #1's deferred notification IS still delivered (ignoring
  // run #2's mute), and receiptConsumed(1) stays false.
  let gateA: Promise<void> | undefined;
  const raceA = createHarness({
    inspectWorktree: async (wtPath: string) => {
      if (gateA) await gateA;
      return createFakeWorktree(wtPath);
    },
  });
  t.after(() => raceA.manager.shutdown());
  const wtA = raceA.manager.spawn({ role: "raceA", prompt: "run1", mode: "edit", isolation: "worktree", notify_on_exit: true }, raceA.parent);
  await waitFor(() => raceA.sessions[0]?.prompts.length === 1, 2000, "raceA run 1 prompt");
  await settled(raceA.manager, wtA.agent_id, "running");
  await raceA.manager.send({ agent_id: wtA.agent_id, message: "run2" });
  let openA!: () => void;
  gateA = new Promise<void>((resolve) => { openA = resolve; });
  const waitingA = raceA.manager.status({ agent_id: wtA.agent_id, wait_ms: 2000 });
  raceA.sessions[0].complete("run1 done");
  await waitFor(() => raceA.sessions[0].prompts.length === 2, 2000, "raceA run 2 started while status awaits worktree");
  // Mute run #2 live while status() is still parked on run #1's reservation: run #1's deferred notify must still fire!
  await raceA.manager.send({ agent_id: wtA.agent_id, notify_on_exit: false });
  assert.equal(raceA.notifications.length, 0, "notification #1 is deferred while status() holds reservation");
  openA();
  gateA = undefined;
  const viewA = await waitingA;
  assert.equal(viewA.status, "running", "returned snapshot belongs to run #2");
  assert.equal(raceA.manager.receiptConsumed(wtA.agent_id, 1), false, "run #1 was not delivered to caller");
  assert.deepEqual(raceA.notifications.map((n) => n.run_token), [1], "run #1 deferred notification flushed despite run #2 mute");

  // Race B: concurrent readers A and B both inspect completed #1; B returns completed #1 first (confirming
  // consumption), then run #2 starts before A finishes its worktree await -> A returns running #2 and MUST NOT
  // undo B's confirmed consumption.
  const gatesB: Array<() => void> = [];
  let interceptB = false;
  const raceB = createHarness({
    inspectWorktree: async (wtPath: string) => {
      if (interceptB) {
        await new Promise<void>((resolve) => { gatesB.push(resolve); });
      }
      return createFakeWorktree(wtPath);
    },
  });
  t.after(() => raceB.manager.shutdown());
  const wtB = raceB.manager.spawn({ role: "raceB", prompt: "run1", mode: "edit", isolation: "worktree", notify_on_exit: true }, raceB.parent);
  await waitFor(() => raceB.sessions[0]?.prompts.length === 1, 2000, "raceB run 1 prompt");
  await settled(raceB.manager, wtB.agent_id, "running");
  raceB.sessions[0].complete("run1 done");
  await waitFor(() => raceB.notifications.length === 1, 2000, "raceB run 1 settled");
  interceptB = true;
  const readerA = raceB.manager.status({ agent_id: wtB.agent_id });
  const readerB = raceB.manager.status({ agent_id: wtB.agent_id });
  await waitFor(() => gatesB.length === 2, 2000, "both readers entered worktree refresh");
  gatesB[1]();
  const viewB = await readerB;
  assert.equal(viewB.status, "completed");
  assert.equal(raceB.manager.receiptConsumed(wtB.agent_id, 1), true);
  interceptB = false;
  await raceB.manager.send({ agent_id: wtB.agent_id, message: "run2" });
  await waitFor(() => raceB.sessions[0].prompts.length === 2, 2000, "raceB run 2 started");
  gatesB[0]();
  const viewAB = await readerA;
  assert.equal(viewAB.status, "running");
  assert.equal(raceB.manager.receiptConsumed(wtB.agent_id, 1), true, "B's confirmed consumption is preserved");
  assert.equal(raceB.notifications.length, 1, "no duplicate notification");

  // Close during await suppresses deferred notification cleanly.
  let gateC: Promise<void> | undefined;
  const raceC = createHarness({
    inspectWorktree: async (wtPath: string) => {
      if (gateC) await gateC;
      return createFakeWorktree(wtPath);
    },
  });
  t.after(() => raceC.manager.shutdown());
  const wtC = raceC.manager.spawn({ role: "raceC", prompt: "run1", mode: "edit", isolation: "worktree", notify_on_exit: true }, raceC.parent);
  await waitFor(() => raceC.sessions[0]?.prompts.length === 1, 2000, "raceC run 1 prompt");
  await settled(raceC.manager, wtC.agent_id, "running");
  let openC!: () => void;
  gateC = new Promise<void>((resolve) => { openC = resolve; });
  const waitingC = raceC.manager.status({ agent_id: wtC.agent_id, wait_ms: 2000 });
  raceC.sessions[0].complete("run1 done");
  await waitFor(() => raceC.calls.inspect.length >= 2, 2000, "raceC entered worktree await");
  const closingC = raceC.manager.close({ agent_id: wtC.agent_id });
  openC();
  gateC = undefined;
  await waitingC;
  await closingC;
  assert.equal(raceC.notifications.length, 0, "closing during await discards deferred notification");

  // send() validates every precondition before committing any of notify/mute/budget/queue.
  const atomic = createHarness();
  t.after(() => atomic.manager.shutdown());
  const busy = atomic.manager.spawn({ role: "busy", prompt: "run", max_turns: 3, notify_on_exit: true }, atomic.parent);
  await waitFor(() => atomic.sessions[0]?.prompts.length === 1, 2000, "busy prompt");
  await settled(atomic.manager, busy.agent_id, "running");
  atomic.sessions[0].emit({ type: "turn_start" });
  atomic.sessions[0].emit({ type: "turn_end" });
  const state = async () => {
    const view = await atomic.manager.status({ agent_id: busy.agent_id });
    return { notify: view.notify_on_exit, max: view.max_turns, queued: view.queued_messages };
  };
  await assert.rejects(atomic.manager.send({ agent_id: busy.agent_id, max_turns: 1, notify_on_exit: false }), /max_turns must exceed the 1 turns/);
  assert.deepEqual(await state(), { notify: true, max: 3, queued: 0 }, "a rejected call changed nothing");
  assert.equal((await atomic.manager.send({ agent_id: busy.agent_id, message: "q0", max_turns: 2, notify_on_exit: false })).status, "running");
  for (let index = 1; index < MINI_SUBAGENT_LIMITS.maxQueuedMessages; index++) await atomic.manager.send({ agent_id: busy.agent_id, message: `q${index}` });
  assert.deepEqual(await state(), { notify: false, max: 2, queued: 4 });
  await assert.rejects(atomic.manager.send({ agent_id: busy.agent_id, message: "overflow", max_turns: 3, notify_on_exit: true }), /Queued message limit reached/);
  assert.deepEqual(await state(), { notify: false, max: 2, queued: 4 }, "overflow rejected without applying the budget or the toggle");

  // A run that is already pausing on max_turns rejects a live raise (and anything else) until it is resumable.
  const pausing = createHarness();
  t.after(() => pausing.manager.shutdown());
  const limited = pausing.manager.spawn({ role: "limited", prompt: "loop", max_turns: 1, notify_on_exit: false }, pausing.parent);
  await waitFor(() => pausing.sessions[0]?.prompts.length === 1, 2000, "limited prompt");
  pausing.sessions[0].emit({ type: "turn_start" });
  pausing.sessions[0].emit({ type: "turn_end" });
  pausing.sessions[0].emit({ type: "turn_start" });
  await assert.rejects(pausing.manager.send({ agent_id: limited.agent_id, max_turns: 5, notify_on_exit: true }), /is pausing after exceeding max_turns; wait for status failed \(resumable: true\)/);
  await assert.rejects(pausing.manager.send({ agent_id: limited.agent_id, message: "late" }), /is pausing after exceeding max_turns/);
  assert.equal((await pausing.manager.status({ agent_id: limited.agent_id })).notify_on_exit, false, "the rejected toggle did not apply");
  await waitFor(() => pausing.sessions[0].aborts >= 1, 2000, "abort");
  pausing.sessions[0].complete("partial");
  await waitFor(async () => (await pausing.manager.status({ agent_id: limited.agent_id })).resumable === true, 2000, "paused");
  await pausing.manager.send({ agent_id: limited.agent_id, max_turns: 2 });
  await waitFor(() => pausing.sessions[0].prompts.length === 2, 2000, "resumed in place");
});

test("status and log scrub startup, tool and cleanup errors", async t => {
  const h = createHarness({ cleanupWorktreeAuto: async () => { throw new Error("token=cleanupsecret"); } });
  t.after(() => h.manager.shutdown());
  const { agent_id } = h.manager.spawn({ role: "test", prompt: "p", mode: "edit", isolation: "worktree" }, h.parent);
  await waitFor(() => h.sessions[0]?.prompts.length === 1);
  h.sessions[0].emit({ type: "tool_execution_start", toolName: "bash token=logsecret" });
  h.sessions[0].fail(new Error("token=promptsecret"));
  await waitFor(async () => (await h.manager.status({ agent_id })).status === "failed");
  assert.doesNotMatch(JSON.stringify(await h.manager.status({ agent_id, include_log: true })), /promptsecret|logsecret/);
  assert.doesNotMatch(JSON.stringify(await h.manager.close({ agent_id })), /cleanupsecret/);
});
