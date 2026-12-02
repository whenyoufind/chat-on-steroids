import { acceptAgentMutation, measureSleepingWorkers } from './agent-admission.js';
import { statusForCaller, stageMessages, requestWorkerRevivals, waitingForSubAgents, pendingPrimeCompletionWakes } from './agents.js';
import { projectTopicEvent, hydrateTopicEvent, matchesTopicMessage, projectTopicActivity, topicHistoryText, topicImageAssets, topicImageExtension } from './telegram-transcript.js';
import { submitMobile, type MobileWorker } from './telegram-mobile.js';
import { stageInputAttachment } from './session/input-attachments.js';
import { listProjects, projectWorkspace } from './projects.js';
import { steerFromTelegram } from './telegram-steer.js';
import { sendDesktopInput } from './session/start-input.js';
import { getConfig } from './config.js';
import { getChatModels } from './chat-models.js';
import { logInfo, logWarn } from './logger.js';
import { noteAutomationChanged, startTelegram } from './telegram-app.js';
import { statusChatsFrom } from './telegram-status.js';
import { approvalCardView, requestApprovalAnswer } from './approval-wait.js';
import { DEFAULT_PHONE_PUSH } from '../shared/phone-push.js';
import { mainText } from './main-texts.js';
import { onSessionAutomationChange, sessionActivityExpiresAt, sessionControlsFor, sessionHoldsTurn, setSessionAutomation, stopSessionTurn } from './bridge.js';
import { getSession, listSessions, readCompletedFinal, readEvents, readRecentEvents, readSessionPlan, readOverflowText, readAsset } from './session/store.js';
import { listInputs, outboxRetainsAttachment } from './session/input.js';
import { goalSwitchFor } from './goal.js';

/** The same owner-checked Telegram backend for desktop and standalone Node. */
export async function startTelegramRuntime(options: { fetch: (url: string, init: RequestInit) => Promise<Response>; retainsDraft?: (id: string) => boolean; offlineSetup?: boolean }): Promise<() => void> {
  // Telegram's pause stands only until the person's own control changes the switch (#1990).
  const unsubscribe = onSessionAutomationChange((sessionId, on, from) => { if (from !== 'Telegram') noteAutomationChanged(sessionId, on); });
  // A Telegram bot of the person's own, as a second phone destination (#1934): outgoing requests only.
  const telegramAllowed = () => !options.offlineSetup && ({ ...DEFAULT_PHONE_PUSH, ...getConfig().ui.phonePush }).telegramSteer === true;
  const telegramModels = () => {
    const catalog = getChatModels();
    return catalog.state === 'ready' ? catalog.models : [];
  };
  const telegramOwnedSession = async (id: string) => {
    if (options.offlineSetup) return null;
    const session = await getSession(id).catch(() => null);
    return session?.conversationId && session.origin?.kind !== 'worker' && session.origin?.kind !== 'helper' ? session : null;
  };
  const sameTelegramSession = async (id: string, conversationId: string | null) =>
    !!conversationId && (await telegramOwnedSession(id))?.conversationId === conversationId;
  const recordedTelegramImages = async (id: string) => {
    const session = await telegramOwnedSession(id);
    if (!session) return [];
    const events = await readRecentEvents(id, 20, { kinds: ['native_image', 'tool_call'], acceptEvent: event => topicImageAssets(event).length > 0 });
    if (!await sameTelegramSession(id, session.conversationId)) return [];
    return [...new Map(events.flatMap(topicImageAssets).map(asset => [asset.id, asset])).values()].slice(-20);
  };
  const telegramLastAnswer = async (id: string) => {
    const session = await telegramOwnedSession(id);
    if (!session) return null;
    const [answer] = await readRecentEvents(id, 1, { kinds: ['assistant_message'], acceptEvent: event => event.kind === 'assistant_message' && event.final && !event.retracted });
    if (answer?.kind !== 'assistant_message') return null;
    const row = await hydrateTopicEvent(answer, asset => readOverflowText(id, asset));
    return !row.incomplete && await sameTelegramSession(id, session.conversationId) ? row.text ?? null : null;
  };
  try { await startTelegram({
    fileFetch: options.fetch,
    transcript: async (id, from, since = 0, target) => {
      const session = await telegramOwnedSession(id);
      if (!session) return [];
      const events = target
        ? await readRecentEvents(id, 1, { before: Infinity, kinds: ['user_message', 'assistant_message'], acceptEvent: event => matchesTopicMessage(target, projectTopicEvent(event, true)) })
        : await readEvents(id, { from, limit: 128, kinds: ['user_message', 'assistant_message'] });
      const projected = await Promise.all(events.map(event => hydrateTopicEvent(event, asset => readOverflowText(id, asset), false, since)));
      return await sameTelegramSession(id, session.conversationId) ? projected : [];
    },
    mobile: {
      allowed: telegramAllowed,
      setAutomation: async (id, mode, current) => {
        const session = await telegramOwnedSession(id);
        const guard = () => current() && telegramAllowed();
        if (!session?.conversationId || !guard()) return false;
        const result = await setSessionAutomation(id, mode, undefined, 'Telegram', { conversationId: session.conversationId, current: guard });
        return result.automation === mode;
      },
      history: async id => {
        const session = await telegramOwnedSession(id);
        if (!session) return '';
        const events = await readRecentEvents(id, 100, { kinds: ['user_message', 'assistant_message'], acceptEvent: event =>
          projectTopicEvent(event, true).kind !== 'skip' });
        const rows = await Promise.all(events.map(event => hydrateTopicEvent(event, asset => readOverflowText(id, asset), true)));
        if (!await sameTelegramSession(id, session.conversationId)) return '';
        return topicHistoryText(rows);
      },
      historyPage: async (id, before) => {
        const session = await telegramOwnedSession(id);
        if (!session) return { text: '' };
        const events = await readRecentEvents(id, 20, { before: before ?? Infinity, orderByOrigin: true, kinds: ['user_message', 'assistant_message'],
          acceptEvent: event => projectTopicEvent(event, true).kind !== 'skip' });
        const rows = await Promise.all(events.map(event => hydrateTopicEvent(event, asset => readOverflowText(id, asset), true)));
        if (!await sameTelegramSession(id, session.conversationId)) return { text: '' };
        return { text: topicHistoryText(rows), ...(rows.length ? { anchor: before ?? Math.max(...rows.map(row => row.origin)) + 1 } : {}), ...(rows.length === 20 ? { before: Math.min(...rows.map(row => row.origin)) } : {}) };
      },
      recovery: async (id, ref) => {
        const session = await telegramOwnedSession(id);
        if (!session) return null;
        const [event] = await readRecentEvents(id, 1, { before: Infinity, kinds: ['user_message', 'assistant_message'],
          acceptEvent: event => { const row = projectTopicEvent(event, true); return row.kind !== 'skip' && matchesTopicMessage(ref, row); } });
        if (!event) return null;
        const row = await hydrateTopicEvent(event, asset => readOverflowText(id, asset), true);
        return !row.incomplete && await sameTelegramSession(id, session.conversationId) ? row.text ?? null : null;
      },
      activity: async id => {
        const session = await telegramOwnedSession(id);
        if (!session) return '';
        const events = await readRecentEvents(id, 40, { kinds: ['tool_call', 'page_tool'], acceptEvent: event => projectTopicActivity(event) !== null });
        if (!await sameTelegramSession(id, session.conversationId)) return '';
        return events.map(projectTopicActivity).filter(Boolean).join('\n');
      },
      workers: async id => {
        const session = await telegramOwnedSession(id);
        if (!session || !getConfig().multiAgent.enabled) return [];
        const status = statusForCaller({ conversationId: session.conversationId, setupProfileId: getConfig().tunnel.profileId ?? 'default' });
        if (status.self?.role !== 'prime') return [];
        const workers = await Promise.all(status.state.agents.filter(agent => agent.role === 'worker' && agent.runId).slice(0, 40).map(async agent => {
          const row: MobileWorker = { id: agent.id, runId: agent.runId!, label: agent.label, state: agent.state, allocationId: agent.workerAllocationRunId };
          if (agent.conversationId) {
            const worker = (await listSessions()).filter(item => item.conversationId === agent.conversationId && item.origin?.kind === 'worker');
            if (worker.length === 1) {
              const control = await sessionControlsFor(worker[0]!.id).catch(() => null);
              const turnId = control?.activeTurnId ?? control?.heldTurnId;
              if (control?.conversationId === agent.conversationId && turnId) { row.turnId = turnId; row.conversationId = agent.conversationId; }
            }
          }
          return row;
        }));
        return await sameTelegramSession(id, session.conversationId) ? workers : [];
      },
      messageWorker: async (id, worker, text, current) => {
        const session = await telegramOwnedSession(id);
        const profile = getConfig().tunnel.profileId ?? 'default';
        const still = () => current() && telegramAllowed() && getConfig().multiAgent.enabled && (getConfig().tunnel.profileId ?? 'default') === profile;
        if (!session?.conversationId || !worker.allocationId || !still() || !text.trim() || text.length > 4000) return false;
        const caller = { conversationId: session.conversationId, setupProfileId: profile, runId: worker.runId };
        await measureSleepingWorkers(caller);
        if (!await sameTelegramSession(id, session.conversationId) || !still()) return false;
        const status = statusForCaller(caller);
        if (status.self?.role !== 'prime' || !status.state.agents.some(agent => agent.role === 'worker' &&
            agent.id === worker.id && agent.runId === worker.runId && agent.workerAllocationRunId === worker.allocationId)) return false;
        const staged = stageMessages(caller, [{ to: worker.id, text }]);
        await acceptAgentMutation(staged, 'Telegram worker message admission failed.', undefined, {
          validate: async () => { if (!await sameTelegramSession(id, session.conversationId)) throw new Error('conversation_changed'); },
          assertCurrent: () => { if (!still()) throw new Error('telegram_worker_permission_changed'); }
        });
        requestWorkerRevivals(staged.waking, staged.runId);
        return true;
      },
      stopWorker: async (id, worker, current) => {
        const session = await telegramOwnedSession(id);
        if (!session || !worker.turnId || !worker.conversationId || !telegramAllowed() || !current() || !getConfig().multiAgent.enabled) return false;
        const caller = { conversationId: session.conversationId, setupProfileId: getConfig().tunnel.profileId ?? 'default', runId: worker.runId };
        const target = (await listSessions()).filter(item => item.conversationId === worker.conversationId && item.origin?.kind === 'worker');
        if (target.length !== 1 || !await sameTelegramSession(id, session.conversationId)) return false;
        const status = statusForCaller(caller);
        if (!current() || !telegramAllowed() || status.self?.role !== 'prime' || !status.state.agents.some(agent =>
            agent.role === 'worker' && agent.runId === worker.runId && agent.id === worker.id && agent.workerAllocationRunId === worker.allocationId && agent.conversationId === worker.conversationId)) return false;
        await stopSessionTurn(target[0]!.id, worker.turnId, { from: 'Telegram', expectedConversationId: worker.conversationId, current: () => current() && telegramAllowed() && getConfig().multiAgent.enabled });
        return true;
      },
      projects: async () => (await listProjects()).filter(project => !project.ungrouped).map(({ id, name }) => ({ id, name })),
      models: telegramModels,
      send: (input, current, download) => submitMobile({
        allowed: telegramAllowed, models: telegramModels,
        project: async id => (await projectWorkspace(id).then(() => true, () => false)) &&
          (await listProjects()).some(project => project.id === id && !project.ungrouped),
        session: getSession, inputs: listInputs, followUpQueues: () => getConfig().ui.followUp === 'queue',
        stage: (name, bytes) => stageInputAttachment({ name, bytes }, {
          has: id => outboxRetainsAttachment(id) || options.retainsDraft?.(id) === true
        }),
        send: sendDesktopInput
      }, input, current, download),
      plan: async id => {
        const session = await telegramOwnedSession(id);
        if (!session) return [];
        const plan = await readSessionPlan(id);
        return await sameTelegramSession(id, session.conversationId) ? plan?.plan.map(({ step, status }) => ({ step, status })) ?? [] : [];
      },
      progress: async id => {
        const session = await getSession(id).catch(() => null);
        if (session?.origin?.kind === 'worker' || session?.origin?.kind === 'helper') return { queued: 0, issue: true };
        const inputs = (await listInputs()).filter(row => row.sessionId === id);
        const pending = inputs.filter(row => ['queued', 'browser', 'tool'].includes(row.state));
        const latest = inputs.filter(row => row.via === 'telegram').sort((a, b) => b.createdAt - a.createdAt)[0];
        const opening = inputs.find(row => row.id === id && row.opening && row.via === 'telegram');
        const openingState = !opening ? 'unknown' as const : opening.state === 'sent' ? 'sent' as const :
          pending.includes(opening) ? 'pending' as const : 'failed' as const;
        const control = session?.conversationId ? await sessionControlsFor(id).catch(() => null) : null;
        const turnId = control?.activeTurnId ?? control?.heldTurnId ?? undefined;
        const model = session?.selectedModel?.conversationId === session?.conversationId ? session?.selectedModel : undefined;
        if (session?.conversationId && !await sameTelegramSession(id, session.conversationId)) return { queued: 0, issue: true };
        return { queued: pending.length, opening: openingState, issue: !!latest && (latest.state === 'failed' || latest.state === 'cancelled' || !!latest.error),
          ...(session?.lastToolActivity ? { activity: session.lastToolActivity.title } : {}),
          ...(model ? { model: (telegramModels().find(m => m.id === model.model)?.label ?? model.model) + (model.reasoningEffort ? ' · ' + model.reasoningEffort : '') } : {}),
          ...(turnId ? { turnId } : {}) };
      },
      images: async id => (await recordedTelegramImages(id)).map((asset, i) => ({ id: asset.id, name: 'Image ' + (i + 1) + topicImageExtension(asset) })),
      image: async (id, assetId) => {
        const session = await telegramOwnedSession(id);
        if (!session) return null;
        const asset = (await recordedTelegramImages(id)).find(item => item.id === assetId);
        if (!asset) return null;
        const bytes = await readAsset(id, asset.id, 8 * 1024 * 1024);
        return bytes && await sameTelegramSession(id, session.conversationId) ? { name: 'image' + topicImageExtension(asset), bytes } : null;
      }
    },
    fetch: options.fetch,
    log: logInfo,
    mainText,
    details: () => !options.offlineSetup && ({ ...DEFAULT_PHONE_PUSH, ...getConfig().ui.phonePush }).includeDetails,
    lastAnswer: telegramLastAnswer,
    completedAnswer: async (id, end) => {
      const session = await getSession(id);
      if (!session?.conversationId || session.activeTurnId || session.lastTurnOutcome !== 'completed' || session.lastTurnEndAt !== end ||
          session.origin?.kind === 'worker' || session.origin?.kind === 'helper') return null;
      const answer = await readCompletedFinal(id, session.conversationId);
      const current = await getSession(id);
      if (!answer || current?.conversationId !== session.conversationId || current.activeTurnId ||
          current.lastTurnOutcome !== 'completed' || current.lastTurnEndAt !== end ||
          current.origin?.kind === 'worker' || current.origin?.kind === 'helper') return null;
      const [recorded] = await readRecentEvents(id, 1, { kinds: ['assistant_message'], acceptEvent: event =>
        event.kind === 'assistant_message' && event.messageId === answer.messageId && event.final && !event.retracted });
      if (!recorded || recorded.kind !== 'assistant_message') return null;
      const row = await hydrateTopicEvent(recorded, asset => readOverflowText(id, asset));
      if (row.incomplete) return null;
      const full = recorded.message.assetId ? row.text ?? answer.text : answer.text;
      const latest = await telegramOwnedSession(id);
      if (latest?.conversationId !== session.conversationId || latest.activeTurnId || latest.lastTurnEndAt !== end || latest.lastTurnOutcome !== 'completed') return null;
      return { id: answer.messageId, text: full };
    },
    chats: async () => options.offlineSetup ? [] : statusChatsFrom(await listSessions(),
      { goal: goalSwitchFor, card: approvalCardView, activityExpiresAt: sessionActivityExpiresAt,
        held: sessionHoldsTurn, waitingForWorkers: id => waitingForSubAgents(id) || pendingPrimeCompletionWakes(id).length > 0 }, Date.now()),
    // Phase 2 (2026-10-31): the app's own Stop and Goal/Loop switch, and the composer's send path.
    stop: async (sessionId, expectedTurn) => {
      try {
        const controls = await sessionControlsFor(sessionId);
        const turnId = controls.activeTurnId ?? controls.heldTurnId;
        if (!turnId || expectedTurn !== undefined && expectedTurn !== turnId) return 'nothing';
        await stopSessionTurn(sessionId, turnId, { from: 'Telegram', expectedConversationId: controls.conversationId });
        logInfo(`telegram: Stop requested for session ${sessionId}, turn ${turnId}`);
        return 'done';
      } catch (error) {
        logWarn(`telegram: could not stop session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        return 'failed';
      }
    },
    setAutomation: async (sessionId, on) => {
      const conversationId = (await getSession(sessionId).catch(() => null))?.conversationId;
      if (!conversationId) return false;
      try {
        // Off keeps which of Goal and Loop it was; on brings that one back.
        await setSessionAutomation(sessionId, on ? goalSwitchFor(conversationId).mode : 'off', undefined, 'Telegram');
        return true;
      } catch (error) {
        logWarn(`telegram: could not turn ${on ? 'on' : 'off'} Goal/Loop for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
    steer: (sessionId, text) => steerFromTelegram({
      allowed: telegramAllowed,
      session: getSession,
      followUpQueues: () => getConfig().ui.followUp === 'queue',
      send: sendDesktopInput,
      log: logInfo
    }, sessionId, text),
    deny: async (sessionId, cardId) => {
      if (options.offlineSetup) return 'already';
      const conversationId = (await getSession(sessionId).catch(() => null))?.conversationId;
      if (!conversationId) return 'already';
      const answer = requestApprovalAnswer(conversationId, cardId, 'deny');
      if (answer.ok) { logInfo(`approval card: the user chose deny in Telegram for ${conversationId}`); return 'denied'; }
      return answer.error === 'no_card' || answer.error === 'card_changed' || answer.error === 'answer_pending' ? 'already' : 'failed';
    }
  }, { listen: !options.offlineSetup }); } catch (error) { unsubscribe(); throw error; }
  return unsubscribe;
}
