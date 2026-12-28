// SafeSign Agent — 시간축 손실 시뮬레이터 (헬스장 · 임대차 · 근로계약)
// 숫자는 report.toolRuns의 결정론적 도구 결과만 읽는다. 차트는 순수 SVG(viewBox 반응형)로 그린다.
import { useId, type ReactNode } from 'react';
import { LEGAL_PARAMS } from '../agent/legalDb';
import type { AgentReport, GymCurvePoint, GymRefundResult, RentCapResult, ToolName, ToolRun, WageFloorResult } from '../agent/types';

interface LossSimulatorProps {
  report: AgentReport;
  gymUsedMonths: number;
  onChangeGymUsedMonths: (m: number) => void;
}

const won = (n: number) => `${Math.round(n).toLocaleString('ko-KR')}원`;
const tick = (n: number) => (n >= 10000 ? `${Math.round(n / 10000).toLocaleString('ko-KR')}만` : Math.round(n).toLocaleString('ko-KR'));
const findRun = (runs: ToolRun[], tool: ToolName) => runs.find((r) => r.tool === tool);
const doneOutput = <T,>(run?: ToolRun) => (run?.status === 'done' ? (run.output as T) : undefined);

// ───────── 차트 공통 ─────────
const W = 640;
const H = 260;
const PAD = { l: 60, r: 16, t: 16, b: 36 };
const PLOT_W = W - PAD.l - PAD.r;
const PLOT_H = H - PAD.t - PAD.b;
const SVG_STYLE = { width: '100%', height: 'auto', display: 'block' } as const;
const AXIS_TEXT = { fontSize: 12, fill: 'var(--muted)' } as const;

function YAxis({ max }: { max: number }) {
  return (
    <g aria-hidden="true">
      {[0, 0.5, 1].map((r) => {
        const y = PAD.t + PLOT_H - r * PLOT_H;
        return (
          <g key={r}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y} y2={y} style={{ stroke: 'var(--border)' }} />
            <text x={PAD.l - 8} y={y + 4} textAnchor="end" style={AXIS_TEXT}>{tick(max * r)}</text>
          </g>
        );
      })}
    </g>
  );
}

function XLabels({ months, x }: { months: number[]; x: (m: number) => number }) {
  const every = Math.max(1, Math.ceil(months.length / 12));
  const last = months.length - 1;
  // 마지막 라벨과 간격이 every보다 좁은 라벨은 생략 (예: 24개월 → 1,3,…,21,24 — 23·24 겹침 방지)
  return (
    <g aria-hidden="true">
      {months.filter((_, i) => i === last || (i % every === 0 && last - i >= every)).map((m) => (
        <text key={m} x={x(m)} y={H - 12} textAnchor="middle" style={AXIS_TEXT}>{m}월</text>
      ))}
    </g>
  );
}

function Legend({ items }: { items: { color: string; label: string }[] }) {
  return (
    <p className="hint" aria-hidden="true" style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 16px' }}>
      {items.map((it) => (
        <span key={it.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 12, height: 12, borderRadius: 2, background: it.color }} />
          {it.label}
        </span>
      ))}
    </p>
  );
}

function GymChart({ curve, current }: { curve: GymCurvePoint[]; current: number }) {
  const id = useId();
  const n = curve.length;
  const first = curve[0]?.month ?? 0; // 곡선은 0개월(이용 개시 전 해지)부터 시작한다
  const lastMonth = curve[n - 1]?.month ?? first;
  const max = Math.max(1, ...curve.map((p) => Math.max(p.legalRefund, p.contractRefund)));
  const x = (m: number) => PAD.l + (lastMonth <= first ? PLOT_W / 2 : ((m - first) / (lastMonth - first)) * PLOT_W);
  const y = (v: number) => PAD.t + PLOT_H - (Math.max(0, v) / max) * PLOT_H;
  const legal = curve.map((p) => `${x(p.month)},${y(p.legalRefund)}`).join(' ');
  const contract = curve.map((p) => `${x(p.month)},${y(p.contractRefund)}`).join(' ');
  const area = `${legal} ${[...curve].reverse().map((p) => `${x(p.month)},${y(p.contractRefund)}`).join(' ')}`;
  const cur = curve.find((p) => p.month === current);
  const maxLoss = curve.reduce((a, p) => (p.loss > a.loss ? p : a), curve[0]);

  return (
    <figure style={{ margin: 0 }}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-labelledby={`${id}-t ${id}-d`} style={SVG_STYLE}>
        <title id={`${id}-t`}>해지 시점별 환불액 비교</title>
        <desc id={`${id}-d`}>
          {`${first}~${lastMonth}개월 해지 시 공정위 기준 환불액과 약관 기준 환불액. 손실 차액이 가장 큰 시점은 ${maxLoss?.month ?? 0}개월, ${won(maxLoss?.loss ?? 0)}.`}
        </desc>
        <YAxis max={max} />
        <polygon points={area} style={{ fill: 'var(--danger-bg)', stroke: 'none' }} />
        <polyline points={legal} style={{ fill: 'none', stroke: 'var(--safe)', strokeWidth: 3 }} />
        <polyline points={contract} style={{ fill: 'none', stroke: 'var(--danger)', strokeWidth: 3 }} />
        {cur && (
          <g aria-hidden="true">
            <line x1={x(cur.month)} x2={x(cur.month)} y1={PAD.t} y2={PAD.t + PLOT_H} style={{ stroke: 'var(--primary)', strokeDasharray: '4 4' }} />
            <circle cx={x(cur.month)} cy={y(cur.legalRefund)} r={5} style={{ fill: 'var(--safe)' }} />
            <circle cx={x(cur.month)} cy={y(cur.contractRefund)} r={5} style={{ fill: 'var(--danger)' }} />
          </g>
        )}
        <XLabels months={curve.map((p) => p.month)} x={x} />
      </svg>
      <Legend items={[
        { color: 'var(--safe)', label: '공정위 기준 환불선' },
        { color: 'var(--danger)', label: '약관(독소조항) 환불선' },
        { color: 'var(--danger-bg)', label: '손실 면적' },
      ]} />
    </figure>
  );
}

function CumulativeBars({ title, data, color }: { title: string; data: { month: number; value: number }[]; color: string }) {
  const id = useId();
  const n = data.length;
  const max = Math.max(1, ...data.map((d) => d.value));
  const slot = PLOT_W / Math.max(1, n);
  const bw = Math.max(2, slot * 0.7);
  const x = (m: number) => PAD.l + (m - 0.5) * slot;
  const last = data[n - 1];

  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-labelledby={`${id}-t ${id}-d`} style={SVG_STYLE}>
      <title id={`${id}-t`}>{title}</title>
      <desc id={`${id}-d`}>{last ? `${n}개월 누적 ${won(last.value)}` : '표시할 손실이 없습니다'}</desc>
      <YAxis max={max} />
      {data.map((d) => {
        const h = (Math.max(0, d.value) / max) * PLOT_H;
        return <rect key={d.month} x={x(d.month) - bw / 2} y={PAD.t + PLOT_H - h} width={bw} height={h} rx={2} style={{ fill: color }} />;
      })}
      <XLabels months={data.map((d) => d.month)} x={x} />
    </svg>
  );
}

// ───────── 공통 표시 ─────────
type Tone = 'danger' | 'safe' | 'primary';

function Stat({ label, value, tone }: { label: string; value: string; tone?: Tone }) {
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      <strong className="amount" style={{ fontSize: 26, fontWeight: 800, lineHeight: 1.2, color: tone ? `var(--${tone})` : undefined }}>{value}</strong>
    </div>
  );
}

function Stats({ children }: { children: ReactNode }) {
  return <div className="switch-bar" aria-live="polite">{children}</div>;
}

function Badge({ tone, children }: { tone: 'high' | 'medium' | 'low'; children: ReactNode }) {
  return <span className={`sev sev-${tone}`}>{children}</span>;
}

function SkipNote({ reason }: { reason?: string }) {
  return <p className="note" role="note">계산 도구가 실행되지 않았습니다{reason ? ` — ${reason}` : ''}</p>;
}

// ───────── 계약 유형별 ─────────
function GymSim({ report, gymUsedMonths, onChangeGymUsedMonths }: LossSimulatorProps) {
  const id = useId();
  const run = findRun(report.toolRuns, 'calcGymRefund');
  const gym = doneOutput<GymRefundResult>(run);
  if (!gym || gym.curve.length === 0) return <SkipNote reason={run?.skipReason} />;

  const total = Math.max(1, report.context.gym.contractMonths ?? gym.curve.length);
  const month = Math.min(total, Math.max(0, Math.round(gymUsedMonths)));
  const p = gym.curve.find((c) => c.month === month);
  const legal = p?.legalRefund ?? gym.legalRefund;
  const contract = p?.contractRefund ?? gym.contractRefund;
  const loss = p?.loss ?? gym.lossAtNow;

  return (
    <div className="stack">
      <div className="field">
        <label htmlFor={`${id}-m`}>
          중도해지 시점: {month === 0 ? '이용 개시 전 해지' : <><span className="num">{month}</span>개월 이용 후</>} (총 {total}개월)
        </label>
        <input id={`${id}-m`} type="range" min={0} max={total} step={1} value={month}
          aria-valuetext={month === 0 ? '이용 개시 전 해지' : `${month}개월`} style={{ width: '100%', minHeight: 44, accentColor: 'var(--primary)' }}
          onChange={(e) => onChangeGymUsedMonths(Number(e.target.value))} />
      </div>
      <Stats>
        <Stat label="공정위 기준 환불액" value={won(legal)} tone="safe" />
        <Stat label="약관(독소조항) 환불액" value={won(contract)} tone="danger" />
        <Stat label="예상 손실 차액" value={won(loss)} tone={loss > 0 ? 'danger' : 'safe'} />
      </Stats>
      <GymChart curve={gym.curve} current={month} />
      <p className="hint">
        법정 위약금 상한 <span className="pct">{gym.legalPenaltyPct}%</span> · 최대 손실 {gym.maxLossMonth}개월 시점 <span className="amount">{won(gym.maxLoss)}</span> · {gym.continuityNote}
      </p>
    </div>
  );
}

const NEW_LEASE_BADGE = '신규 계약은 주임법 제7조·제7조의2 강제 대상 아님 (도구 스킵됨)';
const MUTUAL_LEASE_BADGE = '합의 재계약은 주임법 제7조 5% 상한 강제 대상 제외 (대법원 2002다23482)';

/** 계산에 들어간 입력값을 한 줄로 보여 준다 (숫자의 출처를 드러내 "마술 숫자" 느낌 제거) */
function LeaseBasis({ report }: { report: AgentReport }) {
  const { lease, baseRate } = report.context;
  const bok = LEGAL_PARAMS.bokBaseRate;
  const amount = (n?: number) => (n === undefined ? '미확인' : won(n));
  const conv = lease.conversion;
  return (
    <p className="hint">
      산출 근거: 기존 보증금 <span className="amount">{amount(lease.oldDeposit)}</span>
      {' · '}신규 보증금 <span className="amount">{amount(lease.newDeposit)}</span>
      {' · '}전환액 {conv
        ? <><span className="amount">{won(conv.convertedDeposit)}</span>(월세 +<span className="amount">{won(conv.addedMonthlyRent)}</span>)</>
        : '없음'}
      {' · '}기준금리 <span className="pct">{baseRate}%</span>
      {' '}(한국은행 {bok.asOf ?? '기준일 미상'} 기준 <span className="pct">{bok.value}%</span>{baseRate !== bok.value ? ' — 사용자 조정값 적용' : ''})
    </p>
  );
}

function LeaseSim({ report }: { report: AgentReport }) {
  const run = findRun(report.toolRuns, 'calcRentCap');
  const rent = doneOutput<RentCapResult>(run);
  const stage = report.context.lease.stage;
  const isNew = stage === 'new';
  const isMutual = stage === 'mutual_renewal';

  if (!rent) {
    return (
      <div className="stack">
        <LeaseBasis report={report} />
        {isNew && <p><Badge tone="low">{NEW_LEASE_BADGE}</Badge></p>}
        {isMutual && <p><Badge tone="low">{MUTUAL_LEASE_BADGE}</Badge></p>}
        {!isNew && !isMutual && <SkipNote reason={run?.skipReason} />}
        <Stats>
          <Stat label="월 초과 납부액" value={won(0)} tone="safe" />
          <Stat label="24개월 누적 손실" value={won(0)} tone="safe" />
        </Stats>
        {(isNew || isMutual) && <p className="hint">‘갱신요구권·증액’으로 바꾸면 5% 증액 상한과 전환율 상한 계산이 다시 켜집니다.</p>}
      </div>
    );
  }

  return (
    <div className="stack">
      <LeaseBasis report={report} />
      <p><Badge tone="high">갱신요구권·증액 — 5% 상한·전환율 상한 계산 적용</Badge></p>
      <Stats>
        <Stat label="월 초과 납부액" value={won(rent.overpayMonthly)} tone={rent.overpayMonthly > 0 ? 'danger' : 'safe'} />
        <Stat label={`${rent.horizonMonths}개월 누적 손실`} value={won(rent.cumulativeLoss)} tone={rent.cumulativeLoss > 0 ? 'danger' : 'safe'} />
        <Stat label="보증금 상한 초과분" value={won(rent.depositExcess)} tone={rent.depositExcess > 0 ? 'danger' : 'safe'} />
      </Stats>
      <CumulativeBars title="월별 누적 초과 납부액" color="var(--danger)"
        data={rent.monthly.map((m) => ({ month: m.month, value: m.cumulative }))} />
      <p className="hint">
        증액 상한 <span className="pct">{rent.capPct}%</span> · 허용 보증금 <span className="amount">{won(rent.allowedDeposit)}</span>
        {rent.conversion?.applicable && <> · 전환율 상한 <span className="pct">{rent.conversion.capRatePct}%</span> (법정 최대 월 <span className="amount">{won(rent.conversion.legalMaxMonthly)}</span>)</>}
      </p>
    </div>
  );
}

function WageSim({ report }: { report: AgentReport }) {
  const run = findRun(report.toolRuns, 'calcWageFloor');
  const wage = doneOutput<WageFloorResult>(run);
  if (!wage) return <SkipNote reason={run?.skipReason} />;

  const ot = wage.overtimeCheck;
  const otBadge = ot.status === 'applied'
    ? <Badge tone="high">제56조 가산수당 적용 (+{ot.premiumPct}%)</Badge>
    : ot.status === 'skipped'
      ? <Badge tone="medium">제56조 가산수당 적용 제외(스킵)</Badge>
      : <Badge tone="medium">상시 근로자 수 미확인 — 제56조 판단 보류</Badge>;
  const bars = Array.from({ length: 12 }, (_, i) => ({ month: i + 1, value: wage.shortfallMonthly * (i + 1) }));

  return (
    <div className="stack">
      <p style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {wage.belowMinimum
          ? <Badge tone="high">{wage.workYear}년 최저임금 미달</Badge>
          : <Badge tone="low">{wage.workYear}년 최저임금 이상</Badge>}
        {otBadge}
      </p>
      <p className="hint">{ot.reason}</p>
      <Stats>
        <Stat label="시급 차액" value={won(wage.shortfallHourly)} tone={wage.belowMinimum ? 'danger' : 'safe'} />
        <Stat label={`월 차액 (${wage.monthlyPaidHours}h 기준)`} value={won(wage.shortfallMonthly)} tone={wage.belowMinimum ? 'danger' : 'safe'} />
        <Stat label="연(12개월) 누적 차액" value={won(wage.shortfallAnnual)} tone={wage.belowMinimum ? 'danger' : 'safe'} />
      </Stats>
      {wage.belowMinimum && <CumulativeBars title="12개월 누적 임금 부족액" color="var(--warn)" data={bars} />}
      <p className="hint">
        적용 최저시급 <span className="amount">{won(wage.applicableMinHourly)}</span> · 실효 시급 <span className="amount">{won(wage.effectiveHourly)}</span>
        {wage.probation.requested && <> · 수습 감액: {wage.probation.reason}</>}
      </p>
    </div>
  );
}

const SUBTITLE: Record<AgentReport['context']['contractType'], string> = {
  gym: '헬스장 중도해지 시점별 환불 손실',
  lease: '임대료 증액·월세 전환 누적 손실',
  employment: '최저임금 미달 누적 차액',
  unknown: '계약 유형 미확인',
};

export function LossSimulator(props: LossSimulatorProps) {
  const id = useId();
  const type = props.report.context.contractType;

  return (
    <section className="panel" aria-labelledby={`${id}-t`}>
      <h2 id={`${id}-t`} className="panel-title">
        <span className="step-badge" aria-hidden="true">3</span><span className="sr-only">3단계 </span>예상 손실 한눈에 · {SUBTITLE[type]}
      </h2>
      {type === 'gym' && <GymSim {...props} />}
      {type === 'lease' && <LeaseSim report={props.report} />}
      {type === 'employment' && <WageSim report={props.report} />}
      {type === 'unknown' && <p className="hint">계약 유형을 판별하면 해당 계약의 손실 시뮬레이션이 나타납니다.</p>}
    </section>
  );
}

export default LossSimulator;
