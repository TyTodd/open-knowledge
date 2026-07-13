/**
 * Regenerate the vendored React 19 browser-ESM bundle served to artifact
 * renderer iframes (`GET /api/artifacts/vendor/react-runtime.js`).
 *
 * One combined bundle (react + react/jsx-runtime + react-dom/client, no
 * externals) so there is exactly ONE React instance; the iframe import map
 * points all three bare specifiers at this single file. Named react exports are
 * enumerated explicitly (a CJS module's `export *` yields nothing) and derived
 * from React's real keys so this tracks the installed version.
 *
 * Run: `bun packages/server/scripts/build-artifact-vendor.mjs`
 */
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
// React resolves from the app package (its declared dependency).
const appDir = resolve(here, '../../app');
const outFile = resolve(here, '../src/vendor/react/react-runtime.js');

const require = createRequire(resolve(appDir, 'package.json'));
const React = require('react');
const names = Object.keys(React).filter(
  (k) => k !== 'default' && !k.startsWith('__') && /^[A-Za-z_$][\w$]*$/.test(k),
);

const entry = [
  "export { default } from 'react';",
  `export { ${names.join(', ')} } from 'react';`,
  "export { jsx, jsxs } from 'react/jsx-runtime';",
  // jsxDEV: bun's bundler emits the DEVELOPMENT JSX runtime, so the import map
  // maps react/jsx-dev-runtime here too. React's production jsx-dev-runtime has
  // no jsxDEV export, so alias it to the production `jsx` — jsxDEV's first three
  // args (type, props, key) match jsx; the extra dev-only args are ignored.
  "export { jsx as jsxDEV } from 'react/jsx-runtime';",
  "export { createRoot, hydrateRoot } from 'react-dom/client';",
].join('\n');

const res = await esbuild.build({
  bundle: true,
  format: 'esm',
  minify: true,
  platform: 'browser',
  define: { 'process.env.NODE_ENV': '"production"' },
  stdin: { contents: entry, resolveDir: appDir },
  outfile: outFile,
});
console.log(
  `built ${outFile} — ${res.errors.length} errors, ${res.warnings.length} warnings, ${names.length} react exports`,
);
