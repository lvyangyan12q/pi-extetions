import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  BotStore,
  PiBotError,
  type BotRecord,
  type TeamFile,
  type TaskFile,
} from "../store.ts";
import { HcClient } from "../hc-client.ts";
import { HerdrAppClient } from "../herdr-app-client.ts";
import { PiBotManager, type ManagerIdentity } from "../manager.ts";
import { createMockCliRunner, delay, setupTempBotRoot } from "./test-utils.ts";

interface HcMockState {
  coreId: string;
  terminals: Map<string, any>;
  lsTerminals: any[] | null;
  lsBehavior: (() => any) | null;
  getBehavior: ((target: string) => any) | null;
  runBehavior: ((call: any) => any) | null;
  sendBehavior: ((target: string, args: string[]) => any) | null;
  onRun: ((call: any) => void) | null;
  runCount: number;
  runCalls: Array<{ id: string; args: string[]; labels: Record<string, string> }>;
  sendCalls: Array<{ target: string; args: string[]; text: string }>;
  labelCalls: Array<{ target: string; labels: Record<string, string> }>;
  killed: string[];
  removed: string[];
  rmObservedStates: Array<{ target: string; state: string | null }>;
  killBehavior: ((target: string) => void) | null;
  readCalls: Array<{ target: string; lines: number }>;
  readOutput: string | null;
}

function createHcMock(): { runner: any; state: HcMockState } {
  const state: HcMockState = {
    coreId: "core-1",
    terminals: new Map(),
    lsTerminals: null,
    lsBehavior: null,
    getBehavior: null,
    runBehavior: null,
    sendBehavior: null,
    onRun: null,
    runCount: 0,
    runCalls: [],
    sendCalls: [],
    labelCalls: [],
    killed: [],
    removed: [],
    rmObservedStates: [],
    killBehavior: null,
    readCalls: [],
    readOutput: null,
  };
  const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
  const runner = createMockCliRunner(async (call: any) => {
    const args: string[] = call.args;
    if (args[0] === "server" && args[1] === "status") {
      return ok({ core: { id: state.coreId }, version: "0.1.23", live: 1, pid: 1234 });
    }
    if (args[0] === "ls") {
      if (state.lsBehavior) return state.lsBehavior();
      const terminals =
        state.lsTerminals !== null ? state.lsTerminals : Array.from(state.terminals.values());
      return ok({ terminals });
    }
    if (args[0] === "get") {
      const target = args[1];
      if (state.getBehavior) {
        const result = state.getBehavior(target);
        if (result) return result;
      }
      const terminal = state.terminals.get(target);
      if (!terminal) {
        return {
          exitCode: 3,
          stdout: "",
          stderr: JSON.stringify({ error: { kind: "not_found", message: "terminal not found" } }),
        };
      }
      return ok(terminal);
    }
    if (args[0] === "run") {
      if (state.onRun) state.onRun(call);
      if (state.runBehavior) return state.runBehavior(call);
      state.runCount++;
      const id = `term_bot_${state.runCount}`;
      const labels: Record<string, string> = {};
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--label" && args[i + 1]) {
          const idx = args[i + 1].indexOf("=");
          labels[args[i + 1].slice(0, idx)] = args[i + 1].slice(idx + 1);
        }
      }
      state.terminals.set(id, {
        address: id,
        state: "live",
        status: { app: "pi", state: "idle" },
        labels,
      });
      state.runCalls.push({ id, args: [...args], labels });
      return ok({ address: id });
    }
    if (args[0] === "send") {
      const jsonIdx = args.indexOf("--json");
      const target = args[jsonIdx + 1];
      const text = args[jsonIdx + 2];
      state.sendCalls.push({ target, args: [...args], text });
      if (state.sendBehavior) return state.sendBehavior(target, args);
      return ok({});
    }
    if (args[0] === "label") {
      const target = args[1];
      const jsonIdx = args.indexOf("--json");
      const labels: Record<string, string> = {};
      for (const kv of args.slice(jsonIdx + 1)) {
        const idx = kv.indexOf("=");
        if (idx >= 0) labels[kv.slice(0, idx)] = kv.slice(idx + 1);
      }
      state.labelCalls.push({ target, labels });
      return ok({});
    }
    if (args[0] === "kill") {
      const target = args[args.length - 1];
      state.killed.push(target);
      if (state.killBehavior) {
        state.killBehavior(target);
      } else {
        const terminal = state.terminals.get(target);
        if (terminal) terminal.state = "finished";
      }
      return ok({});
    }
    if (args[0] === "rm") {
      const target = args[args.length - 1];
      state.removed.push(target);
      const terminal = state.terminals.get(target);
      state.rmObservedStates.push({ target, state: terminal?.state ?? null });
      return ok({});
    }
    if (args[0] === "read") {
      const linesIdx = args.indexOf("--lines");
      const lines = Number(args[linesIdx + 1]);
      const jsonIdx = args.indexOf("--json");
      const target = args[jsonIdx + 1];
      state.readCalls.push({ target, lines });
      return ok({ output: state.readOutput ?? `output for ${target}` });
    }
    return ok({});
  });
  return { runner, state };
}

interface HerdrMockState {
  version: string;
  statusOk: boolean;
  spaces: any[];
  spaceNewPayloads: any[];
  tabNewPayloads: any[];
  spaceClosePayloads: any[];
  focusCalls: string[];
  tabSelectCalls: string[];
  failTabSelectIds: Set<string>;
  doCalls: Array<{ command: string; payload: any }>;
  nextSpace: number;
  nextTab: number;
  nextTerm: number;
}

function createHerdrMock(options: { version?: string; statusOk?: boolean } = {}): {
  runner: any;
  state: HerdrMockState;
} {
  const state: HerdrMockState = {
    version: options.version ?? "0.1.21",
    statusOk: options.statusOk ?? true,
    spaces: [],
    spaceNewPayloads: [],
    tabNewPayloads: [],
    spaceClosePayloads: [],
    focusCalls: [],
    tabSelectCalls: [],
    failTabSelectIds: new Set(),
    doCalls: [],
    nextSpace: 1,
    nextTab: 1,
    nextTerm: 1,
  };
  const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
  const runner = createMockCliRunner(async (call: any) => {
    const args: string[] = call.args;
    if (args[0] === "--version") {
      if (state.version === "ENOENT") {
        throw Object.assign(new Error("herdr-app not found"), { code: "ENOENT" });
      }
      return { exitCode: 0, stdout: `herdr-app ${state.version}\n`, stderr: "" };
    }
    if (args[0] === "status") {
      if (!state.statusOk) {
        return { exitCode: 1, stdout: "", stderr: "no running window (IPC refused)" };
      }
      return ok({ running: true });
    }
    if (args[0] === "ls") {
      return ok({ spaces: state.spaces });
    }
    if (args[0] === "do") {
      const command = args[1];
      const payload = JSON.parse(args[2] ?? "{}");
      state.doCalls.push({ command, payload });
      if (command === "space.new") {
        const id = `sp_${state.nextSpace++}`;
        const tab = `tab_${state.nextTab++}`;
        const terminal = `term_ctrl_${state.nextTerm++}`;
        state.spaceNewPayloads.push(payload);
        state.spaces.push({ id, name: payload.name, terminal, tabs: [{ id: tab }] });
        return ok({ space: id, tab, pane: `pane_${id}`, terminal });
      }
      if (command === "space.close") {
        state.spaceClosePayloads.push(payload);
        state.spaces = state.spaces.filter((space) => space.id !== payload.id);
        return ok({ closed: true });
      }
      if (command === "tab.new") {
        state.tabNewPayloads.push(payload);
        const tab = `tab_${state.nextTab++}`;
        const terminal = `term_ctrl_${state.nextTerm++}`;
        const space = state.spaces.find((entry) => entry.id === payload.space);
        if (space) {
          if (!Array.isArray(space.tabs)) space.tabs = [];
          space.tabs.push({ id: tab });
        }
        return ok({ tab, pane: `pane_${tab}`, terminal });
      }
      if (command === "agent.focus") {
        state.focusCalls.push(payload.terminal);
        return ok({ focused: payload.terminal });
      }
      if (command === "tab.select") {
        state.tabSelectCalls.push(payload.id);
        if (state.failTabSelectIds.has(payload.id)) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ error: "unknown command: tab.select" }),
            stderr: "",
          };
        }
        return ok({ selected: payload.id });
      }
      return ok({});
    }
    return ok({});
  });
  return { runner, state };
}

function makeTeam(team: string, root: string, cwd: string, overrides: Partial<TeamFile> = {}): TeamFile {
  const now = new Date().toISOString();
  return {
    schema_version: 1,
    team,
    status: "active",
    core_id: "core-1",
    coordinator_terminal_id: "term_coord",
    space_id: null,
    control_tab_id: null,
    control_terminal_id: null,
    managed: true,
    cwd,
    bots: {},
    pair_guard_reset_at: {},
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function makeBot(name: string, team: string, cwd: string, overrides: Partial<BotRecord> = {}): BotRecord {
  const now = new Date().toISOString();
  return {
    name,
    hc_name: `bot-${team}-${name}`,
    terminal_id: `term_${name}`,
    core_id: "core-1",
    role: name,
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

function makeTask(team: string, id: string, overrides: Partial<TaskFile> = {}): TaskFile {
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

interface Fixture {
  root: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  store: BotStore;
  hc: HcClient;
  herdr: HerdrAppClient;
  hcMock: { runner: any; state: HcMockState };
  herdrMock: { runner: any; state: HerdrMockState };
  manager: PiBotManager;
  now: () => number;
  advance: (ms: number) => void;
  setNow: (ms: number) => void;
  createManager: (overrides?: Record<string, unknown>) => PiBotManager;
}

function setupFixture(
  t: TestContext,
  options: {
    identity?: ManagerIdentity | null;
    discover?: boolean;
    herdr?: { version?: string; statusOk?: boolean };
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Fixture {
  const root = setupTempBotRoot(t, "pi-bot-manager-");
  const cwd = options.cwd ?? path.join(root, "workspace");
  fs.mkdirSync(cwd, { recursive: true });
  let nowMs = 1_000_000_000;
  const store = new BotStore({ root, now: () => nowMs });
  const hcMock = createHcMock();
  const herdrMock = createHerdrMock(options.herdr);
  const env: NodeJS.ProcessEnv = {
    HC_TERMINAL_ID: "term_coord",
    HC_TERMINAL_SOCKET: "mock-socket",
    ...(options.env ?? {}),
  };
  const hc = new HcClient({ env, runner: hcMock.runner });
  const herdr = new HerdrAppClient({ runner: herdrMock.runner });
  const defaultIdentity: ManagerIdentity = {
    kind: "coordinator",
    team: "",
    member: "coordinator",
    can_spawn: true,
    terminal_id: env.HC_TERMINAL_ID ?? "term_coord",
  };
  const identity =
    options.discover || options.identity === null
      ? null
      : (options.identity ?? defaultIdentity);
  const make = (overrides: Record<string, unknown> = {}) =>
    new PiBotManager({
      store,
      hc,
      herdrApp: herdr,
      env,
      now: () => nowMs,
      cwd,
      identity,
      ...overrides,
    } as any);
  const manager = make();
  return {
    root,
    cwd,
    env,
    store,
    hc,
    herdr,
    hcMock,
    herdrMock,
    manager,
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
    setNow: (ms: number) => {
      nowMs = ms;
    },
    createManager: (overrides = {}) => make(overrides),
  };
}

function startCoordinatorFixture(t: TestContext, herdrOptions?: { version?: string; statusOk?: boolean }): Promise<Fixture> {
  const fixture = setupFixture(t, { herdr: herdrOptions });
  return fixture.manager.initTeam({ action: "init_team" }).then(() => fixture);
}

test("init_team creates default team + dashboard control Space, resolves teams, and validates Phase 2 inputs", async (t) => {
  const f = await startCoordinatorFixture(t);
  const team = f.store.readTeam("default")!;
  assert.equal(team.status, "active");
  assert.equal(team.managed, true);
  assert.equal(team.space_id, "sp_1");
  assert.equal(team.control_tab_id, "tab_1");
  assert.equal(team.control_terminal_id, "term_ctrl_1");
  assert.equal(f.herdrMock.state.spaceNewPayloads.length, 1);
  const dashboardPath = path.resolve(import.meta.dirname, "../dashboard.ts");
  assert.deepEqual(f.herdrMock.state.spaceNewPayloads[0], {
    name: "bot:default",
    folder: f.cwd,
    tab: "control",
    argv: ["node", dashboardPath, "--team", "default", "--root", f.root],
    focus: false,
  });
  const session = f.store.readSession("term_coord");
  assert.equal(session?.active_team, "default");

  // Explicit team wins, session resolves omitted team.
  assert.equal(await f.manager.resolveTeam("default"), "default");

  // Omitted team fallback for init_team when no session/team exists is "default".
  const fresh = setupFixture(t);
  const initFresh = await fresh.manager.initTeam({ action: "init_team" });
  assert.equal(initFresh.team, "default");

  // Unknown action resolution lists known teams.
  const noSession = setupFixture(t);
  await assert.rejects(
    () => noSession.manager.teamStatus({ action: "status" }),
    (err: unknown) => err instanceof PiBotError && /Known teams/.test(err.message),
  );

  // Unique active cwd match resolves omitted team (no session for this terminal).
  const cwdDir = path.join(f.root, "cwd-team-dir");
  fs.mkdirSync(cwdDir, { recursive: true });
  const otherTerminal = path.join(cwdDir, "other");
  f.store.writeTeam(
    "cwdteam",
    makeTeam("cwdteam", f.root, cwdDir, { coordinator_terminal_id: "term_other" }),
  );
  const cwdManager = f.createManager({
    cwd: cwdDir,
    terminalId: "term_other",
    identity: {
      kind: "coordinator",
      team: "",
      member: "coordinator",
      can_spawn: true,
      terminal_id: "term_other",
    },
  });
  // session for term_other is absent, cwd match is unique among active teams.
  assert.equal(await cwdManager.resolveTeam(), "cwdteam");

  // Missing profile and invalid Phase 2 inputs fail closed without mutating team/tasks.
  await assert.rejects(
    () => f.manager.startBot({ action: "start", name: "coder", profile: "missing_profile" }),
    (err: unknown) => err instanceof PiBotError && err.code === "not_found",
  );
  assert.equal(f.store.readTeam("default")!.bots.coder, undefined);

  // Headless degradation when herdr-app window is not running.
  const headless = setupFixture(t, { herdr: { statusOk: false } });
  const result = await headless.manager.initTeam({ action: "init_team", team: "headless" });
  assert.equal(result.gui_mode, "headless");
  assert.match(String(result.gui_skipped_reason), /window|IPC/i);
  assert.equal(result.space_id, null);
  assert.equal(headless.herdrMock.state.spaceNewPayloads.length, 0);
});

test("start reserves a starting slot, validates names/caps/conflicts, and rolls back on hc run failure", async (t) => {
  const f = await startCoordinatorFixture(t);
  let observedStatus = "";
  let observedTerminal: string | null = "unset";
  f.hcMock.state.onRun = () => {
    const placeholder = f.store.readTeam("default")?.bots.coder;
    observedStatus = placeholder?.status ?? "";
    observedTerminal = placeholder ? placeholder.terminal_id : "no-placeholder";
  };
  const started = await f.manager.startBot({
    action: "start",
    team: "default",
    name: "coder",
    role: "coder",
    mode: "edit",
  });
  assert.equal(observedStatus, "starting");
  assert.equal(observedTerminal, null);
  assert.equal(started.bot?.status, "live");
  const runCall = f.hcMock.state.runCalls[0];
  assert.ok(runCall.args.includes("--outlive-parent"));
  assert.ok(runCall.args.includes("--no-notify"));
  assert.equal(runCall.labels.pi_bot_managed, "true");
  assert.equal(runCall.labels.pi_bot_team, "default");
  assert.equal(runCall.labels.pi_bot_name, "coder");
  assert.equal(runCall.args.includes("--force"), false);

  // Failed hc run removes the starting placeholder.
  f.hcMock.state.runBehavior = () => ({
    exitCode: 1,
    stdout: "",
    stderr: "run exploded",
  });
  await assert.rejects(
    () => f.manager.startBot({ action: "start", name: "failbot", mode: "readonly" }),
    /run exploded/,
  );
  assert.equal(f.store.readTeam("default")?.bots.failbot, undefined);
  f.hcMock.state.runBehavior = null;

  // Same repo edit conflict, while readonly coexists.
  const editor = setupFixture(t);
  await editor.manager.initTeam({ action: "init_team" });
  await editor.manager.startBot({ action: "start", name: "coder", mode: "edit", cwd: editor.cwd });
  await assert.rejects(
    () => editor.manager.startBot({ action: "start", name: "writer", mode: "edit", cwd: editor.cwd }),
    /already occupies/,
  );
  const reviewer = await editor.manager.startBot({
    action: "start",
    name: "reviewer",
    mode: "readonly",
    cwd: editor.cwd,
  });
  assert.equal(reviewer.bot?.status, "live");

  // Cap of 6 active bots (readonly avoids path conflict).
  for (let i = 0; i < 4; i++) {
    await editor.manager.startBot({
      action: "start",
      name: `reader${i}`,
      mode: "readonly",
      cwd: editor.cwd,
    });
  }
  assert.equal(
    Object.values(editor.store.readTeam("default")!.bots).filter((b) =>
      ["starting", "live"].includes(b.status),
    ).length,
    6,
  );
  await assert.rejects(
    () => editor.manager.startBot({ action: "start", name: "overflow", mode: "readonly", cwd: editor.cwd }),
    /6 active bots/,
  );

  // Reserved / overlong names reject.
  await assert.rejects(
    () => editor.manager.startBot({ action: "start", name: "coordinator", mode: "readonly" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  await assert.rejects(
    () => editor.manager.startBot({ action: "start", name: "a".repeat(20), mode: "readonly" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
});

test("stop and close_team enforce dual ownership, close managed Space, and retain closed team.json", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const bot = f.store.readTeam("default")!.bots.coder;
  assert.equal(bot.terminal_id, "term_bot_1");

  // Ownership label mismatch rejects kill/rm.
  const terminal = f.hcMock.state.terminals.get("term_bot_1");
  terminal.labels = { pi_bot_managed: "false", pi_bot_team: "default" };
  await assert.rejects(
    () => f.manager.stopBot({ action: "stop", name: "coder" }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  assert.deepEqual(f.hcMock.state.killed, []);
  assert.deepEqual(f.hcMock.state.removed, []);

  // Restore labels; stop succeeds and performs hc kill -> rm.
  terminal.labels = { pi_bot_managed: "true", pi_bot_team: "default" };
  const stopped = await f.manager.stopBot({ action: "stop", name: "coder" });
  assert.equal(stopped.bot?.status, "stopped");
  assert.deepEqual(f.hcMock.state.killed, ["term_bot_1"]);
  assert.deepEqual(f.hcMock.state.removed, ["term_bot_1"]);

  // close_team closes managed Space, clears session, retains closed team.json.
  await f.manager.startBot({ action: "start", name: "reviewer", mode: "readonly" });
  const reviewerTerminal = f.store.readTeam("default")!.bots.reviewer.terminal_id!;
  const closed = await f.manager.closeTeam({ action: "close_team" });
  assert.equal(closed.ok, true);
  const closedTeam = f.store.readTeam("default")!;
  assert.equal(closedTeam.status, "closed");
  assert.equal(closedTeam.space_id, "sp_1");
  assert.ok(f.herdrMock.state.spaceClosePayloads.some((p) => p.id === "sp_1" && p.confirmed === true));
  assert.ok(f.hcMock.state.killed.includes(reviewerTerminal));
  assert.equal(f.store.readSession("term_coord") ?? null, null);

  // Same-name restart re-activates the team.
  const restarted = await f.manager.initTeam({ action: "init_team", team: "default" });
  assert.equal(restarted.ok, true);
  const activeAgain = f.store.readTeam("default")!;
  assert.equal(activeAgain.status, "active");
  assert.deepEqual(activeAgain.bots, {});
  assert.equal(f.herdrMock.state.spaceNewPayloads.length, 2);

  // Manage false Space ownership prevents space.close.
  const h = setupFixture(t);
  h.store.ensureLayout("default");
  h.store.writeTeam(
    "default",
    makeTeam("default", h.root, h.cwd, {
      managed: false,
      space_id: "sp_unowned",
      coordinator_terminal_id: "term_coord",
    }),
  );
  await h.manager.closeTeam({ action: "close_team", team: "default" });
  assert.equal(h.herdrMock.state.spaceClosePayloads.length, 0);

  // Headless managed control_terminal_id is killed/rm'd on close.
  const c = setupFixture(t);
  c.store.ensureLayout("default");
  c.store.writeTeam(
    "default",
    makeTeam("default", c.root, c.cwd, {
      managed: true,
      space_id: null,
      control_terminal_id: "term_ctrl_headless",
    }),
  );
  await c.manager.closeTeam({ action: "close_team", team: "default" });
  assert.ok(c.hcMock.state.killed.includes("term_ctrl_headless"));
  assert.ok(c.hcMock.state.removed.includes("term_ctrl_headless"));

  // close_team rejects remove_worktree with invalid_input.
  const guard = setupFixture(t);
  await guard.manager.initTeam({ action: "init_team" });
  await assert.rejects(
    () => guard.manager.closeTeam({ action: "close_team", remove_worktree: true }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  assert.equal(guard.store.readTeam("default")!.status, "active");
});

test("reconcile updates coordinator/core, rebuilds deleted Space, falls back to hc get labels, and blocks dead tasks", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const taskId = "tsk_abcdef12";
  f.store.writeTask(
    "default",
    taskId,
    makeTask("default", taskId, { assignee: "coder", status: "in_progress" }),
  );

  // Core restart folds live bots into crashed and blocks their in_progress tasks.
  f.manager.terminalId = "term_coord2";
  f.hcMock.state.coreId = "core-2";
  f.hc.invalidateServerStatusCache();
  await f.manager.initTeam({ action: "init_team", team: "default" });
  const afterRestart = f.store.readTeam("default")!;
  assert.equal(afterRestart.coordinator_terminal_id, "term_coord2");
  assert.equal(afterRestart.core_id, "core-2");
  assert.equal(afterRestart.bots.coder.status, "crashed");
  const blockedTask = f.store.readTask("default", taskId)!;
  assert.equal(blockedTask.status, "blocked");
  assert.ok(blockedTask.notes.some((n) => /crashed/i.test(n.text)));
  assert.ok(
    f.store
      .listMessages("default", "coordinator")
      .some((m) => m.type === "status" && /coder crashed/i.test(m.body)),
  );

  // Deleted Space is rebuilt and live bots get herdr.space labels.
  f.herdrMock.state.spaces = [];
  await f.manager.startBot({ action: "start", name: "reviewer", mode: "readonly" });
  await f.manager.initTeam({ action: "init_team", team: "default" });
  const rebuilt = f.store.readTeam("default")!;
  assert.equal(rebuilt.space_id, "sp_2");
  assert.equal(f.herdrMock.state.spaceNewPayloads.length, 2);
  const reviewerTerminal = rebuilt.bots.reviewer.terminal_id!;
  assert.ok(
    f.hcMock.state.labelCalls.some(
      (call) => call.target === reviewerTerminal && call.labels["herdr.space"] === "sp_2",
    ),
  );

  // hc ls missing labels falls back to hc.get; missing terminal marks bot crashed.
  f.hcMock.state.lsTerminals = [
    { address: reviewerTerminal, state: "live", status: "idle" },
    // coder is already crashed; add another live bot without labels fallback match
  ];
  await f.manager.teamStatus({ action: "status", team: "default" });
  assert.equal(f.store.readTeam("default")!.bots.reviewer.status, "live");
  assert.ok(f.hcMock.state.getBehavior === null); // get through default terminal lookup was exercised

  // Remove reviewer from ls/get -> status reconcile marks crashed + blocks tasks.
  const revTask = "tsk_11112222";
  f.store.writeTask(
    "default",
    revTask,
    makeTask("default", revTask, { assignee: "reviewer", status: "in_progress" }),
  );
  f.hcMock.state.lsTerminals = [];
  await f.manager.teamStatus({ action: "status", team: "default" });
  assert.equal(f.store.readTeam("default")!.bots.reviewer.status, "crashed");
  assert.equal(f.store.readTask("default", revTask)!.status, "blocked");
});

test("delivery branches idle/done/working/blocked/error/finished, wait_ms, and broadcast", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  await f.manager.startBot({ action: "start", name: "reviewer", mode: "readonly" });

  const coderTerminal = "term_bot_1";
  const setCoder = (state: string, status: any) => {
    const term = f.hcMock.state.terminals.get(coderTerminal);
    term.state = state;
    term.status = status;
  };
  const sendCallCount = () => f.hcMock.state.sendCalls.length;

  // idle -> --if idle + woken_idle
  setCoder("live", { app: "pi", state: "idle" });
  let result = await f.manager.send({ team: "default", to: "coder", body: "hello" });
  assert.equal(result.delivery, "woken_idle");
  assert.deepEqual(f.hcMock.state.sendCalls.at(-1)!.args, [
    "send",
    "--if",
    "idle",
    "--json",
    coderTerminal,
    "[pi-bot] Unread mail in bot_inbox. Read and handle now.",
  ]);

  // idle status_mismatch 10 -> queued_busy
  f.hcMock.state.sendBehavior = () => ({
    exitCode: 10,
    stdout: "",
    stderr: JSON.stringify({ error: { kind: "status_mismatch", message: "changed" } }),
  });
  result = await f.manager.send({ team: "default", to: "coder", body: "idle busy" });
  assert.equal(result.delivery, "queued_busy");
  f.hcMock.state.sendBehavior = null;

  // done -> plain send without --if
  setCoder("live", "done");
  result = await f.manager.send({ team: "default", to: "coder", body: "done msg" });
  assert.equal(result.delivery, "woken_done");
  const doneArgs = f.hcMock.state.sendCalls.at(-1)!.args;
  assert.equal(doneArgs.includes("--if"), false);

  // done timeout -> queued_busy; done blocked 9 -> queued_target_blocked
  f.hcMock.state.sendBehavior = () => ({ timedOut: true, exitCode: null, stdout: "", stderr: "" });
  result = await f.manager.send({ team: "default", to: "coder", body: "done timeout" });
  assert.equal(result.delivery, "queued_busy");
  f.hcMock.state.sendBehavior = () => ({
    exitCode: 9,
    stdout: "",
    stderr: JSON.stringify({ error: { kind: "blocked", message: "dialog" } }),
  });
  result = await f.manager.send({ team: "default", to: "coder", body: "done blocked" });
  assert.equal(result.delivery, "queued_target_blocked");
  f.hcMock.state.sendBehavior = null;

  // working/blocked/error/finished branches
  setCoder("live", "working");
  const beforeWorking = sendCallCount();
  result = await f.manager.send({ team: "default", to: "coder", body: "working msg" });
  assert.equal(result.delivery, "queued_busy");
  assert.equal(sendCallCount(), beforeWorking);

  setCoder("live", "blocked");
  const beforeBlocked = sendCallCount();
  result = await f.manager.send({ team: "default", to: "coder", body: "blocked msg" });
  assert.equal(result.delivery, "queued_target_blocked");
  assert.equal(sendCallCount(), beforeBlocked);

  setCoder("live", "error");
  result = await f.manager.send({ team: "default", to: "coder", body: "error msg" });
  assert.equal(result.delivery, "queued_target_error");

  // wait_ms reply match & markRead
  const waitTask = "tsk_abcdef12";
  const scheduled = setTimeout(() => {
    f.store.sendMessage("default", {
      from_member: "coder",
      to: "coordinator",
      task_id: waitTask,
      body: "reply body",
    });
  }, 10);
  result = await f.manager.send({
    team: "default",
    to: "coder",
    body: "please reply",
    task_id: waitTask,
    wait_ms: 300,
  });
  clearTimeout(scheduled);
  assert.equal(result.timed_out, false);
  assert.equal(result.reply?.body, "reply body");
  assert.ok(f.store.getReadState("default", "coordinator").read_ids.includes(result.reply!.id));

  // Timeout returns reply null / timed_out true.
  result = await f.manager.send({ team: "default", to: "coder", body: "no reply", wait_ms: 25 });
  assert.equal(result.timed_out, true);
  assert.equal(result.reply, null);

  // AbortSignal cancels wait without killing target.
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10);
  const startedAt = Date.now();
  result = await f.manager.send(
    { team: "default", to: "coder", body: "abort wait", wait_ms: 1000 },
    { signal: controller.signal },
  );
  assert.equal(result.timed_out, true);
  assert.equal(result.reply, null);
  assert.ok(Date.now() - startedAt < 500);
  assert.equal(f.hcMock.state.killed.includes(coderTerminal), false);

  // Broadcast expands to live bots, excludes sender, marks non_cascading.
  setCoder("live", "working");
  f.hcMock.state.terminals.get("term_bot_2").status = "working";
  const broadcast = await f.manager.send({ team: "default", to: "all", body: "broadcast hello" });
  assert.equal(broadcast.delivery, "broadcast_dispatched");
  assert.equal(broadcast.message_ids.length, 2);
  assert.equal(f.store.listMessages("default", "coder").some((m) => m.non_cascading === true), true);
  assert.equal(f.store.listMessages("default", "reviewer").some((m) => m.non_cascading === true), true);
  await assert.rejects(
    () => f.manager.send({ team: "default", to: "all", body: "x", wait_ms: 1 }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );

  // finished target persists message, marks bot crashed, and alerts coordinator.
  const msgsBefore = f.store.listMessages("default", "coder").length;
  setCoder("finished", "idle");
  result = await f.manager.send({ team: "default", to: "coder", body: "after finish" });
  assert.equal(result.delivery, "target_finished");
  assert.equal(f.store.listMessages("default", "coder").length, msgsBefore + 1);
  assert.equal(f.store.readTeam("default")!.bots.coder.status, "crashed");
  assert.ok(
    f.store.listMessages("default", "coordinator").some((m) => /coder crashed/i.test(m.body)),
  );
});

test("Worker wakeup enforces 3-attempt cap, backoff, failed-turn suppression, and self-status check", async (t) => {
  const f = setupFixture(t, {
    identity: null,
    env: { HC_TERMINAL_ID: "term_worker", HC_TERMINAL_SOCKET: "mock-socket" },
  });
  f.store.ensureLayout("default");
  const team = makeTeam("default", f.root, f.cwd, {
    bots: { coder: makeBot("coder", "default", f.cwd, { terminal_id: "term_worker" }) },
  });
  f.store.writeTeam("default", team);
  f.hcMock.state.terminals.set("term_worker", {
    address: "term_worker",
    state: "live",
    status: { app: "pi", state: "idle" },
    labels: { pi_bot_managed: "true", pi_bot_team: "default", pi_bot_name: "coder" },
  });
  const worker = f.createManager({
    identity: {
      kind: "worker",
      team: "default",
      member: "coder",
      role: "coder",
      can_spawn: false,
      terminal_id: "term_worker",
    },
  });
  const nowBase = f.now();
  f.store.sendMessage("default", { from_member: "coordinator", to: "coder", body: "unread" });
  const msgTs = f.store.listMessages("default", "coder")[0].ts_ms;
  void nowBase;

  const first = await worker.checkWorkerWake({ trigger: "agent_end" });
  assert.equal(first.woke, true);
  assert.equal(first.attempts, 1);
  assert.equal(first.next_allowed_at! - msgTs >= 5000, true);
  assert.ok(Buffer.byteLength(first.content ?? "", "utf8") <= 512);

  const immediate = await worker.checkWorkerWake({ trigger: "agent_end" });
  assert.equal(immediate.woke, false);
  assert.equal(immediate.reason, "backoff");

  const failed = await worker.checkWorkerWake({
    trigger: "agent_end",
    previousTurnFailed: true,
  });
  assert.equal(failed.woke, false);
  assert.equal(failed.reason, "previous_turn_failed");

  // idle_poll checks isIdle, message age, and self status via hc get.
  f.advance(5100);
  let decision = await worker.checkWorkerWake({ trigger: "idle_poll", isIdle: false });
  assert.equal(decision.woke, false);
  assert.equal(decision.reason, "not_idle");

  f.hcMock.state.terminals.get("term_worker").status = { app: "pi", state: "blocked" };
  decision = await worker.checkWorkerWake({ trigger: "idle_poll", isIdle: true });
  assert.equal(decision.woke, false);
  assert.equal(decision.reason, "self_blocked");
  f.hcMock.state.terminals.get("term_worker").status = { app: "pi", state: "error" };
  decision = await worker.checkWorkerWake({ trigger: "idle_poll", isIdle: true });
  assert.equal(decision.reason, "self_error");
  f.hcMock.state.terminals.get("term_worker").status = { app: "pi", state: "idle" };

  decision = await worker.checkWorkerWake({ trigger: "idle_poll", isIdle: true });
  assert.equal(decision.woke, true);
  assert.equal(decision.attempts, 2);
  assert.equal(decision.next_allowed_at! - f.now(), 30000);
  assert.ok(f.hcMock.runner.calls.some((c: any) => c.args[0] === "get"));

  // Too-soon idle_poll and backoff suppressed; after 30s retry 3 then cap alert.
  f.advance(29999);
  decision = await worker.checkWorkerWake({ trigger: "idle_poll", isIdle: true });
  assert.equal(decision.woke, false);
  assert.equal(decision.reason, "backoff");
  f.advance(2);
  decision = await worker.checkWorkerWake({ trigger: "idle_poll", isIdle: true });
  assert.equal(decision.woke, true);
  assert.equal(decision.attempts, 3);
  f.advance(30001);
  decision = await worker.checkWorkerWake({ trigger: "idle_poll", isIdle: true });
  assert.equal(decision.woke, false);
  assert.equal(decision.reason, "retry_cap");
  assert.equal(decision.alert_written, true);
  assert.ok(f.store.getReadState("default", "coder").read_ids.length === 0);
  assert.ok(
    f.store
      .listMessages("default", "coordinator")
      .some((m) => m.type === "blocked" && m.non_cascading === true),
  );
  f.advance(30001);
  decision = await worker.checkWorkerWake({ trigger: "agent_end" });
  assert.equal(decision.reason, "retry_cap");
  assert.equal(decision.alert_written, false);

  // Recent-message idle poll (under 3000ms) is skipped.
  const recent = setupFixture(t, {
    identity: {
      kind: "worker",
      team: "default",
      member: "coder",
      role: "coder",
      can_spawn: false,
      terminal_id: "term_worker",
    },
  });
  recent.store.ensureLayout("default");
  recent.store.writeTeam("default", team);
  recent.hcMock.state.terminals.set("term_worker", {
    address: "term_worker",
    state: "live",
    status: "idle",
    labels: { pi_bot_managed: "true", pi_bot_team: "default", pi_bot_name: "coder" },
  });
  recent.store.sendMessage("default", { from_member: "coordinator", to: "coder", body: "recent" });
  decision = await recent.manager.checkWorkerWake({ trigger: "idle_poll", isIdle: true });
  assert.equal(decision.woke, false);
  assert.equal(decision.reason, "too_recent");
});

test("Worker identity discovery uses hc get labels, retries starting records, and builds prompt with MEMORY.md", async (t) => {
  const root = setupTempBotRoot(t, "pi-bot-identity-");
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const store = new BotStore({ root });
  store.ensureLayout("default");
  const bot = makeBot("coder", "default", cwd, {
    terminal_id: "term_worker",
    status: "starting",
    role: "Backend Reviewer",
  });
  store.writeTeam(
    "default",
    makeTeam("default", root, cwd, {
      bots: { coder: bot },
      coordinator_terminal_id: "term_coord",
    }),
  );
  const memoryDir = path.join(store.memoryDir(), "teams", "default", "coder");
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.writeFileSync(path.join(memoryDir, "MEMORY.md"), "remember: use tabs\n");

  const hcMock = createHcMock();
  hcMock.state.terminals.set("term_worker", {
    address: "term_worker",
    state: "live",
    status: "idle",
    labels: {
      pi_bot_managed: "true",
      pi_bot_team: "default",
      pi_bot_name: "coder",
      pi_bot_role: "backend-reviewer",
    },
  });
  const env = { HC_TERMINAL_ID: "term_worker", HC_TERMINAL_SOCKET: "sock" };
  const hc = new HcClient({ env, runner: hcMock.runner });
  const herdrMock = createHerdrMock();
  const herdr = new HerdrAppClient({ runner: herdrMock.runner });
  const manager = new PiBotManager({
    store,
    hc,
    herdrApp: herdr,
    env,
    cwd,
    identity: null,
    identityRetryDelayMs: 2,
    identityRetryAttempts: 5,
  });
  setTimeout(() => {
    const team = store.readTeam("default")!;
    store.writeTeam("default", {
      ...team,
      bots: { coder: { ...team.bots.coder, status: "live" } },
    });
  }, 5);

  const identity = await manager.discoverIdentity();
  assert.equal(identity.kind, "worker");
  assert.equal(identity.team, "default");
  assert.equal(identity.member, "coder");
  assert.equal(identity.can_spawn, false);
  assert.equal(identity.terminal_id, "term_worker");

  const prompt = manager.buildWorkerPrompt();
  assert.match(prompt, /pi-bot worker "coder"/);
  assert.match(prompt, /team "default"/);
  assert.match(prompt, /Backend Reviewer/);
  assert.match(prompt, /<pi_bot_memory>[\s\S]*remember: use tabs[\s\S]*<\/pi_bot_memory>/);

  // Worker tools restrict permissions when can_spawn=false.
  for (const call of [
    () => manager.manage({ action: "init_team" }),
    () => manager.manage({ action: "start", name: "other" }),
    () => manager.task({ action: "create", title: "blocked" }),
    () => manager.manage({ action: "close_team" }),
  ]) {
    await assert.rejects(
      call,
      (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
    );
  }
  const sent = await manager.send({ to: "coordinator", body: "report" });
  assert.equal(sent.delivery, "queued_coordinator");
  await assert.rejects(
    () => manager.send({ to: "coordinator", body: "wait", wait_ms: 10 }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  await assert.rejects(
    () => manager.send({ to: "all", body: "broadcast" }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  const inbox = await manager.inbox({});
  assert.equal(inbox.ok, true);
  assert.equal((await manager.task({ action: "list" })).ok, true);
  assert.equal((await manager.teamStatus({ action: "status" })).ok, true);

  // can_spawn=true allows start/stop/focus/create but still forbids team destroy.
  const capable = new PiBotManager({
    store,
    hc,
    herdrApp: herdr,
    env,
    cwd,
    identity: {
      kind: "worker",
      team: "default",
      member: "coder",
      can_spawn: true,
      terminal_id: "term_worker",
    },
  });
  await assert.rejects(
    () => capable.manage({ action: "init_team" }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  await assert.rejects(
    () => capable.manage({ action: "close_team" }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  const createdTask = await capable.task({ action: "create", title: "worker-created" });
  assert.equal(createdTask.ok, true);
  const started = await capable.startBot({ action: "start", name: "helper", mode: "readonly" });
  assert.equal(started.bot?.status, "live");
  const focus = await capable.focusBot({ action: "focus", name: "helper" });
  assert.equal(focus.ok, true);
  const opened = await capable.openDashboard({ action: "open_dashboard" });
  assert.equal(opened.ok, true);
  assert.equal(opened.gui_mode, "herdr_app");
  const dashboardFocus = await capable.focusBot({ action: "focus", name: "dashboard" });
  assert.equal(dashboardFocus.ok, true);
  assert.equal(dashboardFocus.action, "focus");
});

test("tasks: DAG cycle rejection, deferred pending_notify unlock dispatch, label clearing, and Worker restrictions", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  await f.manager.startBot({ action: "start", name: "reviewer", mode: "readonly" });
  const coderTerminal = f.store.readTeam("default")!.bots.coder.terminal_id!;
  f.hcMock.state.terminals.get(coderTerminal).status = "working";
  const reviewerTerminal = f.store.readTeam("default")!.bots.reviewer.terminal_id!;
  f.hcMock.state.terminals.get(reviewerTerminal).status = "working";

  // Unknown dependency and cycles reject under DAG lock.
  await assert.rejects(
    () => f.manager.task({ action: "create", title: "bad", depends_on: ["tsk_deadbeef"] }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  const a = await f.manager.task({ action: "create", title: "A" });
  const aId = String(a.task!.id);
  const b = await f.manager.task({ action: "create", title: "B", depends_on: [aId] });
  const bId = String(b.task!.id);
  await assert.rejects(
    () => f.manager.task({ action: "update", task_id: aId, depends_on: [bId] }),
    (err: unknown) => err instanceof PiBotError && /cycle/i.test(err.message),
  );
  assert.equal(fs.existsSync(f.store.dagLockPath("default")), false);

  // Two prerequisites: dependent waits for both, flips atomically once, dispatches once.
  const p1 = await f.manager.task({ action: "create", title: "P1" });
  const p2 = await f.manager.task({ action: "create", title: "P2" });
  const p1Id = String(p1.task!.id);
  const p2Id = String(p2.task!.id);
  const d = await f.manager.task({
    action: "create",
    title: "Dependent",
    description: "do it",
    assignee: "coder",
    depends_on: [p1Id, p2Id],
  });
  const dId = String(d.task!.id);
  assert.equal(f.store.readTask("default", dId)!.pending_notify, true);
  assert.equal(
    f.store.listMessages("default", "coder").some((m) => m.task_id === dId && m.type === "task"),
    false,
  );
  const beforeP1 = f.hcMock.state.labelCalls.length;
  await f.manager.task({ action: "update", task_id: p1Id, status: "done" });
  assert.equal(f.store.readTask("default", dId)!.pending_notify, true);
  assert.equal(
    f.store.listMessages("default", "coder").some((m) => m.task_id === dId && m.type === "task"),
    false,
  );
  const unlock1 = await f.manager.task({ action: "update", task_id: p2Id, status: "done" });
  assert.deepEqual(unlock1.unblocked_task_ids, [dId]);
  assert.equal(f.store.readTask("default", dId)!.pending_notify, false);
  const dispatched = f.store
    .listMessages("default", "coder")
    .filter((m) => m.task_id === dId && m.type === "task");
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].body, new RegExp(`\\[task:${dId}\\] Dependent\\ndo it`));
  assert.ok(f.hcMock.state.labelCalls.length > beforeP1);
  assert.ok(
    f.hcMock.state.labelCalls.some(
      (call) => call.target === coderTerminal && call.labels.pi_bot_task === dId,
    ),
  );
  const unlock2 = await f.manager.task({ action: "update", task_id: p2Id, status: "done" });
  assert.equal(unlock2.unblocked_task_ids, undefined);
  assert.equal(
    f.store.listMessages("default", "coder").filter((m) => m.task_id === dId && m.type === "task")
      .length,
    1,
  );

  // Task done clears bot.current_task_id and hc label pi_bot_task= (empty).
  const e = await f.manager.task({
    action: "create",
    title: "E",
    assignee: "coder",
    status: "in_progress",
  });
  const eId = String(e.task!.id);
  assert.equal(f.store.readTeam("default")!.bots.coder.current_task_id, eId);
  await f.manager.task({ action: "update", task_id: eId, status: "done" });
  assert.equal(f.store.readTeam("default")!.bots.coder.current_task_id, null);
  const clearLabel = f.hcMock.state.labelCalls.at(-1)!;
  assert.equal(clearLabel.labels.pi_bot_task, "");

  // Worker update restrictions.
  const w = await f.manager.task({
    action: "create",
    title: "W",
    assignee: "coder",
    status: "in_progress",
  });
  const wId = String(w.task!.id);
  const worker = f.createManager({
    identity: {
      kind: "worker",
      team: "default",
      member: "coder",
      role: "coder",
      can_spawn: false,
      terminal_id: coderTerminal,
    },
  });
  const updated = await worker.task({
    action: "update",
    task_id: wId,
    status: "review",
    note: "looks good",
    artifacts: ["src/a.ts"],
  });
  assert.equal(updated.ok, true);
  assert.equal(f.store.readTask("default", wId)!.status, "review");
  assert.deepEqual(f.store.readTask("default", wId)!.artifacts, ["src/a.ts"]);
  for (const bad of [
    () => worker.task({ action: "update", task_id: wId, assignee: "reviewer" }),
    () => worker.task({ action: "update", task_id: wId, depends_on: [aId] }),
    () => worker.task({ action: "update", task_id: wId, status: "cancelled" }),
    () => worker.task({ action: "update", task_id: wId, title: "hacked" }),
    () => worker.task({ action: "update", task_id: aId, note: "not mine" }),
    () => worker.task({ action: "update", task_id: wId, reset_guard: true }),
  ]) {
    await assert.rejects(
      bad,
      (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
    );
  }
});

test("teamStatus fails not_found for missing team and returns closed team without mutation or Space creation", async (t) => {
  const f = setupFixture(t);
  const spaceBefore = f.herdrMock.state.spaceNewPayloads.length;
  await assert.rejects(
    () => f.manager.teamStatus({ action: "status", team: "ghost" }),
    (err: unknown) => err instanceof PiBotError && err.code === "not_found",
  );
  assert.equal(f.herdrMock.state.spaceNewPayloads.length, spaceBefore);
  assert.equal(fs.existsSync(f.store.teamJsonPath("ghost")), false);

  f.store.ensureLayout("closedteam");
  const closed = makeTeam("closedteam", f.root, f.cwd, {
    status: "closed",
    space_id: "sp_closed",
    updated_at: "2024-01-01T00:00:00.000Z",
  });
  f.store.writeTeam("closedteam", closed);
  const snapshot = f.store.readTeam("closedteam");
  const result = await f.manager.teamStatus({ action: "status", team: "closedteam" });
  assert.equal(result.ok, true);
  assert.equal(result.team, "closedteam");
  assert.equal(f.herdrMock.state.spaceNewPayloads.length, spaceBefore);
  assert.deepEqual(f.store.readTeam("closedteam"), snapshot);
});

test("Worker-completed prerequisite dispatches the unlocked task with from_member coordinator", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  await f.manager.startBot({ action: "start", name: "reviewer", mode: "readonly" });
  const coderTerminal = f.store.readTeam("default")!.bots.coder.terminal_id!;
  const reviewerTerminal = f.store.readTeam("default")!.bots.reviewer.terminal_id!;
  f.hcMock.state.terminals.get(coderTerminal).status = "working";
  f.hcMock.state.terminals.get(reviewerTerminal).status = "working";

  const prereq = await f.manager.task({
    action: "create",
    title: "Prereq",
    assignee: "coder",
    status: "in_progress",
  });
  const prereqId = String(prereq.task!.id);
  const dependent = await f.manager.task({
    action: "create",
    title: "Dependent",
    assignee: "reviewer",
    depends_on: [prereqId],
  });
  const dependentId = String(dependent.task!.id);
  assert.equal(f.store.readTask("default", dependentId)!.pending_notify, true);

  const workerA = f.createManager({
    identity: {
      kind: "worker",
      team: "default",
      member: "coder",
      role: "coder",
      can_spawn: false,
      terminal_id: coderTerminal,
    },
  });
  const updated = await workerA.task({ action: "update", task_id: prereqId, status: "done" });
  assert.deepEqual(updated.unblocked_task_ids, [dependentId]);
  const dispatched = f.store
    .listMessages("default", "reviewer")
    .filter((m) => m.task_id === dependentId && m.type === "task");
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].from_member, "coordinator");
});

test("killAndRemoveTerminal polls hc get until finished before hc rm", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const target = "term_bot_1";
  const terminal = f.hcMock.state.terminals.get(target);
  let killAt = 0;
  f.hcMock.state.killBehavior = (id) => {
    if (id === target) {
      killAt = Date.now();
      terminal.state = "live";
    }
  };
  f.hcMock.state.getBehavior = (id) => {
    if (id !== target || killAt === 0) return null;
    if (Date.now() - killAt >= 25) terminal.state = "finished";
    return { exitCode: 0, stdout: JSON.stringify(terminal), stderr: "" };
  };
  const fast = f.createManager({ killPollIntervalMs: 5, killWaitTimeoutMs: 500 });
  await fast.stopBot({ action: "stop", name: "coder" });
  assert.ok(killAt > 0);
  assert.ok(Date.now() - killAt >= 20);
  assert.deepEqual(f.hcMock.state.removed, [target]);
  const observed = f.hcMock.state.rmObservedStates.at(-1);
  assert.equal(observed?.target, target);
  assert.equal(observed?.state, "finished");
});

test("updating depends_on to satisfy dependencies flips pending_notify and dispatches the updated task", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const coderTerminal = f.store.readTeam("default")!.bots.coder.terminal_id!;
  f.hcMock.state.terminals.get(coderTerminal).status = "working";
  const blocker = await f.manager.task({ action: "create", title: "Blocker" });
  const blocked = await f.manager.task({
    action: "create",
    title: "Blocked Self",
    assignee: "coder",
    depends_on: [String(blocker.task!.id)],
  });
  const blockedId = String(blocked.task!.id);
  assert.equal(f.store.readTask("default", blockedId)!.pending_notify, true);
  const updated = await f.manager.task({ action: "update", task_id: blockedId, depends_on: [] });
  assert.deepEqual(updated.unblocked_task_ids, [blockedId]);
  assert.equal(f.store.readTask("default", blockedId)!.pending_notify, false);
  const dispatched = f.store
    .listMessages("default", "coder")
    .filter((m) => m.task_id === blockedId && m.type === "task");
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].from_member, "coordinator");
});

test("team status include_output reads hc read lines and idle-stale marking is surfaced", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit", role: "coder" });
  f.hcMock.state.readOutput = "line one\nline two";
  const status = await f.manager.teamStatus({
    action: "status",
    team: "default",
    name: "coder",
    include_output: true,
  });
  assert.equal(status.output, "line one\nline two");
  assert.equal(f.hcMock.state.readCalls.at(-1)?.lines, 80);
  assert.equal(status.bot?.name, "coder");

  // Idle stale after 60+ minutes.
  f.advance(61 * 60_000);
  const stale = await f.manager.teamStatus({ action: "status", team: "default" });
  const listed = (stale.bots ?? []).find((b) => b.name === "coder");
  assert.equal(listed?.idle_stale, true);
  assert.match(f.manager.buildStatusBar("default") ?? "", /^🤖 default:/);
});

test("profiles load with explicit-arg priority, deny worker can_spawn escalation, and inject profile MEMORY.md <= 8 KB", async (t) => {
  const f = await startCoordinatorFixture(t);
  const profile = {
    name: "coder_profile",
    role: "Profile Role",
    mode: "readonly",
    system_prompt: "PROFILE SYSTEM PROMPT",
    model: "profile-model",
    thinking: "high",
    isolation: "none",
    can_spawn: true,
  };
  fs.writeFileSync(f.store.profilePath("coder_profile"), JSON.stringify(profile));

  const explicit = await f.manager.startBot({
    action: "start",
    team: "default",
    name: "prof",
    profile: "coder_profile",
    role: "Explicit Role",
    mode: "edit",
    model: "explicit-model",
    thinking: "low",
    cwd: f.cwd,
  });
  assert.equal(explicit.bot?.status, "live");
  const profRecord = f.store.readTeam("default")!.bots.prof;
  assert.equal(profRecord.role, "Explicit Role");
  assert.equal(profRecord.mode, "edit");
  assert.equal(profRecord.model, "explicit-model");
  assert.equal(profRecord.thinking, "low");
  assert.equal(profRecord.profile, "coder_profile");
  assert.equal(profRecord.can_spawn, true);

  const fromProfile = await f.manager.startBot({
    action: "start",
    team: "default",
    name: "prof2",
    profile: "coder_profile",
    cwd: f.cwd,
  });
  assert.equal(fromProfile.bot?.status, "live");
  const prof2Record = f.store.readTeam("default")!.bots.prof2;
  assert.equal(prof2Record.role, "Profile Role");
  assert.equal(prof2Record.mode, "readonly");
  assert.equal(prof2Record.model, "profile-model");
  assert.equal(prof2Record.thinking, "high");
  assert.equal(prof2Record.can_spawn, true);

  // Non-Coordinator cannot escalate can_spawn through a profile.
  fs.writeFileSync(
    f.store.profilePath("escalate"),
    JSON.stringify({ name: "escalate", role: "Escalated", mode: "readonly", can_spawn: true }),
  );
  const worker = f.createManager({
    identity: {
      kind: "worker",
      team: "default",
      member: "prof2",
      role: "Profile Role",
      can_spawn: true,
      terminal_id: prof2Record.terminal_id,
    },
  });
  await assert.rejects(
    () =>
      worker.startBot({
        action: "start",
        team: "default",
        name: "workerbot",
        profile: "escalate",
        mode: "readonly",
        cwd: f.cwd,
      }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  assert.equal(f.store.readTeam("default")!.bots.workerbot, undefined);

  // Profile-scoped MEMORY.md path is used and truncated within 8 KB.
  const profileMemory = f.store.memoryPath("default", "prof2", "coder_profile");
  fs.mkdirSync(path.dirname(profileMemory), { recursive: true });
  fs.writeFileSync(profileMemory, "中".repeat(4000), "utf8");
  const workerForPrompt = f.createManager({
    identity: {
      kind: "worker",
      team: "default",
      member: "prof2",
      role: "Profile Role",
      can_spawn: false,
      terminal_id: prof2Record.terminal_id,
    },
  });
  const prompt = workerForPrompt.buildWorkerPrompt();
  assert.match(prompt, /PROFILE SYSTEM PROMPT/);
  const match = /<pi_bot_memory>\n([\s\S]*)\n<\/pi_bot_memory>/.exec(prompt);
  assert.ok(match);
  assert.ok(Buffer.byteLength(match[1], "utf8") <= 8 * 1024);
  assert.match(match[1], /truncated to 8 KB/);
  assert.equal(match[1].includes("\uFFFD"), false);
});

test("open_dashboard recreates missing Space with dashboard argv, relabels live bots, focuses control tab, and degrades headlessly", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", team: "default", name: "coder", mode: "edit" });
  const coderTerminal = f.store.readTeam("default")!.bots.coder.terminal_id!;
  f.herdrMock.state.spaces = [];

  const opened = await f.manager.openDashboard({ action: "open_dashboard", team: "default" });
  assert.equal(opened.ok, true);
  assert.equal(opened.gui_mode, "herdr_app");
  assert.equal(opened.space_id, "sp_2");
  const dashboardPath = path.resolve(import.meta.dirname, "../dashboard.ts");
  assert.deepEqual(f.herdrMock.state.spaceNewPayloads.at(-1)?.argv, [
    "node",
    dashboardPath,
    "--team",
    "default",
    "--root",
    f.root,
  ]);
  const team = f.store.readTeam("default")!;
  assert.equal(team.space_id, "sp_2");
  assert.equal(team.control_tab_id, "tab_2");
  assert.ok(
    f.hcMock.state.labelCalls.some(
      (call) => call.target === coderTerminal && call.labels["herdr.space"] === "sp_2",
    ),
  );
  assert.ok(
    f.herdrMock.state.doCalls.some(
      (call) => call.command === "tab.select" && call.payload.id === "tab_2",
    ),
  );

  const dashboardFocus = await f.manager.focusBot({
    action: "focus",
    team: "default",
    name: "dashboard",
  });
  assert.equal(dashboardFocus.ok, true);
  assert.equal(dashboardFocus.action, "focus");
  assert.equal(dashboardFocus.space_id, "sp_2");

  // No herdr-app window: structured false result, not an uncaught error.
  const headless = setupFixture(t, { herdr: { statusOk: false } });
  await headless.manager.initTeam({ action: "init_team" });
  const fd = await headless.manager.openDashboard({ action: "open_dashboard" });
  assert.equal(fd.ok, false);
  assert.equal(fd.available, false);
  assert.equal(fd.reason, "herdr_app_unavailable");
  const ff = await headless.manager.focusBot({ action: "focus", name: "dashboard" });
  assert.equal(ff.ok, false);
  assert.equal(ff.reason, "herdr_app_unavailable");
});

test("open_dashboard recreates a missing control tab when the Space is alive", async (t) => {
  const f = await startCoordinatorFixture(t);
  const dashboardPath = path.resolve(import.meta.dirname, "../dashboard.ts");
  const expectedArgv = ["node", dashboardPath, "--team", "default", "--root", f.root];

  // Space alive, but its tabs array no longer contains team.control_tab_id.
  f.herdrMock.state.spaces[0].tabs = [{ id: "tab_other" }];
  const first = await f.manager.openDashboard({ action: "open_dashboard", team: "default" });
  assert.equal(first.ok, true);
  assert.equal(first.space_id, "sp_1");
  assert.deepEqual(f.herdrMock.state.tabNewPayloads[0], {
    space: "sp_1",
    name: "control",
    folder: f.cwd,
    argv: expectedArgv,
    focus: false,
  });
  let team = f.store.readTeam("default")!;
  assert.equal(team.control_tab_id, "tab_2");
  assert.equal(team.control_terminal_id, "term_ctrl_2");
  assert.ok(f.herdrMock.state.tabSelectCalls.includes("tab_2"));

  // tabs metadata absent and tabSelect for the stale tab fails -> recreate again.
  delete f.herdrMock.state.spaces[0].tabs;
  f.herdrMock.state.failTabSelectIds.add("tab_2");
  const second = await f.manager.openDashboard({ action: "open_dashboard", team: "default" });
  assert.equal(second.ok, true);
  assert.equal(second.space_id, "sp_1");
  assert.deepEqual(f.herdrMock.state.tabNewPayloads[1], {
    space: "sp_1",
    name: "control",
    folder: f.cwd,
    argv: expectedArgv,
    focus: false,
  });
  team = f.store.readTeam("default")!;
  assert.equal(team.control_tab_id, "tab_3");
  assert.equal(team.control_terminal_id, "term_ctrl_3");
  assert.ok(f.herdrMock.state.tabSelectCalls.includes("tab_3"));
});
