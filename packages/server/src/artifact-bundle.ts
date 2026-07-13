/**
 * Tier-2 on-demand bundling for artifact renderers that import UNWHITELISTED npm
 * packages. Tier-1 (React) is served vendored + resolved via the iframe import
 * map; anything else must be installed and bundled into the renderer.
 *
 * The pipeline shells out to the HOST `bun` (the shipped OK runtime is Node and
 * bundles nothing at runtime; `bun` provides both an installer and a bundler in
 * one binary — assumed present, gated by a `bun --version` probe):
 *
 *   1. write `.ok/local/artifacts/package.json` with the declared deps
 *   2. `bun install --ignore-scripts`  (scripts disabled — host-side supply-chain
 *      safety: installing arbitrary npm otherwise runs postinstall on the host,
 *      outside any sandbox; this is the whole reason tier-2 needs a trust gate)
 *   3. `bun build <renderer> --format=esm --minify` with react/react-dom/client/
 *      react/jsx-runtime EXTERNAL, so the vendored React instance is still shared
 *      via the import map and only the extra packages are inlined
 *
 * Everything lives under `.ok/local/` (machine-local, gitignored — never
 * committed). Output is cached by content hash of (renderer source + deps).
 */

import { type SpawnOptions, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LOCAL_DIR, OK_DIR } from '@inkeep/open-knowledge-core';
import { withHiddenWindowsConsole } from './child-process-windows-hide.ts';
import { getLogger } from './logger.ts';

const log = getLogger('artifact-bundle');

/** Package names resolved by the iframe import map (tier-1 vendored React). */
const WHITELISTED_PACKAGES: ReadonlySet<string> = new Set(['react', 'react-dom']);

const INSTALL_TIMEOUT_MS = 120_000;
const BUILD_TIMEOUT_MS = 60_000;

export type BundleResult =
  | { readonly ok: true; readonly code: string }
  | { readonly ok: false; readonly reason: 'bun-missing' }
  | { readonly ok: false; readonly reason: 'bundle-failed'; readonly error: string };

/** The npm package name a bare specifier belongs to (`d3-format/foo` → `d3-format`,
 *  `@scope/pkg/sub` → `@scope/pkg`). */
export function packageNameOf(specifier: string): string {
  if (specifier.startsWith('@')) {
    return specifier.split('/').slice(0, 2).join('/');
  }
  return specifier.split('/')[0];
}

/**
 * External (non-whitelisted) npm package names a renderer imports. Light regex
 * scan of `import`/`export … from`, side-effect `import '…'`, and dynamic
 * `import('…')`; relative specifiers and the vendored React family are excluded.
 * Good enough to gate the trust prompt — the bundler is the real resolver.
 */
export function detectExternalImports(source: string): string[] {
  const specifiers = new Set<string>();
  const re =
    /(?:import|export)\b[^'"]*?\bfrom\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m: RegExpExecArray | null = re.exec(source);
  while (m !== null) {
    const spec = m[1] ?? m[2] ?? m[3];
    if (spec) specifiers.add(spec);
    m = re.exec(source);
  }
  const external = new Set<string>();
  for (const spec of specifiers) {
    if (spec.startsWith('.') || spec.startsWith('/')) continue; // relative — bundled from disk
    const pkg = packageNameOf(spec);
    if (WHITELISTED_PACKAGES.has(pkg)) continue; // react / react-dom → import map
    external.add(pkg);
  }
  return [...external].sort();
}

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number | null; stderr: string; spawnError: boolean }> {
  return new Promise((resolvePromise) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        command,
        args,
        withHiddenWindowsConsole({
          cwd,
          stdio: ['ignore', 'ignore', 'pipe'],
        } satisfies SpawnOptions),
      );
    } catch {
      resolvePromise({ code: null, stderr: '', spawnError: true });
      return;
    }
    let stderr = '';
    let settled = false;
    const settle = (r: { code: number | null; stderr: string; spawnError: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(r);
    };
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
    });
    child.on('error', () => settle({ code: null, stderr, spawnError: true }));
    child.on('exit', (code) => settle({ code, stderr, spawnError: false }));
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* already exited */
      }
      settle({
        code: null,
        stderr: `${stderr}\n(timed out after ${timeoutMs}ms)`,
        spawnError: false,
      });
    }, timeoutMs);
  });
}

/** True when a host `bun` binary is on PATH. */
export async function bunAvailable(): Promise<boolean> {
  const r = await run('bun', ['--version'], process.cwd(), 5_000);
  return !r.spawnError && r.code === 0;
}

/** Last ~1.5 KB of stderr, for surfacing a build/install failure to the viewer. */
function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 1500 ? `…${trimmed.slice(-1500)}` : trimmed;
}

const bundleCache = new Map<string, string>();

/**
 * Install `deps` and bundle a renderer into a self-contained browser ESM,
 * keeping the React family external (resolved by the iframe import map). Caller
 * has already verified every external import is declared in `deps` and approved.
 */
export async function bundleRenderer(opts: {
  contentDir: string;
  rendererRelPath: string;
  source: string;
  deps: Record<string, string>;
}): Promise<BundleResult> {
  const hash = createHash('sha256')
    .update(opts.source)
    .update('\0')
    .update(JSON.stringify(opts.deps))
    .digest('hex')
    .slice(0, 16);
  const cached = bundleCache.get(hash);
  if (cached !== undefined) return { ok: true, code: cached };

  if (!(await bunAvailable())) return { ok: false, reason: 'bun-missing' };

  const buildRoot = resolve(opts.contentDir, OK_DIR, LOCAL_DIR, 'artifacts');
  const buildDir = join(buildRoot, '.build');
  try {
    mkdirSync(buildDir, { recursive: true });
    writeFileSync(
      join(buildRoot, 'package.json'),
      `${JSON.stringify({ name: 'ok-artifacts-deps', private: true, dependencies: opts.deps }, null, 2)}\n`,
      'utf-8',
    );
  } catch (e) {
    return { ok: false, reason: 'bundle-failed', error: `setup: ${(e as Error).message}` };
  }

  const install = await run(
    'bun',
    ['install', '--ignore-scripts', '--no-save'],
    buildRoot,
    INSTALL_TIMEOUT_MS,
  );
  if (install.spawnError) return { ok: false, reason: 'bun-missing' };
  if (install.code !== 0) {
    return { ok: false, reason: 'bundle-failed', error: `install: ${tail(install.stderr)}` };
  }

  // The entry lives inside buildRoot so `bun build` resolves node_modules there.
  const entryExt = opts.rendererRelPath.toLowerCase().endsWith('.tsx') ? '.tsx' : '.jsx';
  const entry = join(buildDir, `${hash}${entryExt}`);
  const out = join(buildDir, `${hash}.js`);
  try {
    writeFileSync(entry, opts.source, 'utf-8');
  } catch (e) {
    return { ok: false, reason: 'bundle-failed', error: `write entry: ${(e as Error).message}` };
  }

  const build = await run(
    'bun',
    [
      'build',
      entry,
      '--format=esm',
      '--minify',
      '--external',
      'react',
      '--external',
      'react-dom/client',
      '--external',
      'react/jsx-runtime',
      // bun emits the development JSX runtime; keep it external too (resolved by
      // the iframe import map to the vendored bundle) rather than trying to
      // bundle it from a node_modules that has no react installed.
      '--external',
      'react/jsx-dev-runtime',
      '--outfile',
      out,
    ],
    buildRoot,
    BUILD_TIMEOUT_MS,
  );
  if (build.spawnError) return { ok: false, reason: 'bun-missing' };
  if (build.code !== 0) {
    return { ok: false, reason: 'bundle-failed', error: `build: ${tail(build.stderr)}` };
  }

  let code: string;
  try {
    code = readFileSync(out, 'utf-8');
  } catch (e) {
    return { ok: false, reason: 'bundle-failed', error: `read output: ${(e as Error).message}` };
  }
  bundleCache.set(hash, code);
  log.info(
    { rendererRelPath: opts.rendererRelPath, deps: Object.keys(opts.deps) },
    'bundled tier-2 renderer',
  );
  return { ok: true, code };
}
