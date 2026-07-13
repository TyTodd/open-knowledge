import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectExternalImports, packageNameOf } from './artifact-bundle.ts';
import { approvePackages, getApprovedPackages } from './artifact-trust.ts';

describe('detectExternalImports', () => {
  it('excludes the vendored React family and relative imports', () => {
    const src = `
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { jsx } from 'react/jsx-runtime';
      import { helper } from './local';
      import x from '../shared';
    `;
    expect(detectExternalImports(src)).toEqual([]);
  });
  it('detects unwhitelisted packages incl. subpaths + scoped, sorted+deduped', () => {
    const src = `
      import { format } from 'd3-format';
      import { scaleLinear } from 'd3-scale';
      import comp from '@scope/pkg/sub';
      export { thing } from 'd3-format';
      const m = await import('lodash-es/merge');
      import 'side-effect-pkg';
    `;
    expect(detectExternalImports(src)).toEqual([
      '@scope/pkg',
      'd3-format',
      'd3-scale',
      'lodash-es',
      'side-effect-pkg',
    ]);
  });
});

describe('packageNameOf', () => {
  it('extracts the package name from a specifier', () => {
    expect(packageNameOf('d3-format')).toBe('d3-format');
    expect(packageNameOf('d3-format/src/foo')).toBe('d3-format');
    expect(packageNameOf('@scope/pkg')).toBe('@scope/pkg');
    expect(packageNameOf('@scope/pkg/sub/deep')).toBe('@scope/pkg');
  });
});

describe('artifact trust store', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ok-artifact-trust-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('is empty when no trust file exists', () => {
    expect(getApprovedPackages(dir)).toEqual([]);
  });
  it('persists approvals under .ok/local/artifacts and reads them back', () => {
    approvePackages(dir, ['d3-format']);
    expect(existsSync(join(dir, '.ok', 'local', 'artifacts', 'trust.json'))).toBe(true);
    expect(getApprovedPackages(dir)).toEqual(['d3-format']);
  });
  it('merges, dedupes, and sorts across calls', () => {
    approvePackages(dir, ['zod', 'd3-format']);
    approvePackages(dir, ['d3-format', 'arquero']);
    expect(getApprovedPackages(dir)).toEqual(['arquero', 'd3-format', 'zod']);
  });
});
