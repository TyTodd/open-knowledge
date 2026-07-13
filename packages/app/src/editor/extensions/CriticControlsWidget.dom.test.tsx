/**
 * Critic inline ✓/✗ controls — DOM-tier tests (jsdom preload via `bun run
 * test:dom`). PascalCase filename keeps this out of the unit-tier
 * `bun test critic` substring filter (no jsdom there).
 *
 * Exercises the widget decorations against a REAL mounted editor (StarterKit
 * + core critic marks/atom + CriticReview): one controls row per SUGGESTION
 * run (comment-carrying non-suggestion runs review in the Comments sidebar
 * and get none), ✓/✗ dispatch the accept/reject transforms as local
 * transactions, and the row disappears once its run is resolved. Adapted
 * from the retired sidecar AnnotationSuggestWidget.dom.test.tsx (same button
 * contract: aria-labels, non-editable island).
 */

import { afterEach, describe, expect, mock, test } from 'bun:test';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';

mock.module('@lingui/core/macro', () => ({ t: renderLinguiTemplate }));

import {
  CriticAddMark,
  CriticCommentNode,
  CriticDelMark,
  CriticHighlightMark,
} from '@inkeep/open-knowledge-core';
import { fireEvent } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { mountLightEditor } from '../editor-rig.test-helper';
import { CriticReview } from './critic-review';
import { collectCriticRuns } from './critic-runs';

const mounted: Editor[] = [];

function mountEditor(content: string): Editor {
  const editor = mountLightEditor({
    content,
    extensions: [
      CriticAddMark,
      CriticDelMark,
      CriticHighlightMark,
      CriticCommentNode,
      CriticReview,
    ],
  });
  mounted.push(editor);
  return editor;
}

function controlsRows(editor: Editor): HTMLElement[] {
  return [...editor.view.dom.querySelectorAll<HTMLElement>('.ok-critic-controls')];
}

function buttonIn(row: HTMLElement, selector: string): HTMLButtonElement {
  const button = row.querySelector<HTMLButtonElement>(selector);
  if (!button) throw new Error(`missing ${selector}`);
  return button;
}

afterEach(() => {
  for (const editor of mounted.splice(0)) {
    const host = editor.view.dom.closest('body > *');
    editor.destroy();
    host?.remove();
  }
});

describe('critic controls widget — structure', () => {
  test('one non-editable row with labeled ✓/✗ per critic run', () => {
    const editor = mountEditor('<p>keep <span data-critic-del>red</span> tail</p>');
    const rows = controlsRows(editor);
    expect(rows).toHaveLength(1);
    const row = rows[0] as HTMLElement;
    expect(row.getAttribute('contenteditable')).toBe('false');
    expect(buttonIn(row, '.ok-critic-accept').getAttribute('aria-label')).toBe('Accept suggestion');
    expect(buttonIn(row, '.ok-critic-reject').getAttribute('aria-label')).toBe('Reject suggestion');
  });

  test('a substitution pair renders ONE controls row (one run)', () => {
    const editor = mountEditor(
      '<p>a <span data-critic-del data-critic-sub="true">old</span><span data-critic-add data-critic-sub="true">new</span> b</p>',
    );
    expect(collectCriticRuns(editor.state.doc)).toHaveLength(1);
    expect(controlsRows(editor)).toHaveLength(1);
  });

  test('highlight + adjacent comment atom renders NO controls row (sidebar reviews it)', () => {
    const editor = mountEditor(
      '<p>a <span data-critic-highlight>range</span><span data-critic-comment="note"></span> b</p>',
    );
    expect(collectCriticRuns(editor.state.doc)).toHaveLength(1);
    expect(controlsRows(editor)).toHaveLength(0);
  });

  test('a comment-only run renders NO controls row', () => {
    const editor = mountEditor('<p>a <span data-critic-comment="doc note"></span> b</p>');
    expect(collectCriticRuns(editor.state.doc)).toHaveLength(1);
    expect(controlsRows(editor)).toHaveLength(0);
  });

  test('a sub pair with trailing rationale comment KEEPS its row', () => {
    const editor = mountEditor(
      '<p>a <span data-critic-del data-critic-sub="true">old</span><span data-critic-add data-critic-sub="true">new</span><span data-critic-comment="because"></span> b</p>',
    );
    expect(collectCriticRuns(editor.state.doc)).toHaveLength(1);
    expect(controlsRows(editor)).toHaveLength(1);
  });

  test('separate runs get separate rows', () => {
    const editor = mountEditor(
      '<p><span data-critic-del>a</span> mid <span data-critic-add>b</span></p>',
    );
    expect(controlsRows(editor)).toHaveLength(2);
  });
});

describe('critic controls widget — actions', () => {
  test('✓ on a del run deletes the red text and removes the row', () => {
    const editor = mountEditor('<p>keep <span data-critic-del>red</span> tail</p>');
    fireEvent.click(buttonIn(controlsRows(editor)[0] as HTMLElement, '.ok-critic-accept'));
    expect(editor.state.doc.textContent).toBe('keep  tail');
    expect(collectCriticRuns(editor.state.doc)).toHaveLength(0);
    expect(controlsRows(editor)).toHaveLength(0);
  });

  test('✗ on a del run keeps the text and drops the mark', () => {
    const editor = mountEditor('<p>keep <span data-critic-del>red</span> tail</p>');
    fireEvent.click(buttonIn(controlsRows(editor)[0] as HTMLElement, '.ok-critic-reject'));
    expect(editor.state.doc.textContent).toBe('keep red tail');
    expect(collectCriticRuns(editor.state.doc)).toHaveLength(0);
    expect(editor.view.dom.querySelector('[data-critic-del]')).toBeNull();
  });

  test('✓ on a sub run resolves BOTH halves in one transaction', () => {
    const editor = mountEditor(
      '<p>a <span data-critic-del data-critic-sub="true">old</span><span data-critic-add data-critic-sub="true">new</span> b</p>',
    );
    fireEvent.click(buttonIn(controlsRows(editor)[0] as HTMLElement, '.ok-critic-accept'));
    expect(editor.state.doc.textContent).toBe('a new b');
    expect(collectCriticRuns(editor.state.doc)).toHaveLength(0);
  });

  test('✓ on a rationale-trailing sub run resolves the halves AND the comment atom', () => {
    const editor = mountEditor(
      '<p>a <span data-critic-del data-critic-sub="true">old</span><span data-critic-add data-critic-sub="true">new</span><span data-critic-comment="because"></span> b</p>',
    );
    fireEvent.click(buttonIn(controlsRows(editor)[0] as HTMLElement, '.ok-critic-accept'));
    expect(editor.state.doc.textContent).toBe('a new b');
    expect(editor.view.dom.querySelector('[data-critic-comment]')).toBeNull();
    expect(collectCriticRuns(editor.state.doc)).toHaveLength(0);
  });
});
