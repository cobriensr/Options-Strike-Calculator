#!/bin/bash
# UserPromptSubmit hook for the spec review gate. Two jobs, both at the owner's prompt:
#   1. when the owner types the waiver phrase, records a `waive` line in the review
#      log, <.claude>/state/spec-reviews.tsv, which the Stop gate and the pre-commit
#      check read to let a doc through without a spec-reviewer run;
#   2. at any prompt, warns the owner about a doc the Stop gate released (below).
# Design: docs/superpowers/specs/2026-11-21-spec-review-gate-design.md, "The waiver".
# Configured in .claude/settings.json as: UserPromptSubmit, no matcher, timeout 30.
#
# The phrase is a prompt that starts with `waive review`, in any case, after
# leading spaces and line breaks, followed by one or more doc keys or paths:
#   waive review specs/2026-11-20-gexbot-after-close-design.md
# The second word must end there: `waive reviewer` and `waive reviews of` are
# other words (a letter or digit right after "review"), so they waive nothing.
# Only the docs listed right after the phrase are waived (owner, 2026-11-24).
# Each one gets a line (session, key). The list is keys or paths (a bare
# specs/x.md, or a path with either slash) separated by spaces, line breaks,
# commas, semicolons, colons, "&" or the word "and". srl_waiver_list reads it:
# the first word that isn't a key or a separator ends it, so
#   waive review specs/a.md, then look at plans/b.md
# waives specs/a.md alone. Before that change every doc named anywhere after the
# phrase was waived, so a doc mentioned in passing (plans/b.md above) was waived
# with the one the owner meant and never got its review, and the confirmation
# that listed both was easy to skim past.
# A key may end with a sentence period, and that period ends the list after the
# key: `waive review specs/a.md. plans/b.md can wait` waives specs/a.md alone.
# A doc the prompt names after the list is told as not waived, to the owner (with
# what to type to waive it) and to Claude. That holds when the list is empty too.
#
# What the owner sees (the hook's systemMessage), what Claude is told
# (additionalContext, only when every line landed):
#   recorded           the keys waived; Claude learns the gate won't block on them.
#                      A doc named after the list is added to both as not waived
#   no key             nothing was waived, and what to type. A doc named after other
#                      words is named in both messages, as not waived
#   phrase mid-prompt  nothing was waived, the phrase must start the prompt, and
#                      the start of the prompt as the hook received it (raw JSON
#                      text, escapes kept), so a client that puts something before
#                      the typed text shows what. It is at most 60 bytes and ends
#                      on a whole character: the cut is by bytes (see preview60).
#                      The same message answers a phrase glued to another word.
#   not recorded       the folder is missing or a write failed: the message says
#                      the waiver was NOT recorded, names the list's keys (not a
#                      doc named after it) and the reason
# A prompt that starts with `<` (after leading whitespace) is a wrapper:
# <agent-message> (a subagent's hand-back), <cross-session-message>,
# <task-notification>, <pasted_content ...> (a paste over 3 lines or 800
# characters). It waives nothing, whatever follows, so a report can't trigger a
# waiver by quoting the phrase, and it says nothing about the phrase. It prints no
# release warning either (below). The owner types the phrase on one line.
#
# Release warnings. When the Stop gate lets a turn end after two blocks it writes a
# `release` line and prints nothing: its systemMessage was recorded in the transcript
# at the live check but the owner could not confirm seeing it, while this hook's
# systemMessage had been seen. So the owner's warning goes out here,
# at the session's next prompt that doesn't start with `<`: a wrapper prompt is one the
# owner may not be looking at (the first prompt after this hook went live was a
# subagent's hand-back, and it spent the probe's warning there), so it
# prints no warning and writes no `announced` line, and the warning waits for the next
# plain prompt. Every `release` line of this session with no `announced` line of this
# session for the same key gets
#   - the warning in systemMessage (the text is the spec's, "The Stop gate", and this
#     script is its only holder),
#   - the same text in additionalContext, so Claude knows what the owner was told,
#   - one `announced` line, so it prints once.
# A key the same prompt waives gets its `announced` line, after its `waive` line, and
# no warning: the waiver message already names it (when the waiver was not recorded,
# the key is not covered, and gets its warning). Warnings join the waiver's own
# messages in the one JSON object, the waiver's first, one per line. When an
# `announced` line can't be written the warning still prints, stderr says why, and it
# prints again at the next prompt: a repeat beats a lost warning. Keys are announced
# in the order of their first `release` line.
# A `release` line counts for this session only (the session id is matched whole, a
# tab after it), and an `announced` line only when it is this session's and this key's,
# in the layout this script writes (agent field "-"): a hand-written line in another
# layout is not seen, which only repeats a warning. Lines of other events change
# nothing.
#
# Always exits 0. On UserPromptSubmit an exit of 2 blocks the prompt and erases
# it, so a broken waiver must never do that; a missing library, a malformed
# payload and a failed write each exit 0 (the first two quietly, with a stderr
# line for the library, the last with the message above).
# It records only when CLAUDE_PROJECT_DIR is set, as the other recorders do:
# hooks always have it and Claude's own Bash tool doesn't, so an accidental run
# by hand records nothing. A deliberate run can still write lines; see the
# known limits in spec-review-guard.sh's header (the owner's local notes).
# An empty session_id still records, with "-" in the session field: the Stop gate
# accepts a waive at or after the doc's first write whatever its session, so
# dropping it would leave the owner's typed waiver doing nothing. (It looks up no
# release warning: there is no session to match.)
#
# Cost. It runs on every prompt of every session, agent hand-backs included, and the
# log only grows. A plain prompt reads the log once (one block read) and runs one
# substring test on it for a `release` line of its session: no per-line loop, no regex
# over the log. A session that has one also counts its `release` and `announced`
# lines, each by the length the text loses when the line's start is cut out (one pass
# each); equal counts mean nothing is pending, whatever their number. Only a session
# with a pending release runs find_released: one regex pass over the log per release
# line, plus one substring test per key, never a loop over lines. The prompt field is
# never cut out unless the phrase is in the payload; a wrapper prompt is told from a
# typed one by one anchored match on the payload, whatever the prompt's size. The
# test pins these paths by what the hook runs (an xtrace of its commands), not by
# time; the measured figures are in the comment above the cost cases in
# spec-review-gate.test.mjs.
# Bash builtins only: no python, node, git, cat or command substitution, so it
# starts no child process (see _spec-review-lib.sh for why).

set -uo pipefail # no -e: read returns 1 at end of input

HOOK_DIR=${BASH_SOURCE[0]//\\//} # a Windows hook path may use either slash
if [[ $HOOK_DIR == */* ]]; then HOOK_DIR=${HOOK_DIR%/*}; else HOOK_DIR=.; fi
source "$HOOK_DIR/_spec-review-lib.sh"
declare -F srl_field >/dev/null || { printf 'spec-review gate: library missing at %s\n' "$HOOK_DIR" >&2; exit 0; }

srl_read_input
[[ -n ${CLAUDE_PROJECT_DIR:-} ]] || exit 0

TAB=$'\t' NL=$'\n' CR=$'\r' BT='`'

# json_esc IN OUTVAR: IN as the inside of a JSON string. The text here is JSON
# string content already (escapes kept), so its backslashes and quotes are
# escaped again and show up as typed.
json_esc() {
  local -n _je_out=$2
  local _je_v=$1
  _je_v=${_je_v//\\/\\\\}
  _je_v=${_je_v//\"/\\\"}
  _je_v=${_je_v//$'\n'/\\n}
  _je_v=${_je_v//$'\t'/\\t}
  _je_v=${_je_v//$'\r'/\\r}
  _je_out=$_je_v
}

# preview60 TEXT OUTVAR: TEXT cut to at most 60 bytes, ending on a whole
# character. The cut is by bytes under LC_ALL=C, for this function only: the
# hook's locale isn't known, and a UTF-8 one doesn't help here, since Cygwin's
# wchar_t is 16 bits and a slice by characters splits an emoji. A UTF-8 sequence
# the cut left unfinished is dropped from its lead byte (the lead byte's range
# gives the sequence's length: 2, 3 or 4). Builtins only. Text that isn't UTF-8
# is cut at 60 bytes as it is.
preview60() {
  local -n _pv_out=$2
  local LC_ALL=C
  local _pv_s=${1:0:60} _pv_n _pv_i _pv_b _pv_need
  _pv_n=${#_pv_s}
  for (( _pv_i = _pv_n - 1; _pv_i >= 0 && _pv_i >= _pv_n - 4; _pv_i-- )); do
    printf -v _pv_b '%d' "'${_pv_s:_pv_i:1}"
    (( _pv_b < 0 )) && _pv_b=$(( _pv_b + 256 ))
    (( _pv_b >= 128 && _pv_b < 192 )) && continue # a continuation byte: look back for its lead
    if (( _pv_b >= 240 )); then _pv_need=4
    elif (( _pv_b >= 224 )); then _pv_need=3
    elif (( _pv_b >= 192 )); then _pv_need=2
    else _pv_need=1; fi
    (( _pv_n - _pv_i < _pv_need )) && _pv_s=${_pv_s:0:_pv_i}
    break
  done
  _pv_out=$_pv_s
}

# join_keys OUTVAR KEY...: the keys as one comma-separated list.
join_keys() { local -n _jk_out=$1; shift; local IFS=,; _jk_out="$*"; _jk_out=${_jk_out//,/, }; }

# What this run says: SYS to the owner (systemMessage), CTX to Claude
# (additionalContext). WAIVED holds the keys this prompt waived and recorded.
SYS="" CTX="" WAIVED=() REL_KEYS=()

# find_released LOG: sets REL_KEYS to the keys of this session's `release` lines in LOG
# that have no `announced` line of this session, each once, in first-seen order. Each
# release line is found by one regex that captures the rest of the log, so the walk is one
# pass per release line, not a cut of the whole log per line; the announced test is one
# substring test per key. A key that isn't a doc key (`specs/` or `plans/`, then
# [A-Za-z0-9._-]) is skipped, as srl_keys would never make it: a control character in one
# would make the printed JSON invalid after its `announced` line was written, and the
# warning would be lost for good. It is checked in the C locale, so that no accented
# letter falls inside a bracket range.
find_released() {
  local LC_ALL=C
  local _fr_rest=$1 _fr_key _fr_k _fr_seen
  local _fr_field="[^$TAB$NL]*"
  local _fr_pre="(^|$NL)$_fr_field${TAB}release$TAB"
  local _fr_post="$TAB$_fr_field$TAB([^$TAB$NL$CR]*)(.*)"
  while [[ $_fr_rest =~ $_fr_pre"$SESSION"$_fr_post ]]; do
    _fr_key=${BASH_REMATCH[2]}
    _fr_rest=${BASH_REMATCH[3]}
    [[ $_fr_key =~ ^(specs|plans)/[A-Za-z0-9._-]+$ ]] || continue
    _fr_seen=0
    for _fr_k in "${REL_KEYS[@]}"; do [[ $_fr_k == "$_fr_key" ]] && _fr_seen=1; done
    (( _fr_seen )) && continue
    [[ $1 == *"${TAB}announced${TAB}${SESSION}${TAB}-${TAB}${_fr_key}${TAB}"* ]] && continue
    REL_KEYS+=("$_fr_key")
  done
}

# finish: adds the release warnings to SYS and CTX, announces every key found, prints the one
# JSON object (systemMessage, plus additionalContext when CTX isn't empty; nothing when SYS
# is empty) and exits 0. Every path of the script ends here.
finish() {
  local _f_key _f_k _f_covered _f_text _f_s _f_c
  for _f_key in "${REL_KEYS[@]}"; do
    _f_covered=0
    for _f_k in "${WAIVED[@]}"; do [[ $_f_k == "$_f_key" ]] && _f_covered=1; done
    if (( ! _f_covered )); then
      _f_text="spec-review gate: ${BT}$_f_key${BT} was handed over without an adversarial review (the gate blocked twice, then let go). Ask Claude for the review, or type ${BT}waive review $_f_key${BT} to accept the doc as it is."
      SYS=${SYS:+$SYS$NL}$_f_text
      CTX=${CTX:+$CTX$NL}$_f_text
    fi
    srl_append announced "$SESSION" - "$_f_key" || printf 'spec-review gate: could not write the announced line for %s\n' "$_f_key" >&2
  done
  if [[ -n $SYS ]]; then
    json_esc "$SYS" _f_s
    if [[ -z $CTX ]]; then
      printf '{"systemMessage": "%s"}\n' "$_f_s"
    else
      json_esc "$CTX" _f_c
      printf '{"systemMessage": "%s", "hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": "%s"}}\n' "$_f_s" "$_f_c"
    fi
  fi
  exit 0
}

SESSION=""
srl_field session_id SESSION # empty stays "-" in the log
if [[ -n $SESSION ]]; then
  srl_read_log LOG # empty when there is no log
  # The tests that keep a plain prompt cheap, in the order of their cost. First a substring
  # test: a tab, release, a tab, this session and a tab. Only a session with a release line
  # goes on to count its `release` and `announced` lines, each by the length the text loses
  # when the line's start is cut out (one pass each, no loop). Each key has at most one
  # release line per session (the Stop gate writes one only while none exists) and each
  # release at most one announced line, so equal counts mean every release is announced
  # and nothing is pending; find_released runs only when the counts differ.
  _rel_needle="${TAB}release${TAB}${SESSION}${TAB}"
  if [[ $LOG == *"$_rel_needle"* ]]; then
    _ann_needle="${TAB}announced${TAB}${SESSION}${TAB}"
    _cut_rel=${LOG//"$_rel_needle"/}
    _cut_ann=${LOG//"$_ann_needle"/}
    if (( (${#LOG} - ${#_cut_rel}) / ${#_rel_needle} != (${#LOG} - ${#_cut_ann}) / ${#_ann_needle} )); then
      find_released "$LOG"
    fi
    _cut_rel="" _cut_ann=""
  fi
  LOG=""
fi

LOW=${SRL_INPUT,,}
PHRASE=0
[[ $LOW == *'waive review'* ]] && PHRASE=1

# The prompt field is cut out only when the phrase is in the payload. With a release
# pending, a wrapper prompt still has to be told from a typed one, and that is one anchored
# match on the payload: the first "prompt" key, its colon and opening quote, the same
# leading spaces and escaped line breaks and tabs the strip below removes, and the first
# character after them, in group 3. A plain prompt with neither a release nor the phrase
# ends here.
LEAD_RE='^( |\\[ntr])*'
WRAP_RE='"prompt"[[:space:]]*:[[:space:]]*"(( |\\[ntr])*)(.)'
(( ${#REL_KEYS[@]} > 0 || PHRASE )) || finish
# A wrapper prompt (a subagent's hand-back, a notification, a message from another
# session) waives nothing, and the owner may not be looking at it: it prints no warning
# and writes no `announced` line, so the next prompt that doesn't start with `<` gets it.
if (( ${#REL_KEYS[@]} > 0 )) && [[ $SRL_INPUT =~ $WRAP_RE ]] && [[ ${BASH_REMATCH[3]} == '<' ]]; then REL_KEYS=(); finish; fi
(( PHRASE )) || finish

PROMPT=""
HAS_PROMPT=0
srl_field prompt PROMPT && HAS_PROMPT=1

# Past the leading spaces and the escaped line breaks and tabs, in one pass. The
# pattern always matches, at worst on an empty run, so there is no failed match
# to handle.
[[ $PROMPT =~ $LEAD_RE ]]
REST=${PROMPT:${#BASH_REMATCH[0]}}
if [[ $REST == '<'* ]]; then REL_KEYS=(); finish; fi
(( HAS_PROMPT )) || finish

LREST=${REST,,}
# The phrase starts the prompt as two whole words: the character after "review"
# is absent, or neither a letter nor a digit.
if [[ $LREST != 'waive review'* || ${LREST:12:1} == [[:alnum:]] ]]; then
  # The phrase is somewhere else in a prompt that isn't a wrapper, or it is glued
  # to the next word. Nothing is waived, and the owner is shown how the prompt began.
  [[ $LREST == *'waive review'* ]] || finish
  preview60 "$PROMPT" PREVIEW
  SYS="spec-review gate: nothing was waived. The phrase \"waive review\" must start the prompt, as two whole words. This one began: $PREVIEW"
  finish
fi

# Only the list right after the phrase is waived; a doc named after other words
# is LATER, told to the owner and to Claude as not waived (srl_waiver_list).
KEYS=()
LATER=()
srl_waiver_list "${REST:12}" KEYS LATER # 12 = the length of "waive review"
LATER_LIST=""
IT="it"
IS="is"
if [[ ${#LATER[@]} -gt 0 ]]; then
  join_keys LATER_LIST "${LATER[@]}"
  if [[ ${#LATER[@]} -gt 1 ]]; then IT="them"; IS="are"; fi
fi

if [[ ${#KEYS[@]} -eq 0 ]]; then
  if [[ ${#LATER[@]} -eq 0 ]]; then
    SYS='spec-review gate: nothing was waived. "waive review" needs a spec or plan key or path after it, for example: waive review specs/<name>.md'
  else
    SYS="spec-review gate: nothing was waived. List the docs right after \"waive review\", for example: waive review ${LATER[0]}. This prompt named $LATER_LIST after other words."
    CTX="The owner's waiver prompt waived nothing: $LATER_LIST came after other words, so the gate still needs a review or a waiver for $IT."
  fi
  finish
fi

join_keys KEY_LIST "${KEYS[@]}"
WHAT="the doc"
[[ ${#KEYS[@]} -gt 1 ]] && WHAT="those docs"

# A missing folder (srl_append would only say so on stderr and return 0) or a
# failed append means the waiver is not on record, and the message says so for
# every key. After a partial failure (a full disk) some lines may have landed;
# the message claims none.
REASON=""
if [[ ! -d ${SRL_LOG%/*} ]]; then
  REASON="the review log's folder is missing (${SRL_LOG%/*})"
else
  for KEY in "${KEYS[@]}"; do
    srl_append waive "$SESSION" - "$KEY" || REASON="the review log could not be written"
  done
fi
if [[ -n $REASON ]]; then
  SYS="spec-review gate: the waiver was NOT recorded for $KEY_LIST: $REASON. The gate will still block on $WHAT."
  finish
fi

WAIVED=("${KEYS[@]}")
SYS="spec-review gate: waiver recorded for $KEY_LIST. The gate will not block on $WHAT."
CTX="The owner typed a review waiver for $KEY_LIST. The spec review gate will not block on $WHAT, so no spec-reviewer run is needed."
if [[ -n $LATER_LIST ]]; then
  SYS="$SYS Not waived: $LATER_LIST, named after other words in the prompt. To waive $IT, type waive review $LATER_LIST as its own prompt."
  CTX="$CTX $LATER_LIST $IS named in the prompt but not waived: the gate still needs a review or a waiver for $IT."
fi
finish
