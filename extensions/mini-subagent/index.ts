import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  MiniSubagentManager,
  type CloseParams,
  type ParentSnapshot,
  type SendParams,
  type SpawnParams,
  type StatusParams,
} from "./manager.ts";
import type { GuardCommand, ModelRef } from "./runtime.ts";

const STATUS_KEY = "mini-subagent";

const spawnSchema = Type.Object({
  role: Type.String({ description: "Short role label for the subagent" }),
  prompt: Type.String({ description: "Task or instruction for the subagent" }),
  mode: Type.Optional(Type.Union([Type.Literal("readonly"), Type.Literal("edit")])),
  isolation: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("worktree")])),
  cwd: Type.Optional(Type.String({ description: "Working directory; defaults to parent cwd" })),
  model: Type.Optional(Type.String({ description: "Optional provider/modelId override; split at the first slash" })),
  thinking: Type.Optional(Type.String({ enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] })),
  max_turns: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  timeout_seconds: Type.Optional(Type.Number({ minimum: 0.001, maximum: 900 })),
  notify_on_exit: Type.Optional(Type.Boolean()),
});

const statusSchema = Type.Object({
  agent_id: Type.Optional(Type.String()),
  wait_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 30000 })),
  result_offset: Type.Optional(Type.Integer({ minimum: 0 })),
  include_log: Type.Optional(Type.Boolean()),
});

const sendSchema = Type.Object({
  agent_id: Type.String(),
  message: Type.String(),
  notify_on_exit: Type.Optional(Type.Boolean()),
});

const closeSchema = Type.Object({
  agent_id: Type.String(),
  remove_worktree: Type.Optional(Type.Boolean()),
});

function toolResult(data: Record<string, unknown>): any {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data as any,
    details: undefined,
  };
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
  if (agent.error) parts.push(`error=${String(agent.error)}`);
  if (agent.worktree_cleanup_error) parts.push(`worktree_cleanup_error=${String(agent.worktree_cleanup_error)}`);
  return parts.join(" ");
}

export default function miniSubagentExtension(pi: ExtensionAPI): void {
  let manager: MiniSubagentManager | undefined;
  let uiCtx: ExtensionContext | undefined;
  let activeCount = 0;

  const setStatus = (count: number) => {
    activeCount = count;
    if (uiCtx?.hasUI) {
      uiCtx.ui.setStatus(STATUS_KEY, count > 0 ? `⏳ ${count} agents` : undefined);
    }
  };

  const ensureManager = () => {
    if (!manager) {
      manager = new MiniSubagentManager({
        sendFollowUp: (summary) => {
          pi.sendMessage(
            {
              customType: "mini-subagent",
              content: `[mini-subagent] ${JSON.stringify(summary)}. Use agent_status with agent_id to read details.`,
              display: true,
              details: summary,
            },
            { deliverAs: "followUp", triggerTurn: true },
          );
        },
        onActiveCountChange: (count) => setStatus(count),
      });
    }
    return manager;
  };

  pi.on("session_start", async (_event, ctx) => {
    uiCtx = ctx;
    const previous = manager;
    manager = undefined;
    if (previous) await previous.shutdown().catch(() => undefined);
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
    activeCount = 0;
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    uiCtx = ctx;
    const current = manager;
    manager = undefined;
    if (current) await current.shutdown().catch(() => undefined);
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
    activeCount = 0;
  });

  pi.registerTool({
    name: "agent_spawn",
    label: "Agent spawn",
    description:
      "Start an asynchronous in-process subagent. readonly uses read/grep/find/ls plus cc-safety-net; edit adds edit/write and the native foreground bash with shell-guard + cc-safety-net. Worktree isolation is available only for edit and is detached from baseHead, excluding uncommitted parent changes. Returns immediately with status starting.",
    parameters: spawnSchema,
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      uiCtx = ctx;
      const instance = ensureManager();
      const result = instance.spawn(params as SpawnParams, parentSnapshot(pi, ctx));
      return toolResult(result);
    },
  });

  pi.registerTool({
    name: "agent_status",
    label: "Agent status",
    description:
      "List subagents or inspect one by agent_id. Supports wait_ms, UTF-8-safe result_offset pagination (<=4KB per response), optional recent log, context usage, and worktree status/diff stats.",
    parameters: statusSchema,
    async execute(_callId, params, signal, _onUpdate, ctx) {
      uiCtx = ctx;
      const instance = ensureManager();
      const result = await instance.status(params as StatusParams, signal);
      return toolResult(result as Record<string, unknown>);
    },
  });

  pi.registerTool({
    name: "agent_send",
    label: "Agent send",
    description: "Send a follow-up message to a completed subagent or enqueue one (max 4) for a running subagent. Other states reject; spawn a new agent instead.",
    parameters: sendSchema,
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      uiCtx = ctx;
      const instance = ensureManager();
      const result = await instance.send(params as SendParams);
      return toolResult(result);
    },
  });

  pi.registerTool({
    name: "agent_close",
    label: "Agent close",
    description: "Close one subagent or all subagents. remove_worktree=true is allowed only with a single agent_id and removes a registered worktree; clean worktrees are auto-cleaned only when safe, otherwise retained with their status fields.",
    parameters: closeSchema,
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      uiCtx = ctx;
      const instance = ensureManager();
      const result = await instance.close(params as CloseParams);
      return toolResult(result as Record<string, unknown>);
    },
  });

  pi.registerCommand("agents", {
    description: "Manage mini-subagents: /agents [list|show <id>|send <id> <text>|close <id> [--remove-worktree]|close-all]",
    async handler(args, ctx) {
      uiCtx = ctx;
      const instance = ensureManager();
      const text = String(args ?? "").trim();
      const parts = text ? text.split(/\s+/) : [];
      const sub = (parts[0] ?? "list").toLowerCase();
      try {
        if (sub === "list") {
          const result = await instance.status({});
          const agents = (result as { agents?: Record<string, unknown>[] }).agents ?? [];
          ctx.ui.notify(agents.length ? agents.map(agentLine).join("\n") : "No subagents", "info");
          return;
        }
        if (sub === "show") {
          const id = parts[1];
          if (!id) throw new Error("Usage: /agents show <id>");
          const detail = await instance.details(id);
          const { result, log, diff_stat, ...summary } = detail as Record<string, unknown>;
          const blocks = [JSON.stringify(summary, null, 2)];
          if (result) blocks.push(`RESULT\n${String(result)}`);
          if (log) blocks.push(`LOG\n${String(log)}`);
          if (diff_stat) blocks.push(`DIFF\n${String(diff_stat)}`);
          ctx.ui.notify(blocks.join("\n\n"), "info");
          return;
        }
        if (sub === "send") {
          const id = parts[1];
          const message = parts.slice(2).join(" ");
          if (!id || !message) throw new Error("Usage: /agents send <id> <text>");
          const result = await instance.send({ agent_id: id, message });
          ctx.ui.notify(agentLine(result), "info");
          return;
        }
        if (sub === "close") {
          const id = parts[1];
          if (!id) throw new Error("Usage: /agents close <id> [--remove-worktree]");
          const remove = parts.includes("--remove-worktree");
          const result = await instance.close({ agent_id: id, remove_worktree: remove });
          ctx.ui.notify(agentLine(result as Record<string, unknown>), "info");
          return;
        }
        if (sub === "close-all") {
          const result = await instance.close({ agent_id: "all" });
          const agents = (result as { agents?: Record<string, unknown>[] }).agents ?? [];
          ctx.ui.notify(agents.length ? agents.map(agentLine).join("\n") : "No subagents", "info");
          return;
        }
        ctx.ui.notify("Usage: /agents [list|show <id>|send <id> <text>|close <id> [--remove-worktree]|close-all]", "warning");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });
}
