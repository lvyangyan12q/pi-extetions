import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HC_MIN_VERSION,
  HcClient,
  PiBotError,
  execFileCliRunner,
  mapExitCodeToKind,
  normalizeHcTerminalInfo,
  parseSemver,
  versionAtLeast,
} from "../hc-client.ts";
import { createMockCliRunner, createMockStreamRunner, delay, waitFor } from "./test-utils.ts";

const ENV = { HC_TERMINAL_ID: "term_coord", HC_TERMINAL_SOCKET: "/tmp/hc.sock" };

function okStatus(version = HC_MIN_VERSION, coreId = "core_1") {
  return {
    exitCode: 0,
    stdout: JSON.stringify({ core: { id: coreId }, version, live: 1, pid: 123 }),
    stderr: "",
  };
}

test("gate rejects missing HC_TERMINAL_ID / HC_TERMINAL_SOCKET", async () => {
  const runner = createMockCliRunner();
  const client = new HcClient({ env: {}, runner });
  await assert.rejects(() => client.assertGate(), (err: unknown) => err instanceof PiBotError && err.code === "gate_failed");
  await assert.rejects(() => client.get("t1"), (err: unknown) => err instanceof PiBotError && err.code === "gate_failed");
  assert.equal(runner.calls.length, 0);

  const noSocket = new HcClient({ env: { HC_TERMINAL_ID: "term" }, runner });
  await assert.rejects(() => noSocket.assertGate(), (err: unknown) => err instanceof PiBotError && err.code === "gate_failed");
  assert.equal(runner.calls.length, 0);
});

test("server status failures, version floor, single-session cache, and cache invalidation on hc errors", async () => {
  const calls: string[][] = [];
  let mode: "fail" | "low" | "ok" | "ls-fail" = "fail";
  let statusCalls = 0;
  const runner = createMockCliRunner(async (call) => {
    calls.push(call.args);
    if (call.args[0] === "server" && call.args[1] === "status") {
      statusCalls++;
      if (mode === "fail") return { exitCode: 1, stdout: "", stderr: "server down" };
      if (mode === "low") return okStatus("0.1.22");
      return okStatus();
    }
    if (call.args[0] === "ls") {
      if (mode === "ls-fail") return { exitCode: 9, stdout: "", stderr: "blocked temporarily" };
      return { exitCode: 0, stdout: JSON.stringify({ terminals: [{ address: "t1" }] }), stderr: "" };
    }
    if (call.args[0] === "get") {
      return { exitCode: 0, stdout: JSON.stringify({ address: "t1", status: "idle", state: "live" }), stderr: "" };
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const client = new HcClient({ env: ENV, runner });

  mode = "fail";
  await assert.rejects(() => client.assertGate(), (err: unknown) => err instanceof PiBotError && err.code === "hc_error");

  mode = "low";
  await assert.rejects(
    () => client.assertGate(),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "gate_failed" &&
      String(err.message).includes("0.1.22") &&
      err.details !== undefined,
  );

  mode = "ok";
  const status = await client.assertGate();
  assert.equal(status.core.id, "core_1");
  assert.equal(statusCalls, 3);

  // Cached across calls in the same session.
  await client.ls();
  await client.get("t1");
  assert.equal(statusCalls, 3);
  assert.ok(calls.some((a) => a[0] === "ls" && a.includes("--json")));
  assert.ok(calls.some((a) => a[0] === "get" && a[1] === "t1" && a.includes("--json")));

  // Any hc error invalidates the cached server status and forces revalidation.
  mode = "ls-fail";
  await assert.rejects(() => client.ls(), (err: unknown) => err instanceof PiBotError && err.code === "blocked");
  assert.equal(statusCalls, 3);
  mode = "ok";
  await client.get("t1");
  assert.equal(statusCalls, 4);

  // Invalid JSON on success is reported as invalid_json.
  const badJsonClient = new HcClient({
    env: ENV,
    runner: createMockCliRunner(async (call) => {
      if (call.args[0] === "server") return okStatus();
      return { exitCode: 0, stdout: "{not-json", stderr: "" };
    }),
  });
  await assert.rejects(() => badJsonClient.get("t1"), (err: unknown) => err instanceof PiBotError && err.code === "invalid_json");
});

test("maps exit codes 3/7/9/10/11 precisely and falls back to non-JSON stderr", async () => {
  assert.equal(mapExitCodeToKind(3), "not_found");
  assert.equal(mapExitCodeToKind(7), "needs_target");
  assert.equal(mapExitCodeToKind(9), "blocked");
  assert.equal(mapExitCodeToKind(10), "status_mismatch");
  assert.equal(mapExitCodeToKind(11), "finished");
  assert.equal(mapExitCodeToKind(99), "hc_error");

  const expectations: Array<[number, string]> = [
    [3, "not_found"],
    [7, "needs_target"],
    [9, "blocked"],
    [10, "status_mismatch"],
    [11, "finished"],
  ];
  for (const [exitCode, expectedKind] of expectations) {
    const runner = createMockCliRunner(async (call) => {
      if (call.args[0] === "server") return okStatus();
      return { exitCode, stdout: "", stderr: `plain text failure ${exitCode}` };
    });
    const client = new HcClient({ env: ENV, runner });
    await assert.rejects(
      () => client.send("t1", "hello"),
      (err: unknown) =>
        err instanceof PiBotError &&
        err.code === expectedKind &&
        err.message === `plain text failure ${exitCode}` &&
        (err.details as { exitCode?: number }).exitCode === exitCode,
    );
  }

  // JSON stderr with structured kind/message/hint takes precedence.
  const jsonRunner = createMockCliRunner(async (call) => {
    if (call.args[0] === "server") return okStatus();
    return {
      exitCode: 9,
      stdout: "",
      stderr: JSON.stringify({ error: { kind: "blocked", message: "approval dialog open", hint: "ask the human" } }),
    };
  });
  const jsonClient = new HcClient({ env: ENV, runner: jsonRunner });
  await assert.rejects(
    () => jsonClient.send("t1", "hello"),
    (err: unknown) =>
      err instanceof PiBotError &&
      err.code === "blocked" &&
      err.message === "approval dialog open" &&
      (err.details as { hint?: string }).hint === "ask the human",
  );
});

test("hc send args, --if idle branch, 5000 ms timeout, and never --force", async () => {
  const calls: Array<{ args: string[]; options: unknown }> = [];
  let timedOut = false;
  const runner = createMockCliRunner(async (call) => {
    calls.push({ args: call.args, options: call.options });
    if (call.args[0] === "server") return okStatus();
    if (timedOut) return { timedOut: true, exitCode: null, stdout: "", stderr: "" };
    if (call.args[0] === "run") return { exitCode: 0, stdout: JSON.stringify({ address: "term_run" }), stderr: "" };
    return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
  });
  const client = new HcClient({ env: ENV, runner });

  await client.send("term_1", "hello", { ifIdle: true });
  await client.send("term_2", "plain branch");
  await client.label("term_1", { pi_bot_task: "tsk_1234abcd", env: "x" });
  await client.run({
    name: "bot-team1-coder",
    cwd: "C:\\repo",
    labels: { pi_bot_managed: "true", pi_bot_team: "team1" },
    model: "m1",
    thinking: "low",
  });
  await client.read("term_1", { lines: 12 });
  await client.kill("term_1");
  await client.rm("term_1");

  const sendCalls = calls.filter((c) => c.args[0] === "send");
  assert.equal(sendCalls.length, 2);
  assert.deepEqual(sendCalls[0].args, ["send", "--if", "idle", "--json", "term_1", "hello"]);
  assert.deepEqual(sendCalls[1].args, ["send", "--json", "term_2", "plain branch"]);
  assert.equal((sendCalls[0].options as { timeout?: number }).timeout, 5000);

  const labelCall = calls.find((c) => c.args[0] === "label")!;
  assert.deepEqual(labelCall.args, ["label", "term_1", "--json", "pi_bot_task=tsk_1234abcd", "env=x"]);

  const runCall = calls.find((c) => c.args[0] === "run")!;
  assert.deepEqual(runCall.args, [
    "run",
    "--bg",
    "--json",
    "--name",
    "bot-team1-coder",
    "--cwd",
    "C:\\repo",
    "--outlive-parent",
    "--no-notify",
    "--label",
    "pi_bot_managed=true",
    "--label",
    "pi_bot_team=team1",
    "--",
    "pi",
    "--model",
    "m1",
    "--thinking",
    "low",
  ]);
  assert.equal((runCall.options as { timeout?: number }).timeout, 15000);

  const readCall = calls.find((c) => c.args[0] === "read")!;
  assert.deepEqual(readCall.args, ["read", "--lines", "12", "--json", "term_1"]);
  assert.deepEqual(calls.find((c) => c.args[0] === "kill")!.args, ["kill", "--json", "term_1"]);
  assert.deepEqual(calls.find((c) => c.args[0] === "rm")!.args, ["rm", "--json", "term_1"]);

  for (const call of calls) {
    assert.equal(call.args.includes("--force"), false);
    assert.equal(call.args[0] === "server" && call.args[1] === "stop", false);
    assert.equal(call.args[0] === "server" && call.args[1] === "restart", false);
  }

  // Forbidden low-level invocations fail closed before reaching the runner.
  const countBefore = calls.length;
  await assert.rejects(
    () => (client as unknown as { execute: (args: string[], timeout: number) => Promise<unknown> }).execute(["send", "--force", "t1", "x"], 5000),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  await assert.rejects(
    () => (client as unknown as { execute: (args: string[], timeout: number) => Promise<unknown> }).execute(["server", "stop", "--json"], 5000),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  await assert.rejects(
    () => (client as unknown as { execute: (args: string[], timeout: number) => Promise<unknown> }).execute(["server", "restart", "--json"], 5000),
    (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
  );
  assert.equal(calls.length, countBefore);

  // Timed-out send maps to structured timeout error and does not emit --force.
  timedOut = true;
  await assert.rejects(
    () => client.send("term_1", "hello again"),
    (err: unknown) => err instanceof PiBotError && err.code === "timeout",
  );
});

test("hc run extracts terminal_id from address/id and tolerates missing response fields", async () => {
  const runner = createMockCliRunner(async (call) => {
    if (call.args[0] === "server") return okStatus();
    return { exitCode: 0, stdout: JSON.stringify({ terminal: { id: "term_from_terminal" } }), stderr: "" };
  });
  const client = new HcClient({ env: ENV, runner });
  const result = await client.run({ name: "bot-team1-coder", cwd: "C:\\repo" });
  assert.equal(result.terminal_id, "term_from_terminal");

  const badRunner = createMockCliRunner(async (call) => {
    if (call.args[0] === "server") return okStatus();
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const badClient = new HcClient({ env: ENV, runner: badRunner });
  await assert.rejects(() => badClient.run({ name: "x", cwd: "y" }), (err: unknown) => err instanceof PiBotError && err.code === "hc_error");
});

test("spawnEvents parses chunked NDJSON, handles invalid lines, and aborts the child process", async () => {
  const streamRunner = createMockStreamRunner();
  const client = new HcClient({ env: ENV, runner: createMockCliRunner(), streamRunner });
  const events: Record<string, unknown>[] = [];
  const errors: PiBotError[] = [];
  const handle = client.spawnEvents("team1", {
    onEvent: (evt) => events.push(evt),
    onError: (err) => errors.push(err),
  });
  assert.equal(streamRunner.calls.length, 1);
  assert.equal(streamRunner.calls[0].command, "hc");
  assert.deepEqual(streamRunner.calls[0].args, ["events", "--json", "--label", "pi_bot_team=team1"]);

  const proc = streamRunner.processes[0];
  // Split both a JSON line and a multi-byte UTF-8 character across chunks.
  const line1 = '{"seq":1,"tag":"a"}\n';
  const line2 = JSON.stringify({ seq: 2, text: "中文" }) + "\n";
  const buf2 = Buffer.from(line2, "utf8");
  const splitIdx = buf2.indexOf(Buffer.from("中", "utf8")) + 1; // middle of 3-byte char
  proc.writeStdout(line1.slice(0, 5));
  proc.writeStdout(line1.slice(5));
  proc.writeStdout(buf2.subarray(0, splitIdx));
  proc.writeStdout(buf2.subarray(splitIdx));
  proc.writeStdout("not-json\n");
  proc.writeStdout('{"seq":3}\n');
  proc.finish(0);

  await handle.done;
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], { seq: 1, tag: "a" });
  assert.deepEqual(events[1], { seq: 2, text: "中文" });
  assert.deepEqual(events[2], { seq: 3 });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "invalid_json");

  // Abort mid-stream kills the child and resolves done.
  const abortController = new AbortController();
  const events2: Record<string, unknown>[] = [];
  const handle2 = client.spawnEvents("team1", {
    signal: abortController.signal,
    onEvent: (evt) => events2.push(evt),
  });
  const proc2 = streamRunner.processes[1];
  proc2.writeStdout('{"before":true}\n');
  abortController.abort();
  assert.equal(proc2.killed, true);
  await handle2.done;
  assert.equal(events2.length, 1);

  // Pre-aborted signal does not spawn.
  const pre = new AbortController();
  pre.abort();
  const callsBefore = streamRunner.calls.length;
  const handle3 = client.spawnEvents("team1", { signal: pre.signal, onEvent: () => {} });
  await handle3.done;
  assert.equal(streamRunner.calls.length, callsBefore);

  // Process spawn ENOENT reports structured error and resolves.
  const enoentRunner = createMockStreamRunner(() => {
    throw Object.assign(new Error("not found"), { code: "ENOENT" });
  });
  const enoentClient = new HcClient({ env: ENV, runner: createMockCliRunner(), streamRunner: enoentRunner });
  const enoentErrors: PiBotError[] = [];
  const handle4 = enoentClient.spawnEvents("team1", {
    onEvent: () => {},
    onError: (err) => enoentErrors.push(err),
  });
  await handle4.done;
  assert.equal(enoentErrors.length, 1);
  assert.equal(enoentErrors[0].code, "hc_unavailable");
});

test("normalizes get/ls status object and string shapes and rejects empty labels", async () => {
  const runner = createMockCliRunner(async (call) => {
    if (call.args[0] === "server") return okStatus();
    if (call.args[0] === "get") {
      const target = call.args[1];
      if (target === "t_obj") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ address: "t_obj", state: "live", status: { app: "pi", state: "idle" } }),
          stderr: "",
        };
      }
      if (target === "t_str") {
        return { exitCode: 0, stdout: JSON.stringify({ address: "t_str", status: "working" }), stderr: "" };
      }
      return { exitCode: 0, stdout: JSON.stringify({ address: target, status: null }), stderr: "" };
    }
    if (call.args[0] === "ls") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          terminals: [
            { address: "t_str", status: "idle" },
            { address: "t_obj", status: { app: "pi", state: "done" } },
            { address: "t_null", status: null },
          ],
        }),
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const client = new HcClient({ env: ENV, runner });

  const objectStatus = await client.get("t_obj");
  assert.equal(objectStatus.status, "idle");
  assert.deepEqual(objectStatus.status_detail, { app: "pi", state: "idle" });
  assert.equal(objectStatus.state, "live");

  const stringStatus = await client.get("t_str");
  assert.equal(stringStatus.status, "working");
  assert.equal(stringStatus.status_detail, null);

  const nullStatus = await client.get("t_null");
  assert.equal(nullStatus.status, null);
  assert.equal(nullStatus.status_detail, null);

  const listed = await client.ls();
  assert.equal(listed.terminals.length, 3);
  assert.equal(listed.terminals[0].status, "idle");
  assert.equal(listed.terminals[0].status_detail, null);
  assert.equal(listed.terminals[1].status, "done");
  assert.deepEqual(listed.terminals[1].status_detail, { app: "pi", state: "done" });
  assert.equal(listed.terminals[2].status, null);
  assert.equal(listed.terminals[2].status_detail, null);

  // Direct helper coverage for object/string/null normalization.
  assert.equal(normalizeHcTerminalInfo({ status: "idle" }).status, "idle");
  assert.equal(normalizeHcTerminalInfo({ status: { state: "blocked" } }).status, "blocked");

  const labelBefore = runner.calls.filter((c) => c.args[0] === "label").length;
  await assert.rejects(
    () => client.label("t_obj", {}),
    (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
  );
  assert.equal(runner.calls.filter((c) => c.args[0] === "label").length, labelBefore);
});

test("execFileCliRunner forwards AbortSignal to execFile", async () => {
  const controller = new AbortController();
  const promise = execFileCliRunner(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
    signal: controller.signal,
    timeout: 4000,
  });
  setTimeout(() => controller.abort(), 20);
  const result = await promise;
  assert.ok(result.error);
  assert.equal((result.error as { name?: string }).name, "AbortError");
  assert.equal(result.timedOut, false);
});

test("execFileCliRunner does not classify maxBuffer overflow as timeout", async () => {
  const result = await execFileCliRunner(
    process.execPath,
    ["-e", "process.stdout.write('x'.repeat(2000))"],
    { maxBuffer: 100, timeout: 4000 },
  );
  assert.ok(result.error);
  assert.equal((result.error as { code?: string }).code, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
  assert.equal(result.timedOut, false);
});

test("ls handles array responses wrapped as parsed.value", async () => {
  const runner = createMockCliRunner(async (call) => {
    if (call.args[0] === "server") return okStatus();
    if (call.args[0] === "ls") {
      return {
        exitCode: 0,
        stdout: JSON.stringify([{ address: "t1", state: "live", status: { app: "pi", state: "idle" } }]),
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const client = new HcClient({ env: ENV, runner });
  const result = await client.ls();
  assert.equal(result.terminals.length, 1);
  assert.equal(result.terminals[0].address, "t1");
  assert.equal(result.terminals[0].status, "idle");
});

test("rejects force variants, hidden server stop/restart, dash-prefixed targets, and invalid read lines", async () => {
  const runner = createMockCliRunner(async (call) => {
    if (call.args[0] === "server") return okStatus();
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const client = new HcClient({ env: ENV, runner });
  const execute = (client as unknown as { execute: (args: string[], timeout: number) => Promise<unknown> }).execute.bind(client);
  for (const forbidden of [
    ["send", "--force=1", "t1", "x"],
    ["-f", "send", "t1", "x"],
    ["--json", "server", "stop"],
    ["server", "--json", "restart"],
  ]) {
    await assert.rejects(
      () => execute(forbidden, 5000),
      (err: unknown) => err instanceof PiBotError && err.code === "permission_denied",
    );
  }

  const rejectInvalidTarget = async (call: () => Promise<unknown>) => {
    await assert.rejects(
      call,
      (err: unknown) => err instanceof PiBotError && err.code === "invalid_input",
    );
  };
  await rejectInvalidTarget(() => client.get("-bad"));
  await rejectInvalidTarget(() => client.send("-bad", "hi"));
  await rejectInvalidTarget(() => client.read("-bad"));
  await rejectInvalidTarget(() => client.kill("-bad"));
  await rejectInvalidTarget(() => client.rm("-bad"));
  await rejectInvalidTarget(() => client.label("-bad", { a: "b" }));
  await rejectInvalidTarget(() => client.read("t1", { lines: 0 }));
  await rejectInvalidTarget(() => client.read("t1", { lines: 1.5 }));
  assert.equal(runner.calls.some((call) => call.args[0] === "read"), false);
});

test("serverStatus does not cache a request invalidated while in flight", async () => {
  let statusCalls = 0;
  let resolveFirst: ((result: any) => void) | null = null;
  const runner = createMockCliRunner(async (call) => {
    if (call.args[0] === "server") {
      statusCalls++;
      if (statusCalls === 1) {
        return await new Promise<any>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return okStatus();
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  const client = new HcClient({ env: ENV, runner });
  const first = client.serverStatus();
  await waitFor(() => resolveFirst !== null, 500, "first server status request");
  client.invalidateServerStatusCache();
  resolveFirst!(okStatus());
  const s1 = await first;
  assert.equal(s1.core.id, "core_1");
  const s2 = await client.serverStatus();
  assert.equal(statusCalls, 2);
  assert.equal(s2.core.id, "core_1");
});

test("spawnEvents detaches listeners on stop and settles on fallback when close never arrives", async () => {
  const streamRunner = createMockStreamRunner();
  const client = new HcClient({ env: ENV, runner: createMockCliRunner(), streamRunner });
  const events: Record<string, unknown>[] = [];
  const errors: PiBotError[] = [];
  const handle = client.spawnEvents("team1", {
    onEvent: (evt) => events.push(evt),
    onError: (err) => errors.push(err),
  });
  const proc = streamRunner.processes[0];
  proc.kill = () => {
    proc.killed = true;
    return true;
  };
  handle.stop();
  proc.writeStdout('{"after":true}\n');
  proc.emit("error", new Error("late error"));
  await delay(20);
  assert.equal(events.length, 0);
  assert.equal(errors.length, 0);
  let settled = false;
  void handle.done.then(() => {
    settled = true;
  });
  await delay(20);
  assert.equal(settled, false);
  await delay(550);
  assert.equal(settled, true);
});

test("version helper parses semantic versions", () => {
  assert.deepEqual(parseSemver("herdr-core 0.1.23"), [0, 1, 23]);
  assert.equal(versionAtLeast("0.1.23", HC_MIN_VERSION), true);
  assert.equal(versionAtLeast("0.1.22", HC_MIN_VERSION), false);
  assert.equal(versionAtLeast("0.2.0", HC_MIN_VERSION), true);
  assert.equal(versionAtLeast("unknown", HC_MIN_VERSION), false);
  // silence unused import in strict lint environments
  assert.equal(typeof delay, "function");
});
