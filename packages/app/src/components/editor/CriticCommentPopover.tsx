/**
 * Compose card for new `criticComment` atoms (`{>>text<<}` in the .md) —
 * empty textarea + Save/Cancel for the bubble menu's comment-on-selection
 * affordance (`CriticCommentBubbleButton`). Nothing is inserted until Save;
 * `onSubmit` returns false when the captured range no longer validates,
 * surfacing a subtle inline failure note instead of dispatching.
 *
 * (The former view mode — the click-to-read card — is retired: existing
 * comments read and resolve in the doc panel's Comments tab,
 * CriticCommentsPanel.)
 *
 * Presentation shell adapted from the retired sidecar AnnotationPopover:
 * portal to document.body (escapes the editor's grid/overflow), fixed
 * positioning from the owner's clamped coords, mousedown stopPropagation so
 * clicks never reach PM / the interaction layer, and no `data-mark-id` /
 * `data-node-id` (the interaction layer's delegation namespace).
 */

import { Trans, useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../ui/button';
import { Textarea } from '../ui/textarea';

export interface PopoverPosition {
  left: number;
  top: number;
}

/** w-72, mirrored by owners for viewport clamping. */
export const POPOVER_WIDTH_PX = 288;

/** Clamp an anchor point so the card stays inside the viewport. */
export function clampPopoverPosition(position: PopoverPosition): PopoverPosition {
  return {
    left: Math.max(8, Math.min(position.left, window.innerWidth - POPOVER_WIDTH_PX - 8)),
    top: Math.max(8, Math.min(position.top, window.innerHeight - 160)),
  };
}

interface CriticCommentPopoverProps {
  position: PopoverPosition;
  /** Anchor the drafted comment. Returns false when the captured selection
   *  no longer validates — the card stays open and shows a failure note. */
  onSubmit: (text: string) => boolean;
  onClose: () => void;
}

export function CriticCommentPopover({ position, onSubmit, onClose }: CriticCommentPopoverProps) {
  const { t } = useLingui();
  const [draft, setDraft] = useState('');
  const [submitFailed, setSubmitFailed] = useState(false);
  const body = draft.trim();

  const submitCompose = () => {
    if (body === '') return;
    if (onSubmit(body)) {
      setDraft('');
      onClose();
    } else {
      // Subtle failure state: the captured range stopped validating (peer
      // edit, block split, critic overlap). Keep the draft so nothing is
      // lost; the user can cancel or reselect.
      setSubmitFailed(true);
    }
  };

  return createPortal(
    <div
      role="dialog"
      aria-label={t`New comment`}
      data-ok-critic-popover=""
      className="fixed z-50 w-72 max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-popover p-3 text-popover-foreground text-sm shadow-md"
      style={{ left: position.left, top: position.top }}
      // Keep interaction-layer / PM selection handling out of the card.
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div className="flex flex-col gap-2" data-testid="critic-compose-card">
        <Textarea
          aria-label={t`Comment`}
          placeholder={t`Comment`}
          className="min-h-9 text-xs"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          // ⌘/Ctrl+Enter saves without leaving the keyboard (the modifier
          // keeps a bare Enter free for newlines in the note body).
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              submitCompose();
            }
          }}
          data-testid="critic-compose-input"
          // The card only opens from an explicit bubble-menu click on a
          // captured selection — focus lands where the user is about to
          // type (PageHeaderWidgets precedent).
          autoFocus
        />
        {submitFailed && (
          <p className="text-destructive text-xs" data-testid="critic-compose-error">
            <Trans>The selected text changed — reselect and try again.</Trans>
          </p>
        )}
        <div className="flex items-center justify-end gap-1">
          <Button variant="ghost" size="sm" onClick={onClose} data-testid="critic-compose-cancel">
            <Trans>Cancel</Trans>
          </Button>
          <Button
            size="sm"
            disabled={body === ''}
            onClick={submitCompose}
            data-testid="critic-compose-save"
          >
            <Trans>Save</Trans>
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
