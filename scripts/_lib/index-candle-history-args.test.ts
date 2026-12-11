// @vitest-environment node

/**
 * The index-candle history tools' command line (index-candle-history-args.ts):
 * what each command takes and every way a command line is refused. Pure: no
 * database, no files. The module that does the work is tested in
 * index-candle-history.test.ts, and the script that wires the two in
 * index-candle-history-cli.test.ts.
 */

import { describe, expect, it } from 'vitest';

import { parseHistoryArgs } from './index-candle-history-args.js';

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

  it.each([
    ['no command', [], /command/],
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
