// One proposal: a concrete change for the owner to approve, edit or reject, with
// the evidence behind it. A proposal is data. Nothing here (or in a signal's
// propose()) applies it: the only output is proposals.md, written by the one writer.

const KINDS = ['hook', 'script', 'memory', 'claude-md', 'agent'];
const ACTIONS = ['create', 'edit'];

const ID = /^[a-z0-9][a-z0-9:_.-]*$/;
const text = (v) => typeof v === 'string' && v.trim() !== '';
const strings = (v) => Array.isArray(v) && v.every(text);

/**
 * Check and normalise a proposal. Throws on a malformed one, so a proposer that
 * builds a half-empty proposal fails loudly (the review records it and exits 3)
 * instead of putting a blank item in front of the owner.
 *
 *   id        stable key, also how two signals' proposals for one change are merged
 *   signal    the registry name of the signal it came from
 *   kind      hook | script | memory | claude-md | agent
 *   action    create | edit
 *   target    the path the change applies to
 *   title     one line, in plain words
 *   why       what is going wrong and what the change does about it, in plain words
 *   evidence  the counts and facts behind it (at least one)
 *   refs      transcript references, optional
 *   diff      the change as unified-diff text, or a stub file as an added-file diff
 *   register  optional: what else must be added for it to take effect (a settings entry)
 *   followUp  optional: other edits that go with it
 *   caveats   optional: what to read before approving (a verdict that is inconclusive, a weak matcher)
 */
export function makeProposal(p) {
  const fail = (what) => {
    throw new Error(`proposal "${p?.id}": ${what}`);
  };
  if (!p || typeof p !== 'object')
    throw new Error('a proposal must be an object');
  if (!text(p.id) || !ID.test(p.id))
    fail('needs an id of lower-case letters, digits and : _ . -');
  if (!text(p.signal)) fail('needs the signal it came from');
  if (!KINDS.includes(p.kind)) fail(`kind must be one of ${KINDS.join(', ')}`);
  if (!ACTIONS.includes(p.action))
    fail(`action must be one of ${ACTIONS.join(', ')}`);
  for (const key of ['target', 'title', 'why', 'diff'])
    if (!text(p[key])) fail(`needs ${key}`);
  if (!strings(p.evidence) || p.evidence.length === 0)
    fail('needs at least one line of evidence');
  for (const key of ['refs', 'followUp', 'caveats'])
    if (p[key] !== undefined && !strings(p[key]))
      fail(`${key} must be a list of text`);
  if (p.register !== undefined && !text(p.register))
    fail('register must be text');
  return {
    id: p.id,
    signals: [p.signal],
    kind: p.kind,
    action: p.action,
    target: p.target,
    title: p.title,
    why: p.why,
    evidence: [...p.evidence],
    refs: [...(p.refs ?? [])],
    diff: p.diff,
    register: p.register ?? null,
    followUp: [...(p.followUp ?? [])],
    caveats: [...(p.caveats ?? [])],
  };
}

const union = (a, b) => [...new Set([...a, ...b])];

/**
 * Proposals with the same id are one change seen by two signals (stalls and repeats
 * both find heredoc commands): keep the first one's text and diff, and add the
 * others' evidence, references, notes and signals.
 */
export function mergeProposals(list) {
  const byId = new Map();
  for (const p of list) {
    const seen = byId.get(p.id);
    if (!seen) {
      byId.set(p.id, p);
      continue;
    }
    byId.set(p.id, {
      ...seen,
      signals: union(seen.signals, p.signals),
      evidence: union(seen.evidence, p.evidence),
      refs: union(seen.refs, p.refs),
      followUp: union(seen.followUp, p.followUp),
      caveats: union(seen.caveats, p.caveats),
    });
  }
  return [...byId.values()];
}
