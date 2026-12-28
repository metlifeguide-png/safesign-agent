// SafeSign Agent — 결정론적 법령 도구 5종 경계값 테스트
// 기대값은 모두 손으로 계산한 정답(원 단위)이며, 계산 오차 0원을 단언한다.

import { describe, expect, it } from 'vitest';
import {
  calcCalendarDeadlineTool,
  calcGymRefundTool,
  calcRentCapTool,
  calcWageFloorTool,
  detectMissingClausesTool,
} from '../src/agent/tools';
import { buildIcs } from '../src/agent/icsExport';

// ───────────────────────── 1. calcRentCapTool ─────────────────────────

describe('calcRentCapTool · 5% 증액 상한·전월세 전환율', () => {
  it('신규 계약은 강제 적용 대상이 아니므로 계산을 건너뛴다 (applicable: false)', () => {
    const r = calcRentCapTool({
      stage: 'new',
      oldDeposit: 100_000_000,
      newDeposit: 120_000_000,
      oldMonthlyRent: 500_000,
      newMonthlyRent: 700_000,
      baseRate: 3.25,
    });
    expect(r.applicable).toBe(false);
    expect(r.skipReason).toContain('신규');
    expect(r.depositExcess).toBe(0);
    expect(r.overpayMonthly).toBe(0);
    expect(r.cumulativeLoss).toBe(0);
    expect(r.conversion).toBeNull();
    expect(r.monthly).toEqual([]);
    expect(r.statuteIds).toEqual(['HLP-7', 'HLP-7-2']);
  });

  it('갱신 시 5% 초과분을 원 단위 오차 없이 계산한다', () => {
    const r = calcRentCapTool({
      stage: 'renewal',
      oldDeposit: 100_000_000,
      newDeposit: 110_000_000,
      oldMonthlyRent: 500_000,
      newMonthlyRent: 600_000,
      baseRate: 3.25,
    });
    expect(r.applicable).toBe(true);
    expect(r.capPct).toBe(5);
    expect(r.allowedDeposit).toBe(105_000_000);
    expect(r.depositExcess).toBe(5_000_000);
    expect(r.allowedMonthlyRent).toBe(525_000);
    expect(r.baseRentExcessMonthly).toBe(75_000);
    expect(r.overpayMonthly).toBe(75_000);
    expect(r.horizonMonths).toBe(24);
    expect(r.cumulativeLoss).toBe(1_800_000);
    expect(r.monthly).toHaveLength(24);
    expect(r.monthly[0]).toEqual({ month: 1, cumulative: 75_000 });
    expect(r.monthly[23]).toEqual({ month: 24, cumulative: 1_800_000 });
    expect(r.conversion).toBeNull();
    expect(r.statuteIds).toEqual(['HLP-7', 'HLP-6-3']);
  });

  it('정확히 5% 인상은 초과액 0원이다 (경계값)', () => {
    const r = calcRentCapTool({
      stage: 'renewal',
      oldDeposit: 100_000_000,
      newDeposit: 105_000_000,
      oldMonthlyRent: 500_000,
      newMonthlyRent: 525_000,
      baseRate: 3.25,
    });
    expect(r.depositExcess).toBe(0);
    expect(r.overpayMonthly).toBe(0);
    expect(r.cumulativeLoss).toBe(0);
  });

  it('전환율 상한 = min(10%, 기준금리 3.25% + 2%p) = 5.25% 초과분을 계산한다', () => {
    const r = calcRentCapTool({
      stage: 'renewal',
      oldDeposit: 300_000_000,
      newDeposit: 200_000_000,
      oldMonthlyRent: 0,
      newMonthlyRent: 600_000,
      conversion: { convertedDeposit: 100_000_000, addedMonthlyRent: 600_000 },
      baseRate: 3.25,
    });
    expect(r.conversion?.applicable).toBe(true);
    expect(r.conversion?.capRatePct).toBe(5.25);
    // 1억 × 5.25% ÷ 12 = 437,500원
    expect(r.conversion?.legalMaxMonthly).toBe(437_500);
    expect(r.conversion?.excessMonthly).toBe(162_500);
    expect(r.baseRentExcessMonthly).toBe(0);
    expect(r.depositExcess).toBe(0);
    expect(r.overpayMonthly).toBe(162_500);
    expect(r.cumulativeLoss).toBe(3_900_000);
    expect(r.statuteIds).toEqual(['HLP-7', 'HLP-6-3', 'HLP-7-2']);
  });

  it('기준금리가 높아도 전환율 상한은 연 10%를 넘지 않는다', () => {
    const r = calcRentCapTool({
      stage: 'renewal',
      oldDeposit: 300_000_000,
      newDeposit: 200_000_000,
      oldMonthlyRent: 0,
      newMonthlyRent: 900_000,
      conversion: { convertedDeposit: 100_000_000, addedMonthlyRent: 900_000 },
      baseRate: 9,
    });
    expect(r.conversion?.capRatePct).toBe(10);
    // 1억 × 10% ÷ 12 = 833,333.33… → 833,333원
    expect(r.conversion?.legalMaxMonthly).toBe(833_333);
    expect(r.conversion?.excessMonthly).toBe(66_667);
  });

  it('전환 보증금이 0원이면 전환율 계산을 생략한다', () => {
    const r = calcRentCapTool({
      stage: 'renewal',
      oldDeposit: 100_000_000,
      newDeposit: 100_000_000,
      oldMonthlyRent: 500_000,
      newMonthlyRent: 500_000,
      conversion: { convertedDeposit: 0, addedMonthlyRent: 0 },
      baseRate: 3.25,
    });
    expect(r.conversion?.applicable).toBe(false);
    expect(r.conversion?.skipReason).toBeTruthy();
    expect(r.statuteIds).not.toContain('HLP-7-2');
  });

  it('누적 기간(months)을 지정하면 그 기간으로 합산한다', () => {
    const r = calcRentCapTool({
      stage: 'renewal',
      oldDeposit: 0,
      newDeposit: 0,
      oldMonthlyRent: 500_000,
      newMonthlyRent: 600_000,
      baseRate: 3.25,
      months: 12,
    });
    expect(r.horizonMonths).toBe(12);
    expect(r.cumulativeLoss).toBe(900_000);
  });
});

// ───────────────────────── 2. calcCalendarDeadlineTool + buildIcs ─────────────────────────

describe('calcCalendarDeadlineTool · 달력 월 기준 갱신 통보 기한', () => {
  it('2027-04-30 만기 → 2개월 전 = 2027-02-28 (말일 클램핑), 안전 알림 7일 전 = 2027-02-21', () => {
    const r = calcCalendarDeadlineTool({ endDate: '2027-04-30' });
    expect(r.endDate).toBe('2027-04-30');
    expect(r.windowStart).toBe('2026-10-30');
    expect(r.clampedWindowStart).toBe(false);
    expect(r.windowEnd).toBe('2027-02-28');
    expect(r.clampedWindowEnd).toBe(true);
    expect(r.safetyMarginDays).toBe(7);
    expect(r.alertDate).toBe('2027-02-21');
    expect(r.icsEvents).toHaveLength(4);
    expect(r.icsEvents.map((e) => e.date)).toEqual(['2026-10-30', '2027-02-21', '2027-02-28', '2027-04-30']);
    expect(r.statuteIds).toEqual(['HLP-6', 'HLP-6-3']);
  });

  it('윤년: 2028-04-30 만기 → 2028-02-29', () => {
    const r = calcCalendarDeadlineTool({ endDate: '2028-04-30' });
    expect(r.windowEnd).toBe('2028-02-29');
    expect(r.clampedWindowEnd).toBe(true);
    expect(r.alertDate).toBe('2028-02-22');
    expect(r.windowStart).toBe('2027-10-30');
  });

  it('6개월 전·2개월 전이 모두 말일 클램핑되는 경우 (2027-08-31)', () => {
    const r = calcCalendarDeadlineTool({ endDate: '2027-08-31' });
    expect(r.windowStart).toBe('2027-02-28');
    expect(r.clampedWindowStart).toBe(true);
    expect(r.windowEnd).toBe('2027-06-30');
    expect(r.clampedWindowEnd).toBe(true);
  });

  it('연도를 넘기는 계산 (2027-01-15 → 2026-07-15 ~ 2026-11-15)', () => {
    const r = calcCalendarDeadlineTool({ endDate: '2027-01-15' });
    expect(r.windowStart).toBe('2026-07-15');
    expect(r.windowEnd).toBe('2026-11-15');
    expect(r.clampedWindowEnd).toBe(false);
    expect(r.alertDate).toBe('2026-11-08');
  });

  it('안전 여유일을 바꿀 수 있다 (14일)', () => {
    const r = calcCalendarDeadlineTool({ endDate: '2027-04-30', safetyMarginDays: 14 });
    expect(r.alertDate).toBe('2027-02-14');
    expect(r.safetyMarginDays).toBe(14);
  });

  it('60일 빼기 근사(2027-04-30 − 60일 = 2027-03-01)와 다르게 달력 월로 계산한다', () => {
    const r = calcCalendarDeadlineTool({ endDate: '2027-04-30' });
    expect(r.windowEnd).not.toBe('2027-03-01');
    expect(r.explanation.join(' ')).toContain('달력 월');
  });

  it('존재하지 않는 날짜·형식 오류는 RangeError', () => {
    expect(() => calcCalendarDeadlineTool({ endDate: '2027-02-30' })).toThrow(RangeError);
    expect(() => calcCalendarDeadlineTool({ endDate: '2027/13/01' })).toThrow(RangeError);
    expect(() => calcCalendarDeadlineTool({ endDate: '내년 봄' })).toThrow(RangeError);
  });
});

describe('buildIcs · RFC 5545', () => {
  const NOW = new Date('2026-12-28T00:00:00Z');
  const events = calcCalendarDeadlineTool({ endDate: '2027-04-30' }).icsEvents;
  const ics = buildIcs(events, NOW);
  const lines = ics.split('\r\n');

  it('모든 줄바꿈이 CRLF이고 CRLF로 끝난다', () => {
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(ics.replace(/\r\n/g, '').includes('\n')).toBe(false);
    expect(ics.replace(/\r\n/g, '').includes('\r')).toBe(false);
  });

  it('필수 헤더와 일정 4건 · VALARM 4건을 담는다', () => {
    expect(lines).toContain('VERSION:2.0');
    expect(lines.some((l) => l.startsWith('PRODID:'))).toBe(true);
    expect(lines.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(4);
    expect(lines.filter((l) => l === 'END:VEVENT')).toHaveLength(4);
    expect(lines.filter((l) => l === 'BEGIN:VALARM')).toHaveLength(4);
    expect(lines.filter((l) => l === 'END:VALARM')).toHaveLength(4);
    expect(lines.filter((l) => l === 'ACTION:DISPLAY')).toHaveLength(4);
    expect(lines.filter((l) => l === 'TRIGGER;RELATED=START:PT9H')).toHaveLength(4);
  });

  it('종일 일정: 마감일 2027-02-28 → DTEND 다음 날 2027-03-01', () => {
    expect(lines).toContain('DTSTART;VALUE=DATE:20270228');
    expect(lines).toContain('DTEND;VALUE=DATE:20270301');
    expect(lines).toContain('DTSTART;VALUE=DATE:20270221');
    expect(lines).toContain('DTSTAMP:20261228T000000Z');
  });

  it('한 줄은 75옥텟 이하로 접고, 접힌 줄은 공백으로 시작한다', () => {
    const enc = new TextEncoder();
    for (const l of lines) expect(enc.encode(l).length).toBeLessThanOrEqual(75);
    expect(lines.some((l) => l.startsWith(' '))).toBe(true);
  });

  it('TEXT 값의 , ; \\ 줄바꿈을 이스케이프하고 UID에 도메인을 붙인다', () => {
    const one = buildIcs([{ uid: 'a', date: '2027-01-01', title: 'a,b;c', description: 'x\ny\\z', alarmHour: 0 }], NOW);
    const ls = one.split('\r\n');
    expect(ls).toContain('SUMMARY:a\\,b\\;c');
    expect(ls).toContain('DESCRIPTION:x\\ny\\\\z');
    expect(ls).toContain('UID:a@safesign-agent');
    expect(ls).toContain('TRIGGER;RELATED=START:PT0S');
  });

  it('존재하지 않는 날짜는 RangeError', () => {
    expect(() => buildIcs([{ uid: 'x', date: '2027-02-29', title: 't', description: 'd' }], NOW)).toThrow(RangeError);
  });
});

// ───────────────────────── 3. calcGymRefundTool ─────────────────────────

describe('calcGymRefundTool · 공정위 10% 기준 vs 정가 공제·30% 위약금', () => {
  // 12개월 120만원(월 10만원 할인가), 정가 월 20만원, 위약금 30%, 3개월 이용
  const toxic = calcGymRefundTool({
    totalPrice: 1_200_000,
    contractMonths: 12,
    usedMonths: 3,
    listMonthlyPrice: 200_000,
    contractPenaltyPct: 30,
    deductAtListPrice: true,
  });

  it('1개월 이상 계약은 계속거래로 판단한다', () => {
    expect(toxic.isContinuousTransaction).toBe(true);
    expect(toxic.legalPenaltyPct).toBe(10);
    expect(toxic.statuteIds).toEqual(['FTC-GYM', 'SFA-22', 'DSA-31', 'DSA-32']);
  });

  it('현재 시점(3개월): 법정 780,000원 vs 계약서 240,000원 → 차이 540,000원', () => {
    // 법정: 1,200,000 − 100,000×3 − 120,000 = 780,000
    expect(toxic.legalRefund).toBe(780_000);
    // 계약서: 1,200,000 − 200,000×3 − 360,000 = 240,000
    expect(toxic.contractRefund).toBe(240_000);
    expect(toxic.lossAtNow).toBe(540_000);
  });

  it('시점별 curve[]: 0개월(개시 전 해지)~12개월 13개 지점, 최대 차이는 4개월 시점 640,000원', () => {
    expect(toxic.curve).toHaveLength(13);
    // 0개월: 법정 1,200,000 − 0 − 120,000 = 1,080,000 / 계약서 1,200,000 − 0 − 360,000 = 840,000
    expect(toxic.curve[0]).toEqual({ month: 0, legalRefund: 1_080_000, contractRefund: 840_000, loss: 240_000 });
    expect(toxic.curve[1]).toEqual({ month: 1, legalRefund: 980_000, contractRefund: 640_000, loss: 340_000 });
    expect(toxic.curve[3]).toEqual({ month: 3, legalRefund: 780_000, contractRefund: 240_000, loss: 540_000 });
    expect(toxic.curve[4]).toEqual({ month: 4, legalRefund: 680_000, contractRefund: 40_000, loss: 640_000 });
    expect(toxic.curve[5]).toEqual({ month: 5, legalRefund: 580_000, contractRefund: 0, loss: 580_000 });
    expect(toxic.curve[11]).toEqual({ month: 11, legalRefund: 0, contractRefund: 0, loss: 0 });
    expect(toxic.curve[12]).toEqual({ month: 12, legalRefund: 0, contractRefund: 0, loss: 0 });
    expect(toxic.maxLoss).toBe(640_000);
    expect(toxic.maxLossMonth).toBe(4);
    for (const p of toxic.curve) {
      expect(p.loss).toBe(Math.max(0, p.legalRefund - p.contractRefund));
      expect(p.legalRefund).toBeGreaterThanOrEqual(0);
      expect(p.contractRefund).toBeGreaterThanOrEqual(0);
    }
  });

  it('기준을 지킨 계약(10%·결제가 공제)은 차이 0원', () => {
    const fair = calcGymRefundTool({ totalPrice: 1_200_000, contractMonths: 12, usedMonths: 3, contractPenaltyPct: 10 });
    expect(fair.contractRefund).toBe(fair.legalRefund);
    expect(fair.lossAtNow).toBe(0);
    expect(fair.maxLoss).toBe(0);
    expect(fair.maxLossMonth).toBe(0);
  });

  it('위약금 비율이 없으면 법정 10%로 본다', () => {
    const r = calcGymRefundTool({ totalPrice: 1_200_000, contractMonths: 12, usedMonths: 3 });
    expect(r.contractRefund).toBe(780_000);
    expect(r.lossAtNow).toBe(0);
  });

  it('환불 불가(100%) 조항은 계약서 환급 0원', () => {
    const r = calcGymRefundTool({ totalPrice: 1_200_000, contractMonths: 12, usedMonths: 3, contractPenaltyPct: 100 });
    expect(r.contractRefund).toBe(0);
    expect(r.lossAtNow).toBe(780_000);
    expect(r.curve.every((p) => p.contractRefund === 0)).toBe(true);
  });

  it('경계값: 1개월 계약은 계속거래, 0개월은 아님', () => {
    const one = calcGymRefundTool({ totalPrice: 100_000, contractMonths: 1, usedMonths: 0 });
    expect(one.isContinuousTransaction).toBe(true);
    expect(one.legalRefund).toBe(90_000);
    const zero = calcGymRefundTool({ totalPrice: 100_000, contractMonths: 0, usedMonths: 0 });
    expect(zero.isContinuousTransaction).toBe(false);
    expect(zero.statuteIds).toEqual(['FTC-GYM', 'SFA-22']);
    expect(zero.curve).toEqual([]);
  });
});

// ───────────────────────── 4. calcWageFloorTool ─────────────────────────

describe('calcWageFloorTool · 최저임금·가산수당·수습 감액', () => {
  it('연도 분기: 2026년 10,320원 / 2027년 10,700원', () => {
    expect(calcWageFloorTool({ workYear: 2026, hourlyWage: 10_500 }).legalMinHourly).toBe(10_320);
    expect(calcWageFloorTool({ workYear: 2027, hourlyWage: 10_500 }).legalMinHourly).toBe(10_700);
  });

  it('시급 10,500원: 2026년은 충족, 2027년은 시간당 200원 미달', () => {
    const y26 = calcWageFloorTool({ workYear: 2026, hourlyWage: 10_500 });
    expect(y26.belowMinimum).toBe(false);
    expect(y26.shortfallHourly).toBe(0);

    const y27 = calcWageFloorTool({ workYear: 2027, hourlyWage: 10_500 });
    expect(y27.belowMinimum).toBe(true);
    expect(y27.weeklyHours).toBe(40);
    expect(y27.weeklyHolidayHours).toBe(8);
    expect(y27.monthlyPaidHours).toBe(209);
    expect(y27.shortfallHourly).toBe(200);
    expect(y27.shortfallMonthly).toBe(41_800);
    expect(y27.shortfallAnnual).toBe(501_600);
  });

  it('월급 200만원(주 40시간, 2026년) → 실효 시급 9,569원, 월 156,959원 미달', () => {
    const r = calcWageFloorTool({ workYear: 2026, monthlyWage: 2_000_000, weeklyHours: 40 });
    expect(r.effectiveHourly).toBe(9_569);
    expect(r.shortfallHourly).toBe(751);
    expect(r.shortfallMonthly).toBe(156_959);
    expect(r.shortfallAnnual).toBe(1_883_508);
    expect(r.belowMinimum).toBe(true);
  });

  it('경계값: 2026년 최저 월급 2,156,880원은 미달이 아니다', () => {
    const r = calcWageFloorTool({ workYear: 2026, monthlyWage: 2_156_880, weeklyHours: 40 });
    expect(r.effectiveHourly).toBe(10_320);
    expect(r.belowMinimum).toBe(false);
  });

  it('주 15시간 미만이면 주휴시간 0', () => {
    const r = calcWageFloorTool({ workYear: 2026, hourlyWage: 10_320, weeklyHours: 14 });
    expect(r.weeklyHolidayHours).toBe(0);
  });

  it('상시 5인 미만은 제56조 가산수당 스킵, 5인 이상은 50% 적용', () => {
    const small = calcWageFloorTool({ workYear: 2026, hourlyWage: 10_320, employeeCount: 4 });
    expect(small.overtimeCheck.status).toBe('skipped');
    expect(small.overtimeCheck.premiumPct).toBe(0);
    // 5인 미만도 주휴수당(제55조)은 그대로 적용 → LSA-55 근거 유지, 제56조만 제외
    expect(small.statuteIds).toEqual(['MWA-6', 'LSA-55']);
    expect(small.overtimeCheck.reason).toContain('주휴수당(제55조)은 그대로 적용');

    const five = calcWageFloorTool({ workYear: 2026, hourlyWage: 10_320, employeeCount: 5 });
    expect(five.overtimeCheck.status).toBe('applied');
    expect(five.overtimeCheck.premiumPct).toBe(50);
    expect(five.statuteIds).toEqual(['MWA-6', 'LSA-55', 'LSA-56']);

    const unknown = calcWageFloorTool({ workYear: 2026, hourlyWage: 10_320 });
    expect(unknown.overtimeCheck.status).toBe('unknown');
    expect(unknown.statuteIds).toContain('LSA-56');
  });

  it('수습 감액: 1년 이상·비단순노무는 90% 허용 (2026년 9,288원 / 2027년 9,630원)', () => {
    const y26 = calcWageFloorTool({
      workYear: 2026,
      hourlyWage: 9_288,
      probation: { applied: true, reductionPct: 10, contractMonths: 12, simpleLabor: false },
    });
    expect(y26.probation.allowed).toBe(true);
    expect(y26.applicableMinHourly).toBe(9_288);
    expect(y26.belowMinimum).toBe(false);

    const y27 = calcWageFloorTool({
      workYear: 2027,
      hourlyWage: 9_630,
      probation: { applied: true, reductionPct: 10, contractMonths: 24 },
    });
    expect(y27.probation.allowed).toBe(true);
    expect(y27.applicableMinHourly).toBe(9_630);
  });

  it('수습 감액 불허: 6개월 계약', () => {
    const r = calcWageFloorTool({
      workYear: 2026,
      hourlyWage: 9_288,
      probation: { applied: true, reductionPct: 10, contractMonths: 6 },
    });
    expect(r.probation.allowed).toBe(false);
    expect(r.probation.reason).toContain('1년 미만');
    expect(r.applicableMinHourly).toBe(10_320);
    expect(r.belowMinimum).toBe(true);
    expect(r.shortfallHourly).toBe(1_032);
  });

  it('수습 감액 불허: 단순노무 (1년 계약이어도)', () => {
    const r = calcWageFloorTool({
      workYear: 2026,
      hourlyWage: 9_288,
      probation: { applied: true, reductionPct: 10, contractMonths: 12, simpleLabor: true },
    });
    expect(r.probation.allowed).toBe(false);
    expect(r.probation.reason).toContain('단순노무');
    expect(r.applicableMinHourly).toBe(10_320);
  });

  it('수습 감액 불허: 법정 한도(10%) 초과 요청 · 계약기간 미확인', () => {
    const over = calcWageFloorTool({
      workYear: 2026,
      hourlyWage: 8_256,
      probation: { applied: true, reductionPct: 20, contractMonths: 12 },
    });
    expect(over.probation.excessive).toBe(true);
    expect(over.probation.allowed).toBe(false);

    const noTerm = calcWageFloorTool({ workYear: 2026, hourlyWage: 9_288, probation: { applied: true } });
    expect(noTerm.probation.allowed).toBe(false);
    expect(noTerm.applicableMinHourly).toBe(10_320);
  });
});

// ───────────────────────── 5. detectMissingClausesTool ─────────────────────────

describe('detectMissingClausesTool · 누락 보호 특약 역탐지', () => {
  it('임대차: 보호 특약이 없으면 4종 모두 누락', () => {
    const r = detectMissingClausesTool({
      contractType: 'lease',
      text: '제1조 보증금은 1억원으로 한다.\n제2조 임대인은 매월 말일 월세를 받는다.',
    });
    expect(r.checked).toBe(4);
    expect(r.missing.map((m) => m.id)).toEqual(['MC-LEASE-MORTGAGE', 'MC-LEASE-GUARANTEE', 'MC-LEASE-REPAIR', 'MC-LEASE-WEAR']);
    expect(r.present).toEqual([]);
    const mortgage = r.missing.find((m) => m.id === 'MC-LEASE-MORTGAGE');
    expect(mortgage?.statuteIds).toEqual(['HLP-3']);
    expect(mortgage?.suggestedText).toBeTruthy();
  });

  it('임대차: 4종 보호 특약이 모두 있으면 누락 0건', () => {
    const text = [
      '임대인은 잔금 지급일 다음 날까지 근저당권을 설정하지 아니한다.',
      '전세보증보험 가입이 불가능하면 임차인은 계약을 해제할 수 있다.',
      '임대인은 보일러와 배관 등 주요 설비의 수선을 부담한다.',
      '원상복구 범위에서 통상적인 사용에 따른 자연 마모는 제외한다.',
    ].join('\n');
    const r = detectMissingClausesTool({ contractType: 'lease', text });
    expect(r.missing).toEqual([]);
    expect(r.present).toHaveLength(4);
  });

  it('임대차: 반대 뜻(수선 책임을 지지 않는다)은 보호 특약으로 세지 않는다', () => {
    const r = detectMissingClausesTool({
      contractType: 'lease',
      text: '임대인은 보일러 등 주요 설비의 수선 책임을 지지 않는다.',
    });
    expect(r.missing.map((m) => m.id)).toContain('MC-LEASE-REPAIR');
  });

  it('헬스장: 환불 불가 약관은 환불 기준·휴회 기준 모두 누락', () => {
    const r = detectMissingClausesTool({
      contractType: 'gym',
      text: '회원은 월 이용료를 선결제한다.\n중도 해지 시 환불은 불가하다.',
    });
    expect(r.checked).toBe(2);
    expect(r.missing.map((m) => m.id)).toEqual(['MC-GYM-REFUND', 'MC-GYM-PAUSE']);
  });

  it('헬스장: 환불 산식·휴회 신청이 있으면 누락 0건', () => {
    const text = [
      '회원이 중도 해지하면 환불 금액은 총 이용금액의 10%와 이용 일수에 해당하는 금액을 공제한 잔액으로 한다.',
      '회원은 질병 등 사유로 휴회를 신청할 수 있다.',
    ].join('\n');
    const r = detectMissingClausesTool({ contractType: 'gym', text });
    expect(r.missing).toEqual([]);
    expect(r.present).toEqual(['MC-GYM-REFUND', 'MC-GYM-PAUSE']);
  });

  it('근로: 서면 교부·임금 지급일·주휴/연차가 없으면 3종 누락', () => {
    const r = detectMissingClausesTool({ contractType: 'employment', text: '근로자는 성실히 근무한다.' });
    expect(r.checked).toBe(3);
    expect(r.missing.map((m) => m.id)).toEqual(['MC-EMP-DELIVERY', 'MC-EMP-WAGE', 'MC-EMP-HOLIDAY']);
    expect(r.missing.every((m) => m.statuteIds.includes('LSA-17'))).toBe(true);
  });

  it('근로: 필수 항목이 모두 있으면 누락 0건 (요소가 서로 다른 문장이어도 인정)', () => {
    const text = [
      '사용자는 계약 체결 즉시 계약서 1부를 근로자에게 교부한다.',
      '시급은 10,700원으로 한다.',
      '임금은 매월 10일 근로자 명의 계좌로 지급한다.',
      '주휴일은 매주 일요일로 한다.',
      '연차유급휴가는 근로기준법에 따라 부여한다.',
    ].join('\n');
    const r = detectMissingClausesTool({ contractType: 'employment', text });
    expect(r.missing).toEqual([]);
    expect(r.present).toEqual(['MC-EMP-DELIVERY', 'MC-EMP-WAGE', 'MC-EMP-HOLIDAY']);
  });

  it('유형 미확인 계약은 점검하지 않는다', () => {
    const r = detectMissingClausesTool({ contractType: 'unknown', text: '아무 내용' });
    expect(r).toEqual({ contractType: 'unknown', checked: 0, missing: [], present: [] });
  });
});
