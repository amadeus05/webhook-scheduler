import crypto from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { AppConfig } from '../config.js';
import { hashApiKey } from '../security/crypto.js';
import { SlidingWindowRateLimiter } from '../security/rateLimit.js';
import type { ProjectRow } from '../services/projects.js';
import type { DeliveryWorker } from '../worker/delivery.js';
import { registerAdminRoutes } from './admin.js';

const MAX_PAYLOAD_BYTES = 16 * 1024;
const RFC3339_TZ_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface JobRow {
  id: string;
  project_id: string;
  type: string;
  payload: Record<string, unknown>;
  idempotency_key: string;
  run_at: Date;
  next_attempt_at: Date;
  status: 'pending' | 'running' | 'delivered' | 'failed' | 'cancelled';
  attempt_count: number;
  max_attempts: number;
  lease_token: string | null;
  lease_until: Date | null;
  created_at: Date;
  finished_at: Date | null;
}

interface AuthedRequest extends FastifyRequest {
  project?: ProjectRow;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function serializeJob(job: JobRow) {
  return {
    id: job.id,
    project_id: job.project_id,
    type: job.type,
    payload: job.payload,
    idempotency_key: job.idempotency_key,
    run_at: job.run_at.toISOString(),
    next_attempt_at: job.next_attempt_at.toISOString(),
    status: job.status,
    attempt_count: job.attempt_count,
    max_attempts: job.max_attempts,
    created_at: job.created_at.toISOString(),
    finished_at: job.finished_at ? job.finished_at.toISOString() : null,
  };
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function buildServer(
  pool: Pool,
  config: AppConfig,
  worker: DeliveryWorker
): FastifyInstance {
  const app = Fastify({
    logger: {
      redact: ['req.headers.authorization', 'req.headers["x-internal-key"]'],
    },
    bodyLimit: 64 * 1024,
  });

  const rateLimiter = new SlidingWindowRateLimiter(config.rateLimitPerMinute, 60_000);
  const startedAt = new Date();

  async function authenticateProject(
    request: AuthedRequest,
    reply: FastifyReply
  ): Promise<void> {
    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      await reply.code(401).send({ error: 'Unauthorized' });
      return;
    }
    const apiKey = authHeader.slice('Bearer '.length).trim();
    if (!apiKey) {
      await reply.code(401).send({ error: 'Unauthorized' });
      return;
    }

    const keyHash = hashApiKey(apiKey);
    const res = await pool.query<ProjectRow>(
      'SELECT * FROM projects WHERE api_key_hash = $1 AND enabled = TRUE',
      [keyHash]
    );
    const project = res.rows[0];
    if (!project) {
      await reply.code(401).send({ error: 'Unauthorized' });
      return;
    }

    if (!rateLimiter.allow(project.id)) {
      await reply.code(429).send({ error: 'Rate limit exceeded' });
      return;
    }

    request.project = project;
  }

  app.get('/health', async () => {
    return { status: 'ok' };
  });

  app.get('/uptime', async () => {
    return {
      startedAt: startedAt.toISOString(),
      uptimeSeconds: Math.floor((Date.now() - startedAt.getTime()) / 1000),
    };
  });

  app.post('/internal/wake', async (request, reply) => {
    const authHeader = request.headers.authorization;
    const headerKey =
      typeof request.headers['x-internal-key'] === 'string'
        ? request.headers['x-internal-key']
        : undefined;
    const bearerKey = authHeader?.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : undefined;
    const providedKey = bearerKey ?? headerKey;

    if (!providedKey || !timingSafeEqualStr(providedKey, config.internalWakeKey)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }

    const nextCheckAt = await worker.wakeAndGetNextCheck();
    return {
      woken: true,
      next_check_at: nextCheckAt ? nextCheckAt.toISOString() : null,
    };
  });

  app.post('/jobs', { preHandler: authenticateProject }, async (request: AuthedRequest, reply) => {
    const project = request.project!;
    const body = request.body;

    if (!isPlainObject(body)) {
      return reply.code(400).send({ error: 'Request body must be a JSON object' });
    }

    const { type, run_at, payload, idempotency_key } = body;

    if (typeof type !== 'string' || type.trim() === '') {
      return reply.code(400).send({ error: 'Invalid type' });
    }
    if (!project.allowed_types.includes(type)) {
      return reply.code(400).send({ error: `Job type '${type}' is not allowed for this project` });
    }

    if (typeof run_at !== 'string' || !RFC3339_TZ_REGEX.test(run_at)) {
      return reply.code(400).send({ error: 'run_at must be an RFC 3339 timestamp with timezone' });
    }
    const runAtDate = new Date(run_at);
    if (Number.isNaN(runAtDate.getTime())) {
      return reply.code(400).send({ error: 'Invalid run_at timestamp' });
    }

    if (!isPlainObject(payload)) {
      return reply.code(400).send({ error: 'payload must be a JSON object' });
    }
    const payloadBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    if (payloadBytes > MAX_PAYLOAD_BYTES) {
      return reply.code(400).send({ error: 'payload exceeds 16 KiB limit' });
    }

    if (typeof idempotency_key !== 'string' || idempotency_key.trim() === '') {
      return reply.code(400).send({ error: 'idempotency_key must be a non-empty string' });
    }

    const client = await pool.connect();
    let inserted: JobRow;
    try {
      await client.query('BEGIN');

      // Serialize job creation within a project so the limit check and insert stay together.
      const locked = await client.query(
        'SELECT id FROM projects WHERE id = $1 AND enabled = TRUE AND api_key_hash = $2 FOR NO KEY UPDATE',
        [project.id, project.api_key_hash]
      );
      if (locked.rowCount === 0) {
        await client.query('COMMIT');
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      const existingRes = await client.query<JobRow>(
        'SELECT * FROM jobs WHERE project_id = $1 AND idempotency_key = $2',
        [project.id, idempotency_key]
      );
      const existing = existingRes.rows[0];
      if (existing) {
        const sameData = existing.type === type &&
          existing.run_at.getTime() === runAtDate.getTime() &&
          deepEqual(existing.payload, payload);
        await client.query('COMMIT');

        if (!sameData) {
          return reply.code(409).send({ error: 'Idempotency key conflict with different job data' });
        }
        return reply.code(200).send(serializeJob(existing));
      }

      const countRes = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM jobs WHERE project_id = $1 AND status = 'pending'`,
        [project.id]
      );
      const pendingCount = Number.parseInt(countRes.rows[0]?.count ?? '0', 10);
      if (pendingCount >= config.maxPendingJobsPerProject) {
        await client.query('COMMIT');
        return reply.code(429).send({ error: 'Pending jobs limit exceeded for project' });
      }

      const insertRes = await client.query<JobRow>(
        `INSERT INTO jobs (project_id, type, payload, idempotency_key, run_at, next_attempt_at)
         VALUES ($1, $2, $3::jsonb, $4, $5, $5)
         RETURNING *`,
        [project.id, type, JSON.stringify(payload), idempotency_key, runAtDate]
      );
      const job = insertRes.rows[0];
      if (!job) throw new Error('Job insert returned no row');
      inserted = job;
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    await worker.notifyNewJob(inserted.next_attempt_at);
    return reply.code(201).send(serializeJob(inserted));
  });

  app.get('/jobs/:id', { preHandler: authenticateProject }, async (request: AuthedRequest, reply) => {
    const project = request.project!;
    const { id } = request.params as { id: string };
    if (!UUID_REGEX.test(id)) {
      return reply.code(404).send({ error: 'Job not found' });
    }

    const res = await pool.query<JobRow>(
      'SELECT * FROM jobs WHERE id = $1 AND project_id = $2',
      [id, project.id]
    );
    const job = res.rows[0];
    if (!job) {
      return reply.code(404).send({ error: 'Job not found' });
    }

    return serializeJob(job);
  });

  app.delete('/jobs/:id', { preHandler: authenticateProject }, async (request: AuthedRequest, reply) => {
    const project = request.project!;
    const { id } = request.params as { id: string };
    if (!UUID_REGEX.test(id)) {
      return reply.code(404).send({ error: 'Job not found' });
    }

    const res = await pool.query<JobRow>(
      `UPDATE jobs
       SET status = 'cancelled', finished_at = NOW()
       WHERE id = $1 AND project_id = $2 AND status = 'pending'
       RETURNING *`,
      [id, project.id]
    );

    if (res.rowCount && res.rowCount > 0) {
      return reply.code(204).send();
    }

    const existingRes = await pool.query<Pick<JobRow, 'status'>>(
      'SELECT status FROM jobs WHERE id = $1 AND project_id = $2',
      [id, project.id]
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      return reply.code(404).send({ error: 'Job not found' });
    }
    if (existing.status === 'cancelled') {
      return reply.code(204).send();
    }
    return reply.code(409).send({ error: `Cannot cancel job in status '${existing.status}'` });
  });

  registerAdminRoutes(app, pool, config, worker);

  return app;
}
