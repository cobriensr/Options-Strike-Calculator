# Checking agents' work: the harness around this repo's coding agents

Claude Code agent sessions made 7,285 of this repository's 8,120 non-merge commits (as of December 2026). Agents report with confidence whether they checked or not, and a written instruction to check doesn't reliably stop them. This page covers what I put around them: hooks that enforce some of the rules, reviewer agents with no edit tools and a guard on their shell commands, and a review that checks whether agent behavior changed after a rule was written.

## The problem

This is a single-owner tool for trading same-day S&P 500 index options, and I trade with it, so a wrong number costs money. Several agent sessions run at once on one machine against one repository, and a push to `main` deploys.

Agent sessions also made every commit to the hooks on this page. My part is deciding what the agents may do, what gets enforced rather than asked for, and which changes I read before they ship.

## What made it hard

**Agents state what code does without opening it.** In November 2026 I trialled a code-graph tool on six past cases where agents had got their bearings wrong. None was a failed search; each time, an agent had stated what code does without opening it. A brief said a function writes to the database when it doesn't. A recommendation to refuse an endpoint's saves didn't list its callers. Implementers and reviewers caught them, but late. A line in my global instructions, "Verify Against Source, Not Reports", hadn't stopped it.

**Written rules break.** The rule to put a watcher on every background agent lived in the agents' memory notes from October 25 and was broken four times. The losses were about 2 hours, 53 minutes, 6.9 hours overnight and 62 minutes, the last an implementer sitting on a permission prompt no one saw. On one day in November, two mistakes that written rules already covered came back anyway:

- a pipe hid a failed `git rebase --continue` inside an `&&` chain;
- a UTC time was computed with the summer offset after daylight saving had ended.

**A checker that shares the author's beliefs adds little.** A design's author has already checked it against what it believes, and a reviewer that fixes what it finds grades its own fix.

**Enforcement costs time, and the sessions share it.** A full check of the repo took about 12 minutes on a quiet machine and 23 on a busy one, even for a 100-line change.

## What I put in place, and why

**The loop** ([CLAUDE.md](../../CLAUDE.md), "Development Workflow"). An implementer agent writes the change in a git worktree, test-first where a test applies, runs the gate and commits locally. A reviewer agent returns `pass`, `continue` or `refactor`, reviewing more deeply the riskier the change; the smallest changes get no review. The main session pushes. Changes to trade math, login, database migrations and the research ledger stop for me to read, even inside an approved plan. That stop is a written rule, not a hook.

**Twelve agents with fixed jobs** ([.claude/agents/](../../.claude/agents/)). The implementer writes code and is told never to push. Seven are read-only reviewers: code, specs, reported bugs (the verifier), security, silent failures, cron jobs and the analyze prompt. Their definitions grant no edit tools. They still have a shell, so [readonly-agent-guard.mjs](../../.claude/hooks/readonly-agent-guard.mjs) denies the usual ways of changing things from it: git, npm, gh and deploy commands that write, and plain file writes outside the temp folder. It is a list of known write commands, not a sandbox, but without it reviewer independence was only an instruction.

**The claim gate** ([claim-gate.mjs](../../.claude/hooks/claim-gate.mjs)). Before its first edit, an implementer writes down the facts its task depends on. Each gets a verdict and the file or search that settles it, or the reason it can't be checked. For example, with made-up names:

```text
- true: `parseWindow` defaults `startMs` to null | api/_lib/windows.ts
- true: nothing else calls `parseWindow` | ran: parseWindow, over api/ scripts/ src/
```

The hook reads the agent's own transcript and refuses its edits until the transcript shows a successful call naming every file and search the list cites. That shows the agent touched them, not that it read them well.

The alternative was a verifier agent on every task: about 16 extra runs a day (333 implementer runs in the three weeks before December 10), at a median 5.5 minutes each. The implementer didn't write the brief, so it isn't checking its own beliefs, and it already makes a median of 21 tool calls before its first edit. Written rules came first, but a report can't show the check came before the edit; the transcript can.

**Adversarial review of designs.** Every new spec or plan is meant to get a hostile read from a fresh `spec-reviewer` agent before I see it. Its brief is only the doc's path (for a plan, its spec's too), so the author adds no case for the doc. A reminder came first, but it could be ignored and could miss a doc written from the shell. Now two checks back the rule:

- For a doc written with the Write tool, a Stop hook blocks the end of the turn twice, then lets it end and warns me.
- The pre-commit hook refuses an agent's commit that adds a doc until a review or my waiver is on record.

**Disproving a bug before reporting it.** A bug found by reading code goes to the `verifier` agent, which tries to disprove it before it reaches me or gets fixed. The rule, still written rather than a hook, came from a reported bug that a spec had already ruled out.

**The commit gate** ([.githooks/pre-commit](../../.githooks/pre-commit)). An agent's commit of app, script or tooling code is refused unless the last passing `npm run review` sealed the same files and covered the areas they belong to. The sealing command refuses to run outside the review.

To cut the cost, the gate works out its checks from the changed files ([gate-plan.mjs](../../scripts/_lib/gate-plan.mjs)):

- Commits of only docs, Python or most CI files need no seal.
- An app change is type-checked, linted and built, and runs only the tests the change reaches.

One full gate runs at a time across all sessions, in queue order. CI runs every app check on every push to `main`, and the browser, Python and service jobs when their files change. Vercel holds a build off production until CI's Deploy Gate passes.

**Keeping private things out of a public repo.** A pre-commit check refuses a commit that adds my home-folder path or the id of a real Claude Code transcript. A push scan checks every commit a push sends for both, and refuses a push that adds a file the repo's `.gitignore` matches. Once set up in a clone, it runs the scan as `origin/main` holds it, so editing a checkout's copy doesn't change it, and refuses the push if that code can't be read or run.

**Turning a broken rule into a hook.** The watcher and pipe rules are hooks now. One blocks the end of a turn while a background agent has no watcher (twice, then it warns me), and the watcher reports likely permission prompts and stalls. `pipe-exit-guard` denies a command that pipes a git or gate step and then chains with `&&`.

**Measuring whether written rules work** ([.claude/scripts/weekly-review/](../../.claude/scripts/weekly-review/README.md)). A review I start by hand (a reminder offers one when the last is over a week old) reads the local session transcripts and reports seven signals, including stalls, corrections, repeated commands and flaky tests.

One signal, rule efficacy, covers the nine rules it has matchers for. It compares how often each rule's target behavior happened in the 14 days before the rule with the rate since, per 100 calls of the kind it watches (or per session), and gives a verdict only when the whole 95% interval on that ratio falls in one band:

- keep (half the old rate or less);
- reword (a smaller drop);
- replace with a hook or script (no drop).

It proposes changes and applies none. It isn't a benchmark of agent tasks; it checks whether a behavior changed after the rule was written. I don't quote its verdicts: its output quotes session text, so it stays out of the repo, and seven of the nine rules come from the agents' memory notes, which aren't public.

## Evidence (as of December 2026)

- 7,285 of 8,120 non-merge commits (89.7%), March 7 to December 30, 2026, carry a Claude co-author line. It means an agent session made the commit, not that no person touched the code.
- 12 agent definitions, 7 of them read-only.
- 28 hook registrations in [.claude/settings.json](../../.claude/settings.json), plus three git hooks: pre-commit, pre-push and the push scan.
- 11 hook test files run in their own CI job on every push to `main`; it holds back no deploy, since hooks never ship to production.

## What's still open

- The claim gate watches only the Edit and Write tools, so a shell edit gets past it (by a rough count, 4 of 333 past runs made their first change that way). Fix rounds sent to the same agent reuse its first list.
- Most of the Claude Code hooks fail open, because a failing hook once blocked every shell in every session; the `.env` guards and the git checks fail closed. The hooks catch habit and accident, not an agent set on getting around them.
- The rule-efficacy interval treats events as independent, but they cluster inside sessions, so the true interval is wider than printed. It has no control for other changes, and most of its thresholds were set while it was being built.
- Most written rules have no matcher, and there is no fixed set of agent tasks scored over time.
- The review's own tests run only by hand, and a few Windows-only hook test cases never run in CI.

## Where to look

- [CLAUDE.md](../../CLAUDE.md), "Development Workflow": the loop, the review tiers and the changes I read.
- [claim-gate.mjs](../../.claude/hooks/claim-gate.mjs) and its design, [2026-12-10-brief-claim-gate-design.md](../superpowers/specs/2026-12-10-brief-claim-gate-design.md).
- [.githooks/pre-commit](../../.githooks/pre-commit) and [gate-plan.mjs](../../scripts/_lib/gate-plan.mjs): the commit gate and how it plans its checks.
- [weekly-review/README.md](../../.claude/scripts/weekly-review/README.md): the signals and the rule-efficacy method.
- [.claude/README.md](../../.claude/README.md): the hooks, and how to run their tests.
