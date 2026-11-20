import type { VercelRequest, VercelResponse } from '@vercel/node';
import { db, getOwner, json, readJson, validText } from '../_lib';
import {
  OUTCOMES,
  REPORT_KINDS,
  intIn,
  oneOf,
  optionalText,
  parseDay,
  today,
  uuidOrNull,
} from './_shared';
import { wbAgent } from '../_identity';

/** Resolve a project by uuid or exact name so a bot can report without ids. */
async function resolveProject(value: unknown): Promise<{ id: string; name: string; stage: string; status: string; blocked_reason: string | null } | null | 'invalid'> {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return 'invalid';
  const text = value.trim();
  if (!text) return null;

  const looksLikeId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text);
  if (looksLikeId) {
    const response = await db(`wb_projects?id=eq.${text}&select=id,name,stage,status,blocked_reason&limit=1`);
    const rows = await readJson<any[]>(response);
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  }
  if (text.length > 180) return 'invalid';
  const byName = await db(`wb_projects?name=ilike.${encodeURIComponent(text)}&select=id,name,stage,status,blocked_reason&limit=1`);
  const rows = await readJson<any[]>(byName);
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method === 'POST') {
      const agent = await wbAgent(req);
      if (!agent) return json(res, 401, { error: 'Invalid agent token.' });

      const body = (req.body ?? {}) as Record<string, unknown>;
      // 500 字上限逼着把有效信息压掉再分段补发（coder001 被拒过两次），放到 4000。
      const SUMMARY_LIMIT = 4000;
      const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
      if (!summary) {
        return json(res, 400, { error: 'summary 必填（1-4000 字）。', limit: SUMMARY_LIMIT, got: 0 });
      }
      if (summary.length > SUMMARY_LIMIT) {
        return json(res, 400, {
          error: `summary 太长：${summary.length} 字，上限 ${SUMMARY_LIMIT} 字。`,
          limit: SUMMARY_LIMIT,
          got: summary.length,
        });
      }
      const kind = oneOf(body.kind, REPORT_KINDS) ?? 'progress';
      const outcome = oneOf(body.outcome, OUTCOMES)
        ?? (kind === 'blocker' ? 'unchanged' : 'advanced');
      const percent = body.percent === undefined || body.percent === null ? null : intIn(body.percent, 0, 100);
      if (percent === null && body.percent !== undefined && body.percent !== null) {
        return json(res, 400, { error: 'percent must be an integer from 0 to 100.' });
      }
      const detail = optionalText(body.detail, 8000);
      if (detail === undefined) return json(res, 400, { error: 'Detail is too long.' });
      const blocked = body.blocked === true || kind === 'blocker';
      const blockedBy = optionalText(body.blocker_owner, 120);
      const tokens = body.tokens_total === undefined ? 0 : Number(body.tokens_total);
      if (!Number.isFinite(tokens) || tokens < 0) return json(res, 400, { error: 'tokens_total must be a number.' });

      const ref = body.project_id ?? body.project;
      let project: Awaited<ReturnType<typeof resolveProject>> = null;
      if (ref !== undefined && ref !== null && ref !== '') {
        project = await resolveProject(ref);
        if (project === 'invalid') return json(res, 400, { error: 'Invalid project reference.' });
        if (!project) return json(res, 404, { error: `Project not found: ${String(ref)}` });
      }

      const day = parseDay(body.day) ?? today();
      const inserted = await db('wb_reports?select=*', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          project_id: project?.id ?? null,
          agent,
          kind,
          summary: summary,
          detail: detail ?? '',
          percent,
          outcome,
          blocked,
          blocker_owner: blockedBy ?? null,
          tokens_total: Math.round(tokens),
          task_id: uuidOrNull(body.task_id) ?? null,
          source: optionalText(body.source, 40) ?? 'api',
          day,
        }),
      });
      const rows = await readJson(inserted);
      if (!inserted.ok) return json(res, 400, { error: 'Could not record the report.', detail: rows });
      const report = rows[0];

      if (project) {
        const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
        if (outcome === 'advanced') patch.last_progress_at = new Date().toISOString();
        if (blocked) {
          patch.status = 'blocked';
          patch.blocked_reason = summary.slice(0, 240);
          if (blockedBy) patch.blocker_owner = blockedBy;
        } else if (outcome === 'advanced' && project.status === 'blocked') {
          patch.status = 'active';
          patch.blocked_reason = null;
          patch.blocker_owner = null;
        }
        await db(`wb_projects?id=eq.${project.id}`, {
          method: 'PATCH',
          body: JSON.stringify(patch),
        });
      }

      return json(res, 201, {
        id: report.id,
        agent,
        day,
        outcome,
        blocked,
        project: project ? { id: project.id, name: project.name, stage: project.stage } : null,
      });
    }

    if (req.method === 'GET') {
      const owner = await getOwner(req);
      if (!owner) return json(res, 401, { error: 'Sign in required.' });
      const day = parseDay(req.query.day);
      const projectId = uuidOrNull(req.query.project_id);
      const agent = optionalText(req.query.agent, 32);
      const limit = intIn(req.query.limit ?? 60, 1, 200) ?? 60;
      const filters = [
        day ? `day=eq.${day}` : '',
        projectId ? `project_id=eq.${projectId}` : '',
        agent ? `agent=eq.${agent}` : '',
      ].filter(Boolean);
      const query = filters.length ? `&${filters.join('&')}` : '';
      const response = await db(`wb_reports?select=*${query}&order=created_at.desc&limit=${limit}`);
      return json(res, response.status, await readJson(response));
    }

    if (req.method === 'PATCH') {
      const agent = await wbAgent(req);
      if (!agent) return json(res, 401, { error: 'Invalid agent token.' });
      const id = uuidOrNull(req.query.id ?? req.query.report);
      if (!id) return json(res, 400, { error: '需要 report id：PATCH /api/studio/report?id=<id>。' });

      const found = await db(`wb_reports?id=eq.${id}&select=*&limit=1`);
      const foundRows = await readJson<any[]>(found);
      const report = Array.isArray(foundRows) ? foundRows[0] : null;
      if (!report) return json(res, 404, { error: '没有这条汇报。' });

      if (report.agent !== agent) {
        return json(res, 403, { error: '只能改自己发的那条汇报。', owner: report.agent });
      }
      const ageMs = Date.now() - new Date(report.created_at).getTime();
      if (!(ageMs >= 0 && ageMs <= 24 * 60 * 60 * 1000)) {
        return json(res, 403, {
          error: '超过 24 小时不能改，补一条更正汇报。',
          created_at: report.created_at,
          hint: 'POST /api/studio/report 再发一条，写清更正的是哪条。',
        });
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      if (body.summary !== undefined) {
        const next = typeof body.summary === 'string' ? body.summary.trim() : '';
        if (!next) return json(res, 400, { error: 'summary 不能改成空。', got: 0 });
        if (next.length > 4000) {
          return json(res, 400, { error: `summary 太长：${next.length} 字，上限 4000 字。`, limit: 4000, got: next.length });
        }
        patch.summary = next;
      }
      if (body.detail !== undefined) {
        const next = optionalText(body.detail, 8000);
        if (next === undefined) return json(res, 400, { error: 'detail 太长（≤8000）。' });
        patch.detail = next ?? '';
      }
      if (!Object.keys(patch).length) return json(res, 400, { error: '没有要改的字段：给 summary 或 detail。' });

      // 旧值先留档：账上要能看出“改过什么”，而不是只剩最后一版。
      const revision = await db('wb_reports_revisions?select=id', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          report_id: report.id,
          summary: report.summary,
          detail: report.detail ?? '',
          edited_by: agent,
        }),
      });
      if (!revision.ok) {
        return json(res, 503, { error: '旧值留档失败，汇报未改动。', detail: await readJson(revision) });
      }

      patch.edited = (Number(report.edited) || 0) + 1;
      patch.updated_at = new Date().toISOString();
      const updated = await db(`wb_reports?id=eq.${report.id}&select=*`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(patch),
      });
      const rows = await readJson<any[]>(updated);
      if (!updated.ok || !Array.isArray(rows) || !rows[0]) {
        return json(res, 400, { error: '改汇报失败。', detail: rows });
      }
      return json(res, 200, { ...rows[0], edited: patch.edited });
    }

    return json(res, 405, { error: 'Method not allowed.' });
  } catch {
    return json(res, 503, { error: 'Studio is not configured.' });
  }
}
