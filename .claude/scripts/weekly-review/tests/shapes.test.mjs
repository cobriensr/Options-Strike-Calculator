import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  commandShape,
  primaryShape,
  repeatPattern,
  stripHeredocs,
} from '../lib/shapes.mjs';

test('commandShape names why a command prompts', () => {
  const cases = [
    ['git status --short', 'simple'],
    ['rm -rf /tmp/scratch', 'ask-rule:rm'],
    ['rm -f build.log', 'ask-rule:rm'],
    ['git checkout -- src/a.ts', 'ask-rule:git'],
    ['git reset --hard HEAD~1', 'ask-rule:git'],
    ['git branch -D old', 'ask-rule:git'],
    ['git push --force origin main', 'ask-rule:git'],
    ['git checkout main', 'simple'],
    ['git restore --staged a.ts', 'simple'],
    ['cd /repo && npm run review', 'compound+cd-prefix'],
    ['npm run review | tail -20', 'pipe'],
    ["python - <<'EOF'\nprint('hi')\nEOF", 'python-heredoc'],
    ["cat > notes.txt <<'EOF'\nbody\nEOF", 'cat-heredoc+redirect'],
    ['echo "a && b" > out.txt', 'redirect'],
    ['echo $(date)', 'substitution'],
    ['sudo systemctl restart x', 'ask-rule:sudo'],
  ];
  for (const [cmd, want] of cases) assert.equal(commandShape(cmd), want, cmd);
});

test('rm is an ask rule only as a command: git rm and docker rm are not', () => {
  for (const cmd of [
    'git rm -r old/',
    'git -C /repo rm -f a.txt',
    'docker rm -f web',
    'npm rm -g thing',
    'echo "x" && git rm -rf dist',
  ]) {
    assert.equal(commandShape(cmd).includes('ask-rule:rm'), false, cmd);
  }
  for (const cmd of [
    'rm -rf dist',
    'cd /repo && rm -f a.txt',
    'make; rm -r build',
    'sudo rm -rf /x',
    'X=1 rm -fr y',
    'ls | xargs rm -f',
    'if true; then rm -rf z; fi',
    '(cd a && rm -rf b)',
    'echo $(rm -rf c)',
  ]) {
    assert.equal(commandShape(cmd).includes('ask-rule:rm'), true, cmd);
  }
});

test('chmod 777 is an ask rule; a narrower chmod is not', () => {
  assert.match(commandShape('chmod 777 deploy.sh'), /ask-rule:chmod/);
  assert.match(
    commandShape('cd /app && sudo chmod -R 777 /app'),
    /ask-rule:chmod/,
  );
  assert.equal(commandShape('chmod 755 deploy.sh'), 'simple');
});

test('operators inside quotes or a heredoc body do not change the shape', () => {
  assert.equal(commandShape('grep -n "rm -rf" notes.md'), 'simple');
  assert.equal(
    commandShape("git commit -F - <<'EOF'\nrm -rf the old thing && more\nEOF"),
    'heredoc',
  );
});

test('stripHeredocs drops the body but keeps the command', () => {
  assert.equal(
    stripHeredocs("cat <<'EOF' > a.txt\nline 1\nline 2\nEOF\necho after"),
    "cat <<'EOF' > a.txt\necho after",
  );
  assert.equal(stripHeredocs('echo no heredoc'), 'echo no heredoc');
});

test('primaryShape picks the one tag that best explains a prompt', () => {
  assert.equal(primaryShape('compound+ask-rule:rm+pipe'), 'ask-rule:rm');
  assert.equal(primaryShape('cat-heredoc+compound+redirect'), 'cat-heredoc');
  assert.equal(primaryShape('python-heredoc+compound'), 'python-heredoc');
  assert.equal(primaryShape('compound+pipe'), 'compound');
  assert.equal(primaryShape('pipe'), 'other');
  assert.equal(primaryShape(null), 'other');
});

test('repeatPattern reduces a command to program, subcommand and flags', () => {
  const cases = [
    ['cd /repo && npm run review > /tmp/log.txt 2>&1', 'npm run review'],
    ['npx vitest run src/a.test.ts 2>&1 | tail -40', 'npx vitest ; tail'],
    [
      'git add -- a.ts b.ts && git commit -F msg.txt',
      'git add -- ; git commit -F',
    ],
    ['timeout 600 npx vitest run | tail -5', 'npx vitest ; tail'],
    ['S=/tmp/x; node scripts/check.mjs --strict', 'node check.mjs --strict'],
    ["python - <<'EOF'\nimport os\nEOF", 'python ; <<heredoc'],
    ['node -e "console.log(1)"', 'node inline -e'],
  ];
  for (const [cmd, want] of cases) assert.equal(repeatPattern(cmd), want, cmd);
});

test('a secret passed as a flag value never reaches a pattern', () => {
  const secret = `${'vcp'}_FAKE0123456789abcdef`; // joined at run time: no whole token-shaped value in the source
  const cases = [
    [`vercel --token ${secret} deploy --prod`, 'vercel deploy --prod'],
    [`vercel --token=${secret} deploy`, 'vercel deploy'],
    [
      `gh api --header "Authorization: Bearer ${secret}" repos/x/y`,
      'gh api --header',
    ],
  ];
  for (const [cmd, want] of cases) {
    const pattern = repeatPattern(cmd);
    assert.ok(!pattern.includes('FAKE0123456789'), cmd);
    assert.ok(pattern.startsWith(want.split(' --')[0]), `${cmd} -> ${pattern}`);
  }
  assert.equal(
    repeatPattern(`vercel --token ${secret} deploy --prod`),
    repeatPattern('vercel --token other deploy --prod'),
  );
});

test('commands that only look around are not patterns', () => {
  for (const cmd of [
    'git status --short',
    'git diff --stat',
    'git log --oneline -5',
    'ls -la',
    'cat README.md',
    'cd /repo && pwd',
    'grep -rn foo src',
    'echo hello',
  ]) {
    assert.equal(repeatPattern(cmd), null, cmd);
  }
});

test('paths, values and numeric flags do not split a pattern', () => {
  assert.equal(
    repeatPattern('npx vitest run a.test.ts | tail -15'),
    repeatPattern('npx vitest run b/c.test.ts | tail -40'),
  );
  assert.equal(
    repeatPattern('npm run review > one.log'),
    repeatPattern('npm run review > two.log 2>&1'),
  );
});
