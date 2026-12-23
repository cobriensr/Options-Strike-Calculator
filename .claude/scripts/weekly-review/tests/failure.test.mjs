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
import { SIGNALS } from '../lib/registry.mjs';
import { failedSignals, runReview } from '../lib/review.mjs';
import { EXIT_SIGNAL_FAILED, publish } from '../lib/output.mjs';
import { Transcript, call, USER_OK } from './helpers.mjs';

const NOW = Date.parse('2026-11-05T12:00:00Z');
const PROJECT = 'F--dev-strike-calculator';

function ok(name, count = 1) {
  return {
    name,
    title: name.toUpperCase(),
    run: () => ({ count }),
    render: (c) => `fine: ${c.count}\n`,
    slim: (r) => r,
  };
}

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

const read = (out, name) => readFileSync(join(out, name), 'utf8');

test('a signal that throws still lets both files be written, says so in its section, records it without a count, and exits non-zero', async () => {
  await withProject(async ({ root, out }) => {
    const boom = {
      name: 'boom',
      title: 'Boom',
      run: () => {
        throw new Error('exploded near token=FAKEERRSECRET123456');
      },
      render: () => 'never rendered\n',
      slim: () => {
        throw new Error('slim must not be called on a failure');
      },
    };
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [...SIGNALS, boom, ok('after')],
    });
    const { exitCode, out: lines, err } = publish(review, out);

    assert.equal(exitCode, EXIT_SIGNAL_FAILED);
    assert.notEqual(exitCode, 0);
    assert.ok(
      lines.some((l) => /boom FAILED/.test(l)) &&
        lines.some((l) => /after 1/.test(l)),
      lines.join(' / '),
    );
    assert.equal(err.length, 2, 'one line per window');
    assert.ok(
      !err.join('\n').includes('FAKEERRSECRET123456'),
      'the console lines are masked too',
    );
    assert.match(err[0], /exploded near token=<redacted>/);

    const report = read(out, 'report.md');
    assert.match(report, /\*\*1 signal\(s\) failed: boom\.\*\*/);
    assert.match(
      report,
      new RegExp(
        `## ${SIGNALS.length + 1}\\. Boom\\n\\n\\*\\*This signal failed, so there is no count for it\\.\\*\\* this window: run failed: exploded near token=<redacted>; the previous window: run failed: exploded`,
      ),
    );
    assert.ok(!report.includes('FAKEERRSECRET123456'));
    assert.ok(!report.includes('never rendered'));
    assert.match(
      report,
      /## 1\. Subagent stalls/,
      'the other sections are still there',
    );
    assert.match(
      report,
      new RegExp(`## ${SIGNALS.length + 2}\\. AFTER\\n\\nfine: 1`),
    );

    const json = JSON.parse(read(out, 'signals.json'));
    assert.deepEqual(Object.keys(json.current.boom), ['failed', 'error']);
    assert.equal(json.current.boom.failed, true);
    assert.equal('count' in json.current.boom, false);
    assert.ok(!JSON.stringify(json).includes('FAKEERRSECRET123456'));
    assert.deepEqual(
      json.failures.map((f) => [f.signal, f.window]),
      [
        ['boom', 'current'],
        ['boom', 'previous'],
      ],
    );
    assert.equal(
      json.current.stalls.count,
      1,
      'the working signals are intact',
    );
    assert.equal(json.current.after.count, 1);
  });
});

test('a run with no failures exits 0 and carries no failure notice', async () => {
  await withProject(async ({ root, out }) => {
    const review = await runReview({ root, projectName: PROJECT, now: NOW });
    assert.deepEqual(failedSignals(review), []);
    const result = publish(review, out);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.err, []);
    assert.doesNotMatch(read(out, 'report.md'), /signal\(s\) failed/);
    assert.deepEqual(JSON.parse(read(out, 'signals.json')).failures, []);
  });
});

test('a result without a numeric count is a failure', async () => {
  await withProject(async ({ root }) => {
    const bad = (name, result) => ({
      name,
      title: name,
      run: () => result,
      render: () => '',
      slim: (r) => r,
    });
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [
        bad('none', undefined),
        bad('text', { count: '3' }),
        bad('nan', { count: Number.NaN }),
        bad('missing', { other: 1 }),
        bad('inf', { count: Infinity }),
        ok('fine'),
      ],
    });
    assert.deepEqual(
      failedSignals(review)
        .filter((f) => f.window === 'current')
        .map((f) => f.signal),
      ['none', 'text', 'nan', 'missing', 'inf'],
    );
    assert.match(review.current.text.error, /no numeric count/);
    assert.equal(review.current.fine.count, 1);
  });
});

test('a signal that reads a failed earlier result fails the same way instead of reporting zeros', async () => {
  await withProject(async ({ root, out }) => {
    const first = {
      name: 'first',
      title: 'First',
      run: () => {
        throw new Error('first broke');
      },
      render: () => '',
      slim: (r) => r,
    };
    const reader = {
      name: 'reader',
      title: 'Reader',
      run: (runs, w, ctx) => ({ count: ctx.results.first?.count ?? 0 }),
      render: () => 'zeros\n',
      slim: (r) => r,
    };
    const unrelated = {
      name: 'unrelated',
      title: 'Unrelated',
      run: (runs, w, ctx) => ({ count: Object.keys(ctx.results).length }),
      render: (c) => `saw ${c.count}\n`,
      slim: (r) => r,
    };
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [first, reader, unrelated],
    });
    assert.match(
      review.current.reader.error,
      /needs the result of "first", which failed: run failed: first broke/,
    );
    assert.equal(review.current.reader.failed, true);
    assert.equal(
      review.current.unrelated.count,
      2,
      'a signal that does not read it is unaffected',
    );
    assert.equal(publish(review, out).exitCode, EXIT_SIGNAL_FAILED);
    assert.doesNotMatch(read(out, 'report.md'), /zeros/);
  });
});

test('the real model-use signal fails, not zero, when the stalls signal it builds on has failed', async () => {
  await withProject(async ({ root }) => {
    const brokenStalls = {
      ...SIGNALS[0],
      run: () => {
        throw new Error('stalls broke');
      },
    };
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [brokenStalls, ...SIGNALS.slice(1)],
    });
    assert.equal(review.current.stalls.failed, true);
    assert.equal(review.current['model-use'].failed, true);
    assert.match(
      review.current['model-use'].error,
      /needs the result of "stalls"/,
    );
    assert.equal(review.current.corrections.failed, undefined);
  });
});

test('a signal that fails in only one window says which', async () => {
  await withProject(async ({ root, out }) => {
    const flaky = {
      name: 'half',
      title: 'Half',
      run: (runs, window, ctx) => {
        if (window.end < ctx.now) throw new Error('only the earlier week');
        return { count: 4 };
      },
      render: () => 'unused\n',
      slim: (r) => r,
    };
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [flaky],
    });
    assert.equal(review.current.half.count, 4);
    assert.equal(review.previous.half.failed, true);
    assert.deepEqual(
      failedSignals(review).map((f) => f.window),
      ['previous'],
    );
    const { exitCode } = publish(review, out);
    assert.equal(exitCode, EXIT_SIGNAL_FAILED);
    assert.match(
      read(out, 'report.md'),
      /the previous window: run failed: only the earlier week/,
    );
    assert.doesNotMatch(read(out, 'report.md'), /this window: only/);
  });
});

// A signal whose run() is fine and whose slim() or render() is the broken part. `label` says which window a
// result came from, so a hook can misbehave for the current window or the previous one only.
function labelled(name, hooks) {
  return {
    name,
    title: name.toUpperCase(),
    run: (runs, window, ctx) => ({
      count: 1,
      label: window.end < ctx.now ? 'previous' : 'current',
    }),
    render: (c, p) => `${name} fine: ${c.count}\n`,
    slim: (r) => r,
    ...hooks,
  };
}

/** The checks every broken-hook case shares: both files written, section and header say so, masked, no count, non-zero exit. */
async function assertFailsCleanly({ signal, windows, stage }) {
  await withProject(async ({ root, out }) => {
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [...SIGNALS, signal, ok('after')],
    });
    const { exitCode, err } = publish(review, out);
    const report = read(out, 'report.md');
    const json = JSON.parse(read(out, 'signals.json'));
    const name = signal.name;

    assert.equal(exitCode, EXIT_SIGNAL_FAILED, 'exits non-zero');
    assert.match(
      report,
      new RegExp(`\\*\\*1 signal\\(s\\) failed: ${name}\\.\\*\\*`),
      'the header says so',
    );
    assert.match(
      report,
      new RegExp(
        `## ${SIGNALS.length + 1}\\. ${name.toUpperCase()}\\n\\n\\*\\*This signal failed, so there is no count for it\\.\\*\\*`,
      ),
      'the section says so',
    );
    assert.match(
      report,
      new RegExp(`${stage} failed: .*token=<redacted>`),
      'the error says which stage and is masked',
    );
    assert.ok(
      !report.includes('FAKEHOOKSECRET123456') &&
        !JSON.stringify(json).includes('FAKEHOOKSECRET123456') &&
        !err.join('\n').includes('FAKEHOOKSECRET123456'),
    );
    assert.match(
      report,
      new RegExp(`## ${SIGNALS.length + 2}\\. AFTER\\n\\nfine: 1`),
      'the signal after it still renders',
    );
    assert.match(
      report,
      /## 1\. Subagent stalls/,
      'the signals before it still render',
    );
    assert.deepEqual(
      json.failures.map((f) => f.window),
      windows,
    );
    for (const window of windows) {
      assert.deepEqual(Object.keys(json[window][name]), ['failed', 'error']);
      assert.equal(
        'count' in json[window][name],
        false,
        `no count for ${window}`,
      );
    }
    assert.equal(json.current.after.count, 1);
    assert.equal(json.current.stalls.count, 1);
    return review;
  });
}

const seeded = (what) => {
  throw new Error(`${what} blew up near token=FAKEHOOKSECRET123456`);
};

test('a render that throws does not end the run: the signal is marked failed for both windows', async () => {
  await assertFailsCleanly({
    signal: labelled('rboom', { render: () => seeded('render') }),
    windows: ['current', 'previous'],
    stage: 'render',
  });
});

test("a render that throws because of the previous window's data is caught the same way", async () => {
  const signal = labelled('rprev', {
    render: (c, p) => (p.label === 'previous' ? seeded('render') : 'unused\n'),
  });
  await assertFailsCleanly({
    signal,
    windows: ['current', 'previous'],
    stage: 'render',
  });
});

test("a render that throws because of the current window's data is caught the same way", async () => {
  const signal = labelled('rcur', {
    render: (c) => (c.label === 'current' ? seeded('render') : 'unused\n'),
  });
  await assertFailsCleanly({
    signal,
    windows: ['current', 'previous'],
    stage: 'render',
  });
});

test('a render that returns no text is a failure', async () => {
  await assertFailsCleanly({
    signal: labelled('rnull', {
      render: () => {
        throw new Error(
          'render returned no text near token=FAKEHOOKSECRET123456',
        );
      },
    }),
    windows: ['current', 'previous'],
    stage: 'render',
  });
  await withProject(async ({ root }) => {
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [labelled('rnone', { render: () => undefined })],
    });
    assert.match(review.current.rnone.error, /render returned no text/);
  });
});

test('a slim that throws for the current window only fails the current window', async () => {
  const signal = labelled('scur', {
    slim: (r) => (r.label === 'current' ? seeded('slim') : r),
  });
  await assertFailsCleanly({ signal, windows: ['current'], stage: 'slim' });
});

test('a slim that throws for the previous window only fails the previous window', async () => {
  const signal = labelled('sprev', {
    slim: (r) => (r.label === 'previous' ? seeded('slim') : r),
  });
  await assertFailsCleanly({ signal, windows: ['previous'], stage: 'slim' });
});

test('a slim that returns nothing, or something that cannot be serialised, is a failure rather than a crash at the writer', async () => {
  await withProject(async ({ root, out }) => {
    const circular = {};
    circular.self = circular;
    const signals = [
      labelled('none', { slim: () => undefined }),
      labelled('loop', { slim: () => circular }),
      labelled('big', { slim: () => ({ n: 10n }) }),
      ok('fine'),
    ];
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals,
    });
    for (const name of ['none', 'loop', 'big'])
      assert.equal(review.current[name].failed, true, name);
    assert.match(review.current.none.error, /slim returned no object/);
    assert.match(review.current.loop.error, /slim failed: .*circular/i);
    assert.equal(review.current.fine.count, 1);
    const { exitCode } = publish(review, out);
    assert.equal(exitCode, EXIT_SIGNAL_FAILED);
    assert.equal(JSON.parse(read(out, 'signals.json')).current.fine.count, 1);
  });
});

test('a signal whose run, slim and render all work is untouched by the extra protection', async () => {
  await withProject(async ({ root }) => {
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [labelled('good', {})],
    });
    assert.equal(review.sections.good, 'good fine: 1\n');
    assert.deepEqual(review.slimmed.current.good, {
      count: 1,
      label: 'current',
    });
    assert.deepEqual(failedSignals(review), []);
  });
});

test('a signal may add a note to its console line; an empty one adds nothing', async () => {
  await withProject(async ({ root, out }) => {
    const noted = { ...ok('noted', 2), note: (r) => `${r.count} to read` };
    const empty = { ...ok('quiet', 1), note: () => '' };
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [noted, empty, ok('plain', 0)],
    });
    const { exitCode, out: lines } = publish(review, out);
    assert.equal(exitCode, 0);
    assert.equal(lines[1], 'noted 2 (2 to read) | quiet 1 | plain 0');
  });
});

test('a note that throws fails the signal like a render does: both files written, the stage named, exit non-zero', async () => {
  await withProject(async ({ root, out }) => {
    const broken = {
      ...ok('broken'),
      note: () => {
        throw new Error('note exploded near token=FAKENOTESECRET123456');
      },
    };
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [broken, ok('after')],
    });
    const { exitCode, out: lines, err } = publish(review, out);
    assert.equal(exitCode, EXIT_SIGNAL_FAILED);
    assert.match(lines[1], /broken FAILED \| after 1/);
    assert.ok(
      err.some((l) =>
        /note failed: note exploded near token=<redacted>/.test(l),
      ),
      err.join(' / '),
    );
    assert.ok(!read(out, 'report.md').includes('FAKENOTESECRET123456'));
    assert.match(read(out, 'report.md'), /## 2\. AFTER\n\nfine: 1/);
  });
});

test('a note is masked and capped before it reaches the console, whatever the signal puts in it', async () => {
  await withProject(async ({ root, out }) => {
    const secret = {
      ...ok('secret', 3),
      note: () => 'read token=FAKENOTESECRET123456 first',
    };
    const long = {
      ...ok('long', 4),
      note: () => `${'word '.repeat(1000)}token=FAKELONGNOTESECRET987654`,
    };
    const review = await runReview({
      root,
      projectName: PROJECT,
      now: NOW,
      signals: [secret, long, ok('plain', 5)],
    });
    const { exitCode, out: lines } = publish(review, out);
    assert.equal(exitCode, 0);
    assert.ok(
      !lines.join('\n').includes('FAKENOTESECRET123456'),
      'a secret in a note does not reach the console',
    );
    assert.match(lines[1], /secret 3 \(read token=<redacted> first\)/);
    assert.ok(
      !lines.join('\n').includes('FAKELONGNOTESECRET987654'),
      'nor one past the cap',
    );
    const longNote = /long 4 \(([^)]*)\)/.exec(lines[1])[1];
    assert.ok(
      longNote.length <= 120,
      `a long note is cut to 120 characters, got ${longNote.length}`,
    );
    assert.ok(longNote.endsWith('…'), 'and says it was cut');
    assert.match(lines[1], /\| plain 5$/, 'the line after them is intact');
    assert.ok(
      lines[1].length < 400,
      `the whole line stays short, got ${lines[1].length}`,
    );
  });
});
