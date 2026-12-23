#!/bin/bash
# PostToolUse hook — warns when a new source file has no test counterpart.
# Configured in .claude/settings.json as:
#   matcher "Write" →  "if": "Write(//**/*.ts*)"
# The warning reaches Claude as PostToolUse additionalContext (see _hook-lib.sh).
#
# Enforces the project rule: never ship new code without tests.
# Fires on every Write of a .ts/.tsx (new files and full overwrites alike);
# Edit is not hooked.
#
# Looks for a test by stem in ANY __tests__/ dir of the file's tree (src/ for
# src/ files, api/ for api/ files) at any depth — src/__tests__/ and the
# co-located ones like src/hooks/__tests__/ or src/components/X/__tests__/:
#   <stem>.test.ts(x)    <stem>.spec.ts(x)    *-<stem>.test.ts(x)
#   <stem>.*.test.ts(x)  *.<stem>.test.ts(x)  <stem>-*.test.ts(x)
#   (the last three also as .spec)
# e.g. api/cron/compute-cone.ts → api/__tests__/cron-compute-cone.test.ts,
#      api/auth/callback.ts     → api/__tests__/auth-callback.test.ts,
#      api/_lib/takeit-score.ts → api/__tests__/takeit-score.parity.test.ts,
#      src/utils/gex-target/pipeline.ts
#                               → src/__tests__/utils/gex-target.pipeline.test.ts,
#      api/_lib/uw-fetch.ts     → api/__tests__/uw-fetch-limiter-outage.test.ts.
# For index.ts(x) the parent dir name is tried as the stem too
# (src/components/Foo/index.tsx → Foo.test.tsx).

set -euo pipefail

# shellcheck source=_hook-lib.sh
source "$(dirname "$0")/_hook-lib.sh"

FILE_PATH=$(hook_file_path)
[ -z "$FILE_PATH" ] && exit 0

# Must be a .ts or .tsx file
[[ "$FILE_PATH" != *.ts && "$FILE_PATH" != *.tsx ]] && exit 0

# Skip test/spec files, declaration files
BASENAME=$(basename "$FILE_PATH")
[[ "$BASENAME" == *.test.ts  || "$BASENAME" == *.test.tsx  ]] && exit 0
[[ "$BASENAME" == *.spec.ts  || "$BASENAME" == *.spec.tsx  ]] && exit 0
[[ "$BASENAME" == *.d.ts ]] && exit 0

# Only care about src/ and api/ source trees
[[ "$FILE_PATH" != */src/* && "$FILE_PATH" != */api/* ]] && exit 0

# Skip files already inside __tests__/
[[ "$FILE_PATH" == */__tests__/* ]] && exit 0

# Skip pure type/constant files that typically don't need their own test
STEM="${BASENAME%.*}"
[[ "$FILE_PATH" == */types/* || "$FILE_PATH" == */types.ts ]] && exit 0
[[ "$FILE_PATH" == */constants/* || "$FILE_PATH" == */constants.ts ]] && exit 0

PROJECT_ROOT=$(hook_project_root "$FILE_PATH")

STEMS=("$STEM")
if [ "$STEM" = "index" ]; then
  STEMS+=("$(basename "$(dirname "$FILE_PATH")")")
fi
SUGGEST="${STEMS[-1]}"   # stem used in the "e.g." hint (parent dir for index)

# find_test <tree>: succeeds if any __tests__/ under <tree> holds a test for
# one of $STEMS.
find_test() {
  local dir="$PROJECT_ROOT/$1" hit s names=()
  [ -d "$dir" ] || return 1
  for s in "${STEMS[@]}"; do
    [ ${#names[@]} -gt 0 ] && names+=(-o)
    names+=(-name "$s.test.ts"      -o -name "$s.test.tsx"
            -o -name "$s.spec.ts"     -o -name "$s.spec.tsx"
            -o -name "*-$s.test.ts"   -o -name "*-$s.test.tsx"
            -o -name "$s.*.test.ts"   -o -name "$s.*.test.tsx"
            -o -name "$s.*.spec.ts"   -o -name "$s.*.spec.tsx"
            -o -name "*.$s.test.ts"   -o -name "*.$s.test.tsx"
            -o -name "*.$s.spec.ts"   -o -name "*.$s.spec.tsx"
            -o -name "$s-*.test.ts"   -o -name "$s-*.test.tsx"
            -o -name "$s-*.spec.ts"   -o -name "$s-*.spec.tsx")
  done
  hit=$(find "$dir" -type f -path '*/__tests__/*' \( "${names[@]}" \) \
    -print -quit 2>/dev/null || true)
  [ -n "$hit" ]
}

MSG=""

if [[ "$FILE_PATH" == */src/components/* ]]; then
  find_test src || \
    MSG="No test found for $BASENAME — e.g.: src/__tests__/components/$SUGGEST.test.{ts,tsx}"

elif [[ "$FILE_PATH" == */src/hooks/* ]]; then
  find_test src || \
    MSG="No test found for $BASENAME — e.g.: src/__tests__/hooks/$SUGGEST.test.ts"

elif [[ "$FILE_PATH" == */src/utils/* ]]; then
  find_test src || \
    MSG="No test found for $BASENAME — e.g.: src/__tests__/utils/$SUGGEST.test.ts"

elif [[ "$FILE_PATH" == */src/* ]]; then
  find_test src || \
    MSG="No test found for $BASENAME — e.g.: src/__tests__/$SUGGEST.test.{ts,tsx}"

elif [[ "$FILE_PATH" == */api/* ]]; then
  find_test api || \
    MSG="No test found for $BASENAME — e.g.: api/__tests__/$SUGGEST.test.ts"
fi

emit_context "$MSG"
exit 0
