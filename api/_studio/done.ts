import type { VercelRequest, VercelResponse } from '@vercel/node';
import { db, readJson } from '../_lib';
import { closeDispatches } from './_dispatch';
import { json, requireIdentity, today, uuid } from './_shared';
import { wbAgent } from '../_identity';

/**
 * POST /api/studio/done —— 一条命令落三件：汇报 + token 记账 + 任务完成（+ 收尾派单）。
 *
 * 为什么要有它：完成一条任务原来是 4 次调用（PATCH 状态、POST /report、POST /tokens、
 * 有时还要 PATCH 一次补漏），"漏一处再补"是常态。这里要么三步全成立，要么整体失败，
 * 不留半成功的烂摊子。
 */

type Row = Record<string, any>;

const SUMMARY_LIMIT = 4000;

function intOrZero(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed.' });
  const who = await requireIdentity(req, res);
  if (!who) return;

  try {
    const agent = await wbAgent(req);
    if (!agent) return json(res, 401, { error: 'POST /done 要用 bot 自己的令牌。' });

    const body = (req.body ?? {}) as Record<string, unknown>;
    const taskId = uuid(body.task_id);
    if (!taskId) return json(res, 400, { error: 'task_id 必填（uuid）。' });

    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    if (!summary) return json(res, 400, { error: 'summary 必填（1-4000 字）。', limit: SUMMARY_LIMIT, got: 0 });
    if (summary.length > SUMMARY_LIMIT) {
      return json(res, 400, {
        error: `summary 太长：${summary.length} 字，上限 ${SUMMARY_LIMIT} 字。`,
        limit: SUMMARY_LIMIT,
        got: summary.length,
      });
    }

    const detail = body.detail === undefined || body.detail === null ? '' : String(body.detail);
    if (detail.length > 8000) return json(res, 400, { error: 'detail 太长（≤8000）。', got: detail.length });

    const tokensIn = intOrZero(body.tokens_in);
    const tokensOut = intOrZero(body.tokens_out);
    const waste = intOrZero(body.waste_tokens);
    if (tokensIn === null || tokensOut === null || waste === null) {
      return json(res, 400, { error: 'tokens_in / tokens_out / waste_tokens 必须是非负整数。' });
    }
    if (waste > 0 && !body.waste_reason) {
      return json(res, 400, { error: 'waste_tokens > 0 时要给 waste_reason。' });
    }
    const percent = body.percent === undefined || body.percent === null ? 100 : Number(body.percent);
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      return json(res, 400, { error: 'percent 必须是 0–100。' });
    }

    const idem = typeof body.idempotency_key === 'string' ? body.idempotency_key.trim().slice(0, 200) : '';
    const day = today();

    // 幂等：同一个 key 或“今天已经报过这条任务”都只认第一次。
    if (idem) {
      const again = await readJson<Row[]>(
        await db(`wb_reports?idempotency_key=eq.${encodeURIComponent(idem)}&select=id,created_at&limit=1`),
      );
      if (Array.isArray(again) && again[0]) {
        return json(res, 200, { ok: true, duplicate: true, report_id: again[0].id, reason: 'idempotency_key' });
      }
    }

    const taskRows = await readJson<Row[]>(
      await db(`wb_tasks?id=eq.${taskId}&select=*&limit=1`),
    );
    const task = Array.isArray(taskRows) ? taskRows[0] : null;
    if (!task) return json(res, 404, { error: '任务不存在。' });

    const todayReport = await readJson<Row[]>(
      await db(`wb_reports?task_id=eq.${taskId}&agent=eq.${encodeURIComponent(agent)}&day=eq.${day}&select=id&limit=1`),
    );
    if (task.status === 'completed' && Array.isArray(todayReport) && todayReport[0]) {
      return json(res, 200, {
        ok: true,
        duplicate: true,
        report_id: todayReport[0].id,
        reason: '任务已完成且今天已报过',
      });
    }

    // ① 汇报
    const reportRes = await db('wb_reports?select=*', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        project_id: task.project_id ?? null,
        agent,
        kind: 'progress',
        summary,
        detail,
        percent: Math.round(percent),
        outcome: 'advanced',
        blocked: false,
        tokens_total: tokensIn + tokensOut,
        task_id: taskId,
        source: 'api:done',
        day,
        idempotency_key: idem || null,
      }),
    });
    const reportRows = await readJson<Row[]>(reportRes);
    if (!reportRes.ok || !Array.isArray(reportRows) || !reportRows[0]) {
      // 并发重放可能撞唯一索引：当作 duplicate 返回，别再写一遍。
      if (idem) {
        const again = await readJson<Row[]>(
          await db(`wb_reports?idempotency_key=eq.${encodeURIComponent(idem)}&select=id&limit=1`),
        );
        if (Array.isArray(again) && again[0]) {
          return json(res, 200, { ok: true, duplicate: true, report_id: again[0].id, reason: 'idempotency_key' });
        }
      }
      return json(res, 500, { ok: false, failed_at: 'report', error: '写汇报失败。', detail: reportRows });
    }
    const report = reportRows[0];

    // ② token 记账（没给数就不写，别造 0 行）
    const hasTokens = tokensIn > 0 || tokensOut > 0 || waste > 0;
    if (hasTokens) {
      const tokenRes = await db('wb_token_usage?on_conflict=agent,day,project_key,task_key&select=*', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({
          agent,
          day,
          project_id: task.project_id ?? null,
          task_id: taskId,
          tokens_in: tokensIn,
          tokens_out: tokensOut,
          waste_tokens: waste,
          waste_reason: waste > 0 ? String(body.waste_reason).slice(0, 240) : null,
          model: body.model ? String(body.model).slice(0, 80) : null,
          note: 'POST /done',
          updated_at: new Date().toISOString(),
        }),
      });
      if (!tokenRes.ok) {
        const detail = await readJson(tokenRes);
        await db(`wb_reports?id=eq.${report.id}`, { method: 'DELETE' });
        return json(res, 500, { ok: false, failed_at: 'tokens', error: '写 token 记账失败，汇报已回滚。', detail });
      }
    }

    // ③ 任务完成 + 收尾派单
    const patchRes = await db(`wb_tasks?id=eq.${taskId}&select=*`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        status: 'completed',
        progress: 100,
        completed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        blocked_reason: null,
        blocked_on_agent: null,
        blocked_on_task: null,
      }),
    });
    const patched = await readJson<Row[]>(patchRes);
    if (!patchRes.ok || !Array.isArray(patched) || !patched[0]) {
      const detail = await readJson(patchRes);
      await db(`wb_reports?id=eq.${report.id}`, { method: 'DELETE' });
      if (hasTokens) {
        await db(`wb_token_usage?agent=eq.${encodeURIComponent(agent)}&day=eq.${day}&task_id=eq.${taskId}`, { method: 'DELETE' });
      }
      return json(res, 500, { ok: false, failed_at: 'task', error: '改任务状态失败，汇报与记账已回滚。', detail });
    }

    await db('wb_task_events', {
      method: 'POST',
      body: JSON.stringify({
        task_id: taskId,
        from_status: task.status,
        to_status: 'completed',
        actor_agent: agent,
        note: 'POST /done',
      }),
    });
    const closed = await closeDispatches(taskId, 'acked', '任务通过 /done 完成');

    return json(res, 200, {
      ok: true,
      duplicate: false,
      task_id: taskId,
      report_id: report.id,
      tokens_written: hasTokens,
      dispatches_closed: closed,
      status: patched[0].status,
      note: 'completed 只是执行方声明；验收人要 PATCH {verified:true} 才算可交付。',
    });
  } catch (error) {
    return json(res, 503, { error: 'done 接口不可用。', detail: String((error as Error)?.message ?? error) });
  }
}
