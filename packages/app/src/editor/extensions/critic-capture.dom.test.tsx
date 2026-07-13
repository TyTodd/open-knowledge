/**
 * criticCapture — real-editor wiring tests. The transform math is unit-tested
 * headlessly in critic-capture-transforms.test.ts; THIS file pins the plugin
 * integration that pure tests can't reach:
 *   - handleTextInput is registered and wins the `someProp` chain,
 *   - Backspace/Delete are intercepted ahead of the default keymaps (priority
 *     190),
 *   - every path is gated on the per-editor suggest-mode signal (off → the
 *     editor edits directly, exactly as before this feature).
 *
 * A real `new Editor({ extensions: sharedExtensions })` in jsdom, mirroring
 * shared.dom.test.tsx.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { Editor } from '@tiptap/core';
import { sharedExtensions } from './shared';
import { setEditorSuggestMode } from './suggest-mode-context';

const mounted: Array<{ editor: Editor; container: HTMLElement }> = [];

function makeEditor(content: string, suggesting: boolean): Editor {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const editor = new Editor({
    element: container,
    content,
    extensions: sharedExtensions,
    editable: true,
  });
  setEditorSuggestMode(editor, suggesting);
  mounted.push({ editor, container });
  return editor;
}

/** Drive the handleTextInput chain the way ProseMirror does on a text event. */
function typeAtCursor(editor: Editor, text: string): boolean {
  const view = editor.view;
  const { from, to } = view.state.selection;
  return view.someProp('handleTextInput', (f) => f(view, from, to, text)) ?? false;
}

function dispatchKey(editor: Editor, key: string): void {
  editor.view.dom.dispatchEvent(
    new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }),
  );
}

afterEach(() => {
  for (const { editor, container } of mounted.splice(0)) {
    editor.destroy();
    container.remove();
  }
});

describe('criticCapture — suggesting ON', () => {
  test('typed text is captured as a criticAdd suggestion', () => {
    const editor = makeEditor('<p>alpha beta</p>', true);
    editor.commands.setTextSelection(1); // start of the paragraph
    const handled = typeAtCursor(editor, 'X');
    expect(handled).toBe(true);
    expect(editor.getHTML()).toContain('data-critic-add');
  });

  test('Backspace over committed text is captured as a criticDel suggestion (beats the default keymap)', () => {
    const editor = makeEditor('<p>alpha</p>', true);
    editor.commands.setTextSelection(6); // end of "alpha"
    dispatchKey(editor, 'Backspace');
    const html = editor.getHTML();
    expect(html).toContain('data-critic-del');
    // The char is proposed-for-deletion, not actually removed.
    expect(editor.getText()).toContain('alpha');
  });
});

describe('criticCapture — suggesting OFF (default direct editing preserved)', () => {
  test('handleTextInput is not intercepted', () => {
    const editor = makeEditor('<p>alpha beta</p>', false);
    editor.commands.setTextSelection(1);
    expect(typeAtCursor(editor, 'X')).toBe(false);
    expect(editor.getHTML()).not.toContain('data-critic-add');
  });

  test('Backspace is NOT intercepted (falls through to the browser/default delete)', () => {
    // A collapsed-cursor Backspace is handled by the browser's native
    // contentEditable deletion — no PM keymap fires — so jsdom can't observe
    // the removal. What this asserts is the part that IS the plugin's job:
    // with suggesting off it stays out of the way, producing no criticDel.
    const editor = makeEditor('<p>alpha</p>', false);
    editor.commands.setTextSelection(6);
    dispatchKey(editor, 'Backspace');
    expect(editor.getHTML()).not.toContain('data-critic-del');
    expect(editor.getText()).toContain('alpha');
  });
});
