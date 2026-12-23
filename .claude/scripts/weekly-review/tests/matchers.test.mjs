import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  around,
  pipeHidesExitCode,
  sharedCheckoutStash,
  utcGateMismatch,
  utcOffsetMismatch,
} from '../lib/matchers.mjs';

const utc = (s) => Date.parse(s);
// 2026-10-30 is CDT (UTC-5); 2026-11-04 is CST (UTC-6). Daylight time ended 2026-11-01.
const CDT_DAY = utc('2026-10-30T18:00:00Z');
const CST_DAY = utc('2026-11-04T18:00:00Z');

test('a pipe on a git or gate step that is followed by && is flagged', () => {
  const flagged = [
    'git rebase --continue 2>&1 | tail -2 && git add -A && git commit -m x',
    'npx prettier --check f.md | tail -1 && git commit -m x',
    'npm run review | tail -5 && git commit -m x',
    'cd repo && npm run review 2>&1 | tail && git push',
    'node scripts/review-gate.mjs seal | cat && git commit -m x',
    'git -C wt commit -m x | tail -1 && echo done',
    'vitest run | tail -3 && echo ok',
    'git push 2>&1 | tail -3 && echo pushed',
    'npm run review |& tail -3 && git commit -m x', // |& pipes stderr too
    'npm.cmd run review | tail -3 && git commit -m x', // a Windows launcher
    'npx.cmd vitest run | tail -3 && echo ok',
    'git --git-dir ../x.git commit -m x | tail -1 && echo done', // the option's value is not the subcommand
    'git --work-tree wt commit -m x | tail -1 && echo done',
    'git --namespace n commit -m x | tail -1 && echo done',
    'git stash | tail -1 && echo done', // a bare stash is a push
    'git stash pop | tail -2 && git status',
    'git tag v1.0 | tail -1 && git push', // creating a tag, not listing
    'git submodule update | tail -1 && echo ok',
    'git merge feature | tail -2 && git push', // merge, not merge-base
    "git commit -m @'\nfix\n'@ | tail -1 && echo done", // a real pipe after a PowerShell here-string
  ];
  for (const cmd of flagged) assert.ok(pipeHidesExitCode(cmd), cmd);
});

test('a pipe that cannot hide a failure that matters is not flagged', () => {
  const quiet = [
    'npm run review | tail -5', // nothing after it
    'git status --short | head -5 && echo ok', // read-only git
    'git log --oneline | head -3 && npm run review',
    'git diff --stat | tail -1 && git add -- f',
    'git add -- f && git commit -m x | tail -1', // the pipe is in the last step
    'ls | wc -l && git commit -m x', // not git or a gate
    'set -o pipefail; npm run review | tail && git commit -m x',
    'npm run review | tail; echo "${PIPESTATUS[0]}" && git commit -m x',
    'gh pr checks | tail -2 && echo done',
    'git commit -m "a | b && c"', // pipe and && inside a quoted message
    "git commit -m 'review | tail && push'",
    'npm run review || echo failed', // || is not a pipe
    'npm run review || echo failed && git commit -m x', // nor is it one in front of an &&
    'echo hi',
    '',
    // git commands that only look, beyond status, diff and log:
    'git merge-base HEAD origin/main | cut -c1-7 && git log -1',
    'git for-each-ref refs/heads | head -5 && git status',
    'git show-ref | head -3 && echo ok',
    'git name-rev HEAD | cat && echo ok',
    'git diff-tree --no-commit-id --name-only -r HEAD | head -3 && echo ok',
    'git diff-index --name-only HEAD | head -3 && echo ok',
    'git count-objects -v | head -3 && echo ok',
    'git cherry -v | head -3 && echo ok',
    // an option's value is not the subcommand:
    'git --git-dir ../x.git log | head -3 && git status',
    'git --work-tree wt status | head -3 && echo ok',
    'git --namespace n log | head -3 && echo ok',
    // a subcommand that changes things in general, in its look-only form:
    'git stash list | head -3 && git status',
    "git tag -l 'v*' | head -3 && git log -1",
    'git tag --list | head -3 && git log -1',
    'git submodule status | head -3 && git status',
  ];
  for (const cmd of quiet) assert.equal(pipeHidesExitCode(cmd), null, cmd);
});

// Git subcommands that look in one form and write in another. Each row is the git command alone; the test puts
// `| tail -3 && echo ok` after it. A form the matcher does not recognise is flagged: a false refusal costs one
// call, a missed write is what the hook exists to stop. Quotes are blanked to S before the matcher sees the words.
const chained = (git) => `${git} | tail -3 && echo ok`;
const LOOK_ONLY = {
  branch: [
    'git branch',
    'git branch -a',
    'git branch -r',
    'git branch -v',
    'git branch -vv',
    'git branch -avv',
    'git branch --show-current',
    'git branch --sort=-committerdate',
    'git branch --sort committerdate',
    "git branch --format='%(refname:short)'",
    'git branch --column',
    'git branch --no-color',
    'git branch -l',
    'git branch --list',
    "git branch -l 'feat/*'",
    "git branch --list 'feat/*' 'fix/*'",
    "git branch -a -l 'feat/*'",
    'git branch --contains abc123',
    'git branch --no-contains abc123',
    'git branch --merged main',
    'git branch --no-merged main',
    'git branch --points-at HEAD',
    'git branch --merged',
    'git branch --contains=abc123',
    'git branch --contains HEAD x',
    'git branch -a --contains abc123',
    "git branch -r --merged origin/main 'feat/*'",
    "git branch -l -- 'feat/*'",
    'git branch -a 2>&1',
    'git branch -a 2> /dev/null',
    'git branch -a >/dev/null 2>&1',
    'git -C d branch -a',
    'git --git-dir ../x.git branch -vv',
    'git branch -a &> /dev/null',
    'git branch -a >> log',
  ],
  remote: [
    'git remote',
    'git remote -v',
    'git remote --verbose',
    'git remote show origin',
    'git remote -v show origin',
    'git remote get-url origin',
    'git remote get-url --all origin',
    'git remote show origin 2>&1',
    'git -C d remote -v',
  ],
  worktree: [
    'git worktree list',
    'git worktree list --porcelain',
    'git worktree list 2>&1',
    'git -C d worktree list',
  ],
  config: [
    'git config --get user.name',
    'git config --get-all remote.origin.fetch',
    "git config --get-regexp 'remote\\..*'",
    'git config --get-urlmatch http https://x.example',
    'git config -l',
    'git config --list',
    'git config --global --list',
    'git config --show-origin --list',
    'git config get user.name',
    'git config list',
    'git config user.name',
    'git config --global user.name',
    'git config -f .gitmodules --get-regexp path',
    'git config --file .gitmodules user.name',
    'git config --blob HEAD:.gitmodules --list',
    'git config --type bool core.bare',
    'git config --default x --get k',
    'git config --get user.name 2>/dev/null',
    // flags that read, or only choose where or how: the allowlist `configLooksOnly` lets through
    'git config -t bool core.bare',
    'git config --bool core.bare',
    'git config --local user.name',
    'git config --system --list',
    'git config --worktree --list',
    'git config --show-scope --list',
    'git config --name-only --get-regexp alias',
    'git config --null --list',
    'git config -z --list',
    'git config --includes --get k',
    'git config --no-includes --list',
    'git config --get-all --regexp k',
    'git config --file=.gitmodules --get-regexp path',
    'git config --type=bool core.bare',
    'git config --default=x --get k',
    'git config --get --url=https://x.example http.proxy',
    'git config --global --get k',
    'git config --show-names --list',
    'git config --int core.x',
    'git config --bool-or-int core.x',
    'git config --bool-or-str core.x',
    'git config --path core.x',
    'git config --expiry-date core.x',
    'git config --all --get k',
    'git config --fixed-value --get k v',
    'git config --value=x --get k',
    'git config --blob=HEAD:.gitmodules --list',
    'git -C d config --get k',
  ],
  reflog: [
    'git reflog',
    'git reflog show',
    'git reflog show HEAD',
    'git reflog show --date=iso',
    'git reflog exists refs/heads/x',
    'git reflog HEAD',
    'git reflog HEAD@{1}',
    'git reflog -n 5',
    'git reflog -5',
    'git reflog 2>&1',
    'git -C d reflog show',
  ],
  tag: [
    'git tag',
    'git tag -n',
    'git tag -n5',
    'git tag --sort=-v:refname',
    'git tag --contains abc123',
    'git tag --points-at HEAD',
    'git tag --merged main',
    'git tag --no-merged main',
    "git tag -l 'v*'",
    'git tag --list',
    "git tag -n -l 'v*'",
    "git tag -l -- 'v*'",
    "git tag -l -n5 'v1*'",
    "git tag --sort=-v:refname 'v1*' -l",
    'git tag 2>&1',
    'git tag -n5 v1', // -n implies --list: v1 is a pattern
  ],
  stash: [
    'git stash list',
    'git stash show',
    'git stash show -p stash@{1}',
    'git stash create',
    'git stash list 2>&1',
  ],
  submodule: ['git submodule status', 'git submodule status --recursive'],
};
const WRITES = {
  branch: [
    'git branch -d x',
    'git branch -D x',
    'git branch --delete x',
    'git branch -m a b',
    'git branch -M a b',
    'git branch --move a b',
    'git branch -c a b',
    'git branch -C a b',
    'git branch --copy a b',
    'git branch -f x',
    'git branch --force x',
    'git branch -u origin/x',
    'git branch --set-upstream-to=origin/x',
    'git branch --set-upstream-to origin/x',
    'git branch --unset-upstream',
    'git branch --edit-description',
    'git branch -t x origin/x',
    'git branch --track x origin/x',
    'git branch feat',
    'git branch -- feat',
    'git branch feat origin/main',
    'git branch -v feat',
    'git branch --column feat', // -v and --column do not make it list: a name still creates
    'git branch -vD x',
    'git branch -dr origin/x',
    'git branch -l -D x',
    'git branch --contains abc123 -D x',
    'git branch -D x 2>&1',
    'git -C d branch -D x',
    'git --git-dir ../x.git branch -D x',
    'git branch --del x', // git accepts an unambiguous prefix of a long flag
    'git branch 2>&1 -D x',
    'git branch -a 2>/dev/null -D x',
    'git branch 2> err -D x', // a redirection before the word that matters does not hide it
  ],
  remote: [
    'git remote add o https://x.example',
    'git remote remove o',
    'git remote rm o',
    'git remote rename a b',
    'git remote set-url o https://x.example',
    'git remote set-head o -a',
    'git remote set-branches o main',
    'git remote prune o',
    'git remote update',
    'git remote -v update',
    'git -C d remote add o u',
    'git remote 2>&1 add o u',
  ],
  worktree: [
    'git worktree add ../wt',
    'git worktree remove wt',
    'git worktree move a b',
    'git worktree prune',
    'git worktree lock wt',
    'git worktree unlock wt',
    'git worktree repair',
    'git worktree',
    'git -C d worktree add ../w',
    'git worktree 2>&1 add ../w',
  ],
  config: [
    'git config user.name S',
    'git config --global user.name S',
    'git config --unset user.name',
    'git config --unset-all k',
    'git config --add k v',
    'git config --replace-all k v',
    'git config --rename-section a b',
    'git config --remove-section a',
    'git config -e',
    'git config --edit',
    'git config set k v',
    'git config unset k',
    'git config rename-section a b',
    'git config remove-section a',
    'git config edit',
    'git config -f file k v',
    'git config --get k --unset k',
    'git config --unset k --get k',
    'git config --list --edit',
    'git config --get-all k --add k v',
    'git config user.name S 2>&1',
    'git -C d config k v',
    'git config 2> err --unset k',
    // git accepts an unambiguous prefix of a long flag, and a flag the matcher does not know is not skipped
    'git config --rem a',
    'git config --unset-a k',
    'git config --unset-al k',
    'git config --remove-s a',
    'git config --ed',
    'git config --frobnicate k',
  ],
  reflog: [
    'git reflog expire --expire=now --all',
    'git reflog expire',
    'git reflog delete HEAD@{1}',
    'git reflog drop',
    'git reflog -n 5 expire',
    'git reflog expire --all 2>&1',
    'git -C d reflog expire',
    'git reflog 2>&1 expire',
    'git reflog "expire" --all',
    "git reflog 'delete' HEAD@{1}",
    'git reflog $SUB --all', // a quoted or variable word is not a ref the matcher can read
  ],
  tag: [
    'git tag v1',
    'git tag -a v1',
    'git tag -a v1 -m S',
    'git tag -s v1',
    'git tag -u key v1',
    'git tag -f v1',
    'git tag -d v1',
    'git tag --delete v1',
    'git tag -m S v1',
    'git tag -F file v1',
    'git tag -e v1',
    'git tag -a -m -l v3',
    'git tag -l -d v1',
    'git tag -d -l',
    'git tag -l -a v1',
    'git tag v1 abc123',
    'git tag --sort=-v:refname v3',
    'git tag v1 2>&1',
    'git -C d tag v1',
    'git tag --del v1',
    'git tag 2>&1 v1',
  ],
  stash: [
    'git stash',
    'git stash pop',
    'git stash drop',
    'git stash push -m S',
    'git stash apply',
    'git stash clear',
    'git stash branch x',
  ],
  submodule: [
    'git submodule',
    'git submodule foreach git pull',
    'git submodule update --init',
    'git submodule sync',
    'git submodule add https://x.example',
  ],
};

test('a git subcommand that also writes is quiet in its look-only forms and flagged in every form that writes', () => {
  for (const [sub, rows] of Object.entries(LOOK_ONLY)) {
    for (const git of rows)
      assert.equal(
        pipeHidesExitCode(chained(git)),
        null,
        `${sub} look-only: ${git}`,
      );
  }
  for (const [sub, rows] of Object.entries(WRITES)) {
    for (const git of rows)
      assert.ok(pipeHidesExitCode(chained(git)), `${sub} writes: ${git}`);
  }
  assert.deepEqual(
    Object.keys(LOOK_ONLY),
    Object.keys(WRITES),
    'every subcommand has both kinds of row',
  );
});

test('a PowerShell here-string is a message: an apostrophe or a pipe in it does not make a chain', () => {
  const quiet = [
    "git commit -m @'\nfix: don't pipe | tail && break\n'@",
    'git commit -m @"\nfix: say "no" to npm run review | tail && git push\n"@',
    "git add -- f && git commit -m @'\r\nit's done | head && stop\r\n'@",
  ];
  for (const cmd of quiet) assert.equal(pipeHidesExitCode(cmd), null, cmd);
  // The same text with the here-string markers gone is a real chain.
  assert.ok(pipeHidesExitCode('npm run review | tail && git push -m done'));
  // An unterminated @' is not a here-string: the text after it is still read.
  assert.ok(pipeHidesExitCode("echo @'\nx\nnpm run review | tail && git push"));
});

test('a heredoc body does not count as part of the chain', () => {
  const msg = [
    "git add -- f && git commit -F - <<'EOF'",
    'fix: x | y && z',
    'npm run review | tail && push',
    'EOF',
  ].join('\n');
  assert.equal(pipeHidesExitCode(msg), null);
  const after = [
    "cat <<'EOF' > note.txt",
    'text',
    'EOF',
    'npm run review | tail && git commit -m x',
  ].join('\n');
  assert.ok(
    pipeHidesExitCode(after),
    'a real chain after the heredoc still counts',
  );
});

test('a ; ends the chain: the pipe before it is not followed by &&', () => {
  assert.equal(
    pipeHidesExitCode('npm run review | tail; git commit -m x && echo ok'),
    null,
  );
  assert.equal(
    pipeHidesExitCode('npm run review | tail\ngit commit -m x && echo ok'),
    null,
  );
});

test('a UTC conversion whose offset does not match the day is flagged', () => {
  const wrong = [
    ['wake at 13:00 UTC (08:00 CDT)', CST_DAY, 'CDT named on a CST day'],
    ['9:30 CT is 14:30 UTC (UTC-5)', CST_DAY, 'UTC-5 on a CST day'],
    ['date -u -d "today 14:00 + 5 hours"', CST_DAY, '+ 5 hours on a CST day'],
    ['14:30Z is 08:30 CST', CDT_DAY, 'CST named on a CDT day'],
    ['open is 14:30 UTC, i.e. UTC-6', CDT_DAY, 'UTC-6 on a CDT day'],
    ['subtract 5 h from the UTC time', CST_DAY, 'subtract 5 h on a CST day'],
    ['convert to UTC: add 6 hours', CDT_DAY, 'add 6 hours on a CDT day'],
  ];
  for (const [text, ts, why] of wrong)
    assert.ok(utcOffsetMismatch(text, ts), why);
});

test('a UTC conversion with the right offset, or no conversion, is not flagged', () => {
  const fine = [
    ['wake at 14:00 UTC (08:00 CST)', CST_DAY],
    ['9:30 CT is 14:30 UTC (UTC-5)', CDT_DAY],
    ['08:30 CDT market open', CST_DAY], // no UTC in the text: not a conversion
    ['subtract 5 h (CDT) / 6 h (CST) from UTC', CST_DAY], // names both: a table, not a conversion
    ['the UTC clock runs to 21:00', CST_DAY], // no offset named
    ['', CST_DAY],
  ];
  for (const [text, ts] of fine)
    assert.equal(utcOffsetMismatch(text, ts), null, text);
});

test('the change instant itself decides which offset is right', () => {
  const text = 'that is 12:00 UTC (CDT)';
  assert.ok(
    utcOffsetMismatch(text, utc('2026-11-01T07:00:00Z')),
    'CST has begun',
  );
  assert.equal(
    utcOffsetMismatch(text, utc('2026-11-01T06:59:00Z')),
    null,
    'one minute earlier CDT is right',
  );
});

test('the pipe matcher returns the step it flagged, so the report shows the part that matched', () => {
  const long = `cd ${'x/'.repeat(120)} && npm run review 2>&1 | tail -5 && git commit -m x`;
  const hit = pipeHidesExitCode(long);
  assert.match(hit, /npm run review 2>&1 \| tail -5/);
  assert.ok(!hit.includes('x/x/x/x/x/x/x/x'), 'not the start of the command');
});

test('around() cuts a window of text around the first match and gives null when there is none', () => {
  const text = `${'a'.repeat(200)} NEEDLE ${'b'.repeat(300)}`;
  const cut = around(text, /NEEDLE/);
  assert.ok(cut.includes('NEEDLE'));
  assert.equal(
    cut.length,
    60 + 'NEEDLE'.length + 100,
    'sixty characters before, a hundred after',
  );
  assert.equal(
    around('short NEEDLE text', /NEEDLE/),
    'short NEEDLE text',
    'a short text is returned whole',
  );
  assert.equal(around('nothing here', /NEEDLE/), null);
});

test('a conversion that names a date is judged against the offset on that date', () => {
  // Written on a CST day, but about a CDT date and a CDT date is right to use CDT.
  assert.equal(
    utcOffsetMismatch('2026-10-28 20:00Z is 15:00 CDT on 10-28', CST_DAY),
    null,
  );
  assert.equal(
    utcOffsetMismatch(
      'the bar at 2026-04-05 15:44 CDT, which is 20:44 UTC',
      CST_DAY,
    ),
    null,
  );
  // The same words about a date in winter are wrong, on any day they were written.
  assert.ok(
    utcOffsetMismatch(
      'the bar at 2026-12-05 15:44 CDT, which is 20:44 UTC',
      CDT_DAY,
    ),
  );
  // A date in the text that is not a date (a version, a count) does not change the day it was written.
  assert.ok(
    utcOffsetMismatch('wake at 13:00 UTC (08:00 CDT) after 3-4 tries', CST_DAY),
  );
});

test('the date nearest the claim decides, and a date far from it does not', () => {
  // Two dates both within reach: the one beside the claim wins, whichever comes first.
  assert.equal(
    utcOffsetMismatch(
      'on 2026-12-05 we looked, then 2026-04-05 15:44 CDT is 20:44 UTC',
      CST_DAY,
    ),
    null,
  );
  assert.equal(
    utcOffsetMismatch(
      '2026-04-05 15:44 CDT is 20:44 UTC, then on 2026-12-05 we looked',
      CST_DAY,
    ),
    null,
  );
  const filler = 'x'.repeat(300);
  // A winter date far before a summer one: the claim sits by the summer date, so CDT is right.
  assert.equal(
    utcOffsetMismatch(
      `on 2026-12-05 we looked. ${filler} then 2026-04-05 15:44 CDT is 20:44 UTC`,
      CST_DAY,
    ),
    null,
  );
  // A summer date more than 100 characters from the claim is ignored: judged on the day written (CST).
  assert.ok(
    utcOffsetMismatch(
      `on 2026-04-05 we looked. ${filler} then 15:44 CDT is 20:44 UTC`,
      CST_DAY,
    ),
  );
});

test('a pipe is only flagged when the step is the git or gate command itself and the pipe filters its output', () => {
  const notFlagged = [
    'cat eslint.config.ts | head -5 && echo ok', // a gate name as an argument
    'ls prettier.config.js | wc -l && echo ok',
    'grep -n vitest package.json | head -3 && echo ok',
    'git archive HEAD | tar -x -C out && ls out', // the pipe carries data
    'git archive HEAD | tee out.tar && ls out.tar', // even into a filter
    'npm run review | diff - baseline.txt && echo same', // the next command checks the data
    'git show HEAD:f.txt | diff - f.txt && echo same',
    'echo hi | git commit -F - && echo done', // the left step is echo
  ];
  for (const cmd of notFlagged) assert.equal(pipeHidesExitCode(cmd), null, cmd);
  const flagged = [
    'FOO=1 npm run review 2>&1 | tail -3 && git commit -m x', // an assignment in front
    'time npm run review | tail -3 && git commit -m x', // a wrapper in front
    'timeout 600 npm run review | tee review.log && git commit -m x',
    'F:/repo/nightly/.venv/Scripts/python.exe -m pytest -q 2>&1 | tail -2 && echo ok',
    'git -c core.pager=cat commit -m x | cat && git push',
    'npx --no-install eslint . | head -20 && echo ok',
    'pytest -q | grep -c passed && echo ok',
  ];
  for (const cmd of flagged) assert.ok(pipeHidesExitCode(cmd), cmd);
});

// 2026-11-04 is CST: 09:50 CT is 15:50 UTC. All values here are invented.
const gate = (hhmm, description = '', echo = '') => ({
  command: `until [ "$(date -u +%H%M)" -ge ${hhmm} ]; do sleep 60; done; echo "wake${echo}"`,
  description,
});

test('a date -u gate whose UTC time implies the wrong CT offset for the day is flagged', () => {
  const wrong = [
    [
      gate(1450, 'Wake at 09:50 CT for the check'),
      CST_DAY,
      'implies UTC-5 on a CST day',
    ],
    [
      gate(1336, 'Wait until 08:36 CT for the health check'),
      CST_DAY,
      'implies UTC-5 on a CST day',
    ],
    [
      gate(1550, 'Wake at 09:50 CT for the check'),
      CDT_DAY,
      'implies UTC-6 on a CDT day',
    ],
    [
      gate(1450, '', ' (09:50 CST)'),
      CST_DAY,
      'the CT time is in the echo, not the description',
    ],
    [
      gate(150, 'Wake at 7:50 pm CT'),
      CDT_DAY,
      'a three-digit gate past midnight UTC, pm CT: 19:50 CT is 01:50 UTC, UTC-6 on a CDT day',
    ],
    [
      gate(530, 'Wake at 12:30 am CT'),
      CST_DAY,
      '12:30 am is 00:30: 05:30 UTC is UTC-5, wrong on a CST day',
    ],
  ];
  for (const [g, ts, why] of wrong)
    assert.ok(utcGateMismatch(g.command, g.description, ts), why);
  assert.match(
    utcGateMismatch(
      gate(1450, 'Wake at 09:50 CT').command,
      'Wake at 09:50 CT',
      CST_DAY,
    ),
    /1450.*09:50.*UTC-5.*UTC-6/,
  );
});

test('a date -u gate with the right offset, no CT time, or an unrelated time is not flagged', () => {
  const fine = [
    [gate(1550, 'Wake at 09:50 CT for the check'), CST_DAY],
    [gate(1450, 'Wake at 09:50 CT for the check'), CDT_DAY],
    [gate(1550, '', ' (09:50 CST)'), CST_DAY],
    [gate(150, 'Wake at 7:50 pm CT'), CST_DAY],
    [gate(630, 'Wake at 12:30 am CT'), CST_DAY], // 12:30 am is 00:30 CT, which is 06:30 UTC on a CST day
    [gate(1450, 'Wake for the label check'), CST_DAY], // no CT time named
    [gate(1700, 'Wake at 09:50 CT'), CST_DAY], // implies 7 h: not one of the two offsets, so not read as a conversion
    [{ command: 'echo "09:50 CT is 15:50 UTC"', description: '' }, CST_DAY], // not a gate
    [{ command: 'sleep 60', description: 'Wake at 09:50 CT' }, CST_DAY],
  ];
  for (const [g, ts] of fine)
    assert.equal(
      utcGateMismatch(g.command, g.description, ts),
      null,
      `${g.command} / ${g.description}`,
    );
});

// A stash is judged by the directory it ran in. The shared checkout here is invented.
const REPO = 'F:\\invented\\repo';
const stash = (command, cwd = REPO, repo = REPO) =>
  sharedCheckoutStash(command, cwd, repo);
// A stash in the shared checkout is a string (the evidence); one that could not be placed is { text, possible }; anything else is null.
const isHit = (r) => typeof r === 'string';
const isUnplaced = (r) =>
  r !== null &&
  typeof r === 'object' &&
  r.possible === true &&
  typeof r.text === 'string';

test('a git stash in the shared checkout counts', () => {
  for (const cmd of [
    'git stash',
    'git stash push -m wip',
    'git stash pop',
    'git -C src stash',
    'cd src && git stash',
    'git add -- f && git stash -u',
    'git --no-pager stash',
    'git --no-optional-locks -c core.x=y stash',
    'pushd src && git stash',
    'Set-Location src; git stash',
    'set-location -Path src; git stash',
  ]) {
    assert.ok(isHit(stash(cmd)), cmd);
  }
  assert.ok(
    isHit(stash('git stash', `${REPO}\\src`)),
    'a folder inside the checkout',
  );
  assert.ok(
    isHit(stash('git stash', 'f:/INVENTED/repo/')),
    'case, slashes and a trailing slash do not matter',
  );
  assert.equal(
    stash('git stash', 'F:\\invented\\repo-other'),
    null,
    'a sibling folder that merely starts with the same letters',
  );
});

test('a git stash in a worktree or another repository does not count, however the directory is reached', () => {
  assert.equal(
    stash('git stash', `${REPO}\\.worktrees\\wt`),
    null,
    'the session started in a worktree',
  );
  assert.equal(
    stash('cd .worktrees/wt && git stash'),
    null,
    'a repo-root cwd, then cd into a worktree',
  );
  assert.equal(
    stash('cd ".worktrees/wt" && git stash push -u'),
    null,
    'a quoted cd target',
  );
  assert.equal(
    stash('cd /f/invented/repo/.worktrees/wt && git stash'),
    null,
    'a Git Bash absolute path',
  );
  assert.equal(
    stash('git -C .worktrees/wt stash'),
    null,
    'git -C into a worktree',
  );
  assert.equal(
    stash('git --no-pager -C .worktrees/wt stash'),
    null,
    'a global flag in front of -C',
  );
  assert.equal(
    stash('pushd .worktrees/wt && git stash'),
    null,
    'pushd is a cd',
  );
  assert.equal(
    stash('set-location .worktrees/wt; git stash'),
    null,
    'PowerShell does not mind case',
  );
  assert.equal(stash('CD .worktrees/wt && git stash'), null, 'nor does a CD');
  assert.equal(
    stash('Set-Location .worktrees\\wt; git stash'),
    null,
    'Set-Location is a cd, with a backslash path',
  );
  assert.equal(
    stash('Set-Location -LiteralPath .worktrees\\wt; git stash'),
    null,
    'and takes -LiteralPath',
  );
  assert.equal(
    stash('cd /tmp/scratch && git stash'),
    null,
    'another repository',
  );
  assert.equal(
    stash('git stash', 'C:\\elsewhere\\scratch'),
    null,
    'a session in another folder',
  );
});

test('a stash that cannot be placed is neither a hit nor clean: it comes back as possible, with the evidence', () => {
  for (const cmd of [
    'cd "$(mktemp -d)" && git stash',
    'cd $WT && git stash',
    'cd ~/repo && git stash',
    'git -C "$WT" stash',
    'git -C $(pwd)/x stash push',
    '(cd src && git stash)',
    'cd src; (cd ../other && git stash)',
  ]) {
    const r = stash(cmd);
    assert.ok(isUnplaced(r), cmd);
    assert.match(r.text, /git .*stash/);
  }
  const noCwd = stash('git stash', null);
  assert.ok(isUnplaced(noCwd), 'no cwd and no cd: unknown');
  assert.equal(
    stash('cd /tmp/scratch && git stash'),
    null,
    'a directory it can place elsewhere is clean, not unplaced',
  );
  assert.ok(
    isHit(stash('git stash && cd $X && git stash')),
    'a stash placed in the shared checkout wins over one that cannot be placed',
  );
  assert.ok(
    isUnplaced(stash('cd /tmp/scratch && git stash; cd $X && git stash')),
    'a clean one and an unplaced one: the unplaced one is reported',
  );
  assert.ok(
    isHit(stash('cd $X && git stash; cd /f/invented/repo && git stash')),
    'an unplaced stash first does not hide a placed one after it',
  );
  assert.ok(
    isHit(stash('git -C /f/invented/repo stash', null)),
    'an absolute git -C places a stash with no cwd',
  );
  assert.ok(
    isUnplaced(stash('git -C src stash', null)),
    'a relative one with no cwd cannot',
  );
  assert.ok(
    isUnplaced(stash('cd $X && cd /tmp/scratch && cd $Y && git stash')),
    'an absolute cd places it again, a later variable one does not',
  );
  assert.equal(
    stash('cd $X && cd /f/invented/repo/.worktrees/wt && git stash'),
    null,
    'an absolute cd after a variable one places it',
  );
});

test('directory changes are followed in order: each cd before the stash, then git -C', () => {
  assert.ok(
    isHit(stash('cd .worktrees/wt && cd ../.. && git stash')),
    'back out of the worktree',
  );
  assert.ok(
    isHit(stash('cd .worktrees/wt && git -C ../.. stash push')),
    'git -C back to the root',
  );
  assert.equal(stash('cd src && cd ../.worktrees/wt && git stash'), null);
  assert.ok(
    isHit(stash('git -C .worktrees/wt log; git stash')),
    'a git -C on another command does not apply',
  );
  assert.equal(stash('git stash', `${REPO}\\.worktrees\\wt`), null);
  assert.ok(
    isHit(stash('cd /f/invented/repo && git stash', 'C:\\elsewhere')),
    'an absolute cd target replaces the cwd',
  );
});

test('only a stash that changes things counts: not list, show, create, or one in text', () => {
  for (const cmd of [
    'git stash list',
    'git stash show -p',
    'git stash create',
    'git -C src stash list | head -3',
    'echo "git stash"',
    "echo 'run git stash later'",
    ["cat <<'EOF' > n.txt", 'git stash', 'EOF'].join('\n'),
    'git status',
  ]) {
    assert.equal(stash(cmd), null, cmd);
  }
});

test('without a repository to compare with, no stash can be shown to be in it', () => {
  assert.equal(stash('git stash', REPO, null), null);
});

test('a date -u wait is read with the + in any quoting; epoch, arithmetic and variable forms are listed limits', () => {
  const wait = (clock, target = '1450') =>
    `until [ "$(date -u ${clock})" -ge ${target} ]; do sleep 60; done; echo wake`;
  for (const clock of ['+%H%M', "'+%H%M'", '"+%H%M"', "+'%H%M'", '+%H:%M']) {
    assert.ok(
      utcGateMismatch(wait(clock), 'Wake at 09:50 CT', CST_DAY),
      `date -u ${clock}`,
    );
  }
  // Limits, named in the rule's proxy note: these are not read.
  assert.equal(
    utcGateMismatch(
      'until [ "$(date -u +%s)" -ge 1793800000 ]; do sleep 60; done',
      'Wake at 09:50 CT',
      CST_DAY,
    ),
    null,
    'epoch',
  );
  assert.equal(
    utcGateMismatch(
      'sleep $(( (1450 - $(date -u +%H%M)) * 36 ))',
      'Wake at 09:50 CT',
      CST_DAY,
    ),
    null,
    'sleep arithmetic',
  );
  assert.equal(
    utcGateMismatch(
      'while ((  [DateTime]::UtcNow.Hour -lt 14 )) { Start-Sleep 60 }',
      'Wake at 09:50 CT',
      CST_DAY,
    ),
    null,
    'PowerShell',
  );
  assert.equal(
    utcGateMismatch(
      'until [ "$(date -u +%H%M)" -ge $TARGET ]; do sleep 60; done',
      'Wake at 09:50 CT',
      CST_DAY,
    ),
    null,
    'a variable threshold',
  );
});

test('a gate run through a variable that holds python is still a gate', () => {
  for (const cmd of [
    '$PY -m pytest -q tests 2>&1 | tail -2 && echo ok',
    '"$PY" -m pytest -q 2>&1 | tail -2 && echo ok',
    '${PY} -m pytest 2>&1 | tail -1 && git commit -m x',
    'python3 -m pytest -q | tail -1 && echo ok',
  ]) {
    assert.ok(pipeHidesExitCode(cmd), cmd);
  }
  assert.equal(
    pipeHidesExitCode('uv run python -m pytest | tail -1 && echo ok'),
    null,
    'a launcher in front is a listed limit: the command itself must be the interpreter',
  );
  assert.equal(
    pipeHidesExitCode('$PY -m http.server 8000 | tail -1 && echo ok'),
    null,
    'a variable running another module is not a gate',
  );
  assert.equal(
    pipeHidesExitCode('$EDITOR notes.txt | tail -1 && echo ok'),
    null,
  );
});
