import { spawned } from '../api/spawned.mjs';

export function deep(n) {
  return spawned(n) * 3;
}
