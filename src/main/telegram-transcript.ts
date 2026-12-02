import type { AssetRef, SessionEvent } from '../shared/session.js';
import { authoredTimeOf, settledPositionOf } from '../shared/chronology.js';
import { mobileText } from './telegram-mobile.js';

export interface TopicEvent {
  seq: number;
  origin: number;
  time: number;
  /** Stable message identities, independent of recorder revision or history rehydration. */
  keys?: string[];
  kind: 'user' | 'assistant' | 'skip';
  text?: string;
  incomplete?: true;
}

export interface TopicMessageRef { origin: number; keys?: string[] }
export const matchesTopicMessage = (ref: TopicMessageRef, event: TopicEvent): boolean =>
  ref.origin === event.origin || !!ref.keys?.some(key => event.keys?.includes(key));

export type TopicRead = (id: string, from: number, since?: number, target?: TopicMessageRef) => Promise<TopicEvent[]>;

/** Never export hidden transport framing or automatic instructions. */
export function projectTopicEvent(event: SessionEvent, history = false): TopicEvent {
  const keys: string[] = [];
  if (event.kind === 'user_message' || event.kind === 'assistant_message') {
    const role = event.kind === 'user_message' ? 'user' : 'assistant';
    if (event.messageId) keys.push(role + ':message:' + event.messageId);
    if (event.kind === 'user_message' && event.inputId) keys.push('user:input:' + event.inputId);
    if (event.kind === 'assistant_message' && event.providerMessageId) keys.push('assistant:provider:' + event.providerMessageId);
  }
  const base = { seq: event.seq, origin: 'origin' in event ? event.origin ?? event.seq : event.seq,
    time: authoredTimeOf(event) ?? event.time, ...(keys.length ? { keys } : {}) };
  if (event.kind === 'user_message' && !event.automatic && event.inputDelivery !== 'offered' &&
      (history || event.via !== 'telegram')) {
    const text = event.authoredText ?? (event.source === 'app' ? '' : event.message.text);
    if (text) return { ...base, kind: 'user', text: mobileText(text) };
  }
  if (event.kind === 'assistant_message' && event.final && !event.retracted)
    return { ...base, time: settledPositionOf(event) !== undefined ? event.finalObservedAt ?? base.time : base.time,
      kind: 'assistant', text: mobileText(event.message.text), ...(event.message.truncated ? { incomplete: true as const } : {}) };
  return { ...base, kind: 'skip' };
}

/** A truncated inline record is only a preview, even if the asset cannot be read. */
export async function hydrateTopicEvent(event: SessionEvent, read: (assetId: string) => Promise<string | null>, history = false, since = 0): Promise<TopicEvent> {
  const row = projectTopicEvent(event, history);
  if (row.kind === 'assistant' && event.kind === 'assistant_message' && row.time >= since && event.message.assetId) {
    const full = await read(event.message.assetId).catch(() => null);
    if (full !== null && (!event.message.truncated || full.length === event.message.chars)) {
      row.text = mobileText(full);
      delete row.incomplete;
    }
  }
  return row;
}

/** Compact recorded activity: no tool arguments, results, commands, or provisional calls. */
export function projectTopicActivity(event: SessionEvent): string | null {
  if (event.kind === 'page_tool') return mobileText(event.label).replace(/\s+/g, ' ').slice(0, 120);
  if (event.kind !== 'tool_call' || event.call.attributionMethod !== 'request_id' || event.call.nested) return null;
  const call = event.call;
  const name = mobileText(call.tool).replace(/\s+/g, ' ').slice(0, 120);
  const duration = Number.isFinite(call.durationMs) && call.durationMs >= 0 ? ' · ' + (call.durationMs / 1000).toFixed(1) + 's' : '';
  return (call.outcome === 'ok' ? '✓ ' : '× ') + name + duration;
}

/** Keep the latest recording of each stable message in chronological order. */
export function topicHistoryText(rows: TopicEvent[]): string {
  const keys = new Set<string>();
  return [...rows].reverse().filter(row => {
    if (!row.text || row.kind === 'skip') return false;
    const aliases = ['origin:' + row.origin, ...(row.keys ?? [])];
    const duplicate = aliases.some(key => keys.has(key));
    for (const key of aliases) keys.add(key);
    return !duplicate;
  }).reverse().map(row => (row.kind === 'user' ? 'CoS: ' : 'ChatGPT: ') + (row.incomplete ? '[Incomplete retained answer]\n' : '') + mobileText(row.text!)).join('\n\n');
}

/** Only recorded session-owned bytes, not arbitrary paths or provisional tool results. */
export function topicImageAssets(event: SessionEvent): AssetRef[] {
  const assets = event.kind === 'native_image' && event.previewStatus === 'available' &&
    event.providerStatus === 'finished_successfully' && event.asset ? [event.asset] :
    event.kind === 'tool_call' && event.call.attributionMethod === 'request_id' ? event.call.assets ?? [] : [];
  return assets.filter(asset => ['image/png', 'image/jpeg', 'image/webp'].includes(asset.mimeType));
}
export function topicImageExtension(asset: AssetRef): string {
  return asset.mimeType === 'image/png' ? '.png' : asset.mimeType === 'image/webp' ? '.webp' : '.jpg';
}
