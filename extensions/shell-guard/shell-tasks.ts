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
  ProcessId?: number;
  ParentProcessId?: number;
  Ms?: number;
}

function taskkillPid(pid: number): Promise<void> {
  const exe = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
  return new Promise<void>((resolve, reject) => {
    execFile(exe, ["/F", "/T", "/PID", String(pid)], { windowsHide: true, timeout: 8000 },
      (err) => err ? reject(err) : resolve());
  });
}

/**
 * On Windows, ParentProcessId stays immutable even after the parent shell exits.
 * BFS from rootPid (guarded by CreationDate >= startedAt - 2s against PID reuse) finds
 * orphaned children and grandchildren that `taskkill /T /PID <exitedRoot>` can no longer reach.
 */
export function findWindowsOrphanDescendants(rootPid: number, startedAt: number): Promise<number[]> {
  if (!isWindows || !Number.isInteger(rootPid) || rootPid <= 0) return Promise.resolve([]);
  const psExe = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script =
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId," +
    "@{n='Ms';e={if($_.CreationDate){[int64]([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}else{0}}} | ConvertTo-Json -Compress";
  return new Promise<number[]>((resolve) => {
    execFile(psExe, ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 6000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) {
        resolve([]);
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as WinProcessEntry | WinProcessEntry[];
        const list = Array.isArray(parsed) ? parsed : [parsed];
        const minMs = startedAt - 2000;
        const byParent = new Map<number, number[]>();
        for (const item of list) {
          const pid = Number(item.ProcessId);
          const ppid = Number(item.ParentProcessId);
          const ms = Number(item.Ms ?? 0);
          if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
          if (!Number.isInteger(ppid) || ppid <= 0) continue;
          if (ms > 0 && ms < minMs) continue;
          let children = byParent.get(ppid);
          if (!children) {
            children = [];
            byParent.set(ppid, children);
          }
          children.push(pid);
        }
        const found: number[] = [];
        const visited = new Set<number>([rootPid]);
        const queue = [rootPid];
        while (queue.length > 0) {
          const current = queue.shift()!;
          for (const childPid of byParent.get(current) ?? []) {
            if (visited.has(childPid)) continue;
            visited.add(childPid);
            found.push(childPid);
            queue.push(childPid);
          }
        }
        resolve(found);
      } catch {
        resolve([]);
      }
    });
  });
}

async function sweepWindowsOrphans(rootPid: number, startedAt: number): Promise<number> {
  const orphans = await findWindowsOrphanDescendants(rootPid, startedAt);
  let killed = 0;
  for (const pid of orphans) {
    try {
      await taskkillPid(pid);
      killed++;
    } catch {
      // May already have been killed as a child of an earlier /T kill.
    }
  }
  return killed;
}

async function terminateTree(pid: number, startedAt = 0): Promise<void> {
  if (isWindows) {
    try {
      await taskkillPid(pid);
      return;
    } catch (err) {
      // If the root shell already exited, sweep any orphaned descendants that still reference rootPid.
      const swept = startedAt > 0 ? await sweepWindowsOrphans(pid, startedAt) : 0;
      if (swept > 0) return;
      throw err;
    }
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
        started: Date.now(),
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
            if (isWindows && child.pid) await sweepWindowsOrphans(child.pid, currentTask.started);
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
        await terminateTree(child.pid!, task.started);
      } catch {
        if (task.state !== "running") return;
        // A shell may have exited normally a moment before taskkill looked it up.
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
