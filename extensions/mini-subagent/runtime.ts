import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
  SessionManager,
  createAgentSession,
  createBashToolDefinition,
  getAgentDir,
  type AgentSession,
  type SlashCommandInfo,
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
const moduleDir = path.dirname(fileURLToPath(import.meta.url));

function realFile(filePath: string): string | undefined {
  try {
    const real = fs.realpathSync(filePath);
    return fs.statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

function expectedShellGuardPath(override?: string): string | undefined {
  return realFile(override ?? path.resolve(moduleDir, "../shell-guard/index.ts"));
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
    if (!found.has(real)) found.set(real, { path: real, command });
  }
  if (found.size === 0) throw new Error(`Required guard extension is not loaded: ${label}`);
  if (found.size > 1) throw new Error(`Ambiguous guard extension sources for ${label}`);
  return [...found.values()][0];
}

function validateShellGuard(realPath: string, command: GuardCommand, expected?: string) {
  if (expected && realPath === expected) return realPath;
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
  const matches = declared.some((entry) => typeof entry === "string" && realFile(path.resolve(packageRoot!, entry)) === realPath);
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
  const expectedShell = expectedShellGuardPath(options.expectedShellGuard);
  let shellGuard: string | undefined;
  if (requireShell) {
    const found = findUniqueGuard(commands, ["shell-guard", "bg"], "shell-guard");
    shellGuard = validateShellGuard(found.path, found.command, expectedShell);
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
        if (real) paths.add(real);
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

async function disposeSessionSafely(session: AgentSession, modelRuntime: ModelRuntime): Promise<string[]> {
  const errors: string[] = [];
  try {
    await session.abort();
  } catch (error) {
    errors.push(`abort failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  } catch (error) {
    errors.push(`session_shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    session.dispose();
  } catch (error) {
    errors.push(`dispose failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await modelRuntime.dispose();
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
  if (new Set(guardList).size !== guardList.length) throw new Error("Guard extension paths must be distinct");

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

    const loader = new DefaultResourceLoader({
      cwd: options.cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      additionalExtensionPaths: guardList,
    });
    await loader.reload();
    requireNoLoaderErrors(loader, "Child extension load");
    const loadedPaths = loadedRealPaths(loader);
    for (const guardPath of guardList) {
      if (!loadedPaths.has(guardPath)) throw new Error(`Required guard extension was not loaded: ${guardPath}`);
    }

    const sessionManager = SessionManager.inMemory(options.cwd);
    const tools = mode === "readonly"
      ? ["read", "grep", "find", "ls"]
      : ["read", "edit", "write", "bash", "grep", "find", "ls"];
    const customTools = mode === "edit" ? [createBashToolDefinition(options.cwd)] : undefined;
    const created = await createAgentSession({
      cwd: options.cwd,
      agentDir,
      modelRuntime,
      model,
      thinkingLevel: request.thinking,
      tools,
      ...(customTools ? { customTools: customTools as any } : {}),
      resourceLoader: loader,
      sessionManager,
      settingsManager,
    } as any);
    session = created.session;
    const bindErrors: string[] = [];
    await session.bindExtensions({
      mode: "print",
      onError: (error) => bindErrors.push(`${error.extensionPath} ${error.event}: ${error.error}`),
    });
    requireNoLoaderErrors(loader, "Child extension load after bind");
    if (bindErrors.length > 0) throw new Error(`Child extension bind failed: ${bindErrors.join("; ")}`);

    if (mode === "edit") {
      const probe = await session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolName: "bash",
        toolCallId: "mini-subagent-guard-probe",
        input: { command: "find /" },
      });
      if (!probe || probe.block !== true) {
        throw new Error("shell-guard is not active for edit subagent (policy may be off)");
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
