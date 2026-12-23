#!/bin/bash
# PostToolUse hook — checks that new cron handler files are registered in
# vercel.json's crons array.
# Configured in .claude/settings.json as:
#   matcher "Write" →  "if": "Write(//**/api/cron/*.ts)"
# The warning reaches Claude as PostToolUse additionalContext (see _hook-lib.sh).
#
# Easy to write api/cron/my-job.ts and forget to add the entry in vercel.json,
# which means the job silently never runs in production.
#
# Derives the cron route from the file path:
#   api/cron/fetch-flow.ts  → /api/cron/fetch-flow

set -euo pipefail

# shellcheck source=_hook-lib.sh
source "$(dirname "$0")/_hook-lib.sh"

FILE_PATH=$(hook_file_path)
[ -z "$FILE_PATH" ] && exit 0

# Only fire for api/cron/*.ts files
[[ "$FILE_PATH" != */api/cron/*.ts ]] && exit 0
[[ "$FILE_PATH" == */__tests__/* ]] && exit 0

PROJECT_ROOT=$(hook_project_root "$FILE_PATH")
VERCEL_JSON="$PROJECT_ROOT/vercel.json"
[ -f "$VERCEL_JSON" ] || exit 0

CRON_NAME=$(basename "$FILE_PATH" .ts)
ROUTE="/api/cron/$CRON_NAME"

# Route and vercel.json contents go to python on stdin, NUL-separated: no shell
# data is interpolated into python source (a "'" in a path used to break it),
# and nothing passes through argv/env, where MSYS rewrites a leading "/".
REGISTERED=$({ printf '%s\0' "$ROUTE"; cat "$VERCEL_JSON"; } | python3 -I -S -X utf8 -c '
import json, sys
try:
    route, _, body = sys.stdin.buffer.read().partition(b"\0")
    route = route.decode("utf-8")
    paths = [c.get("path", "") for c in json.loads(body).get("crons", [])]
    print("yes" if route in paths else "no")
except Exception:
    print("unknown")
' 2>/dev/null || echo "unknown")

MSG=""
if [ "$REGISTERED" = "no" ]; then
  MSG="Cron not registered: $ROUTE is missing from vercel.json's crons array.
Add to vercel.json: { \"path\": \"$ROUTE\", \"schedule\": \"<cron expression>\" }"
fi

emit_context "$MSG"
exit 0
