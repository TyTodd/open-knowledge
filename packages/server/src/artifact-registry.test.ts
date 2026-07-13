import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactRegistry } from './artifact-registry.ts';

describe('ArtifactRegistry', () => {
  let contentDir: string;
  let artifactsDir: string;

  beforeEach(() => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-artifacts-'));
    artifactsDir = join(contentDir, '.ok', 'artifacts');
    mkdirSync(artifactsDir, { recursive: true });
  });
  afterEach(() => {
    rmSync(contentDir, { recursive: true, force: true });
  });

  function writeManifest(obj: unknown): void {
    writeFileSync(join(artifactsDir, 'manifest.json'), JSON.stringify(obj), 'utf-8');
  }

  it('returns an empty manifest with no error when none exists', () => {
    const reg = new ArtifactRegistry(contentDir);
    const state = reg.getState();
    expect(state.error).toBeNull();
    expect(state.manifest.renderers).toEqual({});
  });

  it('loads a valid manifest and maps data files', () => {
    writeManifest({ version: 1, renderers: { 'data/sales.json': 'chart.tsx' } });
    const reg = new ArtifactRegistry(contentDir);
    expect(reg.getRendererForData('data/sales.json')).toBe('chart.tsx');
    expect(reg.isMappedDataPath('data/sales.json')).toBe(true);
    expect(reg.isMappedDataPath('data/other.json')).toBe(false);
  });

  it('keeps last-known-good and surfaces error on invalid manifest', () => {
    writeManifest({ version: 1, renderers: { 'a.json': 'a.html' } });
    const reg = new ArtifactRegistry(contentDir);
    expect(reg.getRendererForData('a.json')).toBe('a.html');
    // Corrupt it.
    writeFileSync(join(artifactsDir, 'manifest.json'), '{not json', 'utf-8');
    const state = reg.getState();
    expect(state.error).not.toBeNull();
    // Mapping still available from last-known-good.
    expect(reg.getRendererForData('a.json')).toBe('a.html');
  });

  it('serves a raw HTML renderer', () => {
    writeFileSync(join(artifactsDir, 'view.html'), '<h1>hi</h1>', 'utf-8');
    const reg = new ArtifactRegistry(contentDir);
    const served = reg.readRenderer('view.html');
    expect(served?.kind).toBe('html');
    expect(served?.code).toContain('<h1>hi</h1>');
  });

  it('transpiles a TSX renderer to a JS module', () => {
    writeFileSync(
      join(artifactsDir, 'chart.tsx'),
      'export default function C({ data }: { data: number[] }) { return <div>{data.length}</div>; }',
      'utf-8',
    );
    const reg = new ArtifactRegistry(contentDir);
    const served = reg.readRenderer('chart.tsx');
    expect(served?.kind).toBe('module');
    // TS annotations stripped, JSX lowered to automatic runtime import.
    expect(served?.code).not.toContain(': number[]');
    expect(served?.code).toContain('jsx-runtime');
  });

  it('throws on a TSX renderer that fails to transpile', () => {
    writeFileSync(join(artifactsDir, 'bad.tsx'), 'export default function( {', 'utf-8');
    const reg = new ArtifactRegistry(contentDir);
    expect(() => reg.readRenderer('bad.tsx')).toThrow();
  });

  it('rejects a renderer path escaping .ok/artifacts', () => {
    // A secret outside the artifacts dir.
    writeFileSync(join(contentDir, 'secret.txt'), 'top secret', 'utf-8');
    const reg = new ArtifactRegistry(contentDir);
    expect(reg.resolveRendererAbsPath('../../secret.txt')).toBeNull();
    expect(reg.readRenderer('../../secret.txt')).toBeNull();
  });

  it('rejects a symlink escaping .ok/artifacts', () => {
    const secret = join(contentDir, 'secret.html');
    writeFileSync(secret, '<b>secret</b>', 'utf-8');
    symlinkSync(secret, join(artifactsDir, 'link.html'));
    const reg = new ArtifactRegistry(contentDir);
    expect(reg.readRenderer('link.html')).toBeNull();
  });

  it('rejects an unknown renderer extension', () => {
    writeFileSync(join(artifactsDir, 'notes.txt'), 'hello', 'utf-8');
    const reg = new ArtifactRegistry(contentDir);
    expect(reg.resolveRendererAbsPath('notes.txt')).toBeNull();
  });
});
