/**
 * Comments tab for the DocPanel — a vertical scroll of review cards in
 * document order. Two card kinds share the list:
 *   - SUGGESTION cards (one per add/del run) — a Google-Docs-style diff
 *     ("Replace: old" / "Add: new") with ✓ accept / ✗ reject. Replaces the
 *     retired inline ✓/✗ widget.
 *   - COMMENT cards (one per non-suggestion `criticComment` atom) — the
 *     context line + comment text with ✓ resolve / ✗ reject.
 *
 * Data source is the DOC ITSELF (CriticReviewBadge precedent): the panel reads
 * the active editor's PM doc via the `active-editor` registry and derives
 * cards with `collectCriticSuggestionCards` + `collectCriticCommentCards`;
 * re-scans are debounced off the editor's `transaction` events, with the
 * attach/reattach dance (editors register late and swap on pool recycles).
 *
 * Every action is ONE local transaction (Yjs-synced, natively undoable):
 * accept/reject route through `dispatchCriticAction` (resolves the card's
 * [runFrom, runTo] to the live run in plugin state); comment resolve/reject
 * through `buildCommentRemovalTr`. Clicking a card scrolls the doc to its
 * anchor, parks the caret there, and flashes the range (`.ok-critic-flash`).
 * Doc→sidebar focus requests (comment clicks) arrive via
 * critic-comment-events and focus the matching comment card.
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
import { dispatchCriticAction } from '@/editor/extensions/critic-review';
import {
  collectCriticSuggestionCards,
  type SuggestionCard,
} from '@/editor/extensions/critic-suggestion-cards';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { cn } from '@/lib/utils';

const RESCAN_DEBOUNCE_MS = 250;
const FLASH_MS = 1200;

/** The two card kinds, unified for a single position-sorted review list. */
type ReviewItem =
  | { type: 'suggestion'; sortPos: number; card: SuggestionCard }
  | { type: 'comment'; sortPos: number; card: CriticCommentCard };

/** The registered editor for `docName`, but only once its view is mounted. */
function liveEditor(docName: string): Editor | null {
  const editor = getEditorForDoc(docName);
  if (!editor || editor.isDestroyed || !getEditorView(editor)) return null;
  return editor;
}

/** Suggestion + comment cards, merged and sorted by document position. */
function scanReview(docName: string): ReviewItem[] {
  const editor = liveEditor(docName);
  if (!editor) return [];
  const doc = editor.state.doc;
  const items: ReviewItem[] = [
    ...collectCriticSuggestionCards(doc).map(
      (card): ReviewItem => ({ type: 'suggestion', sortPos: card.runFrom, card }),
    ),
    ...collectCriticCommentCards(doc).map(
      (card): ReviewItem => ({ type: 'comment', sortPos: card.pos, card }),
    ),
  ];
  return items.sort((a, b) => a.sortPos - b.sortPos);
}

/** The comment card matching a doc-click focus request: exact atom pos first,
 *  then any card whose run contains the position. */
function matchComment(items: readonly ReviewItem[], pos: number): CriticCommentCard | null {
  const comments = items.filter((item) => item.type === 'comment').map((item) => item.card);
  return (
    comments.find((card) => card.pos === pos) ??
    comments.find((card) => pos >= card.runFrom && pos < card.runTo) ??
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
  const [items, setItems] = useState<ReviewItem[]>(() => scanReview(docName));
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  // Doc subscription — debounced re-scan on transactions, re-attach on
  // registry swaps (CriticReviewBadge's exact dance).
  useEffect(() => {
    let attached: Editor | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const rescan = () => {
      setItems(scanReview(docName));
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
      // the debounced item state may lag a beat behind it.
      const fresh = scanReview(docName);
      setItems(fresh);
      const card = matchComment(fresh, request.pos);
      setFocusedKey(card ? card.key : null);
    };
    const pending = consumePendingCommentFocusRequest();
    if (pending) applyRequest(pending);
    return subscribeToCommentFocusRequests(applyRequest);
  }, [docName]);

  // Keep the focused card visible (both on doc-click focus and card click).
  useEffect(() => {
    if (focusedKey === null) return;
    const els = listRef.current?.querySelectorAll<HTMLElement>('[data-review-key]') ?? [];
    for (const el of els) {
      if (el.getAttribute('data-review-key') === focusedKey) {
        el.scrollIntoView?.({ block: 'nearest' });
        break;
      }
    }
  }, [focusedKey]);

  /** Park the caret at `pos` (collapsed — no bubble menu) and flash it. */
  const jumpTo = (key: string, pos: number) => {
    setFocusedKey(key);
    const editor = liveEditor(docName);
    if (!editor) return;
    editor.commands.setTextSelection(pos);
    flashRangeAt(editor, pos);
  };

  const dispatchSuggestion = (card: SuggestionCard, action: 'accept' | 'reject') => {
    const editor = liveEditor(docName);
    if (!editor) return;
    const view = getEditorView(editor);
    if (!view) return;
    // dispatchCriticAction re-validates the run at [runFrom, runTo] against
    // live plugin state (false when a peer edit moved it) and applies the
    // accept/reject transform; re-scan either way so the card leaves.
    dispatchCriticAction(view, { from: card.runFrom, to: card.runTo }, action);
    setItems(scanReview(docName));
  };

  const dispatchRemoval = (card: CriticCommentCard, action: CommentRemovalAction) => {
    const editor = liveEditor(docName);
    if (!editor) return;
    const view = getEditorView(editor);
    if (!view) return;
    // Re-validate identity, not just node type — a peer edit may have moved a
    // DIFFERENT comment onto this position since the last scan.
    const node = view.state.doc.nodeAt(card.pos);
    if (
      node?.type.name !== CRITIC_PM_NAMES.comment ||
      String(node.attrs.text ?? '') !== card.text
    ) {
      setItems(scanReview(docName));
      return;
    }
    const tr = buildCommentRemovalTr(view.state, card.pos, action);
    if (!tr) return;
    view.dispatch(tr);
    setItems(scanReview(docName));
  };

  return (
    <Panel aria-label={t`Comments`} data-testid="critic-comments-panel">
      <PanelHeader>
        <PanelTitle>
          <Trans>Comments</Trans>
        </PanelTitle>
        {items.length > 0 && <PanelCount data-testid="comments-count">{items.length}</PanelCount>}
      </PanelHeader>
      <PanelBody>
        {items.length === 0 ? (
          <PanelEmpty>
            <Trans>No suggestions or comments in this document.</Trans>
          </PanelEmpty>
        ) : (
          <ul ref={listRef} className="flex flex-col gap-2">
            {items.map((item) =>
              item.type === 'suggestion' ? (
                <SuggestionReviewCard
                  key={item.card.key}
                  card={item.card}
                  focused={item.card.key === focusedKey}
                  onAccept={() => dispatchSuggestion(item.card, 'accept')}
                  onReject={() => dispatchSuggestion(item.card, 'reject')}
                  onJump={() => jumpTo(item.card.key, item.card.runFrom)}
                />
              ) : (
                <CommentReviewCard
                  key={item.card.key}
                  card={item.card}
                  focused={item.card.key === focusedKey}
                  onResolve={() => dispatchRemoval(item.card, 'resolve-comment')}
                  onReject={() => dispatchRemoval(item.card, 'reject-comment')}
                  onJump={() => jumpTo(item.card.key, item.card.runFrom)}
                />
              ),
            )}
          </ul>
        )}
      </PanelBody>
    </Panel>
  );
}

/** ✓ accept / ✗ reject icon buttons shared by both card kinds. */
function ReviewActions({
  onAccept,
  onReject,
  acceptLabel,
  rejectLabel,
  acceptTestId,
  rejectTestId,
}: {
  onAccept: () => void;
  onReject: () => void;
  acceptLabel: string;
  rejectLabel: string;
  acceptTestId: string;
  rejectTestId: string;
}) {
  return (
    <div className="absolute top-1.5 right-1.5 flex items-center gap-0.5">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="text-emerald-600 hover:text-emerald-600 dark:text-emerald-400"
            aria-label={acceptLabel}
            data-testid={acceptTestId}
            onClick={onAccept}
          >
            <Check className="size-3.5" aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{acceptLabel}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="text-red-600 hover:text-red-600 dark:text-red-400"
            aria-label={rejectLabel}
            data-testid={rejectTestId}
            onClick={onReject}
          >
            <X className="size-3.5" aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{rejectLabel}</TooltipContent>
      </Tooltip>
    </div>
  );
}

function SuggestionReviewCard({
  card,
  focused,
  onAccept,
  onReject,
  onJump,
}: {
  card: SuggestionCard;
  focused: boolean;
  onAccept: () => void;
  onReject: () => void;
  onJump: () => void;
}) {
  const { t } = useLingui();
  return (
    <li
      data-review-key={card.key}
      data-testid="critic-suggestion-card"
      data-suggestion-kind={card.kind}
      data-focused={focused ? 'true' : undefined}
      className={cn(
        'relative rounded-md border border-border bg-card',
        focused && 'ring-2 ring-ring',
      )}
    >
      <ReviewActions
        onAccept={onAccept}
        onReject={onReject}
        acceptLabel={t`Accept suggestion`}
        rejectLabel={t`Reject suggestion`}
        acceptTestId="suggestion-accept-button"
        rejectTestId="suggestion-reject-button"
      />
      <Button
        type="button"
        variant="ghost"
        aria-label={t`Go to suggestion in document`}
        data-testid="suggestion-jump-button"
        onClick={onJump}
        className="flex h-auto w-full flex-col items-start gap-1 rounded-md px-2.5 py-2 pr-16 text-left whitespace-normal"
      >
        {card.deletedText && (
          <span className="min-w-0 text-xs">
            <span className="mr-1 text-[11px] font-medium text-muted-foreground">
              <Trans>Replace:</Trans>
            </span>
            <span
              className="text-red-600 line-through dark:text-red-400"
              data-testid="suggestion-deleted"
            >
              {card.deletedText}
            </span>
          </span>
        )}
        {card.addedText && (
          <span className="min-w-0 text-xs">
            <span className="mr-1 text-[11px] font-medium text-muted-foreground">
              <Trans>Add:</Trans>
            </span>
            <span className="text-emerald-600 dark:text-emerald-400" data-testid="suggestion-added">
              {card.addedText}
            </span>
          </span>
        )}
        {card.rationale && (
          <span
            className="min-w-0 whitespace-pre-wrap text-[11px] text-muted-foreground"
            data-testid="suggestion-rationale"
          >
            {card.rationale}
          </span>
        )}
      </Button>
    </li>
  );
}

function CommentReviewCard({
  card,
  focused,
  onResolve,
  onReject,
  onJump,
}: {
  card: CriticCommentCard;
  focused: boolean;
  onResolve: () => void;
  onReject: () => void;
  onJump: () => void;
}) {
  const { t } = useLingui();
  return (
    <li
      data-review-key={card.key}
      data-comment-key={card.key}
      data-testid="critic-comment-card"
      data-focused={focused ? 'true' : undefined}
      className={cn(
        'relative rounded-md border border-border bg-card',
        focused && 'ring-2 ring-ring',
      )}
    >
      <ReviewActions
        onAccept={onResolve}
        onReject={onReject}
        acceptLabel={t`Resolve comment`}
        rejectLabel={t`Reject comment`}
        acceptTestId="comment-resolve-button"
        rejectTestId="comment-reject-button"
      />
      <Button
        type="button"
        variant="ghost"
        aria-label={t`Go to comment in document`}
        data-testid="comment-jump-button"
        onClick={onJump}
        className="flex h-auto w-full flex-col items-start gap-1 rounded-md px-2.5 py-2 pr-16 text-left whitespace-normal"
      >
        <span
          className="line-clamp-2 min-w-0 text-[11px] text-muted-foreground"
          data-testid="comment-context"
        >
          {card.contextKind === 'document' ? (
            <Trans>Whole document</Trans>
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
}
