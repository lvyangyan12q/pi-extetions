import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ShellTasks } from "../shell-tasks.ts";

function fixture(t: TestContext) {
  const tasks = new ShellTasks();
  t.after(() => tasks.shutdown());
  const launch = (code: string, timeout = 10, interactive = false) => tasks.start({
    shell: process.execPath, args: ["-e", code], cwd: process.cwd(), env: process.env, timeout, interactive,
  });
  return { tasks, launch };
}

test("tracks a running command, returns its actual exit code and keeps a session log", async (t) => {
  const { tasks, launch } = fixture(t);
  const id = await launch('console.log("start"); setTimeout(() => {console.error("end");process.exitCode = 7}, 200)');
  assert.equal(tasks.list()[0].task_id, id);
  const running = await tasks.wait(id, 5);
  assert.equal(running.status, "running");
  assert.equal(running.exit_code, null);
  const done = await tasks.wait(id, 5000);
  assert.equal(done.status, "failed");
  assert.equal(done.exit_code, 7);
  assert.match(done.output, /start[\s\S]*end/);
  assert.match(readFileSync(done.log_path, "utf8"), /start[\s\S]*end/);
  assert.equal((await tasks.kill(id)).status, "failed");
  await tasks.shutdown();
  assert.equal(existsSync(done.log_path), false);
});

test("supports multiple stdin writes, explicit EOF, and rejects writes after exit", async (t) => {
  const { tasks, launch } = fixture(t);
  const id = await launch('process.stdin.pipe(process.stdout)', 10, true);
  await tasks.input(id, "你好\n", false);
  await tasks.input(id, "world\n", true);
  const done = await tasks.wait(id, 5000);
  assert.equal(done.status, "completed");
  assert.equal(done.exit_code, 0);
  assert.equal(done.output, "你好\nworld\n");
  assert.equal(tasks.status(id, 1).output.trim(), "world");
  await assert.rejects(tasks.input(id, "late", false));
});

test("separates wait cancellation from command cancellation and enforces the hard deadline", async (t) => {
  const { tasks, launch } = fixture(t);
  const code = "setInterval(()=>{}, 1000)";
  const id = await launch(code);
  const ctrl = new AbortController();
  const waiting = tasks.wait(id, 30000, ctrl.signal);
  ctrl.abort();
  await assert.rejects(waiting, /abort/i);
  assert.equal(tasks.status(id).status, "running");
  await assert.rejects(tasks.input(id, "text", false));
  const stopped = await Promise.all([tasks.kill(id), tasks.kill(id)]);
  assert.ok(stopped.every((result) => result.status === "cancelled" && result.exit_code === null));
  const timeout = await launch(code, 0.2);
  assert.equal((await tasks.wait(timeout, 6000)).status, "timed_out");
});

test("output is bounded by UTF-8 bytes, and stdout remains drained after the log cap", async (t) => {
  const { tasks, launch } = fixture(t);
  const id = await launch('process.stdout.write("字".repeat(3000000) + "尾部")');
  const result = await tasks.wait(id, 10000);
  assert.equal(result.status, "completed");
  assert.ok(result.output.endsWith("尾部"));
  assert.ok(!result.output.includes("�"));
  assert.ok(Buffer.byteLength(result.output) <= 3000);
  assert.ok(result.truncated && result.log_truncated);
});

test("isolates registries, enforces the concurrency limit and cleans up running children", async (t) => {
  const { tasks, launch } = fixture(t);
  const code = "setInterval(()=>{}, 1000)";
  const ids = await Promise.all(Array.from({ length: 5 }, () => launch(code)));
  assert.throws(() => new ShellTasks().status(ids[0]));
  await assert.rejects(launch(code));
  const pids = tasks.list().map((s) => s.pid);
  await tasks.shutdown();
  await delay(20);
  assert.deepEqual(tasks.list(), []);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0));
});

test("failed launches and invalid timeouts do not leave a task", async (t) => {
  const { tasks, launch } = fixture(t);
  await assert.rejects(launch("", 0));
  await assert.rejects(tasks.start({shell: "missing-executable-pi-shell-guard", args: [], cwd: process.cwd(), env: process.env, timeout: 10}));
  assert.deepEqual(tasks.list(), []);
});

test("normalizes CRLF without false truncation and preserves UTF-8 output tails", async (t) => {
  const { tasks, launch } = fixture(t);
  const short = await launch('process.stdout.write("short\\r\\n")');
  const shortDone = await tasks.wait(short, 5000);
  assert.equal(shortDone.output, "short\n");
  assert.equal(shortDone.truncated, false);
  assert.equal(shortDone.log_truncated, false);

  const long = await launch('process.stdout.write(("中\\n").repeat(4000) + "尾")');
  const longDone = await tasks.wait(long, 5000);
  assert.ok(longDone.output.endsWith("尾"));
  assert.ok(!longDone.output.includes("\uFFFD"));
  assert.equal(longDone.truncated, true);
  assert.equal(longDone.log_truncated, false);
});

test("reports stdin_open false immediately after EOF and rejects subsequent input", async (t) => {
  const { tasks, launch } = fixture(t);
  const id = await launch("process.stdin.pipe(process.stdout)", 10, true);
  await tasks.input(id, "hello\n", true);
  assert.equal(tasks.status(id).stdin_open, false);
  await assert.rejects(tasks.input(id, "late", false), /stdin is closed/);
  await tasks.wait(id, 5000);
});

test("evicts the oldest finished task at the history limit without evicting running work", async (t) => {
  const { tasks, launch } = fixture(t);
  const running = await launch("setInterval(() => {}, 1000)");
  let firstFinished = "";
  let firstLog = "";
  for (let i = 0; i < 19; i++) {
    const id = await launch("process.exit(0)");
    const done = await tasks.wait(id, 5000);
    if (i === 0) {
      firstFinished = id;
      firstLog = done.log_path;
    }
  }
  assert.equal(tasks.list().length, 20);
  const newcomer = await launch("process.exit(0)");
  await tasks.wait(newcomer, 5000);
  const ids = tasks.list().map((task) => task.task_id);
  assert.ok(ids.includes(running));
  assert.ok(!ids.includes(firstFinished));
  assert.equal(existsSync(firstLog), false);
  assert.equal(ids.length, 20);
});

function stopPid(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

test("cancels an orphaned pipe during the drain window and ignores a normal-exit kill race", async (t) => {
  const { tasks, launch } = fixture(t);
  const orphan = await launch(`const {spawn}=require("node:child_process"); const child=spawn(process.execPath,["-e","setTimeout(()=>{}, 1500)"],{stdio:"inherit",detached:true}); console.log(child.pid); child.unref(); process.exit(0);`, 10);
  const draining = await tasks.wait(orphan, 250);
  const descendant = Number(/(\d+)/.exec(draining.output)?.[1]);
  t.after(() => { if (Number.isSafeInteger(descendant)) stopPid(descendant); });
  assert.equal(draining.status, "running");
  const cancelled = await tasks.kill(orphan);
  assert.equal(cancelled.status, "cancelled");
  assert.doesNotMatch(cancelled.error ?? "", /Tree termination failed/);

  const quick = await launch("process.exit(0)");
  const race = await tasks.kill(quick);
  assert.doesNotMatch(race.error ?? "", /Tree termination failed/);
});

test("marks a pipe-drain error without claiming the complete log was truncated", async (t) => {
  const { tasks, launch } = fixture(t);
  const id = await launch(`const {spawn}=require("node:child_process"); const child=spawn(process.execPath,["-e","setTimeout(()=>{}, 2500)"],{stdio:"inherit",detached:true}); console.log(child.pid); child.unref(); process.exit(0);`, 10);
  const waiting = await tasks.wait(id, 250);
  const descendant = Number(/(\d+)/.exec(waiting.output)?.[1]);
  t.after(() => { if (Number.isSafeInteger(descendant)) stopPid(descendant); });
  const drained = await tasks.wait(id, 4000);
  assert.match(drained.error ?? "", /open pipes/);
  assert.equal(drained.log_truncated, false);
});

test("a terminal wait consumes one wake across concurrent waits, including a cancelled waiter", async (t) => {
  const events: Array<{ id: string; status: string; notify: boolean }> = [];
  const tasks = new ShellTasks((summary, notify) => events.push({ id: summary.task_id, status: summary.status, notify }));
  t.after(() => tasks.shutdown());
  const start = (code: string, interactive = false) => tasks.start({
    shell: process.execPath, args: ["-e", code], cwd: process.cwd(), env: process.env, timeout: 10, interactive,
  });

  const quick = await start("process.exit(0)");
  assert.equal(tasks.armNotify(quick), true);
  const quickResult = await tasks.wait(quick, 1000);
  assert.equal(quickResult.status, "completed");
  assert.equal(events.some((event) => event.id === quick && event.notify), false);

  const job = await start("process.stdin.pipe(process.stdout)", true);
  assert.equal(tasks.armNotify(job), true);
  const running = await tasks.wait(job, 0);
  assert.equal(running.status, "running");
  assert.equal(running.wake_armed, true);
  const ac = new AbortController();
  const aborted = tasks.wait(job, 5000, ac.signal);
  const consumers = [tasks.wait(job, 5000), tasks.wait(job, 5000)];
  ac.abort();
  await assert.rejects(aborted, /abort/i);
  await tasks.input(job, "done\n", true);
  for (const result of await Promise.all(consumers)) {
    assert.equal(result.status, "completed");
    assert.equal(result.wake_armed, false);
  }
  assert.equal(tasks.armNotify(job), false);
  assert.deepEqual(events.filter((event) => event.id === job && event.status === "completed"), [
    { id: job, status: "completed", notify: false },
  ]);
});

test("zero, elapsed and aborted waits preserve a later wake when no wait consumes completion", { timeout: 10000 }, async (t) => {
  const notification = Promise.withResolvers<string>();
  const tasks = new ShellTasks((summary, notify) => { if (notify) notification.resolve(summary.task_id); });
  t.after(() => tasks.shutdown());
  const id = await tasks.start({
    shell: process.execPath, args: ["-e", "process.stdin.resume()"], cwd: process.cwd(), env: process.env, timeout: 5, interactive: true,
  });
  assert.equal(tasks.armNotify(id), true);
  assert.equal((await tasks.wait(id, 0)).wake_armed, true);
  assert.equal((await tasks.wait(id, 5)).wake_armed, true);
  const ac = new AbortController();
  const pending = tasks.wait(id, 5000, ac.signal);
  ac.abort();
  await assert.rejects(pending, /abort/i);
  await tasks.input(id, "", true);
  assert.equal(await notification.promise, id);
  assert.equal(tasks.status(id).status, "completed");
});

test("stdin writes reject on timeout or abort instead of hanging on a full pipe", async (t) => {
  const { tasks, launch } = fixture(t);
  const id = await launch("setInterval(() => {}, 1000)", 10, true);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(tasks.input(id, "x", false, { signal: controller.signal }), /abort/i);
  await assert.rejects(tasks.input(id, "", true, { signal: controller.signal }), /abort/i);
  assert.equal(tasks.status(id).stdin_open, true);
  // Non-finite timeoutMs must fall back safely instead of overflowing to 1ms.
  const ok = await tasks.input(id, "hello\n", false, { timeoutMs: Number.POSITIVE_INFINITY });
  assert.equal(ok.stdin_open, true);
  await assert.rejects(tasks.input(id, "x".repeat(1024 * 1024), false, { timeoutMs: 100 }), /timed out/i);
  await tasks.kill(id);
});

test("Windows orphan descendant sweep kills detached grandchildren whose parent shell already exited", { skip: process.platform !== "win32" }, async (t) => {
  const tasks = new ShellTasks();
  t.after(() => tasks.shutdown());
  // Spawn a parent node process that spawns a detached sleeping grandchild (inheriting stdout so pipes stay open) and exits immediately.
  const script = [
    "const { spawn } = require('node:child_process');",
    "const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: ['ignore', process.stdout, process.stderr] });",
    "console.log('ORPHAN_PID=' + c.pid);",
    "c.unref();",
  ].join(" ");
  const id = await tasks.start({
    shell: process.execPath,
    shellKind: "bash",
    args: ["-e", script],
    cwd: process.cwd(),
    env: process.env,
    timeout: 15,
  });
  await new Promise((r) => setTimeout(r, 400));
  const mid = tasks.status(id);
  const match = /ORPHAN_PID=(\d+)/.exec(mid.output);
  assert.ok(match, `expected orphan pid in output, got: ${mid.output}`);
  const orphanPid = Number(match[1]);
  // Kill via tasks.kill: even though parent exited, Windows orphan sweep finds and terminates the grandchild.
  const killed = await tasks.kill(id);
  assert.ok(["cancelled", "completed", "failed"].includes(killed.status));
  let stillAlive = true;
  for (let i = 0; i < 10; i++) {
    try {
      process.kill(orphanPid, 0);
      await new Promise((r) => setTimeout(r, 150));
    } catch {
      stillAlive = false;
      break;
    }
  }
  assert.equal(stillAlive, false, `orphan grandchild pid ${orphanPid} should be terminated`);
});
