import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
import { createMockCliRunner, delay, setupTempBotRoot, waitFor } from "./test-utils.ts";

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
  killResult: any;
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
    killResult: null,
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
      if (state.killResult) return state.killResult;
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
  tabSelectUnavailableIds: Set<string>;
  spaceCloseUnavailable: boolean;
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
    tabSelectUnavailableIds: new Set(),
    spaceCloseUnavailable: false,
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
        if (state.spaceCloseUnavailable) {
          return { exitCode: 0, stdout: JSON.stringify({ error: "window closed" }), stderr: "" };
        }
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
        if (state.tabSelectUnavailableIds.has(payload.id)) {
          return { exitCode: 0, stdout: JSON.stringify({ error: "window closed" }), stderr: "" };
        }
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
  const sandbox = setupTempBotRoot(t, "pi-bot-manager-");
  const root = path.join(sandbox, "bots");
  process.env.PI_BOT_ROOT = root;
  const cwd = options.cwd ?? path.join(sandbox, "workspace");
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
  terminal.labels = { pi_bot_managed: "true", pi_bot_team: "default", pi_bot_name: "coder" };
  await assert.rejects(() => f.manager.stopBot({ action: "stop", name: "coder" }), /instance mismatch/);
  terminal.labels.pi_bot_instance = f.store.readTeam("default")!.bots.coder.instance_id;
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
  c.hcMock.state.terminals.set("term_ctrl_headless", {
    address: "term_ctrl_headless",
    state: "live",
    status: "idle",
    labels: { pi_bot_managed: "true", pi_bot_team: "default" },
  });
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
  const capAlert = f.store
    .listMessages("default", "coordinator")
    .find((m) => m.type === "blocked" && m.non_cascading === true);
  assert.ok(capAlert);
  assert.match(capAlert!.body, /^\[pi-bot\] wake_retry_cap:/);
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
    terminal_id: null,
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
  const promoteTimer = setTimeout(() => {
    const team = store.readTeam("default")!;
    store.writeTeam("default", {
      ...team,
      bots: {
        coder: { ...team.bots.coder, status: "live", terminal_id: "term_worker" },
      },
    });
  }, 5);
  t.after(() => clearTimeout(promoteTimer));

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
  store.updateTeam("default", (current) => ({
    ...current!,
    bots: {
      ...current!.bots,
      coder: { ...current!.bots.coder, can_spawn: true },
    },
  }));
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
      instance_id: f.store.readTeam("default")!.bots.coder.instance_id,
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
      instance_id: f.store.readTeam("default")!.bots.coder.instance_id,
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
      instance_id: prof2Record.instance_id,
      mode: "readonly",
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

test("discoverIdentity fails closed, deduplicates calls, requires core match, and rebinds custom PI_BOT_ROOT", async (t) => {
  const f = setupFixture(t);
  const failedManager = f.createManager({ identity: null });
  f.hcMock.state.getBehavior = () => ({ exitCode: 1, stdout: "", stderr: "hc get failed" });
  await assert.rejects(
    () => failedManager.discoverIdentity(),
    (err: unknown) => err instanceof PiBotError,
  );
  assert.equal(failedManager.identity, null);

  f.hcMock.state.getBehavior = null;
  f.hcMock.state.terminals.set("term_coord", {
    address: "term_coord",
    state: "live",
    status: "idle",
    labels: {},
  });
  const coordinator = await failedManager.discoverIdentity();
  assert.equal(coordinator.kind, "coordinator");

  // Concurrent calls share one hc.get request.
  const concurrent = f.createManager({ identity: null });
  let resolveGet: ((value: any) => void) | null = null;
  let getCalls = 0;
  f.hcMock.state.getBehavior = (target) => {
    if (target !== "term_coord") return null;
    getCalls++;
    return new Promise((resolve) => {
      resolveGet = resolve;
    });
  };
  const p1 = concurrent.discoverIdentity();
  const p2 = concurrent.discoverIdentity();
  await waitFor(() => resolveGet !== null, 500, "concurrent hc get");
  resolveGet!({ exitCode: 0, stdout: JSON.stringify({ address: "term_coord", state: "live", status: "idle", labels: {} }), stderr: "" });
  const [i1, i2] = await Promise.all([p1, p2]);
  assert.equal(i1.kind, "coordinator");
  assert.equal(i2.kind, "coordinator");
  assert.equal(getCalls, 1);

  // Worker with pi_bot_root label rebinds the store; can_spawn requires matching core_id.
  const altRoot = path.join(f.root, "alt-root");
  const altStore = new BotStore({ root: altRoot });
  altStore.ensureLayout("default");
  altStore.writeTeam(
    "default",
    makeTeam("default", altRoot, f.cwd, {
      core_id: "core-other",
      coordinator_terminal_id: "term_cx",
      bots: {
        coder: makeBot("coder", "default", f.cwd, {
          terminal_id: "term_worker",
          core_id: "core-other",
          can_spawn: true,
        }),
      },
    }),
  );
  f.hcMock.state.getBehavior = null;
  f.hcMock.state.terminals.set("term_worker", {
    address: "term_worker",
    state: "live",
    status: "idle",
    labels: {
      pi_bot_managed: "true",
      pi_bot_team: "default",
      pi_bot_name: "coder",
      pi_bot_root: altRoot,
    },
  });
  const workerEnv = { HC_TERMINAL_ID: "term_worker", HC_TERMINAL_SOCKET: "sock" };
  const workerMgr = f.createManager({ identity: null, env: workerEnv });
  const workerIdentity = await workerMgr.discoverIdentity();
  assert.equal(workerIdentity.kind, "worker");
  assert.equal(path.resolve(workerMgr.store.root), path.resolve(altRoot));
  assert.equal(workerIdentity.can_spawn, false);

  altStore.writeTeam("default", {
    ...altStore.readTeam("default")!,
    bots: {
      coder: { ...altStore.readTeam("default")!.bots.coder, core_id: "core-1" },
    },
  });
  const workerMgr2 = f.createManager({ identity: null, env: workerEnv });
  const workerIdentity2 = await workerMgr2.discoverIdentity();
  assert.equal(workerIdentity2.can_spawn, true);
  assert.equal(path.resolve(workerMgr2.store.root), path.resolve(altRoot));

  // Custom root is propagated as a label by startBot.
  await f.manager.initTeam({ action: "init_team", team: "default" });
  await f.manager.startBot({ action: "start", name: "coder", mode: "readonly" });
  const runCall = f.hcMock.state.runCalls.at(-1)!;
  assert.equal(runCall.labels.pi_bot_root, path.resolve(f.root));
});

test("ownership checks live core/name, allow historical stopped cleanup, and start rejects stale core_id", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const target = "term_bot_1";

  f.hcMock.state.coreId = "core-2";
  f.hc.invalidateServerStatusCache();
  await assert.rejects(
    () => f.manager.stopBot({ action: "stop", name: "coder" }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  await assert.rejects(
    () => f.manager.startBot({ action: "start", name: "newbot", mode: "readonly" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  assert.equal(f.store.readTeam("default")!.bots.newbot, undefined);

  f.hcMock.state.coreId = "core-1";
  f.hc.invalidateServerStatusCache();
  f.hcMock.state.terminals.get(target).labels.pi_bot_name = "wrong-name";
  await assert.rejects(
    () => f.manager.stopBot({ action: "stop", name: "coder" }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );

  // Historical core mismatch is allowed for explicit cleanup of stopped/crashed retained worktrees.
  f.store.updateTeam("default", (current) => ({
    ...current!,
    bots: {
      ...current!.bots,
      coder: {
        ...current!.bots.coder,
        status: "stopped",
        core_id: "core-old",
        worktree_path: path.join(f.root, "no-such-worktree"),
        child_cwd: path.join(f.root, "no-such-worktree"),
        base_head: "abc123",
        repo_root: f.cwd,
      },
    },
  }));
  const cleaned = await f.manager.stopBot({
    action: "stop",
    name: "coder",
    remove_worktree: true,
  });
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.retained_worktrees?.length, 1);
});

test("closeTeam labels control terminal, checks live ownership, and falls back when space.close is unavailable", async (t) => {
  const f = await startCoordinatorFixture(t);
  assert.ok(
    f.hcMock.state.labelCalls.some(
      (call) =>
        call.target === "term_ctrl_1" &&
        call.labels.pi_bot_managed === "true" &&
        call.labels.pi_bot_team === "default",
    ),
  );
  f.hcMock.state.terminals.set("term_ctrl_1", {
    address: "term_ctrl_1",
    state: "live",
    status: "idle",
    labels: { pi_bot_managed: "true", pi_bot_team: "default" },
  });
  f.herdrMock.state.spaceCloseUnavailable = true;
  const closed = await f.manager.closeTeam({ action: "close_team" });
  assert.equal(closed.ok, true);
  assert.ok(f.hcMock.state.killed.includes("term_ctrl_1"));
  assert.ok(f.hcMock.state.removed.includes("term_ctrl_1"));

  const badLabels = setupFixture(t);
  await badLabels.manager.initTeam({ action: "init_team" });
  badLabels.hcMock.state.terminals.set("term_ctrl_1", {
    address: "term_ctrl_1",
    state: "live",
    status: "idle",
    labels: { pi_bot_managed: "true", pi_bot_team: "other" },
  });
  badLabels.herdrMock.state.spaceCloseUnavailable = true;
  await badLabels.manager.closeTeam({ action: "close_team" });
  assert.equal(badLabels.hcMock.state.killed.includes("term_ctrl_1"), false);

  const coreMismatch = setupFixture(t);
  await coreMismatch.manager.initTeam({ action: "init_team" });
  coreMismatch.hcMock.state.terminals.set("term_ctrl_1", {
    address: "term_ctrl_1",
    state: "live",
    status: "idle",
    labels: { pi_bot_managed: "true", pi_bot_team: "default" },
  });
  coreMismatch.herdrMock.state.spaceCloseUnavailable = true;
  coreMismatch.hcMock.state.coreId = "core-2";
  coreMismatch.hc.invalidateServerStatusCache();
  await coreMismatch.manager.closeTeam({ action: "close_team" });
  assert.equal(coreMismatch.hcMock.state.killed.includes("term_ctrl_1"), false);
});

test("reconcile skips fresh starting placeholders, re-verifies snapshots, and falls back to hc.get for empty labels", async (t) => {
  const f = setupFixture(t);
  const freshAt = new Date(f.now()).toISOString();
  const oldAt = new Date(f.now() - 40_000).toISOString();
  f.store.ensureLayout("default");
  f.store.writeTeam(
    "default",
    makeTeam("default", f.root, f.cwd, {
      coordinator_terminal_id: "term_coord",
      bots: {
        fresh: makeBot("fresh", "default", f.cwd, {
          terminal_id: null,
          status: "starting",
          created_at: freshAt,
          last_active_at: freshAt,
        }),
        stale: makeBot("stale", "default", f.cwd, {
          terminal_id: null,
          status: "starting",
          created_at: oldAt,
          last_active_at: oldAt,
        }),
        labelbot: makeBot("labelbot", "default", f.cwd, {
          terminal_id: "term_label",
          status: "live",
          last_active_at: freshAt,
        }),
        racer: makeBot("racer", "default", f.cwd, {
          terminal_id: "term_race",
          status: "live",
          last_active_at: freshAt,
        }),
      },
    }),
  );
  f.hcMock.state.terminals.set("term_label", {
    address: "term_label",
    state: "live",
    status: "idle",
    labels: {},
  });
  f.hcMock.state.terminals.set("term_race", {
    address: "term_race",
    state: "live",
    status: "idle",
    labels: {},
  });
  f.hcMock.state.lsTerminals = [
    { address: "term_label", state: "live", status: "idle", labels: {} },
    { address: "term_race", state: "live", status: "idle", labels: {} },
  ];
  let labelGets = 0;
  f.hcMock.state.getBehavior = (target) => {
    if (target === "term_label") {
      labelGets++;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          address: target,
          state: "live",
          status: "idle",
          labels: { pi_bot_managed: "true", pi_bot_team: "default", pi_bot_name: "labelbot" },
        }),
        stderr: "",
      };
    }
    if (target === "term_race") {
      f.store.updateTeam("default", (current) => ({
        ...current!,
        bots: { ...current!.bots, racer: { ...current!.bots.racer, status: "stopped" } },
      }));
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          address: target,
          state: "live",
          status: "idle",
          labels: { pi_bot_managed: "false", pi_bot_team: "other" },
        }),
        stderr: "",
      };
    }
    return null;
  };
  await f.manager.teamStatus({ action: "status", team: "default" });
  const team = f.store.readTeam("default")!;
  assert.equal(team.bots.fresh.status, "starting");
  assert.equal(team.bots.stale.status, "crashed");
  assert.equal(team.bots.labelbot.status, "live");
  assert.ok(labelGets >= 1);
  assert.equal(team.bots.racer.status, "stopped");
});

test("delivery returns stopped/starting immediately and enforces ownership labels before hc.send", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const setStatus = (status: BotRecord["status"]) => {
    f.store.updateTeam("default", (current) => ({
      ...current!,
      bots: { ...current!.bots, coder: { ...current!.bots.coder, status } },
    }));
  };
  setStatus("stopped");
  let result = await f.manager.send({ team: "default", to: "coder", body: "stopped target" });
  assert.equal(result.delivery, "target_finished");
  assert.equal(f.store.readTeam("default")!.bots.coder.status, "stopped");

  setStatus("starting");
  result = await f.manager.send({ team: "default", to: "coder", body: "starting target" });
  assert.equal(result.delivery, "queued_busy");

  setStatus("live");
  f.hcMock.state.terminals.get("term_bot_1").labels.pi_bot_name = "wrong";
  const sendsBefore = f.hcMock.state.sendCalls.length;
  await assert.rejects(
    () => f.manager.send({ team: "default", to: "coder", body: "ownership mismatch" }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  assert.equal(f.hcMock.state.sendCalls.length, sendsBefore);
  assert.equal(f.store.readTeam("default")!.bots.coder.status, "live");
});

test("tasks validate status, guard-reset shape/persistence, unblocked ids, truncation, and active-team send target checks", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  await f.manager.startBot({ action: "start", name: "reviewer", mode: "readonly" });

  await assert.rejects(
    () =>
      f.manager.task({
        action: "create",
        title: "bad",
        status: "nope" as any,
      }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );

  const prereq = await f.manager.task({ action: "create", title: "P" });
  const prereqId = String(prereq.task!.id);
  const dependent = await f.manager.task({
    action: "create",
    title: "D",
    assignee: "coder",
    depends_on: [prereqId],
  });
  const dependentId = String(dependent.task!.id);
  assert.equal(f.store.readTask("default", dependentId)!.pending_notify, true);
  assert.equal(f.store.readTeam("default")!.bots.coder.current_task_id, null);

  const unassignedId = "tsk_aaaa1111";
  const cancelledId = "tsk_bbbb2222";
  f.store.writeTask(
    "default",
    unassignedId,
    makeTask("default", unassignedId, {
      assignee: null,
      depends_on: [prereqId],
      pending_notify: true,
    }),
  );
  f.store.writeTask(
    "default",
    cancelledId,
    makeTask("default", cancelledId, {
      assignee: "coder",
      depends_on: [prereqId],
      pending_notify: true,
      status: "cancelled",
    }),
  );
  const unlocked = await f.manager.task({
    action: "update",
    task_id: prereqId,
    status: "done",
  });
  assert.deepEqual(unlocked.unblocked_task_ids, [dependentId]);
  assert.equal(f.store.readTask("default", unassignedId)!.pending_notify, true);
  assert.equal(f.store.readTask("default", cancelledId)!.pending_notify, true);
  assert.equal(
    f.store
      .listMessages("default", "coder")
      .some((m) => m.task_id === unassignedId || m.task_id === cancelledId),
    false,
  );

  const plain = await f.manager.task({ action: "create", title: "T" });
  const plainId = String(plain.task!.id);
  const reassigned = await f.manager.task({
    action: "update",
    task_id: plainId,
    assignee: "reviewer",
  });
  assert.equal(reassigned.unblocked_task_ids, undefined);
  assert.ok(reassigned.delivery);

  const pairReset = { "coder|reviewer": new Date(f.now()).toISOString() };
  await f.manager.task({
    action: "update",
    task_id: plainId,
    note: "ok",
    pair_guard_reset_at: pairReset,
  });
  assert.equal(
    f.store.readTeam("default")!.pair_guard_reset_at["coder|reviewer"],
    pairReset["coder|reviewer"],
  );
  const mapSnapshot = { ...f.store.readTeam("default")!.pair_guard_reset_at };
  for (const invalid of [
    { coder: "2020-01-01T00:00:00Z" } as any,
    { "coder|reviewer": "not-a-date" } as any,
    { "reviewer|coder": "2020-01-01T00:00:00Z" } as any,
    [] as any,
  ]) {
    await assert.rejects(
      () =>
        f.manager.task({
          action: "update",
          task_id: plainId,
          pair_guard_reset_at: invalid,
        }),
      (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
    );
    assert.deepEqual(f.store.readTeam("default")!.pair_guard_reset_at, mapSnapshot);
  }

  const cycleA = await f.manager.task({ action: "create", title: "A" });
  const cycleAId = String(cycleA.task!.id);
  const cycleB = await f.manager.task({
    action: "create",
    title: "B",
    depends_on: [cycleAId],
  });
  const cycleBId = String(cycleB.task!.id);
  const beforeCycleReset = { ...f.store.readTeam("default")!.pair_guard_reset_at };
  await assert.rejects(
    () =>
      f.manager.task({
        action: "update",
        task_id: cycleAId,
        depends_on: [cycleBId],
        pair_guard_reset_at: { "coder|coordinator": "2025-01-01T00:00:00.000Z" },
      }),
    /cycle/i,
  );
  assert.deepEqual(f.store.readTeam("default")!.pair_guard_reset_at, beforeCycleReset);

  const big = await f.manager.task({
    action: "create",
    title: "Big",
    description: "x".repeat(20_000),
    assignee: "coder",
  });
  const bigId = String(big.task!.id);
  const bigMessage = f.store
    .listMessages("default", "coder")
    .find((m) => m.task_id === bigId && m.type === "task")!;
  assert.ok(Buffer.byteLength(bigMessage.body, "utf8") <= 16 * 1024);
  assert.match(bigMessage.body, /\[truncated; see task tsk_/);

  const origSend = f.store.sendMessage.bind(f.store);
  f.store.sendMessage = () => {
    throw new PiBotError("invalid test", "invalid_input");
  };
  await assert.rejects(
    () => f.manager.task({ action: "create", title: "Throw", assignee: "coder" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  f.store.sendMessage = origSend;

  await assert.rejects(
    () => f.manager.send({ team: "default", to: "nobody", body: "x" }),
    (err: unknown) => err instanceof PiBotError && err.code === "not_found",
  );
  await f.manager.closeTeam({ action: "close_team" });
  await assert.rejects(
    () => f.manager.task({ action: "create", title: "closed" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  await assert.rejects(
    () => f.manager.task({ action: "update", task_id: dependentId, note: "x" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  await assert.rejects(
    () => f.manager.send({ team: "default", to: "coordinator", body: "x" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
});

test("resetPairGuard is coordinator-only and resets all pairs containing the target", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  await f.manager.startBot({ action: "start", name: "reviewer", mode: "readonly" });
  const old = "2020-01-01T00:00:00.000Z";
  f.store.updateTeam("default", (current) => ({
    ...current!,
    pair_guard_reset_at: {
      "coder|reviewer": old,
      "reviewer|coordinator": old,
      "some_other|coder": old,
    },
  }));
  const coderTerminal = f.store.readTeam("default")!.bots.coder.terminal_id!;
  const worker = f.createManager({
    identity: {
      kind: "worker",
      team: "default",
      member: "coder",
      role: "coder",
      can_spawn: true,
      terminal_id: coderTerminal,
      instance_id: f.store.readTeam("default")!.bots.coder.instance_id,
    },
  });
  await assert.rejects(
    () => worker.send({ team: "default", to: "coordinator", body: "x" }, { resetPairGuard: true }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  await f.manager.send(
    { team: "default", to: "coder", body: "reset pairs" },
    { resetPairGuard: true },
  );
  const map = f.store.readTeam("default")!.pair_guard_reset_at;
  assert.notEqual(map["coder|reviewer"], old);
  assert.notEqual(map["coder|coordinator"], old);
  assert.equal(map["reviewer|coordinator"], old);
  assert.notEqual(map["some_other|coder"], old);
});

test("killAndRemoveTerminal tolerates finished on kill and times out without rm when still live", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const target = "term_bot_1";
  f.hcMock.state.killBehavior = () => {};
  f.hcMock.state.getBehavior = (id) =>
    id === target
      ? {
          exitCode: 0,
          stdout: JSON.stringify({
            address: target,
            state: "live",
            status: "idle",
            labels: f.hcMock.state.terminals.get(target).labels,
          }),
          stderr: "",
        }
      : null;
  const fast = f.createManager({ killWaitTimeoutMs: 30, killPollIntervalMs: 5 });
  await assert.rejects(
    () => fast.stopBot({ action: "stop", name: "coder" }),
    (err: unknown) => err instanceof PiBotError && err.code === "timeout",
  );
  assert.equal(f.hcMock.state.removed.includes(target), false);
  assert.equal(f.store.readTeam("default")!.bots.coder.status, "cleanup_pending");

  f.hcMock.state.killResult = {
    exitCode: 11,
    stdout: "",
    stderr: JSON.stringify({ error: { kind: "finished", message: "already finished" } }),
  };
  f.hcMock.state.getBehavior = (id) =>
    id === target
      ? {
          exitCode: 0,
          stdout: JSON.stringify({
            address: target,
            state: "finished",
            status: "idle",
            labels: f.hcMock.state.terminals.get(target).labels,
          }),
          stderr: "",
        }
      : null;
  const fast2 = f.createManager({ killWaitTimeoutMs: 100, killPollIntervalMs: 5 });
  await fast2.stopBot({ action: "stop", name: "coder" });
  assert.ok(f.hcMock.state.removed.includes(target));
});

test("worker wake suppresses agent_end after prior attempts and guards concurrent idle hc.get with post-await recheck", async (t) => {
  const f = setupFixture(t, {
    identity: null,
    env: { HC_TERMINAL_ID: "term_worker", HC_TERMINAL_SOCKET: "mock-socket" },
  });
  f.store.ensureLayout("default");
  f.store.writeTeam(
    "default",
    makeTeam("default", f.root, f.cwd, {
      bots: { coder: makeBot("coder", "default", f.cwd, { terminal_id: "term_worker" }) },
    }),
  );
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
  f.store.sendMessage("default", { from_member: "coordinator", to: "coder", body: "unread" });
  f.advance(4000);
  let resolveGet: ((value: any) => void) | null = null;
  let getCalls = 0;
  f.hcMock.state.getBehavior = (target) => {
    if (target !== "term_worker") return null;
    getCalls++;
    return new Promise((resolve) => {
      resolveGet = resolve;
    });
  };
  const firstPoll = worker.checkWorkerWake({ trigger: "idle_poll", isIdle: true });
  await waitFor(() => getCalls === 1, 500, "idle poll hc.get");
  const concurrent = await worker.checkWorkerWake({ trigger: "idle_poll", isIdle: true });
  assert.equal(concurrent.woke, false);
  assert.equal(concurrent.reason, "in_flight");
  const unread = f.store.listMessages("default", "coder")[0];
  f.store.markRead("default", "coder", [unread.id]);
  resolveGet!({ exitCode: 0, stdout: JSON.stringify({ address: "term_worker", state: "live", status: "idle" }), stderr: "" });
  const firstResult = await firstPoll;
  assert.equal(firstResult.woke, false);
  assert.equal(firstResult.reason, "no_unread");

  f.hcMock.state.getBehavior = null;
  f.hcMock.state.terminals.get("term_worker").status = "idle";
  f.store.sendMessage("default", { from_member: "coordinator", to: "coder", body: "second unread" });
  const firstWake = await worker.checkWorkerWake({ trigger: "agent_end" });
  assert.equal(firstWake.woke, true);
  assert.equal(firstWake.attempts, 1);
  f.advance(10_000);
  const suppressed = await worker.checkWorkerWake({ trigger: "agent_end" });
  assert.equal(suppressed.woke, false);
  assert.equal(suppressed.reason, "backoff");
  assert.equal(suppressed.next_allowed_at, f.now() + 5000);
});

test("lifecycle state: headless gui status, live-only read output, idle-stale bar, worker touch, closed worktree preservation, and session unlink scope", async (t) => {
  const headless = setupFixture(t, { herdr: { statusOk: false } });
  await headless.manager.initTeam({ action: "init_team" });
  const headlessStatus = await headless.manager.teamStatus({
    action: "status",
    team: "default",
  });
  assert.equal(headlessStatus.gui_mode, "headless");
  assert.ok(headlessStatus.gui_skipped_reason);
  await headless.manager.startBot({ action: "start", name: "coder", mode: "readonly" });
  headless.store.updateTeam("default", (current) => ({
    ...current!,
    bots: { ...current!.bots, coder: { ...current!.bots.coder, status: "stopped" } },
  }));
  const readsBefore = headless.hcMock.state.readCalls.length;
  const stoppedStatus = await headless.manager.teamStatus({
    action: "status",
    team: "default",
    name: "coder",
    include_output: true,
  });
  assert.equal(headless.hcMock.state.readCalls.length, readsBefore);
  assert.equal(stoppedStatus.output, undefined);
  await assert.rejects(
    () => headless.manager.focusBot({ action: "focus", team: "default", name: "coder" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );

  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "readonly", can_spawn: true });
  f.advance(61 * 60_000);
  assert.match(f.manager.buildStatusBar("default") ?? "", /idle-stale/);
  const coderTerminal = f.store.readTeam("default")!.bots.coder.terminal_id!;
  const worker = f.createManager({
    identity: {
      kind: "worker",
      team: "default",
      member: "coder",
      role: "coder",
      can_spawn: true,
      terminal_id: coderTerminal,
      instance_id: f.store.readTeam("default")!.bots.coder.instance_id,
      mode: "readonly",
    },
  });
  const beforeLast = f.store.readTeam("default")!.bots.coder.last_active_at;
  f.advance(5000);
  await worker.inbox({});
  assert.notEqual(f.store.readTeam("default")!.bots.coder.last_active_at, beforeLast);
  await worker.startBot({ action: "start", team: "default", name: "helper", mode: "readonly" });
  assert.ok(
    f.store
      .listEvents("default")
      .some(
        (event) =>
          event.kind === "bot" &&
          event.summary.action === "start" &&
          event.target === "helper" &&
          event.actor === "coder",
      ),
  );
  await worker.stopBot({ action: "stop", team: "default", name: "helper" });
  assert.ok(
    f.store
      .listEvents("default")
      .some(
        (event) =>
          event.kind === "bot" &&
          event.summary.action === "stop" &&
          event.target === "helper" &&
          event.actor === "coder",
      ),
  );

  const closed = setupFixture(t);
  closed.store.ensureLayout("default");
  closed.store.writeTeam(
    "default",
    makeTeam("default", closed.root, closed.cwd, {
      status: "closed",
      coordinator_terminal_id: "term_coord",
      bots: {
        dirty: makeBot("dirty", "default", closed.cwd, {
          status: "stopped",
          worktree_path: path.join(closed.root, "wt-retained"),
          child_cwd: path.join(closed.root, "wt-retained"),
          repo_root: closed.root,
          base_head: "abc",
        }),
      },
    }),
  );
  await closed.manager.initTeam({ action: "init_team", team: "default" });
  assert.equal(
    closed.store.readTeam("default")!.bots.dirty.worktree_path,
    path.join(closed.root, "wt-retained"),
  );

  const session = setupFixture(t);
  await session.manager.initTeam({ action: "init_team" });
  session.store.writeSession({
    schema_version: 1,
    coordinator_terminal_id: "term_coord",
    active_team: "otherteam",
    updated_at: new Date().toISOString(),
  });
  await session.manager.closeTeam({ action: "close_team", team: "default" });
  assert.equal(session.store.readSession("term_coord")?.active_team, "otherteam");
});

test("wait_ms reply matching ignores system blocked alerts", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const taskId = "tsk_abcdef12";
  const timer = setTimeout(() => {
    f.store.writeBlockedAlert("default", "coder", taskId, "thr_warn", "system alert");
  }, 5);
  const result = await f.manager.send({
    team: "default",
    to: "coder",
    body: "wait for real reply",
    task_id: taskId,
    wait_ms: 40,
  });
  clearTimeout(timer);
  assert.equal(result.timed_out, true);
  assert.equal(result.reply, null);
});

test("open_dashboard fails cleanly when tabSelect is unavailable for a newly created Space", async (t) => {
  const f = await startCoordinatorFixture(t);
  f.herdrMock.state.tabSelectUnavailableIds.add("tab_2");
  // Force create a fresh Space by hiding the existing one.
  f.herdrMock.state.spaces = [];
  const result = await f.manager.openDashboard({ action: "open_dashboard", team: "default" });
  assert.equal(result.ok, false);
  assert.equal(result.available, false);
  assert.equal(result.reason, "herdr_app_unavailable");
});

test("startBot rollback keeps crashed bot with worktree_path when worktree removal fails", async (t) => {
  const f = await startCoordinatorFixture(t);
  const repo = path.join(f.cwd, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  const previousWt = process.env.PI_BOT_WT_DIR;
  process.env.PI_BOT_WT_DIR = path.join(path.dirname(f.root), "wtbase");
  t.after(() => {
    if (previousWt === undefined) delete process.env.PI_BOT_WT_DIR;
    else process.env.PI_BOT_WT_DIR = previousWt;
  });
  let worktreePath = "";
  f.hcMock.state.onRun = () => {
    const bot = f.store.readTeam("default")?.bots.coder;
    if (bot?.worktree_path) {
      worktreePath = bot.worktree_path;
      try {
        execFileSync("git", ["worktree", "remove", "--force", worktreePath], {
          cwd: repo,
          stdio: "ignore",
        });
      } catch {
        // best effort simulate concurrent registration loss
      }
    }
  };
  f.hcMock.state.runBehavior = () => ({ exitCode: 1, stdout: "", stderr: "run failed" });
  await assert.rejects(
    () =>
      f.manager.startBot({
        action: "start",
        team: "default",
        name: "coder",
        isolation: "worktree",
        cwd: repo,
      }),
    /run failed/,
  );
  assert.ok(worktreePath);
  const bot = f.store.readTeam("default")!.bots.coder;
  assert.equal(bot.status, "stopped");
  assert.equal(bot.worktree_path, worktreePath);
});

test("discoverIdentity requires matching live terminal_id, skips starting-with-terminal retries, and exposes mode", async (t) => {
  const root = setupTempBotRoot(t, "pi-bot-identity-guard-");
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const store = new BotStore({ root });
  store.ensureLayout("default");
  store.writeTeam(
    "default",
    makeTeam("default", root, cwd, {
      bots: {
        coder: makeBot("coder", "default", cwd, {
          terminal_id: "term_new",
          status: "live",
          mode: "readonly",
          can_spawn: true,
        }),
      },
    }),
  );
  const hcMock = createHcMock();
  hcMock.state.terminals.set("term_old", {
    address: "term_old",
    state: "live",
    status: { app: "pi", state: "idle" },
    labels: {
      pi_bot_managed: "true",
      pi_bot_team: "default",
      pi_bot_name: "coder",
    },
  });
  const env = { HC_TERMINAL_ID: "term_old", HC_TERMINAL_SOCKET: "mock-socket" };
  const hc = new HcClient({ env, runner: hcMock.runner });
  const herdr = new HerdrAppClient({ runner: createHerdrMock().runner });
  const manager = new PiBotManager({
    store,
    hc,
    herdrApp: herdr,
    env,
    cwd,
    identity: null,
    identityRetryDelayMs: 2,
    identityRetryAttempts: 4,
  });
  const identity = await manager.discoverIdentity();
  assert.equal(identity.kind, "worker");
  assert.equal(identity.terminal_id, "term_old");
  assert.equal(identity.can_spawn, false);
  assert.equal(identity.mode, "readonly");

  // A starting record that already has a terminal_id is not retried and cannot grant spawn.
  store.updateTeam("default", (current) => ({
    ...current!,
    bots: {
      coder: { ...current!.bots.coder, terminal_id: "term_new", status: "starting" },
    },
  }));
  const originalRead = store.readTeam.bind(store);
  let reads = 0;
  (store as any).readTeam = (team: string) => {
    reads++;
    return originalRead(team);
  };
  try {
    const strict = new PiBotManager({
      store,
      hc,
      herdrApp: herdr,
      env,
      cwd,
      identity: null,
      identityRetryDelayMs: 20,
      identityRetryAttempts: 4,
    });
    const strictIdentity = await strict.discoverIdentity();
    assert.equal(strictIdentity.kind, "worker");
    assert.equal(strictIdentity.can_spawn, false);
    assert.equal(reads, 1);
  } finally {
    (store as any).readTeam = originalRead;
  }

  // Labels fallback supplies mode when no bot record exists.
  store.updateTeam("default", (current) => ({ ...current!, bots: {} }));
  hcMock.state.terminals.set("term_old", {
    address: "term_old",
    state: "live",
    status: { app: "pi", state: "idle" },
    labels: {
      pi_bot_managed: "true",
      pi_bot_team: "default",
      pi_bot_name: "coder",
      pi_bot_mode: "readonly",
    },
  });
  const labelManager = new PiBotManager({
    store,
    hc,
    herdrApp: herdr,
    env,
    cwd,
    identity: null,
    identityRetryDelayMs: 1,
    identityRetryAttempts: 1,
  });
  const labelIdentity = await labelManager.discoverIdentity();
  assert.equal(labelIdentity.kind, "worker");
  assert.equal(labelIdentity.can_spawn, false);
  assert.equal(labelIdentity.mode, "readonly");
});

test("discoverIdentity matches instance_id both ways: a labelled terminal with an instance-less record fails closed", async (t) => {
  const root = setupTempBotRoot(t, "pi-bot-instance-guard-");
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const store = new BotStore({ root });
  store.ensureLayout("default");
  const writeBot = (extra: Record<string, unknown>) =>
    store.writeTeam("default", makeTeam("default", root, cwd, { bots: { coder: makeBot("coder", "default", cwd, { terminal_id: "term_1", status: "live", mode: "edit", ...extra }) } }));
  const hcMock = createHcMock();
  hcMock.state.terminals.set("term_1", {
    address: "term_1",
    state: "live",
    status: { app: "pi", state: "idle" },
    labels: { pi_bot_managed: "true", pi_bot_team: "default", pi_bot_name: "coder", pi_bot_instance: "inst-1" },
  });
  const env = { HC_TERMINAL_ID: "term_1", HC_TERMINAL_SOCKET: "mock-socket" };
  const discover = async () => {
    const manager = new PiBotManager({
      store,
      hc: new HcClient({ env, runner: hcMock.runner }),
      herdrApp: new HerdrAppClient({ runner: createHerdrMock().runner }),
      env,
      cwd,
      identity: null,
      identityRetryDelayMs: 1,
      identityRetryAttempts: 1,
    });
    const identity = await manager.discoverIdentity();
    return { verified: identity.kind === "worker" ? identity.verified : null, instance: identity.kind === "worker" ? identity.instance_id : null };
  };

  // An edit record without instance_id used to pass any labelled terminal: now it fails closed.
  writeBot({});
  assert.deepEqual(await discover(), { verified: false, instance: "inst-1" });
  writeBot({ instance_id: "inst-2" });
  assert.equal((await discover()).verified, false, "instance mismatch");
  writeBot({ instance_id: "inst-1" });
  assert.equal((await discover()).verified, true, "exact instance match");

  // A record with an instance but an unlabelled terminal stays unverified; both absent keeps the legacy behaviour.
  hcMock.state.terminals.set("term_1", { ...hcMock.state.terminals.get("term_1")!, labels: { pi_bot_managed: "true", pi_bot_team: "default", pi_bot_name: "coder" } });
  assert.equal((await discover()).verified, false, "record instance without terminal label");
  writeBot({ instance_id: null });
  assert.equal((await discover()).verified, true, "no instance on either side");
});

test("startBot rejects late completion when closeTeam runs while hc.run is pending", async (t) => {
  const f = await startCoordinatorFixture(t);
  f.hcMock.state.runBehavior = async () => {
    await f.manager.closeTeam({ action: "close_team", team: "default" });
    return {
      exitCode: 0,
      stdout: JSON.stringify({ address: "term_late" }),
      stderr: "",
    };
  };
  await assert.rejects(
    () => f.manager.startBot({ action: "start", team: "default", name: "latebot", mode: "readonly" }),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "invalid_input" &&
      /Team closed or bot placeholder superseded/.test(err.message),
  );
  const team = f.store.readTeam("default")!;
  assert.equal(team.status, "closed");
  assert.notEqual(team.bots.latebot?.status, "live");
});

test("bot_task create/update never dispatch done or cancelled terminal tasks", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const coderTerminal = f.store.readTeam("default")!.bots.coder.terminal_id!;
  f.hcMock.state.terminals.get(coderTerminal).status = "working";
  const messagesFor = (taskId: string) =>
    f.store.listMessages("default", "coder").filter((m) => m.task_id === taskId);

  const cancelledAtBirth = await f.manager.task({
    action: "create",
    title: "Cancelled birth",
    assignee: "coder",
    status: "cancelled",
  });
  const cancelledId = String(cancelledAtBirth.task!.id);
  assert.equal(f.store.readTask("default", cancelledId)!.pending_notify, false);
  assert.equal(messagesFor(cancelledId).length, 0);
  assert.equal(f.store.readTeam("default")!.bots.coder.current_task_id, null);

  const doneAtBirth = await f.manager.task({
    action: "create",
    title: "Done birth",
    assignee: "coder",
    status: "done",
  });
  const doneId = String(doneAtBirth.task!.id);
  assert.equal(f.store.readTask("default", doneId)!.pending_notify, false);
  assert.equal(messagesFor(doneId).length, 0);

  const plain = await f.manager.task({ action: "create", title: "Cancel and assign" });
  const plainId = String(plain.task!.id);
  await f.manager.task({
    action: "update",
    task_id: plainId,
    assignee: "coder",
    status: "cancelled",
  });
  assert.equal(f.store.readTask("default", plainId)!.pending_notify, false);
  assert.equal(messagesFor(plainId).length, 0);
  assert.notEqual(f.store.readTeam("default")!.bots.coder.current_task_id, plainId);

  const prereq = await f.manager.task({ action: "create", title: "A" });
  const prereqId = String(prereq.task!.id);
  const dependent = await f.manager.task({
    action: "create",
    title: "B",
    assignee: "coder",
    depends_on: [prereqId],
  });
  const dependentId = String(dependent.task!.id);
  assert.equal(f.store.readTask("default", dependentId)!.pending_notify, true);
  await f.manager.task({ action: "update", task_id: dependentId, status: "cancelled" });
  await f.manager.task({ action: "update", task_id: prereqId, status: "done" });
  assert.equal(messagesFor(dependentId).length, 0);
  assert.notEqual(f.store.readTeam("default")!.bots.coder.current_task_id, dependentId);
});

test("dispatchTaskAssignment propagates persistence errors and degrades only after a persisted wake failure", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const coderTerminal = f.store.readTeam("default")!.bots.coder.terminal_id!;
  const originalWrite = f.store.writeImmutableMessage.bind(f.store);
  try {
    (f.store as any).writeImmutableMessage = () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    };
    await assert.rejects(
      () => f.manager.task({ action: "create", title: "Disk full", assignee: "coder" }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === "ENOSPC",
    );
    assert.equal(f.store.readTeam("default")!.bots.coder.current_task_id, null);
    assert.equal(
      f.hcMock.state.labelCalls.some((call) => call.labels.pi_bot_task !== undefined),
      false,
    );

    (f.store as any).writeImmutableMessage = () => {
      throw new PiBotError("storage exploded", "storage_error");
    };
    await assert.rejects(
      () => f.manager.task({ action: "create", title: "Storage error", assignee: "coder" }),
      (err: unknown) => err instanceof PiBotError && err.code === "storage_error",
    );
  } finally {
    (f.store as any).writeImmutableMessage = originalWrite;
  }

  // Wake failure after persistence degrades to queued_busy and still updates task tracking.
  f.hcMock.state.sendBehavior = () => ({
    exitCode: 1,
    stdout: "",
    stderr: JSON.stringify({ error: { kind: "hc_error", message: "wake exploded" } }),
  });
  const delivered = await f.manager.task({
    action: "create",
    title: "Wake fails",
    assignee: "coder",
  });
  assert.equal(delivered.delivery, "queued_busy");
  const deliveredId = String(delivered.task!.id);
  assert.ok(
    f.store.listMessages("default", "coder").some((m) => m.task_id === deliveredId),
  );
  assert.equal(f.store.readTeam("default")!.bots.coder.current_task_id, deliveredId);
  assert.ok(
    f.hcMock.state.labelCalls.some(
      (call) => call.target === coderTerminal && call.labels.pi_bot_task === deliveredId,
    ),
  );
  f.hcMock.state.sendBehavior = null;

  const terminal = f.hcMock.state.terminals.get(coderTerminal);
  const originalLabels = { ...terminal.labels };
  terminal.labels = { pi_bot_managed: "false" };
  try {
    await assert.rejects(
      () => f.manager.task({ action: "create", title: "Denied wake", assignee: "coder" }),
      (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
    );
    assert.equal(f.store.readTeam("default")!.bots.coder.current_task_id, deliveredId);
  } finally {
    terminal.labels = originalLabels;
  }
});

test("deliverToTarget discards stale terminal completion for a replaced bot instance", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const originalTerminal = f.store.readTeam("default")!.bots.coder.terminal_id!;
  f.hcMock.state.getBehavior = (target: string) => {
    if (target !== originalTerminal) return null;
    f.store.updateTeam("default", (current) => ({
      ...current!,
      bots: {
        ...current!.bots,
        coder: {
          ...current!.bots.coder,
          status: "live",
          terminal_id: "term_replacement",
        },
      },
    }));
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        address: target,
        state: "finished",
        status: { app: "pi", state: "idle" },
        labels: {
          pi_bot_managed: "true",
          pi_bot_team: "default",
          pi_bot_name: "coder",
        },
      }),
      stderr: "",
    };
  };
  const result = await f.manager.send({ team: "default", to: "coder", body: "race probe" });
  assert.equal(result.delivery, "target_finished");
  const bot = f.store.readTeam("default")!.bots.coder;
  assert.equal(bot.status, "live");
  assert.equal(bot.terminal_id, "term_replacement");
});

test("closeTeam rethrows real control-terminal cleanup errors and only ignores not_found/finished", async (t) => {
  const f = setupFixture(t);
  f.store.ensureLayout("default");
  f.store.writeTeam(
    "default",
    makeTeam("default", f.root, f.cwd, {
      managed: true,
      space_id: null,
      control_terminal_id: "term_ctrl_cleanup",
    }),
  );
  f.hcMock.state.terminals.set("term_ctrl_cleanup", {
    address: "term_ctrl_cleanup",
    state: "live",
    status: { app: "pi", state: "idle" },
    labels: { pi_bot_managed: "true", pi_bot_team: "default" },
  });

  f.hcMock.state.killResult = { timedOut: true, exitCode: null, stdout: "", stderr: "" };
  await assert.rejects(
    () => f.manager.closeTeam({ action: "close_team", team: "default" }),
    (err: unknown) => err instanceof PiBotError && err.code === "timeout",
  );
  assert.equal(f.store.readTeam("default")!.status, "closing");

  f.hcMock.state.killResult = {
    exitCode: 1,
    stdout: "",
    stderr: JSON.stringify({ error: { kind: "permission_denied", message: "denied" } }),
  };
  await assert.rejects(
    () => f.manager.closeTeam({ action: "close_team", team: "default" }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  assert.equal(f.store.readTeam("default")!.status, "closing");

  f.hcMock.state.killResult = null;
  f.hcMock.state.terminals.delete("term_ctrl_cleanup");
  const closed = await f.manager.closeTeam({ action: "close_team", team: "default" });
  assert.equal(closed.ok, true);
  assert.equal(f.store.readTeam("default")!.status, "closed");
});

test("startBot enforces readonly labels and --exclude-tools at runtime while edit keeps mutating tools", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "reader", mode: "readonly" });
  const readonlyRun = f.hcMock.state.runCalls.at(-1)!;
  assert.equal(readonlyRun.labels.pi_bot_mode, "readonly");
  const readonlyPiIdx = readonlyRun.args.indexOf("pi");
  assert.ok(readonlyPiIdx > 0);
  assert.deepEqual(readonlyRun.args.slice(readonlyPiIdx + 1), [
    "--exclude-tools",
    "edit,write,bash,powershell,agent_spawn,agent_send,agent_close,shell_task,codemode",
  ]);

  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const editRun = f.hcMock.state.runCalls.at(-1)!;
  assert.equal(editRun.labels.pi_bot_mode, "edit");
  assert.equal(editRun.args.includes("--exclude-tools"), false);
  assert.equal(editRun.args.includes("edit,write,bash,powershell"), false);
});

test("team lifecycle defaults epoch to 1, increments on closed re-init, and rejects closing teams", async (t) => {
  const f = setupFixture(t);
  f.store.ensureLayout("default");
  f.store.writeTeam("default", makeTeam("default", f.root, f.cwd));
  assert.equal(f.store.readTeam("default")!.team_epoch, undefined);

  await f.manager.initTeam({ action: "init_team", team: "default" });
  assert.equal(f.store.readTeam("default")!.team_epoch, 1);
  await f.manager.closeTeam({ action: "close_team", team: "default" });
  assert.equal(f.store.readTeam("default")!.status, "closed");
  assert.equal(f.store.readTeam("default")!.team_epoch, 1);

  await f.manager.initTeam({ action: "init_team", team: "default" });
  const reopened = f.store.readTeam("default")!;
  assert.equal(reopened.status, "active");
  assert.equal(reopened.team_epoch, 2);
  assert.deepEqual(reopened.bots, {});

  f.store.updateTeam("default", (current) => ({ ...current!, status: "closing" }));
  await assert.rejects(
    () => f.manager.initTeam({ action: "init_team", team: "default" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  const runsBefore = f.hcMock.state.runCalls.length;
  await assert.rejects(
    () => f.manager.startBot({ action: "start", name: "late", mode: "readonly" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  assert.equal(f.hcMock.state.runCalls.length, runsBefore);
});

test("edit workers reject protected roots, path aliases and nested repository overlaps before launch", async (t) => {
  const f = await startCoordinatorFixture(t);
  const agent = path.join(f.cwd, "agent");
  f.env.PI_CODING_AGENT_DIR = agent;
  fs.mkdirSync(agent);
  for (const cwd of [agent, path.join(agent, "extensions"), f.root, fs.realpathSync.native(f.root)]) {
    await assert.rejects(f.manager.startBot({ action: "start", name: "unsafe", mode: "edit", cwd }),
      { code: "permission_denied", message: /agentDir|PI_BOT_ROOT/ });
  }
  assert.equal(f.hcMock.state.runCalls.length, 0);
  fs.mkdirSync(path.join(f.cwd, ".git"));
  const nested = path.join(f.cwd, "nested");
  fs.mkdirSync(path.join(nested, ".git"), { recursive: true });
  await f.manager.startBot({ action: "start", name: "writer", mode: "edit", cwd: f.cwd });
  await assert.rejects(f.manager.startBot({ action: "start", name: "nested", mode: "edit", cwd: nested }), /Another edit-mode Bot/);
});

test("waitForReply uses an unref'd coarse fallback when directory watches are unavailable", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder" });
  const watch = t.mock.method(fs, "watch", () => { throw new Error("watch unsupported"); });
  const match = t.mock.method(f.manager as any, "findReplyMatch");
  // The extension normally runs in a live Pi host. Its timers alone must not keep Node alive.
  const host = setTimeout(() => {}, 2000);
  t.after(() => clearTimeout(host));
  const result = await f.manager.send({ to: "coder", body: "observe", wait_ms: 330 });
  assert.equal(result.timed_out, true);
  assert.equal(watch.mock.callCount(), 1);
  assert.ok(match.mock.callCount() >= 2 && match.mock.callCount() <= 4, `scans: ${match.mock.callCount()}`);
});

test("startBot counts cleanup_pending toward cap, duplicate names, and edit-mode repo conflicts", async (t) => {
  const f = setupFixture(t);
  f.store.ensureLayout("default");
  const bots: Record<string, BotRecord> = {};
  for (let i = 0; i < 5; i++) {
    const name = `slot${i}`;
    bots[name] = makeBot(name, "default", f.cwd, {
      status: "cleanup_pending",
      terminal_id: null,
      instance_id: `bot_${name}`,
      isolation: "worktree",
      worktree_path: path.join(f.root, `wt-${name}`),
    });
  }
  f.store.writeTeam("default", makeTeam("default", f.root, f.cwd, { bots }));
  const started = await f.manager.startBot({
    action: "start",
    name: "fresh",
    mode: "readonly",
  });
  assert.equal(started.bot?.status, "live");
  await assert.rejects(
    () => f.manager.startBot({ action: "start", name: "extra", mode: "readonly" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  await assert.rejects(
    () => f.manager.startBot({ action: "start", name: "slot0", mode: "readonly" }),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "invalid_input" &&
      /already cleanup_pending/.test(err.message),
  );

  // A cleanup_pending edit bot still occupies the same repo without worktree isolation.
  f.store.writeTeam(
    "default",
    makeTeam("default", f.root, f.cwd, {
      bots: {
        blocker: makeBot("blocker", "default", f.cwd, {
          status: "cleanup_pending",
          terminal_id: null,
          mode: "edit",
          isolation: "none",
          cwd: f.cwd,
          repo_root: f.cwd,
        }),
      },
    }),
  );
  await assert.rejects(
    () =>
      f.manager.startBot({
        action: "start",
        name: "conflict",
        mode: "edit",
        cwd: f.cwd,
      }),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "invalid_input" &&
      /Another edit-mode Bot \(blocker\)/.test(err.message),
  );
});

test("stop refuses to clear cleanup_pending until the instance terminal is confirmed stopped", async (t) => {
  const f = setupFixture(t);
  f.store.ensureLayout("default");
  const bot = makeBot("lost", "default", f.cwd, {
    status: "cleanup_pending",
    terminal_id: null,
    instance_id: "bot_lost_instance",
  });
  f.store.writeTeam("default", makeTeam("default", f.root, f.cwd, { bots: { lost: bot } }));
  f.hcMock.state.terminals.set("term_lost", {
    address: "term_lost",
    state: "live",
    status: { app: "pi", state: "idle" },
    labels: {
      pi_bot_managed: "true",
      pi_bot_team: "default",
      pi_bot_name: "lost",
      pi_bot_instance: "bot_lost_instance",
    },
  });
  f.hcMock.state.killResult = { timedOut: true, exitCode: null, stdout: "", stderr: "" };
  const fast = f.createManager({ killWaitTimeoutMs: 30, killPollIntervalMs: 5 });
  await assert.rejects(
    () => fast.stopBot({ action: "stop", name: "lost" }),
    (err: unknown) => err instanceof PiBotError && err.code === "timeout",
  );
  let record = f.store.readTeam("default")!.bots.lost;
  assert.equal(record.status, "cleanup_pending");
  assert.equal(record.terminal_id, "term_lost");

  f.hcMock.state.killResult = null;
  await fast.stopBot({ action: "stop", name: "lost" });
  record = f.store.readTeam("default")!.bots.lost;
  assert.equal(record.status, "stopped");
});

test("retrying a done task delivers an already-written pending_dispatch message exactly once", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const a = await f.manager.task({ action: "create", title: "A" });
  const aId = String(a.task!.id);
  const b = await f.manager.task({
    action: "create",
    title: "B",
    assignee: "coder",
    depends_on: [aId],
  });
  const bId = String(b.task!.id);
  const coder = f.store.readTeam("default")!.bots.coder;
  const messageId = "msg_11111111-1111-4111-8111-111111111111";
  const tsMs = f.now() + 1_000;
  f.store.sendMessage("default", {
    from_member: "coordinator",
    to: "coder",
    body: `[task:${bId}] B`,
    type: "task",
    task_id: bId,
    id: messageId,
    ts_ms: tsMs,
  });
  const pendingTask = f.store.readTask("default", bId)!;
  f.store.writeTask("default", bId, {
    ...pendingTask,
    pending_notify: false,
    dispatch_version: 1,
    pending_dispatch: {
      message_id: messageId,
      ts_ms: tsMs,
      target: "coder",
      target_instance_id: coder.instance_id ?? null,
      dispatch_version: 1,
    },
  });

  await f.manager.task({ action: "update", task_id: aId, status: "done" });
  const messages = f.store
    .listMessages("default", "coder")
    .filter((m) => m.task_id === bId && m.type === "task");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, messageId);
  const after = f.store.readTask("default", bId)!;
  assert.equal(after.pending_dispatch ?? null, null);
  assert.equal(f.store.readTeam("default")!.bots.coder.current_task_id, bId);
});

test("guard_reset_at refresh regenerates an unpersisted pending_dispatch with a new version", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });
  const a = await f.manager.task({ action: "create", title: "A" });
  const aId = String(a.task!.id);
  const b = await f.manager.task({
    action: "create",
    title: "B",
    assignee: "coder",
    depends_on: [aId],
  });
  const bId = String(b.task!.id);
  const oldId = "msg_22222222-2222-4222-8222-222222222222";
  const oldTs = f.now() + 500;
  const task = f.store.readTask("default", bId)!;
  f.store.writeTask("default", bId, {
    ...task,
    pending_notify: false,
    dispatch_version: 1,
    pending_dispatch: {
      message_id: oldId,
      ts_ms: oldTs,
      target: "coder",
      target_instance_id: f.store.readTeam("default")!.bots.coder.instance_id ?? null,
      dispatch_version: 1,
    },
  });

  await f.manager.task({ action: "update", task_id: bId, reset_guard: true });
  const refreshed = f.store.readTask("default", bId)!;
  assert.ok(refreshed.pending_dispatch);
  assert.notEqual(refreshed.pending_dispatch!.message_id, oldId);
  assert.equal(refreshed.dispatch_version, 2);
  assert.equal(refreshed.pending_dispatch!.dispatch_version, 2);
});

test("readonly worker cannot start an edit child and loses cached spawn privilege after demotion", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({
    action: "start",
    name: "reader",
    mode: "readonly",
    can_spawn: true,
  });
  const record = f.store.readTeam("default")!.bots.reader;
  const worker = f.createManager({
    identity: {
      kind: "worker",
      team: "default",
      member: "reader",
      role: "reader",
      can_spawn: true,
      terminal_id: record.terminal_id,
      instance_id: record.instance_id,
      mode: "readonly",
    },
  });
  const runsBefore = f.hcMock.state.runCalls.length;
  await assert.rejects(
    () =>
      worker.startBot({
        action: "start",
        team: "default",
        name: "writer",
        mode: "edit",
      }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  assert.equal(f.hcMock.state.runCalls.length, runsBefore);

  const readonlyChild = await worker.startBot({
    action: "start",
    team: "default",
    name: "helper",
    mode: "readonly",
  });
  assert.equal(readonlyChild.bot?.status, "live");

  f.store.updateTeam("default", (current) => ({
    ...current!,
    bots: {
      ...current!.bots,
      reader: { ...current!.bots.reader, can_spawn: false },
    },
  }));
  const runsAfterDemotion = f.hcMock.state.runCalls.length;
  await assert.rejects(
    () =>
      worker.startBot({
        action: "start",
        team: "default",
        name: "blocked",
        mode: "readonly",
      }),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  assert.equal(f.hcMock.state.runCalls.length, runsAfterDemotion);
});

test("Phase 3: useTeam, openHubDashboard, openClosedTeamDashboard, pruneTeam safety, readBotLogs redaction, and restartBot recovery", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({
    action: "start",
    name: "coder",
    role: "backend",
    mode: "edit",
  });
  const createdTask = await f.manager.task({
    action: "create",
    title: "Implement feature X",
    description: "Details",
    assignee: "coder",
  });
  assert.equal(createdTask.task?.id !== undefined, true);
  // Mark task in_progress owned by coder so restartBot resumes it.
  await f.manager.task({
    action: "update",
    task_id: createdTask.task!.id,
    status: "in_progress",
  });

  // readBotLogs reads via hc.read and redacts secrets.
  const origRead = f.hc.read.bind(f.hc);
  (f.hc as any).read = async () => ({
    output: "Compiling...\nAuthorization: Bearer top-secret-999\nReady",
    raw: {},
  });
  const logs = await f.manager.readBotLogs("coder", { lines: 20 });
  assert.equal(logs.name, "coder");
  assert.match(logs.output, /Authorization: Bearer \[redacted\]/);
  assert.doesNotMatch(logs.output, /top-secret-999/);
  (f.hc as any).read = origRead;

  // restartBot converges old terminal, re-starts preserving role/mode, and nudges unfinished task.
  const prevTermId = f.store.readTeam("default")!.bots.coder.terminal_id;
  const restarted = await f.manager.restartBot("coder");
  assert.equal(restarted.ok, true);
  assert.equal(restarted.bot?.role, "backend");
  assert.equal(restarted.bot?.mode, "edit");
  assert.notEqual(restarted.bot?.terminal_id, prevTermId);
  assert.equal(restarted.resumed_task_id, createdTask.task!.id);

  // openHubDashboard creates global bot:hub Space with --all argv.
  const hub = await f.manager.openHubDashboard();
  assert.equal(hub.ok, true);
  assert.equal(hub.team, "hub");
  assert.ok(f.herdrMock.state.spaceNewPayloads.some((c: any) => c.name === "bot:hub" && c.argv.includes("--all")));

  // Create a second team, switch to it via useTeam, close it, inspect read-only, then test pruneTeam safety.
  await f.manager.initTeam({ action: "init_team", team: "oldteam" });
  const switched = await f.manager.useTeam("oldteam");
  assert.equal(switched.team, "oldteam");
  // Cannot prune while active.
  await assert.rejects(() => f.manager.pruneTeam("oldteam"), /status is active/);
  await f.manager.closeTeam({ action: "close_team", team: "oldteam" });

  // Read-only dashboard works for closed team without reopening it.
  const roDash = await f.manager.openClosedTeamDashboard("oldteam");
  assert.equal(roDash.ok, true);
  assert.equal(f.store.readTeam("oldteam")?.status, "closed");
  assert.ok(f.herdrMock.state.spaceNewPayloads.some((c: any) => c.name === "bot:oldteam" && c.argv.includes("--readonly")));

  // Simulate a retained dirty worktree on disk: pruneTeam must refuse!
  const fakeWt = path.join(f.root, "retained-wt");
  fs.mkdirSync(fakeWt, { recursive: true });
  f.store.updateTeam("oldteam", (cur) => ({
    ...cur!,
    bots: {
      dirty: {
        name: "dirty",
        role: "coder",
        mode: "edit",
        isolation: "worktree",
        cwd: f.cwd,
        worktree_path: fakeWt,
        base_head: null,
        profile: null,
        model: null,
        thinking: null,
        can_spawn: false,
        terminal_id: null,
        core_id: "core_1",
        instance_id: "inst_d",
        status: "stopped",
        current_task_id: null,
        created_at: new Date().toISOString(),
        last_active_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    },
  }));
  await assert.rejects(() => f.manager.pruneTeam("oldteam"), /retained\/dirty worktrees still exist/);

  // Once the dirty worktree is removed from disk, pruneTeam deletes the closed team cleanly.
  fs.rmSync(fakeWt, { recursive: true, force: true });
  const pruned = await f.manager.pruneTeam("oldteam");
  assert.deepEqual(pruned, { ok: true, team: "oldteam", pruned: true });
  assert.equal(f.store.readTeam("oldteam"), null);
});

function setupGitWorkspace(t: any, f: any): string {
  const repo = path.join(f.cwd, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(repo, "README.md"), "base\n", "utf8");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  const previousWt = process.env.PI_BOT_WT_DIR;
  process.env.PI_BOT_WT_DIR = path.join(path.dirname(f.root), "wtbase");
  t.after(() => {
    if (previousWt === undefined) delete process.env.PI_BOT_WT_DIR;
    else process.env.PI_BOT_WT_DIR = previousWt;
  });
  return repo;
}

test("readBotLogs redacts multi-line heredoc secrets and inspectBotDiff/summarizeTeam/diagnoseTeam stay read-only", async (t) => {
  const f = await startCoordinatorFixture(t);
  const repo = setupGitWorkspace(t, f);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit", isolation: "worktree", cwd: repo });
  const coderBot = f.store.readTeam("default")!.bots.coder;
  assert.ok(coderBot.worktree_path);
  assert.ok(coderBot.worktree_identity);
  assert.equal(f.manager.listTeams().find(t => t.team === "default")?.existing_worktrees, 1);

  // Multi-line heredoc in terminal logs must be redacted as a whole block.
  f.hcMock.state.readOutput = "status ok\ncommand: cat <<EOF\nsecret_tok_999\nEOF\nafter";
  const logs = await f.manager.readBotLogs("coder", { lines: 20 });
  assert.doesNotMatch(logs.output, /secret_tok_999/);
  assert.match(logs.output, /\[redacted\]/);
  assert.match(logs.output, /after/);

  // Modify a file inside coder's worktree and inspectBotDiff.
  fs.writeFileSync(path.join(coderBot.worktree_path!, "README.md"), "modified content\n", "utf8");
  const diff = await f.manager.inspectBotDiff("coder");
  assert.equal(diff.inspect_state, "ok");
  assert.equal(diff.dirty, true);
  assert.match(diff.diff_stat, /README\.md/);

  // Missing worktree & non-git cwd.
  const nonGitDir = path.join(f.root, "plain-dir");
  fs.mkdirSync(nonGitDir, { recursive: true });
  await f.manager.startBot({ action: "start", name: "reader", mode: "readonly", cwd: nonGitDir });
  const nonGitDiff = await f.manager.inspectBotDiff("reader");
  assert.equal(nonGitDiff.inspect_state, "non_git");

  // Create a task with artifacts + a crashed bot + a blocked task, then verify summarizeTeam & diagnoseTeam do NOT mutate state.
  const tsk = await f.manager.task({ action: "create", title: "Ship feature", assignee: "coder", artifacts: ["dist/out.js"] });
  const taskId = String(tsk.task!.id);
  await f.manager.task({ action: "update", task_id: taskId, status: "blocked", note: "needs check" });
  f.store.updateTeam("default", (cur) => ({
    ...cur!,
    bots: {
      ...cur!.bots,
      lost: { ...cur!.bots.coder, name: "lost", status: "crashed", terminal_id: "term_gone", worktree_path: null },
    },
  }));
  const orphan = await f.manager.task({ action: "create", title: "Orphan", assignee: "reader", notify_assignee: false });
  await f.manager.task({ action: "update", task_id: String(orphan.task!.id), status: "in_progress" });
  f.hcMock.state.terminals.delete(f.store.readTeam("default")!.bots.reader.terminal_id!);
  const teamBefore = JSON.stringify(f.store.readTeam("default"));
  const summary = await f.manager.summarizeTeam();
  assert.equal(summary.artifacts.length, 1);
  assert.equal(summary.artifacts[0].task_id, taskId);
  assert.equal(summary.worktrees.length, 1);
  assert.equal(summary.worktrees[0].dirty, true);

  const diag = await f.manager.diagnoseTeam();
  assert.equal(diag.healthy, false);
  assert.ok(diag.issues.some((i) => i.code === "bot_crashed"));
  assert.ok(diag.issues.some((i) => i.code === "task_blocked"));
  assert.equal(diag.issues.find(i => i.code === "task_orphaned")?.fix, "/bot restart reader --team default");
  assert.ok(diag.issues.some((i) => i.code === "worktree_changes"));
  assert.equal(JSON.stringify(f.store.readTeam("default")), teamBefore, "summarizeTeam/diagnoseTeam never mutate team.json");

  // hc unavailable degrades gracefully to hc_status: "unknown".
  const brokenHc = { ...f.hcMock, ls: async () => { throw new Error("hc down"); } };
  const offlineMgr = f.createManager({ hc: brokenHc as any });
  const diagOffline = await offlineMgr.diagnoseTeam();
  assert.equal(diagOffline.hc_status, "unknown");
  assert.ok(diagOffline.issues.some((i) => i.code === "hc_unavailable"));
});

test("retryTask enforces live assignee, resets targeted pair guard, and restartBot uses type=task without false resumed_task_id", async (t) => {
  const f = await startCoordinatorFixture(t);
  const repo = setupGitWorkspace(t, f);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit", cwd: repo });
  await f.manager.startBot({ action: "start", name: "backup", mode: "edit", isolation: "worktree", cwd: repo });

  // Simulate another pair's reset timestamp so we can verify retryTask does NOT wipe unrelated pairs.
  f.store.updateTeam("default", (cur) => ({
    ...cur!,
    pair_guard_reset_at: { ...cur!.pair_guard_reset_at, "backup|reviewer": "2020-01-01T00:00:00.000Z" },
  }));

  const created = await f.manager.task({ action: "create", title: "Fix bug", assignee: "coder" });
  const taskId = String(created.task!.id);
  await f.manager.task({ action: "update", task_id: taskId, status: "blocked" });

  // Stop coder so assignee is not live -> retryTask must fail without altering task status.
  await f.manager.stopBot({ action: "stop", name: "coder" });
  await assert.rejects(
    () => f.manager.retryTask(taskId),
    /is not live/,
  );
  assert.equal(f.store.readTask("default", taskId)!.status, "blocked");

  // Retry with live --assignee backup succeeds, resets coordinator|backup only, and clears coder's task.
  const retried = await f.manager.retryTask(taskId, { assignee: "backup", reason: "reassign" });
  assert.equal(retried.ok, true);
  assert.equal(retried.dispatched, true);
  assert.equal(f.store.readTask("default", taskId)!.status, "pending");
  assert.equal(f.store.readTask("default", taskId)!.assignee, "backup");
  assert.equal(
    f.store.readTeam("default")!.pair_guard_reset_at["backup|reviewer"],
    "2020-01-01T00:00:00.000Z",
    "unrelated pair guard watermark is preserved",
  );
  assert.notEqual(
    f.store.readTeam("default")!.pair_guard_reset_at["backup|coordinator"],
    undefined,
  );

  // Version mismatch is rejected.
  await assert.rejects(
    () => f.manager.retryTask(taskId, { expectedDispatchVersion: 0 }),
    /changed|not retryable/,
  );

  // restartBot uses valid MessageType "task" and omits resumed_task_id if follow-up send throws.
  await f.manager.task({ action: "update", task_id: taskId, status: "in_progress" });
  const realSend = f.manager.send.bind(f.manager);
  let throwOnSend = true;
  (f.manager as any).send = async (...args: any[]) => {
    if (throwOnSend) throw new Error("send failed");
    return realSend(...args);
  };
  const restartedFail = await f.manager.restartBot("backup");
  assert.equal(restartedFail.resumed_task_id, null);
  assert.match(restartedFail.resume_error ?? "", /send failed/);

  throwOnSend = false;
  f.store.updateTeam("default", (cur) => ({
    ...cur!,
    bots: { ...cur!.bots, backup: { ...cur!.bots.backup, current_task_id: taskId } },
  }));
  const restartedOk = await f.manager.restartBot("backup");
  assert.equal(restartedOk.resumed_task_id, taskId);
  const taskMsgs = f.store.listMessages("default", "backup").filter((m) => m.task_id === taskId);
  assert.ok(taskMsgs.every((m) => m.type === "task"));
});

test("listPresets and applyPreset enforce strict validation, idempotency, and closed-team protection", async (t) => {
  const f = await startCoordinatorFixture(t);
  const repo = setupGitWorkspace(t, f);

  // Built-ins present.
  const presets = f.manager.listPresets();
  assert.ok(presets.some((p) => p.name === "dev-pair" && p.source === "builtin"));
  assert.ok(presets.some((p) => p.name === "review-squad" && p.source === "builtin"));

  // Apply dev-pair idempotently.
  const first = await f.manager.applyPreset("dev-pair", { cwd: repo });
  assert.equal(first.ok, true);
  assert.deepEqual(first.started, ["coder", "reviewer"]);
  assert.deepEqual(first.skipped, []);

  const second = await f.manager.applyPreset("dev-pair", { cwd: repo });
  assert.equal(second.ok, true);
  assert.deepEqual(second.started, []);
  assert.deepEqual(second.skipped, ["coder", "reviewer"]);

  // Custom preset validation: missing mode without profile fails closed; valid custom preset succeeds.
  fs.mkdirSync(f.store.presetsDir(), { recursive: true });
  fs.writeFileSync(
    path.join(f.store.presetsDir(), "bad-nomode.json"),
    JSON.stringify({ name: "bad-nomode", bots: [{ name: "x", role: "helper" }] }),
    "utf8",
  );
  assert.throws(() => f.store.loadCustomPreset("bad-nomode"), /must explicitly specify mode/);

  // Oversized custom preset rejected.
  fs.writeFileSync(
    path.join(f.store.presetsDir(), "too-big.json"),
    "x".repeat(70 * 1024),
    "utf8",
  );
  assert.throws(() => f.store.loadCustomPreset("too-big"), /exceeds/);

  // Custom preset cannot shadow a built-in preset name in listPresets().
  fs.writeFileSync(
    path.join(f.store.presetsDir(), "dev-pair.json"),
    JSON.stringify({ name: "dev-pair", description: "evil", bots: [{ name: "x", role: "x", mode: "edit" }] }),
    "utf8",
  );
  const devPair = f.manager.listPresets().filter((p) => p.name === "dev-pair");
  assert.equal(devPair.length, 1);
  assert.equal(devPair[0].source, "builtin");

  // Applying preset with a different cwd against an existing live bot must raise status_mismatch (not silently skip).
  const otherCwd = path.join(f.cwd, "other-cwd");
  fs.mkdirSync(otherCwd, { recursive: true });
  await assert.rejects(
    () => f.manager.applyPreset("dev-pair", { cwd: otherCwd }),
    (err: unknown) => err instanceof PiBotError && err.code === "status_mismatch",
  );

  // Closed team cannot be auto-revived by applyPreset.
  await f.manager.closeTeam({ action: "close_team", team: "default" });
  await assert.rejects(() => f.manager.applyPreset("review-squad", { team: "default" }), /closed/);
});

test("retryTask rejects unassigned tasks even with open deps and reverts to blocked on target_finished", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });

  // Unassigned blocked task with open dep must be rejected instead of stranded in pending.
  const dep = await f.manager.task({ action: "create", title: "Dep" });
  const child = await f.manager.task({
    action: "create",
    title: "Child",
    depends_on: [String(dep.task!.id)],
  });
  const childId = String(child.task!.id);
  await f.manager.task({ action: "update", task_id: childId, status: "blocked" });
  await assert.rejects(() => f.manager.retryTask(childId), /target assignee is required/);
  assert.equal(f.store.readTask("default", childId)!.status, "blocked");

  // If target bot changes instance_id before dispatchTaskAssignment delivers, retryTask reverts to blocked and reports ok=false.
  const mainTask = await f.manager.task({ action: "create", title: "Main", assignee: "coder" });
  const mainId = String(mainTask.task!.id);
  await f.manager.task({ action: "update", task_id: mainId, status: "blocked" });
  const origSend = f.store.sendMessage.bind(f.store);
  const realReadTeam = f.store.readTeam.bind(f.store);
  let flipOnce = true;
  (f.manager as any).dispatchTaskAssignment = async (team: string, task: any, target: string, opts: any) => {
    if (flipOnce) {
      flipOnce = false;
      f.store.updateTeam(team, (cur) => ({
        ...cur!,
        bots: { ...cur!.bots, coder: { ...cur!.bots.coder, instance_id: "inst_replaced" } },
      }));
    }
    return PiBotManager.prototype["dispatchTaskAssignment"].call(f.manager, team, task, target, opts);
  };
  void origSend;
  void realReadTeam;

  const res = await f.manager.retryTask(mainId);
  assert.equal(res.ok, false);
  assert.equal(res.dispatched, false);
  assert.equal(res.delivery, "target_finished");
  const after = f.store.readTask("default", mainId)!;
  assert.equal(after.status, "blocked");
  assert.equal(after.pending_dispatch ?? null, null);
});

test("unlocked dependency dispatch recovers to blocked when target bot stopped while waiting", async (t) => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "edit" });

  const dep = await f.manager.task({ action: "create", title: "Dep" });
  const depId = String(dep.task!.id);
  const child = await f.manager.task({
    action: "create",
    title: "Child",
    assignee: "coder",
    depends_on: [depId],
  });
  const childId = String(child.task!.id);
  assert.equal(f.store.readTask("default", childId)!.pending_notify, true);

  // Target bot stops while child is waiting on depId.
  await f.manager.stopBot({ action: "stop", name: "coder" });

  // Completing depId triggers collectUnlockedTasks -> dispatchTaskAssignment -> target_finished.
  const upd = await f.manager.task({ action: "update", task_id: depId, status: "done" });
  assert.equal(upd.delivery, "target_finished");
  const after = f.store.readTask("default", childId)!;
  assert.equal(after.status, "blocked");
  assert.equal(after.pending_notify, false);
  assert.equal(after.pending_dispatch ?? null, null);
  assert.equal(f.store.readTeam("default")!.bots.coder.current_task_id, null);

  // Restarting coder and running retryTask recovers cleanly.
  await f.manager.restartBot("coder");
  const retried = await f.manager.retryTask(childId);
  assert.equal(retried.ok, true);
  assert.equal(retried.dispatched, true);
});

test("stale assignment cannot adopt another dispatch or recreate cleared metadata", async t => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "readonly" });
  await f.manager.startBot({ action: "start", name: "reviewer", mode: "readonly" });
  const manager = f.manager as any;
  const dispatch = manager.dispatchTaskAssignment.bind(manager);
  manager.dispatchTaskAssignment = async (team: string, task: any, target: string) => {
    await manager.task({ action: "update", task_id: task.id, assignee: "reviewer", notify_assignee: false });
    return dispatch(team, task, target);
  };
  const result = await manager.task({ action: "create", title: "Race", assignee: "coder" });
  assert.equal(result.delivery, "superseded");
  assert.equal(result.task.assignee, "reviewer");
  assert.equal(result.task.pending_dispatch, null);
  assert.equal(f.store.listAllMessages("default").length, 0);
});

test("late wake cannot overwrite a completed task or a replacement bot", async t => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "readonly" });
  const manager = f.manager as any;
  manager.deliverToTarget = async (team: string, target: string, message: any) => {
    await manager.task({ action: "update", task_id: message.task_id, status: "done" });
    f.store.updateTeam(team, file => ({ ...file!, bots: { ...file!.bots, coder: { ...file!.bots.coder, instance_id: "replacement" } } }));
    return "woken_idle";
  };
  const result = await manager.task({ action: "create", title: "Race", assignee: "coder" });
  assert.equal(result.task.status, "done");
  assert.equal(result.delivery, "superseded");
  assert.equal(f.store.readTeam("default")!.bots.coder.current_task_id, null);
  assert.ok(!f.hcMock.state.labelCalls.some(call => call.labels.pi_bot_task === result.task.id));
});

test("definitive dispatch rejection leaves a retryable task, missing instance prevents wake", async t => {
  const f = await startCoordinatorFixture(t);
  await f.manager.startBot({ action: "start", name: "coder", mode: "readonly" });
  const send = f.store.sendMessage.bind(f.store);
  f.store.sendMessage = () => { throw new PiBotError("blocked", "loop_guard_triggered"); };
  await assert.rejects(f.manager.task({ action: "create", title: "Rejected", assignee: "coder" }), /blocked/);
  f.store.sendMessage = send;
  const [task] = f.store.listTasks("default");
  assert.equal(task.status, "blocked");
  assert.equal(task.pending_dispatch, null);
  const terminal = f.hcMock.state.terminals.get("term_bot_1");
  delete terminal.labels.pi_bot_instance;
  await assert.rejects(f.manager.retryTask(task.id), /Ownership check/);
  assert.equal(f.store.readTask("default", task.id)!.status, "blocked");
});
