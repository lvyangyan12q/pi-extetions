import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ContextTrimmer, formatBytes, type ContextTrimStatus } from "./trimmer.ts";

const STATUS_KEY = "context-trim";
const USAGE = "Usage: /context-trim [status|on|off|now|reset]";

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

export default function registerContextTrim(pi: ExtensionAPI, options: ContextTrimOptions = {}) {
  const trimmer = options.trimmer ?? new ContextTrimmer();
  let uiCtx: ExtensionContext | undefined;
  /** Re-sync the status bar on the next request after `/context-trim now` or `off -> on` (no per-turn churn). */
  let statusDirty = false;
  const setStatus = (text: string | undefined) => {
    if (uiCtx?.hasUI) uiCtx.ui.setStatus(STATUS_KEY, text);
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

  pi.on("session_start", (_event, ctx) => {
    uiCtx = ctx;
    statusDirty = false;
    trimmer.clearSession();
    setStatus(undefined);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    uiCtx = ctx;
    statusDirty = false;
    trimmer.clearSession();
    setStatus(undefined);
  });

  // `/tree` switched to another branch: its history is a different conversation, so nothing carries over.
  pi.on("session_tree", (_event, ctx) => {
    uiCtx = ctx;
    statusDirty = false;
    trimmer.onBranchSwitch();
    setStatus(undefined);
  });

  // The frozen placeholders pointed at history that compaction rewrote; start over and nudge when it keeps happening.
  pi.on("session_compact", (event, ctx) => {
    uiCtx = ctx;
    statusDirty = false;
    const reminder = trimmer.onCompacted(event.reason === "manual");
    setStatus(undefined);
    if (reminder && ctx?.hasUI) ctx.ui.notify(reminder, "warning");
  });

  pi.registerCommand("context-trim", {
    description: "查看或调整早期大工具输出的微压缩（用法: /context-trim [status|on|off|now|reset]）",
    async handler(args, ctx) {
      if (!ctx.hasUI) return;
      uiCtx = ctx;
      const sub = (args.trim().split(/\s+/)[0] || "status").toLowerCase();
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
        ctx.ui.notify(count > 0
          ? `context-trim: 已立即冻结 ${count} 条早期大输出，下一次 LLM 请求生效`
          : "context-trim: 当前没有保护窗口外的达标早期大输出", "info");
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
