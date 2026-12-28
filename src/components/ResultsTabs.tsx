// SafeSign Agent — 결과 탭 4종 (Redline · 실행 키트 · 보안 검사기 · Trace/Critic)
// WAI-ARIA 탭 패턴: role=tablist/tab/tabpanel, aria-selected, ←/→/↑/↓/Home/End 이동, 로빙 tabindex.
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { PUBLIC_CONTACT_LIST, STATUTE_MAP } from '../agent/legalDb';
import { RECORDED_LLM_RUN } from '../agent/samples';
import type {
  AgentReport, CalendarDeadlineResult, Clause, CriticRevision, CriticRound, GymRefundResult, PiiType, RentCapResult, RiskFinding,
  Severity, ToolName, TraceStatus, TraceStep, WageFloorResult,
} from '../agent/types';

interface ResultsTabsProps {
  report: AgentReport;
}

const TABS = [
  { id: 'redline', label: '위험 조항 · Redline' },
  { id: 'kit', label: '협상 · 캘린더 키트' },
  { id: 'security', label: '보안 검사기 (PII·인젝션)' },
  { id: 'trace', label: 'Agent Trace · Critic' },
] as const;
type TabId = (typeof TABS)[number]['id'];

const SEV_LABEL: Record<Severity, string> = { high: '위험 · 수정 권장', medium: '주의 · 확인 필요', low: '참고' };
const PII_LABEL: Record<PiiType, string> = {
  rrn: '주민등록번호', phone: '전화번호', account: '계좌번호', email: '이메일', address: '주소', name: '이름',
};
const STATUS_LABEL: Record<TraceStatus, string> = {
  done: '완료', skipped: '스킵', blocked: '차단·격리', rejected: '반려', retry: '재실행', approved: '승인', fallback: '폴백', error: '오류',
};
const STATUS_TONE: Record<TraceStatus, Severity> = {
  done: 'low', approved: 'low', skipped: 'medium', retry: 'medium', fallback: 'medium', blocked: 'high', rejected: 'high', error: 'high',
};

const ROW = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 } as const;
const GRID = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 } as const;
const SUMMARY = { cursor: 'pointer', padding: '10px 0', fontWeight: 600 } as const;

const json = (v: unknown) => JSON.stringify(v, null, 2);

function downloadText(filename: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// ───────── 작은 부품 ─────────
function Badge({ tone, children }: { tone: Severity; children: ReactNode }) {
  return <span className={`sev sev-${tone}`}>{children}</span>;
}

function CopyButton({ text, label = '복사' }: { text: string; label?: string }) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState('ok');
    } catch {
      setState('fail');
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), 2000);
  };
  return (
    <>
      <button type="button" className="btn" onClick={copy}>
        {state === 'ok' ? '복사 완료 ✓' : state === 'fail' ? '복사 실패 — 직접 선택해 주세요' : label}
      </button>
      <span className="sr-only" role="status">{state === 'ok' ? '클립보드에 복사했습니다' : ''}</span>
    </>
  );
}

/** 다운로드 버튼 — 클릭 후 2초간 '다운로드 완료 ✓' 인라인 피드백 */
function DownloadButton({ label, onDownload, disabled, primary }: {
  label: string; onDownload: () => void; disabled?: boolean; primary?: boolean;
}) {
  const [done, setDone] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const click = () => {
    onDownload();
    setDone(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setDone(false), 2000);
  };
  return (
    <>
      <button type="button" className={primary ? 'btn btn-primary' : 'btn'} disabled={disabled} onClick={click}>
        {done ? '다운로드 완료 ✓' : label}
      </button>
      <span className="sr-only" role="status">{done ? `${label}를 시작했습니다` : ''}</span>
    </>
  );
}

function Kpi({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="note">
      <div className="hint">{label}</div>
      <strong className="num" style={{ fontSize: 20 }}>{value}</strong>
      {sub && <div className="hint">{sub}</div>}
    </div>
  );
}

/** 원본 조항(위) ↓ 표준계약서 권장 수정안(아래) 상하 분리 비교 — 단어 교차 Diff보다 읽기 쉽다 */
function RedlineCompare({ original, revised }: { original: string; revised?: string }) {
  return (
    <div className="redline-compare">
      <div className="redline-block redline-original">
        <span className="field-label">✕ 지금 계약서 (불리할 수 있는 문구)</span>
        <p>{original}</p>
      </div>
      {revised !== undefined && (
        <>
          <span className="redline-arrow" aria-hidden="true">↓</span>
          <div className="redline-block redline-revised">
            <span className="field-label">✓ 표준계약서 참고 수정안 (검토용)</span>
            <p>{revised}</p>
          </div>
        </>
      )}
    </div>
  );
}

const ARTICLE_IN_TEXT = /제\s*\d+\s*조(?:\s*의\s*\d+)?/;

/** 카드 제목용 실제 조문 번호: 분할된 조항의 heading → 본문 속 '제N조' → 항목 순번 */
function clauseLabel(f: RiskFinding, clauses: Clause[]): string {
  const heading = clauses.find((c) => c.index === f.clauseIndex)?.heading;
  if (heading) return heading;
  const m = ARTICLE_IN_TEXT.exec(f.clauseText);
  return m ? m[0].replace(/\s+/g, '') : `${f.clauseIndex}번째 항목`;
}

/** BM25 RAG 검색 점수 상위 법령 배지 (DB 등록 조문만) */
function RetrievalBadges({ f }: { f: RiskFinding }) {
  const top = [...f.retrieval]
    .sort((a, b) => b.score - a.score)
    .flatMap((h) => { const s = STATUTE_MAP[h.id]; return s ? [{ h, s }] : []; })
    .slice(0, 3);
  if (top.length === 0) return null;
  return (
    <p style={ROW}>
      <span className="hint">BM25 검색 상위 법령</span>
      {top.map(({ h, s }) => (
        <Badge key={h.id} tone="low">{s.law} {s.article} · <span className="num">{h.score.toFixed(2)}</span></Badge>
      ))}
    </p>
  );
}

const UNKNOWN_TITLE = '현재 지원하지 않는 계약서 유형이에요';
const UNKNOWN_BODY = "지금은 주택 임대차 · 헬스장 계속거래 · 근로계약서 3종만 자동 점검할 수 있어요. 안전하다는 뜻이 아니니 원문을 직접 확인하거나, 왼쪽 '계약 유형'에서 해당하는 계약 종류를 직접 선택해 주세요.";

function StatuteList({ ids }: { ids: string[] }) {
  if (ids.length === 0) return null;
  return (
    <ul style={{ margin: 0, paddingLeft: 20 }}>
      {ids.map((id) => {
        const s = STATUTE_MAP[id];
        if (!s) return <li key={id}><code>{id}</code> — 법령 DB 미등록</li>;
        return (
          <li key={id}>
            <code>{id}</code> {s.law} {s.article} ({s.title}) — {s.summary}
            {s.exceptions.length > 0 && <div className="hint">예외·적용 조건: {s.exceptions.join(' / ')}</div>}
          </li>
        );
      })}
    </ul>
  );
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const heading = <h3 className="panel-title" style={{ marginBottom: 0 }}>{title}</h3>;
  return (
    <section className="stack" style={{ gap: 12 }}>
      {action ? <div className="section-head">{heading}{action}</div> : heading}
      {children}
    </section>
  );
}

// ───────── 한눈에 보는 계약 진단 배너 ─────────
type VerdictTone = 'danger' | 'warn' | 'safe' | 'neutral';
interface Verdict { tone: VerdictTone; pill: string; title: string; desc: string }

const won = (n: number) => `${Math.round(n).toLocaleString('ko-KR')}원`;
const toolOutput = <T,>(report: AgentReport, tool: ToolName) => {
  const r = report.toolRuns.find((x) => x.tool === tool);
  return r?.status === 'done' ? (r.output as T) : undefined;
};

/** 결정론적 계산 도구 결과만으로 '얼마 손해인지' 한 문장을 만든다 (숫자는 AI가 아니라 코드가 계산) */
function lossHeadline(report: AgentReport): string {
  const rent = toolOutput<RentCapResult>(report, 'calcRentCap');
  // 순수 전세(월세 0원)는 누적 손실이 0이어도 보증금 상한 초과액을 보여 준다
  if (rent && rent.depositExcess > 0 && rent.cumulativeLoss > 0) {
    return `보증금이 5% 상한보다 ${won(rent.depositExcess)} 높고, 월세 전환 초과 부담이 ${rent.horizonMonths}개월 기준 최대 ${won(rent.cumulativeLoss)} 생길 수 있어요.`;
  }
  if (rent && rent.depositExcess > 0) return `보증금이 5% 상한보다 ${won(rent.depositExcess)} 높게 적혀 있어요.`;
  if (rent && rent.cumulativeLoss > 0) {
    return `이대로 서명하면 ${rent.horizonMonths}개월 기준 최대 ${won(rent.cumulativeLoss)} 추가 부담이 생길 수 있어요.`;
  }
  const gym = toolOutput<GymRefundResult>(report, 'calcGymRefund');
  if (gym && gym.maxLoss > 0) return `중도해지 시 최대 ${won(gym.maxLoss)} 환불 손실이 생길 수 있어요.`;
  const wage = toolOutput<WageFloorResult>(report, 'calcWageFloor');
  if (wage && wage.shortfallAnnual > 0) return `1년 기준 최저임금 대비 약 ${won(wage.shortfallAnnual)} 부족할 수 있어요.`;
  return '';
}

function verdictOf(report: AgentReport, high: number, medium: number, piiTotal: number): Verdict {
  const { security, missingClauses } = report;
  if (report.context.contractType === 'unknown') {
    return {
      tone: 'neutral', pill: '점검 보류', title: '점검 보류 · 지원하지 않는 계약서 유형이에요',
      desc: '현재 주택 임대차·헬스장·근로계약서만 점검할 수 있어요. 안전하다는 뜻이 아니니 원문을 직접 확인해 주세요.',
    };
  }
  if (security.injectionDetected) {
    return {
      tone: 'danger', pill: '보안 주의',
      title: `보안 주의 · AI를 속이려는 숨은 문구 ${security.quarantinedSegments.length}건을 차단했어요`,
      desc: `계약서 안에 분석을 방해하는 문구가 들어 있어 따로 격리했고, 개인정보 ${piiTotal}건도 가렸어요. ${high > 0 ? `위험 조항 ${high}건도 함께 확인하세요.` : '보안 검사기 탭에서 차단 내역을 꼭 확인하세요.'}`,
    };
  }
  if (high > 0) {
    const loss = lossHeadline(report);
    return {
      tone: 'danger', pill: '수정 권장', title: `서명 전 수정 권장 · 불리할 수 있는 위험 조항 ${high}건이 있어요`,
      desc: `${loss ? `${loss} ` : ''}아래 빨간 표시된 조항을 초록 권장안으로 수정 요청한 뒤 서명하는 것이 안전해요.`,
    };
  }
  if (medium > 0 || missingClauses.length > 0) {
    return {
      tone: 'warn', pill: '확인 권장', title: '확인 후 서명 권장 · 챙겨야 할 항목이 있어요',
      desc: `큰 위험 조항은 없지만 주의 조항 ${medium}건·빠진 보호 특약 ${missingClauses.length}건을 확인하고 특약을 넣는 편이 안전해요.`,
    };
  }
  return {
    tone: 'safe', pill: '양호', title: '주요 위험 조항 미발견 · 서명 전 금액·날짜만 한 번 더 확인하세요',
    desc: '기본 공개 법령 기준에서 크게 불리한 조항은 발견되지 않았어요. 참고 정보이므로 특약과 숫자는 직접 다시 확인해 주세요.',
  };
}

function VerdictBanner({ verdict }: { verdict: Verdict }) {
  return (
    <div className="verdict-banner" data-tone={verdict.tone} aria-live="polite">
      <span className="verdict-pill">{verdict.pill}</span>
      <h3 className="verdict-title">{verdict.title}</h3>
      <p className="verdict-desc">{verdict.desc}</p>
      <p className="verdict-hint">공개 법령 기준 참고 안내 · 개별 법률 자문 아님</p>
    </div>
  );
}

function TraceList({ steps }: { steps: TraceStep[] }) {
  return (
    <ol className="trace">
      {steps.map((s) => (
        <li key={s.seq} className="trace-item" data-status={s.status}>
          <div className="trace-head">
            <span className="num">#{s.seq}</span>
            <span>{s.agent} · {s.action}</span>
            <Badge tone={STATUS_TONE[s.status]}>{STATUS_LABEL[s.status]}</Badge>
          </div>
          <p>{s.detail}</p>
          {s.skipReason && <p className="hint">스킵 사유: {s.skipReason}</p>}
          <p className="trace-meta">{s.tool && <><code>{s.tool}</code> · </>}<span className="ms">{s.durationMs}ms</span></p>
        </li>
      ))}
    </ol>
  );
}

function CriticView({ rounds, revisions }: { rounds: CriticRound[]; revisions: CriticRevision[] }) {
  return (
    <div className="stack" style={{ gap: 12 }}>
      {rounds.map((r) => (
        <article key={r.round} className="panel">
          <div style={ROW}>
            <strong>{r.label}</strong>
            <Badge tone={r.verdict === 'APPROVED' ? 'low' : 'high'}>{r.verdict}</Badge>
            <span className="hint">초안 출처: {r.draftSource}</span>
          </div>
          {r.issues.length > 0 && (
            <ul style={{ margin: '8px 0 0', paddingLeft: 20 }}>
              {r.issues.map((i, k) => (
                <li key={k}><code>{i.kind}</code> {i.detail} — <q>{i.evidence}</q></li>
              ))}
            </ul>
          )}
          {revisions.filter((v) => v.round === r.round).map((v, k) => (
            <div key={k} className="stack" style={{ gap: 4, marginTop: 12 }}>
              <span className="hint">교정 · {v.field}{v.findingId ? ` (${v.findingId})` : ''} — {v.reason}</span>
              <p className="redline"><del>{v.before}</del></p>
              <p className="redline"><ins>{v.after}</ins></p>
            </div>
          ))}
        </article>
      ))}
    </div>
  );
}

// ───────── 탭 1: Redline ─────────
function RedlineTab({ report }: ResultsTabsProps) {
  const { scan, redlines, missingClauses } = report;
  const byId = new Map(redlines.map((r) => [r.findingId, r]));
  const unknown = report.context.contractType === 'unknown';
  // 접이식 상세(법령 근거·특약 전문) 일괄 펼치기. 값이 바뀌면 key로 <details>를 다시 그려 open을 맞추고,
  // 그 뒤에는 React가 open을 다시 건드리지 않으므로 사용자가 개별 항목을 자유롭게 여닫을 수 있다.
  const [expandAll, setExpandAll] = useState(false);
  const detailKey = expandAll ? 'open' : 'closed';
  const hasDetails = scan.findings.length > 0 || missingClauses.length > 0;
  const toggleAll = hasDetails ? (
    <button type="button" className="btn btn-sm" onClick={() => setExpandAll((v) => !v)}>
      {expandAll ? '법령 근거 모두 접기' : '법령 근거 모두 펼치기'}
    </button>
  ) : undefined;
  // 미지원 계약: 상단 판정 배너가 이미 '점검 보류'를 알리므로 빈 0건 섹션 대신 안내 카드 1개만 보여 준다.
  if (unknown) {
    return (
      <article className="panel stack" role="note" style={{ gap: 8 }}>
        <h3 className="panel-title" style={{ marginBottom: 0 }}>{UNKNOWN_TITLE}</h3>
        <p>{UNKNOWN_BODY}</p>
      </article>
    );
  }
  return (
    <div className="stack">
      <Section title={`발견된 위험 조항 ${scan.findings.length}건`} action={toggleAll}>
        {scan.findings.length === 0 && (
          <p className="hint">규칙 기준 탐지 0건(안전 보장이 아니므로 원문 확인 권장)</p>
        )}
        {scan.findings.map((f) => {
          const rl = byId.get(f.id);
          return (
            <article key={f.id} className="panel stack" style={{ gap: 10 }}>
              <div style={ROW}>
                <Badge tone={f.severity}>{SEV_LABEL[f.severity]}</Badge>
                <span className="clause-no">{clauseLabel(f, scan.clauses)}</span>
                <h4>{f.title}</h4>
              </div>
              <p>{f.explanation}</p>
              {f.conditionNote && <p className="hint">조건: {f.conditionNote}</p>}
              <RedlineCompare original={rl?.original ?? f.clauseText} revised={rl?.revised} />
              {rl && <div><CopyButton text={rl.revised} label="수정안 복사" /></div>}
              <details key={detailKey} className="detail-box" open={expandAll || undefined}>
                <summary>자세한 법령 근거 · BM25 검색 점수 보기 ({f.statuteIds.length}개 조문)</summary>
                <div className="stack detail-body" style={{ gap: 10 }}>
                  <RetrievalBadges f={f} />
                  <StatuteList ids={f.statuteIds} />
                </div>
              </details>
            </article>
          );
        })}
      </Section>

      <Section title={`조건 분기로 스킵된 규칙 ${scan.skipped.length}건`}>
        {scan.skipped.length === 0
          ? <p className="hint">현재 조건에서 적용 제외된 규칙이 없습니다.</p>
          : (
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              {scan.skipped.map((s) => (
                <li key={`${s.ruleId}-${s.clauseIndex}`}><strong>{s.title}</strong> — {s.reason}</li>
              ))}
            </ul>
          )}
      </Section>

      <Section title={`누락된 필수 보호 특약 ${missingClauses.length}건`}>
        {missingClauses.length === 0 && (
          <p className="hint">표준계약서 필수 특약이 모두 들어 있습니다.</p>
        )}
        {missingClauses.map((m) => (
          <article key={m.id} className="panel stack missing-card" style={{ gap: 8 }}>
            <div className="missing-head">
              <Badge tone="medium">빠진 특약</Badge>
              <h4>{m.title}</h4>
              <CopyButton text={m.suggestedText} label="특약 복사" />
            </div>
            <p className="hint">{m.why}</p>
            <details key={detailKey} className="detail-box" open={expandAll || undefined}>
              <summary>계약서에 바로 넣을 특약 문구 보기 (출처: {m.source})</summary>
              <div className="redline-block redline-revised detail-body">
                <p>{m.suggestedText}</p>
              </div>
            </details>
          </article>
        ))}
      </Section>
    </div>
  );
}

// ───────── 탭 2: 실행 키트 ─────────
function KitTab({ report }: ResultsTabsProps) {
  const cal = report.toolRuns.find((r) => r.tool === 'calcCalendarDeadline');
  const deadline = cal?.status === 'done' ? (cal.output as CalendarDeadlineResult) : undefined;
  const ics = report.ics;
  const holds = report.plan.filter((p) => !p.selected);
  const shortId = report.runId.slice(0, 8);

  return (
    <div className="stack">
      <Section title="상대방 협상 메시지 3톤">
        {report.negotiation.map((n) => (
          <article key={n.tone} className="panel stack" style={{ gap: 8 }}>
            <h4>{n.label}</h4>
            <pre>{n.text}</pre>
            <div><CopyButton text={n.text} label={`${n.label} 복사`} /></div>
          </article>
        ))}
      </Section>

      <Section title="계약갱신요구 기간 캘린더">
        {deadline ? (
          <>
            <div style={GRID}>
              <Kpi label="계약 만기일" value={deadline.endDate} />
              <Kpi label="갱신요구 가능 기간" value={`${deadline.windowStart} ~ ${deadline.windowEnd}`} />
              <Kpi label={`안전 알림일 (${deadline.safetyMarginDays}일 전)`} value={deadline.alertDate} />
            </div>
            {(deadline.clampedWindowStart || deadline.clampedWindowEnd) && (
              <p className="note" role="note">해당 월에 같은 날짜가 없어 그 달 말일로 맞췄습니다(말일 클램핑).</p>
            )}
            <ul style={{ margin: 0, paddingLeft: 20 }}>{deadline.explanation.map((e, i) => <li key={i}>{e}</li>)}</ul>
          </>
        ) : (
          <p className="hint">임대차 계약 만기일이 있을 때 계산됩니다.{cal?.skipReason ? ` (${cal.skipReason})` : ''}</p>
        )}
        <div style={ROW}>
          <DownloadButton primary label=".ics 캘린더 파일 다운로드" disabled={!ics}
            onDownload={() => ics && downloadText(`safesign-renewal-${shortId}.ics`, ics, 'text/calendar;charset=utf-8')} />
          <DownloadButton label="JSON 감사 로그 다운로드"
            onDownload={() => downloadText(`safesign-audit-${shortId}.json`, report.auditLog, 'application/json;charset=utf-8')} />
        </div>
      </Section>

      <Section title="한계 · 예외 조건">
        <ul style={{ margin: 0, paddingLeft: 20 }}>
          {holds.map((p) => <li key={p.tool}><code>{p.tool}</code> — {p.reason}</li>)}
          {report.llm.fallbackReason && <li>LLM 폴백: {report.llm.fallbackReason}</li>}
          <li>{report.disclaimer}</li>
        </ul>
      </Section>

      <Section title="공공 상담처">
        <div style={GRID}>
          {PUBLIC_CONTACT_LIST.map((c) => (
            <div key={c.name} className="panel">
              <strong>{c.name}</strong> <span className="num">{c.phone}</span>
              <p className="hint">{c.scope}</p>
            </div>
          ))}
        </div>
      </Section>
    </div>
  );
}

// ───────── 탭 3: 보안 검사기 ─────────
function SecurityTab({ report }: ResultsTabsProps) {
  const { security, safePayload, safePayloadJson, llm } = report;
  const counts = (Object.keys(PII_LABEL) as PiiType[]).filter((t) => security.piiCounts[t] > 0);
  return (
    <div className="stack">
      <Section title="프롬프트 인젝션 방어">
        <div style={ROW}>
          <Badge tone={security.injectionDetected ? 'high' : 'low'}>
            {security.injectionDetected ? `인젝션 의심 ${security.quarantinedSegments.length}건 격리` : '인젝션 의심 문장 없음'}
          </Badge>
          <span className="hint">숨은 제어문자 제거 <span className="count">{security.hiddenCharsRemoved}</span>개</span>
        </div>
        {security.quarantinedSegments.map((q) => (
          <article key={q.id} className="panel stack" style={{ gap: 6 }}>
            <span className="hint">{q.line}번째 줄 · 패턴 {q.patternIds.map((p) => <code key={p}>{p} </code>)}</span>
            <p className="redline"><del>{q.text}</del></p>
            <p className="hint">{q.reason} — 지시로 따르지 않고 데이터로만 다룹니다.</p>
          </article>
        ))}
      </Section>

      <Section title="로컬 PII 마스킹">
        {counts.length > 0 && (
          <p style={ROW}>{counts.map((t) => <Badge key={t} tone="medium">{PII_LABEL[t]} {security.piiCounts[t]}건</Badge>)}</p>
        )}
        {security.piiFindings.length === 0 ? <p className="hint">탐지된 개인정보가 없습니다.</p> : (
          <div style={{ overflowX: 'auto' }}>
            <table className="pii-table">
              <caption className="sr-only">PII 마스킹 결과 (원문 전체는 표시하지 않음)</caption>
              <thead>
                <tr><th scope="col">유형</th><th scope="col">토큰</th><th scope="col">미리보기</th><th scope="col">건수</th></tr>
              </thead>
              <tbody>
                {security.piiFindings.map((p) => (
                  <tr key={p.token}>
                    <td>{PII_LABEL[p.type]}</td>
                    <td><code>{p.token}</code></td>
                    <td><code>{p.preview}</code></td>
                    <td>{p.occurrences}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section title="실제 LLM 전송 JSON Payload">
        <div style={ROW}>
          <Badge tone={safePayload.privacy.containsRawPii ? 'high' : 'low'}>
            containsRawPii(전송 직전 재검사 실측): {String(safePayload.privacy.containsRawPii)}
          </Badge>
          <Badge tone="low">containsApiKey: {String(safePayload.privacy.containsApiKey)}</Badge>
          <span className="hint"><span className="num">{llm.payloadBytes.toLocaleString('ko-KR')}</span>B · 전송 {llm.calls}회 ({llm.mode === 'byok' ? `${llm.provider} ${llm.model}` : '로컬 — 외부 전송 없음'})</span>
        </div>
        {safePayload.privacy.postScanNote && <p className="hint">사후 재검사: {safePayload.privacy.postScanNote}</p>}
        <div><CopyButton text={safePayloadJson} label="Payload JSON 복사" /></div>
        <pre style={{ maxHeight: 420, overflow: 'auto' }}><code>{safePayloadJson}</code></pre>
      </Section>
    </div>
  );
}

// ───────── 탭 4: Trace · Critic ─────────
function TraceTab({ report }: ResultsTabsProps) {
  const { critic } = report;
  const replay = RECORDED_LLM_RUN;
  return (
    <div className="stack">
      <Section title="동적 실행 타임라인">
        <TraceList steps={report.trace} />
      </Section>

      <Section title={`호출된 계산 도구 ${report.toolRuns.length}개`}>
        {report.toolRuns.map((r) => (
          <details key={r.tool} className="panel" style={{ padding: '4px 16px' }}>
            <summary style={SUMMARY}>
              <code>{r.tool}</code> · {r.status === 'done' ? '실행' : '스킵'} · <span className="ms">{r.durationMs}ms</span>
            </summary>
            <div className="stack" style={{ gap: 8, paddingBottom: 12 }}>
              {r.skipReason && <p className="hint">스킵 사유: {r.skipReason}</p>}
              {r.input !== undefined && <><span className="field-label">입력</span><pre>{json(r.input)}</pre></>}
              {r.output !== undefined && <><span className="field-label">출력</span><pre style={{ maxHeight: 360, overflow: 'auto' }}>{json(r.output)}</pre></>}
            </div>
          </details>
        ))}
      </Section>

      <Section title="Critic 반려 → 재실행 로그">
        <div style={ROW}>
          <Badge tone={critic.approved ? 'low' : 'high'}>{critic.approved ? 'APPROVED' : '사람 확인 필요'}</Badge>
          <span className="hint">{critic.citation.label}</span>
        </div>
        {critic.removedStatuteIds.length > 0 && (
          <p className="hint">제거된 미등록 조문: {critic.removedStatuteIds.map((id) => <code key={id}>{id} </code>)}</p>
        )}
        <CriticView rounds={critic.rounds} revisions={critic.revisions} />
        {critic.numericChecks.length > 0 && (
          <ul style={{ margin: 0, paddingLeft: 20 }}>
            {critic.numericChecks.map((c, i) => <li key={i}>{c.ok ? '✓' : '✗'} <code>{c.tool}</code> {c.detail}</li>)}
          </ul>
        )}
      </Section>

      <details className="panel" style={{ padding: '4px 16px' }}>
        <summary style={SUMMARY}>
          오프라인 참고 리플레이 <Badge tone="medium">{replay.meta.label}</Badge>
        </summary>
        <div className="stack" style={{ paddingBottom: 12 }}>
          <p className="note" role="note">{replay.meta.note}</p>
          {replay.responseText && <><span className="field-label">예시 LLM 응답 (Critic 감사 전)</span><pre>{replay.responseText}</pre></>}
          <CriticView rounds={replay.criticRounds} revisions={replay.revisions} />
          <TraceList steps={replay.trace} />
        </div>
      </details>
    </div>
  );
}

const PANELS: Record<TabId, (p: ResultsTabsProps) => ReactNode> = {
  redline: RedlineTab, kit: KitTab, security: SecurityTab, trace: TraceTab,
};

export function ResultsTabs({ report }: ResultsTabsProps) {
  const uid = useId();
  const [active, setActive] = useState<TabId>('redline');
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const { scan, security, critic, missingClauses } = report;
  const high = scan.findings.filter((f) => f.severity === 'high').length;
  const medium = scan.findings.filter((f) => f.severity === 'medium').length;
  const piiTotal = Object.values(security.piiCounts).reduce((a, b) => a + b, 0);
  /** Trace 로그 헤더(critic.citation.label)의 '1차 미등록 N건 차단'과 같은 식 */
  const blockedCitations = Math.max(0, critic.citation.total - critic.citation.matched);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = TABS.findIndex((t) => t.id === active);
    const last = TABS.length - 1;
    const next = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? (i === last ? 0 : i + 1)
      : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? (i === 0 ? last : i - 1)
        : e.key === 'Home' ? 0 : e.key === 'End' ? last : -1;
    if (next < 0) return;
    e.preventDefault();
    setActive(TABS[next].id);
    tabRefs.current[next]?.focus();
  };

  return (
    <section className="panel" aria-labelledby={`${uid}-t`}>
      <h2 id={`${uid}-t`} className="panel-title">
        <span className="step-badge" aria-hidden="true">4</span><span className="sr-only">4단계 </span>진단 결과 · 수정안
      </h2>

      <VerdictBanner verdict={verdictOf(report, high, medium, piiTotal)} />

      {report.llm.status === 'success' && (
        <article className="panel stack llm-card" style={{ gap: 8, marginBottom: 16 }}>
          <h3 className="panel-title" style={{ marginBottom: 0 }}>
            Live LLM 분석 요약 ({report.llm.provider ?? '미상'} / {report.llm.model ?? '기본 모델'})
          </h3>
          <p>{report.draft.summary}</p>
          {report.draft.findings.length > 0 && (
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              {report.draft.findings.map((d) => (
                <li key={d.findingId}><strong>{d.title}</strong> — {d.explanation}</li>
              ))}
            </ul>
          )}
          <p className="hint">
            Critic 감사 결과 {critic.approved ? 'APPROVED' : '사람 확인 필요'} · 최종 초안 출처 {report.draft.source} · 법률 자문이 아닌 참고 정보입니다.
          </p>
        </article>
      )}

      <div className="kpi-grid">
        <Kpi label="위험 / 주의 조항" value={`${high} / ${medium}건`} />
        <Kpi label="누락 보호 특약" value={`${missingClauses.length}건`} />
        <Kpi label="DB 검증 조문" value={`${critic.citation.matched}건`}
          sub={blockedCitations > 0 ? `1차 미등록 ${blockedCitations}건 차단` : undefined} />
        <Kpi label="보안 차단 / 마스킹" value={`${security.quarantinedSegments.length} / ${piiTotal}건`} />
      </div>

      <div role="tablist" aria-label="분석 결과 보기" onKeyDown={onKeyDown}>
        {TABS.map((t, i) => (
          <button key={t.id} ref={(el) => { tabRefs.current[i] = el; }} type="button" role="tab"
            id={`${uid}-tab-${t.id}`} aria-controls={`${uid}-panel-${t.id}`}
            aria-selected={active === t.id} tabIndex={active === t.id ? 0 : -1}
            onClick={() => setActive(t.id)}>
            {t.label}
          </button>
        ))}
      </div>

      {TABS.map((t) => {
        const Panel = PANELS[t.id];
        return (
          <div key={t.id} role="tabpanel" id={`${uid}-panel-${t.id}`} aria-labelledby={`${uid}-tab-${t.id}`}
            hidden={active !== t.id} tabIndex={0}>
            <Panel report={report} />
          </div>
        );
      })}
    </section>
  );
}

export default ResultsTabs;
