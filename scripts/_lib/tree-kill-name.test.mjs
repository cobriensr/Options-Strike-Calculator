// @vitest-environment node

/**
 * The tree-kill name check. It reads every file under scripts/ and imports none
 * of them, so no graph finds it: RULES (gate-plan.mjs) names it for the script,
 * fixture and waivers files. It has a file of its own so that a change to one of
 * those runs it without the gate runner's real-chain tests.
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('the scripts folder', () => {
  it('has no file that names the Windows tree-kill tool, which walks the tree by parent pid alone', () => {
    // Built from pieces so this file does not name it either.
    const tool = ['task', 'kill'].join('');
    const scripts = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
    );

    const naming = readdirSync(scripts, {
      recursive: true,
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .filter((file) =>
        readFileSync(file).toString('latin1').toLowerCase().includes(tool),
      )
      .map((file) => path.relative(scripts, file));

    expect(naming).toEqual([]);
  });
});
