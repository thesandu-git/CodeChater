import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getOwner, json } from '../_lib';
import { wbAgent } from '../_identity';

export { json };

export const TZ = 'Asia/Colombo';
export const STAGES = ['idea', 'proposal', 'validated', 'build', 'testing', 'launch', 'revenue'] as const;
export const PROJECT_STATUSES = ['not_started', 'active', 'blocked', 'paused', 'done', 'killed', 'cancelled'] as const;
export const TASK_STATUSES = ['on_track', 'at_risk', 'blocked', 'completed', 'on_hold'] as const;
export const PRIORITIES = ['high', 'medium', 'low'] as const;
export const SCHEDULE_KINDS = ['work', 'review', 'decision', 'owner', 'milestone', 'payment'] as const;
export const DOC_KINDS = ['research', 'spec', 'report', 'note'] as const;

export type Identity = { role: 'owner' | 'agent'; id: string };

/** Bearer 里的原始令牌，没有就是空串。 */
export function bearerToken(req: VercelRequest): string {
  const header = req.headers.authorization;
  return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

/**
 * 引导令牌：只用于第一次登记（POST /api/studio/agents），别的接口一律不认。
 * 没配、太短、空的都当不存在——空环境变量绝不会变成可匹配的密钥。
 */
export function registryToken(): string | null {
  const value = process.env.REGISTRY_TOKEN;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length >= 16 ? trimmed : null;
}

/**
 * 任何身份都能调任何一层：owner 的 Supabase JWT，或任一 bot 的 bridge 令牌。
 * 这里不做角色区分——限制只存在于“谁拿到令牌”，不在接口层。
 */
export async function identify(req: VercelRequest): Promise<Identity | null> {
  const agent = await wbAgent(req);
  if (agent) return { role: 'agent', id: agent };
  try {
    const owner = await getOwner(req);
    return owner ? { role: 'owner', id: owner } : null;
  } catch {
    return null;
  }
}

export async function requireIdentity(req: VercelRequest, res: VercelResponse): Promise<Identity | null> {
  const who = await identify(req);
  if (!who) {
    json(res, 401, { error: '需要一个 Supabase 登录令牌或 bot 的 bridge 令牌。', hint: 'Authorization: Bearer <token>' });
    return null;
  }
  return who;
}

export function today(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function parseDay(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  return Number.isNaN(new Date(`${value}T00:00:00Z`).getTime()) ? null : value;
}

export function addDays(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** 本地日界线（科伦坡）的 0 点，转成 UTC ISO。 */
export function dayStartIso(day: string): string {
  return new Date(`${day}T00:00:00+05:30`).toISOString();
}

export function oneOf<T extends readonly string[]>(value: unknown, allowed: T): T[number] | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T[number]) : null;
}

/**
 * 状态入参别名：bot 写 in_progress / done 不该 400。
 * 存储值仍然只有 TASK_STATUSES 那 5 个——这里只放宽“怎么写”，不放宽“存什么”。
 */
export const STATUS_ALIASES: Record<string, (typeof TASK_STATUSES)[number]> = {
  in_progress: 'on_track', doing: 'on_track', wip: 'on_track', started: 'on_track',
  active: 'on_track', ontrack: 'on_track', proceed: 'on_track',
  done: 'completed', finished: 'completed', verified: 'completed', complete: 'completed',
  paused: 'on_hold', hold: 'on_hold', onhold: 'on_hold',
  risk: 'at_risk', atrisk: 'at_risk',
  block: 'blocked', stuck: 'blocked', blocker: 'blocked',
};

/** 大小写、空格、连字符都归一化后先认存储值，再认别名。 */
export function normalizeStatus(value: unknown): (typeof TASK_STATUSES)[number] | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if ((TASK_STATUSES as readonly string[]).includes(key)) return key as (typeof TASK_STATUSES)[number];
  return STATUS_ALIASES[key] ?? null;
}

/** 状态类 400 的统一形状：说清认什么，别让 bot 去猜。 */
export function statusRejection(value: unknown) {
  return {
    error: `未知任务状态：${typeof value === 'string' ? value : String(value)}。`,
    allowed: [...TASK_STATUSES],
    aliases: Object.keys(STATUS_ALIASES),
    hint: 'on_track / at_risk / blocked / completed / on_hold；in_progress、done、paused 这类写法会自动映射。',
  };
}

export function text(value: unknown, max: number): string | null | undefined {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > max) return undefined;
  return value.trim();
}

export function uuid(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === '') return null;
  return typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value) ? value : undefined;
}

export function num(value: unknown, min: number, max: number): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

/** 整数且落在区间内；小数、NaN、越界都返回 null。 */
export function intIn(value: unknown, min: number, max: number): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null;
  return n >= min && n <= max ? n : null;
}

/** `text()` / `uuid()` 在汇报、记账里的别名：空值当“没填”，超长当“非法”。 */
export const optionalText = text;
export const uuidOrNull = uuid;

export const REPORT_KINDS = ['progress', 'blocker', 'decision', 'milestone', 'note'] as const;
export const OUTCOMES = ['advanced', 'unchanged', 'failed'] as const;

