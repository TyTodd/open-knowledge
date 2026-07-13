/**
 * critic-suggestion-cards — the pure PM layer under the doc panel's Comments
 * tab suggestion cards (CriticCommentsPanel renders/dispatches, this module
 * computes). The Google-Docs-style companion to critic-comment-cards.ts: one
 * card per SUGGESTION run (a run carrying an `add` / `del` half), describing
 * the proposed change as a diff.
 *
 * A run's shape → card kind:
 *   - `del` only            → `delete`   (propose removing `deletedText`)
 *   - `add` only            → `insert`   (propose adding `addedText`)
 *   - `del` + `add`         → `replace`  (substitution `{~~old~>new~~}`)
 * A trailing rationale `{>>note<<}` in the same run is folded in as
 * `rationale` (those comment atoms are excluded from the comment-card list —
 * see critic-comment-cards.ts — so each run yields exactly one card).
 *
 * Accept/reject are NOT built here: the panel dispatches them through
 * `dispatchCriticAction` (critic-review.ts), which resolves the card's
 * [runFrom, runTo] identity to the live run in plugin state and applies
 * `applyAcceptRun` / `applyRejectRun` — the same transforms the retired inline
 * ✓/✗ widget used. Card identity (position + diff text) addresses the doc AS
 * OF the scan; the panel re-scans on doc-changing transactions and the
 * dispatch re-validates the run before mutating.
 */

import { CRITIC_PM_NAMES } from '@inkeep/open-knowledge-core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { type CriticRun, collectCriticRuns } from './critic-runs';

export type SuggestionKind = 'insert' | 'delete' | 'replace';

export interface SuggestionCard {
  /** Bounds of the owning run — the accept/reject identity + jump target. */
  runFrom: number;
  runTo: number;
  kind: SuggestionKind;
  /** criticDel text ('' when the run only adds). */
  deletedText: string;
  /** criticAdd text ('' when the run only deletes). */
  addedText: string;
  /** Trailing rationale comment(s) in the run, or null. */
  rationale: string | null;
  /** Stable-enough identity for card↔run matching across re-scans. */
  key: string;
}

/** A run proposes a change when it carries an add or del half. */
function runHasSuggestion(run: CriticRun): boolean {
  return run.segments.some((segment) => segment.kind === 'add' || segment.kind === 'del');
}

/** Concatenated `text` of every `criticComment` atom inside the run, or null. */
function rationaleFor(doc: PmNode, run: CriticRun): string | null {
  const notes: string[] = [];
  doc.nodesBetween(run.from, run.to, (node) => {
    if (node.type.name === CRITIC_PM_NAMES.comment) {
      const text = String(node.attrs.text ?? '');
      if (text) notes.push(text);
      return false;
    }
    return true;
  });
  return notes.length > 0 ? notes.join('\n') : null;
}

/**
 * One card per suggestion run, in document order. O(inline nodes) via
 * `collectCriticRuns` — cheap enough to re-run per doc-changing transaction
 * (debounced by the panel, same budget as the comment cards).
 */
export function collectCriticSuggestionCards(doc: PmNode): SuggestionCard[] {
  const cards: SuggestionCard[] = [];
  for (const run of collectCriticRuns(doc)) {
    if (!runHasSuggestion(run)) continue;
    let deletedText = '';
    let addedText = '';
    for (const segment of run.segments) {
      if (segment.kind === 'del') deletedText += doc.textBetween(segment.from, segment.to, ' ');
      else if (segment.kind === 'add') addedText += doc.textBetween(segment.from, segment.to, ' ');
    }
    const kind: SuggestionKind =
      deletedText && addedText ? 'replace' : addedText ? 'insert' : 'delete';
    cards.push({
      runFrom: run.from,
      runTo: run.to,
      kind,
      deletedText,
      addedText,
      rationale: rationaleFor(doc, run),
      key: `${run.from}:${run.to}:${kind}:${deletedText}→${addedText}`,
    });
  }
  return cards;
}

/**
 * Doc→sidebar navigation target for a suggestion click: `run.from` (a position
 * inside the card's run, which CriticCommentsPanel matches by run containment)
 * when `pos` sits in a run proposing a change, else null (bare highlights,
 * comment-only runs, and non-critic text have no suggestion card). The
 * add/del companion to `findCommentPosForNavigation` in critic-comment-cards.
 */
export function findSuggestionPosForNavigation(doc: PmNode, pos: number): number | null {
  for (const run of collectCriticRuns(doc)) {
    if (pos < run.from || pos >= run.to) continue;
    return runHasSuggestion(run) ? run.from : null;
  }
  return null;
}
