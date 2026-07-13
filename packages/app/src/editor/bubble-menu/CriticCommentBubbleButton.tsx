/**
 * "Comment on selection" button for the WYSIWYG bubble menu (moved here from
 * the main toolbar per direct user feedback — the affordance belongs in the
 * menu that appears over the selection).
 *
 * Gating rides `commentableSelectionRange` (non-empty TextSelection, single
 * textblock, no overlap with existing critic constructs — see
 * critic-comment-compose.ts) through `useEditorState`, rendering a DISABLED
 * button when the selection doesn't qualify (FootnoteBubbleButton
 * convention). Click captures the selection RANGE immediately (focus moves
 * into the compose textarea, so the live selection can't be trusted
 * afterwards), anchors the CriticCommentPopover at the selection's end, and
 * keeps the captured range mapped through any doc-changing transactions
 * while the card is open. Save re-validates and dispatches ONE local wrap
 * transaction (`buildCommentWrapTr`: criticHighlight mark + criticComment
 * atom, `criticReviewKey` meta, one undo step). Cancel dispatches nothing; a
 * failed re-validation surfaces the popover's subtle inline failure note
 * instead of mutating the doc.
 *
 * A second entry point — ⌥⌘M / Ctrl+Alt+M (`comment-on-selection`) — opens
 * the same card from the keyboard via a capture-phase window listener,
 * active only while this editor is the active doc (`composeEnabled`). The
 * chord claims the keypress only when a live commentable selection exists;
 * otherwise it falls through untouched.
 *
 * Outside-close hazard (the bug this file once shipped): the open-state
 * effect attaches a document `mousedown` closer, and React flushes that
 * effect synchronously for discrete events — so the listener attaches while
 * the opening mousedown is STILL PROPAGATING toward document and receives
 * it, closing the card the instant it opened. `openingEventRef` pins the
 * opening native event; the closer ignores exactly that event.
 *
 * Popover lifecycle quirks specific to living inside the bubble menu:
 *   - The card portals to document.body, so it SURVIVES the menu hiding
 *     (opening the card blurs the editor, which hides the menu). That is why
 *     this component must NOT remount on menu hide — BubbleMenuBar's
 *     `tooltipKey` bump is scoped to the inner <Tooltip> via the
 *     `tooltipKey` prop instead of keying the whole component.
 *   - `composeEnabled` (the bar's active-doc signal) closes the card when
 *     the user switches documents — pooled editors keep their bubble menus
 *     mounted, and a body-portaled card must not linger over another doc.
 */

import { useLingui } from '@lingui/react/macro';
import type { Transaction } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import { useEditorState } from '@tiptap/react';
import { MessageSquarePlus } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  CriticCommentPopover,
  clampPopoverPosition,
  type PopoverPosition,
} from '@/components/editor/CriticCommentPopover';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import {
  buildCommentWrapTr,
  type CommentRange,
  commentableSelectionRange,
} from '../extensions/critic-comment-compose';
import { getEditorView } from '../utils/get-editor-view';
import { isNativeTextControl } from './bubble-menu-state';

const POPOVER_OFFSET_PX = 6;

/**
 * Open the compose card for the CURRENT selection: re-validate against live
 * editor state (React-side `valid` closes over the previous render's state,
 * useEditorState updateDelay — same guard as FootnoteBubbleButton's
 * wrapSelection), capture the range NOW (opening the card moves focus into
 * its textarea and the live selection can collapse), and anchor at the
 * selection's end. Module-scope with explicit params (not a component
 * closure) so both entry points — button mousedown and the ⌥⌘M window
 * listener effect — share it without tripping biome's
 * useExhaustiveDependencies on an unstable helper.
 */
function openComposeFor(
  editor: Editor,
  composeRangeRef: { current: CommentRange | null },
  setComposePosition: (position: PopoverPosition | null) => void,
): void {
  const view = getEditorView(editor);
  if (!view) return;
  const range = commentableSelectionRange(view.state);
  if (!range) return;
  composeRangeRef.current = range;
  let anchor: PopoverPosition;
  try {
    const coords = view.coordsAtPos(range.to);
    anchor = { left: coords.left, top: coords.bottom + POPOVER_OFFSET_PX };
  } catch {
    // jsdom / detached-layout fallback — clamped to the viewport edge.
    anchor = { left: 0, top: 0 };
  }
  setComposePosition(clampPopoverPosition(anchor));
}

export function CriticCommentBubbleButton({
  editor,
  tooltipKey,
  composeEnabled = true,
}: {
  editor: Editor;
  /** BubbleMenuBar's rogue-tooltip remount counter — keys only the Tooltip
   *  subtree so the open compose card survives menu hides. */
  tooltipKey?: number;
  /** False while this editor is not the active document — closes the card. */
  composeEnabled?: boolean;
}): ReactNode {
  const { t } = useLingui();
  // Compose card state. `composePosition` doubles as the open flag; the
  // captured RANGE lives in a ref so transaction-mapping updates don't
  // re-render on every keystroke of a concurrent peer edit.
  const [composePosition, setComposePosition] = useState<PopoverPosition | null>(null);
  const composeRangeRef = useRef<CommentRange | null>(null);
  // The native mousedown that opened the card. The outside-close effect below
  // attaches its document listener while that very event is STILL PROPAGATING
  // toward document (React flushes the effect synchronously for discrete
  // events, and a listener added to an ancestor mid-dispatch still receives
  // the in-flight event) — without this identity guard the card closes the
  // same instant it opens and the button appears dead. Keyboard opens leave
  // it null; there is no in-flight mousedown to ignore on that path.
  const openingEventRef = useRef<Event | null>(null);
  const composeOpen = composePosition !== null;

  // Re-evaluate gating on every transaction so the disabled state tracks
  // selection movement (FootnoteBubbleButton precedent).
  const valid = useEditorState({
    editor,
    selector: (ctx) => commentableSelectionRange(ctx.editor.state) !== null,
  });

  // The popover-lifecycle effects below inline this pair (setState + ref
  // writes are hook-stable; a helper function is not, per biome's
  // useExhaustiveDependencies).
  const closeCompose = () => {
    composeRangeRef.current = null;
    setComposePosition(null);
  };

  // While the card is open: keep the captured range current through any
  // doc-changing transactions (peer edits, agent writes) so Save addresses
  // the text the user selected, wherever it moved.
  useEffect(() => {
    if (!composeOpen) return;
    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      const range = composeRangeRef.current;
      if (!range || !transaction.docChanged) return;
      composeRangeRef.current = {
        from: transaction.mapping.map(range.from, 1),
        to: transaction.mapping.map(range.to, -1),
      };
    };
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
    };
  }, [composeOpen, editor]);

  // Outside-mousedown + Escape close while the card is open.
  useEffect(() => {
    if (!composeOpen) return;
    const close = () => {
      composeRangeRef.current = null;
      setComposePosition(null);
    };
    const onMouseDown = (event: MouseEvent) => {
      // The very mousedown that opened the card — still propagating when
      // this listener attached (see `openingEventRef`). Not an outside click.
      if (event === openingEventRef.current) return;
      const target = event.target;
      if (target instanceof Element && target.closest('[data-ok-critic-popover]')) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [composeOpen]);

  // Leaving the doc invalidates the captured range's meaning — drop the card
  // rather than submit against a surface the user left. (Leaving WYSIWYG
  // unmounts the whole bubble menu, which drops the card structurally.)
  useEffect(() => {
    if (composeOpen && !composeEnabled) {
      composeRangeRef.current = null;
      setComposePosition(null);
    }
  }, [composeOpen, composeEnabled]);

  // ⌥⌘M / Ctrl+Alt+M — keyboard entry to the same compose card, no bubble
  // menu required (capture phase, EditWithAiBubbleButton precedent). Gated
  // on `composeEnabled` so pooled background editors stay quiet. The claim
  // is conditional on a LIVE commentable selection: with nothing commentable
  // the chord falls through unclaimed — no dead preventDefault eating the
  // keypress (AltGr+M layouts keep typing µ), and the palette/other claims
  // stay reachable.
  useEffect(() => {
    if (!composeEnabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!matchesKeyboardShortcut(event, 'comment-on-selection')) return;
      if (isNativeTextControl(event.target)) return;
      const view = getEditorView(editor);
      if (!view || commentableSelectionRange(view.state) === null) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      // No in-flight mousedown on the keyboard path — drop any stale guard.
      openingEventRef.current = null;
      openComposeFor(editor, composeRangeRef, setComposePosition);
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [composeEnabled, editor]);

  /** Save handler — false (card shows its failure note) when the captured
   *  range no longer validates against the CURRENT doc. */
  const submit = (text: string): boolean => {
    const view = getEditorView(editor);
    const range = composeRangeRef.current;
    if (!view || !range) return false;
    const tr = buildCommentWrapTr(view.state, range.from, range.to, text);
    if (!tr) return false;
    view.dispatch(tr);
    return true;
  };

  return (
    <>
      <Tooltip key={tooltipKey}>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="critic-comment-button"
            className="text-accent-foreground/80"
            aria-label={t`Comment on selection`}
            // mousedown + preventDefault keeps DOM focus on ProseMirror so
            // the selection stays visibly painted while the card opens
            // (sibling bubble-button convention; the range is captured on
            // the same gesture regardless).
            onMouseDown={(event) => {
              event.preventDefault();
              openingEventRef.current = event.nativeEvent;
              openComposeFor(editor, composeRangeRef, setComposePosition);
            }}
            disabled={!valid}
          >
            <MessageSquarePlus className="size-3.5" aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={8}>{t`Comment on selection`}</TooltipContent>
      </Tooltip>
      {composePosition && (
        <CriticCommentPopover position={composePosition} onSubmit={submit} onClose={closeCompose} />
      )}
    </>
  );
}
