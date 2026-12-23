import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readProblemOf } from '../lib/review.mjs';
import { emptyCounters } from '../lib/transcripts.mjs';

// readProblemOf: was anything read at all? A week with every count at zero looks the same whether nothing went wrong
// or nothing was read, so this is the check that tells them apart.

const WINDOWS = {
  current: { start: 1000, end: 2000 },
  previous: { start: 0, end: 1000 },
};
const run = (...times) => ({ events: times.map((ts) => ({ ts })) });
const counters = (understood, unknown = 0, ignored = 0) => ({
  ...emptyCounters(),
  understood,
  unknownTypes: unknown ? { odd: unknown } : {},
  ignored: ignored ? { mode: ignored } : {},
});
const NO_SESSION =
  'No session in this window was read: either nothing ran, or the transcripts could not be read.';
const TAIL = 'Do not read this as a quiet week.';

test('a run with an event in the current window has no read problem', () => {
  assert.equal(
    readProblemOf({
      runs: [run(1500)],
      windows: WINDOWS,
      counters: counters(10),
    }),
    null,
  );
  assert.equal(
    readProblemOf({
      runs: [run(5000, 1000)],
      windows: WINDOWS,
      counters: counters(10),
    }),
    null,
    'the window starts at 1000, inclusive',
  );
});

test('no run, or only events outside the current window, is a read problem, in the words the owner asked for', () => {
  assert.equal(
    readProblemOf({ runs: [], windows: WINDOWS, counters: counters(0) }),
    `${NO_SESSION} ${TAIL}`,
  );
  assert.equal(
    readProblemOf({
      runs: [run(500, 999)],
      windows: WINDOWS,
      counters: counters(10),
    }),
    `${NO_SESSION} ${TAIL}`,
    'only the previous window had events',
  );
  assert.equal(
    readProblemOf({
      runs: [run(2000, 3000)],
      windows: WINDOWS,
      counters: counters(10),
    }),
    `${NO_SESSION} ${TAIL}`,
    'the window ends at 2000, exclusive',
  );
  assert.equal(
    readProblemOf({
      runs: [{ events: [] }],
      windows: WINDOWS,
      counters: counters(10),
    }),
    `${NO_SESSION} ${TAIL}`,
  );
});

test('unknown records only raise the alarm when they outnumber the understood ones, and the line names both counts', () => {
  const runs = [run(1500)];
  assert.equal(
    readProblemOf({ runs, windows: WINDOWS, counters: counters(10, 10) }),
    null,
    'equal is not outnumbering',
  );
  assert.equal(
    readProblemOf({ runs, windows: WINDOWS, counters: counters(10, 1) }),
    null,
    'the usual few unknown types',
  );
  assert.equal(
    readProblemOf({ runs, windows: WINDOWS, counters: counters(10, 11) }),
    `Records of types this reader does not know outnumber the ones it does (11 unknown, 10 understood): the transcript format may have changed. ${TAIL}`,
  );
  // Ignored record types are understood too: they are known, just not needed.
  assert.equal(
    readProblemOf({ runs, windows: WINDOWS, counters: counters(2, 11, 9) }),
    null,
    '2 parsed + 9 ignored = 11 understood against 11 unknown',
  );
  assert.match(
    readProblemOf({ runs, windows: WINDOWS, counters: counters(2, 12, 9) }),
    /\(12 unknown, 11 understood\)/,
  );
});

test('both problems at once are one line with the closing sentence once', () => {
  const text = readProblemOf({
    runs: [],
    windows: WINDOWS,
    counters: counters(0, 500),
  });
  assert.equal(
    text,
    `${NO_SESSION} Records of types this reader does not know outnumber the ones it does (500 unknown, 0 understood): the transcript format may have changed. ${TAIL}`,
  );
  assert.equal(text.split(TAIL).length, 2, 'the closing sentence appears once');
});
