/**
 * critic-comment-cards — the pure PM layer under the doc panel's Comments
 * tab (CriticCommentsPanel renders/dispatches, this module computes) and
 * under the doc→sidebar click navigation (CriticCommentLayer).
 *
 * A CARD is one `criticComment` atom, contextualized by the critic RUN it
 * belongs to (`collectCriticRuns` — adjacency groups a `{==hl==}{>>note<<}`
 * pair into one run):
 *   - `highlight`  — the comment anchors a `{==highlight==}` range; context
 *                    is the highlighted text.
 *   - `document`   — a standalone `{>>note<<}` with no anchor (doc-level).
 *
 * Comments trailing a SUGGESTION run (a rationale after add/del halves) are
 * NOT comment cards — they fold into that run's suggestion card
 * (critic-suggestion-cards.ts), so each run yields exactly one card. Those
 * runs are skipped here.
 *
 * Removal transform (`buildCommentRemovalTr`) — ONE local transaction (one
 * undo step, one Yjs sync unit) that deletes the atom and, when the atom is
 * the run's LAST comment, unwraps the paired criticHighlight mark (text is
 * never deleted — both resolve and reject are tag removal; they carry
 * distinct meta actions so semantics can diverge later).
 * Tagged with `criticReviewKey` meta so the read-only-red filterTransaction
 * lets it through when the run abuts critic-del content.
 *
 * Card identity: position + comment text. Positions address the doc AS OF
 * the scan — both the panel and the click navigation re-scan on doc-changing
 * transactions, and every dispatch re-validates the atom at its position
 * before mutating.
 */

import { CRITIC_PM_NAMES } from '@inkeep/open-knowledge-core';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { type CriticReviewMeta, criticReviewKey } from './critic-review';
import { type CriticRun, type CriticSegment, collectCriticRuns } from './critic-runs';

export type CriticCommentContextKind = 'highlight' | 'document';

export interface CriticCommentCard {
  /** Atom position in the doc as of the scan. */
  pos: number;
  /** Raw comment bytes from the atom's `text` attr. */
  text: string;
  contextKind: CriticCommentContextKind;
  /** Anchor text (highlight / suggestion run text); '' for doc-level. */
  contextText: string;
  /** Bounds of the owning run — click navigation matches any pos inside. */
  runFrom: number;
  runTo: number;
  /** Stable-enough identity for card↔atom matching across re-scans. */
  key: string;
}

/** Every `criticComment` atom inside [run.from, run.to), in doc order.
 *  Enumerated from the DOC, not `run.segments` — adjacent atoms (reply
 *  chains) merge into ONE 'comment' segment during run collection. */
function commentAtomsInRun(doc: PmNode, run: CriticRun): { pos: number; text: string }[] {
  const atoms: { pos: number; text: string }[] = [];
  doc.nodesBetween(run.from, run.to, (node, pos) => {
    if (node.type.name === CRITIC_PM_NAMES.comment) {
      atoms.push({ pos, text: String(node.attrs.text ?? '') });
      return false;
    }
    return true;
  });
  return atoms;
}

/** The non-comment segment giving the atom at `pos` its context: nearest
 *  before it in the run, else nearest after (a comment can lead its run). */
function contextSegment(run: CriticRun, pos: number): CriticSegment | null {
  let before: CriticSegment | null = null;
  for (const segment of run.segments) {
    if (segment.from > pos) break;
    if (segment.kind !== 'comment') before = segment;
  }
  if (before) return before;
  return run.segments.find((segment) => segment.kind !== 'comment' && segment.from > pos) ?? null;
}

/**
 * One card per `criticComment` atom, in document order. O(inline nodes) via
 * `collectCriticRuns` — cheap enough to re-run per doc-changing transaction
 * (debounced by the panel, same budget as CriticReviewBadge's recount).
 */
export function collectCriticCommentCards(doc: PmNode): CriticCommentCard[] {
  const cards: CriticCommentCard[] = [];
  for (const run of collectCriticRuns(doc)) {
    // Suggestion runs' rationale comments fold into the suggestion card
    // (critic-suggestion-cards.ts) — skip them here so each run is one card.
    const hasSuggestion = run.segments.some(
      (segment) => segment.kind === 'add' || segment.kind === 'del',
    );
    if (hasSuggestion) continue;
    for (const atom of commentAtomsInRun(doc, run)) {
      const anchor = contextSegment(run, atom.pos);
      const contextKind: CriticCommentContextKind = anchor ? 'highlight' : 'document';
      cards.push({
        pos: atom.pos,
        text: atom.text,
        contextKind,
        contextText: anchor ? doc.textBetween(anchor.from, anchor.to, ' ') : '',
        runFrom: run.from,
        runTo: run.to,
        key: `${atom.pos}:${atom.text}`,
      });
    }
  }
  return cards;
}

export type CommentRemovalAction = 'resolve-comment' | 'reject-comment';

/**
 * Build the removal transaction for the comment atom at `pos`, or null when
 * no atom lives there anymore (stale card — the caller's next re-scan fixes
 * the UI). Deletes the atom; unwraps the run's criticHighlight segments when
 * this was its last comment (a reply chain keeps its anchor until the final
 * comment resolves). Ops apply in reverse doc order so earlier positions
 * stay valid without remapping (critic-runs precedent). The caller
 * dispatches the returned transaction unchanged — it already carries the
 * `criticReviewKey` meta.
 */
export function buildCommentRemovalTr(
  state: EditorState,
  pos: number,
  action: CommentRemovalAction,
): Transaction | null {
  const node = state.doc.nodeAt(pos);
  if (node?.type.name !== CRITIC_PM_NAMES.comment) return null;
  const atom: CriticSegment = { kind: 'comment', from: pos, to: pos + node.nodeSize, sub: false };
  const ops: CriticSegment[] = [atom];
  const run = collectCriticRuns(state.doc).find((r) => r.from <= pos && pos < r.to);
  if (run) {
    // Atom count from the DOC (adjacent atoms merge into one segment): a
    // reply chain keeps its highlight anchor until the last comment goes.
    const commentCount = commentAtomsInRun(state.doc, run).length;
    if (commentCount === 1) {
      for (const segment of run.segments) {
        if (segment.kind === 'highlight') ops.push(segment);
      }
    }
  }
  ops.sort((a, b) => b.from - a.from);
  const highlight = state.schema.marks[CRITIC_PM_NAMES.highlight];
  const tr = state.tr;
  for (const op of ops) {
    if (op.kind === 'comment') {
      tr.delete(op.from, op.to);
    } else if (highlight) {
      tr.removeMark(op.from, op.to, highlight);
    }
  }
  tr.setMeta(criticReviewKey, { action } satisfies CriticReviewMeta);
  return tr;
}

/**
 * Build the text-edit transaction for the comment atom at `pos`, or null when
 * no comment atom lives there (stale card), the trimmed body is empty (an
 * empty `{>><<}` is a degenerate tag — reject it as compose does), or the text
 * is unchanged (a no-op edit). Rewrites ONLY the atom's `text` attr; the
 * highlight anchor and run structure are untouched (unlike removal). One local
 * transaction (one undo step, one Yjs sync unit), tagged with the
 * `criticReviewKey` meta so the read-only-red filterTransaction lets it
 * through when the run abuts critic-del content.
 */
export function buildCommentEditTr(
  state: EditorState,
  pos: number,
  text: string,
): Transaction | null {
  const node = state.doc.nodeAt(pos);
  if (node?.type.name !== CRITIC_PM_NAMES.comment) return null;
  const body = text.trim();
  if (body === '') return null;
  if (body === String(node.attrs.text ?? '')) return null;
  const tr = state.tr;
  tr.setNodeMarkup(pos, undefined, { ...node.attrs, text: body });
  tr.setMeta(criticReviewKey, { action: 'edit-comment' } satisfies CriticReviewMeta);
  return tr;
}

/**
 * Doc→sidebar navigation target: the FIRST comment atom in the run
 * containing `pos`, or null when `pos` sits outside every run or its run
 * carries no comment (bare highlights and plain suggestions don't navigate —
 * they have no card).
 */
export function findCommentPosForNavigation(doc: PmNode, pos: number): number | null {
  for (const run of collectCriticRuns(doc)) {
    if (pos < run.from || pos >= run.to) continue;
    const comment = run.segments.find((segment) => segment.kind === 'comment');
    return comment ? comment.from : null;
  }
  return null;
}
