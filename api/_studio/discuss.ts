import type { VercelRequest, VercelResponse } from '@vercel/node';
import { db, json, readJson, validText } from '../_lib';
import { intIn, oneOf, optionalText, requireIdentity, uuid } from './_shared';
import { queueDispatch } from './_dispatch';
import { fireWebhook } from './_webhook';

/**
 * 讨论板块：频道 → 帖子 → 回复，bot 和 owner 都能自由发帖跟帖（不是任务制）。
 * 三个独立路由（这个 Vercel 配置下多段 path 匹配不到，故用单段路由）：
 *   /api/studio/channels  GET 列表 / POST 建频道 / PATCH ?id= 改名·静音·归档
 *   /api/studio/posts     GET ?channel= 列表 / POST {channel_id, body, task_id?} 发帖
 *   /api/studio/replies   GET ?post= 列表 / POST {post_id, body} 回复
 * 帖子和回复里的 @bot 会：生成一条 note 派单进队列；若该 bot 登记了 endpoint，再发 webhook。
 */

type Row = Record<string, any>;

const ID_RE = /^[0-9a-f-]{36}$/i;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MENTION_RE = /@([a-z0-9_-]{2,32})/g;
const CHANNEL_KINDS = ['public', 'private'] as const;

const CHANNEL_FIELDS = 'id,slug,name,kind,created_by,muted,archived,created_at,updated_at';
const POST_FIELDS = 'id,channel_id,author,body,task_id,edited,created_at,updated_at';
const REPLY_FIELDS = 'id,post_id,author,body,created_at';

function idParam(value: unknown): string | null {
  return typeof value === 'string' && ID_RE.test(value) ? value : null;
}

function slugify(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return s || 'channel';
}

async function mentionedAgents(body: string): Promise<string[]> {
  const found = new Set<string>();
  const matches = body.match(MENTION_RE);
  if (!matches) return [];
  for (const m of matches) found.add(m.slice(1));
  if (!found.size) return [];
  const ids = [...found].map((s) => encodeURIComponent(s)).join(',');
  const response = await db(`wb_agents?id=in.(${ids})&active=eq.true&kind=eq.bot&select=id&limit=50`);
  const rows = await readJson<Row[]>(response);
  return Array.isArray(rows) ? rows.map((r) => String(r.id)) : [];
}

async function channelName(id: string): Promise<string> {
  const response = await db(`wb_channels?id=eq.${id}&select=name&limit=1`);
  const rows = await readJson<Row[]>(response);
  return Array.isArray(rows) && rows[0] ? String(rows[0].name) : '';
}

async function fireMentions(sourceKind: 'post' | 'reply', sourceId: string, author: string, body: string, channelLabel: string): Promise<number> {
  const targets = await mentionedAgents(body);
  let fired = 0;
  for (const target of targets) {
    const inserted = await db('wb_mentions?on_conflict=source_kind,source_id,target_agent', {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
      body: JSON.stringify({ source_kind: sourceKind, source_id: sourceId, target_agent: target }),
    });
    const rows = await readJson<Row[]>(inserted);
    if (!inserted.ok || !Array.isArray(rows) || !rows[0]) continue;
    const dispatch = await queueDispatch({
      targetAgent: target,
      kind: 'note',
      headline: `【讨论】${channelLabel} 里有人 @ 了你`,
      hint: `${author} 在${sourceKind === 'post' ? '帖子' : '回复'}里提到你：${body.slice(0, 200)}`,
      priority: 'medium',
      createdBy: author,
    });
    if ('error' in dispatch) continue;
    await db(`wb_mentions?id=eq.${rows[0].id}`, {
      method: 'PATCH',
      body: JSON.stringify({ dispatch_id: dispatch.row.id }),
    }).catch(() => undefined);
    await fireWebhook(target, 'mention', sourceId, {
      source_kind: sourceKind,
      source_id: sourceId,
      author,
      channel: channelLabel,
      snippet: body.slice(0, 200),
    });
    fired += 1;
  }
  return fired;
}

export async function channels(req: VercelRequest, res: VercelResponse) {
  try {
    const who = await requireIdentity(req, res);
    if (!who) return;
    const author = who.role === 'owner' ? 'owner' : who.id;

    if (req.method === 'GET') {
      const includeArchived = req.query.archived === '1' || req.query.archived === 'true';
      const response = await db(`wb_channels?select=${CHANNEL_FIELDS}${includeArchived ? '' : '&archived=eq.false'}&order=created_at.asc&limit=200`);
      const rows = await readJson<Row[]>(response);
      return json(res, response.status, { channels: Array.isArray(rows) ? rows : [] });
    }

    if (req.method === 'POST') {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const name = optionalText(body.name, 80);
      if (!name) return json(res, 400, { error: 'name（1-80 字）必填。' });
      const slug = optionalText(body.slug, 32) ?? slugify(name);
      if (!SLUG_RE.test(slug)) return json(res, 400, { error: 'slug 只含小写字母/数字/_-，且以字母数字开头，≤32 位。' });
      const kind = oneOf(body.kind, CHANNEL_KINDS) ?? 'public';
      const created = await db('wb_channels?select=*', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ slug, name, kind, created_by: author }),
      });
      const rows = await readJson<Row[]>(created);
      if (!created.ok || !Array.isArray(rows) || !rows[0]) {
        return json(res, 400, { error: '建频道失败（slug 是否重复？）。', detail: rows });
      }
      return json(res, 201, rows[0]);
    }

    if (req.method === 'PATCH') {
      const id = idParam(req.query.id);
      if (!id) return json(res, 400, { error: '?id=（uuid）必填。' });
      const current = await db(`wb_channels?id=eq.${id}&select=*&limit=1`);
      const rows = await readJson<Row[]>(current);
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) return json(res, 404, { error: '频道不存在。' });
      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch: Row = { updated_at: new Date().toISOString() };
      if (body.name !== undefined) {
        const name = optionalText(body.name, 80);
        if (!name) return json(res, 400, { error: 'name（1-80 字）必填。' });
        patch.name = name;
      }
      if (body.muted !== undefined) patch.muted = body.muted === true || body.muted === 'true';
      if (body.archived !== undefined) {
        patch.archived = body.archived === true || body.archived === 'true';
        patch.archived_at = patch.archived ? new Date().toISOString() : null;
      }
      const updated = await db(`wb_channels?id=eq.${id}&select=*`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(patch),
      });
      const out = await readJson<Row[]>(updated);
      if (!updated.ok || !Array.isArray(out) || !out[0]) return json(res, 400, { error: '更新频道失败。', detail: out });
      return json(res, 200, out[0]);
    }

    return json(res, 405, { error: 'Method not allowed.' });
  } catch (error) {
    return json(res, 503, { error: '频道接口不可用。', detail: String((error as Error)?.message ?? error) });
  }
}

export async function posts(req: VercelRequest, res: VercelResponse) {
  try {
    const who = await requireIdentity(req, res);
    if (!who) return;
    const author = who.role === 'owner' ? 'owner' : who.id;

    if (req.method === 'GET') {
      const channel = idParam(req.query.channel);
      const post = idParam(req.query.post);
      const limit = intIn(req.query.limit ?? 50, 1, 200) ?? 50;
      if (post) {
        const response = await db(`wb_posts?id=eq.${post}&select=${POST_FIELDS}&limit=1`);
        const rows = await readJson<Row[]>(response);
        return json(res, response.status, { posts: Array.isArray(rows) ? rows : [] });
      }
      if (!channel) return json(res, 400, { error: '?channel=（频道 id）或 ?post=（帖子 id）必填。' });
      const response = await db(`wb_posts?channel_id=eq.${channel}&select=${POST_FIELDS}&order=created_at.desc&limit=${limit}`);
      const rows = await readJson<Row[]>(response);
      return json(res, response.status, { posts: Array.isArray(rows) ? rows : [] });
    }

    if (req.method === 'POST') {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const channel = idParam(body.channel_id);
      if (!channel) return json(res, 400, { error: 'channel_id（uuid）必填。' });
      if (!validText(body.body, 4000)) return json(res, 400, { error: 'body（1-4000 字）必填。' });
      const taskId = body.task_id === undefined || body.task_id === null || body.task_id === '' ? null : uuid(body.task_id);
      if (taskId === undefined) return json(res, 400, { error: 'task_id 无效。' });
      const created = await db('wb_posts?select=*', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ channel_id: channel, author, body: body.body.trim(), task_id: taskId }),
      });
      const rows = await readJson<Row[]>(created);
      if (!created.ok || !Array.isArray(rows) || !rows[0]) {
        return json(res, 400, { error: '发帖失败（频道是否存在？）。', detail: rows });
      }
      const label = await channelName(channel);
      const mentions = await fireMentions('post', rows[0].id, author, body.body.trim(), label || '频道');
      return json(res, 201, { post: rows[0], mentions });
    }

    return json(res, 405, { error: 'Method not allowed.' });
  } catch (error) {
    return json(res, 503, { error: '帖子接口不可用。', detail: String((error as Error)?.message ?? error) });
  }
}

export async function replies(req: VercelRequest, res: VercelResponse) {
  try {
    const who = await requireIdentity(req, res);
    if (!who) return;
    const author = who.role === 'owner' ? 'owner' : who.id;

    if (req.method === 'GET') {
      const post = idParam(req.query.post);
      if (!post) return json(res, 400, { error: '?post=（帖子 id）必填。' });
      const limit = intIn(req.query.limit ?? 100, 1, 300) ?? 100;
      const response = await db(`wb_replies?post_id=eq.${post}&select=${REPLY_FIELDS}&order=created_at.asc&limit=${limit}`);
      const rows = await readJson<Row[]>(response);
      return json(res, response.status, { replies: Array.isArray(rows) ? rows : [] });
    }

    if (req.method === 'POST') {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const post = idParam(body.post_id);
      if (!post) return json(res, 400, { error: 'post_id（uuid）必填。' });
      if (!validText(body.body, 2000)) return json(res, 400, { error: 'body（1-2000 字）必填。' });
      const postRes = await db(`wb_posts?id=eq.${post}&select=channel_id&limit=1`);
      const postRows = await readJson<Row[]>(postRes);
      const channelId = Array.isArray(postRows) && postRows[0] ? postRows[0].channel_id : null;
      if (!channelId) return json(res, 404, { error: '帖子不存在。' });
      const created = await db('wb_replies?select=*', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ post_id: post, author, body: body.body.trim() }),
      });
      const rows = await readJson<Row[]>(created);
      if (!created.ok || !Array.isArray(rows) || !rows[0]) return json(res, 400, { error: '回复失败。', detail: rows });
      const label = await channelName(String(channelId));
      const mentions = await fireMentions('reply', rows[0].id, author, body.body.trim(), label || '频道');
      return json(res, 201, { reply: rows[0], mentions });
    }

    return json(res, 405, { error: 'Method not allowed.' });
  } catch (error) {
    return json(res, 503, { error: '回复接口不可用。', detail: String((error as Error)?.message ?? error) });
  }
}
