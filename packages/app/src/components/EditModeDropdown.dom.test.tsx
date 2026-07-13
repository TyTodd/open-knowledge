/**
 * EditModeDropdown — DOM tests for the top-bar edit-intent picker. Verifies
 * the trigger reflects the persisted intent (Editing / Suggesting) via the
 * EditIntentProvider. The full click-through-Radix-listbox flow is left to the
 * E2E tier; the switching/persistence logic itself is unit-tested in
 * use-edit-intent.test.ts.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';

mock.module('@lingui/react/macro', () => ({
  Trans: ({ children }: { children: ReactNode }) => <>{children}</>,
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((acc, part, index) => `${acc}${part}${values[index] ?? ''}`, ''),
  }),
}));

const STORAGE_KEY = 'ok-edit-intent-v1';

async function renderDropdown() {
  const { EditModeDropdown } = await import('./EditModeDropdown');
  const { EditIntentProvider } = await import('@/editor/edit-intent-context');
  render(
    <EditIntentProvider>
      <EditModeDropdown />
    </EditIntentProvider>,
  );
}

describe('EditModeDropdown', () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  test('renders the trigger and defaults to Editing', async () => {
    await renderDropdown();
    const trigger = screen.getByTestId('edit-mode-dropdown');
    expect(trigger).toBeDefined();
    expect(trigger.textContent).toContain('Editing');
    expect(trigger.textContent).not.toContain('Suggesting');
  });

  test('reflects a persisted Suggesting intent', async () => {
    localStorage.setItem(STORAGE_KEY, 'suggesting');
    await renderDropdown();
    const trigger = screen.getByTestId('edit-mode-dropdown');
    expect(trigger.textContent).toContain('Suggesting');
  });

  test('exposes an accessible label', async () => {
    await renderDropdown();
    expect(screen.getByLabelText('Editing mode')).toBeDefined();
  });
});
