// Example: Webhook receiver verifying HMAC-SHA256 signature, timestamp window, and job_id idempotency
import crypto from 'node:crypto';
import http from 'node:http';

const WEBHOOK_SECRET = process.env['WEBHOOK_SECRET'] ?? 'whsec_your_secret';
const MAX_SKEW_SECONDS = 300; // 5 minutes
const processedJobIds = new Set<string>();

function verifySignature(secret: string, timestampHeader: string, signatureHeader: string, rawBody: string): boolean {
  const ts = Number.parseInt(timestampHeader, 10);
  if (!Number.isFinite(ts)) return false;

  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > MAX_SKEW_SECONDS) return false;

  const expected = `v1=${crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`, 'utf8').digest('hex')}`;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const server = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }

  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const ts = req.headers['x-webhook-timestamp'];
    const sig = req.headers['x-webhook-signature'];

    if (typeof ts !== 'string' || typeof sig !== 'string' || !verifySignature(WEBHOOK_SECRET, ts, sig, rawBody)) {
      res.writeHead(401).end('Invalid signature');
      return;
    }

    const event = JSON.parse(rawBody) as { job_id: string; type: string; run_at: string; payload: unknown };
    if (processedJobIds.has(event.job_id)) {
      // Idempotent acknowledgment for at-least-once delivery
      res.writeHead(200).end('Already processed');
      return;
    }

    processedJobIds.add(event.job_id);
    console.log('Processed webhook:', event.job_id, event.type);
    res.writeHead(200).end('OK');
  });
});

server.listen(4000, () => console.log('Webhook receiver listening on http://localhost:4000'));
