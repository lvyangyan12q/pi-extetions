// On-demand context breakdown analyzer and interactive overlay viewer for `/context`.
// Pure Node (zero Pi SDK / typebox runtime imports); anchors on real provider usage instead of raw chars/4.
import { redact } from "../_shared/core/diagnostics.ts";
import { clipDisplayWidth, normalizeTerminalKey, stripControlSequences, TERMINAL_KEYS } from "../_shared/core/display.ts";
import { utf8ByteLength } from "../_shared/core/utf8.ts";
import { formatBytes, formatFreezeNotice, IMAGE_WEIGHT_BYTES, type ContextTrimmer, type ContextTrimStatus, type InspectedToolResult } from "./trimmer.ts";

export type ColorKind = "accent" | "dim" | "error" | "muted" | "success" | "text" | "warning";
export type Colorize = (kind: ColorKind, text: string) => string;

export interface ContextUsageInput {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface ToolInfoLike {
  name: string;
  description?: string;
  parameters?: unknown;
}

export interface ContextSnapshotInput {
  messages: readonly unknown[];
  systemPrompt?: string;
  tools?: readonly ToolInfoLike[];
  contextUsage?: ContextUsageInput;
  modelLabel?: string;
  /** Compaction reserveTokens for the active model (trigger = contextWindow - reserveTokens). */
  reserveTokens?: number | null;
  trimmer: ContextTrimmer;
}

export type UsageSource = "provider" | "provider+est" | "estimated" | "unknown";

export interface CategoryBreakdown {
  id: "system" | "tools" | "summary" | "user" | "assistant" | "tool_results";
  label: string;
  rawBytes: number;
  effectiveBytes: number;
  calibratedTokens: number | null;
  sharePercent: number;
  count: number;
}

export interface ToolGroupBreakdown {
  toolName: string;
  count: number;
  rawBytes: number;
  effectiveBytes: number;
  savedBytes: number;
  frozenCount: number;
  pendingCount: number;
  calibratedTokens: number | null;
}

export interface CacheStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cacheHitPercent: number | null;
}

export interface ContextBreakdown {
  modelLabel: string;
  contextWindow: number;
  reserveTokens: number | null;
  compactionTriggerTokens: number | null;
  anchorTokens: number | null;
  usageSource: UsageSource;
  trailingMessages: number;
  percentOfWindow: number | null;
  headroomToCompaction: number | null;
  bytesPerToken: number | null;
  cache: CacheStats | null;
  totalRawBytes: number;
  totalEffectiveBytes: number;
  totalSavedBytes: number;
  trimStatus: ContextTrimStatus;
  categories: CategoryBreakdown[];
  toolGroups: ToolGroupBreakdown[];
  topToolResults: InspectedToolResult[];
}

function safeJsonBytes(value: unknown): number {
  try {
    return utf8ByteLength(JSON.stringify(value) ?? "");
  } catch {
    return 0;
  }
}

function contentBytes(content: unknown): number {
  if (typeof content === "string") return utf8ByteLength(content);
  if (!Array.isArray(content)) return content ? safeJsonBytes(content) : 0;
  let total = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const typed = block as Record<string, unknown>;
    if (typed.type === "text" && typeof typed.text === "string") total += utf8ByteLength(typed.text);
    else if (typed.type === "thinking" && typeof typed.thinking === "string") total += utf8ByteLength(typed.thinking);
    else if (typed.type === "toolCall") total += utf8ByteLength(String(typed.name ?? "")) + safeJsonBytes(typed.arguments);
    else if (typed.type === "image") total += IMAGE_WEIGHT_BYTES;
    else total += safeJsonBytes(block);
  }
  return total;
}

function extractUsage(message: unknown): CacheStats | null {
  if (!message || typeof message !== "object") return null;
  const typed = message as Record<string, unknown>;
  if (typed.role !== "assistant") return null;
  if (typed.stopReason === "aborted" || typed.stopReason === "error") return null;
  const usage = typed.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== "object") return null;
  const input = Number(usage.input ?? 0) || 0;
  const output = Number(usage.output ?? 0) || 0;
  const cacheRead = Number(usage.cacheRead ?? 0) || 0;
  const cacheWrite = Number(usage.cacheWrite ?? 0) || 0;
  const totalTokens = Number(usage.totalTokens ?? 0) || (input + output + cacheRead + cacheWrite);
  if (totalTokens <= 0) return null;
  const cacheDenom = input + cacheRead + cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cacheHitPercent: cacheDenom > 0 ? (cacheRead / cacheDenom) * 100 : null,
  };
}

export function formatTokens(tokens: number | null): string {
  if (tokens === null || !Number.isFinite(tokens)) return "?";
  const abs = Math.abs(tokens);
  const sign = tokens < 0 ? "-" : "";
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  return `${Math.round(tokens)}`;
}

export function extractAssistantUsage(message: unknown): CacheStats | null {
  return extractUsage(message);
}

/**
 * Strictly O(1) status-bar summary for `agent_end`: reads only the single cached `CacheStats`
 * from `message_end` and `ctx.model.contextWindow` (zero branch scan, zero array iteration,
 * zero `ctx.getContextUsage()` call). Returns undefined when no valid usage exists.
 */
function compactionTrigger(window: number, reserveTokens?: number | null): number | null {
  return window > 0 && typeof reserveTokens === "number" && reserveTokens >= 0
    ? Math.max(0, window - reserveTokens)
    : null;
}

export function formatUsageStatus(
  usage: CacheStats | null | undefined,
  contextWindow?: number,
  reserveTokens?: number | null,
): string | undefined {
  const tokens = usage?.totalTokens ?? null;
  if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) return undefined;
  const window = typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 0;
  const trigger = compactionTrigger(window, reserveTokens);
  const denom = trigger !== null ? `/${formatTokens(trigger)}` : "";
  const ch = usage && usage.cacheHitPercent !== null ? ` · CH ${usage.cacheHitPercent.toFixed(0)}%` : "";
  return `ctx ${formatTokens(tokens)}${denom}${ch}`;
}

/** Pure, side-effect-free context breakdown anchored on real provider usage. */
export function analyzeContext(input: ContextSnapshotInput): ContextBreakdown {
  const { messages, trimmer } = input;
  const trimStatus = trimmer.status();
  const inspected = trimmer.inspectEntries(messages);
  const inspectedByMsgIndex = new Map(inspected.map((entry) => [entry.messageIndex, entry]));

  const systemBytes = utf8ByteLength(input.systemPrompt ?? "");
  const tools = input.tools ?? [];
  let toolSchemaBytes = 0;
  for (const tool of tools) {
    toolSchemaBytes += utf8ByteLength(tool.name ?? "") + utf8ByteLength(tool.description ?? "") + safeJsonBytes(tool.parameters);
  }

  let summaryBytes = 0;
  let summaryCount = 0;
  let userBytes = 0;
  let userCount = 0;
  let assistantBytes = 0;
  let assistantCount = 0;
  let rawToolResultBytes = 0;
  let effectiveToolResultBytes = 0;
  let toolResultCount = 0;

  let lastCache: CacheStats | null = null;
  let trailingMessages = 0;

  for (let index = 0; index < messages.length; index++) {
    const msg = messages[index];
    if (!msg || typeof msg !== "object") continue;
    const typed = msg as Record<string, unknown>;
    const role = String(typed.role ?? "");
    // Pi supplies the system prompt separately and excludes !! commands from convertToLlm().
    if (role === "system" || (role === "bashExecution" && typed.excludeFromContext)) continue;
    trailingMessages++;
    if (role === "toolResult") {
      const info = inspectedByMsgIndex.get(index);
      const raw = info ? info.rawBytes : contentBytes(typed.content);
      const eff = info ? info.effectiveBytes : raw;
      rawToolResultBytes += raw;
      effectiveToolResultBytes += eff;
      toolResultCount++;
    } else if (role === "compactionSummary" || role === "branchSummary") {
      summaryBytes += utf8ByteLength(String(typed.summary ?? "")) + contentBytes(typed.content);
      summaryCount++;
    } else if (role === "user") {
      userBytes += contentBytes(typed.content);
      userCount++;
    } else if (role === "assistant") {
      assistantBytes += contentBytes(typed.content);
      assistantCount++;
      // Pi explicitly returns null after compaction until a new assistant usage exists.
      const usage = input.contextUsage?.tokens === null ? null : extractUsage(msg);
      if (usage) {
        lastCache = usage;
        trailingMessages = 0;
      }
    } else {
      userBytes += contentBytes(typed.content ?? typed);
      userCount++;
    }
  }

  const reportedTokens = input.contextUsage?.tokens ?? null;
  const contextWindow = input.contextUsage?.contextWindow ?? 0;

  let anchorTokens: number | null = null;
  let usageSource: UsageSource = "unknown";
  if (reportedTokens !== null && reportedTokens > 0) {
    anchorTokens = Math.round(reportedTokens);
    usageSource = lastCache ? (trailingMessages === 0 ? "provider" : "provider+est") : "estimated";
  } else if (lastCache && trailingMessages === 0) {
    anchorTokens = Math.round(lastCache.totalTokens);
    usageSource = "provider";
  }

  const totalRawBytes = systemBytes + toolSchemaBytes + summaryBytes + userBytes + assistantBytes + rawToolResultBytes;
  const totalEffectiveBytes = systemBytes + toolSchemaBytes + summaryBytes + userBytes + assistantBytes + effectiveToolResultBytes;
  const totalSavedBytes = Math.max(0, totalRawBytes - totalEffectiveBytes);

  if (anchorTokens === null && totalEffectiveBytes > 0) {
    // Only fall back to rough estimation when neither provider usage nor Pi getContextUsage() is available.
    anchorTokens = Math.round(totalEffectiveBytes / 3.2);
    usageSource = "estimated";
  }

  const bytesPerToken = anchorTokens && anchorTokens > 0 && totalEffectiveBytes > 0
    ? totalEffectiveBytes / anchorTokens
    : null;
  const calibrate = (bytes: number): number | null =>
    anchorTokens !== null && totalEffectiveBytes > 0 ? Math.round((anchorTokens * bytes) / totalEffectiveBytes) : null;
  const share = (bytes: number): number =>
    totalEffectiveBytes > 0 ? (bytes / totalEffectiveBytes) * 100 : 0;

  const categories: CategoryBreakdown[] = [
    { id: "system", label: "System Prompt", rawBytes: systemBytes, effectiveBytes: systemBytes, calibratedTokens: calibrate(systemBytes), sharePercent: share(systemBytes), count: systemBytes > 0 ? 1 : 0 },
    { id: "tools", label: "Active Tool Schemas", rawBytes: toolSchemaBytes, effectiveBytes: toolSchemaBytes, calibratedTokens: calibrate(toolSchemaBytes), sharePercent: share(toolSchemaBytes), count: tools.length },
    { id: "summary", label: "Compaction / Branch Summary", rawBytes: summaryBytes, effectiveBytes: summaryBytes, calibratedTokens: calibrate(summaryBytes), sharePercent: share(summaryBytes), count: summaryCount },
    { id: "user", label: "User Messages", rawBytes: userBytes, effectiveBytes: userBytes, calibratedTokens: calibrate(userBytes), sharePercent: share(userBytes), count: userCount },
    { id: "assistant", label: "Assistant (Text/Thinking/Calls)", rawBytes: assistantBytes, effectiveBytes: assistantBytes, calibratedTokens: calibrate(assistantBytes), sharePercent: share(assistantBytes), count: assistantCount },
    { id: "tool_results", label: "Tool Results (Effective)", rawBytes: rawToolResultBytes, effectiveBytes: effectiveToolResultBytes, calibratedTokens: calibrate(effectiveToolResultBytes), sharePercent: share(effectiveToolResultBytes), count: toolResultCount },
  ];

  const groupMap = new Map<string, ToolGroupBreakdown>();
  for (const entry of inspected) {
    let group = groupMap.get(entry.toolName);
    if (!group) {
      group = { toolName: entry.toolName, count: 0, rawBytes: 0, effectiveBytes: 0, savedBytes: 0, frozenCount: 0, pendingCount: 0, calibratedTokens: null };
      groupMap.set(entry.toolName, group);
    }
    group.count++;
    group.rawBytes += entry.rawBytes;
    group.effectiveBytes += entry.effectiveBytes;
    group.savedBytes += entry.savedBytes;
    if (entry.state === "frozen") group.frozenCount++;
    if (entry.state === "pending") group.pendingCount++;
  }
  const toolGroups = [...groupMap.values()]
    .map((group) => ({ ...group, calibratedTokens: calibrate(group.effectiveBytes) }))
    .sort((a, b) => b.effectiveBytes - a.effectiveBytes || b.rawBytes - a.rawBytes || a.toolName.localeCompare(b.toolName));

  const topToolResults = [...inspected]
    .filter((entry) => entry.rawBytes > 0)
    .sort((a, b) => b.effectiveBytes - a.effectiveBytes || b.rawBytes - a.rawBytes)
    .slice(0, 10);

  const reserveTokens = input.reserveTokens ?? null;
  const compactionTriggerTokens = compactionTrigger(contextWindow, reserveTokens);
  const percentOfWindow = contextWindow > 0 && anchorTokens !== null ? (anchorTokens / contextWindow) * 100 : (input.contextUsage?.percent ?? null);
  const headroomToCompaction = compactionTriggerTokens !== null && anchorTokens !== null ? compactionTriggerTokens - anchorTokens : null;

  return {
    modelLabel: input.modelLabel || "unknown",
    contextWindow,
    reserveTokens,
    compactionTriggerTokens,
    anchorTokens,
    usageSource,
    trailingMessages,
    percentOfWindow,
    headroomToCompaction,
    bytesPerToken,
    cache: lastCache,
    totalRawBytes,
    totalEffectiveBytes,
    totalSavedBytes,
    trimStatus,
    categories,
    toolGroups,
    topToolResults,
  };
}

function renderBar(percent: number, slots = 20): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * slots);
  return `${"█".repeat(filled)}${"░".repeat(slots - filled)}`;
}

function sourceLabel(source: UsageSource, trailing: number): string {
  if (source === "provider") return "provider 实测";
  if (source === "provider+est") return `provider 实测 + ${trailing} 条新消息估算`;
  if (source === "estimated") return "尚无 provider usage（粗估）";
  return "未知";
}

function stateBadge(state: InspectedToolResult["state"]): string {
  switch (state) {
    case "frozen": return "已裁剪";
    case "protected": return "保护窗口";
    case "pending": return "待触发";
    case "ignored": return "保留原文";
    case "small": return "小输出";
    case "paused": return "已暂停";
  }
}

function fit(line: string, width: number): string {
  return clipDisplayWidth(stripControlSequences(line).replace(/\n/g, " "), width);
}

/** Build full multi-line report lines (shared by TUI overlay and headless notify fallback). */
export function buildContextLines(report: ContextBreakdown, width = 100): string[] {
  const lines: string[] = [];
  const pct = report.percentOfWindow !== null ? `${report.percentOfWindow.toFixed(1)}%` : "?%";
  const win = report.contextWindow > 0 ? formatTokens(report.contextWindow) : "?";
  const used = formatTokens(report.anchorTokens);
  lines.push(fit(`Context View · ${report.modelLabel} · ${used} / ${win} (${pct}) [${sourceLabel(report.usageSource, report.trailingMessages)}]`, width));

  if (report.contextWindow > 0 && report.percentOfWindow !== null) {
    const bar = renderBar(report.percentOfWindow, Math.min(24, Math.max(10, Math.floor(width / 4))));
    const triggerPart = report.compactionTriggerTokens !== null
      ? ` · 自动压缩线 ${formatTokens(report.compactionTriggerTokens)} (余量 ${formatTokens(report.headroomToCompaction)})`
      : "";
    lines.push(fit(`[${bar}] ${pct}${triggerPart}`, width));
  }

  const ratioPart = report.bytesPerToken ? ` · 密度 ${report.bytesPerToken.toFixed(2)} B/tok` : "";
  const cachePart = report.cache && report.cache.cacheHitPercent !== null
    ? ` · 前缀缓存命中 ${report.cache.cacheHitPercent.toFixed(1)}% (R ${formatTokens(report.cache.cacheRead)} / W ${formatTokens(report.cache.cacheWrite)} / In ${formatTokens(report.cache.input)})`
    : "";
  lines.push(fit(`有效负载 ${formatBytes(report.totalEffectiveBytes)} (原始 ${formatBytes(report.totalRawBytes)}, context-trim 节省 ${formatBytes(report.totalSavedBytes)})${ratioPart}${cachePart}`, width));

  const ts = report.trimStatus;
  lines.push(fit(`context-trim: ${ts.enabled ? "已启用" : "已暂停"} · 冻结 ${ts.frozenCount} · 待触发 ${ts.stats.pendingCount} (${formatBytes(ts.stats.pendingBytes)}) · 保留原文 ${ts.ignoredCount} · 自动压缩 ${ts.compactionCount} 次${ts.manualCompactions > 0 ? ` (手动 ${ts.manualCompactions})` : ""}`, width));
  lines.push("");

  lines.push(fit("── 分类占比（按有效字节比例校准到真实 usage） ──", width));
  for (const cat of report.categories) {
    if (cat.rawBytes === 0 && cat.count === 0) continue;
    const tokStr = cat.calibratedTokens !== null ? `~${formatTokens(cat.calibratedTokens)} tok` : "-";
    const savedNote = cat.rawBytes > cat.effectiveBytes ? ` (原 ${formatBytes(cat.rawBytes)})` : "";
    lines.push(fit(`  ${cat.label} (${cat.count}): ${formatBytes(cat.effectiveBytes)}${savedNote} · ${cat.sharePercent.toFixed(1)}% · ${tokStr}`, width));
  }

  if (report.toolGroups.length > 0) {
    lines.push("");
    lines.push(fit("── 工具输出按工具汇总 ──", width));
    for (const group of report.toolGroups) {
      const tokStr = group.calibratedTokens !== null ? `~${formatTokens(group.calibratedTokens)} tok` : "-";
      const extra = [
        group.savedBytes > 0 ? `省 ${formatBytes(group.savedBytes)}` : "",
        group.frozenCount > 0 ? `冻 ${group.frozenCount}` : "",
        group.pendingCount > 0 ? `待 ${group.pendingCount}` : "",
      ].filter(Boolean).join(", ");
      lines.push(fit(`  ${group.toolName} ×${group.count}: ${formatBytes(group.effectiveBytes)} (${tokStr})${extra ? ` [${extra}]` : ""}`, width));
    }
  }

  if (report.topToolResults.length > 0) {
    lines.push("");
    lines.push(fit("── Top-10 最大单条工具输出 ──", width));
    report.topToolResults.forEach((entry, idx) => {
      const sizeStr = entry.savedBytes > 0
        ? `${formatBytes(entry.effectiveBytes)} (原 ${formatBytes(entry.rawBytes)})`
        : formatBytes(entry.rawBytes);
      const preview = entry.preview ? ` · ${redact(entry.preview, 80)}` : "";
      lines.push(fit(`  #${idx + 1} [${stateBadge(entry.state)}] ${entry.toolName}${entry.isError ? "(ERR)" : ""} ${sizeStr}${preview}`, width));
    });
  }

  return lines;
}

/** Compact plain-text report for hosts without overlay UI. */
export function formatContextReport(report: ContextBreakdown): string {
  return buildContextLines(report, 120).join("\n");
}

export interface ContextViewerOptions {
  loadReport: () => ContextBreakdown;
  onTrimNow?: () => number;
  tui?: { requestRender?: () => void; terminal?: { rows?: number } };
  height?: number;
  colorize?: Colorize;
  done?: () => void;
}

export interface ContextViewerComponent {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
  dispose(): void;
}

const KEY_HINT = "↑↓/PgUp/PgDn/g/G scroll · t trim now · r refresh · Esc/q close";

export function createContextViewerComponent(options: ContextViewerOptions): ContextViewerComponent {
  let report = options.loadReport();
  let scroll = 0;
  let notice = "";
  let disposed = false;
  let version = 0;
  let cache: { width: number; version: number; lines: string[] } | undefined;

  const redraw = () => {
    version++;
    cache = undefined;
    options.tui?.requestRender?.();
  };
  const totalHeight = () => {
    const rows = options.tui?.terminal?.rows;
    return Math.max(10, Math.min(80, options.height ?? (rows ? rows - 2 : 26)));
  };
  const bodyHeight = () => Math.max(4, totalHeight() - (notice ? 2 : 1));

  const build = (width: number): string[] => {
    const content = buildContextLines(report, width);
    const viewRows = bodyHeight();
    const maxScroll = Math.max(0, content.length - viewRows);
    scroll = Math.min(Math.max(0, scroll), maxScroll);
    const slice = content.slice(scroll, scroll + viewRows);
    while (slice.length < viewRows) slice.push("");
    const out = [...slice];
    if (notice) out.push(fit(notice, width));
    out.push(fit(KEY_HINT, width));
    if (!options.colorize) return out;
    const colorize = options.colorize;
    return out.map((line, index) => {
      if (index === 0 && scroll === 0) return colorize("accent", line);
      if (notice && index === out.length - 2) return colorize("warning", line);
      if (index === out.length - 1) return colorize("muted", line);
      if (line.startsWith("── ")) return colorize("dim", line);
      return line;
    });
  };

  return {
    render(width: number): string[] {
      if (cache && cache.width === width && cache.version === version) return cache.lines;
      cache = { width, version, lines: build(width) };
      return cache.lines;
    },
    handleInput(rawData: string): void {
      if (disposed || !rawData) return;
      const data = normalizeTerminalKey(rawData);
      if (!data) return;
      const page = Math.max(1, bodyHeight() - 1);
      switch (data) {
        case TERMINAL_KEYS.up:
        case "k":
          scroll = Math.max(0, scroll - 1);
          redraw();
          return;
        case TERMINAL_KEYS.down:
        case "j":
          scroll += 1;
          redraw();
          return;
        case TERMINAL_KEYS.pageUp:
          scroll = Math.max(0, scroll - page);
          redraw();
          return;
        case TERMINAL_KEYS.pageDown:
          scroll += page;
          redraw();
          return;
        case "g":
          scroll = 0;
          redraw();
          return;
        case "G":
          scroll = Number.MAX_SAFE_INTEGER;
          redraw();
          return;
        case "r":
          report = options.loadReport();
          notice = "已刷新实时上下文分布";
          redraw();
          return;
        case "t": {
          const count = options.onTrimNow ? options.onTrimNow() : 0;
          report = options.loadReport();
          notice = formatFreezeNotice(count, report.trimStatus.enabled);
          redraw();
          return;
        }
        case "q":
        case TERMINAL_KEYS.escape:
        case "\x03":
          if (!disposed) {
            disposed = true;
            options.done?.();
          }
          return;
        default:
          return;
      }
    },
    invalidate(): void {
      cache = undefined;
    },
    dispose(): void {
      disposed = true;
      cache = undefined;
    },
  };
}
