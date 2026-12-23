import { resolve } from 'node:path';

const num = (v: string | undefined, d: number) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

export function loadConfig(env = process.env) {
  return {
    port: num(env.PORT, 8081),
    host: env.HOST ?? '0.0.0.0',
    dbPath: env.DB_PATH ?? './data/tracker.db',
    tracksyncUrl: env.TRACKSYNC_URL?.replace(/\/+$/, '') || null,
    internalToken: env.INTERNAL_TOKEN || null,
    /** Metadata younger than this is served from cache without asking AO3. */
    cacheTtlMs: num(env.CACHE_TTL_HOURS, 6) * 3600_000,
    /** Kept for compatibility: 0 (together with WATCH_INTERVAL_MINUTES=0) turns the scheduler off. Per-work intervals come from `schedule`. */
    refreshIntervalMs: num(env.REFRESH_INTERVAL_HOURS, 6) * 3600_000,
    /** Sustained pace ≈ 1 request per 18 s (3.3/min); a 429 halves it, and it recovers 10% per clean 10 minutes. */
    limiter: {
      burst: num(env.RATE_BURST, 2),
      refillMs: num(env.RATE_REFILL_SECONDS, 18) * 1000,
      minIntervalMs: num(env.RATE_MIN_INTERVAL_SECONDS, 4) * 1000,
      defaultPauseMs: num(env.RATE_PAUSE_MINUTES, 5) * 60_000,
    },
    /** How often each work is re-checked, by how alive it is. */
    schedule: {
      /** Ongoing, updated within `activeDays`. */
      activeMs: num(env.SCHEDULE_ACTIVE_HOURS, 3) * 3600_000,
      activeDays: num(env.SCHEDULE_ACTIVE_DAYS, 30),
      /** Ongoing, updated between `activeDays` and `dormantDays` ago. */
      midMs: num(env.SCHEDULE_MID_HOURS, 12) * 3600_000,
      dormantDays: num(env.SCHEDULE_DORMANT_DAYS, 180),
      /** Ongoing, not updated for more than `dormantDays`. */
      dormantMs: num(env.SCHEDULE_DORMANT_HOURS, 48) * 3600_000,
      /** Ongoing but untouched for `abandonedDays`: treated like complete. */
      abandonedDays: num(env.SCHEDULE_ABANDONED_DAYS, 730),
      /** Complete (or abandoned). */
      doneMs: num(env.SCHEDULE_DONE_DAYS, 7) * 86400_000,
      /** Series pages. */
      seriesMs: num(env.SCHEDULE_SERIES_HOURS, 24) * 3600_000,
      /** Works AO3 does not return back off from this, doubling each miss (up to 32x). */
      missingMs: num(env.SCHEDULE_MISSING_HOURS, 6) * 3600_000,
      /** Works AO3 answered 404 for (deleted): checked again this rarely, in case one comes back. */
      lostMs: num(env.SCHEDULE_LOST_DAYS, 30) * 86400_000,
      /** Works someone has a reading position in but that are not in any reading list: looked at this rarely, only when nothing else is due. */
      trackedMs: num(env.SCHEDULE_TRACKED_DAYS, 30) * 86400_000,
      /** Request budget of one slice (a search request covers 20 works; a series page or a work-page lookup counts 1). */
      sliceRequests: num(env.SCHEDULE_SLICE_REQUESTS, 15),
      /** Idle time between two slices. */
      sliceGapMs: num(env.SCHEDULE_SLICE_GAP_SECONDS, 90) * 1000,
    },
    /** Byparr / FlareSolverr-style service (e.g. http://192.168.1.10:8191). When set, AO3 pages are fetched through it: a real browser gets past AO3's bot filter. It cannot send the AO3 login cookie. */
    byparrUrl: env.BYPARR_URL || null,
    byparrTimeoutMs: num(env.BYPARR_TIMEOUT_SECONDS, 60) * 1000,
    /** How works are checked: 'page' = each work's own page (one request per work, the default), 'search' = one AO3 search per 20 works. */
    checkVia: (env.AO3_CHECK_VIA === 'search' ? 'search' : 'page') as 'page' | 'search',
    /** Optional AO3 session cookie so restricted (logged-in only) works resolve. */
    ao3Cookie: env.AO3_COOKIE || null,
    /** Testing only: point at a fake AO3. */
    ao3Origin: env.AO3_ORIGIN || undefined,
    userAgent: env.USER_AGENT || 'Ao3Track/2.0 (self-hosted personal reading tracker)',
    /** Where finished EPUBs go, one folder per category. Unset = downloads for that category are off. */
    libraryDirs: {
      regular: env.LIBRARY_DIR_REGULAR ? resolve(env.LIBRARY_DIR_REGULAR) : null,
      adult: env.LIBRARY_DIR_ADULT ? resolve(env.LIBRARY_DIR_ADULT) : null,
    },
    /** How often watched works (notify / auto-download) are checked for updates; 0 turns the watcher off. */
    watchIntervalMs: num(env.WATCH_INTERVAL_MINUTES, 60) * 60_000,
    /** Add every part of a listed series to the reading list. Off unless FOLLOW_SERIES=on: one big series can add hundreds of works. */
    followSeries: env.FOLLOW_SERIES === 'on',
    downloadsDir: env.DOWNLOADS_DIR ? resolve(env.DOWNLOADS_DIR) : null,
    /** When set, /api/* requires this key (X-Api-Key header or Bearer token). Set it before exposing the tracker to the internet. */
    apiKey: env.API_KEY || null,
    /** Optional read-only GitHub token, only needed while the repository is private. */
    githubToken: env.GITHUB_TOKEN || null,
    /** owner/name of the repository; set GITHUB_REPO to an empty value to turn update checks off. */
    githubRepo: env.GITHUB_REPO ?? 'mbols2510/AO3-track-reader-V2',
    /** Testing only: point at a fake GitHub API. */
    githubApi: (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''),
    corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}
export type Config = ReturnType<typeof loadConfig>;
