import { createHmac } from 'node:crypto';
import { db, env, readJson } from '../_lib';

/**
 * webhook 触发：bot 在 wb_agents 登记了 endpoint（自己的 webhook URL，例如 OpenBot 的
 * webhook routine），被 @ 或接到新任务时，Studio 主动 POST 一个签名事件过去叫醒它，
 * 不必等传信员轮询。没登记 endpoint 的 bot 仍走原派单队列 + 传信员叫醒，两条路并存。
 *
 * - 签名：X-Studio-Signature: sha256=HMAC_SHA256(原始 body, STUDIO_WEBHOOK_SECRET)
 * - 幂等：X-Idempotency-Key = event:agent:ref
 * - 投递：成功/失败都落 wb_webhook_deliveries；调用方要 await（serverless 返回后就冻结，后台任务不可靠）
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

/** 触发一次 webhook；调用方 await，否则 serverless 返回后会被冻结。5 秒超时。 */
export async function fireWebhook(agent: string, event: WebhookEvent, ref: string, data: unknown): Promise<void> {
  try {
    const endpoint = await endpointFor(agent);
    if (!endpoint) return;
    const body = { event, agent, ref, data, ts: new Date().toISOString() };
    const payload = JSON.stringify(body);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    let ok = false;
    let status = 0;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Studio-Event': event,
          'X-Studio-Signature': `sha256=${signWebhook(payload)}`,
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
