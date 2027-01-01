// Tests for question-prompt.sh (the quick test in bash) and question-prompt.mjs (finds what a last message asks
// the owner and blocks the turn end), run the way Claude Code runs a hook: the real .sh through bash, a JSON
// payload on stdin. Design: docs/superpowers/specs/2026-12-31-question-prompt-check-design.md.
// Run (Git Bash; from PowerShell `bash` resolves to WSL): node --test .claude/hooks/tests/question-prompt.test.mjs
//
// Every case runs a copy of the two files in a temp folder laid out like .claude/, with a state folder of its
// own, so this repo's log is never read or written. Cases run side by side, at most 4 hooks at a time.
// Every message and id here is made up.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const testsDir = dirname(fileURLToPath(import.meta.url));
const hooksDir = join(testsDir, '..');
const FILES = ['question-prompt.sh', 'question-prompt.mjs'];

// --- temp projects --------------------------------------------------------------------------------------------------

const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** A project of its own: .claude/hooks holds copies of the hook, .claude/state its log. */
function project({ state = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'question-prompt-'));
  scratch.push(root);
  const hooks = join(root, '.claude', 'hooks');
  mkdirSync(hooks, { recursive: true });
  for (const file of FILES)
    copyFileSync(join(hooksDir, file), join(hooks, file));
  const stateDir = join(root, '.claude', 'state');
  if (state) mkdirSync(stateDir);
  return {
    root,
    hooks,
    stateDir,
    hook: join(hooks, 'question-prompt.sh'),
    log: join(stateDir, 'question-prompt.tsv'),
  };
}

const logLines = (lay) =>
  readFileSync(lay.log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'));

// --- running the hook -------------------------------------------------------------------------------------------------

const LIMIT = 4;
let running = 0;
const waiting = [];
/** Runs `start` when one of the LIMIT places is free. */
async function inTurn(start) {
  if (running < LIMIT) running++;
  else await new Promise((resolve) => waiting.push(resolve));
  try {
    return await start();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

function child(command, args, input, env) {
  return inTurn(
    () =>
      new Promise((resolve, reject) => {
        const started = Date.now();
        // CLAUDE_CODE_SESSION_ATTENDED is what the hook reads; the suite itself may run in a headless session.
        const environment = {
          ...process.env,
          CLAUDE_CODE_SESSION_ATTENDED: '1',
          ...env,
        };
        for (const [key, value] of Object.entries(environment))
          if (value === undefined) delete environment[key];
        const proc = spawn(command, args, {
          env: environment,
          timeout: 30_000,
        });
        let stdout = '';
        let stderr = '';
        proc.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
        proc.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
        proc.on('error', reject);
        proc.on('close', (status) =>
          resolve({ status, stdout, stderr, ms: Date.now() - started }),
        );
        proc.stdin.on('error', () => {}); // a hook may exit before it has read everything
        proc.stdin.end(input);
      }),
  );
}

const run = (lay, payload, env = {}) =>
  child(
    'bash',
    [lay.hook],
    typeof payload === 'string' ? payload : JSON.stringify(payload),
    env,
  );

/** A Stop payload with `message` as the last assistant message. */
const stop = (message, extra = {}) => ({
  session_id: 'session-a',
  transcript_path: 'C:\\x\\session-a.jsonl',
  cwd: 'C:\\x',
  prompt_id: 'turn-1',
  permission_mode: 'auto',
  hook_event_name: 'Stop',
  stop_hook_active: false,
  last_assistant_message: message,
  background_tasks: [],
  session_crons: [],
  ...extra,
});

/** The turn ends: exit 0, no decision, nothing on stderr. */
function passed(r, what) {
  assert.equal(r.status, 0, `${what}: always exits 0`);
  assert.equal(r.stdout, '', `${what}: not blocked`);
  assert.equal(r.stderr, '', `${what}: nothing on stderr`);
}

/** The reason of a block. */
function blocked(r, what) {
  assert.equal(
    r.status,
    0,
    `${what}: a block is exit 0, with the decision on stdout`,
  );
  assert.equal(r.stderr, '', what);
  assert.notEqual(r.stdout, '', `${what}: blocked`);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out), ['decision', 'reason'], what);
  assert.equal(out.decision, 'block', what);
  return out.reason;
}

const REASON_START = 'Your message asks the owner for something in text: ';
/** The sentences the reason quotes. */
function quoted(reason) {
  assert.ok(reason.startsWith(REASON_START), reason);
  const end = reason.indexOf('. They miss questions in text.');
  assert.notEqual(end, -1, reason);
  return JSON.parse(`[${reason.slice(REASON_START.length, end)}]`);
}

const AFTER_QUOTES =
  ". They miss questions in text. Ask each one with AskUserQuestion now, in plain words that make sense on their own, with your recommendation first. If there is work you can finish in this turn without the answer, do that first. A running agent or build is no reason to leave a question in text. If a sentence isn't a question for the owner, or they have already answered it or put it off in a prompt, don't ask it again: leave it as it is and end your turn.";
/** The whole reason for a block that quotes `sentences`. */
const reasonFor = (...sentences) =>
  `${REASON_START}${sentences.map((s) => `"${s}"`).join(', ')}${AFTER_QUOTES}`;

/** A fresh project, one stop with `message`. */
const once = async (message, extra, env) => {
  const lay = project();
  return { lay, r: await run(lay, stop(message, extra), env) };
};

const ASK = 'Should I push it tonight?';

// --- what counts as a question ------------------------------------------------------------------------------------------

describe('a question blocks the turn end', { concurrency: true }, () => {
  for (const [where, message, sentence] of [
    ['at the end', `The tests pass. ${ASK}`, ASK],
    ['in the middle', `I built it. ${ASK} The tests pass.`, ASK],
    ['in a list', `Done:\n\n- the hook\n- ${ASK}\n- the tests`, `- ${ASK}`],
    ['in bold', `All green.\n\n**${ASK}**`, `**${ASK}**`],
    ['after a bold sentence', `**All green.** ${ASK}`, ASK],
  ]) {
    test(where, async () => {
      const { r } = await once(message);
      assert.deepEqual(quoted(blocked(r, where)), [sentence]);
    });
  }

  test('the reason is the spec text, and the block is logged in a file it creates', async () => {
    const lay = project();
    assert.equal(existsSync(lay.log), false, 'no log before the first block');
    const before = Math.floor(Date.now() / 1000);
    const reason = blocked(await run(lay, stop(`Built. ${ASK}`)), 'first');
    assert.equal(reason, reasonFor(ASK));
    const lines = logLines(lay);
    assert.equal(lines.length, 1);
    const [time, session, turn, hashes] = lines[0];
    assert.ok(
      Number(time) >= before && Number(time) <= Date.now() / 1000,
      time,
    );
    assert.deepEqual([session, turn], ['session-a', 'turn-1']);
    assert.match(hashes, /^[0-9a-f]{16}$/);
    // The line break goes before a line, not after it.
    assert.equal(readFileSync(lay.log, 'utf8'), `\n${lines[0].join('\t')}`);
  });

  test('two questions are both in the reason, as they were written', async () => {
    const first = 'Should I delete `old.sql`?';
    // Code inside a quoted phrase, and a link: all of it comes back.
    const second =
      'Is "the `live` row" at https://example.com/row/2 the one to keep?';
    const { r } = await once(`${first} ${second}`);
    assert.equal(blocked(r, 'two'), reasonFor(first, second));
  });

  for (const [name, sentence, expected = sentence] of [
    ['a code fence inside it', 'Should I run ```\nnpm run review\n``` again?'],
    ['what looks like a mark of the hook', 'Should I keep ⟦0⟧ in `a.md`?'],
    // A NUL is what the marks are made of, so one in the message is dropped.
    ['NULs of its own', 'Should I keep `\u00000\u0000`?', 'Should I keep `0`?'],
  ]) {
    test(`a question with ${name} is quoted`, async () => {
      const { r } = await once(sentence);
      assert.equal(blocked(r, name), reasonFor(expected));
    });
  }

  test('the reason quotes 5 sentences, each once, and the sixth is new at the next stop', async () => {
    const six = [1, 2, 3, 4, 5, 6].map((n) => `Is number ${n} right?`);
    const lay = project();
    const message = [six[0], ...six].join('\n');
    const first = await run(lay, stop(message));
    assert.deepEqual(quoted(blocked(first, 'six')), six.slice(0, 5));
    assert.equal(logLines(lay)[0][3].split(',').length, 5);

    const second = await run(lay, stop(message));
    assert.deepEqual(quoted(blocked(second, 'the sixth')), [six[5]]);

    passed(await run(lay, stop(message)), 'after 2 blocks');
  });
});

describe('the ways a question can end', { concurrency: true }, () => {
  for (const [message, sentence = message] of [
    ['Should the floor be 50%?'],
    ['Should I keep the [draft]?'],
    ['Should I merge https://example.com/pull/1?'],
    ['Is it the café?'],
    ['Push it now?!'],
    ['Ship it today!?'],
    ['Is it done??'],
    ['Lint, types, etc.?'],
    ['Keep the old file (or not?)'],
    [`${ASK}\r\nThe tests pass.`, ASK],
  ]) {
    test(`blocked: ${JSON.stringify(message)}`, async () => {
      const { r } = await once(message);
      assert.deepEqual(quoted(blocked(r, message)), [sentence]);
    });
  }
});

describe(
  'a "?" in text that is not said to the owner',
  { concurrency: true },
  () => {
    for (const [where, message] of [
      ['a code block', `Run this:\n\`\`\`\n${ASK}\n\`\`\`\nThat is all.`],
      ['inline code', `The check matches \`${ASK} Yes.\` and no more.`],
      ['a quoted line', `The spec says:\n\n> ${ASK}\n\nIt is built.`],
      [
        'a quoted phrase',
        `The label reads "${ASK} Yes or no." and that is fine.`,
      ],
      [
        'a phrase in curly quotes',
        `The label reads “${ASK} Yes or no.” and that is fine.`,
      ],
      ['a table row', `| Text | Kept |\n| --- | --- |\n| ${ASK} | yes |`],
      ['a heading', '## Why did it fail?\n\nIt was a path bug.'],
      ['a URL', 'Read https://example.com/search?q=hooks. It has the details.'],
      ['a lone "(?)"', 'The last row is from the old run (?) and I kept it.'],
    ]) {
      test(where, async () => {
        const { r } = await once(message);
        passed(r, where);
      });
    }
  },
);

describe(
  'a sentence that says something waits for the owner',
  { concurrency: true },
  () => {
    for (const [message, sentence = message] of [
      ['The build is done, still waiting for your yes or no.'],
      ['**Waiting on you, no rush**'],
      ['The push waits for your go.'],
      ['Migration 12 is still on hold for your go.'],
      ['I built it, and it needs your yes first.'],
      // Only one clause of each of these is excluded.
      [
        'Nothing is waiting on you for the build, but the migration needs your approval.',
      ],
      ["The tests don't need a rerun, and the push needs your yes."],
      [
        'The migration is still waiting for you, and nothing about it has changed.',
      ],
      ['I left it, because that needs your approval and it is late.'],
      // The quick test in bash reads the same words in any case.
      ['THE PUSH NEEDS YOUR GO.'],
      ['The push WAITS FOR YOUR go.'],
      // "if", "when" and the like excuse a clause only at its start.
      ['The push needs your go when the tests pass.'],
      // A word in a link excuses nothing.
      ['The page at https://example.com/nothing-left needs your approval.'],
    ]) {
      test(`blocked: ${message}`, async () => {
        const { r } = await once(message);
        assert.deepEqual(quoted(blocked(r, message)), [sentence]);
      });
    }

    for (const message of [
      'Nothing is waiting on you.',
      'No prompt is waiting for you.',
      "It doesn't need your yes.",
      'I will bring you anything that needs your decision.',
      'I will write then, unless something needs your decision.',
      'No findings need your decision so far.',
      'If it needs your decision, I will ask.',
      'Once it needs your approval, I will open a prompt.',
      'When it needs your approval, I will open a prompt.',
      '- Until it needs your go, I keep building.',
    ]) {
      test(`not blocked: ${message}`, async () => {
        const { r } = await once(message);
        passed(r, message);
      });
    }
  },
);

describe('what does not count', { concurrency: true }, () => {
  test('a message with the approval banner', async () => {
    const { r } = await once(
      `⚠ APPROVAL NEEDED: the push is waiting on you. ${ASK}`,
    );
    passed(r, 'banner');
  });

  // The whole message goes: a block here would use up the one turn the review gate lets end for it.
  const WAIVE = '`waive review specs/a.md`';
  for (const [name, message] of [
    [
      'after the question it answers',
      `Should we skip the review? It is a one-line change. If so, type ${WAIVE}.`,
    ],
    [
      'beside another question',
      `To skip the review, type ${WAIVE}. Separately, should I push it tonight?`,
    ],
    [
      'in capitals, for a plan by its full path',
      'Should I start? Waive review docs/superpowers/plans/b.md first if you like.',
    ],
    [
      'with the words and the path in two code spans',
      'To skip the review, type `waive review` and then `specs/a.md`. Should I start?',
    ],
    [
      'with a path in backslashes ahead of the words',
      'Should I start on Docs\\Specs\\a.md? Or type `waive review` for it.',
    ],
    [
      'with a path in doubled backslashes',
      'Should I start? Type waive review specs\\\\a.md to skip it.',
    ],
  ]) {
    test(`a request for a review waiver, ${name}`, async () => {
      const { r } = await once(message);
      passed(r, name);
    });
  }

  const PUSH = 'Should I push the approved changes now?';
  for (const [name, before] of [
    ['the words without a path', "You don't need to waive review."],
    ['the words beside a bare folder', 'Nobody has to waive review in specs/.'],
    ['a path without the words', 'I updated docs/superpowers/specs/a.md.'],
  ]) {
    test(`${name}: no request for a waiver`, async () => {
      const { r } = await once(`${before} ${PUSH}`);
      assert.deepEqual(quoted(blocked(r, name)), [PUSH]);
    });
  }
});

// --- scheduled wakes ----------------------------------------------------------------------------------------------------

describe('scheduled wakes', { concurrency: true }, () => {
  const wake = (schedule, recurring) => ({
    id: `job-${schedule}`,
    schedule,
    recurring,
    prompt: 'check the run',
  });
  const plain = reasonFor(ASK);
  const note = (schedules) =>
    ` You have a wake scheduled (${schedules}), and an open prompt would hold it up. If it is due before the owner is likely to answer, leave the question in text for now, and open the prompt right after the wake has run.`;

  for (const [name, crons, expected] of [
    ['a one-time wake', [wake('7 5 1 1 *', false)], plain + note('7 5 1 1 *')],
    [
      'two one-time wakes among a recurring one',
      [
        wake('7 5 1 1 *', false),
        wake('*/5 * * * *', true),
        wake('30 14 2 1 *', false),
      ],
      plain + note('7 5 1 1 *, 30 14 2 1 *'),
    ],
    ['a recurring wake alone', [wake('*/5 * * * *', true)], plain],
    ['no wake', [], plain],
    ['a wake list that is not a list', 'none', plain],
  ]) {
    test(name, async () => {
      const { r } = await once(ASK, { session_crons: crons });
      assert.equal(blocked(r, name), expected);
    });
  }
});

// --- once per turn -----------------------------------------------------------------------------------------------------

describe('a sentence is sent back once per turn', { concurrency: true }, () => {
  const TAG = 'Should I also tag it?';
  const DOCS = 'And should the docs follow?';

  test('the same sentence an hour later is let go; a new one is blocked alone; after 2 blocks the turn ends', async () => {
    const lay = project();
    blocked(await run(lay, stop(ASK)), 'the first block');
    // An hour goes by: the hook has no time window, so the sentence stays sent back.
    const [time, ...rest] = logLines(lay)[0];
    writeFileSync(lay.log, `${[Number(time) - 3600, ...rest].join('\t')}\n`);
    passed(await run(lay, stop(ASK)), 'the same sentence again');
    assert.equal(logLines(lay).length, 1, 'letting go writes nothing');

    const second = await run(lay, stop(`${ASK} ${TAG}`));
    assert.deepEqual(quoted(blocked(second, 'a new sentence')), [TAG]);
    assert.equal(logLines(lay).length, 2);

    passed(await run(lay, stop(DOCS)), 'a third stop, with yet another');
    assert.equal(logLines(lay).length, 2);
  });

  for (const [name, extra] of [
    ['a new turn', { prompt_id: 'turn-2' }],
    ['another session', { session_id: 'session-b' }],
  ]) {
    test(`the same sentence in ${name} is blocked again`, async () => {
      const lay = project();
      blocked(await run(lay, stop(ASK)), 'first');
      assert.deepEqual(
        quoted(blocked(await run(lay, stop(ASK, extra)), name)),
        [ASK],
      );
    });
  }

  test('two questions that differ only in their code are two sentences', async () => {
    const lay = project();
    for (const file of ['old', 'live']) {
      const sentence = `Should I delete \`${file}.sql\`?`;
      const r = await run(lay, stop(sentence));
      assert.deepEqual(quoted(blocked(r, file)), [sentence]);
    }
  });

  test('stop_hook_active from another Stop hook does not exempt the turn', async () => {
    const { r } = await once(ASK, { stop_hook_active: true });
    blocked(r, 'stop_hook_active');
  });

  test('a log edited by hand, with CRLF and odd lines, is still read', async () => {
    const lay = project();
    blocked(await run(lay, stop(ASK)), 'first');
    const line = logLines(lay)[0].join('\t');
    writeFileSync(lay.log, `\r\nnot a line\r\n${line}\r\n`);
    passed(await run(lay, stop(ASK)), 'sent back already');
  });

  test('a last line that was cut off does not swallow the next block', async () => {
    const lay = project();
    writeFileSync(lay.log, '\n1800000000\tsession-z\ttu');
    blocked(await run(lay, stop(ASK)), 'first');
    passed(await run(lay, stop(ASK)), 'sent back already');
  });
});

// --- it fails open ------------------------------------------------------------------------------------------------------

describe('it fails open', { concurrency: true }, () => {
  /** Not blocked and exit 0, with the reason on stderr. */
  const notChecked = (r, what) => {
    assert.equal(r.status, 0, what);
    assert.equal(r.stdout, '', `${what}: not blocked`);
    assert.match(r.stderr, /^question-prompt: not checked: /, what);
  };

  /** A preload under which one node:fs call fails on the log, as it would on a locked file. */
  const failing = (lay, call) => {
    const stub = join(lay.root, 'fail.mjs');
    writeFileSync(
      stub,
      `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const real = fs.${call};
fs.${call} = (path, ...rest) => {
  if (String(path).endsWith('question-prompt.tsv'))
    throw Object.assign(new Error('EACCES: stubbed'), { code: 'EACCES' });
  return real(path, ...rest);
};
syncBuiltinESMExports();
`,
    );
    return { NODE_OPTIONS: `--import ${pathToFileURL(stub).href}` };
  };

  test('no state folder: not blocked, said on stderr, and no folder is made', async () => {
    const lay = project({ state: false });
    notChecked(await run(lay, stop(ASK)), 'no state folder');
    assert.equal(existsSync(lay.stateDir), false);
  });

  for (const call of ['readFileSync', 'appendFileSync']) {
    test(`a log on which ${call} fails`, async () => {
      const lay = project();
      writeFileSync(lay.log, '');
      const r = await run(lay, stop(ASK), failing(lay, call));
      notChecked(r, call);
      assert.match(r.stderr, /EACCES: stubbed/);
    });
  }

  test('a payload that is not JSON', async () => {
    const lay = project();
    notChecked(
      await run(lay, `{"last_assistant_message": "${ASK}`),
      'not JSON',
    );
  });

  // Nothing is wrong in these, so nothing is said either.
  for (const [name, payload] of [
    ['a payload that is not an object', [ASK]],
    ['no message', { ...stop(undefined), cwd: 'C:\\why?' }],
    ['a message that is not a string', stop([ASK])],
    ['no prompt_id', stop(ASK, { prompt_id: undefined })],
    ['an empty prompt_id', stop(ASK, { prompt_id: '' })],
    ['no session_id', stop(ASK, { session_id: undefined })],
  ]) {
    test(`${name}: not blocked`, async () => {
      const lay = project();
      passed(await run(lay, payload), name);
      assert.equal(existsSync(lay.log), false, `${name}: nothing logged`);
    });
  }

  test('the wrapper exits 0 whatever node does', async () => {
    const lay = project();
    writeFileSync(
      join(lay.hooks, 'question-prompt.mjs'),
      'this is not javascript (\n',
    );
    const r = await run(lay, stop(ASK));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });
});

describe('a headless run', { concurrency: true }, () => {
  test('is not blocked: nobody is there to answer', async () => {
    const { lay, r } = await once(
      ASK,
      {},
      {
        CLAUDE_CODE_SESSION_ATTENDED: '0',
      },
    );
    passed(r, 'headless');
    assert.equal(existsSync(lay.log), false);
  });

  test('without the variable the session counts as attended', async () => {
    const { r } = await once(
      ASK,
      {},
      {
        CLAUDE_CODE_SESSION_ATTENDED: undefined,
      },
    );
    blocked(r, 'unset');
  });
});

// --- size ---------------------------------------------------------------------------------------------------------------

describe('a message of 300 KB', () => {
  const filler = 'The run is done and the numbers agree with the last one. ';
  const big = filler.repeat(Math.ceil(300_000 / filler.length));

  test('with a question at the end: blocked within 5 seconds', async () => {
    const { r } = await once(`${big}${ASK}`);
    assert.deepEqual(quoted(blocked(r, 'big')), [ASK]);
    assert.ok(r.ms < 5000, `${r.ms} ms`);
  });

  test('with no question: let go within 5 seconds', async () => {
    // The "?" in the code block takes it past the quick test, to Node.
    const { r } = await once(`${big}\n\`\`\`\nok?\n\`\`\``);
    passed(r, 'big');
    assert.ok(r.ms < 5000, `${r.ms} ms`);
  });

  // A search that starts over at each line would take minutes on this one.
  test('of blank lines, with a question at the end: blocked within 5 seconds', async () => {
    const { r } = await once(`${'\n'.repeat(300_000)}${ASK}`);
    assert.deepEqual(quoted(blocked(r, 'blank lines')), [ASK]);
    assert.ok(r.ms < 5000, `${r.ms} ms`);
  });

  // The same, for a search that looks back over a run of closing marks. A letter outside Latin-1 makes Node
  // hold the message in the form where that search is slow.
  test('of "*", with a letter outside Latin-1: blocked within 5 seconds', async () => {
    const sentence = 'Should I rename it to Łódź?';
    const { r } = await once(`${'*'.repeat(300_000)}\n${sentence}`);
    assert.deepEqual(quoted(blocked(r, 'stars')), [sentence]);
    assert.ok(r.ms < 5000, `${r.ms} ms`);
  });
});

// --- the quick test in bash, the export and the wiring --------------------------------------------------------------

describe('the quick test in bash', { concurrency: true }, () => {
  /** Runs the wrapper over a stand-in .mjs that records its stdin, and gives back what it got, or null. */
  const handedOn = async (input) => {
    const lay = project();
    const seen = join(lay.root, 'seen.txt');
    writeFileSync(
      join(lay.hooks, 'question-prompt.mjs'),
      `import { readFileSync, writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(seen)}, readFileSync(0, 'utf8'));\n`,
    );
    passed(await run(lay, input), input);
    return existsSync(seen) ? readFileSync(seen, 'utf8') : null;
  };
  const around = (text) =>
    JSON.stringify({
      hook_event_name: 'Stop',
      last_assistant_message: `First line.\n${text} and a "last" one.`,
      session_crons: [],
    });

  test('Node is not started for a payload with none of the five', async () => {
    for (const input of [
      around('All done'),
      around('It needs you'),
      around('We are on hold'),
      around('The need is yours'),
      '',
    ]) {
      assert.equal(await handedOn(input), null, input);
    }
  });

  for (const word of [
    'really?',
    'WAIT',
    'On Hold For',
    'Need Your',
    'NEEDS YOUR',
  ]) {
    test(`Node gets the payload unchanged for one that holds ${word}`, async () => {
      const input = around(word);
      assert.equal(await handedOn(input), input);
    });
  }
});

test('importing the .mjs gives findAsks and runs no hook', async () => {
  const lay = project();
  const url = pathToFileURL(join(lay.hooks, 'question-prompt.mjs')).href;
  const r = await child(
    process.execPath,
    [
      '-e',
      `import(${JSON.stringify(url)}).then((m) => console.log(JSON.stringify(m.findAsks(${JSON.stringify(`Done. ${ASK}`)}))))`,
    ],
    JSON.stringify(stop(ASK)), // what a hook that ran on import would read
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${JSON.stringify([ASK])}\n`);
  assert.equal(existsSync(lay.log), false);
});

test('settings.json runs the hook at the end of a turn, once, with timeout 30', () => {
  const settings = JSON.parse(
    readFileSync(join(hooksDir, '..', 'settings.json'), 'utf8'),
  );
  const named = Object.entries(settings.hooks).flatMap(([event, groups]) =>
    groups.flatMap((group) =>
      group.hooks
        .filter((h) => h.command.includes('question-prompt'))
        .map((entry) => ({ event, matcher: group.matcher, entry })),
    ),
  );
  assert.deepEqual(named, [
    {
      event: 'Stop',
      matcher: undefined,
      entry: {
        type: 'command',
        command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/question-prompt.sh',
        timeout: 30,
      },
    },
  ]);
});
