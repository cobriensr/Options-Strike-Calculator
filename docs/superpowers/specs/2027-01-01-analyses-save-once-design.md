# An analysis is saved once

**Goal:** a slow database can no longer store one analysis as several rows, and an analysis that was saved is rarely reported as not saved.

**Status:** the owner approved the fix on 2027-01-01 ("Build both"): this one second, after the Sentry capture fix. The build waits for two things to be on `main`:

- **The analyze repair branch** (`fix/analyze-response-repair`), all of it, because it changes the same save loop.
- **The Sentry capture fix** (`fix/sentry-capture-hold`), by the owner's order.

`2027-01-01-review-chain-design.md` waits for the repair branch too, and also edits `db-analyses.ts` and its tests, in other functions. By default this one goes first, because it is smaller. Whichever lands second rebases before its owner read, so nothing is read twice.

What this doc says about that branch's Task 10 comes from its plan, because Task 10 isn't built yet: re-read the landed save code before building.

**Owner read:** yes. The repair plan counts the save loop as one, because it decides what is saved (`2027-01-01-analyze-response-repair.md`, "Owner reads"). So: a Strict review, then Astra on the diff, then the owner.

## Today

The names below are on `main` unless a line says otherwise.

- **`saveAnalysis`** (`api/_lib/db-analyses.ts`) runs a plain `INSERT INTO analyses` inside `withDbRetry(…, 2, 10_000)`: three attempts of 10 seconds each.
- **`withDbRetry`** (`api/_lib/db.ts`) races each attempt against a timer. Its own comment says the race "abandons the request rather than cancelling it". An abandoned INSERT can still commit.
- **The save loop in `api/analyze.ts`** (`DB_SAVE_ATTEMPTS = 3`) calls `saveAnalysis` up to three times, so one analysis can send up to nine INSERTs.
- **`analyses`** has no unique key except its SERIAL `id` (`initDb`), so the database accepts every copy.

Two things follow. Both were reproduced with the real functions and the real Neon driver's calls answered by an in-memory Postgres:

| Case                                      | Rows stored | What the code reports |
| ----------------------------------------- | ----------- | --------------------- |
| The first INSERT answers late             | 2           | saved                 |
| Every INSERT answers late                 | 9           | not saved             |
| The INSERT commits, but the reply is lost | 2           | saved                 |

**What a copy does.** `findSimilarAnalyses` (`api/_lib/embeddings.ts`) gives the analyze prompt the three nearest past analyses and doesn't drop copies, so one past day can fill more than one of the three places. The journal shows the copy too.

A review stored twice also has its lessons curated twice: `api/cron/curate-lessons.ts` picks reviews by row id, and the key of `lessons` is the row id and the text.

**How often: unknown.** No copy has been seen, but there has been little chance to see one. In the newest weekly backup (2026-12-27), no two of the 251 rows share a `full_response`. Only 3 of them were saved since `saveAnalysis` got its timed retries (`6e0b24d1b`, 2026-06-08), the last on 2026-07-24. The save loop is older (2026-03-19, 159 rows), so those rows say something about the lost-reply case, but nothing about late answers. What is certain is that the cost of a copy is small, and that the fault grows with use and with a slow database.

**A unique key on (date, entry_time, mode) would be wrong.** In the same backup, 9 groups of rows share those three values with different answers: real re-runs, which must all be kept.

## Design

**1. The id is reserved before the first INSERT.** A new `reserveAnalysisId()` in `db-analyses.ts` runs `SELECT nextval(pg_get_serial_sequence('analyses', 'id')) AS id` inside `withDbRetry(…, 2, 10_000)` and returns `Number(rows[0]?.id)`. `api/cron/curate-lessons.ts` already reserves lesson ids this way.

- **The conversion matters.** `nextval` is a bigint, which the Neon driver returns as a string and pglite as a number, so a check on the raw value would pass every pglite test and fail every save in production.
- **If the converted value isn't a positive integer, it throws.** `nextval` of a missing sequence gives `null`, not an error.

In the save loop, `analysisId` is declared before the loop, and the first line of each attempt's `try` is `analysisId ??= await reserveAnalysisId()`. A failed reservation fails that attempt, and the next one tries again. Once reserved, the id stays the same for every later attempt, with one exception (point 3).

**2. The INSERT names the id and ignores its own copy.** `saveAnalysis(context, analysis, id, snapshotId?, promptHash?)`: the id is a required third argument, so the tests that read the first two by position still read the right ones. The statement becomes `INSERT INTO analyses (id, …) VALUES (…) ON CONFLICT (id) DO NOTHING RETURNING id`.

**3. An id that holds another analysis is an error, and that id is given up.** `DO NOTHING` alone would hide a real clash: if the sequence is behind the table, as after a restore that copies ids in, the new analysis would vanish and be reported as saved. So when the INSERT returns no row, `saveAnalysis` calls `isAnalysisSaved(id, analysis)`, and if that answers false it throws an `AnalysisIdTakenError` (new, exported from `db-analyses.ts`), `analyses id <id> holds another analysis`.

The loop's `catch` then sets `analysisId` back to `null`, after the third attempt too, or the Sentry issue would carry the id of someone else's row. The next attempt reserves a new id. That is how the code on `main` gets past a clash today: its next INSERT draws the next id. It can't make a copy, because none of our INSERTs can commit under an id that another row holds.

**4. `isAnalysisSaved(id, analysis)`** is new in `db-analyses.ts`: `SELECT 1 FROM analyses WHERE id = ${id} AND full_response = ${JSON.stringify(analysis)}::jsonb`, inside `withDbRetry(…, 0, 10_000)` (one attempt). It returns whether a row came back, and a database error rejects.

**5. Before it reports a failed save, the handler checks.** This is for the save path only, after its last attempt failed. An answer the repair branch skips as unsaveable never reserves an id and never reaches this check: its own signals stay as they are. If an id is held, the handler awaits `isAnalysisSaved`:

| Answer                     | What happens                                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The row is there           | The analysis counts as saved: the reply has no `notSaved`, `metrics.dbSave('analyses', true)`, and a `warn` log, `analyze DB save confirmed after every attempt failed; embedding skipped`, with `analysisId`. No Sentry issue |
| No such row, or no id held | It counts as not saved: the reply carries `notSaved: true`, `metrics.dbSave('analyses', false)`, the `error` log and the Sentry issue                                                                                          |
| The check fails            | The same as no such row, plus a `warn` log of the check's own error. It never throws into the handler, which would replace the analysis with an error line                                                                     |

`notSaved` is the repair branch's reply field (its Task 10), and the card shows it as "This answer wasn't saved, so it won't appear in history."

The Sentry message changes from `analyze DB save exhausted all retries` (the repair branch's) to `analyze DB save not confirmed`. Level and tag stay. `extra` keeps `lastError` and `attempts` and gains `analysisId` (or `null`) and `check`: `'no row'`, `'failed'` or `'no id'`. The `error` log line uses the same new message. The branch's own `waitUntil(Sentry.flush(2000)…)` stays as it is. The capture fix makes it a second flush, which does no harm, and its tests' call counts are settled when those two meet, before this build.

**6. The embedding goes to this row only.** `saveAnalysisEmbedding(id, embedding)` updates `WHERE id = ${id}`. Today it takes the date, entry time and mode, and fills every row with those values whose embedding is missing. So when a first run has no embedding, a re-run of the same date, time and mode writes its own onto both, and `findSimilarAnalyses` then ranks the first run by another answer. That can happen today, after any failed embedding. Point 5 leaves rows without one on purpose, so it is fixed here. Tried in the in-memory Postgres with two such runs: today's statement gave both rows the second run's embedding, and this one changed only the second row.

**What can still be wrong.** If the database is still slow or unreachable when the check runs, its one attempt fails, after 10 seconds at most; and an INSERT can commit after the check. Either way a stored analysis gets the "wasn't saved" line and a Sentry issue, which is why the message says "not confirmed". The issue carries the id, so the row can be looked up. The check isn't retried, because the owner is waiting for the reply.

**The rules, run.** The statements above ran in an in-memory Postgres:

- **The body match**, on the 251 rows of the 2026-12-27 backup: each body matched its own row (251 of 251), and no body matched another row (0).
- **Late answers**, nine attempts: with the first late, or all nine, one row was stored. With all nine late, a check that the database answered promptly said "saved".
- **A sequence behind the table**, 40 analyses in a row with three attempts each. The reviewer ran the code on `main` for 1, 2 and 30 and got the same losses:

| Sequence behind by | First analysis   | Lost, giving up the id | Lost, had the id been kept |
| ------------------ | ---------------- | ---------------------- | -------------------------- |
| 0                  | saved, attempt 1 | 0                      | 0                          |
| 1                  | saved, attempt 2 | 0                      | 1                          |
| 2                  | saved, attempt 3 | 0                      | 2                          |
| 30                 | not saved        | 10                     | 30                         |

## What the confirmed case leaves out

When every attempt failed but the row is there, the two steps that follow a save in the loop don't run. That is on purpose: the database has just failed to answer for minutes, `saveAnalysisEmbedding` has no time limit, and the owner is waiting for the reply.

- **The embedding.** `enrichAnalysisEmbeddings` (`api/cron/fetch-outcomes.ts`) writes it for the rows of the current day when that cron runs after the close. The row stays without one, and so out of `findSimilarAnalyses`, if it is for a past day, was made after the cron's last run, or the cron skipped or failed that day. The `warn` log names the row. Don't fill it with a plain run of `scripts/backfill-analysis-embeddings.mjs`: that also refills the 10 rows cleared on purpose (`futures-contract-mix-repair-2026-11-06.md`).
- **The dark-pool snapshot** is not stored. Nothing reads `dark_pool_snapshots`: `git grep` over `api`, `ml/src`, `scripts` and `src` finds only its migration and its writer.

## Time

The handler replies after the save, and the function's limit is 780 seconds. Today the slowest possible save takes 199.5 seconds: three rounds of a 33-second snapshot lookup and a 33-second INSERT, plus 1.5 seconds of waits.

This adds at most 73 seconds, for 272.5 in all: 33 for the reservation, 10 for each of the three rounds that meets its own row, and 10 for the last check. An id that clashes adds another reservation, so up to 33 seconds more for each of the first two rounds. A call that waited most of the Anthropic client's own 720 seconds already has too little time left for a slow save, and this makes that a little more likely. If the limit cuts the function off during the last check, the reply is lost, where today it would have gone out 10 seconds earlier. The attempts before it carry the same risk for far longer, so the check gets no deadline of its own. In the ordinary case the change adds one short query to a call that takes minutes.

## Files

One phase, one commit. It goes past the five-file rule on purpose: the id, the one caller that passes it on and their tests can't ship apart.

- `api/_lib/db-analyses.ts`: `reserveAnalysisId`, `isAnalysisSaved`, `AnalysisIdTakenError`, `saveAnalysis`. `api/_lib/db.ts` re-exports the module with `export *`; only its header comment lists names.
- `api/analyze.ts`: the save loop, the `!saved` block, and what decides `notSaved`.
- `api/_lib/embeddings.ts`: `saveAnalysisEmbedding` and its comment, which says analyses don't return their id. Its one caller is `api/analyze.ts`.
- Tests: `api/__tests__/db-analyses.test.ts`, `db-analyses-pglite.test.ts`, `db.test.ts`, `embeddings.test.ts`, `analyze.test.ts`, and the `db.js` mock in `lessons-integration.test.ts`.
- `docs/superpowers/plans/2027-01-01-analyze-response-repair.md`: its "After the last task" check names the old Sentry message. Point it at the new one.

No migration, env var or dependency. `saveAnalysis` has one caller, `api/analyze.ts` (`git grep` over `api`, `src`, `scripts`). A skipped id does no harm: the only code that orders `analyses` by `id` is the weekly backup (`exportTable` in `api/cron/backup-tables.ts`), which pages through the rows and doesn't need the ids to be unbroken.

## Tests

**Real SQL (`db-analyses-pglite.test.ts`).** `initDb` doesn't create `prompt_hash` (a migration does), so the setup adds that column.

- The same id saved twice stores one row, and both calls resolve.
- An INSERT that answers after its time limit, then a retry, stores one row.
- An id that holds another analysis rejects with `AnalysisIdTakenError`, and the other row is unchanged.
- Two analyses with the same date, entry time and mode, each with its own id, store two rows.
- `isAnalysisSaved`: true for the row's own analysis; false for another body under that id, and for an id with no row.
- `reserveAnalysisId` returns increasing numbers, and throws when `analyses.id` owns no sequence.

**Mocked SQL (`db-analyses.test.ts`):**

- `reserveAnalysisId` returns the number 42 for a row whose id is the string `'42'`, as the Neon driver sends it, and throws for `null`.
- The INSERT returns no row and the check then rejects: `saveAnalysis` rejects with that error, not with `AnalysisIdTakenError`, so the loop keeps the id.

**Embedding (`embeddings.test.ts`).** `saveAnalysisEmbedding` binds the vector and the id, and nothing else. The SQL is mocked, because the installed pglite has no `vector` type.

**Handler (`analyze.test.ts`).** Each test checks status 200, the analysis, and whether `notSaved` is there:

- Two failed saves, then a good one: one reservation, the same id in all three `saveAnalysis` calls and in `saveAnalysisEmbedding`, no `notSaved`.
- A failed reservation, then a good one: saved on the second attempt, no `notSaved`.
- `AnalysisIdTakenError`, then a good save: two reservations, and the second call carries the second id.
- `AnalysisIdTakenError` on the third attempt: no check runs, and the issue has `analysisId: null` and `check: 'no id'`.
- Every attempt fails and the row is there: no `notSaved`, no Sentry issue, `dbSave` true, the `warn` log.
- Every attempt fails, in three variants (no row; the check rejects with a timeout; no id was ever reserved): `notSaved: true` and one issue each, with the right `check` value.
- An answer skipped as unsaveable: no reservation, no check, and only the skip's own Sentry message.

**Existing tests that move:**

- The snapshot id and prompt hash move one place to the right in `saveAnalysis`'s arguments, and every value bound in the INSERT does too. Each test that reads either by position moves with them, the tests that assert something is absent included: those would pass without testing anything.
- The mocked `saveAnalysis` tests in `db-analyses.test.ts` and `db.test.ts` answer the INSERT with no rows, which now means "this id is already stored". They need to answer with the id.

## Check the production sequence first

The design rests on `analyses.id` owning a sequence in production, which this doc has not checked: no SQL runs against Neon from 18:00 to 05:00 CT. So it is the first step, in the next window, before any code, and it is repeated before the push. Both are read-only:

- **`pg_get_serial_sequence('analyses', 'id')` names a sequence.** Without one, every save would fail, and the design has to change.
- **Its next value is above the table's highest `id`**: `last_value`, or one more when `is_called` is true. A sequence that is behind is a fault of its own, which fails saves today too: tell the owner.

## Not in this change

- **Other tables with a plain INSERT and retries.** `tracker_contract_ticks` can store a copy, but its readers take only the newest row.
- **Aborting a slow request instead of abandoning it.** That changes every `withDbRetry` caller, and a reply lost after the commit would still make a copy.

## Open questions

None.
