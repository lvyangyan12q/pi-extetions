import assert from "node:assert/strict";
import os from "node:os";
import { test } from "node:test";
import { displayWidth, stripControlSequences } from "../../_shared/core/display.ts";
import { delay, loadExtensionModule, waitFor } from "./test-utils.ts";

const managerModule = await loadExtensionModule("../manager.ts");
const { MiniSubagentManager, buildTranscript, summarizeToolArgs, TRANSCRIPT_LIMITS } = managerModule;
const { renderAgentWidget, widgetLine, transcriptLines, createAgentsViewerComponent, VIEWER_KEYS } = await loadExtensionModule("../viewer.ts");

function createFakeSession() {
  const listeners: Array<(event: any) => void> = [];
  const pending: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
  const session: any = {
    state: { messages: [] as any[] },
    prompts: [] as string[],
    disposed: false,
    usage: { tokens: 120, contextWindow: 1000, percent: 12 },
    extensionRunner: { emit: async () => {} },
    modelRuntime: { dispose: async () => {} },
    subscribe(listener: (event: any) => void) {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
    emit(event: any) { for (const listener of [...listeners]) listener(event); },
    prompt(text: string) { session.prompts.push(text); return new Promise<void>((resolve, reject) => pending.push({ resolve, reject })); },
    abort: async () => {},
    dispose() { session.disposed = true; },
    getContextUsage() { return session.usage; },
    complete(text = "done") {
      session.state.messages.push({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });
      pending.shift()?.resolve();
    },
    fail(error: unknown) { pending.shift()?.reject(error); },
  };
  return session;
}

function createHarness() {
  const sessions: any[] = [];
  const manager = new MiniSubagentManager({
    readActivePiBotEditScopes: () => [],
    createRuntime: async () => {
      const session = createFakeSession();
      sessions.push(session);
      return { session, modelRuntime: session.modelRuntime, loader: {}, settingsManager: {}, model: { provider: "p", id: "m" }, thinking: "high", guards: {} };
    },
  });
  const parent = { cwd: os.tmpdir(), model: { provider: "p", id: "m" }, thinkingLevel: "high", settings: {}, commands: [] };
  const spawnRunning = async (role: string) => {
    const spawned = manager.spawn({ role, prompt: `task for ${role}`, notify_on_exit: false }, parent);
    await waitFor(() => sessions.some((session) => session.prompts.length > 0 && session.prompts.at(-1) === `task for ${role}`), 2000, `${role} prompt`);
    return { ...spawned, session: sessions.find((session) => session.prompts.at(-1) === `task for ${role}`) };
  };
  return { manager, sessions, parent, spawnRunning };
}

test("tool argument summaries and transcript entries are redacted, single-line and bounded", () => {
  assert.equal(summarizeToolArgs({ command: "curl -s https://example.invalid -H 'Authorization: Bearer abc'" }), "$ curl …");
  assert.equal(summarizeToolArgs({ cmd: "npm test -- --token=abc" }), "$ npm …");
  assert.equal(summarizeToolArgs({ path: "src/a.ts" }), "path=src/a.ts");
  assert.equal(summarizeToolArgs({ pattern: "TODO", api_key: "sk-123456" }), "pattern=TODO");
  assert.equal(summarizeToolArgs({ api_key: "sk-123456", region: "us" }), "api_key=[redacted]");
  assert.equal(summarizeToolArgs({ TOKEN: "abc", x: 1 }), "TOKEN=[redacted]");
  assert.equal(summarizeToolArgs({ password: "hunter2" }), "password=[redacted]");
  assert.equal(summarizeToolArgs({ count: 3 }), "count=3");
  assert.equal(summarizeToolArgs({}), "{}");
  const long = summarizeToolArgs({ path: "x".repeat(300) });
  assert.ok(long.length <= TRANSCRIPT_LIMITS.argChars + 1 && long.endsWith("…"));
  assert.equal(summarizeToolArgs({ command: "weird;rm -rf /" }), "$ …", "a non-program token never reaches the UI");

  const messages = [
    { role: "user", content: "first task\nsecond line" },
    { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "Working on it" }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "git status" } }] },
    { role: "toolResult", toolCallId: "c1", toolName: "bash", isError: false, content: [{ type: "text", text: "nothing to commit" }] },
    { role: "toolResult", toolCallId: "c2", toolName: "edit", isError: true, content: [{ type: "text", text: "TOKEN=abc rejected" }] },
    { role: "user", content: [{ type: "text", text: "part one" }, { type: "image", data: "..." }, { type: "text", text: "part two" }] },
    { role: "bashExecution", content: "ignored" },
  ];
  assert.deepEqual(buildTranscript(messages), [
    { kind: "user", text: "first task second line" },
    { kind: "assistant", text: "Working on it" },
    { kind: "tool_call", name: "bash", text: "$ git …" },
    { kind: "tool_result", name: "bash", isError: false, text: "nothing to commit" },
    { kind: "tool_result", name: "edit", isError: true, text: "TOKEN=[redacted] rejected" },
    { kind: "user", text: "part one part two" },
  ]);
  const many = buildTranscript(Array.from({ length: 60 }, (_, index) => ({ role: "user", content: `u${index}` })));
  assert.equal(many.length, TRANSCRIPT_LIMITS.maxEntries);
  assert.equal(many[0].text, "u20", "only the most recent entries are kept");
  const wide = buildTranscript([{ role: "assistant", content: [{ type: "text", text: "中文".repeat(500) }] }]);
  assert.equal(wide[0].text.includes("\n"), false);
  assert.ok(wide[0].text.length <= TRANSCRIPT_LIMITS.maxEntryChars + 1);
});

test("manager tracks live activity, notifies subscribers, and freezes the transcript before disposing the session", { timeout: 10000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());
  let notified = 0;
  const unsubscribe = h.manager.subscribe(() => { notified++; });
  const { agent_id, session } = await h.spawnRunning("tracker");
  await delay(30); // let the asynchronous run-start notifications settle before counting
  assert.ok(notified >= 2, "spawn and run start both notify");
  assert.equal(h.manager.snapshot().agents[0].activity, "thinking");
  assert.equal(h.manager.inspectTranscript(agent_id).entries.length, 0, "the prompt is not echoed into the live transcript until the session records it");

  const beforeTool = notified;
  session.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "git status" } });
  assert.equal(h.manager.snapshot().agents[0].activity, "tool>bash $ git …");
  assert.ok(notified > beforeTool, "tool start is a visible change");
  const beforeToolEnd = notified;
  session.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: {}, isError: false });
  assert.equal(h.manager.snapshot().agents[0].activity, "idle");
  assert.ok(notified > beforeToolEnd, "tool end is a visible change");
  session.emit({ type: "message_update", message: {}, assistantMessageEvent: { type: "thinking_delta" } });
  assert.equal(h.manager.snapshot().agents[0].activity, "thinking");
  session.emit({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "x" } });
  assert.equal(h.manager.snapshot().agents[0].activity, "writing");
  session.emit({ type: "turn_end" });
  assert.equal(h.manager.snapshot().agents[0].activity, "idle");
  const afterEvents = notified;
  assert.ok(afterEvents >= 8);

  session.state.messages.push(
    { role: "user", content: "task for tracker" },
    { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "git status" } }] },
    { role: "toolResult", toolCallId: "c1", toolName: "bash", isError: false, content: [{ type: "text", text: "clean" }] },
  );
  session.emit({ type: "message_end", message: {} });
  const live = h.manager.inspectTranscript(agent_id);
  assert.equal(live.activity, "idle");
  assert.deepEqual(live.entries.map((entry: any) => entry.kind), ["user", "tool_call", "tool_result"]);
  assert.equal(live.entries[1].text, "$ git …");
  assert.match(live.log, /tool>bash\ntool<bash/);

  await h.manager.close({ agent_id });
  await waitFor(() => session.disposed === true, 2000, "session disposed");
  const archived = h.manager.inspectTranscript(agent_id);
  assert.equal(archived.status, "closed");
  assert.equal(archived.activity, "idle");
  assert.deepEqual(archived.entries, live.entries, "the transcript survives the session it was read from");
  assert.equal(h.manager.snapshot().agents[0].activity, "idle");

  unsubscribe();
  const before = notified;
  const other = await h.spawnRunning("quiet");
  h.sessions[1].emit({ type: "turn_end" });
  assert.equal(notified, before, "unsubscribed listeners hear nothing");
  h.manager.detachCallbacks();
  h.sessions[1].emit({ type: "turn_end" });
  assert.equal(notified, before, "detachCallbacks clears listeners");
  h.manager.subscribe(() => { notified += 100; });
  h.sessions[1].emit({ type: "turn_end" });
  assert.equal(notified, before + 100, "listeners can be re-attached after a session switch");
  h.manager.detachCallbacks();
  assert.equal(other.agent_id.startsWith("agent-"), true);
});

test("widget lists active and resumable agents, hides when idle, and never exceeds the width", () => {
  const agent = (overrides: Record<string, unknown>) => ({ agent_id: "agent-aaaa", status: "running", role: "reviewer", turns: 3, max_turns: 60, elapsed_seconds: 12, activity: "tool>ffgrep pattern=TODO", ...overrides });
  assert.equal(widgetLine(agent({})), "● agent-aaaa [running 3/60t 12s] reviewer · tool>ffgrep pattern=TODO");
  assert.equal(widgetLine(agent({ resumable: true, status: "failed" })).startsWith("◌ agent-aaaa [failed"), true);
  assert.equal(widgetLine(agent({ status: "starting", turns: 0 })).startsWith("○ agent-aaaa [starting 0/60t"), true);
  assert.equal(renderAgentWidget([], 80), undefined);
  assert.equal(renderAgentWidget([agent({ status: "completed" }), agent({ status: "closed" })], 80), undefined, "finished agents do not occupy the editor");
  const lines = renderAgentWidget([agent({ status: "completed" }), agent({}), agent({ agent_id: "agent-bbbb", status: "failed", resumable: true })] as any, 80)!;
  assert.equal(lines.length, 3, "one line per active/resumable agent plus the hint");
  assert.match(lines[0], /^● agent-aaaa /);
  assert.match(lines[1], /^◌ agent-bbbb /);
  assert.equal(lines[2], "/agents view [id]");
  const crowded = renderAgentWidget(Array.from({ length: 6 }, (_, index) => agent({ agent_id: `agent-${index}`, role: "审查与重构" })) as any, 80)!;
  assert.equal(crowded.length, 5);
  assert.equal(crowded.at(-1), "/agents view [id] · +2 more");
  for (const width of [4, 8, 17, 30, 80]) {
    for (const line of renderAgentWidget([agent({ role: "审查与重构，包含 emoji 🚀 和 ANSI \x1b[31mred\x1b[0m" })] as any, width)!) {
      assert.ok(displayWidth(line) <= width, `"${line}" exceeds ${width}`);
      assert.equal(stripControlSequences(line), line, "no control sequences leak into widget lines");
    }
  }
  const colored = renderAgentWidget([agent({})] as any, 80, (kind, text) => `\x1b[3${kind === "dim" ? 2 : 9}m${text}\x1b[0m`)!;
  assert.ok(colored.every((line) => displayWidth(stripControlSequences(line)) <= 80));
});

test("overlay viewer switches tabs, scrolls with auto-follow, re-renders on live events, confirms close, and leaves cleanly", { timeout: 15000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());
  const first = await h.spawnRunning("first");
  for (let index = 1; index <= 20; index++) {
    first.session.state.messages.push({ role: "assistant", content: [{ type: "text", text: `line ${index}` }] });
  }
  const second = await h.spawnRunning("second");
  second.session.state.messages.push({ role: "user", content: "hello" });
  const third = await h.spawnRunning("third");
  third.session.state.messages.push({ role: "user", content: "done task" });
  third.session.complete("all done");
  await waitFor(async () => (await h.manager.status({ agent_id: third.agent_id })).status === "completed", 2000, "third completed");

  let renders = 0;
  const results: unknown[] = [];
  const viewer = createAgentsViewerComponent(h.manager, { tui: { requestRender: () => { renders++; } }, height: 12, throttleMs: 40, done: (result) => results.push(result) });
  t.after(() => viewer.dispose());

  // Tabs: active first, newest first; the selected tab is marked and completed tabs show their status.
  let lines = viewer.render(80);
  assert.equal(lines.length, 12, "render returns exactly the configured height");
  assert.match(lines[0], /^▶ 1 agent-\w+ {3}2 agent-\w+ {3}3 agent-\w+·done$/);
  assert.match(viewer.render(100)[1], new RegExp(`^${second.agent_id} · second · readonly · running · 0/60t · \\d+(\\.\\d+)?s · ctx 120/12% · thinking$`));
  assert.ok(lines[1].endsWith("…"), "the meta line clips instead of wrapping at narrow widths");
  assert.equal(lines.at(-1), "Tab/←→ switch · ↑↓/PgUp/PgDn scroll · G follow · k close · Esc/q back");
  assert.deepEqual(lines.slice(2, 11), ["› hello", ...Array.from({ length: 8 }, () => "")], "a short transcript leaves blank body lines");

  viewer.handleInput(VIEWER_KEYS.tab);
  lines = viewer.render(80);
  assert.match(lines[0], /^1 agent-\w+ {3}▶ 2 /);
  assert.match(lines[1], new RegExp(`^${first.agent_id} · `), "Tab moves to the next tab");
  assert.deepEqual(lines.slice(2, 11), Array.from({ length: 9 }, (_, index) => `  line ${index + 12}`), "auto-follow shows the tail of a long transcript");
  viewer.handleInput(VIEWER_KEYS.shiftTab);
  assert.match(viewer.render(80)[0], /^▶ 1 /);
  viewer.handleInput(VIEWER_KEYS.right);
  assert.match(viewer.render(80)[0], /^1 agent-\w+ {3}▶ 2 /);
  viewer.handleInput(VIEWER_KEYS.left);
  viewer.handleInput(VIEWER_KEYS.left);
  assert.match(viewer.render(80)[0], /^1 agent-\w+ {3}2 agent-\w+ {3}▶ 3 /, "← wraps around to the last tab");
  viewer.handleInput("1");
  assert.match(viewer.render(80)[0], /^▶ 1 /, "digit keys jump to a tab");
  viewer.handleInput("3");
  assert.match(viewer.render(100)[1], new RegExp(`^${third.agent_id} · third · readonly · completed`));
  viewer.handleInput("9");
  assert.match(viewer.render(80)[0], /^1 agent-\w+ {3}2 agent-\w+ {3}▶ 3 /, "out-of-range digits are ignored");

  // Narrow tab bar: the selected tab stays visible behind a leading ellipsis.
  viewer.handleInput("2");
  assert.match(viewer.render(20)[0], /^… ▶ 2 agent-\w+$/, "a tab that no longer fits scrolls the bar");
  assert.match(viewer.render(20)[1], /^agent-\w+ · f\w*…$/);
  assert.match(viewer.render(20).at(-1) ?? "", /^Tab\/←→ switch/);

  // Scrolling on the long transcript.
  viewer.handleInput("2");
  viewer.handleInput(VIEWER_KEYS.up);
  lines = viewer.render(80);
  assert.equal(lines[2], "  line 11", "↑ scrolls one line up");
  viewer.handleInput(VIEWER_KEYS.pageUp);
  lines = viewer.render(80);
  assert.equal(lines[2], "  line 2", "PgUp scrolls a page");
  viewer.handleInput("g");
  assert.equal(viewer.render(80)[2], "  line 1", "g jumps to the top");
  first.session.state.messages.push({ role: "assistant", content: [{ type: "text", text: "line 21" }] });
  const rendersBefore = renders;
  first.session.emit({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "x" } });
  first.session.emit({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "y" } });
  assert.equal(renders, rendersBefore + 1, "the first live event re-renders immediately");
  await delay(70);
  assert.equal(renders, rendersBefore + 2, "events inside the throttle window coalesce into one more render");
  lines = viewer.render(80);
  assert.equal(lines[2], "  line 1", "new output does not yank the view while browsing");
  viewer.handleInput("G");
  lines = viewer.render(80);
  assert.equal(lines[10], "  line 21", "G resumes following at the bottom");
  viewer.handleInput(VIEWER_KEYS.pageDown);
  assert.equal(viewer.render(80)[10], "  line 21", "PgDn at the bottom stays there");

  // Width and height safety with and without color.
  for (const width of [12, 24, 40, 80, 120]) {
    for (const line of viewer.render(width)) assert.ok(displayWidth(line) <= width, `"${line}" exceeds ${width}`);
    assert.equal(viewer.render(width).length, 12);
  }
  const coloredViewer = createAgentsViewerComponent(h.manager, {
    focusId: second.agent_id,
    tui: { terminal: { rows: 30 } },
    colorize: (kind, text) => `\x1b[${kind === "error" ? 31 : kind === "accent" ? 36 : 90}m${text}\x1b[0m`,
    done: (result) => results.push(result),
  });
  h.manager.send({ agent_id: second.agent_id, max_turns: 5 });
  h.sessions[1].emit({ type: "tool_execution_start", toolCallId: "c", toolName: "ffgrep", args: { pattern: "TODO" } });
  const colored = coloredViewer.render(100);
  assert.equal(colored.length, 28, "height follows terminal rows minus the overlay margin");
  for (const line of colored) assert.ok(displayWidth(stripControlSequences(line)) <= 100);
  assert.match(stripControlSequences(colored[0]), /^▶ 1 /, "focusId selects the requested agent");
  assert.match(stripControlSequences(colored[1]), / 0\/5t · \d+(\.\d+)?s · ctx 120\/12% · tool>ffgrep pattern=TODO$/, "a live max_turns raise and tool activity show up in the meta bar");
  assert.ok(coloredViewer.render(100) === colored, "unchanged renders reuse the cached array");
  coloredViewer.invalidate();
  assert.ok(coloredViewer.render(100) !== colored, "invalidate drops the cache");
  coloredViewer.dispose();

  // Close confirmation: n cancels, y closes the selected agent through the manager.
  viewer.handleInput("2");
  viewer.handleInput("k");
  assert.equal(viewer.render(80).at(-1), `Close ${first.agent_id}? (y/n)`);
  viewer.handleInput(VIEWER_KEYS.escape);
  assert.match(viewer.render(80).at(-1) ?? "", /^Tab\/←→ switch/, "Esc inside the confirmation only cancels it");
  viewer.handleInput("k");
  viewer.handleInput("n");
  assert.match(viewer.render(80).at(-1) ?? "", /^Tab\/←→ switch/);
  viewer.handleInput("k");
  viewer.handleInput("y");
  await waitFor(async () => (await h.manager.status({ agent_id: first.agent_id })).status === "closed", 2000, "first closed");
  assert.equal(first.session.disposed, true);
  lines = viewer.render(80);
  assert.match(lines[0], /^1 agent-\w+ {3}2 agent-\w+·done {3}▶ 3 agent-\w+·closed$/, "closed agents sink below finished ones; the selection follows the agent");
  assert.match(lines[1], new RegExp(`^${first.agent_id} · .*closed`));

  // Leaving: q, Esc, and Ghostty/Kitty CSI-u sequences report the selected agent; key releases are ignored.
  viewer.handleInput("q");
  viewer.handleInput(VIEWER_KEYS.escape);
  viewer.handleInput("\x1b[27u");
  viewer.handleInput("\x1b[27;1:3u"); // Kitty key release must be ignored
  assert.deepEqual(results, [{ agent_id: first.agent_id }, { agent_id: first.agent_id }, { agent_id: first.agent_id }]);
  await delay(70);
  const rendersAfterClose = renders;
  second.session.emit({ type: "turn_end" });
  assert.equal(renders, rendersAfterClose + 1, "a viewer still renders until it is disposed");
  await delay(70);
  viewer.dispose();
  viewer.dispose();
  second.session.emit({ type: "turn_end" });
  second.session.emit({ type: "turn_end" });
  await delay(70);
  assert.equal(renders, rendersAfterClose + 1, "dispose unsubscribes and clears the throttle timer");
  viewer.handleInput(VIEWER_KEYS.tab);
  assert.equal(results.length, 3, "input after dispose is ignored");

  const tall = createAgentsViewerComponent(h.manager, { done: (result) => results.push(result) });
  const tallLines = tall.render(80);
  assert.equal(tallLines.length, 24, "default height without terminal rows");
  assert.match(tallLines[1], new RegExp(`^${second.agent_id} · second · readonly · running · \\d+/5t`));
  tall.handleInput("q");
  assert.deepEqual(results.at(-1), { agent_id: second.agent_id });
  tall.dispose();

  const vacant = new MiniSubagentManager({ readActivePiBotEditScopes: () => [], createRuntime: async () => { throw new Error("unused"); } });
  t.after(() => vacant.shutdown());
  const empty = createAgentsViewerComponent(vacant, { done: (result) => results.push(result) });
  assert.equal(empty.render(80)[1], "-", "no agents renders an empty meta bar");
  assert.equal(empty.render(80)[2], "");
  empty.handleInput("k");
  assert.match(empty.render(80).at(-1) ?? "", /^Tab\/←→ switch/, "close is meaningless without agents");
  empty.handleInput(VIEWER_KEYS.escape);
  assert.deepEqual(results.at(-1), { agent_id: undefined });
  empty.dispose();
});

test("the viewer redacts secrets in error lines and binds a close confirmation to one agent_id", { timeout: 20000 }, async (t) => {
  const h = createHarness();
  t.after(() => h.manager.shutdown());
  const settled = async (id: string, status: string) => waitFor(async () => (await h.manager.status({ agent_id: id })).status === status, 2000, `${id} ${status}`);

  // A failed run's error reaches the screen only through redact().
  const leaking = await h.spawnRunning("leaking");
  leaking.session.fail(new Error("request failed: Authorization: Bearer abc.def-ghi (token=hunter2)"));
  await settled(leaking.agent_id, "failed");
  const failedViewer = createAgentsViewerComponent(h.manager, { focusId: leaking.agent_id });
  const failedLines = failedViewer.render(100);
  assert.match(failedLines[2] ?? "", /^error: .*Bearer \[redacted\]/);
  assert.doesNotMatch(failedLines.join("\n"), /abc\.def|hunter2/);
  failedViewer.dispose();

  // Twelve finished agents fill the history (slots free up as each run completes); the first one is the eviction candidate.
  const finished = [leaking];
  for (let index = 1; index < 12; index++) {
    const agent = await h.spawnRunning(`filler-${index}`);
    agent.session.complete("done");
    await settled(agent.agent_id, "completed");
    finished.push(agent);
  }
  const victim = finished[0];
  const viewer = createAgentsViewerComponent(h.manager, { focusId: victim.agent_id, throttleMs: 10 });
  t.after(() => viewer.dispose());
  viewer.handleInput("k");
  assert.equal(viewer.render(80).at(-1), `Close ${victim.agent_id}? (y/n)`);

  // The confirmed agent is evicted by the 13th spawn while the prompt is up: the confirmation cancels itself and y closes nothing.
  const newcomer = await h.spawnRunning("newcomer");
  await waitFor(() => !(h.manager.snapshot().agents ?? []).some((agent: any) => agent.agent_id === victim.agent_id), 2000, "victim evicted");
  await delay(60);
  assert.match(viewer.render(80).at(-1) ?? "", /^Tab\/←→ switch/, "confirmation cancelled once its target disappeared");
  viewer.handleInput("y");
  await delay(60);
  const afterY = (await h.manager.status({})).agents as Array<{ agent_id: string; status: string }>;
  assert.equal(afterY.length, 12);
  assert.ok(afterY.every((agent) => agent.status !== "closed"), "y after the eviction closed no agent");
  assert.ok(afterY.some((agent) => agent.agent_id === newcomer.agent_id && agent.status === "running"), "the new selection is untouched");

  // While the target is alive the confirmation survives unrelated events, and y closes exactly that agent.
  viewer.handleInput("k");
  const bound = viewer.render(80).at(-1)!;
  assert.match(bound, /^Close agent-/);
  const boundId = bound.slice("Close ".length, -"? (y/n)".length);
  newcomer.session.emit({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "x" } });
  await delay(60);
  assert.equal(viewer.render(80).at(-1), bound, "unrelated events keep the confirmation");
  viewer.handleInput("y");
  await settled(boundId, "closed");
});

test("transcript lines render every entry kind and the log/diff tails within the width", () => {
  const lines = transcriptLines({
    entries: [
      { kind: "user", text: "fix\nthe bug" },
      { kind: "assistant", text: "中文 answer" },
      { kind: "tool_call", name: "edit", text: "path=src/a.ts" },
      { kind: "tool_result", name: "edit", isError: true, text: "permission denied" },
    ],
    log: Array.from({ length: 20 }, (_, index) => `tool<t${index}`).join("\n"),
    diff_stat: " 2 files changed, 3 insertions(+)\n 1 deletion(-)",
  }, 20);
  assert.deepEqual(lines.slice(0, 4), ["› fix the bug", "  中文 answer", "⚙ edit path=src/a.ts", "  ↳ ERR [edit] perm…"]);
  assert.equal(lines[4], "── log ──");
  assert.deepEqual(lines.slice(5, 15), Array.from({ length: 10 }, (_, index) => `  tool<t${index + 10}`));
  assert.deepEqual(lines.slice(15), ["── diff ──", " 2 files changed, 3…", " 1 deletion(-)"]);
  for (const line of lines) assert.ok(displayWidth(line) <= 20, `"${line}" exceeds 20`);
});
