import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseHeadlessImportConfig } from '../main/config.js';
import { validLink } from '../main/telegram-app.js';
import { importedTopicLedgerMatches } from '../main/telegram-topics.js';
import { isTelegramToken, type TelegramLink } from '../main/telegram.js';

const ledgers = new Set([
  'telegram-link', 'telegram-topics', 'telegram-paused', 'session-input', 'own-sent-receipts',
  'projects', 'chat-groups', 'chatgpt-projects', 'chat-models', 'blocked-chats', 'trusted-chats',
  'goal-replies', 'goal-objectives', 'goal-outcomes', 'goal-switches', 'goal-helper-size',
  'swarm', 'retired-workers', 'bridge-commands', 'continuations', 'request-correlations',
  'rotation-fences', 'scheduled-runs', 'request-plans', 'chats-at-once', 'worker-archive',
  'main-texts', 'code-checkpoints', 'usage-cache'
].map(name => name + '.json'));
const directories = ['sessions', 'input-attachments'];
type FileReceipt = { file: string; sha256: string; bytes: number };
async function digest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function ownedEntry(file: string) {
  const stat = await lstat(file);
  if (stat.uid !== process.getuid?.() || (!stat.isFile() && !stat.isDirectory()))
    throw new Error('Migration requires owned regular files and directories (no symlinks or special files).');
  return stat;
}
async function optionalEntry(file: string) {
  return ownedEntry(file).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
}
async function json(file: string): Promise<unknown> {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch { throw new Error('A migration JSON file could not be read or parsed.'); }
}

/** Only an explicitly stopped desktop snapshot. Never read old secrets or browser storage. */
export async function importDesktop(sourceInput: string, destinationInput: string): Promise<{ files: number; telegram: boolean }> {
  const source = path.resolve(sourceInput), destination = path.resolve(destinationInput);
  if (!(await ownedEntry(source)).isDirectory() || await realpath(source) !== source)
    throw new Error('Use the exact desktop profile directory, not a symlink.');
  if (await optionalEntry(path.join(source, 'cos-node-profile-v1'))) throw new Error('Source must be a desktop profile.');
  if (await realpath(path.dirname(destination)) !== path.dirname(destination) ||
      source === destination || destination.startsWith(source + path.sep) || source.startsWith(destination + path.sep))
    throw new Error('Source and new profile must be separate, canonical directories.');
  if (await optionalEntry(destination)) throw new Error('Destination already exists. Never merge profiles.');
  const configFile = path.join(source, 'config.json');
  if (!(await ownedEntry(configFile)).isFile()) throw new Error('Desktop config missing.');
  const configHash = await digest(configFile);
  const config = parseHeadlessImportConfig(await json(configFile));
  const stage = await mkdtemp(path.join(path.dirname(destination), '.cos-import-'));
  const receipts: FileReceipt[] = [];
  let reserved = false;
  try {
    async function copy(relative: string): Promise<void> {
      const from = path.join(source, relative), to = path.join(stage, relative);
      const stat = await ownedEntry(from);
      if (stat.isDirectory()) {
        await mkdir(to, { mode: 0o700 });
        for (const name of (await readdir(from)).sort()) await copy(path.join(relative, name));
        return;
      }
      const sha256 = await digest(from);
      await copyFile(from, to);
      await chmod(to, 0o600);
      if (await digest(to) !== sha256 || await digest(from) !== sha256) throw new Error('Source changed during copy; stop the desktop and retry.');
      receipts.push({ file: relative, sha256, bytes: stat.size });
    }
    for (const dir of directories) {
      const entry = await optionalEntry(path.join(source, dir));
      if (entry) {
        if (!entry.isDirectory()) throw new Error('Invalid desktop history directory.');
        await copy(dir);
      }
    }
    const state = await optionalEntry(path.join(source, 'state'));
    if (state && !state.isDirectory()) throw new Error('Invalid desktop state directory.');
    await mkdir(path.join(stage, 'state'), { mode: 0o700 });
    if (state) for (const name of (await readdir(path.join(source, 'state'))).sort()) {
      if (!ledgers.has(name)) continue;
      const relative = path.join('state', name);
      if (!(await ownedEntry(path.join(source, relative))).isFile()) throw new Error('Invalid state ledger.');
      await copy(relative);
      await json(path.join(stage, relative));
    }
    const linkPath = path.join(stage, 'state', 'telegram-link.json');
    const topicPath = path.join(stage, 'state', 'telegram-topics.json');
    const link = await optionalEntry(linkPath) ? validLink(await json(linkPath)) : null;
    if (await optionalEntry(linkPath) && !link) throw new Error('Invalid Telegram link.');
    if (link && await optionalEntry(topicPath) && !importedTopicLedgerMatches(await json(topicPath), link))
      throw new Error('Telegram topic ledger belongs to a different link or is invalid.');
    // Check copied files again after the full snapshot, rather than only when each file was copied.
    for (const item of receipts) if (await digest(path.join(source, item.file)) !== item.sha256)
      throw new Error('Source changed during copy; stop the desktop and retry.');
    if (await digest(configFile) !== configHash) throw new Error('Desktop settings changed during copy.');
    await writeFile(path.join(stage, 'config.json'), JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await writeFile(path.join(stage, 'cos-node-profile-v1'), '1\n', { mode: 0o600, flag: 'wx' });
    await writeFile(path.join(stage, 'migration-receipt.json'), JSON.stringify({
      version: 1, sourceConfigSha256: configHash, importedConfigSha256: await digest(path.join(stage, 'config.json')),
      telegram: !!link, files: receipts
    }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    // Reserve a new empty directory atomically. rename cannot overwrite a nonempty directory.
    await mkdir(destination, { mode: 0o700 });
    reserved = true;
    await rename(stage, destination);
    reserved = false;
    return { files: receipts.length, telegram: !!link };
  } finally {
    await rm(stage, { recursive: true, force: true });
    if (reserved) await rmdir(destination).catch(() => undefined);
  }
}

/** Verify the published snapshot again before initializing credentials. */
export async function verifyDesktopImport(directory: string): Promise<void> {
  const receiptPath = path.join(directory, 'migration-receipt.json');
  if (!(await ownedEntry(receiptPath)).isFile()) throw new Error('Invalid migration receipt.');
  const raw = await json(receiptPath) as { version?: number; importedConfigSha256?: string; files?: FileReceipt[] } | null;
  if (!raw || raw.version !== 1 || !Array.isArray(raw.files) ||
      !/^[a-f0-9]{64}$/.test(raw.importedConfigSha256 ?? ''))
    throw new Error('Invalid migration receipt.');
  const config = path.join(directory, 'config.json');
  if (!(await ownedEntry(config)).isFile() || await digest(config) !== raw.importedConfigSha256)
    throw new Error('Imported configuration changed before activation.');
  parseHeadlessImportConfig(await json(config));
  const seen = new Set<string>();
  for (const item of raw.files) {
    if (!item || typeof item.file !== 'string' || path.isAbsolute(item.file) ||
        item.file.split(path.sep).some(part => !part || part === '.' || part === '..') ||
        !/^[a-f0-9]{64}$/.test(item.sha256) || !Number.isSafeInteger(item.bytes) || item.bytes < 0 ||
        seen.has(item.file))
      throw new Error('Invalid migration receipt entry.');
    const parts = item.file.split(path.sep);
    if (!(directories.includes(parts[0]!) && parts.length > 1) &&
        !(parts[0] === 'state' && parts.length === 2 && ledgers.has(parts[1]!)))
      throw new Error('Unexpected migration receipt path.');
    seen.add(item.file);
    let current = directory;
    for (const part of parts) {
      current = path.join(current, part);
      await ownedEntry(current); // Reject symlinked ancestors too.
    }
    const stat = await ownedEntry(current);
    if (!stat.isFile() || stat.size !== item.bytes || await digest(current) !== item.sha256)
      throw new Error('Imported file changed before activation.');
  }
  // An injected/unlisted ledger must not silently become active at startup.
  const scan = async (relative: string): Promise<void> => {
    const target = path.join(directory, relative);
    const stat = await optionalEntry(target);
    if (!stat) return;
    if (stat.isDirectory()) {
      for (const name of await readdir(target)) await scan(path.join(relative, name));
    } else if (!seen.has(relative)) throw new Error('Unexpected file in imported state.');
  };
  for (const name of [...directories, 'state']) await scan(name);
}

/** getMe only: never poll, consume updates, unlink or reassign topic identity. */
export async function verifyImportedTelegramToken(token: string, link: TelegramLink, request: typeof fetch = fetch): Promise<void> {
  if (!isTelegramToken(token)) throw new Error('Invalid Telegram token format.');
  let response: { ok?: boolean; result?: { id?: number; is_bot?: boolean; username?: string } };
  try {
    const reply = await request('https://api.telegram.org/bot' + token + '/getMe', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    response = await reply.json();
    if (!reply.ok) throw new Error('refused');
  } catch { throw new Error('Telegram identity could not be verified; no credential saved.'); }
  if (!response?.ok || response.result?.is_bot !== true || String(response.result.id) !== token.split(':')[0] ||
      response.result.username?.toLowerCase() !== link.botName.replace(/^@/, '').toLowerCase())
    throw new Error('Token does not identify the imported Telegram bot; no credential saved.');
}
