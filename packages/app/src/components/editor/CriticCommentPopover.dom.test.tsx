/**
 * CriticCommentPopover — DOM-tier tests (jsdom preload via `bun run
 * test:dom`). Compose-only since the sidebar Comments tab replaced the
 * click-to-read card: the popover drafts a new comment and reports the Save
 * intent to its owner (CriticCommentBubbleButton, which dispatches the wrap
 * transaction) — no REST, no cache. A false `onSubmit` return keeps the card
 * open with the inline failure note (the captured range stopped validating).
 */

import { afterEach, describe, expect, mock, test } from 'bun:test';
import type { ReactNode } from 'react';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';

mock.module('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));

import { cleanup, fireEvent, render } from '@testing-library/react';
import { CriticCommentPopover } from './CriticCommentPopover';

interface Handlers {
  submitted: string[];
  closed: number;
}

function renderPopover(submitResult = true) {
  const handlers: Handlers = { submitted: [], closed: 0 };
  const utils = render(
    <CriticCommentPopover
      position={{ left: 10, top: 10 }}
      onSubmit={(text) => {
        handlers.submitted.push(text);
        return submitResult;
      }}
      onClose={() => {
        handlers.closed += 1;
      }}
    />,
  );
  return { handlers, baseElement: utils.baseElement };
}

function query<T extends HTMLElement>(base: Element, testid: string): T {
  const el = base.querySelector<T>(`[data-testid="${testid}"]`);
  if (!el) throw new Error(`missing [data-testid="${testid}"]`);
  return el;
}

afterEach(() => {
  cleanup();
});

describe('CriticCommentPopover — compose', () => {
  test('renders an empty compose dialog portaled to body', () => {
    const { baseElement } = renderPopover();
    const dialog = baseElement.querySelector('[data-ok-critic-popover]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('role')).toBe('dialog');
    expect(query<HTMLTextAreaElement>(baseElement, 'critic-compose-input').value).toBe('');
  });

  test('Save is disabled while empty, then reports the trimmed draft and closes', () => {
    const { handlers, baseElement } = renderPopover();
    const save = query<HTMLButtonElement>(baseElement, 'critic-compose-save');
    expect(save.disabled).toBe(true);

    fireEvent.change(query<HTMLTextAreaElement>(baseElement, 'critic-compose-input'), {
      target: { value: '  tighten this  ' },
    });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);

    expect(handlers.submitted).toEqual(['tighten this']);
    expect(handlers.closed).toBe(1);
  });

  test('a rejected submit keeps the card open with the failure note (draft preserved)', () => {
    const { handlers, baseElement } = renderPopover(/* submitResult */ false);
    const input = query<HTMLTextAreaElement>(baseElement, 'critic-compose-input');
    fireEvent.change(input, { target: { value: 'too late' } });
    fireEvent.click(query<HTMLButtonElement>(baseElement, 'critic-compose-save'));

    expect(handlers.submitted).toEqual(['too late']);
    expect(handlers.closed).toBe(0);
    expect(baseElement.querySelector('[data-testid="critic-compose-error"]')).not.toBeNull();
    expect(input.value).toBe('too late');
  });

  test('⌘/Ctrl+Enter in the textarea submits the trimmed draft', () => {
    const { handlers, baseElement } = renderPopover();
    const input = query<HTMLTextAreaElement>(baseElement, 'critic-compose-input');
    fireEvent.change(input, { target: { value: '  quick save  ' } });
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });

    expect(handlers.submitted).toEqual(['quick save']);
    expect(handlers.closed).toBe(1);
  });

  test('⌘/Ctrl+Enter on an empty draft does nothing', () => {
    const { handlers, baseElement } = renderPopover();
    const input = query<HTMLTextAreaElement>(baseElement, 'critic-compose-input');
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });

    expect(handlers.submitted).toHaveLength(0);
    expect(handlers.closed).toBe(0);
  });

  test('Cancel closes without submitting', () => {
    const { handlers, baseElement } = renderPopover();
    fireEvent.change(query<HTMLTextAreaElement>(baseElement, 'critic-compose-input'), {
      target: { value: 'discarded' },
    });
    fireEvent.click(query<HTMLButtonElement>(baseElement, 'critic-compose-cancel'));
    expect(handlers.submitted).toHaveLength(0);
    expect(handlers.closed).toBe(1);
  });
});
