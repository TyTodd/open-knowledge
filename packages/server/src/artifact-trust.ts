/**
 * Machine-local trust store for tier-2 artifact renderers.
 *
 * Records which npm packages the user has approved for on-demand install +
 * bundling in this project. Lives at `.ok/local/artifacts/trust.json` — under
 * `.ok/local/` which is gitignored, so trust NEVER travels with the repo (a
 * cloned project must not inherit its author's approvals). Scope is the whole
 * project; approvals accumulate, and the viewer only re-prompts when a renderer
 * needs a package not yet in this set.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { LOCAL_DIR, OK_DIR } from '@inkeep/open-knowledge-core';
import { getLogger } from './logger.ts';

const log = getLogger('artifact-trust');

interface TrustFile {
  approvedPackages: string[];
}

function trustFilePath(contentDir: string): string {
  return resolve(contentDir, OK_DIR, LOCAL_DIR, 'artifacts', 'trust.json');
}

/** The set of package names the user has approved in this project (empty if none). */
export function getApprovedPackages(contentDir: string): string[] {
  try {
    const raw = readFileSync(trustFilePath(contentDir), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<TrustFile>;
    if (!Array.isArray(parsed.approvedPackages)) return [];
    return parsed.approvedPackages.filter((p): p is string => typeof p === 'string');
  } catch {
    // Missing or unreadable → nothing approved yet.
    return [];
  }
}

/** Add `names` to the approved set (merge + dedupe + sort). Idempotent. */
export function approvePackages(contentDir: string, names: string[]): string[] {
  const merged = [...new Set([...getApprovedPackages(contentDir), ...names])].sort();
  const path = trustFilePath(contentDir);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ approvedPackages: merged }, null, 2)}\n`, 'utf-8');
  } catch (e) {
    log.warn({ err: e, path }, 'failed to persist artifact trust');
  }
  return merged;
}
