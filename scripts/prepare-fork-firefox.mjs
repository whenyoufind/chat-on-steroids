/** Prepare a manually loaded Firefox companion without replacing a live add-on directory. */
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { firefoxManifest } from './stage-firefox-extension.mjs';
import { extensionFiles, extensionStamp, STAMP_FILE } from './write-extension-stamp.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Reusing a path is permitted only if every byte (including the Gecko manifest)
// already matches. Never repair/replace a directory Firefox might be loading.
async function verify(target, expected) {
  const entries = [];
  async function visit(dir, prefix = '') {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) await visit(path.join(dir, entry.name), name + '/');
      else if (entry.isFile()) entries.push(name);
      else throw new Error('Unexpected non-file in prepared Firefox build: ' + name);
    }
  }
  if (!(await lstat(target)).isDirectory()) throw new Error('Prepared Firefox build is not a directory');
  await visit(target);
  if (entries.length !== expected.size || entries.some(name => !expected.has(name))) throw new Error('Prepared Firefox build has unexpected files');
  for (const [name, bytes] of expected) {
    if (!(await readFile(path.join(target, name))).equals(bytes)) throw new Error('Prepared Firefox build differs: ' + name);
  }
}

async function prepareCompanion(source, destination, kind) {
  // Resolve the installation once. A Guix profile can advance while staging.
  source = await realpath(source);
  const stamp = (await readFile(path.join(source, STAMP_FILE), 'utf8')).trim();
  if (!/^[0-9a-f]{12}$/.test(stamp) || extensionStamp(source) !== stamp) throw new Error('Source does not match its canonical build stamp');
  const canonical = new Map();
  const hash = createHash('sha256');
  for (const name of extensionFiles(source)) {
    const bytes = await readFile(path.join(source, name));
    canonical.set(name, bytes);
    hash.update(`${name}\0`).update(bytes);
  }
  if (hash.digest('hex').slice(0, 12) !== stamp) throw new Error('Source changed during preparation');
  const original = JSON.parse(canonical.get('manifest.json').toString('utf8'));
  const manifest = kind === 'canonical' ? original : firefoxManifest(original);
  // This is a local fork package, not the upstream signed release. Retain the
  // add-on ID (storage identity), but never point this staging at upstream updates.
  const expected = new Map(canonical);
  if (kind !== 'canonical') {
    delete manifest.browser_specific_settings.gecko.update_url;
    if (kind === 'node') manifest.browser_specific_settings.gecko.id = 'companion-node@fxmfxmfx.github.com';
    expected.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
    expected.set('LICENSE', await readFile(path.join(root, 'LICENSE')));
  }
  expected.set(STAMP_FILE, Buffer.from(stamp + '\n'));
  if (extensionStamp(source) !== stamp) throw new Error('Source changed during preparation');
  destination = path.resolve(destination);
  await mkdir(destination, { recursive: true });
  if (await realpath(destination) !== destination) throw new Error('Firefox build destination must not traverse symlinks');
  const target = path.join(destination, stamp);
  const relative = path.relative(source, target);
  if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) throw new Error('Source and destination overlap');
  const existing = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (existing) { await verify(target, expected); return { target, stamp, version: manifest.version, source }; }
  const stage = await mkdtemp(path.join(destination, '.prepare-'));
  try {
    for (const [name, bytes] of expected) {
      const file = path.join(stage, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes, { flag: 'wx' });
    }
    await verify(stage, expected);
    try { await rename(stage, target); }
    catch (error) {
      // Another preparation won the same content-addressed name. Verify it;
      // no recursive removal, and no replacement of the winner.
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      await verify(target, expected);
    }
    return { target, stamp, version: manifest.version, source };
  } finally { await rm(stage, { recursive: true, force: true }); }
}

export const prepareCanonicalCompanion = (source, destination) => prepareCompanion(source, destination, 'canonical');
export const prepareForkFirefox = (source, destination = path.join(root, 'release', 'firefox-builds')) => prepareCompanion(source, destination, 'firefox');
export const prepareNodeFirefox = (source, destination = path.join(root, 'release', 'firefox-node')) => prepareCompanion(source, destination, 'node');

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/prepare-fork-firefox.mjs /exact/app/resources/extension');
  const result = await prepareForkFirefox(process.argv[2]);
  console.log(JSON.stringify(result, null, 2));
  console.log('Prepared only; do not reload the add-on or restart the app until all affected chats are idle.');
}
