import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { delay, loadExtensionModule, waitFor } from "./test-utils.ts";

const { MiniSubagentManager } = await loadExtensionModule("../manager.ts");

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
  assert.deepEqual(h.notifications[0], { agent_id: spawned.agent_id, role: "reviewer", status: "completed" });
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
  assert.deepEqual(h.notifications[0], { agent_id: waiting.agent_id, role: "waiter", status: "completed" });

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
