import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveBunPath } from './artifact-bun-path.ts';

function makeBun(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const bun = join(dir, 'bun');
  writeFileSync(bun, '#!/bin/sh\n', 'utf-8');
  return bun;
}

// Every call injects options, so the process cache is never touched.
const NEVER_PROBE = () => null;

describe('resolveBunPath', () => {
  test('resolves bun from the inherited PATH', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bun-path-'));
    try {
      const bun = makeBun(dir);
      const resolved = resolveBunPath({
        env: { PATH: dir },
        home: mkdtempSync(join(tmpdir(), 'bun-home-')),
        knownBunLocations: [],
        loginShellProbe: NEVER_PROBE,
      });
      expect(resolved).toBe(bun);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resolves ~/.bun/bin/bun when not on PATH', () => {
    const home = mkdtempSync(join(tmpdir(), 'bun-home-'));
    try {
      const bun = makeBun(join(home, '.bun', 'bin'));
      const resolved = resolveBunPath({
        env: { PATH: '' },
        home,
        knownBunLocations: [],
        loginShellProbe: NEVER_PROBE,
      });
      expect(resolved).toBe(bun);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('resolves an injected known install location', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bun-known-'));
    const home = mkdtempSync(join(tmpdir(), 'bun-home-'));
    try {
      const bun = makeBun(dir);
      const resolved = resolveBunPath({
        env: { PATH: '' },
        home,
        knownBunLocations: [bun],
        loginShellProbe: NEVER_PROBE,
      });
      expect(resolved).toBe(bun);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('resolves $BUN_INSTALL/bin/bun (custom / reflex install dir)', () => {
    const installDir = mkdtempSync(join(tmpdir(), 'bun-install-'));
    const home = mkdtempSync(join(tmpdir(), 'bun-home-'));
    try {
      const bun = makeBun(join(installDir, 'bin'));
      const resolved = resolveBunPath({
        env: { PATH: '', BUN_INSTALL: installDir },
        home,
        knownBunLocations: [],
        loginShellProbe: NEVER_PROBE,
      });
      expect(resolved).toBe(bun);
    } finally {
      rmSync(installDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('falls back to the login-shell probe when nothing on PATH/known', () => {
    const home = mkdtempSync(join(tmpdir(), 'bun-home-'));
    const probed = '/some/rc/added/bun';
    try {
      const resolved = resolveBunPath({
        env: { PATH: '' },
        home,
        knownBunLocations: [],
        loginShellProbe: () => probed,
      });
      expect(resolved).toBe(probed);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('PATH wins over the login-shell probe', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bun-path-'));
    const home = mkdtempSync(join(tmpdir(), 'bun-home-'));
    try {
      const bun = makeBun(dir);
      const resolved = resolveBunPath({
        env: { PATH: dir },
        home,
        knownBunLocations: [],
        loginShellProbe: () => '/should/not/be/used/bun',
      });
      expect(resolved).toBe(bun);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('returns null when bun is genuinely unavailable', () => {
    const home = mkdtempSync(join(tmpdir(), 'bun-home-'));
    try {
      const resolved = resolveBunPath({
        env: { PATH: '' },
        home,
        knownBunLocations: [],
        loginShellProbe: NEVER_PROBE,
      });
      expect(resolved).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
