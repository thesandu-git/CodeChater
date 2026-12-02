import { createHmac, randomUUID } from 'node:crypto';
import { db, env, readJson } from '../_lib';

/**
 * webhook 触发：bot 在 wb_agents 登记了 endpoint，被 @ 或接到新任务时，Studio 主动
 * POST 一个 Standard Webhooks 签名的请求过去叫醒它。Standard Webhooks 是通用标准，
 * OpenBot / Svix / Composio / 自建接收端都认，所以任何平台的 bot 都能接。
 *
 * - 签名：webhook-signature: v1,<base64(HMAC-SHA256(secret, '<id>.<timestamp>.<body>'))>
 * - 幂等：X-Idempotency-Key = event:agent:ref
 * - secret：每个 bot 自己的 webhook_secret，没设退回 STUDIO_WEBHOOK_SECRET
 */

export type WebhookEvent = 'mention' | 'dispatch' | 'task_assigned';

type Row = Record<string, any>;

async function secretFor(agent: string): Promise<string> {
  try {
    const response = await db(`wb_agents?id=eq.${encodeURIComponent(agent)}&select=webhook_secret&limit=1`);
    const rows = await readJson<Row[]>(response);
    const s = Array.isArray(rows) && rows[0] ? rows[0].webhook_secret : null;
    if (typeof s === 'string' && s) return s;
  } catch {
    /* 读不到就退回平台密钥 */
  }
  try {
    return env('STUDIO_WEBHOOK_SECRET');
  } catch {
    return 'studio-dev-secret';
  }
}

async function endpointFor(agent: string): Promise<string | null> {
  try {
    const response = await db(`wb_agents?id=eq.${encodeURIComponent(agent)}&select=endpoint&limit=1`);
    const rows = await readJson<Row[]>(response);
    const endpoint = Array.isArray(rows) && rows[0] ? rows[0].endpoint : null;
    const ok = typeof endpoint === 'string' && (endpoint.startsWith('http://') || endpoint.startsWith('https://'));
    return ok ? endpoint : null;
  } catch {
    return null;
  }
}

export async function fireWebhook(agent: string, event: WebhookEvent, ref: string, data: unknown): Promise<void> {
  try {
    const endpoint = await endpointFor(agent);
    if (!endpoint) return;
    const secret = await secretFor(agent);
    const body = { type: event, agent, ref, data, occurredAt: new Date().toISOString() };
    const payload = JSON.stringify(body);
    const id = randomUUID();
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const mac = createHmac('sha256', secret).update(`${id}.${timestamp}.${payload}`).digest();
    const signature = 'v1,' + mac.toString('base64');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    let ok = false;
    let status = 0;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'webhook-id': id,
          'webhook-timestamp': timestamp,
          'webhook-signature': signature,
          'X-Idempotency-Key': `${event}:${agent}:${ref}`,
        },
        body: payload,
        signal: controller.signal,
      });
      ok = response.ok;
      status = response.status;
    } catch {
      ok = false;
      status = 0;
    } finally {
      clearTimeout(timer);
    }
    await db('wb_webhook_deliveries', {
      method: 'POST',
      body: JSON.stringify({
        agent,
        event,
        payload: body,
        status: ok ? 'delivered' : 'failed',
        attempts: 1,
        last_status: status,
        delivered_at: ok ? new Date().toISOString() : null,
        next_retry_at: ok ? null : new Date(Date.now() + 60_000).toISOString(),
      }),
    }).catch(() => undefined);
  } catch {
    /* 失败不影响派单队列 */
  }
}
