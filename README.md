# schedule-ms

Multi-project webhook scheduler service built with Node.js 24, TypeScript (strict), Fastify, and PostgreSQL (`pg`).

## Setup & Commands

1. Configure environment variables (see `.env.example`):
   - `DATABASE_URL` — PostgreSQL / Neon connection string
   - `WEBHOOK_SECRET_ENCRYPTION_KEY` — 32-byte key (64 hex chars or base64)
   - `INTERNAL_WAKE_KEY` — secret key for `POST /internal/wake`

2. Install dependencies, build, and run migrations:
```bash
npm install
npm run build
npm run migrate
```

3. Start the service:
```bash
npm start
```

4. Manage projects via CLI:
```bash
# Create a project (prints API key and webhook secret once)
npm run cli -- create-project --name steply --callback-url https://steply.example.com/webhooks --types steply.timer

# Disable a project
npm run cli -- disable-project --name steply

# Rotate API key
npm run cli -- rotate-key --name steply
```

## Webhook Verification & Idempotency (Client Side)

Each delivery sends `POST` to the project's `callback_url` with:
- Body: `{ "job_id", "type", "run_at", "payload" }`
- `X-Webhook-Timestamp`: Unix timestamp in seconds
- `X-Webhook-Signature`: `v1=<hex>` where `<hex>` is `HMAC-SHA256(webhook_secret, "<timestamp>.<exact_request_body>")`

Clients should:
1. Reject requests where `|now - X-Webhook-Timestamp| > 300` seconds (replay protection).
2. Verify `X-Webhook-Signature` using constant-time comparison (`crypto.timingSafeEqual`).
3. Deduplicate by `job_id`: delivery is at-least-once, so if the scheduler crashes after sending but before recording the result, the same `job_id` may be delivered again.

See [examples/create-job.ts](examples/create-job.ts) and [examples/webhook-receiver.ts](examples/webhook-receiver.ts).

## Render Docker Web Service

Настройки для деплоя на Render через Docker:

| Настройка | Значение |
|---|---|
| **Root Directory** | `.` (корень репозитория) |
| **Dockerfile Path** | `./Dockerfile` |
| **Docker Build Context Directory** | `.` |
| **Health Check Path** | `/health` |
| **Environment Variables** | `DATABASE_URL`, `WEBHOOK_SECRET_ENCRYPTION_KEY`, `INTERNAL_WAKE_KEY` (опционально `PORT=8000`) |

## Sleeping Render & External Wake

On Render's free plan, the web service spins down when idle. An external wake source is **required** for jobs scheduled to run while the service is asleep. Cold starts add latency, so second-level precision is not guaranteed on free-tier deployments.

Deploy the included Cloudflare Worker. From `wake-worker/`, run:

```sh
npx wrangler deploy
npx wrangler secret put RENDER_WAKE_URL
npx wrangler secret put INTERNAL_WAKE_KEY
npx wrangler secret put WAKE_SCHEDULER_KEY
```

Set `RENDER_WAKE_URL` to `https://<your-render-service>.onrender.com/internal/wake` and use the same `INTERNAL_WAKE_KEY` as on Render. Generate a separate shared `WAKE_SCHEDULER_KEY` for the reverse direction. On Render, set that key and `WAKE_SCHEDULER_URL` to `https://<your-worker>.workers.dev/arm`.

After committing a new job, the API sends its deadline to `/arm`. The Durable Object keeps the earliest deadline and calls `/internal/wake` when it fires. The response's `next_check_at` sets the next alarm, including pending retries and expiring leases. A Cloudflare cron runs every 30 minutes to recover notifications lost after the database commit, including when the queue was previously empty. Temporary failures calling Render are retried after 30 seconds. A failed `/arm` request leaves the job safely stored in PostgreSQL.

The Render Web Service can run on its own when both optional wake scheduler variables are unset. Keep uptime monitoring pointed at `/health`.
