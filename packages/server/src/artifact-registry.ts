/**
 * Server-side registry for the artifacts feature.
 *
 * Owns the current `.ok/artifacts/manifest.json` mapping (data file → renderer)
 * and serves renderer bytes (raw HTML, or JSX/TSX transpiled to JS via sucrase).
 * Read-through with an mtime cache: cheap to query per-request, and picks up
 * external manifest/renderer edits without a dedicated watcher in Phase 1. A
 * push watcher (for live-reload + CC1 invalidation) is layered on in a later
 * phase; the read-through path stays correct regardless.
 *
 * Validate-then-keep-last-known-good mirrors the config-doc stance: an invalid
 * manifest on disk does not blow away the working mapping — the last valid
 * manifest stays in force and the parse error is surfaced to the viewer.
 *
 * All renderer path resolution is `realpath` + within-`.ok/artifacts` guarded,
 * so a manifest entry can never escape the artifacts directory.
 */

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import {
  ARTIFACTS_DIR,
  ARTIFACTS_MANIFEST_PATH,
  type ArtifactManifest,
  emptyArtifactManifest,
  isArtifactRendererExt,
  isTranspiledRenderer,
  parseArtifactManifest,
} from '@inkeep/open-knowledge-core';
import { transform } from 'sucrase';
import { getLogger } from './logger.ts';
import { isWithinContentDir } from './persistence.ts';

const log = getLogger('artifact-registry');

export interface ArtifactManifestState {
  /** The active manifest (last-known-good if the on-disk file is invalid). */
  readonly manifest: ArtifactManifest;
  /** Parse/validation error for the on-disk manifest, or null when valid. */
  readonly error: string | null;
}

export interface ServedRenderer {
  /** Renderer source: raw HTML, or JS transpiled from JSX/TSX. */
  readonly code: string;
  /** `html` for inline HTML renderers, `module` for transpiled JSX/TSX. */
  readonly kind: 'html' | 'module';
}

function toPosixRel(p: string): string {
  return p.split('\\').join('/');
}

export class ArtifactRegistry {
  readonly #contentDir: string;
  #manifestCache: { mtimeMs: number; size: number; state: ArtifactManifestState } | null = null;
  #lastGood: ArtifactManifest = emptyArtifactManifest();
  #rendererCache = new Map<string, { mtimeMs: number; size: number; served: ServedRenderer }>();

  constructor(contentDir: string) {
    this.#contentDir = contentDir;
  }

  #manifestAbsPath(): string {
    return resolve(this.#contentDir, ARTIFACTS_MANIFEST_PATH);
  }

  /** Current manifest + error, reloaded only when the manifest file mtime changes. */
  getState(): ArtifactManifestState {
    const abs = this.#manifestAbsPath();
    let mtimeMs: number;
    let size: number;
    try {
      const st = statSync(abs);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      // No manifest file → empty mapping, no error. Reset LKG so a deleted
      // manifest genuinely clears the mapping.
      this.#manifestCache = null;
      this.#lastGood = emptyArtifactManifest();
      return { manifest: this.#lastGood, error: null };
    }
    // Key on (mtime, size): two writes within the same mtime tick (common on
    // coarse-resolution filesystems) still bust the cache when the size differs.
    if (
      this.#manifestCache &&
      this.#manifestCache.mtimeMs === mtimeMs &&
      this.#manifestCache.size === size
    ) {
      return this.#manifestCache.state;
    }
    let text: string;
    try {
      text = readFileSync(abs, 'utf-8');
    } catch (err) {
      log.warn({ err, abs }, 'artifacts manifest read failed; retaining last-known-good');
      return { manifest: this.#lastGood, error: null };
    }
    const parsed = parseArtifactManifest(text);
    const state: ArtifactManifestState = parsed.ok
      ? { manifest: parsed.manifest, error: null }
      : { manifest: this.#lastGood, error: parsed.error };
    if (parsed.ok) this.#lastGood = parsed.manifest;
    this.#manifestCache = { mtimeMs, size, state };
    return state;
  }

  getManifest(): ArtifactManifest {
    return this.getState().manifest;
  }

  /** Renderer path (relative to `.ok/artifacts`) mapped to a data file, or undefined. */
  getRendererForData(dataRelPath: string): string | undefined {
    return this.getManifest().renderers[toPosixRel(dataRelPath)];
  }

  /** True when a content-relative data path has a renderer mapping. */
  isMappedDataPath(dataRelPath: string): boolean {
    return this.getRendererForData(dataRelPath) !== undefined;
  }

  /**
   * Resolve a renderer path (relative to `.ok/artifacts`) to an absolute,
   * `realpath`-verified, within-`.ok/artifacts` on-disk file path. Returns
   * null on escape, unknown extension, or missing file.
   */
  resolveRendererAbsPath(rendererRelPath: string): string | null {
    if (!rendererRelPath || rendererRelPath.includes('\0')) return null;
    const ext = extname(rendererRelPath).replace(/^\./, '').toLowerCase();
    if (!isArtifactRendererExt(ext)) return null;
    const artifactsDirAbs = resolve(this.#contentDir, ARTIFACTS_DIR);
    const requested = resolve(artifactsDirAbs, rendererRelPath);
    let baseCanonical: string;
    let canonical: string;
    try {
      baseCanonical = realpathSync(artifactsDirAbs);
      canonical = realpathSync(requested);
    } catch {
      return null;
    }
    if (!isWithinContentDir(canonical, baseCanonical)) return null;
    try {
      if (!statSync(canonical).isFile()) return null;
    } catch {
      return null;
    }
    return canonical;
  }

  /**
   * Raw renderer source + its resolved absolute path (path-guarded), or null.
   * Used by the tier-2 pipeline (import analysis + bundling) which needs the
   * original source, not the sucrase output.
   */
  readRendererSource(rendererRelPath: string): { source: string; abs: string } | null {
    const abs = this.resolveRendererAbsPath(rendererRelPath);
    if (!abs) return null;
    try {
      return { source: readFileSync(abs, 'utf-8'), abs };
    } catch {
      return null;
    }
  }

  /**
   * Read + prepare a renderer for serving: raw HTML for `.html`/`.htm`,
   * sucrase-transpiled JS module for `.jsx`/`.tsx`. Cached by (mtime, size).
   * Returns null if the path can't be resolved; throws only on a transpile
   * failure (caller maps that to a 422 the viewer surfaces).
   */
  readRenderer(rendererRelPath: string): ServedRenderer | null {
    const abs = this.resolveRendererAbsPath(rendererRelPath);
    if (!abs) return null;
    const st = statSync(abs);
    const cached = this.#rendererCache.get(abs);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.served;
    }
    const source = readFileSync(abs, 'utf-8');
    const served: ServedRenderer = isTranspiledRenderer(rendererRelPath)
      ? { code: transpileRenderer(source, rendererRelPath), kind: 'module' }
      : { code: source, kind: 'html' };
    this.#rendererCache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, served });
    return served;
  }
}

/**
 * Transpile a JSX/TSX renderer to a browser ES module via sucrase.
 *
 * sucrase (pure JS, no native binary) is used instead of `Bun.Transpiler`
 * because the SHIPPED runtime is Node (Electron-embedded / user Node), where
 * the `Bun` global does not exist. Automatic JSX runtime → the module emits
 * `import { jsx } from 'react/jsx-runtime'`, resolved by the iframe import map
 * (tier-1 vendored React).
 */
function transpileRenderer(source: string, rendererRelPath: string): string {
  const isTsx = rendererRelPath.toLowerCase().endsWith('.tsx');
  const result = transform(source, {
    transforms: isTsx ? ['typescript', 'jsx'] : ['jsx'],
    jsxRuntime: 'automatic',
    production: true,
    filePath: rendererRelPath,
  });
  return result.code;
}
