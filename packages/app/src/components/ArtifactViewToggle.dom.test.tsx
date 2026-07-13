import { afterEach, describe, expect, mock, test } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';

mock.module('@lingui/react/macro', () => ({
  Trans: ({ children }: { children: ReactNode }) => <>{children}</>,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));

describe('ArtifactViewToggle', () => {
  afterEach(() => cleanup());

  async function renderToggle(
    view: 'rendered' | 'raw',
    onViewChange = () => {},
    assetPath = 'data/board.json',
  ) {
    const { ArtifactViewToggle } = await import('./ArtifactViewToggle');
    render(
      <TooltipProvider>
        <ArtifactViewToggle view={view} onViewChange={onViewChange} assetPath={assetPath} />
      </TooltipProvider>,
    );
  }

  test('renders a rendered option marked by the AI sparkle glyph', async () => {
    await renderToggle('rendered');
    const rendered = screen.getByRole('radio', { name: 'Rendered view' });
    expect(rendered).toBeTruthy();
    expect(rendered.querySelector('.lucide-sparkles')).toBeTruthy();
  });

  test('marks the raw option with the file tree JSON glyph for a .json artifact', async () => {
    await renderToggle('rendered');
    const raw = screen.getByRole('radio', { name: 'Raw view' });
    const icon = raw.querySelector('[data-testid="file-tree-builtin-icon"]');
    expect(icon).toBeTruthy();
    // Same per-extension glyph the sidebar uses — NOT the generic file icon.
    expect(icon?.getAttribute('data-icon-token')).toBe('file-tree-builtin-json');
    expect(icon?.querySelector('use')?.getAttribute('href')).toBe('#file-tree-builtin-json');
  });

  test('marks the raw option with the table glyph for a .csv artifact', async () => {
    await renderToggle('rendered', () => {}, 'data/rows.csv');
    const icon = screen
      .getByRole('radio', { name: 'Raw view' })
      .querySelector('[data-testid="file-tree-builtin-icon"]');
    expect(icon?.getAttribute('data-icon-token')).toBe('file-tree-builtin-table');
  });

  test('reflects the active view via aria-checked', async () => {
    await renderToggle('raw');
    expect(screen.getByRole('radio', { name: 'Raw view' }).getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(screen.getByRole('radio', { name: 'Rendered view' }).getAttribute('aria-checked')).toBe(
      'false',
    );
  });

  test('selecting the raw option reports the raw view', async () => {
    let picked: string | null = null;
    await renderToggle('rendered', (v) => {
      picked = v;
    });
    fireEvent.click(screen.getByRole('radio', { name: 'Raw view' }));
    expect(picked).toBe('raw');
  });

  test('selecting the rendered option reports the rendered view', async () => {
    let picked: string | null = null;
    await renderToggle('raw', (v) => {
      picked = v;
    });
    fireEvent.click(screen.getByRole('radio', { name: 'Rendered view' }));
    expect(picked).toBe('rendered');
  });
});
