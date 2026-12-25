import { buildPinguServer } from './api/server.ts';

const port = Number(process.env['PORT'] ?? 3000);
const host = process.env['HOST'] ?? '0.0.0.0';

const { app } = await buildPinguServer({
  dbPath: process.env['PINGU_DB_PATH'],
  pollIntervalMs: Number(process.env['PINGU_POLL_MS'] ?? 1000),
});

const shutdown = async () => {
  await app.close();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

await app.listen({ port, host });
console.log(`PINGU server listening on http://${host}:${port}`);
