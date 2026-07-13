// Artifacts feature — constants shared across core/server/app.
//
// An "artifact" is a data file (`.json`/`.csv`) rendered through a user-supplied
// renderer file (`.html`/`.jsx`/`.tsx`) with two-way sync. Renderers and the
// mapping manifest live under `.ok/artifacts/`, which is COMMITTED (unlike
// `.ok/local/`) so the views travel with the project. Pure string constants —
// no `node:path` — so this module is browser-safe and core stays server-free.

import { OK_DIR } from '../constants/ok-dir.ts';

/** Directory name under `.ok/` for renderers + the manifest. */
export const ARTIFACTS_DIRNAME = 'artifacts';

/** Project-relative path of the artifacts directory: `.ok/artifacts`. */
export const ARTIFACTS_DIR = `${OK_DIR}/${ARTIFACTS_DIRNAME}`;

/** Manifest filename inside `.ok/artifacts/`. */
export const ARTIFACTS_MANIFEST_FILENAME = 'manifest.json';

/** Project-relative path of the manifest: `.ok/artifacts/manifest.json`. */
export const ARTIFACTS_MANIFEST_PATH = `${ARTIFACTS_DIR}/${ARTIFACTS_MANIFEST_FILENAME}`;

/**
 * Renderer file extensions the artifact viewer knows how to execute.
 * `html`/`htm` render inline; `jsx`/`tsx` are transpiled (sucrase) then run.
 */
export const ARTIFACT_RENDERER_EXTENSIONS: ReadonlySet<string> = new Set([
  'html',
  'htm',
  'jsx',
  'tsx',
]);

/**
 * Data file extensions eligible for artifact rendering + two-way sync (v1).
 * Both are text formats that round-trip through `Y.Text('source')`.
 */
export const ARTIFACT_DATA_EXTENSIONS: ReadonlySet<string> = new Set(['json', 'csv']);

/**
 * Size cap for a synced data doc. Mirrors the read-only TextViewer 1 MiB cap's
 * intent but is a touch larger since data files (tables) run bigger than the
 * incidental text files TextViewer serves. Files over the cap fall back to the
 * read-only text view rather than entering the CRDT sync pipeline.
 */
export const ARTIFACT_DATA_MAX_BYTES = 2 * 1024 * 1024;

/** True when `ext` (lowercased, no dot) names a renderer file type. */
export function isArtifactRendererExt(ext: string): boolean {
  return ARTIFACT_RENDERER_EXTENSIONS.has(ext.toLowerCase());
}

/** True when `ext` (lowercased, no dot) names a syncable data file type. */
export function isArtifactDataExt(ext: string): boolean {
  return ARTIFACT_DATA_EXTENSIONS.has(ext.toLowerCase());
}

/** True when the renderer path is a transpiled (JSX/TSX) renderer. */
export function isTranspiledRenderer(rendererPath: string): boolean {
  const lastDot = rendererPath.lastIndexOf('.');
  if (lastDot < 0) return false;
  const ext = rendererPath.slice(lastDot + 1).toLowerCase();
  return ext === 'jsx' || ext === 'tsx';
}
