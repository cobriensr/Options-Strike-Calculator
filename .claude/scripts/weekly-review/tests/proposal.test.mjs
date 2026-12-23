import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeProposal, mergeProposals } from '../lib/proposal.mjs';

const good = {
  id: 'agent:thing',
  signal: 'stalls',
  kind: 'agent',
  action: 'edit',
  target: '.claude/agents/x.md',
  title: 'Do the thing',
  why: 'because',
  evidence: ['3 waits'],
  diff: '+a line',
};

test('a well-formed proposal is normalised: lists default to empty, the signal becomes a list', () => {
  const p = makeProposal(good);
  assert.deepEqual(p.signals, ['stalls']);
  assert.deepEqual(
    [p.refs, p.followUp, p.caveats, p.register],
    [[], [], [], null],
  );
  assert.equal(p.diff, '+a line');
});

test('a malformed proposal throws and names the field, so a half-empty one never reaches the owner', () => {
  const bad = [
    [{ ...good, id: 'Has Space' }, /id of lower-case/],
    [{ ...good, id: '' }, /id of lower-case/],
    [{ ...good, signal: '' }, /signal it came from/],
    [{ ...good, kind: 'poem' }, /kind must be one of/],
    [{ ...good, action: 'delete' }, /action must be one of/],
    [{ ...good, target: ' ' }, /needs target/],
    [{ ...good, title: '' }, /needs title/],
    [{ ...good, why: undefined }, /needs why/],
    [{ ...good, diff: '' }, /needs diff/],
    [{ ...good, evidence: [] }, /at least one line of evidence/],
    [{ ...good, evidence: [''] }, /at least one line of evidence|evidence/],
    [{ ...good, refs: 'x' }, /refs must be a list/],
    [{ ...good, followUp: [3] }, /followUp must be a list/],
    [{ ...good, caveats: 'no' }, /caveats must be a list/],
    [{ ...good, register: '' }, /register must be text/],
  ];
  for (const [input, message] of bad)
    assert.throws(
      () => makeProposal(input),
      message,
      JSON.stringify(input).slice(0, 80),
    );
  assert.throws(() => makeProposal(null), /must be an object/);
});

test('proposals with one id are one change: the first text and diff win, evidence and references are added', () => {
  const a = makeProposal({
    ...good,
    signal: 'stalls',
    evidence: ['8 waits', 'shared'],
    refs: ['r1'],
    followUp: ['f'],
    caveats: ['c1'],
  });
  const b = makeProposal({
    ...good,
    signal: 'repeats',
    title: 'other title',
    diff: '+other',
    evidence: ['347 calls', 'shared'],
    refs: ['r1', 'r2'],
    followUp: ['f', 'g'],
    caveats: ['c2'],
  });
  const other = makeProposal({ ...good, id: 'agent:other', signal: 'flaky' });
  const merged = mergeProposals([a, b, other]);
  assert.equal(merged.length, 2);
  const [one, two] = merged;
  assert.equal(two.id, 'agent:other');
  assert.deepEqual(one.signals, ['stalls', 'repeats']);
  assert.equal(one.title, 'Do the thing');
  assert.equal(one.diff, '+a line');
  assert.deepEqual(one.evidence, ['8 waits', 'shared', '347 calls']);
  assert.deepEqual(one.refs, ['r1', 'r2']);
  assert.deepEqual(one.followUp, ['f', 'g']);
  assert.deepEqual(one.caveats, ['c1', 'c2']);
});
