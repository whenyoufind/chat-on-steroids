import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { addProject } from '../src/main/projects.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
type Handler = (event: unknown, payload: unknown) => Promise<any>;
const handlers = new Map<string, Handler>();
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: Handler) => handlers.set(name, handler), removeHandler: (name: string) => handlers.delete(name) },
  BrowserWindow: class {}, clipboard: {}, dialog: {}, shell: {}, nativeTheme: { themeSource: 'system' },
  app: { on: vi.fn(), once: vi.fn(), getPath: () => '', getVersion: () => '0.0.0', getAppPath: () => process.cwd(), isPackaged: false },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (text: string) => Buffer.from(text),
    decryptStringAsync: async (data: Buffer) => ({ result: data.toString(), shouldReEncrypt: false })
  }
}));
const extensionPath = vi.hoisted(() => ({ prepare: (() => null) as (running: string | null) => { build: string; ready: boolean } | null }));
vi.mock('../src/main/extension-path.js', () => ({ extensionDir: () => process.cwd(), shippedExtensionBuild: () => null, extensionUpdateOffer: () => null,
  prepareExtensionUpdate: (running: string | null) => extensionPath.prepare(running) }));
vi.mock('../src/main/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/connection.js')>();
  return { ...actual, connect: async () => {}, getStatus: () => ({ ...actual.getStatus(), state: 'connected' }) };
});
vi.mock('../src/main/browser.js', () => ({ openInPreferredBrowser: async () => 'chrome.exe', isPreferredBrowserRunning: async () => null }));
const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initSecretsPath } = await import('../src/main/secrets.js');
const { initDurableStore, flushDurable, resetDurableForTests, writeDurableNow } = await import('../src/main/durable.js');
const { getSession, rebindSession, initSessionStore, resetSessionStoreForTests } = await import('../src/main/session/store.js');
const { registerIpc } = await import('../src/main/ipc.js');
const { bridgePort, startBridge, stopBridge, stopRecoverySweepTimerForTests } = await import('../src/main/bridge.js');
const input = await import('../src/main/session/input.js');
const goal = await import('../src/main/goal.js');
const { makeTempDir, removeTempDir } = await import('./helpers.js');
let directory: string;
let bearer: string;
const pushed = vi.fn();
async function post(route: string, body: unknown) {
  const response = await fetch(`http://127.0.0.1:${bridgePort()}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() as any };
}
beforeAll(async () => {
  directory = await makeTempDir('clf-input-integration-');
  initConfigPath(directory); initSecretsPath(directory); initDurableStore(directory); initSessionStore(directory);
  await saveConfig(defaultConfig());
  registerIpc(() => ({ isDestroyed: () => false, webContents: { send: pushed } }) as never, () => undefined);
  await startBridge();
  // These tests move a mocked Date.now by minutes and call the sweep themselves. The bridge's own
  // 30-second timer would read such a jump as the computer waking and push every deadline 90 s
  // (a flake under load: a silence repair was missing at the step that expects it).
  stopRecoverySweepTimerForTests();
  const paired = await post('/pair', {});
  expect(paired.status).toBe(200);
  bearer = paired.body.token;
});
beforeEach(async () => {
  await writeDurableNow('session-input', []);
  await writeDurableNow('plugin-refresh', []);
  goal.resetGoalStateForTests(); input.resetInputForTests(); pushed.mockClear();
  await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, autoContinue: false }, goal: { ...defaultConfig().goal, enabled: false } });
});

afterAll(async () => {
  await stopBridge(); await flushDurable(); resetSessionStoreForTests(); resetDurableForTests();
  await removeTempDir(directory);
});

it('drives the production Telegram runtime through native topics, browser receipts, history and restart (mock Bot API)', async () => {
  const { connectTelegram, resetTelegramForTests, noteTelegramSessionChange } = await import('../src/main/telegram-app.js');
  const { readDurable } = await import('../src/main/durable.js');
  const { mobileInputId } = await import('../src/main/telegram-mobile.js');
  const { readInputAttachmentChunk } = await import('../src/main/session/input-attachments.js');
  const { startTelegramRuntime } = await import('../src/main/telegram-runtime.js');
  const { restoreChatModels, resetChatModelsForTests } = await import('../src/main/chat-models.js');
  const { DEFAULT_PHONE_PUSH } = await import('../src/shared/phone-push.js');
  const { clearSecret } = await import('../src/main/secrets.js');
  const folder = path.join(directory, 'mobile-ui-' + randomUUID());
  await fs.mkdir(folder);
  await saveConfig({ ...defaultConfig(), roots: [{ name: 'mobile-ui', path: folder }], ui: { ...defaultConfig().ui, autoContinue: false, followUp: 'queue', phonePush: { ...DEFAULT_PHONE_PUSH, includeDetails: true, telegramSteer: true } } });
  const project = await addProject(folder, { chatgpt: 'later' });
  await writeDurableNow('telegram-link', null);
  await writeDurableNow('telegram-topics', null);
  await writeDurableNow('telegram-paused', []);
  const TOKEN = '123456789:TestOnlySyntheticToken_1234567890';
  const user = 4242, bytes = Buffer.from('real staged mobile attachment');
  const selection = { model: 'gpt-6-astra', reasoningEffort: 'high' as const };
  const models = () => [{ id: selection.model, label: 'Observed model', efforts: [selection.reasoningEffort] }];
  resetChatModelsForTests();
  await writeDurableNow('chat-models', { observedAt: Date.now(), models: models() });
  await restoreChatModels();
  let unsubscribe: (() => void) | undefined;
  const calls: Array<{ method: string; params: Record<string, any>; resultId?: number }> = [];
  let release: (() => void) | null = null, updateId = 100, messageId = 1000, threadId = 2000;
  const pending: unknown[] = [];
  const mockFetch = async (url: string, init: { body: string; signal?: AbortSignal }) => {
    expect(url.startsWith('https://api.telegram.org/bot' + TOKEN + '/')).toBe(true);
    const method = url.split('/').at(-1)!, params = JSON.parse(init.body);
    const call: (typeof calls)[number] = { method, params }; calls.push(call);
    const answer = (result: unknown) => ({ status: 200, json: async () => ({ ok: true, result }) });
    if (method === 'getUpdates') {
      if (params.timeout === 0) return answer([]);
      if (!pending.length) await new Promise<void>((resolve, reject) => {
        const abort = () => { release = null; reject(new Error('stopped')); };
        release = () => { init.signal?.removeEventListener('abort', abort); resolve(); };
        init.signal?.addEventListener('abort', abort, { once: true });
      });
      return answer(pending.splice(0));
    }
    if (method === 'getMe') return answer({ username: 'test_only_bot', is_bot: true });
    if (method === 'createForumTopic') return answer({ message_thread_id: ++threadId });
    if (method === 'sendMessage') return answer({ message_id: call.resultId = ++messageId });
    if (method === 'editMessageText') return answer({ message_id: params.message_id });
    if (method === 'getFile') return answer({ file_path: 'documents/test.txt', file_size: bytes.length });
    return answer(true);
  };
  const fileFetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('https://api.telegram.org/file/bot' + TOKEN + '/documents/test.txt');
    expect(init.redirect).toBe('error');
    return new Response(bytes);
  });
  const boot = async () => {
    unsubscribe = await startTelegramRuntime({ fetch: async (url, init) => {
      if (url.startsWith('https://api.telegram.org/file/')) return fileFetch(url, init);
      const reply = await mockFetch(url, { body: String(init.body), signal: init.signal ?? undefined });
      return new Response(JSON.stringify(await reply.json()), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
    } });
  };
  const settle = () => vi.waitFor(() => { expect(pending).toHaveLength(0); expect(release).not.toBeNull(); }, { timeout: 10_000, interval: 20 });
  const push = async (event: unknown) => {
    await settle(); pending.push({ update_id: ++updateId, ...(event as object) });
    const go = release; release = null; go?.(); await settle();
  };
  const say = (text: string, thread?: number, extra: Record<string, unknown> = {}) => push({ message: {
    message_id: ++messageId, text, date: Math.floor(Date.now() / 1000), chat: { id: user, type: 'private' }, from: { id: user },
    ...(thread ? { message_thread_id: thread } : {}), ...extra
  } });
  const press = (data: string, thread?: number) => push({ callback_query: { id: 'q' + updateId, data,
    from: { id: user }, message: { message_id: messageId, chat: { id: user }, ...(thread ? { message_thread_id: thread } : {}) } } });
  const keyboard = (label: string) => {
    const menu = calls.findLast(c => c.params.reply_markup?.inline_keyboard?.flat().some((b: any) => b.text === label));
    const key = menu?.params.reply_markup.inline_keyboard.flat().find((b: any) => b.text === label);
    expect(key, label).toBeDefined(); return key.callback_data as string;
  };
  try {
    await boot();
    const pairing = await connectTelegram(TOKEN);
    expect(pairing.state).toBe('pairing');
    await say('/start ' + pairing.code);
    await press(keyboard('Topics'));
    expect(calls.find(c => c.method === 'setMySettings')?.params).toMatchObject({ has_topics_enabled: true, has_topic_sidebar: true, callback_query_mode: 'default' });
    await press(keyboard('New chat'));
    await press(keyboard(project.name));
    const ledger = await readDurable<any>('telegram-topics');
    const draft = ledger.rows[0], id = draft.sessionId, thread = draft.thread;
    expect(draft).toMatchObject({ thread: 2001, draft: { projectId: project.id, submitted: false } });
    expect(await getSession(id)).toBeNull();
    await press('mobile:models', thread);
    await press(keyboard('Observed model'), thread);
    await press(keyboard('High'), thread);
    await say('', thread, { message_id: 10000, text: undefined, caption: 'Inspect the file', document: { file_id: 'mock_document', file_name: 'test.txt', file_size: bytes.length } });
    expect(fileFetch).toHaveBeenCalledTimes(1);
    const entry = (await input.listInputs()).find(r => r.id === id)!;
    expect(entry).toMatchObject({ opening: true, via: 'telegram', sessionId: id, projectId: project.id, ...selection, attachments: [{ name: 'test.txt', size: bytes.length }] });
    const acknowledgements = () => calls.filter(c => c.method === 'sendMessage' && c.params.text === '✓ Accepted.');
    expect(acknowledgements()).toEqual([expect.objectContaining({ params: expect.objectContaining({ message_thread_id: thread, disable_notification: true }) })]);
    const owner = 'mobile-ui-browser', conversationId = randomUUID();
    expect((await post('/input/claim', { id, owner, conversationId: null, requiresAuthorization: true })).body.input).toMatchObject({ id, ...selection });
    expect(Buffer.from(await readInputAttachmentChunk(entry.attachments![0]!, 0), 'base64')).toEqual(bytes);
    expect((await post('/input/claim', { id, owner, conversationId: null, authorize: true })).body.ok).toBe(true);
    expect((await post('/input/bind', { id, owner, conversationId })).body.ok).toBe(true);
    expect((await post('/input/ack', { id, owner, conversationId, messageId: randomUUID() })).body.ok).toBe(true);
    const turnId = randomUUID(), at = Date.now();
    expect((await post('/events', { conversationId, events: [
      { kind: 'turn_start', turnId, time: at },
      { kind: 'assistant_message', messageId: randomUUID(), turnId, text: 'Verified final from recorder', state: 'final', final: true, time: at + 1 },
      { kind: 'turn_end', turnId, outcome: 'completed', time: at + 2 }
    ] })).status).toBe(200);
    noteTelegramSessionChange([id]);
    await vi.waitFor(() => expect(calls.some(c => c.method === 'sendMessage' && c.params.message_thread_id === thread && c.params.text === 'Verified final from recorder')).toBe(true), { timeout: 10_000 });
    // Real runtime projects history onto the control panel, never an ordinary answer.
    await press('mobile:history', thread);
    const ordinary = calls.find(c => c.method === 'sendMessage' && c.params.text === 'Verified final from recorder');
    expect(ordinary?.resultId).toBeDefined();
    const savedPanel = (await readDurable<any>('telegram-topics')).rows.find((row: any) => row.sessionId === id).panelId;
    expect(calls.some(c => c.method === 'editMessageText' && c.params.message_id === savedPanel &&
      String(c.params.text).includes('Verified final from recorder'))).toBe(true);
    expect(calls.some(c => c.method === 'editMessageText' && c.params.message_id === ordinary!.resultId)).toBe(false);
    await settle(); await flushDurable();
    unsubscribe?.(); resetTelegramForTests(); input.resetInputForTests();
    await boot();
    await say('Duplicate', thread, { message_id: 10000 });
    expect((await input.listInputs()).filter(r => r.via === 'telegram')).toHaveLength(1);
    expect(acknowledgements()).toHaveLength(1);
    const resumedConversationId = randomUUID();
    expect(await rebindSession(id, conversationId, resumedConversationId)).toBe(true);
    await say('Continue from phone', thread, { message_id: 10001 });
    const link = await readDurable<any>('telegram-link');
    expect((await input.listInputs()).find(r => r.id === mobileInputId(link, 10001))).toMatchObject({ sessionId: id, conversationId: resumedConversationId, via: 'telegram', ...selection });
    expect(calls.filter(c => c.method === 'createForumTopic')).toHaveLength(1);
    expect(calls.filter(c => c.method === 'sendMessage' && c.params.text === 'Verified final from recorder')).toHaveLength(1);
    await say('Start fresh from All', 7001, { message_id: 7002, is_topic_message: true });
    const newRow = (await readDurable<any>('telegram-topics')).rows.find((row: any) => row.thread === 7001);
    expect(newRow).toMatchObject({ lastInbound: 7002, lastResult: 'sent', draft: { projectId: null, submitted: true } });
    const allInput = (await input.listInputs()).find(r => r.id === newRow.sessionId);
    expect(allInput).toMatchObject({ opening: true, sessionId: newRow.sessionId, via: 'telegram', text: 'Start fresh from All' });
    expect(calls.filter(c => c.method === 'createForumTopic')).toHaveLength(1);
    expect(acknowledgements().filter(c => c.params.message_thread_id === 7001)).toHaveLength(1);
    await say('Start fresh from All', 7001, { message_id: 7002, is_topic_message: true });
    expect((await input.listInputs()).filter(r => r.id === newRow.sessionId)).toHaveLength(1);
    expect(acknowledgements().filter(c => c.params.message_thread_id === 7001)).toHaveLength(1);
  } finally {
    unsubscribe?.(); resetTelegramForTests(); resetChatModelsForTests();
    await flushDurable();
    await clearSecret('telegramBotToken');
    await writeDurableNow('telegram-link', null);
    await writeDurableNow('telegram-topics', null);
  }
}, 45_000);
