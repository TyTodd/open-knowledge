/**
 * criticCommentScaffoldSpec — the pure CM layer under source mode's ⌥⌘M
 * comment shortcut (SourceEditor dispatches, this module computes). Pins the
 * scaffold shape (`{==sel==}{>><<}`), the caret landing between `>>` and
 * `<<`, and the fall-through gates (empty / multi-line selections).
 */

import { describe, expect, test } from 'bun:test';
import { EditorSelection, EditorState } from '@codemirror/state';
import { criticCommentScaffoldSpec } from './critic-comment-source';

function stateWith(doc: string, anchor: number, head: number): EditorState {
  return EditorState.create({ doc, selection: EditorSelection.single(anchor, head) });
}

describe('criticCommentScaffoldSpec', () => {
  test('wraps a single-line selection and parks the caret in the note slot', () => {
    // "alpha beta gamma" — select "beta" (6..10).
    const state = stateWith('alpha beta gamma', 6, 10);
    const spec = criticCommentScaffoldSpec(state);
    expect(spec).not.toBeNull();

    const next = state.update(spec as NonNullable<typeof spec>).state;
    expect(next.doc.toString()).toBe('alpha {==beta==}{>><<} gamma');
    // Caret between `>>` and `<<`: after "alpha {==beta==}{>>".
    const caret = next.selection.main;
    expect(caret.empty).toBe(true);
    expect(caret.head).toBe('alpha {==beta==}{>>'.length);
  });

  test('normalizes a reversed (head-before-anchor) selection', () => {
    const state = stateWith('alpha beta gamma', 10, 6);
    const spec = criticCommentScaffoldSpec(state);
    const next = state.update(spec as NonNullable<typeof spec>).state;
    expect(next.doc.toString()).toBe('alpha {==beta==}{>><<} gamma');
  });

  test('returns null for a collapsed selection', () => {
    expect(criticCommentScaffoldSpec(stateWith('alpha beta', 3, 3))).toBeNull();
  });

  test('returns null for a multi-line selection (one-block rule)', () => {
    const doc = 'first line\nsecond line';
    expect(criticCommentScaffoldSpec(stateWith(doc, 6, 13))).toBeNull();
  });
});
