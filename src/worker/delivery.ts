import crypto from 'node:crypto';
import type { Pool } from 'pg';
import type { AppConfig } from '../config.js';
import { decryptSecret, signWebhookPayload } from '../security/crypto.js';
import { assertPublicCallbackUrl } from '../security/url.js';

const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000] as const;
const WORKER_RETRY_DELAY_MS = 1_000;

interface ClaimedJob {
  id: string;
  project_id: string;
  type: string;
  payload: Record<string, unknown>;
  run_at: Date;
  attempt_count: number;
  max_attempts: number;
  lease_token: string;
  callback_url: string;
  webhook_secret_encrypted: string;
}

export type FetchLike = typeof fetch;

export class DeliveryWorker {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private currentSleepUntilMs: number | null = null;
  private waitingToRetry = false;
  private activeTick: Promise<void> | null = null;
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly pool: Pool,
    private readonly config: AppConfig,
    fetchImpl?: FetchLike
  ) {
    this.fetchImpl = fetchImpl ?? fetch;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.tick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.currentSleepUntilMs = null;
    this.waitingToRetry = false;
    if (this.activeTick) {
      await Promise.allSettled([this.activeTick]);
    }
  }

  async notifyNewJob(nextAttemptAt: Date): Promise<void> {
    const targetMs = nextAttemptAt.getTime();
    if (this.running && !this.waitingToRetry && (this.currentSleepUntilMs === null || targetMs < this.currentSleepUntilMs)) {
      this.wakeNow();
    }

    const scheduler = this.config.wakeScheduler;
    if (!scheduler) return;

    // The job is already committed. Reconciliation covers a lost notification.
    try {
      const response = await this.fetchImpl(scheduler.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${scheduler.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ next_check_at: nextAttemptAt.toISOString() }),
        signal: AbortSignal.timeout(3_000),
        redirect: 'error',
      });
      await response.body?.cancel();
      if (!response.ok) console.warn('Wake scheduler notification failed', { status: response.status });
    } catch {
      console.warn('Wake scheduler notification failed');
    }
  }

  async wakeAndGetNextCheck(): Promise<Date | null> {
    await this.runTickOnce();
    return this.getNextCheckAt();
  }

  private wakeNow(): void {
    if (!this.running) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.currentSleepUntilMs = null;
    void this.tick();
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    try {
      await this.runTickOnce();
      await this.scheduleNext();
    } catch (err) {
      if (!this.running) return;
      console.error('Delivery worker tick failed, retrying', err);
      this.scheduleTick(WORKER_RETRY_DELAY_MS, true);
    }
  }

  async runTickOnce(): Promise<void> {
    if (this.activeTick) {
      await this.activeTick;
      return;
    }
    this.activeTick = (async () => {
      try {
        await this.recoverExpiredLeases();
        while (true) {
          const claimed = await this.claimBatch();
          if (claimed.length === 0) break;
          const results = await Promise.allSettled(claimed.map((job) => this.deliverJob(job)));
          const failed = results.find((result) => result.status === 'rejected');
          if (failed) throw failed.reason;
          if (claimed.length < this.config.workerBatchSize) break;
        }
      } finally {
        this.activeTick = null;
      }
    })();
    await this.activeTick;
  }

  async recoverExpiredLeases(): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const expired = await client.query<{
        id: string;
        attempt_count: number;
        max_attempts: number;
      }>(
        `SELECT id, attempt_count, max_attempts
         FROM jobs
         WHERE status = 'running' AND lease_until <= NOW()
         FOR UPDATE SKIP LOCKED`
      );

      for (const job of expired.rows) {
        await client.query(
          `UPDATE job_attempts
           SET finished_at = NOW(), error = COALESCE(error, 'Lease expired')
           WHERE job_id = $1 AND attempt_no = $2 AND finished_at IS NULL`,
          [job.id, job.attempt_count]
        );

        if (job.attempt_count >= job.max_attempts) {
          await client.query(
            `UPDATE jobs
             SET status = 'failed', lease_token = NULL, lease_until = NULL, finished_at = NOW()
             WHERE id = $1`,
            [job.id]
          );
        } else {
          await client.query(
            `UPDATE jobs
             SET status = 'pending', next_attempt_at = NOW(), lease_token = NULL, lease_until = NULL
             WHERE id = $1`,
            [job.id]
          );
        }
      }

      await client.query('COMMIT');
      return expired.rows.length;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async claimBatch(): Promise<ClaimedJob[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query<ClaimedJob>(
        `WITH picked AS (
           SELECT j.id
           FROM jobs j
           JOIN projects p ON p.id = j.project_id
           WHERE j.status = 'pending'
             AND j.next_attempt_at <= NOW()
             AND p.enabled = TRUE
           ORDER BY j.next_attempt_at ASC
           LIMIT $1
           FOR UPDATE OF j SKIP LOCKED
         ),
         updated AS (
           UPDATE jobs j
           SET status = 'running',
               attempt_count = j.attempt_count + 1,
               lease_token = gen_random_uuid(),
               lease_until = NOW() + ($2 * INTERVAL '1 millisecond')
           FROM picked
           WHERE j.id = picked.id
           RETURNING j.id, j.project_id, j.type, j.payload, j.run_at,
                     j.attempt_count, j.max_attempts, j.lease_token
         )
         SELECT u.*, p.callback_url, p.webhook_secret_encrypted
         FROM updated u
         JOIN projects p ON p.id = u.project_id`,
        [this.config.workerBatchSize, this.config.workerLeaseMs]
      );

      for (const job of res.rows) {
        await client.query(
          `INSERT INTO job_attempts (job_id, attempt_no, started_at)
           VALUES ($1, $2, NOW())`,
          [job.id, job.attempt_count]
        );
      }

      await client.query('COMMIT');
      return res.rows;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async deliverJob(job: ClaimedJob): Promise<void> {
    let httpStatus: number | null = null;
    let errorMessage: string | null = null;
    let outcome: 'delivered' | 'retry' | 'failed' = 'retry';

    try {
      await assertPublicCallbackUrl(job.callback_url, this.config.allowPrivateCallbacks);
      const secret = decryptSecret(job.webhook_secret_encrypted, this.config.encryptionKey);
      const body = JSON.stringify({
        job_id: job.id,
        type: job.type,
        run_at: job.run_at.toISOString(),
        payload: job.payload,
      });
      const timestampSec = Math.floor(Date.now() / 1000);
      const signature = signWebhookPayload(secret, timestampSec, body);

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.config.deliveryTimeoutMs);

      try {
        const response = await this.fetchImpl(job.callback_url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Webhook-Timestamp': String(timestampSec),
            'X-Webhook-Signature': signature,
          },
          body,
          redirect: 'manual',
          signal: controller.signal,
        });
        httpStatus = response.status;

        if (response.status >= 200 && response.status < 300) {
          outcome = 'delivered';
        } else if (
          response.status === 408 ||
          response.status === 429 ||
          response.status >= 500
        ) {
          outcome = 'retry';
          errorMessage = `HTTP ${response.status}`;
        } else {
          outcome = 'failed';
          errorMessage = `HTTP ${response.status}`;
        }
      } finally {
        clearTimeout(timeout);
      }
    } catch (err) {
      outcome = 'retry';
      errorMessage = err instanceof Error ? err.message : 'Delivery error';
    }

    await this.recordAttemptResult(job, outcome, httpStatus, errorMessage);
  }

  async recordAttemptResult(
    job: Pick<ClaimedJob, 'id' | 'attempt_count' | 'max_attempts' | 'lease_token'>,
    outcome: 'delivered' | 'retry' | 'failed',
    httpStatus: number | null,
    errorMessage: string | null
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      if (outcome === 'delivered') {
        const upd = await client.query(
          `UPDATE jobs
           SET status = 'delivered',
               lease_token = NULL,
               lease_until = NULL,
               finished_at = NOW()
           WHERE id = $1 AND status = 'running' AND lease_token = $2`,
          [job.id, job.lease_token]
        );
        if (upd.rowCount === 0) {
          await client.query('ROLLBACK');
          return false;
        }
      } else if (outcome === 'retry' && job.attempt_count < job.max_attempts) {
        const delayMs =
          RETRY_DELAYS_MS[job.attempt_count - 1] ??
          RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];
        const upd = await client.query(
          `UPDATE jobs
           SET status = 'pending',
               next_attempt_at = NOW() + ($3 * INTERVAL '1 millisecond'),
               lease_token = NULL,
               lease_until = NULL
           WHERE id = $1 AND status = 'running' AND lease_token = $2`,
          [job.id, job.lease_token, delayMs]
        );
        if (upd.rowCount === 0) {
          await client.query('ROLLBACK');
          return false;
        }
      } else {
        const upd = await client.query(
          `UPDATE jobs
           SET status = 'failed',
               lease_token = NULL,
               lease_until = NULL,
               finished_at = NOW()
           WHERE id = $1 AND status = 'running' AND lease_token = $2`,
          [job.id, job.lease_token]
        );
        if (upd.rowCount === 0) {
          await client.query('ROLLBACK');
          return false;
        }
      }

      await client.query(
        `UPDATE job_attempts
         SET finished_at = NOW(), http_status = $3, error = $4
         WHERE job_id = $1 AND attempt_no = $2`,
        [job.id, job.attempt_count, httpStatus, errorMessage]
      );

      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getNextCheckAt(): Promise<Date | null> {
    const res = await this.pool.query<{ next_at: Date | null }>(
      `SELECT LEAST(
         (SELECT MIN(j.next_attempt_at)
          FROM jobs j
          JOIN projects p ON p.id = j.project_id
          WHERE j.status = 'pending' AND p.enabled = TRUE),
         (SELECT MIN(lease_until) FROM jobs WHERE status = 'running')
       ) AS next_at`
    );
    return res.rows[0]?.next_at ?? null;
  }

  private async scheduleNext(): Promise<void> {
    if (!this.running) return;
    const nextAt = await this.getNextCheckAt();
    const nowMs = Date.now();
    const delayMs = nextAt
      ? Math.max(0, Math.min(nextAt.getTime() - nowMs, this.config.workerPollMaxSleepMs))
      : this.config.workerPollMaxSleepMs;

    this.scheduleTick(delayMs);
  }

  private scheduleTick(delayMs: number, retry = false): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);

    this.waitingToRetry = retry;
    this.currentSleepUntilMs = Date.now() + delayMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.currentSleepUntilMs = null;
      this.waitingToRetry = false;
      void this.tick();
    }, delayMs);
    this.timer.unref();
  }
}

export function generateLeaseToken(): string {
  return crypto.randomUUID();
}
