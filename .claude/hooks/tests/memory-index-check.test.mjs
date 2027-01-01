// Case table for memory-index-check.mjs (PostToolUse on Edit, Write and Bash): which lines of the memory
// index it flags, what it remembers between calls, and that settings.json runs it. Design:
// docs/superpowers/specs/2026-12-31-memory-index-hook-design.md.
//
// Every case runs the hook as a child with a made-up payload, its own scratch memory folder and its own
// TEMP, TMP and TMPDIR, so none reads the real index or the real snapshot folder. A quiet assertion means
// something only when a snapshot is already there (a first call is quiet whatever the index holds), so
// those cases call once on a clean index first (`seed`).
//
// Run: node --test .claude/hooks/tests/memory-index-check.test.mjs, or plain `node <file>`.
// A copy of the hook can be tested: node <file> <path to the copy>.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const HOOK = process.argv[2] ?? join(here, '..', 'memory-index-check.mjs');
const SESSION = '11111111-1111-4111-8111-111111111111';

const root = mkdtempSync(join(tmpdir(), 'memory-index-check-'));
after(() => rmSync(root, { recursive: true, force: true }));

// ---- the scratch folder and the index in it ----

function scratch() {
  const dir = mkdtempSync(join(root, 'case-'));
  const project = join(dir, '.claude', 'projects', 'F--dev-example');
  const temp = join(dir, 'temp');
  mkdirSync(temp);
  return {
    dir,
    temp,
    snapshots: join(temp, 'claude-memory-index'),
    index: join(project, 'memory', 'MEMORY.md'),
    transcript: join(project, `${SESSION}.jsonl`),
    subagentTranscript: join(
      project,
      SESSION,
      'subagents',
      'agent-a1111111111111111.jsonl',
    ),
  };
}

const forward = (path) => path.replaceAll('\\', '/');
const backward = (path) => path.replaceAll('/', '\\');

function put(file, lines, eol = '\n') {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    ['# Memory Index', '', '## Projects', ...lines, ''].join(eol),
  );
}

const x = (n) => 'x'.repeat(n);
// n characters: ten outside the BMP (two UTF-16 units each), ten accented (two UTF-8 bytes each).
const mixed = (n) => '\u{1D11E}'.repeat(10) + 'é'.repeat(10) + x(n - 20);
const line = (slug, text) => `- [${slug}](project_${slug}.md) — ${text}`;

// ---- the calls ----

const edit = (s, path = s.index) => ({
  tool_name: 'Edit',
  tool_input: { file_path: path, old_string: 'a', new_string: 'b' },
  transcript_path: s.transcript,
});

const bash = (
  s,
  command = 'grep -c . MEMORY.md',
  transcript = s.transcript,
) => ({
  tool_name: 'Bash',
  tool_input: { command },
  transcript_path: transcript,
});

function childEnv(temp) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(temp|tmp|tmpdir)$/i.test(name),
    ),
  );
  return { ...env, TEMP: temp, TMP: temp, TMPDIR: temp };
}

function run(s, payload, nodeArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, HOOK], {
      env: childEnv(s.temp),
      timeout: 30_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {}); // a child may exit without reading
    child.stdin.end(
      typeof payload === 'string' ? payload : JSON.stringify(payload),
    );
  });
}

async function quiet(s, payload, nodeArgs) {
  assert.deepEqual(await run(s, payload, nodeArgs), {
    code: 0,
    stdout: '',
    stderr: '',
  });
}

// The context the hook added to the session.
async function said(s, payload, nodeArgs) {
  const r = await run(s, payload, nodeArgs);
  assert.deepEqual({ code: r.code, stderr: r.stderr }, { code: 0, stderr: '' });
  assert.ok(r.stdout, 'the hook said nothing');
  const { hookSpecificOutput } = JSON.parse(r.stdout);
  assert.equal(hookSpecificOutput.hookEventName, 'PostToolUse');
  return hookSpecificOutput.additionalContext;
}

// The lines it named, each as "slug (length)".
async function named(s, payload, nodeArgs) {
  const text = await said(s, payload, nodeArgs);
  return /after the dash: (.*?)\. If /.exec(text)[1].split(', ');
}

// A first call on an index with nothing long: it leaves the snapshot that later calls compare with.
async function seed(s, eol) {
  put(s.index, [line('short', 'open')], eol);
  await quiet(s, bash(s));
}

function snapshot(s) {
  const files = readdirSync(s.snapshots);
  assert.equal(files.length, 1, `one snapshot, got ${files.join(', ')}`);
  return join(s.snapshots, files[0]);
}

const saved = (s) => JSON.parse(readFileSync(snapshot(s), 'utf8'));

// ---- the cases ----

describe('memory-index-check', { concurrency: 4 }, () => {
  test('an Edit that makes a project line long is flagged, with the slug and length', async () => {
    const s = scratch();
    await seed(s);
    put(s.index, [line('gate-tiers', x(182))]);

    assert.equal(
      await said(s, edit(s)),
      "MEMORY.md: 1 project line is now over 150 characters after the dash: gate-tiers (182). If it is your project's, move the status into its topic file and rewrite the line as a short pointer: what's open, what waits on the owner, or a warning. Replace the text, don't add to it. If another session owns it, leave it.",
    );
  });

  test('only the new long lines are named, and two get the plural message', async () => {
    const s = scratch();
    const old = line('old', x(300));
    put(s.index, [old]);
    await quiet(s, bash(s));
    put(s.index, [old, line('one', x(151)), line('two', x(200))]);

    assert.equal(
      await said(s, edit(s)),
      "MEMORY.md: 2 project lines are now over 150 characters after the dash: one (151), two (200). If one is your project's, move the status into its topic file and rewrite the line as a short pointer: what's open, what waits on the owner, or a warning. Replace the text, don't add to it. If another session owns one, leave it.",
    );
  });

  for (const [name, eol] of [
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ]) {
    test(`${name}: 150 characters are quiet and 151 are flagged, non-ASCII ones counting one each`, async () => {
      const s = scratch();
      await seed(s, eol);

      put(s.index, [line('a', mixed(150))], eol);
      await quiet(s, edit(s));

      put(s.index, [line('a', mixed(151))], eol);
      assert.deepEqual(await named(s, edit(s)), ['a (151)']);
    });
  }

  test('a feedback line is never flagged, nor is one that links both a project and a feedback note', async () => {
    const s = scratch();
    await seed(s);
    const exempt = [
      `- [rule](feedback_rule.md) — ${x(300)}`,
      `- [a](project_a.md) · [rule](feedback_rule.md) — ${x(300)}`,
      `- **[rule](feedback_rule.md) · [b](project_b.md)** — ${x(300)}`,
      `- [c](project_c.md) — ${x(300)}; see [rule](feedback_rule.md)`,
    ];
    put(s.index, exempt);
    await quiet(s, edit(s));

    put(s.index, [...exempt, line('d', x(151))]);
    assert.deepEqual(await named(s, edit(s)), ['d (151)']);
  });

  test('only a list line that links a project note counts', async () => {
    const s = scratch();
    await seed(s);
    const others = [
      `- [topic](index_topic.md) — ${x(300)}`,
      `- [role](user_role.md) — ${x(300)}`,
      `- no link at all — ${x(300)}`,
      `See [a](project_a.md) — ${x(300)}`,
      `  - [b](project_b.md) — ${x(300)}`,
    ];
    put(s.index, others);
    await quiet(s, edit(s));

    put(s.index, [...others, line('c', x(151))]);
    assert.deepEqual(await named(s, edit(s)), ['c (151)']);
  });

  test('a line with several links is measured from the dash after the last of them', async () => {
    const s = scratch();
    await seed(s);
    const links =
      '- [first](project_first.md) · [a-second-link](project_second.md) —';

    put(s.index, [`${links} ${x(150)}`]);
    await quiet(s, edit(s));

    put(s.index, [`${links} ${x(151)}`]);
    assert.deepEqual(await named(s, edit(s)), ['first (151)']);

    // The slug is the project note's, whichever link comes first.
    put(s.index, [
      `- [role](user_role.md) · [stocks](project_stocks.md) — ${x(152)}`,
    ]);
    assert.deepEqual(await named(s, edit(s)), ['stocks (152)']);
  });

  test('a closing ** may sit between the link and the dash', async () => {
    const s = scratch();
    await seed(s);
    const bold = '- **[bold](project_bold.md)** —';

    put(s.index, [`${bold} ${x(150)}`]);
    await quiet(s, edit(s));

    put(s.index, [`${bold} ${x(151)}`]);
    assert.deepEqual(await named(s, edit(s)), ['bold (151)']);
  });

  test('a line with no dash after a link is measured from the end of its first link', async () => {
    const s = scratch();
    await seed(s);
    const second = '· [two](project_two.md) ';
    const noDash = (n) =>
      `- [one](project_one.md) ${second}${x(n - [...second].length)}`;

    put(s.index, [noDash(150)]);
    await quiet(s, edit(s));

    put(s.index, [noDash(151)]);
    assert.deepEqual(await named(s, edit(s)), ['one (151)']);
  });

  test('a dash late in the text does not move the start', async () => {
    const s = scratch();
    await seed(s);
    put(s.index, [`- [late](project_late.md) ${x(160)} — tail`]);

    assert.deepEqual(await named(s, edit(s)), ['late (167)']);

    // Nor does a later link with its own dash: the first one counts.
    put(s.index, [`- [a](project_a.md) — ${x(151)} [b](project_b.md) — tail`]);
    assert.deepEqual(await named(s, edit(s)), ['a (176)']);
  });

  test("a dash inside a link's title is ignored", async () => {
    const s = scratch();
    await seed(s);
    const titled = `- [a — b](project_ab.md) — ${x(150)}`;

    put(s.index, [titled]);
    await quiet(s, edit(s));

    put(s.index, [titled, `- [c — d](project_cd.md) ${x(151)}`]);
    assert.deepEqual(await named(s, edit(s)), ['c — d (151)']);
  });

  test('a first run with a long line already there is quiet, and saves the snapshot', async () => {
    const s = scratch();
    const long = line('old', x(200));
    put(s.index, [line('short', 'open'), long], '\r\n');

    await quiet(s, edit(s));

    const key = createHash('sha1')
      .update(forward(s.index).toLowerCase())
      .digest('hex')
      .slice(0, 12);
    assert.deepEqual(readdirSync(s.snapshots), [`${key}.json`]);
    assert.deepEqual(saved(s), [long]);
  });

  for (const [name, spell] of [
    ['backslashes', backward],
    ['forward slashes', forward],
  ]) {
    test(`a flagged Edit with its path in ${name}, then a Bash read, which is quiet`, async () => {
      const s = scratch();
      await seed(s);
      put(s.index, [line('a', x(151))]);

      assert.deepEqual(await named(s, edit(s, spell(s.index))), ['a (151)']);
      await quiet(s, bash(s));
    });
  }

  test('one index spelled in two cases has one snapshot', async () => {
    const s = scratch();
    // Two spellings of one project folder. Windows reads them as one file; Linux needs both written.
    const upper = s.index.replace('F--dev-example', 'F--Dev-Example');
    assert.notEqual(upper, s.index);
    const putBoth = (lines) => {
      put(s.index, lines);
      put(upper, lines);
    };
    putBoth([line('short', 'open')]);
    await quiet(s, bash(s));
    putBoth([line('a', x(151))]);

    assert.deepEqual(await named(s, edit(s, upper)), ['a (151)']);
    await quiet(s, bash(s));
  });

  test('turning the file from CRLF to LF, with nothing else changed, is quiet', async () => {
    const s = scratch();
    await seed(s, '\r\n');
    const lines = [line('a', x(151)), `- [b](project_b.md) ${x(151)}`];
    put(s.index, lines, '\r\n');
    assert.deepEqual(await named(s, edit(s)), ['a (151)', 'b (151)']);

    put(s.index, lines, '\n');
    await quiet(s, bash(s, "sed -i 's/\\r$//' MEMORY.md"));
  });

  for (const [name, transcript] of [
    ["a session's", (s) => s.transcript],
    ["a subagent's nested", (s) => s.subagentTranscript],
  ]) {
    test(`Bash through ${name} transcript path: a read is quiet, a write is flagged`, async () => {
      const s = scratch();
      await seed(s);
      const read = bash(s, 'grep x MEMORY.md', transcript(s));
      await quiet(s, read);

      put(s.index, [line('a', x(151))]);
      assert.deepEqual(
        await named(s, bash(s, "sed -i 's/open/x/' MEMORY.md", transcript(s))),
        ['a (151)'],
      );
    });
  }

  test('a home folder under another projects folder: Bash still finds the index', async () => {
    const s = scratch();
    const project = join(s.dir, 'projects', 'someone', '.claude', 'projects');
    const index = join(project, 'F--dev-example', 'memory', 'MEMORY.md');
    const call = bash(
      s,
      'grep -c . MEMORY.md',
      join(project, 'F--dev-example', `${SESSION}.jsonl`),
    );
    put(index, [line('short', 'open')]);
    await quiet(s, call);
    put(index, [line('a', x(151))]);

    assert.deepEqual(await named(s, call), ['a (151)']);
  });

  test('a long line is flagged once, and again when it changes and is still long', async () => {
    const s = scratch();
    await seed(s);
    const first = line('a', x(151));

    put(s.index, [first]);
    assert.deepEqual(await named(s, edit(s)), ['a (151)']);
    // Twice: the first quiet call must save the line again, or the second one flags it.
    await quiet(s, edit(s));
    await quiet(s, edit(s));

    put(s.index, [line('a', x(160))]);
    assert.deepEqual(await named(s, edit(s)), ['a (160)']);

    put(s.index, [line('a', 'short again')]);
    await quiet(s, edit(s));

    put(s.index, [first]);
    assert.deepEqual(await named(s, edit(s)), ['a (151)']);
  });

  test('Windows paths with backslashes work for a Write and for Bash', async () => {
    const s = scratch();
    await seed(s);

    put(s.index, [line('a', x(151))]);
    assert.deepEqual(
      await named(s, {
        tool_name: 'Write',
        tool_input: { file_path: backward(s.index), content: 'made up' },
        transcript_path: backward(s.transcript),
      }),
      ['a (151)'],
    );

    put(s.index, [line('a', x(152))]);
    assert.deepEqual(
      await named(
        s,
        bash(s, 'sed -i s/a/b/ MEMORY.md', backward(s.transcript)),
      ),
      ['a (152)'],
    );
  });

  test('another MEMORY.md outside a memory folder is left alone', async () => {
    const s = scratch();
    for (const folder of ['notes', 'old-memory']) {
      const other = join(s.dir, folder, 'MEMORY.md');
      put(other, [line('short', 'open')]);
      await quiet(s, edit(s, other));
      put(other, [line('a', x(151))]);
      await quiet(s, edit(s, other));
    }
  });

  test('a call that names no index, or is no Edit, Write or Bash, is left alone', async () => {
    const s = scratch();
    await seed(s);
    put(s.index, [line('a', x(151))]);

    await quiet(s, bash(s, 'echo "$HOME"'));
    await quiet(s, { ...edit(s), tool_name: 'Read' });

    assert.deepEqual(await named(s, bash(s)), ['a (151)']);
  });

  for (const [name, payload] of [
    ['empty stdin', () => ''],
    ['bad JSON', (s) => JSON.stringify(edit(s)).slice(0, -2)],
    ['a bare JSON string', () => '"MEMORY.md"'],
    [
      'an Edit with no tool_input',
      () => ({ tool_name: 'Edit', x: 'MEMORY.md' }),
    ],
    [
      'Bash with no transcript_path',
      () => ({ tool_name: 'Bash', tool_input: { command: 'cat MEMORY.md' } }),
    ],
    [
      'a transcript_path outside a projects folder',
      (s) => bash(s, 'cat MEMORY.md', join(s.dir, 'session.jsonl')),
    ],
  ]) {
    test(`${name}: exit 0 with no output`, async () => {
      const s = scratch();
      await seed(s);
      put(s.index, [line('a', x(151))]);

      await quiet(s, payload(s));
    });
  }

  test('no index file: exit 0 with no output, and the snapshot is kept', async () => {
    const s = scratch();
    await quiet(s, edit(s));
    await quiet(s, bash(s));

    const long = line('old', x(200));
    put(s.index, [long]);
    await quiet(s, edit(s));
    rmSync(s.index);
    await quiet(s, edit(s));

    assert.deepEqual(saved(s), [long]);
  });

  test('a snapshot folder that cannot be written: quiet until a save works again', async () => {
    const s = scratch();
    writeFileSync(s.snapshots, 'a file where the snapshot folder goes');
    put(s.index, [line('a', x(151))]);
    await quiet(s, edit(s));
    await quiet(s, edit(s));

    rmSync(s.snapshots);
    await quiet(s, edit(s));
    put(s.index, [line('a', x(152))]);
    assert.deepEqual(await named(s, edit(s)), ['a (152)']);
  });

  test('a save that fails leaves the old snapshot in use, and no temporary file', async () => {
    const s = scratch();
    await seed(s);
    put(s.index, [line('a', x(151))]);
    // Every rename in the child fails, as over a locked snapshot.
    const noRename = [
      '--import',
      `data:text/javascript,${encodeURIComponent(
        "import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';" +
          "fs.renameSync = () => { throw new Error('made to fail'); }; syncBuiltinESMExports();",
      )}`,
    ];

    assert.deepEqual(await named(s, edit(s), noRename), ['a (151)']);
    assert.deepEqual(await named(s, edit(s), noRename), ['a (151)']);
    assert.deepEqual(saved(s), []);
  });

  test('a snapshot that cannot be used is replaced, and the next new long line is flagged', async () => {
    const s = scratch();
    await seed(s);
    const file = snapshot(s);
    const long = line('a', x(151));
    put(s.index, [long]);

    for (const damaged of ['[cut off', '', '{"lines":[]}', '"lines"', 'null']) {
      writeFileSync(file, damaged);
      await quiet(s, edit(s));
      assert.deepEqual(saved(s), [long], `after ${damaged || 'an empty file'}`);
    }

    put(s.index, [long, line('b', x(151))]);
    assert.deepEqual(await named(s, edit(s)), ['b (151)']);
  });

  test('settings.json runs the hook after an Edit, a Write and a Bash command that names the index', () => {
    const settings = JSON.parse(
      readFileSync(join(here, '..', '..', 'settings.json'), 'utf8'),
    );
    const groups = settings.hooks.PostToolUse.filter((g) =>
      g.hooks.some((h) => h.command.includes('/hooks/memory-index-check.mjs')),
    );
    const command =
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/memory-index-check.mjs"';

    assert.deepEqual(
      groups,
      [
        ['Edit', 'Edit(//**/memory/MEMORY.md)'],
        ['Write', 'Write(//**/memory/MEMORY.md)'],
        ['Bash', 'Bash(*MEMORY.md*)'],
      ].map(([matcher, filter]) => ({
        matcher,
        hooks: [{ type: 'command', command, if: filter, timeout: 30 }],
      })),
    );
  });
});
