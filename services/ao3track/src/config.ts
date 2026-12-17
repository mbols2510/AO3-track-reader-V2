import { join } from 'node:path';

/**
 * One set of environment variables for the merged server. It derives the two inner configs
 * (sync + tracker) so each keeps its own database file and the two talk to each other over loopback.
 */
export function loadServerConfig(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.PORT || 8080);
  const dataDir = env.DATA_DIR || '/data';
  return {
    port,
    host: env.HOST || '0.0.0.0',
    dataDir,
    selfUrl: `http://127.0.0.1:${port}`,
    syncDb: env.SYNC_DB_PATH || join(dataDir, 'tracksync.db'),
    trackerDb: env.TRACKER_DB_PATH || join(dataDir, 'tracker.db'),
    backupDir: env.BACKUP_DIR || '/backups',
    /** Where the backup schedule and retention you set in the dashboard are remembered. */
    backupSettingsPath: join(dataDir, 'backup-settings.json'),
  };
}
export type ServerConfig = ReturnType<typeof loadServerConfig>;
