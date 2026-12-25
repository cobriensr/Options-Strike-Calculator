"""Capture fixtures/pin_analysis_golden.json from pin_analysis at a commit.

Usage, from ml/ (the venv's python; .venv/bin/python on macOS/Linux):

    .venv/Scripts/python tests/capture_pin_goldens.py <commit>

test_pin_golden.py's docstring names the commit the current goldens came from.

It takes ml/src/pin_analysis.py as of the named commit with `git show`, never
the working tree, so the goldens record what the module did before a change:
capture from the original module, then run test_pin_golden.py on the changed
one. It runs each scenario in pin_fixtures.GOLDEN_SCENARIOS through
pin_fixtures.run_golden_scenario, the same runner the test uses, and writes
tests/fixtures/pin_analysis_golden.json (`--out PATH` writes elsewhere).

A script, not a test: pytest collects only test_*.py. It reads no database
and no .env. Every read and write main() reaches is patched by run_main, and
before the module is imported, psycopg2's connect, utils.load_env and
utils.save_section_findings are swapped for stubs that stop the script. The
scenarios run inside ledger_fakes.offline_ledger, so a study that opens a research
run writes to an in-memory ledger and reads no .env file.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

TESTS = Path(__file__).resolve().parent
ML = TESTS.parent
GOLDEN_PATH = TESTS / "fixtures" / "pin_analysis_golden.json"


def _refuse(*args, **kwargs):
    raise SystemExit("capture_pin_goldens: refused a database or .env access")


def _module_at(commit: str, into: Path) -> Path:
    """Write ml/src/pin_analysis.py as of `commit` into `into`."""
    source = subprocess.run(
        ["git", "show", f"{commit}:ml/src/pin_analysis.py"],
        cwd=ML,
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    ).stdout
    path = into / "pin_analysis.py"
    path.write_text(source, encoding="utf-8")
    return path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("commit", help="the commit whose pin_analysis.py to run")
    parser.add_argument("--out", type=Path, default=GOLDEN_PATH)
    args = parser.parse_args()

    sys.dont_write_bytecode = True
    with tempfile.TemporaryDirectory() as tmp:
        module_path = _module_at(args.commit, Path(tmp))
        sys.path[:0] = [tmp, str(ML / "src"), str(TESTS)]

        import psycopg2

        psycopg2._connect = psycopg2.connect = _refuse

        import utils

        utils.load_env = utils.save_section_findings = _refuse

        import ledger_fakes
        import pin_fixtures

        import pin_analysis

        if Path(pin_analysis.__file__).resolve() != module_path.resolve():
            raise SystemExit(f"imported the wrong module: {pin_analysis.__file__}")

        goldens = {}
        # A study that opens a research run reaches an in-memory ledger, not R2 or
        # the .env files, and may attach a plot from the temporary folder.
        with ledger_fakes.offline_ledger((Path(tempfile.gettempdir()),)):
            for name in pin_fixtures.GOLDEN_SCENARIOS:
                with tempfile.TemporaryDirectory() as plot_dir:
                    result = pin_fixtures.run_golden_scenario(
                        pin_analysis, name, Path(plot_dir)
                    )
                goldens[name] = result
                print(
                    f"{name}: {len(result['stdout']):,} chars of stdout, "
                    f"{len(result['findings'])} findings, {len(result['plots'])} plots"
                )

    args.out.write_text(
        json.dumps(goldens, indent=1, ensure_ascii=False) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    print(f"wrote {args.out} from pin_analysis.py at {args.commit}")


if __name__ == "__main__":
    main()
