import { DurableObject } from 'cloudflare:workers';

const MIN_WAKE_DELAY_MS = 1_000;
const RETRY_DELAY_MS = 30_000;

function alarmFor(env) {
  return env.WAKE_ALARM.get(env.WAKE_ALARM.idFromName('render'));
}

export class WakeAlarm extends DurableObject {
  async arm(at) {
    await this.ctx.blockConcurrencyWhile(async () => {
      const next = Math.max(at, Date.now() + MIN_WAKE_DELAY_MS);
      const current = await this.ctx.storage.getAlarm();
      if (current === null || next < current) await this.ctx.storage.setAlarm(next);
    });
  }

  async alarm() {
    let next;
    try {
      const response = await fetch(this.env.RENDER_WAKE_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.env.INTERNAL_WAKE_KEY}` },
        signal: AbortSignal.timeout(90_000),
        redirect: 'manual',
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Wake failed with HTTP ${response.status}`);
      }

      const result = await response.json();
      if (result.woken !== true) throw new Error('Invalid wake response');
      if (result.next_check_at === null) return;
      next = Date.parse(result.next_check_at);
      if (!Number.isFinite(next)) throw new Error('Invalid next check time');
    } catch (err) {
      console.warn('Render wake failed, retrying', err);
      next = Date.now() + RETRY_DELAY_MS;
    }

    // A new job may already have armed an earlier alarm while Render was responding.
    await this.arm(next);
  }
}

export default {
  async fetch(request, env) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/arm') {
      return new Response(null, { status: 404 });
    }
    if (!env.WAKE_SCHEDULER_KEY || request.headers.get('Authorization') !== `Bearer ${env.WAKE_SCHEDULER_KEY}`) {
      return new Response(null, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    const next = typeof body?.next_check_at === 'string' ? Date.parse(body.next_check_at) : NaN;
    if (!Number.isFinite(next)) return new Response(null, { status: 400 });

    await alarmFor(env).arm(next);
    return new Response(null, { status: 204 });
  },

  async scheduled(_event, env) {
    await alarmFor(env).arm(Date.now());
  },
};
