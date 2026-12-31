#!/bin/sh
# Push scan for private content (scripts/_lib/private-content.mjs --push): run
# by the command of the config hook `private-content-push`, which runs before
# the hooks folder's own pre-push on every push, from the main folder or any
# worktree. Git passes the remote's name and URL as arguments and the ref lines
# on stdin; node, which this file starts, reads them. This file's name matches
# no git hook, so the hooks folder never runs it on its own.
# Register once per clone: the `git config` lines under "Push scan setup" in
# scripts/README.md.
#
# Unlike .githooks/pre-push and the pre-commit step, a missing node refuses the
# push, with one line on stderr: a push is the last check before content goes
# public, so a scan that cannot run must not pass.
#
# What runs is the push scan as refs/remotes/origin/main holds it, read from
# git's objects, so nothing on any checkout's disk (the main folder's branch,
# an edit, a local commit, a lag behind origin/main) changes which scan runs:
# an edit outside a pushed commit changes no push. The registered command
# resolves the ref to one commit, runs this file as that commit holds it and
# passes the commit first (--scan-commit <sha>). This file reads the other scan
# files (SCAN_FILES: this file, the scanner and every local module the scanner
# imports) from that same commit into a temp folder of its own, and runs the
# scanner from there. One commit for every file, so a fetch or another
# session's push that moves the ref mid-push cannot pair one version's wrapper
# with another's scanner. Without --scan-commit (the command registered before
# 2026-12-23, which runs the main folder's copy of this file from disk) it
# resolves the ref itself, once. Either way it never reads or writes beside
# itself: under the old command, this file is the main folder's own copy.
#
# The reads are `cat-file blob` (no textconv, no filter) with
# --no-replace-objects, as the scanner reads what a push sends, so a local
# replace ref cannot swap the code that runs. They catch a mistake, not a
# session set on getting around them: moving refs/remotes/origin/main by hand
# points the scan at other code. A test in
# scripts/_lib/private-content.hook.test.mjs fails when the scanner imports a
# local module that is not on the list below, which would be missing from the
# temp folder.
#
# After the reads it also refuses the push unless core.hooksPath names the
# hooks folder (.githooks) of the pushing worktree or of the main folder: see
# the comment above that check.
SCAN_FILES='.githooks/private-content-push.sh scripts/_lib/private-content.mjs scripts/_lib/git-run.mjs scripts/_lib/ignored-adds.mjs'

command -v node >/dev/null 2>&1 || { echo 'pre-push: node not found, private-content push scan cannot run, push refused' >&2; exit 1; }

# One refusal line on stderr, then exit 1. printf, not echo: a value in the line
# may hold a backslash, which some shells' echo reads as an escape.
refuse() {
  printf 'pre-push: push refused: %s\n' "$1" >&2
  exit 1
}

# A read that fails refuses too: a scan that cannot be read must not pass.
# git's own message, when there is one, is on stderr above this line.
read_failed='the push scan could not be read from origin/main (any message from git is above); run git fetch origin, then push again'

# git in the main folder, as from a plain shell there. A hook inherits the
# variables that tie git to one repository (GIT_DIR names the pushing worktree's
# admin folder, GIT_INDEX_FILE its index), which would aim -C at the wrong
# repository: the set that scripts/_lib/git-run.mjs strips (LOCAL_ENV_VARS).
# core.fsmonitor is off: the main folder's setting could run a command that
# hangs the push or reads the ref lines on stdin that are for the scanner.
# stdin is /dev/null as well, a second guard.
main_git() (
  unset GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS \
    GIT_CONFIG_COUNT GIT_OBJECT_DIRECTORY GIT_DIR GIT_WORK_TREE \
    GIT_IMPLICIT_WORK_TREE GIT_GRAFT_FILE GIT_INDEX_FILE GIT_NO_REPLACE_OBJECTS \
    GIT_REPLACE_REF_BASE GIT_PREFIX GIT_SHALLOW_FILE GIT_COMMON_DIR
  exec git -c core.fsmonitor=false -C "$main_dir" "$@" </dev/null
)

# The commit to read: the one after --scan-commit, which only the registered
# command passes, always as the first two arguments; else origin/main.
if [ "$1" = --scan-commit ]; then
  if [ $# -lt 2 ] || [ -z "$2" ]; then
    refuse "$read_failed"
  fi
  scan_rev="$2^{commit}"
  shift 2
else
  scan_rev='refs/remotes/origin/main^{commit}'
fi

# The main folder: the parent of the common dir, which every linked worktree
# shares with it. Read with the hook's own environment, which names the
# pushing repository. This assumes the common dir is <main folder>/.git, as
# in a clone made without --separate-git-dir.
common_dir="$(git rev-parse --path-format=absolute --git-common-dir </dev/null)" ||
  refuse "$read_failed"
main_dir="${common_dir%/*}"

scan_commit="$(main_git --no-replace-objects rev-parse --verify --quiet "$scan_rev")" ||
  refuse "$read_failed"

# The scan files other than this one, into a temp folder that the trap removes
# when the shell exits, on a refusal and on an interrupt too. node runs as a
# child, not with exec, so the shell is still there to run it. The names are
# fixed, with no space or glob character: SCAN_FILES is split on purpose.
# Parameter expansion, not dirname, and one mkdir per folder: each process
# costs tens of milliseconds on Git for Windows, on every push. The traps are
# set before mktemp, so an interrupt from the moment scan_dir holds the
# folder's name leaves no folder behind. Until then scan_dir is empty (cleared
# here, so a value from the environment never reaches rm) and the EXIT trap
# removes nothing.
scan_dir=
trap '[ -z "$scan_dir" ] || rm -rf -- "$scan_dir"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if ! scan_dir="$(mktemp -d)" || [ -z "$scan_dir" ]; then
  refuse "$read_failed"
fi
for file in $SCAN_FILES; do
  case $file in
    .githooks/private-content-push.sh) continue ;;
  esac
  dir="$scan_dir/${file%/*}"
  [ -d "$dir" ] || mkdir -p -- "$dir" || refuse "$read_failed"
  main_git --no-replace-objects cat-file blob "$scan_commit:$file" >"$scan_dir/$file" ||
    refuse "$read_failed"
done

# The hooks folder. With core.hooksPath unset, or set to another folder, git runs
# nothing in .githooks: no commit gate, no private-content check on commits, no
# nightly or uw-stream push window, no full-gate push check. Nothing says so,
# because the hook that would is one of them. This file runs from a config
# hook, so it still runs,
# and the push is refused unless core.hooksPath resolves to the .githooks folder
# of the pushing worktree or of the main folder. The value is read with plain
# git, in the pushing repository and with the hook's environment, not through
# main_git: the value that counts is the one this push's git used, a
# one-command override included. git resolves a relative value against the
# pushing worktree's top level, which is the hook's working directory (git runs
# every hook there), so it is resolved here against the working directory too.
# The folders are compared by physical path. A value that is empty or names no
# folder is refused: git finds no hooks there either. stdin is /dev/null for
# the git call, as in main_git: the ref lines on it are for the scanner.
# --type=path: git expands a leading ~/ in this value, so the check does too.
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
hooks_off='git runs none of the hooks in .githooks (the commit gate, the private-content commit check, the nightly and uw-stream push windows, the full-gate push check)'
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
main_folder="$(physical_dir "$main_dir")"
if [ -n "$windows_sh" ]; then
  hooks_dir="$(printf '%s' "$hooks_dir" | tr '[:upper:]' '[:lower:]')"
  worktree_top="$(printf '%s' "$worktree_top" | tr '[:upper:]' '[:lower:]')"
  main_folder="$(printf '%s' "$main_folder" | tr '[:upper:]' '[:lower:]')"
fi
case $hooks_dir in
  "$worktree_top/.githooks" | "$main_folder/.githooks") ;;
  *) refuse "$hooks_elsewhere" ;;
esac

node "$scan_dir/scripts/_lib/private-content.mjs" --push "$1"
exit "$?"
