/**
 * Minimal ntfy (https://ntfy.sh) publisher, shared by TrackSync ("send test") and the tracker
 * (update notifications). Uses ntfy's JSON publish so titles and messages can hold any
 * character; plain header-based publishing can't carry non-ASCII text.
 */

export interface NtfyTarget {
  /** Base URL of the ntfy server, e.g. https://ntfy.example.com */
  url: string;
  topic: string;
  /** Access token (Bearer) for servers with authentication. */
  token?: string | null;
}

export interface NtfyMessage {
  title: string;
  message: string;
  /** URL opened when the notification is tapped. */
  click?: string;
  tags?: string[];
  /** 1 (min) … 5 (max). */
  priority?: number;
}

export function normaliseNtfy(input: { url?: unknown; topic?: unknown; token?: unknown }): { target: NtfyTarget | null; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const url = typeof input.url === 'string' ? input.url.trim().replace(/\/+$/, '') : '';
  const topic = typeof input.topic === 'string' ? input.topic.trim() : '';
  const token = typeof input.token === 'string' && input.token.trim() ? input.token.trim() : null;
  if (!url && !topic && !token) return { target: null, errors };
  if (!/^https?:\/\/[^\s/]+/i.test(url)) errors.url = 'Enter the ntfy server address, starting with http:// or https://';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) errors.topic = 'A topic is 1–64 letters, digits, - or _';
  return Object.keys(errors).length ? { target: null, errors } : { target: { url, topic, token }, errors };
}

export async function sendNtfy(target: NtfyTarget, msg: NtfyMessage, fetchImpl: typeof fetch = fetch): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (target.token) headers.Authorization = `Bearer ${target.token}`;
  const res = await fetchImpl(target.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ topic: target.topic, title: msg.title, message: msg.message, click: msg.click, tags: msg.tags, priority: msg.priority }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`ntfy answered HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  }
}
