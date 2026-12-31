/**
 * Reads the output of `npm run review` and says, per stage, whether it
 * passed, failed, was never reached or was left out of the plan, with the first
 * few error lines of a failed stage. Pure text in, text out: the CLI wrapper is
 * scripts/review-summary.mjs.
 *
 * The run prints its plan before any stage output (`review-gate: plan scripts
 * [scripts-vitest], ...`, see gate-plan.mjs). Ahead of it come only waiting
 * lines and, from a branch gate, its hint. The stages that plan does not run
 * (`stagesFor`, which reads the Vitest stages in the brackets) are
 * `skipped (not in this plan)`. That is decided first, from the plan alone: a
 * stage the plan left out is neither a `pass`, which a later stage that ran
 * would otherwise give it, nor `not reached`, which says the run stopped short.
 * A log with no plan line, from before the plans, reads as a full plan, and so
 * does one whose line `parsePlanLine` refuses (an unknown area, or brackets
 * where this gate prints none). A `scripts` or `guarded` plan line with no
 * brackets is from before the scripts config, and reads as that gate's own
 * plan: one app Vitest run, which included the scripts tests, so a failing one
 * still fails `vitest`, and the stages that gate never ran read as skipped.
 * The line counts only before the chain starts, since a test can print
 * anything. The `review` banner and the plan line come before any stage
 * prints, so a log that ends there ends in the first stage the plan runs (a
 * guarded plan starts at its first Vitest stage, a plan with nothing to check
 * at the seal), and that stage is the one a failed `clear` or a hold-cap kill
 * before any output is charged to.
 *
 * The chain is `a && b && ...`, so the first failing stage ends the run. Two
 * of the stages print nothing when they pass (tsc, eslint), so a stage with
 * no result line of its own counts as passed when a later stage ran. A stage
 * the log ends in, without a result line, counts as failed: a killed or
 * truncated run must not read as a pass.
 *
 * A gate in the small lane can move to the main lock: its plan no longer fits
 * the lane, gate-select asked it to leave, or it hit an app gate's hold cap. It
 * prints `review-gate: moving to the main lock: <reason>`, and then what a run
 * prints from the queue on: waiting lines, a plan line and the whole chain. The
 * summary starts again at that line and reports only the run in main, so
 * nothing the lane run printed (its plan, its stages, a cap line, a request to
 * leave) counts. A log that stops there is a run cut off before any stage.
 * Spec: docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md,
 * Designs 7 and 11.
 *
 * Before either, npm's `prereview` script checks node_modules against
 * package-lock.json (scripts/check-deps-sync.mjs). When it fails, the gate
 * stops there and the log holds only its `deps-sync: ` lines (the check writes
 * them to stdout, so Windows PowerShell 5.1 does not wrap them). They are shown
 * all, uncut, as an `install check` line ahead of everything else: the check
 * bounds its own output, and its last lines carry the commands that fix the
 * install. The zone is the part of the log before the type-check banner; a
 * `deps-sync: warning: ` line fails nothing. A check that crashes prints a
 * stack and no `deps-sync: ` line, so the `prereview` banner is the marker: a
 * log that reaches it and then ends, with no review banner and no gate or chain
 * output after it, fails the same line, as a log that ends inside a stage does,
 * with the first error line of the stack under it.
 *
 * Before the chain starts, `npm run review` takes its worktree's own pipe, then
 * the small lane or the main gate lock (scripts/review-gate.mjs `runPlan`), and
 * may wait for the lane or the lock. What it prints then, and nothing printed
 * after the type-check banner, is a zone of its own in front of type-check:
 * waiting lines, and a failure of `run` itself (the wait cap among them, and
 * the refusal for a worktree whose pipe another gate holds). That refusal is
 * gate-lock output, not a code failure: it fails the `gate lock` line, and the
 * run ends before any stage. The zone is shown as a `gate lock` line ahead of
 * the stages, and only for a log that has such lines. A hold-cap kill, which
 * the runner prints while the chain runs, fails the stage the log was in (the
 * plan's first stage when no stage has printed yet). A `review-gate clear
 * failed:` line counts only before any stage has printed, since `clear` is the
 * chain's first step.
 *
 * The tooling syntax check (scripts/check-tooling-syntax.mjs) starts every line
 * with `tooling syntax: `. Its first, `checking <n> files`, opens its zone
 * after Prettier's, so a crash or a hold-cap kill during the check is charged
 * to it and not to Prettier. Its total, `<n> files, <k> failed`, passes only
 * with a `k` of 0. Every other line is a problem that fails the stage and is
 * shown under it, the one line of a check that could not start among them.
 *
 * The chain runs Vitest twice: the app run (`vitest`) and the scripts run
 * (`scripts-vitest`). Both print the same `RUN` banner and totals, and an app
 * test can quote a banner of a child run in a failure message, so the scripts
 * zone opens on one line only: the marker the chain prints just before it
 * (`review-gate: stage scripts-vitest`). The failures, unhandled errors and
 * totals of a run are the ones printed since the last Vitest zone the log
 * entered, so the floor check's lines belong to the app run, and the seal's to
 * the scripts run once its zone has opened. The marker's `^...$` stops
 * mid-line, indented and suffixed text; a test that printed the marker alone at
 * column 0 during the app run would open the zone early (none under src/ or
 * api/ does). A marker with a mistyped id exits 1 and ends the chain after the
 * floor line: the scripts tests are not reached, and the `review-gate stage
 * failed:` line is their detail, since nothing else in the log says why.
 *
 * An `app` plan and a branch plan run each Vitest stage through `gate-select`
 * (scripts/gate-select.mjs), and a `scripts` plan runs its scripts stage through
 * it; the summary reads its lines too. Its count
 * line (`gate-select: 11 of 914 test files selected ...`) opens the stage's zone
 * as Vitest's banner does, since a stage that selected nothing prints no banner
 * and no totals: it reads `pass` once the chain has moved past it, with the
 * count line as its note, and a stage that ran has the count line ahead of its
 * totals. The second count line, after the scripts marker, stays in the scripts
 * zone, as the second banner does. Any other `gate-select:` line but the
 * run-all notice is its failure (a rule test that matches no test file, a
 * stage it does not know, no plan on record, the message of an error it
 * threw): it ends the run before or without a count line, so it opens the zone
 * too, and is the failure of the Vitest stage whose zone it is in, as is `no
 * test reaches ...`, which opens the zone as well: it is on stderr, and a log
 * that merges the two streams can print it ahead of the count line. A `no test
 * reaches` line printed after the stage's totals is the coverage floor's
 * failure instead: the tests passed and the floor check found a file none
 * loaded. `coverage floor: skipped (...)` means no changed file needed
 * coverage: the stage reads `skipped (no changed coverage files)`, which
 * `reviewOk` counts as ok.
 *
 * The vitest section is mostly pino JSON lines (`{"level":"error",...}`)
 * that tests print on purpose while they exercise error paths. They are test
 * output, not gate output, and are skipped before anything else looks at a
 * line.
 */
import { stripVTControlCharacters } from 'node:util';
import { isNothingToCheck, parsePlanLine, stagesFor } from './gate-plan.mjs';
import { STAGES, VITEST_STAGES } from './gate-stages.mjs';

/**
 * The status of a stage the plan did not run. Any status that starts
 * `skipped` is a stage left out on purpose, and `reviewOk` counts it as ok.
 */
const SKIPPED = 'skipped (not in this plan)';

/**
 * The status of the coverage floor when `gate-select` ran no check because no
 * changed file needed coverage (`coverage floor: skipped (...)`). It starts
 * `skipped` too, so `reviewOk` counts it as ok.
 */
const FLOOR_SKIPPED = 'skipped (no changed coverage files)';

/** What a log with no plan line is read as: everything runs. */
const FULL_PLAN = Object.freeze({ full: true, areas: [], vitest: [] });

/** Error lines shown under a failed stage before "... and N more". */
const MAX_DETAILS = 5;
/** A longer line is cut, so one tsc message cannot fill the screen. */
const MAX_LINE = 200;
/** Wide enough for the longest label plus two spaces. */
const LABEL_WIDTH = 20;

/** Index of each stage in STAGES, which is also the scanner's zone number. */
const ZONE = Object.freeze(
  Object.fromEntries(STAGES.map((stage, index) => [stage.id, index])),
);

// What a pino logger prints. Tests that exercise error paths log these on
// purpose; they are never gate output.
const PINO = /^\{"level":/;

const PREREVIEW_BANNER = /^> \S+ prereview$/;
const REVIEW_BANNER = /^> \S+ review$/;
// The full chain runs `npm run type-check`; a plan that leaves out the src and
// api projects runs `npm run type-check:scripts`.
const TYPECHECK_BANNER = /^> \S+ type-check(?::scripts)?$/;
const TSC_ERROR = /\berror TS\d+:/;
// eslint's stylish formatter: `  12:5  error  <message>  <rule>`, where a
// parsing error has no rule.
const ESLINT_ISSUE = /^ *(\d+):\d+ {2,}(error|warning)\b(.*)$/;
const ESLINT_SUMMARY = /^✖ \d+ problems? \((\d+) errors?, \d+ warnings?\)/;
// prettier --write: `<file> 12ms (unchanged)` per file, and `... (unchanged)
// (cached)` for a file its --cache skipped; `[error] ...` on failure.
const PRETTIER_TIMING = /^\S+ \d+(?:\.\d+)?ms(?: \([a-z]+\))*$/;
const PRETTIER_DIAGNOSTIC = /^\[(?:error|warn)\] /;
const VITE_BANNER = /^vite v\S+ building\b/;
const VITE_FAILED = /^(?:error during build:|✗ Build failed\b)/;
// The stages that fail through `console.error` (tooling syntax, build-output,
// the coverage floor, the review gate) allow the `npm : ` that Windows
// PowerShell 5.1 puts in front of the first stderr line it merges with `2>&1`.
const TOOLING_SYNTAX = /^(?:\S+ : )?tooling syntax: (.*)$/;
// What check-tooling-syntax.mjs prints after `tooling syntax: `: first, before
// any file is checked, `checking <n> files`, and last the total.
const TOOLING_CHECKING = /^checking \d+ files$/;
const TOOLING_TOTAL = /^(\d+) files, (\d+) failed$/;
const BUILD_OUTPUT = /^(?:\S+ : )?build output: (.*)$/;
const VITEST_RUN = /^\s*RUN\s+v\d/;
// vitest's totals, `Tests  1 failed | 16014 passed (16019)`: a count and a
// status word, so a test that prints "Tests ..." itself is not mistaken for them.
const VITEST_FILES =
  /^\s*Test Files\s+(\d+ (?:passed|failed|skipped|todo)\b.*)$/;
const VITEST_TESTS = /^\s*Tests\s+(\d+ (?:passed|failed|skipped|todo)\b.*)$/;
// vitest prints ` FAIL  <file> > <test>`: one space before, two after. A test
// that prints its own `FAIL ...` line is not a failed test.
const VITEST_FAIL = /^ FAIL {2}(\S.*)$/;
const VITEST_UNHANDLED = /^Vitest caught \d+ unhandled errors?\b/;
const VITEST_COVERAGE_ERROR = /^ERROR: (?:Coverage|Uncovered) /;
// What `node scripts/gate-select.mjs <stage>` (scripts/gate-select.mjs and
// scripts/_lib/gate-select.mjs) prints for a Vitest stage of an `app`, a
// branch or a `scripts` plan. The count line, on stdout, opens the stage's
// output ahead of Vitest's own banner (`gate-select: 11 of 914 test files
// selected (9 by import graph, 2 by rule); coverage on 1 changed files`; the
// scripts stage adds `by spawned script`, or gives its reason for running them
// all), and is all a stage that selected nothing prints. The run-all notice
// (`gate-select: more than half the test files are selected, so all of them
// run`), of the app stage only, is also stdout, and not a failure.
// Every other `gate-select:` line is a failure and ends the run, on stderr, so
// it allows the `npm : ` PowerShell puts on the first one: a rule that matches
// no test file (before any count line), a stage it does not know, no plan on
// record, and the message of anything it threw. `no test reaches` is printed by
// two checks, one before the run (nothing selected for a file that needs
// coverage) and one after it (a selected file no test loaded). The first goes
// to stderr like the failures above, so it opens the stage's zone too: a log
// that merges the streams can put it ahead of the count line.
const GATE_SELECT_COUNT = /^gate-select: \d+ of \d+ test files selected\b/;
const GATE_SELECT_FAILURE =
  /^(?:\S+ : )?gate-select:(?! (?:\d+ of \d+ test files selected|more than half the test files are selected)\b)/;
const GATE_SELECT_UNREACHED =
  /^(?:\S+ : )?no test reaches .+; the full gate would fail it at 0%$/;
// `OK` and `FAILED` come from check-coverage-floor.mjs and from gate-select,
// `skipped` from gate-select alone: its changed files have no coverage to check.
const FLOOR_RESULT = /^(?:\S+ : )?coverage floor: (OK|FAILED|skipped)\b/;
const FLOOR_VIOLATION =
  /^(?:\S+ : )?\S+: (?:branches|functions|lines) \d+(?:\.\d+)?% < \d+%$/;
const SEAL_OK = /^review-gate: sealed\b/;
const SEAL_FAILED = /^(?:\S+ : )?review-gate seal failed:/;
// `review-gate clear` runs before type-check, so its failure belongs there.
const CLEAR_FAILED = /^(?:\S+ : )?review-gate clear failed:/;
const SHELL_PREFIX = /^\S+ : /;
// The gate lock. `run` prints these before the chain starts: a line for each
// holder it queues behind (gate-lock.mjs) and, when it cannot go on, its own
// message: `review-gate run failed: ...` (the 120 min wait cap among them) or
// `review-gate run: ...` (a usage problem, such as no review:steps).
const GATE_WAITING = /^(?:\S+ : )?review-gate: waiting for the gate\b/;
const GATE_RUN_FAILED = /^(?:\S+ : )?review-gate run(?: failed)?: /;
// The install check, `prereview` (scripts/check-deps-sync.mjs), runs before
// `run` and prints a `deps-sync: <line>` for each line of its failure. A
// `deps-sync: warning: ` line fails nothing. One before the type-check banner
// is the `prereview` CLI's warning; the Vitest globalSetup's lands in the
// Vitest zone, after it.
const INSTALL_CHECK_FAILED = /^(?:\S+ : )?deps-sync: (?!warning: )/;
// The line that names a crash of the check in the stack Node prints:
// `TypeError: Cannot read properties of undefined (reading 'status')`, or
// `Error [ERR_MODULE_NOT_FOUND]: Cannot find module ...`.
const INSTALL_CHECK_ERROR = /^(?:\S+ : )?\w*Error\b.*:/;
// The runner (gate-runner.mjs) prints this when the chain outlives the hold
// cap. It is matched by the start of the line only: the wait-cap message says
// "hold cap" too, and so can any test.
const HOLD_CAP = /^(?:\S+ : )?review-gate: the chain hit the\b/;
// The line of a gate that leaves the small lane for the main lock. Everything
// ahead of it is the lane run's, which the summary drops. `^` stops a quoted or
// indented copy. It does not stop a test that prints the line alone, at column
// 0: that would drop what came before it.
const MOVED = /^(?:\S+ : )?review-gate: moving to the main lock: /;
// `node scripts/review-gate.mjs stage scripts-vitest` (review-gate.mjs) prints
// this line right before the scripts run. Vitest prints the same banner and
// totals for that run as for the app run, so the marker is the only line that
// opens the scripts tests' zone, and a banner or totals a test quotes (a child
// run's, in a failure message) cannot open it. `^...$` stops mid-line text,
// indented text and text after the marker. It does not stop a test that prints
// the marker alone, at column 0, during the app run: that line would open the
// zone early. No test under src/ or api/ prints it.
const STAGE_MARKER = /^(?:\S+ : )?review-gate: stage scripts-vitest$/;
// What `review-gate.mjs stage <id>` prints (to stderr, so behind PowerShell's
// `npm : `) for an id that is not a stage, and the chain ends there.
const STAGE_FAILED = /^(?:\S+ : )?review-gate stage failed:/;

/** Lines that start a later zone, as [zone, test]. Zones only move forward. */
const ZONE_STARTS = [
  [
    ZONE.prettier,
    (line) => PRETTIER_TIMING.test(line) || PRETTIER_DIAGNOSTIC.test(line),
  ],
  [ZONE['tooling-syntax'], (line) => TOOLING_SYNTAX.test(line)],
  [ZONE.vite, (line) => VITE_BANNER.test(line)],
  [ZONE['build-output'], (line) => BUILD_OUTPUT.test(line)],
  [
    ZONE.vitest,
    (line) =>
      VITEST_RUN.test(line) ||
      VITEST_FILES.test(line) ||
      GATE_SELECT_COUNT.test(line) ||
      GATE_SELECT_FAILURE.test(line) ||
      GATE_SELECT_UNREACHED.test(line),
  ],
  [ZONE['coverage-floor'], (line) => FLOOR_RESULT.test(line)],
  [ZONE['scripts-vitest'], (line) => STAGE_MARKER.test(line)],
  [ZONE.seal, (line) => SEAL_OK.test(line) || SEAL_FAILED.test(line)],
];

/**
 * Decode a log read as bytes. Windows PowerShell 5.1 writes `>` redirects as
 * UTF-16LE with a BOM; a UTF-8 BOM is dropped too.
 *
 * @param {Buffer} buffer
 * @returns {string}
 */
export function decodeLog(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le');
  }
  const text = buffer.toString('utf8');
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

/** @param {string} text */
function clip(text) {
  return text.length > MAX_LINE ? `${text.slice(0, MAX_LINE - 3)}...` : text;
}

/**
 * `text` cut in the middle to MAX_LINE, for a message whose end says what to
 * do: the seal's "files changed during the run: <many paths>; run npm run
 * review again".
 *
 * @param {string} text
 */
function clipMiddle(text) {
  if (text.length <= MAX_LINE) return text;
  const room = MAX_LINE - 3;
  const tail = Math.floor(room / 2);
  return `${text.slice(0, room - tail)}...${text.slice(-tail)}`;
}

/**
 * The earliest stage at or after `zone` that the plan runs. Every plan runs the
 * seal, the last stage, so there is always one.
 *
 * @param {Set<string>} planned
 * @param {number} zone index into STAGES
 * @returns {string} a stage id
 */
function firstPlannedFrom(planned, zone) {
  return STAGES.slice(zone).find(({ id }) => planned.has(id)).id;
}

/** Forward slashes, no trailing slash. */
function normalizeSlashes(file) {
  let result = file.replaceAll('\\', '/');
  while (result.length > 1 && result.endsWith('/'))
    result = result.slice(0, -1);
  return result;
}

/**
 * `file` relative to `root` when it sits under it (case-insensitive, because
 * Windows drive letters vary in case); otherwise `file` with forward slashes.
 *
 * @param {string} file
 * @param {string | undefined} root
 */
function relativeTo(file, root) {
  const path = normalizeSlashes(file);
  if (!root) return path;
  const prefix = `${normalizeSlashes(root)}/`;
  return path.toLowerCase().startsWith(prefix.toLowerCase())
    ? path.slice(prefix.length)
    : path;
}

/** Where the scan is in the log: before any line, or at the start of a run. */
function freshState() {
  return {
    zone: -1,
    eslintFile: '',
    viteReasonLines: 0,
    // The Vitest run the log last entered, which owns the result lines that
    // follow it (`scanLine`); the app run until the scripts run opens.
    vitestStage: 'vitest',
  };
}

/**
 * What the scanner collected. `evidence` holds, per stage, whether its output
 * was seen, showed a failure, or showed a pass.
 */
function emptyScan() {
  return {
    evidence: Object.fromEntries(
      STAGES.map(({ id }) => [
        id,
        { seen: false, failed: false, passed: false },
      ]),
    ),
    tsc: [],
    eslintIssues: [],
    eslintSummaryErrors: 0,
    eslintSummaryLine: '',
    prettier: [],
    toolingProblems: [],
    toolingTotal: '',
    vite: [],
    buildOutputProblems: [],
    buildOutputFooter: '',
    /**
     * What each Vitest run printed, by stage id (`VITEST_STAGES`): the failed
     * tests, the errors Vitest itself reported (and the lines `gate-select`
     * fails a stage with), its two totals lines, and the `gate-select` count
     * line of a stage run through it.
     *
     * @type {Record<string, { failedTests: Set<string>, errors: string[], testFiles: string, tests: string, selection: string }>}
     */
    vitestRuns: Object.fromEntries(
      VITEST_STAGES.map((id) => [
        id,
        {
          failedTests: new Set(),
          errors: [],
          testFiles: '',
          tests: '',
          selection: '',
        },
      ]),
    ),
    floorFooter: '',
    floorViolations: [],
    // `coverage floor: skipped (...)`: the run had no changed file to check.
    floorSkipped: false,
    clearFailed: '',
    stageFailed: '',
    sealFailed: '',
    sealLine: '',
    /** @type {{ full: boolean, areas: string[], vitest: string[] } | null} */
    plan: null,
    gateWaiting: [],
    gateFailure: '',
    installCheck: [],
    installCheckStarted: false,
    installCheckError: '',
    // `reviewBanner`: the `review` script's banner was printed, before the plan
    // line and before any stage prints anything.
    reviewBanner: false,
    /**
     * `zone` is where the log was when the line came. The stage it is charged
     * to depends on the plan, so `parseReviewLog` settles that.
     *
     * @type {{ zone: number, line: string } | null}
     */
    holdCap: null,
  };
}

/** `line` without the `npm : ` PowerShell may have put in front of it. */
function withoutShellPrefix(line) {
  return line.replace(SHELL_PREFIX, '');
}

/** Collapse runs of spaces: `Tests  1 failed` -> `Tests 1 failed`. */
function squash(text) {
  return text.replaceAll(/\s+/g, ' ').trim();
}

/**
 * The rule at the end of an eslint issue's text, set off by two or more
 * spaces ("message   rule"); undefined for a parsing error, which has none.
 *
 * @param {string} rest
 */
function ruleOf(rest) {
  const gap = rest.lastIndexOf('  ');
  const rule = gap === -1 ? '' : rest.slice(gap).trim();
  return rule === '' || /\s/.test(rule) ? undefined : rule;
}

/**
 * A line of the numbered code frame under a prettier error
 * (`[error] > 1 | ...`), which is not an error of its own.
 *
 * @param {string} line a line starting `[error] `
 */
function isCodeFrame(line) {
  const body = line.slice('[error]'.length).trimStart();
  const afterMarker = body.startsWith('>') ? body.slice(1).trimStart() : body;
  const gutter = afterMarker.indexOf('|');
  return gutter !== -1 && /^\d*$/.test(afterMarker.slice(0, gutter).trim());
}

/** Scan the type-check and eslint zone: tsc errors and eslint's report. */
function scanLint(scan, line, state, root) {
  if (TSC_ERROR.test(line)) {
    scan.evidence['type-check'].failed = true;
    scan.tsc.push(line.trim());
    return;
  }
  const issue = ESLINT_ISSUE.exec(line);
  if (issue) {
    const [, lineNo, severity, rest = ''] = issue;
    scan.eslintIssues.push({
      file: relativeTo(state.eslintFile, root),
      line: lineNo,
      severity,
      text: ruleOf(rest) ?? rest.trim(),
    });
    return;
  }
  const summary = ESLINT_SUMMARY.exec(line);
  if (summary) {
    scan.eslintSummaryErrors = Number(summary[1]);
    scan.eslintSummaryLine = line;
    return;
  }
  // An unindented line that is not the next banner is eslint's file header.
  if (line !== '' && !/^\s/.test(line) && !line.startsWith('>')) {
    state.eslintFile = line;
  }
}

/** Scan the prettier zone: only `[error]` lines that are not a code frame. */
function scanPrettier(scan, line) {
  if (!line.startsWith('[error] ') || isCodeFrame(line)) return;
  scan.evidence.prettier.failed = true;
  scan.prettier.push(line.slice('[error] '.length));
}

/** Scan the vite zone: the line `error during build:` and the lines after it. */
function scanVite(scan, line, state) {
  if (VITE_FAILED.test(line)) {
    scan.evidence.vite.failed = true;
    // The reason follows `error during build:`; a stack of `at ...` frames
    // comes after it.
    state.viteReasonLines = line.startsWith('error during build:') ? 2 : 0;
    return;
  }
  if (state.viteReasonLines > 0 && line !== '' && !/^\s+at /.test(line)) {
    scan.vite.push(line);
    state.viteReasonLines -= 1;
  }
}

/**
 * Scan the tooling syntax check: `checking <n> files`, a line per failing file,
 * then the total. Every other line is a problem too, so a check that could not
 * start (`no Git Bash at ...`) or crashed reads as failed with its reason.
 */
function scanToolingSyntax(scan, line) {
  const match = TOOLING_SYNTAX.exec(line);
  if (!match) return;
  const [, text = ''] = match;
  if (TOOLING_CHECKING.test(text)) return;
  const evidence = scan.evidence['tooling-syntax'];
  const total = TOOLING_TOTAL.exec(text);
  if (total === null) {
    evidence.failed = true;
    scan.toolingProblems.push(text);
    return;
  }
  if (total[2] === '0') evidence.passed = true;
  else evidence.failed = true;
  scan.toolingTotal = text;
}

/** Scan the build-output check: problem lines, then `OK` or `FAILED, ...`. */
function scanBuildOutput(scan, line) {
  const match = BUILD_OUTPUT.exec(line);
  if (!match) return;
  const [, text = ''] = match;
  const evidence = scan.evidence['build-output'];
  if (text.startsWith('OK')) {
    evidence.passed = true;
  } else if (text.startsWith('FAILED')) {
    evidence.failed = true;
    scan.buildOutputFooter = text;
  } else {
    scan.buildOutputProblems.push(text);
  }
}

/**
 * Scan the lines of a Vitest run and the ones Vitest and the floor check share.
 * A failure, an unhandled error or a totals line is the result of the run the
 * log last entered (`state.vitestStage`); the floor's violations belong to the
 * floor check, whichever zone they land in.
 */
function scanVitest(scan, line, state) {
  const run = scan.vitestRuns[state.vitestStage];
  const failed = VITEST_FAIL.exec(line);
  if (failed) {
    run.failedTests.add(failed[1] ?? '');
  } else if (VITEST_UNHANDLED.test(line) || VITEST_COVERAGE_ERROR.test(line)) {
    run.errors.push(line);
  } else if (GATE_SELECT_FAILURE.test(line)) {
    run.errors.push(withoutShellPrefix(line));
  } else if (GATE_SELECT_COUNT.test(line)) {
    // The first one is the stage's: its zone opened on it.
    run.selection ||= line;
  } else if (GATE_SELECT_UNREACHED.test(line)) {
    scanUnreached(scan, run, withoutShellPrefix(line));
  } else if (FLOOR_VIOLATION.test(line)) {
    scan.floorViolations.push(withoutShellPrefix(line));
  } else {
    const files = VITEST_FILES.exec(line);
    const tests = files ? null : VITEST_TESTS.exec(line);
    if (files) run.testFiles = squash(`Test Files ${files[1]}`);
    if (tests) run.tests = squash(`Tests ${tests[1]}`);
  }
}

/**
 * A `no test reaches <file>` line. Before the run's totals it is the Vitest
 * stage's failure: nothing was selected for a file that needs coverage, so
 * Vitest never started (no banner, so the line is all the stage has to show).
 * After them it is the coverage floor's: the tests ran and passed, and the
 * check of the changed files found one that no test loaded.
 */
function scanUnreached(scan, run, line) {
  if (run.testFiles === '') {
    run.errors.push(line);
    return;
  }
  scan.evidence['coverage-floor'].failed = true;
  scan.floorViolations.push(line);
}

/** Fold one cleaned line into the scan. */
function scanLine(scan, line, state, root) {
  if (HOLD_CAP.test(line)) {
    // The stage the log was in. Output starts a stage's zone, so a stage that
    // prints nothing yet (the build-output check before its first line) is
    // charged to the one before it; the line itself says what was running.
    // Which stage that is, for a plan that skips some, is settled once the
    // whole log is read.
    scan.holdCap ??= {
      zone: Math.max(state.zone, ZONE['type-check']),
      line: withoutShellPrefix(line),
    };
    return;
  }
  // The first one counts, as the stage it stopped is the first one not reached.
  if (STAGE_FAILED.test(line)) {
    scan.stageFailed ||= clip(withoutShellPrefix(line));
    return;
  }
  if (state.zone < ZONE['type-check']) {
    if (PREREVIEW_BANNER.test(line)) {
      scan.installCheckStarted = true;
      return;
    }
    if (INSTALL_CHECK_FAILED.test(line)) {
      scan.installCheck.push(withoutShellPrefix(line));
      return;
    }
    // The first error line after the banner: what the crash was, kept for the
    // `install check` line if the log ends there.
    if (
      scan.installCheckStarted &&
      scan.installCheckError === '' &&
      INSTALL_CHECK_ERROR.test(line)
    ) {
      scan.installCheckError = clip(withoutShellPrefix(line));
      return;
    }
    // The plan the run chose, printed once the lock is held (or with none
    // needed). The first line is the run's: a later one is something else.
    const plan = parsePlanLine(line);
    if (plan !== null) {
      scan.plan ??= plan;
      return;
    }
    if (GATE_WAITING.test(line)) {
      scan.gateWaiting.push(withoutShellPrefix(line));
      return;
    }
    if (GATE_RUN_FAILED.test(line)) {
      scan.gateFailure ||= withoutShellPrefix(line);
      return;
    }
    // `clear` is the chain's first step, so it can only fail before any stage
    // has printed. Later, the line is test output (a review-gate test's diff).
    if (CLEAR_FAILED.test(line)) {
      scan.clearFailed = withoutShellPrefix(line);
      return;
    }
  }
  if (REVIEW_BANNER.test(line)) scan.reviewBanner = true;
  if (TYPECHECK_BANNER.test(line)) {
    scan.evidence['type-check'].seen = true;
    state.zone = Math.max(state.zone, ZONE['type-check']);
    return;
  }
  for (const [zone, starts] of ZONE_STARTS) {
    if (zone > state.zone && starts(line)) state.zone = zone;
  }
  const id = STAGES[state.zone]?.id;
  if (id !== undefined && state.zone >= ZONE.prettier) {
    scan.evidence[id].seen = true;
  }
  // The last Vitest zone the log entered owns the result lines that follow it,
  // the floor check's and the seal's zones included: until the scripts run
  // starts, they are the app run's, and after it, the scripts run's.
  if (VITEST_STAGES.includes(id)) state.vitestStage = id;

  if (state.zone === ZONE['type-check']) scanLint(scan, line, state, root);
  else if (state.zone === ZONE.prettier) scanPrettier(scan, line);
  else if (state.zone === ZONE['tooling-syntax']) scanToolingSyntax(scan, line);
  else if (state.zone === ZONE.vite) scanVite(scan, line, state);
  else if (state.zone === ZONE['build-output']) scanBuildOutput(scan, line);
  else if (state.zone >= ZONE.vitest) scanResultLines(scan, line, state);
}

/** The zones from vitest on: vitest's output, the floor check, the seal. */
function scanResultLines(scan, line, state) {
  scanVitest(scan, line, state);
  const floor = FLOOR_RESULT.exec(line);
  if (floor) {
    const [, result] = floor;
    // `skipped` is a result like `OK`: the stage ran and found nothing to fail.
    scan.evidence['coverage-floor'][result === 'FAILED' ? 'failed' : 'passed'] =
      true;
    if (result === 'skipped') scan.floorSkipped = true;
    if (result === 'FAILED') scan.floorFooter = withoutShellPrefix(line);
  }
  if (SEAL_OK.test(line)) {
    scan.evidence.seal.passed = true;
    scan.sealLine = line;
  } else if (SEAL_FAILED.test(line)) {
    scan.evidence.seal.failed = true;
    scan.sealFailed = withoutShellPrefix(line);
  }
}

/** Settle the evidence of each Vitest run once the whole log is read. */
function settleVitest(scan) {
  for (const id of VITEST_STAGES) {
    const { failedTests, errors, testFiles, tests } = scan.vitestRuns[id];
    const evidence = scan.evidence[id];
    const totalsFailed = /\bfailed\b/.test(`${testFiles} ${tests}`);
    evidence.failed = failedTests.size > 0 || errors.length > 0 || totalsFailed;
    evidence.passed = !evidence.failed && testFiles !== '';
  }
}

/** The totals lines a Vitest run printed: `Test Files ...` and `Tests ...`. */
function totalsOf(run) {
  return [run.testFiles, run.tests].filter(Boolean);
}

/**
 * The note of a Vitest stage that passed: the `gate-select` count line of a
 * stage run through it, then the totals. A stage that selected nothing prints no
 * totals, so the count line is all of its note.
 */
function vitestNote(run) {
  return [run.selection, ...totalsOf(run)].filter(Boolean).join('; ');
}

/** eslint's evidence: it prints nothing on a pass, so only errors count. */
function settleEslint(scan) {
  const errors = scan.eslintIssues.filter((i) => i.severity === 'error');
  scan.evidence.eslint.failed =
    errors.length > 0 || scan.eslintSummaryErrors > 0;
}

/**
 * The `gate lock` line: null for a log with nothing about the lock in it.
 * Otherwise `fail` when `run` itself failed (the wait cap among the reasons) or
 * the log ends while still waiting, and `pass` for a run that waited and then
 * started the chain. `chainStarted` is whether the chain started: the
 * type-check banner was seen, or its first step, `clear`, failed.
 *
 * @returns {{ status: 'pass' | 'fail', details: string[], note: string } | null}
 */
function settleGate(scan, chainStarted) {
  const waiting = scan.gateWaiting.at(-1);
  if (scan.gateFailure !== '') {
    // Not clipped: the message is bounded by the CLI, and its end says what to
    // do (the wait cap: report to the owner, stop nobody's process).
    return { status: 'fail', details: [scan.gateFailure], note: '' };
  }
  if (waiting === undefined) return null;
  if (!chainStarted) {
    return {
      status: 'fail',
      details: [
        'no result: the log ends while waiting for the gate',
        clip(waiting),
      ],
      note: '',
    };
  }
  // `review-gate: waiting for the gate in <worktree> (pid N, running M min)`
  const holder = waiting.replace(/^review-gate: waiting /, '');
  return { status: 'pass', details: [], note: `waited ${holder}` };
}

/** `list` capped to MAX_DETAILS, plus a count of the rest. */
function capped(list) {
  if (list.length <= MAX_DETAILS) return list;
  return [
    ...list.slice(0, MAX_DETAILS),
    `... and ${list.length - MAX_DETAILS} more`,
  ];
}

/**
 * The `install check` line: null unless the log holds a failure of the
 * `prereview` script. Its details are every `deps-sync:` line, not clipped or
 * capped, as `settleGate` leaves `run`'s failure: the check bounds its own
 * output (about 19 lines), and the lines that say how to fix the install are
 * the last ones and the longest.
 *
 * With no such line, the log still fails here when it reached the check's
 * banner and ended there (`endedHere`: nothing of the review run came after
 * it): the check crashed, or the run was killed in it. A crash adds the first
 * error line of its stack as a second detail, so the cause is on the screen
 * and not only in a log the reader has to open.
 *
 * @param {boolean} endedHere no review banner, gate lock output or stage
 *   output in the log
 * @returns {{ status: 'fail', details: string[], note: string } | null}
 */
function settleInstallCheck(scan, endedHere) {
  if (scan.installCheck.length > 0) {
    return { status: 'fail', details: scan.installCheck, note: '' };
  }
  if (scan.installCheckStarted && endedHere) {
    const details = ['no result: the log ends in the install check'];
    if (scan.installCheckError !== '') details.push(scan.installCheckError);
    return { status: 'fail', details, note: '' };
  }
  return null;
}

/**
 * The detail lines of a Vitest run that failed: the names of its failed tests
 * and its own errors, capped, then its totals.
 */
function vitestDetails(run) {
  const names = [...run.failedTests].map((name) => `FAIL ${name}`);
  return [...capped([...names, ...run.errors].map(clip)), ...totalsOf(run)];
}

/** The detail lines for a stage that failed on evidence. */
function detailsFor(id, scan) {
  if (VITEST_STAGES.includes(id)) return vitestDetails(scan.vitestRuns[id]);
  switch (id) {
    case 'type-check':
      return capped(scan.tsc.map(clip));
    case 'eslint': {
      const errors = scan.eslintIssues.filter((i) => i.severity === 'error');
      if (errors.length === 0) return [clip(scan.eslintSummaryLine)];
      return capped(errors.map((i) => clip(`${i.file}:${i.line} ${i.text}`)));
    }
    case 'prettier':
      return capped(scan.prettier.map(clip));
    case 'tooling-syntax':
      return capped(
        (scan.toolingProblems.length > 0
          ? scan.toolingProblems
          : [scan.toolingTotal]
        )
          .filter(Boolean)
          .map(clip),
      );
    case 'vite':
      return capped(scan.vite.map(clip));
    case 'build-output':
      return capped(
        (scan.buildOutputProblems.length > 0
          ? scan.buildOutputProblems
          : [scan.buildOutputFooter]
        ).map(clip),
      );
    case 'coverage-floor':
      return capped(
        [scan.floorFooter, ...scan.floorViolations].filter(Boolean).map(clip),
      );
    default:
      return scan.sealFailed === '' ? [] : [clipMiddle(scan.sealFailed)];
  }
}

/**
 * The detail lines of a failed stage. The gate's `clear` step runs first, so
 * when it fails nothing ran and its message is the details of the first stage
 * the plan has. A hold-cap kill puts its line first on the stage it hit.
 *
 * @param {string} id
 * @param {string} first the first stage the plan runs
 * @param {string | null} holdCapId the stage the hold-cap kill is charged to
 */
function failureDetails(id, scan, first, holdCapId) {
  const details =
    scan.clearFailed !== '' && id === first
      ? [clip(scan.clearFailed)]
      : detailsFor(id, scan);
  // Not clipped: the runner already cuts the command it names.
  return holdCapId === id ? [scan.holdCap.line, ...details] : details;
}

/**
 * Parse the text of an `npm run review` log.
 *
 * `status` is `pass`, `fail`, `not reached` or `skipped (not in this plan)`.
 * `details` are the lines to print under a failed stage; `note` is a short
 * suffix for a passed one (the vitest totals). `recognised` is false when the
 * text holds nothing of a review run, so a caller can tell "wrong file" from
 * "run failed".
 *
 * @param {string} text
 * @param {{ root?: string }} [options] root: repo root to strip from eslint paths.
 */
export function parseReviewLog(text, { root } = {}) {
  let scan = emptyScan();
  let state = freshState();

  for (const raw of text.split(/\r?\n/)) {
    const line = stripVTControlCharacters(raw).trimEnd();
    if (MOVED.test(line)) {
      // What follows is a new run, the one in main. The `review` banner stays:
      // npm printed it once, for both.
      scan = { ...emptyScan(), reviewBanner: scan.reviewBanner };
      state = freshState();
    } else if (!PINO.test(line)) {
      scanLine(scan, line, state, root);
    }
  }
  settleVitest(scan);
  settleEslint(scan);

  const plan = scan.plan ?? FULL_PLAN;
  const planned = new Set(stagesFor(plan));
  // Until a stage prints something of its own, the run is in the first stage
  // its plan has: not always type-check.
  const first = firstPlannedFrom(planned, 0);
  // The hold cap fails the stage it interrupted, whatever else the stage's own
  // output said: the stages after it were never reached.
  const holdCapId =
    scan.holdCap === null ? null : firstPlannedFrom(planned, scan.holdCap.zone);
  if (holdCapId !== null) scan.evidence[holdCapId].failed = true;
  // `clear` runs before every stage, so its failure is the first one's.
  if (scan.clearFailed !== '') scan.evidence[first].failed = true;
  // A plan with nothing to check takes no lock and runs no chain, so what `run`
  // fails with after printing it is the seal's failure: nothing else was
  // running. Before the plan line, or for a plan with a chain, it stays the
  // gate lock's.
  if (isNothingToCheck(plan) && scan.gateFailure !== '') {
    scan.evidence.seal.failed = true;
    scan.sealFailed = scan.gateFailure;
    scan.gateFailure = '';
  }

  // The chain's first step, `clear`, prints no banner before it, so a failed
  // `clear` is proof that the chain started, banner or not.
  const chainStarted =
    state.zone >= ZONE['type-check'] || scan.clearFailed !== '';
  // The plan line is printed once the run holds the lock, or when it needs
  // none: a log that has it is no longer waiting, chain output or not.
  const gate = settleGate(scan, chainStarted || scan.plan !== null);
  // The `review` banner, and the plan line after it, come before any stage
  // prints anything: a log that ends there ends in the plan's first stage. Not
  // when the run never got to its chain, because `run` failed or the log ends
  // while it waits for the lock: then no stage was reached.
  const neverStarted = gate !== null && gate.status === 'fail' && !chainStarted;
  if ((scan.reviewBanner || scan.plan !== null) && !neverStarted) {
    scan.evidence[first].seen = true;
  }

  let reached = -1;
  for (const [index, { id }] of STAGES.entries()) {
    const { seen, failed, passed } = scan.evidence[id];
    if (seen || failed || passed) reached = index;
  }
  const installCheck = settleInstallCheck(scan, reached < 0 && gate === null);
  // A `review-gate stage failed:` line ends the chain, so the stage it stopped
  // is the first one the plan runs after the last one reached. It stays `not
  // reached`: no output of its own was seen, and the line is its detail.
  const stoppedAt =
    scan.stageFailed === ''
      ? null
      : STAGES.find(({ id }, index) => index > reached && planned.has(id))?.id;

  const stages = STAGES.map(({ id, label }, index) => {
    // Decided by the plan alone, ahead of the evidence and `reached`: a later
    // stage that ran would make `index < reached` call this one a pass.
    if (!planned.has(id)) {
      return { id, label, status: SKIPPED, details: [], note: '' };
    }
    const { failed, passed } = scan.evidence[id];
    if (failed) {
      return {
        id,
        label,
        status: 'fail',
        details: failureDetails(id, scan, first, holdCapId),
        note: '',
      };
    }
    // The floor had no changed file to check: it ran and has nothing to fail.
    if (id === 'coverage-floor' && scan.floorSkipped) {
      return { id, label, status: FLOOR_SKIPPED, details: [], note: '' };
    }
    if (index < reached || (index === reached && passed)) {
      const note = VITEST_STAGES.includes(id)
        ? vitestNote(scan.vitestRuns[id])
        : '';
      return { id, label, status: 'pass', details: [], note };
    }
    if (index === reached) {
      return {
        id,
        label,
        status: 'fail',
        details: ['no result: the log ends in this stage'],
        note: '',
      };
    }
    const details = id === stoppedAt ? [scan.stageFailed] : [];
    return { id, label, status: 'not reached', details, note: '' };
  });

  return {
    recognised: reached >= 0 || gate !== null || installCheck !== null,
    stages,
    sealLine: scan.sealLine,
    gate,
    installCheck,
  };
}

/**
 * One line per stage, each failed stage followed by its indented error
 * lines, and the seal line last when the log has one.
 *
 * @param {ReturnType<typeof parseReviewLog>} parsed
 * @returns {string[]}
 */
function formatSummary({ stages, sealLine, gate, installCheck }) {
  const lines = [];
  // The install check runs before the gate lock, so it comes first.
  const all = [
    ...(installCheck === null
      ? []
      : [{ label: 'install check', ...installCheck }]),
    ...(gate === null ? [] : [{ label: 'gate lock', ...gate }]),
    ...stages,
  ];
  for (const { label, status, details, note } of all) {
    const suffix = note ? `  ${note}` : '';
    lines.push(`${label.padEnd(LABEL_WIDTH)}${status}${suffix}`);
    for (const detail of details) lines.push(`  ${detail}`);
  }
  if (sealLine) lines.push(sealLine);
  return lines;
}

/**
 * Whether a parsed log is a pass: it is recognised, the install check and the
 * gate lock did not fail, and every stage passed or was left out on purpose.
 * Every status that starts `skipped` counts, whatever reason follows it.
 *
 * @param {ReturnType<typeof parseReviewLog>} parsed
 */
export function reviewOk(parsed) {
  return (
    parsed.recognised &&
    parsed.installCheck === null &&
    (parsed.gate === null || parsed.gate.status === 'pass') &&
    parsed.stages.every(
      (stage) => stage.status === 'pass' || stage.status.startsWith('skipped'),
    )
  );
}

/**
 * Parse and format in one call, for the CLI. `ok` is `reviewOk`.
 *
 * @param {string} text
 * @param {{ root?: string }} [options]
 */
export function summarizeReviewLog(text, options) {
  const parsed = parseReviewLog(text, options);
  return {
    recognised: parsed.recognised,
    ok: reviewOk(parsed),
    lines: parsed.recognised ? formatSummary(parsed) : [],
  };
}
