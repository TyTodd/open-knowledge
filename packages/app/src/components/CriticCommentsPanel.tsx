/**
 * Comments tab for the DocPanel — a vertical scroll of cards, one per
 * `criticComment` atom in the active doc, in document order.
 *
 * Data source is the DOC ITSELF (CriticReviewBadge precedent): the panel
 * reads the active editor's PM doc via the `active-editor` registry and
 * derives cards with `collectCriticCommentCards`; re-scans are debounced off
 * the editor's `transaction` events, with the same attach/reattach dance
 * (editors register late and swap on pool recycles).
 *
 * Each card shows a context line (the paired `{==highlight==}` text, the
 * suggestion-run text for a trailing rationale, or "Whole document" for
 * doc-level notes) above the fully readable comment text, with ✓ resolve /
 * ✗ reject icon buttons top-right. Both dispatch ONE local transaction
 * (`buildCommentRemovalTr`, `criticReviewKey` meta, natively undoable) that
 * removes the tag without ever deleting content; the handlers are distinct
 * so the semantics can diverge later.
 *
 * Clicking a card scrolls the doc to the comment's anchor, parks the caret
 * there, and briefly flashes the range (`.ok-critic-flash`) — the inverse of
 * the doc→sidebar navigation, which arrives here as a focus request
 * (critic-comment-events.ts): switch handled by DocPanel, this panel matches
 * the requested atom to its card, scrolls it into view, and focuses it
 * (visual ring).
 */

import { CRITIC_PM_NAMES } from '@inkeep/open-knowledge-core';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/core';
import { Check, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  type CriticCommentFocusRequest,
  consumePendingCommentFocusRequest,
  subscribeToCommentFocusRequests,
} from '@/components/critic-comment-events';
import { Button } from '@/components/ui/button';
import {
  Panel,
  PanelBody,
  PanelCount,
  PanelEmpty,
  PanelHeader,
  PanelTitle,
} from '@/components/ui/panel';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { getEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import {
  buildCommentRemovalTr,
  type CommentRemovalAction,
  type CriticCommentCard,
  collectCriticCommentCards,
} from '@/editor/extensions/critic-comment-cards';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { cn } from '@/lib/utils';

const RESCAN_DEBOUNCE_MS = 250;
const FLASH_MS = 1200;

/** The registered editor for `docName`, but only once its view is mounted. */
function liveEditor(docName: string): Editor | null {
  const editor = getEditorForDoc(docName);
  if (!editor || editor.isDestroyed || !getEditorView(editor)) return null;
  return editor;
}

function scanCards(docName: string): CriticCommentCard[] {
  const editor = liveEditor(docName);
  return editor ? collectCriticCommentCards(editor.state.doc) : [];
}

/** The card matching a doc-click focus request: exact atom pos first, then
 *  any card whose run contains the position. */
function matchCard(cards: readonly CriticCommentCard[], pos: number): CriticCommentCard | null {
  return (
    cards.find((card) => card.pos === pos) ??
    cards.find((card) => pos >= card.runFrom && pos < card.runTo) ??
    null
  );
}

/** Briefly flash the DOM element rendering doc position `pos` (guarded for
 *  jsdom, which implements neither layout nor animations). */
function flashRangeAt(editor: Editor, pos: number): void {
  const view = getEditorView(editor);
  if (!view) return;
  let dom: ReturnType<typeof view.domAtPos>;
  try {
    dom = view.domAtPos(pos);
  } catch {
    return;
  }
  const element = dom.node instanceof Element ? dom.node : dom.node.parentElement;
  if (!element) return;
  element.scrollIntoView?.({ block: 'center' });
  element.classList.add('ok-critic-flash');
  setTimeout(() => element.classList.remove('ok-critic-flash'), FLASH_MS);
}

export function CriticCommentsPanel({ docName }: { docName: string }) {
  const { t } = useLingui();
  const [cards, setCards] = useState<CriticCommentCard[]>(() => scanCards(docName));
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  // Doc subscription — debounced re-scan on transactions, re-attach on
  // registry swaps (CriticReviewBadge's exact dance).
  useEffect(() => {
    let attached: Editor | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const rescan = () => {
      setCards(scanCards(docName));
    };
    const scheduleRescan = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        rescan();
      }, RESCAN_DEBOUNCE_MS);
    };
    const detach = () => {
      if (!attached) return;
      attached.off('transaction', scheduleRescan);
      attached = null;
    };
    const attach = () => {
      const editor = getEditorForDoc(docName);
      if (editor === attached) return;
      detach();
      if (!editor || editor.isDestroyed) return;
      attached = editor;
      editor.on('transaction', scheduleRescan);
    };

    attach();
    rescan();
    const unsubscribe = subscribeEditorRegistry(() => {
      attach();
      rescan();
    });
    return () => {
      unsubscribe();
      detach();
      if (timer) clearTimeout(timer);
    };
  }, [docName]);

  // Doc→sidebar focus requests: pending one consumed on mount (the click
  // that raised it usually also opened this tab), live ones by subscription.
  useEffect(() => {
    const applyRequest = (request: CriticCommentFocusRequest) => {
      if (request.docName !== docName) return;
      // Scan fresh — the request's position addresses the CURRENT doc, and
      // the debounced card state may lag a beat behind it.
      const fresh = scanCards(docName);
      setCards(fresh);
      const card = matchCard(fresh, request.pos);
      setFocusedKey(card ? card.key : null);
    };
    const pending = consumePendingCommentFocusRequest();
    if (pending) applyRequest(pending);
    return subscribeToCommentFocusRequests(applyRequest);
  }, [docName]);

  // Keep the focused card visible (both on doc-click focus and card click).
  // Attribute scan instead of a selector: keys embed user comment text,
  // which no amount of escaping makes a comfortable selector literal.
  useEffect(() => {
    if (focusedKey === null) return;
    const items = listRef.current?.querySelectorAll<HTMLElement>('[data-comment-key]') ?? [];
    for (const item of items) {
      if (item.getAttribute('data-comment-key') === focusedKey) {
        item.scrollIntoView?.({ block: 'nearest' });
        break;
      }
    }
  }, [focusedKey]);

  /** Card click — scroll the doc to the comment's anchor and flash it. */
  const jumpToCard = (card: CriticCommentCard) => {
    setFocusedKey(card.key);
    const editor = liveEditor(docName);
    if (!editor) return;
    const view = getEditorView(editor);
    if (!view) return;
    // Re-validate: the card may be a beat stale (debounced scan).
    const node = view.state.doc.nodeAt(card.pos);
    if (node?.type.name !== CRITIC_PM_NAMES.comment) return;
    // Park the caret at the run start (CriticReviewBadge's jump precedent —
    // collapsed, so the bubble menu stays closed) and flash the anchor.
    editor.commands.setTextSelection(card.runFrom);
    flashRangeAt(editor, card.runFrom);
  };

  const dispatchRemoval = (card: CriticCommentCard, action: CommentRemovalAction) => {
    const editor = liveEditor(docName);
    if (!editor) return;
    const view = getEditorView(editor);
    if (!view) return;
    // Re-validate identity, not just node type — a peer edit may have moved
    // a DIFFERENT comment onto this position since the last scan.
    const node = view.state.doc.nodeAt(card.pos);
    if (
      node?.type.name !== CRITIC_PM_NAMES.comment ||
      String(node.attrs.text ?? '') !== card.text
    ) {
      setCards(scanCards(docName));
      return;
    }
    const tr = buildCommentRemovalTr(view.state, card.pos, action);
    if (!tr) return;
    view.dispatch(tr);
    // Immediate re-scan so the card leaves without waiting for the debounce.
    setCards(scanCards(docName));
  };

  return (
    <Panel aria-label={t`Comments`} data-testid="critic-comments-panel">
      <PanelHeader>
        <PanelTitle>
          <Trans>Comments</Trans>
        </PanelTitle>
        {cards.length > 0 && <PanelCount data-testid="comments-count">{cards.length}</PanelCount>}
      </PanelHeader>
      <PanelBody>
        {cards.length === 0 ? (
          <PanelEmpty>
            <Trans>No comments in this document.</Trans>
          </PanelEmpty>
        ) : (
          <ul ref={listRef} className="flex flex-col gap-2">
            {cards.map((card) => {
              const focused = card.key === focusedKey;
              return (
                <li
                  key={card.key}
                  data-comment-key={card.key}
                  data-testid="critic-comment-card"
                  data-focused={focused ? 'true' : undefined}
                  className={cn(
                    'relative rounded-md border border-border bg-card',
                    focused && 'ring-2 ring-ring',
                  )}
                >
                  {/* Resolve / reject sit OUTSIDE the jump button (nested
                      interactive elements are invalid HTML). */}
                  <div className="absolute top-1.5 right-1.5 flex items-center gap-0.5">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          className="text-emerald-600 hover:text-emerald-600 dark:text-emerald-400"
                          aria-label={t`Resolve comment`}
                          data-testid="comment-resolve-button"
                          onClick={() => dispatchRemoval(card, 'resolve-comment')}
                        >
                          <Check className="size-3.5" aria-hidden="true" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        <Trans>Resolve comment</Trans>
                      </TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          className="text-red-600 hover:text-red-600 dark:text-red-400"
                          aria-label={t`Reject comment`}
                          data-testid="comment-reject-button"
                          onClick={() => dispatchRemoval(card, 'reject-comment')}
                        >
                          <X className="size-3.5" aria-hidden="true" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        <Trans>Reject comment</Trans>
                      </TooltipContent>
                    </Tooltip>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    aria-label={t`Go to comment in document`}
                    data-testid="comment-jump-button"
                    onClick={() => jumpToCard(card)}
                    className="flex h-auto w-full flex-col items-start gap-1 rounded-md px-2.5 py-2 pr-16 text-left whitespace-normal"
                  >
                    <span
                      className="line-clamp-2 min-w-0 text-[11px] text-muted-foreground"
                      data-testid="comment-context"
                    >
                      {card.contextKind === 'document' ? (
                        <Trans>Whole document</Trans>
                      ) : card.contextKind === 'suggestion' ? (
                        <Trans>On suggestion: “{card.contextText}”</Trans>
                      ) : (
                        <>“{card.contextText}”</>
                      )}
                    </span>
                    <span
                      className="min-w-0 whitespace-pre-wrap text-xs text-foreground"
                      data-testid="comment-text"
                    >
                      {card.text}
                    </span>
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </PanelBody>
    </Panel>
  );
}
