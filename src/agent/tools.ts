// SafeSign Agent — 결정론적 계산 도구 5종 (ToolRunner)
// LLM은 금액·날짜를 계산하지 않는다. 정답이 정해진 숫자는 모두 이 파일이 계산해서 넘긴다.
// 규칙: 모든 금액은 원 단위 Math.round, 날짜는 달력 월 단위(말일 클램핑) 계산 — "60일 빼기" 같은 근사 금지.

import type {
  CalendarDeadlineInput,
  CalendarDeadlineResult,
  ContractType,
  GymCurvePoint,
  GymRefundInput,
  GymRefundResult,
  IcsEvent,
  MissingClause,
  MissingClauseInput,
  MissingClauseResult,
  RentCapInput,
  RentCapResult,
  WageFloorInput,
  WageFloorResult,
} from './types';
import { LEGAL_PARAMS, STATUTE_MAP } from './legalDb';

// ───────────────────────── 공용 유틸 ─────────────────────────

/** 숫자가 아니거나 음수·NaN이면 기본값으로 바꾼다 (도구가 예외로 멈추지 않게) */
function num(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function won(n: number): string {
  return `${Math.round(n).toLocaleString('ko-KR')}원`;
}

function pct(n: number): string {
  return `${Number(n.toFixed(2))}%`;
}

/** DB에 등록된 조문 ID만 남긴다 (도구가 미등록 조문을 만들어 내지 않게) */
function registered(ids: string[]): string[] {
  return Array.from(new Set(ids)).filter((id) => Boolean(STATUTE_MAP[id]));
}

// ───────────────────────── 날짜 유틸 (UTC 고정 — 시간대 영향 없음) ─────────────────────────

export interface Ymd {
  y: number;
  m: number; // 1~12
  d: number;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatYmd(v: Ymd): string {
  return `${v.y}-${pad2(v.m)}-${pad2(v.d)}`;
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 'YYYY-MM-DD'(또는 YYYY.MM.DD / YYYY/MM/DD) → Ymd. 존재하지 않는 날짜는 RangeError */
export function parseYmd(date: string): Ymd {
  const m = /^\s*(\d{4})[-./](\d{1,2})[-./](\d{1,2})\s*$/.exec(String(date ?? ''));
  if (!m) throw new RangeError(`날짜 형식 오류: "${date}" (YYYY-MM-DD 필요)`);
  const v: Ymd = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
  if (v.m < 1 || v.m > 12 || v.d < 1 || v.d > daysInMonth(v.y, v.m)) {
    throw new RangeError(`날짜 값 오류: "${date}" (존재하지 않는 날짜)`);
  }
  return v;
}

/**
 * 달력 월 단위로 months개월 이동한다. 도착 달에 같은 날이 없으면 그 달 말일로 맞춘다(클램핑).
 * 예) 2027-04-30 에서 -2개월 → 2027-02-28 (clamped=true), 2028-04-30 → 2028-02-29 (윤년)
 */
export function addCalendarMonths(base: Ymd, months: number): { date: Ymd; clamped: boolean } {
  const total = base.y * 12 + (base.m - 1) + months;
  const y = Math.floor(total / 12);
  const m = (total % 12 + 12) % 12 + 1;
  const last = daysInMonth(y, m);
  const d = Math.min(base.d, last);
  return { date: { y, m, d }, clamped: d !== base.d };
}

function addDays(base: Ymd, days: number): Ymd {
  const dt = new Date(Date.UTC(base.y, base.m - 1, base.d) + days * 86400000);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

// ───────────────────────── 1. 임대차 5% 상한·전월세 전환율 ─────────────────────────

const RENT_SKIP_REASON =
  '신규 임대차 계약은 주택임대차보호법 제7조(5% 증액 제한) 및 제7조의2(전월세전환율 상한) 강제 적용 대상이 아닙니다.';
const RENT_MUTUAL_SKIP_REASON =
  '당사자 합의 재계약은 주택임대차보호법 제7조 5% 증액 상한 강제 대상에서 제외됩니다(대법원 2002다23482).';

export function calcRentCapTool(input: RentCapInput): RentCapResult {
  const capPct = LEGAL_PARAMS.rentCapPct.value;
  const horizonMonths = Math.max(1, Math.round(num(input.months, 24) || 24));
  const oldDeposit = num(input.oldDeposit);
  const newDeposit = num(input.newDeposit);
  const oldMonthlyRent = num(input.oldMonthlyRent);
  const newMonthlyRent = num(input.newMonthlyRent);

  // 신규 계약·합의 재계약은 강제 상한 대상이 아니다. 계약갱신요구권 갱신·존속 중 증액(renewal)만 계산한다.
  if (input.stage === 'new' || input.stage === 'mutual_renewal') {
    const skipReason = input.stage === 'new' ? RENT_SKIP_REASON : RENT_MUTUAL_SKIP_REASON;
    return {
      applicable: false,
      skipReason,
      capPct,
      allowedDeposit: newDeposit,
      allowedMonthlyRent: newMonthlyRent,
      depositExcess: 0,
      baseRentExcessMonthly: 0,
      conversion: null,
      overpayMonthly: 0,
      horizonMonths,
      cumulativeLoss: 0,
      monthly: [],
      statuteIds: registered(['HLP-7', 'HLP-7-2']),
      formula: [`적용 제외: ${skipReason}`],
    };
  }

  const factor = 1 + capPct / 100; // 1.05
  const allowedDeposit = Math.round(oldDeposit * factor);
  const allowedMonthlyRent = Math.round(oldMonthlyRent * factor);
  const depositExcess = Math.max(0, newDeposit - allowedDeposit);

  const formula: string[] = [
    `보증금 상한 = 기존 보증금 ${won(oldDeposit)} × ${factor.toFixed(2)} = ${won(allowedDeposit)}`,
    `월세 상한 = 기존 월세 ${won(oldMonthlyRent)} × ${factor.toFixed(2)} = ${won(allowedMonthlyRent)}`,
    `보증금 초과액 = max(0, ${won(newDeposit)} − ${won(allowedDeposit)}) = ${won(depositExcess)}`,
  ];

  // 보증금 → 월세 전환분 (제7조의2)
  let conversion: RentCapResult['conversion'] = null;
  let conversionExcess = 0;
  const conv = input.conversion;
  if (conv) {
    const convertedDeposit = num(conv.convertedDeposit);
    const addedMonthlyRent = num(conv.addedMonthlyRent);
    if (convertedDeposit > 0) {
      const baseRate = num(input.baseRate, LEGAL_PARAMS.bokBaseRate.value);
      const capRatePct = Math.min(
        LEGAL_PARAMS.rentConversionMax.value,
        Number((baseRate + LEGAL_PARAMS.rentConversionAdder.value).toFixed(2)),
      );
      const legalMaxMonthly = Math.round((convertedDeposit * (capRatePct / 100)) / 12);
      const excessMonthly = Math.max(0, addedMonthlyRent - legalMaxMonthly);
      conversionExcess = excessMonthly;
      conversion = { applicable: true, capRatePct, legalMaxMonthly, excessMonthly };
      const actualRate = (addedMonthlyRent * 12 * 100) / convertedDeposit;
      formula.push(
        `전환율 상한 = min(연 ${LEGAL_PARAMS.rentConversionMax.value}%, 기준금리 ${pct(baseRate)} + ${LEGAL_PARAMS.rentConversionAdder.value}%p) = 연 ${pct(capRatePct)}`,
        `전환분 월세 상한 = ${won(convertedDeposit)} × ${pct(capRatePct)} ÷ 12 = ${won(legalMaxMonthly)}`,
        `실제 전환분 월세 ${won(addedMonthlyRent)} (실제 전환율 연 ${pct(actualRate)}) → 월 초과 ${won(excessMonthly)}`,
      );
    } else {
      conversion = {
        applicable: false,
        skipReason: '월세로 전환된 보증금이 0원이므로 전환율 상한(제7조의2) 계산을 생략했습니다.',
        capRatePct: 0,
        legalMaxMonthly: 0,
        excessMonthly: 0,
      };
      formula.push('전환율 상한: 전환된 보증금 0원 → 계산 생략');
    }
  }

  const baseMonthly = newMonthlyRent - num(conv?.addedMonthlyRent);
  const baseRentExcessMonthly = Math.max(0, Math.round(baseMonthly - allowedMonthlyRent));
  const overpayMonthly = baseRentExcessMonthly + conversionExcess;
  const cumulativeLoss = overpayMonthly * horizonMonths;
  const monthly: RentCapResult['monthly'] = [];
  for (let month = 1; month <= horizonMonths; month += 1) {
    monthly.push({ month, cumulative: overpayMonthly * month });
  }

  formula.push(
    `기본 월세 초과 = max(0, ${won(newMonthlyRent)} − 전환분 ${won(num(conv?.addedMonthlyRent))} − 상한 ${won(allowedMonthlyRent)}) = ${won(baseRentExcessMonthly)}`,
    `월 초과 부담 = 기본 월세 초과 ${won(baseRentExcessMonthly)} + 전환 초과 ${won(conversionExcess)} = ${won(overpayMonthly)}`,
    `${horizonMonths}개월 누적 = ${won(overpayMonthly)} × ${horizonMonths} = ${won(cumulativeLoss)}`,
  );

  return {
    applicable: true,
    capPct,
    allowedDeposit,
    allowedMonthlyRent,
    depositExcess,
    baseRentExcessMonthly,
    conversion,
    overpayMonthly,
    horizonMonths,
    cumulativeLoss,
    monthly,
    statuteIds: registered(['HLP-7', 'HLP-6-3', ...(conversion?.applicable ? ['HLP-7-2'] : [])]),
    formula,
  };
}

// ───────────────────────── 2. 갱신 통보 기한 (달력 월) ─────────────────────────

export function calcCalendarDeadlineTool(input: CalendarDeadlineInput): CalendarDeadlineResult {
  const end = parseYmd(input.endDate);
  const safetyMarginDays = Math.max(0, Math.round(num(input.safetyMarginDays, 7)));
  const start = addCalendarMonths(end, -6);
  const windowEndCalc = addCalendarMonths(end, -2);
  const alert = addDays(windowEndCalc.date, -safetyMarginDays);

  const endDate = formatYmd(end);
  const windowStart = formatYmd(start.date);
  const windowEnd = formatYmd(windowEndCalc.date);
  const alertDate = formatYmd(alert);

  const explanation: string[] = [
    `계약 만기일: ${endDate}`,
    `통보 기간 시작(만기 6개월 전, 달력 월 기준): ${windowStart}${start.clamped ? ' — 해당 달에 같은 날이 없어 말일로 맞춤' : ''}`,
    `통보 기간 마감(만기 2개월 전, 달력 월 기준): ${windowEnd}${windowEndCalc.clamped ? ' — 해당 달에 같은 날이 없어 말일로 맞춤' : ''}`,
    `안전 알림: 마감 ${safetyMarginDays}일 전인 ${alertDate}`,
    '주택임대차보호법 제6조·제6조의3: 만기 6개월 전부터 2개월 전까지 갱신거절·조건변경 통지 또는 계약갱신 요구를 해야 합니다. 일수(60일)로 빼지 않고 달력 월로 계산했습니다.',
    '말일 처리·도달 시점에 따라 해석이 달라질 수 있으므로 마감일보다 여유 있게 내용증명·문자 등 기록이 남는 방법으로 통보하는 것이 안전합니다.',
  ];

  const icsEvents: IcsEvent[] = [
    {
      uid: `safesign-lease-window-start-${windowStart}`,
      date: windowStart,
      title: '갱신거절·갱신요구 통보 시작(만기 6개월 전)',
      description: `계약 만기 ${endDate}. 오늘부터 ${windowEnd}까지 갱신거절·조건변경 통지 또는 계약갱신 요구가 가능합니다(주택임대차보호법 제6조·제6조의3).`,
    },
    {
      uid: `safesign-lease-alert-${alertDate}`,
      date: alertDate,
      title: `갱신 통보 최종 안전 알림(마감 ${safetyMarginDays}일 전)`,
      description: `법정 통보 마감일 ${windowEnd}까지 ${safetyMarginDays}일 남았습니다. 기록이 남는 방법(문자·내용증명)으로 통보를 마치세요.`,
    },
    {
      uid: `safesign-lease-window-end-${windowEnd}`,
      date: windowEnd,
      title: '법정 갱신 통보 마감일(만기 2개월 전)',
      description: `오늘까지 통지가 없으면 묵시적 갱신(주택임대차보호법 제6조) 등 효과가 생길 수 있습니다. 계약 만기 ${endDate}.`,
    },
    {
      uid: `safesign-lease-end-${endDate}`,
      date: endDate,
      title: '계약 만기일',
      description: '임대차 계약 만기일입니다. 보증금 반환·이사 일정과 전입·확정일자 관련 서류를 확인하세요.',
    },
  ];

  return {
    endDate,
    windowStart,
    windowEnd,
    alertDate,
    clampedWindowStart: start.clamped,
    clampedWindowEnd: windowEndCalc.clamped,
    safetyMarginDays,
    explanation,
    icsEvents,
    statuteIds: registered(['HLP-6', 'HLP-6-3']),
  };
}

// ───────────────────────── 3. 헬스장 중도해지 환불 ─────────────────────────

export function calcGymRefundTool(input: GymRefundInput): GymRefundResult {
  const totalPrice = num(input.totalPrice);
  const contractMonths = Math.max(0, Math.round(num(input.contractMonths)));
  const usedMonths = Math.min(contractMonths, Math.max(0, num(input.usedMonths)));
  const legalPenaltyPct = LEGAL_PARAMS.gymPenaltyCapPct.value;
  const contractPenaltyPct = Math.min(100, num(input.contractPenaltyPct, legalPenaltyPct));
  const listMonthlyPrice = num(input.listMonthlyPrice);
  const toxicListPrice = Boolean(input.deductAtListPrice && listMonthlyPrice > 0);

  const isContinuousTransaction = contractMonths >= 1;
  const continuityNote = isContinuousTransaction
    ? `계약기간 ${contractMonths}개월(1개월 이상) → 방문판매법상 계속거래로 언제든지 해지할 수 있고, 과다한 위약금·환급 거부가 제한됩니다(제31조·제32조).`
    : '계약기간이 1개월 미만이면 방문판매법상 계속거래에 해당하지 않을 수 있어 소비자분쟁해결기준만 참고로 계산했습니다.';

  const legalPenalty = Math.round(totalPrice * (legalPenaltyPct / 100));
  const toxicPenalty = Math.round(totalPrice * (contractPenaltyPct / 100));

  const refundsAt = (used: number): { legalRefund: number; contractRefund: number } => {
    if (contractMonths <= 0) return { legalRefund: 0, contractRefund: 0 };
    const usedCost = Math.round((totalPrice / contractMonths) * used);
    const legalRefund = Math.max(0, totalPrice - usedCost - legalPenalty);
    const toxicUsed = toxicListPrice ? Math.round(listMonthlyPrice * used) : usedCost;
    const contractRefund = Math.max(0, totalPrice - toxicUsed - toxicPenalty);
    return { legalRefund, contractRefund };
  };

  const now = refundsAt(usedMonths);
  const curve: GymCurvePoint[] = [];
  let maxLoss = 0;
  let maxLossMonth = 0;
  // month 0 = 이용 개시 전 해지(법정: 이용료 0원 + 위약금 10% → 총액의 90% 환급)
  for (let month = 0; contractMonths > 0 && month <= contractMonths; month += 1) {
    const r = refundsAt(month);
    const loss = Math.max(0, r.legalRefund - r.contractRefund);
    curve.push({ month, legalRefund: r.legalRefund, contractRefund: r.contractRefund, loss });
    if (loss > maxLoss) {
      maxLoss = loss;
      maxLossMonth = month;
    }
  }

  const usedCostNow = contractMonths > 0 ? Math.round((totalPrice / contractMonths) * usedMonths) : 0;
  const toxicUsedNow = toxicListPrice ? Math.round(listMonthlyPrice * usedMonths) : usedCostNow;
  const formula: string[] = [
    `법정 기준 이용분 = ${won(totalPrice)} ÷ ${contractMonths}개월 × ${usedMonths}개월 = ${won(usedCostNow)} (실제 결제 금액 기준)`,
    `법정 기준 위약금 = ${won(totalPrice)} × ${legalPenaltyPct}% = ${won(legalPenalty)}`,
    `법정 기준 환급 = max(0, ${won(totalPrice)} − ${won(usedCostNow)} − ${won(legalPenalty)}) = ${won(now.legalRefund)}`,
    toxicListPrice
      ? `계약서 방식 이용분 = 정가 월 ${won(listMonthlyPrice)} × ${usedMonths}개월 = ${won(toxicUsedNow)}`
      : `계약서 방식 이용분 = ${won(toxicUsedNow)} (결제 금액 기준)`,
    `계약서 방식 위약금 = ${won(totalPrice)} × ${contractPenaltyPct}% = ${won(toxicPenalty)}${contractPenaltyPct >= 100 ? ' (환불 불가 조항 = 100% 공제로 계산)' : ''}`,
    `계약서 방식 환급 = max(0, ${won(totalPrice)} − ${won(toxicUsedNow)} − ${won(toxicPenalty)}) = ${won(now.contractRefund)}`,
    `현재 차이 = ${won(Math.max(0, now.legalRefund - now.contractRefund))}, 최대 차이 = ${maxLossMonth}개월 시점 ${won(maxLoss)}`,
  ];
  if (usedMonths === 0 && contractMonths > 0) {
    formula.push('이용 개시 전 해지: 이용료 0원, 총 이용금액의 10% 위약금만 공제 → 총액의 90% 환급 기준(체육시설법 시행령 별표 3의2·소비자분쟁해결기준)');
  }

  return {
    isContinuousTransaction,
    continuityNote,
    legalPenaltyPct,
    legalRefund: now.legalRefund,
    contractRefund: now.contractRefund,
    lossAtNow: Math.max(0, now.legalRefund - now.contractRefund),
    maxLoss,
    maxLossMonth,
    curve,
    statuteIds: registered(isContinuousTransaction ? ['FTC-GYM', 'SFA-22', 'DSA-31', 'DSA-32'] : ['FTC-GYM', 'SFA-22']),
    formula,
  };
}

// ───────────────────────── 4. 최저임금·주휴·가산수당 ─────────────────────────

const MAX_PROBATION_REDUCTION_PCT = 10;

export function calcWageFloorTool(input: WageFloorInput): WageFloorResult {
  const workYear = input.workYear === 2027 ? 2027 : 2026;
  const legalMinHourly = workYear === 2027 ? LEGAL_PARAMS.minWage2027.value : LEGAL_PARAMS.minWage2026.value;

  // 수습 감액 (최저임금법 제5조제2항·시행령 제3조)
  const p = input.probation;
  const requested = Boolean(p?.applied);
  const requestedReductionPct = requested ? num(p?.reductionPct, MAX_PROBATION_REDUCTION_PCT) : 0;
  const excessive = requested && requestedReductionPct > MAX_PROBATION_REDUCTION_PCT;
  let allowed = false;
  let reason = '수습 감액을 적용하지 않았습니다.';
  if (requested) {
    const months = p?.contractMonths ?? input.contractMonths;
    const monthsKnown = months !== undefined && Number.isFinite(months);
    if (monthsKnown && (months as number) < 12) {
      reason = `1년 미만 계약은 수습 감액 불가 — 계약기간 ${months}개월이므로 최저임금 100%를 적용합니다.`;
    } else if (p?.simpleLabor === true) {
      reason = '단순노무직은 수습 감액 불가 — 수습기간에도 최저임금 100%를 적용합니다.';
    } else if (!monthsKnown) {
      reason = '계약기간이 확인되지 않아 수습 감액(1년 이상 계약 요건)을 인정하지 않고 최저임금 100% 기준으로 계산했습니다.';
    } else if (excessive) {
      reason = `요청 감액 ${pct(requestedReductionPct)}가 법정 한도 ${MAX_PROBATION_REDUCTION_PCT}%를 넘습니다. 한도인 90%까지만 인정될 수 있습니다.`;
    } else {
      allowed = true;
      reason = '1년 이상 계약·비단순노무 요건을 충족하여 수습 시작일부터 3개월 이내에 한해 최저임금의 90%까지 적용할 수 있습니다.';
    }
  }
  const applicableMinHourly = allowed ? Math.round(legalMinHourly * 0.9) : legalMinHourly;

  // 주휴시간·월 유급시간
  const weeklyHours = num(input.weeklyHours, 40) || 40;
  const weeklyHolidayHours = weeklyHours >= 15 ? Number(Math.min(8, (weeklyHours / 40) * 8).toFixed(2)) : 0;
  const monthlyPaidHours = Math.round(((weeklyHours + weeklyHolidayHours) * 365) / 7 / 12);

  const hourlyWage = num(input.hourlyWage);
  const monthlyWage = num(input.monthlyWage);
  const effectiveHourly =
    hourlyWage > 0 ? Math.round(hourlyWage) : monthlyWage > 0 && monthlyPaidHours > 0 ? Math.round(monthlyWage / monthlyPaidHours) : 0;
  const hasWage = effectiveHourly > 0;
  if (allowed && hasWage && effectiveHourly < legalMinHourly) {
    reason += ' 단, 수습 3개월 종료 후(4개월 차부터)는 최저임금 100%(' + won(legalMinHourly) + ') 이상으로 지급해야 합니다.';
  }
  const shortfallHourly = hasWage ? Math.max(0, applicableMinHourly - effectiveHourly) : 0;
  const shortfallMonthly = Math.round(shortfallHourly * monthlyPaidHours);
  const shortfallAnnual = shortfallMonthly * 12;

  // 연장·야간·휴일 가산수당 (근로기준법 제56조 — 상시 5인 이상)
  const ec = input.employeeCount;
  let overtimeCheck: WageFloorResult['overtimeCheck'];
  if (ec === undefined || !Number.isFinite(ec)) {
    overtimeCheck = {
      status: 'unknown',
      reason: '상시 근로자 수 확인 필요 — 5인 이상이면 연장·야간·휴일근로에 50% 가산수당이 적용됩니다.',
      premiumPct: 0,
    };
  } else if (ec < 5) {
    overtimeCheck = {
      status: 'skipped',
      reason:
        '상시 5인 미만 사업장은 근로기준법 제56조(연장·야간·휴일 가산수당)만 적용 제외되며, 최저임금·근로계약서 서면 교부(제17조)·주휴수당(제55조)은 그대로 적용됩니다.',
      premiumPct: 0,
    };
  } else {
    overtimeCheck = {
      status: 'applied',
      reason: `상시 ${ec}인(5인 이상) 사업장 → 연장·야간·휴일근로 통상임금의 50% 가산`,
      premiumPct: 50,
    };
  }

  const formula: string[] = [
    `${workYear}년 최저임금 시간급 = ${won(legalMinHourly)}`,
    requested ? `수습 감액: ${allowed ? `인정 → 적용 하한 ${won(applicableMinHourly)} (90%)` : `불인정 → 적용 하한 ${won(applicableMinHourly)}`}` : `적용 하한 = ${won(applicableMinHourly)}`,
    `주휴시간 = ${weeklyHours >= 15 ? `min(8, ${weeklyHours} ÷ 40 × 8) = ${weeklyHolidayHours}시간` : '주 15시간 미만 → 0시간'}`,
    `월 유급시간 = (${weeklyHours} + ${weeklyHolidayHours}) × 365 ÷ 7 ÷ 12 ≈ ${monthlyPaidHours}시간`,
    hourlyWage > 0
      ? `실지급 시급 = ${won(effectiveHourly)} (계약서 시급)`
      : monthlyWage > 0
        ? `실지급 시급 = 월급 ${won(monthlyWage)} ÷ ${monthlyPaidHours}시간 = ${won(effectiveHourly)}`
        : '실지급 임금 정보가 없어 미달액을 계산하지 않았습니다.',
    `시간당 미달 = ${won(shortfallHourly)} → 월 ${won(shortfallMonthly)}, 연 ${won(shortfallAnnual)}`,
  ];

  return {
    workYear,
    legalMinHourly,
    applicableMinHourly,
    probation: { requested, allowed, reason, requestedReductionPct, excessive },
    weeklyHours,
    weeklyHolidayHours,
    monthlyPaidHours,
    effectiveHourly,
    shortfallHourly,
    shortfallMonthly,
    shortfallAnnual,
    belowMinimum: hasWage && effectiveHourly < applicableMinHourly,
    overtimeCheck,
    statuteIds: registered([
      'MWA-6',
      // 주휴(제55조)는 사업장 규모와 무관 — 주휴시간이 생기거나 5인 미만 안내를 할 때 근거로 붙인다
      ...(weeklyHolidayHours > 0 || overtimeCheck.status === 'skipped' ? ['LSA-55'] : []),
      ...(overtimeCheck.status === 'skipped' ? [] : ['LSA-56']),
    ]),
    formula,
  };
}

// ───────────────────────── 5. 누락 보호 특약 역탐지 ─────────────────────────

interface ProtectiveClauseDef extends MissingClause {
  contractType: Exclude<ContractType, 'unknown'>;
  /** 문장 하나가 이 중 하나와 맞으면 "있음" */
  present: RegExp[];
  /** 같은 문장에 이 표현이 있으면 보호 문구가 아니라 반대 뜻(부정·배제)으로 본다 */
  negation?: RegExp;
  /** 여러 요소가 모두 있어야 "있음"인 경우(각 요소는 서로 다른 문장이어도 된다) */
  requireAll?: RegExp[][];
}

const PROTECTIVE_CLAUSES: ProtectiveClauseDef[] = [
  // ── 임대차 4종 ──
  {
    id: 'MC-LEASE-MORTGAGE',
    contractType: 'lease',
    title: '전입신고·확정일자 다음 날까지 근저당 설정 금지 특약',
    why: '대항력은 입주·전입신고 다음 날 0시에 생기므로, 잔금일 당일 근저당이 설정되면 보증금이 후순위로 밀릴 수 있습니다.',
    suggestedText: '임대인은 잔금 지급일 다음 날까지 이 주택에 근저당권 등 새로운 담보권·권리를 설정하지 아니하며, 이를 위반한 경우 임차인은 계약을 해제하고 지급한 금액 전부의 반환을 청구할 수 있다.',
    statuteIds: ['HLP-3'],
    source: '주택임대차보호법 제3조 · 국토교통부 주택임대차표준계약서 특약 예시',
    present: [
      /(근저당|저당권|담보권|새로운\s*권리|권리\s*변동)[^.\n]{0,40}(설정|변동|변경)[^.\n]{0,25}(하지\s*(않|아니)|금지|불가|못한다)/,
      /(잔금|전입|확정\s*일자)[^.\n]{0,40}(다음\s*날|익일)[^.\n]{0,40}(근저당|저당권|담보|권리)/,
    ],
  },
  {
    id: 'MC-LEASE-GUARANTEE',
    contractType: 'lease',
    title: '전세보증보험 가입 불가 시 계약 해지 및 계약금 반환 특약',
    why: '보증금반환보증 가입이 거절되면 보증금 회수 수단이 사라질 수 있어, 해지·계약금 반환 조건을 미리 정해 두는 것이 표준 권고입니다.',
    suggestedText: '임차인이 주택도시보증공사 등의 전세보증금반환보증에 가입할 수 없는 사유가 임대인 측에 있는 경우 임차인은 이 계약을 해제할 수 있으며, 임대인은 수령한 계약금 등 전액을 즉시 반환한다.',
    statuteIds: [],
    source: '국토교통부 주택임대차표준계약서 특약 예시 · 주택도시보증공사(HUG) 전세보증금반환보증 안내',
    present: [/(보증\s*보험|반환\s*보증|HUG|주택도시보증공사|보증금\s*반환\s*보증)[^\n]{0,80}(해지|해제|반환|무효)/i],
  },
  {
    id: 'MC-LEASE-REPAIR',
    contractType: 'lease',
    title: '임대인의 주요 시설 수선의무 명시',
    why: '민법 제623조는 임대인에게 사용·수익에 필요한 상태를 유지할 의무를 지우며, 보일러·배관·누수 같은 주요 설비 수선 책임을 계약서에 적어 두어야 분쟁이 줄어듭니다.',
    suggestedText: '임대인은 보일러·배관·전기·누수·구조체 등 주요 설비의 하자 및 노후로 인한 수선을 부담하고, 임차인은 전구·소모품 교체 등 통상의 간단한 수선과 임차인의 고의·과실로 인한 파손의 수선을 부담한다.',
    statuteIds: ['CIVIL-623'],
    source: '민법 제623조 · 국토교통부 주택임대차표준계약서',
    present: [
      /임대인[^.\n]{0,30}(주요\s*(설비|시설)|보일러|배관|누수|구조|대규모)[^.\n]{0,40}(수선|수리|보수|교체)/,
      /(주요\s*(설비|시설)|보일러|배관|누수|대규모\s*수선)[^.\n]{0,40}임대인[^.\n]{0,15}(부담|책임|수선|수리)/,
    ],
    negation: /(지지\s*(않|아니)|부담하지\s*(않|아니)|면제|책임이\s*없|임차인이\s*부담)/,
  },
  {
    id: 'MC-LEASE-WEAR',
    contractType: 'lease',
    title: '원상복구 시 통상적 자연마모 제외',
    why: '통상적인 사용으로 생긴 마모·노후까지 임차인에게 원상복구를 요구하면 보증금에서 과도한 공제가 생길 수 있습니다.',
    suggestedText: '임차인의 원상복구 의무에는 통상적인 사용에 따른 자연 마모·노후(경년 변화)는 포함하지 아니한다.',
    statuteIds: [],
    source: '국토교통부 주택임대차표준계약서 · 주택임대차분쟁조정 사례',
    present: [
      /(자연\s*(마모|소모|노후|훼손)|통상(적인|의)?\s*(사용|손모|마모)|경년\s*변화)[^\n]{0,40}(제외|포함하지\s*(않|아니)|부담하지\s*(않|아니)|책임지지\s*(않|아니))/,
      /(원상\s*(복구|회복))[^\n]{0,40}(제외|포함하지\s*(않|아니))[^\n]{0,10}/,
    ],
  },

  // ── 헬스장 2종 ──
  {
    id: 'MC-GYM-REFUND',
    contractType: 'gym',
    title: '중도해지 환불 기준 명시',
    why: '계속거래 소비자는 언제든 해지할 수 있고, 환급액은 실제 결제 금액 기준 이용분과 총액 10% 이내 위약금만 공제하는 것이 기준입니다. 계약서에 계산 방법이 없으면 분쟁이 생기기 쉽습니다.',
    suggestedText: '회원의 사정으로 계약을 해지하는 경우 사업자는 총 이용금액의 10%와 해지일까지 실제 이용한 일수에 해당하는 금액(실제 결제 금액 기준 일할 계산)을 공제한 잔액을 3영업일 이내에 환급한다.',
    statuteIds: ['FTC-GYM', 'DSA-32'],
    source: '소비자분쟁해결기준(공정거래위원회 고시) 체육시설업 · 방문판매법 제32조',
    present: [
      /(해지|해약|탈퇴|중도\s*해지)[^\n]{0,60}(환급|환불)[^\n]{0,60}(공제|일할|이용\s*(일수|기간|분)|10\s*%|잔액)/,
      /(환급|환불)[^\n]{0,30}(기준|금액)[^\n]{0,40}(공제|일할|이용\s*(일수|기간|분)|10\s*%)/,
    ],
    negation: /(환불|환급|반환)\s*(은|이)?\s*(불가|하지\s*(않|아니)|되지\s*(않|아니)|없)|양도만\s*가능|정가|정상가/,
  },
  {
    id: 'MC-GYM-PAUSE',
    contractType: 'gym',
    title: '휴회·양도 기준 명시',
    why: '질병·출장 등으로 이용이 어려울 때 휴회(일시정지)나 양도 조건을 알 수 없으면 소비자가 선택할 수 있는 길이 줄어듭니다.',
    suggestedText: '회원은 질병·출장·임신 등 부득이한 사유가 있는 경우 계약기간 중 ○회(총 ○일) 범위에서 휴회를 신청할 수 있고, 사업자가 정한 수수료 없이(또는 ○원 이내) 회원권을 제3자에게 양도할 수 있다.',
    statuteIds: [],
    source: '공정거래위원회 체육시설 이용 표준약관 · 한국소비자원 헬스장 이용 안내',
    present: [/(휴회|일시\s*정지|홀딩|이용\s*정지|양도)[^\n]{0,60}(가능|할\s*수\s*있|신청|기준|횟수|기간|수수료)/],
    negation: /(휴회|일시\s*정지|홀딩|양도)[^\n]{0,10}(불가|할\s*수\s*없|금지)/,
  },

  // ── 근로계약 3종 ──
  {
    id: 'MC-EMP-DELIVERY',
    contractType: 'employment',
    title: '근로계약서 서면 교부 명시',
    why: '근로기준법 제17조는 임금·근로시간·휴일·연차를 적은 서면을 근로자 요구가 없어도 교부하도록 정하고 있습니다.',
    suggestedText: '사용자는 이 계약을 체결한 즉시 계약서 1부를 근로자에게 교부하며, 근로조건이 변경되는 경우에도 변경된 내용을 서면으로 교부한다.',
    statuteIds: ['LSA-17'],
    source: '근로기준법 제17조 · 고용노동부 표준근로계약서',
    present: [/(계약서|서면|사본)[^\n]{0,40}(교부|전달|발급|제공|지급)/],
    negation: /(교부|전달|발급|제공)[^\n]{0,8}(하지\s*(않|아니)|불가|않는다|없)|요구할\s*수\s*없|회사가\s*보관/,
  },
  {
    id: 'MC-EMP-WAGE',
    contractType: 'employment',
    title: '임금 구성항목·지급일 명시',
    why: '임금의 구성항목·계산방법·지급방법은 서면으로 명시해야 하는 항목이며, 지급일이 없으면 체불 여부를 확인하기 어렵습니다.',
    suggestedText: '임금은 시급 ○○원(기본급 ○○원, 주휴수당 ○○원, 기타 수당 ○○원)으로 하고, 매월 ○일에 근로자 명의 계좌로 지급한다. 지급일이 휴일이면 전날 지급한다.',
    statuteIds: ['LSA-17'],
    source: '근로기준법 제17조 · 고용노동부 표준근로계약서',
    present: [],
    requireAll: [
      [/(구성\s*항목|기본급|시급|시간급|월급|수당|계산\s*방법)/],
      [/(지급일|매월\s*\d{1,2}\s*일|매주\s*[월화수목금토일]요일|지급\s*방법|계좌\s*(입금|이체|지급)|익월\s*\d{1,2}\s*일)/],
    ],
  },
  {
    id: 'MC-EMP-HOLIDAY',
    contractType: 'employment',
    title: '주휴일·연차유급휴가 명시',
    why: '주 15시간 이상 근무하면 유급 주휴일이 생기고, 상시 5인 이상 사업장은 연차유급휴가가 적용됩니다. 휴일·휴가는 서면 명시 항목입니다(5인 미만은 연차 적용 제외).',
    suggestedText: '1주 소정근로일을 개근한 근로자에게 주 1회 유급 주휴일(○요일)을 부여하고, 연차유급휴가는 근로기준법에서 정하는 바에 따라 부여한다.',
    statuteIds: ['LSA-17'],
    source: '근로기준법 제17조·제55조·제60조 · 고용노동부 표준근로계약서',
    present: [],
    requireAll: [[/(주휴(일|수당)?|유급\s*휴일)/], [/(연차|유급\s*휴가)/]],
    negation: /(주휴|연차|유급\s*휴가)[^\n]{0,20}(없|지급하지\s*(않|아니)|부여하지\s*(않|아니)|미지급|포함한다|포함된다)/,
  },
];

function splitSentencesLoose(text: string): string[] {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split(/\n+|(?<=[가-힣)\]」』"'][.!?。])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function sentenceMatches(sentences: string[], patterns: RegExp[], negation?: RegExp): boolean {
  return sentences.some((s) => patterns.some((re) => re.test(s)) && !(negation && negation.test(s)));
}

export function detectMissingClausesTool(input: MissingClauseInput): MissingClauseResult {
  const contractType = input.contractType;
  if (contractType === 'unknown') {
    return { contractType, checked: 0, missing: [], present: [] };
  }
  const sentences = splitSentencesLoose(input.text);
  const defs = PROTECTIVE_CLAUSES.filter((d) => d.contractType === contractType);
  const missing: MissingClause[] = [];
  const present: string[] = [];

  for (const def of defs) {
    let found = false;
    if (def.requireAll && def.requireAll.length > 0) {
      found = def.requireAll.every((group) => sentenceMatches(sentences, group, def.negation));
    } else {
      found = sentenceMatches(sentences, def.present, def.negation);
    }
    if (found) {
      present.push(def.id);
    } else {
      missing.push({
        id: def.id,
        title: def.title,
        why: def.why,
        suggestedText: def.suggestedText,
        statuteIds: registered(def.statuteIds),
        source: def.source,
      });
    }
  }

  return { contractType, checked: defs.length, missing, present };
}
