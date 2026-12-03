import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { MAX_TASK_REQUEST_CHARS } from '../shared/task-progress.js';
import { currentRunId, swarmState } from './agents.js';
import { approveFolder, revokeFolder } from './approved-folders.js';
import { getConfig, updateConfig } from './config.js';
import { draftTaskPlan, retireGoalDrafts } from './goal.js';
import { getChatModels } from './chat-models.js';
import { REASONING_EFFORTS } from '../shared/session.js';
import { DEFAULT_HELPER_CHAT_MODEL } from '../shared/chat-models.js';
import { cancelInput, enqueueInput, inputArgs, listInputs } from './session/input.js';
import { isChatBlocked } from './session/blocked-chats.js';
import { findSessionByConversation } from './session/store.js';
import { runTaskRequest } from './task-request.js';

const keyPattern = /^[A-Za-z0-9_-]{43}$/;
let key: Buffer | null = null;
// Registered only by the standalone Node runtime, never by the Electron UI.
let nodeConnectionState: (() => string) | null = null;
export function enableNodeWorkspaceSettings(connectionState: () => string): void {
  nodeConnectionState = connectionState;
}

const workerSettings = z.strictObject({
  maxWorkers: z.number().int().min(1).max(8),
  globalMaxWorkers: z.number().int().min(0).max(64),
  chatsAtOnce: z.number().int().min(0).max(10),
  defaultModel: z.string().trim().max(80),
  defaultReasoning: z.enum(['', ...REASONING_EFFORTS]),
  wakePrimeOnWorkerFinish: z.boolean(),
  waitForSubAgents: z.boolean(),
  recoverAgentTabs: z.boolean(),
  archiveWorkerChats: z.boolean(),
  autoWorktrees: z.boolean(),
  defaultChatModel: z.string().trim().max(80),
  defaultChatReasoning: z.enum(['', ...REASONING_EFFORTS]),
  autoContinue: z.boolean(),
  rotateTurnMinutes: z.number().int().min(0).max(120),
  rotateStopFallback: z.boolean(),
  autoSelectSkills: z.boolean(),
  planBackend: z.enum(['chatgpt', 'api']),
  goalBackend: z.enum(['chatgpt', 'api', 'templates']),
  loopBackend: z.enum(['chatgpt', 'api']),
  helperModel: z.string().trim().min(1).max(80),
  helperReasoning: z.enum(REASONING_EFFORTS),
  reviewerModel: z.string().trim().max(80)
}).partial();

function nodeSettingsView() {
  if (!nodeConnectionState) return {};
  const { multiAgent: agents, ui, goal } = getConfig();
  return { nodeSettings: {
    connectionState: nodeConnectionState(),
    maxWorkers: agents.maxWorkers,
    globalMaxWorkers: agents.globalMaxWorkers ?? 0,
    chatsAtOnce: agents.chatsAtOnce ?? 0,
    defaultModel: agents.defaultModel ?? '',
    defaultReasoning: agents.defaultReasoning ?? '',
    wakePrimeOnWorkerFinish: agents.wakePrimeOnWorkerFinish === true,
    waitForSubAgents: agents.waitForSubAgents === true,
    recoverAgentTabs: agents.recoverAgentTabs === true,
    archiveWorkerChats: agents.archiveWorkerChats === true,
    autoWorktrees: agents.autoWorktrees === true,
    defaultChatModel: ui.defaultChatModel ?? '',
    defaultChatReasoning: ui.defaultChatReasoning ?? '',
    autoContinue: ui.autoContinue !== false,
    rotateTurnMinutes: ui.rotateTurnMinutes ?? 30,
    rotateStopFallback: ui.rotateStopFallback !== false,
    autoSelectSkills: ui.autoSelectSkills === true,
    planBackend: ui.planBackend ?? 'chatgpt',
    goalBackend: goal.backend ?? 'chatgpt',
    loopBackend: goal.loopBackend ?? 'chatgpt',
    helperModel: goal.helperModel ?? DEFAULT_HELPER_CHAT_MODEL,
    helperReasoning: goal.helperReasoning ?? 'high',
    reviewerModel: goal.reviewerModel ?? ''
  }, agentSettingsMeta: { multiAgentEnabled: agents.enabled, models: getChatModels().models } };
}

export function browserWorkspaceAvailable(): boolean {
  return process.env.COS_BROWSER_WORKSPACE === '1' && key !== null;
}

/** The regular companion pairing is automatic. Workspace actions need an explicit local grant. */
export function workspaceWorkerWindow(): boolean {
  return browserWorkspaceAvailable() && getConfig().ui.chatBrowser === 'firefox';
}

export async function initBrowserWorkspace(userData: string): Promise<void> {
  if (process.env.COS_BROWSER_WORKSPACE !== '1') return;
  const file = path.join(userData, 'browser-workspace.key');
  try {
    await writeFile(file, randomBytes(32).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = await lstat(file);
  if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) || stat.size > 64)
    throw new Error('The browser workspace key must be a private local file.');
  const saved = (await readFile(file, 'utf8')).trim();
  if (!keyPattern.test(saved)) throw new Error('The browser workspace key is invalid.');
  key = Buffer.from(saved);
}

const chat = z.object({ conversationId: z.string().regex(/^[0-9a-z-]{8,64}$/i), key: z.string().regex(keyPattern) });
const input = chat.extend({
  action: z.literal('queue'), id: inputArgs.shape.id, dueAt: inputArgs.shape.dueAt,
  text: inputArgs.shape.text, stages: inputArgs.shape.stages,
  mode: z.enum(['auto', 'after-turn']), objective: inputArgs.shape.objective
});
const actions = z.discriminatedUnion('action', [
  chat.extend({ action: z.literal('state') }),
  chat.extend({ action: z.literal('plan'), id: z.string().uuid(), text: z.string().trim().min(1).max(MAX_TASK_REQUEST_CHARS) }),
  input,
  chat.extend({ action: z.literal('cancel'), id: inputArgs.shape.id }),
  chat.extend({ action: z.literal('open-workers') })
]);
const folderPath = z.string().min(1).max(4096);
const permissions = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), key: z.string().regex(keyPattern) }),
  z.strictObject({ action: z.literal('approve'), key: z.string().regex(keyPattern), path: folderPath }),
  z.strictObject({ action: z.literal('revoke'), key: z.string().regex(keyPattern), path: folderPath, name: z.string().min(1).max(32) }),
  z.strictObject({ action: z.literal('settings'), key: z.string().regex(keyPattern), settings: workerSettings })
]);

export async function browserWorkspacePermissions(raw: unknown): Promise<{ status: number; body: unknown }> {
  if (!browserWorkspaceAvailable() || !key) return { status: 404, body: { error: 'workspace_disabled' } };
  const parsed = permissions.safeParse(raw);
  if (!parsed.success) return { status: 400, body: { error: 'invalid_request' } };
  const request = parsed.data;
  if (!timingSafeEqual(key, Buffer.from(request.key))) return { status: 403, body: { error: 'workspace_key_invalid' } };
  try {
    if (request.action === 'approve') {
      const folder = request.path;
      await approveFolder(folder === '~' || folder.startsWith('~/') ? homedir() + folder.slice(1) : folder);
    } else if (request.action === 'revoke') {
      await revokeFolder(request.name, request.path);
    } else if (request.action === 'settings') {
      if (!nodeConnectionState) return { status: 404, body: { error: 'node_settings_unavailable' } };
      const { defaultChatModel, defaultChatReasoning, autoContinue, rotateTurnMinutes, rotateStopFallback,
        autoSelectSkills, planBackend, goalBackend, loopBackend, helperModel, helperReasoning, reviewerModel,
        ...agentPatch } = request.settings;
      // A settings form can stay open while other windows write config. Apply only changed fields
      // inside the existing durable mutation queue; never replace the whole config or expose secrets.
      await updateConfig(config => ({ ...config,
        multiAgent: { ...config.multiAgent, ...agentPatch },
        ui: { ...config.ui,
          ...(defaultChatModel !== undefined ? { defaultChatModel: defaultChatModel || undefined } : {}),
          ...(defaultChatReasoning !== undefined ? { defaultChatReasoning: defaultChatReasoning || undefined } : {}),
          ...(autoContinue !== undefined ? { autoContinue } : {}),
          ...(rotateTurnMinutes !== undefined ? { rotateTurnMinutes } : {}),
          ...(rotateStopFallback !== undefined ? { rotateStopFallback } : {}),
          ...(autoSelectSkills !== undefined ? { autoSelectSkills } : {}),
          ...(planBackend !== undefined ? { planBackend } : {}) },
        goal: { ...config.goal,
          ...(goalBackend !== undefined ? { backend: goalBackend } : {}),
          ...(loopBackend !== undefined ? { loopBackend } : {}),
          ...(helperModel !== undefined ? { helperModel } : {}),
          ...(helperReasoning !== undefined ? { helperReasoning } : {}),
          ...(reviewerModel !== undefined ? { reviewerModel } : {}) }
      }), (next, previous) => {
        if (next.goal.backend !== previous.goal.backend || next.goal.loopBackend !== previous.goal.loopBackend ||
            next.goal.helperModel !== previous.goal.helperModel || next.goal.helperReasoning !== previous.goal.helperReasoning)
          retireGoalDrafts();
      });
    }
    return { status: 200, body: { roots: getConfig().roots.map(({ name, path }) => ({ name, path })), ...nodeSettingsView() } };
  } catch (error) {
    return { status: 409, body: { error: error instanceof Error ? error.message : 'workspace_request_failed' } };
  }
}

const projectInput = (row: Awaited<ReturnType<typeof enqueueInput>>) => ({
  id: row.id, text: row.text, mode: row.requestedMode ?? row.mode, state: row.state, error: row.error ?? null
});

export async function browserWorkspace(raw: unknown): Promise<{ status: number; body: unknown }> {
  if (!browserWorkspaceAvailable() || !key) return { status: 404, body: { error: 'workspace_disabled' } };
  const parsed = actions.safeParse(raw);
  if (!parsed.success) return { status: 400, body: { error: 'invalid_request' } };
  const request = parsed.data;
  if (!timingSafeEqual(key, Buffer.from(request.key))) return { status: 403, body: { error: 'workspace_key_invalid' } };

  const session = await findSessionByConversation(request.conversationId, { requireUnique: true });
  if (!session || session.conversationId !== request.conversationId)
    return { status: 409, body: { error: 'chat_not_recorded' } };
  if (session.origin?.kind === 'worker' || session.origin?.kind === 'helper' || isChatBlocked(request.conversationId))
    return { status: 403, body: { error: 'chat_unavailable' } };

  const ownQueue = async () => (await listInputs()).filter(row =>
    row.sessionId === session.id && row.conversationId === request.conversationId && !row.purpose &&
    !row.recovery && !row.scheduled && !row.opening && !row.finishOwner &&
    (row.state === 'queued' || row.state === 'browser' || row.state === 'failed'));

  try {
    switch (request.action) {
      case 'state': {
        const runId = currentRunId(request.conversationId);
        const workers = runId === null ? [] : swarmState(runId).agents.filter(agent => agent.role === 'worker')
          .map(({ id, label, state }) => ({ id, label, state }));
        return { status: 200, body: { queue: (await ownQueue()).slice(0, 40).map(projectInput), workers, separateWorkers: workspaceWorkerWindow() } };
      }
      case 'plan': {
        const backend = getConfig().ui.planBackend ?? 'chatgpt';
        const stages = await runTaskRequest(request.id, JSON.stringify(['workspace-plan', session.id, request.text, backend]),
          signal => draftTaskPlan(request.text, backend, undefined, signal), () => {});
        return { status: 200, body: { stages } };
      }
      case 'queue': {
        if (Math.abs(Date.now() - request.dueAt) > 15 * 60_000) return { status: 400, body: { error: 'expired_request' } };
        // The existing outbox owns framing, checkpoint creation, skill selection and delivery.
        const row = await enqueueInput({
          sessionId: session.id, id: request.id, text: request.text, mode: request.mode,
          dueAt: request.dueAt, model: null, reasoningEffort: null,
          authoredSource: request.objective ? 'objective' : 'text',
          ...(request.objective ? { objective: request.objective, stages: request.stages } : {})
        }, undefined, { conversationId: request.conversationId });
        return { status: 200, body: { input: projectInput(row) } };
      }
      case 'cancel': {
        const row = (await ownQueue()).find(input => input.id === request.id);
        const cancelled = row && await cancelInput(row.id, request.conversationId);
        return { status: cancelled ? 200 : 409, body: { ok: cancelled === true } };
      }
      case 'open-workers':
        return workspaceWorkerWindow() ? { status: 200, body: { ok: true } }
          : { status: 409, body: { error: 'separate_browser_disabled' } };
    }
  } catch (error) {
    return { status: 409, body: { error: error instanceof Error ? error.message : 'workspace_request_failed' } };
  }
}
