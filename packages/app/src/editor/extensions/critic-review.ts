/**
 * criticReviewPlugin — the review substrate for CriticMarkup constructs living
 * IN the doc (schema marks/atoms from core's critic-marks.ts, styled via the
 * `data-critic-*` hooks in globals.css).
 *
 * Two responsibilities (the inline ✓/✗ widget was RETIRED — suggestions now
 * review from the doc panel's Comments tab as cards, alongside comments; see
 * critic-suggestion-cards.ts + CriticCommentsPanel):
 *
 * 1. Read-only red — `filterTransaction` rejects LOCAL doc-changing
 *    transactions whose replaced ranges strictly overlap criticDel-marked
 *    text (boundaries stay editable: typing just before/after red is fine;
 *    so is deleting a whole `criticComment` atom, which is a resolve gesture
 *    — atoms are never in the del range set). Exemptions:
 *      - y-sync transactions (`ySyncPluginKey` meta) — remote peers, agent
 *        writes, y-undo-manager replays; blocking any would desync PM from Y.
 *      - our own accept/reject + comment transforms (`criticReviewKey` meta).
 *      - prosemirror-history replays (`'history$'` meta) — collab editors
 *        undo through the Y undo manager (arrives as y-sync), but plain
 *        editors (tests, future non-collab mounts) undo through PM history.
 *
 * 2. State — runs + del ranges recomputed on every doc-changing transaction
 *    (O(inline nodes), see critic-runs.ts). Selection-only transactions keep
 *    the previous state untouched, so IME composition never sees a rebuild.
 *    The sidebar's accept/reject reads `runs` here (via `dispatchCriticAction`)
 *    to resolve a card's run identity to the live run before applying.
 */

import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { type EditorState, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import {
  applyAcceptRun,
  applyRejectRun,
  type CriticRun,
  collectCriticDelRanges,
  collectCriticRuns,
} from './critic-runs';

export interface CriticReviewState {
  runs: CriticRun[];
  /** criticDel-marked text ranges — the ranges local edits must not touch. */
  delRanges: { from: number; to: number }[];
}

export const criticReviewKey = new PluginKey<CriticReviewState>('criticReview');

/** Meta payload carried by critic review-transform transactions — the
 *  accept/reject transforms dispatched from the Comments tab
 *  (`dispatchCriticAction` here + the suggestion-card buttons), the comment
 *  removal transforms in critic-comment-cards.ts (CriticCommentsPanel
 *  dispatches), and the compose wrap in critic-comment-compose.ts. */
export interface CriticReviewMeta {
  action:
    | 'accept'
    | 'reject'
    | 'resolve-comment'
    | 'reject-comment'
    | 'add-comment'
    | 'edit-comment';
}

/** Minimal view surface the accept/reject dispatch needs — keeps it testable. */
interface ControlsView {
  state: EditorState;
  dispatch: (tr: Transaction) => void;
}

/**
 * Dispatch the accept/reject transform for the run currently at
 * [`locator.from`, `locator.to`]. Re-reads plugin state at call time: the
 * plugin rebuilds runs on every doc change, so the same-position run in
 * current state is the live one — its SEGMENTS may have shifted since the
 * caller captured the range (e.g. green text grew in place), which is why the
 * locator is only used as an identity probe. Returns false when no run sits at
 * that range anymore (stale card — the caller's re-scan fixes the UI).
 */
export function dispatchCriticAction(
  view: ControlsView,
  locator: { from: number; to: number },
  action: 'accept' | 'reject',
): boolean {
  const pluginState = criticReviewKey.getState(view.state);
  const target = pluginState?.runs.find((r) => r.from === locator.from && r.to === locator.to);
  if (!target) return false;
  const tr = view.state.tr;
  if (action === 'accept') applyAcceptRun(tr, target);
  else applyRejectRun(tr, target);
  tr.setMeta(criticReviewKey, { action } satisfies CriticReviewMeta);
  view.dispatch(tr);
  return true;
}

function buildState(doc: PmNode): CriticReviewState {
  const runs = collectCriticRuns(doc);
  return { runs, delRanges: collectCriticDelRanges(runs) };
}

export function criticReviewPlugin(): Plugin<CriticReviewState> {
  return new Plugin<CriticReviewState>({
    key: criticReviewKey,
    state: {
      init: (_config, state) => buildState(state.doc),
      apply(tr, prev) {
        // Selection-only transactions keep the previous state — no rebuild
        // mid-IME-composition.
        if (!tr.docChanged) return prev;
        return buildState(tr.doc);
      },
    },
    /**
     * Read-only red. Strict-overlap test (stepFrom < to && stepTo > from) so
     * boundary edits pass; only content-replacing steps produce StepMap
     * ranges, so mark toggles (bold across red) pass untouched. Guarded
     * ranges are carried forward through each step's map because later steps
     * address the doc as of their turn (same walk the retired
     * annotation-decoration filter used).
     */
    filterTransaction(tr, state) {
      if (!tr.docChanged) return true;
      if (tr.getMeta(ySyncPluginKey)) return true;
      if (tr.getMeta(criticReviewKey)) return true;
      if (tr.getMeta('history$')) return true;
      const pluginState = criticReviewKey.getState(state);
      if (!pluginState || pluginState.delRanges.length === 0) return true;
      let guarded = pluginState.delRanges;
      for (let i = 0; i < tr.steps.length; i++) {
        const map = tr.mapping.maps[i];
        if (!map) continue;
        let blocked = false;
        map.forEach((fromA, toA) => {
          for (const range of guarded) {
            if (fromA < range.to && toA > range.from) blocked = true;
          }
        });
        if (blocked) return false;
        if (i < tr.steps.length - 1) {
          guarded = guarded.map((range) => ({
            from: map.map(range.from),
            to: map.map(range.to, -1),
          }));
        }
      }
      return true;
    },
  });
}

/**
 * TipTap wrapper — registered once in the app's `sharedExtensions`
 * (extensions/shared.ts). Stateless per-editor: everything derives from the
 * doc, so editor pooling needs no keying.
 */
export const CriticReview = Extension.create({
  name: 'criticReview',

  addProseMirrorPlugins() {
    return [criticReviewPlugin()];
  },
});
