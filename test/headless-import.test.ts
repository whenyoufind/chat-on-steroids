import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/main/config.js';
import { importDesktop, verifyDesktopImport, verifyImportedTelegramToken } from '../src/headless/import-desktop.js';
import { acquireProfile } from '../src/headless/profile.js';

const temp: string[] = [];
afterEach(async () => { await Promise.all(temp.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const link = { userId: 7, chatId: 7, userName: '@owner', botName: '@old_bot', linkedAt: 123 };
const ledger = { scope: JSON.stringify([link.botName, link.userId, link.chatId, link.linkedAt]), enabled: true, rows: [
  { sessionId: 'session-one', thread: 21, number: 1, name: 'Chat', answerThrough: 12, panelId: 31, lastInbound: 32,
    transcript: { since: 1, cursor: 9, delivered: [7], receipt: { origin: 9, seq: 9, part: 0, hash: 'fixture', phase: 'inflight' } } }
] };
async function fixture() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'cos-node-import-')); temp.push(base);
  const source = path.join(base, 'desktop'), destination = path.join(base, 'node');
  await mkdir(path.join(source, 'state'), { recursive: true });
  await mkdir(path.join(source, 'sessions', 'session-one', 'assets'), { recursive: true });
  const config = defaultConfig();
  config.ui.chatBrowser = 'cos'; config.ui.linuxDesktopEnabled = true;
  await writeFile(path.join(source, 'config.json'), JSON.stringify(config));
  await writeFile(path.join(source, 'secrets.bin'), 'do-not-copy');
  await writeFile(path.join(source, 'state', 'connector-identity.json'), '{"doNotCopy":true}');
  await writeFile(path.join(source, 'state', 'telegram-link.json'), JSON.stringify(link));
  await writeFile(path.join(source, 'state', 'telegram-topics.json'), JSON.stringify(ledger));
  await writeFile(path.join(source, 'sessions', 'session-one', 'assets', 'answer'), 'full overflow text');
  return { source, destination };
}
it('imports history, exact topic scope and inflight receipt without reading old credentials or overwriting', async () => {
  const { source, destination } = await fixture();
  const result = await importDesktop(source, destination);
  expect(result).toEqual({ files: 3, telegram: true });
  await verifyDesktopImport(destination);
  expect(JSON.parse(await readFile(path.join(destination, 'state/telegram-topics.json'), 'utf8'))).toEqual(ledger);
  expect(JSON.parse(await readFile(path.join(destination, 'state/telegram-link.json'), 'utf8'))).toEqual(link);
  expect(await readFile(path.join(destination, 'sessions/session-one/assets/answer'), 'utf8')).toBe('full overflow text');
  const cfg = JSON.parse(await readFile(path.join(destination, 'config.json'), 'utf8'));
  expect(cfg.ui.chatBrowser).toBe('firefox'); expect(cfg.ui.linuxDesktopEnabled).toBe(false);
  await expect(stat(path.join(destination, 'secrets.bin'))).rejects.toThrow();
  await expect(stat(path.join(destination, 'state/connector-identity.json'))).rejects.toThrow();
  expect(await readFile(path.join(source, 'secrets.bin'), 'utf8')).toBe('do-not-copy');
  const lock = await acquireProfile(destination, false); await lock.release();
  await expect(importDesktop(source, destination)).rejects.toThrow(/exists/);
});
it('refuses foreign or damaged topic state without publishing a profile', async () => {
  const { source, destination } = await fixture();
  await writeFile(path.join(source, 'state/telegram-topics.json'), JSON.stringify({ ...ledger, scope: 'different' }));
  await expect(importDesktop(source, destination)).rejects.toThrow(/different link/);
  await expect(stat(destination)).rejects.toThrow();
});
it('does not follow a history symlink or publish a partial profile', async () => {
  const { source, destination } = await fixture();
  await symlink(path.join(source, 'secrets.bin'), path.join(source, 'sessions/session-one/secret'));
  await expect(importDesktop(source, destination)).rejects.toThrow(/symlinks/);
  await expect(stat(destination)).rejects.toThrow();
});
it('validates the original bot through getMe only; refuses another bot and redacts failed requests', async () => {
  const token = '123456789:TestOnlySyntheticToken_1234567890';
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true, result: { id: 123456789, is_bot: true, username: 'old_bot' } })));
  await verifyImportedTelegramToken(token, link, fetcher);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledWith(expect.stringMatching(/\/getMe$/), expect.objectContaining({ redirect: 'error' }));
  await expect(verifyImportedTelegramToken(token, { ...link, botName: '@other' }, fetcher)).rejects.toThrow(/does not identify/);
  await expect(verifyImportedTelegramToken(token, link, async () => { throw new Error(token); })).rejects.toThrow('Telegram identity could not be verified; no credential saved.');
});

it('refuses activation after a copied receipt or history asset has changed', async () => {
  const { source, destination } = await fixture();
  await importDesktop(source, destination);
  await writeFile(path.join(destination, 'sessions/session-one/assets/answer'), 'changed');
  await expect(verifyDesktopImport(destination)).rejects.toThrow(/changed/);
});
