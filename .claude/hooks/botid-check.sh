#!/bin/bash
# PostToolUse hook — checks that new bot-protected API endpoints are also
# registered in src/main.tsx's initBotId protect array.
# Configured in .claude/settings.json as:
#   matcher "Write" →  "if": "Write(//**/api/**)"
# The warning reaches Claude as PostToolUse additionalContext (see _hook-lib.sh).
#
# CLAUDE.md, "Bot protection": an endpoint that runs the bot check needs its
# path in the protect array in src/main.tsx.
#
# An endpoint is bot-checked if it calls checkBot directly or through a wrapper
# that does: guardOwnerEndpoint (api/_lib/auth-helpers.ts),
# guardOwnerOrGuestEndpoint (api/_lib/guest-auth.ts), or withDbReader
# (api/_lib/request-scope.ts) with auth 'owner' / 'owner-or-guest'.
# withDbReader with auth 'public' skips the guard, so it is not flagged.
#
# Derives the route from the file path:
#   api/foo.ts          → /api/foo
#   api/journal/bar.ts  → /api/journal/bar

set -euo pipefail

# shellcheck source=_hook-lib.sh
source "$(dirname "$0")/_hook-lib.sh"

FILE_PATH=$(hook_file_path)
[ -z "$FILE_PATH" ] && exit 0

# Only care about api/ source files — not tests, not _lib helpers
[[ "$FILE_PATH" != */api/*.ts ]] && exit 0
[[ "$FILE_PATH" == */__tests__/* ]] && exit 0
[[ "$FILE_PATH" == */api/_lib/* ]] && exit 0
[[ "$FILE_PATH" == */api/cron/* ]] && exit 0  # cron routes aren't bot-protected

[ -f "$FILE_PATH" ] || exit 0
grep -qE 'checkBot|guardOwnerOrGuestEndpoint|guardOwnerEndpoint|withDbReader' \
  "$FILE_PATH" || exit 0

# Does it actually run the bot check? Direct calls and the guard wrappers
# always do; withDbReader does unless every call passes auth 'public'.
# Anything we can't classify (e.g. auth passed as a variable) counts as yes.
if grep -qE 'checkBot|guardOwnerOrGuestEndpoint|guardOwnerEndpoint' "$FILE_PATH"; then
  PROTECTED=yes
else
  IFS= read -r -d '' AUTH_PY <<'PY' || true
import re, sys
src = sys.stdin.buffer.read().decode("utf-8", "replace")
arg = r"""(?:'[^']*'|"[^"]*"|`[^`]*`|[\w.$]+)"""
auths = re.findall(
    r"withDbReader\s*\(\s*" + arg + r"\s*,\s*" + arg + r"\s*,\s*(" + arg + r")",
    src,
)
public = auths and all(a.strip("'\"`") == "public" for a in auths)
print("no" if public else "yes")
PY
  # File contents go in on stdin; the code is a static string.
  PROTECTED=$(python3 -I -S -X utf8 -c "$AUTH_PY" < "$FILE_PATH" 2>/dev/null || echo yes)
fi
[ "$PROTECTED" = "yes" ] || exit 0

# Derive the API route from the file path. Strip through the last "/api/"
# rather than a "$PROJECT_ROOT/" prefix: drive-letter case can differ between
# the hook payload and git (f: vs F:), which made prefix-stripping a no-op.
SUFFIX="${FILE_PATH##*/api/}"       # journal/status.ts
ROUTE="/api/${SUFFIX%.ts}"          # /api/journal/status

# Check src/main.tsx protect array for this path
PROJECT_ROOT=$(hook_project_root "$FILE_PATH")
MAIN="$PROJECT_ROOT/src/main.tsx"
[ -f "$MAIN" ] || exit 0

MSG=""
if ! grep -qF "path: '$ROUTE'" "$MAIN"; then
  MSG="BotID: $ROUTE runs the bot check (checkBot or a guard/withDbReader wrapper) but isn't in src/main.tsx's initBotId protect array.
Add: { path: '$ROUTE', method: 'GET' }  (or POST/PUT as appropriate)"
fi

emit_context "$MSG"
exit 0
