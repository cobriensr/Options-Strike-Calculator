/* global describe, it, expect */

// The fixture's spawn test: it names a script and imports none of it, so only
// the spawned-script walk links the two.
const SCRIPT = 'run-s.mjs';

describe('scripts s', () => {
  it('names the script it would run', () => {
    expect(SCRIPT).toMatch(/^run-s/);
  });
});
