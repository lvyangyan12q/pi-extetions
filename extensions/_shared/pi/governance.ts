import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DiagnosticBuffer, isProbe } from "../core/diagnostics.ts";
import { PollGuard } from "../core/poll-guard.ts";
import { RetryGuard } from "../core/retry-guard.ts";

type State = { polls: PollGuard; retries: RetryGuard; diagnostics: DiagnosticBuffer };
type Accessor = (ctx?: ExtensionContext) => State;
interface Registry {
  sessions: Map<string, State>;
  instances: WeakMap<ExtensionAPI, Accessor>;
}

// ESM and jiti may evaluate the same file more than once in a single Pi process.
const key = Symbol.for("my-pi-extensions.governance.v1");
const registry: Registry = (globalThis as typeof globalThis & { [key]?: Registry })[key] ??= {
  sessions: new Map(), instances: new WeakMap(),
};

function newState(): State {
  return { polls: new PollGuard(), retries: new RetryGuard(), diagnostics: new DiagnosticBuffer() };
}

export function registerGovernance(pi: ExtensionAPI): Accessor {
  const existing = registry.instances.get(pi);
  if (existing) return existing;
  let currentId: string | undefined;
  let fallback: State | undefined;
  const get: Accessor = (ctx) => {
    const id = ctx?.sessionManager?.getSessionId?.() || currentId;
    if (!id) return fallback ??= newState();
    currentId = id;
    const state = registry.sessions.get(id) ?? newState();
    registry.sessions.set(id, state);
    return state;
  };
  registry.instances.set(pi, get);
  pi.on("session_start", (_event, ctx) => { get(ctx); });
  pi.on("session_shutdown", (_event, ctx) => {
    const id = ctx?.sessionManager?.getSessionId?.() || currentId;
    if (id) registry.sessions.delete(id);
    if (id === currentId) currentId = undefined;
    fallback = undefined;
  });
  // Real progress (new user input, a successful code change) clears every ledger so ordinary TDD never trips a breaker.
  pi.on("before_agent_start", (event, ctx) => {
    if (event.messageType === "user") {
      get(ctx).polls.reset();
      get(ctx).retries.reset();
    }
  });
  pi.on("input", (event, ctx) => {
    if (event.source !== "extension") {
      get(ctx).polls.reset();
      get(ctx).retries.reset();
    }
  });
  pi.on("tool_result", (event, ctx) => {
    if (!event.isError && !isProbe(event.toolCallId) && (event.toolName === "write" || event.toolName === "edit")) {
      get(ctx).polls.reset();
      get(ctx).retries.reset();
    }
  });
  return get;
}
