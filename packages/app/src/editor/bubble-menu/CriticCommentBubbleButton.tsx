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
import {
  buildCommentWrapTr,
  type CommentRange,
  commentableSelectionRange,
} from '../extensions/critic-comment-compose';
import { getEditorView } from '../utils/get-editor-view';

const POPOVER_OFFSET_PX = 6;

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

  const openCompose = () => {
    const view = getEditorView(editor);
    if (!view) return;
    // Re-validate against LIVE editor state — `valid` closes over the
    // previous render's state (useEditorState updateDelay), same guard as
    // FootnoteBubbleButton's wrapSelection.
    const range = commentableSelectionRange(view.state);
    if (!range) return;
    // Capture NOW — opening the card moves focus into its textarea and the
    // live selection can collapse. Anchor at the selection's end.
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
  };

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
              openCompose();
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
