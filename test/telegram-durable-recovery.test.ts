import { afterEach, beforeEach, expect, it } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, readDurable, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import { createSession, flushSessions, initSessionStore, readEvents, readRecentEvents, readOverflowText, resetSessionStoreForTests, upsertMessageEvent, writeOverflowText } from '../src/main/session/store.js';
import { createTelegramTopics, topicAnswerParts } from '../src/main/telegram-topics.js';
import { hydrateTopicEvent, matchesTopicMessage, projectTopicEvent, topicHistoryText, type TopicRead } from '../src/main/telegram-transcript.js';
import type { TelegramLink, TelegramReply } from '../src/main/telegram.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir: string;
beforeEach(async () => {
  dir = await makeTempDir('cos-telegram-durable-');
  initConfigPath(dir); initSessionStore(dir); initDurableStore(dir);
  await saveConfig(defaultConfig());
});
afterEach(async () => {
  resetSessionStoreForTests(); resetDurableForTests();
  await removeTempDir(dir);
});

it.each([true, false])('reopens a real inflight ledger after a simulated stop before commit (mock accepted: %s)', async accepted => {
  const first = await createSession({ title: 'First', conversationId: 'first' });
  const second = await createSession({ title: 'Second', conversationId: 'second' });
  const full = 'a'.repeat(3900) + 'b'.repeat(3900) + 'c'.repeat(3900);
  const asset = await writeOverflowText(first.id, full);
  expect(asset).toBeTruthy();
  const link: TelegramLink = { userId: 7, chatId: 7, userName: '@owner', botName: '@mock', linkedAt: 1 };
  const chats = [first, second].map(session => ({ sessionId: session.id, title: session.title, working: true, approval: false, automation: null, own: true, available: true, startedAt: 1 }));
  const attempts: { thread: number; text: string }[] = [], received: typeof attempts = [];
  let thread = 20, inject = true, attempted = false;
  const open = async () => createTelegramTopics({
    link: () => link, details: () => true, now: () => 1,
    anonymous: n => 'Chat ' + n, sleep: async () => {}, log: () => {},
    api: async (method, params): Promise<TelegramReply> => {
      if (method === 'createForumTopic') return { ok: true, result: { message_thread_id: ++thread } };
      if (method === 'sendMessage') {
        const part = { thread: Number(params.message_thread_id), text: String(params.text) };
        attempts.push(part);
        if (!inject || accepted) received.push(part);
        if (inject) { attempted = true; if (!accepted) throw new Error('mock connection lost'); }
      }
      return { ok: true };
    },
    store: { initial: await readDurable('telegram-topics', { strict: true }), save: async state => {
      // The old execution path stops before writing the post-send state.
      if (inject && attempted) throw new Error('simulated stop before receipt commit');
      await writeDurableNow('telegram-topics', state);
    } }
  });
  const read: TopicRead = async (id, from, since = 0, target) => {
    const events = target
      ? await readRecentEvents(id, 1, { before: Infinity, kinds: ['user_message', 'assistant_message'], acceptEvent: event => matchesTopicMessage(target, projectTopicEvent(event, true)) })
      : await readEvents(id, { from, limit: 128, kinds: ['user_message', 'assistant_message'] });
    return Promise.all(events.map(event => hydrateTopicEvent(event, idAsset => readOverflowText(id, idAsset), false, since)));
  };
  let topics = await open();
  await topics.activate(); await topics.sync(chats, true);
  await upsertMessageEvent(first.id, { kind: 'assistant_message', source: 'extension', time: 100, messageId: 'long', final: true,
    message: { text: 'preview', truncated: true, chars: full.length, assetId: asset! } });
  await upsertMessageEvent(second.id, { kind: 'assistant_message', source: 'extension', time: 100, messageId: 'lost', final: true,
    message: { text: 'only preview', truncated: true, chars: 100, assetId: asset! } });
  await upsertMessageEvent(second.id, { kind: 'assistant_message', source: 'extension', time: 101, messageId: 'good', final: true,
    message: { text: 'independent', truncated: false, chars: 11 } });
  await flushSessions();
  await expect(topics.mirrorTranscript(chats[0]!, read)).rejects.toThrow('simulated stop before receipt commit');
  inject = false;
  resetDurableForTests(); initDurableStore(dir);
  resetSessionStoreForTests(); initSessionStore(dir);
  topics = await open();
  expect(topics.binding(21)?.transcript?.receipt).toMatchObject({ part: 0, phase: 'inflight' });
  await Promise.all(chats.map(chat => topics.mirrorTranscript(chat, read)));
  expect(attempts.filter(part => part.thread === 21).map(part => part.text)).toEqual(topicAnswerParts(full));
  expect(received.filter(part => part.thread === 21).map(part => part.text)).toEqual(topicAnswerParts(full).slice(accepted ? 0 : 1));
  expect(received.filter(part => part.thread === 22).map(part => part.text)).toEqual(['independent']);
  topics = await open();
  expect(topics.binding(21)?.transcript?.issues).toEqual([expect.objectContaining({ part: 0, reason: 'uncertain' })]);
  expect(topics.binding(22)?.transcript?.issues).toEqual([expect.objectContaining({ part: 0, reason: 'unavailable' })]);
  const history = topicHistoryText(await read(second.id, 1));
  expect(history).toContain('[Incomplete retained answer]\nonly preview');
  expect(history).toContain('independent');
  await Promise.all(chats.map(chat => topics.mirrorTranscript(chat, read)));
  expect(attempts).toHaveLength(4);
});
