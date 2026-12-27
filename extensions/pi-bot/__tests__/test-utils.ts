import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import type {
  CliRunOptions,
  CliRunResult,
  CliRunner,
  StreamProcess,
  StreamRunOptions,
  StreamRunner,
} from "../hc-client.ts";

export interface CliMockCall {
  command: string;
  args: string[];
  options?: CliRunOptions;
}

export type CliMockHandler = (
  call: CliMockCall,
  index: number,
) => CliRunResult | Promise<CliRunResult>;

export interface MockCliRunner extends CliRunner {
  calls: CliMockCall[];
  queue: CliRunResult[];
  push: (...responses: CliRunResult[]) => void;
  setHandler: (handler: CliMockHandler | undefined) => void;
}

export function createMockCliRunner(
  handlerOrResponses?: CliMockHandler | CliRunResult[],
): MockCliRunner {
  const calls: CliMockCall[] = [];
  const queue: CliRunResult[] = [];
  let handler: CliMockHandler | undefined;
  if (typeof handlerOrResponses === "function") handler = handlerOrResponses;
  else if (Array.isArray(handlerOrResponses)) queue.push(...handlerOrResponses);

  const runner = (async (command: string, args: string[], options?: CliRunOptions) => {
    const call: CliMockCall = { command, args: [...args], options };
    const index = calls.length;
    calls.push(call);
    if (queue.length > 0) return queue.shift() as CliRunResult;
    if (handler) return handler(call, index);
    return { exitCode: 0, stdout: "{}", stderr: "" };
  }) as MockCliRunner;

  runner.calls = calls;
  runner.queue = queue;
  runner.push = (...responses: CliRunResult[]) => {
    queue.push(...responses);
  };
  runner.setHandler = (next: CliMockHandler | undefined) => {
    handler = next;
  };
  return runner;
}

export class MockStreamProcess extends EventEmitter implements StreamProcess {
  stdout: PassThrough;
  stderr: PassThrough;
  killed = false;
  killedWith: NodeJS.Signals | number | undefined;
  closed = false;
  spawnArgs: string[] = [];
  spawnCommand = "";

  constructor() {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    if (!this.killed) {
      this.killed = true;
      this.killedWith = signal;
      // Real child processes emit close after kill; do it asynchronously.
      queueMicrotask(() => {
        if (!this.closed) {
          this.closed = true;
          this.emit("close", null, typeof signal === "string" ? signal : "SIGTERM");
        }
      });
    }
    return true;
  }

  writeStdout(chunk: string | Buffer): void {
    this.stdout.write(chunk);
  }

  writeStderr(chunk: string | Buffer): void {
    this.stderr.write(chunk);
  }

  emitEvent(event: Record<string, unknown>): void {
    this.writeStdout(`${JSON.stringify(event)}\n`);
  }

  endStdout(): void {
    this.stdout.end();
  }

  finish(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.closed) return;
    this.closed = true;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }
}

export interface StreamMockCall {
  command: string;
  args: string[];
  options?: StreamRunOptions;
  process: MockStreamProcess;
}

export type StreamMockHandler = (call: StreamMockCall, index: number) => MockStreamProcess | void;

export interface MockStreamRunner extends StreamRunner {
  calls: CliMockCall[];
  processes: MockStreamProcess[];
  setHandler: (handler: StreamMockHandler | undefined) => void;
}

export function createMockStreamRunner(handler?: StreamMockHandler): MockStreamRunner {
  const calls: CliMockCall[] = [];
  const processes: MockStreamProcess[] = [];
  let currentHandler = handler;

  const runner = ((
    command: string,
    args: string[],
    options?: StreamRunOptions,
  ): StreamProcess => {
    const proc = new MockStreamProcess();
    proc.spawnCommand = command;
    proc.spawnArgs = [...args];
    const call: CliMockCall = { command, args: [...args], options };
    calls.push(call);
    processes.push(proc);
    if (currentHandler) {
      const replacement = currentHandler(
        { command, args: [...args], options, process: proc },
        calls.length - 1,
      );
      if (replacement) return replacement;
    }
    return proc;
  }) as MockStreamRunner;

  runner.calls = calls;
  runner.processes = processes;
  runner.setHandler = (next: StreamMockHandler | undefined) => {
    currentHandler = next;
  };
  return runner;
}

export function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(5);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export interface CleanupCapable {
  after: (fn: () => void | Promise<void>) => void;
}

/**
 * Creates an isolated temporary PI_BOT_ROOT and restores the previous env var
 * during test cleanup. Pure Node: no Pi extension runtime or jiti is loaded.
 */
export function setupTempBotRoot(t: CleanupCapable, prefix = "pi-bot-test-"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const previous = process.env.PI_BOT_ROOT;
  process.env.PI_BOT_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_BOT_ROOT;
    else process.env.PI_BOT_ROOT = previous;
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  });
  return root;
}

export const createTempBotRoot = setupTempBotRoot;

let lazyJitiPromise: Promise<any> | undefined;

async function getLazyJiti(): Promise<any> {
  if (!lazyJitiPromise) {
    lazyJitiPromise = (async () => {
      const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
      const piRoot = path.join(appData, "npm/node_modules/@earendil-works/pi-coding-agent");
      const { createJiti } = await import(
        pathToFileURL(path.join(piRoot, "node_modules/jiti/lib/jiti.mjs")).href
      );
      return createJiti(import.meta.url, {
        alias: {
          "@earendil-works/pi-coding-agent": path.join(piRoot, "dist/index.js"),
          typebox: path.join(piRoot, "node_modules/typebox/build/index.mjs"),
        },
      });
    })();
  }
  return lazyJitiPromise;
}

/**
 * Lazily loads a Pi extension module through the globally installed Pi package
 * only when a test calls this helper. Pure-Node Phase 1A tests never trigger
 * the jiti import.
 */
export async function loadExtensionModule(relativePath: string): Promise<any> {
  const jiti = await getLazyJiti();
  return jiti.import(pathToFileURL(path.resolve(import.meta.dirname, relativePath)).href);
}
