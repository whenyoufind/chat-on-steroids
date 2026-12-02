import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { prepareCanonicalCompanion } from './prepare-fork-firefox.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const companion = await prepareCanonicalCompanion(path.join(root, 'extension'), path.join(root, 'out/headless/companion'));
const replacements = new Map([
  ['electron', 'platform-adapter.ts'],
  ['./cos-browser/selection.js', 'no-embedded-browser.ts'],
  ['../cos-browser/selection.js', 'no-embedded-browser.ts'],
  ['../desktop-ask-window.js', 'no-native-approval.ts']
]);
const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/headless/main.ts'],
  outfile: 'out/headless/main.cjs',
  platform: 'node', target: 'node22', format: 'cjs',
  bundle: true, packages: 'external', metafile: true,
  define: { __COS_NODE_COMPANION_BUILD__: JSON.stringify(companion.stamp) },
  // Keep the existing CommonJS __dirname contract, including native dependencies.
  plugins: [{
    name: 'node-runtime-boundaries',
    setup(builder) {
      builder.onResolve({ filter: /^(electron|\.\.?\/.*(?:desktop-ask-window|cos-browser\/selection)\.js)$/ }, args => {
        const replacement = replacements.get(args.path);
        if (replacement) return { path: path.join(root, 'src/headless', replacement) };
      });
    }
  }]
});
const inputs = Object.keys(result.metafile.inputs);
const imports = Object.values(result.metafile.outputs).flatMap(output => output.imports);
if (imports.some(entry => entry.path === 'electron' || entry.path.startsWith('electron/')) ||
    inputs.some(input => /src\/main\/(?:index|ipc|desktop-ask-window|cos-browser\/host|cos-browser\/index)\.ts$/.test(input))) {
  throw new Error('Electron desktop runtime leaked into the Node bundle');
}
console.log('Node daemon built: out/headless/main.cjs (no Electron runtime imports)');
