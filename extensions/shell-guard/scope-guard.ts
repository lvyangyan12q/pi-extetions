import { homedir } from "node:os";
import type { ShellGuardConfig } from "./config.ts";

export type ShellKind = "bash" | "powershell";

export type ScopeGuardDecision =
  | { action: "allow" }
  | {
      action: "block";
      rule: string;
      matchedTarget: string;
      reason: string;
    };

export interface TimeoutResolution {
  timeoutSeconds: number;
  category: "search" | "build" | "default";
}

interface Token {
  text: string;
  quoted: boolean;
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_WRAPPERS = new Set(["command", "builtin", "nohup", "time", "sudo"]);
const PIPE_FILTER_COMMANDS = new Set([
  "head",
  "tail",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "awk",
  "sed",
  "tee",
  "select-object",
  "select",
  "measure-object",
  "measure",
  "format-table",
  "ft",
  "out-string",
]);

/**
 * Strip heredoc (`<<EOF ... EOF`) and PowerShell here-string (`@" ... "@`, `@' ... '@`) bodies
 * before tokenizing so multi-line documentation/script payloads are not misparsed as commands.
 */
function stripHereBodies(command: string, shell: ShellKind): string {
  const lines = command.split("\n");
  const out: string[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  let psHereEnd: '"@' | "'@" | null = null;

  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (psHereEnd !== null) {
      if (line.startsWith(psHereEnd)) {
        out[out.length - 1] += line.slice(psHereEnd.length);
        psHereEnd = null;
      }
      continue;
    }

    if (pendingHeredocs.length > 0) {
      const current = pendingHeredocs[0];
      const candidate = current.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === current.delimiter) {
        pendingHeredocs.shift();
      }
      continue;
    }

    if (shell === "powershell") {
      const marker = /(?:^|[\s=,(|;])@(["'])\s*$/.exec(line);
      if (marker) {
        psHereEnd = marker[1] === '"' ? '"@' : "'@";
        // Keep a balanced placeholder so the next command is parsed outside quotes.
        out.push(line.trimEnd().slice(0, -2) + "''");
      } else {
        out.push(line);
      }
      continue;
    }

    out.push(line);

    // Scan unquoted bash heredoc markers (`<<DELIM`, `<<-DELIM`, `<<'DELIM'`, `<<"DELIM"`, `<<\DELIM`).
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote === "'") {
        if (ch === "'") quote = null;
        continue;
      }
      if (quote === '"') {
        if (ch === "\\" && i + 1 < line.length) {
          i++;
        } else if (ch === '"') {
          quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
        break;
      }
      if (line.startsWith("<<<", i)) {
        i += 2; // A Bash here-string has no delimiter or following body.
        continue;
      }
      if (ch === "<" && line[i + 1] === "<") {
        let j = i + 2;
        let stripTabs = false;
        if (line[j] === "-") {
          stripTabs = true;
          j++;
        }
        while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
        let delim = "";
        if (line[j] === "'" || line[j] === '"') {
          const q = line[j++];
          const start = j;
          while (j < line.length && line[j] !== q) j++;
          delim = line.slice(start, j);
        } else {
          if (line[j] === "\\") j++;
          const start = j;
          while (j < line.length && !/[\s;|&<>()]/.test(line[j])) j++;
          delim = line.slice(start, j).replace(/\\/g, "");
        }
        if (delim.length > 0) {
          pendingHeredocs.push({ delimiter: delim, stripTabs });
        }
        i = j;
      }
    }
  }

  return out.join("\n");
}

/**
 * Split a shell command into segments separated by unquoted control/pipe operators
 * (`&&`, `||`, `;`, `|`, newlines) and tokenize each segment while respecting shell-specific quotes.
 */
export function splitShellSegments(command: string, shell: ShellKind = "bash"): Token[][] {
  const cleaned = stripHereBodies(command, shell);
  const segments: Token[][] = [];
  let currentSegment: Token[] = [];
  let buf = "";
  let inToken = false;
  let tokenQuoted = false;
  let quote: "'" | '"' | null = null;

  const flushToken = () => {
    if (inToken) {
      currentSegment.push({ text: buf, quoted: tokenQuoted });
      buf = "";
      inToken = false;
      tokenQuoted = false;
    }
  };

  const flushSegment = () => {
    flushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];

    if (quote === "'") {
      // PowerShell escapes single quote inside single quotes by doubling `''`.
      if (shell === "powershell" && ch === "'" && next === "'") {
        buf += "'";
        i++;
      } else if (ch === "'") {
        quote = null;
      } else {
        buf += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (shell === "powershell") {
        // PowerShell uses backtick `` ` `` (or doubled `""`) as escape inside double quotes, never backslash.
        if (ch === "`" && next !== undefined) {
          buf += next;
          i++;
        } else if (ch === '"' && next === '"') {
          buf += '"';
          i++;
        } else if (ch === '"') {
          quote = null;
        } else {
          buf += ch;
        }
      } else {
        if (ch === "\\" && next !== undefined && (next === '"' || next === "\\" || next === "$" || next === "`")) {
          buf += next;
          i++;
        } else if (ch === '"') {
          quote = null;
        } else {
          buf += ch;
        }
      }
      continue;
    }

    // Outside quotes
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      tokenQuoted = true;
      continue;
    }

    if (shell === "powershell" && ch === "`" && next !== undefined && next !== "\n" && next !== "\r") {
      buf += next;
      inToken = true;
      i++;
      continue;
    }

    if (ch === "\\" && next !== undefined && next !== "\n" && next !== "\r") {
      // In PowerShell, backslash is a literal path separator.
      // In Git Bash, also preserve trailing Windows drive/path backslashes like `C:\ -name`.
      const isWindowsPathBuf = /^[A-Za-z]:(?:\\.*)?$/.test(buf);
      if (
        shell === "bash" &&
        !isWindowsPathBuf &&
        (next === " " || next === "\t" || next === "'" || next === '"' || next === ";" || next === "|")
      ) {
        buf += next;
        inToken = true;
        i++;
        continue;
      }
      buf += ch;
      inToken = true;
      continue;
    }

    if (ch === "\n" || ch === "\r" || ch === ";") {
      flushSegment();
      continue;
    }

    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      flushSegment();
      i++;
      continue;
    }

    if (ch === "|") {
      flushSegment();
      continue;
    }

    if (ch === " " || ch === "\t") {
      flushToken();
      continue;
    }

    buf += ch;
    inToken = true;
  }

  flushSegment();
  return segments;
}

function isHomeAnchor(lower: string): boolean {
  return (
    lower === "~" ||
    lower.startsWith("~/") ||
    lower === "$home" ||
    lower.startsWith("$home/") ||
    lower === "${home}" ||
    lower.startsWith("${home}/") ||
    lower === "%userprofile%" ||
    lower.startsWith("%userprofile%/") ||
    lower === "$env:userprofile" ||
    lower.startsWith("$env:userprofile/")
  );
}

/** Lexically normalize slashes, `.` and `..` segments for POSIX and Windows paths. */
export function normalizePathToken(raw: string): string {
  let p = raw.trim().replace(/\\/g, "/");
  if (p === "") return "";
  p = p.replace(/\/+/g, "/");

  const lower = p.toLowerCase();
  if (isHomeAnchor(lower)) {
    const slash = p.indexOf("/");
    if (slash < 0) return p;
    const anchor = p.slice(0, slash);
    const tail = collapseRelativeParts(p.slice(slash + 1), false);
    return tail === "" || tail === "." ? anchor : `${anchor}/${tail}`;
  }

  // Windows drive path: C:, C:/, C:/foo/./bar/..
  const driveMatch = /^([A-Za-z]:)(?:\/(.*))?$/.exec(p);
  if (driveMatch) {
    const drive = driveMatch[1];
    const rest = driveMatch[2] ?? "";
    const normalizedRest = collapseRelativeParts(rest, true);
    return normalizedRest ? `${drive}/${normalizedRest}` : drive;
  }

  // POSIX absolute path: /, /c/., /mnt/c/foo/..
  if (p.startsWith("/")) {
    const normalizedRest = collapseRelativeParts(p.slice(1), true);
    return normalizedRest ? `/${normalizedRest}` : "/";
  }

  // Relative path
  return collapseRelativeParts(p, false) || ".";
}

function collapseRelativeParts(rest: string, anchoredAtRoot: boolean): string {
  const stack: string[] = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!anchoredAtRoot) {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }
  return stack.join("/");
}

/** Resolve a target path against virtualCwd when relative, then lexically normalize. */
function resolveTargetPath(rawTarget: string, virtualCwd: string | null): string {
  const trimmed = rawTarget.trim().replace(/\\/g, "/");
  const lower = trimmed.toLowerCase();
  if (
    trimmed.startsWith("/") ||
    /^[a-z]:/i.test(trimmed) ||
    isHomeAnchor(lower)
  ) {
    return normalizePathToken(trimmed);
  }
  if (!virtualCwd) {
    return normalizePathToken(trimmed);
  }
  const base = normalizePathToken(virtualCwd);
  if (!base) return normalizePathToken(trimmed);
  if (trimmed === "" || trimmed === ".") return base;
  return normalizePathToken(`${base}/${trimmed}`);
}

const homePath = normalizePathToken(homedir());
const gitBashHome = homePath.replace(/^([A-Za-z]):\//, "/$1/");

/** Check whether a path refers to a broad filesystem/drive/home root. */
export function isBroadRootPath(rawTarget: string, virtualCwd: string | null, allowRoots: string[]): boolean {
  const target = resolveTargetPath(rawTarget, virtualCwd);
  if (target === "" || target === ".") return false;

  const lower = target.toLowerCase();
  for (const allowed of allowRoots) {
    if (normalizePathToken(allowed).toLowerCase() === lower) {
      return false;
    }
  }

  if (process.platform === "win32") {
    if (lower === homePath.toLowerCase() || lower === gitBashHome.toLowerCase()) return true;
  } else if (target === homePath) {
    return true;
  }
  if (lower === "/") return true;
  if (/^\/[a-z]$/.test(lower)) return true;
  if (/^\/mnt\/[a-z]$/.test(lower)) return true;
  if (/^[a-z]:$/.test(lower)) return true;
  if (
    lower === "~" ||
    lower === "$home" ||
    lower === "${home}" ||
    lower === "%userprofile%" ||
    lower === "$env:userprofile"
  ) {
    return true;
  }

  return false;
}

/** Strip leading env assignments (`FOO=1`), PowerShell call operator (`&`), and wrappers. */
function unwrapCommandTokens(tokens: Token[], shell: ShellKind): Token[] {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (shell === "powershell" && !t.quoted && (t.text === "&" || (t.text === "." && i + 1 < tokens.length))) {
      i++;
      continue;
    }
    if (!t.quoted && ENV_ASSIGN_RE.test(t.text)) {
      i++;
      continue;
    }
    const lower = t.text.toLowerCase();
    if (SHELL_WRAPPERS.has(lower)) {
      i++;
      continue;
    }
    if (lower === "env") {
      i++;
      while (i < tokens.length && (tokens[i].text.startsWith("-") || ENV_ASSIGN_RE.test(tokens[i].text))) {
        i++;
      }
      continue;
    }
    if (lower === "timeout") {
      i++;
      while (i < tokens.length && tokens[i].text.startsWith("-")) {
        const flag = tokens[i].text;
        i++;
        if ((flag === "-k" || flag === "-s" || flag === "--kill-after" || flag === "--signal") && i < tokens.length) {
          i++;
        }
      }
      if (i < tokens.length) i++;
      continue;
    }
    if (lower === "nice") {
      i++;
      if (i < tokens.length && (tokens[i].text === "-n" || tokens[i].text === "--adjustment")) {
        i += 2;
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function baseCommandName(raw: string): string {
  const normalized = raw.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  const base = idx >= 0 ? normalized.slice(idx + 1) : normalized;
  return base.toLowerCase().replace(/\.exe$/, "");
}

function parseNonNegativeInt(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) ? n : null;
}

function buildBlockReason(rule: string, matchedTarget: string, guidance: string): ScopeGuardDecision {
  return {
    action: "block",
    rule,
    matchedTarget,
    reason:
      `[shell-guard:${rule}] 已拦截无边界全盘/根目录递归扫描（目标路径: "${matchedTarget}"）。\n` +
      `建议：${guidance}`,
  };
}

function checkPosixFind(args: Token[], virtualCwd: string | null, config: ShellGuardConfig): ScopeGuardDecision {
  const maxAllowed = config.scopeGuard.maxAllowedFindDepth;
  const paths: string[] = [];
  let inPaths = true;
  let boundedDepth = false;

  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    if (inPaths) {
      if (text === "-H" || text === "-L" || text === "-P" || /^-O\d$/.test(text)) {
        continue;
      }
      if (text === "-D" && i + 1 < args.length) {
        i++;
        continue;
      }
      if (text.startsWith("-") || text === "!" || text === "(" || text === ")") {
        inPaths = false;
      } else {
        paths.push(text);
        continue;
      }
    }

    if (text === "-maxdepth") {
      const depth = parseNonNegativeInt(args[i + 1]?.text);
      if (depth !== null && depth <= maxAllowed) {
        boundedDepth = true;
      }
      i++;
    }
  }

  if (boundedDepth) return { action: "allow" };

  const targets = paths.length > 0 ? paths : ["."];
  for (const target of targets) {
    if (isBroadRootPath(target, virtualCwd, config.scopeGuard.allowRoots)) {
      return buildBlockReason(
        "unbounded-find",
        target,
        `请先读取项目配置文件（如 .claude/settings.local.json、pom.xml）确认精确目录，将搜索路径缩小到具体子目录（如本地仓库路径），加 -maxdepth ${maxAllowed}，或改用 Pi 原生 find / grep 工具。`,
      );
    }
  }

  return { action: "allow" };
}

function checkPosixGrep(args: Token[], virtualCwd: string | null, config: ShellGuardConfig): ScopeGuardDecision {
  let recursive = false;
  let hasExplicitPattern = false;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  const VALUE_FLAGS = new Set([
    "-e",
    "-f",
    "-m",
    "-A",
    "-B",
    "-C",
    "-d",
    "-D",
    "--regexp",
    "--file",
    "--max-count",
    "--include",
    "--exclude",
    "--exclude-dir",
    "--exclude-from",
    "--directories",
    "--devices",
  ]);

  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    if (!afterDoubleDash && text === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && text.startsWith("-") && text !== "-") {
      if (text === "-r" || text === "-R" || text === "--recursive" || text === "--dereference-recursive") {
        recursive = true;
        continue;
      }
      if (!text.startsWith("--") && /^-[A-Za-z]*[rR][A-Za-z]*$/.test(text)) {
        recursive = true;
        continue;
      }
      if (text === "-e" || text === "-f" || text === "--regexp" || text === "--file") {
        hasExplicitPattern = true;
        i++;
        continue;
      }
      if (text.startsWith("--regexp=") || text.startsWith("--file=")) {
        hasExplicitPattern = true;
        continue;
      }
      if (VALUE_FLAGS.has(text)) {
        i++;
        continue;
      }
      continue;
    }
    positionals.push(text);
  }

  if (!recursive) return { action: "allow" };

  const pathArgs = hasExplicitPattern ? positionals : positionals.slice(1);
  const targets = pathArgs.length > 0 ? pathArgs : ["."];

  for (const target of targets) {
    if (isBroadRootPath(target, virtualCwd, config.scopeGuard.allowRoots)) {
      return buildBlockReason(
        "unbounded-grep",
        target,
        "请将搜索目录限定到具体项目或模块路径，或改用 Pi 原生 grep / find 工具。",
      );
    }
  }

  return { action: "allow" };
}

function checkPosixRg(args: Token[], virtualCwd: string | null, config: ShellGuardConfig): ScopeGuardDecision {
  const maxAllowed = config.scopeGuard.maxAllowedFindDepth;
  let boundedDepth = false;
  let hasExplicitPattern = false;
  let filesOnlyMode = false;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  const VALUE_FLAGS = new Set([
    "-e",
    "-f",
    "-g",
    "-t",
    "-T",
    "-A",
    "-B",
    "-C",
    "-m",
    "-d",
    "--regexp",
    "--file",
    "--glob",
    "--iglob",
    "--type",
    "--type-not",
    "--max-count",
    "--max-depth",
    "--maxdepth",
  ]);

  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    if (!afterDoubleDash && text === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && text.startsWith("-") && text !== "-") {
      if (text === "--files") {
        filesOnlyMode = true;
        continue;
      }
      const separateDepth = text === "-d" || text === "--max-depth" || text === "--maxdepth";
      const attachedDepth = /^(?:-d|--max-?depth=)(\d+)$/.exec(text);
      if (separateDepth || attachedDepth) {
        const depth = parseNonNegativeInt(separateDepth ? args[++i]?.text : attachedDepth?.[1]);
        boundedDepth = depth !== null && depth <= maxAllowed;
        continue;
      }
      if (text === "-e" || text === "-f" || text === "--regexp" || text === "--file") {
        hasExplicitPattern = true;
        i++;
        continue;
      }
      if (text.startsWith("--regexp=") || text.startsWith("--file=")) {
        hasExplicitPattern = true;
        continue;
      }
      if (VALUE_FLAGS.has(text)) {
        i++;
        continue;
      }
      continue;
    }
    positionals.push(text);
  }

  if (boundedDepth) return { action: "allow" };

  // `rg --files` takes no pattern positional; every positional is a path.
  const pathArgs = filesOnlyMode || hasExplicitPattern ? positionals : positionals.slice(1);
  const targets = pathArgs.length > 0 ? pathArgs : ["."];

  for (const target of targets) {
    if (isBroadRootPath(target, virtualCwd, config.scopeGuard.allowRoots)) {
      return buildBlockReason(
        "unbounded-rg",
        target,
        `请将路径限定到具体项目目录，加 --max-depth ${maxAllowed}，或改用 Pi 原生 grep / find 工具。`,
      );
    }
  }

  return { action: "allow" };
}

function checkPosixFsWalk(
  cmdName: "ls" | "tree" | "du",
  args: Token[],
  virtualCwd: string | null,
  config: ShellGuardConfig,
): ScopeGuardDecision {
  const maxAllowed = config.scopeGuard.maxAllowedFindDepth;
  let recursive = cmdName !== "ls";
  let boundedDepth = false;
  const targets: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    if (text.startsWith("-") && text !== "-") {
      if (cmdName === "ls") {
        if (text === "-R" || text === "--recursive" || (!text.startsWith("--") && /^-[A-Za-z]*R[A-Za-z]*$/.test(text))) {
          recursive = true;
        }
      } else if (cmdName === "tree") {
        if (text === "-L") {
          const depth = parseNonNegativeInt(args[i + 1]?.text);
          if (depth !== null && depth <= maxAllowed) boundedDepth = true;
          i++;
        }
      } else if (cmdName === "du") {
        // Note: `du -s` and `du --max-depth` only limit display depth; `du` still walks the full tree.
        if (text === "-d" || text === "--max-depth" || text === "--exclude" || text === "-X" || text === "--exclude-from") {
          i++;
        }
      }
      continue;
    }
    targets.push(text);
  }

  if (!recursive || boundedDepth) return { action: "allow" };

  const effectiveTargets = targets.length > 0 ? targets : ["."];
  for (const target of effectiveTargets) {
    if (isBroadRootPath(target, virtualCwd, config.scopeGuard.allowRoots)) {
      return buildBlockReason(
        "unbounded-fs-walk",
        target,
        cmdName === "du"
          ? "du 即使携带 -s 或 --max-depth 仍会遍历整个目录树，请将目标限定到具体子目录。"
          : `请将 ${cmdName} 路径限定到具体子目录，或增加深度限制。`,
      );
    }
  }

  return { action: "allow" };
}

function checkPowerShellGci(args: Token[], virtualCwd: string | null, config: ShellGuardConfig): ScopeGuardDecision {
  const maxAllowed = config.scopeGuard.maxAllowedFindDepth;
  let recurse = false;
  let depthValue: number | null = null;
  let hasDepthFlag = false;
  const targets: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    const lower = text.toLowerCase();

    if (lower.startsWith("-")) {
      if (lower === "-r" || lower === "-recurse" || (lower.startsWith("-re") && "-recurse".startsWith(lower))) {
        recurse = true;
        continue;
      }
      if (lower === "-depth") {
        hasDepthFlag = true;
        depthValue = parseNonNegativeInt(args[i + 1]?.text);
        i++;
        continue;
      }
      if (lower === "-path" || lower === "-literalpath") {
        if (args[i + 1]) {
          targets.push(args[i + 1].text);
          i++;
        }
        continue;
      }
      if (
        lower === "-filter" ||
        lower === "-include" ||
        lower === "-exclude" ||
        lower === "-attributes" ||
        lower === "-erroraction" ||
        lower === "-ea"
      ) {
        i++;
        continue;
      }
      continue;
    }

    targets.push(text);
  }

  // In PowerShell, `-Depth N` implicitly recurses even without `-Recurse`.
  const effectiveRecurse = recurse || hasDepthFlag;
  const boundedDepth = hasDepthFlag && depthValue !== null && depthValue <= maxAllowed;

  if (!effectiveRecurse || boundedDepth) return { action: "allow" };

  const effectiveTargets = targets.length > 0 ? targets : ["."];
  for (const target of effectiveTargets) {
    if (isBroadRootPath(target, virtualCwd, config.scopeGuard.allowRoots)) {
      return buildBlockReason(
        "unbounded-powershell-recurse",
        target,
        `请将目录缩小到具体项目或仓库子目录，或将 -Depth 限制在 ${maxAllowed} 以内。`,
      );
    }
  }

  return { action: "allow" };
}

/**
 * Inspect a bash or powershell command for high-confidence unbounded root/drive scans.
 */
export function inspectShellCommand(
  shell: ShellKind,
  command: string,
  config: ShellGuardConfig,
  initialCwd?: string,
): ScopeGuardDecision {
  if (config.scopeGuard.mode === "off") {
    return { action: "allow" };
  }

  const segments = splitShellSegments(command, shell);
  let virtualCwd: string | null = initialCwd ? normalizePathToken(initialCwd) : null;

  for (const rawSeg of segments) {
    const seg = unwrapCommandTokens(rawSeg, shell);
    if (seg.length === 0) continue;

    const cmd = baseCommandName(seg[0].text);
    const args = seg.slice(1);

    // Track explicit directory changes within the same command string.
    if (cmd === "cd" || (shell === "powershell" && (cmd === "set-location" || cmd === "sl" || cmd === "chdir"))) {
      const dest = args.find((t) => !t.text.startsWith("-"))?.text;
      if (dest) {
        virtualCwd = resolveTargetPath(dest, virtualCwd);
      } else {
        virtualCwd = "~";
      }
      continue;
    }

    if (shell === "powershell" && (cmd === "get-childitem" || cmd === "gci" || cmd === "dir" || cmd === "ls")) {
      const verdict = checkPowerShellGci(args, virtualCwd, config);
      if (verdict.action === "block") return verdict;
      continue;
    }

    // External / POSIX CLI checks (run for both bash and PowerShell invocations)
    if (cmd === "find") {
      // Avoid misclassifying Windows `find.exe "str" file` in PowerShell when no POSIX find predicates exist.
      const isPosixFind =
        shell === "bash" || args.some((a) => a.text.startsWith("-name") || a.text === "-iname" || a.text === "-type" || a.text === "-maxdepth");
      if (isPosixFind) {
        const verdict = checkPosixFind(args, virtualCwd, config);
        if (verdict.action === "block") return verdict;
      }
    } else if (cmd === "grep" || cmd === "egrep" || cmd === "fgrep") {
      const verdict = checkPosixGrep(args, virtualCwd, config);
      if (verdict.action === "block") return verdict;
    } else if (cmd === "rg") {
      const verdict = checkPosixRg(args, virtualCwd, config);
      if (verdict.action === "block") return verdict;
    } else if ((shell === "bash" && cmd === "ls") || cmd === "tree" || cmd === "du") {
      const verdict = checkPosixFsWalk(cmd as "ls" | "tree" | "du", args, virtualCwd, config);
      if (verdict.action === "block") return verdict;
    }
  }

  return { action: "allow" };
}

function compilePatterns(patterns: string[]): RegExp[] {
  const compiled: RegExp[] = [];
  for (const p of patterns) {
    try {
      compiled.push(new RegExp(p, "i"));
    } catch {
      // Ignore malformed user regexes safely.
    }
  }
  return compiled;
}

function isBuildSegment(cmdToken: string, args: Token[], buildRes: RegExp[]): boolean {
  const cmdName = baseCommandName(cmdToken);
  const firstSub = args.find((a) => !a.text.startsWith("-"))?.text.toLowerCase() ?? "";

  if (cmdName === "npm" || cmdName === "pnpm" || cmdName === "yarn" || cmdName === "bun") {
    return ["install", "i", "ci", "test", "build", "run", "pack", "publish", "upgrade", "update"].includes(firstSub);
  }
  if (cmdName === "go") {
    return ["test", "build", "install", "generate", "vet"].includes(firstSub);
  }
  if (cmdName === "docker") {
    return ["build", "buildx", "compose", "pull", "push"].includes(firstSub);
  }
  if (cmdName === "powershell" || cmdName === "pwsh" || cmdName === "bash" || cmdName === "sh") {
    return args.some((a) => buildRes.some((re) => re.test(a.text)));
  }

  return buildRes.some((re) => re.test(cmdToken) || re.test(cmdName));
}

function isSearchSegment(cmdToken: string, searchRes: RegExp[]): boolean {
  const cmdName = baseCommandName(cmdToken);
  return searchRes.some((re) => re.test(cmdToken) || re.test(cmdName));
}

/**
 * Determine tiered default timeout (seconds) for a command when the model omitted `timeout`.
 * - Build/test segments always win (`buildSeconds`), even when piped to grep/head.
 * - Pure search commands plus passive pipe filters (e.g. `grep -rn foo src | head -20`) use `searchSeconds`.
 */
export function resolveDefaultTimeout(
  shell: ShellKind,
  command: string,
  config: ShellGuardConfig,
): TimeoutResolution {
  const segments = splitShellSegments(command, shell);
  const buildRes = compilePatterns(config.timeouts.buildPatterns);
  const searchRes = compilePatterns(config.timeouts.searchPatterns);

  let sawBuild = false;
  let sawSearch = false;
  let sawOther = false;

  for (const rawSeg of segments) {
    const seg = unwrapCommandTokens(rawSeg, shell);
    if (seg.length === 0) continue;

    const cmdToken = seg[0].text;
    const cmdName = baseCommandName(cmdToken);
    const args = seg.slice(1);

    if (isBuildSegment(cmdToken, args, buildRes)) {
      sawBuild = true;
    } else if (isSearchSegment(cmdToken, searchRes)) {
      sawSearch = true;
    } else if (!PIPE_FILTER_COMMANDS.has(cmdName)) {
      sawOther = true;
    }
  }

  if (sawBuild) {
    return {
      timeoutSeconds: Math.min(config.timeouts.buildSeconds, config.timeouts.maxSeconds),
      category: "build",
    };
  }

  if (sawSearch && !sawOther) {
    return {
      timeoutSeconds: Math.min(config.timeouts.searchSeconds, config.timeouts.maxSeconds),
      category: "search",
    };
  }

  return {
    timeoutSeconds: Math.min(config.timeouts.defaultSeconds, config.timeouts.maxSeconds),
    category: "default",
  };
}
