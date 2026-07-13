/**
 * criticReviewPlugin — the review surface for CriticMarkup constructs living
 * IN the doc (schema marks/atoms from core's critic-marks.ts, styled via the
 * `data-critic-*` hooks in globals.css).
 *
 * Three responsibilities:
 *
 * 1. Inline ✓/✗ controls — a widget decoration after each SUGGESTION run
 *    (`collectCriticRuns` + `runHasInlineControls`): ✓ accepts, ✗ rejects,
 *    both as ONE local transaction built by `applyAcceptRun` /
 *    `applyRejectRun` and tagged with `criticReviewKey` meta so the
 *    read-only-red filter below lets them through. Local transactions ride
 *    the normal Yjs binding (peers converge) and the normal undo stack (one
 *    undo restores the run). The widget DOM is salvaged from the retired
 *    sidecar suggestion widget (same button shapes, aria-labels, stopEvent
 *    isolation) minus its REST wiring.
 *
 *    COMMENT runs (comment-only and highlight+comment pairs) get NO inline
 *    controls: comments review in the doc panel's Comments tab
 *    (CriticCommentsPanel) — the doc shows only the highlight. Suggestion
 *    runs keep their controls even when a rationale comment atom trails the
 *    sub pair, and bare highlight runs (no comment) keep theirs too — they
 *    have no sidebar card to review from.
 *
 * 2. Read-only red — `filterTransaction` rejects LOCAL doc-changing
 *    transactions whose replaced ranges strictly overlap criticDel-marked
 *    text (boundaries stay editable: typing just before/after red is fine;
 *    so is deleting a whole `criticComment` atom, which is a resolve gesture
 *    — atoms are never in the del range set). Exemptions:
 *      - y-sync transactions (`ySyncPluginKey` meta) — remote peers, agent
 *        writes, y-undo-manager replays; blocking any would desync PM from Y.
 *      - our own ✓/✗ + comment transforms (`criticReviewKey` meta).
 *      - prosemirror-history replays (`'history$'` meta) — collab editors
 *        undo through the Y undo manager (arrives as y-sync), but plain
 *        editors (tests, future non-collab mounts) undo through PM history.
 *
 * 3. State — runs + del ranges recomputed on every doc-changing transaction
 *    (O(inline nodes), see critic-runs.ts). Selection-only transactions keep
 *    the previous state untouched, so IME composition never sees a rebuild.
 *    Widget keys are position-derived; PM re-mints the tiny button row when
 *    a run moves and reuses the DOM otherwise.
 */

import { t } from '@lingui/core/macro';
import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { type EditorState, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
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
  decorations: DecorationSet;
}

export const criticReviewKey = new PluginKey<CriticReviewState>('criticReview');

/** Meta payload carried by critic review-transform transactions — the ✓/✗
 *  transforms here, the comment removal transforms in
 *  critic-comment-cards.ts (CriticCommentsPanel dispatches), and the compose
 *  wrap in critic-comment-compose.ts. */
export interface CriticReviewMeta {
  action: 'accept' | 'reject' | 'resolve-comment' | 'reject-comment' | 'add-comment';
}

/**
 * True when `run` reviews via the inline ✓/✗ widget. Suggestion runs (any
 * add/del half, including sub pairs with a trailing rationale comment atom)
 * and bare highlight runs do; comment-carrying runs WITHOUT suggestion
 * halves (comment-only, highlight+comment) do not — those review from the
 * Comments sidebar and render as plain highlighting in the doc.
 */
export function runHasInlineControls(run: CriticRun): boolean {
  const hasSuggestion = run.segments.some(
    (segment) => segment.kind === 'add' || segment.kind === 'del',
  );
  const hasComment = run.segments.some((segment) => segment.kind === 'comment');
  return hasSuggestion || !hasComment;
}

/** Minimal view surface the controls need — keeps the widget testable. */
interface ControlsView {
  state: EditorState;
  dispatch: (tr: Transaction) => void;
}

/**
 * Dispatch the accept/reject transform for the run currently at
 * [`run.from`, `run.to`]. Re-reads plugin state at click time: the plugin
 * rebuilds runs on every doc change, and the widget for a moved run is
 * re-minted (position-derived key), so a same-position run in current state
 * is the live one — its SEGMENTS may have changed since the widget was built
 * (e.g. green text grew in place), which is why the captured `run` object is
 * only used as an identity probe.
 */
export function dispatchCriticAction(
  view: ControlsView,
  run: CriticRun,
  action: 'accept' | 'reject',
): boolean {
  const pluginState = criticReviewKey.getState(view.state);
  const target = pluginState?.runs.find((r) => r.from === run.from && r.to === run.to);
  if (!target) return false;
  const tr = view.state.tr;
  if (action === 'accept') applyAcceptRun(tr, target);
  else applyRejectRun(tr, target);
  tr.setMeta(criticReviewKey, { action } satisfies CriticReviewMeta);
  view.dispatch(tr);
  return true;
}

/**
 * Build the inline ✓/✗ controls row for one run. Exported for DOM tests;
 * production callers go through the widget decorations below. DOM shape and
 * event isolation are carried over from the retired sidecar widget
 * (annotation-suggest-widget.ts): non-editable island, stopPropagation on
 * mousedown/click so the interaction layer and PM selection never see
 * row-origin gestures (PM itself is already excluded via widget stopEvent).
 */
export function buildCriticControls(view: ControlsView, run: CriticRun): HTMLElement {
  const row = document.createElement('span');
  row.className = 'ok-critic-controls';
  row.setAttribute('contenteditable', 'false');

  const wireButton = (
    className: string,
    glyph: string,
    label: string,
    action: 'accept' | 'reject',
  ) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = glyph;
    button.setAttribute('aria-label', label);
    button.title = label;
    button.addEventListener('click', () => dispatchCriticAction(view, run, action));
    row.appendChild(button);
  };
  wireButton('ok-critic-accept', '✓', t`Accept suggestion`, 'accept');
  wireButton('ok-critic-reject', '✗', t`Reject suggestion`, 'reject');

  for (const type of ['mousedown', 'click'] as const) {
    row.addEventListener(type, (event) => event.stopPropagation());
  }
  return row;
}

function buildState(doc: PmNode): CriticReviewState {
  const runs = collectCriticRuns(doc);
  const decorations = DecorationSet.create(
    doc,
    runs.filter(runHasInlineControls).map((run) =>
      Decoration.widget(run.to, (view) => buildCriticControls(view as ControlsView, run), {
        side: 1,
        // Position-derived key: PM reuses the row DOM while the run stays
        // put and re-mints it when the run moves/resizes. No focusable
        // content lives inside (buttons only), so re-minting is cheap and
        // never disturbs the caret.
        key: `critic-run-${run.from}-${run.to}`,
        // Events inside the row must not reach PM's own handling
        // (selection, drag, keymaps) — the row wires its own listeners.
        stopEvent: () => true,
      }),
    ),
  );
  return { runs, delRanges: collectCriticDelRanges(runs), decorations };
}

export function criticReviewPlugin(): Plugin<CriticReviewState> {
  return new Plugin<CriticReviewState>({
    key: criticReviewKey,
    state: {
      init: (_config, state) => buildState(state.doc),
      apply(tr, prev) {
        // Selection-only transactions keep the previous state — no rebuild
        // mid-IME-composition, no widget churn while merely clicking around.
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
    props: {
      decorations(state) {
        return criticReviewKey.getState(state)?.decorations ?? DecorationSet.empty;
      },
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
