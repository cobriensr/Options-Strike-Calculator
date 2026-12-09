/**
 * A promise settled from outside, for tests that need to resolve or reject a
 * request at a chosen moment. A superseded-fetch test starts two requests
 * with it and settles the newer one first, then the stale one, so the test
 * fails when the matching guard is missing. `fetchMock` itself ignores the
 * abort signal, so a deferred is the only way to hold a request open.
 */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
