import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transcript } from './helpers.mjs';

// The promise: nothing the tool runs edits memory, CLAUDE.md, hooks, settings, agents or skills. A proposal is
// text in proposals.md. This runs the whole tool, through the CLI, over a stand-in checkout and memory folder
// that hold one of each, and compares every file (content and modification time) before and after.

const runMjs = join(dirname(fileURLToPath(import.meta.url)), '..', 'run.mjs');
const PROJECT = 'F--dev-strike-calculator';
const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const temp = (name) => {
  const dir = mkdtempSync(join(tmpdir(), `weekly-review-${name}-`));
  scratch.push(dir);
  return dir;
};

const put = (base, rel, text) => {
  const path = join(base, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/** Every file under `dir` as { relative path: [sha256, mtimeMs, size] }. */
function snapshot(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else {
        const stat = statSync(path);
        out[relative(dir, path).replaceAll('\\', '/')] = [
          createHash('sha256').update(readFileSync(path)).digest('hex'),
          stat.mtimeMs,
          stat.size,
        ];
      }
    }
  };
  walk(dir);
  return out;
}

function standIn() {
  const checkout = temp('checkout');
  put(
    checkout,
    'CLAUDE.md',
    '# Project\n\n- **Unusual Whales: websocket over REST (owner rule, 2026-10-28)** — ingest it in uw-stream.\n',
  );
  put(checkout, '.claude/settings.json', '{ "hooks": {} }\n');
  put(checkout, '.claude/hooks/existing-guard.sh', '#!/bin/bash\nexit 0\n');
  put(
    checkout,
    '.claude/agents/implementer.md',
    [
      '# Implementer',
      '',
      '## Never',
      '',
      '- Pipe a gate.',
      '- Edit `.env*` files.',
      '',
      '## Long commands',
      '',
      '- Poll.',
    ].join('\n'),
  );
  put(checkout, '.claude/skills/demo/SKILL.md', '---\nname: demo\n---\nbody\n');
  const root = temp('root');
  const memory = join(root, PROJECT, 'memory');
  put(
    memory,
    'MEMORY.md',
    '- [shell](feedback_kill_python_pools_and_zsh_split.md) index\n',
  );
  put(
    memory,
    'feedback_kill_python_pools_and_zsh_split.md',
    "---\nname: shell-gotchas\nmetadata:\n  modified: 2026-11-06T16:00:00.000Z\n---\n\n5. **A pipe hides the left side's exit code.**\n7. **Git Bash on this Windows box has no tz database.**\n",
  );
  put(
    memory,
    'feedback_subagent_model.md',
    '---\nname: subagent-model\nmetadata:\n  modified: 2026-10-30T00:00:00.000Z\n---\n\nPass `model` on every Agent call.\n',
  );
  // Transcripts that make three things happen: a known case recurs (a hook is proposed), and heredoc file writes repeat (an agent line is proposed).
  const t0 = Date.parse('2026-11-03T17:00:00Z');
  const at = (i) => new Date(t0 + i * 1000).toISOString();
  for (const session of ['s1', 's2']) {
    const tx = new Transcript(session);
    for (let i = 0; i < 2; i += 1)
      tx.use({
        ts: at(i),
        id: `${session}-p${i}`,
        name: 'Bash',
        input: { command: 'npm run review 2>&1 | tail -3 && git commit -m x' },
      });
    for (let i = 0; i < 4; i += 1)
      tx.use({
        ts: at(10 + i),
        id: `${session}-h${i}`,
        name: 'Bash',
        input: { command: `cat > "$S/f${i}.txt" <<'EOF'\nhello\nEOF` },
      });
    put(root, join(PROJECT, `${session}.jsonl`), tx.toString());
  }
  return { checkout, root };
}

test('a whole run leaves memory, CLAUDE.md, hooks, settings, agents and skills exactly as they were, and writes only the three output files', () => {
  const { checkout, root } = standIn();
  const home = temp('home');
  const out = temp('out');
  // The folder the CLI is run from, so a write into the working directory fails this test too. (A write made
  // through child_process is out of its reach, as it is out of the static scan's; the scan covers the rest.)
  const work = temp('work');
  put(work, 'notes.txt', 'a file in the working folder\n');
  put(work, '.claude/hooks/local-guard.sh', '#!/bin/bash\nexit 0\n');
  const before = {
    checkout: snapshot(checkout),
    root: snapshot(root),
    home: snapshot(home),
    work: snapshot(work),
  };
  assert.ok(
    Object.keys(before.checkout).length >= 5 &&
      Object.keys(before.root).length >= 5 &&
      Object.keys(before.work).length === 2,
    'the stand-ins hold the files the promise is about',
  );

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
      '--repo',
      checkout,
      '--claude-root',
      checkout,
      '--no-ci',
      '--no-backup',
      '--now',
      '2026-11-05T12:00:00Z',
    ],
    {
      encoding: 'utf8',
      cwd: work,
      env: { ...process.env, HOME: home, USERPROFILE: home },
    },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    snapshot(work),
    before.work,
    'the working folder the CLI ran from is unchanged',
  );

  assert.deepEqual(
    snapshot(checkout),
    before.checkout,
    'the checkout (CLAUDE.md, .claude/hooks, settings, agents, skills) is unchanged',
  );
  assert.deepEqual(
    snapshot(root),
    before.root,
    'the transcripts and the memory folder are unchanged',
  );
  assert.deepEqual(
    snapshot(home),
    before.home,
    'nothing is written under the home folder',
  );
  assert.deepEqual(Object.keys(snapshot(out)).sort(), [
    'proposals.md',
    'report.md',
    'signals.json',
  ]);

  // The proposals exist, as text: the hook and the agent line are in the file and nowhere on disk.
  const md = readFileSync(join(out, 'proposals.md'), 'utf8');
  assert.match(md, /Block a piped git or gate step before && with a hook/);
  assert.match(md, /^\+\+\+ b\/\.claude\/hooks\/pipe-exit-guard\.mjs$/m);
  assert.match(md, /Tell the implementer to write files with the Write tool/);
  assert.match(
    md,
    /^@@ -4,5 \+4,6 @@$/m,
    'the line number comes from the stand-in file, which was read',
  );
  assert.match(md, /\*\*Nothing in this file has been applied\.\*\*/);
  assert.equal(
    Object.keys(snapshot(checkout)).some((f) => f.includes('pipe-exit-guard')),
    false,
    'the stub is shown, never created',
  );
});

test('--repo <worktree> keeps to CLAUDE.md and git history: the agent definition and hooks are read from the main checkout, so the proposals are the same', () => {
  const { checkout, root } = standIn();
  // A checkout with CLAUDE.md and no .claude/ (a worktree has only the tracked part of it, and an older one none).
  const worktree = temp('worktree');
  put(worktree, 'CLAUDE.md', readFileSync(join(checkout, 'CLAUDE.md'), 'utf8'));
  const home = temp('home');
  const runWith = (repo) => {
    const out = temp('out');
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
        '--repo',
        repo,
        '--claude-root',
        checkout,
        '--no-ci',
        '--no-backup',
        '--now',
        '2026-11-05T12:00:00Z',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, HOME: home, USERPROFILE: home },
      },
    );
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(join(out, 'proposals.md'), 'utf8').replace(
      /^Generated .*$/m,
      'Generated <time>',
    );
  };
  const full = runWith(checkout);
  const fromWorktree = runWith(worktree);
  assert.equal(
    fromWorktree,
    full,
    'a checkout with no .claude/ gives the same proposals as one with it',
  );
  assert.match(
    fromWorktree,
    /^@@ -4,5 \+4,6 @@$/m,
    'the line numbers still come from the agent definition',
  );
  assert.doesNotMatch(
    fromWorktree,
    /could not be read, so whether it already says this was not checked/,
  );
  assert.doesNotMatch(fromWorktree, /file not read, add this under/);
});

test('with no --claude-root the agent definition comes from the main checkout this tool lives in, whatever --repo is', () => {
  const { root } = standIn();
  const worktree = temp('worktree-default');
  put(worktree, 'CLAUDE.md', 'a worktree with no .claude/\n');
  const home = temp('home');
  const out = temp('out');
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
      '--repo',
      worktree,
      '--no-ci',
      '--no-backup',
      '--now',
      '2026-11-05T12:00:00Z',
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home },
    },
  );
  assert.equal(r.status, 0, r.stderr);
  const md = readFileSync(join(out, 'proposals.md'), 'utf8');
  // The stand-in transcripts repeat heredoc writes, so the agent-definition line is looked up: in the real one, which exists.
  assert.doesNotMatch(
    md,
    /file not read, add this under|could not be read, so whether it already says this was not checked/,
    "the real .claude/agents/implementer.md was read, not the worktree's missing one",
  );
});

test('no module that runs writes anywhere but through the one writer, reminder and stubs included', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const WRITES =
    /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|copyFileSync|copyFile|renameSync|rename|mkdirSync|rmSync|unlinkSync|truncateSync|cpSync)\b/;
  for (const file of [
    'reminder.mjs',
    'lib/diff.mjs',
    'lib/proposal.mjs',
    'lib/proposals.mjs',
    'lib/remedies.mjs',
    'stubs/ct-to-utc.mjs',
    'stubs/pipe-exit-guard.mjs',
  ]) {
    const code = readFileSync(join(root, file), 'utf8')
      .split('\n')
      .filter(
        (line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'),
      )
      .join('\n');
    assert.doesNotMatch(code, WRITES, `${file} writes nothing`);
  }
});
