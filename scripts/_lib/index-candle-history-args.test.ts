// @vitest-environment node

/**
 * The index-candle history tools' command line (index-candle-history-args.ts):
 * what each command takes and every way a command line is refused. Pure: no
 * database, no files. The module that does the work is tested in
 * index-candle-history.test.ts, and the script that wires the two in
 * index-candle-history-cli.test.ts.
 */

import { describe, expect, it } from 'vitest';

import { USAGE, parseHistoryArgs } from './index-candle-history-args.js';

describe('USAGE', () => {
  it('gives every clock time in CT: no UTC window and the Schwab window in both seasons', () => {
    expect(USAGE).not.toMatch(/UTC/);
    // Central standard time, then daylight time: the same 13:00-22:59 UTC.
    expect(USAGE).toContain('7:00 AM-4:59 PM CT');
    expect(USAGE).toContain('8:00 AM-5:59 PM CT in daylight time');
    expect(USAGE).toContain('08:15-15:30 CT');
  });

  it('points the h2 entry at the Schwab window where USAGE states it, above, under h1', () => {
    const h1 = USAGE.indexOf('  h1 --symbol');
    const h2 = USAGE.indexOf('  h2 --symbol');
    const stated = USAGE.indexOf('7:00 AM-4:59 PM CT');
    const h2Entry = USAGE.slice(h2, USAGE.indexOf('  h5-days'));

    expect(h1).toBeGreaterThanOrEqual(0);
    expect(stated).toBeGreaterThan(h1);
    expect(stated).toBeLessThan(h2);
    expect(h2Entry).toMatch(/Schwab window\s+above/);
    expect(h2Entry).not.toMatch(/Schwab window\s+below/);
  });
});

describe('parseHistoryArgs', () => {
  it('reads undo with its manifest, a dry run unless --apply', () => {
    expect(parseHistoryArgs(['undo', 'a.manifest.json'])).toMatchObject({
      command: 'undo',
      manifest: 'a.manifest.json',
      apply: false,
    });
    expect(
      parseHistoryArgs(['undo', 'a.manifest.json', '--apply']),
    ).toMatchObject({ apply: true });
    expect(
      parseHistoryArgs(['undo', '--apply', 'a.manifest.json']),
    ).toMatchObject({ manifest: 'a.manifest.json', apply: true });
  });

  it('reads changed-days with its kinds and symbol, every price kind by default', () => {
    expect(parseHistoryArgs(['changed-days'])).toMatchObject({
      command: 'changed-days',
      kinds: ['h1', 'h2', 'h4', 'h5'],
      symbol: null,
    });
    expect(
      parseHistoryArgs(['changed-days', '--kinds', 'h1,h4', '--symbol', 'NDX']),
    ).toMatchObject({ kinds: ['h1', 'h4'], symbol: 'NDX' });
  });

  it('reads h1 with its symbol and one date or a pair, a dry run unless --apply', () => {
    expect(
      parseHistoryArgs(['h1', '--symbol', 'SPX', '--date', '2026-11-12']),
    ).toMatchObject({
      command: 'h1',
      symbol: 'SPX',
      date: '2026-11-12',
      from: null,
      to: null,
      apply: false,
    });
    expect(
      parseHistoryArgs([
        'h1',
        '--apply',
        '--symbol',
        'NDX',
        '--from',
        '2026-10-12',
        '--to',
        '2026-10-16',
      ]),
    ).toMatchObject({
      command: 'h1',
      symbol: 'NDX',
      date: null,
      from: '2026-10-12',
      to: '2026-10-16',
      apply: true,
    });
    // One day as a range is fine.
    expect(
      parseHistoryArgs([
        'h1',
        '--symbol',
        'SPX',
        '--from',
        '2026-11-12',
        '--to',
        '2026-11-12',
      ]),
    ).toMatchObject({ from: '2026-11-12', to: '2026-11-12' });
  });

  it('reads h5 with its ticker and one date or a pair, a dry run unless --apply', () => {
    expect(
      parseHistoryArgs(['h5', '--ticker', 'SPY', '--date', '2026-05-12']),
    ).toMatchObject({
      command: 'h5',
      ticker: 'SPY',
      symbol: null,
      date: '2026-05-12',
      from: null,
      to: null,
      apply: false,
    });
    expect(
      parseHistoryArgs([
        'h5',
        '--apply',
        '--ticker',
        'QQQ',
        '--from',
        '2026-04-28',
        '--to',
        '2026-05-01',
      ]),
    ).toMatchObject({
      command: 'h5',
      ticker: 'QQQ',
      date: null,
      from: '2026-04-28',
      to: '2026-05-01',
      apply: true,
    });
  });

  it('reads h2-days with its symbol and spots folder, and nothing else', () => {
    expect(
      parseHistoryArgs(['h2-days', '--symbol', 'SPX', '--spots', 'docs/spots']),
    ).toMatchObject({
      command: 'h2-days',
      symbol: 'SPX',
      spots: 'docs/spots',
      apply: false,
      all: false,
    });
  });

  it('reads h2 with one date or --all, its spots folder, a dry run unless --apply', () => {
    expect(
      parseHistoryArgs([
        'h2',
        '--symbol',
        'NDX',
        '--date',
        '2026-07-22',
        '--spots',
        's',
      ]),
    ).toMatchObject({
      command: 'h2',
      symbol: 'NDX',
      date: '2026-07-22',
      all: false,
      spots: 's',
      apply: false,
    });
    expect(
      parseHistoryArgs([
        'h2',
        '--apply',
        '--all',
        '--spots',
        's',
        '--symbol',
        'SPX',
      ]),
    ).toMatchObject({
      command: 'h2',
      symbol: 'SPX',
      date: null,
      from: null,
      to: null,
      all: true,
      apply: true,
    });
  });

  it('says what each of h2 and h2-days is in the usage, and what H2 refuses', () => {
    expect(USAGE).toMatch(/h2-days --symbol SPX\|NDX --spots <dir>/);
    expect(USAGE).toMatch(
      /h2 --symbol SPX\|NDX \(--date D \| --all\) --spots <dir> \[--apply\]/,
    );
    // The H2 guard: both windows, a dry run too, because it calls UW and Schwab.
    expect(USAGE).toMatch(
      /Calls UW and Schwab's daily history,\s+even in a dry run, so it refuses both\s+windows/,
    );
    // The h4 refusal and the fence.
    expect(USAGE).toMatch(/refuses a day that h4 has clipped/);
    expect(USAGE).toMatch(/never overwrites a schwab row/);
  });

  it('reads h4 with its symbol and one date or --all, a dry run unless --apply', () => {
    expect(
      parseHistoryArgs(['h4', '--symbol', 'NDX', '--date', '2026-07-22']),
    ).toMatchObject({
      command: 'h4',
      symbol: 'NDX',
      date: '2026-07-22',
      all: false,
      apply: false,
      spots: null,
    });
    expect(
      parseHistoryArgs(['h4', '--apply', '--all', '--symbol', 'SPX']),
    ).toMatchObject({
      command: 'h4',
      symbol: 'SPX',
      date: null,
      all: true,
      apply: true,
    });
  });

  it('says in the usage what h4 clips and with what, that it refuses both windows even in a dry run, and what a fault is', () => {
    const entry = USAGE.slice(
      USAGE.indexOf('  h4 --symbol'),
      USAGE.indexOf('  classify --symbol'),
    );

    expect(entry).toMatch(
      /h4 --symbol SPX\|NDX \(--date D \| --all\) \[--apply\]/,
    );
    expect(entry).toMatch(/Schwab's daily high and low/);
    // One Schwab call, so both windows apply to a dry run too.
    expect(entry).toMatch(/dry run too, so it refuses both windows/);
    expect(entry).toMatch(/0\.01 pt/);
    expect(entry).toMatch(/high = min\(high, max\(day high,\s+open, close\)\)/);
    expect(entry).toMatch(/low = max\(low, min\(day low, open, close\)\)/);
    // A body outside the range is a fault, which does not change the exit code.
    expect(entry).toMatch(/fault/);
    expect(entry).toMatch(/exit code unchanged/);
    expect(entry).toMatch(/history-h4/);
    expect(entry).toMatch(/a schwab,\s+etf_live or NULL-source row never is/);
    expect(entry).toMatch(/a re-run writes nothing/);
    expect(entry).toMatch(/two sample bars/);
    // The closing paragraph names h4 among the commands whose dry run is refused.
    expect(USAGE).toMatch(/h2, h4 and h5 in a dry run too/);
  });

  it('reads classify with its symbol, a dry run unless --apply', () => {
    expect(parseHistoryArgs(['classify', '--symbol', 'NDX'])).toMatchObject({
      command: 'classify',
      symbol: 'NDX',
      apply: false,
      date: null,
      spots: null,
    });
    expect(
      parseHistoryArgs(['classify', '--apply', '--symbol', 'SPX']),
    ).toMatchObject({ command: 'classify', symbol: 'SPX', apply: true });
  });

  it('says in the usage what classify labels, that undo sets it back, and that its dry run is not refused', () => {
    const entry = USAGE.slice(
      USAGE.indexOf('  classify --symbol'),
      USAGE.indexOf('  undo <manifest>'),
    );

    expect(entry).toMatch(/classify --symbol SPX\|NDX \[--apply\]/);
    expect(entry).toMatch(/NULL/);
    expect(entry).toMatch(/etf_fit/);
    expect(entry).toMatch(/etf_live/);
    // No price changes and nothing is logged: the manifest is its record.
    expect(entry).toMatch(/no price/i);
    expect(entry).toMatch(/revision log/);
    expect(entry).toMatch(/undo sets the rows back to\s+NULL/);
    // It calls no UW or Schwab, so a dry run is not refused by the clock.
    expect(entry).toMatch(/dry run is not refused/);
  });

  it('says in the usage that a guard stopping a run after a failed or skipped day is exit 1, not 3', () => {
    expect(USAGE).toMatch(/3 a guard refused\./);
    expect(USAGE).toMatch(
      /A guard that\s+stops a run after a day failed or was skipped is exit 1, not 3/,
    );
  });

  it('says in the usage that a stranded day is exit 1 and that days print on stdout as they finish', () => {
    expect(USAGE).toMatch(/1 a day skipped, failed or stranded/);
    expect(USAGE).toMatch(
      /changed-days[\s\S]*a run that never committed and was not undone\s+included[\s\S]*STRANDED with the manifest and its undo, and is exit 1/,
    );
    expect(USAGE).toMatch(
      /h1, h2, h4, h5 and classify print each day as it finishes, on stdout; a refusal or a stop goes\s+to stderr/,
    );
  });

  it('keeps classify out of the kinds changed-days lists: it changes no price', () => {
    expect(parseHistoryArgs(['changed-days']).kinds).not.toContain('classify');
    expect(() =>
      parseHistoryArgs(['changed-days', '--kinds', 'classify']),
    ).toThrow(/--kinds has unknown kind "classify"/);
    expect(USAGE).toMatch(/changed-days \[--kinds h1,h2,h4,h5\]/);
  });

  it('reads h5-days with no flag at all', () => {
    expect(parseHistoryArgs(['h5-days'])).toMatchObject({
      command: 'h5-days',
      ticker: null,
      apply: false,
    });
  });

  it('says what each of h5 and h5-days is in the usage', () => {
    expect(USAGE).toMatch(/h5-days\b/);
    expect(USAGE).toMatch(
      /h5 --ticker SPY\|QQQ \(--date D \| --from D --to D\) \[--apply\]/,
    );
    expect(USAGE).toMatch(/inserted_at/);
  });

  it('says in the usage that an h5 dry run refuses the market window too, and why', () => {
    // The only command whose dry run is refused: it calls UW.
    expect(USAGE).toMatch(
      /Calls UW \(no Schwab\), even in a dry run, so it refuses\s+08:15-15:30 CT\s+on a weekday, dry run or not: those calls compete with the live\s+crons/,
    );
  });

  it.each([
    ['no command', [], /command/],
    [
      'h5 with no ticker',
      ['h5', '--date', '2026-05-12'],
      /h5 needs --ticker SPY or QQQ/,
    ],
    [
      'h5 with a ticker that is not an ETF',
      ['h5', '--ticker', 'SPX', '--date', '2026-05-12'],
      /--ticker must be SPY or QQQ/,
    ],
    [
      'h5 with no date at all',
      ['h5', '--ticker', 'SPY'],
      /h5 needs --date, or --from and --to/,
    ],
    [
      'h5 with --date and --from',
      [
        'h5',
        '--ticker',
        'SPY',
        '--date',
        '2026-05-12',
        '--from',
        '2026-05-11',
        '--to',
        '2026-05-12',
      ],
      /--date cannot be used with --from or --to/,
    ],
    [
      'h5 with --from alone',
      ['h5', '--ticker', 'SPY', '--from', '2026-05-12'],
      /--from and --to come as a pair/,
    ],
    [
      'h5 with --from after --to',
      ['h5', '--ticker', 'SPY', '--from', '2026-05-13', '--to', '2026-05-12'],
      /--from 2026-05-13 is after --to 2026-05-12/,
    ],
    [
      'h5 with a symbol',
      ['h5', '--ticker', 'SPY', '--symbol', 'SPX', '--date', '2026-05-12'],
      /h5 does not take --symbol/,
    ],
    [
      'h1 with a ticker',
      ['h1', '--symbol', 'SPX', '--ticker', 'SPY', '--date', '2026-05-12'],
      /h1 does not take --ticker/,
    ],
    [
      'h2-days with no symbol',
      ['h2-days', '--spots', 's'],
      /h2-days needs --symbol SPX or NDX/,
    ],
    [
      'h2-days with no spots folder',
      ['h2-days', '--symbol', 'SPX'],
      /h2-days needs --spots <dir>/,
    ],
    [
      'h2-days with --apply',
      ['h2-days', '--symbol', 'SPX', '--spots', 's', '--apply'],
      /h2-days does not take --apply/,
    ],
    [
      'h2-days with a date',
      ['h2-days', '--symbol', 'SPX', '--spots', 's', '--date', '2026-07-22'],
      /h2-days does not take --date/,
    ],
    [
      'h2 with no symbol',
      ['h2', '--all', '--spots', 's'],
      /h2 needs --symbol SPX or NDX/,
    ],
    [
      'h2 with no spots folder',
      ['h2', '--symbol', 'SPX', '--all'],
      /h2 needs --spots <dir>/,
    ],
    [
      'h2 with neither a date nor --all',
      ['h2', '--symbol', 'SPX', '--spots', 's'],
      /h2 needs --date, or --all/,
    ],
    [
      'h2 with --date and --all',
      [
        'h2',
        '--symbol',
        'SPX',
        '--spots',
        's',
        '--date',
        '2026-07-22',
        '--all',
      ],
      /--date cannot be used with --all/,
    ],
    [
      'h2 with a range',
      [
        'h2',
        '--symbol',
        'SPX',
        '--spots',
        's',
        '--from',
        '2026-07-22',
        '--to',
        '2026-07-23',
      ],
      /h2 does not take --from/,
    ],
    [
      'h2 with a ticker',
      ['h2', '--symbol', 'SPX', '--ticker', 'SPY', '--spots', 's', '--all'],
      /h2 does not take --ticker/,
    ],
    [
      'h2 with a spots folder that is a flag',
      ['h2', '--symbol', 'SPX', '--all', '--spots', '--apply'],
      /--spots needs a value/,
    ],
    [
      'h1 with --all',
      ['h1', '--symbol', 'SPX', '--date', '2026-11-12', '--all'],
      /h1 does not take --all/,
    ],
    ['h4 with no symbol', ['h4', '--all'], /h4 needs --symbol SPX or NDX/],
    [
      'h4 with a symbol that is not stored',
      ['h4', '--symbol', 'SPY', '--all'],
      /--symbol must be SPX or NDX/,
    ],
    [
      'h4 with neither a date nor --all',
      ['h4', '--symbol', 'SPX'],
      /h4 needs --date, or --all/,
    ],
    [
      'h4 with --date and --all',
      ['h4', '--symbol', 'SPX', '--date', '2026-07-22', '--all'],
      /--date cannot be used with --all/,
    ],
    [
      'h4 with a range',
      ['h4', '--symbol', 'SPX', '--from', '2026-07-22', '--to', '2026-07-23'],
      /h4 does not take --from/,
    ],
    [
      'h4 with a spots folder',
      ['h4', '--symbol', 'SPX', '--all', '--spots', 's'],
      /h4 does not take --spots/,
    ],
    [
      'h4 with a ticker',
      ['h4', '--symbol', 'SPX', '--all', '--ticker', 'SPY'],
      /h4 does not take --ticker/,
    ],
    [
      'h4 with a positional',
      ['h4', 'x', '--symbol', 'SPX', '--all'],
      /takes no argument/,
    ],
    [
      'classify with no symbol',
      ['classify'],
      /classify needs --symbol SPX or NDX/,
    ],
    [
      'classify with a symbol that is not stored',
      ['classify', '--symbol', 'SPY'],
      /--symbol must be SPX or NDX/,
    ],
    [
      'classify with a date',
      ['classify', '--symbol', 'SPX', '--date', '2026-09-15'],
      /classify does not take --date/,
    ],
    [
      'classify with --all',
      ['classify', '--symbol', 'SPX', '--all'],
      /classify does not take --all/,
    ],
    [
      'classify with a spots folder',
      ['classify', '--symbol', 'SPX', '--spots', 's'],
      /classify does not take --spots/,
    ],
    [
      'classify with kinds',
      ['classify', '--symbol', 'SPX', '--kinds', 'h1'],
      /classify does not take --kinds/,
    ],
    [
      'classify with a positional',
      ['classify', 'x', '--symbol', 'SPX'],
      /takes no argument/,
    ],
    [
      'h5-days with --apply',
      ['h5-days', '--apply'],
      /h5-days does not take --apply/,
    ],
    [
      'h5-days with a ticker',
      ['h5-days', '--ticker', 'SPY'],
      /h5-days does not take --ticker/,
    ],
    ['h5-days with a positional', ['h5-days', 'x'], /takes no argument/],
    [
      'h1 with no symbol',
      ['h1', '--date', '2026-11-12'],
      /h1 needs --symbol SPX or NDX/,
    ],
    [
      'h1 with no date at all',
      ['h1', '--symbol', 'SPX'],
      /h1 needs --date, or --from and --to/,
    ],
    [
      'h1 with --date and --from',
      [
        'h1',
        '--symbol',
        'SPX',
        '--date',
        '2026-11-12',
        '--from',
        '2026-11-10',
        '--to',
        '2026-11-12',
      ],
      /--date cannot be used with --from or --to/,
    ],
    [
      'h1 with --date and --to',
      ['h1', '--symbol', 'SPX', '--date', '2026-11-12', '--to', '2026-11-12'],
      /--date cannot be used with --from or --to/,
    ],
    [
      'h1 with --from alone',
      ['h1', '--symbol', 'SPX', '--from', '2026-11-12'],
      /--from and --to come as a pair/,
    ],
    [
      'h1 with --to alone',
      ['h1', '--symbol', 'SPX', '--to', '2026-11-12'],
      /--from and --to come as a pair/,
    ],
    [
      'h1 with --from after --to',
      ['h1', '--symbol', 'SPX', '--from', '2026-11-13', '--to', '2026-11-12'],
      /--from 2026-11-13 is after --to 2026-11-12/,
    ],
    [
      'h1 with a date that is not real',
      ['h1', '--symbol', 'SPX', '--date', '2026-02-30'],
      /--date must be a real YYYY-MM-DD date/,
    ],
    [
      'h1 with a symbol that is not stored',
      ['h1', '--symbol', 'SPY', '--date', '2026-11-12'],
      /--symbol must be SPX or NDX/,
    ],
    [
      'h1 with a flag it does not take',
      ['h1', '--symbol', 'SPX', '--date', '2026-11-12', '--kinds', 'h1'],
      /h1 does not take --kinds/,
    ],
    [
      'h1 with a positional',
      ['h1', 'x', '--symbol', 'SPX', '--date', '2026-11-12'],
      /takes no argument/,
    ],
    ['an unknown command', ['frobnicate'], /unknown command "frobnicate"/],
    ['undo with no manifest', ['undo'], /needs a manifest/],
    ['undo with two manifests', ['undo', 'a', 'b'], /one manifest/],
    ['an unknown flag', ['undo', 'a', '--force'], /unknown flag "--force"/],
    [
      'a flag the command does not take',
      ['undo', 'a', '--kinds', 'h1'],
      /undo does not take --kinds/,
    ],
    [
      'changed-days with --apply',
      ['changed-days', '--apply'],
      /changed-days does not take --apply/,
    ],
    ['a flag with no value', ['changed-days', '--symbol'], /--symbol needs a/],
    [
      'a symbol that is not stored',
      ['changed-days', '--symbol', 'SPY'],
      /--symbol must be SPX or NDX/,
    ],
    [
      'a kind that does not exist',
      ['changed-days', '--kinds', 'h1,h9'],
      /--kinds .*"h9"/,
    ],
    [
      'a flag given twice',
      ['changed-days', '--symbol', 'SPX', '--symbol', 'NDX'],
      /--symbol given twice/,
    ],
    [
      'a positional on changed-days',
      ['changed-days', 'x'],
      /takes no argument/,
    ],
  ])('refuses %s', (_name, argv, message) => {
    expect(() => parseHistoryArgs(argv)).toThrow(message);
  });
});
