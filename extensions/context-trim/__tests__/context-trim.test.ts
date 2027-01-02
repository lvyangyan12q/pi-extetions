import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { utf8ByteLength } from "../../_shared/core/utf8.ts";
import { ContextTrimmer, CONTEXT_TRIM_LIMITS, buildPlaceholder, formatBytes } from "../trimmer.ts";
import { analyzeContext, extractAssistantUsage, formatContextReport, formatUsageStatus, createContextViewerComponent } from "../viewer.ts";
import { loadExtensionModule, piRoot } from "./test-utils.ts";

type Message = Record<string, unknown>;
type ResultExtra = Partial<{ toolCallId: string | undefined; toolName: string; isError: boolean; timestamp: number }>;
let seq = 0;
function result(text: string, extra: ResultExtra = {}): Message {
  const message: Message = { role: "toolResult", toolName: extra.toolName ?? "read", content: [{ type: "text", text }] };
  if (!("toolCallId" in extra)) message.toolCallId = `call-${seq++}`;
  else if (extra.toolCallId !== undefined) message.toolCallId = extra.toolCallId;
  if (extra.isError !== undefined) message.isError = extra.isError;
  if (extra.timestamp !== undefined) message.timestamp = extra.timestamp;
  return message;
}
const big = (bytes: number, seed: number) => `#${seed} `.padEnd(bytes, "x");
const placeholder = (seed: number, bytes = 5000) =>
  `[context-trim: trimmed read output (${bytes}B -> 550B; full output remains in session log)]\n${big(bytes, seed).slice(0, 300)}\n... (${bytes - 550}B omitted) ...\n${"x".repeat(250)}`;
const user = (text = "question"): Message => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
const assistant = (text = "done"): Message => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 2 });
/** A transcript whose tool results are all `bytes` long; the last 8 results are protected, earlier ones are "early". */
const transcript = (results: number, bytes = 5000) => {
  const messages: Message[] = [user()];
  for (let index = 0; index < results; index++) messages.push(result(big(bytes, index)));
  messages.push(assistant());
  return messages;
};
const textOf = (message: Message) => (message.content as Array<{ text?: string }>)[0].text ?? "";
const contentBytes = (messages: unknown[]) => JSON.stringify(messages.map((message) => (message as Message).content));
/** Bytes a 5000 B entry really saves: the original minus the whole placeholder text. */
const PLACEHOLDER_BYTES = utf8ByteLength(placeholder(0));
const SAVED_PER_ENTRY = 5000 - PLACEHOLDER_BYTES;

test("below the batch threshold nothing changes; after one batch every turn renders byte-identical placeholders and never mutates input", () => {
  const trimmer = new ContextTrimmer();
  const messages = transcript(13);
  const before = structuredClone(messages);
  const idle = trimmer.trim(messages);
  assert.equal(idle.messages, undefined, "5 early outputs (< 6, 25 KB < 32 KB) are left alone");
  assert.equal(idle.newlyFrozen, 0);
  assert.equal(idle.stats.pendingCount, 5);
  assert.equal(idle.stats.pendingBytes, 5 * 5000);
  assert.deepEqual(messages, before, "input is never mutated");

  // A 6th early output crosses the count threshold: the whole batch is frozen at once.
  const grown = [...messages.slice(0, -1), result(big(5000, 99)), assistant()];
  const grownBefore = structuredClone(grown);
  const first = trimmer.trim(grown);
  assert.equal(first.newlyFrozen, 6);
  assert.equal(first.stats.trimmedCount, 6);
  assert.equal(first.stats.pendingCount, 0);
  assert.equal(first.stats.savedBytes, 6 * SAVED_PER_ENTRY, "savings subtract the whole placeholder, not just head + tail");
  assert.equal(PLACEHOLDER_BYTES, utf8ByteLength(buildPlaceholder("read", big(5000, 0), 5000, false, CONTEXT_TRIM_LIMITS)));
  assert.ok(SAVED_PER_ENTRY < 5000 - 550 && SAVED_PER_ENTRY > 4000);
  assert.deepEqual(grown, grownBefore, "input is never mutated");
  assert.equal(first.messages!.length, grown.length);
  assert.equal(first.messages![0], grown[0], "untouched messages are shared by reference");
  for (let index = 1; index <= 6; index++) {
    assert.notEqual(first.messages![index], grown[index], `trimmed message ${index} is a new object`);
    assert.equal(textOf(first.messages![index] as Message), placeholder(index - 1));
  }
  for (let index = 7; index < grown.length; index++) assert.equal(first.messages![index], grown[index], `protected index ${index}`);

  // Next turn: a fresh clone of the same transcript yields the exact same bytes.
  const second = trimmer.trim(structuredClone(grown));
  assert.equal(second.newlyFrozen, 0);
  assert.equal(contentBytes(second.messages!), contentBytes(first.messages!));

  // One more result later the prefix is still identical; the newcomer only joins the next batch.
  const grown2 = [...grown.slice(0, -1), result(big(5000, 100)), assistant()];
  const third = trimmer.trim(grown2);
  assert.equal(third.newlyFrozen, 0, "1 pending output does not start a new batch");
  assert.equal(third.stats.pendingCount, 1);
  assert.equal(contentBytes(third.messages!.slice(0, 7)), contentBytes(first.messages!.slice(0, 7)), "frozen prefix is byte-stable");
  assert.equal(third.messages![7], grown2[7], "the pending early output keeps its original text");
  for (let index = 8; index < grown2.length; index++) assert.equal(third.messages![index], grown2[index]);
});

test("the protection window, the minimum size and both batch triggers decide what gets frozen", () => {
  assert.deepEqual(
    { ...CONTEXT_TRIM_LIMITS },
    { keepRecentToolResults: 8, minBytesToTrim: 4096, batchTriggerBytes: 32 * 1024, batchTriggerCount: 6, minTurnsBetweenBatches: 4, emergencyBytes: 128 * 1024, normalHeadBytes: 300, normalTailBytes: 250, errorHeadBytes: 550, errorTailBytes: 450, compactionReminderAt: 3 },
  );

  // 10 results: only the first 2 are early; no trigger.
  const trimmer = new ContextTrimmer();
  const idle = trimmer.trim(transcript(10));
  assert.equal(idle.messages, undefined);
  assert.equal(idle.stats.pendingCount, 2);

  // Byte trigger: 2 early outputs of 20 KB each exceed 32 KB, so a batch of two is frozen.
  const heavy = transcript(10, 20 * 1024);
  const byBytes = new ContextTrimmer().trim(heavy)!;
  assert.equal(byBytes.newlyFrozen, 2);
  assert.equal(byBytes.stats.trimmedCount, 2);
  assert.match(textOf(byBytes.messages![1] as Message), /^\[context-trim: trimmed read output \(20480B -> 550B;/);
  assert.equal(byBytes.messages![3], heavy[3], "the 3rd result is inside the protection window");

  // Minimum size: 4095 bytes never counts, exactly 4096 does.
  assert.equal(new ContextTrimmer().trim(transcript(13, 4095)).stats.pendingCount, 0, "4095B outputs are never candidates");
  assert.equal(new ContextTrimmer().trim(transcript(14, 4096)).newlyFrozen, 6, "4096B outputs count (14 results -> 6 early)");

  // Small outputs among the early ones neither count nor block a batch.
  const mixed = [user(), ...Array.from({ length: 14 }, (_, index) => result(big(index % 2 === 0 ? 5000 : 2000, index))), assistant()];
  const mixedResult = new ContextTrimmer().trim(mixed);
  assert.equal(mixedResult.stats.pendingCount, 3, "only the 3 large early outputs are candidates");
  assert.equal(mixedResult.newlyFrozen, 0);
  assert.equal(mixedResult.messages, undefined);
});

test("consecutive large outputs wait for the batch cooldown and freeze together; only a big backlog jumps the queue", () => {
  const trimmer = new ContextTrimmer();
  // One 40 KB early output (freezes alone on the first request: no cooldown for the first batch) followed by 8
  // small protected results; insertEarly() adds another early output in front of the protected window.
  const history: Message[] = [user(), result(big(40 * 1024, 1)), ...Array.from({ length: 8 }, (_, index) => result(big(2000, index))), assistant()];
  const insertEarly = (seed: number, bytes = 28 * 1024) => history.splice(history.length - 9, 0, result(big(bytes, seed)));
  let pass = trimmer.trim(history);
  assert.equal(pass.newlyFrozen, 1, "first batch: no cooldown");
  assert.match(textOf(pass.messages![1] as Message), /^\[context-trim: trimmed read output \(40960B -> 550B;/);
  const expectedPrefix = contentBytes(pass.messages!.slice(0, 2));

  // Requests 2-5: one more 28 KB early output appears each time. Two of them already exceed the 32 KB trigger,
  // but nothing freezes until 4 more requests have passed; the prefix stays byte-stable meanwhile.
  for (let step = 0; step < 4; step++) {
    insertEarly(10 + step);
    pass = trimmer.trim(history);
    assert.equal(pass.newlyFrozen, 0, `request ${step + 2}: cooldown`);
    assert.equal(pass.stats.pendingCount, step + 1);
    assert.equal(pass.messages!.length, history.length);
    assert.equal(contentBytes(pass.messages!.slice(0, 2)), expectedPrefix, "frozen prefix stays byte-stable");
    for (let position = 2; position <= 2 + step; position++) {
      assert.equal(pass.messages![position], history[position], `pending output ${position} keeps its original text`);
    }
  }
  // Request 6: the cooldown is over and all 4 pending outputs join one batch.
  insertEarly(14);
  pass = trimmer.trim(history);
  assert.equal(pass.newlyFrozen, 5, "all waiting outputs freeze in one batch");
  assert.equal(pass.stats.trimmedCount, 6);
  assert.equal(pass.stats.pendingCount, 0);
  assert.equal(contentBytes(pass.messages!.slice(0, 2)), expectedPrefix, "the earlier batch is untouched");
  for (let position = 2; position <= 6; position++) assert.match(textOf(pass.messages![position] as Message), /^\[context-trim: trimmed read output \(28672B -> 550B;/);

  // Emergency: 140 KB of pending bytes freeze right away during the cooldown...
  insertEarly(20, 70 * 1024);
  insertEarly(21, 70 * 1024);
  pass = trimmer.trim(history);
  assert.equal(pass.newlyFrozen, 2, "140 KB pending: immediate");
  // ...while 70 KB alone has to wait for the cooldown.
  insertEarly(22, 70 * 1024);
  pass = trimmer.trim(history);
  assert.equal(pass.newlyFrozen, 0, "70 KB pending waits for the cooldown");
  assert.equal(pass.stats.pendingBytes, 70 * 1024);
  // `now` skips the cooldown and restarts it.
  assert.equal(trimmer.freezePending(), 1);
  pass = trimmer.trim(history);
  assert.equal(pass.newlyFrozen, 0);
  assert.match(textOf(pass.messages![9] as Message), /71680B -> 550B/);
});

test("failed results keep a larger head and tail, UTF-8 is never split, and image blocks survive", () => {
  const limits = CONTEXT_TRIM_LIMITS;
  const output = `${"E".repeat(600)}${"y".repeat(9000)}`;
  const failed = buildPlaceholder("bash", output, utf8ByteLength(output), true, limits);
  assert.match(failed, /^\[context-trim: trimmed bash output \(9600B -> 1000B; full output remains in session log\)\]\nE{550}\n... \(8600B omitted\) \.\.\.\ny{450}$/);
  const normal = buildPlaceholder("bash", output, utf8ByteLength(output), false, limits);
  assert.match(normal, /^\[context-trim: trimmed bash output \(9600B -> 550B; full output remains in session log\)\]\nE{300}\n... \(9050B omitted\) \.\.\.\ny{250}$/);

  // Chinese (3 bytes) and emoji (4 bytes): clips land on character boundaries.
  const cjk = `${"中".repeat(1000)}🙂${"文".repeat(1000)}`;
  const cjkTrimmed = buildPlaceholder("read", cjk, utf8ByteLength(cjk), true, limits);
  const [, head, marker, tail] = cjkTrimmed.split("\n");
  assert.ok(!cjkTrimmed.includes("\uFFFD"), "no replacement characters");
  assert.ok(cjk.startsWith(head!), "head is a prefix");
  assert.ok(cjk.endsWith(tail!), "tail is a suffix");
  assert.ok(utf8ByteLength(head!) <= limits.errorHeadBytes);
  assert.ok(utf8ByteLength(tail!) <= limits.errorTailBytes);
  assert.equal(utf8ByteLength(head!) % 3, 0, "whole characters only");
  assert.equal(utf8ByteLength(tail!), 450);
  assert.equal(marker, "... (5005B omitted) ...");
  // The emoji itself is a boundary too: 550 bytes of a 4-byte-only string keeps 137 whole emoji.
  const emoji = "🙂".repeat(1000);
  const emojiHead = buildPlaceholder("read", emoji, utf8ByteLength(emoji), true, limits).split("\n")[1]!;
  assert.equal(utf8ByteLength(emojiHead), 548);
  assert.ok(emoji.startsWith(emojiHead));

  // Images and other non-text blocks are kept by reference; the placeholder takes the first text block's place.
  const image = { type: "image", data: "AAAA", mimeType: "image/png" };
  const messages: Message[] = [user()];
  for (let index = 0; index < 14; index++) {
    const text = { type: "text", text: big(5000, index) };
    messages.push({ role: "toolResult", toolCallId: `img-${index}`, toolName: "read", isError: false, content: index % 2 === 0 ? [image, text] : [text, image] });
  }
  messages.push(assistant());
  const trimmed = new ContextTrimmer().trim(messages)!;
  assert.equal(trimmed.newlyFrozen, 6);
  assert.equal((trimmed.messages![1] as Message).content[0], image, "image first: kept in place");
  assert.match(((trimmed.messages![1] as Message).content[1] as { text: string }).text, /^\[context-trim: trimmed read output/);
  assert.equal((trimmed.messages![2] as Message).content[1], image, "image last: kept in place");
  assert.match(textOf(trimmed.messages![2] as Message), /^\[context-trim: trimmed read output/);
  assert.equal((trimmed.messages![1] as Message).toolCallId, "img-0", "other fields are carried over");
  // Image-only results are never candidates.
  const imageOnly: Message[] = [user(), ...Array.from({ length: 14 }, (_, index) => ({ role: "toolResult", toolCallId: `only-${index}`, toolName: "screenshot", content: [image], isError: false })), assistant()];
  assert.equal(new ContextTrimmer().trim(imageOnly).messages, undefined);
});

test("results without a toolCallId use a stable fingerprint that separates same-size siblings", () => {
  const noId = (name: string, timestamp: number, bytes: number) => result(big(bytes, timestamp), { toolCallId: undefined, toolName: name, timestamp });
  const trimmer = new ContextTrimmer();
  const messages: Message[] = [user(), ...Array.from({ length: 6 }, (_, index) => noId("bash", 1000 + index, 5000)), ...Array.from({ length: 8 }, (_, index) => result(big(5000, 50 + index))), assistant()];
  const first = trimmer.trim(messages)!;
  assert.equal(first.newlyFrozen, 6);
  assert.equal(contentBytes(trimmer.trim(structuredClone(messages)).messages!), contentBytes(first.messages!), "fingerprinted entries stay frozen");
  // Same toolName and timestamp but different sizes are different entries; identical size/timestamp/text siblings
  // without toolCallId also stay distinct so 6x4096B still reaches the batch count trigger.
  const twins = new ContextTrimmer();
  twins.trim([user(), noId("bash", 7, 5000), noId("bash", 7, 6000), ...Array.from({ length: 8 }, (_, index) => result(big(5000, index))), assistant()]);
  assert.equal(twins.status().stats.pendingCount, 2);
  const sixSame = new ContextTrimmer();
  const identical = Array.from({ length: 6 }, () => result("A".repeat(4096), { toolCallId: undefined, toolName: "bash", timestamp: 999 }));
  const sixPass = sixSame.trim([user(), ...identical, ...Array.from({ length: 8 }, (_, index) => result(big(4096, index))), assistant()]);
  assert.equal(sixPass.newlyFrozen, 6, "6 keyless siblings with identical tool/timestamp/size all count distinctly and trigger batch");
  assert.equal(sixPass.stats.trimmedCount, 6);
});

test("compaction clears the frozen set, counts automatic and manual runs separately, and nudges at the third automatic one", () => {
  const trimmer = new ContextTrimmer();
  trimmer.trim(transcript(14));
  assert.equal(trimmer.status().frozenCount, 6);
  assert.equal(trimmer.onCompacted(false), undefined);
  assert.equal(trimmer.status().frozenCount, 0);
  assert.equal(trimmer.onCompacted(true), undefined, "manual compactions never nudge");
  assert.deepEqual([trimmer.status().compactionCount, trimmer.status().manualCompactions], [1, 1]);
  assert.equal(trimmer.onCompacted(false), undefined);
  assert.equal(trimmer.onCompacted(false), "本会话已自动压缩 3 次，建议完成当前阶段后 /new 开干净会话");
  assert.match(trimmer.onCompacted(false)!, /已自动压缩 4 次/, "keeps nudging afterwards");
  trimmer.clearSession();
  assert.deepEqual(trimmer.status(), { enabled: true, frozenCount: 0, ignoredCount: 0, stats: { trimmedCount: 0, savedBytes: 0, pendingCount: 0, pendingBytes: 0 }, compactionCount: 0, manualCompactions: 0 });
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(32 * 1024), "32.0 KB");
  assert.equal(formatBytes(3 * 1024 * 1024), "3.0 MB");
});

test("reset keeps the originals until now, compaction or a branch switch; a branch switch drops everything but the toggle and counters", () => {
  const trimmer = new ContextTrimmer();
  const messages = transcript(15); // 7 early: one batch
  const first = trimmer.trim(messages)!;
  assert.equal(first.newlyFrozen, 7);
  assert.equal(first.stats.pendingCount, 0);

  // reset(): the frozen batch and the pending entry return to their originals and stay there, request after request.
  assert.equal(trimmer.reset(), 7);
  assert.deepEqual({ frozen: trimmer.status().frozenCount, ignored: trimmer.status().ignoredCount }, { frozen: 0, ignored: 7 });
  for (let request = 0; request < 6; request++) {
    const pass = trimmer.trim(structuredClone(messages));
    assert.equal(pass.messages, undefined, `request ${request + 1} after reset: full originals, nothing re-frozen`);
    assert.equal(pass.newlyFrozen, 0);
    assert.equal(pass.stats.pendingCount, 0, "ignored entries are not pending either");
  }
  // A new large output is not ignored and freezes on its own once the thresholds are met.
  const grown = [...messages.slice(0, -1), ...Array.from({ length: 5 }, (_, index) => result(big(5000, 200 + index))), assistant()];
  const pass = trimmer.trim(grown);
  assert.equal(pass.newlyFrozen, 0, "5 new early outputs (25 KB) stay below the triggers");

  // `now` lifts the ignore list and freezes every early candidate, including the ignored ones.
  assert.equal(trimmer.freezePending(), 12, "7 ignored + 5 new");
  const afterNow = trimmer.trim(structuredClone(grown))!;
  assert.equal(afterNow.stats.trimmedCount, 12);
  assert.equal(trimmer.status().ignoredCount, 0);
  assert.equal(textOf(afterNow.messages![1] as Message), placeholder(0));

  // Branch switch: frozen, pending, ignored and stats are dropped; enabled and compaction counters survive.
  trimmer.reset();
  trimmer.setEnabled(false);
  trimmer.onCompacted(false);
  trimmer.onBranchSwitch();
  assert.deepEqual(trimmer.status(), { enabled: false, frozenCount: 0, ignoredCount: 0, stats: { trimmedCount: 0, savedBytes: 0, pendingCount: 0, pendingBytes: 0 }, compactionCount: 1, manualCompactions: 0 });
  trimmer.setEnabled(true);
  assert.equal(trimmer.trim(structuredClone(messages)).newlyFrozen, 7, "a fresh first batch on the new branch needs no cooldown");
});

test("/context-trim subcommands drive the session toggle, immediate freeze, reset, status bar, branch switch and compaction reminder", async () => {
  const mod = await loadExtensionModule("../index.ts");
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const commands = new Map<string, any>();
  const notices: Array<{ text: string; level: string }> = [];
  const statuses: Array<[string, string | undefined]> = [];
  const pi: any = {
    on(event: string, handler: any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand(name: string, definition: any) { commands.set(name, definition); },
  };
  mod.default(pi);
  assert.deepEqual([...handlers.keys()].sort(), ["agent_end", "agent_start", "context", "message_end", "session_compact", "session_shutdown", "session_start", "session_tree"]);
  assert.deepEqual([...commands.keys()].sort(), ["context", "context-trim", "context-view"]);
  assert.equal(mod.default.length, 1, "no mandatory options");
  const ctx: any = {
    hasUI: true,
    ui: {
      notify(text: string, level: string) { notices.push({ text, level }); },
      setStatus(key: string, text: string | undefined) { statuses.push([key, text]); },
    },
  };
  const fire = async (event: string, payload: Record<string, unknown> = {}, context = ctx) => {
    const results: unknown[] = [];
    for (const handler of handlers.get(event) ?? []) results.push(await handler({ type: event, ...payload }, context));
    return results[0];
  };
  const command = async (args: string) => { await commands.get("context-trim").handler(args, ctx); return notices.at(-1)!; };
  const lastStatus = () => statuses.filter(([key]) => key === "context-trim").at(-1)?.[1];
  const labels = () => statuses.filter(([key, text]) => key === "context-trim" && text !== undefined);

  await fire("session_start", { reason: "startup" });
  assert.equal(lastStatus(), undefined);
  assert.match((await command("")).text, /^context-trim: 已启用 · 已裁剪 0 条（本请求节省 0 B） · 待触发 0 条 \/ 0 B · 本会话自动压缩 0 次$/);
  assert.equal((await command("status extra")).level, "info");

  // First batch: the context hook returns trimmed messages and the status bar gets one short label.
  const messages = transcript(14);
  const before = structuredClone(messages);
  assert.ok((await fire("context", { messages })).messages, "returns { messages } for the host");
  assert.deepEqual(messages, before, "input never mutated");
  assert.equal(lastStatus(), `✂ 6 条 −${formatBytes(6 * SAVED_PER_ENTRY)}`);
  assert.equal(labels().length, 1, "one status update per batch, not per turn");
  assert.ok((await fire("context", { messages: structuredClone(messages) })).messages);
  assert.equal(labels().length, 1, "a steady frozen set does not touch the status bar");
  assert.match((await command("status")).text, new RegExp(`^context-trim: 已启用 · 已裁剪 6 条（本请求节省 ${formatBytes(6 * SAVED_PER_ENTRY)}） · 待触发 0 条 / 0 B · 本会话自动压缩 0 次$`));

  // Pause: originals come back (and the usage rebounds, as the notice says); stats show 0 trimmed/saved while
  // paused, candidates still refresh for `now`, and resume re-syncs the status bar on the next request.
  assert.match((await command("off")).text, /^context-trim: 已暂停微压缩，下一次 LLM 请求恢复完整原文（已冻结 6 条保留，\/context-trim on 恢复）。注意：已裁剪条目会立刻回到上下文，占用随之回涨$/);
  assert.equal(lastStatus(), undefined);
  assert.equal(await fire("context", { messages: structuredClone(messages) }), undefined);
  assert.match((await command("status")).text, /^context-trim: 已暂停 · 已裁剪 0 条（本请求节省 0 B） · 待触发 0 条 \/ 0 B/);
  assert.match((await command("on")).text, /已开启微压缩（沿用已冻结的 6 条）/);
  assert.ok((await fire("context", { messages: structuredClone(messages) })).messages);
  assert.equal(lastStatus(), `✂ 6 条 −${formatBytes(6 * SAVED_PER_ENTRY)}`, "resuming re-syncs the status bar on the next request");

  // A new early output only joins the next batch unless `now` freezes it (and `now` refreshes the status bar).
  const grown = [...messages.slice(0, -1), result(big(5000, 77)), assistant()];
  const pendingPass = (await fire("context", { messages: grown })).messages;
  assert.equal(pendingPass.length, grown.length);
  assert.equal(pendingPass[7], grown[7], "the newcomer keeps its original text until the next batch");
  assert.match((await command("status")).text, /待触发 1 条 \/ 4\.9 KB/);
  assert.match((await command("now")).text, /^context-trim: 已立即冻结 1 条早期大输出，下一次 LLM 请求生效$/);
  assert.equal(textOf((await fire("context", { messages: structuredClone(grown) })).messages[7]), placeholder(6), "the 7th early output joins via now");
  assert.equal(lastStatus(), `✂ 7 条 −${formatBytes(7 * SAVED_PER_ENTRY)}`, "`now` updates the status bar on the next request");
  assert.match((await command("status")).text, /已裁剪 7 条/);
  assert.match((await command("now")).text, /^context-trim: 当前没有可新增冻结的早期大输出$/);

  // While paused, a newer early message still refreshes candidates so `now` sees it instead of stale history,
  // and `now` honestly warns that trimming is currently paused until `/context-trim on`.
  const grownAgain = [...grown.slice(0, -1), result(big(5000, 88)), assistant()];
  await command("off");
  assert.equal(await fire("context", { messages: structuredClone(grownAgain) }), undefined);
  assert.match((await command("now")).text, /^context-trim: 已冻结 1 条早期大输出（当前已暂停，\/context-trim on 恢复后在下一次 LLM 请求生效）$/);
  await command("on");
  assert.equal(textOf((await fire("context", { messages: structuredClone(grownAgain) })).messages[8]), placeholder(7), "candidate discovered while paused freezes via now");
  assert.equal(lastStatus(), `✂ 8 条 −${formatBytes(8 * SAVED_PER_ENTRY)}`);

  // `reset` restores the originals and keeps them; the same transcript is not re-frozen afterwards.
  assert.match((await command("reset")).text, /^context-trim: 已清空冻结集合（8 条恢复完整原文并保持不裁剪，直到 \/context-trim now、自动压缩或切换分支）；会话日志从未被改写$/);
  assert.equal(lastStatus(), undefined);
  for (let request = 0; request < 3; request++) {
    assert.equal(await fire("context", { messages: structuredClone(grownAgain) }), undefined, "originals stay after reset");
  }
  assert.equal(lastStatus(), undefined);
  assert.match((await command("status")).text, /^context-trim: 已启用 · 已裁剪 0 条（本请求节省 0 B） · 待触发 0 条 \/ 0 B · 已保留原文 8 条 · 本会话自动压缩 0 次$/);
  // Other transcripts are unaffected by the ignore list.
  assert.equal(await fire("context", { messages: transcript(10) }), undefined, "2 early outputs stay below the triggers");

  // A branch switch (/tree) is a different conversation: frozen, pending and ignored sets are dropped, counters stay.
  await fire("session_tree", { newLeafId: "leaf-2", oldLeafId: "leaf-1" });
  assert.match((await command("status")).text, /^context-trim: 已启用 · 已裁剪 0 条（本请求节省 0 B） · 待触发 0 条 \/ 0 B · 本会话自动压缩 0 次$/);
  assert.ok((await fire("context", { messages: structuredClone(grown) })).messages, "the ignore list is gone: the same transcript is trimmed as a fresh first batch");
  assert.match((await command("bogus")).text, /^Usage: \/context-trim \[status\|view\|on\|off\|now\|reset\]$/);
  assert.equal(notices.at(-1)!.level, "warning");

  // Compaction: frozen set cleared, status bar cleared, reminder from the third automatic compaction only.
  assert.ok(lastStatus());
  let noticesBefore = notices.length;
  assert.equal(await fire("session_compact", { reason: "threshold" }), undefined);
  assert.equal(lastStatus(), undefined);
  assert.equal(notices.length, noticesBefore, "first compaction: no reminder");
  assert.equal(await fire("context", { messages: transcript(10) }), undefined);
  assert.match((await command("status")).text, /本会话自动压缩 1 次$/);
  noticesBefore = notices.length;
  await fire("session_compact", { reason: "manual" });
  await fire("session_compact", { reason: "overflow" });
  assert.equal(notices.length, noticesBefore, "manual and second automatic compaction: no reminder");
  assert.match((await command("status")).text, /本会话自动压缩 2 次（另手动 1 次）$/);
  noticesBefore = notices.length;
  await fire("session_compact", { reason: "threshold" });
  assert.equal(notices.length, noticesBefore + 1);
  assert.deepEqual(notices.at(-1), { text: "本会话已自动压缩 3 次，建议完成当前阶段后 /new 开干净会话", level: "warning" });
  await fire("session_shutdown", { reason: "quit" });
  assert.match((await command("status")).text, /^context-trim: 已启用 · 已裁剪 0 条（本请求节省 0 B） · 待触发 0 条 \/ 0 B · 本会话自动压缩 0 次$/);

  // No UI: commands are silent and hooks never touch the UI, even at the reminder threshold.
  const blind = { hasUI: false, ui: { notify() { assert.fail("no UI"); }, setStatus() { assert.fail("no UI"); } } };
  await commands.get("context-trim").handler("off", blind);
  assert.ok((await fire("context", { messages: transcript(14) })).messages, "command without UI does not toggle");
  for (let index = 0; index < 3; index++) await fire("session_compact", { reason: "threshold" }, blind);
});

test("offline DefaultResourceLoader cold-loads context-trim together with shell-guard, mini-subagent and pi-bot with zero errors", async () => {
  const sdk = await import(pathToFileURL(path.join(piRoot, "dist/index.js")).href);
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-context-trim-"));
  const entries = ["context-trim/index.ts", "shell-guard/index.ts", "mini-subagent/index.ts", "pi-bot/index.ts"]
    .map((entry) => path.resolve(import.meta.dirname, `../../${entry}`));
  const loader = new sdk.DefaultResourceLoader({
    cwd: os.tmpdir(),
    agentDir,
    settingsManager: sdk.SettingsManager.inMemory({}),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: entries,
  });
  await loader.reload();
  const result = loader.getExtensions();
  assert.deepEqual(result.errors, []);
  const realPaths = new Set<string>(result.extensions.map((ext: any) => fs.realpathSync(ext.resolvedPath ?? ext.path)));
  for (const entry of entries) assert.ok(realPaths.has(fs.realpathSync(entry)), entry);
  const commandsList = result.extensions.flatMap((ext: any) => [...ext.commands.keys()]);
  for (const expected of ["context", "context-trim", "context-view", "shell-guard", "agents", "bot"]) assert.ok(commandsList.includes(expected), expected);
  const toolNames = result.extensions.flatMap((ext: any) => [...ext.tools.keys()]).sort();
  assert.deepEqual(toolNames, ["agent_close", "agent_send", "agent_spawn", "agent_status", "bash", "bot_inbox", "bot_manage", "bot_send", "bot_task", "powershell", "shell_task"], "context-trim adds no tools");
  fs.rmSync(agentDir, { recursive: true, force: true });
});

test("/context analyzes real provider usage, cache hit rate, compaction headroom and top tool outputs without side effects", () => {
  const trimmer = new ContextTrimmer();
  const messages: unknown[] = [
    { role: "user", content: "Inspect logs" },
    ...Array.from({ length: 6 }, (_, index) =>
      result(`Authorization: Bearer secret-tok-${index}\n${big(6000, index)}`, { toolCallId: `early-${index}`, toolName: index % 2 === 0 ? "bash" : "read" }),
    ),
    ...Array.from({ length: 8 }, (_, index) =>
      result(big(5000, 100 + index), { toolCallId: `recent-${index}`, toolName: "grep" }),
    ),
    {
      role: "assistant",
      content: [{ type: "text", text: "Done." }],
      stopReason: "stop",
      usage: { input: 20_000, output: 1_000, cacheRead: 180_000, cacheWrite: 0, totalTokens: 201_000 },
    },
  ];

  // Read-only before any trim: inspectEntries/analyzeContext must NOT freeze or advance cooldown.
  const before = analyzeContext({
    messages,
    systemPrompt: "S".repeat(8000),
    tools: [{ name: "bash", description: "run", parameters: { type: "object" } }],
    contextUsage: { tokens: 201_000, contextWindow: 1_000_000, percent: 20.1 },
    modelLabel: "magpie/zai/glm-5.4",
    reserveTokens: 720_000,
    trimmer,
  });
  assert.equal(trimmer.status().frozenCount, 0, "analyzeContext is strictly read-only");
  assert.equal(before.usageSource, "provider");
  assert.equal(before.anchorTokens, 201_000);
  assert.equal(before.compactionTriggerTokens, 280_000);
  assert.equal(before.headroomToCompaction, 79_000);
  assert.ok(before.cache && Math.abs(before.cache.cacheHitPercent! - 90) < 0.1, "180k / 200k = 90% cache hit");
  assert.equal(before.totalSavedBytes, 0);
  assert.equal(before.toolGroups.length, 3);
  assert.equal(before.topToolResults.length, 10);

  const reportBefore = formatContextReport(before);
  assert.match(reportBefore, /magpie\/zai\/glm-5\.4 · 201\.0k \/ 1\.00M \(20\.1%\) \[provider 实测\]/);
  assert.match(reportBefore, /自动压缩线 280\.0k \(余量 79\.0k\)/);
  assert.match(reportBefore, /前缀缓存命中 90\.0%/);
  assert.doesNotMatch(reportBefore, /secret-tok-/, "secrets in Top-10 previews are redacted");
  assert.match(reportBefore, /Bearer \[redacted\]/);

  // After a batch trims the 6 early entries, effective bytes drop and savedBytes reflect it.
  const trimmed = trimmer.trim(messages);
  assert.equal(trimmed.newlyFrozen, 6);
  const after = analyzeContext({
    messages,
    systemPrompt: "S".repeat(8000),
    tools: [{ name: "bash", description: "run", parameters: { type: "object" } }],
    contextUsage: { tokens: 185_000, contextWindow: 1_000_000, percent: 18.5 },
    modelLabel: "magpie/zai/glm-5.4",
    reserveTokens: 720_000,
    trimmer,
  });
  assert.ok(after.totalSavedBytes > 30_000, "saved bytes reflected in breakdown");
  assert.equal(after.toolGroups.find((g) => g.toolName === "bash")?.frozenCount, 3);
  assert.equal(after.toolGroups.find((g) => g.toolName === "read")?.frozenCount, 3);
});

test("/context command opens interactive overlay with t-key trim-now and falls back to notify when ui.custom is absent", async () => {
  const mod = await loadExtensionModule("../index.ts");
  const commands = new Map<string, any>();
  const handlers = new Map<string, any>();
  const pi: any = {
    on(event: string, handler: any) { handlers.set(event, handler); return () => {}; },
    registerCommand(name: string, definition: any) { commands.set(name, definition); },
    getSettings: () => ({ compaction: { modelOverrides: { "magpie/zai/glm-5.4": { reserveTokens: 720_000 } } } }),
    getActiveTools: () => ["bash", "read"],
    getAllTools: () => [{ name: "bash", description: "run" }, { name: "read", description: "read" }, { name: "unused", description: "skip" }],
  };
  mod.default(pi);

  const messages = transcript(14);
  const notices: Array<{ text: string; level: string }> = [];
  const statusSlots = new Map<string, string | undefined>();
  let getContextUsageCalls = 0;
  const baseCtx: any = {
    hasUI: true,
    model: { provider: "magpie", id: "zai/glm-5.4", contextWindow: 1_000_000 },
    getSystemPrompt: () => "System prompt",
    getContextUsage: () => {
      getContextUsageCalls++;
      return { tokens: 120_000, contextWindow: 1_000_000, percent: 12 };
    },
    sessionManager: { buildSessionContext: () => ({ messages }) },
    ui: {
      notify(text: string, level: string) { notices.push({ text, level }); },
      setStatus(key: string, value: string | undefined) { statusSlots.set(key, value); },
    },
  };

  // Fallback without ui.custom: notifies plain text report via both /context and /context-view alias.
  await commands.get("context").handler("", baseCtx);
  assert.match(notices.at(-1)!.text, /Context View · magpie\/zai\/glm-5\.4/);
  assert.match(notices.at(-1)!.text, /Active Tool Schemas \(2\)/, "only active tools are counted");
  await commands.get("context-view").handler("", baseCtx);
  assert.match(notices.at(-1)!.text, /Context View · magpie\/zai\/glm-5\.4/);
  assert.equal(getContextUsageCalls, 2);

  const activeTools = pi.getActiveTools;
  pi.getActiveTools = () => [];
  await commands.get("context").handler("", baseCtx);
  assert.doesNotMatch(notices.at(-1)!.text, /Active Tool Schemas/);
  pi.getActiveTools = activeTools;
  assert.equal(getContextUsageCalls, 3);

  // Strictly O(1) usage status bar formatter & message_end/agent_end lifecycle (zero getContextUsage & zero array scan).
  const extracted = extractAssistantUsage({
    role: "assistant",
    stopReason: "stop",
    usage: { input: 10_000, output: 500, cacheRead: 90_000, cacheWrite: 0, totalTokens: 100_500 },
  });
  assert.equal(formatUsageStatus(extracted, 1_000_000, 720_000), "ctx 100.5k/280.0k · CH 90%");
  assert.equal(formatUsageStatus(null, 1_000_000, 720_000), undefined);

  const throwingMessages = new Proxy([], {
    get() {
      throw new Error("agent_end must not scan event.messages");
    },
  });
  handlers.get("agent_start")({}, baseCtx);
  handlers.get("message_end")(
    { message: { role: "assistant", stopReason: "stop", usage: { input: 10_000, output: 500, cacheRead: 90_000, cacheWrite: 0, totalTokens: 100_500 } } },
    baseCtx,
  );
  handlers.get("agent_end")({ messages: throwingMessages }, baseCtx);
  assert.equal(statusSlots.get("context-view"), "ctx 100.5k/280.0k · CH 90%");
  assert.equal(getContextUsageCalls, 3, "agent_end must never call ctx.getContextUsage()");

  const settings = pi.getSettings;
  for (const [compaction, denominator] of [[{}, "/983.6k"], [{ enabled: false }, ""], [{ reserveTokens: 0 }, "/1.00M"]]) {
    pi.getSettings = () => ({ compaction });
    handlers.get("agent_end")({ messages: throwingMessages }, baseCtx);
    assert.equal(statusSlots.get("context-view"), "ctx 100.5k" + denominator + " · CH 90%");
  }
  pi.getSettings = settings;

  // Next turn without valid usage (e.g. aborted) clears stale footer instead of showing previous turn's usage.
  handlers.get("agent_start")({}, baseCtx);
  handlers.get("message_end")({ message: { role: "assistant", stopReason: "aborted" } }, baseCtx);
  handlers.get("agent_end")({ messages: throwingMessages }, baseCtx);
  assert.equal(statusSlots.get("context-view"), undefined);

  // Restore valid usage then verify session_tree and session_compact clear it.
  handlers.get("message_end")(
    { message: { role: "assistant", stopReason: "stop", usage: { input: 10_000, output: 500, cacheRead: 90_000, cacheWrite: 0, totalTokens: 100_500 } } },
    baseCtx,
  );
  handlers.get("agent_end")({ messages: throwingMessages }, baseCtx);
  assert.equal(statusSlots.get("context-view"), "ctx 100.5k/280.0k · CH 90%");
  handlers.get("session_tree")({}, baseCtx);
  assert.equal(statusSlots.get("context-view"), undefined);
  handlers.get("message_end")(
    { message: { role: "assistant", stopReason: "stop", usage: { input: 10_000, output: 500, cacheRead: 90_000, cacheWrite: 0, totalTokens: 100_500 } } },
    baseCtx,
  );
  handlers.get("agent_end")({ messages: throwingMessages }, baseCtx);
  assert.equal(statusSlots.get("context-view"), "ctx 100.5k/280.0k · CH 90%");
  handlers.get("session_compact")({ fromExtension: false, preparation: {} }, baseCtx);
  assert.equal(statusSlots.get("context-view"), undefined);
  assert.equal(getContextUsageCalls, 3, "session_tree/session_compact/agent_end never call getContextUsage()");

  // With ui.custom: interactive overlay supports scrolling, t (trim now), and Esc/q close.
  let closed = false;
  let rendered: string[] = [];
  const customCtx = {
    ...baseCtx,
    ui: {
      ...baseCtx.ui,
      async custom(factory: any) {
        const comp = factory(
          { requestRender() {}, terminal: { rows: 16 } },
          { fg(_kind: string, text: string) { return text; } },
          undefined,
          () => { closed = true; },
        );
        rendered = comp.render(90);
        assert.equal(rendered.length, 14);
        assert.match(rendered[0], /Context View · magpie\/zai\/glm-5\.4/);
        comp.handleInput("j");
        comp.handleInput("g");
        comp.handleInput("t");
        const afterTrim = comp.render(90).join("\n");
        assert.match(afterTrim, /已立即冻结 6 条早期大输出/);
        comp.handleInput("\x1b[27u"); // Kitty Escape
        comp.dispose();
      },
    },
  };
  await commands.get("context-trim").handler("view", customCtx);
  assert.equal(closed, true);

  // Paused `t` key inside `/context` overlay uses the same honest paused notice as `/context-trim now`.
  const pausedTrimmer = new ContextTrimmer();
  pausedTrimmer.setEnabled(false);
  const pausedComp = createContextViewerComponent({
    loadReport: () => analyzeContext({ messages, trimmer: pausedTrimmer }),
    onTrimNow: () => pausedTrimmer.freezePending(messages),
    height: 14,
  });
  pausedComp.handleInput("t");
  assert.match(pausedComp.render(100).join("\n"), /当前已暂停，\/context-trim on 恢复后在下一次 LLM 请求生效/);
  pausedComp.handleInput("t");
  assert.match(pausedComp.render(100).join("\n"), /当前没有可新增冻结的早期大输出/);
  pausedComp.dispose();

  // Direct component test for clean width clipping.
  const comp = createContextViewerComponent({ loadReport: () => analyzeContext({ messages, trimmer: new ContextTrimmer() }), height: 12 });
  assert.equal(comp.render(40).length, 12);
  comp.dispose();
});

test("post-compaction estimates discard stale usage and count only visible messages and image weights", () => {
  const trimmer = new ContextTrimmer();
  const analysis = analyzeContext({
    messages: [
      { role: "system", content: "duplicate" }, { role: "bashExecution", excludeFromContext: true, output: "hidden" },
      { ...assistant(), usage: { input: 1000, cacheRead: 5000, output: 1, totalTokens: 6001 } },
      { role: "toolResult", toolName: "read", content: [{ type: "image", data: "x" }] },
    ],
    contextUsage: { tokens: null, contextWindow: 10000, percent: null },
    reserveTokens: 0, trimmer,
  });
  assert.equal(analysis.cache, null);
  assert.equal(analysis.usageSource, "estimated");
  assert.equal(analysis.compactionTriggerTokens, 10000);
  assert.equal(analysis.categories.find(c => c.id === "user")?.count, 0);
  assert.equal(analysis.categories.find(c => c.id === "tool_results")?.rawBytes, 1024);
  const messages = transcript(9);
  trimmer.trim(messages);
  assert.equal(trimmer.status().stats.pendingCount, 1);
  trimmer.freezePending();
  assert.equal(trimmer.status().stats.pendingCount, 0);
  trimmer.trim(messages);
  trimmer.setEnabled(false);
  assert.equal(trimmer.inspectEntries(messages)[0].state, "paused");
  trimmer.reset();
  assert.equal(trimmer.status().stats.savedBytes, 0);
});
