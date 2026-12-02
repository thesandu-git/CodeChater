-- 每个 bot 自己的 webhook 签名密钥：Studio 发 webhook 时用目标 bot 的密钥做 HMAC（明文存，可轮换）。
alter table public.wb_agents add column if not exists webhook_secret text;