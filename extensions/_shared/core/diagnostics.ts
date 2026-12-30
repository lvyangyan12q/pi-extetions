import { clipUtf8Head } from "./utf8.ts";
import { stripControlSequences } from "./display.ts";

export function isProbe(toolCallId?: string): boolean {
  return /mini-subagent-[\w-]+-probe/.test(toolCallId ?? "");
}

const COMMAND_BLOCK = /\b(?:command|cmd|argv|env)\s*[:=]/gi;
/** Ends with a line continuation (Bash \, PowerShell `) or pipeline operator (trailing whitespace allowed). */
const CONTINUED_LINE = /(?:\\|`|\||&&|\|\|)\s*$/;
const QUOTED_HEREDOC_RE = /^<<(-?)\s*(['"])([^'"\r\n]+)\2/;
const BARE_HEREDOC_RE = /^<<(-?)\s*([^\s'"<>|&;()`\\]+)/;
const SENSITIVE_KEY_NAME = /(?:token|key|secret|password|passwd|authorization)/i;
const ENV_STYLE_KEY_NAME = /^[A-Z_][A-Z_\d]+$/;
const LOG_LEVEL_PREFIX_RE = /^(?:ERROR|ERR|WARN|WARNING|INFO|DEBUG|FATAL|TRACE|NOTE|NOTICE|ALERT|CRIT|CRITICAL)$/;

interface HeredocExpectation {
  /** null means an unparseable heredoc opener: fail-closed and consume the remaining lines. */
  delim: string | null;
  stripTabs: boolean;
}

function lineEnd(text: string, from: number): number {
  const index = text.indexOf("\n", from);
  return index === -1 ? text.length : index;
}

/** Advance single/double quote state across one line segment and collect all unquoted heredoc openers (O(line)). */
function scanCommandLine(segment: string, quote: "'" | '"' | null): { quote: "'" | '"' | null; heredocs: HeredocExpectation[] } {
  const heredocs: HeredocExpectation[] = [];
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index];
    if (quote === '"') {
      if (char === "\\" && index + 1 < segment.length) { index++; continue; }
      if (char === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === "<" && segment[index + 1] === "<") {
      // Skip bash here-strings (`<<<`) so they do not eat subsequent lines.
      if (segment[index + 2] === "<") {
        index += 2;
        continue;
      }
      const rest = segment.slice(index);
      const match = QUOTED_HEREDOC_RE.exec(rest) ?? BARE_HEREDOC_RE.exec(rest);
      if (match) {
        const delim = match[3] ?? match[2];
        heredocs.push({ delim, stripTabs: match[1] === "-" });
        index += match[0].length - 1;
      } else {
        // Conservative fail-closed fallback for malformed/unparseable heredoc openers.
        heredocs.push({ delim: null, stripTabs: false });
        index += 1;
      }
      continue;
    }
    if (char === "'" || char === '"') quote = char;
  }
  return { quote, heredocs };
}

function matchesHeredocEnd(line: string, expected: HeredocExpectation): boolean {
  if (expected.delim === null) return false;
  const withoutCr = line.endsWith("\r") ? line.slice(0, -1) : line;
  const candidate = expected.stripTabs ? withoutCr.replace(/^\t+/, "") : withoutCr;
  return candidate === expected.delim;
}

/**
 * `command: ...` (and cmd/argv/env) lose the rest of the line plus their continuation lines: indented lines,
 * lines after a line-continuation/pipeline operator, lines inside an open quote, and one or more heredoc bodies
 * (`<<EOF` requires column-0 closing delimiter; `<<-EOF` strips leading tabs). Single linear scan; later prose survives.
 */
function redactCommandBlocks(text: string): string {
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(COMMAND_BLOCK)) {
    const start = match.index;
    if (start < cursor) continue;
    let end = lineEnd(text, start + match[0].length);
    let currentLine = text.slice(start + match[0].length, end);
    const first = scanCommandLine(currentLine, null);
    let quote = first.quote;
    const heredocQueue: HeredocExpectation[] = [...first.heredocs];
    while (end < text.length) {
      const nextEnd = lineEnd(text, end + 1);
      const nextLine = text.slice(end + 1, nextEnd);
      if (heredocQueue.length > 0) {
        end = nextEnd;
        if (matchesHeredocEnd(nextLine, heredocQueue[0])) {
          heredocQueue.shift();
          currentLine = "";
        } else {
          currentLine = nextLine;
        }
        continue;
      }
      const continues = quote !== null || CONTINUED_LINE.test(currentLine) || /^[ \t]+\S/.test(nextLine);
      if (!continues) break;
      end = nextEnd;
      currentLine = nextLine;
      const scanned = scanCommandLine(currentLine, quote);
      quote = scanned.quote;
      if (scanned.heredocs.length > 0) heredocQueue.push(...scanned.heredocs);
    }
    out += `${text.slice(cursor, start)}[redacted]`;
    cursor = end;
  }
  return out + text.slice(cursor);
}

const KEY_SEP_RE = /(?<![\w.-])([\w.-]+)(\s*[=:]\s*)/g;
const VALUE_STICKY_RE = /(?:(?:Bearer|Basic|Token)\s+)?(?:"[^"]*"?|'[^']*'?|[^\s,;"']+)/iy;
const AUTH_SCHEME_PREFIX_RE = /^(?:Bearer|Basic|Token)\s+/i;
const INNER_ASSIGNMENT_OR_FLAG_RE = /^(?:[\w.-]+\s*[=:]|--)/;

/**
 * Linear-time sensitive `key=value` / `key: value` redactor.
 * Non-sensitive keys (like `Error:` or `isolation:`) and uppercase log-level prefixes (`ERROR:`, `WARN:`) never
 * swallow an inner `token="abc"` or `--password abc` assignment. Sticky matching avoids slicing and backtracking.
 */
function redactSensitiveKeyValues(text: string): string {
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(KEY_SEP_RE)) {
    const start = match.index;
    if (start < cursor) continue;
    const key = match[1];
    const sep = match[2];
    const isSensitiveName = SENSITIVE_KEY_NAME.test(key);
    const isEnvName = !isSensitiveName && ENV_STYLE_KEY_NAME.test(key);
    if (!isSensitiveName && !isEnvName) continue;
    if (isEnvName && sep.includes(":") && LOG_LEVEL_PREFIX_RE.test(key)) continue;
    const afterSep = start + match[0].length;
    VALUE_STICKY_RE.lastIndex = afterSep;
    const valMatch = VALUE_STICKY_RE.exec(text);
    if (!valMatch) continue;
    if (isEnvName && sep.includes(":") && INNER_ASSIGNMENT_OR_FLAG_RE.test(valMatch[0])) continue;
    const scheme = AUTH_SCHEME_PREFIX_RE.exec(valMatch[0])?.[0] ?? "";
    out += `${text.slice(cursor, afterSep)}${scheme}[redacted]`;
    cursor = afterSep + valMatch[0].length;
  }
  return out + text.slice(cursor);
}

/** Remove ANSI/OSC escape sequences and C0/C1 control characters (including BEL) while preserving newlines and tabs. */
function stripAnsiAndBell(text: string): string {
  return String(text ?? "")
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

function redactCore(text: string): string {
  const clean = stripAnsiAndBell(text);
  const step1 = redactCommandBlocks(clean)
    // Auth schemes and CLI secret flags run first so log prefixes never swallow them.
    // Only standalone prose `Bearer token` / `Bearer token.` is skipped.
    .replace(/\b(Bearer|Basic)\s+(?!tokens?(?:[\s,;]|$|\.(?:\s|$)))(?:"[^"]*"?|'[^']*'?|[^\s,;"']+)/gi, "$1 [redacted]")
    .replace(/(--(?:token|password|api-key)\s+)(?:"[^"]*"?|'[^']*'?|[^\s,;"']+)/gi, "$1[redacted]");
  return redactSensitiveKeyValues(step1)
    .replace(/\b(?:sk-|ghp_|github_pat_)[\w-]+/g, "[redacted]");
}

export function redact(text: string, limit = 360): string {
  const safe = redactCore(text).replace(/\s+/g, " ").trim();
  const clipped = clipUtf8Head(safe, limit);
  return clipped.truncated ? `${clipped.text}…` : clipped.text;
}

/**
 * Redact multi-line terminal logs or git diffs as a whole block before splitting lines,
 * so multi-line `command: cat <<EOF ... EOF` heredocs and continuations never leak across lines,
 * then strip terminal control sequences (including BEL) and clip each line.
 */
export function redactMultiline(text: string, maxLines = 80, maxLineChars = 400): string {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!normalized) return "";
  const safeBlock = redactCore(normalized);
  const allLines = safeBlock.split("\n");
  const tail = maxLines > 0 && allLines.length > maxLines ? allLines.slice(-maxLines) : allLines;
  const cleaned = tail.map((line) => {
    const stripped = stripControlSequences(line).trimEnd();
    if (!stripped) return "";
    const clipped = clipUtf8Head(stripped, maxLineChars);
    return clipped.truncated ? `${clipped.text}…` : clipped.text;
  });
  return cleaned.join("\n").trimEnd();
}

export function formatDiagnostic(extension: string, rule: string, message: string): string {
  return `[${extension}:${rule}] ${redact(message)}`;
}

/** One instance per session. Keep counts after old messages have rotated out. */
export class DiagnosticBuffer {
  private readonly entries: string[] = [];
  private count = 0;

  record(extension: string, rule: string, message: string, toolCallId?: string): void {
    if (isProbe(toolCallId)) return;
    this.count++;
    if (this.entries.length === 30) this.entries.shift();
    const prefix = `[${extension}:${rule}]`;
    this.entries.push(formatDiagnostic(extension, rule, message.startsWith(prefix) ? message.slice(prefix.length) : message));
  }

  history(): string[] { return this.entries.slice(); }

  summary(): string {
    return `本会话阻断/熔断 ${this.count} 次` + (this.count ? `，最近一次 ${this.entries.at(-1)}` : "");
  }
}
