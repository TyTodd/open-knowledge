/**
 * CriticCommentsPanel — DOM-tier tests (jsdom preload via `bun run
 * test:dom`). PascalCase filename keeps this out of the unit-tier
 * `bun test critic` substring filter (no jsdom there).
 *
 * Exercises the Comments tab against a REAL mounted editor registered in the
 * active-editor registry (the panel's data source, CriticReviewBadge
 * precedent): one card per comment atom in document order with the right
 * context line per kind (anchored / suggestion rationale / doc-level),
 * ✓ resolve and ✗ reject dispatching the tag-removal transactions, card
 * click parking the caret at the anchor, and focus behavior driven by
 * doc-click focus requests (critic-comment-events).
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
import { CriticCommentsPanel } from './CriticCommentsPanel';

const DOC_NAME = 'notes/comments-panel.md';
const mounted: { editor: Editor; docName: string }[] = [];

function mountRegisteredEditor(content: string): Editor {
  const editor = mountLightEditor({
    content,
    extensions: [CriticAddMark, CriticDelMark, CriticHighlightMark, CriticCommentNode],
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

function cardEls(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-testid="critic-comment-card"]')];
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

describe('CriticCommentsPanel — card list', () => {
  test('one card per atom in document order, with per-kind context lines', () => {
    mountRegisteredEditor(
      '<p><span data-critic-comment="doc note"></span>lead ' +
        '<span data-critic-highlight>anchor</span><span data-critic-comment="on anchor"></span> mid ' +
        '<span data-critic-del data-critic-sub="true">old</span><span data-critic-add data-critic-sub="true">new</span><span data-critic-comment="why"></span> tail</p>',
    );
    renderPanel();

    const cards = cardEls();
    expect(cards).toHaveLength(3);
    expect(cards.map((card) => within(card, 'comment-text').textContent)).toEqual([
      'doc note',
      'on anchor',
      'why',
    ]);
    expect(within(cards[0] as HTMLElement, 'comment-context').textContent).toContain(
      'Whole document',
    );
    expect(within(cards[1] as HTMLElement, 'comment-context').textContent).toContain('anchor');
    const rationaleContext = within(cards[2] as HTMLElement, 'comment-context').textContent ?? '';
    expect(rationaleContext).toContain('On suggestion');
    expect(rationaleContext).toContain('new');
    expect(document.querySelector('[data-testid="comments-count"]')?.textContent).toBe('3');
  });

  test('empty state when the doc has no comments', () => {
    mountRegisteredEditor('<p>plain <span data-critic-add>green</span> prose</p>');
    renderPanel();
    expect(cardEls()).toHaveLength(0);
    expect(document.querySelector('[data-slot="panel-empty"]')).not.toBeNull();
  });
});

describe('CriticCommentsPanel — resolve / reject', () => {
  test('✓ resolve deletes the atom AND unwraps the paired highlight (text kept)', () => {
    const editor = mountRegisteredEditor(
      '<p>intro <span data-critic-highlight>anchor</span><span data-critic-comment="note"></span> outro</p>',
    );
    renderPanel();

    act(() => {
      fireEvent.click(within(cardEls()[0] as HTMLElement, 'comment-resolve-button'));
    });

    expect(editor.state.doc.textContent).toBe('intro anchor outro');
    expect(editor.view.dom.querySelector('[data-critic-highlight]')).toBeNull();
    expect(editor.view.dom.querySelector('[data-critic-comment]')).toBeNull();
    expect(cardEls()).toHaveLength(0); // immediate re-scan, no debounce wait
  });

  test('✗ reject has the same tag-removal semantics via its own handler', () => {
    const editor = mountRegisteredEditor(
      '<p>intro <span data-critic-highlight>anchor</span><span data-critic-comment="note"></span> outro</p>',
    );
    renderPanel();

    act(() => {
      fireEvent.click(within(cardEls()[0] as HTMLElement, 'comment-reject-button'));
    });

    expect(editor.state.doc.textContent).toBe('intro anchor outro');
    expect(editor.view.dom.querySelector('[data-critic-comment]')).toBeNull();
    expect(cardEls()).toHaveLength(0);
  });

  test('resolving a suggestion rationale leaves the suggestion (and its review) intact', () => {
    const editor = mountRegisteredEditor(
      '<p>a <span data-critic-del>red</span><span data-critic-comment="why"></span> b</p>',
    );
    renderPanel();

    act(() => {
      fireEvent.click(within(cardEls()[0] as HTMLElement, 'comment-resolve-button'));
    });

    expect(editor.view.dom.querySelector('[data-critic-comment]')).toBeNull();
    expect(editor.view.dom.querySelector('[data-critic-del]')?.textContent).toBe('red');
    expect(cardEls()).toHaveLength(0);
  });
});

describe('CriticCommentsPanel — focus and navigation', () => {
  test('a doc-click focus request focuses the matching card', () => {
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

    const cards = cardEls();
    expect(cards[1]?.getAttribute('data-focused')).toBe('true');
    expect(cards[0]?.getAttribute('data-focused')).toBeNull();
  });

  test('a pending request raised BEFORE mount focuses on mount (tab-switch path)', () => {
    const editor = mountRegisteredEditor(
      '<p><span data-critic-highlight>anchor</span><span data-critic-comment="note"></span></p>',
    );
    const target = collectCriticCommentCards(editor.state.doc)[0];
    if (!target) throw new Error('missing target card');
    requestCommentFocus({ docName: DOC_NAME, pos: target.pos });

    renderPanel();
    expect(cardEls()[0]?.getAttribute('data-focused')).toBe('true');
  });

  test('requests for another doc are ignored', () => {
    mountRegisteredEditor(
      '<p><span data-critic-highlight>anchor</span><span data-critic-comment="note"></span></p>',
    );
    renderPanel();
    act(() => {
      requestCommentFocus({ docName: 'other/doc.md', pos: 1 });
    });
    expect(cardEls()[0]?.getAttribute('data-focused')).toBeNull();
  });

  test('card click parks the caret at the run start and focuses the card', () => {
    const editor = mountRegisteredEditor(
      '<p>intro <span data-critic-highlight>anchor</span><span data-critic-comment="note"></span> outro</p>',
    );
    renderPanel();
    const card = collectCriticCommentCards(editor.state.doc)[0];
    if (!card) throw new Error('missing card');

    act(() => {
      fireEvent.click(within(cardEls()[0] as HTMLElement, 'comment-jump-button'));
    });

    expect(editor.state.selection.from).toBe(card.runFrom);
    expect(editor.state.selection.empty).toBe(true); // collapsed — no bubble menu
    expect(cardEls()[0]?.getAttribute('data-focused')).toBe('true');
  });
});
