import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactDataDocName } from '@inkeep/open-knowledge-core';
import * as Y from 'yjs';
import {
  ARTIFACT_DATA_SOURCE_ORIGIN,
  type ArtifactDataPersistenceCtx,
  applyExternalArtifactDataChange,
  loadArtifactDataDoc,
  storeArtifactDataDoc,
} from './artifact-data-persistence.ts';

const DOC = artifactDataDocName('data/sales.json');
const OTHER_ORIGIN = { source: 'local' as const, context: { origin: 'test-edit' } };

describe('artifact-data-persistence', () => {
  let contentDir: string;
  let filePath: string;
  let ctx: ArtifactDataPersistenceCtx;

  beforeEach(() => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-artifact-data-'));
    mkdirSync(join(contentDir, 'data'), { recursive: true });
    filePath = join(contentDir, 'data', 'sales.json');
    ctx = { contentDir, lkgCache: new Map() };
  });
  afterEach(() => rmSync(contentDir, { recursive: true, force: true }));

  function source(doc: Y.Doc): string {
    return doc.getText('source').toString();
  }
  function setSource(doc: Y.Doc, text: string): void {
    doc.transact(() => {
      const t = doc.getText('source');
      if (t.length > 0) t.delete(0, t.length);
      t.insert(0, text);
    }, OTHER_ORIGIN);
  }

  it('loads Y.Text from disk verbatim and seeds LKG', () => {
    writeFileSync(filePath, '{"a":1}', 'utf-8');
    const doc = new Y.Doc();
    loadArtifactDataDoc(doc, DOC, ctx);
    expect(source(doc)).toBe('{"a":1}');
    expect(ctx.lkgCache.get(DOC)).toBe('{"a":1}');
  });

  it('load is idempotent and lazy (missing file seeds nothing)', () => {
    const doc = new Y.Doc();
    loadArtifactDataDoc(doc, DOC, ctx);
    expect(source(doc)).toBe('');
  });

  it('stores valid Y.Text to disk and updates LKG', async () => {
    const doc = new Y.Doc();
    setSource(doc, '{\n  "a": 1\n}\n');
    const outcome = await storeArtifactDataDoc(doc, DOC, OTHER_ORIGIN, ctx);
    expect(outcome).toBe('persisted');
    expect(readFileSync(filePath, 'utf-8')).toBe('{\n  "a": 1\n}\n');
    expect(ctx.lkgCache.get(DOC)).toBe('{\n  "a": 1\n}\n');
  });

  it('reverts Y.Text to LKG when content is invalid JSON (never writes garbage)', async () => {
    writeFileSync(filePath, '{"a":1}', 'utf-8');
    const doc = new Y.Doc();
    loadArtifactDataDoc(doc, DOC, ctx); // LKG = {"a":1}
    setSource(doc, '{bad json'); // invalid edit
    const outcome = await storeArtifactDataDoc(doc, DOC, OTHER_ORIGIN, ctx);
    expect(outcome).toBe('reverted');
    // Disk untouched, Y.Text reverted to LKG.
    expect(readFileSync(filePath, 'utf-8')).toBe('{"a":1}');
    expect(source(doc)).toBe('{"a":1}');
  });

  it('no-ops a store whose origin is the seed origin', async () => {
    const doc = new Y.Doc();
    setSource(doc, '{"a":1}');
    const outcome = await storeArtifactDataDoc(doc, DOC, ARTIFACT_DATA_SOURCE_ORIGIN, ctx);
    expect(outcome).toBe('no-op');
  });

  it('reconciles (imports disk) when an external writer diverged from LKG', async () => {
    writeFileSync(filePath, '{"a":1}', 'utf-8');
    const doc = new Y.Doc();
    loadArtifactDataDoc(doc, DOC, ctx); // LKG = {"a":1}
    // External writer changes disk out from under us.
    writeFileSync(filePath, '{"a":2}', 'utf-8');
    // Editor makes its own (different, valid) edit.
    setSource(doc, '{"a":3}');
    const outcome = await storeArtifactDataDoc(doc, DOC, OTHER_ORIGIN, ctx);
    expect(outcome).toBe('reconciled');
    expect(source(doc)).toBe('{"a":2}'); // disk wins
    expect(readFileSync(filePath, 'utf-8')).toBe('{"a":2}'); // not clobbered
  });

  it('applies a valid external disk change into the open doc', () => {
    writeFileSync(filePath, '{"a":1}', 'utf-8');
    const doc = new Y.Doc();
    loadArtifactDataDoc(doc, DOC, ctx);
    const outcome = applyExternalArtifactDataChange(doc, DOC, '{"a":99}', ctx);
    expect(outcome).toBe('applied');
    expect(source(doc)).toBe('{"a":99}');
    expect(ctx.lkgCache.get(DOC)).toBe('{"a":99}');
  });

  it('rejects an invalid external disk change (doc keeps last valid state)', () => {
    const doc = new Y.Doc();
    setSource(doc, '{"a":1}');
    ctx.lkgCache.set(DOC, '{"a":1}');
    const outcome = applyExternalArtifactDataChange(doc, DOC, '{oops', ctx);
    expect(outcome).toBe('rejected');
    expect(source(doc)).toBe('{"a":1}');
  });

  it('short-circuits the self-write echo (content === LKG)', () => {
    const doc = new Y.Doc();
    setSource(doc, '{"a":1}');
    ctx.lkgCache.set(DOC, '{"a":1}');
    const outcome = applyExternalArtifactDataChange(doc, DOC, '{"a":1}', ctx);
    expect(outcome).toBe('no-op');
  });

  it('round-trips store→external-change without an echo loop', async () => {
    const doc = new Y.Doc();
    setSource(doc, '{"a":1}');
    await storeArtifactDataDoc(doc, DOC, OTHER_ORIGIN, ctx);
    const written = readFileSync(filePath, 'utf-8');
    // The watcher re-delivers our own write; it must be suppressed.
    const outcome = applyExternalArtifactDataChange(doc, DOC, written, ctx);
    expect(outcome).toBe('no-op');
  });
});
