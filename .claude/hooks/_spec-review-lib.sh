# Shared parsing for the spec review gate's hooks (spec-review-*.sh). Sourced,
# never run. Design: docs/superpowers/specs/2026-11-21-spec-review-gate-design.md.
#
# The review log is <.claude>/state/spec-reviews.tsv, found from this file's own
# location (<hooks dir>/../state/). One event per line, six tab-separated
# fields: epoch event session agent key path, "-" for a field an event doesn't
# use. Appends are one short line each, so concurrent sessions need no lock.
# srl_append reads the log first, to decide on a leading newline. Two sessions
# appending at the same instant to a log that lacks its final newline can each
# add one, which leaves one blank line. Readers match lines at (^|\n), so a
# blank line changes nothing.
#
# Bash builtins only: no python, node, git, cat, sed, grep or date, and no $(...).
# Why: a hook that starts a child process once cost 20.6 s on a busy box
# against 1.6 s by hand, and missed its timeout. Each function below sets its
# out-variable through a nameref (local -n), so none forks. Their own variables
# start with _srl_, so a caller's out-variable can't share a name with one (a
# nameref to its own name is circular).
#
# Callers run under `set -u` and without -e, so nothing here may expand an
# unset variable: a failed lookup returns 1, and the caller decides.

_srl_self=${BASH_SOURCE[0]//\\//} # a Windows hook path may use either slash
if [[ $_srl_self == */* ]]; then _srl_self=${_srl_self%/*}; else _srl_self=.; fi
SRL_LOG=$_srl_self/../state/spec-reviews.tsv
unset _srl_self

SRL_INPUT=""

# Reads all of stdin (the hook's JSON payload) into SRL_INPUT, byte for byte; ""
# for no input. A count past any real payload makes `read -N` read to the end of
# input. It takes a pipe in blocks, where `read -d ''` took it a byte at a time;
# every hook reads its payload here, so that cost was on every tool call and turn
# end (the measured times are in the comment above the timing cases in
# spec-review-gate.test.mjs). Unlike `-d ''`, which stops at a NUL byte, it reads
# past one (the NUL is dropped); a JSON payload has none.
srl_read_input() {
  SRL_INPUT=""
  IFS= read -r -N 1000000000 SRL_INPUT || true # read returns 1 at end of input
}

# srl_field NAME OUTVAR: the first "NAME": "..." string value in SRL_INPUT, still
# JSON-escaped. Returns 1 when absent. A key inside a string value can't match,
# since there its quotes arrive escaped (\"NAME\").
srl_field() {
  local -n _srl_fout=$2
  local _srl_fre='"'"$1"'"[[:space:]]*:[[:space:]]*"(([^"\\]|\\.)*)"'
  [[ $SRL_INPUT =~ $_srl_fre ]] || return 1
  _srl_fout=${BASH_REMATCH[1]}
}

# srl_norm IN OUTVAR: IN with each \\ pair, then each single \, turned into /,
# lower-cased, and a leading MSYS /x/ rewritten as x:/. Compares paths the way
# Windows does, whatever form the payload or CLAUDE_PROJECT_DIR used.
srl_norm() {
  local -n _srl_nout=$2
  local _srl_nv=$1
  _srl_nv=${_srl_nv//\\\\//}
  _srl_nv=${_srl_nv//\\//}
  _srl_nv=${_srl_nv,,}
  if [[ $_srl_nv == /[a-z]/* ]]; then _srl_nv=${_srl_nv:1:1}:${_srl_nv:2}; fi
  _srl_nout=$_srl_nv
}

# srl_keys TEXT OUTARRAY: the doc keys (specs/<name>.md or plans/<name>.md) that
# docs/superpowers/(specs|plans)/<name>.md names in TEXT, normalised first, so a
# Windows path, a relative path and a path at the start of a line all match.
# Deduplicated, in first-seen order. An empty array means none.
# <name> is the whole run of [a-z0-9._-] after the folder, and it must end at
# .md: foo.mdx and foo.md.bak name no doc. Periods that end a sentence ("see
# specs/foo.md.") are not part of the name.
# The match also captures the rest of the text, which becomes the text to search
# next. Cutting the match off with ${text#*"$match"} instead is quadratic: it
# took 8.4 s on a 100 KB text where this takes a millisecond.
srl_keys() {
  local -n _srl_karr=$2
  local _srl_kt _srl_kd _srl_kn _srl_kk _srl_ki
  local _srl_kre='docs/superpowers/(specs|plans)/([a-z0-9._-]+)(.*)'
  _srl_karr=()
  srl_norm "$1" _srl_kt
  while [[ $_srl_kt =~ $_srl_kre ]]; do
    _srl_kd=${BASH_REMATCH[1]}
    _srl_kn=${BASH_REMATCH[2]}
    _srl_kt=${BASH_REMATCH[3]}
    while [[ $_srl_kn == *. ]]; do _srl_kn=${_srl_kn%.}; done
    [[ $_srl_kn == ?*.md ]] || continue
    _srl_kk=$_srl_kd/$_srl_kn
    for _srl_ki in "${_srl_karr[@]}"; do
      [[ $_srl_ki == "$_srl_kk" ]] && continue 2
    done
    _srl_karr+=("$_srl_kk")
  done
}

# srl_waiver_unescape TEXT OUTVAR: TEXT, the raw content of a JSON string
# (escapes kept), as plain text for the waiver's readers. Escapes are read as
# JSON does, left to right: an escaped backslash pair first (a Windows path's
# \\next-steps.md is a separator and a name, not a line break), then \n, \t and
# \r as the word breaks they are (a key on the next line), then srl_norm for
# what is left. Idempotent, so a text it has already read can go through again.
srl_waiver_unescape() {
  local -n _srl_uout=$2
  local _srl_ut=${1//\\\\//}
  _srl_ut=${_srl_ut//\\n/ }
  _srl_ut=${_srl_ut//\\t/ }
  _srl_ut=${_srl_ut//\\r/ }
  srl_norm "$_srl_ut" _srl_uout
}

# srl_waiver_keys TEXT OUTARRAY: the doc keys TEXT names, for the owner's waiver
# phrase only. TEXT is the raw content of a JSON string (escapes kept, see
# srl_waiver_unescape). Unlike srl_keys it takes a bare key (specs/x.md,
# plans/y.md) as well as a full path, since that is what the owner types;
# srl_keys stays strict so that a brief's bare "specs/x.md" can't make the start
# recorder log a review.
# A folder name counts only when the character before it isn't part of a name
# ([a-z0-9._-]), so myspecs/x.md is no key; the name rules are srl_keys's (it
# must end at .md, and a sentence period isn't part of it).
# Deduplicated, in first-seen order.
srl_waiver_keys() {
  local -n _srl_warr=$2
  local _srl_wt _srl_wd _srl_wn _srl_wk _srl_wi
  local _srl_wre='(^|[^a-z0-9._-])(specs|plans)/([a-z0-9._-]+)(.*)'
  _srl_warr=()
  srl_waiver_unescape "$1" _srl_wt
  while [[ $_srl_wt =~ $_srl_wre ]]; do
    _srl_wd=${BASH_REMATCH[2]}
    _srl_wn=${BASH_REMATCH[3]}
    _srl_wt=${BASH_REMATCH[4]}
    while [[ $_srl_wn == *. ]]; do _srl_wn=${_srl_wn%.}; done
    [[ $_srl_wn == ?*.md ]] || continue
    _srl_wk=$_srl_wd/$_srl_wn
    for _srl_wi in "${_srl_warr[@]}"; do
      [[ $_srl_wi == "$_srl_wk" ]] && continue 2
    done
    _srl_warr+=("$_srl_wk")
  done
}

# srl_waiver_list TEXT WAIVEDARRAY LATERARRAY: what the owner's waiver phrase
# waives, and what it only names. TEXT is what follows the phrase, as
# srl_waiver_keys takes it: the raw content of a JSON string, escapes kept.
# Only the list right after the phrase is waived (owner, 2026-11-24), so
# `waive review specs/a.md, then look at plans/b.md` waives specs/a.md alone.
# WAIVEDARRAY gets the list's keys and LATERARRAY the keys named after it, each
# deduplicated and in first-seen order; a later key that is also in the list is
# not "later".
# The list is words separated by whitespace, commas, semicolons, "&", colons
# (except the one in a drive letter, c:/..., which is followed by a slash) and
# the word "and". A word is a key when, with the backticks and quotes around it
# and the periods after it taken off, srl_waiver_keys reads exactly one key in
# it and it is nothing but that key or a path to it: specs/x.md, a relative or
# full path with either slash. The first word that isn't a key or a separator
# ends the list, and the text from that word on is searched once for the keys
# named later. So foo.mdx, myspecs/x.md and docs/tmp/r.md end the list, and so
# does a path with a space in it, at the space (the part after it is searched
# for keys like any later text).
# A key may end with a sentence period, and the period ends the list after that
# key: `specs/a.md. plans/b.md can wait` waives specs/a.md alone, and the text
# after the key is searched for later keys. Only periods after the name count
# (specs/v1.2-x.md has two inside it), whether or not a quote or backtick sits
# between them and the key.
# Escapes are read as srl_waiver_keys reads them (srl_waiver_unescape), plus \"
# as a quote, which is taken first: in valid JSON a quote is always preceded by
# an odd run of backslashes, and the leftmost \" is the last of them.
# Each word is taken by one regex that also captures the text after it, as
# srl_keys does, and the walk stops at the list's end: the text after the list
# is never cut once per word, which is quadratic (see srl_keys; 38 s on 200 KB
# of ordinary words on this box, 2026-11-24). The list itself costs one regex
# pass over the text left after each key, as srl_waiver_keys does: 500 keys took
# 1.7 s and 1000 took 7.4 s (srl_waiver_keys alone, 1.9 s and 9.1 s), so about
# 2,000 keys would pass the hook's 30 s timeout. A typed line is under 800
# characters (a longer paste arrives wrapped and silent): about 70 short keys,
# which took 0.08 s.
srl_waiver_list() {
  local -n _srl_wlwout=$2
  local -n _srl_wllout=$3
  local _srl_wlt _srl_wlword _srl_wlnext _srl_wlcore _srl_wlperiod _srl_wlk _srl_wli _srl_wlseen
  local -a _srl_wlone _srl_wlrest
  local _srl_wlq=$'`\'"' # the wrappers a key may sit in: backtick, ' and "
  local _srl_wlwre='^[[:space:],;&:]*((:/|[^[:space:],;&:])+)(.*)'
  local _srl_wlcre="^[$_srl_wlq]*(.*[^$_srl_wlq.])?([$_srl_wlq.]*)\$"
  local _srl_wlsre='^(.*/)?(specs|plans)/[a-z0-9._-]+$'
  _srl_wlwout=()
  _srl_wllout=()
  _srl_wlt=${1//\\\"/\"}
  srl_waiver_unescape "$_srl_wlt" _srl_wlt
  while [[ $_srl_wlt =~ $_srl_wlwre ]]; do
    _srl_wlword=${BASH_REMATCH[1]}
    _srl_wlnext=${BASH_REMATCH[3]}
    if [[ $_srl_wlword != and ]]; then
      # Matches whatever the word holds: a word (it has no line break) is some
      # leading quotes, a core that ends in neither a quote nor a period, and
      # some trailing quotes and periods, any of the three possibly empty. A word
      # of nothing but quotes and periods has an empty core, which is no key.
      # One exception: in a UTF-8 locale a word that holds an invalid byte
      # doesn't match. Bash then clears BASH_REMATCH, so the core below is empty
      # and the list ends at that word, which is safe: nothing after it is
      # waived, and a key named later is only reported as not waived.
      [[ $_srl_wlword =~ $_srl_wlcre ]]
      _srl_wlcore=${BASH_REMATCH[1]-}
      _srl_wlperiod=${BASH_REMATCH[2]-}
      [[ $_srl_wlcore =~ $_srl_wlsre ]] || break
      srl_waiver_keys "$_srl_wlcore" _srl_wlone
      (( ${#_srl_wlone[@]} == 1 )) || break
      _srl_wlk=${_srl_wlone[0]}
      _srl_wlseen=0
      for _srl_wli in "${_srl_wlwout[@]}"; do
        [[ $_srl_wli == "$_srl_wlk" ]] && _srl_wlseen=1
      done
      (( _srl_wlseen )) || _srl_wlwout+=("$_srl_wlk")
      if [[ $_srl_wlperiod == *.* ]]; then
        _srl_wlt=$_srl_wlnext
        break
      fi
    fi
    _srl_wlt=$_srl_wlnext
  done
  srl_waiver_keys "$_srl_wlt" _srl_wlrest
  for _srl_wlk in "${_srl_wlrest[@]}"; do
    for _srl_wli in "${_srl_wlwout[@]}"; do
      [[ $_srl_wli == "$_srl_wlk" ]] && continue 2
    done
    _srl_wllout+=("$_srl_wlk")
  done
}

# srl_now OUTVAR: epoch seconds.
srl_now() {
  printf -v "$1" '%(%s)T' -1
}

# srl_state_ok: returns 0 when the state folder (the log's folder) exists.
# Otherwise it says so on stderr, "spec-review gate: no state folder at <dir>",
# and returns 1. One place for that wording: srl_append and the TeammateIdle
# lookup in spec-review-record.sh call it, and the Stop gate will too.
srl_state_ok() {
  local _srl_sdir=${SRL_LOG%/*}
  [[ -d $_srl_sdir ]] && return 0
  printf 'spec-review gate: no state folder at %s\n' "$_srl_sdir" >&2
  return 1
}

# srl_read_log OUTVAR: the whole log, byte for byte (a hand-edited log can lack
# its final newline or end its lines in CRLF); empty when it is missing, empty
# or not a regular file, and nothing on stderr then. `read -N` with a count past
# any real log reads a regular file in blocks: 2.7 ms for 427 KB on this box,
# against 573 ms for `read -d ''`, which reads it a byte at a time (2026-11-24).
# The log only grows, so linear in its size is the bar for every caller.
srl_read_log() {
  local -n _srl_lout=$1
  _srl_lout=""
  [[ -f $SRL_LOG ]] || return 0
  IFS= read -r -N 1000000000 _srl_lout < "$SRL_LOG" # returns 1 at end of input
  return 0
}

# srl_append EVENT SESSION AGENT KEY PATH: appends one line to the log; an empty
# or missing field is written as "-". Without the state/ folder it says so on
# stderr and returns 0, so a missing folder never fails a hook. A write that
# fails (the log is a directory, the disk is full) returns the redirect's
# non-zero status, with bash's own message on stderr. A caller that must know
# its line landed (the Stop gate's block and release lines) checks the status;
# the recorders end in `exit 0` and ignore it.
# When the log's last byte isn't a newline (an editor dropped it: a start line
# once got a done glued onto its end, and the next idle then added a second,
# clean one), the line is written after a newline of its own, so the last line
# stays as it was and the new one starts on a line of its own. A log that ends
# in a newline (a CRLF log does), an empty log and a missing one get none. The
# newline and the line go out in one printf and one >>, so the append is still
# a single short write.
srl_append() {
  srl_state_ok || return 0
  local _srl_atext _srl_lead="" _srl_at
  srl_read_log _srl_atext
  if [[ -n $_srl_atext && ${_srl_atext: -1} != $'\n' ]]; then _srl_lead=$'\n'; fi
  srl_now _srl_at
  printf '%s%s\t%s\t%s\t%s\t%s\t%s\n' "$_srl_lead" "$_srl_at" "${1:--}" "${2:--}" "${3:--}" "${4:--}" "${5:--}" >> "$SRL_LOG"
}
