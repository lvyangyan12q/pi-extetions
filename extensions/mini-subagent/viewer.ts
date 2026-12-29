// Live progress widget and interactive overlay viewer for mini-subagents.
// Pure Component protocol (render(width) / handleInput / invalidate / dispose); no timers except a
// short throttle that only exists while manager events arrive and is cleared on dispose.
import { clipDisplayWidth, displayWidth, stripControlSequences } from "../_shared/core/display.ts";
import { redact } from "../_shared/core/diagnostics.ts";
import type { MiniSubagentManager, TranscriptEntry } from "./manager.ts";

const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["starting", "running", "closing"]);
const WIDGET_MAX_AGENTS = 4;

export interface AgentSnapshot extends Record<string, unknown> {
  activity: string;
}

export type ColorKind = "accent" | "dim" | "error" | "muted" | "success" | "text" | "warning";
export type Colorize = (kind: ColorKind, text: string) => string;

/** One-line, control-sequence-free text so a single logical entry can never shift line numbering. */
export function sanitizeLine(text: unknown): string {
  return stripControlSequences(String(text ?? "")).replace(/\n/g, " ");
}

function fit(line: string, width: number): string {
  return clipDisplayWidth(sanitizeLine(line), width);
}

// ------------------------------------------------------------------ widget

export function widgetLine(agent: Record<string, unknown>): string {
  const status = String(agent.status ?? "");
  const marker = agent.resumable === true ? "◌" : status === "running" ? "●" : "○";
  const turns = `${String(agent.turns ?? 0)}/${String(agent.max_turns ?? "?")}t`;
  return `${marker} ${String(agent.agent_id ?? "")} [${status} ${turns} ${String(agent.elapsed_seconds ?? 0)}s] ${String(agent.role ?? "")} · ${String(agent.activity ?? "idle")}`;
}

/** Compact list of active/resumable agents plus one hint line; undefined when there is nothing to show. */
export function renderAgentWidget(agents: readonly Record<string, unknown>[], width: number, colorize?: Colorize): string[] | undefined {
  const relevant = agents.filter((agent) => ACTIVE_STATUSES.has(String(agent.status)) || agent.resumable === true);
  if (relevant.length === 0) return undefined;
  const shown = relevant.slice(0, WIDGET_MAX_AGENTS);
  const hidden = relevant.length - shown.length;
  const hint = `/agents view [id]${hidden > 0 ? ` · +${hidden} more` : ""}`;
  const lines = [...shown.map(widgetLine), hint].map((line) => fit(line, width));
  return colorize ? lines.map((line, index) => colorize(index === lines.length - 1 ? "dim" : "text", line)) : lines;
}

// ------------------------------------------------------------------ transcript lines

export function transcriptLines(inspection: { entries: TranscriptEntry[]; log?: string; diff_stat?: unknown }, width: number): string[] {
  const lines: string[] = [];
  for (const entry of inspection.entries ?? []) {
    if (entry.kind === "user") lines.push(fit(`› ${entry.text}`, width));
    else if (entry.kind === "assistant") lines.push(fit(`  ${entry.text}`, width));
    else if (entry.kind === "tool_call") lines.push(fit(`⚙ ${entry.name ?? "tool"} ${entry.text}`, width));
    else lines.push(fit(`  ↳ ${entry.isError ? "ERR" : "ok"} ${entry.name ? `[${entry.name}] ` : ""}${entry.text}`, width));
  }
  const logTail = String(inspection.log ?? "").split("\n").filter(Boolean).slice(-10);
  if (logTail.length > 0) {
    lines.push(fit("── log ──", width));
    for (const line of logTail) lines.push(fit(`  ${line}`, width));
  }
  if (inspection.diff_stat) lines.push(fit("── diff ──", width), ...String(inspection.diff_stat).split("\n").map((line) => fit(line, width)));
  return lines;
}

// ------------------------------------------------------------------ overlay viewer

export interface ViewerOptions {
  /** Agent to focus first; defaults to the first tab (active first, then newest). */
  focusId?: string;
  /** Injected TUI: requestRender() and terminal.rows. */
  tui?: { requestRender?: () => void; terminal?: { rows?: number } };
  /** Total height in rows when tui.terminal.rows is unavailable (default 24). */
  height?: number;
  /** Minimum interval between event-driven re-renders (default 80 ms). */
  throttleMs?: number;
  /** Whole-line color wrapper applied after clipping, so ANSI codes never affect visible width. */
  colorize?: Colorize;
  /** Completion callback from ctx.ui.custom(); called when the user leaves the viewer. */
  done?: (result: ViewerResult) => void;
}

export interface ViewerResult {
  agent_id?: string;
}

export interface AgentsViewerComponent {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
  dispose(): void;
}

export const VIEWER_KEYS = {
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

const KEY_HINT = "Tab/←→ switch · ↑↓/PgUp/PgDn scroll · G follow · k close · Esc/q back";

/** Normalize legacy VT/SS3 and Ghostty/Kitty keyboard protocol sequences into canonical viewer keys. */
export function normalizeViewerKey(data: string): string {
  if (!data) return "";
  // Ignore Kitty key-release events (event type 3) so releasing a key never double-fires.
  if (/^\x1b\[[^a-zA-Z~]*:3[u~ABCD]$/.test(data)) return "";
  if (data === "\x1b" || /^\x1b\[27(?:;[\d:]*)?u$/.test(data)) return VIEWER_KEYS.escape;
  if (data === "\t" || /^\x1b\[9(?:;1(?::\d+)?)?u$/.test(data)) return VIEWER_KEYS.tab;
  if (data === "\x1b[Z" || /^\x1b\[9;2(?::\d+)?u$/.test(data)) return VIEWER_KEYS.shiftTab;
  if (data === "\x03" || /^\x1b\[99;5(?::\d+)?u$/.test(data)) return "\x03";
  if (data === "\x1bOA" || /^\x1b\[1;1(?::\d+)?A$/.test(data)) return VIEWER_KEYS.up;
  if (data === "\x1bOB" || /^\x1b\[1;1(?::\d+)?B$/.test(data)) return VIEWER_KEYS.down;
  if (data === "\x1bOC" || /^\x1b\[1;1(?::\d+)?C$/.test(data)) return VIEWER_KEYS.right;
  if (data === "\x1bOD" || /^\x1b\[1;1(?::\d+)?D$/.test(data)) return VIEWER_KEYS.left;
  if (/^\x1b\[5;1(?::\d+)?~$/.test(data)) return VIEWER_KEYS.pageUp;
  if (/^\x1b\[6;1(?::\d+)?~$/.test(data)) return VIEWER_KEYS.pageDown;
  const plainKitty = /^\x1b\[(\d+)(?:;1(?::\d+)?)?u$/.exec(data);
  if (plainKitty) {
    const code = Number(plainKitty[1]);
    if (code >= 32 && code <= 126) return String.fromCharCode(code);
  }
  return data;
}

export function createAgentsViewerComponent(manager: MiniSubagentManager, options: ViewerOptions = {}): AgentsViewerComponent {
  const throttleMs = options.throttleMs ?? 80;
  let selectedId: string | undefined = options.focusId || undefined;
  let scroll = 0;
  let follow = true;
  /** The agent a pending y/n confirmation is bound to; never the "current selection" at y-time. */
  let confirmCloseId: string | undefined;
  let disposed = false;
  let version = 0;
  let cache: { width: number; version: number; lines: string[] } | undefined;
  let timer: NodeJS.Timeout | undefined;
  let pending = false;

  const request = () => {
    options.tui?.requestRender?.();
  };
  const invalidate = () => {
    cache = undefined;
  };
  const redraw = () => {
    version++;
    invalidate();
    request();
  };
  // Leading-edge throttle: the first event redraws at once, later events within the window coalesce into one.
  const onEvent = () => {
    if (disposed) return;
    // A confirmation bound to an agent that has been evicted or closed is cancelled at once, so a later y
    // can never hit whatever selection replaced it.
    if (confirmCloseId && !manager.snapshot().agents?.some((agent) => agent.agent_id === confirmCloseId)) confirmCloseId = undefined;
    if (timer) {
      pending = true;
      return;
    }
    redraw();
    timer = setTimeout(() => {
      timer = undefined;
      if (pending && !disposed) {
        pending = false;
        redraw();
      }
    }, throttleMs);
    timer.unref?.();
  };
  const unsubscribe = manager.subscribe(onEvent);

  const agentsOf = (): AgentSnapshot[] => (manager.snapshot().agents ?? []) as AgentSnapshot[];
  const resolveSelection = (agents: AgentSnapshot[]): number => {
    let index = selectedId ? agents.findIndex((agent) => agent.agent_id === selectedId) : -1;
    if (index < 0) {
      index = 0;
      selectedId = agents[0]?.agent_id;
    }
    return index;
  };
  const totalHeight = () => {
    const rows = options.tui?.terminal?.rows;
    return Math.max(8, Math.min(80, options.height ?? (rows ? rows - 2 : 24)));
  };
  const body = (id: string | undefined) => (id ? transcriptLines(manager.inspectTranscript(id), 80) : []);
  const maxScrollFor = (lineCount: number, bodyHeight: number) => Math.max(0, lineCount - bodyHeight);
  const bodyHeightFor = (current: AgentSnapshot | undefined) => Math.max(3, totalHeight() - (current?.error ? 4 : 3));

  const select = (index: number) => {
    const agents = agentsOf();
    if (agents.length === 0) return;
    const next = ((index % agents.length) + agents.length) % agents.length;
    selectedId = agents[next].agent_id;
    scroll = 0;
    follow = true;
    confirmCloseId = undefined;
    redraw();
  };
  const scrollBy = (delta: number) => {
    const agents = agentsOf();
    const current = agents[resolveSelection(agents)];
    const maxScroll = maxScrollFor(body(current?.agent_id).length, bodyHeightFor(current));
    // While following, the effective position is the bottom even if no render has happened yet.
    scroll = Math.min(maxScroll, Math.max(0, (follow ? maxScroll : scroll) + delta));
    follow = scroll >= maxScroll;
    redraw();
  };
  const close = () => {
    if (disposed) return;
    options.done?.({ agent_id: selectedId });
  };

  const build = (width: number): string[] => {
    const agents = agentsOf();
    const index = resolveSelection(agents);
    const id = agents[index]?.agent_id;
    const current = agents[index];
    const inspection = id ? manager.inspectTranscript(id) : { entries: [], log: "", diff_stat: undefined };
    const lines = transcriptLines(inspection, width);
    const bodyHeight = bodyHeightFor(current);
    const maxScroll = maxScrollFor(lines.length, bodyHeight);
    if (follow) scroll = maxScroll;
    scroll = Math.min(scroll, maxScroll);

    // Tab bar: numbered segments; the window starts at the selected tab and extends left while it fits.
    const segments = agents.map((agent, position) => {
      const text = `${position === index ? "▶ " : ""}${position + 1 <= 9 ? `${position + 1} ` : ""}${String(agent.agent_id ?? "")}${isActive(agent) ? "" : `·${shortStatus(agent)}`}`;
      return { text, width: displayWidth(text) };
    });
    const GAP = 3;
    let start = index;
    // Width of "… " + segments[start..index] including the gaps between them.
    const windowWidth = (from: number) => displayWidth("… ") + segments.slice(from, index + 1).reduce((sum, segment) => sum + segment.width, 0) + GAP * (index - from);
    while (start > 0 && windowWidth(start - 1) <= width) start--;
    let tabText = start > 0 ? "… " : "";
    let used = displayWidth(tabText);
    for (let position = start; position < segments.length; position++) {
      if (used + segments[position].width + (position > start ? GAP : 0) > width) break;
      if (position > start) tabText += " ".repeat(GAP);
      tabText += segments[position].text;
      used += (position > start ? GAP : 0) + segments[position].width;
    }

    const usage = (current?.context_usage ?? {}) as Record<string, unknown>;
    const meta = current ? [
      `${id ?? "-"}`,
      current.role ? String(current.role) : "",
      current?.isolation && current.isolation !== "none" ? `${String(current?.mode ?? "")}/${String(current.isolation)}` : String(current?.mode ?? ""),
      String(current?.status ?? ""),
      current?.resumable ? "resumable" : "",
      `${String(current?.turns ?? 0)}/${String(current?.max_turns ?? "?")}t`,
      `${String(current?.elapsed_seconds ?? 0)}s`,
      `ctx ${String(usage.tokens ?? "?")}/${String(usage.percent ?? "?")}%`,
      current?.worktree_path ? `wt=${String(current.worktree_path)}` : "",
      current.activity ? String(current.activity) : "",
    ].filter(Boolean).join(" · ") : "-";
    const error = current?.error ? fit(`error: ${redact(String(current.error))}`, width) : undefined;
    const out: string[] = [fit(tabText, width), fit(meta, width)];
    if (error) out.push(error);
    const slice = lines.slice(scroll, scroll + bodyHeight);
    while (slice.length < bodyHeight) slice.push("");
    out.push(...slice);
    out.push(fit(confirmCloseId ? `Close ${confirmCloseId}? (y/n)` : KEY_HINT, width));
    if (options.colorize) {
      const colorize = options.colorize;
      return out.map((line, position) => {
        if (position === 0) return colorize("accent", line);
        if (position === 1) return colorize("dim", line);
        if (error && position === 2) return colorize("error", line);
        if (position === out.length - 1) return colorize(confirmCloseId ? "warning" : "muted", line);
        return line;
      });
    }
    return out;
  };

  return {
    render(width: number): string[] {
      if (cache && cache.width === width && cache.version === version) return cache.lines;
      cache = { width, version, lines: build(width) };
      return cache.lines;
    },
    handleInput(rawData: string): void {
      if (disposed || !rawData) return;
      const data = normalizeViewerKey(rawData);
      if (!data) return;
      const agents = agentsOf();
      const index = resolveSelection(agents);
      if (confirmCloseId) {
        if (data === "y" || data === "Y") {
          const target = confirmCloseId;
          confirmCloseId = undefined;
          redraw();
          // Only the agent the confirmation was bound to; selection changes never redirect a pending y.
          if (agents.some((agent) => agent.agent_id === target)) void manager.close({ agent_id: target }).catch(() => undefined);
          return;
        }
        if (data === "n" || data === "N" || data === VIEWER_KEYS.escape) {
          confirmCloseId = undefined;
          redraw();
        }
        return;
      }
      switch (data) {
        case VIEWER_KEYS.tab:
        case VIEWER_KEYS.right:
          select(index + 1);
          return;
        case VIEWER_KEYS.shiftTab:
        case VIEWER_KEYS.left:
          select(index - 1);
          return;
        case VIEWER_KEYS.up:
          scrollBy(-1);
          return;
        case VIEWER_KEYS.down:
          scrollBy(1);
          return;
        case VIEWER_KEYS.pageUp:
          scrollBy(-bodyHeightFor(agents[index]));
          return;
        case VIEWER_KEYS.pageDown:
          scrollBy(bodyHeightFor(agents[index]));
          return;
        case "g":
          scroll = 0;
          follow = false;
          redraw();
          return;
        case "G":
          follow = true;
          redraw();
          return;
        case "k":
          confirmCloseId = selectedId;
          redraw();
          return;
        case "q":
        case VIEWER_KEYS.escape:
        case "\x03":
          close();
          return;
        default:
          break;
      }
      if (/^[1-9]$/.test(data)) select(Number(data) - 1);
    },
    invalidate,
    dispose(): void {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      pending = false;
      unsubscribe();
      invalidate();
    },
  };
}

function isActive(agent: Record<string, unknown>): boolean {
  return ACTIVE_STATUSES.has(String(agent.status));
}

function shortStatus(agent: Record<string, unknown>): string {
  const status = String(agent.status ?? "");
  if (status === "completed") return "done";
  if (status === "failed") return agent.resumable === true ? "paused" : "failed";
  return status;
}
