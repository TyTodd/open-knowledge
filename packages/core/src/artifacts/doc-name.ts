// Artifact data docs — the synthetic CRDT doc-name namespace for opted-in
// `.json`/`.csv` data files under two-way sync.
//
// Design: a mapped data file `data/sales.json` syncs under the synthetic
// docName `__artifactdata__/data/sales.json`. The prefix makes doc-class
// classification a PURE STRING CHECK (`isArtifactDataDoc`), exactly like
// `isConfigDoc`/`isMermaidDoc` — so the sync gate sites (persistence dispatch,
// markdown-bridge gate, reconcile, external-change) never need the dynamic
// manifest registry. The registry is consulted only where a file is first
// opened (client routing) and where the watcher decides a changed file is
// mapped. The underlying file still appears in the tree as an ordinary file
// entry; this doc name is a separate, synthetic sync channel (the config-doc
// pattern), not a tree/link-index document.
//
// Pure string ops (no `node:path`) — browser-safe so client routing and server
// gating share one source of truth.

/** Synthetic docName prefix for artifact data docs. Distinct from the
 * `__skill__/`/`__template__/` "managed artifact" namespace despite the shared
 * word "artifact" — those are skills/templates, this is data-file sync. */
export const ARTIFACT_DATA_DOC_PREFIX = '__artifactdata__/';

/** True when a docName names an artifact data doc. Pure prefix check. */
export function isArtifactDataDoc(docName: string): boolean {
  return docName.startsWith(ARTIFACT_DATA_DOC_PREFIX);
}

/** Build the synthetic docName for a content-relative data file path. */
export function artifactDataDocName(contentRelPath: string): string {
  return `${ARTIFACT_DATA_DOC_PREFIX}${contentRelPath.split('\\').join('/')}`;
}

/**
 * Content-relative POSIX path a data docName maps to, or null when the docName
 * is not an artifact data doc. Callers still path-guard (`realpath` +
 * within-contentDir) before touching disk — this only strips the prefix.
 */
export function artifactDataDocPath(docName: string): string | null {
  if (!isArtifactDataDoc(docName)) return null;
  const rel = docName.slice(ARTIFACT_DATA_DOC_PREFIX.length);
  if (rel.length === 0 || rel.includes('\0')) return null;
  return rel;
}
