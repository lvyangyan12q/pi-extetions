import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBotStore, isPiBotError } from "./store.ts";
import type { BotMessage, BotRecord, EventFile, TaskFile, TeamFile } from "./store.ts";
import { createHcClient, HcClient } from "./hc-client.ts";
import { createHerdrAppClient, HerdrAppClient } from "./herdr-app-client.ts";
import { PiBotManager, type BotConfirmation } from "./manager.ts";
import { redact, redactMultiline } from "../_shared/core/diagnostics.ts";
import { clipDisplayWidth, displayWidth, stripControlSequences } from "../_shared/core/display.ts";
import { resolveWorktreeRoot } from "../_shared/core/repo-scope.ts";
import { inspectWorktree } from "../_shared/worktree.ts";
export { clipDisplayWidth, displayWidth } from "../_shared/core/display.ts";

export interface TeamHubSummary {
  team: string;
  status: TeamFile["status"];
  active_bots: number;
  total_bots: number;
  crashed_bots: number;
  open_tasks: number;
  blocked_tasks: number;
  existing_worktrees: number;
}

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
  /** Populated in `--all` global hub mode. */
  teams?: TeamHubSummary[];
}

export interface DashboardModal {
  type: "task" | "event" | "message" | "logs" | "diff" | "doctor";
  id: string;
  title: string;
  lines: string[];
}

export interface RetryConfirmation {
  team: string;
  teamEpoch: number;
  taskId: string;
  dispatchVersion: number;
}

export interface DashboardRenderOptions {
  width?: number;
  height?: number;
  activePane?: number;
  selected?: { bots: number; tasks: number; events: number };
  modal?: DashboardModal | null;
  confirmStop?: string | null;
  confirmRestart?: string | null;
  confirmRetry?: RetryConfirmation | null;
  readonly?: boolean;
  hubMode?: boolean;
  notice?: string;
  disconnected?: boolean;
}

export interface DashboardAppOptions {
  team?: string;
  all?: boolean;
  readonly?: boolean;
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

export function parseDashboardArgs(argv: string[]): { team: string; all?: boolean; readonly?: boolean; root?: string } {
  let team = "";
  let all = false;
  let readonly = false;
  let root: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--team") {
      if (team) throw new Error("--team specified more than once");
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error("--team requires a value");
      team = argv[++i];
    } else if (arg === "--all") {
      all = true;
    } else if (arg === "--readonly") {
      readonly = true;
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
  if (all && team) {
    throw new Error("--all and --team cannot be used together");
  }
  if (!all && !team) {
    throw new Error("Usage: node dashboard.ts (--team <team> | --all) [--readonly] [--root <PI_BOT_ROOT>]");
  }
  return {
    team,
    ...(all ? { all: true } : {}),
    ...(readonly ? { readonly: true } : {}),
    ...(root !== undefined ? { root } : {}),
  };
}

export function readAllTeamsSummary(store: ReturnType<typeof createBotStore>): TeamHubSummary[] {
  const order: Record<TeamFile["status"], number> = { active: 0, closing: 1, closed: 2 };
  return store
    .listTeams()
    .map((teamFile) => {
      const bots = Object.values(teamFile.bots ?? {});
      const active_bots = bots.filter(
        (b) => b.status === "live" || b.status === "starting" || b.status === "cleanup_pending",
      ).length;
      const crashed_bots = bots.filter((b) => b.status === "crashed").length;
      const existing_worktrees = bots.filter((b) => Boolean(b.worktree_path) && fs.existsSync(b.worktree_path!)).length;
      const tasks = store.listTasks(teamFile.team);
      const open_tasks = tasks.filter((t) => t.status === "pending" || t.status === "in_progress" || t.status === "blocked").length;
      const blocked_tasks = tasks.filter((t) => t.status === "blocked").length;
      return {
        team: teamFile.team,
        status: teamFile.status,
        active_bots,
        total_bots: bots.length,
        crashed_bots,
        open_tasks,
        blocked_tasks,
        existing_worktrees,
      };
    })
    .sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.team.localeCompare(b.team));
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
  const isReadonly = options.readonly === true || data.teamFile?.status === "closed";
  const teamStatusSuffix =
    data.teamFile === null || data.team_missing
      ? " (team missing)"
      : data.teamFile?.status === "closed"
        ? " (closed) [read-only]"
        : options.readonly
          ? " [read-only]"
          : "";
  const titlePrefix = options.hubMode ? "pi-bot hub" : "pi-bot dashboard";
  const alertCount =
    data.bots.filter((bot) => bot.status === "crashed").length +
    data.tasks.filter((task) => task.status === "blocked").length;
  const alertSuffix = alertCount > 0 ? ` · ⚠ ${alertCount} alerts` : "";
  const headerLines = [
    fit(
      `${titlePrefix} · team ${data.team || "(none)"}${teamStatusSuffix}${alertSuffix}${
        options.disconnected ? " · events: 3s poll fallback" : ""
      }`,
    ),
  ];
  if (options.hubMode && Array.isArray(data.teams)) {
    const strip = data.teams.length > 0
      ? data.teams
          .map((t, idx) => {
            const mark = t.team === data.team ? "*" : "";
            const warn = t.crashed_bots + t.blocked_tasks > 0 ? ` ⚠${t.crashed_bots + t.blocked_tasks}` : "";
            const wt = t.existing_worktrees > 0 ? ` wt=${t.existing_worktrees}` : "";
            return `[${idx + 1}${mark} ${t.team}(${t.status} ${t.active_bots}/${t.total_bots}b${warn}${wt})]`;
          })
          .join(" ")
      : "(no teams)";
    headerLines.push(fit(`Teams: ${strip}`));
  }
  headerLines.push(fit("═".repeat(Math.min(width, 80))));
  const footerLine = fit(
    options.hubMode
      ? "Keys: [/] or 1-9 team · ↑/↓ select · Tab pane · f focus · l logs · d diff · D doctor · k stop · R restart · x retry · t task · m message · r refresh · q quit"
      : isReadonly
        ? "Keys: ↑/↓ select · Tab pane · l logs · d diff · D doctor · t task · m message · r refresh · q quit (read-only)"
        : "Keys: ↑/↓ select · Tab pane · f focus · l logs · d diff · D doctor · k stop · R restart · x retry · t task · m message · r refresh · q quit",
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
    : options.confirmRestart
      ? [
          fit(
            `Restart bot "${stripControlSequences(options.confirmRestart)}"? Press y to confirm, n or Esc to cancel.`,
          ),
        ]
      : options.confirmRetry
        ? [
            fit(
              `Retry task "${stripControlSequences(options.confirmRetry.taskId)}" on team "${stripControlSequences(options.confirmRetry.team)}"? Press y to confirm, n or Esc to cancel.`,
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
  hubMode: boolean;
  readonlyMode: boolean;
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
  private confirmedBot?: BotConfirmation;
  confirmStop: string | null;
  confirmRestart: string | null;
  confirmRetry: RetryConfirmation | null;
  notice: string;
  running: boolean;
  pollingFallback: boolean;
  pollCount: number;
  lastFrame: string;
  private viewGeneration: number;
  private teamGeneration: number;
  private refreshSeq: number;
  private lastCommittedRefreshSeq: number;
  private alertCountsByTeam: Map<string, number>;
  private streamHandle: { stop: () => void; done: Promise<void> } | null;
  private streamController: AbortController | null;
  private pollingTimer: ReturnType<typeof setInterval> | null;
  private inputListener: ((chunk: any) => void) | null;
  private resizeListener: (() => void) | null;
  private sigtermListener: (() => void) | null;
  private sigintListener: (() => void) | null;
  private stopping: boolean;

  constructor(options: DashboardAppOptions) {
    this.hubMode = options.all === true;
    this.readonlyMode = options.readonly === true;
    this.store = options.store ?? createBotStore({ root: options.root, now: options.now });
    const initialTeams = this.hubMode ? readAllTeamsSummary(this.store) : undefined;
    this.team = options.team || initialTeams?.[0]?.team || "";
    const env = process.env;
    this.hc = options.hc ?? createHcClient({ env });
    this.herdrApp = options.herdrApp ?? createHerdrAppClient();
    if (options.manager) {
      this.manager = options.manager;
    } else {
      const identity = {
        kind: "coordinator" as const,
        team: this.team,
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
    this.data = this.team
      ? { ...readDashboardData(this.store, this.team), ...(initialTeams ? { teams: initialTeams } : {}) }
      : { team: "", teamFile: null, bots: [], tasks: [], events: [], messages: [], team_missing: true, ...(initialTeams ? { teams: initialTeams } : {}) };
    this.paneIndex = 0;
    this.selected = { bots: 0, tasks: 0, events: 0 };
    this.modal = null;
    this.confirmStop = null;
    this.confirmRestart = null;
    this.confirmRetry = null;
    this.notice = "";
    this.running = false;
    this.pollingFallback = false;
    this.pollCount = 0;
    this.lastFrame = "";
    this.viewGeneration = 0;
    this.teamGeneration = 0;
    this.refreshSeq = 0;
    this.lastCommittedRefreshSeq = 0;
    this.alertCountsByTeam = new Map();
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
    let teams: TeamHubSummary[] | undefined;
    if (this.hubMode) {
      try {
        teams = readAllTeamsSummary(this.store);
        if (!this.team || !teams.some((t) => t.team === this.team)) {
          this.team = teams[0]?.team ?? "";
          this.viewGeneration++;
          this.teamGeneration++;
          this.lastCommittedRefreshSeq = 0;
          this.confirmStop = this.confirmRestart = this.confirmRetry = this.modal = null;
          this.selected = { bots: 0, tasks: 0, events: 0 };
        }
      } catch (err) {
        this.notice = `Refresh error: ${err instanceof Error ? err.message : String(err)}`;
        this.clampSelection();
        if (writeFrame && this.running) this.writeFrame();
        return;
      }
    }
    const reqTeam = this.team;
    const reqTeamGen = this.teamGeneration;
    const reqSeq = ++this.refreshSeq;
    try {
      const next: DashboardData = reqTeam
        ? readDashboardData(this.store, reqTeam)
        : { team: "", teamFile: null, bots: [], tasks: [], events: [], messages: [], team_missing: true };
      if (teams) next.teams = teams;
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
      if (
        reqTeamGen !== this.teamGeneration ||
        this.team !== reqTeam ||
        reqSeq <= this.lastCommittedRefreshSeq
      ) {
        return;
      }
      this.lastCommittedRefreshSeq = reqSeq;
      next.bot_hc_status = statuses;
      this.data = next;
      if (reqTeam && next.teamFile) {
        const alertCount =
          next.bots.filter((bot) => bot.status === "crashed").length +
          next.tasks.filter((task) => task.status === "blocked").length;
        const prevAlertCount = this.alertCountsByTeam.get(reqTeam);
        this.alertCountsByTeam.set(reqTeam, alertCount);
        if (prevAlertCount !== undefined && alertCount > prevAlertCount && this.running && writeFrame) {
          this.output?.write?.("\x07");
        }
      }
    } catch (err) {
      if (
        reqTeamGen !== this.teamGeneration ||
        this.team !== reqTeam ||
        reqSeq <= this.lastCommittedRefreshSeq
      ) {
        return;
      }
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
      confirmRestart: this.confirmRestart,
      confirmRetry: this.confirmRetry,
      readonly: this.readonlyMode,
      hubMode: this.hubMode,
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
    this.viewGeneration++;
    this.teamGeneration++;
    this.confirmStop = null;
    this.confirmRestart = null;
    this.confirmRetry = null;
    this.modal = null;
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

  private isCurrentTeamWritable(): boolean {
    return (
      !this.readonlyMode &&
      this.data.team === this.team &&
      this.data.teamFile?.status === "active" &&
      this.manager.identity?.kind !== "worker"
    );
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
    if (this.confirmRestart) {
      if (key === "y" || key === "Y") {
        const name = this.confirmRestart;
        this.confirmRestart = null;
        await this.restartBotConfirmed(name);
        this.writeFrame();
        return;
      }
      if (key === "n" || key === "N" || key === "escape") {
        this.confirmRestart = null;
        this.notice = "Restart cancelled";
        this.writeFrame();
        return;
      }
      return;
    }
    if (this.confirmRetry) {
      if (key === "y" || key === "Y") {
        const pending = this.confirmRetry;
        this.confirmRetry = null;
        await this.retryTaskConfirmed(pending);
        this.writeFrame();
        return;
      }
      if (key === "n" || key === "N" || key === "escape") {
        this.confirmRetry = null;
        this.notice = "Retry cancelled";
        this.writeFrame();
        return;
      }
      return;
    }
    if (this.modal) {
      if (key === "escape") {
        this.viewGeneration++;
        this.modal = null;
        this.writeFrame();
      }
      return;
    }

    if (this.hubMode && this.data.teams && this.data.teams.length > 0) {
      if (key === "[" || key === "]") {
        const currentIndex = Math.max(0, this.data.teams.findIndex((t) => t.team === this.team));
        const delta = key === "]" ? 1 : -1;
        const nextIndex = (currentIndex + delta + this.data.teams.length) % this.data.teams.length;
        this.team = this.data.teams[nextIndex].team;
        this.viewGeneration++;
        this.teamGeneration++;
        this.lastCommittedRefreshSeq = 0;
        this.confirmStop = null;
        this.confirmRestart = null;
        this.confirmRetry = null;
        this.modal = null;
        this.selected = { bots: 0, tasks: 0, events: 0 };
        this.notice = `Switched to team ${this.team}`;
        await this.refresh(false);
        this.writeFrame();
        return;
      }
      if (/^[1-9]$/.test(key)) {
        const idx = Number(key) - 1;
        if (idx < this.data.teams.length) {
          this.team = this.data.teams[idx].team;
          this.viewGeneration++;
          this.teamGeneration++;
          this.lastCommittedRefreshSeq = 0;
          this.confirmStop = null;
          this.confirmRestart = null;
          this.confirmRetry = null;
          this.modal = null;
          this.selected = { bots: 0, tasks: 0, events: 0 };
          this.notice = `Switched to team ${this.team}`;
          await this.refresh(false);
          this.writeFrame();
          return;
        }
      }
    }

    const isReadonlyTeam = !this.isCurrentTeamWritable();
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
    if (key === "l") {
      const bot = this.data.bots[this.selected.bots];
      if (!bot?.terminal_id) {
        this.notice = "No bot terminal selected";
        this.writeFrame();
        return;
      }
      const reqTeam = this.team;
      const reqGen = ++this.viewGeneration;
      try {
        const read = await this.hc.read(bot.terminal_id, { lines: 40 });
        if (!this.running || this.team !== reqTeam || this.viewGeneration !== reqGen) return;
        const safeText = redactMultiline(String(read.output ?? ""), 40, 240);
        const safeLines = safeText ? safeText.split("\n") : ["(no screen output)"];
        this.modal = {
          type: "logs",
          id: bot.name,
          title: `Logs ${bot.name} (${bot.terminal_id})`,
          lines: safeLines,
        };
      } catch (err) {
        if (!this.running || this.team !== reqTeam || this.viewGeneration !== reqGen) return;
        this.notice = `Read logs failed: ${redact(err instanceof Error ? err.message : String(err), 160)}`;
      }
      this.writeFrame();
      return;
    }
    if (key === "d") {
      const bot = this.data.bots[this.selected.bots];
      if (!bot) {
        this.notice = "No bot selected";
        this.writeFrame();
        return;
      }
      const reqTeam = this.team;
      const reqGen = ++this.viewGeneration;
      const targetPath = bot.worktree_path ?? bot.cwd;
      const lines: string[] = [
        `bot: ${bot.name} [${bot.status}] isolation=${bot.isolation}`,
        `path: ${redact(targetPath, 200)}`,
        `recorded_base_head: ${bot.base_head ?? "-"}`,
      ];
      if (!fs.existsSync(targetPath)) {
        lines.push(`state: ${bot.worktree_path ? "missing_worktree" : "missing_path"}`);
      } else if (!resolveWorktreeRoot(targetPath)) {
        lines.push("state: non_git");
      } else {
        try {
          const info = await inspectWorktree(targetPath, bot.base_head ?? undefined);
          if (!this.running || this.team !== reqTeam || this.viewGeneration !== reqGen) return;
          const headMoved = Boolean(bot.base_head && info.head !== bot.base_head);
          lines.push(
            `head: ${info.head}${headMoved ? " (moved)" : ""}`,
            `dirty: ${info.dirty} · clean: ${info.clean} · in_progress: ${info.in_progress} · locked: ${info.locked}`,
          );
          if (info.untracked_files.length > 0) {
            lines.push(`untracked (${info.untracked_files.length}): ${info.untracked_files.map((f) => redact(f, 120)).join(", ")}`);
          }
          const stat = redactMultiline(info.diff_stat, 60, 220);
          lines.push(stat ? `diff --stat:\n${stat}` : "diff --stat: (none)");
        } catch (err) {
          if (!this.running || this.team !== reqTeam || this.viewGeneration !== reqGen) return;
          lines.push(`inspect_error: ${redact(err instanceof Error ? err.message : String(err), 200)}`);
        }
      }
      if (!this.running || this.team !== reqTeam || this.viewGeneration !== reqGen) return;
      this.modal = {
        type: "diff",
        id: bot.name,
        title: `Diff ${bot.name} (${reqTeam})`,
        lines,
      };
      this.writeFrame();
      return;
    }
    if (key === "D") {
      if (!this.team) {
        this.notice = "No team selected";
        this.writeFrame();
        return;
      }
      const reqTeam = this.team;
      const reqGen = ++this.viewGeneration;
      try {
        const diag = await this.manager.diagnoseTeam({ team: reqTeam });
        if (!this.running || this.team !== reqTeam || this.viewGeneration !== reqGen) return;
        const lines: string[] = [
          `team: ${diag.team} [${diag.status}] · healthy=${diag.healthy} · hc=${diag.hc_status} · gui=${diag.gui_status}`,
          `issues: ${diag.issues.length}`,
          ...diag.issues.map(
            (issue) => `[${issue.severity}] ${issue.code}: ${stripControlSequences(redact(issue.message, 180))} -> ${stripControlSequences(issue.fix)}`,
          ),
        ];
        this.modal = {
          type: "doctor",
          id: diag.team,
          title: `Doctor ${diag.team}`,
          lines,
        };
      } catch (err) {
        if (!this.running || this.team !== reqTeam || this.viewGeneration !== reqGen) return;
        this.notice = `Doctor failed: ${redact(err instanceof Error ? err.message : String(err), 160)}`;
      }
      this.writeFrame();
      return;
    }
    if (key === "x") {
      if (isReadonlyTeam) {
        this.notice = "Read-only view: cannot retry tasks on this team";
        this.writeFrame();
        return;
      }
      const task = this.data.tasks[this.selected.tasks];
      if (!task) {
        this.notice = "No task selected";
        this.writeFrame();
        return;
      }
      const owner = task.assignee ? this.data.bots.find((b) => b.name === task.assignee) : undefined;
      const isOrphaned = task.status === "in_progress" && (!owner || owner.status !== "live");
      if (task.status !== "blocked" && task.status !== "cancelled" && !isOrphaned) {
        this.notice = `Task ${task.id} (${task.status}) is not retryable`;
        this.writeFrame();
        return;
      }
      this.confirmRetry = {
        team: this.team,
        teamEpoch: this.data.teamFile?.team_epoch ?? 1,
        taskId: task.id,
        dispatchVersion: task.dispatch_version ?? 0,
      };
      this.writeFrame();
      return;
    }
    if (key === "k" || key === "R") {
      if (isReadonlyTeam) {
        this.notice = "Read-only view: cannot stop or restart bots";
        this.writeFrame();
        return;
      }
      const bot = this.data.bots[this.selected.bots];
      if (bot) {
        this.confirmedBot = {
          team: this.team, epoch: this.data.teamFile?.team_epoch ?? 1,
          instance: bot.instance_id ?? null, terminal: bot.terminal_id ?? null,
        };
        if (key === "k") this.confirmStop = bot.name;
        else this.confirmRestart = bot.name;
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

  private stillConfirmed(name: string): boolean {
    const expected = this.confirmedBot;
    const file = this.store.readTeam(this.team);
    const bot = file?.bots[name];
    if (this.isCurrentTeamWritable() && expected?.team === this.team && file?.status === "active" &&
        (file.team_epoch ?? 1) === expected.epoch && bot &&
        (bot.instance_id ?? null) === expected.instance && (bot.terminal_id ?? null) === expected.terminal) return true;
    this.notice = "Cancelled: team, permission or bot instance changed";
    return false;
  }

  private async stopBotConfirmed(name: string): Promise<void> {
    try {
      if (!this.stillConfirmed(name)) return;
      const result = await this.manager.stopBot({
        action: "stop",
        team: this.team,
        name,
      }, this.confirmedBot);
      const retained = result.retained_worktrees ?? [];
      this.notice =
        retained.length > 0
          ? `Stopped ${name}; retained ${retained.length} worktree(s)`
          : `Stopped ${name}`;
    } catch (err) {
      if (isPiBotError(err)) {
        this.notice = `${err.code}: ${err.message}`;
      } else {
        this.notice = err instanceof Error ? err.message : String(err);
      }
    }
    await this.refresh(false);
  }
  private async restartBotConfirmed(name: string): Promise<void> {
    try {
      if (!this.stillConfirmed(name)) return;
      const result = await this.manager.restartBot(name, { team: this.team, expected: this.confirmedBot });
      this.notice = result.resumed_task_id
        ? `Restarted ${name} (resumed ${result.resumed_task_id})`
        : `Restarted ${name}`;
    } catch (err) {
      if (isPiBotError(err)) {
        this.notice = `${err.code}: ${err.message}`;
      } else {
        this.notice = err instanceof Error ? err.message : String(err);
      }
    }
    await this.refresh(false);
  }
  private async retryTaskConfirmed(pending: RetryConfirmation): Promise<void> {
    if (
      this.team !== pending.team ||
      !this.isCurrentTeamWritable() ||
      (this.data.teamFile?.team_epoch ?? 1) !== pending.teamEpoch
    ) {
      this.notice = "Retry cancelled: team or permission state changed";
      return;
    }
    try {
      const result = await this.manager.retryTask(pending.taskId, {
        team: pending.team,
        expectedEpoch: pending.teamEpoch,
        expectedDispatchVersion: pending.dispatchVersion,
      });
      this.notice = !result.ok
        ? result.delivery === "superseded"
          ? `Retry superseded by a newer update/dispatch for ${pending.taskId}`
          : `Retry delivery failed (${result.delivery ?? "unknown"}); task ${pending.taskId} kept blocked`
        : result.dispatched
          ? `Retried ${pending.taskId} (${result.delivery ?? "dispatched"})`
          : `Retried ${pending.taskId} (pending deps)`;
    } catch (err) {
      if (isPiBotError(err)) {
        this.notice = `${err.code}: ${redact(err.message, 160)}`;
      } else {
        this.notice = redact(err instanceof Error ? err.message : String(err), 160);
      }
    }
    await this.refresh(false);
  }
}

export async function runDashboardCli(argv: string[] = process.argv.slice(2)): Promise<DashboardApp> {
  const { team, all, readonly, root } = parseDashboardArgs(argv);
  const app = new DashboardApp({ team, all, readonly, root });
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
