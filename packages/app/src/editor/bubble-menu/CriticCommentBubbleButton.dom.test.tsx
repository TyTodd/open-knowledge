/**
 * CriticCommentBubbleButton — DOM-tier tests (jsdom preload via `bun run
 * test:dom`). PascalCase filename keeps this out of the unit-tier
 * `bun test critic` substring filter (no jsdom there).
 *
 * The comment-on-selection affordance now lives in the WYSIWYG bubble menu
 * (per user feedback), so these tests exercise the button against a REAL
 * mounted editor passed directly as a prop (bubble-menu convention — no
 * active-editor registry): enabled only for a valid selection, mousedown
 * opens the shared compose popover, Save dispatches the single wrap
 * transaction (criticHighlight + criticComment atom), Cancel dispatches
 * nothing, a range invalidated while composing surfaces the inline failure
 * note, and the captured range follows concurrent edits.
 */

import { afterEach, describe, expect, mock, test } from 'bun:test';
import type { ReactNode } from 'react';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';

mock.module('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));

import {
  CriticAddMark,
  CriticCommentNode,
  CriticDelMark,
  CriticHighlightMark,
} from '@inkeep/open-knowledge-core';
import { act, cleanup, createEvent, fireEvent, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { TooltipProvider } from '@/components/ui/tooltip';
import { mountLightEditor } from '@/editor/editor-rig.test-helper';
import { CriticCommentBubbleButton } from './CriticCommentBubbleButton';

const mounted: Editor[] = [];

function mountEditor(content: string): Editor {
  const editor = mountLightEditor({
    content,
    extensions: [CriticAddMark, CriticDelMark, CriticHighlightMark, CriticCommentNode],
  });
  mounted.push(editor);
  return editor;
}

function renderButton(editor: Editor, composeEnabled = true) {
  return render(
    <TooltipProvider>
      <CriticCommentBubbleButton editor={editor} composeEnabled={composeEnabled} tooltipKey={0} />
    </TooltipProvider>,
  );
}

/** Select [from, to] in the editor inside act() so the button's
 *  useEditorState-driven disabled state flushes. */
function selectRange(editor: Editor, from: number, to: number) {
  act(() => {
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)),
    );
  });
}

/** Doc range of `needle` within a single text node — test addressing only. */
function rangeOf(editor: Editor, needle: string): { from: number; to: number } {
  let found: { from: number; to: number } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (!node.isText) return true;
    const index = (node.text ?? '').indexOf(needle);
    if (index >= 0) found = { from: pos + index, to: pos + index + needle.length };
    return true;
  });
  if (!found) throw new Error(`needle not found: ${needle}`);
  return found;
}

function query<T extends HTMLElement>(testid: string): T | null {
  return document.querySelector<T>(`[data-testid="${testid}"]`);
}

function button(): HTMLButtonElement {
  const el = query<HTMLButtonElement>('critic-comment-button');
  if (!el) throw new Error('button not rendered');
  return el;
}

function openCompose(editor: Editor, needle: string) {
  const { from, to } = rangeOf(editor, needle);
  selectRange(editor, from, to);
  act(() => {
    fireEvent.mouseDown(button());
  });
  return { from, to };
}

afterEach(() => {
  cleanup();
  for (const editor of mounted.splice(0)) {
    const host = editor.view.dom.closest('body > *');
    editor.destroy();
    host?.remove();
  }
});

describe('CriticCommentBubbleButton — gating', () => {
  test('disabled with a collapsed selection, enabled for a valid one', () => {
    const editor = mountEditor('<p>alpha beta gamma</p>');
    renderButton(editor);
    expect(button().disabled).toBe(true);

    const { from, to } = rangeOf(editor, 'beta');
    selectRange(editor, from, to);
    expect(button().disabled).toBe(false);

    // Collapsing the selection disables it again.
    selectRange(editor, from, from);
    expect(button().disabled).toBe(true);
  });

  test('disabled when the selection overlaps existing critic content', () => {
    const editor = mountEditor('<p>keep <span data-critic-add>new</span> tail</p>');
    renderButton(editor);
    const from = rangeOf(editor, 'keep').from;
    const to = rangeOf(editor, 'new').to;
    selectRange(editor, from, to);
    expect(button().disabled).toBe(true);
  });
});

describe('CriticCommentBubbleButton — compose flow', () => {
  test('mousedown opens compose; Save dispatches ONE wrap transaction and closes', () => {
    const editor = mountEditor('<p>alpha beta gamma</p>');
    renderButton(editor);
    openCompose(editor, 'beta');

    const input = query<HTMLTextAreaElement>('critic-compose-input');
    expect(input).not.toBeNull();
    // Nothing inserted before submit — no degenerate empty tag.
    expect(editor.view.dom.querySelector('[data-critic-highlight]')).toBeNull();

    act(() => {
      fireEvent.change(input as HTMLTextAreaElement, { target: { value: 'tighten this' } });
      fireEvent.click(query<HTMLButtonElement>('critic-compose-save') as HTMLButtonElement);
    });

    const highlighted = editor.view.dom.querySelector('[data-critic-highlight]');
    expect(highlighted?.textContent).toBe('beta');
    const atom = editor.view.dom.querySelector('[data-critic-comment]');
    expect(atom?.getAttribute('data-critic-comment')).toBe('tighten this');
    expect(query('critic-compose-input')).toBeNull(); // popover closed
  });

  test('Cancel dispatches nothing', () => {
    const editor = mountEditor('<p>alpha beta gamma</p>');
    renderButton(editor);
    openCompose(editor, 'beta');
    const docBefore = editor.state.doc;

    act(() => {
      fireEvent.change(query<HTMLTextAreaElement>('critic-compose-input') as HTMLTextAreaElement, {
        target: { value: 'discarded draft' },
      });
      fireEvent.click(query<HTMLButtonElement>('critic-compose-cancel') as HTMLButtonElement);
    });

    expect(editor.state.doc.eq(docBefore)).toBe(true);
    expect(query('critic-compose-input')).toBeNull();
  });

  test('a range hollowed out mid-compose fails Save with the inline note, doc untouched', () => {
    const editor = mountEditor('<p>alpha beta gamma</p>');
    renderButton(editor);
    const { from, to } = openCompose(editor, 'beta');

    // A "peer" deletes the selected word while the card is open — the
    // captured range maps to a collapsed span and stops validating.
    act(() => {
      editor.view.dispatch(editor.state.tr.delete(from, to));
    });
    const docBefore = editor.state.doc;

    act(() => {
      fireEvent.change(query<HTMLTextAreaElement>('critic-compose-input') as HTMLTextAreaElement, {
        target: { value: 'too late' },
      });
      fireEvent.click(query<HTMLButtonElement>('critic-compose-save') as HTMLButtonElement);
    });

    expect(query('critic-compose-error')).not.toBeNull();
    expect(query('critic-compose-input')).not.toBeNull(); // stays open
    expect(editor.state.doc.eq(docBefore)).toBe(true);
  });

  test('the captured range follows earlier-in-doc edits made while composing', () => {
    const editor = mountEditor('<p>alpha beta gamma</p>');
    renderButton(editor);
    openCompose(editor, 'beta');

    // A "peer" prepends text before the captured range — Save must still
    // wrap the ORIGINAL word, not whatever slid into the stale offsets.
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('intro ', 1, 1));
    });
    act(() => {
      fireEvent.change(query<HTMLTextAreaElement>('critic-compose-input') as HTMLTextAreaElement, {
        target: { value: 'still anchored' },
      });
      fireEvent.click(query<HTMLButtonElement>('critic-compose-save') as HTMLButtonElement);
    });

    expect(editor.view.dom.querySelector('[data-critic-highlight]')?.textContent).toBe('beta');
    expect(
      editor.view.dom.querySelector('[data-critic-comment]')?.getAttribute('data-critic-comment'),
    ).toBe('still anchored');
  });

  test('the opening mousedown must not close the card it just opened; a later outside mousedown still closes', () => {
    // Real-browser interleaving this pins: React flushes the outside-close
    // effect synchronously for discrete events, so its document listener
    // attaches while the opening mousedown is STILL PROPAGATING toward
    // document — and receives it. Without the openingEventRef identity
    // guard, the card closes the same instant it opens (the button appears
    // dead). jsdom flushes effects only after dispatch completes, so the
    // interleaving is replayed by re-dispatching the SAME event object on
    // document after the open.
    const editor = mountEditor('<p>alpha beta gamma</p>');
    renderButton(editor);
    const { from, to } = rangeOf(editor, 'beta');
    selectRange(editor, from, to);

    const opening = createEvent.mouseDown(button(), { bubbles: true, cancelable: true });
    act(() => {
      fireEvent(button(), opening);
    });
    expect(query('critic-compose-input')).not.toBeNull();

    // The same in-flight event reaching document is NOT an outside click.
    act(() => {
      document.dispatchEvent(opening);
    });
    expect(query('critic-compose-input')).not.toBeNull();

    // A genuinely new outside mousedown still closes the card.
    act(() => {
      fireEvent.mouseDown(document.body);
    });
    expect(query('critic-compose-input')).toBeNull();
  });

  test('losing active-doc status closes an open compose card', () => {
    const editor = mountEditor('<p>alpha beta gamma</p>');
    const { rerender } = renderButton(editor);
    openCompose(editor, 'beta');
    expect(query('critic-compose-input')).not.toBeNull();

    rerender(
      <TooltipProvider>
        <CriticCommentBubbleButton editor={editor} composeEnabled={false} tooltipKey={0} />
      </TooltipProvider>,
    );
    expect(query('critic-compose-input')).toBeNull();
  });
});

describe('CriticCommentBubbleButton — ⌥⌘M keyboard shortcut', () => {
  /** ctrl+meta+alt matches the `comment-on-selection` chord on BOTH match
   *  platforms (anyMod + allowExtraModifiers), keeping the test independent
   *  of jsdom's reported platform. */
  function chordEvent(): KeyboardEvent {
    return new KeyboardEvent('keydown', {
      code: 'KeyM',
      key: 'm',
      ctrlKey: true,
      metaKey: true,
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
  }

  test('opens compose for a valid selection and claims the keypress', () => {
    const editor = mountEditor('<p>alpha beta gamma</p>');
    renderButton(editor);
    const { from, to } = rangeOf(editor, 'beta');
    selectRange(editor, from, to);

    const chord = chordEvent();
    act(() => {
      window.dispatchEvent(chord);
    });
    expect(query('critic-compose-input')).not.toBeNull();
    expect(chord.defaultPrevented).toBe(true);
  });

  test('falls through unclaimed on a collapsed selection', () => {
    const editor = mountEditor('<p>alpha beta gamma</p>');
    renderButton(editor);

    const chord = chordEvent();
    act(() => {
      window.dispatchEvent(chord);
    });
    expect(query('critic-compose-input')).toBeNull();
    expect(chord.defaultPrevented).toBe(false);
  });

  test('inert while this editor is not the active doc', () => {
    const editor = mountEditor('<p>alpha beta gamma</p>');
    renderButton(editor, false);
    const { from, to } = rangeOf(editor, 'beta');
    selectRange(editor, from, to);

    const chord = chordEvent();
    act(() => {
      window.dispatchEvent(chord);
    });
    expect(query('critic-compose-input')).toBeNull();
    expect(chord.defaultPrevented).toBe(false);
  });
});
