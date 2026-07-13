/**
 * Doc→sidebar comment-focus requests (doc-panel-events pattern: a window
 * CustomEvent for already-mounted listeners plus a pending slot the
 * CriticCommentsPanel consumes on mount — the click that raises the request
 * is usually the same gesture that opens the Comments tab, so the panel may
 * not exist yet when the event fires).
 */

export interface CriticCommentFocusRequest {
  /** Doc whose editor raised the request — panels for other docs ignore it. */
  docName: string;
  /** Comment atom position in that doc at request time. */
  pos: number;
}

const COMMENT_FOCUS_EVENT = 'open-knowledge:critic-comment-focus';
let pendingRequest: CriticCommentFocusRequest | null = null;

export function consumePendingCommentFocusRequest(): CriticCommentFocusRequest | null {
  const next = pendingRequest;
  pendingRequest = null;
  return next;
}

export function requestCommentFocus(
  request: CriticCommentFocusRequest,
  target: Pick<Window, 'dispatchEvent'> | EventTarget = typeof window === 'undefined'
    ? new EventTarget()
    : window,
): void {
  pendingRequest = request;
  target.dispatchEvent(
    new CustomEvent<CriticCommentFocusRequest>(COMMENT_FOCUS_EVENT, { detail: request }),
  );
}

export function subscribeToCommentFocusRequests(
  onRequest: (request: CriticCommentFocusRequest) => void,
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> | EventTarget = typeof window ===
  'undefined'
    ? new EventTarget()
    : window,
): () => void {
  const listener = (event: Event) => {
    const request =
      event instanceof CustomEvent
        ? (event as CustomEvent<CriticCommentFocusRequest>).detail
        : undefined;
    if (request) onRequest(request);
  };
  target.addEventListener(COMMENT_FOCUS_EVENT, listener as EventListener);
  return () => target.removeEventListener(COMMENT_FOCUS_EVENT, listener as EventListener);
}
