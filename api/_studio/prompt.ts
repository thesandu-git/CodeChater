import type { VercelRequest, VercelResponse } from '@vercel/node';
import { db, readJson } from '../_lib';
import { json, requireIdentity, uuid } from './_shared';

type Row = Record<string, any>;

async function one(path: string): Promise<Row | null> {
  const res = await db(path);
  const data = await readJson<Row[]>(res);
  return Array.isArray(data) ? data[0] ?? null : null;
}

async function list(path: string): Promise<Row[]> {
  const res = await db(path);
  const data = await readJson<Row[]>(res);
  return Array.isArray(data) ? data : [];
}

function origin(req: VercelRequest): string {
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3120';
  const proto = (req.headers['x-forwarded-proto'] as string) || (String(host).startsWith('localhost') ? 'http' : 'https');
  return `${proto}://${host}`;
}

/**
 * 执行层：给 bot 一份可以直接塞进上下文的“任务执行摘要 prompt”。
 * 任务 id、项目 id 都能查；给项目 id 时取该项目当前最该做的那条任务。
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
  const who = await requireIdentity(req, res);
  if (!who) return;

  try {
    const taskId = uuid(req.query.task);
    const projectId = uuid(req.query.project);
    if (taskId === undefined || projectId === undefined) return json(res, 400, { error: 'id 无效。' });
    if (!taskId && !projectId) return json(res, 400, { error: '给 task 或 project。' });

    let task: Row | null = null;
    if (taskId) {
      task = await one(`wb_tasks?id=eq.${taskId}&select=*&limit=1`);
      if (!task) return json(res, 404, { error: '任务不存在。' });
    } else {
      const open = await list(
        `wb_tasks?project_id=eq.${projectId}&status=neq.completed&select=*&order=order_index.asc&limit=20`,
      );
      const rank = (s: string) => ({ blocked: 0, at_risk: 1, on_track: 2, on_hold: 3 }[s] ?? 4);
      task = open.sort((a, b) => rank(a.status) - rank(b.status))[0] ?? null;
      if (!task) return json(res, 404, { error: '这个项目没有未完成的任务。' });
    }

    const project = await one(`wb_studio_projects?id=eq.${task.project_id}&select=*&limit=1`);
    if (!project) return json(res, 404, { error: '任务所属项目不存在。' });
    const prod = project.product_id
      ? await one(`wb_products?id=eq.${project.product_id}&select=*&limit=1`)
      : null;
    const subtasks = await list(`wb_tasks?parent_id=eq.${task.id}&select=*&order=order_index.asc&limit=50`);
    const attachments = await list(`wb_attachments?task_id=eq.${task.id}&select=id,filename,mime,size_bytes,uploaded_by,created_at&order=created_at.asc&limit=100`);
    const milestones = await list(`wb_milestones?project_id=eq.${task.project_id}&select=*&order=due_at.asc&limit=20`);
    const siblings = await list(`wb_tasks?project_id=eq.${task.project_id}&select=id,title,status,order_index&order=order_index.asc&limit=100`);

    const base = origin(req);
    const label: Record<string, string> = {
      on_track: '正常推进', at_risk: '有风险', blocked: '受阻', on_hold: '暂停', completed: '已完成',
    };
    const priority: Record<string, string> = { high: '高', medium: '中', low: '低' };

    const prompt = [
      `# 任务执行摘要 · ${task.title}`,
      '',
      `你在为「${prod?.name ?? project.product_name ?? '未归产品'}」产品下的「${project.name}」项目执行一条任务。`,
      '',
      '## 任务',
      `- 任务 id：${task.id}`,
      `- 状态：${label[task.status] ?? task.status} · 优先级：${priority[task.priority] ?? task.priority}`,
      `- 指派：${task.assignee_agent ?? '未指派'}${task.owner_required ? '（需要主人亲手确认）' : ''}`,
      `- 截止：${task.due_at ?? '未设置'} · 进度：${task.progress ?? 0}%`,
      '',
      '## 任务规划',
      task.plan ? task.plan : '（还没写，先补一段可执行的步骤再动手。）',
      '',
      '## 验收',
      task.acceptance ? task.acceptance : '（没写验收标准——按任务规划交付，并在回传里写清你怎么验的。）',
      task.verifier_agent
        ? `验收人：${task.verifier_agent}（只有它能 PATCH {verified:true}；你的 done 只是声明）`
        : '验收人：未指定（这条做完 = completed，还不等于可交付）',
      task.blocked_on_agent || task.blocked_on_task
        ? `正在等：${task.blocked_on_agent ?? '（未写人名）'}${task.blocked_on_task ? ` 的任务 ${task.blocked_on_task}` : ''}`
        : '',
      '',
      '## 子任务',
      subtasks.length
        ? subtasks.map((s) => `- [${s.status === 'completed' ? 'x' : ' '}] ${s.title}${s.assignee_agent ? ` · ${s.assignee_agent}` : ''}`).join('\n')
        : '（无）',
      '',
      '## 附件',
      attachments.length
        ? attachments.map((a) => `- ${a.filename}（${Math.max(1, Math.round((Number(a.size_bytes) || 0) / 1024))} KB，${a.mime}）: GET ${base}/api/studio/attachments?id=${a.id}&download=1 ｜ 带自己的令牌并用 curl -L，直接落盘`).join('\n')
        : '（这条任务没有附件）',
      '',
      '## 项目上下文',
      `- 项目：${project.name}（阶段 ${project.stage} / 状态 ${project.status} / 进度 ${project.progress}%）`,
      `- 项目目的：${project.purpose || '未填写'}`,
      `- 项目规划：${project.plan || '未填写'}`,
      `- 项目综述：${project.summary || '未填写'}`,
      `- 同期任务：${siblings.filter((s) => s.id !== task.id).map((s) => `${s.title}(${label[s.status] ?? s.status})`).join('、') || '无'}`,
      milestones.length
        ? `- 里程碑：${milestones.map((m) => `${m.due_at} ${m.title}${m.done_at ? ' ✓' : ''}`).join('；')}`
        : '- 里程碑：无',
      '',
      '## 回传（必做）',
      `0. 先看有没有别的单：GET ${base}/api/studio/my?agent=<你的 id>（≤2 KB，别去拉 /state）`,
      `1. 做完这条：POST ${base}/api/studio/done，body {"task_id":"${task.id}","summary":"≤4000 字：改了什么、怎么验的","tokens_in":n,"tokens_out":n,"idempotency_key":"可选"}`,
      '   —— 一次落三件：汇报 + token 记账 + 任务 completed；同一 idempotency_key 重放返回 duplicate，不重复写',
      `2. 中途推进：POST ${base}/api/studio/report，body {"project":"${project.name}","kind":"progress","summary":"一句话","outcome":"advanced","percent":<0-100>}`,
      `3. 卡住或等别人：PATCH ${base}/api/studio/tasks?id=${task.id}，body {"status":"blocked","blocked_reason":"卡在哪","blocked_on_agent":"<在等谁>","blocked_on_task":"<等哪条任务>"}`,
      `4. 汇报写错了：PATCH ${base}/api/studio/report?id=<汇报 id>，body {"summary":"改后的"}（只限本人 24 小时内，旧值留档）`,
      '',
      '不要改任务的状态之外的项目字段；阶段和变现口径由制定层决定。所有回传都用 `Authorization: Bearer <你的 bridge 令牌>`。',
    ].join('\n');

    return json(res, 200, {
      taskId: task.id,
      projectId: project.id,
      productId: project.product_id ?? null,
      task,
      attachments,
      prompt,
      contract: {
        my: `${base}/api/studio/my?agent=${task.assignee_agent ?? '<bot id>'}`,
        done: `${base}/api/studio/done`,
        report: `${base}/api/studio/report`,
        tokens: `${base}/api/studio/tokens`,
        complete: `${base}/api/studio/tasks?id=${task.id}`,
        check: `${base}/api/studio/check`,
      },
    });
  } catch (error) {
    return json(res, 503, { error: '任务摘要生成失败。', detail: String((error as Error)?.message ?? error) });
  }
}
