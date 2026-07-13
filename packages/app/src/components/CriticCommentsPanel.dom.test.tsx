/**
 * CriticCommentsPanel — DOM-tier tests (jsdom preload via `bun run
 * test:dom`). PascalCase filename keeps this out of the unit-tier
 * `bun test critic` substring filter (no jsdom there).
 *
 * Exercises the Comments tab against a REAL mounted editor registered in the
 * active-editor registry (the panel's data source):
 *   - SUGGESTION cards (Replace:/Add: diff) with ✓ accept / ✗ reject applying
 *     the run transforms (needs the CriticReview plugin, which owns the run
 *     state dispatchCriticAction reads);
 *   - COMMENT cards with ✓ resolve and a ✎ edit toggle (rewrites the atom's
 *     text in place; no reject);
 *   - merged, document-order list; card-click caret parking; doc-click focus
 *     for both comment atoms and suggestion runs.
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
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { requestCommentFocus } from '@/components/critic-comment-events';
import { TooltipProvider } from '@/components/ui/tooltip';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { mountLightEditor } from '@/editor/editor-rig.test-helper';
import { collectCriticCommentCards } from '@/editor/extensions/critic-comment-cards';
import { CriticReview } from '@/editor/extensions/critic-review';
import { collectCriticSuggestionCards } from '@/editor/extensions/critic-suggestion-cards';
import { CriticCommentsPanel } from './CriticCommentsPanel';

const DOC_NAME = 'notes/comments-panel.md';
const mounted: { editor: Editor; docName: string }[] = [];

function mountRegisteredEditor(content: string): Editor {
  const editor = mountLightEditor({
    content,
    // CriticReview registers the plugin whose run state the suggestion
    // accept/reject (dispatchCriticAction) reads.
    extensions: [
      CriticAddMark,
      CriticDelMark,
      CriticHighlightMark,
      CriticCommentNode,
      CriticReview,
    ],
  });
  registerEditor(DOC_NAME, editor);
  mounted.push({ editor, docName: DOC_NAME });
  return editor;
}

function renderPanel() {
  return render(
    <TooltipProvider>
      <CriticCommentsPanel docName={DOC_NAME} />
    </TooltipProvider>,
  );
}

function commentCards(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-testid="critic-comment-card"]')];
}

function suggestionCards(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-testid="critic-suggestion-card"]')];
}

function within<T extends HTMLElement>(card: HTMLElement, testid: string): T {
  const el = card.querySelector<T>(`[data-testid="${testid}"]`);
  if (!el) throw new Error(`missing [data-testid="${testid}"] in card`);
  return el;
}

afterEach(() => {
  cleanup();
  for (const { editor, docName } of mounted.splice(0)) {
    const host = editor.view.dom.closest('body > *');
    unregisterEditor(docName, editor);
    editor.destroy();
    host?.remove();
  }
});

describe('CriticCommentsPanel — mixed review list', () => {
  test('suggestion and comment cards coexist, counted together in document order', () => {
    mountRegisteredEditor(
      '<p><span data-critic-comment="doc note"></span>lead ' +
        '<span data-critic-del data-critic-sub="true">old</span><span data-critic-add data-critic-sub="true">new</span> mid ' +
        '<span data-critic-highlight>anchor</span><span data-critic-comment="on anchor"></span> tail</p>',
    );
    renderPanel();

    expect(suggestionCards()).toHaveLength(1);
    expect(commentCards()).toHaveLength(2);
    expect(document.querySelector('[data-testid="comments-count"]')?.textContent).toBe('3');
  });

  test('a rationale on a suggestion folds into the suggestion card (no separate comment card)', () => {
    mountRegisteredEditor(
      '<p>a <span data-critic-del data-critic-sub="true">old</span><span data-critic-add data-critic-sub="true">new</span><span data-critic-comment="because clearer"></span> b</p>',
    );
    renderPanel();

    expect(commentCards()).toHaveLength(0);
    expect(suggestionCards()).toHaveLength(1);
    expect(within(suggestionCards()[0] as HTMLElement, 'suggestion-rationale').textContent).toBe(
      'because clearer',
    );
  });

  test('empty state when the doc has neither suggestions nor comments', () => {
    mountRegisteredEditor('<p>plain prose only</p>');
    renderPanel();
    expect(suggestionCards()).toHaveLength(0);
    expect(commentCards()).toHaveLength(0);
    expect(document.querySelector('[data-slot="panel-empty"]')).not.toBeNull();
  });
});

describe('CriticCommentsPanel — suggestion diff display', () => {
  test('a substitution shows Replace: old / Add: new', () => {
    mountRegisteredEditor(
      '<p>a <span data-critic-del data-critic-sub="true">old</span><span data-critic-add data-critic-sub="true">new</span> b</p>',
    );
    renderPanel();
    const card = suggestionCards()[0] as HTMLElement;
    expect(card.getAttribute('data-suggestion-kind')).toBe('replace');
    expect(within(card, 'suggestion-deleted').textContent).toBe('old');
    expect(within(card, 'suggestion-added').textContent).toBe('new');
  });

  test('an insertion shows only the added text', () => {
    mountRegisteredEditor('<p>keep <span data-critic-add>added</span> tail</p>');
    renderPanel();
    const card = suggestionCards()[0] as HTMLElement;
    expect(card.getAttribute('data-suggestion-kind')).toBe('insert');
    expect(within(card, 'suggestion-added').textContent).toBe('added');
    expect(card.querySelector('[data-testid="suggestion-deleted"]')).toBeNull();
  });

  test('a deletion shows only the deleted text', () => {
    mountRegisteredEditor('<p>keep <span data-critic-del>gone</span> tail</p>');
    renderPanel();
    const card = suggestionCards()[0] as HTMLElement;
    expect(card.getAttribute('data-suggestion-kind')).toBe('delete');
    expect(within(card, 'suggestion-deleted').textContent).toBe('gone');
    expect(card.querySelector('[data-testid="suggestion-added"]')).toBeNull();
  });
});

describe('CriticCommentsPanel — suggestion accept / reject', () => {
  test('✓ accept applies an insertion (keeps the text, strips the tag)', () => {
    const editor = mountRegisteredEditor('<p>intro <span data-critic-add>added</span> outro</p>');
    renderPanel();

    act(() => {
      fireEvent.click(within(suggestionCards()[0] as HTMLElement, 'suggestion-accept-button'));
    });

    expect(editor.state.doc.textContent).toBe('intro added outro');
    expect(editor.view.dom.querySelector('[data-critic-add]')).toBeNull();
    expect(suggestionCards()).toHaveLength(0);
  });

  test('✗ reject discards an insertion (removes the added text)', () => {
    const editor = mountRegisteredEditor('<p>intro <span data-critic-add>added</span> outro</p>');
    renderPanel();

    act(() => {
      fireEvent.click(within(suggestionCards()[0] as HTMLElement, 'suggestion-reject-button'));
    });

    expect(editor.view.dom.querySelector('[data-critic-add]')).toBeNull();
    expect(editor.state.doc.textContent).toBe('intro  outro');
    expect(suggestionCards()).toHaveLength(0);
  });

  test('✓ accept applies a deletion (removes the red text)', () => {
    const editor = mountRegisteredEditor('<p>intro <span data-critic-del>gone</span> outro</p>');
    renderPanel();

    act(() => {
      fireEvent.click(within(suggestionCards()[0] as HTMLElement, 'suggestion-accept-button'));
    });

    expect(editor.view.dom.querySelector('[data-critic-del]')).toBeNull();
    expect(editor.state.doc.textContent).toBe('intro  outro');
  });
});

describe('CriticCommentsPanel — comment resolve / edit', () => {
  test('✓ resolve deletes the atom AND unwraps the paired highlight (text kept)', () => {
    const editor = mountRegisteredEditor(
      '<p>intro <span data-critic-highlight>anchor</span><span data-critic-comment="note"></span> outro</p>',
    );
    renderPanel();

    act(() => {
      fireEvent.click(within(commentCards()[0] as HTMLElement, 'comment-resolve-button'));
    });

    expect(editor.state.doc.textContent).toBe('intro anchor outro');
    expect(editor.view.dom.querySelector('[data-critic-highlight]')).toBeNull();
    expect(editor.view.dom.querySelector('[data-critic-comment]')).toBeNull();
    expect(commentCards()).toHaveLength(0);
  });

  test('there is no reject button on a comment card', () => {
    mountRegisteredEditor(
      '<p>intro <span data-critic-highlight>anchor</span><span data-critic-comment="note"></span> outro</p>',
    );
    renderPanel();
    const card = commentCards()[0] as HTMLElement;
    expect(card.querySelector('[data-testid="comment-reject-button"]')).toBeNull();
    expect(card.querySelector('[data-testid="comment-edit-button"]')).not.toBeNull();
  });

  test('✎ edit rewrites the comment text in place (highlight anchor untouched)', () => {
    const editor = mountRegisteredEditor(
      '<p>intro <span data-critic-highlight>anchor</span><span data-critic-comment="note"></span> outro</p>',
    );
    renderPanel();

    act(() => {
      fireEvent.click(within(commentCards()[0] as HTMLElement, 'comment-edit-button'));
    });
    // The read-mode text is replaced by the edit form.
    const form = document.querySelector('[data-testid="comment-edit-form"]');
    expect(form).not.toBeNull();
    const input = form?.querySelector<HTMLTextAreaElement>('[data-testid="comment-edit-input"]');
    expect(input?.value).toBe('note');

    act(() => {
      fireEvent.change(input as HTMLTextAreaElement, { target: { value: 'sharper note' } });
      fireEvent.click(
        form?.querySelector('[data-testid="comment-edit-save"]') as HTMLButtonElement,
      );
    });

    // The atom's text changed; the highlight anchor and its text remain.
    const card = commentCards()[0] as HTMLElement;
    expect(within(card, 'comment-text').textContent).toBe('sharper note');
    expect(editor.view.dom.querySelector('[data-critic-highlight]')?.textContent).toBe('anchor');
    expect(
      editor.view.dom.querySelector('[data-critic-comment]')?.getAttribute('data-critic-comment'),
    ).toBe('sharper note');
  });

  test('✎ edit → Cancel discards the draft and leaves the comment unchanged', () => {
    const editor = mountRegisteredEditor(
      '<p>intro <span data-critic-highlight>anchor</span><span data-critic-comment="note"></span> outro</p>',
    );
    renderPanel();

    act(() => {
      fireEvent.click(within(commentCards()[0] as HTMLElement, 'comment-edit-button'));
    });
    const form = document.querySelector('[data-testid="comment-edit-form"]');
    act(() => {
      fireEvent.change(
        form?.querySelector('[data-testid="comment-edit-input"]') as HTMLTextAreaElement,
        { target: { value: 'discard me' } },
      );
      fireEvent.click(
        form?.querySelector('[data-testid="comment-edit-cancel"]') as HTMLButtonElement,
      );
    });

    const card = commentCards()[0] as HTMLElement;
    expect(within(card, 'comment-text').textContent).toBe('note');
    expect(card.querySelector('[data-testid="comment-edit-form"]')).toBeNull();
    expect(
      editor.view.dom.querySelector('[data-critic-comment]')?.getAttribute('data-critic-comment'),
    ).toBe('note');
  });
});

describe('CriticCommentsPanel — focus and navigation', () => {
  test('a doc-click focus request focuses the matching comment card', () => {
    const editor = mountRegisteredEditor(
      '<p><span data-critic-highlight>first</span><span data-critic-comment="one"></span> mid ' +
        '<span data-critic-highlight>second</span><span data-critic-comment="two"></span></p>',
    );
    renderPanel();
    const target = collectCriticCommentCards(editor.state.doc)[1];
    if (!target) throw new Error('missing target card');

    act(() => {
      requestCommentFocus({ docName: DOC_NAME, pos: target.pos });
    });

    const cards = commentCards();
    expect(cards[1]?.getAttribute('data-focused')).toBe('true');
    expect(cards[0]?.getAttribute('data-focused')).toBeNull();
  });

  test('a focus request inside a suggestion run focuses that suggestion card', () => {
    const editor = mountRegisteredEditor('<p>intro <span data-critic-add>added</span> outro</p>');
    renderPanel();
    // A position anywhere inside the add run resolves to the suggestion card.
    const runFrom = collectCriticSuggestionCards(editor.state.doc)[0]?.runFrom;
    if (runFrom === undefined) throw new Error('missing suggestion run');

    act(() => {
      requestCommentFocus({ docName: DOC_NAME, pos: runFrom });
    });

    expect(suggestionCards()[0]?.getAttribute('data-focused')).toBe('true');
  });

  test('a pending request raised BEFORE mount focuses on mount (tab-switch path)', () => {
    const editor = mountRegisteredEditor(
      '<p><span data-critic-highlight>anchor</span><span data-critic-comment="note"></span></p>',
    );
    const target = collectCriticCommentCards(editor.state.doc)[0];
    if (!target) throw new Error('missing target card');
    requestCommentFocus({ docName: DOC_NAME, pos: target.pos });

    renderPanel();
    expect(commentCards()[0]?.getAttribute('data-focused')).toBe('true');
  });

  test('card click parks the caret at the run start and focuses the card', () => {
    const editor = mountRegisteredEditor(
      '<p>intro <span data-critic-highlight>anchor</span><span data-critic-comment="note"></span> outro</p>',
    );
    renderPanel();
    const card = collectCriticCommentCards(editor.state.doc)[0];
    if (!card) throw new Error('missing card');

    act(() => {
      fireEvent.click(within(commentCards()[0] as HTMLElement, 'comment-jump-button'));
    });

    expect(editor.state.selection.from).toBe(card.runFrom);
    expect(editor.state.selection.empty).toBe(true);
    expect(commentCards()[0]?.getAttribute('data-focused')).toBe('true');
  });
});
