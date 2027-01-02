import { clipUtf8Head, clipUtf8Tail, utf8ByteLength } from "../_shared/core/utf8.ts";

/**
 * Early large tool outputs are replaced, batch by batch, by a short head/tail placeholder before each LLM call.
 * Trimming only happens when the pending batch reaches a threshold, never more often than the batch cooldown
 * allows, and a frozen entry always renders the same bytes, so the prompt prefix stays cache-friendly between
 * batches. Session log entries are never touched.
 */
export interface ContextTrimLimits {
  /** Newest tool results kept verbatim. */
  keepRecentToolResults: number;
  /** Smallest text payload (bytes) that may be trimmed. */
  minBytesToTrim: number;
  /** Pending early outputs are frozen together once their bytes reach this. */
  batchTriggerBytes: number;
  /** ...or once this many are pending. */
  batchTriggerCount: number;
  /** LLM requests that must pass between two automatic batches (the first batch has no cooldown). */
  minTurnsBetweenBatches: number;
  /** Pending bytes above this level freeze immediately, cooldown or not. */
  emergencyBytes: number;
  normalHeadBytes: number;
  normalTailBytes: number;
  /** Failed results keep more: the first error lines are usually at the head. */
  errorHeadBytes: number;
  errorTailBytes: number;
  /** Automatic compactions in one session before the user is nudged to /new. */
  compactionReminderAt: number;
}

export const CONTEXT_TRIM_LIMITS: ContextTrimLimits = {
  keepRecentToolResults: 8,
  minBytesToTrim: 4096,
  batchTriggerBytes: 32 * 1024,
  batchTriggerCount: 6,
  minTurnsBetweenBatches: 4,
  emergencyBytes: 128 * 1024,
  normalHeadBytes: 300,
  normalTailBytes: 250,
  errorHeadBytes: 550,
  errorTailBytes: 450,
  compactionReminderAt: 3,
};

export interface ToolResultLike {
  role: "toolResult";
  toolCallId?: string;
  toolName: string;
  content: unknown;
  isError?: boolean;
  timestamp?: number;
}

export interface TrimStats {
  /** Frozen entries actually trimmed in the latest request. */
  trimmedCount: number;
  /** Original bytes minus the full placeholder bytes, summed over the trimmed entries. */
  savedBytes: number;
  /** Early large outputs waiting for the next batch. */
  pendingCount: number;
  pendingBytes: number;
}

export interface TrimResult {
  /** New array sharing untouched messages by reference; undefined when nothing was trimmed. */
  messages?: unknown[];
  newlyFrozen: number;
  stats: TrimStats;
}

export interface ContextTrimStatus {
  enabled: boolean;
  frozenCount: number;
  /** Entries kept verbatim on purpose after /context-trim reset until `now`, compaction or a branch switch. */
  ignoredCount: number;
  stats: TrimStats;
  compactionCount: number;
  manualCompactions: number;
}

export type ToolResultTrimState = "protected" | "frozen" | "ignored" | "pending" | "small" | "paused";

/** Viewer weight only. Images never contribute to text trimming thresholds or savings. */
export const IMAGE_WEIGHT_BYTES = 1024;

export interface InspectedToolResult {
  messageIndex: number;
  toolResultIndex: number;
  key: string;
  toolName: string;
  isError: boolean;
  rawBytes: number;
  effectiveBytes: number;
  savedBytes: number;
  state: ToolResultTrimState;
  preview: string;
}

interface EarlyEntry {
  index: number;
  key: string;
  bytes: number;
  text: string;
}

const EMPTY_STATS: TrimStats = { trimmedCount: 0, savedBytes: 0, pendingCount: 0, pendingBytes: 0 };

function isToolResult(message: unknown): message is ToolResultLike {
  return !!message && typeof message === "object" && (message as { role?: unknown }).role === "toolResult";
}

function isTextBlock(block: unknown): block is { type: "text"; text: string } {
  return !!block && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string";
}

/** All text blocks joined; null when the result carries no text (images only are never trimmed). */
export function toolResultText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const texts: string[] = [];
  for (const block of content) if (isTextBlock(block)) texts.push(block.text);
  return texts.length === 0 ? null : texts.join("\n");
}

function textBytes(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let bytes = 0;
  for (const block of content) if (isTextBlock(block)) bytes += utf8ByteLength(block.text);
  return bytes;
}

function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

function entryKey(message: ToolResultLike, bytes: number, text: string, seen: Map<string, number>): string {
  if (message.toolCallId) return message.toolCallId;
  const base = `${message.role}:${message.toolName}:${message.timestamp ?? 0}:${bytes}:${fnv1aHex(text)}`;
  const occurrence = seen.get(base) ?? 0;
  seen.set(base, occurrence + 1);
  return `${base}#${occurrence}`;
}

interface Placeholder {
  text: string;
  /** Bytes of head + tail kept from the original. */
  keptBytes: number;
  /** Bytes of the whole placeholder text. */
  bytes: number;
}

/** The head/tail are clipped exactly once here; both the placeholder and the savings derive from this result. */
function composePlaceholder(toolName: string, fullText: string, origBytes: number, isError: boolean, limits: ContextTrimLimits): Placeholder {
  const head = clipUtf8Head(fullText, isError ? limits.errorHeadBytes : limits.normalHeadBytes).text;
  const tail = clipUtf8Tail(fullText, isError ? limits.errorTailBytes : limits.normalTailBytes);
  const keptBytes = utf8ByteLength(head) + utf8ByteLength(tail);
  const text = `[context-trim: trimmed ${toolName} output (${origBytes}B -> ${keptBytes}B; full output remains in session log)]\n`
    + `${head}\n... (${Math.max(0, origBytes - keptBytes)}B omitted) ...\n${tail}`;
  return { text, keptBytes, bytes: utf8ByteLength(text) };
}

/** Stable placeholder: derived only from the original output, so the same entry renders identical bytes every turn. */
export function buildPlaceholder(toolName: string, fullText: string, origBytes: number, isError: boolean, limits: ContextTrimLimits): string {
  return composePlaceholder(toolName, fullText, origBytes, isError, limits).text;
}

/** Shallow copy with the first text block replaced by the placeholder; other text blocks dropped, non-text blocks kept by reference. */
function trimToolResult(message: ToolResultLike, fullText: string, origBytes: number, limits: ContextTrimLimits): { message: unknown; placeholderBytes: number } {
  const placeholder = composePlaceholder(message.toolName, fullText, origBytes, message.isError === true, limits);
  const content = Array.isArray(message.content) ? message.content : [];
  const nextContent: unknown[] = [];
  let placed = false;
  for (const block of content) {
    if (isTextBlock(block)) {
      if (!placed) {
        nextContent.push({ type: "text", text: placeholder.text });
        placed = true;
      }
    } else {
      nextContent.push(block);
    }
  }
  return { message: { ...message, content: nextContent }, placeholderBytes: placeholder.bytes };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Shared human-readable feedback for `/context-trim now` and the `/context` overlay `t` key. */
export function formatFreezeNotice(count: number, enabled: boolean): string {
  if (count <= 0) return "context-trim: 当前没有可新增冻结的早期大输出";
  return enabled
    ? `context-trim: 已立即冻结 ${count} 条早期大输出，下一次 LLM 请求生效`
    : `context-trim: 已冻结 ${count} 条早期大输出（当前已暂停，/context-trim on 恢复后在下一次 LLM 请求生效）`;
}

export class ContextTrimmer {
  private readonly limits: ContextTrimLimits;
  private readonly frozen = new Set<string>();
  private pending = new Map<string, number>();
  /** Early entries from the latest request (key -> bytes), including ignored ones; the input for `now`. */
  private candidates = new Map<string, number>();
  private readonly ignored = new Set<string>();
  private enabled = true;
  private compactionCount = 0;
  private manualCompactions = 0;
  /** LLM requests since the last automatic batch; starts "warm" so the first batch never waits. */
  private requestsSinceBatch: number;
  private lastStats: TrimStats = { ...EMPTY_STATS };

  constructor(limits: Partial<ContextTrimLimits> = {}) {
    this.limits = { ...CONTEXT_TRIM_LIMITS, ...limits };
    this.requestsSinceBatch = this.limits.minTurnsBetweenBatches;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.lastStats = { ...EMPTY_STATS };
  }

  /** New session: forget everything, including the per-session on/off toggle. */
  clearSession(): void {
    this.frozen.clear();
    this.pending.clear();
    this.candidates.clear();
    this.ignored.clear();
    this.enabled = true;
    this.compactionCount = 0;
    this.manualCompactions = 0;
    this.requestsSinceBatch = this.limits.minTurnsBetweenBatches;
    this.lastStats = { ...EMPTY_STATS };
  }

  /**
   * Keep the originals: the frozen set and the pending batch move to the ignore list, so the next requests really
   * carry the full text (no re-freezing of the same entries) until `now`, compaction or a branch switch.
   * Returns how many entries went back to their originals.
   */
  reset(): number {
    const count = this.frozen.size + this.pending.size;
    for (const key of this.frozen) this.ignored.add(key);
    for (const key of this.pending.keys()) this.ignored.add(key);
    this.frozen.clear();
    this.pending.clear();
    this.lastStats = { ...EMPTY_STATS };
    this.requestsSinceBatch = this.limits.minTurnsBetweenBatches;
    return count;
  }

  /** Freeze every early large output seen in the latest request (or in an explicit snapshot), cooldown or not; entries kept by `reset` are included. */
  freezePending(messages?: readonly unknown[]): number {
    if (messages) {
      const early = this.scanEarly(messages);
      this.candidates = new Map(early.map((entry) => [entry.key, entry.bytes]));
    }
    this.ignored.clear();
    let count = 0;
    for (const key of this.candidates.keys()) {
      if (!this.frozen.has(key)) {
        this.frozen.add(key);
        count++;
      }
    }
    this.pending.clear();
    this.lastStats = { ...this.lastStats, pendingCount: 0, pendingBytes: 0 };
    this.requestsSinceBatch = 0;
    return count;
  }

  /**
   * Read-only inspection of every toolResult in `messages` for on-demand `/context` reporting.
   * Never mutates frozen/pending/cooldown/stats state.
   */
  inspectEntries(messages: readonly unknown[]): InspectedToolResult[] {
    const toolResultIndices: number[] = [];
    for (let index = 0; index < messages.length; index++) {
      if (isToolResult(messages[index])) toolResultIndices.push(index);
    }
    const firstProtected = Math.max(0, toolResultIndices.length - this.limits.keepRecentToolResults);
    const seenFallbackKeys = new Map<string, number>();
    const inspected: InspectedToolResult[] = [];
    for (let position = 0; position < toolResultIndices.length; position++) {
      const index = toolResultIndices[position];
      const message = messages[index] as ToolResultLike;
      const text = toolResultText(message.content);
      const rawBytes = text === null ? 0 : textBytes(message.content);
      const key = text === null
        ? (message.toolCallId || `${message.role}:${message.toolName}:${message.timestamp ?? 0}:0`)
        : entryKey(message, rawBytes, text, seenFallbackKeys);
      let state: ToolResultTrimState;
      let effectiveBytes = rawBytes;
      if (position >= firstProtected) {
        state = "protected";
      } else if (text === null || rawBytes < this.limits.minBytesToTrim) {
        state = "small";
      } else if (this.ignored.has(key)) {
        state = "ignored";
      } else if (!this.enabled) {
        state = "paused";
      } else if (this.frozen.has(key)) {
        state = "frozen";
        effectiveBytes = composePlaceholder(message.toolName, text, rawBytes, message.isError === true, this.limits).bytes;
      } else {
        state = "pending";
      }
      const savedBytes = Math.max(0, rawBytes - effectiveBytes);
      const imageBytes = Array.isArray(message.content)
        ? message.content.filter((block) => block?.type === "image").length * IMAGE_WEIGHT_BYTES
        : 0;
      const firstLine = (text ?? "").split(/\r?\n/).find((line) => line.trim()) ?? "";
      inspected.push({
        messageIndex: index,
        toolResultIndex: position,
        key,
        toolName: String(message.toolName || "unknown"),
        isError: message.isError === true,
        rawBytes: rawBytes + imageBytes,
        effectiveBytes: effectiveBytes + imageBytes,
        savedBytes,
        state,
        preview: clipUtf8Head(firstLine.trim(), 120).text,
      });
    }
    return inspected;
  }

  private scanEarly(messages: readonly unknown[]): EarlyEntry[] {
    const toolResults: number[] = [];
    for (let index = 0; index < messages.length; index++) {
      if (isToolResult(messages[index])) toolResults.push(index);
    }
    const firstProtected = Math.max(0, toolResults.length - this.limits.keepRecentToolResults);
    const early: EarlyEntry[] = [];
    const seenFallbackKeys = new Map<string, number>();
    for (let position = 0; position < firstProtected; position++) {
      const index = toolResults[position];
      const message = messages[index] as ToolResultLike;
      const text = toolResultText(message.content);
      if (text === null) continue;
      const bytes = textBytes(message.content);
      if (bytes < this.limits.minBytesToTrim) continue;
      early.push({ index, key: entryKey(message, bytes, text, seenFallbackKeys), bytes, text });
    }
    return early;
  }

  private forgetHistory(): void {
    this.frozen.clear();
    this.pending.clear();
    this.candidates.clear();
    this.ignored.clear();
    this.requestsSinceBatch = this.limits.minTurnsBetweenBatches;
    this.lastStats = { ...EMPTY_STATS };
  }

  /** Compaction rewrote the early history, so frozen placeholders no longer match anything. */
  onCompacted(manual: boolean): string | undefined {
    this.forgetHistory();
    if (manual) {
      this.manualCompactions++;
      return undefined;
    }
    this.compactionCount++;
    if (this.compactionCount < this.limits.compactionReminderAt) return undefined;
    return `本会话已自动压缩 ${this.compactionCount} 次，建议完成当前阶段后 /new 开干净会话`;
  }

  /** `/tree` switched to another branch: its history is a different conversation, so nothing carries over but the toggle and counters. */
  onBranchSwitch(): void {
    this.forgetHistory();
  }

  status(): ContextTrimStatus {
    return {
      enabled: this.enabled,
      frozenCount: this.frozen.size,
      ignoredCount: this.ignored.size,
      stats: this.lastStats,
      compactionCount: this.compactionCount,
      manualCompactions: this.manualCompactions,
    };
  }

  /**
   * Decide and apply trimming for one request. Never mutates the input; untouched messages are shared by reference.
   * Returns undefined messages when nothing is trimmed, so the host keeps its prompt layout untouched.
   */
  trim(messages: readonly unknown[]): TrimResult {
    const cooldownOver = this.requestsSinceBatch >= this.limits.minTurnsBetweenBatches;
    this.requestsSinceBatch++;

    const early = this.scanEarly(messages);
    this.candidates = new Map(early.map((entry) => [entry.key, entry.bytes]));

    if (!this.enabled) {
      this.pending = new Map();
      this.lastStats = { ...EMPTY_STATS };
      return { newlyFrozen: 0, stats: this.lastStats };
    }

    const frozenNow: EarlyEntry[] = [];
    const pending = new Map<string, number>();
    let pendingBytes = 0;
    for (const entry of early) {
      if (this.frozen.has(entry.key)) frozenNow.push(entry);
      else if (!this.ignored.has(entry.key)) {
        pending.set(entry.key, entry.bytes);
        pendingBytes += entry.bytes;
      }
    }
    // One batch at a time, spaced by the cooldown; only a large backlog (emergency) freezes right away.
    const trigger = pendingBytes >= this.limits.emergencyBytes ||
      (cooldownOver && (pendingBytes >= this.limits.batchTriggerBytes || pending.size >= this.limits.batchTriggerCount));
    let newlyFrozen = 0;
    if (pending.size > 0 && trigger) {
      for (const entry of early) {
        if (!pending.has(entry.key)) continue;
        this.frozen.add(entry.key);
        frozenNow.push(entry);
        newlyFrozen++;
      }
      pending.clear();
      pendingBytes = 0;
      this.requestsSinceBatch = 0;
    }
    this.pending = pending;

    let output: unknown[] | undefined;
    let trimmedCount = 0;
    let savedBytes = 0;
    if (frozenNow.length > 0) {
      output = [...messages];
      for (const entry of frozenNow) {
        const trimmed = trimToolResult(messages[entry.index] as ToolResultLike, entry.text, entry.bytes, this.limits);
        output[entry.index] = trimmed.message;
        trimmedCount++;
        savedBytes += Math.max(0, entry.bytes - trimmed.placeholderBytes);
      }
    }
    this.lastStats = { trimmedCount, savedBytes, pendingCount: pending.size, pendingBytes };
    return { messages: output, newlyFrozen, stats: this.lastStats };
  }
}
