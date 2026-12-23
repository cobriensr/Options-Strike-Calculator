import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signal } from '../signals/skill-use.mjs';

// The /weekly-review skill is prose, so what can be checked is its shape and that it points at things that exist.
// The skill itself is not published (the repo tracks no skills except periscope), so a public clone and every
// worktree have no SKILL.md to read: the tests skip, and say why, instead of throwing.

const here = dirname(fileURLToPath(import.meta.url));
const tool = join(here, '..');
const skillFile = join(tool, '..', '..', 'skills', 'weekly-review', 'SKILL.md');
const skip = existsSync(skillFile)
  ? false
  : 'skipped: .claude/skills/weekly-review/SKILL.md is not in this checkout (the skill is not published; run these tests from a checkout that has it)';
const text = skip ? '' : readFileSync(skillFile, 'utf8');
const [, front, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? [];
const skillTest = (name, fn) => test(name, { skip }, fn);

skillTest(
  'the skill has a name that matches its folder and a short description that says when to use it',
  () => {
    assert.ok(front, 'frontmatter present');
    assert.match(front, /^name: weekly-review$/m);
    const description = /^description: "(.*)"$/m.exec(front)?.[1];
    assert.ok(description, 'a one-line quoted description');
    assert.match(description, /^Use when /);
    // The skill listing has a budget: every listed description costs room that every session pays.
    assert.ok(description.length <= 160, `${description.length} characters`);
    assert.doesNotMatch(
      description,
      /walks|dispatch|then |first/i,
      'the description says when, not how',
    );
  },
);

skillTest('the command it gives exists and takes the flags it names', () => {
  assert.match(body, /node \.claude\/scripts\/weekly-review\/run\.mjs/);
  assert.ok(existsSync(join(tool, 'run.mjs')));
  const run = readFileSync(join(tool, 'run.mjs'), 'utf8');
  for (const flag of ['--no-ci', '--no-backup', '--since', '--until']) {
    assert.ok(body.includes(flag), `the skill names ${flag}`);
    assert.ok(
      run.includes(`'${flag.slice(2)}'`) || run.includes(`${flag.slice(2)}: {`),
      `run.mjs reads ${flag}`,
    );
  }
  assert.match(body, /report\.md`, `signals\.json` and `proposals\.md`/);
  assert.ok(existsSync(join(tool, 'README.md')));
});

// Each sentence below is one the owner asked for, or one that keeps the next agent from guessing. A test that
// only checked the headings would let any of them be deleted unseen.
skillTest(
  'it tells the session what the owner asked for: one decision per message, in plain words, restated in full',
  () => {
    assert.match(
      body,
      /One proposal per message, in the file's order, in plain words\./,
    );
    assert.match(body, /approve, edit, or reject/);
    assert.match(body, /The owner decides each one before the next is shown\./);
    assert.match(
      body,
      /Restate the question in full every time\. Do not batch them, and do not call a proposal by its number alone\./,
    );
    assert.match(
      body,
      /market-hours time and wall-clock time, not summed agent time/,
    );
    assert.match(body, /a proposal is never invented to fill it/);
  },
);

skillTest(
  'it tells the owner the Skill use count even in a week with no proposals, and that the list is theirs to read, with nothing proposed from it',
  () => {
    assert.match(
      body,
      /Whether or not there are proposals, tell the owner in one line how many project skills were not loaded in the 4 weeks, name them, and say on how many days there were sessions and which day was the first/,
    );
    assert.match(
      body,
      /if that check failed or the section says there is no skill list, say that instead/,
    );
    assert.match(
      body,
      /Say the full list is in that section, for them to read, and that nothing is proposed from it: removing or merging a skill is a separate step\./,
    );
    // It has to come before "no proposals: stop", or a quiet week would skip it.
    assert.ok(
      body.indexOf('Whether or not there are proposals') >
        body.indexOf('## 2.'),
      'it is in step 2',
    );
    assert.ok(
      body.indexOf('Whether or not there are proposals') <
        body.indexOf('If there are no proposals, say that plainly and stop.'),
      'it comes before the stop',
    );
    // The section it points at exists under that name. What the section prints is pinned in skill-use.test.mjs.
    assert.equal(signal.title, 'Skill use');
  },
);

skillTest(
  'it tells the owner the backup result in one line, even in a week with no proposals, from a section the report really has',
  () => {
    assert.match(
      body,
      /Also, whether or not there are proposals, tell the owner the backup result in one line, from the Backups section of `report\.md`: every `strike_exposures` day backed up, one day pending \(name it\), or failed \(name the days, or why the check could not run\)\. If the section says the check was skipped \(`--no-backup`\) or not run \(a weekday between 13:00 and 23:00 UTC is kept clear of production reads\), say it was not checked, and for not run, that a re-run after 23:00 UTC or on a weekend will check it\./,
    );
    assert.ok(
      body.indexOf('tell the owner the backup result') > body.indexOf('## 2.'),
      'it is in step 2',
    );
    assert.ok(
      body.indexOf('tell the owner the backup result') <
        body.indexOf('If there are no proposals, say that plainly and stop.'),
      'it comes before the stop',
    );
    assert.match(
      readFileSync(join(tool, 'lib', 'report.mjs'), 'utf8'),
      /`## Backups\\n\\n\$\{renderBackups\(/,
      'the section it points at exists under that name',
    );
  },
);

skillTest(
  'it does not start itself from the reminder: the description says when to use it, and the reminder only offers',
  () => {
    const description = /^description: "(.*)"$/m.exec(front)?.[1];
    assert.equal(
      description,
      'Use when the owner asks for the weekly review or types /weekly-review. A session-start reminder only offers it; do not start it from the reminder alone.',
    );
    assert.doesNotMatch(
      description,
      /reminder says|over 7 days old/,
      'the reminder is not a trigger',
    );
    // The reminder line says the same thing from its side, so the two cannot disagree.
    const reminder = readFileSync(join(tool, 'reminder.mjs'), 'utf8');
    assert.match(reminder, /offer \/weekly-review; do not start it unasked/);
  },
);

skillTest(
  'it reads the last decisions before walking, and does not walk a rejected proposal again unasked',
  () => {
    assert.match(
      body,
      /Then look for the newest earlier `decisions\.md` in the older dated folders of `docs\/tmp\/weekly-review\/`\./,
    );
    assert.match(
      body,
      /Say in one line which proposals were rejected there, each with today's figure from this `proposals\.md`, or that it did not come back\./,
    );
    assert.match(
      body,
      /Do not walk those proposals again unless the owner asks\./,
    );
    assert.match(
      body,
      /An approved one that is already in place is handled by the tool \(it comes back as a note, not a proposal\), not by you\./,
    );
  },
);

skillTest(
  'it says how to run the tool: from the main checkout, with an 8-minute timeout, and what to do when it fails',
  () => {
    assert.match(
      body,
      /From the main checkout \(run from a worktree, the report would land in that worktree and go when it is pruned\):/,
    );
    assert.match(body, /so give it an 8-minute timeout/);
    assert.doesNotMatch(
      body,
      /5-minute/,
      'the worst case (60 s of CI, 180 s of backup, the review, and the harness overhead) is about 5 minutes',
    );
    assert.match(
      body,
      /If it exits non-zero, say so first and name the checks it lists\./,
    );
    assert.match(
      body,
      /Exit 3 means the run finished but this is not a quiet week: one of the checks failed, or no session in the window was read \(nothing ran, or the transcripts could not be read, or their format changed\)\. All three files are still written\./,
    );
    assert.match(
      body,
      /When no session was read, the first line of `proposals\.md` and `report\.md` says so: tell the owner that plainly, and never call it a quiet week\./,
    );
    assert.match(
      body,
      /Exit 1 or 2 means it did not finish: read its message and tell the owner, then stop; do not read an older `proposals\.md`\./,
    );
    assert.doesNotMatch(
      body,
      /proposer/,
      'plain words: the owner is told "one of the checks failed", not about proposers',
    );
  },
);

skillTest(
  'it keeps the walk-through from changing anything but decisions.md, and gives the apply session something to start from',
  () => {
    assert.match(
      body,
      /save the list as `decisions\.md` beside `proposals\.md`\./,
    );
    assert.match(
      body,
      /Begin it with the `Generated` time printed at the top of that `proposals\.md`, and name each proposal by its title, not its number, so a run repeated the same day cannot be mismatched with it\./,
    );
    assert.match(
      body,
      /Then the list: approved \(in the order to apply them\), edited \(with the edit\), rejected\./,
    );
    // A rejected proposal is skipped, not walked, so it is in no new list unless it is carried over: without this sentence the
    // owner is asked about it again every second week.
    assert.match(
      body,
      /Carry over any rejected entry from the earlier `decisions\.md` that came back this week and was not reopened\./,
    );
    // The time it tells the session to copy is really printed at the top of the file, and a title is printed on each heading.
    const rendered = readFileSync(join(tool, 'lib', 'proposals.mjs'), 'utf8');
    assert.match(
      rendered,
      /`Generated \$\{ctStamp\(review\.generatedAt\)\} from the signals/,
    );
    assert.match(rendered, /`## P\$\{index \+ 1\}\. \$\{p\.title\}`/);
    assert.match(
      body,
      /Write the list only, with no quotes from the session\. This is the one file the walk-through writes\. An apply session starts from it\./,
    );
    assert.match(
      body,
      /Applying is a separate step, in a normal session through the usual review loop/,
    );
    assert.match(
      body,
      /Do not edit memory, `CLAUDE\.md`, hooks, settings, agents or skills while walking through\./,
    );
    assert.match(
      body,
      /heredoc commands waited 12 hours in all this week, 3\.8 of them inside market hours/,
      'the worked example leads with wall-clock and market-hours time',
    );
    assert.doesNotMatch(
      body,
      /5 of them inside market hours/,
      'the old example, built on summed agent time, is gone',
    );
  },
);
