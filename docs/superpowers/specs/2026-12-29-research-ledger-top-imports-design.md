# Research ledger: a locked study imports everything at the top (lock-time check) — design

**Status:** the owner chose this on 2026-12-29 ("Docs + lock check, both now"), and chose the blunt rule ("Blunt: every import at top"). It extends Plan 2 Task 7 (`lock`) and ships in the same owner read (read B).

**History:**

- **The first choice was a runtime guard.** The owner first chose a runtime import guard ("Docs + guard, both today").
- **Its review found a blocker.** The guard keeps held-back days clean only for re-runs of the same plan. When the locked code itself imports the bad module, the plan can never pass, and a corrected plan finds the days already seen, with or without the guard. Plan decision P8 (2026-12-27) had also rejected that guard, for its import-hook code.
- **So the owner chose this check instead, and the guard is not built.** Review 2 of this design added the entry files, the module-level run rule, lambdas, parsing from bytes and the test changes below.

**Parent spec:** `docs/superpowers/specs/research-integrity-safeguards-2026-12-22.md`. Plan: `docs/superpowers/plans/2026-12-27-research-ledger-verdicts-plans-lock.md` (Tasks 7 and 8).

## Goal

`lock` refuses a plan when a study file it scans does either of these:

- imports anything inside a function;
- opens the run outside one.

The scanned files are the plan's own code files and the study's registered entry files. With both rules met, every import that the scanned files make themselves happens when the script loads, before start check 6 compares the loaded code with the locked commit. So a bad import in those files is found before any held-back day is read.

A helper the study imports at the top but that is not in `code` can still import inside its own functions. So `ml/plans/README.md` tells authors to list in `code` every repo helper the study loads, which puts it in the scan. That adds no family links: `family._code_of` already adds every module a confirmatory run loaded.

## Why

Start check 6 (`_confirm` in `ml/src/research_ledger/ledger.py`, `_locked_code_problem`) compares only the modules that are loaded when the run starts. A module the study first imports inside the body is compared only at the finish (`_code_check`). If it does not match the locked commit, the finish says `code_check: failed`. Then `family.holdout_status` counts the run as a look for the whole family.

The case that bites is a study's own code importing, inside a function, a file the commit does not hold, such as a gitignored `my_settings.py`.

Example: plan A's `evaluate()` does `import my_settings`.

- **Today:** A is locked and its run reads the held-back days. The finish fails, the days are seen, and every later plan of the family gets a capped verdict.
- **With this check:** `lock` refuses A with `ml/src/example_study/run.py:41: imports my_settings inside evaluate`. Nothing is signed. The author moves the import to the top. Start check 6 then refuses the run before anything is read, because `my_settings.py` is not in the commit.
  - Locking a commit whose study cannot load leaves a plan that can never run. It still counts in the family's `m`, because a superseded plan stays in the family. The run fails at import, before `research_run`, so no held-back day is read. CI's `test_study_entrypoints.py` imports each registered entry in a fresh interpreter, so such a commit turns main's ML job red. What `lock` does about that is the one owner question still open (see "Open questions").

## Design

**Which files.** Every `.py` file at the pinned commit `sha` that is either:

- held by the plan's `code` paths (a folder covers the files under it);
- or one of the study's `registry.STUDIES[...].entry_files`.

The paths come from the `ls-tree -r -z --name-only <sha>` listing that `_check_commit` in `cli.py` already makes. Add the entry files to that one call, so there is no second `ls-tree`. An entry file not tracked at `sha` is refused, as a `code` path is. Adding the entry files to `paths` also puts them under `_check_tree`'s clean check. That is intended: the owner signs what is on disk. Other files, such as `.ts`, are skipped.

Each file is read as committed (`git cat-file blob <sha>:<path>`, through `_git_run`), never from the working tree. That is the same rule `lock` already follows for the plan text. The bytes go straight to `ast.parse`. Bytes, not decoded text, so that a BOM or a coding cookie parses as Python reads it.

**The rules.** Function bodies are those of `def`, `async def` and `lambda`, at any depth, methods and nested functions included. A file is refused when:

1. **An import sits inside a function body:**
   - an `import` or `from … import` statement;
   - a call to `__import__(…)`;
   - a call whose callee is named `import_module`, such as `importlib.import_module` or a bare `import_module`.

   Only the body counts. A decorator or a default argument runs at load and is not refused. The exception is a `def` nested inside a function: its decorators and defaults run when the outer function runs, so they count as part of the outer function's body.

2. **A `research_run(…)` call sits outside every function body,** inside `if __name__ == "__main__":` included. That block is exempt from rule 1 only, never from this rule. A run opened at module level would let module-level imports after it load after start check 6. Every wired study opens it inside a function today (an AST probe over the 17 entry files).

The walk is iterative: an explicit stack that carries the enclosing function's name, never a recursive visitor. A deeply nested file then cannot raise `RecursionError` in the walk.

Everything else at module level passes:

- `try`/`except ImportError` blocks;
- `if TYPE_CHECKING:` and `if __name__ == "__main__":`;
- `with warnings.catch_warnings():`;
- class bodies;
- module-level `importlib.import_module(name)` with a variable.

The rule is blunt by the owner's choice: a standard-library or installed-package import inside a function is refused too, although such imports are never compared with the commit. Five of the 17 registered studies have function-level imports today, 17 sites in all. Each moves them to the top before its first lock:

| File                            | Sites |
| ------------------------------- | ----- |
| `clustering.py`                 | 5     |
| `pin_analysis.py`               | 4     |
| `scripts/lottery_exit_study.py` | 4     |
| `phase2_early.py`               | 3     |
| `visualize.py`                  | 1     |

`lottery_exit_study.py`'s late imports are repo modules (`_report_weights`, and `anchor_backfill_extract` after a `sys.path.insert`), not libraries. Moving `_load_helpers`'s `sys.path.insert(0, …)` to the top would break the README's "Append, never insert" rule, so whoever wires that study for a lock changes it to an append. Five of these entry files, and `_report_weights.py`, are nightly watch paths, so that edit follows the nightly push window.

**A refusal.**

- **How it ends:** exit 1 through `_refusal`, with nothing written. The ledger is not opened, because the scan runs before `store.open_store`.
- **Every problem in one refusal:** each one is listed, sorted by path and line, so the owner fixes them all in one push. After 20 lines it adds `and <k> more`. Otherwise each import found by rule 1 would cost a push-and-lock cycle, because `lock` reads a commit already on origin/main and a Claude session cannot run it.
- **An import line** reads `<repo path>:<line>: imports <module> inside <function>`. A lambda is named `a lambda`. Where the call names no constant module, the line says `imports a module`.
- **A run line** reads `<repo path>:<line>: opens research_run outside a function`.
- **Escaping:** text from the file is escaped as the other lock output is (`report.ascii_inline`) and capped at 80 characters.
- **A file that does not parse:** refused as `<path> cannot be parsed (line <n>)`, or `(line unknown)` when Python gives no line, as for a NUL byte. "Does not parse" covers `SyntaxError`, `ValueError`, `MemoryError` (a parser stack overflow) and `RecursionError`.
- **When git fails** to give a blob, the command exits 1, naming git, as the other git failures in `lock` do.

**The scan as a function.** A pure function in `cli.py` takes `{repo path: bytes}` and returns the problem lines. `lock` gives it the blobs at `sha`. A pytest, `ml/tests/test_research_ledger_plan_imports.py`, runs it over every non-template plan under `ml/plans/*/`, on the plan's `code` files and the study's entry files as they are on disk. So a violation fails CI before the push, not at the owner's `lock`. Today it finds no plans, and its self-tests use made-up files.

As built, three limits:

- The test runs only when CI's ml job does (`ml/**`, `scripts/**` and a few named files). So a `.py` in a `code` path elsewhere is caught only by `lock`.
- It reads locked and superseded plans too. A later function-level import in their files turns CI red, although the locked commit is unaffected.
- It skips a `code` path that is missing on disk, which `lock` refuses as untracked. No violation gets through that way: a missing file has nothing to scan, and its plan cannot be locked.

**Where.** In `_lock`, right after `_check_commit`, before `store.open_store`. The README's numbered lock checks get it as a new item, and the items after it are renumbered.

**Not covered.** Say so in the README.

- **Modules outside the scanned files,** such as a shared helper under `ml/src/utils/`. Their imports inside functions are not checked. A committed file they import late matches the locked commit, except under `constants.OUTPUT_PATHS` (`ml/experiments/`). `family._is_clean` ignores changes there, so an edited or untracked `.py` in that folder can still mismatch.
- **Other ways to import:**
  - `exec`, `runpy`, or `importlib.util.spec_from_file_location` with `exec_module`;
  - `importlib.reload`;
  - an `import_module` bound to another name (`from importlib import import_module as load`), or one reached through `getattr`;
  - unpickling (`pickle` or `joblib` loads import the class's module).
- **A generator expression or comprehension at module level** that is consumed later.
- **Rule 2 matches by name:** `research_run` imported under another name (`as rr`), or a function that returns `research_run(…)` for the module to enter. No study does either today.
- **A file edited during a run** after it was loaded. The finish check reads the bytes on disk.
- **A Python with lazy imports** (PEP 810, planned for 3.15) would defer module-level imports. Revisit this rule before the ml venv moves to one. This is unverified: the venv is 3.14.8, whose `ast.Import` has only `names`.

## Phases

**Phase 1, code and test:**

- `ml/src/research_ledger/cli.py`: the scan, called from `_lock` after `_check_commit`. `_check_commit` gains the study's entry files in its `paths`.
- `_check_tree`'s message, which says "the plan file and its code paths must be clean", names the entry files too.
- `ml/tests/test_research_ledger_plan_imports.py`: the scan function's input/output table, and the run over `ml/plans/*/` described above.
- `ml/tests/test_research_ledger_lock.py`: TDD with `FakeGit`. Its `status` answers clean, and `fake_git.answers["cat-file"]` supplies each blob. `cat-file -e` (the forward check) and `cat-file blob` share that key, so a failure case uses a callable that fails on `blob` only. The scan cases need FakeGit, because with real git `_check_tree` refuses a dirty code path before the scan runs. The one real-git lock test, `test_lock_writes_a_signed_plan_object`, does reach the scan, which adds one real `cat-file blob` call (about 39, under the file's stated 40). Each test fails first:
  - **Refused, naming the path and line, with nothing written and the store never opened:**
    - a function-level `import x`;
    - a `from x import y` in a method;
    - an `import` inside an `async def`;
    - `importlib.import_module("x")` in a function;
    - `__import__("x")` in a nested function;
    - `import_module` in a lambda body;
    - `with research_run(…)` inside `if __name__ == "__main__":`;
    - a decorator call on a `def` nested inside a function;
    - two problems in two files, both listed and sorted, and a 25-problem file that shows 20 lines and `and 5 more`;
    - a dirty entry file, refused by `_check_tree`, whose `status` arguments include the entry files.
  - **Lock proceeds:**
    - module-level `try`/`except ImportError` imports;
    - `if TYPE_CHECKING:` and `if __name__ == "__main__":` imports;
    - a class-body import;
    - a decorator or default-argument call;
    - a module-level `import_module(name)`.
  - **Skipped:** a non-`.py` file in `code`.
  - **Refused:**
    - a `.py` that does not parse, including a NUL byte (`line unknown`) and a 200,000-deep expression (`MemoryError` or `RecursionError`), each as "cannot be parsed" with no traceback;
    - an entry file not tracked at `sha`.
  - **Scanned:**
    - a file under a folder path;
    - an entry file outside `code`, where a function-level import in it is refused;
    - a file starting with a BOM, which parses and passes.
  - **Git and terminal failures:**
    - a `cat-file blob` failure exits 1, naming git, with nothing written;
    - an `import_module("\x1b…")` constant is escaped in the refusal.
  - **Update** `test_lock_signs_the_commit_it_pinned_even_if_head_moves`. It pins the exact git command list, ending in one `cat-file`, and unpacks a single `ls-tree` and `cat-file`. Its new list holds the `cat-file blob` calls.

**Phase 2, docs:**

- `ml/src/research_ledger/README.md`:
  - the new lock check;
  - lock check 5 ("The plan file and every `code` path are tracked … and clean") names the entry files;
  - start check 6's sentence says the scanned files' own imports happen at load, by lock;
  - the "Not covered" list.
- `ml/plans/README.md`, and a YAML comment in `ml/plans/_template.yaml` (a key would be refused by `parse_plan`): import everything at the top of the study's files, and list every repo helper the study loads in `code`. The comment must not repeat a string that `test_research_ledger_plan.edited()` replaces, because that test asserts `text.count(old) == 1`.
- The parent spec: one line under the lock step pointing here, as a status edit.

## Thresholds and constants

None new.

## Open questions

- **Parse version (default taken):** the `ast.parse` of the interpreter that runs `lock`, which is the owner's ml venv. A file that only a newer Python can parse is refused as unparsable.
- **A commit whose study cannot load (owner; default (d) taken until the owner answers):** what `lock` does about a commit whose study can't import cleanly. Review 3 raised it, and the owner's automate-don't-operate rule rules out a manual "confirm it imports" step. (d) builds nothing, so (b) or (c) can be added later without undoing this work. Options:
  - **(b)** `lock` requires CI's green ML run for the commit;
  - **(c)** `lock` tries importing the entry files in a throwaway clean checkout of the commit;
  - **(d)** do nothing, and accept that such a plan wastes a place in `m`. No held-back day is read, and main's red ML job flags the commit.
- **Review log:** three reviews, the last allowed. Review 3's author findings are applied here; this doc gets no further review.

## Owner read and push

`cli.py` is an owner read, so this joins read B. `cli.py` is not an image file. The push still carries `ledger.py` and `constants.py`, so it stays after 15:00 CT and outside 01:15–06:30 CT.
