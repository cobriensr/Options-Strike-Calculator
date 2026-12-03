// @vitest-environment node

/**
 * The Vitest globalSetup's own decision, called directly: when it prints the
 * `deps-sync: warning: ` lines and when it keeps quiet. The check itself is
 * mocked; deps-sync.test.mjs covers its rules, and deps-sync-entry.test.mjs
 * runs this file's `setup` inside a real Vitest run on a fixture folder.
 * Design: docs/superpowers/specs/deps-sync-2026-12-02.md ("Phase 1b").
 *
 * The gate's own Vitest (`npm run review`, event `review`) keeps quiet about a
 * warning because `prereview` printed it. With `npm --ignore-scripts run
 * review` no `prereview` ran, and npm exports `npm_config_ignore_scripts=true`
 * into the chain, so there the warning is printed after all.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkDepsSync } from './deps-sync.mjs';
import setup from './deps-sync-global-setup.mjs';

vi.mock('./deps-sync.mjs', () => ({ checkDepsSync: vi.fn() }));

const CHECKED = Symbol.for('deps-sync.checked');
const PROJECT = { config: { root: '/fixture' } };
const WARN = ['lock differs', '  x: installed 2.0.0'];
const FAIL = ['x: installed 1.0.0, package-lock.json wants 2.0.0'];

let stderrText;
let exit;

beforeEach(() => {
  // `setup` runs once per process: a case starts with the marker clear.
  delete globalThis[CHECKED];
  stderrText = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((text, callback) => {
    stderrText += text;
    callback?.();
    return true;
  });
  exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined);
});

afterEach(() => {
  delete globalThis[CHECKED];
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** `value` undefined removes the variable. */
function setEnv(event, ignoreScripts) {
  vi.stubEnv('npm_lifecycle_event', event);
  vi.stubEnv('npm_config_ignore_scripts', ignoreScripts);
}

const warnLines = (lines) =>
  lines.map((line) => `deps-sync: warning: ${line}\n`).join('');

describe('the globalSetup, called directly', () => {
  it.each([
    ['with no npm event', undefined, undefined],
    ['under `test:run`', 'test:run', undefined],
    [
      'under `review` with --ignore-scripts on, where `prereview` never ran',
      'review',
      'true',
    ],
  ])('prints the warning %s', async (_label, event, ignoreScripts) => {
    vi.mocked(checkDepsSync).mockReturnValue({ level: 'warn', lines: WARN });
    setEnv(event, ignoreScripts);

    await setup(PROJECT);

    expect(stderrText).toBe(warnLines(WARN));
    expect(exit).not.toHaveBeenCalled();
  });

  it.each([
    ['with --ignore-scripts unset', undefined],
    ['with --ignore-scripts off', 'false'],
  ])(
    'is silent about the warning under `review` %s: `prereview` printed it',
    async (_label, ignoreScripts) => {
      vi.mocked(checkDepsSync).mockReturnValue({ level: 'warn', lines: WARN });
      setEnv('review', ignoreScripts);

      await setup(PROJECT);

      expect(stderrText).toBe('');
      expect(exit).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['under `review`', 'review', undefined],
    ['under `review` with --ignore-scripts on', 'review', 'true'],
    ['with no npm event', undefined, undefined],
  ])(
    'prints a failure and exits 1 %s: only the warning is ever skipped',
    async (_label, event, ignoreScripts) => {
      vi.mocked(checkDepsSync).mockReturnValue({ level: 'fail', lines: FAIL });
      setEnv(event, ignoreScripts);

      await setup(PROJECT);

      expect(stderrText).toBe(`deps-sync: ${FAIL[0]}\n`);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    },
  );

  it('prints nothing when the install matches the lock', async () => {
    vi.mocked(checkDepsSync).mockReturnValue({ level: 'ok', lines: [] });
    setEnv(undefined, undefined);

    await setup(PROJECT);

    expect(stderrText).toBe('');
    expect(exit).not.toHaveBeenCalled();
  });

  it('checks the project root it is given, and only once per process', async () => {
    vi.mocked(checkDepsSync).mockClear();
    vi.mocked(checkDepsSync).mockReturnValue({ level: 'warn', lines: WARN });
    setEnv(undefined, undefined);

    await setup(PROJECT);
    await setup(PROJECT);

    expect(checkDepsSync).toHaveBeenCalledExactlyOnceWith('/fixture');
    expect(stderrText).toBe(warnLines(WARN));
  });
});
