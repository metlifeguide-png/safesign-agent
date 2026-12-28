// SafeSign Agent — 상단 헤더 (서비스명 · 실행 모드 · 키 설정/파기 · 인쇄)
// API 키 입력란은 첫 화면에 두지 않는다. onOpenSettings가 부모의 <dialog>를 showModal()로 연다.

interface HeaderProps {
  mode: 'local' | 'byok';
  provider?: 'gemini' | 'openai';
  hasKey: boolean;
  onOpenSettings: () => void;
  onClearKey: () => void;
  onPrintReport: () => void;
  hasReport: boolean;
}

const PROVIDER_LABEL: Record<'gemini' | 'openai', string> = {
  gemini: 'Gemini',
  openai: 'OpenAI',
};

export function Header({
  mode,
  provider,
  hasKey,
  onOpenSettings,
  onClearKey,
  onPrintReport,
  hasReport,
}: HeaderProps) {
  const isByok = mode === 'byok' && hasKey;
  const badgeText = isByok
    ? `BYOK Live LLM 연결됨${provider ? ` · ${PROVIDER_LABEL[provider]}` : ''}`
    : '로컬 에이전트 즉시 실행';

  return (
    <header className="app-header">
      <div className="brand">
        <h1 className="brand-title">안심계약 에이전트</h1>
        <p className="brand-sub" lang="en">SafeSign Agent</p>
      </div>

      <div className="header-actions">
        <span className="mode-badge" data-mode={isByok ? 'byok' : 'local'} role="status">
          <span className="sr-only">현재 실행 모드: </span>
          {badgeText}
        </span>

        <button type="button" className="btn" onClick={onOpenSettings} aria-haspopup="dialog">
          LLM 키 설정(선택)
        </button>

        {hasKey && (
          <button
            type="button"
            className="btn btn-danger"
            onClick={onClearKey}
            title="메모리에 있는 API 키를 지우고 로컬 모드로 돌아갑니다"
          >
            키 즉시 파기
          </button>
        )}

        <button
          type="button"
          className="btn btn-primary"
          onClick={onPrintReport}
          disabled={!hasReport}
          title={hasReport ? undefined : '분석을 실행하면 인쇄할 수 있습니다'}
        >
          A4 리포트 인쇄
        </button>
      </div>
    </header>
  );
}

export default Header;
