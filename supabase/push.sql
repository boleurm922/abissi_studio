-- 새 예약 앱 알림을 받을 기기 목록
-- Supabase 대시보드 > SQL Editor 에 붙여넣고 Run. 여러 번 실행해도 괜찮아요.

create table if not exists public.push_subscriptions (
  endpoint      text primary key,
  subscription  jsonb not null,
  device        text,
  created_at    timestamptz not null default now()
);

alter table public.push_subscriptions enable row level security;

drop policy if exists "admins manage push subscriptions" on public.push_subscriptions;
create policy "admins manage push subscriptions" on public.push_subscriptions
  for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());

revoke all on public.push_subscriptions from anon;
grant select, insert, update, delete on public.push_subscriptions to authenticated;
-- 서버(gcal-sync 함수)가 알림 보낼 기기 목록을 읽고, 알림을 끈 기기를 지울 수 있게
grant select, delete on public.push_subscriptions to service_role;
