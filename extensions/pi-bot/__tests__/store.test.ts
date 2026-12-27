import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import {
  BotStore,
  EMPTY_LOCK_GRACE_MS,
  INBOX_BODY_BUDGET_BYTES,
  MAX_EVENTS,
  MAX_MAILBOX_FILES,
  MAX_MEMORY_BYTES,
  MAX_MESSAGE_BODY_BYTES,
  PiBotError,
  acquireFileLock,
  buildHcBotName,
  createBotStore,
  isInside,
  releaseFileLock,
  resolveBotRoot,
  sliceUtf8ByBytes,
  utf8ByteLength,
  validateBotName,
  validateMessageId,
  validateProfileName,
  validateTaskId,
  validateTeamName,
  type BotMessage,
  type BotRecord,
  type TeamFile,
  type TaskFile,
} from "../store.ts";
import { setupTempBotRoot } from "./test-utils.ts";

function makeTeamFile(team: string, root: string, overrides: Partial<TeamFile> = {}): TeamFile {
  const now = new Date().toISOString();
  return {
    schema_version: 1,
    team,
    status: "active",
    core_id: "core-1",
    coordinator_terminal_id: "term-coord",
    space_id: null,
    control_tab_id: null,
    control_terminal_id: null,
    managed: true,
    cwd: root,
    bots: {},
    pair_guard_reset_at: {},
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function makeTaskFile(team: string, id: string, overrides: Partial<TaskFile> = {}): TaskFile {
  const now = new Date().toISOString();
  return {
    schema_version: 1,
    id,
    team,
    title: "task",
    description: "desc",
    assignee: null,
    depends_on: [],
    status: "pending",
    pending_notify: false,
    guard_reset_at: null,
    status_or_artifact_updated_at: now,
    notes: [],
    artifacts: [],
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function makeRawMessage(team: string, to: string, tsMs: number, body = "hello"): BotMessage {
  return {
    schema_version: 1,
    id: `msg_${randomUUID()}`,
    ts_ms: tsMs,
    ts: new Date(tsMs).toISOString(),
    team,
    from_member: "coordinator",
    to_member: to,
    thread_id: `thr_${randomUUID()}`,
    task_id: null,
    reply_to: null,
    type: "task",
    body,
    artifacts: [],
    hop: 1,
    max_hops: 6,
    non_cascading: false,
  };
}

test("layout initialization, PI_BOT_ROOT isolation, schemas, and path validation", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-layout-");
  assert.equal(resolveBotRoot(), path.resolve(root));
  assert.equal(resolveBotRoot("relative-root"), path.resolve("relative-root"));

  const store = createBotStore();
  assert.equal(store.root, path.resolve(root));
  store.ensureLayout("team_a");
  for (const dir of [
    store.sessionsDir(),
    store.profilesDir(),
    store.tasksDir("team_a"),
    store.mailboxesDir("team_a"),
    store.readDir("team_a"),
    store.eventsDir("team_a"),
  ]) {
    assert.equal(fs.existsSync(dir), true, `expected directory ${dir}`);
  }
  assert.equal(fs.existsSync(path.join(store.memoryDir(), "profiles")), true);
  assert.equal(fs.existsSync(path.join(store.memoryDir(), "teams")), true);

  // Session and team round-trips.
  const session = {
    schema_version: 1 as const,
    coordinator_terminal_id: "term_coord_1",
    active_team: "team_a",
    updated_at: new Date().toISOString(),
  };
  store.writeSession(session);
  assert.deepEqual(store.readSession("term_coord_1"), session);
  store.writeTeam("team_a", makeTeamFile("team_a", root));
  assert.equal(store.readTeam("team_a")?.team, "team_a");

  const taskId = "tsk_1234abcd";
  store.writeTask("team_a", taskId, makeTaskFile("team_a", taskId));
  assert.equal(store.readTask("team_a", taskId)?.id, taskId);
  assert.equal(store.listTasks("team_a").length, 1);

  // Identifier regexes and traversal defense.
  assert.equal(validateTeamName("team_a-1"), "team_a-1");
  assert.equal(validateProfileName("coder_reviewer"), "coder_reviewer");
  assert.equal(validateBotName("coder-1"), "coder-1");
  assert.equal(validateTaskId("tsk_deadbeef"), "tsk_deadbeef");
  assert.equal(validateMessageId("msg_12345678-1234-abcd-ef00-1234567890ab"), "msg_12345678-1234-abcd-ef00-1234567890ab");
  for (const bad of ["../evil", "Upper", "", "a/b", "-bad", "a".repeat(20)]) {
    assert.throws(() => validateTeamName(bad), (err: unknown) => err instanceof PiBotError && err.code === "invalid_input");
  }
  for (const reserved of ["coordinator", "all", "dashboard", "control"]) {
    assert.throws(() => validateBotName(reserved), (err: unknown) => err instanceof PiBotError && err.code === "invalid_input");
  }
  assert.throws(() => validateTaskId("tsk_XYZ"), PiBotError);
  assert.throws(() => validateMessageId("msg_short"), PiBotError);
  assert.throws(() => validateProfileName("../profile"), PiBotError);
  assert.throws(() => buildHcBotName("team_abc_def", "a".repeat(17)), (err: unknown) => err instanceof PiBotError && err.code === "invalid_input");
  assert.throws(
    () => store.mailboxDir("team_a", "../escape"),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  assert.throws(
    () => store.sessionPath("../escape"),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );

  assert.equal(isInside(root, path.join(root, "teams", "team_a")), true);
  assert.equal(isInside(root, path.join(root, "..", "outside")), false);
  assert.equal(isInside(root, root), false);
  assert.equal(isInside("C:/bots", "C:/bots-evil/file"), false);
});

test("file locks: contention timeout, empty lock grace, zombie/expired reclaim, and token-checked release", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-lock-");
  const dir = path.join(root, "locks");
  fs.mkdirSync(dir, { recursive: true });

  // Contention times out cleanly while a live lock exists.
  const held = path.join(dir, "held.lock");
  const heldNow = 10_000;
  fs.writeFileSync(held, JSON.stringify({ pid: process.pid, token: "other", acquired_at: heldNow }));
  let fakeNow = heldNow;
  assert.throws(
    () =>
      acquireFileLock(held, {
        now: () => fakeNow,
        sleep: (ms) => {
          fakeNow += ms;
        },
        random: () => 0.5,
        timeoutMs: 40,
        pollMinMs: 15,
        pollMaxMs: 15,
        pidAlive: () => true,
      }),
    (err: unknown) => err instanceof PiBotError && err.code === "lock_timeout",
  );

  // Release with a wrong token must leave the lock intact.
  const acquired = acquireFileLock(path.join(dir, "token.lock"), { now: () => 20_000, pidAlive: () => true });
  assert.equal(releaseFileLock({ ...acquired, token: "wrong-token" }), false);
  assert.equal(fs.existsSync(acquired.lockPath), true);
  assert.equal(releaseFileLock(acquired), true);
  assert.equal(fs.existsSync(acquired.lockPath), false);

  // Empty/partial lock files are tolerated for the 1000 ms grace window.
  const empty = path.join(dir, "empty.lock");
  fs.writeFileSync(empty, "");
  const mtimeDate = new Date(50_000);
  fs.utimesSync(empty, mtimeDate, mtimeDate);
  const mtimeMs = fs.statSync(empty).mtimeMs;
  let graceNow = mtimeMs + EMPTY_LOCK_GRACE_MS - 100;
  assert.throws(
    () =>
      acquireFileLock(empty, {
        now: () => graceNow,
        sleep: (ms) => {
          graceNow += ms;
        },
        random: () => 0.5,
        timeoutMs: 10,
        pidAlive: () => true,
      }),
    (err: unknown) => err instanceof PiBotError && err.code === "lock_timeout",
  );
  assert.equal(fs.existsSync(empty), true);

  // After the grace window the empty lock is reclaimed via atomic rename.
  const reclaimedEmpty = acquireFileLock(empty, {
    now: () => mtimeMs + EMPTY_LOCK_GRACE_MS + 500,
    timeoutMs: 200,
    pidAlive: () => true,
  });
  assert.equal(fs.existsSync(empty), true);
  assert.equal(releaseFileLock(reclaimedEmpty), true);

  // Dead PID zombie lock reclaim.
  const zombie = path.join(dir, "zombie.lock");
  fs.writeFileSync(zombie, JSON.stringify({ pid: 424242, token: "dead", acquired_at: fakeNow }));
  const reclaimedZombie = acquireFileLock(zombie, {
    now: () => fakeNow + 10,
    pidAlive: (pid) => pid !== 424242,
    timeoutMs: 200,
  });
  assert.equal(reclaimedZombie.pid, process.pid);
  assert.equal(releaseFileLock(reclaimedZombie), true);

  // TTL-expired lock reclaim even when PID is still alive.
  const expired = path.join(dir, "expired.lock");
  fs.writeFileSync(expired, JSON.stringify({ pid: process.pid, token: "old", acquired_at: 1_000 }));
  const reclaimedExpired = acquireFileLock(expired, {
    now: () => 1_000 + 10_000 + 1,
    ttlMs: 10_000,
    pidAlive: () => true,
    timeoutMs: 200,
  });
  assert.equal(fs.existsSync(expired), true);
  assert.equal(releaseFileLock(reclaimedExpired), true);

  // No reclaim temp files are left behind.
  const leftovers = fs.readdirSync(dir).filter((name) => name.includes(".reclaim."));
  assert.deepEqual(leftovers, []);
});

test("atomic rename retries on simulated Windows EPERM/EBUSY and bounds retries", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-rename-");
  let failures = 3;
  let renameCalls = 0;
  const store = new BotStore({
    root,
    sleep: () => {},
    random: () => 0,
    fs: {
      renameSync(oldPath, newPath) {
        renameCalls++;
        if (failures > 0) {
          failures--;
          const err = new Error("simulated Windows sharing violation") as NodeJS.ErrnoException;
          err.code = renameCalls % 2 === 0 ? "EPERM" : "EBUSY";
          throw err;
        }
        fs.renameSync(oldPath, newPath);
      },
    },
  });
  const session = {
    schema_version: 1 as const,
    coordinator_terminal_id: "term_rename",
    active_team: "team1",
    updated_at: new Date().toISOString(),
  };
  store.writeSession(session);
  assert.equal(renameCalls, 4);
  assert.equal(store.readSession("term_rename")?.active_team, "team1");
  assert.equal(
    fs.readdirSync(store.sessionsDir()).filter((name) => name.includes(".tmp.")).length,
    0,
  );

  // Failure after all retries reports a structured storage error and cleans the temp file.
  let alwaysFailCalls = 0;
  const failingStore = new BotStore({
    root,
    sleep: () => {},
    fs: {
      renameSync() {
        alwaysFailCalls++;
        const err = new Error("still locked") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      },
    },
    maxRenameRetries: 2,
  });
  assert.throws(
    () => failingStore.writeSession({ ...session, coordinator_terminal_id: "term_fail" }),
    (err: unknown) => err instanceof PiBotError && err.code === "storage_error",
  );
  assert.equal(alwaysFailCalls, 3);
  assert.equal(
    fs.readdirSync(store.sessionsDir()).filter((name) => name.includes(".tmp.")).length,
    0,
  );
});

test("immutable messages/events do not tear, ignore temp/lock files, and reject bodies over 16 KB", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-msg-");
  let clock = 1_000_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));

  assert.throws(
    () => store.sendMessage("team1", { from_member: "coordinator", to: "coder", body: "x".repeat(MAX_MESSAGE_BODY_BYTES + 1) }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  assert.equal(fs.existsSync(store.mailboxDir("team1", "coder")), false);

  // Two messages in the exact same millisecond still produce independent files.
  const sent1 = store.sendMessage("team1", { from_member: "coordinator", to: "coder", body: "x".repeat(MAX_MESSAGE_BODY_BYTES) });
  const sent2 = store.sendMessage("team1", { from_member: "coordinator", to: "coder", body: "second" });
  assert.notEqual(sent1.message_ids[0], sent2.message_ids[0]);
  assert.equal(store.listMessages("team1", "coder").length, 2);

  // Defensive reads ignore temp/lock/reclaim artifacts.
  const mailbox = store.mailboxDir("team1", "coder");
  fs.writeFileSync(path.join(mailbox, ".tmp.partial"), "{broken");
  fs.writeFileSync(path.join(mailbox, "junk.json.lock"), "{broken");
  fs.writeFileSync(path.join(mailbox, "123_msg_00000000-0000-0000-0000-000000000000.json.tmp.1.ab"), "{broken");
  fs.writeFileSync(path.join(mailbox, "123_msg_00000000-0000-0000-0000-000000000000.json.reclaim.1.ab"), "{broken");
  assert.equal(store.listMessages("team1", "coder").length, 2);

  const event = store.appendEvent("team1", { kind: "mail", actor: "coordinator", target: "coder", summary: { ok: true } });
  assert.ok(event.id.startsWith("evt_"));
  assert.equal(store.listEvents("team1").length, 3);
  assert.ok(store.listEvents("team1").some((evt) => evt.id === event.id));
});

test("8 KB UTF-8 inbox truncation on multibyte text and body_offset continuation", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-utf8-");
  const store = new BotStore({ root });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));

  const originalBody = "中".repeat(3000); // 9000 UTF-8 bytes, <= 16 KB
  const totalBytes = utf8ByteLength(originalBody);
  assert.equal(totalBytes, 9000);
  const sent = store.sendMessage("team1", { from_member: "coordinator", to: "coder", body: originalBody });

  const first = store.inbox("team1", "coder", { limit: 5, mark_read: true });
  assert.equal(first.messages.length, 1);
  const part1 = first.messages[0];
  assert.equal(part1.id, sent.message_ids[0]);
  assert.equal(part1.truncated, true);
  assert.ok(utf8ByteLength(part1.body) <= INBOX_BODY_BUDGET_BYTES);
  assert.equal(part1.body.includes("\uFFFD"), false);
  assert.equal(part1.total_bytes, totalBytes);
  assert.equal(typeof part1.next_offset, "number");
  assert.equal(part1.next_offset, utf8ByteLength(part1.body));
  assert.equal(first.marked_read_count, 0);
  assert.equal(first.remaining_unread, 1);
  assert.deepEqual(store.getReadState("team1", "coder").read_ids, []);

  const second = store.inbox("team1", "coder", {
    message_id: part1.id,
    body_offset: part1.next_offset,
    mark_read: true,
  });
  assert.equal(second.messages.length, 1);
  assert.equal(second.messages[0].truncated, false);
  assert.equal(second.marked_read_count, 1);
  assert.equal(second.remaining_unread, 0);
  assert.equal(part1.body + second.messages[0].body, originalBody);
  assert.deepEqual(store.getReadState("team1", "coder").read_ids, [part1.id]);

  // slice helper preserves UTF-8 boundaries even with tiny budgets.
  const tiny = sliceUtf8ByBytes("中文abc", 0, 3);
  assert.equal(tiny.text, "中");
  assert.equal(tiny.next_offset, 3);
  const midByte = sliceUtf8ByBytes("中文abc", 1, 3);
  assert.equal(midByte.text, "文");
});

test("inbox applies task filter + limit and only marks returned messages read", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-inbox-");
  let clock = 2_000_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));
  const taskId = "tsk_abcdef12";

  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    clock += 10;
    const task = i < 3 ? taskId : null;
    const sent = store.sendMessage("team1", {
      from_member: "coordinator",
      to: "coder",
      task_id: task,
      body: `message-${i}`,
    });
    ids.push(sent.message_ids[0]);
  }

  const result = store.inbox("team1", "coder", {
    task_id: taskId,
    limit: 2,
    mark_read: true,
  });
  assert.deepEqual(result.messages.map((m) => m.id), ids.slice(0, 2));
  assert.equal(result.marked_read_count, 2);
  assert.equal(result.remaining_unread, 3);
  assert.deepEqual(store.getReadState("team1", "coder").read_ids, ids.slice(0, 2));

  const rest = store.inbox("team1", "coder", { unread_only: true, limit: 50, mark_read: false });
  assert.deepEqual(rest.messages.map((m) => m.id), ids.slice(2));
  assert.equal(rest.marked_read_count, 0);
  assert.deepEqual(store.getReadState("team1", "coder").read_ids, ids.slice(0, 2));
});

test("mailbox pruning over 500 files never deletes unread messages and drops read_ids only after unlink", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-prune-");
  const store = new BotStore({ root });
  store.ensureLayout("team1");
  const mailbox = store.mailboxDir("team1", "coder");
  fs.mkdirSync(mailbox, { recursive: true });

  const ids: string[] = [];
  const baseTs = 1_600_000_000_000;
  for (let i = 0; i < MAX_MAILBOX_FILES + 5; i++) {
    const msg = makeRawMessage("team1", "coder", baseTs + i, `msg-${i}`);
    ids.push(msg.id);
    const file = path.join(mailbox, `${msg.ts_ms}_${msg.id}.json`);
    fs.writeFileSync(file, JSON.stringify(msg));
  }
  assert.equal(fs.readdirSync(mailbox).length, 505);

  // Mark 6 messages in the middle as read; oldest 10 stay unread.
  const readIds = ids.slice(10, 16);
  const marked = store.markRead("team1", "coder", readIds);
  assert.deepEqual(marked.marked, readIds);

  const remainingFiles = fs.readdirSync(mailbox).filter((name) => name.endsWith(".json"));
  assert.equal(remainingFiles.length, MAX_MAILBOX_FILES);

  // Oldest unread messages remain untouched.
  for (let i = 0; i < 10; i++) {
    assert.equal(fs.existsSync(path.join(mailbox, `${baseTs + i}_${ids[i]}.json`)), true);
  }
  // First 5 read files were deleted, and their ids were removed from read state.
  for (let i = 10; i < 15; i++) {
    assert.equal(fs.existsSync(path.join(mailbox, `${baseTs + i}_${ids[i]}.json`)), false);
  }
  // The 6th read id stays because its file still exists.
  assert.equal(fs.existsSync(path.join(mailbox, `${baseTs + 15}_${ids[15]}.json`)), true);
  assert.deepEqual(store.getReadState("team1", "coder").read_ids, [ids[15]]);

  // A subsequent inbox sees the 499 unread files without resurrecting anything.
  const inbox = store.inbox("team1", "coder", { limit: 50, mark_read: false });
  assert.equal(inbox.remaining_unread, 499);
  assert.equal(inbox.messages.some((m) => m.id === ids[10]), false);
});

test("loop guards: max_hops chain tracking, reply_to inheritance, and blocked alert", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-loop-hops-");
  let clock = 3_000_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));

  assert.throws(
    () => store.sendMessage("team1", { from_member: "coordinator", to: "coder", reply_to: "msg_00000000-0000-0000-0000-000000000000", body: "x" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );

  let previousId: string | null = null;
  let previousThread = "";
  for (let i = 1; i <= 6; i++) {
    clock += 10;
    const from = i % 2 === 1 ? "coordinator" : "coder";
    const to = i % 2 === 1 ? "coder" : "coordinator";
    const sent = store.sendMessage("team1", {
      from_member: from,
      to,
      reply_to: previousId,
      body: `hop-${i}`,
    });
    const message = sent.messages[0];
    assert.equal(message.hop, i);
    if (i === 1) {
      previousThread = message.thread_id;
    } else {
      assert.equal(message.thread_id, previousThread);
      assert.equal(sent.hop, i);
    }
    previousId = message.id;
  }

  clock += 10;
  assert.throws(
    () =>
      store.sendMessage("team1", {
        from_member: "coder",
        to: "coordinator",
        reply_to: previousId,
        body: "hop-7",
      }),
    (err: unknown) => err instanceof PiBotError && err.code === "loop_guard_triggered" && (err.details as { guard?: string }).guard === "max_hops",
  );

  const alerts = store.listMessages("team1", "coordinator").filter((m) => m.type === "blocked");
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].body, /loop_guard_triggered/);
});

test("loop guards: task_id default thread reuse, 24-message task budget, and coordinator reset watermark", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-loop-task-");
  let clock = 4_000_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));
  const taskId = "tsk_0a0b0c0d";
  store.writeTask("team1", taskId, makeTaskFile("team1", taskId, { status_or_artifact_updated_at: new Date(clock).toISOString() }));

  // Without reply_to, a task message reuses the task's latest thread and increments hop.
  clock += 10;
  const first = store.sendMessage("team1", { from_member: "coordinator", to: "coder", task_id: taskId, body: "first" });
  clock += 10;
  const second = store.sendMessage("team1", { from_member: "coder", to: "coordinator", task_id: taskId, body: "second" });
  assert.equal(second.thread_id, first.thread_id);
  assert.equal(second.hop, 2);

  // Use unique threads one-way to isolate the 24-message task budget.
  const budgetTask = "tsk_11223344";
  store.writeTask("team1", budgetTask, makeTaskFile("team1", budgetTask, { status_or_artifact_updated_at: new Date(clock).toISOString() }));
  for (let i = 0; i < 24; i++) {
    clock += 10;
    store.sendMessage("team1", {
      from_member: "coordinator",
      to: "coder",
      task_id: budgetTask,
      thread_id: `thr_unique_${i}`,
      hop: 1,
      body: `budget-${i}`,
    });
  }
  clock += 10;
  assert.throws(
    () =>
      store.sendMessage("team1", {
        from_member: "coordinator",
        to: "coder",
        task_id: budgetTask,
        thread_id: "thr_unique_24",
        body: "budget-24",
      }),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "loop_guard_triggered" &&
      (err.details as { guard?: string }).guard === "task_budget",
  );

  // Coordinator-level task guard_reset_at clears the watermark and allows a new message.
  store.updateTask("team1", budgetTask, (current) => {
    assert.ok(current);
    return { ...current!, guard_reset_at: new Date(clock).toISOString(), updated_at: new Date(clock).toISOString() };
  });
  clock += 10;
  const afterReset = store.sendMessage("team1", {
    from_member: "coordinator",
    to: "coder",
    task_id: budgetTask,
    thread_id: "thr_unique_after_reset",
    body: "after reset",
  });
  assert.equal(afterReset.ok, true);
});

test("loop guards: pair ping-pong 4 round trips (8 alternations) and coordinator pair reset", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-loop-pair-");
  let clock = 5_000_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));

  for (let i = 0; i < 7; i++) {
    clock += 10;
    const from = i % 2 === 0 ? "coder" : "reviewer";
    const to = i % 2 === 0 ? "reviewer" : "coder";
    store.sendMessage("team1", { from_member: from, to, body: `ping-${i}` });
  }

  clock += 10;
  assert.throws(
    () => store.sendMessage("team1", { from_member: "reviewer", to: "coder", body: "ping-7" }),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "loop_guard_triggered" &&
      (err.details as { guard?: string }).guard === "pair_ping_pong",
  );
  const blockedAlerts = store.listMessages("team1", "coordinator").filter((m) => m.type === "blocked");
  assert.equal(blockedAlerts.length, 1);

  // Coordinator resets the pair watermark.
  const pair = ["coder", "reviewer"].sort().join("|");
  store.updateTeam("team1", (current) => {
    assert.ok(current);
    return {
      ...current!,
      pair_guard_reset_at: { ...current!.pair_guard_reset_at, [pair]: new Date(clock).toISOString() },
      updated_at: new Date(clock).toISOString(),
    };
  });
  clock += 10;
  const allowed = store.sendMessage("team1", { from_member: "reviewer", to: "coder", body: "after reset" });
  assert.equal(allowed.ok, true);
});

test("events directory automatically prunes to the newest 2000 files by filename", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-events-");
  const store = new BotStore({ root });
  store.ensureLayout("team1");
  const eventsDir = store.eventsDir("team1");
  const baseTs = 1_000_000_000_000;
  for (let i = 0; i < MAX_EVENTS + 1; i++) {
    const id = `evt_${String(i).padStart(8, "0")}`;
    const tsMs = baseTs + i;
    const event = {
      schema_version: 1,
      id,
      ts_ms: tsMs,
      ts: new Date(tsMs).toISOString(),
      team: "team1",
      kind: "team",
      actor: "test",
      target: null,
      task_id: null,
      summary: { i },
    };
    fs.writeFileSync(
      path.join(eventsDir, `${String(tsMs).padStart(15, "0")}_${String(i).padStart(8, "0")}.json`),
      JSON.stringify(event),
    );
  }
  const added = store.appendEvent("team1", { kind: "alert", actor: "test", summary: { newest: true } });
  const files = fs.readdirSync(eventsDir).filter((name) => name.endsWith(".json")).sort();
  assert.equal(files.length, MAX_EVENTS);
  // Two oldest direct files were pruned.
  assert.equal(files.includes(`${String(baseTs).padStart(15, "0")}_00000000.json`), false);
  assert.equal(files.includes(`${String(baseTs + 1).padStart(15, "0")}_00000001.json`), false);
  const listed = store.listEvents("team1");
  assert.equal(listed.length, MAX_EVENTS);
  assert.ok(listed.some((evt) => evt.id === added.id));
});

test("pair_guard_reset_at does not reset max_hops or task_budget", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-pair-scope-");
  let clock = 7_000_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));

  // Build a 6-hop thread, then reset only pair_guard_reset_at.
  let previousId: string | null = null;
  for (let i = 1; i <= 6; i++) {
    clock += 10;
    const from = i % 2 === 1 ? "coordinator" : "coder";
    const to = i % 2 === 1 ? "coder" : "coordinator";
    const sent = store.sendMessage("team1", {
      from_member: from,
      to,
      reply_to: previousId,
      body: `hop-${i}`,
    });
    previousId = sent.message_ids[0];
  }
  const pair = ["coder", "coordinator"].sort().join("|");
  clock += 10;
  const resetAt = new Date(clock).toISOString();
  store.updateTeam("team1", (current) => ({
    ...current!,
    pair_guard_reset_at: { ...current!.pair_guard_reset_at, [pair]: resetAt },
    updated_at: resetAt,
  }));
  clock += 10;
  assert.throws(
    () => store.sendMessage("team1", { from_member: "coder", to: "coordinator", reply_to: previousId, body: "hop-7" }),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "loop_guard_triggered" &&
      (err.details as { guard?: string }).guard === "max_hops",
  );

  // Build 24 task-scoped messages, then reset only pair_guard_reset_at.
  const taskId = "tsk_aaaa1111";
  store.writeTask("team1", taskId, makeTaskFile("team1", taskId, { status_or_artifact_updated_at: new Date(clock).toISOString() }));
  for (let i = 0; i < 24; i++) {
    clock += 10;
    store.sendMessage("team1", {
      from_member: "coordinator",
      to: "coder",
      task_id: taskId,
      thread_id: `thr_budget_${i}`,
      hop: 1,
      body: `budget-${i}`,
    });
  }
  clock += 10;
  const pair2 = ["coder", "coordinator"].sort().join("|");
  const resetAt2 = new Date(clock).toISOString();
  store.updateTeam("team1", (current) => ({
    ...current!,
    pair_guard_reset_at: { ...current!.pair_guard_reset_at, [pair2]: resetAt2 },
    updated_at: resetAt2,
  }));
  clock += 10;
  assert.throws(
    () =>
      store.sendMessage("team1", {
        from_member: "coordinator",
        to: "coder",
        task_id: taskId,
        thread_id: "thr_budget_after_reset",
        body: "budget-24",
      }),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "loop_guard_triggered" &&
      (err.details as { guard?: string }).guard === "task_budget",
  );
});

test("system blocked alerts are excluded from loop-guard counts and task thread/hop lookup", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-alert-exclude-");
  let clock = 8_000_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));
  const taskId = "tsk_bbbb2222";
  store.writeTask("team1", taskId, makeTaskFile("team1", taskId, { status_or_artifact_updated_at: new Date(clock).toISOString() }));

  clock += 10;
  const first = store.sendMessage("team1", { from_member: "coordinator", to: "coder", task_id: taskId, body: "first" });
  clock += 10;
  const alert = store.writeBlockedAlert("team1", "coder", taskId, "thr_alert_only", "spurious alert");
  assert.equal(alert.type, "blocked");
  assert.equal(alert.non_cascading, true);

  // Later task message must ignore the alert when inheriting thread/hop.
  clock += 10;
  const second = store.sendMessage("team1", { from_member: "coder", to: "coordinator", task_id: taskId, body: "second" });
  assert.equal(second.thread_id, first.thread_id);
  assert.equal(second.hop, 2);

  // Add more system alerts on the same thread; they must not consume loop-budget counts.
  for (let i = 0; i < 4; i++) {
    clock += 10;
    store.writeBlockedAlert("team1", "coder", taskId, first.thread_id, `noise-${i}`);
  }
  clock += 10;
  const third = store.sendMessage("team1", {
    from_member: "coordinator",
    to: "coder",
    task_id: taskId,
    reply_to: second.message_ids[0],
    body: "third",
  });
  assert.equal(third.ok, true);
  assert.equal(third.hop, 3);
  assert.equal(third.thread_id, first.thread_id);
});

test("hop resets after task guard_reset_at watermark and explicit hop over max_hops is rejected", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-guard-reset-hop-");
  let clock = 9_000_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));
  const taskId = "tsk_cccc3333";
  store.writeTask("team1", taskId, makeTaskFile("team1", taskId, { status_or_artifact_updated_at: new Date(clock).toISOString() }));

  clock += 10;
  const m1 = store.sendMessage("team1", { from_member: "coordinator", to: "coder", task_id: taskId, body: "m1" });
  clock += 10;
  const m2 = store.sendMessage("team1", {
    from_member: "coder",
    to: "coordinator",
    task_id: taskId,
    reply_to: m1.message_ids[0],
    body: "m2",
  });
  assert.equal(m2.hop, 2);
  assert.equal(m2.thread_id, m1.thread_id);

  // Reset watermark at m2's timestamp; m2 is not strictly newer than the watermark.
  const resetAt = new Date(clock).toISOString();
  store.updateTask("team1", taskId, (current) => ({
    ...current!,
    guard_reset_at: resetAt,
    updated_at: resetAt,
  }));

  clock += 10;
  const m3 = store.sendMessage("team1", {
    from_member: "coordinator",
    to: "coder",
    task_id: taskId,
    reply_to: m2.message_ids[0],
    body: "m3",
  });
  assert.equal(m3.thread_id, m1.thread_id);
  assert.equal(m3.hop, 1);

  clock += 10;
  const m4 = store.sendMessage("team1", { from_member: "coder", to: "coordinator", task_id: taskId, body: "m4" });
  assert.equal(m4.thread_id, m1.thread_id);
  assert.equal(m4.hop, 2);

  // A task whose only prior message is older than guard_reset_at starts fresh at hop=1.
  const taskId2 = "tsk_dddd4444";
  store.writeTask("team1", taskId2, makeTaskFile("team1", taskId2, { status_or_artifact_updated_at: new Date(clock).toISOString() }));
  clock += 10;
  const old = store.sendMessage("team1", { from_member: "coordinator", to: "coder", task_id: taskId2, body: "old" });
  const resetAt2 = new Date(clock).toISOString();
  store.updateTask("team1", taskId2, (current) => ({
    ...current!,
    guard_reset_at: resetAt2,
    updated_at: resetAt2,
  }));
  clock += 10;
  const fresh = store.sendMessage("team1", { from_member: "coder", to: "coordinator", task_id: taskId2, body: "fresh" });
  assert.equal(fresh.hop, 1);
  assert.notEqual(fresh.thread_id, old.thread_id);

  clock += 10;
  assert.throws(
    () =>
      store.sendMessage("team1", {
        from_member: "coordinator",
        to: "coder",
        task_id: taskId2,
        thread_id: "thr_explicit",
        hop: 7,
        max_hops: 6,
        body: "too-high",
      }),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "loop_guard_triggered" &&
      (err.details as { guard?: string }).guard === "max_hops",
  );
});

test("diagnostic event append failure never fails an already-persisted message", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-event-resilience-");
  let clock = 10_000_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));
  store.appendEvent = () => {
    throw new Error("simulated event directory failure");
  };

  clock += 10;
  const sent = store.sendMessage("team1", { from_member: "coordinator", to: "coder", body: "persisted despite event failure" });
  assert.equal(sent.ok, true);
  const persisted = store.listMessages("team1", "coder");
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].id, sent.message_ids[0]);
});

test("zero-padded timestamp filenames sort chronologically across digit widths", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-filename-sort-");
  let clock = 9;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));

  for (const ts of [9, 500, 1_000_000]) {
    clock = ts;
    store.sendMessage("team1", { from_member: "coordinator", to: "coder", body: `ts-${ts}` });
  }
  const messages = store.listMessages("team1", "coder");
  assert.deepEqual(messages.map((m) => m.ts_ms), [9, 500, 1_000_000]);
  for (const msg of messages) {
    assert.match(store.messageFileName(msg), /^\d{15}_msg_[0-9a-f-]{36}\.json$/);
  }

  store.appendEvent("team1", { kind: "alert", actor: "test", summary: { ts: 9 }, ts_ms: 9 });
  store.appendEvent("team1", { kind: "alert", actor: "test", summary: { ts: 1_000_000 }, ts_ms: 1_000_000 });
  const eventFiles = fs.readdirSync(store.eventsDir("team1")).filter((name) => name.endsWith(".json")).sort();
  assert.ok(eventFiles.length >= 2);
  assert.match(eventFiles[0], new RegExp(`^${String(9).padStart(15, "0")}_`));
  assert.match(eventFiles[eventFiles.length - 1], new RegExp(`^${String(1_000_000).padStart(15, "0")}_`));
  for (const name of eventFiles) assert.match(name, /^\d{15}_/);
});

test("broadcast requires coordinator, expands to live bots excluding sender, and marks non_cascading", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-broadcast-");
  let clock = 6_000_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  const base = makeTeamFile("team1", root);
  const now = new Date().toISOString();
  const bot = (name: string, status: "live" | "stopped") => ({
    name,
    hc_name: `bot-team1-${name}`,
    terminal_id: status === "live" ? `term_${name}` : null,
    core_id: "core-1",
    role: name,
    mode: "readonly" as const,
    profile: null,
    model: null,
    thinking: null,
    can_spawn: false,
    isolation: "none" as const,
    cwd: root,
    worktree_path: null,
    child_cwd: root,
    base_head: null,
    repo_root: null,
    managed: true,
    status,
    current_task_id: null,
    last_active_at: now,
    created_at: now,
  });
  store.writeTeam("team1", {
    ...base,
    bots: {
      coder: bot("coder", "live"),
      reviewer: bot("reviewer", "live"),
      old: bot("old", "stopped"),
    },
  });

  assert.throws(
    () => store.sendMessage("team1", { from_member: "coder", to: "all", body: "nope" }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );

  clock += 10;
  const sent = store.sendMessage("team1", { from_member: "coordinator", to: "all", body: "hello all" });
  assert.deepEqual(sent.targets.sort(), ["coder", "reviewer"]);
  assert.equal(sent.message_ids.length, 2);
  assert.ok(sent.messages.every((m) => m.non_cascading === true));
  assert.equal(store.listMessages("team1", "old").length, 0);
  assert.equal(store.listMessages("team1", "coder").length, 1);
});

test("profiles validate strict snake_case schema, paths, enums, and missing files", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-profiles-");
  const store = new BotStore({ root });
  store.ensureLayout();

  const valid = {
    name: "coder",
    role: "Backend Reviewer",
    mode: "readonly",
    system_prompt: "review carefully",
    model: "provider/model",
    thinking: "high",
    isolation: "worktree",
    can_spawn: true,
  };
  assert.equal(store.profilePath("coder"), path.join(store.profilesDir(), "coder.json"));
  assert.equal(isInside(root, store.profilePath("coder")), true);
  fs.writeFileSync(store.profilePath("coder"), JSON.stringify(valid));
  assert.deepEqual(store.loadProfile("coder"), valid);

  assert.throws(
    () => store.loadProfile("missing"),
    (err: unknown) => err instanceof PiBotError && err.code === "not_found",
  );
  for (const badName of ["../escape", "Upper", "a/b", ""]) {
    assert.throws(
      () => store.loadProfile(badName),
      (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
    );
    assert.throws(
      () => store.profilePath(badName),
      (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
    );
  }

  const invalidCases: Array<[string, string]> = [
    ["camel_field", JSON.stringify({ name: "camel_field", role: "x", systemPrompt: "nope" })],
    ["wrong_name", JSON.stringify({ name: "other", role: "x" })],
    ["no_role", JSON.stringify({ name: "no_role" })],
    ["bad_mode", JSON.stringify({ name: "bad_mode", role: "x", mode: "write" })],
    ["bad_thinking", JSON.stringify({ name: "bad_thinking", role: "x", thinking: "super" })],
    ["bad_isolation", JSON.stringify({ name: "bad_isolation", role: "x", isolation: "container" })],
    ["bad_can_spawn", JSON.stringify({ name: "bad_can_spawn", role: "x", can_spawn: "yes" })],
    ["bad_model", JSON.stringify({ name: "bad_model", role: "x", model: 42 })],
    ["bad_prompt", JSON.stringify({ name: "bad_prompt", role: "x", system_prompt: [] })],
    ["bad_json", "{not json"],
  ];
  for (const [name, text] of invalidCases) {
    fs.writeFileSync(store.profilePath(name), text);
    assert.throws(
      () => store.loadProfile(name),
      (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
      `expected invalid_input for profile ${name}`,
    );
  }
});

test("memory paths are deterministic, isolated, and truncate to <= 8 KB on UTF-8 boundaries", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-memory-");
  const store = new BotStore({ root });
  store.ensureLayout("team1");

  const teamMemory = store.memoryPath("team1", "coder");
  assert.equal(
    teamMemory,
    path.join(root, "memory", "teams", "team1", "coder", "MEMORY.md"),
  );
  assert.equal(isInside(root, teamMemory), true);
  const profileMemory = store.memoryPath("team1", "coder", "reviewer_profile");
  assert.equal(
    profileMemory,
    path.join(root, "memory", "profiles", "reviewer_profile", "MEMORY.md"),
  );
  assert.equal(isInside(root, profileMemory), true);

  for (const bad of [
    () => store.memoryPath("../bad", "coder"),
    () => store.memoryPath("team1", "../bad"),
    () => store.memoryPath("team1", "coder", "../bad"),
    () => store.memoryPath("team1", "coordinator"),
  ]) {
    assert.throws(bad, (err: unknown) => err instanceof PiBotError && err.code === "invalid_input");
  }

  const missing = store.readMemory("team1", "coder");
  assert.equal(missing.exists, false);
  assert.equal(missing.text, "");
  assert.equal(missing.truncated, false);

  fs.mkdirSync(path.dirname(teamMemory), { recursive: true });
  fs.writeFileSync(teamMemory, "small memory", "utf8");
  const small = store.readMemory("team1", "coder");
  assert.equal(small.exists, true);
  assert.equal(small.text, "small memory");
  assert.equal(small.truncated, false);

  const big = "中".repeat(4000); // 12,000 UTF-8 bytes
  fs.writeFileSync(teamMemory, big, "utf8");
  const truncated = store.readMemory("team1", "coder");
  assert.equal(truncated.exists, true);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.bytes, 12000);
  assert.ok(utf8ByteLength(truncated.text) <= MAX_MEMORY_BYTES);
  assert.ok(truncated.text.includes("truncated to 8 KB"));
  assert.equal(truncated.text.includes("\uFFFD"), false);
  assert.ok(truncated.text.startsWith("中"));

  fs.mkdirSync(path.dirname(profileMemory), { recursive: true });
  fs.writeFileSync(profileMemory, big, "utf8");
  const profileRead = store.readMemory("team1", "coder", "reviewer_profile");
  assert.equal(profileRead.path, profileMemory);
  assert.equal(profileRead.truncated, true);
  assert.ok(utf8ByteLength(profileRead.text) <= MAX_MEMORY_BYTES);
});

function makeStoreBot(name: string, team: string, root: string, overrides: Partial<BotRecord> = {}): BotRecord {
  const now = new Date().toISOString();
  return {
    name,
    hc_name: `bot-${team}-${name}`,
    terminal_id: `term_${name}`,
    core_id: "core-1",
    role: name,
    mode: "readonly",
    profile: null,
    model: null,
    thinking: null,
    can_spawn: false,
    isolation: "none",
    cwd: root,
    worktree_path: null,
    child_cwd: root,
    base_head: null,
    repo_root: null,
    managed: true,
    status: "live",
    current_task_id: null,
    last_active_at: now,
    created_at: now,
    ...overrides,
  };
}

test("lock protocol retries transient NTFS errors, skips stale checks on read failure, preserves fresh reclaim tokens, and readJsonFile retries EPERM/EBUSY/EACCES", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-lock-ntfs-");
  const dir = path.join(root, "locks");
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, "target.lock");

  // (a) Non-ENOENT readFileSync during inspection must not treat the lock as empty/stale.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: "old", acquired_at: 1 }));
  const origRead = fs.readFileSync;
  let readFailures = 0;
  let fakeNow = 100_000;
  try {
    (fs as any).readFileSync = function (p: any, ...args: any[]) {
      if (String(p) === lockPath) {
        readFailures++;
        throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
      }
      return origRead.call(fs, p, ...args);
    };
    assert.throws(
      () =>
        acquireFileLock(lockPath, {
          now: () => fakeNow,
          sleep: (ms) => {
            fakeNow += ms;
          },
          random: () => 0.5,
          timeoutMs: 40,
          pollMinMs: 5,
          pollMaxMs: 5,
          pidAlive: () => false,
        }),
      (err: unknown) => err instanceof PiBotError && err.code === "lock_timeout",
    );
  } finally {
    (fs as any).readFileSync = origRead;
  }
  assert.ok(readFailures >= 1);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token, "old");
  fs.unlinkSync(lockPath);

  // (b) openSync('wx') EPERM/EBUSY is retried until success.
  let busyOpenCount = 0;
  const origOpen = fs.openSync;
  try {
    (fs as any).openSync = function (p: any, ...args: any[]) {
      if (String(p) === lockPath && busyOpenCount < 2) {
        busyOpenCount++;
        throw Object.assign(new Error("delete pending"), {
          code: busyOpenCount === 1 ? "EPERM" : "EBUSY",
        });
      }
      return origOpen.call(fs, p, ...args);
    };
    let busyNow = 2_000;
    const acquired = acquireFileLock(lockPath, {
      now: () => busyNow,
      sleep: (ms) => {
        busyNow += ms;
      },
      random: () => 0.5,
      timeoutMs: 100,
      pollMinMs: 5,
      pollMaxMs: 5,
    });
    assert.equal(busyOpenCount, 2);
    assert.equal(releaseFileLock(acquired), true);
  } finally {
    (fs as any).openSync = origOpen;
  }

  // (c) Reclaim must re-read under the sibling reclaim lock and never delete a fresh
  // live token that replaced the stale lock between inspection and reclaim.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: "stale-token", acquired_at: 0 }));
  const freshToken = "fresh-live-token";
  const freshPayload = JSON.stringify({ pid: process.pid, token: freshToken, acquired_at: 5_000 });
  const origReadForRace = fs.readFileSync;
  const origRenameForRace = fs.renameSync;
  let raceReads = 0;
  let raceRenames = 0;
  try {
    (fs as any).readFileSync = function (p: any, ...args: any[]) {
      if (String(p) === lockPath) {
        raceReads++;
        if (raceReads === 2) {
          fs.writeFileSync(lockPath, freshPayload);
          return freshPayload;
        }
      }
      return origReadForRace.call(fs, p, ...args);
    };
    (fs as any).renameSync = function (oldPath: any, ...args: any[]) {
      if (String(oldPath) === lockPath) raceRenames++;
      return origRenameForRace.call(fs, oldPath, ...args);
    };
    let raceNow = 5_000;
    assert.throws(
      () =>
        acquireFileLock(lockPath, {
          now: () => raceNow,
          sleep: (ms) => {
            raceNow += ms;
          },
          random: () => 0.5,
          timeoutMs: 30,
          pollMinMs: 5,
          pollMaxMs: 5,
          pidAlive: (pid) => pid === process.pid,
        }),
      (err: unknown) => err instanceof PiBotError && err.code === "lock_timeout",
    );
  } finally {
    (fs as any).readFileSync = origReadForRace;
    (fs as any).renameSync = origRenameForRace;
  }
  assert.ok(raceReads >= 2);
  assert.equal(raceRenames, 0);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token, freshToken);
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.includes(".reclaim.")),
    [],
  );
  fs.unlinkSync(lockPath);

  // (d) releaseFileLock retries unlinkSync on EPERM/EBUSY with injected sleep.
  const releasedLock = acquireFileLock(lockPath, { now: () => 3_000, pidAlive: () => true });
  const origUnlink = fs.unlinkSync;
  let unlinkAttempts = 0;
  let releaseSlept = 0;
  try {
    (fs as any).unlinkSync = function (p: any) {
      if (String(p) === lockPath && unlinkAttempts < 2) {
        unlinkAttempts++;
        throw Object.assign(new Error("busy unlink"), {
          code: unlinkAttempts === 1 ? "EPERM" : "EBUSY",
        });
      }
      return origUnlink.call(fs, p);
    };
    assert.equal(
      releaseFileLock(releasedLock, {
        sleep: (ms) => {
          releaseSlept += ms;
        },
      }),
      true,
    );
  } finally {
    (fs as any).unlinkSync = origUnlink;
  }
  assert.equal(unlinkAttempts, 2);
  assert.ok(releaseSlept > 0);
  assert.equal(fs.existsSync(lockPath), false);

  // (e) readJsonFile retries EPERM/EBUSY/EACCES once.
  const store = new BotStore({ root, sleep: () => {}, readRetryDelayMs: 0 });
  for (const code of ["EPERM", "EBUSY", "EACCES"]) {
    const file = path.join(root, `retry-${code}.json`);
    fs.writeFileSync(file, '{"ok":true}');
    let attempts = 0;
    const originalRead = fs.readFileSync;
    try {
      (fs as any).readFileSync = function (p: any, ...args: any[]) {
        if (String(p) === file && attempts === 0) {
          attempts++;
          throw Object.assign(new Error("busy read"), { code });
        }
        return originalRead.call(fs, p, ...args);
      };
      assert.deepEqual(store.readJsonFile<{ ok: boolean }>(file), { ok: true });
    } finally {
      (fs as any).readFileSync = originalRead;
    }
    assert.equal(attempts, 1);
  }
});

test("broadcast uses distinct per-recipient threads, validates reply_to and task_budget, and supports replies", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-broadcast-p2-");
  let clock = 20_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  const bots: Record<string, BotRecord> = {};
  for (const name of ["b1", "b2", "b3", "b4", "b5", "b6"]) {
    bots[name] = makeStoreBot(name, "team1", root);
  }
  store.writeTeam("team1", makeTeamFile("team1", root, { bots }));

  const sent = store.sendMessage("team1", { from_member: "coordinator", to: "all", body: "hello all" });
  assert.equal(sent.messages.length, 6);
  assert.equal(new Set(sent.messages.map((m) => m.thread_id)).size, 6);
  for (const msg of sent.messages) {
    clock += 1;
    const reply = store.sendMessage("team1", {
      from_member: msg.to_member,
      to: "coordinator",
      reply_to: msg.id,
      body: "reply",
    });
    assert.equal(reply.hop, 2);
    assert.equal(reply.thread_id, msg.thread_id);
  }

  assert.throws(
    () =>
      store.sendMessage("team1", {
        from_member: "coordinator",
        to: "all",
        body: "bad reply",
        reply_to: "msg_00000000-0000-0000-0000-000000000000",
      }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );

  const taskId = "tsk_abcdef12";
  store.writeTask("team1", taskId, makeTaskFile("team1", taskId));
  for (let i = 0; i < 24; i++) {
    clock += 1;
    const seeded = makeRawMessage("team1", "b1", clock, `seed-${i}`);
    seeded.from_member = "coordinator";
    seeded.task_id = taskId;
    seeded.thread_id = `thr_seed_${i}`;
    seeded.type = "task";
    store.writeImmutableMessage("team1", seeded);
  }
  clock += 1;
  assert.throws(
    () =>
      store.sendMessage("team1", {
        from_member: "coordinator",
        to: "all",
        body: "over task budget",
        task_id: taskId,
      }),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "loop_guard_triggered" &&
      (err.details as { guard?: string }).guard === "task_budget",
  );
});

test("reply_to inherits/validates task_id and writeBlockedAlert accepts a custom prefix", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-reply-task-");
  let clock = 30_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));
  const taskA = "tsk_aaaa1111";
  const taskB = "tsk_bbbb2222";
  store.writeTask("team1", taskA, makeTaskFile("team1", taskA));
  store.writeTask("team1", taskB, makeTaskFile("team1", taskB));

  clock += 10;
  const original = store.sendMessage("team1", {
    from_member: "coordinator",
    to: "coder",
    task_id: taskA,
    body: "original",
  });
  clock += 10;
  const inherited = store.sendMessage("team1", {
    from_member: "coder",
    to: "coordinator",
    reply_to: original.message_ids[0],
    body: "reply without task",
  });
  assert.equal(inherited.messages[0].task_id, taskA);
  assert.equal(inherited.thread_id, original.thread_id);

  clock += 10;
  assert.throws(
    () =>
      store.sendMessage("team1", {
        from_member: "coder",
        to: "coordinator",
        reply_to: original.message_ids[0],
        task_id: taskB,
        body: "conflicting task",
      }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );

  clock += 10;
  const noTaskOriginal = store.sendMessage("team1", {
    from_member: "coordinator",
    to: "coder",
    body: "no task original",
  });
  clock += 10;
  const allowedTask = store.sendMessage("team1", {
    from_member: "coder",
    to: "coordinator",
    reply_to: noTaskOriginal.message_ids[0],
    task_id: taskB,
    body: "new task on reply",
  });
  assert.equal(allowedTask.messages[0].task_id, taskB);

  const custom = store.writeBlockedAlert(
    "team1",
    "coder",
    null,
    "thr_alert",
    "retry cap reached",
    { attempts: 3 },
    "wake_retry_cap",
  );
  assert.equal(custom.body, "[pi-bot] wake_retry_cap: retry cap reached");
  const def = store.writeBlockedAlert("team1", "coder", null, "thr_alert2", "default reason");
  assert.equal(def.body, "[pi-bot] loop_guard_triggered: default reason");
});

test("Guard 3 keeps candidate last on same-ms ties and scopes pair messages to candidate task_id", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-guard3-p2-");
  let clock = 5_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));

  // All timestamps equal; seed ids sort after any random UUID so buggy sort puts candidate first.
  const directions: Array<[string, string]> = [
    ["coder", "reviewer"],
    ["coder", "reviewer"],
    ["reviewer", "coder"],
    ["coder", "reviewer"],
    ["reviewer", "coder"],
    ["coder", "reviewer"],
    ["reviewer", "coder"],
    ["coder", "reviewer"],
  ];
  directions.forEach(([from, to], index) => {
    const msg: BotMessage = {
      schema_version: 1,
      id: `msg_ffffffff-ffff-ffff-ffff-fffffffffff${index + 1}`,
      ts_ms: clock,
      ts: new Date(clock).toISOString(),
      team: "team1",
      from_member: from,
      to_member: to,
      thread_id: `thr_seed_${index}`,
      task_id: null,
      reply_to: null,
      type: "reply",
      body: `seed-${index}`,
      artifacts: [],
      hop: 1,
      max_hops: 6,
      non_cascading: false,
    };
    store.writeImmutableMessage("team1", msg);
  });
  assert.throws(
    () =>
      store.sendMessage("team1", {
        from_member: "reviewer",
        to: "coder",
        body: "candidate at same ms",
      }),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "loop_guard_triggered" &&
      (err.details as { guard?: string }).guard === "pair_ping_pong",
  );

  // Task-scoped Guard 3: 7 alternating messages of another task must not affect candidate task.
  store.ensureLayout("team2");
  store.writeTeam("team2", makeTeamFile("team2", root));
  const otherTask = "tsk_aaaa1111";
  const candidateTask = "tsk_bbbb2222";
  store.writeTask("team2", otherTask, makeTaskFile("team2", otherTask));
  store.writeTask("team2", candidateTask, makeTaskFile("team2", candidateTask));
  for (let i = 0; i < 7; i++) {
    clock += 10;
    const from = i % 2 === 0 ? "coordinator" : "coder";
    const to = i % 2 === 0 ? "coder" : "coordinator";
    const msg: BotMessage = {
      schema_version: 1,
      id: `msg_${randomUUID()}`,
      ts_ms: clock,
      ts: new Date(clock).toISOString(),
      team: "team2",
      from_member: from,
      to_member: to,
      thread_id: `thr_other_${i}`,
      task_id: otherTask,
      reply_to: null,
      type: "reply",
      body: `other-${i}`,
      artifacts: [],
      hop: 1,
      max_hops: 6,
      non_cascading: false,
    };
    store.writeImmutableMessage("team2", msg);
  }
  clock += 10;
  const fresh = store.sendMessage("team2", {
    from_member: "coordinator",
    to: "coder",
    task_id: candidateTask,
    body: "fresh task should not count other task pair messages",
  });
  assert.equal(fresh.ok, true);
});

test("profile and memory readers reject symlink/junction escapes outside PI_BOT_ROOT", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-symlink-root-");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bot-symlink-outside-"));
  t.after(() => {
    try {
      fs.rmSync(outside, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });
  const store = new BotStore({ root });
  store.ensureLayout("team1");
  const linkType = process.platform === "win32" ? "junction" : "dir";

  // Replace profiles dir with a link outside the root.
  fs.rmSync(store.profilesDir(), { recursive: true, force: true });
  fs.symlinkSync(outside, store.profilesDir(), linkType);
  fs.writeFileSync(path.join(outside, "evil.json"), JSON.stringify({ name: "evil", role: "x" }));
  assert.throws(
    () => store.loadProfile("evil"),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );

  // Replace team memory directory with a link outside the root.
  const memoryFile = store.memoryPath("team1", "coder");
  const memoryDir = path.dirname(memoryFile);
  fs.mkdirSync(path.dirname(memoryDir), { recursive: true });
  const outsideMemory = path.join(outside, "memory-dir");
  fs.mkdirSync(outsideMemory, { recursive: true });
  fs.writeFileSync(path.join(outsideMemory, "MEMORY.md"), "escaped memory");
  fs.symlinkSync(outsideMemory, memoryDir, linkType);
  assert.throws(
    () => store.readMemory("team1", "coder"),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
});

test("broadcast task budget preflights expanded recipients without partial writes", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-broadcast-budget-");
  let clock = 100_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  const bots: Record<string, BotRecord> = {
    alice: makeStoreBot("alice", "team1", root),
    bob: makeStoreBot("bob", "team1", root),
  };
  store.writeTeam("team1", makeTeamFile("team1", root, { bots }));

  const taskId = "tsk_abcdef12";
  store.writeTask("team1", taskId, makeTaskFile("team1", taskId));
  for (let i = 0; i < 23; i++) {
    clock += 1;
    store.sendMessage("team1", {
      from_member: "coordinator",
      to: "alice",
      body: `seed-${i}`,
      task_id: taskId,
      thread_id: `thr_seed_${i}`,
      hop: 1,
    });
  }
  assert.equal(store.listMessages("team1", "alice").length, 23);
  clock += 1;
  assert.throws(
    () =>
      store.sendMessage("team1", {
        from_member: "coordinator",
        to: "all",
        body: "over budget",
        task_id: taskId,
      }),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "loop_guard_triggered" &&
      (err.details as { guard?: string; count?: number }).guard === "task_budget" &&
      (err.details as { count?: number }).count === 25,
  );
  assert.equal(store.listMessages("team1", "alice").length, 23);
  assert.equal(store.listMessages("team1", "bob").length, 0);

  // 22 existing + 2 expanded recipients = 24 fits exactly.
  const exactTaskId = "tsk_1234abcd";
  store.writeTask("team1", exactTaskId, makeTaskFile("team1", exactTaskId));
  for (let i = 0; i < 22; i++) {
    clock += 1;
    store.sendMessage("team1", {
      from_member: "coordinator",
      to: "alice",
      body: `ok-${i}`,
      task_id: exactTaskId,
      thread_id: `thr_ok_${i}`,
      hop: 1,
    });
  }
  clock += 1;
  const allowed = store.sendMessage("team1", {
    from_member: "coordinator",
    to: "all",
    body: "fits exactly",
    task_id: exactTaskId,
  });
  assert.equal(allowed.targets.length, 2);
  assert.equal(
    store.listMessages("team1", "alice").filter((m) => m.task_id === exactTaskId).length,
    23,
  );
  assert.equal(
    store.listMessages("team1", "bob").filter((m) => m.task_id === exactTaskId).length,
    1,
  );
});

test("releaseFileLock re-verifies token before every retry and retries transient read errors", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-release-token-");
  const dir = path.join(root, "locks");
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, "retry-release.lock");
  const acquired = acquireFileLock(lockPath, { now: () => 1_000, pidAlive: () => true });
  const replacementToken = "replacement-live-token";
  const replacement = JSON.stringify({
    pid: process.pid,
    token: replacementToken,
    acquired_at: 2_000,
  });
  const origUnlink = fs.unlinkSync;
  let unlinkAttempts = 0;
  let slept = 0;
  try {
    (fs as any).unlinkSync = function (p: any) {
      if (String(p) === lockPath && unlinkAttempts === 0) {
        unlinkAttempts++;
        fs.writeFileSync(lockPath, replacement);
        throw Object.assign(new Error("busy unlink"), { code: "EPERM" });
      }
      return origUnlink.call(fs, p);
    };
    assert.equal(
      releaseFileLock(acquired, {
        sleep: (ms) => {
          slept += ms;
        },
      }),
      false,
    );
  } finally {
    (fs as any).unlinkSync = origUnlink;
  }
  assert.equal(unlinkAttempts, 1);
  assert.ok(slept > 0);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token, replacementToken);
  fs.unlinkSync(lockPath);

  // Retryable read error sleeps, retries, then re-verifies and unlinks.
  const readLockPath = path.join(dir, "read-retry.lock");
  const readLock = acquireFileLock(readLockPath, { now: () => 3_000, pidAlive: () => true });
  const origRead = fs.readFileSync;
  let readAttempts = 0;
  let readSlept = 0;
  try {
    (fs as any).readFileSync = function (p: any, ...args: any[]) {
      if (String(p) === readLockPath) {
        readAttempts++;
        if (readAttempts === 1) {
          throw Object.assign(new Error("busy read"), { code: "EACCES" });
        }
      }
      return origRead.call(fs, p, ...args);
    };
    assert.equal(
      releaseFileLock(readLock, {
        sleep: (ms) => {
          readSlept += ms;
        },
      }),
      true,
    );
  } finally {
    (fs as any).readFileSync = origRead;
  }
  assert.equal(readAttempts, 2);
  assert.ok(readSlept > 0);
  assert.equal(fs.existsSync(readLockPath), false);
});

test("acquireFileLock serializes stale reclaim via sibling .reclaim.lock and evicts stale guards", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-reclaim-guard-");
  const dir = path.join(root, "locks");
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, "guarded.lock");
  const guardPath = `${lockPath}.reclaim.lock`;
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 999, token: "stale-guarded", acquired_at: 0 }),
  );
  fs.writeFileSync(
    guardPath,
    JSON.stringify({ pid: process.pid, token: "guard-live", acquired_at: 10_000 }),
  );
  let now = 10_000;
  assert.throws(
    () =>
      acquireFileLock(lockPath, {
        now: () => now,
        sleep: (ms) => {
          now += ms;
        },
        random: () => 0.5,
        timeoutMs: 30,
        pollMinMs: 5,
        pollMaxMs: 5,
        pidAlive: (pid) => pid === process.pid,
      }),
    (err: unknown) => err instanceof PiBotError && err.code === "lock_timeout",
  );
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token, "stale-guarded");
  assert.equal(fs.existsSync(guardPath), true);

  // A stale dead guard is evicted and the stale lock is then safely reclaimed.
  fs.writeFileSync(
    guardPath,
    JSON.stringify({ pid: 555, token: "guard-dead", acquired_at: 0 }),
  );
  const newPid = 777;
  const acquired = acquireFileLock(lockPath, {
    now: () => now + 5_000,
    sleep: (ms) => {
      now += ms;
    },
    random: () => 0.5,
    timeoutMs: 200,
    pollMinMs: 5,
    pollMaxMs: 5,
    pid: newPid,
    pidAlive: (pid) => pid === newPid,
  });
  assert.equal(acquired.pid, newPid);
  assert.equal(fs.existsSync(guardPath), false);
  assert.equal(releaseFileLock(acquired), true);
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.includes(".reclaim.")),
    [],
  );
});

test("lock timeout detail exposes holder_pid/age_ms and default TTL is 60 seconds", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-lock-ttl-");
  const dir = path.join(root, "locks");
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, "held.lock");
  const holderPid = process.pid;
  const acquiredAt = 1_000;
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: holderPid, token: "held", acquired_at: acquiredAt }),
  );
  const t30 = acquiredAt + 30_000;
  assert.throws(
    () =>
      acquireFileLock(lockPath, {
        now: () => t30,
        timeoutMs: 0,
        pidAlive: () => true,
      }),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "lock_timeout" &&
      (err.details as { holder_pid?: number; age_ms?: number }).holder_pid === holderPid &&
      (err.details as { age_ms?: number }).age_ms === 30_000,
  );

  // Still fresh just under 60s; a live holder is not reclaimed.
  const t59 = acquiredAt + 59_999;
  assert.throws(
    () =>
      acquireFileLock(lockPath, {
        now: () => t59,
        timeoutMs: 0,
        pidAlive: () => true,
      }),
    (err: unknown) => err instanceof PiBotError && err.code === "lock_timeout",
  );

  // Past 60s default TTL the lock is stale and reclaimed even if pidAlive returns true.
  const t61 = acquiredAt + 60_001;
  const acquired = acquireFileLock(lockPath, {
    now: () => t61,
    timeoutMs: 100,
    pollMinMs: 1,
    pollMaxMs: 1,
    random: () => 0.5,
    pidAlive: () => true,
  });
  assert.notEqual(acquired.token, "held");
  assert.equal(releaseFileLock(acquired), true);
});

test("sendMessage id/ts_ms is idempotent under .send.lock and pruneMailbox protects pending_dispatch", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-send-lock-");
  const store = new BotStore({ root });
  store.ensureLayout("team1");
  store.writeTeam("team1", makeTeamFile("team1", root));

  const fixedId = "msg_12345678-1234-4000-8000-1234567890ab";
  const fixedTs = 1_600_000_000_123;
  const first = store.sendMessage("team1", {
    from_member: "coordinator",
    to: "coder",
    body: "idempotent",
    type: "task",
    id: fixedId,
    ts_ms: fixedTs,
  });
  assert.equal(first.message_ids[0], fixedId);
  assert.equal(first.messages[0].ts_ms, fixedTs);
  const second = store.sendMessage("team1", {
    from_member: "coordinator",
    to: "coder",
    body: "idempotent",
    type: "task",
    id: fixedId,
    ts_ms: fixedTs,
  });
  assert.equal(second.message_ids[0], fixedId);
  assert.equal(store.listMessages("team1", "coder").length, 1);

  // Seed >500 mailbox files with one read message protected by pending_dispatch.
  const other = new BotStore({ root: path.join(root, "other") });
  other.ensureLayout("team1");
  other.writeTeam("team1", makeTeamFile("team1", root));
  const mailbox = other.mailboxDir("team1", "coder");
  fs.mkdirSync(mailbox, { recursive: true });
  const ids: string[] = [];
  const baseTs = 1_700_000_000_000;
  for (let i = 0; i < MAX_MAILBOX_FILES + 5; i++) {
    const msg = makeRawMessage("team1", "coder", baseTs + i, `msg-${i}`);
    ids.push(msg.id);
    fs.writeFileSync(path.join(mailbox, `${msg.ts_ms}_${msg.id}.json`), JSON.stringify(msg));
  }
  const protectedId = ids[10];
  other.writeTask(
    "team1",
    "tsk_1234abcd",
    makeTaskFile("team1", "tsk_1234abcd", {
      assignee: "coder",
      pending_dispatch: {
        message_id: protectedId,
        ts_ms: baseTs + 10,
        target: "coder",
        target_instance_id: null,
        dispatch_version: 1,
      },
    }),
  );
  other.markRead("team1", "coder", ids.slice(10, 16));
  const remainingFiles = fs.readdirSync(mailbox).filter((name) => name.endsWith(".json"));
  assert.equal(remainingFiles.length, MAX_MAILBOX_FILES);
  assert.equal(
    fs.existsSync(path.join(mailbox, `${baseTs + 10}_${protectedId}.json`)),
    true,
  );
  for (let i = 11; i < 16; i++) {
    assert.equal(fs.existsSync(path.join(mailbox, `${baseTs + i}_${ids[i]}.json`)), false);
  }
  assert.deepEqual(other.getReadState("team1", "coder").read_ids, [protectedId]);
});

test("broadcast max_hops preflight rejects whole batch and writes a blocked alert", (t: TestContext) => {
  const root = setupTempBotRoot(t, "pi-bot-broadcast-hops-");
  let clock = 5_000_000;
  const store = new BotStore({ root, now: () => clock });
  store.ensureLayout("team1");
  const base = makeTeamFile("team1", root);
  const bot = (name: string): BotRecord => ({
    name,
    hc_name: `bot-team1-${name}`,
    terminal_id: `term_${name}`,
    core_id: "core-1",
    role: name,
    mode: "edit",
    profile: null,
    model: null,
    thinking: null,
    can_spawn: false,
    isolation: "none",
    cwd: root,
    worktree_path: null,
    child_cwd: root,
    base_head: null,
    repo_root: null,
    managed: true,
    status: "live",
    current_task_id: null,
    last_active_at: new Date(clock).toISOString(),
    created_at: new Date(clock).toISOString(),
  });
  store.writeTeam("team1", { ...base, bots: { alice: bot("alice"), bob: bot("bob") } });
  let previous = store.sendMessage("team1", { from_member: "coordinator", to: "alice", body: "1" }).messages[0];
  for (let i = 2; i <= 6; i++) {
    clock += 10;
    previous = store.sendMessage("team1", {
      from_member: i % 2 === 0 ? "alice" : "coordinator",
      to: i % 2 === 0 ? "coordinator" : "alice",
      body: String(i),
      reply_to: previous.id,
      max_hops: 6,
    }).messages[0];
  }
  clock += 10;
  const beforeAlice = store.listMessages("team1", "alice").length;
  const beforeBob = store.listMessages("team1", "bob").length;
  assert.throws(
    () =>
      store.sendMessage("team1", {
        from_member: "coordinator",
        to: "all",
        body: "7",
        reply_to: previous.id,
        max_hops: 6,
      }),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "loop_guard_triggered" &&
      (err.details as { guard?: string }).guard === "max_hops",
  );
  assert.equal(store.listMessages("team1", "alice").length, beforeAlice);
  assert.equal(store.listMessages("team1", "bob").length, beforeBob);
  assert.ok(
    store.listMessages("team1", "coordinator").some((m) => m.type === "blocked" && /max_hops/.test(m.body)),
  );
});
