import { buildPinguServer } from './api/server.ts';
import { assertProductionEncryptionKey } from './security/cryptoVault.ts';

const port = Number(process.env['PORT'] ?? 3000);
const host = process.env['HOST'] ?? '0.0.0.0';

assertProductionEncryptionKey();

if (process.env['NODE_ENV'] === 'production' && process.env['PINGU_ALLOW_DEV_KEY'] === 'true') {
  console.warn(
    JSON.stringify({
      level: 'warn',
      msg: 'PINGU_ALLOW_DEV_KEY=true in production; disable this once real API keys are provisioned.',
      timestamp: new Date().toISOString(),
    })
  );
}

const logLevel = (process.env['PINGU_LOG_LEVEL'] ?? 'info').trim();

const { app } = await buildPinguServer({
  dbPath: process.env['PINGU_DB_PATH'],
  pollIntervalMs: Number(process.env['PINGU_POLL_MS'] ?? 1000),
  logger: logLevel === 'silent' ? false : { level: logLevel },
});

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(
    JSON.stringify({
      level: 'info',
      msg: `Received ${signal}, shutting down gracefully...`,
      timestamp: new Date().toISOString(),
    })
  );
  await app.close();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ port, host });
console.log(
  JSON.stringify({
    level: 'info',
    msg: `PINGU server listening on http://${host}:${port}`,
    node_env: process.env['NODE_ENV'] ?? 'development',
    timestamp: new Date().toISOString(),
  })
);
