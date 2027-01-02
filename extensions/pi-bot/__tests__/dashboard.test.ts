import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import {
  DashboardApp,
  clipDisplayWidth,
  displayWidth,
  parseDashboardArgs,
  readDashboardData,
  renderDashboard,
} from "../dashboard.ts";
import { BotStore } from "../store.ts";
import type { BotRecord, TeamFile } from "../store.ts";
import { delay, setupTempBotRoot, waitFor } from "./test-utils.ts";

function makeTeam(team: string, root: string, cwd: string, bots: Record<string, BotRecord> = {}): TeamFile {
  const now = new Date().toISOString();
  return {
    schema_version: 1,
    team,
    status: "active",
    core_id: "core-1",
    coordinator_terminal_id: "term_coord",
    space_id: "sp_1",
    control_tab_id: "tab_1",
    control_terminal_id: "term_ctrl",
    managed: true,
    cwd,
    bots,
    pair_guard_reset_at: {},
    created_at: now,
    updated_at: now,
  };
}

function makeBot(name: string, team: string, cwd: string, overrides: Partial<BotRecord> = {}): BotRecord {
  const now = new Date().toISOString();
  return {
    name,
    hc_name: `bot-${team}-${name}`,
    terminal_id: `term_${name}`,
    core_id: "core-1",
    role: "coder",
    mode: "edit",
    profile: null,
    model: null,
    thinking: null,
    can_spawn: false,
    isolation: "none",
    cwd,
    worktree_path: null,
    child_cwd: cwd,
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

function setupDashboardStore(t: TestContext) {
  const root = setupTempBotRoot(t, "pi-bot-dashboard-");
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const store = new BotStore({ root });
  store.ensureLayout("team1");
  store.writeTeam(
    "team1",
    makeTeam("team1", root, cwd, {
      coder: makeBot("coder", "team1", cwd, { current_task_id: "tsk_11112222" }),
      tester: makeBot("tester", "team1", cwd, { mode: "readonly", status: "stopped" }),
    }),
  );
  const ts1 = new Date().toISOString();
  store.writeTask("team1", "tsk_11112222", {
    schema_version: 1,
    id: "tsk_11112222",
    team: "team1",
    title: "实现核心模块与中文标题裁剪验证",
    description: "详情描述",
    assignee: "coder",
    depends_on: [],
    status: "in_progress",
    pending_notify: false,
    guard_reset_at: null,
    status_or_artifact_updated_at: ts1,
    notes: [{ ts: ts1, by: "coder", text: "working" }],
    artifacts: ["src/a.ts"],
    created_at: ts1,
    updated_at: ts1,
  });
  store.writeTask("team1", "tsk_33334444", {
    schema_version: 1,
    id: "tsk_33334444",
    team: "team1",
    title: "已取消任务",
    description: "cancel me",
    assignee: null,
    depends_on: [],
    status: "cancelled",
    pending_notify: false,
    guard_reset_at: null,
    status_or_artifact_updated_at: ts1,
    notes: [],
    artifacts: [],
    created_at: ts1,
    updated_at: ts1,
  });
  store.appendEvent("team1", {
    kind: "mail",
    actor: "coder",
    target: "coordinator",
    summary: { message: "hello event" },
  });
  store.appendEvent("team1", {
    kind: "task",
    actor: "coordinator",
    target: "tsk_11112222",
    task_id: "tsk_11112222",
    summary: { status: "in_progress" },
  });
  store.sendMessage("team1", {
    from_member: "coder",
    to: "coordinator",
    body: "message body for dashboard detail",
  });
  return { root, cwd, store };
}

test("dashboard renders bots/tasks/events with cancelled status and CJK-safe width clipping", (t) => {
  const { store } = setupDashboardStore(t);
  const data = readDashboardData(store, "team1");
  assert.equal(data.bots.length, 2);
  assert.equal(data.tasks.some((task) => task.status === "cancelled"), true);
  assert.ok(data.events.length >= 2);
  assert.ok(data.messages.length >= 1);

  const output = renderDashboard(data, {
    width: 30,
    height: 60,
    activePane: 1,
    selected: { bots: 0, tasks: 1, events: 0 },
  });
  assert.match(output, /\[BOTS\]/);
  assert.match(output, /\[TASKS\]/);
  assert.match(output, /\[EVENTS\]/);
  assert.match(output, /\[cancelled\]/);
  assert.match(output, /tsk_33334444/);
  assert.match(output, /▶ \[TASKS\]/);
  for (const line of output.split("\n")) {
    assert.ok(displayWidth(line) <= 30, `line exceeds width: ${line} (${displayWidth(line)})`);
    assert.equal(line.includes("\uFFFD"), false);
  }

  assert.equal(displayWidth("中文ab"), 6);
  const clipped = clipDisplayWidth("中文测试文本很长很长", 7);
  assert.ok(displayWidth(clipped) <= 7);
  assert.equal(clipped.includes("\uFFFD"), false);
  assert.ok(clipped.endsWith("…"));
  const emoji = clipDisplayWidth("😀😀😀", 3);
  assert.ok(displayWidth(emoji) <= 3);

  assert.deepEqual(parseDashboardArgs(["--team", "team1", "--root", "/tmp/bots"]), {
    team: "team1",
    root: "/tmp/bots",
  });
  assert.throws(() => parseDashboardArgs([]), /--team/);
});

class MemoryOutput extends EventEmitter {
  columns = 100;
  rows = 60;
  text = "";
  isTTY = false;
  write(chunk: string | Buffer) {
    this.text += String(chunk);
    return true;
  }
}

function createDashboardHarness(t: TestContext, options: { pollIntervalMs?: number } = {}) {
  const { root, cwd, store } = setupDashboardStore(t);
  let streamOptions: any = null;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  let streamStopped = 0;
  const hc: any = {
    spawnEvents(team: string, opts: any) {
      streamOptions = { team, opts };
      return {
        stop() {
          streamStopped++;
        },
        done,
      };
    },
  };
  const focusCalls: string[] = [];
  const herdrApp: any = {
    async agentFocus(terminal: string) {
      focusCalls.push(terminal);
      return { ok: true, available: true };
    },
  };
  const stopCalls: any[] = [];
  const manager: any = {
    async stopBot(input: any) {
      stopCalls.push(input);
      return {
        ok: true,
        action: "stop",
        team: "team1",
        bot: { name: input.name, status: "stopped" },
        retained_worktrees: [
          { bot: input.name, worktree_path: "/wt/dirty", dirty: true, diff_stat: "1 file changed" },
        ],
      };
    },
  };
  const input = new PassThrough() as any;
  const rawModes: boolean[] = [];
  input.setRawMode = (raw: boolean) => {
    rawModes.push(raw);
    return input;
  };
  const output = new MemoryOutput();
  const processRef = new EventEmitter();
  const app = new DashboardApp({
    team: "team1",
    root,
    store,
    hc,
    herdrApp,
    manager,
    input,
    output,
    process: processRef as any,
    pollIntervalMs: options.pollIntervalMs ?? 15,
  });
  return {
    app,
    root,
    cwd,
    store,
    input,
    output,
    processRef,
    rawModes,
    focusCalls,
    stopCalls,
    get streamOptions() {
      return streamOptions;
    },
    resolveStreamDone: () => resolveDone(),
    get streamStopped() {
      return streamStopped;
    },
  };
}

test("DashboardApp supports navigation, modals, focus, confirm-stop, refresh, and stream fallback", async (t) => {
  const h = createDashboardHarness(t);
  const { app, output, input, rawModes, focusCalls, stopCalls } = h;
  await app.start();
  assert.equal(app.running, true);
  assert.equal(rawModes.at(-1), true);
  assert.ok(output.text.includes("\x1b[?1049h"));
  assert.match(app.lastFrame, /\[BOTS\]/);
  assert.equal(h.streamOptions.team, "team1");
  assert.equal(app.data.bots[0].name, "coder");

  // stdout resize redraws the frame.
  const framesBeforeResize = output.text.split("\x1b[H\x1b[2J").length;
  output.emit("resize");
  assert.ok(output.text.split("\x1b[H\x1b[2J").length > framesBeforeResize);

  // Up/Down and Tab across three panes.
  await app.handleInput("\x1b[B");
  assert.equal(app.selected.bots, 1);
  await app.handleInput("\x1b[A");
  assert.equal(app.selected.bots, 0);
  await app.handleInput("\t");
  assert.equal(app.paneIndex, 1);
  assert.match(app.lastFrame, /▶ \[TASKS\]/);
  await app.handleInput("\t");
  assert.equal(app.paneIndex, 2);
  assert.match(app.lastFrame, /▶ \[EVENTS\]/);

  // Task detail modal and Esc close.
  await app.handleInput("\t");
  assert.equal(app.paneIndex, 0);
  await app.handleInput("\t");
  await app.handleInput("\x1b[B");
  assert.equal(app.selected.tasks, 1);
  await app.handleInput("t");
  assert.equal(app.modal?.type, "task");
  assert.match(app.lastFrame, /已取消任务/);
  assert.match(app.lastFrame, /status: cancelled/);
  await app.handleInput("\x1b");
  assert.equal(app.modal, null);

  // Event detail modal and Esc close.
  await app.handleInput("\t");
  assert.equal(app.paneIndex, 2);
  await app.handleInput("m");
  assert.equal(app.modal?.type, "event");
  assert.match(app.lastFrame, /Event evt_/);
  await app.handleInput("\x1b");
  assert.equal(app.modal, null);

  // Focus selected bot uses herdr-app agent.focus with terminal id.
  await app.handleInput("\t");
  assert.equal(app.paneIndex, 0);
  await app.handleInput("f");
  assert.deepEqual(focusCalls, ["term_coder"]);

  // k confirmation: n/Esc cancels, y delegates to manager.stopBot.
  await app.handleInput("k");
  assert.equal(app.confirmStop, "coder");
  assert.match(app.lastFrame, /Stop bot "coder"\?/);
  await app.handleInput("n");
  assert.equal(app.confirmStop, null);
  assert.equal(stopCalls.length, 0);
  await app.handleInput("k");
  await app.handleInput("\x1b");
  assert.equal(app.confirmStop, null);
  assert.equal(stopCalls.length, 0);
  await app.handleInput("k");
  await app.handleInput("y");
  assert.equal(stopCalls.length, 1);
  assert.deepEqual(stopCalls[0], { action: "stop", team: "team1", name: "coder" });
  assert.match(app.notice, /retained 1 worktree/);

  // r force refresh picks up new store data.
  h.store.writeTask("team1", "tsk_55556666", {
    schema_version: 1,
    id: "tsk_55556666",
    team: "team1",
    title: "new task after refresh",
    description: "",
    assignee: null,
    depends_on: [],
    status: "pending",
    pending_notify: false,
    guard_reset_at: null,
    status_or_artifact_updated_at: new Date().toISOString(),
    notes: [],
    artifacts: [],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  await app.handleInput("r");
  assert.equal(app.notice, "Refreshed");
  assert.ok(app.data.tasks.some((task) => task.id === "tsk_55556666"));

  // Disconnect/close of hc.spawnEvents falls back to 3s-style polling.
  h.resolveStreamDone();
  await delay(0);
  assert.equal(app.pollingFallback, true);
  assert.match(app.lastFrame, /3s poll fallback/);
  h.store.appendEvent("team1", {
    kind: "alert",
    actor: "coordinator",
    summary: { polled: "after-fallback" },
  });
  await waitFor(() => app.pollCount >= 1, 1000, "dashboard polling fallback");
  assert.ok(app.data.events.some((evt) => JSON.stringify(evt.summary).includes("after-fallback")));

  // q restores terminal mode and stops stream/timers.
  await app.handleInput("q");
  assert.equal(app.running, false);
  assert.equal(rawModes.at(-1), false);
  assert.ok(output.text.includes("\x1b[?1049l\x1b[?25h"));
  assert.ok(h.streamStopped >= 1);
  assert.equal(h.processRef.listenerCount("SIGTERM"), 0);

  // Ctrl+C and SIGTERM both restore terminal cleanly.
  const ctrl = createDashboardHarness(t);
  await ctrl.app.start();
  await ctrl.app.handleInput("\x03");
  assert.equal(ctrl.app.running, false);
  assert.equal(ctrl.rawModes.at(-1), false);
  assert.ok(ctrl.output.text.includes("\x1b[?1049l\x1b[?25h"));

  const term = createDashboardHarness(t);
  await term.app.start();
  assert.equal(term.processRef.listenerCount("SIGTERM"), 1);
  term.processRef.emit("SIGTERM");
  assert.equal(term.app.running, false);
  assert.equal(term.rawModes.at(-1), false);
  assert.ok(term.output.text.includes("\x1b[?1049l\x1b[?25h"));
});

test("DashboardApp reports manager.stopBot ownership errors in notice", async (t) => {
  const h = createDashboardHarness(t);
  h.app.manager.stopBot = async () => {
    throw new Error("Ownership check failed");
  };
  await h.app.start();
  await h.app.handleInput("k");
  await h.app.handleInput("y");
  assert.match(h.app.notice, /Ownership check failed/);
  h.app.stop();
});

test("renderDashboard budgets >40 events while keeping notice, confirm, modal, and footer visible", (t) => {
  const { store } = setupDashboardStore(t);
  for (let i = 0; i < 60; i++) {
    store.appendEvent("team1", {
      kind: "alert",
      actor: "coordinator",
      summary: { index: i },
    });
  }
  const data = readDashboardData(store, "team1");
  assert.ok(data.events.length > 40);
  const output = renderDashboard(data, {
    width: 80,
    height: 24,
    activePane: 2,
    selected: { bots: 0, tasks: 0, events: data.events.length - 1 },
    notice: "budget notice",
    confirmStop: "coder",
    modal: {
      type: "task",
      id: "tsk_11112222",
      title: "Task Detail",
      lines: ["detail line 1", "detail line 2"],
    },
  });
  assert.match(output, /Keys: /);
  assert.match(output, /\[notice\] budget notice/);
  assert.match(output, /Stop bot "coder"\?/);
  assert.match(output, /══ Task Detail ══/);
  assert.match(output, /detail line 1/);
  assert.match(output, /\[Esc\] close/);
  assert.ok(output.split("\n").length <= 24);
});

test("renderDashboard splits multiline details and strips ANSI/control before width clipping", (t) => {
  const { store } = setupDashboardStore(t);
  const data = readDashboardData(store, "team1");
  const output = renderDashboard(data, {
    width: 30,
    height: 40,
    modal: {
      type: "task",
      id: "tsk_11112222",
      title: "Detail",
      lines: [
        "first\r\nsecond line",
        "third\nfourth line",
        "ansi \x1b[31mred\x1b[0m\ttext",
      ],
    },
  });
  const lines = output.split("\n");
  assert.ok(lines.includes("first"));
  assert.ok(lines.includes("second line"));
  assert.ok(lines.includes("third"));
  assert.ok(lines.includes("fourth line"));
  assert.ok(lines.includes("ansi red text"));
  assert.equal(output.includes("\x1b"), false);
  for (const line of lines) {
    assert.ok(displayWidth(line) <= 30);
  }

  const clipped = renderDashboard(data, {
    width: 20,
    height: 40,
    modal: {
      type: "task",
      id: "tsk_11112222",
      title: "M",
      lines: ["0123456789\x1b[31mABCDEFGHIJKLMNOP\x1b[0m"],
    },
  });
  assert.equal(clipped.includes("\x1b"), false);
  assert.match(clipped, /0123456789ABCDEFGHI…/);
  for (const line of clipped.split("\n")) {
    assert.ok(displayWidth(line) <= 20, line);
  }
});

test("renderDashboard shows missing/closed team, terminal id, hc status, unread, worktree, and depends_on", (t) => {
  const { store } = setupDashboardStore(t);
  const missing = readDashboardData(store, "ghost");
  assert.equal(missing.team_missing, true);
  const missingOutput = renderDashboard(missing, { width: 120, height: 30 });
  assert.match(missingOutput, /team ghost \(team missing\)/);

  const team = store.readTeam("team1")!;
  store.writeTeam("team1", { ...team, status: "closed" });
  const closedOutput = renderDashboard(readDashboardData(store, "team1"), {
    width: 120,
    height: 30,
  });
  assert.match(closedOutput, /team team1 \(closed\)/);
  store.writeTeam("team1", { ...team, status: "active" });

  store.sendMessage("team1", {
    from_member: "coordinator",
    to: "coder",
    body: "unread message for coder",
  });
  const data = readDashboardData(store, "team1");
  assert.equal(data.bot_unread?.coder, 1);
  data.bot_hc_status = { coder: "blocked", tester: "error" };
  const coder = data.bots.find((bot) => bot.name === "coder")!;
  coder.worktree_path = "/wt/coder";
  const task = data.tasks.find((entry) => entry.id === "tsk_11112222")!;
  task.depends_on = ["tsk_aaaa0001", "tsk_bbbb0002"];
  const output = renderDashboard(data, { width: 200, height: 40 });
  assert.match(output, /term=term_coder/);
  assert.match(output, /hc=blocked ⚠/);
  assert.match(output, /hc=error ⚠/);
  assert.match(output, /unread=1/);
  assert.match(output, /worktree=\/wt\/coder/);
  assert.match(output, /deps=tsk_aaaa0001,tsk_bbbb0002/);
});

test("pressing m on a mail event resolves summary.message_id and shows the BotMessage body", async (t) => {
  const h = createDashboardHarness(t);
  const sent = h.store.sendMessage("team1", {
    from_member: "coder",
    to: "coordinator",
    body: "specific mail body for modal",
  });
  const messageId = sent.messages[0].id;
  await h.app.start();
  const eventIndex = h.app.data.events.findIndex(
    (event) => (event.summary as any)?.message_id === messageId,
  );
  assert.ok(eventIndex >= 0);
  h.app.paneIndex = 2;
  h.app.selected.events = eventIndex;
  await h.app.handleInput("m");
  assert.equal(h.app.modal?.type, "event");
  assert.ok(
    h.app.modal?.lines.some((line) => line.includes("body: specific mail body for modal")),
  );
  assert.match(h.app.lastFrame, /specific mail body for modal/);
  h.app.stop();
});

test("DashboardApp catches transient store read errors in refresh without crashing", async (t) => {
  const h = createDashboardHarness(t);
  await h.app.start();
  const originalReadTeam = h.store.readTeam.bind(h.store);
  (h.store as any).readTeam = () => {
    throw new Error("transient boom");
  };
  await h.app.refresh();
  assert.match(h.app.notice, /Refresh error: transient boom/);
  assert.match(h.app.lastFrame, /\[notice\] Refresh error: transient boom/);
  assert.equal(h.app.running, true);
  (h.store as any).readTeam = originalReadTeam;
  await h.app.refresh();
  assert.equal(h.app.running, true);
  h.app.stop();
});

test("DashboardApp cleans up SIGINT and writeFrame is a no-op after stop", async (t) => {
  const h = createDashboardHarness(t);
  await h.app.start();
  assert.equal(h.processRef.listenerCount("SIGINT"), 1);
  h.processRef.emit("SIGINT");
  assert.equal(h.app.running, false);
  assert.equal(h.rawModes.at(-1), false);
  assert.equal(h.processRef.listenerCount("SIGINT"), 0);
  assert.equal(h.processRef.listenerCount("SIGTERM"), 0);
  assert.ok(h.output.text.includes("\x1b[?1049l\x1b[?25h"));
  const outputLength = h.output.text.length;
  const frame = h.app.lastFrame;
  h.app.writeFrame();
  assert.equal(h.output.text.length, outputLength);
  assert.equal(h.app.lastFrame, frame);
});

test("DashboardApp onError stops streamHandle and stop resets polling fallback", async (t) => {
  const h = createDashboardHarness(t, { pollIntervalMs: 10 });
  await h.app.start();
  assert.equal(h.streamStopped, 0);
  h.streamOptions.opts.onError(new Error("stream dropped"));
  await delay(0);
  assert.ok(h.streamStopped >= 1);
  assert.equal(h.app.pollingFallback, true);
  await waitFor(() => h.app.pollCount >= 1, 1000, "polling fallback after onError");
  h.app.stop();
  assert.equal(h.app.pollingFallback, false);
  const pollCount = h.app.pollCount;
  await delay(40);
  assert.equal(h.app.pollCount, pollCount);
});

test("DashboardApp handles CSI, SS3, and mouse escape sequences without spurious keys", async (t) => {
  const h = createDashboardHarness(t);
  await h.app.start();
  assert.equal(h.app.selected.bots, 0);

  await h.app.handleInput("\x1b[C");
  assert.equal(h.app.selected.bots, 0);
  assert.equal(h.app.modal, null);
  assert.equal(h.app.running, true);

  await h.app.handleInput("\x1b[<0;10;5m");
  assert.equal(h.app.modal, null);
  assert.equal(h.app.confirmStop, null);
  assert.equal(h.app.selected.bots, 0);
  assert.equal(h.app.running, true);

  await h.app.handleInput("\x1bOB");
  assert.equal(h.app.selected.bots, 1);
  await h.app.handleInput("\x1bOA");
  assert.equal(h.app.selected.bots, 0);
  assert.equal(h.app.modal, null);

  await h.app.handleInput("k");
  assert.equal(h.app.confirmStop, "coder");
  await h.app.handleInput("\x1b[C");
  await h.app.handleInput("\x1b[<0;10;5m");
  await h.app.handleInput("\x1bOA");
  await h.app.handleInput("\x1bOB");
  assert.equal(h.app.confirmStop, "coder");
  assert.equal(h.app.modal, null);
  assert.equal(h.app.running, true);
  await h.app.handleInput("\x1b");
  assert.equal(h.app.confirmStop, null);
  h.app.stop();
});

test("parseDashboardArgs rejects unknown flags, duplicate flags, and extra positional args", () => {
  assert.throws(
    () => parseDashboardArgs(["--team", "team1", "--bogus"]),
    /Unknown option: --bogus/,
  );
  assert.throws(
    () => parseDashboardArgs(["--team", "team1", "--team", "team2"]),
    /--team specified more than once/,
  );
  assert.throws(
    () => parseDashboardArgs(["--team", "team1", "--root", "/a", "--root", "/b"]),
    /--root specified more than once/,
  );
  assert.throws(
    () => parseDashboardArgs(["--team", "team1", "extra"]),
    /Unexpected argument: extra/,
  );
  assert.throws(
    () => parseDashboardArgs(["--team", "--root", "/a"]),
    /--team requires a value/,
  );
  assert.throws(
    () => parseDashboardArgs(["--team", "team1", "--root", "--team", "team2"]),
    /--root requires a value/,
  );
  assert.throws(() => parseDashboardArgs(["-t", "team1"]), /Unknown option: -t/);
  assert.deepEqual(parseDashboardArgs(["--root", "/r", "--team", "team1"]), {
    team: "team1",
    root: "/r",
  });
  assert.deepEqual(parseDashboardArgs(["--all", "--root", "/r"]), {
    team: "",
    all: true,
    root: "/r",
  });
  assert.throws(() => parseDashboardArgs(["--all", "--team", "team1"]), /cannot be used together/);
});

test("DashboardApp --all hub mode switches active/closed teams, enforces read-only on closed teams, reads redacted logs (l), and confirms restart (R)", async (t) => {
  const { root: dir } = setupTempBotRoot(t);
  const store = new BotStore({ root: dir });
  const now = "2026-12-30T01:00:00.000Z";
  store.writeTeam("alpha", {
    schema_version: 1,
    team: "alpha",
    status: "active",
    cwd: dir,
    space_id: "sp_alpha",
    control_tab_id: null,
    control_terminal_id: null,
    managed: true,
    created_at: now,
    updated_at: now,
    pair_guard_reset_at: {},
    bots: {
      coder: {
        name: "coder",
        role: "coder",
        mode: "edit",
        isolation: "none",
        cwd: dir,
        worktree_path: null,
        base_head: null,
        profile: null,
        model: null,
        thinking: null,
        can_spawn: false,
        terminal_id: "t_coder",
        core_id: "core_1",
        instance_id: "inst_1",
        status: "live",
        current_task_id: "tsk_1",
        created_at: now,
        last_active_at: now,
        updated_at: now,
      },
    },
  });
  store.writeTeam("beta", {
    schema_version: 1,
    team: "beta",
    status: "closed",
    cwd: dir,
    space_id: null,
    control_tab_id: null,
    control_terminal_id: null,
    managed: true,
    created_at: now,
    updated_at: now,
    pair_guard_reset_at: {},
    bots: {
      oldbot: {
        name: "oldbot",
        role: "reviewer",
        mode: "readonly",
        isolation: "none",
        cwd: dir,
        worktree_path: null,
        base_head: null,
        profile: null,
        model: null,
        thinking: null,
        can_spawn: false,
        terminal_id: "t_old",
        core_id: "core_1",
        instance_id: "inst_2",
        status: "stopped",
        current_task_id: null,
        created_at: now,
        last_active_at: now,
        updated_at: now,
      },
    },
  });

  const restarted: Array<{ name: string; team?: string }> = [];
  const fakeHc: any = {
    get: async () => ({ status: "idle" }),
    read: async () => ({ output: "step 1\nAuthorization: Bearer secret-xyz\ndone", raw: {} }),
    spawnEvents: () => ({ stop() {}, done: Promise.resolve() }),
  };
  const fakeManager: any = {
    stopBot: async () => ({ ok: true }),
    restartBot: async (name: string, opts?: { team?: string }) => {
      restarted.push({ name, team: opts?.team });
      return { ok: true, resumed_task_id: "tsk_1" };
    },
  };
  const output = { columns: 100, rows: 28, write() {}, on() {}, off() {} };
  const input = { setRawMode() {}, resume() {}, pause() {}, on() {}, off() {} };
  const proc = { on() {}, off() {} };
  const app = new DashboardApp({
    all: true,
    store,
    hc: fakeHc,
    manager: fakeManager,
    input,
    output,
    process: proc,
  });
  await app.start();
  t.after(() => app.stop());

  assert.equal(app.team, "alpha");
  assert.match(app.lastFrame, /pi-bot hub · team alpha/);
  assert.match(app.lastFrame, /Teams: \[1\* alpha\(active 1\/1b\)\] \[2 beta\(closed 0\/1b\)\]/);

  // `l` opens redacted logs modal.
  await app.handleKey("l");
  assert.equal(app.modal?.type, "logs");
  assert.match(app.modal!.lines.join("\n"), /Authorization: Bearer \[redacted\]/);
  assert.doesNotMatch(app.modal!.lines.join("\n"), /secret-xyz/);
  await app.handleKey("escape");
  assert.equal(app.modal, null);

  // `R` confirms and restarts selected bot on active team.
  await app.handleKey("R");
  assert.equal(app.confirmRestart, "coder");
  await app.handleKey("y");
  assert.deepEqual(restarted, [{ name: "coder", team: "alpha" }]);
  assert.match(app.notice, /Restarted coder \(resumed tsk_1\)/);

  // Switch to closed team `beta` via `2`: read-only blocks `k` and `R`.
  await app.handleKey("2");
  assert.equal(app.team, "beta");
  assert.match(app.lastFrame, /team beta \(closed\) \[read-only\]/);
  await app.handleKey("k");
  assert.equal(app.confirmStop, null);
  assert.match(app.notice, /Read-only view/);
  await app.handleKey("R");
  assert.equal(app.confirmRestart, null);
  assert.match(app.notice, /Read-only view/);
  await app.handleKey("1");
  await app.handleKey("k");
  assert.equal(app.confirmStop, "coder");
  store.writeTeam("alpha", { ...store.readTeam("alpha")!, status: "closed" });
  store.pruneTeamDir("alpha");
  await app.refresh(false);
  assert.equal(app.team, "beta");
  assert.equal(app.confirmStop, null);

});

test("DashboardApp supports d diff modal, D doctor modal, x confirm-retry, header alert badge and one-shot bell", async (t) => {
  const root = setupTempBotRoot(t, "pi-bot-dash-v4-");
  const store = new BotStore({ root });
  const nonGitCwd = path.join(root, "plain-cwd");
  fs.mkdirSync(nonGitCwd, { recursive: true });

  const now = new Date().toISOString();
  store.writeTeam("alpha", {
    schema_version: 1,
    team: "alpha",
    status: "active",
    team_epoch: 2,
    core_id: "core_1",
    coordinator_terminal_id: "term_coord",
    space_id: null,
    control_tab_id: null,
    control_terminal_id: null,
    managed: true,
    cwd: nonGitCwd,
    bots: {
      coder: {
        name: "coder",
        hc_name: "bot-alpha-coder",
        terminal_id: "term_coder",
        core_id: "core_1",
        role: "coder",
        mode: "edit",
        profile: null,
        model: null,
        thinking: null,
        can_spawn: false,
        isolation: "none",
        cwd: nonGitCwd,
        worktree_path: null,
        child_cwd: nonGitCwd,
        base_head: null,
        repo_root: null,
        managed: true,
        status: "live",
        instance_id: "inst_1",
        current_task_id: null,
        last_active_at: now,
        created_at: now,
      },
    },
    pair_guard_reset_at: {},
    created_at: now,
    updated_at: now,
  });

  const taskId = "tsk_aaaa1111";
  store.writeTask("alpha", taskId, {
    schema_version: 1,
    id: taskId,
    team: "alpha",
    title: "Fix retry",
    description: "test",
    assignee: "coder",
    depends_on: [],
    status: "blocked",
    pending_notify: false,
    dispatch_version: 3,
    pending_dispatch: null,
    guard_reset_at: null,
    status_or_artifact_updated_at: now,
    notes: [],
    artifacts: [],
    created_at: now,
    updated_at: now,
  });

  const writes: string[] = [];
  const output = new EventEmitter() as any;
  output.columns = 120;
  output.rows = 30;
  output.write = (chunk: string) => writes.push(chunk);

  const retried: Array<{ taskId: string; opts: any }> = [];
  const fakeManager: any = {
    identity: { kind: "coordinator", team: "alpha", member: "coordinator", can_spawn: true, terminal_id: "term_coord" },
    async diagnoseTeam() {
      return {
        ok: true,
        team: "alpha",
        status: "active",
        healthy: false,
        hc_status: "ok",
        gui_status: "headless",
        issues: [{ severity: "error", code: "task_blocked", message: "Task tsk_aaaa1111\x07 is blocked", fix: "/bot retry tsk_aaaa1111" }],
      };
    },
    async retryTask(id: string, opts: any) {
      retried.push({ taskId: id, opts });
      return { ok: true, team: "alpha", task: {}, dispatched: true, delivery: "woken_idle", pending_deps: false };
    },
  };

  const hc: any = {
    async get() { return { id: "term_coder", state: "live", status: "idle" }; },
    async read() { return { output: "status ok\ncommand: cat <<EOF\nsecret_dash_999\nEOF\nsafe" }; },
    spawnEvents() { return { stop() {}, done: new Promise(() => {}) }; },
  };

  const app = new DashboardApp({
    team: "alpha",
    store,
    hc,
    manager: fakeManager,
    input: { setRawMode() {}, resume() {}, pause() {}, on() {}, off() {} },
    output,
    process: { on() {}, off() {} },
  });
  await app.start();
  t.after(() => app.stop());

  // Initial load has 1 blocked task -> badge shown, NO bell on initial load.
  assert.match(app.lastFrame, /⚠ 1 alerts/);
  assert.equal(writes.some((w) => w === "\x07"), false, "no bell on initial render");

  // Refresh with increased alerts (add a crashed bot) -> one-shot bell fires once!
  store.updateTeam("alpha", (cur) => ({
    ...cur!,
    bots: { ...cur!.bots, lost: { ...cur!.bots.coder, name: "lost", status: "crashed" } },
  }));
  await app.refresh(true);
  assert.equal(writes.filter((w) => w === "\x07").length, 1);
  assert.match(app.lastFrame, /⚠ 2 alerts/);

  // Transient refresh error does NOT reset alertCountsByTeam or fire a spurious bell on recovery.
  const realReadTeam = store.readTeam.bind(store);
  let failRefresh = true;
  (store as any).readTeam = (team: string) => {
    if (failRefresh) throw new Error("transient io");
    return realReadTeam(team);
  };
  await app.refresh(true);
  assert.match(app.notice, /Refresh error: transient io/);
  failRefresh = false;
  await app.refresh(true);
  assert.equal(writes.filter((w) => w === "\x07").length, 1, "transient error must not reset bell baseline");

  // `l` redacts multi-line heredoc secrets as a whole block.
  await app.handleKey("l");
  assert.equal(app.modal?.type, "logs");
  assert.doesNotMatch(app.modal!.lines.join("\n"), /secret_dash_999/);
  assert.match(app.modal!.lines.join("\n"), /safe/);
  await app.handleKey("escape");

  // `d` opens diff modal (non_git for plain-cwd).
  await app.handleKey("d");
  assert.equal(app.modal?.type, "diff");
  assert.match(app.modal!.lines.join("\n"), /state: non_git/);
  await app.handleKey("escape");

  // `D` opens doctor modal and strips control chars.
  await app.handleKey("D");
  assert.equal(app.modal?.type, "doctor");
  assert.match(app.modal!.lines.join("\n"), /task_blocked/);
  assert.doesNotMatch(app.modal!.lines.join("\n"), /\x07/);
  await app.handleKey("escape");

  // readonlyMode rejects `x` key.
  app.readonlyMode = true;
  await app.handleKey("x");
  assert.equal(app.confirmRetry, null);
  assert.match(app.notice, /Read-only view/);
  app.readonlyMode = false;

  // `x` prompts confirmRetry bound to team+epoch+dispatch_version, `y` calls manager.retryTask.
  await app.handleKey("x");
  assert.deepEqual(app.confirmRetry, { team: "alpha", teamEpoch: 2, taskId, dispatchVersion: 3 });
  await app.handleKey("y");
  assert.equal(retried.length, 1);
  assert.equal(retried[0].taskId, taskId);
  assert.equal(retried[0].opts.expectedEpoch, 2);
  assert.equal(retried[0].opts.expectedDispatchVersion, 3);
});

test("DashboardApp drops stale Team A refresh when switching to Team B and rejects writes while data.team mismatches", async (t) => {
  const root = setupTempBotRoot(t, "pi-bot-dash-race-");
  const store = new BotStore({ root });
  const now = new Date().toISOString();
  const makeBot = (team: string, tid: string, status: "live" | "crashed" = "live"): BotRecord => ({
    name: "coder",
    hc_name: `bot-${team}-coder`,
    terminal_id: tid,
    core_id: "core_1",
    role: "coder",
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
    status,
    instance_id: `inst_${team}`,
    current_task_id: null,
    last_active_at: now,
    created_at: now,
  });
  store.writeTeam("alpha", {
    schema_version: 1, team: "alpha", status: "active", team_epoch: 1, core_id: "core_1",
    coordinator_terminal_id: "t0", space_id: null, control_tab_id: null, control_terminal_id: null,
    managed: true, cwd: root, bots: { coder: makeBot("alpha", "t_alpha", "live") },
    pair_guard_reset_at: {}, created_at: now, updated_at: now,
  });
  store.writeTeam("beta", {
    schema_version: 1, team: "beta", status: "active", team_epoch: 1, core_id: "core_1",
    coordinator_terminal_id: "t0", space_id: null, control_tab_id: null, control_terminal_id: null,
    managed: true, cwd: root, bots: { coder: makeBot("beta", "t_beta", "live") },
    pair_guard_reset_at: {}, created_at: now, updated_at: now,
  });
  store.writeTask("alpha", "tsk_11111111", {
    schema_version: 1, id: "tsk_11111111", team: "alpha", title: "A", description: "",
    assignee: "coder", depends_on: [], status: "blocked", pending_notify: false,
    dispatch_version: 1, pending_dispatch: null, guard_reset_at: null,
    status_or_artifact_updated_at: now, notes: [], artifacts: [], created_at: now, updated_at: now,
  });

  let releaseAlpha!: () => void;
  const alphaGate = new Promise<void>((resolve) => { releaseAlpha = resolve; });
  let stallAlpha = false;
  const writes: string[] = [];
  const hc: any = {
    async get(tid: string) {
      if (tid === "t_alpha" && stallAlpha) await alphaGate;
      return { id: tid, state: "live", status: "idle" };
    },
    spawnEvents() { return { stop() {}, done: new Promise(() => {}) }; },
  };
  const app = new DashboardApp({
    all: true,
    store,
    hc,
    manager: { identity: { kind: "coordinator", team: "alpha", member: "coordinator", can_spawn: true, terminal_id: "t0" } } as any,
    input: { setRawMode() {}, resume() {}, pause() {}, on() {}, off() {} },
    output: { columns: 100, rows: 25, write: (c: string) => writes.push(c), on() {}, off() {} },
    process: { on() {}, off() {} },
  });
  await app.start();
  t.after(() => app.stop());

  // Start a slow refresh on alpha, then switch to beta via `2`.
  stallAlpha = true;
  const slowAlpha = app.refresh(true);
  await app.handleKey("2");
  assert.equal(app.team, "beta");
  assert.equal(app.data.team, "beta");

  // Unblock stale alpha refresh: must NOT overwrite beta data or fire bell on beta.
  releaseAlpha();
  await slowAlpha;
  assert.equal(app.team, "beta");
  assert.equal(app.data.team, "beta");
  assert.equal(writes.some((w) => w === "\x07"), false);

  // If data.team temporarily lags behind this.team, write keys (`k`) must reject.
  app.data = { ...app.data, team: "alpha" };
  await app.handleKey("k");
  assert.equal(app.confirmStop, null);
  assert.match(app.notice, /Read-only view/);
});

test("DashboardApp commits overlapping same-team refreshes monotonically without starvation", async (t) => {
  const root = setupTempBotRoot(t, "pi-bot-dash-mono-");
  const store = new BotStore({ root });
  const now = new Date().toISOString();
  store.writeTeam("alpha", {
    schema_version: 1, team: "alpha", status: "active", team_epoch: 1, core_id: "core_1",
    coordinator_terminal_id: "t0", space_id: null, control_tab_id: null, control_terminal_id: null,
    managed: true, cwd: root,
    bots: {
      coder: {
        name: "coder", hc_name: "bot-alpha-coder", terminal_id: "t_coder", core_id: "core_1",
        role: "coder", mode: "edit", profile: null, model: null, thinking: null,
        can_spawn: false, isolation: "none", cwd: root, worktree_path: null, child_cwd: root,
        base_head: null, repo_root: null, managed: true, status: "live", instance_id: "inst_1",
        current_task_id: null, last_active_at: now, created_at: now,
      },
    },
    pair_guard_reset_at: {}, created_at: now, updated_at: now,
  });

  const resolvers: Array<(val: any) => void> = [];
  let initDone = false;
  const hc: any = {
    async get() {
      if (!initDone) return { id: "t_coder", state: "live", status: "idle" };
      return new Promise((resolve) => { resolvers.push(resolve); });
    },
    spawnEvents() { return { stop() {}, done: new Promise(() => {}) }; },
  };
  const app = new DashboardApp({
    team: "alpha",
    store,
    hc,
    manager: { identity: { kind: "coordinator", team: "alpha", member: "coordinator", can_spawn: true, terminal_id: "t0" } } as any,
    input: { setRawMode() {}, resume() {}, pause() {}, on() {}, off() {} },
    output: { columns: 100, rows: 25, write() {}, on() {}, off() {} },
    process: { on() {}, off() {} },
  });
  await app.start();
  t.after(() => app.stop());
  initDone = true;

  // Launch 4 overlapping same-team refreshes before any completes.
  const r1 = app.refresh(true);
  const r2 = app.refresh(true);
  const r3 = app.refresh(true);
  const r4 = app.refresh(true);
  assert.equal(resolvers.length, 4);

  // Resolve #4 first -> commits "done" (not starved!).
  resolvers[3]({ id: "t_coder", state: "live", status: "done" });
  await r4;
  assert.equal(app.data.bot_hc_status?.coder, "done");

  // Resolve #1, #2, #3 out-of-order later with stale status "working" -> dropped, never regresses "done"!
  resolvers[0]({ id: "t_coder", state: "live", status: "working" });
  resolvers[1]({ id: "t_coder", state: "live", status: "working" });
  resolvers[2]({ id: "t_coder", state: "live", status: "working" });
  await Promise.all([r1, r2, r3]);
  assert.equal(app.data.bot_hc_status?.coder, "done");
});

test("stop and restart confirmations reject a replaced bot even before refresh", async t => {
  const { app, store, stopCalls } = createDashboardHarness(t);
  app.manager.restartBot = async () => { throw new Error("unexpected restart"); };
  for (const key of ["k", "R"]) {
    await app.refresh(false);
    await app.handleKey(key);
    store.updateTeam("team1", file => ({ ...file!, bots: { ...file!.bots, coder: { ...file!.bots.coder, instance_id: key } } }));
    await app.handleKey("y");
    assert.match(app.notice, /Cancelled/);
  }
  assert.equal(stopCalls.length, 0);
});
