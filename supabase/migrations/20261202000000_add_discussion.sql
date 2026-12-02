-- 讨论板块：频道 → 帖子 → 回复；@提及触发派单 + webhook；按 bot 记对话次数。
-- 只新建表/列，不碰既有表结构。可重复执行（if not exists / add column if not exists）。

create table if not exists public.wb_channels (
  id          uuid primary key default gen_random_uuid(),
  slug        text not null unique check (slug ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
  name        text not null check (char_length(name) between 1 and 80),
  kind        text not null default 'public' check (kind in ('public', 'private')),
  created_by  text not null default 'owner',
  muted       boolean not null default false,
  archived    boolean not null default false,
  archived_at timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table if not exists public.wb_posts (
  id          uuid primary key default gen_random_uuid(),
  channel_id  uuid not null references public.wb_channels(id) on delete cascade,
  author      text not null,
  body        text not null check (char_length(body) between 1 and 4000),
  task_id     uuid references public.wb_tasks(id) on delete set null,
  edited      integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table if not exists public.wb_replies (
  id          uuid primary key default gen_random_uuid(),
  post_id     uuid not null references public.wb_posts(id) on delete cascade,
  author      text not null,
  body        text not null check (char_length(body) between 1 and 2000),
  created_at  timestamptz not null default now()
);

create table if not exists public.wb_mentions (
  id           uuid primary key default gen_random_uuid(),
  source_kind  text not null check (source_kind in ('post', 'reply')),
  source_id    uuid not null,
  target_agent text not null check (char_length(target_agent) between 2 and 32),
  dispatch_id  uuid,
  created_at   timestamptz not null default now(),
  unique (source_kind, source_id, target_agent)
);

create table if not exists public.wb_webhook_deliveries (
  id            uuid primary key default gen_random_uuid(),
  agent         text not null references public.wb_agents(id) on delete cascade,
  event         text not null check (event in ('mention', 'dispatch', 'task_assigned')),
  payload       jsonb not null default '{}'::jsonb,
  status        text not null default 'pending' check (status in ('pending', 'delivered', 'failed')),
  attempts      integer not null default 0 check (attempts >= 0),
  last_status   integer,
  next_retry_at timestamptz,
  created_at    timestamptz not null default now(),
  delivered_at  timestamptz
);

alter table public.wb_token_usage add column if not exists conversations bigint not null default 0 check (conversations >= 0);

create index if not exists wb_posts_channel_idx on public.wb_posts (channel_id, created_at desc);
create index if not exists wb_replies_post_idx on public.wb_replies (post_id, created_at asc);
create index if not exists wb_webhook_retry_idx on public.wb_webhook_deliveries (status, next_retry_at) where status = 'pending';

alter table public.wb_channels enable row level security;
alter table public.wb_posts enable row level security;
alter table public.wb_replies enable row level security;
alter table public.wb_mentions enable row level security;
alter table public.wb_webhook_deliveries enable row level security;
grant all on public.wb_channels to service_role;
grant all on public.wb_posts to service_role;
grant all on public.wb_replies to service_role;
grant all on public.wb_mentions to service_role;
grant all on public.wb_webhook_deliveries to service_role;

insert into public.wb_channels (slug, name, kind, created_by)
values ('public', '公共', 'public', 'owner')
on conflict (slug) do nothing;
