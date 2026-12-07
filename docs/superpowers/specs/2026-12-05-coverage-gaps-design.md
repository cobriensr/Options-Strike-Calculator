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

## As built (2026-12-06)

Wave 1 is complete (2026-12-06): 58 commits on main after the spec's own commit, `11baeb7af..778aa5fad`, from Task 1 (`f0d35c75d`) to Task 10 (`778aa5fad`, pushed about 17:50 CT after its review). Three of the 58 only edit spec docs (`3af2cdc4b` for this spec; `5346176dc` and `b52b22351` for the whole-app spec). The full record is the task ledger at `.superpowers/sdd/2026-12-05-coverage-gaps-design/progress.md` (git-ignored, in this worktree), with a `task-N-report.md` and review file per task and `fold-audit.md` beside it.

The Folds table rows F1 and F2 above describe the first folds, which Task 6b partly undid. Read them with the notes below.

### What changed from the spec

**B14, the predicate (Task 2, `0f0f071a3`, `ce5a0b11e`).**

- Spec: each UPDATE ends `WHERE id = $1 AND status = <status read>`.
- Built: `WHERE id = ${id} AND status IN (${currentStatus}, ${target})`. `target` comes from a `TARGET_STATUS` map in `api/periscope-lessons-update.ts` (promote to `active`, archive to `archived`, unarchive to `proposed`).
- Why: `withDbRetry` abandons a timed-out attempt without cancelling it, and that attempt can still commit. A literal compare-and-set would fail on the retry and answer 409 for an action that worked. With the target in the set, the retry re-matches and answers 200.
- A racing action that moved the row to any other status still gets 409, so the case B14 names (a promote landing on a row an archive just archived) stays closed. An empty RETURNING still answers 409, so group-a §3's "row vanished, 404" row became 409 (spec precedence rule).
- The known limit stands: on a real 409 the client (B8) reverts the row to its pre-click status, which can be stale until the next load.

**B1-B reversed (Task 3, `8a4c0ca4d`).**

- Spec: a resolved `false` from `PushSubscription.unsubscribe()` means the browser is still subscribed; keep `subscribed` true and show an error.
- Built: the result is not read. Either value sets `subscribed` false and posts the server unsubscribe. No error and no Sentry capture on `false`.
- Why: the Push API (w3c.github.io/push-api, the `unsubscribe()` steps, read verbatim for the review) resolves `false` at step 3, "If the push subscription has already been deactivated", and `true` at steps 4-5 after it deactivates. It has no rejection path and no other `false` case. So `false` means the browser already holds no subscription, the same end state as `true`.
- B1 itself is as specified: `subscribed` goes false before the server POST once the browser unsubscribe is done, and a server error still surfaces.
- The `makeSubscription()` test mock now resolves `unsubscribe()` to `true` (the real API never gives `undefined`). No `expect` line changed.
- F3 (drop `mountedRef`) shares commit `18ec6285d` with B1. The neutrality evidence is the unchanged suite run in `task-3-report.md`.
- In `subscribe()`, a browser subscribe that succeeds followed by a failed server POST leaves `subscribed` false. That stays, per Q2: `subscribed` means a push can arrive, and none can without the server row.

**B12 and B13 (Task 3, `160fa488d`).**

- B12 accepts a quantity only when `Number.isInteger(Number(raw))` and the form's existing checks pass. `2.7` and `2abc` are rejected. `1e1` reads as 10; a test pins that.
- B13: `selectMode` clears the error on every tab click, including a re-click of the active tab (review Minor 2, ruled no change).

**B6 narrowed (Task 4, `addcc09b8..efd82bed2`).**

- Spec: clear `items` when the rows fetch fails, and guard the empty state with `!error`.
- Built: rows are tagged with their date (`loaded: { date, items }`) and render only when `loaded.date === selectedDate`. A failed fetch clears rows only when they belong to a different date than the one requested. A failed same-date refresh (the `periscope:submitted` refresh) keeps them under the alert.
- Why: clearing on every failure blanked valid rows when only a refresh failed.
- Added with it, as adjacent bugs fixed now:
  - an abort guard first in the rows catch, so a superseded request's failure can't wipe the newer date's rows;
  - choosing "Select a date…" clears `error` and `loading`;
  - the row count hides on error with no rows, and while loading.
- `fmtRelative(iso: string): string` lives in `src/components/PeriscopeChat/format-utils.ts`. The three U rows for the history file (the dead `fmtRelative` and `fmtDateOption` catches, `regimeStyle`'s null check) were folded and stay folded (fold audit r25, r26-hist, r27).

**F1 and F2 re-done (Task 6b, `380a1ed3b`, `365ade0c4`).** Tasks 1 and 2 folded safety fallbacks. The owner's 2026-12-06 ~11:02 CT decision ("Let's be smart about it and not remove obvious safety fallbacks and refactor what needs to be corrected.") sent four pushed folds back after the read-only audit (`fold-audit.md`, 21 rows).

- F1-a: the 42 `fields[i]!` sites became calls to one accessor, `fieldAt(fields, i)` (`fields[i] ?? ''`), in `value-parsers.ts`. `section-parsers.ts` has 53 `fieldAt` calls: the 42 plus the 11 `?? ''` reads in `parseTradeHistory`. The two mark-column reads in `parseOptions` also go through it (review Low-1). The `fields.length > 14 ?` ternary on the order-history status was dropped, since `fieldAt` does the same. One 5-row table test covers the fallback arm.
- F1-b: the real site is `parseOptions`, not `findSections` (the spec's Task 6b text was wrong; `findSections` never had a `!`). Built: the loop captures the matched header line in `headerLine`, and the early return tests `headerLine == null`. No `!`, no cast.
- F2-a: the `occSymbols.length === 0` early return is back (now `refresh-tracker-contracts.ts:272`, with a two-line comment). It is accepted uncovered.
- F2-b: the `evalSpotOp` switch with `default: return false` is back. One `evaluateAlerts` test with out-of-union ops (`"!="`, `"constructor"`, `"toString"`, by cast) asserts no alert fires and the run's other alerts still insert. Against the folded Record the test failed: an unknown op threw a TypeError, and the inherited keys fired a bogus `spot_level` alert.
- Still folded, kept by the audit: F1-c (`findSections` loop), F1-d (the `exp ?` ternaries, since `parseTosDate('')` returns `''`), F1-e (the `strikeStr &&` operand), F2-c (the redundant `Number.isFinite` guards in the cron's DTE math), F3. F1-d, F1-e and F2-c were added in Task 1 and 2 fix rounds and are not named in the spec.

**F4 removed more than named (Task 9, `e95059b7c`, 22 deletions).**

- Spec: delete `dteFilter` and its readers, and the two `typeof window` guards; remove `ExportUrlParams.dte` if nothing sets it.
- Built: also removed `ExportUrlParams.dte` and the `if (params.dte) sp.set('dte', …)` branch of `buildExportUrl`, the `dte:` argument in both hook calls and the filtered export link, the `SilentBoomDteBucket` import, and the `{dteFilter && …}` header label. The `try/catch` around `localStorage` stays. No existing assertion changed.
- The hooks' own `dte` option was left for Task 9b.

**Task 9's counter-flow fold became a shared rule.**

- Owner, 2026-12-06 ~14:56 CT: "fold the delta === 0 early return if it's dead". The `delta === 0` line in the hidden-count predicate was dead (0 and -0 give false either way).
- First built as a file-local `isCounterFlow` in `SilentBoom/index.tsx` (`2421a6fcb`). Review found the hand-kept filter/count pair also in `LotteryFinder/index.tsx`, with the same dead lines, so it became one shared `isCounterFlowAtFire(optionType, ncp, npp)` in `src/utils/macro-badges.ts` (`5931f82ff`, 20-row table in `src/__tests__/utils/macro-badges.test.ts`). Both sections use it (filter negated, count direct). The Lottery dead lines are gone too.
- Round 3 (`2f92bc17b`) rebuilt it as `computeFlowMatch(optionType, ncp, npp) === 'mismatch'` (`src/utils/flow-match.ts`), because the two were the same rule for every input. That dropped the second implementation and one equivalent mutant.
- Edge change: a non-finite NCP or NPP (NaN or ±Infinity on a side) now counts as a missing snapshot. The row is kept and not counted. Before, Lottery's filter dropped a NaN-delta row while its count skipped it, and a put with NCP `+Infinity` (or a call with NPP `+Infinity`) was hidden and counted.
- Why this can't arrive: both feeds go through JSON, and JSON writes NaN and Infinity as `null`, which both versions already show. The first commit message credited a zod number schema; the client has none (`alertSchema` in `useSilentBoomFeed` is a `looseObject` that doesn't name these fields). The controller reworded two unpushed commit messages, message only (see Rulings): `2421a6fcb` for the wrong NaN reason, and `478e37150` because the first message understated the changed edge (Infinity too, both sections).
- Round 3 also added four scrubbed-minute cases (`bea1cdadb`) for the hidden-count gates `bucketIso == null && hide*`, which survived `&&` to `||`.

**New test files and shared fixtures (Task 9).**

- `src/__tests__/SilentBoomSection.controls.test.tsx` is as the spec planned (`fireEvent` only, `marketOpen={false}`, a ticker-group stub with `data-expanded`, `data-cluster-strikes` and a toggle button).
- Not in the spec: `src/__tests__/LotteryFinderSectionGaps.test.tsx` (9 tests: flat and one-sided counter-flow rows in the Lottery section). It sits in a new file because `LotteryFinderSection.test.tsx` is one of the four slow files. Whole-app task W5-6 inherits it as a started file.
- Not in the spec, which listed "a shared Silent Boom fixture module" as out of scope: `src/__tests__/helpers/silent-boom-section.ts` and `src/__tests__/helpers/lottery-finder-section.ts`. The new controls file had copied about 130 lines of fixtures from `SilentBoomSection.test.tsx`. Both slow files now import the helpers (`981f729ed`, `184266ba3`): net deletions, 162 tests in `LotteryFinderSection.test.tsx` before and after.

**Task 9b kept and trimmed the ticker-counts test (`d08af7418`).**

- Spec: remove the tests that pass `dte: '1-3'` (`useSilentBoomFeed.test.ts:323-328`, `useSilentBoomTickerCounts.test.ts:70-82`).
- Built: the feed's "appends dte when supplied" test was deleted. The ticker-counts test ("appends every optional filter") was kept and trimmed: only its `dte` argument and its `dte=1-3` expectation were dropped (2 lines). Why: it is the only test that supplies `optionType`, `minScore`, `tod`, `burst` and `askPctBand`, and the spec's L70-82 was a span inside it. Task 10 retitled it to name the seven filters it still checks.
- The `not.toContain('dte=')` assertions stay. Re-adding `params.set('dte', …)` fails them in both hook tests.
- Task 10's rider moved the feed's never-sends-dte guard into the no-options test at `useSilentBoomFeed.test.ts:107`, not "the default-URL test at L67" the 9b review named. L67 supplies five options; L107 mirrors the counts hook's no-options test, and either place catches the mutation. The rider's commit subject (`3309eeb0e`) calls it "the default-URL test"; it means this no-options test. It was pushed, so it stays.
- Task 10's review nits 1 and 3 are fixed in a separate commit pushed with this section. The test at `useSilentBoomFeed.test.ts:107` is back to the one-subject title "omits ticker / optionType when not supplied", and its `dte=` guard stays. The `vite.config.ts` comment near L275 no longer says the folder floors are "floor(aggregate) - 1".

**Task 7's module (F5, F6).**

- One pure module, `src/components/AlertRow/alert-row-helpers.ts`, with its table test `src/components/AlertRow/__tests__/alert-row-helpers.test.ts` (62 rows; the commit message says 60). No `.tsx` module was needed because no moved helper returns JSX. `computeTapeStats` holds the pure part of the `tapeStats` memo.
- F5-a hoisted the null check in `flowMatchBadge`. F5-b, as revised on 2026-12-06, keeps the `avgHoldMinutes != null` guard inside `holdRemainingMin`, whose null arm one test covers. The row tests passed unchanged.

**Task 8: B4-R and the printed-percent rule (`ffff98be5..a469ec4fe`).**

- B4-R was missed at first: the controller's brief named only B10 and B11. The opus review failed spec compliance on it, and fix round 1 did it (`9c916efac`). `formatVol` and `formatDollar` now round first and then pick the unit: `formatVol(999.6)` is `1.0K`, `999950` is `1.0M`, `-999950` is `-1.0M`; `formatDollar(9.996)` is `$10.0`, `99.96` is `$100`. This is the same rule as `compactMagnitude` in `TickerNetFlowChart.tsx`.
- Beyond the spec: `flowMatchBadge` printed a negative delta as `$-7.0M`; it now prints `-$7.0M` (`ffff98be5`). Task 7 had moved it as it was. Two existing assertions changed for this (the "a call with puts ahead" and "a put with puts ahead" rows).
- Printed-percent rule: spec B11 only asks for a flat 0.0% to be neutral. Built: `formatPct` and `pctClass` share a private `printedPct(n) = Number(n.toFixed(1))` in the helper module, and the sign and every color tier read that value. `±0.04` prints a neutral `0.0%`. `49.96` prints `+50.0%` in the 50-and-up color. `-25.04` prints `-25.0%` in the amber tier. `formatPct`'s own early flat arm was removed as dead structure (re-review: no differences over about 3 million values, including ±0, NaN, ±Infinity).
- B10 is as specified (four scalar fields by value, `takeitTopFeatures` by `JSON.stringify(x ?? null)`). The comparator comment now says `takeit_prob` is written only by the detect INSERT and the SHAP job writes only `takeit_top_features` (not "Take-It arrives about 2 minutes after fire"). Later, `7ec5be078` also names the manual backfill scripts, since no scheduled job writes it.

**Task 5: `actionError` and the list schema (`01572f4e4`, `6e17917d5`).**

- B8 and B9 are as specified. Not in the spec: `actionError` clears when the next action starts (the brief was silent). There is one `actionError` slot, as B9 says, so with two concurrent failures both rows revert and the alert shows the later error (a test pins this).
- The list response is validated by a Zod `lessonListSchema` in `LessonLibrary.tsx` (no existing schema to reuse). A malformed 2xx sets `loadError` to `invalid response shape` (the shared `INVALID_SHAPE_ERROR`), keeps the rows on screen and calls `captureUnlessAuth`. Reason: a 2xx body without `lessons` crashed the panel at `lessons.filter`. An abort guard now comes first in the list catch.
- A non-JSON 2xx still shows the parser's own message ("Unexpected token <"); an existing test pins it.

**Task 6: B3, B4 and what came with them (`4d5d8f8fe..7a99ccce0`).**

- B3 is as specified: `sessionBoundsSec(date)` at `netflow-time-grid.ts:46`, used by `sessionMinuteGrid`, `isDroppedTickTs` and the pin effect. Added: the helper is silent, so the component reports a malformed date once per change of `date` with a Sentry warning, `TickerNetFlowChart.malformedDate` (an effect on `[date]`, the date in `extra`). That extra Sentry call forced two existing assertions to change, each red first: the B3 `it.each` now uses `not.toHaveBeenCalledWith` the pin warning, and one drop-report count went from 1 to 2.
- B4: the unit is picked after rounding in all three formatters (now `signedDollar`, `signedVol`, `headerPremium` and `headerVol` over a shared `compactMagnitude`). Beyond the spec: a figure that rounds to zero prints with no minus and takes exact zero's class, in the crosshair strip and in the header Δ$, Δv and premium (the sign and color come from the printed figure).
- F7 folds applied in `TickerNetFlowChart.tsx`: group-b rows 11, 21, 24, 26. Row 26 (`netVolSeriesRef.current?.setData`) keeps its `?.`.
- The `netflow-time-grid.ts` backstop (`out.length === 0`) was folded in `db20bc9a7` and restored after the 11:02 decision by `664941879`. That revert commit carries git's default subject; it was pushed, so it stays.

**Left open (minors the reviews deferred).**

- Task 4, fixed by the final review (`854034969`): the row count blinked off during a same-date `periscope:submitted` refresh (it shared `loading`). "1 rows" read wrong (pre-existing). A date switch showed "No rows for the date" and "0 rows" for one commit before the effect set `loading`. A → B → A before B answered showed A's rows under "Loading…".
- Task 6, left by the final review: the two header formatters round -0.5 differently (premium `−1`, volume `0`; pre-existing). Each formatter's text and color agree, which is what the printed-figure rule asks, and the input can't reach the volume formatter: `cum_ncv` and `cum_npv` are sums of the INTEGER `net_call_vol` and `net_put_vol` columns. Making the two agree would change pinned output and fix no reachable case. `headerFigureColor` and `figureColor` are near-duplicates with different palettes, by design: the header green/red matches UW's top strip and the crosshair uses emerald/rose. Merging them would change shipped colors, which needs an owner call. A bad date that goes valid and back reports twice, a dev StrictMode mount reports twice, and each mounted chart reports once; Sentry groups them. A NaN header Δ takes the green class; it can't occur, since JSON can't carry NaN.
- Task 1, fixed by the final review (`69283a4be`): the second `if (rejMatch != null)` in `section-parsers.ts` was redundant with the status check. `const statusDetail = rejMatch ?? '';` meets B2's intent (an empty reason counts as a rejection, since `??` tests null and undefined, not falsiness) and the status check keeps `rejMatch != null`. No mutant survives and no assertion changed.
- Task 9: the `flowBadge` tooltip text in `macro-badges.ts` predates the diff and stays.
- The whole-app spec's deferred-file note named `src/components/TickerNetFlowChart/netflow-time-grid.ts` (7 arms). The file is `src/components/charts/netflow-time-grid.ts`, and only the accepted L200 arm is left (see below). The note is corrected in the whole-app spec in the same commit as this section.

### Accepted uncovered, as built

Line numbers are at `778aa5fad`, checked against the gate's `coverage/lcov.info`. Where the spec or a task report gave an older line, this is the later one.

| File | Line/arm | Why it stays |
| --- | --- | --- |
| `src/components/SilentBoom/index.tsx` | L683 (IX-4): the `: 0` arm of `prev.scope === pageScope ? prev.page : 0` in `setPage`'s updater | A deliberate stale-closure guard for a `setPage` that outlives its filter scope. Removing it would weaken a protection the code chose on purpose. (Spec: "comment at L646-656"; the guard is now at L680-690.) |
| `src/components/SilentBoom/index.tsx` | L685 (IX-6): the `? prev` arm of the same-page bail-out | With or without it, both updaters run in one render and the page ends the same, so no test can assert it. Accepted up front; no double-click test. |
| `api/cron/refresh-tracker-contracts.ts` | L272 (F2-a): `if (occSymbols.length === 0) return new Map();` | The only caller builds each ticker bucket as non-empty, and the function isn't exported, so no test reaches it. The guard stops an empty query from sending no `option_symbol[]` filter and fetching the ticker's whole chain. Folded in Task 2, restored in Task 6b. |
| `src/components/charts/netflow-time-grid.ts` | L200: the `return { points: dedupAscending(inRange), dropped }` arm of `if (out.length === 0)` | Can't run today: for a non-empty `inRange` the grid always emits at least one point. Kept as the backstop from the 2026-06-12 blank-chart fix (`21fc0e708`): a degenerate grid shows the plain ticks, not a wiped chart. Folded in `db20bc9a7`, restored by `664941879`. |
| `src/components/charts/TickerNetFlowChart.tsx` | L401 (report row 25): `if (!containerRef.current) return` in the create effect | The container div always renders, so the ref is set before any effect runs. `!` would turn an impossible silent return into an impossible throw. |
| `src/components/charts/TickerNetFlowChart.tsx` | L578 (row 27): `if (!chartRef.current) return` in the pin effect | The create effect is declared first and runs first, also on a StrictMode re-run. |
| `src/components/charts/TickerNetFlowChart.tsx` | L638 (row 28): `if (!ps) return` in the prev-close effect | Same effect-order reason. |
| `src/components/charts/TickerNetFlowChart.tsx` | L667 (row 29): `if (!chart \|\| !priceSeries) return` in the crosshair-sync effect | Same effect-order reason. |
| `src/components/charts/TickerNetFlowChart.tsx` | L778 (row 30): `if (!containerRef.current \|\| !chartRef.current) return` in the width-observer effect | Same effect-order reason. |
| `src/components/charts/TickerNetFlowChart.tsx` | L567 (row 26): `netVolSeriesRef.current?.setData(flowData.netVol)` | Guarded by `?.`, which V8 does not count as a branch. It is not an uncovered arm in the numbers, and it is not tested either: no test runs it with a null ref. The create effect assigns all four series refs together, so the NCP/NPP guard above it implies net volume is set. |
| `src/components/AlertRow/alert-row-helpers.ts` | L48: the `y == null` operand in `formatExpiryFull` (Task 7, L2) | V8 counts it as run (64/64 branches), but no input can tell it apart: `String.prototype.split` always returns at least one element. The operand exists for `noUncheckedIndexedAccess`. |
| `src/components/AlertRow/alert-row-helpers.ts` | L213: `r.avgPrice != null &&` before `Number.isFinite(r.avgPrice)` in `computeTapeStats` (Task 7, L2) | Run, but redundant at runtime (`Number.isFinite(null)` is already false). It narrows the type. |

Task 7's review gave the two `alert-row-helpers.ts` operands as L42 and L165; Task 8's additions moved them to L48 and L213 (later source wins).

The final-review fixes (`4b5fe96b4..69283a4be`) moved some of these lines again, checked against the final gate's `coverage/lcov.info`: `refresh-tracker-contracts.ts` L272 is now L280. `TickerNetFlowChart.tsx` rows 25 to 30 are now L379, L545 (the `?.` of row 26), L556, L616, L645 and L756, because `compactMagnitude` left the file. `alert-row-helpers.ts` L48 and L213 are now L52 and L246.

**Executed, not pinned.** V8 counts these arms as covered and each has a test that asserts the defensive result, but a second guard gives the same answer, so a mutant that removes the guard survives. Under the 11:02 rule they stay.

- `src/components/SilentBoom/index.tsx:725`, `silentBoomFeed.data?.hasMore ?? false`. The `?? true` mutant survives too. With no data there are no alerts, and `hasMore` is read only where alerts exist (the pager and the all-filtered note).
- `src/components/SilentBoom/index.tsx:749`, `tickerCounts.data?.tickers ?? []`. `useNeverVanishFeed` repeats `serverTickerCounts ?? []`.
- `src/components/SilentBoom/index.tsx:1024`, `Number.isFinite(triggerMs) ? triggerMs : 0`. `useTickerGrouping` sinks a non-finite time itself. The test pins the result (the unparseable row sorts last).
- `src/components/SilentBoom/index.tsx:1027`, `a.clusterStrikeCount ?? 0`. `useTickerGrouping` repeats `s.clusterStrikeCount ?? 0`.

The `section-parsers.ts` `if (rejMatch != null)` that was listed here is gone: the final review folded it into `const statusDetail = rejMatch ?? '';` (`69283a4be`).

Dropped from the Task 9 list: the old L952 `delta === 0` early return (folded under the owner's 14:56 decision), and the counter-flow helper's `if (delta == null) return false` mutant (H4). The helper no longer has that line: `isCounterFlowAtFire` is `computeFlowMatch(...) === 'mismatch'` (`macro-badges.ts:88-94`).

Also off the list: `deltaFromAtFire`'s `ncp == null || npp == null` at `macro-badges.ts:74`. Its `||` to `&&` mutant passes every test, since the next line's `Number.isFinite(null)` is false anyway, but tsc rejects it. `Number.isFinite` is typed `(number: unknown): boolean`, not a type guard, so only the null check narrows `ncp - npp`. A scratch copy of the mutant failed tsc with TS18049 on both operands (checked 2026-12-06). It is pinned by the type check, not a test.

### Files left below 100% on purpose

- `src/components/PositionMonitor/statement-parser/value-parsers.ts`: 84/86 lines (97.7%), 67/87 branches (77.0%), 7/7 functions. Uncovered lines L158 and L192; 20 lines carry an uncovered arm (L30, 69, 71, 78, 91, 93, 97, 108, 110, 112, 121, 124, 125, 157, 162, 168, 176, 184, 197, 199). The same 20 arms were uncovered at aa36aaf6b (83/85 lines, 65/85 branches). Task 6b added `fieldAt`, which is fully covered. The file is not one of the 12. Goes to whole-app W5-10 (group-08 §34).
- `src/hooks/useSilentBoomFeed.ts`: 26/26 lines, 41/45 branches (L125-127, L130). Same 4 arms as at aa36aaf6b (44/48); the percentage dipped only because Task 9b removed covered arms. Goes to W6-1.
- `src/hooks/useSilentBoomTickerCounts.ts`: 13/13 lines, 26/30 branches (L87-89, L92). Same 4 arms as before (29/33). Goes to W6-1.
- `src/components/LotteryFinder/index.tsx`: 285/298 lines, 320/350 branches, 94/104 functions. At aa36aaf6b it was 296/309, 334/366, 94/104. The counter-flow change removed the dead `delta === 0` lines and closed two arms. The rest is W5-6's, in the planned `LotteryFinderSectionGaps.test.tsx`.
- `src/components/charts/netflow-time-grid.ts` is at 41/42 branches (only the accepted L200 arm). It had 7 uncovered arms at aa36aaf6b, so W6-1 has nothing left in it.

### Floors

Task 10 (`778aa5fad`), `vite.config.ts` `coverage.thresholds`, lines / branches:

| Folder | Old | New | Local now | Gain over the spec's baseline (rounded down) |
| --- | --- | --- | --- | --- |
| `src/components/**` | 93 / 84 | 94 / 87 | 97.74 / 92.14 | +1.22 / +3.34, so +1 / +3 |
| `api/cron/**` | 95 / 84 | 95 / 85 | 98.66 / 90.94 | +0.41 / +1.50, so +0 / +1 |
| `api/!({_lib,cron,__tests__}/**)` | 94 / 87 | unchanged | 97.07 / 90.65 | +0.40 / +0.21 |
| `src/hooks/**` | 96 / 85 | unchanged | 98.44 / 90.37 | +0.29 / +0.53 |
| `src/utils/**` | 97 / 92 | unchanged | 98.32 / 94.18 | 0 / 0 |
| `api/_lib/**` | 97 / 89 | unchanged | 98.77 / 92.71 | not in the spec's baseline table |

Margins under the local figures are now 3.74 / 5.14 (components) and 3.66 / 5.94 (cron), at or above what they were. The per-file `FLOORS`, the reporters and the "No HTML reports" comment are untouched. The gate passed at these floors: 851 test files and 26,282 tests passed (4 skipped); scripts 123 files and 7,102 tests. At aa36aaf6b it was 848 files and 25,598 tests.

Wave 2 baseline (the Task 9b gate's lcov at `d08af7418`; Task 10's gate re-measured identical figures). Use Task 10's gate numbers if a later run differs.

| Folder | Lines | Branches |
| --- | --- | --- |
| `api/cron/**` | 98.66 (5964/6045) | 90.94 (3183/3500) |
| `api/_lib/**` | 98.77 (12672/12830) | 92.71 (9223/9948) |
| `api` endpoints (`api/!({_lib,cron,__tests__}/**)`) | 97.07 (3908/4026) | 90.65 (2694/2972) |
| `src/components/**` | 97.74 (8970/9177) | 92.14 (9406/10208) |
| `src/hooks/**` | 98.44 (4098/4163) | 90.37 (2854/3158) |
| `src/utils/**` | 98.32 (2160/2197) | 94.18 (1586/1684) |

### Rulings worth keeping

- **The fold test (owner, 2026-12-06 ~11:02 CT).** A fallback that guards outside data, an invariant held in another function or file, or a later edit that could break the guard stays, with no `!` or `as` in its place. If the same fallback repeats, it moves into one small helper whose fallback arm one test covers (`fieldAt`, `holdRemainingMin`, `sessionBoundsSec`). Otherwise it is listed above. Only true dead structure is folded: code after a return, a check repeated in the same function, a legacy constant, a guard for an environment the app never runs in, a React 18/19 no-op. A `?.` keeps the protection but V8 doesn't count it, so list it as "guarded, not tested".
- **A fold may not change an existing assertion; a bug fix may.** A fold that needs one stops the task. Forced assertion changes in wave 1: the Task 3 mock (`unsubscribe()` resolves `true`), two Task 6 Sentry-call assertions, and two Task 8 `$-7.0M` tooltip rows. Each is named in its report.
- **A formatted figure's sign, unit and color follow the figure it prints.** Round first, then pick the unit, the sign and the color class. Tasks 6 and 8 applied it. The owner kept it in scope for waves 2 to 6 (2026-12-06 ~14:50 CT). It is repo-wide call 6 in the whole-app spec.
- **Test placement for slow files.** Add no test to `LotteryFinderSection.test.tsx`, `SilentBoomSection.test.tsx`, `FuturesCalculator.test.tsx` or `ChartAnalysis.test.tsx`. New gaps go in a new `*.controls.test.tsx` or `*Gaps.test.tsx`. Moving a slow file's fixtures into `src/__tests__/helpers/` is allowed, because it only deletes lines.
- **Reword-only amends of unpushed commits.** The controller may amend an unpushed commit's message when nothing is staged and content is unchanged (`bceaf6812` to `2421a6fcb`, `42d5f1abb` to `478e37150`, to fix wrong reasons in the message). Implementers may not amend. A pushed commit keeps its message: the Task 6 revert subject and Task 7's "60 cases" stay.
- **Small findings ride, they don't buy a gate.** Fix every minor now, but a comment or test-only fix goes in as a separate commit on the next task's gate (6b Low-A rode with Task 7, Task 8's two nits with Task 9, 9b's two with Task 10). A review round closes when its additions are in; later observations go to the ledger.
- **Survivors that are type-forced or repeat a guard held elsewhere are listed, not removed.** A missing contract or a missing spot (an empty or partial UW payload) now reports `partial` with one warning capture per run, and a rejected ticker fetch reports `partial` with its own capture (`4b5fe96b4`, after the final review); R4's failed writes still report `error`.
- **Check claims against the source.** The spec's B1-B premise was wrong, and the Push API text settled it. Task 9's first commit message credited a zod schema the client doesn't have. The Task 8 brief dropped B4-R: before composing a brief, grep the spec's bug and fold tables for every row that names the task, not just the task's own section. The spec itself was the plan for wave 1 (no separate writing-plans doc), so those tables are the per-task requirements.

### Final review (2026-12-06)

Verdict `continue`: the whole-branch review of `11baeb7af..f0fdc7d42` found nothing that needed a rewrite. Its I1 and M1 to M5 were fixed in one wave (`4b5fe96b4..69283a4be`, on `f0fdc7d42`), one commit per item, each test first.

- **I1** (`4b5fe96b4`): `refresh-tracker-contracts` no longer hides a contract or a spot that UW left out. One `Sentry.captureMessage` warning per run (fixed fingerprint, each list cut to 100 with its full count). The run returns `partial` with `missing_contracts`, `spot_missing` and `failed_batches` in its metadata; a run where everything arrives stays `success` with all three at 0.
- **M1** (`0642ed229`): `compactMagnitude` and `ROUNDED_TO_ZERO` moved from `TickerNetFlowChart.tsx` into `src/utils/compact-figure.ts`, which has its own table test. `flowMatchBadge` takes its unit and sign from the rounded delta: $30K and $400 print in their own unit, and 30 cents prints `+$0`, not `-$0.0M`.
- **M2** (`837bff73f`, `1b49e0c71`): the %OTM figure, its color and its "in/out of the money" hover read one printed value (`formatOtmPct`, `isPrintedOtm`, `otmFooterTooltip`; `otmPanelTooltip` moved into `alert-row-helpers.ts`). A strike -0.03% in the money now prints a neutral "0.0%" and reads "out of the money" in the Lottery and Silent Boom rows. Before, it printed "-0.0%" in amber with a "0.0% in the money" hover. (Both commit messages say the old figure printed "0.0%"; it printed "-0.0%".)
- **M3** (`4d0a24a3e`): zod schemas for both 2xx bodies of `PeriscopeChatHistory`. A bad body shows the shared `INVALID_SHAPE_ERROR`, keeps what was on screen and reports through `captureUnlessAuth`. Added beyond the review: a good dates body clears the error an earlier dates fetch left.
- **M4** (`854034969`): the date change handler drops the old rows and error in the same event, and `rowsLoaded` replaces `loading` in the count and empty-state guards. "1 row" reads right. One test beyond the review's four: a `Profiler` test pins the handler's `setError(null)`, since a mutant without it survived the other tests.
- **M5** (`69283a4be`): `const statusDetail = rejMatch ?? '';`. This overturns the Task 1 minor-2 ruling; no assertion changed.
- **Routed, not fixed here:** `tideBadge` and `flowBadge` in `macro-badges.ts` print `diff.toFixed(0)`, so a `diff` between -0.5 and 0 shows "-0" with ⬇ and the red class. It is a W6-1 site, listed under repo-wide call 6 of the whole-app spec.
- **Left as they were**, with the review's reasons under "Left open": the Task 6 -0.5 rounding split and the two palettes, and the Task 9 `flowBadge` tooltip text.

### Appendix: tasks, commits and CI

| Task | Commits (oldest first) | CI run on the last commit |
| --- | --- | --- |
| 1 | `f0d35c75d`, `aee829c9e` | 47614939238, success |
| 2 | `0f0f071a3`, `ce5a0b11e` | 47617892974, success |
| 3 | `18ec6285d`, `160fa488d`, `8a4c0ca4d` | 47620637895, success |
| 4 | `addcc09b8..efd82bed2` (6 commits) | 47627296220, success |
| 5 | `01572f4e4`, `6e17917d5` | 47630517274, success |
| 6 | `4d5d8f8fe..7a99ccce0` (7 commits, incl. the revert `664941879`) | 47680027534, success |
| 6b | `380a1ed3b`, `365ade0c4` | 47683347749, success |
| 7 | `73ef1b901`, `9b626027d` | 47685788216, success |
| 8 | `ffff98be5..a469ec4fe` (13 commits) | 47697711527, success |
| 9 | `7ec5be078..184266ba3` (14 commits; the push also carried the whole-app spec `5346176dc`) | 47715570259, success |
| 9b | `d08af7418` | 47716855829: attempt 1 failed on a vitest worker crash in app shard 1 (no test failed; Deploy Gate failed because the app job was skipped), attempt 2 success |
| 10 | `3309eeb0e`, `778aa5fad` | 47718412590, success (CodeQL 47718411880, success) |

Result per file at the Task 10 gate (lines / branches / functions):

| File | Result |
| --- | --- |
| `section-parsers.ts` | 208/208, 191/191, 9/9 |
| `TickerNetFlowChart.tsx` | 222/222, 156/161, 44/44 |
| `refresh-tracker-contracts.ts` | 187/187, 113/114, 41/41 |
| `PeriscopeChatHistory.tsx` | 103/103, 137/137, 34/34 |
| `SilentBoom/index.tsx` | 267/267, 323/325, 92/92 |
| `SilentBoomRow.tsx` | 135/135, 192/192, 17/17 |
| `LotteryRow.tsx` | 144/144, 229/229, 30/30 |
| `LessonLibrary.tsx` | 84/84, 84/84, 27/27 |
| `usePushSubscription.ts` | 71/71, 30/30, 10/10 |
| `AddContractForm.tsx` | 105/105, 65/65, 37/37 |
| `periscope-lessons-update.ts` | 50/50, 32/32, 7/7 |
| `periscope-chat-update.ts` | 41/41, 40/40, 2/2 |
| New or touched shared files | `format-utils.ts` 16/16, 16/16, 2/2; `alert-row-helpers.ts` 74/74, 64/64, 13/13; `macro-badges.ts` 17/17, 20/20, 6/6; `flow-match.ts` 6/6, 16/16, 1/1; `netflow-time-grid.ts` 59/59, 41/42, 5/5 |
