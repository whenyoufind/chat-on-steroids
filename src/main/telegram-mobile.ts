import { createHash } from 'node:crypto';
import type { ChatModelOption } from '../shared/chat-models.js';
import { isReasoningEffort, type ReasoningEffort } from '../shared/session.js';
import type { InputArgs, InputEntry } from './session/input.js';
import type { InputAttachment } from '../shared/input.js';
import { redactSecretText } from './redaction.js';
import type { TopicMessageRef } from './telegram-transcript.js';
import type { TelegramLink } from './telegram.js';

export type MobileSelection = { model: string; reasoningEffort: ReasoningEffort };
export type MobileFile = { id: string; name: string; size?: number };
export type MobileAsset = { id: string; name: string };
export type MobileSend = {
  sessionId: string; opening: boolean; projectId: string | null; inputId: string;
  automation?: 'off' | 'goal' | 'loop';
  text: string; selection: MobileSelection | null; file?: MobileFile; messageTime: number;
};
export type MobileResult = 'sent' | 'queued' | 'off' | 'refused' | 'failed' | 'duplicate' | 'model' | 'file' | 'project';
export type MobileWorker = { id: string; runId: string; label: string; state: string; allocationId?: string; turnId?: string; conversationId?: string };
export interface MobileBackend {
  history?(id: string): Promise<string>;
  historyPage?(id: string, before?: number): Promise<{ text: string; before?: number; anchor?: number }>;
  activity?(id: string): Promise<string>;
  recovery?(id: string, ref: TopicMessageRef): Promise<string | null>;
  setAutomation?(id: string, mode: 'off' | 'goal' | 'loop', current: () => boolean): Promise<boolean>;
  workers?(id: string): Promise<MobileWorker[]>;
  stopWorker?(id: string, worker: MobileWorker, current: () => boolean): Promise<boolean>;
  messageWorker?(id: string, worker: MobileWorker, text: string, current: () => boolean): Promise<boolean>;
  allowed(): boolean;
  projects(): Promise<{ id: string; name: string }[]>;
  models(): ChatModelOption[];
  send(input: MobileSend, current: () => boolean, download: (file: MobileFile) => Promise<Uint8Array>): Promise<MobileResult>;
  plan(id: string): Promise<{ step: string; status: 'pending' | 'in_progress' | 'completed' }[]>;
  progress(id: string): Promise<{ activity?: string; queued: number; issue?: boolean; model?: string; turnId?: string; opening?: 'pending' | 'sent' | 'failed' | 'unknown' }>;
  images(id: string): Promise<MobileAsset[]>;
  image(id: string, assetId: string): Promise<{ name: string; bytes: Uint8Array } | null>;
}

export function validMobileSelection(value: unknown): value is MobileSelection {
  const x = value as Partial<MobileSelection> | null;
  return !!x && typeof x.model === 'string' && x.model.length > 0 && x.model.length <= 80 && isReasoningEffort(x.reasoningEffort);
}
export function selectionAvailable(models: ChatModelOption[], selection: MobileSelection | null): boolean {
  return !selection || models.some(m => m.id === selection.model && m.efforts.includes(selection.reasoningEffort));
}

/** Stable input identity for the same Telegram message, independent of polling offset/restart. */
export function mobileInputId(link: TelegramLink, messageId: number): string {
  const bytes = createHash('sha256').update(JSON.stringify([link.botName, link.userId, link.chatId, link.linkedAt, messageId])).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 15) | 64; bytes[8] = (bytes[8]! & 63) | 128;
  const h = bytes.toString('hex');
  return [h.slice(0,8), h.slice(8,12), h.slice(12,16), h.slice(16,20), h.slice(20)].join('-');
}

/** Match the existing control API's redaction, plus Telegram tokens. This is not a DLP guarantee. */
export function mobileText(text: string): string {
  return redactSecretText(text).replace(/\b\d{5,15}:[A-Za-z0-9_-]{30,64}\b/g, '[redacted]')
    .replace(/\b([A-Z_]*(?:TOKEN|PASSWORD|SECRET|API_KEY)[A-Z_]*)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1=[redacted]');
}
export const MOBILE_FILE_LIMIT = 20 * 1024 * 1024;

export interface MobileSubmitDeps {
  allowed(): boolean;
  models(): ChatModelOption[];
  project(id: string): Promise<boolean>;
  session(id: string): Promise<{ conversationId: string | null; activeTurnId?: string | null; origin?: { kind: string } | null } | null>;
  inputs(): Promise<readonly InputEntry[]>;
  stage(name: string, bytes: Uint8Array): Promise<InputAttachment>;
  followUpQueues(): boolean;
  send(input: InputArgs): Promise<InputEntry>;
}

/** Admission only, never a parallel send path. The durable outbox and browser own delivery. */
export async function submitMobile(deps: MobileSubmitDeps, input: MobileSend, current: () => boolean,
  download: (file: MobileFile) => Promise<Uint8Array>): Promise<MobileResult> {
  const allowed = () => current() && deps.allowed();
  if (!allowed()) return 'off';
  try {
    if ((await deps.inputs()).some(row => row.id === input.inputId)) return 'duplicate';
    const session = await deps.session(input.sessionId);
    if (input.opening ? !!session : !session?.conversationId || session.origin?.kind === 'worker' || session.origin?.kind === 'helper') return 'refused';
    if (input.opening && input.projectId && !await deps.project(input.projectId)) return 'project';
    if (!selectionAvailable(deps.models(), input.selection)) return 'model';
    if (!allowed()) return 'off';
    let attachments: InputAttachment[] | undefined;
    if (input.file) {
      try {
        const bytes = await download(input.file);
        if (!allowed()) return 'off';
        if (!bytes.length || bytes.length > MOBILE_FILE_LIMIT) return 'file';
        attachments = [await deps.stage(input.file.name, bytes)];
      } catch { return 'file'; }
    }
    if (input.opening && input.projectId && !await deps.project(input.projectId)) return 'project';
    const latest = await deps.session(input.sessionId);
    if (input.opening ? !!latest : !latest?.conversationId || latest.conversationId !== session?.conversationId || latest.origin?.kind === 'worker' || latest.origin?.kind === 'helper') return 'refused';
    if (!selectionAvailable(deps.models(), input.selection)) return 'model';
    if (!allowed()) return 'off';
    const mode = latest?.activeTurnId && (deps.followUpQueues() || !!input.selection || !!attachments) ? 'after-turn' : 'auto';
    const row = await deps.send({ id: input.inputId, sessionId: input.opening ? null : input.sessionId,
      ...(input.opening && input.projectId ? { projectId: input.projectId } : {}), text: input.text,
      mode, dueAt: input.messageTime, model: input.selection?.model ?? null, reasoningEffort: input.selection?.reasoningEffort ?? null,
      ...(attachments ? { attachments } : {}), ...(input.opening && input.automation !== undefined ? { automation: input.automation } : {}), authoredSource: 'text', via: 'telegram' });
    return row.state === 'failed' || row.state === 'cancelled' ? 'failed' : row.mode === 'after-turn' || row.mode === 'finish' ? 'queued' : 'sent';
  } catch { return 'failed'; }
}
