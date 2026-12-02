import type { VercelRequest, VercelResponse } from '@vercel/node';
import { db, getOwner, json, readJson } from '../_lib';
import { intIn, optionalText, parseDay, today, uuidOrNull } from './_shared';
import { wbAgent } from '../_identity';

/** 记账只认这三个数值字段；写成 total_tokens 之类会被静默记成 0，所以直接拒。 */
const TOKEN_FIELDS = ['tokens_in', 'tokens_out', 'waste_tokens'] as const;

const TOKEN_KEYS = new Set<string>([
  'day', 'project', 'project_id', 'task_id', 'tokens_in', 'tokens_out', 'waste_tokens',
  'waste_reason', 'model', 'sessions', 'note', 'conversations',
]);

function money(value: unknown, label: string): number | null {
  if (value === undefined || value === null || value === '') return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : null;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method === 'POST') {
      const agent = await wbAgent(req);
      if (!agent) return json(res, 401, { error: 'Invalid agent token.' });

      const body = (req.body ?? {}) as Record<string, unknown>;

      const unknown = Object.keys(body).filter((key) => !TOKEN_KEYS.has(key));
      if (unknown.length) {
        return json(res, 400, {
          error: `不认的字段：${unknown.join('、')}。token 记账只认 tokens_in / tokens_out / waste_tokens / conversations。`,
          hint: '一天报一次当天总量，写成 {tokens_in, tokens_out}；空耗放 waste_tokens；对话次数放 conversations。total_tokens 这类字段不在契约里。',
          fields: [...TOKEN_FIELDS, 'conversations'],
        });
      }
      const hasTokenField = TOKEN_FIELDS.some((key) => body[key] !== undefined && body[key] !== null && body[key] !== '');
      const hasConversations = body.conversations !== undefined && body.conversations !== null && body.conversations !== '';
      if (!hasTokenField && !hasConversations) {
        return json(res, 400, {
          error: 'body 里没有任何可识别的数字：至少要给 tokens_in / tokens_out（waste_tokens 可选），或 conversations（对话次数）。',
          fields: [...TOKEN_FIELDS, 'conversations'],
        });
      }

      const day = parseDay(body.day) ?? today();
      const tokensIn = money(body.tokens_in, 'tokens_in');
      const tokensOut = money(body.tokens_out, 'tokens_out');
      const waste = money(body.waste_tokens, 'waste_tokens');
      const conversations = money(body.conversations, 'conversations');
      if (tokensIn === null || tokensOut === null || waste === null || conversations === null) {
        return json(res, 400, { error: 'Token / conversation counts must be positive integers.' });
      }
      const reason = optionalText(body.waste_reason, 240);
      if (reason === undefined) return json(res, 400, { error: 'waste_reason is too long.' });
      if (waste > 0 && !reason) {
        return json(res, 400, { error: 'waste_reason is required when waste_tokens is above zero.' });
      }
      if (waste > tokensIn + tokensOut) {
        return json(res, 400, { error: 'waste_tokens cannot exceed the day total.' });
      }

      let projectId: string | null | undefined = uuidOrNull(body.project_id);
      if (projectId === undefined) return json(res, 400, { error: 'Invalid project id.' });
      if (!projectId && typeof body.project === 'string' && body.project.trim()) {
        const lookup = await db(`wb_projects?name=ilike.${encodeURIComponent(body.project.trim())}&select=id&limit=1`);
        const rows = await readJson(lookup);
        projectId = Array.isArray(rows) && rows[0] ? rows[0].id : null;
        if (!projectId) return json(res, 404, { error: `Project not found: ${body.project}` });
      }

      const sessions = body.sessions === undefined || body.sessions === null
        ? null
        : intIn(body.sessions, 0, 10000);
      if (body.sessions !== undefined && body.sessions !== null && sessions === null) {
        return json(res, 400, { error: 'sessions must be a whole number.' });
      }

      // 按任务归集（R12）：同一 bot 同一天多任务按 task_id 拆行，不传就落原来那行。
      const taskId = uuidOrNull(body.task_id);
      if (taskId === undefined) return json(res, 400, { error: 'task_id 不是合法任务 id。' });

      const row: Record<string, unknown> = {
        agent,
        day,
        project_id: projectId,
        task_id: taskId,
        tokens_in: tokensIn,
        tokens_out: tokensOut,
        waste_tokens: waste,
        waste_reason: reason ?? null,
        model: optionalText(body.model, 80) ?? null,
        sessions,
        note: optionalText(body.note, 500) ?? null,
        updated_at: new Date().toISOString(),
      };
      if (hasConversations) row.conversations = conversations;

      const written = await db('wb_token_usage?on_conflict=agent,day,project_key,task_key&select=*', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify(row),
      });
      const rows = await readJson(written);
      if (!written.ok) return json(res, 400, { error: 'Could not save token usage.', detail: rows });
      return json(res, 201, rows[0]);
    }

    if (req.method === 'GET') {
      // 按任务汇总（R12）：bot 拿自己的令牌就能查“这一单花了多少”。
      const taskId = uuidOrNull(req.query.task);
      if (taskId === undefined) return json(res, 400, { error: 'task 不是合法任务 id。' });
      const agent = await wbAgent(req);
      const owner = agent ? null : await getOwner(req);
      if (!agent && !owner) return json(res, 401, { error: 'Sign in required.' });

      if (taskId) {
        const rows = await readJson<any[]>(
          await db(`wb_token_usage?task_id=eq.${taskId}&select=*&order=day.asc&limit=500`),
        );
        const list = Array.isArray(rows) ? rows : [];
        const totals = list.reduce(
          (acc, r) => ({
            tokens_in: acc.tokens_in + (Number(r.tokens_in) || 0),
            tokens_out: acc.tokens_out + (Number(r.tokens_out) || 0),
            waste_tokens: acc.waste_tokens + (Number(r.waste_tokens) || 0),
            days: acc.days + 1,
          }),
          { tokens_in: 0, tokens_out: 0, waste_tokens: 0, days: 0 },
        );
        return json(res, 200, { task_id: taskId, rows: list, totals });
      }

      if (!owner) {
        return json(res, 403, { error: '整表列表只有 owner 能看；bot 用 ?task=<任务 id> 查单条成本。' });
      }
      const day = parseDay(req.query.day);
      const filter = day ? `day=eq.${day}` : `day=gte.${new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10)}`;
      const response = await db(`wb_token_usage?select=*&${filter}&order=day.desc,agent.asc&limit=500`);
      return json(res, response.status, await readJson(response));
    }

    return json(res, 405, { error: 'Method not allowed.' });
  } catch {
    return json(res, 503, { error: 'Studio is not configured.' });
  }
}
