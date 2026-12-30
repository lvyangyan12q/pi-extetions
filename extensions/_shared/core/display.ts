// Terminal display helpers: visible width and width-safe clipping for CJK/emoji text.
// Pure Node; shared by the pi-bot dashboard and the mini-subagent viewer.

function codePointWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x1dc0 && cp <= 0x1dff) || (cp >= 0x20d0 && cp <= 0x20ff) || (cp >= 0xfe20 && cp <= 0xfe2f)) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Visible terminal width of text (wide CJK/emoji count 2, control characters 0). */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += codePointWidth(ch.codePointAt(0) ?? 0);
  }
  return width;
}

/** Clip text to at most maxWidth visible columns, ending with an ellipsis when something was cut. */
export function clipDisplayWidth(text: string, maxWidth: number, ellipsis = "…"): string {
  if (maxWidth <= 0) return "";
  if (displayWidth(text) <= maxWidth) return text;
  const ellipsisWidth = displayWidth(ellipsis);
  const budget = maxWidth > ellipsisWidth ? maxWidth - ellipsisWidth : 0;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const w = codePointWidth(ch.codePointAt(0) ?? 0);
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  if (maxWidth >= ellipsisWidth && ellipsisWidth > 0) return `${out}${ellipsis}`;
  return out;
}

export const TERMINAL_KEYS = {
  tab: "\t",
  shiftTab: "\x1b[Z",
  left: "\x1b[D",
  right: "\x1b[C",
  up: "\x1b[A",
  down: "\x1b[B",
  pageUp: "\x1b[5~",
  pageDown: "\x1b[6~",
  escape: "\x1b",
} as const;

/** Normalize legacy VT/SS3 and Ghostty/Kitty keyboard protocol sequences into canonical keys. */
export function normalizeTerminalKey(data: string): string {
  if (!data) return "";
  // Ignore Kitty key-release events (event type 3) so releasing a key never double-fires.
  if (/^\x1b\[[^a-zA-Z~]*:3[u~ABCD]$/.test(data)) return "";
  if (data === "\x1b" || /^\x1b\[27(?:;[\d:]*)?u$/.test(data)) return TERMINAL_KEYS.escape;
  if (data === "\t" || /^\x1b\[9(?:;1(?::\d+)?)?u$/.test(data)) return TERMINAL_KEYS.tab;
  if (data === "\x1b[Z" || /^\x1b\[9;2(?::\d+)?u$/.test(data)) return TERMINAL_KEYS.shiftTab;
  if (data === "\x03" || /^\x1b\[99;5(?::\d+)?u$/.test(data)) return "\x03";
  if (data === "\x1bOA" || /^\x1b\[1;1(?::\d+)?A$/.test(data)) return TERMINAL_KEYS.up;
  if (data === "\x1bOB" || /^\x1b\[1;1(?::\d+)?B$/.test(data)) return TERMINAL_KEYS.down;
  if (data === "\x1bOC" || /^\x1b\[1;1(?::\d+)?C$/.test(data)) return TERMINAL_KEYS.right;
  if (data === "\x1bOD" || /^\x1b\[1;1(?::\d+)?D$/.test(data)) return TERMINAL_KEYS.left;
  if (/^\x1b\[5;1(?::\d+)?~$/.test(data)) return TERMINAL_KEYS.pageUp;
  if (/^\x1b\[6;1(?::\d+)?~$/.test(data)) return TERMINAL_KEYS.pageDown;
  const plainKitty = /^\x1b\[(\d+)(?:;1(?::\d+)?)?u$/.exec(data);
  if (plainKitty) {
    const code = Number(plainKitty[1]);
    if (code >= 32 && code <= 126) return String.fromCharCode(code);
  }
  return data;
}

/** Remove ANSI/OSC escape sequences, tabs, carriage returns and other control characters. */
export function stripControlSequences(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/\t/g, " ")
    .replace(/\r/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/[\x80-\x9f]/g, "");
}
