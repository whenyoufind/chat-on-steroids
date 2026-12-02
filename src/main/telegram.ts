/**
 * Phone notifications through a Telegram bot of the person's own (#1934), beside ntfy.
 *
 * The person makes a bot with Telegram's @BotFather and gives the app its token, which stays in
 * secure storage and never appears in the window or the log. The app then shows a one-time code;
 * `/start <code>` sent to the bot from their own Telegram account links the bot to exactly that
 * account. From then on the bot sends the phone notifications there, answers `/status` and
 * `/help`, and offers **Deny** under an approval: never Allow, which waits for its own security
 * review (Haz on #1934). Messages from any other account are ignored and logged.
 *
 * `/status` and `/chats` offer a phone-sized list of chats with explicit selection and controls.
 * `/stop`, `/pause` and `/resume` act on the chat whose notification they
 * reply to, or on the only chat they can mean. They only ever make less happen, or bring back
 * what was paused from here. Any other reply to a notification becomes a message for that chat,
 * through the composer's own send path, only with its own switch on (off by default): a message
 * can make ChatGPT run tools on the computer, so it is a decision of its own.
 *
 * The app talks to Telegram itself, outgoing only: it asks for new messages with Telegram's long
 * polling, so there is no server of ours and no open port. With the app closed or the computer
 * asleep nothing is answered, and the bot does not pretend otherwise. Two apps polling one bot
 * collide (Telegram answers 409); the app says so instead of fighting over it.
 */

import { randomUUID } from 'node:crypto';
import { createMobileMenu, MOBILE_PAGES, type MobileAction } from './telegram-mobile-menu.js';
import { mobileInputId, mobileText, selectionAvailable, type MobileBackend, type MobileFile, type MobileResult } from './telegram-mobile.js';
import { extractTelegramFile } from './telegram-files.js';
import type { TopicRead } from './telegram-transcript.js';
import { createTelegramTopics, topicAnswerParts } from './telegram-topics.js';
import type { StatusChat } from './telegram-status.js';

/** The Telegram account the bot is linked to. Kept in the durable store, never with the token. */
export interface TelegramLink {
  userId: number;
  chatId: number;
  /** For the window only: the account's @name, or its first name. */
  userName: string;
  botName: string;
  linkedAt: number;
}

type RemoteChat = StatusChat & { sessionId: string; paused?: boolean };
type ChatButton = { mobile: MobileAction; thread?: number } | { page: number } | { sessionId: string; action: 'open' | 'write' | 'answer' | ChatAction; number: number; thread?: number };

export type TelegramState = 'off' | 'pairing' | 'linked' | 'conflict' | 'token-refused';

export interface TelegramView {
  state: TelegramState;
  botName: string | null;
  userName: string | null;
  /** While pairing: the code to send, and until when it works. */
  code?: string;
  codeUntil?: number;
}

export interface TelegramReply { ok: boolean; result?: unknown; error_code?: number; description?: string; parameters?: { retry_after?: number } }

export interface TelegramDeps {
  token(): Promise<string | null>;
  link(): TelegramLink | null;
  saveLink(link: TelegramLink | null): Promise<void>;
  /** One Bot API call. Throws only when Telegram could not be reached. */
  api(token: string, method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<TelegramReply>;
  mobile?: MobileBackend;
  download?(file: MobileFile, current: () => boolean): Promise<Uint8Array>;
  upload?(thread: number, name: string, bytes: Uint8Array, current: () => boolean): Promise<TelegramReply>;
  topicStore?: Parameters<typeof createTelegramTopics>[0]['store'];
  now(): number;
  log(line: string): void;
  /** The counts for /status, already in the app's language. */
  status(details: boolean): Promise<string>;
  details(): boolean;
  chats(): Promise<RemoteChat[]>;
  lastAnswer(sessionId: string): Promise<string | null>;
  transcript?: TopicRead;
  completedAnswer?(sessionId: string, end: number): Promise<{ id: string; text: string } | null>;
  /** Presses Deny on that exact approval card, as the app's own Deny does. */
  deny(sessionId: string, cardId: string): Promise<'denied' | 'already' | 'failed'>;
  /** The chats `/stop`, `/pause` or `/resume` could mean right now, when no notification says which. */
  targets(action: ChatAction): Promise<Array<{ sessionId: string }>>;
  /** Stops a chat's turn, turns its Goal or Loop off, or back on after a pause from here. */
  act(action: ChatAction, sessionId: string, expectedTurn?: string): Promise<'done' | 'nothing' | 'failed' | 'refused'>;
  /** A reply to a notification, sent to that chat as the person's message (its own switch). */
  steer(sessionId: string, text: string): Promise<'sent' | 'queued' | 'off' | 'refused' | 'failed'>;
  text(source: TelegramText, values?: readonly (string | number)[]): string;
  changed(): void;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  random(count: number): number[];
}

export type ChatAction = 'stop' | 'pause' | 'resume';

/** The texts the bot writes, translated by the app's main-text catalogs. */
export type TelegramText =
  | 'Connected to Chat On Steroids. Its notifications arrive here.'
  | 'This code is not valid any more. Get a new one in Chat On Steroids: Settings → Phone notifications → Telegram.'
  | 'Send /start with the code shown in Chat On Steroids: Settings → Phone notifications → Telegram.'
  | 'Deny'
  | 'Denied from Telegram at {0}.'
  | 'Already answered.'
  | 'Could not deny it. Open the chat in Chat On Steroids.'
  | 'Stopped.' | 'Stop requested'
  | 'Nothing is running there.'
  | 'Nothing is running.'
  | 'Paused. /resume starts it again.'
  | 'Goal and Loop are not on there.'
  | 'No chat has Goal or Loop on.'
  | 'Resumed.'
  | 'It was not paused from here.'
  | 'No chat was paused from here.'
  | 'Could not do that. Open the chat in Chat On Steroids.'
  | 'On its way to the chat.'
  | 'Queued: it goes to the chat after its current answer.'
  | 'Sending messages to chats from Telegram is off. Turn it on in Chat On Steroids: Settings → Phone notifications → Telegram.'
  | 'That chat cannot take messages from here.'
  | 'Use /chats to choose a chat. Tap its buttons or reply to its chat card to send an instruction.'
  | 'Choose a chat below. Use /chats to refresh the list.'
  | 'Reply to this message to send an instruction to this chat.'
  | 'This message has no chat attached or has expired. Use /chats, then choose a chat and reply to its card.'
  | 'No chats available.'
  | 'Chat {0}'
  | 'Chats' | 'Back' | 'Next' | 'Refresh' | 'Discard unused draft' | 'Topic creation is uncertain. Discarding the draft will not delete a Telegram topic.' | 'Button expired. Open fresh controls.' | 'Send message' | 'Stop' | 'Pause' | 'Resume' | 'Idle' | 'Paused'
  | 'working' | 'waits for your approval'
  | 'Settings' | 'Phone notifications' | 'Include chat names and answers' | 'Turn on {0}'
  | 'Last answer' | 'No recorded answer yet.'
  | 'Topics' | 'Open topic' | 'Native topics are enabled. Open a chat in the sidebar, or use /chats. Send /topics off to stop synchronization.'
  | 'Could not enable topics. Enable Topics for your bot in @BotFather and try /topics again.'
  | 'Topic synchronization is off. Existing topics are kept.'
  | 'This topic is not linked to an available chat. Use /chats in General.'
  | 'Write directly here to send an instruction. /status shows controls; /answer shows the last answer.'
  | 'Use /topics in General to enable native chat topics.'
  | 'New chat' | 'Model' | 'Plan' | 'Files' | 'Automatic'
  | 'Choose a project' | 'Without project' | 'Project is no longer available.'
  | 'Opening chat' | 'New chat — send your first task'
  | 'Choose model for the next message' | 'Choose reasoning effort' | 'No model catalog. Refresh models in CoS.'
  | 'Selected model is no longer available.' | 'Queued messages: {0}' | 'Current model: {0}' | 'Next message: {0}'
  | 'Delivery needs attention. Check the chat in CoS.' | 'Write a task or attach a file in this topic.'
  | 'Could not create a topic. Check CoS before trying again.' | 'No recorded plan yet.'
  | 'Recorded images and answer export' | 'Export answer (.txt)' | 'File is unavailable or Telegram refused it.'
  | 'Attach one document or photo at a time (up to 20 MB).' | 'See attached file.'
  | 'File could not be downloaded or staged. Send it again.'
  | 'Chat is opening. Refresh its status before sending more.'
  | 'This message was already handled.' | 'Message admission is uncertain. Check CoS before resending.'
  | 'Open /status for controls, or use the pinned panel.'
  | 'Answer is longer. Open Files to export the full recorded text.'
  | 'Delivery recovery' | 'No delivery issues.' | 'Delivery was not confirmed. Open the retained message and mark it reviewed after checking Telegram.' | 'Part {0}' | 'Mark as reviewed' | 'Retained message is unavailable. Check History in CoS.' | 'Recovered message' | 'History' | 'Activity' | 'Workers' | 'Automation' | 'Off' | 'Goal' | 'Loop' | 'No workers' | 'Stop worker' | 'Worker command unavailable.' | 'No recorded history.' | 'Instant' | 'Minimal' | 'Low' | 'Medium' | 'High' | 'Extra high' | 'Max' | 'Ultra' | 'Pro';

/** What each action answers: done, nothing to do there, nothing anywhere (no reply given). */
const ACTION_TEXTS: Record<ChatAction, { done: TelegramText; nothing: TelegramText; none: TelegramText }> = {
  stop: { done: 'Stop requested', nothing: 'Nothing is running there.', none: 'Nothing is running.' },
  pause: { done: 'Paused. /resume starts it again.', nothing: 'Goal and Loop are not on there.', none: 'No chat has Goal or Loop on.' },
  resume: { done: 'Resumed.', nothing: 'It was not paused from here.', none: 'No chat was paused from here.' }
};
const STEER_TEXTS: Record<'sent' | 'queued' | 'off' | 'refused' | 'failed', TelegramText> = {
  sent: 'On its way to the chat.',
  queued: 'Queued: it goes to the chat after its current answer.',
  off: 'Sending messages to chats from Telegram is off. Turn it on in Chat On Steroids: Settings → Phone notifications → Telegram.',
  refused: 'That chat cannot take messages from here.',
  failed: 'Could not do that. Open the chat in Chat On Steroids.'
};

const POLL_SECONDS = 50;
/** A command older than this, sent while the app was closed, is not answered late. */
const STALE_MS = 2 * 60_000;
const PAIRING_MS = 10 * 60_000;
const RETRY_MS = [5_000, 15_000, 30_000, 60_000] as const;
const CONFLICT_RETRY_MS = 60_000;
/** Deny buttons remembered for their messages; older buttons say they are from an older message. */
const MAX_BUTTONS = 200;
/** Notifications remembered with their chat, for replies; a reply to an older one says so. */
const MAX_NOTICES = 500;
const TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const isTelegramToken = (token: string): boolean => TOKEN.test(token.trim());

type Update = {
  update_id: number;
  message?: { message_id: number; date: number; text?: string; caption?: string; document?: { file_id?: unknown; file_name?: unknown; file_size?: unknown }; voice?: { file_id?: unknown; file_size?: unknown; mime_type?: string }; photo?: Array<{ file_id?: unknown; file_size?: unknown }>; media_group_id?: string; message_thread_id?: number; is_topic_message?: boolean; chat: { id: number; type: string }; from?: { id: number; is_bot?: boolean; username?: string; first_name?: string };
    reply_to_message?: { message_id: number }; forum_topic_created?: { name?: unknown } };
  callback_query?: { id: string; data?: string; from: { id: number }; message?: { message_id: number; date?: number; chat: { id: number }; text?: string; message_thread_id?: number; is_topic_message?: boolean } };
};

export function createTelegram(deps: TelegramDeps) {
  let state: TelegramState = deps.link() ? 'linked' : 'off';
  let botName: string | null = deps.link()?.botName ?? null;
  let pairing: { code: string; until: number } | null = null;
  let loop: AbortController | null = null;
  let offset = 0;
  let strangersLoggedAt = -Infinity;
  let outbound = Promise.resolve();
  let writeAt = 0, floodUntil = 0, queuedWrites = 0;
  let alive = true;
  function scheduleWrite(link: TelegramLink | null, perform: () => Promise<TelegramReply>, spacing = 1050): Promise<TelegramReply> {
    const refused = { ok: false, error_code: 403, description: 'local authorization changed' };
    if (!alive || deps.link() !== link) return Promise.resolve(refused);
    // A definite local refusal is safe for the durable final/creation receipts to retry.
    if (queuedWrites >= 32) return Promise.resolve({ ok: false, error_code: 429, parameters: { retry_after: 2 } });
    queuedWrites++;
    const run = outbound.then(async () => {
      if (!alive || deps.link() !== link) return refused;
      if (deps.now() < floodUntil) return { ok: false, error_code: 429, parameters: { retry_after: Math.ceil((floodUntil - deps.now()) / 1000) } };
      try {
        if (writeAt > deps.now()) await deps.sleep(writeAt - deps.now(), loop?.signal ?? new AbortController().signal);
      } catch { return refused; } // no HTTP request was dispatched
      if (!alive || deps.link() !== link) return refused;
      writeAt = deps.now() + spacing;
      const result = await perform();
      if (result.error_code === 429 && deps.link() === link) floodUntil = deps.now() + floodDelay(result.parameters?.retry_after);
      return result;
    }).finally(() => { queuedWrites--; });
    outbound = run.then(() => undefined, () => undefined);
    return run;
  }
  async function apiFor(link: TelegramLink | null, method: string, params: Record<string, unknown>, signal?: AbortSignal, guard?: () => boolean): Promise<TelegramReply> {
    const send = async () => {
      const token = await deps.token();
      if (!token || deps.link() !== link || !alive || guard && !guard()) return { ok: false, error_code: 403, description: 'local authorization changed' };
      return deps.api(token, method, params, signal);
    };
    if (deps.mobile && link && !['getUpdates', 'getMe', 'answerCallbackQuery'].includes(method)) {
      return scheduleWrite(link, send, ['sendMessage', 'createForumTopic'].includes(method) ? 1050 : 250);
    }
    return send();
  }
  const buttons = new Map<string, { sessionId: string; cardId: string; thread?: number }>();
  /** Telegram's id of each notification about a chat, to that chat. */
  const notices = new Map<number, string>();
  const chatButtons = new Map<string, ChatButton>();
  const PAGE_SIZE = 8;
  let mobileMenu: ReturnType<typeof createMobileMenu> | undefined;
  const topics = createTelegramTopics({
    store: deps.topicStore, link: deps.link, details: deps.details, now: deps.now,
    anonymous: number => deps.text('Chat {0}', [number]), log: deps.log,
    sleep: ms => deps.sleep(ms, new AbortController().signal),
    onCreated: async (_chat, thread) => mobileMenu?.home(thread),
    onPanelSaved: async (thread, panelId) => { await mobileMenu?.pinPanel(thread, panelId); },
    api: (method, params, link, guard) => apiFor(link, method, params, undefined, guard)
  });
  let nextTopicSync = 0;
  const mirrorJobs = new Map<string, { link: TelegramLink | null; dirty: boolean; chat: RemoteChat; promise: Promise<void> }>();
  let mirrorChatRead: { link: TelegramLink | null; promise: Promise<RemoteChat[]> } | undefined;
  function mirrorChats(link: TelegramLink | null): Promise<RemoteChat[]> {
    if (mirrorChatRead?.link === link) return mirrorChatRead.promise;
    const pending = { link, promise: ownChats() };
    mirrorChatRead = pending;
    const clear = () => { if (mirrorChatRead === pending) mirrorChatRead = undefined; };
    void pending.promise.then(clear, clear);
    return pending.promise;
  }
  async function mirrorCompleted(ids?: readonly string[]): Promise<void> {
    if (!alive || state !== 'linked' || !topics.enabled() || (!deps.completedAnswer && !deps.transcript)) return;
    const link = deps.link();
    try {
      const chats = await mirrorChats(link);
      if (deps.link() !== link || !alive || !topics.enabled()) return;
      const selected = ids && new Set(ids);
      await Promise.all(chats.filter(chat => (!selected || selected.has(chat.sessionId)) && (topics.thread(chat.sessionId) !== undefined || !!selected && (chat.working || chat.held || chat.approval || chat.automation || chat.paused || (chat.startedAt ?? 0) >= (topics.activationSince() ?? Infinity)))).map(chat => {
        const existing = mirrorJobs.get(chat.sessionId);
        if (existing?.link === link) {
          existing.chat = chat; existing.dirty = true;
          return existing.promise;
        }
        const job = { link, dirty: true, chat, promise: Promise.resolve() };
        job.promise = Promise.resolve().then(async () => {
          while (job.dirty && alive && deps.link() === link && topics.enabled()) {
            job.dirty = false;
            if (topics.thread(job.chat.sessionId) === undefined) {
              await topics.ensure(job.chat);
              if (topics.thread(job.chat.sessionId) === undefined) return;
            }
            if (deps.transcript) {
              if (await topics.mirrorTranscript(job.chat, deps.transcript)) job.dirty = true;
            } else if (deps.completedAnswer) await topics.mirror(job.chat, deps.completedAnswer);
          }
        }).catch(() => deps.log('telegram: could not mirror a completed answer')).finally(() => {
          if (mirrorJobs.get(chat.sessionId) === job) mirrorJobs.delete(chat.sessionId);
        });
        mirrorJobs.set(chat.sessionId, job);
        return job.promise;
      }));
    } catch { deps.log('telegram: could not list chats for synchronization'); }
  }
  const floodDelay = (seconds: unknown) => 1000 * (typeof seconds === 'number' && Number.isFinite(seconds) ? Math.max(1, Math.min(3600, seconds)) : 30);
  const threadExtra = (thread?: number) => thread === undefined ? {} : { message_thread_id: thread };
  const topicThread = (message: { message_thread_id?: number }) =>
    Number.isSafeInteger(message.message_thread_id) && message.message_thread_id! > 1 ? message.message_thread_id : undefined;
  // Some Telegram clients omit the thread ID on the first message. Only an exact,
  // recent adjacent service event from the linked human may supply that identity.
  const topicOpeners = new Map<number, { link: TelegramLink; thread: number; date: number }>();
  async function syncTopics(force = false, all = false) {
    if (state !== 'linked' || !topics.enabled() || (!force && deps.now() < nextTopicSync)) return;
    nextTopicSync = deps.now() + 10_000;
    const link = deps.link();
    const chats = await mirrorChats(link);
    if (!alive || deps.link() !== link || !topics.enabled()) return;
    await topics.sync(chats, all);
    // A final may have arrived before its topic was created.
    void mirrorCompleted(chats.filter(chat => topics.thread(chat.sessionId) !== undefined).map(chat => chat.sessionId));
  }

  const setState = (next: TelegramState) => { if (state !== next) { state = next; deps.changed(); } };
  const newCode = () => deps.random(8).map(byte => CODE_ALPHABET[(byte & 0xff) % CODE_ALPHABET.length]).join('');

  async function call(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<TelegramReply> {
    return apiFor(deps.link(), method, params, signal);
  }

  async function reply(chatId: number, text: string, extra: Record<string, unknown> = {}, guard?: () => boolean): Promise<TelegramReply | null> {
    try {
      const linked = deps.link();
      const thread = typeof extra.message_thread_id === 'number' ? extra.message_thread_id : undefined;
      const session = thread === undefined ? undefined : topics.session(thread);
      const answer = await apiFor(linked, 'sendMessage', { chat_id: chatId, text: mobileText(text), ...extra }, undefined, guard);
      // A panel/reply can detect deletion as well as a notification or final. Queue
      // the retirement rather than awaiting the topic writer from its onCreated hook.
      if (linked && session && thread !== undefined && !answer.ok && deps.link() === linked)
        void topics.forgetMissing(session, thread, answer, linked).catch(() => false);
      if (!answer.ok) deps.log(`telegram: Telegram refused a message (${answer.error_code ?? 'no code'})`);
      return answer;
    } catch (error) {
      deps.log('telegram: could not reach Telegram to send a message');
      return null;
    }
  }

  function remember(answer: TelegramReply | null, sessionId: string): void {
    const result = answer?.result as { message_id?: unknown; message_thread_id?: number } | undefined;
    if (result && topicThread(result) !== undefined) return;
    const messageId = result?.message_id;
    if (answer?.ok && Number.isSafeInteger(messageId)) {
      notices.set(messageId as number, sessionId);
      while (notices.size > MAX_NOTICES) notices.delete(notices.keys().next().value!);
    }
  }

  function chatButton(text: string, target: ChatButton) {
    const id = randomUUID();
    chatButtons.set(id, target);
    while (chatButtons.size > MAX_NOTICES) chatButtons.delete(chatButtons.keys().next().value!);
    return { text, callback_data: `chat:${id}` };
  }

  async function ownChats(): Promise<RemoteChat[]> {
    const chats = (await deps.chats()).filter(chat => chat.own !== false && chat.available !== false);
    const priority = (chat: RemoteChat) => chat.approval ? 0 : chat.working || chat.held ? 1 : chat.paused ? 2 : chat.automation ? 3 : 4;
    return chats.sort((a, b) => priority(a) - priority(b));
  }

  function chatLabel(chat: RemoteChat, number: number): string {
    const title = deps.details() ? mobileText(chat.title).replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    const state = chat.approval ? 'waits for your approval' : chat.working || chat.held ? 'working' : chat.paused ? 'Paused' : 'Idle';
    return `${title ? `${number}. ${title}` : deps.text('Chat {0}', [number])} · ${deps.text(state)}${chat.automation ? ` · ${chat.automation}` : ''}`;
  }

  function detailsHint(): string {
    return `${deps.text('Settings')} → ${deps.text('Phone notifications')}: ${deps.text('Turn on {0}', [deps.text('Include chat names and answers')])}`;
  }

  if (deps.mobile) mobileMenu = createMobileMenu({
    backend: deps.mobile, topics, link: deps.link, details: deps.details, text: deps.text, chats: ownChats,
    button: (label, mobile, thread) => chatButton(label, { mobile, thread }), reply, api: (method, params, guard) => apiFor(deps.link(), method, params, undefined, guard),
    act: (action, id, thread, turnId) => actOn(deps.link()!.chatId, action, '/' + action, id, thread, turnId),
    lastAnswer: deps.lastAnswer,
    upload: deps.upload ? async (thread, name, bytes, current) => {
      const link = deps.link(), session = topics.session(thread);
      const result = await scheduleWrite(link, () => current() ? deps.upload!(thread, name, bytes, current) : Promise.resolve({ ok: false }));
      if (link && session && !result.ok && deps.link() === link) await topics.forgetMissing(session, thread, result, link).catch(() => false);
      return result.ok;
    } : undefined
  });

  function mobileMenuButtons() {
    return mobileMenu && topics.enabled() ? [[mobileMenu.newButton(), mobileMenu.navButton()]] : [];
  }
  function chatMenuButton() {
    return { reply_markup: { inline_keyboard: [[chatButton(deps.text('Chats'), { page: 0 })], ...(deps.topicStore ? [[chatButton(deps.text('Topics'), { page: -1 })]] : []), ...mobileMenuButtons()] } };
  }

  async function showChats(chatId: number, page = 0): Promise<void> {
    const link = deps.link();
    if (mobileMenu && topics.enabled()) { await mobileMenu.handle({ kind: 'nav', page }); return; }
    const chats = await ownChats();
    const summary = await deps.status(false);
    if (deps.link() !== link) return;
    if (!chats.length) {
      await reply(chatId, summary + '\n\n' + deps.text('No chats available.'), mobileMenuButtons().length ? { reply_markup: { inline_keyboard: mobileMenuButtons() } } : deps.topicStore && mobileMenu ? chatMenuButton() : {});
      return;
    }
    const detailed = deps.details();
    const last = Math.ceil(chats.length / PAGE_SIZE) - 1;
    const current = Math.max(0, Math.min(page, last));
    const start = current * PAGE_SIZE;
    const keyboard = chats.slice(start, start + PAGE_SIZE).map((chat, index) =>
      [chatButton(chatLabel(chat, start + index + 1), { sessionId: chat.sessionId, action: 'open', number: start + index + 1 })]);
    keyboard.push([
      ...(current ? [chatButton(deps.text('Back'), { page: current - 1 })] : []),
      chatButton(deps.text('Refresh'), { page: current }),
      ...(current < last ? [chatButton(deps.text('Next'), { page: current + 1 })] : [])
    ]);
    if (mobileMenu && topics.enabled()) keyboard.push(...mobileMenuButtons() as typeof keyboard);
    await reply(chatId, `${summary}\n\n${deps.text('Chats')} (${current + 1}/${last + 1})\n${deps.text('Choose a chat below. Use /chats to refresh the list.')}${deps.details() ? '' : '\n' + detailsHint()}`,
      { reply_markup: { inline_keyboard: keyboard } }, () => deps.link() === link && (!detailed || deps.details()));
  }

  async function showChat(chatId: number, chat: RemoteChat, number: number, write = false, thread?: number): Promise<void> {
    if (thread !== undefined && mobileMenu) { await mobileMenu.handle({ kind: 'home' }, thread); return; }
    const link = deps.link(), detailed = deps.details();
    const button = (label: TelegramText, action: 'write' | 'answer' | ChatAction) => chatButton(deps.text(label), { sessionId: chat.sessionId, action, number, thread });
    const controls = write ? [] : [
      ...(chat.working || chat.held ? [button('Stop', 'stop')] : []),
      ...(chat.automation ? [button('Pause', 'pause')] : []),
      ...(chat.paused && !chat.automation ? [button('Resume', 'resume')] : [])
    ];
    const primary = [...(thread === undefined ? [button('Send message', 'write')] : []), ...(deps.details() ? [button('Last answer', 'answer')] : [])];
    const keyboard = [...(primary.length ? [primary] : []), ...(controls.length ? [controls] : []),
      ...(thread === undefined ? [[chatButton(deps.text('Chats'), { page: 0 })]] : [])];
    const markup = write ? { force_reply: true } : keyboard.length ? { inline_keyboard: keyboard } : undefined;
    const sent = await reply(chatId, `${chatLabel(chat, number)}\n\n${deps.text(thread !== undefined ? 'Write directly here to send an instruction. /status shows controls; /answer shows the last answer.' : 'Reply to this message to send an instruction to this chat.')}`, { ...threadExtra(thread), ...(markup ? { reply_markup: markup } : {}) }, () => deps.link() === link && (!detailed || deps.details()));
    if (thread === undefined) remember(sent, chat.sessionId);
  }

  async function handleMessage(message: NonNullable<Update['message']>): Promise<void> {
    const link = deps.link();
    const from = message.from;
    if (message.chat.type !== 'private' || !from || from.is_bot) {
      deps.log('telegram: ignored a message that is not a private message from a person');
      return;
    }
    const text = (message.text ?? message.caption ?? '').trim();
    const [command = '', argument = ''] = text.split(/\s+/, 2);
    const name = command.replace(/@\w+$/, '').toLowerCase();
    if (!link || link.userId !== from.id || link.chatId !== message.chat.id) {
      // Only `/start <code>` while a code is on screen links an account; anything else from an
      // account that is not the linked one gets no answer at all.
      if (name === '/start' && pairing && !link) {
        // A plain /start (Telegram's Start button, or typed) carries no code: say how to link (live test, 2026-11-07).
        if (!argument) {
          deps.log('telegram: a /start came without a code');
          await reply(message.chat.id, deps.text('Send /start with the code shown in Chat On Steroids: Settings → Phone notifications → Telegram.'));
          return;
        }
        if (argument.toUpperCase() !== pairing.code || deps.now() > pairing.until) {
          deps.log('telegram: a /start came with a code that is not the one on screen, or came too late');
          await reply(message.chat.id, deps.text('This code is not valid any more. Get a new one in Chat On Steroids: Settings → Phone notifications → Telegram.'));
          return;
        }
        const linked: TelegramLink = { userId: from.id, chatId: message.chat.id, userName: from.username ? `@${from.username}` : (from.first_name ?? '').slice(0, 64),
          botName: botName ?? '', linkedAt: deps.now() };
        await deps.saveLink(linked);
        pairing = null;
        deps.log('telegram: linked to the Telegram account that sent the code');
        setState('linked');
        await reply(message.chat.id, deps.text('Connected to Chat On Steroids. Its notifications arrive here.'), chatMenuButton());
        return;
      }
      if (deps.now() - strangersLoggedAt >= 60_000) {
        strangersLoggedAt = deps.now();
        deps.log('telegram: ignored a message from a Telegram account that is not the linked one');
      }
      return;
    }
    let thread = topicThread(message);
    const media = !!(message.document || message.photo || message.voice);
    const old = deps.now() - message.date * 1000 > STALE_MS;
    const fresh = !old && Number.isSafeInteger(message.message_id) && message.message_id > 0 &&
      message.date >= Math.floor(Math.max(link.linkedAt, topics.activationSince() ?? link.linkedAt) / 1000);
    if (message.forum_topic_created) {
      if (fresh && thread !== undefined && mobileMenu && topics.enabled() && !topics.binding(thread)) {
        topicOpeners.set(message.message_id + 1, { link, thread, date: message.date });
        while (topicOpeners.size > 32) topicOpeners.delete(topicOpeners.keys().next().value!);
      }
      return;
    }
    const opener = topicOpeners.get(message.message_id);
    topicOpeners.delete(message.message_id);
    const correlated = fresh && !!opener && opener.link === link && message.date >= opener.date &&
      message.date - opener.date <= 5 && (thread === undefined || thread === opener.thread) && !message.reply_to_message;
    if (correlated && thread === undefined) thread = opener.thread;
    const binding = thread === undefined ? undefined : topics.binding(thread);
    const nativeTask = !!deps.mobile && !!binding && (media || !name.startsWith('/'));
    // Old controls must never act on a newer turn. Only currently opted-in topic
    // tasks may be recovered, and even recent tasks must respect the activation fence.
    if ((old && !nativeTask) || (nativeTask &&
        message.date < Math.floor(Math.max(link.linkedAt, topics.activationSince() ?? link.linkedAt) / 1000))) {
      deps.log('telegram: did not answer a message sent while the app could not answer');
      return;
    }
    // A malformed topic update must not become a legacy reply in General.
    if (message.is_topic_message && message.message_thread_id === undefined && !correlated) return;
    if (!text && !media) return; // Topic lifecycle events are not instructions.
    const ordinary = media || !name.startsWith('/');
    const mayOpen = fresh && !!mobileMenu && !!deps.mobile && topics.enabled() && (ordinary || name === '/new');
    if (mayOpen && thread !== undefined && !binding &&
        (correlated || message.is_topic_message === true || Math.abs(message.message_id - thread) <= 1)) {
      // Adopt the already-created topic, never create a second one. Retired and
      // abandoned bindings remain tombstones in the durable ledger.
      if (!deps.mobile!.allowed()) {
        await reply(link.chatId, deps.text(STEER_TEXTS.off), threadExtra(thread), () => alive && deps.link() === link);
        return;
      }
      const id = mobileInputId(link, message.message_id);
      if (await topics.adoptDraft(id, thread, deps.text('New chat'), link, () => alive && deps.link() === link && deps.mobile!.allowed())) {
        if (name === '/new' && !media) await mobileMenu!.handle({ kind: 'draftProjects' }, thread);
        else {
          await handleMobileMessage(message, thread, text, name, media, link);
          if (alive && deps.link() === link && topics.binding(thread)?.sessionId === id && !topics.binding(thread)?.panelId)
            await mobileMenu!.handle({ kind: 'home' }, thread);
        }
        return;
      }
    }
    // A genuinely thread-less ordinary message from All starts a new chat too.
    // Explicit replies retain the legacy reply routing and cannot open a chat.
    if (mayOpen && thread === undefined && ordinary && !message.reply_to_message) {
      if (!deps.mobile!.allowed()) {
        await reply(link.chatId, deps.text(STEER_TEXTS.off), {}, () => alive && deps.link() === link);
        return;
      }
      const id = mobileInputId(link, message.message_id);
      const target = await topics.createDraft(id, null, deps.text('New chat'), () => alive && deps.link() === link && deps.mobile!.allowed());
      if (target === undefined) {
        await reply(link.chatId, deps.text('Could not create a topic. Check CoS before trying again.'), {}, () => alive && deps.link() === link);
        return;
      }
      if (!alive || deps.link() !== link || topics.binding(target)?.sessionId !== id) return;
      await handleMobileMessage(message, target, text, name, media, link);
      if (alive && deps.link() === link && topics.binding(target)?.sessionId === id && !topics.binding(target)?.panelId)
        await mobileMenu!.handle({ kind: 'home' }, target);
      return;
    }
    if (thread !== undefined && mobileMenu && deps.mobile) {
      await handleMobileMessage(message, thread, text, name, media, link);
      return;
    }
    if (!text) return;
    if (thread !== undefined) {
      const sessionId = topics.session(thread);
      const chats = await ownChats();
      if (deps.link() !== link) return;
      const chat = chats.find(row => row.sessionId === sessionId && topics.session(thread) === sessionId);
      if (!chat) {
        await reply(message.chat.id, deps.text('This topic is not linked to an available chat. Use /chats in General.'), threadExtra(thread));
        return;
      }
      const action: ChatAction | null = name === '/stop' ? 'stop' : name === '/pause' ? 'pause' : name === '/resume' ? 'resume' : null;
      if (action) await actOn(message.chat.id, action, name, chat.sessionId, thread);
      else if (name === '/status' || name === '/help' || name === '/start' || name === '/chats') await showChat(message.chat.id, chat, chats.indexOf(chat) + 1, false, thread);
      else if (name === '/answer') await showAnswer(message.chat.id, chat, chats.indexOf(chat) + 1, thread);
      else if (!name.startsWith('/')) {
        const result = await deps.steer(chat.sessionId, text).catch(() => 'failed' as const);
        if (deps.link() !== link) return;
        await reply(message.chat.id, deps.text(STEER_TEXTS[result]), threadExtra(thread));
      } else await reply(message.chat.id, deps.text('Write directly here to send an instruction. /status shows controls; /answer shows the last answer.'), threadExtra(thread));
      return;
    }
    if (name === '/new' && mobileMenu && topics.enabled()) {
      await mobileMenu.handle({ kind: 'projects' });
      return;
    }
    if (name === '/topics') {
      if (argument === 'off') {
        await topics.disable();
        await reply(message.chat.id, deps.text('Topic synchronization is off. Existing topics are kept.'));
      } else await enableTopics(message.chat.id, argument === 'all');
      return;
    }
    const repliedTo = message.reply_to_message?.message_id;
    const about = repliedTo === undefined ? undefined : notices.get(repliedTo);
    const action: ChatAction | null = name === '/stop' ? 'stop' : name === '/pause' ? 'pause' : name === '/resume' ? 'resume' : null;
    if (name === '/status' || name === '/chats') {
      deps.log(`telegram: answered ${name}`);
      await showChats(message.chat.id);
    } else if (name === '/help' || name === '/start') {
      deps.log(`telegram: answered ${name}`);
      await reply(message.chat.id, deps.text('Use /chats to choose a chat. Tap its buttons or reply to its chat card to send an instruction.'), chatMenuButton());
    } else if (repliedTo !== undefined && !about && (action || !name.startsWith('/'))) {
      deps.log(`telegram: ${action ? name : 'a reply'} answered a message it does not know (older than the last ${MAX_NOTICES} notifications, or not a notification); nothing was done`);
      await reply(message.chat.id, deps.text('This message has no chat attached or has expired. Use /chats, then choose a chat and reply to its card.'), chatMenuButton());
    } else if (action) {
      await actOn(message.chat.id, action, name, about);
    } else if (about && text && !name.startsWith('/')) {
      const result = await deps.steer(about, text).catch(() => 'failed' as const);
      // The words stay out of the log: only that a reply went to which chat, and how.
      deps.log(`telegram: a reply to a notification for chat ${about}: ${result}`);
      remember(await reply(message.chat.id, deps.text(STEER_TEXTS[result])), about);
    } else {
      deps.log('telegram: answered a message that is no command it knows');
      await reply(message.chat.id, deps.text('Use /chats to choose a chat. Tap its buttons or reply to its chat card to send an instruction.'), chatMenuButton());
    }
  }

  async function handleMobileMessage(message: NonNullable<Update['message']>, thread: number, text: string, name: string, media: boolean, link: TelegramLink) {
    const row = topics.binding(thread);
    const extra = { ...threadExtra(thread), disable_notification: true };
    const say = (source: TelegramText) => reply(link.chatId, deps.text(source), extra, () => alive && deps.link() === link);
    if (!row) { await say('This topic is not linked to an available chat. Use /chats in General.'); return; }
    const chat = (await ownChats()).find(c => c.sessionId === row.sessionId);
    const current = () => alive && deps.link() === link && topics.binding(thread)?.sessionId === row.sessionId;
    if (!current()) return;
    if (!chat && !row.draft) { await say('That chat cannot take messages from here.'); return; }
    if (!media && name.startsWith('/')) {
      if (name === '/worker') {
        if (!await mobileMenu!.messageWorker(thread, text)) await say('Worker command unavailable.');
        return;
      }
      const action: ChatAction | null = name === '/stop' ? 'stop' : name === '/pause' ? 'pause' : name === '/resume' ? 'resume' : null;
      if (action && chat) {
        if (await topics.claim(thread, message.message_id, false) !== 'ok' || !current()) return;
        await actOn(link.chatId, action, name, chat.sessionId, thread);
        if (current()) await topics.finishClaim(thread, message.message_id, 'sent', false);
      }
      else {
        const pages: Record<string, MobileAction> = { '/status': { kind: 'home' }, '/help': { kind: 'home' }, '/start': { kind: 'home' },
          '/chats': { kind: 'nav' }, '/new': { kind: !chat && row.draft && !row.draft.submitted ? 'draftProjects' : 'projects' }, '/answer': { kind: 'answer' }, '/plan': { kind: 'plan' },
          '/model': { kind: 'models' }, '/files': { kind: 'files' }, '/history': { kind: 'history' }, '/activity': { kind: 'activity' }, '/recovery': { kind: 'recovery' }, '/workers': { kind: 'workers' }, '/automation': { kind: 'automation' } };
        if (!await mobileMenu!.handle(pages[name] ?? { kind: 'home' }, thread)) await say('Open /status for controls, or use the pinned panel.');
      }
      return;
    }
    if (!deps.mobile!.allowed()) { await say(STEER_TEXTS.off); return; }
    if (message.message_id <= (row.lastInbound ?? 0)) {
      if (row.lastInbound === message.message_id && row.lastResult === 'claimed') await say('Message admission is uncertain. Check CoS before resending.');
      return;
    }
    if (!chat && row.draft?.submitted) {
      const progress = await deps.mobile!.progress(row.sessionId).catch(() => null);
      if (!current()) return;
      const uncertain = progress?.opening === 'unknown' || progress?.opening === 'failed' ||
        progress?.opening === undefined && (row.lastResult === 'claimed' || row.lastResult === 'failed');
      await say(uncertain ? 'Message admission is uncertain. Check CoS before resending.' : 'Chat is opening. Refresh its status before sending more.');
      return;
    }
    const file = media ? extractTelegramFile(message) : null;
    if (media && (!file || message.media_group_id || !deps.download)) { await say('Attach one document or photo at a time (up to 20 MB).'); return; }
    if (!selectionAvailable(deps.mobile!.models(), row.selection ?? null)) { await say('Selected model is no longer available.'); return; }
    const claim = await topics.claim(thread, message.message_id, !chat);
    if (!current()) return;
    if (claim !== 'ok') {
      if (claim !== 'duplicate') await say('Chat is opening. Refresh its status before sending more.');
      return;
    }
    const result = await deps.mobile!.send({ sessionId: row.sessionId, opening: !chat, projectId: row.draft?.projectId ?? null,
      inputId: chat ? mobileInputId(link, message.message_id) : row.sessionId, text: text || deps.text('See attached file.'),
      selection: row.selection ?? null, ...(!chat && row.automation !== undefined ? { automation: row.automation } : {}), ...(file ? { file } : {}), messageTime: Math.min(deps.now(), message.date * 1000) },
      current, file => deps.download!(file, current)).catch(() => 'failed' as const);
    if (!current()) return;
    await topics.finishClaim(thread, message.message_id, result, !chat && ['off', 'model', 'file', 'project'].includes(result));
    const admissionCurrent = () => current() && topics.binding(thread)?.lastInbound === message.message_id;
    if (result === 'sent' || result === 'queued') {
      // The durable outbox accepted the task, not necessarily the browser Send.
      // Keep this deliberately short and English, regardless of the panel language.
      const acknowledgement = result === 'queued' ? '✓ Queued.' : '✓ Accepted.';
      if (!admissionCurrent()) return;
      const answer = await reply(link.chatId, acknowledgement, extra, admissionCurrent);
      // A definite flood refusal is safe to retry once. Never repeat an ambiguous
      // network send, and don't hold the update poll through a long flood window.
      if (answer?.error_code === 429 && !answer.ok && admissionCurrent()) {
        const delay = floodDelay(answer.parameters?.retry_after);
        if (delay <= 5000) {
          try { await deps.sleep(delay, loop?.signal ?? new AbortController().signal); }
          catch { return; }
          if (admissionCurrent()) await reply(link.chatId, acknowledgement, extra, admissionCurrent);
        }
      }
      return;
    }
    const messages: Record<MobileResult, TelegramText> = { ...STEER_TEXTS, failed: 'Message admission is uncertain. Check CoS before resending.',
      duplicate: 'This message was already handled.', model: 'Selected model is no longer available.',
      file: 'File could not be downloaded or staged. Send it again.', project: 'Project is no longer available.' };
    if (admissionCurrent()) await reply(link.chatId, deps.text(messages[result]), extra, admissionCurrent);
  }

  /** `/stop`, `/pause`, `/resume`: the chat replied to, else the only one it can mean. */
  async function actOn(chatId: number, action: ChatAction, name: string, about: string | undefined, thread?: number, expectedTurn?: string): Promise<void> {
    const link = deps.link();
    let sessionId = about;
    if (!sessionId) {
      const candidates = await deps.targets(action).catch(() => [] as Array<{ sessionId: string }>);
      if (deps.link() !== link) return;
      if (candidates.length !== 1) {
        deps.log(`telegram: ${name} without a reply could mean ${candidates.length} chats; nothing was done`);
        if (candidates.length) await showChats(chatId);
        else await reply(chatId, deps.text(ACTION_TEXTS[action].none));
        return;
      }
      sessionId = candidates[0]!.sessionId;
    }
    if (!alive || deps.link() !== link || (thread !== undefined && topics.session(thread) !== sessionId)) return;
    const result = await (expectedTurn === undefined ? deps.act(action, sessionId) : deps.act(action, sessionId, expectedTurn)).catch(() => 'failed' as const);
    if (deps.link() !== link) return;
    deps.log(`telegram: ${name} for chat ${sessionId}: ${result}`);
    const sent = await reply(chatId, deps.text(result === 'failed' ? 'Could not do that. Open the chat in Chat On Steroids.'
      : result === 'refused' ? 'That chat cannot take messages from here.' : ACTION_TEXTS[action][result]), threadExtra(thread));
    if (thread === undefined) remember(sent, sessionId);
  }

  async function enableTopics(chatId: number, all = false) {
    const link = deps.link();
    const enabled = await topics.activate();
    if (deps.link() !== link) return;
    if (!enabled) {
      await reply(chatId, deps.text('Could not enable topics. Enable Topics for your bot in @BotFather and try /topics again.'));
      return;
    }
    const sent = await reply(chatId, deps.text('Native topics are enabled. Open a chat in the sidebar, or use /chats. Send /topics off to stop synchronization.'), mobileMenu ? { reply_markup: { inline_keyboard: mobileMenuButtons() } } : {});
    if (mobileMenu && sent?.ok && !topics.generalPanel()) {
      const message = (sent.result as { message_id?: number } | undefined)?.message_id;
      if (message) await topics.recordGeneralPanel(message);
    }
    await syncTopics(true, all);
  }

  async function showAnswer(chatId: number, chat: RemoteChat, number: number, thread?: number) {
    const link = deps.link();
    const extra = threadExtra(thread);
    if (!deps.details()) {
      await reply(chatId, detailsHint(), extra);
      return;
    }
    const raw = await deps.lastAnswer(chat.sessionId).catch(() => undefined);
    const text = typeof raw === 'string' ? mobileText(raw) : raw;
    if (!deps.details() || deps.link() !== link || (thread !== undefined && topics.session(thread) !== chat.sessionId)) return;
    if (text === undefined) {
      await reply(chatId, deps.text('Could not do that. Open the chat in Chat On Steroids.'), extra);
      return;
    }
    if (thread !== undefined && text?.trim()) {
      const parts = topicAnswerParts(text);
      for (let i = 0; i < parts.length; i++) {
        if (i) await deps.sleep(1100, new AbortController().signal);
        if (!deps.details() || deps.link() !== link || topics.session(thread) !== chat.sessionId) return;
        if (!(await reply(chatId, parts[i]!, extra, () => deps.link() === link && deps.details() && topics.session(thread) === chat.sessionId))?.ok) return;
      }
      return;
    }
    const preview = (text ?? '').slice(0, 3000).replace(/[\uD800-\uDBFF]$/u, '') + ((text?.length ?? 0) > 3000 ? '\n…' : '');
    const sent = await reply(chatId, `${chatLabel(chat, number)}\n\n${preview || deps.text('No recorded answer yet.')}`, extra, () => deps.link() === link && deps.details());
    if (thread === undefined) remember(sent, chat.sessionId);
  }

  async function handleButton(query: NonNullable<Update['callback_query']>): Promise<void> {
    const link = deps.link();
    const answer = (text: string) => call('answerCallbackQuery', { callback_query_id: query.id, ...(text ? { text } : {}) }).catch(() => null);
    if (!link || query.from.id !== link.userId || query.message?.chat.id !== link.chatId) {
      deps.log('telegram: ignored a button pressed by a Telegram account that is not the linked one');
      return;
    }
    // InaccessibleMessage contains only chat/message_id/date=0; it cannot prove the
    // originating thread. In particular never treat it as a General mutation.
    if (query.message!.date === 0 || query.message!.is_topic_message && query.message!.message_thread_id === undefined) {
      await answer(deps.text('This message has no chat attached or has expired. Use /chats, then choose a chat and reply to its card.'));
      if (deps.link() === link && alive && mobileMenu) await reply(link.chatId, deps.text('Use /chats to choose a chat. Tap its buttons or reply to its chat card to send an instruction.'), chatMenuButton(), () => deps.link() === link);
      return;
    }
    const thread = topicThread(query.message!);
    if (query.data?.startsWith('mobile:') && mobileMenu) {
      const kind = query.data.slice(7) as typeof MOBILE_PAGES[number];
      if (!MOBILE_PAGES.includes(kind)) return;
      await answer('');
      if (deps.link() !== link || !alive) return;
      if (!await mobileMenu.handle({ kind }, thread, query.message!.message_id)) await reply(link.chatId, deps.text('That chat cannot take messages from here.'), threadExtra(thread));
      return;
    }
    if (query.data?.startsWith('chat:')) {
      const id = query.data.slice(5);
      const target = chatButtons.get(id);
      if (!target) {
        await answer(deps.text(mobileMenu ? 'Button expired. Open fresh controls.' : 'This message has no chat attached or has expired. Use /chats, then choose a chat and reply to its card.'));
        // Never reconstruct the lost mutation. Recover a fresh read-only menu in
        // the authenticated context; even General works without typing a command.
        if (deps.link() !== link || !alive || !mobileMenu) return;
        if (topics.enabled() && (thread === undefined || topics.binding(thread))) {
          await mobileMenu.handle({ kind: thread === undefined ? 'nav' : 'home' }, thread, query.message!.message_id);
        } else if (thread === undefined) {
          await reply(link.chatId, deps.text('Use /chats to choose a chat. Tap its buttons or reply to its chat card to send an instruction.'), chatMenuButton(), () => deps.link() === link);
        }
        return;
      }
      await answer('');
      if (deps.link() !== link || !alive) return;
      if ('mobile' in target) {
        if (target.thread !== thread || !mobileMenu || deps.link() !== link) return;
        // A duplicate project click reuses the same reservation; all other mutations are one-shot.
        if (target.mobile.kind !== 'new') chatButtons.delete(id);
        if (!await mobileMenu.handle(target.mobile, thread, query.message!.message_id, id)) {
          await reply(link.chatId, deps.text('That chat cannot take messages from here.'), threadExtra(thread));
        }
        return;
      }
      if ('page' in target) {
        if (thread !== undefined) {
          await reply(link.chatId, deps.text('Use /topics in General to enable native chat topics.'), threadExtra(thread));
        } else if (target.page === -1) await enableTopics(link.chatId);
        else await showChats(link.chatId, target.page);
        return;
      }
      const chat = (await ownChats()).find(row => row.sessionId === target.sessionId);
      if (deps.link() !== link) return;
      if (!chat || target.thread !== thread || (thread !== undefined && topics.session(thread) !== chat.sessionId)) {
        await reply(link.chatId, deps.text('That chat cannot take messages from here.'), threadExtra(thread));
        return;
      }
      if (target.action === 'open' || target.action === 'write') {
        const native = thread ?? (topics.enabled() ? await topics.ensure(chat, true) : undefined);
        if (deps.link() !== link) return;
        if (native !== undefined && thread === undefined) {
          const detailed = deps.details();
          await reply(link.chatId, chatLabel(chat, target.number), { reply_markup: { inline_keyboard: [[{
            text: deps.text('Open topic'), url: `https://t.me/${link.botName.replace(/^@/, '')}/${native}`
          }]] } }, () => deps.link() === link && (!detailed || deps.details()));
        }
        await showChat(link.chatId, chat, target.number, target.action === 'write' && native === undefined, native);
      } else if (target.action === 'answer') {
        await showAnswer(link.chatId, chat, target.number, thread);
      } else {
        chatButtons.delete(id);
        await actOn(link.chatId, target.action, '/' + target.action, chat.sessionId, thread);
        const updated = (await ownChats()).find(row => row.sessionId === chat.sessionId);
        if (updated && deps.link() === link) await showChat(link.chatId, updated, target.number, false, thread);
      }
      return;
    }
    const target = query.data?.startsWith('deny:') ? buttons.get(query.data.slice(5)) : undefined;
    if (!target || target.thread !== thread || (thread !== undefined && topics.session(thread) !== target.sessionId)) {
      deps.log('telegram: a Deny button from an older message was pressed; nothing was answered');
      await answer(deps.text('Already answered.'));
      return;
    }
    if (deps.link() !== link || !alive) return;
    const result = await deps.deny(target.sessionId, target.cardId).catch(() => 'failed' as const);
    buttons.delete(query.data!.slice(5));
    deps.log(`telegram: Deny pressed for an approval in chat ${target.sessionId}: ${result}`);
    const said = result === 'denied' ? deps.text('Denied from Telegram at {0}.', [clock(deps.now())])
      : result === 'already' ? deps.text('Already answered.') : deps.text('Could not deny it. Open the chat in Chat On Steroids.');
    await answer(said);
    if (query.message) {
      await call('editMessageText', { chat_id: query.message.chat.id, message_id: query.message.message_id,
        text: `${query.message.text ?? ''}\n\n${said}`.trim(), reply_markup: { inline_keyboard: [] } }).catch(() => null);
    }
  }

  async function poll(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      let answer: TelegramReply;
      try {
        answer = await call('getUpdates', { offset, timeout: deps.mobile && topics.enabled() ? 20 : POLL_SECONDS, allowed_updates: ['message', 'callback_query'] }, signal);
      } catch (error) {
        if (signal.aborted) return;
        const wait = RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]!;
        if (failures === 1) deps.log(`telegram: could not reach Telegram (${error instanceof Error ? error.message : String(error)}); trying again`);
        await deps.sleep(wait, signal).catch(() => undefined);
        continue;
      }
      if (!answer.ok) {
        if (answer.error_code === 401 || answer.error_code === 404) {
          deps.log('telegram: Telegram refused the bot token; the bot stops until a new token is given');
          setState('token-refused');
          return;
        }
        if (answer.error_code === 409) {
          if (state !== 'conflict') deps.log('telegram: another app is reading this bot\'s messages (another computer?); trying again in a minute');
          setState('conflict');
          await deps.sleep(CONFLICT_RETRY_MS, signal).catch(() => undefined);
          continue;
        }
        const wait = answer.error_code === 429 ? floodDelay(answer.parameters?.retry_after) : RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]!;
        deps.log(`telegram: Telegram answered an error (${answer.error_code ?? 'no code'}); trying again`);
        await deps.sleep(wait, signal).catch(() => undefined);
        continue;
      }
      if (failures > 0) deps.log('telegram: reached Telegram again');
      failures = 0;
      if (state === 'conflict') setState(deps.link() ? 'linked' : pairing ? 'pairing' : 'off');
      const updates = Array.isArray(answer.result) ? answer.result as Update[] : [];
      for (const update of updates) {
        if (signal.aborted) return;
        if (update.update_id < offset) continue;
        offset = Math.max(offset, update.update_id + 1);
        try {
          if (update.message) await handleMessage(update.message);
          else if (update.callback_query) await handleButton(update.callback_query);
        } catch {
          deps.log('telegram: could not handle a message');
        }
      }
      if (!signal.aborted) {
        await syncTopics().catch(() => deps.log('telegram: topic synchronization failed'));
        if (!signal.aborted) void mirrorCompleted();
      }
      // Pairing ends with its code: polling then runs only for a linked bot.
      if (!deps.link() && pairing && deps.now() > pairing.until) {
        pairing = null;
        deps.log('telegram: the linking code ran out; the bot is not linked');
        setState('off');
        return;
      }
    }
  }

  function startLoop(): void {
    if (loop) return;
    const controller = new AbortController();
    loop = controller;
    void poll(controller.signal).finally(() => { if (loop === controller) loop = null; });
  }

  function stopLoop(): void {
    loop?.abort();
    loop = null;
  }

  return {
    view(): TelegramView {
      const link = deps.link();
      return { state, botName: link?.botName ?? botName, userName: link?.userName ?? null,
        ...(state === 'pairing' && pairing ? { code: pairing.code, codeUntil: pairing.until } : {}) };
    },
    /** At app start: a linked bot listens again. */
    start(): void {
      alive = true;
      if (deps.link()) { state = 'linked'; startLoop(); void mirrorCompleted(); }
    },
    stop: () => { alive = false; stopLoop(); },
    mirrorCompleted,
    disableTopics: () => topics.disable(),
    sessionChanged(ids: readonly string[]): void {
      if (!alive || !topics.enabled() || state !== 'linked') return;
      void syncTopics().catch(() => deps.log('telegram: topic synchronization failed'));
      void mirrorCompleted(ids);
    },
    /**
     * Checks a new token with Telegram and shows a code to link the account with. The caller has
     * saved the token; a token Telegram refuses throws a sentence for the window.
     */
    async connect(): Promise<TelegramView> {
      alive = true;
      let me: TelegramReply;
      try { me = await call('getMe', {}); } catch {
        throw new Error('Telegram could not be reached. Check the connection and try again.');
      }
      const bot = me.result as { username?: string; is_bot?: boolean } | undefined;
      if (!me.ok || !bot?.username) {
        deps.log('telegram: Telegram refused the bot token');
        throw new Error('Telegram does not accept this bot token. Copy it again from @BotFather.');
      }
      stopLoop();
      // Notices and buttons of the earlier bot are not this one's: Telegram numbers messages per chat,
      // so an id here could name a session of the old bot (CodeRabbit on #1990).
      buttons.clear();
      notices.clear();
      chatButtons.clear();
      writeAt = 0; floodUntil = 0;
      await deps.saveLink(null);
      botName = `@${bot.username}`;
      // Messages the bot got before this code was shown are not for it.
      try {
        const pending = await call('getUpdates', { offset: -1, timeout: 0 });
        const last = Array.isArray(pending.result) ? (pending.result as Update[]).at(-1) : undefined;
        offset = last ? last.update_id + 1 : 0;
      } catch { offset = 0; }
      pairing = { code: newCode(), until: deps.now() + PAIRING_MS };
      deps.log('telegram: the bot token works; waiting for /start with the code shown in Settings');
      state = 'pairing';
      deps.changed();
      startLoop();
      return this.view();
    },
    /** Forgets the link (the caller removes the token) and stops listening. */
    async disconnect(): Promise<void> {
      stopLoop();
      alive = false;
      pairing = null;
      buttons.clear();
      notices.clear();
      chatButtons.clear();
      writeAt = 0; floodUntil = 0;
      await deps.saveLink(null);
      botName = null;
      deps.log('telegram: disconnected');
      setState('off');
    },
    /**
     * One notification, with Deny under it for an approval (`cardId`). A notification about a chat
     * is remembered with it, so a reply acts on that chat. False when it did not go out.
     */
    async send(text: string, about?: { sessionId?: string; cardId?: string; details?: boolean; nativeText?: string }): Promise<boolean> {
      const link = deps.link();
      if (!link || !alive || about?.details && !deps.details()) return false;
      let thread: number | undefined;
      if (about?.sessionId && topics.enabled()) {
        const chat = (await ownChats()).find(row => row.sessionId === about.sessionId);
        if (chat) thread = await topics.ensure(chat).catch(() => undefined);
      }
      if (deps.link() !== link) return false;
      let markup: Record<string, unknown> = {};
      let id: string | null = null;
      if (about?.sessionId && about.cardId) {
        id = randomUUID();
        buttons.set(id, { sessionId: about.sessionId, cardId: about.cardId, thread });
        while (buttons.size > MAX_BUTTONS) buttons.delete(buttons.keys().next().value!);
        markup = { reply_markup: { inline_keyboard: [[{ text: deps.text('Deny'), callback_data: `deny:${id}` }]] } };
      }
      const notification = thread !== undefined && deps.transcript && about?.nativeText ? about.nativeText : text;
      const answer = await reply(link.chatId, notification, { ...markup, ...threadExtra(thread) }, () => deps.link() === link && (!about?.details || deps.details()) && (thread === undefined || topics.session(thread) === about?.sessionId));
      if (!answer?.ok && id) buttons.delete(id);
      if (thread !== undefined && about?.sessionId) await topics.forgetMissing(about.sessionId, thread, answer, link).catch(() => false);
      if (about?.sessionId && thread === undefined) remember(answer, about.sessionId);
      return !!answer?.ok;
    }
  };
}

const clock = (at: number): string => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
