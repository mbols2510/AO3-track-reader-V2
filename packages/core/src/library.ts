/**
 * Calls from the reader / extension to the user's tracker: "Save to library" and sharing the
 * user's AO3 login. Shared so both hosts behave the same (and so it is unit-testable).
 */
export type LibraryCategory = 'regular' | 'adult';
export type LibraryResult = { ok: true; path: string } | { ok: false; error: string };

const base = (url: string) => url.trim().replace(/\/+$/, '');
const keyHeader = (key?: string): Record<string, string> => (key?.trim() ? { 'X-Api-Key': key.trim() } : {});

/** POST /api/library/save. The tracker may take up to a minute (AO3 rate limiter), so the timeout is generous. */
export async function saveToLibrary(
  trackerUrl: string, apiKey: string | undefined, workid: number, category: LibraryCategory,
  fetchFn: typeof fetch = fetch, timeoutMs = 120_000,
): Promise<LibraryResult> {
  if (!trackerUrl.trim()) return { ok: false, error: 'No tracker is set up' };
  try {
    const r = await fetchFn(`${base(trackerUrl)}/api/library/save`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...keyHeader(apiKey) },
      body: JSON.stringify({ workid, category }), signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await r.json().catch(() => ({}))) as { ok?: boolean; path?: string; error?: string };
    if (r.ok && body.ok !== false) return { ok: true, path: String(body.path ?? '') };
    if (r.status === 401) return { ok: false, error: 'Wrong or missing tracker API key' };
    if (r.status === 404 && !body.error) return { ok: false, error: 'Your tracker is too old for this (update it)' };
    return { ok: false, error: body.error || `Tracker returned HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, error: `Couldn't reach the tracker: ${(e as Error).message}` };
  }
}

export interface CookieLike { name: string; value: string }

/** Cookie names the tracker needs to act as the logged-in user. */
export const AO3_LOGIN_COOKIES = ['_otwarchive_session', 'remember_user_token', 'user_credentials'];

/** "name=value; name2=value2" from the login cookies, or null when not logged in. */
export function ao3CookieHeader(cookies: CookieLike[]): string | null {
  const wanted = AO3_LOGIN_COOKIES.map((n) => cookies.find((c) => c.name === n)).filter((c): c is CookieLike => !!c && !!c.value);
  // The session cookie alone also exists for anonymous visitors; a login shows as remember_user_token / user_credentials.
  if (!wanted.some((c) => c.name !== '_otwarchive_session')) return null;
  return wanted.map((c) => `${c.name}=${c.value}`).join('; ');
}

/** PUT /api/ao3-cookie. Never logs or throws the cookie value. */
export async function putAo3Cookie(trackerUrl: string, apiKey: string | undefined, cookie: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
  try {
    const r = await fetchFn(`${base(trackerUrl)}/api/ao3-cookie`, {
      method: 'PUT', headers: { 'content-type': 'application/json', ...keyHeader(apiKey) },
      body: JSON.stringify({ cookie }), signal: AbortSignal.timeout(15_000),
    });
    return r.ok;
  } catch { return false; }
}
