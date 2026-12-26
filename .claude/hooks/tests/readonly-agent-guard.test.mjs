// Tests for readonly-agent-guard.sh (the bash screen) and readonly-agent-guard.mjs (the decision), run the way
// Claude Code runs a hook: the real .sh through bash, a JSON payload on stdin, CLAUDE_PROJECT_DIR pointed at a
// temp tree of fixture agent files (never the live definitions).
// Run: node --test .claude/hooks/tests/readonly-agent-guard.test.mjs
// It spawns the hook from Node, as pipe-exit-guard.test.mjs does: Git Bash behaves differently there.
// Spec: docs/superpowers/specs/2026-12-09-readonly-agent-guard-design.md ("Scope as built: the lighter version", L1).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const testsDir = dirname(fileURLToPath(import.meta.url));
const hooksDir = join(testsDir, '..');
const hook = join(hooksDir, 'readonly-agent-guard.sh');
const settingsPath = join(hooksDir, '..', 'settings.json');
const TMP = tmpdir().replaceAll('\\', '/'); // the OS temp folder, as the deny message prints it
const REPO_CWD = 'F:/dev/strike-calculator';

const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix = 'readonly-agent-guard-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

// --- fixture project: .claude/agents/<name>.md, never the live definitions -----------------------------------
const agentFile = (name, lines) =>
  `---\nname: ${name}\ndescription: |\n  fixture\n  tools: Edit mentioned in prose is not a tools line\nmodel: sonnet\n${lines.join('\n')}\n---\n\nBody text.\ntools: Read, Edit, Write\n`;
const AGENTS = {
  verifier: ['tools: Read, Grep, Glob, Bash'],
  'disallowed-only': ['disallowedTools: Edit, Write, NotebookEdit, MultiEdit'],
  'tools-minus': ['tools: Read, Bash, Edit', 'disallowedTools: Edit, Write'],
  'todo-write': ['tools: Read, Grep, Glob, Bash, TodoWrite'],
  implementer: [
    'tools: Read, Grep, Glob, Bash, PowerShell, Edit, Write, Skill',
  ],
  'all-tools': [],
  'partial-disallow': ['disallowedTools: Edit, Write'],
  'star-tools': ['tools: *'],
  'edit-only': ['tools: Read, Bash, MultiEdit'],
  'list-form': ['tools: [Read, Grep, Bash]'],
  'star-disallowed': [
    'tools: *',
    'disallowedTools: Edit, Write, NotebookEdit, MultiEdit',
  ],
  'block-list': ['tools:', '  - Read', '  - Grep', '  - Bash'],
  'block-list-edit': ['tools:', '  - Read', '  - Bash', '  - Edit'],
};
let root; // CLAUDE_PROJECT_DIR for the tests
before(() => {
  root = temp('readonly-agent-guard-project-');
  mkdirSync(join(root, '.claude', 'agents'), { recursive: true });
  for (const [name, lines] of Object.entries(AGENTS))
    writeFileSync(
      join(root, '.claude', 'agents', `${name}.md`),
      agentFile(name, lines),
    );
});

// --- spawning ---------------------------------------------------------------------------------------------------
const spawnOptions = ({ project = 'root', env = {}, cwd = testsDir } = {}) => {
  const e = { ...process.env, ...env };
  delete e.CLAUDE_PROJECT_DIR;
  if (project === 'root') e.CLAUDE_PROJECT_DIR = root;
  else if (project) e.CLAUDE_PROJECT_DIR = project;
  return { cwd, env: e };
};
const run = (input, opts = {}) =>
  spawnSync('bash', [opts.script ?? hook], {
    input,
    encoding: 'utf8',
    timeout: 60_000,
    ...spawnOptions(opts),
  });
// One hook call is about half a second (Git Bash, Node, Python), so the table-driven tests run their calls a few at a time.
const runAsync = (input, opts = {}) =>
  new Promise((done) => {
    const child = spawn('bash', [opts.script ?? hook], {
      ...spawnOptions(opts),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      done({ status, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
const POOL = 6;
async function eachRun(items, call, check) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: POOL }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await call(items[i]);
      }
    }),
  );
  results.forEach((r, i) => check(r, items[i]));
}
const payload = ({
  tool = 'Bash',
  command,
  agent = 'verifier',
  cwd = REPO_CWD,
  input,
} = {}) =>
  JSON.stringify({
    session_id: 'test',
    transcript_path: 'x',
    cwd,
    permission_mode: 'default',
    ...(agent ? { agent_id: 'agent-1', agent_type: agent } : {}),
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input: input ?? { command, description: 'test' },
    tool_use_id: 'toolu_test',
  });
const bash = (command, opts = {}) => run(payload({ command, ...opts }));
const bashAsync = (command, opts = {}) =>
  runAsync(payload({ command, ...opts }));

const reasonOf = (r) => {
  assert.equal(r.status, 0, 'a deny is exit 0, with the decision on stdout');
  assert.equal(r.stderr, '');
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  return out.hookSpecificOutput.permissionDecisionReason;
};
const denied = (r, what, agent = 'verifier') => {
  const reason = reasonOf(r);
  assert.ok(
    reason.startsWith(`readonly-agent-guard: ${agent} is a read-only agent`),
    `${what}: reason starts with the guard name: ${reason}`,
  );
  assert.ok(
    reason.includes(TMP),
    `${what}: the reason names the temp folder ${TMP}: ${reason}`,
  );
  return reason;
};
const silent = (r, what) => {
  assert.equal(r.status, 0, `${what}: always exits 0`);
  assert.equal(r.stdout, '', `${what}: no decision on stdout`);
  assert.equal(r.stderr, '', `${what}: nothing on stderr`);
};

// A stand-in `node` first on PATH: it records its stdin where the test can see it, so the test knows whether the .sh started Node.
const fakeNode = () => {
  const dir = temp('readonly-agent-guard-fakenode-');
  const marker = join(dir, 'started.txt').replaceAll('\\', '/');
  // 0o755: Linux runs the stand-in only with an executable bit (Windows ignores it).
  writeFileSync(join(dir, 'node'), '#!/bin/bash\ncat > "$FAKE_NODE_MARKER"\n', {
    mode: 0o755,
  });
  const pathKey =
    Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  return {
    marker,
    env: {
      [pathKey]: `${dir}${delimiter}${process.env[pathKey]}`,
      FAKE_NODE_MARKER: marker,
    },
  };
};

// --- silent: not a read-only agent, or nothing readable -----------------------------------------------------------
test('silent for the main session, an Edit-tools agent, a no-tools-line agent and an agent that drops only some writers', () => {
  silent(
    bash('git commit -m x', { agent: null }),
    'main session (no agent_type)',
  );
  silent(
    bash('git commit -m x', { agent: 'implementer' }),
    'tools name Edit and Write',
  );
  silent(
    bash('git commit -m x', { agent: 'all-tools' }),
    'no tools restriction',
  );
  silent(
    bash('git commit -m x', { agent: 'partial-disallow' }),
    'disallowedTools names only two of the four writers',
  );
  silent(
    bash('git commit -m x', { agent: 'star-tools' }),
    'tools: * is every tool',
  );
  silent(
    bash('git commit -m x', { agent: 'edit-only' }),
    'MultiEdit is a writer too',
  );
  silent(
    bash('git commit -m x', { agent: 'block-list-edit' }),
    'a block-list tools: that names Edit',
  );
  silent(
    bash('echo hi', { agent: 'tools-minus' }),
    'a read-only agent running a harmless command',
  );
});

test('silent when the agent has no file, or its name is not [A-Za-z0-9_-]+', () => {
  silent(
    bash('git commit -m x', { agent: 'Explore' }),
    'built-in agent, no file',
  );
  silent(
    bash('git commit -m x', { agent: 'superpowers:code-reviewer' }),
    'plugin agent name',
  );
  silent(bash('git commit -m x', { agent: '../x' }), 'path-like name');
  silent(
    bash('git commit -m x', { agent: '../agents/verifier' }),
    'traversal back to a real file',
  );
  // The same payload, with the real name, is guarded, so the silence above is the name and not the payload.
  denied(bash('git commit -m x', { agent: 'verifier' }), 'verifier control');
});

test('silent for an unreadable payload', () => {
  silent(run(''), 'empty stdin');
  silent(run('not json'), 'not json');
  silent(
    run(
      '{ "agent_type": "verifier", "tool_name": "Bash", "tool_input": { "command": "git commit',
    ),
    'truncated JSON that names a read-only agent',
  );
  silent(run(JSON.stringify(null)), 'null');
  silent(
    run(
      JSON.stringify({
        agent_type: 'verifier',
        tool_name: 'Bash',
        tool_input: {},
      }),
    ),
    'no command',
  );
  silent(
    run(
      JSON.stringify({
        agent_type: 'verifier',
        tool_name: 'Bash',
        tool_input: { command: ['git commit'] },
      }),
    ),
    'a command that is not a string',
  );
  silent(
    run(
      JSON.stringify({
        agent_type: 'verifier',
        tool_name: 'Read',
        tool_input: { file_path: 'x' },
      }),
    ),
    'a tool the guard does not cover',
  );
});

test('silent when the agent file is unreadable (a directory where the file should be)', () => {
  const project = temp('readonly-agent-guard-unreadable-');
  mkdirSync(join(project, '.claude', 'agents', 'verifier.md'), {
    recursive: true,
  });
  silent(
    run(payload({ command: 'git commit -m x' }), { project }),
    'verifier.md is a folder',
  );
});

// --- the CLAUDE_PROJECT_DIR lookup ----------------------------------------------------------------------------------
test('the agent file is found through CLAUDE_PROJECT_DIR, not the payload cwd', () => {
  const noClaude = temp('readonly-agent-guard-nocwd-'); // holds no .claude
  denied(
    run(
      payload({
        command: 'git commit -m x',
        cwd: noClaude.replaceAll('\\', '/'),
      }),
    ),
    'cwd without a .claude folder',
  );
  denied(
    run(payload({ command: 'git commit -m x' }), {
      project: root.replaceAll('\\', '/'),
    }),
    'forward-slash project dir',
  );
  // A project dir with no agent file is silent even when the cwd has one.
  silent(
    run(payload({ command: 'git commit -m x', cwd: root }), {
      project: noClaude,
    }),
    'project dir without the agent file',
  );
});

test('with CLAUDE_PROJECT_DIR unset, the project is two folders up from the hook script', () => {
  const dir = temp('readonly-agent-guard-unset-');
  mkdirSync(join(dir, '.claude', 'hooks'), { recursive: true });
  mkdirSync(join(dir, '.claude', 'agents'), { recursive: true });
  for (const f of [
    'readonly-agent-guard.sh',
    'readonly-agent-guard.mjs',
    'env-shell-guard.py',
  ])
    copyFileSync(join(hooksDir, f), join(dir, '.claude', 'hooks', f));
  writeFileSync(
    join(dir, '.claude', 'agents', 'verifier.md'),
    agentFile('verifier', AGENTS.verifier),
  );
  const script = join(dir, '.claude', 'hooks', 'readonly-agent-guard.sh');
  denied(
    run(payload({ command: 'git commit -m x' }), { script, project: null }),
    'fallback to ../..',
  );
  silent(
    run(payload({ command: 'git commit -m x', agent: 'implementer' }), {
      script,
      project: null,
    }),
    'an agent with no file in the fallback tree',
  );
});

// --- Decision 1: what makes an agent read-only ----------------------------------------------------------------------
test('read-only comes from the agent file: disallowedTools alone, tools minus disallowedTools, TodoWrite, list forms', () => {
  // block-list: a YAML block list of tools; without that path the agent would read as having no tools and be left unguarded.
  for (const agent of [
    'disallowed-only',
    'tools-minus',
    'todo-write',
    'list-form',
    'block-list',
    'star-disallowed',
    'verifier',
  ]) {
    denied(bash('git commit -m x', { agent }), agent, agent);
  }
  // A frontmatter-looking line in the body or in a block scalar is not a tools line (the fixtures carry both).
  denied(
    bash('git push', { agent: 'verifier' }),
    'verifier with Edit in prose',
  );
});

test('the .sh passes a read-only agent on to Node, including TodoWrite and disallowedTools ones, and stops the rest', () => {
  const { marker, env } = fakeNode();
  const started = (agent, tool = 'Bash') => {
    rmSync(marker, { force: true });
    const r = run(payload({ command: 'git status', agent, tool }), { env });
    assert.equal(r.status, 0, agent);
    return existsSync(marker);
  };
  // The screen is looser than the .mjs: MultiEdit alone, a block list and `tools: *` with disallowedTools are for Node to judge.
  for (const agent of [
    'verifier',
    'todo-write',
    'disallowed-only',
    'tools-minus',
    'list-form',
    'edit-only',
    'block-list',
    'block-list-edit',
    'star-disallowed',
    'partial-disallow',
  ]) {
    assert.equal(started(agent), true, `${agent} goes to Node, which decides`);
  }
  // No tools: line and no disallowedTools: line (every tool), `tools: *`, and tools naming Edit or Write: never denied.
  for (const agent of ['implementer', 'all-tools', 'star-tools']) {
    assert.equal(started(agent), false, `${agent} never reaches Node`);
  }
});

test('speed: an implementer payload, the main session, an unknown agent and a missing file never start Node', () => {
  const { marker, env } = fakeNode();
  const starts = (input, opts = {}) => {
    rmSync(marker, { force: true });
    const r = run(input, { env, ...opts });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    return existsSync(marker);
  };
  assert.equal(
    starts(payload({ command: 'git commit -m x', agent: 'implementer' })),
    false,
    'implementer fixture',
  );
  assert.equal(
    starts(payload({ command: 'git commit -m x', agent: 'all-tools' })),
    false,
    'no tools: and no disallowedTools: line',
  );
  assert.equal(
    starts(payload({ command: 'git commit -m x', agent: 'star-tools' })),
    false,
    'tools: *',
  );
  assert.equal(
    starts(payload({ command: 'git commit -m x', agent: null })),
    false,
    'main session',
  );
  assert.equal(
    starts(payload({ command: 'git commit -m x', agent: 'Explore' })),
    false,
    'no agent file',
  );
  assert.equal(
    starts(payload({ command: 'git commit -m x', agent: '../x' })),
    false,
    'bad agent name',
  );
  assert.equal(
    starts(
      payload({ command: 'git commit -m x', agent: '../agents/verifier' }),
    ),
    false,
    'a traversal that would resolve to a real file',
  );
  assert.equal(starts(''), false, 'empty stdin');
  // Positive control: the same stand-in is started for a read-only agent, and gets the payload whole on stdin.
  const input = payload({ command: 'git commit -m x', agent: 'verifier' });
  assert.equal(starts(input), true, 'verifier starts Node');
  assert.equal(
    readFileSync(marker, 'utf8'),
    input,
    'the payload arrives whole, on stdin',
  );
});

// --- Decision 2: the Agent tool ----------------------------------------------------------------------------------------
const agentCall = (input) => payload({ tool: 'Agent', agent: null, input });

test('Agent: a read-only agent dispatched with a name is denied, saying why and how to dispatch it unnamed', () => {
  const reason = denied(
    run(
      agentCall({
        subagent_type: 'verifier',
        name: 'v1',
        prompt: 'check x',
        description: 'check',
      }),
    ),
    'named verifier',
  );
  assert.match(reason, /dispatched with a name/);
  assert.match(reason, /teammate/);
  assert.match(reason, /without `name`/);
  assert.match(reason, /SendMessage/);
  denied(
    run(
      agentCall({ subagent_type: 'disallowed-only', name: 'd1', prompt: 'x' }),
    ),
    'named disallowedTools agent',
    'disallowed-only',
  );
  // The call is judged by its own subagent_type whoever makes it, a subagent included.
  denied(
    run(
      payload({
        tool: 'Agent',
        agent: 'implementer',
        input: { subagent_type: 'verifier', name: 'v1', prompt: 'x' },
      }),
    ),
    'named verifier from a subagent',
  );
});

test('Agent: silent without a name, for a name-less read-only agent, an implementer, an unknown type or an empty name', () => {
  silent(
    run(
      agentCall({
        subagent_type: 'verifier',
        prompt: 'check x',
        description: 'check',
      }),
    ),
    'verifier, no name',
  );
  silent(
    run(agentCall({ subagent_type: 'implementer', name: 'i1', prompt: 'x' })),
    'implementer, named',
  );
  silent(
    run(agentCall({ subagent_type: 'all-tools', name: 'a1', prompt: 'x' })),
    'no tools restriction, named',
  );
  silent(
    run(
      agentCall({ subagent_type: 'general-purpose', name: 'g1', prompt: 'x' }),
    ),
    'no file, named',
  );
  silent(
    run(
      agentCall({
        subagent_type: '../agents/verifier',
        name: 'v1',
        prompt: 'x',
      }),
    ),
    'bad subagent_type, named (it would resolve to the verifier file)',
  );
  silent(run(agentCall({ name: 'v1', prompt: 'x' })), 'no subagent_type');
  silent(
    run(agentCall({ subagent_type: 'verifier', name: '', prompt: 'x' })),
    'empty name',
  );
  silent(
    run(agentCall({ subagent_type: 'verifier', name: null, prompt: 'x' })),
    'null name',
  );
});

test('Agent: a payload with no "name" key never starts Node, and one with it does', () => {
  const { marker, env } = fakeNode();
  const starts = (input) => {
    rmSync(marker, { force: true });
    const r = run(input, { env });
    assert.equal(r.status, 0);
    return existsSync(marker);
  };
  assert.equal(
    starts(agentCall({ subagent_type: 'verifier', prompt: 'check x' })),
    false,
    'no name key',
  );
  // A prompt that merely talks about a "name" key is escaped inside the JSON string, so it does not count.
  assert.equal(
    starts(
      agentCall({ subagent_type: 'verifier', prompt: 'the "name": field' }),
    ),
    false,
    'prompt text holding "name":',
  );
  assert.equal(
    starts(agentCall({ subagent_type: 'verifier', name: 'v1', prompt: 'x' })),
    true,
    'name key present',
  );
});

test('the PowerShell and Monitor tools are denied for a read-only agent, and only for one', () => {
  for (const tool of ['PowerShell', 'Monitor']) {
    const reason = denied(
      run(payload({ tool, command: 'Get-ChildItem' })),
      tool,
    );
    assert.match(reason, new RegExp(`\`${tool}\``));
    silent(
      run(payload({ tool, command: 'Get-ChildItem', agent: 'implementer' })),
      `${tool}, implementer`,
    );
    silent(
      run(payload({ tool, command: 'Get-ChildItem', agent: null })),
      `${tool}, main session`,
    );
  }
});

// --- the rules ---------------------------------------------------------------------------------------------------------
const GIT_DENY = [
  'commit -m x',
  'push',
  'pull',
  'add .',
  'rm a.ts',
  'mv a b',
  'reset --hard',
  'checkout main',
  'restore a.ts',
  'switch main',
  'rebase main',
  'merge x',
  'cherry-pick abc',
  'revert abc',
  'clean -fd',
  'am p.patch',
  'bisect start',
];
// Each call is run (a few at a time), then every result is checked in order.
const denyAll = (commands, opts, check = () => {}) =>
  eachRun(
    commands,
    (command) => bashAsync(command, opts),
    (r, command) => check(denied(r, command), command),
  );
const silentAll = (commands, opts) =>
  eachRun(
    commands,
    (command) => bashAsync(command, opts),
    (r, command) => silent(r, command),
  );

test('deny: each git subcommand on the list, with the rule named', async () => {
  await denyAll(
    GIT_DENY.map((sub) => `git ${sub}`),
    {},
    (reason, command) =>
      assert.match(
        reason,
        new RegExp(`may not run \`${command.split(' ').slice(0, 2).join(' ')}`),
        command,
      ),
  );
  await denyAll([
    'git -C F:/x -c core.pager=cat --no-pager commit -m x', // after -C, -c and --no-pager
    'git --git-dir=F:/x/.git --no-optional-locks push', // after --git-dir= and another option
    'git apply a.diff',
    'git stash',
    'git stash push -m x',
    'git stash pop',
    'git worktree add ../x',
    'git worktree remove ../x',
    'git worktree move a b',
    ...['-d', '-D', '-m', '-M', '--delete', '--move'].map(
      (flag) => `git branch ${flag} x`,
    ),
    ...['-d', '--delete'].map((flag) => `git tag ${flag} v1`),
  ]);
});

test('deny: npm install family, the gate and build runs, and write flags passed through npm, npx and the tools', async () => {
  await denyAll([
    ...['install', 'i', 'ci', 'uninstall', 'update', 'add'].map(
      (sub) => `npm ${sub} left-pad`,
    ),
    ...[
      'remove',
      'rm',
      'r',
      'un',
      'unlink',
      'up',
      'upgrade',
      'in',
      'ins',
      'isntall',
      'it',
      'install-test',
      'clean-install',
      'ic',
    ].map((sub) => `npm ${sub} left-pad`), // aliases
    'npm --silent install', // a leading option
    ...['review', 'review:steps', 'build', 'format'].map(
      (script) => `npm run ${script}`,
    ),
    'npm run-script review',
    'npm run --silent review', // an option before the script
  ]);
  const flagged = [
    'npm run lint -- --fix',
    'npm run test:run -- -u',
    'npm run test:run -- --update',
    'npx prettier --write src',
    'npx prettier@3 --write src',
    'prettier@3 --write src',
    'prettier.cmd --write src',
    'prettier -w src',
    'node_modules/.bin/prettier --write src',
    'eslint --fix src',
    'npx vitest run -u',
    'vitest --update',
    'npx some-tool --write',
    'npm run lint -- --fix=true',
  ];
  await denyAll(flagged, {}, (reason, command) =>
    assert.match(reason, /--write|-w|--fix|-u|--update/, command),
  );
});

test('deny: gh writes', async () => {
  const pr = [
    'create',
    'merge 1',
    'close 1',
    'reopen 1',
    'comment 1 -b x',
    'edit 1',
    'review 1 -a',
    'ready 1',
  ];
  const issue = [
    'create',
    'close 1',
    'reopen 1',
    'comment 1',
    'edit 1',
    'delete 1',
  ];
  const release = ['create v1', 'delete v1', 'edit v1'];
  await denyAll([
    ...pr.map((sub) => `gh pr ${sub}`),
    ...issue.map((sub) => `gh issue ${sub}`),
    ...release.map((sub) => `gh release ${sub}`),
    'gh workflow run ci.yml',
    'gh run rerun 1',
    'gh run cancel 1',
    'gh -R o/r pr comment 1 -b x', // -R before the group
    ...[
      '-X POST',
      '-XPOST',
      '-X DELETE',
      '--method PATCH',
      '--method=PUT',
      '-f a=b',
      '-fa=b',
      '-F a=b',
      '--field a=b',
      '--field=a=b',
      '--raw-field a=b',
      '--input f.json',
    ].map((args) => `gh api repos/o/r/issues ${args}`),
  ]);
});

test('deny: vercel, railway and neonctl except the read-only subcommands', async () => {
  await denyAll([
    'vercel deploy',
    'vercel --prod',
    'vercel',
    'vercel env pull',
    'vercel promote x',
    'vercel redeploy x',
    'vc deploy',
    'railway up',
    'railway variables',
    'railway redeploy',
    'railway run x',
    'neonctl branches list',
    'neonctl',
    'neon projects list',
    'railway',
    'vercel --version deploy', // a version flag does not make the rest read-only
    'vercel whoami deploy',
    'vercel --scope team deploy', // a leading option and its value are skipped to find the subcommand
    'vercel -s team env pull',
    'vercel --token abc promote x',
    'vercel -t abc --scope team redeploy x',
    'railway --token abc up',
  ]);
});

test('silent: the deploy CLIs asked for their version, help or login, and their read-only subcommands behind --scope or --token', async () => {
  const info = ['--version', '-v', '--help', '-h', 'whoami'];
  await silentAll([
    ...['vercel', 'railway', 'neonctl'].flatMap((cli) =>
      info.map((arg) => `${cli} ${arg}`),
    ),
    'vc --version',
    'neon --help',
    'vercel --help --version', // every argument is an info one
    'vercel --scope team logs x',
    'vercel -s team ls',
    'vercel --token abc inspect x',
    'vercel -t abc --scope team list',
    'vercel --scope=team logs x',
    'vercel --token abc whoami',
    'railway --token abc status',
  ]);
});

test('silent: `command -v X` and `command -V X` only look a command up, so no rule applies to X', async () => {
  await silentAll([
    'command -v vercel',
    'command -V railway',
    'command -pv git',
    'command -v neonctl || echo missing',
    'command -v git push',
    'if command -v vercel; then echo yes; fi',
  ]);
  // `command` without -v still runs what follows it
  await denyAll([
    'command vercel deploy',
    'command -p git push',
    'command -v git; git push',
  ]);
});

test('deny: a literal shell write target outside the OS temp folder', async () => {
  // (the cases below run with the payload cwd in the repo unless a case says otherwise)
  const targets = [
    'echo x > src/a.ts',
    'echo x >> src/a.ts',
    'echo x | tee src/a.ts',
    'echo x > ~/a.ts',
    'echo x > ~/$X/a.ts',
    'echo x > nulx', // not a null device
    'echo x > nul.txt',
    'echo x > /tmp/../../a.txt',
    'echo x > /tmp/../a.txt',
    'echo x > /a.txt',
    'echo x > /c/Users/someone/a.txt',
    'echo x > C:/Users/someone/a.txt',
    `echo x > ${TMP}/../a.txt`,
    'touch a.txt',
    'rm -rf src/old',
    'cp /tmp/a.txt src/a.txt',
    'sed -i s/a/b/ src/a.ts',
    'curl -s -o out.json https://x',
    'cd /tmp && echo x > a.txt', // a folder change: a relative target no longer resolves against cwd
    'pushd /tmp; echo x > a.txt',
    'env -C /tmp sh -c true; echo x > a.txt',
    'env --chdir=/tmp true; echo x > a.txt',
    'echo x > a.txt', // relative to the repo cwd
  ];
  await denyAll(targets, {}, (reason, command) =>
    assert.match(reason, /may not write to `/, command),
  );
  // cwd inside the temp folder, but the command changes folder first: still a deny
  denied(
    bash('cd .. && echo x > a.txt', { cwd: TMP }),
    'cd, then a relative target',
  );
  denied(
    bash('env -C .. true; echo x > a.txt', { cwd: TMP }),
    'env -C, then a relative target',
  );
  // a relative target that climbs out of the temp folder
  denied(
    bash('echo x > ../a.txt', { cwd: TMP }),
    'relative target above the temp folder',
  );
  // With cwd inside temp these would resolve inside it, but the shell expands ~ first.
  await denyAll(
    ['echo x > ~/a.ts', 'echo x > /tmp/~/a.txt', 'echo x > a/~/b.txt'],
    { cwd: TMP },
  );
  // A relative target after a folder change cannot be checked: still denied, and the message says to use an absolute path.
  for (const command of [
    'cd /tmp && echo x > a.txt',
    'pushd /tmp; echo x > a.txt',
    'env -C /tmp sh -c true; echo x > a.txt',
  ]) {
    const reason = denied(bash(command), command);
    assert.match(reason, /may not write to `a\.txt`/, command);
    assert.match(
      reason,
      /use an absolute path inside the temp folder/,
      command,
    );
  }
  // The hook folds case only on Windows (foldCase in readonly-agent-guard.mjs): elsewhere /TMP is not /tmp.
  if (process.platform !== 'win32') {
    denied(bash(`echo x > ${TMP.toUpperCase()}/a.txt`), 'upper-case temp path');
  }
  // A target outside temp that is absolute needs no such advice.
  assert.doesNotMatch(
    denied(bash('cd /tmp && echo x > /c/a.txt'), 'absolute target after cd'),
    /use an absolute path/,
  );
  // /tmp is the Git Bash mount, so .. from it is the Git Bash root and not Temp's parent: five levels up and back down is not Temp.
  // Windows only: on Linux TMP is /tmp itself, so the same climb ends inside it (the silent case below).
  if (process.platform === 'win32') {
    const parts = TMP.split('/').slice(1);
    denied(
      bash(
        `echo x > /tmp/${'../'.repeat(parts.length)}${parts.join('/')}/x.txt`,
      ),
      'climbs to the Git Bash root and back down',
    );
  }
});

test('deny: sed -i and perl -pi -e on a file outside temp name the file, not the script', async () => {
  await denyAll(
    [
      "sed -i 's/a/b/' src/a.ts",
      "sed -i -e 's/a/b/' src/a.ts",
      "sed -i.bak 's/a/b/' src/a.ts",
      "perl -pi -e 's/a/b/' src/a.ts",
      "sed -i -e 's/a/b/' -e 's/c/d/' src/a.ts",
    ],
    {},
    (reason, command) => {
      assert.match(reason, /may not write to `src\/a\.ts`/, command);
    },
  );
});

test('the .mjs checks the agent name itself, whatever the .sh let through', () => {
  const mjs = (input) =>
    spawnSync('node', [join(hooksDir, 'readonly-agent-guard.mjs')], {
      input,
      encoding: 'utf8',
      timeout: 60_000,
      ...spawnOptions({}),
    });
  denied(
    mjs(payload({ command: 'git commit -m x' })),
    'verifier, the .mjs alone',
  );
  silent(
    mjs(payload({ command: 'git commit -m x', agent: '../agents/verifier' })),
    'a traversal that resolves to the verifier file',
  );
  silent(
    mjs(payload({ command: 'git commit -m x', agent: 'verifier.md' })),
    'a dot in the name',
  );
  silent(
    mjs(
      payload({
        tool: 'Agent',
        agent: null,
        input: { subagent_type: '../agents/verifier', name: 'v1', prompt: 'x' },
      }),
    ),
    'Agent: a traversal in subagent_type',
  );
  silent(
    mjs(payload({ command: 'git commit -m x', agent: 'implementer' })),
    'an Edit-tools agent, without the .sh screen',
  );
  silent(mjs(''), 'empty stdin');
  silent(mjs('{"tool_name":"Bash"'), 'truncated JSON');
});

test('deny: the rules apply to every command segment, behind wrappers and keywords', async () => {
  const commands = [
    'echo hi; git commit -m x',
    'ls && git push',
    'ls || git reset --hard',
    'ls | git add',
    'sleep 1 & git add .',
    'echo a\ngit commit -m x',
    'FOO=1 git commit -m x',
    'FOO=1 BAR=2 npm install',
    'env git commit -m x',
    'env -u X git commit -m x',
    'command git push',
    'command -p git push',
    'git.exe push',
    '"C:/Program Files/Git/cmd/git.exe" push',
    'GIT push',
    '/usr/bin/env git push', // the wrappers are matched on the normalized name, as the commands are
    'ENV.EXE git push',
    '/usr/bin/timeout 60 git push',
    'npx.cmd prettier --write src',
    'NPX.CMD prettier --write src',
    '/usr/bin/command git push',
    'timeout 60 git push',
    'timeout -s KILL 60 git push',
    'npx --yes prettier --write src',
    'if true; then git commit -m x; fi',
    'for f in a b; do git add "$f"; done',
    'while true; do git push; done',
    '{ git commit -m x; }',
    '! git commit -m x',
    '(git commit -m x)',
    'x=$(git commit -m x)',
    'echo `git push`',
    'git status > /tmp/a.txt && git add .',
    'git status 2>&1 | head -1; npm install',
    'cat <<EOF > /tmp/a.txt\nbody\nEOF\ngit push',
    'git 2>/dev/null push', // redirections inside the command: their fd and target are not arguments
    'git >/tmp/o.txt push',
    'git >&2 push',
    'git 2>&1 push',
    'git &>/dev/null push',
    'git </dev/null push',
    'git <<< x push',
    'cat <<-EOF > /tmp/a.txt\n\tbody\n\tEOF\ngit push', // a command after a <<- heredoc
    "cat <<'A' > /tmp/a.txt <<'B'\nx\nA\ny\nB\ngit push", // after two heredocs on one line
    "git commit -m 'a; b'",
    'git commit -m "x" # not a comment-only line',
  ];
  await denyAll(commands);
});

test('deny: the reason names the command and the rule, and the temp folder', () => {
  let reason = denied(bash('git commit -m x'), 'git commit');
  assert.match(
    reason,
    /^readonly-agent-guard: verifier is a read-only agent \(its tools have no Edit or Write\), so it may not run `git commit`/,
  );
  assert.match(reason, /Report the change as a finding instead of making it\./);
  assert.match(
    reason,
    /Scratch output may go only to a literal absolute path inside the temp folder/,
  );
  reason = denied(bash('echo x > src/a.ts'), 'write target');
  assert.match(reason, /so it may not write to `src\/a\.ts`/);
  reason = denied(bash('npx prettier --write src'), 'prettier --write');
  assert.match(
    reason,
    /so it may not run `prettier --write src` \(its `--write` flag makes the tool rewrite files\)/,
  );
  denied(
    bash('git push', { agent: 'disallowed-only' }),
    'other agent name',
    'disallowed-only',
  );
});

// --- silent: what a reviewer needs to run -------------------------------------------------------------------------------
test('silent: the read-only commands a reviewer runs', async () => {
  const commands = [
    'git diff',
    'git log',
    'git log --oneline -5',
    'git status',
    'git stash list',
    'git stash show -p',
    'git worktree list',
    'git branch -a',
    'git branch --contains abc123',
    "git branch --list 'feat*'",
    'git tag --contains abc123',
    'git tag -l',
    'git reflog -10',
    'git ls-remote origin',
    'git diff-tree --name-only -r HEAD',
    'git show-branch',
    'git show HEAD:src/a.ts',
    'git blame src/a.ts',
    'git apply --check /tmp/a.diff',
    'git apply --stat /tmp/a.diff',
    'git apply --numstat /tmp/a.diff',
    'git fetch origin',
    'git -C F:/x log -1',
    'git --no-pager diff',
    'npm run',
    'npm run lint',
    'npm run type-check',
    'npm run test:scripts -- scripts/_lib/a.test.mjs',
    'npm ls',
    'npm view left-pad version',
    'npx vitest run a.test.ts',
    'npx vitest run src/a.test.ts --reporter=verbose',
    'npx prettier --check src',
    'npx eslint src --fix-dry-run',
    'npx tsc --noEmit -p tsconfig.api.json',
    'gh pr view 1',
    'gh pr list',
    'gh pr diff 1',
    'gh issue view 1',
    'gh run view 1',
    'gh run list',
    'gh workflow list',
    'gh api repos/o/r/pulls',
    'gh api repos/o/r/pulls -X GET',
    'gh api --method GET repos/o/r/pulls',
    'gh auth status',
    'vercel logs x',
    'vercel ls',
    'vercel list',
    'vercel inspect x',
    'railway logs',
    'railway status',
    'curl -s https://x',
    'curl -s https://x > /dev/null',
    'grep -rn "git push" .',
    'grep -rn git push .',
    'echo "git commit -m x"',
    "echo 'npm install'",
    'echo git push # a comment, not a command',
    'echo a\\; git push', // an escaped separator
    'echo hi # ; git push', // a separator inside a comment
    'ls # && npm install',
    'echo "a && git push"', // separators inside quotes
    "echo 'x; git push'",
    'git log --grep="a | git add"',
    "git log --grep='(git commit)'",
    'echo "a `git push` b"',
    'echo $((1+2))',
    'ls -la src | head -5',
    'cat a.txt',
    'sort a.txt',
    'cd src && git status',
    'cd src; ls',
    'x=1',
    'true && false || echo done',
    'echo x > /dev/null',
    'echo x > /dev/stderr',
    'echo x > /dev/stdout',
    'git status 2>&1',
    'git status >&2',
    'git status &> /dev/null',
    'git status 2>/dev/null >/dev/null',
    'node --version',
    'git log --format="%H" | wc -l',
    'echo a | git commit-tree --help | head -1 | grep -c x',
  ];
  await silentAll(commands);
});

test('silent: writes that land inside the OS temp folder or on /dev/null', async () => {
  const commands = [
    'echo x > /tmp/a.txt',
    'echo x >> /tmp/a.txt',
    'echo x | tee /tmp/a.txt',
    `git diff > ${TMP}/d.txt 2>/dev/null`,
    `echo x > ${TMP}/a/b/c.txt`,
    `echo x > ${TMP.replace(/^(\w):/, (_, d) => `/${d.toLowerCase()}`)}/a.txt`, // MSYS /c/... form
    // compared case-insensitively on Windows only; on Linux the upper-case path is another folder (the deny test)
    ...(process.platform === 'win32'
      ? [`echo x > ${TMP.toUpperCase()}/a.txt`]
      : []),
    'echo x > /tmp/./a/../b.txt',
    'echo x > /tmp/../tmp/b.txt', // .. from /tmp is the Git Bash root, and /tmp is again /tmp below it
    'rm -f /tmp/a.txt',
    'cp src/a.ts /tmp/a.ts',
    'curl -s -o /tmp/a.json https://x',
    'touch /tmp/x',
    `cat > ${TMP}/n.md <<'EOF'\ngit push\nnpm install\nEOF`,
    `cat > /tmp/n.md <<EOF\ngit commit -m x\nEOF`,
    `cat <<-EOF > /tmp/n.md\n\tgit push\n\tEOF`,
    `git diff > /tmp/d.txt <<'A' <<'B'\ngit push\nA\nnpm install\nB`,
    // a target the shell expands first is unknown, so it is not judged
    'echo x > $HOME/src/a.ts',
    'echo x > /tmp/$X/a.txt',
    'echo x > `pwd`/b.txt',
    'echo x > a/$X/b.txt',
    'echo x > "$(pwd)/a"',
    // nul is the Windows null device, in any case
    'echo x > nul',
    'echo x > NUL',
    'echo x > Nul',
    'git status > nul 2>&1',
    // sed -i and perl -pi -e: the parser lists the script beside the file, but only the file is a target
    "sed -i 's/a/b/' /tmp/x.txt",
    "sed -i.bak 's/a/b/' /tmp/x.txt",
    "sed -i -e 's/a/b/' /tmp/x.txt",
    "sed -i -e 's/a/b/' -e 's/c/d/' /tmp/x.txt",
    "perl -pi -e 's/a/b/' /tmp/x.txt",
  ];
  await silentAll(commands);
  // a relative target with the payload cwd inside the temp folder, and no folder change in the command
  silent(
    bash('echo x > a.txt', { cwd: TMP }),
    'relative > a.txt, cwd inside temp',
  );
  silent(
    bash('echo x > sub/a.txt', { cwd: `${TMP}/sub-parent` }),
    'relative path under a cwd inside temp',
  );
  silent(bash('echo x > a.txt', { cwd: tmpdir() }), 'cwd as a backslash path');
  silent(
    bash('echo x > ../b/a.txt', { cwd: `${TMP}/a` }),
    'relative path that stays inside temp',
  );
});

// --- the parser: the segment rules run first, and a parser that fails or says ASK means "no targets" ----------------------
test('the segment rules do not wait on the parser: a command the parser answers ASK for is still denied by them', () => {
  // The parser says ASK for the .env write below, so it lists no targets; `git commit` is denied on its own words.
  denied(
    bash('git commit -am x; rm -f .env.$X'),
    'git commit before an .env write the parser asks about',
  );
  denied(
    bash('npm install; rm -f .env.$X'),
    'npm install before an .env write the parser asks about',
  );
  silent(
    bash('echo hi; rm -f .env.$X'),
    'ASK with no rule hit: no targets, so silent',
  );
});

test('a broken parser lists no targets: the segment rules still deny, a write target is silent; the real parser denies the target', () => {
  const copy = (py) => {
    const d = temp('readonly-agent-guard-copy-');
    for (const f of ['readonly-agent-guard.sh', 'readonly-agent-guard.mjs'])
      copyFileSync(join(hooksDir, f), join(d, f));
    if (py === 'real')
      copyFileSync(
        join(hooksDir, 'env-shell-guard.py'),
        join(d, 'env-shell-guard.py'),
      );
    else if (py !== null) writeFileSync(join(d, 'env-shell-guard.py'), py);
    return join(d, 'readonly-agent-guard.sh');
  };
  const rules = [
    'git commit -m x',
    'npm install',
    'git commit -am x; rm -f .env.$X',
  ];
  const redirect = 'echo x > src/a.ts';
  for (const command of [...rules, redirect])
    denied(
      run(payload({ command }), { script: copy('real') }),
      `${command}: real parser, a control`,
    );
  const broken = {
    'exits 1': 'import sys\nsys.exit(1)\n',
    'exits 1 after printing records':
      'import sys\nsys.stdout.write("OK\\0Tsrc/a.ts\\0")\nsys.stdout.flush()\nsys.exit(1)\n',
    'prints garbage': 'import sys\nsys.stdout.write("garbage\\0Tx\\0")\n',
    'prints ASK': 'import sys\nsys.stdout.write("ASK\\0")\n',
    'prints NOCMD': 'import sys\nsys.stdout.write("NOCMD\\0")\n',
    'prints nothing': 'pass\n',
    'is a syntax error': 'this is not python (\n',
    'is missing': null,
  };
  for (const [what, py] of Object.entries(broken)) {
    const script = copy(py);
    for (const command of rules)
      denied(
        run(payload({ command }), { script }),
        `parser ${what}: ${command}`,
      );
    silent(
      run(payload({ command: redirect }), { script }),
      `parser ${what}: ${redirect}`,
    );
    silent(
      run(payload({ command: 'git commit -m x', agent: null }), { script }),
      `parser ${what}, no agent_type`,
    );
  }
});

test('the .mjs is silent when it cannot run at all (a syntax error in it), and the wrapper still exits 0', () => {
  const d = temp('readonly-agent-guard-syntax-');
  copyFileSync(hook, join(d, 'readonly-agent-guard.sh'));
  writeFileSync(
    join(d, 'readonly-agent-guard.mjs'),
    'this is not javascript (\n',
  );
  silent(
    run(payload({ command: 'git commit -m x' }), {
      script: join(d, 'readonly-agent-guard.sh'),
    }),
    'syntax error in the .mjs',
  );
});

test('the parser is called unchanged: python3 -I -S -X utf8, the payload on stdin, and only T and P records are used', () => {
  // A stand-in parser reports a T record outside temp and a P pair whose destination is inside; the command itself is harmless.
  const d = temp('readonly-agent-guard-standin-');
  for (const f of ['readonly-agent-guard.sh', 'readonly-agent-guard.mjs'])
    copyFileSync(join(hooksDir, f), join(d, f));
  const seen = join(d, 'seen.json').replaceAll('\\', '/');
  const py = (records) =>
    `import sys, json\nopen(${JSON.stringify(seen)}, 'w').write(json.dumps({'argv': sys.argv, 'flags_isolated': sys.flags.isolated, 'no_site': sys.flags.no_site, 'utf8': sys.flags.utf8_mode, 'stdin': sys.stdin.buffer.read().decode('utf-8')}))\nsys.stdout.buffer.write(${JSON.stringify(records)}.encode().replace(b'|', b'\\0'))\n`;
  const script = join(d, 'readonly-agent-guard.sh');
  const input = payload({ command: 'echo harmless' });
  writeFileSync(join(d, 'env-shell-guard.py'), py('OK|Tsrc/a.ts|'));
  const reason = denied(run(input, { script }), 'a T record outside temp');
  assert.match(reason, /`src\/a\.ts`/);
  const call = JSON.parse(readFileSync(seen, 'utf8'));
  assert.equal(call.stdin, input, 'the payload arrives whole on stdin');
  assert.equal(call.flags_isolated, 1, '-I');
  assert.equal(call.no_site, 1, '-S');
  assert.equal(call.utf8, 1, '-X utf8');
  assert.equal(call.argv.length, 1, 'no other argument');
  // P records: the destination counts, the source does not; U, C, W and unknown records are ignored.
  writeFileSync(
    join(d, 'env-shell-guard.py'),
    py(
      'OK|P/etc/passwd\x01/tmp/ok.txt|U<what>|Cgit\x01push|Wcode|Xjunk|T/tmp/fine.txt|',
    ),
  );
  silent(
    run(input, { script }),
    'P source outside temp, destination inside, other records ignored',
  );
  writeFileSync(
    join(d, 'env-shell-guard.py'),
    py('OK|P/tmp/a.txt\x01src/dest.ts|'),
  );
  assert.match(
    denied(run(input, { script }), 'P destination outside temp'),
    /`src\/dest\.ts`/,
  );
});

// --- Phase 1's fixtures and the live files ----------------------------------------------------------------------------
test('the guard never edits the live agent definitions or the parser (they are read, not changed)', () => {
  const before = readFileSync(join(hooksDir, 'env-shell-guard.py'), 'utf8');
  bash('git commit -m x');
  assert.equal(
    readFileSync(join(hooksDir, 'env-shell-guard.py'), 'utf8'),
    before,
  );
});

test('settings.json registers the guard once, on Bash, PowerShell, Monitor and Agent, failing open', () => {
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  const entries = settings.hooks.PreToolUse.filter((e) =>
    e.hooks.some((h) => h.command.includes('readonly-agent-guard')),
  );
  assert.equal(entries.length, 1, 'one PreToolUse entry');
  assert.equal(entries[0].matcher, 'Bash|PowerShell|Monitor|Agent');
  assert.equal(entries[0].hooks.length, 1);
  const [h] = entries[0].hooks;
  assert.equal(h.type, 'command');
  assert.equal(
    h.command,
    '"$CLAUDE_PROJECT_DIR"/.claude/hooks/readonly-agent-guard.sh',
  );
  assert.equal(h.timeout, 30);
  assert.equal(h.onFailure, 'continue');
  assert.equal(h.if, undefined, 'no if filter: the guard decides');
});
