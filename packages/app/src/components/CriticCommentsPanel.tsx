/**
 * Comments tab for the DocPanel — a vertical scroll of review cards in
 * document order. Two card kinds share the list:
 *   - SUGGESTION cards (one per add/del run) — a Google-Docs-style diff
 *     ("Replace: old" / "Add: new") with ✓ accept / ✗ reject. Replaces the
 *     retired inline ✓/✗ widget.
 *   - COMMENT cards (one per non-suggestion `criticComment` atom) — the
 *     context line + comment text with ✓ resolve and a ✎ edit toggle
 *     (rewrites the atom's text in place; there is no reject — dismissing a
 *     comment IS resolving it).
 *
 * Data source is the DOC ITSELF (CriticReviewBadge precedent): the panel reads
 * the active editor's PM doc via the `active-editor` registry and derives
 * cards with `collectCriticSuggestionCards` + `collectCriticCommentCards`;
 * re-scans are debounced off the editor's `transaction` events, with the
 * attach/reattach dance (editors register late and swap on pool recycles).
 *
 * Every action is ONE local transaction (Yjs-synced, natively undoable):
 * accept/reject route through `dispatchCriticAction` (resolves the card's
 * [runFrom, runTo] to the live run in plugin state); comment resolve through
 * `buildCommentRemovalTr`; the comment card's inline edit rewrites the atom's
 * text through `buildCommentEditTr`. Clicking a card scrolls the doc to its
 * anchor, parks the caret there, and flashes the range (`.ok-critic-flash`).
 * Doc→sidebar focus requests (comment AND suggestion clicks) arrive via
 * critic-comment-events and focus the matching card (`matchFocusKey`).
 */

import { CRITIC_PM_NAMES } from '@inkeep/open-knowledge-core';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/core';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { Check, Pencil, X } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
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
import { Textarea } from '@/components/ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { getEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import {
  buildCommentEditTr,
  buildCommentRemovalTr,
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

/** The review card a doc-click focus request targets, as a card key: the
 *  comment atom at the EXACT position first (a comment click addresses its
 *  atom), otherwise ANY card — suggestion or comment — whose run contains the
 *  position (a suggestion click addresses a spot inside its run). Null when
 *  nothing matches. */
function matchFocusKey(items: readonly ReviewItem[], pos: number): string | null {
  const exact = items.find((item) => item.type === 'comment' && item.card.pos === pos);
  if (exact) return exact.card.key;
  const containing = items.find((item) => pos >= item.card.runFrom && pos < item.card.runTo);
  return containing ? containing.card.key : null;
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
      setFocusedKey(matchFocusKey(fresh, request.pos));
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

  /** Re-validate the comment atom at `card.pos` against live state (identity,
   *  not just node type — a peer edit may have moved a DIFFERENT comment onto
   *  this position since the scan), then dispatch `build`'s transaction. */
  const withLiveComment = (
    card: CriticCommentCard,
    build: (state: EditorState, pos: number) => Transaction | null,
  ) => {
    const editor = liveEditor(docName);
    if (!editor) return;
    const view = getEditorView(editor);
    if (!view) return;
    const node = view.state.doc.nodeAt(card.pos);
    if (
      node?.type.name !== CRITIC_PM_NAMES.comment ||
      String(node.attrs.text ?? '') !== card.text
    ) {
      setItems(scanReview(docName));
      return;
    }
    const tr = build(view.state, card.pos);
    if (tr) view.dispatch(tr);
    setItems(scanReview(docName));
  };

  const resolveComment = (card: CriticCommentCard) =>
    withLiveComment(card, (state, pos) => buildCommentRemovalTr(state, pos, 'resolve-comment'));

  const editComment = (card: CriticCommentCard, text: string) =>
    withLiveComment(card, (state, pos) => buildCommentEditTr(state, pos, text));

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
                  onResolve={() => resolveComment(item.card)}
                  onEdit={(text) => editComment(item.card, text)}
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

/** A single tooltip'd ghost icon button in a card's top-right action cluster. */
function IconAction({
  label,
  testId,
  className,
  onClick,
  children,
}: {
  label: string;
  testId: string;
  className?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className={className}
          aria-label={label}
          data-testid={testId}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

/** ✓ accept / ✗ reject icon buttons for suggestion cards. */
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
      <IconAction
        label={acceptLabel}
        testId={acceptTestId}
        onClick={onAccept}
        className="text-emerald-600 hover:text-emerald-600 dark:text-emerald-400"
      >
        <Check className="size-3.5" aria-hidden="true" />
      </IconAction>
      <IconAction
        label={rejectLabel}
        testId={rejectTestId}
        onClick={onReject}
        className="text-red-600 hover:text-red-600 dark:text-red-400"
      >
        <X className="size-3.5" aria-hidden="true" />
      </IconAction>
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

function CommentContext({ card }: { card: CriticCommentCard }) {
  return (
    <span
      className="line-clamp-2 min-w-0 text-[11px] text-muted-foreground"
      data-testid="comment-context"
    >
      {card.contextKind === 'document' ? <Trans>Whole document</Trans> : <>“{card.contextText}”</>}
    </span>
  );
}

function CommentReviewCard({
  card,
  focused,
  onResolve,
  onEdit,
  onJump,
}: {
  card: CriticCommentCard;
  focused: boolean;
  onResolve: () => void;
  /** Commit an edited body (already the raw draft; the builder trims and
   *  no-ops unchanged/empty text). */
  onEdit: (text: string) => void;
  onJump: () => void;
}) {
  const { t } = useLingui();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(card.text);

  const startEditing = () => {
    setDraft(card.text);
    setEditing(true);
  };
  const saveEditing = () => {
    if (draft.trim() !== '') onEdit(draft);
    // A committed edit changes the card key (pos:text) and remounts this card
    // fresh in read mode; a no-op edit leaves it here, so drop edit mode too.
    setEditing(false);
  };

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
      {editing ? (
        <div className="flex flex-col gap-2 px-2.5 py-2" data-testid="comment-edit-form">
          <CommentContext card={card} />
          <Textarea
            aria-label={t`Edit comment`}
            className="min-h-9 text-xs"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                saveEditing();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                setEditing(false);
              }
            }}
            data-testid="comment-edit-input"
            // The user just clicked Edit to type here — focus belongs in the
            // field (the compose card's textarea autofocuses on the same basis).
            autoFocus
          />
          <div className="flex items-center justify-end gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setEditing(false)}
              data-testid="comment-edit-cancel"
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button
              size="sm"
              disabled={draft.trim() === ''}
              onClick={saveEditing}
              data-testid="comment-edit-save"
            >
              <Trans>Save</Trans>
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="absolute top-1.5 right-1.5 flex items-center gap-0.5">
            <IconAction
              label={t`Resolve comment`}
              testId="comment-resolve-button"
              onClick={onResolve}
              className="text-emerald-600 hover:text-emerald-600 dark:text-emerald-400"
            >
              <Check className="size-3.5" aria-hidden="true" />
            </IconAction>
            <IconAction
              label={t`Edit comment`}
              testId="comment-edit-button"
              onClick={startEditing}
              className="text-muted-foreground hover:text-foreground"
            >
              <Pencil className="size-3.5" aria-hidden="true" />
            </IconAction>
          </div>
          <Button
            type="button"
            variant="ghost"
            aria-label={t`Go to comment in document`}
            data-testid="comment-jump-button"
            onClick={onJump}
            className="flex h-auto w-full flex-col items-start gap-1 rounded-md px-2.5 py-2 pr-16 text-left whitespace-normal"
          >
            <CommentContext card={card} />
            <span
              className="min-w-0 whitespace-pre-wrap text-xs text-foreground"
              data-testid="comment-text"
            >
              {card.text}
            </span>
          </Button>
        </>
      )}
    </li>
  );
}
