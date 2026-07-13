/**
 * critic-capture-transforms — the pure suggesting-mode transforms, pinned at
 * the byte level (the core serializer emits the CriticMarkup the transform is
 * supposed to produce). Headless: pure EditorState, no view, no DOM — stays in
 * the jsdom-free `bun test` tier alongside critic-comment-compose.test.ts.
 */

import { describe, expect, test } from 'bun:test';
import { MarkdownManager, sharedExtensions } from '@inkeep/open-knowledge-core';
import { getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import {
  buildInsertionMarkingTr,
  buildSuggestDeleteTr,
  buildSuggestInsertTr,
  collectInsertedRanges,
  computeDeletionRange,
  criticCaptureKey,
} from './critic-capture-transforms';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

function stateFrom(source: string): EditorState {
  return EditorState.create({ doc: schema.nodeFromJSON(md.parse(source)) });
}

function serialize(state: EditorState): string {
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

function withCursor(state: EditorState, pos: number): EditorState {
  return state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos)));
}

describe('buildSuggestInsertTr — insertion becomes criticAdd', () => {
  test('a collapsed insertion serializes as {++…++}', () => {
    const state = stateFrom('alpha beta');
    const at = rangeOf(state.doc, 'beta').from;
    const tr = buildSuggestInsertTr(state, at, at, 'X');
    expect(tr).not.toBeNull();
    expect(serialize(state.apply(tr as NonNullable<typeof tr>))).toBe('alpha {++X++}beta');
  });

  test('carries the criticCapture meta so the safety net skips it', () => {
    const state = stateFrom('alpha beta');
    const at = rangeOf(state.doc, 'beta').from;
    const tr = buildSuggestInsertTr(state, at, at, 'X');
    expect(tr?.getMeta(criticCaptureKey)).toBe(true);
  });

  test('the caret lands after the inserted suggestion', () => {
    const state = stateFrom('alpha beta');
    const at = rangeOf(state.doc, 'beta').from;
    const tr = buildSuggestInsertTr(state, at, at, 'X');
    const next = state.apply(tr as NonNullable<typeof tr>);
    expect(next.selection.from).toBe(at + 1);
  });

  test('replace-by-typing over a selection serializes as a substitution {~~old~>new~~}', () => {
    const state = stateFrom('alpha beta gamma');
    const beta = rangeOf(state.doc, 'beta');
    const tr = buildSuggestInsertTr(state, beta.from, beta.to, 'X');
    expect(serialize(state.apply(tr as NonNullable<typeof tr>))).toBe('alpha {~~beta~>X~~} gamma');
  });

  test('refuses off-limits blocks (code) so the caller edits directly', () => {
    const state = stateFrom('```\nconst x = 1\n```');
    const at = rangeOf(state.doc, 'const').from;
    expect(buildSuggestInsertTr(state, at, at, 'X')).toBeNull();
  });

  test('refuses empty text', () => {
    const state = stateFrom('alpha beta');
    const at = rangeOf(state.doc, 'beta').from;
    expect(buildSuggestInsertTr(state, at, at, '')).toBeNull();
  });
});

describe('buildSuggestDeleteTr — deletion becomes criticDel', () => {
  test('deleting committed text serializes as {--…--}', () => {
    const state = stateFrom('alpha beta gamma');
    const beta = rangeOf(state.doc, 'beta');
    const tr = buildSuggestDeleteTr(state, beta, 'backward');
    expect(tr).not.toBeNull();
    expect(serialize(state.apply(tr as NonNullable<typeof tr>))).toBe('alpha {--beta--} gamma');
  });

  test("deleting one's OWN pending insertion (criticAdd) really removes it", () => {
    const state = stateFrom('keep {++added++} tail');
    const added = rangeOf(state.doc, 'added');
    const tr = buildSuggestDeleteTr(state, added, 'backward');
    expect(tr).not.toBeNull();
    expect(serialize(state.apply(tr as NonNullable<typeof tr>))).toBe('keep  tail');
  });

  test('deleting already-proposed criticDel text is a no-op (returns null)', () => {
    const state = stateFrom('keep {--gone--} tail');
    const gone = rangeOf(state.doc, 'gone');
    expect(buildSuggestDeleteTr(state, gone, 'backward')).toBeNull();
  });

  test('carries the criticCapture meta', () => {
    const state = stateFrom('alpha beta gamma');
    const beta = rangeOf(state.doc, 'beta');
    expect(buildSuggestDeleteTr(state, beta, 'backward')?.getMeta(criticCaptureKey)).toBe(true);
  });
});

describe('computeDeletionRange — the keystroke target', () => {
  test('backspace at a collapsed cursor targets the one char before', () => {
    const state = stateFrom('abc');
    const end = rangeOf(state.doc, 'abc').to;
    expect(computeDeletionRange(withCursor(state, end), 'backward')).toEqual({
      from: end - 1,
      to: end,
    });
  });

  test('delete at a collapsed cursor targets the one char after', () => {
    const state = stateFrom('abc');
    const start = rangeOf(state.doc, 'abc').from;
    expect(computeDeletionRange(withCursor(state, start), 'forward')).toEqual({
      from: start,
      to: start + 1,
    });
  });

  test('backspace at the block start yields null (default keymap joins)', () => {
    const state = stateFrom('abc');
    const start = rangeOf(state.doc, 'abc').from;
    expect(computeDeletionRange(withCursor(state, start), 'backward')).toBeNull();
  });

  test('a non-empty selection targets its whole range', () => {
    const state = stateFrom('alpha beta gamma');
    const beta = rangeOf(state.doc, 'beta');
    const selected = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, beta.from, beta.to)),
    );
    expect(computeDeletionRange(selected, 'backward')).toEqual(beta);
  });
});

describe('collectInsertedRanges + buildInsertionMarkingTr — paste/drop safety net', () => {
  test('an untagged insertion is marked criticAdd after the fact', () => {
    const base = stateFrom('alpha gamma');
    const at = rangeOf(base.doc, 'gamma').from;
    // Simulate a paste: a plain insertion with no capture handling.
    const insertTr = base.tr.insertText('beta', at);
    const pasted = base.apply(insertTr);
    const ranges = collectInsertedRanges([insertTr]);
    expect(ranges).toEqual([{ from: at, to: at + 4 }]);
    const markTr = buildInsertionMarkingTr(pasted, ranges);
    expect(markTr).not.toBeNull();
    expect(serialize(pasted.apply(markTr as NonNullable<typeof markTr>))).toBe(
      'alpha {++beta++}gamma',
    );
  });

  test('a pure deletion contributes no inserted ranges', () => {
    const base = stateFrom('alpha beta gamma');
    const beta = rangeOf(base.doc, 'beta');
    const deleteTr = base.tr.delete(beta.from, beta.to);
    expect(collectInsertedRanges([deleteTr])).toEqual([]);
  });

  test('does not re-mark text that is already a suggestion', () => {
    const base = stateFrom('keep {++added++} tail');
    // No raw insertion happened; marking over the existing criticAdd range is a no-op.
    const added = rangeOf(base.doc, 'added');
    expect(buildInsertionMarkingTr(base, [added])).toBeNull();
  });
});
