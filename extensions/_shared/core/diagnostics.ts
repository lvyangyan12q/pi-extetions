import { clipUtf8Head } from "./utf8.ts";

export function isProbe(toolCallId?: string): boolean {
  return /mini-subagent-[\w-]+-probe/.test(toolCallId ?? "");
}

const COMMAND_BLOCK = /\b(?:command|cmd|argv|env)\s*[:=]/gi;
/** Ends with a line continuation or pipeline operator (trailing whitespace allowed). */
const CONTINUED_LINE = /(?:\\|\||&&|\|\|)\s*$/;
const HEREDOC_AT_CURSOR = /^<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/;

function lineEnd(text: string, from: number): number {
  const index = text.indexOf("\n", from);
  return index === -1 ? text.length : index;
}

/** Advance single/double quote state across one line segment and detect an unquoted heredoc opener (O(line)). */
function scanCommandLine(segment: string, quote: "'" | '"' | null): { quote: "'" | '"' | null; heredocEnd: string | null } {
  let heredocEnd: string | null = null;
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
    if (char === "<" && segment[index + 1] === "<" && heredocEnd === null) {
      const match = HEREDOC_AT_CURSOR.exec(segment.slice(index));
      if (match) {
        heredocEnd = match[2];
        index += match[0].length - 1;
        continue;
      }
    }
    if (char === "'" || char === '"') quote = char;
  }
  return { quote, heredocEnd };
}

/**
 * `command: ...` (and cmd/argv/env) lose the rest of the line plus their continuation lines: indented lines,
 * lines after a line-continuation/pipeline operator, lines inside an open quote, and heredoc bodies.
 * Single linear scan over lines; later prose survives.
 */
function redactCommandBlocks(text: string): string {
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(COMMAND_BLOCK)) {
    const start = match.index;
    if (start < cursor) continue;
    let end = lineEnd(text, start + match[0].length);
    let currentLine = text.slice(start + match[0].length, end);
    let { quote, heredocEnd } = scanCommandLine(currentLine, null);
    while (end < text.length) {
      const nextEnd = lineEnd(text, end + 1);
      const nextLine = text.slice(end + 1, nextEnd);
      if (heredocEnd !== null) {
        end = nextEnd;
        if (nextLine.trim() === heredocEnd) {
          heredocEnd = null;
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
      if (scanned.heredocEnd) heredocEnd = scanned.heredocEnd;
    }
    out += `${text.slice(cursor, start)}[redacted]`;
    cursor = end;
  }
  return out + text.slice(cursor);
}

export function redact(text: string, limit = 360): string {
  const safe = redactCommandBlocks(text)
    // Auth schemes first so `Authorization: Bearer <token>` and bare `Bearer token-abc` never keep the token.
    // Only the standalone word `token` / `tokens` is skipped so prose like "Bearer token" stays readable.
    .replace(/\b(Bearer|Basic)\s+(?!tokens?(?:[\s,;.]|$))(?:"[^"]*"?|'[^']*'?|[^\s,;"']+)/gi, "$1 [redacted]")
    // ENV_STYLE names stay case-sensitive so ordinary words like `isolation:` or `wake_armed:` survive.
    // Unclosed quotes (`password='abc123`) are redacted too rather than leaking the secret.
    .replace(/(([\w.-]*(?:token|key|secret|password|passwd|authorization)[\w.-]*|(?-i:[A-Z_][A-Z_\d]+))\s*[=:]\s*(?:(?:Bearer|Basic|Token)\s+)?|--(?:token|password|api-key)\s+)(?:"[^"]*"?|'[^']*'?|[^\s,;"']+)/gi, "$1[redacted]")
    .replace(/\b(?:sk-|ghp_|github_pat_)[\w-]+/g, "[redacted]")
    .replace(/\s+/g, " ").trim();
  const clipped = clipUtf8Head(safe, limit);
  return clipped.truncated ? `${clipped.text}…` : clipped.text;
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
