-- 아비시 스튜디오 예약 저장소 설정
-- Supabase 대시보드 > SQL Editor 에 이 파일 내용을 통째로 붙여넣고 Run 을 누르세요.
-- 여러 번 실행해도 괜찮아요.

-- 1. 예약 테이블 ------------------------------------------------------------
create table if not exists public.reservations (
  id                    bigint generated always as identity primary key,
  created_at            timestamptz not null default now(),
  status                text not null default 'new'
                          check (status in ('new', 'pending', 'confirmed', 'done', 'cancelled')),
  -- new: 새 신청 / pending: 입금 대기 / confirmed: 확정 / done: 완료 / cancelled: 취소

  shoot_date            date not null,
  checkin               int  not null,   -- 0시부터 지난 분 (예: 660 = 오전 11시)
  checkout              int  not null,
  people                int  not null,
  vehicles              int  not null default 0,

  company               text not null,   -- 업체명(담당자)
  phone                 text not null,
  purposes              text[] not null default '{}',
  purpose_etc           text,

  receipt_type          text not null check (receipt_type in ('invoice', 'cash', 'none')),
  business_number       text,
  invoice_email         text,
  invoice_later         boolean not null default false,
  cash_receipt_number   text,
  cash_receipt_purpose  text,

  refund_bank           text,
  refund_holder         text,
  refund_account        text,
  revisit               text,
  inquiry               text,

  base_amount           int not null,    -- 시간 요금
  extra_amount          int not null,    -- 추가 인원 요금
  discount              int not null default 0,
  vat                   int not null,
  total                 int not null,

  admin_memo            text
);

create index if not exists reservations_date_idx on public.reservations (shoot_date);

-- 2. 관리자 목록 ------------------------------------------------------------
create table if not exists public.admins (
  user_id uuid primary key references auth.users (id) on delete cascade
);

create or replace function public.is_admin()
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (select 1 from public.admins where user_id = auth.uid());
$$;

-- 3. 접근 권한: 손님은 아래 함수 두 개로만 접근, 관리자만 예약 내용을 볼 수 있음 ----
alter table public.reservations enable row level security;
alter table public.admins enable row level security;
revoke all on public.reservations from anon;
revoke all on public.admins from anon;
-- 로그인한 사용자에게 표 사용 권한을 줌 (실제로 볼 수 있는지는 아래 규칙이 관리자만 허용)
grant select, insert, update, delete on public.reservations to authenticated;
grant usage on all sequences in schema public to authenticated;
grant select on public.admins to authenticated;

drop policy if exists "admins read reservations" on public.reservations;
drop policy if exists "admins write reservations" on public.reservations;
drop policy if exists "admins see themselves" on public.admins;

create policy "admins read reservations" on public.reservations
  for select to authenticated using (public.is_admin());
create policy "admins write reservations" on public.reservations
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy "admins see themselves" on public.admins
  for select to authenticated using (user_id = auth.uid());

-- 4. 손님용: 이미 찬 시간만 알려줌 (이름·연락처는 절대 안 나감) -----------------
create or replace function public.get_booked_slots(from_date date, to_date date)
returns table (shoot_date date, checkin int, checkout int)
language sql stable security definer set search_path = public
as $$
  select r.shoot_date, r.checkin, r.checkout
  from public.reservations r
  where r.status in ('new', 'pending', 'confirmed')
    and r.shoot_date between from_date and least(to_date, from_date + 92);
$$;

-- 5. 손님용: 예약 신청 (금액은 서버에서 다시 계산) ------------------------------
create or replace function public.create_reservation(p jsonb)
returns bigint
language plpgsql volatile security definer set search_path = public
as $$
declare
  v_today    date := (now() at time zone 'Asia/Seoul')::date;
  v_date     date := (p ->> 'date')::date;
  v_in       int  := (p ->> 'checkin')::int;
  v_out      int  := (p ->> 'checkout')::int;
  v_people   int  := (p ->> 'people')::int;
  v_vehicles int  := coalesce((p ->> 'vehicles')::int, 0);
  v_company  text := btrim(coalesce(p ->> 'company', ''));
  v_phone    text := btrim(coalesce(p ->> 'phone', ''));
  v_receipt  text := p ->> 'receipt';
  v_purposes text[];
  v_hours    int;
  v_base     int;
  v_extra    int;
  v_vat      int;
  v_id       bigint;
begin
  if v_date is null or v_date < v_today or v_date > (v_today + interval '2 months')::date then
    raise exception 'INVALID_DATE';
  end if;
  if v_in is null or v_out is null or v_in < 480 or v_in > 1260 or v_out > 1440
     or v_in % 60 <> 0 or v_out % 60 <> 0 or v_out - v_in < 180 then
    raise exception 'INVALID_TIME';
  end if;
  if v_people is null or v_people < 1 or v_people > 30 then raise exception 'INVALID_PEOPLE'; end if;
  if v_vehicles < 0 or v_vehicles > 3 then raise exception 'INVALID_VEHICLES'; end if;
  if char_length(v_company) = 0 or char_length(v_company) > 80
     or char_length(v_phone) < 9 or char_length(v_phone) > 13 then
    raise exception 'INVALID_CONTACT';
  end if;
  if v_receipt is null or v_receipt not in ('invoice', 'cash', 'none') then raise exception 'INVALID_RECEIPT'; end if;

  select coalesce(array_agg(left(x, 40)), '{}') into v_purposes
  from (select jsonb_array_elements_text(coalesce(p -> 'purposes', '[]'::jsonb)) as x limit 12) s;
  if cardinality(v_purposes) = 0 then raise exception 'INVALID_PURPOSE'; end if;

  -- 같은 번호로 10분 안에 3번 넘게 신청하면 막음 (장난 신청 방지)
  if (select count(*) from public.reservations
      where phone = v_phone and created_at > now() - interval '10 minutes') >= 3 then
    raise exception 'TOO_MANY';
  end if;

  -- 같은 날짜 신청이 동시에 들어와도 한 건씩 처리
  perform pg_advisory_xact_lock(hashtext('abissi:' || v_date::text));

  -- 예약 사이 30분 간격 규칙 포함해서 겹치는지 확인
  if exists (
    select 1 from public.reservations r
    where r.shoot_date = v_date
      and r.status in ('new', 'pending', 'confirmed')
      and v_in < r.checkout + 30
      and v_out > r.checkin - 30
  ) then
    raise exception 'SLOT_TAKEN';
  end if;

  v_hours := (v_out - v_in) / 60;
  v_base  := 70000 * v_hours;
  v_extra := greatest(0, v_people - 4) * 5000 * v_hours;
  v_vat   := case when v_receipt in ('invoice', 'cash') then round((v_base + v_extra) * 0.1) else 0 end;

  insert into public.reservations (
    shoot_date, checkin, checkout, people, vehicles, company, phone,
    purposes, purpose_etc, receipt_type, business_number, invoice_email, invoice_later,
    cash_receipt_number, cash_receipt_purpose, refund_bank, refund_holder, refund_account,
    revisit, inquiry, base_amount, extra_amount, vat, total
  ) values (
    v_date, v_in, v_out, v_people, v_vehicles, v_company, v_phone,
    v_purposes, left(nullif(btrim(p ->> 'purposeEtc'), ''), 80), v_receipt,
    left(nullif(btrim(p ->> 'businessNumber'), ''), 20),
    left(nullif(btrim(p ->> 'invoiceEmail'), ''), 120),
    coalesce((p ->> 'invoiceLater')::boolean, false),
    left(nullif(btrim(p ->> 'cashReceiptNumber'), ''), 30),
    left(nullif(btrim(p ->> 'cashReceiptPurpose'), ''), 10),
    left(nullif(btrim(p ->> 'refundBank'), ''), 40),
    left(nullif(btrim(p ->> 'refundHolder'), ''), 60),
    left(nullif(btrim(p ->> 'refundAccount'), ''), 40),
    left(nullif(btrim(p ->> 'revisit'), ''), 10),
    left(nullif(btrim(p ->> 'inquiry'), ''), 500),
    v_base, v_extra, v_vat, v_base + v_extra + v_vat
  )
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.get_booked_slots(date, date) from public;
revoke all on function public.create_reservation(jsonb) from public;
revoke all on function public.is_admin() from public;
grant execute on function public.get_booked_slots(date, date) to anon, authenticated;
grant execute on function public.create_reservation(jsonb) to anon, authenticated;
grant execute on function public.is_admin() to authenticated;

-- 6. 관리자 등록 (관리자 계정을 만든 뒤, 메일 주소를 바꿔서 이 줄만 따로 실행) -------
-- insert into public.admins (user_id)
--   select id from auth.users where email = '관리자메일@example.com'
--   on conflict do nothing;
