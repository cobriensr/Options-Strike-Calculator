import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SIGNALS, checkRegistry } from '../lib/registry.mjs';
import { runReview } from '../lib/review.mjs';
import { renderReport, reviewFiles, summarise } from '../lib/report.mjs';
import { Transcript, call, USER_OK } from './helpers.mjs';

const NOW = Date.parse('2026-11-05T12:00:00Z');
const PROJECT = 'F--dev-strike-calculator';

test('the registry lists the seven signals in report order, each with run, render and slim', () => {
  assert.deepEqual(
    SIGNALS.map((s) => s.name),
    [
      'stalls',
      'corrections',
      'repeats',
      'flaky',
      'model-use',
      'rule-efficacy',
      'skill-use',
    ],
  );
  assert.doesNotThrow(() => checkRegistry(SIGNALS));
});

test('a malformed registry fails loudly instead of leaving a blank section', () => {
  const ok = {
    name: 'x',
    title: 'X',
    run: () => ({ count: 0 }),
    render: () => '',
    slim: (r) => r,
  };
  assert.throws(
    () => checkRegistry([{ ...ok, render: undefined }]),
    /missing render/,
  );
  assert.throws(() => checkRegistry([{ ...ok, slim: 'no' }]), /missing slim/);
  assert.throws(
    () => checkRegistry([{ ...ok, title: '' }]),
    /name and a title/,
  );
  assert.throws(
    () => checkRegistry([ok, { ...ok, title: 'Y' }]),
    /two signals are called "x"/,
  );
});

test('adding one entry adds a section, a results slot and a JSON key, and edits nothing else', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    const tx = new Transcript('main-1');
    call(tx, { id: 'a', startMin: 0, endMin: 30, pd: USER_OK });
    mkdirSync(join(root, PROJECT), { recursive: true });
    writeFileSync(join(root, PROJECT, 'main-1.jsonl'), tx.toString());
    const seen = [];
    const extraSignal = {
      name: 'extra',
      title: 'Extra',
      run: (runs, window, ctx) => {
        seen.push({
          earlier: Object.keys(ctx.results),
          stallCount: ctx.results.stalls.count,
          hasTexts: Array.isArray(runs[0].texts),
        });
        return { count: runs.length, note: 'a rule' };
      },
      render: (c, p) =>
        `Rules seen: ${c.note}, ${c.count} runs (last window ${p.count}).\n`,
      slim: (r) => r,
    };
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [...SIGNALS, extraSignal],
    });
    assert.deepEqual(review.signals.map((s) => s.name).at(-1), 'extra');
    assert.equal(
      seen[0].stallCount,
      1,
      'a later signal can read the result of an earlier one',
    );
    assert.deepEqual(seen[0].earlier, [
      'stalls',
      'corrections',
      'repeats',
      'flaky',
      'model-use',
      'rule-efficacy',
      'skill-use',
    ]);
    assert.ok(seen[0].hasTexts, 'runs carry assistant text');
    assert.match(
      renderReport(review),
      /## 8\. Extra\n\nRules seen: a rule, 1 runs/,
    );
    assert.equal(summarise(review).current.extra.note, 'a rule');
    assert.deepEqual(Object.keys(reviewFiles(review)), [
      'report.md',
      'signals.json',
      'proposals.md',
    ]);
    assert.match(
      reviewFiles(review)['proposals.md'],
      /\*\*Extra\*\*: nothing to propose\. this signal has no proposer/,
      'a signal with no proposer is listed, not dropped',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('model-use reads the stalls result from earlier in the same window, not from a stale one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    const main = new Transcript('main-1');
    main.use({
      ts: new Date(NOW - 3 * 86_400_000).toISOString(),
      id: 'g',
      name: 'Agent',
      input: { subagent_type: 'implementer' },
    });
    const sub = new Transcript('main-1');
    call(sub, { id: 's', startMin: 0, endMin: 40, pd: USER_OK });
    mkdirSync(join(root, PROJECT, 'main-1', 'subagents'), { recursive: true });
    writeFileSync(join(root, PROJECT, 'main-1.jsonl'), main.toString());
    writeFileSync(
      join(root, PROJECT, 'main-1', 'subagents', 'agent-s.jsonl'),
      sub.toString(),
    );
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: Date.parse('2026-11-05T12:00:00Z'),
    });
    const rows = review.current['model-use'].rows;
    assert.equal(review.current.stalls.count, 1);
    assert.equal(
      rows.reduce((n, r) => n + r.stalls, 0),
      1,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('run may be async; ctx names the folders and one memo shared by both windows', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    mkdirSync(join(root, PROJECT), { recursive: true });
    const tx = new Transcript('main-1');
    call(tx, { id: 'a', startMin: 0, endMin: 1 });
    writeFileSync(join(root, PROJECT, 'main-1.jsonl'), tx.toString());
    const seen = [];
    const slow = {
      name: 'slow',
      title: 'Slow',
      run: async (runs, window, ctx) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        seen.push({
          root: ctx.root,
          projectName: ctx.projectName,
          repoDir: ctx.repoDir,
          memo: ctx.memo,
          end: window.end,
        });
        return { count: seen.length };
      },
      render: (c) => `count ${c.count}\n`,
      slim: (r) => r,
    };
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      repoDir: '/some/repo',
      signals: [slow],
    });
    assert.equal(seen.length, 2, 'once per window');
    assert.deepEqual(
      [seen[0].root, seen[0].projectName, seen[0].repoDir],
      [root, PROJECT, '/some/repo'],
    );
    assert.ok(
      seen[0].memo instanceof Map && seen[0].memo === seen[1].memo,
      'one memo for both windows',
    );
    assert.equal(
      seen[0].end,
      review.windows.current.end,
      'the current window is computed first',
    );
    assert.equal(review.current.slow.count, 1);
    assert.equal(
      review.previous.slow.count,
      2,
      'the previous window result is its own, awaited',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ctx.claudeDir is the option, else repoDir, else null: a checkout with no .claude/, so a signal lists it from claudeDir', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    mkdirSync(join(root, PROJECT), { recursive: true });
    const tx = new Transcript('main-1');
    call(tx, { id: 'a', startMin: 0, endMin: 1 });
    writeFileSync(join(root, PROJECT, 'main-1.jsonl'), tx.toString());
    const probe = (seen) => ({
      name: 'probe',
      title: 'Probe',
      run: (runs, window, ctx) => {
        seen.push(ctx.claudeDir);
        return { count: 0 };
      },
      render: () => 'x\n',
      slim: (r) => r,
    });
    const cases = [
      [
        { repoDir: '/some/repo', claudeDir: '/main/checkout' },
        '/main/checkout',
      ],
      [{ repoDir: '/some/repo' }, '/some/repo'],
      [{ repoDir: '/some/repo', claudeDir: null }, '/some/repo'],
      [{}, null],
    ];
    for (const [options, expected] of cases) {
      const seen = [];
      await runReview({
        root,
        projectName: PROJECT,
        now: NOW,
        signals: [probe(seen)],
        ...options,
      });
      assert.deepEqual(seen, [expected, expected], JSON.stringify(options));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an async run that rejects fails the signal like a throw does', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    mkdirSync(join(root, PROJECT), { recursive: true });
    const bad = {
      name: 'bad',
      title: 'Bad',
      run: async () => {
        throw new Error('async boom');
      },
      render: () => 'no',
      slim: (r) => r,
    };
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [bad],
    });
    assert.equal(review.current.bad.failed, true);
    assert.match(review.current.bad.error, /run failed: async boom/);
    assert.equal(review.previous.bad.failed, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
