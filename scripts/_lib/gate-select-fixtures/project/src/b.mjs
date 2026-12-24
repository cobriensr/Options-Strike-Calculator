import { shared } from './shared.mjs';

export function b(n) {
  return shared(n) + 2;
}
