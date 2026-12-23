// Signal 4: flaky tests.
//
// A flip is a test that failed in one run of a test command and passed on an
// identical rerun later in the same session, with nothing in between that could
// have changed the code. Two or more flips of the same test in the window make
// it flaky.
//
// "Identical" is the command less its output filters (see rerunKey): the same
// directory, environment and file list. "Nothing could have changed the code" is
// judged from the transcript: any Edit/Write call, or a shell call that looks
// like it edits or moves files or history (see MUTATING), clears every pending
// failure. It is a heuristic; examples carry both references so the owner can
// check, and it undercounts rather than overcounts.
//
// CI history (gh run list) is an extra source, passed in as data by run.mjs:
// a workflow run that went green only on a re-attempt is a CI flip.

import { excerpt, redact } from '../lib/redact.mjs';
import { change, ref } from '../lib/format.mjs';
import { newFileDiff } from '../lib/diff.mjs';
import { ctDate, ctStamp } from '../lib/time.mjs';

export const FLIP_MIN = 2;
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const DELEGATING_TOOLS = new Set(['Agent', 'Task', 'SendMessage']);

const TEST_COMMAND =
  /\b(?:vitest|pytest|playwright test|npm (?:run )?(?:test|review)(?::\w+)?|node --test|python3? -m pytest)\b/;
/** Shell calls that may change code or the commit under test. */
const MUTATING =
  /\bgit\s+(?:-C\s+\S+\s+)?(?:commit|checkout|switch|merge|rebase|apply|am|cherry-pick|reset|pull|stash|restore|revert)\b|\bsed\s+(?:-[A-Za-z]*i|--in-place)|\bperl\s+-[A-Za-z]*i|\bpatch\b|\bnpm\s+(?:install|ci|update|i)\b|<<-?\s*['"]?\w+['"]?|\b(?:rm|mv|cp)\s/;
/** The same, for a command that is itself a test run: only history and package changes before it matter. */
const MUTATING_BEFORE_TEST =
  /\bgit\s+(?:-C\s+\S+\s+)?(?:commit|checkout|switch|merge|rebase|apply|am|cherry-pick|reset|pull|stash|restore|revert)\b|\bsed\s+(?:-[A-Za-z]*i|--in-place)|\bnpm\s+(?:install|ci|update|i)\b/;
/** Shapes that count as a test id: a spec file or a pytest node id. */
const TEST_ID = /(?:\.test\.|\.spec\.|::|(?:^|[\\/])test_\w+\.py)/;

function cleanId(raw) {
  // Masked here as well as at the writers: an id is a map key and ends up in signals.json.
  return redact(raw)
    .replace(/\s+\d+ms\s*$/, '')
    .replace(/\s+\[\s.*\]\s*$/, '')
    .replace(/\s+-\s.*$/, '')
    .trim()
    .slice(0, 160);
}

/** Pull failed test ids, flaky ids (Playwright retries) and a pass marker out of one test command's output. */
export function parseTestOutput(text) {
  const failed = new Set();
  for (const m of text.matchAll(/^\s*(?:FAIL|FAILED)\s+(\S.*?)\s*$/gm)) {
    const id = cleanId(m[1]);
    if (TEST_ID.test(id) && !/^[A-Za-z]:[\\/]/.test(id)) failed.add(id);
  }
  const flaky = new Set();
  const header = /^\s*(\d+) flaky\s*$/m.exec(text);
  if (header) {
    for (const m of text
      .slice(header.index)
      .matchAll(/^\s+\[[\w-]+\]\s›\s(\S.*?)\s*$/gm))
      flaky.add(cleanId(m[1]));
  }
  const passed =
    /Tests?\s+\d+ passed|Test Files\s+\d+ passed|\b\d+ passed\b|^# pass [1-9]/m.test(
      text,
    );
  return { failed, flaky, passed };
}

/**
 * What makes two test commands "the same run": the command itself, less the
 * filters that only shape its output (`| tail`, `> log`, `2>&1`). A different
 * directory, environment or file list is a different run.
 */
export function rerunKey(command) {
  const firstStage = String(command).split(/\|(?!\|)/)[0];
  return firstStage
    .replace(/\d?>>?\s*\S+|\d?>&\d/g, ' ')
    .replace(/\b(?:time|timeout\s+\d+)\s+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const fileOf = (id) => id.split(/ > |::/)[0];

function flipsInRun(run, window) {
  const uses = new Map();
  const pending = new Map(); // test id -> { ref, ts, key }
  const flips = [];
  const inWindow = (ts) => ts >= window.start && ts < window.end;
  for (const ev of run.events) {
    if (ev.kind === 'use') {
      uses.set(ev.id, ev);
      const cmd = ev.input.command;
      // Handing work to an agent (or a teammate) means someone else may change the code
      // before the rerun: a failure in this session followed by a pass is not a flip then.
      if (EDIT_TOOLS.has(ev.name) || DELEGATING_TOOLS.has(ev.name))
        pending.clear();
      else if (SHELL_TOOLS.has(ev.name) && cmd) {
        const isTest = TEST_COMMAND.test(cmd);
        if (isTest ? MUTATING_BEFORE_TEST.test(cmd) : MUTATING.test(cmd))
          pending.clear();
      }
      continue;
    }
    if (ev.kind !== 'result') continue;
    const use = uses.get(ev.toolUseId);
    if (
      !use ||
      !SHELL_TOOLS.has(use.name) ||
      !use.input.command ||
      !TEST_COMMAND.test(use.input.command)
    )
      continue;
    const key = rerunKey(use.input.command);
    const ref = `${run.id}:${ev.line}`;
    const { failed, flaky, passed } = parseTestOutput(ev.text);
    const failedFiles = new Set([...failed].map(fileOf));
    // The runner's own retry flagged these as flaky.
    for (const id of flaky)
      if (inWindow(ev.ts))
        flips.push({
          id,
          failRef: ref,
          passRef: ref,
          ts: ev.ts,
          kind: 'retry',
        });
    for (const [id, p] of [...pending]) {
      if (p.key !== key) continue; // only an identical rerun says anything about flakiness
      if (failed.has(id) || failedFiles.has(fileOf(id))) continue; // still failing, or its file crashed: keep the first failure
      if (!passed) continue; // the run did not get as far as the tests
      pending.delete(id);
      if (inWindow(p.ts))
        flips.push({
          id,
          failRef: p.ref,
          passRef: ref,
          ts: p.ts,
          kind: 'rerun',
          minutes: Math.round((ev.ts - p.ts) / 60_000),
        });
    }
    for (const id of failed)
      if (!pending.has(id)) pending.set(id, { ref, ts: ev.ts, key });
  }
  return flips;
}

/** CI runs that went green only on a re-attempt, inside the window. */
function ciFlips(ci, window) {
  if (!ci || !ci.available) return [];
  return ci.runs
    .filter((r) => r.conclusion === 'success' && Number(r.attempt) > 1)
    .map((r) => ({
      workflow: r.workflowName,
      sha: String(r.headSha ?? '').slice(0, 8),
      attempt: r.attempt,
      ts: Date.parse(r.createdAt),
      id: r.databaseId,
    }))
    .filter((r) => r.ts >= window.start && r.ts < window.end);
}

/**
 * What the CI history leaves out, as a sentence, or null when it covers both windows. The history is asked for from
 * the start of the previous window; if gh hit its limit before reaching that far back, the older runs are missing
 * and the comparison with the previous window is not like for like. A list that did not reach the limit is
 * complete, whatever its oldest run: there was nothing earlier to return.
 */
export function ciCoverageGap(review) {
  const ci = review.ci;
  if (
    !ci?.available ||
    !ci.truncated ||
    ci.oldest === null ||
    ci.oldest <= review.windows.previous.start
  )
    return null;
  const reach =
    ci.oldest > review.windows.current.start
      ? 'even this window is only partly covered'
      : 'the previous window is only partly covered, so its count is too low to compare with';
  return `CI history reaches back only to ${ctStamp(ci.oldest)}: gh stopped at its limit of ${ci.runs} runs, so ${reach}.`;
}

/**
 * @param runs   runs from lib/transcripts.mjs
 * @param window { start, end } epoch ms; a flip belongs to the window its failure was in
 * @param opts   { ci } from lib/ci.mjs: { available, note, runs }
 */
export function flaky(runs, window, { ci = null } = {}) {
  const flips = runs.flatMap((run) => flipsInRun(run, window));
  const byTest = new Map();
  for (const f of flips) {
    const t = byTest.get(f.id) ?? { id: f.id, flips: 0, refs: [] };
    t.flips += 1;
    if (t.refs.length < 3) t.refs.push({ fail: f.failRef, pass: f.passRef });
    byTest.set(f.id, t);
  }
  const tests = [...byTest.values()].sort((a, b) => b.flips - a.flips);
  const flakyTests = tests.filter((t) => t.flips >= FLIP_MIN);
  const ciList = ciFlips(ci, window);
  return {
    signal: 'flaky',
    count: flakyTests.length,
    totalFlips: flips.length,
    belowThreshold: tests.length - flakyTests.length,
    ci: ci
      ? {
          available: ci.available,
          note: ci.note ?? null,
          flips: ciList.length,
          runs: ciList.slice(0, 5),
        }
      : {
          available: false,
          note: 'CI history was not requested',
          flips: 0,
          runs: [],
        },
    examples: flakyTests
      .slice(0, 3)
      .map((t) => ({ id: excerpt(t.id, 140), flips: t.flips, refs: t.refs })),
    all: tests,
  };
}

function render(c, p, review) {
  const lines = [];
  lines.push(
    `A test that failed, then passed on an identical rerun in the same session with no edit, git change or hand-off to an agent in between, ${FLIP_MIN} or more times. **${change(c.count, p.count)} flaky tests**; ${c.totalFlips} flips in all (${c.belowThreshold} tests flipped once; last window ${p.totalFlips} flips).`,
  );
  lines.push('');
  lines.push('### Three worst');
  lines.push('');
  if (c.examples.length === 0) lines.push('None.');
  c.examples.forEach((e, i) =>
    lines.push(
      `${i + 1}. **${e.flips} flips**, \`${e.id}\`. Failed then passed: ${e.refs.map((r) => `${ref(r.fail)} -> ${ref(r.pass)}`).join('; ')}`,
    ),
  );
  lines.push('');
  lines.push('### CI history');
  lines.push('');
  if (c.ci.available) {
    lines.push(
      `Workflow runs that went green only on a re-attempt: **${change(c.ci.flips, p.ci.flips)}**${review.ci?.seconds != null ? ` (gh run list took ${review.ci.seconds}s)` : ''}.`,
    );
    for (const r of c.ci.runs)
      lines.push(
        `- ${r.workflow} at ${r.sha}, attempt ${r.attempt}, run ${r.id}`,
      );
    const gap = ciCoverageGap(review);
    if (gap) lines.push('', `**${gap}**`);
  } else {
    lines.push(c.ci.note ?? 'Not available.');
  }
  lines.push('');
  lines.push(
    'Only reruns inside one session are seen. A test that fails for a Claude run and passes for another is not. A shell call that edits files or history (heredoc, sed -i, git commit, rm, mv, cp), or a hand-off to an agent (Agent, Task, SendMessage), clears pending failures, so this undercounts.',
  );
  lines.push('');
  return lines.join('\n');
}

const LEDGER_STUB = (tests, lastDay) =>
  [
    '---',
    'name: flaky-tests',
    'description: "Tests that failed, then passed on an identical rerun"',
    'metadata:',
    '  type: project',
    '---',
    '',
    `Tests seen to fail, then pass on an identical rerun, ${FLIP_MIN} or more times in a week (weekly review, week to ${lastDay}):`,
    '',
    ...tests.map((t) => `- \`${t.id}\`: ${t.flips} flips`),
    '',
    '**Why:** a flaky test makes a red gate ambiguous: a failure may be real or may be this.',
    '**How to apply:** <what to do when one of these fails: rerun once, or fix first>',
  ].join('\n');

/** From FLIP_MIN flips of one test: a ledger entry (a memory file) and a fix ticket for each test. */
function propose(c, p, review, ctx) {
  const tests = c.all.filter((t) => t.flips >= FLIP_MIN);
  if (tests.length === 0) {
    const ci = c.ci.flips
      ? ` ${c.ci.flips} CI run(s) went green only on a re-attempt; CI history is not tied to a test, so it proposes nothing.`
      : '';
    return {
      proposals: [],
      notes: [
        `No test flipped ${FLIP_MIN} or more times (${c.belowThreshold} flipped once), so no ledger entry is proposed.${ci}`,
      ],
    };
  }
  const target = ctx.memoryPath('project_flaky_tests.md');
  const lastDay = ctDate(review.windows.current.end - 1);
  return {
    proposals: [
      {
        id: 'flaky:ledger',
        kind: 'memory',
        action: 'create',
        target,
        title: `Record ${tests.length} flaky test${tests.length === 1 ? '' : 's'} and open a fix ticket for each`,
        why: `${tests.length} test${tests.length === 1 ? '' : 's'} failed and then passed on an identical rerun, with no edit in between, ${FLIP_MIN} or more times this window. Until fixed, a red run of ${tests.length === 1 ? 'it' : 'them'} is ambiguous.`,
        evidence: tests
          .slice(0, 5)
          .map((t) => `\`${excerpt(t.id, 140)}\`: ${t.flips} flips.`),
        refs: tests
          .slice(0, 5)
          .flatMap((t) => t.refs.flatMap((r) => [r.fail, r.pass]))
          .slice(0, 6),
        diff: newFileDiff(target, LEDGER_STUB(tests.slice(0, 5), lastDay)),
        followUp: [
          'Open a fix ticket per test, titled with the test id.',
          'Add a one-line pointer to `MEMORY.md` under "Code & data gotchas", or add the lines to an existing flaky-test memory file if there is one.',
        ],
      },
    ],
    notes: [],
  };
}

export const signal = {
  name: 'flaky',
  title: 'Flaky tests',
  run: (runs, window, ctx) => flaky(runs, window, { ci: ctx.ci }),
  render,
  propose,
  slim: (r) => ({ ...r, all: r.all.slice(0, 20) }),
};
