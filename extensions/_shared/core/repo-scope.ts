import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Resolve junctions and Windows short names even when the final path doesn't exist yet. */
export function canonicalNativePath(p: string): string {
  const resolved = path.resolve(p);
  const tail: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

export function comparablePath(p: string): string {
  const canonical = canonicalNativePath(p);
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function contains(parent: string, child: string, includeSelf: boolean): boolean {
  const relative = path.relative(parent, child);
  if (!relative) return includeSelf;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function isInsideOrEqual(parent: string, child: string): boolean {
  return contains(comparablePath(parent), comparablePath(child), true);
}

export function isStrictlyInside(parent: string, child: string): boolean {
  return contains(comparablePath(parent), comparablePath(child), false);
}

export function resolveWorktreeRoot(dir: string): string | undefined {
  let current = canonicalNativePath(dir);
  while (true) {
    const marker = fs.statSync(path.join(current, ".git"), { throwIfNoEntry: false });
    if (marker?.isDirectory() || marker?.isFile()) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function workScopesOverlap(a: string, b: string): boolean {
  const left = comparablePath(a);
  const right = comparablePath(b);
  if (contains(left, right, true) || contains(right, left, true)) return true;
  const root = resolveWorktreeRoot(left);
  const other = root && resolveWorktreeRoot(right);
  return !!root && !!other && comparablePath(root) === comparablePath(other);
}

interface EditScope { team: string; bot: string; cwd: string; terminalId?: string }

/** Advisory snapshot only. Never acquire a mailbox lock or retry a concurrent replacement. */
export function readActivePiBotEditScopes(options: { botRoot?: string; excludeTerminalId?: string } = {}): EditScope[] {
  const root = options.botRoot ?? process.env.PI_BOT_ROOT ?? path.join(os.homedir(), ".pi", "bots");
  const exclude = options.excludeTerminalId ?? process.env.HC_TERMINAL_ID;
  const scopes: EditScope[] = [];
  const teams = path.join(root, "teams");
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(teams, { withFileTypes: true }); } catch { return []; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const file = JSON.parse(fs.readFileSync(path.join(teams, entry.name, "team.json"), "utf8"));
      if (file?.status === "closed" || !file?.bots || Array.isArray(file.bots)) continue;
      for (const [name, record] of Object.entries(file.bots)) {
        const bot = record as Record<string, unknown>;
        if (bot?.mode !== "edit" || bot.isolation !== "none" || typeof bot.cwd !== "string" || !path.isAbsolute(bot.cwd)) continue;
        if (!["starting", "live", "cleanup_pending"].includes(String(bot.status))) continue;
        const terminalId = typeof bot.terminal_id === "string" ? bot.terminal_id : undefined;
        if (exclude && terminalId === exclude) continue;
        scopes.push({ team: entry.name, bot: name, cwd: bot.cwd, terminalId });
      }
    } catch { /* Missing or damaged team snapshots don't block other teams. */ }
  }
  return scopes;
}
