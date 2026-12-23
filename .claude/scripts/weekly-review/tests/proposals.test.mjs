import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReview } from '../lib/review.mjs';
import { reviewFiles } from '../lib/report.mjs';
import { EXIT_SIGNAL_FAILED, publish } from '../lib/output.mjs';
import { Transcript, call, USER_OK } from './helpers.mjs';

const NOW = Date.parse('2026-11-05T12:00:00Z');
const PROJECT = 'F--dev-strike-calculator';

const proposal = (over = {}) => ({
  id: 'agent:example',
  kind: 'agent',
  action: 'edit',
  target: '.claude/agents/example.md',
  title: 'Add the example line',
  why: 'Agents keep doing the thing, and the file does not say not to.',
  evidence: ['7 waits this window (last window 2)'],
  refs: ['F--dev-strike-calculator/abc.jsonl:12'],
  diff: '--- a/.claude/agents/example.md\n+++ b/.claude/agents/example.md\n@@ -1,1 +1,2 @@\n line\n+- new line',
  register: 'Add the entry to settings.',
  followUp: ['Tell the verifier too.'],
  caveats: ['Weak matcher.'],
  ...over,
});

/** A registry entry that finishes and proposes what it is given. */
const signalWith = (name, propose, extra = {}) => ({
  name,
  title: name.toUpperCase(),
  run: () => ({ count: 1 }),
  render: () => 'fine\n',
  slim: (r) => r,
  propose,
  ...extra,
});

async function withProject(fn) {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  const out = mkdtempSync(join(tmpdir(), 'weekly-review-out-'));
  try {
    const tx = new Transcript('main-1');
    call(tx, { id: 'a', startMin: 0, endMin: 30, pd: USER_OK });
    mkdirSync(join(root, PROJECT), { recursive: true });
    writeFileSync(join(root, PROJECT, 'main-1.jsonl'), tx.toString());
    return await fn({ root, out });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
}

const review = (root, signals) =>
  runReview({ root, projectName: PROJECT, now: NOW, signals });
const read = (out, name) => readFileSync(join(out, name), 'utf8');

test('a proposal from a signal is rendered with its change, evidence, diff and cautions, and nothing is applied', async () => {
  await withProject(async ({ root, out }) => {
    const r = await review(root, [
      signalWith('fix', () => ({
        proposals: [proposal()],
        notes: ['also looked at 3 other things'],
      })),
    ]);
    const { exitCode, out: lines } = publish(r, out);
    assert.equal(exitCode, 0);
    assert.ok(
      lines.some((l) => /1 proposal\(s\) in .*proposals\.md/.test(l)),
      lines.join(' / '),
    );
    const md = read(out, 'proposals.md');
    assert.match(md, /^# Weekly review proposals, 2026-10-29 to 2026-11-05/);
    assert.match(md, /\*\*Nothing in this file has been applied\.\*\*/);
    assert.match(md, /\*\*1 proposal\*\* from 1 of 1 signals/);
    const body = md.split('## P1. ')[1].split('## Where each signal landed')[0];
    assert.match(
      body,
      /^Add the example line\n\n- \*\*Change:\*\* agent, edit `\.claude\/agents\/example\.md`\n- \*\*From:\*\* fix\n\n\*\*Why\.\*\* Agents keep doing the thing/,
    );
    assert.match(
      body,
      /\*\*Evidence\.\*\*\n- 7 waits this window \(last window 2\)\n- References: `abc\.jsonl:12`/,
    );
    assert.match(
      body,
      /```diff\n--- a\/\.claude\/agents\/example\.md\n\+\+\+ b\/\.claude\/agents\/example\.md\n@@ -1,1 \+1,2 @@\n line\n\+- new line\n```/,
    );
    assert.match(body, /\*\*Register it\.\*\* Add the entry to settings\./);
    assert.match(body, /\*\*Goes with it\.\*\*\n- Tell the verifier too\./);
    assert.match(body, /\*\*Read before approving\.\*\*\n- Weak matcher\./);
    assert.match(
      md,
      /- \*\*FIX\*\*: P1 proposed\. also looked at 3 other things/,
    );
    assert.deepEqual(Object.keys(reviewFiles(r)), [
      'report.md',
      'signals.json',
      'proposals.md',
    ]);
  });
});

test('with nothing to propose the file says so plainly, and says what each signal found', async () => {
  await withProject(async ({ root, out }) => {
    const r = await review(root, [
      signalWith('quiet', () => ({
        proposals: [],
        notes: ['2 corrections, under the 3 that make a pattern'],
      })),
      signalWith('quiet2', () => ({ proposals: [], notes: [] })),
    ]);
    assert.equal(publish(r, out).exitCode, 0);
    const md = read(out, 'proposals.md');
    assert.match(
      md,
      /\*\*No proposals this week\.\*\* 2 of 2 signals were looked at/,
    );
    assert.match(md, /a proposal is never added to fill the page/);
    assert.doesNotMatch(md, /## P1\./);
    assert.match(
      md,
      /- \*\*QUIET\*\*: nothing to propose\. 2 corrections, under the 3 that make a pattern/,
    );
    assert.match(md, /- \*\*QUIET2\*\*: nothing to propose\.$/m);
  });
});

test('a signal that failed is skipped: its proposer is not called, the file says so, and the run exits 3', async () => {
  await withProject(async ({ root, out }) => {
    let called = 0;
    const broken = signalWith(
      'broken',
      () => {
        called += 1;
        return { proposals: [proposal({ id: 'agent:never' })], notes: [] };
      },
      {
        run: () => {
          throw new Error('exploded');
        },
      },
    );
    const fine = signalWith('fine', () => ({
      proposals: [proposal()],
      notes: [],
    }));
    const r = await review(root, [broken, fine]);
    const { exitCode, out: lines } = publish(r, out);
    assert.equal(exitCode, EXIT_SIGNAL_FAILED);
    assert.equal(
      called,
      0,
      'nothing is built from a count that does not exist',
    );
    const md = read(out, 'proposals.md');
    assert.match(
      md,
      /\*\*1 signal skipped because it failed: broken\.\*\* Nothing was proposed from it\. This is not a quiet week\./,
    );
    assert.match(
      md,
      /- \*\*BROKEN\*\*: skipped\. the signal failed \(this window and the previous window\), so nothing was built from it\./,
    );
    assert.match(md, /\*\*1 proposal\*\* from 1 of 2 signals/);
    assert.doesNotMatch(md, /agent:never/);
    assert.ok(
      lines.some((l) => /1 signal\(s\) skipped because they failed/.test(l)),
      lines.join(' / '),
    );
  });
});

test('a signal that fails only in the previous window is skipped too, since its proposer reads both', async () => {
  await withProject(async ({ root, out }) => {
    let calls = 0;
    const flaky = signalWith('half', () => ({ proposals: [], notes: [] }), {
      run: () => {
        calls += 1;
        if (calls === 2) throw new Error('only the second window');
        return { count: 1 };
      },
    });
    const r = await review(root, [flaky]);
    assert.equal(publish(r, out).exitCode, EXIT_SIGNAL_FAILED);
    assert.match(
      read(out, 'proposals.md'),
      /- \*\*HALF\*\*: skipped\. the signal failed \(the previous window\)/,
    );
  });
});

test('a signal that fails when it is rendered is skipped as well, because proposals are built last', async () => {
  await withProject(async ({ root, out }) => {
    let called = 0;
    const s = signalWith(
      'late',
      () => {
        called += 1;
        return { proposals: [proposal()], notes: [] };
      },
      {
        render: () => {
          throw new Error('render broke');
        },
      },
    );
    const r = await review(root, [s]);
    assert.equal(publish(r, out).exitCode, EXIT_SIGNAL_FAILED);
    assert.equal(called, 0);
    assert.match(read(out, 'proposals.md'), /\*\*LATE\*\*: skipped\./);
  });
});

test('a proposer that throws is recorded, its other proposals are dropped, the rest are kept, and the run exits 3', async () => {
  await withProject(async ({ root, out }) => {
    const bad = signalWith('bad', () => {
      throw new Error('exploded near token=FAKEPROPSECRET123456');
    });
    const good = signalWith('good', () => ({
      proposals: [proposal()],
      notes: [],
    }));
    const r = await review(root, [bad, good]);
    const { exitCode, err } = publish(r, out);
    assert.equal(exitCode, EXIT_SIGNAL_FAILED);
    assert.equal(err.length, 1);
    assert.match(
      err[0],
      /^proposals from "bad" failed: propose failed: exploded near token=<redacted>/,
    );
    assert.ok(!err[0].includes('FAKEPROPSECRET123456'));
    const md = read(out, 'proposals.md');
    assert.match(
      md,
      /\*\*1 proposer failed: bad\.\*\* None of its proposals are in this file\. This is not a quiet week\./,
    );
    assert.match(
      md,
      /\*\*1 proposal\*\* from 1 of 2 signals/,
      'a signal whose proposer failed was not looked at, so it is not counted',
    );
    assert.match(
      md,
      /- \*\*BAD\*\*: the proposer failed\. propose failed: exploded near token=<redacted>/,
    );
    assert.match(md, /## P1\. Add the example line/);
    assert.ok(!md.includes('FAKEPROPSECRET123456'));
    assert.ok(
      read(out, 'report.md').includes('## 1. BAD'),
      'the report is still written, and the signal itself did not fail',
    );
  });
});

test('a proposer that returns the wrong shape, or a proposal with a field missing, fails by name', async () => {
  await withProject(async ({ root, out }) => {
    const shapes = [
      signalWith('noshape', () => ({ proposals: 'x', notes: [] })),
      signalWith('nodiff', () => ({
        proposals: [proposal({ id: 'agent:half', diff: '' })],
        notes: [],
      })),
      signalWith('nothing', () => undefined),
    ];
    const r = await review(root, shapes);
    const { exitCode, err } = publish(r, out);
    assert.equal(exitCode, EXIT_SIGNAL_FAILED);
    assert.equal(err.length, 3);
    assert.match(
      err.join('\n'),
      /"noshape" failed: propose failed: propose\(\) must return \{ proposals: \[\], notes: \[\] \}/,
    );
    assert.match(
      err.join('\n'),
      /"nodiff" failed: propose failed: proposal "agent:half": needs diff/,
    );
    assert.doesNotMatch(read(out, 'proposals.md'), /## P1\./);
  });
});

test('two signals that reach the same change give one proposal that credits both and keeps all the evidence', async () => {
  await withProject(async ({ root, out }) => {
    // 'a.jsonl:1' is named with the project folder by one signal and without it by the other: it is one reference.
    const a = signalWith('a', () => ({
      proposals: [
        proposal({
          evidence: ['from a'],
          refs: ['F--dev-strike-calculator/a.jsonl:1'],
        }),
      ],
      notes: [],
    }));
    const b = signalWith('b', () => ({
      proposals: [
        proposal({
          evidence: ['from b'],
          refs: ['a.jsonl:1', 'F--dev-strike-calculator/b.jsonl:2'],
          title: 'Second title is dropped',
        }),
      ],
      notes: [],
    }));
    const r = await review(root, [a, b]);
    publish(r, out);
    const md = read(out, 'proposals.md');
    assert.equal((md.match(/^## P\d\./gm) ?? []).length, 1);
    assert.match(md, /- \*\*From:\*\* a, b/);
    assert.match(
      md,
      /- from a\n- from b\n- References: `a\.jsonl:1`, `b\.jsonl:2`\n/,
    );
    assert.match(md, /- \*\*A\*\*: P1 proposed\./);
    assert.match(md, /- \*\*B\*\*: P1 proposed\./);
    assert.doesNotMatch(md, /Second title is dropped/);
  });
});

test('a signal with no proposer is listed, not dropped, and does not stop the others', async () => {
  await withProject(async ({ root, out }) => {
    const r = await review(root, [
      signalWith('plain', undefined),
      signalWith('good', () => ({ proposals: [proposal()], notes: [] })),
    ]);
    assert.equal(publish(r, out).exitCode, 0);
    const md = read(out, 'proposals.md');
    assert.match(
      md,
      /- \*\*PLAIN\*\*: nothing to propose\. this signal has no proposer/,
    );
    assert.match(md, /## P1\./);
  });
});

test('a secret in a proposal reaches the file masked, like everything else the tool writes', async () => {
  await withProject(async ({ root, out }) => {
    const leaky = proposal({
      evidence: [
        'saw curl -H "Authorization: Bearer FAKEBEARERTOKEN123456789" run',
      ],
      diff: '+export API_KEY=FAKEKEYVALUE9876543210abc',
    });
    const r = await review(root, [
      signalWith('leak', () => ({
        proposals: [leaky],
        notes: ['note with password=FAKENOTEPASSWORD1'],
      })),
    ]);
    publish(r, out);
    const md = read(out, 'proposals.md');
    for (const secret of [
      'FAKEBEARERTOKEN123456789',
      'FAKEKEYVALUE9876543210abc',
      'FAKENOTEPASSWORD1',
    ])
      assert.ok(!md.includes(secret), `${secret} is masked`);
  });
});

test('a proposer can read the checkout and the memory folder, read-only, and gets null for what is not there', async () => {
  await withProject(async ({ root, out }) => {
    const checkout = mkdtempSync(join(tmpdir(), 'weekly-review-checkout-'));
    try {
      mkdirSync(join(checkout, '.claude', 'agents'), { recursive: true });
      writeFileSync(join(checkout, '.claude', 'agents', 'x.md'), 'agent text');
      mkdirSync(join(root, PROJECT, 'memory'), { recursive: true });
      writeFileSync(join(root, PROJECT, 'memory', 'm.md'), 'memory text');
      const seen = {};
      const probe = signalWith('probe', (c, p, rev, ctx) => {
        seen.agent = ctx.read('.claude/agents/x.md');
        seen.missing = ctx.read('.claude/agents/nope.md');
        seen.memory = ctx.readMemory('m.md');
        seen.noMemory = ctx.readMemory('nope.md');
        seen.path = ctx.memoryPath('m.md');
        return { proposals: [], notes: [] };
      });
      await runReview({
        root,
        projectName: PROJECT,
        now: NOW,
        signals: [probe],
        repoDir: checkout,
      });
      assert.deepEqual(seen, {
        agent: 'agent text',
        missing: null,
        memory: 'memory text',
        noMemory: null,
        path: `~/.claude/projects/${PROJECT}/memory/m.md`,
      });
      const none = {};
      await runReview({
        root,
        projectName: PROJECT,
        now: NOW,
        signals: [
          signalWith('probe', (c, p, rev, ctx) => {
            none.agent = ctx.read('.claude/agents/x.md');
            return { proposals: [], notes: [] };
          }),
        ],
      });
      assert.equal(none.agent, null, 'with no checkout nothing is read');
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
    assert.ok(out);
  });
});

test('a .claude/ path is read from the main checkout and CLAUDE.md from --repo, so a worktree with no .claude/ gives no false "not forbidden"', async () => {
  await withProject(async ({ root }) => {
    const main = mkdtempSync(join(tmpdir(), 'weekly-review-main-'));
    const worktree = mkdtempSync(join(tmpdir(), 'weekly-review-wt-'));
    try {
      mkdirSync(join(main, '.claude', 'agents'), { recursive: true });
      writeFileSync(
        join(main, '.claude', 'agents', 'x.md'),
        'agent text from the main checkout',
      );
      writeFileSync(join(main, 'CLAUDE.md'), 'CLAUDE.md of the main checkout');
      writeFileSync(join(worktree, 'CLAUDE.md'), 'CLAUDE.md of the worktree');
      const seen = {};
      const probe = signalWith('probe', (c, p, rev, ctx) => {
        seen.agent = ctx.read('.claude/agents/x.md');
        seen.hook = ctx.read('.claude/hooks/none.sh');
        seen.claudeMd = ctx.read('CLAUDE.md');
        seen.other = ctx.read('docs/none.md');
        return { proposals: [], notes: [] };
      });
      await runReview({
        root,
        projectName: PROJECT,
        now: NOW,
        signals: [probe],
        repoDir: worktree,
        claudeDir: main,
      });
      assert.deepEqual(seen, {
        agent: 'agent text from the main checkout',
        hook: null,
        claudeMd: 'CLAUDE.md of the worktree',
        other: null,
      });
      // With no claudeDir, a caller that only named a checkout gets everything from it.
      const only = {};
      await runReview({
        root,
        projectName: PROJECT,
        now: NOW,
        signals: [
          signalWith('probe', (c, p, rev, ctx) => {
            only.agent = ctx.read('.claude/agents/x.md');
            only.claudeMd = ctx.read('CLAUDE.md');
            return { proposals: [], notes: [] };
          }),
        ],
        repoDir: main,
      });
      assert.deepEqual(only, {
        agent: 'agent text from the main checkout',
        claudeMd: 'CLAUDE.md of the main checkout',
      });
    } finally {
      rmSync(main, { recursive: true, force: true });
      rmSync(worktree, { recursive: true, force: true });
    }
  });
});

test('a note is cut to 400 characters so one signal cannot fill the file', async () => {
  await withProject(async ({ root, out }) => {
    const long = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ');
    const r = await review(root, [
      signalWith('wordy', () => ({ proposals: [], notes: [long] })),
    ]);
    publish(r, out);
    const line = read(out, 'proposals.md')
      .split('\n')
      .find((l) => l.startsWith('- **WORDY**'));
    assert.ok(line.length < 460, `${line.length} characters`);
    assert.match(line, /…$|\.\.\.$/);
  });
});
