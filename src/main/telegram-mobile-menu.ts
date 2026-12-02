import { randomUUID } from 'node:crypto';
import type { ReasoningEffort } from '../shared/session.js';
import type { ChatAction, TelegramLink, TelegramReply, TelegramText } from './telegram.js';
import { topicAnswerParts, type createTelegramTopics } from './telegram-topics.js';
import type { StatusChat } from './telegram-status.js';
import { mobileText, selectionAvailable, type MobileBackend, type MobileSelection, type MobileWorker } from './telegram-mobile.js';

type Chat = StatusChat & { sessionId: string; paused?: boolean };
type Button = { text: string; callback_data: string } | { text: string; url: string };
export const MOBILE_PAGES = ['home', 'projects', 'draftProjects', 'models', 'plan', 'nav', 'answer', 'files', 'history', 'activity', 'recovery', 'workers', 'automation'] as const;
type Page = typeof MOBILE_PAGES[number];
export type MobileAction = { kind: Page; page?: number; before?: number; trail?: number[] } |
  { kind: 'open'; sessionId: string } | { kind: 'abandon'; sessionId: string } | { kind: 'new'; projectId: string | null } | { kind: 'draftProject'; projectId: string | null; sessionId: string } | { kind: 'efforts'; model: string } |
  { kind: 'select'; selection: MobileSelection | null } | { kind: 'control'; action: ChatAction; turnId?: string } |
  { kind: 'setAutomation'; mode: 'off' | 'goal' | 'loop' } | { kind: 'stopWorker'; worker: MobileWorker } | { kind: 'messageWorker'; worker: MobileWorker } |
  { kind: 'image'; assetId: string } | { kind: 'export' } | { kind: 'exportHistory' } | { kind: 'recover' | 'ackRecovery' | 'exportRecovery'; origin: number; part: number; page?: number };

const EFFORT_NAMES: Record<ReasoningEffort, TelegramText> = { none: 'Instant', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra', pro: 'Pro' };
const PAGE_SIZE = 8;
const automationLabel = { off: 'Off', goal: 'Goal', loop: 'Loop' } as const;
const safeLabel = (text: string) => mobileText(text).replace(/\s+/g, ' ').trim().slice(0, 60).replace(/[\uD800-\uDBFF]$/u, '');

export function createMobileMenu(deps: {
  backend: MobileBackend;
  topics: ReturnType<typeof createTelegramTopics>;
  link(): TelegramLink | null;
  details(): boolean;
  text(source: TelegramText, values?: readonly (string | number)[]): string;
  chats(): Promise<Chat[]>;
  button(label: string, action: MobileAction, thread?: number): Button;
  reply(chatId: number, text: string, extra?: Record<string, unknown>, guard?: () => boolean): Promise<TelegramReply | null>;
  api(method: string, params: Record<string, unknown>, guard?: () => boolean): Promise<TelegramReply>;
  act(action: ChatAction, id: string, thread: number, turnId?: string): Promise<void>;
  lastAnswer(id: string): Promise<string | null>;
  upload?(thread: number, name: string, bytes: Uint8Array, current: () => boolean): Promise<boolean>;
}) {
  const t = deps.text;
  const workerCommands = new Map<string, { link: TelegramLink; thread: number; sessionId: string; worker: MobileWorker; expires: number }>();
  const stable = (label: TelegramText, page: Page): Button => ({ text: t(label), callback_data: 'mobile:' + page });
  const button = (label: string, action: MobileAction, thread?: number) => deps.button(label, action, thread);
  const title = (chat: Chat | undefined, row: ReturnType<typeof deps.topics.binding>) =>
    chat && deps.details() ? safeLabel(chat.title) || t('Chat {0}', [row?.number ?? 0]) : t('Chat {0}', [row?.number ?? 0]);
  const url = (link: TelegramLink, thread: number) => 'https://t.me/' + link.botName.replace(/^@/, '') + '/' + thread;

  async function render(link: TelegramLink, thread: number | undefined, text: string, keyboard: Button[][], edit?: number, requireDetails = deps.details()): Promise<(TelegramReply & { edited?: boolean }) | null> {
    const sessionId = thread === undefined ? undefined : deps.topics.session(thread);
    const guard = () => deps.link() === link && deps.topics.enabled() &&
      (thread === undefined ? deps.topics.generalPanel() === edit : !!sessionId &&
        deps.topics.session(thread) === sessionId && deps.topics.binding(thread)?.panelId === edit) && (!requireDetails || deps.details());
    if (!guard()) return null;
    const markup = { inline_keyboard: keyboard.filter(row => row.length) };
    if (edit !== undefined) {
      const result = await deps.api('editMessageText', { chat_id: link.chatId, message_id: edit, text: mobileText(text), reply_markup: markup }, guard).catch(() => null);
      if (result?.ok || result?.error_code === 400 && /not modified/i.test(result.description ?? '')) return { ...result, edited: true };
      const session = thread === undefined ? undefined : deps.topics.session(thread);
      if (session && thread !== undefined && result && !result.ok) void deps.topics.forgetMissing(session, thread, result, link).catch(() => false);
      // A refused edit is not always a missing panel (e.g. invalid markup). Never send
      // a replacement after an ambiguous error, or merely because of flood control.
      if (!result || result.error_code !== 400 || !/message to edit not found|message can.t be edited|message_id_invalid/i.test(result.description ?? '')) return result;
    }
    return deps.reply(link.chatId, text, { ...(thread === undefined ? {} : { message_thread_id: thread }), reply_markup: markup, disable_notification: true }, guard);
  }
  async function context(thread?: number) {
    const link = deps.link(), row = thread === undefined ? undefined : deps.topics.binding(thread);
    if (!link || !deps.topics.enabled() || thread !== undefined && !row) return null;
    const chats = await deps.chats();
    if (deps.link() !== link || thread !== undefined && deps.topics.binding(thread)?.sessionId !== row?.sessionId) return null;
    const chat = chats.find(c => c.sessionId === row?.sessionId && c.own !== false && c.available !== false);
    if (thread !== undefined && !chat && !row?.draft) return null;
    return { link, row, chat, chats };
  }
  function pagination(page: number, count: number, kind: 'projects' | 'draftProjects' | 'models' | 'nav' | 'recovery', thread?: number) {
    const current = Math.max(0, Math.min(Math.floor(page), Math.max(0, Math.ceil(count / PAGE_SIZE) - 1)));
    return { current, slice: <T>(items: T[]) => items.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE),
      controls: [...(current > 0 ? [button(t('Back'), { kind, page: current - 1 }, thread)] : []),
        ...((current + 1) * PAGE_SIZE < count ? [button(t('Next'), { kind, page: current + 1 }, thread)] : [])] };
  }
  async function home(thread: number): Promise<number | undefined> {
    const ctx = await context(thread);
    if (!ctx?.row) return;
    const { link, row, chat } = ctx;
    const edit = row.panelId;
    const detailed = deps.details();
    const progress = await deps.backend.progress(row.sessionId).catch(() => ({ queued: 0 } as Awaited<ReturnType<MobileBackend['progress']>>));
    const name = title(chat, row);
    const state = !chat ? row.draft?.submitted ? t('Opening chat') : t('New chat — send your first task') :
      chat.approval ? t('waits for your approval') : chat.waitingForWorkers ? 'Waiting for workers' : chat.working || chat.held ? t('working') : chat.paused ? t('Paused') : t('Idle');
    const lines = [chat ? name : t('New chat'), state + (chat?.automation ? ' · ' + chat.automation : ''),
      ...(progress.queued ? [t('Queued messages: {0}', [progress.queued])] : []),
      ...(progress.issue || (deps.details() && row.transcript?.issues?.length) ? [t('Delivery needs attention. Check the chat in CoS.')] : []),
      ...(!chat && row.draft?.submitted && (progress.opening === 'unknown' || progress.opening === 'failed' || progress.opening === undefined && (row.lastResult === 'claimed' || row.lastResult === 'failed') && !progress.queued)
        ? [t('Message admission is uncertain. Check CoS before resending.')] : []),
      ...(deps.details() && progress.activity ? [safeLabel(progress.activity)] : []),
      ...(progress.model ? [t('Current model: {0}', [safeLabel(progress.model)])] : []),
      t('Next message: {0}', [row.selection ? safeLabel(deps.backend.models().find(m => m.id === row.selection!.model)?.label ?? row.selection.model) + ' · ' + t(EFFORT_NAMES[row.selection.reasoningEffort]) : t('Automatic')]),
      ...(!chat ? [t('Automation') + ': ' + t(automationLabel[row.automation ?? 'off'])] : []),
      '', !chat && row.draft?.submitted ? t('Chat is opening. Refresh its status before sending more.') : t('Write a task or attach a file in this topic.')];
    const controls: Button[] = [];
    if (chat && (chat.working || chat.held) && progress.turnId) controls.push(button(t('Stop'), { kind: 'control', action: 'stop', turnId: progress.turnId }, thread));
    if (chat?.automation) controls.push(button(t('Pause'), { kind: 'control', action: 'pause' }, thread));
    if (chat?.paused) controls.push(button(t('Resume'), { kind: 'control', action: 'resume' }, thread));
    const keyboard: Button[][] = [
      ...(!chat && row.draft && !row.draft.submitted ? [[button(t('Discard unused draft'), { kind: 'abandon', sessionId: row.sessionId }, thread)]] : []),
      [stable('Refresh', 'home'), stable('Model', 'models')],
      ...((chat ? !!deps.backend.setAutomation : !row.draft?.submitted) && deps.backend.allowed() ? [[stable('Automation', 'automation')]] : []),
      ...(chat && deps.details() ? [[stable('Plan', 'plan'), stable('Last answer', 'answer')], [stable('Files', 'files'), ...(deps.backend.history ? [stable('History', 'history')] : [])], ...(deps.backend.activity ? [[stable('Activity', 'activity')]] : []), ...(deps.backend.recovery && row.transcript?.issues?.length ? [[stable('Delivery recovery', 'recovery')]] : []), ...(deps.backend.workers ? [[stable('Workers', 'workers')]] : [])] : []),
      controls, [stable('Chats', 'nav'), stable('New chat', 'projects')]
    ];
    const sent = await render(link, thread, lines.join('\n'), keyboard, edit, detailed);
    if (!sent?.ok && !(sent?.error_code === 400 && /not modified/i.test(sent.description ?? ''))) return;
    const message = sent.edited ? edit : (sent?.result as { message_id?: number } | undefined)?.message_id;
    if (message === undefined || !Number.isSafeInteger(message) || message <= 0 || deps.link() !== link) return;
    return message;
  }

  /** Pin only after the control message ID has been durably recorded. */
  async function pinPanel(thread: number, message: number) {
    const link = deps.link(), sessionId = deps.topics.session(thread);
    const current = () => !!link && !!sessionId && deps.link() === link &&
      deps.topics.session(thread) === sessionId && deps.topics.binding(thread)?.panelId === message;
    if (!current() || !link || !sessionId) return;
    const pinned = await deps.api('pinChatMessage', { chat_id: link.chatId, message_id: message, disable_notification: true }, current).catch(() => null);
    if (pinned && !pinned.ok) void deps.topics.forgetMissing(sessionId, thread, pinned, link).catch(() => false);
  }

  async function handle(action: MobileAction, thread?: number, edit?: number, creationId?: string) {
    const ctx = await context(thread);
    if (!ctx) return false;
    const { link, chat, row, chats } = ctx;
    const back = thread === undefined ? stable('Chats', 'nav') : stable('Back', 'home');
    const detailed = deps.details();
    edit = thread === undefined ? deps.topics.generalPanel() : row?.panelId;
    const current = () => deps.link() === link && deps.topics.enabled() && (thread === undefined || deps.topics.binding(thread)?.sessionId === row?.sessionId);
    const show = async (text: string, buttons: Button[][]) => {
      const result = await render(link, thread, text, buttons, edit, detailed || deps.details());
      const message = (result?.result as { message_id?: number } | undefined)?.message_id;
      if (result?.ok && !result.edited && message && current()) {
        if (thread === undefined) await deps.topics.recordGeneralPanel(message);
        else {
          await deps.topics.recordPanel(thread, message);
          await pinPanel(thread, message);
        }
        edit = message;
      }
      return result;
    };
    const refreshHome = async () => {
      if (thread === undefined) return;
      const message = await home(thread);
      if (message !== undefined && current()) { await deps.topics.recordPanel(thread, message); await pinPanel(thread, message); }
    };
    const showPages = async (label: TelegramText, text: string, kind: 'history' | 'answer' | 'activity', actions: Button[] = [], older?: number, anchor?: number) => {
      const parts = topicAnswerParts(mobileText(text));
      if (!parts.length) { await show(t('No recorded history.'), [[back]]); return; }
      const page = Math.max(0, Math.min(parts.length - 1, action.kind === kind ? action.page ?? 0 : 0));
      const index = kind === 'history' ? parts.length - 1 - page : page;
      const before = kind === 'history' ? anchor ?? (action.kind === 'history' ? action.before : undefined) : undefined;
      const trail = action.kind === 'history' ? action.trail ?? [] : [];
      const controls = [
        ...(page + 1 < parts.length ? [button(kind === 'history' ? '←' : '→', { kind, page: page + 1, before, trail }, thread)] :
          kind === 'history' && older !== undefined ? [button('← ' + t('History'), { kind, before: older, trail: before === undefined ? trail : [...trail, before].slice(-100) }, thread)] : []),
        ...(page > 0 ? [button(kind === 'history' ? '→' : '←', { kind, page: page - 1, before, trail }, thread)] :
          kind === 'history' && trail.length ? [button(t('Next') + ' →', { kind, before: trail.at(-1), trail: trail.slice(0, -1) }, thread)] : [])
      ];
      await show(t(label) + ' · ' + (index + 1) + '/' + parts.length + '\n\n' + parts[index],
        [controls, ...(before !== undefined ? [[stable('History', 'history')]] : []), actions, [back]]);
    };
    if (action.kind === 'home') {
      if (thread !== undefined) await refreshHome();
      else await handle({ kind: 'nav' }, thread, edit);
    } else if (action.kind === 'nav') {
      const items = chats.filter(c => c.own !== false && c.available !== false);
      const pending = deps.topics.pending().filter(r => !items.some(c => c.sessionId === r.sessionId));
      const rows = [...items.map((c, i) => ({ sessionId: c.sessionId, label: (c.approval ? '🟡 ' : c.working ? '🟢 ' : c.paused ? '⏸ ' : '⚪ ') + (deps.topics.thread(c.sessionId) !== undefined ? title(c, deps.topics.binding(deps.topics.thread(c.sessionId)!)) : deps.details() ? safeLabel(c.title) : t('Chat {0}', [i + 1])) })),
        ...pending.map(r => ({ sessionId: r.sessionId, label: (r.thread === null ? '⚠ ' : '') + t('New chat') + ' · ' + r.number }))];
      const p = pagination(action.page ?? 0, rows.length, 'nav', thread);
      // The sidebar is the direct navigation path. Selecting a chat here checks the
      // topic and repairs its panel before issuing a link, including after deletion.
      await show(t('Chats'), [...p.slice(rows).map(r => [button(r.label, { kind: 'open', sessionId: r.sessionId }, thread)]), p.controls,
        [stable('New chat', 'projects'), ...(thread !== undefined ? [back] : [])]]);
    } else if (action.kind === 'open') {
      const target = chats.find(c => c.sessionId === action.sessionId && c.own !== false && c.available !== false);
      const draft = deps.topics.pending().find(r => r.sessionId === action.sessionId);
      if ((!target && !draft) || !current()) return false;
      const project = !target && draft?.draft?.projectId && deps.details()
        ? (await deps.backend.projects()).find(p => p.id === draft.draft!.projectId) : undefined;
      if (!current()) return true;
      const native = target ? await deps.topics.ensure(target, true) :
        await deps.topics.recoverDraft(action.sessionId, t('New chat') + (project && deps.details() ? ' · ' + project.name : ''));
      if (!current()) return true;
      if (native === undefined) {
        const latest = deps.topics.pending().find(r => r.sessionId === action.sessionId);
        const discardable = !target && latest && !latest.draft?.submitted;
        await show(discardable ? t('Topic creation is uncertain. Discarding the draft will not delete a Telegram topic.') : t('Could not create a topic. Check CoS before trying again.'),
          [...(discardable ? [[button(t('Discard unused draft'), { kind: 'abandon', sessionId: action.sessionId }, thread)]] : []), [back]]);
        return true;
      }
      const panel = await home(native);
      if (panel !== undefined && current()) { await deps.topics.recordPanel(native, panel); await pinPanel(native, panel); }
      if (current()) await show(target ? title(target, deps.topics.binding(native)) : t('New chat'), [[{ text: t('Open topic'), url: url(link, native) }], [back]]);
    } else if (action.kind === 'abandon') {
      if (!current() || chats.some(c => c.sessionId === action.sessionId) || !await deps.topics.abandonDraft(action.sessionId)) return false;
      if (current()) await handle({ kind: 'nav' }, thread, edit);
      else if (deps.link() === link) await deps.reply(link.chatId, t('Use /chats to choose a chat. Tap its buttons or reply to its chat card to send an instruction.'));
    } else if (action.kind === 'projects' || action.kind === 'draftProjects') {
      const inPlace = action.kind === 'draftProjects';
      if (inPlace && (thread === undefined || !row?.draft || row.draft.submitted || chat)) return false;
      if (!deps.backend.allowed()) { await show(t('Sending messages to chats from Telegram is off. Turn it on in Chat On Steroids: Settings → Phone notifications → Telegram.'), [[back]]); return true; }
      const projects = deps.details() ? await deps.backend.projects() : [];
      if (!current()) return true;
      if (!deps.details()) projects.length = 0;
      const p = pagination(action.page ?? 0, projects.length, action.kind, thread);
      const choose = (label: string, projectId: string | null) => button(label,
        inPlace ? { kind: 'draftProject', projectId, sessionId: row!.sessionId } : { kind: 'new', projectId }, thread);
      await show(t('Choose a project') + (deps.details() ? '' : '\n' + t('Turn on {0}', [t('Include chat names and answers')])), [
        [choose(t('Without project'), null)],
        ...p.slice(projects).map(p => [choose(safeLabel(p.name), p.id)]), p.controls, [back]
      ]);
    } else if (action.kind === 'draftProject') {
      if (thread === undefined || chat || !row?.draft || row.draft.submitted || row.sessionId !== action.sessionId || !deps.backend.allowed()) return false;
      if (action.projectId && (!deps.details() || !(await deps.backend.projects()).some(project => project.id === action.projectId))) return false;
      if (!current() || !await deps.topics.selectDraftProject(thread, action.projectId, action.sessionId,
        () => current() && deps.backend.allowed() && (!action.projectId || deps.details()))) return false;
      if (current()) await refreshHome();
    } else if (action.kind === 'new') {
      if (!creationId || !deps.backend.allowed()) return false;
      const projects = action.projectId ? await deps.backend.projects() : [];
      const project = projects.find(p => p.id === action.projectId);
      if (!current() || !deps.backend.allowed()) return false;
      if (action.projectId && (!deps.details() || !project)) { await show(t('Project is no longer available.'), [[stable('New chat', 'projects'), back]]); return true; }
      const newThread = await deps.topics.createDraft(creationId, action.projectId, t('New chat') + (project ? ' · ' + project.name : ''));
      if (!current()) return true;
      if (newThread === undefined) { await show(t('Could not create a topic. Check CoS before trying again.'), [[back]]); return true; }
      await show(t('New chat — send your first task'), [[{ text: t('Open topic'), url: url(link, newThread) }], [back]]);
      const panel = await home(newThread);
      if (panel !== undefined && current()) { await deps.topics.recordPanel(newThread, panel); await pinPanel(newThread, panel); }
    } else if (action.kind === 'models') {
      if (!row) return false;
      const models = deps.backend.models();
      const p = pagination(action.page ?? 0, models.length, 'models', thread);
      await show(t('Choose model for the next message') + (!models.length ? '\n' + t('No model catalog. Refresh models in CoS.') : ''), [
        [button(t('Automatic'), { kind: 'select', selection: null }, thread)],
        ...p.slice(models).map(m => [button(safeLabel(m.label), { kind: 'efforts', model: m.id }, thread)]), p.controls, [back]
      ]);
    } else if (action.kind === 'efforts') {
      const model = deps.backend.models().find(m => m.id === action.model);
      if (!row || !model) { await show(t('No model catalog. Refresh models in CoS.'), [[stable('Model', 'models'), back]]); return true; }
      await show(safeLabel(model.label) + '\n' + t('Choose reasoning effort'), [
        ...model.efforts.map(reasoningEffort => [button(t(EFFORT_NAMES[reasoningEffort]), { kind: 'select', selection: { model: model.id, reasoningEffort } }, thread)]),
        [stable('Model', 'models'), back]
      ]);
    } else if (action.kind === 'select') {
      if (!row || thread === undefined) return false;
      if (!deps.backend.allowed()) { await show(t('Sending messages to chats from Telegram is off. Turn it on in Chat On Steroids: Settings → Phone notifications → Telegram.'), [[back]]); return true; }
      if (!selectionAvailable(deps.backend.models(), action.selection)) { await show(t('Selected model is no longer available.'), [[stable('Model', 'models'), back]]); return true; }
      if (current() && await deps.topics.select(thread, action.selection)) await refreshHome();
    } else if (action.kind === 'automation') {
      if (!row || thread === undefined || (chat ? !deps.backend.setAutomation : row.draft?.submitted)) return false;
      await show(t('Automation'), [
        ...(['off', 'goal', 'loop'] as const).map(mode => [button(t(automationLabel[mode]), { kind: 'setAutomation', mode }, thread)]), [back]
      ]);
    } else if (action.kind === 'setAutomation') {
      if (!row || thread === undefined || !deps.backend.allowed()) return false;
      const still = () => current() && deps.backend.allowed();
      if (!still()) return true;
      const changed = chat ? await deps.backend.setAutomation?.(chat.sessionId, action.mode, still).catch(() => false) :
        !row.draft?.submitted && await deps.topics.selectAutomation(thread, action.mode);
      if (still()) {
        if (changed) await refreshHome();
        else await show(t('Could not do that. Open the chat in Chat On Steroids.'), [[back]]);
      }
    } else if (action.kind === 'history' || action.kind === 'exportHistory') {
      if (!chat || thread === undefined || !deps.details() || !deps.backend.history) return false;
      const still = () => current() && deps.details();
      const page = action.kind === 'history' && deps.backend.historyPage
        ? await deps.backend.historyPage(chat.sessionId, action.before)
        : { text: await deps.backend.history(chat.sessionId), before: undefined, anchor: undefined };
      if (!still()) return true;
      if (!page.text.trim()) await show(t('No recorded history.'), [[stable('History', 'history'), back]]);
      else if (action.kind === 'history') await showPages('History', page.text, 'history',
        deps.upload ? [button(t('History') + ' (.txt)', { kind: 'exportHistory' }, thread)] : [], page.before, page.anchor);
      else if (!deps.upload || !await deps.upload(thread, 'history.txt', Buffer.from(mobileText(page.text), 'utf8'), still))
        await show(t('File is unavailable or Telegram refused it.'), [[back]]);
    } else if (action.kind === 'recovery') {
      if (!chat || thread === undefined || !deps.details() || !deps.backend.recovery) return false;
      const issues = [...(row?.transcript?.issues ?? [])].reverse();
      const p = pagination(action.page ?? 0, issues.length, 'recovery', thread);
      await show(issues.length ? t('Delivery recovery') + ' · ' + issues.length + '\n\n' +
        t('Delivery was not confirmed. Open the retained message and mark it reviewed after checking Telegram.') : t('No delivery issues.'), [
        ...p.slice(issues).map(issue => [button('⚠ ' + new Date(issue.at).toLocaleString() + ' · ' + t('Part {0}', [issue.part + 1]),
          { kind: 'recover', origin: issue.origin, part: issue.part }, thread)]), p.controls, [stable('History', 'history'), back]
      ]);
    } else if (action.kind === 'recover' || action.kind === 'ackRecovery' || action.kind === 'exportRecovery') {
      if (!chat || thread === undefined || !deps.details() || !deps.backend.recovery) return false;
      const issue = row?.transcript?.issues?.find(item => item.origin === action.origin && item.part === action.part);
      if (!issue) { await handle({ kind: 'recovery' }, thread, edit); return true; }
      const still = () => current() && deps.details();
      if (action.kind === 'ackRecovery') {
        if (still()) await deps.topics.ackIssue(thread, issue.origin, issue.part);
        if (still()) await handle({ kind: 'recovery' }, thread, edit);
        return true;
      }
      const recovered = await deps.backend.recovery(chat.sessionId, issue);
      if (!still()) return true;
      const actions = [button(t('Mark as reviewed'), { kind: 'ackRecovery', origin: issue.origin, part: issue.part }, thread)];
      if (!recovered?.trim()) await show(t('Retained message is unavailable. Check History in CoS.'), [actions, [stable('Delivery recovery', 'recovery'), back]]);
      else if (action.kind === 'exportRecovery') {
        if (!deps.upload || !await deps.upload(thread, 'recovered-message.txt', Buffer.from(mobileText(recovered), 'utf8'), still))
          await show(t('File is unavailable or Telegram refused it.'), [[stable('Delivery recovery', 'recovery'), back]]);
      } else {
        const parts = topicAnswerParts(mobileText(recovered));
        const page = Math.max(0, Math.min(parts.length - 1, action.page ?? 0));
        const pageButton = (label: string, page: number) => button(label, { kind: 'recover', origin: issue.origin, part: issue.part, page }, thread);
        await show(t('Recovered message') + ' · ' + (page + 1) + '/' + parts.length + '\n\n' + parts[page], [
          [...(page ? [pageButton('←', page - 1)] : []), ...(page + 1 < parts.length ? [pageButton('→', page + 1)] : [])],
          ...(deps.upload ? [[button(t('Export answer (.txt)'), { kind: 'exportRecovery', origin: issue.origin, part: issue.part }, thread)]] : []),
          actions, [stable('Delivery recovery', 'recovery'), back]
        ]);
      }
    } else if (action.kind === 'activity') {
      if (!chat || !deps.details() || !deps.backend.activity) return false;
      const activity = await deps.backend.activity(chat.sessionId);
      if (!current() || !deps.details()) return true;
      if (activity.trim()) await showPages('Activity', activity, 'activity');
      else await show(t('No recorded history.'), [[back]]);
    } else if (action.kind === 'workers') {
      if (!chat || thread === undefined || !deps.details() || !deps.backend.workers) return false;
      const workers = await deps.backend.workers(chat.sessionId);
      if (!current() || !deps.details()) return true;
      const lines = workers.map(w => safeLabel(w.id + ' · ' + w.label) + ' — ' + safeLabel(w.state));
      await show(workers.length ? t('Workers') + '\n\n' + lines.join('\n') : t('No workers'), [
        ...workers.filter(w => w.turnId && deps.backend.stopWorker && deps.backend.allowed()).slice(0, 8)
          .map(w => [button(t('Stop worker') + ' · ' + safeLabel(w.id), { kind: 'stopWorker', worker: w }, thread)]),
        ...workers.filter(w => w.allocationId && !['finished', 'failed'].includes(w.state) && deps.backend.messageWorker && deps.backend.allowed()).slice(0, 8)
          .map(w => [button(t('Send message') + ' · ' + safeLabel(w.id), { kind: 'messageWorker', worker: w }, thread)]),
        [stable('Refresh', 'workers'), back]
      ]);
    } else if (action.kind === 'messageWorker') {
      if (!chat || thread === undefined || !deps.details() || !deps.backend.allowed() || !deps.backend.messageWorker || !current()) return false;
      const key = randomUUID();
      workerCommands.set(key, { link, thread, sessionId: chat.sessionId, worker: action.worker, expires: Date.now() + 10 * 60_000 });
      while (workerCommands.size > 100) workerCommands.delete(workerCommands.keys().next().value!);
      await show(t('Send message') + ' · ' + safeLabel(action.worker.id) + '\n\n/worker ' + key + ' …', [[stable('Workers', 'workers'), back]]);
    } else if (action.kind === 'stopWorker') {
      if (!chat || thread === undefined || !deps.details() || !deps.backend.allowed() || !deps.backend.stopWorker) return false;
      const still = () => current() && deps.details() && deps.backend.allowed();
      const stopped = await deps.backend.stopWorker(chat.sessionId, action.worker, still).catch(() => false);
      if (still()) await show(t(stopped ? 'Stop requested' : 'Worker command unavailable.'), [[stable('Workers', 'workers'), back]]);
    } else if (action.kind === 'control') {
      if (!chat || thread === undefined) return false;
      if (action.action === 'stop' && !action.turnId) return false;
      if (current()) await deps.act(action.action, chat.sessionId, thread, action.turnId);
      await refreshHome();
    } else if (action.kind === 'plan') {
      if (!chat || !deps.details()) return false;
      const plan = await deps.backend.plan(chat.sessionId);
      if (!current() || !deps.details()) return true;
      await show(plan.length ? t('Plan') + ' · ' + plan.filter(p => p.status === 'completed').length + '/' + plan.length + '\n\n' +
        plan.map(p => (p.status === 'completed' ? '✅ ' : p.status === 'in_progress' ? '▶ ' : '○ ') + mobileText(p.step).slice(0, 160)).join('\n') : t('No recorded plan yet.'), [[stable('Refresh', 'plan'), back]]);
    } else if (action.kind === 'answer') {
      if (!chat || thread === undefined || !deps.details()) return false;
      const answer = await deps.lastAnswer(chat.sessionId);
      if (!current() || !deps.details()) return true;
      if (answer?.trim()) await showPages('Last answer', answer, 'answer', deps.upload ? [button(t('Export answer (.txt)'), { kind: 'export' }, thread)] : []);
      else await show(t('No recorded answer yet.'), [[back]]);
    } else if (action.kind === 'files') {
      if (!chat || !deps.details() || !deps.upload) return false;
      const images = await deps.backend.images(chat.sessionId);
      if (!current() || !deps.details()) return true;
      await show(t('Recorded images and answer export'), [[button(t('Export answer (.txt)'), { kind: 'export' }, thread)],
        ...images.slice(0, 8).map(image => [button(safeLabel(image.name), { kind: 'image', assetId: image.id }, thread)]), [back]]);
    } else if (action.kind === 'image' || action.kind === 'export') {
      if (!chat || thread === undefined || !deps.details() || !deps.upload) return false;
      const still = () => current() && deps.details();
      const payload = action.kind === 'image' ? await deps.backend.image(chat.sessionId, action.assetId) :
        await deps.lastAnswer(chat.sessionId).then(text => text ? { name: 'answer.txt', bytes: Buffer.from(mobileText(text), 'utf8') } : null);
      if (!still()) return true;
      if (!payload || !await deps.upload(thread, payload.name, payload.bytes, still)) await show(t('File is unavailable or Telegram refused it.'), [[stable('Files', 'files'), back]]);
    }
    return true;
  }
  async function messageWorker(thread: number, text: string): Promise<boolean> {
    const match = /^\/worker(?:@\w+)?\s+([0-9a-f-]{36})\s+([\s\S]+)$/i.exec(text);
    if (!match || match[2]!.length > 4000 || !match[2]!.trim() || match[2]!.trim() === '…') return false;
    const target = workerCommands.get(match[1]!);
    if (!target || target.expires < Date.now() || target.thread !== thread || target.link !== deps.link()) return false;
    const still = () => deps.link() === target.link && deps.topics.session(thread) === target.sessionId && deps.details() && deps.backend.allowed();
    if (!still() || !deps.backend.messageWorker) return false;
    workerCommands.delete(match[1]!);
    const accepted = await deps.backend.messageWorker(target.sessionId, target.worker, match[2]!.trim(), still).catch(() => false);
    if (still()) await deps.reply(target.link.chatId, t(accepted ? 'On its way to the chat.' : 'Worker command unavailable.'), { message_thread_id: thread }, still);
    return true;
  }
  return { home, pinPanel, handle, messageWorker, newButton: () => stable('New chat', 'projects'), navButton: () => stable('Chats', 'nav') };
}
