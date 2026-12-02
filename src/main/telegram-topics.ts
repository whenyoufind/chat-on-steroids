import type { TelegramLink, TelegramReply } from './telegram.js';
import { createHash } from 'node:crypto';
import { mobileText, validMobileSelection, type MobileSelection, type MobileResult } from './telegram-mobile.js';
import { telegramMarkdown, splitTelegramPart } from './telegram-markdown.js';
import { matchesTopicMessage, type TopicRead } from './telegram-transcript.js';
import type { StatusChat } from './telegram-status.js';

type TopicChat = StatusChat & { sessionId: string; paused?: boolean };
type Draft = { projectId: string | null; submitted: boolean };
type MirrorReceipt = { end: number; id: string; hash: string; part: number; phase: 'ready' | 'inflight' };
type TranscriptReceipt = { origin: number; seq: number; keys?: string[]; format?: 'entities-v1'; hash: string; part: number; phase: 'ready' | 'inflight' };
export type DeliveryIssue = { origin: number; keys?: string[]; seq: number; part: number; reason: 'uncertain' | 'changed' | 'refused' | 'unavailable'; at: number };
type Transcript = { since: number; cursor: number; delivered: number[]; keys?: string[]; receipt?: TranscriptReceipt; issues?: DeliveryIssue[] };

type Binding = { sessionId: string; thread: number | null; number: number; name: string; answerThrough: number; lastAnswerId?: string; draft?: Draft; selection?: MobileSelection | null; lastInbound?: number; lastResult?: MobileResult | 'claimed'; panelId?: number; mirror?: MirrorReceipt; missing?: true; abandoned?: true; transcript?: Transcript; automation?: 'off' | 'goal' | 'loop' };
type TopicState = { scope: string; enabled: boolean; rows: Binding[]; since?: number; generalPanelId?: number; retiredThreads?: number[] };
type Store = { initial: unknown; save(state: TopicState): Promise<void> };
const scopeOf = (link: TelegramLink) => JSON.stringify([link.botName, link.userId, link.chatId, link.linkedAt]);
const validThread = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 1;
const natural = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const validKeys = (value: unknown): value is string[] => Array.isArray(value) && value.every(key => typeof key === 'string' && key.length > 0 && key.length <= 2048);
const limit = 8;
const TRANSCRIPT_PARTS_PER_PASS = 4;
const missingTopic = (answer: TelegramReply | null) => answer?.error_code === 400 &&
  /message thread not found|topic_id_invalid|topic not found/i.test(answer.description ?? '');

/** The recorder bounds message text; split without breaking UTF-16 surrogate pairs. */
export function topicAnswerParts(text: string): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest) {
    let end = Math.min(3900, rest.length);
    if (end < rest.length && /[\uD800-\uDBFF]$/u.test(rest.slice(0, end)) && /[\uDC00-\uDFFF]/u.test(rest[end]!)) end--;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return parts;
}

/** Preserve the bc59cdda binding/cursor ledger rather than creating duplicate remote topics. */
function migrateLegacy(raw: unknown): unknown {
  const old = raw as { owner?: unknown; enabled?: unknown; since?: unknown; bindings?: unknown } | null;
  if (!old || typeof old.owner !== 'string' || typeof old.enabled !== 'boolean' || !natural(old.since) || !Array.isArray(old.bindings)) return raw;
  try {
    const owner = JSON.parse(old.owner);
    if (!Array.isArray(owner) || owner.length !== 4 || !natural(owner[0]) || !natural(owner[1]) || typeof owner[2] !== 'string' || !natural(owner[3])) return raw;
    const rows = old.bindings.map((row, i) => {
      if (!row || typeof row.sessionId !== 'string' || typeof row.title !== 'string' ||
          !natural(row.since) || !natural(row.cursor) || !Array.isArray(row.delivered) || !row.delivered.every(natural) ||
          (row.threadId !== null && !validThread(row.threadId))) throw new Error('Invalid legacy topic');
      // Old partial receipts lack the certainty of an inflight receipt. Preserve their
      // known delivered prefix and do not silently repeat an uncertain message.
      const delivered = [...row.delivered];
      if (row.partial && natural(row.partial.origin)) delivered.push(row.partial.origin);
      return { sessionId: row.sessionId, thread: row.threadId, number: i + 1, name: row.title, answerThrough: row.since,
        transcript: { since: row.since, cursor: row.cursor, delivered } };
    });
    return { scope: JSON.stringify([owner[2], owner[0], owner[1], owner[3]]), enabled: old.enabled, since: old.since, rows };
  } catch { return raw; }
}

function readState(raw: unknown): TopicState | null {
  raw = migrateLegacy(raw);
  const state = raw as Partial<TopicState> | null;
  if (!state || typeof state.scope !== 'string' || typeof state.enabled !== 'boolean' || !Array.isArray(state.rows)) return null;
  if (state.since !== undefined && !natural(state.since)) return null;
  if (state.generalPanelId !== undefined && (!natural(state.generalPanelId) || state.generalPanelId === 0)) return null;
  if (state.retiredThreads !== undefined && (!Array.isArray(state.retiredThreads) || !state.retiredThreads.every(validThread))) return null;
  const sessions = new Set<string>(), threads = new Set<number>(), numbers = new Set<number>();
  const rows: Binding[] = [];
  for (const row of state.rows) {
    if (!row || typeof row.sessionId !== 'string' || !row.sessionId || typeof row.name !== 'string' ||
      !Number.isSafeInteger(row.number) || row.number < 1 || (row.thread !== null && !validThread(row.thread)) ||
      sessions.has(row.sessionId) || numbers.has(row.number) || (row.thread !== null && threads.has(row.thread))) return null;
    sessions.add(row.sessionId); numbers.add(row.number);
    if (row.thread !== null) threads.add(row.thread);
    if (row.draft && (typeof row.draft.submitted !== 'boolean' || (row.draft.projectId !== null && !/^[0-9a-f-]{36}$/.test(row.draft.projectId)))) return null;
    if (row.missing !== undefined && (row.missing !== true || row.thread !== null)) return null;
    if (row.abandoned !== undefined && (row.abandoned !== true || !row.draft || row.draft.submitted)) return null;
    if (row.automation !== undefined && !['off', 'goal', 'loop'].includes(row.automation)) return null;
    if (row.transcript !== undefined) {
      const t = row.transcript, r = t?.receipt;
      if (!t || !natural(t.since) || !natural(t.cursor) || !Array.isArray(t.delivered) || !t.delivered.every(natural) ||
          (t.keys !== undefined && !validKeys(t.keys)) ||
          (t.issues !== undefined && (!Array.isArray(t.issues) || !t.issues.every(issue => issue && natural(issue.origin) &&
            natural(issue.seq) && natural(issue.part) && natural(issue.at) && ['uncertain', 'changed', 'refused', 'unavailable'].includes(issue.reason) &&
            (issue.keys === undefined || validKeys(issue.keys))))) ||
          (r !== undefined && (!r || !natural(r.origin) || !natural(r.seq) || !natural(r.part) ||
            (r.keys !== undefined && !validKeys(r.keys)) || (r.format !== undefined && r.format !== 'entities-v1') || typeof r.hash !== 'string' || !['ready', 'inflight'].includes(r.phase)))) return null;
    }
    if (row.selection != null && !validMobileSelection(row.selection)) return null;
    if (row.lastInbound !== undefined && (!Number.isSafeInteger(row.lastInbound) || row.lastInbound <= 0)) return null;
    if (row.panelId !== undefined && (!Number.isSafeInteger(row.panelId) || row.panelId <= 0)) return null;
    if (row.mirror && (!Number.isFinite(row.mirror.end) || typeof row.mirror.id !== 'string' || typeof row.mirror.hash !== 'string' ||
      !Number.isSafeInteger(row.mirror.part) || row.mirror.part < 0 || !['ready', 'inflight'].includes(row.mirror.phase))) return null;
    rows.push({ ...row, answerThrough: Number.isFinite(row.answerThrough) && row.answerThrough >= 0 ? row.answerThrough : 0 });
  }
  return { scope: state.scope, enabled: state.enabled, rows, since: state.since, generalPanelId: state.generalPanelId, retiredThreads: state.retiredThreads };
}

/** Validate ownership without modifying or creating any remote topic. */
export function importedTopicLedgerMatches(raw: unknown, link: TelegramLink): boolean {
  return readState(raw)?.scope === scopeOf(link);
}

/** A single serialized writer. A pending creation is durable before the HTTP request:
 * Telegram has no idempotency key or list-topics endpoint, so an ambiguous response
 * must not cause another topic to be created automatically. */
export function createTelegramTopics(deps: {
  store?: Store;
  link(): TelegramLink | null;
  api(method: string, params: Record<string, unknown>, link: TelegramLink, guard?: () => boolean): Promise<TelegramReply>;
  details(): boolean;
  anonymous(number: number): string;
  log(line: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
  onCreated?(chat: TopicChat, thread: number): Promise<number | undefined>;
  onPanelSaved?(thread: number, panelId: number): Promise<void>;
}) {
  let state = readState(deps.store?.initial);
  const unreadable = deps.store?.initial != null && !state;
  if (unreadable) deps.log('telegram: saved topic bindings are unreadable; refusing to replace them');
  let tail = Promise.resolve();
  let suspended = false;
  let disableEpoch = 0;
  let retryAt = 0;
  let lastMirrorSendAt = -Infinity;
  let transcriptRetryAt = 0, transportFailures = 0;
  let cacheLink = deps.link();
  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const linked = deps.link();
    const result = tail.then(() => {
      if (deps.link() !== linked) throw new Error('Telegram link changed');
      return fn();
    });
    tail = result.then(() => undefined, () => undefined);
    return result;
  }
  function current(link = deps.link()) {
    const actual = deps.link();
    if (cacheLink !== actual) {
      cacheLink = actual;
      retryAt = 0; transcriptRetryAt = 0; transportFailures = 0; lastMirrorSendAt = -Infinity;
    }
    return link && link === actual && state?.scope === scopeOf(link) ? state : null;
  }
  async function save(next: TopicState, link: TelegramLink) {
    if (!deps.store || deps.link() !== link) throw new Error('Telegram link changed');
    await deps.store.save(next);
    if (deps.link() !== link) throw new Error('Telegram link changed');
    state = next;
  }
  function title(chat: TopicChat, number: number, hasIssues = false) {
    const status = chat.approval ? '🟡' : chat.working || chat.held ? '🟢' : chat.paused ? '⏸' : '⚪';
    const name = deps.details() ? mobileText(chat.title).replace(/\s+/g, ' ').trim() : '';
    return `${status} ${hasIssues && deps.details() ? '⚠ ' : ''}${name || deps.anonymous(number)}`.slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '');
  }
  async function request(method: string, params: Record<string, unknown>, link: TelegramLink, guard?: () => boolean) {
    if (deps.link() !== link || deps.now() < retryAt) return null;
    try {
      const answer = await deps.api(method, params, link, guard);
      if (answer.error_code === 429) {
        const seconds = answer.parameters?.retry_after;
        retryAt = deps.now() + 1000 * (typeof seconds === 'number' && Number.isFinite(seconds) ? Math.max(1, Math.min(3600, seconds)) : 30);
      }
      return answer;
    } catch { return null; }
  }
  // A definite deletion is not an ambiguous create. Keep all admission/model identity, retire
  // the old thread and panel, and leave interrupted finals available through Last answer.
  async function markMissing(active: TopicState, row: Binding, link: TelegramLink) {
    const next: Binding = { ...row, thread: null, missing: true };
    delete next.panelId;
    if (row.mirror) {
      next.answerThrough = Math.max(row.answerThrough, row.mirror.end);
      next.lastAnswerId = row.mirror.id;
      delete next.mirror;
    }
    await save({ ...active, retiredThreads: [...new Set([...(active.retiredThreads ?? []), ...(row.thread === null ? [] : [row.thread])])],
      rows: active.rows.map(item => item === row ? next : item) }, link);
  }
  async function ensure(chat: TopicChat, link: TelegramLink, draft?: Draft, recover = false, allowed = () => true): Promise<number | undefined> {
    const active = current(link);
    if (suspended || !active?.enabled || deps.link() !== link || !allowed() || chat.own === false || chat.available === false) return;
    const old = active.rows.find(row => row.sessionId === chat.sessionId);
    if (old?.abandoned || old?.thread === null && (!old.missing || !recover)) return;
    if (old && old.thread !== null) {
      if (old.draft && !draft) {
        const updated = { ...old }; delete updated.draft;
        await save({ ...active, rows: active.rows.map(row => row === old ? updated : row) }, link);
        return ensure(chat, link, undefined, recover);
      }
      const detailed = deps.details();
      const name = title(chat, old.number, !!old.transcript?.issues?.length);
      if (recover || old.name !== name) {
        const answer = await request('editForumTopic', { chat_id: link.chatId, message_thread_id: old.thread, name }, link, () => !suspended && (!detailed || deps.details()));
        if (answer?.ok || (answer?.error_code === 400 && /TOPIC_NOT_MODIFIED|not modified/i.test(answer.description ?? ''))) {
          await save({ ...active, rows: active.rows.map(row => row === old ? { ...row, name } : row) }, link);
        } else if (missingTopic(answer)) {
          await markMissing(active, old, link);
          return recover ? ensure(chat, link, draft, true) : undefined;
        } else if (recover) return;
      }
      return old.thread;
    }
    if (deps.now() < retryAt) return;
    const number = old?.number ?? active.rows.reduce((max, row) => Math.max(max, row.number), 0) + 1;
    const detailed = deps.details();
    const pending: Binding = { ...(old ?? {}), sessionId: chat.sessionId, thread: null, number,
      name: title(chat, number), answerThrough: old?.answerThrough ?? Math.max(chat.completedEnd ?? 0, deps.now()),
      transcript: old?.transcript ?? { since: active.since ?? deps.now(), cursor: 0, delivered: [] } };
    delete pending.missing; // durable create intent, including on recreation
    if (draft) pending.draft = draft; else delete pending.draft;
    const next = { ...active, rows: old ? active.rows.map(row => row === old ? pending : row) : [...active.rows, pending] };
    await save(next, link);
    const answer = await request('createForumTopic', { chat_id: link.chatId, name: pending.name }, link, () => !suspended && allowed() && (!detailed || deps.details()));
    const thread = (answer?.result as { message_thread_id?: unknown } | undefined)?.message_thread_id;
    if (answer?.ok && validThread(thread) && !active.retiredThreads?.includes(thread) && !active.rows.some(row => row.thread === thread)) {
      await save({ ...next, rows: next.rows.map(row => row === pending ? { ...pending, thread } : row) }, link);
      if (!draft && deps.onCreated) {
        const panelId = await deps.onCreated(chat, thread).catch(() => undefined);
        if (panelId !== undefined && deps.link() === link) {
          const saved = current(link)!;
          await save({ ...saved, rows: saved.rows.map(row => row.thread === thread ? { ...row, panelId } : row) }, link);
          await deps.onPanelSaved?.(thread, panelId).catch(() => undefined);
        }
      }
      return thread;
    }
    // Explicit client errors mean nothing was created. Network/5xx/malformed success is ambiguous.
    if (answer && !answer.ok && [400, 401, 403, 404, 429].includes(answer.error_code ?? 0)) {
      await save(active, link);
      deps.log(`telegram: topic creation refused (${answer.error_code}); use /topics to retry`);
    } else deps.log('telegram: topic creation outcome unknown; automatic duplicate creation blocked');
  }
  return {
    enabled: () => !suspended && !!current()?.enabled,
    activationSince: () => !suspended && current()?.enabled ? current()?.since : undefined,
    binding(thread: number): Binding | undefined {
      const row = !suspended && current()?.enabled ? current()?.rows.find(row => row.thread === thread && !row.abandoned) : undefined;
      return row ? structuredClone(row) : undefined;
    },
    generalPanel: () => !suspended && current()?.enabled ? current()?.generalPanelId : undefined,
    recordGeneralPanel: (panelId: number) => serialize(async () => {
      const link = deps.link(), active = current(link);
      if (!link || suspended || !active?.enabled || !natural(panelId) || !panelId || active.generalPanelId === panelId) return;
      await save({ ...active, generalPanelId: panelId }, link);
    }),
    ackIssue: (thread: number, origin: number, part: number) => serialize(async () => {
      const link = deps.link(), active = current(link);
      const row = active?.rows.find(item => item.thread === thread && !item.abandoned);
      if (!link || suspended || !active?.enabled || !deps.details() || !row?.transcript?.issues) return false;
      const issues = row.transcript.issues.filter(issue => issue.origin !== origin || issue.part !== part);
      if (issues.length === row.transcript.issues.length) return false;
      await save({ ...active, rows: active.rows.map(item => item === row ? { ...row, transcript: { ...row.transcript!, issues } } : item) }, link);
      return true;
    }),
    recordPanel: (thread: number, panelId: number) => serialize(async () => {
      const link = deps.link(), active = current(link);
      if (!link || suspended || !active?.enabled || !Number.isSafeInteger(panelId) || panelId <= 0) return;
      const row = active.rows.find(item => item.thread === thread && !item.abandoned);
      if (row && row.panelId !== panelId) await save({ ...active, rows: active.rows.map(item => item === row ? { ...row, panelId } : item) }, link);
    }),
    pending: () => !suspended && current()?.enabled ? current()!.rows.filter(row => row.draft && !row.abandoned).map(row => structuredClone(row)) : [],
    recoverDraft: (id: string, label: string) => serialize(async () => {
      const link = deps.link(), row = current(link)?.rows.find(item => item.sessionId === id);
      if (!link || !row?.draft || row.abandoned) return;
      return ensure({ sessionId: id, title: label, working: false, approval: false, automation: null }, link, row.draft, true);
    }),
    abandonDraft: (id: string) => serialize(async () => {
      const link = deps.link(), active = current(link), row = active?.rows.find(item => item.sessionId === id);
      // Only a draft which never claimed a first input may be abandoned. Keep its reservation
      // as a tombstone; a delayed create response or stale button cannot resurrect it.
      if (!link || suspended || !active?.enabled || !row?.draft || row.draft.submitted || row.abandoned) return false;
      await save({ ...active, rows: active.rows.map(item => item === row ? { ...row, abandoned: true } : item) }, link);
      return true;
    }),
    createDraft: (id: string, projectId: string | null, title: string, allowed = () => true) => serialize(async () => {
      const link = deps.link(), active = current(link);
      if (!link || suspended || !active?.enabled || !allowed()) return;
      const prior = active.rows.find(row => row.sessionId === id);
      if (prior) return prior.abandoned ? undefined : prior.thread ?? undefined;
      if (active.rows.filter(row => row.draft && !row.abandoned && !row.draft.submitted).length >= 20) return;
      return ensure({ sessionId: id, title, working: false, approval: false, automation: null }, link, { projectId, submitted: false }, false, allowed);
    }),
    /** The linked human already created this private topic in Telegram.
     * Reserve its identity without another createForumTopic or browser send. */
    adoptDraft: (id: string, thread: number, label: string, expectedLink: TelegramLink, allowed: () => boolean) => serialize(async () => {
      const link = deps.link(), active = current(link);
      if (link !== expectedLink || suspended || !active?.enabled || !validThread(thread) || !allowed() ||
          active.retiredThreads?.includes(thread)) return false;
      const prior = active.rows.find(row => row.thread === thread || row.sessionId === id);
      if (prior) return prior.thread === thread && prior.sessionId === id && !prior.abandoned;
      if (active.rows.filter(row => row.draft && !row.abandoned && !row.draft.submitted).length >= 20) return false;
      const number = active.rows.reduce((max, row) => Math.max(max, row.number), 0) + 1;
      const now = deps.now();
      const row: Binding = { sessionId: id, thread, number, name: title({ sessionId: id, title: label, working: false, approval: false, automation: null }, number),
        answerThrough: now, draft: { projectId: null, submitted: false },
        transcript: { since: active.since ?? now, cursor: 0, delivered: [] } };
      await save({ ...active, rows: [...active.rows, row] }, link);
      return true;
    }),
    selectDraftProject: (thread: number, projectId: string | null, expectedSession: string, allowed: () => boolean) => serialize(async () => {
      const link = deps.link(), active = current(link), row = active?.rows.find(item => item.thread === thread && !item.abandoned);
      if (!link || suspended || !active?.enabled || row?.sessionId !== expectedSession || !row.draft || row.draft.submitted || !allowed()) return false;
      await save({ ...active, rows: active.rows.map(item => item === row ? { ...row, draft: { projectId, submitted: false } } : item) }, link);
      return true;
    }),
    select: (thread: number, selection: MobileSelection | null) => serialize(async () => {
      const link = deps.link(), active = current(link);
      const row = active?.rows.find(item => item.thread === thread && !item.abandoned);
      if (!link || suspended || !active?.enabled || !row) return false;
      await save({ ...active, rows: active.rows.map(item => item === row ? { ...item, selection } : item) }, link);
      return true;
    }),
    selectAutomation: (thread: number, automation: 'off' | 'goal' | 'loop') => serialize(async () => {
      const link = deps.link(), active = current(link), row = active?.rows.find(item => item.thread === thread && !item.abandoned);
      if (!link || suspended || !active?.enabled || !row?.draft || row.draft.submitted) return false;
      await save({ ...active, rows: active.rows.map(item => item === row ? { ...row, automation } : item) }, link);
      return true;
    }),
    claim: (thread: number, messageId: number, opening: boolean) => serialize(async () => {
      const link = deps.link(), active = current(link), row = active?.rows.find(item => item.thread === thread && !item.abandoned);
      if (!link || suspended || !active?.enabled || !row || !Number.isSafeInteger(messageId) || messageId <= 0) return 'invalid' as const;
      if (messageId <= (row.lastInbound ?? 0)) return 'duplicate' as const;
      if (opening && (!row.draft || row.draft.submitted)) return 'opening' as const;
      const next: Binding = { ...row, lastInbound: messageId, lastResult: 'claimed',
        ...(opening && row.draft ? { draft: { ...row.draft, submitted: true } } : {}) };
      await save({ ...active, rows: active.rows.map(item => item === row ? next : item) }, link);
      return 'ok' as const;
    }),
    finishClaim: (thread: number, messageId: number, result: MobileResult, release: boolean) => serialize(async () => {
      const link = deps.link(), active = current(link), row = active?.rows.find(item => item.thread === thread && !item.abandoned);
      if (!link || !active?.enabled || !row || row.lastInbound !== messageId) return;
      await save({ ...active, rows: active.rows.map(item => item === row ? { ...row, lastResult: result,
        ...(release && row.draft ? { draft: { ...row.draft, submitted: false } } : {}) } : item) }, link);
    }),
    session(thread: number): string | undefined {
      return !suspended && current()?.enabled ? current()?.rows.find(row => row.thread === thread && !row.abandoned)?.sessionId : undefined;
    },
    thread(sessionId: string): number | undefined {
      const row = !suspended && current()?.enabled ? current()?.rows.find(row => row.sessionId === sessionId && !row.abandoned) : undefined;
      return row?.thread ?? undefined;
    },
    /** Retire only a definitely missing thread; keep its session and durable receipts. */
    forgetMissing: (sessionId: string, thread: number, answer: TelegramReply | null, expectedLink?: TelegramLink) => serialize(async () => {
      if (!missingTopic(answer)) return false;
      const link = deps.link(), active = current(link);
      const row = active?.rows.find(row => row.sessionId === sessionId && row.thread === thread);
      if (!link || expectedLink && link !== expectedLink || !active?.enabled || !row) return false;
      await markMissing(active, row, link);
      return true;
    }),
    mirror: (chat: TopicChat, read: (id: string, end: number) => Promise<{ id: string; text: string } | null>) => serialize(async () => {
      const link = deps.link(), active = current(link);
      let row = active?.rows.find(item => item.sessionId === chat.sessionId);
      const end = chat.completedEnd ?? 0;
      if (!link || suspended || !active?.enabled || !row || row.thread === null || chat.own === false || chat.available === false ||
          end <= row.answerThrough || deps.now() < retryAt) return;
      const thread = row.thread;
      // All mutations share this writer. Persist each exact part before the HTTP call and
      // advance only on a Telegram success receipt. A definitive 429 is safe to retry.
      async function change(patch: Partial<Binding>, clear = false) {
        const previous = current(link)!;
        const updated: Binding = { ...row!, ...patch };
        if (clear) delete updated.mirror;
        await save({ ...previous, rows: previous.rows.map(item => item.sessionId === updated.sessionId ? updated : item) }, link!);
        row = updated;
      }
      if (row.mirror?.phase === 'inflight') {
        // A crash between Send and its receipt is ambiguous; do not replay this answer.
        await change({ answerThrough: row.mirror.end, lastAnswerId: row.mirror.id }, true);
        deps.log('telegram: answer mirror incomplete; use /answer to retrieve it again');
        if (end <= row.answerThrough) return;
      }
      if (!deps.details()) { await change({ answerThrough: end }, true); return; }
      const answer = await read(chat.sessionId, end);
      if (!answer || deps.link() !== link || !deps.details()) return;
      const id = answer.id;
      if (id === row.lastAnswerId) { await change({ answerThrough: end }, true); return; }
      const content = mobileText(answer.text);
      const hash = createHash('sha256').update(content).digest('hex');
      const parts = topicAnswerParts(content);
      const existing = row.mirror;
      if (existing && existing.end === end && (existing.id !== id || existing.hash !== hash || existing.part > parts.length)) {
        await change({ answerThrough: end, lastAnswerId: id }, true);
        deps.log('telegram: answer changed during delivery; use /answer to retrieve it again');
        return;
      }
      const start = existing?.end === end ? existing.part : 0;
      for (let i = start; i < parts.length; i++) {
        const delay = 1100 - (deps.now() - lastMirrorSendAt);
        if (delay > 0) await deps.sleep(delay);
        if (suspended || deps.link() !== link || !deps.details()) return;
        const receipt: MirrorReceipt = { end, id, hash, part: i, phase: 'inflight' };
        await change({ mirror: receipt });
        lastMirrorSendAt = deps.now();
        const sent = await request('sendMessage', { chat_id: link.chatId, message_thread_id: thread, text: parts[i]!, disable_notification: true }, link, () => !suspended && deps.details());
        if (deps.link() !== link) return;
        if (sent?.ok) {
          await change({ mirror: { ...receipt, part: i + 1, phase: 'ready' } });
        } else if (sent?.error_code === 429) {
          await change({ mirror: { ...receipt, phase: 'ready' } });
          return;
        } else {
          if (missingTopic(sent)) {
            const previous = current(link)!;
            await markMissing(previous, row!, link);
          } else await change({ answerThrough: end, lastAnswerId: id }, true);
          deps.log('telegram: answer mirror incomplete; use /answer to retrieve it again');
          return;
        }
      }
      await change({ answerThrough: end, lastAnswerId: id }, true);
    }),
    /** Reads happen independently; the durable writer commits bounded batches. */
    mirrorTranscript: async (chat: TopicChat, read: TopicRead): Promise<boolean> => {
      const link = deps.link(), snapshot = current(link);
      const original = snapshot?.rows.find(item => item.sessionId === chat.sessionId);
      const epoch = disableEpoch;
      if (!link || suspended || !snapshot?.enabled || !original || original.thread === null ||
          chat.own === false || chat.available === false || deps.now() < Math.max(retryAt, transcriptRetryAt)) return false;
      const thread = original.thread;
      const initial = original.transcript ?? { since: Math.max(original.answerThrough + 1, snapshot.since ?? 0, (original.mirror?.end ?? 0) + 1), cursor: 0, delivered: [] };
      // Upgrade the old origin-only ledger from retained message identities. No history is sent.
      const learned = new Set<string>();
      if (!initial.keys && initial.delivered.length) {
        const origins = new Set(initial.delivered);
        let from = 1;
        while (from <= initial.cursor && deps.link() === link && epoch === disableEpoch) {
          const page = await read(chat.sessionId, from, Infinity);
          if (!page.length) break;
          for (const event of page) if (origins.has(event.origin)) for (const key of event.keys ?? []) learned.add(key);
          const next = Math.max(...page.map(event => event.seq)) + 1;
          if (next <= from || page.length < 128) break;
          from = next;
        }
      }
      const events = (await read(chat.sessionId, initial.cursor + 1, initial.since)).sort((a, b) => a.seq - b.seq);
      // A revision can move the receipt outside the next sequence page. Find its exact
      // retained message without consuming or skipping unrelated sequence positions.
      const pendingOutside = initial.receipt && !events.some(event => matchesTopicMessage(initial.receipt!, event))
        ? (await read(chat.sessionId, initial.cursor + 1, initial.since, initial.receipt)).find(event => matchesTopicMessage(initial.receipt!, event))
        : undefined;
      if (deps.link() !== link || epoch !== disableEpoch) return false;
      return serialize(async () => {
        const active = current(link);
        let row = active?.rows.find(item => item.sessionId === chat.sessionId);
        if (!active?.enabled || suspended || epoch !== disableEpoch || row?.thread !== thread || deps.now() < Math.max(retryAt, transcriptRetryAt)) return false;
        let t = row.transcript ?? initial;
        if (t.cursor !== initial.cursor || t.since !== initial.since || t.receipt !== initial.receipt) return true;
        const change = async (next: Transcript) => {
          const previous = current(link)!;
          const updated = { ...row!, transcript: next };
          await save({ ...previous, rows: previous.rows.map(item => item.sessionId === updated.sessionId ? updated : item) }, link);
          row = updated; t = next;
        };
        const delivered = new Set(t.delivered), keys = new Set(t.keys ?? learned);
        const remember = (origin: number, aliases?: string[]) => {
          delivered.add(origin);
          for (const key of aliases ?? []) keys.add(key);
        };
        const ledger = () => ({ delivered: [...delivered], keys: [...keys] });
        const issue = (receipt: Pick<TranscriptReceipt, 'origin' | 'seq' | 'keys' | 'part'>, reason: DeliveryIssue['reason']) => {
          const prior = t.issues ?? [];
          if (prior.some(item => item.origin === receipt.origin && item.part === receipt.part)) return prior;
          return [...prior, { origin: receipt.origin, seq: receipt.seq, keys: receipt.keys, part: receipt.part, reason, at: deps.now() }];
        };
        if (!t.keys) await change({ ...t, ...ledger() });
        if (t.receipt?.phase === 'inflight') {
          // Exactly this part may have reached Telegram before the crash. Never replay it;
          // the next, not yet attempted part can still be delivered.
          await change({ ...t, issues: issue(t.receipt, 'uncertain'), receipt: { ...t.receipt, phase: 'ready', part: t.receipt.part + 1 } });
          deps.log('telegram: transcript delivery uncertain; use /history');
        }
        const matches = matchesTopicMessage;
        const pending = t.receipt && (events.find(event => matches(t.receipt!, event)) ?? pendingOutside);
        if (t.receipt && !pending) {
          remember(t.receipt.origin, t.receipt.keys);
          await change({ ...t, ...ledger(), issues: issue(t.receipt, 'changed'), receipt: undefined });
          deps.log('telegram: transcript changed during delivery; use /history');
        }
        // A canonical revision can move the partially delivered answer after later events.
        // Finish that receipt first, but do not advance the sequence cursor over those events.
        const ordered = pending && events[0] !== pending ? [pending, ...events] : events;
        let sent = 0;
        for (let index = 0; index < ordered.length; index++) {
          const event = ordered[index]!;
          const advance = ordered === events || index !== 0;
          const cursor = advance ? event.seq : t.cursor;
          if (suspended || deps.link() !== link || epoch !== disableEpoch || deps.now() < retryAt) return false;
          if (advance && event.seq <= t.cursor) continue;
          if (event.kind === 'skip' || (!event.text && !event.incomplete) || event.time < t.since || delivered.has(event.origin) || event.keys?.some(key => keys.has(key)) || !deps.details()) {
            if (event.kind !== 'skip' && event.text) remember(event.origin, event.keys);
            if (t.receipt && matches(t.receipt, event)) {
              remember(t.receipt.origin, t.receipt.keys);
              // The receipt was already eligible: a withdrawal may now carry an older authored time.
              const withdrawn = (event.kind === 'skip' || !event.text) && deps.details();
              await change({ ...t, ...ledger(), cursor, ...(withdrawn ? { issues: issue(t.receipt, 'changed') } : {}), receipt: undefined });
            } else t = { ...t, ...ledger(), cursor };
            continue;
          }
          if (event.incomplete) {
            const receipt = t.receipt && matches(t.receipt, event) ? t.receipt : { origin: event.origin, seq: event.seq, keys: event.keys, part: 0 };
            remember(receipt.origin, receipt.keys);
            remember(event.origin, event.keys);
            await change({ ...t, ...ledger(), cursor, issues: issue(receipt, 'unavailable'), receipt: undefined });
            continue;
          }
          const content = mobileText(event.kind === 'user' ? 'CoS: ' + event.text : event.text!);
          const hash = createHash('sha256').update(content).digest('hex');
          const previous = t.receipt;
          const same = previous && matches(previous, event);
          // Old receipts used literal Markdown. Never change chunk boundaries midway through an upgrade.
          const format = same && previous.hash === hash ? previous.format : 'entities-v1';
          const formatted = format && event.kind === 'assistant' ? telegramMarkdown(content.trim()) : { text: content.trim() };
          const safe = mobileText(formatted.text);
          const parts = splitTelegramPart(safe === formatted.text ? formatted : { text: safe });
          const start = same && previous.hash === hash ? previous.part : 0;
          if (previous && (!same || previous.hash !== hash || start > parts.length)) {
            remember(previous.origin, previous.keys);
            await change({ ...t, ...ledger(), issues: issue(previous, 'changed'), receipt: undefined });
            if (same) {
              remember(event.origin, event.keys);
              t = { ...t, ...ledger(), cursor }; continue;
            }
          }
          for (let i = start; i < parts.length; i++) {
            if (sent >= TRANSCRIPT_PARTS_PER_PASS) {
              if (t !== row!.transcript) await change(t);
              return true;
            }
            if (suspended || !deps.details() || deps.link() !== link || epoch !== disableEpoch) return false;
            const receipt: TranscriptReceipt = { origin: event.origin, seq: event.seq, keys: event.keys, format, hash, part: i, phase: 'inflight' };
            await change({ ...t, receipt });
            const params = { chat_id: link.chatId, message_thread_id: thread, ...parts[i]!, disable_notification: true, link_preview_options: { is_disabled: true } };
            const guard = () => !suspended && epoch === disableEpoch && deps.details() && !!current(link)?.enabled;
            let result = await request('sendMessage', params, link, guard);
            // A definite invalid-entity refusal is safe to retry as plain text. No raw HTML.
            if (result?.error_code === 400 && parts[i]!.entities && /entit|parse/i.test(result.description ?? '') && guard()) {
              const { entities: _entities, ...plain } = params;
              result = await request('sendMessage', plain, link, guard);
            }
            if (deps.link() !== link) return false;
            sent++;
            if (result?.ok) {
              transcriptRetryAt = 0; transportFailures = 0;
              await change({ ...t, receipt: { ...receipt, part: i + 1, phase: 'ready' } });
            } else if (result?.error_code === 429) {
              await change({ ...t, receipt: { ...receipt, phase: 'ready' } });
              return false;
            } else if (missingTopic(result)) {
              await change({ ...t, receipt: { ...receipt, phase: 'ready' } });
              await markMissing(current(link)!, row!, link);
              return false;
            } else if (result?.description === 'local authorization changed' || result?.error_code === 401 || result?.error_code === 403) {
              // A local fence or an explicit authorization refusal never delivered this part.
              await change({ ...t, receipt: { ...receipt, phase: 'ready' } });
              return false;
            } else {
              // Persist the exact unresolved fragment before advancing. After a network
              // failure, leave the rest untouched until the next synchronization.
              const uncertain = !result || (result.error_code ?? 500) >= 500;
              await change({ ...t, issues: issue(receipt, uncertain ? 'uncertain' : 'refused'), receipt: { ...receipt, part: i + 1, phase: 'ready' } });
              deps.log('telegram: transcript delivery uncertain; use /recovery');
              if (uncertain) {
                transcriptRetryAt = deps.now() + Math.min(20_000, 1000 * 2 ** Math.min(++transportFailures, 5));
                return false;
              }
            }
          }
          remember(event.origin, event.keys);
          await change({ ...t, ...ledger(), cursor, receipt: undefined });
        }
        if (t !== row!.transcript && deps.link() === link) await change(t);
        return events.length >= 128 && t.cursor > initial.cursor;
      });
    },
    activate: () => {
      const epoch = disableEpoch;
      return serialize(async () => {
        const link = deps.link();
        if (!link || !deps.store || unreadable) return false;
        current(link);
        const answer = await request('setMySettings', { has_topics_enabled: true, has_topic_sidebar: true, callback_query_mode: 'default' }, link);
        // Older API deployments can still use topics enabled via BotFather.
        if (!answer?.ok) {
          const me = await request('getMe', {}, link);
          if (!me?.ok || !(me.result as { has_topics_enabled?: boolean } | undefined)?.has_topics_enabled) return false;
        }
        if (epoch !== disableEpoch) return false;
        const previous = current(link);
        const since = previous?.enabled && !suspended ? previous.since ?? deps.now() : deps.now();
        await save({ scope: scopeOf(link), enabled: true, since, generalPanelId: previous?.generalPanelId, retiredThreads: previous?.retiredThreads, rows: (previous?.rows ?? []).map(row =>
          previous?.enabled && !suspended ? row : { ...row, mirror: undefined, answerThrough: Math.max(row.answerThrough, since),
            transcript: { since, cursor: row.transcript?.cursor ?? 0, delivered: row.transcript?.delivered ?? [], keys: row.transcript?.keys, issues: row.transcript?.receipt && (row.transcript.receipt.part > 0 || row.transcript.receipt.phase === 'inflight')
              ? [...(row.transcript.issues ?? []), { origin: row.transcript.receipt.origin, seq: row.transcript.receipt.seq,
                keys: row.transcript.receipt.keys, part: row.transcript.receipt.part,
                reason: row.transcript.receipt.phase === 'inflight' ? 'uncertain' as const : 'changed' as const, at: deps.now() }]
              : row.transcript?.issues } }) }, link);
        if (epoch !== disableEpoch) return false;
        suspended = false;
        return true;
      });
    },
    disable: () => {
      disableEpoch++;
      suspended = true;
      return serialize(async () => {
        const link = deps.link(), active = current(link);
        if (link && active) await save({ ...active, enabled: false }, link);
      });
    },
    ensure: (chat: TopicChat, recover = false) => serialize(async () => {
      const link = deps.link();
      return link ? ensure(chat, link, undefined, recover) : undefined;
    }),
    sync: async (chats: TopicChat[], all = false) => {
      const link = deps.link(), epoch = disableEpoch;
      const eligible = () => !!link && !suspended && epoch === disableEpoch && !!current(link)?.enabled && deps.now() >= retryAt;
      if (!link || !eligible()) return;
      let changes = 0;
      if (!deps.details()) {
        for (const candidate of current(link)!.rows) {
          if (changes >= limit || !eligible() || deps.details()) break;
          if (candidate.thread === null || chats.some(chat => chat.sessionId === candidate.sessionId)) continue;
          const changed = await serialize(async () => {
            if (!eligible() || deps.details()) return false;
            const active = current(link)!;
            const row = active.rows.find(item => item.sessionId === candidate.sessionId);
            if (!row || row.thread === null) return false;
            const anonymous = title({ sessionId: row.sessionId, title: '', working: false, approval: false, automation: null }, row.number);
            if (row.name === anonymous) return false;
            const result = await request('editForumTopic', { chat_id: link.chatId, message_thread_id: row.thread, name: anonymous }, link);
            if (result?.ok || result?.error_code === 400 && /not modified/i.test(result.description ?? '')) {
              await save({ ...active, rows: active.rows.map(item => item === row ? { ...item, name: anonymous } : item) }, link);
            } else if (missingTopic(result)) await markMissing(active, row, link);
            return true;
          });
          if (changed) changes++;
        }
      }
      // Release the writer between topics. A pending rename must not hold up the whole transcript.
      const existing = new Set(current(link)?.rows.map(row => row.sessionId));
      const ordered = [...chats].sort((a, b) => Number(existing.has(b.sessionId)) - Number(existing.has(a.sessionId)));
      for (const chat of ordered) {
        if (!eligible() || changes >= limit) break;
        // The cheap check avoids queuing no-op title refreshes ahead of actual messages.
        const needsSync = () => {
          const active = current(link), old = active?.rows.find(row => row.sessionId === chat.sessionId);
          return old ? old.thread !== null && (!!old.draft || old.name !== title(chat, old.number, !!old.transcript?.issues?.length)) :
            all || chat.working || chat.held || chat.approval || chat.automation || chat.paused || (chat.startedAt ?? 0) >= (active?.since ?? Infinity);
        };
        if (!needsSync()) continue;
        const changed = await serialize(async () => {
          if (!eligible() || !needsSync()) return false;
          await ensure(chat, link);
          return true;
        });
        if (changed) changes++;
      }
    }
  };
}
