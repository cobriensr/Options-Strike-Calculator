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
 *   node --import tsx --env-file=.env.local scripts/index-candle-history.ts undo <manifest> [--apply]
 *   node --import tsx --env-file=.env.local scripts/index-candle-history.ts changed-days [--kinds h1,h2,h4,h5] [--symbol SPX|NDX]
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
 * it), then a NOTE line for runs that never committed.
 *
 * Guards, with no flag to lift them: no write 08:15-15:30 CT on a weekday, no
 * Schwab call 13:00-22:59 UTC on a weekday (so the token is never refreshed
 * while the Schwab crons run), no date on or after the switch floor (the first
 * session the live cron wrote), and no date at all while there is no floor.
 * They are checked before a run and again before each day.
 *
 * WARNING: .env.local points at the PRODUCTION Neon branch. Read the dry run
 * first.
 *
 * Environment: DATABASE_URL, for `undo` (it is not read for `changed-days`,
 * which reads the manifests in the folder only).
 *
 * Exit codes: 0 done, 1 a day skipped or failed (or DATABASE_URL missing, or
 * the run aborted), 2 bad flags, 3 a guard refused. The code is set on
 * `process.exitCode`, never with `process.exit`, so a piped stdout is flushed
 * before the process ends.
 */

import { neon } from '@neondatabase/serverless';

import {
  EXIT_BAD_ARGS,
  EXIT_FAILED,
  EXIT_OK,
  redact,
} from './_lib/backfill-cli.mjs';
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
} from './_lib/index-candle-history.js';

const databaseUrl = process.env.DATABASE_URL;
const say = (line: string) => console.log(redact(line, { databaseUrl }));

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
  for (const line of lines) {
    // A refusal is an error line; a report is output.
    if (exitCode === EXIT_OK) say(line);
    else console.error(redact(line, { databaseUrl }));
  }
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
    return args.command === 'undo'
      ? await runUndoCommand(args)
      : await runChangedDays(args);
  } catch (err) {
    console.error(
      redact(
        `${args.command} aborted: ${err instanceof Error ? err.message : String(err)}`,
        { databaseUrl },
      ),
    );
    return EXIT_FAILED;
  }
}

process.exitCode = await main();
