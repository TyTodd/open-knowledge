// Artifacts manifest — the `.ok/artifacts/manifest.json` mapping data files to
// renderer files. Zod-validated so a hand- or agent-edited manifest that goes
// invalid is rejected (registry keeps the last-known-good), mirroring the
// config-doc validate-then-revert stance.

import { z } from 'zod';
import { ARTIFACTS_DIR } from './constants.ts';

/**
 * A project-relative POSIX path used as a manifest key/value. String-level
 * safety only (browser-safe, no `node:path`): the server re-checks with
 * `realpath` + `isWithinContentDir` before trusting any entry. Rejects the
 * cheap escapes here so obviously-bad manifests fail validation early.
 */
function isSafeRelPath(p: string): boolean {
  if (p.length === 0) return false;
  if (p.includes('\0')) return false;
  if (p.includes('\\')) return false; // POSIX only; backslash is never a separator
  if (p.startsWith('/')) return false; // no absolute paths
  if (/^[A-Za-z]:/.test(p)) return false; // no Windows drive-absolute
  if (p.split('/').some((seg) => seg === '..')) return false; // no parent escapes
  return true;
}

const RelPath = z.string().refine(isSafeRelPath, {
  message: 'must be a project-relative path with no "..", absolute, or backslash segments',
});

export const ArtifactManifestSchema = z.object({
  /** Schema version. Bump only on a breaking manifest-shape change. */
  version: z.literal(1),
  /**
   * Map of data-file path (content-dir-relative) → renderer path
   * (relative to `.ok/artifacts/`). One renderer may serve many data files.
   */
  renderers: z.record(RelPath, RelPath).default({}),
  /**
   * Optional per-renderer external npm dependencies (name → semver range) for
   * the tier-2 on-demand path (Phase 4). Tolerated but unused before then.
   */
  deps: z.record(z.string(), z.string()).optional(),
});

export type ArtifactManifest = z.infer<typeof ArtifactManifestSchema>;

export type ArtifactManifestParseResult =
  | { readonly ok: true; readonly manifest: ArtifactManifest }
  | { readonly ok: false; readonly error: string };

/**
 * Parse + validate raw manifest text. Never throws — returns a discriminated
 * result so callers (registry ingest, the config-style validate/revert loop)
 * can keep the last-known-good on failure and surface `error` to the user.
 */
export function parseArtifactManifest(text: string): ArtifactManifestParseResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `${ARTIFACTS_DIR}/manifest.json is not valid JSON: ${String(err)}` };
  }
  const result = ArtifactManifestSchema.safeParse(json);
  if (!result.success) {
    return { ok: false, error: z.prettifyError(result.error) };
  }
  return { ok: true, manifest: result.data };
}

/** Canonical serialization (stable 2-space indent + trailing newline). */
export function serializeArtifactManifest(manifest: ArtifactManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** The empty/default manifest, used to seed a project that has none. */
export function emptyArtifactManifest(): ArtifactManifest {
  return { version: 1, renderers: {} };
}
