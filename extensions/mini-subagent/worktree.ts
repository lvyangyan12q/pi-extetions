export {
  WORKTREE_ENV,
  PI_BOT_WORKTREE_ENV,
  createWorktree,
  getWorktreeBaseForTest,
  inspectWorktree,
  cleanupWorktreeAuto,
  removeWorktreeExplicit,
} from "../_shared/worktree.ts";

export type {
  WorktreeInfo,
  WorktreeInspection,
  CreatedWorktree,
  WorktreeCleanupResult,
} from "../_shared/worktree.ts";
