/**
 * critic-comment-cards — card collection (anchored / rationale / doc-level
 * kinds), removal transforms (resolve + reject both remove tags, never
 * content, in ONE meta-tagged local transaction), the in-place text-edit
 * transform, and the doc-click navigation resolver. Headless — pure
 * EditorState over the shared markdown schema, no view, no DOM (mirrors
 * critic-review.test.ts).
 */

import { describe, expect, test } from 'bun:test';
import { MarkdownManager, sharedExtensions } from '@inkeep/open-knowledge-core';
import { getSchema } from '@tiptap/core';
import { EditorState } from '@tiptap/pm/state';
import {
  buildCommentEditTr,
  buildCommentRemovalTr,
  collectCriticCommentCards,
  findCommentPosForNavigation,
} from './critic-comment-cards';
import { criticReviewKey, criticReviewPlugin } from './critic-review';
import { collectCriticRuns } from './critic-runs';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

function stateFrom(source: string): EditorState {
  return EditorState.create({
    doc: schema.nodeFromJSON(md.parse(source)),
    plugins: [criticReviewPlugin()],
  });
}

function serialize(state: EditorState): string {
  return md.serialize(state.doc.toJSON()).replace(/\n$/, '');
}

/** Apply through applyTransaction — the path that consults the plugin's
 *  filterTransaction, proving the meta lets removals through. */
function apply(state: EditorState, source: () => ReturnType<typeof buildCommentRemovalTr>) {
  const tr = source();
  if (!tr) throw new Error('expected a removal transaction');
  const result = state.applyTransaction(tr);
  expect(result.transactions.length).toBeGreaterThan(0);
  return result.state;
}

describe('collectCriticCommentCards — kinds and context', () => {
  test('highlight+comment pair → one anchored card with the highlight text', () => {
    const cards = collectCriticCommentCards(stateFrom('intro {==anchor==}{>>note<<} outro').doc);
    expect(cards).toHaveLength(1);
    const card = cards[0];
    expect(card?.text).toBe('note');
    expect(card?.contextKind).toBe('highlight');
    expect(card?.contextText).toBe('anchor');
  });

  test('a comment trailing a SUGGESTION run is NOT a comment card (folds into the suggestion card)', () => {
    // Rationale comments on add/del runs render inside the suggestion card
    // (critic-suggestion-cards.ts), so they are excluded here.
    const cards = collectCriticCommentCards(stateFrom('a {~~old~>new~~}{>>why<<} b').doc);
    expect(cards).toHaveLength(0);
  });

  test('standalone comment → doc-level card with empty context', () => {
    const cards = collectCriticCommentCards(stateFrom('{>>todo: revise<<} paragraph').doc);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.contextKind).toBe('document');
    expect(cards[0]?.contextText).toBe('');
  });

  test('cards come back in document order, one per atom (reply chains included)', () => {
    const doc = stateFrom('{>>first<<} mid {==hl==}{>>a<<}{>>b<<} end').doc;
    const cards = collectCriticCommentCards(doc);
    expect(cards.map((card) => card.text)).toEqual(['first', 'a', 'b']);
    // Both chain cards anchor to the same highlight run.
    expect(cards[1]?.contextKind).toBe('highlight');
    expect(cards[2]?.contextKind).toBe('highlight');
    expect(cards[2]?.contextText).toBe('hl');
    expect(cards[1]?.runFrom).toBe(cards[2]?.runFrom as number);
    // Positions are distinct and keys stable-enough (pos + text).
    expect(cards[1]?.pos).not.toBe(cards[2]?.pos as number);
    expect(cards[1]?.key).not.toBe(cards[2]?.key as string);
  });

  test('a bare highlight or plain suggestion yields no card', () => {
    expect(collectCriticCommentCards(stateFrom('a {==hl==} b').doc)).toHaveLength(0);
    expect(collectCriticCommentCards(stateFrom('a {++new++} b').doc)).toHaveLength(0);
  });
});

describe('buildCommentRemovalTr — resolve / reject', () => {
  test('resolve on an anchored comment deletes the atom AND unwraps the highlight', () => {
    const state = stateFrom('intro {==anchor==}{>>note<<} outro');
    const card = collectCriticCommentCards(state.doc)[0];
    if (!card) throw new Error('no card');
    const next = apply(state, () => buildCommentRemovalTr(state, card.pos, 'resolve-comment'));
    expect(serialize(next)).toBe('intro anchor outro');
  });

  test('reject has the same tag-removal semantics but distinct meta', () => {
    const state = stateFrom('intro {==anchor==}{>>note<<} outro');
    const card = collectCriticCommentCards(state.doc)[0];
    if (!card) throw new Error('no card');
    const tr = buildCommentRemovalTr(state, card.pos, 'reject-comment');
    expect(tr).not.toBeNull();
    expect(tr?.getMeta(criticReviewKey)).toEqual({ action: 'reject-comment' });
    const next = apply(state, () => tr);
    expect(serialize(next)).toBe('intro anchor outro');
  });

  test('removes ONLY the atom, never adjacent criticDel content (atom sourced from the run)', () => {
    // Suggestion rationales no longer surface as comment cards, but the pure
    // removal transform must still keep adjacent del halves intact.
    const state = stateFrom('a {--red--}{>>why<<} b');
    const run = collectCriticRuns(state.doc).find((r) =>
      r.segments.some((s) => s.kind === 'comment'),
    );
    const atom = run?.segments.find((s) => s.kind === 'comment');
    if (!atom) throw new Error('no comment atom');
    const next = apply(state, () => buildCommentRemovalTr(state, atom.from, 'resolve-comment'));
    expect(serialize(next)).toBe('a {--red--} b');
    expect(collectCriticRuns(next.doc)).toHaveLength(1);
  });

  test('resolve on a doc-level comment just deletes the atom', () => {
    const state = stateFrom('a {>>todo<<} b');
    const card = collectCriticCommentCards(state.doc)[0];
    if (!card) throw new Error('no card');
    const next = apply(state, () => buildCommentRemovalTr(state, card.pos, 'resolve-comment'));
    expect(serialize(next)).toBe('a  b');
  });

  test('a reply chain keeps its highlight until the LAST comment resolves', () => {
    const state = stateFrom('x {==hl==}{>>a<<}{>>b<<} y');
    const first = collectCriticCommentCards(state.doc)[0];
    if (!first) throw new Error('no card');
    const afterFirst = apply(state, () =>
      buildCommentRemovalTr(state, first.pos, 'resolve-comment'),
    );
    expect(serialize(afterFirst)).toBe('x {==hl==}{>>b<<} y');
    const last = collectCriticCommentCards(afterFirst.doc)[0];
    if (!last) throw new Error('no remaining card');
    const afterLast = apply(afterFirst, () =>
      buildCommentRemovalTr(afterFirst, last.pos, 'resolve-comment'),
    );
    expect(serialize(afterLast)).toBe('x hl y');
  });

  test('null for a stale position (no atom there anymore)', () => {
    const state = stateFrom('intro {==anchor==}{>>note<<} outro');
    expect(buildCommentRemovalTr(state, 1, 'resolve-comment')).toBeNull();
  });
});

describe('buildCommentEditTr — in-place text rewrite', () => {
  test('rewrites the atom text and keeps the highlight anchor + its text', () => {
    const state = stateFrom('intro {==anchor==}{>>note<<} outro');
    const card = collectCriticCommentCards(state.doc)[0];
    if (!card) throw new Error('no card');
    const tr = buildCommentEditTr(state, card.pos, '  sharper note  ');
    expect(tr?.getMeta(criticReviewKey)).toEqual({ action: 'edit-comment' });
    const next = apply(state, () => tr);
    expect(serialize(next)).toBe('intro {==anchor==}{>>sharper note<<} outro');
  });

  test('null for an empty / whitespace body (a degenerate tag)', () => {
    const state = stateFrom('intro {==anchor==}{>>note<<} outro');
    const card = collectCriticCommentCards(state.doc)[0];
    if (!card) throw new Error('no card');
    expect(buildCommentEditTr(state, card.pos, '   ')).toBeNull();
  });

  test('null for unchanged text (a no-op edit)', () => {
    const state = stateFrom('intro {==anchor==}{>>note<<} outro');
    const card = collectCriticCommentCards(state.doc)[0];
    if (!card) throw new Error('no card');
    expect(buildCommentEditTr(state, card.pos, 'note')).toBeNull();
    // Trailing whitespace trims to the same body → still a no-op.
    expect(buildCommentEditTr(state, card.pos, 'note  ')).toBeNull();
  });

  test('null for a stale position (no atom there anymore)', () => {
    const state = stateFrom('intro {==anchor==}{>>note<<} outro');
    expect(buildCommentEditTr(state, 1, 'whatever')).toBeNull();
  });

  test('edits a doc-level comment without touching surrounding text', () => {
    const state = stateFrom('a {>>todo<<} b');
    const card = collectCriticCommentCards(state.doc)[0];
    if (!card) throw new Error('no card');
    const next = apply(state, () => buildCommentEditTr(state, card.pos, 'done'));
    expect(serialize(next)).toBe('a {>>done<<} b');
  });
});

describe('findCommentPosForNavigation — doc-click → card target', () => {
  test('a click inside the highlight resolves to the run’s first comment atom', () => {
    const state = stateFrom('intro {==anchor==}{>>note<<} outro');
    const card = collectCriticCommentCards(state.doc)[0];
    if (!card) throw new Error('no card');
    // Any position inside the run (e.g. mid-highlight) resolves to the atom.
    expect(findCommentPosForNavigation(state.doc, card.runFrom + 2)).toBe(card.pos);
    expect(findCommentPosForNavigation(state.doc, card.pos)).toBe(card.pos);
  });

  test('plain text, bare highlights, and plain suggestions do not navigate', () => {
    const state = stateFrom('plain {==bare==} and {++green++} text');
    const runs = collectCriticRuns(state.doc);
    expect(runs.length).toBeGreaterThan(0);
    expect(findCommentPosForNavigation(state.doc, 1)).toBeNull();
    for (const run of runs) {
      expect(findCommentPosForNavigation(state.doc, run.from)).toBeNull();
    }
  });
});
