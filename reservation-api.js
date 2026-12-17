// 아비시 스튜디오 예약 저장소(Supabase) 연결 설정
// Supabase 대시보드 > Project Settings > API 에서 두 값을 복사해 아래에 붙여넣으세요.
// (publishable / anon 키는 홈페이지에 공개돼도 괜찮은 키예요. service_role / secret 키는 절대 넣지 마세요.)
window.ABISSI_CONFIG = {
  supabaseUrl: 'https://wdcunxzxqdvrozzwaxkx.supabase.co',
  supabaseKey: 'sb_publishable_QNO3IEUn5xZg9Mjx-W-mOg__f8Boz1P'
};

(function () {
  const config = window.ABISSI_CONFIG;

  function isReady() {
    return /^https:\/\/.+/.test(config.supabaseUrl) && !config.supabaseKey.startsWith('YOUR_');
  }

  async function rpc(name, body) {
    if (!isReady()) throw new Error('NOT_CONFIGURED');
    const headers = { 'Content-Type': 'application/json', apikey: config.supabaseKey };
    if (config.supabaseKey.startsWith('eyJ')) headers.Authorization = `Bearer ${config.supabaseKey}`;
    const response = await fetch(`${config.supabaseUrl.replace(/\/$/, '')}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error((data && data.message) || `HTTP_${response.status}`);
    return data;
  }

  const errorMessages = {
    SLOT_TAKEN: '방금 다른 예약이 들어와서 이 시간은 예약할 수 없어요. 다른 시간을 골라주세요.',
    TOO_MANY: '짧은 시간에 신청이 여러 번 들어왔어요. 잠시 후 다시 시도해주세요.',
    INVALID_DATE: '예약할 수 없는 날짜예요. 날짜를 다시 골라주세요.',
    INVALID_TIME: '예약할 수 없는 시간이에요. 시간을 다시 골라주세요.',
    NOT_CONFIGURED: '지금은 온라인 예약을 받을 수 없어요. 전화나 메시지로 문의해주세요.'
  };

  window.AbissiApi = {
    isReady,
    getBookedSlots(fromDate, toDate) {
      return rpc('get_booked_slots', { from_date: fromDate, to_date: toDate });
    },
    createReservation(reservation) {
      return rpc('create_reservation', { p: reservation });
    },
    messageFor(error) {
      const code = error && error.message;
      return errorMessages[code] || '예약 신청 중 문제가 생겼어요. 잠시 후 다시 시도해주세요.';
    }
  };
})();
