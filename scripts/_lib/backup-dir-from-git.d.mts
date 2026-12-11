/**
 * Types for scripts/_lib/backup-dir-from-git.mjs, so a TypeScript script can
 * use it (scripts/_lib/index-candle-history.ts). Keep in step with the module.
 */

/**
 * The main checkout's backup folder (docs/tmp/spx-candle-repair/), found
 * through git from `startDir`, a folder inside this checkout or one of its
 * worktrees. Throws a GitError when git cannot run there.
 */
export function backupDirFromGit(startDir: string): string;
