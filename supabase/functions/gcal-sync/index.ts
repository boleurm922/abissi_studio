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

// ---- 새 예약 문자 (솔라피) ---------------------------------------------------
// 손님이 홈페이지로 예약했을 때만: 손님에게 접수 감사 문자, 사장님에게 새 예약 알림 문자.
// (자세한 안내문은 사장님이 관리자 페이지 '문자 보내기'로 아이폰에서 직접 보내요)
// (관리자 페이지 '직접 추가'는 admin_memo 가 '[직접 추가]' 로 시작해서 제외돼요)
// 필요한 Secrets: SOLAPI_API_KEY, SOLAPI_API_SECRET, SOLAPI_SENDER(등록한 발신번호), OWNER_PHONE(알림 받을 번호)
// 없으면 문자 알림만 건너뛰어요.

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
  return `[새 예약] ${date} ${hourLabel(r.checkin)}~${hourLabel(r.checkout)} · ${r.company ?? ''} · ${r.people ?? ''}명`;
}

async function hmacHex(secret: string, text: string) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// 손님에게 예약 접수 즉시 자동으로 보내는 문자 (단문)
const CUSTOMER_THANKS = '[아비시 스튜디오]\n예약해주셔서 감사합니다\n곧 안내문을 전송해드릴게요!';

// 손님 새 예약: 손님에게 접수 문자, (OWNER_PHONE 이 있으면) 사장님께 알림 문자
async function notifyNewBooking(r: Reservation & { company?: string; people?: number; phone?: string }) {
  // 하나가 실패해도 다른 문자는 보내요
  if (r.phone) await sendSms(r.phone, CUSTOMER_THANKS).catch(error => console.error(error));
  const owner = Deno.env.get('OWNER_PHONE');
  if (owner) await sendSms(owner, newBookingText(r)).catch(error => console.error(error));
}

// 솔라피는 고정 IP 에서만 문자를 받아줘서, Fixie(고정 IP 중계)를 거쳐서 보내요.
// Secret FIXIE_URL = Fixie 의 Proxy URL (http://fixie:비밀번호@...usefixie.com:80)
let proxyClientCache: Deno.HttpClient | null = null;
function proxyClient(): Deno.HttpClient | undefined {
  const raw = Deno.env.get('FIXIE_URL');
  if (!raw) return undefined;
  if (typeof Deno.createHttpClient !== 'function') throw new Error('Deno.createHttpClient is not available here');
  if (!proxyClientCache) {
    const u = new URL(raw);
    proxyClientCache = Deno.createHttpClient({
      proxy: {
        url: `${u.protocol}//${u.host}`,
        basicAuth: { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) },
      },
    });
  }
  return proxyClientCache;
}

async function sendSms(toNumber: string, text: string) {
  const apiKey = Deno.env.get('SOLAPI_API_KEY');
  const apiSecret = Deno.env.get('SOLAPI_API_SECRET');
  const from = Deno.env.get('SOLAPI_SENDER')?.replace(/\D/g, '');
  const to = toNumber.replace(/\D/g, '');
  if (!apiKey || !apiSecret || !from || !to) return false;

  const date = new Date().toISOString();
  const salt = crypto.randomUUID().replace(/-/g, '');
  const signature = await hmacHex(apiSecret, date + salt);
  const res = await fetch('https://api.solapi.com/messages/v4/send', {
    method: 'POST',
    headers: {
      Authorization: `HMAC-SHA256 apiKey=${apiKey}, date=${date}, salt=${salt}, signature=${signature}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message: { to, from, text } }),
    client: proxyClient(),
  } as RequestInit & { client?: Deno.HttpClient });
  if (!res.ok) throw new Error(`solapi: ${res.status} ${await res.text()}`);
  await res.body?.cancel();
  return true;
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
    if (payload.whoami) {
      // 솔라피 허용 대상 등록용: 이 함수가 어느 서버(IP·지역)에서 실행되는지 알려줘요 {"whoami": true}
      const ip = await fetch('https://api.ipify.org').then(res => res.text()).catch(() => 'unknown');
      let proxyIp = 'FIXIE_URL not set';
      try {
        const client = proxyClient();
        if (client) proxyIp = await fetch('https://api.ipify.org', { client } as RequestInit & { client?: Deno.HttpClient }).then(res => res.text());
      } catch (error) {
        proxyIp = `error: ${error instanceof Error ? error.message : error}`;
      }
      return Response.json({ ip, proxyIp, region: Deno.env.get('SB_REGION') ?? Deno.env.get('DENO_REGION') ?? 'unknown' });
    }
    if (payload.test_sms) {
      // 문자 시험: {"test_sms": "01012345678"} → 그 번호로 손님용 접수 문자를 보내봐요
      const sent = await sendSms(String(payload.test_sms), CUSTOMER_THANKS);
      return Response.json(sent ? { ok: true, sms: 'sent' } : { ok: false, error: 'SOLAPI_API_KEY / SOLAPI_API_SECRET / SOLAPI_SENDER secrets missing' });
    }
    const token = await googleToken();

    if (payload.backfill) {
      const count = await backfill(token, calendar);
      return Response.json({ ok: true, backfilled: count });
    }

    // Database Webhook: { type: 'INSERT' | 'UPDATE' | 'DELETE', record, old_record }
    if (payload.type === 'DELETE' && payload.old_record) {
      await deleteEvent(token, calendar, payload.old_record.id);
    } else if (payload.record) {
      const fromCustomer = payload.type === 'INSERT' && !String(payload.record.admin_memo ?? '').trim();
      if (fromCustomer) {
        // 문자 알림이 실패해도 캘린더 동기화는 계속해요
        await notifyNewBooking(payload.record).catch(error => console.error(error));
      }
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
