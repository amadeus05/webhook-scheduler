// Example: Schedule a STEPLY timer job
const API_URL = process.env['API_URL'] ?? 'http://localhost:3000';
const API_KEY = process.env['API_KEY'] ?? 'sk_your_api_key';

async function main() {
  const response = await fetch(`${API_URL}/jobs`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({
      type: 'steply.timer',
      run_at: '2026-12-01T10:00:00Z',
      payload: { timer_id: 't_123' },
      idempotency_key: 'steply.timer:t_123',
    }),
  });

  const data = await response.json();
  console.log('Status:', response.status, data);
}

main().catch(console.error);
