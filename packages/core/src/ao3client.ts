import { Ao3RateLimiter, RateLimitedError, parseRetryAfter, type Priority } from './ratelimit.ts';
import { AO3_ORIGIN } from './ao3url.ts';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface Ao3ClientOptions {
  limiter: Ao3RateLimiter;
  fetch?: FetchLike;
  userAgent?: string;
  /** Automatic retries after a rate-limit pause before giving up. */
  maxRateLimitRetries?: number;
  /** Extra headers (e.g. Cookie for a logged-in session). A function is evaluated on every request, so a cookie set later takes effect at once. */
  headers?: Record<string, string> | (() => Record<string, string>);
  /** Rate-limit retries for low/idle priority requests (default: same as maxRateLimitRetries). Background jobs prefer 0: they are rescheduled later instead of probing again. */
  backgroundRetries?: number;
  /** Called when a request that carried a Cookie header was bounced to AO3's login page (the session expired). */
  onSessionExpired?: () => void;
  /** Called with what AO3 actually answered whenever it rate limits us (for diagnostics; never contains cookie values). */
  onRateLimited?: (info: RateLimitInfo) => void;
  /** Override the AO3 origin (testing only). */
  origin?: string;
}

export interface RateLimitInfo {
  at: string;
  /** Path and query that was refused (no host). */
  url: string;
  status: number;
  retryAfter: string | null;
  server: string | null;
  cfRay: string | null;
  cfMitigated: string | null;
  contentType: string | null;
  /** True when the request carried an AO3 login cookie (the cookie itself is never recorded). */
  sentCookie: boolean;
  userAgent: string;
  /** First words of the page AO3 sent back. */
  body: string;
}

export class Ao3HttpError extends Error {
  constructor(public readonly status: number, url: string, detail = '') {
    super(`AO3 returned HTTP ${status} for ${url.replace(/\?.*$/, '')}${detail ? ` (${detail})` : ''}`);
    this.name = 'Ao3HttpError';
  }
}

/** Heuristic for AO3's rate-limit page, which is sometimes served with odd status codes. */
export function looksRateLimited(status: number, body: string): boolean {
  if (status === 429) return true;
  if (status >= 400 && body.length < 5000 && /retry later/i.test(body)) return true;
  return false;
}

/**
 * Rate-limited HTML fetcher for AO3. All traffic to archiveofourown.org from
 * a process should go through one instance so the limit is shared.
 */
export class Ao3Client {
  readonly limiter: Ao3RateLimiter;
  private readonly fetchImpl: FetchLike;
  private readonly ua: string;
  private readonly maxRetries: number;
  private readonly headers: Record<string, string> | (() => Record<string, string>);
  private readonly bgRetries: number;
  private readonly onSessionExpired?: () => void;
  private readonly onRateLimited?: (info: RateLimitInfo) => void;
  private inflight = new Map<string, Promise<string>>();
  private readonly origin: string;

  constructor(opts: Ao3ClientOptions) {
    this.limiter = opts.limiter;
    this.fetchImpl = opts.fetch ?? ((u, i) => fetch(u, i));
    this.ua = opts.userAgent ?? 'Ao3Track/2.0 (self-hosted reading tracker; https://github.com/wench/Ao3-Tracker)';
    this.maxRetries = opts.maxRateLimitRetries ?? 2;
    this.headers = opts.headers ?? {};
    this.bgRetries = opts.backgroundRetries ?? this.maxRetries;
    this.onSessionExpired = opts.onSessionExpired;
    this.onRateLimited = opts.onRateLimited;
    this.origin = opts.origin ?? AO3_ORIGIN;
  }

  /** GET a page as text. Identical concurrent requests are de-duplicated. */
  getHtml(pathOrUrl: string, priority: Priority = 'low', opts: { retries?: number } = {}): Promise<string> {
    const url = new URL(pathOrUrl, this.origin).href;
    const existing = this.inflight.get(url);
    if (existing) return existing;
    const p = this.attempt(url, priority, 0, opts.retries).finally(() => this.inflight.delete(url));
    this.inflight.set(url, p);
    return p;
  }

  private async attempt(url: string, priority: Priority, retry: number, retries?: number): Promise<string> {
    try {
      return await this.limiter.schedule(() => this.once(url), priority);
    } catch (e) {
      const max = retries ?? (priority === 'high' ? this.maxRetries : this.bgRetries);
      if (e instanceof RateLimitedError && retry < max) {
        // The limiter is now paused; re-queue and we'll run once it lifts.
        return this.attempt(url, priority, retry + 1, retries);
      }
      if (e instanceof Ao3HttpError && e.status >= 500 && retry < max) {
        return this.attempt(url, priority, retry + 1, retries);
      }
      throw e;
    }
  }

  private async once(url: string): Promise<string> {
    const extra = typeof this.headers === 'function' ? this.headers() : this.headers;
    const res = await this.fetchImpl(url, {
      headers: { 'User-Agent': this.ua, Accept: 'text/html,application/xhtml+xml', ...extra },
      redirect: 'follow',
    });
    const body = await res.text();
    // A logged-in request that ends on the login page (or gets 401) means the session cookie is no good any more.
    if (extra.Cookie && (res.status === 401 || /\/users\/login(\?|$)/.test(res.url ?? ''))) {
      try { this.onSessionExpired?.(); } catch { /* not our problem */ }
      throw new Ao3HttpError(401, url);
    }
    if (looksRateLimited(res.status, body)) {
      try {
        const h = (n: string) => res.headers.get(n);
        this.onRateLimited?.({
          at: new Date().toISOString(), url: url.replace(/^https?:\/\/[^/]+/, ''), status: res.status,
          retryAfter: h('retry-after'), server: h('server'), cfRay: h('cf-ray'), cfMitigated: h('cf-mitigated'), contentType: h('content-type'),
          sentCookie: !!extra.Cookie, userAgent: this.ua, body: body.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200),
        });
      } catch { /* diagnostics must never break a request */ }
      const until = this.limiter.reportRateLimited(parseRetryAfter(res.headers.get('retry-after')));
      throw new RateLimitedError(until);
    }
    if (res.status >= 500) {
      // AO3 serves 502/503/525 under load; give it a minute.
      this.limiter.reportServerTrouble(60_000);
      const text = body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
      const h = (n: string) => res.headers.get(n);
      throw new Ao3HttpError(res.status, url, [h('server') && `server: ${h('server')}`, h('retry-after') && `retry-after: ${h('retry-after')}`, h('cf-ray') && 'via Cloudflare', text && `"${text}"`].filter(Boolean).join(', '));
    }
    if (!res.ok) throw new Ao3HttpError(res.status, url);
    this.limiter.reportSuccess();
    return body;
  }
}
