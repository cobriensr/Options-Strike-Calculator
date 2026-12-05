// @vitest-environment node
import v8 from '@vitest/coverage-v8';
import { afterEach, describe, expect, it, vi } from 'vitest';
import shardModule, { markUntested } from './vitest-shard-coverage.mjs';

/**
 * The shard coverage provider: v8's module with its untested-file pass marked
 * `all: true`, so istanbul's merge keeps a covered entry whole against an
 * untested one. Spec: docs/superpowers/specs/2026-12-05-ci-test-split-design.md,
 * "The fix: shards mark their untested entries".
 */

afterEach(() => {
  vi.restoreAllMocks();
});

const line = (n) => ({
  start: { line: n, column: 0 },
  end: { line: n, column: 10 },
});

/**
 * An istanbul file coverage record. `all` false is a file a test ran: one
 * statement, on line 3, hit once. `all` true is the untested-file pass's entry
 * for the same file: it also counts line 1 (an `import`, which only the jsdom
 * transform keeps) and misses both.
 */
function fileCoverage(path, all) {
  return {
    path,
    statementMap: all ? { 0: line(1), 1: line(3) } : { 0: line(3) },
    fnMap: {},
    branchMap: {},
    s: all ? { 0: 0, 1: 0 } : { 0: 1 },
    f: {},
    b: {},
    ...(all ? { all: true } : {}),
  };
}

describe('markUntested and the wrapped getProvider', () => {
  it('marks every entry of the map it returns all: true', async () => {
    // The real provider's map, made before the spy below replaces getProvider.
    const map = (await v8.getProvider()).createCoverageMap();
    map.addFileCoverage(fileCoverage('/a.ts', false));
    map.addFileCoverage(fileCoverage('/b.ts', false));
    // Held in its own constant: the wrapper replaces the method on `fake`.
    const inner = vi.fn(async () => map);
    const fake = { getCoverageMapForUncoveredFiles: inner };
    vi.spyOn(v8, 'getProvider').mockResolvedValue(fake);

    const provider = await shardModule.getProvider();
    const result = await provider.getCoverageMapForUncoveredFiles(['/t.ts']);

    expect(provider).toBe(fake);
    expect(result).toBe(map);
    expect(map.fileCoverageFor('/a.ts').data.all).toBe(true);
    expect(map.fileCoverageFor('/b.ts').data.all).toBe(true);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledWith(['/t.ts']);
    expect(inner.mock.contexts[0]).toBe(fake);
  });

  it('rejects when the v8 provider lacks the method', async () => {
    vi.spyOn(v8, 'getProvider').mockResolvedValue({});
    await expect(shardModule.getProvider()).rejects.toThrow(
      /getCoverageMapForUncoveredFiles/,
    );
  });

  it('the installed v8 provider still has the method', async () => {
    expect(
      typeof (await v8.getProvider()).getCoverageMapForUncoveredFiles,
    ).toBe('function');
    const wrapped = await shardModule.getProvider();
    expect(typeof wrapped.getCoverageMapForUncoveredFiles).toBe('function');
    // The wrap sits on the instance, over the prototype's method.
    expect(wrapped.getCoverageMapForUncoveredFiles).not.toBe(
      Object.getPrototypeOf(wrapped).getCoverageMapForUncoveredFiles,
    );
  });

  it.each([
    ['a covered entry, then an untested one', [false, true]],
    ['an untested entry, then a covered one', [true, false]],
  ])('istanbul keeps a covered entry whole: %s', async (_name, order) => {
    const map = (await v8.getProvider()).createCoverageMap();
    for (const all of order) map.addFileCoverage(fileCoverage('/a.ts', all));
    const merged = map.fileCoverageFor('/a.ts');
    expect(merged.s).toEqual({ 0: 1 });
    expect(merged.getLineCoverage()).toEqual({ 3: 1 });
  });

  it('markUntested on an empty map returns it and throws nothing', async () => {
    const map = (await v8.getProvider()).createCoverageMap();
    expect(markUntested(map)).toBe(map);
    expect(map.files()).toEqual([]);
  });

  it.each(['startCoverage', 'takeCoverage', 'stopCoverage'])(
    "passes v8's %s through",
    (name) => {
      // Vitest's workers call these through optional chaining, so a module
      // without them records no coverage and fails no step.
      expect(typeof shardModule[name]).toBe('function');
      expect(shardModule[name]).toBe(v8[name]);
    },
  );
});
