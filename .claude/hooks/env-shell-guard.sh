#!/bin/bash
# PreToolUse hook (Bash and PowerShell tools) — makes shell commands that WRITE
# a .env secrets file ASK for the user's approval. Reading one stays silent.
# Configured in .claude/settings.json with "onFailure": "block":
#   matcher "Bash|PowerShell", NO "if" filter — it runs on every shell command.
# If this script ever fails to start (missing file, bad shebang, broken bash),
# onFailure "block" blocks EVERY Bash/PowerShell call; recover by fixing or
# reverting this file (or settings.json) with the Edit/Write tools.
#
# Why: the Edit/Write permission rules and env-guard.sh don't see shell
# writes, so `echo X >> .env.local` would otherwise go straight through.
#
# Why no `if`: Claude Code's Bash `if` matcher compares the command with its
# redirects stripped. Headless probe 2026-10-26: `echo PROBE >> x.env.local`
# logged `Skipping hook due to if condition "Bash(*.env*)" not matching` (same
# for "Bash(*env*)"), while `echo PROBE | tee -a x.env.local` matched and
# asked. So the gate lives here: the first lines are a bash-only fast exit for
# any payload that mentions neither ".env" nor a vercel pull (~85 ms, no
# python, before _hook-lib.sh and env-shell-guard.py are loaded — a broken lib
# or .py can only affect .env commands). Commands that hide ".env" from the raw text (.e"n"v, $'\x2e'env,
# string concatenation) pass the fast exit by design; that is the trade-off.
# An empty/unreadable payload has no ".env" in it, so it exits silently too.
#
# How: ONE python call, env-shell-guard.py next to this file, gets the raw
# payload on stdin (never argv: see _hook-lib.sh note 3), parses it, and lists
# WRITE targets for bash to classify with env_secret_path / env_template_path
# (_hook-lib.sh) — the same rule env-guard.sh uses, so the guards can't drift.
# It is a file, not `python3 -c`, because the program is over Windows'
# 32,767-char command line ("Argument list too long" would turn every .env
# command into the "could not read" ask). `-I` keeps the cwd, the script dir
# and user site-packages off sys.path: under -c, sys.path[0] is the cwd, so a
# json.py or shlex.py in the directory a command runs from would be imported.
#   Bash tool: heredoc bodies are cut out first (kept for interpreters), then
#   shlex (punctuation_chars) splits subcommands on ; && || | & ( ) newline:
#     redirections > >> >| &> &>> <> N> (also attached: >file, 2>file)
#     tee  truncate  touch  rm  unlink  shred  dd of=  sed -i  perl -i
#     gawk -i inplace  curl -o/-O  wget -O/URL  vercel env pull [file]
#     cp/mv/ln/install/rsync DEST (+ DEST/<src> when DEST is a dir, MSYS
#       /f/... dirs included), and a SECRET source copied onto a template
#     xargs CMD / find -exec CMD, recursively; bash/sh/zsh/dash -c and eval,
#       recursively on the inline string
#     python/py/node/deno/bun/ruby/perl/php inline code (-c/-e/-r/eval/-,
#       heredoc, herestring): asks when the code writes and names a secret
#     cmd /c: recursively; cmd builtins copy/xcopy/move/ren/rename DEST and
#       del/erase operands; powershell/pwsh -c/-Command/-EncodedCommand: the
#       PowerShell rule below on the inline (decoded) code
#     robocopy SRC DST FILE…: the FILE names (and /IF names) land in DST
#     git mv SRC… DEST (all of them), git rm PATHS, git checkout … [--]
#       PATHS, git restore [--source REF] PATHS, git checkout-index PATHS,
#       git clean [-e PAT] PATHS, git stash [push] [-m MSG] [--] PATHS
#       (globals -C -c --git-dir --work-tree --namespace --config-env
#       --attr-source --super-prefix take a value)
#   PowerShell tool (coarse, owner's choice 2026-10-26; no target binding):
#     text with ANY write-capable construct makes EVERY .env name in it a
#     target, so it asks when one is a secret (nested pwsh -c code: every
#     .env name in the whole tool command). Smart quotes/dashes are read as
#     ' " - first, as PowerShell 5.1 does. Constructs, outside quoted
#     strings and comments (a "…" string with $( … ) counts as code):
#       - a full cmdlet name anywhere: Set/Add/Clear-Content Out-File
#         Tee-Object New/Set/Clear-Item Copy/Move/Rename/Remove-Item Export-*
#         Expand/Compress-Archive Start-Process Start-BitsTransfer
#         Start-Transcript Invoke-Expression Invoke-Command Add-Type
#         Set/New/Import-Alias
#       - at command position (statement/pipeline start, after ( $( { = &
#         .), Module\ or path prefix and .exe allowed: aliases sc ac clc tee
#         ni si cli cp cpi copy mv mi move ren rni ri rm rmdir rd del erase
#         epcsv epal saps start iex icm sal nal ipal, shells cmd bash sh zsh
#         dash ksh wsl pwsh powershell, robocopy xcopy, git mv/rm/checkout/
#         checkout-index/restore/clean/stash (subcommand within 256 chars)
#       - a redirect (> >> N> *>; not 2>&1, > $null or >> $null), -OutFile,
#         & / . on any operand (block, $var, string, script or exe path)
#     and, anywhere in the text: [IO.File]::Write*/Append*/Copy/Move/Delete/
#     Replace/Create*/Open*/Encrypt/Decrypt (also ::'Name', ::"Name",
#     ::$name, $type::…),
#     [IO.Directory]::Move/Delete, VisualBasic FileSystem::Copy/Move/Delete/
#     Rename/Write*, StreamWriter/FileStream/BinaryWriter/XmlWriter,
#     Scripting.FileSystemObject, ADODB.Stream, .Delete( .CopyTo( .MoveTo(
#     .Replace( .OpenWrite( .Save( .SaveAs( .Invoke( .AddScript(
#     .DeleteFile( … , % Delete, [scriptblock]::Create, InvokeScript, a
#     splatted OutFile =, $PSDefaultParameterValues. A .env name next to a
#     * or ? (*.env.example) is a glob that may match a secret: it asks.
#     So `Add-Content notes.md 'see .env.local'` asks; Get-Content,
#     Test-Path, Select-String, Get-ChildItem -Filter … stay silent, and so
#     does text that names only templates. Then the shell walker runs over
#     the same text (escape off, structural asks off except inside a nested
#     bash -c / pwsh -c) to collect explicit targets of external commands
#     (vercel env pull, python -c, cp/mv, cmd /c …).
# Unresolvable targets: classified by basename ("$TMP/x.txt" is fine); only a
# basename with $ ` * ? [ { (after {a,b} expansion) is unresolved, and that
# asks if the command mentions ".env". So does a command shlex can't parse.
# A payload that mentions ".env" but has no readable command → a static
# "could not read" ask, and so does a python crash. Missing lib or .py /
# timeout → onFailure "block" (exit 1, for .env-mentioning commands only).
#
# "Ask" = exit 0 with a static PreToolUse permissionDecision JSON on stdout.
# Requires bash >= 4 (${var,,}).

# Fast exit: bash only, before the lib or python. The whole hook payload is
# checked (command, description, cwd…), lowercased, so ".ENV" counts too.
INPUT=$(cat)
LC_INPUT="${INPUT,,}"
[[ "$LC_INPUT" == *.env* || "$LC_INPUT" == *"env pull"* \
  || "$LC_INPUT" == *"vercel pull"* || "$LC_INPUT" == *"vc pull"* ]] || exit 0

set -euo pipefail

ASK='{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"env-shell-guard: this command writes a .env secrets file — needs your approval"}}'
ASK_UNREADABLE='{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"env-shell-guard: could not read the command — needs your approval"}}'

ask() { printf '%s\n' "$ASK"; exit 0; }

HOOK_DIR=$(dirname "$0")
# shellcheck source=_hook-lib.sh
source "$HOOK_DIR/_hook-lib.sh"

# A missing program is a broken install, like a missing lib: exit 1 so
# onFailure "block" stops the command (a plain command never gets here).
GUARD_PY="$HOOK_DIR/env-shell-guard.py"
if [[ ! -r "$GUARD_PY" ]]; then
  printf 'env-shell-guard: %s is missing or unreadable\n' "$GUARD_PY" >&2
  exit 1
fi

# stdout of env-shell-guard.py: NUL-separated records (see its docstring).
# No MSYS2_ARG_CONV_EXCL: MSYS should turn a /f/... script path into F:/...
RECS=()
while IFS= read -r -d '' rec; do
  RECS+=("$rec")
done < <(printf '%s' "$INPUT" | python3 -I -S -X utf8 "$GUARD_PY" 2>/dev/null || true)

case "${RECS[0]:-}" in
  OK) ;;
  ASK) ask ;;
  *) printf '%s\n' "$ASK_UNREADABLE"; exit 0 ;;   # NOCMD, or python failed
esac

for rec in "${RECS[@]:1}"; do
  case "$rec" in
    T*)
      if env_secret_path "${rec#T}"; then ask; fi
      ;;
    P*)
      pair="${rec#P}"
      if env_template_path "${pair#*$'\x01'}" && env_secret_path "${pair%%$'\x01'*}"; then
        ask
      fi
      ;;
  esac
done

exit 0
