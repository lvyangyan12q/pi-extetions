import { redact, redactMultiline } from "./diagnostics.ts";

export const RETRY_LIMITS = {
  normalThreshold: 3,
  slowThreshold: 2,
  /** A single failure slower than this (or a timeout) is a slow failure. */
  slowFailureMs: 30_000,
  signatureChars: 160,
  maxTrackedCommands: 64,
} as const;

/**
 * Trim + collapse whitespace outside quotes so the same command typed twice shares one fingerprint while
 * quoted arguments (which may carry meaningful spaces) stay verbatim.
 */
export function normalizeCommandKey(shell: string, command: string): string {
  const text = String(command ?? "");
  const doubleQuoteEscape = shell === "powershell" ? "`" : "\\";
  let out = "";
  let quote: string | undefined;
  let pendingSpace = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      out += char;
      if (quote === '"' && char === doubleQuoteEscape && index + 1 < text.length) out += text[++index];
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      if (pendingSpace && out) out += " ";
      pendingSpace = false;
      quote = char;
      out += char;
    } else if (/\s/.test(char)) {
      pendingSpace = out.length > 0;
    } else {
      if (pendingSpace) out += " ";
      pendingSpace = false;
      out += char;
    }
  }
  return `${shell}:${out}`;
}

const ERROR_LINE_PATTERN = /\b(?:errors?|exception|fatal|fail(?:ed|ure|s)?|timed?\s?out|timeout|enoent|eacces|eprem|enotdir|emfile|cannot|can't|unable|unknown|missing|not found|no such file|denied|refused|panic|abort(?:ed|s)?)\b/i;

/**
 * Normalized one-line error signature: the first line that looks like an error (else the first line),
 * with the volatile parts (timestamps, durations, PIDs, line/column refs, addresses, directory prefixes)
 * replaced by placeholders so the same root cause yields the same signature across runs. Always redacted.
 */
export function extractErrorSignature(text: unknown): string {
  // Preserve command continuations and heredoc boundaries until their entire bodies are redacted.
  const lines = redactMultiline(String(text ?? ""), 0, Number.MAX_SAFE_INTEGER)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const line = lines.find((candidate) => ERROR_LINE_PATTERN.test(candidate)) ?? lines[0] ?? "";
  const normalized = line
    // Directory prefixes collapse (file names stay), then ISO timestamps, bracketed wall-clock dates,
    // file:line[:col] refs (before bare clock times), durations, pids, addresses and explicit line/col refs.
    .replace(/(?<![\w.\-/:])(?:[A-Za-z]:)?[\w.\-~@+#]*(?:[\\/][\w.\-~@+#]+)*[\\/](?=[\w.\-~@+#])/g, "<dir>/")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<ts>")
    .replace(/\[\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?\]/g, "[<ts>]")
    .replace(/(\b[\w.-]+\.[\w]{1,5}:)\d+(?::\d+)?\b/g, "$1<lc>")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\b/g, "<time>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|msec|secs?|seconds?|mins?|minutes?)\b/gi, "<dur>")
    .replace(/\b(?:pid|tid|thread|process|worker|job|task)\s*[#:=]?\s*\d+\b/gi, "<pid>")
    .replace(/\[#\d+\]/g, "[<pid>]")
    .replace(/\b0x[0-9a-f]+\b/gi, "<addr>")
    .replace(/\b(?:line|ln|col|column|row)\s+\d+\b/gi, "<lc>")
    .replace(/\b\d+:\d+(?::\d+)?\b/g, "<lc>")
    .replace(/\s+/g, " ")
    .trim();
  return redact(normalized, RETRY_LIMITS.signatureChars);
}

/** Discriminated union so `Extract<RetryCheck, { blocked: true }>` narrows to the blocked shape. */
export type RetryCheck =
  | { blocked: false }
  | { blocked: true; count: number; threshold: number; errorSignature: string };

interface FailureRecord {
  signature: string;
  count: number;
  slow: boolean;
}

/**
 * Same-command, same-error circuit breaker. Consecutive identical failures of one command escalate;
 * any change of command, change of error, or a success clears that command's record.
 */
export class RetryGuard {
  private readonly failures = new Map<string, FailureRecord>();

  recordFailure(commandKey: string, errorSignature: string, options: { durationMs?: number; timedOut?: boolean } = {}): { count: number; threshold: number; slow: boolean } {
    const slow = options.timedOut === true || (options.durationMs ?? 0) > RETRY_LIMITS.slowFailureMs;
    const previous = this.failures.get(commandKey);
    const count = previous && previous.signature === errorSignature ? previous.count + 1 : 1;
    // Re-insert so Map iteration order is least-recently-failed first for eviction.
    this.failures.delete(commandKey);
    this.failures.set(commandKey, { signature: errorSignature, count, slow });
    if (this.failures.size > RETRY_LIMITS.maxTrackedCommands) {
      const oldest = this.failures.keys().next().value;
      if (oldest !== undefined) this.failures.delete(oldest);
    }
    const threshold = slow ? RETRY_LIMITS.slowThreshold : RETRY_LIMITS.normalThreshold;
    return { count, threshold, slow };
  }

  check(commandKey: string): RetryCheck {
    const record = this.failures.get(commandKey);
    if (!record) return { blocked: false };
    const threshold = record.slow ? RETRY_LIMITS.slowThreshold : RETRY_LIMITS.normalThreshold;
    return record.count >= threshold
      ? { blocked: true, count: record.count, threshold, errorSignature: record.signature }
      : { blocked: false };
  }

  recordSuccess(commandKey: string): void {
    this.failures.delete(commandKey);
  }

  reset(): void {
    this.failures.clear();
  }
}
