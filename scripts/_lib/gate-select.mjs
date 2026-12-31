/**
 * gate-select: run only the tests a change reaches, through Vitest's Node API.
 * The CLI is scripts/gate-select.mjs, which `npm run review` runs for the
 * Vitest stages of an `app`, `scripts` or branch plan.
 * Specs: docs/superpowers/specs/2026-12-04-gate-tiers-design.md, Design 3, and
 * 2026-12-30-gate-reach-and-branch-gates-design.md, Part 1, in the same folder.
 *
 * The selection is the union of these parts: the tests whose Vitest transform
 * graph reaches a changed file (`getRelevantTestSpecifications`, the part
 * `vitest related` uses); the tests the plan's rules name for files that are
 * read, not imported (`matchExtraTests`); and, for the scripts stage alone,
 * the tests that spawn a script which is, or imports, a changed file
 * (`spawnTestsReaching`). That stage runs every test instead when its config
 * changed, a path of the `scripts` area is gone, or a data file there changed
 * that no rule names (`scriptsRunAllReason`). No file list goes through argv,
 * which has a 32,767-character limit on Windows.
 *
 * Coverage (the app stage only) is collected for the changed files that
 * `coverage.include` matches and `coverage.exclude` does not (`coverageSet`),
 * and the per-file floors apply to them. The global and folder thresholds are
 * off for that run: over a few files they would fail on an aggregate the full
 * run absorbs, and CI checks them on every push. When more than half of the
 * app's test files are selected the run is the full one instead, with the
 * thresholds. The scripts stage has no thresholds, so it runs what it selected.
 *
 * In an app chain in the small lane (`lane: 'app'`), a selection the lane does
 * not take (`appLaneLeaveReason`) runs no test: the run resolves a request to
 * leave, which the CLI writes beside the plan record. Spec:
 * docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md, Design 5.
 *
 * Imports only builtins, Vitest's dependency tree, TypeScript and the
 * coverage-floor, gate-plan and spawn-reach modules, and nothing that reaches
 * `node:child_process`: gate-select.test.mjs stays in the `scripts-main`
 * project because of it. The plan record is read by the CLI.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import {
  LcovParseError,
  checkFloors,
  diagnoseCoverage,
  evaluateLcov,
  formatViolation,
  parseLcov,
} from './coverage-floor.mjs';
import {
  APP_LANE_MAX_FILES,
  BUILD_FILE_SET_TEST,
  classifyPath,
  normalizePath,
  rulesFor,
  vitestStageOf,
} from './gate-plan.mjs';
import { SCRIPT_NAME, spawnTestsReaching } from './spawn-reach.mjs';

// picomatch and tinyglobby load through Vitest's own dependency tree, as
// coverage-thresholds.test.mjs does: the copies its coverage provider matches
// and globs with. Neither is in package.json.
const vitestRequire = createRequire(
  createRequire(import.meta.url).resolve('vitest/package.json'),
);
const picomatch = vitestRequire('picomatch');
const { escapePath } = vitestRequire('tinyglobby');

/** What Vitest's CLI waits for a close before it exits anyway (`teardownTimeout`'s default). */
const DEFAULT_TEARDOWN_MS = 10_000;

const NO_COVERAGE_SET_LINE =
  'coverage floor: skipped (no changed coverage-included files)';
const LOWERCASE_DRIVE_HINT =
  'The known cause is a lowercase-drive cwd (f:\\); run the gate from F:\\';
const LCOV_REPORT = 'coverage/lcov.info';
/** The config of the scripts stage: its change runs every scripts test. */
const SCRIPTS_CONFIG = 'vitest.scripts.config.ts';
/** The project of that config whose tests start child processes (spawn-test-group.test.mjs pins it). */
const SPAWN_PROJECT = 'scripts-spawn';
/**
 * The projects whose tests start child processes: the app config's `spawn`
 * (spawn-test-group.test.mjs pins it too) and the scripts config's.
 */
const LANE_SPAWN_PROJECTS = Object.freeze(['spawn', SPAWN_PROJECT]);

/** A path with forward slashes. */
function slash(file) {
  return file.replaceAll('\\', '/');
}

/** A path with an uppercase drive letter: Windows' drive letter comes in either case. */
function upperDrive(file) {
  return file.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
}

/** A folder path with forward slashes and no trailing slash. */
function folderOf(dir) {
  let folder = slash(dir);
  while (folder.endsWith('/')) folder = folder.slice(0, -1);
  return folder;
}

/**
 * A path as a repo-relative POSIX one: forward slashes, no `./`, and an
 * absolute path under `root` stripped of it. The drive letter's case is the one
 * thing that is compared loosely, since it differs between a gate started from
 * `F:\` and one from `f:\`. Null when the path lies outside the root.
 *
 * @param {string} raw
 * @param {string} root
 * @returns {string | null}
 */
function toRepoPath(raw, root) {
  const file = upperDrive(slash(raw));
  let relative = file;
  if (/^(?:[A-Za-z]:)?\//.test(file)) {
    const base = upperDrive(folderOf(root));
    if (!file.startsWith(`${base}/`)) return null;
    relative = file.slice(base.length + 1);
  }
  const clean = path.posix.normalize(relative);
  return clean === '..' || clean.startsWith('../') ? null : clean;
}

/** The text of a file, or null when there is no such file (or it is a folder). */
function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(err?.code)) return null;
    throw err;
  }
}

/** How TypeScript compiles a file when `hasRuntimeCode` asks what is left of it. */
const TRANSPILE_OPTIONS = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  jsx: ts.JsxEmit.Preserve,
  removeComments: true,
};

/**
 * Whether a source file has code that runs. It is true when TypeScript's
 * output (comments removed, JSX kept), less the `export {};` it writes for a
 * file that only had types, is not empty. TypeScript drops type-only imports
 * and exports, types and interfaces, and a value-style import used only as a
 * type, so a types-only module compiles to nothing. Vitest's coverage reports
 * such a file with no lines (`LF:0`), which the full gate passes.
 *
 * @param {string} text
 * @param {string} fileName Names the language (`.ts`, `.tsx`, `.mjs`).
 * @returns {boolean}
 */
export function hasRuntimeCode(text, fileName) {
  const { outputText } = ts.transpileModule(text, {
    fileName,
    compilerOptions: TRANSPILE_OPTIONS,
  });
  return outputText.replace(/export\s*\{\s*\}\s*;?/g, '').trim() !== '';
}

/**
 * The changed files that coverage will report on: the ones `coverage.include`
 * matches and `coverage.exclude` does not (matched as coverage-v8 does,
 * `coverage.DM_a_rWm.js` `isIncluded`), that exist and have runtime code.
 *
 * A path that is gone is dropped: `changedPaths` lists a deletion by its old
 * path and both sides of a rename, but the provider globs `coverage.include`
 * on disk, so a deleted file never gets a record, and kept here it would read
 * as `missing` in the report with the wrong cause. A file with no runtime code
 * is dropped for the reason `hasRuntimeCode` gives.
 *
 * @param {string[]} changed Changed paths: repo-relative, or absolute under
 *   `root`, with either slash and either drive-letter case.
 * @param {{ include?: string[], exclude: string[] }} coverage
 * @param {string} root
 * @returns {string[]} Repo-relative POSIX paths, unique, sorted.
 */
export function coverageSet(changed, coverage, root) {
  const include = coverage.include ?? ['**'];
  const set = new Set();
  for (const raw of changed) {
    const file = toRepoPath(raw, root);
    if (file === null || set.has(file)) continue;
    const covered = picomatch.isMatch(file, include, {
      contains: true,
      dot: true,
      ignore: coverage.exclude,
    });
    if (!covered) continue;
    const text = readText(path.join(root, file));
    if (text !== null && hasRuntimeCode(text, file)) set.add(file);
  }
  return [...set].sort();
}

/**
 * What to do with a selection.
 *
 * - `run-all`: with coverage, more than half of the test files are selected, so
 *   the subset saves little and the full run also checks the thresholds.
 *   Without coverage (the scripts stage) there is nothing more to check, so no
 *   share of the tests turns into a full run.
 * - `none`: nothing is selected and nothing needs coverage.
 * - `unreached`: nothing is selected, though a changed file needs coverage: no
 *   test reaches it, and the full gate would fail it at 0%.
 * - `run`: anything else.
 *
 * @param {{ selected: number, total: number, coverage: boolean,
 *   coverageSet: string[] }} input `total` is the number of test files of the
 *   config being run.
 * @returns {'none' | 'run' | 'run-all' | 'unreached'}
 */
export function decideSelection({
  selected,
  total,
  coverage,
  coverageSet: set,
}) {
  if (coverage && selected > total / 2) return 'run-all';
  if (selected === 0) return set.length === 0 ? 'none' : 'unreached';
  return 'run';
}

/**
 * Why the scripts stage runs every one of its tests, or null when the selection
 * stands. Three changes get past the selection: the scripts config, which says
 * what the tests are and how they run; a file of the `scripts` area that is
 * gone, which neither the import graph nor the walk over spawned scripts
 * reaches; and a data file there (no script extension) that no rule names,
 * since neither of those sees a file read with `fs`. `spawnTestsReaching` may
 * even throw on a gone file, so ask this first and skip that call when there is
 * a reason.
 *
 * @param {string[]} changed Repo-relative POSIX paths.
 * @param {string} root
 * @returns {string | null} The reason, as the count line words it.
 */
export function scriptsRunAllReason(changed, root) {
  if (changed.includes(SCRIPTS_CONFIG)) return `${SCRIPTS_CONFIG} changed`;
  const inArea = changed.filter((file) => classifyPath(file) === 'scripts');
  const gone = inArea.find((file) => !existsSync(path.join(root, file)));
  if (gone !== undefined) return `${gone} is gone`;
  const unnamed = inArea.find(
    (file) => !SCRIPT_NAME.test(file) && rulesFor([file]).length === 0,
  );
  return unnamed === undefined ? null : `no rule names ${unnamed}`;
}

/**
 * Why an app gate in the small lane should leave it for this selection, or null
 * when the lane takes it. It is the first of these that holds: the stage would
 * run every test file; the selection holds a spawn test other than the build
 * file set's (a child process starts about ten times slower beside a full
 * gate); or it holds more files than the stage's cap. The reasons are fixed
 * text, so the gate-runs ledger can keep them and moves can be counted by them.
 *
 * No `runPlan` route reaches the `runAllReason` case: every path
 * `scriptsRunAllReason` reads is in the `scripts` area, its config file
 * included, and a plan with that area doesn't take the lane (the app-lane spec,
 * Design 1). It is checked all the same, because gate-select takes the record
 * as it finds it, and only the file count would stand in for it.
 *
 * Throws for a stage with no cap: a comparison with `undefined` is false, so
 * the count check would be off without a word.
 *
 * @param {{ stage: string, decision: string, runAllReason: string | null,
 *   selected: { id: string, project: string }[] }} input `selected` is each
 *   selected test file's repo path and Vitest project.
 * @returns {string | null}
 */
export function appLaneLeaveReason({
  stage,
  decision,
  runAllReason,
  selected,
}) {
  if (!Object.hasOwn(APP_LANE_MAX_FILES, stage)) {
    throw new Error(`gate-select: unknown stage ${stage} for the small lane`);
  }
  const whole =
    decision === 'run-all'
      ? 'more than half the test files are selected'
      : runAllReason;
  if (whole != null) return `the whole ${stage} suite would run (${whole})`;
  const spawnTests = selected
    .filter(
      ({ id, project }) =>
        LANE_SPAWN_PROJECTS.includes(project) && id !== BUILD_FILE_SET_TEST,
    )
    .map(({ id }) => id)
    .sort();
  if (spawnTests.length > 0) {
    return `the selection holds the spawn test ${spawnTests[0]}`;
  }
  const max = APP_LANE_MAX_FILES[stage];
  return selected.length > max
    ? `${selected.length} test files selected, more than ${max}`
    : null;
}

/**
 * The test files that a plan's rules name, among the test files of a config.
 * An entry names the one candidate that equals it. Backslashes and a leading
 * `./` are read as the slashes they stand for. An entry that names no candidate
 * (a missing file, a folder, an absolute path) comes back in `unmatched`, so it
 * can fail loudly: a rule that matched nothing would otherwise leave out a test
 * the plan counts on.
 *
 * The match is on these paths, never on the string `getModuleSpecifications`
 * takes: on Windows that compares exact strings, and a path with backslashes
 * silently matches nothing.
 *
 * @param {string[]} candidates Repo-relative POSIX paths of every test file.
 * @param {string[]} extraTests
 * @returns {{ matched: string[], unmatched: string[] }} `matched` are
 *   candidates, unique and sorted; `unmatched` are entries as given.
 */
export function matchExtraTests(candidates, extraTests) {
  const matched = new Set();
  const unmatched = [];
  for (const entry of extraTests) {
    const wanted = normalizePath(entry);
    if (candidates.includes(wanted)) matched.add(wanted);
    else unmatched.push(entry);
  }
  return { matched: [...matched].sort(), unmatched };
}

/**
 * The entries of a plan's `extraTests` that one Vitest stage runs. Each stage
 * has its own config, so an entry the other config would never collect
 * (`scripts/_lib/gate-plan.test.mjs` in the app run) must not reach
 * `matchExtraTests`, where it would be `unmatched` and fail every `app` gate.
 * Throws, as `vitestStageOf` does, for an entry under none of `src/`, `api/`
 * and `scripts/`.
 *
 * @param {string[]} extraTests
 * @param {'vitest' | 'scripts-vitest'} stage
 * @returns {string[]}
 */
export function testsForStage(extraTests, stage) {
  return extraTests.filter(
    (entry) => vitestStageOf(normalizePath(entry)) === stage,
  );
}

/** The lcov report under `root`, or null when it is missing or unreadable. */
function readLcov(root) {
  return readText(path.join(root, LCOV_REPORT));
}

/** The line for a changed file that no test that ran loaded. */
function unreachedLine(file) {
  return `no test reaches ${file}; the full gate would fail it at 0%`;
}

/**
 * The per-file floor over the report of a full run, as
 * scripts/check-coverage-floor.mjs does it.
 *
 * @param {string} root
 * @returns {0 | 1}
 */
function checkWholeReport(root) {
  const text = readLcov(root);
  if (text === null) {
    console.error(
      `coverage floor: FAILED, ${LCOV_REPORT} not found or unreadable. ` +
        'It is written by a Vitest run with coverage (lcov reporter).',
    );
    return 1;
  }
  const { ok, messages } = evaluateLcov(text, { root });
  const print = ok ? console.log : console.error;
  for (const message of messages) print(message);
  return ok ? 0 : 1;
}

/**
 * The per-file floor over the changed files of a selected run. A file with no
 * record, or one the run never loaded (a record with lines and none hit), is
 * a failure of its own kind, said before any floor is.
 *
 * @param {string[]} set
 * @param {string} root
 * @returns {0 | 1}
 */
function checkChangedFiles(set, root) {
  if (set.length === 0) {
    console.log(NO_COVERAGE_SET_LINE);
    return 0;
  }
  const text = readLcov(root) ?? '';
  let records;
  let diagnosis;
  try {
    records = parseLcov(text, { root });
    diagnosis = diagnoseCoverage(text, set, { root });
  } catch (err) {
    if (!(err instanceof LcovParseError)) throw err;
    console.error(
      `coverage floor: FAILED, malformed lcov report: ${err.message}`,
    );
    return 1;
  }
  for (const file of diagnosis.unreached) console.error(unreachedLine(file));
  if (diagnosis.missing.length > 0) {
    console.error(
      `coverage floor: FAILED: ${diagnosis.missing.join(', ')} have no coverage in lcov.info. ${LOWERCASE_DRIVE_HINT}`,
    );
  }
  if (diagnosis.unreached.length > 0 || diagnosis.missing.length > 0) return 1;

  const violations = checkFloors(records);
  if (violations.length > 0) {
    console.error('coverage floor: FAILED');
    for (const violation of violations) {
      console.error(formatViolation(violation));
    }
    return 1;
  }
  console.log(`coverage floor: OK (${set.length} changed files)`);
  return 0;
}

/**
 * Run `specs` on a Vitest instance, every test of them (`allTestsRun`, so the
 * coverage include adds the files no test loaded, at 0%), and say whether the
 * run failed. Any one of these fails it: a test module in the `failed` state
 * (one whose tests are all skipped on this platform reads `skipped`, which
 * Vitest passes too), an unhandled error, or a non-zero `process.exitCode`,
 * which Vitest sets without throwing for failed tests, unhandled errors and
 * threshold misses. (The exit code alone catches all three in Vitest 4.1.12, so
 * the first two clauses are the same check from the API's own results, for a
 * Vitest that stops setting it; no test can tell them apart.)
 *
 * `standalone()` comes first: `createVitest` does not set up the coverage
 * provider, and `runFiles` only calls it if it is there. `standalone` sets it
 * up, cleans the report folder, and fires the reporters' `onInit`, which prints
 * the `RUN v...` banner that review-summary reads.
 *
 * @param {any} vitest
 * @param {any[]} specs
 * @returns {Promise<boolean>}
 */
async function runSpecs(vitest, specs) {
  await vitest.standalone();
  const { testModules, unhandledErrors } = await vitest.runTestSpecifications(
    specs,
    true,
  );
  return (
    testModules.some((module) => module.state() === 'failed') ||
    unhandledErrors.length > 0 ||
    Number(process.exitCode ?? 0) !== 0
  );
}

/**
 * Select and run the tests a change reaches.
 *
 * `root` is the project root. `config` is a config file relative to it, or
 * null for Vitest's own lookup (`vite.config.ts` in the repo). `coverage` is
 * true for the app stage: then the coverage set, the threshold override, the
 * full run's second instance and the per-file floor all apply. When false (the
 * scripts stage) the coverage set is empty, nothing is collected and no floor
 * line is printed, and the selection also follows the scripts that tests spawn,
 * or is every test (`scriptsRunAllReason`).
 *
 * Instance 1 does the walk: `createVitest` with `related` set to the changed
 * files. Its options merge over the config's `test` block at `configResolved`
 * with `deepMerge`, which assigns an explicit `undefined`, so
 * `thresholds: undefined` removes every threshold key (gate-select.cli.test.mjs
 * case b pins that). `coverage.include` is the coverage set, so a run that
 * loads every test adds only the set's untested files, at 0%.
 *
 * When `decideSelection` says `run-all` (the app stage only), instance 1 closes
 * and a second instance runs every test under the config as it is: the full
 * run, thresholds and all, then the floor over the whole report.
 *
 * The exit code is 1 when the run failed (`runSpecs`) or the floor fails, and a
 * later step never lowers it. A failed run prints no coverage line: Vitest
 * writes no report after one (`reportOnFailure` is off), and every file would
 * read as missing.
 *
 * It arms an unref'd timer of the config's `teardownTimeout` after the last
 * `close()` that exits with the code, as Vitest's own CLI does (`ctx.exit()`).
 * A clean run ends on its own with its output flushed; a handle that a plugin or
 * pool worker leaves open then can't hold the gate until its hold cap.
 *
 * With `lane: 'app'`, a selection the lane does not take resolves `{ leave }`
 * in place of an exit code, with no test run. That ends with exit code 1.
 *
 * @param {object} options
 * @param {string} options.root
 * @param {string | null} options.config
 * @param {boolean} options.coverage
 * @param {string[]} options.changed Changed paths, repo-relative or absolute.
 * @param {string[]} options.extraTests Test entries the plan's rules name.
 * @param {'app' | null} [options.lane] `'app'` for an app chain in the small
 *   lane, as the plan record says.
 * @param {string} [options.stage] The Vitest stage, whose cap the lane check
 *   reads. Needed with `lane: 'app'`.
 * @returns {Promise<0 | 1 | { leave: { stage: string, reason: string } }>}
 */
export async function runGateSelect(options) {
  const opened = [];
  let code = 1;
  try {
    const result = await selectAndRun(options, opened);
    // A request to leave keeps the 1: process.exit throws on an object.
    if (typeof result === 'number') code = result;
    return result;
  } finally {
    const teardownMs =
      opened.at(-1)?.config?.teardownTimeout ?? DEFAULT_TEARDOWN_MS;
    for (const vitest of opened) await vitest.close();
    // Armed after the close, and unref'd: it fires only when something keeps
    // the process alive, and then ends it with the code.
    setTimeout(() => process.exit(code), teardownMs).unref();
  }
}

/**
 * The body of `runGateSelect`. Every Vitest instance it creates goes into
 * `opened`, so the caller closes them whichever way this ends.
 *
 * @param {Parameters<typeof runGateSelect>[0]} options
 * @param {any[]} opened
 * @returns {ReturnType<typeof runGateSelect>}
 */
async function selectAndRun(
  { root, config, coverage, changed, extraTests, lane, stage },
  opened,
) {
  const { createVitest, resolveConfig } = await import('vitest/node');
  const configFile = config ?? undefined;
  const open = async (instanceOptions) => {
    const vitest = await createVitest('test', {
      root,
      config: configFile,
      watch: false,
      ...instanceOptions,
    });
    opened.push(vitest);
    return vitest;
  };

  const repoChanged = [
    ...new Set(changed.map((file) => toRepoPath(file, root))),
  ].filter((file) => file !== null);
  const base = folderOf(root);
  const related = repoChanged.map((file) => `${base}/${file}`);

  let set = [];
  if (coverage) {
    const { vitestConfig } = await resolveConfig({ root, config: configFile });
    set = coverageSet(repoChanged, vitestConfig.coverage, root);
  }

  // Instance 1: the walk, and the usual run.
  const walker = await open({
    related,
    passWithNoTests: true,
    coverage: coverage
      ? {
          enabled: set.length > 0,
          // The provider reads each entry as a glob, twice: it matches a
          // loaded file's absolute path against it, and it globs the folder
          // for the files no test loaded. A name with `(` or `{` in it
          // matches neither way unless escaped.
          include: set.map((file) => escapePath(file)),
          thresholds: undefined,
          reportsDirectory: 'coverage',
        }
      : { enabled: false },
  });
  const idOf = (spec) => toRepoPath(spec.moduleId, root) ?? spec.moduleId;
  const all = new Map(
    (await walker.globTestSpecifications()).map((spec) => [idOf(spec), spec]),
  );
  const byGraph = new Set(
    (await walker.getRelevantTestSpecifications()).map(idOf),
  );
  const { matched, unmatched } = matchExtraTests([...all.keys()], extraTests);
  for (const entry of unmatched) {
    console.error(`gate-select: rule test ${entry} matches no test file`);
  }
  if (unmatched.length > 0) return 1;

  // The scripts stage alone (no coverage) looks further than the graph. A
  // reason to run every test skips the walk over spawned scripts, which can
  // throw on the gone file that is the reason.
  const reason = coverage ? null : scriptsRunAllReason(repoChanged, root);
  let bySpawn = new Set();
  if (!coverage && reason === null) {
    const spawnTests = [...all]
      .filter(([, spec]) => spec.project.name === SPAWN_PROJECT)
      .map(([id]) => id);
    bySpawn = new Set(
      spawnTestsReaching(root, spawnTests, repoChanged).filter(
        (id) => !byGraph.has(id),
      ),
    );
  }
  // A test counts once: by the graph, else its spawned script, else a rule.
  const byRule = matched.filter((id) => !byGraph.has(id) && !bySpawn.has(id));
  const selected =
    reason === null
      ? [...byGraph, ...bySpawn, ...byRule].sort()
      : [...all.keys()].sort();
  const counts = [`${byGraph.size} by import graph`];
  if (!coverage) counts.push(`${bySpawn.size} by spawned script`);
  counts.push(`${byRule.length} by rule`);
  const how = reason === null ? counts.join(', ') : `${reason}, so all of them`;
  const coverageText = coverage
    ? `coverage on ${set.length} changed files`
    : 'no coverage';
  console.log(
    `gate-select: ${selected.length} of ${all.size} test files selected (${how}); ${coverageText}`,
  );

  const decision = decideSelection({
    selected: selected.length,
    total: all.size,
    coverage,
    coverageSet: set,
  });
  if (lane === 'app') {
    const why = appLaneLeaveReason({
      stage,
      decision,
      runAllReason: reason,
      selected: selected.map((id) => ({
        id,
        project: all.get(id).project.name,
      })),
    });
    if (why !== null) return { leave: { stage, reason: why } };
  }
  if (decision === 'unreached') {
    for (const file of set) console.error(unreachedLine(file));
    return 1;
  }
  if (decision === 'none') {
    if (coverage) console.log(NO_COVERAGE_SET_LINE);
    return 0;
  }

  if (decision === 'run') {
    const specs = selected.map((id) => all.get(id));
    if (await runSpecs(walker, specs)) return 1;
    return coverage ? checkChangedFiles(set, root) : 0;
  }

  // run-all, which only the app stage reaches
  console.log(
    'gate-select: more than half the test files are selected, so all of them run',
  );
  await walker.close();
  const full = await open({ coverage: { enabled: true } });
  if (await runSpecs(full, await full.globTestSpecifications())) return 1;
  return checkWholeReport(root);
}
