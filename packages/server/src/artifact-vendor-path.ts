/**
 * Resolve the vendored React 19 browser-ESM runtime that the artifact renderer
 * iframe imports via its import map (`GET /api/artifacts/vendor/react-runtime.js`).
 *
 * The file is GENERATED into the source tree by `scripts/build-artifact-vendor.mjs`
 * (committed at `src/vendor/react/react-runtime.js`) and COPIED into the shipped
 * `dist/assets/artifacts/` by the server `build:artifact-assets` step. The CLI
 * build copies that into `cli/dist/assets/artifacts/`, which OK Desktop ships
 * under `Contents/Resources/cli/dist/…`. Resolution therefore has to work from
 * every place the server can run:
 *
 *   1. co-installed OK Desktop, probed by absolute path (macOS) — opt-in, off by
 *      default (mirrors {@link resolveBundledSkillDir}); the relative anchors
 *      below already cover every packaged host, so the route leaves this off.
 *   2. next to the running module (`./assets/artifacts/…` relative to
 *      `import.meta.url`) — covers the packaged desktop utility process (server
 *      loaded from `node_modules/@inkeep/open-knowledge-server/dist/index.mjs`),
 *      the bundled CLI (`ok ui`, server bundled into `cli/dist/*.mjs`), and an
 *      npm-installed CLI (its own `dist/assets/artifacts/`).
 *   3. the dev source tree (`./vendor/react/…` relative to `import.meta.url`,
 *      this module living at `src/artifact-vendor-path.ts`).
 *   4. cwd-relative dev fallbacks — launcher cwd varies (repo root, packages/app
 *      via the dev filter, packages/server).
 *
 * First-existing wins. Returns `null` when nothing resolves; the vendor route
 * serves a 404 and the viewer keeps HTML renderers working.
 *
 * Deliberately mirrors `resolveBundledSkillDir` in `build-skill-zip.ts` — the
 * established shipped-asset resolution pattern in this package.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Shipped asset path, shared by the packaged dist tree and cli/dist. */
const VENDOR_ASSET_REL = 'assets/artifacts/react-runtime.js';
/** Dev-only source-tree location (pre-build, server running from `src/`). */
const VENDOR_SOURCE_REL = 'vendor/react/react-runtime.js';
/** macOS OK Desktop bundles the CLI assets under this path inside the `.app`. */
const DESKTOP_VENDOR_REL =
  'OpenKnowledge.app/Contents/Resources/cli/dist/assets/artifacts/react-runtime.js';

export interface ResolveVendorReactRuntimeOptions {
  /** Anchor for relative resolution. Defaults to this module's `import.meta.url`. */
  moduleUrl?: string;
  /** Probe a co-installed OK Desktop by absolute path (macOS). Default `false`. */
  checkDesktop?: boolean;
  /** Platform gate for the Desktop probe. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Home dir for the `~/Applications` Desktop probe. Defaults to `homedir()`. */
  home?: string;
  /** Base for the cwd-relative dev fallbacks. Defaults to `process.cwd()`. */
  cwd?: string;
}

/**
 * First-existing absolute path to the vendored React runtime, or `null` if no
 * candidate exists. See the module docstring for the probe order + rationale.
 */
export function resolveVendorReactRuntime(
  opts: ResolveVendorReactRuntimeOptions = {},
): string | null {
  const moduleUrl = opts.moduleUrl ?? import.meta.url;
  const platform = opts.platform ?? process.platform;
  const checkDesktop = opts.checkDesktop ?? false;
  const home = opts.home ?? homedir();
  const cwd = opts.cwd ?? process.cwd();

  const candidates: string[] = [];

  // 1. Co-installed OK Desktop (macOS) — opt-in; its bundle may be newer.
  if (checkDesktop && platform === 'darwin') {
    candidates.push(join('/Applications', DESKTOP_VENDOR_REL));
    candidates.push(join(home, 'Applications', DESKTOP_VENDOR_REL));
  }

  // 2. Packaged: next to the running module (dist/index.mjs, cli/dist/*.mjs).
  candidates.push(fileURLToPath(new URL(`./${VENDOR_ASSET_REL}`, moduleUrl)));
  candidates.push(fileURLToPath(new URL(`../${VENDOR_ASSET_REL}`, moduleUrl)));

  // 3. Dev: server runs from `src/` (this module at src/artifact-vendor-path.ts).
  candidates.push(fileURLToPath(new URL(`./${VENDOR_SOURCE_REL}`, moduleUrl)));

  // 4. Dev cwd fallbacks.
  candidates.push(join(cwd, 'packages/server/src', VENDOR_SOURCE_REL));
  candidates.push(join(cwd, '../server/src', VENDOR_SOURCE_REL));
  candidates.push(join(cwd, 'src', VENDOR_SOURCE_REL));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
