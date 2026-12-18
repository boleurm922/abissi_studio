-- 관리자 데이터 화면: 나가는 비용 기록
-- Supabase 대시보드 > SQL Editor 에 붙여넣고 Run. 여러 번 실행해도 괜찮아요.

-- 달마다 적는 비용
--   kind: 전기 / 수도 / 가스 / 광고비  → 한 달에 한 줄
--         알바                          → 날짜마다 한 줄 (item 에 적은 그대로, 예: 2+3)
--         지출                          → 기타 지출 한 건마다 한 줄
create table if not exists public.expenses (
  id          bigserial primary key,
  month       text not null check (month ~ '^\d{4}-\d{2}$'),
  kind        text not null,
  day         date,
  item        text,
  amount      integer not null default 0,
  created_at  timestamptz not null default now()
);
create index if not exists expenses_month_idx on public.expenses (month);

-- 매달 같은 비용 (월세 등). from_month 부터 그 금액이 적용돼요.
create table if not exists public.fixed_costs (
  name        text not null,
  from_month  text not null check (from_month ~ '^\d{4}-\d{2}$'),
  amount      integer not null default 0,
  primary key (name, from_month)
);

alter table public.expenses enable row level security;
alter table public.fixed_costs enable row level security;

drop policy if exists "admins manage expenses" on public.expenses;
create policy "admins manage expenses" on public.expenses
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "admins manage fixed costs" on public.fixed_costs;
create policy "admins manage fixed costs" on public.fixed_costs
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

revoke all on public.expenses from anon;
revoke all on public.fixed_costs from anon;
grant select, insert, update, delete on public.expenses to authenticated;
grant select, insert, update, delete on public.fixed_costs to authenticated;
grant usage, select on sequence public.expenses_id_seq to authenticated;

-- 메모 (예: 11월분 전기세 12/5 카드 결제)
alter table public.expenses add column if not exists memo text;
