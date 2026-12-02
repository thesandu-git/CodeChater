import { createHmac } from 'node:crypto';
import { db, env, readJson } from '../_lib';

/**
 * webhook 触发：bot 在 wb_agents 登记了 endpoint（自己的 webhook URL，例如 OpenBot 的
 * webhook routine），被 @ 或接到新任务时，Studio 主动 POST 一个签名事件过去叫醒它，
 * 不必等传信员轮询。没登记 endpoint 的 bot 仍走原派单队列 + 传信员叫醒，两条路并存。
 *
 * - 签名：X-Studio-Signature: sha256=HMAC_SHA256(原始 body, STUDIO_WEBHOOK_SECRET)
 * - 幂等：X-Idempotency-Key = event:agent:ref
 * - 投递：成功/失败都落 wb_webhook_deliveries，失败记 next_retry_at 供重试
 */

export type WebhookEvent = 'mention' | 'dispatch' | 'task_assigned';

type Row = Record<string, any>;

function signingSecret(): string {
  try {
    return env('STUDIO_WEBHOOK_SECRET');
  } catch {
    return 'studio-dev-secret';
  }
}

export function signWebhook(payload: string): string {
  return createHmac('sha256', signingSecret()).update(payload).digest('hex');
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

/** 触发一次 webhook（fire-and-forget，不阻塞主请求；失败落库供重试）。 */
export async function fireWebhook(agent: string, event: WebhookEvent, ref: string, data: unknown): Promise<void> {
  try {
    const endpoint = await endpointFor(agent);
    if (!endpoint) return;
    const body = { event, agent, ref, data, ts: new Date().toISOString() };
    const payload = JSON.stringify(body);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Studio-Event': event,
        'X-Studio-Signature': `sha256=${signWebhook(payload)}`,
        'X-Idempotency-Key': `${event}:${agent}:${ref}`,
      },
      body: payload,
    });
    await db('wb_webhook_deliveries', {
      method: 'POST',
      body: JSON.stringify({
        agent,
        event,
        payload: body,
        status: response.ok ? 'delivered' : 'failed',
        attempts: 1,
        last_status: response.status,
        delivered_at: response.ok ? new Date().toISOString() : null,
        next_retry_at: response.ok ? null : new Date(Date.now() + 60_000).toISOString(),
      }),
    }).catch(() => undefined);
  } catch {
    /* webhook 只是附加叫醒手段，失败不影响派单队列 */
  }
}
