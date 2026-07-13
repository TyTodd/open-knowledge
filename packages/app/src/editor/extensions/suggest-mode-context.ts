/**
 * Per-editor suggest-mode signal — keyed on the TipTap Editor instance via
 * WeakMap so a dropped/closed editor automatically evicts its entry.
 *
 * Read by the `criticCapture` extension (`critic-capture.ts`) to decide
 * whether a human's keystroke/paste/delete is applied DIRECTLY or rewritten
 * into CriticMarkup (`criticAdd` / `criticDel`). Producer is the React
 * edit-intent context in `TiptapEditor.tsx`, plumbed through a dedicated
 * useEffect via `setEditorSuggestMode` — the same shape
 * `editor-mode-context.ts` uses for the source-mode signal.
 *
 * A module-level WeakMap (not `editor.storage`) so the React Compiler does not
 * flag the write as a forbidden mutation on the hook-returned `editor` — same
 * rationale documented in `editor-mode-context.ts` / `doc-context.ts`.
 */
import type { Editor } from '@tiptap/core';

const editorSuggestMode = new WeakMap<Editor, boolean>();

export function setEditorSuggestMode(editor: Editor, suggesting: boolean): void {
  editorSuggestMode.set(editor, suggesting);
}

export function getEditorSuggestMode(editor: Editor): boolean {
  // Default `false` = direct editing is load-bearing: the mount-race window
  // between editor construction and the first `setEditorSuggestMode` write
  // must never silently capture a human's edits as suggestions.
  return editorSuggestMode.get(editor) ?? false;
}
