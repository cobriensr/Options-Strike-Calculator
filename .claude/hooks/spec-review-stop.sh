#!/bin/bash
# Stop hook for the spec review gate: blocks a turn end while a spec or plan this
# session wrote has had no spec-reviewer run, and lets it go after two blocks (the
# owner is warned at their next prompt, by spec-review-waive.sh). Design:
# docs/superpowers/specs/2026-11-21-spec-review-gate-design.md, "The Stop gate". It
# reads the review log, <.claude>/state/spec-reviews.tsv, which
# spec-review-reminder.sh (write), spec-review-record.sh (start, done) and
# spec-review-waive.sh (waive, announced) fill, and appends its own block, release
# and ask lines. Lines of an event it doesn't use, `announced` among them, change
# nothing here.
# Configured in .claude/settings.json as: Stop, no matcher, timeout 30.
#
# For each key with a `write` line in this session whose latest path still exists,
# with t0 the time of the session's first write of it, the first rule that fits wins:
#   1. settled   a `start` for the key, in this session at any time or from any
#                session at or after t0, has a `done` with the same agent id (the
#                two pair in either order: a foreground reviewer logs its done
#                first), or a `waive` for the key is in this session or at or after
#                t0 (the owner can waive before the doc exists). A review this
#                session ran before its first Write of the doc counts, as a waiver
#                does: the session reviewed an existing doc, then rewrote it with
#                Write to settle the findings, and the one-review-per-doc-per-session
#                rule means the gate asks for no second one. (Before this rule it
#                blocked, and a second review ran.) Another session's start
#                before t0 is no review of this session's version.
#   2. running   such a start has no done yet and is under 45 minutes old,
#                or its agent is listed running in this payload: the raw input holds
#                {"id":"<agent>","type":"subagent","status":"running". A copy of that
#                text inside last_assistant_message has its quotes escaped, so it
#                can't match. A named reviewer runs as a teammate, whose
#                background_tasks entry has a task id and "type":"teammate": it is
#                only ever running by the 45-minute window.
#   3. asking    last_assistant_message holds `waive review` (any case) and names the
#                key anywhere (a path with either slash counts), and this session has
#                no `ask` line for the key. The turn ends unblocked, no block is
#                counted, and an `ask` line is written: the owner has to be able to
#                answer. Once per doc per session (owner, 2026-11-21); a second
#                request is an ordinary unsettled turn. One request naming two keys
#                covers both. Only that one field is read: session_crons[].prompt
#                and background_tasks[].description are free text too, and either
#                could otherwise exempt the turn. Claude can always write that
#                phrase, so the exemption is no way past the gate: it costs one
#                turn per doc and puts the question to the owner.
#   4. released  a `release` line exists for this session and key: the gate already
#                let it go, and the owner is warned at the next prompt.
#   5. unsettled under two `block` lines for this session and key, a block line is
#                written and the key goes in the block reason (Claude sees it); at
#                two, a release line is written and nothing is printed for the key.
# One JSON object on stdout, `decision` "block" with `reason`, when any key blocks;
# several keys' reasons are joined with a blank line. Nothing is printed when none
# does. The release warning isn't printed here: the Stop hook's systemMessage was
# recorded in the transcript at the live check but the owner couldn't confirm
# seeing it, so spec-review-waive.sh prints the warning at the next
# prompt, after this script writes the release line (and, for it, an `announced`
# line).
#
# A key written at two paths (one file name in two worktrees): the session's latest
# write, by epoch (the later line wins a tie), decides whether the doc still exists,
# and its path goes in the reason. t0 is the earliest write's epoch, whatever the
# line order. A start in the same second as t0 counts as after it.
#
# The log is read as a hand-edited file may be: a CRLF line ends in \r (stripped
# from every field, or the path would name no file and the doc look deleted), a line
# can be blank, the last line may have no newline, and a line whose epoch isn't all
# digits is skipped (so no field is ever evaluated as arithmetic). Epochs are read
# as decimal, leading zeros included. Lines of other sessions count only for the
# done, start and waive rules above; blocks, releases and asks count for this
# session alone.
#
# A write it can't make must not trap the session. The block line is the gate's only
# memory of its blocks, so when it can't be written the gate would block again every
# turn, and never reach its release: it lets the turn end instead, with an owner
# warning (and a stderr line). A release line it can't write leaves the waiver hook
# nothing to announce, so it prints the owner warning itself, as a systemMessage: the
# spec's warning text, then one sentence on why it comes now (and it says why on
# stderr); the next turn tries the release again. An ask line it can't write still
# exempts the turn. A write line whose key is no doc key (`specs/` or `plans/`, then
# [A-Za-z0-9._-]) is skipped: its key would reach the printed JSON.
# A missing state folder or log, a payload without a session_id and an unset
# CLAUDE_PROJECT_DIR (hooks always have it, Claude's own Bash tool doesn't, so a
# run by hand writes nothing) all exit 0 quietly, except that a missing folder
# says so on stderr.
#
# Cost. It runs at every turn end of every session in the project, and the log
# only grows, so each step is linear in what it reads: the payload is read once in
# one block; the log is read once in one block and tested once for a `write` line of
# this session, which ends a session that wrote nothing before any per-line work (the
# test pins it by an xtrace of the loop); a session that did write gets one `while
# read` pass over the regular file (read takes a file in blocks), per-line work is
# builtins only, and the payload is cut by one regex capture or tested by one glob,
# never once per line or per word. The
# last_assistant_message is cut out only when a key is unsettled and the payload
# holds the phrase at all, and then once. No `${x#*...}`, `%%` or `*...*` cut runs
# over the whole log or payload.
# The measured times, and the quadratic versions the test's bounds fail, are in the
# comment above the timing cases in spec-review-gate.test.mjs.
#
# Always exits 0: a Stop hook's exit 2 would block the stop with stderr as the
# reason, and any other non-zero code is an error that doesn't block, so a decision
# comes from the JSON alone.
#
# Bash builtins only: no python, node, git, cat or command substitution, so it
# starts no child process (see _spec-review-lib.sh for why).

set -uo pipefail # no -e: read returns 1 at end of input

HOOK_DIR=${BASH_SOURCE[0]//\\//} # a Windows hook path may use either slash
if [[ $HOOK_DIR == */* ]]; then HOOK_DIR=${HOOK_DIR%/*}; else HOOK_DIR=.; fi
source "$HOOK_DIR/_spec-review-lib.sh"
declare -F srl_field >/dev/null || { printf 'spec-review gate: library missing at %s\n' "$HOOK_DIR" >&2; exit 0; }

[[ -n ${CLAUDE_PROJECT_DIR:-} ]] || exit 0

srl_read_input
SESSION=""
srl_field session_id SESSION || exit 0
[[ -n $SESSION ]] || exit 0
srl_state_ok || exit 0
[[ -f $SRL_LOG && -r $SRL_LOG ]] || exit 0

TAB=$'\t' CR=$'\r' BT='`'

# The fast exit. Every session pays this at every turn end, and most sessions write no spec
# or plan, so the log is read in one block and tested once for a `write` line of this
# session (a tab, write, a tab, the session id, a tab) before the per-line loop below builds
# its tables. A session with no write line has nothing to gate.
srl_read_log LOG
[[ $LOG == *"${TAB}write${TAB}${SESSION}${TAB}"* ]] || exit 0
LOG=""

WINDOW=2700 # a started review with no done counts as running this long (45 minutes)
BLOCK_LIMIT=2

# What the pass collects. The key is always specs/<name> or plans/<name>; an agent id
# is prefixed with "_", so no id can be an array's special subscript.
declare -A T0=() WEPOCH=() WPATH=() WSESS=() WMAX=() BLOCKS=() RELEASED=() ASKED=() DONE=() SIDX=()
ORDER=() # this session's keys, in first-written order
S_EP=() S_AG=() S_SE=() # every start line: its epoch, agent id and session, parallel; SIDX lists a key's indexes

# doc_key KEY: whether KEY is a doc key, `specs/` or `plans/` and then [A-Za-z0-9._-], the
# shape the recorders give. A key of this session's write lines reaches the printed JSON,
# where a control character would make the object invalid, so a write under any other key
# is skipped. Checked in the C locale, so that no accented letter falls inside a range.
doc_key() {
  local LC_ALL=C
  [[ $1 =~ ^(specs|plans)/[A-Za-z0-9._-]+$ ]]
}

while IFS=$TAB read -r EP EV SE AG KY PA || [[ -n $EP ]]; do
  EP=${EP%"$CR"} EV=${EV%"$CR"} SE=${SE%"$CR"} AG=${AG%"$CR"} KY=${KY%"$CR"} PA=${PA%"$CR"}
  [[ -n $EP && $EP != *[!0-9]* && ${#EP} -le 15 ]] || continue
  if [[ $EV == done ]]; then
    [[ -n $AG && $AG != - ]] && DONE["_$AG"]=1
    continue
  fi
  [[ $KY == specs/?* || $KY == plans/?* ]] || continue
  N=$((10#$EP))
  case $EV in
    write)
      [[ $SE == "$SESSION" && -n $PA && $PA != - ]] || continue
      doc_key "$KY" || continue
      if [[ -z ${T0[$KY]+x} ]]; then
        T0[$KY]=$N
        ORDER+=("$KY")
      elif (( N < ${T0[$KY]} )); then
        T0[$KY]=$N
      fi
      if [[ -z ${WEPOCH[$KY]+x} ]] || (( N >= ${WEPOCH[$KY]} )); then
        WEPOCH[$KY]=$N
        WPATH[$KY]=$PA
      fi
      ;;
    start)
      [[ -n $AG && $AG != - ]] || continue
      SIDX[$KY]+="${#S_EP[@]} "
      S_EP+=("$N")
      S_AG+=("$AG")
      S_SE+=("$SE")
      ;;
    waive)
      [[ $SE == "$SESSION" ]] && WSESS[$KY]=1
      if [[ -z ${WMAX[$KY]+x} ]] || (( N > ${WMAX[$KY]} )); then WMAX[$KY]=$N; fi
      ;;
    block)
      [[ $SE == "$SESSION" ]] && BLOCKS[$KY]=$(( ${BLOCKS[$KY]:-0} + 1 ))
      ;;
    release)
      [[ $SE == "$SESSION" ]] && RELEASED[$KY]=1
      ;;
    ask)
      [[ $SE == "$SESSION" ]] && ASKED[$KY]=1
      ;;
  esac
done < "$SRL_LOG"

(( ${#ORDER[@]} > 0 )) || exit 0 # this session wrote no spec or plan

srl_now NOW

declare -A RUN_SEEN=()
# agent_running AGENT: whether this payload lists AGENT as a running subagent. One
# glob test on the raw input, remembered per agent.
agent_running() {
  local a=$1
  if [[ -z ${RUN_SEEN["_$a"]+x} ]]; then
    if [[ $SRL_INPUT == *'{"id":"'"$a"'","type":"subagent","status":"running"'* ]]; then
      RUN_SEEN["_$a"]=1
    else
      RUN_SEEN["_$a"]=0
    fi
  fi
  [[ ${RUN_SEEN["_$a"]} == 1 ]]
}

MSG_LOADED=0 HAS_PHRASE=0 LMSG=""
# asks_for KEY: whether last_assistant_message asks for the waiver and names KEY. The
# message is cut out, once, the first time a key needs it, and only when the phrase
# is somewhere in the payload at all (one glob test), so a large message that holds
# no phrase is never cut out. It is read lower-cased, and a key counts as named when
# it appears with its slash as / (a plain path), as \\ (a Windows path, doubled in
# the JSON text) or as a single \: what srl_norm turns into one slash, without
# srl_norm's three whole-text replacements, which are slow on a large message.
asks_for() {
  if (( ! MSG_LOADED )); then
    MSG_LOADED=1
    local raw
    if [[ $SRL_INPUT == *[Ww][Aa][Ii][Vv][Ee]' '[Rr][Ee][Vv][Ii][Ee][Ww]* ]] && srl_field last_assistant_message raw; then
      LMSG=${raw,,}
      [[ $LMSG == *'waive review'* ]] && HAS_PHRASE=1
    fi
  fi
  (( HAS_PHRASE )) || return 1
  local key=$1 two one
  two=${key/\//\\\\} # specs/a.md as specs\\a.md
  one=${key/\//\\}   # and as specs\a.md
  [[ $LMSG == *"$key"* || $LMSG == *"$two"* || $LMSG == *"$one"* ]]
}

# json_esc IN OUTVAR: IN as the inside of a JSON string.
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

REASON="" WARN="" # WARN: the owner texts the gate itself prints, only when a log write failed
for KEY in "${ORDER[@]}"; do
  P=${WPATH[$KEY]}
  [[ -e $P ]] || continue
  T=${T0[$KEY]}

  # 1. settled: a waiver, or a finished review: this session's at any time, another's at or after t0.
  [[ -n ${WSESS[$KEY]+x} ]] && continue
  if [[ -n ${WMAX[$KEY]+x} ]]; then
    W=${WMAX[$KEY]}
    (( W >= T )) && continue
  fi
  SETTLED=0
  CAND=()
  for I in ${SIDX[$KEY]:-}; do
    (( ${S_EP[$I]} >= T )) || [[ ${S_SE[$I]} == "$SESSION" ]] || continue
    if [[ -n ${DONE["_${S_AG[$I]}"]+x} ]]; then SETTLED=1; break; fi
    CAND+=("$I")
  done
  (( SETTLED )) && continue

  # 2. running: an unfinished start that is young, or whose agent is listed running.
  RUNNING=0
  for I in "${CAND[@]}"; do
    if (( NOW - ${S_EP[$I]} < WINDOW )) || agent_running "${S_AG[$I]}"; then RUNNING=1; break; fi
  done
  (( RUNNING )) && continue

  # 3. asking: the last message asks the owner for the waiver of this key, its first time.
  if [[ -z ${ASKED[$KEY]+x} ]] && asks_for "$KEY"; then
    srl_append ask "$SESSION" - "$KEY" || printf 'spec-review gate: could not write the ask line for %s\n' "$KEY" >&2
    continue
  fi

  # 4. released: the gate already let this one go.
  [[ -n ${RELEASED[$KEY]+x} ]] && continue

  # 5. unsettled.
  B=${BLOCKS[$KEY]:-0}
  if (( B < BLOCK_LIMIT )); then
    if srl_append block "$SESSION" - "$KEY"; then
      TEXT="spec-review gate: ${BT}$KEY${BT} (${BT}$P${BT}) was written in this session and has had no spec-reviewer run since. Dispatch the spec-reviewer agent (model opus) with only the doc's path (for a plan, also its spec's path), then settle its findings (CLAUDE.md, Plan First). If the owner said to skip the review, ask them to type ${BT}waive review $KEY${BT} and end your turn; the first turn whose last message asks for that isn't blocked, and a second request is. This is block $((B + 1)) of $BLOCK_LIMIT; after that the gate lets the turn end and tells the owner the doc went unreviewed."
      REASON=${REASON:+$REASON$'\n\n'}$TEXT
    else
      printf 'spec-review gate: could not write the block line for %s to %s\n' "$KEY" "$SRL_LOG" >&2
      WARN=${WARN:+$WARN$'\n'}"spec-review gate: ${BT}$KEY${BT} was handed over without an adversarial review, and the gate could not write the review log, so it let the turn end instead of blocking. Ask Claude for the review, or type ${BT}waive review $KEY${BT} to accept the doc as it is."
    fi
  else
    # The release prints nothing: spec-review-waive.sh warns the owner at the next prompt.
    # With no release line written it would find nothing to announce, so this is the one
    # case where the gate warns the owner itself, the only channel left: the spec's
    # warning, character for character, and one sentence saying why it comes now.
    if ! srl_append release "$SESSION" - "$KEY"; then
      printf 'spec-review gate: could not write the release line for %s to %s\n' "$KEY" "$SRL_LOG" >&2
      WARN=${WARN:+$WARN$'\n'}"spec-review gate: ${BT}$KEY${BT} was handed over without an adversarial review (the gate blocked twice, then let go). Ask Claude for the review, or type ${BT}waive review $KEY${BT} to accept the doc as it is. The gate could not write the review log, so it prints this warning at the turn end instead of at your next prompt."
    fi
  fi
done

OUT=""
if [[ -n $REASON ]]; then
  json_esc "$REASON" J
  OUT="\"decision\":\"block\",\"reason\":\"$J\""
fi
if [[ -n $WARN ]]; then
  json_esc "$WARN" J
  OUT="${OUT:+$OUT,}\"systemMessage\":\"$J\""
fi
[[ -n $OUT ]] && printf '{%s}\n' "$OUT"
exit 0
