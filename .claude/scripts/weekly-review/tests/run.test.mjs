import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchCiRuns } from '../lib/ci.mjs';
import { isInside } from '../lib/paths.mjs';
import { runReview } from '../lib/review.mjs';
import { renderReport, summarise } from '../lib/report.mjs';
import { Transcript, call, iso, USER_OK, RULE_OK } from './helpers.mjs';

const runMjs = join(dirname(fileURLToPath(import.meta.url)), '..', 'run.mjs');
const NOW = Date.parse('2026-11-05T12:00:00Z');
const PROJECT = 'F--dev-strike-calculator';
// An empty folder for --repo: no CLAUDE.md history to read, and the real checkout is never touched.
const NO_REPO = mkdtempSync(join(tmpdir(), 'weekly-review-norepo-'));
// A stand-in for --claude-root with one skill, so the Skill use section never lists the real checkout's skills.
const CLAUDE_ROOT = mkdtempSync(join(tmpdir(), 'weekly-review-claude-root-'));
mkdirSync(join(CLAUDE_ROOT, '.claude', 'skills', 'demo'), { recursive: true });
writeFileSync(
  join(CLAUDE_ROOT, '.claude', 'skills', 'demo', 'SKILL.md'),
  '---\nname: demo\n---\nbody\n',
);
after(() => {
  for (const dir of [NO_REPO, CLAUDE_ROOT])
    rmSync(dir, { recursive: true, force: true });
});

function week() {
  const main = new Transcript('main-1');
  main.user(iso(0), 'no, I mean the staging one', 'human');
  call(main, {
    id: 'a',
    startMin: 1,
    endMin: 50,
    pd: USER_OK,
    input: { command: 'rm -rf /tmp/x && echo done' },
  });
  for (let i = 0; i < 3; i++)
    call(main, {
      id: `t${i}`,
      startMin: 51 + i * 2,
      endMin: 52 + i * 2,
      pd: RULE_OK,
      input: { command: 'npm run review' },
    });
  main.raw(JSON.stringify({ type: 'brand-new-record', timestamp: iso(60) }));
  main.raw('not json at all');
  const sub = new Transcript('main-1');
  call(sub, {
    id: 'u0',
    startMin: 70,
    endMin: 71,
    pd: RULE_OK,
    input: { command: 'ls' },
  });
  const other = new Transcript('main-2');
  for (let i = 0; i < 3; i++)
    call(other, {
      id: `u${i}`,
      startMin: 70 + i * 2,
      endMin: 71 + i * 2,
      pd: RULE_OK,
      input: { command: 'npm run review' },
    });
  return { main, sub, other };
}

function build(root) {
  const { main, sub, other } = week();
  const dir = join(root, PROJECT);
  mkdirSync(join(dir, 'main-1', 'subagents'), { recursive: true });
  writeFileSync(join(dir, 'main-1.jsonl'), main.toString());
  writeFileSync(join(dir, 'main-2.jsonl'), other.toString());
  writeFileSync(
    join(dir, 'main-1', 'subagents', 'agent-x.jsonl'),
    sub.toString(),
  );
  writeFileSync(
    join(dir, 'main-1', 'subagents', 'agent-x.meta.json'),
    JSON.stringify({ agentType: 'implementer' }),
  );
}

test('the entry point writes a report with one section per signal and a machine-readable summary', () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  const out = mkdtempSync(join(tmpdir(), 'weekly-review-out-'));
  try {
    build(root);
    const r = spawnSync(
      process.execPath,
      [
        runMjs,
        '--root',
        root,
        '--project',
        PROJECT,
        '--out',
        out,
        '--no-ci',
        '--no-backup',
        '--now',
        '2026-11-05T12:00:00Z',
        '--repo',
        NO_REPO,
        '--claude-root',
        CLAUDE_ROOT,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
    const report = readFileSync(join(out, 'report.md'), 'utf8');
    for (const heading of [
      '## 1. Subagent stalls',
      '## 2. Owner corrections',
      '## 3. Repeated manual sequences',
      '## 4. Flaky tests',
      '## 5. Model use',
      '## 6. Rule efficacy',
      '## 7. Skill use',
      '## Reading notes',
    ]) {
      assert.ok(report.includes(heading), heading);
    }
    assert.match(report, /ask-rule:rm/);
    assert.match(
      report,
      /\*\*1 of 1 project skill was not loaded in the 4 weeks to 2026-11-05\*\*/,
      'the skill list is the stand-in --claude-root, not the real checkout',
    );
    assert.match(report, /unknown record types: brand-new-record x1/);
    assert.match(report, /1 malformed line/);
    assert.match(report, /CI history was not requested/);
    const json = JSON.parse(readFileSync(join(out, 'signals.json'), 'utf8'));
    assert.equal(json.current.stalls.count, 1);
    assert.equal(json.current.stalls.byClass.waiting_on_approval.count, 1);
    assert.equal(json.current.corrections.count, 1);
    assert.equal(json.current.repeats.count, 1);
    assert.equal(json.counters.malformed, 1);
    assert.match(r.stdout, /stalls 1 \| corrections 1 \| repeats 1/);
    assert.match(
      report,
      /Tool results read: \d+, of which \d+ carry a permission decision/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test('the report warns when no tool result carries a permission decision', () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  const out = mkdtempSync(join(tmpdir(), 'weekly-review-out-'));
  try {
    const tx = new Transcript('main-1');
    tx.use({ ts: iso(0), id: 'a' });
    tx.result({ ts: iso(1), id: 'a' });
    mkdirSync(join(root, PROJECT), { recursive: true });
    writeFileSync(join(root, PROJECT, 'main-1.jsonl'), tx.toString());
    const r = spawnSync(
      process.execPath,
      [
        runMjs,
        '--root',
        root,
        '--project',
        PROJECT,
        '--out',
        out,
        '--no-ci',
        '--no-backup',
        '--now',
        '2026-11-05T12:00:00Z',
        '--repo',
        NO_REPO,
        '--claude-root',
        CLAUDE_ROOT,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
    const report = readFileSync(join(out, 'report.md'), 'utf8');
    assert.match(
      report,
      /Tool results read: 1, of which 0 carry a permission decision/,
    );
    assert.match(
      report,
      /Warning: no tool result carries a permission decision/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test('an --out inside the transcripts folder is refused, and nothing is written there', () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  const cleanup = [root];
  try {
    const inside = join(root, PROJECT, 'reports');
    const r = spawnSync(
      process.execPath,
      [
        runMjs,
        '--root',
        root,
        '--out',
        inside,
        '--no-ci',
        '--no-backup',
        '--now',
        '2026-11-05T12:00:00Z',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 2);
    assert.match(r.stderr, /refusing to write the report under/);
    assert.equal(existsSync(inside), false);
    // the home transcripts folder is protected whatever --root says. The child gets a fake home,
    // so a broken guard could only write under the temp folder, never into the real ~/.claude.
    const fakeHome = mkdtempSync(join(tmpdir(), 'weekly-review-home-'));
    cleanup.push(fakeHome);
    const target = join(fakeHome, '.claude', 'projects', 'reports');
    const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
    const home = spawnSync(
      process.execPath,
      [
        runMjs,
        '--root',
        root,
        '--out',
        target,
        '--no-ci',
        '--no-backup',
        '--now',
        '2026-11-05T12:00:00Z',
      ],
      { encoding: 'utf8', env },
    );
    assert.equal(home.status, 2, home.stderr);
    assert.equal(existsSync(target), false);
    const elsewhere = spawnSync(
      process.execPath,
      [
        runMjs,
        '--root',
        root,
        '--out',
        join(fakeHome, 'reports'),
        '--no-ci',
        '--no-backup',
        '--now',
        '2026-11-05T12:00:00Z',
      ],
      { encoding: 'utf8', env },
    );
    assert.equal(
      elsewhere.status,
      3,
      'not refused (that is 2): the files are written, and the empty folder is reported as a read problem (3)',
    );
    assert.equal(existsSync(join(fakeHome, 'reports', 'report.md')), true);
  } finally {
    for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
  }
});

test('isInside resolves relative paths and is not fooled by a shared prefix', () => {
  assert.equal(isInside(join(tmpdir(), 'a', 'b'), join(tmpdir(), 'a')), true);
  assert.equal(isInside(join(tmpdir(), 'a'), join(tmpdir(), 'a')), true);
  assert.equal(isInside(join(tmpdir(), 'ab'), join(tmpdir(), 'a')), false);
  assert.equal(
    isInside(join(tmpdir(), 'a', '..', 'z'), join(tmpdir(), 'a')),
    false,
  );
});

const NO_SESSION =
  'No session in this window was read: either nothing ran, or the transcripts could not be read. Do not read this as a quiet week.';

test('with no transcripts at all the files are still written, but it is not called a quiet week: exit 3 and the line says so', () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    const out = join(root, 'out');
    const r = spawnSync(
      process.execPath,
      [
        runMjs,
        '--root',
        join(root, 'none'),
        '--out',
        out,
        '--no-ci',
        '--no-backup',
        '--now',
        '2026-11-05T12:00:00Z',
        '--repo',
        NO_REPO,
        '--claude-root',
        CLAUDE_ROOT,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 3, r.stderr);
    assert.ok(r.stderr.includes(NO_SESSION), r.stderr);
    const report = readFileSync(join(out, 'report.md'), 'utf8');
    assert.ok(report.includes(`**${NO_SESSION}**`), 'the report opens with it');
    assert.match(report, /Nothing skipped/);
    assert.match(report, /None over the threshold/);
    const proposals = readFileSync(join(out, 'proposals.md'), 'utf8');
    assert.ok(proposals.includes(`**${NO_SESSION}**`));
    assert.doesNotMatch(
      proposals,
      /No proposals this week/,
      'it does not say it looked and found nothing',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a home folder with no transcripts at all exits 3 with the same line, whatever the default root is', () => {
  const home = mkdtempSync(join(tmpdir(), 'weekly-review-home-'));
  try {
    const out = join(home, 'out');
    const r = spawnSync(
      process.execPath,
      [
        runMjs,
        '--out',
        out,
        '--no-ci',
        '--no-backup',
        '--now',
        '2026-11-05T12:00:00Z',
        '--repo',
        NO_REPO,
        '--claude-root',
        CLAUDE_ROOT,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, HOME: home, USERPROFILE: home },
      },
    );
    assert.equal(r.status, 3, r.stderr);
    assert.ok(r.stderr.includes(NO_SESSION));
    assert.equal(existsSync(join(out, 'proposals.md')), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('records in a format the reader does not know are not a quiet week either, and the line names the counts', () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  const cleanup = [root];
  try {
    const dir = join(root, PROJECT);
    mkdirSync(dir, { recursive: true });
    // 500 lines of two record types the reader has never seen, at times inside the window.
    const lines = [];
    for (let i = 0; i < 500; i++)
      lines.push(
        JSON.stringify({
          type: i % 2 ? 'human_turn' : 'agent_turn',
          timestamp: new Date(
            Date.parse('2026-11-03T17:00:00Z') + i * 1000,
          ).toISOString(),
          text: 'hello',
        }),
      );
    writeFileSync(join(dir, 'main-1.jsonl'), `${lines.join('\n')}\n`);
    const out = mkdtempSync(join(tmpdir(), 'weekly-review-out-'));
    cleanup.push(out);
    const r = spawnSync(
      process.execPath,
      [
        runMjs,
        '--root',
        root,
        '--project',
        PROJECT,
        '--out',
        out,
        '--no-ci',
        '--no-backup',
        '--now',
        '2026-11-05T12:00:00Z',
        '--repo',
        NO_REPO,
        '--claude-root',
        CLAUDE_ROOT,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 3, r.stderr);
    assert.ok(
      r.stderr.includes(
        'Records of types this reader does not know outnumber the ones it does (500 unknown, 0 understood): the transcript format may have changed. Do not read this as a quiet week.',
      ),
      r.stderr,
    );
    assert.ok(
      r.stderr.includes('No session in this window was read'),
      'and no event was read from it',
    );
    assert.ok(
      readFileSync(join(out, 'proposals.md'), 'utf8').includes(
        '500 unknown, 0 understood',
      ),
    );
  } finally {
    for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
  }
});

test('a few unknown records among understood ones are the normal case and raise no alarm', () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  const out = mkdtempSync(join(tmpdir(), 'weekly-review-out-'));
  try {
    build(root);
    const r = spawnSync(
      process.execPath,
      [
        runMjs,
        '--root',
        root,
        '--project',
        PROJECT,
        '--out',
        out,
        '--no-ci',
        '--no-backup',
        '--now',
        '2026-11-05T12:00:00Z',
        '--repo',
        NO_REPO,
        '--claude-root',
        CLAUDE_ROOT,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(
      readFileSync(join(out, 'report.md'), 'utf8'),
      /Do not read this as a quiet week/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test('a bad --now or an empty window fails loudly with a nonzero exit', () => {
  const bad = spawnSync(
    process.execPath,
    [runMjs, '--now', 'yesterday-ish', '--no-ci', '--no-backup'],
    { encoding: 'utf8' },
  );
  assert.equal(bad.status, 2);
  const empty = spawnSync(
    process.execPath,
    [
      runMjs,
      '--since',
      '2030-01-01',
      '--no-ci',
      '--no-backup',
      '--now',
      '2026-11-05T12:00:00Z',
      '--root',
      tmpdir(),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /window is empty/);
});

test('the default output folder is dated and sits under docs/tmp of the checkout', () => {
  const source = readFileSync(runMjs, 'utf8');
  // prettier puts each argument of a long call on its own line, so the commas may be followed by a line break
  assert.match(
    source,
    /join\(\s*checkout,\s*'docs',\s*'tmp',\s*'weekly-review'/,
  );
});

test('the report compares this window with the one before', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    build(root);
    const review = await runReview({ root, projectName: PROJECT, now: NOW });
    assert.equal(review.current.stalls.count, 1);
    assert.equal(review.previous.stalls.count, 0);
    const md = renderReport(review);
    assert.match(md, /\*\*1 \(\+1 vs 0\) stalls/);
    const slim = summarise(review);
    assert.equal(
      slim.current.stalls.all,
      undefined,
      'the summary leaves out the full lists',
    );
    assert.ok(JSON.stringify(slim).length < 200_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CI history: a missing gh, a slow gh and a failing gh each become a note, never an error', () => {
  const saved = process.env.PATH;
  try {
    process.env.PATH = join(tmpdir(), 'weekly-review-no-such-dir');
    const missing = fetchCiRuns({ cwd: tmpdir() });
    assert.equal(missing.available, false);
    assert.deepEqual(missing.runs, []);
    assert.match(missing.note, /gh is not installed/);
  } finally {
    process.env.PATH = saved;
  }
  // With a real gh on the path (or none): a 1 ms budget cannot be met, and a folder with no repo fails.
  const slow = fetchCiRuns({ cwd: tmpdir(), timeoutMs: 1 });
  assert.equal(slow.available, false);
  assert.match(slow.note, /took longer|not installed|exited|failed to start/);
  const noRepo = fetchCiRuns({ cwd: tmpdir() });
  assert.equal(noRepo.available, false);
  assert.match(noRepo.note, /CI history skipped/);
});

test('--repo dates CLAUDE.md rules from that checkout; a folder with no history gives them no date, and says why', () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  const out = mkdtempSync(join(tmpdir(), 'weekly-review-out-'));
  const repo = mkdtempSync(join(tmpdir(), 'weekly-review-repo-'));
  try {
    build(root);
    const git = (...args) =>
      spawnSync(
        'git',
        [
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@example.com',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        {
          cwd: repo,
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_DATE: '2026-10-27T12:00:00-05:00',
            GIT_COMMITTER_DATE: '2026-10-27T12:00:00-05:00',
          },
        },
      );
    assert.equal(git('init', '-q').status, 0);
    writeFileSync(
      join(repo, 'CLAUDE.md'),
      '- Unusual Whales: websocket over REST, an invented line\n- Implementer and reviewer briefs carry scope only, an invented line\n',
    );
    assert.equal(git('add', '--', 'CLAUDE.md').status, 0);
    assert.equal(git('commit', '-m', 'add the invented rules').status, 0);
    const args = [
      '--root',
      root,
      '--project',
      PROJECT,
      '--out',
      out,
      '--no-ci',
      '--no-backup',
      '--now',
      '2026-11-05T12:00:00Z',
    ];
    const without = spawnSync(
      process.execPath,
      [runMjs, ...args, '--repo', NO_REPO, '--claude-root', CLAUDE_ROOT],
      { encoding: 'utf8' },
    );
    assert.equal(without.status, 0, without.stderr);
    const noDate = readFileSync(join(out, 'report.md'), 'utf8');
    assert.match(
      noDate,
      /\| `new-uw-cron-instead-of-websocket` \| - \|/,
      'no history, no date',
    );
    assert.match(
      noDate,
      /- `new-uw-cron-instead-of-websocket`: no date: git log -L failed \(/,
      'and the report says git failed',
    );
    const withRepo = spawnSync(
      process.execPath,
      [runMjs, ...args, '--repo', repo, '--claude-root', CLAUDE_ROOT],
      { encoding: 'utf8' },
    );
    assert.equal(withRepo.status, 0, withRepo.stderr);
    assert.match(
      readFileSync(join(out, 'report.md'), 'utf8'),
      /\| `new-uw-cron-instead-of-websocket` \| 10-27 \(git log -L\) \|/,
    );
  } finally {
    for (const d of [root, out, repo])
      rmSync(d, { recursive: true, force: true });
  }
});

test('every line the CLI prints from text it was handed is masked, so a secret-shaped argument is not echoed', () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  const fakeHome = mkdtempSync(join(tmpdir(), 'weekly-review-home-'));
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
  try {
    const run = (...args) =>
      spawnSync(
        process.execPath,
        [
          runMjs,
          '--no-ci',
          '--no-backup',
          '--repo',
          NO_REPO,
          '--claude-root',
          CLAUDE_ROOT,
          ...args,
        ],
        { encoding: 'utf8', env },
      );

    const badNow = run('--now', 'token=FAKENOWSECRET123456');
    assert.equal(badNow.status, 2);
    assert.ok(!badNow.stderr.includes('FAKENOWSECRET123456'), badNow.stderr);
    assert.match(badNow.stderr, /bad --now "token=<redacted>"/);

    // A bad date is thrown from inside the review and printed by the catch-all at the end.
    const badSince = run(
      '--root',
      root,
      '--since',
      'token=FAKESINCESECRET123456',
    );
    assert.equal(badSince.status, 1);
    assert.ok(
      !badSince.stderr.includes('FAKESINCESECRET123456'),
      badSince.stderr,
    );
    assert.match(
      badSince.stderr,
      /^weekly review failed: bad date "token=<redacted>"/,
    );

    // The refusal names the folder it protects; a secret-shaped folder name is masked there too.
    const secretRoot = join(root, 'token=FAKEROOTSECRET123456');
    mkdirSync(secretRoot, { recursive: true });
    const refused = run(
      '--root',
      secretRoot,
      '--out',
      join(secretRoot, 'reports'),
    );
    assert.equal(refused.status, 2);
    assert.ok(!refused.stderr.includes('FAKEROOTSECRET123456'), refused.stderr);
    assert.match(
      refused.stderr,
      /^refusing to write the report under .*token=<redacted>/,
    );
    assert.ok(
      !existsSync(join(secretRoot, 'reports')),
      'and nothing was written',
    );

    // A long message is cut, not printed whole.
    const long = run('--now', `${'word '.repeat(500)}not-a-date`);
    assert.ok(
      long.stderr.length > 200 && long.stderr.length < 400,
      `a long argument is cut to about 300 characters, got ${long.stderr.length}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('nothing prints except through the masked paths: only run.mjs prints, and each of its prints is say() or a publish() line', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const base = join(here, '..');
  const printers =
    /console\.(?:log|error|warn|info|debug)\(|process\.std(?:out|err)\.write\(/;
  const files = [];
  for (const dir of ['lib', 'signals'])
    for (const f of readdirSync(join(base, dir)))
      if (f.endsWith('.mjs')) files.push(join(base, dir, f));
  for (const f of files)
    assert.ok(
      !printers.test(readFileSync(f, 'utf8')),
      `${f} prints; only run.mjs may, so every printed line passes through one place`,
    );
  const prints = readFileSync(join(base, 'run.mjs'), 'utf8')
    // prettier breaks a long call right after its "(": rejoin it, so the scan still sees the argument
    .replace(/(console\.\w+\()\s+/g, '$1')
    .split('\n')
    .filter((l) => printers.test(l));
  assert.ok(
    prints.length >= 5,
    'the scan sees the prints it is meant to guard',
  );
  for (const line of prints) {
    assert.match(
      line,
      /console\.error\(say\(|console\.(?:log|error)\(line\)/,
      `an unmasked print in run.mjs: ${line.trim()}`,
    );
  }
});
