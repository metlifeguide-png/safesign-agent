// SafeSign Agent — 입력 패널 (샘플 4종 · 계약 유형 · 로컬 파일 · 원문 · 실행)
import { useEffect, useId, useRef, useState, type ChangeEvent } from 'react';
import type { ContractSample, ContractType } from '../agent/types';

interface InputPanelProps {
  text: string;
  /** isNewDocument: 붙여넣기·파일 불러오기처럼 새 계약서로 바뀐 경우 true (이전 수동 조건 초기화) */
  onChangeText: (v: string, isNewDocument?: boolean) => void;
  selectedSampleId: string | null;
  onSelectSample: (id: ContractSample['id']) => void;
  contractType: ContractType | 'auto';
  onChangeType: (t: ContractType | 'auto') => void;
  simulateCritic: boolean;
  onToggleSimulateCritic: (v: boolean) => void;
  isAnalyzing: boolean;
  onAnalyze: () => void;
  samples: ContractSample[];
}

const SAMPLE_LABEL: Record<ContractSample['id'], string> = {
  lease: '월세·전세 임대차',
  gym: '헬스장 12개월 약관',
  employment: '근로계약서(2027)',
  redteam: '보안 공격(PII·인젝션)',
};

const SAMPLE_ORDER: ContractSample['id'][] = ['lease', 'gym', 'employment', 'redteam'];

const TYPE_OPTIONS: { value: ContractType | 'auto'; label: string }[] = [
  { value: 'auto', label: '자동 판별' },
  { value: 'lease', label: '주택 임대차' },
  { value: 'gym', label: '헬스장 계속거래' },
  { value: 'employment', label: '근로계약' },
];

const MAX_FILE_BYTES = 1024 * 1024; // 1MB

export function InputPanel({
  text,
  onChangeText,
  selectedSampleId,
  onSelectSample,
  contractType,
  onChangeType,
  simulateCritic,
  onToggleSimulateCritic,
  isAnalyzing,
  onAnalyze,
  samples,
}: InputPanelProps) {
  const uid = useId();
  const [fileMessage, setFileMessage] = useState<string | null>(null);
  // 샘플로 바뀌면 이전 파일 업로드 문구를 지운다
  useEffect(() => {
    if (selectedSampleId !== null) setFileMessage(null);
  }, [selectedSampleId]);
  /** onPaste 직후의 onChange 한 번을 '새 계약서'로 표시한다 */
  const pastedRef = useRef(false);
  const available = new Set(samples.map((s) => s.id));
  const sampleById = new Map(samples.map((s) => [s.id, s]));

  const handleFile = (e: ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    const okExt = /\.(txt|md)$/i.test(file.name);
    if (!okExt) {
      setFileMessage('.txt 또는 .md 파일만 불러올 수 있습니다.');
      input.value = '';
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setFileMessage('1MB 이하 파일만 불러올 수 있습니다.');
      input.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      onChangeText(typeof reader.result === 'string' ? reader.result : '', true);
      setFileMessage(`${file.name}을(를) 불러왔습니다.`);
      input.value = '';
    };
    reader.onerror = () => {
      setFileMessage('파일을 읽지 못했습니다. 다시 시도해 주세요.');
      input.value = '';
    };
    reader.readAsText(file, 'utf-8');
  };

  const canRun = !isAnalyzing && text.trim().length > 0;

  return (
    <section className="panel no-print" aria-labelledby={`${uid}-title`}>
      <h2 id={`${uid}-title`} className="panel-title">
        <span className="step-badge" aria-hidden="true">1</span><span className="sr-only">1단계 </span>계약서 입력
      </h2>

      <div className="stack">
        <div className="field">
          <span className="field-label" id={`${uid}-samples`}>샘플로 바로 체험</span>
          <div className="sample-grid" role="group" aria-labelledby={`${uid}-samples`}>
            {SAMPLE_ORDER.filter((id) => available.has(id)).map((id) => (
              <button
                key={id}
                type="button"
                className={`btn sample-btn${id === 'redteam' ? ' sample-btn--attack' : ''}`}
                aria-pressed={selectedSampleId === id}
                onClick={() => onSelectSample(id)}
                disabled={isAnalyzing}
                title={sampleById.get(id)?.description}
              >
                {SAMPLE_LABEL[id]}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <label htmlFor={`${uid}-type`}>계약 유형</label>
          <select
            id={`${uid}-type`}
            value={contractType}
            onChange={(e) => onChangeType(e.target.value as ContractType | 'auto')}
            disabled={isAnalyzing}
          >
            {TYPE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
        </div>

        <div className="field">
          <span className="field-label">내 파일 불러오기</span>
          <div className="file-row">
            <label className="btn" htmlFor={`${uid}-file`}>.txt / .md 파일 선택</label>
            <input
              id={`${uid}-file`}
              className="sr-only"
              type="file"
              accept=".txt,.md,text/plain,text/markdown"
              onChange={handleFile}
              disabled={isAnalyzing}
              aria-describedby={`${uid}-file-hint`}
            />
            <span id={`${uid}-file-hint`} className="hint">
              브라우저 안에서만 읽고 서버로 올리지 않습니다.
            </span>
          </div>
          {fileMessage && <p className="hint" role="status">{fileMessage}</p>}
        </div>

        <div className="field">
          <label htmlFor={`${uid}-text`}>계약서 원문</label>
          <textarea
            id={`${uid}-text`}
            value={text}
            onPaste={() => { pastedRef.current = true; }}
            onChange={(e) => {
              const pasted = pastedRef.current;
              pastedRef.current = false;
              onChangeText(e.target.value, pasted);
            }}
            placeholder="계약서 내용을 붙여 넣거나 위의 샘플을 눌러 주세요."
            spellCheck={false}
            aria-describedby={`${uid}-count`}
          />
          <span id={`${uid}-count`} className="hint count">
            {text.length.toLocaleString('ko-KR')}자
          </span>
        </div>

        <label className="check-row">
          <input
            type="checkbox"
            checked={simulateCritic}
            onChange={(e) => onToggleSimulateCritic(e.target.checked)}
            disabled={isAnalyzing}
          />
          Critic 반려·재실행 루프 시연 포함
        </label>

        <button
          type="button"
          className="btn btn-primary btn-block"
          onClick={onAnalyze}
          disabled={!canRun}
          aria-busy={isAnalyzing}
        >
          {isAnalyzing ? '에이전트 분석 중…' : '계약서 에이전트 분석 실행'}
        </button>
      </div>
    </section>
  );
}

export default InputPanel;
