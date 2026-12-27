import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HERDR_APP_MIN_VERSION,
  HerdrAppClient,
  PiBotError,
  isValidationErrorMessage,
  isWindowUnavailableMessage,
} from "../herdr-app-client.ts";
import { createMockCliRunner, waitFor } from "./test-utils.ts";

function versionOk(version = HERDR_APP_MIN_VERSION) {
  return { exitCode: 0, stdout: `herdr-app ${version}\n`, stderr: "" };
}

test("rejects versions below 0.1.21 and missing executable as structured degradation", async () => {
  const lowRunner = createMockCliRunner(async (call) => {
    if (call.args[0] === "--version") return versionOk("0.1.20");
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const low = new HerdrAppClient({ runner: lowRunner });
  const availability = await low.checkAvailability();
  assert.equal(availability.available, false);
  assert.equal(availability.available === false && availability.reason, "herdr_app_version_unsupported");
  const spaceResult = await low.spaceNew({ name: "bot:team1", folder: "C:\\repo" });
  assert.equal(spaceResult.available, false);
  assert.equal(spaceResult.reason, "herdr_app_version_unsupported");
  // No `do` command is attempted for unsupported versions.
  assert.equal(lowRunner.calls.filter((c) => c.args[0] === "do").length, 0);
  // Availability result is cached within the session.
  await low.status();
  assert.equal(lowRunner.calls.filter((c) => c.args[0] === "--version").length, 1);

  const missingRunner = createMockCliRunner(async () => {
    throw Object.assign(new Error("spawn herdr-app ENOENT"), { code: "ENOENT" });
  });
  const missing = new HerdrAppClient({ runner: missingRunner });
  const status = await missing.status();
  assert.equal(status.ok, false);
  assert.equal(status.available, false);
  assert.equal(status.reason, "herdr_app_unavailable");

  const exactMin = new HerdrAppClient({
    runner: createMockCliRunner(async (call) => {
      if (call.args[0] === "--version") return versionOk(HERDR_APP_MIN_VERSION);
      return { exitCode: 0, stdout: JSON.stringify({ running: true }), stderr: "" };
    }),
  });
  assert.equal((await exactMin.checkAvailability()).available, true);
});

test("status degrades cleanly when the window is not running", async () => {
  const runner = createMockCliRunner(async (call) => {
    if (call.args[0] === "--version") return versionOk();
    if (call.args[0] === "status") {
      return { exitCode: 1, stdout: "", stderr: "herdr-app: no running window (IPC connection refused)" };
    }
    if (call.args[0] === "ls") {
      return { exitCode: 1, stdout: "", stderr: "herdr-app: no running window (IPC connection refused)" };
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const client = new HerdrAppClient({ runner });
  const status = await client.status();
  assert.equal(status.ok, false);
  assert.equal(status.available, false);
  assert.equal(status.reason, "herdr_app_unavailable");
  assert.match(String(status.detail), /no running window|IPC/i);

  const ls = await client.ls();
  assert.equal(ls.available, false);
  assert.equal(ls.reason, "herdr_app_unavailable");
  assert.deepEqual(ls.spaces, []);
});

test("execFile raw argv construction for space/tab/agent/focus/close and ls", async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  const runner = createMockCliRunner(async (call) => {
    calls.push({ command: call.command, args: call.args });
    if (call.args[0] === "--version") return versionOk();
    if (call.args[0] === "status") return { exitCode: 0, stdout: JSON.stringify({ running: true, window: 1 }), stderr: "" };
    if (call.args[0] === "ls") {
      return { exitCode: 0, stdout: JSON.stringify({ spaces: [{ id: "sp_1", name: "bot:team1" }] }), stderr: "" };
    }
    const cmd = call.args[1];
    if (cmd === "space.new") return { exitCode: 0, stdout: JSON.stringify({ space: "sp_1", tab: "tab_0", pane: "pane_0", terminal: "term_0" }), stderr: "" };
    if (cmd === "space.close") return { exitCode: 0, stdout: JSON.stringify({ closed: true }), stderr: "" };
    if (cmd === "tab.new") return { exitCode: 0, stdout: JSON.stringify({ tab: "tab_1", pane: "pane_1", terminal: "term_1" }), stderr: "" };
    if (cmd === "tab.select") return { exitCode: 0, stdout: JSON.stringify({ selected: "tab_1" }), stderr: "" };
    if (cmd === "agent.focus") return { exitCode: 0, stdout: JSON.stringify({ focused: "term_1" }), stderr: "" };
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const client = new HerdrAppClient({ runner });

  const status = await client.status();
  assert.equal(status.available, true);

  const space = await client.spaceNew({ name: "bot:team1", folder: "C:\\repo with space\\" });
  assert.equal(space.ok, true);
  assert.equal(space.available, true);
  assert.equal(space.space, "sp_1");

  const tab = await client.tabNew({ space: "sp_1", name: "coder", folder: "C:\\wt path", argv: ["pi", "--model", "m1"] });
  assert.equal(tab.tab, "tab_1");
  await client.tabSelect("tab_1");
  await client.agentFocus({ terminal: "term_1" });
  await client.agentFocus("term_2");
  const closed = await client.spaceClose({ id: "sp_1" });
  assert.equal(closed.closed, true);
  await client.spaceClose("sp_2");

  const ls = await client.ls();
  assert.equal(ls.available, true);
  assert.equal(ls.spaces.length, 1);
  assert.equal(ls.spaces[0].id, "sp_1");

  const doCalls = calls.filter((c) => c.args[0] === "do");
  const expectedPayloads: Record<string, Record<string, unknown>[]> = {
    "space.new": [
      { name: "bot:team1", folder: "C:\\repo with space\\", tab: "control", focus: false },
    ],
    "tab.new": [
      { space: "sp_1", name: "coder", folder: "C:\\wt path", focus: false, argv: ["pi", "--model", "m1"] },
    ],
    "tab.select": [{ id: "tab_1" }],
    "agent.focus": [{ terminal: "term_1" }, { terminal: "term_2" }],
    "space.close": [
      { id: "sp_1", confirmed: true },
      { id: "sp_2", confirmed: true },
    ],
  };
  for (const [cmd, payloads] of Object.entries(expectedPayloads)) {
    const actual = doCalls.filter((c) => c.args[1] === cmd).map((c) => JSON.parse(c.args[2]));
    assert.deepEqual(actual, payloads);
  }
  for (const call of doCalls) {
    assert.equal(call.args.length, 3);
    assert.equal(typeof call.args[2], "string");
  }
  assert.ok(calls.some((c) => c.args[0] === "ls"));
  assert.ok(calls.some((c) => c.args[0] === "status"));

  // Every call passes non-empty argv (never bare `herdr-app`) and uses raw argv.
  for (const call of calls) {
    assert.equal(call.command, "herdr-app");
    assert.ok(call.args.length >= 1);
  }
  assert.equal(calls.filter((c) => c.args[0] === "--version").length, 1);
});

test("runtime do connection loss degrades but unknown-command/validation errors throw PiBotError", async () => {
  let doMode: "drop" | "connect" | "named-pipe" | "json-drop" | "unknown" | "invalid" | "other" | "ok" = "drop";
  const runner = createMockCliRunner(async (call) => {
    if (call.args[0] === "--version") return versionOk();
    if (call.args[0] === "do") {
      if (doMode === "drop") {
        return { exitCode: 1, stdout: "", stderr: "IPC connection closed while sending command" };
      }
      if (doMode === "connect") {
        return { exitCode: 1, stdout: "", stderr: "failed to connect to herdr-app daemon" };
      }
      if (doMode === "named-pipe") {
        return { exitCode: 1, stdout: "", stderr: "unable to open named pipe: \\\.\\pipe\\herdr-app" };
      }
      if (doMode === "json-drop") {
        return { exitCode: 0, stdout: JSON.stringify({ error: "no active window" }), stderr: "" };
      }
      if (doMode === "unknown") {
        return { exitCode: 0, stdout: JSON.stringify({ error: "unknown command: bogus.command" }), stderr: "" };
      }
      if (doMode === "invalid") {
        return { exitCode: 1, stdout: "", stderr: "invalid argument: missing field name" };
      }
      if (doMode === "other") {
        return { exitCode: 0, stdout: JSON.stringify({ error: "unexpected state transition" }), stderr: "" };
      }
      return { exitCode: 0, stdout: JSON.stringify({ tab: "tab_9" }), stderr: "" };
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const client = new HerdrAppClient({ runner });

  doMode = "drop";
  const dropped = await client.agentFocus("term_1");
  assert.equal(dropped.ok, false);
  assert.equal(dropped.available, false);
  assert.equal(dropped.reason, "herdr_app_unavailable");

  doMode = "connect";
  const cannotConnect = await client.tabSelect("tab_1");
  assert.equal(cannotConnect.available, false);
  assert.equal(cannotConnect.reason, "herdr_app_unavailable");

  doMode = "named-pipe";
  const pipeGone = await client.tabSelect("tab_1");
  assert.equal(pipeGone.available, false);
  assert.equal(pipeGone.reason, "herdr_app_unavailable");

  doMode = "json-drop";
  const jsonDropped = await client.tabSelect("tab_1");
  assert.equal(jsonDropped.available, false);
  assert.equal(jsonDropped.reason, "herdr_app_unavailable");

  doMode = "unknown";
  await assert.rejects(
    () => client.do("bogus.command", {}),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "invalid_input" &&
      String(err.message).includes("unknown command"),
  );

  doMode = "invalid";
  await assert.rejects(
    () => client.spaceNew({ name: "", folder: "" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );

  doMode = "other";
  await assert.rejects(
    () => client.do("space.select", { id: "sp_1" }),
    (err: unknown) => err instanceof PiBotError && err.code === "herdr_app_error",
  );

  doMode = "ok";
  const ok = await client.tabSelect("tab_1");
  assert.equal(ok.ok, true);
  assert.equal(ok.available, true);
  assert.equal(ok.tab, "tab_9");

  // Message classifiers behave as expected.
  assert.equal(isWindowUnavailableMessage("no running window"), true);
  assert.equal(isWindowUnavailableMessage("IPC connection closed"), true);
  assert.equal(isWindowUnavailableMessage("unable to connect to herdr-app"), true);
  assert.equal(isWindowUnavailableMessage("failed to connect"), true);
  assert.equal(isWindowUnavailableMessage("named pipe not found"), true);
  assert.equal(isWindowUnavailableMessage("unknown command"), false);
  assert.equal(isValidationErrorMessage("unknown command: x"), true);
  assert.equal(isValidationErrorMessage("invalid payload"), true);
  assert.equal(isValidationErrorMessage("internal failure"), false);
});

test("does not misclassify not-found/validation errors as unavailable and handles object-shaped errors consistently", async () => {
  assert.equal(isWindowUnavailableMessage("herdr-app: space sp_999 not found"), false);
  assert.equal(isWindowUnavailableMessage("herdr-app: invalid argument: must not be empty"), false);
  assert.equal(isValidationErrorMessage("herdr-app: invalid argument: must not be empty"), true);

  const runner = createMockCliRunner(async (call) => {
    if (call.args[0] === "--version") return versionOk();
    if (call.args[0] === "status") {
      return { exitCode: 0, stdout: JSON.stringify({ error: { message: "window closed" } }), stderr: "" };
    }
    if (call.args[0] === "ls") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ error: { message: "invalid argument: must not be empty" } }),
        stderr: "",
      };
    }
    if (call.args[0] === "do" && call.args[1] === "space.new") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ error: { message: "invalid argument: missing folder" } }),
        stderr: "",
      };
    }
    if (call.args[0] === "do" && call.args[1] === "space.select") {
      return { exitCode: 0, stdout: JSON.stringify({ error: { message: "window closed" } }), stderr: "" };
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const client = new HerdrAppClient({ runner });

  const status = await client.status();
  assert.equal(status.available, false);
  assert.equal(status.reason, "herdr_app_unavailable");
  assert.match(String(status.detail), /window closed/);

  await assert.rejects(
    () => client.ls(),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  await assert.rejects(
    () => client.spaceNew({ name: "x", folder: "y" }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  const selected = await client.spaceSelect("sp_1");
  assert.equal(selected.available, false);
  assert.equal(selected.reason, "herdr_app_unavailable");
  assert.match(String(selected.detail), /window closed/);

  const callsBefore = runner.calls.length;
  await assert.rejects(
    () => client.spaceClose({ id: "sp_1", confirmed: false }),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  assert.equal(runner.calls.slice(callsBefore).some((call) => call.args[0] === "do"), false);
});

test("does not cache transient timed-out availability and guards in-flight cache writes", async () => {
  let versionCalls = 0;
  const runner = createMockCliRunner(async (call) => {
    if (call.args[0] === "--version") {
      versionCalls++;
      if (versionCalls === 1) return { timedOut: true, exitCode: null, stdout: "", stderr: "" };
      return versionOk();
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const client = new HerdrAppClient({ runner });
  const first = await client.checkAvailability();
  assert.equal(first.available, false);
  assert.match(String(first.detail), /timed out/i);
  const second = await client.checkAvailability();
  assert.equal(second.available, true);
  assert.equal(versionCalls, 2);

  let inFlightCalls = 0;
  let resolveFirst: ((result: any) => void) | null = null;
  const runner2 = createMockCliRunner(async (call) => {
    if (call.args[0] === "--version") {
      inFlightCalls++;
      if (inFlightCalls === 1) {
        return await new Promise<any>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return versionOk();
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const client2 = new HerdrAppClient({ runner: runner2 });
  const pending = client2.checkAvailability();
  await waitFor(() => resolveFirst !== null, 500, "first herdr-app version request");
  client2.invalidateAvailabilityCache();
  resolveFirst!(versionOk());
  const resolvedFirst = await pending;
  assert.equal(resolvedFirst.available, true);
  const resolvedSecond = await client2.checkAvailability();
  assert.equal(resolvedSecond.available, true);
  assert.equal(inFlightCalls, 2);
});
