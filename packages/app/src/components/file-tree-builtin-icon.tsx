import { createFileTreeIconResolver, getBuiltInSpriteSheet } from '@pierre/trees';
import type { ComponentProps } from 'react';
import { useEffect } from 'react';
import { cn } from '@/lib/utils.ts';

/**
 * Renders the SAME per-extension glyph the file-tree sidebar shows for a file,
 * standalone in light DOM.
 *
 * The sidebar (`FileTree.tsx`) paints file icons from `@pierre/trees`' `complete`
 * built-in sprite — `.json` → a JSON glyph, `.csv`/`.tsv`/`.xlsx` → a table
 * glyph, unknown types → Pierre's generic `default` glyph — but that sprite is
 * injected into each tree's shadow DOM, so a light-DOM `<use>` can't reach it.
 * To reuse a glyph outside the tree we inject the same sprite once into light
 * DOM and `<use>` its `<symbol>`s by id. The app's own `FileEntryIcon` only
 * special-cases markdown/media and otherwise falls back to a generic file icon,
 * which is why it doesn't match the tree for data files.
 *
 * Pierre's built-in file symbols are 16×16 and `fill="currentColor"`, so the
 * icon is monochrome and inherits the surrounding text color — matching sibling
 * icons in a segmented toggle rather than the tree's semantic per-type tint.
 */

const SPRITE_DOM_ID = 'pierre-file-tree-builtin-sprite';

/** Inject Pierre's `complete` sprite into light DOM once (idempotent). */
function ensureSpriteInjected(): void {
  if (typeof document === 'undefined' || !document.body) return;
  if (document.getElementById(SPRITE_DOM_ID) !== null) return;
  const holder = document.createElement('div');
  holder.id = SPRITE_DOM_ID;
  holder.style.display = 'none';
  // `getBuiltInSpriteSheet` returns a full `<svg data-icon-sprite>…</svg>` of
  // `<symbol>` defs — set as innerHTML so the symbols become `<use>`-referenceable.
  holder.innerHTML = getBuiltInSpriteSheet('complete');
  document.body.appendChild(holder);
}

// Built-in file-icon resolver mirroring FileTree's `icons.set: 'complete'`.
// `resolveIcon('file-tree-icon-file', path)` maps a path to a
// `file-tree-builtin-<token>` symbol id (json / table / … / always at least
// `default`). Pure — no sprite needed — so it can run before injection.
const iconResolver = createFileTreeIconResolver({ set: 'complete' });

// The resolver omits `viewBox` for built-in tokens; every built-in file symbol
// is 16×16, so pin it.
const BUILTIN_VIEWBOX = '0 0 16 16';

/** The `file-tree-builtin-<token>` symbol id the file tree would use for `path`. */
export function fileTreeBuiltinSymbolId(path: string): string {
  return iconResolver.resolveIcon('file-tree-icon-file', path).name;
}

export function FileTreeBuiltinFileIcon({
  path,
  className,
  ...props
}: { path: string; className?: string } & ComponentProps<'svg'>) {
  // Inject on mount rather than during render (no render side effects). The
  // sprite persists on `document.body` for the page, so only the very first
  // icon of the session waits a frame; every later mount resolves immediately.
  useEffect(() => {
    ensureSpriteInjected();
  }, []);

  const symbolId = fileTreeBuiltinSymbolId(path);
  return (
    <svg
      viewBox={BUILTIN_VIEWBOX}
      aria-hidden="true"
      className={cn('shrink-0', className)}
      data-testid="file-tree-builtin-icon"
      data-icon-token={symbolId}
      {...props}
    >
      <use href={`#${symbolId}`} />
    </svg>
  );
}
