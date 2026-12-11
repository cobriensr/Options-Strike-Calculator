/**
 * The command line of the index-candle history tools (scripts/index-candle-
 * history.ts): the usage text, the commands with the flags each takes, and the
 * parser. Every later task adds its command here, so it is its own module and
 * a leaf: no database, no git, no file reads. Plan:
 * docs/superpowers/plans/2026-12-08-index-candles-history.md.
 *
 * `HistoryKind` and `isIsoDate` live here because the parser needs them and
 * index-candle-history.ts imports them from here, not the other way round.
 */

import type { StoredSymbol } from '../../api/_lib/index-bar-rules.js';

/** What a manifest's `kind` is for a step. */
export type HistoryKind = 'h1' | 'h2' | 'h4' | 'h5' | 'classify';

/** The kinds that change a price, which `changed-days` lists by default. */
const PRICE_KINDS: readonly HistoryKind[] = ['h1', 'h2', 'h4', 'h5'];

/** A real calendar date, `YYYY-MM-DD` (not `2026-02-30`). */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

export const USAGE = [
  'Usage: node --import tsx --env-file=<env file> scripts/index-candle-history.ts <command> [flags]',
  '',
  'Commands:',
  '  h1 --symbol SPX|NDX (--date D | --from D --to D) [--apply]',
  "                               H1: Schwab's own one-minute bars in place of the stored ones, for",
  '                               trading days from 2026-10-12 up to the day before the switch floor.',
  '                               A day takes its saved file (docs/tmp/spx-candle-repair/schwab-1m/)',
  '                               or, with none, one Schwab call (saved there, even in a dry run).',
  '                               It overwrites only rows that are not already schwab, writes a',
  '                               backup and manifest first, and writes nothing for a day that is',
  '                               not complete (listed with its missing minutes, exit 1). Clock',
  '                               times print in CT. No Schwab call on a weekday 7:00 AM-4:59 PM CT',
  '                               (8:00 AM-5:59 PM CT in daylight time).',
  '  h2-days --symbol SPX|NDX --spots <dir>',
  '                               H2: the days before 2026-10-12 that still hold a regular row the',
  '                               live cron wrote (one no repair or refit manifest lists and the',
  '                               11-06 backfill did not write), with how many, and whether <dir>',
  '                               holds a usable price file for the day. Reads only.',
  '  h2 --symbol SPX|NDX (--date D | --all) --spots <dir> [--apply]',
  "                               H2: those days' regular rows rewritten as UW's final ETF bars times",
  "                               one ratio fitted to the day's price file (source etf_fit, volume the",
  "                               ETF bar's), as writer history-h2. Pre- and post-market rows stay. A",
  '                               day that fails a fit gate, the regular-bar count or the level check',
  '                               is skipped with its reason and its rows are left (listed, exit 1).',
  '                               It refuses a day that h4 has clipped (a re-run would undo the clip)',
  "                               and never overwrites a schwab row. Calls UW and Schwab's daily history,",
  '                               even in a dry run, so it refuses both windows (no run 08:15-15:30 CT',
  '                               on a weekday, and none in the Schwab window above, under h1), dry',
  '                               run or not, and before it reads the database or the folder.',
  '                               A re-run of a day that is already as it would write it writes',
  '                               nothing and makes no backup or manifest.',
  '  h5-days                      H5: the SPY and QQQ days with a one-minute bar stored before its',
  '                               minute closed (etf_candles_1m.inserted_at), with how many. A day',
  '                               stays listed after h5 has refreshed it: h5 never touches',
  '                               inserted_at. Reads only.',
  '  h5 --ticker SPY|QQQ (--date D | --from D --to D) [--apply]',
  "                               H5: UW's final one-minute bars of the regular session in place of",
  '                               the stored ETF bars that differ or are missing, and the final volume',
  '                               on the matching SPX (SPY) or NDX (QQQ) rows, whatever their source.',
  '                               Calls UW (no Schwab), even in a dry run, so it refuses 08:15-15:30 CT',
  '                               on a weekday, dry run or not: those calls compete with the live',
  '                               crons for the UW key. Writes a backup and manifest first. A day UW',
  '                               fails on, caps or answers empty writes nothing (listed, exit 1); a',
  '                               minute UW has no bar for is counted. Done when a re-run plans 0',
  '                               upserts.',
  '  h4 --symbol SPX|NDX (--date D | --all) [--apply]',
  "                               H4: the etf_fit bars' wicks clipped to the day's official range,",
  "                               Schwab's daily high and low (one Schwab call for the whole run, a",
  '                               dry run too, so it refuses both windows above: no run 08:15-15:30 CT',
  '                               on a weekday and none in the Schwab window under h1, before it reads',
  '                               the database). A bar is clipped only when its open and close are',
  '                               inside the range (0.01 pt to spare): high = min(high, max(day high,',
  '                               open, close)), low = max(low, min(day low, open, close)). A body',
  '                               outside the range is a fault: listed (capped per day, totalled in the',
  '                               summary), the bar left whole, the exit code unchanged. Only etf_fit',
  '                               rows are changed, as writer history-h4 (run classify first); a schwab,',
  '                               etf_live or NULL-source row never is. A day Schwab has no usable range',
  '                               for is skipped (exit 1). Writes a backup and manifest first; a day',
  '                               with nothing to clip gets none and a re-run writes nothing. A dry run',
  "                               prints per day the highs and lows clipped, Schwab's range, the faults",
  '                               and two sample bars, before and after, in CT.',
  '  classify --symbol SPX|NDX [--apply]',
  '                               The rows stored before migration 216 have a NULL source. After h1',
  '                               and h2 have rewritten the days they cover, this labels the regular',
  '                               rows still NULL before the switch floor: etf_fit for a row a',
  '                               committed repair or refit manifest inserted or the 11-06 backfill',
  '                               wrote, etf_live for every other, so h4 can pick the etf_fit rows.',
  '                               It changes no price and writes no revision log entry; its backup and',
  '                               manifest are its record, and undo sets the rows back to NULL. It',
  '                               calls neither UW nor Schwab, so a dry run is not refused by the',
  '                               clock. A day with nothing to label gets no backup and no manifest;',
  '                               a re-run writes nothing. A dry run prints the rows per day and class,',
  '                               with two sample ids each.',
  '  undo <manifest> [--apply]    put one run back: its backed-up rows restored, the minutes it',
  '                               inserted deleted (an h5 run also puts back the ETF bars and',
  '                               deletes the ETF bars it inserted; a classify run sets the rows it',
  '                               labelled back to NULL). Works on a manifest that never',
  '                               committed.',
  '                               Undo newest first: it restores the whole day, so --apply refuses',
  '                               (exit 3) while a newer run of the same symbol and day, committed',
  '                               or not, is not undone; a dry run lists those runs and goes on.',
  '                               A run already undone is not undone again: --apply refuses it',
  '                               (exit 3), since its backup would overwrite later work; a dry run',
  '                               says so and goes on.',
  '  changed-days [--kinds h1,h2,h4,h5] [--symbol SPX|NDX]',
  '                               the days a run changed, one line a day (an undone run stays',
  '                               listed), a run that never committed and was not undone',
  '                               included: it may have written. A last line NOTE names those',
  '                               runs. A re-run of such a day (h1, h2, h4, h5, classify) says',
  '                               STRANDED with the manifest and its undo, and is exit 1.',
  '',
  'Every write command is a dry run unless --apply is given. It refuses 08:15-15:30 CT on a',
  'weekday (h2, h4 and h5 in a dry run too, see above; classify only with --apply), any date on or',
  'after the switch floor, and any date at all with no floor.',
  'Exit codes: 0 done, 1 a day skipped, failed or stranded, 2 bad flags, 3 a guard refused. A guard that',
  'stops a run after a day failed or was skipped is exit 1, not 3: the stop does not hide it.',
  'h1, h2, h4, h5 and classify print each day as it finishes, on stdout; a refusal or a stop goes',
  'to stderr.',
].join('\n');

/** The commands, and the flags each takes (a later task adds its command here). */
const COMMANDS = {
  h1: {
    takesManifest: false,
    flags: ['--symbol', '--date', '--from', '--to', '--apply'],
  },
  'h2-days': { takesManifest: false, flags: ['--symbol', '--spots'] },
  h2: {
    takesManifest: false,
    flags: ['--symbol', '--date', '--all', '--spots', '--apply'],
  },
  h4: {
    takesManifest: false,
    flags: ['--symbol', '--date', '--all', '--apply'],
  },
  'h5-days': { takesManifest: false, flags: [] },
  h5: {
    takesManifest: false,
    flags: ['--ticker', '--date', '--from', '--to', '--apply'],
  },
  classify: { takesManifest: false, flags: ['--symbol', '--apply'] },
  undo: { takesManifest: true, flags: ['--apply'] },
  'changed-days': { takesManifest: false, flags: ['--kinds', '--symbol'] },
} as const satisfies Record<
  string,
  { takesManifest: boolean; flags: readonly string[] }
>;

export type HistoryCommand = keyof typeof COMMANDS;

const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(['--all', '--apply']);
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--symbol',
  '--ticker',
  '--date',
  '--from',
  '--to',
  '--spots',
  '--kinds',
]);

export interface HistoryArgs {
  command: HistoryCommand;
  /** The `undo` argument. */
  manifest: string | null;
  symbol: StoredSymbol | null;
  ticker: 'SPY' | 'QQQ' | null;
  date: string | null;
  from: string | null;
  to: string | null;
  all: boolean;
  apply: boolean;
  spots: string | null;
  /** `changed-days`: the kinds to list (every price kind when not given). */
  kinds: HistoryKind[];
}

function oneOf<T extends string>(
  flag: string,
  value: string,
  allowed: readonly T[],
): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${flag} must be ${allowed.join(' or ')}`);
  }
  return value as T;
}

function dateFlag(flag: string, value: string): string {
  if (!isIsoDate(value)) {
    throw new Error(`${flag} must be a real YYYY-MM-DD date`);
  }
  return value;
}

function kindsFlag(value: string): HistoryKind[] {
  return value.split(',').map((kind) => {
    if (!(PRICE_KINDS as readonly string[]).includes(kind)) {
      throw new Error(
        `--kinds has unknown kind ${JSON.stringify(kind)} (one of ${PRICE_KINDS.join(', ')})`,
      );
    }
    return kind as HistoryKind;
  });
}

/**
 * The command and flags of `argv` (without node and the script). Throws, with
 * a message that names the fault, on a missing or unknown command, an unknown
 * flag or one the command does not take, a flag given twice or with no value,
 * a value that is not one of the flag's, and a missing or extra argument.
 */
export function parseHistoryArgs(argv: readonly string[]): HistoryArgs {
  const [command, ...rest] = argv;
  if (command === undefined || command.startsWith('--')) {
    throw new Error(
      `a command is required (${Object.keys(COMMANDS).join(' or ')})`,
    );
  }
  if (!Object.hasOwn(COMMANDS, command)) {
    throw new Error(`unknown command "${command}"`);
  }
  const spec = COMMANDS[command as HistoryCommand];
  const positional: string[] = [];
  const values = new Map<string, string>();
  const given = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    if (!BOOLEAN_FLAGS.has(arg) && !VALUE_FLAGS.has(arg)) {
      throw new Error(`unknown flag "${arg}"`);
    }
    if (!(spec.flags as readonly string[]).includes(arg)) {
      throw new Error(`${command} does not take ${arg}`);
    }
    if (given.has(arg)) throw new Error(`${arg} given twice`);
    given.add(arg);
    if (BOOLEAN_FLAGS.has(arg)) continue;
    const value = rest[++i];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`${arg} needs a value`);
    }
    values.set(arg, value);
  }
  if (spec.takesManifest) {
    if (positional.length === 0) {
      throw new Error(`${command} needs a manifest file`);
    }
    if (positional.length > 1) {
      throw new Error(
        `${command} takes one manifest, got ${positional.length}`,
      );
    }
  } else if (positional.length > 0) {
    throw new Error(
      `${command} takes no argument, got ${JSON.stringify(positional[0])}`,
    );
  }
  const value = (flag: string) => values.get(flag);
  const symbol = value('--symbol');
  const ticker = value('--ticker');
  const date = value('--date');
  const from = value('--from');
  const to = value('--to');
  const kinds = value('--kinds');
  const args: HistoryArgs = {
    command: command as HistoryCommand,
    manifest: positional[0] ?? null,
    symbol:
      symbol === undefined
        ? null
        : oneOf('--symbol', symbol, ['SPX', 'NDX'] as const),
    ticker:
      ticker === undefined
        ? null
        : oneOf('--ticker', ticker, ['SPY', 'QQQ'] as const),
    date: date === undefined ? null : dateFlag('--date', date),
    from: from === undefined ? null : dateFlag('--from', from),
    to: to === undefined ? null : dateFlag('--to', to),
    all: given.has('--all'),
    apply: given.has('--apply'),
    spots: value('--spots') ?? null,
    kinds: kinds === undefined ? [...PRICE_KINDS] : kindsFlag(kinds),
  };
  if (args.command === 'h1') {
    if (args.symbol === null) throw new Error('h1 needs --symbol SPX or NDX');
    requireDays('h1', args);
  }
  if (args.command === 'h5') {
    if (args.ticker === null) throw new Error('h5 needs --ticker SPY or QQQ');
    requireDays('h5', args);
  }
  if (args.command === 'h2-days' || args.command === 'h2') {
    requireH2Flags(args.command, args);
  }
  if (args.command === 'h4') {
    if (args.symbol === null) throw new Error('h4 needs --symbol SPX or NDX');
    requireDateOrAll('h4', args);
  }
  if (args.command === 'classify' && args.symbol === null) {
    throw new Error('classify needs --symbol SPX or NDX');
  }
  return args;
}

/**
 * What `h2-days` and `h2` need on top of the flags they may take: a symbol and
 * the folder of price files, and for `h2` one way to name the days, `--date` or
 * `--all`, never both. Throws a message that names the fault.
 */
function requireH2Flags(command: 'h2-days' | 'h2', args: HistoryArgs): void {
  if (args.symbol === null) {
    throw new Error(`${command} needs --symbol SPX or NDX`);
  }
  if (args.spots === null) throw new Error(`${command} needs --spots <dir>`);
  if (command === 'h2-days') return;
  requireDateOrAll('h2', args);
}

/**
 * What `h2` and `h4` need on top of the flags they may take: one way to name
 * the days, `--date` or `--all`, never both. Throws a message that names the
 * fault.
 */
function requireDateOrAll(
  command: 'h2' | 'h4',
  { date, all }: HistoryArgs,
): void {
  if (date !== null && all) {
    throw new Error('--date cannot be used with --all');
  }
  if (date === null && !all)
    throw new Error(`${command} needs --date, or --all`);
}

/**
 * What `h1` and `h5` need on top of the flags they may take: one way to name
 * the days, `--date` or the pair `--from` and `--to`, never both. Throws a
 * message that names the fault.
 */
function requireDays(
  command: 'h1' | 'h5',
  { date, from, to }: HistoryArgs,
): void {
  if (date !== null && (from !== null || to !== null)) {
    throw new Error('--date cannot be used with --from or --to');
  }
  if (date !== null) return;
  if (from === null && to === null) {
    throw new Error(`${command} needs --date, or --from and --to`);
  }
  if (from === null || to === null) {
    throw new Error('--from and --to come as a pair');
  }
  if (from > to) throw new Error(`--from ${from} is after --to ${to}`);
}
