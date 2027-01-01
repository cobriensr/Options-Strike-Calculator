// Tests for .claude/scripts/lsp-watch-fix/: the add-on that turns the endless
// `rename` event Node sends a watcher whose folder is deleted (nodejs/node#61398,
// Windows only) into the one EPERM error it should be.
// Every watcher runs in a child process with a limit of its own, in a temp
// folder of made-up names. The add-on is loaded the way the plugin loads it,
// from the NODE_OPTIONS in .lsp.json. Neither CI nor the gate runs this file.
// Run: node --test .claude/scripts/tests/watch-fix.test.mjs
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const market = join(here, '..', 'lsp-watch-fix');
const plugin = join(market, 'typescript-lsp-watch-fix');

const CHILD_LIMIT_MS = 15_000;
const onWindows = {
  skip: process.platform !== 'win32' && 'the bug is on Windows only',
};

const json = (...parts) => JSON.parse(readFileSync(join(...parts), 'utf8'));

/** The server's NODE_OPTIONS, filled in as Claude Code does: forward slashes. */
const nodeOptions = () =>
  json(plugin, '.lsp.json').typescript.env.NODE_OPTIONS.replaceAll(
    '${CLAUDE_PLUGIN_ROOT}',
    plugin.replaceAll('\\', '/'),
  );

const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/**
 * A temp folder holding `gone/`, with a file in a subfolder of its own unless
 * `bare`. Windows can report a `change` for that subfolder at any later time, so
 * a case that counts events exactly needs a bare one.
 */
function temp({ bare = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'watch-fix-test-'));
  scratch.push(root);
  const folder = join(root, 'gone');
  mkdirSync(folder);
  if (!bare) {
    mkdirSync(join(folder, 'sub'));
    writeFileSync(join(folder, 'sub', 'a.txt'), 'made up');
  }
  return { root, folder };
}

const remove = (folder) => ['rmSync', folder, { recursive: true }];

/** The name Node puts in the event for a deleted folder. */
const named = (folder) => `\\\\?\\${folder}`;

/**
 * Runs in the child, and reaches `node -e` as text, so it uses nothing from this
 * file. It watches `job.target`, makes each step's calls at once with a pause
 * after the step, waits `job.quietMs` and prints what the watcher said.
 */
async function child(job) {
  const path = require('node:path');
  const fs = require('node:fs');
  // Ends the child even if the test process is gone and nothing else would.
  setTimeout(() => process.exit(3), job.limitMs).unref();
  process.chdir(job.cwd);
  const said = {
    on: [],
    listener: [],
    errors: [],
    total: 0,
    full: 0,
    afterError: 0,
    closed: false,
  };
  let step = 0;
  const keep = (list) => (kind, name) => {
    if (list.length < 50)
      list.push([step, kind, name === null ? null : String(name)]);
  };
  // JSON carries neither a Buffer nor a URL: a Buffer arrives as { type, data },
  // and the test sends a URL as { type: 'URL', href }.
  const revive = (v) => {
    if (v?.type === 'Buffer') return Buffer.from(v.data);
    return v?.type === 'URL' ? new URL(v.href) : v;
  };

  const reached =
    job.reach === 'import' ? await import('node:fs') : require(job.reach);
  const args = [revive(job.target)];
  if (job.options !== undefined) args.push(job.options);
  if (job.listener) args.push(keep(said.listener));
  const watcher = reached.watch(...args);
  watcher.on('change', keep(said.on));
  watcher.on('change', (kind, name) => {
    said.total += 1;
    if (name !== null && path.isAbsolute(String(name))) said.full += 1;
    if (said.errors.length > 0) said.afterError += 1;
  });
  watcher.on('error', ({ code, syscall, filename }) =>
    said.errors.push({ code, syscall, filename }),
  );
  watcher.on('close', () => {
    said.closed = true;
  });

  const call = ([name, ...rest]) => {
    const values = rest.map(revive);
    if (name === 'emit') watcher.emit(...values);
    else if (name === 'chdir') process.chdir(...values);
    else fs[name](...values);
  };
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));
  await pause(50);
  for (const calls of job.steps) {
    step += 1;
    calls.forEach(call);
    await pause(job.pauseMs);
  }
  await pause(job.quietMs);
  console.log(JSON.stringify(said));
  watcher.close();
}

/** One child's report. `fix: false` leaves the add-on out. */
function run(job, { fix = true } = {}) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  if (fix) env.NODE_OPTIONS = nodeOptions();
  const whole = {
    reach: 'node:fs',
    steps: [],
    pauseMs: 100,
    quietMs: 500,
    limitMs: CHILD_LIMIT_MS,
    ...job,
  };
  const code = `(${child})(JSON.parse(process.argv[1]))`;
  return new Promise((done, fail) => {
    execFile(
      process.execPath,
      ['-e', code, JSON.stringify(whole)],
      { env, timeout: CHILD_LIMIT_MS, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => {
        if (error) fail(new Error(`child failed: ${error.message}\n${stderr}`));
        else done(JSON.parse(stdout));
      },
    );
  });
}

const codes = (said) => said.errors.map((error) => error.code);

/** One EPERM, no event naming a folder in full, and nothing after the error. */
function assertOneEperm(said) {
  assert.deepEqual(codes(said), ['EPERM']);
  assert.equal(said.full, 0, 'the false event reached the listeners');
  assert.equal(said.afterError, 0, 'events went on after the error');
  assert.equal(said.closed, true, 'the watcher is still open');
}

test('the manifests name each other, and the file in .lsp.json exists', () => {
  const [entry] = json(market, '.claude-plugin', 'marketplace.json').plugins;
  assert.equal(resolve(market, entry.source), plugin);
  assert.equal(json(plugin, '.claude-plugin', 'plugin.json').name, entry.name);
  // The path may be quoted (a space in it needs that), and only then holds one.
  const found = /^--require (?:"([^"]+)"|([^" ]+))$/.exec(nodeOptions());
  assert.ok(found, `not one --require of one file: ${nodeOptions()}`);
  const file = found[1] ?? found[2];
  assert.ok(existsSync(file), `no file at ${file}`);
});

test(
  'without the add-on, a deleted folder floods its watcher',
  onWindows,
  async () => {
    const { root, folder } = temp();
    const said = await run(
      { cwd: root, target: folder, pauseMs: 0, steps: [[remove(folder)]] },
      { fix: false },
    );
    assert.equal(existsSync(folder), false);
    assert.ok(
      said.total > 1000,
      `${said.total} events in half a second: Node has fixed nodejs/node#61398, ` +
        'so the add-on can go (.claude/README.md, "TypeScript watch fix")',
    );
  },
);

describe('with the add-on', { ...onWindows, concurrency: 4 }, () => {
  for (const recursive of [false, true]) {
    test(`a deleted folder gives one EPERM, recursive ${recursive}`, async () => {
      const { root, folder } = temp();
      const said = await run({
        cwd: root,
        target: folder,
        options: { recursive },
        listener: true,
        steps: [[remove(folder)]],
      });
      assertOneEperm(said);
      assert.deepEqual(said.listener, said.on);
      assert.deepEqual(said.errors, [
        { code: 'EPERM', syscall: 'watch', filename: folder },
      ]);
    });
  }

  const pathForms = {
    'with forward slashes': (folder) => folder.replaceAll('\\', '/'),
    'with a trailing slash': (folder) => `${folder}${sep}`,
    'in another case': (folder) => folder.toUpperCase(),
  };
  for (const [form, write] of Object.entries(pathForms)) {
    test(`a deleted folder watched by a path ${form} gives one EPERM`, async () => {
      const { root, folder } = temp();
      const target = write(folder);
      assert.notEqual(target, folder);
      const said = await run({
        cwd: root,
        target,
        steps: [[remove(folder)]],
      });
      assertOneEperm(said);
    });
  }

  test('a relative path is resolved when the watch starts', async () => {
    const { root, folder } = temp();
    mkdirSync(join(root, 'elsewhere'));
    const said = await run({
      cwd: root,
      target: 'gone',
      steps: [[['chdir', 'elsewhere']], [remove(folder)]],
    });
    assertOneEperm(said);
  });

  test('a folder deleted and made again at once gives one EPERM', async () => {
    const { root, folder } = temp();
    const said = await run({
      cwd: root,
      target: folder,
      steps: [[remove(folder), ['mkdirSync', folder]]],
    });
    assertOneEperm(said);
    assert.equal(existsSync(folder), true);
  });

  const namesake = 'gone/gone';
  const namesakes = {
    made: [['mkdirSync', namesake]],
    'made again at once': [
      ['mkdirSync', namesake],
      ['rmdirSync', namesake],
      ['mkdirSync', namesake],
    ],
  };
  for (const [what, calls] of Object.entries(namesakes)) {
    test(`a child folder named like the watched one, ${what}: no error`, async () => {
      const { root, folder } = temp();
      const said = await run({ cwd: root, target: folder, steps: [calls] });
      assert.deepEqual(said.errors, []);
      assert.equal(said.closed, false);
      assert.ok(
        said.on.some(([, kind, file]) => kind === 'rename' && file === 'gone'),
        'no event named the child',
      );
    });
  }

  const changes = [
    [['writeFileSync', 'gone/new.txt', 'one']],
    [['appendFileSync', 'gone/new.txt', 'two']],
    [['renameSync', 'gone/new.txt', 'gone/renamed.txt']],
    [['unlinkSync', 'gone/renamed.txt']],
    [['rmSync', 'gone/sub', { recursive: true }]],
  ];
  /**
   * Each step's events, sorted and without repeats: Windows may send a `change`
   * twice, and two events of one step in either order. An event starts with its
   * step, so the sort keeps the steps apart. The subfolder's own `change` is
   * left out: Windows sends that one when it gets round to it.
   */
  const distinct = (said) => {
    const events = said.on.filter(
      ([, kind, name]) => !(kind === 'change' && name === 'sub'),
    );
    return [...new Set(events.map((event) => JSON.stringify(event)))].sort();
  };
  for (const options of [
    { recursive: false },
    { recursive: true },
    { encoding: 'buffer' },
  ]) {
    test(`ordinary changes come through as without it, ${JSON.stringify(options)}`, async () => {
      const both = [];
      for (const fix of [true, false]) {
        const { root, folder } = temp();
        const said = await run(
          {
            cwd: root,
            target: folder,
            options,
            steps: changes,
            pauseMs: 150,
          },
          { fix },
        );
        assert.deepEqual(said.errors, []);
        both.push(distinct(said));
      }
      const [withIt, without] = both;
      assert.deepEqual(withIt, without);
      const steps = new Set(without.map((event) => JSON.parse(event)[0]));
      assert.equal(steps.size, changes.length, 'a step gave no event');
    });
  }

  // TypeScript watches a file with a watcher on the file, which has no such bug:
  // it names the file, not the folder's full path, and Node sends its own error.
  test('a watched file whose folder is deleted: the same as without it', async () => {
    const both = [];
    for (const fix of [true, false]) {
      const { root, folder } = temp();
      const parent = join(folder, 'sub');
      const said = await run(
        {
          cwd: root,
          target: join(parent, 'a.txt'),
          options: { persistent: true, recursive: false },
          listener: true,
          steps: [[remove(parent)]],
          pauseMs: 150,
        },
        { fix },
      );
      const { errors, closed } = said;
      both.push({ events: distinct(said), errors, closed });
    }
    const [withIt, without] = both;
    assert.deepEqual(withIt, without);
    assert.ok(
      without.events.includes('[1,"rename","a.txt"]'),
      'no rename seen',
    );
    assert.deepEqual(codes(without), ['EPERM']);
  });

  test('a removed junction to a folder that still exists: no error', async () => {
    const { root, folder } = temp();
    const link = join(root, 'link');
    symlinkSync(folder, link, 'junction');
    const said = await run({
      cwd: root,
      target: link,
      steps: [
        [['rmdirSync', link]],
        [['writeFileSync', join(folder, 'later.txt'), 'made up']],
      ],
    });
    assert.equal(existsSync(link), false);
    assert.deepEqual(said.errors, []);
    assert.equal(said.closed, false);
    assert.ok(
      said.on.some(([step, , file]) => step === 2 && file === 'later.txt'),
      'the watcher no longer sees the folder',
    );
  });

  const ways = {
    'a path alone': {},
    'a listener': { listener: true },
    options: { options: { persistent: true } },
    'options and a listener': {
      options: { recursive: true },
      listener: true,
    },
    'an encoding and a listener': { options: 'utf8', listener: true },
    'a Buffer for the path': { as: (folder) => Buffer.from(folder) },
    'a URL for the path': {
      as: (folder) => ({ type: 'URL', href: pathToFileURL(folder).href }),
    },
  };
  for (const [way, { as = String, ...job }] of Object.entries(ways)) {
    test(`fs.watch called with ${way}`, async () => {
      const { root, folder } = temp();
      const said = await run({
        cwd: root,
        target: as(folder),
        steps: [[remove(folder)]],
        ...job,
      });
      assertOneEperm(said);
      if (job.listener) assert.deepEqual(said.listener, said.on);
    });
  }

  // Node names a network folder `\\?\UNC\host\share\…`, unlike a drive's.
  const shared = (dir) => `\\\\localhost\\${dir[0]}$${dir.slice(2)}`;
  const noShare =
    process.platform === 'win32' && !existsSync(shared(tmpdir()))
      ? 'no admin share reaches the temp folder here'
      : false;
  test(
    'a deleted folder watched by a network path gives one EPERM',
    {
      skip: noShare,
    },
    async () => {
      const { root, folder } = temp();
      const said = await run({
        cwd: root,
        target: shared(folder),
        // An empty step first: the share takes a moment to start watching.
        steps: [[], [remove(folder)]],
        pauseMs: 200,
      });
      assertOneEperm(said);
    },
  );

  for (const reach of ['fs', 'node:fs', 'import']) {
    test(`fs.watch reached through ${reach}`, async () => {
      const { root, folder } = temp();
      const said = await run({
        cwd: root,
        target: folder,
        reach,
        steps: [[remove(folder)]],
      });
      assertOneEperm(said);
    });
  }

  // Made-up events, for the parts of the match no real folder can reach.
  test('only a full-path rename of the watched folder is replaced', async () => {
    const { root, folder } = temp({ bare: true });
    const full = named(folder);
    const passed = [
      ['change', 'change', full],
      ['change', 'rename', `${full}-other`],
      ['change', 'rename', `${full}\\gone`],
      ['change', 'rename', 'gone'],
      ['change', 'rename', null],
      ['change', 'rename', Buffer.from(full)],
    ];
    const said = await run({
      cwd: root,
      target: folder,
      steps: [
        passed.map((event) => ['emit', ...event]),
        [['emit', 'made-up', 'rename', full]],
      ],
    });
    assert.deepEqual(said.errors, []);
    assert.equal(said.total, passed.length);
    assert.equal(said.closed, false);
  });

  const spellings = {
    'as Node writes it': (folder) => named(folder),
    'without the \\\\?\\ prefix': (folder) => folder,
    'with forward slashes': (folder) => folder.replaceAll('\\', '/'),
    'with a trailing slash': (folder) => `${folder}\\`,
    'in another case': (folder) => named(folder).toUpperCase(),
  };
  for (const [spelling, write] of Object.entries(spellings)) {
    test(`the folder's name ${spelling} is replaced, once`, async () => {
      const { root, folder } = temp({ bare: true });
      const event = ['emit', 'change', 'rename', write(folder)];
      const said = await run({
        cwd: root,
        target: folder,
        steps: [[event], [event]],
      });
      assert.deepEqual(codes(said), ['EPERM']);
      assert.equal(said.closed, true);
      // The second one passes: the real emit is back.
      assert.deepEqual(
        said.on.map(([step]) => step),
        [2],
      );
    });
  }
});
