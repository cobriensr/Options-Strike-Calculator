/**
 * The scratch repo of the tests of `npm run review -- --github`: one whose
 * working tree may go to GitHub, which each test then changes. Not itself a
 * test file; vitest only collects *.test.mjs.
 */
import { cpSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, vi } from 'vitest';
import { LOCAL_ENV_VARS } from './git-run.mjs';
import {
  git,
  initRepo,
  levelWithOrigin,
  write,
} from './review-gate.fixtures.mjs';
import { makeTempDir } from './scratch-git.fixtures.mjs';

/** The push scan's command in the scratch clone: one that does nothing. */
export const SCAN_COMMAND = 'f() { true; }; f';

/** The setup line scripts/README.md holds for `command`. */
export const setupLine = (command) =>
  `git config --local hook.private-content-push.command '${command}'\n`;

/** The Prettier step of the scratch repo's `review:steps`. */
export const FORMAT_STEP = 'prettier --write . --cache';

/** The scratch repo's package.json `scripts`. */
export const SCRIPTS = {
  'review:steps': `node scripts/review-gate.mjs clear && ${FORMAT_STEP} && exit 9`,
};

/** Set the push scan's `key` in the clone's own config, or unset it. */
export function setScan(repo, key, value) {
  const name = `hook.private-content-push.${key}`;
  if (value === undefined) git(repo, 'config', '--local', '--unset', name);
  else git(repo, 'config', '--local', name, value);
}

/**
 * A repo on the branch `work`, one unpushed commit ahead of origin/main, with
 * an unstaged edit of a tracked file, the workflow, and the push scan set up.
 */
function makeTemplate() {
  const repo = initRepo(makeTempDir('full-gate-github-'));
  write(
    repo,
    'package.json',
    JSON.stringify({ name: 'scratch', scripts: SCRIPTS }),
  );
  write(repo, '.github/workflows/full-gate.yml', 'name: Full Gate\n');
  write(repo, 'scripts/README.md', setupLine(SCAN_COMMAND));
  levelWithOrigin(repo);
  git(repo, 'switch', '-q', '-c', 'work');
  write(repo, 'b.txt', 'committed on the branch\n');
  git(repo, 'commit', '-q', '-a', '-m', 'a message that stays here');
  setScan(repo, 'event', 'pre-push');
  setScan(repo, 'command', SCAN_COMMAND);
  setScan(repo, 'enabled', 'true');
  write(repo, 'a.txt', 'edited, not staged\n');
  return repo;
}

/** The file's own makeTemplate, which each test's repo is a copy of. */
let template = '';

/** A copy of makeTemplate's repo, for one test. */
export function sendableRepo() {
  const repo = path.join(makeTempDir('full-gate-github-'), 'repo');
  cpSync(template, repo, { recursive: true });
  return repo;
}

/** The ids of `repo`'s `rev`, as `git rev-parse` gives it. */
export const idOf = (repo, rev) => git(repo, 'rev-parse', '--verify', rev);

/**
 * Register, once at the top of a file, what its in-process calls need: no git
 * variable of a hook that runs the tests, which would aim git at the real
 * repository, and the working directory put back at the end. A test is skipped
 * on a git with no config hooks (before 2.54), where the push scan can't be set
 * up and nothing may be sent.
 */
export function setupGithubGate() {
  const start = process.cwd();
  let listsHooks = true;
  beforeAll(() => {
    for (const name of LOCAL_ENV_VARS) vi.stubEnv(name, undefined);
    template = makeTemplate();
    try {
      git(template, 'hook', 'list', 'pre-push');
    } catch {
      listsHooks = false;
    }
  });
  beforeEach(({ skip }) => {
    if (!listsHooks) skip('this git has no config hooks (before 2.54)');
  });
  afterAll(() => {
    process.chdir(start);
  });
}
