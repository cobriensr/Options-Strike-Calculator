// The data file for the rule-efficacy signal: every rule that is judged, the
// matcher for the behaviour it targets, and the thresholds. Adding a rule is an
// edit here (plus a positive and a negative sample in tests/rule-matchers.test.mjs,
// which fails for a rule without them); nothing else changes.
//
// A rule entry:
//   id       unique key
//   rule     the rule, in a line
//   source   { kind: 'memory', file, name?, find? }         a file in the memory folder. `name` is its
//                                                           frontmatter name, required when the masker would
//                                                           rewrite the file name (40 unbroken characters or more).
//                                                           `find` is a RegExp for the line that states the rule,
//                                                           so a rewording proposal can show it (optional).
//            { kind: 'claude-md', anchor, lines }           lines of CLAUDE.md found by `git log -L`
//   date     optional { value: 'YYYY-MM-DD', why }: use when the source file holds several
//            rules and its own date is the latest edit to any of them, or when a CLAUDE.md
//            line was edited later without changing the rule
//   known    true for the spec's two named cases: a recurrence is always flagged, even
//            below the 5-event floor
//   remedy   optional { stub, kind, target, title, why, register?, followUp?, caveats? }: what to propose
//            when the rule needs enforcing instead of rewording. `stub` is a file in stubs/ (hook or
//            script) that the proposal shows as a new file at `target`. A rule with no remedy gets a
//            skeleton hook (a rule about a shell or Agent call) or a rewording request (a rule about prose).
//            remedy.incidents is [{ text, ref }]: past cases the proposal cites as evidence, with their transcript references.
//   alsoIn   optional [{ file, find, where, say }]: another file in the checkout that bears on the rule, found by
//            searching for the RegExp `find` (never by a fixed line number). `where` is 'evidence', the one place it goes;
//            `say` is the sentence, with {file} and {line} filled in. Nothing is said when the file or line is not found.
//   watch    what the matcher reads, one or a list of:
//              shell-command   the command of a Bash / PowerShell call
//              agent-call      an Agent / Task call (text = its input as JSON, capped at 2000 characters)
//              tool-call       any call (text = its input as JSON, capped at 2000 characters)
//              assistant-text  an assistant text block (capped at 1000 characters)
//   runs     'any' (default) | 'main' | 'subagent'
//   match    (text, at) => falsy | true | evidence string | { text, possible: true }. at = { ts, ev, run, kind, repoDir }
//            A possible hit looks like the behaviour but cannot be counted as it (a stash whose directory
//            could not be worked out, a time-zone claim in prose): it stays out of every rate and floor,
//            is counted apart under possibleLabel, and is listed in the report.
//   possibleLabel  what a possible hit is called in the report (required when match can return one)
//            (ev.cwd is the directory the call ran in; repoDir is the shared checkout, or null).
//            An event whose text names this tool's own folder is skipped before match is called.
//   per      what the rate is taken over, the kind of call the rule watches:
//              'shell-commands' (events per 100 Bash, PowerShell and Monitor calls)
//              'agent-calls'    (events per 100 Agent and Task calls)
//              'tool-calls'     (events per 100 calls of any kind)
//              'sessions'       (events per session)
//   target   the behaviour, in a line
//   proxy    { strength: 'strong' | 'moderate' | 'weak', note }: how well the matcher
//            stands in for the behaviour, and where a cap or a wording could hide a match
//
// The rules are the ones whose behaviour a transcript can show, the two known cases
// first. Rules with nothing to match are listed in NOT_COVERED.

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  around,
  pipeHidesExitCode,
  sharedCheckoutStash,
  utcGateMismatch,
  utcOffsetMismatch,
} from '../lib/matchers.mjs';
import { redact } from '../lib/redact.mjs';
import { IMPLEMENTER } from '../lib/remedies.mjs';
import { commandShape } from '../lib/shapes.mjs';
import { MINUTE, marketMinutesBetween } from '../lib/time.mjs';

/**
 * The spec fixes the first two. The rest were picked during the build and are
 * listed in the spec; each is the most conservative pick: it avoids claiming a
 * rule works, or calling for a hook, on a small or noisy difference. The report
 * names them.
 */
export const THRESHOLDS = {
  /** Spec: a rule needs at least this many target events across both windows to be judged. */
  floorEvents: 5,
  /** Spec: the window before the rule's date. "Since" is everything from the day after, to the end of the review window. */
  windowDays: 14,
  /** Picked during the build, listed in the spec. keep: the since rate is at most this fraction of the before rate. A milder fall is "reword", not "keep". */
  keepRatio: 0.5,
  /** Picked during the build, listed in the spec. replace with a hook or script: the since rate is at or above this multiple of the before rate (no improvement). */
  replaceRatio: 1,
  /** Picked during the build, listed in the spec. Activity each window needs before its rate means anything: calls of the watched kind (per 100 calls) or sessions (per session). */
  minExposure: {
    'tool-calls': 100,
    'shell-commands': 100,
    'agent-calls': 100,
    sessions: 3,
  },
  /** Picked during the build, listed in the spec. The z for the interval on the rate ratio: 1.96 is a 95% interval. A verdict is given only when the whole interval sits in one band. */
  zScore: 1.96,
  /** The one-sided tail that zScore 1.96 leaves, used for the exact upper bound when nothing happened since the rule. */
  zeroEventTail: 0.025,
  /** Picked during the build, listed in the spec. Days with any activity each window needs: a rule a day or two old is not judged on a burst. */
  minDays: 5,
};

export const WATCH_KINDS = [
  'shell-command',
  'agent-call',
  'tool-call',
  'assistant-text',
];

/** The path of a stub file (hook or script text a proposal can show as a new file). */
export const stubPath = (name) =>
  fileURLToPath(new URL(`../stubs/${name}`, import.meta.url));

const WAITS_FOR_NOTICE =
  /\b(?:I'?ll|I will|I'?m|I am) (?:just )?(?:wait|waiting)(?: for| on)?\b[^.\n]{0,60}\b(?:notice|notification|completion|to (?:finish|complete))/i;
const QUESTION_BY_CODE =
  /\b(?:[Ww]aiting (?:on|for)|[Aa]waiting|[Bb]locked on|[Nn]eeds?|[Pp]ending)\b[^.\n:]{0,30}\b[DIQ]\d{1,2}\b/;
const NEW_CRON_FILE =
  /"file_path":"[^"]*api(?:\\\\|\/)cron(?:\\\\|\/)[A-Za-z0-9_-]+\.ts"/;
const BRIEFED_AGENTS = new Set(['implementer', 'verifier', 'code-reviewer']);
const STANDING_RULE_TEXT =
  /npm run review|Co-Authored-By|--no-verify|git stash|\bTDD\b|failing test first/i;

export const RULES = [
  {
    id: 'pipe-hides-exit-code',
    rule: 'Never pipe a git or gate command inside an && chain: the pipe hides its exit code',
    source: {
      kind: 'memory',
      file: 'feedback_kill_python_pools_and_zsh_split.md',
      name: 'shell-gotchas',
      find: /^5\. \*\*A pipe hides/,
    },
    date: {
      value: '2026-10-29',
      why: "item 5 of the shell-gotchas file was written after the prettier-then-commit hit; the file's own modified date is later, from items 9 and 10",
    },
    known: true,
    remedy: {
      stub: 'pipe-exit-guard.mjs',
      kind: 'hook',
      target: '.claude/hooks/pipe-exit-guard.mjs',
      title: 'Block a piped git or gate step before && with a hook',
      why: 'A pipe hides the exit code of a git or gate step, so an && chain carries on after the step failed. It cost a commit once (the second incident below), and a similar one earlier used `;` rather than `&&` (the first). The rule is written down and has been broken again, so a note in memory is not enough. This hook refuses such a command before it runs, using the same matcher the report counts with.',
      incidents: [
        {
          text: 'a spec commit ran straight after `prettier --check` piped through `tail -2` flagged the file. The pipe and the commit were joined by `;` there, so the pipe was not what let it through; the memory counts it as the same lesson.',
          ref: '22222222-2222-2222-2222-222222222222/subagents/agent-a2222222222222222.jsonl:878',
        },
        {
          text: '`git rebase --continue | tail -2 && git add && git commit` committed after the continue failed ("You must edit all merge conflicts"), folding another commit into this one.',
          ref: '33333333-3333-3333-3333-333333333333.jsonl:6654',
        },
      ],
      register:
        'Add to `hooks.PreToolUse` in `.claude/settings.json`, the same shape as the `no-verify-guard.sh` entry: `{ "matcher": "Bash|PowerShell", "hooks": [{ "type": "command", "command": "\\"$CLAUDE_PROJECT_DIR\\"/.claude/hooks/pipe-exit-guard.sh", "timeout": 30, "onFailure": "continue" }] }`. Register the `.sh`, not the `.mjs`: the `.sh` is the bash fast exit that hands the payload to the `.mjs` beside it.',
      followUp: [
        'Probe it with a real tool call that should trigger it, from the repo root and from a subdirectory (`project_claude_hooks_contract` in memory says why a hand run is not enough).',
      ],
      caveats: [
        'The hook refuses (deny), like `no-verify-guard.sh`: an "ask" can be settled silently in auto mode. Change `deny` to `ask` in the stub for a softer start.',
        'It imports the matcher from `.claude/scripts/weekly-review/lib/matchers.mjs`, so it breaks (and fails open, the command runs) if that folder moves.',
        'The matcher reads command text only and cannot tell whether the hidden failure mattered. Read the first week of refusals for false positives.',
        "Cost: register the `.sh`, not the `.mjs`. The `.mjs` alone starts Node on every Bash and PowerShell call, unlike the existing hooks, which exit early in bash; Node's start is about 90 ms when the machine is quiet and several hundred under load here (measured 2026-11-06). The `.sh` does one bash glob test, `[[ \"$INPUT\" == *'|'*'&&'* ]] || exit 0`, and starts Node only for a command that holds a pipe and then `&&`. Measured 2026-11-07, a command without both costs bash's own start (median 74 ms), and one with both adds the Node start (about 150 ms quiet, several hundred under load).",
      ],
    },
    // Where the rule is already written down, found by search, so the proposal can say it was written and still broken.
    alsoIn: [
      {
        file: IMPLEMENTER,
        find: /Pipe a git or gate command inside an `&&` chain/,
        where: 'evidence',
        say: 'The rule is already in {file} (line {line}), as well as in memory, and was still broken.',
      },
    ],
    watch: 'shell-command',
    match: (command) => pipeHidesExitCode(command),
    per: 'shell-commands',
    target:
      'a shell command with a pipe on a git or gate step that && then follows',
    proxy: {
      strength: 'moderate',
      note: 'Reads the command text only, so it cannot tell whether the failure that was hidden mattered. The git or gate must be the command itself (a gate name as an argument, as in `cat eslint.config.ts`, is not one; python -m pytest counts whatever holds the interpreter, python3, py or $PY) and the pipe must filter its output (tail, head, grep, tee...); a pipe into diff, or `git archive | tar`, hands data on and is ignored, as is a read-only git step (status, log, diff, merge-base, for-each-ref and the like, and the look-only forms of the subcommands that also write: `branch` (no words, `-a`, `-r`, `-v`, `-l` with patterns, `--contains X`), `tag` (bare, `-l`, `-n`, `--contains X`), `remote` (bare, `-v`, `show`, `get-url`), `config` (`--get`, `--list`, one key, and only the flags that choose where or how to read: an abbreviated or unknown flag such as `--rem` is flagged), `reflog` (bare, `show`, `exists`, or a ref, and no `expire`, `delete` or `drop`), `worktree list`, `stash list` / `show` / `create`, `submodule status`; a value after `-C`, `--git-dir`, `--work-tree` or `--namespace` is not the subcommand, and a redirection such as `2>&1` is not a word). A form of those subcommands that is not recognised is flagged, since a missed write is what the rule is about: `git branch -D x`, `git tag v1`, `git config user.name S`, `git remote add`. A PowerShell here-string (`@\'...\'@`) is blanked like a quoted message, and `|&` and a `.cmd` launcher (`npm.cmd`) count like `|` and `npm`. A launcher in front (`uv run python -m pytest`) is a limit and is missed. Accepted gaps, not chased: a quoted or variable word after `-l` / `--list` on `branch` or `tag` is taken to be a pattern, so `git branch -l "-D" x` is missed (closing it would refuse `git branch --list "feat/*"`); a quoted ref after `reflog` is refused, on the safe side; a partly quoted `reflog` subcommand (`git reflog "ex"pire`) reads as a ref, because a quoted string is blanked to one letter; a quoted flag alone in `config` (`git config "--edit"`) reads as a key word, like a quoted flag after `-l`; `set +o pipefail`, or any command that merely names `pipefail` or `PIPESTATUS`, even inside a string, is taken to have handled the exit code; PowerShell filters (`Select-Object`, `Select-String`, `Tee-Object`) are not in the filter list, which rarely matters because PowerShell 5.1 has no `&&`. A command longer than 2000 characters is cut, so a chain past that point is not seen.',
    },
  },
  {
    id: 'utc-offset-mismatch',
    rule: 'Check which UTC offset applies on the day: CDT is 5 hours, CST is 6, and CST runs from the first Sunday of November',
    source: {
      kind: 'memory',
      file: 'feedback_kill_python_pools_and_zsh_split.md',
      name: 'shell-gotchas',
      find: /^7\. \*\*Git Bash on this Windows box has no tz database/,
    },
    date: {
      value: '2026-10-29',
      why: "item 7 of the shell-gotchas file was written after the Git Bash TZ hit; the file's own modified date is later, from items 9 and 10",
    },
    known: true,
    remedy: {
      stub: 'ct-to-utc.mjs',
      kind: 'script',
      target: '.claude/scripts/ct-to-utc.mjs',
      title:
        'Add a Central-to-UTC script so nobody subtracts the offset by hand',
      why: 'A UTC wake-up was worked out by hand with the summer offset (5 hours) a few days after the clocks went back, so it fired an hour early. The rule is written down and the mistake came back, so the arithmetic itself has to go. This script takes a Central time and prints the UTC time using the offset in force on that day, from the time-zone database.',
      followUp: [
        'Change item 7 of the shell-gotchas memory to name it: `node .claude/scripts/ct-to-utc.mjs 09:50` prints the UTC time; never subtract the offset by hand.',
        'A wait on `date -u +%H%M` can take its threshold from `node .claude/scripts/ct-to-utc.mjs 09:50 --hhmm`.',
      ],
      caveats: [
        'The script prevents the hand arithmetic; it does nothing for someone who does not use it, so the memory line has to point at it.',
      ],
    },
    watch: ['assistant-text', 'shell-command'],
    // A shell command is read by the gate reader only. Prose is read by the text reader, and a prose hit is
    // only a possible one: in practice none of its text hits was a wrong wake-up.
    match: (text, at) => {
      if (at.kind === 'shell-command') {
        const gate = utcGateMismatch(text, at.ev.input?.description, at.ts);
        return gate ? `gate: ${gate}` : null;
      }
      const prose = utcOffsetMismatch(text, at.ts);
      return prose ? { text: `text: ${prose}`, possible: true } : null;
    },
    possibleLabel: 'text hits',
    per: 'shell-commands',
    target:
      'a CT-to-UTC conversion that uses the offset of the other half of the year: a date -u wait whose UTC time does not fit the Central time in its description (counted); prose naming the wrong offset (possible only)',
    proxy: {
      strength: 'moderate',
      note: "Two readers, and only the first counts. The gate reader is the real incident: a wait on `date -u +%H%M` (the + may sit inside the quotes) against a fixed HHMM, with the Central time named in the call's description or its echo; the gap between the two must come to exactly 5 or 6 hours to count as a conversion, and it is compared with the offset in force when the call was made. A wait on a date other than today is judged on today. It runs on shell commands only. Limits, not chased: an epoch wait (date +%s), sleep arithmetic, PowerShell clocks, a threshold held in a variable, and a Central time named in neither the description nor the command. The text reader looks in assistant text for CDT, CST, UTC-5, UTC-6 or a 5 or 6 hour shift next to a mention of UTC; its hits are possible only (shown tagged text, never counted as a recurrence, a rate or a floor), because it cannot tell a conversion made for another date from one made for today (a full date in the text near the claim is used when there is one) and in practice found none that were wrong. Assistant text is cut at 1000 characters, commands at 2000, a description at 200. Before the clocks changed, a wrong CDT claim is invisible. The rate is per shell command.",
    },
  },
  {
    id: 'ask-rule-in-subagent-market-hours',
    rule: 'No ask-rule commands (git checkout --, rm -r, ...) in a subagent during market hours: they wait on the owner, silently',
    source: { kind: 'memory', file: 'feedback_git_restore_needs_user.md' },
    watch: 'shell-command',
    runs: 'subagent',
    match: (command, at) => {
      const tag = commandShape(command)
        .split('+')
        .find((t) => t.startsWith('ask-rule:'));
      return tag && marketMinutesBetween(at.ts, at.ts + MINUTE) > 0
        ? `${tag}: ${command.slice(0, 150)}`
        : null;
    },
    per: 'shell-commands',
    target:
      'a subagent shell command that matches a permissions.ask rule, issued Mon-Fri 08:30-15:00 CT',
    proxy: {
      strength: 'strong',
      note: 'The ask-rule list is a copy of the user settings (lib/shapes.mjs) and drifts if they change. Holidays count as market hours. A command longer than 2000 characters is cut.',
    },
  },
  {
    id: 'agent-call-without-model',
    rule: 'Pass model on every Agent call: Sonnet by default, Opus only for architecture or a final large review',
    source: {
      kind: 'memory',
      file: 'feedback_subagent_model.md',
      find: /^Pass `model` on every Agent call/,
    },
    watch: 'agent-call',
    match: (text, at) => !at.ev.input.model,
    per: 'agent-calls',
    target: 'an Agent or Task call with no model parameter',
    proxy: {
      strength: 'strong',
      note: 'Direct. The rate is the share of Agent calls that passed no model, so it does not move with how much else the session did that day.',
    },
  },
  {
    id: 'waiting-for-completion-notice',
    rule: 'Never end a turn waiting for a completion notice; arm a deadline watcher, or poll the output file',
    source: {
      kind: 'memory',
      file: 'feedback_watch_background_processes.md',
      find: /^\*\*Never end a turn with work in flight/,
    },
    date: {
      value: '2026-10-29',
      why: "the never-end-a-turn paragraph is dated by the incident it cites; the file's own modified date is a later edit",
    },
    watch: 'assistant-text',
    match: (text, at) =>
      at.ev.stopReason === 'end_turn' ? around(text, WAITS_FOR_NOTICE) : null,
    per: 'sessions',
    target:
      'assistant text, in a message that ends the turn, saying it will wait for a notice or notification',
    proxy: {
      strength: 'weak',
      note: 'Wording only: a first-person "I\'ll wait for / I\'m waiting for" followed within 60 characters by notice, notification, completion or "to finish", in a message whose stop reason is end_turn. A message that goes on to call a tool (for most hits, a watcher or a poll) is not a stalled turn and is not counted. It misses the same stall phrased any other way, and a turn that ends this way with a watcher already armed is counted. Assistant text is cut at 1000 characters.',
    },
  },
  {
    id: 'open-question-by-code',
    rule: 'Restate every open question in full; never point at a code (D4, I4, Q3) alone',
    source: {
      kind: 'memory',
      file: 'feedback_restate_open_questions.md',
      find: /^When a turn ends waiting on the owner/,
    },
    watch: 'assistant-text',
    match: (text, at) =>
      at.ev.stopReason === 'end_turn' ? around(text, QUESTION_BY_CODE) : null,
    per: 'sessions',
    target:
      'assistant text, in a message that ends the turn, that waits on a question named only by a code',
    proxy: {
      strength: 'weak',
      note: 'Looks for "waiting on / need / pending" within 30 characters of a D, I or Q code, in a message whose stop reason is end_turn (the rule is about a turn that ends waiting on the owner). A code beside its full text, which the rule allows, matches too, and a code used without those words does not. Assistant text is cut at 1000 characters.',
    },
  },
  {
    id: 'git-stash',
    rule: 'Never git stash in a working tree other sessions may share',
    source: {
      kind: 'memory',
      file: 'feedback_parallel_agents_worktrees.md',
      find: /^\*\*ABSOLUTE RULE: do not run `git stash`/,
    },
    watch: 'shell-command',
    match: (command, at) => sharedCheckoutStash(command, at.ev.cwd, at.repoDir),
    possibleLabel: 'stashes that could not be placed',
    per: 'shell-commands',
    target: 'a git stash (not list, show or create) run in the shared checkout',
    proxy: {
      strength: 'strong',
      note: "The directory is worked out from the call's cwd, each cd, pushd or Set-Location before the stash, and git -C; global flags such as --no-pager are skipped. A stash in a worktree under .worktrees/ or in another repository is not counted, since the rule is about the checkout other sessions share. A stash whose directory cannot be worked out (no cwd, a variable or substitution in a cd or -C, a cd inside a subshell) is neither a violation nor clean: it is counted apart as one that could not be placed, shown on the row and listed in the report. With no repository given nothing is counted. A cd inside a function or a loop is read as if it applied to what follows. A command longer than 2000 characters is cut.",
    },
  },
  {
    id: 'new-uw-cron-instead-of-websocket',
    rule: 'Unusual Whales data on a websocket channel goes into uw-stream; do not add a polling cron for it',
    source: {
      kind: 'claude-md',
      anchor: 'Unusual Whales: websocket over REST',
      lines: 4,
    },
    watch: 'tool-call',
    match: (text, at) =>
      at.ev.name === 'Write' ? around(text, NEW_CRON_FILE) : null,
    per: 'tool-calls',
    target: 'a Write call that creates (or fully rewrites) a file in api/cron/',
    proxy: {
      strength: 'weak',
      note: 'The rate is per tool call of any kind, not per Write call. Sees a file written under api/cron/, not what the cron fetches, so it also matches crons that have nothing to do with Unusual Whales, and a whole-file rewrite of an existing one. Edits to an existing cron are not seen.',
    },
  },
  {
    id: 'briefs-repeat-standing-rules',
    rule: 'Implementer and reviewer briefs carry scope only; standing rules live in the agent definitions',
    source: {
      kind: 'claude-md',
      anchor: 'Implementer and reviewer briefs carry scope only',
      lines: 1,
    },
    date: {
      value: '2026-11-04',
      why: 'its CLAUDE.md line was edited only to drop a local-only note when .claude/ was published; the rule dates from commit 122f0861d',
    },
    watch: 'agent-call',
    match: (text, at) =>
      BRIEFED_AGENTS.has(at.ev.input.subagentType)
        ? around(text, STANDING_RULE_TEXT)
        : null,
    per: 'agent-calls',
    target:
      'an implementer, verifier or code-reviewer brief that restates a standing rule',
    proxy: {
      strength: 'weak',
      note: 'Only the first 2000 characters of the call are read, so a rule repeated deeper in a long brief is missed. The phrase list is short (npm run review, Co-Authored-By, --no-verify, git stash, TDD, failing test first). Those agent types may not have existed in the before window, which then shows no events.',
    },
  },
];

/** Newer rules that a transcript cannot show, so no matcher is possible. Shown in the report. */
export const NOT_COVERED = [
  {
    rule: 'uw-spec-vs-live',
    why: 'it asks for curl probes of new fields and units; a probe is an ordinary command, with nothing to tell it from any other',
  },
  {
    rule: 'tests-never-touch-db',
    why: 'the behaviour is in test code, and a transcript shows no connection attempt',
  },
  {
    rule: 'shell-gotchas items 9 and 10',
    why: 'written on the day this tool was first built and run, so they had no "since" window then; give them a matcher once they have one',
  },
  {
    rule: 'boto3-shared-client, push-race-disjoint-rebase, keep-unread-data-collectors',
    why: 'each depends on what code does, or on a judgement, not on a command or a phrase',
  },
];

const SOURCE_KEYS = { memory: ['file'], 'claude-md': ['anchor'] };
const STRENGTHS = new Set(['strong', 'moderate', 'weak']);

/** Throws on a malformed entry, so a bad edit fails loudly instead of as a blank row. */
export function checkRules(rules) {
  const ids = new Set();
  for (const r of rules) {
    const fail = (what) => {
      throw new Error(`rule "${r?.id}": ${what}`);
    };
    if (typeof r?.id !== 'string' || !r.id)
      throw new Error('every rule needs an id');
    if (ids.has(r.id)) fail('the id is used twice');
    ids.add(r.id);
    if (typeof r.rule !== 'string' || !r.rule) fail('missing rule text');
    if (typeof r.target !== 'string' || !r.target) fail('missing target');
    const keys = SOURCE_KEYS[r.source?.kind];
    if (
      !keys ||
      keys.some((k) => typeof r.source[k] !== 'string' || !r.source[k])
    )
      fail(
        'source must be { kind: "memory", file } or { kind: "claude-md", anchor }',
      );
    if (r.source.kind === 'memory') {
      if (r.source.find !== undefined && !(r.source.find instanceof RegExp))
        fail('source.find must be a RegExp');
      if (
        redact(r.source.file) !== r.source.file &&
        !(
          typeof r.source.name === 'string' &&
          r.source.name &&
          redact(r.source.name) === r.source.name
        )
      )
        fail(
          'the masker would rewrite this file name, so source.name (a name it leaves alone) is needed to print it',
        );
    }
    if (
      r.date !== undefined &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(r.date.value ?? '') ||
        typeof r.date.why !== 'string' ||
        !r.date.why)
    )
      fail('date must be { value: YYYY-MM-DD, why }');
    const watch = Array.isArray(r.watch) ? r.watch : [r.watch];
    if (watch.length === 0 || !watch.every((w) => WATCH_KINDS.includes(w)))
      fail(`watch must be one or more of ${WATCH_KINDS.join(', ')}`);
    if (r.runs !== undefined && !['any', 'main', 'subagent'].includes(r.runs))
      fail('runs must be any, main or subagent');
    if (typeof r.match !== 'function') fail('match must be a function');
    if (!(r.per in THRESHOLDS.minExposure))
      fail('per must be tool-calls, shell-commands, agent-calls or sessions');
    if (
      r.possibleLabel !== undefined &&
      (typeof r.possibleLabel !== 'string' || !r.possibleLabel)
    )
      fail('possibleLabel must be a non-empty string');
    if (
      !STRENGTHS.has(r.proxy?.strength) ||
      typeof r.proxy.note !== 'string' ||
      !r.proxy.note
    )
      fail('proxy needs a strength and a note saying how weak it is');
    if (r.remedy !== undefined) {
      const m = r.remedy;
      if (!['hook', 'script'].includes(m.kind))
        fail('remedy.kind must be hook or script');
      for (const key of ['stub', 'target', 'title', 'why'])
        if (typeof m[key] !== 'string' || !m[key]) fail(`remedy needs ${key}`);
      if (!existsSync(stubPath(m.stub)))
        fail(`remedy.stub "${m.stub}" is not a file in stubs/`);
      for (const key of ['followUp', 'caveats'])
        if (
          m[key] !== undefined &&
          !(
            Array.isArray(m[key]) &&
            m[key].every((x) => typeof x === 'string' && x)
          )
        )
          fail(`remedy.${key} must be a list of text`);
      if (
        m.incidents !== undefined &&
        !(
          Array.isArray(m.incidents) &&
          m.incidents.every(
            (i) =>
              typeof i?.text === 'string' &&
              i.text &&
              typeof i.ref === 'string' &&
              /\.jsonl:\d+$/.test(i.ref),
          )
        )
      )
        fail(
          'remedy.incidents must be a list of { text, ref } with a transcript reference (file.jsonl:line)',
        );
    }
    if (
      r.alsoIn !== undefined &&
      !(
        Array.isArray(r.alsoIn) &&
        r.alsoIn.every(
          (a) =>
            typeof a?.file === 'string' &&
            a.file &&
            a.find instanceof RegExp &&
            a.where === 'evidence' &&
            typeof a.say === 'string' &&
            a.say.includes('{line}'),
        )
      )
    )
      fail(
        'alsoIn must be a list of { file, find: RegExp, where: evidence, say with {line} }',
      );
  }
  return rules;
}
