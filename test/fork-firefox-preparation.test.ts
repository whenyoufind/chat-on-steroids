import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
// @ts-expect-error Plain ESM packaging scripts.
import { prepareForkFirefox } from '../scripts/prepare-fork-firefox.mjs';
// @ts-expect-error Plain ESM packaging scripts.
import { extensionStamp } from '../scripts/write-extension-stamp.mjs';

const fixtures: string[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true }))); });
async function fixture() {
  const dir = path.join(process.cwd(), 'release', `fork-preparation-test-${randomUUID()}`);
  fixtures.push(dir);
  const source = path.join(dir, 'source'), builds = path.join(dir, 'builds');
  await fs.cp('extension', source, { recursive: true });
  const stamp = async () => { const value = extensionStamp(source); await fs.writeFile(path.join(source, 'build-stamp.txt'), value + '\n'); return value; };
  await stamp();
  return { source, builds, stamp };
}

it('prepares exact distinct builds without changing an earlier add-on or allowing upstream updates', async () => {
  const { source, builds, stamp } = await fixture();
  const [a, b] = await Promise.all([prepareForkFirefox(source, builds), prepareForkFirefox(source, builds)]);
  expect(a).toEqual(b);
  const first = await fs.readFile(path.join(a.target, 'background.js'));
  const manifest = JSON.parse(await fs.readFile(path.join(a.target, 'manifest.json'), 'utf8'));
  expect(manifest.browser_specific_settings.gecko.id).toBe('companion@chatonsteroids.app');
  expect(manifest.browser_specific_settings.gecko.update_url).toBeUndefined();
  await fs.appendFile(path.join(source, 'background.js'), '\n// second build\n');
  await expect(prepareForkFirefox(source, builds)).rejects.toThrow(/stamp/);
  const next = await stamp();
  const c = await prepareForkFirefox(source, builds);
  expect(c.stamp).toBe(next);
  expect(c.target).not.toBe(a.target);
  expect(await fs.readFile(path.join(a.target, 'background.js'))).toEqual(first);
  expect(await fs.readFile(path.join(c.target, 'background.js'))).toEqual(await fs.readFile(path.join(source, 'background.js')));
});

it('refuses to repair an existing corrupted add-on in place', async () => {
  const { source, builds } = await fixture();
  const { target } = await prepareForkFirefox(source, builds);
  const file = path.join(target, 'background.js');
  await fs.writeFile(file, 'do not overwrite');
  await expect(prepareForkFirefox(source, builds)).rejects.toThrow(/differs/);
  expect(await fs.readFile(file, 'utf8')).toBe('do not overwrite');
});
