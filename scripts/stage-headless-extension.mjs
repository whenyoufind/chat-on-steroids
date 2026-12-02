import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareNodeFirefox } from './prepare-fork-firefox.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const daemon = path.join(root, 'out/headless/main.cjs');
const stamp = execFileSync(process.execPath, [daemon, 'companion-build'], { encoding: 'utf8', cwd: root }).trim();
if (!/^[0-9a-f]{12}$/.test(stamp)) throw new Error('Invalid compiled companion stamp');
const result = await prepareNodeFirefox(path.join(root, 'out/headless/companion', stamp));
if (result.stamp !== stamp) throw new Error('Node companion does not match bundle');
console.log('Node companion staged: ' + path.join(result.target, 'manifest.json'));
