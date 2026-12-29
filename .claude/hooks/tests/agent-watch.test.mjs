// Tests for the agent watch hook (design: docs/superpowers/specs/2026-12-02-agent-watch-hook-design.md):
//   .claude/scripts/watch-agent.mjs      the watcher a Monitor runs (section 1)
//   .claude/hooks/agent-watch-remind.mjs the PostToolUse reminder on Agent and SendMessage (section 2)
//   .claude/hooks/agent-watch.sh         the Stop gate and the UserPromptSubmit release warning (section 3)
// Run (Git Bash; from PowerShell `bash` resolves to WSL): node --test .claude/hooks/tests/agent-watch.test.mjs
//
// The watcher runs for real against synthetic transcripts, meta files and git repos in temp folders, with
// --poll 0.1 (the 30 s tick, shortened) and TEMP/TMPDIR pointed at a temp folder so its state file lands
// there. Transcript times are set in the past, so the 4 and 10 minute thresholds need no waiting. The
// gate runs from a copy of the hooks in a temp folder laid out like .claude/, so its log is a throwaway.
// The reminder and the gate are fed fixture payloads (tests/fixtures/agent-watch.*.json: shaped like a
// 2026-12-02 capture, values made up) and synthetic variants of them.
// A check that something did NOT happen waits a few ticks first: it can pass too early under load, never
// fail by it.
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url)).replaceAll('\\', '/');
const HOOKS = `${HERE}/..`;
const WATCHER = `${HERE}/../../scripts/watch-agent.mjs`;
const REMIND = `${HOOKS}/agent-watch-remind.mjs`;
const FIXTURES = `${HERE}/fixtures`;
const fixture = (name) =>
  readFileSync(`${FIXTURES}/agent-watch.${name}.json`, 'utf8');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BS = String.fromCharCode(92);

// --- temp folders and child cleanup ---------------------------------------------------------------

const bases = [];
const watchers = [];
after(async () => {
  for (const w of watchers) w.proc.kill();
  await sleep(200);
  for (const b of bases)
    rmSync(b, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 100,
    });
});
function tmp(prefix = 'aw-') {
  const d = mkdtempSync(join(tmpdir(), prefix)).replaceAll('\\', '/');
  bases.push(d);
  return d;
}

async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

// --- transcript entries (shapes read from real agent transcripts) ----------------------------------

const iso = (minAgo) => new Date(Date.now() - minAgo * 60_000).toISOString();
const prompt = (text, ago = 30) => ({
  type: 'user',
  message: { role: 'user', content: text },
  timestamp: iso(ago),
});
const toolUse = (id, name, input, ago) => ({
  type: 'assistant',
  message: {
    role: 'assistant',
    stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id, name, input }],
  },
  timestamp: iso(ago),
});
const bash = (id, command, ago) => toolUse(id, 'Bash', { command }, ago);
// A real transcript writes each tool_use of one assistant message as its own entry, under one message.id.
const bashIn = (messageId, id, command, ago) => {
  const e = bash(id, command, ago);
  e.message.id = messageId;
  return e;
};
const result = (id, ago) => ({
  type: 'user',
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
  },
  timestamp: iso(ago),
});
const say = (text, ago, stop = 'end_turn') => ({
  type: 'assistant',
  message: {
    role: 'assistant',
    stop_reason: stop,
    content: [{ type: 'text', text }],
  },
  timestamp: iso(ago),
});
// api-request-blob entries replay earlier tool_use blocks and carry no timestamp.
const blob = (id, command) => ({
  type: 'api-request-blob',
  hash: 'h',
  message: {
    role: 'assistant',
    content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }],
  },
});

const lineOf = (e) => (typeof e === 'string' ? e : JSON.stringify(e));
function writeTranscript(dir, agentId, entries) {
  const path = `${dir}/agent-${agentId}.jsonl`;
  writeFileSync(path, entries.map((e) => `${lineOf(e)}\n`).join(''));
  return path;
}
const append = (path, ...entries) =>
  appendFileSync(path, entries.map((e) => `${lineOf(e)}\n`).join(''));
function writeMeta(transcript, meta, mtimeAgoMin = 0) {
  const path = transcript.replace(/\.jsonl$/, '.meta.json');
  writeFileSync(path, JSON.stringify(meta));
  const t = new Date(Date.now() - mtimeAgoMin * 60_000);
  utimesSync(path, t, t);
  return path;
}

// --- git (a plain repo is enough: the watcher only runs `git -C <dir>`) -------------------------------

function git(dir, ...args) {
  const r = spawnSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t.t',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'init.defaultBranch=main',
      ...args,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
// The same, for a command that is expected to fail or stop (a rebase at a conflict): no assertion on the status.
function gitRaw(dir, args, env = {}) {
  const r = spawnSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t.t',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { encoding: 'utf8', env: { ...process.env, ...env } },
  );
  return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}
function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'commit', '--allow-empty', '-q', '-m', 'init');
  return dir;
}
function commit(dir, subject) {
  git(dir, 'commit', '--allow-empty', '-q', '-m', subject);
  return git(dir, 'rev-parse', '--short', 'HEAD');
}
// A commit that changes a file, for a rebase that has something to replay.
function commitFile(dir, file, subject) {
  writeFileSync(`${dir}/${file}`, `${subject}\n`);
  git(dir, 'add', '--', file);
  git(dir, 'commit', '-q', '-m', subject);
  return git(dir, 'rev-parse', '--short', 'HEAD');
}

// --- the watcher process ---------------------------------------------------------------------------

const AGENT = 'a0123456789abcdef';
function startWatcher(
  transcript,
  { root, tmpDir, args = [], poll = '0.1' } = {},
) {
  const w = { lines: [], err: '', code: null, tmpDir };
  const env = { ...process.env, TEMP: tmpDir, TMP: tmpDir, TMPDIR: tmpDir };
  w.proc = spawn(
    process.execPath,
    [WATCHER, transcript, '--root', root, '--poll', poll, ...args],
    {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let buf = '';
  w.proc.stdout.setEncoding('utf8');
  w.proc.stdout.on('data', (c) => {
    buf += c;
    const parts = buf.split('\n');
    buf = parts.pop();
    for (const p of parts) if (p) w.lines.push(p);
  });
  w.proc.stderr.setEncoding('utf8');
  w.proc.stderr.on('data', (c) => (w.err += c));
  w.proc.on('exit', (code) => (w.code = code ?? -1));
  w.count = (re) => w.lines.filter((l) => re.test(l)).length;
  // A watcher that has exited will print no more: fail at once, with what it said, instead of timing out.
  const alive = (what) => {
    if (w.code !== null && w.code !== 0)
      throw new Error(
        `watcher exited ${w.code} before ${what}; stderr: ${w.err}`,
      );
  };
  w.until = (fn, what, ms = 20_000) =>
    until(() => (alive(what), fn()), ms, what);
  w.waitFor = (re, ms = 20_000) =>
    until(
      () => (alive(re), w.lines.find((l) => re.test(l))),
      ms,
      `${re} in ${JSON.stringify(w.lines)}`,
    );
  w.waitCount = (re, n, ms = 20_000) =>
    until(
      () => (alive(re), w.count(re) >= n),
      ms,
      `${n} x ${re} in ${JSON.stringify(w.lines)}`,
    );
  w.waitExit = (ms = 20_000) =>
    until(() => w.code !== null, ms, `exit (lines ${JSON.stringify(w.lines)})`);
  w.stop = async () => {
    w.proc.kill();
    await until(() => w.code !== null, 5000, 'kill');
  };
  w.state = () => {
    const f = `${tmpDir}/claude-watch-agent/${AGENT}.json`;
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
  };
  watchers.push(w);
  return w;
}

// A run: temp project root, temp state folder, transcript with the given entries.
function setup(entries, { name = AGENT } = {}) {
  const root = tmp('aw-root-');
  const tmpDir = tmp('aw-tmp-');
  const dir = tmp('aw-sub-');
  const transcript = writeTranscript(dir, name, entries);
  return { root, tmpDir, dir, transcript };
}
const worktree = (root, name) => `${root}/.worktrees/${name}`;

// ======================================================================================================
// The watcher
// ======================================================================================================

describe('watcher: PENDING and resumed', () => {
  test('a call with no result after 4 minutes reports PENDING, once, with its command', async () => {
    const s = setup([prompt('do it'), bash('t1', 'echo hi', 5)]);
    const w = startWatcher(s.transcript, s);
    const line = await w.waitFor(/PENDING/);
    assert.match(
      line,
      /^\d\d:\d\d PENDING 5 min, no result \(likely a permission prompt\): Bash echo hi$/,
    );
    // A later call, still pending, is the sentinel that the first one was not reported twice.
    append(s.transcript, bash('t2', 'echo two', 6));
    await w.waitCount(/PENDING/, 2);
    await sleep(500);
    assert.equal(w.count(/PENDING.*echo hi$/), 1);
    assert.equal(w.count(/PENDING.*echo two$/), 1);
    await w.stop();
  });

  test('a call younger than --pending is not reported; one past it is', async () => {
    const s = setup([
      prompt('do it'),
      bash('t1', 'echo young', 1),
      bash('t2', 'echo old', 5),
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/PENDING.*echo old/);
    await sleep(400);
    assert.equal(w.count(/echo young/), 0);
    await w.stop();
  });

  test('--pending moves the threshold', async () => {
    const s = setup([prompt('do it'), bash('t1', 'echo hi', 1.5)]);
    const w = startWatcher(s.transcript, { ...s, args: ['--pending', '1'] });
    await w.waitFor(/PENDING 2 min.*echo hi/);
    await w.stop();
  });

  test('the command is cut at its first ask-rule verb', async () => {
    const cases = [
      ['cd /f/x && echo a && rm -rf /tmp/scratch', 'rm -rf /tmp/scratch'],
      ['cd /x && sudo apt update', 'sudo apt update'],
      ['echo a; chmod 777 f', 'chmod 777 f'],
      ['echo a && sed -i s/a/b/ f.txt', 'sed -i s/a/b/ f.txt'],
      ['cd /x && git restore src/a.ts', 'git restore src/a.ts'],
      ['cd /x && git checkout -- a.ts', 'git checkout -- a.ts'],
      ['cd /x && git reset --hard HEAD~1', 'git reset --hard HEAD~1'],
      ['cd /x && git clean -fd', 'git clean -fd'],
      ['cd /x && git push origin main', 'git push origin main'],
      ['cd /x && git branch -D old', 'git branch -D old'],
      [
        'cd /x && git branch --delete --force old',
        'git branch --delete --force old',
      ],
      ['cd /x && git commit --amend -m x', 'git commit --amend -m x'],
      ['cd /x && git rebase -i HEAD~3', 'git rebase -i HEAD~3'],
      [
        'cd /x && git rebase --interactive HEAD~3',
        'git rebase --interactive HEAD~3',
      ],
    ];
    const s = setup([
      prompt('do it'),
      ...cases.map(([cmd], i) => bash(`t${i}`, cmd, 5)),
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitCount(/PENDING/, cases.length);
    for (const [, want] of cases) {
      assert.ok(
        w.lines.some((l) => l.endsWith(`: Bash ${want}`)),
        `no line ending in "Bash ${want}": ${JSON.stringify(w.lines)}`,
      );
    }
    await w.stop();
  });

  test('a command with no ask-rule verb starts at its beginning; --rm and words ending in rm are no verb', async () => {
    const cmds = ['cd /x && docker run --rm img', 'cd /x && npm run perform'];
    const s = setup([
      prompt('do it'),
      ...cmds.map((c, i) => bash(`t${i}`, c, 5)),
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitCount(/PENDING/, 2);
    for (const c of cmds)
      assert.ok(
        w.lines.some((l) => l.endsWith(`: Bash ${c}`)),
        JSON.stringify(w.lines),
      );
    await w.stop();
  });

  test('the command text is capped at 300 characters', async () => {
    const long = `rm -rf ${'x'.repeat(1000)}`;
    const s = setup([prompt('do it'), bash('t1', long, 5)]);
    const w = startWatcher(s.transcript, s);
    const line = await w.waitFor(/PENDING/);
    assert.equal(line.split(': Bash ')[1], long.slice(0, 300));
    await w.stop();
  });

  test('a non-Bash call is shown by its file path or pattern', async () => {
    const s = setup([
      prompt('do it'),
      toolUse('t1', 'Edit', { file_path: 'F:/x/a.ts', old_string: 'a' }, 5),
    ]);
    const w = startWatcher(s.transcript, s);
    assert.match(await w.waitFor(/PENDING/), /: Edit F:\/x\/a\.ts$/);
    await w.stop();
  });

  test('resumed is printed for a call reported PENDING, and for no other', async () => {
    const s = setup([
      prompt('do it'),
      bash('t1', 'echo fast', 5),
      result('t1', 4.9),
      bash('t2', 'echo slow', 5),
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/PENDING.*echo slow/);
    append(s.transcript, result('t2', 0));
    assert.match(
      await w.waitFor(/resumed/),
      /^\d\d:\d\d resumed: Bash got its result$/,
    );
    await sleep(300);
    assert.equal(
      w.count(/resumed/),
      1,
      'the call answered before it ever read as pending prints no resumed',
    );
    await w.stop();
  });

  // A call the harness doesn't run alongside the others waits for the earlier calls of its message, so its
  // PENDING clock starts no sooner than their results. In the tests below the last call is the sentinel:
  // one tick checks the calls in order, so once its line is out, an earlier call's line would be too.
  test("a call queued behind an earlier call of its message counts from that call's result", async () => {
    const s = setup([
      prompt('do it'),
      bashIn('m1', 'a1', 'echo ahead a', 9),
      bashIn('m1', 'a2', 'echo queued a', 9),
      result('a1', 2),
      bashIn('m2', 'b1', 'echo ahead b', 9),
      bashIn('m2', 'b2', 'echo queued b', 9),
      result('b1', 5),
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/PENDING.*echo queued b/);
    await sleep(400);
    assert.equal(w.count(/echo queued a/), 0, '2 min since the result ahead');
    assert.equal(w.count(/PENDING 5 min.*echo queued b$/), 1);
    assert.equal(w.count(/PENDING/), 1, JSON.stringify(w.lines));
    await w.stop();
  });

  test('a result moves no clock in another message', async () => {
    const s = setup([
      prompt('do it'),
      bashIn('m1', 'a1', 'echo answered', 9),
      bashIn('m2', 'b1', 'echo other message', 9),
      result('a1', 2),
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/PENDING 9 min.*echo other message$/);
    await w.stop();
  });

  test('a result moves no clock of a call recorded before the answered one', async () => {
    const s = setup([
      prompt('do it'),
      bashIn('m1', 'a1', 'echo ahead', 9),
      bashIn('m1', 'a2', 'echo answered', 9),
      result('a2', 2),
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/PENDING 9 min.*echo ahead$/);
    await w.stop();
  });

  test('every later call of a message waits, and counts from the last result ahead of it', async () => {
    const three = (m, p) =>
      [1, 2, 3].map((n) => bashIn(m, `${p}${n}`, `echo ${p}${n}`, 12));
    const s = setup([
      prompt('do it'),
      // c: both calls ahead of the third are answered, the second one late.
      ...three('m1', 'c'),
      result('c1', 9),
      result('c2', 2),
      // d: only the first is answered, so both calls behind it count from that result.
      ...three('m2', 'd'),
      result('d1', 2),
      // e: as c, with the second result long enough ago to alarm.
      ...three('m3', 'e'),
      result('e1', 9),
      result('e2', 5),
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/PENDING.*echo e3/);
    await sleep(400);
    assert.equal(w.count(/echo c3$/), 0, 'counts from c2, not from c1');
    assert.equal(w.count(/echo d[23]$/), 0, 'every later call, not the next');
    assert.equal(w.count(/PENDING 5 min.*echo e3$/), 1);
    assert.equal(w.count(/PENDING/), 1, JSON.stringify(w.lines));
    await w.stop();
  });

  test('a call already reported PENDING keeps its alert when the call ahead is answered, and is resumed', async () => {
    const s = setup([
      prompt('do it'),
      bashIn('m1', 'a1', 'echo ahead', 9),
      bashIn('m1', 'a2', 'echo behind', 9),
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitCount(/PENDING/, 2);
    // Old enough that a re-armed alert would print again at once.
    append(s.transcript, result('a1', 5));
    await w.waitCount(/resumed/, 1);
    await sleep(400);
    assert.equal(w.count(/PENDING.*echo behind$/), 1);
    append(s.transcript, result('a2', 0));
    await w.waitCount(/resumed/, 2);
    assert.equal(w.count(/PENDING/), 2, JSON.stringify(w.lines));
    await w.stop();
  });

  test('a call whose entry has no message id is a message of its own', async () => {
    const s = setup([
      prompt('do it'),
      bash('a1', 'echo answered', 9),
      bash('a2', 'echo no id', 9),
      result('a1', 2),
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/PENDING 9 min.*echo no id$/);
    await w.stop();
  });

  test('a result only moves a clock forward: an older one and one with no time change nothing', async () => {
    const noTime = result('b1', 2);
    delete noTime.timestamp;
    const s = setup([
      prompt('do it'),
      bashIn('m1', 'a1', 'echo ahead a', 9),
      bashIn('m1', 'a2', 'echo younger', 2),
      result('a1', 5),
      bashIn('m2', 'b1', 'echo ahead b', 9),
      bashIn('m2', 'b2', 'echo behind no time', 9),
      noTime,
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/PENDING 9 min.*echo behind no time$/);
    await sleep(400);
    assert.equal(w.count(/echo younger/), 0, 'its own time is the later one');
    await w.stop();
  });

  test('api-request-blob replays of old tool_use blocks raise no PENDING', async () => {
    const s = setup([
      prompt('do it', 30),
      say('working', 20),
      blob('old1', 'rm -rf old'),
      bash('t2', 'echo real', 5),
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/PENDING.*echo real/);
    await sleep(400);
    assert.equal(w.count(/PENDING/), 1, JSON.stringify(w.lines));
    assert.equal(w.count(/rm -rf old/), 0);
    await w.stop();
  });

  test('a partial last line is completed on the next read, a split multibyte character included', async () => {
    const s = setup([prompt('do it', 30)]);
    const w = startWatcher(s.transcript, s);
    const full = Buffer.from(
      `${JSON.stringify(bash('t1', 'echo caf\u00e9 \u26a0 done', 5))}\n`,
      'utf8',
    );
    const cut = full.indexOf(Buffer.from('\u26a0', 'utf8')) + 1; // inside the 3-byte character
    const fd = openSync(s.transcript, 'a');
    writeSync(fd, full.subarray(0, cut));
    await sleep(500);
    assert.equal(w.count(/PENDING/), 0, 'half a line is not an entry yet');
    writeSync(fd, full.subarray(cut));
    closeSync(fd);
    assert.match(
      await w.waitFor(/PENDING/),
      /: Bash echo caf\u00e9 \u26a0 done$/,
    );
    await w.stop();
  });

  test('a transcript that does not exist yet does not stop the watcher, and is reported once', async () => {
    const root = tmp('aw-root-');
    const tmpDir = tmp('aw-tmp-');
    const dir = tmp('aw-sub-');
    const path = `${dir}/agent-${AGENT}.jsonl`;
    const w = startWatcher(path, { root, tmpDir });
    await w.waitFor(/cannot read transcript/);
    await sleep(400);
    assert.equal(w.count(/cannot read transcript/), 1);
    assert.equal(w.code, null, 'still running');
    writeFileSync(
      path,
      `${JSON.stringify(prompt('x'))}\n${JSON.stringify(bash('t1', 'echo hi', 5))}\n`,
    );
    await w.waitFor(/PENDING/);
    await w.stop();
  });

  test('no transcript argument is a usage error', () => {
    const r = spawnSync(process.execPath, [WATCHER], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /usage/);
  });
});

describe('watcher: QUIET', () => {
  test('no entries for 10 minutes with nothing pending reports QUIET, once per spell', async () => {
    const s = setup([prompt('do it', 30), say('on it', 11, 'tool_use')]);
    const w = startWatcher(s.transcript, s);
    assert.match(await w.waitFor(/QUIET/), /^\d\d:\d\d QUIET 11 min: /);
    await sleep(500);
    assert.equal(w.count(/QUIET/), 1, 'one per spell, not one per tick');
    append(s.transcript, say('back', 10.5, 'tool_use')); // the transcript grew: a new spell
    await w.waitCount(/QUIET/, 2);
    await w.stop();
  });

  test('an end_turn with no finished meta is QUIET after 10 minutes, not DONE', async () => {
    const s = setup([
      prompt('do it', 30),
      say('waiting on the background command', 12, 'end_turn'),
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/QUIET 12 min/);
    await sleep(400);
    assert.equal(w.count(/DONE/), 0);
    assert.equal(w.code, null);
    await w.stop();
  });

  test('a call that got its result is no longer pending: QUIET still comes', async () => {
    const s = setup([
      prompt('do it', 30),
      bash('t1', 'echo hi', 12),
      result('t1', 11.9),
      say('thinking', 11, 'tool_use'),
    ]);
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/QUIET 11 min/);
    assert.equal(w.count(/PENDING/), 0);
    await w.stop();
  });

  test('a pending call suppresses QUIET; a recent entry means no QUIET', async () => {
    const s = setup([prompt('do it', 30), bash('t1', 'echo hi', 11)]);
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/PENDING/);
    await sleep(400);
    assert.equal(w.count(/QUIET/), 0);
    await w.stop();
    const s2 = setup([prompt('do it', 30), say('busy', 1, 'tool_use')]);
    const w2 = startWatcher(s2.transcript, s2);
    await sleep(500);
    assert.equal(w2.count(/QUIET/), 0);
    await w2.stop();
  });

  test('--quiet moves the threshold', async () => {
    const s = setup([prompt('do it', 30), say('on it', 3, 'tool_use')]);
    const w = startWatcher(s.transcript, { ...s, args: ['--quiet', '2'] });
    await w.waitFor(/QUIET 3 min/);
    await w.stop();
  });
});

describe('watcher: DONE', () => {
  test('finished:true with a meta at least as new as the last entry, on two ticks: DONE, then exit 0', async () => {
    const s = setup([prompt('do it', 30), say('all done', 1, 'tool_use')]);
    writeMeta(s.transcript, { agentType: 'implementer', finished: true });
    const t0 = Date.now();
    const w = startWatcher(s.transcript, { ...s, poll: '0.8' });
    assert.match(
      await w.waitFor(/DONE/),
      /^\d\d:\d\d DONE: the agent finished$/,
    );
    assert.ok(
      Date.now() - t0 >= 800,
      `DONE came ${Date.now() - t0} ms after start: it needs two ticks`,
    );
    await w.waitExit();
    assert.equal(w.code, 0);
  });

  test('a meta older than the last entry (a resumed agent) is not done until it is rewritten', async () => {
    const s = setup([prompt('do it', 30), say('resumed work', 1, 'tool_use')]);
    const meta = writeMeta(s.transcript, { finished: true }, 10);
    const w = startWatcher(s.transcript, s);
    await sleep(700);
    assert.equal(w.count(/DONE/), 0);
    assert.equal(w.code, null);
    const now = new Date();
    utimesSync(meta, now, now);
    await w.waitFor(/DONE/);
    await w.waitExit();
    assert.equal(w.code, 0);
  });

  test('a meta with no finished key, finished false or not true, and an unreadable meta, are not done', async () => {
    const s = setup([prompt('do it', 30), say('still going', 1, 'tool_use')]);
    const meta = writeMeta(s.transcript, { agentType: 'implementer' });
    const w = startWatcher(s.transcript, s);
    await sleep(400);
    for (const text of [
      '{"finished":false}',
      '{"finished":"true"}',
      '{"finished":1}',
      '{"finished": tr',
      '',
    ]) {
      writeFileSync(meta, text);
      await sleep(400);
    }
    assert.equal(w.count(/DONE/), 0);
    assert.equal(w.code, null);
    writeFileSync(meta, '{"finished":true}'); // and the control: the same watcher does see a real finish
    await w.waitFor(/DONE/);
    await w.waitExit();
  });

  test('an agent that finished long ago is DONE, not QUIET', async () => {
    const s = setup([prompt('do it', 60), say('all done', 40, 'tool_use')]);
    writeMeta(s.transcript, { finished: true });
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/DONE/);
    await w.waitExit();
    assert.equal(w.count(/QUIET/), 0, JSON.stringify(w.lines));
  });

  test('a call still pending when the agent finished does not stop DONE', async () => {
    const s = setup([prompt('do it', 30), bash('t1', 'echo hi', 5)]);
    writeMeta(s.transcript, { finished: true });
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/DONE/);
    await w.waitExit();
    assert.equal(w.code, 0);
  });

  test('a commit made just before the agent finished is reported before the watcher exits', async () => {
    const s = setup([
      prompt(`work in ${'F:/x'}/.worktrees/wt`, 30),
      say('working', 1, 'tool_use'),
    ]);
    const repo = initRepo(worktree(s.root, 'wt'));
    const w = startWatcher(s.transcript, { ...s, poll: '0.4' });
    await w.until(() => w.state(), 'the baseline');
    const sha = commit(repo, 'last commit');
    writeMeta(s.transcript, { finished: true });
    await w.waitExit();
    const iCommit = w.lines.findIndex((l) =>
      l.endsWith(`commit: ${sha} last commit`),
    );
    const iDone = w.lines.findIndex((l) => /DONE/.test(l));
    assert.ok(iCommit >= 0 && iDone > iCommit, JSON.stringify(w.lines));
  });
});

describe('watcher: the worktree and its commits', () => {
  test('a worktree named with backslashes in the prompt: new commits are listed, oldest first, the baseline is silent', async () => {
    const root = tmp('aw-root-');
    const tmpDir = tmp('aw-tmp-');
    const dir = tmp('aw-sub-');
    const repo = initRepo(worktree(root, 'a'));
    const winRoot = root.replaceAll('/', BS);
    const transcript = writeTranscript(dir, AGENT, [
      prompt(`Work in ${winRoot}${BS}.worktrees${BS}a and commit there.`),
      say('on it', 1, 'tool_use'),
    ]);
    const w = startWatcher(transcript, { root, tmpDir });
    await w.until(() => w.state(), 'the baseline');
    assert.equal(
      w.count(/commit:/),
      0,
      'the commit that was HEAD at the start is not reported',
    );
    const c1 = commit(repo, 'first');
    const c2 = commit(repo, 'second');
    const c3 = commit(repo, 'third subject here');
    await w.waitFor(new RegExp(`commit: ${c3} third subject here$`));
    const commits = w.lines
      .filter((l) => /commit:/.test(l))
      .map((l) => l.replace(/^\d\d:\d\d /, ''));
    assert.deepEqual(commits, [
      `commit: ${c1} first`,
      `commit: ${c2} second`,
      `commit: ${c3} third subject here`,
    ]);
    await w.stop();
  });

  test('a later cd into another worktree wins, from a Bash or a PowerShell command', async () => {
    const root = tmp('aw-root-');
    const tmpDir = tmp('aw-tmp-');
    const dir = tmp('aw-sub-');
    const a = initRepo(worktree(root, 'a'));
    const b = initRepo(worktree(root, 'b'));
    const transcript = writeTranscript(dir, AGENT, [
      prompt(`Work in ${root}/.worktrees/a.`),
      say('on it', 1, 'tool_use'),
    ]);
    const w = startWatcher(transcript, { root, tmpDir });
    await w.until(() => w.state()?.worktree === 'a', 'baseline a');
    append(
      transcript,
      bash('t1', `cd ${root}/.worktrees/b && git status`, 0.5),
      result('t1', 0.4),
    );
    await w.until(() => w.state()?.worktree === 'b', 'baseline b');
    commit(a, 'in a');
    const cb = commit(b, 'in b');
    await w.waitFor(new RegExp(`commit: ${cb} in b$`));
    await sleep(400);
    assert.equal(
      w.count(/in a$/),
      0,
      'the earlier worktree is no longer watched',
    );
    append(
      transcript,
      toolUse(
        't2',
        'PowerShell',
        {
          command: `Set-Location ${root.replaceAll('/', BS)}${BS}.worktrees${BS}a`,
        },
        0.3,
      ),
      result('t2', 0.2),
    );
    await w.until(() => w.state()?.worktree === 'a', 'back to a');
    await w.stop();
  });

  test('a trailing sentence period or a bare dot is not part of the worktree name', async () => {
    const root = tmp('aw-root-');
    const tmpDir = tmp('aw-tmp-');
    const dir = tmp('aw-sub-');
    initRepo(worktree(root, 'a'));
    const transcript = writeTranscript(dir, AGENT, [
      prompt(`Commit in ${root}/.worktrees/a.`),
      say('ok', 1, 'tool_use'),
    ]);
    const w = startWatcher(transcript, { root, tmpDir });
    await w.until(() => w.state()?.worktree === 'a', 'baseline a');
    append(
      transcript,
      bash('t1', `ls ${root}/.worktrees/..`, 0.5),
      result('t1', 0.4),
    );
    await sleep(500);
    assert.equal(w.state().worktree, 'a', '.worktrees/.. names no worktree');
    await w.stop();
  });

  test('no worktree named: no commit is reported and nothing breaks', async () => {
    const s = setup([
      prompt('Just read some files.'),
      say('ok', 1, 'tool_use'),
    ]);
    initRepo(worktree(s.root, 'a'));
    const w = startWatcher(s.transcript, s);
    append(s.transcript, bash('t1', 'echo hi', 5));
    await w.waitFor(/PENDING/); // the watcher is up and ticking
    commit(worktree(s.root, 'a'), 'x');
    await sleep(500);
    assert.equal(w.count(/commit:/), 0);
    assert.equal(w.state(), null);
    await w.stop();
  });

  test('a merge from main lists only the merge commit', async () => {
    const s = setup([prompt('x'), say('ok', 1, 'tool_use')]);
    const repo = initRepo(worktree(s.root, 'wt'));
    git(repo, 'branch', 'side');
    git(repo, 'checkout', '-q', 'side');
    commit(repo, 'side one');
    commit(repo, 'side two');
    git(repo, 'checkout', '-q', 'main');
    append(
      s.transcript,
      bash('t1', `cd ${s.root}/.worktrees/wt && ls`, 0.5),
      result('t1', 0.4),
    );
    const w = startWatcher(s.transcript, s);
    await w.until(() => w.state(), 'the baseline');
    const own = commit(repo, 'own work');
    await w.waitFor(new RegExp(`commit: ${own} own work$`));
    git(repo, 'merge', '--no-ff', '--no-edit', 'side');
    const merge = git(repo, 'rev-parse', '--short', 'HEAD');
    await w.waitFor(new RegExp(`commit: ${merge} `));
    await sleep(400);
    assert.equal(w.count(/side (one|two)/), 0, JSON.stringify(w.lines));
    assert.equal(w.count(/commit:/), 2);
    await w.stop();
  });

  test('a new HEAD is reported only once it has stayed the same for a second read at least a second later', async () => {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/wt`),
      say('ok', 1, 'tool_use'),
    ]);
    const repo = initRepo(worktree(s.root, 'wt'));
    const w = startWatcher(s.transcript, s);
    await w.until(() => w.state(), 'the baseline');
    const c = commit(repo, 'settled');
    const t0 = Date.now(); // the commit is in the repo from here on
    await w.waitFor(new RegExp(`commit: ${c} settled$`));
    assert.ok(
      Date.now() - t0 >= 900,
      `reported ${Date.now() - t0} ms after the commit: no 1 s stability wait`,
    );
    await w.stop();
  });

  test('a worktree created after the start gets a silent baseline, then its commits are reported', async () => {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/late`),
      say('ok', 1, 'tool_use'),
    ]);
    const w = startWatcher(s.transcript, s);
    await sleep(400);
    const repo = initRepo(worktree(s.root, 'late'));
    await w.until(() => w.state(), 'the baseline of the new worktree');
    assert.equal(
      w.count(/commit:/),
      0,
      'its first HEAD is the baseline, not news',
    );
    const c = commit(repo, 'after the baseline');
    await w.waitFor(new RegExp(`commit: ${c} after the baseline$`));
    await w.stop();
  });

  test('an amend gives one HEAD moved line, the new HEAD is the baseline, and later commits go on', async () => {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/wt`),
      say('ok', 1, 'tool_use'),
    ]);
    const repo = initRepo(worktree(s.root, 'wt'));
    const w = startWatcher(s.transcript, s);
    await w.until(() => w.state(), 'the baseline');
    const before = commit(repo, 'before amend');
    await w.waitFor(/commit:.*before amend/);
    git(repo, 'commit', '--amend', '--allow-empty', '-q', '-m', 'after amend');
    const after = git(repo, 'rev-parse', '--short', 'HEAD');
    const moved = await w.waitFor(/HEAD moved/);
    assert.match(
      moved,
      new RegExp(`^\\d\\d:\\d\\d HEAD moved: ${before} -> ${after}$`),
    );
    const next = commit(repo, 'next commit');
    await w.waitFor(new RegExp(`commit: ${next} next commit$`));
    await sleep(300);
    assert.equal(w.count(/HEAD moved/), 1);
    assert.equal(w.count(/after amend/), 0);
    await w.stop();
  });

  // A rebase, cherry-pick or revert of several commits that stops at a conflict leaves HEAD on an
  // intermediate commit for as long as the agent takes to resolve it. These tests hold the operation
  // there and prove the watcher ran whole ticks in that state (two PENDING sentinels: the second prints on
  // a later tick than the first, so one tick's commit check finished in the stopped state), instead of
  // racing a tick against a rebase that finishes in milliseconds.
  async function opSetup(args = []) {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/wt`),
      say('ok', 1, 'tool_use'),
    ]);
    const main = initRepo(s.root); // the main checkout: a linked worktree shares its history
    commitFile(main, 'base.txt', 'base');
    const wt = worktree(s.root, 'wt');
    git(main, 'worktree', 'add', '-q', wt, '-b', 'feat');
    const w = startWatcher(s.transcript, { ...s, args });
    await w.until(() => w.state(), 'the baseline');
    const w1 = commitFile(wt, 'w1.txt', 'work one');
    const w2 = commitFile(wt, 'w2.txt', 'work two');
    await w.waitFor(new RegExp(`commit: ${w2} work two$`));
    return { s, main, wt, w, w1, w2 };
  }
  // Proves the watcher ran whole ticks, and a pair of commit checks more than its 1 s STABLE_MS apart, in the
  // current state: sentinel A, 1.5 s, sentinel B, sentinel C. A PENDING prints before the same tick's commit
  // check, so C's line means the tick that printed B (1.5 s after A) finished its check; and a HEAD that tick
  // would have reported had been first seen at A's tick or earlier, over 1 s before. Slow ticks make this wait
  // longer, never shorter, so a load spike can't turn the negative checks vacuous.
  async function ticksInThisState(t, label) {
    const sentinel = async (n) => {
      append(t.s.transcript, bash(`${label}${n}`, `echo ${label}-${n}`, 5));
      await t.w.waitFor(new RegExp(`PENDING.*echo ${label}-${n}$`));
    };
    await sentinel('a');
    await sleep(1500);
    await sentinel('b');
    await sentinel('c');
  }
  const commitLines = (w) =>
    w.lines
      .filter((l) => /commit:/.test(l))
      .map((l) => l.replace(/^\d\d:\d\d /, ''));

  for (const [backend, rebaseArgs] of [
    ['merge backend (rebase-merge)', ['rebase', 'main']],
    ['apply backend (rebase-apply)', ['rebase', '--apply', 'main']],
  ]) {
    test(`a rebase stopped at a conflict reports nothing, then one HEAD moved to the final HEAD, no replayed commits: ${backend}`, async () => {
      const t = await opSetup();
      commitFile(t.main, 'w2.txt', 'main wrote w2 too'); // add/add conflict when w2 is replayed
      const stopped = gitRaw(t.wt, rebaseArgs);
      assert.notEqual(
        stopped.status,
        0,
        `the rebase should stop at the conflict: ${stopped.stdout}${stopped.stderr}`,
      );
      const intermediate = git(t.wt, 'rev-parse', '--short', 'HEAD'); // the replayed w1
      assert.notEqual(intermediate, t.w1);
      await ticksInThisState(t, 'stopped');
      assert.equal(
        t.w.count(/HELD/),
        0,
        'HELD only after --quiet (10 min here): nothing is said yet',
      );
      assert.equal(
        t.w.count(/HEAD moved/),
        0,
        `a tick read the intermediate HEAD: ${JSON.stringify(t.w.lines)}`,
      );
      assert.deepEqual(
        commitLines(t.w),
        [`commit: ${t.w1} work one`, `commit: ${t.w2} work two`],
        'nothing new while stopped',
      );
      writeFileSync(`${t.wt}/w2.txt`, 'resolved\n');
      git(t.wt, 'add', '--', 'w2.txt');
      const done = gitRaw(t.wt, ['rebase', '--continue'], {
        GIT_EDITOR: 'true',
      });
      assert.equal(done.status, 0, `${done.stdout}${done.stderr}`);
      const final = git(t.wt, 'rev-parse', '--short', 'HEAD');
      assert.ok(![t.w2, intermediate].includes(final));
      const moved = await t.w.waitFor(/HEAD moved/);
      assert.match(
        moved,
        new RegExp(`^\\d\\d:\\d\\d HEAD moved: ${t.w2} -> ${final}$`),
      );
      await ticksInThisState(t, 'finished');
      assert.equal(t.w.count(/HEAD moved/), 1, JSON.stringify(t.w.lines));
      assert.deepEqual(
        commitLines(t.w),
        [`commit: ${t.w1} work one`, `commit: ${t.w2} work two`],
        'none of the replayed commits',
      );
      await t.w.stop();
    });
  }

  // A cherry-pick or revert only ADDS commits on HEAD's first-parent line, so the commits it has made when it
  // stops at a conflict are real, and are reported while it waits. Only a rebase (or a bisect) rewrites or
  // moves HEAD through commits that are not the agent's.
  test('a cherry-pick of two commits stopped on the second: the first is reported while it waits, the second once it is continued', async () => {
    const t = await opSetup();
    git(t.main, 'checkout', '-q', '-b', 'other');
    commitFile(t.main, 'x1.txt', 'cherry one');
    commitFile(t.main, 'w2.txt', 'cherry two'); // add/add conflict with the agent's w2.txt
    git(t.main, 'checkout', '-q', 'main');
    const stopped = gitRaw(t.wt, ['cherry-pick', 'other~1', 'other']);
    assert.notEqual(stopped.status, 0, `${stopped.stdout}${stopped.stderr}`);
    const x1 = git(t.wt, 'rev-parse', '--short', 'HEAD'); // applied, descends from w2: a real commit
    await ticksInThisState(t, 'stopped');
    assert.deepEqual(
      commitLines(t.w),
      [
        `commit: ${t.w1} work one`,
        `commit: ${t.w2} work two`,
        `commit: ${x1} cherry one`,
      ],
      'the first picked commit is reported while the second waits at its conflict',
    );
    writeFileSync(`${t.wt}/w2.txt`, 'resolved\n');
    git(t.wt, 'add', '--', 'w2.txt');
    const done = gitRaw(t.wt, ['cherry-pick', '--continue'], {
      GIT_EDITOR: 'true',
    });
    assert.equal(done.status, 0, `${done.stdout}${done.stderr}`);
    const x2 = git(t.wt, 'rev-parse', '--short', 'HEAD');
    await t.w.waitFor(new RegExp(`commit: ${x2} cherry two$`));
    assert.deepEqual(
      commitLines(t.w).slice(2),
      [`commit: ${x1} cherry one`, `commit: ${x2} cherry two`],
      'each once',
    );
    assert.equal(t.w.count(/HEAD moved/), 0);
    await t.w.stop();
  });

  test('a revert of two commits stopped on the second: the first is reported while it waits, the second once it is continued', async () => {
    const t = await opSetup();
    commitFile(t.wt, 'w2.txt', 'changed after w2'); // reverting w2 (an add) now conflicts
    const v1 = git(t.wt, 'rev-parse', '--short', 'HEAD');
    await t.w.waitFor(new RegExp(`commit: ${v1} changed after w2$`));
    const stopped = gitRaw(t.wt, ['revert', '--no-edit', t.w1, t.w2]);
    assert.notEqual(stopped.status, 0, `${stopped.stdout}${stopped.stderr}`);
    const r1 = git(t.wt, 'rev-parse', '--short', 'HEAD'); // w1 reverted cleanly: a real commit
    await ticksInThisState(t, 'stopped');
    assert.deepEqual(
      commitLines(t.w).slice(3),
      [`commit: ${r1} Revert "work one"`],
      'reported while the second waits',
    );
    git(t.wt, 'rm', '-q', '--', 'w2.txt');
    const done = gitRaw(t.wt, ['revert', '--continue'], { GIT_EDITOR: 'true' });
    assert.equal(done.status, 0, `${done.stdout}${done.stderr}`);
    const r2 = git(t.wt, 'rev-parse', '--short', 'HEAD');
    await t.w.waitFor(new RegExp(`commit: ${r2} Revert "work two"$`));
    assert.deepEqual(
      commitLines(t.w).slice(3),
      [`commit: ${r1} Revert "work one"`, `commit: ${r2} Revert "work two"`],
      'each once',
    );
    await t.w.stop();
  });

  test('a sequencer folder left behind by a cherry-pick finished with a plain commit does not stop commit reports', async () => {
    const t = await opSetup();
    git(t.main, 'checkout', '-q', '-b', 'other');
    commitFile(t.main, 'w2.txt', 'pick A'); // conflicts with the agent's w2.txt
    commitFile(t.main, 'b.txt', 'pick B');
    git(t.main, 'checkout', '-q', 'main');
    const stopped = gitRaw(t.wt, ['cherry-pick', 'other~1', 'other']); // stops on A
    assert.notEqual(stopped.status, 0, `${stopped.stdout}${stopped.stderr}`);
    writeFileSync(`${t.wt}/w2.txt`, 'resolved by hand\n');
    git(t.wt, 'add', '--', 'w2.txt');
    git(t.wt, 'commit', '-q', '-m', 'resolved by hand'); // a plain commit, not --continue: B is never picked
    const sequencer = resolve(
      t.wt,
      git(t.wt, 'rev-parse', '--git-path', 'sequencer'),
    );
    assert.ok(
      existsSync(sequencer),
      'the premise: git leaves the sequencer folder behind',
    );
    const resolved = git(t.wt, 'rev-parse', '--short', 'HEAD');
    const later = commitFile(t.wt, 'later.txt', 'later work');
    await t.w.waitFor(new RegExp(`commit: ${later} later work$`));
    assert.deepEqual(commitLines(t.w).slice(2), [
      `commit: ${resolved} resolved by hand`,
      `commit: ${later} later work`,
    ]);
    assert.ok(
      existsSync(sequencer),
      'and it is still there: reports did not wait for it to go',
    );
    await t.w.stop();
  });

  test('a rebase stopped at a conflict and left there gives one HELD line, and no more after it ends', async () => {
    const t = await opSetup(['--quiet', '0.01']); // 0.6 s
    commitFile(t.main, 'w2.txt', 'main wrote w2 too');
    const stopped = gitRaw(t.wt, ['rebase', 'main']);
    assert.notEqual(stopped.status, 0, `${stopped.stdout}${stopped.stderr}`);
    const held = await t.w.waitFor(/HELD/);
    assert.match(
      held,
      /^\d\d:\d\d HELD: rebase-merge under way in wt for \d+ min; commits are not reported until it ends$/,
    );
    await ticksInThisState(t, 'stopped');
    assert.equal(
      t.w.count(/HELD/),
      1,
      `once per spell: ${JSON.stringify(t.w.lines)}`,
    );
    writeFileSync(`${t.wt}/w2.txt`, 'resolved\n');
    git(t.wt, 'add', '--', 'w2.txt');
    assert.equal(
      gitRaw(t.wt, ['rebase', '--continue'], { GIT_EDITOR: 'true' }).status,
      0,
    );
    await t.w.waitFor(/HEAD moved/);
    await ticksInThisState(t, 'finished');
    assert.equal(t.w.count(/HELD/), 1, 'no HELD once the rebase has ended');
    await t.w.stop();
  });

  test('a bisect in progress is held: HEAD at its midpoints is not reported, and BISECT_LOG is named', async () => {
    const t = await opSetup(['--quiet', '0.01']);
    commitFile(t.wt, 'w3.txt', 'work three');
    const w4 = commitFile(t.wt, 'w4.txt', 'work four');
    await t.w.waitFor(new RegExp(`commit: ${w4} work four$`));
    git(t.wt, 'bisect', 'start');
    git(t.wt, 'bisect', 'bad');
    git(t.wt, 'bisect', 'good', t.w1); // checks out a commit between w1 and w4: HEAD walks backwards
    assert.notEqual(
      git(t.wt, 'rev-parse', '--short', 'HEAD'),
      w4,
      'the bisect moved HEAD',
    );
    const held = await t.w.waitFor(/HELD/);
    assert.match(held, /HELD: BISECT_LOG under way in wt for \d+ min;/);
    await ticksInThisState(t, 'bisecting');
    assert.equal(t.w.count(/HEAD moved/), 0, JSON.stringify(t.w.lines));
    assert.equal(t.w.count(/HELD/), 1);
    git(t.wt, 'bisect', 'reset'); // back on feat's tip: the last HEAD reported
    await ticksInThisState(t, 'reset');
    assert.equal(t.w.count(/HEAD moved/), 0, JSON.stringify(t.w.lines));
    assert.equal(commitLines(t.w).length, 4);
    await t.w.stop();
  });

  test('the baseline is taken only once HEAD stays the same on two reads a second apart', async () => {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/wt`),
      bash('t1', 'echo first tick', 5),
    ]);
    initRepo(worktree(s.root, 'wt'));
    const w = startWatcher(s.transcript, s);
    await w.waitFor(/PENDING.*echo first tick/); // printed in the first tick, just before its commit check
    const t0 = Date.now();
    await w.until(() => w.state(), 'the baseline');
    assert.ok(
      Date.now() - t0 >= 800,
      `the baseline was written ${Date.now() - t0} ms after the first tick: no stability wait`,
    );
    assert.equal(w.count(/commit:|HEAD moved/), 0);
    await w.stop();
  });

  test('a folder left behind with no .git is not watched: git must not walk up to the main repo and report its commits', async () => {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/wt`),
      say('ok', 1, 'tool_use'),
    ]);
    const main = initRepo(s.root);
    const wt = worktree(s.root, 'wt');
    git(main, 'worktree', 'add', '-q', wt, '-b', 'feat'); // a linked worktree: its .git is a file
    const w = startWatcher(s.transcript, s);
    await w.until(() => w.state(), 'the baseline');
    rmSync(`${wt}/.git`, { force: true, maxRetries: 20, retryDelay: 100 }); // what a failed `git worktree remove` leaves: the folder, no .git
    commit(main, 'main commit the watcher must not report');
    commit(main, 'another one');
    await ticksInThisState({ s, w }, 'nogit'); // whole ticks, a second apart: a bogus report would be out by now
    assert.equal(w.count(/commit:|HEAD moved/), 0, JSON.stringify(w.lines));
    await w.stop();
  });

  test('a worktree whose .git points at a git dir that is gone is skipped quietly, and the watcher goes on', async () => {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/wt`),
      say('ok', 1, 'tool_use'),
    ]);
    const dir = worktree(s.root, 'wt');
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/.git`, `gitdir: ${s.root}/does/not/exist\n`);
    const w = startWatcher(s.transcript, s);
    append(s.transcript, bash('t1', 'echo hi', 5));
    await w.waitFor(/PENDING/);
    await sleep(600);
    assert.equal(
      w.count(/commit:|HEAD moved|watcher error/),
      0,
      JSON.stringify(w.lines),
    );
    assert.equal(
      w.state(),
      null,
      'no baseline from a worktree git cannot read',
    );
    assert.equal(w.code, null);
    await w.stop();
  });

  // A transient git failure (the 10 s spawn timeout under load, a repo being rewritten) must not let DONE
  // fire over a commit the watcher has not read yet: DONE is held for up to 3 failed ticks.
  test('a git read that keeps failing holds DONE for three ticks, then lets it go', async () => {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/wt`),
      bash('t1', 'echo first tick', 5),
    ]);
    const dir = worktree(s.root, 'wt');
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/.git`, `gitdir: ${s.root}/does/not/exist\n`); // git can't read it, on every tick
    writeMeta(s.transcript, { finished: true });
    const w = startWatcher(s.transcript, { ...s, poll: '0.5' });
    await w.waitFor(/PENDING.*echo first tick/); // the first tick
    const t0 = Date.now();
    await w.waitFor(/DONE/);
    // finished is true from the first tick, so without the hold DONE prints on the second (0.5 s later); with
    // it, on the fourth tick, the first one on which more than 3 reads have failed (1.5 s later)
    assert.ok(
      Date.now() - t0 >= 1200,
      `DONE came ${Date.now() - t0} ms after the first tick: it was not held`,
    );
    await w.waitExit();
    assert.equal(w.code, 0);
  });

  test('a transient git failure holds DONE, and the commit made just before is still reported before it', async () => {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/wt`),
      say('ok', 1, 'tool_use'),
    ]);
    const main = initRepo(s.root);
    const wt = worktree(s.root, 'wt');
    git(main, 'worktree', 'add', '-q', wt, '-b', 'feat');
    const w = startWatcher(s.transcript, { ...s, poll: '0.4' });
    await w.until(() => w.state(), 'the baseline');
    const c = commitFile(wt, 'c.txt', 'the last commit');
    const gitFile = `${wt}/.git`;
    const original = readFileSync(gitFile, 'utf8');
    // Git for Windows hides .git, and Windows refuses to re-create a hidden file (writeFileSync: EPERM), so
    // open it r+ and truncate. It also refuses while the watcher's git has the file open: try again.
    const rewrite = async (text) => {
      for (let i = 0; ; i++) {
        try {
          const fd = openSync(gitFile, 'r+');
          try {
            ftruncateSync(fd, 0);
            writeSync(fd, text, 0);
          } finally {
            closeSync(fd);
          }
          return;
        } catch (err) {
          if (i >= 40) throw err;
          await sleep(25);
        }
      }
    };
    await rewrite(`gitdir: ${s.root}/does/not/exist\n`); // git can't read the worktree now
    writeMeta(s.transcript, { finished: true });
    await sleep(1100); // two or three failed ticks: past the 2 ticks DONE needs, short of the 4th failure
    await rewrite(original);
    await w.waitFor(new RegExp(`commit: ${c} the last commit$`));
    await w.waitFor(/DONE/);
    assert.ok(
      w.lines.findIndex((l) => /commit:/.test(l)) <
        w.lines.findIndex((l) => /DONE/.test(l)),
      JSON.stringify(w.lines),
    );
    await w.waitExit();
    assert.equal(w.code, 0);
  });

  test('a removed worktree does not stop the watcher', async () => {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/wt`),
      say('ok', 1, 'tool_use'),
    ]);
    const repo = initRepo(worktree(s.root, 'wt'));
    const w = startWatcher(s.transcript, s);
    await w.until(() => w.state(), 'the baseline');
    rmSync(repo, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 100,
    });
    await sleep(500);
    assert.equal(w.code, null, 'still running');
    append(s.transcript, bash('t1', 'echo hi', 5));
    await w.waitFor(/PENDING/); // and still ticking
    await w.stop();
  });

  test('a re-armed watcher reports the commit made while it was gone, and not the ones it had reported', async () => {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/wt`),
      say('ok', 1, 'tool_use'),
    ]);
    const repo = initRepo(worktree(s.root, 'wt'));
    const w1 = startWatcher(s.transcript, s);
    await w1.until(() => w1.state(), 'the baseline');
    const seen = commit(repo, 'seen by the first watcher');
    await w1.waitFor(new RegExp(`commit: ${seen} `));
    await w1.until(
      () => w1.state()?.head?.startsWith(seen),
      'the state to move',
    );
    await w1.stop();
    const gap1 = commit(repo, 'made while nobody watched');
    const gap2 = commit(repo, 'and another');
    const w2 = startWatcher(s.transcript, s);
    await w2.waitFor(new RegExp(`commit: ${gap2} and another$`));
    const commits = w2.lines
      .filter((l) => /commit:/.test(l))
      .map((l) => l.replace(/^\d\d:\d\d /, ''));
    assert.deepEqual(commits, [
      `commit: ${gap1} made while nobody watched`,
      `commit: ${gap2} and another`,
    ]);
    await w2.stop();
  });

  // The state file is read by a watcher that starts while an older one may still be saving it.
  const stateDirOf = (tmpDir) => `${tmpDir}/claude-watch-agent`;
  const stateFileOf = (tmpDir) => `${stateDirOf(tmpDir)}/${AGENT}.json`;

  test('a save puts a new state file in place and leaves the old one whole for whoever is reading it', async () => {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/wt`),
      say('ok', 1, 'tool_use'),
    ]);
    const repo = initRepo(worktree(s.root, 'wt'));
    const w = startWatcher(s.transcript, s);
    await w.until(() => w.state(), 'the baseline');
    // A second name for the file a reader would have open now. A write in place changes it, and leaves it empty
    // part way through; a rename over the state file does not touch it.
    const held = `${stateFileOf(s.tmpDir)}.held`;
    linkSync(stateFileOf(s.tmpDir), held);
    const before = readFileSync(held, 'utf8');
    const c = commit(repo, 'moves the state');
    await w.until(() => w.state()?.head?.startsWith(c), 'the state to move');
    assert.equal(
      readFileSync(held, 'utf8'),
      before,
      'the old state file was rewritten in place',
    );
    await w.stop();
  });

  // A directory where the state file goes makes every save fail, on Windows and Linux alike. It goes there only
  // once the baseline is saved: that file is the one sign the baseline was taken, and a commit made before then
  // becomes the baseline, never reported.
  async function watcherWithBlockedSaves(options) {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/wt`),
      say('ok', 1, 'tool_use'),
    ]);
    const repo = initRepo(worktree(s.root, 'wt'));
    const w = startWatcher(s.transcript, { ...s, ...options });
    await w.until(() => w.state(), 'the baseline');
    rmSync(stateFileOf(s.tmpDir));
    mkdirSync(stateFileOf(s.tmpDir));
    return { s, repo, w };
  }

  // Returns once the save of one commit has failed.
  async function blockedSave() {
    const { s, repo, w } = await watcherWithBlockedSaves();
    const c = commit(repo, 'while the save is blocked');
    await w.waitFor(new RegExp(`commit: ${c} while the save is blocked$`));
    // The commit line prints before the save it leads to. A line from a later tick shows that save has run.
    append(s.transcript, bash('after', 'echo after-the-commit', 5));
    await w.waitFor(/PENDING.*echo after-the-commit$/);
    return { s, w, c };
  }

  // On Windows a rename over a file another process has open fails, and after the last commit no other HEAD
  // change comes to save again.
  test('a save that could not be put in place is tried again on a later tick, with no new commit', async () => {
    const { s, w, c } = await blockedSave();
    rmSync(stateFileOf(s.tmpDir), {
      recursive: true,
      maxRetries: 20,
      retryDelay: 100,
    });
    await w.until(
      () => w.state()?.head?.startsWith(c),
      'the save to be redone',
    );
    const { mtimeMs } = statSync(stateFileOf(s.tmpDir));
    await sleep(500);
    assert.equal(
      statSync(stateFileOf(s.tmpDir)).mtimeMs,
      mtimeMs,
      'a save that landed is not made again',
    );
    await w.stop();
  });

  test('a save that could not be put in place leaves no temp file behind', async () => {
    const { s, w } = await blockedSave();
    writeMeta(s.transcript, { finished: true });
    await w.waitExit(); // once it has gone, no save is part way through
    assert.equal(w.code, 0);
    assert.deepEqual(readdirSync(stateDirOf(s.tmpDir)).sort(), [
      `${AGENT}.json`,
      `${AGENT}.owner`,
    ]);
  });

  // The agent commits and finishes within about one tick, so the save of its last commit is made on the tick
  // that would report DONE, with no HEAD change left to come.
  test('a save refused on the tick that would report DONE is made again first', async () => {
    const { s, repo, w } = await watcherWithBlockedSaves({ poll: '1' });
    // HEAD moves to the commit only after the meta says finished, so every tick that sees it counts to DONE.
    const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
    const sha = git(repo, 'commit-tree', tree, '-p', 'HEAD', '-m', 'last');
    writeMeta(s.transcript, { finished: true });
    git(repo, 'update-ref', 'HEAD', sha);
    await w.waitFor(/commit: \w+ last$/);
    // A line from a later tick shows the refused save has run; a watcher that exits instead prints none.
    append(s.transcript, bash('after', 'echo after-the-commit', 5));
    await w.until(
      () => w.code !== null || w.count(/PENDING.*echo after-the-commit$/) > 0,
      'a later tick, or the exit',
    );
    rmSync(stateFileOf(s.tmpDir), {
      recursive: true,
      maxRetries: 20,
      retryDelay: 100,
    });
    await w.waitExit();
    assert.equal(w.code, 0);
    assert.equal(w.state()?.head, sha, 'the last commit was not saved');
  });

  // A virus scanner can hold the temp file, so that it can be neither written nor removed. A directory at this
  // watcher's temp path does both.
  test('a temp file that can be neither written nor removed stops no commit report', async () => {
    const s = setup([
      prompt(`Work in ${'F:/x'}/.worktrees/wt`),
      say('ok', 1, 'tool_use'),
    ]);
    const repo = initRepo(worktree(s.root, 'wt'));
    const w = startWatcher(s.transcript, s);
    await w.until(() => w.state(), 'the baseline');
    const baseline = w.state();
    mkdirSync(`${stateFileOf(s.tmpDir)}.${w.proc.pid}.tmp`); // where this watcher's next temp file goes
    // Two commits: the second is reported only if the failed save of the first let the ticks go on.
    for (const subject of ['first', 'second']) {
      const c = commit(repo, subject);
      await w.waitFor(new RegExp(`commit: ${c} ${subject}$`));
    }
    assert.deepEqual(w.state(), baseline, 'the premise: no later save landed');
    assert.equal(w.count(/watcher error/), 0, JSON.stringify(w.lines));
    await w.stop();
  });
});

describe('watcher: one watcher per agent', () => {
  // A quick SendMessage resume gets a reminder while the first Monitor still runs, so two watchers follow one
  // agent and every line, a PENDING push included, would print twice. The last one started owns the agent.
  test('a second watcher for the same agent takes over: the first says so and exits quietly, the second goes on alone', async () => {
    const s = setup([prompt('do it'), bash('t1', 'echo one', 5)]);
    const w1 = startWatcher(s.transcript, s);
    await w1.waitFor(/PENDING.*echo one/);
    const w2 = startWatcher(s.transcript, s);
    await w2.waitFor(/PENDING.*echo one/); // it catches up on what is open, as a re-armed watcher does
    await w1.waitExit();
    assert.equal(w1.code, 0, 'quietly: exit 0');
    assert.match(
      w1.lines.at(-1),
      /^\d\d:\d\d a newer watcher took over for this agent; this one stops$/,
    );
    assert.equal(w1.count(/newer watcher/), 1);
    append(s.transcript, bash('t2', 'echo two', 5));
    await w2.waitFor(/PENDING.*echo two/);
    await sleep(400);
    assert.equal(
      w1.count(/echo two/),
      0,
      'the old watcher printed nothing more',
    );
    assert.equal(w2.count(/PENDING.*echo two/), 1);
    assert.equal(w2.code, null, 'the new one is still running');
    await w2.stop();
  });

  test('a stale owner file from a watcher that is gone does not stop a new one', async () => {
    const s = setup([prompt('do it'), bash('t1', 'echo one', 5)]);
    const w1 = startWatcher(s.transcript, s);
    await w1.waitFor(/PENDING/);
    await w1.stop();
    const w2 = startWatcher(s.transcript, s);
    await w2.waitFor(/PENDING.*echo one/);
    await sleep(500);
    assert.equal(w2.code, null);
    assert.equal(w2.count(/newer watcher/), 0);
    await w2.stop();
  });

  test('watchers of different agents do not disturb each other', async () => {
    const a = setup([prompt('do it'), bash('t1', 'echo a', 5)], {
      name: 'a0000000000000001',
    });
    const b = setup([prompt('do it'), bash('t1', 'echo b', 5)], {
      name: 'a0000000000000002',
    });
    const wa = startWatcher(a.transcript, { ...a, tmpDir: a.tmpDir });
    const wb = startWatcher(b.transcript, { ...b, tmpDir: a.tmpDir }); // the same state folder
    await wa.waitFor(/PENDING.*echo a/);
    await wb.waitFor(/PENDING.*echo b/);
    await sleep(600);
    assert.equal(wa.code, null);
    assert.equal(wb.code, null);
    await wa.stop();
    await wb.stop();
  });
});

// ======================================================================================================
// The reminder (PostToolUse on Agent and SendMessage)
// ======================================================================================================

const PROJECT = 'F:\\dev\\strike-calculator'; // as Claude Code sets CLAUDE_PROJECT_DIR on Windows
const SESSION_TRANSCRIPT =
  'C:\\Users\\someone\\.claude\\projects\\F--dev-strike-calculator\\sess-1.jsonl';
const SUB = (id) =>
  `C:/Users/someone/.claude/projects/F--dev-strike-calculator/sess-1/subagents/agent-${id}.jsonl`;
const WATCH_CMD = (id, root = 'F:/dev/strike-calculator') =>
  `node "${root}/.claude/scripts/watch-agent.mjs" "${SUB(id)}" --root "${root}"`;

function runRemind(payload, env = {}) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const full = { ...process.env, CLAUDE_PROJECT_DIR: PROJECT, ...env };
  for (const [k, v] of Object.entries(full))
    if (v === undefined) delete full[k];
  const r = spawnSync(process.execPath, [REMIND], {
    input,
    encoding: 'utf8',
    env: full,
    timeout: 30_000,
  });
  const out = r.stdout.trim();
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    json: out ? JSON.parse(out) : null,
  };
}
const agentCall = (response, extra = {}) => ({
  session_id: 'sess-1',
  transcript_path: SESSION_TRANSCRIPT,
  cwd: PROJECT,
  hook_event_name: 'PostToolUse',
  tool_name: 'Agent',
  tool_input: {
    description: 'Build the thing',
    prompt: 'p',
    subagent_type: 'implementer',
  },
  tool_response: response,
  tool_use_id: 'toolu_1',
  ...extra,
});
const sendCall = (response, extra = {}) => ({
  session_id: 'sess-1',
  transcript_path: SESSION_TRANSCRIPT,
  cwd: PROJECT,
  hook_event_name: 'PostToolUse',
  tool_name: 'SendMessage',
  tool_input: { to: 'a5555555555555555', message: 'carry on' },
  tool_response: response,
  tool_use_id: 'toolu_2',
  ...extra,
});

// The sentence all three texts (reminder, block reason, release warning) end the re-arm rule with, and the
// teammate replacement. Killed and failed agents never print DONE; a teammate never does either and idles.
const UNTIL_DONE_OR_NOTICE =
  "until DONE, or until the agent's task notice says completed, failed or killed";
// A resumed agent already has an old completed notice, so the reminder says the notice must be a later one.
const UNTIL_NOTICE_AFTER_REMINDER =
  'until DONE, or until a task notice that arrives after this reminder says completed, failed or killed';
// A killed or failed agent's Monitor can still print a PENDING line for a call that will never be answered.
const STALE_PENDING =
  "After a failed or killed notice, stop its Monitor; a later PENDING line is stale, don't push.";
const RELEASE_IF_RUNNING =
  'Arm its watcher now if it is still running (no completed, failed or killed task notice yet)';
const TEAMMATE_TEXT =
  'A teammate never prints DONE and reads QUIET while idle. Re-arm only while it has work; stop when you shut it down.';

/** The Monitor call a reminder or a block reason prints: description, timeout and command lines. */
function monitorCall(text) {
  const command = text.match(/^\s*command: (node .*)$/m)?.[1];
  const description = text.match(/^\s*description: (.*)$/m)?.[1];
  const timeout = text.match(/^\s*timeout_ms: (\d+)$/m)?.[1];
  return { command, description, timeout };
}
// An absolute path: a drive letter on Windows. On Linux the temp roots the gate tests lay out start with a
// slash, and the fixtures' transcript paths stay drive-letter ones.
const ABSOLUTE_PATH =
  process.platform === 'win32' ? /^[A-Za-z]:\// : /^([A-Za-z]:)?\//;
function assertRunnable(command) {
  assert.ok(command, 'a command line');
  assert.ok(!command.includes('$'), `no $ in the command: ${command}`);
  assert.ok(!command.includes(BS), `no backslash in the command: ${command}`);
  const quoted = [...command.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  assert.equal(
    quoted.length,
    3,
    `the watcher, the transcript and the root are quoted: ${command}`,
  );
  for (const p of quoted)
    assert.match(p, ABSOLUTE_PATH, `an absolute path: ${p}`);
}

describe('reminder', () => {
  test('a background dispatch (the async_launched fixture) prints the Monitor call', () => {
    const r = runRemind(fixture('agent-async-launched'));
    assert.equal(r.status, 0);
    assert.equal(r.json.hookSpecificOutput.hookEventName, 'PostToolUse');
    const ctx = r.json.hookSpecificOutput.additionalContext;
    const call = monitorCall(ctx);
    assertRunnable(call.command);
    assert.equal(
      call.command,
      'node "F:/dev/strike-calculator/.claude/scripts/watch-agent.mjs" ' +
        '"C:/Users/someone/.claude/projects/F--dev-strike-calculator/55555555-5555-4555-8555-555555555555/subagents/agent-a5555555555555555.jsonl" ' +
        '--root "F:/dev/strike-calculator"',
    );
    assert.equal(call.timeout, '1800000');
    assert.match(call.description, /Review the example spec/);
    assert.ok(!ctx.includes('$'), 'no $ anywhere in the text');
  });

  test('the text says: arm before any reply, re-arm until DONE or a completed, failed or killed notice, and what to do on PENDING', () => {
    const ctx = runRemind(fixture('agent-async-launched')).json
      .hookSpecificOutput.additionalContext;
    assert.match(ctx, /before any reply text/i);
    assert.match(ctx, /re-arm/i);
    assert.match(ctx, /DONE/);
    // A killed or failed agent never prints DONE: its task notice is the other way out.
    assert.ok(ctx.includes(UNTIL_DONE_OR_NOTICE), ctx);
    assert.ok(
      ctx.includes(STALE_PENDING),
      'a PENDING line after a failed or killed notice is stale',
    );
    assert.match(ctx, /PushNotification/);
    assert.match(ctx, /\u26a0 APPROVAL NEEDED/);
  });

  test('a teammate never prints DONE: its reminder says so, in place of the re-arm-until-DONE text', () => {
    const r = runRemind(
      agentCall({
        status: 'teammate_spawned',
        agentId: 'tm1',
        name: 'reviewer',
      }),
    );
    const ctx = r.json.hookSpecificOutput.additionalContext;
    assert.ok(ctx.includes(TEAMMATE_TEXT), ctx);
    assert.ok(
      !ctx.includes('Stop only after DONE'),
      'no stop-at-DONE rule for a teammate',
    );
    assert.ok(!ctx.includes(UNTIL_DONE_OR_NOTICE), 'nor the until-DONE rule');
    assert.ok(!/DONE = finished/.test(ctx), 'nor the DONE line meaning');
    assertRunnable(monitorCall(ctx).command); // it still gets the Monitor call
    assert.match(ctx, /PushNotification/); // and the PENDING handling
    // an ordinary background agent does not get the teammate text
    const plain = runRemind(
      agentCall({ isAsync: true, status: 'async_launched', agentId: 'abc123' }),
    );
    assert.ok(
      !plain.json.hookSpecificOutput.additionalContext.includes(
        'A teammate never prints DONE',
      ),
    );
  });

  test('a resumed agent (SendMessage) is told the notice must arrive after the reminder, and gets no teammate text', () => {
    const ctx = runRemind(
      sendCall({ success: true, resumedAgentId: 'a5555555555555555' }),
    ).json.hookSpecificOutput.additionalContext;
    assert.ok(ctx.includes(UNTIL_NOTICE_AFTER_REMINDER), ctx);
    assert.ok(
      !ctx.includes(UNTIL_DONE_OR_NOTICE),
      'the old completed notice of the agent must not end the watch',
    );
    assert.ok(ctx.includes(STALE_PENDING));
    assert.ok(!ctx.includes('A teammate never prints DONE'));
    // a fresh dispatch has no earlier notice: the plain wording
    const fresh = runRemind(
      agentCall({ isAsync: true, status: 'async_launched', agentId: 'abc123' }),
    ).json.hookSpecificOutput.additionalContext;
    assert.ok(!fresh.includes('arrives after this reminder'));
  });

  test('CLAUDE_PROJECT_DIR in MSYS form or with backslashes gives the same absolute drive path', () => {
    for (const dir of [
      '/f/dev/strike-calculator',
      'F:\\dev\\strike-calculator',
      'F:/dev/strike-calculator',
    ]) {
      const ctx = runRemind(fixture('agent-async-launched'), {
        CLAUDE_PROJECT_DIR: dir,
      }).json.hookSpecificOutput.additionalContext;
      const { command } = monitorCall(ctx);
      assertRunnable(command);
      assert.match(
        command,
        /^node "F:\/dev\/strike-calculator\/\.claude\/scripts\/watch-agent\.mjs" /,
        dir,
      );
      assert.match(command, / --root "F:\/dev\/strike-calculator"$/, dir);
    }
  });

  test('a transcript path with doubled backslashes is normalized to slashes', () => {
    const r = runRemind(
      agentCall({ isAsync: true, status: 'async_launched', agentId: 'abc123' }),
    );
    const { command } = monitorCall(
      r.json.hookSpecificOutput.additionalContext,
    );
    assertRunnable(command);
    assert.ok(command.includes(`"${SUB('abc123')}"`), command);
  });

  test('a named agent (teammate_spawned, no isAsync) gets one too', () => {
    const r = runRemind(
      agentCall({
        status: 'teammate_spawned',
        agentId: 'tm1',
        name: 'reviewer',
      }),
    );
    assert.ok(r.json, 'a reminder');
    assertRunnable(
      monitorCall(r.json.hookSpecificOutput.additionalContext).command,
    );
  });

  test('a foreground result (completed), an error, a response with no agent id, and a missing response get nothing', () => {
    const cases = {
      completed: agentCall({
        status: 'completed',
        agentId: 'abc123',
        content: [],
      }),
      'string error': agentCall('Error: agent type not found'),
      'error object': agentCall({ error: 'boom' }),
      'no agent id': agentCall({ isAsync: true, status: 'async_launched' }),
      'empty agent id': agentCall({
        isAsync: true,
        status: 'async_launched',
        agentId: '',
      }),
      'no response': { ...agentCall(null), tool_response: undefined },
    };
    for (const [name, payload] of Object.entries(cases)) {
      const r = runRemind(payload);
      assert.equal(r.status, 0, name);
      assert.equal(r.stdout, '', name);
    }
  });

  test('an agent id that is not a plain id (a quote, a space, a shell word) is never put in a command', () => {
    for (const id of ['a b', 'a"b', 'a;rm -rf x', '$(x)', '../x', 'a\nb']) {
      const r = runRemind(
        agentCall({ isAsync: true, status: 'async_launched', agentId: id }),
      );
      assert.equal(r.status, 0, id);
      assert.equal(r.stdout, '', JSON.stringify(id));
    }
  });

  test('a description with quotes and backslashes is cleaned and capped before it goes in the text', () => {
    const r = runRemind(
      agentCall(
        { isAsync: true, status: 'async_launched', agentId: 'abc123' },
        {
          tool_input: { description: `Fix "the \\ thing" ${'x'.repeat(200)}` },
        },
      ),
    );
    const call = monitorCall(r.json.hookSpecificOutput.additionalContext);
    assert.ok(!/[\\"]/.test(call.description), call.description);
    assert.ok(call.description.length < 120, call.description);
  });

  test('a subagent dispatching an agent (top-level agent_id) gets nothing', () => {
    const r = runRemind(
      agentCall(
        { isAsync: true, status: 'async_launched', agentId: 'abc123' },
        { agent_id: 'a9999' },
      ),
    );
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  test('SendMessage that resumed an agent gets a reminder for that id, described by the id', () => {
    for (const key of ['resumedAgentId', 'revivedAgentId']) {
      const r = runRemind(
        sendCall({ success: true, [key]: 'a5555555555555555' }),
      );
      const call = monitorCall(r.json.hookSpecificOutput.additionalContext);
      assertRunnable(call.command);
      assert.ok(call.command.includes('agent-a5555555555555555.jsonl'), key);
      assert.match(call.description, /a5555555555555555/, key);
    }
  });

  test('SendMessage with no resumed agent gets nothing', () => {
    for (const response of [
      { success: true, message: 'delivered' },
      'ok',
      { resumedAgentId: '' },
      null,
    ]) {
      const r = runRemind(sendCall(response));
      assert.equal(r.status, 0);
      assert.equal(r.stdout, '', JSON.stringify(response));
    }
  });

  test('another tool, a malformed payload, and empty input print nothing and exit 0', () => {
    const cases = [
      fixture('monitor'),
      'not json at all',
      '',
      '{"tool_name":"Agent","tool_response":',
      '[1,2,3]',
      'null',
      JSON.stringify(
        agentCall(
          { status: 'async_launched', agentId: 'abc123' },
          { transcript_path: undefined },
        ),
      ),
    ];
    for (const c of cases) {
      const r = runRemind(c);
      assert.equal(r.status, 0, c);
      assert.equal(r.stdout, '', c);
    }
  });

  test('without CLAUDE_PROJECT_DIR it prints nothing: it cannot name the watcher', () => {
    const r = runRemind(fixture('agent-async-launched'), {
      CLAUDE_PROJECT_DIR: undefined,
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });
});

// ======================================================================================================
// The Stop gate and the release warning
// ======================================================================================================

const TAB = '\t';
const SESS = 'sess-1';
const A1 = 'a5555555555555555';
const A2 = 'a6666666666666666';
const ROOT = (lay) => lay.root;

function layout() {
  const base = tmp('aw-gate-');
  const root = `${base}/proj`;
  const hooks = `${root}/.claude/hooks`;
  mkdirSync(hooks, { recursive: true });
  mkdirSync(`${root}/.claude/state`, { recursive: true });
  copyFileSync(`${HOOKS}/_spec-review-lib.sh`, `${hooks}/_spec-review-lib.sh`);
  copyFileSync(`${HOOKS}/agent-watch.sh`, `${hooks}/agent-watch.sh`);
  return { root, hooks, log: `${root}/.claude/state/agent-watch.tsv` };
}
// The bash that `bash` resolves to here, as an absolute path: a run with PATH emptied can't look it up.
const BASH_ABS = (() => {
  const r = spawnSync(
    process.platform === 'win32' ? 'where' : 'which',
    ['bash'],
    { encoding: 'utf8' },
  );
  return r.stdout.split(/\r?\n/)[0].trim() || 'bash';
})();
function runGate(lay, payload, env = {}, bash = 'bash') {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const full = { ...process.env, CLAUDE_PROJECT_DIR: lay.root, ...env };
  for (const [k, v] of Object.entries(full))
    if (v === undefined) delete full[k];
  const t0 = Date.now();
  const r = spawnSync(bash, [`${lay.hooks}/agent-watch.sh`], {
    input,
    encoding: 'utf8',
    env: full,
    timeout: 30_000,
  });
  const out = r.stdout.trim();
  let json = null;
  try {
    json = out ? JSON.parse(out) : null;
  } catch {
    // left null: the case asserts on stdout itself
  }
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    json,
    ms: Date.now() - t0,
  };
}
const logRows = (lay) =>
  existsSync(lay.log) && !readFileSyncIsDir(lay.log)
    ? readFileSync(lay.log, 'utf8')
        .split('\n')
        .filter((l) => l)
        .map((l) => l.split(TAB))
    : [];
function readFileSyncIsDir(p) {
  try {
    readFileSync(p);
    return false;
  } catch {
    return true;
  }
}
const nowS = () => Math.floor(Date.now() / 1000);
/** Seeds log rows [agoSeconds, event, session, agent]. */
function seed(lay, rows) {
  appendFileSync(
    lay.log,
    rows
      .map(
        ([ago, ev, se, ag]) =>
          [nowS() - ago, ev, se, ag, '-', '-'].join(TAB) + '\n',
      )
      .join(''),
  );
}

const subagent = (
  id,
  status = 'running',
  description = 'Adversarial review of agent-watch spec',
  agent_type = 'spec-reviewer',
) => ({
  id,
  type: 'subagent',
  status,
  description,
  agent_type,
});
const monitor = (
  id,
  command,
  status = 'running',
  description = 'some monitor',
) => ({
  id,
  type: 'monitor',
  status,
  description,
  command,
});
const stopPayload = (tasks, extra = {}) => ({
  session_id: SESS,
  transcript_path: SESSION_TRANSCRIPT,
  cwd: PROJECT,
  scratchpad_dir: 'C:\\x\\scratchpad',
  prompt_id: 'p1',
  permission_mode: 'auto',
  effort: { level: 'xhigh' },
  hook_event_name: 'Stop',
  stop_hook_active: false,
  last_assistant_message: 'All done.',
  background_tasks: tasks,
  session_crons: [],
  ...extra,
});
const promptPayload = (extra = {}) => ({
  session_id: SESS,
  transcript_path: SESSION_TRANSCRIPT,
  cwd: PROJECT,
  hook_event_name: 'UserPromptSubmit',
  prompt: 'status?',
  ...extra,
});
const TRACE = { SHELLOPTS: 'xtrace', PS4: '+T ' };
const traced = (stderr, fn) =>
  stderr.split('\n').filter((l) => /^\++T /.test(l) && l.includes(fn)).length;

describe('stop gate', () => {
  test('no subagent in the payload: nothing, and the fast exit is taken (no log read or write)', () => {
    const lay = layout();
    const tasks = [
      monitor('b1', 'echo hi'),
      { id: 'tm', type: 'teammate', status: 'running', description: 'x' },
    ];
    const r = runGate(lay, stopPayload(tasks), TRACE);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.equal(traced(r.stderr, 'srl_read_log'), 0, 'the log is never read');
    assert.equal(traced(r.stderr, 'srl_append'), 0);
    assert.deepEqual(logRows(lay), []);
    // The fast exit is the single glob on the payload: the task list is never cut out (xtrace would show
    // the regex that does it) and nothing is split.
    assert.ok(
      !r.stderr.includes('background_tasks":('),
      'the task list is never parsed',
    );
    // control: the trace does see a log read, and the task list parsed, when there is an unwatched agent
    const c = runGate(lay, stopPayload([subagent(A1)]), TRACE);
    assert.ok(
      traced(c.stderr, 'srl_read_log') > 0,
      'the control run reads the log',
    );
    assert.ok(
      c.stderr.includes('background_tasks":('),
      'the control run parses the task list',
    );
  });

  test('it starts no child process: with PATH empty every external command would fail, and it still blocks and releases', () => {
    const lay = layout();
    const payload = stopPayload([subagent(A1), monitor('m9', 'echo x')]);
    const noPath = { PATH: '' };
    assert.equal(
      runGate(lay, payload, noPath, BASH_ABS).json?.decision,
      'block',
    );
    assert.equal(
      runGate(lay, payload, noPath, BASH_ABS).json?.decision,
      'block',
    );
    assert.equal(runGate(lay, payload, noPath, BASH_ABS).stdout, '');
    assert.deepEqual(
      logRows(lay).map((x) => x[1]),
      ['block', 'block', 'release'],
    );
    assert.ok(
      runGate(lay, promptPayload(), noPath, BASH_ABS).json?.systemMessage,
    );
  });

  test('a 300 KB last_assistant_message and 80 background tasks are parsed in a few seconds, not quadratic time', () => {
    const lay = layout();
    const tasks = Array.from({ length: 80 }, (_, i) =>
      monitor(`m${i}`, `node x.mjs ${'y'.repeat(900)}`),
    );
    tasks.push(subagent(A1));
    const r = runGate(
      lay,
      stopPayload(tasks, { last_assistant_message: 'word '.repeat(60_000) }),
    );
    assert.equal(r.json?.decision, 'block');
    assert.ok(r.ms < 5000, `${r.ms} ms`);
  });

  test('a watched agent (the fixture payload: agent plus watcher Monitor): nothing', () => {
    const lay = layout();
    const r = runGate(lay, fixture('stop-subagent-watched'));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.deepEqual(logRows(lay), []);
  });

  test('an unwatched agent: a block naming it, with the Monitor call, and one block line', () => {
    const lay = layout();
    const r = runGate(lay, stopPayload([subagent(A1)]));
    assert.equal(r.status, 0);
    assert.equal(r.json.decision, 'block');
    const reason = r.json.reason;
    assert.ok(reason.includes(A1));
    assert.ok(reason.includes('Adversarial review of agent-watch spec'));
    const call = monitorCall(reason);
    assert.equal(call.timeout, '1800000');
    assert.equal(call.command, WATCH_CMD(A1, ROOT(lay)));
    assertRunnable(call.command);
    assert.ok(!reason.includes('$'));
    assert.ok(
      reason.includes(UNTIL_DONE_OR_NOTICE),
      'the re-arm rule has the notice exit',
    );
    assert.ok(
      reason.includes(STALE_PENDING),
      'a PENDING line after a failed or killed notice is stale',
    );
    const rows = logRows(lay);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0][1], rows[0][2], rows[0][3]], ['block', SESS, A1]);
    assert.match(rows[0][0], /^\d{10}$/);
  });

  test('the command in the block reason is the one the reminder prints for the same agent, and once armed it counts as watching', () => {
    const lay = layout();
    const reason = runGate(lay, stopPayload([subagent(A1)])).json.reason;
    const gateCmd = monitorCall(reason).command;
    const remind = runRemind(
      agentCall({ isAsync: true, status: 'async_launched', agentId: A1 }),
      { CLAUDE_PROJECT_DIR: lay.root },
    ).json.hookSpecificOutput.additionalContext;
    assert.equal(monitorCall(remind).command, gateCmd);
    const lay2 = layout();
    const armed = stopPayload([subagent(A1), monitor('m1', gateCmd)]);
    assert.equal(runGate(lay2, armed).stdout, '');
  });

  test('a Monitor that does not watch this agent does not count', () => {
    const cases = {
      'on the output file': monitor(
        'm1',
        `tail -f "C:/Users/someone/AppData/Local/Temp/claude/x/tasks/${A1}.output"`,
      ),
      'watcher of another agent': monitor('m1', WATCH_CMD(A2)),
      'a watcher that is not running': monitor(
        'm1',
        WATCH_CMD(A1),
        'completed',
      ),
      'a failed watcher': monitor('m1', WATCH_CMD(A1), 'failed'),
      'the id only in the description': monitor(
        'm1',
        'echo hi',
        'running',
        `watching ${A1}, watch-agent.mjs`,
      ),
    };
    for (const [name, mon] of Object.entries(cases)) {
      const lay = layout();
      const r = runGate(lay, stopPayload([subagent(A1), mon]));
      assert.equal(r.json?.decision, 'block', name);
    }
  });

  test('a running watcher whose command carries escapes, braces and quotes is still read as watching', () => {
    const lay = layout();
    const cmd = `cd /f/x && node docs/tmp/watch-agent.mjs "${SUB(A1)}" "" 4 10 2>&1 | grep -v '^$' # {"id":"x"} printf '%s\\n' $(date)`;
    const r = runGate(
      lay,
      stopPayload([
        monitor('m0', 'echo "a\\nb"'),
        subagent(A1),
        monitor('m1', cmd),
      ]),
    );
    assert.equal(r.stdout, '');
  });

  test('a pending or paused subagent is live; completed, failed and killed are not', () => {
    for (const status of ['running', 'pending', 'paused']) {
      const r = runGate(layout(), stopPayload([subagent(A1, status)]));
      assert.equal(r.json?.decision, 'block', status);
    }
    for (const status of ['completed', 'failed', 'killed']) {
      const r = runGate(layout(), stopPayload([subagent(A1, status)]));
      assert.equal(r.stdout, '', status);
    }
  });

  test('a teammate is out of scope, even next to a subagent entry that sends the payload past the fast exit', () => {
    const tasks = [
      subagent(A2, 'completed'),
      { id: 'tm1', type: 'teammate', status: 'running', description: 'x' },
    ];
    const r = runGate(layout(), stopPayload(tasks));
    assert.equal(r.stdout, '');
  });

  test('two agents, one watched: only the other is named', () => {
    const lay = layout();
    const r = runGate(
      lay,
      stopPayload([
        subagent(A1),
        subagent(A2, 'running', 'Build the hook', 'implementer'),
        monitor('m1', WATCH_CMD(A1)),
      ]),
    );
    assert.equal(r.json.decision, 'block');
    assert.ok(r.json.reason.includes(A2));
    assert.ok(r.json.reason.includes('Build the hook'));
    assert.ok(!r.json.reason.includes(A1));
    assert.deepEqual(
      logRows(lay).map((x) => [x[1], x[3]]),
      [['block', A2]],
    );
  });

  test('two unwatched agents are both named, with a block line each', () => {
    const lay = layout();
    const r = runGate(
      lay,
      stopPayload([
        subagent(A1),
        subagent(A2, 'running', 'Build the hook', 'implementer'),
      ]),
    );
    assert.ok(r.json.reason.includes(A1) && r.json.reason.includes(A2));
    assert.deepEqual(
      logRows(lay)
        .map((x) => x[3])
        .sort(),
      [A1, A2].sort(),
    );
  });

  test('a description with quotes, backslashes and a newline is cleaned: the Monitor description line holds neither', () => {
    const lay = layout();
    const r = runGate(
      lay,
      stopPayload([subagent(A1, 'running', 'Fix "the \\ thing"\nnow')]),
    );
    assert.equal(r.json.decision, 'block');
    assert.ok(r.json.reason.includes(A1));
    const call = monitorCall(r.json.reason);
    assert.ok(call.description.includes(A1));
    assert.ok(!/[\\"]/.test(call.description), call.description);
    assert.ok(!/[\\"]/.test(logRows(lay)[0][4]), 'nor does the log field');
  });

  test('stop_hook_active true (spec-review blocked first) does not exempt the turn', () => {
    const r = runGate(
      layout(),
      stopPayload([subagent(A1)], { stop_hook_active: true }),
    );
    assert.equal(r.json.decision, 'block');
  });

  test('last_assistant_message that quotes a task list is not read as one', () => {
    const msg =
      '{"id":"zzz","type":"subagent","status":"running"} and "type":"subagent" in prose';
    const r = runGate(
      layout(),
      stopPayload([], { last_assistant_message: msg }),
    );
    assert.equal(r.stdout, '');
  });

  test('the third unwatched turn end within 10 minutes is let go with one release line; later ones add none', () => {
    const lay = layout();
    const payload = stopPayload([subagent(A1)]);
    assert.equal(runGate(lay, payload).json.decision, 'block');
    assert.equal(runGate(lay, payload).json.decision, 'block');
    const third = runGate(lay, payload);
    assert.equal(third.stdout, '');
    assert.equal(third.status, 0);
    assert.deepEqual(
      logRows(lay).map((x) => x[1]),
      ['block', 'block', 'release'],
    );
    assert.equal(runGate(lay, payload).stdout, '');
    assert.deepEqual(
      logRows(lay).map((x) => x[1]),
      ['block', 'block', 'release'],
      'one release for the window',
    );
  });

  test('blocks are counted per agent: a second agent still gets its own two', () => {
    const lay = layout();
    seed(lay, [
      [100, 'block', SESS, A1],
      [50, 'block', SESS, A1],
      [40, 'release', SESS, A1],
    ]);
    const r = runGate(
      lay,
      stopPayload([subagent(A1), subagent(A2, 'running', 'other')]),
    );
    assert.equal(r.json.decision, 'block');
    assert.ok(r.json.reason.includes(A2) && !r.json.reason.includes(A1));
  });

  test('blocks of another session do not count', () => {
    const lay = layout();
    // one line of this session too, so the per-line loop runs: the filter, not a pre-check, must skip the rest
    seed(lay, [
      [100, 'block', 'other-sess', A1],
      [50, 'block', 'other-sess', A1],
      [40, 'announced', SESS, A2],
    ]);
    assert.equal(
      runGate(lay, stopPayload([subagent(A1)])).json.decision,
      'block',
    );
  });

  test('after 10 minutes the window is empty and the gate blocks again', () => {
    const lay = layout();
    seed(lay, [
      [700, 'block', SESS, A1],
      [650, 'block', SESS, A1],
      [640, 'release', SESS, A1],
    ]);
    assert.equal(
      runGate(lay, stopPayload([subagent(A1)])).json.decision,
      'block',
    );
    const rows = logRows(lay);
    assert.equal(rows.at(-1)[1], 'block');
    // and it releases again after its own two blocks
    runGate(lay, stopPayload([subagent(A1)]));
    assert.equal(runGate(lay, stopPayload([subagent(A1)])).stdout, '');
    assert.equal(logRows(lay).filter((x) => x[1] === 'release').length, 2);
  });

  test('a log it cannot write: no block, a line on stderr, exit 0', () => {
    const lay = layout();
    mkdirSync(lay.log); // the log path is a directory: appending fails
    const r = runGate(lay, stopPayload([subagent(A1)]));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /agent-watch/);
  });

  test('no state folder: no block (the gate could not count it), exit 0', () => {
    const lay = layout();
    rmSync(`${lay.root}/.claude/state`, { recursive: true, force: true });
    const r = runGate(lay, stopPayload([subagent(A1)]));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  test('an unset CLAUDE_PROJECT_DIR, no session id, and an unknown event print nothing', () => {
    const lay = layout();
    assert.equal(
      runGate(lay, stopPayload([subagent(A1)]), {
        CLAUDE_PROJECT_DIR: undefined,
      }).stdout,
      '',
    );
    const { session_id: _s, ...noSession } = stopPayload([subagent(A1)]);
    assert.equal(runGate(lay, noSession).stdout, '');
    assert.equal(
      runGate(
        lay,
        stopPayload([subagent(A1)], { hook_event_name: 'SubagentStop' }),
      ).stdout,
      '',
    );
    assert.deepEqual(logRows(lay), []);
  });

  test('malformed payloads print nothing on stdout and exit 0', () => {
    const lay = layout();
    const good = JSON.stringify(stopPayload([subagent(A1)]));
    const cases = [
      '',
      'not json',
      '{',
      good.slice(0, 60),
      good.slice(0, good.indexOf('"background_tasks"') + 22),
      '{"hook_event_name":"Stop","session_id":"s","background_tasks":[{"id":"","type":"subagent"',
      '{"hook_event_name":"Stop","session_id":"s","background_tasks":"type\\":\\"subagent"}',
      '\u0000\u0001\u0002 "type":"subagent"',
    ];
    for (const c of cases) {
      const r = runGate(lay, c);
      assert.equal(r.status, 0, JSON.stringify(c));
      assert.equal(r.stdout, '', JSON.stringify(c));
    }
  });

  test('an ordinary payload runs in well under the 30 s timeout', () => {
    const r = runGate(layout(), stopPayload([subagent(A1)]));
    assert.ok(r.ms < 15_000, `${r.ms} ms`);
  });
});

describe('release warning at the next prompt', () => {
  const release = (lay, id = A1, session = SESS) =>
    seed(lay, [
      [300, 'block', session, id],
      [200, 'block', session, id],
      [100, 'release', session, id],
    ]);

  test('a release of this session is announced once to the owner and to Claude, then marked announced', () => {
    const lay = layout();
    release(lay);
    const r = runGate(lay, promptPayload());
    assert.equal(r.status, 0);
    assert.ok(r.json.systemMessage.includes(A1));
    assert.match(r.json.systemMessage, /unwatched/);
    assert.equal(r.json.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    const ctx = r.json.hookSpecificOutput.additionalContext;
    assert.ok(ctx.includes(A1));
    const call = monitorCall(ctx);
    assert.equal(call.command, WATCH_CMD(A1, lay.root));
    assert.ok(!ctx.includes('$'));
    assert.ok(
      ctx.includes(UNTIL_DONE_OR_NOTICE),
      'the re-arm rule has the notice exit',
    );
    assert.ok(
      ctx.includes(RELEASE_IF_RUNNING),
      'the agent may have finished since the release',
    );
    assert.ok(
      ctx.includes(STALE_PENDING),
      'a PENDING line after a failed or killed notice is stale',
    );
    const rows = logRows(lay);
    assert.deepEqual(
      [rows.at(-1)[1], rows.at(-1)[2], rows.at(-1)[3]],
      ['announced', SESS, A1],
    );
    const again = runGate(lay, promptPayload());
    assert.equal(again.stdout, '', 'a later prompt says nothing');
    assert.equal(logRows(lay).length, rows.length, 'and appends nothing');
  });

  test('the fast exit: a session with no unannounced release reads and writes nothing', () => {
    const lay = layout();
    seed(lay, [
      [100, 'block', SESS, A1],
      [90, 'release', 'other-sess', A1],
    ]);
    const before = readFileSync(lay.log, 'utf8');
    const r = runGate(lay, promptPayload(), TRACE);
    assert.equal(r.stdout, '');
    assert.equal(readFileSync(lay.log, 'utf8'), before);
    assert.equal(traced(r.stderr, 'srl_append'), 0);
    assert.equal(
      traced(r.stderr, 'read -r EP'),
      0,
      'the per-line loop never runs',
    );
    const withRelease = layout();
    release(withRelease);
    assert.ok(
      traced(
        runGate(withRelease, promptPayload(), TRACE).stderr,
        'read -r EP',
      ) > 0,
      'control: it runs for a release',
    );
    const none = layout();
    assert.equal(runGate(none, promptPayload()).stdout, '');
    assert.equal(existsSync(none.log), false, 'no log is created by a prompt');
  });

  test("a release already announced, or another session's, is not warned about", () => {
    const lay = layout();
    release(lay);
    seed(lay, [[50, 'announced', SESS, A1]]);
    release(lay, A2, 'other-sess');
    assert.equal(runGate(lay, promptPayload()).stdout, '');
  });

  test('a new release after an announced one is warned about again', () => {
    const lay = layout();
    release(lay);
    seed(lay, [
      [50, 'announced', SESS, A1],
      [20, 'release', SESS, A1],
    ]);
    assert.ok(runGate(lay, promptPayload()).json.systemMessage.includes(A1));
  });

  test('two agents released: both named, both announced', () => {
    const lay = layout();
    release(lay, A1);
    release(lay, A2);
    const r = runGate(lay, promptPayload());
    assert.ok(
      r.json.systemMessage.includes(A1) && r.json.systemMessage.includes(A2),
    );
    assert.deepEqual(
      logRows(lay)
        .filter((x) => x[1] === 'announced')
        .map((x) => x[3])
        .sort(),
      [A1, A2].sort(),
    );
  });

  test('the whole loop: two blocks, a release, one warning, then silence; ten minutes on, a block again', () => {
    const lay = layout();
    const stop = stopPayload([subagent(A1)]);
    runGate(lay, stop);
    runGate(lay, stop);
    assert.equal(runGate(lay, stop).stdout, '');
    assert.ok(runGate(lay, promptPayload()).json.systemMessage);
    assert.equal(runGate(lay, promptPayload()).stdout, '');
    assert.deepEqual(
      logRows(lay).map((x) => x[1]),
      ['block', 'block', 'release', 'announced'],
    );
    // ten quiet minutes later: age every line in the log by 11 minutes
    const aged =
      logRows(lay)
        .map((x) => [Number(x[0]) - 660, ...x.slice(1)].join(TAB))
        .join('\n') + '\n';
    writeFileSync(lay.log, aged);
    assert.equal(runGate(lay, stop).json.decision, 'block');
  });

  test('a log that cannot be read (a directory in its place) prints nothing and exits 0', () => {
    const lay = layout();
    mkdirSync(lay.log);
    const r = runGate(lay, promptPayload());
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  test('malformed prompt payloads print nothing', () => {
    const lay = layout();
    release(lay);
    for (const c of [
      '',
      'junk',
      '{"hook_event_name":"UserPromptSubmit"',
      '{"hook_event_name":"UserPromptSubmit"}',
    ]) {
      const r = runGate(lay, c);
      assert.equal(r.status, 0, c);
      assert.equal(r.stdout, '', c);
    }
  });
});
