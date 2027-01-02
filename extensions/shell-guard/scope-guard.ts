import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { formatDiagnostic } from "../_shared/core/diagnostics.ts";
import { getCompiledPatterns, type ShellGuardConfig } from "./config.ts";

export type ShellKind = "bash" | "powershell";

export type ScopeGuardDecision =
  | { action: "allow"; pureSleepSeconds?: number }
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
const SHELL_WRAPPERS = new Set(["command", "builtin", "exec", "nohup", "time", "sudo"]);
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

function stripPowerShellInlineComment(line: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (quote === "'") {
      if (ch === "'" && next === "'") i++;
      else if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "`" && next !== undefined) i++;
      else if (ch === '"' && next === '"') i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "`" && next !== undefined) {
      i++;
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;(|&,{})"']/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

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
      // Strip unquoted PowerShell comments (full-line and inline) before here-string detection
      // so `# @"` or `Write-Output ok # @"` is never mistaken for a here-string opener.
      const effectiveLine = stripPowerShellInlineComment(line);
      const marker = /(?:^|[\s=,(|;])@(["'])\s*$/.exec(effectiveLine);
      if (marker) {
        psHereEnd = marker[1] === '"' ? '"@' : "'@";
        // Keep a balanced placeholder so the next command is parsed outside quotes.
        out.push(effectiveLine.trimEnd().slice(0, -2) + "''");
      } else {
        out.push(effectiveLine);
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
      if (ch === "\\" && i + 1 < line.length) {
        // Bash backslash escapes the next character, including an escaped heredoc opener such as `\<<EOF`.
        i++;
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
        (
          next === " " ||
          next === "\t" ||
          next === "'" ||
          next === '"' ||
          next === ";" ||
          next === "|" ||
          next === "(" ||
          next === ")" ||
          next === "{" ||
          next === "}" ||
          next === "&"
        )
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

    if (ch === "$" && next === "(") {
      flushSegment();
      i++;
      continue;
    }

    if (ch === "(" || ch === ")") {
      flushSegment();
      continue;
    }

    if (ch === "{") {
      if (shell === "bash") {
        // Bash `{` is a grouping reserved word only when standalone (followed by whitespace/newline/EOF).
        if (buf.length === 0 && (next === undefined || next === " " || next === "\t" || next === "\n" || next === "\r")) {
          flushSegment();
          continue;
        }
      } else if (!buf.endsWith("$") && !(buf.length === 0 && next === "}")) {
        // PowerShell script block `{ ... }` (even without adjacent whitespace); preserve `${VAR}` and `{}`.
        flushSegment();
        continue;
      }
    }

    if (ch === "}") {
      if (shell === "bash") {
        // Bash `}` is a grouping terminator only when standalone and followed by whitespace/operator/EOF.
        if (
          buf.length === 0 &&
          (
            next === undefined ||
            next === " " ||
            next === "\t" ||
            next === "\n" ||
            next === "\r" ||
            next === ";" ||
            next === "|" ||
            next === "&" ||
            next === ")"
          )
        ) {
          flushSegment();
          continue;
        }
      } else {
        const lastVarOpen = buf.lastIndexOf("${");
        const hasUnclosedVarBrace = lastVarOpen >= 0 && buf.indexOf("}", lastVarOpen + 2) < 0;
        if (buf !== "{" && !hasUnclosedVarBrace) {
          flushSegment();
          continue;
        }
      }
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

    if (shell === "bash" && ch === "&" && cleaned[i - 1] !== ">" && cleaned[i - 1] !== "<" && next !== ">") {
      flushSegment();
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

const HOME_ANCHORS = [
  "~",
  "$home",
  "${home}",
  "%userprofile%",
  "$env:userprofile",
  "${env:userprofile}",
] as const;

function isHomeAnchor(lower: string): boolean {
  return HOME_ANCHORS.some((anchor) => lower === anchor || lower.startsWith(`${anchor}/`));
}

/** Lexically normalize slashes, `.` and `..` segments for POSIX and Windows paths. */
export function normalizePathToken(raw: string): string {
  let p = raw.trim().replace(/^[\\/]{2}[?.][\\/]/, "");
  p = p.replace(/\\/g, "/");
  if (p === "") return "";
  p = p.replace(/\/+/g, "/");

  // Treat a bare trailing wildcard as its parent root (`/*`, `C:\\*`, `/c/*`, `~/*`).
  if (p === "/*") p = "/";
  else if (/^[A-Za-z]:\/\*$/.test(p)) p = p.slice(0, 2);
  else p = p.replace(/\/\*$/, "");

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
  const trimmed = rawTarget.trim();
  const normalizedSlash = trimmed.replace(/\\/g, "/");
  const lower = normalizedSlash.toLowerCase();
  if (
    normalizedSlash.startsWith("/") ||
    /^[a-z]:/i.test(trimmed) ||
    /^[\\/]{2}[?.][\\/]/.test(trimmed) ||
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

function expandHomeAnchor(target: string): string {
  const lower = target.toLowerCase();
  for (const anchor of HOME_ANCHORS) {
    if (lower === anchor) return homePath;
    if (lower.startsWith(`${anchor}/`)) {
      return normalizePathToken(`${homePath}/${target.slice(anchor.length + 1)}`);
    }
  }
  return target;
}

function isHomeOrAncestor(target: string, home: string): boolean {
  const t = target.toLowerCase();
  const h = home.toLowerCase();
  if (!t) return false;
  if (t === h) return true;
  return h.startsWith(t.endsWith("/") ? t : `${t}/`);
}

function nativePath(target: string): string {
  return process.platform === "win32" ? target.replace(/^\/(?:mnt\/)?([a-z])\//i, "$1:/") : target;
}

/** Only find and recursive grep need the additional Git root check. */
export function isBroadRootPath(rawTarget: string, virtualCwd: string | null, allowRoots: string[], includeGit = false): boolean {
  const target = resolveTargetPath(includeGit && (rawTarget === "$PWD" || rawTarget === "${PWD}") ? "." : rawTarget, virtualCwd);
  if (target === "" || target === ".") return false;

  const lower = target.toLowerCase();
  for (const allowed of allowRoots) {
    if (nativePath(normalizePathToken(allowed).toLowerCase()) === nativePath(lower)) {
      return false;
    }
  }

  const expanded = expandHomeAnchor(target);
  for (const candidate of [target, expanded]) {
    if (isHomeOrAncestor(candidate, homePath)) return true;
    if (isHomeOrAncestor(candidate, gitBashHome)) return true;
  }
  if (lower === "/") return true;
  if (/^\/[a-z]$/.test(lower)) return true;
  if (/^\/mnt\/[a-z]$/.test(lower)) return true;
  if (/^[a-z]:$/.test(lower)) return true;
  if ((HOME_ANCHORS as readonly string[]).includes(lower)) {
    return true;
  }

  // A worktree has a .git file instead of a directory. No Git process or tree walk required.
  return includeGit && existsSync(`${nativePath(expanded)}/.git`);
}

/** Strip leading env assignments (`FOO=1`), PowerShell call operator (`&`), and wrappers. */
export function unwrapCommandTokens(tokens: Token[], shell: ShellKind): Token[] {
  const queue = [...tokens];
  let i = 0;
  let splitExpansions = 0;
  while (i < queue.length) {
    const t = queue[i];
    if (shell === "powershell" && !t.quoted && (t.text === "&" || (t.text === "." && i + 1 < queue.length))) {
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
      if (lower === "exec") {
        while (i < queue.length && queue[i].text.startsWith("-")) {
          const flag = queue[i].text;
          i++;
          if ((flag === "-a" || flag === "--argv0") && i < queue.length) i++;
        }
      }
      continue;
    }
    if (lower === "env") {
      i++;
      while (i < queue.length) {
        const text = queue[i].text;
        if (!text.startsWith("-") && !ENV_ASSIGN_RE.test(text)) break;
        i++;
        if (text === "--") break;
        if (text === "-u" || text === "--unset" || text === "-C" || text === "--chdir") {
          if (i < queue.length) i++;
          continue;
        }
        // GNU `env -S STRING` / `-SSTRING` / `--split-string=STRING` executes STRING itself; tokenize and splice it back.
        const attachedSplit = /^-[i0v]*S(.*)$/.exec(text);
        if (
          (attachedSplit !== null || text === "--split-string" || text.startsWith("--split-string=")) &&
          splitExpansions < 8
        ) {
          let splitArg: string | undefined;
          if (text.startsWith("--split-string=")) {
            splitArg = text.slice("--split-string=".length);
          } else if (attachedSplit && attachedSplit[1].length > 0) {
            splitArg = attachedSplit[1];
          } else if (i < queue.length) {
            splitArg = queue[i].text;
            i++;
          }
          if (splitArg) {
            const expanded = splitShellSegments(splitArg, shell).flat();
            if (expanded.length > 0) {
              queue.splice(i, 0, ...expanded);
              splitExpansions++;
            }
          }
          continue;
        }
      }
      continue;
    }
    if (lower === "timeout") {
      // Windows `timeout /t N` is a wait command, not the GNU timeout wrapper.
      if (queue[i + 1] && /^\/t(?::|$)/i.test(queue[i + 1].text)) break;
      i++;
      while (i < queue.length && queue[i].text.startsWith("-")) {
        const flag = queue[i].text;
        i++;
        if ((flag === "-k" || flag === "-s" || flag === "--kill-after" || flag === "--signal") && i < queue.length) {
          i++;
        }
      }
      if (i < queue.length) i++;
      continue;
    }
    if (lower === "nice") {
      i++;
      while (i < queue.length && queue[i].text.startsWith("-")) {
        const flag = queue[i].text;
        if (flag === "--") {
          i++;
          break;
        }
        if (flag === "-n" || flag === "--adjustment") {
          i += 2;
          continue;
        }
        i++;
      }
      continue;
    }
    break;
  }
  return queue.slice(i);
}

export function baseCommandName(raw: string): string {
  const normalized = raw.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  const base = idx >= 0 ? normalized.slice(idx + 1) : normalized;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");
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
    reason: formatDiagnostic("shell-guard", rule,
      `已拦截无边界递归扫描（目标路径: "${matchedTarget}"）。\n建议：${guidance}`),
  };
}

function searchArgs(args: Token[]): Token[] {
  // Redirects are not paths. In particular, grep -r pattern 2>/dev/null still searches cwd.
  const result: Token[] = [];
  for (let i = 0; i < args.length; i++) {
    const { text, quoted } = args[i];
    if (!quoted && /^(?:\d*|&)[<>]/.test(text)) {
      if (/^(?:\d*|&)(?:>>?|<)$/.test(text)) i++;
      continue;
    }
    result.push(args[i]);
  }
  return result;
}

function checkPosixFind(args: Token[], virtualCwd: string | null, config: ShellGuardConfig): ScopeGuardDecision {
  args = searchArgs(args);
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
      boundedDepth = depth !== null && depth <= maxAllowed;
      i++;
    }
  }

  if (boundedDepth) return { action: "allow" };

  const targets = paths.length > 0 ? paths : ["."];
  for (const target of targets) {
    if (isBroadRootPath(target, virtualCwd, config.scopeGuard.allowRoots, true)) {
      return buildBlockReason(
        "unbounded-find",
        target,
        `请优先用文件查询工具，或指定子目录，或加 -maxdepth ${maxAllowed}。`,
      );
    }
  }

  return { action: "allow" };
}

function checkPosixGrep(args: Token[], virtualCwd: string | null, config: ShellGuardConfig): ScopeGuardDecision {
  args = searchArgs(args);
  let recursive = false;
  let hasExplicitPattern = false;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  const VALUE_FLAGS = new Set([
    "--regexp",
    "--file",
    "--max-count",
    "--include",
    "--exclude",
    "--exclude-dir",
    "--exclude-from",
    "--devices",
  ]);

  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    if (!afterDoubleDash && text === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && text.startsWith("-") && text !== "-") {
      if (text.startsWith("--")) {
        if (text === "--recursive" || text === "--dereference-recursive" || text === "--directories=recurse") {
          recursive = true;
          continue;
        }
        if (text === "--directories") {
          if (args[++i]?.text === "recurse") recursive = true;
          continue;
        }
        if (text === "--regexp" || text === "--file") {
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
      // Parse clustered short flags (`-rn`, `-ePATTERN`, `-rePATTERN`) so an attached
      // pattern that contains `r`/`R` is not mistaken for the recursive flag.
      let k = 1;
      while (k < text.length) {
        const ch = text[k];
        if (ch === "r" || ch === "R") {
          recursive = true;
          k++;
          continue;
        }
        if (ch === "e" || ch === "f") {
          hasExplicitPattern = true;
          if (k === text.length - 1) i++;
          break;
        }
        if (ch === "d") {
          const action = text.slice(k + 1) || args[++i]?.text;
          if (action === "recurse") recursive = true;
          break;
        }
        if ("mABCD".includes(ch)) {
          if (k === text.length - 1) i++;
          break;
        }
        k++;
      }
      continue;
    }
    positionals.push(text);
  }

  if (!recursive) return { action: "allow" };

  const pathArgs = hasExplicitPattern ? positionals : positionals.slice(1);
  const targets = pathArgs.length > 0 ? pathArgs : ["."];

  for (const target of targets) {
    if (isBroadRootPath(target, virtualCwd, config.scopeGuard.allowRoots, true)) {
      return buildBlockReason(
        "unbounded-grep",
        target,
        "请优先用内容查询工具，或将搜索限定到具体子目录。",
      );
    }
  }

  return { action: "allow" };
}

function checkPosixRg(args: Token[], virtualCwd: string | null, config: ShellGuardConfig): ScopeGuardDecision {
  args = searchArgs(args);
  const maxAllowed = config.scopeGuard.maxAllowedFindDepth;
  let boundedDepth = false;
  let hasExplicitPattern = false;
  let filesOnlyMode = false;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  const VALUE_FLAGS = new Set([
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
      if (text.startsWith("--")) {
        if (text === "--files") {
          filesOnlyMode = true;
          continue;
        }
        const separateDepth = text === "--max-depth" || text === "--maxdepth";
        const attachedDepth = /^--max-?depth=(\d+)$/.exec(text);
        if (separateDepth || attachedDepth) {
          const depth = parseNonNegativeInt(separateDepth ? args[++i]?.text : attachedDepth?.[1]);
          boundedDepth = depth !== null && depth <= maxAllowed;
          continue;
        }
        if (text === "--regexp" || text === "--file") {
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
      // Parse clustered short flags (`-d2`, `-iePATTERN`, `-g*.java`) so attached values are handled accurately.
      let k = 1;
      while (k < text.length) {
        const ch = text[k];
        if (ch === "e" || ch === "f") {
          hasExplicitPattern = true;
          if (k === text.length - 1) i++;
          break;
        }
        if (ch === "d") {
          const rawDepth = k < text.length - 1 ? text.slice(k + 1) : args[++i]?.text;
          const depth = parseNonNegativeInt(rawDepth);
          boundedDepth = depth !== null && depth <= maxAllowed;
          break;
        }
        if ("gtTABCm".includes(ch)) {
          if (k === text.length - 1) i++;
          break;
        }
        k++;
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
  args = searchArgs(args);
  const maxAllowed = config.scopeGuard.maxAllowedFindDepth;
  let recursive = cmdName !== "ls";
  let boundedDepth = false;
  const targets: string[] = [];
  const valueFlags = cmdName === "tree"
    ? new Set(["-I", "-P", "-o", "--ignore", "--pattern", "--file", "--timefmt", "--sort"])
    : cmdName === "ls"
      ? new Set(["-I", "-w", "-T", "--ignore", "--hide", "--sort", "--time-style", "--format", "--block-size"])
      : new Set(["-d", "--max-depth", "--exclude", "-X", "--exclude-from", "-B", "--block-size", "-t", "--threshold"]);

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
          boundedDepth = depth !== null && depth <= maxAllowed;
          i++;
          continue;
        }
        const attached = /^-L(\d+)$/.exec(text);
        if (attached) {
          const depth = parseNonNegativeInt(attached[1]);
          boundedDepth = depth !== null && depth <= maxAllowed;
          continue;
        }
      }
      if (valueFlags.has(text)) {
        i++;
        continue;
      }
      if (/^--[^=]+=.*/.test(text)) continue;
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
    const colon = text.startsWith("-") ? text.indexOf(":") : -1;
    const lower = (colon > 0 ? text.slice(0, colon) : text).toLowerCase();
    const attachedValue = colon > 0 ? text.slice(colon + 1) : undefined;
    const readValue = () => attachedValue !== undefined ? attachedValue : args[++i]?.text;

    if (lower.startsWith("-")) {
      if (lower === "-r" || lower === "-recurse" || (lower.startsWith("-re") && "-recurse".startsWith(lower))) {
        const raw = attachedValue?.trim().toLowerCase();
        recurse = !(raw === "$false" || raw === "false" || raw === "0");
        continue;
      }
      if (lower === "-depth") {
        hasDepthFlag = true;
        depthValue = parseNonNegativeInt(readValue());
        continue;
      }
      if (lower === "-path" || lower === "-literalpath") {
        const value = readValue();
        if (value) targets.push(value);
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
        if (attachedValue === undefined) i++;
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
    if (isBroadRootPath(target, virtualCwd, config.scopeGuard.allowRoots, true)) {
      return buildBlockReason(
        "unbounded-powershell-recurse",
        target,
        `请将目录缩小到具体项目或仓库子目录，或将 -Depth 限制在 ${maxAllowed} 以内。`,
      );
    }
  }

  return { action: "allow" };
}

function isDirectoryChange(shell: ShellKind, cmd: string): boolean {
  return cmd === "cd" || (shell === "powershell" && (cmd === "set-location" || cmd === "sl" || cmd === "chdir"));
}

const SYNC_WAIT_CONTROL_PREFIXES = new Set(["do", "then", "else", "!"]);
const SYNC_WAIT_NOOP_COMMANDS = new Set(["echo", "printf", "true", ":", "date", "write-output"]);
const BASH_LOOP_WORDS = new Set(["while", "until", "for"]);
const POWERSHELL_LOOP_WORDS = new Set(["while", "for", "foreach"]);

function parseWaitDuration(raw: string | undefined, allowUnits: boolean): number | null {
  if (raw === undefined) return null;
  const text = raw.trim().toLowerCase();
  if (!text) return null;
  if (allowUnits && (text === "infinity" || text === "inf")) return Number.POSITIVE_INFINITY;
  const match = allowUnits
    ? /^(\d+(?:\.\d+)?|\.\d+)([smhd])?$/.exec(text)
    : /^(\d+(?:\.\d+)?|\.\d+)$/.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  const unit = match[2] ?? "s";
  const multiplier = unit === "m" ? 60 : unit === "h" ? 3600 : unit === "d" ? 86400 : 1;
  return value * multiplier;
}

function parsePosixSleep(args: Token[]): number | null {
  let total = 0;
  let found = false;
  for (const arg of args) {
    const text = arg.text;
    if (text === "--" || text.startsWith("-")) continue;
    const seconds = parseWaitDuration(text, true);
    if (seconds === null) continue;
    total += seconds;
    found = true;
  }
  return found ? total : null;
}

function parsePowerShellSleep(args: Token[]): number | null {
  let total = 0;
  let found = false;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i].text;
    const lower = raw.toLowerCase();
    const colon = lower.startsWith("-") ? lower.indexOf(":") : -1;
    const key = colon > 0 ? lower.slice(0, colon) : lower;
    const attached = colon > 0 ? raw.slice(colon + 1) : undefined;
    const isSeconds = key === "-seconds" || key === "-s";
    const isMilliseconds = key === "-milliseconds" || key === "-ms";
    if (isSeconds || isMilliseconds) {
      const value = attached !== undefined ? attached : args[++i]?.text;
      const numeric = parseWaitDuration(value, false);
      if (numeric !== null) {
        total += isMilliseconds ? numeric / 1000 : numeric;
        found = true;
      }
      continue;
    }
    if (lower.startsWith("-")) continue;
    const numeric = parseWaitDuration(raw, false);
    if (numeric !== null) {
      total += numeric;
      found = true;
    }
  }
  return found ? total : null;
}

function parseWindowsTimeoutWait(args: Token[]): number | null {
  let total = 0;
  let found = false;
  for (let i = 0; i < args.length; i++) {
    const lower = args[i].text.toLowerCase();
    if (lower === "/t" || lower === "/t:") {
      const value = lower === "/t:" && args[i].text.length > 3 ? args[i].text.slice(3) : args[i + 1]?.text;
      const numeric = parseWaitDuration(value, false);
      if (numeric !== null) {
        total += numeric;
        found = true;
        if (lower !== "/t:") i++;
      }
    } else if (lower.startsWith("/t:")) {
      const numeric = parseWaitDuration(args[i].text.slice(3), false);
      if (numeric !== null) {
        total += numeric;
        found = true;
      }
    }
  }
  return found ? total : null;
}

function normalizeWaitSegment(shell: ShellKind, rawSegment: Token[]): Token[] {
  let segment = unwrapCommandTokens(rawSegment, shell);
  let start = 0;
  while (start < segment.length && SYNC_WAIT_CONTROL_PREFIXES.has(segment[start].text.toLowerCase())) {
    start++;
  }
  if (start > 0) segment = segment.slice(start);
  return segment;
}

function waitSecondsForSegment(shell: ShellKind, segment: Token[]): number | null {
  if (segment.length === 0) return null;
  const cmd = baseCommandName(segment[0].text);
  const args = segment.slice(1);
  if (shell === "powershell" && (cmd === "start-sleep" || cmd === "sleep")) return parsePowerShellSleep(args);
  if (shell === "bash" && cmd === "sleep") return parsePosixSleep(args);
  if (cmd === "timeout") return parseWindowsTimeoutWait(args);
  return null;
}

function isNoOpWaitSegment(segment: Token[]): boolean {
  if (segment.length === 0) return true;
  return SYNC_WAIT_NOOP_COMMANDS.has(baseCommandName(segment[0].text));
}

function formatWaitSeconds(seconds: number): string {
  if (!Number.isFinite(seconds)) return "无限";
  return `${Number(seconds.toFixed(3))} 秒`;
}

export function buildSyncSleepBlock(detail: string): ScopeGuardDecision {
  return {
    action: "block",
    rule: "sync-sleep",
    matchedTarget: detail,
    reason: formatDiagnostic("shell-guard", "sync-sleep",
      `已拦截同步长等待或循环轮询（检测到: ${detail}）。同步 sleep 会阻塞当前回合与异步唤醒通知，请停止轮询。`),
  };
}

function checkSyncSleep(shell: ShellKind, segments: Token[][]): ScopeGuardDecision | undefined {
  const loopWords = shell === "powershell" ? POWERSHELL_LOOP_WORDS : BASH_LOOP_WORDS;
  const flatTokens: Token[] = [];
  const loopOccurrences: Array<{ word: string; flatIndex: number }> = [];
  let totalSeconds = 0;
  let maxSegmentSeconds = 0;
  let hasWait = false;
  let pureWait = true;

  for (const rawSegment of segments) {
    const start = flatTokens.length;
    for (const token of rawSegment) flatTokens.push(token);
    for (let j = 0; j < rawSegment.length; j++) {
      const token = rawSegment[j];
      if (token.quoted) continue;
      const word = token.text.toLowerCase();
      if (!loopWords.has(word)) continue;
      const previous = j > 0 ? rawSegment[j - 1] : undefined;
      const atCommandPosition = j === 0 || Boolean(
        previous && !previous.quoted && ["then", "do", "else", "elif", "!"].includes(previous.text.toLowerCase())
      );
      if (atCommandPosition) loopOccurrences.push({ word, flatIndex: start + j });
    }

    const segment = normalizeWaitSegment(shell, rawSegment);
    if (segment.length === 0) continue;
    const seconds = waitSecondsForSegment(shell, segment);
    if (seconds !== null) {
      totalSeconds += seconds;
      maxSegmentSeconds = Math.max(maxSegmentSeconds, seconds);
      hasWait = true;
    } else if (!isNoOpWaitSegment(segment)) {
      pureWait = false;
    }
  }

  if (!hasWait) return undefined;

  const infiniteLoop = loopOccurrences.find((occurrence) => {
    const next = flatTokens[occurrence.flatIndex + 1];
    if (!next) return false;
    const nextWord = next.text.toLowerCase();
    if (occurrence.word === "while") return ["true", ":", "1", "$true"].includes(nextWord);
    if (occurrence.word === "until") return ["false", "0", "$false"].includes(nextWord);
    return false;
  });

  if (loopOccurrences.length > 0 && (infiniteLoop || maxSegmentSeconds >= 5)) {
    const loopLabel = infiniteLoop
      ? `${infiniteLoop.word} 无限循环`
      : `${loopOccurrences[0].word} 循环`;
    return buildSyncSleepBlock(`${loopLabel}内 sleep ${formatWaitSeconds(maxSegmentSeconds)}`);
  }
  if (totalSeconds >= 30) {
    return buildSyncSleepBlock(
      `同步等待累计 ${formatWaitSeconds(totalSeconds)}（单次最大 ${formatWaitSeconds(maxSegmentSeconds)}）`,
    );
  }
  if (pureWait && totalSeconds >= 15) {
    return buildSyncSleepBlock(`纯等待累计 ${formatWaitSeconds(totalSeconds)}`);
  }
  return pureWait ? { action: "allow", pureSleepSeconds: totalSeconds } : undefined;
}

/** Inspect a bash or powershell command for long waits and unbounded scans. */
export function inspectShellCommand(
  shell: ShellKind,
  command: string,
  config: ShellGuardConfig,
  initialCwd?: string,
  immediateBackground = false,
): ScopeGuardDecision {
  if (config.scopeGuard.mode === "off") {
    return { action: "allow" };
  }

  const segments = splitShellSegments(command, shell);
  const syncSleep = immediateBackground ? undefined : checkSyncSleep(shell, segments);
  if (syncSleep?.action === "block") return syncSleep;
  let virtualCwd: string | null = initialCwd ? normalizePathToken(initialCwd) : null;

  for (const rawSeg of segments) {
    const seg = unwrapCommandTokens(rawSeg, shell);
    if (seg.length === 0) continue;

    const cmd = baseCommandName(seg[0].text);
    const args = seg.slice(1);

    // Track explicit directory changes within the same command string.
    if (isDirectoryChange(shell, cmd)) {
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

  return syncSleep ?? { action: "allow" };
}

function isBuildSegment(cmdToken: string, args: Token[], buildRes: readonly RegExp[]): boolean {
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

function isSearchSegment(cmdToken: string, searchRes: readonly RegExp[]): boolean {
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
  const buildRes = getCompiledPatterns(config.timeouts.buildPatterns);
  const searchRes = getCompiledPatterns(config.timeouts.searchPatterns);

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
    } else if (!isDirectoryChange(shell, cmdName) && !PIPE_FILTER_COMMANDS.has(cmdName)) {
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
