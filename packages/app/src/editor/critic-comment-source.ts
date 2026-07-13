/**
 * ⌥⌘M (`comment-on-selection`) in SOURCE mode — wrap the primary CodeMirror
 * selection as a CriticMarkup comment scaffold, `{==selected==}{>><<}`, with
 * the caret parked between `>>` and `<<` ready for the note. Raw-editor-
 * native by design (no compose popup): source mode is where users see and
 * type CriticMarkup directly; the WYSIWYG path owns the card UX
 * (CriticCommentBubbleButton).
 *
 * Applicability mirrors the WYSIWYG gate where it translates to raw text:
 * non-empty selection, single line (critic tags never span blocks — the
 * one-block rule of critic-runs.ts; a multi-line `{== ==}` would not parse
 * back as a highlight). Anything else returns null and the caller lets the
 * chord fall through unclaimed.
 *
 * A scaffold abandoned empty (`{>><<}`) is a degenerate tag and re-parses as
 * literal text (core grammar fallback) — same as typing the syntax by hand
 * and stopping.
 */

import { EditorSelection, type EditorState, type TransactionSpec } from '@codemirror/state';

export function criticCommentScaffoldSpec(state: EditorState): TransactionSpec | null {
  const range = state.selection.main;
  if (range.empty) return null;
  const selected = state.sliceDoc(range.from, range.to);
  if (selected.includes('\n')) return null;
  const caretAnchor = `{==${selected}==}{>>`;
  return {
    changes: { from: range.from, to: range.to, insert: `${caretAnchor}<<}` },
    selection: EditorSelection.cursor(range.from + caretAnchor.length),
    scrollIntoView: true,
    userEvent: 'input',
  };
}
