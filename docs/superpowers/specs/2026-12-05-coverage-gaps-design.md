# Close the coverage gaps in 12 files (wave 1 of the whole-app coverage work)

Date: 2026-12-05. Status: approved 2026-12-05 ~23:05 CT; wave 1 of covering every gap in `src/` and `api/`.

## Goal

Cover every reachable uncovered line, branch and function in the 12 files named below with a test that asserts the behavior, remove the branches no test can reach through behavior-neutral changes, and fix the bugs found on the way.

## Owner decisions

- 2026-12-05 ~21:20 CT: "So I want to cover all of the gaps that you found and I also want to output the test coverage to html so its easy to read".
- 2026-12-05 ~21:45 CT, on branches no test can reach: **"Fold them away"**. Where a clean behavior-neutral change exists, make it so the dead branch disappears. Where none is clean, leave the branch and list it with its reason.
- 2026-12-06 ~11:02 CT, narrowing the fold decision above: **"Let's be smart about it and not remove obvious safety fallbacks and refactor what needs to be corrected."** A fallback that guards outside data, an invariant held elsewhere, or a future edit stays (no `!` or `as` in its place). Where the same fallback repeats, it moves into one small helper whose fallback arm one test covers; otherwise it is listed under "Accepted uncovered". Only true dead structure is folded. Folds made before this decision are re-checked against it (fold audit in the task ledger).
- 2026-12-05 ~22:40 CT, on the HTML report: **"No HTML"**. HTML reports stay off, as set on 12-02 (commit 0a5dd3073, after the VS Code extension-host crash). Coverage is read from the printed table or the lcov. The HTML part of the first request is withdrawn.
- 2026-12-05 ~23:00 CT, on scope: "yes, im trying to address every gap in the app, not just those files". The whole app (`src/` and `api/`, the 904 files `npm run test:coverage` measures) has 2,978 uncovered branches, 838 lines and 183 functions in 521 files; these 12 files hold about 440 of the branches. Owner's choice for how to proceed: **"Start 12 files, plan the rest"**. This spec runs now as wave 1, and a separate whole-app spec plans the other files in waves.

## Where the numbers come from

- `npm run test:coverage` on origin/main aa36aaf6b, 2026-12-05 21:07 CT. 848 files and 25,598 tests passed, covering 904 source files: lines 97.9%, branches 90.7%, functions 97.6%. A frozen copy of its lcov is at `F:\dev\strike-calculator\docs\tmp\coverage-gaps\2026-12-05\lcov-1205.info`.
- `node F:\dev\strike-calculator\docs\tmp\coverage-gaps\2026-12-05\lcov-files.mjs <lcov> <path-suffix>...` prints a file's uncovered lines, branch lines and functions.
- Three read-only reports classify every uncovered line, arm and function as reachable (R), unreachable (U) or suspicious (S). Each R row names its input, its test file and its assertion. **These reports are the per-row requirements for the tasks below**:
  - `F:\dev\strike-calculator\docs\tmp\coverage-gaps\2026-12-05\group-a.md`
  - `F:\dev\strike-calculator\docs\tmp\coverage-gaps\2026-12-05\group-b.md`
  - `F:\dev\strike-calculator\docs\tmp\coverage-gaps\2026-12-05\group-c.md`

  They live in the main checkout's git-ignored `docs/tmp/` (absent from worktrees, so use these absolute paths) and stay until this work lands. Line numbers in them refer to aa36aaf6b.
- **Precedence:** where a B (bug fix) or F (fold) entry below changes a report row's expected result, the entry wins. The implementer rewrites that row's assertion to match and says so in the task report.

| File | Lines | Branches | Uncovered br. | R / U / S (reports) |
| --- | --- | --- | --- | --- |
| `src/components/PositionMonitor/statement-parser/section-parsers.ts` | 100% | 75.1% | 77 | 33 / 44 / 1 |
| `src/components/charts/TickerNetFlowChart.tsx` | 87.0% | 67.8% | 55 | 21 / 9 / 2 (rows) |
| `api/cron/refresh-tracker-contracts.ts` | 86.7% | 54.2% | 54 | 54 / 2 / 0 |
| `src/components/PeriscopeChat/PeriscopeChatHistory.tsx` | 85.8% | 63.3% | 51 | 24 / 3 / 3 (rows) |
| `src/components/SilentBoom/index.tsx` | 93.6% | 86.7% | 47 | 49 / 9 / 0 |
| `src/components/SilentBoom/SilentBoomRow.tsx` | 97.4% | 81.0% | 46 | 44 / 2 / 1 |
| `src/components/LotteryFinder/LotteryRow.tsx` | 95.2% | 85.9% | 41 | 40 / 2 / 1 |
| `src/components/PeriscopeChat/LessonLibrary.tsx` | 84.1% | 58.5% | 34 | 16 / 1 / 4 (rows) |
| `src/hooks/usePushSubscription.ts` | 84.0% | 60.9% | 18 | 11 / 8 / 1 |
| `src/components/Tracker/AddContractForm.tsx` | 83.3% | 86.2% | 9 | 17 / 0 / 0 |
| `api/periscope-lessons-update.ts` | 83.3% | 87.5% | 4 | 5 / 0 / 0 |
| `api/periscope-chat-update.ts` | 80.5% | 95.0% | 2 | 3 / 0 / 0 |

## Targets and constants

- **Per file:** 100% lines and functions, and 100% branches except the arms in "Accepted uncovered" (below). Measure each file from the gate's `coverage/lcov.info` with `lcov-files.mjs`.
- **Covered means asserted.** A test that runs a line without asserting its effect doesn't count. Contrived R rows (reachable only with a mock input the real library never produces) are covered with a test that asserts the defensive result.
- **Test placement:** add no test to the four slowest app test files: `LotteryFinderSection.test.tsx`, `SilentBoomSection.test.tsx`, `FuturesCalculator.test.tsx` and `ChartAnalysis.test.tsx`. `SilentBoom/index.tsx` gaps go in a new `src/__tests__/SilentBoomSection.controls.test.tsx`, using `fireEvent` only and `marketOpen={false}`.
- **Folds are behavior-neutral.** Every existing test passes unchanged after a fold. A fold that needs an existing assertion changed is not neutral: stop and report it.
- **Bug fixes:** each fix gets a failing test first.
- **Folder floors** (`vite.config.ts` `coverage.thresholds`): raise each touched folder's `branches` and `lines` floors by its gain over the baseline below, rounded down to a whole point, so the existing margin under the local number (which absorbs CI's lower numbers) is kept. A gain under one point raises nothing. The per-file `FLOORS` in `scripts/_lib/coverage-floor.mjs` stay as they are. Baseline, from the frozen lcov (the upper bound assumes every gap covered and ignores the folds' smaller denominators):

  | Folder (threshold key) | Lines | Branches | Upper-bound gain, lines / branches | Floor today, lines / branches |
  | --- | --- | --- | --- | --- |
  | `src/components/**` | 96.52 | 88.80 | +1.17 / +3.46 | 93 / 84 |
  | `api/cron/**` | 98.25 | 89.44 | +0.41 / +1.54 | 95 / 84 |
  | `api/!({_lib,cron,__tests__}/**)` | 96.67 | 90.44 | +0.40 / +0.20 | 94 / 87 |
  | `src/hooks/**` | 98.15 | 89.84 | +0.29 / +0.57 | 96 / 85 |
  | `src/utils/**` (only if a Task 7 module lands there) | 98.32 | 94.18 | small | 97 / 92 |

## Bugs found by the reports (fixed in this work)

| ID | File:line (aa36aaf6b) | Bug | Fix |
| --- | --- | --- | --- |
| B1 | `usePushSubscription.ts:189-192` | Browser unsubscribe succeeds, then the server POST fails, so `subscribed` stays `true` while the browser holds no subscription | Set `subscribed` false once the browser unsubscribe succeeds, and still surface the server error |
| B2 | `section-parsers.ts:195-210` | Status `REJECTED:` with an empty reason stays `'REJECTED:'`, so `execution-quality.ts:55` misses it | `rejMatch != null` at both sites |
| B3 | `TickerNetFlowChart.tsx:197, 239-263`, `netflow-time-grid.ts` | A malformed `date` throws `RangeError` during render (the `flowData` memo reaches `ctSessionBounds` through `sessionMinuteGrid`, and `isDroppedTickTs` calls it too), which blanks the panel | Take the fallback the code already designs: `netflow-time-grid.ts:140-142` falls back to deduped raw points when the session bounds aren't finite, and the pin effect (`TickerNetFlowChart.tsx:527-546`) falls back to `fitContent`. Add one helper in `netflow-time-grid.ts`, `sessionBoundsSec(date)`, that returns null when `ctSessionBounds` throws or gives non-finite bounds. A regex or `Date.parse` check is not enough: `'2026-13-01'` and `'May 8 2026'` pass those and still throw. Use the helper in `sessionMinuteGrid`, in `isDroppedTickTs` and in the pin effect, so an invalid date reaches the fallbacks without throwing, and the pin falls back to `fitContent` without sending the `setVisibleRange skipped` Sentry warning on every poll. The chart then shows the ticks unpinned. `ctSessionBounds` itself is unchanged |
| B1-B (part of B1) | `usePushSubscription.ts:190` | `PushSubscription.unsubscribe()` resolves to a boolean, and the code ignores it | Success means a resolved `true`. A resolved `false` means the browser is still subscribed: keep `subscribed` true and show an error |
| B4 | `TickerNetFlowChart.tsx:78-80, 87-89, 102-105` | Each of `fmtSignedDollar`, `fmtSignedVol` and `fmtHeaderPremium` picks its unit before rounding, at both boundaries: 999.6 renders `+$1000` (not `+$1K`), 999,600 renders `+$1000K` (fixed: `+$1.00M`, since the M branch uses `toFixed(2)`; `fmtHeaderPremium` gives `1.0M`), and 999,950 contracts renders `+1000.0K` | Pick the unit after rounding; tests pin both boundaries for all three |
| B4-R (rows) | `SilentBoomRow.tsx:71-75, 101-105` and the `LotteryRow.tsx` copies | The same defect in the row helpers F6 moves: `formatVol(999950)` gives `1000.0K`, `formatDollar(99.96)` gives `$100.0`, `formatDollar(9.996)` gives `$10.00` | Fixed in Task 8, after the move. Task 7's table test avoids those boundary values, so it doesn't pin the defect |
| B5 | `PeriscopeChatHistory.tsx:73-99`, `LessonLibrary.tsx:95-97` | `fmtRelative`'s `catch` never runs, so an unparsable timestamp renders `Invalid Date` | One shared `fmtRelative` in `PeriscopeChat/format-utils.ts` with a NaN check that returns the raw value; both files import it |
| B6 | `PeriscopeChatHistory.tsx:401-416` | After a failed rows fetch, `No rows for <date>.` shows under the error alert. Worse (found by the spec review): select a date with 5 rows, then a date whose fetch fails, and the previous date's 5 rows and "5 rows" header stay on screen under the new date, because `setItems` runs only on success (L236-268) | Clear `items` when the rows fetch fails, and guard the empty state with `!error`. Test: the date switch with a failing second fetch shows the alert and none of the first date's rows |
| B7 | `PeriscopeChatHistory.tsx:138` | `REGIME_STYLES[tag]` on a plain object; a tag like `constructor` puts a function's text into `className` | Make `REGIME_STYLES` a `Map` and read it with `.get(tag) ?? fallback`. `Object.hasOwn` would leave `noUncheckedIndexedAccess` forcing a second, unreachable `??`; the Map's `??` is reached by an unknown tag |
| B8 | `LessonLibrary.tsx:187, 216` | A failed action restores the whole list snapshot taken at click time, rewinding another action's confirmed state | On failure, revert only the failed row to its status before the click. No refetch: a refetch's effect clears `error` (`LessonLibrary.tsx:143-147`), which would wipe the action's own error message. group-b §3 row 12 ("the alert reads `denied`, and no extra list fetch") stays as written |
| B9 | `LessonLibrary.tsx:287` | After a failed load, the "No candidate lessons yet…" empty state shows under the error alert | Split the one `error` state into `loadError` (set by the list fetch, cleared by its effect) and `actionError` (set by a failed promote, archive or restore). Both render in the alert. The empty state is guarded with `!loadError`, so a failed action on a loaded list doesn't hide or show it wrongly, and B8's action error survives a later refetch. Tests: a failed load shows the alert and no empty state; a failed action on a loaded list shows its error and keeps the rows |
| B10 | `SilentBoomRow.tsx:441-484` | `areRowsEqual` skips `takeitProb`, `takeitTopFeatures`, `roundTripScoreDeduct`, `tickerCumNcpAtFire` and `tickerCumNppAtFire`, so a row that later gets its Take-It score or round-trip deduction can stay stale | Add the four scalar fields to the comparator by value. Compare `takeitTopFeatures` by content, not reference (`JSON.stringify` of the value or null). The alert object is rebuilt from the API JSON on every 30 s poll (the comparator's own comment), so `!==` would re-render every row that has features on every poll. The SHAP fill writes it once, as a small JSONB object, so the per-poll cost is negligible. Tests: the row re-renders when `takeitProb`, `roundTripScoreDeduct` or the feature content changes, and does **not** re-render when a fresh feature object has equal content (the render counter at `SilentBoomRow.test.tsx:1336`) |
| B11 | `LotteryRow.tsx:72-75, 137-143` | A flat 0.0% renders `+0.0%` in green, while `SilentBoomRow` treats exactly 0 as neutral (its "flat 0.0% realized is neutral" tests) | Owner, 2026-12-05 ~21:55 CT: "Match Silent Boom". Lottery rows show a flat 0.0% as neutral (no `+`, not green), with tests mirroring Silent Boom's |
| B12 | `AddContractForm.tsx:130` | Quantity `2.7` is accepted as `2` (`Number.parseInt`), silently | Reject a non-integer quantity with a validation message |
| B13 | `AddContractForm.tsx` | A structured-tab validation error stays visible after switching to the Free-text tab | Clear `error` on tab switch |
| B14 | `api/periscope-lessons-update.ts:150-165` | The status machine is checked only by the pre-SELECT; the three UPDATEs have no `WHERE status = …`, so a promote racing an archive can promote an archived row (R6) | Make each UPDATE a compare-and-set on the status the pre-SELECT read: `UPDATE … WHERE id = $1 AND status = <status read> RETURNING id`. An empty RETURNING (the status moved, or the row was deleted, after the SELECT) answers 409. Tests: each of the three actions with an empty RETURNING answers 409 and asserts the status parameter passed to the UPDATE. Known limit, accepted: on a 409 the client (B8) reverts the row to its status before the click, which may be stale until the next load |

B12-B14 were noted in the reports as observations, not gaps. They're fixed here under the owner's standing rule to fix adjacent bugs now; each has an evident intended behavior.

## Folds (behavior-neutral removals of unreachable branches)

| ID | File | Change (details in the report rows) |
| --- | --- | --- |
| F1 | `section-parsers.ts` | Replace `(fields[i] ?? '')` with `fields[i]!` for every index below each row-length guard (41 arms); fold the `findSections` loop (L56), `lines[headerIdx]!` (L385) and `fields[1]!` (L284). The non-null assertion after a guarded index has precedent in `PositionMonitor` (`spread-builder.ts`, `bs-estimates.ts`); `statement-parser.ts` itself has none |
| F2 | `refresh-tracker-contracts.ts` | Delete the `occSymbols.length === 0` guard (L270); replace the `evalSpotOp` switch with a `Record<op, fn>` table (L397/L409) |
| F3 | `usePushSubscription.ts` | Delete `mountedRef` and its eight guards. Under React 18/19 a `setState` after unmount is a silent no-op, so the guards change nothing. The effect has no subscription or timer to clean up, so R1 is not affected |
| F4 | `SilentBoom/index.tsx` | Delete the legacy `dteFilter` (hard-wired `null`; its comment says `minDte` controls the filter alone) and everything that reads it (group-c U-c); delete the two `typeof window` guards (L1061, L1081; the SPA is never server-rendered) |
| F5 | `SilentBoomRow.tsx`, `LotteryRow.tsx` | Hoist the null check in `flowMatchBadge` (group-c U-a). Revised 2026-12-06 (owner, "not remove obvious safety fallbacks"): the `avgHoldMinutes != null` guard (U-b) stays, because nothing at the client validates the field (`z.looseObject` feeds, localStorage rehydration). It moves into one shared `holdRemainingMin` helper in the F6 module, whose table test covers the null arm |
| F6 | `SilentBoomRow.tsx`, `LotteryRow.tsx` | Move the identical helpers (`formatDollar`, `formatVol`, `formatExpiryShort`/`Full`, `dteChipClass`, `flowMatchBadge`, `flowInvertedBadge`, `otmFooterTooltip`, and the pure part of the `tapeStats` memo) into one shared module with one table test. Pure functions go in a `.ts` module, anything returning JSX in a `.tsx` module (`react-refresh/only-export-components`). `pctClass` and `formatPct` join them once B11 makes the Lottery copies match Silent Boom's (Task 8 moves them, after its B11 fix) |
| F7 | `TickerNetFlowChart.tsx`, `PeriscopeChatHistory.tsx`, `LessonLibrary.tsx` | Each U row whose report names a clean neutral change; the rest go to "Accepted uncovered" |

## Accepted uncovered (left in place, listed)

- `SilentBoom/index.tsx` `setPage` scope guard (group-c IX-4): a deliberate stale-closure guard (comment at L646-656). Removing it would weaken a protection the code chose on purpose.
- `SilentBoom/index.tsx` same-page bail-out `return prev` (group-c IX-6): with or without it, both updaters run in one render and the page ends the same, so no test can assert it. Accepted up front; no double-click test.
- Any U row for which the report names no clean change. The implementer adds each one here, with its reason, in the As-built section.

## Tasks

Each task is one commit: implement, then `npm run review`, review, and push (`git push origin HEAD:main` from `.worktrees/coverage-gaps`, branch `feat/coverage-gaps`). Each task starts by reading its report sections.

### Task 1: Statement parser

Files: `section-parsers.ts`, `src/__tests__/statement-parser.test.ts`. Covers group-a §6 (33 R rows) plus F1 and B2. Acceptance: the file at 100% lines, functions and branches.

### Task 2: API endpoints and the tracker refresh cron

Files: `api/cron/refresh-tracker-contracts.ts` and its test, `api/__tests__/periscope-chat-meta.test.ts`, and `api/periscope-lessons-update.ts` and its test. Covers group-a §1-3, F2 and B14. The report's notes are binding: production-shaped fixtures (string NUMERIC, string-array `numeric[]`, `Date` expiry), a `mockImplementationOnce` that runs the `extract` callback, asserted SQL parameters, and `mockImplementationOnce` for the rate-limit mock so a 429 doesn't leak. R4: add a test where the cron's tick INSERT, and one where its alert or expiry UPDATE, rejects. Each asserts the cron reports failure (not `success`) and that the error surfaces by name. Acceptance: the three source files at 100%.

### Task 3: Push subscription hook and the add-contract form

Files: `usePushSubscription.ts` and its test, and `AddContractForm.tsx` and its test (`src/__tests__/Tracker/AddContractForm.test.tsx`). Covers group-a §4-5, F3, B1, B12 and B13. Validation branches are reached with `fireEvent.submit`. Acceptance: both source files at 100%.

### Task 4: Periscope chat history and the shared time formatter

Files: `PeriscopeChat/format-utils.ts` and its test, `PeriscopeChatHistory.tsx` and its test, and `LessonLibrary.tsx` (its import only). Covers group-b §2, B5, B6, B7 and the F7 rows for this file. Acceptance: `PeriscopeChatHistory.tsx` and `format-utils.ts` at 100%, except accepted arms.

### Task 5: Lesson library

Files: `LessonLibrary.tsx` and its test. Covers group-b §3, B8, B9 and the F7 rows. The in-flight labels ("Promoting…") stay and are covered with the report's refetch-race recipe. Acceptance: 100%, except accepted arms.

### Task 6: Ticker net-flow chart

Files: `TickerNetFlowChart.tsx` and its test, and `src/components/charts/netflow-time-grid.ts` and its test (`src/__tests__/netflow-time-grid.test.ts`). `ctSessionBounds` (`src/components/LotteryFinder/ct-window.ts`, which `api/` imports) stays unchanged. Covers group-b §1, B3, B4 and the F7 rows. Tests avoid the unit boundaries until B4's test pins them. Acceptance: 100%, except accepted arms.

### Task 6b: Restore the safety fallbacks folded in Tasks 1 and 2

Added 2026-12-06 after the owner narrowed the fold rule (Owner decisions, 11:02 CT). The read-only fold audit (`.superpowers/sdd/2026-12-05-coverage-gaps-design/fold-audit.md`, rows F1-a, F1-b, F2-a, F2-b) found four folds already on main that removed a safety fallback. Files: `src/components/PositionMonitor/statement-parser/section-parsers.ts`, `value-parsers.ts` and their tests; `api/cron/refresh-tracker-contracts.ts` and its test (`api/__tests__/refresh-tracker-contracts.test.ts`). Each change is behavior-neutral for today's inputs, and existing tests pass unchanged.

- **F1-a:** add `fieldAt(fields: readonly string[], i: number): string`, which returns `fields[i] ?? ''`, to `value-parsers.ts`. Use it for the 42 `fields[i]!` sites in `section-parsers.ts`, and for the 11 remaining `?? ''` row reads in `parseTradeHistory`, so every row read goes through one accessor. One test covers its fallback arm with a short array.
- **F1-b:** capture the matched header line in the `findSections` loop instead of re-reading `lines[headerIdx]!`. No `!`.
- **F2-a:** restore the `occSymbols.length === 0` early return before the UW call. It is accepted uncovered: the caller's bucket construction keeps the list non-empty, and the guard stops an empty query from fetching a ticker's whole chain.
- **F2-b:** restore the `evalSpotOp` switch with `default: return false`. One `evaluateAlerts` test with an out-of-union `op` (a cast) covers the default and asserts that no alert fires and the run's other alerts are still inserted.

Acceptance: the touched files keep 100% lines and functions. Branches stay at 100%, except F2-a's arm, which is listed under "Accepted uncovered".

### Task 7: Shared alert-row helpers

Files: the new shared module(s) and their test, `SilentBoomRow.tsx` and `LotteryRow.tsx`. F6 and F5 only; behavior-neutral, with the existing row tests passing unchanged.

### Task 8: Alert rows

Files: `SilentBoomRow.tsx`, `LotteryRow.tsx` and their tests, plus the Task 7 shared module and its test for the move below (six files; the five-file phase rule is soft for one atomic change). The remaining group-c §1-2 rows, B10 and B11; then move `pctClass`/`formatPct`, identical after B11, into the shared module from Task 7, with their cases in its table test. B10's tests are the ones in its table row. Acceptance: both row files at 100%.

### Task 9: Silent Boom section

Files: `SilentBoom/index.tsx` and the new `src/__tests__/SilentBoomSection.controls.test.tsx`. Covers group-c §3 and F4. The new file's ticker-group stub renders `data-expanded`, `data-cluster-strikes` and a toggle button (group-c "Cost and placement"). Acceptance: 100%, except IX-4 and IX-6 (both accepted). F4 also removes `ExportUrlParams.dte` (`index.tsx:320`) if nothing sets it once `dteFilter` is gone.

### Task 9b: Orphaned `dte` hook option

Files: `src/hooks/useSilentBoomFeed.ts`, `src/hooks/useSilentBoomTickerCounts.ts` and their tests (`src/__tests__/useSilentBoomFeed.test.ts`, `src/__tests__/useSilentBoomTickerCounts.test.ts`). After F4 no caller passes the hooks' `dte` option, so remove it, its `params.set('dte', …)` line and its import of `SilentBoomDteBucket` where that becomes unused. Remove the tests that pass `dte: '1-3'` (`useSilentBoomFeed.test.ts:323-328`, `useSilentBoomTickerCounts.test.ts:70-82`) and keep the `not.toContain('dte=')` assertions. The server's `dte` query parameter (`api/silent-boom-feed.ts`) and the response type's `filters.dte` (`SilentBoom/types.ts:237`) stay: they describe the endpoint, which this work doesn't change. Lands right after Task 9.

### Task 10: Floors

Files: `vite.config.ts` (`coverage.thresholds`). Raise the touched folders' floors per "Targets and constants", using the last gate's numbers. The reporters and the "No HTML reports" comment stay as they are (owner, "No HTML"). Acceptance: the gate passes with the raised floors.

## Order and dependencies

Tasks 1-3 and 6 are independent. Task 4 lands before 5 (the shared formatter). Task 7 lands before 8. Task 9 is independent, and 9b follows it. Task 10 goes last, because the floors read the final numbers. Only one implementer works at a time. Expected: about 11 gates. App-area changes run every check (`gate-plan.mjs:469, 505-508`), so each gate is a full one.

## Data dependencies

None: no migration, env var, endpoint or external API.

## Open questions

- Q1 (owner, answered 2026-12-05): a flat 0.0% on a Lottery Finder row shows as neutral, matching Silent Boom (B11).
- Q2 (controller call): B1's intended state after a failed server unsubscribe is "not subscribed, with the error shown", because the browser no longer holds a subscription and no push can arrive.
- Q3 (controller call): F6's module names and locations are the builder's choice within the `.ts`/`.tsx` rule above.
- Q4 (owner, answered 2026-12-05): no HTML coverage report; the 12-02 removal stands.

## Out of scope

Files outside the 12 (the later waves, planned in their own spec), the per-file `FLOORS`, extracting `SilentBoom/index.tsx`'s pure state helpers, a shared Silent Boom fixture module, an HTML coverage report (owner, "No HTML"), and the test-speed experiments (paused while this runs, resumed after).

Not a bug, so out of scope: a tracker contract's `up_thresholds: []` falls back to the default thresholds rather than turning alerts off. That matches the UI by design: `ThresholdsEditor.tsx:59-66` saves an emptied list as `null` ("use defaults"). There is no "alerts off" setting today; adding one would be a new feature.
