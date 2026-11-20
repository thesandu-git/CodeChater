-- Studio 去摩擦一期数据侧：R2 / R3 / R4 / R10 / R11 / R12。
-- 严格增量：只加列、加表、放宽我们自己的 check、加索引；不删数据、不改既有语义。可重复执行。

-- ── R2：汇报 summary 上限 500 → 4000 ────────────────────────────────────────
-- 500 字上限把有效信息逼成两段发，coder001 被拒过两次。
alter table public.wb_reports drop constraint if exists wb_reports_summary_check;
alter table public.wb_reports
  add constraint wb_reports_summary_check check (char_length(summary) between 1 and 4000);

-- ── R3：汇报可编辑，旧值留档 ───────────────────────────────────────────────
-- 写错只能再发一条更正，账上就留两条互相矛盾的记录。
alter table public.wb_reports add column if not exists edited integer not null default 0;

create table if not exists public.wb_reports_revisions (
  id         uuid primary key default gen_random_uuid(),
  report_id  uuid not null references public.wb_reports(id) on delete cascade,
  summary    text not null,
  detail     text not null default '',
  edited_by  text not null,
  edited_at  timestamptz not null default now()
);

create index if not exists wb_reports_revisions_report_idx
  on public.wb_reports_revisions (report_id, edited_at desc);

alter table public.wb_reports_revisions enable row level security;
grant all on public.wb_reports_revisions to service_role;

-- ── R4：POST /done 的幂等键 ────────────────────────────────────────────────
alter table public.wb_reports add column if not exists idempotency_key text;
create unique index if not exists wb_reports_idem_uniq
  on public.wb_reports (idempotency_key) where idempotency_key is not null;

-- ── R10：验收一等公民（completed 是执行方声明，verified 只能验收人落）──────
alter table public.wb_tasks add column if not exists acceptance text;
alter table public.wb_tasks add column if not exists verifier_agent text
  references public.wb_agents(id) on delete set null;
alter table public.wb_tasks add column if not exists verified_at timestamptz;
alter table public.wb_tasks add column if not exists verified_by text;

-- ── R11：「我在等谁」结构化 ────────────────────────────────────────────────
alter table public.wb_tasks add column if not exists blocked_on_agent text;
alter table public.wb_tasks add column if not exists blocked_on_task uuid
  references public.wb_tasks(id) on delete set null;

-- ── R12：token 按任务归集 ──────────────────────────────────────────────────
-- 同一 bot 同一天多任务时按 task_id 拆行；不传 task_id 的仍落原来那行（兼容）。
alter table public.wb_token_usage add column if not exists task_id uuid
  references public.wb_tasks(id) on delete set null;
alter table public.wb_token_usage
  add column if not exists task_key uuid
  generated always as (coalesce(task_id, '00000000-0000-0000-0000-000000000000'::uuid)) stored;

drop index if exists public.wb_token_usage_key;
create unique index if not exists wb_token_usage_key
  on public.wb_token_usage (agent, day, project_key, task_key);
