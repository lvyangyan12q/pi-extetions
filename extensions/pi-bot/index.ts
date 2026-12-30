import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { registerGovernance } from "../_shared/pi/governance.ts";
import { applyPromptSection } from "../_shared/pi/prompt-section.ts";
import { formatDiagnostic, redact } from "../_shared/core/diagnostics.ts";
import { comparablePath } from "../_shared/core/repo-scope.ts";
import { evaluateReadonlyTool, KNOWN_READONLY_SEARCH_TOOLS, READONLY_CORE_TOOLS } from "../_shared/core/tool-policy.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isPiBotError } from "./store.ts";
import {
  PiBotManager,
  type BotInboxInput,
  type BotManageInput,
  type BotSendInput,
  type BotTaskInput,
} from "./manager.ts";

const STATUS_KEY = "pi-bot";
const WORKER_PROMPT_SECTION = "pi_bot_worker";
const DEFAULT_DEBOUNCE_MS = 200;
const DEFAULT_POLL_MS = 5000;
const DEFAULT_WORKER_POLL_MS = 5000;
const ASYNC_POLICY = "Check bot_inbox on new mail. With notifications active, end the turn when idle. Never sleep or repeatedly poll for replies.";

function verifiedSearchTool(pi: ExtensionAPI, name: string): boolean {
  if (!KNOWN_READONLY_SEARCH_TOOLS.some(tool => tool === name)) return false;
  const info = pi.getAllTools?.().find(tool => tool.name === name)?.sourceInfo;
  if (info?.scope !== "user" || info.origin !== "package" || info.source !== "npm:@ff-labs/pi-fff" || !info.path) return false;
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  const entry = path.join(agentDir, "npm/node_modules/@ff-labs/pi-fff/src/index.ts");
  return fs.existsSync(entry) && comparablePath(info.path) === comparablePath(entry);
}

function compactDetails(details: unknown): unknown {
  if (typeof details === "string") return redact(details, 160);
  if (!details || typeof details !== "object") return details;
  return Object.fromEntries(Object.entries(details).filter(([key, value]) =>
    !/command|argv|cmd|env|token|secret|password|auth|key|stdout|stderr|body/i.test(key) &&
    ["string", "boolean", "number"].includes(typeof value),
  ).slice(0, 8).map(([key, value]) => [key, typeof value === "string" ? redact(value, 120) : value]));
}

export interface PiBotExtensionOptions {
  manager?: PiBotManager;
  createManager?: (ctx: ExtensionContext) => PiBotManager;
  debounceMs?: number;
  pollIntervalMs?: number;
  workerPollIntervalMs?: number;
  enableWatchers?: boolean;
  extraAllowedTools?: readonly string[];
}

const manageSchema = Type.Object({
  action: Type.Union([
    Type.Literal("init_team"),
    Type.Literal("start"),
    Type.Literal("stop"),
    Type.Literal("status"),
    Type.Literal("focus"),
    Type.Literal("open_dashboard"),
    Type.Literal("close_team"),
  ]),
  team: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
  profile: Type.Optional(Type.String()),
  role: Type.Optional(Type.String()),
  mode: Type.Optional(Type.Union([Type.Literal("readonly"), Type.Literal("edit")])),
  cwd: Type.Optional(Type.String()),
  isolation: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("worktree")])),
  model: Type.Optional(Type.String()),
  thinking: Type.Optional(Type.String()),
  can_spawn: Type.Optional(Type.Boolean()),
  remove_worktree: Type.Optional(Type.Boolean()),
  include_output: Type.Optional(Type.Boolean()),
});

const taskStatusSchema = Type.Union([
  Type.Literal("pending"),
  Type.Literal("in_progress"),
  Type.Literal("review"),
  Type.Literal("blocked"),
  Type.Literal("done"),
  Type.Literal("cancelled"),
]);

const messageTypeSchema = Type.Union([
  Type.Literal("task"),
  Type.Literal("reply"),
  Type.Literal("question"),
  Type.Literal("handoff"),
  Type.Literal("status"),
  Type.Literal("blocked"),
]);

const taskSchema = Type.Object({
  action: Type.Union([
    Type.Literal("create"),
    Type.Literal("list"),
    Type.Literal("get"),
    Type.Literal("update"),
  ]),
  team: Type.Optional(Type.String()),
  task_id: Type.Optional(Type.String()),
  title: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
  assignee: Type.Optional(Type.String()),
  depends_on: Type.Optional(Type.Array(Type.String())),
  status: Type.Optional(taskStatusSchema),
  note: Type.Optional(Type.String()),
  artifacts: Type.Optional(Type.Array(Type.String())),
  notify_assignee: Type.Optional(Type.Boolean()),
  guard_reset_at: Type.Optional(Type.String()),
  reset_guard: Type.Optional(Type.Boolean()),
  pair_guard_reset_at: Type.Optional(Type.Record(Type.String(), Type.String())),
});

const sendSchema = Type.Object({
  team: Type.Optional(Type.String()),
  to: Type.String(),
  body: Type.String(),
  type: Type.Optional(messageTypeSchema),
  task_id: Type.Optional(Type.String()),
  reply_to: Type.Optional(Type.String()),
  artifacts: Type.Optional(Type.Array(Type.String())),
  wait_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 30000 })),
});

const inboxSchema = Type.Object({
  team: Type.Optional(Type.String()),
  unread_only: Type.Optional(Type.Boolean()),
  task_id: Type.Optional(Type.String()),
  message_id: Type.Optional(Type.String()),
  body_offset: Type.Optional(Type.Integer({ minimum: 0 })),
  mark_read: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
});

function toolResult(data: Record<string, unknown>, isError = false): any {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data as any,
    // Failures carry ok=false plus a code (PiBotError, poll-break); ordinary results use `reason`.
    isError: isError || (data.ok === false && typeof data.code === "string") || undefined,
    details: undefined,
  };
}

export function parseBotCommandArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken || current !== "") {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote) throw new Error("Unterminated quote in /bot command");
  if (hasToken || current !== "") tokens.push(current);
  return tokens;
}

function takeFirstToken(input: string): { token: string; rest: string } {
  const trimmed = input.replace(/^\s+/, "");
  if (trimmed === "") return { token: "", rest: "" };
  const first = trimmed[0];
  if (first === '"' || first === "'") {
    let value = "";
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === first) {
        return { token: value, rest: trimmed.slice(i + 1) };
      }
      value += trimmed[i];
    }
    throw new Error("Unterminated quote in /bot command");
  }
  const match = /^(\S+)([\s\S]*)$/.exec(trimmed);
  if (!match) return { token: trimmed, rest: "" };
  return { token: match[1], rest: match[2] ?? "" };
}

function previousTurnFailed(event: any): boolean {
  const messages = Array.isArray(event?.messages) ? event.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "assistant") {
      const reason = message.stopReason ?? message.stop_reason;
      return reason === "aborted" || reason === "error" || message.error === true;
    }
  }
  return false;
}

function assertNoExtraArgs(tokens: string[], subcommand: string): void {
  if (tokens.length > 0) {
    throw new Error(`Unexpected argument for /bot ${subcommand}: ${tokens[0]}`);
  }
}

function formatRetainedWorktrees(result: { retained_worktrees?: Array<Record<string, unknown>> }): string {
  const retained = result.retained_worktrees ?? [];
  if (retained.length === 0) return "";
  const entries = retained
    .map(
      (entry) =>
        `${String(entry.bot ?? "bot")}@${String(entry.worktree_path ?? "?")}${
          entry.cleanup_error ? ` (${String(entry.cleanup_error)})` : ""
        }`,
    )
    .join("; ");
  return `\nRetained worktrees: ${entries}`;
}

export default function piBotExtension(
  pi: ExtensionAPI,
  options: PiBotExtensionOptions = {},
): void {
  const governance = registerGovernance(pi);
  let identityConfirmed = false;
  let manager: PiBotManager | undefined;
  let uiCtx: ExtensionContext | undefined;
  let watcher: fs.FSWatcher | undefined;
  let watchedTeam = "";
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let workerTimer: ReturnType<typeof setInterval> | undefined;
  let watcherGeneration = 0;
  let workerGeneration = 0;
  let workerPollInFlight = false;
  const notifiedCoordinatorIds = new Set<string>();

  const fixedManager = options.manager;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
  const workerPollIntervalMs = options.workerPollIntervalMs ?? DEFAULT_WORKER_POLL_MS;

  const clearCoordinatorRuntime = () => {
    watcherGeneration++;
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore watcher close errors
      }
      watcher = undefined;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    watchedTeam = "";
  };

  const clearWorkerRuntime = () => {
    workerGeneration++;
    if (workerTimer) {
      clearInterval(workerTimer);
      workerTimer = undefined;
    }
  };

  const cleanupLocalState = () => {
    clearCoordinatorRuntime();
    clearWorkerRuntime();
  };

  const ensureManager = (ctx?: ExtensionContext): PiBotManager => {
    if (ctx) uiCtx = ctx;
    if (fixedManager) {
      manager = fixedManager;
      return fixedManager;
    }
    if (manager) return manager;
    if (options.createManager) {
      manager = options.createManager(ctx as ExtensionContext);
      return manager;
    }
    manager = new PiBotManager({
      cwd: ctx?.cwd ?? process.cwd(),
    });
    return manager;
  };

  const refreshStatusBar = (ctx?: ExtensionContext, team?: string, clear = false) => {
    const activeCtx = ctx ?? uiCtx;
    if (!activeCtx?.hasUI) return;
    if (clear || !manager) {
      activeCtx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const targetTeam = team || manager.activeTeam;
    if (!targetTeam) {
      activeCtx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    try {
      const text = manager.buildStatusBar(targetTeam);
      activeCtx.ui.setStatus(STATUS_KEY, text ?? undefined);
    } catch {
      activeCtx.ui.setStatus(STATUS_KEY, undefined);
    }
  };

  const coordinatorNotify = async (force: boolean): Promise<void> => {
    if (!manager) return;
    const ctx = uiCtx;
    if (!force && ctx && typeof ctx.isIdle === "function" && !ctx.isIdle()) return;
    const notice = manager.getCoordinatorUnreadNotice(notifiedCoordinatorIds);
    if (!notice) return;
    pi.sendMessage(
      {
        customType: "pi-bot",
        content: notice.text,
        display: true,
        details: {
          team: notice.team,
          unread_count: notice.unread_count,
          latest: {
            from_member: notice.latest.from_member,
            type: notice.latest.type,
            task_id: notice.latest.task_id,
          },
        },
      } as any,
      { deliverAs: "followUp", triggerTurn: true } as any,
    );
    for (const id of notice.ids) notifiedCoordinatorIds.add(id);
    refreshStatusBar(ctx, notice.team);
  };

  const scheduleCoordinatorNotify = () => {
    const generation = watcherGeneration;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      if (generation !== watcherGeneration) return;
      void coordinatorNotify(false).catch(() => undefined);
    }, debounceMs);
    debounceTimer.unref?.();
  };

  const setupCoordinatorWatcher = (team: string) => {
    if (options.enableWatchers === false) return;
    if (watchedTeam === team && (watcher || pollTimer)) return;
    clearCoordinatorRuntime();
    if (!manager) return;
    watchedTeam = team;
    const generation = watcherGeneration;
    try {
      const dir = manager.store.mailboxDir(team, "coordinator");
      fs.mkdirSync(dir, { recursive: true });
      watcher = fs.watch(dir, { persistent: false }, () => {
        if (generation !== watcherGeneration) return;
        scheduleCoordinatorNotify();
      });
      watcher.on?.("error", () => undefined);
    } catch {
      watcher = undefined;
    }
    pollTimer = setInterval(() => {
      if (generation !== watcherGeneration) return;
      void coordinatorNotify(false).catch(() => undefined);
    }, pollIntervalMs);
    pollTimer.unref?.();
  };

  const sendWakeMessage = async (decision: {
    woke: boolean;
    content?: string;
    msg_id?: string;
    attempts?: number;
    next_allowed_at?: number;
  }): Promise<void> => {
    if (!decision.woke || !decision.content) return;
    pi.sendMessage(
      {
        customType: "pi-bot",
        content: decision.content,
        display: true,
        details: {
          msg_id: decision.msg_id,
          attempts: decision.attempts,
          next_allowed_at: decision.next_allowed_at,
        },
      } as any,
      { deliverAs: "followUp", triggerTurn: true } as any,
    );
  };

  const workerIdlePoll = async (): Promise<void> => {
    if (!manager || manager.identity?.kind !== "worker") return;
    if (workerPollInFlight) return;
    const generation = workerGeneration;
    const ctx = uiCtx;
    if (ctx && typeof ctx.isIdle === "function" && !ctx.isIdle()) return;
    workerPollInFlight = true;
    try {
      const decision = await manager.checkWorkerWake({ trigger: "idle_poll", isIdle: true });
      if (generation !== workerGeneration) return;
      if (!manager || manager.identity?.kind !== "worker") return;
      if (ctx && typeof ctx.isIdle === "function" && !ctx.isIdle()) return;
      await sendWakeMessage(decision);
    } finally {
      if (workerGeneration === generation) workerPollInFlight = false;
    }
  };

  const setupWorkerTimer = () => {
    if (options.enableWatchers === false) return;
    clearWorkerRuntime();
    workerTimer = setInterval(() => {
      void workerIdlePoll().catch(() => undefined);
    }, workerPollIntervalMs);
    workerTimer.unref?.();
  };

  pi.on("session_start", async (_event, ctx) => {
    cleanupLocalState();
    const generation = watcherGeneration;
    uiCtx = ctx;
    identityConfirmed = false;
    notifiedCoordinatorIds.clear();
    if (!fixedManager) manager = undefined;
    const instance = ensureManager(ctx);
    try {
      const identity = await instance.discoverIdentity();
      if (generation !== watcherGeneration) return;
      identityConfirmed = identity.kind === "coordinator" || (identity.kind === "worker" && identity.verified !== false);
      if (identity.kind === "worker") {
        setupWorkerTimer();
        if (identity.terminal_id) refreshStatusBar(ctx);
        return;
      }
      if (!identity.terminal_id) return;
      let team = identity.team;
      if (!team) {
        try {
          team = await instance.resolveTeam();
        } catch {
          team = "";
        }
      }
      if (generation !== watcherGeneration) return;
      if (team) setupCoordinatorWatcher(team);
      refreshStatusBar(ctx);
    } catch {
      // Loading outside herdr-core must stay clean; control actions fail closed later.
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    identityConfirmed = false;
    cleanupLocalState();
    const activeCtx = ctx ?? uiCtx;
    if (activeCtx?.hasUI) activeCtx.ui.setStatus(STATUS_KEY, undefined);
    if (fixedManager) {
      fixedManager.dispose();
    } else {
      manager?.dispose();
      manager = undefined;
    }
    uiCtx = undefined;
  });

  pi.on("tool_call", (event, ctx) => {
    const instance = manager ?? fixedManager;
    const identity = instance?.identity;
    const name = event.toolName;
    const pending = !identityConfirmed && (process.env.HC_TERMINAL_ID || instance?.terminalId || identity?.kind === "worker");
    if (pending) {
      if (READONLY_CORE_TOOLS.some(tool => tool === name)) return;
    } else {
      if (identity?.kind !== "worker" || identity.mode === "edit") return;
      if (evaluateReadonlyTool(name, event.input, options.extraAllowedTools) || verifiedSearchTool(pi, name)) return;
    }
    const rule = pending ? "identity_unverified" : "readonly";
    const message = pending ? `Worker identity unverified. Cannot invoke ${name}` : `Readonly worker cannot invoke ${name}`;
    governance(ctx).diagnostics.record(STATUS_KEY, rule, message, event.toolCallId);
    return { block: true, reason: formatDiagnostic(STATUS_KEY, rule, message) };
  });

  pi.on("before_agent_start", (event) => {
    const worker = manager?.identity?.kind === "worker";
    const prompt = worker ? manager?.buildWorkerPrompt() : undefined;
    return applyPromptSection(event, worker ? WORKER_PROMPT_SECTION : "pi_bot_coordinator",
      prompt ? `${prompt}\n${ASYNC_POLICY}` : ASYNC_POLICY);
  });

  pi.on("agent_end", async (event: any) => {
    if (!manager) return;
    if (manager.identity?.kind === "worker") {
      const decision = await manager.checkWorkerWake({
        trigger: "agent_end",
        previousTurnFailed: previousTurnFailed(event),
      });
      await sendWakeMessage(decision);
    } else if (manager.identity?.kind === "coordinator") {
      await coordinatorNotify(true);
    }
  });

  async function runTool(ctx: ExtensionContext, callId: string, run: (instance: PiBotManager) => Promise<object>) {
    try {
      return toolResult({ ...await run(ensureManager(ctx)) });
    } catch (error) {
      if (!isPiBotError(error)) throw error;
      const { code, message, details } = error;
      governance(ctx).diagnostics.record(STATUS_KEY, code, message, callId);
      return toolResult({ ok: false, code, message: redact(message), details: compactDetails(details),
        diagnostic: formatDiagnostic(STATUS_KEY, code, message) });
    }
  }

  function poll(ctx: ExtensionContext, callId: string, tool: string, target: string, fingerprint: unknown, team: string) {
    const { polls, diagnostics } = governance(ctx);
    const step = polls.poll(tool, target, fingerprint);
    if (step === "ok") return;
    const armed = !!workerTimer || (!!pollTimer && watchedTeam === team);
    const hint = armed ? "End this turn. New mail will wake the session." : "Check again after progress or new input.";
    if (step === "warn") return { warning: `No progress. ${hint}` };
    const message = `${tool} polling stopped. ${hint}`;
    diagnostics.record(STATUS_KEY, "poll-break", message, callId);
    return { ok: false, code: "poll-break", wake_armed: armed, message: formatDiagnostic(STATUS_KEY, "poll-break", message) };
  }

  pi.registerTool({
    name: "bot_manage",
    label: "Bot manage",
    description:
      "Manage pi-bot teams: init_team, start, stop, status, focus, open_dashboard, close_team. Supports profiles, git worktree isolation, safe worktree cleanup, and the herdr-app dashboard control tab.",
    parameters: manageSchema,
    async execute(callId, params, _signal, _onUpdate, ctx) {
      return runTool(ctx, callId, async (instance) => {
        const result = await instance.manage(params as BotManageInput);
        if (["init_team", "status", "open_dashboard"].includes(result.action) && instance.identity?.kind !== "worker") {
          setupCoordinatorWatcher(result.team);
        }
        if (result.action === "close_team") clearCoordinatorRuntime();
        refreshStatusBar(ctx, result.team, result.action === "close_team");
        if (result.action !== "status") {
          governance(ctx).polls.reset();
          return result;
        }
        const bots = result.bots ?? (result.bot ? [result.bot] : []);
        const progress = [bots.map(bot => [bot.name, bot.status, bot.current_task_id, bot.instance_id]),
          result.tasks_summary, result.output, instance.getCoordinatorUnreadNotice?.()?.unread_count];
        const decision = poll(ctx, callId, "bot_manage", `${result.team}/${params.name ?? "all"}`, progress, result.team);
        return decision?.code ? decision : { ...result, ...decision };
      });
    },
  });

  pi.registerTool({
    name: "bot_task",
    label: "Bot task",
    description:
      "Create, list, get, or update team tasks with DFS cycle checks, deferred dependency dispatch, and Worker permission restrictions.",
    parameters: taskSchema,
    async execute(callId, params, _signal, _onUpdate, ctx) {
      return runTool(ctx, callId, async (instance) => {
        const result = await instance.task(params as BotTaskInput);
        if (result.action === "create" || result.action === "update") governance(ctx).polls.reset();
        refreshStatusBar(ctx, result.team);
        return result;
      });
    },
  });

  pi.registerTool({
    name: "bot_send",
    label: "Bot send",
    description:
      "Send a message to a Bot, coordinator, or all live Bots (Coordinator only). Supports task links, reply_to, artifacts, and Coordinator-only wait_ms.",
    parameters: sendSchema,
    async execute(callId, params, signal, _onUpdate, ctx) {
      return runTool(ctx, callId, async (instance) => {
        const input = params as BotSendInput;
        const team = input.team || instance.activeTeam;
        const target = `${team}/${input.to}`;
        const { polls } = governance(ctx);
        let decision;
        if (input.wait_ms) {
          // Check before sending so a blocked retry never posts a duplicate message.
          const { wait_ms, ...message } = input;
          const digest = createHash("sha256").update(JSON.stringify(message)).digest("hex");
          const unread = instance.getCoordinatorUnreadNotice?.();
          decision = poll(ctx, callId, "bot_send", target, [digest, unread?.unread_count, unread?.ids.at(-1)], team);
          if (decision?.code) return decision;
        }
        const result = await instance.send(input, { signal });
        if (input.wait_ms && !result.reply) polls.resetExcept("bot_send", target);
        else polls.reset();
        refreshStatusBar(ctx, result.team);
        return result.reply ? result : { ...result, ...decision };
      });
    },
  });

  pi.registerTool({
    name: "bot_inbox",
    label: "Bot inbox",
    description:
      "Read unread/read mailbox messages with <= 8 KB UTF-8 pagination, optional task filter, mark_read support, and message_id body_offset continuation.",
    parameters: inboxSchema,
    async execute(callId, params, _signal, _onUpdate, ctx) {
      return runTool(ctx, callId, async (instance) => {
        const input = params as BotInboxInput;
        const result = await instance.inbox(input);
        const target = `${result.team}/${input.message_id ?? input.task_id ?? "all"}`;
        const progress = [result.remaining_unread, input.body_offset ?? 0, input.unread_only, input.limit,
          result.messages.map(message => [message.id, message.next_offset])];
        if (result.marked_read_count) governance(ctx).polls.reset();
        const decision = poll(ctx, callId, "bot_inbox", target, progress, result.team);
        return decision?.code ? decision : { ...result, ...decision };
      });
    },
  });

  pi.registerCommand("bot", {
    description:
      "Manage pi-bot: /bot [status [team]|teams|use <team>|init [team]|start <name> [options]|preset [list|<name> [--team <t>]]|restart <name> [--team <t>]|logs <name> [lines] [--team <t>]|diff <name> [--team <t>]|summary [team]|doctor [team]|retry <task_id> [--assignee <name>] [--team <t>]|tasks|send <name> <message>|inbox|focus <name|dashboard>|open-dashboard [team|--all]|stop <name|all> [--remove-worktree]|close-team [team]|prune-team <team>]",
    async handler(args: unknown, ctx: ExtensionContext) {
      const instance = ensureManager(ctx);
      try {
        const raw = String(args ?? "").trim();
        const first = takeFirstToken(raw);
        const sub = (first.token || "status").toLowerCase();
        const restRaw = first.rest;
        if (sub === "send") {
          const target = takeFirstToken(restRaw);
          const to = target.token;
          const body = target.rest.trim();
          if (!to || !body) throw new Error("Usage: /bot send <name> <message>");
          const result = await instance.send(
            { to, body },
            { resetPairGuard: true, human: true },
          );
          ctx.ui.notify(`Sent to ${to} (${result.delivery})`, "info");
          return;
        }
        const tokens = parseBotCommandArgs(restRaw.trim());
        if (sub === "teams") {
          assertNoExtraArgs(tokens, "teams");
          const teams = instance.listTeams();
          const lines = teams.length
            ? teams
                .map((entry) => {
                  const flags = [
                    `bots=${entry.active_bots}/${entry.total_bots}`,
                    entry.crashed_bots > 0 ? `crashed=${entry.crashed_bots}` : "",
                    entry.total_tasks > 0 ? `tasks=${entry.open_tasks}/${entry.total_tasks}` : "",
                    entry.blocked_tasks > 0 ? `blocked=${entry.blocked_tasks}` : "",
                    entry.dirty_worktrees > 0 ? `dirty_wt=${entry.dirty_worktrees}` : "",
                    `space=${entry.space_id ?? "-"}`,
                    `cwd=${entry.cwd}`,
                  ].filter(Boolean).join(" ");
                  return `${entry.is_current ? "*" : " "} ${entry.team} [${entry.status}] ${flags}`;
                })
                .join("\n")
            : "(no teams)";
          ctx.ui.notify(lines, "info");
          return;
        }
        if (sub === "use") {
          if (tokens.length !== 1) throw new Error("Usage: /bot use <team>");
          const switched = await instance.useTeam(tokens[0]);
          if (instance.identity?.kind !== "worker") {
            if (switched.status === "active") setupCoordinatorWatcher(switched.team);
            else clearCoordinatorRuntime();
          }
          refreshStatusBar(ctx, switched.team);
          ctx.ui.notify(`Active team switched to ${switched.team} [${switched.status}] (${switched.cwd})`, "info");
          return;
        }
        if (sub === "status") {
          if (tokens.length > 1) {
            throw new Error(`Unexpected argument for /bot status: ${tokens[1]}`);
          }
          const targetTeam = tokens[0];
          const result = await instance.manage({ action: "status", ...(targetTeam ? { team: targetTeam } : {}) });
          if (!targetTeam && instance.identity?.kind !== "worker") setupCoordinatorWatcher(result.team);
          const bots = (result.bots ?? []) as Array<Record<string, unknown>>;
          const botLines = bots.length
            ? bots
                .map((bot) =>
                  [
                    String(bot.name),
                    String(bot.status),
                    String(bot.role ?? ""),
                    bot.current_task_id ? `task=${String(bot.current_task_id)}` : "",
                    bot.worktree_path ? `worktree=${String(bot.worktree_path)}` : "",
                    bot.idle_stale ? "idle-stale" : "",
                  ]
                    .filter(Boolean)
                    .join(" "),
                )
                .join("\n")
            : "(no bots)";
          const summary = result.tasks_summary ?? {};
          ctx.ui.notify(
            `🤖 ${result.team} (${result.gui_mode ?? "headless"})\nBOTS\n${botLines}\nTASKS ${JSON.stringify(summary)}\n${governance(ctx).diagnostics.summary()}`,
            "info",
          );
          if (!targetTeam) refreshStatusBar(ctx, result.team);
          return;
        }
        if (sub === "open-dashboard") {
          if (tokens.length > 1) {
            throw new Error(`Unexpected argument for /bot open-dashboard: ${tokens[1]}`);
          }
          const arg = tokens[0];
          let result: Awaited<ReturnType<PiBotManager["openDashboard"]>>;
          if (arg === "--all") {
            result = await instance.openHubDashboard();
          } else if (arg) {
            const tf = instance.store.readTeam(arg);
            result = tf && tf.status !== "active"
              ? await instance.openClosedTeamDashboard(arg)
              : await instance.manage({ action: "open_dashboard", team: arg });
          } else {
            result = await instance.manage({ action: "open_dashboard" });
          }
          ctx.ui.notify(
            result.ok
              ? String(result.message ?? `Dashboard opened for ${result.team}`)
              : `Dashboard unavailable: ${String(result.reason ?? "herdr_app_unavailable")}`,
            result.ok ? "info" : "warning",
          );
          return;
        }
        if (sub === "prune-team") {
          if (tokens.length !== 1) throw new Error("Usage: /bot prune-team <team>");
          const pruned = await instance.pruneTeam(tokens[0]);
          ctx.ui.notify(`Pruned closed team ${pruned.team}`, "info");
          return;
        }
        if (sub === "logs") {
          if (tokens.length === 0) throw new Error("Usage: /bot logs <name> [lines] [--team <team>]");
          const name = tokens[0];
          let lines: number | undefined;
          let team: string | undefined;
          for (let i = 1; i < tokens.length; i++) {
            if (tokens[i] === "--team") {
              if (!tokens[i + 1]) throw new Error("--team requires a value");
              team = tokens[++i];
            } else if (/^\d+$/.test(tokens[i]) && lines === undefined) {
              lines = Number(tokens[i]);
            } else {
              throw new Error(`Unknown logs option: ${tokens[i]}`);
            }
          }
          const res = await instance.readBotLogs(name, { team, lines });
          ctx.ui.notify(
            `Logs ${res.team}/${res.name} (${res.terminal_id}, ${res.status}):\n${res.output || "(empty)"}`,
            "info",
          );
          return;
        }
        if (sub === "restart") {
          if (tokens.length === 0) throw new Error("Usage: /bot restart <name> [--team <team>]");
          const name = tokens[0];
          let team: string | undefined;
          for (let i = 1; i < tokens.length; i++) {
            if (tokens[i] === "--team") {
              if (!tokens[i + 1]) throw new Error("--team requires a value");
              team = tokens[++i];
            } else {
              throw new Error(`Unknown restart option: ${tokens[i]}`);
            }
          }
          const res = await instance.restartBot(name, { team });
          refreshStatusBar(ctx, res.team);
          ctx.ui.notify(
            `Restarted ${res.team}/${name}${res.resumed_task_id ? ` (resumed ${res.resumed_task_id})` : ""}`,
            "info",
          );
          return;
        }
        if (sub === "diff") {
          if (tokens.length === 0) throw new Error("Usage: /bot diff <name> [--team <team>]");
          const name = tokens[0];
          let team: string | undefined;
          for (let i = 1; i < tokens.length; i++) {
            if (tokens[i] === "--team") {
              if (!tokens[i + 1]) throw new Error("--team requires a value");
              team = tokens[++i];
            } else {
              throw new Error(`Unknown diff option: ${tokens[i]}`);
            }
          }
          const res = await instance.inspectBotDiff(name, { team });
          const header = `Diff ${res.team}/${res.name} [${res.status}] (${res.inspect_state}) path=${res.path}`;
          const detail =
            res.inspect_state === "ok"
              ? `head=${res.head ?? "-"} base=${res.base_head ?? "-"}${res.head_moved ? " (moved)" : ""} dirty=${String(res.dirty)} untracked=${res.untracked_files.length}\n${res.diff_stat || "(no diff)"}`
              : res.error
                ? `error: ${res.error}`
                : "(no git diff)";
          ctx.ui.notify(`${header}\n${detail}`, "info");
          return;
        }
        if (sub === "summary") {
          if (tokens.length > 1) throw new Error("Usage: /bot summary [team]");
          const res = await instance.summarizeTeam(tokens[0] ? { team: tokens[0] } : {});
          const botLines = res.bots.length
            ? res.bots.map((b) => `${String(b.name)} [${String(b.status)}] task=${String(b.current_task_id ?? "-")}`).join(", ")
            : "(none)";
          const wtLines = res.worktrees.length
            ? res.worktrees.map((w) => `${w.bot}:${w.inspect_state}(dirty=${String(w.dirty)},moved=${String(w.head_moved)})`).join(", ")
            : "(none)";
          const artLines = res.artifacts.length
            ? res.artifacts.map((a) => `${a.task_id}: ${a.artifacts.join(", ")}`).join("\n")
            : "(none)";
          ctx.ui.notify(
            `Summary ${res.team} [${res.status}]\nBOTS: ${botLines}\nTASKS: ${JSON.stringify(res.tasks_summary)}\nWORKTREES: ${wtLines}\nARTIFACTS:\n${artLines}`,
            "info",
          );
          return;
        }
        if (sub === "doctor") {
          if (tokens.length > 1) throw new Error("Usage: /bot doctor [team]");
          const res = await instance.diagnoseTeam(tokens[0] ? { team: tokens[0] } : {});
          const lines = res.issues.length
            ? res.issues.map((i) => `[${i.severity}] ${i.code}: ${i.message} -> ${i.fix}`).join("\n")
            : "(no issues)";
          ctx.ui.notify(
            `Doctor ${res.team} [${res.status}] healthy=${res.healthy} hc=${res.hc_status} gui=${res.gui_status}\n${lines}`,
            res.healthy ? "info" : "warning",
          );
          return;
        }
        if (sub === "retry") {
          if (tokens.length === 0) throw new Error("Usage: /bot retry <task_id> [--assignee <name>] [--team <team>]");
          const taskId = tokens[0];
          let assignee: string | undefined;
          let team: string | undefined;
          for (let i = 1; i < tokens.length; i++) {
            if (tokens[i] === "--assignee") {
              if (!tokens[i + 1]) throw new Error("--assignee requires a value");
              assignee = tokens[++i];
            } else if (tokens[i] === "--team") {
              if (!tokens[i + 1]) throw new Error("--team requires a value");
              team = tokens[++i];
            } else {
              throw new Error(`Unknown retry option: ${tokens[i]}`);
            }
          }
          const res = await instance.retryTask(taskId, { assignee, team });
          refreshStatusBar(ctx, res.team);
          ctx.ui.notify(
            res.ok
              ? `Retried ${res.team}/${taskId}${res.dispatched ? ` (${res.delivery ?? "dispatched"})` : " (pending deps)"}`
              : res.delivery === "superseded"
                ? `Retry superseded by a newer update/dispatch for ${taskId}`
                : `Retry delivery failed (${res.delivery ?? "unknown"}); task ${taskId} kept blocked`,
            res.ok ? "info" : "warning",
          );
          return;
        }
        if (sub === "preset") {
          const firstArg = tokens[0];
          if (!firstArg || firstArg === "list") {
            assertNoExtraArgs(tokens.slice(1), "preset list");
            const presets = instance.listPresets();
            const lines = presets.map((p) => `${p.name} [${p.source}] (${p.bots.map((b) => b.name).join(", ")}) - ${p.description}`).join("\n");
            ctx.ui.notify(`Presets:\n${lines || "(none)"}`, "info");
            return;
          }
          let team: string | undefined;
          for (let i = 1; i < tokens.length; i++) {
            if (tokens[i] === "--team") {
              if (!tokens[i + 1]) throw new Error("--team requires a value");
              team = tokens[++i];
            } else {
              throw new Error(`Unknown preset option: ${tokens[i]}`);
            }
          }
          const res = await instance.applyPreset(firstArg, { team });
          if (instance.identity?.kind !== "worker") setupCoordinatorWatcher(res.team);
          refreshStatusBar(ctx, res.team);
          ctx.ui.notify(
            `Preset ${res.preset} on ${res.team}: started=[${res.started.join(",")}] skipped=[${res.skipped.join(",")}]${res.failed.length ? ` failed=[${res.failed.map((f) => `${f.name}:${f.error}`).join("; ")}]` : ""}`,
            res.ok ? "info" : "warning",
          );
          return;
        }
        if (sub === "init") {
          if (tokens.length > 1) {
            throw new Error(`Unexpected argument for /bot init: ${tokens[1]}`);
          }
          const team = tokens[0];
          const result = await instance.manage({ action: "init_team", ...(team ? { team } : {}) });
          if (instance.identity?.kind !== "worker") setupCoordinatorWatcher(result.team);
          refreshStatusBar(ctx, result.team);
          ctx.ui.notify(
            `Team ${result.team} ready (${result.gui_mode ?? "headless"})`,
            "info",
          );
          return;
        }
        if (sub === "start") {
          if (tokens.length === 0) throw new Error("Usage: /bot start <name> [options]");
          const name = tokens[0];
          const input: BotManageInput = { action: "start", name };
          for (let i = 1; i < tokens.length; i++) {
            const token = tokens[i];
            if (token === "--readonly") input.mode = "readonly";
            else if (token === "--worktree") input.isolation = "worktree";
            else if (token === "--profile") {
              if (!tokens[i + 1]) throw new Error("--profile requires a value");
              input.profile = tokens[++i];
            } else if (token === "--role") {
              if (!tokens[i + 1]) throw new Error("--role requires a value");
              input.role = tokens[++i];
            } else if (token === "--model") {
              if (!tokens[i + 1]) throw new Error("--model requires a value");
              input.model = tokens[++i];
            } else if (token === "--thinking") {
              if (!tokens[i + 1]) throw new Error("--thinking requires a value");
              input.thinking = tokens[++i];
            } else {
              throw new Error(`Unknown start option: ${token}`);
            }
          }
          const result = await instance.manage(input);
          refreshStatusBar(ctx, result.team);
          ctx.ui.notify(
            `Started ${String(result.bot?.name ?? name)} (${String(result.bot?.mode ?? input.mode ?? "edit")})`,
            "info",
          );
          return;
        }
        if (sub === "tasks") {
          assertNoExtraArgs(tokens, "tasks");
          const result = await instance.task({ action: "list" });
          const tasks = (result.tasks ?? []) as Array<Record<string, unknown>>;
          const lines = tasks.length
            ? tasks
                .map(
                  (task) =>
                    `${String(task.id)} [${String(task.status)}] ${
                      task.assignee ? `@${String(task.assignee)}` : "@unassigned"
                    } ${String(task.title ?? "")}${
                      Array.isArray(task.depends_on) && task.depends_on.length > 0
                        ? ` deps=${task.depends_on.join(",")}`
                        : ""
                    }`,
                )
                .join("\n")
            : "(no tasks)";
          ctx.ui.notify(lines, "info");
          return;
        }
        if (sub === "inbox") {
          assertNoExtraArgs(tokens, "inbox");
          const result = await instance.inbox({});
          const messageLines = result.messages.map((message: any) => {
            const snippet = String(message.body ?? "").replace(/\s+/g, " ").slice(0, 160);
            return `${message.id} from=${message.from_member} type=${message.type}${
              message.task_id ? ` task=${message.task_id}` : ""
            } :: ${snippet}${message.truncated ? " [truncated]" : ""}`;
          });
          ctx.ui.notify(
            `Inbox: ${result.messages.length} message(s), ${result.remaining_unread} unread remaining${
              messageLines.length > 0 ? `\n${messageLines.join("\n")}` : ""
            }`,
            "info",
          );
          return;
        }
        if (sub === "focus") {
          const target = tokens[0];
          if (!target) throw new Error("Usage: /bot focus <name|dashboard>");
          if (tokens.length > 1) {
            throw new Error(`Unexpected argument for /bot focus: ${tokens[1]}`);
          }
          const result = await instance.manage({ action: "focus", name: target });
          ctx.ui.notify(
            result.ok ? `Focused ${target}` : `Focus unavailable: ${String(result.reason ?? "herdr_app_unavailable")}`,
            result.ok ? "info" : "warning",
          );
          return;
        }
        if (sub === "stop") {
          const target = tokens[0];
          if (!target) throw new Error("Usage: /bot stop <name|all> [--remove-worktree]");
          let removeWorktree = false;
          for (let i = 1; i < tokens.length; i++) {
            if (tokens[i] === "--remove-worktree") {
              removeWorktree = true;
            } else {
              throw new Error(`Unknown stop option: ${tokens[i]}`);
            }
          }
          const result = await instance.manage({
            action: "stop",
            name: target,
            remove_worktree: removeWorktree,
          });
          refreshStatusBar(ctx, result.team);
          ctx.ui.notify(
            `${
              result.bots
                ? `Stopped ${result.bots.length} bot(s)`
                : `Stopped ${String(result.bot?.name ?? target)}`
            }${formatRetainedWorktrees(result as any)}`,
            "info",
          );
          return;
        }
        if (sub === "close-team" || sub === "destroy") {
          if (tokens.length > 1) {
            throw new Error(`Unexpected argument for /bot ${sub}: ${tokens[1]}`);
          }
          const targetTeam = tokens[0];
          const result = await instance.manage({ action: "close_team", ...(targetTeam ? { team: targetTeam } : {}) });
          if (!targetTeam || result.team === instance.activeTeam) {
            clearCoordinatorRuntime();
            refreshStatusBar(ctx, result.team, true);
          }
          ctx.ui.notify(
            `Team ${result.team} closed${formatRetainedWorktrees(result as any)}`,
            "info",
          );
          return;
        }
        ctx.ui.notify(
          "Usage: /bot [status [team]|teams|use <team>|init [team]|start <name> [options]|preset [list|<name> [--team <t>]]|restart <name> [--team <t>]|logs <name> [lines] [--team <t>]|diff <name> [--team <t>]|summary [team]|doctor [team]|retry <task_id> [--assignee <name>] [--team <t>]|tasks|send <name> <message>|inbox|focus <name|dashboard>|open-dashboard [team|--all]|stop <name|all> [--remove-worktree]|close-team [team]|prune-team <team>]",
          "warning",
        );
      } catch (err) {
        const message =
          isPiBotError(err)
            ? `${err.code}: ${redact(err.message)}`
            : err instanceof Error
              ? err.message
              : String(err);
        ctx.ui.notify(message, "error");
      }
    },
  });
}

export { piBotExtension };
