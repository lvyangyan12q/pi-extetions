import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ContextTrimmer, formatBytes, formatFreezeNotice, type ContextTrimStatus } from "./trimmer.ts";
import { analyzeContext, createContextViewerComponent, extractAssistantUsage, formatContextReport, formatUsageStatus, type CacheStats, type ToolInfoLike } from "./viewer.ts";

const STATUS_KEY = "context-trim";
const USAGE_STATUS_KEY = "context-view";
const USAGE = "Usage: /context-trim [status|view|on|off|now|reset]";

export interface ContextTrimOptions {
  /** Injected by tests; defaults to a session-scoped trimmer. */
  trimmer?: ContextTrimmer;
}

function describeStatus(status: ContextTrimStatus): string {
  const { stats } = status;
  const compactions = status.manualCompactions > 0
    ? `${status.compactionCount} 次（另手动 ${status.manualCompactions} 次）`
    : `${status.compactionCount} 次`;
  return `context-trim: ${status.enabled ? "已启用" : "已暂停"} · 已裁剪 ${stats.trimmedCount} 条（本请求节省 ${formatBytes(stats.savedBytes)}）`
    + ` · 待触发 ${stats.pendingCount} 条 / ${formatBytes(stats.pendingBytes)}`
    + (status.ignoredCount > 0 ? ` · 已保留原文 ${status.ignoredCount} 条` : "")
    + ` · 本会话自动压缩 ${compactions}`;
}

function readBranchMessages(ctx: ExtensionContext): readonly unknown[] {
  const sm = ctx.sessionManager as {
    buildSessionContext?: () => { messages?: unknown[] };
    getBranch?: () => Array<{ type?: string; message?: unknown; summary?: string }>;
  } | undefined;
  if (!sm) return [];
  if (typeof sm.buildSessionContext === "function") {
    try {
      const built = sm.buildSessionContext();
      if (Array.isArray(built?.messages)) return built.messages;
    } catch {
      // Fall back to getBranch below.
    }
  }
  if (typeof sm.getBranch === "function") {
    const entries = sm.getBranch() ?? [];
    const messages: unknown[] = [];
    for (const entry of entries) {
      if (entry?.type === "message" && entry.message) messages.push(entry.message);
      else if (entry?.type === "compaction" && typeof entry.summary === "string") {
        messages.push({ role: "compactionSummary", summary: entry.summary });
      }
    }
    return messages;
  }
  return [];
}

function resolveReserveTokens(pi: ExtensionAPI, ctx: ExtensionContext): number | undefined {
  const settings = (typeof pi.getSettings === "function" ? pi.getSettings() : undefined) as {
    compaction?: { reserveTokens?: number; modelOverrides?: Record<string, { reserveTokens?: number }> };
  } | undefined;
  const compaction = settings?.compaction;
  if (!compaction) return undefined;
  const model = ctx.model as { provider?: string; id?: string } | undefined;
  const key = model?.provider && model?.id ? `${model.provider}/${model.id}` : undefined;
  const override = key ? compaction.modelOverrides?.[key]?.reserveTokens : undefined;
  if (typeof override === "number" && override > 0) return override;
  if (typeof compaction.reserveTokens === "number" && compaction.reserveTokens > 0) return compaction.reserveTokens;
  return undefined;
}

function readActiveToolInfos(pi: ExtensionAPI): ToolInfoLike[] {
  const active = new Set(typeof pi.getActiveTools === "function" ? (pi.getActiveTools() ?? []) : []);
  const all = typeof pi.getAllTools === "function" ? (pi.getAllTools() ?? []) : [];
  if (active.size === 0) return all as ToolInfoLike[];
  return (all as ToolInfoLike[]).filter((tool) => active.has(tool.name));
}

export default function registerContextTrim(pi: ExtensionAPI, options: ContextTrimOptions = {}) {
  const trimmer = options.trimmer ?? new ContextTrimmer();
  let uiCtx: ExtensionContext | undefined;
  /** Re-sync the status bar on the next request after `/context-trim now` or `off -> on` (no per-turn churn). */
  let statusDirty = false;
  let lastAssistantUsage: CacheStats | null = null;
  const setStatus = (text: string | undefined) => {
    if (uiCtx?.hasUI) uiCtx.ui.setStatus(STATUS_KEY, text);
  };
  const setUsageStatus = (text: string | undefined) => {
    if (uiCtx?.hasUI) uiCtx.ui.setStatus(USAGE_STATUS_KEY, text);
  };

  const loadContextReport = (ctx: ExtensionContext) => {
    const messages = readBranchMessages(ctx);
    const model = ctx.model as { provider?: string; id?: string } | undefined;
    const modelLabel = model?.provider && model?.id ? `${model.provider}/${model.id}` : (model?.id ?? "unknown");
    return analyzeContext({
      messages,
      systemPrompt: typeof ctx.getSystemPrompt === "function" ? ctx.getSystemPrompt() : "",
      tools: readActiveToolInfos(pi),
      contextUsage: typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined,
      modelLabel,
      reserveTokens: resolveReserveTokens(pi, ctx),
      trimmer,
    });
  };

  const openContextView = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    uiCtx = ctx;
    if (typeof ctx.ui.custom !== "function") {
      ctx.ui.notify(formatContextReport(loadContextReport(ctx)), "info");
      return;
    }
    await ctx.ui.custom((tui: any, theme: any, _kb: any, done: (value?: unknown) => void) =>
      createContextViewerComponent({
        loadReport: () => loadContextReport(ctx),
        onTrimNow: () => {
          const count = trimmer.freezePending(readBranchMessages(ctx));
          if (count > 0 && trimmer.isEnabled) statusDirty = true;
          return count;
        },
        tui,
        colorize: (kind, text) => theme.fg(kind, text),
        done: () => done(undefined),
      }), { overlay: true });
  };

  // Request-time transform only: returns a new array, never touches the session log or the input messages.
  pi.on("context", (event, ctx) => {
    uiCtx = ctx;
    const result = trimmer.trim(event.messages);
    if (result.newlyFrozen > 0 || (statusDirty && result.stats.trimmedCount > 0)) {
      statusDirty = false;
      setStatus(`✂ ${result.stats.trimmedCount} 条 −${formatBytes(result.stats.savedBytes)}`);
    } else if (statusDirty) {
      statusDirty = false;
      setStatus(undefined);
    }
    return result.messages ? { messages: result.messages } : undefined;
  });

  // Strictly O(1) footer cache: capture the latest valid assistant usage in `message_end` and render at `agent_end`.
  // Never calls `ctx.getContextUsage()` or scans `event.messages` per turn.
  pi.on("agent_start", () => {
    lastAssistantUsage = null;
  });

  pi.on("message_end", (event) => {
    const usage = extractAssistantUsage((event as { message?: unknown } | undefined)?.message);
    if (usage) lastAssistantUsage = usage;
  });

  pi.on("agent_end", (_event, ctx) => {
    uiCtx = ctx;
    if (!ctx?.hasUI) return;
    const contextWindow = (ctx.model as { contextWindow?: number } | undefined)?.contextWindow;
    const label = formatUsageStatus(lastAssistantUsage, contextWindow, resolveReserveTokens(pi, ctx));
    setUsageStatus(label);
  });

  pi.on("session_start", (_event, ctx) => {
    uiCtx = ctx;
    statusDirty = false;
    lastAssistantUsage = null;
    trimmer.clearSession();
    setStatus(undefined);
    setUsageStatus(undefined);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    uiCtx = ctx;
    statusDirty = false;
    lastAssistantUsage = null;
    trimmer.clearSession();
    setStatus(undefined);
    setUsageStatus(undefined);
  });

  // `/tree` switched to another branch: its history is a different conversation, so nothing carries over.
  pi.on("session_tree", (_event, ctx) => {
    uiCtx = ctx;
    statusDirty = false;
    lastAssistantUsage = null;
    trimmer.onBranchSwitch();
    setStatus(undefined);
    setUsageStatus(undefined);
  });

  // The frozen placeholders pointed at history that compaction rewrote; start over and nudge when it keeps happening.
  pi.on("session_compact", (event, ctx) => {
    uiCtx = ctx;
    statusDirty = false;
    lastAssistantUsage = null;
    const reminder = trimmer.onCompacted(event.reason === "manual");
    setStatus(undefined);
    setUsageStatus(undefined);
    if (reminder && ctx?.hasUI) ctx.ui.notify(reminder, "warning");
  });

  pi.registerCommand("context", {
    description: "按需查看当前上下文真实占比、前缀缓存命中率与 Top-10 大工具输出（零每轮开销）",
    async handler(_args, ctx) {
      await openContextView(ctx);
    },
  });

  pi.registerCommand("context-view", {
    description: "按需查看当前上下文真实占比、前缀缓存命中率与 Top-10 大工具输出（/context 别名）",
    async handler(_args, ctx) {
      await openContextView(ctx);
    },
  });

  pi.registerCommand("context-trim", {
    description: "查看或调整早期大工具输出的微压缩（用法: /context-trim [status|view|on|off|now|reset]）",
    async handler(args, ctx) {
      if (!ctx.hasUI) return;
      uiCtx = ctx;
      const sub = (args.trim().split(/\s+/)[0] || "status").toLowerCase();
      if (sub === "view") {
        await openContextView(ctx);
        return;
      }
      if (sub === "status") {
        ctx.ui.notify(describeStatus(trimmer.status()), "info");
        return;
      }
      if (sub === "on" || sub === "off") {
        trimmer.setEnabled(sub === "on");
        const frozen = trimmer.status().frozenCount;
        if (!trimmer.isEnabled) {
          statusDirty = false;
          setStatus(undefined);
        } else if (frozen > 0) {
          statusDirty = true;
        }
        ctx.ui.notify(sub === "on"
          ? `context-trim: 已开启微压缩${frozen > 0 ? `（沿用已冻结的 ${frozen} 条）` : ""}`
          : `context-trim: 已暂停微压缩，下一次 LLM 请求恢复完整原文（已冻结 ${frozen} 条保留，/context-trim on 恢复）。注意：已裁剪条目会立刻回到上下文，占用随之回涨`, "info");
        return;
      }
      if (sub === "now") {
        const count = trimmer.freezePending();
        if (count > 0 && trimmer.isEnabled) statusDirty = true;
        ctx.ui.notify(formatFreezeNotice(count, trimmer.isEnabled), "info");
        return;
      }
      if (sub === "reset") {
        const count = trimmer.reset();
        statusDirty = false;
        setStatus(undefined);
        ctx.ui.notify(`context-trim: 已清空冻结集合（${count} 条恢复完整原文并保持不裁剪，直到 /context-trim now、自动压缩或切换分支）；会话日志从未被改写`, "info");
        return;
      }
      ctx.ui.notify(USAGE, "warning");
    },
  });
}
