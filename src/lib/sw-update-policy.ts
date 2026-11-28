/**
 * When a waiting service worker may be applied without asking. Applying it
 * reloads the page, which drops every typed input (none of the input hooks
 * persist) and any in-flight `/api/analyze` request, so the rule picks moments
 * when nobody is trading in this window.
 */

import { isCashSessionOpen } from '../utils/closed-session';

export interface SafeMomentContext {
  /** `document.visibilityState === 'hidden'`. */
  hidden: boolean;
  now: Date;
  /** Something holds the update: a chart analysis is in flight. */
  busy: boolean;
}

/**
 * Owner's rule (2026-11-11): never while something holds the update; yes when
 * the tab is hidden; yes outside the cash session (before 08:30 CT, after the
 * day's close, weekends, holidays: `isCashSessionOpen` in
 * `utils/closed-session.ts` decides which); otherwise no, and the banner stays
 * until the next safe moment.
 */
export function isSafeToApplyUpdate({
  hidden,
  now,
  busy,
}: SafeMomentContext): boolean {
  if (busy) return false;
  if (hidden) return true;
  return !isCashSessionOpen(now);
}
