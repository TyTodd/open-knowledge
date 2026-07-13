/**
 * CleanSourceView — the `source-clean` editor mode surface: a READ-ONLY
 * CodeMirror view rendering `stripCriticMarkup(ytext.toString(), 'original')`
 * (the reject-all projection of the full file bytes; see clean-source.ts).
 *
 * Deliberately NOT bound via yCollab and NOT routed through the CM editor
 * cache: the surface is a derived, non-editable projection — no selection /
 * undo / binding state worth pooling, and binding the stripped text to the
 * CRDT would be wrong (edits must never flow back). Content updates arrive
 * through a debounced Y.Text observer (`observeCleanSource`, ~150 ms) that
 * whole-doc-replaces the CM state when the projection actually changed.
 *
 * Mounted by `EditorActivityPool`'s CleanSourceSlot the same way the source
 * editor is display-swapped: lazily on first visit, then kept mounted behind
 * `.ok-mode-hidden` so later mode flips stay CSS-only.
 */

import { Compartment, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { useTheme } from 'next-themes';
import { useEffect, useRef } from 'react';
import type * as Y from 'yjs';
import { computeCleanSource, observeCleanSource } from './clean-source';
import { darkTheme, lightTheme } from './extensions/nested-cm-extensions';

// Toolbar exclusion zone — same constant story as SourceEditor.tsx's
// TOOLBAR_OVERLAP_PX (CM6 ignores the scroll ancestor's scroll-padding-top).
const TOOLBAR_OVERLAP_PX = 56;

export function CleanSourceView({ ytext }: { ytext: Y.Text }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const themeCompartmentRef = useRef<Compartment | null>(null);
  const { resolvedTheme } = useTheme();

  // `resolvedTheme` is intentionally excluded — the follow-up effect
  // reconfigures the theme compartment in place (SourceEditor precedent).
  // biome-ignore lint/correctness/useExhaustiveDependencies: see comment above
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const themeCompartment = new Compartment();
    themeCompartmentRef.current = themeCompartment;
    const view = new EditorView({
      state: EditorState.create({
        doc: computeCleanSource(ytext.toString()),
        extensions: [
          basicSetup,
          // Read-only, both at the command layer and the DOM layer.
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.lineWrapping,
          themeCompartment.of(resolvedTheme === 'dark' ? darkTheme : lightTheme),
          EditorView.theme({ '&': { height: '100%' } }),
          EditorView.scrollMargins.of(() => ({ top: TOOLBAR_OVERLAP_PX })),
        ],
      }),
      parent: container,
    });
    viewRef.current = view;

    const dispose = observeCleanSource(ytext, (clean) => {
      if (view.state.doc.toString() === clean) return;
      // readOnly gates user commands only — programmatic dispatch replaces
      // the whole doc (the projection has no stable positions to patch).
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: clean } });
    });

    return () => {
      dispose();
      view.destroy();
      viewRef.current = null;
      themeCompartmentRef.current = null;
    };
  }, [ytext]);

  useEffect(() => {
    const view = viewRef.current;
    const themeCompartment = themeCompartmentRef.current;
    if (!view || !themeCompartment) return;
    view.dispatch({
      effects: themeCompartment.reconfigure(resolvedTheme === 'dark' ? darkTheme : lightTheme),
    });
  }, [resolvedTheme]);

  return (
    <div ref={containerRef} data-testid="clean-source-view" className="source-editor h-full pb-3" />
  );
}
