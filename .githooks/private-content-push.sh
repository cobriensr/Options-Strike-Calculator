#!/bin/sh
# Push scan for private content (scripts/_lib/private-content.mjs --push): the
# command of the config hook `private-content-push`, which runs before the
# hooks folder's own pre-push on every push, from the main folder or any
# worktree. Git passes the remote's name as $1 and the ref lines on stdin;
# exec passes them through to the node script. This file's name matches no git
# hook, so the hooks folder never runs it on its own.
# Register once per clone: the `git config` lines under "Push scan setup" in
# scripts/README.md.
#
# Unlike .githooks/pre-push and the pre-commit step, a missing node refuses the
# push, with one line on stderr: a push is the last check before content goes
# public, so a scan that cannot run must not pass.
#
# The registered command runs the main folder's copy of this file, so every
# push runs the scan files as they sit on disk there. Before node starts, this
# file refuses the push unless the main folder is on main and its scan files
# (SCAN_FILES: this file, the scanner and every local module the scanner
# imports) equal the ones in refs/remotes/origin/main. The check is here, in
# shell, and not in the scanner, so an edit to the scanner cannot also remove
# it. It catches a mistake, not a session set on getting around it. Change the
# push scan only in a worktree and land it on main from there: a push that
# changes it runs the old copy, which still equals origin/main, and the main
# folder is then fast-forwarded. A test in
# scripts/_lib/private-content.hook.test.mjs fails when the scanner imports a
# local module that is not on the list below.
#
# After those checks it also refuses the push unless core.hooksPath names the
# hooks folder (.githooks) of the pushing worktree or of the main folder: see
# the comment above that check.
SCAN_FILES='.githooks/private-content-push.sh scripts/_lib/private-content.mjs scripts/_lib/git-run.mjs'

command -v node >/dev/null 2>&1 || { echo 'pre-push: node not found, private-content push scan cannot run, push refused' >&2; exit 1; }

# One refusal line on stderr, then exit 1. printf, not echo: a value in the line
# may hold a backslash, which some shells' echo reads as an escape.
refuse() {
  printf 'pre-push: push refused: %s\n' "$1" >&2
  exit 1
}

# git in the main folder, as from a plain shell there. A hook inherits the
# variables that tie git to one repository (GIT_DIR names the pushing worktree's
# admin folder, GIT_INDEX_FILE its index), which would aim -C at the wrong
# repository: the set that scripts/_lib/git-run.mjs strips (LOCAL_ENV_VARS).
# core.fsmonitor is off: the main folder's setting could run a command that
# hangs the push, vouches for an edited file, or reads the ref lines on stdin
# that are for the scanner. stdin is /dev/null as well, a second guard.
main_git() (
  unset GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS \
    GIT_CONFIG_COUNT GIT_OBJECT_DIRECTORY GIT_DIR GIT_WORK_TREE \
    GIT_IMPLICIT_WORK_TREE GIT_GRAFT_FILE GIT_INDEX_FILE GIT_NO_REPLACE_OBJECTS \
    GIT_REPLACE_REF_BASE GIT_PREFIX GIT_SHALLOW_FILE GIT_COMMON_DIR
  exec git -c core.fsmonitor=false -C "$(dirname "$0")/.." "$@" </dev/null
)

# A git that fails refuses too: a check that cannot run must not pass. git's
# own message is on stderr, above this line.
git_failed='git failed while the push scan compared the main folder with origin/main (its message is above); fix that in the main folder, then push again'

# Exit 1 is a detached HEAD, with no output (-q).
head_ref="$(main_git symbolic-ref -q HEAD)"
case $? in
  0 | 1) ;;
  *) refuse "$git_failed" ;;
esac
if [ "$head_ref" != refs/heads/main ]; then
  on="${head_ref#refs/heads/}"
  refuse "the main folder is on ${on:-a detached HEAD}, not on main, and every push runs its copy of the push scan; put the main folder back on main (change the push scan only in a worktree)"
fi

# The working tree against the commit, so an edit, a staged one, a local commit
# not on origin/main and a deleted file all differ. Exit 1: some do. The
# names are fixed, with no space or glob character: SCAN_FILES is split on purpose.
# shellcheck disable=SC2086
differing="$(main_git diff --no-ext-diff --no-textconv --exit-code --name-only refs/remotes/origin/main -- $SCAN_FILES)"
case $? in
  0) ;;
  1)
    names="$(printf '%s\n' "$differing" | tr '\n' ' ')"
    # Behind, not edited: the scan files equal HEAD, and HEAD is an ancestor of
    # origin/main (a change to them has landed and the main folder is not yet
    # fast-forwarded). The fix is a fast-forward, not putting files back, which
    # would leave staged changes that stop the after-push fast-forward. Any
    # other answer of the two probes, a git failure included, is a difference.
    # shellcheck disable=SC2086
    if main_git diff --no-ext-diff --no-textconv --quiet HEAD -- $SCAN_FILES &&
      main_git merge-base --is-ancestor HEAD refs/remotes/origin/main; then
      refuse "the main folder is behind origin/main on the push scan (${names% }); fast-forward it (git merge --ff-only origin/main in the main folder; the after-push hook does this after a Claude push), then push again"
    fi
    refuse "the push scan in the main folder differs from origin/main (${names% }); put those files back as origin/main has them (change the push scan only in a worktree)"
    ;;
  *) refuse "$git_failed" ;;
esac

# The hooks folder. With core.hooksPath unset, or set to another folder, git runs
# nothing in .githooks: no commit gate, no private-content check on commits, no
# nightly push window. Nothing says so, because the hook that would is one of
# them. This file is a config hook, so it still runs, and the push is refused
# unless core.hooksPath resolves to the .githooks folder of the pushing worktree
# or of the main folder. The value is read with plain git, in the pushing
# repository and with the hook's environment, not through main_git: the value
# that counts is the one this push's git used, a one-command override included.
# git resolves a relative value against the pushing worktree's top level, which
# is the hook's working directory (git runs every hook there), so it is resolved
# here against the working directory too. The folders are compared by physical
# path. A value that is empty or names no folder is refused: git finds no hooks
# there either. stdin is /dev/null for the git call, as in main_git: the ref
# lines on it are for the scanner. --type=path: git expands a leading ~/ in this
# value, so the check does too.
#
# On Git for Windows (uname -s says MINGW or MSYS) two things differ between
# this shell and git.exe, which finds the hooks:
#  - a value that starts with / is a folder to this shell (/tmp/x, /f/dev/x)
#    and a folder at the root of the current drive to git.exe, where it finds
#    no hooks. It is refused before any folder is resolved, or it would pass.
#    A //server/share value starts with / too, so it is refused as well.
#  - NTFS ignores letter case, so git.exe finds hooks in a folder named in
#    another case, while pwd -P keeps the case as typed: the paths are compared
#    with ASCII letters lowercased there (tr folds no other letters, so a
#    non-ASCII letter typed in another case is still refused).
hooks_off='git runs none of the hooks in .githooks (the commit gate, the private-content commit check, the nightly push window)'
hooks_fix='run git config core.hooksPath .githooks in the main folder; commits made while it was off skipped those hooks, so check them before pushing again'

# The physical path of the folder $1 names, from the current directory; nothing
# when there is none. CDPATH is unset because cd would print a folder it finds
# through it.
physical_dir() (
  unset CDPATH
  cd -- "$1" 2>/dev/null && pwd -P
)

# Exit 1 is no value at all.
hooks_path="$(git config --type=path --get core.hooksPath </dev/null)"
case $? in
  0 | 1) ;;
  *) refuse 'git failed while the push scan read core.hooksPath (its message is above); fix that, then push again' ;;
esac
[ -n "$hooks_path" ] || refuse "core.hooksPath is not set, so $hooks_off; $hooks_fix"
hooks_elsewhere="core.hooksPath is '$hooks_path', not the .githooks folder of this worktree or of the main folder, so $hooks_off; $hooks_fix"
case "$(uname -s)" in MINGW* | MSYS*) windows_sh=1 ;; *) windows_sh= ;; esac
if [ -n "$windows_sh" ]; then
  case $hooks_path in
    /*) refuse "$hooks_elsewhere" ;;
  esac
fi
hooks_dir="$(physical_dir "$hooks_path")"
worktree_top="$(pwd -P)"
main_folder="$(physical_dir "$(dirname "$0")/..")"
if [ -n "$windows_sh" ]; then
  hooks_dir="$(printf '%s' "$hooks_dir" | tr '[:upper:]' '[:lower:]')"
  worktree_top="$(printf '%s' "$worktree_top" | tr '[:upper:]' '[:lower:]')"
  main_folder="$(printf '%s' "$main_folder" | tr '[:upper:]' '[:lower:]')"
fi
case $hooks_dir in
  "$worktree_top/.githooks" | "$main_folder/.githooks") ;;
  *) refuse "$hooks_elsewhere" ;;
esac

exec node "$(dirname "$0")/../scripts/_lib/private-content.mjs" --push "$1"
