/**
 * criticCapture — the "suggesting" edit mode's capture surface. When the
 * per-editor suggest-mode signal (`suggest-mode-context.ts`) is on, a human's
 * WYSIWYG edits are rewritten into CriticMarkup instead of applied directly.
 * The pure transaction builders live in `critic-capture-transforms.ts`; this
 * extension only decides WHEN to run them and dispatches the result.
 *
 * Three input paths, chosen around ProseMirror's `someProp` order (direct
 * editorProps run before any plugin, so the editor's top-level `handlePaste`
 * can't be pre-empted from here):
 *
 *   - `handleTextInput` — typing and replace-by-typing. No competing top-level
 *     handler, so the plugin sees it. Skipped during IME composition
 *     (`view.composing`) — pre-empting a composition breaks the IME; those
 *     insertions are caught by the appendTransaction net below instead.
 *   - `handleKeyDown` — bare Backspace / Delete. Runs at priority 190 so it is
 *     consulted before the default-100 keymaps (ListItem lift, block join).
 *     Modified deletes (word / line) and block-boundary / atom / node-selection
 *     cases fall through to those keymaps.
 *   - `appendTransaction` — the safety net: any insertion that bypassed
 *     `handleTextInput` (paste — pre-empted by the top-level handler — plus
 *     drop, IME, autocorrect) is marked `criticAdd` after it lands.
 *
 * The read-only-red guard in `critic-review.ts` is unaffected: capture only
 * adds marks or removes the reviewer's OWN `criticAdd` text — it never replaces
 * `criticDel` ranges, so its transactions pass `filterTransaction` untouched.
 *
 * KNOWN MVP EDGES (documented so they read as scoped, not missed): paste/drop
 * OVER a selection replaces the old text directly rather than proposing a
 * substitution (appendTransaction can't reconstruct the removed slice); word /
 * line deletes bypass capture; grapheme deletion is one code unit.
 */

import { type Editor, Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import {
  buildInsertionMarkingTr,
  buildSuggestDeleteTr,
  buildSuggestInsertTr,
  collectInsertedRanges,
  computeDeletionRange,
  criticCaptureKey,
} from './critic-capture-transforms';
import { criticReviewKey } from './critic-review';
import { getEditorSuggestMode } from './suggest-mode-context';

function criticCapturePlugin(editor: Editor): Plugin {
  return new Plugin({
    key: criticCaptureKey,
    props: {
      handleTextInput(view, from, to, text) {
        if (!getEditorSuggestMode(editor)) return false;
        // IME: pre-empting a composition breaks it — let it commit directly and
        // rely on the appendTransaction net to mark the result.
        if (view.composing) return false;
        const tr = buildSuggestInsertTr(view.state, from, to, text);
        if (!tr) return false;
        view.dispatch(tr);
        return true;
      },
      handleKeyDown(view, event) {
        if (!getEditorSuggestMode(editor)) return false;
        if (event.defaultPrevented) return false;
        // Only the bare deletes; word/line deletes (with a modifier) fall
        // through to the default keymaps for this first implementation.
        if (event.metaKey || event.ctrlKey || event.altKey) return false;
        const direction =
          event.key === 'Backspace' ? 'backward' : event.key === 'Delete' ? 'forward' : null;
        if (!direction) return false;
        const range = computeDeletionRange(view.state, direction);
        if (!range) return false;
        const tr = buildSuggestDeleteTr(view.state, range, direction);
        if (!tr) return false;
        view.dispatch(tr);
        return true;
      },
    },
    appendTransaction(transactions, _oldState, newState) {
      if (!getEditorSuggestMode(editor)) return null;
      const relevant = transactions.filter(
        (tr) =>
          tr.docChanged &&
          // our own capture transactions (also breaks appendTransaction re-entry)
          !tr.getMeta(criticCaptureKey) &&
          // remote / agent / y-undo replays — never re-attribute those
          !tr.getMeta(ySyncPluginKey) &&
          // prosemirror-history undo/redo
          !tr.getMeta('history$') &&
          // accept/reject/comment transforms
          !tr.getMeta(criticReviewKey),
      );
      if (relevant.length === 0) return null;
      const ranges = collectInsertedRanges(relevant);
      if (ranges.length === 0) return null;
      return buildInsertionMarkingTr(newState, ranges);
    },
  });
}

export const CriticCapture = Extension.create({
  name: 'criticCapture',
  // Above the default-100 keymaps so Backspace/Delete are intercepted before
  // ListItem/Table/block-join handlers get them.
  priority: 190,

  addProseMirrorPlugins() {
    return [criticCapturePlugin(this.editor)];
  },
});
