import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  cleanupWorktreeAuto,
  createWorktree,
  inspectWorktree,
  removeWorktreeExplicit,
  WORKTREE_ENV,
} from "../worktree.ts";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function createRepo(t: TestContext, options: { commit?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mini-subagent-wt-test-"));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  git(root, "init", "-q");
  git(root, "config", "user.name", "mini-subagent-test");
  git(root, "config", "user.email", "mini-subagent-test@example.invalid");
  git(root, "config", "core.autocrlf", "false");
  git(root, "config", "extensions.worktreeConfig", "true");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "README.md"), "root readme\n");
  fs.writeFileSync(path.join(root, "src", "keep.txt"), "keep at base\n");
  fs.writeFileSync(path.join(root, ".gitignore"), "ignored.log\noutputs/\n");
  if (options.commit !== false) git(root, "add", "."), git(root, "commit", "-q", "-m", "base");
  return root;
}

function setWtBase(t: TestContext, base: string) {
  const old = process.env[WORKTREE_ENV];
  process.env[WORKTREE_ENV] = base;
  t.after(() => {
    if (old === undefined) delete process.env[WORKTREE_ENV];
    else process.env[WORKTREE_ENV] = old;
  });
}

function tempBase(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mwt-"));
  t.after(() => {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  return base;
}

test("creates detached worktree at baseHead, maps subdirectory cwd, disables fsmonitor, and auto-cleans clean tree", async (t) => {
  const repo = createRepo(t);
  const base = tempBase(t);
  setWtBase(t, base);
  const baseHead = git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "README.md"), "dirty local change must not move\n");
  fs.writeFileSync(path.join(repo, "untracked-in-main.txt"), "main only\n");

  const created = await createWorktree({ cwd: path.join(repo, "src") });
  assert.equal(created.base_head, baseHead);
  assert.equal(created.head, baseHead);
  assert.equal(created.detached, true);
  assert.equal(created.relative_cwd, "src");
  assert.equal(path.basename(created.child_cwd), "src");
  assert.equal(path.basename(path.dirname(created.child_cwd)), path.basename(created.worktree_path));
  assert.equal(fs.readFileSync(path.join(created.child_cwd, "keep.txt"), "utf8").trim(), "keep at base");
  assert.equal(fs.readFileSync(path.join(created.worktree_path, "README.md"), "utf8").trim(), "root readme");
  assert.equal(fs.existsSync(path.join(created.worktree_path, "untracked-in-main.txt")), false);

  const wtFs = execFileSync("git", ["-C", created.worktree_path, "config", "--worktree", "--get", "core.fsmonitor"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  assert.equal(wtFs, "false");
  const list = git(repo, "worktree", "list", "--porcelain").replaceAll("\\", "/");
  assert.ok(list.includes("worktree " + fs.realpathSync.native(created.worktree_path).replaceAll("\\", "/")));

  const cleaned = await cleanupWorktreeAuto(created.worktree_path, baseHead);
  assert.equal(cleaned.removed, true);
  assert.equal(fs.existsSync(created.worktree_path), false);
  assert.equal(git(repo, "worktree", "list", "--porcelain").split(/\r?\n/).filter((line) => line.startsWith("worktree ")).length, 1);
});

test("retains worktree with untracked, ignored, committed, or locked state; explicit remove only for registered paths", async (t) => {
  const repo = createRepo(t);
  const base = tempBase(t);
  setWtBase(t, base);
  const baseHead = git(repo, "rev-parse", "HEAD");

  const dirtyWt = await createWorktree({ cwd: repo });
  fs.writeFileSync(path.join(dirtyWt.worktree_path, "src", "new.txt"), "new work\n");
  fs.writeFileSync(path.join(dirtyWt.worktree_path, "README.md"), "changed in worktree\n");
  fs.writeFileSync(path.join(dirtyWt.worktree_path, "ignored.log"), "ignored build\n");
  const dirtyInfo = await inspectWorktree(dirtyWt.worktree_path, baseHead);
  assert.equal(dirtyInfo.dirty, true);
  assert.ok(dirtyInfo.diff_stat.includes("README.md"));
  assert.ok(dirtyInfo.untracked_files.includes("src/new.txt"));
  const keptDirty = await cleanupWorktreeAuto(dirtyWt.worktree_path, baseHead);
  assert.equal(keptDirty.removed, false);
  assert.equal(keptDirty.retained, true);
  assert.equal(fs.existsSync(dirtyWt.worktree_path), true);
  const removedDirty = await removeWorktreeExplicit(dirtyWt.worktree_path, repo);
  assert.equal(removedDirty.removed, true);
  assert.equal(fs.existsSync(dirtyWt.worktree_path), false);

  const committedWt = await createWorktree({ cwd: repo });
  fs.writeFileSync(path.join(committedWt.worktree_path, "README.md"), "root readme changed\n");
  git(committedWt.worktree_path, "add", "README.md");
  git(committedWt.worktree_path, "commit", "-q", "-m", "new commit in worktree");
  const committedInfo = await inspectWorktree(committedWt.worktree_path, baseHead);
  assert.notEqual(committedInfo.head, baseHead);
  assert.equal(committedInfo.clean, false);
  const keptCommit = await cleanupWorktreeAuto(committedWt.worktree_path, baseHead);
  assert.equal(keptCommit.removed, false);
  assert.equal(fs.existsSync(committedWt.worktree_path), true);
  await removeWorktreeExplicit(committedWt.worktree_path, repo);

  const lockedWt = await createWorktree({ cwd: repo });
  git(repo, "worktree", "lock", lockedWt.worktree_path);
  const lockedClean = await cleanupWorktreeAuto(lockedWt.worktree_path, baseHead);
  assert.equal(lockedClean.removed, false);
  assert.match(lockedClean.reason ?? "", /locked/);
  git(repo, "worktree", "unlock", lockedWt.worktree_path);
  await removeWorktreeExplicit(lockedWt.worktree_path, repo);

  const unregistered = path.join(base, "not-registered");
  const refused = await removeWorktreeExplicit(unregistered, repo);
  assert.equal(refused.removed, false);
  assert.match(refused.cleanup_error ?? "", /registered/i);
});

test("inspect fails closed as dirty when git status fails on corrupt index and never auto-removes", async (t) => {
  const repo = createRepo(t);
  const base = tempBase(t);
  setWtBase(t, base);
  const baseHead = git(repo, "rev-parse", "HEAD");

  const corruptIndex = await createWorktree({ cwd: repo });
  const wtGitDir = git(corruptIndex.worktree_path, "rev-parse", "--absolute-git-dir");
  const indexPath = path.join(wtGitDir, "index");
  const originalIndex = fs.readFileSync(indexPath);
  fs.writeFileSync(indexPath, "not a valid git index");
  try {
    const inspected = await inspectWorktree(corruptIndex.worktree_path, baseHead);
    assert.equal(inspected.dirty, true);
    assert.equal(inspected.clean, false);
    const failedInspect = await cleanupWorktreeAuto(corruptIndex.worktree_path, baseHead);
    assert.equal(failedInspect.removed, false);
    assert.equal(failedInspect.retained, true);
    assert.equal(fs.existsSync(corruptIndex.worktree_path), true);
  } finally {
    fs.writeFileSync(indexPath, originalIndex);
  }
  const removed = await removeWorktreeExplicit(corruptIndex.worktree_path, repo);
  assert.equal(removed.removed, true);
});

test("rejects submodules, missing base subdirectories, long paths, paths inside repo, and bad env base", async (t) => {
  const repo = createRepo(t);
  const base = tempBase(t);
  setWtBase(t, base);

  fs.mkdirSync(path.join(repo, "only-in-main"));
  await assert.rejects(createWorktree({ cwd: path.join(repo, "only-in-main") }), /does not exist at baseHead/);
  assert.equal(git(repo, "worktree", "list", "--porcelain").split(/\r?\n/).filter((line) => line.startsWith("worktree ")).length, 1);

  fs.writeFileSync(path.join(repo, ".gitmodules"), '[submodule "x"]\n\tpath = x\n\turl = https://example.invalid/x.git\n');
  git(repo, "add", ".gitmodules");
  git(repo, "commit", "-q", "-m", "add submodule marker");
  await assert.rejects(createWorktree({ cwd: repo }), /gitmodules|submodule/i);

  const cleanRepo = createRepo(t);
  setWtBase(t, path.join(cleanRepo, "inside-base"));
  await assert.rejects(createWorktree({ cwd: cleanRepo }), /outside the repository/i);
  assert.equal(fs.existsSync(path.join(cleanRepo, "inside-base")), false);

  const longBase = path.join(base, "x".repeat(180));
  setWtBase(t, longBase);
  await assert.rejects(createWorktree({ cwd: cleanRepo }), /too long/i);
});
