import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveVendorReactRuntime } from './artifact-vendor-path.ts';

/** A `file://…/index.mjs` anchor URL rooted at `dir` (as if the bundled server
 *  module lived there). `./assets/artifacts/…` resolves relative to `dir`. */
function moduleUrlIn(dir: string): string {
  return pathToFileURL(join(dir, 'index.mjs')).href;
}

/** The `Contents/Resources/cli/dist/assets/artifacts/react-runtime.js` file a
 *  co-installed OK Desktop ships, rooted at `appsRoot`. */
function desktopVendorFile(appsRoot: string): string {
  return join(
    appsRoot,
    'OpenKnowledge.app',
    'Contents',
    'Resources',
    'cli',
    'dist',
    'assets',
    'artifacts',
    'react-runtime.js',
  );
}

function touch(file: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '/* vendored react */', 'utf-8');
}

describe('resolveVendorReactRuntime', () => {
  test('resolves the committed dev source tree with defaults', () => {
    // Default moduleUrl is this module (src/artifact-vendor-path.ts); the
    // committed src/vendor/react/react-runtime.js sits alongside it.
    const resolved = resolveVendorReactRuntime();
    expect(resolved).not.toBeNull();
    expect(existsSync(resolved as string)).toBe(true);
    expect((resolved as string).endsWith('react-runtime.js')).toBe(true);
  });

  test('resolves the packaged asset next to the running module (dist/cli host)', () => {
    const anchor = mkdtempSync(join(tmpdir(), 'ok-vendor-anchor-'));
    const empty = mkdtempSync(join(tmpdir(), 'ok-vendor-cwd-'));
    try {
      const shipped = join(anchor, 'assets', 'artifacts', 'react-runtime.js');
      touch(shipped);
      const resolved = resolveVendorReactRuntime({
        moduleUrl: moduleUrlIn(anchor),
        cwd: empty,
        checkDesktop: false,
      });
      expect(resolved).not.toBeNull();
      expect(existsSync(resolved as string)).toBe(true);
      expect(resolved).toContain(join('assets', 'artifacts', 'react-runtime.js'));
    } finally {
      rmSync(anchor, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test('falls back to the dev source anchor (vendor/react) when no packaged asset', () => {
    const anchor = mkdtempSync(join(tmpdir(), 'ok-vendor-anchor-'));
    const empty = mkdtempSync(join(tmpdir(), 'ok-vendor-cwd-'));
    try {
      const devFile = join(anchor, 'vendor', 'react', 'react-runtime.js');
      touch(devFile);
      const resolved = resolveVendorReactRuntime({
        moduleUrl: moduleUrlIn(anchor),
        cwd: empty,
        checkDesktop: false,
      });
      expect(resolved).not.toBeNull();
      expect(resolved).toContain(join('vendor', 'react', 'react-runtime.js'));
    } finally {
      rmSync(anchor, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test('a co-installed OK Desktop wins on macOS when checkDesktop is on', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-vendor-home-'));
    const empty = mkdtempSync(join(tmpdir(), 'ok-vendor-empty-'));
    try {
      touch(desktopVendorFile(join(home, 'Applications')));
      const resolved = resolveVendorReactRuntime({
        moduleUrl: moduleUrlIn(empty), // relative anchors miss
        cwd: empty,
        home,
        platform: 'darwin',
        checkDesktop: true,
      });
      expect(resolved).not.toBeNull();
      expect(resolved).toContain('OpenKnowledge.app');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test('default (checkDesktop omitted) skips the Desktop probe on darwin', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-vendor-home-'));
    const empty = mkdtempSync(join(tmpdir(), 'ok-vendor-empty-'));
    try {
      touch(desktopVendorFile(join(home, 'Applications')));
      const resolved = resolveVendorReactRuntime({
        moduleUrl: moduleUrlIn(empty),
        cwd: empty,
        home,
        platform: 'darwin',
        // checkDesktop intentionally omitted — must default to false.
      });
      expect(resolved).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test('non-darwin platforms skip the Desktop probe even with checkDesktop on', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-vendor-home-'));
    const empty = mkdtempSync(join(tmpdir(), 'ok-vendor-empty-'));
    try {
      touch(desktopVendorFile(join(home, 'Applications')));
      const resolved = resolveVendorReactRuntime({
        moduleUrl: moduleUrlIn(empty),
        cwd: empty,
        home,
        platform: 'linux',
        checkDesktop: true,
      });
      expect(resolved).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test('returns null when no candidate exists', () => {
    const empty = mkdtempSync(join(tmpdir(), 'ok-vendor-empty-'));
    try {
      const resolved = resolveVendorReactRuntime({
        moduleUrl: moduleUrlIn(empty),
        cwd: empty,
        checkDesktop: false,
      });
      expect(resolved).toBeNull();
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
