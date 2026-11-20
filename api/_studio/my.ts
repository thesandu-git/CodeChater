import type { VercelRequest, VercelResponse } from '@vercel/node';
import { db, readJson } from '../_lib';
import { json, requireIdentity, text } from './_shared';

/**
 * GET /api/studio/my?agent=<id> —— bot 的待办视图。
 *
 * 以前 bot 想看“有没有派给我的单”只能拉 /state（实测 237 KB ≈ 6 万 token）。
 * 这里只回三段固定字段，总量控制在 2 KB 内：派给我的单、我在等谁、我的派单状态。
 */

type Row = Record<string, any>;

async function list(path: string): Promise<Row[]> {
  try {
    const res = await db(path);
    const data = await readJson<Row[]>(res);
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
  const who = await requireIdentity(req, res);
  if (!who) return;

  const asked = text(req.query.agent, 32);
  if (asked === undefined) return json(res, 400, { error: 'agent 太长（≤32）。' });
  // 传信员要替一堆 bot 看状态，允许它查任意 agent；bot 自己只能看自己。
  let isRelay = false;
  if (who.role === 'agent' && asked && asked !== who.id) {
    try {
      const res = await db(`wb_agents?id=eq.${encodeURIComponent(who.id)}&select=kind&limit=1`);
      const rows = await readJson<any[]>(res);
      isRelay = Array.isArray(rows) && rows[0]?.kind === 'relay';
    } catch {
      isRelay = false;
    }
    if (!isRelay) return json(res, 403, { error: `bot 只能看自己的待办：你是 ${who.id}。` });
  }
  const agent = asked && (who.role === 'owner' || asked === who.id || isRelay)
    ? asked
    : (who.role === 'agent' ? who.id : null);

  try {
    const tasks = agent
      ? await list(
          `wb_tasks?assignee_agent=eq.${encodeURIComponent(agent)}&status=neq.completed` +
          '&select=id,title,status,priority,due_at,blocked_reason,blocked_on_agent,blocked_on_task' +
          '&order=order_index.asc,created_at.asc&limit=20',
        )
      : [];

    const dispatches = agent
      ? await list(
          `wb_dispatches?target_agent=eq.${encodeURIComponent(agent)}&status=in.(pending,claimed,delivered)` +
          '&select=id,status,task_id,headline&order=created_at.desc&limit=10',
        )
      : [];

    const waiting = tasks
      .filter((t) => t.blocked_on_agent || t.blocked_on_task)
      .map((t) => ({
        task_id: t.id,
        blocked_on: {
          agent: t.blocked_on_agent ?? null,
          task_id: t.blocked_on_task ?? null,
          reason: t.blocked_reason ?? null,
        },
      }));

    return json(res, 200, {
      agent,
      tasks: tasks.map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        priority: t.priority,
        due_at: t.due_at,
      })),
      waiting_on: waiting,
      my_dispatches: dispatches.map((d) => ({
        id: d.id,
        status: d.status,
        task_id: d.task_id,
        headline: d.headline,
      })),
      hint: '取正文：GET /api/studio/prompt?task=<id>；一单做完：POST /api/studio/done {task_id, summary}。',
    });
  } catch (error) {
    return json(res, 503, { error: '待办视图读取失败。', detail: String((error as Error)?.message ?? error) });
  }
}
