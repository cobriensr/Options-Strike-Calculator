import { shared } from './shared.mjs';

export function a(n) {
  return shared(n) + 1;
}
