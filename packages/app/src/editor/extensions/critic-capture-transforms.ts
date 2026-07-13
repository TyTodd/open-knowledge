/**
 * critic-capture-transforms — the pure ProseMirror layer under the
 * "suggesting" edit mode (`critic-capture.ts` wires these into editorProps /
 * appendTransaction; this module computes the transactions).
 *
 * When suggesting is on, a human's edits are rewritten into CriticMarkup
 * instead of applied directly:
 *   - typed / inserted text  → `criticAdd` mark            (green, {++…++})
 *   - deleted committed text → `criticDel` mark, kept       (red,   {--…--})
 *   - replace-by-typing      → `criticDel(sub)` + `criticAdd(sub)` pair, which
 *     the core serializer emits as one substitution `{~~old~>new~~}`
 *   - deleting one's OWN pending insertion (`criticAdd`) really removes it
 *     (retracting a not-yet-accepted addition, not proposing a deletion)
 *
 * These are ordinary local transactions — they ride the Yjs binding and the
 * native undo stack exactly like the accept/reject transforms in
 * `critic-runs.ts`. All are tagged with `criticCaptureKey` meta so the
 * appendTransaction safety net (and this plugin's own re-entry) skip them.
 *
 * Off-limits zones (code blocks, math, frontmatter) reject critic marks: the
 * builders return `null` there so the caller falls back to normal editing —
 * a CriticMarkup tag inside a code fence would land as literal bytes.
 */

import { CRITIC_PM_NAMES } from '@inkeep/open-knowledge-core';
import type { MarkType, Node as PmNode } from '@tiptap/pm/model';
import { type EditorState, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state';

/** Meta tag on every capture-authored transaction. */
export const criticCaptureKey = new PluginKey('criticCapture');

export type DeletionDirection = 'backward' | 'forward';

export interface Range {
  from: number;
  to: number;
}

interface CriticMarkTypes {
  add: MarkType;
  del: MarkType;
}

/** Resolve the two suggestion mark types, or null when the schema lacks them. */
function criticMarkTypes(state: EditorState): CriticMarkTypes | null {
  const add = state.schema.marks[CRITIC_PM_NAMES.add];
  const del = state.schema.marks[CRITIC_PM_NAMES.del];
  if (!add || !del) return null;
  return { add, del };
}

/**
 * The marks to apply to freshly-inserted suggestion text at `pos`:
 * the surrounding formatting marks (bold/code/…) minus any critic marks, with
 * a `criticAdd` added. A collapsed insertion INHERITS an adjacent `criticAdd`
 * (so continued typing after a substitution's green half stays one `sub` run);
 * `forceSub` overrides that for the first char of a replace-by-typing.
 */
function insertionMarks(
  state: EditorState,
  pos: number,
  forceSub: boolean,
  marks: CriticMarkTypes,
) {
  const $pos = state.doc.resolve(pos);
  const base = (state.storedMarks ?? $pos.marks()).filter(
    (mark) =>
      mark.type !== marks.add &&
      mark.type !== marks.del &&
      mark.type.name !== CRITIC_PM_NAMES.highlight,
  );
  if (forceSub) return marks.add.create({ sub: true }).addToSet(base);
  const inherited = $pos.nodeBefore?.marks.find((mark) => mark.type === marks.add);
  return (inherited ?? marks.add.create({ sub: false })).addToSet(base);
}

interface DeletionSegment {
  from: number;
  to: number;
  /** add = own pending insertion (delete it) · del = already proposed (skip) ·
   *  commit = committed text (mark criticDel) · skip = off-limits (leave). */
  kind: 'add' | 'del' | 'commit' | 'skip';
}

/** Classify every text sub-range of [from, to) for the deletion transform. */
function deletionSegments(
  state: EditorState,
  from: number,
  to: number,
  marks: CriticMarkTypes,
): DeletionSegment[] {
  const segments: DeletionSegment[] = [];
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isText) return true;
    const start = Math.max(pos, from);
    const end = Math.min(pos + node.nodeSize, to);
    if (start >= end) return false;
    let kind: DeletionSegment['kind'];
    if (node.marks.some((mark) => mark.type === marks.del)) kind = 'del';
    else if (node.marks.some((mark) => mark.type === marks.add)) kind = 'add';
    else if (state.doc.resolve(start).parent.type.allowsMarkType(marks.del)) kind = 'commit';
    else kind = 'skip';
    segments.push({ from: start, to: end, kind });
    return false;
  });
  return segments;
}

/**
 * Rewrite the "deletion" of [from, to) onto `tr` as CriticMarkup: committed
 * text becomes `criticDel`; the reviewer's own pending `criticAdd` text is
 * removed; already-`criticDel` and off-limits text are left untouched.
 * Segments apply in reverse doc order so a delete never invalidates an
 * earlier position. Returns true when anything changed.
 */
export function applyDeletionOverRange(
  tr: Transaction,
  state: EditorState,
  from: number,
  to: number,
  sub: boolean,
  marks: CriticMarkTypes,
): boolean {
  const segments = deletionSegments(state, from, to, marks);
  let changed = false;
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i];
    if (!segment) continue;
    if (segment.kind === 'add') {
      tr.delete(segment.from, segment.to);
      changed = true;
    } else if (segment.kind === 'commit') {
      tr.addMark(segment.from, segment.to, marks.del.create({ sub }));
      changed = true;
    }
  }
  return changed;
}

/**
 * Build the suggestion transaction for inserting `text` over [from, to) (a
 * collapsed cursor when `from === to`, else a replaced selection). Null when
 * the schema lacks critic marks, `text` is empty, or the target block rejects
 * critic marks (off-limits → caller falls back to a direct edit).
 */
export function buildSuggestInsertTr(
  state: EditorState,
  from: number,
  to: number,
  text: string,
): Transaction | null {
  const marks = criticMarkTypes(state);
  if (!marks || text.length === 0) return null;
  const $from = state.doc.resolve(from);
  if (!$from.parent.isTextblock || !$from.parent.type.allowsMarkType(marks.add)) return null;

  const tr = state.tr;
  const isReplace = to > from;
  // Replace-by-typing → substitution: the old selection becomes criticDel(sub)
  // and the typed text becomes criticAdd(sub), re-serializing as {~~old~>new~~}.
  if (isReplace) applyDeletionOverRange(tr, state, from, to, true, marks);

  // Insert AFTER the (now criticDel) old text so the pair reads del-then-add.
  const insertAt = isReplace ? tr.mapping.map(to, -1) : from;
  tr.insert(insertAt, state.schema.text(text, insertionMarks(state, from, isReplace, marks)));
  const caret = insertAt + text.length;
  tr.setSelection(TextSelection.create(tr.doc, caret));
  tr.setMeta(criticCaptureKey, true);
  return tr;
}

/**
 * The document range a single Backspace / Delete keystroke targets: the
 * selection when non-empty, else the one inline node adjacent to the caret
 * (one code unit for text, the whole node for an inline atom). Null at a block
 * boundary or on a non-text selection — the caller lets the default keymap run
 * (list-lift / block-join / atom delete), which never needs suggestion markup.
 */
export function computeDeletionRange(
  state: EditorState,
  direction: DeletionDirection,
): Range | null {
  const selection = state.selection;
  if (!selection.empty) {
    if (!(selection instanceof TextSelection)) return null;
    return { from: selection.from, to: selection.to };
  }
  const $cursor = selection.$head;
  if (direction === 'backward') {
    const before = $cursor.nodeBefore;
    if (!before) return null;
    return { from: $cursor.pos - (before.isText ? 1 : before.nodeSize), to: $cursor.pos };
  }
  const after = $cursor.nodeAfter;
  if (!after) return null;
  return { from: $cursor.pos, to: $cursor.pos + (after.isText ? 1 : after.nodeSize) };
}

/**
 * Build the suggestion transaction for a Backspace / Delete over `range`.
 * Null when nothing convertible was in range (all already criticDel, or
 * off-limits) — the caller then lets the default keymap run. The caret lands
 * on the far side of the new red so continued deletion grows it outward:
 * Backspace collapses left, Delete collapses right.
 */
export function buildSuggestDeleteTr(
  state: EditorState,
  range: Range,
  direction: DeletionDirection,
): Transaction | null {
  const marks = criticMarkTypes(state);
  if (!marks || range.from >= range.to) return null;
  const tr = state.tr;
  const changed = applyDeletionOverRange(tr, state, range.from, range.to, false, marks);
  if (!changed) return null;
  const caret =
    direction === 'backward' ? tr.mapping.map(range.from, -1) : tr.mapping.map(range.to, -1);
  tr.setSelection(TextSelection.create(tr.doc, caret));
  tr.setMeta(criticCaptureKey, true);
  return tr;
}

/**
 * The text ranges inserted by `transactions`, in FINAL-document coordinates.
 * Each step's inserted range is mapped forward through the remaining steps of
 * its own transaction and every later transaction, so the returned ranges
 * address the state the appendTransaction hook sees. Drives the paste / drop /
 * IME safety net (insertions that never reach `handleTextInput`).
 */
export function collectInsertedRanges(transactions: readonly Transaction[]): Range[] {
  const ranges: Range[] = [];
  for (let i = 0; i < transactions.length; i++) {
    const tr = transactions[i];
    if (!tr) continue;
    for (let k = 0; k < tr.steps.length; k++) {
      const map = tr.mapping.maps[k];
      if (!map) continue;
      const rest = tr.mapping.slice(k + 1);
      map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
        if (newEnd <= newStart) return;
        let from = rest.map(newStart, 1);
        let to = rest.map(newEnd, -1);
        for (let j = i + 1; j < transactions.length; j++) {
          const later = transactions[j];
          if (!later) continue;
          from = later.mapping.map(from, 1);
          to = later.mapping.map(to, -1);
        }
        if (to > from) ranges.push({ from, to });
      });
    }
  }
  return ranges;
}

/**
 * Mark every committed (un-critic) text span inside `ranges` as `criticAdd` —
 * the safety net that turns paste / drop / IME insertions into suggestions
 * after the fact. Skips text already carrying a critic mark and off-limits
 * blocks. Null when nothing needed marking.
 */
export function buildInsertionMarkingTr(
  state: EditorState,
  ranges: readonly Range[],
): Transaction | null {
  const marks = criticMarkTypes(state);
  if (!marks) return null;
  const tr = state.tr;
  let changed = false;
  for (const range of ranges) {
    state.doc.nodesBetween(range.from, range.to, (node: PmNode, pos: number) => {
      if (!node.isText) return true;
      const start = Math.max(pos, range.from);
      const end = Math.min(pos + node.nodeSize, range.to);
      if (start >= end) return false;
      if (node.marks.some((mark) => mark.type === marks.add || mark.type === marks.del))
        return false;
      if (!state.doc.resolve(start).parent.type.allowsMarkType(marks.add)) return false;
      tr.addMark(start, end, marks.add.create({ sub: false }));
      changed = true;
      return false;
    });
  }
  if (!changed) return null;
  tr.setMeta(criticCaptureKey, true);
  return tr;
}
