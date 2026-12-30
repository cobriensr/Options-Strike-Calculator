// The script s.fixture-test.mjs names. It imports one module, so a change to
// that module reaches the test through the script and not through the test's
// own imports.
import { deep } from './deep-s.mjs';

export function run(n) {
  return deep(n);
}
