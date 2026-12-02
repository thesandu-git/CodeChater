import { createHmac } from 'node:crypto';
import { db, env, readJson } from '../_lib';

/**
 * webhook 触发：bot 在 wb_agents 登记了 endpoint（自己的 webhook URL），被 @ 或接到新任务时，
 * Studio 主动 POST 一个签名事件过去叫醒它，不必等传信员轮询。
 * 没登记 endpoint 的 bot 仍走原派单队列 + 传信员叫醒，两条路并存。
 *
 * - 签名：X-Studio-Signature: sha256=HMAC_SHA256(原始 body, 该 bot 的 webhook_secret)
 *   没配 webhook_secret 时退回环境变量 STUDIO_WEBHOOK_SECRET。
 * - 幂等：X-Idempotency-Key = event:agent:ref
 * - 投递：成功/失败都落 wb_webhook_deliveries；调用方要 await（serverless 返回后就冻结）。
 */

export type WebhookEvent = 'mention' | 'dispatch' | 'task_assigned';

type Row = Record<string, any>;

export function signWebhook(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

async function secretFor(agent: string): Promise<string> {
  try {
    const response = await db(`wb_agents?id=eq.${encodeURIComponent(agent)}&select=webhook_secret&limit=1`);
    const rows = await readJson<Row[]>(response);
    const s = Array.isArray(rows) && rows[0] ? rows[0].webhook_secret : null;
    if (typeof s === 'string' && s) return s;
  } catch {
    /* 读不到就用平台密钥兜底 */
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
          'X-Studio-Signature': `sha256=${signWebhook(payload, secret)}`,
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
