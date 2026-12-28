// SafeSign Agent — 앱 루트 (상태 · 자동 분석 · BYOK <dialog> · 면책 고지)
// API 키는 React 상태(메모리)에만 둔다. localStorage·sessionStorage·서버 로그 어디에도 저장하지 않는다.
// 조건 스위치·슬라이더 변경은 로컬 엔진으로 즉시 재계산하고, LLM 호출은 명시적 실행(분석 버튼·샘플·키 적용)에서만 한다.
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { Header } from './components/Header';
import { InputPanel } from './components/InputPanel';
import { ConditionSwitches } from './components/ConditionSwitches';
import { LossSimulator } from './components/LossSimulator';
import { ResultsTabs } from './components/ResultsTabs';
import { analyzeContract } from './agent/orchestrator';
import { DISCLAIMER, PUBLIC_CONTACT_LIST } from './agent/legalDb';
import { SAMPLES } from './agent/samples';
import type { AgentReport, ApiConfig, ContractContext, ContractSample, ContractType } from './agent/types';

const DEFAULT_SAMPLE = SAMPLES.find((s) => s.id === 'lease') ?? SAMPLES[0];
const DEFAULT_SIMULATE = false; // Critic 모의 반려 시연은 기본 꺼짐 — 원하면 체크해 체험
const TOP_NOTICE = '본 분석은 공개 법령·표준계약서 기준 참고 정보이며 개별 법률 자문이 아닙니다';
const PROVIDERS: { value: ApiConfig['provider']; label: string }[] = [
  { value: 'gemini', label: 'Gemini' },
  { value: 'openai', label: 'OpenAI' },
];

export function App() {
  const uid = useId();
  const [text, setText] = useState(DEFAULT_SAMPLE.text);
  const [sampleId, setSampleId] = useState<string | null>(DEFAULT_SAMPLE.id);
  const [context, setContext] = useState<ContractContext>(DEFAULT_SAMPLE.context);
  const [simulateCritic, setSimulateCritic] = useState(DEFAULT_SIMULATE);
  const [apiConfig, setApiConfig] = useState<ApiConfig | null>(null);
  const [report, setReport] = useState<AgentReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const runSeq = useRef(0);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const [draftProvider, setDraftProvider] = useState<ApiConfig['provider']>('gemini');
  const [draftKey, setDraftKey] = useState('');

  /** 마지막 요청 결과만 반영한다 (빠른 연속 변경 시 늦게 끝난 옛 결과 무시) */
  const run = useCallback(async (nextText: string, nextCtx: ContractContext, simulate: boolean, api: ApiConfig | null) => {
    const seq = ++runSeq.current;
    if (api) setBusy(true);
    try {
      const r = await analyzeContract(nextText, nextCtx, { apiConfig: api ?? undefined, simulateHallucinationCheck: simulate });
      if (seq === runSeq.current) { setReport(r); setError(null); }
    } catch (err) {
      if (seq === runSeq.current) setError(`분석 중 오류가 발생했습니다: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (seq === runSeq.current) setBusy(false);
    }
  }, []);

  // 초기 로드: 기본 샘플(lease) 자동 분석
  useEffect(() => {
    void run(DEFAULT_SAMPLE.text, DEFAULT_SAMPLE.context, DEFAULT_SIMULATE, null);
  }, [run]);

  // A4 인쇄: 접어 둔 법령 근거·특약 전문(<details>)을 인쇄 동안만 모두 펼치고, 끝나면 원래 접힘 상태로 되돌린다.
  // 버튼 인쇄·Ctrl+P 모두 beforeprint/afterprint를 거치며, 이미 펼친 상태면 두 번 기록하지 않는다.
  const printOpened = useRef<HTMLDetailsElement[] | null>(null);
  const expandDetailsForPrint = useCallback(() => {
    if (printOpened.current) return;
    const closed = Array.from(document.querySelectorAll('details')).filter((d) => !d.open);
    closed.forEach((d) => { d.open = true; });
    printOpened.current = closed;
  }, []);
  const restoreDetailsAfterPrint = useCallback(() => {
    printOpened.current?.forEach((d) => { d.open = false; });
    printOpened.current = null;
  }, []);
  useEffect(() => {
    window.addEventListener('beforeprint', expandDetailsForPrint);
    window.addEventListener('afterprint', restoreDetailsAfterPrint);
    return () => {
      window.removeEventListener('beforeprint', expandDetailsForPrint);
      window.removeEventListener('afterprint', restoreDetailsAfterPrint);
    };
  }, [expandDetailsForPrint, restoreDetailsAfterPrint]);

  const printReport = () => {
    expandDetailsForPrint();
    window.print();
  };

  const rerunLocal = (nextCtx: ContractContext, simulate = simulateCritic) => {
    setContext(nextCtx);
    void run(text, nextCtx, simulate, null);
  };

  const selectSample = (id: ContractSample['id']) => {
    const s = SAMPLES.find((x) => x.id === id);
    if (!s) return;
    setText(s.text);
    setSampleId(s.id);
    setContext(s.context);
    void run(s.text, s.context, simulateCritic, apiConfig);
  };

  /**
   * 새 계약서로 바뀌면(샘플에서 벗어남·붙여넣기·파일 불러오기·전부 비움·20자 이상 변동) 샘플 연결을 끊고
   * 이전 수동 조건(lease.stage·employeeCount 등)을 모두 비운다 (상태 누수 차단). 1~19자 오타 수정은 스위치를 유지한다.
   */
  const changeText = (v: string, isNewDocument = false) => {
    const replaced = sampleId !== null || isNewDocument || v.trim() === '' || Math.abs(v.length - text.length) >= 20;
    setText(v);
    if (replaced) {
      setSampleId(null);
      setContext({ contractType: 'auto' });
    }
  };

  const changeType = (t: ContractType | 'auto') => rerunLocal({ ...context, contractType: t });

  const changeGymMonths = (m: number) => rerunLocal({ ...context, gym: { ...context.gym, usedMonths: m } });

  const toggleSimulate = (v: boolean) => {
    setSimulateCritic(v);
    rerunLocal(context, v);
  };

  // ───────── BYOK 모달 ─────────
  const openSettings = () => {
    const d = dialogRef.current;
    if (!d) return;
    setDraftProvider(apiConfig?.provider ?? 'gemini');
    setDraftKey('');
    if (typeof d.showModal === 'function') d.showModal();
    else d.setAttribute('open', ''); // <dialog> 미지원 브라우저 fallback
  };

  const closeSettings = () => {
    const d = dialogRef.current;
    if (!d) return;
    if (typeof d.close === 'function') d.close();
    else d.removeAttribute('open');
    setDraftKey('');
  };

  // 같은 Provider일 때만 기존 키를 재사용한다 (Gemini 키가 OpenAI로 전송되는 것 방지)
  const sameProvider = apiConfig !== null && draftProvider === apiConfig.provider;

  const applyKey = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const key = draftKey.trim() || (sameProvider && apiConfig ? apiConfig.apiKey : '');
    if (!key) return;
    const next: ApiConfig = { provider: draftProvider, apiKey: key };
    setApiConfig(next);
    closeSettings();
    void run(text, context, simulateCritic, next);
  };

  const clearKey = () => {
    setApiConfig(null);
    setDraftKey('');
    const d = dialogRef.current;
    if (d?.open) closeSettings();
    void run(text, context, simulateCritic, null);
  };

  /** 배경(::backdrop) 클릭 시 닫기 — dialog 자체 여백 클릭은 좌표로 구분 */
  const onDialogClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (e.target !== e.currentTarget) return;
    const r = e.currentTarget.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (!inside) closeSettings();
  };

  const totalMs = report ? report.trace.reduce((a, s) => a + s.durationMs, 0) : 0;
  const piiTotal = report ? Object.values(report.security.piiCounts).reduce((a, b) => a + b, 0) : 0;

  return (
    <>
      <Header
        mode={apiConfig ? 'byok' : 'local'}
        provider={apiConfig?.provider}
        hasKey={apiConfig !== null}
        onOpenSettings={openSettings}
        onClearKey={clearKey}
        onPrintReport={printReport}
        hasReport={report !== null}
      />

      <p className="top-notice" role="note">
        <strong>{TOP_NOTICE}</strong>
      </p>

      <main className="layout">
        <div className="col">
          <InputPanel
            text={text}
            onChangeText={changeText}
            selectedSampleId={sampleId}
            onSelectSample={selectSample}
            contractType={context.contractType ?? 'auto'}
            onChangeType={changeType}
            simulateCritic={simulateCritic}
            onToggleSimulateCritic={toggleSimulate}
            isAnalyzing={busy}
            onAnalyze={() => void run(text, context, simulateCritic, apiConfig)}
            samples={SAMPLES}
          />
          {apiConfig && (
            <p className="hint no-print">조건 변경 재계산은 로컬 엔진으로 즉시 처리하고, LLM 호출은 ‘분석 실행’을 누를 때만 합니다.</p>
          )}
        </div>

        <div className="col">
          {error && <p className="note" role="alert" style={{ borderLeftColor: 'var(--danger)', background: 'var(--danger-bg)' }}>{error}</p>}
          {report ? (
            <>
              <ConditionSwitches
                contractType={report.classification.type}
                context={context}
                resolved={report.context}
                onChangeContext={(next) => rerunLocal(next)}
              />
              <LossSimulator
                report={report}
                gymUsedMonths={report.context.gym.usedMonths ?? 1}
                onChangeGymUsedMonths={changeGymMonths}
              />
              <ResultsTabs report={report} />
            </>
          ) : (
            <section className="panel"><p className="hint" role="status">에이전트가 기본 샘플을 분석하고 있습니다…</p></section>
          )}
        </div>
      </main>

      <footer className="layout" style={{ gridTemplateColumns: 'minmax(0, 1fr)', paddingTop: 0 }}>
        <section className="panel stack" aria-labelledby={`${uid}-legal`}>
          <h2 id={`${uid}-legal`} className="panel-title" style={{ marginBottom: 0 }}>법률자문 면책 고지</h2>
          <p className="hint">{report?.disclaimer ?? DISCLAIMER}</p>
          <ul className="contact-grid" aria-label="공공 상담처">
            {PUBLIC_CONTACT_LIST.map((c) => (
              <li key={c.name} className="contact-card">
                <span className="contact-phone num">{c.phone}</span>
                <strong className="contact-name">{c.name}</strong>
                <span className="hint">{c.scope}</span>
              </li>
            ))}
          </ul>
          {report && (
            <details>
              <summary style={{ cursor: 'pointer', padding: '10px 0', fontWeight: 600 }}>이번 실행 벤치마크 요약 (브라우저 실측)</summary>
              <ul className="hint" style={{ margin: 0, paddingLeft: 20 }}>
                <li>에이전트 7단계 총 소요 <span className="ms">{totalMs.toFixed(2)}ms</span> · Trace {report.trace.length}단계</li>
                <li>계산 도구 실행 {report.toolRuns.filter((r) => r.status === 'done').length}/{report.toolRuns.length}개</li>
                <li>{report.critic.citation.label} · 수치 대조 {report.critic.numericChecks.filter((c) => c.ok).length}/{report.critic.numericChecks.length}</li>
                <li>PII 마스킹 <span className="count">{piiTotal}</span>건 · 인젝션 격리 <span className="count">{report.security.quarantinedSegments.length}</span>건 · LLM 페이로드 <span className="num">{report.llm.payloadBytes.toLocaleString('ko-KR')}</span>B</li>
                <li>실행 모드 {report.llm.mode === 'byok' ? `BYOK ${report.llm.provider} (${report.llm.status})` : '로컬 (외부 전송 0건)'} · runId <code>{report.runId}</code></li>
              </ul>
            </details>
          )}
        </section>
      </footer>

      <dialog ref={dialogRef} aria-labelledby={`${uid}-dlg`} onClick={onDialogClick} onClose={() => setDraftKey('')}
        onKeyDown={(e) => { if (e.key === 'Escape' && typeof dialogRef.current?.showModal !== 'function') closeSettings(); }}>
        <form onSubmit={applyKey}>
          <div className="dialog-head">
            <h2 id={`${uid}-dlg`} className="panel-title" style={{ marginBottom: 0 }}>LLM 키 설정 (선택 · BYOK)</h2>
            <button type="button" className="btn" onClick={closeSettings} aria-label="설정 닫기">✕</button>
          </div>
          <div className="stack">
            <div className="field">
              <label htmlFor={`${uid}-provider`}>Provider</label>
              <select id={`${uid}-provider`} value={draftProvider} onChange={(e) => setDraftProvider(e.target.value as ApiConfig['provider'])}>
                {PROVIDERS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor={`${uid}-key`}>API 키</label>
              <input id={`${uid}-key`} type="password" autoComplete="off" spellCheck={false} value={draftKey}
                onChange={(e) => setDraftKey(e.target.value)}
                placeholder={sameProvider ? '비워 두면 현재 키를 유지합니다' : 'API 키를 붙여 넣으세요'}
                aria-describedby={`${uid}-keynote`} />
            </div>
            <p id={`${uid}-keynote`} className="note" role="note">
              키는 브라우저 메모리에서만 유지되며 localStorage·서버 로그에 저장하지 않습니다. 마스킹된 safePayload만 선택한 Provider로 전송됩니다.
            </p>
          </div>
          <div className="dialog-actions">
            <button type="button" className="btn btn-danger" onClick={clearKey} disabled={!apiConfig && !draftKey}>키 즉시 파기</button>
            <button type="submit" className="btn btn-primary" disabled={!draftKey.trim() && !sameProvider}>적용</button>
          </div>
        </form>
      </dialog>
    </>
  );
}

export default App;
