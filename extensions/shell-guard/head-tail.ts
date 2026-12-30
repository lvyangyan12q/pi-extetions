import { closeSync, openSync, readSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { clipUtf8Head, clipUtf8Tail, utf8ByteLength } from "../_shared/core/utf8.ts";

export const HEAD_TAIL_LIMITS = {
  /** Bytes read from the start for the head preview. */
  headReadBytes: 16 * 1024,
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
    // Drop a trailing incomplete UTF-8 multi-byte sequence when we stopped mid-character.
    let validEnd = bytesRead;
    if (bytesRead === maxBytes) {
      let back = 0;
      while (back < 3 && validEnd > 0 && (buffer[validEnd - 1] & 0xc0) === 0x80) {
        validEnd--;
        back++;
      }
      if (validEnd > 0 && (buffer[validEnd - 1] & 0x80) !== 0) {
        const lead = buffer[validEnd - 1];
        const expected = (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
        if (bytesRead - (validEnd - 1) < expected) validEnd--;
      }
    }
    return stripVTControlCharacters(buffer.subarray(0, validEnd).toString("utf8"))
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

function clipHeadOnLine(text: string, maxBytes: number): { text: string; bytes: number; lineCount: number } {
  const clipped = clipUtf8Head(text, maxBytes);
  let body = clipped.text;
  if (clipped.truncated) {
    const lastNewline = body.lastIndexOf("\n");
    if (lastNewline > body.length * 0.4) body = body.slice(0, lastNewline);
  }
  const trimmed = body.trimEnd();
  return { text: trimmed, bytes: utf8ByteLength(trimmed), lineCount: trimmed ? trimmed.split("\n").length : 0 };
}

function extractErrorAnchor(scanned: string, skipLines: number, maxBytes: number): { lineNumber: number; text: string } | null {
  const lines = scanned.split("\n");
  for (let index = skipLines; index < lines.length; index++) {
    if (!FIRST_ERROR_RE.test(lines[index])) continue;
    const start = Math.max(skipLines, index - 2);
    const end = Math.min(lines.length, index + 23);
    const snippet = clipUtf8Head(lines.slice(start, end).join("\n"), maxBytes).text.trimEnd();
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
): Array<unknown> | undefined {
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
  // If the original tail already begins with this exact head snippet, nothing was lost at the top.
  if (originalTail.startsWith(head.text.slice(0, Math.min(120, head.text.length)))) return undefined;

  const headHasError = FIRST_ERROR_RE.test(head.text);
  const anchor = headHasError ? null : extractErrorAnchor(scanned, head.lineCount, limits.errorAnchorBytes);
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
  return nextContent;
}
