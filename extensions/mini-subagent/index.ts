import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatDiagnostic, isProbe, redact } from "../_shared/core/diagnostics.ts";
import { KNOWN_READONLY_SEARCH_TOOLS } from "../_shared/core/tool-policy.ts";
import { registerGovernance } from "../_shared/pi/governance.ts";
import { applyPromptSection } from "../_shared/pi/prompt-section.ts";
import {
  MiniSubagentManager,
  type ManagerOptions,
  type CloseParams,
  type FollowUpSummary,
  type ParentSnapshot,
  type SendParams,
  type SpawnParams,
} from "./manager.ts";
import type { GuardCommand, ModelRef } from "./runtime.ts";
import { createAgentsViewerComponent, renderAgentWidget, type ViewerResult } from "./viewer.ts";

const STATUS_KEY = "mini-subagent";
const WIDGET_REFRESH_MS = 80;
const AGENTS_USAGE = "Usage: /agents [list|view [id]|watch [id]|show <id>|send <id> <text>|close <id> [--remove-worktree]|close all|close-all]";

const NOTIFY_ON_EXIT_DESCRIPTION =
  "Default true. On completion, failure, or timeout the child notifies the parent and auto-wakes a new turn. With no other parallel work, end your turn directly instead of bash sleep or loop polling (sync sleep blocks async notification delivery).";
const WAIT_MS_DESCRIPTION =
  "Brief wait only (0-30000 ms). Never call repeatedly in a loop to block-poll long tasks; end the turn and wait for auto-wake instead.";
const AUTOWAKE_GUIDANCE =
  "notify_on_exit (default true) auto-wake: it automatically sends a notification and wakes the parent in a new turn on completion, failure, or timeout; with no other parallel work end your turn directly—do not use bash sleep or loop agent_status(wait_ms) polling (sync sleep blocks async notification delivery).";
const READONLY_SLOT_GUIDANCE =
  "Readonly agents consume only the global max 4 active limit and never occupy edit+none/edit+worktree write slots, so they can run in parallel with edit agents.";

const spawnSchema = Type.Object({
  role: Type.String({ description: "Short role label for the subagent" }),
  prompt: Type.String({ description: "Task or instruction for the subagent" }),
  mode: Type.Optional(Type.Union([Type.Literal("readonly"), Type.Literal("edit")])),
  isolation: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("worktree")])),
  cwd: Type.Optional(Type.String({ description: "Working directory; defaults to parent cwd" })),
  model: Type.Optional(Type.String({ description: "Optional provider/modelId override; split at the first slash" })),
  thinking: Type.Optional(Type.String({ enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] })),
  max_turns: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Default 60, max 100" })),
  timeout_seconds: Type.Optional(Type.Number({ minimum: 0.001, maximum: 900 })),
  notify_on_exit: Type.Optional(Type.Boolean({ description: NOTIFY_ON_EXIT_DESCRIPTION })),
});

const statusSchema = Type.Object({
  agent_id: Type.Optional(Type.String()),
  wait_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 30000, description: WAIT_MS_DESCRIPTION })),
  result_offset: Type.Optional(Type.Integer({ minimum: 0 })),
  include_log: Type.Optional(Type.Boolean()),
});

const sendSchema = Type.Object({
  agent_id: Type.String(),
  message: Type.Optional(Type.String({ description: "Follow-up text. Required for completed agents; optional for running agents when max_turns or notify_on_exit is given and for max_turns-paused agents" })),
  max_turns: Type.Optional(Type.Integer({
    minimum: 1,
    maximum: 100,
    description: "Running agent: raise its turn budget live without interrupting (must exceed turns already run). Completed or max_turns-paused agent: budget for the next run",
  })),
  notify_on_exit: Type.Optional(Type.Boolean({ description: NOTIFY_ON_EXIT_DESCRIPTION })),
});

const closeSchema = Type.Object({
  agent_id: Type.String(),
  remove_worktree: Type.Optional(Type.Boolean()),
});

function toolResult(data: Record<string, unknown>, isError = false): any {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data as any,
    isError: isError || undefined,
    details: undefined,
  };
}

export function activeFffPath(pi: ExtensionAPI): string | undefined {
  const names = KNOWN_READONLY_SEARCH_TOOLS;
  const active = pi.getActiveTools();
  if (!names.every((name) => active.includes(name))) return undefined;
  const tools = pi.getAllTools();
  const sources = names.map((name) => tools.find((tool) => tool.name === name)?.sourceInfo);
  return sources.every((info) => info?.scope === "user" && info.origin === "package" &&
    info.source === "npm:@ff-labs/pi-fff" && info.path === sources[0]?.path)
    ? sources[0]?.path : undefined;
}

function parentSnapshot(pi: ExtensionAPI, ctx: ExtensionContext): ParentSnapshot {
  const model: ModelRef | undefined = ctx.model
    ? { provider: ctx.model.provider, id: ctx.model.id }
    : undefined;
  return {
    cwd: ctx.cwd,
    model,
    thinkingLevel: ctx.thinkingLevel,
    settings: pi.getSettings() as ParentSnapshot["settings"],
    fffPath: activeFffPath(pi),
    commands: pi.getCommands() as unknown as readonly GuardCommand[],
  };
}

function agentLine(agent: Record<string, unknown>) {
  const usage = (agent.context_usage ?? {}) as Record<string, unknown>;
  const context = `${usage.tokens ?? "?"}/${usage.percent ?? "?"}%`;
  const parts = [
    String(agent.agent_id ?? ""),
    String(agent.status ?? ""),
    String(agent.role ?? ""),
    `mode=${String(agent.mode ?? "")}`,
    `isolation=${String(agent.isolation ?? "")}`,
    `turns=${String(agent.turns ?? 0)}/${String(agent.max_turns ?? "?")}`,
    `context=${context}`,
    `compactions=${String(usage.compactions ?? 0)}`,
    `elapsed=${String(agent.elapsed_seconds ?? 0)}s`,
  ];
  if (agent.worktree_path) parts.push(`worktree=${String(agent.worktree_path)}`);
  if (agent.resumable) parts.push("resumable");
  if (agent.error) parts.push(`error=${String(agent.error)}`);
  if (agent.worktree_cleanup_error) parts.push(`worktree_cleanup_error=${String(agent.worktree_cleanup_error)}`);
  return parts.join(" ");
}

export function parseAgentsCommand(rawArgs: string) {
  const raw = String(rawArgs ?? "");
  const trimmedStart = raw.trimStart();
  const firstWs = trimmedStart.search(/\s/);
  const sub = (firstWs < 0 ? trimmedStart : trimmedStart.slice(0, firstWs)).toLowerCase() || "list";
  const rest = firstWs < 0 ? "" : trimmedStart.slice(firstWs + 1);
  if (sub === "send") {
    const sendRest = rest.replace(/^\s+/, "");
    const match = /^(\S+)(?:\s([\s\S]*))?$/.exec(sendRest);
    return { sub, rest, id: match?.[1], message: match?.[2] ?? "", all: false, removeWorktree: false };
  }
  if (sub === "close" || sub === "close-all") {
    const items = rest.trim().split(/\s+/).filter(Boolean);
    const removeWorktree = items.includes("--remove-worktree");
    if (sub === "close-all") {
      return { sub, rest, id: undefined, message: undefined, all: true, removeWorktree };
    }
    return {
      sub,
      rest,
      id: items[0],
      message: undefined,
      all: items[0]?.toLowerCase() === "all",
      removeWorktree,
    };
  }
  return { sub, rest, id: rest.trim().split(/\s+/)[0], message: undefined, all: false, removeWorktree: false };
}

export default function miniSubagentExtension(pi: ExtensionAPI, options: ManagerOptions = {}): void {
  const governance = registerGovernance(pi);
  let manager: MiniSubagentManager | undefined;
  let uiCtx: ExtensionContext | undefined;
  let widgetTui: { requestRender?: () => void } | undefined;
  let widgetTimer: NodeJS.Timeout | undefined;
  let widgetCache: { at: number; agents: Record<string, unknown>[] } | undefined;

  // Receipts finished while the parent is still streaming are held until agent_end and then dropped if the
  // parent already read that run by id (consumedRunTokens) or closed the agent. A receipt arriving while the
  // parent is idle wakes it immediately. Pi delivers a followUp queued from an agent_end handler as a continuation.
  // Keyed by agent and run token: two finished runs of one agent never overwrite each other.
  const pendingReceipts = new Map<string, FollowUpSummary>();
  const receiptKey = (summary: FollowUpSummary) => `${summary.agent_id}:${summary.run_token}`;
  let parentStreaming = false;
  const releaseReceipt = (summary: FollowUpSummary) => {
    if (manager?.receiptConsumed(summary.agent_id, summary.run_token)) return;
    try {
      pi.sendMessage(
        {
          customType: "mini-subagent",
          content: `[mini-subagent] ${JSON.stringify(summary)}. Use agent_status with agent_id to read details.`,
          display: true,
          details: summary,
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
    } catch {
      // Notification failures must not crash the parent session.
    }
  };
  pi.on("agent_start", () => { parentStreaming = true; });
  pi.on("agent_end", () => {
    parentStreaming = false;
    const receipts = [...pendingReceipts.values()];
    pendingReceipts.clear();
    for (const receipt of receipts) releaseReceipt(receipt);
  });

  const setStatus = (count: number) => {
    if (uiCtx?.hasUI) {
      uiCtx.ui.setStatus(STATUS_KEY, count > 0 ? `⏳ ${count} agents` : undefined);
    }
  };
  // Manager events only nudge the TUI; the widget re-reads the snapshot when it renders. No idle timer.
  const scheduleWidgetRefresh = () => {
    widgetCache = undefined; // drop the memo at once so the next frame sees fresh state
    if (widgetTimer) return;
    widgetTimer = setTimeout(() => {
      widgetTimer = undefined;
      widgetTui?.requestRender?.();
    }, WIDGET_REFRESH_MS);
    widgetTimer.unref?.();
  };
  const clearWidgetRefresh = () => {
    if (widgetTimer) clearTimeout(widgetTimer);
    widgetTimer = undefined;
    widgetTui = undefined;
    widgetCache = undefined;
  };
  // The TUI may render widgets on every frame; read the manager snapshot at most once per throttle window.
  const widgetAgents = () => {
    const now = Date.now();
    if (!widgetCache || now - widgetCache.at >= WIDGET_REFRESH_MS) {
      widgetCache = { at: now, agents: manager?.snapshot().agents ?? [] };
    }
    return widgetCache.agents;
  };
  const installWidget = (ctx: ExtensionContext | undefined) => {
    if (!ctx?.hasUI || typeof ctx.ui.setWidget !== "function") return;
    ctx.ui.setWidget(STATUS_KEY, (tui: { requestRender?: () => void }, theme: { fg(color: string, text: string): string }) => {
      widgetTui = tui;
      return {
        render: (width: number) => renderAgentWidget(widgetAgents(), width, (kind, text) => theme.fg(kind, text)) ?? [],
        invalidate() {},
      };
    });
  };

  const ensureManager = () => {
    if (!manager) {
      manager = new MiniSubagentManager({
        ...options,
        onEditConflict: (message, callId) => governance(uiCtx).diagnostics.record(STATUS_KEY, "edit_conflict", message, callId),
        sendFollowUp: (summary) => {
          if (parentStreaming) pendingReceipts.set(receiptKey(summary), summary);
          else releaseReceipt(summary);
        },
        onActiveCountChange: (count) => setStatus(count),
      });
      manager.subscribe(scheduleWidgetRefresh);
      installWidget(uiCtx);
    }
    return manager;
  };

  pi.on("before_agent_start", (event) => applyPromptSection(event, "mini_subagent_policy",
    "Use readonly for inspection and worktree isolation for parallel edits in the same checkout. " + AUTOWAKE_GUIDANCE));

  pi.on("session_start", async (_event, ctx) => {
    const previous = manager;
    manager = undefined;
    uiCtx = ctx;
    clearWidgetRefresh();
    pendingReceipts.clear();
    parentStreaming = false;
    if (ctx.hasUI) {
      if (typeof ctx.ui.setWidget === "function") ctx.ui.setWidget(STATUS_KEY, undefined);
      ctx.ui.setStatus(STATUS_KEY, undefined);
    }
    if (previous) {
      previous.detachCallbacks();
      await previous.shutdown().catch(() => undefined);
    }
    installWidget(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const current = manager;
    manager = undefined;
    uiCtx = ctx;
    clearWidgetRefresh();
    pendingReceipts.clear();
    parentStreaming = false;
    if (ctx.hasUI) {
      if (typeof ctx.ui.setWidget === "function") ctx.ui.setWidget(STATUS_KEY, undefined);
      ctx.ui.setStatus(STATUS_KEY, undefined);
    }
    if (current) {
      current.detachCallbacks();
      await current.shutdown().catch(() => undefined);
    }
  });

  pi.registerTool({
    name: "agent_spawn",
    label: "Agent spawn",
    description:
      `Start an asynchronous in-process subagent. Both modes use read/grep/find/ls, optional fffind/ffgrep and cc-safety-net. Edit adds edit/write and native foreground bash with shell-guard. Worktree isolation is available only for edit and is detached from baseHead, excluding uncommitted parent changes. Returns immediately with status starting. Concurrency: max 4 active; edit+none is limited to 1 per Git checkout or overlapping directory, including active pi-bot editors (use isolation: "worktree" for max 2 parallel edits in the same repo, or separate cwd per repo). ${READONLY_SLOT_GUIDANCE}`,
    parameters: spawnSchema,
    async execute(callId, params, _signal, _onUpdate, ctx) {
      uiCtx = ctx;
      const instance = ensureManager();
      const result = instance.spawn(params as SpawnParams, parentSnapshot(pi, ctx), callId);
      if (!isProbe(callId)) governance(ctx).polls.reset();
      return toolResult(result);
    },
  });

  pi.registerTool({
    name: "agent_status",
    label: "Agent status",
    description:
      "List subagents or inspect one by agent_id. wait_ms is only for brief waits—never loop it for long tasks. Supports UTF-8-safe result_offset pagination (<=4KB per response), optional recent log, context usage, and worktree status/diff stats. Completed runs auto-wake the parent (notify_on_exit, default true): end your turn instead of polling; repeated no-progress checks are stopped by a circuit breaker.",
    parameters: statusSchema,
    async execute(callId, params, signal, _onUpdate, ctx) {
      uiCtx = ctx;
      const instance = ensureManager();
      const id = params.agent_id;
      // Listing and synthetic probes never count. Finished agents skip beginPoll below,
      // so paging their results with result_offset is unaffected by the breaker.
      if (!id || isProbe(callId)) return toolResult(await instance.status(params, signal));
      const poll = instance.beginPoll(id);
      if (!poll) return toolResult(await instance.status(params, signal));

      const { polls, diagnostics } = governance(ctx);
      // Turning the log on or advancing a page is a new read, not a repeat of the same answer.
      const decision = polls.poll("agent_status", id, [poll.fingerprint, params.include_log === true, params.result_offset ?? 0]);
      const target = { ...params, agent_id: id };
      if (poll.progressed) return toolResult(instance.pollSnapshot(target).status);
      if (decision !== "break") {
        const result = await instance.status(params, signal, poll.fingerprint);
        // Never discard a terminal snapshot that status() already delivered and consumed.
        const st = String((result as Record<string, unknown>).status ?? "");
        if (decision === "ok" || st === "completed" || st === "failed" || st === "timed_out" || st === "closed") {
          return toolResult(result);
        }
      }
      // Recheck after a brief wait. The breaker trips on no progress even for a muted run; the guidance must not
      // promise a wake-up the parent explicitly turned off.
      const { unchanged, wakeArmed, status } = instance.pollSnapshot(target, poll.fingerprint);
      if (!unchanged) return toolResult(status);
      const stopped = decision === "break";
      const rule = stopped ? "poll_break" : "poll_warn";
      const head = `agent_status ${id} has made no progress. ${stopped ? "Circuit breaker stopped this check" : "Repeated checks will be stopped"}. `;
      const message = wakeArmed
        ? head + "Auto-wake is enabled. End your turn when idle and wait for notification. Do not sleep or poll again."
        : head + "Auto-wake is muted for this run (notify_on_exit: false). Do not tight-poll: call agent_send with notify_on_exit: true to re-arm auto-wake before waiting, or check again only after other work makes progress.";
      if (stopped) diagnostics.record(STATUS_KEY, rule, message, callId);
      return toolResult({ ...status, warning: formatDiagnostic(STATUS_KEY, rule, message), circuit_breaker: stopped }, stopped);
    },
  });

  pi.registerTool({
    name: "agent_send",
    label: "Agent send",
    description:
      "Send a follow-up to a subagent. Running: enqueue a message (max 4) and/or raise max_turns live without interrupting it (message may be omitted), and set notify_on_exit: false to mute the current run's wake-up (true re-arms it). Completed: start a new run on the same session (message required, optional max_turns for the new budget). Paused by max_turns (status failed, resumable: true): continue in place, reusing context and worktree (message optional, defaults to a short continuation). Other states reject; spawn a new agent instead.",
    parameters: sendSchema,
    async execute(callId, params, _signal, _onUpdate, ctx) {
      uiCtx = ctx;
      const instance = ensureManager();
      const result = await instance.send(params as SendParams, callId);
      if (!isProbe(callId)) governance(ctx).polls.reset();
      return toolResult(result);
    },
  });

  pi.registerTool({
    name: "agent_close",
    label: "Agent close",
    description: "Close one subagent or all subagents. remove_worktree=true is allowed only with a single agent_id and removes a registered worktree; clean worktrees are auto-cleaned only when safe, otherwise retained with their status fields.",
    parameters: closeSchema,
    async execute(callId, params, _signal, _onUpdate, ctx) {
      uiCtx = ctx;
      const instance = ensureManager();
      const result = await instance.close(params as CloseParams);
      if (!isProbe(callId)) governance(ctx).polls.reset();
      return toolResult(result as Record<string, unknown>);
    },
  });

  pi.registerCommand("agents", {
    description: "Manage mini-subagents: /agents [list|view [id]|watch [id]|show <id>|send <id> <text>|close <id> [--remove-worktree]|close all|close-all]",
    async handler(args, ctx) {
      if (!ctx.hasUI) return;
      uiCtx = ctx;
      const instance = ensureManager();
      const parsed = parseAgentsCommand(String(args ?? ""));
      const { sub, id, message, all, removeWorktree } = parsed;
      const showDetail = async (target: string) => {
        const detail = await instance.details(target);
        const { result, log, diff_stat, ...summary } = detail as Record<string, unknown>;
        const blocks = [JSON.stringify(summary, null, 2)];
        if (result) blocks.push(`RESULT\n${String(result)}`);
        if (log) blocks.push(`LOG\n${String(log)}`);
        if (diff_stat) blocks.push(`DIFF\n${String(diff_stat)}`);
        ctx.ui.notify(blocks.join("\n\n"), "info");
      };
      try {
        if (sub === "list") {
          const result = await instance.status({});
          const agents = (result as { agents?: Record<string, unknown>[] }).agents ?? [];
          const lines = agents.length ? agents.map(agentLine).join("\n") : "No subagents";
          ctx.ui.notify(`${lines}\n${governance(ctx).diagnostics.summary()}`, "info");
          return;
        }
        if (sub === "show") {
          if (!id) throw new Error("Usage: /agents show <id>");
          await showDetail(id);
          return;
        }
        if (sub === "view" || sub === "watch") {
          const agents = ((await instance.status({})) as { agents?: Record<string, unknown>[] }).agents ?? [];
          if (agents.length === 0) {
            ctx.ui.notify("No subagents", "info");
            return;
          }
          const focus = id && agents.some((agent) => agent.agent_id === id) ? id : undefined;
          if (typeof ctx.ui.custom !== "function") {
            // No overlay support (RPC/JSON hosts): degrade to the text view of the focused or newest agent.
            await showDetail(String((focus ?? agents[0].agent_id) as string));
            return;
          }
          await ctx.ui.custom<ViewerResult>(
            (tui, theme, _keybindings, done) => createAgentsViewerComponent(instance, {
              focusId: focus,
              tui: tui as unknown as { requestRender?: () => void; terminal?: { rows?: number } },
              colorize: (kind, text) => theme.fg(kind, text),
              done,
            }),
            { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%" } },
          );
          return;
        }
        if (sub === "send") {
          if (!id || !(message ?? "").trim()) throw new Error("Usage: /agents send <id> <text>");
          const result = await instance.send({ agent_id: id, message: message ?? "" });
          governance(ctx).polls.reset();
          ctx.ui.notify(agentLine(result), "info");
          return;
        }
        if (sub === "close" || sub === "close-all") {
          if (all) {
            if (removeWorktree) throw new Error("remove_worktree can only be used with a single agent_id");
            const result = await instance.close({ agent_id: "all" });
            governance(ctx).polls.reset();
            const agents = (result as { agents?: Record<string, unknown>[] }).agents ?? [];
            ctx.ui.notify(agents.length ? agents.map(agentLine).join("\n") : "No subagents", "info");
            return;
          }
          if (!id) throw new Error("Usage: /agents close <id> [--remove-worktree]|close all");
          const result = await instance.close({ agent_id: id, remove_worktree: removeWorktree });
          governance(ctx).polls.reset();
          ctx.ui.notify(agentLine(result as Record<string, unknown>), "info");
          return;
        }
        ctx.ui.notify(AGENTS_USAGE, "warning");
      } catch (error) {
        ctx.ui.notify(redact(error instanceof Error ? error.message : String(error)), "error");
      }
    },
  });
}
