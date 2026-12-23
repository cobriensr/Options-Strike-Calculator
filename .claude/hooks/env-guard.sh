#!/bin/bash
# PreToolUse hook — makes edits to .env files ASK for the user's approval.
# Configured twice in .claude/settings.json, each with "onFailure": "block":
#   matcher "Edit"  →  "if": "Edit(//**/*.env*)"
#   matcher "Write" →  "if": "Write(//**/*.env*)"
#
# Classifies the path with env_secret_path (_hook-lib.sh), the one rule shared
# with env-shell-guard.sh, on the lowercased basename:
#   silent (exit 0)  .env.example  .env.template  .env.sample
#   silent (exit 0)  ends in .ts .tsx .js .jsx .mjs .cjs .py .md  (code/docs)
#   ask              anything else matching *.env*
#                    (.env, .env.local, prod.env.local, foo.env, .envrc)
# so "process.env.ts" passes silently and ".ENV.LOCAL" asks. Erring wide is
# cheap: a false positive costs one prompt, a miss lets a secrets edit through.
#
# "Ask" = exit 0 with a static PreToolUse permissionDecision JSON on stdout.
# The strings are literals (no python, no interpolated path) so the ask still
# works when python is broken; the permission prompt already shows the path.
#
# Fails closed, never open:
#   - payload unreadable / no file_path  →  the same static ask JSON
#     (the `if` filter only lets .env-looking paths reach this script)
#   - crash, missing _hook-lib.sh, timeout  →  onFailure "block" treats it
#     as exit 2, so the tool call is blocked
# Requires bash >= 4 (${var,,}).

set -euo pipefail

ASK_ENV='{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"env-guard: this is a .env secrets file — needs your approval"}}'
ASK_UNREADABLE='{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"env-guard: could not read the file path — needs your approval"}}'

# shellcheck source=_hook-lib.sh
source "$(dirname "$0")/_hook-lib.sh"

FILE_PATH=$(hook_file_path)
if [ -z "$FILE_PATH" ]; then
  printf '%s\n' "$ASK_UNREADABLE"
  exit 0
fi

if env_secret_path "$FILE_PATH"; then
  printf '%s\n' "$ASK_ENV"
fi

exit 0
