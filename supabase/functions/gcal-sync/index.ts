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

// ---- 새 예약 앱 알림 (웹 푸시) ----------------------------------------------
// 손님이 홈페이지로 예약했을 때만 관리자 페이지 앱(홈 화면에 추가한 것)으로 알림을 보내요.
// (관리자 페이지 '직접 추가'는 admin_memo 가 '[직접 추가]' 로 시작해서 제외돼요)
// 필요한 Secrets: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (없으면 알림만 건너뛰어요)
// 알림 받을 기기는 관리자 페이지의 '알림 켜기'가 push_subscriptions 표에 저장해요.

const WEEK = ['일', '월', '화', '수', '목', '금', '토'];

function hourLabel(minutes: number) {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  const label = `${h < 12 ? '오전' : '오후'} ${h % 12 === 0 ? 12 : h % 12}시`;
  return m ? `${label} ${m}분` : label;
}

function newBookingText(r: Reservation & { company?: string; people?: number }) {
  const d = new Date(`${r.shoot_date}T00:00:00Z`);
  const date = `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${WEEK[d.getUTCDay()]})`;
  return `${date} ${hourLabel(r.checkin)}~${hourLabel(r.checkout)} · ${r.company ?? ''} · ${r.people ?? ''}명`;
}

const restHeaders = () => {
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  return { apikey: key, Authorization: `Bearer ${key}` };
};

async function pushAll(message: { title: string; body: string; url: string }) {
  const pub = Deno.env.get('VAPID_PUBLIC_KEY');
  const priv = Deno.env.get('VAPID_PRIVATE_KEY');
  if (!pub || !priv) throw new Error('VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY secrets missing');

  // 알림 라이브러리는 필요할 때만 불러와요 (문제가 생겨도 캘린더 동기화에는 영향 없게)
  const { default: webpush } = await import('npm:web-push@3.6.7');
  webpush.setVapidDetails('https://abissistudio.co.kr', pub, priv);

  const base = `${Deno.env.get('SUPABASE_URL')}/rest/v1/push_subscriptions`;
  const res = await fetch(`${base}?select=endpoint,subscription`, { headers: restHeaders() });
  if (!res.ok) throw new Error(`push_subscriptions: ${res.status} ${await res.text()}`);
  const subs: { endpoint: string; subscription: unknown }[] = await res.json();

  let sent = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification(s.subscription, JSON.stringify(message), { TTL: 86400, urgency: 'high' });
      sent++;
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        // 알림을 끈 기기는 목록에서 지워요
        await fetch(`${base}?endpoint=eq.${encodeURIComponent(s.endpoint)}`, { method: 'DELETE', headers: restHeaders() });
      } else {
        console.error('push failed', status, error);
      }
    }
  }
  return { devices: subs.length, sent };
}

async function notifyNewBooking(r: Reservation & { company?: string; people?: number }) {
  return await pushAll({
    title: '새 예약이 들어왔어요',
    body: newBookingText(r),
    url: `admin.html#/r/${r.id}`,
  });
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

// 관리자 페이지(브라우저)에서 '시험 알림'을 부를 수 있게 허용
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS });

// 누가 불렀는지 확인해요 (서명 검증은 Supabase 가 "Verify JWT" 로 이미 해줬어요)
function callerRole(req: Request): { role: string; sub?: string; token: string } {
  const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(part + '='.repeat((4 - part.length % 4) % 4)));
    return { role: String(claims.role ?? ''), sub: claims.sub, token };
  } catch {
    return { role: '', token };
  }
}

// 로그인한 사람이 관리자인지 (관리자 페이지의 '시험 알림' 버튼용)
async function isAdminToken(token: string) {
  const res = await fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1/rpc/is_admin`, {
    method: 'POST',
    headers: {
      apikey: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  return res.ok && (await res.json()) === true;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    // 서버 전용 키(웹훅·대시보드 시험)만 전부 허용. 관리자 로그인은 시험 알림만. 나머지는 거절.
    const caller = callerRole(req);
    const isServer = caller.role === 'service_role';
    if (!isServer) {
      const peek = await req.clone().json().catch(() => ({}));
      const adminTest = caller.role === 'authenticated' && peek.test_push && await isAdminToken(caller.token);
      if (!adminTest) return reply({ ok: false, error: 'forbidden' }, 403);
    }

    const calendar = Deno.env.get('GOOGLE_CALENDAR_ID');
    if (!calendar) throw new Error('GOOGLE_CALENDAR_ID secret is missing');
    const payload = await req.json().catch(() => ({}));
    if (payload.test_push) {
      // 알림 시험: {"test_push": true} → 알림 켜 둔 기기로 시험 알림을 보내요
      const result = await pushAll({ title: '알림 시험', body: '새 예약 알림이 이렇게 와요 🎉', url: 'admin.html' });
      return reply({ ok: true, ...result });
    }
    const token = await googleToken();

    if (payload.backfill) {
      const count = await backfill(token, calendar);
      return reply({ ok: true, backfilled: count });
    }

    // Database Webhook: { type: 'INSERT' | 'UPDATE' | 'DELETE', record, old_record }
    if (payload.type === 'DELETE' && payload.old_record) {
      await deleteEvent(token, calendar, payload.old_record.id);
    } else if (payload.record) {
      const fromCustomer = payload.type === 'INSERT' && !String(payload.record.admin_memo ?? '').trim();
      if (fromCustomer) {
        // 알림이 실패해도 캘린더 동기화는 계속해요
        await notifyNewBooking(payload.record).catch(error => console.error(error));
      }
      await sync(token, calendar, payload.record);
    } else {
      return reply({ ok: false, error: 'no record' }, 400);
    }
    return reply({ ok: true });
  } catch (error) {
    console.error(error);
    return reply({ ok: false, error: String(error instanceof Error ? error.message : error) }, 500);
  }
});
