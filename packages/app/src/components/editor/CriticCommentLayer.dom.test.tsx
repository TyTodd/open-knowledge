/**
 * CriticCommentLayer — DOM-tier tests (jsdom preload via `bun run
 * test:dom`) for the doc→sidebar navigation delegation: clicking text
 * carrying the criticHighlight mark (a comment anchor) or a suggestion's
 * criticAdd/criticDel mark raises a comment-focus request
 * (critic-comment-events) and a doc-panel tab request for the Comments tab
 * (doc-panel-events); clicks on bare highlights and plain text raise nothing.
 * The layer renders no DOM of its own — the floating view card is retired in
 * favor of the Comments sidebar.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import {
  CriticAddMark,
  CriticCommentNode,
  CriticDelMark,
  CriticHighlightMark,
} from '@inkeep/open-knowledge-core';
import { cleanup, fireEvent, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import {
  type CriticCommentFocusRequest,
  consumePendingCommentFocusRequest,
  subscribeToCommentFocusRequests,
} from '@/components/critic-comment-events';
import {
  consumePendingDocPanelTabRequest,
  subscribeToDocPanelTabRequests,
} from '@/components/doc-panel-events';
import { mountLightEditor } from '@/editor/editor-rig.test-helper';
import { setEditorDocName } from '@/editor/extensions/doc-context';
import { CriticCommentLayer } from './CriticCommentLayer';

const DOC_NAME = 'notes/nav-target.md';
const mounted: Editor[] = [];

function mountEditor(content: string): Editor {
  const editor = mountLightEditor({
    content,
    extensions: [CriticAddMark, CriticDelMark, CriticHighlightMark, CriticCommentNode],
  });
  setEditorDocName(editor, DOC_NAME);
  mounted.push(editor);
  return editor;
}

function renderLayer(editor: Editor, isSourceMode = false) {
  return render(<CriticCommentLayer editor={editor} isSourceMode={isSourceMode} />);
}

/** Capture both request streams for one interaction. */
function captureRequests() {
  const focus: CriticCommentFocusRequest[] = [];
  const tabs: string[] = [];
  const unsubscribes = [
    subscribeToCommentFocusRequests((request) => focus.push(request)),
    subscribeToDocPanelTabRequests((tab) => tabs.push(tab)),
  ];
  return {
    focus,
    tabs,
    dispose: () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    },
  };
}

afterEach(() => {
  cleanup();
  // Drain pending slots so requests never leak across tests.
  consumePendingCommentFocusRequest();
  consumePendingDocPanelTabRequest();
  for (const editor of mounted.splice(0)) {
    const host = editor.view.dom.closest('body > *');
    editor.destroy();
    host?.remove();
  }
});

describe('CriticCommentLayer — doc→sidebar navigation', () => {
  test('clicking a comment-anchored highlight requests the Comments tab + card focus', () => {
    const editor = mountEditor(
      '<p>intro <span data-critic-highlight>anchor</span><span data-critic-comment="note"></span> outro</p>',
    );
    renderLayer(editor);
    const requests = captureRequests();

    const highlight = editor.view.dom.querySelector('[data-critic-highlight]');
    expect(highlight).not.toBeNull();
    fireEvent.click(highlight as Element);

    expect(requests.tabs).toEqual(['comments']);
    expect(requests.focus).toHaveLength(1);
    expect(requests.focus[0]?.docName).toBe(DOC_NAME);
    // The requested position addresses the comment ATOM (right after the
    // 'anchor' text: 1 (block open) + 'intro '.length + 'anchor'.length).
    const atomPos = requests.focus[0]?.pos as number;
    expect(editor.state.doc.nodeAt(atomPos)?.type.name).toBe('criticComment');
    requests.dispose();
  });

  test('a bare highlight (no comment in its run) does not navigate', () => {
    const editor = mountEditor('<p>intro <span data-critic-highlight>bare</span> outro</p>');
    renderLayer(editor);
    const requests = captureRequests();
    fireEvent.click(editor.view.dom.querySelector('[data-critic-highlight]') as Element);
    expect(requests.tabs).toHaveLength(0);
    expect(requests.focus).toHaveLength(0);
    requests.dispose();
  });

  test('plain text does not navigate', () => {
    const editor = mountEditor('<p>plain text only</p>');
    renderLayer(editor);
    const requests = captureRequests();
    fireEvent.click(editor.view.dom.querySelector('p') as Element);
    expect(requests.tabs).toHaveLength(0);
    expect(requests.focus).toHaveLength(0);
    requests.dispose();
  });

  test('clicking a suggestion mark requests the Comments tab + focus inside its run', () => {
    const editor = mountEditor('<p>plain <span data-critic-add>green</span> text</p>');
    renderLayer(editor);
    const requests = captureRequests();

    const added = editor.view.dom.querySelector('[data-critic-add]');
    expect(added).not.toBeNull();
    fireEvent.click(added as Element);

    expect(requests.tabs).toEqual(['comments']);
    expect(requests.focus).toHaveLength(1);
    expect(requests.focus[0]?.docName).toBe(DOC_NAME);
    // The requested position lands inside the suggestion run (its start), so
    // the panel focuses the run's suggestion card by containment.
    const navPos = requests.focus[0]?.pos as number;
    const added2 = editor.state.doc.nodeAt(navPos);
    expect(added2?.marks.some((m) => m.type.name === 'criticAdd')).toBe(true);
    requests.dispose();
  });

  test('source mode detaches the delegation', () => {
    const editor = mountEditor(
      '<p>intro <span data-critic-highlight>anchor</span><span data-critic-comment="note"></span> outro</p>',
    );
    renderLayer(editor, /* isSourceMode */ true);
    const requests = captureRequests();
    fireEvent.click(editor.view.dom.querySelector('[data-critic-highlight]') as Element);
    expect(requests.tabs).toHaveLength(0);
    expect(requests.focus).toHaveLength(0);
    requests.dispose();
  });
});
