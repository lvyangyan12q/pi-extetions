import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { clipUtf8Head, clipUtf8Tail } from "../_shared/core/utf8.ts";

const LOG_LIMIT = 8 * 1024 * 1024;
const MAX_RUNNING = 5;
const MAX_HISTORY = 20;
const isWindows = process.platform === "win32";
const CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g;

type State = "running" | "completed" | "failed" | "cancelled" | "timed_out";
type Launch = {
  shell: string;
  shellKind?: "bash" | "powershell";
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
  interactive?: boolean;
  stdinCommand?: string;
};

type Task = {
  id: string;
  shellKind?: "bash" | "powershell";
  child: ChildProcessWithoutNullStreams;
  started: number;
  exited?: number;
  ended?: number;
  state: State;
  stopping?: "cancelled" | "timed_out";
  stopPromise?: Promise<void>;
  code: number | null;
  log: string;
  bytes: number;
  tail: Buffer;
  error?: string;
  waiters: Set<() => void>;
  fd?: number;
  logWriteFailed: boolean;
  notify: boolean;
  activeWaits: number;
  registered: boolean;
  deadline?: NodeJS.Timeout;
  drain?: NodeJS.Timeout;
};


interface WinProcessEntry {
  pid: number;
  parent: number;
  born: string; // FILETIME as decimal text (too large for a JS number).
}

export function windowsDescendants(entries: WinProcessEntry[], root: number, started: number, exited: number) {
  // Called only after the original root exited. A live namesake is an unrelated process.
  if (entries.some(entry => entry.pid === root)) return [];
  const children = new Map<number, WinProcessEntry[]>();
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry.pid) || entry.pid <= 0 || entry.pid === process.pid || !/^\d+$/.test(entry.born)) continue;
    const group = children.get(entry.parent) ?? [];
    group.push(entry);
    children.set(entry.parent, group);
  }
  const selected: WinProcessEntry[] = [];
  const visited = new Set([root]);
  const queue = [{ pid: root, born: (BigInt(started) + 11644473600000n) * 10000n }];
  const end = (BigInt(exited + 1) + 11644473600000n) * 10000n;
  for (const parent of queue) {
    for (const entry of children.get(parent.pid) ?? []) {
      const born = BigInt(entry.born);
      if (visited.has(entry.pid) || born < parent.born || (parent.pid === root && born >= end)) continue;
      visited.add(entry.pid);
      selected.push(entry);
      queue.push({ pid: entry.pid, born });
    }
  }
  return selected;
}

function windowsQuery(script: string, input = ""): Promise<string> {
  const exe = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve, reject) => {
    const helper = execFile(exe, ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 6000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => err ? reject(err) : resolve(stdout));
    helper.stdin?.on("error", () => {}).end(input);
  });
}

async function sweepWindowsOrphans(task: Task) {
  if (!task.child.pid || task.exited === undefined) return;
  const snapshot = await windowsQuery(`
    $ErrorActionPreference = "Stop"
    Get-CimInstance Win32_Process | Select-Object @{n='pid';e={$_.ProcessId}},@{n='parent';e={$_.ParentProcessId}},
      @{n='born';e={if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc().ToString() }}} | ConvertTo-Json -Compress
  `);
  const targets = windowsDescendants(JSON.parse(snapshot), task.child.pid, task.started, task.exited);
  if (!targets.length) return;
  // Open the handle before comparing creation times and retain it through Kill. CIM has microsecond precision.
  await windowsQuery(`
    $ErrorActionPreference = "Stop"
    foreach ($entry in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) {
      try { $p = [Diagnostics.Process]::GetProcessById($entry.pid) } catch [ArgumentException] { continue }
      try {
        $null = $p.Handle
        $time = $p.StartTime.ToFileTimeUtc()
        if (($time - ($time % 10)) -eq [long]$entry.born) { $p.Kill() }
      } catch [InvalidOperationException] { continue }
      finally { $p.Dispose() }
    }
  `, JSON.stringify(targets));
}

async function terminateTree(task: Task): Promise<void> {
  const child = task.child;
  const pid = child.pid!;
  if (isWindows) {
    // ChildProcess.kill uses the original process handle, never a fresh lookup of a stale PID.
    if (child.exitCode === null && child.signalCode === null) {
      if (!child.kill("SIGKILL")) throw new Error("Unable to terminate shell");
      await new Promise<void>(resolve => child.once("exit", () => resolve()));
    }
    await sweepWindowsOrphans(task);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
    return;
  } catch {
    try {
      if (process.platform === "darwin") {
        try {
          process.kill(pid, "SIGSTOP");
        } catch {
          // Fall through to SIGKILL on the single PID.
        }
      }
      process.kill(pid, "SIGKILL");
      return;
    } catch (err) {
      throw err;
    }
  }
}

function closeTaskFd(task: Task) {
  if (task.fd === undefined) return;
  try {
    closeSync(task.fd);
  } catch {
    // The descriptor may already be closed by a concurrent cleanup.
  }
  task.fd = undefined;
}

function cleanupTaskDir(task: Task) {
  try {
    rmSync(dirname(task.log), { recursive: true, force: true });
  } catch {
    // Best-effort cleanup; a process may still hold a file on Windows.
  }
}

function destroyChild(child: ChildProcessWithoutNullStreams) {
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    try {
      stream?.destroy();
    } catch {
      // Stream may already be destroyed.
    }
  }
}

function wakeWaiters(task: Task) {
  for (const wake of task.waiters) wake();
}

function summary(task: Task) {
  const stream = task.child.stdin;
  return {
    task_id: task.id,
    ...(task.shellKind ? { shell: task.shellKind } : {}),
    pid: task.child.pid ?? 0,
    status: task.state,
    exit_code: task.code,
    wall_time_seconds: Math.round(((task.ended ?? Date.now()) - task.started) / 100) / 10,
    stdin_open: task.state === "running" && !task.stopping && stream.writable && !stream.writableEnded && !stream.destroyed,
    ...(task.error ? { error: clipUtf8Head(task.error, 500).text } : {}),
  };
}

function snapshot(task: Task, lines = 80) {
  let start = 0;
  while (start < task.tail.length && (task.tail[start] & 0xc0) === 0x80) start++;
  const raw = task.tail.subarray(start);
  const text = stripVTControlCharacters(raw.toString("utf8"))
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(CONTROL_RE, "");
  const split = text.split("\n");
  const requested = Math.max(1, lines ?? 80);
  const keep = requested + (text.endsWith("\n") ? 1 : 0);
  const lineCut = split.length > keep;
  const selected = (lineCut ? split.slice(-keep) : split).join("\n");
  const output = clipUtf8Tail(selected, 3000);
  return {
    ...summary(task),
    wake_armed: task.state === "running" && task.stopping !== "cancelled" && task.notify,
    output_bytes: task.bytes,
    output,
    truncated: task.bytes > raw.length || lineCut || selected !== output,
    log_path: task.log,
    log_truncated: task.bytes > LOG_LIMIT || task.logWriteFailed,
  };
}

export class ShellTasks {
  private readonly tasks = new Map<string, Task>();
  private pending = 0;
  private closed = false;
  private readonly changed?: (task: ReturnType<typeof summary>, notify: boolean) => void;

  constructor(changed?: ShellTasks["changed"]) {
    this.changed = changed;
  }

  private get(id: string) {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Unknown shell task ${id}. Use shell_task list.`);
    return task;
  }

  private evictOldestEnded() {
    const oldest = Array.from(this.tasks.values()).find((task) => task.ended !== undefined);
    if (!oldest) return;
    this.tasks.delete(oldest.id);
    cleanupTaskDir(oldest);
  }

  list() {
    return Array.from(this.tasks.values(), summary);
  }

  status(id: string, lines?: number) {
    return snapshot(this.get(id), lines);
  }

  armNotify(id: string) {
    const task = this.get(id);
    if (this.closed || task.state !== "running" || task.stopping === "cancelled") return false;
    task.notify = true;
    return true;
  }

  disarmNotify(id: string) {
    const task = this.tasks.get(id);
    if (!task) return;
    task.notify = false;
  }

  private publishExit(task: Task) {
    if (!this.closed && task.activeWaits === 0) {
      this.changed?.(summary(task), task.notify && task.state !== "cancelled");
    }
  }

  async start(options: Launch): Promise<string> {
    if (this.closed) throw new Error("Session closed");
    if (!Number.isFinite(options.timeout) || options.timeout <= 0 || options.timeout * 1000 > 2147483647) {
      throw new Error("Invalid shell timeout");
    }
    const running = this.list().filter((task) => task.status === "running");
    if (running.length + this.pending >= MAX_RUNNING) {
      throw new Error(`Background task limit reached: ${running.map((task) => task.task_id).join(", ")}`);
    }

    this.pending++;
    let task: Task | undefined;
    let logDir: string | undefined;
    let fd: number | undefined;
    try {
      const id = randomUUID().slice(0, 12);
      const log = join(mkdtempSync(join(tmpdir(), "pi-shell-")), "output.log");
      logDir = dirname(log);
      let child: ChildProcessWithoutNullStreams;
      const started = Date.now();
      try {
        fd = openSync(log, "wx", 0o600);
        child = spawn(options.shell, options.args, {
          cwd: options.cwd,
          env: options.env,
          windowsHide: true,
          detached: !isWindows,
          stdio: "pipe",
        });
      } catch (err) {
        if (fd !== undefined) closeSync(fd);
        fd = undefined;
        try {
          if (logDir) rmSync(logDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of the temporary log directory.
        }
        throw err;
      }

      task = {
        id,
        shellKind: options.shellKind,
        child,
        state: "running",
        started,
        code: null,
        bytes: 0,
        tail: Buffer.alloc(0),
        log,
        waiters: new Set(),
        fd,
        logWriteFailed: false,
        notify: false,
        activeWaits: 0,
        registered: false,
      };
      fd = undefined; // Ownership moved to the task.

      const collect = (chunk: Buffer) => {
        const current = task!;
        const remaining = LOG_LIMIT - current.bytes;
        current.bytes += chunk.length;
        current.tail = Buffer.concat([current.tail, chunk]).subarray(-8192);
        if (remaining > 0 && current.fd !== undefined) {
          try {
            const written = writeSync(current.fd, chunk.subarray(0, remaining));
            if (written < Math.min(chunk.length, remaining)) {
              current.logWriteFailed = true;
              current.error = current.error ?? "Log write was incomplete";
              closeTaskFd(current);
            }
          } catch (err) {
            current.logWriteFailed = true;
            current.error = `Log write failed: ${String(err)}`;
            closeTaskFd(current);
          }
        }
        if (current.bytes >= LOG_LIMIT || remaining <= 0) closeTaskFd(current);
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.stdin.on("error", () => {}); // An early exit can close stdin before a pending write completes.

      let spawnSettled = false;
      let resolveSpawn!: () => void;
      let rejectSpawn!: (err: Error) => void;
      const spawnPromise = new Promise<void>((resolve, reject) => {
        resolveSpawn = resolve;
        rejectSpawn = reject;
      });
      const currentTask = task;
      let registered = false;

      child.once("error", (err) => {
        if (!spawnSettled) {
          spawnSettled = true;
          rejectSpawn(err);
        } else if (currentTask.state === "running") {
          currentTask.error = `Process error: ${err.message}`;
        }
      });
      child.once("exit", () => {
        currentTask.exited = Date.now();
        if (!registered) return;
        clearTimeout(currentTask.deadline);
        currentTask.deadline = undefined;
        // Descendants may hold the pipes after the shell PID is gone; on Windows sweep orphaned descendants before cutting pipes.
        currentTask.drain = setTimeout(() => {
          if (currentTask.state !== "running") return;
          currentTask.error = currentTask.error ?? (isWindows
            ? "Shell exited with open pipes; sweeping orphaned descendants"
            : "Shell exited with open pipes; descendant cleanup cannot be confirmed");
          void (async () => {
            if (isWindows && !currentTask.stopping) await sweepWindowsOrphans(currentTask).catch(() => {
              currentTask.error = "Shell exited with open pipes; descendant cleanup cannot be confirmed";
            });
            if (currentTask.state !== "running") return;
            destroyChild(child);
          })();
        }, 1000);
        currentTask.drain.unref?.();
      });
      child.once("close", (code, signal) => {
        if (!registered) return;
        clearTimeout(currentTask.deadline);
        clearTimeout(currentTask.drain);
        currentTask.deadline = undefined;
        currentTask.drain = undefined;
        closeTaskFd(currentTask);
        currentTask.ended = Date.now();
        currentTask.code = currentTask.stopping ? null : code;
        currentTask.state = currentTask.stopping ?? (code === 0 ? "completed" : "failed");
        if (signal && !currentTask.stopping) currentTask.error = currentTask.error ?? `Terminated by ${signal}`;
        wakeWaiters(currentTask);
        this.publishExit(currentTask);
      });
      child.once("spawn", () => {
        if (!this.closed) {
          if (this.tasks.size >= MAX_HISTORY) this.evictOldestEnded();
          registered = true;
          currentTask.registered = true;
          this.tasks.set(currentTask.id, currentTask);
          currentTask.deadline = setTimeout(() => {
            void this.stop(currentTask, "timed_out");
          }, options.timeout * 1000);
          currentTask.deadline.unref?.();
        }
        spawnSettled = true;
        resolveSpawn();
      });

      await spawnPromise;

      if (!registered) {
        // Session shutdown raced with spawn: clean up without publishing the task.
        await this.stop(currentTask, "cancelled").catch(() => undefined);
        closeTaskFd(currentTask);
        destroyChild(child);
        cleanupTaskDir(currentTask);
        throw new Error("Session closed");
      }
      if (!options.interactive) child.stdin.end(options.stdinCommand);
      if (!this.closed) this.changed?.(summary(currentTask), false);
      return id;
    } catch (err) {
      if (task) {
        if (task.registered) this.tasks.delete(task.id);
        clearTimeout(task.deadline);
        clearTimeout(task.drain);
        await this.stop(task, "cancelled").catch(() => undefined);
        closeTaskFd(task);
        destroyChild(task.child);
        cleanupTaskDir(task);
        if (task.ended === undefined) task.ended = Date.now();
      } else {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            // Best-effort descriptor cleanup.
          }
        }
        if (logDir) {
          try {
            rmSync(logDir, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup.
          }
        }
      }
      throw err;
    } finally {
      this.pending--;
    }
  }

  async input(
    id: string,
    data: string,
    eof: boolean,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ) {
    const task = this.get(id);
    const stream = task.child.stdin;
    if (task.state !== "running" || task.stopping || !stream.writable || stream.writableEnded || stream.destroyed) {
      throw new Error("Task stdin is closed. Start with interactive: true.");
    }
    const signal = options?.signal;
    signal?.throwIfAborted();
    const requestedTimeout = options?.timeoutMs;
    const timeoutMs =
      typeof requestedTimeout === "number" &&
      Number.isFinite(requestedTimeout) &&
      requestedTimeout > 0 &&
      requestedTimeout <= 2147483647
        ? requestedTimeout
        : 5000;
    if (data) {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (done: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          done();
        };
        const timer = setTimeout(() => {
          finish(() => reject(new Error(`stdin write timed out after ${timeoutMs}ms`)));
        }, timeoutMs);
        timer.unref?.();
        const onAbort = () => {
          finish(() => {
            const error = new Error("stdin write aborted");
            error.name = "AbortError";
            reject(error);
          });
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          stream.write(data, (err) => {
            if (err) finish(() => reject(err));
            else finish(resolve);
          });
        } catch (err) {
          finish(() => reject(err));
        }
      });
    }
    if (eof) stream.end();
    return snapshot(task);
  }

  async wait(id: string, ms: number, signal?: AbortSignal) {
    const task = this.get(id);
    signal?.throwIfAborted();
    if (task.state !== "running" || ms <= 0) return snapshot(task);

    // Close wakes all pending consumers. Only the last one publishes the exit,
    // and an aborted wait must not consume a notification.
    task.activeWaits++;
    try {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          task.waiters.delete(wake);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        const timer = setTimeout(wake, ms);
        timer.unref?.();
        task.waiters.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
      });
      signal?.throwIfAborted();
      const result = snapshot(task);
      if (result.status !== "running") task.notify = false;
      return result;
    } finally {
      task.activeWaits--;
      if (task.ended !== undefined) this.publishExit(task);
    }
  }

  private async stop(task: Task, reason: "cancelled" | "timed_out"): Promise<void> {
    if (task.stopPromise) {
      if (task.state === "running" && reason === "cancelled") task.stopping = "cancelled";
      await task.stopPromise;
      return;
    }
    if (task.state !== "running" || !task.child.pid) return;
    const child = task.child;
    task.stopping = reason;
    const run = async () => {
      try {
        await terminateTree(task);
      } catch {
        if (task.state !== "running") return;
        if (isWindows) task.error = "Tree termination failed; descendant cleanup cannot be confirmed";
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        if (task.state !== "running") return;
        const exited = child.exitCode !== null || child.signalCode !== null;
        if (!exited) {
          task.error = task.error ?? "Tree termination failed; descendant cleanup cannot be confirmed";
          try {
            child.kill("SIGKILL");
          } catch {
            // Fallback is best-effort after a failed tree kill.
          }
        }
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        clearTimeout(task.drain);
        task.drain = undefined;
        destroyChild(child);
      }
    };
    task.stopPromise = run().catch((error) => {
      task.error = task.error ?? `Termination failed: ${String(error)}`;
    });
    await task.stopPromise;
  }

  async kill(id: string) {
    const task = this.get(id);
    await this.stop(task, "cancelled");
    return this.wait(id, 3500);
  }

  async shutdown() {
    this.closed = true;
    await Promise.allSettled(Array.from(this.tasks.keys(), (id) => this.kill(id)));
    for (const task of this.tasks.values()) {
      clearTimeout(task.deadline);
      clearTimeout(task.drain);
      closeTaskFd(task);
      destroyChild(task.child);
      wakeWaiters(task);
      cleanupTaskDir(task);
    }
    this.tasks.clear();
  }
}
