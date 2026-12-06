// @vitest-environment node

/**
 * Tests for /api/periscope-lessons-update — the POST endpoint backing
 * the LessonLibrary panel's promote / archive / unarchive buttons.
 * Covers each action's SQL shape, the state-machine guards, and Zod
 * body validation.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

const mockSql = vi.fn();
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  guardOwnerEndpoint: vi.fn().mockResolvedValue(false),
  rejectIfRateLimited: vi.fn().mockResolvedValue(false),
  respondIfInvalid: vi
    .fn()
    .mockImplementation(
      (
        parsed: { success: boolean; error?: { issues: { message: string }[] } },
        res: { status: (n: number) => { json: (o: unknown) => void } },
      ) => {
        if (!parsed.success) {
          const msg =
            parsed.error?.issues[0]?.message ?? 'Invalid request body';
          res.status(400).json({ error: msg });
          return true;
        }
        return false;
      },
    ),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn(), setTag: vi.fn() },
  metrics: {
    request: vi.fn(() => vi.fn()),
    increment: vi.fn(),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import updateHandler from '../periscope-lessons-update.js';
import {
  guardOwnerEndpoint,
  rejectIfRateLimited,
} from '../_lib/api-helpers.js';
import { Sentry, metrics } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';

/** The `done` callback handed out by the latest `metrics.request(...)` call. */
function lastDone(): ReturnType<typeof vi.fn> {
  return vi.mocked(metrics.request).mock.results.at(-1)!.value as ReturnType<
    typeof vi.fn
  >;
}

/** Values bound to the tagged-template call `n` (call 0 is the SELECT). */
function boundValues(n: number): unknown[] {
  return mockSql.mock.calls[n]!.slice(1);
}

/** SQL text of the tagged-template call `n`, placeholders left out. */
function sqlText(n: number): string {
  return (mockSql.mock.calls[n]![0] as string[]).join('');
}

beforeEach(() => {
  mockSql.mockReset();
  vi.mocked(guardOwnerEndpoint).mockResolvedValue(false);
  vi.mocked(Sentry.captureException).mockClear();
  vi.mocked(logger.error).mockClear();
});

describe('POST /api/periscope-lessons-update', () => {
  it('returns 405 for non-POST methods', async () => {
    const req = mockRequest({
      method: 'GET',
      body: { id: 1, action: 'promote' },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(405);
  });

  it('returns 401 when not owner', async () => {
    vi.mocked(guardOwnerEndpoint).mockImplementation(async (_req, res) => {
      res.status(401).json({ error: 'Not authenticated' });
      return true;
    });
    const req = mockRequest({
      method: 'POST',
      body: { id: 1, action: 'promote' },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(401);
  });

  it('returns 400 for missing id', async () => {
    const req = mockRequest({ method: 'POST', body: { action: 'promote' } });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 400 for unknown action', async () => {
    const req = mockRequest({
      method: 'POST',
      body: { id: 1, action: 'delete' },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 404 when row does not exist', async () => {
    mockSql.mockResolvedValueOnce([]); // SELECT returns empty
    const req = mockRequest({
      method: 'POST',
      body: { id: 999, action: 'promote' },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(404);
  });

  it('promotes a proposed row and returns the updated lesson', async () => {
    mockSql
      .mockResolvedValueOnce([{ id: '7', status: 'proposed' }]) // SELECT
      .mockResolvedValueOnce([
        // RETURNING * after UPDATE
        {
          id: '7',
          lesson_text: 'demo lesson',
          source_ids: [1, 2],
          status: 'active',
          citation_count: '2',
          created_at: '2026-05-01T00:00:00Z',
          promoted_at: '2026-05-05T12:00:00Z',
          archived_at: null,
        },
      ]);

    const req = mockRequest({
      method: 'POST',
      body: { id: 7, action: 'promote' },
    });
    const res = mockResponse();
    await updateHandler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      ok: boolean;
      lesson: { id: number; status: string; promoted_at: string | null };
    };
    expect(body.ok).toBe(true);
    expect(body.lesson.id).toBe(7);
    expect(body.lesson.status).toBe('active');
    expect(body.lesson.promoted_at).toBe('2026-05-05T12:00:00Z');
  });

  it('rejects promote-from-archived with 422', async () => {
    mockSql.mockResolvedValueOnce([{ id: '7', status: 'archived' }]);

    const req = mockRequest({
      method: 'POST',
      body: { id: 7, action: 'promote' },
    });
    const res = mockResponse();
    await updateHandler(req, res);

    expect(res._status).toBe(422);
    expect((res._json as { error: string }).error).toMatch(/unarchive/i);
    // Should not run the UPDATE — only the SELECT.
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('archives a proposed row', async () => {
    mockSql
      .mockResolvedValueOnce([{ id: '7', status: 'proposed' }])
      .mockResolvedValueOnce([
        {
          id: '7',
          lesson_text: 'demo',
          source_ids: [1],
          status: 'archived',
          citation_count: '1',
          created_at: '2026-05-01T00:00:00Z',
          promoted_at: null,
          archived_at: '2026-05-05T12:00:00Z',
        },
      ]);

    const req = mockRequest({
      method: 'POST',
      body: { id: 7, action: 'archive' },
    });
    const res = mockResponse();
    await updateHandler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      lesson: { status: string; archived_at: string | null };
    };
    expect(body.lesson.status).toBe('archived');
    expect(body.lesson.archived_at).toBe('2026-05-05T12:00:00Z');
  });

  it('archives an active row', async () => {
    mockSql
      .mockResolvedValueOnce([{ id: '7', status: 'active' }])
      .mockResolvedValueOnce([
        {
          id: '7',
          lesson_text: 'demo',
          source_ids: [1],
          status: 'archived',
          citation_count: '1',
          created_at: '2026-05-01T00:00:00Z',
          promoted_at: '2026-05-02T00:00:00Z',
          archived_at: '2026-05-05T12:00:00Z',
        },
      ]);

    const req = mockRequest({
      method: 'POST',
      body: { id: 7, action: 'archive' },
    });
    const res = mockResponse();
    await updateHandler(req, res);

    expect(res._status).toBe(200);
    expect((res._json as { lesson: { status: string } }).lesson.status).toBe(
      'archived',
    );
  });

  it('unarchives an archived row and clears both timestamps', async () => {
    mockSql
      .mockResolvedValueOnce([{ id: '7', status: 'archived' }])
      .mockResolvedValueOnce([
        {
          id: '7',
          lesson_text: 'demo',
          source_ids: [1],
          status: 'proposed',
          citation_count: '1',
          created_at: '2026-05-01T00:00:00Z',
          promoted_at: null,
          archived_at: null,
        },
      ]);

    const req = mockRequest({
      method: 'POST',
      body: { id: 7, action: 'unarchive' },
    });
    const res = mockResponse();
    await updateHandler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      lesson: {
        status: string;
        promoted_at: string | null;
        archived_at: string | null;
      };
    };
    expect(body.lesson.status).toBe('proposed');
    expect(body.lesson.promoted_at).toBeNull();
    expect(body.lesson.archived_at).toBeNull();
  });

  it('rejects unarchive-from-non-archived with 422', async () => {
    mockSql.mockResolvedValueOnce([{ id: '7', status: 'proposed' }]);

    const req = mockRequest({
      method: 'POST',
      body: { id: 7, action: 'unarchive' },
    });
    const res = mockResponse();
    await updateHandler(req, res);

    expect(res._status).toBe(422);
    expect((res._json as { error: string }).error).toMatch(
      /not currently archived/i,
    );
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('answers 429 and runs no query when rate limited', async () => {
    vi.mocked(rejectIfRateLimited).mockImplementationOnce(async (_req, res) => {
      res.status(429).json({ error: 'Rate limited' });
      return true;
    });
    const req = mockRequest({
      method: 'POST',
      body: { id: 7, action: 'promote' },
    });
    const res = mockResponse();
    await updateHandler(req, res);

    expect(res._status).toBe(429);
    expect(res._json).toEqual({ error: 'Rate limited' });
    expect(rejectIfRateLimited).toHaveBeenCalledWith(
      req,
      res,
      'periscope-lessons-update',
      60,
    );
    expect(lastDone()).toHaveBeenCalledWith({ status: 429 });
    expect(mockSql).not.toHaveBeenCalled();
  });

  describe('row mapping (production shapes)', () => {
    it('maps BIGINT[] string ids and Date timestamps', async () => {
      mockSql
        .mockResolvedValueOnce([{ id: '7', status: 'proposed' }])
        .mockResolvedValueOnce([
          {
            id: '7',
            lesson_text: 'demo',
            source_ids: ['1', '2'],
            status: 'active',
            citation_count: '3',
            created_at: new Date('2026-05-01T00:00:00.000Z'),
            promoted_at: new Date('2026-05-05T12:00:00.000Z'),
            archived_at: null,
          },
        ]);
      const res = mockResponse();
      await updateHandler(
        mockRequest({ method: 'POST', body: { id: 7, action: 'promote' } }),
        res,
      );

      expect(res._status).toBe(200);
      expect(res._json).toEqual({
        ok: true,
        lesson: {
          id: 7,
          lesson_text: 'demo',
          source_ids: [1, 2],
          status: 'active',
          citation_count: 3,
          created_at: '2026-05-01T00:00:00.000Z',
          promoted_at: '2026-05-05T12:00:00.000Z',
          archived_at: null,
        },
      });
    });

    it('defaults a null lesson_text to "" and null source_ids to []', async () => {
      mockSql
        .mockResolvedValueOnce([{ id: '7', status: 'proposed' }])
        .mockResolvedValueOnce([
          {
            id: '7',
            lesson_text: null,
            source_ids: null,
            status: 'active',
            citation_count: '0',
            created_at: '2026-05-01T00:00:00Z',
            promoted_at: '2026-05-05T12:00:00Z',
            archived_at: null,
          },
        ]);
      const res = mockResponse();
      await updateHandler(
        mockRequest({ method: 'POST', body: { id: 7, action: 'promote' } }),
        res,
      );

      expect(res._status).toBe(200);
      const body = res._json as {
        lesson: { lesson_text: string; source_ids: number[] };
      };
      expect(body.lesson.lesson_text).toBe('');
      expect(body.lesson.source_ids).toEqual([]);
    });
  });

  // B14: the pre-SELECT alone is not a guard. Each UPDATE is a
  // compare-and-set: it matches the row only while its status is the one the
  // SELECT read OR the action's own target status. The target is in the set
  // so that a retry of an already-applied action (withDbRetry abandons a
  // timed-out attempt without cancelling it, and that attempt can still
  // commit) re-matches and answers 200 instead of a spurious 409. A row a
  // racing action moved to any other status no longer matches: 409.
  type Status = 'proposed' | 'active' | 'archived';
  const TRANSITIONS: Array<{
    action: 'promote' | 'archive' | 'unarchive';
    from: Status;
    to: Status;
    /** A status that is neither `from` nor `to`: a racing action moved the row here. */
    moved: Status;
  }> = [
    { action: 'promote', from: 'proposed', to: 'active', moved: 'archived' },
    { action: 'promote', from: 'active', to: 'active', moved: 'archived' },
    { action: 'archive', from: 'proposed', to: 'archived', moved: 'active' },
    { action: 'archive', from: 'active', to: 'archived', moved: 'proposed' },
    { action: 'unarchive', from: 'archived', to: 'proposed', moved: 'active' },
  ];

  /**
   * An in-memory `periscope_lessons` row for lesson 7. The SELECT reports
   * `readsAs`; by the time the UPDATE runs the row holds `storedAs` (a
   * racing action, or an abandoned earlier attempt, changed it in between).
   * The UPDATE applies the WHERE the handler wrote, as Postgres would: with
   * an `AND status IN (...)` predicate it matches only when the stored
   * status is one of the bound statuses (values: [new status, id, ...the
   * statuses the predicate accepts]); with no status predicate it matches
   * any status. A match stores the new status and returns the row.
   */
  function fakeLessonRow(readsAs: Status, storedAs: Status): void {
    let stored = storedAs;
    mockSql.mockImplementation(
      async (strings: readonly string[], ...values: unknown[]) => {
        const text = strings.join('?');
        if (text.includes('SELECT id, status')) {
          return [{ id: '7', status: readsAs }];
        }
        const accepted = values.slice(2);
        if (text.includes('AND status IN') && !accepted.includes(stored)) {
          return [];
        }
        stored = values[0] as Status;
        return [
          {
            id: '7',
            lesson_text: 'demo',
            source_ids: [1],
            status: stored,
            citation_count: '1',
            created_at: '2026-05-01T00:00:00Z',
            promoted_at: null,
            archived_at: null,
          },
        ];
      },
    );
  }

  describe('compare-and-set on the status the SELECT read', () => {
    it.each(TRANSITIONS)(
      '$action from $from binds the read and target statuses into the UPDATE and returns the row',
      async ({ action, from, to }) => {
        mockSql
          .mockResolvedValueOnce([{ id: '7', status: from }])
          .mockResolvedValueOnce([
            {
              id: '7',
              lesson_text: 'demo',
              source_ids: [1],
              status: to,
              citation_count: '1',
              created_at: '2026-05-01T00:00:00Z',
              promoted_at: null,
              archived_at: null,
            },
          ]);
        const res = mockResponse();
        await updateHandler(
          mockRequest({ method: 'POST', body: { id: 7, action } }),
          res,
        );

        expect(res._status).toBe(200);
        expect(mockSql).toHaveBeenCalledTimes(2);
        expect(sqlText(1)).toMatch(
          /SET status =\s*,.*WHERE id =\s*AND status IN \(\s*,\s*\)/s,
        );
        // [new status, id, the two statuses the WHERE accepts]
        expect(boundValues(1)).toEqual([to, 7, from, to]);
      },
    );

    it.each(TRANSITIONS)(
      '$action from $from answers 409 when the UPDATE finds the status moved or the row gone',
      async ({ action, from, to }) => {
        mockSql
          .mockResolvedValueOnce([{ id: '7', status: from }])
          .mockResolvedValueOnce([]); // empty RETURNING: status changed or row deleted
        const res = mockResponse();
        await updateHandler(
          mockRequest({ method: 'POST', body: { id: 7, action } }),
          res,
        );

        expect(res._status).toBe(409);
        const body = res._json as { error: string; lesson?: unknown };
        expect(body.error).toMatch(/changed/i);
        expect(body).not.toHaveProperty('lesson');
        expect(mockSql).toHaveBeenCalledTimes(2);
        expect(boundValues(1)).toEqual([to, 7, from, to]);
        expect(lastDone()).toHaveBeenCalledWith({ status: 409 });
        expect(Sentry.captureException).not.toHaveBeenCalled();
      },
    );

    it.each(TRANSITIONS)(
      '$action from $from answers 409 when a racing action moved the row to $moved',
      async ({ action, from, moved }) => {
        fakeLessonRow(from, moved);
        const res = mockResponse();
        await updateHandler(
          mockRequest({ method: 'POST', body: { id: 7, action } }),
          res,
        );

        expect(res._status).toBe(409);
        expect(res._json).not.toHaveProperty('lesson');
        expect(mockSql).toHaveBeenCalledTimes(2);
      },
    );

    it.each(TRANSITIONS)(
      '$action from $from answers 200 when an earlier attempt already moved the row to $to',
      async ({ action, from, to }) => {
        // A timed-out attempt that still committed, then the retry: the row
        // already holds the target status and the UPDATE must still match.
        fakeLessonRow(from, to);
        const res = mockResponse();
        await updateHandler(
          mockRequest({ method: 'POST', body: { id: 7, action } }),
          res,
        );

        expect(res._status).toBe(200);
        expect(res._json).toMatchObject({
          ok: true,
          lesson: { id: 7, status: to },
        });
        expect(mockSql).toHaveBeenCalledTimes(2);
        expect(lastDone()).toHaveBeenCalledWith({ status: 200 });
      },
    );

    it.each(TRANSITIONS)(
      '$action from $from answers 200 when the row still holds $from',
      async ({ action, from, to }) => {
        fakeLessonRow(from, from);
        const res = mockResponse();
        await updateHandler(
          mockRequest({ method: 'POST', body: { id: 7, action } }),
          res,
        );

        expect(res._status).toBe(200);
        expect(res._json).toMatchObject({ lesson: { id: 7, status: to } });
      },
    );
  });

  describe('database failure', () => {
    it.each([
      { failing: 'SELECT', queued: [] as unknown[] },
      {
        failing: 'UPDATE',
        queued: [[{ id: '7', status: 'proposed' }]] as unknown[],
      },
    ])(
      'answers 500 and surfaces the error when the $failing rejects',
      async ({ queued }) => {
        const dbErr = new Error('db down');
        for (const result of queued) mockSql.mockResolvedValueOnce(result);
        mockSql.mockRejectedValueOnce(dbErr);
        const res = mockResponse();
        await updateHandler(
          mockRequest({ method: 'POST', body: { id: 7, action: 'promote' } }),
          res,
        );

        expect(res._status).toBe(500);
        expect(res._json).toEqual({ error: 'Internal error' });
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).toHaveBeenCalledWith(dbErr);
        expect(logger.error).toHaveBeenCalledWith(
          expect.objectContaining({ err: dbErr, id: 7, action: 'promote' }),
          'periscope-lessons-update endpoint error',
        );
        expect(lastDone()).toHaveBeenCalledWith({
          status: 500,
          error: 'unhandled',
        });
        expect(mockSql).toHaveBeenCalledTimes(queued.length + 1);
      },
    );
  });
});
