/**
 * Take-It bundle loader — fetches and caches the trained model JSON from
 * Vercel Blob with version-aware refresh + fail-open stale-cache semantics.
 *
 * Specs: docs/superpowers/specs/takeit-phase3-production-scoring-2026-05-16.md
 * and docs/superpowers/specs/2026-12-31-takeit-model-identity-design.md (D1)
 *
 * Layout in Blob (private store):
 *   takeit/latest.json          — manifest: {"lottery": "...v2026-05-23.json", "silentboom": "..."}
 *   takeit/{at}_classifier_{version}.json  — immutable bundle, ~3.5MB
 *
 * Resolution path on every getBundle() call:
 *   1. If a fresh bundle is in module-scope cache (TTL not expired), return it.
 *   2. Else read the manifest to discover the current version's URL.
 *   3. If the URL matches the cached bundle's `version`, refresh the TTL and
 *      return the cached bundle (Blob fetch avoided).
 *   4. Else fetch the new bundle, check that it is the model asked for and
 *      that it is sound, replace the cache.
 * After 3 or 4 the path is recorded in Upstash as the last good one.
 *
 * Failure modes (each sends one Sentry event):
 *   - Blob gives no answer (a network error, a 5xx or 429, or
 *     BUNDLE_LOAD_DEADLINE_MS passing while the entry's model is still being
 *     asked for; see getBundle) → keep the stale cached bundle. With
 *     none cached, return null → caller writes `takeit_prob = NULL`; the
 *     heuristic score still lands. The caller's `onUnavailable` hears why
 *     (BundleUnavailable), so a detect cron can report its run 'partial'
 *     instead of 'success'.
 *   - A bad entry, one the next run would hit too (the file is the wrong
 *     model or damaged, the path names no file, the manifest is missing, not
 *     JSON or not an object, it has no entry for the alert type, or Blob
 *     refuses the read) → the last good model: the cached bundle, whatever
 *     its age, else the one at the recorded path. `onUnavailable` hears why,
 *     with `servedVersion`, so the run reports 'error'. A recorded path that
 *     can't be loaded sends a second Sentry event.
 *   - A bad entry with no last good model → null, reported 'error', except a
 *     damaged file, which is THROWN. A damaged file is never scored with:
 *     assertBundleCompat checks the Zod structure (including equal per-node
 *     tree array lengths), that `xgb_json_schema` is in the supported set, and
 *     that `isotonic.out_of_bounds` is 'clip'. Silent miscompute is worse than
 *     visibly stuck. Separately, the scorer throws per row on a non-finite
 *     logit; the detect crons catch that and write a NULL probability.
 */

import {
  BlobRequestAbortedError,
  BlobServiceNotAvailable,
  BlobServiceRateLimited,
  BlobUnknownError,
  list,
} from '@vercel/blob';

import { DeadlineError } from './deadline.js';
import { readLastGood, writeLastGood } from './last-good-cache.js';
import { Sentry } from './sentry.js';
import {
  assertBundleCompat,
  BundleSchemaError,
  type TakeitBundle,
} from './takeit-score.js';

const BUNDLE_REFRESH_TTL_MS = 15 * 60 * 1000;
const MANIFEST_PATH = 'takeit/latest.json';

/**
 * How long Upstash keeps the last good model's path. Every cold start and
 * every 15-minute refresh writes it again, so a long weekend is well inside.
 */
const LAST_GOOD_TTL_SEC = 30 * 24 * 60 * 60;

/** One backoff per retry: the schedule's length is the retry count. */
const BUNDLE_FETCH_BACKOFFS_MS = [200, 800];

/**
 * One deadline for a whole getBundle() refresh: the manifest read, the
 * bundle download (~3.5 MB) and every retry between them, and for a bad
 * entry the read of the last-good record and that model's download. A healthy
 * read takes well under 1 s. Nothing below it had a bound: the SDK's list()
 * retries a failing Blob up to 10 times with growing sleeps, at least 17
 * minutes in all (@vercel/blob 3.0.1, `retry` in dist/chunk-LNAVPVPL.js),
 * and a fetch() to a stalled Blob waits out Node's built-in undici 5-minute
 * defaults, so a hung request held a detect cron run until its 60 s
 * maxDuration, with the run's fires unwritten.
 *
 * Sized against the 60 s the detect crons share between setup and Pass 2.
 * The bundle load runs inside loadTakeitDetectContext, which then gives
 * the sequential-context prefetch its own 5 s (PREFETCH_DEADLINE_MS), so a
 * stalled Blob costs at most 10 + 5 = 15 s. In detect-lottery-fires that
 * sits beside the seed query, which can already spend about 33 s in setup
 * (3 attempts of 10 s plus 1 s and 2 s of backoff), so setup is no longer
 * than it was. Short enough to leave Pass 2 its time, long enough to be 10x
 * a healthy read. A timeout knob: change it with care.
 */
const BUNDLE_LOAD_DEADLINE_MS = 10_000;

const deadlineError = (): DeadlineError =>
  new DeadlineError('bundle load', BUNDLE_LOAD_DEADLINE_MS);

/**
 * `work`, or a DeadlineError the moment `signal` aborts, at once if it already
 * has (the last-good record is read after the deadline can have passed). The
 * signal cancels the requests and, in @vercel/blob 3.0.1, the SDK's retries
 * too: its backoff sleep watches the signal and clears its timer (`sleep` and
 * `retry` in dist/chunk-LNAVPVPL.js), so against a 503 answer list() rejects
 * within 10 ms of an abort, mid-backoff included (probed 2026-12-27). 2.x
 * slept through the signal: list() took 1.5 s to reject an abort sent at
 * 0.3 s (probed 2026-11-06), and the sleeps grew with every retry. The race
 * stays as belt and braces. It makes the deadline a wall-clock bound whatever
 * the SDK is doing, the credentials step before its retry loop included (it
 * is passed no signal); the signal stops the requests behind it.
 */
function untilDeadline<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const expire = () => reject(deadlineError());
    // An aborted signal never fires the event again.
    if (signal.aborted) expire();
    signal.addEventListener('abort', expire, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', expire));
  });
}

/**
 * Sleep `ms`, or wake at once if `signal` aborts or has already; either way
 * no timer is left.
 */
function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const wake = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    signal.addEventListener('abort', wake, { once: true });
  });
}

/**
 * Retry `fn` once per entry of BUNDLE_FETCH_BACKOFFS_MS, with that backoff, until
 * `signal` aborts: from then on no attempt starts and no backoff is slept.
 * A deadline that lands mid-attempt or mid-backoff ends the loop with a
 * DeadlineError, unless an earlier attempt failed in a way a retry would only
 * repeat (fetchFailureKind 'error', a 403 for one): that failure is what the
 * load throws, so the deadline doesn't turn it into a 'transient' one.
 */
async function withRetry<T>(
  label: string,
  signal: AbortSignal,
  fn: () => Promise<T>,
): Promise<T> {
  // The last failure an attempt itself returned, never the DeadlineError.
  let lastErr: unknown;
  for (let attempt = 0; attempt <= BUNDLE_FETCH_BACKOFFS_MS.length; attempt++) {
    // Reached by waking early from a backoff the deadline cut short.
    if (signal.aborted) break;
    try {
      return await untilDeadline(signal, fn());
    } catch (err) {
      // A refused file is deterministic: another download brings the same
      // bytes. Re-throw at once.
      if (isRefusedFile(err)) throw err;

      if (!(err instanceof DeadlineError)) lastErr = err;
      // No backoff left means that attempt was the last one.
      const delay = BUNDLE_FETCH_BACKOFFS_MS[attempt];
      if (delay === undefined || signal.aborted) break;
      Sentry.captureMessage(
        `takeit-bundle: ${label} attempt ${attempt + 1} failed, retrying`,
        {
          level: 'info',
          tags: { 'takeit.bundle.retry': String(attempt + 1) },
          extra: { error: String(err) },
        },
      );
      await sleepUnlessAborted(delay, signal);
    }
  }
  // The deadline ended the loop: it is the failure, unless an attempt already
  // failed in a way a retry would only repeat.
  if (
    signal.aborted &&
    (lastErr === undefined || fetchFailureKind(lastErr) === 'transient')
  ) {
    throw deadlineError();
  }
  throw lastErr;
}

// Private Vercel Blob stores: neither `entry.url` nor `entry.downloadUrl`
// is self-signed — both require a bearer token. The `?download=1` query
// param on downloadUrl only forces Content-Disposition; it does NOT auth.
// (Verified 2026-05-20 via direct probe — list() succeeds with the token
// but fetch() of either URL 403s without an Authorization header.)
function blobAuthHeaders(): Record<string, string> {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) throw new Error('BLOB_READ_WRITE_TOKEN not set');
  return { Authorization: `Bearer ${token}` };
}

/** A non-2xx Blob download, keeping its status for fetchFailureKind. */
class BlobDownloadError extends Error {
  readonly status: number;
  constructor(what: 'manifest' | 'bundle', res: Response) {
    super(`take-it ${what} fetch failed: ${res.status} ${res.statusText}`);
    this.name = 'BlobDownloadError';
    this.status = res.status;
  }
}

/** A file that is not the model its path and alert type asked for. */
class BundleIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BundleIdentityError';
  }
}

/**
 * Match on `.name` too, so the check survives any module-level class-identity
 * surprises that `instanceof` is sensitive to.
 */
function isSchemaError(err: unknown): boolean {
  return (
    err instanceof BundleSchemaError ||
    (err instanceof Error && err.name === 'BundleSchemaError')
  );
}

/** A file no second download would change: the wrong model, or a damaged one. */
function isRefusedFile(err: unknown): boolean {
  return err instanceof BundleIdentityError || isSchemaError(err);
}

/**
 * Why getBundle couldn't give the model the manifest entry asks for, for a
 * detect cron's run status. It then resolves null, or the last good model
 * (`servedVersion`).
 *   - 'transient': Blob didn't answer through every retry, or within
 *     BUNDLE_LOAD_DEADLINE_MS (a network error, a 5xx or 429, an aborted
 *     request, the deadline); the next run may load it;
 *   - 'error': a bad entry, which every later run hits too: the file is the
 *     wrong model or damaged, the manifest names no bundle for this alert
 *     type, or Blob refused the read (a 403 or 404, a missing token or blob,
 *     a manifest that isn't JSON).
 */
export interface BundleUnavailable {
  reason: string;
  kind: 'transient' | 'error';
  /** Set when getBundle resolves the last good model, of this version. */
  servedVersion?: string;
}

/**
 * Whether a manifest or bundle read that failed through every retry is
 * worth waiting out. A refused file isn't, and unrecognized failures count
 * as config problems ('error'), so a new failure mode goes red rather than
 * quiet. 'error' is what makes an entry bad (refreshBundle).
 */
function fetchFailureKind(err: unknown): BundleUnavailable['kind'] {
  if (isRefusedFile(err)) return 'error';
  if (err instanceof BlobDownloadError) {
    return err.status >= 500 || err.status === 429 ? 'transient' : 'error';
  }
  const unreachable =
    // fetch() rejects with a TypeError when no answer came back: 'fetch
    // failed', or 'terminated' for a body cut off mid-read (undici's two
    // messages, as in the SDK's own isNetworkError). Matched by message so
    // a TypeError from a code bug, or from the SDK choking on a changed
    // list() response (response.blobs.map), stays an 'error'.
    (err instanceof TypeError &&
      (err.message === 'fetch failed' || err.message === 'terminated')) ||
    // The SDK retries BlobServiceNotAvailable itself; list() throws it once
    // those retries run out on a Blob outage. BlobServiceRateLimited is not
    // retried by the SDK, only by withRetry above.
    err instanceof BlobServiceNotAvailable ||
    err instanceof BlobServiceRateLimited ||
    // The SDK also uses BlobUnknownError for a 'not_allowed' answer, a
    // permission problem it does not retry. That, too, counts as transient
    // here, because the class can't tell it from a Blob outage: a
    // persistent permission problem shows as 'partial' plus a Sentry
    // warning on every run, not as a red check-in.
    err instanceof BlobUnknownError ||
    // The deadline passed. What the signal's abort throws, by request:
    // list() throws BlobRequestAbortedError for a plain abort and for any
    // other abort reason but a TimeoutError one, which it rethrows as is
    // (@vercel/blob 3.0.1 `requestApi`, probed 2026-12-27; 2.x turned only an
    // AbortError into it and retried any other reason). fetch() or the read
    // of its body throws a DOMException, 'AbortError' for a plain abort and
    // 'TimeoutError' for AbortSignal.timeout (both probed on Node 24,
    // 2026-11-06). untilDeadline pre-empts them with a DeadlineError, so
    // those two names are only for an abort that gets here unwrapped.
    err instanceof BlobRequestAbortedError ||
    err instanceof DeadlineError ||
    (err instanceof Error &&
      (err.name === 'AbortError' || err.name === 'TimeoutError'));
  return unreachable ? 'transient' : 'error';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type AlertType = 'lottery' | 'silentboom';

interface ManifestPayload {
  lottery: string;
  silentboom: string;
}

interface CacheEntry {
  bundle: TakeitBundle;
  fetchedAt: number;
}

const CACHE: Partial<Record<AlertType, CacheEntry>> = {};

// NOT a type predicate: when this returns false, entry can still be a defined
// but stale CacheEntry. A predicate like `entry is CacheEntry` would falsely
// narrow `cached` to `undefined` after the early-return, breaking the
// stale-fallback path.
function isFresh(entry: CacheEntry | undefined): boolean {
  return (
    entry !== undefined && Date.now() - entry.fetchedAt < BUNDLE_REFRESH_TTL_MS
  );
}

/**
 * Fetch the manifest JSON from Vercel Blob.
 *
 * The manifest is the single editable pointer to whichever versions are
 * currently in production; rolling back is one Blob upload. It can be edited
 * by hand, so nothing about its shape is taken for granted.
 */
async function fetchManifest(
  signal: AbortSignal,
): Promise<Partial<ManifestPayload> | null> {
  const { blobs } = await list({ prefix: MANIFEST_PATH, abortSignal: signal });
  const entry = blobs.find((b) => b.pathname === MANIFEST_PATH);
  if (!entry) {
    throw new Error(`take-it manifest missing at ${MANIFEST_PATH}`);
  }
  // The signal covers the body too: res.json() rejects if it aborts mid-read.
  const res = await fetch(entry.downloadUrl, {
    headers: blobAuthHeaders(),
    signal,
  });
  if (!res.ok) throw new BlobDownloadError('manifest', res);
  return (await res.json()) as Partial<ManifestPayload> | null;
}

/**
 * Throws BundleIdentityError when the file says it is another model than
 * `alertType` and `blobPath` asked for. A file whose `alert_type` or
 * `version` isn't a string is left to assertBundleCompat, which refuses it.
 */
function assertBundleIdentity(
  parsed: unknown,
  alertType: AlertType,
  blobPath: string,
): void {
  const { alert_type: found, version } = (parsed ??
    {}) as Partial<TakeitBundle>;
  if (typeof found !== 'string' || typeof version !== 'string') return;
  if (
    found === alertType &&
    pathnameForVersion(alertType, version) === blobPath
  ) {
    return;
  }
  throw new BundleIdentityError(
    `take-it bundle at ${blobPath} is not the model asked for: asked for ${alertType}, found alert_type ${found}, version ${version}`,
  );
}

async function fetchBundleByPath(
  alertType: AlertType,
  blobPath: string,
  signal: AbortSignal,
): Promise<TakeitBundle> {
  const { blobs } = await list({ prefix: blobPath, abortSignal: signal });
  const entry = blobs.find((b) => b.pathname === blobPath);
  if (!entry) {
    throw new Error(`take-it bundle missing at ${blobPath}`);
  }
  const res = await fetch(entry.downloadUrl, {
    headers: blobAuthHeaders(),
    signal,
  });
  if (!res.ok) throw new BlobDownloadError('bundle', res);
  const bundle = (await res.json()) as TakeitBundle;
  // Identity first: a wrong model is reported as the wrong one, damaged or not.
  assertBundleIdentity(bundle, alertType, blobPath);
  assertBundleCompat(bundle); // throws BundleSchemaError on any failed check
  return bundle;
}

const lastGoodKey = (alertType: AlertType): string =>
  `takeit:last-good:v1:${alertType}`;

/**
 * Records `blobPath` as the last model that passed both checks. Not awaited,
 * so it adds no time to a run, and it never throws. The last write wins and
 * it is one path, so a repeat changes nothing. Around a rollback a slow write
 * from an instance that still held the withdrawn model can land last; the
 * next refresh of an instance on the current model corrects it.
 */
function recordLastGood(alertType: AlertType, blobPath: string): void {
  void writeLastGood(lastGoodKey(alertType), blobPath, LAST_GOOD_TTL_SEC);
}

/**
 * The model at the path recorded as last good, through the same two checks,
 * or null: nothing recorded, the record names `failedPath` (the entry's,
 * which just failed), or its file can't be loaded (a Sentry warning). Cached
 * only if no other run has cached a model meanwhile, and as already expired,
 * so every later call asks the manifest again and the corrected entry takes
 * over at once. It isn't recorded again.
 */
async function loadRecordedBundle(
  alertType: AlertType,
  failedPath: string | undefined,
  signal: AbortSignal,
): Promise<TakeitBundle | null> {
  // The default Redis client can take about a minute to give up, so the read
  // is under the deadline too; a read that misses it is nothing recorded.
  const recorded = await untilDeadline(
    signal,
    readLastGood<unknown>(lastGoodKey(alertType)),
  ).catch(() => null);
  if (typeof recorded !== 'string' || recorded === failedPath) return null;
  try {
    const bundle = await withRetry(`fetchLastGood:${alertType}`, signal, () =>
      fetchBundleByPath(alertType, recorded, signal),
    );
    CACHE[alertType] ??= { bundle, fetchedAt: 0 };
    return bundle;
  } catch (err) {
    Sentry.captureMessage('takeit.bundle.last_good_load_failed', {
      level: 'warning',
      extra: { alertType, recordedPath: recorded, error: errorMessage(err) },
    });
    return null;
  }
}

/**
 * Return the current bundle for `alertType`, or `null` if no bundle is
 * available and none is cached (fail-open path). In place of a bad manifest
 * entry's model it returns the last good one (see the header).
 *
 * Throws BundleSchemaError when the entry's file fails assertBundleCompat and
 * there is no last good model: bad Zod structure (including unequal per-node
 * tree array lengths), an unsupported xgb_json_schema, or an
 * isotonic.out_of_bounds other than 'clip'. Those are the only fail-closed
 * conditions here; the scorer's non-finite-logit guard fails per row, not
 * per bundle.
 *
 * A refresh that has not finished BUNDLE_LOAD_DEADLINE_MS after it started
 * is cut off, whichever request is stuck, and fails like any other. Cut while
 * it is still asking for the entry's model, that is no answer (the stale
 * bundle if there is one, else null reported as 'transient'), unless the
 * last attempt of that request to fail before the cut failed with 'error',
 * which keeps it a bad entry. Cut while it is reading the record or the
 * recorded model for a bad entry, it ends with no last good model: null
 * reported as 'error', or a throw for a damaged file.
 *
 * `onUnavailable` is called at most once, just before getBundle resolves:
 * with why it resolves null, or, with `servedVersion`, why it resolves the
 * last good model in place of the entry's. Not when it serves a stale bundle
 * because Blob didn't answer (scoring still works), and not when it throws.
 */
export async function getBundle(
  alertType: AlertType,
  onUnavailable?: (unavailable: BundleUnavailable) => void,
): Promise<TakeitBundle | null> {
  const cached: CacheEntry | undefined = CACHE[alertType];
  if (cached !== undefined && isFresh(cached)) return cached.bundle;

  // One signal for every Blob request of the refresh. The Upstash read takes
  // none, so untilDeadline's race alone bounds it. abort() takes no reason.
  // That was on purpose for the 2.x SDK: its list() stopped on an AbortError
  // only, and retried any other reason (AbortSignal.timeout() included) with
  // its own backoff. @vercel/blob 3.0.1 stops on every reason (a TimeoutError
  // is rethrown as is), so the choice no longer matters to the SDK; it stays
  // because the tests pin the AbortError reason.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), BUNDLE_LOAD_DEADLINE_MS);
  try {
    return await refreshBundle(
      alertType,
      cached,
      deadline.signal,
      onUnavailable,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function refreshBundle(
  alertType: AlertType,
  cached: CacheEntry | undefined,
  signal: AbortSignal,
  onUnavailable?: (unavailable: BundleUnavailable) => void,
): Promise<TakeitBundle | null> {
  // Every refresh that didn't end with the entry's model returns through
  // here, the one place that tells a bad entry ('error') from no answer.
  const giveUp = async (
    err: unknown,
    reason: string,
    entryPath?: string,
  ): Promise<TakeitBundle | null> => {
    const kind = fetchFailureKind(err);
    // No answer: a cached bundle serves, without a word to the caller.
    if (kind === 'transient' && cached) return cached.bundle;
    // A bad entry: the last good model serves, the cached one (whatever its
    // age, and left as it is) before the recorded one.
    const lastGood =
      kind === 'transient'
        ? null
        : (cached?.bundle ??
          (await loadRecordedBundle(alertType, entryPath, signal)));
    // A damaged file with nothing to take its place: fail closed.
    if (!lastGood && isSchemaError(err)) throw err;
    onUnavailable?.({ reason, kind, servedVersion: lastGood?.version });
    return lastGood;
  };

  let manifest: Partial<ManifestPayload> | null;
  try {
    manifest = await withRetry('fetchManifest', signal, () =>
      fetchManifest(signal),
    );
  } catch (err) {
    Sentry.captureMessage('takeit.bundle.manifest_fetch_failed', {
      level: 'warning',
      extra: { error: errorMessage(err), alertType },
    });
    return giveUp(err, `Take-It manifest unavailable: ${errorMessage(err)}`);
  }

  // `null` and other non-objects have no entry either.
  const targetPath: unknown = manifest?.[alertType];
  if (typeof targetPath !== 'string' || !targetPath) {
    Sentry.captureMessage('takeit.bundle.manifest_missing_alert_type', {
      level: 'warning',
      extra: { alertType, manifestKeys: Object.keys(manifest ?? {}) },
    });
    const missing = new Error(`Take-It manifest names no ${alertType} bundle`);
    return giveUp(missing, missing.message);
  }

  // Skip the heavy bundle fetch if the manifest still points to the cached
  // version — only the manifest fetch (~hundreds of bytes) cost was paid.
  // Recorded here too: after a rollback an instance that holds the old model
  // never downloads it again, and the record must not go on naming the
  // withdrawn one.
  if (
    cached &&
    pathnameForVersion(alertType, cached.bundle.version) === targetPath
  ) {
    CACHE[alertType] = { bundle: cached.bundle, fetchedAt: Date.now() };
    recordLastGood(alertType, targetPath);
    return cached.bundle;
  }

  try {
    const bundle = await withRetry(`fetchBundle:${alertType}`, signal, () =>
      fetchBundleByPath(alertType, targetPath, signal),
    );
    CACHE[alertType] = { bundle, fetchedAt: Date.now() };
    recordLastGood(alertType, targetPath);
    return bundle;
  } catch (err) {
    Sentry.captureException(err as Error, { extra: { alertType, targetPath } });
    return giveUp(
      err,
      `Take-It bundle ${targetPath} unavailable: ${errorMessage(err)}`,
      targetPath,
    );
  }
}

/** Pathname format: `takeit/{alertType}_classifier_{version}.json` */
function pathnameForVersion(alertType: AlertType, version: string): string {
  return `takeit/${alertType}_classifier_${version}.json`;
}

/** Test-only escape hatch for clearing the in-process cache. */
export function _resetBundleCacheForTests(): void {
  delete CACHE.lottery;
  delete CACHE.silentboom;
}
