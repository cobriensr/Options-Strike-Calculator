import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { Profiler, type ReactNode } from 'react';
import {
  genericElementsWithAriaLabel,
  titledGenericsWithoutHint,
} from '../helpers/aria';

// Stub SectionBox so its `defaultCollapsed` doesn't hide our content
// from the tests. We're testing the panel's data flow, not the
// collapse animation — that's covered in SectionBox's own tests.
vi.mock('../../components/ui/SectionBox', () => ({
  SectionBox: ({ children }: { children: ReactNode }) => (
    <section>{children}</section>
  ),
}));

vi.mock('../../lib/sentry-helpers', () => ({ captureUnlessAuth: vi.fn() }));

import PeriscopeChatHistory from '../../components/PeriscopeChat/PeriscopeChatHistory';
import PeriscopeChatDetail from '../../components/PeriscopeChat/PeriscopeChatDetail';
import PeriscopeChatAnnotations from '../../components/PeriscopeChat/PeriscopeChatAnnotations';
import { captureUnlessAuth } from '../../lib/sentry-helpers';

// ============================================================
// Fixtures + helpers
// ============================================================

interface ListItem {
  id: number;
  trading_date: string;
  captured_at: string;
  mode: 'pre_trade' | 'intraday' | 'debrief';
  parent_id: number | null;
  spot: number | null;
  long_trigger: number | null;
  short_trigger: number | null;
  regime_tag: string | null;
  calibration_quality: number | null;
  prose_excerpt: string;
  duration_ms: number | null;
}

function makeListItem(overrides: Partial<ListItem> = {}): ListItem {
  return {
    id: 1,
    trading_date: '2026-04-30',
    captured_at: '2026-04-30T13:30:00Z',
    mode: 'intraday',
    parent_id: null,
    spot: 7120,
    long_trigger: 7125,
    short_trigger: 7115,
    regime_tag: null,
    calibration_quality: null,
    prose_excerpt: 'A short read excerpt for testing.',
    duration_ms: 4500,
    ...overrides,
  };
}

const detailFixture = {
  id: 42,
  trading_date: '2026-04-30',
  captured_at: '2026-04-30T13:30:00Z',
  mode: 'intraday' as const,
  parent_id: null,
  user_context: 'morning open',
  prose_text: 'Pin day at 7120. Floor at 7100.',
  spot: 7120,
  cone_lower: 7095,
  cone_upper: 7150,
  long_trigger: 7125,
  short_trigger: 7115,
  regime_tag: null,
  // Playbook fields — PlaybookView reads these directly and crashes on
  // undefined arrays. Real API rows always include them (server emits
  // [] for empty), so the fixture mirrors that shape.
  bias: null,
  trade_types_recommended: [] as string[],
  trade_types_avoided: [] as string[],
  key_levels: null,
  expected_dealer_behavior: null,
  confidence: null,
  confidence_basis: null,
  futures_plan: null,
  calibration_quality: null,
  image_urls: [{ kind: 'chart', url: 'https://b/c.png' }],
  model: 'claude-opus-4-7',
  input_tokens: 1000,
  output_tokens: 500,
  cache_read_tokens: 800,
  cache_write_tokens: 0,
  duration_ms: 4500,
  created_at: '2026-04-30T13:30:05Z',
};

/**
 * Routes mock fetch responses by URL pattern. Each call to
 * setRoutes() replaces the route map. Routes return either a
 * function (so the test can assert on the request) or a static body.
 */
function setRoutes(
  routes: Record<
    string,
    | { status?: number; body: unknown }
    | ((init?: RequestInit) => {
        status?: number;
        body: unknown;
      })
  >,
) {
  globalThis.fetch = vi.fn(async (url: RequestInfo, init?: RequestInit) => {
    const u = typeof url === 'string' ? url : (url as Request).url;
    for (const [pattern, handler] of Object.entries(routes)) {
      if (u.includes(pattern)) {
        const resolved =
          typeof handler === 'function' ? handler(init) : handler;
        const status = resolved.status ?? 200;
        return {
          ok: status >= 200 && status < 300,
          status,
          json: async () => resolved.body,
          text: async () =>
            typeof resolved.body === 'string'
              ? resolved.body
              : JSON.stringify(resolved.body),
        } as unknown as Response;
      }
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
// PeriscopeChatHistory
// ============================================================

/**
 * Routes the orchestrator hits on mount + when the date selection
 * changes. The dates endpoint is the picker's source of truth; the
 * date-filtered endpoint returns the rows for the selected day.
 */
function setStandardRoutes(args: {
  dates: Array<{
    date: string;
    total: number;
    reads: number;
    pre_trades?: number;
    intradays?: number;
    debriefs: number;
  }>;
  rowsByDate: Record<string, ListItem[]>;
}) {
  setRoutes({
    '/api/periscope-chat-list?dates=true': {
      body: { dates: args.dates },
    },
    '/api/periscope-chat-list?date=': () => {
      const urlString = String(
        (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.at(
          -1,
        )?.[0] ?? '',
      );
      const match = /date=(\d{4}-\d{2}-\d{2})/.exec(urlString);
      const date = match?.[1] ?? '';
      return { body: { items: args.rowsByDate[date] ?? [] } };
    },
  });
}

describe('<PeriscopeChatHistory />', () => {
  it('fetches dates on mount and rows when a date is selected', async () => {
    setStandardRoutes({
      dates: [
        { date: '2026-04-30', total: 2, reads: 1, debriefs: 1 },
        { date: '2026-04-29', total: 1, reads: 1, debriefs: 0 },
      ],
      rowsByDate: {
        '2026-04-30': [
          makeListItem({ id: 5, prose_excerpt: 'First read of the day.' }),
          makeListItem({
            id: 4,
            mode: 'debrief',
            parent_id: 3,
            prose_excerpt: 'Long fired at 11:15 AM.',
          }),
        ],
      },
    });
    const user = userEvent.setup();

    render(<PeriscopeChatHistory />);

    // Date dropdown is the picker's source of truth — wait for it to
    // populate, then explicitly select a date (mirrors the
    // AnalysisHistoryPicker UX; no auto-select on mount).
    await waitFor(() => {
      expect(
        screen.getByRole('option', { name: /Apr 30, 2026/ }),
      ).toBeInTheDocument();
    });
    await user.selectOptions(screen.getByLabelText('Date'), '2026-04-30');

    await waitFor(() => {
      expect(screen.getByText('First read of the day.')).toBeInTheDocument();
    });
    expect(screen.getByText('Long fired at 11:15 AM.')).toBeInTheDocument();
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('shows empty state when no dates exist', async () => {
    setStandardRoutes({ dates: [], rowsByDate: {} });

    render(<PeriscopeChatHistory />);

    await waitFor(() => {
      expect(screen.getByText(/no saved analyses yet/i)).toBeInTheDocument();
    });
  });

  it('surfaces an error when the dates endpoint fails', async () => {
    setRoutes({
      '/api/periscope-chat-list?dates=true': {
        status: 500,
        body: { error: 'Internal error' },
      },
    });

    render(<PeriscopeChatHistory />);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/failed to load/i);
    });
  });

  it('filters rows when a mode tab is clicked', async () => {
    setStandardRoutes({
      dates: [{ date: '2026-04-30', total: 2, reads: 1, debriefs: 1 }],
      rowsByDate: {
        '2026-04-30': [
          makeListItem({ id: 5, mode: 'intraday', prose_excerpt: 'Read row.' }),
          makeListItem({
            id: 4,
            mode: 'debrief',
            parent_id: 5,
            prose_excerpt: 'Debrief row.',
          }),
        ],
      },
    });
    const user = userEvent.setup();

    render(<PeriscopeChatHistory />);
    await waitFor(() => {
      expect(
        screen.getByRole('option', { name: /Apr 30, 2026/ }),
      ).toBeInTheDocument();
    });
    await user.selectOptions(screen.getByLabelText('Date'), '2026-04-30');
    await waitFor(() => {
      expect(screen.getByText('Read row.')).toBeInTheDocument();
    });
    expect(screen.getByText('Debrief row.')).toBeInTheDocument();

    // Click the Mid-Day tab — only the intraday row should remain.
    // Tabs are: All / Pre-Trade / Mid-Day / Review (intraday → Mid-Day,
    // debrief → Review).
    await user.click(screen.getByRole('button', { name: /^mid-day$/i }));
    expect(screen.getByText('Read row.')).toBeInTheDocument();
    expect(screen.queryByText('Debrief row.')).not.toBeInTheDocument();
  });

  it('names the calibration stars as one image inside the row toggle, so a screen reader does not read a run of "black star"', async () => {
    setStandardRoutes({
      dates: [{ date: '2026-04-30', total: 3, reads: 3, debriefs: 0 }],
      rowsByDate: {
        '2026-04-30': [
          makeListItem({
            id: 3,
            calibration_quality: 4,
            prose_excerpt: 'Four star read.',
          }),
          // Zero and null both show no stars at all
          makeListItem({
            id: 2,
            calibration_quality: 0,
            prose_excerpt: 'Zero star read.',
          }),
          makeListItem({
            id: 1,
            calibration_quality: null,
            prose_excerpt: 'Unrated read.',
          }),
        ],
      },
    });
    const user = userEvent.setup();

    const { container } = render(<PeriscopeChatHistory />);
    await waitFor(() => {
      expect(
        screen.getByRole('option', { name: /Apr 30, 2026/ }),
      ).toBeInTheDocument();
    });
    await user.selectOptions(screen.getByLabelText('Date'), '2026-04-30');
    await waitFor(() => {
      expect(screen.getByText('Four star read.')).toBeInTheDocument();
    });

    // The glyph run is one image with the whole meaning; the hover title stays
    const stars = screen.getByRole('img', {
      name: 'calibration quality 4 of 5',
    });
    expect(stars).toHaveAttribute('title', '4/5 stars');
    expect(stars).toHaveTextContent('★★★★');
    // Only the rated row has one
    expect(screen.getAllByRole('img')).toHaveLength(1);

    // It sits inside the row's toggle button, whose name now carries the label
    const toggles = screen.getAllByRole('button', {
      name: /calibration quality 4 of 5/,
    });
    expect(toggles).toHaveLength(1);
    expect(toggles[0]).toContainElement(stars);
    expect(toggles[0]).toHaveAttribute('aria-expanded', 'false');
    expect(toggles[0]).not.toHaveAccessibleName(/★/);

    expect(genericElementsWithAriaLabel(container)).toEqual([]);
    expect(titledGenericsWithoutHint(container)).toEqual([]);
  });
});

// ============================================================
// PeriscopeChatDetail
// ============================================================

describe('<PeriscopeChatDetail />', () => {
  it('fetches the row and renders prose, structured fields, and images', async () => {
    setRoutes({
      '/api/periscope-chat-detail': { body: detailFixture },
    });

    render(
      <PeriscopeChatDetail
        rowId={42}
        onClose={vi.fn()}
        onSelectParent={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/pin day at 7120/i)).toBeInTheDocument();
    });
    // Spot value in structured grid
    expect(screen.getByText('7,120')).toBeInTheDocument();
    // Image
    const img = screen.getByAltText(/chart screenshot/i);
    expect(img).toHaveAttribute('src', 'https://b/c.png');
    // User context
    expect(screen.getByText(/morning open/i)).toBeInTheDocument();
  });

  it('calls onClose when close button is clicked', async () => {
    const user = userEvent.setup();
    setRoutes({
      '/api/periscope-chat-detail': { body: detailFixture },
    });
    const onClose = vi.fn();

    render(
      <PeriscopeChatDetail
        rowId={42}
        onClose={onClose}
        onSelectParent={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText(/close detail view/i)).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText(/close detail view/i));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('shows parent breadcrumb and fires onSelectParent', async () => {
    const user = userEvent.setup();
    setRoutes({
      '/api/periscope-chat-detail': {
        body: { ...detailFixture, parent_id: 7, mode: 'debrief' },
      },
    });
    const onSelectParent = vi.fn();

    render(
      <PeriscopeChatDetail
        rowId={42}
        onClose={vi.fn()}
        onSelectParent={onSelectParent}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/parent #7/i)).toBeInTheDocument();
    });
    await user.click(screen.getByText(/parent #7/i));
    expect(onSelectParent).toHaveBeenCalledWith(7);
  });

  it('shows an error when detail fetch fails', async () => {
    setRoutes({
      '/api/periscope-chat-detail': {
        status: 404,
        body: { error: 'Read not found' },
      },
    });

    render(
      <PeriscopeChatDetail
        rowId={999}
        onClose={vi.fn()}
        onSelectParent={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/read not found/i);
    });
  });
});

// ============================================================
// PeriscopeChatAnnotations
// ============================================================

describe('<PeriscopeChatAnnotations />', () => {
  it('renders 5 stars and the regime dropdown', () => {
    render(
      <PeriscopeChatAnnotations
        rowId={1}
        calibrationQuality={null}
        regimeTag={null}
        onSaved={vi.fn()}
      />,
    );

    expect(screen.getAllByRole('radio')).toHaveLength(5);
    expect(screen.getByRole('combobox')).toBeInTheDocument();
  });

  it('PATCHes calibration_quality on star click and reports persisted value', async () => {
    const user = userEvent.setup();
    setRoutes({
      '/api/periscope-chat-update': (init) => {
        const body = JSON.parse(String((init?.body ?? '{}') as string)) as {
          calibration_quality: number;
        };
        expect(init?.method).toBe('PATCH');
        expect(body.calibration_quality).toBe(4);
        return {
          body: { id: 1, calibration_quality: 4, regime_tag: null },
        };
      },
    });
    const onSaved = vi.fn();

    render(
      <PeriscopeChatAnnotations
        rowId={1}
        calibrationQuality={null}
        regimeTag={null}
        onSaved={onSaved}
      />,
    );

    const fourthStar = screen.getByLabelText('4 stars');
    await user.click(fourthStar);

    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledWith({
        id: 1,
        calibration_quality: 4,
        regime_tag: null,
      });
    });
  });

  it('PATCHes regime_tag on dropdown change', async () => {
    const user = userEvent.setup();
    setRoutes({
      '/api/periscope-chat-update': (init) => {
        const body = JSON.parse(String((init?.body ?? '{}') as string)) as {
          regime_tag: string;
        };
        expect(body.regime_tag).toBe('pin');
        return {
          body: { id: 1, calibration_quality: null, regime_tag: 'pin' },
        };
      },
    });
    const onSaved = vi.fn();

    render(
      <PeriscopeChatAnnotations
        rowId={1}
        calibrationQuality={null}
        regimeTag={null}
        onSaved={onSaved}
      />,
    );

    await user.selectOptions(screen.getByRole('combobox'), 'pin');

    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledWith({
        id: 1,
        calibration_quality: null,
        regime_tag: 'pin',
      });
    });
  });

  it('hides the (unset) option once a regime tag is set', () => {
    render(
      <PeriscopeChatAnnotations
        rowId={1}
        calibrationQuality={null}
        regimeTag="pin"
        onSaved={vi.fn()}
      />,
    );

    const select = screen.getByRole('combobox');
    const optionTexts = Array.from(select.querySelectorAll('option')).map(
      (o) => o.textContent,
    );
    expect(optionTexts).not.toContain('(unset)');
    expect(optionTexts).toContain('pin');
  });

  it('shows a clear button when a regime tag is set, hidden otherwise', () => {
    const { rerender } = render(
      <PeriscopeChatAnnotations
        rowId={1}
        calibrationQuality={null}
        regimeTag={null}
        onSaved={vi.fn()}
      />,
    );
    expect(
      screen.queryByLabelText(/clear regime tag/i),
    ).not.toBeInTheDocument();

    rerender(
      <PeriscopeChatAnnotations
        rowId={1}
        calibrationQuality={null}
        regimeTag="pin"
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByLabelText(/clear regime tag/i)).toBeInTheDocument();
  });

  it('PATCHes a clear directive when the regime clear button is clicked', async () => {
    const user = userEvent.setup();
    setRoutes({
      '/api/periscope-chat-update': (init) => {
        const body = JSON.parse(String((init?.body ?? '{}') as string)) as {
          clear: string[];
        };
        expect(body.clear).toEqual(['regime_tag']);
        return {
          body: { id: 1, calibration_quality: null, regime_tag: null },
        };
      },
    });
    const onSaved = vi.fn();

    render(
      <PeriscopeChatAnnotations
        rowId={1}
        calibrationQuality={null}
        regimeTag="pin"
        onSaved={onSaved}
      />,
    );

    await user.click(screen.getByLabelText(/clear regime tag/i));

    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledWith({
        id: 1,
        calibration_quality: null,
        regime_tag: null,
      });
    });
  });

  it('shows an error when the update endpoint fails', async () => {
    const user = userEvent.setup();
    setRoutes({
      '/api/periscope-chat-update': {
        status: 500,
        body: { error: 'Internal error' },
      },
    });

    render(
      <PeriscopeChatAnnotations
        rowId={1}
        calibrationQuality={null}
        regimeTag={null}
        onSaved={vi.fn()}
      />,
    );

    await user.click(screen.getByLabelText('5 stars'));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/internal error/i);
    });
  });

  it('renders filled stars matching calibrationQuality prop', () => {
    render(
      <PeriscopeChatAnnotations
        rowId={1}
        calibrationQuality={3}
        regimeTag={null}
        onSaved={vi.fn()}
      />,
    );

    // Each star button shows ★ when filled, ☆ when empty.
    const stars = screen.getAllByRole('radio');
    expect(stars[0]!.textContent).toBe('★');
    expect(stars[1]!.textContent).toBe('★');
    expect(stars[2]!.textContent).toBe('★');
    expect(stars[3]!.textContent).toBe('☆');
    expect(stars[4]!.textContent).toBe('☆');
  });
});

// ============================================================
// PeriscopeChatHistory: rows, filters, refresh and failure arms
// ============================================================

const APR30 = { date: '2026-04-30', total: 1, reads: 1, debriefs: 0 };
const APR29 = { date: '2026-04-29', total: 1, reads: 1, debriefs: 0 };
const APR30_OPTION = /Apr 30, 2026/;
const APR29_OPTION = /Apr 29, 2026/;
const LIST_URL = '/api/periscope-chat-list';

/** ISO timestamp `ms` before now (a negative `ms` lands in the future). */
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

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' });
}

function fetchUrls(): string[] {
  return (
    globalThis.fetch as unknown as ReturnType<typeof vi.fn>
  ).mock.calls.map((call) => String(call[0]));
}

interface HeldRequest {
  url: string;
  signal: AbortSignal | undefined;
  resolve: (res: Response) => void;
  reject: (reason: unknown) => void;
}

/**
 * A fetch whose requests wait until the test settles each one by hand.
 * `abort-aware` rejects a held request with an AbortError when its signal
 * aborts, as a real fetch does. `abort-ignoring` never does, so a response
 * can arrive for a request the component has already superseded.
 */
function holdFetch(mode: 'abort-aware' | 'abort-ignoring'): HeldRequest[] {
  const held: HeldRequest[] = [];
  globalThis.fetch = vi.fn(
    (url: RequestInfo, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const signal = init?.signal ?? undefined;
        held.push({ url: String(url), signal, resolve, reject });
        if (mode === 'abort-aware') {
          signal?.addEventListener('abort', () => reject(abortError()));
        }
      }),
  ) as unknown as typeof globalThis.fetch;
  return held;
}

/** Mount the panel on a held fetch and answer its dates request. */
async function mountWithHeldFetch(
  mode: 'abort-aware' | 'abort-ignoring',
): Promise<{ held: HeldRequest[]; user: UserEvent }> {
  const held = holdFetch(mode);
  const user = userEvent.setup();
  render(<PeriscopeChatHistory />);
  await act(async () => {
    held[0]!.resolve(jsonResponse({ dates: [APR30, APR29] }));
  });
  return { held, user };
}

/** Let every pending promise callback run, inside act. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function publishSubmitted(): void {
  act(() => {
    window.dispatchEvent(new Event('periscope:submitted'));
  });
}

async function pickDate(user: UserEvent, value: string, option: RegExp) {
  await screen.findByRole('option', { name: option });
  await user.selectOptions(screen.getByLabelText('Date'), value);
}

/** The cells of a row's right-hand meta group: [duration?, relative time, "#id"]. */
function metaCells(id: number): string[] {
  const idSpan = screen.getByText(`#${id}`);
  return Array.from(idSpan.parentElement?.children ?? []).map(
    (cell) => cell.textContent ?? '',
  );
}

/** The row's toggle button, found through its "#id" cell. */
function rowToggle(id: number): HTMLElement {
  const button = screen.getByText(`#${id}`).closest('button');
  if (!button) throw new Error(`no row toggle for #${id}`);
  return button;
}

function optionTexts(): string[] {
  return screen.getAllByRole('option').map((o) => o.textContent ?? '');
}

describe('<PeriscopeChatHistory /> row rendering', () => {
  async function renderRows(items: ListItem[]): Promise<UserEvent> {
    setStandardRoutes({
      dates: [{ ...APR30, total: items.length, reads: items.length }],
      rowsByDate: { '2026-04-30': items },
    });
    const user = userEvent.setup();
    render(<PeriscopeChatHistory />);
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await screen.findByText(`#${items[0]!.id}`);
    return user;
  }

  it('renders an em dash for a missing spot and the formatted number otherwise', async () => {
    await renderRows([
      makeListItem({ id: 2, spot: null }),
      makeListItem({ id: 1, spot: 7120 }),
    ]);

    const spots = screen
      .getAllByText('spot')
      .map((label) => label.nextElementSibling?.textContent);
    expect(spots).toEqual(['—', '7,120']);
  });

  it('labels capture times as just now, minutes, hours and days', async () => {
    await renderRows([
      makeListItem({ id: 14, captured_at: agoIso(10_000), duration_ms: null }),
      makeListItem({
        id: 13,
        captured_at: agoIso(5.5 * 60_000),
        duration_ms: null,
      }),
      makeListItem({
        id: 12,
        captured_at: agoIso(3.5 * 3_600_000),
        duration_ms: null,
      }),
      makeListItem({
        id: 11,
        captured_at: agoIso(2.5 * 86_400_000),
        duration_ms: null,
      }),
    ]);

    expect(metaCells(14)).toEqual(['just now', '#14']);
    expect(metaCells(13)).toEqual(['5m ago', '#13']);
    expect(metaCells(12)).toEqual(['3h ago', '#12']);
    expect(metaCells(11)).toEqual(['2d ago', '#11']);
  });

  it('shows the date, not "just now", for a capture time in the future', async () => {
    const future = agoIso(-2 * 3_600_000);
    await renderRows([
      makeListItem({ id: 15, captured_at: future, duration_ms: null }),
    ]);

    const expected = new Date(future).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
    });
    expect(metaCells(15)).toEqual([expected, '#15']);
  });

  it('shows an unparsable capture time as written, never "Invalid Date"', async () => {
    await renderRows([
      makeListItem({ id: 16, captured_at: 'garbage', duration_ms: null }),
    ]);

    expect(metaCells(16)).toEqual(['garbage', '#16']);
    expect(screen.queryByText(/invalid date/i)).not.toBeInTheDocument();
  });

  it('shows a duration only when it is positive, in seconds then minutes', async () => {
    const at = agoIso(10_000);
    await renderRows([
      makeListItem({ id: 25, captured_at: at, duration_ms: null }),
      makeListItem({ id: 24, captured_at: at, duration_ms: 0 }),
      makeListItem({ id: 23, captured_at: at, duration_ms: 4_500 }),
      makeListItem({ id: 22, captured_at: at, duration_ms: 125_000 }),
      makeListItem({ id: 21, captured_at: at, duration_ms: 60_000 }),
    ]);

    expect(metaCells(25)).toEqual(['just now', '#25']);
    expect(metaCells(24)).toEqual(['just now', '#24']);
    expect(metaCells(23)).toEqual(['5s', 'just now', '#23']);
    expect(metaCells(22)).toEqual(['2m 5s', 'just now', '#22']);
    expect(metaCells(21)).toEqual(['1m 0s', 'just now', '#21']);
  });

  it('shows an unparsable date in the dropdown as written', async () => {
    setStandardRoutes({
      dates: [{ date: 'not-a-date', total: 1, reads: 1, debriefs: 0 }],
      rowsByDate: {},
    });

    render(<PeriscopeChatHistory />);

    expect(
      await screen.findByRole('option', { name: 'not-a-date (1)' }),
    ).toBeInTheDocument();
  });

  it('styles a regime badge by its tag and falls back for an unknown tag', async () => {
    await renderRows([
      makeListItem({ id: 32, regime_tag: 'weirdo' }),
      makeListItem({ id: 31, regime_tag: 'pin' }),
    ]);

    expect(screen.getByText('pin')).toHaveClass(
      'bg-blue-900/40',
      'text-blue-300',
    );
    const unknown = screen.getByText('weirdo');
    expect(unknown).toHaveClass('bg-slate-800/60', 'text-slate-300');
    expect(unknown).not.toHaveClass('bg-blue-900/40');
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'gives the regime tag "%s" the fallback style, not an inherited property',
    async (tag) => {
      await renderRows([makeListItem({ id: 33, regime_tag: tag })]);

      const badge = screen.getByText(tag);
      expect(badge).toHaveClass('bg-slate-800/60', 'text-slate-300');
      expect(badge.className).not.toMatch(/native code|\[object/);
    },
  );

  it('tints a pre-trade row sky and labels its badge', async () => {
    await renderRows([makeListItem({ id: 41, mode: 'pre_trade' })]);

    const badge = screen.getByText('pre-trade');
    expect(badge).toHaveClass('bg-sky-900/50');
    expect(badge.closest('li')).toHaveClass('border-sky-900/30');
  });

  it('names the parent of a chained read and of a debrief', async () => {
    await renderRows([
      makeListItem({ id: 52, mode: 'debrief', parent_id: 3 }),
      makeListItem({ id: 51, mode: 'intraday', parent_id: 7 }),
    ]);

    expect(screen.getByText('↳ chained from #7')).toBeInTheDocument();
    expect(screen.getByText('↳ debrief of #3')).toBeInTheDocument();
  });
});

describe('<PeriscopeChatHistory /> filters and empty states', () => {
  it('shows the count for the active mode tab in each date option', async () => {
    setStandardRoutes({
      dates: [
        {
          date: '2026-04-30',
          total: 6,
          reads: 4,
          pre_trades: 3,
          intradays: 1,
          debriefs: 2,
        },
        { date: '2026-04-29', total: 1, reads: 1, debriefs: 0 },
      ],
      rowsByDate: {},
    });
    const user = userEvent.setup();
    render(<PeriscopeChatHistory />);
    await screen.findByRole('option', { name: APR30_OPTION });

    const counts = () =>
      optionTexts()
        .slice(1)
        .map((text) => /\((\d+)\)$/.exec(text)?.[1]);
    expect(counts()).toEqual(['6', '1']);
    await user.click(screen.getByRole('button', { name: 'Pre-Trade' }));
    expect(counts()).toEqual(['3', '0']);
    await user.click(screen.getByRole('button', { name: 'Mid-Day' }));
    expect(counts()).toEqual(['1', '0']);
    await user.click(screen.getByRole('button', { name: 'Review' }));
    expect(counts()).toEqual(['2', '0']);
    await user.click(screen.getByRole('button', { name: 'All' }));
    expect(counts()).toEqual(['6', '1']);
  });

  it('words the empty state by the active mode filter', async () => {
    setStandardRoutes({
      dates: [
        { date: '2026-04-30', total: 1, reads: 1, debriefs: 0 },
        { date: '2026-04-29', total: 1, reads: 0, debriefs: 1 },
        { date: '2026-04-28', total: 0, reads: 0, debriefs: 0 },
      ],
      rowsByDate: {
        '2026-04-30': [makeListItem({ id: 3, mode: 'intraday' })],
        '2026-04-29': [
          makeListItem({
            id: 2,
            mode: 'debrief',
            trading_date: '2026-04-29',
          }),
        ],
      },
    });
    const user = userEvent.setup();
    render(<PeriscopeChatHistory />);
    const datePicker = () => screen.getByLabelText('Date');

    await pickDate(user, '2026-04-30', APR30_OPTION);
    await screen.findByText('#3');
    await user.click(screen.getByRole('button', { name: 'Pre-Trade' }));
    expect(
      screen.getByText('No pre-trade reads for Apr 30.'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Review' }));
    expect(screen.getByText('No debriefs for Apr 30.')).toBeInTheDocument();

    await user.selectOptions(datePicker(), '2026-04-29');
    await screen.findByText('#2');
    await user.click(screen.getByRole('button', { name: 'Mid-Day' }));
    expect(
      screen.getByText('No intraday reads for Apr 29.'),
    ).toBeInTheDocument();

    await user.selectOptions(datePicker(), '2026-04-28');
    await user.click(screen.getByRole('button', { name: 'All' }));
    expect(await screen.findByText('No rows for Apr 28.')).toBeInTheDocument();
  });
});

describe('<PeriscopeChatHistory /> refresh event', () => {
  it('refetches the dates and the selected date with a cache-busting tick', async () => {
    let datesCalls = 0;
    let rowsCalls = 0;
    setRoutes({
      [`${LIST_URL}?dates=true`]: () => {
        datesCalls += 1;
        return {
          body: {
            dates: [
              {
                date: '2026-04-30',
                total: datesCalls,
                reads: datesCalls,
                debriefs: 0,
              },
            ],
          },
        };
      },
      [`${LIST_URL}?date=`]: () => {
        rowsCalls += 1;
        const first = makeListItem({ id: 1, prose_excerpt: 'First read.' });
        const fresh = makeListItem({ id: 2, prose_excerpt: 'Fresh read.' });
        return { body: { items: rowsCalls === 1 ? [first] : [fresh, first] } };
      },
    });
    const user = userEvent.setup();
    render(<PeriscopeChatHistory />);
    await pickDate(user, '2026-04-30', APR30_OPTION);
    expect(await screen.findByText('First read.')).toBeInTheDocument();
    expect(optionTexts()[1]).toMatch(/Apr 30, 2026 \(1\)$/);

    publishSubmitted();

    expect(await screen.findByText('Fresh read.')).toBeInTheDocument();
    expect(screen.getByText('First read.')).toBeInTheDocument();
    await waitFor(() => {
      expect(optionTexts()[1]).toMatch(/Apr 30, 2026 \(2\)$/);
    });
    expect(fetchUrls()).toEqual([
      `${LIST_URL}?dates=true`,
      `${LIST_URL}?date=2026-04-30&limit=100`,
      `${LIST_URL}?dates=true&_=1`,
      `${LIST_URL}?date=2026-04-30&limit=100&_=1`,
    ]);
  });
});

describe('<PeriscopeChatHistory /> row detail', () => {
  /** Routes for the list, a detail per row id, and optionally more. */
  function setRowRoutes(
    items: ListItem[],
    detailFor: (id: number) => unknown = (id) => ({ ...detailFixture, id }),
    extra: Parameters<typeof setRoutes>[0] = {},
  ) {
    setRoutes({
      [`${LIST_URL}?dates=true`]: {
        body: {
          dates: [{ ...APR30, total: items.length, reads: items.length }],
        },
      },
      [`${LIST_URL}?date=`]: { body: { items } },
      '/api/periscope-chat-detail': () => {
        const id = Number(/id=(\d+)/.exec(fetchUrls().at(-1) ?? '')?.[1]);
        return { body: detailFor(id) };
      },
      ...extra,
    });
  }

  async function renderRowsWithDetail(
    items: ListItem[],
    detailFor?: (id: number) => unknown,
    extra?: Parameters<typeof setRoutes>[0],
  ): Promise<UserEvent> {
    setRowRoutes(items, detailFor, extra);
    const user = userEvent.setup();
    render(<PeriscopeChatHistory />);
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await screen.findByText(`#${items[0]!.id}`);
    return user;
  }

  it('expands a row on click and collapses it on a second click', async () => {
    const user = await renderRowsWithDetail([makeListItem({ id: 5 })]);

    expect(rowToggle(5)).toHaveAttribute('aria-expanded', 'false');
    await user.click(rowToggle(5));
    expect(rowToggle(5)).toHaveAttribute('aria-expanded', 'true');
    expect(
      await screen.findByLabelText('Close detail view'),
    ).toBeInTheDocument();
    expect(fetchUrls()).toContain('/api/periscope-chat-detail?id=5');

    await user.click(rowToggle(5));
    expect(rowToggle(5)).toHaveAttribute('aria-expanded', 'false');
    expect(
      screen.queryByLabelText('Close detail view'),
    ).not.toBeInTheDocument();
  });

  it('collapses the row when its detail view is closed', async () => {
    const user = await renderRowsWithDetail([makeListItem({ id: 5 })]);
    await user.click(rowToggle(5));

    await user.click(await screen.findByLabelText('Close detail view'));

    expect(rowToggle(5)).toHaveAttribute('aria-expanded', 'false');
    expect(
      screen.queryByLabelText('Close detail view'),
    ).not.toBeInTheDocument();
  });

  it("opens the parent row from a debrief's detail view", async () => {
    const user = await renderRowsWithDetail(
      [
        makeListItem({ id: 5, mode: 'intraday' }),
        makeListItem({ id: 4, mode: 'debrief', parent_id: 5 }),
      ],
      (id) =>
        id === 4
          ? { ...detailFixture, id: 4, mode: 'debrief', parent_id: 5 }
          : { ...detailFixture, id },
    );
    await user.click(rowToggle(4));

    await user.click(await screen.findByText(/← parent #5/));

    await waitFor(() => {
      expect(rowToggle(5)).toHaveAttribute('aria-expanded', 'true');
    });
    expect(rowToggle(4)).toHaveAttribute('aria-expanded', 'false');
    expect(fetchUrls()).toContain('/api/periscope-chat-detail?id=5');
  });

  it('shows an annotation saved in the detail view on its row, without refetching the list', async () => {
    const user = await renderRowsWithDetail(
      [
        makeListItem({ id: 5, prose_excerpt: 'Row five.' }),
        makeListItem({ id: 4, prose_excerpt: 'Row four.' }),
      ],
      (id) => ({ ...detailFixture, id }),
      {
        '/api/periscope-chat-update': {
          body: { id: 4, calibration_quality: 4, regime_tag: 'trap' },
        },
      },
    );
    await user.click(rowToggle(4));

    await user.click(await screen.findByLabelText('4 stars'));

    const stars = await within(rowToggle(4)).findByRole('img', {
      name: 'calibration quality 4 of 5',
    });
    expect(stars).toHaveTextContent('★★★★');
    expect(within(rowToggle(4)).getByText('trap')).toHaveClass(
      'bg-red-900/40',
      'text-red-300',
    );
    expect(within(rowToggle(5)).queryByRole('img')).not.toBeInTheDocument();
    expect(within(rowToggle(5)).queryByText('trap')).not.toBeInTheDocument();
    expect(fetchUrls().filter((u) => u.startsWith(LIST_URL))).toHaveLength(2);
  });
});

describe('<PeriscopeChatHistory /> fetch failures and superseded requests', () => {
  it('ignores a failed response to a dates request the refresh event superseded', async () => {
    const held = holdFetch('abort-ignoring');
    render(<PeriscopeChatHistory />);
    expect(held.map((h) => h.url)).toEqual([`${LIST_URL}?dates=true`]);

    publishSubmitted();
    expect(held.map((h) => h.url)).toEqual([
      `${LIST_URL}?dates=true`,
      `${LIST_URL}?dates=true&_=1`,
    ]);
    expect(held[0]!.signal?.aborted).toBe(true);

    await act(async () => {
      held[0]!.resolve(jsonResponse({ error: 'late' }, 500));
      held[1]!.resolve(jsonResponse({ dates: [APR30] }));
    });
    await settle();

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(
      screen.getByRole('option', { name: APR30_OPTION }),
    ).toBeInTheDocument();
  });

  it('drops an OK dates response that lands after its request was superseded', async () => {
    const held = holdFetch('abort-ignoring');
    render(<PeriscopeChatHistory />);
    publishSubmitted();

    await act(async () => {
      held[1]!.resolve(jsonResponse({ dates: [APR29] }));
    });
    await settle();
    await act(async () => {
      held[0]!.resolve(jsonResponse({ dates: [APR30] }));
    });
    await settle();

    expect(
      screen.getByRole('option', { name: APR29_OPTION }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('option', { name: APR30_OPTION }),
    ).not.toBeInTheDocument();
  });

  it.each([
    [
      'the request rejects',
      () => Promise.reject(new TypeError('Failed to fetch')),
    ],
    ['the body is not JSON', () => Promise.resolve(unparsableResponse(200))],
  ])('shows "Failed to load dates" when %s', async (_label, respond) => {
    globalThis.fetch = vi.fn(respond) as unknown as typeof globalThis.fetch;

    render(<PeriscopeChatHistory />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Failed to load dates$/,
    );
    expect(
      screen.queryByText(/no saved analyses yet/i),
    ).not.toBeInTheDocument();
  });

  it('treats an AbortError on the dates request as a cancelled load, not a failure', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.reject(abortError()),
    ) as unknown as typeof globalThis.fetch;

    render(<PeriscopeChatHistory />);
    await settle();

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText(/no saved analyses yet/i)).toBeInTheDocument();
  });

  it.each([
    ['an error body', jsonResponse({ error: 'boom' }, 500), 'boom'],
    ['an unparsable body', unparsableResponse(502), 'HTTP 502'],
  ])(
    'shows the failure of a non-OK rows response with %s, with no empty state under it',
    async (_label, rowsResponse, message) => {
      globalThis.fetch = vi.fn(async (url: RequestInfo) =>
        String(url).includes('dates=true')
          ? jsonResponse({ dates: [APR30] })
          : rowsResponse,
      ) as unknown as typeof globalThis.fetch;
      const user = userEvent.setup();
      render(<PeriscopeChatHistory />);

      await pickDate(user, '2026-04-30', APR30_OPTION);

      expect(await screen.findByRole('alert')).toHaveTextContent(
        new RegExp(`^${message}$`),
      );
      expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
      expect(screen.queryByText(/^No rows for/)).not.toBeInTheDocument();
    },
  );

  it("clears the previous date's rows, and shows no empty state, when the next date fails to load", async () => {
    const fiveRows = Array.from({ length: 5 }, (_, i) =>
      makeListItem({ id: i + 1, prose_excerpt: `Read number ${i + 1}.` }),
    );
    globalThis.fetch = vi.fn(async (url: RequestInfo) => {
      const u = String(url);
      if (u.includes('dates=true')) {
        return jsonResponse({
          dates: [{ ...APR30, total: 5, reads: 5 }, APR29],
        });
      }
      if (u.includes('date=2026-04-29')) {
        return jsonResponse({ error: 'boom' }, 500);
      }
      return jsonResponse({ items: fiveRows });
    }) as unknown as typeof globalThis.fetch;
    const user = userEvent.setup();
    render(<PeriscopeChatHistory />);
    await pickDate(user, '2026-04-30', APR30_OPTION);
    expect(await screen.findByText('Read number 1.')).toBeInTheDocument();
    expect(screen.getByText('5 rows')).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Date'), '2026-04-29');

    expect(await screen.findByRole('alert')).toHaveTextContent(/^boom$/);
    expect(screen.queryAllByText(/Read number/)).toHaveLength(0);
    expect(screen.queryByText('5 rows')).not.toBeInTheDocument();
    expect(screen.queryByText('No rows for Apr 29.')).not.toBeInTheDocument();
  });

  it("keeps the same date's rows, under the alert, when a refresh of it fails", async () => {
    const rows = [
      makeListItem({ id: 2, prose_excerpt: 'Second read.' }),
      makeListItem({ id: 1, prose_excerpt: 'First read.' }),
    ];
    globalThis.fetch = vi.fn(async (url: RequestInfo) => {
      const u = String(url);
      if (u.includes('dates=true')) {
        return jsonResponse({ dates: [{ ...APR30, total: 2, reads: 2 }] });
      }
      if (u.includes('&_=1')) return jsonResponse({ error: 'boom' }, 500);
      return jsonResponse({ items: rows });
    }) as unknown as typeof globalThis.fetch;
    const user = userEvent.setup();
    render(<PeriscopeChatHistory />);
    await pickDate(user, '2026-04-30', APR30_OPTION);
    expect(await screen.findByText('First read.')).toBeInTheDocument();
    expect(screen.getByText('2 rows')).toBeInTheDocument();

    publishSubmitted();

    expect(await screen.findByRole('alert')).toHaveTextContent(/^boom$/);
    expect(screen.getByText('First read.')).toBeInTheDocument();
    expect(screen.getByText('Second read.')).toBeInTheDocument();
    expect(screen.getByText('2 rows')).toBeInTheDocument();
    expect(screen.queryByText('No rows for Apr 30.')).not.toBeInTheDocument();
  });

  it("leaves an expanded row's detail open, under the alert, when a refresh of its date fails", async () => {
    globalThis.fetch = vi.fn(async (url: RequestInfo) => {
      const u = String(url);
      if (u.includes('dates=true')) return jsonResponse({ dates: [APR30] });
      if (u.includes('/api/periscope-chat-detail')) {
        return jsonResponse({ ...detailFixture, id: 1 });
      }
      if (u.includes('&_=1')) return jsonResponse({ error: 'boom' }, 500);
      return jsonResponse({
        items: [makeListItem({ id: 1, prose_excerpt: 'First read.' })],
      });
    }) as unknown as typeof globalThis.fetch;
    const user = userEvent.setup();
    render(<PeriscopeChatHistory />);
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await screen.findByText('First read.');
    await user.click(rowToggle(1));
    expect(await screen.findByText(/pin day at 7120/i)).toBeInTheDocument();

    publishSubmitted();

    expect(await screen.findByRole('alert')).toHaveTextContent(/^boom$/);
    expect(rowToggle(1)).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Close detail view')).toBeInTheDocument();
    expect(screen.getByText(/pin day at 7120/i)).toBeInTheDocument();
    expect(
      fetchUrls().filter((u) => u.includes('/api/periscope-chat-detail')),
    ).toHaveLength(1);
  });

  it('clears the rows alert when "Select a date..." is chosen after a failed fetch', async () => {
    globalThis.fetch = vi.fn(async (url: RequestInfo) =>
      String(url).includes('dates=true')
        ? jsonResponse({ dates: [APR30] })
        : jsonResponse({ error: 'boom' }, 500),
    ) as unknown as typeof globalThis.fetch;
    const user = userEvent.setup();
    render(<PeriscopeChatHistory />);
    await pickDate(user, '2026-04-30', APR30_OPTION);
    expect(await screen.findByRole('alert')).toHaveTextContent(/^boom$/);

    await user.selectOptions(screen.getByLabelText('Date'), '');

    expect(screen.getByLabelText('Date')).toHaveValue('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it("shows none of the previous date's rows under the new date's Loading… until its own rows arrive", async () => {
    const { held, user } = await mountWithHeldFetch('abort-aware');
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => {
      held[1]!.resolve(
        jsonResponse({
          items: [makeListItem({ id: 1, prose_excerpt: 'Row from the 30th.' })],
        }),
      );
    });
    expect(await screen.findByText('Row from the 30th.')).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Date'), '2026-04-29');
    await waitFor(() => expect(held).toHaveLength(3));

    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByText('Row from the 30th.')).not.toBeInTheDocument();

    await act(async () => {
      held[2]!.resolve(
        jsonResponse({
          items: [makeListItem({ id: 2, prose_excerpt: 'Row from the 29th.' })],
        }),
      );
    });

    expect(await screen.findByText('Row from the 29th.')).toBeInTheDocument();
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
    expect(screen.queryByText('Row from the 30th.')).not.toBeInTheDocument();
  });

  it.each([
    [
      'a date whose rows failed to load',
      async (user: UserEvent, held: HeldRequest[]) => {
        await user.selectOptions(screen.getByLabelText('Date'), '2026-04-29');
        await waitFor(() => expect(held).toHaveLength(3));
        await act(async () => {
          held[2]!.reject(new Error('boom'));
        });
        expect(await screen.findByRole('alert')).toHaveTextContent(/^boom$/);
      },
      4,
    ],
    [
      'the unselected option',
      async (user: UserEvent) => {
        await user.selectOptions(screen.getByLabelText('Date'), '');
      },
      3,
    ],
    [
      'a date whose rows are still loading',
      async (user: UserEvent, held: HeldRequest[]) => {
        await user.selectOptions(screen.getByLabelText('Date'), '2026-04-29');
        await waitFor(() => expect(held).toHaveLength(3));
      },
      4,
    ],
  ])(
    "does not show a date's old rows again while it reloads, after leaving it for %s",
    async (_label, leave, requestsAfterReturn) => {
      const { held, user } = await mountWithHeldFetch('abort-aware');
      await pickDate(user, '2026-04-30', APR30_OPTION);
      await waitFor(() => expect(held).toHaveLength(2));
      await act(async () => {
        held[1]!.resolve(
          jsonResponse({
            items: [
              makeListItem({ id: 1, prose_excerpt: 'Row from the 30th.' }),
            ],
          }),
        );
      });
      expect(await screen.findByText('Row from the 30th.')).toBeInTheDocument();
      await leave(user, held);

      await user.selectOptions(screen.getByLabelText('Date'), '2026-04-30');
      await waitFor(() => expect(held).toHaveLength(requestsAfterReturn));

      expect(screen.getByText('Loading…')).toBeInTheDocument();
      expect(screen.queryByText('Row from the 30th.')).not.toBeInTheDocument();

      await act(async () => {
        held[requestsAfterReturn - 1]!.resolve(
          jsonResponse({
            items: [
              makeListItem({ id: 1, prose_excerpt: 'Row from the 30th.' }),
            ],
          }),
        );
      });
      expect(await screen.findByText('Row from the 30th.')).toBeInTheDocument();
    },
  );

  it('hides the row count while rows load, on a first load and on a date switch', async () => {
    const { held, user } = await mountWithHeldFetch('abort-aware');
    const rowCount = () => screen.queryByText(/^\d+ rows$|^showing /);
    const rows = (ids: number[]) =>
      jsonResponse({
        items: ids.map((id) =>
          makeListItem({ id, prose_excerpt: `Row ${id}.` }),
        ),
      });
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await waitFor(() => expect(held).toHaveLength(2));
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(rowCount()).not.toBeInTheDocument();

    await act(async () => {
      held[1]!.resolve(rows([1, 2]));
    });
    expect(await screen.findByText('2 rows')).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Date'), '2026-04-29');
    await waitFor(() => expect(held).toHaveLength(3));
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(rowCount()).not.toBeInTheDocument();

    await act(async () => {
      held[2]!.resolve(rows([3, 4, 5]));
    });
    expect(await screen.findByText('3 rows')).toBeInTheDocument();
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
  });

  it('keeps the row count up while a refresh of the same date reloads', async () => {
    const { held, user } = await mountWithHeldFetch('abort-aware');
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => {
      held[1]!.resolve(
        jsonResponse({
          items: [
            makeListItem({ id: 1, prose_excerpt: 'Row 1.' }),
            makeListItem({ id: 2, prose_excerpt: 'Row 2.' }),
          ],
        }),
      );
    });
    expect(await screen.findByText('2 rows')).toBeInTheDocument();

    publishSubmitted();
    // The dates and the rows both refetch, and neither has answered.
    await waitFor(() => expect(held).toHaveLength(4));

    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(screen.getByText('2 rows')).toBeInTheDocument();
    expect(screen.getByText('Row 1.')).toBeInTheDocument();
  });

  it('never renders "0 rows" or the empty state for a date before its rows arrive', async () => {
    const { held, user } = await mountWithHeldFetch('abort-aware');
    // Every node the panel adds to the page, kept so a one-commit flash
    // (the render between the date change and its effect) cannot go unseen:
    // the page settles before the test reads it.
    const added: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        record.addedNodes.forEach((node) => added.push(node.textContent ?? ''));
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });

    await pickDate(user, '2026-04-30', APR30_OPTION);
    await waitFor(() => expect(held).toHaveLength(2));
    await settle();
    observer.disconnect();

    expect(screen.getByText('Loading…')).toBeInTheDocument();
    const painted = added.join('|');
    expect(painted).not.toMatch(/\b0 rows\b/);
    expect(painted).not.toMatch(/No rows for/);
  });

  it("drops a failed date's error in the commit that changes the date", async () => {
    const held = holdFetch('abort-aware');
    const user = userEvent.setup();
    // Whether an alert is on the page as each commit leaves it. The date
    // change's own effect clears the error one commit later, so only a reset
    // made in the change handler keeps the alert off every commit after it.
    const alertAtCommit: boolean[] = [];
    render(
      <Profiler
        id="periscope-history"
        onRender={() =>
          alertAtCommit.push(document.querySelector('[role="alert"]') != null)
        }
      >
        <PeriscopeChatHistory />
      </Profiler>,
    );
    await act(async () => {
      held[0]!.resolve(jsonResponse({ dates: [APR30, APR29] }));
    });
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => {
      held[1]!.reject(new Error('boom'));
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(/^boom$/);

    alertAtCommit.length = 0;
    await user.selectOptions(screen.getByLabelText('Date'), '2026-04-29');
    await waitFor(() => expect(held).toHaveLength(3));

    expect(alertAtCommit.length).toBeGreaterThan(0);
    expect(alertAtCommit).not.toContain(true);
  });

  it('says "1 row" for a single row', async () => {
    setStandardRoutes({
      dates: [{ ...APR30, total: 1, reads: 1 }],
      rowsByDate: { '2026-04-30': [makeListItem({ id: 1 })] },
    });
    const user = userEvent.setup();
    render(<PeriscopeChatHistory />);
    await pickDate(user, '2026-04-30', APR30_OPTION);

    expect(await screen.findByText('1 row')).toBeInTheDocument();
    expect(screen.queryByText('1 rows')).not.toBeInTheDocument();
  });

  it('drops "Loading…" when "Select a date..." is chosen while the rows are still loading', async () => {
    const { held, user } = await mountWithHeldFetch('abort-aware');
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await waitFor(() => expect(held).toHaveLength(2));
    expect(screen.getByText('Loading…')).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Date'), '');
    await settle();

    expect(screen.getByLabelText('Date')).toHaveValue('');
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/^No rows for/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^\d+ rows$/)).not.toBeInTheDocument();
  });

  it.each([
    [
      'OK',
      (request: HeldRequest) =>
        request.resolve(
          jsonResponse({
            items: [makeListItem({ id: 1, prose_excerpt: 'Late row.' })],
          }),
        ),
    ],
    ['failing', (request: HeldRequest) => request.reject(new Error('late'))],
  ])(
    'leaves the no-date screen empty when a late %s response arrives for the deselected date',
    async (_label, settleRequest) => {
      const { held, user } = await mountWithHeldFetch('abort-ignoring');
      await pickDate(user, '2026-04-30', APR30_OPTION);
      await waitFor(() => expect(held).toHaveLength(2));
      await user.selectOptions(screen.getByLabelText('Date'), '');

      await act(async () => {
        settleRequest(held[1]!);
      });
      await settle();

      expect(screen.queryByText('Late row.')).not.toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
      expect(screen.queryByText(/^No rows for/)).not.toBeInTheDocument();
    },
  );

  it('collapses an expanded row, and does not reopen it, when the picker goes back to unselected and to the date again', async () => {
    globalThis.fetch = vi.fn(async (url: RequestInfo) => {
      const u = String(url);
      if (u.includes('dates=true')) return jsonResponse({ dates: [APR30] });
      if (u.includes('/api/periscope-chat-detail')) {
        return jsonResponse({ ...detailFixture, id: 1 });
      }
      return jsonResponse({
        items: [makeListItem({ id: 1, prose_excerpt: 'First read.' })],
      });
    }) as unknown as typeof globalThis.fetch;
    const user = userEvent.setup();
    render(<PeriscopeChatHistory />);
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await screen.findByText('First read.');
    await user.click(rowToggle(1));
    expect(await screen.findByText(/pin day at 7120/i)).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Date'), '');

    expect(screen.queryByText('First read.')).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText('Close detail view'),
    ).not.toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Date'), '2026-04-30');
    await screen.findByText('First read.');

    expect(rowToggle(1)).toHaveAttribute('aria-expanded', 'false');
    expect(
      screen.queryByLabelText('Close detail view'),
    ).not.toBeInTheDocument();
  });

  it("keeps the newer date's rows when a superseded rows request fails", async () => {
    const { held, user } = await mountWithHeldFetch('abort-ignoring');
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await user.selectOptions(screen.getByLabelText('Date'), '2026-04-29');
    await waitFor(() => expect(held).toHaveLength(3));
    await act(async () => {
      held[2]!.resolve(
        jsonResponse({
          items: [makeListItem({ id: 2, prose_excerpt: 'Row from the 29th.' })],
        }),
      );
    });
    expect(await screen.findByText('Row from the 29th.')).toBeInTheDocument();

    await act(async () => {
      held[1]!.reject(new Error('late failure'));
    });
    await settle();

    expect(screen.getByText('Row from the 29th.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('hides the row count under the alert when a failed fetch leaves no rows', async () => {
    globalThis.fetch = vi.fn(async (url: RequestInfo) =>
      String(url).includes('dates=true')
        ? jsonResponse({ dates: [APR30] })
        : jsonResponse({ error: 'boom' }, 500),
    ) as unknown as typeof globalThis.fetch;
    const user = userEvent.setup();
    render(<PeriscopeChatHistory />);

    await pickDate(user, '2026-04-30', APR30_OPTION);

    expect(await screen.findByRole('alert')).toHaveTextContent(/^boom$/);
    expect(screen.queryByText(/^\d+ rows$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^showing /)).not.toBeInTheDocument();
  });

  it('shows only the rows of the date selected last, whichever response lands first', async () => {
    const { held, user } = await mountWithHeldFetch('abort-ignoring');
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await user.selectOptions(screen.getByLabelText('Date'), '2026-04-29');
    await waitFor(() => {
      expect(held.map((h) => h.url)).toEqual([
        `${LIST_URL}?dates=true`,
        `${LIST_URL}?date=2026-04-30&limit=100`,
        `${LIST_URL}?date=2026-04-29&limit=100`,
      ]);
    });

    await act(async () => {
      held[2]!.resolve(
        jsonResponse({
          items: [makeListItem({ id: 2, prose_excerpt: 'Row from the 29th.' })],
        }),
      );
    });
    await settle();
    await act(async () => {
      held[1]!.resolve(
        jsonResponse({
          items: [makeListItem({ id: 1, prose_excerpt: 'Row from the 30th.' })],
        }),
      );
    });
    await settle();

    expect(screen.getByText('Row from the 29th.')).toBeInTheDocument();
    expect(screen.queryByText('Row from the 30th.')).not.toBeInTheDocument();
  });

  it('keeps "Loading…" up when a superseded rows request aborts, until the newer one lands', async () => {
    const { held, user } = await mountWithHeldFetch('abort-aware');
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await user.selectOptions(screen.getByLabelText('Date'), '2026-04-29');
    await waitFor(() => expect(held).toHaveLength(3));
    expect(held[1]!.signal?.aborted).toBe(true);
    await settle();

    expect(screen.getByText('Loading…')).toBeInTheDocument();

    await act(async () => {
      held[2]!.resolve(
        jsonResponse({
          items: [makeListItem({ id: 2, prose_excerpt: 'Row from the 29th.' })],
        }),
      );
    });

    expect(await screen.findByText('Row from the 29th.')).toBeInTheDocument();
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
  });

  it.each([
    ['an Error', new Error('Failed to fetch'), 'Failed to fetch'],
    ['a value that is not an Error', 'boom', 'Failed to load'],
  ])(
    'shows an alert when the rows request rejects with %s',
    async (_label, reason, message) => {
      const { held, user } = await mountWithHeldFetch('abort-aware');
      await pickDate(user, '2026-04-30', APR30_OPTION);
      await waitFor(() => expect(held).toHaveLength(2));

      await act(async () => {
        held[1]!.reject(reason);
      });

      expect(await screen.findByRole('alert')).toHaveTextContent(
        new RegExp(`^${message}$`),
      );
      expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
    },
  );

  it('shows no alert when the rows request rejects with an AbortError', async () => {
    const { held, user } = await mountWithHeldFetch('abort-aware');
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await waitFor(() => expect(held).toHaveLength(2));

    await act(async () => {
      held[1]!.reject(abortError());
    });
    await settle();

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
  });
});

// ============================================================
// PeriscopeChatHistory: a 2xx body that is not the documented shape
// ============================================================

describe('<PeriscopeChatHistory /> malformed 2xx bodies', () => {
  /** The one report a rejected body sends: its message and its context. */
  function reported(): {
    message: string;
    context: { issues: string[]; issueCount: number; date?: string };
  } {
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
    const [error, options] = vi.mocked(captureUnlessAuth).mock.calls[0]!;
    return {
      message: (error as Error).message,
      context: (
        options as {
          contexts: {
            periscopeChatHistory: {
              issues: string[];
              issueCount: number;
              date?: string;
            };
          };
        }
      ).contexts.periscopeChatHistory,
    };
  }

  it.each([
    { name: 'no dates key', body: {}, firstIssue: /^dates:/, count: 1 },
    {
      name: 'a dates value that is not an array',
      body: { dates: 'nope' },
      firstIssue: /^dates:/,
      count: 1,
    },
    {
      // The dropdown reads `total` for its counts.
      name: 'a date missing its counts',
      body: { dates: [{ date: '2026-04-30' }] },
      firstIssue: /^dates\.0\./,
      count: 2,
    },
    { name: 'a null body', body: null, firstIssue: /^\(root\):/, count: 1 },
  ])(
    'rejects an OK dates response with $name: alert, an empty picker, one report',
    async ({ body, firstIssue, count }) => {
      const held = holdFetch('abort-aware');
      render(<PeriscopeChatHistory />);

      await act(async () => {
        held[0]!.resolve(jsonResponse(body));
      });

      expect(screen.getByRole('alert').textContent).toBe(
        'invalid response shape',
      );
      expect(optionTexts()).toEqual(['Select a date...']);
      const { message, context } = reported();
      expect(message).toBe(
        'periscope-chat-list dates response failed schema validation',
      );
      expect(context.issueCount).toBe(count);
      expect(context.issues).toHaveLength(count);
      expect(context.issues[0]).toMatch(firstIssue);
    },
  );

  it('keeps the dates already shown when a refresh comes back malformed', async () => {
    const { held } = await mountWithHeldFetch('abort-aware');
    expect(optionTexts()).toHaveLength(3);

    publishSubmitted();
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => {
      held[1]!.resolve(jsonResponse({}));
    });

    expect(screen.getByRole('alert').textContent).toBe(
      'invalid response shape',
    );
    expect(optionTexts()).toHaveLength(3);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a failed', () => jsonResponse({ error: 'boom' }, 500)],
    ['a malformed', () => jsonResponse({})],
  ])(
    'clears the dates alert when a refresh after %s dates response succeeds',
    async (_label, firstResponse) => {
      const held = holdFetch('abort-aware');
      render(<PeriscopeChatHistory />);
      await act(async () => {
        held[0]!.resolve(firstResponse());
      });
      expect(screen.getByRole('alert')).toBeInTheDocument();

      publishSubmitted();
      await act(async () => {
        held[1]!.resolve(jsonResponse({ dates: [APR30] }));
      });

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(
        screen.getByRole('option', { name: APR30_OPTION }),
      ).toBeInTheDocument();
    },
  );

  it('ignores a malformed dates response to a request the refresh event superseded, without a report', async () => {
    const held = holdFetch('abort-ignoring');
    render(<PeriscopeChatHistory />);
    publishSubmitted();
    expect(held[0]!.signal?.aborted).toBe(true);

    await act(async () => {
      held[1]!.resolve(jsonResponse({ dates: [APR30] }));
      held[0]!.resolve(jsonResponse({}));
    });
    await settle();

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(
      screen.getByRole('option', { name: APR30_OPTION }),
    ).toBeInTheDocument();
    expect(captureUnlessAuth).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'no items key', body: {}, firstIssue: /^items:/, count: 1 },
    {
      name: 'an items value that is not an array',
      body: { items: 'nope' },
      firstIssue: /^items:/,
      count: 1,
    },
    {
      name: 'a row missing its fields',
      body: { items: [{ id: 1 }] },
      firstIssue: /^items\.0\./,
      count: 11,
    },
    {
      // The row picks its tint and badge from the mode.
      name: 'a row with an unknown mode',
      body: { items: [{ ...makeListItem(), mode: 'weird' }] },
      firstIssue: /^items\.0\.mode:/,
      count: 1,
    },
    { name: 'a null body', body: null, firstIssue: /^\(root\):/, count: 1 },
  ])(
    'rejects an OK rows response with $name: alert, no rows or count, one report',
    async ({ body, firstIssue, count }) => {
      const { held, user } = await mountWithHeldFetch('abort-aware');
      await pickDate(user, '2026-04-30', APR30_OPTION);
      await waitFor(() => expect(held).toHaveLength(2));

      await act(async () => {
        held[1]!.resolve(jsonResponse(body));
      });

      expect(screen.getByRole('alert').textContent).toBe(
        'invalid response shape',
      );
      expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
      expect(screen.queryByText(/^\d+ rows?$/)).not.toBeInTheDocument();
      expect(screen.queryByText(/^No rows for/)).not.toBeInTheDocument();
      expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
      const { message, context } = reported();
      expect(message).toBe(
        'periscope-chat-list rows response failed schema validation',
      );
      expect(context.date).toBe('2026-04-30');
      expect(context.issueCount).toBe(count);
      expect(context.issues).toHaveLength(count);
      expect(context.issues[0]).toMatch(firstIssue);
    },
  );

  it("keeps the same date's rows, under the alert, when a refresh of it comes back malformed", async () => {
    const { held, user } = await mountWithHeldFetch('abort-aware');
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => {
      held[1]!.resolve(
        jsonResponse({
          items: [
            makeListItem({ id: 1, prose_excerpt: 'Row from the 30th.' }),
            makeListItem({ id: 2, prose_excerpt: 'Another from the 30th.' }),
          ],
        }),
      );
    });
    expect(await screen.findByText('2 rows')).toBeInTheDocument();

    publishSubmitted();
    await waitFor(() => expect(held).toHaveLength(4));
    await act(async () => {
      held[2]!.resolve(jsonResponse({ dates: [APR30, APR29] }));
      held[3]!.resolve(jsonResponse({}));
    });

    expect(screen.getByRole('alert').textContent).toBe(
      'invalid response shape',
    );
    expect(screen.getByText('Row from the 30th.')).toBeInTheDocument();
    expect(screen.getByText('Another from the 30th.')).toBeInTheDocument();
    expect(screen.getByText('2 rows')).toBeInTheDocument();
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
  });

  it('ignores a malformed rows response to a date the picker has left, without a report', async () => {
    const { held, user } = await mountWithHeldFetch('abort-ignoring');
    await pickDate(user, '2026-04-30', APR30_OPTION);
    await user.selectOptions(screen.getByLabelText('Date'), '2026-04-29');
    await waitFor(() => expect(held).toHaveLength(3));
    await act(async () => {
      held[2]!.resolve(
        jsonResponse({
          items: [makeListItem({ id: 2, prose_excerpt: 'Row from the 29th.' })],
        }),
      );
    });
    expect(await screen.findByText('Row from the 29th.')).toBeInTheDocument();

    await act(async () => {
      held[1]!.resolve(jsonResponse({}));
    });
    await settle();

    expect(screen.getByText('Row from the 29th.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(captureUnlessAuth).not.toHaveBeenCalled();
  });
});
