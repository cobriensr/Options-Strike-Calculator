import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serialize, serializeAll, writeOutputs } from '../lib/writer.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('text is masked as text', () => {
  assert.equal(
    serialize(
      'password=hunter2 and Authorization: Bearer abcdef0123456789abcdef',
    ),
    'password=<redacted> and Authorization: <redacted>',
  );
});

test('a JSON value is masked as a value, keys included, then stringified', () => {
  const out = serialize({
    note: 'token=hunter2',
    [`ghp_${'FAKEGITHUBTOKENKEY123456'}`]: 1,
    list: [{ pw: 'x' }],
  });
  assert.ok(out.endsWith('}\n'));
  const parsed = JSON.parse(out);
  assert.equal(parsed.note, 'token=<redacted>');
  assert.deepEqual(Object.keys(parsed), ['note', '<token>', 'list']);
});

test('a count under a key that says "tokens" survives: JSON is never masked as serialized text', () => {
  const value = {
    tokens: 987654321,
    totalTokens: 12,
    rows: [{ tokens: { input: 1, output: 2 } }],
  };
  assert.deepEqual(JSON.parse(serialize(value)), value);
});

test('anything that is neither text nor a JSON value is refused', () => {
  assert.throws(() => serialize(undefined), /text or a JSON value/);
  assert.throws(() => serialize(() => 1), /text or a JSON value/);
});

test('writeOutputs writes every file masked, and a bad value writes nothing at all', () => {
  const dir = mkdtempSync(join(tmpdir(), 'weekly-review-'));
  try {
    const out = join(dir, 'nested', 'out');
    const paths = writeOutputs(out, {
      'a.md': 'secret=FAKEAAAA1234',
      'b.json': { k: 'password: FAKEBBBB1234' },
    });
    assert.deepEqual(paths.map((p) => relative(out, p)).sort(), [
      'a.md',
      'b.json',
    ]);
    assert.equal(readFileSync(join(out, 'a.md'), 'utf8'), 'secret=<redacted>');
    assert.equal(
      JSON.parse(readFileSync(join(out, 'b.json'), 'utf8')).k,
      'password: <redacted>',
    );

    const never = join(dir, 'never');
    assert.throws(() =>
      writeOutputs(never, { 'ok.md': 'fine', 'bad.json': undefined }),
    );
    assert.equal(existsSync(never), false, 'nothing was created');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serializeAll maps every file through the same masking', () => {
  const out = serializeAll({
    'x.md': 'api_key=FAKECCCC1234',
    'y.json': ['token=FAKEDDDD1234'],
  });
  assert.equal(out['x.md'], 'api_key=<redacted>');
  assert.deepEqual(JSON.parse(out['y.json']), ['token=<redacted>']);
});

// A new output file cannot skip masking if nothing but the writer can create one.
const WRITES =
  /\b(writeFileSync|appendFileSync|writeFile|appendFile|createWriteStream|copyFileSync|copyFile|renameSync|rename|cpSync|openSync|truncateSync|mkdtempSync|symlinkSync)\s*\(/;

function sources(dir) {
  const found = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) found.push(...sources(path));
    else if (entry.endsWith('.mjs')) found.push(path);
  }
  return found;
}

test('writeFileSync and its relatives appear nowhere in the run path except lib/writer.mjs', () => {
  const files = [
    join(root, 'run.mjs'),
    ...sources(join(root, 'lib')),
    ...sources(join(root, 'signals')),
  ];
  assert.ok(files.length > 15, 'the scan found the run path');
  const offenders = [];
  for (const file of files) {
    const code = readFileSync(file, 'utf8')
      .split('\n')
      .filter(
        (line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'),
      )
      .join('\n');
    if (WRITES.test(code))
      offenders.push(relative(root, file).replaceAll('\\', '/'));
  }
  assert.deepEqual(offenders, ['lib/writer.mjs']);
});

test('run.mjs reaches the writer only through output.mjs', () => {
  const run = readFileSync(join(root, 'run.mjs'), 'utf8');
  const output = readFileSync(join(root, 'lib', 'output.mjs'), 'utf8');
  assert.match(run, /from '\.\/lib\/output\.mjs'/);
  assert.match(output, /from '\.\/writer\.mjs'/);
  assert.doesNotMatch(run, /node:fs/);
});
