import { describe, expect, it } from 'bun:test';
import { getDataFormatAdapter, validateArtifactData } from './adapters.ts';
import { ARTIFACTS_DIR, ARTIFACTS_MANIFEST_PATH, isArtifactDataExt } from './constants.ts';
import { parseArtifactManifest, serializeArtifactManifest } from './manifest.ts';

describe('artifacts constants', () => {
  it('resolves the .ok/artifacts paths', () => {
    expect(ARTIFACTS_DIR).toBe('.ok/artifacts');
    expect(ARTIFACTS_MANIFEST_PATH).toBe('.ok/artifacts/manifest.json');
  });
  it('classifies data extensions case-insensitively', () => {
    expect(isArtifactDataExt('json')).toBe(true);
    expect(isArtifactDataExt('CSV')).toBe(true);
    expect(isArtifactDataExt('parquet')).toBe(false);
  });
});

describe('parseArtifactManifest', () => {
  it('accepts a valid manifest', () => {
    const res = parseArtifactManifest(
      JSON.stringify({ version: 1, renderers: { 'data/sales.json': 'chart.tsx' } }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.manifest.renderers['data/sales.json']).toBe('chart.tsx');
  });
  it('defaults renderers when omitted', () => {
    const res = parseArtifactManifest(JSON.stringify({ version: 1 }));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.manifest.renderers).toEqual({});
  });
  it('rejects invalid JSON', () => {
    expect(parseArtifactManifest('{not json').ok).toBe(false);
  });
  it('rejects a wrong version', () => {
    expect(parseArtifactManifest(JSON.stringify({ version: 2, renderers: {} })).ok).toBe(false);
  });
  it('rejects path escapes in entries', () => {
    const res = parseArtifactManifest(
      JSON.stringify({ version: 1, renderers: { '../secret.json': 'chart.tsx' } }),
    );
    expect(res.ok).toBe(false);
  });
  it('round-trips through serialize', () => {
    const res = parseArtifactManifest(
      serializeArtifactManifest({ version: 1, renderers: { 'a.json': 'a.html' } }),
    );
    expect(res.ok).toBe(true);
  });
});

describe('data format adapters', () => {
  it('round-trips JSON with canonical 2-space indent', () => {
    const json = getDataFormatAdapter('json');
    expect(json).toBeDefined();
    const value = json?.parse('{"a":1,"b":[2,3]}');
    expect(value).toEqual({ a: 1, b: [2, 3] });
    expect(json?.serialize(value)).toBe('{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}\n');
  });
  it('parses empty JSON file as null', () => {
    expect(getDataFormatAdapter('json')?.parse('   ')).toBeNull();
  });
  it('round-trips CSV to columns/rows and back', () => {
    const csv = getDataFormatAdapter('csv');
    expect(csv).toBeDefined();
    const value = csv?.parse('name,age\nAda,36\nGrace,45\n') as {
      columns: string[];
      rows: Array<Record<string, unknown>>;
    };
    expect(value.columns).toEqual(['name', 'age']);
    expect(value.rows).toEqual([
      { name: 'Ada', age: 36 },
      { name: 'Grace', age: 45 },
    ]);
    const out = csv?.serialize(value);
    expect(out).toBe('name,age\nAda,36\nGrace,45\n');
  });
  it('validateArtifactData flags malformed JSON', () => {
    expect(validateArtifactData('json', '{bad').ok).toBe(false);
    expect(validateArtifactData('json', '{"ok":true}').ok).toBe(true);
  });
});
