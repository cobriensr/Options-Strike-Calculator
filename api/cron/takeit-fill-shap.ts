/**
 * GET /api/cron/takeit-fill-shap
 *
 * Phase 3d of takeit-phase3-production-scoring-2026-05-16.md.
 *
 * Every 2 min: find lottery + silent-boom alerts with takeit_prob populated
 * but takeit_top_features still NULL, POST a batch to the Railway sidecar's
 * /takeit/explain endpoint, write the SHAP top-3 green / top-3 red flags
 * back to Postgres.
 *
 * Each row goes out with `version`, the bundle version that scored it: the
 * stored `takeit_model_version` up to its first `+` (a backfilled row carries
 * a `+backfill-strict-v1` tag after the bundle version). The cron sends it
 * and relies on the sidecar to explain the row with the model it names; a
 * sidecar that does not read the key yet ignores it, so this can ship ahead
 * of one that does (Tasks 4 and 5 of
 * docs/superpowers/specs/2026-12-20-sidecar-shap-version-and-sentry-dedupe-design.md).
 * A row with no stored version is not selected, because there is no version to
 * send for it. A version outside VERSION_PATTERN is never sent.
 *
 * Required config: `SIDECAR_TAKEIT_URL` and `SIDECAR_TAKEIT_SECRET`. Both
 * are set in Vercel production, so a miss means a dropped or renamed
 * variable. The run then reports 'error' and raises
 * `takeit.shap_fill.config_missing` (naming the variables, never their
 * values); a green cron over a tile that silently never gets SHAP flags is
 * the failure to avoid. The detect path doesn't depend on this — takeit_prob
 * is already populated; top_features is the optional flags-on-the-tile
 * decoration.
 *
 * Status (R4: a run never reports `success` over a row it left unfilled).
 * Each alert type is a leg; the run reports the worst of the two:
 *   - nothing to fill, or every selected row filled → 'success'
 *   - sidecar transport failure (unreachable, timeout, 5xx, 429), or rows
 *     missing from an otherwise good answer → 'partial'. The next tick
 *     retries: an unfilled row keeps `takeit_top_features IS NULL`, so it
 *     stays in the shap-backlog partial index (migration #184) and gets
 *     selected again.
 *   - sidecar 4xx other than 429 (auth / config), or a 200 body that is not
 *     the contract (not JSON, wrong shape) → 'error': retrying the same call
 *     won't help. Returned, not thrown, so each still raises exactly one
 *     Sentry event from here and the cron monitor goes red.
 *   - a row whose version fails the version pattern is never sent: 'error'
 *     (`invalid_version`) with one Sentry error naming the ids. The other
 *     rows are still sent and filled.
 *   - rows the sidecar names in `unexplained` (a key only a sidecar that loads
 *     a model per version sends) stay unfilled for the next tick:
 *     `unknown_version` (its model file is missing, which someone must fix)
 *     is an 'error' with one Sentry error naming the versions; `load_failed`
 *     (the model file could not be loaded: Blob unreachable, or the file would
 *     not unpickle or lacks its model or feature list; the sidecar reports
 *     that itself) is a 'partial' with no message of its own.
 *   - DB write failure → captured once here. A Neon blip (retryable, the
 *     same classifier the detect crons use) is a warning and 'partial': the
 *     row stays IS NULL, so the next tick retries it. Anything else is a
 *     broken query, an error and 'error'. The other leg still runs.
 *   - A failed SELECT is not caught: it throws to the cron wrapper (500,
 *     one captureException, `error` run), as before.
 * A leg's status is the worst of what happened in it, and its `reason` lists
 * every reason, worst first, comma-separated: a lesser problem never hides
 * behind a worse one.
 *
 * Counters stay in the Axiom `meta` (the `lottery` / `silentboom` legs);
 * the top-level `status`, `rows` and `message` are existing columns.
 */

import { z } from 'zod';

import { getDb, isRetryableDbError, withDbRetry } from '../_lib/db.js';
import {
  withCronInstrumentation,
  type CronResult,
  type CronStatus,
} from '../_lib/cron-instrumentation.js';
import { Sentry } from '../_lib/sentry.js';

// 100 (down from 500 on 2026-05-21). 500-row batches drove the
// Railway sidecar's /takeit/explain past the edge-proxy timeout —
// each call ran shap.TreeExplainer on the full batch and produced
// recurring `takeit.shap_fill.sidecar_non_2xx` 502s with no
// matching sidecar Sentry exception. With explainer caching now
// in place (see sidecar/src/takeit_bundles.py:_download_bundle) the
// remaining per-batch cost is `explainer.shap_values(X)` itself,
// which scales with N_rows — 100 keeps a single call well under
// the edge-proxy budget while the 2-minute cron cadence drains
// any backlog inside a few ticks.
//
// It also bounds the write: one UPDATE per alert type per run carries at
// most this many rows, under the ~500-row chunk size the repo batches at,
// so the write is never chunked.
const BATCH_SIZE = 100;
// Per-call cap on the sidecar fetch, an operational knob: it keeps a hung
// sidecar from running the function to its limit. Arithmetic: 2 legs x 20 s
// = 40 s, under the 60 s `maxDuration` for this file in vercel.json, which
// leaves 20 s for the two SELECTs and two UPDATEs. The signal also covers
// the body read; the abort (a TimeoutError) lands in sidecarUnreachable and
// reports 'partial'.
const SIDECAR_TIMEOUT_MS = 20_000;
// Phase 3d follow-up: read the persisted `takeit_features` JSONB written
// by the detect crons (scoreLottery / scoreSilentBoom return the same
// feature dict they used to score the prob). The sidecar consumes it
// directly — no re-derivation, no raw-row passthrough that would miss
// the derived flags + one-hot encoded categoricals the model was trained
// on. Rows where takeit_features IS NULL are skipped (legacy fires
// pre-migration #157 just stay unflagged forever).

type AlertType = 'lottery' | 'silentboom';

/**
 * BIGSERIAL: the Neon driver returns int8 as a STRING at runtime (see
 * enrich-lottery-outcomes.ts), though the sidecar and the tests also use
 * numbers. Ids are compared as strings and never arithmetic'd.
 */
type AlertId = string | number;

interface SidecarRequestRow {
  alert_id: AlertId;
  features: Record<string, number | null>;
  /** The bundle version that scored the row, as `sendableVersion` cuts it. */
  version: string;
}

interface FillCandidateRow {
  id: AlertId;
  takeit_features: Record<string, number | null> | null;
  takeit_model_version: string | null;
}

// The only versions this cron sends: the global constraint of the 2026-12-20
// sidecar spec. A stored value outside it is held back and reported
// (`invalid_version`). Task 5 of that spec has the sidecar check each row's
// version against the same pattern.
const VERSION_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

// The /takeit/explain contract (sidecar/src/takeit_server.py): one result per
// request row the sidecar could explain, echoing the alert_id it was sent.
// feature_value is a number or null there; the tile types it `unknown`, so no
// stricter here.
const contributionSchema = z.object({
  name: z.string(),
  shap_value: z.number(),
  feature_value: z.unknown(),
});

// A row the sidecar could not explain, with why (the contract of Task 5 of the
// 2026-12-20 sidecar spec): `unknown_version` is a model file that is not
// there, `load_failed` one that could not be loaded (Blob unreachable, or the
// file would not unpickle or lacks its model or feature list). Anything else is
// the contract broken.
const unexplainedSchema = z.object({
  alert_id: z.union([z.string(), z.number()]),
  version: z.string(),
  reason: z.enum(['unknown_version', 'load_failed']),
});

const sidecarResponseSchema = z.object({
  results: z.array(
    z.object({
      alert_id: z.union([z.string(), z.number()]),
      top_positive: z.array(contributionSchema),
      top_negative: z.array(contributionSchema),
    }),
  ),
  // Optional: a sidecar that does not name the rows it could not explain
  // leaves the key out, and that is not a malformed answer.
  unexplained: z.array(unexplainedSchema).optional(),
});

type SidecarResult = z.infer<typeof sidecarResponseSchema>['results'][number];
type SidecarUnexplained = z.infer<typeof unexplainedSchema>;

type LegStatus = Exclude<CronStatus, 'skipped'>;

/** One alert type's outcome. Lands in the Axiom `meta` as-is. */
interface FillLeg {
  status: LegStatus;
  /** Rows the backlog SELECT returned. */
  scanned: number;
  /** Rows this run's UPDATE actually wrote (RETURNING). */
  updated: number;
  /** Rows left unfilled by a sidecar or DB problem, to be retried. */
  failed: number;
  /**
   * Rows the sidecar answered but the IS NULL guard skipped: filled by
   * another run, or by an earlier attempt of this UPDATE that committed
   * after withDbRetry's per-attempt timeout.
   */
  alreadyFilled: number;
  reason?: string;
}

type SidecarOutcome =
  | { ok: true; results: SidecarResult[]; unexplained: SidecarUnexplained[] }
  | { ok: false; status: Exclude<LegStatus, 'success'>; reason: string };

/** One thing that went wrong in a leg: how bad, and its short name. */
interface LegProblem {
  status: Exclude<LegStatus, 'success'>;
  reason: string;
}

const STATUS_RANK: Record<LegStatus, number> = {
  success: 0,
  partial: 1,
  error: 2,
};

function worstStatus(a: LegStatus, b: LegStatus): LegStatus {
  return STATUS_RANK[a] >= STATUS_RANK[b] ? a : b;
}

/**
 * A leg's status and reason from everything that went wrong in it: the worst
 * status, and every reason worst first (equal ones in the order they were
 * found), so a lesser problem never hides behind a worse one.
 */
function settle(problems: LegProblem[]): Pick<FillLeg, 'status' | 'reason'> {
  if (problems.length === 0) return { status: 'success' };
  return {
    status: problems.reduce<LegStatus>(
      (worst, problem) => worstStatus(worst, problem.status),
      'success',
    ),
    reason: [...problems]
      .sort((a, b) => STATUS_RANK[b.status] - STATUS_RANK[a.status])
      .map((problem) => problem.reason)
      .join(','),
  };
}

/**
 * The version to send for a stored `takeit_model_version`: the value up to its
 * first `+` (`scripts/backfill-takeit-scores.mjs` appends
 * `+backfill-strict-v1` to the bundle version), or null when that does not
 * match VERSION_PATTERN.
 */
function sendableVersion(stored: unknown): string | null {
  if (typeof stored !== 'string') return null;
  const plus = stored.indexOf('+');
  const version = plus === -1 ? stored : stored.slice(0, plus);
  return VERSION_PATTERN.test(version) ? version : null;
}

function sidecarUnreachable(
  alertType: AlertType,
  err: unknown,
): SidecarOutcome {
  Sentry.captureMessage('takeit.shap_fill.sidecar_unreachable', {
    level: 'warning',
    extra: {
      alertType,
      error: err instanceof Error ? err.message : String(err),
    },
  });
  return { ok: false, status: 'partial', reason: 'sidecar_unreachable' };
}

function sidecarMalformed(
  alertType: AlertType,
  detail: string,
): SidecarOutcome {
  Sentry.captureMessage('takeit.shap_fill.sidecar_malformed_response', {
    level: 'error',
    extra: { alertType, detail },
  });
  return { ok: false, status: 'error', reason: 'sidecar_malformed_response' };
}

/**
 * POST one batch to /takeit/explain and classify what comes back. A transport
 * problem is 'partial' (a later call can succeed); a response that breaks the
 * contract is 'error' (the same call will fail the same way).
 */
async function explainBatch(
  sidecarUrl: string,
  sidecarSecret: string,
  alertType: AlertType,
  sidecarRows: SidecarRequestRow[],
): Promise<SidecarOutcome> {
  let res: Response;
  try {
    res = await fetch(`${sidecarUrl}/takeit/explain`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sidecarSecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ alert_type: alertType, rows: sidecarRows }),
      signal: AbortSignal.timeout(SIDECAR_TIMEOUT_MS),
    });
  } catch (err) {
    return sidecarUnreachable(alertType, err);
  }

  if (!res.ok) {
    // 5xx and 429 are the sidecar (or its edge proxy) being down, slow or
    // busy; any other 4xx is a bad secret or request, a bug that pages.
    const transient = res.status >= 500 || res.status === 429;
    Sentry.captureMessage('takeit.shap_fill.sidecar_non_2xx', {
      level: transient ? 'warning' : 'error',
      extra: { alertType, status: res.status, statusText: res.statusText },
    });
    return {
      ok: false,
      status: transient ? 'partial' : 'error',
      reason: `sidecar_${res.status}`,
    };
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch (err) {
    // A body that parses as nothing is the contract broken. Anything else
    // thrown here (the stream cut mid-read) is the transport failing.
    if (err instanceof SyntaxError) {
      return sidecarMalformed(alertType, 'body is not JSON');
    }
    return sidecarUnreachable(alertType, err);
  }

  const parsed = sidecarResponseSchema.safeParse(body);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    return sidecarMalformed(alertType, detail);
  }
  return {
    ok: true,
    results: parsed.data.results,
    unexplained: parsed.data.unexplained ?? [],
  };
}

/**
 * Write the SHAP flags for `ids` in one UPDATE ... FROM unnest, the repo's
 * batch shape (see lockTapeOutcomes in enrich-lottery-outcomes.ts). The
 * `IS NULL` guard keeps a concurrent fill from being overwritten (R6);
 * RETURNING counts the rows this call really wrote. `features` is one JSON
 * text per id, cast to jsonb server-side (the gexbot-store.ts shape).
 */
async function writeTopFeatures(
  db: ReturnType<typeof getDb>,
  alertType: AlertType,
  ids: AlertId[],
  features: string[],
): Promise<number> {
  const written =
    alertType === 'lottery'
      ? await withDbRetry(
          () => db`
            UPDATE lottery_finder_fires AS t
               SET takeit_top_features = u.f::jsonb
              FROM unnest(${ids}::bigint[], ${features}::text[]) AS u(id, f)
             WHERE t.id = u.id
               AND t.takeit_top_features IS NULL
            RETURNING t.id
          `,
          2,
          10_000,
        )
      : await withDbRetry(
          () => db`
            UPDATE silent_boom_alerts AS t
               SET takeit_top_features = u.f::jsonb
              FROM unnest(${ids}::bigint[], ${features}::text[]) AS u(id, f)
             WHERE t.id = u.id
               AND t.takeit_top_features IS NULL
            RETURNING t.id
          `,
          2,
          10_000,
        );
  return written.length;
}

async function fillForAlertType(
  alertType: AlertType,
  sidecar: { url: string; secret: string },
): Promise<FillLeg> {
  const db = getDb();

  // Pull the most-recent unflagged rows first — they're the most useful to
  // surface flags for in the live UI. We project only what the sidecar needs:
  // the id, the persisted takeit_features (the JSONB blob already carries the
  // full bundle-shaped feature vector the detect cron persisted) and the
  // version of the bundle that scored the row.
  // Filter on takeit_features IS NOT NULL: legacy rows pre-migration #157
  // can't get SHAP retroactively (no captured features at fire time) and
  // are skipped on purpose. Filter on takeit_model_version IS NOT NULL: a row
  // with no version has none to send. The detect crons write prob, version
  // and features together, so this strands nothing that has features.
  const rows =
    alertType === 'lottery'
      ? ((await withDbRetry(
          () => db`
            SELECT id, takeit_features, takeit_model_version
            FROM lottery_finder_fires
            WHERE takeit_prob IS NOT NULL
              AND takeit_features IS NOT NULL
              AND takeit_model_version IS NOT NULL
              AND takeit_top_features IS NULL
            ORDER BY id DESC
            LIMIT ${BATCH_SIZE}
          `,
          2,
          10_000,
        )) as FillCandidateRow[])
      : ((await withDbRetry(
          () => db`
            SELECT id, takeit_features, takeit_model_version
            FROM silent_boom_alerts
            WHERE takeit_prob IS NOT NULL
              AND takeit_features IS NOT NULL
              AND takeit_model_version IS NOT NULL
              AND takeit_top_features IS NULL
            ORDER BY id DESC
            LIMIT ${BATCH_SIZE}
          `,
          2,
          10_000,
        )) as FillCandidateRow[]);

  if (rows.length === 0) {
    return {
      status: 'success',
      scanned: 0,
      updated: 0,
      failed: 0,
      alreadyFilled: 0,
    };
  }

  // Build the request body. takeit_features is already the bundle-shaped
  // dict (one-hots + derived flags) produced by scoreLottery/scoreSilentBoom
  // — ship it through unchanged so the sidecar's SHAP TreeExplainer sees
  // exactly the same matrix the prob scorer used. A row whose version fails
  // VERSION_PATTERN is held back, counted and reported instead.
  const sidecarRows: SidecarRequestRow[] = [];
  const invalid: FillCandidateRow[] = [];
  for (const r of rows) {
    if (r.takeit_features === null) continue;
    const version = sendableVersion(r.takeit_model_version);
    if (version === null) {
      invalid.push(r);
    } else {
      sidecarRows.push({
        alert_id: r.id,
        features: r.takeit_features,
        version,
      });
    }
  }

  const problems: LegProblem[] = [];
  if (invalid.length > 0) {
    // One message per leg per run, however many rows: a bad version is a bug
    // in whatever wrote it, and every one of those rows fails the same way.
    Sentry.captureMessage('takeit.shap_fill.invalid_version', {
      level: 'error',
      extra: {
        alertType,
        ids: invalid.map((r) => r.id),
        versions: [
          ...new Set(
            invalid.map((r) => String(r.takeit_model_version).slice(0, 80)),
          ),
        ],
      },
    });
    problems.push({ status: 'error', reason: 'invalid_version' });
  }
  if (sidecarRows.length === 0) {
    // Nothing to send. With nothing invalid either, that is a clean run; with
    // invalid rows it is not, and they are the failed ones.
    return {
      ...settle(problems),
      scanned: rows.length,
      updated: 0,
      failed: invalid.length,
      alreadyFilled: 0,
    };
  }

  const outcome = await explainBatch(
    sidecar.url,
    sidecar.secret,
    alertType,
    sidecarRows,
  );
  if (!outcome.ok) {
    return {
      ...settle([
        ...problems,
        { status: outcome.status, reason: outcome.reason },
      ]),
      scanned: rows.length,
      updated: 0,
      failed: rows.length,
      alreadyFilled: 0,
    };
  }

  // Walk the rows we SENT, not the answer: only a requested id can be
  // written (a stray or duplicated echo is ignored), and the arrays stay
  // aligned. The DB's own id goes into the UPDATE, never the echoed one.
  const answers = new Map<string, string>();
  for (const result of outcome.results) {
    answers.set(
      String(result.alert_id),
      JSON.stringify({
        positive: result.top_positive,
        negative: result.top_negative,
      }),
    );
  }
  const unexplained = new Map<string, SidecarUnexplained['reason']>();
  for (const entry of outcome.unexplained) {
    unexplained.set(String(entry.alert_id), entry.reason);
  }
  const ids: AlertId[] = [];
  const features: string[] = [];
  const unknownVersion: SidecarRequestRow[] = [];
  let loadFailed = 0;
  for (const sent of sidecarRows) {
    const key = String(sent.alert_id);
    const stored = answers.get(key);
    if (stored !== undefined) {
      ids.push(sent.alert_id);
      features.push(stored);
    } else if (unexplained.get(key) === 'unknown_version') {
      unknownVersion.push(sent);
    } else if (unexplained.get(key) === 'load_failed') {
      loadFailed += 1;
    }
  }
  if (unknownVersion.length > 0) {
    // The sidecar reports no model file for this version: an upload went
    // wrong and someone must fix it, so this pages (and the row is retried
    // every tick until then).
    Sentry.captureMessage('takeit.shap_fill.unknown_version', {
      level: 'error',
      extra: {
        alertType,
        versions: [...new Set(unknownVersion.map((r) => r.version))],
        ids: unknownVersion.map((r) => r.alert_id),
      },
    });
    problems.push({ status: 'error', reason: 'unknown_version' });
  }
  if (loadFailed > 0) {
    // The sidecar could not load the model file (Blob unreachable, or the file
    // would not unpickle or lacks its model or feature list). It reports that
    // itself (it files the exception), so there is nothing more to say from here.
    problems.push({ status: 'partial', reason: 'load_failed' });
  }
  const unexplainedCount = unknownVersion.length + loadFailed;
  const missing = sidecarRows.length - ids.length - unexplainedCount;
  if (missing > 0) {
    Sentry.captureMessage('takeit.shap_fill.rows_missing', {
      level: 'warning',
      extra: {
        alertType,
        requested: sidecarRows.length,
        answered: ids.length,
        unexplained: unexplainedCount,
      },
    });
    problems.push({ status: 'partial', reason: 'rows_missing' });
  }

  let updated = 0;
  if (ids.length > 0) {
    try {
      updated = await writeTopFeatures(db, alertType, ids, features);
    } catch (err) {
      // Captured here, once: a returned status never reaches the wrapper's
      // own captureException. A Neon blip degrades one run (warning,
      // 'partial': the rows stay IS NULL and the next tick retries them);
      // any other rejection is a broken query, a bug that pages (error).
      const transient = isRetryableDbError(err);
      Sentry.captureException(err, {
        level: transient ? 'warning' : 'error',
        fingerprint: ['takeit-fill-shap', alertType, 'write-failed'],
        tags: { 'takeit.alert_type': alertType },
        extra: { alertType, where: 'takeit-fill-shap.write', rows: ids.length },
      });
      return {
        ...settle([
          ...problems,
          {
            status: transient ? 'partial' : 'error',
            reason: 'db_write_failed',
          },
        ]),
        scanned: rows.length,
        updated: 0,
        failed: rows.length,
        alreadyFilled: 0,
      };
    }
  }

  return {
    ...settle(problems),
    scanned: rows.length,
    updated,
    // A row the sidecar answered but the IS NULL guard skipped is already
    // filled: by another run, or by an earlier attempt of this UPDATE that
    // committed after withDbRetry's per-attempt timeout. Not a failure.
    failed: invalid.length + unexplainedCount + missing,
    alreadyFilled: ids.length - updated,
  };
}

async function takeitFillShapHandler(): Promise<CronResult> {
  // Checked once for the run, not per leg. Names only, never values.
  const url = process.env.SIDECAR_TAKEIT_URL;
  const secret = process.env.SIDECAR_TAKEIT_SECRET;
  if (!url || !secret) {
    const missing = [
      ...(url ? [] : ['SIDECAR_TAKEIT_URL']),
      ...(secret ? [] : ['SIDECAR_TAKEIT_SECRET']),
    ];
    Sentry.captureMessage('takeit.shap_fill.config_missing', {
      level: 'error',
      extra: { missing },
    });
    return {
      status: 'error',
      rows: 0,
      message: `config missing: ${missing.join(', ')}`,
      metadata: { missing },
    };
  }
  const sidecar = { url, secret };

  const lottery = await fillForAlertType('lottery', sidecar);
  const silentboom = await fillForAlertType('silentboom', sidecar);

  const unhealthy = [
    ['lottery', lottery],
    ['silentboom', silentboom],
  ] as const;
  const problems = unhealthy
    .filter(([, leg]) => leg.status !== 'success')
    .map(([name, leg]) => `${name}: ${leg.reason ?? leg.status}`);

  return {
    status: worstStatus(lottery.status, silentboom.status),
    rows: lottery.updated + silentboom.updated,
    ...(problems.length > 0 ? { message: problems.join('; ') } : {}),
    metadata: { lottery, silentboom },
  };
}

export default withCronInstrumentation(
  'takeit-fill-shap',
  takeitFillShapHandler,
  // No UW call: the only upstream is the Railway sidecar. The cron is
  // monitored, and a required-but-missing UW_API_KEY would 500 in cronGuard
  // before the check-in, paging a missed run for an unused dependency.
  { requireApiKey: false },
);
