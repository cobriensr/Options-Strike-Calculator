import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import type { ReactNode } from 'react';

// Stub SectionBox so its `defaultCollapsed` doesn't hide our content
// from the tests. We're testing the panel's data flow + buttons, not
// the collapse animation — that's covered in SectionBox's own tests.
vi.mock('../../components/ui/SectionBox', () => ({
  SectionBox: ({ children }: { children: ReactNode }) => (
    <section>{children}</section>
  ),
}));

// The Sentry report for a malformed list response goes through this helper.
vi.mock('../../lib/sentry-helpers', () => ({ captureUnlessAuth: vi.fn() }));

import LessonLibrary from '../../components/PeriscopeChat/LessonLibrary';
import type { PeriscopeLessonRow } from '../../components/PeriscopeChat/types';
import { captureUnlessAuth } from '../../lib/sentry-helpers';

// ============================================================
// Helpers
// ============================================================

function lesson(
  overrides: Partial<PeriscopeLessonRow> = {},
): PeriscopeLessonRow {
  return {
    id: 1,
    lesson_text: 'Sample lesson',
    source_ids: [42],
    status: 'proposed',
    citation_count: 1,
    created_at: '2026-05-01T00:00:00.000Z',
    promoted_at: null,
    archived_at: null,
    ...overrides,
  };
}

function setListResponse(lessons: PeriscopeLessonRow[]) {
  globalThis.fetch = vi.fn(async (url: RequestInfo) => {
    const u = typeof url === 'string' ? url : (url as Request).url;
    if (u.includes('/api/periscope-lessons-list')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ lessons }),
      } as unknown as Response;
    }
    if (u.includes('/api/periscope-lessons-update')) {
      // Return a row matching the request — the fetch mock below
      // overrides this for tests that care about the response body.
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, lesson: lessons[0] }),
      } as unknown as Response;
    }
    throw new Error(`Unmatched route: ${u}`);
  }) as unknown as typeof globalThis.fetch;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.clearAllMocks();
});

// ============================================================
// Tests
// ============================================================

describe('<LessonLibrary />', () => {
  it('renders proposed-tab rows on mount and shows action buttons', async () => {
    setListResponse([
      lesson({
        id: 11,
        lesson_text: 'Pin days favor butterflies inside the cone.',
        status: 'proposed',
        citation_count: 4,
        source_ids: [101, 102, 103, 104],
      }),
    ]);

    render(<LessonLibrary />);

    await waitFor(() => {
      expect(
        screen.getByText('Pin days favor butterflies inside the cone.'),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByRole('button', { name: /^Promote$/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /^Archive$/ }),
    ).toBeInTheDocument();
    // proposed status badge text
    expect(screen.getByText('proposed')).toBeInTheDocument();
    // citation + sources metadata
    expect(screen.getByText(/cited 4x/)).toBeInTheDocument();
    expect(screen.getByText(/4 sources/)).toBeInTheDocument();
  });

  it('switches to the active tab and only shows active rows', async () => {
    setListResponse([
      lesson({ id: 1, status: 'proposed', lesson_text: 'p1' }),
      lesson({
        id: 2,
        status: 'active',
        lesson_text: 'a1',
        promoted_at: '2026-05-02T00:00:00Z',
      }),
      lesson({
        id: 3,
        status: 'archived',
        lesson_text: 'x1',
        archived_at: '2026-04-01T00:00:00Z',
      }),
    ]);
    const user = userEvent.setup();

    render(<LessonLibrary />);

    await waitFor(() => {
      expect(screen.getByText('p1')).toBeInTheDocument();
    });
    // Initially on proposed tab — only p1 is visible.
    expect(screen.queryByText('a1')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^Active \(1\)/ }));

    await waitFor(() => {
      expect(screen.getByText('a1')).toBeInTheDocument();
    });
    expect(screen.queryByText('p1')).not.toBeInTheDocument();
    expect(screen.queryByText('x1')).not.toBeInTheDocument();
    // Active row gets only the Archive action, not Promote.
    expect(
      screen.getByRole('button', { name: /^Archive$/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /^Promote$/ }),
    ).not.toBeInTheDocument();
  });

  it('shows the per-tab empty state copy when filter has no rows', async () => {
    setListResponse([lesson({ id: 1, status: 'proposed', lesson_text: 'p1' })]);
    const user = userEvent.setup();

    render(<LessonLibrary />);

    await waitFor(() => {
      expect(screen.getByText('p1')).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /^Active \(0\)/ }));
    await waitFor(() => {
      expect(
        screen.getByText(/No active lessons being injected/i),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /^Archived \(0\)/ }));
    await waitFor(() => {
      expect(screen.getByText(/Nothing archived yet/i)).toBeInTheDocument();
    });
  });

  it('fires the correct POST body when Promote is clicked', async () => {
    const fetchMock = vi.fn(async (url: RequestInfo, init?: RequestInit) => {
      const u = typeof url === 'string' ? url : (url as Request).url;
      if (u.includes('/api/periscope-lessons-list')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            lessons: [lesson({ id: 17, status: 'proposed' })],
          }),
        } as unknown as Response;
      }
      if (u.includes('/api/periscope-lessons-update')) {
        // Verify the body the component sent.
        const parsed = JSON.parse((init?.body as string) ?? '{}');
        expect(parsed).toEqual({ id: 17, action: 'promote' });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            lesson: lesson({ id: 17, status: 'active' }),
          }),
        } as unknown as Response;
      }
      throw new Error(`Unmatched route: ${u}`);
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    const user = userEvent.setup();

    render(<LessonLibrary />);

    const promoteBtn = await screen.findByRole('button', { name: /^Promote$/ });
    await user.click(promoteBtn);

    await waitFor(() => {
      // The list endpoint is hit once on mount + once after the action's
      // refresh tick, plus the update POST in between. So at least 3
      // fetch calls total.
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });
});

// ============================================================
// LessonLibrary: labels, fetch failures, actions and races
// ============================================================

type Status = PeriscopeLessonRow['status'];

const LIST_URL = '/api/periscope-lessons-list';
const UPDATE_URL = '/api/periscope-lessons-update';
const CHANGED_MESSAGE =
  'This lesson changed while you were working on it. Reload the list and try again.';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** ISO timestamp `ms` before now. */
function agoIso(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

/** A response whose body is not JSON, so `json()` rejects. */
function unparsableResponse(status: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.reject(new SyntaxError('Unexpected token <')),
  } as unknown as Response;
}

function listOf(lessons: PeriscopeLessonRow[]): Response {
  return jsonResponse({ lessons });
}

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' });
}

interface HeldRequest {
  url: string;
  init: RequestInit | undefined;
  resolve: (res: Response) => void;
  reject: (reason: unknown) => void;
}

/**
 * A fetch whose requests wait until the test settles each one by hand, in
 * the order they were made. `abort-aware` rejects a held request with an
 * AbortError when its signal aborts, as a real fetch does. `abort-ignoring`
 * never does, so a response can arrive for a request the component has
 * already superseded.
 */
function holdFetch(mode: 'abort-aware' | 'abort-ignoring'): HeldRequest[] {
  const held: HeldRequest[] = [];
  globalThis.fetch = vi.fn(
    (url: RequestInfo, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        held.push({ url: String(url), init, resolve, reject });
        if (mode === 'abort-aware') {
          init?.signal?.addEventListener('abort', () => reject(abortError()));
        }
      }),
  ) as unknown as typeof globalThis.fetch;
  return held;
}

function requestAt(held: HeldRequest[], index: number): HeldRequest {
  const request = held[index];
  if (!request) {
    throw new Error(
      `fetch call #${index} was never made (${held.length} so far)`,
    );
  }
  return request;
}

async function respond(
  held: HeldRequest[],
  index: number,
  res: Response,
): Promise<void> {
  await act(async () => {
    requestAt(held, index).resolve(res);
  });
}

async function rejectWith(
  held: HeldRequest[],
  index: number,
  reason: unknown,
): Promise<void> {
  await act(async () => {
    requestAt(held, index).reject(reason);
  });
}

function postedBody(held: HeldRequest[], index: number): unknown {
  return JSON.parse(String(requestAt(held, index).init?.body));
}

/** Let every pending promise callback run, inside act. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Mount the panel on a held fetch and answer its first list request. */
async function mountWith(
  lessons: PeriscopeLessonRow[],
  mode: 'abort-aware' | 'abort-ignoring' = 'abort-aware',
): Promise<{ held: HeldRequest[]; user: UserEvent }> {
  const held = holdFetch(mode);
  const user = userEvent.setup();
  render(<LessonLibrary />);
  await respond(held, 0, listOf(lessons));
  return { held, user };
}

/** Mount the panel on a held fetch without answering the list request. */
function mountPending(mode: 'abort-aware' | 'abort-ignoring' = 'abort-aware') {
  const held = holdFetch(mode);
  const user = userEvent.setup();
  render(<LessonLibrary />);
  return { held, user };
}

/** The three filter tabs' text, e.g. `['Proposed (1)', 'Active (0)', ...]`. */
function tabLabels(): string[] {
  return ['Proposed', 'Active', 'Archived'].map(
    (name) =>
      screen.getByRole('button', { name: new RegExp(`^${name} \\(`) })
        .textContent ?? '',
  );
}

async function openTab(user: UserEvent, name: string): Promise<void> {
  await user.click(
    screen.getByRole('button', { name: new RegExp(`^${name} \\(`) }),
  );
}

function rowOf(text: string): HTMLElement {
  const row = screen.getByText(text).closest('li');
  if (!row) throw new Error(`no row holds the text "${text}"`);
  return row;
}

function rowButton(text: string, name: string): HTMLElement {
  return within(rowOf(text)).getByRole('button', { name });
}

const NO_PROPOSED_COPY = /No candidate lessons yet/;

describe('<LessonLibrary /> lifecycle labels', () => {
  interface LabelCase {
    name: string;
    status: Status;
    tab: 'Active' | 'Archived' | null;
    createdAgoMs: number;
    promotedAgoMs: number | null;
    archivedAgoMs: number | null;
    label: string;
    button: string;
  }
  const CASES: LabelCase[] = [
    {
      name: 'a proposed row by when it was created',
      status: 'proposed',
      tab: null,
      createdAgoMs: 10_000,
      promotedAgoMs: null,
      archivedAgoMs: null,
      label: 'proposed just now',
      button: 'Promote',
    },
    {
      name: 'an active row by when it was promoted, not created',
      status: 'active',
      tab: 'Active',
      createdAgoMs: 2.5 * DAY,
      promotedAgoMs: 5.5 * MIN,
      archivedAgoMs: null,
      label: 'promoted 5m ago',
      button: 'Archive',
    },
    {
      name: 'an active row with no promotion time by when it was created',
      status: 'active',
      tab: 'Active',
      createdAgoMs: 2.5 * DAY,
      promotedAgoMs: null,
      archivedAgoMs: null,
      label: 'proposed 2d ago',
      button: 'Archive',
    },
    {
      name: 'an archived row by when it was archived, not created',
      status: 'archived',
      tab: 'Archived',
      createdAgoMs: 2.5 * DAY,
      promotedAgoMs: null,
      archivedAgoMs: 3.5 * HOUR,
      label: 'archived 3h ago',
      button: 'Unarchive',
    },
    {
      name: 'an archived row with no archive time by when it was created',
      status: 'archived',
      tab: 'Archived',
      createdAgoMs: 2.5 * DAY,
      promotedAgoMs: null,
      archivedAgoMs: null,
      label: 'proposed 2d ago',
      button: 'Unarchive',
    },
  ];

  it.each(CASES)(
    'labels $name',
    async ({
      status,
      tab,
      createdAgoMs,
      promotedAgoMs,
      archivedAgoMs,
      label,
      button,
    }) => {
      setListResponse([
        lesson({
          id: 5,
          status,
          lesson_text: 'Row under test',
          created_at: agoIso(createdAgoMs),
          promoted_at: promotedAgoMs == null ? null : agoIso(promotedAgoMs),
          archived_at: archivedAgoMs == null ? null : agoIso(archivedAgoMs),
        }),
      ]);
      const user = userEvent.setup();

      render(<LessonLibrary />);

      // The row lands on its own status's tab, which is not the open one.
      await screen.findByRole('button', {
        name: new RegExp(`^${tab ?? 'Proposed'} \\(1\\)`),
      });
      if (tab) await openTab(user, tab);
      const row = within(rowOf('Row under test'));
      expect(row.getByText(label)).toBeInTheDocument();
      // The status badge and the one action the status allows.
      expect(row.getByText(status)).toBeInTheDocument();
      expect(row.getByRole('button', { name: button })).toBeEnabled();
    },
  );
});

describe('<LessonLibrary /> loading the list', () => {
  it('shows Loading… until the first list answers, then the rows', async () => {
    const { held } = mountPending();

    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByText(NO_PROPOSED_COPY)).not.toBeInTheDocument();

    await respond(held, 0, listOf([lesson({ lesson_text: 'Lesson A' })]));

    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
    expect(screen.getByText('Lesson A')).toBeInTheDocument();
    expect(requestAt(held, 0).url).toBe(LIST_URL);
  });

  it.each([
    {
      name: 'an error body',
      response: () => jsonResponse({ error: 'db down' }, 500),
      message: 'db down',
    },
    {
      name: 'a body that is not JSON',
      response: () => unparsableResponse(502),
      message: 'HTTP 502',
    },
  ])(
    'shows the failure of a non-OK list response with $name, and no empty state under it',
    async ({ response, message }) => {
      const { held } = mountPending();

      await respond(held, 0, response());

      expect(screen.getByRole('alert').textContent).toBe(message);
      expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
      // The load failed: the table is not known to be empty.
      expect(screen.queryByText(NO_PROPOSED_COPY)).not.toBeInTheDocument();
      expect(tabLabels()).toEqual([
        'Proposed (0)',
        'Active (0)',
        'Archived (0)',
      ]);
    },
  );

  it.each([
    {
      name: 'an Error',
      reason: new Error('Failed to fetch'),
      message: 'Failed to fetch',
    },
    {
      name: 'a value that is not an Error',
      reason: 'boom',
      message: 'Failed to load lessons',
    },
  ])(
    'shows an alert when the list request rejects with $name, with no empty state under it',
    async ({ reason, message }) => {
      const { held } = mountPending();

      await rejectWith(held, 0, reason);

      expect(screen.getByRole('alert').textContent).toBe(message);
      expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
      expect(screen.queryByText(NO_PROPOSED_COPY)).not.toBeInTheDocument();
    },
  );

  it('shows an alert, and no empty state, when an OK list response is not JSON', async () => {
    const { held } = mountPending();

    await respond(held, 0, unparsableResponse(200));

    expect(screen.getByRole('alert').textContent).toBe('Unexpected token <');
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
    expect(screen.queryByText(NO_PROPOSED_COPY)).not.toBeInTheDocument();
  });

  it.each([
    { name: 'no lessons key', body: {}, firstIssue: /^lessons:/, count: 1 },
    {
      name: 'a lessons value that is not an array',
      body: { lessons: 'nope' },
      firstIssue: /^lessons:/,
      count: 1,
    },
    {
      name: 'a row missing its fields',
      body: { lessons: [{ id: 1 }] },
      firstIssue: /^lessons\.0\./,
      count: 7,
    },
    {
      // The row renders `source_ids.length`, so null would throw.
      name: 'a row whose source_ids is null',
      body: { lessons: [{ ...lesson(), source_ids: null }] },
      firstIssue: /^lessons\.0\.source_ids:/,
      count: 1,
    },
    {
      name: 'a row with an unknown status',
      body: { lessons: [{ ...lesson(), status: 'weird' }] },
      firstIssue: /^lessons\.0\.status:/,
      count: 1,
    },
    {
      name: 'a null body',
      body: null,
      firstIssue: /^\(root\):/,
      count: 1,
    },
  ])(
    'rejects an OK list response with $name: alert, no empty state, one report',
    async ({ body, firstIssue, count }) => {
      const { held } = mountPending();

      await respond(held, 0, jsonResponse(body));

      expect(screen.getByRole('alert').textContent).toBe(
        'invalid response shape',
      );
      expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
      expect(screen.queryByText(NO_PROPOSED_COPY)).not.toBeInTheDocument();
      expect(tabLabels()).toEqual([
        'Proposed (0)',
        'Active (0)',
        'Archived (0)',
      ]);
      expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
      const [error, options] = vi.mocked(captureUnlessAuth).mock.calls[0]!;
      expect((error as Error).message).toBe(
        'periscope-lessons-list response failed schema validation',
      );
      const reported = (
        options as {
          contexts: {
            periscopeLessons: { issues: string[]; issueCount: number };
          };
        }
      ).contexts.periscopeLessons;
      expect(reported.issueCount).toBe(count);
      expect(reported.issues).toHaveLength(count);
      expect(reported.issues[0]).toMatch(firstIssue);
    },
  );

  it('keeps the rows already shown when a refetch comes back malformed', async () => {
    const { held, user } = await mountWith([
      lesson({ id: 1, lesson_text: 'Lesson A' }),
    ]);
    await user.click(rowButton('Lesson A', 'Promote'));
    await respond(held, 1, jsonResponse({ ok: true }));

    await respond(held, 2, jsonResponse({}));

    expect(screen.getByRole('alert').textContent).toBe(
      'invalid response shape',
    );
    // The malformed body reached no state: A stays where the click put it.
    expect(tabLabels()).toEqual(['Proposed (0)', 'Active (1)', 'Archived (0)']);
    await openTab(user, 'Active');
    expect(screen.getByText('Lesson A')).toBeInTheDocument();
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
  });

  it('ignores the failure of a superseded list request that lands after the newer one succeeded', async () => {
    const { held, user } = await mountWith(
      [
        lesson({ id: 1, lesson_text: 'Lesson A' }),
        lesson({ id: 2, lesson_text: 'Lesson B' }),
      ],
      'abort-ignoring',
    );
    await user.click(rowButton('Lesson A', 'Promote'));
    await respond(held, 1, jsonResponse({ ok: true }));
    await user.click(rowButton('Lesson B', 'Archive'));
    await respond(held, 3, jsonResponse({ ok: true }));
    // Refetch #2 (call 4) succeeds; refetch #1 (call 2), superseded, then
    // answers with a non-OK body.
    await respond(
      held,
      4,
      listOf([
        lesson({ id: 1, status: 'active', lesson_text: 'Lesson A' }),
        lesson({ id: 2, status: 'archived', lesson_text: 'Lesson B' }),
      ]),
    );

    await respond(held, 2, jsonResponse({ error: 'late failure' }, 500));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(tabLabels()).toEqual(['Proposed (0)', 'Active (1)', 'Archived (1)']);
  });

  it('ignores a malformed list response to a superseded request, without a report', async () => {
    const { held, user } = await mountWith(
      [
        lesson({ id: 1, lesson_text: 'Lesson A' }),
        lesson({ id: 2, lesson_text: 'Lesson B' }),
      ],
      'abort-ignoring',
    );
    await user.click(rowButton('Lesson A', 'Promote'));
    await respond(held, 1, jsonResponse({ ok: true }));
    await user.click(rowButton('Lesson B', 'Archive'));
    await respond(held, 3, jsonResponse({ ok: true }));
    await respond(
      held,
      4,
      listOf([
        lesson({ id: 1, status: 'active', lesson_text: 'Lesson A' }),
        lesson({ id: 2, status: 'archived', lesson_text: 'Lesson B' }),
      ]),
    );

    await respond(held, 2, jsonResponse({}));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(tabLabels()).toEqual(['Proposed (0)', 'Active (1)', 'Archived (1)']);
    expect(captureUnlessAuth).not.toHaveBeenCalled();
  });

  it('shows no alert when the list request rejects with an AbortError', async () => {
    const { held } = mountPending();

    await rejectWith(held, 0, abortError());

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // Nothing was superseded, so the load is over and the empty state is true.
    expect(screen.getByText(NO_PROPOSED_COPY)).toBeInTheDocument();
  });

  it('drops an OK list response that lands after its request was superseded', async () => {
    const { held, user } = await mountWith(
      [
        lesson({ id: 1, lesson_text: 'Lesson A' }),
        lesson({ id: 2, lesson_text: 'Lesson B' }),
      ],
      'abort-ignoring',
    );
    await user.click(rowButton('Lesson A', 'Promote'));
    await respond(held, 1, jsonResponse({ ok: true }));
    // Refetch #1 is now held (call 2). A second success supersedes it.
    expect(requestAt(held, 2).url).toBe(`${LIST_URL}?_=1`);
    await user.click(rowButton('Lesson B', 'Archive'));
    await respond(held, 3, jsonResponse({ ok: true }));
    expect(requestAt(held, 4).url).toBe(`${LIST_URL}?_=2`);

    // The newer refetch answers first, then the superseded one.
    await respond(
      held,
      4,
      listOf([
        lesson({ id: 1, status: 'active', lesson_text: 'Fresh A' }),
        lesson({ id: 2, status: 'archived', lesson_text: 'Fresh B' }),
      ]),
    );
    await respond(
      held,
      2,
      listOf([
        lesson({ id: 1, lesson_text: 'Stale A' }),
        lesson({ id: 2, lesson_text: 'Stale B' }),
      ]),
    );

    expect(tabLabels()).toEqual(['Proposed (0)', 'Active (1)', 'Archived (1)']);
    await openTab(user, 'Active');
    expect(screen.getByText('Fresh A')).toBeInTheDocument();
    expect(screen.queryByText(/Stale/)).not.toBeInTheDocument();
  });

  it('keeps the empty state hidden while a superseded refetch aborts and a newer one loads', async () => {
    const { held, user } = await mountWith(
      [
        lesson({ id: 1, lesson_text: 'Lesson A' }),
        lesson({ id: 2, lesson_text: 'Lesson B' }),
      ],
      'abort-aware',
    );
    await user.click(rowButton('Lesson A', 'Promote'));
    await respond(held, 1, jsonResponse({ ok: true }));
    await user.click(rowButton('Lesson B', 'Archive'));
    // This success supersedes refetch #1 (call 2), which rejects with an
    // AbortError; refetch #2 (call 4) is still pending.
    await respond(held, 3, jsonResponse({ ok: true }));
    await settle();

    expect(tabLabels()).toEqual(['Proposed (0)', 'Active (1)', 'Archived (1)']);
    // The aborted request's cleanup must not end the newer request's load.
    expect(screen.queryByText(NO_PROPOSED_COPY)).not.toBeInTheDocument();
    // An abort is not a failure.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await respond(
      held,
      4,
      listOf([
        lesson({ id: 1, status: 'active', lesson_text: 'Lesson A' }),
        lesson({ id: 2, status: 'archived', lesson_text: 'Lesson B' }),
      ]),
    );

    expect(screen.getByText(NO_PROPOSED_COPY)).toBeInTheDocument();
  });
});

describe('<LessonLibrary /> actions', () => {
  it('moves an archived proposal to the Archived tab at once and keeps it there after the refetch', async () => {
    const { held, user } = await mountWith([
      lesson({ id: 7, lesson_text: 'Lesson A' }),
    ]);

    await user.click(rowButton('Lesson A', 'Archive'));

    // The POST is still in flight, and the row has already moved.
    expect(requestAt(held, 1).url).toBe(UPDATE_URL);
    expect(requestAt(held, 1).init?.method).toBe('POST');
    expect(postedBody(held, 1)).toEqual({ id: 7, action: 'archive' });
    expect(tabLabels()).toEqual(['Proposed (0)', 'Active (0)', 'Archived (1)']);

    await respond(held, 1, jsonResponse({ ok: true }));
    expect(requestAt(held, 2).url).toBe(`${LIST_URL}?_=1`);
    await respond(
      held,
      2,
      listOf([
        lesson({
          id: 7,
          lesson_text: 'Lesson A',
          status: 'archived',
          archived_at: agoIso(MIN),
        }),
      ]),
    );

    expect(tabLabels()).toEqual(['Proposed (0)', 'Active (0)', 'Archived (1)']);
    await openTab(user, 'Archived');
    expect(
      within(rowOf('Lesson A')).getByText('archived 1m ago'),
    ).toBeInTheDocument();
    expect(rowButton('Lesson A', 'Unarchive')).toBeEnabled();
  });

  it('archives an active lesson', async () => {
    const { held, user } = await mountWith([
      lesson({
        id: 8,
        status: 'active',
        lesson_text: 'Lesson A',
        promoted_at: agoIso(HOUR),
      }),
    ]);
    await openTab(user, 'Active');

    await user.click(rowButton('Lesson A', 'Archive'));

    expect(postedBody(held, 1)).toEqual({ id: 8, action: 'archive' });
    expect(tabLabels()).toEqual(['Proposed (0)', 'Active (0)', 'Archived (1)']);
  });

  it('moves an unarchived lesson back to Proposed at once', async () => {
    const { held, user } = await mountWith([
      lesson({
        id: 9,
        status: 'archived',
        lesson_text: 'Lesson A',
        archived_at: agoIso(HOUR),
      }),
    ]);
    await openTab(user, 'Archived');

    await user.click(rowButton('Lesson A', 'Unarchive'));

    expect(postedBody(held, 1)).toEqual({ id: 9, action: 'unarchive' });
    expect(tabLabels()).toEqual(['Proposed (1)', 'Active (0)', 'Archived (0)']);
    // On its new tab the row is still in flight, so its buttons are off.
    await openTab(user, 'Proposed');
    expect(rowButton('Lesson A', 'Promote')).toBeDisabled();
    expect(rowButton('Lesson A', 'Archive')).toBeDisabled();
  });

  it('leaves the other rows alone while one row is acted on', async () => {
    const { held, user } = await mountWith([
      lesson({ id: 1, lesson_text: 'Lesson A' }),
      lesson({ id: 2, lesson_text: 'Lesson B' }),
    ]);

    await user.click(rowButton('Lesson A', 'Promote'));

    expect(postedBody(held, 1)).toEqual({ id: 1, action: 'promote' });
    expect(screen.queryByText('Lesson A')).not.toBeInTheDocument();
    expect(rowButton('Lesson B', 'Promote')).toBeEnabled();
    expect(rowButton('Lesson B', 'Archive')).toBeEnabled();
    expect(tabLabels()).toEqual(['Proposed (1)', 'Active (1)', 'Archived (0)']);
  });
});

describe('<LessonLibrary /> failed actions', () => {
  const FAILURES: Array<{
    name: string;
    settle: (held: HeldRequest[]) => Promise<void>;
    message: string;
  }> = [
    {
      name: 'a non-OK response with an error body',
      settle: (held) =>
        respond(held, 1, jsonResponse({ error: 'denied' }, 500)),
      message: 'denied',
    },
    {
      name: 'a non-OK response whose body is not JSON',
      settle: (held) => respond(held, 1, unparsableResponse(500)),
      message: 'HTTP 500',
    },
    {
      name: 'a rejected request',
      settle: (held) => rejectWith(held, 1, new Error('offline')),
      message: 'offline',
    },
    {
      name: 'a rejection that is not an Error',
      settle: (held) => rejectWith(held, 1, 'nope'),
      message: 'Action failed',
    },
  ];

  it.each(FAILURES)(
    'puts the row back and shows the failure after $name',
    async ({ settle: failTheAction, message }) => {
      const { held, user } = await mountWith([
        lesson({ id: 1, lesson_text: 'Lesson A' }),
      ]);
      await user.click(rowButton('Lesson A', 'Promote'));
      expect(tabLabels()).toEqual([
        'Proposed (0)',
        'Active (1)',
        'Archived (0)',
      ]);

      await failTheAction(held);

      expect(screen.getByRole('alert').textContent).toBe(message);
      expect(tabLabels()).toEqual([
        'Proposed (1)',
        'Active (0)',
        'Archived (0)',
      ]);
      expect(rowButton('Lesson A', 'Promote')).toBeEnabled();
      expect(rowButton('Lesson A', 'Archive')).toBeEnabled();
      // No refetch: the list request and the POST are the only two calls.
      expect(held).toHaveLength(2);
    },
  );

  it.each([
    {
      name: 'promote',
      status: 'proposed' as Status,
      tab: null,
      button: 'Promote',
      counts: ['Proposed (1)', 'Active (0)', 'Archived (0)'],
    },
    {
      name: 'archive of an active row',
      status: 'active' as Status,
      tab: 'Active',
      button: 'Archive',
      counts: ['Proposed (0)', 'Active (1)', 'Archived (0)'],
    },
    {
      name: 'unarchive',
      status: 'archived' as Status,
      tab: 'Archived',
      button: 'Unarchive',
      counts: ['Proposed (0)', 'Active (0)', 'Archived (1)'],
    },
  ])(
    'puts a failed $name back on the tab it was clicked from',
    async ({ status, tab, button, counts }) => {
      const { held, user } = await mountWith([
        lesson({ id: 1, status, lesson_text: 'Lesson A' }),
      ]);
      if (tab) await openTab(user, tab);
      await user.click(rowButton('Lesson A', button));
      expect(tabLabels()).not.toEqual(counts);

      await respond(held, 1, jsonResponse({ error: 'denied' }, 500));

      expect(screen.getByRole('alert').textContent).toBe('denied');
      expect(tabLabels()).toEqual(counts);
      expect(rowButton('Lesson A', button)).toBeEnabled();
    },
  );

  it("reverts only the failed row, not another action's confirmed state", async () => {
    const { held, user } = await mountWith([
      lesson({ id: 1, lesson_text: 'Lesson A' }),
      lesson({ id: 2, lesson_text: 'Lesson B' }),
    ]);
    // A's promote is still in flight when B's archive succeeds and its
    // refetch confirms B as archived.
    await user.click(rowButton('Lesson A', 'Promote'));
    await user.click(rowButton('Lesson B', 'Archive'));
    await respond(held, 2, jsonResponse({ ok: true }));
    await respond(
      held,
      3,
      listOf([
        lesson({ id: 1, lesson_text: 'Lesson A' }),
        lesson({
          id: 2,
          lesson_text: 'Lesson B',
          status: 'archived',
          archived_at: agoIso(MIN),
        }),
      ]),
    );
    expect(tabLabels()).toEqual(['Proposed (1)', 'Active (0)', 'Archived (1)']);

    await respond(held, 1, jsonResponse({ error: 'denied' }, 500));

    expect(screen.getByRole('alert').textContent).toBe('denied');
    // A is back on Proposed; B stays archived.
    expect(tabLabels()).toEqual(['Proposed (1)', 'Active (0)', 'Archived (1)']);
    expect(rowButton('Lesson A', 'Promote')).toBeEnabled();
    await openTab(user, 'Archived');
    expect(rowButton('Lesson B', 'Unarchive')).toBeEnabled();
    // The failure refetches nothing: list, two POSTs and B's refetch.
    expect(held).toHaveLength(4);
  });

  it('shows the 409 message when a lesson changed under the action, and reverts only that row', async () => {
    const { held, user } = await mountWith([
      lesson({ id: 1, lesson_text: 'Lesson A' }),
      lesson({ id: 2, lesson_text: 'Lesson B' }),
    ]);
    await user.click(rowButton('Lesson A', 'Archive'));
    await user.click(rowButton('Lesson B', 'Promote'));
    await respond(held, 2, jsonResponse({ ok: true }));
    await respond(
      held,
      3,
      listOf([
        lesson({ id: 1, lesson_text: 'Lesson A' }),
        lesson({ id: 2, lesson_text: 'Lesson B', status: 'active' }),
      ]),
    );
    expect(tabLabels()).toEqual(['Proposed (1)', 'Active (1)', 'Archived (0)']);

    await respond(held, 1, jsonResponse({ error: CHANGED_MESSAGE }, 409));

    expect(screen.getByRole('alert').textContent).toBe(CHANGED_MESSAGE);
    expect(tabLabels()).toEqual(['Proposed (1)', 'Active (1)', 'Archived (0)']);
    expect(rowButton('Lesson A', 'Archive')).toBeEnabled();
    await openTab(user, 'Active');
    expect(rowButton('Lesson B', 'Archive')).toBeEnabled();
  });

  it("keeps an action's error when another action's refetch lands after it", async () => {
    const { held, user } = await mountWith([
      lesson({ id: 1, lesson_text: 'Lesson A' }),
      lesson({ id: 2, lesson_text: 'Lesson B' }),
    ]);
    await user.click(rowButton('Lesson A', 'Promote'));
    await user.click(rowButton('Lesson B', 'Archive'));
    await respond(held, 1, jsonResponse({ error: 'denied' }, 500));
    expect(screen.getByRole('alert').textContent).toBe('denied');

    // B succeeds after A failed: its refetch starts after the error is up.
    await respond(held, 2, jsonResponse({ ok: true }));
    expect(requestAt(held, 3).url).toBe(`${LIST_URL}?_=1`);
    await respond(
      held,
      3,
      listOf([
        lesson({ id: 1, lesson_text: 'Lesson A' }),
        lesson({ id: 2, lesson_text: 'Lesson B', status: 'archived' }),
      ]),
    );

    expect(screen.getByRole('alert').textContent).toBe('denied');
    expect(tabLabels()).toEqual(['Proposed (1)', 'Active (0)', 'Archived (1)']);
  });

  it('shows the action error and the load error together, and keeps the rows', async () => {
    const { held, user } = await mountWith([
      lesson({ id: 1, lesson_text: 'Lesson A' }),
      lesson({ id: 2, lesson_text: 'Lesson B' }),
    ]);
    await user.click(rowButton('Lesson A', 'Promote'));
    await user.click(rowButton('Lesson B', 'Archive'));
    await respond(held, 1, jsonResponse({ error: 'denied' }, 500));
    await respond(held, 2, jsonResponse({ ok: true }));

    await rejectWith(held, 3, new Error('Failed to fetch'));

    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('denied')).toBeInTheDocument();
    expect(within(alert).getByText('Failed to fetch')).toBeInTheDocument();
    // Rows survive a failed refetch, and the table is not called empty.
    expect(screen.getByText('Lesson A')).toBeInTheDocument();
    expect(tabLabels()).toEqual(['Proposed (1)', 'Active (0)', 'Archived (1)']);
  });

  it('shows the later failure and reverts both rows when two actions fail together', async () => {
    // One error slot: the last failure to land is the one shown.
    const { held, user } = await mountWith([
      lesson({ id: 1, lesson_text: 'Lesson A' }),
      lesson({ id: 2, lesson_text: 'Lesson B' }),
    ]);
    await user.click(rowButton('Lesson A', 'Promote'));
    await user.click(rowButton('Lesson B', 'Archive'));
    expect(tabLabels()).toEqual(['Proposed (0)', 'Active (1)', 'Archived (1)']);

    await respond(held, 1, jsonResponse({ error: 'first failure' }, 500));
    expect(screen.getByRole('alert').textContent).toBe('first failure');
    await respond(held, 2, jsonResponse({ error: 'second failure' }, 500));

    expect(screen.getByRole('alert').textContent).toBe('second failure');
    expect(screen.queryByText('first failure')).not.toBeInTheDocument();
    expect(tabLabels()).toEqual(['Proposed (2)', 'Active (0)', 'Archived (0)']);
    expect(rowButton('Lesson A', 'Promote')).toBeEnabled();
    expect(rowButton('Lesson B', 'Promote')).toBeEnabled();
    // No refetch from either failure.
    expect(held).toHaveLength(3);
  });

  it('clears the previous action error when the next action starts', async () => {
    const { held, user } = await mountWith([
      lesson({ id: 1, lesson_text: 'Lesson A' }),
    ]);
    await user.click(rowButton('Lesson A', 'Promote'));
    await respond(held, 1, jsonResponse({ error: 'denied' }, 500));
    expect(screen.getByRole('alert').textContent).toBe('denied');

    await user.click(rowButton('Lesson A', 'Promote'));

    // The retry is still in flight; the old failure no longer describes it.
    expect(requestAt(held, 2).url).toBe(UPDATE_URL);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await respond(held, 2, jsonResponse({ ok: true }));
    await respond(
      held,
      3,
      listOf([lesson({ id: 1, status: 'active', lesson_text: 'Lesson A' })]),
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(tabLabels()).toEqual(['Proposed (0)', 'Active (1)', 'Archived (0)']);
  });
});

describe('<LessonLibrary /> in-flight labels', () => {
  // `pending` and the optimistic flip are set together, so the row leaves the
  // tab that would show its label before it can render. The label appears
  // only when another action's refetch writes the row back with its old
  // status while its own POST is still in flight.
  const CASES: Array<{
    name: string;
    status: Status;
    tab: 'Active' | 'Archived' | null;
    button: string;
    label: string;
    otherButtons: string[];
    otherStatusAfter: Status;
  }> = [
    {
      name: 'Promoting…',
      status: 'proposed',
      tab: null,
      button: 'Promote',
      label: 'Promoting…',
      otherButtons: ['Archive'],
      otherStatusAfter: 'active',
    },
    {
      name: 'Archiving… on a proposed row',
      status: 'proposed',
      tab: null,
      button: 'Archive',
      label: 'Archiving…',
      otherButtons: ['Promote'],
      otherStatusAfter: 'archived',
    },
    {
      name: 'Archiving… on an active row',
      status: 'active',
      tab: 'Active',
      button: 'Archive',
      label: 'Archiving…',
      otherButtons: [],
      otherStatusAfter: 'archived',
    },
    {
      name: 'Unarchiving…',
      status: 'archived',
      tab: 'Archived',
      button: 'Unarchive',
      label: 'Unarchiving…',
      otherButtons: [],
      otherStatusAfter: 'proposed',
    },
  ];

  it.each(CASES)(
    'shows $name and disables the row while its request is in flight',
    async ({ status, tab, button, label, otherButtons, otherStatusAfter }) => {
      const { held, user } = await mountWith([
        lesson({ id: 1, status, lesson_text: 'Lesson A' }),
        lesson({ id: 2, status, lesson_text: 'Lesson B' }),
      ]);
      if (tab) await openTab(user, tab);
      // A's request is held; B's succeeds and its refetch writes A back with
      // the status it had before the click.
      await user.click(rowButton('Lesson A', button));
      await user.click(rowButton('Lesson B', button));
      await respond(held, 2, jsonResponse({ ok: true }));
      await respond(
        held,
        3,
        listOf([
          lesson({ id: 1, status, lesson_text: 'Lesson A' }),
          lesson({ id: 2, status: otherStatusAfter, lesson_text: 'Lesson B' }),
        ]),
      );

      expect(rowButton('Lesson A', label)).toBeDisabled();
      expect(
        within(rowOf('Lesson A')).queryByRole('button', { name: button }),
      ).not.toBeInTheDocument();
      for (const other of otherButtons) {
        expect(rowButton('Lesson A', other)).toBeDisabled();
      }

      // A's own success ends the in-flight state before its refetch lands.
      await respond(held, 1, jsonResponse({ ok: true }));
      expect(rowButton('Lesson A', button)).toBeEnabled();
      expect(
        screen.queryByRole('button', { name: label }),
      ).not.toBeInTheDocument();
      for (const other of otherButtons) {
        expect(rowButton('Lesson A', other)).toBeEnabled();
      }
      await respond(
        held,
        4,
        listOf([
          lesson({ id: 1, status: otherStatusAfter, lesson_text: 'Lesson A' }),
          lesson({ id: 2, status: otherStatusAfter, lesson_text: 'Lesson B' }),
        ]),
      );
    },
  );
});
