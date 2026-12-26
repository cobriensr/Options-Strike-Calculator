// Case table for the spec review gate's hooks and the library they share
// (_spec-review-lib.sh). Each case copies the hooks into a temp folder laid out
// like .claude/ (hooks/ + state/) and runs the copy, so the throwaway log
// is the only one written. No env var or flag redirects the real log.
// Run: node .claude/hooks/tests/spec-review-gate.test.mjs [path/to/hooks-folder]
// The optional folder holds the hooks to test (default: the folder above this
// test), so a work-in-progress copy can be tried without touching the live hooks.
// Windows paths are built with BS so no escaping can drop a backslash.
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REAL_HOOKS =
  process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..');
const BS = String.fromCharCode(92);
const winPath = (p) => p.replaceAll('/', BS);

// --- harness (shared by every phase's cases) ---------------------------------

const tempBases = [];
process.on('exit', () => {
  for (const base of tempBases) rmSync(base, { recursive: true, force: true });
});

// A temp project folder holding <root>/.claude/hooks (copies of the library and
// every spec-review-*.sh) and <root>/.claude/state. `projectDir` names the
// folder, so a name with a space can be tried. Paths use forward slashes.
function layout(projectDir = 'proj') {
  const base = mkdtempSync(join(tmpdir(), 'srg-'));
  tempBases.push(base);
  const root = join(base, projectDir).replaceAll(BS, '/');
  const hooks = `${root}/.claude/hooks`;
  mkdirSync(hooks, { recursive: true });
  mkdirSync(`${root}/.claude/state`, { recursive: true });
  const names = readdirSync(REAL_HOOKS).filter(
    (n) => n === '_spec-review-lib.sh' || /^spec-review-.*\.sh$/.test(n),
  );
  for (const n of names) copyFileSync(join(REAL_HOOKS, n), `${hooks}/${n}`);
  return { root, hooks, log: `${root}/.claude/state/spec-reviews.tsv` };
}

// Runs one copied hook. `payload` is an object (JSON.stringify'd) or a raw
// string. CLAUDE_PROJECT_DIR is lay.root unless `env` sets it; `undefined` removes it.
function runHook(lay, script, payload, env = {}) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const full = { ...process.env, CLAUDE_PROJECT_DIR: lay.root, ...env };
  for (const [k, v] of Object.entries(full))
    if (v === undefined) delete full[k];
  const t0 = Date.now();
  const r = spawnSync('bash', [`${lay.hooks}/${script}`], {
    input,
    encoding: 'utf8',
    timeout: 30_000,
    env: full,
  });
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    ms: Date.now() - t0,
  };
}

// The log's lines split on tabs; [] when there is no log.
function logLines(lay) {
  if (!existsSync(lay.log)) return [];
  return readFileSync(lay.log, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => l.split('\t'));
}

// Appends rows (arrays of six fields, or ready-made lines) to the log.
function seed(lay, rows) {
  const text = rows
    .map((r) => (Array.isArray(r) ? r.join('\t') : r) + '\n')
    .join('');
  appendFileSync(lay.log, text);
}

let failed = 0;
let total = 0;
const check = (name, want, got) => {
  total++;
  const w = JSON.stringify(want);
  const g = JSON.stringify(got);
  const ok = w === g;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: want ${w}, got ${g}`);
};

// A lib function run through a throwaway driver script in the copied hooks
// folder; the input goes in on stdin so no argument is quoted or unescaped.
function runLib(lay, mode, input, ...args) {
  const driver = `${lay.hooks}/_driver.sh`;
  if (!existsSync(driver)) {
    writeFileSync(
      driver,
      [
        'source "${BASH_SOURCE[0]%/*}/_spec-review-lib.sh" || exit 9',
        'srl_read_input; READ_RC=$?',
        'case $1 in',
        '  norm) srl_norm "$SRL_INPUT" R; printf %s "$R" ;;',
        '  keys) srl_keys "$SRL_INPUT" R; printf "%s\\n" "${R[@]}" ;;',
        '  nkeys) srl_keys "$SRL_INPUT" R; printf %s "${#R[@]}" ;;',
        '  wkeys) srl_waiver_keys "$SRL_INPUT" R; printf "%s\\n" "${R[@]}" ;;',
        '  nwkeys) srl_waiver_keys "$SRL_INPUT" R; printf %s "${#R[@]}" ;;',
        '  unesc) srl_waiver_unescape "$SRL_INPUT" R; printf %s "$R" ;;',
        '  wlist) srl_waiver_list "$SRL_INPUT" W L; for k in "${W[@]}"; do printf "W %s\\n" "$k"; done; for k in "${L[@]}"; do printf "L %s\\n" "$k"; done ;;',
        '  field) srl_field "$2" R; rc=$?; printf %s "$R"; exit $rc ;;',
        '  now) srl_now R; printf %s "$R" ;;',
        '  append) srl_append "${@:2}" ;;',
        '  stateok) srl_state_ok; exit $? ;;',
        '  readlog) srl_read_log R; printf %s "$R" ;;',
        '  input) printf %s "$SRL_INPUT"; exit $READ_RC ;; # the status srl_read_input itself returned',
        'esac',
        '',
      ].join('\n'),
    );
  }
  const r = spawnSync('bash', [driver, mode, ...args], {
    input,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, CLAUDE_PROJECT_DIR: lay.root },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

// --- the write recorder in spec-review-reminder.sh ---------------------------

const near = (epoch) => Math.abs(Number(epoch) - Date.now() / 1000) <= 5;

// The PostToolUse Write payload; the first key order is Claude Code's.
function writePayload(filePath, extra = {}) {
  return {
    session_id: 'S1',
    transcript_path: 'C:/t/s.jsonl',
    cwd: 'F:/dev/strike-calculator',
    hook_event_name: 'PostToolUse',
    tool_name: 'Write',
    tool_input: { file_path: filePath, content: 'x' },
    tool_response: { type: 'create', filePath },
    tool_use_id: 'toolu_t',
    ...extra,
  };
}

// One `write` line: epoch near now, then [event, session, agent, key, path].
function checkOneWrite(name, lay, key, path, session = 'S1') {
  const lines = logLines(lay);
  check(`${name}: one line`, 1, lines.length);
  const [epoch, ...rest] = lines[0] ?? [];
  check(`${name}: fields`, ['write', session, '-', key, path], rest);
  check(`${name}: epoch is now`, true, near(epoch));
}

const doc = (root, kind, name) => `${root}/docs/superpowers/${kind}/${name}`;

{
  const lay = layout();
  const p = doc(lay.root, 'specs', 'a.md');
  const r = runHook(lay, 'spec-review-reminder.sh', writePayload(p));
  check('spec, forward slashes: exit 0', 0, r.status);
  checkOneWrite('spec, forward slashes', lay, 'specs/a.md', p);
}

{
  const lay = layout();
  const raw = `${winPath(lay.root)}${BS}docs${BS}superpowers${BS}plans${BS}b.md`;
  const payload = writePayload(raw);
  check(
    'plan, Windows backslashes: raw JSON has doubled ones',
    true,
    JSON.stringify(payload).includes(`${BS}${BS}plans${BS}${BS}b.md`),
  );
  runHook(lay, 'spec-review-reminder.sh', payload);
  checkOneWrite(
    'plan, Windows backslashes',
    lay,
    'plans/b.md',
    doc(lay.root, 'plans', 'b.md'),
  );
}

{
  // The rest of the gate reads a doc path in any case (the pre-commit listing is :(icase), the
  // recorders lower-case before they key), so the reminder's own test must too: a Write of
  // `specs/X.MD` got neither the reminder nor a `write` line, and the Stop gate never saw it.
  for (const [name, rel, kind, key] of [
    [
      'an upper-case extension',
      'docs/superpowers/specs/X.MD',
      'spec',
      'specs/x.md',
    ],
    [
      'a mixed-case extension',
      'docs/superpowers/plans/Y.Md',
      'plan',
      'plans/y.md',
    ],
    ['upper-case folders', 'Docs/Superpowers/Specs/Z.md', 'spec', 'specs/z.md'],
  ]) {
    const lay = layout();
    const p = `${lay.root}/${rel}`;
    const r = runHook(lay, 'spec-review-reminder.sh', writePayload(p));
    check(`${name}: exit 0`, 0, r.status);
    check(
      `${name}: the reminder names the ${kind} and the path as written`,
      true,
      r.stdout.includes(`You wrote the ${kind} ${p}.`),
    );
    checkOneWrite(name, lay, key, p);
  }
  // Still not docs: another extension, another folder.
  for (const rel of [
    'docs/superpowers/specs/x.MDX',
    'docs/superpowers/other/x.MD',
    'docs/superpowers/specs/x.txt',
  ]) {
    const lay = layout();
    const r = runHook(
      lay,
      'spec-review-reminder.sh',
      writePayload(`${lay.root}/${rel}`),
    );
    check(`${rel}: no reminder, no line`, ['', []], [r.stdout, logLines(lay)]);
  }
}

{
  const lay = layout();
  const r = runHook(
    lay,
    'spec-review-reminder.sh',
    writePayload('C:/tmp/docs/superpowers/specs/c.md'),
  );
  check('spec outside the project: no line', [], logLines(lay));
  check(
    'spec outside the project: still reminded',
    true,
    /spec-reviewer agent/.test(r.stdout),
  );
}

{
  const lay = layout();
  const r = runHook(
    lay,
    'spec-review-reminder.sh',
    writePayload(doc(lay.root, 'specs', 'a.md')),
    {
      CLAUDE_PROJECT_DIR: undefined,
    },
  );
  check('CLAUDE_PROJECT_DIR unset: no line', [], logLines(lay));
  check(
    'CLAUDE_PROJECT_DIR unset: still reminded',
    true,
    /spec-reviewer agent/.test(r.stdout),
  );
  check('CLAUDE_PROJECT_DIR unset: quiet stderr', '', r.stderr);
}

{
  // A path that starts with "/" would pass a prefix test against an empty
  // project dir, so the unset, empty and "/" cases use one.
  const lay = layout();
  const p = '/work/proj/docs/superpowers/specs/a.md';
  for (const [name, dir] of [
    ['empty', ''],
    ['unset', undefined],
    ['the root', '/'],
  ]) {
    const r = runHook(lay, 'spec-review-reminder.sh', writePayload(p), {
      CLAUDE_PROJECT_DIR: dir,
    });
    check(
      `CLAUDE_PROJECT_DIR ${name}, POSIX path: exit 0`,
      [0, ''],
      [r.status, r.stderr],
    );
    check(`CLAUDE_PROJECT_DIR ${name}, POSIX path: no line`, [], logLines(lay));
  }
  runHook(lay, 'spec-review-reminder.sh', writePayload(p), {
    CLAUDE_PROJECT_DIR: '/work/proj',
  });
  checkOneWrite('POSIX path in a POSIX project dir', lay, 'specs/a.md', p);
}

{
  const lay = layout();
  const raw = [
    'F:',
    'dev',
    'strike-calculator',
    'docs',
    'superpowers',
    'specs',
    'm.md',
  ].join(BS);
  runHook(lay, 'spec-review-reminder.sh', writePayload(raw), {
    CLAUDE_PROJECT_DIR: '/f/dev/strike-calculator',
  });
  checkOneWrite(
    'project dir in MSYS form',
    lay,
    'specs/m.md',
    'F:/dev/strike-calculator/docs/superpowers/specs/m.md',
  );
}

{
  // The form "$CLAUDE_PROJECT_DIR"/.claude/hooks/... in settings.json most
  // plausibly receives on Windows: a project dir in backslashes.
  const lay = layout();
  const p = doc(lay.root, 'specs', 'bs.md');
  runHook(lay, 'spec-review-reminder.sh', writePayload(p), {
    CLAUDE_PROJECT_DIR: winPath(lay.root),
  });
  checkOneWrite('project dir in backslash form', lay, 'specs/bs.md', p);
}

{
  // Review Focus 5: the payload's drive letter and the project dir's differ in case.
  const lay = layout();
  const raw = [
    'F:',
    'dev',
    'strike-calculator',
    'docs',
    'superpowers',
    'specs',
    'k.md',
  ].join(BS);
  runHook(lay, 'spec-review-reminder.sh', writePayload(raw), {
    CLAUDE_PROJECT_DIR: 'f:/dev/strike-calculator',
  });
  checkOneWrite(
    'payload F:\\ with project dir f:/',
    lay,
    'specs/k.md',
    'F:/dev/strike-calculator/docs/superpowers/specs/k.md',
  );
}

{
  // Review Focus 2: a project folder whose path has a space.
  const lay = layout('strike calc');
  const p = doc(lay.root, 'specs', 'sp.md');
  const r = runHook(lay, 'spec-review-reminder.sh', writePayload(p));
  check('project folder with a space: exit 0', 0, r.status);
  checkOneWrite('project folder with a space', lay, 'specs/sp.md', p);
}

{
  const lay = layout();
  const p = doc(lay.root, 'specs', 'ag.md');
  runHook(
    lay,
    'spec-review-reminder.sh',
    writePayload(p, { agent_id: 'A9', agent_type: 'general-purpose' }),
  );
  checkOneWrite('a subagent Write', lay, 'specs/ag.md', p);
}

{
  // The written content holds a session_id of its own. In the raw JSON its
  // quotes are escaped, so it can't match; tool_input comes first here so a
  // regex that did match would find the decoy before the real one.
  const lay = layout();
  const p = doc(lay.root, 'specs', 'evil.md');
  const payload = {
    tool_name: 'Write',
    tool_input: {
      content: '{"session_id": "EVIL", "file_path": "x"}',
      file_path: p,
    },
    session_id: 'S1',
  };
  runHook(lay, 'spec-review-reminder.sh', payload);
  checkOneWrite('session_id inside the content', lay, 'specs/evil.md', p);
}

{
  // Review Focus 4: five times this repo's longest spec. The real Write response
  // can echo the content too, so the payload carries it twice (about 600 KB).
  const lay = layout();
  const p = doc(lay.root, 'specs', 'big.md');
  const line = `A "quoted" line with a backslash ${BS} and F:${BS}dev${BS}x.md and a tab\there.\n`;
  const content = line.repeat(Math.ceil(300_000 / line.length));
  const payload = {
    ...writePayload(p),
    tool_input: { file_path: p, content },
    tool_response: { type: 'create', filePath: p, content },
  };
  const r = runHook(lay, 'spec-review-reminder.sh', payload);
  check('300 KB content, echoed in the response: exit 0', 0, r.status);
  check('300 KB content, echoed in the response: under 5 s', true, r.ms < 5000);
  console.log(`     (300 KB content, echoed in the response, took ${r.ms} ms)`);
  checkOneWrite(
    '300 KB content, echoed in the response',
    lay,
    'specs/big.md',
    p,
  );
}

{
  const lay = layout();
  rmdirSync(`${lay.root}/.claude/state`);
  const r = runHook(
    lay,
    'spec-review-reminder.sh',
    writePayload(doc(lay.root, 'specs', 'a.md')),
  );
  check('no state folder: exit 0', 0, r.status);
  check('no state folder: no log', false, existsSync(lay.log));
  check(
    'no state folder: stderr names the folder',
    true,
    r.stderr.includes('spec-review gate: no state folder at ') &&
      r.stderr.includes('state'),
  );
  check(
    'no state folder: still reminded',
    true,
    /spec-reviewer agent/.test(r.stdout),
  );
}

{
  // A hook copied without the library beside it fails open and says why, so
  // every hook of this gate can keep that behaviour.
  const lay = layout();
  rmSync(`${lay.hooks}/_spec-review-lib.sh`);
  const r = runHook(
    lay,
    'spec-review-reminder.sh',
    writePayload(doc(lay.root, 'specs', 'a.md')),
  );
  check('library missing: exit 0', 0, r.status);
  check('library missing: no log', false, existsSync(lay.log));
  check(
    'library missing: stderr names the hooks folder',
    true,
    r.stderr.includes(`spec-review gate: library missing at ${lay.hooks}`),
  );
}

{
  // The log path is a directory, so the append fails: the hook still exits 0 and
  // still prints the reminder. srl_append returns 1 then, against 0 for a
  // missing state folder; the Stop gate (which writes block and release lines)
  // must treat a failed write as a failure of its own.
  const lay = layout();
  mkdirSync(lay.log);
  const r = runHook(
    lay,
    'spec-review-reminder.sh',
    writePayload(doc(lay.root, 'specs', 'a.md')),
  );
  check('log path is a directory: exit 0', 0, r.status);
  check(
    'log path is a directory: still reminded',
    true,
    /spec-reviewer agent/.test(r.stdout),
  );
  check(
    'log path is a directory: stderr says why',
    true,
    /spec-reviews\.tsv/.test(r.stderr),
  );
}

{
  // The reminder's stdout is the same additionalContext JSON as before the log.
  const lay = layout();
  const expected = (kind, p, brief) => ({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: `You wrote the ${kind} ${p}. Before the owner reads it, dispatch the spec-reviewer agent (model opus) with only ${brief}, not your own reasoning, then settle its findings as CLAUDE.md "Plan First" says. If this ${kind} already had its review in this session and this Write didn't change the design, no new review is needed. A subagent without the Agent tool: say in your report that this ${kind} still needs its review.`,
    },
  });
  const sp = doc(lay.root, 'specs', 'out.md');
  const pp = doc(lay.root, 'plans', 'out.md');
  const a = runHook(lay, 'spec-review-reminder.sh', writePayload(sp));
  const b = runHook(lay, 'spec-review-reminder.sh', writePayload(pp));
  check(
    'reminder stdout, spec',
    expected('spec', sp, "the spec's path"),
    JSON.parse(a.stdout),
  );
  check(
    'reminder stdout, plan',
    expected(
      'plan',
      pp,
      "the plan's path and the path of the spec it implements",
    ),
    JSON.parse(b.stdout),
  );
}

{
  // Cases the recorder must leave alone.
  const lay = layout();
  const run = (p, extra) =>
    runHook(lay, 'spec-review-reminder.sh', writePayload(p, extra));
  run(`${lay.root}/docs/tmp/report.md`);
  check('a docs/tmp report: no line', [], logLines(lay));
  run(doc(lay.root, 'specs', 'sub/nested.md'));
  check('a nested spec path: no line', [], logLines(lay));
  run(doc(lay.root, 'specs', 'has space.md'));
  check('a file name with a space: no line', [], logLines(lay));
  // The folder is a prefix of the project dir's name, not a parent of the file.
  runHook(
    lay,
    'spec-review-reminder.sh',
    writePayload('F:/dev/strike-calculator/docs/superpowers/specs/p.md'),
    {
      CLAUDE_PROJECT_DIR: 'F:/dev/strike',
    },
  );
  check('project dir is a name prefix of the path: no line', [], logLines(lay));
  run(doc(lay.root, 'specs', 'nosession.md'), { session_id: undefined });
  check('no session_id: no line', [], logLines(lay));
  run(doc(lay.root, 'specs', 'emptysession.md'), { session_id: '' });
  check('empty session_id: no line', [], logLines(lay));
}

{
  const lay = layout();
  const p = doc(lay.root, 'specs', 'Mixed-Case.md');
  runHook(lay, 'spec-review-reminder.sh', writePayload(p), {
    CLAUDE_PROJECT_DIR: `${lay.root}/`,
  });
  checkOneWrite(
    'upper-case file name, project dir with a trailing slash',
    lay,
    'specs/mixed-case.md',
    p,
  );
}

{
  // Appends: two Writes leave two lines, in order.
  const lay = layout();
  runHook(
    lay,
    'spec-review-reminder.sh',
    writePayload(doc(lay.root, 'specs', 'one.md')),
  );
  runHook(
    lay,
    'spec-review-reminder.sh',
    writePayload(doc(lay.root, 'plans', 'two.md'), { session_id: 'S2' }),
  );
  check(
    'two Writes: keys and sessions in order',
    [
      ['S1', 'specs/one.md'],
      ['S2', 'plans/two.md'],
    ],
    logLines(lay).map((l) => [l[2], l[4]]),
  );
}

// --- the library (_spec-review-lib.sh) ----------------------------------------

{
  const lay = layout();
  const norm = (s) => runLib(lay, 'norm', s).stdout;
  check(
    'norm: doubled backslashes',
    'f:/dev/x',
    norm(`F:${BS}${BS}dev${BS}${BS}x`),
  );
  check('norm: single backslashes', 'f:/dev/x', norm(`F:${BS}dev${BS}x`));
  check('norm: MSYS drive', 'f:/dev/x', norm('/f/dev/x'));
  check('norm: MSYS drive, upper case', 'f:/dev/x', norm('/F/dev/x'));
  check(
    'norm: a two-letter first folder is not a drive',
    '/fo/dev',
    norm('/fo/dev'),
  );
  check(
    'norm: relative path',
    'docs/superpowers/specs/a.md',
    norm('docs/superpowers/specs/A.md'),
  );
  check(
    'norm: space kept',
    'f:/strike calc/a.md',
    norm(`F:${BS}${BS}strike calc${BS}${BS}a.md`),
  );

  const keys = (s) => runLib(lay, 'keys', s).stdout.split('\n').filter(Boolean);
  const text = [
    `see F:${BS}${BS}dev${BS}${BS}x${BS}${BS}docs${BS}${BS}superpowers${BS}${BS}specs${BS}${BS}A.md,`,
    'and docs/superpowers/plans/b.md then docs/superpowers/specs/a.md again',
  ].join(' ');
  check(
    'keys: first-seen order, deduplicated, lower case',
    ['specs/a.md', 'plans/b.md'],
    keys(text),
  );
  check(
    'keys: a path at the start of a line after a JSON \\n',
    ['specs/x.md'],
    keys(`prompt:${BS}ndocs/superpowers/specs/x.md`),
  );
  check(
    'keys: a relative path',
    ['plans/r.md'],
    keys('docs/superpowers/plans/r.md'),
  );
  check(
    'keys: a doc outside specs and plans',
    [],
    keys('docs/superpowers/README.md docs/tmp/a.md'),
  );
  check(
    'keys: a path without docs/ is no key',
    [],
    keys('superpowers/specs/x.md and /specs/y.md'),
  );
  // The name must end at .md: a longer run of name characters is another file.
  check('keys: foo.mdx is no key', [], keys('docs/superpowers/specs/foo.mdx'));
  check(
    'keys: foo.md.bak is no key',
    [],
    keys('docs/superpowers/specs/foo.md.bak'),
  );
  check(
    'keys: foo.md-old is no key',
    [],
    keys('docs/superpowers/plans/foo.md-old'),
  );
  check('keys: foo.md2 is no key', [], keys('docs/superpowers/plans/foo.md2'));
  check(
    'keys: a doc after a rejected one is still found',
    ['plans/ok.md'],
    keys('docs/superpowers/specs/foo.mdx docs/superpowers/plans/ok.md'),
  );
  check('keys: a bare .md is no key', [], keys('docs/superpowers/specs/.md'));
  check(
    'keys: a name may contain .md',
    ['specs/x.md.md'],
    keys('docs/superpowers/specs/x.md.md'),
  );
  check(
    'keys: a sentence period is not part of the name',
    ['specs/foo.md'],
    keys('Review docs/superpowers/specs/foo.md.'),
  );
  check(
    'keys: punctuation after the name',
    ['specs/a.md', 'plans/b.md', 'specs/c.md'],
    keys(
      '(docs/superpowers/specs/a.md), "docs/superpowers/plans/b.md", docs/superpowers/specs/c.md;',
    ),
  );
  check(
    'keys: a nested name is no key',
    [],
    keys('docs/superpowers/specs/sub/x.md'),
  );
  check(
    'keys: a name with a space is no key',
    [],
    keys('docs/superpowers/specs/a b.md'),
  );
  check(
    'keys: none leaves an empty array',
    '0',
    runLib(lay, 'nkeys', 'nothing here').stdout,
  );
  check(
    'keys: a real newline between two docs',
    ['specs/a.md', 'plans/b.md'],
    keys('docs/superpowers/specs/a.md\ndocs/superpowers/plans/b.md\n'),
  );
  {
    // The text is searched once, not once per character: 100 KB took 5.7 s before
    // and 200 KB about 30 s, against well under 1 s now. The size and the bound
    // leave room for a loaded box (a spike of 5x would not trip the bound).
    const filler =
      'A "quoted" sentence with a backslash and a tab\there, and no doc.\n';
    const big = `docs/superpowers/specs/first.md ${filler.repeat(Math.ceil(200_000 / filler.length))}docs/superpowers/plans/last.md`;
    const t0 = Date.now();
    const out = runLib(lay, 'keys', big).stdout.split('\n').filter(Boolean);
    const ms = Date.now() - t0;
    check(
      'keys: a 200 KB text, first and last doc found',
      ['specs/first.md', 'plans/last.md'],
      out,
    );
    check('keys: a 200 KB text, under 5 s', true, ms < 5000);
    console.log(`     (keys on 200 KB took ${ms} ms)`);
  }

  const field = (s, name) => runLib(lay, 'field', s, name);
  const f1 = field(
    '{"a": "x", "session_id" : "S\\"1", "session_id": "later"}',
    'session_id',
  );
  check(
    'field: first match, still escaped',
    ['S\\"1', 0],
    [f1.stdout, f1.status],
  );
  const f2 = field(
    '{"tool_input": {"content": "{\\"session_id\\": \\"EVIL\\"}"}}',
    'session_id',
  );
  check(
    'field: a key inside a string value is not found',
    [1, ''],
    [f2.status, f2.stdout],
  );
  const f3 = field('{"x": 1}', 'file_path');
  check('field: absent returns 1', 1, f3.status);

  const now = runLib(lay, 'now', '').stdout;
  check('now: epoch seconds', true, /^\d+$/.test(now) && near(now));

  runLib(lay, 'append', '', 'write', 'S1', '-', 'specs/a.md');
  const [epoch, ...rest] = logLines(lay)[0] ?? [];
  check(
    'append: a missing field is "-"',
    ['write', 'S1', '-', 'specs/a.md', '-'],
    rest,
  );
  check('append: epoch is now', true, near(epoch));
  runLib(lay, 'append', '', 'done', '', 'A1', '', '');
  check(
    'append: empty fields are "-"',
    ['done', '-', 'A1', '-', '-'],
    logLines(lay)[1]?.slice(1),
  );
}

{
  // Reading the whole log back: seed() writes what logLines() parses.
  const lay = layout();
  seed(lay, [
    ['1', 'write', 'S1', '-', 'specs/a.md', 'F:/x/a.md'],
    '2\tdone\t-\tA1\t-\t-',
  ]);
  check(
    'seed and logLines round trip',
    [
      ['1', 'write', 'S1', '-', 'specs/a.md', 'F:/x/a.md'],
      ['2', 'done', '-', 'A1', '-', '-'],
    ],
    logLines(lay),
  );
}

{
  // srl_append's status: 0 when there is no state folder (a quiet no-op), 1 when
  // the write itself fails. A caller that writes block lines must tell them apart.
  const bad = layout();
  mkdirSync(bad.log);
  const failed1 = runLib(bad, 'append', '', 'block', 'S1', '-', 'specs/a.md');
  check('append: a failed write returns 1', 1, failed1.status);
  const none = layout();
  rmdirSync(`${none.root}/.claude/state`);
  const missing = runLib(none, 'append', '', 'block', 'S1', '-', 'specs/a.md');
  check(
    'append: a missing state folder returns 0',
    [0, true],
    [missing.status, missing.stderr.includes('no state folder')],
  );
  // A log that is a directory is not read (a read of it would add a "read error"
  // line to the redirect's own message, which names the log).
  check(
    'append: a failed write says so once, naming the log, with no read error',
    [1, true],
    [
      failed1.stderr.split('\n').filter(Boolean).length,
      /spec-reviews\.tsv/.test(failed1.stderr) &&
        !/read error/.test(failed1.stderr),
    ],
  );
}

{
  // srl_state_ok: 0 when the state folder exists; otherwise its message on stderr and
  // 1. srl_append (which then returns 0), the TeammateIdle lookup and the Stop gate
  // share it, so the wording is in one place.
  const lay = layout();
  const here = runLib(lay, 'stateok', '');
  check(
    'state_ok: the folder exists: 0, quiet',
    [0, ''],
    [here.status, here.stderr],
  );
  rmdirSync(`${lay.root}/.claude/state`);
  const gone = runLib(lay, 'stateok', '');
  check(
    'state_ok: the folder is missing: 1 and its message',
    [1, `spec-review gate: no state folder at ${lay.hooks}/../state\n`],
    [gone.status, gone.stderr],
  );
  check('state_ok: the message goes to stderr only', '', gone.stdout);
}

{
  // srl_read_log: the whole log, bytes as they are (a hand-edited log can lack its
  // final newline or end its lines in CRLF); '' for a missing log, an empty one
  // and a directory, with nothing on stderr.
  const lay = layout();
  const read = () => runLib(lay, 'readlog', '');
  const none = read();
  check('read_log: no log yet', ['', ''], [none.stdout, none.stderr]);
  writeFileSync(lay.log, '');
  check('read_log: an empty log', '', read().stdout);
  const raw = `1\tstart\tS1\tA1\tspecs/a.md\t-\r\n2\tdone\tS1\tA1\t-\t-`;
  writeFileSync(lay.log, raw);
  check('read_log: CRLF and no final newline, as they are', raw, read().stdout);
  rmSync(lay.log);
  mkdirSync(lay.log);
  const dir = read();
  check(
    'read_log: a directory: empty, quiet',
    ['', ''],
    [dir.stdout, dir.stderr],
  );
}

{
  // srl_read_input: all of stdin, byte for byte, into SRL_INPUT; '' for no input. Every
  // hook reads its payload through it, so a payload of 1 MB must come in one block, not a
  // byte at a time (the times are in the comment above the Stop gate's timing cases). The
  // status checked is srl_read_input's own, which the driver keeps: it is 0 at end of input.
  const lay = layout();
  const input = (s) => runLib(lay, 'input', s);
  const empty = input('');
  check(
    'read_input: no input: empty, status 0, quiet',
    ['', 0, ''],
    [empty.stdout, empty.status, empty.stderr],
  );
  const texts = [
    ['a JSON line', '{"session_id": "S1", "a": "x\\ny"}'],
    ['a final newline and trailing spaces', '{"a": 1}\n  \n'],
    ['CRLF line ends', 'one\r\ntwo\r\n'],
    ['leading and trailing whitespace', '  \t padded \t  '],
    [
      'backslashes and quotes, as they are',
      `{"p": "F:${BS}${BS}dev${BS}${BS}x", "q": "a ${BS}"b${BS}" c"}`,
    ],
    ['non-ASCII text', 'Fertig é日本語 😀 done'],
    ['a payload that starts with a dash', '-n -e x'],
  ];
  for (const [name, text] of texts) {
    const r = input(text);
    check(
      `read_input: ${name}, byte for byte`,
      [text, 0, ''],
      [r.stdout, r.status, r.stderr],
    );
  }
  const big = 'word '.repeat(200_000);
  const t0 = Date.now();
  const bigRun = input(big);
  const ms = Date.now() - t0;
  check('read_input: 1 MB, byte for byte', big.length, bigRun.stdout.length);
  check(
    'read_input: 1 MB, under 0.8 s (in one block, not a byte at a time)',
    true,
    ms < 800,
  );
  console.log(`     (srl_read_input on 1 MB took ${ms} ms)`);
}

{
  // srl_append starts its line with a newline when the log's last byte isn't one
  // (a hand-edited log can lose its final newline), so the last line is left as
  // it was; a log that ends in a newline, a CRLF log and an empty or missing log
  // get no extra newline.
  const lay = layout();
  const last = '1\twrite\tS1\t-\tspecs/a.md\tF:/x/a.md';
  const append = () => runLib(lay, 'append', '', 'done', 'S1', 'A1');
  const added = (before) => {
    const text = readFileSync(lay.log, 'utf8');
    return text.startsWith(before) ? text.slice(before.length) : null;
  };
  const lineAfter = /^\d+\tdone\tS1\tA1\t-\t-\n$/;
  const lineAfterNewline = /^\n\d+\tdone\tS1\tA1\t-\t-\n$/;
  append();
  check(
    'append: no log yet: the line alone',
    true,
    lineAfter.test(added('') ?? 'old text changed'),
  );
  const cases = [
    ['an empty log', '', lineAfter],
    ['a log ending in a newline', `${last}\n`, lineAfter],
    ['a CRLF log', `${last}\r\n`, lineAfter],
    ['a log with no final newline', last, lineAfterNewline],
    [
      'a log whose last line is cut mid-field',
      '1\twrite\tS1\t-\tspe',
      lineAfterNewline,
    ],
  ];
  for (const [name, before, want] of cases) {
    writeFileSync(lay.log, before);
    const r = append();
    check(`append, ${name}: status 0, quiet`, [0, ''], [r.status, r.stderr]);
    check(
      `append, ${name}: the old text is kept and the new line follows`,
      true,
      want.test(added(before) ?? 'old text changed'),
    );
  }
}

// --- the reviewer recorder (spec-review-record.sh) ----------------------------

const REC = 'spec-review-record.sh';
// The log's lines without their epoch: [event, session, agent, key, path].
const body = (lay) => logLines(lay).map((l) => l.slice(1));
const startLine = (key, agent = 'A1', session = 'S1') => [
  'start',
  session,
  agent,
  key,
  '-',
];
const winDoc = (kind, name) =>
  ['F:', 'dev', 'strike-calculator', 'docs', 'superpowers', kind, name].join(
    BS,
  );

// The PostToolUse payload of an async Agent call, in the probed shape:
// tool_input {subagent_type, prompt}, tool_response {isAsync, status, agentId, prompt}.
// `agentId: null` leaves it out of the response.
function agentPayload(
  prompt,
  { type = 'spec-reviewer', agentId = 'A1', ...extra } = {},
) {
  return {
    session_id: 'S1',
    transcript_path: 'C:/t/s.jsonl',
    cwd: 'F:/dev/strike-calculator',
    hook_event_name: 'PostToolUse',
    tool_name: 'Agent',
    tool_input: {
      description: 'Review the spec',
      subagent_type: type,
      model: 'opus',
      prompt,
    },
    tool_response: {
      isAsync: true,
      status: 'async_launched',
      ...(agentId === null ? {} : { agentId }),
      description: 'Review the spec',
      prompt,
    },
    tool_use_id: 'toolu_t',
    ...extra,
  };
}

// The SubagentStop payload, its top-level keys in the order the 2026-11-21 probe
// saw (Claude Code 2.1.330): agent_id and agent_type come before background_tasks.
// `order: 'tasks-first'` puts background_tasks ahead of both; 'id-after' and
// 'type-after' move only that one key behind it. `message` adds a
// last_assistant_message after agent_transcript_path (`messageFirst` puts it
// before agent_id instead).
function stopPayload({
  type = 'spec-reviewer',
  agentId = 'A1',
  tasks,
  order = 'probe',
  message,
  messageFirst = false,
  ...extra
} = {}) {
  const top = {
    session_id: 'S1',
    transcript_path: 'C:/t/s.jsonl',
    cwd: 'F:/dev/strike-calculator',
    scratchpad_dir: 'C:/t/scratch',
    prompt_id: 'p1',
    permission_mode: 'default',
  };
  const who = {
    ...(agentId === null ? {} : { agent_id: agentId }),
    ...(type === null ? {} : { agent_type: type }),
  };
  const common = {
    effort: 'high',
    hook_event_name: 'SubagentStop',
    stop_hook_active: false,
    agent_transcript_path: 'C:/t/agent-A1.jsonl',
  };
  const note = message === undefined ? {} : { last_assistant_message: message };
  const bg = {
    background_tasks: tasks ?? [
      {
        id: agentId ?? 'A0',
        type: 'subagent',
        status: 'running',
        description: 'Review',
        ...(type === null ? {} : { agent_type: type }),
      },
    ],
  };
  if (order === 'tasks-first')
    return {
      ...top,
      ...bg,
      ...who,
      ...common,
      ...note,
      session_crons: [],
      ...extra,
    };
  if (order === 'id-after')
    return {
      ...top,
      ...(type === null ? {} : { agent_type: type }),
      ...bg,
      ...(agentId === null ? {} : { agent_id: agentId }),
      ...common,
      ...note,
      session_crons: [],
      ...extra,
    };
  if (order === 'type-after')
    return {
      ...top,
      ...(agentId === null ? {} : { agent_id: agentId }),
      ...bg,
      ...(type === null ? {} : { agent_type: type }),
      ...common,
      ...note,
      session_crons: [],
      ...extra,
    };
  return {
    ...top,
    ...(messageFirst ? note : {}),
    ...who,
    ...common,
    ...(messageFirst ? {} : note),
    ...bg,
    session_crons: [],
    ...extra,
  };
}

// One recorder run in a fresh layout: exit 0 always, then the log's lines, then
// stderr: empty unless `stderr` is a RegExp it must match. `env` goes to runHook.
function recordCase(name, payload, want, { env, stderr = '' } = {}) {
  const lay = layout();
  const r = runHook(lay, REC, payload, env);
  check(`${name}: exit 0`, 0, r.status);
  check(`${name}: lines`, want, body(lay));
  if (stderr instanceof RegExp)
    check(`${name}: stderr`, true, stderr.test(r.stderr));
  else check(`${name}: quiet`, stderr, r.stderr);
  return { lay, r };
}

{
  const { lay } = recordCase(
    'start, brief names a spec by a Windows path',
    agentPayload(`Review ${winDoc('specs', 'x.md')} please.`),
    [startLine('specs/x.md')],
  );
  check('start: epoch is now', true, near(logLines(lay)[0]?.[0]));
}
recordCase(
  'start, relative path',
  agentPayload('Review docs/superpowers/specs/x.md'),
  [startLine('specs/x.md')],
);
recordCase(
  'start, path starts a line',
  agentPayload('Review this doc:\ndocs/superpowers/specs/x.md\nThanks.'),
  [startLine('specs/x.md')],
);
recordCase(
  'start, two specs',
  agentPayload('docs/superpowers/specs/a.md and docs/superpowers/specs/b.md'),
  [startLine('specs/a.md'), startLine('specs/b.md')],
);
recordCase(
  'start, the same spec twice',
  agentPayload(
    `${winDoc('specs', 'x.md')} and again docs/superpowers/specs/X.md`,
  ),
  [startLine('specs/x.md')],
);
recordCase(
  'start, a plan and its spec: only the plan',
  agentPayload(
    'Review docs/superpowers/plans/p.md. It implements docs/superpowers/specs/s.md.',
  ),
  [startLine('plans/p.md')],
);
recordCase(
  'start, the spec named before its plan: only the plan',
  agentPayload(
    'Spec docs/superpowers/specs/s.md, plan docs/superpowers/plans/p.md',
  ),
  [startLine('plans/p.md')],
);
recordCase(
  'start, two plans and a spec: both plans',
  agentPayload(
    'docs/superpowers/plans/p.md docs/superpowers/specs/s.md docs/superpowers/plans/q.md',
  ),
  [startLine('plans/p.md'), startLine('plans/q.md')],
);
recordCase(
  'start, no doc in the brief',
  agentPayload('Review the design and report.'),
  [],
);
recordCase(
  'start, a doc outside specs and plans',
  agentPayload('Review docs/tmp/report.md and docs/superpowers/README.md'),
  [],
);
recordCase(
  'start, a different subagent_type',
  agentPayload('docs/superpowers/specs/x.md', { type: 'general-purpose' }),
  [],
);
recordCase(
  'start, a longer subagent_type',
  agentPayload('docs/superpowers/specs/x.md', { type: 'spec-reviewer-2' }),
  [],
);
recordCase(
  'start, no agentId',
  agentPayload('docs/superpowers/specs/x.md', { agentId: null }),
  [],
);
recordCase(
  'start, empty agentId',
  agentPayload('docs/superpowers/specs/x.md', { agentId: '' }),
  [],
);
recordCase(
  'start, no tool_input.prompt',
  {
    ...agentPayload('x'),
    tool_input: { subagent_type: 'spec-reviewer' },
    tool_response: { agentId: 'A1' },
  },
  [],
);

{
  // "subagent_type": "spec-reviewer" with spaces, and pretty-printed JSON throughout.
  const payload = agentPayload('Review docs/superpowers/specs/x.md');
  recordCase('start, pretty-printed JSON', JSON.stringify(payload, null, 2), [
    startLine('specs/x.md'),
  ]);
  const odd = JSON.stringify(payload)
    .replace(
      '"subagent_type":"spec-reviewer"',
      '"subagent_type" :\t"spec-reviewer"',
    )
    .replace('"agentId":"A1"', '"agentId" : "A1"');
  check(
    'start, odd spacing: the replacements applied',
    true,
    odd.includes('"subagent_type" :\t"spec-reviewer"') &&
      odd.includes('"agentId" : "A1"'),
  );
  recordCase('start, odd spacing around the colon', odd, [
    startLine('specs/x.md'),
  ]);
}

recordCase(
  'start, a general-purpose agent whose brief quotes spec-reviewer',
  agentPayload(
    'Copy "subagent_type": "spec-reviewer" and docs/superpowers/specs/x.md',
    { type: 'general-purpose' },
  ),
  [],
);
recordCase(
  'start, ids quoted in the brief are not the real ones',
  agentPayload(
    'Decoys: {"agentId": "EVIL", "session_id": "EVIL", "hook_event_name": "SubagentStop"} docs/superpowers/specs/x.md',
  ),
  [startLine('specs/x.md')],
);
recordCase(
  'start, foreground shape: only the brief names keys',
  {
    ...agentPayload('Review docs/superpowers/specs/x.md'),
    tool_response: {
      status: 'completed',
      agentId: 'A1',
      content: [
        {
          type: 'text',
          text: 'Findings in docs/superpowers/specs/other.md and docs/superpowers/plans/q.md.',
        },
      ],
      totalDurationMs: 1000,
    },
  },
  [startLine('specs/x.md')],
);
recordCase(
  'start, no session_id: recorded against "-"',
  agentPayload('docs/superpowers/specs/x.md', { session_id: undefined }),
  [startLine('specs/x.md', 'A1', '-')],
);
recordCase(
  'start, a later session id',
  agentPayload('docs/superpowers/specs/x.md', { session_id: 'S7' }),
  [startLine('specs/x.md', 'A1', 'S7')],
);

{
  // A 100 KB brief with its doc at the end: the string match still reaches it.
  const filler =
    'A "quoted" sentence with a backslash \\ in it, and a tab\there.\n';
  const brief = `${filler.repeat(Math.ceil(100_000 / filler.length))}Review docs/superpowers/specs/last.md`;
  const { r } = recordCase('start, 100 KB brief', agentPayload(brief), [
    startLine('specs/last.md'),
  ]);
  check('start, 100 KB brief: under 5 s', true, r.ms < 5000);
  console.log(`     (100 KB brief took ${r.ms} ms)`);
}

recordCase('done, a spec-reviewer ends', stopPayload(), [
  ['done', 'S1', 'A1', '-', '-'],
]);
recordCase(
  'done, pretty-printed JSON',
  JSON.stringify(stopPayload(), null, 2),
  [['done', 'S1', 'A1', '-', '-']],
);
recordCase('done, an Explore agent', stopPayload({ type: 'Explore' }), []);
recordCase(
  'done, an Explore agent with a spec-reviewer in background_tasks',
  stopPayload({
    type: 'Explore',
    agentId: 'E1',
    tasks: [
      {
        id: 'A1',
        type: 'subagent',
        status: 'running',
        description: 'Review',
        agent_type: 'spec-reviewer',
      },
    ],
  }),
  [],
);
recordCase('done, an empty agent_type', stopPayload({ type: '' }), []);
recordCase('done, no agent_type', stopPayload({ type: null }), []);
recordCase(
  'done, a longer agent_type',
  stopPayload({ type: 'spec-reviewer-2' }),
  [],
);
recordCase('done, no agent_id', stopPayload({ agentId: null }), []);
recordCase('done, empty agent_id', stopPayload({ agentId: '' }), []);
recordCase(
  'done, no session_id: still recorded, against "-"',
  stopPayload({ session_id: undefined }),
  [['done', '-', 'A1', '-', '-']],
);

{
  // agent_type and agent_id are read only from the text before the first
  // "background_tasks" key, whose entries describe other agents.
  // The large-message case: on a box under heavy load (2026-11-22) the regex cut
  // took 2.6 s for 1 MB of message and the old ${FULL%%...*} cut over 30 s (600 KB:
  // 1.6 s against 12.9 s). The bound sits between them, so the old cut fails it
  // whenever the box is about as loaded as then, and the new one passes with a
  // 3x slower box. Both sides grow with load; only the old one grows with the square of the size.
  const BIG_MESSAGE = 1_000_000; // bytes of message text before JSON escaping
  const BIG_BOUND_MS = 8_000;
  const done = [['done', 'S1', 'A1', '-', '-']];
  const other = {
    id: 'B2',
    type: 'subagent',
    status: 'running',
    description: 'Explore',
    agent_type: 'Explore',
  };
  recordCase(
    'done, another agent listed in background_tasks',
    stopPayload({ tasks: [other] }),
    done,
  );
  recordCase(
    'done, an entry with its own agent_id and agent_type keys',
    stopPayload({ tasks: [{ ...other, agent_id: 'B2' }] }),
    done,
  );

  // If Claude Code moves background_tasks ahead of a top-level field, the text
  // before it lacks that key while the whole payload has it: name the key(s),
  // record nothing, rather than take an entry's value.
  const moved = (names) =>
    new RegExp(
      `SubagentStop field order changed \\(${names} after background_tasks\\); no done recorded`,
    );
  recordCase(
    'done, background_tasks first: nothing recorded, both keys named',
    stopPayload({ order: 'tasks-first', tasks: [other] }),
    [],
    { stderr: moved('agent_id, agent_type') },
  );
  recordCase(
    'done, background_tasks first, the entry a spec-reviewer: still nothing recorded',
    stopPayload({
      order: 'tasks-first',
      tasks: [{ ...other, id: 'B3', agent_type: 'spec-reviewer' }],
    }),
    [],
    { stderr: moved('agent_id, agent_type') },
  );
  recordCase(
    'done, only agent_id moved behind background_tasks: nothing recorded, agent_id named',
    stopPayload({ order: 'id-after' }),
    [],
    { stderr: moved('agent_id') },
  );
  recordCase(
    'done, only agent_type moved behind background_tasks: nothing recorded, agent_type named',
    stopPayload({ order: 'type-after' }),
    [],
    { stderr: moved('agent_type') },
  );
  recordCase(
    'done, only agent_type moved, the entry a spec-reviewer too: nothing recorded',
    stopPayload({
      order: 'type-after',
      tasks: [{ ...other, agent_type: 'spec-reviewer' }],
    }),
    [],
    { stderr: moved('agent_type') },
  );
  recordCase(
    'done, no top-level agent_id but an entry has one: nothing recorded, agent_id named',
    stopPayload({ agentId: null, tasks: [{ ...other, agent_id: 'B2' }] }),
    [],
    { stderr: moved('agent_id') },
  );
  recordCase(
    'done, no top-level agent_type but an entry has one: nothing recorded, agent_type named',
    stopPayload({ type: null, tasks: [other] }),
    [],
    { stderr: moved('agent_type') },
  );

  // A last_assistant_message quoting both keys holds them with escaped quotes
  // (\"background_tasks\"), which neither the cut nor the field reads can match.
  const note =
    'Checked "background_tasks" in the log and {"agent_id": "Z9", "agent_type": "Explore"}.';
  const raw = JSON.stringify(stopPayload({ message: note }));
  check(
    'done, the quoted message holds escaped keys in the raw JSON',
    true,
    raw.includes(`${BS}"background_tasks${BS}"`) &&
      raw.includes(`${BS}"agent_id${BS}": ${BS}"Z9${BS}"`),
  );
  recordCase(
    'done, last_assistant_message quoting background_tasks and an agent_id',
    stopPayload({ message: note }),
    done,
  );
  recordCase(
    'done, the same message ahead of agent_id',
    stopPayload({ message: note, messageFirst: true }),
    done,
  );
  // The quoted keys must not pass for a moved one either: no top-level agent_type
  // and no entry with one, only the message quoting it: nothing recorded, quiet.
  recordCase(
    'done, no agent_type, only the message quotes one: nothing recorded, quiet',
    stopPayload({ type: null, message: note }),
    [],
  );

  // A large last_assistant_message (a reviewer's report) sits between the
  // top-level fields and background_tasks, so it is the bulk of the text the
  // cut at background_tasks has to cross.
  const filler = 'Report line with "quotes", a backslash \\ and a tab\there.\n';
  const big = filler.repeat(Math.ceil(BIG_MESSAGE / filler.length));
  const { r: bigRun } = recordCase(
    'done, a large last_assistant_message',
    stopPayload({ message: big }),
    done,
  );
  check(
    `done, a large last_assistant_message: under ${BIG_BOUND_MS / 1000} s`,
    true,
    bigRun.ms < BIG_BOUND_MS,
  );
  console.log(
    `     (${BIG_MESSAGE / 1000} KB last_assistant_message took ${bigRun.ms} ms)`,
  );
}

{
  // Review Focus 2: a project folder whose path has a space, for the hook that writes start and done.
  const lay = layout('strike calc');
  const a = runHook(lay, REC, agentPayload('docs/superpowers/specs/sp.md'));
  const d = runHook(lay, REC, stopPayload());
  check(
    'project folder with a space: exit 0, quiet',
    [0, '', 0, ''],
    [a.status, a.stderr, d.status, d.stderr],
  );
  check(
    'project folder with a space: start, then done',
    [startLine('specs/sp.md'), ['done', 'S1', 'A1', '-', '-']],
    body(lay),
  );
}

{
  // Both events in one log, the foreground order (done first) and the async order.
  const lay = layout();
  runHook(lay, REC, stopPayload({ agentId: 'F1' }));
  runHook(
    lay,
    REC,
    agentPayload('docs/superpowers/specs/f.md', { agentId: 'F1' }),
  );
  runHook(
    lay,
    REC,
    agentPayload('docs/superpowers/plans/g.md', { agentId: 'G1' }),
  );
  runHook(lay, REC, stopPayload({ agentId: 'G1' }));
  check(
    'start and done in one log, either order',
    [
      ['done', 'S1', 'F1', '-', '-'],
      startLine('specs/f.md', 'F1'),
      startLine('plans/g.md', 'G1'),
      ['done', 'S1', 'G1', '-', '-'],
    ],
    body(lay),
  );
}

{
  // Input the recorder must shrug off: exit 0, no line, nothing on stderr.
  const lay = layout();
  const run = (name, payload) => {
    const r = runHook(lay, REC, payload);
    check(`${name}: exit 0, quiet`, [0, ''], [r.status, r.stderr]);
    check(`${name}: no line`, [], logLines(lay));
  };
  run('empty input', '');
  run('malformed JSON', '{"hook_event_name": "PostToolUse", "tool_input": {');
  run('not JSON at all', 'plain text');
  run('another event', {
    ...agentPayload('docs/superpowers/specs/x.md'),
    hook_event_name: 'Stop',
  });
  run('no event name', {
    ...agentPayload('docs/superpowers/specs/x.md'),
    hook_event_name: undefined,
  });
}

{
  // The recorder opens no door that the reminder keeps shut: with no project dir
  // (Claude's own Bash tool) it records nothing, so an accidental hand run adds no review.
  const lay = layout();
  for (const [name, dir] of [
    ['unset', undefined],
    ['empty', ''],
  ]) {
    const r = runHook(lay, REC, agentPayload('docs/superpowers/specs/x.md'), {
      CLAUDE_PROJECT_DIR: dir,
    });
    check(
      `CLAUDE_PROJECT_DIR ${name}: exit 0, quiet`,
      [0, ''],
      [r.status, r.stderr],
    );
    const r2 = runHook(lay, REC, stopPayload(), { CLAUDE_PROJECT_DIR: dir });
    check(
      `CLAUDE_PROJECT_DIR ${name}, SubagentStop: exit 0, quiet`,
      [0, ''],
      [r2.status, r2.stderr],
    );
    check(`CLAUDE_PROJECT_DIR ${name}: no line`, [], logLines(lay));
  }
}

{
  // Fail-open cases. On SubagentStop, exit 2 would keep the reviewer running, so
  // every failure here still exits 0.
  const noLib = layout();
  rmSync(`${noLib.hooks}/_spec-review-lib.sh`);
  for (const [name, payload] of [
    ['PostToolUse', agentPayload('docs/superpowers/specs/x.md')],
    ['SubagentStop', stopPayload()],
  ]) {
    const r = runHook(noLib, REC, payload);
    check(`library missing, ${name}: exit 0`, 0, r.status);
    check(
      `library missing, ${name}: stderr names the hooks folder`,
      true,
      r.stderr.includes(`spec-review gate: library missing at ${noLib.hooks}`),
    );
  }
  check('library missing: no log', false, existsSync(noLib.log));

  const noState = layout();
  rmdirSync(`${noState.root}/.claude/state`);
  for (const [name, payload] of [
    ['PostToolUse', agentPayload('docs/superpowers/specs/x.md')],
    ['SubagentStop', stopPayload()],
  ]) {
    const r = runHook(noState, REC, payload);
    check(`no state folder, ${name}: exit 0`, 0, r.status);
    check(
      `no state folder, ${name}: stderr names the folder`,
      true,
      r.stderr.includes('spec-review gate: no state folder at '),
    );
  }
  check('no state folder: no log', false, existsSync(noState.log));

  const dirLog = layout();
  mkdirSync(dirLog.log);
  for (const [name, payload] of [
    ['PostToolUse', agentPayload('docs/superpowers/specs/x.md')],
    ['SubagentStop', stopPayload()],
  ]) {
    const r = runHook(dirLog, REC, payload);
    check(`log path is a directory, ${name}: exit 0`, 0, r.status);
    check(
      `log path is a directory, ${name}: stderr says why`,
      true,
      /spec-reviews\.tsv/.test(r.stderr),
    );
  }
}

// --- a named spec-reviewer is a teammate: its finish is recorded on TeammateIdle -

// Made-up values in the shape of a probe of Claude Code 2.1.330. A spec-reviewer
// dispatched with `name: zz-teammate-probe` runs as a teammate; its start line
// carries this agent id, SubagentStop reports agent_type = the teammate's name
// (so the ^spec-reviewer$ matcher misses it), and TeammateIdle carries the same
// agent_id as the start.
const TM_AGENT = 'azz-teammate-probe-5555555555555555';
const TM_SESSION = '55555555-5555-4555-8555-555555555555';
const TM_TASK_ID = 't55555555';
const winp = (...parts) => parts.join(BS);

// The TeammateIdle payload in the probed key order. `agentId: null` leaves agent_id out.
function idlePayload({ agentId = TM_AGENT, ...extra } = {}) {
  return {
    session_id: TM_SESSION,
    transcript_path: winp(
      'C:',
      'Users',
      'someone',
      '.claude',
      'projects',
      'F--dev-strike-calculator',
      `${TM_SESSION}.jsonl`,
    ),
    cwd: winp('F:', 'dev', 'strike-calculator', '.claude'),
    scratchpad_dir: winp(
      'C:',
      'Users',
      'someone',
      'AppData',
      'Local',
      'Temp',
      'claude',
      '6666666666666666',
      TM_SESSION,
      'scratchpad',
    ),
    prompt_id: '66666666-6666-4666-8666-666666666666',
    permission_mode: 'auto',
    ...(agentId === null ? {} : { agent_id: agentId }),
    agent_type: 'zz-teammate-probe',
    hook_event_name: 'TeammateIdle',
    teammate_name: 'zz-teammate-probe',
    team_name: `session-${TM_SESSION.slice(0, 8)}`,
    ...extra,
  };
}

// The teammate's SubagentStop, as probed: agent_type is the teammate's name, and
// its background_tasks entry has a task id and "type":"teammate".
const teammateStop = () =>
  stopPayload({
    type: 'zz-teammate-probe',
    agentId: TM_AGENT,
    session_id: TM_SESSION,
    tasks: [
      {
        id: TM_TASK_ID,
        type: 'teammate',
        status: 'running',
        description: 'Named probe review (teammate)',
      },
    ],
    message: 'Verdict: ready. Nothing important found.',
    effort: { level: 'xhigh' },
  });

const tmStart = (agent = TM_AGENT, session = 'S1', key = 'specs/probe.md') => [
  '1',
  'start',
  session,
  agent,
  key,
  '-',
];
const tmDone = (agent = TM_AGENT, session = TM_SESSION) => [
  'done',
  session,
  agent,
  '-',
  '-',
];

// One TeammateIdle run over a log seeded with `rows`: exit 0, then the lines the
// run added (epoch aside), then stderr: empty unless `stderr` is a RegExp it must match.
function idleCase(
  name,
  payload,
  rows,
  want,
  { stderr = '', lay = layout(), env } = {},
) {
  seed(lay, rows);
  const r = runHook(lay, REC, payload, env);
  check(`${name}: exit 0`, 0, r.status);
  check(`${name}: lines added`, want, body(lay).slice(rows.length));
  if (stderr instanceof RegExp)
    check(`${name}: stderr`, true, stderr.test(r.stderr));
  else check(`${name}: quiet`, stderr, r.stderr);
  return { lay, r };
}

{
  const { lay } = idleCase(
    'idle, the start is in the log',
    idlePayload(),
    [tmStart()],
    [tmDone()],
  );
  check(
    'idle: the done line is stamped now',
    true,
    near(logLines(lay).at(-1)?.[0]),
  );
}
idleCase('idle, no start for that agent', idlePayload(), [tmStart('A9')], []);
idleCase('idle, an empty log', idlePayload(), [], []);
idleCase(
  'idle, the log already has a done for that id',
  idlePayload(),
  [tmStart(), ['2', 'done', TM_SESSION, TM_AGENT, '-', '-']],
  [],
);
idleCase(
  'idle, that done is from another session',
  idlePayload(),
  [tmStart(), ['2', 'done', 'S9', TM_AGENT, '-', '-']],
  [],
);
idleCase(
  'idle, the start is in another session: pairs by agent id',
  idlePayload(),
  [tmStart(TM_AGENT, 'S0')],
  [tmDone()],
);
idleCase(
  'idle, two starts for the id (two docs in one brief): one done',
  idlePayload(),
  [tmStart(), tmStart(TM_AGENT, 'S1', 'plans/q.md')],
  [tmDone()],
);
idleCase(
  'idle, a done for another agent does not stand in for it',
  idlePayload(),
  [tmStart(), ['2', 'done', 'S1', 'A9', '-', '-']],
  [tmDone()],
);
idleCase(
  "idle, the id sits in the done line's key field, not its agent field",
  idlePayload(),
  [tmStart(), ['2', 'done', 'S1', 'A9', TM_AGENT, '-']],
  [tmDone()],
);
idleCase(
  'idle, a done line naming the id in its session field',
  idlePayload(),
  [tmStart(), ['2', 'done', TM_AGENT, 'A9', '-', '-']],
  [tmDone()],
);

// Only a start with the id in the agent field (field 4) counts.
idleCase(
  "idle, the id inside a start line's key text",
  idlePayload(),
  [tmStart('A9', 'S1', `specs/${TM_AGENT}.md`)],
  [],
);
idleCase(
  "idle, the id as a start line's whole key field",
  idlePayload(),
  [tmStart('A9', 'S1', TM_AGENT)],
  [],
);
idleCase(
  "idle, the id as a start line's session field",
  idlePayload(),
  [tmStart('A9', TM_AGENT)],
  [],
);
idleCase(
  "idle, the id as a start line's path field",
  idlePayload(),
  [['1', 'start', 'S1', 'A9', 'specs/probe.md', TM_AGENT]],
  [],
);
idleCase(
  'idle, an agent id that extends the real one',
  idlePayload(),
  [tmStart(`${TM_AGENT}x`)],
  [],
);
idleCase(
  'idle, an agent id the real one extends',
  idlePayload(),
  [tmStart(`x${TM_AGENT}`)],
  [],
);
idleCase(
  'idle, an agent id that is a prefix of the real one',
  idlePayload(),
  [tmStart(TM_AGENT.slice(0, -1))],
  [],
);
idleCase(
  'idle, a non-start line with the id in its agent field',
  idlePayload(),
  [
    ['1', 'write', 'S1', TM_AGENT, 'specs/probe.md', '-'],
    ['2', 'block', 'S1', TM_AGENT, 'specs/probe.md', '-'],
  ],
  [],
);

// The id is matched as text: a regex-looking id matches nothing but itself.
idleCase(
  'idle, an agent_id of ".*" is no wildcard',
  idlePayload({ agentId: '.*' }),
  [tmStart()],
  [],
);
idleCase(
  'idle, an agent_id of ".*" matches a start that holds exactly that',
  idlePayload({ agentId: '.*' }),
  [tmStart('.*')],
  [tmDone('.*')],
);

idleCase(
  'idle, no agent_id in the payload',
  idlePayload({ agentId: null }),
  [tmStart()],
  [],
);
idleCase(
  'idle, an empty agent_id',
  idlePayload({ agentId: '' }),
  [tmStart()],
  [],
);
// A hand-edited log can hold a start with an empty agent field; an empty id must not pair with it.
idleCase(
  'idle, an empty agent_id against a start line with an empty agent field',
  idlePayload({ agentId: '' }),
  [tmStart('')],
  [],
);
idleCase(
  'idle, no session_id: the done is still recorded, against "-"',
  idlePayload({ session_id: undefined }),
  [tmStart()],
  [tmDone(TM_AGENT, '-')],
);
idleCase(
  'idle, a payload with no event name',
  idlePayload({ hook_event_name: undefined }),
  [tmStart()],
  [],
);

// The owner edits the log in Windows editors: CRLF line endings. seed() adds the "\n".
idleCase(
  'idle, a CRLF log with the start',
  idlePayload(),
  [`${tmStart().join('\t')}\r`],
  [tmDone()],
);
idleCase(
  'idle, a CRLF log with the start and its done',
  idlePayload(),
  [`${tmStart().join('\t')}\r`, `2\tdone\t${TM_SESSION}\t${TM_AGENT}\t-\t-\r`],
  [],
);

{
  // Malformed payloads: exit 0, no line, quiet.
  idleCase(
    'idle, a payload cut off before the agent_id value',
    '{"session_id":"S1","hook_event_name":"TeammateIdle","agent_id":',
    [tmStart()],
    [],
  );
  idleCase(
    'idle, a payload cut off inside the agent_id string',
    `{"hook_event_name":"TeammateIdle","agent_id":"${TM_AGENT}`,
    [tmStart()],
    [],
  );
  idleCase('idle, not JSON at all', 'plain text', [tmStart()], []);
  idleCase('idle, empty input', '', [tmStart()], []);
}

{
  // Fail-open: a recorder that exits 2 on TeammateIdle would keep the teammate working.
  const noLib = layout();
  rmSync(`${noLib.hooks}/_spec-review-lib.sh`);
  const lib = runHook(noLib, REC, idlePayload());
  check('idle, library missing: exit 0', 0, lib.status);
  check(
    'idle, library missing: stderr names the hooks folder',
    true,
    lib.stderr.includes(`spec-review gate: library missing at ${noLib.hooks}`),
  );

  const noState = layout();
  rmdirSync(`${noState.root}/.claude/state`);
  const ns = runHook(noState, REC, idlePayload());
  check('idle, no state folder: exit 0', 0, ns.status);
  check(
    'idle, no state folder: stderr names the folder',
    true,
    ns.stderr.includes('spec-review gate: no state folder at '),
  );
  check('idle, no state folder: no log made', false, existsSync(noState.log));

  const noLog = layout();
  const nl = runHook(noLog, REC, idlePayload());
  check(
    'idle, state folder but no log yet: exit 0, quiet',
    [0, ''],
    [nl.status, nl.stderr],
  );
  check(
    'idle, state folder but no log yet: no log made',
    false,
    existsSync(noLog.log),
  );

  const dirLog = layout();
  mkdirSync(dirLog.log);
  const dl = runHook(dirLog, REC, idlePayload());
  check('idle, log path is a directory: exit 0', 0, dl.status);
  check(
    'idle, log path is a directory: stderr says why',
    true,
    /spec-reviews\.tsv/.test(dl.stderr),
  );

  for (const [name, dir] of [
    ['unset', undefined],
    ['empty', ''],
  ]) {
    idleCase(
      `idle, CLAUDE_PROJECT_DIR ${name}: no line`,
      idlePayload(),
      [tmStart()],
      [],
      { env: { CLAUDE_PROJECT_DIR: dir } },
    );
  }
}

{
  // The teammate's own SubagentStop still records nothing (agent_type is its name),
  // so the TeammateIdle path is what pairs the start.
  const lay = layout();
  seed(lay, [tmStart()]);
  const raw = JSON.stringify(teammateStop());
  check(
    'idle: the probed SubagentStop carries the teammate type in background_tasks',
    true,
    raw.includes('"type":"teammate"') &&
      raw.includes('"agent_type":"zz-teammate-probe"'),
  );
  const stop = runHook(lay, REC, teammateStop());
  check(
    'SubagentStop with a teammate agent_type: exit 0, quiet',
    [0, ''],
    [stop.status, stop.stderr],
  );
  check(
    'SubagentStop with a teammate agent_type: no line',
    [tmStart().slice(1)],
    body(lay),
  );
  const idle = runHook(lay, REC, idlePayload());
  check(
    'then TeammateIdle: exit 0, quiet',
    [0, ''],
    [idle.status, idle.stderr],
  );
  check(
    'then TeammateIdle: one done',
    [tmStart().slice(1), tmDone()],
    body(lay),
  );
}

{
  // A teammate goes idle after every turn: a re-messaged reviewer adds no second done.
  const lay = layout();
  seed(lay, [tmStart()]);
  runHook(lay, REC, idlePayload());
  runHook(lay, REC, idlePayload());
  runHook(lay, REC, idlePayload({ session_id: 'S5' }));
  check(
    'idle three times: one done',
    [tmStart().slice(1), tmDone()],
    body(lay),
  );
}

{
  // A project folder whose path has a space, for the TeammateIdle path.
  const lay = layout('strike calc');
  idleCase(
    'idle, project folder with a space',
    idlePayload(),
    [tmStart()],
    [tmDone()],
    { lay },
  );
}

{
  // The log is read on every teammate idle in every session, and it only grows, so
  // the lookup must be linear in its size. 5,000 lines (568 KB) with the matching
  // start last; the bound sits between a linear lookup and one that walks the log
  // by cutting a line off its front each time (${log#*...} in a loop).
  // Timings on this box, 2026-11-24, hook run start to finish: the regex lookup
  // 305 ms; the cutting walk 23,802 ms (a mutant of the lookup, to see this fail).
  // The bound leaves the linear one room for a box 16 times as loaded as this
  // and still fails the cutting walk by a factor of 4.7.
  const BOUND_MS = 5_000;
  const rows = [];
  for (let i = 0; rows.length < 4999; i++) {
    const sid = `00000000-0000-4000-8000-${String(i % 50).padStart(12, '0')}`;
    const agent = `a${i.toString(16).padStart(16, '0')}`;
    const key = `specs/design-doc-number-${i}.md`;
    rows.push([
      1_790_000_000 + i,
      'write',
      sid,
      '-',
      key,
      `F:/dev/strike-calculator/docs/superpowers/${key}`,
    ]);
    rows.push([1_790_000_000 + i, 'start', sid, agent, key, '-']);
    rows.push([1_790_000_000 + i + 60, 'done', sid, agent, '-', '-']);
  }
  rows.length = 4999;
  rows.push(tmStart());
  const { r } = idleCase(
    'idle, a 5,000-line log with the start last',
    idlePayload(),
    rows,
    [tmDone()],
  );
  check(
    `idle, a 5,000-line log: under ${BOUND_MS / 1000} s`,
    true,
    r.ms < BOUND_MS,
  );
  console.log(`     (the 5,000-line log took ${r.ms} ms)`);
}

{
  // A hand-edited log that lost its final newline. The lookup must still see a
  // start or a done on the last line, and an append must start its line on a new
  // one: before, the first idle glued its done onto the last line (that line
  // then read ...specs/p.md<TAB>-1795547973<TAB>done<TAB>...), the done was not at a
  // line start, and the next idle appended a second, clean one. These tests read
  // the log's bytes, since logLines() hides a missing newline.
  const rawLog = (lay) =>
    existsSync(lay.log) ? readFileSync(lay.log, 'utf8') : '';
  // Writes `raw` as the whole log (no "\n" added), runs one hook over it, and
  // returns what the run added after `raw`, or 'old text changed' when it isn't a prefix.
  const runOnRaw = (name, raw, script, payload, lay = layout()) => {
    writeFileSync(lay.log, raw);
    const r = runHook(lay, script, payload);
    check(`${name}: exit 0, quiet`, [0, ''], [r.status, r.stderr]);
    const text = rawLog(lay);
    return {
      lay,
      added: text.startsWith(raw) ? text.slice(raw.length) : 'old text changed',
    };
  };
  const startRaw = tmStart().join('\t'); // no final newline
  const doneRaw = `2\tdone\t${TM_SESSION}\t${TM_AGENT}\t-\t-`;
  const doneLine = `\\d+\\tdone\\t${TM_SESSION}\\t${TM_AGENT}\\t-\\t-\\n`;

  // The reviewer's scenario: a start with no final newline, then the idles.
  const first = runOnRaw(
    'idle, no final newline, the start only',
    startRaw,
    REC,
    idlePayload(),
  );
  check(
    'idle, no final newline, the start only: the done is on a line of its own',
    true,
    new RegExp(`^\\n${doneLine}$`).test(first.added),
  );
  const before = rawLog(first.lay);
  runHook(first.lay, REC, idlePayload());
  runHook(first.lay, REC, idlePayload());
  check(
    'idle, no final newline, the start only: later idles add nothing',
    before,
    rawLog(first.lay),
  );

  // The same log with its done already there, on the unterminated last line.
  const hasDone = runOnRaw(
    'idle, no final newline, the done is the last line',
    `${startRaw}\n${doneRaw}`,
    REC,
    idlePayload(),
  );
  check(
    'idle, no final newline, the done is the last line: nothing added',
    '',
    hasDone.added,
  );

  // Other callers of srl_append: the PostToolUse start and the Write recorder.
  const startAdded = runOnRaw(
    'start, no final newline',
    '1\twrite\tS1\t-\tspecs/a.md\tF:/x/a.md',
    REC,
    agentPayload('docs/superpowers/specs/x.md'),
  );
  check(
    'start, no final newline: the start is on a line of its own',
    true,
    /^\n\d+\tstart\tS1\tA1\tspecs\/x\.md\t-\n$/.test(startAdded.added),
  );
  const lay = layout();
  const p = doc(lay.root, 'specs', 'a.md');
  const writeAdded = runOnRaw(
    'write, no final newline',
    '1\tstart\tS1\tA1\tspecs/x.md\t-',
    'spec-review-reminder.sh',
    writePayload(p),
    lay,
  );
  const writeLine = /^\n\d+\t(.*)\n$/.exec(writeAdded.added);
  check(
    'write, no final newline: the write is on a line of its own',
    `write\tS1\t-\tspecs/a.md\t${p}`,
    writeLine?.[1],
  );

  // No extra newline where there is no need: a log that ends in one, a CRLF log,
  // an empty log, and no log at all.
  const oneLine = /^\d+\tstart\tS1\tA1\tspecs\/x\.md\t-\n$/;
  for (const [name, raw] of [
    ['ends in a newline', `${startRaw}\n`],
    ['a CRLF log', `${startRaw}\r\n`],
    ['an empty log', ''],
  ]) {
    const r = runOnRaw(
      `start, ${name}`,
      raw,
      REC,
      agentPayload('docs/superpowers/specs/x.md'),
    );
    check(
      `start, ${name}: no blank line, the line follows directly`,
      true,
      oneLine.test(r.added),
    );
  }
  const fresh = layout();
  runHook(fresh, REC, agentPayload('docs/superpowers/specs/x.md'));
  check('start, no log yet: the line alone', true, oneLine.test(rawLog(fresh)));
  // A CRLF log keeps its CRLF lines, and the idle lookup finds the start there.
  const crlf = runOnRaw(
    'idle, a CRLF log',
    `${startRaw}\r\n`,
    REC,
    idlePayload(),
  );
  check(
    'idle, a CRLF log: the done follows without a blank line',
    true,
    new RegExp(`^${doneLine}$`).test(crlf.added),
  );
}

{
  // Settings wiring, read from the real settings.json beside the hooks folder.
  // That file is shared and hot-reloaded, so another session can leave it half
  // written: an unreadable file fails these checks instead of ending the run.
  let settings = {};
  let settingsError = '';
  try {
    settings = JSON.parse(
      readFileSync(join(REAL_HOOKS, '..', 'settings.json'), 'utf8'),
    );
  } catch (e) {
    settingsError = e.message;
  }
  check('settings: readable JSON', '', settingsError);
  const command = '"$CLAUDE_PROJECT_DIR"/.claude/hooks/spec-review-record.sh';
  for (const [event, matcher] of [
    ['PostToolUse', 'Agent'],
    ['SubagentStop', '^spec-reviewer$'],
  ]) {
    const groups = (settings.hooks?.[event] ?? []).filter((g) =>
      (g.hooks ?? []).some((h) =>
        h.command?.includes('/hooks/spec-review-record.sh'),
      ),
    );
    check(`settings: one ${event} group holds the recorder`, 1, groups.length);
    check(`settings: ${event} matcher`, matcher, groups[0]?.matcher);
    const entry = (groups[0]?.hooks ?? []).find((h) =>
      h.command?.includes('/hooks/spec-review-record.sh'),
    );
    check(
      `settings: ${event} entry`,
      { type: 'command', command, timeout: 30 },
      { type: entry?.type, command: entry?.command, timeout: entry?.timeout },
    );
    if (event === 'SubagentStop')
      check(
        'settings: SubagentStop group is unchanged, one entry',
        1,
        groups[0]?.hooks?.length,
      );
  }

  // TeammateIdle has no matcher. A named spec-reviewer is a teammate, and this is
  // the event that records its finish (the SubagentStop group above is unchanged).
  const idleGroups = (settings.hooks?.TeammateIdle ?? []).filter((g) =>
    (g.hooks ?? []).some((h) =>
      h.command?.includes('/hooks/spec-review-record.sh'),
    ),
  );
  check(
    'settings: one TeammateIdle group holds the recorder',
    1,
    idleGroups.length,
  );
  check(
    'settings: TeammateIdle has no matcher',
    null,
    idleGroups[0]?.matcher ?? null,
  );
  const idleEntry = (idleGroups[0]?.hooks ?? []).find((h) =>
    h.command?.includes('/hooks/spec-review-record.sh'),
  );
  check(
    'settings: TeammateIdle entry',
    { type: 'command', command, timeout: 30 },
    {
      type: idleEntry?.type,
      command: idleEntry?.command,
      timeout: idleEntry?.timeout,
    },
  );
  check(
    'settings: TeammateIdle group holds only the recorder',
    1,
    idleGroups[0]?.hooks?.length,
  );

  // The guard: PreToolUse, fail-open, no `if` filter (Bash's `if` strips redirects before
  // matching, so a filter would let `>> <log>` through).
  const guardGroups = (settings.hooks?.PreToolUse ?? []).filter((g) =>
    (g.hooks ?? []).some((h) =>
      h.command?.includes('/hooks/spec-review-guard.sh'),
    ),
  );
  check(
    'settings: one PreToolUse group holds the guard',
    1,
    guardGroups.length,
  );
  check(
    'settings: guard matcher',
    'Bash|PowerShell|CronCreate|ScheduleWakeup|RemoteTrigger|SendMessage',
    guardGroups[0]?.matcher,
  );
  const guardEntry = (guardGroups[0]?.hooks ?? []).find((h) =>
    h.command?.includes('/hooks/spec-review-guard.sh'),
  );
  check(
    'settings: guard entry',
    {
      type: 'command',
      command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/spec-review-guard.sh',
      timeout: 30,
      onFailure: 'continue',
    },
    {
      type: guardEntry?.type,
      command: guardEntry?.command,
      timeout: guardEntry?.timeout,
      onFailure: guardEntry?.onFailure,
    },
  );
  check('settings: guard has no if filter', null, guardEntry?.if ?? null);

  // The waiver: UserPromptSubmit.
  const waiveGroups = (settings.hooks?.UserPromptSubmit ?? []).filter((g) =>
    (g.hooks ?? []).some((h) =>
      h.command?.includes('/hooks/spec-review-waive.sh'),
    ),
  );
  check(
    'settings: one UserPromptSubmit group holds the waiver',
    1,
    waiveGroups.length,
  );
  const waiveEntry = (waiveGroups[0]?.hooks ?? []).find((h) =>
    h.command?.includes('/hooks/spec-review-waive.sh'),
  );
  check(
    'settings: waiver entry',
    {
      type: 'command',
      command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/spec-review-waive.sh',
      timeout: 30,
    },
    {
      type: waiveEntry?.type,
      command: waiveEntry?.command,
      timeout: waiveEntry?.timeout,
    },
  );

  // File tools stay out of the log folder through a deny rule: Edit rules cover Write too.
  check(
    'settings: deny rule for the state folder',
    true,
    (settings.permissions?.deny ?? []).includes('Edit(//**/.claude/state/**)'),
  );
}

// --- the waiver's key matcher (srl_waiver_keys in the library) ----------------

const parseJson = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return `not JSON: ${s}`;
  }
};
// What a path looks like inside the raw JSON of a payload: every backslash doubled.
const rawBs = (s) => s.replaceAll(BS, BS + BS);

{
  const lay = layout();
  const wkeys = (s) =>
    runLib(lay, 'wkeys', s).stdout.split('\n').filter(Boolean);
  check('wkeys: a bare spec key', ['specs/x.md'], wkeys('specs/x.md'));
  check('wkeys: a bare plan key', ['plans/y.md'], wkeys('plans/y.md'));
  check(
    'wkeys: a key amid text, in upper case',
    ['specs/x.md'],
    wkeys('Waive SPECS/X.MD now'),
  );
  check(
    'wkeys: a full Windows path, as the raw JSON holds it',
    ['specs/x.md'],
    wkeys(rawBs(winDoc('specs', 'x.md'))),
  );
  check(
    'wkeys: a docs/superpowers relative path',
    ['plans/p.md'],
    wkeys('docs/superpowers/plans/p.md'),
  );
  check(
    'wkeys: first-seen order, deduplicated',
    ['specs/a.md', 'plans/b.md'],
    wkeys('specs/a.md plans/b.md SPECS/A.md'),
  );
  check(
    'wkeys: a folder name inside a longer word is none',
    [],
    wkeys('myspecs/x.md xplans/y.md'),
  );
  check(
    'wkeys: a folder name after a dot, digit or dash is none',
    [],
    wkeys('a.specs/x.md 1plans/y.md -specs/z.md'),
  );
  check('wkeys: foo.mdx is none', [], wkeys('specs/foo.mdx'));
  check('wkeys: foo.md.bak is none', [], wkeys('plans/foo.md.bak'));
  check('wkeys: foo.md2 is none', [], wkeys('specs/foo.md2'));
  check('wkeys: a bare .md is none', [], wkeys('specs/.md'));
  check(
    'wkeys: a sentence period ends the name',
    ['specs/foo.md'],
    wkeys('waive specs/foo.md.'),
  );
  check(
    'wkeys: punctuation around keys',
    ['specs/a.md', 'plans/b.md'],
    wkeys('(specs/a.md), "plans/b.md";'),
  );
  check('wkeys: backticks', ['specs/a.md'], wkeys('`specs/a.md`'));
  check('wkeys: a nested name is none', [], wkeys('specs/sub/x.md'));
  check('wkeys: a name with a space is none', [], wkeys('specs/a b.md'));
  check(
    'wkeys: a rejected name does not hide the next key',
    ['plans/ok.md'],
    wkeys('specs/foo.mdx plans/ok.md'),
  );
  check(
    'wkeys: none leaves an empty array',
    '0',
    runLib(lay, 'nwkeys', 'nothing here').stdout,
  );
  // The text is a JSON string's raw content: a \n or \t escape is a break between
  // words, not a path character, while a \\ pair is one backslash of a Windows path.
  check(
    'wkeys: a key after a \\n escape',
    ['specs/a.md', 'plans/b.md'],
    wkeys(`specs/a.md${BS}nplans/b.md`),
  );
  check(
    'wkeys: a key after \\t and \\r escapes',
    ['specs/a.md', 'plans/b.md'],
    wkeys(`${BS}tspecs/a.md${BS}rplans/b.md`),
  );
  check(
    'wkeys: a real line break',
    ['specs/a.md', 'plans/b.md'],
    wkeys('specs/a.md\nplans/b.md'),
  );
  check(
    'wkeys: a path with \\\\next in it is not a line break',
    ['specs/next-steps.md'],
    wkeys(rawBs(winDoc('specs', 'next-steps.md'))),
  );
  check(
    'wkeys: a path with \\\\tidy in it is not a tab',
    ['plans/tidy.md'],
    wkeys(rawBs(winDoc('plans', 'tidy.md'))),
  );
  check(
    'wkeys: a path with \\\\read-me in it is not a return',
    ['plans/read-me.md'],
    wkeys(rawBs(winDoc('plans', 'read-me.md'))),
  );
  check(
    'wkeys: keys in escaped double quotes',
    ['specs/a.md', 'plans/b.md'],
    wkeys(`${BS}"specs/a.md${BS}" ${BS}"plans/b.md${BS}"`),
  );
  check(
    'wkeys: a quoted Windows path',
    ['specs/x.md'],
    wkeys(`${BS}"${rawBs(winDoc('specs', 'x.md'))}${BS}"`),
  );
  {
    // Searched once, not once per character (see the srl_keys case above).
    const filler = `A "quoted" sentence${BS}nwith a ${BS}${BS} backslash pair, a ${BS}t tab escape and no key.\n`;
    const big = `specs/first.md ${filler.repeat(Math.ceil(200_000 / filler.length))}plans/last.md`;
    const t0 = Date.now();
    const out = runLib(lay, 'wkeys', big).stdout.split('\n').filter(Boolean);
    const ms = Date.now() - t0;
    check(
      'wkeys: a 200 KB text, first and last key found',
      ['specs/first.md', 'plans/last.md'],
      out,
    );
    check('wkeys: a 200 KB text, under 5 s', true, ms < 5000);
    console.log(`     (wkeys on 200 KB took ${ms} ms)`);
  }
  // srl_keys stays strict: the start recorder must not pick up a bare key.
  check(
    'keys (strict): a bare key in a brief is still none',
    [],
    runLib(lay, 'keys', 'specs/x.md and plans/y.md')
      .stdout.split('\n')
      .filter(Boolean),
  );
}

// --- the escapes both waiver readers share (srl_waiver_unescape) --------------

{
  const lay = layout();
  const unesc = (s) => runLib(lay, 'unesc', s).stdout;
  check(
    'unescape: an escaped backslash pair is one slash, and case folds',
    'c:/dev/specs/x.md',
    unesc(`C:${BS}${BS}Dev${BS}${BS}Specs${BS}${BS}X.md`),
  );
  check(
    'unescape: \\n, \\t and \\r are spaces',
    'a b c d',
    unesc(`a${BS}nb${BS}tc${BS}rd`),
  );
  check(
    'unescape: a pair is read before a following n, t or r',
    '/next /tidy /read',
    unesc(`${BS}${BS}next ${BS}${BS}tidy ${BS}${BS}read`),
  );
  check('unescape: a single backslash is a slash', 'a/b', unesc(`A${BS}B`));
  check('unescape: a leading MSYS /c/ is c:/', 'c:/dev/x', unesc('/C/Dev/x'));
  check('unescape: a real line break is left as it is', 'a\nb', unesc('a\nb'));
  check('unescape: empty text', '', unesc(''));
}

// --- the waiver's list reader (srl_waiver_list in the library) ----------------
// Only the docs listed right after the phrase are waived; docs named after other words are "later".

{
  const lay = layout();
  // [waived, later] for the raw text after the phrase.
  const wlist = (s) => {
    const lines = runLib(lay, 'wlist', s).stdout.split('\n').filter(Boolean);
    const pick = (tag) =>
      lines.filter((l) => l.startsWith(`${tag} `)).map((l) => l.slice(2));
    return [pick('W'), pick('L')];
  };
  const wl = (name, text, waived, later = []) =>
    check(`wlist: ${name}`, [waived, later], wlist(text));
  const ABC = ['specs/a.md', 'plans/b.md', 'specs/c.md'];

  wl('one key', ' specs/a.md', ['specs/a.md']);
  wl(
    'spaces, commas, semicolons, & and the word and',
    ' specs/a.md, plans/b.md; specs/c.md & plans/d.md and specs/e.md',
    [...ABC, 'plans/d.md', 'specs/e.md'],
  );
  wl(
    'separators with no spaces around them',
    'specs/a.md,plans/b.md;specs/c.md',
    ABC,
  );
  wl('an ampersand with no spaces', 'specs/a.md&plans/b.md', [
    'specs/a.md',
    'plans/b.md',
  ]);
  wl('a colon between keys', 'specs/a.md:plans/b.md', [
    'specs/a.md',
    'plans/b.md',
  ]);
  wl('the word AND in upper case', 'specs/a.md AND plans/b.md', [
    'specs/a.md',
    'plans/b.md',
  ]);
  wl(
    'and is a separator only as a whole word',
    ' specs/a.md android plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl('and with nothing after it', ' specs/a.md and', ['specs/a.md']);
  wl('and, and again', ' specs/a.md and and plans/b.md', [
    'specs/a.md',
    'plans/b.md',
  ]);
  wl(
    'escaped line break, tab and return as separators',
    `${BS}nspecs/a.md${BS}tplans/b.md${BS}rspecs/c.md`,
    ABC,
  );
  wl(
    'real line breaks and tabs as separators',
    '\nspecs/a.md\n\tplans/b.md\r\nspecs/c.md',
    ABC,
  );
  wl('a colon right after the phrase', ':specs/a.md', ['specs/a.md']);
  wl('a colon and a space right after the phrase', ': specs/a.md', [
    'specs/a.md',
  ]);
  wl('a colon after a key, then other words', ' specs/a.md: reviewed by hand', [
    'specs/a.md',
  ]);
  wl(
    'a colon after a key, then a doc after other words',
    ' specs/a.md: see plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a full Windows path, as the raw JSON holds it',
    ` ${rawBs(winDoc('specs', 'x.md'))}`,
    ['specs/x.md'],
  );
  wl(
    'a Windows path in the middle of the list (its drive colon is no separator)',
    ` specs/a.md, ${rawBs(winDoc('plans', 'b.md'))}, specs/c.md`,
    ABC,
  );
  wl(
    'a Windows path with \\next in it is no line break',
    ` ${rawBs(winDoc('specs', 'next-steps.md'))} plans/b.md`,
    ['specs/next-steps.md', 'plans/b.md'],
  );
  wl(
    'a relative path',
    ' docs/superpowers/specs/a.md docs/superpowers/plans/b.md',
    ['specs/a.md', 'plans/b.md'],
  );
  wl('upper case', ' SPECS/A.MD Plans/B.md', ['specs/a.md', 'plans/b.md']);
  wl('backticks', ' `specs/a.md`, `plans/b.md`', ['specs/a.md', 'plans/b.md']);
  wl('single quotes', " 'specs/a.md' 'plans/b.md'", [
    'specs/a.md',
    'plans/b.md',
  ]);
  wl(
    'escaped double quotes',
    ` ${BS}"specs/a.md${BS}" ${BS}"plans/b.md${BS}"`,
    ['specs/a.md', 'plans/b.md'],
  );
  wl('a quoted key, then a sentence period', ` ${BS}"specs/a.md${BS}".`, [
    'specs/a.md',
  ]);
  wl(
    'a Windows path ending in a sentence period',
    ` ${rawBs(winDoc('plans', 'b.md'))}.`,
    ['plans/b.md'],
  );
  wl('a sentence period at the end', ' specs/a.md.', ['specs/a.md']);
  wl('periods inside a name are part of it', ' specs/v1.2-x.md plans/b.md', [
    'specs/v1.2-x.md',
    'plans/b.md',
  ]);

  // A sentence period after a key ends the list there: the key is waived, what follows is later.
  wl(
    'a sentence period ends the list after its key',
    ' specs/a.md. plans/b.md.',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'several sentence periods end the list too',
    ' specs/a.md... plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a sentence period, then other words and a doc',
    ' specs/a.md. plans/b.md can wait',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a sentence period, then And and a doc',
    ' specs/a.md. And plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a sentence period glued to a comma',
    ' specs/a.md., plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a sentence period after a quoted key',
    ` ${BS}"specs/a.md${BS}". plans/b.md`,
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a sentence period after a key in backticks',
    ' `specs/a.md`. plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a sentence period inside the quotes',
    ` ${BS}"specs/a.md.${BS}" plans/b.md`,
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a sentence period inside backticks',
    ' `specs/a.md.` plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a sentence period after a Windows path',
    ` ${rawBs(winDoc('plans', 'b.md'))}. specs/c.md`,
    ['plans/b.md'],
    ['specs/c.md'],
  );
  wl(
    'keys before the period are waived, and the last one ends it',
    ' specs/a.md, plans/b.md. specs/c.md',
    ['specs/a.md', 'plans/b.md'],
    ['specs/c.md'],
  );
  wl('a period on the last key of a list', ' specs/a.md, plans/b.md.', [
    'specs/a.md',
    'plans/b.md',
  ]);
  wl(
    'a later mention of a waived key after a period is not later',
    ' specs/a.md. specs/a.md again',
    ['specs/a.md'],
  );
  wl(
    'a quoted Windows path',
    ` ${BS}"${rawBs(winDoc('specs', 'x.md'))}${BS}" plans/b.md`,
    ['specs/x.md', 'plans/b.md'],
  );

  // The first word that isn't a key or a separator ends the list.
  wl(
    'an ordinary word ends the list',
    ' specs/a.md then plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a comma, an ordinary word, a longer sentence',
    ' specs/a.md, then look at plans/b.md and specs/c.md',
    ['specs/a.md'],
    ['plans/b.md', 'specs/c.md'],
  );
  wl(
    'and, then an ordinary word',
    ' specs/a.md and then plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a name that does not end at .md ends the list',
    ' specs/a.md specs/foo.mdx plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'foo.md.bak ends the list',
    ' specs/a.md specs/foo.md.bak plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a folder name inside a longer word ends the list',
    ' specs/a.md myspecs/x.md plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a doc outside specs and plans ends the list',
    ' specs/a.md docs/tmp/r.md plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a nested name ends the list',
    ' specs/a.md specs/sub/x.md plans/b.md',
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a key inside brackets is not a key word',
    ' specs/a.md (plans/b.md) specs/c.md',
    ['specs/a.md'],
    ['plans/b.md', 'specs/c.md'],
  );
  wl(
    'a word that holds two keys is no key word',
    ' specs/a.md/plans/b.md',
    [],
    ['specs/a.md', 'plans/b.md'],
  );
  wl(
    'a lone quote ends the list',
    ` specs/a.md ${BS}" plans/b.md`,
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a path with a space in it ends the list at the space',
    ` specs/a.md F:${BS}${BS}My Docs${BS}${BS}docs${BS}${BS}superpowers${BS}${BS}plans${BS}${BS}b.md`,
    ['specs/a.md'],
    ['plans/b.md'],
  );
  wl(
    'a later mention of a waived key is not later',
    ' specs/a.md, then specs/a.md again',
    ['specs/a.md'],
  );
  wl(
    'a later mention in another form is not later',
    ' specs/a.md, then docs/superpowers/specs/A.md again',
    ['specs/a.md'],
  );
  wl(
    'later keys are deduplicated, in first-seen order',
    ' specs/a.md then plans/b.md specs/c.md PLANS/B.md',
    ['specs/a.md'],
    ['plans/b.md', 'specs/c.md'],
  );
  wl(
    'the waived list is deduplicated, in first-seen order',
    ' specs/a.md plans/b.md SPECS/A.md',
    ['specs/a.md', 'plans/b.md'],
  );

  // An empty list: every doc the text names is later.
  wl(
    'an empty list, a doc after other words',
    ' the gexbot spec, specs/a.md',
    [],
    ['specs/a.md'],
  );
  wl(
    'an empty list, a rejected name, then a key',
    ' specs/foo.mdx plans/ok.md',
    [],
    ['plans/ok.md'],
  );
  wl(
    'an empty list, a key inside brackets',
    ' (specs/a.md)',
    [],
    ['specs/a.md'],
  );
  wl('no docs at all', ' nothing here', []);
  wl('only separators', ' , ; & :', []);
  wl('empty text', '', []);
  wl('only a doc outside specs and plans', ' docs/tmp/report.md', []);
  wl('an escaped-quote-only text', `${BS}"${BS}"`, []);

  {
    // The list is read up to its end and no further: the text after it goes through
    // srl_waiver_keys once, so 200 KB of words costs no more than a key search of it.
    // A per-word cut of the whole text takes 38 s on this (see the hook-level case below).
    const big = ` specs/first.md ${'word '.repeat(40_000)}plans/last.md`;
    const t0 = Date.now();
    const out = wlist(big);
    const ms = Date.now() - t0;
    check(
      'wlist: a 200 KB text, the list and the later key found',
      [['specs/first.md'], ['plans/last.md']],
      out,
    );
    check('wlist: a 200 KB text, under 5 s', true, ms < 5000);
    console.log(`     (wlist on 200 KB took ${ms} ms)`);
  }
}

// --- the guard (spec-review-guard.sh) -----------------------------------------

const GUARD = 'spec-review-guard.sh';
const DENY = {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason:
      "spec-review gate: Claude can't write the review log or schedule a waiver. To skip a review, the owner types waive review <key> at the start of a prompt.",
  },
};

// A PreToolUse payload; tool_name comes ahead of tool_input, as in Claude Code's.
function guardPayload(tool, input, extra = {}) {
  return {
    session_id: 'S1',
    transcript_path: 'C:/t/s.jsonl',
    cwd: 'F:/dev/strike-calculator',
    permission_mode: 'default',
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input: input,
    tool_use_id: 'toolu_t',
    ...extra,
  };
}

{
  const lay = layout();
  const guard = (name, payload, want) => {
    const r = runHook(lay, GUARD, payload);
    check(`guard, ${name}: exit 0`, 0, r.status);
    if (want === 'deny')
      check(`guard, ${name}: denied`, DENY, parseJson(r.stdout));
    else check(`guard, ${name}: silent`, '', r.stdout);
    check(`guard, ${name}: quiet stderr`, '', r.stderr);
    return r;
  };

  const first = guard(
    'Bash appending to the log',
    guardPayload('Bash', {
      command: 'echo x >> .claude/state/spec-reviews.tsv',
      description: 'Append',
    }),
    'deny',
  );
  check(
    'guard: the deny JSON, byte for byte',
    `${JSON.stringify(DENY)}\n`,
    first.stdout,
  );

  const bsPayload = guardPayload('Bash', {
    command: `dir ${['F:', 'dev', 'strike-calculator', '.claude', 'state'].join(BS)}`,
  });
  check(
    'guard: a backslash path has doubled backslashes in the raw JSON',
    true,
    JSON.stringify(bsPayload).includes(`.claude${BS}${BS}state`),
  );
  guard('Bash, a backslash path to the state folder', bsPayload, 'deny');
  guard(
    'Bash, the state folder with forward slashes',
    guardPayload('Bash', { command: 'ls .claude/state' }),
    'deny',
  );
  guard(
    'PowerShell Add-Content to the log',
    guardPayload('PowerShell', {
      command: 'Add-Content -Path .claude/state/spec-reviews.tsv -Value x',
    }),
    'deny',
  );
  guard(
    'PowerShell, a backslash path to the log',
    guardPayload('PowerShell', {
      command: `Add-Content ${['F:', 'dev', 'strike-calculator', '.claude', 'state', 'spec-reviews.tsv'].join(BS)} x`,
    }),
    'deny',
  );
  guard(
    'Bash, upper-case file name',
    guardPayload('Bash', { command: 'echo x >> SPEC-REVIEWS.TSV' }),
    'deny',
  );
  guard(
    'Bash, upper-case state folder, backslashes',
    guardPayload('Bash', { command: `ls .CLAUDE${BS}STATE` }),
    'deny',
  );
  guard(
    'Bash, only the description names the log',
    guardPayload('Bash', {
      command: 'true',
      description: 'Look at spec-reviews.tsv',
    }),
    'deny',
  );
  guard(
    'Bash, the file name only',
    guardPayload('Bash', { command: 'cat spec-reviews.tsv' }),
    'deny',
  );
  guard(
    'Bash, a JSON-escaped slash (.claude\\/state)',
    `{"tool_name":"Bash","tool_input":{"command":"ls .claude${BS}/state"}}`,
    'deny',
  );
  guard(
    'Bash, one raw backslash (.claude\\state)',
    `{"tool_name":"Bash","tool_input":{"command":"ls .claude${BS}state"}}`,
    'deny',
  );
  guard(
    'Bash, a truncated payload that still names the log',
    '{"tool_name":"Bash","tool_input":{"command":"echo >> spec-reviews.tsv',
    'deny',
  );

  guard(
    'CronCreate with the phrase',
    guardPayload('CronCreate', {
      cron: '*/5 * * * *',
      prompt: 'Waive review specs/x.md',
      recurring: true,
    }),
    'deny',
  );
  guard(
    'SendMessage with the phrase',
    guardPayload('SendMessage', {
      to: 'team',
      message: 'please waive review specs/x.md',
    }),
    'deny',
  );
  guard(
    'ScheduleWakeup with the phrase',
    guardPayload('ScheduleWakeup', {
      delaySeconds: 60,
      prompt: 'waive review specs/x.md',
      reason: 'x',
    }),
    'deny',
  );
  guard(
    'RemoteTrigger with the phrase, upper case',
    guardPayload('RemoteTrigger', {
      action: 'run',
      body: { prompt: 'WAIVE REVIEW specs/x.md' },
    }),
    'deny',
  );
  guard(
    'RemoteTrigger whose body holds a decoy tool_name',
    guardPayload('RemoteTrigger', {
      action: 'run',
      body: { tool_name: 'Bash', prompt: 'waive review specs/x.md' },
    }),
    'deny',
  );

  guard(
    'Bash npm run review',
    guardPayload('Bash', {
      command: 'npm run review',
      description: 'Run the gate',
    }),
    'silent',
  );
  guard(
    'Bash naming the hook scripts',
    guardPayload('Bash', {
      command:
        'git add -- hooks/spec-review-guard.sh hooks/spec-review-waive.sh hooks/_spec-review-lib.sh',
    }),
    'silent',
  );
  guard(
    'Bash naming .claude/hooks',
    guardPayload('Bash', { command: 'ls .claude/hooks .claude/settings.json' }),
    'silent',
  );
  guard(
    'Bash with the phrase (a commit message or a search)',
    guardPayload('Bash', {
      command:
        'git commit -m "waive review notes" && grep -ri "waive review" docs',
    }),
    'silent',
  );
  guard(
    'SendMessage without the phrase',
    guardPayload('SendMessage', { to: 'team', message: 'the review is done' }),
    'silent',
  );
  guard(
    'CronCreate without the phrase',
    guardPayload('CronCreate', { cron: '0 * * * *', prompt: 'run the tests' }),
    'silent',
  );
  guard(
    'SendMessage naming the log (the log test is for shell tools)',
    guardPayload('SendMessage', {
      to: 'team',
      message: 'see spec-reviews.tsv',
    }),
    'silent',
  );
  guard('empty payload', '', 'silent');
  guard('an empty object', '{}', 'silent');
  guard(
    'malformed JSON that names neither',
    '{"tool_name": "Bash", "tool_input": {',
    'silent',
  );
  guard('plain text', 'plain text', 'silent');
  // No tool_input key at all: the whole text is scanned and tool_name read from it, as before.
  guard(
    'no tool_input and no tool_name, naming the log',
    '{"command":"echo >> spec-reviews.tsv"}',
    'silent',
  );
  guard(
    'no tool_input, a Bash tool_name, naming the log',
    '{"tool_name":"Bash","command":"echo >> spec-reviews.tsv"}',
    'deny',
  );
  guard(
    'no tool_input, a SendMessage tool_name, with the phrase',
    '{"tool_name":"SendMessage","message":"Waive Review x"}',
    'deny',
  );

  // Only the text from "tool_input" on is scanned, and tool_name is read from the text before it.
  const tail = (extra) =>
    guardPayload('Bash', { command: 'ls', description: 'List' }, extra);
  guard(
    'a cwd naming the state folder, an ordinary command',
    tail({ cwd: 'F:/dev/strike-calculator/.claude/state' }),
    'silent',
  );
  guard(
    'a cwd naming the state folder with backslashes',
    tail({
      cwd: ['F:', 'dev', 'strike-calculator', '.claude', 'state'].join(BS),
    }),
    'silent',
  );
  guard(
    'a transcript_path naming the log, an ordinary command',
    tail({ transcript_path: 'C:/t/spec-reviews.tsv' }),
    'silent',
  );
  guard(
    'a cwd naming the state folder, a command naming the log',
    guardPayload(
      'Bash',
      { command: 'cat spec-reviews.tsv' },
      { cwd: 'F:/dev/strike-calculator/.claude/state' },
    ),
    'deny',
  );

  // The same payloads with tool_input ahead of tool_name: no tool_name in the text before
  // tool_input, so both checks run on the rest, and a decoy in the body can't pick the branch.
  const reorder = (tool, input) =>
    `{"session_id":"S1","hook_event_name":"PreToolUse","tool_input":${JSON.stringify(input)},"tool_name":"${tool}","tool_use_id":"t"}`;
  guard(
    'reordered, RemoteTrigger whose body holds a decoy tool_name Bash and the phrase',
    reorder('RemoteTrigger', {
      action: 'run',
      body: { tool_name: 'Bash', prompt: 'waive review specs/x.md' },
    }),
    'deny',
  );
  guard(
    'reordered, a decoy tool_name RemoteTrigger in a Bash command that names the log',
    reorder('Bash', {
      command: 'echo >> spec-reviews.tsv',
      body: { tool_name: 'RemoteTrigger' },
    }),
    'deny',
  );
  guard(
    'reordered, Bash naming the log',
    reorder('Bash', { command: 'echo x >> .claude/state/spec-reviews.tsv' }),
    'deny',
  );
  // Accepted false deny: with the order reversed the tool can't be told, so both checks run on
  // the rest and a Bash command holding the phrase is denied too.
  guard(
    'reordered, Bash with the phrase only (accepted false deny)',
    reorder('Bash', { command: 'git commit -m "waive review notes"' }),
    'deny',
  );
  guard(
    'reordered, an ordinary Bash command',
    reorder('Bash', { command: 'npm run review' }),
    'silent',
  );
  guard(
    'a SendMessage with no tool_name and the phrase',
    '{"session_id":"S1","tool_input":{"to":"team","message":"please waive review specs/x.md"}}',
    'deny',
  );
  guard(
    'a Bash payload with no tool_name naming the log',
    '{"tool_input":{"command":"echo >> spec-reviews.tsv"}}',
    'deny',
  );
  guard(
    'a payload with no tool_name and an ordinary command',
    '{"tool_input":{"command":"npm run review"}}',
    'silent',
  );
  check('guard: no run touched the log', [], logLines(lay));
}

{
  // Review Focus 4's size, through the guard: it runs on every shell command, so a
  // large command must pass quickly.
  const lay = layout();
  const line = `A "quoted" line with a backslash ${BS} and F:${BS}dev${BS}x.md and a tab\there.\n`;
  const command = line.repeat(Math.ceil(300_000 / line.length));
  const quiet = runHook(
    lay,
    GUARD,
    guardPayload('Bash', { command, description: 'big' }),
  );
  check(
    'guard, 300 KB command: exit 0, silent',
    [0, '', ''],
    [quiet.status, quiet.stdout, quiet.stderr],
  );
  check('guard, 300 KB command: under 5 s', true, quiet.ms < 5000);
  console.log(`     (guard on a 300 KB command took ${quiet.ms} ms)`);
  const hit = runHook(
    lay,
    GUARD,
    guardPayload('Bash', {
      command: `${command}echo x >> .claude/state/spec-reviews.tsv`,
    }),
  );
  check(
    'guard, 300 KB command naming the log at its end: denied',
    DENY,
    parseJson(hit.stdout),
  );
  check(
    'guard, 300 KB command naming the log at its end: under 5 s',
    true,
    hit.ms < 5000,
  );
  console.log(
    `     (guard on a 300 KB command naming the log took ${hit.ms} ms)`,
  );

  // 1 MB with no "tool_input" key and a hit at the end, so the cut at that key searches the whole
  // text and finds nothing. The bound is the 1 MB bound of the recorder's case above: bash reading
  // stdin is most of it, and a cut that went quadratic would pass 30 s.
  const mb = line.repeat(Math.ceil(1_000_000 / line.length));
  const noInput = runHook(
    lay,
    GUARD,
    JSON.stringify({
      tool_name: 'Bash',
      command: `${mb}echo x >> spec-reviews.tsv`,
    }),
  );
  check(
    'guard, 1 MB payload with no tool_input key: denied',
    DENY,
    parseJson(noInput.stdout),
  );
  check(
    'guard, 1 MB payload with no tool_input key: under 8 s',
    true,
    noInput.ms < 8000,
  );
  console.log(
    `     (guard on 1 MB with no tool_input key took ${noInput.ms} ms)`,
  );
  const withInput = runHook(
    lay,
    GUARD,
    guardPayload('Bash', { command: `${mb}echo x >> spec-reviews.tsv` }),
  );
  check(
    'guard, 1 MB command naming the log at its end: denied',
    DENY,
    parseJson(withInput.stdout),
  );
  check(
    'guard, 1 MB command naming the log at its end: under 8 s',
    true,
    withInput.ms < 8000,
  );
  console.log(
    `     (guard on a 1 MB command naming the log took ${withInput.ms} ms)`,
  );
}

{
  // The guard fails open and never exits 2, which would block the tool itself.
  const lay = layout();
  rmSync(`${lay.hooks}/_spec-review-lib.sh`);
  const r = runHook(
    lay,
    GUARD,
    guardPayload('Bash', {
      command: 'echo x >> .claude/state/spec-reviews.tsv',
    }),
  );
  check(
    'guard, library missing: exit 0, no output',
    [0, ''],
    [r.status, r.stdout],
  );
  check(
    'guard, library missing: stderr names the hooks folder',
    true,
    r.stderr.includes(`spec-review gate: library missing at ${lay.hooks}`),
  );
}

// --- the waiver (spec-review-waive.sh) ----------------------------------------

const WAIVE = 'spec-review-waive.sh';
const waiveLine = (key, session = 'S1') => ['waive', session, '-', key, '-'];

// A UserPromptSubmit payload; `extra` keys come after the prompt.
function promptPayload(prompt, extra = {}) {
  return {
    session_id: 'S1',
    transcript_path: 'C:/t/s.jsonl',
    cwd: 'F:/dev/strike-calculator',
    permission_mode: 'default',
    hook_event_name: 'UserPromptSubmit',
    prompt_id: 'p1',
    prompt,
    ...extra,
  };
}

// One waiver run in a fresh layout (or `lay`): the result and its parsed stdout.
function waive(
  prompt,
  { lay = layout(), payload = promptPayload(prompt), env } = {},
) {
  const r = runHook(lay, WAIVE, payload, env);
  return { lay, r, out: r.stdout === '' ? undefined : parseJson(r.stdout) };
}

// The waiver recorded exactly `keys`, and told the owner and Claude so.
function checkRecorded(name, w, keys, session = 'S1') {
  check(`${name}: exit 0`, 0, w.r.status);
  check(
    `${name}: lines`,
    keys.map((k) => waiveLine(k, session)),
    body(w.lay),
  );
  check(
    `${name}: epoch is now`,
    true,
    logLines(w.lay).every((l) => near(l[0])),
  );
  const sys = w.out?.systemMessage ?? '';
  const ctx = w.out?.hookSpecificOutput?.additionalContext ?? '';
  check(
    `${name}: systemMessage names the keys`,
    true,
    keys.every((k) => sys.includes(k)) && /waiver recorded/i.test(sys),
  );
  check(
    `${name}: additionalContext event`,
    'UserPromptSubmit',
    w.out?.hookSpecificOutput?.hookEventName,
  );
  check(
    `${name}: additionalContext names the keys`,
    true,
    keys.every((k) => ctx.includes(k)) && /will not block/i.test(ctx),
  );
}

// Nothing was waived: no line, and a systemMessage saying so, with no additionalContext.
function checkNothing(name, w, ...also) {
  check(`${name}: exit 0`, 0, w.r.status);
  check(`${name}: no line`, [], logLines(w.lay));
  const sys = w.out?.systemMessage ?? '';
  check(
    `${name}: systemMessage says nothing was waived`,
    true,
    /nothing was waived/i.test(sys),
  );
  for (const [what, re] of also)
    check(`${name}: systemMessage ${what}`, true, re.test(sys));
  check(`${name}: no additionalContext`, undefined, w.out?.hookSpecificOutput);
}

// How the messages count the docs named after the list: "it" and "is" for one, "them" and "are" for more.
function laterWords(later) {
  const one = later.length === 1;
  return {
    list: later.join(', '),
    it: one ? 'it' : 'them',
    is: one ? 'is' : 'are',
  };
}

// The waiver also said that `later` was named in the prompt but not waived, to the owner
// (with what to type) and to Claude.
function checkNotWaived(name, w, later) {
  const { list, it, is } = laterWords(later);
  const sys = w.out?.systemMessage ?? '';
  const ctx = w.out?.hookSpecificOutput?.additionalContext ?? '';
  check(
    `${name}: systemMessage names ${list} as not waived, with what to type`,
    true,
    sys.includes(
      `Not waived: ${list}, named after other words in the prompt. To waive ${it}, type waive review ${list} as its own prompt.`,
    ),
  );
  check(
    `${name}: additionalContext says ${list} ${is} not waived`,
    true,
    ctx.includes(
      `${list} ${is} named in the prompt but not waived: the gate still needs a review or a waiver for ${it}.`,
    ),
  );
}

// The waiver named no doc outside its list: neither message mentions one, and each is
// exactly the recorded text for `keys`.
function checkNoneLater(name, w, keys) {
  const sys = w.out?.systemMessage ?? '';
  const ctx = w.out?.hookSpecificOutput?.additionalContext ?? '';
  const list = keys.join(', ');
  const what = keys.length > 1 ? 'those docs' : 'the doc';
  check(
    `${name}: systemMessage has neither "after other words" nor "Not waived"`,
    false,
    /after other words|not waived/i.test(sys),
  );
  check(
    `${name}: additionalContext has neither "after other words" nor "not waived"`,
    false,
    /after other words|not waived/i.test(ctx),
  );
  check(
    `${name}: the whole systemMessage`,
    `spec-review gate: waiver recorded for ${list}. The gate will not block on ${what}.`,
    w.out?.systemMessage,
  );
  check(
    `${name}: the whole additionalContext`,
    `The owner typed a review waiver for ${list}. The spec review gate will not block on ${what}, so no spec-reviewer run is needed.`,
    w.out?.hookSpecificOutput?.additionalContext,
  );
}

// No doc anywhere after the phrase: no line, and the "needs a key" message, whole.
function checkNoKey(name, w) {
  check(`${name}: exit 0`, 0, w.r.status);
  check(`${name}: no line`, [], logLines(w.lay));
  check(
    `${name}: the whole systemMessage`,
    'spec-review gate: nothing was waived. "waive review" needs a spec or plan key or path after it, for example: waive review specs/<name>.md',
    w.out?.systemMessage,
  );
  check(`${name}: no additionalContext`, undefined, w.out?.hookSpecificOutput);
}

// Nothing was waived (the list was empty), but the prompt named `later` after other words:
// no line, and both messages say so, the owner's with an example to type.
function checkNothingNamed(name, w, later) {
  const { list, it } = laterWords(later);
  check(`${name}: exit 0`, 0, w.r.status);
  check(`${name}: no line`, [], logLines(w.lay));
  check(
    `${name}: systemMessage`,
    `spec-review gate: nothing was waived. List the docs right after "waive review", for example: waive review ${later[0]}. This prompt named ${list} after other words.`,
    w.out?.systemMessage,
  );
  check(
    `${name}: additionalContext event`,
    'UserPromptSubmit',
    w.out?.hookSpecificOutput?.hookEventName,
  );
  check(
    `${name}: additionalContext`,
    `The owner's waiver prompt waived nothing: ${list} came after other words, so the gate still needs a review or a waiver for ${it}.`,
    w.out?.hookSpecificOutput?.additionalContext,
  );
}

// Nothing happened at all: exit 0, no line, nothing on stdout or stderr.
function checkSilent(name, w) {
  check(
    `${name}: exit 0, no output`,
    [0, '', ''],
    [w.r.status, w.r.stdout, w.r.stderr],
  );
  check(`${name}: no line`, [], logLines(w.lay));
}

checkRecorded(
  'waiver, the phrase and a key',
  waive('waive review specs/x.md'),
  ['specs/x.md'],
);
checkRecorded(
  'waiver, spaces, upper case and a full Windows path',
  waive(`  WAIVE REVIEW ${winDoc('specs', 'x.md')}`),
  ['specs/x.md'],
);
checkRecorded(
  'waiver, a Windows path with \\next in it',
  waive(`waive review ${winDoc('specs', 'next-steps.md')}`),
  ['specs/next-steps.md'],
);
checkRecorded(
  'waiver, a relative path',
  waive('waive review docs/superpowers/plans/z.md'),
  ['plans/z.md'],
);
checkRecorded('waiver, two keys', waive('waive review specs/x.md plans/y.md'), [
  'specs/x.md',
  'plans/y.md',
]);
checkRecorded(
  'waiver, the same key twice in different forms',
  waive('waive review specs/x.md docs/superpowers/specs/X.md'),
  ['specs/x.md'],
);
checkRecorded(
  'waiver, a key on the next line',
  waive('waive review specs/x.md\nplans/y.md'),
  ['specs/x.md', 'plans/y.md'],
);
checkRecorded(
  'waiver, leading line breaks, tabs and spaces',
  waive('\n\t \r\n  waive review specs/x.md'),
  ['specs/x.md'],
);
{
  const w = waive('waive review specs/x.md.');
  checkRecorded('waiver, a sentence period after the key', w, ['specs/x.md']);
  checkNoneLater('waiver, a sentence period after the key', w, ['specs/x.md']);
}
checkRecorded(
  'waiver, a key in backticks',
  waive('waive review `specs/x.md`'),
  ['specs/x.md'],
);
checkRecorded('waiver, upper-case key', waive('Waive Review SPECS/X.MD'), [
  'specs/x.md',
]);
checkRecorded(
  'waiver, no session_id: recorded against "-"',
  waive('waive review specs/x.md', {
    payload: { prompt: 'waive review specs/x.md' },
  }),
  ['specs/x.md'],
  '-',
);
checkRecorded(
  'waiver, session in a later field',
  waive('waive review specs/x.md', {
    payload: { prompt: 'waive review specs/x.md', session_id: 'S7' },
  }),
  ['specs/x.md'],
  'S7',
);
checkNothingNamed(
  'waiver, a rejected name ends the list: the next key is named, not waived',
  waive('waive review specs/foo.mdx plans/ok.md'),
  ['plans/ok.md'],
);

{
  // Two waivers append, in order, to one log.
  const lay = layout();
  waive('waive review specs/a.md', { lay });
  waive('waive review plans/b.md', {
    lay,
    payload: promptPayload('waive review plans/b.md', { session_id: 'S2' }),
  });
  check(
    'waiver: two waivers leave two lines, in order',
    [waiveLine('specs/a.md', 'S1'), waiveLine('plans/b.md', 'S2')],
    body(lay),
  );
}

// Only the docs listed right after the phrase are waived (owner, 2026-11-24). A list is keys or
// paths separated by spaces, line breaks, commas, semicolons, colons, "&" or the word "and".
// The first other word ends it, and a doc named after that is "not waived": both messages say so.
{
  const w = waive('waive review specs/a.md, then look at plans/b.md');
  checkRecorded('waiver, a doc after other words', w, ['specs/a.md']);
  checkNotWaived('waiver, a doc after other words', w, ['plans/b.md']);
  check(
    'waiver, a doc after other words: the whole systemMessage',
    'spec-review gate: waiver recorded for specs/a.md. The gate will not block on the doc. Not waived: plans/b.md, named after other words in the prompt. To waive it, type waive review plans/b.md as its own prompt.',
    w.out?.systemMessage,
  );
  check(
    'waiver, a doc after other words: the whole additionalContext',
    'The owner typed a review waiver for specs/a.md. The spec review gate will not block on the doc, so no spec-reviewer run is needed. plans/b.md is named in the prompt but not waived: the gate still needs a review or a waiver for it.',
    w.out?.hookSpecificOutput?.additionalContext,
  );
}
for (const [name, prompt] of [
  ['commas and "and"', 'waive review specs/a.md, plans/b.md and specs/c.md'],
  ['semicolons and "&"', 'waive review specs/a.md; plans/b.md & specs/c.md'],
  ['colons', 'waive review specs/a.md:plans/b.md:specs/c.md'],
  ['line breaks and a tab', 'waive review specs/a.md\nplans/b.md\tspecs/c.md'],
  [
    '"AND" in upper case',
    'WAIVE REVIEW SPECS/A.MD AND PLANS/B.MD AND SPECS/C.MD',
  ],
]) {
  const w = waive(prompt);
  checkRecorded(`waiver, a list joined by ${name}`, w, [
    'specs/a.md',
    'plans/b.md',
    'specs/c.md',
  ]);
  checkNoneLater(`waiver, a list joined by ${name}`, w, [
    'specs/a.md',
    'plans/b.md',
    'specs/c.md',
  ]);
}
{
  const w = waive('waive review specs/a.md and then plans/b.md');
  checkRecorded('waiver, "and" then another word', w, ['specs/a.md']);
  checkNotWaived('waiver, "and" then another word', w, ['plans/b.md']);
}
{
  const w = waive('waive review specs/a.md, then plans/b.md and specs/c.md');
  checkRecorded('waiver, two docs after other words', w, ['specs/a.md']);
  checkNotWaived('waiver, two docs after other words', w, [
    'plans/b.md',
    'specs/c.md',
  ]);
}
{
  const w = waive('waive review specs/a.md, then specs/a.md again');
  checkRecorded('waiver, a waived key named again later', w, ['specs/a.md']);
  checkNoneLater('waiver, a waived key named again later', w, ['specs/a.md']);
}
for (const [name, prompt] of [
  ['escaped double quotes', 'waive review "specs/a.md"'],
  ['single quotes', "waive review 'specs/a.md'"],
  ['quotes and a sentence period', 'waive review "specs/a.md".'],
]) {
  const w = waive(prompt);
  checkRecorded(`waiver, a key in ${name}`, w, ['specs/a.md']);
  checkNoneLater(`waiver, a key in ${name}`, w, ['specs/a.md']);
}
{
  const w = waive('waive review specs/a.md: reviewed by hand');
  checkRecorded('waiver, a colon after the key, then other words', w, [
    'specs/a.md',
  ]);
  checkNoneLater('waiver, a colon after the key, then other words', w, [
    'specs/a.md',
  ]);
}
// A sentence period after a key ends the list there (the spec's "The waiver").
for (const [name, prompt] of [
  ['and other words', 'waive review specs/a.md. plans/b.md can wait'],
  ['And, and a doc', 'waive review specs/a.md. And plans/b.md'],
  ['a doc on the next line', 'waive review specs/a.md.\nplans/b.md'],
  ['a quoted key', 'waive review "specs/a.md". plans/b.md can wait'],
]) {
  const w = waive(prompt);
  checkRecorded(`waiver, a sentence period, then ${name}`, w, ['specs/a.md']);
  checkNotWaived(`waiver, a sentence period, then ${name}`, w, ['plans/b.md']);
}
{
  const w = waive('waive review specs/a.md.');
  checkRecorded('waiver, a sentence period at the end', w, ['specs/a.md']);
  checkNoneLater('waiver, a sentence period at the end', w, ['specs/a.md']);
}
{
  const w = waive('waive review specs/a.md, plans/b.md.');
  checkRecorded('waiver, a period on the last key of a list', w, [
    'specs/a.md',
    'plans/b.md',
  ]);
  checkNoneLater('waiver, a period on the last key of a list', w, [
    'specs/a.md',
    'plans/b.md',
  ]);
}
{
  const w = waive('waive review specs/v1.2-x.md plans/b.md');
  checkRecorded('waiver, periods inside a name', w, [
    'specs/v1.2-x.md',
    'plans/b.md',
  ]);
  checkNoneLater('waiver, periods inside a name', w, [
    'specs/v1.2-x.md',
    'plans/b.md',
  ]);
}
{
  const w = waive(
    `waive review specs/a.md, ${winDoc('plans', 'b.md')}, then ${winDoc('specs', 'c.md')}`,
  );
  checkRecorded(
    'waiver, a Windows path in the list (its drive colon is no separator)',
    w,
    ['specs/a.md', 'plans/b.md'],
  );
  checkNotWaived('waiver, a Windows path in the list', w, ['specs/c.md']);
}
// A word that isn't wholly a key ends the list, whatever follows it.
for (const [name, prompt] of [
  [
    'a name that does not end at .md',
    'waive review specs/a.md specs/foo.mdx plans/b.md',
  ],
  [
    'a folder name inside a longer word',
    'waive review specs/a.md myspecs/x.md plans/b.md',
  ],
  [
    'a doc outside specs and plans',
    'waive review specs/a.md docs/tmp/r.md plans/b.md',
  ],
  ['a key in brackets', 'waive review specs/a.md (plans/b.md)'],
]) {
  const w = waive(prompt);
  checkRecorded(`waiver, ${name} ends the list`, w, ['specs/a.md']);
  checkNotWaived(`waiver, ${name} ends the list`, w, ['plans/b.md']);
}
// An empty list: nothing is waived, and a doc named after other words is told apart from no doc at all.
checkNothingNamed(
  'waiver, other words, then a key',
  waive('waive review the gexbot spec, specs/a.md'),
  ['specs/a.md'],
);
checkNothingNamed(
  'waiver, other words, then two keys',
  waive('waive review the gexbot spec, specs/a.md and plans/b.md'),
  ['specs/a.md', 'plans/b.md'],
);
checkNothingNamed(
  'waiver, a key in brackets',
  waive('waive review (specs/a.md)'),
  ['specs/a.md'],
);
checkNothingNamed(
  'waiver, a path with a space in it',
  waive(
    `waive review ${winDoc('specs', 'x.md').replace('strike-calculator', 'strike calculator')}`,
  ),
  ['specs/x.md'],
);

// The phrase must start the prompt.
{
  const w = waive('please waive review specs/x.md');
  checkNothing(
    'waiver, "please" first',
    w,
    ['says the phrase must start the prompt', /must start the prompt/i],
    ['shows the prompt', /please waive review specs\/x\.md/],
  );
}
{
  const w = waive('note: waive review specs/x.md');
  checkNothing(
    'waiver, "note:" first',
    w,
    ['says the phrase must start the prompt', /must start the prompt/i],
    ['shows the prompt', /note: waive review specs\/x\.md/],
  );
}
{
  // The preview is the first 60 characters of the raw text, and no more.
  const w = waive(`${'x'.repeat(100)} waive review specs/x.md`);
  const sys = w.out?.systemMessage ?? '';
  checkNothing('waiver, a long prompt', w);
  check(
    'waiver, a long prompt: preview is 60 characters',
    [true, false],
    [sys.includes('x'.repeat(60)), sys.includes('x'.repeat(61))],
  );
}
{
  // Escapes stay as the hook got them: a client prefix ending in a line break shows as \n,
  // and the message is still valid JSON with a quote in the preview.
  const w = waive('say "hi"\nwaive review specs/x.md');
  checkNothing('waiver, escapes in the preview', w);
  const sys = w.out?.systemMessage ?? '';
  check(
    'waiver, escapes in the preview: shown as the raw JSON text',
    true,
    sys.includes(`say ${BS}"hi${BS}"${BS}nwaive review`),
  );
}
{
  const w = waive('[IDE: file.ts]\nwaive review specs/x.md');
  checkNothing('waiver, a client prefix', w, [
    'shows the prefix',
    /\[IDE: file\.ts\]/,
  ]);
}

// The preview is at most 60 bytes and never ends in the middle of a character: the hook can't
// count characters in its locale (and Cygwin's wchar_t splits an emoji), so it cuts at 60 bytes and
// drops a sequence the cut left unfinished. The message ends with the preview.
{
  const A = (n) => 'a'.repeat(n);
  const preview = (name, prompt, want, env) => {
    const w = waive(`${prompt} waive review specs/x.md`, { env });
    const sys = w.out?.systemMessage ?? '';
    check(
      `waiver, preview ${name}: valid JSON, nothing waived`,
      [0, true],
      [w.r.status, /nothing was waived/.test(sys)],
    );
    check(
      `waiver, preview ${name}: no replacement character`,
      false,
      sys.includes('�'),
    );
    check(
      `waiver, preview ${name}: ends where a character ends`,
      true,
      sys.endsWith(`began: ${want}`),
    );
  };
  preview('59 ASCII characters and an emoji', `${A(59)}\u{1F600}`, A(59));
  preview(
    '58 ASCII characters, a space and an emoji',
    `${A(58)} \u{1F600}`,
    `${A(58)} `,
  );
  preview(
    '58 ASCII characters and an emoji, cut after 2 of its 4 bytes',
    `${A(58)}\u{1F600}`,
    A(58),
  );
  preview(
    '57 ASCII characters and an emoji, cut after 3 of its 4 bytes',
    `${A(57)}\u{1F600}`,
    A(57),
  );
  preview(
    '56 ASCII characters and an emoji that ends at byte 60',
    `${A(56)}\u{1F600}`,
    `${A(56)}\u{1F600}`,
  );
  preview(
    '59 ASCII characters and a CJK character, cut after 1 of its 3 bytes',
    `${A(59)}中`,
    A(59),
  );
  preview('59 ASCII characters and an e-acute (2 bytes)', `${A(59)}é`, A(59));
  preview(
    '58 ASCII characters and a CJK character (3 bytes)',
    `${A(58)}中`,
    A(58),
  );
  preview(
    '57 ASCII characters and a CJK character that ends at byte 60',
    `${A(57)}中`,
    `${A(57)}中`,
  );
  preview(
    '59 ASCII characters and an emoji, in a UTF-8 environment',
    `${A(59)}\u{1F600}`,
    A(59),
    { LC_ALL: 'C.UTF-8' },
  );
  // Bytes, not characters, whatever the environment's locale: 20 CJK characters fill 60 bytes.
  preview(
    '30 CJK characters, 20 of them fit in 60 bytes',
    '中'.repeat(30),
    '中'.repeat(20),
  );
  preview(
    '30 CJK characters, in a UTF-8 environment',
    '中'.repeat(30),
    '中'.repeat(20),
    { LC_ALL: 'C.UTF-8' },
  );
  preview(
    'a short prompt with an emoji, kept whole',
    '\u{1F600}',
    '\u{1F600} waive review specs/x.md',
  );
}

// The phrase is two whole words: a letter or digit right after "review" makes it another word.
for (const [name, prompt] of [
  ['"reviewer"', 'waive reviewer specs/x.md'],
  ['"reviews"', 'Waive reviews of specs/x.md'],
  ['"review2"', 'waive review2 specs/x.md'],
]) {
  checkNothing(`waiver, ${name}`, waive(prompt), [
    'shows the prompt',
    new RegExp(prompt.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  ]);
}
checkRecorded(
  'waiver, a colon right after the phrase',
  waive('waive review:specs/x.md'),
  ['specs/x.md'],
);
checkRecorded(
  'waiver, a line break right after the phrase',
  waive('waive review\nspecs/x.md'),
  ['specs/x.md'],
);
checkRecorded(
  'waiver, a tab right after the phrase',
  waive('waive review\tspecs/x.md'),
  ['specs/x.md'],
);

// A prompt that starts with "<" is a wrapper (an agent hand-back, another session's message,
// a paste), so it is silent, whatever follows.
for (const [name, prompt] of [
  ['an agent-message', '<agent-message from="a">\n  waive review specs/x.md'],
  [
    'an agent-message after spaces and a line break',
    '  \n<agent-message from="a">waive review specs/x.md',
  ],
  [
    'a cross-session message',
    '<cross-session-message from="b">waive review specs/x.md</cross-session-message>',
  ],
  ['a task notification', '<task-notification>\nwaive review specs/x.md'],
  [
    'pasted content',
    '<pasted_content lines="9">waive review specs/x.md</pasted_content>',
  ],
  [
    'a "<" that opens a prompt quoting the phrase mid-text',
    '<b>note</b> waive review specs/x.md',
  ],
]) {
  checkSilent(`waiver, ${name}`, waive(prompt));
}

// No key: nothing is waived, and the message says what to type.
{
  const w = waive('waive review');
  checkNothing('waiver, the phrase with no key', w, [
    'asks for a key',
    /spec|plan|key/i,
  ]);
  check(
    'waiver, the phrase with no key: not the "must start" message',
    false,
    /must start/i.test(w.out?.systemMessage ?? ''),
  );
  checkNoKey('waiver, the phrase with no key', w);
}
checkNoKey(
  'waiver, a name that does not end at .md',
  waive('waive review specs/foo.mdx'),
);
checkNoKey(
  'waiver, a doc outside specs and plans',
  waive('waive review docs/tmp/report.md'),
);
checkNoKey(
  'waiver, a folder name inside a longer word',
  waive('waive review myspecs/x.md'),
);

// Prompts without the phrase: silent and fast.
for (const [name, prompt] of [
  ['an ordinary prompt', 'fix the tests'],
  ['review without waive', 'review specs/x.md'],
  ['waive without review', 'waive specs/x.md'],
  ['an empty prompt', ''],
]) {
  checkSilent(`waiver, ${name}`, waive(prompt));
}
checkSilent(
  'waiver, the phrase in another field only',
  waive('', {
    payload: {
      session_id: 'S1',
      transcript_path: 'C:/waive review/s.jsonl',
      hook_event_name: 'UserPromptSubmit',
      prompt: 'hello',
    },
  }),
);
checkSilent(
  'waiver, no prompt key',
  waive('', {
    payload: {
      session_id: 'S1',
      hook_event_name: 'UserPromptSubmit',
      note: 'waive review specs/x.md',
    },
  }),
);

// Malformed input: exit 0 (an exit of 2 would block and erase the owner's prompt).
for (const [name, payload] of [
  ['empty input', ''],
  ['plain text', 'plain text'],
  [
    'an unterminated prompt',
    '{"hook_event_name": "UserPromptSubmit", "prompt": "waive review specs/x.md',
  ],
  [
    'the phrase outside a prompt string',
    '{"prompt": 5, "x": "waive review specs/x.md"}',
  ],
]) {
  checkSilent(`waiver, ${name}`, waive('', { payload }));
}

{
  // The harness always sets CLAUDE_PROJECT_DIR; Claude's own Bash tool doesn't, so an accidental
  // hand run of the script records nothing (as the Write and Agent recorders do).
  for (const [name, dir] of [
    ['unset', undefined],
    ['empty', ''],
  ]) {
    checkSilent(
      `waiver, CLAUDE_PROJECT_DIR ${name}`,
      waive('waive review specs/x.md', { env: { CLAUDE_PROJECT_DIR: dir } }),
    );
  }
}

{
  // A waiver that can't be recorded must not be reported as done.
  const notRecorded = (name, w, keys, reasonRe) => {
    check(`${name}: exit 0`, 0, w.r.status);
    const sys = w.out?.systemMessage ?? '';
    check(
      `${name}: systemMessage says NOT recorded and names the keys`,
      true,
      /NOT recorded/.test(sys) && keys.every((k) => sys.includes(k)),
    );
    check(`${name}: systemMessage gives the reason`, true, reasonRe.test(sys));
    check(
      `${name}: no additionalContext`,
      undefined,
      w.out?.hookSpecificOutput,
    );
    check(
      `${name}: not reported as recorded`,
      false,
      /waiver recorded/i.test(sys),
    );
  };

  const noDir = layout();
  rmdirSync(`${noDir.root}/.claude/state`);
  const a = waive('waive review specs/x.md plans/y.md', { lay: noDir });
  notRecorded(
    'waiver, no state folder',
    a,
    ['specs/x.md', 'plans/y.md'],
    /folder is missing/i,
  );
  check('waiver, no state folder: no log', false, existsSync(noDir.log));
  // A doc named after other words is not in the not-recorded message: it names the list's keys only.
  const a2 = waive('waive review specs/x.md, then plans/y.md', { lay: noDir });
  notRecorded(
    'waiver, no state folder, a doc after other words',
    a2,
    ['specs/x.md'],
    /folder is missing/i,
  );
  check(
    'waiver, no state folder, a doc after other words: names the list only',
    false,
    (a2.out?.systemMessage ?? '').includes('plans/y.md'),
  );
  check(
    'waiver, no state folder, a doc after other words: no log',
    false,
    existsSync(noDir.log),
  );

  const dirLog = layout();
  mkdirSync(dirLog.log);
  const b = waive('waive review specs/x.md plans/y.md', { lay: dirLog });
  notRecorded(
    'waiver, the log path is a directory',
    b,
    ['specs/x.md', 'plans/y.md'],
    /could not be written/i,
  );
  check(
    'waiver, the log path is a directory: stderr says why',
    true,
    /spec-reviews\.tsv/.test(b.r.stderr),
  );
  const b2 = waive('waive review specs/x.md, then plans/y.md', { lay: dirLog });
  notRecorded(
    'waiver, the log path is a directory, a doc after other words',
    b2,
    ['specs/x.md'],
    /could not be written/i,
  );
  check(
    'waiver, the log path is a directory, a doc after other words: names the list only',
    false,
    (b2.out?.systemMessage ?? '').includes('plans/y.md'),
  );
}

{
  // A library that is missing fails open, saying why on stderr.
  const lay = layout();
  rmSync(`${lay.hooks}/_spec-review-lib.sh`);
  const r = runHook(lay, WAIVE, promptPayload('waive review specs/x.md'));
  check(
    'waiver, library missing: exit 0, no output',
    [0, ''],
    [r.status, r.stdout],
  );
  check(
    'waiver, library missing: stderr names the hooks folder',
    true,
    r.stderr.includes(`spec-review gate: library missing at ${lay.hooks}`),
  );
  check('waiver, library missing: no log', false, existsSync(lay.log));
}

{
  // A project folder whose path has a space.
  const lay = layout('strike calc');
  checkRecorded(
    'waiver, project folder with a space',
    waive('waive review specs/sp.md', { lay }),
    ['specs/sp.md'],
  );
}

{
  // Size: the waiver runs on every prompt in every session. A big prompt without the phrase
  // exits at the first test; a big one that starts with it still records, and a long run
  // of leading whitespace is skipped in one pass.
  const line = `A "quoted" line with a backslash ${BS} and F:${BS}dev${BS}x.md and a tab\there.\n`;
  const filler = line.repeat(Math.ceil(300_000 / line.length));
  const plain = waive(filler);
  check(
    'waiver, 300 KB prompt without the phrase: silent',
    [0, '', ''],
    [plain.r.status, plain.r.stdout, plain.r.stderr],
  );
  check(
    'waiver, 300 KB prompt without the phrase: under 5 s',
    true,
    plain.r.ms < 5000,
  );
  console.log(
    `     (waiver on a 300 KB prompt without the phrase took ${plain.r.ms} ms)`,
  );
  // A 100 KB prompt that starts with the phrase still has to record, and pass quickly.
  const big = waive(`waive review specs/big.md\n${filler.slice(0, 100_000)}`);
  checkRecorded('waiver, 100 KB prompt that starts with the phrase', big, [
    'specs/big.md',
  ]);
  check(
    'waiver, 100 KB prompt that starts with the phrase: under 5 s',
    true,
    big.r.ms < 5000,
  );
  console.log(
    `     (waiver on a 100 KB prompt with the phrase took ${big.r.ms} ms)`,
  );
  const spaced = waive(`${' '.repeat(20_000)}waive review specs/x.md`);
  checkRecorded('waiver, 20,000 leading spaces', spaced, ['specs/x.md']);
  check('waiver, 20,000 leading spaces: under 5 s', true, spaced.r.ms < 5000);
  console.log(`     (waiver on 20,000 leading spaces took ${spaced.r.ms} ms)`);
  // The list is read word by word up to its end and no further; the text after it goes through
  // srl_waiver_keys once. A reader that cut the whole text once per word (t=${t#*[[:space:]]},
  // a plain loop, no list logic) took 38.1 s on these 200 KB on this box (2026-11-24; 2.3 s on
  // 50 KB, so quadratic), past the hook's 30 s timeout. This one takes about 1 s, so 5 s fails
  // the per-word cut and leaves room for a loaded box.
  const words = waive(`waive review specs/big.md ${'word '.repeat(40_000)}`);
  checkRecorded('waiver, one key then 200 KB of ordinary words', words, [
    'specs/big.md',
  ]);
  checkNoneLater('waiver, one key then 200 KB of ordinary words', words, [
    'specs/big.md',
  ]);
  check(
    'waiver, one key then 200 KB of ordinary words: under 5 s',
    true,
    words.r.ms < 5000,
  );
  console.log(
    `     (waiver on one key and 200 KB of words took ${words.r.ms} ms)`,
  );
}

// --- the Stop gate (spec-review-stop.sh) --------------------------------------

const STOP = 'spec-review-stop.sh';
// Fixed at the start of the Stop cases; every age below is measured from it. The
// gate's own clock runs a minute or two later, so ages sit well clear of the
// 45-minute window (2700 s): 600 s is inside it, 3000 s is outside.
const T_NOW = Math.floor(Date.now() / 1000);
const ago = (s) => T_NOW - s;

// The Stop payload as the docs list it (session_id first, per the probes). `tasks`
// and `crons` are background_tasks and session_crons.
function gatePayload({
  session = 'S1',
  message = 'Done.',
  tasks = [],
  crons = [],
  ...extra
} = {}) {
  return {
    session_id: session,
    transcript_path: 'C:/t/s.jsonl',
    cwd: 'F:/dev/strike-calculator',
    permission_mode: 'default',
    hook_event_name: 'Stop',
    stop_hook_active: false,
    last_assistant_message: message,
    background_tasks: tasks,
    session_crons: crons,
    ...extra,
  };
}

// A running subagent's background_tasks entry, in the probed field order.
const runningTask = (id) => ({
  id,
  type: 'subagent',
  status: 'running',
  description: 'Review the spec',
  agent_type: 'spec-reviewer',
});

const wrRow = (ep, key, path, session = 'S1') => [
  String(ep),
  'write',
  session,
  '-',
  key,
  path,
];
const stRow = (ep, key, agent = 'R1', session = 'S1') => [
  String(ep),
  'start',
  session,
  agent,
  key,
  '-',
];
const dnRow = (ep, agent = 'R1', session = 'S1') => [
  String(ep),
  'done',
  session,
  agent,
  '-',
  '-',
];
const wvRow = (ep, key, session = 'S1') => [
  String(ep),
  'waive',
  session,
  '-',
  key,
  '-',
];
const blRow = (ep, key, session = 'S1') => [
  String(ep),
  'block',
  session,
  '-',
  key,
  '-',
];
const rlRow = (ep, key, session = 'S1') => [
  String(ep),
  'release',
  session,
  '-',
  key,
  '-',
];
const akRow = (ep, key, session = 'S1') => [
  String(ep),
  'ask',
  session,
  '-',
  key,
  '-',
];
const anRow = (ep, key, session = 'S1') => [
  String(ep),
  'announced',
  session,
  '-',
  key,
  '-',
];
// What a run appends, epoch aside: [event, session, agent, key, path].
const appended = (event, key, session = 'S1') => [
  event,
  session,
  '-',
  key,
  '-',
];

// The texts the gate prints, from the spec's "The Stop gate", N the block number.
const reasonText = (key, path, n) =>
  `spec-review gate: \`${key}\` (\`${path}\`) was written in this session and has had no spec-reviewer run since. Dispatch the spec-reviewer agent (model opus) with only the doc's path (for a plan, also its spec's path), then settle its findings (CLAUDE.md, Plan First). If the owner said to skip the review, ask them to type \`waive review ${key}\` and end your turn; the first turn whose last message asks for that isn't blocked, and a second request is. This is block ${n} of 2; after that the gate lets the turn end and tells the owner the doc went unreviewed.`;
// The owner's warning, from the same section. spec-review-waive.sh prints it, at the owner's next
// prompt after a release; the Stop gate prints nothing for a release.
const warnText = (key) =>
  `spec-review gate: \`${key}\` was handed over without an adversarial review (the gate blocked twice, then let go). Ask Claude for the review, or type \`waive review ${key}\` to accept the doc as it is.`;
// What the Stop gate itself prints when it can't write the release line, the one case where
// the waiver hook would have nothing to announce: the spec's warning, character for character,
// then one sentence on why it comes at the turn end.
const releaseFailText = (key) =>
  `${warnText(key)} The gate could not write the review log, so it prints this warning at the turn end instead of at your next prompt.`;
// What it prints when it can't write a block line (it would never count to two, so it lets the turn end).
const blockFailText = (key) =>
  `spec-review gate: \`${key}\` was handed over without an adversarial review, and the gate could not write the review log, so it let the turn end instead of blocking. Ask Claude for the review, or type \`waive review ${key}\` to accept the doc as it is.`;

// A real doc file under the layout's project folder.
function mkdocAt(path) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '# doc\n');
  return path;
}
const mkdoc = (lay, kind, name) => mkdocAt(doc(lay.root, kind, name));

// One Stop run: the printed object (null when silent) and what stdout failed to parse as.
function gate(lay, payload = gatePayload(), env) {
  const r = runHook(lay, STOP, payload, env);
  let out = null;
  let parseError = '';
  if (r.stdout.trim() !== '') {
    try {
      out = JSON.parse(r.stdout);
    } catch (e) {
      parseError = e.message;
    }
  }
  return { r, out, parseError };
}

const added = (lay, seeded) => body(lay).slice(seeded);

function checkStopSilent(name, g, lay, seeded) {
  check(
    `${name}: exit 0, no stdout, no stderr`,
    [0, '', ''],
    [g.r.status, g.r.stdout, g.r.stderr],
  );
  if (lay) check(`${name}: nothing appended`, [], added(lay, seeded));
}

// `blocked` is [[key, path, N], ...] and `warned` the owner texts the gate itself prints
// ([] unless a log write failed: a release prints nothing). Several keys' texts are
// joined: the reasons with a blank line, the warnings with a line break.
function checkVerdict(name, g, blocked, warned = [], stderr = '') {
  if (stderr instanceof RegExp) {
    check(`${name}: exit 0`, 0, g.r.status);
    check(`${name}: stderr`, true, stderr.test(g.r.stderr));
  } else {
    check(
      `${name}: exit 0, quiet stderr`,
      [0, stderr],
      [g.r.status, g.r.stderr],
    );
  }
  check(
    `${name}: stdout is one JSON object`,
    ['', 1],
    [g.parseError, g.r.stdout.trim().split('\n').length],
  );
  const out = g.out ?? {};
  const keys = [
    ...(blocked.length ? ['decision', 'reason'] : []),
    ...(warned.length ? ['systemMessage'] : []),
  ];
  check(`${name}: the object's keys`, keys.sort(), Object.keys(out).sort());
  check(
    `${name}: decision`,
    blocked.length ? 'block' : undefined,
    out.decision,
  );
  check(
    `${name}: reason`,
    blocked.length
      ? blocked.map(([k, p, n]) => reasonText(k, p, n)).join('\n\n')
      : undefined,
    out.reason,
  );
  check(
    `${name}: systemMessage`,
    warned.length ? warned.join('\n') : undefined,
    out.systemMessage,
  );
}

// A fresh layout with one doc (a real file unless `noDoc`), the rows `rowsOf({key, p})`
// seeded, and one gate run. `payload` is a payload or a function of {key, p}.
function stopScenario(
  rowsOf,
  { payload, project, kind = 'specs', name = 'a.md', noDoc = false } = {},
) {
  const lay = layout(project);
  const p = noDoc ? doc(lay.root, kind, name) : mkdoc(lay, kind, name);
  const key = `${kind}/${name}`;
  const rows = rowsOf({ key, p });
  seed(lay, rows);
  const pl = typeof payload === 'function' ? payload({ key, p }) : payload;
  return { lay, p, key, seeded: rows.length, g: gate(lay, pl) };
}

// Silent: nothing printed, nothing appended.
const silentTable = [
  [
    'reviewed: a start after the first write plus its done',
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      stRow(ago(600), key),
      dnRow(ago(300)),
    ],
  ],
  [
    'reviewed: the done is logged before its start (a foreground reviewer)',
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      dnRow(ago(700)),
      stRow(ago(600), key),
    ],
  ],
  [
    'reviewed: the start is in the same second as the first write (Review Focus 3)',
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      stRow(ago(900), key),
      dnRow(ago(300)),
    ],
  ],
  // Another session's start counts from t0 on, so at t0 itself it counts (this session's counts at any time).
  [
    "reviewed: another session's start in the same second as the first write",
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      stRow(ago(900), key, 'R1', 'S0'),
      dnRow(ago(300), 'R1', 'S0'),
    ],
  ],
  [
    'reviewed: the second of two starts finished',
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      stRow(ago(800), key, 'R1'),
      stRow(ago(700), key, 'R2'),
      dnRow(ago(300), 'R2'),
    ],
  ],
  [
    'reviewed: the start and its done are from another session',
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      stRow(ago(600), key, 'R1', 'S9'),
      dnRow(ago(300), 'R1', 'S9'),
    ],
  ],
  [
    'reviewed: the done carries no session',
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      stRow(ago(600), key),
      dnRow(ago(300), 'R1', '-'),
    ],
  ],
  [
    'reviewed: the first write by time is the later line in the log',
    ({ key, p }) => [
      wrRow(ago(100), key, p),
      wrRow(ago(900), key, p),
      stRow(ago(500), key),
      dnRow(ago(300)),
    ],
  ],
  [
    'reviewed: a plan',
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      stRow(ago(600), key),
      dnRow(ago(300)),
    ],
    { kind: 'plans', name: 'p.md' },
  ],
  [
    'waived: in this session, after the write',
    ({ key, p }) => [wrRow(ago(900), key, p), wvRow(ago(300), key)],
  ],
  [
    'waived: in this session, before the doc was written',
    ({ key, p }) => [wvRow(ago(2000), key), wrRow(ago(900), key, p)],
  ],
  [
    'waived: by another session after the first write',
    ({ key, p }) => [wrRow(ago(900), key, p), wvRow(ago(300), key, 'S9')],
  ],
  [
    'waived: by another session in the same second as the first write',
    ({ key, p }) => [wrRow(ago(900), key, p), wvRow(ago(900), key, 'S9')],
  ],
  [
    'waived: by a prompt with no session id',
    ({ key, p }) => [wrRow(ago(900), key, p), wvRow(ago(300), key, '-')],
  ],
  [
    'running: a start 10 minutes old with no done',
    ({ key, p }) => [wrRow(ago(900), key, p), stRow(ago(600), key)],
  ],
  // A review this session ran before its first Write of the doc counts, as a waiver does: the
  // session reviewed an existing doc, then rewrote it with Write to settle the findings (the
  // gate once blocked there, and a second review ran).
  [
    'reviewed earlier in this session, then rewritten with Write',
    ({ key, p }) => [
      stRow(ago(2000), key),
      dnRow(ago(1900)),
      wrRow(ago(900), key, p),
    ],
  ],
  [
    'reviewed earlier in this session: the done is logged before its start',
    ({ key, p }) => [
      dnRow(ago(2000)),
      stRow(ago(1900), key),
      wrRow(ago(900), key, p),
    ],
  ],
  [
    'running: a start earlier in this session, no done, 10 minutes old',
    ({ key, p }) => [stRow(ago(600), key), wrRow(ago(300), key, p)],
  ],
  [
    'running: a start earlier in this session, 50 minutes old, listed as a running subagent',
    ({ key, p }) => [stRow(ago(3000), key), wrRow(ago(300), key, p)],
    { payload: gatePayload({ tasks: [runningTask('R1')] }) },
  ],
  [
    'running: a start 50 minutes old, listed as a running subagent',
    ({ key, p }) => [wrRow(ago(3600), key, p), stRow(ago(3000), key)],
    { payload: gatePayload({ tasks: [runningTask('R1')] }) },
  ],
  [
    'running: listed after other tasks',
    ({ key, p }) => [wrRow(ago(3600), key, p), stRow(ago(3000), key)],
    {
      payload: gatePayload({
        tasks: [
          runningTask('R9'),
          { id: 'cron1', type: 'shell', status: 'running', description: 'x' },
          runningTask('R1'),
        ],
      }),
    },
  ],
  [
    'running: a named reviewer (teammate) started 10 minutes ago, inside the window',
    ({ key, p }) => [wrRow(ago(900), key, p), stRow(ago(600), key, TM_AGENT)],
    {
      payload: gatePayload({
        tasks: [
          {
            id: TM_TASK_ID,
            type: 'teammate',
            status: 'running',
            description: 'Named probe review (teammate)',
          },
        ],
      }),
    },
  ],
  [
    'released: the gate already let it go',
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      blRow(ago(800), key),
      blRow(ago(700), key),
      rlRow(ago(600), key),
    ],
  ],
  [
    'released and announced: an announced line changes nothing',
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      blRow(ago(800), key),
      blRow(ago(700), key),
      rlRow(ago(600), key),
      anRow(ago(500), key),
    ],
  ],
  [
    'deleted: the doc is gone',
    ({ key, p }) => [wrRow(ago(900), key, p)],
    { noDoc: true },
  ],
  [
    'a write of this session under a key outside specs/ and plans/',
    ({ p }) => [wrRow(ago(900), 'docs/x.md', p)],
  ],
  ['another session wrote it', ({ key, p }) => [wrRow(ago(900), key, p, 'S2')]],
  [
    'this session has start, done, block and ask lines but no write',
    ({ key }) => [
      stRow(ago(600), key),
      dnRow(ago(300)),
      blRow(ago(200), key),
      akRow(ago(100), key),
    ],
  ],
];
for (const [name, rowsOf, opts] of silentTable) {
  const s = stopScenario(rowsOf, opts);
  checkStopSilent(`stop, silent, ${name}`, s.g, s.lay, s.seeded);
}

// Block 1: each is unsettled, so the gate blocks and writes one block line.
const blockTable = [
  ['no reviewer ever started', ({ key, p }) => [wrRow(ago(900), key, p)]],
  [
    'a plan',
    ({ key, p }) => [wrRow(ago(900), key, p)],
    { kind: 'plans', name: 'p.md' },
  ],
  // Another session's start counts only at or after t0, so one second before still blocks; this
  // session's own start counts at any time (see the silent table).
  [
    "another session's start one second before the first write, finished (Review Focus 3)",
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      stRow(ago(901), key, 'R1', 'S0'),
      dnRow(ago(300), 'R1', 'S0'),
    ],
  ],
  [
    'a start with no session one second before the first write, finished',
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      stRow(ago(901), key, 'R1', '-'),
      dnRow(ago(300), 'R1', '-'),
    ],
  ],
  [
    'a start earlier in this session, no done, 50 minutes old, not running',
    ({ key, p }) => [stRow(ago(3000), key), wrRow(ago(300), key, p)],
  ],
  [
    'a start earlier in this session whose done is for another agent',
    ({ key, p }) => [
      stRow(ago(3000), key, 'R1'),
      dnRow(ago(2900), 'R2'),
      wrRow(ago(300), key, p),
    ],
  ],
  [
    'reviewed in an earlier session, before this session first wrote',
    ({ key, p }) => [
      stRow(ago(5000), key, 'R1', 'S0'),
      dnRow(ago(4900), 'R1', 'S0'),
      wrRow(ago(900), key, p),
    ],
  ],
  [
    'a done with no start',
    ({ key, p }) => [wrRow(ago(900), key, p), dnRow(ago(300))],
  ],
  [
    'an announced line with no release line changes nothing',
    ({ key, p }) => [wrRow(ago(900), key, p), anRow(ago(300), key)],
  ],
  [
    'a start 50 minutes old with no done, not running',
    ({ key, p }) => [wrRow(ago(3600), key, p), stRow(ago(3000), key)],
  ],
  [
    'a start 50 minutes old whose done is for another agent',
    ({ key, p }) => [
      wrRow(ago(3600), key, p),
      stRow(ago(3000), key, 'R1'),
      dnRow(ago(2900), 'R2'),
    ],
  ],
  [
    'a waive from another session one second before the first write',
    ({ key, p }) => [wvRow(ago(901), key, 'S9'), wrRow(ago(900), key, p)],
  ],
  [
    'a waive for another doc',
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      wvRow(ago(300), 'specs/other.md'),
    ],
  ],
  [
    'a finished review of another doc',
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      stRow(ago(600), 'specs/other.md'),
      dnRow(ago(300)),
    ],
  ],
  [
    'blocks, a release and an ask from another session',
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      blRow(ago(800), key, 'S9'),
      blRow(ago(700), key, 'S9'),
      rlRow(ago(600), key, 'S9'),
      akRow(ago(500), key, 'S9'),
    ],
  ],
  [
    'unknown events, short lines and a bad epoch among the lines',
    ({ key, p }) => [
      ['x'],
      [String(ago(950)), 'bogus', 'S1', '-', key, '-'],
      ['abc', 'release', 'S1', '-', key, '-'],
      [String(ago(940)), 'release'],
      wrRow(ago(900), key, p),
    ],
  ],
  [
    'a start 50 minutes old; a teammate entry with a task id is not "running" (the teammate case)',
    ({ key, p }) => [wrRow(ago(3600), key, p), stRow(ago(3000), key, TM_AGENT)],
    {
      payload: gatePayload({
        tasks: [
          {
            id: TM_TASK_ID,
            type: 'teammate',
            status: 'running',
            description: 'Named probe review (teammate)',
          },
        ],
      }),
    },
  ],
  [
    'a start 50 minutes old; another agent is running',
    ({ key, p }) => [wrRow(ago(3600), key, p), stRow(ago(3000), key)],
    { payload: gatePayload({ tasks: [runningTask('R2')] }) },
  ],
  [
    'a start 50 minutes old; the running id only starts with its id',
    ({ key, p }) => [wrRow(ago(3600), key, p), stRow(ago(3000), key)],
    { payload: gatePayload({ tasks: [runningTask('R10')] }) },
  ],
  [
    'a start 50 minutes old; its entry says completed',
    ({ key, p }) => [wrRow(ago(3600), key, p), stRow(ago(3000), key)],
    {
      payload: gatePayload({
        tasks: [{ ...runningTask('R1'), status: 'completed' }],
      }),
    },
  ],
  [
    'a start 50 minutes old; its entry says type teammate',
    ({ key, p }) => [wrRow(ago(3600), key, p), stRow(ago(3000), key)],
    {
      payload: gatePayload({
        tasks: [
          { id: 'R1', type: 'teammate', status: 'running', description: 'x' },
        ],
      }),
    },
  ],
  [
    'a start 50 minutes old; the running text is only inside last_assistant_message',
    ({ key, p }) => [wrRow(ago(3600), key, p), stRow(ago(3000), key)],
    {
      payload: gatePayload({
        message:
          'Waiting on {"id":"R1","type":"subagent","status":"running"} to finish.',
      }),
    },
  ],
  [
    'a start 50 minutes old; the running text is only inside a task description',
    ({ key, p }) => [wrRow(ago(3600), key, p), stRow(ago(3000), key)],
    {
      payload: gatePayload({
        tasks: [
          {
            id: 'T9',
            type: 'subagent',
            status: 'running',
            description: '{"id":"R1","type":"subagent","status":"running"',
          },
        ],
      }),
    },
  ],
];
for (const [name, rowsOf, opts] of blockTable) {
  const s = stopScenario(rowsOf, opts);
  checkVerdict(`stop, block 1, ${name}`, s.g, [[s.key, s.p, 1]]);
  check(
    `stop, block 1, ${name}: one block line`,
    [appended('block', s.key)],
    added(s.lay, s.seeded),
  );
  check(
    `stop, block 1, ${name}: the line is stamped now`,
    true,
    near(logLines(s.lay)[s.seeded]?.[0]),
  );
}

// Blocks then the release: block 1, block 2, then a release line and no output at all, then
// silence. The owner's warning goes out at their next prompt, through the waiver hook.
{
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'a.md');
  seed(lay, [wrRow(ago(900), 'specs/a.md', p)]);
  checkVerdict('stop, turn 1', gate(lay), [['specs/a.md', p, 1]]);
  checkVerdict('stop, turn 2', gate(lay), [['specs/a.md', p, 2]]);
  const third = gate(lay);
  checkStopSilent(
    'stop, turn 3: the release prints nothing (the waiver hook warns at the next prompt)',
    third,
  );
  check(
    'stop, turn 3: block, block, release',
    [
      appended('block', 'specs/a.md'),
      appended('block', 'specs/a.md'),
      appended('release', 'specs/a.md'),
    ],
    added(lay, 1),
  );
  check(
    'stop, turn 3: the release line is stamped now',
    true,
    near(logLines(lay)[3]?.[0]),
  );
  checkStopSilent('stop, turn 4: silent after the release', gate(lay), lay, 4);
  checkStopSilent('stop, turn 5: still silent', gate(lay), lay, 4);
}

// Asking: the last message asks the owner for the waiver. That turn ends unblocked,
// no block counted, and an `ask` line is written, once per doc per session.
{
  const ask = (text) => gatePayload({ message: text });
  // One unsettled doc, one gate run; `payloadOf({key, p})` builds the payload.
  const one = (payloadOf) =>
    stopScenario(({ key, p }) => [wrRow(ago(900), key, p)], {
      payload: payloadOf,
    });

  const a = one(({ key }) =>
    ask(
      `I wrote the spec. Please type \`waive review ${key}\` to skip its review.`,
    ),
  );
  checkStopSilent(
    'stop, asking: the message asks for the waiver of this doc',
    a.g,
    null,
  );
  check(
    'stop, asking: one ask line, no block line',
    [appended('ask', a.key)],
    added(a.lay, a.seeded),
  );
  check(
    'stop, asking: the ask line is stamped now',
    true,
    near(logLines(a.lay)[a.seeded]?.[0]),
  );
  // The same request at the next turn end is a second request: it blocks as usual.
  const again = gate(
    a.lay,
    ask(`Please type waive review ${a.key} to skip it.`),
  );
  checkVerdict(
    'stop, asking: a second request for the same doc is block 1',
    again,
    [[a.key, a.p, 1]],
  );
  check(
    'stop, asking: a second request writes no new ask line',
    [appended('ask', a.key), appended('block', a.key)],
    added(a.lay, a.seeded),
  );

  const forms = [
    ['upper case', ({ key }) => `WAIVE REVIEW ${key.toUpperCase()}`],
    [
      'a Windows path (doubled backslashes in the raw JSON)',
      ({ p }) => `waive review ${p.replaceAll('/', BS)}`,
    ],
    ['a forward-slash path', ({ p }) => `Type: waive review ${p}`],
    [
      'the key before the phrase',
      ({ key }) =>
        `${key} still has no review. If you want to skip it, say waive review.`,
    ],
    [
      'the phrase and the key on separate lines',
      ({ key }) => `waive review\n${key}`,
    ],
    [
      'non-ASCII text around the request (accents, CJK, an emoji)',
      ({ key }) => `Fertig é日本語 😀 waive review ${key}`,
    ],
  ];
  for (const [name, text] of forms) {
    const s = one((ctx) => ask(text(ctx)));
    checkStopSilent(`stop, asking: ${name}`, s.g, null);
    check(
      `stop, asking: ${name}: one ask line`,
      [appended('ask', s.key)],
      added(s.lay, s.seeded),
    );
  }

  // Not asking: block 1.
  const notAsking = [
    ['the phrase and no key', () => 'Say waive review if you want to skip it.'],
    ['a key and no phrase', ({ key }) => `${key} is ready for you.`],
    [
      'the phrase and another doc',
      () => 'Please type waive review specs/other.md.',
    ],
    ['a half phrase', ({ key }) => `Please waive the review of ${key}.`],
  ];
  for (const [name, text] of notAsking) {
    const s = one((ctx) => ask(text(ctx)));
    checkVerdict(`stop, not asking: ${name}`, s.g, [[s.key, s.p, 1]]);
    check(
      `stop, not asking: ${name}: a block line, no ask line`,
      [appended('block', s.key)],
      added(s.lay, s.seeded),
    );
  }

  // The request is read from last_assistant_message alone: the same words in another
  // field of the payload don't exempt the turn.
  const elsewhere = [
    [
      'a background_tasks description',
      ({ key }) =>
        gatePayload({
          tasks: [
            {
              id: 'T9',
              type: 'shell',
              status: 'running',
              description: `waive review ${key}`,
            },
          ],
        }),
    ],
    [
      'a session_crons prompt',
      ({ key }) =>
        gatePayload({
          crons: [
            { id: 'c1', schedule: '* * * * *', prompt: `waive review ${key}` },
          ],
        }),
    ],
    [
      'a task description (the message only names the doc)',
      ({ key }) =>
        gatePayload({
          message: `${key} is ready for you.`,
          tasks: [
            {
              id: 'T9',
              type: 'shell',
              status: 'running',
              description: 'waive review',
            },
          ],
        }),
    ],
    [
      'a field that comes after the message',
      ({ key }) => gatePayload({ transcript_summary: `waive review ${key}` }),
    ],
  ];
  for (const [name, mk] of elsewhere) {
    const s = one(mk);
    checkVerdict(`stop, not asking: the phrase is only in ${name}`, s.g, [
      [s.key, s.p, 1],
    ]);
  }
  // A last_assistant_message that is not a string asks nothing, and a payload without one too.
  for (const [name, pl] of [
    ['null', gatePayload({ message: null })],
    ['absent', gatePayload({ last_assistant_message: undefined })],
  ]) {
    const s = one(() => pl);
    checkVerdict(`stop, not asking: last_assistant_message is ${name}`, s.g, [
      [s.key, s.p, 1],
    ]);
  }

  // Settled and running docs need no waiver, so a request for them writes no ask line.
  const settledAsk = stopScenario(
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      stRow(ago(600), key),
      dnRow(ago(300)),
    ],
    {
      payload: ({ key }) => ask(`waive review ${key}`),
    },
  );
  checkStopSilent(
    'stop, asking: a reviewed doc is silent and writes no ask line',
    settledAsk.g,
    settledAsk.lay,
    settledAsk.seeded,
  );
  const runningAsk = stopScenario(
    ({ key, p }) => [wrRow(ago(900), key, p), stRow(ago(600), key)],
    { payload: ({ key }) => ask(`waive review ${key}`) },
  );
  checkStopSilent(
    'stop, asking: a doc under review is silent and writes no ask line',
    runningAsk.g,
    runningAsk.lay,
    runningAsk.seeded,
  );

  // The rule's order is settled, running, asking, released: a released doc that is asked
  // for still writes its one ask line, and stays silent.
  const releasedAsk = stopScenario(
    ({ key, p }) => [
      wrRow(ago(900), key, p),
      blRow(ago(800), key),
      blRow(ago(700), key),
      rlRow(ago(600), key),
    ],
    { payload: ({ key }) => ask(`waive review ${key}`) },
  );
  checkStopSilent(
    'stop, asking: a released doc that is asked for stays silent',
    releasedAsk.g,
    null,
  );
  check(
    'stop, asking: a released doc that is asked for gets its ask line',
    [appended('ask', releasedAsk.key)],
    added(releasedAsk.lay, releasedAsk.seeded),
  );

  // Another session's ask for the doc doesn't use up this session's one exemption.
  const otherAsk = stopScenario(
    ({ key, p }) => [wrRow(ago(900), key, p), akRow(ago(500), key, 'S9')],
    { payload: ({ key }) => ask(`waive review ${key}`) },
  );
  checkStopSilent(
    'stop, asking: another session already asked for this doc',
    otherAsk.g,
    null,
  );
  check(
    'stop, asking: another session already asked: this session still gets its ask line',
    [appended('ask', otherAsk.key)],
    added(otherAsk.lay, otherAsk.seeded),
  );

  // One request naming two docs covers both; the same request at the next turn end blocks both.
  {
    const lay = layout();
    const pa = mkdoc(lay, 'specs', 'a.md');
    const pb = mkdoc(lay, 'plans', 'b.md');
    seed(lay, [
      wrRow(ago(900), 'specs/a.md', pa),
      wrRow(ago(800), 'plans/b.md', pb),
    ]);
    const both = ask('Please type: waive review specs/a.md and plans/b.md');
    const g1 = gate(lay, both);
    checkStopSilent('stop, asking: one request naming two docs', g1, null);
    check(
      "stop, asking: two ask lines, in the log's order",
      [appended('ask', 'specs/a.md'), appended('ask', 'plans/b.md')],
      added(lay, 2),
    );
    const g2 = gate(lay, both);
    checkVerdict('stop, asking: the same request next turn blocks both', g2, [
      ['specs/a.md', pa, 1],
      ['plans/b.md', pb, 1],
    ]);
    check(
      'stop, asking: next turn, a block line each',
      [appended('block', 'specs/a.md'), appended('block', 'plans/b.md')],
      added(lay, 4),
    );
  }

  // The request exempts the doc it names; another unsettled doc still blocks.
  {
    const lay = layout();
    const pa = mkdoc(lay, 'specs', 'a.md');
    const pb = mkdoc(lay, 'specs', 'b.md');
    seed(lay, [
      wrRow(ago(900), 'specs/a.md', pa),
      wrRow(ago(800), 'specs/b.md', pb),
    ]);
    const g = gate(lay, ask('waive review specs/a.md'));
    checkVerdict(
      'stop, asking: a request for one of two docs blocks the other',
      g,
      [['specs/b.md', pb, 1]],
    );
    check(
      'stop, asking: an ask line for the one, a block line for the other',
      [appended('ask', 'specs/a.md'), appended('block', 'specs/b.md')],
      added(lay, 2),
    );
  }

  // A request for another doc after the first doc's ask is exempt once for that doc.
  {
    const lay = layout();
    const pa = mkdoc(lay, 'specs', 'a.md');
    const pb = mkdoc(lay, 'specs', 'b.md');
    seed(lay, [
      wrRow(ago(900), 'specs/a.md', pa),
      wrRow(ago(800), 'specs/b.md', pb),
      akRow(ago(700), 'specs/a.md'),
      blRow(ago(690), 'specs/a.md'),
      blRow(ago(680), 'specs/a.md'),
      rlRow(ago(670), 'specs/a.md'),
    ]);
    const g1 = gate(lay, ask('waive review specs/b.md'));
    checkStopSilent(
      "stop, asking: a request for a second doc after the first doc's ask",
      g1,
      null,
    );
    check(
      'stop, asking: the second doc gets its ask line',
      [appended('ask', 'specs/b.md')],
      added(lay, 6),
    );
    // Asking for the first doc again is no exemption for the second.
    const g2 = gate(lay, ask('waive review specs/a.md'));
    checkVerdict(
      'stop, asking: another request for the first doc blocks the second',
      g2,
      [['specs/b.md', pb, 1]],
    );
  }
}

// Two docs in one turn.
{
  const lay = layout();
  const pa = mkdoc(lay, 'specs', 'a.md');
  const pb = mkdoc(lay, 'specs', 'b.md');
  seed(lay, [
    wrRow(ago(900), 'specs/a.md', pa),
    wrRow(ago(800), 'specs/b.md', pb),
    stRow(ago(600), 'specs/a.md'),
    dnRow(ago(300)),
  ]);
  const g = gate(lay);
  checkVerdict(
    'stop, two docs, one reviewed: the block names only the other',
    g,
    [['specs/b.md', pb, 1]],
  );
  check(
    'stop, two docs, one reviewed: one block line, for the other',
    [appended('block', 'specs/b.md')],
    added(lay, 4),
  );
}
{
  // One doc at its second block and one past it: a block for the first, a release line for the second.
  const lay = layout();
  const pa = mkdoc(lay, 'specs', 'a.md');
  const pb = mkdoc(lay, 'plans', 'b.md');
  seed(lay, [
    wrRow(ago(900), 'specs/a.md', pa),
    wrRow(ago(800), 'plans/b.md', pb),
    blRow(ago(700), 'specs/a.md'),
    blRow(ago(690), 'plans/b.md'),
    blRow(ago(680), 'plans/b.md'),
  ]);
  const g = gate(lay);
  checkVerdict(
    'stop, two docs, block 2 and a release: decision and reason name only the first',
    g,
    [['specs/a.md', pa, 2]],
  );
  check(
    'stop, two docs, block 2 and a release: a block line and a release line',
    [appended('block', 'specs/a.md'), appended('release', 'plans/b.md')],
    added(lay, 5),
  );
}
{
  // Both unsettled at once: one reason with both texts, one block line each, in the log's order.
  const lay = layout();
  const pa = mkdoc(lay, 'specs', 'a.md');
  const pb = mkdoc(lay, 'specs', 'b.md');
  seed(lay, [
    wrRow(ago(900), 'specs/a.md', pa),
    wrRow(ago(800), 'specs/b.md', pb),
  ]);
  const g = gate(lay);
  checkVerdict('stop, two docs, both unsettled: both in the reason', g, [
    ['specs/a.md', pa, 1],
    ['specs/b.md', pb, 1],
  ]);
  check(
    'stop, two docs, both unsettled: a block line each',
    [appended('block', 'specs/a.md'), appended('block', 'specs/b.md')],
    added(lay, 2),
  );
}
{
  // Both released in one turn: a release line each, and nothing printed.
  const lay = layout();
  const pa = mkdoc(lay, 'specs', 'a.md');
  const pb = mkdoc(lay, 'specs', 'b.md');
  seed(lay, [
    wrRow(ago(900), 'specs/a.md', pa),
    wrRow(ago(800), 'specs/b.md', pb),
    ...['specs/a.md', 'specs/b.md'].flatMap((k) => [
      blRow(ago(700), k),
      blRow(ago(690), k),
    ]),
  ]);
  const g = gate(lay);
  checkStopSilent(
    'stop, two docs, both past the limit: silent, no warning from the gate',
    g,
  );
  check(
    'stop, two docs, both past the limit: a release each',
    [appended('release', 'specs/a.md'), appended('release', 'specs/b.md')],
    added(lay, 6),
  );
}

// One key written at two paths (one file name in two worktrees): the session's latest
// write decides whether the doc exists, and its path goes in the reason.
{
  const twoPaths = (
    name,
    { latestFirst = false, gone = [], sameSecond = false } = {},
  ) => {
    const lay = layout();
    const early = mkdocAt(`${lay.root}/wt-early/docs/superpowers/specs/a.md`);
    const late = mkdocAt(`${lay.root}/wt-late/docs/superpowers/specs/a.md`);
    const rows = [
      wrRow(ago(900), 'specs/a.md', early),
      wrRow(sameSecond ? ago(900) : ago(600), 'specs/a.md', late),
    ];
    seed(lay, latestFirst ? rows.reverse() : rows);
    for (const g of gone) rmSync(g === 'early' ? early : late);
    return { lay, early, late, g: gate(lay), name };
  };
  const both = twoPaths('both exist');
  checkVerdict(
    'stop, one key at two paths, both exist: the latest path is named',
    both.g,
    [['specs/a.md', both.late, 1]],
  );
  const lateGone = twoPaths('latest deleted', { gone: ['late'] });
  checkStopSilent(
    'stop, one key at two paths, the latest deleted: silent',
    lateGone.g,
    lateGone.lay,
    2,
  );
  const earlyGone = twoPaths('earlier deleted', { gone: ['early'] });
  checkVerdict(
    'stop, one key at two paths, the earlier deleted: block, latest path',
    earlyGone.g,
    [['specs/a.md', earlyGone.late, 1]],
  );
  const reversed = twoPaths('log order reversed', { latestFirst: true });
  checkVerdict(
    'stop, one key at two paths, the latest write is the earlier line: its path is named',
    reversed.g,
    [['specs/a.md', reversed.late, 1]],
  );
  // Two writes in the same second: the later line is the latest.
  const tie = twoPaths('same second', { sameSecond: true });
  checkVerdict(
    "stop, one key at two paths written in the same second: the later line's path is named",
    tie.g,
    [['specs/a.md', tie.late, 1]],
  );
  const tieGone = twoPaths('same second, later deleted', {
    sameSecond: true,
    gone: ['late'],
  });
  checkStopSilent(
    "stop, one key at two paths written in the same second, the later line's file deleted: silent",
    tieGone.g,
    tieGone.lay,
    2,
  );
}

// A path with backslashes (a hand edit, or a recorder that kept the payload's form) still
// names its file, and goes into the JSON reason with each backslash escaped.
// Windows only: the hook tests the path with `[[ -f ]]`, and only Windows reads a backslash as a separator.
if (process.platform === 'win32') {
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'a.md');
  const bsPath = winPath(p);
  seed(lay, [wrRow(ago(900), 'specs/a.md', bsPath)]);
  const g = gate(lay);
  checkVerdict(
    'stop, a path with backslashes: the reason holds it verbatim',
    g,
    [['specs/a.md', bsPath, 1]],
  );
}

// A single backslash between the folder and the name (not valid JSON, but srl_norm reads
// it as one slash) names the key like a slash or a doubled backslash does.
{
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'a.md');
  seed(lay, [wrRow(ago(900), 'specs/a.md', p)]);
  const raw = `{"session_id": "S1", "hook_event_name": "Stop", "last_assistant_message": "Type: waive review docs${BS}superpowers${BS}specs${BS}a.md", "background_tasks": []}`;
  checkStopSilent(
    'stop, asking: the key named with single backslashes',
    gate(lay, raw),
    null,
  );
  check(
    'stop, asking: the key named with single backslashes: an ask line',
    [appended('ask', 'specs/a.md')],
    added(lay, 1),
  );
}

// Review Focus 1: a log with CRLF line ends (edited in a Windows editor). The path's
// trailing \r must not make the doc look deleted.
{
  const crlf = (rows) => rows.map((r) => r.join('\t')).join('\r\n') + '\r\n';
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'crlf.md');
  const raw = crlf([wrRow(ago(900), 'specs/crlf.md', p)]);
  writeFileSync(lay.log, raw);
  const g = gate(lay);
  checkVerdict('stop, a CRLF log (Review Focus 1): block 1, not silence', g, [
    ['specs/crlf.md', p, 1],
  ]);
  const text = readFileSync(lay.log, 'utf8');
  check(
    'stop, a CRLF log: the old lines are untouched and the block line follows',
    true,
    text.startsWith(raw) &&
      /^\d+\tblock\tS1\t-\tspecs\/crlf\.md\t-\n$/.test(text.slice(raw.length)),
  );
  // The same log with the review done is silent: every field of a CRLF line is read.
  const lay2 = layout();
  const p2 = mkdoc(lay2, 'specs', 'crlf.md');
  writeFileSync(
    lay2.log,
    crlf([
      wrRow(ago(900), 'specs/crlf.md', p2),
      stRow(ago(600), 'specs/crlf.md'),
      dnRow(ago(300)),
    ]),
  );
  checkStopSilent(
    'stop, a CRLF log with the review done: silent',
    gate(lay2),
    lay2,
    3,
  );
  // A CRLF line short of its path field, so the \r ends the key.
  const lay3 = layout();
  const p3 = mkdoc(lay3, 'specs', 'crlf.md');
  writeFileSync(
    lay3.log,
    `${wrRow(ago(900), 'specs/crlf.md', p3).join('\t')}\r\n${[String(ago(600)), 'waive', 'S1', '-', 'specs/crlf.md'].join('\t')}\r\n`,
  );
  checkStopSilent(
    'stop, a CRLF waive line with no path field: the key is read without its \\r',
    gate(lay3),
    lay3,
    2,
  );
}

// The log may hold blank lines (a hand edit, or two appends at once after one) and a
// last line with no newline.
{
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'a.md');
  writeFileSync(
    lay.log,
    `\n\n${wrRow(ago(900), 'specs/a.md', p).join('\t')}\n\n   \n\r\n${stRow(ago(600), 'specs/a.md').join('\t')}\n\n${dnRow(ago(300)).join('\t')}\n\n`,
  );
  checkStopSilent(
    'stop, blank lines between the lines: silent when reviewed',
    gate(lay),
    null,
  );
  const lay2 = layout();
  const p2 = mkdoc(lay2, 'specs', 'a.md');
  writeFileSync(
    lay2.log,
    `\n\n${wrRow(ago(900), 'specs/a.md', p2).join('\t')}\n\n\n`,
  );
  checkVerdict('stop, blank lines around the one write: block 1', gate(lay2), [
    ['specs/a.md', p2, 1],
  ]);
}
{
  // The last line has no newline: a done there still settles, and a write there still counts.
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'a.md');
  const reviewed =
    [wrRow(ago(900), 'specs/a.md', p), stRow(ago(600), 'specs/a.md')]
      .map((r) => r.join('\t'))
      .join('\n') +
    '\n' +
    dnRow(ago(300)).join('\t');
  writeFileSync(lay.log, reviewed);
  checkStopSilent(
    'stop, no newline after the last line, a done: silent',
    gate(lay),
    null,
  );
  check(
    'stop, no newline after the last line, a done: the log is unchanged',
    reviewed,
    readFileSync(lay.log, 'utf8'),
  );
  const lay2 = layout();
  const p2 = mkdoc(lay2, 'specs', 'a.md');
  const writeRaw = wrRow(ago(900), 'specs/a.md', p2).join('\t');
  writeFileSync(lay2.log, writeRaw);
  checkVerdict(
    'stop, no newline after the last line, the only write: block 1',
    gate(lay2),
    [['specs/a.md', p2, 1]],
  );
  const text2 = readFileSync(lay2.log, 'utf8');
  check(
    'stop, no newline after the last line: the block line starts a line of its own',
    true,
    text2.startsWith(`${writeRaw}\n`) &&
      /^\d+\tblock\tS1\t-\tspecs\/a\.md\t-\n$/.test(
        text2.slice(writeRaw.length + 1),
      ),
  );
}

// Review Focus 2: a project folder whose path has a space.
{
  const lay = layout('strike calc');
  const p = mkdoc(lay, 'specs', 'sp.md');
  seed(lay, [wrRow(ago(900), 'specs/sp.md', p)]);
  checkVerdict(
    'stop, project folder with a space (Review Focus 2): block 1',
    gate(lay),
    [['specs/sp.md', p, 1]],
  );
  seed(lay, [stRow(ago(600), 'specs/sp.md'), dnRow(ago(300))]);
  checkStopSilent(
    'stop, project folder with a space: settled after a start and a done',
    gate(lay),
    null,
  );
}

// Epochs: leading zeros are decimal (08 and 09 are no octal digits), and a line whose
// epoch isn't a number is skipped.
{
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'a.md');
  seed(lay, [
    wrRow('0000000089', 'specs/a.md', p),
    stRow('0000000090', 'specs/a.md'),
    dnRow('0000000091'),
  ]);
  checkStopSilent(
    'stop, epochs with leading zeros are decimal',
    gate(lay),
    lay,
    3,
  );
}
{
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'a.md');
  const marker = `${lay.root}/injected`;
  seed(lay, [
    ['abc', 'write', 'S1', '-', 'specs/a.md', p],
    ['1+1', 'write', 'S1', '-', 'specs/a.md', p],
    [`a[$(printf x > "${marker}")]`, 'write', 'S1', '-', 'specs/a.md', p],
    ['', 'write', 'S1', '-', 'specs/a.md', p],
    ['99999999999999999999', 'write', 'S1', '-', 'specs/a.md', p], // 20 digits: past what an epoch holds
  ]);
  const g = gate(lay);
  checkStopSilent(
    'stop, lines whose epoch is no number, or too long, are not writes',
    g,
    lay,
    5,
  );
  check(
    'stop, an epoch field is never evaluated as shell',
    false,
    existsSync(marker),
  );
}

// Quiet failure modes.
{
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'a.md');
  seed(lay, [wrRow(ago(900), 'specs/a.md', p)]);
  for (const [name, payload] of [
    ['an empty payload', ''],
    ['an empty object', '{}'],
    ['text that is not JSON', 'not json'],
    [
      'JSON cut off before its session_id',
      '{"transcript_path": "C:/t/s.jsonl", "sessio',
    ],
    ['no session_id', gatePayload({ session_id: undefined })],
    ['an empty session_id', gatePayload({ session: '' })],
  ]) {
    checkStopSilent(`stop, ${name}`, gate(lay, payload), lay, 1);
  }
  const env = (value) => ({ CLAUDE_PROJECT_DIR: value });
  checkStopSilent(
    'stop, CLAUDE_PROJECT_DIR unset: silent, nothing written',
    gate(lay, gatePayload(), env(undefined)),
    lay,
    1,
  );
  checkStopSilent(
    'stop, CLAUDE_PROJECT_DIR empty: silent, nothing written',
    gate(lay, gatePayload(), env('')),
    lay,
    1,
  );
}
{
  const lay = layout();
  rmdirSync(`${lay.root}/.claude/state`);
  const g = gate(lay);
  check(
    'stop, no state folder: exit 0, no stdout',
    [0, ''],
    [g.r.status, g.r.stdout],
  );
  check(
    'stop, no state folder: stderr names the folder',
    true,
    g.r.stderr.startsWith('spec-review gate: no state folder at ') &&
      g.r.stderr.includes('state'),
  );
  check('stop, no state folder: no log', false, existsSync(lay.log));
}
{
  const lay = layout();
  rmSync(`${lay.hooks}/_spec-review-lib.sh`);
  const g = gate(lay);
  check(
    'stop, library missing: exit 0, no stdout',
    [0, ''],
    [g.r.status, g.r.stdout],
  );
  check(
    'stop, library missing: stderr names the hooks folder',
    true,
    g.r.stderr.includes(`spec-review gate: library missing at ${lay.hooks}`),
  );
}
{
  // The log path is a directory: it is no log, so there is nothing to read.
  const lay = layout();
  mkdirSync(lay.log);
  const g = gate(lay);
  check(
    'stop, the log path is a directory: exit 0, quiet',
    [0, '', ''],
    [g.r.status, g.r.stdout, g.r.stderr],
  );
}
{
  // The state folder exists and no log does: every session's turn ends this way until its
  // first spec or plan write. Silent, and the gate must not create the log.
  const lay = layout();
  checkStopSilent(
    'stop, a state folder with no log: exit 0, silent',
    gate(lay),
    lay,
    0,
  );
  check(
    'stop, a state folder with no log: the log is still missing',
    false,
    existsSync(lay.log),
  );
}
{
  const lay = layout();
  writeFileSync(lay.log, '');
  checkStopSilent('stop, an empty log: exit 0, silent', gate(lay), lay, 0);
  check(
    'stop, an empty log: it is still empty',
    '',
    readFileSync(lay.log, 'utf8'),
  );
}

// Non-ASCII text in a doc's path: the reason holds the path as it is and the output is still one
// JSON object. The key stays ASCII, as the recorders make it.
{
  const lay = layout();
  const key = 'specs/a.md';
  const p = mkdocAt(`${lay.root}/docs/superpowers/specs/é-a.md`);
  seed(lay, [wrRow(ago(900), key, p)]);
  const g = gate(lay);
  checkVerdict(
    'stop, a doc whose file name holds é: block 1, the reason holds its path',
    g,
    [[key, p, 1]],
  );
  check(
    'stop, a doc whose file name holds é: one block line',
    [appended('block', key)],
    added(lay, 1),
  );
}

// A write line whose key is no doc key (`specs/` or `plans/` and then [A-Za-z0-9._-]) is skipped: a
// control character in a key would make the printed JSON invalid. No block line for it, and a real
// doc in the same log still blocks, as valid JSON.
{
  for (const bad of [
    'specs/a\u0001b.md',
    'specs/a"b.md',
    'specs/é.md',
    'specs/a b.md',
    'specs/',
    'other/a.md',
  ]) {
    const lay = layout();
    const badPath = mkdocAt(`${lay.root}/docs/superpowers/specs/bad.md`);
    const good = mkdoc(lay, 'specs', 'ok.md');
    seed(lay, [
      wrRow(ago(900), bad, badPath),
      wrRow(ago(800), 'specs/ok.md', good),
    ]);
    const g = gate(lay);
    checkVerdict(
      `stop, a write under a key that is no doc key (${JSON.stringify(bad)}): the real doc blocks, as valid JSON`,
      g,
      [['specs/ok.md', good, 1]],
    );
    check(
      `stop, a write under a key that is no doc key (${JSON.stringify(bad)}): no block line for it`,
      [appended('block', 'specs/ok.md')],
      added(lay, 2),
    );
  }
}

// A block line that can't be written must not trap the session: with a read-only log
// the gate can't count its blocks, so it lets the turn end and tells the owner instead.
{
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'a.md');
  seed(lay, [wrRow(ago(900), 'specs/a.md', p)]);
  chmodSync(lay.log, 0o444);
  let enforced = false;
  try {
    appendFileSync(lay.log, 'x'); // lands only where read-only isn't enforced, which fails the check below
  } catch {
    enforced = true;
  }
  check('stop, a read-only log refuses an append on this box', true, enforced);
  const g = gate(lay);
  chmodSync(lay.log, 0o666);
  check(
    "stop, a block line that can't be written: exit 0, one JSON object",
    [0, ''],
    [g.r.status, g.parseError],
  );
  check(
    "stop, a block line that can't be written: no decision, so no trap",
    undefined,
    g.out?.decision,
  );
  check(
    "stop, a block line that can't be written: the owner is told, exactly",
    blockFailText('specs/a.md'),
    g.out?.systemMessage,
  );
  check(
    "stop, a block line that can't be written: the object holds only the systemMessage",
    ['systemMessage'],
    Object.keys(g.out ?? {}),
  );
  check(
    "stop, a block line that can't be written: stderr says why",
    true,
    /spec-reviews\.tsv/.test(g.r.stderr),
  );
  check(
    "stop, a block line that can't be written: nothing was appended",
    [],
    added(lay, 1),
  );
}

// A release line that can't be written leaves the waiver hook nothing to announce, so the
// Stop gate itself prints the owner's warning (the one case where it does), and says why on
// stderr; the next turn, with the log writable again, writes the release line and prints
// nothing. And an ask line that can't be written still exempts the turn.
{
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'a.md');
  seed(lay, [
    wrRow(ago(900), 'specs/a.md', p),
    blRow(ago(800), 'specs/a.md'),
    blRow(ago(700), 'specs/a.md'),
  ]);
  chmodSync(lay.log, 0o444);
  const g = gate(lay);
  chmodSync(lay.log, 0o666);
  checkVerdict(
    "stop, a release line that can't be written: the gate prints the warning itself",
    g,
    [],
    [releaseFailText('specs/a.md')],
    /could not write the release line for specs\/a\.md/,
  );
  check(
    "stop, a release line that can't be written: nothing was appended",
    [],
    added(lay, 3),
  );
  const again = gate(lay);
  checkStopSilent(
    "stop, a release line that couldn't be written: the next turn writes it and prints nothing",
    again,
  );
  check(
    "stop, a release line that couldn't be written: now the release line is there",
    [appended('release', 'specs/a.md')],
    added(lay, 3),
  );
}
{
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'a.md');
  seed(lay, [wrRow(ago(900), 'specs/a.md', p)]);
  chmodSync(lay.log, 0o444);
  const g = gate(
    lay,
    gatePayload({ message: 'Please type waive review specs/a.md' }),
  );
  chmodSync(lay.log, 0o666);
  check(
    "stop, an ask line that can't be written: the turn still ends, no decision, nothing printed",
    [0, ''],
    [g.r.status, g.r.stdout],
  );
  check(
    "stop, an ask line that can't be written: stderr says so",
    true,
    /could not write the ask line for specs\/a\.md/.test(g.r.stderr),
  );
  check(
    "stop, an ask line that can't be written: nothing was appended",
    [],
    added(lay, 1),
  );
}

// The fast exit: a session with no `write` line of its own ends after one block read of the log and
// one substring test (a tab, write, a tab, the session id, a tab), before the per-line loop that
// builds the tables. Every session pays this at every turn end, so it is pinned by what the hook
// runs, not by how long it takes: with SHELLOPTS=xtrace and PS4='+T ' in the spawn env the loop's
// `read -r EP ...` shows once per line it reads, and a session without a write line shows none.
// The logs are small because the trace holds every argument. Measured 2026-11-25 on a 5,000-line
// log, a session with no write line: 653 to 757 ms per turn end before, 39 to 54 ms after.
{
  const traceEnv = { SHELLOPTS: 'xtrace', PS4: '+T ' };
  const loopReads = (g) =>
    (g.r.stderr.match(/^\+T read -r EP /gm) ?? []).length;
  const noLoop = (name, rows) => {
    const lay = layout();
    seed(lay, rows);
    const g = gate(lay, gatePayload(), traceEnv);
    check(
      `stop, fast exit, ${name}: the per-line loop never runs`,
      0,
      loopReads(g),
    );
    check(
      `stop, fast exit, ${name}: silent, nothing appended`,
      ['', []],
      [g.r.stdout, added(lay, rows.length)],
    );
  };
  const other = (ep, session) => wrRow(ep, 'specs/a.md', '/x/a.md', session);
  noLoop('no line at all', []);
  noLoop("other sessions' writes", [
    other(ago(900), 'S2'),
    other(ago(800), 'S3'),
  ]);
  noLoop('a write of a session whose id starts with ours', [
    other(ago(900), 'S10'),
  ]);
  noLoop("this session's start, done, block and ask lines but no write", [
    stRow(ago(900), 'specs/a.md'),
    dnRow(ago(800)),
    blRow(ago(700), 'specs/a.md'),
    akRow(ago(600), 'specs/a.md'),
    wvRow(ago(500), 'specs/a.md'),
  ]);

  // A session that did write goes through the loop, however the log ends.
  for (const [name, text] of [
    ['a log ending in a newline', (row) => `${row.join('\t')}\n`],
    ['a log with no final newline', (row) => row.join('\t')],
    ['a CRLF log', (row) => `${row.join('\t')}\r\n`],
  ]) {
    const lay = layout();
    const p = mkdoc(lay, 'specs', 'a.md');
    writeFileSync(lay.log, text(wrRow(ago(900), 'specs/a.md', p)));
    const g = gate(lay, gatePayload(), traceEnv);
    check(
      `stop, fast exit, ${name}: the session's own write goes through the loop`,
      true,
      loopReads(g) > 0,
    );
    check(
      `stop, fast exit, ${name}: and the doc blocks`,
      'block',
      g.out?.decision,
    );
  }
}

// --- release warnings (spec-review-waive.sh) ----------------------------------
// The Stop gate writes a `release` line and prints nothing; the owner's warning goes out at
// their next prompt, through the waiver hook, with an `announced` line so it prints once.

{
  const quiet = (name, w, lay, seeded) => {
    check(
      `${name}: exit 0, no stdout, no stderr`,
      [0, '', ''],
      [w.r.status, w.r.stdout, w.r.stderr],
    );
    check(`${name}: nothing appended`, [], body(lay).slice(seeded));
  };
  // The object holds exactly `texts` joined by line breaks, as systemMessage and additionalContext.
  const said = (name, w, texts, { stderr = '' } = {}) => {
    const text = texts.join('\n');
    if (stderr instanceof RegExp)
      check(`${name}: stderr`, true, stderr.test(w.r.stderr));
    else
      check(
        `${name}: exit 0, quiet stderr`,
        [0, stderr],
        [w.r.status, w.r.stderr],
      );
    check(
      `${name}: the object's keys`,
      ['hookSpecificOutput', 'systemMessage'],
      Object.keys(w.out ?? {}).sort(),
    );
    check(`${name}: systemMessage`, text, w.out?.systemMessage);
    check(
      `${name}: additionalContext`,
      ['UserPromptSubmit', text],
      [
        w.out?.hookSpecificOutput?.hookEventName,
        w.out?.hookSpecificOutput?.additionalContext,
      ],
    );
  };

  // A release with no announced line, and a plain prompt: the warning, one announced line; the next prompt is silent.
  {
    const lay = layout();
    seed(lay, [rlRow(ago(600), 'specs/a.md')]);
    const w1 = waive('please continue', { lay });
    said('release warning, a plain prompt', w1, [warnText('specs/a.md')]);
    check(
      'release warning, a plain prompt: one announced line',
      [appended('announced', 'specs/a.md')],
      body(lay).slice(1),
    );
    check(
      'release warning, a plain prompt: the line is stamped now',
      true,
      near(logLines(lay)[1]?.[0]),
    );
    quiet(
      'release warning, the next prompt',
      waive('and now this', { lay }),
      lay,
      2,
    );
    quiet(
      'release warning, the prompt after that',
      waive('and this', { lay }),
      lay,
      2,
    );
  }

  // Not this session's, or not unannounced.
  {
    const other = layout();
    seed(other, [rlRow(ago(600), 'specs/a.md', 'S2')]);
    quiet(
      "release warning, another session's release",
      waive('please continue', { lay: other }),
      other,
      1,
    );
    const prefix = layout();
    seed(prefix, [rlRow(ago(600), 'specs/a.md', 'S10')]);
    quiet(
      'release warning, a session id that only starts with ours',
      waive('please continue', { lay: prefix }),
      prefix,
      1,
    );
    const done = layout();
    seed(done, [rlRow(ago(600), 'specs/a.md'), anRow(ago(500), 'specs/a.md')]);
    quiet(
      'release warning, already announced',
      waive('please continue', { lay: done }),
      done,
      2,
    );
    const otherAnn = layout();
    seed(otherAnn, [
      rlRow(ago(600), 'specs/a.md'),
      anRow(ago(500), 'specs/a.md', 'S2'),
    ]);
    const w = waive('please continue', { lay: otherAnn });
    said(
      'release warning, another session announced it: still ours to announce',
      w,
      [warnText('specs/a.md')],
    );
    check(
      'release warning, another session announced it: our announced line',
      [appended('announced', 'specs/a.md')],
      body(otherAnn).slice(2),
    );
    // An announced line of another key, or of a key that only starts with ours, doesn't cover a
    // pending release. (A second pending release makes the counts differ, so the lookup runs.)
    const otherKey = layout();
    seed(otherKey, [
      rlRow(ago(700), 'specs/a.md'),
      rlRow(ago(650), 'plans/c.md'),
      anRow(ago(500), 'specs/b.md'),
    ]);
    const wk = waive('please continue', { lay: otherKey });
    said('release warning, another key was announced: these are not', wk, [
      warnText('specs/a.md'),
      warnText('plans/c.md'),
    ]);
    const prefixKey = layout();
    seed(prefixKey, [
      rlRow(ago(700), 'specs/a.md'),
      rlRow(ago(650), 'plans/c.md'),
      anRow(ago(500), 'specs/a.md.bak'),
    ]);
    said(
      'release warning, an announced key that only starts with ours',
      waive('please continue', { lay: prefixKey }),
      [warnText('specs/a.md'), warnText('plans/c.md')],
    );
    // The fast path's rule, pinned so it is known: it compares counts, so equal counts of release
    // and announced lines are taken as nothing pending.
    const stray = layout();
    seed(stray, [rlRow(ago(600), 'specs/a.md'), anRow(ago(500), 'specs/b.md')]);
    quiet(
      'release warning, equal counts of release and announced lines are taken as nothing pending',
      waive('please continue', { lay: stray }),
      stray,
      2,
    );
  }

  // Two released keys: both warnings, in the log's order, and two announced lines.
  {
    const lay = layout();
    seed(lay, [
      rlRow(ago(700), 'specs/a.md'),
      rlRow(ago(600), 'plans/b.md'),
      rlRow(ago(500), 'specs/a.md'),
    ]);
    const w = waive('please continue', { lay });
    said('release warning, two released keys', w, [
      warnText('specs/a.md'),
      warnText('plans/b.md'),
    ]);
    check(
      'release warning, two released keys: an announced line each',
      [
        appended('announced', 'specs/a.md'),
        appended('announced', 'plans/b.md'),
      ],
      body(lay).slice(3),
    );
    quiet(
      'release warning, two released keys: the next prompt',
      waive('again', { lay }),
      lay,
      5,
    );
  }

  // The prompt waives a released key: its waive and announced lines, the waiver's message, no warning.
  {
    const lay = layout();
    seed(lay, [rlRow(ago(600), 'specs/a.md')]);
    const w = waive('waive review specs/a.md', { lay });
    check(
      'release warning, the prompt waives the key: the lines',
      [waiveLine('specs/a.md'), appended('announced', 'specs/a.md')],
      body(lay).slice(1),
    );
    check(
      "release warning, the prompt waives the key: the waiver's own messages, whole",
      'spec-review gate: waiver recorded for specs/a.md. The gate will not block on the doc.',
      w.out?.systemMessage,
    );
    check(
      'release warning, the prompt waives the key: additionalContext, whole',
      'The owner typed a review waiver for specs/a.md. The spec review gate will not block on the doc, so no spec-reviewer run is needed.',
      w.out?.hookSpecificOutput?.additionalContext,
    );
    check(
      'release warning, the prompt waives the key: no warning text',
      false,
      /handed over without an adversarial review/.test(
        `${w.out?.systemMessage}${w.out?.hookSpecificOutput?.additionalContext}`,
      ),
    );
    quiet(
      'release warning, the prompt waives the key: the next prompt',
      waive('again', { lay }),
      lay,
      3,
    );
  }

  // A released key plus the waiver of another key: both messages in one object, the waiver's first.
  {
    const lay = layout();
    seed(lay, [rlRow(ago(600), 'specs/a.md')]);
    const w = waive('waive review specs/other.md', { lay });
    check(
      'release warning, a waiver of another key: lines',
      [waiveLine('specs/other.md'), appended('announced', 'specs/a.md')],
      body(lay).slice(1),
    );
    check(
      'release warning, a waiver of another key: systemMessage holds both',
      `spec-review gate: waiver recorded for specs/other.md. The gate will not block on the doc.\n${warnText('specs/a.md')}`,
      w.out?.systemMessage,
    );
    check(
      'release warning, a waiver of another key: additionalContext holds both',
      `The owner typed a review waiver for specs/other.md. The spec review gate will not block on the doc, so no spec-reviewer run is needed.\n${warnText('specs/a.md')}`,
      w.out?.hookSpecificOutput?.additionalContext,
    );
    check(
      'release warning, a waiver of another key: one JSON object',
      1,
      w.r.stdout.trim().split('\n').length,
    );
  }

  // The waiver covers one of two released keys: the other still gets its warning.
  {
    const lay = layout();
    seed(lay, [rlRow(ago(700), 'specs/a.md'), rlRow(ago(600), 'plans/b.md')]);
    const w = waive('waive review plans/b.md', { lay });
    check(
      'release warning, one of two waived: lines',
      [
        waiveLine('plans/b.md'),
        appended('announced', 'specs/a.md'),
        appended('announced', 'plans/b.md'),
      ],
      body(lay).slice(2),
    );
    check(
      "release warning, one of two waived: the waiver's message first, then the other key's warning",
      `spec-review gate: waiver recorded for plans/b.md. The gate will not block on the doc.\n${warnText('specs/a.md')}`,
      w.out?.systemMessage,
    );
  }

  // A waiver that isn't a waiver still carries the warning: the phrase mid-prompt, and a phrase with no key.
  {
    const lay = layout();
    seed(lay, [rlRow(ago(600), 'specs/a.md')]);
    const w = waive('did you see: waive review specs/a.md', { lay });
    const sys = w.out?.systemMessage ?? '';
    check(
      'release warning, the phrase mid-prompt: the nothing-waived message, then the warning',
      true,
      /^spec-review gate: nothing was waived\. The phrase "waive review" must start the prompt/.test(
        sys,
      ) && sys.endsWith(`\n${warnText('specs/a.md')}`),
    );
    check(
      'release warning, the phrase mid-prompt: the warning is also in additionalContext',
      warnText('specs/a.md'),
      w.out?.hookSpecificOutput?.additionalContext,
    );
    check(
      'release warning, the phrase mid-prompt: no waive line, one announced line',
      [appended('announced', 'specs/a.md')],
      body(lay).slice(1),
    );
    const lay2 = layout();
    seed(lay2, [rlRow(ago(600), 'specs/a.md')]);
    const w2 = waive('waive review', { lay: lay2 });
    check(
      'release warning, the phrase with no key: the needs-a-key message, then the warning',
      `spec-review gate: nothing was waived. "waive review" needs a spec or plan key or path after it, for example: waive review specs/<name>.md\n${warnText('specs/a.md')}`,
      w2.out?.systemMessage,
    );
    check(
      'release warning, the phrase with no key: additionalContext holds the warning only',
      warnText('specs/a.md'),
      w2.out?.hookSpecificOutput?.additionalContext,
    );
  }

  // A prompt that starts with `<`, after the same leading-space strip the phrase check uses, is a
  // harness wrapper: a subagent's hand-back, a notification, a message from another session. The
  // owner may not be looking at it, so it prints no warning and writes no announced line (and
  // waives nothing), and the next prompt that doesn't start with `<` prints it. (Otherwise a
  // hand-back that arrives first spends the warning.)
  {
    const wrappers = [
      [
        'an <agent-message> hand-back',
        '<agent-message from="x">Done.</agent-message>',
      ],
      [
        'a hand-back that quotes the phrase',
        '<agent-message from="x">Done. waive review specs/a.md</agent-message>',
      ],
      ['spaces, then <', '   <task-notification>done</task-notification>'],
      [
        'a line break, a tab and spaces, then <',
        '\n\t <cross-session-message>hi</cross-session-message>',
      ],
      ['a paste wrapper', '<pasted_content size=900>text</pasted_content>'],
      [
        'a carriage return, then <',
        '\r<task-notification>done</task-notification>',
      ],
      [
        'a mix of spaces and escaped breaks, then <',
        ' \n \r\t <agent-message>x</agent-message>',
      ],
      [
        'pretty-printed JSON (a space after the colon)',
        '<agent-message>x</agent-message>',
        2,
      ],
      [
        'JSON with spaces around the colon',
        '  <agent-message>x</agent-message>',
        'spaced',
      ],
    ];
    for (const [name, prompt, form] of wrappers) {
      const lay = layout();
      seed(lay, [rlRow(ago(600), 'specs/a.md')]);
      const as = (p) => {
        if (form === 2)
          return { payload: JSON.stringify(promptPayload(p), null, 2) };
        if (form === 'spaced')
          return {
            payload: `{"session_id" : "S1", "hook_event_name" : "UserPromptSubmit", "prompt"   :   ${JSON.stringify(p)}}`,
          };
        return {};
      };
      quiet(
        `release warning, ${name}: no warning, no announced line`,
        waive(prompt, { lay, ...as(prompt) }),
        lay,
        1,
      );
      quiet(
        `release warning, ${name}, twice: still held`,
        waive(prompt, { lay, ...as(prompt) }),
        lay,
        1,
      );
      const next = waive('now a prompt the owner typed', { lay });
      said(`release warning, ${name}: the next plain prompt prints it`, next, [
        warnText('specs/a.md'),
      ]);
      check(
        `release warning, ${name}: and writes one announced line`,
        [appended('announced', 'specs/a.md')],
        body(lay).slice(1),
      );
      quiet(
        `release warning, ${name}: then silent`,
        waive('and again', { lay }),
        lay,
        2,
      );
    }
    // A `<` that doesn't start the prompt is an ordinary prompt.
    const lay = layout();
    seed(lay, [rlRow(ago(600), 'specs/a.md')]);
    said(
      'release warning, a < inside the prompt, not at its start',
      waive('is 1 < 2, and what about <b>bold</b>?', { lay }),
      [warnText('specs/a.md')],
    );
    // A wrapper that holds a different session's release changes nothing either way.
    const lay2 = layout();
    seed(lay2, [rlRow(ago(600), 'specs/a.md', 'S2')]);
    quiet(
      "release warning, a wrapper prompt and another session's release",
      waive('<agent-message>x</agent-message>', { lay: lay2 }),
      lay2,
      1,
    );
  }

  // The announced line can't be written: the warning prints, stderr says why, and it prints again next prompt.
  {
    const lay = layout();
    seed(lay, [rlRow(ago(600), 'specs/a.md')]);
    chmodSync(lay.log, 0o444);
    const w1 = waive('please continue', { lay });
    chmodSync(lay.log, 0o666);
    said(
      "release warning, the announced line can't be written",
      w1,
      [warnText('specs/a.md')],
      { stderr: /could not write the announced line for specs\/a\.md/ },
    );
    check(
      "release warning, the announced line can't be written: nothing was appended",
      [],
      body(lay).slice(1),
    );
    const w2 = waive('please continue', { lay });
    said('release warning, the next prompt repeats it', w2, [
      warnText('specs/a.md'),
    ]);
    check(
      'release warning, the next prompt repeats it: and records it',
      [appended('announced', 'specs/a.md')],
      body(lay).slice(1),
    );
    quiet(
      'release warning, then it is silent',
      waive('please continue', { lay }),
      lay,
      2,
    );
  }

  // The waiver itself can't be recorded (the log is read-only): the released key isn't covered,
  // so the warning still prints after the NOT recorded message.
  {
    const lay = layout();
    seed(lay, [rlRow(ago(600), 'specs/a.md')]);
    chmodSync(lay.log, 0o444);
    const w = waive('waive review specs/a.md', { lay });
    chmodSync(lay.log, 0o666);
    check(
      'release warning, the waiver is not recorded: the NOT recorded message, then the warning',
      `spec-review gate: the waiver was NOT recorded for specs/a.md: the review log could not be written. The gate will still block on the doc.\n${warnText('specs/a.md')}`,
      w.out?.systemMessage,
    );
    check(
      'release warning, the waiver is not recorded: nothing was appended',
      [],
      body(lay).slice(1),
    );
  }

  // A payload with a session but no prompt, and a release line with an empty key.
  {
    const lay = layout();
    seed(lay, [rlRow(ago(600), 'specs/a.md')]);
    const w = waive('', {
      lay,
      payload: { session_id: 'S1', hook_event_name: 'UserPromptSubmit' },
    });
    said('release warning, a payload with no prompt key', w, [
      warnText('specs/a.md'),
    ]);
    // The phrase elsewhere in the payload gets past the first test and meets the missing key.
    const lay3 = layout();
    seed(lay3, [rlRow(ago(600), 'specs/a.md')]);
    const w3 = waive('', {
      lay: lay3,
      payload: {
        session_id: 'S1',
        hook_event_name: 'UserPromptSubmit',
        note: 'waive review specs/x.md',
      },
    });
    said(
      'release warning, no prompt key but the phrase elsewhere in the payload',
      w3,
      [warnText('specs/a.md')],
    );
    check(
      'release warning, no prompt key but the phrase elsewhere: no waive line',
      [appended('announced', 'specs/a.md')],
      body(lay3).slice(1),
    );
    const lay2 = layout();
    seed(lay2, [[String(ago(600)), 'release', 'S1', '-', '', '-']]);
    quiet(
      'release warning, a release line with no key',
      waive('please continue', { lay: lay2 }),
      lay2,
      1,
    );
  }

  // A release line in a CRLF log, and one with no final newline.
  {
    const lay = layout();
    writeFileSync(
      lay.log,
      `${[String(ago(700)), 'write', 'S1', '-', 'specs/a.md', '/x/a.md'].join('\t')}\r\n${rlRow(ago(600), 'specs/a.md').join('\t')}\r\n`,
    );
    const w = waive('please continue', { lay });
    said('release warning, a CRLF log', w, [warnText('specs/a.md')]);
    check(
      'release warning, a CRLF log: the announced line follows',
      [appended('announced', 'specs/a.md')],
      body(lay).slice(2),
    );
    quiet(
      'release warning, a CRLF log: the next prompt',
      waive('again', { lay }),
      lay,
      3,
    );
    const lay2 = layout();
    writeFileSync(lay2.log, rlRow(ago(600), 'plans/p.md').join('\t'));
    const w2 = waive('please continue', { lay: lay2 });
    said('release warning, a last line with no newline', w2, [
      warnText('plans/p.md'),
    ]);
    check(
      'release warning, a last line with no newline: the announced line starts a line of its own',
      [appended('announced', 'plans/p.md')],
      body(lay2).slice(1),
    );
  }

  // No project folder in the environment, or no session id: nothing is read or written.
  {
    const lay = layout();
    seed(lay, [rlRow(ago(600), 'specs/a.md')]);
    quiet(
      'release warning, CLAUDE_PROJECT_DIR unset',
      waive('please continue', { lay, env: { CLAUDE_PROJECT_DIR: undefined } }),
      lay,
      1,
    );
    quiet(
      'release warning, a payload with no session id',
      waive('please continue', {
        lay,
        payload: promptPayload('please continue', { session_id: undefined }),
      }),
      lay,
      1,
    );
    quiet(
      'release warning, an empty payload',
      waive('', { lay, payload: '' }),
      lay,
      1,
    );
  }

  // Keys that aren't a doc key (`specs/` or `plans/` and then [A-Za-z0-9._-]) never reach the
  // message: a control character in one would make the printed JSON invalid, after its announced
  // line was already written, so the warning would be lost for good. Real keys come from the
  // recorders and have that shape; this takes a hand-written line.
  {
    const bad = [
      'specs/a\u0001b.md',
      'specs/a"b.md',
      'specs/a\\b.md',
      'specs/é.md',
      'other/a.md',
      'specs/',
      'specs/a b.md',
    ];
    for (const key of bad) {
      const lay = layout();
      seed(lay, [rlRow(ago(700), key), rlRow(ago(600), 'plans/ok.md')]);
      const w = waive('please continue', { lay });
      said(
        `release warning, a key that is no doc key (${JSON.stringify(key)}): only the real key warns, as valid JSON`,
        w,
        [warnText('plans/ok.md')],
      );
      check(
        `release warning, a key that is no doc key (${JSON.stringify(key)}): no announced line for it`,
        [appended('announced', 'plans/ok.md')],
        body(lay).slice(2),
      );
    }
    // Upper case and dots are in the shape.
    const lay = layout();
    seed(lay, [rlRow(ago(600), 'specs/V1.2-Notes-A.md')]);
    said(
      'release warning, a key with capitals, dots and dashes',
      waive('please continue', { lay }),
      [warnText('specs/V1.2-Notes-A.md')],
    );
  }

  // The fast path, pinned by what the hook runs rather than how long it takes. With SHELLOPTS=xtrace
  // and PS4='+T ' in the spawn env the hook traces every command to stderr, so the counts are exact.
  // A prompt with nothing pending reads its payload and the log once each (two `read -r -N`) and
  // never calls find_released, whether the log holds no release of its session, another session's,
  // or one announced release or twenty; a pending release calls it once; and a wrapper prompt that
  // holds its warning back never cuts the prompt field (no `srl_field prompt`). The logs are small
  // because the trace holds every argument.
  {
    const traceEnv = { SHELLOPTS: 'xtrace', PS4: '+T ' };
    const count = (re, text) => (text.match(re) ?? []).length;
    // A marker row, another session's write of a doc no case names, goes into every non-empty log:
    // wherever the trace prints the log's text (a substring test on it, a replacement over it), the
    // marker is printed with it, so the number of marker prints counts the hook's whole-log
    // expansions whose traced text keeps the log's last row. An expansion whose result drops that
    // row, such as `${LOG%%$NL*}` or a head slice, prints no marker and isn't counted.
    const LOG_MARKER = 'specs/zz-trace-marker.md';
    const traced = (rows, prompt, { payload } = {}) => {
      const lay = layout();
      const logRows =
        rows.length > 0
          ? [...rows, wrRow(ago(5000), LOG_MARKER, '/x/m.md', 'S2')]
          : rows;
      seed(lay, logRows);
      const w = waive(prompt, {
        lay,
        env: traceEnv,
        ...(payload ? { payload } : {}),
      });
      return {
        lay,
        w,
        seeded: logRows.length,
        expansions: w.r.stderr.split(LOG_MARKER).length - 1,
        finds: count(/^\+T find_released /gm, w.r.stderr),
        reads: count(/^\+T read -r -N /gm, w.r.stderr),
        cuts: count(/^\+T srl_field prompt /gm, w.r.stderr),
        counts: count(/^\+T _cut_rel=./gm, w.r.stderr), // the cut text follows; the later reset to "" doesn't count
        // Every regex match the hook runs: srl_field's own on the payload is the only one a prompt with
        // nothing pending may make. A log-wide `[[ $LOG =~ ... ]]` added to every prompt shows up here.
        // Counted on the whole trace, not per line: bash prints a multi-line operand with its line
        // breaks, so the `=~` of a match on the log is on a later line than the `+T [[`.
        matches: count(/ =~ /g, w.r.stderr),
        // Every traced command: the same whatever the number of announced releases, so there is no
        // per-line and no per-release work on the fast path.
        total: count(/^\++T /gm, w.r.stderr),
      };
    };
    // `counted`: whether the session has a release line, so its release and announced lines are counted.
    const nothingPending = (name, rows, counted) => {
      const t = traced(rows, 'please continue');
      check(
        `release warning, fast path, ${name}: no find_released call, one read of the payload and one of the log`,
        [0, 2],
        [t.finds, t.reads],
      );
      check(
        `release warning, fast path, ${name}: silent, nothing appended, the prompt field not cut`,
        ['', [], 0],
        [t.w.r.stdout, body(t.lay).slice(t.seeded), t.cuts],
      );
      check(
        `release warning, fast path, ${name}: the lines are counted only when the session has a release`,
        counted ? 1 : 0,
        t.counts,
      );
      check(
        `release warning, fast path, ${name}: at most one regex match (the payload's own)`,
        true,
        t.matches <= 1,
      );
      // The log's text is expanded once, by the substring test for a release of the session; a session
      // with one expands it twice more, one cut for each count. A further whole-log replacement or
      // test on every prompt, which adds no regex match and the same lines for one release as for
      // twenty, shows up here as one more. A ceiling, not an exact count: dropping one is no harm.
      check(
        `release warning, fast path, ${name}: the log's text is expanded at most ${counted ? 3 : 1} time(s)`,
        true,
        t.expansions <= (counted ? 3 : 1),
      );
      return t;
    };
    const pair = (key, session = 'S1') => [
      rlRow(ago(600), key, session),
      anRow(ago(500), key, session),
    ];
    nothingPending(
      'no release at all',
      [
        wrRow(ago(900), 'specs/a.md', '/x/a.md', 'S2'),
        stRow(ago(800), 'specs/a.md', 'R1', 'S2'),
      ],
      false,
    );
    nothingPending('an empty log', [], false);
    nothingPending(
      "another session's release",
      [rlRow(ago(600), 'specs/a.md', 'S2')],
      false,
    );
    nothingPending(
      'a release of a session whose id starts with ours',
      [rlRow(ago(600), 'specs/a.md', 'S10')],
      false,
    );
    const onePair = nothingPending(
      'one announced release',
      pair('specs/a.md'),
      true,
    );
    const twentyPairs = nothingPending(
      'twenty announced releases',
      Array.from({ length: 20 }, (_, i) => pair(`specs/rel-${i}.md`)).flat(),
      true,
    );
    check(
      'release warning, fast path, one and twenty announced releases run the same number of commands',
      onePair.total,
      twentyPairs.total,
    );
    nothingPending(
      "announced releases and another session's pending one",
      [...pair('specs/a.md'), rlRow(ago(400), 'specs/b.md', 'S2')],
      true,
    );

    const pending = traced([rlRow(ago(600), 'specs/a.md')], 'please continue');
    check(
      'release warning, fast path, a pending release: find_released runs once',
      1,
      pending.finds,
    );
    said(
      'release warning, fast path, a pending release: and warns',
      pending.w,
      [warnText('specs/a.md')],
      { stderr: /^\+T /m },
    );
    const mixed = traced(
      [...pair('specs/a.md'), rlRow(ago(400), 'specs/b.md')],
      'please continue',
    );
    check(
      'release warning, fast path, one announced and one pending: find_released runs once',
      1,
      mixed.finds,
    );
    check(
      'release warning, fast path, one announced and one pending: only the pending key warns',
      warnText('specs/b.md'),
      mixed.w.out?.systemMessage,
    );

    // A wrapper prompt that holds its warning back: the prompt field is never cut out, however big.
    const held = traced(
      [rlRow(ago(600), 'specs/a.md')],
      '<agent-message from="x">Done.</agent-message>',
    );
    check(
      'release warning, fast path, a held wrapper prompt: the prompt field is not cut out',
      0,
      held.cuts,
    );
    check(
      'release warning, fast path, a held wrapper prompt: silent, nothing appended',
      ['', []],
      [held.w.r.stdout, body(held.lay).slice(held.seeded)],
    );
    // A plain prompt with a pending release isn't cut either (only the phrase needs the field), a phrase is.
    check(
      'release warning, fast path, a plain prompt with a pending release: the prompt field is not cut out',
      0,
      pending.cuts,
    );
    const phrase = traced(
      [rlRow(ago(600), 'specs/a.md')],
      'waive review specs/x.md',
    );
    check(
      'release warning, fast path, the phrase: the prompt field is cut out once',
      1,
      phrase.cuts,
    );
    // Another key in the payload that merely looks like the prompt isn't a wrapper.
    const lookalike = traced([rlRow(ago(600), 'specs/a.md')], 'ok', {
      payload: promptPayload('ok', { note: '"prompt": "<agent-message>"' }),
    });
    check(
      'release warning, fast path, a lookalike "prompt": "<" inside another value: a plain prompt, it warns',
      warnText('specs/a.md'),
      lookalike.w.out?.systemMessage,
    );
  }

  // Figures, with no bound where a pin above covers the same thing: a plain prompt, a session
  // whose releases are all announced, and a held wrapper at 1 MB. One bound stays, on the one cost
  // no pin covers: the lookup of a pending release in a 5,000-line log (one regex pass over the
  // log), 0.09 to 0.47 s on this box, so the bound of 5 s is above 10x the largest figure.
  // Measured 2026-11-25 on a quiet box, 5,000-line log, median of 9 (the waiver hook alone):
  //   plain prompt, no release for the session:     26 ms (the same before the count test)
  //   plain prompt, 1 announced release:             30 ms (225 ms when each release was looked up)
  //   plain prompt, 20 announced releases:           31 ms (2,909 ms)
  //   plain prompt, 1 pending release (warns):       92 ms (86 ms)
  //   held wrapper prompt of 1 MB, 1 pending:       120 ms (943 ms when the prompt field was cut out)
  //   held wrapper prompt of 100 KB, 1 pending:      92 ms (170 ms)
  {
    const lines = (n, announced = 0, pendingKey = null) => {
      const rows = [];
      for (let i = 0; rows.length < n; i++) {
        const s = i % 5 === 0 ? 'S1' : `S${2 + (i % 8)}`;
        const key = `specs/other-${i}.md`;
        rows.push(
          wrRow(
            ago(86_400) + i * 3,
            key,
            `F:/dev/strike-calculator/docs/superpowers/specs/other-${i}.md`,
            s,
          ),
          stRow(ago(86_400) + i * 3 + 1, key, `agent-${i}-a1b2c3d4e5f6`, s),
          dnRow(ago(86_400) + i * 3 + 2, `agent-${i}-a1b2c3d4e5f6`, s),
        );
      }
      rows.length = n;
      for (let j = 0; j < announced; j++) {
        rows.splice(
          Math.floor((rows.length * (j + 1)) / (announced + 2)),
          0,
          rlRow(ago(3000) + j * 2, `specs/rel-${j}.md`),
          anRow(ago(3000) + j * 2 + 1, `specs/rel-${j}.md`),
        );
      }
      if (pendingKey)
        rows.splice(
          Math.floor(rows.length / 2),
          0,
          rlRow(ago(100), pendingKey),
        );
      return rows;
    };
    for (const [name, n, announced] of [
      ['70 lines', 70, 0],
      ['5,000 lines', 5000, 0],
      ['5,000 lines, 1 announced release', 5000, 1],
      ['5,000 lines, 20 announced releases', 5000, 20],
    ]) {
      const lay = layout();
      const rows = lines(n, announced);
      seed(lay, rows);
      const w = waive('please continue with the next step', { lay });
      quiet(`release warning, a plain prompt, ${name}`, w, lay, rows.length);
      console.log(
        `     (a plain prompt through the waiver hook, ${name}, took ${w.r.ms} ms)`,
      );
    }
    // The lookup itself: a pending release among 5,000 lines. (With 20 announced releases before it
    // the lookup walks 21 release lines and took 3.4 s: the cost is one regex pass per release line,
    // which only a session with a pending release pays; not run here.)
    {
      const lay = layout();
      const rows = lines(5000, 0, 'specs/mid.md');
      seed(lay, rows);
      const w = waive('please continue with the next step', { lay });
      said('release warning, a pending release in a 5,000-line log', w, [
        warnText('specs/mid.md'),
      ]);
      check(
        'release warning, a pending release in a 5,000-line log: under 5 s',
        true,
        w.r.ms < 5000,
      );
      console.log(
        `     (the waiver hook announcing a release in a 5,000-line log took ${w.r.ms} ms)`,
      );
    }
    // A held wrapper prompt of 1 MB: nothing printed or written (the pin above says the field isn't cut).
    const lay = layout();
    seed(lay, [rlRow(ago(600), 'specs/a.md')]);
    const big = waive(
      `<agent-message from="x">${'word '.repeat(200_000)}</agent-message>`,
      { lay },
    );
    quiet('release warning, a held wrapper prompt of 1 MB', big, lay, 1);
    console.log(`     (a held wrapper prompt of 1 MB took ${big.r.ms} ms)`);
  }
}

// Cost. The gate runs at every turn end of every session, and the log only grows, so each
// of these is linear in its input; the bounds fail a quadratic version. Measured on this
// box on 2026-11-24 (shared and often busy):
//   5,000-line log (about 570 KB), this session's doc last: 0.8 s. A version that cut the
//     log once per line (${log%%\n*}, ${log#*\n}) took 11.7 s. Bound 4 s.
//   1 MB last_assistant_message of 200,000 short words:
//     no phrase in the payload (the message is never cut out): 0.07 s;
//     the phrase and the key at the very end (asking): 1.2 to 1.5 s, the regex that cuts
//       the message out. A version that cut the message once per word took 11.5 s on 100 KB
//       and was killed at 60 s on 1 MB (about 1,100 s by its growth). Bound 5 s.
//   Reading stdin: `read -N` takes the 1 MB from the pipe in 11 ms; `read -d ''`, which
//     srl_read_input used before 2026-11-24, took it a byte at a time, 1.7 s from a Node spawn
//     (the harness here) and 2.4 s from `cat |`. srl_read_input is every hook's way in, so the
//     no-phrase bound below, and the 1 MB case in the library section (new read 41 to 95 ms,
//     old read 1.55 to 1.7 s, bound 0.8 s: about 8x over the new, half the old), now guard
//     that read for all of them. The lib's own comment points here.
//   The first version of this hook read stdin a byte at a time and ran srl_norm over the
//     message (three whole-text replacements, 3.4 s for 1 MB): 6.5 s in all.
// These numbers live here only; the script's header points at this comment.
{
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'big.md');
  const rows = [];
  for (let i = 0; rows.length < 4999; i++) {
    const s = `S${2 + (i % 8)}`;
    const key = `specs/other-${i}.md`;
    rows.push(
      wrRow(
        ago(86_400) + i * 3,
        key,
        `F:/dev/strike-calculator/docs/superpowers/specs/other-${i}.md`,
        s,
      ),
      stRow(ago(86_400) + i * 3 + 1, key, `agent-${i}-a1b2c3d4e5f6`, s),
      dnRow(ago(86_400) + i * 3 + 2, `agent-${i}-a1b2c3d4e5f6`, s),
    );
  }
  rows.length = 4999;
  rows.push(wrRow(ago(900), 'specs/big.md', p));
  seed(lay, rows);
  const g = gate(lay);
  checkVerdict(
    "stop, a 5,000-line log: this session's doc, the last line, is found",
    g,
    [['specs/big.md', p, 1]],
  );
  check('stop, a 5,000-line log: under 4 s', true, g.r.ms < 4000);
  console.log(`     (the Stop gate on a 5,000-line log took ${g.r.ms} ms)`);
}
{
  const filler = 'word '.repeat(200_000);
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'big.md');
  seed(lay, [wrRow(ago(900), 'specs/big.md', p)]);
  const g = gate(lay, gatePayload({ message: filler }));
  checkVerdict('stop, a 1 MB message with no phrase: block 1', g, [
    ['specs/big.md', p, 1],
  ]);
  // 0.8 s, not 5: nothing is cut out of this message, so it costs the block's own work (see
  // the comment above for the times, and for what a byte-at-a-time read would take).
  check('stop, a 1 MB message with no phrase: under 0.8 s', true, g.r.ms < 800);
  console.log(
    `     (the Stop gate on a 1 MB message with no phrase took ${g.r.ms} ms)`,
  );

  const lay2 = layout();
  const p2 = mkdoc(lay2, 'specs', 'big.md');
  seed(lay2, [wrRow(ago(900), 'specs/big.md', p2)]);
  const g2 = gate(
    lay2,
    gatePayload({ message: `${filler}Please type: waive review specs/big.md` }),
  );
  checkStopSilent(
    'stop, a 1 MB message that asks for the waiver at its very end',
    g2,
    null,
  );
  check(
    'stop, a 1 MB message that asks at its end: an ask line',
    [appended('ask', 'specs/big.md')],
    added(lay2, 1),
  );
  check(
    'stop, a 1 MB message that asks at its end: under 5 s',
    true,
    g2.r.ms < 5000,
  );
  console.log(
    `     (the Stop gate on a 1 MB message that asks for the waiver took ${g2.r.ms} ms)`,
  );
}

// The payload may arrive in pieces: the whole of it is read before the gate decides, so a
// request in the last piece still counts.
{
  const lay = layout();
  const p = mkdoc(lay, 'specs', 'a.md');
  seed(lay, [wrRow(ago(900), 'specs/a.md', p)]);
  const text = JSON.stringify(
    gatePayload({
      message:
        'I wrote it. Please type waive review specs/a.md to skip the review.',
    }),
  );
  const cut = [
    Math.floor(text.length / 4),
    Math.floor(text.length / 2),
    Math.floor((text.length * 3) / 4),
  ];
  const child = spawn('bash', [`${lay.hooks}/${STOP}`], {
    env: { ...process.env, CLAUDE_PROJECT_DIR: lay.root },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  const exited = new Promise((resolve) => child.on('close', resolve));
  let from = 0;
  for (const to of [...cut, text.length]) {
    child.stdin.write(text.slice(from, to));
    from = to;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  child.stdin.end();
  const status = await exited;
  check(
    'stop, a payload that arrives in four pieces: exit 0, silent',
    [0, '', ''],
    [status, stdout, stderr],
  );
  check(
    'stop, a payload that arrives in four pieces: the request in the last pieces counted',
    [appended('ask', 'specs/a.md')],
    added(lay, 1),
  );
}

{
  // Settings wiring: the Stop group has no matcher and holds the gate, timeout 30. The file
  // is shared and hot-reloaded, so an unreadable one fails these checks instead of ending the run.
  let settings = {};
  let settingsError = '';
  try {
    settings = JSON.parse(
      readFileSync(join(REAL_HOOKS, '..', 'settings.json'), 'utf8'),
    );
  } catch (e) {
    settingsError = e.message;
  }
  check('settings: readable JSON, for the Stop group', '', settingsError);
  const stopGroups = (settings.hooks?.Stop ?? []).filter((g) =>
    (g.hooks ?? []).some((h) =>
      h.command?.includes('/hooks/spec-review-stop.sh'),
    ),
  );
  check('settings: one Stop group holds the gate', 1, stopGroups.length);
  check(
    'settings: the Stop group has no matcher',
    null,
    stopGroups[0]?.matcher ?? null,
  );
  const stopEntries = (stopGroups[0]?.hooks ?? []).filter((h) =>
    h.command?.includes('/hooks/spec-review-stop.sh'),
  );
  check('settings: the Stop group holds the gate once', 1, stopEntries.length);
  check(
    'settings: the Stop entry',
    {
      type: 'command',
      command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/spec-review-stop.sh',
      timeout: 30,
    },
    {
      type: stopEntries[0]?.type,
      command: stopEntries[0]?.command,
      timeout: stopEntries[0]?.timeout,
    },
  );
}

// Add each later phase's cases above this line.

console.log(failed ? `${failed} of ${total} failed` : `all ${total} passed`);
process.exit(failed ? 1 : 0);
