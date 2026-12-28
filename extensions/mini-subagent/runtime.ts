import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
  SessionManager,
  createAgentSession,
  getAgentDir,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type AgentMode = "readonly" | "edit";
export type ModelRef = { provider: string; id: string };

export interface GuardCommand {
  name: string;
  source?: string;
  sourceInfo?: {
    path?: string;
    source?: string;
    scope?: string;
    origin?: string;
    baseDir?: string;
  };
}

export interface ParentSettings {
  shellPath?: string;
  compaction?: unknown;
  retry?: unknown;
  httpIdleTimeoutMs?: unknown;
  modelThinkingLevels?: Record<string, string>;
  [key: string]: unknown;
}

export interface GuardPaths {
  shell_guard_path?: string;
  cc_safety_net_path: string;
}

export interface ModelRequest {
  provider: string;
  id: string;
  thinking?: ThinkingLevel;
  modelChanged: boolean;
}

export interface CreateChildRuntimeOptions {
  mode: AgentMode;
  cwd: string;
  parentSettings: ParentSettings;
  parentModel?: ModelRef;
  parentThinking?: string;
  model?: string;
  thinking?: string;
  commands: readonly GuardCommand[];
  fffPath?: string;
  agentDir?: string;
  expectedShellGuardPath?: string;
}

export interface ChildRuntime {
  session: AgentSession;
  modelRuntime: ModelRuntime;
  loader: DefaultResourceLoader;
  settingsManager: SettingsManager;
  model: ModelRef;
  thinking: ThinkingLevel;
  guards: GuardPaths;
  cleanupPromise?: Promise<string[]>;
}

const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const CLEANUP_STEP_TIMEOUT_MS = 5000;
const FORBIDDEN_EDIT_BASH_PARAMS = ["background", "yield_time_ms", "interactive", "notify_on_exit"] as const;
const moduleDir = path.dirname(fileURLToPath(import.meta.url));

function realFile(filePath: string): string | undefined {
  try {
    const real = fs.realpathSync.native(filePath);
    return fs.statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

function trustedFffEntry(entry: string | undefined, agentDir: string): string | undefined {
  if (!entry) return undefined;
  const installed = realFile(path.join(agentDir, "npm/node_modules/@ff-labs/pi-fff/src/index.ts"));
  const candidate = realFile(entry);
  return installed && candidate && comparablePath(candidate) === comparablePath(installed) ? installed : undefined;
}

function comparablePath(p: string): string {
  const resolved = path.resolve(p);
  const tail: string[] = [];
  let current = resolved;
  let canonical = resolved;
  while (true) {
    try {
      const real = fs.realpathSync.native(current);
      canonical = tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
      break;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) break;
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function expectedShellGuardPaths(override?: string): string[] {
  if (override) {
    const real = realFile(override);
    if (!real) return [];
    const result = [real];
    const base = path.basename(real).toLowerCase();
    if (base === "index.ts" || base === "guard-only.ts") {
      const sibling = realFile(path.join(path.dirname(real), base === "index.ts" ? "guard-only.ts" : "index.ts"));
      if (sibling) result.push(sibling);
    }
    return result;
  }
  const candidates = [
    path.resolve(moduleDir, "../shell-guard/guard-only.ts"),
    path.resolve(moduleDir, "../shell-guard/index.ts"),
  ];
  return candidates.map(realFile).filter((value): value is string => Boolean(value));
}

function shellGuardLoadPath(validatedPath: string): string {
  const base = path.basename(validatedPath).toLowerCase();
  if (base === "guard-only.ts") return validatedPath;
  if (base === "index.ts") {
    const sibling = realFile(path.join(path.dirname(validatedPath), "guard-only.ts"));
    if (sibling) return sibling;
  }
  return validatedPath;
}

function commandPath(command: GuardCommand): string | undefined {
  const sourceInfo = command.sourceInfo;
  if (!sourceInfo || typeof sourceInfo.path !== "string" || !sourceInfo.path.trim()) return undefined;
  if (command.source && command.source !== "extension") return undefined;
  return realFile(sourceInfo.path);
}

function findUniqueGuard(commands: readonly GuardCommand[], names: string[], label: string) {
  const found = new Map<string, { path: string; command: GuardCommand }>();
  for (const command of commands) {
    if (!names.includes(command.name)) continue;
    const real = commandPath(command);
    if (!real) continue;
    const key = comparablePath(real);
    if (!found.has(key)) found.set(key, { path: real, command });
  }
  if (found.size === 0) throw new Error(`Required guard extension is not loaded: ${label}`);
  if (found.size > 1) throw new Error(`Ambiguous guard extension sources for ${label}`);
  return [...found.values()][0];
}

function validateShellGuard(realPath: string, command: GuardCommand, expectedPaths: string[]): string {
  if (expectedPaths.some((expected) => comparablePath(expected) === comparablePath(realPath))) return realPath;
  const info = command.sourceInfo;
  if (info?.scope === "user" && info.source === "local" && (info.origin === undefined || info.origin === "top-level")) {
    return realPath;
  }
  throw new Error(`Untrusted shell-guard extension path: ${realPath}`);
}

function validateCcSafetyNet(realPath: string, command: GuardCommand) {
  let current = path.dirname(realPath);
  let packageRoot: string | undefined;
  let manifest: Record<string, unknown> | undefined;
  while (true) {
    const candidate = path.join(current, "package.json");
    if (fs.existsSync(candidate)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
        if (parsed && typeof parsed === "object") {
          packageRoot = current;
          manifest = parsed as Record<string, unknown>;
        }
      } catch {
        // Keep looking only if this is not the package root.
      }
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (!packageRoot || !manifest || manifest.name !== "cc-safety-net") {
    throw new Error(`Invalid cc-safety-net extension source: ${command.sourceInfo?.path ?? realPath}`);
  }
  const piManifest = manifest.pi as { extensions?: unknown } | undefined;
  const declared = Array.isArray(piManifest?.extensions)
    ? piManifest.extensions
    : typeof piManifest?.extensions === "string"
      ? [piManifest.extensions]
      : [];
  const matches = declared.some((entry) => {
    if (typeof entry !== "string") return false;
    const declaredPath = realFile(path.resolve(packageRoot!, entry));
    return declaredPath !== undefined && comparablePath(declaredPath) === comparablePath(realPath);
  });
  if (!matches) throw new Error(`cc-safety-net package.json does not declare extension entry: ${realPath}`);
  const info = command.sourceInfo;
  if (info?.origin && info.origin !== "package") {
    throw new Error(`Untrusted cc-safety-net source origin: ${info.origin}`);
  }
  return realPath;
}

export function discoverGuardPaths(
  commands: readonly GuardCommand[],
  options: { requireShell?: boolean; expectedShellGuard?: string } = {},
): GuardPaths {
  const requireShell = options.requireShell === true;
  const expectedShells = expectedShellGuardPaths(options.expectedShellGuard);
  let shellGuard: string | undefined;
  if (requireShell) {
    const found = findUniqueGuard(commands, ["shell-guard"], "shell-guard");
    const validated = validateShellGuard(found.path, found.command, expectedShells);
    shellGuard = shellGuardLoadPath(validated);
  }
  const ccFound = findUniqueGuard(commands, ["cc-safety-net"], "cc-safety-net");
  const ccSafety = validateCcSafetyNet(ccFound.path, ccFound.command);
  return {
    ...(shellGuard ? { shell_guard_path: shellGuard } : {}),
    cc_safety_net_path: ccSafety,
  };
}

export function inheritSettings(parent: ParentSettings): ParentSettings {
  const child: ParentSettings = {};
  for (const key of ["shellPath", "compaction", "retry", "httpIdleTimeoutMs"]) {
    const value = parent[key];
    if (value !== undefined) {
      try {
        child[key] = structuredClone(value);
      } catch {
        child[key] = value;
      }
    }
  }
  return child;
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && THINKING_LEVELS.includes(value as ThinkingLevel);
}

export function parseModelSpec(spec: string): ModelRef {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) {
    throw new Error(`Invalid model "${spec}"; expected provider/modelId`);
  }
  return { provider: spec.slice(0, slash), id: spec.slice(slash + 1) };
}

export function resolveModelRequest(
  args: { model?: string; thinking?: string },
  parent: { model?: ModelRef; thinkingLevel?: string },
  parentSettings: ParentSettings,
): ModelRequest {
  if (args.thinking !== undefined && !isThinkingLevel(args.thinking)) {
    throw new Error(`Invalid thinking level: ${args.thinking}`);
  }
  let model: ModelRef;
  let modelChanged = false;
  if (args.model !== undefined) {
    model = parseModelSpec(args.model);
    modelChanged = !parent.model || parent.model.provider !== model.provider || parent.model.id !== model.id;
  } else {
    if (!parent.model?.provider || !parent.model?.id) {
      throw new Error("No model selected for subagent and no parent model is available");
    }
    model = { provider: parent.model.provider, id: parent.model.id };
  }
  let thinking: ThinkingLevel | undefined = isThinkingLevel(args.thinking) ? args.thinking : undefined;
  if (thinking === undefined) {
    if (!modelChanged) {
      thinking = isThinkingLevel(parent.thinkingLevel) ? parent.thinkingLevel : undefined;
    } else {
      const configured = parentSettings.modelThinkingLevels?.[`${model.provider}/${model.id}`];
      if (isThinkingLevel(configured)) thinking = configured;
    }
  }
  return { ...model, thinking, modelChanged };
}

function loadedRealPaths(loader: DefaultResourceLoader): Set<string> {
  const paths = new Set<string>();
  for (const extension of loader.getExtensions().extensions) {
    for (const candidate of [extension.resolvedPath, extension.path]) {
      if (typeof candidate === "string") {
        const real = realFile(candidate);
        if (real) paths.add(comparablePath(real));
      }
    }
  }
  return paths;
}

function requireNoLoaderErrors(loader: DefaultResourceLoader, stage: string) {
  const errors = loader.getExtensions().errors ?? [];
  if (errors.length > 0) {
    throw new Error(`${stage} failed: ${errors.map((entry) => `${entry.path}: ${entry.error}`).join("; ")}`);
  }
}

function boundedStep<T>(promise: Promise<T>, label: string, timeoutMs = CLEANUP_STEP_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function disposeSessionSafely(
  session: AgentSession,
  modelRuntime: ModelRuntime,
  stepTimeoutMs = CLEANUP_STEP_TIMEOUT_MS,
): Promise<string[]> {
  const errors: string[] = [];
  try {
    await boundedStep(Promise.resolve().then(() => session.abort()), "abort", stepTimeoutMs);
  } catch (error) {
    errors.push(`abort failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await boundedStep(Promise.resolve().then(() => session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" })), "session_shutdown", stepTimeoutMs);
  } catch (error) {
    errors.push(`session_shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await boundedStep(Promise.resolve().then(() => session.dispose()), "dispose", stepTimeoutMs);
  } catch (error) {
    errors.push(`dispose failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await boundedStep(Promise.resolve().then(() => modelRuntime.dispose()), "model runtime dispose", stepTimeoutMs);
  } catch (error) {
    errors.push(`model runtime dispose failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return errors;
}

export async function createChildRuntime(options: CreateChildRuntimeOptions): Promise<ChildRuntime> {
  const mode = options.mode;
  const parentSettings = options.parentSettings;
  const agentDir = options.agentDir ?? getAgentDir();
  const request = resolveModelRequest(
    { model: options.model, thinking: options.thinking },
    { model: options.parentModel, thinkingLevel: options.parentThinking },
    parentSettings,
  );
  const guards = discoverGuardPaths(options.commands, {
    requireShell: mode === "edit",
    expectedShellGuard: options.expectedShellGuardPath,
  });
  const guardList = [guards.cc_safety_net_path, guards.shell_guard_path].filter((value): value is string => Boolean(value));
  if (new Set(guardList.map(comparablePath)).size !== guardList.length) throw new Error("Guard extension paths must be distinct");

  // FFF binds its index to session_start's cwd. Never reuse the parent's worktree index.
  const installedFff = trustedFffEntry(options.fffPath, agentDir);
  const settingsManager = SettingsManager.inMemory(inheritSettings(parentSettings) as never);
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
    allowModelNetwork: false,
  });
  let session: AgentSession | undefined;
  try {
    const model = modelRuntime.getModel(request.provider, request.id);
    if (!model) throw new Error(`Model not found in child runtime: ${request.provider}/${request.id}`);
    const hasAuth = modelRuntime.hasConfiguredAuth(request.provider) ||
      (await modelRuntime.checkAuth(request.provider)) !== undefined;
    if (!hasAuth) throw new Error(`No authentication configured for ${request.provider}/${request.id}`);

    const buildSession = async (includeFff: boolean) => {
      const tools = mode === "readonly"
        ? ["read", "grep", "find", "ls"]
        : ["read", "edit", "write", "bash", "grep", "find", "ls"];
      if (includeFff) tools.push("fffind", "ffgrep");
      const loader = new DefaultResourceLoader({
        cwd: options.cwd,
        agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        additionalExtensionPaths: includeFff && installedFff ? [...guardList, installedFff] : guardList,
      });
      await loader.reload();
      const loadedPaths = loadedRealPaths(loader);
      for (const guardPath of guardList) {
        if (!loadedPaths.has(comparablePath(guardPath))) throw new Error(`Required guard extension was not loaded: ${guardPath}`);
      }
      requireNoLoaderErrors(loader, "Child extension load");

      let createdSession: AgentSession | undefined;
      try {
        const sessionManager = SessionManager.inMemory(options.cwd);
        const created = await createAgentSession({
          cwd: options.cwd,
          agentDir,
          modelRuntime,
          model,
          thinkingLevel: request.thinking,
          tools,
          resourceLoader: loader,
          sessionManager,
          settingsManager,
        } as any);
        createdSession = created.session;
        const bindErrors: string[] = [];
        await createdSession.bindExtensions({
          mode: "print",
          onError: (error) => bindErrors.push(`${error.extensionPath} ${error.event}: ${error.error}`),
        });
        requireNoLoaderErrors(loader, "Child extension load after bind");
        if (bindErrors.length > 0) throw new Error(`Child extension bind failed: ${bindErrors.join("; ")}`);

        if (includeFff) {
          // FFF can activate extra tools at session_start. Preserve the child allowlist.
          createdSession.setActiveToolsByName(tools);
          if (createdSession.getCallableToolNames().some((name) => !tools.includes(name))) {
            throw new Error("Unexpected tool in FFF child runtime");
          }
        }
        return { session: createdSession, loader };
      } catch (error) {
        if (createdSession) {
          try {
            await createdSession.dispose();
          } catch {
            // Best effort; the required guards or fallback path report the real failure.
          }
        }
        throw error;
      }
    };

    let built: { session: AgentSession; loader: DefaultResourceLoader };
    if (installedFff) {
      try {
        built = await buildSession(true);
      } catch {
        // FFF is optional: load only the required guards and keep native grep/find.
        built = await buildSession(false);
      }
    } else {
      built = await buildSession(false);
    }
    session = built.session;
    const loader = built.loader;

    if (mode === "edit") {
      // Fail closed if a non-guard-only extension registered background shell tools or parameters.
      const registeredTools = (session.agent?.state?.tools ?? []) as Array<{ name?: string; parameters?: { properties?: Record<string, unknown> } }>;
      const extensionTools = loader.getExtensions().extensions.flatMap((extension) => [...extension.tools.values()]) as Array<{
        definition?: { name?: string; parameters?: { properties?: Record<string, unknown> } };
        name?: string;
        parameters?: { properties?: Record<string, unknown> };
      }>;
      const hasExtensionShellTask = loader.getExtensions().extensions.some((extension) => extension.tools.has("shell_task"));
      if (hasExtensionShellTask || registeredTools.some((tool) => tool?.name === "shell_task")) {
        throw new Error("edit subagent must not expose shell_task (use guard-only shell-guard entry)");
      }
      const bashCandidates = [
        registeredTools.find((tool) => tool?.name === "bash"),
        ...extensionTools
          .map((entry) => entry?.definition ?? entry)
          .filter((tool) => tool?.name === "bash"),
      ];
      for (const bashTool of bashCandidates) {
        const bashProps = bashTool?.parameters?.properties ?? {};
        const forbiddenParam = FORBIDDEN_EDIT_BASH_PARAMS.find((param) => param in bashProps);
        if (forbiddenParam) {
          throw new Error(`edit subagent bash tool must be foreground-only (unexpected parameter: ${forbiddenParam})`);
        }
      }

      const shellCommands = ["find /", "find C:\\"];
      for (const [index, command] of shellCommands.entries()) {
        const probe = await session.extensionRunner.emitToolCall({
          type: "tool_call",
          toolName: "bash",
          toolCallId: `mini-subagent-shell-probe-${index}`,
          input: { command },
        });
        if (!probe || probe.block !== true) {
          throw new Error(`shell-guard is not active for edit subagent (probe: ${command}; policy may be off)`);
        }
      }
      const ccProbe = await session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolName: "bash",
        toolCallId: "mini-subagent-cc-probe",
        input: { command: "rm -rf /" },
      });
      if (!ccProbe || ccProbe.block !== true) {
        throw new Error("cc-safety-net is not active for edit subagent");
      }
    }

    return {
      session,
      modelRuntime,
      loader,
      settingsManager,
      model: { provider: request.provider, id: request.id },
      thinking: session.thinkingLevel ?? request.thinking ?? "off",
      guards,
    };
  } catch (error) {
    if (session) await disposeSessionSafely(session, modelRuntime);
    else await modelRuntime.dispose().catch(() => undefined);
    throw error;
  }
}

export async function cleanupChildRuntime(child: ChildRuntime): Promise<string[]> {
  if (child.cleanupPromise) return child.cleanupPromise;
  child.cleanupPromise = disposeSessionSafely(child.session, child.modelRuntime);
  return child.cleanupPromise;
}
