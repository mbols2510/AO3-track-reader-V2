import type { Scheduler } from './scheduler.ts';
import type { Config } from './config.ts';

/**
 * Compatibility facade over the Scheduler (there is one source of truth for "which works are due").
 * It keeps the old `refresher` status fields and "refresh now" entry point working.
 */
export class Refresher {
  constructor(private scheduler: Scheduler, private config: Config) {}

  get enabled() { return this.scheduler.enabled; }
  get running() { return this.scheduler.running; }
  get lastRun(): number | null { return this.scheduler.lastSlice?.at ?? null; }
  get lastResult(): { works: number; series: number; error?: string } | null {
    const s = this.scheduler.lastSlice;
    return s ? { works: s.works, series: s.series, ...(s.error ? { error: s.error } : {}) } : null;
  }

  /** Starts a slice soon. With `force`, everything counts as due (still processed in bounded slices). */
  async runOnce(force = false) {
    this.scheduler.kick(force);
    return this.lastResult;
  }

  /** Kept for the status payload. */
  get intervalHours() { return this.config.schedule.activeMs / 3600_000; }

  start() { /* the scheduler runs itself */ }
  stop() { /* idem */ }
}
