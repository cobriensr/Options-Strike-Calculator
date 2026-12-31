# Research lock: sign from the key file, never an ssh-agent (m2)

**Status:** owner chose "Point at a dead agent" on 2026-12-30. This was item m2 of Plan 2's final review, parked as ruling R29 for the owner. Parent spec: `research-integrity-safeguards-2026-12-22.md`. Plan 2 (`docs/superpowers/plans/2026-12-27-research-ledger-verdicts-plans-lock.md`) is shipped (0081d4736).

## Goal

`lock` and `init-signer` sign only by reading the lock key file, so `ssh-keygen` asks for the key's passphrase whenever the key has one, even while an ssh-agent holds that key. A key with no passphrase signs with no prompt either way: that is owner action O4's rule (parent spec), and this change does not check it.

## Today

- `signing.sign` runs `ssh-keygen -Y sign -f <key> -n research-ledger-lock <message file>` with `subprocess.run` and the caller's environment (no `env` argument). stdin, stdout and stderr are inherited and there is no timeout, so the passphrase prompt reaches the owner's terminal.
- Its two callers are in `cli.py`: `_init_signer` (it signs a probe, then verifies it against the line it is about to store) and `_lock`.
- `ssh-keygen -Y sign` first asks the agent named by `SSH_AUTH_SOCK` whether it holds the key. If it does, the agent signs and no passphrase is asked: ssh-keygen(1) says `-f` may name a public key whose private half is in ssh-agent.
- Two OpenSSH builds are on this box. Which one runs depends on the shell, because `signing.find_ssh_keygen` takes the first `ssh-keygen` on PATH:
  - From PowerShell, it is Windows's own build, OpenSSH 9.5p2 in `C:\WINDOWS\System32\OpenSSH\`. That is where the owner runs `lock`.
  - From Git Bash, the shell agents use, it is Git's build, OpenSSH 10.5p1 in `C:\Program Files\Git\usr\bin\`.
- Windows's own build uses the pipe `\\.\pipe\openssh-ssh-agent` when `SSH_AUTH_SOCK` is unset, so removing the variable doesn't take the agent away. Checked on this box on 2026-12-30 with `ssh-add -l` only:
  - With the variable unset, Windows's build tried a path (`Error connecting to agent: No such file or directory`), while Git's reported no agent (`Could not open a connection to your authentication agent.`).
  - The only copy of the pipe name in Windows's `ssh-keygen.exe` and `ssh-add.exe` is the string `SSH_AUTH_SOCK=\\.\pipe\openssh-ssh-agent`. That reads as a startup default for an unset variable, not a second try after a connection fails.
  - Pointed at a plain file, Windows's build opened that path (`error fetching identities: invalid format`). So it honors a set value.
- What guards against it today:
  - the README tells the owner never to add the lock key to an agent (`ml/src/research_ledger/README.md`, "The lock key");
  - this box's ssh-agent service is Stopped and Disabled (2026-12-29);
  - the `research-lock-guard` hook blocks a Claude session's sign and lock commands.

  If the key ever sat in an agent, the hook would be the only thing left.

## Approaches

1. **Point `SSH_AUTH_SOCK` at a path no agent listens on (chosen by the owner).** ssh-keygen cannot reach any agent, so it must load the key file and ask for the passphrase. It is one change to one call, and it holds whatever agents run.
2. **Refuse when `ssh-add -L` lists the lock key.** It catches the mistake and names it, but it depends on which `ssh-add` is found and how it talks to each agent build, and it leaves the agent path open whenever that check misreads.
3. **Leave it.** This relies on the README rule, the disabled service and the hook.

## Change

- `sign` passes `env=`: a copy of `os.environ` with `SSH_AUTH_SOCK` set to a path inside its own temporary folder that it never creates (`<folder>/no-agent`).
- Everything else stays as it is: stdio inherited, no timeout, the same argv, the same checks on the exit code and the `.sig` file.
- **Why a set, missing path, and not unset or empty:**
  - Unset falls back to the Windows pipe (above).
  - A set path that doesn't exist fails to connect on both builds. Checked 2026-12-30: `Error connecting to agent: No such file or directory` from both.
  - An empty value, passed through Python's `env=`, also meant "no agent" to Windows's build (`Could not open a connection to your authentication agent.`). The missing path is still the choice, because it gives the same answer on both builds and doesn't rest on how each one reads an empty value.
- **What ssh-keygen is expected to do with it:** it fails to reach an agent, reports that only at debug level, and loads the private key from the file, asking for its passphrase. This comes from memory of OpenSSH's `sig_sign`. Both builds contain the string "Couldn't get agent socket", but strings don't say whether it is fatal. So whether a failed connection aborts the sign is the one open question. Proof items 1, 3 and 4 answer it, and the build stops if a dead socket turns out to be fatal on either build.
- `verify` and `fingerprint` don't change: they never touch a private key.

## Proof

1. **The real sign tests already in `ml/tests/test_research_ledger_signing.py`** (throwaway keys with no passphrase) now run through the dead path. They show the dead path is not fatal when a key file is there. Each build needs its own run:
   - from Git Bash, Git's 10.5p1;
   - from PowerShell, Windows's 9.5p2, the build `lock` uses (the implementer runs the file there too);
   - on Linux, in CI.
2. **A unit test of the call's environment.** It replaces `subprocess.run` with a fake that records what it is called with, and it checks while the fake runs: `sign`'s temporary folder, and with it the dead path, is gone once `sign` returns. The file's `_fake_run` has no hook for that, so this test brings its own fake or extends `_fake_run`. `SSH_AUTH_SOCK` and a made-up variable are set with `monkeypatch`. The call's `env`:
   - holds the made-up variable unchanged;
   - holds an `SSH_AUTH_SOCK` that is non-empty and is not the caller's value;
   - holds an `SSH_AUTH_SOCK` that does not exist on disk at the moment of the call.

   `test_sign_leaves_the_terminal_to_ssh_keygen` keeps passing, because `env` is not a redirect.

3. **A real agent test.** It runs only where `shutil.which` finds `ssh-keygen`, `ssh-agent` and `ssh-add` in one folder, and that folder isn't Windows's `System32\OpenSSH`, whose agent is a service: Windows's build can't use Git's agent (`error fetching identities: invalid format`, 2026-12-30). So it runs from Git Bash on this box with Git's build, and on Linux in CI, and it is skipped from PowerShell.
   - Make a throwaway key with no passphrase.
   - Start a private agent in the foreground: `ssh-agent -D -a <tmp>/agent.sock` with `subprocess.Popen`, stopped in a `finally`. Wait until the socket exists, with a short bound.
   - `ssh-add <key>` with `SSH_AUTH_SOCK` set to that socket.
   - Delete the private key file and keep `<key>.pub`.
   - **Control:** run `ssh-keygen -Y sign -f <key> -n research-ledger-lock <file>` with the agent's socket. It must exit 0 and write a signature. This shows the agent signs when it can be reached, which is the hole.
   - **Subject:** with `SSH_AUTH_SOCK` set to the agent's socket through `monkeypatch`, `signing.sign(message, key)` raises `SigningError`. It could not reach the agent, and the key file is gone.
   - The implementer runs it from Git Bash before committing. If Git's agent won't start from the ml venv's Python with a Windows socket path, the implementer narrows the skip to Windows altogether, says so in the report, and runs the test once under WSL Ubuntu instead, installing only what the signing file needs (pytest, boto3, botocore). Either way, CI is not its first run.
4. **The owner's probe (O8, before the push):** `F:/dev/strike-calculator/docs/tmp/agent-bypass-probe-2026-12-30.py`, untracked, in the main checkout. It covers what tests can't, the passphrase prompt in a real terminal:
   - **Run A, PowerShell, Windows's build, no agent:** the hardened sign asks for the passphrase and its signature verifies. This is the only check that Windows's build asks for a passphrase through the dead path.
   - **Run B, Git Bash, Git's build, with a throwaway agent holding a throwaway key:** today's sign doesn't ask (the hole), and the hardened sign asks and verifies.

   With `SSH_AUTH_SOCK` set (Run B), the probe prints PASS only when sign 1 signed, checked out and asked nothing, so a run that never shows the hole fails. If Run A or Run B fails, stop: the design changes before anything ships.

## Files

- `ml/src/research_ledger/signing.py`: `sign`, plus `import os`. The module docstring's process note stays true.
- `ml/tests/test_research_ledger_signing.py`: tests 2 and 3. The module docstring's count ("The file makes 16 such calls") becomes 16, plus 5 where the agent test runs (one key, the agent, `ssh-add` and two signs).
- `ml/src/research_ledger/README.md`, "The lock key": one sentence. `lock` and `init-signer` start ssh-keygen with `SSH_AUTH_SOCK` pointed at a path where no agent listens, so an agent holding the key can't sign in your place: a key with a passphrase always asks for it. The "never add the key to ssh-agent" rule stays, because a person running ssh-keygen by hand still reaches the agent.

`signing.py` and the README are an owner read (CLAUDE.md, "Research ledger"). The test file is exempt, but it goes in the diff the owner sees.

## Push

The push waits for three things: a Strict review that passes, the owner's yes on the owner read (CLAUDE.md, "Owner reads"), and O8. None of the three files is on nightly's watch-path list (`nightly/README.md`), and Vercel skips `ml/`, so no push window applies. Gate:

- `ruff check` and `ruff format --check` in `ml/`;
- the full ml pytest (`--cov-fail-under=70`);
- `npm run review`.

CI's ML Quality Gate is the agent test's first Linux run, unless the WSL fallback in proof item 3 was used.

## Not covered

- **The Windows agent case.** The service is disabled, so nothing tests an agent with Windows's build on this box. It rests on two things: Windows's build honoring a set `SSH_AUTH_SOCK` (checked above), and the fallback to the key file that proof items 1 and 4 show for that build.
- **A program that runs ssh-keygen itself with the real agent.** That is the hook's scope plus the README rule. A copy of the private key file is protected by its passphrase.
- **A lock key with no passphrase.** It signs with no prompt, with or without this change. Nothing in `init-signer` or `lock` checks for it today. Whether to add a refusal is an open owner question, below.

## Open questions

1. **Should `init-signer` and `lock` refuse a key that has no passphrase?** Owner, from the review on 2026-12-30. **Answered 2026-12-30: no check.** The README rule and O4 cover it.
   - Default: no. The README says the key needs a passphrase, and the owner's key got one on 2026-12-30.
   - The option: before signing, refuse when `ssh-keygen -y -P "" -f <key>` exits 0. That call is captured and timed, uses no agent and shows no prompt. Its behavior is from memory of OpenSSH and has not been run here.
   - Its cost: one more ssh-keygen process on every lock, in a test file (`test_research_ledger_lock.py`) that is already at its cap of 40 real processes.

## Task 1: Sign from the key file only

**Files:** `ml/src/research_ledger/signing.py`, `ml/tests/test_research_ledger_signing.py`, `ml/src/research_ledger/README.md`.

- [ ] Write tests 2 and 3 above. From Git Bash, run them and watch both fail with today's code: test 2 on the environment, and test 3's subject signing through the agent.
- [ ] Change `sign` as above.
- [ ] Run the signing test file from Git Bash (Git's build, test 3 runs) and from PowerShell (Windows's build, test 3 skipped). All pass in both.
- [ ] Update the test module docstring's process count and the README sentence.
- [ ] Gate (above), then commit by path: `fix(research-ledger): Sign the lock from the key file, never an ssh-agent`.
- [ ] Controller: Strict review (`code-reviewer`, Sonnet) until it passes. Then the owner-read message (today, after, one example, the risk, the diff), and hold the branch.
- [ ] On the owner's yes and a passing O8: rebase, re-gate, push, then watch CI's ML Quality Gate.
