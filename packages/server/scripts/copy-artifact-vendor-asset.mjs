/**
 * Copy the committed vendored React runtime into the shipped asset tree.
 *
 * `scripts/build-artifact-vendor.mjs` generates `src/vendor/react/react-runtime.js`
 * (committed). This copies it to `dist/assets/artifacts/react-runtime.js` AFTER
 * `tsdown` runs (tsdown's `clean: true` wipes dist, and the file is read via
 * `readFileSync` at runtime so the bundler never sees it — it must be copied
 * explicitly, exactly like the skill bundles).
 *
 * The CLI build then copies `dist/assets/artifacts/` into `cli/dist/assets/
 * artifacts/`, which OK Desktop ships under `Contents/Resources/cli/dist/`.
 * Resolved at runtime by `resolveVendorReactRuntime` (see artifact-vendor-path.ts)
 * and served by `GET /api/artifacts/vendor/react-runtime.js`.
 *
 * Runs as part of `bun run build` (after tsdown). Regenerate the source bundle
 * itself with `bun scripts/build-artifact-vendor.mjs`.
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, '../src/vendor/react/react-runtime.js');
const destDir = resolve(here, '../dist/assets/artifacts');
const dest = resolve(destDir, 'react-runtime.js');

mkdirSync(destDir, { recursive: true });
copyFileSync(src, dest);
console.log(`copied ${src} -> ${dest}`);
