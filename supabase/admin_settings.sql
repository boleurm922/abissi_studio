-- 관리자만 보는 설정값 (예: 현관문 비밀번호). 공개 코드에 적지 않으려고 따로 둬요.
-- Supabase 대시보드 > SQL Editor 에 붙여넣고 Run. 여러 번 실행해도 괜찮아요.
create table if not exists public.admin_settings (
  key    text primary key,
  value  text
);
alter table public.admin_settings enable row level security;
drop policy if exists "admins manage settings" on public.admin_settings;
create policy "admins manage settings" on public.admin_settings
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
revoke all on public.admin_settings from anon;
grant select, insert, update, delete on public.admin_settings to authenticated;
