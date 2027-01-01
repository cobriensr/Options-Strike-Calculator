// @vitest-environment node

/**
 * Tests for scripts/_lib/review-summary.mjs and its CLI,
 * scripts/review-summary.mjs. The fixtures in review-summary-fixtures/ are
 * trimmed copies of real `npm run review` logs (pass.txt, fail-tsc.txt,
 * fail-vitest*.txt), pass-cached.txt (pass.txt with the Prettier lines a warm
 * `--cache` run prints) and real tool output spliced into a log of the same
 * shape (fail-eslint, fail-prettier, fail-vite, fail-build-output,
 * fail-coverage-floor); fail-coverage-threshold.txt and fail-seal.txt use
 * the message text from vitest's coverage provider and from
 * scripts/_lib/review-gate.mjs.
 *
 * pass-scripts-plan, pass-guarded-plan, pass-nothing-to-check and
 * fail-scripts-plan-eslint are logs of real runs of `npm run review` that the
 * gate planned as `scripts`, `guarded` and `docs` (nothing to check), and a
 * scripts plan whose ESLint step failed: the plan line is the one the gate
 * printed, and the vitest and Prettier output is trimmed as the older ones are.
 * The scripts and guarded plans ran scripts tests, so their plan lines carry
 * the brackets `[scripts-vitest]` and the scripts run opens on its marker line.
 * pass-two-vitest is a `guarded+scripts [vitest+scripts-vitest]` plan spliced
 * from those two (a one-file app run with totals of its own, then the marker
 * and the scripts run).
 *
 * pass-full-tooling-syntax and fail-tooling-syntax are pass.txt with made-up
 * lines of check-tooling-syntax.mjs after Prettier's. The failing one ends
 * there, as the `&&` chain does, with its first stderr line dressed as Windows
 * PowerShell's `2>&1` dresses it. pass-tooling-plan is a made-up log of a
 * `tooling` plan in the same line shapes: the plan and small-lane lines, a few
 * Prettier lines, the check's two lines and a seal line.
 *
 * The gate runs Vitest twice: the app run, then the scripts run, which opens
 * with the marker line `review-gate: stage scripts-vitest`. pass.txt,
 * pass-cached.txt, pass-after-wait.txt and fail-seal.txt carry the marker and
 * a trimmed scripts run. fail-scripts-vitest, fail-ends-in-scripts-vitest and
 * fail-hold-cap-scripts-vitest are those logs failing in the scripts run, and
 * fail-vitest-child-banner is an app run whose failure message quotes a child
 * Vitest's own banner and totals (no marker, so the scripts zone stays shut).
 * The four new ones were built from pass.txt.
 *
 * pass-app-plan, pass-app-plan-floor-skipped,
 * pass-app-plan-floor-skipped-tests-ran, fail-app-plan-unreached,
 * fail-app-plan-unreached-stderr-first, fail-app-plan-rule-unmatched and
 * fail-app-plan-scripts-test are logs of an `app [vitest+scripts-vitest]` plan,
 * whose chain runs `gate-select` for each Vitest config. They were made by
 * hand, in the shape of the real logs and of a `gate-select` run measured over
 * the repo. Two timed app gates of 2026-12-24 then gave two of them real
 * numbers. pass-app-plan takes the plan line, both count lines and both totals
 * of the first (one `api/_lib` module and its test changed); the app run of
 * fail-app-plan-scripts-test takes only that gate's app count line and app
 * totals, and keeps its own plan line and scripts run.
 * pass-app-plan-floor-skipped-tests-ran takes the plan line, both count lines
 * and both totals of the second (only `src/App.tsx` changed): tests were
 * selected and ran, the coverage set was empty, so no coverage report was
 * printed and the floor was skipped. pass-app-plan-floor-skipped is the case
 * where nothing was selected, and stays hand-made, like the unreached and
 * rule-unmatched ones. The stderr-first one is fail-app-plan-unreached with
 * its last two lines swapped, as a log that merges the two streams may print
 * them.
 *
 * The vitest sections of those logs are full of pino JSON lines
 * (`{"level":"error",...}`) from tests that exercise error paths on purpose.
 * They are test output, never gate output, and must not be reported.
 *
 * The fixtures are .txt files, not .log, because the repo ignores *.log.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { LANE_PIPE_PREFIX } from './gate-lock.mjs';
import {
  branchHint,
  branchReminder,
  buildPlan,
  formatPlanLine,
  laneOf,
} from './gate-plan.mjs';
import { STAGES, VITEST_STAGES } from './gate-stages.mjs';
import {
  decodeLog,
  parseReviewLog,
  reviewOk,
  summarizeReviewLog,
} from './review-summary.mjs';
import { CHILD_TEST_TIMEOUT, spawnChild } from './spawn-timeout.fixtures.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'review-summary.mjs');

/** @param {string} name */
const fixture = (name) =>
  readFileSync(path.join(HERE, 'review-summary-fixtures', name), 'utf8');

const IDS = [
  'type-check',
  'eslint',
  'prettier',
  'tooling-syntax',
  'vite',
  'build-output',
  'vitest',
  'coverage-floor',
  'scripts-vitest',
  'seal',
];

/** id -> status, for a log. */
function statusesOf(text, options) {
  const { stages } = parseReviewLog(text, options);
  return Object.fromEntries(stages.map((s) => [s.id, s.status]));
}

/** Statuses for the ten stages: `pass` x `passing`, then `failing`, then not reached. */
function expectedStatuses(passing, failing) {
  return Object.fromEntries(
    IDS.map((id, i) => [
      id,
      i < passing ? 'pass' : i === passing && failing ? 'fail' : 'not reached',
    ]),
  );
}

const SKIPPED = 'skipped (not in this plan)';

// fail-scripts-plan-eslint.txt: the one problem ESLint reported, under the
// root its path was made relative to (the fixture's own, not this checkout's).
const PROBE_ROOT = 'C:\\work\\repo';
const ESLINT_DETAILS = [
  'scripts/_lib/watch-deploy.mjs:705 @typescript-eslint/no-unused-vars',
];

/** Statuses for the ten stages: the ones named, and `rest` for the others. */
function planStatuses(named, rest = SKIPPED) {
  return Object.fromEntries(IDS.map((id) => [id, named[id] ?? rest]));
}

/** The status word printed on the line for a stage label. */
function expectStage(output, label, status) {
  const line = output.split('\n').find((l) => l.startsWith(label));
  expect(line?.slice(label.length).trim()).toBe(status);
}

/** The detail lines (indented) printed under one stage's line. */
function detailOf(text, id, options) {
  const { stages } = parseReviewLog(text, options);
  const stage = stages.find((s) => s.id === id);
  return stage ? stage.details : [];
}

/** The note a stage prints after its status: the totals of a Vitest run. */
function noteOfStage(text, id, options) {
  return parseReviewLog(text, options).stages.find((s) => s.id === id)?.note;
}

/** pass.txt cut after the type-check banner, with `extra` where eslint prints. */
function afterTypeCheck(extra) {
  const lines = fixture('pass.txt').split('\n');
  const banner = lines.findIndex((l) => l.startsWith('> tsc --noEmit'));
  return `${lines.slice(0, banner + 1).join('\n')}\n\n${extra}\n`;
}

/** `log` with `lines` inserted before the first line that starts `before`. */
function insertBefore(log, before, ...lines) {
  const all = log.split('\n');
  const at = all.findIndex((l) => l.startsWith(before));
  expect(at, `no line starts with ${before}`).toBeGreaterThanOrEqual(0);
  all.splice(at, 0, ...lines);
  return all.join('\n');
}

/** `log` cut after its first line that starts `after`. */
function cutAfter(log, after) {
  const lines = log.split('\n');
  const at = lines.findIndex((l) => l.startsWith(after));
  expect(at, `no line starts with ${after}`).toBeGreaterThanOrEqual(0);
  return `${lines.slice(0, at + 1).join('\n')}\n`;
}

describe('STAGES', () => {
  it('lists the ten stages of `npm run review`, in chain order', () => {
    expect(STAGES.map((s) => s.id)).toEqual(IDS);
    expect(STAGES.map((s) => s.label)).toEqual([
      'type-check',
      'eslint',
      'prettier',
      'tooling syntax',
      'vite build',
      'build-output check',
      'vitest',
      'coverage floor',
      'scripts tests',
      'seal',
    ]);
  });

  it('puts the scripts tests right after the coverage floor and before the seal', () => {
    expect(STAGES.findIndex((s) => s.id === 'scripts-vitest')).toBe(8);
    expect(STAGES.at(-1)?.id).toBe('seal');
  });

  it('names the two stages that run Vitest', () => {
    expect(VITEST_STAGES).toEqual(['vitest', 'scripts-vitest']);
    expect(Object.isFrozen(VITEST_STAGES)).toBe(true);
    for (const id of VITEST_STAGES) expect(IDS).toContain(id);
  });
});

describe('a passing run (real log)', () => {
  const log = fixture('pass.txt');

  it('marks every stage pass and the run ok', () => {
    expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
    expect(summarizeReviewLog(log).ok).toBe(true);
  });

  it('prints one line per stage in order, then the seal line last', () => {
    const { lines } = summarizeReviewLog(log);

    expect(lines).toHaveLength(11);
    expect(lines.slice(0, 10).map((l) => l.split(/\s{2,}/)[0])).toEqual([
      'type-check',
      'eslint',
      'prettier',
      'tooling syntax',
      'vite build',
      'build-output check',
      'vitest',
      'coverage floor',
      'scripts tests',
      'seal',
    ]);
    expect(lines.slice(0, 10).every((l) => l.includes('pass'))).toBe(true);
    expect(lines.at(-1)).toMatch(
      /^review-gate: sealed tree [0-9a-f]{40} \(HEAD [0-9a-f]{40}\)$/,
    );
  });

  it('shows the vitest totals on the vitest line', () => {
    const vitest = summarizeReviewLog(log).lines.find((l) =>
      l.startsWith('vitest'),
    );
    expect(vitest).toContain('Test Files 718 passed | 1 skipped (719)');
    expect(vitest).toContain('Tests 16179 passed | 4 skipped (16183)');
  });

  it('shows each Vitest run its own totals', () => {
    const { lines } = summarizeReviewLog(log);
    const vitest = lines.find((l) => l.startsWith('vitest'));
    const scripts = lines.find((l) => l.startsWith('scripts tests'));

    expect(vitest).toContain('Test Files 718 passed | 1 skipped (719)');
    expect(vitest).toContain('Tests 16179 passed | 4 skipped (16183)');
    expect(vitest).not.toContain('123 passed');
    expect(vitest).not.toContain('6890');

    expect(scripts).toContain('Test Files 123 passed (123)');
    expect(scripts).toContain('Tests 6890 passed (6890)');
    expect(scripts).not.toContain('718');
    expect(scripts).not.toContain('16179');
  });

  it('does not report the pino error lines the tests print on purpose', () => {
    // Guard the fixture itself: it must keep the noise this test is about.
    const pinoErrors = log
      .split('\n')
      .filter((l) => l.startsWith('{"level":"error"'));
    expect(pinoErrors.length).toBeGreaterThan(10);

    const output = summarizeReviewLog(log).lines.join('\n');
    expect(output).not.toContain('"level"');
    expect(output).not.toContain('RateLimitError');
    expect(output).not.toContain('DB down');
  });
});

describe('a full gate record line after the seal', () => {
  it.each([
    'review-gate: full gate on record for the push (tree 4c2e1abe7)',
    'review-gate: this full gate is NOT on record for the push: package.json changed while it ran. Run `npm run review -- --full` again before you push a file that needs one.',
  ])('leaves every stage pass: %s', (line) => {
    const log = `${fixture('pass.txt').trimEnd()}\n${line}\n`;

    expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
    const summary = summarizeReviewLog(log);
    expect(summary.ok).toBe(true);
    expect(summary.lines.at(-1)).toMatch(/^review-gate: sealed tree /);
  });
});

describe('a passing run on a warm Prettier cache', () => {
  // `prettier --write --cache` prints `<file> 0ms (unchanged) (cached)` for a
  // file it skipped (prettier's legacy-cli.mjs, the `isCacheExists` branch):
  // two parenthesised words after the time, where a cold run prints one.
  // pass-cached.txt is pass.txt with every Prettier line in that form.
  const log = fixture('pass-cached.txt');

  // This is the acceptance check and the guard on the fixture. It does not
  // guard the Prettier regex: a whole log reads as passing even with the
  // old one, because every stage before the last one reached counts as a
  // pass. The truncated-log table below is the regression guard for it.
  it('reads the same as the cold run: every stage pass and the run ok', () => {
    // Guard the fixture itself: it must keep the form this test is about.
    const prettier = log
      .split('\n')
      .map((l) => stripVTControlCharacters(l))
      .filter((l) => / \d+ms \(unchanged\)/.test(l));
    expect(prettier.length).toBeGreaterThan(10);
    expect(prettier.every((l) => l.endsWith(' 0ms (unchanged) (cached)'))).toBe(
      true,
    );

    expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
    expect(summarizeReviewLog(log)).toEqual(
      summarizeReviewLog(fixture('pass.txt')),
    );
  });

  // A log cut right after one Prettier line: the stage is where it ends only
  // when that line starts the Prettier zone. A line the scanner does not take
  // for Prettier's leaves the log ending in type-check instead.
  it.each([
    ['a rewritten file', 'src/a.ts 14ms'],
    ['a fractional time', 'src/a.ts 0.5ms'],
    ['an unchanged file', 'src/a.ts 3ms (unchanged)'],
    [
      'an unchanged file the cache skipped',
      'src/a.ts 0ms (unchanged) (cached)',
    ],
  ])('starts the Prettier stage on a line for %s', (_what, line) => {
    const cut = afterTypeCheck(line);

    expect(statusesOf(cut)).toEqual(expectedStatuses(2, true));
    expect(detailOf(cut, 'prettier')).toEqual([
      'no result: the log ends in this stage',
    ]);
  });
});

describe('one failing stage per fixture', () => {
  /** [fixture, passing stages before it, expected detail substrings, options] */
  const CASES = [
    [
      'fail-tsc.txt',
      0,
      [
        'api/__tests__/cron-compute-cone.test.ts(219,13): error TS2493: Tuple type',
        'api/__tests__/cron-compute-cone.test.ts(220,23): error TS2352',
      ],
      {},
    ],
    [
      'fail-eslint.txt',
      1,
      [
        'src/utils/scratch-lint.ts:1 @typescript-eslint/no-unused-vars',
        'src/utils/scratch-lint.ts:3 prefer-const',
      ],
      { root: 'C:\\work\\repo' },
    ],
    [
      'fail-prettier.txt',
      2,
      ['src/bad.ts: SyntaxError: Variable declaration expected. (1:14)'],
      {},
    ],
    [
      'fail-vite.txt',
      4,
      ['Could not resolve "./missing.js" from "src/main.js"'],
      {},
    ],
    [
      'fail-build-output.txt',
      5,
      [
        'dist/index.html line 1 has an inline <script> (no src)',
        'no chunk in dist/assets contains "remarkPlugins"',
        'no chunk in dist/assets has a name starting "charts-"',
      ],
      {},
    ],
    [
      'fail-vitest.txt',
      6,
      [
        'FAIL src/components/PanelPrefsModal/__tests__/LazyPanelPrefsModal.test.tsx > LazyPanelPrefsModal > imports the modal on open and shows the dialog',
        'Test Files 1 failed | 714 passed | 1 skipped (716)',
        'Tests 1 failed | 16014 passed | 4 skipped (16019)',
      ],
      {},
    ],
    [
      'fail-vitest-timeout.txt',
      6,
      [
        'FAIL scripts/_lib/prune-worktrees.test.mjs > pruneWorktrees dry run > changes no worktree, branch or admin entry',
        'Test Files 1 failed | 688 passed | 1 skipped (690)',
        'Tests 1 failed | 15089 passed | 4 skipped (15094)',
      ],
      {},
    ],
    [
      'fail-coverage-threshold.txt',
      6,
      [
        'ERROR: Coverage for lines (89.84%) does not meet global threshold (90%)',
        'ERROR: Coverage for branches (83.1%) does not meet "api/cron/**" threshold (84%)',
        'Test Files 718 passed | 1 skipped (719)',
      ],
      {},
    ],
    [
      'fail-coverage-floor.txt',
      7,
      [
        'coverage floor: FAILED, 3 violations in 1 file of 2 checked',
        'api/_lib/x.ts: branches 25.0% < 50%',
        'api/_lib/x.ts: lines 30.0% < 60%',
      ],
      {},
    ],
    [
      'fail-seal.txt',
      9,
      ['review-gate seal failed: only `npm run review` may seal'],
      {},
    ],
  ];

  it.each(CASES)(
    '%s fails only its own stage; the rest before pass, the rest after not reached',
    (name, passing, details, options) => {
      const log = fixture(name);
      const statuses = statusesOf(log, options);
      const failing = IDS[passing];

      expect(statuses).toEqual(expectedStatuses(passing, true));
      expect(statuses[failing]).toBe('fail');

      const summary = summarizeReviewLog(log, options);
      expect(summary.ok).toBe(false);

      const shown = detailOf(log, failing, options).join('\n');
      for (const expected of details) expect(shown).toContain(expected);

      // The detail lines are printed, indented, under the failing stage.
      const printed = summary.lines.join('\n');
      for (const expected of details) expect(printed).toContain(expected);
    },
  );

  it('ends a failing run without a seal line', () => {
    const { lines } = summarizeReviewLog(fixture('fail-vitest.txt'));
    expect(lines.some((l) => l.startsWith('review-gate: sealed'))).toBe(false);
    expectStage(lines.join('\n'), 'seal', 'not reached');
  });

  it('prints the stage lines with the right word for each status', () => {
    const { lines } = summarizeReviewLog(fixture('fail-build-output.txt'));
    const stageLines = lines.filter((l) => !l.startsWith(' '));
    expect(stageLines.map((l) => l.split(/\s{2,}/)[1])).toEqual([
      'pass',
      'pass',
      'pass',
      'pass',
      'pass',
      'fail',
      'not reached',
      'not reached',
      'not reached',
      'not reached',
    ]);
  });

  it('never reports a pino JSON line as a failure, in any fixture', () => {
    for (const name of [
      'pass.txt',
      'fail-vitest.txt',
      'fail-vitest-timeout.txt',
      'fail-coverage-threshold.txt',
      'fail-coverage-floor.txt',
      'fail-seal.txt',
    ]) {
      const output = summarizeReviewLog(fixture(name)).lines.join('\n');
      expect(output, name).not.toContain('{"level"');
      expect(output, name).not.toContain('"msg"');
    }
  });

  it('leaves the vitest stage passing when only the floor fails', () => {
    const log = fixture('fail-coverage-floor.txt');
    expect(statusesOf(log).vitest).toBe('pass');
    expect(statusesOf(log)['coverage-floor']).toBe('fail');
  });
});

describe('the tooling syntax stage (check-tooling-syntax.mjs, whose first line opens it)', () => {
  const pass = fixture('pass-full-tooling-syntax.txt');
  const fail = fixture('fail-tooling-syntax.txt');
  const CHECKING = 'tooling syntax: checking 61 files';
  const TOTAL_PASSED = 'tooling syntax: 61 files, 0 failed';
  const PROBLEM =
    '.claude/hooks/made-up-guard.sh: line 4: ' +
    "syntax error: unexpected end of file from `if' command on line 2";
  /** A log up to Prettier's last line, where the check starts. */
  const beforeCheck = pass.slice(0, pass.indexOf(CHECKING));

  it('reads a check that passed as a stage the run got through', () => {
    expect(pass).toContain(`\n${CHECKING}\n${TOTAL_PASSED}\n`);
    expect(statusesOf(pass)).toEqual(expectedStatuses(10, false));
    const summary = summarizeReviewLog(pass);
    expect(summary.ok).toBe(true);
    expectStage(summary.lines.join('\n'), 'tooling syntax', 'pass');
  });

  it('takes a total with no failure as the pass, with no later stage to infer it from', () => {
    expect(statusesOf(cutAfter(pass, TOTAL_PASSED))).toEqual(
      expectedStatuses(4, false),
    );
  });

  it('fails the stage on the fail log, shows the problem line, and reaches nothing later', () => {
    expect(fail).toContain(`\nnpm : tooling syntax: ${PROBLEM}\n`);
    expect(statusesOf(fail)).toEqual(expectedStatuses(3, true));
    expect(detailOf(fail, 'tooling-syntax')).toEqual([PROBLEM]);
    const summary = summarizeReviewLog(fail);
    expect(summary.ok).toBe(false);
    expectStage(summary.lines.join('\n'), 'tooling syntax', 'fail');
    expectStage(summary.lines.join('\n'), 'vite build', 'not reached');
    expect(summary.lines).toContain(`  ${PROBLEM}`);
  });

  // The CLI prints one such line, and no `checking` line, when it cannot start.
  it.each(['', 'npm : '])(
    'reads a lone "%stooling syntax: ..." line as a failure with its reason',
    (prefix) => {
      const log = `${beforeCheck}${prefix}tooling syntax: no Git Bash at C:\\x\\bash.exe\n`;

      expect(statusesOf(log)).toEqual(expectedStatuses(3, true));
      expect(detailOf(log, 'tooling-syntax')).toEqual([
        'no Git Bash at C:\\x\\bash.exe',
      ]);
    },
  );

  it('charges a log that ends after "checking" to the check, not to Prettier', () => {
    const log = cutAfter(pass, CHECKING);

    expect(statusesOf(log)).toEqual(expectedStatuses(3, true));
    expect(detailOf(log, 'tooling-syntax')).toEqual([
      'no result: the log ends in this stage',
    ]);
    expect(detailOf(log, 'prettier')).toEqual([]);
  });

  it('reads a total with every file failed as failed, and shows it when no problem line is in the log', () => {
    const log = `${beforeCheck}tooling syntax: checking 10 files\ntooling syntax: 10 files, 10 failed\n`;

    expect(statusesOf(log)).toEqual(expectedStatuses(3, true));
    expect(detailOf(log, 'tooling-syntax')).toEqual(['10 files, 10 failed']);
  });

  it('shows the hold-cap line alone for a chain killed during the check', () => {
    const holdCap =
      'review-gate: the chain hit the 75 min hold cap and is being killed. Running at that moment: ' +
      '"C:\\Program Files\\nodejs\\node.exe" C:/work/repo/scripts/check-tooling-syntax.mjs.';
    const log = `${cutAfter(pass, CHECKING)}${holdCap}\n`;

    expect(statusesOf(log)).toEqual(expectedStatuses(3, true));
    expect(detailOf(log, 'tooling-syntax')).toEqual([holdCap]);
  });

  it('caps the problem lines at five and counts the rest', () => {
    const problems = Array.from(
      { length: 8 },
      (_, i) => `.claude/hooks/made-up-${i}.sh: broken`,
    );
    const log = [
      `${beforeCheck}tooling syntax: checking 8 files`,
      ...problems.map((p) => `tooling syntax: ${p}`),
      'tooling syntax: 8 files, 8 failed',
      '',
    ].join('\n');

    expect(detailOf(log, 'tooling-syntax')).toEqual([
      ...problems.slice(0, 5),
      '... and 3 more',
    ]);
  });
});

describe('the scripts tests stage (a second Vitest run, opened by its marker line)', () => {
  // `review:steps` runs `node scripts/review-gate.mjs stage scripts-vitest`
  // right before the scripts run. Vitest prints the same ` RUN  v4...` banner
  // and totals for both runs, so only the marker line opens the stage's zone.
  const MARKER = 'review-gate: stage scripts-vitest';
  const HOLD_CAP_LINE =
    'review-gate: the chain hit the 75 min hold cap and is being killed. Running at that moment: ' +
    '"C:\\Program Files\\nodejs\\node.exe" C:/work/repo/node_modules/vitest/dist/workers/forks.js.';
  const APP_NOTE =
    'Test Files 718 passed | 1 skipped (719); Tests 16179 passed | 4 skipped (16183)';
  const APP_TOTALS = [
    'Test Files 718 passed | 1 skipped (719)',
    'Tests 16179 passed | 4 skipped (16183)',
  ];
  const SCRIPTS_NOTE = 'Test Files 123 passed (123); Tests 6890 passed (6890)';
  const pass = fixture('pass.txt');

  /** The note of a stage in a parsed log. */
  const noteOf = (log, id) =>
    parseReviewLog(log).stages.find((s) => s.id === id)?.note;

  describe('a passing run', () => {
    it('gives each Vitest stage the note of its own run', () => {
      expect(noteOf(pass, 'vitest')).toBe(APP_NOTE);
      expect(noteOf(pass, 'scripts-vitest')).toBe(SCRIPTS_NOTE);
    });

    it('leaves the other stages without a note', () => {
      const notes = parseReviewLog(pass)
        .stages.filter((s) => !VITEST_STAGES.includes(s.id))
        .map((s) => s.note);
      expect(notes.every((note) => note === '')).toBe(true);
    });
  });

  describe('fail-scripts-vitest.txt: one scripts test failed', () => {
    const log = fixture('fail-scripts-vitest.txt');

    it('fails the scripts tests with the FAIL name, then its own totals', () => {
      expect(detailOf(log, 'scripts-vitest')).toEqual([
        'FAIL scripts/_lib/gate-plan.test.mjs > chainFor > runs only the guarded tests for a guarded plan',
        'Test Files 1 failed | 122 passed (123)',
        'Tests 1 failed | 6889 passed (6890)',
      ]);
    });

    it('passes vitest with the app totals in its note, and never reaches the seal', () => {
      expect(statusesOf(log)).toEqual(expectedStatuses(8, true));
      expect(noteOf(log, 'vitest')).toBe(APP_NOTE);
      expect(detailOf(log, 'vitest')).toEqual([]);

      const summary = summarizeReviewLog(log);
      expect(summary.ok).toBe(false);
      expect(
        summary.lines.some((l) => l.startsWith('review-gate: sealed')),
      ).toBe(false);
    });

    it('prints the failure under the scripts tests line', () => {
      const { lines } = summarizeReviewLog(log);
      const at = lines.findIndex((l) => /^scripts tests\s+fail$/.test(l));

      expect(at).toBeGreaterThan(0);
      expect(lines[at + 1]).toMatch(/^ {2}FAIL scripts\/_lib\/gate-plan\.test/);
      expect(lines[at + 3]).toBe('  Tests 1 failed | 6889 passed (6890)');
    });
  });

  describe('fail-ends-in-scripts-vitest.txt: the log ends inside the scripts run', () => {
    const log = fixture('fail-ends-in-scripts-vitest.txt');

    it('fails the scripts tests with no result, and passes the stages before it', () => {
      expect(statusesOf(log)).toEqual(expectedStatuses(8, true));
      expect(detailOf(log, 'scripts-vitest')).toEqual([
        'no result: the log ends in this stage',
      ]);
      expect(statusesOf(log).vitest).toBe('pass');
      expect(statusesOf(log)['coverage-floor']).toBe('pass');
      expect(summarizeReviewLog(log).ok).toBe(false);
    });

    it('fails them for a log cut right after the marker, before the run prints anything', () => {
      const cut = cutAfter(pass, MARKER);

      expect(statusesOf(cut)).toEqual(expectedStatuses(8, true));
      expect(detailOf(cut, 'scripts-vitest')).toEqual([
        'no result: the log ends in this stage',
      ]);
    });
  });

  describe('fail-hold-cap-scripts-vitest.txt: killed at the hold cap inside the scripts run', () => {
    const log = fixture('fail-hold-cap-scripts-vitest.txt');

    it('fails the scripts tests with the cap line first, and no other stage', () => {
      expect(statusesOf(log)).toEqual(expectedStatuses(8, true));
      expect(detailOf(log, 'scripts-vitest')[0]).toBe(HOLD_CAP_LINE);
      expect(detailOf(log, 'scripts-vitest')).toEqual([HOLD_CAP_LINE]);
      expect(summarizeReviewLog(log).ok).toBe(false);
    });
  });

  describe('fail-vitest-child-banner.txt: a failing app test whose message holds a child run', () => {
    // no-database-guard.test.ts runs a child Vitest and quotes its output, so
    // the app run's failure message holds a ` RUN  v4...` banner and a
    // ` Test Files  1 failed (1)` line of its own.
    const log = fixture('fail-vitest-child-banner.txt');
    const FAIL_NAME =
      'FAIL api/__tests__/no-database-guard.test.ts > the database guard > fails a run whose test opens a connection';

    it('fails vitest with the FAIL name and the app run totals, and reaches nothing after it', () => {
      expect(log).toContain(' RUN  v4.1.12 /tmp/guard-probe');
      expect(statusesOf(log)).toEqual(expectedStatuses(6, true));
      expect(detailOf(log, 'vitest')).toEqual([
        FAIL_NAME,
        'Test Files 1 failed | 717 passed | 1 skipped (719)',
        'Tests 1 failed | 16177 passed | 4 skipped (16182)',
      ]);
      expect(statusesOf(log)['scripts-vitest']).toBe('not reached');
    });

    it('shows the child run totals in no stage', () => {
      const parsed = parseReviewLog(log);
      expect(JSON.stringify(parsed.stages)).not.toContain('1 failed (1)');
      expect(summarizeReviewLog(log).lines.join('\n')).not.toContain(
        '1 failed (1)',
      );
    });
  });

  describe('the marker line', () => {
    it.each(['npm : ', 'node.exe : '])(
      'opens the stage behind the PowerShell "%s" prefix',
      (prefix) => {
        const prefixed = pass.replace(MARKER, `${prefix}${MARKER}`);
        expect(prefixed).not.toBe(pass);

        expect(noteOf(prefixed, 'scripts-vitest')).toBe(SCRIPTS_NOTE);
        expect(noteOf(prefixed, 'vitest')).toBe(APP_NOTE);
        expect(summarizeReviewLog(prefixed)).toEqual(summarizeReviewLog(pass));
      },
    );

    it('keeps the log in the stage when a RUN banner follows the marker', () => {
      // Zones only move forward, so the banner cannot send the log back to the
      // vitest stage, and the failure after it is the scripts run's.
      const log = insertBefore(
        pass,
        'review-gate: sealed',
        ' RUN  v4.1.12 /child',
        ' FAIL  scripts/_lib/x.test.mjs > a failing test',
      );

      expect(statusesOf(log)).toEqual({
        ...expectedStatuses(10, false),
        'scripts-vitest': 'fail',
      });
      expect(detailOf(log, 'scripts-vitest')[0]).toBe(
        'FAIL scripts/_lib/x.test.mjs > a failing test',
      );
      expect(detailOf(log, 'vitest')).toEqual([]);
    });

    it.each([
      ['mid-line text', 'a test says review-gate: stage scripts-vitest here'],
      ['text after it', 'review-gate: stage scripts-vitest and more'],
      ['a mistyped id', 'review-gate: stage scripts-vitst'],
      ['another stage', 'review-gate: stage coverage-floor'],
    ])(
      'does not open the stage for %s, which a test may print',
      (_what, line) => {
        // Test output lands inside the app run, before its totals.
        const noisy = insertBefore(pass, ' Test Files', line);

        expect(summarizeReviewLog(noisy)).toEqual(summarizeReviewLog(pass));
        expect(noteOf(noisy, 'vitest')).toBe(APP_NOTE);
        expect(noteOf(noisy, 'scripts-vitest')).toBe(SCRIPTS_NOTE);
      },
    );

    describe('a mistyped id that stopped the chain', () => {
      // `review-gate stage scripts-vitst` exits 1, and `markStage` prints this
      // line (review-gate.mjs, to stderr): the id, then every stage's id.
      const STAGE_ID_LIST = STAGES.map((s) => s.id).join(', ');
      const STAGE_FAILED_LINE = `review-gate stage failed: no stage scripts-vitst (the stages are ${STAGE_ID_LIST})`;

      /** The floor line is the last stage output; the failure ends the log. */
      const stoppedLog = (prefix = '') =>
        `${cutAfter(pass, 'coverage floor: OK')}${prefix}${STAGE_FAILED_LINE}\n`;

      it.each(['', 'npm : '])(
        'shows the scripts tests as not reached, never as pass, with the line as their detail (prefix "%s")',
        (prefix) => {
          const log = stoppedLog(prefix);

          expect(statusesOf(log)).toEqual(expectedStatuses(8, false));
          expect(statusesOf(log)['scripts-vitest']).toBe('not reached');
          expect(statusesOf(log).seal).toBe('not reached');
          expect(reviewOk(parseReviewLog(log))).toBe(false);
          expect(summarizeReviewLog(log).ok).toBe(false);
          expect(detailOf(log, 'scripts-vitest')).toEqual([STAGE_FAILED_LINE]);
          expect(detailOf(log, 'seal')).toEqual([]);

          const { lines } = summarizeReviewLog(log);
          const at = lines.findIndex((l) => /^scripts tests\s/.test(l));
          expect(lines[at]).toMatch(/^scripts tests\s+not reached$/);
          expect(lines[at + 1]).toBe(`  ${STAGE_FAILED_LINE}`);
          expect(lines.join('\n')).not.toContain('npm :');
        },
      );

      it('reads the line behind the PowerShell "npm : " prefix the same', () => {
        expect(summarizeReviewLog(stoppedLog('npm : '))).toEqual(
          summarizeReviewLog(stoppedLog()),
        );
      });

      it('charges the first stage the plan runs after the last one reached, whichever that is', () => {
        // A guarded plan of scripts tests runs the scripts run and the seal:
        // the seal is the one stopped.
        const guarded = `${cutAfter(fixture('pass-guarded-plan.txt'), ' Test Files')}${STAGE_FAILED_LINE}\n`;

        expect(statusesOf(guarded)).toEqual(
          planStatuses({ 'scripts-vitest': 'pass', seal: 'not reached' }),
        );
        expect(detailOf(guarded, 'seal')).toEqual([STAGE_FAILED_LINE]);
        expect(detailOf(guarded, 'coverage-floor')).toEqual([]);
        expect(detailOf(guarded, 'vitest')).toEqual([]);
      });

      it('adds no detail when every stage ran, because no stage was stopped', () => {
        const log = insertBefore(
          pass,
          'review-gate: sealed',
          STAGE_FAILED_LINE,
        );

        expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
        expect(
          parseReviewLog(log).stages.every((s) => s.details.length === 0),
        ).toBe(true);
        expect(summarizeReviewLog(log).ok).toBe(true);
      });
    });
  });

  describe('whose result a line is: the last Vitest zone the log entered', () => {
    it('charges a FAIL line in the coverage floor zone to vitest, as before the second run', () => {
      const log = insertBefore(
        pass,
        MARKER,
        ' FAIL  api/__tests__/late.test.ts > a late failure',
      );

      expect(statusesOf(log)).toEqual({
        ...expectedStatuses(10, false),
        vitest: 'fail',
      });
      expect(detailOf(log, 'vitest')).toEqual([
        'FAIL api/__tests__/late.test.ts > a late failure',
        ...APP_TOTALS,
      ]);
      expect(detailOf(log, 'scripts-vitest')).toEqual([]);
    });

    it('charges a FAIL line in the seal zone to the scripts tests once their zone was opened', () => {
      const log = `${pass.trimEnd()}\n FAIL  scripts/_lib/late.test.mjs > after the seal\n`;

      expect(statusesOf(log)).toEqual({
        ...expectedStatuses(10, false),
        'scripts-vitest': 'fail',
      });
      expect(detailOf(log, 'scripts-vitest')[0]).toBe(
        'FAIL scripts/_lib/late.test.mjs > after the seal',
      );
      expect(detailOf(log, 'vitest')).toEqual([]);
    });

    it('charges an unhandled error line to the run it came in', () => {
      const unhandled = 'Vitest caught 1 unhandled error during the test run.';
      const inScripts = insertBefore(pass, 'review-gate: sealed', unhandled);
      const inApp = insertBefore(pass, MARKER, unhandled);

      expect(detailOf(inScripts, 'scripts-vitest')[0]).toBe(unhandled);
      expect(detailOf(inScripts, 'vitest')).toEqual([]);
      expect(detailOf(inApp, 'vitest')[0]).toBe(unhandled);
      expect(detailOf(inApp, 'scripts-vitest')).toEqual([]);
    });
  });
});

describe('a plan that leaves stages out', () => {
  // The gate prints `review-gate: plan <full | area+area+... | nothing>, ...`
  // before its chain (gate-plan.mjs formatPlanLine), and a stage the plan does
  // not run shows as skipped. It is not `pass`, which a later stage that ran
  // would give it, and not `not reached`, which says the run stopped short.
  const FULL_PLAN_LINE =
    'review-gate: plan full, 3 changed files since origin/main (merge-base 0123456ab); --full runs everything';
  const DOCS_PLAN_LINE =
    'review-gate: plan docs, 1 changed files since origin/main (merge-base 0123456ab); --full runs everything';

  const HOLD_CAP_LINE =
    'review-gate: the chain hit the 75 min hold cap and is being killed. Running at that moment: ' +
    '"C:\\Program Files\\nodejs\\node.exe" C:/work/repo/node_modules/vitest/vitest.mjs run --config vitest.scripts.config.ts scripts/_lib/nightly-push-window.test.mjs.';

  describe('a scripts plan that passed (real log)', () => {
    const log = fixture('pass-scripts-plan.txt');

    it('passes the five stages it ran and skips the five it left out', () => {
      // Guard the fixture itself: a scripts plan whose Vitest stage is the
      // scripts run, not a full run.
      expect(log).toMatch(/^review-gate: plan scripts \[scripts-vitest\], /m);
      expect(log).toMatch(/^review-gate: stage scripts-vitest$/m);

      expect(statusesOf(log)).toEqual(
        planStatuses({
          'type-check': 'pass',
          eslint: 'pass',
          prettier: 'pass',
          'scripts-vitest': 'pass',
          seal: 'pass',
        }),
      );
      expect(summarizeReviewLog(log).ok).toBe(true);
    });

    it('prints each skipped stage with its reason, in chain order, and the seal line last', () => {
      const { lines } = summarizeReviewLog(log);
      const printed = lines.join('\n');

      expect(lines).toHaveLength(11);
      expectStage(printed, 'tooling syntax', SKIPPED);
      expectStage(printed, 'vite build', SKIPPED);
      expectStage(printed, 'build-output check', SKIPPED);
      expectStage(printed, 'vitest', SKIPPED);
      expectStage(printed, 'coverage floor', SKIPPED);
      expect(lines.slice(0, 10).map((l) => l.split(/\s{2,}/)[0])).toEqual([
        'type-check',
        'eslint',
        'prettier',
        'tooling syntax',
        'vite build',
        'build-output check',
        'vitest',
        'coverage floor',
        'scripts tests',
        'seal',
      ]);
      expect(lines.at(-1)).toMatch(/^review-gate: sealed tree [0-9a-f]{40} /);
    });

    it('shows the totals of the scripts run it did make, and none for the app run it left out', () => {
      const { lines } = summarizeReviewLog(log);
      const scripts = lines.find((l) => l.startsWith('scripts tests'));
      const vitest = lines.find((l) => l.startsWith('vitest'));

      expect(scripts).toMatch(/Test Files 120 passed \(120\)/);
      expect(scripts).toMatch(/Tests 6745 passed \(6745\)/);
      expect(vitest).toMatch(/^vitest\s+skipped \(not in this plan\)$/);
    });

    it('reads the plan line behind the PowerShell "npm : " prefix the same', () => {
      const prefixed = log.replace(
        'review-gate: plan scripts ',
        'npm : review-gate: plan scripts ',
      );
      expect(prefixed).not.toBe(log);
      expect(summarizeReviewLog(prefixed)).toEqual(summarizeReviewLog(log));
    });

    it('still fails the stage the log ends in, and leaves the stages it never got to not reached', () => {
      const lines = log.split('\n');
      const run = lines.findIndex((l) => l.startsWith(' RUN'));
      const cut = lines.slice(0, run + 3).join('\n');

      expect(statusesOf(cut)).toEqual(
        planStatuses({
          'type-check': 'pass',
          eslint: 'pass',
          prettier: 'pass',
          'scripts-vitest': 'fail',
          seal: 'not reached',
        }),
      );
      expect(detailOf(cut, 'scripts-vitest')).toEqual([
        'no result: the log ends in this stage',
      ]);
      expect(detailOf(cut, 'vitest')).toEqual([]);
      expect(summarizeReviewLog(cut).ok).toBe(false);
    });

    it('reads a tsc error under the `type-check:scripts` banner as the type-check stage failing', () => {
      const cut = `${cutAfter(log, '> tsc --noEmit -p tsconfig.scripts.json')}\nscripts/_lib/a.test.ts(1,1): error TS2304: Cannot find name 'x'.\n`;

      expect(statusesOf(cut)).toEqual(
        planStatuses({
          'type-check': 'fail',
          eslint: 'not reached',
          prettier: 'not reached',
          'scripts-vitest': 'not reached',
          seal: 'not reached',
        }),
      );
      expect(detailOf(cut, 'type-check')).toEqual([
        "scripts/_lib/a.test.ts(1,1): error TS2304: Cannot find name 'x'.",
      ]);
    });
  });

  // A scripts plan runs its tests through gate-select, whose count line comes
  // between the stage marker and the Vitest banner. Hand-made from the real log
  // of a scripts plan, with made-up counts.
  describe('a scripts plan whose tests gate-select picked', () => {
    const real = fixture('pass-scripts-plan.txt');
    const MARKER_LINE = 'review-gate: stage scripts-vitest';
    const COUNT =
      'gate-select: 12 of 173 test files selected (3 by import graph, 2 by spawned script, 7 by rule); no coverage';
    const COUNT_NONE =
      'gate-select: 0 of 173 test files selected (0 by import graph, 0 by spawned script, 0 by rule); no coverage';
    const picked = insertBefore(real, ' RUN ', COUNT)
      .replace(' Test Files  120 passed (120)', ' Test Files  12 passed (12)')
      .replace(
        '      Tests  6745 passed (6745)',
        '      Tests  340 passed (340)',
      );
    const sealLine = real
      .split('\n')
      .find((l) => l.startsWith('review-gate: sealed tree'));
    const PASSED = planStatuses({
      'type-check': 'pass',
      eslint: 'pass',
      prettier: 'pass',
      'scripts-vitest': 'pass',
      seal: 'pass',
    });

    it('passes the scripts tests, with the count line and the totals as its note', () => {
      expect(picked).toContain(`${MARKER_LINE}\n${COUNT}\n RUN `);
      expect(statusesOf(picked)).toEqual(PASSED);
      expect(noteOfStage(picked, 'scripts-vitest')).toBe(
        `${COUNT}; Test Files 12 passed (12); Tests 340 passed (340)`,
      );
      expect(summarizeReviewLog(picked).ok).toBe(true);
    });

    it('fails the scripts tests when a selected test fails, and names it', () => {
      const failed = insertBefore(
        picked,
        ' Test Files',
        ' FAIL  scripts/_lib/x.test.mjs > a case',
      )
        .replace(
          ' Test Files  12 passed (12)',
          ' Test Files  1 failed | 11 passed (12)',
        )
        .replace(
          '      Tests  340 passed (340)',
          '      Tests  1 failed | 339 passed (340)',
        )
        .replace(`${sealLine}`, '');

      expect(statusesOf(failed)).toEqual(
        planStatuses({
          'type-check': 'pass',
          eslint: 'pass',
          prettier: 'pass',
          'scripts-vitest': 'fail',
          seal: 'not reached',
        }),
      );
      expect(detailOf(failed, 'scripts-vitest')[0]).toBe(
        'FAIL scripts/_lib/x.test.mjs > a case',
      );
      expect(summarizeReviewLog(failed).ok).toBe(false);
    });

    it('passes a stage that selected nothing: the count line, no Vitest banner, then the seal', () => {
      const none = `${cutAfter(real, MARKER_LINE)}${COUNT_NONE}\n\n${sealLine}\n`;
      expect(none).not.toContain(' RUN ');

      expect(statusesOf(none)).toEqual(PASSED);
      expect(noteOfStage(none, 'scripts-vitest')).toBe(COUNT_NONE);
      expect(summarizeReviewLog(none).ok).toBe(true);
    });
  });

  describe('a guarded plan that passed (real log)', () => {
    // nightly-push-window.test.mjs is a scripts test, so this plan's Vitest
    // stage is the scripts run, behind its marker.
    const log = fixture('pass-guarded-plan.txt');

    it('passes the scripts tests and the seal, and skips the eight stages the plan left out', () => {
      expect(log).toMatch(/^review-gate: plan guarded \[scripts-vitest\], /m);
      expect(log).toMatch(/^review-gate: stage scripts-vitest$/m);

      expect(statusesOf(log)).toEqual(
        planStatuses({ 'scripts-vitest': 'pass', seal: 'pass' }),
      );
      expect(summarizeReviewLog(log).ok).toBe(true);
    });

    it('prints the eight skipped stages ahead of the scripts tests, with the app vitest among them', () => {
      const { lines } = summarizeReviewLog(log);

      expect(lines).toHaveLength(11);
      expect(lines.slice(0, 8).every((l) => l.endsWith(SKIPPED))).toBe(true);
      expect(lines[6]).toMatch(/^vitest\s+skipped /);
      expect(lines[7]).toMatch(/^coverage floor\s+skipped /);
      expect(lines[8]).toMatch(/^scripts tests\s+pass\s+Test Files 1 passed/);
      expect(lines[8]).toMatch(/Tests 92 passed \(92\)/);
    });
  });

  describe('a plan that names only the app vitest', () => {
    // pass-two-vitest.txt with its line set to `guarded [vitest]` and the
    // marker, the scripts run and the type-check, ESLint and Prettier output
    // cut: a guarded plan of app tests only.
    const log = (() => {
      const lines = fixture('pass-two-vitest.txt')
        .replace(
          'review-gate: plan guarded+scripts [vitest+scripts-vitest],',
          'review-gate: plan guarded [vitest],',
        )
        .split('\n');
      const plan = lines.findIndex((l) => l.startsWith('review-gate: plan'));
      const app = lines.findIndex((l) => l.startsWith(' RUN'));
      const marker = lines.indexOf('review-gate: stage scripts-vitest');
      const seal = lines.findIndex((l) => l.startsWith('review-gate: sealed'));
      return [
        ...lines.slice(0, plan + 2),
        ...lines.slice(app, marker),
        ...lines.slice(seal),
      ].join('\n');
    })();

    it('keeps the cut log a guarded plan of app tests, with no scripts run in it', () => {
      expect(log).toMatch(/^review-gate: plan guarded \[vitest\], /m);
      expect(log).not.toContain('stage scripts-vitest');
      expect(log).not.toContain('6745 passed');
    });

    it('passes vitest with the app totals, and skips the scripts tests', () => {
      expect(statusesOf(log)).toEqual(
        planStatuses({ vitest: 'pass', seal: 'pass' }),
      );
      expect(noteOfStage(log, 'vitest')).toBe(
        'Test Files 1 passed (1); Tests 8 passed (8)',
      );
      expect(summarizeReviewLog(log).ok).toBe(true);
    });

    it('fails vitest, not the scripts tests, when the app run fails', () => {
      const failed = insertBefore(
        log,
        ' Test Files',
        ' FAIL  api/__tests__/fomc-schedule.test.ts > a failing test',
      );

      expect(statusesOf(failed)).toEqual(
        planStatuses({ vitest: 'fail', seal: 'pass' }),
      );
      expect(detailOf(failed, 'vitest')[0]).toBe(
        'FAIL api/__tests__/fomc-schedule.test.ts > a failing test',
      );
      expect(statusesOf(failed)['scripts-vitest']).toBe(SKIPPED);
      expect(summarizeReviewLog(failed).ok).toBe(false);
    });
  });

  describe('a plan with both Vitest stages (pass-two-vitest.txt)', () => {
    const log = fixture('pass-two-vitest.txt');

    it('passes both Vitest stages, each with its own totals', () => {
      expect(log).toMatch(
        /^review-gate: plan guarded\+scripts \[vitest\+scripts-vitest\], /m,
      );

      expect(statusesOf(log)).toEqual(
        planStatuses({
          'type-check': 'pass',
          eslint: 'pass',
          prettier: 'pass',
          vitest: 'pass',
          'scripts-vitest': 'pass',
          seal: 'pass',
        }),
      );
      expect(noteOfStage(log, 'vitest')).toBe(
        'Test Files 1 passed (1); Tests 8 passed (8)',
      );
      expect(noteOfStage(log, 'scripts-vitest')).toBe(
        'Test Files 120 passed (120); Tests 6745 passed (6745)',
      );
      expect(summarizeReviewLog(log).ok).toBe(true);
    });

    it('skips vite, the build-output check and the coverage floor, which no plan with tests runs', () => {
      const printed = summarizeReviewLog(log).lines.join('\n');

      expectStage(printed, 'vite build', SKIPPED);
      expectStage(printed, 'build-output check', SKIPPED);
      expectStage(printed, 'coverage floor', SKIPPED);
    });

    it('fails the scripts tests, not vitest, for a failure after the marker', () => {
      const failed = insertBefore(
        log,
        'review-gate: sealed',
        ' FAIL  scripts/_lib/x.test.mjs > y',
      );

      expect(statusesOf(failed)).toEqual(
        planStatuses({
          'type-check': 'pass',
          eslint: 'pass',
          prettier: 'pass',
          vitest: 'pass',
          'scripts-vitest': 'fail',
          seal: 'pass',
        }),
      );
      expect(detailOf(failed, 'scripts-vitest')[0]).toBe(
        'FAIL scripts/_lib/x.test.mjs > y',
      );
      expect(noteOfStage(failed, 'vitest')).toBe(
        'Test Files 1 passed (1); Tests 8 passed (8)',
      );
    });

    it('fails vitest, not the scripts tests, for a failure before the marker', () => {
      const failed = insertBefore(
        log,
        ' Test Files',
        ' FAIL  api/__tests__/fomc-schedule.test.ts > a failing test',
      );

      expect(statusesOf(failed).vitest).toBe('fail');
      expect(detailOf(failed, 'scripts-vitest')).toEqual([]);
      expect(summarizeReviewLog(failed).ok).toBe(false);
    });
  });

  describe('a plan line in the old format, with no brackets (Review Focus 3)', () => {
    // A log from before the scripts config: its `scripts` or `guarded` plan ran
    // the scripts tests inside its one app Vitest run, so its plan line has no
    // brackets and the log has no stage marker (only this change's chain prints
    // one). It reads as that gate's own plan: the app run, then the seal. A
    // failing scripts test sits in the app run's zone, so it fails a stage the
    // plan runs and is never passed as skipped; the stages that gate never ran
    // (the tooling syntax check, vite build, the build-output check, the
    // coverage floor, the scripts tests) read as skipped.
    const preSplit = (log, area) =>
      log
        .replace(`plan ${area} [scripts-vitest],`, `plan ${area},`)
        .replace('review-gate: stage scripts-vitest\n', '');
    const FAIL_LINE = ' FAIL  scripts/_lib/x.test.mjs > y';

    describe('a scripts line', () => {
      const passing = preSplit(fixture('pass-scripts-plan.txt'), 'scripts');
      const failing = insertBefore(
        passing,
        ' Test Files',
        FAIL_LINE,
        ' Test Files  1 failed (1)',
      );

      it('cuts the brackets and the marker off the fixture it builds from', () => {
        const source = fixture('pass-scripts-plan.txt');
        expect(source).toContain('plan scripts [scripts-vitest],');
        expect(source).toContain('review-gate: stage scripts-vitest');
        expect(passing).toMatch(/^review-gate: plan scripts, /m);
        expect(passing).not.toContain('[scripts-vitest]');
        expect(passing).not.toContain('stage scripts-vitest');
      });

      it('passes the stages that gate ran, and skips the five it never ran', () => {
        expect(statusesOf(passing)).toEqual(
          planStatuses({
            'type-check': 'pass',
            eslint: 'pass',
            prettier: 'pass',
            vitest: 'pass',
            seal: 'pass',
          }),
        );
        const printed = summarizeReviewLog(passing).lines.join('\n');
        expectStage(printed, 'tooling syntax', SKIPPED);
        expectStage(printed, 'vite build', SKIPPED);
        expectStage(printed, 'build-output check', SKIPPED);
        expectStage(printed, 'coverage floor', SKIPPED);
        expectStage(printed, 'scripts tests', SKIPPED);
        expect(noteOfStage(passing, 'vitest')).toBe(
          'Test Files 120 passed (120); Tests 6745 passed (6745)',
        );
        expect(summarizeReviewLog(passing).ok).toBe(true);
      });

      it('fails vitest for a failing test, not the scripts tests, and is not ok', () => {
        const parsed = parseReviewLog(failing);

        expect(statusesOf(failing).vitest).toBe('fail');
        expect(statusesOf(failing)['scripts-vitest']).toBe(SKIPPED);
        expect(detailOf(failing, 'vitest')[0]).toBe(
          'FAIL scripts/_lib/x.test.mjs > y',
        );
        expect(reviewOk(parsed)).toBe(false);
        expect(summarizeReviewLog(failing).ok).toBe(false);
      });

      it('fails vitest for a failing test with no failed totals line, as well', () => {
        const log = insertBefore(passing, ' Test Files', FAIL_LINE);

        expect(statusesOf(log).vitest).toBe('fail');
        expect(summarizeReviewLog(log).ok).toBe(false);
      });
    });

    describe('a guarded line', () => {
      const passing = preSplit(fixture('pass-guarded-plan.txt'), 'guarded');
      const failing = insertBefore(passing, ' Test Files', FAIL_LINE);

      it('cuts the brackets and the marker off the fixture it builds from', () => {
        expect(passing).toMatch(/^review-gate: plan guarded, /m);
        expect(passing).not.toContain('[scripts-vitest]');
        expect(passing).not.toContain('stage scripts-vitest');
      });

      it('passes vitest and the seal, and skips the eight stages that gate never ran', () => {
        expect(statusesOf(passing)).toEqual(
          planStatuses({ vitest: 'pass', seal: 'pass' }),
        );
        expect(summarizeReviewLog(passing).ok).toBe(true);
      });

      it('fails vitest for a failing test before the totals, and is not ok', () => {
        expect(statusesOf(failing).vitest).toBe('fail');
        expect(statusesOf(failing)['scripts-vitest']).toBe(SKIPPED);
        expect(detailOf(failing, 'vitest')[0]).toBe(
          'FAIL scripts/_lib/x.test.mjs > y',
        );
        expect(summarizeReviewLog(failing).ok).toBe(false);
      });
    });
  });

  describe('a tooling plan (made-up log)', () => {
    const log = fixture('pass-tooling-plan.txt');
    const RAN = {
      prettier: 'pass',
      'tooling-syntax': 'pass',
      seal: 'pass',
    };

    it('passes Prettier, the syntax check and the seal, and skips the seven stages the plan left out', () => {
      // Guard the fixture itself: a tooling plan, which has no Vitest stage.
      expect(log).toMatch(/^review-gate: plan tooling, /m);
      expect(log).not.toMatch(/^review-gate: stage scripts-vitest$/m);

      expect(statusesOf(log)).toEqual(planStatuses(RAN));
      expect(summarizeReviewLog(log).ok).toBe(true);
    });

    it('prints the seven skipped stages, the seal line last and no gate lock line', () => {
      const { lines } = summarizeReviewLog(log);
      const printed = lines.join('\n');

      expect(lines).toHaveLength(11);
      for (const label of [
        'type-check',
        'eslint',
        'vite build',
        'build-output check',
        'vitest',
        'coverage floor',
        'scripts tests',
      ]) {
        expectStage(printed, label, SKIPPED);
      }
      expect(lines[0]).toMatch(/^type-check\s+skipped/);
      expect(lines.at(-1)).toMatch(/^review-gate: sealed tree [0-9a-f]{40} /);
    });

    // The plan adds two stages a seal-only run has none of, so a seal that
    // fails after them must not read as if they were never run.
    it.each(['', 'npm : '])(
      'reads Prettier and the check as passed when "%sreview-gate seal failed" is all that fails',
      (prefix) => {
        const failure =
          'review-gate seal failed: files changed during the run: .claude/hooks/made-up-new.sh; run npm run review again';
        const failed = log.replace(
          /^review-gate: sealed .*$/m,
          `${prefix}${failure}`,
        );
        expect(failed).not.toBe(log);

        expect(statusesOf(failed)).toEqual(
          planStatuses({ ...RAN, seal: 'fail' }),
        );
        expect(detailOf(failed, 'seal')).toEqual([failure]);
        expect(summarizeReviewLog(failed).ok).toBe(false);
      },
    );
  });

  describe('a plan with nothing to check (real log)', () => {
    const log = fixture('pass-nothing-to-check.txt');

    it('skips the nine stages that did not run, passes the seal, and is ok', () => {
      // Guard the fixture itself: a docs-only plan, so no chain ran.
      expect(log).toMatch(/^review-gate: plan docs, /m);
      expect(log).toContain('review-gate: nothing to check for this plan');

      expect(statusesOf(log)).toEqual(planStatuses({ seal: 'pass' }));
      expect(summarizeReviewLog(log).ok).toBe(true);
    });

    it('prints nine skipped lines, the seal, and the seal line last', () => {
      const { lines } = summarizeReviewLog(log);

      expect(lines).toHaveLength(11);
      expect(lines.slice(0, 9).every((l) => l.endsWith(SKIPPED))).toBe(true);
      expect(lines[9]).toMatch(/^seal\s+pass$/);
      expect(lines[10]).toMatch(/^review-gate: sealed tree [0-9a-f]{40} /);
    });

    it('prints no gate lock line: the run took no lock', () => {
      expect(summarizeReviewLog(log).lines[0]).toMatch(/^type-check\s+skipped/);
    });

    it('reads the label `nothing`, which a run with no changed file prints, the same as `docs`', () => {
      const none = log.replace(
        /^review-gate: plan docs, .*$/m,
        'review-gate: plan nothing, 0 changed files since origin/main (merge-base 0123456ab); --full runs everything',
      );
      expect(none).not.toBe(log);

      expect(summarizeReviewLog(none)).toEqual(summarizeReviewLog(log));
    });

    describe('when the seal failed', () => {
      // A message the gate prints for a failed seal in this path: `run`
      // catches what `seal()` throws (scripts/_lib/review-gate.mjs,
      // assertPlanStillHolds) and prefixes it `review-gate run failed:`.
      const FAILURE =
        'review-gate run failed: files changed during the run: src/new.ts; run npm run review again';

      /** The nothing-to-check log with its sealed line replaced by `line`. */
      function sealFailedLog(line) {
        const lines = log.split('\n');
        const sealed = lines.findIndex((l) =>
          l.startsWith('review-gate: sealed'),
        );
        expect(sealed, 'no sealed line in the fixture').toBeGreaterThan(0);
        lines[sealed] = line;
        return lines.join('\n');
      }

      it('fails the seal with that line, keeps the other nine skipped, and is not ok', () => {
        const failed = sealFailedLog(FAILURE);

        expect(statusesOf(failed)).toEqual(planStatuses({ seal: 'fail' }));
        expect(detailOf(failed, 'seal')).toEqual([FAILURE]);
        expect(summarizeReviewLog(failed).ok).toBe(false);
      });

      it('prints the failure under the seal, and no gate lock line and no seal line', () => {
        const { lines } = summarizeReviewLog(sealFailedLog(FAILURE));

        expect(lines).toHaveLength(11);
        expect(lines.slice(0, 9).every((l) => l.endsWith(SKIPPED))).toBe(true);
        expect(lines[9]).toMatch(/^seal\s+fail$/);
        expect(lines[10]).toBe(`  ${FAILURE}`);
        expect(lines.join('\n')).not.toContain('gate lock');
      });

      it('reads the line behind the PowerShell "npm : " prefix the same', () => {
        const plain = sealFailedLog(FAILURE);
        const prefixed = sealFailedLog(`npm : ${FAILURE}`);

        expect(summarizeReviewLog(prefixed)).toEqual(summarizeReviewLog(plain));
        expect(summarizeReviewLog(prefixed).lines.join('\n')).not.toContain(
          'npm :',
        );
      });

      it('does not read the wait before the plan line as a log that ends while waiting', () => {
        // The first plan was a chain, the changes moved while the run waited,
        // and the second plan was nothing to check: the run sealed under the
        // lock it had waited for, and the seal failed.
        const waited = insertBefore(
          sealFailedLog(FAILURE),
          'review-gate: plan',
          'review-gate: waiting for the gate in F:/work/repo-b (pid 7312, running 0 min)',
        );
        const { lines } = summarizeReviewLog(waited);

        expect(lines[0]).toBe(
          'gate lock           pass  waited for the gate in F:/work/repo-b (pid 7312, running 0 min)',
        );
        expect(lines.join('\n')).not.toContain('ends while waiting');
        expect(statusesOf(waited)).toEqual(planStatuses({ seal: 'fail' }));
      });
    });
  });

  describe('a scripts plan whose ESLint step failed (real log)', () => {
    const log = fixture('fail-scripts-plan-eslint.txt');

    it('fails ESLint, passes type-check, and leaves what the plan would still have run not reached', () => {
      expect(log).toMatch(/^review-gate: plan scripts \[scripts-vitest\], /m);

      expect(statusesOf(log, { root: PROBE_ROOT })).toEqual(
        planStatuses({
          'type-check': 'pass',
          eslint: 'fail',
          prettier: 'not reached',
          'scripts-vitest': 'not reached',
          seal: 'not reached',
        }),
      );
      expect(summarizeReviewLog(log, { root: PROBE_ROOT }).ok).toBe(false);
    });

    it('shows the lines ESLint printed, and skips vite build rather than calling it not reached', () => {
      const printed = summarizeReviewLog(log, { root: PROBE_ROOT }).lines;

      expect(detailOf(log, 'eslint', { root: PROBE_ROOT })).toEqual(
        ESLINT_DETAILS,
      );
      for (const detail of ESLINT_DETAILS)
        expect(printed).toContain(`  ${detail}`);
      expectStage(printed.join('\n'), 'vite build', SKIPPED);
      expectStage(printed.join('\n'), 'prettier', 'not reached');
    });
  });

  describe('a plan line that is not the gate talking', () => {
    it('reads a log with no plan line as a full plan: every stage, nothing skipped', () => {
      // pass.txt predates the plan line.
      expect(fixture('pass.txt')).not.toContain('review-gate: plan');
      expect(statusesOf(fixture('pass.txt'))).toEqual(
        expectedStatuses(10, false),
      );
    });

    it.each([
      ['a count', FULL_PLAN_LINE],
      ['a reason', 'review-gate: plan full, --full; --full runs everything'],
    ])('skips nothing for a full plan line (%s)', (_what, line) => {
      const log = insertBefore(
        fixture('pass.txt'),
        '> 0dte-strike-calculator@1.0.0 type-check',
        line,
      );

      expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
      expect(summarizeReviewLog(log)).toEqual(
        summarizeReviewLog(fixture('pass.txt')),
      );
    });

    it('ignores a plan line a test prints inside the chain', () => {
      const log = insertBefore(fixture('pass.txt'), ' RUN', DOCS_PLAN_LINE);

      expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
      expect(summarizeReviewLog(log).ok).toBe(true);
    });

    it('takes the first plan line it sees', () => {
      const log = insertBefore(
        fixture('pass-scripts-plan.txt'),
        'review-gate: plan scripts',
        FULL_PLAN_LINE,
      );

      expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
    });
  });

  describe('a failure of `run` after the plan line, for a plan that has a chain', () => {
    it('stays the gate lock failing, with the stages the plan left out skipped and the rest not reached', () => {
      const message = 'review-gate run failed: review:steps has no eslint step';
      const log = `${cutAfter(fixture('pass-scripts-plan.txt'), 'review-gate: plan scripts')}${message}\n`;
      const summary = summarizeReviewLog(log);

      expect(summary.ok).toBe(false);
      expect(summary.lines.slice(0, 2)).toEqual([
        'gate lock           fail',
        `  ${message}`,
      ]);
      expect(statusesOf(log)).toEqual(
        planStatuses(
          {
            'tooling-syntax': SKIPPED,
            'build-output': SKIPPED,
            vite: SKIPPED,
            vitest: SKIPPED,
            'coverage-floor': SKIPPED,
          },
          'not reached',
        ),
      );
    });
  });

  describe('a log that ends right after the plan line', () => {
    // The run is in the first stage its plan has, which is not always
    // type-check: a guarded plan starts at its first Vitest stage, a plan with
    // nothing to check at the seal.
    it.each([
      [
        'a guarded plan of scripts tests',
        'pass-guarded-plan.txt',
        'scripts-vitest',
        { 'scripts-vitest': 'fail', seal: 'not reached' },
      ],
      [
        'a plan with both Vitest stages',
        'pass-two-vitest.txt',
        'type-check',
        {
          'type-check': 'fail',
          eslint: 'not reached',
          prettier: 'not reached',
          vitest: 'not reached',
          'scripts-vitest': 'not reached',
          seal: 'not reached',
        },
      ],
      [
        'a plan with nothing to check',
        'pass-nothing-to-check.txt',
        'seal',
        { seal: 'fail' },
      ],
      [
        'a scripts plan',
        'pass-scripts-plan.txt',
        'type-check',
        {
          'type-check': 'fail',
          eslint: 'not reached',
          prettier: 'not reached',
          'scripts-vitest': 'not reached',
          seal: 'not reached',
        },
      ],
    ])('fails the first stage of %s', (_what, name, first, named) => {
      const cut = cutAfter(fixture(name), 'review-gate: plan');

      expect(statusesOf(cut)).toEqual(planStatuses(named));
      expect(detailOf(cut, first)).toEqual([
        'no result: the log ends in this stage',
      ]);
      expect(summarizeReviewLog(cut).ok).toBe(false);
    });

    it('fails type-check for a log that ends after the `review` banner, before any plan line', () => {
      // No plan line yet reads as a full plan, which starts at type-check.
      const cut = cutAfter(
        fixture('pass.txt'),
        '> 0dte-strike-calculator@1.0.0 review',
      );

      expect(cut).not.toContain('review-gate: plan');
      expect(statusesOf(cut)).toEqual(expectedStatuses(0, true));
      expect(detailOf(cut, 'type-check')).toEqual([
        'no result: the log ends in this stage',
      ]);
    });

    it('recognises a log that holds nothing but the plan line', () => {
      const log = `${DOCS_PLAN_LINE}\n`;
      const summary = summarizeReviewLog(log);

      expect(summary.recognised).toBe(true);
      expect(summary.ok).toBe(false);
      expect(statusesOf(log)).toEqual(planStatuses({ seal: 'fail' }));
    });

    it('still reads the stage after the wait as the one the log ends in', () => {
      const cut = insertBefore(
        cutAfter(fixture('pass-guarded-plan.txt'), 'review-gate: plan'),
        'review-gate: plan',
        'review-gate: waiting for the gate in F:/work/repo-b (pid 7312, running 0 min)',
      );

      expect(statusesOf(cut)).toEqual(
        planStatuses({ 'scripts-vitest': 'fail', seal: 'not reached' }),
      );
      expect(summarizeReviewLog(cut).lines[0]).toMatch(
        /^gate lock\s+pass\s+waited for the gate/,
      );
    });
  });

  describe('a run that fails before it prints anything of its first stage', () => {
    // The hold-cap line and a failed `clear` used to be charged to type-check,
    // which a guarded plan skips, so the line a reader needs was dropped.
    it('charges a hold-cap kill to the first stage the plan runs, and shows the line there', () => {
      const log = `${cutAfter(fixture('pass-guarded-plan.txt'), 'review-gate: plan guarded')}${HOLD_CAP_LINE}\n`;

      expect(statusesOf(log)).toEqual(
        planStatuses({ 'scripts-vitest': 'fail', seal: 'not reached' }),
      );
      expect(detailOf(log, 'scripts-vitest')).toEqual([HOLD_CAP_LINE]);
      expect(summarizeReviewLog(log).ok).toBe(false);
    });

    it('charges it to type-check for a scripts plan, as before', () => {
      const log = `${cutAfter(fixture('pass-scripts-plan.txt'), 'review-gate: plan scripts')}${HOLD_CAP_LINE}\n`;

      expect(statusesOf(log)['type-check']).toBe('fail');
      expect(detailOf(log, 'type-check')).toEqual([HOLD_CAP_LINE]);
    });

    it('charges a failed `review-gate clear` to the first stage the plan runs', () => {
      const message =
        'review-gate clear failed: EPERM: operation not permitted, unlink F:\\dev\\x\\.git\\review-marker';
      const log = `${cutAfter(fixture('pass-guarded-plan.txt'), 'review-gate: plan guarded')}${message}\n`;

      expect(statusesOf(log)).toEqual(
        planStatuses({ 'scripts-vitest': 'fail', seal: 'not reached' }),
      );
      expect(detailOf(log, 'scripts-vitest')).toEqual([message]);
      expect(summarizeReviewLog(log).lines.join('\n')).not.toContain(
        'no result',
      );
    });
  });

  describe('reviewOk', () => {
    const parsed = parseReviewLog(fixture('pass-scripts-plan.txt'));

    /** `parsed` with the status of one stage replaced. */
    const withStatus = (id, status) => ({
      ...parsed,
      stages: parsed.stages.map((stage) =>
        stage.id === id ? { ...stage, status } : stage,
      ),
    });

    it('is true for a parsed log whose stages passed or were skipped', () => {
      expect(reviewOk(parsed)).toBe(true);
    });

    it.each([
      'skipped (not in this plan)',
      'skipped (no changed coverage files)',
    ])('counts the status "%s" as ok', (status) => {
      expect(reviewOk(withStatus('coverage-floor', status))).toBe(true);
    });

    it.each(['not reached', 'fail'])('does not count "%s" as ok', (status) => {
      expect(reviewOk(withStatus('coverage-floor', status))).toBe(false);
    });
  });

  describe('a seal failure that lists many paths', () => {
    // review-gate.mjs assertPlanStillHolds lists every path that joined the
    // plan and then says what to do, so the end of the message is the part a
    // reader acts on.
    const ENDING = 'run npm run review again';
    const MESSAGE = `files changed during the run: ${Array.from(
      { length: 40 },
      (_, i) => `scripts/_lib/generated-${i}.mjs`,
    ).join(', ')}; ${ENDING}`;

    /** `name`'s log with its `review-gate: sealed ...` line replaced. */
    function withSealLine(name, line) {
      const lines = fixture(name).split('\n');
      const sealed = lines.findIndex((l) =>
        l.startsWith('review-gate: sealed'),
      );
      expect(sealed, 'no sealed line in the fixture').toBeGreaterThan(0);
      lines[sealed] = line;
      return lines.join('\n');
    }

    it.each([
      [
        'inside the chain',
        withSealLine('pass.txt', `review-gate seal failed: ${MESSAGE}`),
        'review-gate seal failed: files changed during the run: ',
      ],
      [
        'for a plan with nothing to check',
        withSealLine(
          'pass-nothing-to-check.txt',
          `review-gate run failed: ${MESSAGE}`,
        ),
        'review-gate run failed: files changed during the run: ',
      ],
    ])(
      'cuts the middle of the list and keeps both ends (%s)',
      (_where, log, start) => {
        const [detail] = detailOf(log, 'seal');

        expect(MESSAGE.length).toBeGreaterThan(400);
        expect(detail.length).toBeLessThanOrEqual(200);
        expect(detail.startsWith(start)).toBe(true);
        expect(detail).toContain('...');
        expect(detail.endsWith(ENDING)).toBe(true);
        expect(summarizeReviewLog(log).lines).toContain(`  ${detail}`);
      },
    );
  });
});

describe('an app plan (two logs carry the counts of real gates, the rest are hand-made; one gate-select run per Vitest config)', () => {
  // Zones only move forward, so the count line `gate-select` prints at the top
  // of its run opens the `vitest` zone, and the second one, after the scripts
  // marker, stays in the scripts zone. Each is the note of its zone's stage.
  const COUNT_APP =
    'gate-select: 13 of 914 test files selected (11 by import graph, 2 by rule); coverage on 1 changed files';
  const COUNT_SCRIPTS =
    'gate-select: 24 of 168 test files selected (15 by import graph, 9 by rule); no coverage';
  const APP_TOTALS = 'Test Files 13 passed (13); Tests 1356 passed (1356)';
  const SCRIPTS_TOTALS = 'Test Files 24 passed (24); Tests 2462 passed (2462)';
  const UNREACHED =
    'no test reaches src/utils/new-helper.ts; the full gate would fail it at 0%';
  const RULE_UNMATCHED =
    'gate-select: rule test api/__tests__/removed-by-mistake.test.ts matches no test file';
  const MARKER = 'review-gate: stage scripts-vitest';
  const RULE_OF_SCRIPTS =
    'gate-select: rule test scripts/_lib/removed-by-mistake.test.mjs matches no test file';
  const ALL_PASS = expectedStatuses(10, false);
  const SKIPPED_FLOOR = 'skipped (no changed coverage files)';

  const pass = fixture('pass-app-plan.txt');
  const skipped = fixture('pass-app-plan-floor-skipped.txt');
  const skippedAfterTests = fixture(
    'pass-app-plan-floor-skipped-tests-ran.txt',
  );
  const unreached = fixture('fail-app-plan-unreached.txt');
  const unreachedFirst = fixture('fail-app-plan-unreached-stderr-first.txt');
  const ruleUnmatched = fixture('fail-app-plan-rule-unmatched.txt');
  const scriptsFails = fixture('fail-app-plan-scripts-test.txt');

  /** `log` with its first line that starts `start` replaced by `lines`. */
  function replaceLine(log, start, ...lines) {
    const all = log.split('\n');
    const at = all.findIndex((l) => l.startsWith(start));
    expect(at, `no line starts with ${start}`).toBeGreaterThanOrEqual(0);
    all.splice(at, 1, ...lines);
    return all.join('\n');
  }

  /** `log` with `npm : ` in front of its first line that starts `start`. */
  function prefixed(log, start) {
    const all = log.split('\n');
    const at = all.findIndex((l) => l.startsWith(start));
    expect(at, `no line starts with ${start}`).toBeGreaterThanOrEqual(0);
    all[at] = `npm : ${all[at]}`;
    return all.join('\n');
  }

  /** pass-app-plan.txt cut after the app run's coverage summary, as a run stopped there ends. */
  const afterCoverageSummary = `${cutAfter(pass, 'Lines        :')}${'='.repeat(80)}\n`;

  describe('pass-app-plan.txt', () => {
    it('is an app plan with a count line for each Vitest config', () => {
      expect(pass).toMatch(
        /^review-gate: plan app \[vitest\+scripts-vitest\], 2 changed files since origin\/main /m,
      );
      expect(pass).toContain(`\n${COUNT_APP}\n`);
      expect(pass).toContain(`\n${MARKER}\n${COUNT_SCRIPTS}\n`);
    });

    it('passes all ten stages, skips none, and is ok', () => {
      expect(statusesOf(pass)).toEqual(ALL_PASS);
      expect(summarizeReviewLog(pass).ok).toBe(true);
    });

    it("gives each Vitest stage its own count line as the start of its note, then that run's totals", () => {
      expect(noteOfStage(pass, 'vitest')).toBe(`${COUNT_APP}; ${APP_TOTALS}`);
      expect(noteOfStage(pass, 'scripts-vitest')).toBe(
        `${COUNT_SCRIPTS}; ${SCRIPTS_TOTALS}`,
      );
    });

    it('keeps the second count line out of the app note: it stays in the scripts zone', () => {
      expect(noteOfStage(pass, 'vitest')).not.toContain(COUNT_SCRIPTS);
      expect(noteOfStage(pass, 'scripts-vitest')).not.toContain(COUNT_APP);
    });

    it('keeps the first count line as the stage note when a second one lands in the same zone', () => {
      // No marker, so the scripts run's count line has no zone of its own: the
      // stage keeps the line its zone opened on.
      const log = pass.replace(`${MARKER}\n`, '');
      expect(log).not.toBe(pass);

      const note = noteOfStage(log, 'vitest');
      expect(note.startsWith(`${COUNT_APP}; `)).toBe(true);
      expect(note).not.toContain(COUNT_SCRIPTS);
    });

    it('prints the note on the line of its stage', () => {
      const { lines } = summarizeReviewLog(pass);
      const vitest = lines.find((l) => l.startsWith('vitest'));
      const scripts = lines.find((l) => l.startsWith('scripts tests'));

      expect(vitest).toMatch(/^vitest\s+pass {2}gate-select: 13 of 914 test/);
      expect(vitest).toMatch(/Tests 1356 passed \(1356\)$/);
      expect(scripts).toMatch(
        /^scripts tests\s+pass {2}gate-select: 24 of 168/,
      );
      expect(scripts).toMatch(/Tests 2462 passed \(2462\)$/);
      expect(lines).toHaveLength(11);
      expect(lines.at(-1)).toMatch(/^review-gate: sealed tree [0-9a-f]{40} /);
    });

    it('leaves the stages that are not Vitest runs without a note', () => {
      const notes = parseReviewLog(pass)
        .stages.filter((s) => !VITEST_STAGES.includes(s.id))
        .map((s) => s.note);
      expect(notes.every((note) => note === '')).toBe(true);
    });

    it('reads the same plan line with other areas in the label', () => {
      const log = pass.replace(
        'review-gate: plan app [',
        'review-gate: plan app+docs [',
      );
      expect(log).not.toBe(pass);
      expect(statusesOf(log)).toEqual(ALL_PASS);
      expect(summarizeReviewLog(log).ok).toBe(true);
    });

    it('ends in the first stage for a log that stops right after the plan line, with nothing skipped', () => {
      const cut = cutAfter(pass, 'review-gate: plan app');

      expect(statusesOf(cut)).toEqual(expectedStatuses(0, true));
      expect(Object.values(statusesOf(cut))).not.toContain(SKIPPED);
    });

    it('fails vitest, with the FAIL name first, for a failed test of the selected app run', () => {
      const failed = insertBefore(
        pass,
        ' Test Files',
        ' FAIL  api/__tests__/max-pain.test.ts > a failing test',
      );

      expect(statusesOf(failed).vitest).toBe('fail');
      expect(detailOf(failed, 'vitest')[0]).toBe(
        'FAIL api/__tests__/max-pain.test.ts > a failing test',
      );
      expect(noteOfStage(failed, 'scripts-vitest')).toBe(
        `${COUNT_SCRIPTS}; ${SCRIPTS_TOTALS}`,
      );
    });

    it('takes the run-all line and the floor line of the full run in stride', () => {
      // `gate-select` runs every test when more than half are selected, and
      // the floor line is then the whole report's, as check-coverage-floor
      // prints it.
      const log = replaceLine(
        insertBefore(
          pass,
          ' RUN',
          'gate-select: more than half the test files are selected, so all of them run',
        ),
        'coverage floor: OK (1 changed files)',
        'coverage floor: OK, 826 files checked (floors: branches 50%, functions 50%, lines 60%); lowest: branches 50.0% api/_lib/db-flow-alerts.ts',
      );

      expect(statusesOf(log)).toEqual(ALL_PASS);
      expect(noteOfStage(log, 'vitest')).toBe(`${COUNT_APP}; ${APP_TOTALS}`);
      expect(summarizeReviewLog(log).ok).toBe(true);
    });

    it('gives an app+scripts plan, whose scripts run has no count line, the totals alone as the scripts note', () => {
      const log = pass
        .replace('review-gate: plan app [', 'review-gate: plan app+scripts [')
        .replace(`${COUNT_SCRIPTS}\n`, '');
      expect(log).not.toContain(COUNT_SCRIPTS);

      expect(statusesOf(log)).toEqual(ALL_PASS);
      expect(noteOfStage(log, 'vitest')).toBe(`${COUNT_APP}; ${APP_TOTALS}`);
      expect(noteOfStage(log, 'scripts-vitest')).toBe(SCRIPTS_TOTALS);
    });
  });

  describe('pass-app-plan-floor-skipped.txt: nothing selected, so no RUN banner and no totals', () => {
    it('is a log with a count line of 0 for each config and no Vitest banner at all', () => {
      expect(skipped).toContain('gate-select: 0 of 914 test files selected');
      expect(skipped).toContain('gate-select: 0 of 164 test files selected');
      expect(skipped).not.toContain(' RUN  v');
      expect(skipped).not.toMatch(/Test Files/);
    });

    it('passes both Vitest stages, skips the floor, and is ok', () => {
      expect(statusesOf(skipped)).toEqual({
        ...ALL_PASS,
        'coverage-floor': SKIPPED_FLOOR,
      });
      expect(summarizeReviewLog(skipped).ok).toBe(true);
    });

    it('gives each Vitest stage its count line as the note', () => {
      expect(noteOfStage(skipped, 'vitest')).toBe(
        'gate-select: 0 of 914 test files selected (0 by import graph, 0 by rule); coverage on 0 changed files',
      );
      expect(noteOfStage(skipped, 'scripts-vitest')).toBe(
        'gate-select: 0 of 164 test files selected (0 by import graph, 0 by rule); no coverage',
      );
    });

    it('prints the floor with the reason it was skipped', () => {
      const printed = summarizeReviewLog(skipped).lines.join('\n');

      expectStage(printed, 'coverage floor', SKIPPED_FLOOR);
      expectStage(printed, 'seal', 'pass');
    });

    it('does not take the stage the log ends in, with no result line of its own, for a pass', () => {
      // The count line is all a stage with nothing selected prints, so a log
      // that ends right after it has no result: a killed run is not a pass.
      const cut = cutAfter(skipped, 'gate-select: 0 of 164');

      expect(statusesOf(cut)).toMatchObject({
        vitest: 'pass',
        'coverage-floor': SKIPPED_FLOOR,
        'scripts-vitest': 'fail',
        seal: 'not reached',
      });
      expect(detailOf(cut, 'scripts-vitest')).toEqual([
        'no result: the log ends in this stage',
      ]);
      expect(summarizeReviewLog(cut).ok).toBe(false);
    });

    it('does not take the app stage the log ends in, right after its count line, for a pass either', () => {
      const cut = cutAfter(skipped, 'gate-select: 0 of 914');

      expect(statusesOf(cut)).toMatchObject({
        vitest: 'fail',
        'coverage-floor': 'not reached',
      });
      expect(detailOf(cut, 'vitest')).toEqual([
        'no result: the log ends in this stage',
      ]);
    });

    it('reads a floor skipped after a real app run as a skipped floor beside a passing vitest', () => {
      // A selected run whose changed files need no coverage (a test file, a
      // types-only module) runs tests and then prints the skip line.
      const log = replaceLine(
        pass,
        'coverage floor: OK (1 changed files)',
        'coverage floor: skipped (no changed coverage-included files)',
      );

      expect(statusesOf(log)).toEqual({
        ...ALL_PASS,
        'coverage-floor': SKIPPED_FLOOR,
      });
      expect(noteOfStage(log, 'vitest')).toBe(`${COUNT_APP}; ${APP_TOTALS}`);
      expect(summarizeReviewLog(log).ok).toBe(true);
    });
  });

  describe('pass-app-plan-floor-skipped-tests-ran.txt: tests were selected and ran, and the coverage set was empty', () => {
    // The real gate of a change to src/App.tsx, which no coverage run counts:
    // nine test files ran, no coverage table was printed, and the floor was
    // skipped with the line it prints for an empty set.
    const COUNT_EMPTY_SET =
      'gate-select: 9 of 914 test files selected (1 by import graph, 8 by rule); coverage on 0 changed files';
    const COUNT_SCRIPTS_RUN =
      'gate-select: 5 of 168 test files selected (0 by import graph, 5 by rule); no coverage';
    const FLOOR_LINE =
      'coverage floor: skipped (no changed coverage-included files)';

    it('is a log with a Vitest banner and totals for each config, and no coverage report', () => {
      expect(skippedAfterTests).toMatch(
        /^review-gate: plan app \[vitest\+scripts-vitest\], 1 changed files since origin\/main /m,
      );
      expect(skippedAfterTests).toContain(`\n${COUNT_EMPTY_SET}\n`);
      expect(skippedAfterTests).toContain(' RUN  v');
      expect(skippedAfterTests).toContain(
        ' Test Files  9 passed (9)\n      Tests  374 passed (374)\n',
      );
      expect(skippedAfterTests).toContain(
        ' Test Files  5 passed (5)\n      Tests  265 passed (265)\n',
      );
      expect(skippedAfterTests).not.toContain('% Coverage report');
      expect(skippedAfterTests).not.toContain('Coverage summary');
    });

    it('prints the floor line of an empty coverage set between the app run and the scripts marker', () => {
      expect(skippedAfterTests).toContain(
        `\n${FLOOR_LINE}\n${MARKER}\n${COUNT_SCRIPTS_RUN}\n`,
      );
    });

    it('is recognised, passes both Vitest stages, skips the floor, and is ok', () => {
      const summary = summarizeReviewLog(skippedAfterTests);

      expect(summary.recognised).toBe(true);
      expect(summary.ok).toBe(true);
      expect(statusesOf(skippedAfterTests)).toEqual({
        ...ALL_PASS,
        'coverage-floor': SKIPPED_FLOOR,
      });
    });

    it("gives each Vitest stage its count line, then the totals of the run that happened (unlike the nothing-selected log's count line alone)", () => {
      expect(noteOfStage(skippedAfterTests, 'vitest')).toBe(
        `${COUNT_EMPTY_SET}; Test Files 9 passed (9); Tests 374 passed (374)`,
      );
      expect(noteOfStage(skippedAfterTests, 'scripts-vitest')).toBe(
        `${COUNT_SCRIPTS_RUN}; Test Files 5 passed (5); Tests 265 passed (265)`,
      );
    });

    it('prints the vitest line with its totals, the floor as skipped, and the scripts tests with theirs', () => {
      const { lines } = summarizeReviewLog(skippedAfterTests);
      const vitest = lines.find((l) => l.startsWith('vitest'));
      const scripts = lines.find((l) => l.startsWith('scripts tests'));

      expect(vitest).toMatch(/^vitest\s+pass {2}gate-select: 9 of 914 test/);
      expect(vitest).toMatch(/Tests 374 passed \(374\)$/);
      expectStage(lines.join('\n'), 'coverage floor', SKIPPED_FLOOR);
      expect(scripts).toMatch(/^scripts tests\s+pass {2}gate-select: 5 of 168/);
      expect(scripts).toMatch(/Tests 265 passed \(265\)$/);
      expect(lines).toHaveLength(11);
    });

    it('still fails vitest for a failed test of the app run, though the floor is skipped after it', () => {
      const failed = insertBefore(
        skippedAfterTests,
        ' Test Files',
        ' FAIL  src/__tests__/App.test.tsx > a failing test',
      );

      expect(statusesOf(failed).vitest).toBe('fail');
      expect(detailOf(failed, 'vitest')[0]).toBe(
        'FAIL src/__tests__/App.test.tsx > a failing test',
      );
      expect(summarizeReviewLog(failed).ok).toBe(false);
    });
  });

  describe('fail-app-plan-unreached.txt: no test reaches a changed file, so no Vitest banner', () => {
    it('fails vitest with the line as its detail, and reaches nothing after it', () => {
      expect(statusesOf(unreached)).toEqual(expectedStatuses(6, true));
      expect(detailOf(unreached, 'vitest')).toEqual([UNREACHED]);
      expect(summarizeReviewLog(unreached).ok).toBe(false);
    });

    it('prints the line under the vitest stage, and the floor, scripts tests and seal as not reached', () => {
      const { lines } = summarizeReviewLog(unreached);
      const at = lines.findIndex((l) => /^vitest\s+fail/.test(l));

      expect(lines[at + 1]).toBe(`  ${UNREACHED}`);
      expectStage(lines.join('\n'), 'coverage floor', 'not reached');
      expectStage(lines.join('\n'), 'scripts tests', 'not reached');
      expectStage(lines.join('\n'), 'seal', 'not reached');
    });

    it('lists every unreached file, capped like any other detail', () => {
      const files = Array.from(
        { length: 7 },
        (_, i) => `src/utils/new-${i}.ts`,
      );
      const log = `${unreached.trimEnd()}\n${files
        .slice(1)
        .map((f) => `no test reaches ${f}; the full gate would fail it at 0%`)
        .join('\n')}\n`;

      const details = detailOf(log, 'vitest');
      expect(details).toHaveLength(6);
      expect(details[0]).toBe(UNREACHED);
      expect(details[1]).toBe(
        'no test reaches src/utils/new-1.ts; the full gate would fail it at 0%',
      );
      expect(details[5]).toBe('... and 2 more');
    });

    it('reads the line behind the PowerShell npm : prefix the same, and prints it without', () => {
      const log = prefixed(unreached, 'no test reaches');

      expect(log).toContain(`npm : ${UNREACHED}`);
      expect(statusesOf(log)).toEqual(statusesOf(unreached));
      expect(detailOf(log, 'vitest')).toEqual([UNREACHED]);
      expect(summarizeReviewLog(log).lines.join('\n')).not.toContain('npm :');
    });

    // gate-select prints the count line to stdout and the unreached line to
    // stderr, and a log that merges the two streams can put the stderr line
    // first (fail-app-plan-unreached-stderr-first.txt is the same log with the
    // two lines swapped). The unreached line then opens the vitest zone itself.
    describe('with the unreached line ahead of the count line', () => {
      it('is the same log as fail-app-plan-unreached.txt with the two lines swapped', () => {
        const lines = unreached.split('\n');
        const swapped = [...lines];
        const count = lines.findIndex((l) => l.startsWith('gate-select: 0 of'));
        swapped[count] = lines[count + 1];
        swapped[count + 1] = lines[count];
        expect(unreachedFirst).toBe(swapped.join('\n'));
        expect(unreachedFirst.indexOf(UNREACHED)).toBeLessThan(
          unreachedFirst.indexOf('gate-select: 0 of'),
        );
      });

      it('fails vitest with the unreached line as its detail, not "no result"', () => {
        expect(statusesOf(unreachedFirst)).toEqual(expectedStatuses(6, true));
        expect(detailOf(unreachedFirst, 'vitest')).toEqual([UNREACHED]);
        expect(summarizeReviewLog(unreachedFirst).ok).toBe(false);
      });

      it('summarizes to the same lines as the log with the count line first', () => {
        expect(summarizeReviewLog(unreachedFirst).lines).toEqual(
          summarizeReviewLog(unreached).lines,
        );
      });

      it('reads the line behind the PowerShell npm : prefix the same', () => {
        const log = prefixed(unreachedFirst, 'no test reaches');

        expect(log).toContain(`npm : ${UNREACHED}`);
        expect(statusesOf(log)).toEqual(statusesOf(unreachedFirst));
        expect(detailOf(log, 'vitest')).toEqual([UNREACHED]);
      });
    });

    it('reads a file no test loaded after a run that did pass as a failure of the floor, not of vitest', () => {
      // checkChangedFiles prints this line once Vitest has: the tests passed.
      const log = `${afterCoverageSummary}${UNREACHED}\n`;

      expect(statusesOf(log)).toEqual({
        ...expectedStatuses(7, false),
        'coverage-floor': 'fail',
      });
      expect(detailOf(log, 'coverage-floor')).toEqual([UNREACHED]);
      expect(detailOf(log, 'vitest')).toEqual([]);
      expect(noteOfStage(log, 'vitest')).toBe(`${COUNT_APP}; ${APP_TOTALS}`);
    });
  });

  describe('fail-app-plan-rule-unmatched.txt: a rule test names no test file, so no count line', () => {
    it('opens the vitest zone with the rule line, fails vitest with it, and reaches nothing after it', () => {
      expect(ruleUnmatched).not.toContain('gate-select: 0 of');
      expect(statusesOf(ruleUnmatched)).toEqual(expectedStatuses(6, true));
      expect(detailOf(ruleUnmatched, 'vitest')).toEqual([RULE_UNMATCHED]);
      expect(summarizeReviewLog(ruleUnmatched).ok).toBe(false);
    });

    it('reads the line behind the PowerShell npm : prefix the same, and prints it without', () => {
      const log = prefixed(ruleUnmatched, 'gate-select: rule test');

      expect(log).toContain(`npm : ${RULE_UNMATCHED}`);
      expect(statusesOf(log)).toEqual(statusesOf(ruleUnmatched));
      expect(detailOf(log, 'vitest')).toEqual([RULE_UNMATCHED]);
      expect(summarizeReviewLog(log).lines.join('\n')).not.toContain('npm :');
    });

    it('fails the scripts tests, not vitest, for the line of the scripts stage', () => {
      const log = `${cutAfter(pass, MARKER)}${RULE_OF_SCRIPTS}\n`;

      expect(statusesOf(log)).toEqual(expectedStatuses(8, true));
      expect(detailOf(log, 'scripts-vitest')).toEqual([RULE_OF_SCRIPTS]);
      expect(detailOf(log, 'vitest')).toEqual([]);
      expect(noteOfStage(log, 'vitest')).toBe(`${COUNT_APP}; ${APP_TOTALS}`);
    });
  });

  // The other `gate-select:` lines scripts/gate-select.mjs prints, each on
  // stderr, and each ending the run: no plan on record, a stage it does not
  // know, and the message of anything it threw. The count line and the run-all
  // notice, which are the stage's output and not a failure, are the other
  // two `gate-select:` strings of scripts/_lib/gate-select.mjs.
  describe("gate-select's own failure lines: no plan on record, an unknown stage, an error it threw", () => {
    const RUN_ALL =
      'gate-select: more than half the test files are selected, so all of them run';
    const THREW =
      "gate-select: Cannot read properties of undefined (reading 'paths')";
    const FAILURES = [
      [
        'no plan on record',
        'gate-select: no plan on record for this run; run npm run review',
      ],
      [
        'an unknown stage',
        'gate-select: unknown stage vitest-two; expected vitest or scripts-vitest',
      ],
      ['an error it threw', THREW],
    ];

    /** The log of an app run that ends on `line`, where the app stage's count line would be. */
    const endsInAppStage = (line) =>
      `${cutAfter(pass, 'build output:')}${line}\n`;
    /** The log of an app run that passed, and ends on `line` in the scripts stage. */
    const endsInScriptsStage = (line) => `${cutAfter(pass, MARKER)}${line}\n`;

    it.each(FAILURES)(
      'fails vitest with the line as its detail for %s, and reaches nothing after it',
      (_what, line) => {
        const log = endsInAppStage(line);

        expect(statusesOf(log)).toEqual(expectedStatuses(6, true));
        expect(detailOf(log, 'vitest')).toEqual([line]);
        expect(summarizeReviewLog(log).ok).toBe(false);
      },
    );

    it.each(FAILURES)(
      'fails scripts-vitest, not vitest, with the line as its detail for %s',
      (_what, line) => {
        const log = endsInScriptsStage(line);

        expect(statusesOf(log)).toEqual(expectedStatuses(8, true));
        expect(detailOf(log, 'scripts-vitest')).toEqual([line]);
        expect(detailOf(log, 'vitest')).toEqual([]);
        expect(noteOfStage(log, 'vitest')).toBe(`${COUNT_APP}; ${APP_TOTALS}`);
      },
    );

    it.each(FAILURES)(
      'prints the line for %s under its stage',
      (_what, line) => {
        const { lines } = summarizeReviewLog(endsInAppStage(line));
        const at = lines.findIndex((l) => /^vitest\s+fail/.test(l));

        expect(lines[at + 1]).toBe(`  ${line}`);
      },
    );

    it.each(FAILURES)(
      'reads the line behind the PowerShell npm : prefix the same, and prints it without, for %s',
      (_what, line) => {
        const log = endsInAppStage(`npm : ${line}`);

        expect(statusesOf(log)).toEqual(expectedStatuses(6, true));
        expect(detailOf(log, 'vitest')).toEqual([line]);
        expect(summarizeReviewLog(log).lines.join('\n')).not.toContain('npm :');
      },
    );

    it('fails vitest with the message of an error thrown after the count line, with no totals', () => {
      const log = `${cutAfter(pass, COUNT_APP)}${THREW}\n`;

      expect(statusesOf(log)).toEqual(expectedStatuses(6, true));
      expect(detailOf(log, 'vitest')).toEqual([THREW]);
    });

    it('takes the run-all notice and the count line of either stage for output, not a failure', () => {
      const log = replaceLine(
        replaceLine(pass, 'gate-select: 13 of', COUNT_APP, RUN_ALL),
        'gate-select: 24 of',
        COUNT_SCRIPTS,
        RUN_ALL,
      );

      expect(log.split('\n').filter((l) => l === RUN_ALL)).toHaveLength(2);
      expect(statusesOf(log)).toEqual(ALL_PASS);
      expect(detailOf(log, 'vitest')).toEqual([]);
      expect(detailOf(log, 'scripts-vitest')).toEqual([]);
      expect(summarizeReviewLog(log).ok).toBe(true);
    });
  });

  describe('fail-app-plan-scripts-test.txt: a scripts test failed after the selected app run passed', () => {
    it('passes vitest and the floor, fails the scripts tests with the FAIL line, and never seals', () => {
      expect(statusesOf(scriptsFails)).toEqual(expectedStatuses(8, true));
      expect(detailOf(scriptsFails, 'scripts-vitest')).toEqual([
        'FAIL scripts/_lib/gate-plan.test.mjs > chainFor > runs only the guarded tests for a guarded plan',
        'Test Files 1 failed | 1 passed (2)',
        'Tests 1 failed | 99 passed (100)',
      ]);
      expect(noteOfStage(scriptsFails, 'vitest')).toBe(
        `${COUNT_APP}; ${APP_TOTALS}`,
      );
      expect(summarizeReviewLog(scriptsFails).ok).toBe(false);
    });

    it('keeps the failure out of the app stage, though the count line of the scripts run came after the floor', () => {
      expect(detailOf(scriptsFails, 'vitest')).toEqual([]);
      expect(detailOf(scriptsFails, 'coverage-floor')).toEqual([]);
    });
  });

  describe('the floor lines of a selected run', () => {
    const VIOLATIONS = [
      'api/_lib/max-pain.ts: branches 25.0% < 50%',
      'api/_lib/max-pain.ts: lines 30.0% < 60%',
    ];

    it('fails the floor with FAILED and its violation lines, and reaches nothing after it', () => {
      const log = `${afterCoverageSummary}${['coverage floor: FAILED', ...VIOLATIONS].join('\n')}\n`;

      expect(statusesOf(log)).toEqual({
        ...expectedStatuses(7, false),
        'coverage-floor': 'fail',
      });
      expect(detailOf(log, 'coverage-floor')).toEqual([
        'coverage floor: FAILED',
        ...VIOLATIONS,
      ]);
      expect(noteOfStage(log, 'vitest')).toBe(`${COUNT_APP}; ${APP_TOTALS}`);
      expect(summarizeReviewLog(log).ok).toBe(false);
    });

    it.each([
      [
        'a changed file with no coverage in the report',
        'coverage floor: FAILED: src/utils/a.ts have no coverage in lcov.info. The known cause is a lowercase-drive cwd (f:\\); run the gate from F:\\',
      ],
      [
        'a malformed report',
        'coverage floor: FAILED, malformed lcov report: line 3: DA with no count',
      ],
      [
        'a missing report',
        'coverage floor: FAILED, lcov.info not found or unreadable. It is written by a Vitest run with coverage (lcov reporter).',
      ],
    ])('fails the floor with the line as its detail for %s', (_what, line) => {
      const log = `${afterCoverageSummary}${line}\n`;

      expect(statusesOf(log)['coverage-floor']).toBe('fail');
      expect(detailOf(log, 'coverage-floor')).toEqual([line]);
      expect(statusesOf(log).vitest).toBe('pass');
      expect(statusesOf(log)['scripts-vitest']).toBe('not reached');
    });

    it('reads the FAILED line behind the PowerShell npm : prefix the same', () => {
      const plain = `${afterCoverageSummary}coverage floor: FAILED\n${VIOLATIONS.join('\n')}\n`;
      const log = prefixed(plain, 'coverage floor: FAILED');

      expect(log).toContain('npm : coverage floor: FAILED');
      expect(statusesOf(log)).toEqual(statusesOf(plain));
      expect(detailOf(log, 'coverage-floor')).toEqual(
        detailOf(plain, 'coverage-floor'),
      );
    });

    it('reads the skipped line behind the PowerShell npm : prefix the same', () => {
      const log = prefixed(skipped, 'coverage floor: skipped');

      expect(log).toContain('npm : coverage floor: skipped');
      expect(statusesOf(log)).toEqual(statusesOf(skipped));
    });
  });

  describe('a log that is not an app plan', () => {
    it('leaves every Vitest note as the totals alone', () => {
      // No count line: pass.txt is a full plan's real log.
      const full = fixture('pass.txt');

      expect(noteOfStage(full, 'vitest')).toBe(
        'Test Files 718 passed | 1 skipped (719); Tests 16179 passed | 4 skipped (16183)',
      );
    });

    it('does not read a line a full run happens to print as a count line only because it starts the same', () => {
      // `gate-select:` is a prefix, not a marker: the line must carry the
      // count and the config's total.
      const log = insertBefore(
        fixture('pass.txt'),
        ' Test Files',
        'gate-select: nothing to say about it',
      );

      expect(noteOfStage(log, 'vitest')).not.toContain('gate-select');
    });
  });
});

describe('a branch plan (the app plan logs, hand-made with the lines a branch gate prints)', () => {
  /** The two branch plans with no stage of their own on record. */
  const PLANS = [
    ['a global path', '.gitattributes', 'branch+global'],
    ['a path in no area', 'notes.txt', 'branch'],
  ];
  const planOf = (file) =>
    buildPlan({ paths: [file], full: false, ci: false, onBranch: true });

  /**
   * `name`'s log as the branch gate for `file` would have left it: its hint
   * ahead of its plan line, and its reminder last. With `covered`, a recorded
   * full gate covers the branch, so there is no hint and the last line says so.
   */
  function branchLog(name, file, { covered = false } = {}) {
    const lines = fixture(name).split('\n');
    const at = lines.findIndex((l) => l.startsWith('review-gate: plan app '));
    expect(at, `no app plan line in ${name}`).toBeGreaterThanOrEqual(0);
    const plan = planOf(file);
    lines[at] = formatPlanLine(plan, { mergeBase: '2fee9bc82' });
    const hint = branchHint(plan, { covered });
    if (hint !== '') lines.splice(at, 0, hint);
    return `${lines.join('\n')}${branchReminder(plan, { covered })}\n`;
  }

  it.each(PLANS)(
    'passes all ten stages for %s when a recorded full gate covers it',
    (_what, file) => {
      const log = branchLog('pass-app-plan.txt', file, { covered: true });
      expect(log).toContain('\nreview-gate: a recorded full gate already');
      expect(log).not.toContain('this is a branch gate');

      expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
      expect(summarizeReviewLog(log).ok).toBe(true);
    },
  );

  it.each(PLANS)(
    'passes all ten stages for %s, the hint and the reminder among its lines',
    (_what, file, label) => {
      const log = branchLog('pass-app-plan.txt', file);
      expect(log).toContain(`\nreview-gate: plan ${label} [`);
      expect(log).toContain('\nreview-gate: this is a branch gate');
      expect(log).toContain('\nreview-gate: before the push');

      expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
      expect(summarizeReviewLog(log).ok).toBe(true);
    },
  );

  it.each(PLANS)(
    'shows a failing scripts test of the gate for %s, with no stage skipped',
    (_what, file) => {
      const log = branchLog('fail-app-plan-scripts-test.txt', file);

      expect(statusesOf(log)).toEqual(expectedStatuses(8, true));
      expect(detailOf(log, 'scripts-vitest')[0]).toBe(
        'FAIL scripts/_lib/gate-plan.test.mjs > chainFor > runs only the guarded tests for a guarded plan',
      );
      const summary = summarizeReviewLog(log);
      expect(summary.lines.some((l) => /^scripts tests\s+fail$/.test(l))).toBe(
        true,
      );
      expect(summary.lines.join('\n')).not.toContain(SKIPPED);
      expect(summary.ok).toBe(false);
    },
  );
});

// A lane gate that moves prints `review-gate: moving to the main lock:
// <reason>`, queues for the main lock and runs its chain from the start, so the
// log holds two runs and the summary is of the second.
describe('a gate that moved from the small lane to the main lock (made-up logs)', () => {
  const MOVE = 'review-gate: moving to the main lock: ';
  const ALL_PASS = expectedStatuses(10, false);
  const NONE_REACHED = expectedStatuses(0, false);

  const capped = fixture('pass-moved-to-main.txt');
  const left = fixture('pass-left-lane.txt');

  /** `log` as it was when the gate moved: its lane run, then the move line. */
  const upToTheMove = (log) => cutAfter(log, MOVE);
  /** What the run in main printed, from its plan line on. */
  const inMain = (log) => log.slice(upToTheMove(log).length);

  describe('pass-moved-to-main.txt: the lane run hit its hold cap in the scripts tests', () => {
    it('is a lane run killed in the scripts tests, the move line and a run with no lane line', () => {
      const lane = upToTheMove(capped);

      expect(lane).toContain('\nreview-gate: plan app [');
      expect(lane).toContain(
        '\nreview-gate: running in the small lane: app gate',
      );
      expect(lane).toMatch(
        /\nreview-gate: stage scripts-vitest\n[\s\S]*\nreview-gate: the chain hit the 8 min hold cap /,
      );
      expect(inMain(capped)).toMatch(/^review-gate: plan app \[/);
      expect(inMain(capped)).not.toContain('running in the small lane');
    });

    it('passes all ten stages with no hold-cap detail, and is ok', () => {
      expect(statusesOf(capped)).toEqual(ALL_PASS);
      const summary = summarizeReviewLog(capped);
      expect(summary.ok).toBe(true);
      expect(summary.lines.join('\n')).not.toContain('hold cap');
    });

    it("takes each Vitest stage's note from the run in main, not from the lane's", () => {
      expect(noteOfStage(capped, 'vitest')).toBe(
        'gate-select: 8 of 903 test files selected (7 by import graph, 1 by rule); coverage on 3 changed files; Test Files 8 passed (8); Tests 231 passed (231)',
      );
      expect(noteOfStage(capped, 'scripts-vitest')).toBe(
        'gate-select: 5 of 171 test files selected (3 by import graph, 0 by spawned script, 2 by rule); no coverage; Test Files 5 passed (5); Tests 96 passed (96)',
      );
    });
  });

  describe('pass-left-lane.txt: gate-select asked the lane run to leave', () => {
    it('is a lane run that gate-select left after its scripts count line, then the move line', () => {
      expect(upToTheMove(left)).toMatch(
        /\ngate-select: 6 of 172 test files selected \(3 by import graph, 1 by spawned script, 2 by rule\); no coverage\ngate-select: leaving the small lane: the selection holds the spawn test scripts\/_lib\/[\w.-]+\.test\.mjs\nreview-gate: moving to the main lock: /,
      );
      expect(inMain(left)).toMatch(/^review-gate: plan app \[/);
    });

    it('passes all ten stages with no failure from the leave line, and is ok', () => {
      expect(statusesOf(left)).toEqual(ALL_PASS);
      const summary = summarizeReviewLog(left);
      expect(summary.ok).toBe(true);
      expect(summary.lines.join('\n')).not.toContain('leaving the small lane');
    });
  });

  it('reads the move line behind the `npm : ` PowerShell may add', () => {
    const log = capped.replace(`\n${MOVE}`, `\nnpm : ${MOVE}`);
    expect(log).not.toBe(capped);

    expect(summarizeReviewLog(log)).toEqual(summarizeReviewLog(capped));
  });

  it("shows the wait for the main lock, not the lane's wait", () => {
    const lane = insertBefore(
      upToTheMove(left),
      'review-gate: plan app ',
      'review-gate: waiting for the gate (small lane) in F:/work/repo-c (pid 4410, running 0 min)',
    );
    const main =
      'review-gate: waiting for the gate in F:/work/repo-d (pid 5522, running 3 min)';

    const { gate } = parseReviewLog(`${lane}${main}\n${inMain(left)}`);

    expect(gate).toEqual({
      status: 'pass',
      details: [],
      note: 'waited for the gate in F:/work/repo-d (pid 5522, running 3 min)',
    });
  });

  it('fails the gate lock, and reaches no stage, when the move gave up waiting for the main lock', () => {
    const gaveUp =
      'review-gate run failed: gave up after waiting 120 min for the gate in F:/work/repo-d (pid 5522, running 61 min).';
    const log = `${upToTheMove(left)}review-gate: waiting for the gate in F:/work/repo-d (pid 5522, running 0 min)\n${gaveUp}\n`;

    expect(statusesOf(log)).toEqual(NONE_REACHED);
    const summary = summarizeReviewLog(log);
    expect(summary.ok).toBe(false);
    expect(summary.lines.slice(0, 2)).toEqual([
      'gate lock           fail',
      `  ${gaveUp}`,
    ]);
  });

  it('reports a failure of the run in main', () => {
    const failing = fixture('fail-app-plan-scripts-test.txt');
    const from = failing.indexOf('review-gate: plan app ');
    expect(from).toBeGreaterThan(0);
    const log = `${upToTheMove(left)}${failing.slice(from)}`;

    expect(statusesOf(log)).toEqual(expectedStatuses(8, true));
    expect(detailOf(log, 'scripts-vitest')[0]).toBe(
      'FAIL scripts/_lib/gate-plan.test.mjs > chainFor > runs only the guarded tests for a guarded plan',
    );
    expect(summarizeReviewLog(log).ok).toBe(false);
  });

  it("reads the plan of the run in main, not the lane's", () => {
    // What a move prints when the changes left nothing to check by the time it
    // holds the main lock (`sealWithoutChain`).
    const sealed = fixture('pass-nothing-to-check.txt');
    const from = sealed.indexOf('review-gate: plan ');
    expect(from).toBeGreaterThan(0);
    const log = `${upToTheMove(left)}${sealed.slice(from)}`;

    expect(statusesOf(log)).toEqual(planStatuses({ seal: 'pass' }));
    expect(summarizeReviewLog(log).ok).toBe(true);
  });

  it('reads a log that stops at the move line as a run cut off, not as no review output', () => {
    const log = upToTheMove(left);

    expect(statusesOf(log)).toEqual(expectedStatuses(0, true));
    const summary = summarizeReviewLog(log);
    expect(summary.recognised).toBe(true);
    expect(summary.ok).toBe(false);
  });

  // The line starts the summary again, so only the gate's own counts: one a
  // test quotes would hide the failures printed before it.
  it.each([
    `  ${MOVE}quoted by a test`,
    `+ ${MOVE}quoted by a test`,
    `the gate printed ${MOVE}quoted by a test`,
  ])('does not start again at a line that only quotes it: %s', (quoted) => {
    const failed = fixture('fail-scripts-vitest.txt');
    const log = `${failed.trimEnd()}\n${quoted}\n`;

    expect(summarizeReviewLog(log)).toEqual(summarizeReviewLog(failed));
  });
});

describe('input shapes', () => {
  it('reads CRLF line endings the same as LF', () => {
    const log = fixture('fail-tsc.txt');
    expect(summarizeReviewLog(log.replaceAll('\n', '\r\n'))).toEqual(
      summarizeReviewLog(log),
    );
  });

  it('reads a log with its colour codes stripped the same as with them', () => {
    const log = fixture('fail-prettier.txt');
    const plain = stripVTControlCharacters(log);
    expect(plain).not.toBe(log);
    expect(summarizeReviewLog(plain)).toEqual(summarizeReviewLog(log));
  });

  it('ignores the wrapper line a runner appends after the output', () => {
    const log = `${fixture('fail-vitest.txt').trimEnd()}\nexit=1\n`;
    expect(statusesOf(log)).toEqual(expectedStatuses(6, true));
  });

  it('decodes a UTF-16LE log, which PowerShell 5.1 writes for a redirect', () => {
    const log = fixture('fail-tsc.txt');
    const utf16 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(log, 'utf16le'),
    ]);

    expect(decodeLog(utf16)).toBe(log);
    expect(summarizeReviewLog(decodeLog(utf16))).toEqual(
      summarizeReviewLog(log),
    );
  });

  it('drops a UTF-8 byte-order mark', () => {
    const utf8 = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('> x review\n'),
    ]);
    expect(decodeLog(utf8)).toBe('> x review\n');
  });

  it('is not recognised for text with no review output in it', () => {
    for (const text of ['', '\n\n', 'hello\nworld\n', '{"level":"error"}\n']) {
      const summary = summarizeReviewLog(text);
      expect(summary.recognised).toBe(false);
      expect(summary.ok).toBe(false);
    }
  });
});

describe('a log that stops before a stage finishes', () => {
  it('fails the stage the log ends in and leaves the rest not reached', () => {
    const lines = fixture('pass.txt').split('\n');
    const run = lines.findIndex((l) => l.startsWith(' RUN'));
    const cut = lines.slice(0, run + 6).join('\n');

    expect(statusesOf(cut)).toEqual(expectedStatuses(6, true));
    const detail = detailOf(cut, 'vitest').join('\n');
    expect(detail).toContain('the log ends in this stage');
  });

  it('does not take a test that prints "Tests ..." for vitest totals', () => {
    const lines = fixture('pass.txt').split('\n');
    const run = lines.findIndex((l) => l.startsWith(' RUN'));
    const cut = [
      ...lines.slice(0, run + 2),
      'Test Files are listed in the report',
      'Tests failed to start the dev server',
    ].join('\n');

    expect(statusesOf(cut).vitest).toBe('fail');
    expect(detailOf(cut, 'vitest')).toEqual([
      'no result: the log ends in this stage',
    ]);
  });

  it('fails type-check when only the banner is there', () => {
    const lines = fixture('pass.txt').split('\n');
    const banner = lines.findIndex((l) => l.startsWith('> tsc --noEmit'));
    const cut = lines.slice(0, banner + 1).join('\n');

    expect(statusesOf(cut)).toEqual(expectedStatuses(0, true));
    expect(summarizeReviewLog(cut).ok).toBe(false);
  });
});

describe('eslint output', () => {
  const header = '/repo/src/a.ts\n';

  it('reports file:line and rule for each error, relative to the root', () => {
    const log = afterTypeCheck(
      `${header}  4:9  error  'a' is never used  @typescript-eslint/no-unused-vars\n` +
        `  12:1  error  Unexpected any  @typescript-eslint/no-explicit-any\n\n` +
        '✖ 2 problems (2 errors, 0 warnings)',
    );

    expect(statusesOf(log, { root: '/repo' }).eslint).toBe('fail');
    expect(detailOf(log, 'eslint', { root: '/repo' })).toEqual([
      'src/a.ts:4 @typescript-eslint/no-unused-vars',
      'src/a.ts:12 @typescript-eslint/no-explicit-any',
    ]);
  });

  it('keeps an absolute path when it is outside the root', () => {
    const log = afterTypeCheck(
      `/elsewhere/b.ts\n  1:1  error  Bad  some/rule\n\n✖ 1 problem (1 error, 0 warnings)`,
    );
    expect(detailOf(log, 'eslint', { root: '/repo' })).toEqual([
      '/elsewhere/b.ts:1 some/rule',
    ]);
  });

  it('matches a Windows root case-insensitively and across slash styles', () => {
    const log = afterTypeCheck(
      'f:\\Dev\\Repo\\src\\c.ts\n  7:3  error  Bad  some/rule\n\n✖ 1 problem (1 error, 0 warnings)',
    );
    expect(detailOf(log, 'eslint', { root: 'F:/dev/repo/' })).toEqual([
      'src/c.ts:7 some/rule',
    ]);
  });

  it('uses the message when an error has no rule (a parsing error)', () => {
    const log = afterTypeCheck(
      '/repo/src/d.ts\n  3:5  error  Parsing error: Unexpected token }\n\n✖ 1 problem (1 error, 0 warnings)',
    );
    expect(detailOf(log, 'eslint', { root: '/repo' })).toEqual([
      'src/d.ts:3 Parsing error: Unexpected token }',
    ]);
  });

  it('does not fail on warnings alone, because eslint exits 0 for them', () => {
    const log = afterTypeCheck(
      '/repo/src/e.ts\n  2:1  warning  Be careful  some/rule\n\n✖ 1 problem (0 errors, 1 warning)',
    );
    const lines = fixture('pass.txt').split('\n');
    const firstPrettier = lines.findIndex((l) => l.endsWith(' (unchanged)'));
    const rest = lines.slice(firstPrettier).join('\n');

    expect(statusesOf(`${log}${rest}`).eslint).toBe('pass');
    expect(detailOf(`${log}${rest}`, 'eslint')).toEqual([]);
  });

  it('caps the detail at five lines and counts the rest', () => {
    const issues = Array.from(
      { length: 8 },
      (_, i) => `  ${i + 1}:1  error  Bad  rule/${i + 1}`,
    );
    const log = afterTypeCheck(
      `/repo/src/f.ts\n${issues.join('\n')}\n\n✖ 8 problems (8 errors, 0 warnings)`,
    );

    const details = detailOf(log, 'eslint', { root: '/repo' });
    expect(details).toHaveLength(6);
    expect(details[0]).toBe('src/f.ts:1 rule/1');
    expect(details[4]).toBe('src/f.ts:5 rule/5');
    expect(details[5]).toBe('... and 3 more');
  });

  it('falls back to the summary line when no issue line parses', () => {
    const log = afterTypeCheck(
      'weird output\n✖ 3 problems (3 errors, 0 warnings)',
    );
    expect(statusesOf(log).eslint).toBe('fail');
    expect(detailOf(log, 'eslint')).toEqual([
      '✖ 3 problems (3 errors, 0 warnings)',
    ]);
  });
});

describe('vitest output', () => {
  it('reports vitest unhandled errors even when every test passed', () => {
    const lines = fixture('pass.txt').split('\n');
    const files = lines.findIndex((l) => l.startsWith(' Test Files'));
    lines.splice(
      files,
      0,
      '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
      '',
      'Vitest caught 1 unhandled error during the test run.',
      '',
    );

    const log = lines.join('\n');
    expect(statusesOf(log).vitest).toBe('fail');
    expect(detailOf(log, 'vitest').join('\n')).toContain(
      'Vitest caught 1 unhandled error during the test run.',
    );
  });

  it('does not count a FAIL line that a test prints itself as a failed test', () => {
    const lines = fixture('pass.txt').split('\n');
    const run = lines.findIndex((l) => l.startsWith(' RUN'));
    // Vitest's own line is ` FAIL  <file> > <test>`: one space, then two.
    lines.splice(
      run + 1,
      0,
      'FAIL something broke',
      'FAIL  two spaces and nothing before them',
      '  FAIL  two spaces before',
      ' FAIL only one space after',
    );
    const log = lines.join('\n');

    expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
    expect(summarizeReviewLog(log).ok).toBe(true);
    expect(detailOf(log, 'vitest')).toEqual([]);
  });

  // The globalSetup (scripts/_lib/deps-sync-global-setup.mjs) prints this
  // warning once per run, right after vitest's RUN line, when the worktree's
  // lock is behind the shared install. It is a warning: the run goes on and
  // the tests pass. PowerShell 5.1 puts `npm : ` in front of the first line it
  // merges from stderr with `2>&1`.
  const DEPS_SYNC_WARNING = [
    "deps-sync: warning: This checkout's package-lock.json differs from the shared node_modules in F:\\dev\\strike-calculator, but F:\\dev\\strike-calculator is ahead of this branch. The tests ran on its newer packages, the ones CI will use once this branch is rebased.",
    'deps-sync: warning:   root:  F:\\dev\\strike-calculator\\.worktrees\\feature',
    'deps-sync: warning:   owner: F:\\dev\\strike-calculator',
    'deps-sync: warning:   @anthropic-ai/sdk: installed 1.12.3, package-lock.json wants 0.102.0',
  ];

  it.each([
    ['plain', (lines) => lines],
    [
      'behind the PowerShell "npm : " prefix',
      ([first, ...rest]) => [`npm : ${first}`, ...rest],
    ],
  ])(
    'leaves the vitest stage passing for a deps-sync warning in its zone (%s)',
    (_label, shape) => {
      const lines = fixture('pass.txt').split('\n');
      const run = lines.findIndex((l) => l.startsWith(' RUN'));
      lines.splice(run + 1, 0, '', ...shape(DEPS_SYNC_WARNING));
      const log = lines.join('\n');

      expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
      expect(summarizeReviewLog(log).ok).toBe(true);
      expect(detailOf(log, 'vitest')).toEqual([]);
    },
  );

  it('lists a failed test once even when vitest prints it twice', () => {
    const log = fixture('fail-vitest.txt');
    const failLine = log.split('\n').find((l) => l.startsWith(' FAIL '));
    const doubled = log.replace(failLine, `${failLine}\n${failLine}`);

    const fails = detailOf(doubled, 'vitest').filter((d) =>
      d.startsWith('FAIL '),
    );
    expect(fails).toHaveLength(1);
  });
});

describe('a failed `review-gate clear`', () => {
  const message =
    'review-gate clear failed: EPERM: operation not permitted, unlink F:\\dev\\x\\.git\\review-marker';

  /** pass.txt up to the line that lists the chain, then the clear failure. */
  function clearFailureLog(failureLine) {
    const lines = fixture('pass.txt').split('\n');
    const chain = lines.findIndex((l) =>
      l.startsWith('> node scripts/review-gate.mjs clear'),
    );
    return `${lines.slice(0, chain + 1).join('\n')}\n\n${failureLine}\n`;
  }

  it('shows the gate message under type-check, with no "no result" note', () => {
    const log = clearFailureLog(message);

    expect(statusesOf(log)).toEqual(expectedStatuses(0, true));
    expect(detailOf(log, 'type-check')).toEqual([message]);

    const summary = summarizeReviewLog(log);
    expect(summary.ok).toBe(false);
    expect(summary.lines.join('\n')).not.toContain('no result');
    const [first, second] = summary.lines;
    expect(first).toMatch(/^type-check\s+fail$/);
    expect(second).toBe(`  ${message}`);
  });

  it('reads the message the same behind the PowerShell "npm : " prefix', () => {
    const log = clearFailureLog(`npm : ${message}`);

    expect(detailOf(log, 'type-check')).toEqual([message]);
    expect(summarizeReviewLog(log)).toEqual(
      summarizeReviewLog(clearFailureLog(message)),
    );
  });

  it.each([
    ['the vitest zone of a full plan', 'pass.txt', ' Test Files'],
    ['the type-check zone of a full plan', 'pass.txt', '> tsc --noEmit'],
    [
      'the scripts tests zone of a guarded plan',
      'pass-guarded-plan.txt',
      ' Test Files',
    ],
  ])(
    'ignores the same line when a test prints it in %s: `clear` is the first step, so it cannot fail after output',
    (_where, name, before) => {
      const log = insertBefore(fixture(name), before, message);

      expect(summarizeReviewLog(log)).toEqual(
        summarizeReviewLog(fixture(name)),
      );
      expect(summarizeReviewLog(log).ok).toBe(true);
    },
  );
});

describe('the machine-wide gate lock (the `run` header, waiting, and the two caps)', () => {
  // pass-after-wait, fail-wait-cap and fail-hold-cap-vitest are trimmed real
  // logs of the shape `npm run review` now has (`node scripts/review-gate.mjs
  // run` in the banner), with the lines the lock, the CLI and the runner print.
  const WAITED_NOTE =
    'waited for the gate in F:/work/repo-b (pid 7312, running 0 min)';
  const WAIT_CAP_MESSAGE =
    'review-gate run failed: gave up after waiting 120 min for the gate in F:/work/repo-b (pid 7312, running 61 min). ' +
    'The hold cap ends a hung holder at 75 min, so a long wait is queue, not a hang. ' +
    "Do not stop another session's process; report to the owner.";
  const HOLD_CAP_LINE =
    'review-gate: the chain hit the 75 min hold cap and is being killed. Running at that moment: ' +
    '"C:\\Program Files\\nodejs\\node.exe" C:/work/repo/node_modules/vitest/dist/workers/forks.js.';

  /** The stage lines of a summary: not the details, not the seal line. */
  const stageLines = (log) =>
    summarizeReviewLog(log).lines.filter(
      (l) => !l.startsWith(' ') && !l.startsWith('review-gate: sealed'),
    );

  describe('a run that waited its turn and then passed', () => {
    const log = fixture('pass-after-wait.txt');

    it('passes every stage, reads the new banner, and is ok', () => {
      expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
      expect(summarizeReviewLog(log).ok).toBe(true);
    });

    it('prints a gate lock line first, naming the last holder it waited for', () => {
      const { lines } = summarizeReviewLog(log);

      expect(lines).toHaveLength(12);
      expect(lines[0]).toBe(`gate lock           pass  ${WAITED_NOTE}`);
      expect(lines[1]).toMatch(/^type-check\s+pass$/);
      expect(lines.at(-1)).toMatch(/^review-gate: sealed tree /);
    });

    it('prints no gate lock line for a run that did not wait', () => {
      expect(stageLines(fixture('pass.txt'))).toHaveLength(10);
      expect(summarizeReviewLog(fixture('pass.txt')).lines[0]).toMatch(
        /^type-check\s+pass$/,
      );
    });

    it('reads a waiting line behind the PowerShell "npm : " prefix the same', () => {
      const prefixed = log.replace(
        'review-gate: waiting for the gate in F:/work/repo-b',
        'npm : review-gate: waiting for the gate in F:/work/repo-b',
      );
      expect(prefixed).not.toBe(log);
      expect(summarizeReviewLog(prefixed)).toEqual(summarizeReviewLog(log));
    });

    it('settles a last waiting line that gives a place in line, and keeps the place in its note', () => {
      const placed = log.replace(
        'review-gate: waiting for the gate in F:/work/repo-b (pid 7312, running 0 min)',
        'review-gate: waiting for the gate in F:/work/repo-b (pid 7312, running 0 min); place 2 of 3 in line',
      );
      expect(placed).not.toBe(log);

      expect(statusesOf(placed)).toEqual(expectedStatuses(10, false));
      expect(summarizeReviewLog(placed).lines[0]).toBe(
        'gate lock           pass  waited for the gate in F:/work/repo-b (pid 7312, running 0 min); place 2 of 3 in line',
      );
    });
  });

  it("passes a small-lane gate's log and names the lane in the gate lock note", () => {
    // Made up, in the shape `run` prints for a small plan that waited for the
    // lane: its waiting line, the plan line and the lane's own line (as the
    // gate prints it, for a lane pipe of any id), then the plan's one Vitest
    // run and the seal.
    const laneLine = laneOf(`\0${LANE_PIPE_PREFIX}0123456789ab`, 'small').line;
    const log = [
      '',
      '> 0dte-strike-calculator@1.0.0 review',
      '> node scripts/review-gate.mjs run',
      '',
      'review-gate: waiting for the gate (small lane) in F:/work/repo-b (pid 7312, running 0 min); place 1 of 1 in line',
      'review-gate: plan guarded [vitest], 1 changed files since origin/main (merge-base 0123abcde); --full runs everything',
      laneLine,
      '',
      ' RUN  v4.1.12 /repo',
      '',
      ' Test Files  1 passed (1)',
      '      Tests  8 passed (8)',
      '   Start at  10:00:00',
      '   Duration  3.10s (transform 90ms, setup 120ms, import 410ms, tests 1.20s, environment 0ms)',
      '',
      'review-gate: sealed tree 0123456789abcdef0123456789abcdef01234567 (HEAD 89abcdef0123456789abcdef0123456789abcdef)',
      '',
    ].join('\n');
    expect(laneLine).toMatch(/^review-gate: running in the small lane: /);

    expect(statusesOf(log)).toEqual(
      planStatuses({ vitest: 'pass', seal: 'pass' }),
    );
    const summary = summarizeReviewLog(log);
    expect(summary.ok).toBe(true);
    expect(summary.lines[0]).toBe(
      'gate lock           pass  waited for the gate (small lane) in F:/work/repo-b (pid 7312, running 0 min); place 1 of 1 in line',
    );
    // The gate lock and the ten stages: the lane line adds none, and no
    // stage line says fail.
    expect(stageLines(log)).toHaveLength(11);
    expect(stageLines(log).some((l) => /\sfail\b/.test(l))).toBe(false);
  });

  describe('a run still waiting when the log ends', () => {
    const waiting = fixture('pass-after-wait.txt')
      .split('\n')
      .slice(0, 7)
      .join('\n');

    it('fails the gate lock line and leaves every stage not reached', () => {
      const summary = summarizeReviewLog(waiting);

      expect(summary.recognised).toBe(true);
      expect(summary.ok).toBe(false);
      expect(statusesOf(waiting)).toEqual(expectedStatuses(0, false));
      expect(summary.lines.slice(0, 3)).toEqual([
        'gate lock           fail',
        '  no result: the log ends while waiting for the gate',
        '  review-gate: waiting for the gate in F:/work/repo-b (pid 7312, running 0 min)',
      ]);
    });
  });

  describe('a run that gave up after the wait cap (real shape)', () => {
    const log = fixture('fail-wait-cap.txt');

    it('fails the gate lock line with the message, and no stage at all', () => {
      const summary = summarizeReviewLog(log);

      expect(summary.recognised).toBe(true);
      expect(summary.ok).toBe(false);
      expect(statusesOf(log)).toEqual(expectedStatuses(0, false));
      expect(summary.lines[0]).toBe('gate lock           fail');
      expect(summary.lines[1]).toBe(`  ${WAIT_CAP_MESSAGE}`);
    });

    it('does not read the cap message, which says "hold cap", as a hold-cap kill', () => {
      // A hold-cap kill fails a stage. This one reaches none.
      expect(
        parseReviewLog(log).stages.every((s) => s.status === 'not reached'),
      ).toBe(true);
      expect(summarizeReviewLog(log).lines.join('\n')).not.toContain(
        'the chain hit the',
      );
    });
  });

  it.each([
    [
      'no review:steps script',
      'review-gate run: no "review:steps" script in F:\\work\\repo\\package.json',
    ],
    [
      'a git failure',
      'review-gate run failed: git rev-parse --git-common-dir: fatal: not a git repository',
    ],
  ])(
    'shows another failure of `run` before the chain as the gate lock failing (%s)',
    (_what, message) => {
      const lines = fixture('pass-after-wait.txt').split('\n').slice(0, 4);
      const log = `${lines.join('\n')}\n${message}\n`;

      expect(statusesOf(log)).toEqual(expectedStatuses(0, false));
      expect(summarizeReviewLog(log).lines.slice(0, 2)).toEqual([
        'gate lock           fail',
        `  ${message}`,
      ]);
      expect(summarizeReviewLog(log).ok).toBe(false);
    },
  );

  it('fails the gate lock with the refusal when another gate holds the worktree', () => {
    // A second gate in a busy worktree is refused before it plans or queues,
    // so its log is the `run` header and the refusal, with no waiting line.
    const refusal =
      'review-gate run failed: another gate holds this worktree (pid 7312, since 15:07 CT, queued or running); ' +
      'let it finish, then run npm run review again';
    const header = fixture('pass-after-wait.txt').split('\n').slice(0, 4);
    const log = `${header.join('\n')}\n${refusal}\n`;

    const summary = summarizeReviewLog(log);

    expect(summary.recognised).toBe(true);
    expect(summary.ok).toBe(false);
    expect(statusesOf(log)).toEqual(expectedStatuses(0, false));
    expect(summary.lines.slice(0, 2)).toEqual([
      'gate lock           fail',
      `  ${refusal}`,
    ]);
  });

  it('credits a failed `review-gate clear` after a wait to type-check, not to the wait', () => {
    // `clear` is the chain's first step and prints no banner before it, so
    // the chain has started even though the type-check banner never came.
    const message =
      'review-gate clear failed: EPERM: operation not permitted, unlink F:\\work\\repo\\.git\\review-gate.json';
    const waiting = fixture('pass-after-wait.txt')
      .split('\n')
      .slice(0, 7)
      .join('\n');
    const log = `${waiting}\n${message}\n`;

    expect(statusesOf(log)).toEqual(expectedStatuses(0, true));
    expect(detailOf(log, 'type-check')).toEqual([message]);
    const summary = summarizeReviewLog(log);
    expect(summary.ok).toBe(false);
    expect(summary.lines[0]).toBe(`gate lock           pass  ${WAITED_NOTE}`);
    expect(summary.lines.join('\n')).not.toContain('ends while waiting');
  });

  it('is not ok when `run` failed, even if every stage after it passed', () => {
    // Not a log `npm run review` makes (a failed `run` starts no chain), but
    // two logs run together, or a failure printed late, must not read as a pass.
    const log = insertBefore(
      fixture('pass-after-wait.txt'),
      '> 0dte-strike-calculator@1.0.0 type-check',
      'review-gate run failed: something before the chain',
    );

    expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
    expect(summarizeReviewLog(log).lines[0]).toBe('gate lock           fail');
    expect(summarizeReviewLog(log).ok).toBe(false);
  });

  it('ignores gate lock text that a test prints inside the chain', () => {
    // Vitest output can say anything. Once type-check has started, the lock
    // is no longer being waited for.
    const log = insertBefore(
      fixture('pass.txt'),
      ' RUN',
      'review-gate: waiting for the gate in somewhere (pid 1, running 1 min)',
      'review-gate run failed: a test printing this',
    );

    expect(statusesOf(log)).toEqual(expectedStatuses(10, false));
    expect(stageLines(log)).toHaveLength(10);
    expect(summarizeReviewLog(log).ok).toBe(true);
  });

  describe('a run killed at the hold cap', () => {
    const log = fixture('fail-hold-cap-vitest.txt');

    it('fails vitest, the stage it interrupted, and reaches no stage after it', () => {
      expect(statusesOf(log)).toEqual(expectedStatuses(6, true));
      expect(summarizeReviewLog(log).ok).toBe(false);
    });

    it('shows the cap line, with what was running, first under that stage', () => {
      expect(detailOf(log, 'vitest')[0]).toBe(HOLD_CAP_LINE);
      const { lines } = summarizeReviewLog(log);
      const at = lines.findIndex((l) => /^vitest\s+fail$/.test(l));
      expect(lines[at + 1]).toBe(`  ${HOLD_CAP_LINE}`);
    });

    it('prints no gate lock line, because the run did not wait', () => {
      expect(summarizeReviewLog(log).lines[0]).toMatch(/^type-check\s+pass$/);
    });

    it('reads the cap line behind the PowerShell "npm : " prefix the same', () => {
      const prefixed = log.replace(
        'review-gate: the chain hit the',
        'npm : review-gate: the chain hit the',
      );
      expect(prefixed).not.toBe(log);
      expect(summarizeReviewLog(prefixed)).toEqual(summarizeReviewLog(log));
    });

    it('fails the stage it was in, whichever that is', () => {
      const pass = fixture('pass.txt').split('\n');
      const banner = pass.findIndex((l) => l.startsWith('> tsc --noEmit'));
      const vite = pass.findIndex((l) => l.includes('vite v'));
      const typeCheckZone = `${pass.slice(0, banner + 1).join('\n')}\n\n${HOLD_CAP_LINE}\n`;
      const viteZone = `${pass.slice(0, vite + 2).join('\n')}\n${HOLD_CAP_LINE}\n`;

      expect(statusesOf(typeCheckZone)).toEqual(expectedStatuses(0, true));
      expect(statusesOf(viteZone)).toEqual(expectedStatuses(4, true));
    });

    it('fails the seal when the cap line comes after it, with only the cap line to show', () => {
      const sealed = `${fixture('pass.txt').trimEnd()}\n${HOLD_CAP_LINE}\n`;

      expect(statusesOf(sealed)).toEqual(expectedStatuses(9, true));
      expect(detailOf(sealed, 'seal')).toEqual([HOLD_CAP_LINE]);
    });

    it('shows a long cap line whole: the runner already cuts the command it names', () => {
      // The command is cut to 200 characters by the runner, which leaves the
      // line longer than the 200 the summary clips other lines to.
      const long = `${HOLD_CAP_LINE.slice(0, HOLD_CAP_LINE.indexOf('node.exe'))}node.exe" ${'x'.repeat(200)}.`;
      expect(long.length).toBeGreaterThan(250);

      const details = detailOf(log.replace(HOLD_CAP_LINE, long), 'vitest');
      expect(details[0]).toBe(long);
    });

    it('matches the cap line by its prefix, not by the words "hold cap"', () => {
      const noisy = insertBefore(
        fixture('pass.txt'),
        ' RUN',
        'The hold cap ends a hung holder at 75 min',
        'Error: the chain hit the hold cap in a test',
        'a test says review-gate: the chain hit the cap, mid-line',
      );

      expect(statusesOf(noisy)).toEqual(expectedStatuses(10, false));
      expect(summarizeReviewLog(noisy).ok).toBe(true);
    });
  });
});

describe('a gate that stopped at the install check (the `prereview` script)', () => {
  // `prereview` runs `node scripts/check-deps-sync.mjs` before the gate takes
  // its lock or starts the chain. On a stale or half-deleted install it prints
  // `deps-sync: <line>` lines and npm stops: no gate lock line, no type-check
  // banner. A `deps-sync: warning:` line is not a failure. The check writes to
  // stdout (PowerShell 5.1 would wrap stderr), so its lines come through whole.
  const log = fixture('fail-install-check.txt');
  const DEPS_LINES = log.split('\n').filter((l) => l.startsWith('deps-sync: '));
  const TYPECHECK_BANNER = '> 0dte-strike-calculator@1.0.0 type-check';
  const PREREVIEW_BANNER = '> 0dte-strike-calculator@1.0.0 prereview';

  it('fails an `install check` line, first, with the deps-sync lines under it, and reaches no stage', () => {
    expect(DEPS_LINES).toHaveLength(5);
    const summary = summarizeReviewLog(log);

    expect(summary.recognised).toBe(true);
    expect(summary.ok).toBe(false);
    expect(statusesOf(log)).toEqual(expectedStatuses(0, false));
    expect(summary.lines[0]).toBe('install check       fail');
    expect(summary.lines.slice(1, 6)).toEqual(DEPS_LINES.map((l) => `  ${l}`));
  });

  it('reads the lines the same behind the PowerShell "npm : " prefix', () => {
    const prefixed = log.replace(
      'deps-sync: node_modules',
      'npm : deps-sync: node_modules',
    );
    expect(prefixed).not.toBe(log);

    expect(summarizeReviewLog(prefixed)).toEqual(summarizeReviewLog(log));
    expect(summarizeReviewLog(prefixed).lines.join('\n')).not.toContain(
      'npm :',
    );
  });

  it('shows every deps-sync line, uncut: the commands that fix it are in the last lines, and the check bounds its own output', () => {
    // The "branch changes dependencies" message: three stale packages, and a
    // remove-link line longer than the 200 characters other stages are cut at.
    const branch = fixture('fail-install-check-branch.txt');
    const all = branch.split('\n').filter((l) => l.startsWith('deps-sync: '));
    expect(all.length).toBeGreaterThan(5);
    expect(all.some((l) => l.length > 200)).toBe(true);

    const parsed = parseReviewLog(branch);
    expect(parsed.installCheck.status).toBe('fail');
    expect(parsed.installCheck.details).toEqual(all);
    expect(parsed.installCheck.details.at(-1)).toMatch(
      /^deps-sync: Then run `npm ci` in /,
    );
    expect(parsed.installCheck.details.join('\n')).toContain(
      '$false) in PowerShell. Never `rm -r` or `rmdir`.',
    );

    const { lines } = summarizeReviewLog(branch);
    expect(lines.filter((l) => /^\s*\.\.\. and /.test(l))).toEqual([]);
    expect(lines.slice(0, 1 + all.length)).toEqual([
      'install check       fail',
      ...all.map((l) => `  ${l}`),
    ]);
    expect(lines).toHaveLength(1 + all.length + STAGES.length);
  });

  it('is not fooled by a warning line, which is no failure', () => {
    const warned = insertBefore(
      fixture('pass.txt'),
      TYPECHECK_BANNER,
      'deps-sync: warning: This checkout lock is behind the shared install',
    );

    expect(statusesOf(warned)).toEqual(expectedStatuses(10, false));
    expect(summarizeReviewLog(warned).ok).toBe(true);
    expect(summarizeReviewLog(warned).lines[0]).toMatch(/^type-check\s+pass$/);
  });

  it('is ok for a prereview warning followed by a passing gate, with no install check line', () => {
    // `prereview` (scripts/check-deps-sync.mjs) prints the warning on stdout
    // when this worktree's lock is behind the shared install, then npm goes on
    // to the gate. The warning is no failure, and the banner it follows must
    // not make the summary claim the check crashed.
    const warned = [
      '',
      PREREVIEW_BANNER,
      '> node scripts/check-deps-sync.mjs',
      '',
      "deps-sync: warning: This checkout's package-lock.json differs from the shared node_modules in F:\\dev\\strike-calculator, but F:\\dev\\strike-calculator is ahead of this branch.",
      'deps-sync: warning:   root:  F:\\dev\\strike-calculator\\.worktrees\\feature',
      'deps-sync: warning:   owner: F:\\dev\\strike-calculator',
      'deps-sync: warning:   @anthropic-ai/sdk: installed 1.12.3, package-lock.json wants 0.102.0',
      '',
      fixture('pass.txt'),
    ].join('\n');

    const summary = summarizeReviewLog(warned);

    expect(summary.ok).toBe(true);
    expect(statusesOf(warned)).toEqual(expectedStatuses(10, false));
    expect(parseReviewLog(warned).installCheck).toBeNull();
    expect(summary.lines.join('\n')).not.toContain('install check');
    expect(summary.lines.join('\n')).not.toContain('deps-sync');
  });

  it('is not recognised from a warning line alone', () => {
    const summary = summarizeReviewLog(
      'deps-sync: warning: This checkout lock is behind the shared install\n',
    );
    expect(summary.recognised).toBe(false);
    expect(summary.lines).toEqual([]);
  });

  it('ignores deps-sync text that a test prints inside the chain', () => {
    // Vitest output can say anything. Once type-check has started, the install
    // check is long over.
    const noisy = insertBefore(
      fixture('pass.txt'),
      ' RUN',
      'deps-sync: a test printing this',
    );

    expect(statusesOf(noisy)).toEqual(expectedStatuses(10, false));
    expect(summarizeReviewLog(noisy).ok).toBe(true);
    expect(summarizeReviewLog(noisy).lines[0]).toMatch(/^type-check\s+pass$/);
  });

  it('is not ok when the install check failed, even if every stage after it passed', () => {
    // Not a log `npm run review` makes (a failed `prereview` starts no chain),
    // but two logs run together must not read as a pass.
    const both = insertBefore(
      fixture('pass.txt'),
      TYPECHECK_BANNER,
      'deps-sync: node_modules in F:\\x is out of step with package-lock.json',
    );

    expect(statusesOf(both)).toEqual(expectedStatuses(10, false));
    expect(summarizeReviewLog(both).lines[0]).toBe('install check       fail');
    expect(summarizeReviewLog(both).ok).toBe(false);
  });

  describe('a check that crashed: the prereview banner and a stack, no deps-sync line', () => {
    // deps-sync.mjs rethrows an error that is a bug rather than a failure of
    // git, and Node prints a stack. Without a marker the log holds nothing the
    // summary knows, and the answer would be "no `npm run review` output
    // found", which looks like a wrong file.
    const crash = fixture('fail-install-check-crash.txt');
    const CRASH_DETAIL = 'no result: the log ends in the install check';
    // The fixture's stack, as Node prints it: the error is the line to show.
    const CRASH_ERROR =
      "TypeError: Cannot read properties of undefined (reading 'status')";

    it('fails an `install check` line that says the log ends there and names the error, and reaches no stage', () => {
      const summary = summarizeReviewLog(crash);

      expect(summary.recognised).toBe(true);
      expect(summary.ok).toBe(false);
      expect(statusesOf(crash)).toEqual(expectedStatuses(0, false));
      expect(summary.lines.slice(0, 3)).toEqual([
        'install check       fail',
        `  ${CRASH_DETAIL}`,
        `  ${CRASH_ERROR}`,
      ]);
      expect(summary.lines).toHaveLength(3 + STAGES.length);
    });

    it('reads the error through the PowerShell "<command> : " prefix, and shows it without', () => {
      const prefixed = crash.replace(CRASH_ERROR, `node.exe : ${CRASH_ERROR}`);
      expect(prefixed).not.toBe(crash);

      expect(summarizeReviewLog(prefixed).lines[2]).toBe(`  ${CRASH_ERROR}`);
    });

    // The shapes Node prints for an error that carries a code. Each must come
    // out as the second detail, not be missed for its bracket or its colon.
    it.each([
      [
        'a module that cannot be found',
        "Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'x'",
      ],
      [
        'an argument of the wrong type',
        'TypeError [ERR_INVALID_ARG_TYPE]: The "path" argument must be of type string. Received null',
      ],
      [
        'a system call that failed',
        "Error: ENOENT: no such file or directory, open 'x'",
      ],
    ])('names the error line for %s', (_label, error) => {
      const swapped = crash.replace(CRASH_ERROR, error);
      expect(swapped).not.toBe(crash);

      expect(summarizeReviewLog(swapped).lines.slice(0, 3)).toEqual([
        'install check       fail',
        `  ${CRASH_DETAIL}`,
        `  ${error}`,
      ]);
    });

    it('shows no second detail when the log holds only the PowerShell error block and npm error lines', () => {
      // What PowerShell 5.1 and npm print after a check that wrote to stderr or
      // exited 1 with nothing else: none of it names the error.
      const trailer = [
        'node.exe : ',
        'At line:1 char:1',
        '+ & "C:\\Program Files\\nodejs/node.exe" "F:\\dev\\strike-calculator\\scripts\\check-deps-sync.mjs"',
        '+ ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~',
        '    + CategoryInfo          : NotSpecified: (:String) [], RemoteException',
        '    + FullyQualifiedErrorId : NativeCommandError',
        ' ',
        'npm error code 1',
        'npm error path F:\\dev\\strike-calculator',
        '',
      ].join('\n');
      const bare = `\n${PREREVIEW_BANNER}\n> node scripts/check-deps-sync.mjs\n\n${trailer}`;
      const summary = summarizeReviewLog(bare);

      expect(summary.ok).toBe(false);
      expect(summary.lines.slice(0, 2)).toEqual([
        'install check       fail',
        `  ${CRASH_DETAIL}`,
      ]);
      expect(summary.lines[2]).toMatch(/^type-check\s+not reached/);
    });

    it('shows the first error line only, and cuts a long one', () => {
      const second = crash.replace(
        '\n    at whichSideIsNewer',
        '\nError: a second error line\n    at whichSideIsNewer',
      );
      expect(summarizeReviewLog(second).lines[2]).toBe(`  ${CRASH_ERROR}`);
      expect(summarizeReviewLog(second).lines[3]).toMatch(
        /^type-check\s+not reached/,
      );

      const long = crash.replace(CRASH_ERROR, `Error: ${'x'.repeat(300)}`);
      const [, , detail] = summarizeReviewLog(long).lines;
      expect(detail).toHaveLength(2 + 200);
      expect(detail).toMatch(/^ {2}Error: x+\.\.\.$/);
    });

    it('shows no error line for text before the prereview banner', () => {
      const earlier = `Error: from an earlier run\n${crash}`.replace(
        CRASH_ERROR,
        'something else was thrown',
      );

      expect(summarizeReviewLog(earlier).lines.slice(0, 2)).toEqual([
        'install check       fail',
        `  ${CRASH_DETAIL}`,
      ]);
      expect(summarizeReviewLog(earlier).lines[2]).toMatch(
        /^type-check\s+not reached/,
      );
    });

    it('is a failure of the log when a banner is all there is (a run killed in the check)', () => {
      const banner = `\n${PREREVIEW_BANNER}\n> node scripts/check-deps-sync.mjs\n\n`;

      expect(summarizeReviewLog(banner).lines[1]).toBe(`  ${CRASH_DETAIL}`);
      expect(summarizeReviewLog(banner).lines[2]).toMatch(
        /^type-check\s+not reached/,
      );
      expect(summarizeReviewLog(banner).ok).toBe(false);
    });

    it('is not claimed for a log that went on past the check: the check passed in silence', () => {
      const passed = `\n${PREREVIEW_BANNER}\n> node scripts/check-deps-sync.mjs\n${fixture('pass.txt')}`;
      const summary = summarizeReviewLog(passed);

      expect(summary.ok).toBe(true);
      expect(summary.lines[0]).toMatch(/^type-check\s+pass$/);
      expect(summary.lines.join('\n')).not.toContain('install check');
    });

    it('is not claimed for a log that reached the gate lock, either', () => {
      const waited = `\n${PREREVIEW_BANNER}\n> node scripts/check-deps-sync.mjs\n${fixture('fail-wait-cap.txt')}`;
      const summary = summarizeReviewLog(waited);

      expect(summary.lines[0]).toMatch(/^gate lock\s+fail$/);
      expect(summary.lines.join('\n')).not.toContain('install check');
    });
  });
});

describe('the "npm : " prefix Windows PowerShell 5.1 puts on the first stderr line', () => {
  /** `log` with `npm : ` in front of its first line that starts with `start`. */
  function prefixed(log, start) {
    const lines = log.split('\n');
    const at = lines.findIndex((l) => l.startsWith(start));
    expect(at, `no line starts with ${start}`).toBeGreaterThanOrEqual(0);
    lines[at] = `npm : ${lines[at]}`;
    return lines.join('\n');
  }

  it.each([
    ['coverage-floor', 'fail-coverage-floor.txt', 'api/_lib/x.ts: branches'],
    ['coverage-floor', 'fail-coverage-floor.txt', 'coverage floor: FAILED'],
    ['build-output', 'fail-build-output.txt', 'build output: dist/index.html'],
    ['build-output', 'fail-build-output.txt', 'build output: FAILED'],
    ['seal', 'fail-seal.txt', 'review-gate seal failed:'],
  ])('is read through on a %s failure (%s, line "%s")', (id, name, start) => {
    const plain = fixture(name);
    const log = prefixed(plain, start);
    expect(log).not.toBe(plain);

    expect(statusesOf(log)).toEqual(statusesOf(plain));
    expect(statusesOf(log)[id]).toBe('fail');
    expect(detailOf(log, id)).toEqual(detailOf(plain, id));
    expect(summarizeReviewLog(log).lines.join('\n')).not.toContain('npm :');
  });
});

// Each CLI test spawns node, and a spawn can exceed the 15 s testTimeout
// under the full gate's load. spawnChild gives the child its limit
// (CHILD_TIMEOUT) and the test gets more, so a slow child fails with an error
// that names it, its limit and its stderr so far (spawn-timeout.fixtures.mjs).
describe('review-summary CLI', { timeout: CHILD_TEST_TIMEOUT }, () => {
  /** @param {string[]} args @param {{ input?: string }} [options] */
  function run(args, options = {}) {
    return spawnChild(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      input: options.input,
      windowsHide: true,
    });
  }

  const fixturePath = (name) =>
    path.join(HERE, 'review-summary-fixtures', name);

  it('exits 0 for a passing log given as a file and prints the summary', () => {
    const result = run([fixturePath('pass.txt')]);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(11);
    expect(result.stdout).toContain('review-gate: sealed tree');
  });

  it('exits 1 for a failing log and prints the first errors', () => {
    const result = run([fixturePath('fail-tsc.txt')]);

    expect(result.status).toBe(1);
    expectStage(result.stdout, 'type-check', 'fail');
    expect(result.stdout).toContain('error TS2493');
  });

  it('exits 1 for a failing scripts run, and prints the scripts tests line with the failed test under it', () => {
    const result = run([fixturePath('fail-scripts-vitest.txt')]);

    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    expect(result.stdout).toMatch(/^scripts tests\s+fail$/m);
    expect(result.stdout).toContain(
      '  FAIL scripts/_lib/gate-plan.test.mjs > chainFor > ',
    );
    expect(result.stdout).toMatch(/^vitest\s+pass\s+Test Files 718 passed/m);
    expectStage(result.stdout, 'seal', 'not reached');
  });

  it('exits 0 for a run with nothing to check, and prints the nine stages it skipped', () => {
    const result = run([fixturePath('pass-nothing-to-check.txt')]);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    const lines = result.stdout.trimEnd().split('\n');
    expect(lines).toHaveLength(11);
    expect(lines.slice(0, 9).every((l) => l.endsWith(SKIPPED))).toBe(true);
    expect(lines[9]).toMatch(/^seal\s+pass$/);
    expect(lines[10]).toContain('review-gate: sealed tree');
  });

  it('exits 0 for a scripts plan that passed, with the stages it left out skipped', () => {
    const result = run([fixturePath('pass-scripts-plan.txt')]);

    expect(result.status).toBe(0);
    expectStage(result.stdout, 'vite build', SKIPPED);
    expectStage(result.stdout, 'vitest', SKIPPED);
    expectStage(result.stdout, 'eslint', 'pass');
    expect(result.stdout).toMatch(/^scripts tests\s+pass\s+Test Files 120 /m);
  });

  it('exits 0 for a plan with both Vitest stages, each with its own totals', () => {
    const result = run([fixturePath('pass-two-vitest.txt')]);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^vitest\s+pass\s+Test Files 1 passed/m);
    expect(result.stdout).toMatch(/^scripts tests\s+pass\s+Test Files 120 /m);
    expectStage(result.stdout, 'coverage floor', SKIPPED);
  });

  // The pre-split layout: no brackets on the plan line and no stage marker.
  it('exits 1 for an old-format scripts plan line whose log has a failing scripts test', () => {
    const log = fixture('pass-scripts-plan.txt')
      .replace('plan scripts [scripts-vitest],', 'plan scripts,')
      .replace('review-gate: stage scripts-vitest\n', '')
      .replace(
        ' Test Files',
        ' FAIL  scripts/_lib/x.test.mjs > y\n Test Files',
      );
    const result = run([], { input: log });

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^vitest\s+fail$/m);
    expect(result.stdout).toContain('  FAIL scripts/_lib/x.test.mjs > y');
    expectStage(result.stdout, 'scripts tests', SKIPPED);
    expectStage(result.stdout, 'vite build', SKIPPED);
  });

  it('exits 1 for a scripts plan whose ESLint step failed, and prints what ESLint said', () => {
    const result = run([fixturePath('fail-scripts-plan-eslint.txt')]);

    expect(result.status).toBe(1);
    expectStage(result.stdout, 'eslint', 'fail');
    expectStage(result.stdout, 'vite build', SKIPPED);
    expect(result.stdout).toContain(ESLINT_DETAILS[0]);
  });

  it('exits 1, not 2, for a log that holds only the plan line, and says the first stage has no result', () => {
    const result = run([], {
      input:
        'review-gate: plan docs, 1 changed files since origin/main (merge-base 0123456ab); --full runs everything\n',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    expectStage(result.stdout, 'seal', 'fail');
    expect(result.stdout).toContain('no result: the log ends in this stage');
  });

  it('exits 0 for a run that waited and passed, with the gate lock line first', () => {
    const result = run([fixturePath('pass-after-wait.txt')]);

    expect(result.status).toBe(0);
    const lines = result.stdout.trimEnd().split('\n');
    expect(lines).toHaveLength(12);
    expect(lines[0]).toMatch(/^gate lock\s+pass\s+waited for the gate in /);
  });

  it('exits 1 for a run that gave up on the gate, and prints why', () => {
    const result = run([fixturePath('fail-wait-cap.txt')]);

    expect(result.status).toBe(1);
    expect(result.stdout.split('\n')[0]).toMatch(/^gate lock\s+fail$/);
    expect(result.stdout).toContain('gave up after waiting 120 min');
  });

  it('exits 1 for a gate that stopped at the install check, and prints why first', () => {
    const result = run([fixturePath('fail-install-check.txt')]);

    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    const lines = result.stdout.split('\n');
    expect(lines[0]).toMatch(/^install check\s+fail$/);
    expect(lines[1]).toContain('deps-sync: node_modules in ');
  });

  it('exits 1 for a check that crashed, and says the log ends in it (not "no review output")', () => {
    const result = run([fixturePath('fail-install-check-crash.txt')]);

    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    const lines = result.stdout.split('\n');
    expect(lines[0]).toMatch(/^install check\s+fail$/);
    expect(lines[1]).toBe('  no result: the log ends in the install check');
    expect(lines[2]).toBe(
      "  TypeError: Cannot read properties of undefined (reading 'status')",
    );
  });

  it('exits 1 for a run killed at the hold cap, and says which stage', () => {
    const result = run([fixturePath('fail-hold-cap-vitest.txt')]);

    expect(result.status).toBe(1);
    expectStage(result.stdout, 'vitest', 'fail');
    expect(result.stdout).toContain('the chain hit the 75 min hold cap');
  });

  it('reads the log from stdin when no file is given', () => {
    const result = run([], { input: fixture('fail-vite.txt') });

    expect(result.status).toBe(1);
    expectStage(result.stdout, 'vite build', 'fail');
  });

  it('exits 2 for a file it cannot read', () => {
    const result = run([fixturePath('no-such-file.txt')]);

    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('review-summary: cannot read');
    expect(result.stderr).toContain('no-such-file.txt');
  });

  it('reads a UTF-16LE log from stdin', () => {
    const input = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(fixture('fail-vite.txt'), 'utf16le'),
    ]);
    const result = run([], { input });

    expect(result.status).toBe(1);
    expectStage(result.stdout, 'vite build', 'fail');
  });

  it('exits 2 for input with no review output in it', () => {
    const result = run([], { input: 'nothing to see here\n' });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('no `npm run review` output');
  });

  it('exits 2 and prints usage for more than one argument', () => {
    const result = run(['a.txt', 'b.txt']);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('usage: node scripts/review-summary.mjs');
  });

  it('exits 2 and prints usage for an option, --help included', () => {
    for (const option of ['--help', '-h']) {
      const result = run([option]);

      expect(result.status, option).toBe(2);
      expect(result.stdout, option).toBe('');
      expect(result.stderr, option).toContain(
        'usage: node scripts/review-summary.mjs',
      );
    }
  });
});
