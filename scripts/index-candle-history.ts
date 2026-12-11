/**
 * The index-candle history tools: one subcommand per step that rewrites
 * `index_candles_1m` history (H1, H2, H4, H5 and the `source` classification),
 * and the commands every step shares. This file is arguments, output and the
 * exit code; the backup, the manifest, the undo and the guards are in
 * scripts/_lib/index-candle-history.ts, the flags in
 * scripts/_lib/index-candle-history-args.ts, which their tests cover.
 * Spec: docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md
 * (Phases 7-8). Plan: docs/superpowers/plans/2026-12-08-index-candles-history.md.
 *
 *   node --import tsx --env-file=.env.local scripts/index-candle-history.ts h1 --symbol SPX|NDX (--date D | --from D --to D) [--apply]
 *   node --import tsx --env-file=.env.local scripts/index-candle-history.ts h2-days --symbol SPX|NDX --spots <dir>
 *   node --import tsx --env-file=.env.local scripts/index-candle-history.ts h2 --symbol SPX|NDX (--date D | --all) --spots <dir> [--apply]
 *   node --import tsx --env-file=.env.local scripts/index-candle-history.ts h4 --symbol SPX|NDX (--date D | --all) [--apply]
 *   node --import tsx --env-file=.env.local scripts/index-candle-history.ts h5-days
 *   node --import tsx --env-file=.env.local scripts/index-candle-history.ts h5 --ticker SPY|QQQ (--date D | --from D --to D) [--apply]
 *   node --import tsx --env-file=.env.local scripts/index-candle-history.ts classify --symbol SPX|NDX [--apply]
 *   node --import tsx --env-file=.env.local scripts/index-candle-history.ts undo <manifest> [--apply]
 *   node --import tsx --env-file=.env.local scripts/index-candle-history.ts changed-days [--kinds h1,h2,h4,h5] [--symbol SPX|NDX]
 *
 * `h1` (scripts/_lib/index-candle-h1.ts) replaces the stored bars of the
 * trading days from 2026-10-12 up to the day before the switch floor with
 * Schwab's own one-minute bars, taken from the saved file of the day in the
 * main checkout's docs/tmp/spx-candle-repair/schwab-1m/ or, for a day with no
 * file, from one Schwab call that is saved there first (a dry run makes the
 * call too). It overwrites only rows that are not already `schwab`, as writer
 * `history-h1`, and writes nothing for a day Schwab's bars do not complete: the
 * day is listed with its missing, untrusted and halt minutes, and with the
 * saved file (every run reads it, a short answer included: deleting it makes
 * the next run fetch the day again), and the run ends with exit 1. Clock times
 * in its output are CT.
 *
 * `h2-days` and `h2` (scripts/_lib/index-candle-h2.ts) are about the days before
 * 2026-10-12 whose regular bars the old live cron wrote (rows that no committed
 * repair or refit manifest in the main checkout's docs/tmp/spx-candle-repair/
 * inserted, made outside the 11-06 summer backfill's minute). `h2-days` lists
 * those days with their live rows and whether `--spots <dir>` holds a usable
 * `<SYMBOL>-<date>-spots.json` price file for each; it reads the database and
 * the files only. `h2` rewrites each day (or the one `--date`) as UW's final
 * ETF bars times ONE ratio fitted to that day's price file (SPX: the option-tape
 * file, NDX: the parity file), `source = 'etf_fit'`, volume the ETF bar's, as
 * writer `history-h2`. Only regular rows are written; a row that is already
 * `schwab` is never overwritten, and a day whose rows are already as the fit
 * makes them writes nothing, not even a backup. A day is skipped, with its rows
 * left, when an h4 run stands on it, the fit gates fail (matched minutes,
 * NDX scatter, distance from Schwab's close ratio), the regular-bar count is
 * not the session's, the level check against Schwab's daily range fails, or UW
 * sends an error, nothing or a cut-short day; the run goes on and ends with
 * exit 1. It calls UW and Schwab's daily history (once for the range), a dry
 * run included, so it is refused in both windows below, dry run or not, before
 * it reads the database or the folder (an unlisted `--date` in a window is
 * exit 3, not 2). Clock times in its output are CT.
 *
 * `h4` (scripts/_lib/index-candle-clip.ts) clips the wicks of the `etf_fit` bars,
 * the pre-switch bars mapped from ETF bars by a fitted ratio, to the day's
 * official range, Schwab's daily high and low, for each day before the switch
 * floor that holds such a bar (or the one `--date`). A bar is clipped only when
 * its open and close are inside the range (0.01 pt to spare), and its wick stops
 * at its body: `high = min(high, max(day high, open, close))`, `low = max(low,
 * min(day low, open, close))`. A body outside the range is a fault: listed
 * (capped per day, totalled in the summary), the bar left whole, the exit code
 * unchanged. Only `etf_fit` rows change, as writer `history-h4`; a `schwab`,
 * `etf_live` or NULL-source row never does (so run `classify` first). It makes
 * ONE Schwab daily-history call for the run's whole date range, a dry run
 * included, so it is refused in both windows below, before it reads the
 * database; a failed call or a token that cannot be had is exit 1 with nothing
 * written, and a day Schwab has no usable high and low for is skipped (exit 1 at
 * the end). A day with nothing to clip gets no backup and no manifest, so a
 * re-run writes nothing. The dry run prints, per day, the highs and lows
 * clipped, Schwab's range, the fault count and two sample bars before and after,
 * in CT. `undo` and `changed-days` take its manifests as they are.
 *
 * `h5-days` and `h5` (scripts/_lib/etf-candle-refresh.ts) are about SPY and QQQ
 * bars in `etf_candles_1m` that were stored before their minute closed (the
 * live crons froze the forming bar). `h5-days` lists those days per ticker and
 * reads only the database. `h5` replaces, for each day of the range, the
 * regular-session ETF bars that differ from UW's final one-minute bars with
 * UW's, adds the ones missing, and gives the matching SPX or NDX rows the final
 * volume (only `volume` changes there; `source` stays), as writer
 * `history-h5`. It calls UW, never Schwab, a dry run included, and so refuses
 * 08:15-15:30 CT on a weekday dry run or not. A UW error, a capped or an empty
 * answer fails that day with nothing written; minutes UW has no bar for are
 * left as they are and counted. A UW bar priced 0 or below is left out like a
 * malformed one: it never replaces a stored bar. `undo` of an h5 run puts back
 * the ETF bars, deletes the ETF bars the run inserted, then restores the index
 * rows. It never changes `inserted_at`, so a refreshed day still shows in
 * `h5-days`: done means a re-run says "nothing to write".
 *
 * `classify` (scripts/_lib/index-candle-classify.ts) is about the regular rows
 * stored before migration 216, which have a NULL `source`. After h1 and h2 have
 * rewritten the days they cover, it labels what is left on the dates before the
 * switch floor: `etf_fit` for a row a committed repair or refit manifest
 * inserted or the 11-06 summer backfill wrote, `etf_live` for every other, so
 * h4 can pick the `etf_fit` rows. It changes no price and is not in the revision
 * log; its backup and manifest are its record, and `undo` of a classify run sets
 * the rows it labelled back to NULL (each only while it still holds the class the
 * run gave it). It calls neither UW nor Schwab, so only --apply is refused in
 * market hours. A day with nothing to label gets no backup and no manifest, and
 * a re-run writes nothing. `changed-days` does not list it: no price changed.
 *
 * Every write command is a dry run unless --apply is given. With --apply a
 * step writes an exact-window JSONL backup and a manifest (`committed: false`)
 * to the main checkout's docs/tmp/spx-candle-repair/history/ (gitignored),
 * reads both back, then writes, then rewrites the manifest `committed: true`.
 * `undo <manifest>` puts one run back from its manifest, committed or not. It
 * is a dry run too until --apply comes with it, and it marks the manifest
 * `undone: true` when it finishes. Undo newest first: a backup is the whole
 * day's regular rows, so --apply refuses (exit 3) while a newer run of the same
 * symbol and day, committed or not, is not undone; a dry run warns and goes on.
 * A run already undone is not undone again (--apply refuses, exit 3): its backup
 * would overwrite what the day has had done to it since.
 * `changed-days` lists the days with a committed run (an undone day stays on
 * it) and the days of runs that never committed and were not undone (they may
 * have written), then a NOTE line naming those runs' manifests.
 *
 * A re-run of a day that plans nothing to write also looks for such a run, which
 * a plain "nothing to write" would hide (`h1`, `h2`, `h4`, `h5`, per day;
 * `classify`, for the days outside its plan): the day is named STRANDED with the
 * manifest and its `undo` command, and the run is exit 1, dry run or not. After
 * the undo, run the day again.
 *
 * `h1`, `h2`, `h4`, `h5` and `classify` print each day's lines, and the
 * summary, as it finishes, on stdout whatever the exit code, so a run that is
 * stopped or killed has already shown every day it wrote and its manifest. A
 * guard's refusal, a stop between days and a bad range go to stderr. The
 * summary of `h1`, `h2`, `h4` and `classify` says when a write landed fewer rows
 * than it planned (a row another writer made `schwab`, changed or gave a source
 * since the day was read is kept as it is).
 *
 * Guards, with no flag to lift them:
 * - no write 08:15-15:30 CT on a weekday (an `h2`, `h4` or `h5` dry run is
 *   refused then too, for its UW or Schwab calls; a `classify` dry run is not,
 *   it calls nobody);
 * - no Schwab call on a weekday 7:00 AM-4:59 PM CT, or 8:00 AM-5:59 PM CT in
 *   daylight time (13:00-22:59 UTC), so the token is never refreshed while the
 *   Schwab crons run (`h2` and `h4` make their one Schwab call up front, so
 *   only their first check is against this window);
 * - no date on or after the switch floor (the first session the live cron
 *   wrote), and no date at all while there is no floor.
 * They are checked before a run and again before each day.
 *
 * WARNING: .env.local points at the PRODUCTION Neon branch. Read the dry run
 * first.
 *
 * Environment: DATABASE_URL, for `h1`, `h2`, `h2-days`, `h4`, `h5`, `h5-days`,
 * `classify` and `undo` (it is not read for `changed-days`, which reads the
 * manifests in the folder only). `h1` also reads the Schwab login and the
 * Redis it is kept in (UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN,
 * SCHWAB_CLIENT_ID, SCHWAB_CLIENT_SECRET) when a day has no saved file, and
 * `h2` and `h4` always do. `h2` and `h5` also need UW_API_KEY.
 *
 * Exit codes: 0 done, 1 a day skipped, failed or stranded (or DATABASE_URL
 * missing, or the run aborted), 2 bad flags, 3 a guard refused. A guard that
 * stops a run after a day failed, was skipped or was stranded (h1: incomplete)
 * is 1, not 3, so the stop does not hide it (`stoppedResult`). The code is set
 * on `process.exitCode`, never with `process.exit`, so a piped stdout is
 * flushed before the process ends.
 */

import { neon } from '@neondatabase/serverless';

import type { StoredSymbol } from '../api/_lib/index-bar-rules.js';
import {
  EXIT_BAD_ARGS,
  EXIT_FAILED,
  EXIT_OK,
  redact,
} from './_lib/backfill-cli.mjs';
import { runH5, runH5Days } from './_lib/etf-candle-refresh.js';
import { runClassify } from './_lib/index-candle-classify.js';
import { runH4 } from './_lib/index-candle-clip.js';
import { runH1 } from './_lib/index-candle-h1.js';
import { runH2, runH2Days } from './_lib/index-candle-h2.js';
import {
  USAGE,
  parseHistoryArgs,
  type HistoryArgs,
} from './_lib/index-candle-history-args.js';
import {
  changedDays,
  changedDaysLines,
  historyBackupDir,
  runUndo,
  type CommandResult,
  type EmitLines,
} from './_lib/index-candle-history.js';

const databaseUrl = process.env.DATABASE_URL;
const uwKey = process.env.UW_API_KEY;
const say = (line: string) => console.log(redact(line, { databaseUrl, uwKey }));

/** Print a command's lines: a report on stdout, a refusal on stderr. */
function print(lines: readonly string[], toStdout: boolean): void {
  for (const line of lines) {
    if (toStdout) say(line);
    else console.error(redact(line, { databaseUrl, uwKey }));
  }
}

/**
 * Run a step that reports as it goes (`h1`, `h2`, `h4`, `h5`, `classify`) and
 * print what it says. Each finished day's lines and the summary reach `emit`
 * the moment they are final and go to stdout then, whatever the exit code, so a
 * run that a guard stops, or that dies, has already shown every day it
 * finished, with its manifest. What the result holds beyond the emitted lines
 * (a refusal before the run, a stop between days, a failure to start, the
 * reason a bad range is exit 2) was never emitted and goes to stderr. The
 * emitted lines are always the start of `lines`, so the rest is what is left.
 */
async function runStreaming(
  run: (emit: EmitLines) => Promise<CommandResult>,
): Promise<number> {
  let streamed = 0;
  const { exitCode, lines } = await run((batch) => {
    streamed += batch.length;
    print(batch, true);
  });
  print(lines.slice(streamed), false);
  return exitCode;
}

async function runH1Command(args: HistoryArgs): Promise<number> {
  if (!databaseUrl) {
    console.error('Missing DATABASE_URL (run with --env-file=.env.local)');
    return EXIT_FAILED;
  }
  // The parser guarantees a symbol and either --date or the --from/--to pair.
  const from = (args.date ?? args.from) as string;
  return runStreaming((emit) =>
    runH1(neon(databaseUrl), {
      symbol: args.symbol as StoredSymbol,
      from,
      to: (args.date ?? args.to) as string,
      apply: args.apply,
      emit,
    }),
  );
}

async function runH2Command(args: HistoryArgs): Promise<number> {
  if (!databaseUrl) {
    console.error('Missing DATABASE_URL (run with --env-file=.env.local)');
    return EXIT_FAILED;
  }
  if (!uwKey) {
    console.error('Missing UW_API_KEY (run with --env-file=.env.local)');
    return EXIT_FAILED;
  }
  // The parser guarantees a symbol, a spots folder, and --date or --all.
  return runStreaming((emit) =>
    runH2(neon(databaseUrl), {
      symbol: args.symbol as StoredSymbol,
      date: args.all ? null : args.date,
      spotsDir: args.spots as string,
      apply: args.apply,
      apiKey: uwKey,
      emit,
    }),
  );
}

async function runH2DaysCommand(args: HistoryArgs): Promise<number> {
  if (!databaseUrl) {
    console.error('Missing DATABASE_URL (run with --env-file=.env.local)');
    return EXIT_FAILED;
  }
  const { exitCode, lines } = await runH2Days(neon(databaseUrl), {
    symbol: args.symbol as StoredSymbol,
    spotsDir: args.spots as string,
  });
  print(lines, true);
  return exitCode;
}

async function runH4Command(args: HistoryArgs): Promise<number> {
  if (!databaseUrl) {
    console.error('Missing DATABASE_URL (run with --env-file=.env.local)');
    return EXIT_FAILED;
  }
  // The parser guarantees a symbol, and --date or --all (never both, so --all
  // leaves the date null). The Schwab settings are read by the run itself,
  // which names what is missing.
  return runStreaming((emit) =>
    runH4(neon(databaseUrl), {
      symbol: args.symbol as StoredSymbol,
      date: args.date,
      apply: args.apply,
      emit,
    }),
  );
}

async function runH5Command(args: HistoryArgs): Promise<number> {
  if (!databaseUrl) {
    console.error('Missing DATABASE_URL (run with --env-file=.env.local)');
    return EXIT_FAILED;
  }
  if (!uwKey) {
    console.error('Missing UW_API_KEY (run with --env-file=.env.local)');
    return EXIT_FAILED;
  }
  // The parser guarantees a ticker and either --date or the --from/--to pair.
  return runStreaming((emit) =>
    runH5(neon(databaseUrl), {
      ticker: args.ticker as 'SPY' | 'QQQ',
      from: (args.date ?? args.from) as string,
      to: (args.date ?? args.to) as string,
      apply: args.apply,
      apiKey: uwKey,
      emit,
    }),
  );
}

async function runH5DaysCommand(): Promise<number> {
  if (!databaseUrl) {
    console.error('Missing DATABASE_URL (run with --env-file=.env.local)');
    return EXIT_FAILED;
  }
  const { exitCode, lines } = await runH5Days(neon(databaseUrl));
  print(lines, true);
  return exitCode;
}

async function runClassifyCommand(args: HistoryArgs): Promise<number> {
  if (!databaseUrl) {
    console.error('Missing DATABASE_URL (run with --env-file=.env.local)');
    return EXIT_FAILED;
  }
  // The parser guarantees a symbol.
  return runStreaming((emit) =>
    runClassify(neon(databaseUrl), {
      symbol: args.symbol as StoredSymbol,
      apply: args.apply,
      emit,
    }),
  );
}

async function runChangedDays(args: HistoryArgs): Promise<number> {
  const changed = await changedDays(historyBackupDir(), args.kinds);
  for (const line of changedDaysLines(changed, args.symbol)) say(line);
  return EXIT_OK;
}

async function runUndoCommand(args: HistoryArgs): Promise<number> {
  if (!databaseUrl) {
    console.error('Missing DATABASE_URL (run with --env-file=.env.local)');
    return EXIT_FAILED;
  }
  const { exitCode, lines } = await runUndo(
    neon(databaseUrl),
    args.manifest as string,
    { apply: args.apply },
  );
  // A refusal is an error line; a report is output.
  print(lines, exitCode === EXIT_OK);
  return exitCode;
}

async function main(): Promise<number> {
  let args: HistoryArgs;
  try {
    args = parseHistoryArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(USAGE);
    return EXIT_BAD_ARGS;
  }
  try {
    switch (args.command) {
      case 'h1':
        return await runH1Command(args);
      case 'h2-days':
        return await runH2DaysCommand(args);
      case 'h2':
        return await runH2Command(args);
      case 'h4':
        return await runH4Command(args);
      case 'h5-days':
        return await runH5DaysCommand();
      case 'h5':
        return await runH5Command(args);
      case 'classify':
        return await runClassifyCommand(args);
      case 'undo':
        return await runUndoCommand(args);
      case 'changed-days':
        return await runChangedDays(args);
    }
  } catch (err) {
    console.error(
      redact(
        `${args.command} aborted: ${err instanceof Error ? err.message : String(err)}`,
        { databaseUrl, uwKey },
      ),
    );
    return EXIT_FAILED;
  }
}

process.exitCode = await main();
