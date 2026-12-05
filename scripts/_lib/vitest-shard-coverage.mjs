/**
 * The coverage provider of CI's test shards: v8's own module with one method
 * wrapped. Only the shard jobs load it, through `vitest.shard.config.ts`; the
 * merge job and the local gate keep the stock `v8` provider.
 *
 * Why it exists. Each shard adds the files it never loaded through the
 * provider's untested-file pass, which transforms them for the root project's
 * environment (jsdom). That transform keeps each `import` as a statement, and
 * the node (SSR) transform, which ran the same file in another shard, has none
 * there. istanbul's merge adds the two entries by location, so every runtime
 * import of a node-tested file would turn into a missed line. An entry with
 * `all: true` never displaces a covered one (istanbul-lib-coverage
 * `file-coverage.js:296-300`), so marking the untested pass's entries makes a
 * file count as untested only when no shard loaded it, as in an unsharded run.
 *
 * Spec: docs/superpowers/specs/2026-12-05-ci-test-split-design.md, "The fix:
 * shards mark their untested entries".
 */
import v8 from '@vitest/coverage-v8';

/** Sets `all = true` on every entry of an istanbul `CoverageMap`. */
export function markUntested(map) {
  for (const file of map.files()) map.fileCoverageFor(file).data.all = true;
  return map;
}

// The spread keeps v8's startCoverage, takeCoverage and stopCoverage: Vitest's
// workers load this same module and call them through optional chaining, so a
// module without them records no coverage and fails no step.
export default {
  ...v8,
  async getProvider() {
    // Read here, not at import, so a stand-in for v8.getProvider takes effect.
    const provider = await v8.getProvider();
    const uncovered = provider.getCoverageMapForUncoveredFiles;
    if (typeof uncovered !== 'function') {
      throw new Error(
        'vitest-shard-coverage: @vitest/coverage-v8 has no getCoverageMapForUncoveredFiles; ' +
          'without the wrap, merged shard coverage counts import lines as missed (see the CI test split spec)',
      );
    }
    provider.getCoverageMapForUncoveredFiles = async (...args) =>
      markUntested(await uncovered.apply(provider, args));
    return provider;
  },
};
