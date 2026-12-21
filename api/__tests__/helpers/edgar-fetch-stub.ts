/**
 * Test helper: a global `fetch` stub for the EDGAR client tests
 * (`stocks-edgar-client.test.ts`, `stocks-edgar-leases.test.ts`).
 *
 * The stub answers by request path from bodies a test queues with `reply`; a
 * path nobody queued is a 404, like EDGAR's own answer for a tag a CIK never
 * reported. A test file calls `installFetchStub()` in its `beforeEach` (which
 * also clears the queued bodies) and `vi.unstubAllGlobals()` in its
 * `afterEach`. File-specific fixtures (what a submissions or a
 * `companyconcept` body looks like) stay in the test files.
 */

import { vi } from 'vitest';

export const fetchMock = vi.fn();

const replies = new Map<string, { status: number; text: string }>();

/** What EDGAR answers for `path`. A body that is a string goes out as it is. */
export function reply(path: string, body: unknown, status = 200): void {
  replies.set(path, {
    status,
    text: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/** The paths of every request made so far, in order. */
export function requestedPaths(): string[] {
  return fetchMock.mock.calls.map((call) => new URL(String(call[0])).pathname);
}

/** The error `promise` rejects with; fails the test when it resolves. */
export async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to fail');
}

/** Clear the queued bodies and the call history, and make `fetchMock` the global `fetch`. */
export function installFetchStub(): void {
  replies.clear();
  fetchMock.mockReset();
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    // Like the real fetch: a request whose signal is already aborted fails.
    if (init?.signal?.aborted) {
      return Promise.reject(new DOMException('aborted', 'AbortError'));
    }
    const found = replies.get(new URL(String(input)).pathname);
    return Promise.resolve(
      found
        ? new Response(found.text, { status: found.status })
        : new Response('not found', { status: 404 }),
    );
  });
  vi.stubGlobal('fetch', fetchMock);
}
