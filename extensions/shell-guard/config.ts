import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ScopeGuardMode = "block" | "confirm" | "off";

export const MAX_CONFIG_MAX_SECONDS = 86400;

export interface ShellGuardConfig {
  scopeGuard: {
    mode: ScopeGuardMode;
    maxAllowedFindDepth: number;
    allowRoots: string[];
  };
  timeouts: {
    defaultSeconds: number;
    searchSeconds: number;
    buildSeconds: number;
    maxSeconds: number;
    buildPatterns: string[];
    searchPatterns: string[];
  };
  policy: {
    enabled: boolean;
  };
}

export const DEFAULT_CONFIG: ShellGuardConfig = {
  scopeGuard: {
    mode: "block",
    maxAllowedFindDepth: 3,
    allowRoots: [],
  },
  timeouts: {
    defaultSeconds: 60,
    searchSeconds: 30,
    buildSeconds: 600,
    maxSeconds: 900,
    buildPatterns: [
      "(?:^|[\\\\/])mvn(?:w)?(?:\\.cmd|\\.bat)?$",
      "mvn-local\\.ps1$",
      "(?:^|[\\\\/])gradle(?:w)?(?:\\.bat)?$",
      "^(?:npm|pnpm|yarn|bun)$",
      "^(?:pytest|vitest|jest|tsc|cargo|dotnet)$",
      "^(?:go|docker)$",
    ],
    searchPatterns: [
      "^(?:find|grep|egrep|fgrep|rg|fd|ag)$",
      "^(?:get-childitem|gci|select-string|sls)$",
    ],
  },
  policy: {
    enabled: true,
  },
};

export function getDefaultConfigPath(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "shell-guard.json");
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isScopeGuardMode(value: unknown): value is ScopeGuardMode {
  return value === "block" || value === "confirm" || value === "off";
}

const compiledPatterns = new WeakMap<readonly string[], readonly RegExp[]>();

export function getCompiledPatterns(patterns: readonly string[]): readonly RegExp[] {
  const cached = compiledPatterns.get(patterns);
  if (cached) return cached;
  const compiled: RegExp[] = [];
  for (const pattern of patterns) {
    try {
      compiled.push(new RegExp(pattern, "i"));
    } catch {
      // Ignore malformed user regexes safely.
    }
  }
  compiledPatterns.set(patterns, compiled);
  return compiled;
}

export function mergeConfig(raw: unknown): ShellGuardConfig {
  const base: ShellGuardConfig = {
    scopeGuard: {
      ...DEFAULT_CONFIG.scopeGuard,
      allowRoots: [...DEFAULT_CONFIG.scopeGuard.allowRoots],
    },
    timeouts: {
      ...DEFAULT_CONFIG.timeouts,
      buildPatterns: [...DEFAULT_CONFIG.timeouts.buildPatterns],
      searchPatterns: [...DEFAULT_CONFIG.timeouts.searchPatterns],
    },
    policy: {
      ...DEFAULT_CONFIG.policy,
    },
  };

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return base;
  }

  const obj = raw as Record<string, unknown>;

  if (obj.scopeGuard && typeof obj.scopeGuard === "object" && !Array.isArray(obj.scopeGuard)) {
    const sg = obj.scopeGuard as Record<string, unknown>;
    if (isScopeGuardMode(sg.mode)) base.scopeGuard.mode = sg.mode;
    if (typeof sg.maxAllowedFindDepth === "number" && Number.isInteger(sg.maxAllowedFindDepth) && sg.maxAllowedFindDepth >= 0) {
      base.scopeGuard.maxAllowedFindDepth = sg.maxAllowedFindDepth;
    }
    if (isStringArray(sg.allowRoots)) base.scopeGuard.allowRoots = sg.allowRoots;
  }

  if (obj.timeouts && typeof obj.timeouts === "object" && !Array.isArray(obj.timeouts)) {
    const t = obj.timeouts as Record<string, unknown>;
    if (isPositiveFiniteNumber(t.defaultSeconds)) base.timeouts.defaultSeconds = t.defaultSeconds;
    if (isPositiveFiniteNumber(t.searchSeconds)) base.timeouts.searchSeconds = t.searchSeconds;
    if (isPositiveFiniteNumber(t.buildSeconds)) base.timeouts.buildSeconds = t.buildSeconds;
    if (isPositiveFiniteNumber(t.maxSeconds)) base.timeouts.maxSeconds = Math.min(t.maxSeconds, MAX_CONFIG_MAX_SECONDS);
    if (isStringArray(t.buildPatterns)) base.timeouts.buildPatterns = t.buildPatterns;
    if (isStringArray(t.searchPatterns)) base.timeouts.searchPatterns = t.searchPatterns;
  }

  if (obj.policy && typeof obj.policy === "object" && !Array.isArray(obj.policy)) {
    const p = obj.policy as Record<string, unknown>;
    if (typeof p.enabled === "boolean") base.policy.enabled = p.enabled;
  }

  // Enforce user/default maxSeconds as a hard ceiling over all tier defaults.
  base.timeouts.defaultSeconds = Math.min(base.timeouts.defaultSeconds, base.timeouts.maxSeconds);
  base.timeouts.searchSeconds = Math.min(base.timeouts.searchSeconds, base.timeouts.maxSeconds);
  base.timeouts.buildSeconds = Math.min(base.timeouts.buildSeconds, base.timeouts.maxSeconds);

  // Pre-compile and cache configured regex patterns for the timeout classifier.
  getCompiledPatterns(base.timeouts.buildPatterns);
  getCompiledPatterns(base.timeouts.searchPatterns);

  return base;
}

export function loadConfig(configPath: string = getDefaultConfigPath()): ShellGuardConfig {
  let text: string;
  try {
    text = readFileSync(configPath, "utf-8");
  } catch (error) {
    const code = (error as { code?: string } | undefined)?.code;
    if (code !== "ENOENT") {
      console.warn(`[shell-guard] failed to read config ${configPath}: ${error instanceof Error ? error.message : String(error)}; using defaults`);
    }
    return mergeConfig(undefined);
  }
  try {
    return mergeConfig(JSON.parse(text));
  } catch (error) {
    console.warn(`[shell-guard] invalid JSON in config ${configPath}: ${error instanceof Error ? error.message : String(error)}; using defaults`);
    return mergeConfig(undefined);
  }
}
