import type { VercelRequest, VercelResponse } from '@vercel/node';
import { db, readJson } from '../_lib';
import { touchAgent } from './_dispatch';
import { json, num, requireIdentity, text } from './_shared';

/**
 * 传信员待命接口（长轮询）。
 *
 *   GET /api/studio/inbox?relay=<传信员 id>&wait=25&take=1
 *
 * 没有任务时这个请求会挂着（默认 20 秒，最多 45 秒），一有派单立刻返回并把该单原子地
 * 标成 claimed（两个传信员同时挂着也只有一个抢到）。返回内容只有 headline + 指针，
 * 不含任务正文——传信员只需要叫醒 bot，细节由 bot 自己去 /api/studio/prompt 取。
 *
 * 超时返回 200 { dispatches: [], timeout: true }，不是错误；按 nextPollMs 继续下一轮。
 */

type Row = Record<string, any>;

async function agentRow(id: string): Promise<Row | null> {
  try {
    const response = await db(
      `wb_agents?id=eq.${encodeURIComponent(id)}&select=id,kind,active,platform&limit=1`,
    );
    const rows = await readJson<Row[]>(response);
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  } catch {
    return null;
  }
}

/** 这个传信员能代领哪些 bot 的单：同平台 + 还在线。没有平台信息返回 null（退回全量代领）。 */
async function coverScopeIds(platform: string | null): Promise<string[] | null> {
  if (!platform) return null;
  try {
    const response = await db(
      `wb_agents?select=id&platform=eq.${encodeURIComponent(platform)}&active=eq.true&limit=500`,
    );
    const rows = await readJson<Row[]>(response);
    return Array.isArray(rows) ? rows.map((row) => String(row.id)) : [];
  } catch {
    return [];
  }
}

const DEFAULT_WAIT_S = 20;
const MAX_WAIT_S = 45;
const POLL_MS = 1500;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function candidates(
  relay: string | null,
  target: string | null,
  take: number,
  cover: boolean,
  coverPlatformIds: string[] | null,
  since: string | null,
): Promise<Row[]> {
  const nowIso = new Date().toISOString();
  const where = [`status=eq.pending`, `expires_at=gt.${nowIso}`];
  if (relay && cover) {
    // 代领：自己名下的 + 还没指定传信员的。
    // 传信员按平台划分，所以「没指定传信员」也只在**本平台的 bot** 里挑；
    // 没有平台信息（老登记）才退回全量代领，响应里会带 warning。
    if (coverPlatformIds && coverPlatformIds.length) {
      where.push(
        `or=(relay_agent.eq.${encodeURIComponent(relay)},` +
        `and(relay_agent.is.null,target_agent.in.(${coverPlatformIds.join(',')})))`,
      );
    } else if (coverPlatformIds) {
      // 本平台一个 bot 都没登记：只取自己名下的，别去代领别人的
      where.push(`relay_agent=eq.${encodeURIComponent(relay)}`);
    } else {
      where.push(`or=(relay_agent.eq.${encodeURIComponent(relay)},relay_agent.is.null)`);
    }
  } else if (relay) {
    where.push(`relay_agent=eq.${encodeURIComponent(relay)}`);
  } else {
    where.push('relay_agent=is.null');
  }
  if (target) where.push(`target_agent=eq.${encodeURIComponent(target)}`);
  // 增量（R7）：只取这个时间之后创建的派单，别让轮询每轮都捞全部历史。
  if (since) where.push(`created_at=gte.${encodeURIComponent(since)}`);
  const response = await db(
    `wb_dispatches?select=*&${where.join('&')}&order=priority_rank.asc,created_at.asc&limit=${take}`,
  );
  const rows = await readJson<Row[]>(response);
  return Array.isArray(rows) ? rows : [];
}

/** 原子领取：只有 status 仍是 pending 的那一次更新能拿到行。 */
async function claim(row: Row, relay: string | null, who: string): Promise<Row | null> {
  const nowIso = new Date().toISOString();
  const patch: Record<string, unknown> = {
    status: 'claimed',
    claimed_by: relay ?? who,
    claimed_at: nowIso,
    attempts: (Number(row.attempts) || 0) + 1,
    updated_at: nowIso,
  };
  // 没指定传信员的单，领取时记到领取人头上，页面上才看得出谁在管
  if (relay && !row.relay_agent) patch.relay_agent = relay;
  const response = await db(`wb_dispatches?id=eq.${row.id}&status=eq.pending&select=*`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(patch),
  });
  const rows = await readJson<Row[]>(response);
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

let lastSweep = 0;
async function sweepExpired(): Promise<void> {
  if (Date.now() - lastSweep < 30_000) return;
  lastSweep = Date.now();
  try {
    await db(`wb_dispatches?status=eq.pending&expires_at=lt.${new Date().toISOString()}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'expired', note: '过了有效期没人取', updated_at: new Date().toISOString() }),
    });
  } catch {
    /* 清扫失败不影响取单 */
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const who = await requireIdentity(req, res);
  if (!who) return;
  if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed. 待命用 GET。' });

  try {
    const relayParam = text(req.query.relay, 32);
    const target = text(req.query.target, 32);
    if (relayParam === undefined || target === undefined) {
      return json(res, 400, { error: 'relay/target 太长。' });
    }
    const relay = relayParam ?? (who.role === 'agent' ? who.id : null);
    const cover = req.query.cover === '1' || req.query.cover === 'true';
    const relayRow = relay ? await agentRow(relay) : null;
    const relayPlatform = relayRow?.platform ?? null;
    const coverIds = cover ? await coverScopeIds(relayPlatform) : null;
    const take = Math.round(num(req.query.take, 1, 10) ?? 1);
    const waitS = Math.min(Math.max(num(req.query.wait, 0, MAX_WAIT_S) ?? DEFAULT_WAIT_S, 0), MAX_WAIT_S);

    // 增量游标（R7）：传上一轮的 cursor，只取之后新建的派单。
    const sinceRaw = text(req.query.since, 40);
    if (sinceRaw === undefined) return json(res, 400, { error: 'since 太长。' });
    const sinceDate = sinceRaw ? new Date(sinceRaw) : null;
    if (sinceRaw && (!sinceDate || Number.isNaN(sinceDate.getTime()))) {
      return json(res, 400, { error: 'since 需要 ISO 时间，例如 2026-11-20T09:00:00Z。', got: sinceRaw });
    }
    const sinceIso = sinceDate ? sinceDate.toISOString() : null;

    await Promise.all([sweepExpired(), relay ? touchAgent(relay) : Promise.resolve()]);

    const startedAt = Date.now();
    const deadline = startedAt + waitS * 1000;
    const claimed: Row[] = [];

    if (waitS === 0) {
      for (const row of await candidates(relay, target, take, cover, coverIds, sinceIso)) {
        const got = await claim(row, relay, who.id);
        if (got) claimed.push(got);
        if (claimed.length >= take) break;
      }
    } else {
      while (true) {
        for (const row of await candidates(relay, target, take - claimed.length, cover, coverIds, sinceIso)) {
          const got = await claim(row, relay, who.id);
          if (got) claimed.push(got);
          if (claimed.length >= take) break;
        }
        if (claimed.length >= take) break;
        const left = deadline - Date.now();
        if (left < POLL_MS) break;
        await sleep(Math.min(POLL_MS, left));
      }
    }

    return json(res, 200, {
      dispatches: claimed.map((d) => ({
        id: d.id,
        kind: d.kind,
        headline: d.headline,
        hint: d.hint,
        priority: d.priority,
        target_agent: d.target_agent,
        task_id: d.task_id,
        project_id: d.project_id,
        expires_at: d.expires_at,
        created_at: d.created_at,
        status: d.status,
        claimed_at: d.claimed_at,
        // bot 醒了自己取正文，传信员不用搬运内容
        prompt_url: d.task_id ? `/api/studio/prompt?task=${d.task_id}` : null,
      })),
      timeout: claimed.length === 0,
      waitedMs: Date.now() - startedAt,
      relay,
      cover,
      // cover 的作用范围：own=只取自己的；platform:<名字>=代领本平台 bot 的单；all=老登记没写 platform，退回全量
      coverScope: cover ? (relayPlatform ? `platform:${relayPlatform}` : 'all') : 'own',
      ...(cover && !relayPlatform
        ? { warning: '你的登记里没有 platform，cover 会代领所有平台的单。补上：PATCH /api/studio/agents?id=<你自己> {"platform":"<你的平台>"}' }
        : {}),
      nextPollMs: claimed.length ? 0 : POLL_MS,
      // 下一轮把这个原样传回来：只要之后新建的派单，不用每轮重扫。
      cursor: new Date().toISOString(),
      since: sinceIso,
      note: claimed.length
        ? '已领取（claimed）。叫醒 bot 后 PATCH /api/studio/dispatch?id=<id> {status:"delivered"}。'
        : '这段时间没有新派单；按 nextPollMs 继续待命。',
    });
  } catch (error) {
    return json(res, 503, { error: '待命接口不可用。', detail: String((error as Error)?.message ?? error) });
  }
}
