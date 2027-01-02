import { closeSync, openSync, readSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { clipUtf8Head, clipUtf8Tail, utf8ByteLength } from "../_shared/core/utf8.ts";

export const HEAD_TAIL_LIMITS = {
  /** Upper bound scanned from the start of fullOutputPath to locate the first compiler/test error anchor. */
  scanBytes: 512 * 1024,
  /** Leading output kept from the start of the command output. */
  headBytes: 4096,
  /** Extra context around the first error line when it falls outside headBytes (within scanBytes). */
  errorAnchorBytes: 4096,
  /** Maximum bytes preserved from Pi's original tail so total output stays within Pi's ~50 KB budget. */
  tailBudgetBytes: 40 * 1024,
} as const;

const FIRST_ERROR_RE = /\[ERROR\]|COMPILATION ERROR|Tests in error:|cannot find symbol|package .+ does not exist|\b(?:FATAL|ERROR|Exception|FAILED|FAILURE|AssertionError|SyntaxError|TypeError|ReferenceError|panic:|Traceback|npm ERR!|error TS\d+|BUILD FAILURE)\b/;

function isTextBlock(block: unknown): block is { type: "text"; text: string } {
  return !!block && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string";
}

function readPrefixUtf8(filePath: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    if (bytesRead <= 0) return null;
    // Streaming decoding withholds only an unfinished final code point.
    const decoded = new TextDecoder().decode(buffer.subarray(0, bytesRead), { stream: true });
    return stripVTControlCharacters(decoded)
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function clipHeadOnLine(text: string, maxBytes: number): { text: string; bytes: number } {
  const clipped = clipUtf8Head(text, maxBytes);
  let body = clipped.text;
  if (clipped.truncated) {
    const lastNewline = body.lastIndexOf("\n");
    if (lastNewline > body.length * 0.4) body = body.slice(0, lastNewline);
  }
  const trimmed = body.trimEnd();
  return { text: trimmed, bytes: utf8ByteLength(trimmed) };
}

function extractErrorAnchor(scanned: string, maxBytes: number): { lineNumber: number; text: string } | null {
  const lines = scanned.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const match = FIRST_ERROR_RE.exec(lines[index]);
    if (!match) continue;
    // Keep the match itself even if the preceding context or this line exceeds the entire budget.
    const before = lines.slice(Math.max(0, index - 2), index).concat(lines[index].slice(0, match.index)).join("\n");
    const prefix = clipUtf8Tail(before, Math.floor(maxBytes / 4));
    const after = [lines[index].slice(match.index), ...lines.slice(index + 1, index + 23)].join("\n");
    const snippet = clipUtf8Head(prefix + after, maxBytes).text.trimEnd();
    if (!snippet) return null;
    return { lineNumber: index + 1, text: snippet };
  }
  return null;
}

export interface ShellTruncationDetails {
  truncation?: {
    truncated?: boolean;
    totalBytes?: number;
    outputBytes?: number;
  };
  fullOutputPath?: string;
}

/**
 * Enhance Pi's tail-only truncated bash/powershell result with a bounded head preview (and first error anchor
 * when the first failure falls past the head), so Maven/build errors at the top are not pushed out by cascading
 * tail stack traces. Untruncated results or unreadable logs return undefined untouched.
 */
export function enhanceTruncatedShellOutput(
  content: unknown,
  details: unknown,
  limits: typeof HEAD_TAIL_LIMITS = HEAD_TAIL_LIMITS,
): { content: unknown[]; scanned: string } | undefined {
  if (!Array.isArray(content) || !details || typeof details !== "object") return undefined;
  const info = details as ShellTruncationDetails;
  if (info.truncation?.truncated !== true) return undefined;
  const fullPath = typeof info.fullOutputPath === "string" ? info.fullOutputPath.trim() : "";
  if (!fullPath) return undefined;

  const firstTextIndex = content.findIndex(isTextBlock);
  if (firstTextIndex === -1) return undefined;
  const originalTail = content[firstTextIndex].text;
  if (!originalTail || originalTail.startsWith("[shell-guard: head preview")) return undefined;

  const scanned = readPrefixUtf8(fullPath, limits.scanBytes);
  if (!scanned || !scanned.trim()) return undefined;

  const head = clipHeadOnLine(scanned, limits.headBytes);
  if (!head.text) return undefined;
  const headHasError = FIRST_ERROR_RE.test(head.text);
  const anchor = headHasError ? null : extractErrorAnchor(scanned, limits.errorAnchorBytes);
  const tailText = utf8ByteLength(originalTail) > limits.tailBudgetBytes
    ? clipUtf8Tail(originalTail, limits.tailBudgetBytes)
    : originalTail;

  const sections = [
    `[shell-guard: head preview (${head.bytes}B from start of truncated output)]`,
    head.text,
  ];
  if (anchor) {
    sections.push(`[shell-guard: first error anchor near line ${anchor.lineNumber}]`, anchor.text);
  }
  sections.push(
    `... (middle omitted; full output saved at ${fullPath}) ...`,
    "[tail]",
    tailText,
  );

  const nextContent = [...content];
  nextContent[firstTextIndex] = { type: "text", text: sections.join("\n") };
  return { content: nextContent, scanned };
}
