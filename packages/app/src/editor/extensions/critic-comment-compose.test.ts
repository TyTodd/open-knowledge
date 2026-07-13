/**
 * critic-comment-compose — gating + wrap-transaction tests, pinned at both
 * the PM level (doc shape) and the byte level (core serializer emits the
 * `{==sel==}{>>note<<}` pair). Headless — pure EditorState, no view, no DOM
 * (this file must stay in the jsdom-free `bun test critic` tier).
 */

import { describe, expect, test } from 'bun:test';
import { MarkdownManager, sharedExtensions } from '@inkeep/open-knowledge-core';
import { getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import {
  buildCommentWrapTr,
  commentableSelectionRange,
  isValidCommentRange,
} from './critic-comment-compose';
import { criticReviewKey } from './critic-review';
import { collectCriticRuns } from './critic-runs';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

function stateFrom(source: string): EditorState {
  return EditorState.create({ doc: schema.nodeFromJSON(md.parse(source)) });
}

function serialize(state: EditorState): string {
  // The serializer terminates the file with a newline; byte assertions here
  // are about the inline content, so strip the trailing terminator.
  return md.serialize(state.doc.toJSON()).replace(/\n$/, '');
}

/** Doc range of `needle` within a single text node — test addressing only. */
function rangeOf(doc: PmNode, needle: string): { from: number; to: number } {
  let found: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (!node.isText) return true;
    const index = (node.text ?? '').indexOf(needle);
    if (index >= 0) found = { from: pos + index, to: pos + index + needle.length };
    return true;
  });
  if (!found) throw new Error(`needle not found: ${needle}`);
  return found;
}

function withSelection(state: EditorState, from: number, to: number): EditorState {
  return state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
}

describe('commentableSelectionRange — gating', () => {
  test('a collapsed selection is rejected', () => {
    const state = withSelection(stateFrom('alpha beta gamma'), 3, 3);
    expect(commentableSelectionRange(state)).toBeNull();
  });

  test('a plain single-block selection is accepted with its exact range', () => {
    const base = stateFrom('alpha beta gamma');
    const range = rangeOf(base.doc, 'beta');
    const state = withSelection(base, range.from, range.to);
    expect(commentableSelectionRange(state)).toEqual(range);
  });

  test('a selection spanning two textblocks is rejected (one-block rule)', () => {
    const base = stateFrom('para one\n\npara two');
    const from = rangeOf(base.doc, 'one').from;
    const to = rangeOf(base.doc, 'two').to;
    const state = withSelection(base, from, to);
    expect(commentableSelectionRange(state)).toBeNull();
  });
});

describe('isValidCommentRange — critic overlap and schema fit', () => {
  test('overlap with criticAdd / criticDel / criticHighlight text is rejected', () => {
    for (const source of ['keep {++new++} tail', 'keep {--new--} tail', 'keep {==new==} tail']) {
      const state = stateFrom(source);
      const from = rangeOf(state.doc, 'keep').from;
      const to = rangeOf(state.doc, 'new').to;
      expect(isValidCommentRange(state, from, to)).toBe(false);
    }
  });

  test('a range spanning a criticComment atom is rejected', () => {
    const state = stateFrom('alpha {>>note<<} omega');
    const from = rangeOf(state.doc, 'alpha').from;
    const to = rangeOf(state.doc, 'omega').to;
    expect(isValidCommentRange(state, from, to)).toBe(false);
  });

  test('ABUTTING critic content stays valid (strict-overlap rule)', () => {
    const state = stateFrom('keep {++new++} tail');
    const range = rangeOf(state.doc, 'keep ');
    expect(range.to).toBe(rangeOf(state.doc, 'new').from); // truly adjacent
    expect(isValidCommentRange(state, range.from, range.to)).toBe(true);
  });

  test('code-block text is rejected (no marks, no inline atoms there)', () => {
    const state = stateFrom('```\nconst x = 1\n```');
    const range = rangeOf(state.doc, 'const');
    expect(isValidCommentRange(state, range.from, range.to)).toBe(false);
  });

  test('out-of-bounds and inverted ranges are rejected, not thrown', () => {
    const state = stateFrom('short');
    expect(isValidCommentRange(state, 5, 2)).toBe(false);
    expect(isValidCommentRange(state, -1, 3)).toBe(false);
    expect(isValidCommentRange(state, 1, state.doc.content.size + 10)).toBe(false);
  });
});

describe('buildCommentWrapTr — the wrap transaction', () => {
  test('serializes to the {==sel==}{>>note<<} byte pair and reviews as ONE run', () => {
    const state = stateFrom('alpha beta gamma');
    const range = rangeOf(state.doc, 'beta');
    const tr = buildCommentWrapTr(state, range.from, range.to, 'tighten this');
    expect(tr).not.toBeNull();
    const next = state.apply(tr as NonNullable<typeof tr>);
    expect(serialize(next)).toBe('alpha {==beta==}{>>tighten this<<} gamma');
    const runs = collectCriticRuns(next.doc);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.segments.map((s) => s.kind)).toEqual(['highlight', 'comment']);
  });

  test('round-trips: parsing the serialized output re-serializes byte-identically', () => {
    const state = stateFrom('alpha beta gamma');
    const range = rangeOf(state.doc, 'beta');
    const tr = buildCommentWrapTr(state, range.from, range.to, 'note');
    const bytes = serialize(state.apply(tr as NonNullable<typeof tr>));
    expect(serialize(stateFrom(bytes))).toBe(bytes);
  });

  test('carries the criticReviewKey meta so the read-only-red filter admits it', () => {
    const state = stateFrom('alpha beta gamma');
    const range = rangeOf(state.doc, 'beta');
    const tr = buildCommentWrapTr(state, range.from, range.to, 'note');
    expect(tr?.getMeta(criticReviewKey)).toEqual({ action: 'add-comment' });
  });

  test('refuses an empty/whitespace body (degenerate {>><<}) and invalid ranges', () => {
    const state = stateFrom('alpha beta gamma');
    const range = rangeOf(state.doc, 'beta');
    expect(buildCommentWrapTr(state, range.from, range.to, '   ')).toBeNull();
    expect(buildCommentWrapTr(state, range.from, range.from, 'note')).toBeNull();
    const critic = stateFrom('keep {++new++} tail');
    const overlap = rangeOf(critic.doc, 'new');
    expect(buildCommentWrapTr(critic, overlap.from, overlap.to, 'note')).toBeNull();
  });

  test('trims the body before anchoring', () => {
    const state = stateFrom('alpha beta gamma');
    const range = rangeOf(state.doc, 'beta');
    const tr = buildCommentWrapTr(state, range.from, range.to, '  note  ');
    const next = state.apply(tr as NonNullable<typeof tr>);
    expect(serialize(next)).toBe('alpha {==beta==}{>>note<<} gamma');
  });
});
