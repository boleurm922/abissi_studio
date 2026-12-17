// 아비시 스튜디오 예약 → 구글 캘린더 실시간 동기화
//
// 예약이 생기거나(INSERT) 바뀌거나(UPDATE) 지워지면(DELETE) Supabase Database Webhook 이 이 함수를 불러요.
// 그 즉시 구글 캘린더(예약 전용 캘린더)에 일정을 넣고, 고치고, 지워요.
// 일정 제목은 "예약"만 쓰고 손님 이름·연락처는 넣지 않아요.
//
// 필요한 Supabase Secrets (Edge Functions > Secrets):
//   GOOGLE_SERVICE_ACCOUNT : 구글 서비스 계정 JSON 키 파일 내용 전체
//   GOOGLE_CALENDAR_ID     : 예약 전용 캘린더의 캘린더 ID (...@group.calendar.google.com)
// SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY 는 Supabase 가 자동으로 넣어줘요.
//
// 이미 있는 예약을 한 번에 옮기려면 body 에 {"backfill": true} 를 넣어 이 함수를 호출하세요.
// "Verify JWT" 는 켜 둔 채로 두세요 (웹훅만 부를 수 있게).

type Reservation = {
  id: number;
  shoot_date: string;
  checkin: number;
  checkout: number;
  status: string;
};

const ACTIVE = new Set(['new', 'pending', 'confirmed', 'done']);
const CAL_API = 'https://www.googleapis.com/calendar/v3/calendars';

// ---- 구글 로그인 (서비스 계정 → access token) -------------------------------
const b64url = (data: ArrayBuffer | string) => {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

async function googleToken(): Promise<string> {
  const sa = JSON.parse(Deno.env.get('GOOGLE_SERVICE_ACCOUNT') ?? '{}');
  if (!sa.client_email || !sa.private_key) throw new Error('GOOGLE_SERVICE_ACCOUNT secret is missing or invalid');

  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    'pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
  );

  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/calendar',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }))}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${b64url(signature)}`,
    }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`google token: ${JSON.stringify(json)}`);
  return json.access_token;
}

// ---- 캘린더 일정 ------------------------------------------------------------
// 구글 일정 ID 는 a-v, 0-9 만 쓸 수 있어요
const eventId = (id: number) => `abissi${id}`;

// 날짜 + 분 → '2026-12-18T07:00:00' (서울 시간, 24시 넘으면 다음 날로)
function localTime(date: string, minutes: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCMinutes(minutes);
  return d.toISOString().slice(0, 19);
}

async function upsertEvent(token: string, calendar: string, r: Reservation) {
  const body = JSON.stringify({
    id: eventId(r.id),
    status: 'confirmed',
    summary: '예약',
    description: `https://abissistudio.co.kr/admin.html#/r/${r.id}`,
    start: { dateTime: localTime(r.shoot_date, r.checkin), timeZone: 'Asia/Seoul' },
    end: { dateTime: localTime(r.shoot_date, r.checkout), timeZone: 'Asia/Seoul' },
    transparency: 'opaque',
  });
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const base = `${CAL_API}/${encodeURIComponent(calendar)}/events`;

  // 새로 넣어보고, 이미 있으면(409) 고쳐요 (지웠던 일정도 status confirmed 로 되살아나요)
  let res = await fetch(base, { method: 'POST', headers, body });
  if (res.status === 409) {
    res = await fetch(`${base}/${eventId(r.id)}`, { method: 'PUT', headers, body });
  }
  if (!res.ok) throw new Error(`upsert ${r.id}: ${res.status} ${await res.text()}`);
  await res.body?.cancel();
}

async function deleteEvent(token: string, calendar: string, id: number) {
  const res = await fetch(`${CAL_API}/${encodeURIComponent(calendar)}/events/${eventId(id)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok && res.status !== 404 && res.status !== 410) {
    throw new Error(`delete ${id}: ${res.status} ${await res.text()}`);
  }
  await res.body?.cancel();
}

async function sync(token: string, calendar: string, r: Reservation) {
  if (ACTIVE.has(r.status)) await upsertEvent(token, calendar, r);
  else await deleteEvent(token, calendar, r.id);
}

// ---- 이미 있는 예약 한 번에 옮기기 -------------------------------------------
async function backfill(token: string, calendar: string) {
  const from = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const url = `${Deno.env.get('SUPABASE_URL')}/rest/v1/reservations`
    + `?select=id,shoot_date,checkin,checkout,status&shoot_date=gte.${from}&order=shoot_date`;
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const res = await fetch(url, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`reservations: ${res.status} ${await res.text()}`);
  const rows: Reservation[] = await res.json();
  for (const r of rows) await sync(token, calendar, r);
  return rows.length;
}

Deno.serve(async (req) => {
  try {
    const calendar = Deno.env.get('GOOGLE_CALENDAR_ID');
    if (!calendar) throw new Error('GOOGLE_CALENDAR_ID secret is missing');
    const payload = await req.json().catch(() => ({}));
    const token = await googleToken();

    if (payload.backfill) {
      const count = await backfill(token, calendar);
      return Response.json({ ok: true, backfilled: count });
    }

    // Database Webhook: { type: 'INSERT' | 'UPDATE' | 'DELETE', record, old_record }
    if (payload.type === 'DELETE' && payload.old_record) {
      await deleteEvent(token, calendar, payload.old_record.id);
    } else if (payload.record) {
      await sync(token, calendar, payload.record);
    } else {
      return Response.json({ ok: false, error: 'no record' }, { status: 400 });
    }
    return Response.json({ ok: true });
  } catch (error) {
    console.error(error);
    return Response.json({ ok: false, error: String(error instanceof Error ? error.message : error) }, { status: 500 });
  }
});
