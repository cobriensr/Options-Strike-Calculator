// @vitest-environment node

import { describe, it, expect } from 'vitest';
import { csvField } from '../_lib/csv-field.js';

describe('csvField', () => {
  it.each([
    ['null', null, ''],
    ['undefined', undefined, ''],
    ['an empty string', '', ''],
    ['a plain string', 'NVDA', 'NVDA'],
    ['a number', 12.5, '12.5'],
    ['zero', 0, '0'],
    ['false', false, 'false'],
    ['true', true, 'true'],
  ])('writes %s as a bare cell', (_label, value, expected) => {
    expect(csvField(value)).toBe(expected);
  });

  it.each([
    ['a comma', 'a,b', '"a,b"'],
    ['a quote', 'say "hi"', '"say ""hi"""'],
    ['a newline', 'one\ntwo', '"one\ntwo"'],
    ['a bare carriage return', 'a\rb', '"a\rb"'],
    ['a comma, a quote and a newline', 'a,b "c"\nd', '"a,b ""c""\nd"'],
  ])('quotes a string holding %s', (_label, value, expected) => {
    expect(csvField(value)).toBe(expected);
  });

  // JSONB columns reach the CSV as parsed objects and arrays (`SELECT f.*`).
  // String(obj) would print "[object Object]"; the JSON text keeps the data.
  it.each([
    ['an object', { a: 1 }, '"{""a"":1}"'],
    ['a nested object', { a: { b: [1, 2] } }, '"{""a"":{""b"":[1,2]}}"'],
    ['an object with a comma in a string', { a: 'x,y' }, '"{""a"":""x,y""}"'],
    [
      'an array of objects',
      [{ strike: 100, side: 'buy' }],
      '"[{""strike"":100,""side"":""buy""}]"',
    ],
    ['an array of numbers', [1, 2], '"[1,2]"'],
    // JSON text with no comma, quote or newline needs no quoting.
    ['an empty object', {}, '{}'],
    ['an empty array', [], '[]'],
  ])('writes %s as its JSON text', (_label, value, expected) => {
    expect(csvField(value)).toBe(expected);
  });

  it('never prints [object Object]', () => {
    expect(csvField({ a: 1 })).not.toContain('[object Object]');
  });
});
