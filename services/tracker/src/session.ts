import type { MetaCache } from './cache.ts';

export type CookieStatus = 'none' | 'ok' | 'expired';
export type CookieSource = 'app' | 'env' | null;

/**
 * The AO3 session cookie. A cookie saved through the API wins over AO3_COOKIE. It lives only in the kv
 * table and in memory: it is never logged and never sent back to any client.
 */
export class Ao3Session {
  private app: string | null;
  private expired: boolean;

  constructor(private cache: MetaCache, private envCookie: string | null) {
    this.app = cache.getKv('ao3_cookie');
    this.expired = cache.getKv('ao3_cookie_status') === 'expired';
  }

  /** Evaluated on every AO3 request. */
  cookie(): string | null {
    if (this.app) return this.app;
    return this.envCookie && !this.expired ? this.envCookie : null;
  }

  headers(): Record<string, string> {
    const c = this.cookie();
    return c ? { Cookie: c } : {};
  }

  source(): CookieSource { return this.app ? 'app' : this.cookie() ? 'env' : null; }

  status(): CookieStatus { return this.cookie() ? 'ok' : this.expired ? 'expired' : 'none'; }

  describe() { return { loggedIn: !!this.cookie(), cookieStatus: this.status(), cookieSource: this.source() }; }

  /** Accepts "name=value; name2=value2" or just the value of _otwarchive_session. Returns an error text when it is unusable. */
  static normalise(raw: unknown): { cookie?: string; error?: string } {
    if (typeof raw !== 'string') return { error: 'cookie must be a string' };
    let c = raw.trim().replace(/^cookie:\s*/i, '');
    if (!c) return { error: 'cookie is empty' };
    if (/[\r\n\0]/.test(c)) return { error: 'cookie must be a single line' };
    if (c.length > 8192) return { error: 'cookie is too long' };
    if (!c.includes('=')) c = `_otwarchive_session=${c}`;
    return { cookie: c };
  }

  set(cookie: string) {
    this.app = cookie;
    this.expired = false;
    this.cache.setKv('ao3_cookie', cookie);
    this.cache.setKv('ao3_cookie_status', 'ok');
  }

  clear() {
    this.app = null;
    this.expired = false;
    this.cache.deleteKv('ao3_cookie');
    this.cache.deleteKv('ao3_cookie_status');
  }

  /** AO3 bounced a logged-in request to the login page: forget the cookie(s) until a new one is saved. */
  markExpired() {
    if (!this.cookie()) return;
    this.app = null;
    this.expired = true;
    this.cache.deleteKv('ao3_cookie');
    this.cache.setKv('ao3_cookie_status', 'expired');
  }
}
