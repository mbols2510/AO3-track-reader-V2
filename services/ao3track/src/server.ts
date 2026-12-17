import { buildServer } from './app.ts';

const server = await buildServer();
const { app, config } = server;
const shutdown = async () => { await server.close(); process.exit(0); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
await app.listen({ port: config.port, host: config.host });
app.log.info(`Ao3Track at http://${config.host}:${config.port}  (data: ${config.dataDir})`);
