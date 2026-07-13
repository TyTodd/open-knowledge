/**
 * Client access to the artifacts manifest (`.ok/artifacts/manifest.json`) —
 * the data-file → renderer mapping the `ArtifactViewer` consults to decide
 * whether a clicked `.json`/`.csv` opens through a custom renderer.
 *
 * Single-flight coalescing (clone of `documents-fetch.ts`) collapses the boot
 * + every `files` CC1 push into one round-trip; the React-Query hook layers
 * caching on top and is invalidated from `SystemDocSubscriber` on `files`.
 */

import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';

const ManifestResponseSchema = z.object({
  manifest: z.object({
    version: z.number(),
    renderers: z.record(z.string(), z.string()).default({}),
    deps: z.record(z.string(), z.string()).optional(),
  }),
  // Parse/validation error for the on-disk manifest, surfaced to the viewer.
  error: z.string().nullable(),
});

export interface ArtifactManifestView {
  /** data-file path (content-relative) → renderer path (relative to .ok/artifacts). */
  renderers: Map<string, string>;
  /** On-disk manifest parse error, or null when valid. */
  error: string | null;
}

const EMPTY_VIEW: ArtifactManifestView = { renderers: new Map(), error: null };

let inflight: Promise<ArtifactManifestView> | null = null;

/**
 * Fetch the artifacts manifest, coalescing concurrent callers onto one in-flight
 * request. Never throws — a network/parse failure resolves to the empty view so
 * the asset preview falls back to its normal (non-artifact) rendering.
 */
export function fetchArtifactManifestShared(): Promise<ArtifactManifestView> {
  if (inflight) return inflight;
  const pending = (async (): Promise<ArtifactManifestView> => {
    try {
      const res = await fetch('/api/artifacts/manifest');
      if (!res.ok) return EMPTY_VIEW;
      const parsed = ManifestResponseSchema.safeParse(await res.json());
      if (!parsed.success) return EMPTY_VIEW;
      return {
        renderers: new Map(Object.entries(parsed.data.manifest.renderers)),
        error: parsed.data.error,
      };
    } catch {
      return EMPTY_VIEW;
    }
  })();
  inflight = pending;
  void pending.then(
    () => {
      if (inflight === pending) inflight = null;
    },
    () => {
      if (inflight === pending) inflight = null;
    },
  );
  return pending;
}

/** React-Query hook exposing the artifacts manifest. Empty view while loading. */
export function useArtifactManifest(): ArtifactManifestView {
  const { data } = useQuery({
    queryKey: ['artifacts-manifest'],
    queryFn: fetchArtifactManifestShared,
    staleTime: 5_000,
  });
  return data ?? EMPTY_VIEW;
}

/** Test-only: reset the in-flight slot between cases. */
export function __resetArtifactManifestInflightForTests(): void {
  inflight = null;
}
