#!/bin/bash
# PostToolUse hook (Bash and PowerShell tools): after a shell command that ran
# `git push`, fast-forward the main folder ($CLAUDE_PROJECT_DIR, the shared
# checkout) to origin/main, then start the deps sync there.
# Register it in .claude/settings.json (hooks.PostToolUse): matcher
# "Bash|PowerShell", NO "if" filter (a push often sits after `cd ... &&`),
# "async": true, timeout 60. Owner decision 2026-11-15 ("Update now + hook").
#
# Why: every session works in its own worktree and publishes with
# `git push origin HEAD:main`, which moves GitHub's main but never the main
# folder's files. The main folder once fell hundreds of commits behind, so
# anything started from it (npm run dev, scripts, dry runs, against the
# production DATABASE_URL in .env.local) ran days-old code, and
# scripts/prune-merged-worktrees.mjs judged almost every worktree unmerged.
# And a fast-forward moves package-lock.json but not node_modules, which every
# worktree shares: that once left the main folder's install a major SDK
# version behind, hence the sync step below.
#
# How:
# - One bash glob on the raw payload for `git` and then `push`; anything else
#   exits here. A false match is harmless: the steps below are a no-op unless
#   origin/main is ahead.
# - No fetch: a successful push already moves the local origin/main ref. A
#   failed push leaves it where it was, so nothing happens.
# - Updates only when the main folder is on branch main, its tracked files are
#   clean (untracked files are fine: git refuses a fast-forward that would
#   overwrite one), no merge is in progress, and main is an ancestor of
#   origin/main. `git merge --ff-only` then cannot rewrite or lose anything.
# - Two sessions pushing at once: git's index.lock lets one through; the other
#   fails harmlessly and the next push catches up.
# - After a successful fast-forward only (not after a skip, and not when main
#   was already current): start the sync, `node "$ROOT/scripts/sync-deps.mjs"
#   --detach --log "$LOG"`. It checks node_modules against package-lock.json
#   (about 8 ms when in step) and, when stale, queues on both gate locks, the
#   main lock and then the small lane, and runs `npm ci` (about 4 minutes).
#   `--detach` makes it start itself in the background, output appended to this
#   log, and return at once: the hook is async with a 60 s timeout, so it must
#   not wait, and a later kill of its process tree must not reach the sync.
#   The script is always $ROOT's, by absolute path. The hook runs in the
#   session's folder, often a worktree, and a relative scripts/sync-deps.mjs
#   would start the worktree's copy, which would sync the worktree, refuse its
#   junction and never touch the main folder. A missing script or a launch that
#   fails adds one `sync not started` line; the exit stays 0 and the lines
#   above stay as they are.
# - Async, so a push never waits on it. Each run that updates, or that skips
#   for a reason other than "already current", appends one line to
#   .claude/main-ff.log. A run that updates adds more to the same file: the
#   detached sync's own `sync-deps:` lines (and npm's own output, which has no
#   timestamp, when it installs), or, when it cannot start the sync, one `sync
#   not started` line. Always exits 0.
# - Test: node --test .claude/hooks/tests/main-ff-after-push.test.mjs

INPUT=$(cat)
[[ "$INPUT" == *git*push* ]] || exit 0

ROOT="${CLAUDE_PROJECT_DIR:-}"
[[ -n "$ROOT" && -d "$ROOT/.git" ]] || exit 0
LOG="$ROOT/.claude/main-ff.log"
log() { printf '%s %s\n' "$(date '+%F %T')" "$1" >> "$LOG" 2>/dev/null; }

g() { git -C "$ROOT" "$@"; }

# Start the deps sync in the main folder, detached. Never fails the hook.
start_sync() {
  local script="$ROOT/scripts/sync-deps.mjs" out
  if [[ ! -f "$script" ]]; then
    log "sync not started: $script not found"
    return 0
  fi
  out=$(node "$script" --detach --log "$LOG" </dev/null 2>&1) || {
    out=${out//$'\n'/ }
    log "sync not started: ${out:0:300}"
  }
  return 0
}

branch=$(g symbolic-ref --quiet --short HEAD 2>/dev/null) || { log "skip: main folder HEAD is detached"; exit 0; }
[[ "$branch" == "main" ]] || { log "skip: main folder is on $branch, not main"; exit 0; }

before=$(g rev-parse --quiet --verify main 2>/dev/null) || exit 0
target=$(g rev-parse --quiet --verify origin/main 2>/dev/null) || exit 0
[[ "$before" == "$target" ]] && exit 0

if ! g merge-base --is-ancestor main origin/main 2>/dev/null; then
  log "skip: main (${before:0:8}) is not an ancestor of origin/main (${target:0:8})"
  exit 0
fi
if g rev-parse --quiet --verify MERGE_HEAD >/dev/null 2>&1; then
  log "skip: a merge is in progress in the main folder"
  exit 0
fi
if ! g diff --quiet 2>/dev/null || ! g diff --cached --quiet 2>/dev/null; then
  log "skip: main folder has uncommitted changes to tracked files"
  exit 0
fi

if out=$(g merge --ff-only --quiet origin/main 2>&1); then
  log "updated main ${before:0:8}..${target:0:8} ($(g rev-list --count "$before..$target") commits)"
  start_sync
else
  log "skip: fast-forward failed: ${out//$'\n'/ }"
fi
exit 0
