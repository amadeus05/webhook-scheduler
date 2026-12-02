import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { buildServer } from './api/server.js';
import { DeliveryWorker } from './worker/delivery.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  const worker = new DeliveryWorker(pool, config);
  const app = buildServer(pool, config, worker);

  pool.on('error', (err) => {
    app.log.warn({ err }, 'Idle database connection failed');
  });

  const keepAliveTimer = setInterval(() => {
    pool.query('SELECT 1').catch((err: unknown) => {
      app.log.warn({ err }, 'Database keepalive query failed');
    });
  }, config.dbKeepaliveIntervalMs);
  keepAliveTimer.unref();

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down');
    clearInterval(keepAliveTimer);
    await app.close();
    await worker.stop();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
  app.log.info({ port: config.port, host: config.host }, 'Server started');
  worker.start();
}

main().catch((err: unknown) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
