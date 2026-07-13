/**
 * Persistence for artifact DATA docs — opted-in `.json`/`.csv` files under
 * two-way sync, addressed by the synthetic docName `__artifactdata__/<path>`.
 * A FIFTH doc class.
 *
 * Structure is `mermaid-persistence.ts` (Y.Text('source')-only body, markdown
 * observer bridge gated off, content-dir path resolution, read-before-write
 * reconcile, own LKG cache) with two additions grafted from config-persistence:
 *
 *  1. VALIDATION — unlike mermaid (any text is a valid diagram), a data doc must
 *     parse under its format adapter. `storeArtifactDataDoc` reverts Y.Text to
 *     the last-known-good on invalid content instead of writing garbage to disk
 *     (config's validate-then-revert stance).
 *  2. A LIVE disk→doc leg — `applyExternalArtifactDataChange`, the primitive
 *     mermaid deferred. The file-watcher calls it so an external edit (e.g. an
 *     agent rewriting the JSON) is pushed into the open Y.Doc live.
 *
 * The synthetic docName means classification is a pure string check
 * (`isArtifactDataDoc`) — the sync gate sites never consult the manifest
 * registry. The path is resolved by stripping the prefix and joining under the
 * content dir, then containment-guarded (never trust the docName).
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { LocalTransactionOrigin } from '@hocuspocus/server';
import {
  artifactDataDocPath,
  LINEAGE_EPOCH_KEY,
  validateArtifactData,
} from '@inkeep/open-knowledge-core';
import { atomicWriteFile } from '@inkeep/open-knowledge-core/server';
import type * as Y from 'yjs';
import { tracedAtomicFs, tracedMkdir } from './fs-traced.ts';
import { getLogger } from './logger.ts';
import { isWithinDir } from './path-utils.ts';

const log = getLogger('artifact-data-persistence');

/**
 * Transaction origin for artifact-data seed / reconcile / external-import /
 * validation-revert writes to `Y.Text('source')`. `skipStoreHooks: true` so
 * these never re-trigger a disk write. Non-paired (Y.Text-only body — the
 * markdown bridge is gated off), mirroring `MERMAID_SOURCE_ORIGIN` and config's
 * revert origin.
 */
export const ARTIFACT_DATA_SOURCE_ORIGIN = {
  source: 'local' as const,
  skipStoreHooks: true,
  context: { origin: 'artifact-data-source' },
} as const satisfies LocalTransactionOrigin;

export interface ArtifactDataPersistenceCtx {
  /** Content root — a data doc resolves to `<contentDir>/<strippedDocName>`. */
  contentDir: string;
  /** Per-server-instance last-known-good cache (distinct doc-name space). */
  lkgCache: Map<string, string>;
}

export type StoreArtifactDataOutcome =
  | 'persisted'
  | 'no-op'
  | 'reconciled'
  | 'reverted'
  | 'write-failed';

export type ApplyExternalArtifactDataOutcome = 'applied' | 'rejected' | 'no-op';

/** Lowercased extension (no dot) of a content-relative path, or ''. */
function extOf(relPath: string): string {
  const lastDot = relPath.lastIndexOf('.');
  return lastDot < 0 ? '' : relPath.slice(lastDot + 1).toLowerCase();
}

/**
 * Resolve + containment-guard the on-disk path for a data docName. Strips the
 * synthetic prefix (`artifactDataDocPath`), joins under the content dir, and
 * rejects any escape.
 */
function artifactDataAbsPath(documentName: string, contentDir: string): string {
  const rel = artifactDataDocPath(documentName);
  if (rel === null) throw new Error(`Not an artifact data doc: ${documentName}`);
  const filePath = resolve(contentDir, rel);
  if (!isWithinDir(filePath, contentDir)) {
    throw new Error(`Invalid document name: ${documentName}`);
  }
  return filePath;
}

/** Replace the whole `Y.Text('source')` with `raw` under the source origin. */
function replaceSource(document: Y.Doc, raw: string, bumpLineage: boolean): void {
  const ytext = document.getText('source');
  document.transact(() => {
    if (ytext.length > 0) ytext.delete(0, ytext.length);
    if (raw.length > 0) ytext.insert(0, raw);
    if (bumpLineage) {
      // Fresh Yjs lineage per seed-from-disk (mirrors mermaid/content load):
      // no Y-binary survives an unload, so re-inserting under fresh client IDs
      // without an epoch bump would let a client's prior-lineage IndexedDB copy
      // rejoin and concatenate two same-text insertions. Reconcile/external
      // imports do NOT bump — they mutate an already-established lineage.
      document.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, crypto.randomUUID());
    }
  }, ARTIFACT_DATA_SOURCE_ORIGIN);
}

/**
 * Seed a data doc's `Y.Text('source')` from disk. Idempotent (re-seeds only when
 * empty), lazy (a missing file seeds nothing). Seeds verbatim even if the bytes
 * don't currently parse — the viewer surfaces the parse error and the user can
 * repair it; validation gates the WRITE-back, not the read.
 */
export function loadArtifactDataDoc(
  document: Y.Doc,
  documentName: string,
  ctx: ArtifactDataPersistenceCtx,
): void {
  const ytext = document.getText('source');
  if (ytext.length > 0) return;

  const filePath = artifactDataAbsPath(documentName, ctx.contentDir);
  if (!existsSync(filePath)) return;

  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (e) {
    log.warn({ documentName, err: e }, 'load: could not read; seeding empty');
    return;
  }
  replaceSource(document, raw, true);
  ctx.lkgCache.set(documentName, raw);
}

/**
 * Persist a data doc to disk. Serializes `Y.Text('source')` verbatim (the client
 * broker already canonicalized the text via the format adapter). Validates
 * first: invalid content reverts Y.Text to the last-known-good rather than
 * writing garbage (config's stance). Otherwise atomic tmp+rename, with a
 * read-before-write reconcile against a concurrent external writer.
 */
export async function storeArtifactDataDoc(
  document: Y.Doc,
  documentName: string,
  lastTransactionOrigin: unknown,
  ctx: ArtifactDataPersistenceCtx,
): Promise<StoreArtifactDataOutcome> {
  if (lastTransactionOrigin === ARTIFACT_DATA_SOURCE_ORIGIN) return 'no-op';

  const content = document.getText('source').toString();
  const lkg = ctx.lkgCache.get(documentName);
  if (content === lkg) return 'no-op';

  const filePath = artifactDataAbsPath(documentName, ctx.contentDir);
  const ext = extOf(filePath);

  // Validate before writing. Invalid → revert Y.Text to LKG so the on-disk file
  // is never corrupted by a bad in-editor/broker edit.
  const validation = validateArtifactData(ext, content);
  if (!validation.ok) {
    if (lkg !== undefined && lkg !== content) {
      replaceSource(document, lkg, false);
    }
    log.warn({ documentName, error: validation.error }, 'store: invalid data; reverted to LKG');
    return 'reverted';
  }

  try {
    await tracedMkdir(resolve(filePath, '..'), { recursive: true });

    if (existsSync(filePath)) {
      let disk: string | null = null;
      try {
        disk = readFileSync(filePath, 'utf-8');
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code !== 'ENOENT') {
          log.warn(
            { documentName, err: readErr },
            'store: pre-write disk read failed (non-ENOENT); proceeding to write',
          );
        }
        disk = null;
      }
      // Concurrent external writer diverged from our LKG: import their bytes
      // into Y.Text instead of clobbering.
      if (disk !== null && disk !== lkg && disk !== content) {
        replaceSource(document, disk, false);
        ctx.lkgCache.set(documentName, disk);
        return 'reconciled';
      }
    }

    await atomicWriteFile(filePath, content, { fs: tracedAtomicFs });
    ctx.lkgCache.set(documentName, content);
    return 'persisted';
  } catch (e) {
    log.warn({ documentName, err: e }, 'store: write failed');
    return 'write-failed';
  }
}

/**
 * Live disk→doc leg: push an external on-disk change into the open Y.Doc. Called
 * by the file-watcher when a mapped data file changes. Self-write short-circuit
 * (content === LKG) suppresses the echo of our own `storeArtifactDataDoc` write.
 * Invalid external content is rejected (the doc keeps its last valid state); the
 * next valid external write applies.
 */
export function applyExternalArtifactDataChange(
  document: Y.Doc | null,
  documentName: string,
  content: string,
  ctx: ArtifactDataPersistenceCtx,
): ApplyExternalArtifactDataOutcome {
  // Self-write echo of our own store, or a redundant event.
  if (content === ctx.lkgCache.get(documentName)) return 'no-op';

  const ext = extOf(artifactDataDocPath(documentName) ?? documentName);
  const validation = validateArtifactData(ext, content);
  if (!validation.ok) {
    log.warn(
      { documentName, error: validation.error },
      'external change: invalid data on disk; not applied',
    );
    return 'rejected';
  }

  // Update LKG regardless so a subsequent store doesn't fight this disk state,
  // even if the doc isn't currently open in memory.
  ctx.lkgCache.set(documentName, content);
  if (document === null) return 'no-op';

  replaceSource(document, content, false);
  return 'applied';
}
