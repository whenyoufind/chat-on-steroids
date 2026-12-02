import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTelegram, isTelegramToken, type TelegramLink, type TelegramReply, type TelegramDeps } from '../src/main/telegram.js';
import type { MobileBackend, MobileResult, MobileSend } from '../src/main/telegram-mobile.js';
import { statusChatsFrom, telegramStatus } from '../src/main/telegram-status.js';

const TOKEN = '123456789:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ1';
const ME = 4242, STRANGER = 777;

/** A scripted Telegram: getUpdates hands out what tests queue, then waits like a long poll. */
function fakeTelegram(options: { token?: string | null; link?: TelegramLink | null; now?: () => number; sleep?: TelegramDeps['sleep']; topicState?: { value: unknown }; mobile?: MobileBackend; transcript?: TelegramDeps['transcript'] } = {}) {
  const calls: Array<{ method: string; params: Record<string, any> }> = [];
  const batches: Array<TelegramReply | Error> = [];
  let waiting: ((reply: TelegramReply | Error) => void) | null = null;
  let link = options.link ?? null;
  let token = options.token === undefined ? TOKEN : options.token;
  let update = 100;
  const logs: string[] = [];
  const changes = vi.fn();
  const deny = vi.fn(async () => 'denied' as 'denied' | 'already' | 'failed');
  // Phase 2: what /stop, /pause and /resume could act on, the action, and a reply sent to a chat.
  const targets = vi.fn(async (_action: 'stop' | 'pause' | 'resume') => [] as Array<{ sessionId: string }>);
  const act = vi.fn(async (_action: 'stop' | 'pause' | 'resume', _sessionId: string) => 'done' as 'done' | 'nothing' | 'failed');
  const steer = vi.fn(async (_sessionId: string, _text: string) => 'sent' as 'sent' | 'queued' | 'off' | 'refused' | 'failed');
  const chats = vi.fn(async () => [] as Array<{ sessionId: string; title: string; working: boolean; approval: boolean; automation: 'Goal' | 'Loop' | null; own?: boolean; paused?: boolean; completedEnd?: number }>);
  const details = vi.fn(() => false);
  const lastAnswer = vi.fn(async (_id: string) => 'Latest recorded reply');
  const completedAnswer = vi.fn(async (_id: string, _end: number): Promise<{ id: string; text: string } | null> => null);
  let messageId = 1000, threadId = 2000;
  let polls = 0;
  const now = options.now ?? (() => Date.now());
  const replies: Record<string, (params: Record<string, any>) => TelegramReply | Promise<TelegramReply>> = {
    getMe: () => ({ ok: true, result: { username: 'cos_test_bot', is_bot: true } }),
    sendMessage: () => ({ ok: true, result: { message_id: ++messageId } }),
    answerCallbackQuery: () => ({ ok: true }),
    editMessageText: () => ({ ok: true }),
    createForumTopic: () => ({ ok: true, result: { message_thread_id: ++threadId } })
  };
  const download = vi.fn(async () => new Uint8Array([1, 2, 3]));
  const upload = vi.fn(async (_thread: number, _name: string, _bytes: Uint8Array, current: () => boolean) => ({ ok: current() }));
  const bot = createTelegram({
    mobile: options.mobile, download: options.mobile ? download : undefined, upload: options.mobile ? upload : undefined,
    topicStore: options.topicState ? { initial: options.topicState.value, save: async state => { options.topicState!.value = structuredClone(state); } } : undefined,
    token: async () => token,
    link: () => link,
    saveLink: async next => { link = next; },
    api: async (_token, method, params, signal) => {
      calls.push({ method, params });
      if (method === 'getUpdates' && params.timeout === 0) return { ok: true, result: [{ update_id: 99 }] };
      if (method === 'getUpdates') {
        polls++;
        const next = batches.shift();
        if (next instanceof Error) throw next;
        if (next) return next;
        // A long poll: it answers when something arrives, as Telegram does.
        return new Promise<TelegramReply>((resolve, reject) => {
          waiting = reply => { waiting = null; if (reply instanceof Error) reject(reply); else resolve(reply); };
          signal?.addEventListener('abort', () => { waiting = null; reject(new Error('aborted')); }, { once: true });
        });
      }
      return replies[method]?.(params) ?? { ok: true };
    },
    now,
    log: line => logs.push(line),
    status: async details => details ? 'status with names' : 'status counts',
    details,
    chats,
    lastAnswer,
    completedAnswer, transcript: options.transcript,
    deny,
    targets,
    act,
    steer,
    text: (source, values = []) => values.reduce<string>((out, value, index) => out.replace(`{${index}}`, String(value)), source),
    changed: changes,
    sleep: options.sleep ?? (async () => undefined),
    random: count => Array.from({ length: count }, (_, index) => index)
  });
  const deliver = (reply: TelegramReply | Error) => { if (waiting && !batches.length) waiting(reply); else batches.push(reply); };
  const message = (from: number, text: string, extra: Record<string, unknown> = {}) => ({ update_id: update++, message: {
    message_id: update, date: Math.floor(now() / 1000), text, chat: { id: from, type: 'private' }, from: { id: from, username: from === ME ? 'me' : 'other' }, ...extra } });
  const button = (from: number, data: string, extra: Record<string, unknown> = {}) => ({ update_id: update++, callback_query: { id: `q${update}`, data, from: { id: from },
    message: { message_id: 55, chat: { id: ME }, text: 'A chat is waiting for you.', ...extra } } });
  return {
    bot, calls, logs, changes, deny, replies, targets, act, steer, chats, details, lastAnswer, completedAnswer, download, upload,
    /** The id Telegram gave the last message the bot sent. */
    get lastMessageId() { return messageId; },
    get link() { return link; },
    setToken(next: string | null) { token = next; },
    queue(...updates: unknown[]) { deliver({ ok: true, result: updates }); },
    queueReply(reply: TelegramReply | Error) { deliver(reply); },
    message, button,
    get polls() { return polls; },
    sent: (method = 'sendMessage') => calls.filter(call => call.method === method).map(call => call.params),
    /** Until the bot waits on its next long poll, everything queued handled. */
    settled: () => vi.waitFor(() => { expect(batches).toHaveLength(0); expect(waiting).not.toBeNull(); }, { timeout: 10_000 })
  };
}

let current: ReturnType<typeof fakeTelegram> | null = null;
afterEach(() => { current?.bot.stop(); current = null; });

const linked = (): TelegramLink => ({ userId: ME, chatId: ME, userName: '@me', botName: '@cos_test_bot', linkedAt: 1 });

it('knows a bot token from @BotFather when it sees one', () => {
  expect(isTelegramToken(TOKEN)).toBe(true);
  expect(isTelegramToken(` ${TOKEN} `)).toBe(true);
  for (const bad of ['', 'abc', '123:short', `${TOKEN} extra`, 'bot123456789:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ1']) expect(isTelegramToken(bad)).toBe(false);
});

describe('linking', () => {
  it('links exactly the account that sends the code shown, and answers it there', async () => {
    const telegram = current = fakeTelegram();
    const view = await telegram.bot.connect();
    expect(view).toMatchObject({ state: 'pairing', botName: '@cos_test_bot', code: 'ABCDEFGH' });
    // Messages from before the code was shown are skipped: the first poll starts after them.
    expect(telegram.calls.find(call => call.method === 'getUpdates' && call.params.timeout !== 0)?.params.offset).toBe(100);
    telegram.queue(telegram.message(STRANGER, '/start WRONGCOD'), telegram.message(ME, '/start abcdefgh'));
    await telegram.settled();
    expect(telegram.link).toMatchObject({ userId: ME, chatId: ME, userName: '@me', botName: '@cos_test_bot' });
    expect(telegram.bot.view()).toMatchObject({ state: 'linked', userName: '@me' });
    expect(telegram.sent()).toEqual([
      { chat_id: STRANGER, text: expect.stringContaining('This code is not valid any more') },
      expect.objectContaining({ chat_id: ME, text: 'Connected to Chat On Steroids. Its notifications arrive here.' })
    ]);
    expect(telegram.logs).toContain('telegram: linked to the Telegram account that sent the code');
    // The token never reaches a log line.
    expect(telegram.logs.join('\n')).not.toContain(TOKEN);
  });

  // Live test 2026-11-07: a plain /start (Telegram's Start button, or typed) got "This code is not valid
  // any more" although no code was sent. It says how to link instead; a wrong code still gets the old answer.
  it('answers a /start without a code with how to link, not with an invalid code', async () => {
    const telegram = current = fakeTelegram();
    await telegram.bot.connect();
    telegram.queue(telegram.message(ME, '/start'));
    await telegram.settled();
    expect(telegram.link).toBeNull();
    expect(telegram.sent()).toEqual([
      { chat_id: ME, text: 'Send /start with the code shown in Chat On Steroids: Settings → Phone notifications → Telegram.' }
    ]);
    telegram.queue(telegram.message(ME, '/start abcdefgh'));
    await telegram.settled();
    expect(telegram.link).toMatchObject({ userId: ME });
  });

  it('refuses a token Telegram does not accept, with a sentence for the window', async () => {
    const telegram = current = fakeTelegram();
    telegram.replies.getMe = () => ({ ok: false, error_code: 401, description: 'Unauthorized' });
    await expect(telegram.bot.connect()).rejects.toThrow('Telegram does not accept this bot token. Copy it again from @BotFather.');
    expect(telegram.bot.view().state).toBe('off');
  });

  it('gives up the code after ten minutes and stops listening', async () => {
    let now = 1_800_000_000_000;
    const telegram = current = fakeTelegram({ now: () => now });
    await telegram.bot.connect();
    now += 11 * 60_000;
    telegram.queue(telegram.message(ME, '/start ABCDEFGH'));
    await vi.waitFor(() => expect(telegram.bot.view().state).toBe('off'), { timeout: 10_000 });
    expect(telegram.link).toBeNull();
    expect(telegram.logs).toContain('telegram: the linking code ran out; the bot is not linked');
  });

  it('forgets the link when disconnected', async () => {
    const telegram = current = fakeTelegram({ link: linked() });
    telegram.bot.start();
    await telegram.settled();
    await telegram.bot.disconnect();
    expect(telegram.link).toBeNull();
    expect(telegram.bot.view()).toEqual({ state: 'off', botName: null, userName: null });
  });
});

describe('a linked bot', () => {
  it('answers /status and /help to its account only, and nothing sent while the app could not answer', async () => {
    let now = 1_800_000_000_000;
    const telegram = current = fakeTelegram({ link: linked(), now: () => now });
    telegram.bot.start();
    const old = telegram.message(ME, '/status');
    old.message.date -= 3 * 60;
    telegram.queue(old, telegram.message(STRANGER, '/status'), telegram.message(STRANGER, '/help'), telegram.message(ME, '/status'),
      telegram.message(ME, '/help@cos_test_bot'), telegram.message(ME, 'hello'));
    await telegram.settled();
    expect(telegram.sent()).toEqual([
      { chat_id: ME, text: 'status counts\n\nNo chats available.' },
      expect.objectContaining({ chat_id: ME, text: 'Use /chats to choose a chat. Tap its buttons or reply to its chat card to send an instruction.' }),
      expect.objectContaining({ chat_id: ME, text: 'Use /chats to choose a chat. Tap its buttons or reply to its chat card to send an instruction.' })
    ]);
    // A stranger is ignored and said once a minute, not per message.
    expect(telegram.logs.filter(line => line.includes('not the linked one'))).toHaveLength(1);
    expect(telegram.logs).toContain('telegram: did not answer a message sent while the app could not answer');
    // A group chat is not the person's private chat with the bot.
    telegram.queue({ update_id: 500, message: { message_id: 1, date: Math.floor(now / 1000), text: '/status', chat: { id: -1, type: 'group' }, from: { id: ME } } });
    await telegram.settled();
    expect(telegram.sent()).toHaveLength(3);
  });

  it('puts Deny under an approval, answers it once, and marks the message', async () => {
    const telegram = current = fakeTelegram({ link: linked() });
    telegram.bot.start();
    expect(await telegram.bot.send('A chat is waiting for you.', { sessionId: 's1', cardId: 'card-1' })).toBe(true);
    const [sent] = telegram.sent();
    expect(sent).toMatchObject({ chat_id: ME, reply_markup: { inline_keyboard: [[{ text: 'Deny', callback_data: expect.stringMatching(/^deny:/) }]] } });
    // Never an Allow button: that waits for its own security review (#1934).
    expect(JSON.stringify(sent)).not.toMatch(/allow/i);
    const denyId = sent!.reply_markup.inline_keyboard[0][0].callback_data;
    telegram.queue(telegram.button(STRANGER, denyId), telegram.button(ME, denyId), telegram.button(ME, denyId));
    await telegram.settled();
    expect(telegram.deny).toHaveBeenCalledOnce();
    expect(telegram.deny).toHaveBeenCalledWith('s1', 'card-1');
    expect(telegram.sent('answerCallbackQuery').map(call => call.text)).toEqual([expect.stringMatching(/^Denied from Telegram at /), 'Already answered.']);
    expect(telegram.sent('editMessageText')[0]).toMatchObject({ chat_id: ME, message_id: 55, reply_markup: { inline_keyboard: [] },
      text: expect.stringMatching(/^A chat is waiting for you\.\n\nDenied from Telegram at /) });
    expect(telegram.logs).toContain('telegram: ignored a button pressed by a Telegram account that is not the linked one');
  });

  it('says when the card was answered at the computer first', async () => {
    const telegram = current = fakeTelegram({ link: linked() });
    telegram.deny.mockResolvedValueOnce('already');
    telegram.bot.start();
    await telegram.bot.send('A chat is waiting for you.', { sessionId: 's1', cardId: 'card-1' });
    telegram.queue(telegram.button(ME, telegram.sent().at(-1)?.reply_markup.inline_keyboard[0][0].callback_data));
    await telegram.settled();
    expect(telegram.sent('answerCallbackQuery').map(call => call.text)).toEqual(['Already answered.']);
  });

  it('sends nothing, and offers no button, without a link', async () => {
    const telegram = current = fakeTelegram();
    expect(await telegram.bot.send('A chat is waiting for you.', { sessionId: 's1', cardId: 'card-1' })).toBe(false);
    expect(telegram.sent()).toEqual([]);
  });
});

describe('when Telegram is in the way', () => {
  it('says another app reads the bot, and comes back when it stops', async () => {
    const telegram = current = fakeTelegram({ link: linked() });
    telegram.queueReply({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' });
    telegram.queueReply({ ok: false, error_code: 409 });
    // The other app stopped: the next long poll ends normally, with nothing new.
    telegram.queue();
    telegram.bot.start();
    await vi.waitFor(() => expect(telegram.polls).toBeGreaterThanOrEqual(3), { timeout: 10_000 });
    await telegram.settled();
    expect(telegram.bot.view().state).toBe('linked');
    expect(telegram.logs.filter(line => line.includes('another app is reading this bot'))).toHaveLength(1);
    expect(telegram.changes).toHaveBeenCalledTimes(2);
  });

  it('stops on a token Telegram refuses, and says so', async () => {
    const telegram = current = fakeTelegram({ link: linked() });
    telegram.queueReply({ ok: false, error_code: 401 });
    telegram.bot.start();
    await vi.waitFor(() => expect(telegram.bot.view().state).toBe('token-refused'), { timeout: 10_000 });
    expect(telegram.polls).toBe(1);
  });

  it('keeps trying when Telegram cannot be reached, saying it once', async () => {
    const telegram = current = fakeTelegram({ link: linked() });
    telegram.queueReply(new Error('getaddrinfo ENOTFOUND api.telegram.org'));
    telegram.queueReply(new Error('getaddrinfo ENOTFOUND api.telegram.org'));
    telegram.queue();
    telegram.bot.start();
    await telegram.settled();
    expect(telegram.logs.filter(line => line.startsWith('telegram: could not reach Telegram'))).toHaveLength(1);
    expect(telegram.logs).toContain('telegram: reached Telegram again');
  });
});

describe('/status', () => {
  const text = (source: string, values: readonly (string | number)[] = []) => values.reduce<string>((out, value, index) => out.replace(`{${index}}`, String(value)), source);
  const chat = (title: string, over: Partial<{ approval: boolean; working: boolean; automation: 'Goal' | 'Loop' | null }> = {}) =>
    ({ title, approval: false, working: false, automation: null, ...over });

  it('counts without names, and names the chats that wait first with them', () => {
    const chats = [chat('Idle'), chat('Build', { working: true, automation: 'Goal' }), chat('Deploy', { approval: true, working: true })];
    expect(telegramStatus(chats, false, text)).toBe('Waiting for your approval: 1\nWorking: 1');
    expect(telegramStatus(chats, true, text)).toBe('Waiting for your approval: 1\nWorking: 1\n\n• Deploy — waits for your approval\n• Build — working · Goal');
    expect(telegramStatus([chat('Idle')], true, text)).toBe('Nothing is running and nothing waits for you.');
  });

  it('keeps a long list short', () => {
    const chats = Array.from({ length: 11 }, (_, index) => chat(`Chat ${index}`, { working: true }));
    const answer = telegramStatus(chats, true, text);
    expect(answer.split('\n').filter(line => line.startsWith('•'))).toHaveLength(8);
    expect(answer.endsWith('3 more')).toBe(true);
  });
});

// Phase 2 (2026-10-31): act on a chat from the phone. /stop and /pause only ever make less happen;
// a reply that becomes a message for the chat waits for its own switch, off by default.
describe('acting on chats', () => {
  const answered = (telegram: ReturnType<typeof fakeTelegram>) => telegram.sent().at(-1)?.text;
  const notified = async (telegram: ReturnType<typeof fakeTelegram>, sessionId: string) => {
    expect(await telegram.bot.send('A chat finished.', { sessionId })).toBe(true);
    return telegram.lastMessageId;
  };

  it('lets the phone choose an exact chat from status and reply to its card, even without notifications', async () => {
    const telegram = current = fakeTelegram({ link: linked() });
    telegram.chats.mockResolvedValue([
      { sessionId: 'a', title: 'Private A', working: true, approval: false, automation: null },
      { sessionId: 'b', title: 'Private B', working: false, approval: false, automation: null },
      { sessionId: 'w', title: 'Worker', working: true, approval: false, automation: null, own: false }
    ]);
    telegram.bot.start();
    telegram.queue(telegram.message(ME, '/status'));
    await telegram.settled();
    const menu = telegram.sent().at(-1)!;
    expect(menu.text).not.toContain('Private');
    const rows = menu.reply_markup.inline_keyboard;
    expect(rows.slice(0, -1)).toHaveLength(2);
    telegram.queue(telegram.button(STRANGER, rows[1][0].callback_data), telegram.button(ME, rows[1][0].callback_data));
    await telegram.settled();
    const card = telegram.lastMessageId;
    telegram.queue(telegram.message(ME, 'test', { reply_to_message: { message_id: card } }));
    await telegram.settled();
    expect(telegram.steer).toHaveBeenCalledExactlyOnceWith('b', 'test');
    expect(telegram.act).not.toHaveBeenCalled();
  });

  it('paginates chats and binds the write prompt and actions to the selected session', async () => {
    const telegram = current = fakeTelegram({ link: linked() });
    const chats = Array.from({ length: 10 }, (_, n) => ({
      sessionId: `session-${n}`, title: `Title ${n}`, working: false, approval: false,
      automation: null, paused: n === 9
    }));
    telegram.chats.mockResolvedValue(chats);
    telegram.details.mockReturnValue(true);
    telegram.bot.start();
    telegram.queue(telegram.message(ME, '/chats'));
    await telegram.settled();
    const menu = telegram.sent().at(-1)!;
    expect(menu.text).toContain('(1/2)');
    const rows = menu.reply_markup.inline_keyboard;
    expect(rows[0][0].text).toContain('Title 9');
    expect(rows[0][0].text).toContain('Paused');
    telegram.queue(telegram.button(ME, rows.at(-1).find((b: any) => b.text === 'Next').callback_data));
    await telegram.settled();
    const second = telegram.sent().at(-1)!;
    expect(second.text).toContain('(2/2)');
    expect(second.reply_markup.inline_keyboard).toHaveLength(3);
    telegram.queue(telegram.button(ME, rows[0][0].callback_data));
    await telegram.settled();
    const card = telegram.sent().at(-1)!;
    const buttons = card.reply_markup.inline_keyboard.flat();
    const resume = buttons.find((b: any) => b.text === 'Resume').callback_data;
    const write = buttons.find((b: any) => b.text === 'Send message').callback_data;
    telegram.queue(telegram.button(ME, resume), telegram.button(ME, resume), telegram.button(ME, write));
    await telegram.settled();
    expect(telegram.act).toHaveBeenCalledExactlyOnceWith('resume', 'session-9');
    expect(telegram.sent().at(-1)?.reply_markup).toEqual({ force_reply: true });
    telegram.queue(telegram.message(ME, 'continue', { reply_to_message: { message_id: telegram.lastMessageId } }));
    await telegram.settled();
    expect(telegram.steer).toHaveBeenCalledExactlyOnceWith('session-9', 'continue');
  });

  it('reads the last answer only while details are enabled and the chosen chat remains available', async () => {
    const telegram = current = fakeTelegram({ link: linked() });
    const chat = { sessionId: 'mine', title: 'Private title', working: false, approval: false, automation: null };
    telegram.chats.mockResolvedValue([chat]);
    telegram.details.mockReturnValue(true);
    telegram.bot.start();
    telegram.queue(telegram.message(ME, '/chats'));
    await telegram.settled();
    const open = telegram.sent().at(-1)?.reply_markup.inline_keyboard[0][0].callback_data;
    telegram.queue(telegram.button(ME, open));
    await telegram.settled();
    const answer = telegram.sent().at(-1)?.reply_markup.inline_keyboard[0].find((b: any) => b.text === 'Last answer').callback_data;
    telegram.queue(telegram.button(ME, answer));
    await telegram.settled();
    expect(telegram.lastAnswer).toHaveBeenCalledExactlyOnceWith('mine');
    expect(telegram.sent().at(-1)?.text).toContain('Latest recorded reply');
    telegram.details.mockReturnValue(false);
    telegram.queue(telegram.button(ME, answer));
    await telegram.settled();
    expect(telegram.lastAnswer).toHaveBeenCalledTimes(1);
    expect(telegram.sent().at(-1)?.text).not.toContain('Latest recorded reply');
    telegram.details.mockReturnValue(true);
    telegram.chats.mockResolvedValue([{ ...chat, own: false }]);
    telegram.queue(telegram.button(ME, answer));
    await telegram.settled();
    expect(telegram.lastAnswer).toHaveBeenCalledTimes(1);
  });

  it('stops the chat whose notification the reply answers', async () => {
    const telegram = current = fakeTelegram({ link: linked() });
    telegram.bot.start();
    const notice = await notified(telegram, 'chat-a');
    await notified(telegram, 'chat-b');
    telegram.queue(telegram.message(ME, '/stop', { reply_to_message: { message_id: notice } }));
    await telegram.settled();
    expect(telegram.act).toHaveBeenCalledWith('stop', 'chat-a');
    expect(telegram.targets).not.toHaveBeenCalled();
    expect(answered(telegram)).toBe('Stop requested');
    expect(telegram.logs).toContain('telegram: /stop for chat chat-a: done');
  });

  it.each([
    ['/stop', 'stop', 'Nothing is running.'],
    ['/pause', 'pause', 'No chat has Goal or Loop on.'],
    ['/resume', 'resume', 'No chat was paused from here.']
  ] as const)('acts on the only chat %s can mean, says when there is none, and asks when there are several', async (command, action, none) => {
    const telegram = current = fakeTelegram({ link: linked() });
    telegram.bot.start();
    telegram.queue(telegram.message(ME, command));
    await telegram.settled();
    expect(telegram.act).not.toHaveBeenCalled();
    expect(answered(telegram)).toBe(none);
    telegram.targets.mockResolvedValue([{ sessionId: 'only' }]);
    telegram.queue(telegram.message(ME, command));
    await telegram.settled();
    expect(telegram.act).toHaveBeenCalledWith(action, 'only');
    telegram.act.mockClear();
    telegram.targets.mockResolvedValue([{ sessionId: 'one' }, { sessionId: 'two' }]);
    telegram.queue(telegram.message(ME, command));
    await telegram.settled();
    expect(telegram.act).not.toHaveBeenCalled();
    expect(answered(telegram)).toContain('No chats available.');
  });

  it.each([['done', 'Paused. /resume starts it again.'], ['nothing', 'Goal and Loop are not on there.'], ['failed', 'Could not do that. Open the chat in Chat On Steroids.']] as const)(
    'says what /pause did: %s', async (result, said) => {
      const telegram = current = fakeTelegram({ link: linked() });
      telegram.bot.start();
      telegram.act.mockResolvedValue(result);
      const notice = await notified(telegram, 'chat-a');
      telegram.queue(telegram.message(ME, '/pause', { reply_to_message: { message_id: notice } }));
      await telegram.settled();
      expect(answered(telegram)).toBe(said);
    });

  it.each([['sent', 'On its way to the chat.'], ['queued', 'Queued: it goes to the chat after its current answer.'],
    ['off', 'Sending messages to chats from Telegram is off. Turn it on in Chat On Steroids: Settings → Phone notifications → Telegram.'],
    ['refused', 'That chat cannot take messages from here.'], ['failed', 'Could not do that. Open the chat in Chat On Steroids.']] as const)(
    'sends a reply to a notification to that chat, and says how it went: %s', async (result, said) => {
      const telegram = current = fakeTelegram({ link: linked() });
      telegram.bot.start();
      telegram.steer.mockResolvedValue(result);
      const notice = await notified(telegram, 'chat-a');
      telegram.queue(telegram.message(ME, '  please also update the README  ', { reply_to_message: { message_id: notice } }));
      await telegram.settled();
      expect(telegram.steer).toHaveBeenCalledWith('chat-a', 'please also update the README');
      expect(answered(telegram)).toBe(said);
      // The words themselves never reach the log.
      expect(telegram.logs.join('\n')).not.toContain('README');
    });

  it('sends nothing for a reply to a message it does not know, or from another account', async () => {
    const telegram = current = fakeTelegram({ link: linked() });
    telegram.bot.start();
    telegram.queue(telegram.message(ME, 'do this', { reply_to_message: { message_id: 1 } }));
    await telegram.settled();
    expect(answered(telegram)).toBe('This message has no chat attached or has expired. Use /chats, then choose a chat and reply to its card.');
    const notice = await notified(telegram, 'chat-a');
    telegram.queue(telegram.message(STRANGER, 'do this', { reply_to_message: { message_id: notice } }),
      telegram.message(STRANGER, '/stop', { reply_to_message: { message_id: notice } }));
    await telegram.settled();
    expect(telegram.steer).not.toHaveBeenCalled();
    expect(telegram.act).not.toHaveBeenCalled();
  });

  it('does not act on a command or reply that waited while the app could not answer', async () => {
    let clock = Date.now();
    const telegram = current = fakeTelegram({ link: linked(), now: () => clock });
    telegram.bot.start();
    const notice = await notified(telegram, 'chat-a');
    const late = telegram.message(ME, '/stop', { reply_to_message: { message_id: notice } });
    const lateText = telegram.message(ME, 'go on', { reply_to_message: { message_id: notice } });
    clock += 3 * 60_000;
    telegram.queue(late, lateText);
    await telegram.settled();
    expect(telegram.act).not.toHaveBeenCalled();
    expect(telegram.steer).not.toHaveBeenCalled();
  });

  it('remembers which chat an approval notification is about, for a reply too', async () => {
    const telegram = current = fakeTelegram({ link: linked() });
    telegram.bot.start();
    expect(await telegram.bot.send('A chat is waiting for you.', { sessionId: 'chat-a', cardId: 'card-1' })).toBe(true);
    const notice = telegram.lastMessageId;
    expect(telegram.sent().at(-1)?.reply_markup?.inline_keyboard?.[0]?.[0]?.text).toBe('Deny');
    telegram.queue(telegram.message(ME, '/stop', { reply_to_message: { message_id: notice } }));
    await telegram.settled();
    expect(telegram.act).toHaveBeenCalledWith('stop', 'chat-a');
  });

  it('explains how to choose a chat in its help', async () => {
    const telegram = current = fakeTelegram({ link: linked() });
    telegram.bot.start();
    telegram.queue(telegram.message(ME, '/help'), telegram.message(ME, 'hello'));
    await telegram.settled();
    expect(telegram.sent().at(-2)?.text).toBe('Use /chats to choose a chat. Tap its buttons or reply to its chat card to send an instruction.');
    expect(answered(telegram)).toBe('Use /chats to choose a chat. Tap its buttons or reply to its chat card to send an instruction.');
  });
});

// Live test 2026-11-07: /status said "Working: 6" while the app showed none working. It counted every
// stored open turn, also a sub-agent's from five days earlier. It now counts as the sidebar does.
it('counts a chat as working only while it really works, as the sidebar does', () => {
  const now = Date.parse('2026-11-07T12:00:00Z');
  const base = { id: 's', title: 'Old worker', conversationId: 'c', origin: null, updatedAt: now - 5 * 86_400_000,
    lastToolCallAt: now - 5 * 86_400_000, lastTurnEndAt: null, activeTurnId: 'stale-turn' } as unknown as Parameters<typeof statusChatsFrom>[0][number];
  const none = { goal: () => null, card: () => null, activityExpiresAt: () => null };
  expect(statusChatsFrom([base], none, now)).toEqual([expect.objectContaining({ title: 'Old worker', working: false })]);
  // The same chat while the app counts it as active.
  const live = { ...none, activityExpiresAt: () => now + 60_000 };
  expect(statusChatsFrom([{ ...base, lastToolCallAt: now - 1_000 }], live, now)).toEqual([expect.objectContaining({ working: true })]);
});

it('shows a settled prime waiting for its own workers, but not a stopped or dismissed chat', () => {
  const now = Date.now();
  const base = { id: 'prime', title: 'Prime', conversationId: 'prime-chat', origin: null, activeTurnId: null,
    lastTurnOutcome: 'completed', lastTurnEndAt: now - 1000 } as unknown as Parameters<typeof statusChatsFrom>[0][number];
  const lookups = { goal: () => null, card: () => null, activityExpiresAt: () => null, waitingForWorkers: () => true };
  const rows = statusChatsFrom([base, { ...base, id: 'stopped', lastTurnOutcome: 'stopped' },
    { ...base, id: 'dismissed', browserRecoveryDismissedAt: now }], lookups, now);
  expect(rows[0]).toMatchObject({ working: true, waitingForWorkers: true });
  expect(rows[0]?.completedEnd).toBeUndefined();
  expect(rows[1]?.waitingForWorkers).toBeUndefined();
  expect(rows[2]?.waitingForWorkers).toBeUndefined();
  expect(telegramStatus([rows[0]!], true, source => source)).toContain('Waiting for workers');
});

// Live test 2026-11-07: /pause asked "Several chats could be meant" with one Loop chat running and
// seven idle old Goal/Loop chats. A bare command means the running chats first.
it('lets a bare /pause mean the running Goal or Loop chat, and idle ones only when none runs', async () => {
  const { telegramTargets } = await import('../src/main/telegram-app.js');
  const chat = (sessionId: string, working: boolean, automation: 'Goal' | 'Loop' | null) => ({ sessionId, title: sessionId, working, approval: false, automation });
  const chats = [chat('running-loop', true, 'Loop'), chat('idle-goal', false, 'Goal'), chat('idle-loop', false, 'Loop'), chat('plain', true, null)];
  expect(telegramTargets('pause', chats, new Set())).toEqual([{ sessionId: 'running-loop' }]);
  expect(telegramTargets('pause', chats.filter(row => row.sessionId !== 'running-loop'), new Set())).toEqual([{ sessionId: 'idle-goal' }, { sessionId: 'idle-loop' }]);
  expect(telegramTargets('stop', chats, new Set())).toEqual([{ sessionId: 'running-loop' }, { sessionId: 'plain' }]);
  expect(telegramTargets('resume', [chat('was-paused', false, null), chat('other', false, null)], new Set(['was-paused']))).toEqual([{ sessionId: 'was-paused' }]);
});

// CodeRabbit on #1990: the phone acts only on the person's own chats, and a held turn counts as running.
it('keeps workers and helpers out of every bare Telegram command, and counts a held turn as running for /stop', async () => {
  const { telegramTargets } = await import('../src/main/telegram-app.js');
  const chat = (sessionId: string, patch: Record<string, unknown> = {}) => ({ sessionId, title: sessionId, working: false, approval: false, automation: null, own: true, held: false, ...patch });
  const chats = [chat('mine', { working: true }), chat('worker', { working: true, own: false }), chat('held', { held: true }), chat('idle'), chat('waiting-prime', { working: true, waitingForWorkers: true })];
  expect(telegramTargets('stop', chats as never, new Set())).toEqual([{ sessionId: 'mine' }, { sessionId: 'held' }]);
  const looped = [chat('loop', { automation: 'Loop', working: true }), chat('worker-loop', { automation: 'Loop', working: true, own: false })];
  expect(telegramTargets('pause', looped as never, new Set())).toEqual([{ sessionId: 'loop' }]);
  expect(telegramTargets('resume', [chat('w', { own: false }), chat('p')] as never, new Set(['w', 'p']))).toEqual([{ sessionId: 'p' }]);
});

it('says the chats of /status without a worker or helper, as the sidebar lists the person\'s chats', async () => {
  const { statusChatsFrom } = await import('../src/main/telegram-status.js');
  const now = Date.parse('2026-11-07T12:00:00Z');
  const base = { title: 'x', conversationId: 'c', updatedAt: now, lastToolCallAt: now - 1000, lastTurnEndAt: null, activeTurnId: 't' };
  const none = { goal: () => null, card: () => null, activityExpiresAt: () => now + 60_000, held: () => false };
  const rows = statusChatsFrom([{ ...base, id: 'a', origin: null }, { ...base, id: 'w', origin: { kind: 'worker' } }, { ...base, id: 'h', origin: { kind: 'helper' } }] as never, none, now);
  expect(rows.map(row => [row.sessionId, row.own])).toEqual([['a', true], ['w', false]]);
});

// CodeRabbit on #1990: a new bot token must not keep the notices of the old bot. Telegram numbers messages per
// chat, so a reply in the new chat could otherwise name a session of the old one.
it('forgets the notices of the old bot when a new token is accepted', async () => {
  const telegram = current = fakeTelegram({ link: linked() });
  telegram.bot.start();
  expect(await telegram.bot.send('A chat finished.', { sessionId: 'old-chat' })).toBe(true);
  const oldNotice = telegram.lastMessageId;
  await telegram.bot.connect();
  telegram.queue(telegram.message(ME, '/start abcdefgh'));
  await telegram.settled();
  telegram.queue(telegram.message(ME, '/stop', { reply_to_message: { message_id: oldNotice } }));
  await telegram.settled();
  expect(telegram.act).not.toHaveBeenCalled();
  expect(telegram.sent().at(-1)?.text).toBe('This message has no chat attached or has expired. Use /chats, then choose a chat and reply to its card.');
});


describe('native private chat topics', () => {
  const chat = (sessionId: string, extra: Record<string, unknown> = {}) => ({ sessionId, title: 'Private ' + sessionId, working: true, approval: false, automation: null, ...extra });
  it('enables the sidebar explicitly, routes native messages, commands and notifications to the exact chat', async () => {
    const topicState = { value: null as unknown };
    const t = current = fakeTelegram({ link: linked(), topicState });
    t.chats.mockResolvedValue([chat('a'), chat('b'), chat('worker', { own: false }), chat('idle', { working: false })]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    expect(t.sent('setMySettings')).toEqual([{ has_topics_enabled: true, has_topic_sidebar: true, callback_query_mode: 'default' }]);
    expect(t.sent('createForumTopic')).toEqual([{ chat_id: ME, name: '🟢 Chat 1' }, { chat_id: ME, name: '🟢 Chat 2' }]);
    t.queue(t.message(ME, 'Do the tests', { message_thread_id: 2001 }), t.message(ME, '/stop', { message_thread_id: 2002 }),
      t.message(ME, '/stop', { message_thread_id: 9999 }), t.message(STRANGER, 'bad', { message_thread_id: 2001 }));
    await t.settled();
    expect(t.steer).toHaveBeenCalledExactlyOnceWith('a', 'Do the tests');
    expect(t.act).toHaveBeenCalledExactlyOnceWith('stop', 'b');
    expect(t.targets).not.toHaveBeenCalled();
    expect(t.sent().slice(-3)).toEqual([
      expect.objectContaining({ message_thread_id: 2001, text: 'On its way to the chat.' }),
      expect.objectContaining({ message_thread_id: 2002, text: 'Stop requested' }),
      expect.objectContaining({ message_thread_id: 9999, text: expect.stringContaining('not linked') })
    ]);
    await t.bot.send('Finished', { sessionId: 'b' });
    expect(t.sent().at(-1)).toMatchObject({ message_thread_id: 2002, text: 'Finished' });
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    expect(t.sent('createForumTopic')).toHaveLength(2);
    t.details.mockReturnValue(true);
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    expect(t.sent('editForumTopic')).toEqual([
      { chat_id: ME, message_thread_id: 2001, name: '🟢 Private a' },
      { chat_id: ME, message_thread_id: 2002, name: '🟢 Private b' }
    ]);
    t.queue(t.message(ME, '/answer', { message_thread_id: 2001 }));
    await t.settled();
    expect(t.lastAnswer).toHaveBeenCalledExactlyOnceWith('a');
    expect(t.sent().at(-1)).toMatchObject({ message_thread_id: 2001, text: expect.stringContaining('Latest recorded reply') });
    t.details.mockReturnValue(false);
    t.queue(t.message(ME, '/topics'), t.message(ME, '/answer', { message_thread_id: 2001 }));
    await t.settled();
    expect(t.sent('editForumTopic').slice(-2).map(x => x.name)).toEqual(['🟢 Chat 1', '🟢 Chat 2']);
    expect(t.lastAnswer).toHaveBeenCalledTimes(1);
  });

  it('restores bindings after restart, rejects stale topics after relink, and stops routing when disabled', async () => {
    const topicState = { value: null as unknown };
    let t = current = fakeTelegram({ link: linked(), topicState });
    t.chats.mockResolvedValue([chat('a')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    t.bot.stop();
    t = current = fakeTelegram({ link: linked(), topicState });
    t.chats.mockResolvedValue([chat('a')]);
    t.bot.start();
    t.queue(t.message(ME, 'continue', { message_thread_id: 2001 }));
    await t.settled();
    expect(t.steer).toHaveBeenCalledExactlyOnceWith('a', 'continue');
    expect(t.sent('createForumTopic')).toHaveLength(0);
    t.queue(t.message(ME, '/topics off'), t.message(ME, '/stop', { message_thread_id: 2001 }));
    await t.settled();
    expect(t.act).not.toHaveBeenCalled();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    expect(t.sent('createForumTopic')).toHaveLength(0);
    t.bot.stop();
    t = current = fakeTelegram({ link: { ...linked(), linkedAt: 2 }, topicState });
    t.chats.mockResolvedValue([chat('a')]);
    t.bot.start();
    t.queue(t.message(ME, 'not my old topic', { message_thread_id: 2001 }));
    await t.settled();
    expect(t.steer).not.toHaveBeenCalled();
  });

  it('never retries an ambiguous create on restart and serializes simultaneous sends', async () => {
    const topicState = { value: null as unknown };
    let t = current = fakeTelegram({ link: linked(), topicState });
    t.chats.mockResolvedValue([chat('a'), chat('b', { working: false })]);
    t.replies.createForumTopic = () => ({ ok: false, error_code: 500 });
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    expect(t.sent('createForumTopic')).toHaveLength(1);
    t.bot.stop();
    t = current = fakeTelegram({ link: linked(), topicState });
    t.chats.mockResolvedValue([chat('a'), chat('b', { working: false })]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    expect(t.sent('createForumTopic')).toHaveLength(0);
    await Promise.all([t.bot.send('one', { sessionId: 'b' }), t.bot.send('two', { sessionId: 'b' })]);
    expect(t.sent('createForumTopic')).toHaveLength(1);
    expect(t.sent().slice(-2).map(x => x.message_thread_id)).toEqual([2001, 2001]);
  });

  it('mirrors only completed new answers, splits long text safely, and never repeats after restart', async () => {
    let now = Date.now();
    const topicState = { value: null as unknown };
    let t = current = fakeTelegram({ link: linked(), topicState, now: () => now });
    t.chats.mockResolvedValue([chat('a'), chat('b')]);
    t.details.mockReturnValue(true);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    const end = ++now;
    const answer = 'x'.repeat(3899) + '😀' + 'y'.repeat(4000);
    t.chats.mockResolvedValue([chat('a', { working: false, completedEnd: end }), chat('b')]);
    // The final can be recorded after the completed boundary.
    await t.bot.mirrorCompleted(['a']);
    expect(t.completedAnswer).toHaveBeenCalledWith('a', end);
    t.completedAnswer.mockResolvedValue({ id: 'answer-a', text: answer });
    await Promise.all([t.bot.mirrorCompleted(['a']), t.bot.mirrorCompleted(['a'])]);
    const sent = t.sent().filter(m => m.disable_notification);
    expect(sent.map(m => m.text).join('')).toBe(answer);
    expect(sent.every(m => m.message_thread_id === 2001 && m.text.length <= 3900)).toBe(true);
    expect(sent[0]!.text.endsWith('x')).toBe(true);
    t.bot.stop();
    t = current = fakeTelegram({ link: linked(), topicState, now: () => now });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a', { working: false, completedEnd: end })]);
    t.completedAnswer.mockResolvedValue({ id: 'answer-a', text: answer });
    t.bot.start();
    await t.bot.mirrorCompleted(['a']);
    expect(t.completedAnswer).not.toHaveBeenCalled();
    expect(t.sent()).toHaveLength(0);
    // Turning details off advances the checkpoint without ever reading the answer.
    t.details.mockReturnValue(false);
    t.chats.mockResolvedValue([chat('a', { working: false, completedEnd: ++now })]);
    await t.bot.mirrorCompleted(['a']);
    t.details.mockReturnValue(true);
    await t.bot.mirrorCompleted(['a']);
    expect(t.completedAnswer).not.toHaveBeenCalled();
    expect(t.sent()).toHaveLength(0);
  });

  it('does not retry a possibly delivered answer after a transport failure', async () => {
    let now = Date.now();
    const topicState = { value: null as unknown };
    const t = current = fakeTelegram({ link: linked(), topicState, now: () => now });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    t.chats.mockResolvedValue([chat('a', { working: false, completedEnd: ++now })]);
    t.completedAnswer.mockResolvedValue({ id: 'answer-a', text: 'completed text' });
    t.replies.sendMessage = () => ({ ok: false, error_code: 500 });
    await t.bot.mirrorCompleted(['a']);
    await t.bot.mirrorCompleted(['a']);
    expect(t.sent().filter(m => m.disable_notification)).toHaveLength(1);
    expect(t.logs).toContain('telegram: answer mirror incomplete; use /answer to retrieve it again');
  });

  it('rejects callbacks copied to another topic, expired approval buttons and worker reassignment', async () => {
    const topicState = { value: null as unknown };
    const t = current = fakeTelegram({ link: linked(), topicState });
    t.chats.mockResolvedValue([chat('a'), chat('b')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'), t.message(ME, '/status', { message_thread_id: 2001 }));
    await t.settled();
    const stop = t.sent().at(-1)?.reply_markup.inline_keyboard[0][0].callback_data;
    t.queue(t.button(ME, stop, { message_thread_id: 2002 }), t.button(ME, stop, { message_thread_id: 2001 }));
    await t.settled();
    expect(t.act).toHaveBeenCalledExactlyOnceWith('stop', 'a');
    await t.bot.send('Needs you', { sessionId: 'a', cardId: 'card' });
    const deny = t.sent().at(-1)?.reply_markup.inline_keyboard[0][0].callback_data;
    t.queue(t.button(ME, deny, { message_thread_id: 2002 }), t.button(ME, deny, { message_thread_id: 2001 }));
    await t.settled();
    expect(t.deny).toHaveBeenCalledExactlyOnceWith('a', 'card');
    t.chats.mockResolvedValue([chat('a', { own: false })]);
    t.queue(t.message(ME, 'do not send', { message_thread_id: 2001 }));
    await t.settled();
    expect(t.steer).not.toHaveBeenCalled();
  });
});


function fakeMobile() {
  const project = { id: '5129fb5a-8e97-4f4b-973d-0c1a25b01000', name: 'Sicilia' };
  const models: ReturnType<MobileBackend['models']> = [{ id: 'observed-model', label: 'Observed model', efforts: ['medium', 'high'] }];
  const backend = {
    allowed: vi.fn(() => true),
    setAutomation: vi.fn(async (_id: string, _mode: 'off' | 'goal' | 'loop', current: () => boolean) => current()),
    history: vi.fn(async (_id: string) => 'Retained transcript'),
    workers: vi.fn(async (_id: string) => [{ id: 'worker-1', label: 'Worker', state: 'active', runId: 'run', allocationId: 'allocation', conversationId: 'worker-chat', turnId: 'worker-turn' }]),
    stopWorker: vi.fn(async (_id: string, _worker: unknown, current: () => boolean) => current()),
    messageWorker: vi.fn(async (_id: string, _worker: unknown, _text: string, current: () => boolean) => current()),
    projects: vi.fn(async () => [project]),
    models: vi.fn(() => models),
    send: vi.fn(async (_input: MobileSend, current: () => boolean, download: Parameters<MobileBackend['send']>[2]): Promise<MobileResult> => {
      if (_input.file) await download(_input.file);
      return current() ? 'sent' : 'off';
    }),
    plan: vi.fn(async () => [{ step: 'Run tests', status: 'completed' as const }, { step: 'Build', status: 'in_progress' as const }]),
    progress: vi.fn(async (_id: string) => ({ queued: 2, activity: 'Testing', model: 'Observed model', turnId: 'turn-exact' })),
    images: vi.fn(async (_id: string) => [{ id: 'recorded-asset', name: 'Image 1.png' }]),
    image: vi.fn(async (_id: string, _asset: string) => ({ name: 'image.png', bytes: new Uint8Array([1, 2, 3]) }))
  } satisfies MobileBackend;
  return { backend, project };
}

describe('mobile native-topic workflow', () => {
  const chat = (sessionId: string, extra: Record<string, unknown> = {}) => ({ sessionId, title: 'Private ' + sessionId, working: true, approval: false, automation: null, ...extra });
  const button = (t: ReturnType<typeof fakeTelegram>, label: string, method = 'editMessageText') => {
    const rows = t.sent(method).at(-1)?.reply_markup?.inline_keyboard ?? [];
    const result = rows.flat().find((b: { text: string }) => b.text === label);
    expect(result, 'button ' + label + ' in ' + JSON.stringify(rows)).toBeDefined();
    return result.callback_data as string;
  };
  const press = async (t: ReturnType<typeof fakeTelegram>, data: string, thread?: number) => {
    t.queue(t.button(ME, data, thread === undefined ? {} : { message_thread_id: thread }));
    await t.settled();
  };

  it('adopts a user-created All topic, admits its first task once and continues only that session after restart', async () => {
    const { backend } = fakeMobile();
    const topicState = { value: null as unknown };
    let t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.chats.mockResolvedValue([chat('existing')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    const first = { message_thread_id: 7000, is_topic_message: true, message_id: 7001 };
    t.queue(t.message(ME, 'First from All', first));
    await t.settled();
    const row = (topicState.value as any).rows.find((r: any) => r.thread === 7000);
    expect(row).toMatchObject({ lastInbound: 7001, lastResult: 'sent', draft: { submitted: true, projectId: null } });
    expect(backend.send).toHaveBeenCalledTimes(1);
    expect(backend.send.mock.calls[0]![0]).toMatchObject({ sessionId: row.sessionId, inputId: row.sessionId, opening: true, text: 'First from All', projectId: null });
    expect(t.sent('createForumTopic')).toHaveLength(1);
    expect(t.sent().filter(m => m.text === '✓ Accepted.')).toEqual([expect.objectContaining({ message_thread_id: 7000 })]);
    expect(row.panelId).toBeGreaterThan(0);
    t.bot.stop();
    t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.chats.mockResolvedValue([chat('existing'), chat(row.sessionId)]);
    t.bot.start();
    t.queue(t.message(ME, 'First from All', first), t.message(ME, 'Continue', { ...first, message_id: 7002 }));
    await t.settled();
    expect(backend.send).toHaveBeenCalledTimes(2);
    expect(backend.send.mock.calls[1]![0]).toMatchObject({ sessionId: row.sessionId, opening: false, text: 'Continue' });
    expect(t.sent('createForumTopic')).toHaveLength(0);
  });

  it('correlates an Android thread-less opener with its own creation event, not an existing topic', async () => {
    const { backend } = fakeMobile();
    const state = { value: null as unknown };
    const t = current = fakeTelegram({ link: linked(), topicState: state, mobile: backend });
    t.chats.mockResolvedValue([chat('existing')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    t.queue(t.message(ME, '', { text: undefined, message_id: 8000, message_thread_id: 8000, forum_topic_created: { name: 'New Chat' } }),
      t.message(ME, 'Android opener', { message_id: 8001 }));
    await t.settled();
    const row = (state.value as any).rows.find((r: any) => r.thread === 8000);
    expect(backend.send).toHaveBeenCalledTimes(1);
    expect(backend.send.mock.calls[0]![0]).toMatchObject({ opening: true, sessionId: row.sessionId, text: 'Android opener' });
    expect(t.sent('createForumTopic')).toHaveLength(1);
    expect(t.sent().filter(m => m.text === '✓ Accepted.')).toEqual([expect.objectContaining({ message_thread_id: 8000 })]);
  });

  it('creates one durable bot topic for a genuinely thread-less task and never replays it after restart', async () => {
    const { backend } = fakeMobile();
    const state = { value: null as unknown };
    let t = current = fakeTelegram({ link: linked(), topicState: state, mobile: backend });
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    t.queue(t.message(ME, 'Root task', { message_id: 9001 }));
    await t.settled();
    const row = (state.value as any).rows[0];
    expect(row).toMatchObject({ thread: 2001, lastInbound: 9001, lastResult: 'sent' });
    expect(backend.send).toHaveBeenCalledTimes(1);
    expect(t.sent('createForumTopic')).toHaveLength(1);
    t.bot.stop();
    t = current = fakeTelegram({ link: linked(), topicState: state, mobile: backend });
    t.chats.mockResolvedValue([chat(row.sessionId)]);
    t.bot.start();
    t.queue(t.message(ME, 'Root task', { message_id: 9001 }));
    await t.settled();
    expect(backend.send).toHaveBeenCalledTimes(1);
    expect(t.sent('createForumTopic')).toHaveLength(0);
  });

  it('opens /new project selection inside the user-created topic without a second topic or a prompt', async () => {
    const { backend, project } = fakeMobile();
    const state = { value: null as unknown };
    const t = current = fakeTelegram({ link: linked(), topicState: state, mobile: backend });
    t.details.mockReturnValue(true);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    t.queue(t.message(ME, '/new', { message_thread_id: 8100, message_id: 8101, is_topic_message: true }));
    await t.settled();
    const menu = t.sent().find(m => m.message_thread_id === 8100 && m.text.includes('Choose a project'))!;
    expect(menu).toBeDefined();
    const choose = menu.reply_markup.inline_keyboard.flat().find((b: any) => b.text === project.name).callback_data;
    await press(t, choose, 8102);
    expect((state.value as any).rows[0].draft.projectId).toBeNull();
    await press(t, choose, 8100);
    expect((state.value as any).rows[0].draft.projectId).toBe(project.id);
    expect(backend.send).not.toHaveBeenCalled();
    t.queue(t.message(ME, 'First task', { message_thread_id: 8100, message_id: 8103 }));
    await t.settled();
    expect(backend.send.mock.calls[0]![0]).toMatchObject({ projectId: project.id, opening: true, text: 'First task' });
    expect(t.sent('createForumTopic')).toHaveLength(0);
  });

  it('does not open a chat for foreign, stale, disabled or malformed All updates, or explicit legacy replies', async () => {
    const { backend } = fakeMobile();
    const state = { value: null as unknown };
    const t = current = fakeTelegram({ link: linked(), topicState: state, mobile: backend });
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    t.queue(t.message(STRANGER, 'foreign', { message_thread_id: 8200, is_topic_message: true }),
      t.message(ME, 'stale', { message_thread_id: 8201, is_topic_message: true, date: Math.floor(Date.now() / 1000) - 180 }),
      t.message(ME, 'malformed', { is_topic_message: true }),
      t.message(ME, 'reply', { reply_to_message: { message_id: 9999 } }));
    await t.settled();
    backend.allowed.mockReturnValue(false);
    t.queue(t.message(ME, 'disabled steering', { message_thread_id: 8202, is_topic_message: true }),
      t.message(ME, 'disabled root'));
    await t.settled();
    expect(backend.send).not.toHaveBeenCalled();
    expect((state.value as any).rows).toHaveLength(0);
    expect(t.sent('createForumTopic')).toHaveLength(0);
  });

  it('acknowledges durable admission once in the exact topic, distinguishing queued inputs and rejecting replays', async () => {
    const { backend } = fakeMobile();
    const t = current = fakeTelegram({ link: linked(), topicState: { value: null }, mobile: backend });
    t.chats.mockResolvedValue([chat('a'), chat('b')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    backend.send.mockResolvedValueOnce('sent').mockResolvedValueOnce('queued').mockResolvedValueOnce('failed');
    const first = t.message(ME, 'First', { message_thread_id: 2001 });
    const second = t.message(ME, 'Second', { message_thread_id: 2002 });
    t.queue(first, second, t.message(ME, 'Uncertain', { message_thread_id: 2001 }));
    await t.settled();
    t.queue({ ...first, update_id: 50000 }, { ...second, update_id: 50001 });
    await t.settled();
    expect(backend.send).toHaveBeenCalledTimes(3);
    expect(t.sent().filter(m => m.text === '✓ Accepted.' || m.text === '✓ Queued.')).toEqual([
      expect.objectContaining({ message_thread_id: 2001, text: '✓ Accepted.', disable_notification: true }),
      expect.objectContaining({ message_thread_id: 2002, text: '✓ Queued.', disable_notification: true })
    ]);
    expect(t.sent().at(-1)).toMatchObject({ message_thread_id: 2001, text: 'Message admission is uncertain. Check CoS before resending.' });
  });

  it('retries a definite short acknowledgement flood refusal once, but not an ambiguous send', async () => {
    const { backend } = fakeMobile();
    let now = Date.now();
    const t = current = fakeTelegram({ link: linked(), topicState: { value: null }, mobile: backend,
      now: () => now, sleep: async ms => { now += ms; } });
    t.chats.mockResolvedValue([chat('a')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    let attempts = 0;
    t.replies.sendMessage = params => {
      if (params.text !== '✓ Accepted.') return { ok: true, result: { message_id: 9999 } };
      attempts++;
      if (attempts === 1) return { ok: false, error_code: 429, parameters: { retry_after: 2 } };
      if (attempts === 3) throw new Error('ambiguous network response');
      return { ok: true, result: { message_id: 10000 } };
    };
    t.queue(t.message(ME, 'Flood', { message_thread_id: 2001 }));
    await t.settled();
    expect(attempts).toBe(2);
    expect(backend.send).toHaveBeenCalledTimes(1);
    t.queue(t.message(ME, 'Ambiguous reply', { message_thread_id: 2001 }));
    await t.settled();
    expect(attempts).toBe(3);
    expect(backend.send).toHaveBeenCalledTimes(2);
  });

  it('creates a project draft by buttons, selects a real model and effort, then submits once and restores the topic after restart', async () => {
    const { backend, project } = fakeMobile();
    const topicState = { value: null as unknown };
    let t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a'), chat('b')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    expect(t.sent('createForumTopic')).toHaveLength(2);
    expect(t.sent('pinChatMessage')).toHaveLength(2);
    await press(t, 'mobile:projects');
    const projectButton = button(t, project.name);
    await press(t, projectButton);
    expect(t.sent('createForumTopic')).toHaveLength(3);
    const draft = (topicState.value as any).rows.find((r: any) => r.thread === 2003);
    expect(draft.draft).toEqual({ projectId: project.id, submitted: false });
    expect(backend.send).not.toHaveBeenCalled();
    await press(t, projectButton);
    expect(t.sent('createForumTopic')).toHaveLength(3);
    await press(t, 'mobile:models', 2003);
    await press(t, button(t, 'Observed model'), 2003);
    await press(t, button(t, 'High'), 2003);
    const selected = (topicState.value as any).rows.find((r: any) => r.thread === 2003);
    expect(selected.selection).toEqual({ model: 'observed-model', reasoningEffort: 'high' });
    await press(t, 'mobile:automation', 2003);
    await press(t, button(t, 'Goal'), 2003);
    t.queue(t.message(ME, 'First mobile task', { message_thread_id: 2003, message_id: 10000 }));
    await t.settled();
    expect(backend.send).toHaveBeenCalledTimes(1);
    expect(backend.send.mock.calls[0]![0]).toMatchObject({ opening: true, sessionId: draft.sessionId, inputId: draft.sessionId,
      projectId: project.id, text: 'First mobile task', selection: selected.selection, automation: 'goal' });
    t.queue(t.message(ME, 'First mobile task', { message_thread_id: 2003, message_id: 10000 }));
    await t.settled();
    expect(backend.send).toHaveBeenCalledTimes(1);
    t.bot.stop();
    t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a'), chat('b'), chat(draft.sessionId)]);
    t.bot.start();
    t.queue(t.message(ME, 'First mobile task', { message_thread_id: 2003, message_id: 10000 }),
      t.message(ME, 'Continue', { message_thread_id: 2003, message_id: 10001 }),
      t.message(ME, 'Second chat', { message_thread_id: 2002, message_id: 10002 }));
    await t.settled();
    expect(backend.send).toHaveBeenCalledTimes(3);
    expect(backend.send.mock.calls[1]![0]).toMatchObject({ opening: false, sessionId: draft.sessionId, text: 'Continue', selection: selected.selection });
    expect(backend.send.mock.calls[1]![0].automation).toBeUndefined();
    expect(backend.send.mock.calls[2]![0]).toMatchObject({ opening: false, sessionId: 'b', text: 'Second chat', selection: null });
    expect(t.sent('createForumTopic')).toHaveLength(0);
  });

  it('renders actual status/plan, gates details and instructions, and refuses copied controls in concurrent topics', async () => {
    const { backend } = fakeMobile();
    const t = current = fakeTelegram({ link: linked(), topicState: { value: null }, mobile: backend });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a', { automation: 'Goal' }), chat('b')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    await press(t, 'mobile:home', 2001);
    expect(t.sent('editMessageText').at(-1)?.text).toContain('Queued messages: 2');
    expect(t.sent('editMessageText').at(-1)?.text).toContain('Testing');
    const stop = button(t, 'Stop');
    await press(t, stop, 2002);
    expect(t.act).not.toHaveBeenCalled();
    await press(t, stop, 2001);
    expect(t.act).toHaveBeenCalledExactlyOnceWith('stop', 'a', 'turn-exact');
    await press(t, 'mobile:plan', 2001);
    expect(t.sent('editMessageText').at(-1)?.text).toContain('Plan · 1/2');
    expect(t.sent('editMessageText').at(-1)?.text).toContain('✅ Run tests');
    t.details.mockReturnValue(false);
    await press(t, 'mobile:plan', 2001);
    expect(backend.plan).toHaveBeenCalledTimes(1);
    backend.allowed.mockReturnValue(false);
    t.queue(t.message(ME, 'refused', { message_thread_id: 2001 }),
      t.message(STRANGER, 'stranger', { message_thread_id: 2001 }),
      t.message(ME, 'unknown', { message_thread_id: 9999 }));
    await t.settled();
    expect(backend.send).not.toHaveBeenCalled();
    expect(t.sent().some(m => m.text.includes('Sending messages to chats from Telegram is off'))).toBe(true);
  });

  it('controls existing automation and workers, exports history and binds one-use worker commands to their topic', async () => {
    const { backend } = fakeMobile();
    const t = current = fakeTelegram({ link: linked(), topicState: { value: null }, mobile: backend });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a'), chat('b')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    await press(t, 'mobile:automation', 2001);
    const loop = button(t, 'Loop');
    await press(t, loop, 2002);
    expect(backend.setAutomation).not.toHaveBeenCalled();
    await press(t, loop, 2001);
    expect(backend.setAutomation).toHaveBeenCalledExactlyOnceWith('a', 'loop', expect.any(Function));
    await press(t, 'mobile:workers', 2001);
    const stop = button(t, 'Stop worker · worker-1');
    await press(t, stop, 2002);
    expect(backend.stopWorker).not.toHaveBeenCalled();
    await press(t, stop, 2001);
    expect(backend.stopWorker).toHaveBeenCalledExactlyOnceWith('a', expect.objectContaining({ runId: 'run', allocationId: 'allocation', turnId: 'worker-turn' }), expect.any(Function));
    await press(t, 'mobile:workers', 2001);
    await press(t, button(t, 'Send message · worker-1'), 2001);
    const command = t.sent('editMessageText').at(-1)?.text.match(/\/worker [0-9a-f-]{36}/)?.[0];
    expect(command).toBeTruthy();
    t.queue(t.message(ME, command + ' test', { message_thread_id: 2002 }));
    await t.settled();
    expect(backend.messageWorker).not.toHaveBeenCalled();
    t.queue(t.message(ME, command + ' test', { message_thread_id: 2001 }));
    await t.settled();
    expect(backend.messageWorker).toHaveBeenCalledExactlyOnceWith('a', expect.objectContaining({ allocationId: 'allocation' }), 'test', expect.any(Function));
    t.queue(t.message(ME, command + ' test', { message_thread_id: 2001 }));
    await t.settled();
    expect(backend.messageWorker).toHaveBeenCalledTimes(1);
    await press(t, 'mobile:history', 2001);
    expect(t.sent('editMessageText').at(-1)?.text).toContain('Retained transcript');
    expect(t.upload).not.toHaveBeenCalled();
    await press(t, button(t, 'History (.txt)'), 2001);
    expect(t.upload).toHaveBeenCalledWith(2001, 'history.txt', Buffer.from('Retained transcript'), expect.any(Function));
    t.details.mockReturnValue(false);
    await press(t, 'mobile:history', 2001);
    expect(t.upload).toHaveBeenCalledTimes(1);
  });
  it('admits a delayed ordinary task only in its current opt-in topic, never a delayed control', async () => {
    let now = Date.now();
    const { backend } = fakeMobile();
    const t = current = fakeTelegram({ link: linked(), topicState: { value: null }, mobile: backend, now: () => now });
    t.chats.mockResolvedValue([chat('a')]);
    t.bot.start(); t.queue(t.message(ME, '/topics')); await t.settled();
    const task = t.message(ME, 'offline task', { message_thread_id: 2001 });
    const stop = t.message(ME, '/stop', { message_thread_id: 2001 });
    now += 180_000;
    t.queue(task, stop); await t.settled();
    expect(backend.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'a', text: 'offline task' }), expect.any(Function), expect.any(Function));
    expect(t.act).not.toHaveBeenCalled();
    const before = Math.floor(now / 1000);
    t.queue(t.message(ME, '/topics off')); await t.settled();
    now += 5000;
    t.queue(t.message(ME, '/topics')); await t.settled();
    t.queue(t.message(ME, 'before new opt-in', { message_thread_id: 2001, date: before }));
    await t.settled();
    expect(backend.send).toHaveBeenCalledTimes(1);
  });
  it('sends only completed answers in their own topics, even while other chats are working', async () => {
    let now = Date.now();
    const { backend } = fakeMobile();
    const t = current = fakeTelegram({ link: linked(), topicState: { value: null }, mobile: backend, now: () => now });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a'), chat('b')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    await t.bot.mirrorCompleted();
    expect(t.sent('sendMessageDraft')).toHaveLength(0);
    expect(t.sent().some(m => m.text.startsWith('Visible '))).toBe(false);
    const end = ++now;
    t.chats.mockResolvedValue([chat('a', { working: false, completedEnd: end }), chat('b', { working: false, completedEnd: end })]);
    t.completedAnswer.mockImplementation(async id => ({ id: 'final-' + id, text: 'Done ' + id }));
    await t.bot.mirrorCompleted();
    await t.bot.mirrorCompleted();
    expect(t.sent().filter(m => m.text === 'Done a')).toEqual([expect.objectContaining({ message_thread_id: 2001, disable_notification: true })]);
    expect(t.sent().filter(m => m.text === 'Done b')).toEqual([expect.objectContaining({ message_thread_id: 2002, disable_notification: true })]);
    t.details.mockReturnValue(false);
    now += 3000;
    const before = t.sent('sendMessageDraft').length;
    await t.bot.mirrorCompleted(['b']);
    expect(t.sent('sendMessageDraft')).toHaveLength(before);
  });

  it('never edits an ordinary transcript message when opening controls from an old panel', async () => {
    const { backend } = fakeMobile();
    const topicState = { value: null as unknown };
    const t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a')]);
    t.bot.start(); t.queue(t.message(ME, '/topics')); await t.settled();
    const panel = (topicState.value as any).rows[0].panelId;
    t.queue(t.button(ME, 'mobile:plan', { message_thread_id: 2001, message_id: 99999 }));
    await t.settled();
    expect(t.sent('editMessageText').at(-1)?.message_id).toBe(panel);
    expect(t.sent('editMessageText').some(m => m.message_id === 99999)).toBe(false);
  });

  it('does not repeat a finished answer preview inside a native transcript topic', async () => {
    const { backend } = fakeMobile();
    const t = current = fakeTelegram({ link: linked(), topicState: { value: null }, mobile: backend, transcript: async () => [] });
    t.details.mockReturnValue(true); t.chats.mockResolvedValue([chat('a')]);
    t.bot.start(); t.queue(t.message(ME, '/topics')); await t.settled();
    expect(await t.bot.send('Finished. This is the answer preview', { sessionId: 'a', details: true, nativeText: 'Finished.' })).toBe(true);
    expect(t.sent().at(-1)).toMatchObject({ text: 'Finished.', message_thread_id: 2001 });
  });
  it('uses the recorded General panel, never the callback message as an edit target', async () => {
    const { backend } = fakeMobile();
    const topicState = { value: null as unknown };
    const t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a')]);
    t.bot.start(); t.queue(t.message(ME, '/topics')); await t.settled();
    const panel = (topicState.value as any).generalPanelId;
    expect(panel).toBeGreaterThan(0);
    t.queue(t.button(ME, 'mobile:projects', { message_id: 99999 }));
    await t.settled();
    expect(t.sent('editMessageText').at(-1)?.message_id).toBe(panel);
    expect(t.sent('editMessageText').some(m => m.message_id === 99999)).toBe(false);
  });

  it('offers the exact unresolved answer in a recovery panel without repeating the transcript', async () => {
    const { backend } = fakeMobile();
    const recovery = vi.fn(async () => 'Original retained answer');
    const topicState = { value: null as unknown };
    let now = Date.now();
    const events = new Map<string, any[]>();
    const t = current = fakeTelegram({ link: linked(), topicState, mobile: { ...backend, recovery }, now: () => now,
      transcript: async (id, from) => (events.get(id) ?? []).filter(e => e.seq >= from) });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a'), chat('b')]);
    t.bot.start(); t.queue(t.message(ME, '/topics')); await t.settled();
    const send = t.replies.sendMessage!;
    t.replies.sendMessage = params => { if (params.text === 'Original retained answer') throw new Error('lost receipt'); return send(params); };
    events.set('a', [{ seq: 1, origin: 1, time: ++now, kind: 'assistant', keys: ['assistant:provider:original'], text: 'Original retained answer' }]);
    await t.bot.mirrorCompleted(['a']);
    t.replies.sendMessage = send;
    now += 10_000;
    events.get('a')!.push({ seq: 2, origin: 2, time: now, kind: 'assistant', text: 'Later answer' });
    await t.bot.mirrorCompleted(['a']);
    await press(t, 'mobile:recovery', 2001);
    const issue = t.sent('editMessageText').at(-1)?.reply_markup.inline_keyboard.flat().find((b: any) => b.text.startsWith('⚠ '));
    expect(issue).toBeDefined();
    await press(t, issue.callback_data, 2002);
    expect(recovery).not.toHaveBeenCalled();
    await press(t, issue.callback_data, 2001);
    expect(recovery).toHaveBeenCalledWith('a', expect.objectContaining({ origin: 1, keys: ['assistant:provider:original'] }));
    expect(t.sent('editMessageText').at(-1)?.text).toContain('Original retained answer');
    await press(t, button(t, 'Mark as reviewed'), 2001);
    expect((topicState.value as any).rows.find((r: any) => r.sessionId === 'a').transcript.issues).toEqual([]);
    expect(t.sent().filter(m => m.text === 'Original retained answer')).toHaveLength(1);
    expect(t.sent().filter(m => m.text === 'Later answer')).toHaveLength(1);
  });

  it('drains six native transcript streams concurrently with repeated completion events', async () => {
    const { backend } = fakeMobile();
    const topicState = { value: null as unknown };
    let now = Date.now();
    const events = new Map<string, any[]>();
    const t = current = fakeTelegram({ link: linked(), topicState, mobile: backend, now: () => now,
      transcript: async (id, from) => (events.get(id) ?? []).filter(e => e.seq >= from).slice(0, 128) });
    t.details.mockReturnValue(true);
    const ids = Array.from({ length: 6 }, (_, i) => 'chat-' + i);
    t.chats.mockResolvedValue(ids.map(id => chat(id)));
    t.bot.start(); t.queue(t.message(ME, '/topics')); await t.settled();
    now += 1000;
    for (const id of ids) events.set(id, [{ seq: 1, origin: 1, time: now, kind: 'skip' },
      { seq: 2, origin: 2, time: now, kind: 'assistant', keys: ['assistant:provider:' + id], text: id + ' ' + 'x'.repeat(16000) }]);
    await Promise.all(Array.from({ length: 20 }, () => t.bot.mirrorCompleted(ids)));
    const rows = (topicState.value as any).rows;
    for (const id of ids) {
      const row = rows.find((r: any) => r.sessionId === id);
      const answers = t.sent().filter(m => m.message_thread_id === row.thread && (m.text.startsWith(id + ' ') || /^x+$/.test(m.text)));
      expect(answers.map(m => m.text).join('')).toBe(id + ' ' + 'x'.repeat(16000));
      expect(answers).toHaveLength(5);
    }
    await t.bot.mirrorCompleted();
    expect(t.sent().filter(m => m.text.startsWith('chat-') || /^x+$/.test(m.text))).toHaveLength(30);
  });

  it('keeps history navigation anchored when new answers arrive and allows returning to the newer page', async () => {
    const { backend } = fakeMobile();
    const historyPage = vi.fn(async (_id: string, before?: number) => before === 20
      ? { text: 'Older record', anchor: 20 }
      : before === 40 ? { text: 'Original recent record', before: 20, anchor: 40 }
      : { text: 'Original recent record', before: 20, anchor: 40 });
    const t = current = fakeTelegram({ link: linked(), topicState: { value: null }, mobile: { ...backend, historyPage } });
    t.details.mockReturnValue(true); t.chats.mockResolvedValue([chat('a')]);
    t.bot.start(); t.queue(t.message(ME, '/topics')); await t.settled();
    await press(t, 'mobile:history', 2001);
    expect(t.sent('editMessageText').at(-1)?.text).toContain('Original recent record');
    await press(t, button(t, '← History'), 2001);
    expect(t.sent('editMessageText').at(-1)?.text).toContain('Older record');
    await press(t, button(t, 'Next →'), 2001);
    expect(historyPage).toHaveBeenLastCalledWith('a', 40);
    expect(t.sent('editMessageText').at(-1)?.text).toContain('Original recent record');
  });

  it('accepts a single document or photo in its exact thread and exports only the selected recorded asset or answer', async () => {
    const { backend } = fakeMobile();
    const t = current = fakeTelegram({ link: linked(), topicState: { value: null }, mobile: backend });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a'), chat('b')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    t.queue(t.message(ME, '', { text: undefined, caption: 'Read this', message_thread_id: 2001, document: { file_id: 'doc_1', file_name: '../../report.pdf', file_size: 3 } }),
      t.message(ME, '', { text: undefined, message_thread_id: 2002, photo: [{ file_id: 'small', file_size: 1 }, { file_id: 'large', file_size: 3 }] }),
      t.message(ME, '', { text: undefined, message_thread_id: 2001, voice: { file_id: 'voice_1', file_size: 3 } }),
      t.message(ME, '', { text: undefined, message_thread_id: 2001, photo: [{ file_id: 'album', file_size: 3 }], media_group_id: 'album' }),
      t.message(ME, '', { text: undefined, message_thread_id: 2001, document: { file_id: 'huge', file_name: 'huge.zip', file_size: 21 * 1024 * 1024 } }));
    await t.settled();
    expect(backend.send).toHaveBeenCalledTimes(3);
    expect(backend.send.mock.calls[0]![0]).toMatchObject({ sessionId: 'a', text: 'Read this', file: { id: 'doc_1', name: 'report.pdf', size: 3 } });
    expect(backend.send.mock.calls[1]![0]).toMatchObject({ sessionId: 'b', text: 'See attached file.', file: { id: 'large', name: 'photo.jpg' } });
    expect(backend.send.mock.calls[2]![0]).toMatchObject({ sessionId: 'a', file: { id: 'voice_1', name: 'voice.ogg' } });
    expect(t.download).toHaveBeenCalledTimes(3);
    await press(t, 'mobile:files', 2001);
    const imageButton = button(t, 'Image 1.png');
    await press(t, imageButton, 2002);
    expect(t.upload).not.toHaveBeenCalled();
    await press(t, imageButton, 2001);
    expect(backend.image).toHaveBeenCalledExactlyOnceWith('a', 'recorded-asset');
    expect(t.upload.mock.calls[0]!.slice(0, 3)).toEqual([2001, 'image.png', new Uint8Array([1, 2, 3])]);
    await press(t, 'mobile:files', 2002);
    t.lastAnswer.mockResolvedValue('Result password=very_secret');
    await press(t, button(t, 'Export answer (.txt)'), 2002);
    expect(t.upload.mock.calls[1]![0]).toBe(2002);
    expect(Buffer.from(t.upload.mock.calls[1]![2]).toString()).toBe('Result password=[redacted]');
  });

  it('repairs a deleted idle topic from Chats without changing its durable model or inbound receipt', async () => {
    const { backend } = fakeMobile();
    const topicState = { value: null as unknown };
    let t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a', { working: false })]);
    t.bot.start();
    t.queue(t.message(ME, '/topics all'));
    await t.settled();
    await press(t, 'mobile:models', 2001);
    await press(t, button(t, 'Observed model'), 2001);
    await press(t, button(t, 'High'), 2001);
    t.queue(t.message(ME, 'First', { message_thread_id: 2001, message_id: 10000 }));
    await t.settled();
    const prior = (topicState.value as any).rows[0];
    t.bot.stop();
    t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a', { working: false })]);
    t.replies.editForumTopic = p => p.message_thread_id === 2001 ?
      { ok: false, error_code: 400, description: 'Bad Request: message thread not found' } : { ok: true };
    t.replies.createForumTopic = () => ({ ok: true, result: { message_thread_id: 3001 } });
    t.bot.start();
    await press(t, 'mobile:nav');
    await press(t, button(t, '⚪ Private a'));
    expect(t.sent('createForumTopic')).toHaveLength(1);
    expect((topicState.value as any).rows).toEqual([expect.objectContaining({
      sessionId: 'a', thread: 3001, number: prior.number, selection: prior.selection,
      lastInbound: 10000, lastResult: 'sent', answerThrough: prior.answerThrough
    })]);
    expect(t.sent('editMessageText').at(-1)?.reply_markup.inline_keyboard[0][0].url).toContain('/3001');
    t.queue(t.message(ME, 'Stale thread', { message_thread_id: 2001, message_id: 10001, is_topic_message: true }),
      t.message(ME, 'Duplicate', { message_thread_id: 3001, message_id: 10000 }),
      t.message(ME, 'Continue', { message_thread_id: 3001, message_id: 10002 }));
    await t.settled();
    expect(backend.send).toHaveBeenCalledTimes(2);
    expect(backend.send.mock.calls[1]![0]).toMatchObject({ sessionId: 'a', text: 'Continue', selection: prior.selection });
  });

  it('replaces a definitely deleted panel, retains its ID after pin failure, and never replaces an ambiguous edit', async () => {
    const { backend } = fakeMobile();
    const topicState = { value: null as unknown };
    const t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.chats.mockResolvedValue([chat('a')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    const panel = (topicState.value as any).rows[0].panelId;
    const count = t.sent().length;
    t.replies.editMessageText = () => ({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' });
    t.replies.pinChatMessage = () => ({ ok: false, error_code: 500 });
    t.queue(t.message(ME, '/status', { message_thread_id: 2001 }));
    await t.settled();
    const replacement = (topicState.value as any).rows[0].panelId;
    expect(replacement).not.toBe(panel);
    expect(t.sent()).toHaveLength(count + 1);
    expect(t.sent('editMessageText').at(-1)?.message_id).toBe(panel);
    expect(t.sent('pinChatMessage').at(-1)?.message_id).toBe(replacement);
    t.replies.editMessageText = () => ({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' });
    t.replies.pinChatMessage = () => ({ ok: true });
    t.queue(t.message(ME, '/status', { message_thread_id: 2001 }));
    await t.settled();
    expect(t.sent()).toHaveLength(count + 1);
    expect(t.sent('pinChatMessage').at(-1)?.message_id).toBe(replacement);
    t.replies.editMessageText = () => ({ ok: false, error_code: 500 });
    t.queue(t.message(ME, '/status', { message_thread_id: 2001 }));
    await t.settled();
    expect(t.sent()).toHaveLength(count + 1);
    expect((topicState.value as any).rows[0].panelId).toBe(replacement);
  });

  it('recovers expired controls after restart without executing them and refuses inaccessible callbacks', async () => {
    const { backend } = fakeMobile();
    const topicState = { value: null as unknown };
    let t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.chats.mockResolvedValue([chat('a')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    await press(t, 'mobile:home', 2001);
    const oldStop = button(t, 'Stop');
    t.bot.stop();
    t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.chats.mockResolvedValue([chat('a')]);
    t.bot.start();
    await press(t, oldStop, 2001);
    expect(t.act).not.toHaveBeenCalled();
    expect(t.sent('answerCallbackQuery').at(-1)?.text).toBe('Button expired. Open fresh controls.');
    await press(t, button(t, 'Stop'), 2001);
    expect(t.act).toHaveBeenCalledExactlyOnceWith('stop', 'a', 'turn-exact');
    await press(t, 'mobile:projects');
    const create = button(t, 'Without project');
    t.queue(t.button(ME, create, { date: 0 }));
    await t.settled();
    expect(t.sent('createForumTopic')).toHaveLength(0);
    t.queue(t.message(ME, '/stop', { is_topic_message: true }));
    await t.settled();
    expect(t.targets).not.toHaveBeenCalled();
  });

  it('keeps an ambiguous unused draft visible, permits explicit discard without deleting Telegram history, and never replays creation', async () => {
    const { backend } = fakeMobile();
    const topicState = { value: null as unknown };
    const t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    await press(t, 'mobile:projects');
    const create = button(t, 'Without project');
    t.replies.createForumTopic = () => { throw new Error('simulated timeout'); };
    await press(t, create);
    const prior = (topicState.value as any).rows[0];
    expect(prior).toMatchObject({ thread: null, draft: { submitted: false } });
    await press(t, create);
    expect(t.sent('createForumTopic')).toHaveLength(1);
    await press(t, 'mobile:nav');
    await press(t, button(t, '⚠ New chat · 1'));
    expect(t.sent('editMessageText').at(-1)?.text).toContain('Discarding the draft will not delete');
    await press(t, button(t, 'Discard unused draft'));
    expect((topicState.value as any).rows[0]).toMatchObject({ sessionId: prior.sessionId, thread: null, abandoned: true });
    expect(t.sent('deleteForumTopic')).toHaveLength(0);
    await press(t, create);
    expect(t.sent('createForumTopic')).toHaveLength(1);
    expect(backend.send).not.toHaveBeenCalled();
    t.replies.createForumTopic = () => ({ ok: true, result: { message_thread_id: 3001 } });
    await press(t, 'mobile:projects');
    await press(t, button(t, 'Without project'));
    expect((topicState.value as any).rows[1]).toMatchObject({ thread: 3001, draft: { submitted: false } });
  });

  it('reports an uncertain first admission and waits for the reserved chat rather than sending another opening', async () => {
    const { backend } = fakeMobile();
    const topicState = { value: null as unknown };
    let t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    await press(t, 'mobile:projects');
    await press(t, button(t, 'Without project'));
    const draft = (topicState.value as any).rows[0];
    backend.send.mockResolvedValueOnce('failed');
    t.queue(t.message(ME, 'First', { message_thread_id: 2001, message_id: 10000 }));
    await t.settled();
    expect((topicState.value as any).rows[0]).toMatchObject({ lastResult: 'failed', draft: { submitted: true } });
    t.bot.stop();
    t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.bot.start();
    // The outbox is unavailable/uncertain. No second opening is admitted.
    backend.progress.mockResolvedValueOnce({ queued: 0, activity: '', model: '', turnId: '', opening: 'unknown' } as any);
    t.queue(t.message(ME, 'Second', { message_thread_id: 2001, message_id: 10001 }));
    await t.settled();
    expect(t.sent().at(-1)?.text).toContain('admission is uncertain');
    expect(backend.send).toHaveBeenCalledTimes(1);
    await press(t, 'mobile:home', 2001);
    expect(t.sent('editMessageText').at(-1)?.text).toContain('Refresh its status before sending more');
    t.chats.mockResolvedValue([chat(draft.sessionId)]);
    t.queue(t.message(ME, 'Continue', { message_thread_id: 2001, message_id: 10002 }));
    await t.settled();
    expect(backend.send).toHaveBeenCalledTimes(2);
    expect(backend.send.mock.calls[1]![0]).toMatchObject({ sessionId: draft.sessionId, opening: false });
  });

  it('retires a definitely missing topic on final delivery but does not automatically recreate it', async () => {
    const { backend } = fakeMobile();
    const topicState = { value: null as unknown };
    const t = current = fakeTelegram({ link: linked(), topicState, mobile: backend });
    t.chats.mockResolvedValue([chat('a')]);
    t.details.mockReturnValue(true);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    t.chats.mockResolvedValue([chat('a', { working: false, completedEnd: Date.now() + 10000 })]);
    t.completedAnswer.mockResolvedValue({ id: 'final', text: 'Completed' });
    t.replies.sendMessage = () => ({ ok: false, error_code: 400, description: 'Bad Request: message thread not found' });
    await t.bot.mirrorCompleted();
    expect((topicState.value as any).rows[0]).toMatchObject({ sessionId: 'a', thread: null, missing: true });
    await t.bot.mirrorCompleted();
    expect(t.sent('createForumTopic')).toHaveLength(1);
    t.queue(t.message(ME, 'Stale', { message_thread_id: 2001 }));
    await t.settled();
    expect(backend.send).not.toHaveBeenCalled();
  });

  it('bounds a blocked write queue without dispatching the refused writes', async () => {
    const { backend } = fakeMobile();
    const t = current = fakeTelegram({ link: linked(), mobile: backend });
    t.bot.start();
    await t.settled();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    t.replies.sendMessage = async () => { await held; return { ok: true, result: { message_id: 1234 } }; };
    const pending = Array.from({ length: 40 }, (_, i) => t.bot.send('Notice ' + i));
    await vi.waitFor(() => expect(t.sent()).toHaveLength(1));
    release();
    const result = await Promise.all(pending);
    expect(result.filter(Boolean)).toHaveLength(32);
    expect(t.sent()).toHaveLength(32);
  });

  it('retries only the definitively refused part of a long final after Telegram flood control and a restart', async () => {
    let now = Date.now();
    const topicState = { value: null as unknown };
    let t = current = fakeTelegram({ link: linked(), topicState, now: () => now });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a')]);
    t.bot.start();
    t.queue(t.message(ME, '/topics'));
    await t.settled();
    const end = ++now;
    const text = 'a'.repeat(3900) + 'b'.repeat(3900) + 'c';
    t.chats.mockResolvedValue([chat('a', { working: false, completedEnd: end })]);
    t.completedAnswer.mockResolvedValue({ id: 'final', text });
    let count = 0;
    t.replies.sendMessage = () => ++count === 2 ? { ok: false, error_code: 429, parameters: { retry_after: 3 } } : { ok: true, result: { message_id: 555 } };
    await t.bot.mirrorCompleted(['a']);
    expect(t.sent().filter(m => m.disable_notification).map(m => m.text[0])).toEqual(['a', 'b']);
    await t.bot.mirrorCompleted(['a']);
    expect(t.sent().filter(m => m.disable_notification)).toHaveLength(2);
    t.bot.stop();
    now += 4000;
    t = current = fakeTelegram({ link: linked(), topicState, now: () => now });
    t.details.mockReturnValue(true);
    t.chats.mockResolvedValue([chat('a', { working: false, completedEnd: end })]);
    t.completedAnswer.mockResolvedValue({ id: 'final', text });
    t.bot.start();
    await t.bot.mirrorCompleted(['a']);
    expect(t.sent().filter(m => m.disable_notification).map(m => m.text)).toEqual(['b'.repeat(3900), 'c']);
  });
});
