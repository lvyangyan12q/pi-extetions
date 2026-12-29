import { clipUtf8Head } from "./utf8.ts";

export function isProbe(toolCallId?: string): boolean {
  return /mini-subagent-[\w-]+-probe/.test(toolCallId ?? "");
}

export function redact(text: string, limit = 360): string {
  const safe = text
    .replace(/\b(?:command|cmd|argv|env)\s*[:=].*/gi, "[redacted]")
    // ENV_STYLE names stay case-sensitive so ordinary words like `isolation:` or `wake_armed:` survive.
    .replace(/(Bearer\s+|(?:[\w.-]*(?:token|key|secret|password|passwd|authorization)[\w.-]*|(?-i:[A-Z_][A-Z_\d]+))\s*[=:]\s*|--(?:token|password|api-key)\s+)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[redacted]")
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
