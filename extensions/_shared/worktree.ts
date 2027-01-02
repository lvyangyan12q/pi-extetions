import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalNativePath, comparablePath, isInsideOrEqual as isInside } from "./core/repo-scope.ts";

export const WORKTREE_ENV = "PI_MINI_SUBAGENT_WT_DIR";
export const PI_BOT_WORKTREE_ENV = "PI_BOT_WT_DIR";
const MAX_WORKTREE_PATH_LENGTH = 80;

export interface WorktreeInfo {
  worktree_path: string;
  base_head: string;
  head: string;
  dirty: boolean;
  diff_stat: string;
  untracked_files: string[];
}

export interface WorktreeInspection extends WorktreeInfo {
  detached: boolean;
  in_progress: boolean;
  registered: boolean;
  locked: boolean;
  clean: boolean;
}

export interface CreatedWorktree extends WorktreeInspection {
  worktree_identity?: string;
  child_cwd: string;
  repo_root: string;
  relative_cwd: string;
  id: string;
}

export interface WorktreeCleanupResult {
  removed: boolean;
  retained: boolean;
  cleanup_error?: string;
  reason?: string;
  info?: WorktreeInspection;
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface RepoContext {
  repoRoot: string;
  relativeCwd: string;
}

function runGit(cwd: string, args: string[], allowFailure = false): Promise<GitResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  const fullArgs = args[0] === "-c" ? args : ["-c", "core.fsmonitor=false", ...args];
  return new Promise((resolve, reject) => {
    execFile("git", fullArgs, {
      cwd,
      env,
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
      timeout: 180000,
    }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? Number((error as { code: number }).code) : -1) : 0;
      if (error && !allowFailure) {
        const detail = String(stderr || stdout || error.message).trim();
        reject(new Error(`git ${args.join(" ")} failed: ${detail}`));
        return;
      }
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function isSamePath(left: string, right: string): boolean {
  return comparablePath(left) === comparablePath(right);
}

function newShortId(): string {
  return randomBytes(3).toString("hex");
}

function worktreeBase(repoRoot: string, envVar: string = WORKTREE_ENV): string {
  const override = process.env[envVar]?.trim();
  if (override) return path.resolve(override);
  return path.join(path.parse(path.resolve(repoRoot)).root, ".pi-wt");
}

function checkCandidatePath(repoRoot: string, candidate: string) {
  if (isInside(repoRoot, candidate)) {
    throw new Error(`Worktree path must be outside the repository: ${candidate}`);
  }
  const repoDrive = path.parse(canonicalNativePath(repoRoot)).root.toLowerCase();
  const candidateDrive = path.parse(canonicalNativePath(candidate)).root.toLowerCase();
  if (!candidateDrive || repoDrive !== candidateDrive) {
    throw new Error(`Worktree path must be on the same drive as repository: ${candidate}`);
  }
  if (candidate.length > MAX_WORKTREE_PATH_LENGTH) {
    throw new Error(`Worktree path is too long (${candidate.length} > ${MAX_WORKTREE_PATH_LENGTH}): ${candidate}`);
  }
}

async function allocateWorktreePath(repoRoot: string, envVar: string, explicitId?: string): Promise<{ id: string; worktreePath: string }> {
  const base = worktreeBase(repoRoot, envVar);
  const previewId = explicitId ?? "000000";
  if (!/^[a-z0-9]{6}$/i.test(previewId)) throw new Error(`Invalid worktree short id: ${previewId}`);
  if (isInside(repoRoot, base)) {
    throw new Error(`Worktree base directory must be outside the repository: ${base}`);
  }
  checkCandidatePath(repoRoot, path.join(base, previewId));

  let actualBase = base;
  try {
    fs.mkdirSync(base, { recursive: true });
    fs.accessSync(base, fs.constants.W_OK);
    actualBase = fs.realpathSync(base);
  } catch (error) {
    throw new Error(`Cannot create worktree base directory ${base}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (isInside(repoRoot, actualBase)) {
    throw new Error(`Worktree base directory must be outside the repository: ${actualBase}`);
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    const id = explicitId ?? newShortId();
    if (!/^[a-z0-9]{6}$/i.test(id)) throw new Error(`Invalid worktree short id: ${id}`);
    const worktreePath = path.join(actualBase, id);
    checkCandidatePath(repoRoot, worktreePath);
    if (!fs.existsSync(worktreePath)) return { id, worktreePath };
    if (explicitId) break;
  }
  throw new Error(`Could not allocate an unused worktree path under ${actualBase}`);
}

async function resolveRepoContext(requestedCwd: string): Promise<RepoContext> {
  const absoluteCwd = path.resolve(requestedCwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absoluteCwd);
  } catch {
    throw new Error(`Working directory does not exist: ${requestedCwd}`);
  }
  if (!stat.isDirectory()) throw new Error(`Working directory is not a directory: ${requestedCwd}`);
  const realCwd = fs.realpathSync(absoluteCwd);
  const top = await runGit(realCwd, ["rev-parse", "--show-toplevel"]);
  const nativeTop = fs.realpathSync.native(top.stdout.trim());
  const nativeCwd = fs.realpathSync.native(realCwd);
  if (!isInside(nativeTop, nativeCwd)) {
    throw new Error(`Working directory is outside repository root: ${requestedCwd}`);
  }
  const superproject = await runGit(nativeTop, ["rev-parse", "--show-superproject-working-tree"], true);
  if (superproject.code === 0 && superproject.stdout.trim()) {
    throw new Error("Submodule repositories are not supported for worktree isolation");
  }
  if (fs.existsSync(path.join(nativeTop, ".gitmodules"))) {
    throw new Error("Repositories with .gitmodules are not supported for worktree isolation");
  }
  const staged = await runGit(nativeTop, ["ls-files", "--stage"]);
  if (staged.stdout.split(/\r?\n/).some((line) => /^160000\s/.test(line))) {
    throw new Error("Repositories with gitlink/submodule entries are not supported for worktree isolation");
  }
  const relative = path.relative(nativeTop, nativeCwd);
  const relativeCwd = relative === "" ? "" : relative.split(path.sep).join("/");
  // Preserve caller's path representation (e.g., Windows 8.3 short path from fs.realpathSync)
  // when walking up relativeCwd segments from realCwd resolves to the same repo root.
  let repoRoot = nativeTop;
  if (relativeCwd === "") {
    if (isSamePath(realCwd, nativeTop)) repoRoot = realCwd;
  } else {
    const depth = relativeCwd.split("/").length;
    let candidateRoot = realCwd;
    for (let i = 0; i < depth; i++) candidateRoot = path.dirname(candidateRoot);
    if (isSamePath(candidateRoot, nativeTop)) repoRoot = candidateRoot;
  }
  return { repoRoot, relativeCwd };
}

function parseWorktreeList(output: string): Array<{ path: string; locked: boolean; detached: boolean }> {
  const entries: Array<{ path: string; locked: boolean; detached: boolean }> = [];
  let current: { path: string; locked: boolean; detached: boolean } | undefined;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { path: line.slice("worktree ".length).trim(), locked: false, detached: false };
    } else if (current && line.startsWith("locked")) {
      current.locked = true;
    } else if (current && line.trim() === "detached") {
      current.detached = true;
    } else if (line.trim() === "" && current) {
      entries.push(current);
      current = undefined;
    }
  }
  if (current) entries.push(current);
  return entries;
}

async function worktreeList(repoRoot: string): Promise<Array<{ path: string; locked: boolean; detached: boolean }>> {
  const result = await runGit(repoRoot, ["worktree", "list", "--porcelain"]);
  return parseWorktreeList(result.stdout);
}

async function isRegistered(repoRoot: string, worktreePath: string): Promise<boolean> {
  try {
    const list = await worktreeList(repoRoot);
    return list.some((entry) => isSamePath(entry.path, worktreePath));
  } catch {
    return false;
  }
}

async function commonRepoRoot(wtPath: string): Promise<string> {
  const result = await runGit(wtPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return path.dirname(path.resolve(result.stdout.trim()));
}

export async function hasInProgressOperation(
  wtPath: string,
  gitRunner: typeof runGit = runGit,
): Promise<boolean> {
  const markers = [
    "MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD",
    "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer",
  ];
  for (const marker of markers) {
    const result = await gitRunner(wtPath, ["rev-parse", "--path-format=absolute", "--git-path", marker], true);
    if (result.code !== 0) return true;
    const markerPath = result.stdout.trim();
    if (markerPath && fs.existsSync(markerPath)) return true;
  }
  return false;
}

async function inspectWorktreeInternal(wtPath: string, baseHead?: string): Promise<WorktreeInspection> {
  const realPath = fs.realpathSync(wtPath);
  let repoRoot: string;
  try {
    repoRoot = await commonRepoRoot(wtPath);
  } catch {
    repoRoot = path.dirname(realPath);
  }
  const head = (await runGit(wtPath, ["rev-parse", "HEAD"])).stdout.trim();
  const base = baseHead ?? head;
  const symbolic = await runGit(wtPath, ["symbolic-ref", "-q", "HEAD"], true);
  const status = await runGit(
    wtPath,
    ["status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching"],
    true,
  );
  const diff = await runGit(wtPath, ["diff", "--stat", base], true);
  const statusLines = status.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  const untracked = statusLines
    .filter((line) => line.startsWith("?? "))
    .map((line) => line.slice(3));
  let list: Array<{ path: string; locked: boolean; detached: boolean }> = [];
  try {
    list = await worktreeList(repoRoot);
  } catch {
    list = [];
  }
  const registeredEntry = list.find((entry) => isSamePath(entry.path, realPath));
  const inProgress = await hasInProgressOperation(wtPath);
  const dirty = status.code !== 0 || diff.code !== 0 || statusLines.length > 0;
  const detached = symbolic.code === 1 && !symbolic.stderr.trim() && registeredEntry?.detached === true;
  const locked = registeredEntry?.locked ?? false;
  const registered = registeredEntry !== undefined;
  return {
    worktree_path: wtPath,
    base_head: base,
    head,
    dirty,
    diff_stat: diff.stdout.trimEnd(),
    untracked_files: untracked,
    detached,
    in_progress: inProgress,
    registered,
    locked,
    clean: detached && head === base && !dirty && !inProgress && registered && !locked,
  };
}

export async function inspectWorktree(worktreePath: string, baseHead?: string): Promise<WorktreeInspection> {
  return inspectWorktreeInternal(worktreePath, baseHead);
}

function directoryIdentity(dir: string, expected?: string): string {
  const stat = fs.lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || path.relative(path.resolve(dir), fs.realpathSync(dir)) !== "") {
    throw new Error("Worktree path was redirected");
  }
  const identity = [stat.dev, stat.ino, stat.birthtimeNs].join(":");
  if (expected !== undefined && identity !== expected) throw new Error("Worktree identity changed");
  return identity;
}

async function rollbackCreatedWorktree(repoRoot: string, wtPath: string, identity: string): Promise<void> {
  const registered = await isRegistered(repoRoot, wtPath);
  if (!fs.existsSync(wtPath) || directoryIdentity(wtPath) !== identity) return;
  if (registered) {
    const result = await runGit(repoRoot, ["worktree", "remove", "--force", wtPath], true);
    if (result.code === 0) return;
  }
  // Do not use recursive rm as a cleanup fallback. Only an empty directory may be removed.
  try {
    if (fs.existsSync(wtPath)) fs.rmdirSync(wtPath);
  } catch {
    // Preserve the path and let the caller report the rollback error.
  }
}

export async function createWorktree(options: { cwd: string; envVar?: string }): Promise<CreatedWorktree> {
  const context = await resolveRepoContext(options.cwd);
  const baseHead = (await runGit(context.repoRoot, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
  if (!baseHead) throw new Error("Repository HEAD is not available");
  const { id, worktreePath } = await allocateWorktreePath(context.repoRoot, options.envVar ?? WORKTREE_ENV);

  let identity: string | undefined;
  try {
    await runGit(context.repoRoot, ["worktree", "add", "--detach", worktreePath, baseHead]);
    identity = directoryIdentity(worktreePath);
    const worktreeConfig = await runGit(context.repoRoot, ["config", "--bool", "--get", "extensions.worktreeConfig"], true);
    if (worktreeConfig.code === 0 && worktreeConfig.stdout.trim() === "true") {
      await runGit(worktreePath, ["config", "--worktree", "core.fsmonitor", "false"]);
    }
    const childCwd = context.relativeCwd ? path.join(worktreePath, ...context.relativeCwd.split("/")) : worktreePath;
    let childStat: fs.Stats;
    try {
      childStat = fs.statSync(childCwd);
    } catch {
      throw new Error(`Requested subdirectory does not exist at baseHead: ${context.relativeCwd}`);
    }
    if (!childStat.isDirectory()) throw new Error(`Requested cwd is not a directory at baseHead: ${context.relativeCwd}`);
    const realRoot = fs.realpathSync(worktreePath);
    const realChild = fs.realpathSync(childCwd);
    if (!isInside(realRoot, realChild)) {
      throw new Error(`Mapped cwd escapes the worktree through a link: ${childCwd}`);
    }
    const inspection = await inspectWorktreeInternal(worktreePath, baseHead);
    return {
      ...inspection,
      worktree_identity: identity,
      child_cwd: childCwd,
      repo_root: context.repoRoot,
      relative_cwd: context.relativeCwd,
      id,
    };
  } catch (error) {
    if (identity) {
      await rollbackCreatedWorktree(context.repoRoot, worktreePath, identity);
    } else {
      try {
        if (fs.existsSync(worktreePath)) fs.rmdirSync(worktreePath);
      } catch {
        // Only an empty directory may be removed.
      }
    }
    throw error;
  }
}

async function removeRegisteredWorktree(repoRoot: string, wtPath: string, force: boolean, identity?: string): Promise<{ removed: boolean; error?: string }> {
  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (fs.existsSync(wtPath) && directoryIdentity(wtPath) !== identity) {
        return { removed: false, error: "Worktree identity changed" };
      }
    } catch (error) {
      return { removed: false, error: String(error) };
    }
    const args = ["worktree", "remove"];
    if (force) args.push("--force");
    args.push(wtPath);
    const result = await runGit(repoRoot, args, true);
    if (result.code === 0) return { removed: true };
    lastError = String(result.stderr || result.stdout || "git worktree remove failed").trim();
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
  }
  return { removed: false, error: lastError || "git worktree remove failed" };
}

export async function cleanupWorktreeAuto(worktreePath: string, baseHead: string, identity?: string): Promise<WorktreeCleanupResult> {
  let info: WorktreeInspection;
  try {
    identity = directoryIdentity(worktreePath, identity);
    info = await inspectWorktreeInternal(worktreePath, baseHead);
  } catch (error) {
    return { removed: false, retained: true, cleanup_error: error instanceof Error ? error.message : String(error) };
  }
  if (!info.clean) {
    const reason = !info.detached
      ? "worktree is attached to a branch"
      : info.head !== baseHead
        ? "worktree has commits beyond baseHead"
        : info.dirty
          ? "worktree has uncommitted, untracked, or ignored changes"
          : info.in_progress
            ? "worktree has an in-progress Git operation"
            : info.locked
              ? "worktree is locked"
              : "worktree is not registered";
    return { removed: false, retained: true, reason, info };
  }
  let repoRoot: string;
  try {
    repoRoot = await commonRepoRoot(worktreePath);
  } catch (error) {
    return { removed: false, retained: true, cleanup_error: error instanceof Error ? error.message : String(error), info };
  }
  const result = await removeRegisteredWorktree(repoRoot, worktreePath, false, identity);
  if (!result.removed) return { removed: false, retained: true, cleanup_error: result.error, info };
  return { removed: true, retained: false, info };
}

export async function removeWorktreeExplicit(worktreePath: string, repoRoot?: string, identity?: string): Promise<WorktreeCleanupResult> {
  let realWorktreePath: string;
  try {
    identity = directoryIdentity(worktreePath, identity);
    realWorktreePath = path.resolve(worktreePath);
  } catch (error) {
    const missing = error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
    if (!missing || !repoRoot) {
      return {
        removed: false,
        retained: true,
        cleanup_error:
          missing
            ? "Worktree path does not exist"
            : error instanceof Error
              ? error.message
              : String(error),
      };
    }
    realWorktreePath = path.resolve(worktreePath);
  }
  let root = repoRoot;
  if (!root) {
    try {
      root = await commonRepoRoot(realWorktreePath);
    } catch (error) {
      return { removed: false, retained: true, cleanup_error: error instanceof Error ? error.message : String(error) };
    }
  }
  let info: WorktreeInspection | undefined;
  try {
    info = await inspectWorktreeInternal(realWorktreePath);
  } catch {
    // Registration is still verified below; status metadata is optional for explicit removal.
  }
  let list: Array<{ path: string; locked: boolean; detached: boolean }>;
  try {
    list = await worktreeList(root);
  } catch (error) {
    return { removed: false, retained: true, cleanup_error: error instanceof Error ? error.message : String(error), info };
  }
  const registered = list.some((entry) => isSamePath(entry.path, realWorktreePath));
  if (!registered) {
    return { removed: false, retained: true, cleanup_error: `Worktree is not registered: ${worktreePath}`, info };
  }
  const result = await removeRegisteredWorktree(root, realWorktreePath, true, identity);
  if (!result.removed) return { removed: false, retained: true, cleanup_error: result.error, info };
  return { removed: true, retained: false, info };
}

export function getWorktreeBaseForTest(repoRoot: string, envVar: string = WORKTREE_ENV): string {
  return worktreeBase(repoRoot, envVar);
}
