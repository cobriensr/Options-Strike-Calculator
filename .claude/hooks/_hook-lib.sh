#!/bin/bash
# Shared helpers for this repo's Claude Code hooks. Sourced, not executed.
#
# 1. Plain stdout on exit 0 reaches Claude only for UserPromptSubmit,
#    UserPromptExpansion, SessionStart and PostModelSwitch. PostToolUse must
#    print hookSpecificOutput.additionalContext JSON (emit_context). The
#    PreToolUse guards (env-guard.sh, env-shell-guard.sh) print a static
#    hookSpecificOutput.permissionDecision "ask" JSON and exit 0; they don't
#    block via stderr + exit 2 (that path is left to onFailure "block").
# 2. On Windows, tool_input.file_path arrives with backslashes, so */src/*-style
#    globs never match. hook_file_path normalizes it to forward slashes.
# 3. Data goes to python on stdin, never argv/env: Git Bash (MSYS) rewrites
#    argv/env values that start with "/" into Windows paths.
# 4. Every python except market-hours.sh runs as python3 -I -S -X utf8. Bare
#    -c / - put the session cwd first on sys.path, so a planted json.py there
#    would run; -I (isolated) drops cwd, user site-packages and PYTHON* env
#    vars. -I still runs the global site-packages .pth files
#    (pip_system_certs.pth alone costs ~450 ms per start); -S skips them, so
#    these hooks may import only the stdlib. market-hours.sh keeps site
#    (python3 -I -X utf8): zoneinfo on Windows needs the tzdata package from
#    there. -I also drops PYTHONUTF8, so -X utf8 keeps text I/O UTF-8.

# Read the hook JSON on stdin; print tool_input.file_path with "\" -> "/".
# Prints an empty string on any parse error (empty stdin, bad JSON, wrong shape).
# Writes UTF-8 bytes, so a path outside the console code page can't fail to encode.
hook_file_path() {
  python3 -I -S -X utf8 -c '
import json, sys
try:
    d = json.loads(sys.stdin.buffer.read())
    p = d.get("tool_input", {}).get("file_path", "") or ""
    sys.stdout.buffer.write(str(p).replace("\\", "/").encode("utf-8"))
except Exception:
    pass
' 2>/dev/null || true
}

# env_template_path <path>: succeeds when the lowercased basename is one of the
# allow-listed, secret-free templates: .env.example .env.template .env.sample
env_template_path() {
  local lc="${1,,}"
  lc="${lc//\\//}"
  case "${lc##*/}" in
    .env.example|.env.template|.env.sample) return 0 ;;
  esac
  return 1
}

# env_secret_path <path>: succeeds when the path names a .env secrets file.
# The ONE rule both env guards use (env-guard.sh for Edit/Write paths,
# env-shell-guard.sh for shell write targets), on the lowercased basename:
#   not secret  .env.example  .env.template  .env.sample
#   not secret  ends in .ts .tsx .js .jsx .mjs .cjs .py .md  (code/docs)
#   secret      anything else matching *.env*
#               (.env, .env.local, prod.env.local, foo.env, .envrc)
# Pure bash, no python, so env-guard still works when python is broken.
env_secret_path() {
  env_template_path "$1" && return 1
  local lc="${1,,}"
  lc="${lc//\\//}"
  local b="${lc##*/}"
  case "$b" in
    *.ts|*.tsx|*.js|*.jsx|*.mjs|*.cjs|*.py|*.md) return 1 ;;
  esac
  [[ "$b" == *.env* ]]
}

# Print the git toplevel of the repo containing file "$1" (so worktrees resolve
# to their own root, whatever the session cwd). Falls back to
# $CLAUDE_PROJECT_DIR, then $PWD, e.g. for a Write into a not-yet-created dir.
# Output uses forward slashes.
hook_project_root() {
  local fp="${1:-}" root=""
  if [ -n "$fp" ]; then
    root=$(git -C "$(dirname "$fp")" rev-parse --show-toplevel 2>/dev/null || true)
  fi
  [ -z "$root" ] && root="${CLAUDE_PROJECT_DIR:-$PWD}"
  printf '%s' "${root//\\//}"
}

# Print the PostToolUse additionalContext JSON for "$1". No-op when empty.
# The message goes to python on stdin (see note 3), so a message starting with
# "/" (e.g. "/api/cron/foo ...") arrives unmangled; quotes need no escaping.
emit_context() {
  local msg="${1:-}"
  [ -z "$msg" ] && return 0
  printf '%s' "$msg" | python3 -I -S -X utf8 -c '
import json, sys
msg = sys.stdin.buffer.read().decode("utf-8")
print(json.dumps({"hookSpecificOutput": {
    "hookEventName": "PostToolUse",
    "additionalContext": msg,
}}))
'
}
