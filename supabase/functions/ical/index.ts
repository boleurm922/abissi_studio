// 아비시 스튜디오 예약 일정 iCal 피드
// 아워플레이스 같은 외부 사이트가 이 주소를 구독하면 예약된 시간이 자동으로 막혀요.
// 손님 개인정보(이름·연락처)는 넣지 않고 "예약" 시간만 내보내요.
// Supabase 대시보드 > Edge Functions 에서 이름 'ical' 로 배포하고, "Verify JWT" 는 꺼 주세요.

const SUPABASE_URL = 'https://wdcunxzxqdvrozzwaxkx.supabase.co';
const PUBLISHABLE_KEY = 'sb_publishable_QNO3IEUn5xZg9Mjx-W-mOg__f8Boz1P';

type Slot = { shoot_date: string; checkin: number; checkout: number };

function addDays(date: Date, days: number) {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

const day = (d: Date) => d.toISOString().slice(0, 10);

// 서울 시간(UTC+9) 날짜 + 분 → iCal UTC 시각 (20261218T220000Z)
function icalTime(date: string, minutes: number) {
  const utc = new Date(`${date}T00:00:00Z`);
  utc.setUTCMinutes(minutes - 9 * 60);
  return utc.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

async function bookedSlots(from: string, to: string): Promise<Slot[]> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/get_booked_slots`, {
    method: 'POST',
    headers: { apikey: PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from_date: from, to_date: to }),
  });
  if (!res.ok) throw new Error(`get_booked_slots ${res.status}`);
  return await res.json();
}

Deno.serve(async () => {
  try {
    // 30일 전부터 약 1년 뒤까지 (한 번에 최대 92일씩 나눠서 가져와요)
    const start = addDays(new Date(), -30);
    const slots: Slot[] = [];
    for (let i = 0; i < 5; i++) {
      const from = addDays(start, i * 90);
      const to = addDays(from, 89);
      slots.push(...await bookedSlots(day(from), day(to)));
    }

    const stamp = icalTime(day(new Date()), 0);
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Abissi Studio//Reservations//KO',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'X-WR-CALNAME:아비시 스튜디오 예약',
      'X-WR-TIMEZONE:Asia/Seoul',
    ];
    for (const s of slots) {
      lines.push(
        'BEGIN:VEVENT',
        `UID:abissi-${s.shoot_date}-${s.checkin}-${s.checkout}@abissistudio.co.kr`,
        `DTSTAMP:${stamp}`,
        `DTSTART:${icalTime(s.shoot_date, s.checkin)}`,
        `DTEND:${icalTime(s.shoot_date, s.checkout)}`,
        'SUMMARY:예약',
        'TRANSP:OPAQUE',
        'END:VEVENT',
      );
    }
    lines.push('END:VCALENDAR');

    return new Response(lines.join('\r\n') + '\r\n', {
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'inline; filename="abissi.ics"',
        'Cache-Control': 'public, max-age=300',
      },
    });
  } catch (error) {
    return new Response(`error: ${error instanceof Error ? error.message : error}`, { status: 500 });
  }
});
