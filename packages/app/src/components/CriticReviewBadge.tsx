/**
 * Toolbar badge for pending CriticMarkup review runs in the active doc.
 *
 * Shell adapted from the retired sidecar AnnotationReviewBadge, but the data
 * source is now the DOC ITSELF: critic constructs are schema content, so the
 * badge reads the active editor's PM doc via the `active-editor` registry and
 * counts runs with `collectCriticRuns` (a sub pair / highlight+comment pair
 * counts as one run — matching the inline ✓/✗ granularity). Recounts are
 * debounced off the editor's `transaction` events.
 *
 * Click → open the doc panel's Comments tab (where suggestions + comments
 * review as cards) AND jump to the next run after the caret (cycling to the
 * first run past the end), so repeated clicks walk every pending run.
 * Self-gating: renders nothing when the doc has no runs (or no editor).
 */

import { useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/core';
import { MessageSquareDiff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { requestDocPanelTab } from '@/components/doc-panel-events';
import { getEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import { collectCriticRuns, findNextRun } from '@/editor/extensions/critic-runs';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { Badge } from './ui/badge';
import { Button } from './ui/button';

const RECOUNT_DEBOUNCE_MS = 250;

function countRuns(editor: Editor | null): number {
  if (!editor || editor.isDestroyed || !getEditorView(editor)) return 0;
  return collectCriticRuns(editor.state.doc).length;
}

/** Jump the caret/viewport to the next critic run after the selection. */
function jumpToNextRun(editor: Editor): void {
  const view = getEditorView(editor);
  if (!view) return;
  const runs = collectCriticRuns(view.state.doc);
  const next = findNextRun(runs, view.state.selection.from);
  if (!next) return;
  editor.commands.setTextSelection(next.from);
  const dom = view.domAtPos(next.from).node;
  const element = dom instanceof Element ? dom : dom.parentElement;
  element?.scrollIntoView({ block: 'center' });
}

export function CriticReviewBadge({ docName }: { docName: string | null }) {
  const { t } = useLingui();
  const [count, setCount] = useState(() => (docName ? countRuns(getEditorForDoc(docName)) : 0));

  useEffect(() => {
    if (!docName) {
      setCount(0);
      return;
    }
    let attached: Editor | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const recount = () => {
      setCount(countRuns(getEditorForDoc(docName)));
    };
    const scheduleRecount = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        recount();
      }, RECOUNT_DEBOUNCE_MS);
    };
    const detach = () => {
      if (!attached) return;
      attached.off('transaction', scheduleRecount);
      attached = null;
    };
    // (Re-)attach to whichever editor currently serves this docName —
    // editors register late (Suspense mount) and swap on pool recycles.
    const attach = () => {
      const editor = getEditorForDoc(docName);
      if (editor === attached) return;
      detach();
      if (!editor || editor.isDestroyed) return;
      attached = editor;
      editor.on('transaction', scheduleRecount);
    };

    attach();
    recount();
    const unsubscribe = subscribeEditorRegistry(() => {
      attach();
      recount();
    });
    return () => {
      unsubscribe();
      detach();
      if (timer) clearTimeout(timer);
    };
  }, [docName]);

  if (!docName || count === 0) return null;

  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={t`Review suggested changes`}
      title={t`Review suggested changes`}
      data-testid="critic-review-badge"
      onClick={() => {
        // Open the review surface (Comments tab) and walk to the next run.
        requestDocPanelTab('comments');
        const editor = getEditorForDoc(docName);
        if (editor && !editor.isDestroyed) jumpToNextRun(editor);
      }}
    >
      <MessageSquareDiff />
      <Badge variant="warning">{count}</Badge>
    </Button>
  );
}
