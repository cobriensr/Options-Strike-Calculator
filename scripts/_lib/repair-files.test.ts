// @vitest-environment node

/**
 * The file, date and undo-status helpers the repair tools share
 * (./repair-files.ts), which used to be copied into each tool. Every test uses
 * a temporary folder or none; a relative path is resolved against a spied
 * `process.cwd`, as cone-levels-repair-pglite.test.ts does, so nothing lands in
 * the repo. No test connects to a database.
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  DateText,
  checkDate,
  coversManyDates,
  exitCodeOfUndo,
  readFileAs,
  scopeLabel,
  writeNewFile,
  writeNewFileAt,
} from './repair-files.js';

const NOW = new Date('2026-12-14T09:08:07.123Z');
/** `NOW` as a file name carries it: the ISO time, ':' as '-'. */
const STAMP = '2026-12-14T09-08-07.123Z';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'repair-files-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

// ── writeNewFile ────────────────────────────────────────────────────────────

describe('writeNewFile', () => {
  it('creates a missing folder, however deep, and writes the payload as JSON', () => {
    const folder = join(dir, 'a', 'b');

    const file = writeNewFile(folder, 'dry-run', 'all', { rows: [1, 2] }, NOW);

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ rows: [1, 2] });
  });

  it('names the file <prefix>-<scope>-<ISO time with ":" as "-">.json', () => {
    const file = writeNewFile(dir, 'backup', '2026-11-24', {}, NOW);

    expect(file).toBe(join(dir, `backup-2026-11-24-${STAMP}.json`));
    expect(existsSync(file)).toBe(true);
  });

  it('returns an absolute path for a relative folder, and writes there', () => {
    vi.spyOn(process, 'cwd').mockReturnValue(dir);

    const file = writeNewFile('plans', 'dry-run', 'all', { ok: true }, NOW);

    expect(isAbsolute(file)).toBe(true);
    expect(file).toBe(join(dir, 'plans', `dry-run-all-${STAMP}.json`));
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ok: true });
  });

  it('refuses to overwrite a file, names it, and leaves its content untouched', () => {
    const file = writeNewFile(dir, 'backup', 'all', { run: 1 }, NOW);
    const before = readFileSync(file, 'utf8');
    let caught: unknown;

    try {
      writeNewFile(dir, 'backup', 'all', { run: 2 }, NOW);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error.message).toBe(
      `Refusing to overwrite ${file}. Nothing was written to the database.`,
    );
    expect((error.cause as NodeJS.ErrnoException).code).toBe('EEXIST');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('rethrows any other write error as it is', () => {
    // A path separator in the scope names a folder that does not exist: the
    // write fails with ENOENT, not EEXIST.
    let caught: unknown;

    try {
      writeNewFile(dir, 'backup', 'no-such-folder/all', {}, NOW);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect((caught as Error).message).not.toContain('Refusing to overwrite');
  });
});

// ── writeNewFileAt ──────────────────────────────────────────────────────────

describe('writeNewFileAt', () => {
  it('writes the payload at exactly the path named, creating its folder, and returns it absolute', () => {
    vi.spyOn(process, 'cwd').mockReturnValue(dir);

    const file = writeNewFileAt('a/b/plan.json', { rows: [1] });

    expect(file).toBe(join(dir, 'a', 'b', 'plan.json'));
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ rows: [1] });
  });

  it('refuses to overwrite a file, names it, and leaves its content untouched', () => {
    const file = join(dir, 'backup.json');
    writeNewFileAt(file, { run: 1 });
    let caught: unknown;

    try {
      writeNewFileAt(file, { run: 2 });
    } catch (err) {
      caught = err;
    }

    expect((caught as Error).message).toBe(
      `Refusing to overwrite ${file}. Nothing was written to the database.`,
    );
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ run: 1 });
  });
});

// ── readFileAs ──────────────────────────────────────────────────────────────

describe('readFileAs', () => {
  const Schema = z.strictObject({ date: z.string(), n: z.number() });

  it('parses a valid file through the schema', () => {
    const file = join(dir, 'ok.json');
    writeFileSync(file, JSON.stringify({ date: '2026-11-24', n: 3 }));

    expect(readFileAs(file, Schema, 'dry-run plan')).toEqual({
      date: '2026-11-24',
      n: 3,
    });
  });

  it('reads a relative path from the working directory', () => {
    writeFileSync(join(dir, 'ok.json'), JSON.stringify({ date: 'x', n: 1 }));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);

    expect(readFileAs('ok.json', Schema, 'plan')).toEqual({ date: 'x', n: 1 });
  });

  it('says the file is not one this script wrote, naming its absolute path and what, with the JSON error as the cause', () => {
    const file = join(dir, 'broken.json');
    writeFileSync(file, '{"date": ');
    let caught: unknown;

    try {
      readFileAs(file, Schema, 'backup');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message.startsWith(file)).toBe(true);
    expect((caught as Error).message).toContain(
      `${file} is not a backup this script wrote: `,
    );
    expect((caught as Error).cause).toBeInstanceOf(SyntaxError);
  });

  it('says the same for a schema miss, with the schema error as the cause', () => {
    const file = join(dir, 'wrong.json');
    writeFileSync(file, JSON.stringify({ date: '2026-11-24', n: 'three' }));
    let caught: unknown;

    try {
      readFileAs(file, Schema, 'dry-run plan');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(
      `${file} is not a dry-run plan this script wrote: `,
    );
    expect((caught as Error).cause).toBeInstanceOf(z.ZodError);
  });

  it('names the absolute path of a relative file that is missing', () => {
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    let caught: unknown;

    try {
      readFileAs('gone.json', Schema, 'undo file');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(
      `${resolve(dir, 'gone.json')} is not a undo file this script wrote: `,
    );
    expect(((caught as Error).cause as NodeJS.ErrnoException).code).toBe(
      'ENOENT',
    );
  });
});

// ── checkDate and DateText ──────────────────────────────────────────────────

describe('checkDate', () => {
  it.each([
    ['a missing value', undefined, '--date needs a value'],
    ['an empty value', '', '--date must be a real date, YYYY-MM-DD (got "")'],
    ['the next flag', '--since', '--date needs a value'],
    [
      'a day the month does not have',
      '2026-02-30',
      '--date must be a real date, YYYY-MM-DD (got "2026-02-30")',
    ],
    [
      'a leap day in a year that has none',
      '2027-02-29',
      '--date must be a real date, YYYY-MM-DD (got "2027-02-29")',
    ],
    [
      'a month and day that are not two digits',
      '2026-2-01',
      '--date must be a real date, YYYY-MM-DD (got "2026-2-01")',
    ],
    [
      'a trailing time',
      '2026-12-11T00:00:00Z',
      '--date must be a real date, YYYY-MM-DD (got "2026-12-11T00:00:00Z")',
    ],
  ])('refuses %s', (_label, value, message) => {
    expect(() => checkDate('--date', value)).toThrow(message);
  });

  it.each(['2026-12-11', '2028-02-29'])('passes %s through', (value) => {
    expect(checkDate('--date', value)).toBe(value);
  });

  it('names the flag it was given', () => {
    expect(() => checkDate('--until', 'soon')).toThrow(
      '--until must be a real date, YYYY-MM-DD (got "soon")',
    );
    expect(() => checkDate('--until', undefined)).toThrow(
      '--until needs a value',
    );
  });
});

describe('DateText', () => {
  it('accepts the YYYY-MM-DD shape', () => {
    expect(DateText.safeParse('2026-12-11').success).toBe(true);
  });

  it.each(['2026-2-11', '2026-12-11T00:00', ' 2026-12-11', 'tomorrow', ''])(
    'rejects %j',
    (value) => {
      expect(DateText.safeParse(value).success).toBe(false);
    },
  );
});

// ── exitCodeOfUndo ──────────────────────────────────────────────────────────

describe('exitCodeOfUndo', () => {
  const undo = (
    over: Partial<{
      apply: boolean;
      rows: number;
      restored: number;
      changedSince: string[];
    }> = {},
  ) => ({
    apply: true,
    rows: 4,
    restored: 4,
    changedSince: [] as string[],
    ...over,
  });

  it.each([
    ['an apply that restored every write', 0, undo()],
    [
      'an apply that restored fewer than the file holds',
      1,
      undo({ restored: 3 }),
    ],
    [
      'an apply with a row that changed since',
      1,
      undo({ changedSince: ['2026-11-24'] }),
    ],
    [
      'a count with no --apply, which restored nothing',
      0,
      undo({ apply: false, restored: 0 }),
    ],
    [
      'a count with no --apply, whatever it found changed',
      0,
      undo({ apply: false, restored: 0, changedSince: ['2026-11-24'] }),
    ],
  ])('for %s the exit status is %i', (_label, code, result) => {
    expect(exitCodeOfUndo(result)).toBe(code);
  });

  it("takes a tool's own UndoResult, which has more fields than it reads", () => {
    const toolResult = { ...undo(), database: 'ep-test.neon.tech/neondb' };

    expect(exitCodeOfUndo(toolResult)).toBe(0);
  });

  it('counts a changed-since list of rows as well as one of dates', () => {
    // The flow-sign repair names a changed row by its table and date; the
    // other tools by a date or an id. Only the length matters here.
    const rows = [{ table: 'day_labels', date: '2026-11-24' }];

    expect(exitCodeOfUndo({ ...undo(), changedSince: rows })).toBe(1);
    expect(exitCodeOfUndo({ ...undo(), changedSince: [] })).toBe(0);
    expect(exitCodeOfUndo({ ...undo(), changedSince: [41, 42] })).toBe(1);
  });
});

// ── scopeLabel ──────────────────────────────────────────────────────────────

describe('scopeLabel', () => {
  it.each([
    [
      'one date',
      { date: '2026-11-24', since: null, until: null },
      '2026-11-24',
    ],
    ['every date', { date: null, since: null, until: null }, 'all'],
    [
      'a range',
      { date: null, since: '2026-11-13', until: '2026-11-24' },
      '2026-11-13..2026-11-24',
    ],
    [
      'a range with no end',
      { date: null, since: '2026-11-13', until: null },
      '2026-11-13..last',
    ],
    [
      'a range with no start',
      { date: null, since: null, until: '2026-11-24' },
      'first..2026-11-24',
    ],
    [
      'a date that wins over a range',
      { date: '2026-11-24', since: '2026-11-01', until: '2026-11-30' },
      '2026-11-24',
    ],
  ])('names %s', (_label, scope, label) => {
    expect(scopeLabel(scope)).toBe(label);
  });
});

// ── coversManyDates ─────────────────────────────────────────────────────────

describe('coversManyDates', () => {
  it.each([
    ['one --date', { date: '2026-11-24', since: null, until: null }, false],
    [
      'a --since and --until that name the same date',
      { date: null, since: '2026-11-24', until: '2026-11-24' },
      false,
    ],
    [
      'a --date that wins over a range',
      { date: '2026-11-24', since: '2026-11-01', until: '2026-11-30' },
      false,
    ],
    [
      'a --date next to a --since and --until that name another date',
      { date: '2026-11-24', since: '2026-11-25', until: '2026-11-25' },
      false,
    ],
    [
      'a --since and --until that name two dates',
      { date: null, since: '2026-11-24', until: '2026-11-26' },
      true,
    ],
    [
      'a --since with no --until',
      { date: null, since: '2026-11-24', until: null },
      true,
    ],
    [
      'an --until with no --since',
      { date: null, since: null, until: '2026-11-24' },
      true,
    ],
    ['every date', { date: null, since: null, until: null }, true],
  ])('for %s', (_label, scope, many) => {
    expect(coversManyDates(scope)).toBe(many);
  });
});
