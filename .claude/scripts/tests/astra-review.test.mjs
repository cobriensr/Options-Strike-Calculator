// Tests for .claude/scripts/astra-review.mjs, run as a child process against small git repos in a temp folder.
// Their PATH holds only the stand-ins for `codex` and `claude` and the folder of Git (Node is started by its full
// path), so the real programs can't be found and no test reaches OpenAI or Anthropic.
// Run: node --test .claude/scripts/tests/astra-review.test.mjs
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, '..', 'astra-review.mjs');
const WIN = process.platform === 'win32';

const scratch = mkdtempSync(join(tmpdir(), 'astra-test-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));

let counter = 0;
const fresh = (label) => {
  const dir = join(scratch, `${label}-${(counter += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

// --- the world the script runs in ------------------------------------------------------------------------------------

const home = fresh('home');
const programData = fresh('programdata'); // stands in for Windows' ProgramData
const gitConfig = join(home, 'gitconfig');
writeFileSync(gitConfig, '');

/** The folder that holds Git: its own on Windows; elsewhere a private one, as /usr/bin may hold the real programs. */
function gitFolder() {
  const found = process.env.PATH.split(delimiter)
    .map((dir) => join(dir, WIN ? 'git.exe' : 'git'))
    .find((file) => existsSync(file));
  assert.ok(found, 'git is not on PATH');
  if (WIN) return dirname(found);
  const dir = fresh('git');
  symlinkSync(found, join(dir, 'git'));
  return dir;
}
const GIT_DIR = gitFolder();

const envFor = (bin, temp) => ({
  PATH: [bin, GIT_DIR].join(delimiter),
  HOME: home,
  USERPROFILE: home,
  TEMP: temp,
  TMP: temp,
  TMPDIR: temp,
  GIT_CONFIG_GLOBAL: gitConfig,
  GIT_CONFIG_NOSYSTEM: '1',
  ...(WIN && {
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ProgramData: programData,
  }),
});

function git(dir, ...args) {
  const result = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: envFor(GIT_DIR, scratch),
  });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

function commit(dir, message, files) {
  write(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/** A made-up repo on branch `work`, with `origin/main` at its first commit, which holds `base`. */
function repo(base = {}) {
  const dir = fresh('repo');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test Author');
  git(dir, 'config', 'user.email', 'author@example.com');
  git(dir, 'config', 'core.autocrlf', 'false');
  commit(dir, 'chore: Start', {
    '.gitignore': '.env.local\ndocs/tmp/\n',
    'README.md': 'A made-up repo.\n',
    ...base,
  });
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(dir, 'switch', '-q', '-c', 'work');
  return dir;
}

/** A repo with one change on `work`, ready for a `diff` run. */
function changedRepo(message = 'feat(a): Add the sum') {
  const dir = repo();
  commit(dir, message, { 'src/a.ts': 'export const sum = 1;\n' });
  return dir;
}

// --- the stand-ins ---------------------------------------------------------------------------------------------------

/** Both stand-in programs. It runs inside them, so it may use only what it requires itself. */
function standIn(role, bin) {
  const fs = require('node:fs');
  const path = require('node:path');
  const args = process.argv.slice(2);
  const plan = JSON.parse(
    fs.readFileSync(path.join(bin, `${role}.json`), 'utf8'),
  );
  if (args[0] === '--version') {
    if (plan.version) console.log(`codex-cli ${plan.version}`);
    else {
      process.stderr.write('cannot start');
      process.exitCode = 1;
    }
    return;
  }
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => (input += chunk));
  process.stdin.on('end', () => {
    const seen = path.join(bin, `${role}-seen.json`);
    fs.writeFileSync(
      `${seen}.part`,
      JSON.stringify({
        args,
        pid: process.pid,
        cwd: process.cwd(),
        entries: fs.readdirSync(process.cwd()),
        effort: process.env.CLAUDE_CODE_EFFORT_LEVEL ?? null,
        input,
      }),
    );
    fs.renameSync(`${seen}.part`, seen);
    const answer = () => {
      if (role === 'codex') {
        // A string goes out as it is, so that a plan can hold a line that isn't an event.
        for (const event of plan.events)
          process.stdout.write(
            `${typeof event === 'string' ? event : JSON.stringify(event)}\n`,
          );
        const out = args[args.indexOf('--output-last-message') + 1];
        // A folder where the answer should be: something the script doesn't expect.
        if (plan.answerIsFolder) fs.mkdirSync(out);
        else if (plan.answer !== null) fs.writeFileSync(out, plan.answer);
      } else process.stdout.write(plan.answer);
      process.stderr.write(plan.stderr);
      process.exitCode = plan.exit;
      // A hang ends by itself, and leaves a mark that shows nothing stopped it.
      if (plan.hang)
        setTimeout(
          () => fs.writeFileSync(path.join(bin, `${role}-survived`), ''),
          30_000,
        );
    };
    const until = Date.now() + 20_000;
    const waitFor = () =>
      plan.waitFor &&
      !fs.existsSync(path.join(bin, plan.waitFor)) &&
      Date.now() < until
        ? setTimeout(waitFor, 20)
        : answer();
    waitFor();
  });
}

function program(bin, script, name) {
  write(bin, {
    [script]: `(${standIn})(${JSON.stringify(name)}, ${JSON.stringify(bin)});\n`,
  });
  if (WIN) {
    write(bin, {
      [`${name}.cmd`]: `@"${process.execPath}" "%~dp0${script.replaceAll('/', '\\')}" %*\r\n`,
    });
    return;
  }
  write(bin, {
    [name]: `#!/bin/sh\nexec "${process.execPath}" "${join(bin, script)}" "$@"\n`,
  });
  chmodSync(join(bin, name), 0o755);
}

const item = (type, more = {}, event = 'item.completed') => ({
  type: event,
  item: { id: `item_${(counter += 1)}`, type, ...more },
});
const COMPLETED = {
  type: 'turn.completed',
  usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 },
};
const GOOD_EVENTS = [
  { type: 'thread.started' },
  { type: 'turn.started' },
  item('reasoning', { text: 'thinking' }),
  item('agent_message', { text: 'done' }),
  COMPLETED,
];
const turnFailed = (message) => [
  { type: 'turn.started' },
  { type: 'error', message },
  { type: 'turn.failed', error: { message } },
];
const USAGE_LIMIT =
  'You’ve hit your usage limit. Upgrade to Pro, or try again at Dec 30th, 2026 2:59 AM.';

const finding = (...words) =>
  words
    .map(
      (word, i) =>
        `### Finding ${i + 1}\n\n1. ${word}.ts:1\n2. The ${word} case is wrong.\n`,
    )
    .join('\n');

/** A stand-in bin folder. `null` leaves that program out. */
function standins({ codex, claude } = {}) {
  const bin = fresh('bin');
  if (codex !== null) {
    write(bin, {
      'codex.json': JSON.stringify({
        version: '0.180.0',
        events: GOOD_EVENTS,
        answer: finding('alpha'),
        stderr: '',
        exit: 0,
        ...codex,
      }),
    });
    program(bin, 'node_modules/@openai/codex/bin/codex.js', 'codex');
  }
  if (claude !== null) {
    write(bin, {
      'claude.json': JSON.stringify({
        answer: finding('beta'),
        stderr: '',
        exit: 0,
        ...claude,
      }),
    });
    program(bin, 'claude.js', 'claude');
  }
  return bin;
}

const seen = (bin, role) => {
  const file = join(bin, `${role}-seen.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
};

/** Run the script in `dir`. */
function run(dir, args, { bin = standins(), env = {} } = {}) {
  const temp = fresh('temp');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: dir,
      env: { ...envFor(bin, temp), ...env },
      timeout: 90_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c));
    child.on('error', reject);
    child.on('close', (status) => {
      const [id, line] = stdout.split('\n');
      resolve({
        status,
        stdout,
        stderr,
        id,
        line,
        temp,
        bin,
        list: stdout.slice(stdout.indexOf('\n\n') + 2),
        sent: seen(bin, 'codex')?.input,
      });
    });
  });
}

const astraDir = (dir) => join(dir, 'docs', 'tmp', 'astra');
const logOf = (dir) => {
  const file = join(astraDir(dir), 'runs.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
};

const expectRan = (r) => {
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.line, /^ran: /);
};
const expectDidNotRun = (r, reason) => {
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.ok(
    r.line.startsWith(`did-not-run: ${reason}`),
    `${r.line} is not ${reason}`,
  );
};
const nothingSent = (bin) => {
  assert.equal(seen(bin, 'codex'), null, 'codex was sent a text');
  assert.equal(seen(bin, 'claude'), null, 'claude was sent a text');
};
/** A path the private-content scan must stop: this user's, built here so that no file holds it. */
const homePath = () => ['', 'home', userInfo().username, 'notes'].join('/');

/** The script's own files, as `fullDisk` names them. */
const RUN_LOG = /runs\.jsonl$/;
const RAW_LOG = /\.codex\.jsonl$/;
const LIST = /-[0-9a-f]{4}\.md$/;
const LIST_OR_RAW = /-[0-9a-f]{4}(\.md|\.raw\.txt)$/;

/**
 * The environment in which every write to a path that matches `pattern` fails in the script's process, as on a full
 * disk. The stand-ins load it too, so a pattern must name the script's files only.
 */
function fullDisk(pattern) {
  const file = join(fresh('fault'), 'full-disk.cjs');
  writeFileSync(
    file,
    `const fs = require('node:fs');
for (const name of ['writeFileSync', 'appendFileSync']) {
  const real = fs[name];
  fs[name] = (path, ...rest) => {
    if (${pattern}.test(String(path)))
      throw Object.assign(new Error('made up: disk full'), { code: 'ENOSPC' });
    return real(path, ...rest);
  };
}
require('node:module').syncBuiltinESMExports();
`,
  );
  return { NODE_OPTIONS: `--require "${file.replaceAll('\\', '/')}"` };
}

/**
 * The claims printed for made-up findings, in the order given. Each finding holds its own `f<n>.ts`, by which the
 * shuffled list is put back in order. One that starts with ':' is the rest of the heading line.
 */
async function claimsFor(...findings) {
  const answer = findings
    .map(
      (body, i) =>
        `### Finding ${i + 1}${body.startsWith(':') ? '' : '\n\n'}${body}\n`,
    )
    .join('\n');
  const bin = standins({
    codex: { answer },
    claude: { answer: 'NO FINDINGS' },
  });
  const r = await run(changedRepo(), ['diff'], { bin });
  expectRan(r);
  const claims = r.list
    .split(/^### Claim \d+\n\n/m)
    .slice(1)
    .map((claim) => claim.trimEnd());
  return findings.map((_, i) => claims.find((c) => c.includes(`f${i}.ts`)));
}

const md = (...rows) => rows.join('\n');

/** How both prompts ask for a finding, with what each says after its first three labels. */
const asked = (where, problem, example) =>
  md(
    'Start each finding with a line "### Finding N". Under it, write these four parts in this order. Each is its own paragraph and starts with its label exactly as written here:',
    '',
    `**Where:** ${where}`,
    '',
    `**Problem:** ${problem}`,
    '',
    `**Example:** ${example}`,
    '',
    '**Confidence:** high, medium or low, and nothing else.',
    '',
    'If you find nothing, answer with the single line NO FINDINGS.',
  );

// --- reading the text that was sent ----------------------------------------------------------------------------------

const HEADINGS = [
  'Commit messages',
  'Diff of the source files',
  'Changed source files, after the change',
  'Diff of the tests',
  'Diff of the docs',
  'Files the changed source files import',
  "The project's rules: CLAUDE.md",
  'Files the document names',
  'Not included',
];

/** The text under the heading `# title`, up to the next known heading; '' when there is no such part. */
function part(text, title) {
  const at = text.indexOf(`\n# ${title}\n`);
  if (at === -1) return '';
  const next = HEADINGS.map((h) => text.indexOf(`\n# ${h}\n`, at + 1)).filter(
    (i) => i > at,
  );
  return text.slice(at, next.length > 0 ? Math.min(...next) : text.length);
}

const filesIn = (text) => [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
const numbered = (lines, from = 1) =>
  lines.map((line, i) => `${from + i}\t${line}`).join('\n');
/** `count` lines of about `width` characters, each one `// <label> <n> ....`. */
const filler = (label, count, width) =>
  Array.from({ length: count }, (_, i) =>
    `// ${label} ${i + 1} `.padEnd(width, '.'),
  );

describe('astra-review', { concurrency: 4 }, () => {
  test('the test PATH cannot reach the real codex or claude', async () => {
    const names = ['codex', 'claude'].flatMap((n) =>
      ['', '.exe', '.cmd', '.bat', '.ps1'].map((ext) => n + ext),
    );
    for (const name of names)
      assert.ok(!existsSync(join(GIT_DIR, name)), `${name} is beside git`);
    const bin = standins({ codex: null, claude: null });
    const r = await run(changedRepo(), ['diff'], { bin });
    expectDidNotRun(r, 'not-installed');
  });

  test('both readers get the same text with the flags of the design, and the list is saved', async () => {
    const dir = changedRepo();
    const r = await run(dir, ['diff'], {
      env: { CLAUDE_CODE_EFFORT_LEVEL: 'max' },
    });
    expectRan(r);
    const codex = seen(r.bin, 'codex');
    const claude = seen(r.bin, 'claude');
    assert.equal(codex.input, claude.input);
    const prompt = readFileSync(
      join(here, '..', 'astra-review', 'diff.md'),
      'utf8',
    );
    assert.ok(codex.input.startsWith(prompt.trimEnd()));
    // The design's extra block, between the first paragraph and the rules.
    assert.ok(
      codex.input.includes(
        md(
          'or restarts.',
          '',
          'Cases that have broken this repo before:',
          '- The clock: pre-open, the close, after midnight ET, a half day, a holiday, the Monday after a weekend, the UTC/ET/CT gap.',
          '- Data: an empty, partial or replayed table; a NULL column; a duplicate row.',
          '- Delivery: a stale cache, a retry, two open tabs, a failed upstream call.',
          '- Access: a public visitor, a guest key or the owner.',
          '',
          'Rules:',
          '',
        ),
      ),
    );
    assert.ok(
      codex.input.includes(
        asked(
          'the file and line.',
          'what is wrong, in one or two sentences. If it depends on code that is not included, say so here.',
          'a concrete input or sequence of events, and the wrong result it produces.',
        ),
      ),
    );

    const cd = codex.args[codex.args.indexOf('--cd') + 1];
    const out = codex.args[codex.args.indexOf('--output-last-message') + 1];
    assert.deepEqual(codex.args, [
      ...['exec', '--model', 'gpt-6.3-astra', '--effort', 'high'],
      ...['--sandbox', 'read-only', '-c', 'windows.sandbox="unelevated"'],
      ...['-c', 'approval_policy="never"'],
      ...[
        'shell_tool',
        'unified_exec',
        'apps',
        'plugins',
        'remote_plugin',
        'view_image',
        'browser_use',
        'browser_use_external',
        'in_app_browser',
        'computer_use',
        'image_generation',
      ].flatMap((feature) => ['--disable', feature]),
      ...['--web-search', 'disabled', '--no-subagents', '--ephemeral'],
      ...['--ignore-user-config', '-c', 'skills.include_instructions=false'],
      ...['--skip-git-repo-check', '--json'],
      ...['--cd', cd, '--output-last-message', out, '-'],
    ]);
    assert.deepEqual(claude.args, [
      ...['-p', '--safe-mode', '--model', 'claude-opus-5-6'],
      ...['--effort', 'high', '--tools', '', '--no-session-persistence'],
    ]);
    assert.equal(claude.effort, null);
    assert.deepEqual(codex.entries, []);
    assert.deepEqual(claude.entries, []);
    assert.notEqual(codex.cwd, claude.cwd);
    assert.deepEqual(readdirSync(r.temp), [], 'a temp folder was left behind');

    assert.match(r.id, /^\d{8}-\d{6}-[0-9a-f]{4}$/);
    assert.equal(
      readFileSync(join(astraDir(dir), `${r.id}.md`), 'utf8'),
      r.list,
    );
    assert.deepEqual(readdirSync(astraDir(dir)).sort(), [
      `${r.id}.md`,
      `${r.id}.raw.txt`,
      'runs.jsonl',
    ]);
    const [entry] = logOf(dir);
    assert.equal(entry.kind, 'run');
    assert.equal(entry.id, r.id);
    assert.equal(entry.type, 'diff');
    assert.equal(entry.target, 'work');
    assert.equal(entry.test, false);
    assert.equal(entry.state, 'ran');
    assert.equal(entry.commits.head, git(dir, 'rev-parse', 'HEAD'));
    assert.equal(entry.commits.base, git(dir, 'rev-parse', 'origin/main'));
    assert.equal(entry.astra.state, 'ran');
    assert.equal(entry.claude.state, 'ran');
    assert.deepEqual(entry.astra.tokens, {
      input: 100,
      cached: 40,
      output: 7,
    });
    assert.equal(typeof entry.seconds, 'number');
  });

  test('the printed list mixes both, does not say who wrote what, and the log does', async () => {
    const dir = changedRepo();
    const ten = (name) => Array.from({ length: 10 }, (_, i) => `${name}${i}`);
    const bin = standins({
      codex: { answer: `Here it is.\n\n${finding(...ten('alpha'))}` },
      claude: { answer: finding(...ten('beta')) },
    });
    const r = await run(dir, ['diff'], { bin });
    expectRan(r);
    assert.match(r.line, /^ran: 20 claims\. /);
    assert.doesNotMatch(r.list, /astra|claude|codex|gpt|opus|### Finding/i);
    assert.doesNotMatch(r.list, /Here it is/);
    const claims = r.list.split(/^### Claim \d+$/m).slice(1);
    assert.equal(claims.length, 20);
    const sources = claims.map((c) =>
      c.includes('beta') ? 'claude' : 'astra',
    );
    assert.deepEqual(logOf(dir)[0].sources, sources);
    // Mixed, not one model's block after the other's: a shuffle leaves either block in 1 of 92,000 runs.
    const changes = sources.filter((s, i) => i > 0 && s !== sources[i - 1]);
    assert.ok(changes.length > 1, sources.join());
  });

  test('when neither finds anything it says so, and names neither', async () => {
    const bin = standins({
      codex: { answer: 'NO FINDINGS' },
      claude: { answer: 'NO FINDINGS.\n' },
    });
    const r = await run(changedRepo(), ['diff'], { bin });
    expectRan(r);
    assert.equal(r.list, 'Both found nothing.\n');
  });

  // --- the claims as printed -----------------------------------------------------------------------------------------

  test('two answers with the four labels print in one layout, with no confidence and nothing else missing', async () => {
    const dir = changedRepo();
    const bin = standins({
      codex: {
        answer: md(
          '### Finding 1',
          '',
          '**Where:** `src/f0.ts:1`',
          '',
          '**Problem:** The sum is wrong.',
          '',
          '**Example:** Two and two give five.',
          '',
          '**Confidence:** high',
        ),
      },
      // No blank lines between the labels, and the confidence explained over two lines.
      claude: {
        answer: md(
          '### Finding 1',
          '**Where:** `src/f1.ts:2`',
          '**Problem:** The total drops a row.',
          '**Example:** One row goes in, none comes out.',
          '**Confidence:** medium. The drop is certain.',
          'Its rate depends on a job that is left out.',
        ),
      },
    });
    const r = await run(dir, ['diff'], { bin });
    expectRan(r);
    const claims = r.list
      .split(/^### Claim \d+\n\n/m)
      .slice(1)
      .map((claim) => claim.trimEnd())
      .sort();
    assert.deepEqual(claims, [
      md(
        '**Where:** `src/f0.ts:1`',
        '',
        '**Problem:** The sum is wrong.',
        '',
        '**Example:** Two and two give five.',
      ),
      md(
        '**Where:** `src/f1.ts:2`',
        '',
        '**Problem:** The total drops a row.',
        '',
        '**Example:** One row goes in, none comes out.',
      ),
    ]);
  });

  test('only the confidence paragraph goes: what follows it stays', async () => {
    const [blank, labelled, middle, problemOnly] = await claimsFor(
      md(
        '**Where:** `src/f0.ts`',
        '',
        '**Confidence:** high',
        '',
        'See the caller too.',
      ),
      md(
        '**Where:** `src/f1.ts`',
        '',
        '**Confidence:** high',
        '**Note:** The caller has it too.',
      ),
      md(
        '**Where:** `src/f2.ts`',
        '',
        '**Confidence:** low. It is a guess.',
        '',
        '**Problem:** The rows repeat.',
      ),
      // A `**Problem:**` line without a `**Where:**` one is enough.
      md('**Problem:** `src/f3.ts` drops a row.', '', '**Confidence:** high'),
    );
    assert.equal(problemOnly, '**Problem:** `src/f3.ts` drops a row.');
    assert.equal(
      blank,
      md('**Where:** `src/f0.ts`', '', 'See the caller too.'),
    );
    assert.equal(
      labelled,
      md('**Where:** `src/f1.ts`', '', '**Note:** The caller has it too.'),
    );
    assert.equal(
      middle,
      md('**Where:** `src/f2.ts`', '', '**Problem:** The rows repeat.'),
    );
  });

  test('a finding with no Where or Problem line is printed whole, its confidence too', async () => {
    const claim = '**Confidence:** high that f2.ts drops the last row.';
    const findings = [
      md('**Confidence:** high', 'File f0.ts:3. The total drops a row.'),
      // Something is left without the paragraph, but not the claim.
      md(
        '**Confidence:** high',
        'File f1.ts:3. The total drops a row.',
        '',
        '---',
      ),
      md(': The total is short', '', claim),
    ];
    assert.deepEqual(await claimsFor(...findings), [
      findings[0],
      findings[1],
      md('The total is short', '', claim),
    ]);
  });

  test('a finding without that exact label at the start of a line is printed whole', async () => {
    const findings = [
      md(
        '**Where:** `src/f0.ts`',
        '',
        '**Problem:** Rows are mislabeled.',
        'Confidence: low rows are sent as high.',
        'The label **Confidence:** is printed twice.',
      ),
      md(
        '1. `src/f1.ts:1`',
        '2. The total is short.',
        '3. Nothing is saved.',
        '4. Your confidence: high.',
      ),
      md('- **Where:** `src/f2.ts`', '- **Confidence:** low'),
      md('The sum in `src/f3.ts` is wrong.', '', 'Confidence: medium'),
    ];
    assert.deepEqual(await claimsFor(...findings), findings);
  });

  test('a title after the finding number stays', async () => {
    const [spaced, packed] = await claimsFor(
      md(': The total is short', '', '**Where:** `src/f0.ts`'),
      md(': The sum is off', '**Where:** `src/f1.ts`'),
    );
    assert.equal(
      spaced,
      md('The total is short', '', '**Where:** `src/f0.ts`'),
    );
    assert.equal(packed, md('The sum is off', '', '**Where:** `src/f1.ts`'));
  });

  test('an answer with CRLF line ends loses its whole confidence paragraph', async () => {
    const [claim] = await claimsFor(
      [
        '**Where:** `src/f0.ts`',
        '**Problem:** The sum is off.',
        '',
        '**Confidence:** low. A script',
        'that is left out could change it.',
      ].join('\r\n'),
    );
    assert.equal(
      claim,
      md('**Where:** `src/f0.ts`', '', '**Problem:** The sum is off.'),
    );
  });

  test('both raw answers are kept beside the list, and the output does not name that file', async () => {
    const dir = changedRepo();
    const said = `Some words first.\n\n${finding('alpha')}`;
    const bin = standins({ codex: { answer: said } });
    const r = await run(dir, ['diff'], { bin });
    expectRan(r);
    assert.equal(
      readFileSync(join(astraDir(dir), `${r.id}.raw.txt`), 'utf8'),
      `## Astra\n\n${said.trimEnd()}\n\n## Claude\n\n${finding('beta').trimEnd()}\n`,
    );
    assert.doesNotMatch(r.stdout, /\.raw\.txt|Some words first/);
    // The checker searches `*.md` for earlier findings: only the list may turn up.
    const searched = readdirSync(astraDir(dir)).filter((n) =>
      n.endsWith('.md'),
    );
    assert.deepEqual(searched, [`${r.id}.md`]);
  });

  test('a comparison read that failed gives no claims, and its answer is kept as raw text', async () => {
    const dir = changedRepo();
    const bin = standins({ claude: { exit: 1, stderr: 'overloaded' } });
    const r = await run(dir, ['diff'], { bin });
    expectRan(r);
    assert.deepEqual(logOf(dir)[0].sources, ['astra']);
    assert.doesNotMatch(r.list, /beta/);
    assert.ok(
      readFileSync(join(astraDir(dir), `${r.id}.raw.txt`), 'utf8').endsWith(
        `## Claude\n\nthe read failed (error)\n\n${finding('beta').trimEnd()}\n`,
      ),
    );
  });

  // --- a save that fails ---------------------------------------------------------------------------------------------

  test('a finished run that can’t be logged still prints its claims, and says it does not count', async () => {
    const dir = changedRepo();
    const r = await run(dir, ['diff'], { env: fullDisk(RUN_LOG) });
    expectRan(r);
    assert.match(r.line, /^ran: 2 claims\. Saved to /);
    assert.match(
      r.stdout,
      /The run was not logged \(ENOSPC\), so it can't be labelled and doesn't count\./,
    );
    assert.match(r.list, /alpha/);
    assert.match(r.list, /beta/);
    assert.deepEqual(logOf(dir), []);
  });

  test('a tool-use run that can’t be logged says nothing is held, and nothing is', async () => {
    const dir = changedRepo();
    const events = [item('command_execution'), ...GOOD_EVENTS];
    const bin = standins({ codex: { events } });
    const r = await run(dir, ['diff'], { bin, env: fullDisk(RUN_LOG) });
    expectDidNotRun(r, 'tool-use');
    assert.match(r.line, /Astra used command_execution$/);
    assert.match(
      r.stdout,
      /The run was not logged \(ENOSPC\), so nothing is held: later runs won't stop by themselves\./,
    );
    assert.doesNotMatch(r.stdout, /later runs are held/);
    expectRan(await run(dir, ['diff']));
  });

  test('any other run that did not happen keeps its verdict when it can’t be logged', async () => {
    const bin = standins({
      codex: { events: turnFailed(USAGE_LIMIT), answer: null, exit: 1 },
    });
    const r = await run(changedRepo(), ['diff'], {
      bin,
      env: fullDisk(RUN_LOG),
    });
    expectDidNotRun(r, 'usage-limit');
    assert.match(r.stdout, /The run was not logged \(ENOSPC\)\./);
    assert.doesNotMatch(r.stdout, /held/);
  });

  test('a list and raw answers that can’t be saved are said, and the run is still logged', async () => {
    const dir = changedRepo();
    const r = await run(dir, ['diff'], { env: fullDisk(LIST_OR_RAW) });
    expectRan(r);
    assert.match(r.line, /^ran: 2 claims\.$/);
    assert.match(r.stdout, /The list was not saved \(ENOSPC\)\./);
    assert.match(r.stdout, /The raw answers were not saved \(ENOSPC\)\./);
    assert.doesNotMatch(r.stdout, /Saved to|\.raw\.txt/);
    assert.match(r.list, /alpha/);
    assert.match(r.list, /beta/);
    assert.deepEqual(readdirSync(astraDir(dir)), ['runs.jsonl']);
    assert.equal(logOf(dir)[0].sources.length, 2);

    // The list alone: its raw answers are still kept.
    const other = changedRepo();
    const second = await run(other, ['diff'], { env: fullDisk(LIST) });
    expectRan(second);
    assert.match(second.stdout, /The list was not saved \(ENOSPC\)\./);
    assert.doesNotMatch(second.stdout, /raw answers/);
    assert.ok(existsSync(join(astraDir(other), `${second.id}.raw.txt`)));
  });

  test('a log folder that can’t be made loses no verdict', async () => {
    const dir = changedRepo();
    write(dir, { 'docs/tmp/astra': 'A file where the folder should be.\n' });
    const r = await run(dir, ['diff']);
    expectRan(r);
    assert.match(r.line, /^ran: 2 claims\.$/);
    for (const what of [
      'The list was not saved',
      'The raw answers were not saved',
      'The run was not logged',
    ])
      assert.match(r.stdout, new RegExp(`${what} \\((EEXIST|ENOTDIR)\\)`));
    assert.match(r.list, /alpha/);
  });

  test('record and clear still fail loudly when their line can’t be saved', async () => {
    const dir = changedRepo();
    const done = await run(dir, ['diff']);
    const events = [item('command_execution'), ...GOOD_EVENTS];
    const used = await run(dir, ['diff'], {
      bin: standins({ codex: { events } }),
    });
    for (const args of [
      ['record', done.id, '1=real', '2=real'],
      ['clear', used.id],
    ]) {
      const r = await run(dir, args, { env: fullDisk(RUN_LOG) });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /ENOSPC/);
      assert.equal(r.stdout, '');
    }
  });

  // --- did-not-run ---------------------------------------------------------------------------------------------------

  test('did-not-run: a usage limit gives the reset time Codex gave', async () => {
    const dir = changedRepo();
    const bin = standins({
      codex: { events: turnFailed(USAGE_LIMIT), answer: null, exit: 1 },
    });
    const r = await run(dir, ['diff'], { bin });
    expectDidNotRun(r, 'usage-limit');
    assert.match(r.line, /Dec 30th, 2026 2:59 AM/);
    const [entry] = logOf(dir);
    assert.equal(entry.state, 'did-not-run');
    assert.equal(entry.reason, 'usage-limit');
    assert.deepEqual(readdirSync(astraDir(dir)), ['runs.jsonl']);
  });

  test('did-not-run: no codex on PATH, and nothing is started', async () => {
    const dir = changedRepo();
    const bin = standins({ codex: null });
    const r = await run(dir, ['diff'], { bin });
    expectDidNotRun(r, 'not-installed');
    nothingSent(bin);
    assert.equal(logOf(dir)[0].reason, 'not-installed');
  });

  test('did-not-run: a Codex that is not the pinned version', async () => {
    const dir = changedRepo();
    const bin = standins({ codex: { version: '0.181.0' } });
    const r = await run(dir, ['diff'], { bin });
    expectDidNotRun(r, 'wrong-version');
    assert.match(r.line, /0\.181\.0/);
    assert.match(r.line, /0\.180\.0/);
    nothingSent(bin);
    assert.equal(logOf(dir)[0].reason, 'wrong-version');

    const broken = standins({ codex: { version: null } });
    const failed = await run(changedRepo(), ['diff'], { bin: broken });
    expectDidNotRun(failed, 'codex-error');
    assert.match(failed.line, /--version: cannot start/);
    nothingSent(broken);
  });

  test('did-not-run: any other failed turn is codex-error, with its text, and the event log is kept', async () => {
    const dir = changedRepo();
    const bin = standins({
      codex: {
        events: turnFailed('Your login has lapsed.'),
        answer: null,
        exit: 1,
      },
    });
    const r = await run(dir, ['diff'], { bin });
    expectDidNotRun(r, 'codex-error');
    assert.match(r.line, /Your login has lapsed\./);
    const kept = readFileSync(
      join(astraDir(dir), `${r.id}.codex.jsonl`),
      'utf8',
    );
    assert.match(kept, /turn\.failed/);

    // A failed turn counts even when the exit is 0 and an answer was written.
    const quiet = standins({ codex: { events: turnFailed('stream lost') } });
    const second = await run(changedRepo(), ['diff'], { bin: quiet });
    expectDidNotRun(second, 'codex-error');
    assert.match(second.line, /stream lost/);
  });

  test('did-not-run: a non-zero exit with only stderr is codex-error', async () => {
    const bin = standins({
      codex: { events: [], answer: null, stderr: 'it broke', exit: 7 },
    });
    const r = await run(changedRepo(), ['diff'], { bin });
    expectDidNotRun(r, 'codex-error');
    assert.match(r.line, /it broke/);
  });

  test('did-not-run: a log with no finished turn is codex-error, however clean the answer', async () => {
    for (const events of [[], [{ type: 'turn.started' }]]) {
      const dir = changedRepo();
      const bin = standins({
        codex: { events, answer: 'NO FINDINGS' },
        claude: { answer: 'NO FINDINGS' },
      });
      const r = await run(dir, ['diff'], { bin });
      expectDidNotRun(r, 'codex-error');
      assert.match(r.line, /the event log has no finished turn/);
      assert.ok(existsSync(join(astraDir(dir), `${r.id}.codex.jsonl`)));
    }
  });

  test('a tool item whose tool is not a name is tool-use, not a crash, and holds the next run', async () => {
    const dir = changedRepo();
    const odd = item('tool_call', { tool: { name: 'exec' } });
    const bin = standins({ codex: { events: [odd, ...GOOD_EVENTS] } });
    const r = await run(dir, ['diff'], { bin });
    expectDidNotRun(r, 'tool-use');
    assert.match(r.line, /tool_call \{"name":"exec"\}/);
    expectDidNotRun(await run(dir, ['diff']), 'held');
  });

  test('a raw log that can’t be saved does not lose the tool-use hold', async () => {
    const dir = changedRepo();
    const events = [item('command_execution'), ...GOOD_EVENTS];
    const bin = standins({ codex: { events } });
    const r = await run(dir, ['diff'], { bin, env: fullDisk(RAW_LOG) });
    expectDidNotRun(r, 'tool-use');
    assert.match(r.line, /the raw log was not saved \(ENOSPC\)/);
    assert.equal(logOf(dir)[0].reason, 'tool-use');
    expectDidNotRun(await run(dir, ['diff']), 'held');
  });

  test('a tool-use run is held even when the answer can’t be read', async () => {
    const dir = changedRepo();
    const events = [item('command_execution'), ...GOOD_EVENTS];
    const bin = standins({ codex: { events, answerIsFolder: true } });
    const r = await run(dir, ['diff'], { bin });
    expectDidNotRun(r, 'tool-use');
    expectDidNotRun(await run(dir, ['diff']), 'held');
  });

  test('did-not-run: a log line that cannot be read is codex-error, though the turn finished', async () => {
    const dir = changedRepo();
    const torn = '{"type":"item.completed","item":{"type":"command_ex';
    const events = [...GOOD_EVENTS.slice(0, 2), torn, ...GOOD_EVENTS.slice(2)];
    const bin = standins({ codex: { events, answer: 'NO FINDINGS' } });
    const r = await run(dir, ['diff'], { bin });
    expectDidNotRun(r, 'codex-error');
    assert.match(r.line, /the event log has a line that cannot be read/);
    assert.ok(existsSync(join(astraDir(dir), `${r.id}.codex.jsonl`)));
  });

  test('did-not-run: an answer that is empty, or neither a finding nor NO FINDINGS, is bad-output', async () => {
    for (const answer of [null, '  \n', 'I had a look and it seems fine.']) {
      const dir = changedRepo();
      const bin = standins({ codex: { answer } });
      const r = await run(dir, ['diff'], { bin });
      expectDidNotRun(r, 'bad-output');
      assert.ok(existsSync(join(astraDir(dir), `${r.id}.codex.jsonl`)));
    }
  });

  test('a tool that is not on the harmless list voids the run and holds the next one until clear', async () => {
    const dir = changedRepo();
    const bin = standins({
      codex: {
        events: [
          item('command_execution', { command: 'type notes' }),
          ...GOOD_EVENTS,
        ],
      },
    });
    const r = await run(dir, ['diff'], { bin });
    expectDidNotRun(r, 'tool-use');
    assert.match(r.line, /command_execution/);
    assert.match(r.line, /; later runs are held until it is cleared$/);
    assert.doesNotMatch(r.stdout, /### Claim/);
    assert.ok(existsSync(join(astraDir(dir), `${r.id}.codex.jsonl`)));

    const next = standins();
    const held = await run(dir, ['diff'], { bin: next });
    expectDidNotRun(held, 'held');
    assert.ok(held.line.includes(r.id), held.line);
    assert.match(held.line, /command_execution/);
    nothingSent(next);
    assert.equal(logOf(dir).at(-1).reason, 'held');
    // A run that did not happen has no claims to label.
    assert.equal((await run(dir, ['record', r.id])).status, 2);

    // Only the run that used a tool can be cleared, and only once.
    assert.equal((await run(dir, ['clear', held.id])).status, 2);
    assert.equal((await run(dir, ['clear', 'no-such-run'])).status, 2);
    assert.equal((await run(dir, ['clear', r.id])).status, 0);
    assert.equal((await run(dir, ['clear', r.id])).status, 2);
    assert.deepEqual(logOf(dir).at(-1).kind, 'clear');
    expectRan(await run(dir, ['diff']));
  });

  test('every other shape of tool item is tool-use too, even when the turn also failed', async () => {
    const cases = [
      [item('tool_call', { tool: 'exec' }, 'item.started'), /tool_call exec/],
      [
        item('mcp_tool_call', { server: 'codex', tool: 'list_mcp_resources' }),
        /mcp_tool_call codex\.list_mcp_resources/,
      ],
      [item('something_new'), /something_new/],
      [item('file_change'), /file_change/],
    ];
    for (const [event, named] of cases) {
      const bin = standins({
        codex: {
          events: [event, ...turnFailed(USAGE_LIMIT)],
          answer: null,
          exit: 1,
        },
      });
      const r = await run(changedRepo(), ['diff'], { bin });
      expectDidNotRun(r, 'tool-use');
      assert.match(r.line, named);
    }
  });

  test('a harmless tool and Codex’s own notices are noted, and the run stands', async () => {
    const dir = changedRepo();
    const bin = standins({
      codex: {
        events: [
          item('tool_call', { tool: 'clock.sleep' }),
          item('tool_call', { tool: 'sleep' }),
          item('tool_call', { tool: 'clock__curr_time' }),
          item('tool_call', { tool: 'wait' }),
          item('tool_call', { tool: 'functions.wait' }),
          item('tool_call', { tool: 'goals__get_goal' }),
          item('error', { message: 'a notice' }),
          item('todo_list', { items: [] }),
          ...GOOD_EVENTS,
        ],
      },
    });
    const r = await run(dir, ['diff'], { bin });
    expectRan(r);
    const notes = logOf(dir)[0].astra.notes.join(' | ');
    for (const word of [
      'clock.sleep',
      'clock__curr_time',
      'functions.wait',
      'goals__get_goal',
      'a notice',
      'todo_list',
    ])
      assert.ok(notes.includes(word), `${word} is not noted: ${notes}`);
  });

  test('did-not-run: too-large when the parts that must be sent do not fit', async () => {
    const dir = repo();
    commit(dir, 'feat: Add a huge file', {
      'src/huge.ts': `${filler('huge', 5000, 100).join('\n')}\n`,
    });
    const bin = standins();
    const r = await run(dir, ['diff'], { bin });
    expectDidNotRun(r, 'too-large');
    nothingSent(bin);
    assert.equal(logOf(dir)[0].reason, 'too-large');
  });

  test('a commit message with the home path stops the run before anything is sent', async () => {
    const path = homePath();
    const dir = changedRepo(`feat(a): Add the sum\n\nSee ${path} for why.`);
    const bin = standins();
    const r = await run(dir, ['diff'], { bin });
    expectDidNotRun(r, 'private-content');
    nothingSent(bin);
    assert.ok(!r.stdout.includes(path), 'the path was printed unmasked');
    assert.equal(logOf(dir)[0].reason, 'private-content');

    const same = changedRepo('feat(a): Add the sum\n\nSee the notes for why.');
    const sent = await run(same, ['diff']);
    expectRan(sent);
    assert.match(sent.sent, /See the notes for why\./);
  });

  // The scan skips the contents of a file with a NUL near its start, so such a text must never reach it.
  const stopsForNul = async (dir, args) => {
    const bin = standins();
    const r = await run(dir, args, { bin });
    expectDidNotRun(r, 'private-content');
    assert.match(r.line, /holds a NUL character/);
    nothingSent(bin);
  };

  test('a doc with a NUL and the home path stops the run before anything is sent', async () => {
    const doc = `The plan.\0\nSee ${homePath()} for more.\n`;
    await stopsForNul(repo({ 'docs/plan.md': doc }), ['doc', 'docs/plan.md']);
  });

  test('a diff that carries a NUL stops the run, so a home path in a message is not sent', async () => {
    // Git calls a file text when its first NUL is past 8,000 bytes, so the diff carries the NUL.
    const lines = filler('line', 300, 60);
    const dir = repo({ 'src/a.ts': `${lines.join('\n')}\n` });
    lines[199] = "const separator = '\0';";
    commit(dir, `feat: Split on NUL\n\nSee ${homePath()} for why.`, {
      'src/a.ts': `${lines.join('\n')}\n`,
    });
    await stopsForNul(dir, ['diff']);
  });

  test('the run’s folder is outside the home folder, so no name or argument holds it', async () => {
    const bin = standins();
    const real = WIN ? { ProgramData: process.env.ProgramData } : {};
    const r = await run(changedRepo(), ['diff'], { bin, env: real });
    expectRan(r);
    for (const role of ['codex', 'claude']) {
      const { cwd, args } = seen(bin, role);
      for (const text of [cwd, ...args])
        assert.ok(!text.toLowerCase().includes(homedir().toLowerCase()), text);
      assert.ok(!existsSync(dirname(cwd)), 'the folder was left behind');
    }
  });

  test('a run’s folder that would be under the home folder stops the run', async () => {
    const under = join(home, 'data');
    mkdirSync(under, { recursive: true });
    const bin = standins();
    const env = { ProgramData: under, TMPDIR: under, TEMP: under, TMP: under };
    const r = await run(changedRepo(), ['diff'], { bin, env });
    expectDidNotRun(r, 'private-content');
    assert.match(r.line, /the working folder is under the home folder/);
    nothingSent(bin);
    assert.deepEqual(readdirSync(under), []);
  });

  test('a link into or out of the home folder does not hide where the run’s folder is', async () => {
    // A junction needs no admin rights on Windows; elsewhere the type is ignored and this is a symlink.
    const linked = (target, at) => {
      mkdirSync(target, { recursive: true });
      symlinkSync(target, at, 'junction');
      return [at, target];
    };
    for (const [under, target] of [
      // Codex is given a path under home, though it leads outside.
      linked(fresh('outside'), join(home, 'way-out')),
      // The path looks outside, and leads under home.
      linked(join(home, 'inner'), join(fresh('links'), 'way-in')),
    ]) {
      const bin = standins();
      const env = {
        ProgramData: under,
        TMPDIR: under,
        TEMP: under,
        TMP: under,
      };
      const r = await run(changedRepo(), ['diff'], { bin, env });
      expectDidNotRun(r, 'private-content');
      assert.match(r.line, /the working folder is under the home folder/);
      nothingSent(bin);
      assert.deepEqual(readdirSync(target), []);
    }
  });

  // --- only committed content ----------------------------------------------------------------------------------------

  test('an untracked .env.local never reaches a reader', async () => {
    const dir = repo();
    commit(dir, 'docs: Add a plan', {
      'docs/plan.md': 'Read `.env.local` and `src/a.ts`.\n',
      'src/a.ts': "import env from '../.env.local';\n",
    });
    write(dir, { '.env.local': 'MADE_UP_TOKEN=zzz-untracked-zzz\n' });
    for (const args of [['diff'], ['doc', 'docs/plan.md']]) {
      const r = await run(dir, args);
      expectRan(r);
      assert.doesNotMatch(r.sent, /zzz-untracked-zzz/);
      assert.doesNotMatch(seen(r.bin, 'claude').input, /zzz-untracked-zzz/);
    }
  });

  test('an uncommitted doc is refused; a changed tracked file refuses diff and not doc', async () => {
    const dir = repo({ 'docs/plan.md': 'The plan.\n', 'src/b.ts': 'one\n' });
    commit(dir, 'feat: Change b', { 'src/b.ts': 'two\n' });
    const older = git(dir, 'rev-parse', 'HEAD');
    commit(dir, 'feat: Change b again', { 'src/b.ts': 'three\n' });
    write(dir, { 'docs/new.md': 'Not committed.\n' });
    const refused = async (args) => {
      const bin = standins();
      const r = await run(dir, args, { bin });
      assert.equal(r.status, 2, `${args} ${r.stdout}${r.stderr}`);
      nothingSent(bin);
    };
    await refused(['doc', 'docs/new.md']);
    write(dir, { 'docs/plan.md': 'The plan, edited.\n' });
    await refused(['doc', 'docs/plan.md']);
    git(dir, 'add', '--', 'docs/plan.md');
    await refused(['doc', 'docs/plan.md']);
    git(dir, 'add', '--', 'docs/new.md');
    await refused(['doc', 'docs/new.md']);

    git(dir, 'reset', '-q');
    write(dir, { 'docs/plan.md': 'The plan.\n', 'src/b.ts': 'dirty-edit\n' });
    await refused(['diff']);
    const doc = await run(dir, ['doc', 'docs/plan.md']);
    expectRan(doc);
    assert.doesNotMatch(doc.sent, /dirty-edit/);

    // A range that ends before HEAD can't miss an uncommitted change.
    const old = await run(dir, ['diff', '--head', older]);
    expectRan(old);
    assert.match(old.sent, /\+two/);
    assert.doesNotMatch(old.sent, /three|dirty-edit/);
  });

  test('a usage error exits 2, sends nothing and is not logged', async () => {
    const dir = repo({ 'docs/plan.md': 'The plan.\n' });
    const cases = [
      [[], /usage:/],
      [['review'], /unknown command/],
      [['diff'], /nothing to review/],
      [['diff', 'extra'], /usage:/],
      [['diff', '--base=-x'], /may not start with '-'/],
      [['diff', '--head=--output=x'], /may not start with '-'/],
      [['diff', '--base', 'no-such-commit'], /no-such-commit/],
      [['diff', '--nope'], /usage:/],
      [['doc'], /usage:/],
      [['doc', 'docs/plan.md', 'README.md'], /usage:/],
      [['doc', '--base', 'HEAD', 'docs/plan.md'], /usage:/],
      [['doc', '--', '-x.md'], /may not start with '-'/],
      [['doc', 'docs'], /docs/],
      [['record'], /usage:/],
      [['summary', '--test'], /usage:/],
    ];
    for (const [args, message] of cases) {
      const bin = standins();
      const r = await run(dir, args, { bin });
      assert.equal(r.status, 2, `${args}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, message, String(args));
      nothingSent(bin);
    }
    assert.deepEqual(logOf(dir), []);
  });

  // --- what git ignores ----------------------------------------------------------------------------------------------

  const RULES = '.env.local\n*.local.*\n!src/kept.local.ts\ndocs/tmp/\n';

  /** Stage files that the repo's rules refuse, as `git add -f` does. */
  const force = (dir, files) => {
    write(dir, files);
    git(dir, 'add', '-f', '--', ...Object.keys(files));
  };

  /** A repo with `base`, and with `forced` added against the rules, both on origin/main. */
  function mistaken(forced, base = {}) {
    const dir = repo({ '.gitignore': RULES, ...base });
    force(dir, forced);
    commit(dir, 'chore: Add them by mistake', {});
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    return dir;
  }

  /** Run `args` in `dir`: it must end as `private-content`, be logged as that, and send nothing. */
  const stopped = async (dir, args, env = {}) => {
    const bin = standins();
    const r = await run(dir, args, { bin, env });
    expectDidNotRun(r, 'private-content');
    nothingSent(bin);
    assert.deepEqual(
      logOf(dir).map((e) => [e.id, e.state, e.reason]),
      [[r.id, 'did-not-run', 'private-content']],
    );
    return r;
  };
  const ignores = (path) =>
    `did-not-run: private-content: git ignores ${path}, so nothing is sent`;

  const SECRET = 'MADE_UP_TOKEN=zzz\n';
  // Changes that each hold one ignored file, which `named` is. An ordinary file goes in with every one of them.
  const HOLDING = [
    {
      change: 'adds an ignored file',
      named: '.env.local',
      edit: (dir) => force(dir, { '.env.local': SECRET }),
    },
    {
      // Only the rules of the last commit match this one.
      change: 'adds a file and the rule that ignores it',
      named: 'a.secret',
      edit: (dir) => {
        force(dir, { 'a.secret': SECRET });
        write(dir, { '.gitignore': `${RULES}*.secret\n` });
      },
    },
    {
      change: 'changes an ignored file',
      named: '.env.local',
      forced: { '.env.local': SECRET },
      edit: (dir) => write(dir, { '.env.local': 'MADE_UP_TOKEN=new\n' }),
    },
    {
      change: 'deletes an ignored file',
      named: 'src/gone.local.ts',
      forced: { 'src/gone.local.ts': 'gone\n' },
      edit: (dir) => rmSync(join(dir, 'src/gone.local.ts')),
    },
    {
      change: 'renames a file from an ignored name',
      named: 'src/from.local.ts',
      forced: { 'src/from.local.ts': 'moved\n' },
      edit: (dir) => git(dir, 'mv', 'src/from.local.ts', 'src/from.ts'),
    },
    {
      change: 'renames a file to an ignored name',
      named: 'src/to.local.ts',
      base: { 'src/to.ts': 'moved\n' },
      edit: (dir) => git(dir, 'mv', 'src/to.ts', 'src/to.local.ts'),
    },
    {
      // The diff of `src/two` by itself would carry the lines of the file that moved.
      change: 'swaps a file for a folder that an ignored file moves into',
      named: '.env.local',
      base: { 'src/two': 'A plain file.\n' },
      forced: { '.env.local': SECRET },
      edit: (dir) => {
        git(dir, 'rm', '-q', 'src/two');
        mkdirSync(join(dir, 'src/two'), { recursive: true });
        git(dir, 'mv', '.env.local', 'src/two/copy.ts');
      },
    },
    {
      // These rules let folders back in: `src/two`, a plain file, must not be judged as the folder it becomes.
      change:
        'replaces an ignored file with a folder, under rules that let folders in',
      named: 'src/two',
      base: { '.gitignore': '*\n!*/\n!*.ts\n!.gitignore\n' },
      forced: { 'src/two': 'A plain file.\n' },
      edit: (dir) => {
        git(dir, 'rm', '-q', 'src/two');
        write(dir, { 'src/two/a.ts': 'export const two = 2;\n' });
      },
    },
    {
      // The rule goes with the file, so only the rules of the first commit match.
      change: 'deletes a folder with the rule that ignores its file',
      named: 'svc/secret.cfg',
      base: { 'svc/.gitignore': 'secret.cfg\n' },
      forced: { 'svc/secret.cfg': SECRET },
      edit: (dir) => rmSync(join(dir, 'svc'), { recursive: true }),
    },
  ];

  for (const { change, named, base, forced, edit } of HOLDING)
    test(`diff: a change that ${change} does not run`, async () => {
      const dir = forced
        ? mistaken(forced, base)
        : repo({ '.gitignore': RULES, ...base });
      edit(dir);
      commit(dir, 'feat: Add the sum', {
        'src/a.ts': 'export const sum = 1;\n',
      });
      const r = await stopped(dir, ['diff']);
      assert.equal(r.line, ignores(named));
    });

  /** Neither reader got `secret`, and both were told of each of `paths` that git ignores it. */
  const heldFromBoth = (r, secret, ...paths) => {
    expectRan(r);
    for (const sent of [r.sent, seen(r.bin, 'claude').input]) {
      assert.doesNotMatch(sent, secret);
      const listed = part(sent, 'Not included')
        .split('\n')
        .filter((line) => line.endsWith('(ignored by git)'));
      assert.deepEqual(
        listed.toSorted(),
        paths.map((path) => `- ${path} (ignored by git)`).toSorted(),
      );
    }
  };

  test('diff: an ignored file that a changed file imports is listed and not sent', async () => {
    const dir = mistaken({ '.env.local': 'MADE_UP_TOKEN=zzz-imported-zzz\n' });
    commit(dir, 'feat: Read it', {
      'src/a.ts': "import env from '../.env.local';\n",
    });
    heldFromBoth(await run(dir, ['diff']), /zzz-/, '.env.local');
  });

  test('doc: an ignored file that the doc names is listed and not sent', async () => {
    const dir = mistaken({ '.env.local': 'MADE_UP_TOKEN=zzz-named-zzz\n' });
    commit(dir, 'docs: Add a plan', {
      'docs/plan.md': 'Read `.env.local` and `src/a.ts`.\n',
      'src/a.ts': 'export const sum = 1;\n',
    });
    const r = await run(dir, ['doc', 'docs/plan.md']);
    heldFromBoth(r, /zzz-/, '.env.local');
    assert.match(r.sent, /## src\/a\.ts\n\n1\texport const sum = 1;/);
  });

  test('a file that a ! rule takes back is sent as usual', async () => {
    const dir = repo({ '.gitignore': RULES });
    commit(dir, 'feat: Keep one', {
      'src/kept.local.ts': 'export const kept = 1;\n',
    });
    const r = await run(dir, ['diff']);
    expectRan(r);
    assert.match(r.sent, /\+export const kept = 1;/);
    assert.match(
      r.sent,
      /## src\/kept\.local\.ts\n\n1\texport const kept = 1;/,
    );
    assert.match(part(r.sent, 'Not included'), /Nothing was left out\./);
  });

  test('doc: an ignored document does not run', async () => {
    const dir = mistaken({ 'docs/plan.local.md': 'The plan.\n' });
    const r = await stopped(dir, ['doc', 'docs/plan.local.md']);
    assert.equal(r.line, ignores('docs/plan.local.md'));
  });

  test('doc: an ignored CLAUDE.md stops the run', async () => {
    const dir = mistaken(
      { 'CLAUDE.md': '# Rules\n' },
      { '.gitignore': `${RULES}CLAUDE.md\n`, 'docs/plan.md': 'The plan.\n' },
    );
    const r = await stopped(dir, ['doc', 'docs/plan.md']);
    assert.equal(r.line, ignores('CLAUDE.md'));
  });

  test('when the ignore rules can’t be read, neither kind of run sends anything', async () => {
    for (const args of [['diff'], ['doc', 'docs/plan.md']]) {
      const dir = repo({ 'docs/plan.md': 'The plan.\n' });
      commit(dir, 'feat: Add the sum', {
        'src/a.ts': 'export const sum = 1;\n',
      });
      // The rules are rebuilt in a folder of this name, which is made to take no file.
      const r = await stopped(dir, args, fullDisk(/ignored-adds-/));
      assert.equal(
        r.line,
        'did-not-run: private-content: the ignore rules can’t be read: made up: disk full',
      );
    }
  });

  // --- what Codex would add by itself --------------------------------------------------------------------------------

  const PERSONAL = 'Answer in rhyme.\n';
  /** A new folder that holds `files`. */
  const holding = (label, files) => {
    const dir = fresh(label);
    write(dir, files);
    return dir;
  };
  /** The environment of a made-up home folder that holds `files`. */
  const homeWith = (files) => {
    const own = holding('own-home', files);
    return { HOME: own, USERPROFILE: own };
  };

  for (const name of ['AGENTS.md', 'AGENTS.override.md'])
    test(`a personal ${name} for Codex stops the run before anything is sent`, async () => {
      const set = holding('codex-home', { [name]: PERSONAL });
      const unset = homeWith({ [`.codex/${name}`]: PERSONAL });
      for (const [env, shown] of [
        [{ CODEX_HOME: set }, `$CODEX_HOME/${name}`],
        [unset, `~/.codex/${name}`],
        // Codex takes an empty CODEX_HOME for none.
        [{ ...unset, CODEX_HOME: '' }, `~/.codex/${name}`],
      ]) {
        const r = await stopped(changedRepo(), ['diff'], env);
        // The file is named without the folder's own path, which holds the user name.
        assert.equal(
          r.line,
          `did-not-run: private-content: Codex would add ${shown} to its request, so nothing is sent`,
        );
      }
    });

  test('a Codex settings folder with neither file lets the run go on, and no other folder is looked in', async () => {
    const other = { 'config.toml': '# nothing\n', 'notes/AGENTS.md': PERSONAL };
    for (const env of [
      homeWith({ '.codex/config.toml': '# nothing\n', 'AGENTS.md': PERSONAL }),
      // With CODEX_HOME set, Codex doesn't read `~/.codex`.
      {
        ...homeWith({ '.codex/AGENTS.md': PERSONAL }),
        CODEX_HOME: holding('codex-home', other),
      },
    ])
      expectRan(await run(changedRepo(), ['diff'], { env }));
  });

  // --- the text of a diff --------------------------------------------------------------------------------------------

  test('diff: the parts in order, the commits oldest first, and --base', async () => {
    const dir = repo({
      'src/a.ts': 'export const one = 1;\n',
      'src/gone.ts': 'export const gone = 1;\n',
    });
    const first = commit(dir, 'feat: First change\n\nThe first body.', {
      'src/a.ts': 'export const one = 2;\n',
      'src/__tests__/a.test.ts': 'test one\n',
      'docs/note.md': 'A note.\n',
    });
    rmSync(join(dir, 'src/gone.ts'));
    const second = commit(dir, 'fix: Second change', {
      'src/b.ts': 'export const two = 2;\n',
      'data/big.json': `[${'1,'.repeat(31_000)}1]\n`,
      'data/small.json': '{"small": true}\n',
    });
    const r = await run(dir, ['diff']);
    expectRan(r);
    const text = r.sent;
    const order = [
      'Commit messages',
      'Diff of the source files',
      'Changed source files, after the change',
      'Diff of the tests',
      'Diff of the docs',
      'Not included',
    ].map((title) => text.indexOf(`\n# ${title}\n`));
    assert.deepEqual(
      order,
      order.toSorted((a, b) => a - b),
    );
    assert.ok(order.every((at) => at > 0));
    assert.deepEqual(filesIn(part(text, 'Commit messages')), [
      `${first.slice(0, 7)} feat: First change`,
      `${second.slice(0, 7)} fix: Second change`,
    ]);
    assert.match(part(text, 'Commit messages'), /The first body\./);
    const sources = part(text, 'Diff of the source files');
    assert.match(sources, /\+export const one = 2;/);
    assert.match(sources, /-export const gone = 1;/);
    assert.doesNotMatch(sources, /test one|A note|big\.json/);
    const after = part(text, 'Changed source files, after the change');
    assert.deepEqual(filesIn(after), [
      'data/small.json',
      'src/a.ts',
      'src/b.ts',
    ]);
    assert.ok(after.includes(numbered(['export const one = 2;'])));
    assert.match(part(text, 'Diff of the tests'), /\+test one/);
    assert.match(part(text, 'Diff of the docs'), /\+A note\./);
    assert.match(part(text, 'Not included'), /data\/big\.json.*60,000 bytes/);
    assert.doesNotMatch(text, /1,1,1,1/);

    const later = await run(dir, ['diff', '--base', first]);
    expectRan(later);
    assert.doesNotMatch(later.sent, /First change|test one/);
    assert.match(later.sent, /Second change/);
  });

  test('diff: a renamed file is shown as a rename', async () => {
    const lines = filler('kept', 40, 30).join('\n');
    const dir = repo({ 'src/old.ts': `${lines}\n` });
    git(dir, 'mv', 'src/old.ts', 'src/new.ts');
    commit(dir, 'refactor: Rename', {});
    const r = await run(dir, ['diff']);
    expectRan(r);
    assert.match(r.sent, /rename from src\/old\.ts\nrename to src\/new\.ts/);
    assert.doesNotMatch(r.sent, /\+\/\/ kept 1 /);
  });

  test('diff: it follows each TypeScript import form, in order of first import', async () => {
    const dir = repo(
      Object.fromEntries(
        [
          'api/types.ts',
          'lib/one.ts',
          'api/reexport.ts',
          'api/two.ts',
          'api/view.tsx',
          'api/folder/index.ts',
          'lib/script.mjs',
          'api/side.ts',
          'api/commented.ts',
          'api/unused.ts',
        ].map((name) => [name, `// marker of ${name}\n`]),
      ),
    );
    commit(dir, 'chore: Add a picture', { 'api/logo.png': 'PNG\0\x01picture' });
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    commit(dir, 'feat: Add the handler', {
      'api/handler.ts': [
        "import type { T } from './types.js';",
        'import {',
        "  one, // it's the first; really",
        "  /* and 'another' */",
        '} from "../lib/one";',
        "export * from './reexport.js';",
        "export { two } from './two';",
        "import View from './view.js';",
        "import * as folder from './folder';",
        "import run from '../lib/script.mjs';",
        "import './side';",
        "import pkg from 'some-package';",
        "// import old from './commented';",
        "export const from = './unused';",
        "import { again } from './types.js';",
        "import logo from './logo.png';",
        '',
      ].join('\n'),
    });
    const r = await run(dir, ['diff']);
    expectRan(r);
    assert.match(part(r.sent, 'Not included'), /api\/logo\.png \(binary\)/);
    assert.deepEqual(
      filesIn(part(r.sent, 'Files the changed source files import')),
      [
        'api/types.ts',
        'lib/one.ts',
        'api/reexport.ts',
        'api/two.ts',
        'api/view.tsx',
        'api/folder/index.ts',
        'lib/script.mjs',
      ],
    );
  });

  test('diff: a long object of commented fields is read without hanging, and its import is found', async () => {
    const fields = Array.from(
      { length: 40 },
      (_, i) => `  /** Field ${i + 1}. */\n  field${i + 1}: ${i + 1},`,
    );
    const dir = repo({ 'src/used.ts': 'export const used = 1;\n' });
    commit(dir, 'feat: Add the constants', {
      'src/constants.ts': [
        'export const LIMITS = {',
        ...fields,
        '};',
        "export { used } from './used.js';",
        '',
      ].join('\n'),
    });
    const r = await run(dir, ['diff']);
    expectRan(r);
    assert.deepEqual(
      filesIn(part(r.sent, 'Files the changed source files import')),
      ['src/used.ts'],
    );
  });

  test('diff: a file that only a changed test imports is not sent', async () => {
    const dir = repo({
      'src/helper.ts': "export const helper = 'for-the-test-only';\n",
      'src/used.ts': 'export const used = 1;\n',
    });
    commit(dir, 'feat: Add a', {
      'src/a.ts': "export { used } from './used';\n",
      'src/a.test.ts': "import { helper } from './helper';\n",
    });
    const r = await run(dir, ['diff']);
    expectRan(r);
    assert.deepEqual(
      filesIn(part(r.sent, 'Files the changed source files import')),
      ['src/used.ts'],
    );
    assert.doesNotMatch(r.sent, /for-the-test-only/);
  });

  test('diff: a file over 100,000 characters that was only renamed is listed as that', async () => {
    const dir = repo({
      'src/old.ts': `${filler('line', 991, 100).join('\n')}\n`,
    });
    git(dir, 'mv', 'src/old.ts', 'src/new.ts');
    commit(dir, 'refactor: Move the long file', {});
    const r = await run(dir, ['diff']);
    expectRan(r);
    assert.match(
      part(r.sent, 'Not included'),
      /- src\/new\.ts \(renamed only, no changed lines\)/,
    );
  });

  test('diff: it follows each Python import form, under the service folder and its src', async () => {
    const names = [
      'svc/src/alpha/beta.py',
      'svc/src/gamma.py',
      'svc/src/handlers/sibling.py',
      'svc/src/handlers/__init__.py',
      'svc/src/handlers/near.py',
      'svc/src/handlers/far.py',
      'svc/src/pkg/__init__.py',
      'svc/src/pkg/mod.py',
      'svc/src/upper.py',
      'svc/tools.py',
      'svc/src/unused.py',
    ];
    const dir = repo(
      Object.fromEntries(names.map((n) => [n, `# marker of ${n}\n`])),
    );
    commit(dir, 'feat: Add the handler', {
      'svc/src/handlers/h.py': [
        'import os',
        'import alpha.beta as ab',
        'from gamma import delta',
        'from .sibling import thing',
        'from . import near, far',
        'from pkg import (',
        '    mod,  # a comment )',
        ')',
        'from ..upper import value',
        '    import tools',
        '# import unused',
        '',
      ].join('\n'),
    });
    const r = await run(dir, ['diff']);
    expectRan(r);
    assert.deepEqual(
      filesIn(part(r.sent, 'Files the changed source files import')),
      [
        'svc/src/alpha/beta.py',
        'svc/src/gamma.py',
        'svc/src/handlers/sibling.py',
        'svc/src/handlers/__init__.py',
        'svc/src/handlers/near.py',
        'svc/src/handlers/far.py',
        'svc/src/pkg/__init__.py',
        'svc/src/pkg/mod.py',
        'svc/src/upper.py',
        'svc/tools.py',
      ],
    );
  });

  test('diff: a changed file over 100,000 characters goes in as 150 lines each side of each change', async () => {
    const lines = filler('line', 2000, 60);
    const dir = repo({ 'src/long.ts': `${lines.join('\n')}\n` });
    lines[999] = '// changed here';
    lines.splice(1699, 1);
    commit(dir, 'fix: Change the long file', {
      'src/long.ts': `${lines.join('\n')}\n`,
    });
    const r = await run(dir, ['diff']);
    expectRan(r);
    const after = part(r.sent, 'Changed source files, after the change');
    assert.deepEqual(filesIn(after), ['src/long.ts (excerpt)']);
    assert.ok(
      after.includes(
        `[lines 1-849 left out]\n${numbered(lines.slice(849, 1150), 850)}\n[lines 1151-1548 left out]\n`,
      ),
      after.slice(0, 300),
    );
    // Line 1699 is where the deleted line was.
    assert.ok(
      after.includes(
        `${numbered(lines.slice(1548, 1849), 1549)}\n[lines 1850-1999 left out]\n`,
      ),
    );
  });

  test('diff: a text that is too big loses imports before tests, and lists what it lost', async () => {
    const imports = ['big1', 'big2', 'big3', 'big4', 'big5', 'small'];
    const dir = repo(
      Object.fromEntries(
        imports.map((name) => [
          `src/${name}.ts`,
          `${filler(name, name === 'small' ? 2 : 900, 100).join('\n')}\n`,
        ]),
      ),
    );
    commit(dir, 'feat: Use them all', {
      'src/use.ts': `${imports.map((n) => `import ${n} from './${n}';`).join('\n')}\n`,
      'src/use.test.ts': `${filler('tested', 2000, 100).join('\n')}\n`,
    });
    const r = await run(dir, ['diff']);
    expectRan(r);
    assert.ok(r.sent.length <= 450_000, `${r.sent.length} characters`);
    assert.match(part(r.sent, 'Diff of the tests'), /\+\/\/ tested 2000 /);
    assert.deepEqual(
      filesIn(part(r.sent, 'Files the changed source files import')),
      ['src/big1.ts', 'src/big2.ts', 'src/small.ts'],
    );
    const lost = part(r.sent, 'Not included');
    for (const name of ['big3', 'big4', 'big5'])
      assert.match(lost, new RegExp(`src/${name}\\.ts`));
    assert.doesNotMatch(lost, /small|big1|use\.test/);
  });

  test('diff: an import over 100,000 characters goes on the list, and so does a test diff that does not fit', async () => {
    const dir = repo({
      'src/long.ts': `${filler('long', 1100, 100).join('\n')}\n`,
    });
    commit(dir, 'test: Add a huge test', {
      'src/use.ts': "import long from './long';\n",
      'src/use.test.ts': `${filler('tested', 4600, 100).join('\n')}\n`,
      'docs/note.md': 'A note.\n',
    });
    const r = await run(dir, ['diff']);
    expectRan(r);
    const lost = part(r.sent, 'Not included');
    assert.match(lost, /src\/use\.test\.ts/);
    assert.match(lost, /src\/long\.ts.*100,000/);
    assert.match(part(r.sent, 'Diff of the docs'), /A note\./);
  });

  // --- the text of a doc ---------------------------------------------------------------------------------------------

  test('doc: the doc with line numbers, CLAUDE.md, then named files: source, Markdown, tests', async () => {
    const doc = [
      '# The plan',
      '',
      'Test it in `tests/z.spec.ts`, as [the notes](../notes/n.md#part) say.',
      'Call `node lib/a.ts:12 --now`, see `CLAUDE.md`, `data/big.json`, `lib/b.ts`.',
      '',
      '```ts',
      "import x from 'x'; // see `lib/fenced.ts` and [it](../lib/fenced.ts)",
      '```',
      'Web: [site](https://example.com/lib/c.ts). This doc: `docs/plan.md`.',
    ];
    const dir = repo({
      'docs/plan.md': `${doc.join('\n')}\n`,
      'CLAUDE.md': '# Rules\n\nNo floats.\n',
      'notes/n.md': 'Some notes.\n',
      'tests/z.spec.ts': 'spec\n',
      'lib/a.ts': 'export const a = 1;\n',
      'lib/b.ts': 'export const b = 1;\n',
      'lib/c.ts': 'export const c = 1;\n',
      'lib/fenced.ts': 'export const f = 1;\n',
      'data/big.json': `[${'1,'.repeat(31_000)}1]\n`,
    });
    const r = await run(dir, ['doc', 'docs/plan.md']);
    expectRan(r);
    const text = r.sent;
    const prompt = readFileSync(
      join(here, '..', 'astra-review', 'doc.md'),
      'utf8',
    );
    assert.ok(text.startsWith(prompt.trimEnd()));
    assert.doesNotMatch(text, /Cases that have broken this repo/);
    assert.ok(
      text.includes(
        asked(
          "the document's section, and the code file and line if there is one.",
          'what is wrong, in one or two sentences. If it depends on a file or a part of one that is not included, say so here.',
          'the concrete case, and the wrong outcome.',
        ),
      ),
    );
    assert.ok(
      text.includes(`\n# The document: docs/plan.md\n\n${numbered(doc)}\n`),
    );
    assert.match(part(text, "The project's rules: CLAUDE.md"), /No floats\./);
    assert.ok(
      text.indexOf('# The document') < text.indexOf("# The project's rules") &&
        text.indexOf("# The project's rules") <
          text.indexOf('# Files the document names'),
    );
    assert.deepEqual(filesIn(part(text, 'Files the document names')), [
      'lib/a.ts',
      'lib/b.ts',
      'notes/n.md',
      'tests/z.spec.ts',
    ]);
    assert.match(part(text, 'Not included'), /data\/big\.json.*60,000 bytes/);
    const [entry] = logOf(dir);
    assert.equal(entry.type, 'doc');
    assert.equal(entry.target, 'docs/plan.md');
  });

  test('doc: a bare file name that matches one file, two files and none', async () => {
    const dir = repo({
      'docs/plan.md': 'Use `only.ts`, `twin.ts` and `ghost.ts`.\n',
      'src/deep/only.ts': 'only\n',
      'src/one/twin.ts': 'twin\n',
      'src/two/twin.ts': 'twin\n',
      'src/not-only.ts': 'no\n',
    });
    const r = await run(dir, ['doc', 'docs/plan.md']);
    expectRan(r);
    assert.deepEqual(filesIn(part(r.sent, 'Files the document names')), [
      'src/deep/only.ts',
    ]);
    const lost = part(r.sent, 'Not included');
    assert.match(lost, /twin\.ts.*2 files/);
    assert.doesNotMatch(lost, /ghost|only/);
  });

  test('doc: a named file over 30,000 characters is cut to 20 lines around each name', async () => {
    const lines = filler('line', 1000, 50);
    for (const n of [100, 600]) lines[n - 1] = `const rareName = ${n};`;
    for (let n = 300; n < 321; n += 1) lines[n - 1] = 'common();';
    const wide = filler('wide', 1000, 50);
    for (let n = 25; n < 1000; n += 50) wide[n - 1] = 'spread();';
    const dir = repo({
      'docs/plan.md':
        'See `src/big.ts` for `rareName()` and `common`. In `src/wide.ts` it is `spread`. ' +
        'Nothing in `src/quiet.ts`.\n',
      'src/big.ts': `${lines.join('\n')}\n`,
      'src/wide.ts': `${wide.join('\n')}\n`,
      'src/quiet.ts': `${filler('quiet', 1000, 50).join('\n')}\n`,
    });
    const r = await run(dir, ['doc', 'docs/plan.md']);
    expectRan(r);
    const named = part(r.sent, 'Files the document names');
    assert.deepEqual(filesIn(named), [
      'src/big.ts (excerpt)',
      'src/wide.ts (excerpt)',
    ]);
    const [big, spread] = named.split(/^## .+$/m).slice(1);
    assert.equal(
      big.trim(),
      [
        '[lines 1-79 left out]',
        numbered(lines.slice(79, 120), 80),
        '[lines 121-579 left out]',
        numbered(lines.slice(579, 620), 580),
        '[lines 621-1000 left out]',
      ].join('\n'),
    );
    assert.ok(spread.trim().length <= 30_000, `${spread.trim().length}`);
    assert.ok(spread.trim().length > 29_000, `${spread.trim().length}`);
    assert.match(spread, /\[lines \d+-1000 left out\]/);
    assert.match(part(r.sent, 'Not included'), /src\/quiet\.ts/);
  });

  // --- the comparison read -------------------------------------------------------------------------------------------

  test('a comparison read that fails leaves Astra’s findings in use', async () => {
    const cases = [
      [{ claude: { answer: '', stderr: 'overloaded', exit: 1 } }, 'error'],
      [{ claude: { answer: 'Looks fine to me.' } }, 'bad-output'],
      [{ claude: null }, 'not-installed'],
    ];
    for (const [plans, reason] of cases) {
      const dir = changedRepo();
      const r = await run(dir, ['diff'], { bin: standins(plans) });
      expectRan(r);
      assert.match(
        r.line,
        new RegExp(`^ran: 1 claim; the comparison read failed \\(${reason}\\)`),
      );
      assert.match(r.list, /alpha/);
      const [entry] = logOf(dir);
      assert.equal(entry.state, 'ran');
      assert.equal(entry.claude.state, 'failed');
      assert.equal(entry.claude.reason, reason);
      assert.deepEqual(entry.sources, ['astra']);
    }
  });

  test('when Astra fails the comparison read is stopped, and the run is did-not-run', async () => {
    const dir = changedRepo();
    const bin = standins({
      codex: {
        events: turnFailed(USAGE_LIMIT),
        answer: null,
        exit: 1,
        waitFor: 'claude-seen.json',
      },
      claude: { hang: true },
    });
    const r = await run(dir, ['diff'], { bin });
    expectDidNotRun(r, 'usage-limit');
    assert.ok(
      !existsSync(join(bin, 'claude-survived')),
      'the comparison read ran on to its own end',
    );
    const { pid } = seen(bin, 'claude');
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
    assert.equal(logOf(dir)[0].claude.state, 'stopped');
  });

  test('an unexpected error leaves no program running', async () => {
    const bin = standins({
      codex: { answerIsFolder: true, waitFor: 'claude-seen.json' },
      claude: { hang: true },
    });
    const r = await run(changedRepo(), ['diff'], { bin });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /EISDIR/);
    const { pid, cwd } = seen(bin, 'claude');
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
    assert.ok(
      !existsSync(join(bin, 'claude-survived')),
      'the comparison read ran on to its own end',
    );
    assert.ok(!existsSync(dirname(cwd)), 'the folder was left behind');
  });

  // --- the log -------------------------------------------------------------------------------------------------------

  test('a run in a worktree logs to the main checkout', async () => {
    const dir = changedRepo();
    const tree = join(fresh('trees'), 'side');
    git(dir, 'worktree', 'add', '-q', '-b', 'side', tree, 'work');
    const r = await run(tree, ['diff']);
    expectRan(r);
    assert.equal(logOf(dir)[0].id, r.id);
    assert.equal(logOf(dir)[0].target, 'side');
    assert.ok(existsSync(join(astraDir(dir), `${r.id}.md`)));
    assert.ok(!existsSync(astraDir(tree)));
  });

  test('record refuses a list that leaves a claim out, or a same-as that leads nowhere', async () => {
    const dir = changedRepo();
    const r = await run(dir, ['diff']);
    expectRan(r);
    const bad = [
      [r.id, '1=real'],
      [r.id, '1=real', '2=real', '3=minor'],
      [r.id, '1=real', '2=fine'],
      [r.id, '1=real', '1=minor', '2=real'],
      [r.id, '1=same-as-1', '2=real'],
      [r.id, '1=same-as-2', '2=same-as-1'],
      [r.id, '1=same-as-3', '2=real'],
      [r.id, '1=real', 'two=real'],
      ['20000101-000000-0000', '1=real', '2=real'],
    ];
    for (const args of bad) {
      const refused = await run(dir, ['record', ...args]);
      assert.equal(refused.status, 2, `${args}: ${refused.stdout}`);
    }
    assert.equal(logOf(dir).length, 1);

    const sources = logOf(dir)[0].sources;
    const good = await run(dir, ['record', r.id, '2=same-as-1', '1=real']);
    assert.equal(good.status, 0, good.stderr);
    const name = { astra: 'Astra', claude: 'Claude' };
    assert.ok(
      good.stdout.includes(`claim 1 (${name[sources[0]]}): real`),
      good.stdout,
    );
    assert.ok(
      good.stdout.includes(`claim 2 (${name[sources[1]]}): same-as-1`),
      good.stdout,
    );
    assert.match(good.stdout, /Astra alone 0, Claude alone 0, both 1/);
    assert.deepEqual(logOf(dir).at(-1).labels, {
      1: 'real',
      2: 'same-as-1',
    });
  });

  test('summary counts a claim both made as neither’s alone, keeps --test apart and lists the unlabelled', async () => {
    const dir = repo({ 'docs/plan.md': 'The plan.\n' });
    commit(dir, 'feat: Change', { 'src/a.ts': 'one\n' });
    const ran = async (args, plans) => {
      const r = await run(dir, args, { bin: standins(plans) });
      expectRan(r);
      return r.id;
    };
    const record = async (id, ...labels) => {
      const r = await run(dir, ['record', id, ...labels]);
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    /** Labels by who made the claim, since the list is shuffled. */
    const by = (id, astra, claude) =>
      logOf(dir)
        .find((e) => e.id === id)
        .sources.map(
          (source, i) => `${i + 1}=${source === 'astra' ? astra : claude}`,
        );

    const both = await ran(['diff']);
    await record(both, '1=real', '2=same-as-1');
    const apart = await ran(['diff']);
    await record(apart, '1=minor', '2=minor');
    await record(apart, ...by(apart, 'real', 'elsewhere')); // the later line wins
    const onlyAstra = await ran(['diff']);
    await record(onlyAstra, ...by(onlyAstra, 'real', 'wrong'));
    const failed = await ran(['diff'], { claude: null });
    // Without the comparison read it isn't an item: the three before it are.
    assert.match(await record(failed, '1=real'), /^diff: 3 of 15 items$/m);
    const quiet = await ran(['diff'], {
      codex: { answer: 'NO FINDINGS' },
      claude: { answer: 'NO FINDINGS' },
    });
    const unlabelled = await ran(['doc', 'docs/plan.md']);
    const trial = await ran(['doc', 'docs/plan.md', '--test']);
    assert.match(
      await record(trial, ...by(trial, 'minor', 'real')),
      /^doc: 0 of 15 items$/m,
    );
    await run(dir, ['diff', '--test'], {
      bin: standins({
        codex: { events: turnFailed(USAGE_LIMIT), answer: null, exit: 1 },
      }),
    });
    await run(dir, ['diff'], { bin: standins({ codex: null }) });

    const r = await run(dir, ['summary']);
    assert.equal(r.status, 0, r.stderr);
    const block = (title) => {
      const lines = r.stdout.split('\n');
      const at = lines.indexOf(title);
      assert.ok(at >= 0, `no ${title} in ${r.stdout}`);
      return lines.slice(at + 1, at + 5).map((line) => line.trim());
    };
    assert.deepEqual(block('doc'), [
      'ran: 1',
      'did-not-run: 0',
      'items that count: 0',
      'real or elsewhere: Astra alone 0, Claude alone 0, both 0',
    ]);
    assert.deepEqual(block('diff'), [
      'ran: 5',
      'did-not-run: 1 (not-installed 1)',
      'items that count: 4',
      'real or elsewhere: Astra alone 2, Claude alone 1, both 1',
    ]);
    assert.deepEqual(block('doc, --test runs'), [
      'ran: 1',
      'did-not-run: 0',
      'items that count: 1',
      'real or elsewhere: Astra alone 0, Claude alone 1, both 0',
    ]);
    assert.deepEqual(block('diff, --test runs'), [
      'ran: 0',
      'did-not-run: 1 (usage-limit 1)',
      'items that count: 0',
      'real or elsewhere: Astra alone 0, Claude alone 0, both 0',
    ]);
    assert.ok(r.stdout.includes(`no labels yet: ${unlabelled}\n`), r.stdout);
    assert.ok(!r.stdout.includes(quiet));
    assert.doesNotMatch(r.stdout, /keep|drop/i);
    assert.doesNotMatch(r.stdout, /cannot be read/);
  });

  /** A finished run's line, with what `record` and `summary` read of one. */
  const ranLine = (id, more = {}) => ({
    kind: 'run',
    id,
    type: 'diff',
    test: false,
    state: 'ran',
    claude: { state: 'ran' },
    sources: ['astra'],
    ...more,
  });
  const labelsLine = (id, time = '2026-12-30T05:19:00.000Z') => ({
    kind: 'labels',
    id,
    labels: { 1: 'real' },
    time,
  });
  const seed = (dir, ...entries) =>
    write(dir, {
      'docs/tmp/astra/runs.jsonl': entries
        .map((entry) => `${JSON.stringify(entry)}\n`)
        .join(''),
    });
  /** Label the one claim of a seeded run, and give what `record` printed. */
  const relabel = async (dir, id, env) => {
    const r = await run(dir, ['record', id, '1=real'], { env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };

  test('record counts the items of its kind, and from the 15th on points to section 7', async () => {
    const dir = changedRepo();
    const thirteen = Array.from({ length: 13 }, (_, i) => `counted-${i}`);
    seed(
      dir,
      ...thirteen.flatMap((id) => [ranLine(id), labelsLine(id)]),
      // None of these is an item of `diff`.
      ranLine('test-run', { test: true }),
      labelsLine('test-run'),
      ranLine('no-claude', { claude: { state: 'failed' } }),
      labelsLine('no-claude'),
      ranLine('unlabelled'),
      // Claude may have answered before Astra failed.
      ranLine('not-run', { state: 'did-not-run', sources: [] }),
      ranLine('a-doc', { type: 'doc' }),
      ranLine('fourteenth'),
      ranLine('fifteenth'),
      ranLine('sixteenth'),
    );
    const early = await relabel(dir, 'fourteenth');
    assert.match(early, /^diff: 14 of 15 items$/m);
    assert.doesNotMatch(early, /section 7|replaces/);
    assert.match(
      await relabel(dir, 'fifteenth'),
      /^diff: 15 of 15 items, so section 7 of the design applies$/m,
    );
    assert.match(
      await relabel(dir, 'sixteenth'),
      /^diff: 16 of 15 items, so section 7 of the design applies$/m,
    );
    assert.match(await relabel(dir, 'a-doc'), /^doc: 1 of 15 items$/m);
  });

  test('record over earlier labels gives the time of those it replaces, in Central time', async () => {
    const dir = changedRepo();
    // December is CST, UTC-6, and July is CDT, UTC-5.
    seed(
      dir,
      ranLine('winter'),
      ranLine('summer'),
      labelsLine('winter', '2026-12-28T10:00:00.000Z'),
      labelsLine('winter', '2026-12-30T05:19:00.000Z'),
      labelsLine('summer', '2026-07-01T05:19:00.000Z'),
    );
    // The machine's own zone plays no part.
    const env = { TZ: 'Asia/Tokyo' };
    assert.match(
      await relabel(dir, 'winter', env),
      /^replaces the labels recorded at 2026-12-29 23:19 CT$/m,
    );
    assert.match(
      await relabel(dir, 'summer', env),
      /^replaces the labels recorded at 2026-07-01 00:19 CT$/m,
    );
  });

  test('a line that was cut short does not take the next one with it', async () => {
    const dir = changedRepo();
    const half = '{"kind":"run","id":"20261230-000000-0000","type":"di';
    write(dir, { 'docs/tmp/astra/runs.jsonl': half });
    const events = [item('command_execution'), ...GOOD_EVENTS];
    const used = await run(dir, ['diff'], {
      bin: standins({ codex: { events } }),
    });
    expectDidNotRun(used, 'tool-use');
    assert.match(used.line, /; later runs are held until it is cleared$/);
    const next = standins();
    expectDidNotRun(await run(dir, ['diff'], { bin: next }), 'held');
    nothingSent(next);

    // The half line stays, on a line of its own, and no blank line is put between whole ones.
    const log = readFileSync(join(astraDir(dir), 'runs.jsonl'), 'utf8');
    assert.ok(log.startsWith(`${half}\n{`), log);
    assert.doesNotMatch(log, /\n\n/);
    const r = await run(dir, ['summary']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^lines of the log that cannot be read: 1$/m);
  });
});
