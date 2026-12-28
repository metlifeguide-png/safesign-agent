// SafeSign Agent — 실시간 조건 분기 스위치 바
// 값이 바뀔 때마다 onChangeContext로 새 조건을 올려 보내고, 부모가 즉시 재분석한다.
import { useEffect, useId, useRef, useState } from 'react';
import { LEGAL_PARAMS } from '../agent/legalDb';
import type { ContractContext, ContractType, ResolvedContext } from '../agent/types';

interface ConditionSwitchesProps {
  contractType: ContractType;
  context: ContractContext;
  resolved: ResolvedContext;
  onChangeContext: (next: ContractContext) => void;
}

interface Option<T extends string | number> { value: T; label: string }

function Segmented<T extends string | number>({ legend, name, value, options, onChange, wide }: {
  legend: string; name: string; value: T; options: Option<T>[]; onChange: (v: T) => void; wide?: boolean;
}) {
  return (
    <fieldset className={wide ? 'segmented segmented--wide' : 'segmented'}>
      <legend>{legend}</legend>
      <div className="segmented-options">
        {options.map((o) => (
          <label key={String(o.value)}>
            <input type="radio" name={name} checked={value === o.value} onChange={() => onChange(o.value)} />
            {o.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function NumberField({ id, label, value, onCommit, step = 1, min = 0, max, suffix }: {
  id: string; label: string; value: number | undefined; onCommit: (v: number | undefined) => void;
  step?: number; min?: number; max?: number; suffix?: string;
}) {
  const [draft, setDraft] = useState(value === undefined ? '' : String(value));
  // 외부 값이 바뀐 경우에만 동기화 ('3.' 입력 중 소수점이 지워지지 않도록 같은 수면 유지)
  useEffect(() => {
    setDraft((d) => (value === undefined ? (d.trim() === '' ? d : '') : Number(d) === value && d.trim() !== '' ? d : String(value)));
  }, [value]);
  const commit = (raw: string) => {
    setDraft(raw);
    if (raw.trim() === '') return onCommit(undefined);
    const n = Number(raw);
    if (Number.isFinite(n) && n >= min && (max === undefined || n <= max)) onCommit(n);
  };
  return (
    <div className="field">
      <label htmlFor={id}>{label}{suffix && <span className="hint"> ({suffix})</span>}</label>
      <input id={id} type="number" inputMode="decimal" value={draft} step={step} min={min} max={max}
        onChange={(e) => commit(e.target.value)} />
    </div>
  );
}

const won = (n: number) => `${n.toLocaleString('ko-KR')}원`;

const STEP_TITLE = (
  <><span className="step-badge" aria-hidden="true">2</span><span className="sr-only">2단계 </span>내 조건 맞추기</>
);

export function ConditionSwitches({ contractType, context, resolved, onChangeContext }: ConditionSwitchesProps) {
  const uid = useId();
  const rate = LEGAL_PARAMS.bokBaseRate;
  const wage26 = LEGAL_PARAMS.minWage2026.value;
  const wage27 = LEGAL_PARAMS.minWage2027.value;
  // '5인 미만'으로 갔다가 돌아올 때 원래 인원수(예: 6인)를 복원하기 위한 마지막 5인 이상 값
  const lastFivePlusCount = useRef<number | undefined>(undefined);
  const currentCount = resolved.employment.employeeCount;
  if (currentCount !== undefined && currentCount >= 5) lastFivePlusCount.current = currentCount;

  if (contractType === 'unknown') {
    return (
      <section className="panel no-print" aria-labelledby={`${uid}-t`}>
        <h2 id={`${uid}-t`} className="panel-title">{STEP_TITLE}</h2>
        <p className="hint">계약 유형을 판별하면 해당 계약에 맞는 조건 스위치가 나타납니다.</p>
      </section>
    );
  }

  const setLease = (patch: Partial<NonNullable<ContractContext['lease']>>) =>
    onChangeContext({ ...context, lease: { ...context.lease, ...patch } });
  const setGym = (patch: NonNullable<ContractContext['gym']>) =>
    onChangeContext({ ...context, gym: { ...context.gym, ...patch } });
  const setEmp = (patch: Partial<NonNullable<ContractContext['employment']>>) =>
    onChangeContext({ ...context, employment: { ...context.employment, ...patch } });

  const { lease, gym, employment } = resolved;
  const conversion = lease.conversion;
  const headcount = employment.employeeCount;
  const probation = employment.probation;
  const under5 = headcount !== undefined && headcount < 5;
  // 도구(calcWageFloor)와 같은 우선순위: 수습 정보의 계약기간 → 근로계약 기간
  const probationMonths = probation?.contractMonths ?? employment.contractMonths;

  return (
    <section className="panel no-print" aria-labelledby={`${uid}-t`}>
      <h2 id={`${uid}-t`} className="panel-title">{STEP_TITLE}</h2>
      <p className="hint">조건을 바꾸면 예상 손실과 적용 법령이 바로 다시 계산돼요.</p>

      <div className="switch-bar" style={{ marginTop: 16 }}>
        {contractType === 'lease' && (
          <>
            <Segmented wide legend="계약 단계" name={`${uid}-stage`} value={lease.stage}
              options={[
                { value: 'new', label: '신규 계약' },
                { value: 'renewal', label: '갱신요구권·증액' },
                { value: 'mutual_renewal', label: '합의 재계약(5% 제외)' },
              ]}
              onChange={(v) => setLease({ stage: v })} />
            <Segmented legend="보증금→월세 전환" name={`${uid}-conv`} value={conversion ? 'yes' : 'no'}
              options={[{ value: 'yes', label: '있음' }, { value: 'no', label: '없음' }]}
              onChange={(v) => setLease({
                conversion: v === 'yes' ? (conversion ?? { convertedDeposit: 0, addedMonthlyRent: 0 }) : undefined,
              })} />
            {conversion && (
              <>
                <NumberField id={`${uid}-cd`} label="월세로 돌린 보증금" suffix="원" step={1000000}
                  value={conversion.convertedDeposit}
                  onCommit={(v) => setLease({ conversion: { ...conversion, convertedDeposit: v ?? 0 } })} />
                <NumberField id={`${uid}-cr`} label="전환으로 늘어난 월세" suffix="원" step={10000}
                  value={conversion.addedMonthlyRent}
                  onCommit={(v) => setLease({ conversion: { ...conversion, addedMonthlyRent: v ?? 0 } })} />
              </>
            )}
            <div className="field">
              <NumberField id={`${uid}-rate`} label="한국은행 기준금리" suffix="%" step={0.25} max={20}
                value={resolved.baseRate}
                onCommit={(v) => onChangeContext({ ...context, baseRate: v ?? rate.value })} />
              <span className="hint">출처: 한국은행 {rate.asOf} 기준 <span className="pct">{rate.value}%</span></span>
            </div>
            <div className="field">
              <label htmlFor={`${uid}-end`}>계약 만기일</label>
              <input id={`${uid}-end`} type="date" value={lease.endDate ?? ''}
                onChange={(e) => setLease({ endDate: e.target.value || undefined })} />
            </div>
          </>
        )}

        {contractType === 'gym' && (
          <>
            <Segmented legend="약관 성격" name={`${uid}-terms`} value={gym.isBusinessTerms === false ? 'individual' : 'business'}
              options={[{ value: 'business', label: '사업자 약관(약관법)' }, { value: 'individual', label: '개별 합의' }]}
              onChange={(v) => setGym({ isBusinessTerms: v === 'business' })} />
            <NumberField id={`${uid}-months`} label="계약 개월 수" suffix="개월" min={1} max={120}
              value={gym.contractMonths} onCommit={(v) => setGym({ contractMonths: v })} />
            <NumberField id={`${uid}-total`} label="총 결제금액" suffix="원" step={10000}
              value={gym.totalPrice} onCommit={(v) => setGym({ totalPrice: v })} />
            <Segmented legend="환불 시 정가 기준 공제" name={`${uid}-list`} value={gym.deductAtListPrice ? 'yes' : 'no'}
              options={[{ value: 'yes', label: '정가 공제 있음' }, { value: 'no', label: '없음' }]}
              onChange={(v) => setGym({ deductAtListPrice: v === 'yes' })} />
          </>
        )}

        {contractType === 'employment' && (
          <>
            <div className="field">
              <Segmented legend="상시 근로자 수" name={`${uid}-hc`}
                value={under5 ? 'under5' : 'over5'}
                options={[{ value: 'over5', label: '상시 5인 이상' }, { value: 'under5', label: '5인 미만' }]}
                onChange={(v) => setEmp({
                  employeeCount: v === 'under5'
                    ? (under5 ? headcount : 4)
                    : (headcount !== undefined && headcount >= 5 ? headcount : lastFivePlusCount.current ?? 5),
                })} />
              {under5 && (
                <span className="hint">제56조(가산수당)만 제외 · 최저임금·서면교부(제17조)·주휴수당(제55조)은 그대로 적용</span>
              )}
            </div>
            <div className="field">
              <Segmented legend="근무 연도" name={`${uid}-year`} value={employment.workYear}
                options={[
                  { value: 2026, label: `2026년(${won(wage26)})` },
                  { value: 2027, label: `2027년(${won(wage27)})` },
                ]}
                onChange={(v) => setEmp({ workYear: v })} />
              <span className="hint">2027년 최저임금: 고용노동부 고시 제2026-60호</span>
            </div>
            <Segmented legend="수습 3개월 감액" name={`${uid}-prob`} value={probation?.applied ? 'yes' : 'no'}
              options={[{ value: 'yes', label: '적용' }, { value: 'no', label: '미적용' }]}
              onChange={(v) => setEmp({ probation: { ...probation, applied: v === 'yes' } })} />
            {probation?.applied && (
              <>
                {/* 수습 감액 3중 요건: 1년 이상 계약 · 수습 3개월 이내 · 단순노무직 제외 */}
                <NumberField id={`${uid}-ecm`} label="근로계약 기간" suffix="개월 · 12개월 이상이어야 감액 가능" min={1} max={120}
                  value={probationMonths}
                  onCommit={(v) => setEmp({ contractMonths: v, probation: { ...probation, applied: true, contractMonths: v } })} />
                <Segmented legend="단순노무직 해당 여부" name={`${uid}-simple`} value={probation.simpleLabor ? 'yes' : 'no'}
                  options={[{ value: 'no', label: '해당 없음' }, { value: 'yes', label: '단순노무직(감액 불가)' }]}
                  onChange={(v) => setEmp({ probation: { ...probation, applied: true, simpleLabor: v === 'yes' } })} />
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}

export default ConditionSwitches;
