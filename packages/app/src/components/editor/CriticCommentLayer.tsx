/**
 * CriticCommentLayer — doc→sidebar click navigation for CriticMarkup.
 * Clicking text carrying the `criticHighlight` mark (a comment anchor), the
 * invisible `criticComment` atom itself, or a suggestion's `criticAdd` /
 * `criticDel` mark opens the doc panel's Comments tab and focuses the matching
 * card (comment cards by atom position, suggestion cards by run containment):
 *   - `requestCommentFocus` (critic-comment-events.ts) carries the target
 *     atom's position for CriticCommentsPanel to match, scroll to, and
 *     focus;
 *   - `requestDocPanelTab('comments')` (doc-panel-events.ts) switches/
 *     expands the panel — the same seam the command palette uses for the
 *     graph tab.
 *
 * The former floating view card is retired — comments read and resolve in
 * the sidebar; the compose card moved to CriticCommentBubbleButton.
 *
 * Mounted inside `TiptapEditorChrome`'s wrapper. The bubble-phase `click`
 * listener on `view.dom` resolves the nearest critic ancestor
 * (`[data-critic-highlight]` / `[data-critic-comment]` / `[data-critic-add]` /
 * `[data-critic-del]`) to a PM position and asks `findCommentPosForNavigation`
 * (owning run's first comment atom) then `findSuggestionPosForNavigation`
 * (owning suggestion run) for a focus target — bare highlights and non-critic
 * text resolve to neither, so they don't navigate. A container-level listener
 * (not a PM click prop) because
 * NodeView/mark-origin events may be swallowed by PM's own handling paths —
 * the plain DOM event still bubbles to `view.dom`. Coexists with
 * `interaction-layer.tsx` (capture-phase, `data-mark-id`/`data-node-id` only
 * — a namespace this layer's DOM never uses).
 */

import { CRITIC_PM_NAMES } from '@inkeep/open-knowledge-core';
import type { Editor } from '@tiptap/core';
import type { EditorView } from '@tiptap/pm/view';
import { useEffect } from 'react';
import { requestCommentFocus } from '@/components/critic-comment-events';
import { requestDocPanelTab } from '@/components/doc-panel-events';
import { findCommentPosForNavigation } from '@/editor/extensions/critic-comment-cards';
import { findSuggestionPosForNavigation } from '@/editor/extensions/critic-suggestion-cards';
import { getEditorDocName } from '@/editor/extensions/doc-context';
import { getEditorView } from '@/editor/utils/get-editor-view';

/**
 * PM position of the criticComment atom whose NodeView DOM is (or contains)
 * `el`. Doc scan + `nodeDOM` identity check — exact under NodeViews, where
 * `posAtDOM` on an atom's internals is ambiguous. Comment atoms are sparse,
 * so the scan is cheap.
 */
export function findCommentPosByDom(view: EditorView, el: Element): number | null {
  let found: number | null = null;
  view.state.doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (node.type.name === CRITIC_PM_NAMES.comment) {
      const dom = view.nodeDOM(pos);
      if (dom === el || (dom instanceof Element && dom.contains(el))) found = pos;
      return false;
    }
    return true;
  });
  return found;
}

/**
 * The clicked element's PM position: NodeView-exact for comment atoms,
 * `posAtDOM` for highlight-marked text spans. Null when neither resolves.
 */
function clickedCriticPos(view: EditorView, el: Element): number | null {
  if (el.hasAttribute('data-critic-comment')) return findCommentPosByDom(view, el);
  try {
    return view.posAtDOM(el, 0);
  } catch {
    return null;
  }
}

interface CriticCommentLayerProps {
  editor: Editor;
  isSourceMode: boolean;
}

export function CriticCommentLayer({ editor, isSourceMode }: CriticCommentLayerProps) {
  // Container-level click delegation on view.dom. Attach follows the
  // canonical pre-mount/post-mount `editor.on('create')` pattern used by the
  // markUserTyping wiring in TiptapEditor.tsx.
  useEffect(() => {
    if (isSourceMode) return;
    let attachedDom: HTMLElement | null = null;
    const onClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const el = target.closest(
        '[data-critic-highlight], [data-critic-comment], [data-critic-add], [data-critic-del]',
      );
      if (!el || !attachedDom?.contains(el)) return;
      const view = getEditorView(editor);
      if (!view) return;
      const pos = clickedCriticPos(view, el);
      if (pos === null) return;
      // Comment anchors resolve to their comment atom; suggestion marks
      // (add/del) resolve to their run — both focus a card in the sidebar.
      // Bare highlights and non-critic text resolve to neither and don't
      // navigate.
      const navPos =
        findCommentPosForNavigation(view.state.doc, pos) ??
        findSuggestionPosForNavigation(view.state.doc, pos);
      if (navPos === null) return;
      const docName = getEditorDocName(editor);
      if (docName === null) return;
      // Focus request FIRST (pending slot), then the tab request that mounts
      // the panel which consumes it — order is safe either way, but this
      // reads as cause → effect.
      requestCommentFocus({ docName, pos: navPos });
      requestDocPanelTab('comments');
    };
    const attach = () => {
      if (attachedDom || editor.isDestroyed) return;
      const view = getEditorView(editor);
      if (!view) return;
      attachedDom = view.dom;
      attachedDom.addEventListener('click', onClick);
    };
    const detach = () => {
      if (!attachedDom) return;
      attachedDom.removeEventListener('click', onClick);
      attachedDom = null;
    };
    if (getEditorView(editor)) {
      attach();
    } else {
      editor.on('create', attach);
    }
    return () => {
      editor.off('create', attach);
      detach();
    };
  }, [editor, isSourceMode]);

  return null;
}
