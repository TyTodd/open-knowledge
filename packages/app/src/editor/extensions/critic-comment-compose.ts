/**
 * critic-comment-compose — the pure PM layer under the bubble menu's
 * "comment on selection" affordance (CriticCommentBubbleButton
 * renders/dispatches, this module computes).
 *
 * Gating (`commentableSelectionRange` / `isValidCommentRange`) — a range is
 * commentable only when ALL hold:
 *   - non-empty TextSelection (cursor / NodeSelection / AllSelection never
 *     qualify);
 *   - contained in a SINGLE textblock (the one-block rule for critic tags —
 *     runs never span blocks, see critic-runs.ts);
 *   - the textblock accepts the highlight mark and the comment atom (rules
 *     out code blocks, whose content is mark-free text);
 *   - no strict overlap with existing critic marks or `criticComment` atoms
 *     (no nesting; ABUTTING critic content is fine — `nodesBetween` only
 *     visits strictly overlapping nodes).
 *
 * Wrap transform (`buildCommentWrapTr`) — ONE local transaction (one undo
 * step, one Yjs sync unit):
 *   addMark(from, to, criticHighlight) + insert criticComment atom at `to`,
 * which the core serializer emits as `{==sel==}{>>note<<}` — the exact
 * highlight+comment pair shape `collectCriticRuns` reviews as one run.
 * Tagged with `criticReviewKey` meta so the read-only-red filterTransaction
 * lets it through when the selection abuts critic-del content. Empty comment
 * text is refused: an empty `{>><<}` is a degenerate tag.
 */

import { CRITIC_PM_NAMES } from '@inkeep/open-knowledge-core';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { TextSelection } from '@tiptap/pm/state';
import { type CriticReviewMeta, criticReviewKey } from './critic-review';

export interface CommentRange {
  from: number;
  to: number;
}

/** Mark names whose presence in the range blocks composing (no nesting). */
const CRITIC_MARK_NAMES: ReadonlySet<string> = new Set([
  CRITIC_PM_NAMES.add,
  CRITIC_PM_NAMES.del,
  CRITIC_PM_NAMES.highlight,
]);

/**
 * True when [from, to) can be wrapped as an anchored comment under the rules
 * in the module docs. Positions are validated against `state.doc` bounds, so
 * callers may pass stored/mapped positions without pre-checking.
 */
export function isValidCommentRange(state: EditorState, from: number, to: number): boolean {
  if (!Number.isInteger(from) || !Number.isInteger(to)) return false;
  if (from < 0 || to > state.doc.content.size || from >= to) return false;
  const $from = state.doc.resolve(from);
  const $to = state.doc.resolve(to);
  // One-block rule: both endpoints inside the SAME textblock.
  if (!$from.parent.isTextblock || !$from.sameParent($to)) return false;
  const highlight = state.schema.marks[CRITIC_PM_NAMES.highlight];
  const comment = state.schema.nodes[CRITIC_PM_NAMES.comment];
  if (!highlight || !comment) return false;
  // Schema fit: the block must accept both halves of the wrap (code blocks
  // hold mark-free text and reject inline atoms).
  if (!$from.parent.type.allowsMarkType(highlight)) return false;
  if (!$to.parent.canReplaceWith($to.index(), $to.index(), comment)) return false;
  // No nesting: nodesBetween visits only strictly overlapping nodes, so
  // critic content that merely abuts the range does not block.
  let clean = true;
  state.doc.nodesBetween(from, to, (node) => {
    if (!clean) return false;
    if (node.type.name === CRITIC_PM_NAMES.comment) {
      clean = false;
      return false;
    }
    if (node.marks.some((mark) => CRITIC_MARK_NAMES.has(mark.type.name))) {
      clean = false;
      return false;
    }
    return true;
  });
  return clean;
}

/**
 * The current selection as a commentable range, or null when the gating
 * rules don't hold. Drives the bubble-menu button's disabled state.
 */
export function commentableSelectionRange(state: EditorState): CommentRange | null {
  const selection = state.selection;
  if (!(selection instanceof TextSelection) || selection.empty) return null;
  const { from, to } = selection;
  return isValidCommentRange(state, from, to) ? { from, to } : null;
}

/**
 * Build the wrap transaction for [from, to) with `text` as the comment body,
 * or null when the range fails gating or the trimmed body is empty. The
 * caller dispatches the returned transaction unchanged — it already carries
 * the `criticReviewKey` meta.
 */
export function buildCommentWrapTr(
  state: EditorState,
  from: number,
  to: number,
  text: string,
): Transaction | null {
  const body = text.trim();
  if (body === '') return null;
  if (!isValidCommentRange(state, from, to)) return null;
  const highlight = state.schema.marks[CRITIC_PM_NAMES.highlight];
  const comment = state.schema.nodes[CRITIC_PM_NAMES.comment];
  if (!highlight || !comment) return null;
  const tr = state.tr;
  tr.addMark(from, to, highlight.create());
  tr.insert(to, comment.create({ text: body }));
  tr.setMeta(criticReviewKey, { action: 'add-comment' } satisfies CriticReviewMeta);
  return tr;
}
