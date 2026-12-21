// @vitest-environment node

/**
 * Pins the `execArgv: ['--no-wasm-code-gc']` line in vite.config.ts.
 *
 * Node 24's V8 (13.6) can free one WebAssembly wrapper twice when wasm code
 * GC overlaps with tier-up. A test worker that boots many PGlite instances
 * then dies in `v8::internal::ThreadIsolation::UnregisterWasmAllocation`
 * ("Check failed: jit_page_->allocations_.erase(addr) == 1"), and Vitest
 * reports "Worker exited unexpectedly". CI's App Tests shard 1 crashed this
 * way in runs 50379589400, 50875021146 and 50899311749 (the last two never
 * reported api/__tests__/futures-bars-pglite.test.ts, which then booted one
 * PGlite per test), and a red shard holds the Deploy Gate. Upstream:
 * https://github.com/nodejs/node/issues/66366 (open; the V8 fix is
 * 9b8ca54d5a, with no Node 24 backport).
 *
 * The flag only reaches a worker through `test.execArgv`, which Vitest passes
 * to each forked worker. Nothing else would notice that line going missing:
 * the crash is a rare race, and the suites pass without the flag until the
 * day a shard dies. So this asserts what the worker was started with.
 */

describe('Vitest worker flags', () => {
  it('starts every worker with --no-wasm-code-gc (the Node 24 wasm code GC crash)', () => {
    expect(process.execArgv).toContain('--no-wasm-code-gc');
  });
});
