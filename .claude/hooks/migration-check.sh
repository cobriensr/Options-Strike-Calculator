#!/bin/bash
# PostToolUse hook — checks that db-migrations.ts and db.test.ts stay in sync.
# Configured in .claude/settings.json as:
#   matcher "Edit" →  "if": "Edit(//**/api/_lib/db-migrations.ts)"
# Migrations are added by editing the existing file, so this fires on Edit.
# The warning reaches Claude as PostToolUse additionalContext (see _hook-lib.sh).
#
# docs/LOCAL_DEV.md, "Adding a migration": when a migration is added to db-migrations.ts, db.test.ts must
# be updated: new { id: N } in the "skips already-applied" mock, new migration in
# the expected-output list, updated SQL call count.
#
# Compares the highest migration id in each file (of the repo/worktree that
# contains the edited file). A mismatch means the test is out of date.

set -euo pipefail

# shellcheck source=_hook-lib.sh
source "$(dirname "$0")/_hook-lib.sh"

FILE_PATH=$(hook_file_path)
[ -z "$FILE_PATH" ] && exit 0

# Only trigger for the migration source file
[[ "$FILE_PATH" != */api/_lib/db-migrations.ts ]] && exit 0

PROJECT_ROOT=$(hook_project_root "$FILE_PATH")
MIGRATIONS_FILE="$PROJECT_ROOT/api/_lib/db-migrations.ts"
TEST_FILE="$PROJECT_ROOT/api/__tests__/db.test.ts"

[ -f "$MIGRATIONS_FILE" ] || exit 0
[ -f "$TEST_FILE" ] || exit 0

# (|| true: under pipefail a no-match grep would otherwise abort the script
# before the empty-value guards below.)

# Highest migration id in db-migrations.ts (pattern: "id: N,")
MAX_MIGRATION=$(grep -oE 'id: [0-9]+' "$MIGRATIONS_FILE" \
  | grep -oE '[0-9]+' | sort -n | tail -1 || true)

# Highest { id: N } in db.test.ts (the "skips already-applied" mock array)
MAX_TEST=$(grep -oE '\{ id: [0-9]+ \}' "$TEST_FILE" \
  | grep -oE '[0-9]+' | sort -n | tail -1 || true)

[ -z "$MAX_MIGRATION" ] && exit 0
[ -z "$MAX_TEST" ] && exit 0

MSG=""
if [ "$MAX_MIGRATION" -ne "$MAX_TEST" ]; then
  MSG="Migration sync warning: db-migrations.ts max id = $MAX_MIGRATION, db.test.ts mock max = $MAX_TEST.
Update api/__tests__/db.test.ts: add { id: $MAX_MIGRATION } to the applied-migrations mock,
add the migration to the expected-output list, and update the SQL call count."
fi

emit_context "$MSG"
exit 0
