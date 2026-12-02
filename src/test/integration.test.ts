import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { buildServer } from '../api/server.js';
import type { AppConfig } from '../config.js';
import { runMigrations } from '../db/migrate.js';
import { createPool } from '../db/pool.js';
import { signWebhookPayload } from '../security/crypto.js';
import { createProject } from '../services/projects.js';
import { DeliveryWorker, type FetchLike } from '../worker/delivery.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgres://postgres:postgres@localhost:5432/schedule_ms_test';
const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function makeConfig(): AppConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    databaseUrl: DATABASE_URL,
    encryptionKey: ENCRYPTION_KEY,
    internalWakeKey: 'test-wake-key',
    rateLimitPerMinute: 120,
    maxPendingJobsPerProject: 100,
    workerBatchSize: 10,
    workerLeaseMs: 5_000,
    workerPollMaxSleepMs: 60_000,
    deliveryTimeoutMs: 5_000,
    allowPrivateCallbacks: true,
    dbKeepaliveIntervalMs: 86_400_000,
    adminUser: 'admin',
    adminPassword: 'test-admin-password',
  };
}

describe('schedule-ms integration tests', () => {
  let pool: Pool;
  let app: FastifyInstance;
  let worker: DeliveryWorker;
  let mockFetchHandler: FetchLike;

  before(async () => {
    pool = createPool(DATABASE_URL);
    await runMigrations(pool);
  });

  after(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE job_attempts, jobs, projects RESTART IDENTITY CASCADE');
    mockFetchHandler = async () => new Response('ok', { status: 200 });
    const config = makeConfig();
    worker = new DeliveryWorker(pool, config, (input, init) => mockFetchHandler(input, init));
    app = buildServer(pool, config, worker);
  });

  it('rejects missing or invalid API key with 401', async () => {
    const res1 = await app.inject({ method: 'GET', url: '/jobs/00000000-0000-0000-0000-000000000000' });
    assert.equal(res1.statusCode, 401);

    const res2 = await app.inject({
      method: 'GET',
      url: '/jobs/00000000-0000-0000-0000-000000000000',
      headers: { authorization: 'Bearer invalid_key' },
    });
    assert.equal(res2.statusCode, 401);
  });

  it('isolates jobs between two projects (404 on foreign job)', async () => {
    const p1 = await createProject(pool, {
      name: 'steply',
      callbackUrl: 'https://example.com/hook1',
      allowedTypes: ['steply.timer'],
      encryptionKey: ENCRYPTION_KEY,
    });
    const p2 = await createProject(pool, {
      name: 'other',
      callbackUrl: 'https://example.com/hook2',
      allowedTypes: ['other.task'],
      encryptionKey: ENCRYPTION_KEY,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: '/jobs',
      headers: { authorization: `Bearer ${p1.apiKey}` },
      payload: {
        type: 'steply.timer',
        run_at: '2026-12-01T10:00:00Z',
        payload: { timer_id: 't_1' },
        idempotency_key: 'steply.timer:t_1',
      },
    });
    assert.equal(createRes.statusCode, 201);
    const job = createRes.json<{ id: string }>();

    const foreignGet = await app.inject({
      method: 'GET',
      url: `/jobs/${job.id}`,
      headers: { authorization: `Bearer ${p2.apiKey}` },
    });
    assert.equal(foreignGet.statusCode, 404);
  });

  it('handles concurrent idempotent POST /jobs and 409 on payload mismatch', async () => {
    const p1 = await createProject(pool, {
      name: 'steply',
      callbackUrl: 'https://example.com/hook',
      allowedTypes: ['steply.timer'],
      encryptionKey: ENCRYPTION_KEY,
    });

    const body = {
      type: 'steply.timer',
      run_at: '2026-12-01T10:00:00+02:00',
      payload: { timer_id: 't_123' },
      idempotency_key: 'steply.timer:t_123',
    };

    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/jobs',
        headers: { authorization: `Bearer ${p1.apiKey}` },
        payload: body,
      }),
      app.inject({
        method: 'POST',
        url: '/jobs',
        headers: { authorization: `Bearer ${p1.apiKey}` },
        payload: body,
      }),
    ]);

    const codes = [r1.statusCode, r2.statusCode].sort();
    assert.deepEqual(codes, [200, 201]);
    assert.equal(r1.json<{ id: string }>().id, r2.json<{ id: string }>().id);
    assert.equal(r1.json<{ run_at: string }>().run_at, '2026-12-01T08:00:00.000Z');

    const conflictRes = await app.inject({
      method: 'POST',
      url: '/jobs',
      headers: { authorization: `Bearer ${p1.apiKey}` },
      payload: { ...body, payload: { timer_id: 't_999' } },
    });
    assert.equal(conflictRes.statusCode, 409);
  });

  it('keeps the queue limit for concurrent new jobs and honors replays when full', async () => {
    const project = await createProject(pool, {
      name: 'steply',
      callbackUrl: 'https://example.com/hook',
      allowedTypes: ['steply.timer'],
      encryptionKey: ENCRYPTION_KEY,
    });
    const limitedApp = buildServer(pool, { ...makeConfig(), maxPendingJobsPerProject: 1 }, worker);
    const post = (key: string, timerId = key) => limitedApp.inject({
      method: 'POST',
      url: '/jobs',
      headers: { authorization: `Bearer ${project.apiKey}` },
      payload: {
        type: 'steply.timer',
        run_at: '2099-01-01T00:00:00Z',
        payload: { timer_id: timerId },
        idempotency_key: key,
      },
    });

    try {
      const results = await Promise.all(['first', 'second', 'third'].map((key) => post(key)));
      assert.deepEqual(results.map((result) => result.statusCode).sort(), [201, 429, 429]);
      const created = results.find((result) => result.statusCode === 201)?.json<{ id: string; idempotency_key: string }>();
      assert.ok(created);

      const replay = await post(created.idempotency_key);
      assert.equal(replay.statusCode, 200);
      assert.equal(replay.json<{ id: string }>().id, created.id);
      assert.equal((await post(created.idempotency_key, 'different')).statusCode, 409);

      const pending = await pool.query('SELECT id FROM jobs WHERE project_id = $1 AND status = $2', [project.project.id, 'pending']);
      assert.equal(pending.rowCount, 1);
    } finally {
      await limitedApp.close();
    }
  });

  it('arms the external scheduler after commit and keeps jobs when arming fails', async () => {
    const project = await createProject(pool, {
      name: 'steply',
      callbackUrl: 'https://example.com/hook',
      allowedTypes: ['steply.timer'],
      encryptionKey: ENCRYPTION_KEY,
    });
    const url = 'https://scheduler.example.com/arm';
    const config = { ...makeConfig(), wakeScheduler: { url, key: 'arm-key' } };
    const notifications: Array<{ target: string; auth: string | null; at: string; committed: boolean }> = [];
    const wakeWorker = new DeliveryWorker(pool, config, async (input, init) => {
      if (input !== url) return new Response(null, { status: 204 });

      const { next_check_at: at } = JSON.parse(String(init?.body));
      const stored = await pool.query('SELECT 1 FROM jobs WHERE project_id = $1 AND next_attempt_at = $2', [project.project.id, at]);
      notifications.push({ target: String(input), auth: new Headers(init?.headers).get('authorization'), at, committed: stored.rowCount === 1 });
      return new Response(null, { status: 503 });
    });
    const wakeApp = buildServer(pool, config, wakeWorker);
    const runAt = new Date(Date.now() - 1000).toISOString();

    try {
      const created = await wakeApp.inject({
        method: 'POST',
        url: '/jobs',
        headers: { authorization: `Bearer ${project.apiKey}` },
        payload: { type: 'steply.timer', run_at: runAt, payload: { timer_id: 't_arm' }, idempotency_key: 'arm' },
      });
      assert.equal(created.statusCode, 201);
      assert.deepEqual(notifications, [{ target: url, auth: 'Bearer arm-key', at: runAt, committed: true }]);

      const wake = await wakeApp.inject({ method: 'POST', url: '/internal/wake', headers: { authorization: `Bearer ${config.internalWakeKey}` } });
      assert.equal(wake.statusCode, 200);
      assert.deepEqual(wake.json(), { woken: true, next_check_at: null });
      const job = await pool.query('SELECT status FROM jobs WHERE id = $1', [created.json<{ id: string }>().id]);
      assert.equal(job.rows[0]?.status, 'delivered');
    } finally {
      await wakeApp.close();
    }
  });

  it('cancels pending job (204), repeats 204, and returns 409 for delivered job', async () => {
    const p1 = await createProject(pool, {
      name: 'steply',
      callbackUrl: 'https://example.com/hook',
      allowedTypes: ['steply.timer'],
      encryptionKey: ENCRYPTION_KEY,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: '/jobs',
      headers: { authorization: `Bearer ${p1.apiKey}` },
      payload: {
        type: 'steply.timer',
        run_at: '2026-12-01T10:00:00Z',
        payload: { timer_id: 't_cancel' },
        idempotency_key: 'cancel_1',
      },
    });
    const jobId = createRes.json<{ id: string }>().id;

    const del1 = await app.inject({
      method: 'DELETE',
      url: `/jobs/${jobId}`,
      headers: { authorization: `Bearer ${p1.apiKey}` },
    });
    assert.equal(del1.statusCode, 204);

    const del2 = await app.inject({
      method: 'DELETE',
      url: `/jobs/${jobId}`,
      headers: { authorization: `Bearer ${p1.apiKey}` },
    });
    assert.equal(del2.statusCode, 204);

    // Create another job, deliver it, then try to cancel -> 409
    const createRes2 = await app.inject({
      method: 'POST',
      url: '/jobs',
      headers: { authorization: `Bearer ${p1.apiKey}` },
      payload: {
        type: 'steply.timer',
        run_at: new Date(Date.now() - 1000).toISOString(),
        payload: { timer_id: 't_deliv' },
        idempotency_key: 'cancel_2',
      },
    });
    const jobId2 = createRes2.json<{ id: string }>().id;
    await worker.runTickOnce();

    const delDelivered = await app.inject({
      method: 'DELETE',
      url: `/jobs/${jobId2}`,
      headers: { authorization: `Bearer ${p1.apiKey}` },
    });
    assert.equal(delDelivered.statusCode, 409);
  });

  it('delivers webhook with valid HMAC signature and retries after 500', async () => {
    const p1 = await createProject(pool, {
      name: 'steply',
      callbackUrl: 'https://example.com/hook',
      allowedTypes: ['steply.timer'],
      encryptionKey: ENCRYPTION_KEY,
    });

    let callCount = 0;
    let lastHeaders: Record<string, string> = {};
    let lastBody = '';

    mockFetchHandler = async (_input, init) => {
      callCount++;
      lastHeaders = (init?.headers as Record<string, string>) ?? {};
      lastBody = String(init?.body ?? '');
      if (callCount === 1) {
        return new Response('server error', { status: 500 });
      }
      return new Response('ok', { status: 200 });
    };

    const createRes = await app.inject({
      method: 'POST',
      url: '/jobs',
      headers: { authorization: `Bearer ${p1.apiKey}` },
      payload: {
        type: 'steply.timer',
        run_at: new Date(Date.now() - 1000).toISOString(),
        payload: { timer_id: 't_retry' },
        idempotency_key: 'retry_1',
      },
    });
    const jobId = createRes.json<{ id: string }>().id;

    // First attempt -> 500 -> pending
    await worker.runTickOnce();
    const afterFirst = await pool.query<{ status: string; attempt_count: number }>(
      'SELECT status, attempt_count FROM jobs WHERE id = $1',
      [jobId]
    );
    assert.equal(afterFirst.rows[0]?.status, 'pending');
    assert.equal(afterFirst.rows[0]?.attempt_count, 1);

    // Force next_attempt_at to NOW() for immediate second attempt
    await pool.query('UPDATE jobs SET next_attempt_at = NOW() WHERE id = $1', [jobId]);
    await worker.runTickOnce();

    const afterSecond = await pool.query<{ status: string; attempt_count: number }>(
      'SELECT status, attempt_count FROM jobs WHERE id = $1',
      [jobId]
    );
    assert.equal(afterSecond.rows[0]?.status, 'delivered');
    assert.equal(afterSecond.rows[0]?.attempt_count, 2);

    const ts = Number.parseInt(lastHeaders['X-Webhook-Timestamp'] ?? '0', 10);
    const expectedSig = signWebhookPayload(p1.webhookSecret, ts, lastBody);
    assert.equal(lastHeaders['X-Webhook-Signature'], expectedSig);
  });

  it('recovers expired lease and rejects stale lease_token', async () => {
    const p1 = await createProject(pool, {
      name: 'steply',
      callbackUrl: 'https://example.com/hook',
      allowedTypes: ['steply.timer'],
      encryptionKey: ENCRYPTION_KEY,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: '/jobs',
      headers: { authorization: `Bearer ${p1.apiKey}` },
      payload: {
        type: 'steply.timer',
        run_at: new Date(Date.now() - 1000).toISOString(),
        payload: { timer_id: 't_lease' },
        idempotency_key: 'lease_1',
      },
    });
    const jobId = createRes.json<{ id: string }>().id;

    // Manually claim and expire lease
    const staleToken = crypto.randomUUID();
    await pool.query(
      `UPDATE jobs
       SET status = 'running', attempt_count = 1, lease_token = $2, lease_until = NOW() - INTERVAL '10 seconds'
       WHERE id = $1`,
      [jobId, staleToken]
    );
    await pool.query(
      `INSERT INTO job_attempts (job_id, attempt_no, started_at) VALUES ($1, 1, NOW() - INTERVAL '20 seconds')`,
      [jobId]
    );

    // Recover expired lease
    const recovered = await worker.recoverExpiredLeases();
    assert.equal(recovered, 1);

    const jobRow = await pool.query<{ status: string; lease_token: string | null }>(
      'SELECT status, lease_token FROM jobs WHERE id = $1',
      [jobId]
    );
    assert.equal(jobRow.rows[0]?.status, 'pending');
    assert.equal(jobRow.rows[0]?.lease_token, null);

    // Stale lease_token write must be rejected
    const updated = await worker.recordAttemptResult(
      { id: jobId, attempt_count: 1, max_attempts: 5, lease_token: staleToken },
      'delivered',
      200,
      null
    );
    assert.equal(updated, false);
  });

  it('ignores disabled projects when scheduling and wakes on re-enable', { timeout: 5_000 }, async () => {
    const project = await createProject(pool, {
      name: 'steply',
      callbackUrl: 'https://example.com/hook',
      allowedTypes: ['steply.timer'],
      encryptionKey: ENCRYPTION_KEY,
    });
    const created = await app.inject({
      method: 'POST',
      url: '/jobs',
      headers: { authorization: `Bearer ${project.apiKey}` },
      payload: {
        type: 'steply.timer',
        run_at: new Date(Date.now() - 1000).toISOString(),
        payload: { timer_id: 't_disabled' },
        idempotency_key: 'disabled_project',
      },
    });
    assert.equal(created.statusCode, 201);
    const { id: jobId } = created.json<{ id: string }>();

    await pool.query('UPDATE projects SET enabled = FALSE WHERE id = $1', [project.project.id]);
    assert.equal(await worker.getNextCheckAt(), null);
    assert.deepEqual(await worker.claimBatch(), []);

    const nextCheck = worker.getNextCheckAt.bind(worker);
    const ready = new Promise<void>((resolve) => {
      worker.getNextCheckAt = async () => {
        const next = await nextCheck();
        resolve();
        return next;
      };
    });

    worker.start();
    try {
      await ready;
      const enabled = await app.inject({
        method: 'POST',
        url: `/admin/api/projects/${project.project.id}/toggle`,
        headers: { authorization: `Basic ${Buffer.from('admin:test-admin-password').toString('base64')}` },
      });
      assert.equal(enabled.statusCode, 200);
      assert.equal(enabled.json<{ enabled: boolean }>().enabled, true);

      const deadline = Date.now() + 2_000;
      let status: string | undefined;
      do {
        const result = await pool.query<{ status: string }>('SELECT status FROM jobs WHERE id = $1', [jobId]);
        status = result.rows[0]?.status;
        if (status === 'delivered') break;
        await delay(25);
      } while (Date.now() < deadline);
      assert.equal(status, 'delivered');
    } finally {
      await worker.stop();
    }
  });

  for (const method of ['claimBatch', 'getNextCheckAt'] as const) {
    it(`retries the background tick after ${method} fails`, async () => {
      const project = await createProject(pool, {
        name: 'steply',
        callbackUrl: 'https://example.com/hook',
        allowedTypes: ['steply.timer'],
        encryptionKey: ENCRYPTION_KEY,
      });
      const created = await app.inject({
        method: 'POST',
        url: '/jobs',
        headers: { authorization: `Bearer ${project.apiKey}` },
        payload: {
          type: 'steply.timer',
          run_at: new Date(Date.now() - 1000).toISOString(),
          payload: { timer_id: 't_retry' },
          idempotency_key: 'retry_tick',
        },
      });
      assert.equal(created.statusCode, 201);

      let calls = 0;
      if (method === 'claimBatch') {
        const claim = worker.claimBatch.bind(worker);
        worker.claimBatch = async () => {
          if (++calls === 1) throw new Error('Temporary database failure');
          return claim();
        };
      } else {
        const next = worker.getNextCheckAt.bind(worker);
        worker.getNextCheckAt = async () => {
          if (++calls === 1) throw new Error('Temporary database failure');
          return next();
        };
      }

      worker.start();
      try {
        const deadline = Date.now() + 5_000;
        const jobId = created.json<{ id: string }>().id;
        let status = 'pending';
        while (Date.now() < deadline) {
          const result = await pool.query<{ status: string }>('SELECT status FROM jobs WHERE id = $1', [jobId]);
          status = result.rows[0]?.status ?? 'missing';
          if (calls >= 2 && status === 'delivered') break;
          await delay(25);
        }
        assert.ok(calls >= 2, 'worker should retry without an external wake');
        assert.equal(status, 'delivered');
      } finally {
        await worker.stop();
      }
    });
  }
});
