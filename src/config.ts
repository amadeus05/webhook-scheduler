export interface AppConfig {
  port: number;
  host: string;
  databaseUrl: string;
  encryptionKey: string;
  internalWakeKey: string;
  wakeScheduler?: { url: string; key: string };
  rateLimitPerMinute: number;
  maxPendingJobsPerProject: number;
  workerBatchSize: number;
  workerLeaseMs: number;
  workerPollMaxSleepMs: number;
  deliveryTimeoutMs: number;
  allowPrivateCallbacks: boolean;
  dbKeepaliveIntervalMs: number;
  adminUser: string;
  adminPassword: string | undefined;
}

function requireEnv(name: string): string {
  const val = process.env[name];
  if (!val || val.trim() === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid integer environment variable ${name}: ${raw}`);
  }
  return parsed;
}

export function loadConfig(): AppConfig {
  const wakeUrl = process.env['WAKE_SCHEDULER_URL']?.trim();
  const wakeKey = process.env['WAKE_SCHEDULER_KEY']?.trim();
  if (wakeUrl || wakeKey) {
    if (!wakeUrl || !wakeKey) throw new Error('WAKE_SCHEDULER_URL and WAKE_SCHEDULER_KEY must be set together');
    const url = new URL(wakeUrl);
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('WAKE_SCHEDULER_URL must be an HTTPS URL without credentials');
    }
  }

  return {
    port: intEnv('PORT', 8000),
    host: process.env['HOST'] ?? '0.0.0.0',
    databaseUrl: requireEnv('DATABASE_URL'),
    encryptionKey: requireEnv('WEBHOOK_SECRET_ENCRYPTION_KEY'),
    internalWakeKey: requireEnv('INTERNAL_WAKE_KEY'),
    ...(wakeUrl && wakeKey ? { wakeScheduler: { url: wakeUrl, key: wakeKey } } : {}),
    rateLimitPerMinute: intEnv('RATE_LIMIT_PER_MINUTE', 120),
    maxPendingJobsPerProject: intEnv('MAX_PENDING_JOBS_PER_PROJECT', 10_000),
    workerBatchSize: intEnv('WORKER_BATCH_SIZE', 25),
    workerLeaseMs: intEnv('WORKER_LEASE_MS', 30_000),
    workerPollMaxSleepMs: intEnv('WORKER_POLL_MAX_SLEEP_MS', 60_000),
    deliveryTimeoutMs: intEnv('DELIVERY_TIMEOUT_MS', 10_000),
    allowPrivateCallbacks: process.env['ALLOW_PRIVATE_CALLBACKS'] === 'true',
    dbKeepaliveIntervalMs: intEnv('DB_KEEPALIVE_INTERVAL_MS', 86_400_000),
    adminUser: process.env['ADMIN_USER']?.trim() || 'admin',
    adminPassword: process.env['ADMIN_PASSWORD']?.trim() || undefined,
  };
}
