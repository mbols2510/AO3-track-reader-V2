// Admin commands inside the merged container:
//   docker compose exec ao3track node cli.js users
// It is the TrackSync CLI pointed at the merged server's sync database.
process.env.DB_PATH ??= process.env.SYNC_DB_PATH || `${process.env.DATA_DIR || '/data'}/tracksync.db`;
await import('../../tracksync/src/cli.ts');
