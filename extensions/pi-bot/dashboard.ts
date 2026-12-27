import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBotStore, PiBotError } from "./store.ts";
import type { BotMessage, BotRecord, EventFile, TaskFile, TeamFile } from "./store.ts";
import { createHcClient, HcClient } from "./hc-client.ts";
import { createHerdrAppClient, HerdrAppClient } from "./herdr-app-client.ts";
import { PiBotManager } from "./manager.ts";

export interface DashboardData {
  team: string;
  teamFile: TeamFile | null;
  bots: BotRecord[];
  tasks: TaskFile[];
  events: EventFile[];
  messages: BotMessage[];
  bot_unread?: Record<string, number>;
  bot_hc_status?: Record<string, string>;
  team_missing?: boolean;
}

export interface DashboardModal {
  type: "task" | "event" | "message";
  id: string;
  title: string;
  lines: string[];
}

export interface DashboardRenderOptions {
  width?: number;
  height?: number;
  activePane?: number;
  selected?: { bots: number; tasks: number; events: number };
  modal?: DashboardModal | null;
  confirmStop?: string | null;
  notice?: string;
  disconnected?: boolean;
}

export interface DashboardAppOptions {
  team: string;
  root?: string;
  store?: ReturnType<typeof createBotStore>;
  hc?: HcClient;
  herdrApp?: HerdrAppClient;
  manager?: PiBotManager;
  input?: any;
  output?: any;
  process?: {
    on: (event: string, listener: (...args: any[]) => void) => unknown;
    off?: (event: string, listener: (...args: any[]) => void) => unknown;
    removeListener?: (event: string, listener: (...args: any[]) => void) => unknown;
  };
  pollIntervalMs?: number;
  now?: () => number;
}

const DEFAULT_COLUMNS = 100;
const DEFAULT_ROWS = 40;
const DEFAULT_POLL_MS = 3000;
const PANE_KEYS: Array<"bots" | "tasks" | "events"> = ["bots", "tasks", "events"];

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

export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += codePointWidth(ch.codePointAt(0) ?? 0);
  }
  return width;
}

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

export function parseDashboardArgs(argv: string[]): { team: string; root?: string } {
  let team = "";
  let root: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--team") {
      if (team) throw new Error("--team specified more than once");
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error("--team requires a value");
      team = argv[++i];
    } else if (arg === "--root") {
      if (root !== undefined) throw new Error("--root specified more than once");
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error("--root requires a value");
      root = argv[++i];
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  if (!team) {
    throw new Error("Usage: node dashboard.ts --team <team> [--root <PI_BOT_ROOT>]");
  }
  return { team, root };
}

function stripControlSequences(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/\t/g, " ")
    .replace(/\r/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/[\x80-\x9f]/g, "");
}

function splitSanitizedLines(text: string): string[] {
  return stripControlSequences(String(text)).split("\n");
}

export function readDashboardData(
  store: ReturnType<typeof createBotStore>,
  team: string,
): DashboardData {
  const teamFile = store.readTeam(team);
  const bots = Object.values(teamFile?.bots ?? {}).sort((a, b) => a.name.localeCompare(b.name));
  const tasks = store.listTasks(team).sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at.localeCompare(b.created_at);
    return a.id.localeCompare(b.id);
  });
  const events = store.listEvents(team).slice(-100);
  let messages: BotMessage[] = [];
  try {
    messages = store.listAllMessages(team).slice(-100);
  } catch {
    messages = [];
  }
  const botUnread: Record<string, number> = {};
  for (const bot of bots) {
    try {
      const read = new Set(store.getReadState(team, bot.name).read_ids);
      botUnread[bot.name] = store
        .listMessages(team, bot.name)
        .filter((message) => !read.has(message.id)).length;
    } catch {
      botUnread[bot.name] = 0;
    }
  }
  return {
    team,
    teamFile,
    bots,
    tasks,
    events,
    messages,
    bot_unread: botUnread,
    team_missing: teamFile === null,
  };
}

function formatEventLine(event: EventFile): string {
  const summary = JSON.stringify(event.summary ?? {});
  return `${event.ts} ${event.kind} ${event.actor}${event.target ? `->${event.target}` : ""} ${summary}`;
}

function taskDetailLines(task: TaskFile): string[] {
  return [
    `id: ${task.id}`,
    `status: ${task.status}`,
    `title: ${task.title}`,
    `assignee: ${task.assignee ?? "-"}`,
    `depends_on: ${task.depends_on.length > 0 ? task.depends_on.join(", ") : "-"}`,
    `description: ${task.description}`,
    `artifacts: ${task.artifacts.length > 0 ? task.artifacts.join(", ") : "-"}`,
    `notes: ${task.notes.length}`,
    ...task.notes.map((note) => `  ${note.ts} ${note.by}: ${note.text}`),
  ];
}

function eventDetailLines(event: EventFile): string[] {
  return [
    `id: ${event.id}`,
    `ts: ${event.ts}`,
    `kind: ${event.kind}`,
    `actor: ${event.actor}`,
    `target: ${event.target ?? "-"}`,
    `task_id: ${event.task_id ?? "-"}`,
    `summary: ${JSON.stringify(event.summary ?? {}, null, 2)}`,
  ];
}

function messageDetailLines(message: BotMessage): string[] {
  return [
    `id: ${message.id}`,
    `ts: ${message.ts}`,
    `from: ${message.from_member} -> to: ${message.to_member}`,
    `type: ${message.type}`,
    `task_id: ${message.task_id ?? "-"}`,
    `thread_id: ${message.thread_id} hop: ${message.hop}/${message.max_hops}`,
    `body: ${message.body}`,
  ];
}

export function renderDashboard(data: DashboardData, options: DashboardRenderOptions = {}): string {
  const width = Math.max(20, options.width ?? DEFAULT_COLUMNS);
  const height = Math.max(10, options.height ?? DEFAULT_ROWS);
  const activePane = options.activePane ?? 0;
  const selected = options.selected ?? { bots: 0, tasks: 0, events: 0 };
  const fit = (line: string) => clipDisplayWidth(stripControlSequences(line), width);
  const teamStatusSuffix =
    data.teamFile === null || data.team_missing
      ? " (team missing)"
      : data.teamFile?.status === "closed"
        ? " (closed)"
        : "";
  const headerLines = [
    fit(
      `pi-bot dashboard · team ${data.team}${teamStatusSuffix}${
        options.disconnected ? " · events: 3s poll fallback" : ""
      }`,
    ),
    fit("═".repeat(Math.min(width, 80))),
  ];
  const footerLine = fit(
    "Keys: ↑/↓ select · Tab pane · f focus · k stop · t task · m message · r refresh · q quit",
  );
  const noticeLines = options.notice
    ? splitSanitizedLines(options.notice).map((line) => fit(`[notice] ${line}`))
    : [];
  const confirmLines = options.confirmStop
    ? [
        fit(
          `Stop bot "${stripControlSequences(options.confirmStop)}"? Press y to confirm, n or Esc to cancel.`,
        ),
      ]
    : [];
  let modalLines: string[] = [];
  if (options.modal) {
    modalLines.push(fit(`══ ${stripControlSequences(options.modal.title)} ══`));
    for (const detail of options.modal.lines) {
      for (const sub of splitSanitizedLines(detail)) modalLines.push(fit(sub));
    }
    modalLines.push(fit("[Esc] close"));
  }
  const maxModalLines = Math.max(
    0,
    height - (headerLines.length + 1 + noticeLines.length + confirmLines.length),
  );
  if (modalLines.length > maxModalLines) {
    if (maxModalLines <= 0) {
      modalLines = [];
    } else {
      const shown = modalLines.slice(0, maxModalLines - 1);
      shown.push(fit(`… (${modalLines.length - (maxModalLines - 1)} more modal lines)`));
      modalLines = shown;
    }
  }

  const reservedOverlay = noticeLines.length + confirmLines.length + modalLines.length;
  const availableForPanes = Math.max(0, height - (headerLines.length + 1 + reservedOverlay));
  const paneBudgets = [0, 0, 0];
  if (availableForPanes >= 3) {
    const rowBudget = availableForPanes - 3;
    const base = Math.floor(rowBudget / 3);
    const remainder = rowBudget % 3;
    paneBudgets[0] = base + (remainder > 0 ? 1 : 0);
    paneBudgets[1] = base + (remainder > 1 ? 1 : 0);
    paneBudgets[2] = base;
  }
  const lines: string[] = [...headerLines];

  const renderPane = <T>(
    paneIndex: number,
    label: string,
    items: T[],
    renderItem: (item: T, marker: string) => string,
  ) => {
    if (availableForPanes < 3) return;
    lines.push(fit(`${activePane === paneIndex ? "▶" : " "} [${label}] (${items.length})`));
    const rows = paneBudgets[paneIndex] ?? 0;
    if (rows <= 0) return;
    if (items.length === 0) {
      lines.push(fit(`   (no ${label.toLowerCase()})`));
      return;
    }
    const key = PANE_KEYS[paneIndex];
    const selectedIndex = Math.max(0, Math.min(selected[key], items.length - 1));
    const start =
      items.length <= rows
        ? 0
        : Math.max(0, Math.min(selectedIndex - Math.floor(rows / 2), items.length - rows));
    const visible = items.slice(start, start + rows);
    visible.forEach((item, offset) => {
      const globalIndex = start + offset;
      const marker = activePane === paneIndex && globalIndex === selectedIndex ? ">" : " ";
      lines.push(fit(renderItem(item, marker)));
    });
  };

  renderPane(0, "BOTS", data.bots, (bot, marker) => {
    const hcStatus = data.bot_hc_status?.[bot.name];
    const hcText = hcStatus
      ? ` hc=${hcStatus}${hcStatus === "blocked" || hcStatus === "error" ? " ⚠" : ""}`
      : "";
    const unread = data.bot_unread?.[bot.name] ?? 0;
    return `${marker} ${bot.name} [${bot.status}] term=${bot.terminal_id ?? "-"}${hcText} unread=${unread} mode=${bot.mode}${
      bot.isolation === "worktree" ? " isolation=worktree" : ""
    } task=${bot.current_task_id ?? "-"}${bot.worktree_path ? ` worktree=${bot.worktree_path}` : ""} role=${bot.role}`;
  });
  renderPane(1, "TASKS", data.tasks, (task, marker) => {
    const deps = task.depends_on.length > 0 ? ` deps=${task.depends_on.join(",")}` : "";
    return `${marker} ${task.id} [${task.status}] @${task.assignee ?? "-"}${deps} ${task.title}`;
  });
  renderPane(2, "EVENTS", data.events, (event, marker) => `${marker} ${formatEventLine(event)}`);

  lines.push(...noticeLines, ...confirmLines, ...modalLines, footerLine);
  if (lines.length > height) return lines.slice(lines.length - height).join("\n");
  return lines.join("\n");
}

export class DashboardApp {
  team: string;
  store: ReturnType<typeof createBotStore>;
  hc: HcClient;
  herdrApp: HerdrAppClient;
  manager: PiBotManager;
  input: any;
  output: any;
  processRef: {
    on: (event: string, listener: (...args: any[]) => void) => unknown;
    off?: (event: string, listener: (...args: any[]) => void) => unknown;
    removeListener?: (event: string, listener: (...args: any[]) => void) => unknown;
  };
  pollIntervalMs: number;
  data: DashboardData;
  paneIndex: number;
  selected: { bots: number; tasks: number; events: number };
  modal: DashboardModal | null;
  confirmStop: string | null;
  notice: string;
  running: boolean;
  pollingFallback: boolean;
  pollCount: number;
  lastFrame: string;
  private streamHandle: { stop: () => void; done: Promise<void> } | null;
  private streamController: AbortController | null;
  private pollingTimer: ReturnType<typeof setInterval> | null;
  private inputListener: ((chunk: any) => void) | null;
  private resizeListener: (() => void) | null;
  private sigtermListener: (() => void) | null;
  private sigintListener: (() => void) | null;
  private stopping: boolean;

  constructor(options: DashboardAppOptions) {
    this.team = options.team;
    this.store = options.store ?? createBotStore({ root: options.root, now: options.now });
    const env = process.env;
    this.hc = options.hc ?? createHcClient({ env });
    this.herdrApp = options.herdrApp ?? createHerdrAppClient();
    if (options.manager) {
      this.manager = options.manager;
    } else {
      const identity = {
        kind: "coordinator" as const,
        team: options.team,
        member: "coordinator",
        can_spawn: true,
        terminal_id: env.HC_TERMINAL_ID ?? null,
      };
      this.manager = new PiBotManager({
        store: this.store,
        hc: this.hc,
        herdrApp: this.herdrApp,
        root: options.root,
        identity,
        now: options.now,
      });
      this.manager.setIdentity(identity);
    }
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.processRef = options.process ?? process;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
    this.data = readDashboardData(this.store, this.team);
    this.paneIndex = 0;
    this.selected = { bots: 0, tasks: 0, events: 0 };
    this.modal = null;
    this.confirmStop = null;
    this.notice = "";
    this.running = false;
    this.pollingFallback = false;
    this.pollCount = 0;
    this.lastFrame = "";
    this.streamHandle = null;
    this.streamController = null;
    this.pollingTimer = null;
    this.inputListener = null;
    this.resizeListener = null;
    this.sigtermListener = null;
    this.sigintListener = null;
    this.stopping = false;
  }

  private currentListLength(paneIndex: number): number {
    if (paneIndex === 0) return this.data.bots.length;
    if (paneIndex === 1) return this.data.tasks.length;
    return this.data.events.length;
  }

  private paneKey(): "bots" | "tasks" | "events" {
    return PANE_KEYS[this.paneIndex] ?? "bots";
  }

  private clampSelection(): void {
    for (const key of PANE_KEYS) {
      const length =
        key === "bots"
          ? this.data.bots.length
          : key === "tasks"
            ? this.data.tasks.length
            : this.data.events.length;
      if (length <= 0) this.selected[key] = 0;
      else if (this.selected[key] >= length) this.selected[key] = length - 1;
      if (this.selected[key] < 0) this.selected[key] = 0;
    }
  }

  async refresh(writeFrame = true): Promise<void> {
    try {
      const next = readDashboardData(this.store, this.team);
      const statuses: Record<string, string> = {};
      if (typeof (this.hc as any)?.get === "function") {
        for (const bot of next.bots) {
          if (bot.status !== "live" || !bot.terminal_id) continue;
          try {
            const info = await this.hc.get(bot.terminal_id);
            if (typeof info.status === "string" && info.status) {
              statuses[bot.name] = info.status;
            }
          } catch {
            // best-effort live status
          }
        }
      }
      next.bot_hc_status = statuses;
      this.data = next;
    } catch (err) {
      this.notice = `Refresh error: ${err instanceof Error ? err.message : String(err)}`;
    }
    this.clampSelection();
    if (writeFrame && this.running) this.writeFrame();
  }

  private frameText(): string {
    return renderDashboard(this.data, {
      width: this.output?.columns ?? DEFAULT_COLUMNS,
      height: this.output?.rows ?? DEFAULT_ROWS,
      activePane: this.paneIndex,
      selected: this.selected,
      modal: this.modal,
      confirmStop: this.confirmStop,
      notice: this.notice,
      disconnected: this.pollingFallback,
    });
  }

  writeFrame(): void {
    if (!this.running) return;
    const frame = this.frameText();
    this.lastFrame = frame;
    this.output?.write?.(`\x1b[H\x1b[2J${frame}`);
  }

  private onInputData = (chunk: any): void => {
    this.handleInput(chunk).catch((err) => {
      this.notice = err instanceof Error ? err.message : String(err);
      this.writeFrame();
    });
  };

  private onResize = (): void => {
    this.writeFrame();
  };

  private onSigterm = (): void => {
    this.stop();
  };

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.output?.write?.("\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H");
    if (typeof this.input?.setRawMode === "function") {
      try {
        this.input.setRawMode(true);
      } catch {
        // not a TTY input
      }
    }
    if (typeof this.input?.resume === "function") this.input.resume();
    this.inputListener = this.onInputData;
    this.input?.on?.("data", this.inputListener);
    if (typeof this.output?.on === "function") {
      this.resizeListener = this.onResize;
      this.output.on("resize", this.resizeListener);
    }
    this.sigtermListener = this.onSigterm;
    this.sigintListener = this.onSigterm;
    this.processRef.on("SIGTERM", this.sigtermListener);
    this.processRef.on("SIGINT", this.sigintListener);
    await this.refresh(false);
    this.writeFrame();
    this.startEventStream();
  }

  private enterPollingFallback(): void {
    if (!this.running || this.pollingFallback) return;
    this.pollingFallback = true;
    this.pollingTimer = setInterval(() => {
      this.pollCount++;
      void this.refresh().catch(() => undefined);
    }, this.pollIntervalMs);
    this.pollingTimer.unref?.();
    void this.refresh().catch(() => undefined);
  }

  private startEventStream(): void {
    let handle: { stop: () => void; done: Promise<void> } | null = null;
    let failedBeforeAssign = false;
    const fallback = () => {
      if (handle) {
        try {
          handle.stop();
        } catch {
          // ignore
        }
      }
      if (this.streamHandle) {
        try {
          this.streamHandle.stop();
        } catch {
          // ignore
        }
        this.streamHandle = null;
      }
      if (this.streamController) {
        try {
          this.streamController.abort();
        } catch {
          // ignore
        }
        this.streamController = null;
      }
      if (this.running) this.enterPollingFallback();
    };
    try {
      this.streamController = new AbortController();
      handle = this.hc.spawnEvents(this.team, {
        signal: this.streamController.signal,
        onEvent: () => {
          if (this.running) void this.refresh().catch(() => undefined);
        },
        onError: () => {
          if (!handle) failedBeforeAssign = true;
          fallback();
        },
      });
      this.streamHandle = handle;
      if (failedBeforeAssign) {
        try {
          handle.stop();
        } catch {
          // ignore
        }
        this.streamHandle = null;
        if (this.running) this.enterPollingFallback();
        return;
      }
      void handle.done.then(() => {
        if (this.running && this.streamHandle === handle) {
          fallback();
        }
      });
    } catch {
      fallback();
    }
  }

  stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    const wasRunning = this.running;
    this.running = false;
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }
    this.pollingFallback = false;
    if (this.streamHandle) {
      try {
        this.streamHandle.stop();
      } catch {
        // ignore stream stop errors
      }
      this.streamHandle = null;
    }
    if (this.streamController) {
      try {
        this.streamController.abort();
      } catch {
        // ignore
      }
      this.streamController = null;
    }
    if (this.inputListener) {
      this.input?.off?.("data", this.inputListener);
      this.input?.removeListener?.("data", this.inputListener);
      this.inputListener = null;
    }
    if (this.resizeListener) {
      this.output?.off?.("resize", this.resizeListener);
      this.output?.removeListener?.("resize", this.resizeListener);
      this.resizeListener = null;
    }
    if (this.sigtermListener) {
      if (typeof this.processRef.off === "function") {
        this.processRef.off("SIGTERM", this.sigtermListener);
      } else if (typeof this.processRef.removeListener === "function") {
        this.processRef.removeListener("SIGTERM", this.sigtermListener);
      }
      this.sigtermListener = null;
    }
    if (this.sigintListener) {
      if (typeof this.processRef.off === "function") {
        this.processRef.off("SIGINT", this.sigintListener);
      } else if (typeof this.processRef.removeListener === "function") {
        this.processRef.removeListener("SIGINT", this.sigintListener);
      }
      this.sigintListener = null;
    }
    if (typeof this.input?.setRawMode === "function") {
      try {
        this.input.setRawMode(false);
      } catch {
        // ignore
      }
    }
    if (typeof this.input?.pause === "function") this.input.pause();
    if (wasRunning) {
      this.output?.write?.("\x1b[?1049l\x1b[?25h");
    }
    this.stopping = false;
  }

  async handleInput(chunk: string | Buffer): Promise<void> {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    let i = 0;
    while (i < text.length) {
      if (text[i] === "\x1b") {
        if (i + 1 >= text.length) {
          await this.handleKey("escape");
          i += 1;
          continue;
        }
        const next = text[i + 1];
        if (next === "[") {
          let j = i + 2;
          while (j < text.length) {
            const code = text.charCodeAt(j);
            if (code >= 0x20 && code <= 0x3f) {
              j++;
              continue;
            }
            break;
          }
          if (j < text.length) {
            const code = text.charCodeAt(j);
            if (code >= 0x40 && code <= 0x7e) {
              const sequence = text.slice(i, j + 1);
              if (sequence === "\x1b[A") await this.handleKey("up");
              else if (sequence === "\x1b[B") await this.handleKey("down");
              i = j + 1;
              continue;
            }
          }
          // Incomplete/non-CSI escape sequence: consume it without spurious keys.
          break;
        }
        if (next === "O") {
          if (i + 2 < text.length) {
            const third = text[i + 2];
            if (third === "A") await this.handleKey("up");
            else if (third === "B") await this.handleKey("down");
            i += 3;
            continue;
          }
          break;
        }
        // ESC followed by another character is not a standalone Escape.
        i += 1;
        continue;
      }
      const ch = text[i];
      if (ch === "\t") {
        await this.handleKey("tab");
        i += 1;
      } else if (ch === "\x03") {
        await this.handleKey("ctrl_c");
        i += 1;
      } else {
        await this.handleKey(ch);
        i += 1;
      }
    }
  }

  async handleKey(key: string): Promise<void> {
    if (key === "q" || key === "ctrl_c") {
      this.stop();
      return;
    }
    if (this.confirmStop) {
      if (key === "y" || key === "Y") {
        const name = this.confirmStop;
        this.confirmStop = null;
        await this.stopBotConfirmed(name);
        this.writeFrame();
        return;
      }
      if (key === "n" || key === "N" || key === "escape") {
        this.confirmStop = null;
        this.notice = "Stop cancelled";
        this.writeFrame();
        return;
      }
      return;
    }
    if (this.modal) {
      if (key === "escape") {
        this.modal = null;
        this.writeFrame();
      }
      return;
    }

    const paneKey = this.paneKey();
    if (key === "tab") {
      this.paneIndex = (this.paneIndex + 1) % PANE_KEYS.length;
      this.writeFrame();
      return;
    }
    if (key === "up" || key === "down") {
      const length = this.currentListLength(this.paneIndex);
      if (length > 0) {
        const delta = key === "down" ? 1 : -1;
        this.selected[paneKey] = Math.max(0, Math.min(length - 1, this.selected[paneKey] + delta));
      }
      this.writeFrame();
      return;
    }
    if (key === "f") {
      const bot = this.data.bots[this.selected.bots];
      if (bot?.terminal_id) {
        try {
          const result = await this.herdrApp.agentFocus(bot.terminal_id);
          this.notice = result.ok === false ? String(result.reason ?? "herdr_app_unavailable") : `Focused ${bot.name}`;
        } catch (err) {
          this.notice = err instanceof Error ? err.message : String(err);
        }
      } else {
        this.notice = "No bot terminal selected";
      }
      this.writeFrame();
      return;
    }
    if (key === "k") {
      const bot = this.data.bots[this.selected.bots];
      if (bot) {
        this.confirmStop = bot.name;
        this.writeFrame();
      }
      return;
    }
    if (key === "t") {
      const task = this.data.tasks[this.selected.tasks];
      if (task) {
        this.modal = {
          type: "task",
          id: task.id,
          title: `Task ${task.id}`,
          lines: taskDetailLines(task),
        };
      } else {
        this.notice = "No task selected";
      }
      this.writeFrame();
      return;
    }
    if (key === "m") {
      const event = this.data.events[this.selected.events];
      if (event) {
        const lines = eventDetailLines(event);
        const messageId =
          event.kind === "mail" && event.summary && typeof event.summary === "object"
            ? (event.summary as Record<string, unknown>).message_id
            : undefined;
        if (typeof messageId === "string") {
          const message = this.data.messages.find((entry) => entry.id === messageId);
          if (message) lines.push(...messageDetailLines(message));
        }
        this.modal = {
          type: "event",
          id: event.id,
          title: `Event ${event.id}`,
          lines,
        };
      } else {
        const message = this.data.messages[this.data.messages.length - 1];
        if (message) {
          this.modal = {
            type: "message",
            id: message.id,
            title: `Message ${message.id}`,
            lines: messageDetailLines(message),
          };
        } else {
          this.notice = "No event selected";
        }
      }
      this.writeFrame();
      return;
    }
    if (key === "r") {
      this.notice = "Refreshed";
      await this.refresh(false);
      this.writeFrame();
      return;
    }
  }

  private async stopBotConfirmed(name: string): Promise<void> {
    try {
      const result = await this.manager.stopBot({
        action: "stop",
        team: this.team,
        name,
      });
      const retained = result.retained_worktrees ?? [];
      this.notice =
        retained.length > 0
          ? `Stopped ${name}; retained ${retained.length} worktree(s)`
          : `Stopped ${name}`;
    } catch (err) {
      if (err instanceof PiBotError) {
        this.notice = `${err.code}: ${err.message}`;
      } else {
        this.notice = err instanceof Error ? err.message : String(err);
      }
    }
    await this.refresh(false);
  }
}

export async function runDashboardCli(argv: string[] = process.argv.slice(2)): Promise<DashboardApp> {
  const { team, root } = parseDashboardArgs(argv);
  const app = new DashboardApp({ team, root });
  await app.start();
  return app;
}

const dashboardEntry = fileURLToPath(new URL("./dashboard.ts", import.meta.url));
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(dashboardEntry)) {
  runDashboardCli().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
