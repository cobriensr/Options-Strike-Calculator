// @vitest-environment node
import { describe, it, expect } from 'vitest';

/**
 * Pins the `execArgv: ['--no-wasm-code-gc']` line in vitest.scripts.config.ts,
 * the config of the scripts/_lib/ tests (CI's "Scripts Tests (Vitest)" job).
 *
 * Node 24's V8 can free one WebAssembly wrapper twice when wasm code GC
 * overlaps with tier-up (nodejs/node#66366, open), and a worker that boots
 * PGlite instances then dies in V8 ("Check failed: jit_page.has_value()") and
 * Vitest reports "Worker exited unexpectedly". About 40 files here import
 * PGlite. That job crashed this way in run 50157659480 (job 154671977083,
 * 2026-12-17) and run 50387553867 (job 155456717862, 2026-12-18), and both
 * turned the Deploy Gate red.
 *
 * The config stands alone and does not import vite.config.ts, so it does not
 * get the flag from there: its own `test.execArgv` is the only way a worker
 * receives it. The full explanation, the numbers and when to remove the flag
 * are in vite.config.ts, beside the app config's line, and the same guard for
 * the app's workers is api/__tests__/vitest-wasm-code-gc.test.ts. Remove this
 * file with them.
 */

describe('scripts Vitest worker flags', () => {
  it('starts every worker with --no-wasm-code-gc (the Node 24 wasm code GC crash)', () => {
    expect(process.execArgv).toContain('--no-wasm-code-gc');
  });
});
