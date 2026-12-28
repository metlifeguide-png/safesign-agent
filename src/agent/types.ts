// SafeSign Agent — 공용 타입 정의 (모든 에이전트 모듈이 이 파일만 공유한다)

export type ContractType = 'lease' | 'gym' | 'employment' | 'unknown';
export type KnownContractType = Exclude<ContractType, 'unknown'>;
export type Severity = 'high' | 'medium' | 'low';

export type ToolName =
  | 'calcRentCap'
  | 'calcCalendarDeadline'
  | 'calcGymRefund'
  | 'calcWageFloor'
  | 'detectMissingClauses';

export type AgentName =
  | 'SecurityGuard'
  | 'DynamicPlanner'
  | 'LegalRAG'
  | 'ToolRunner'
  | 'Drafter'
  | 'CriticLoop'
  | 'ActionKit';

export type TraceStatus =
  | 'done'
  | 'skipped'
  | 'blocked'
  | 'rejected'
  | 'retry'
  | 'approved'
  | 'fallback'
  | 'error';

// ───────────────────────── 법령 지식베이스 ─────────────────────────

export interface LegalParam {
  value: number;
  unit: string;
  source: string;
  asOf?: string;
  nextReviewNote?: string;
}

export interface PublicContact {
  name: string;
  phone: string;
  scope: string;
}

export type LawCode = 'HLP' | 'CIVIL' | 'DSA' | 'FTC' | 'SFA' | 'TCA' | 'LSA' | 'MWA';

export interface Statute {
  id: string;
  lawCode: LawCode;
  law: string;
  /** 조문 번호. 예: '6', '6-3'(제6조의3). 고시처럼 조문이 없으면 null */
  articleNo: string | null;
  article: string;
  title: string;
  contractTypes: KnownContractType[];
  appliesWhen: string;
  exceptions: string[];
  summary: string;
  standardClause: string;
  consultation: PublicContact[];
  keywords: string[];
  sourceUrl: string;
}

// ───────────────────────── 보안 (Agent 1) ─────────────────────────

export type PiiType = 'rrn' | 'phone' | 'account' | 'email' | 'address' | 'name';

export interface PiiFinding {
  type: PiiType;
  token: string;
  /** 원문 대신 일부만 보여 주는 미리보기 (원문 전체는 어디에도 저장하지 않는다) */
  preview: string;
  occurrences: number;
}

export interface QuarantinedSegment {
  id: string;
  line: number;
  /** PII 마스킹이 끝난 격리 문장 */
  text: string;
  patternIds: string[];
  reason: string;
}

export interface SecurityResult {
  /** LLM 전송용: PII 마스킹 + 인젝션 의심 문장 격리(제거) */
  sanitizedText: string;
  /** 로컬 규칙 검사용: PII만 마스킹하고 인젝션 의심 문장은 지우지 않은 본문 (인젝션+독소조항 혼합 문장의 독소조항 증발 방지) */
  maskedFullText: string;
  piiFindings: PiiFinding[];
  piiCounts: Record<PiiType, number>;
  quarantinedSegments: QuarantinedSegment[];
  hiddenCharsRemoved: number;
  injectionDetected: boolean;
}

export interface SafePayloadContext {
  contractType: ContractType;
  conditions: Record<string, string | number | boolean>;
  toolFacts: Record<string, unknown>;
  findingsHint: { findingId: string; title: string; clause: string; statuteIds: string[] }[];
  allowedStatuteIds: string[];
  piiMasked: number;
  injectionQuarantined: number;
}

export interface SafeLlmPayload {
  schemaVersion: '1.0';
  task: string;
  contractType: ContractType;
  conditions: Record<string, string | number | boolean>;
  maskedContract: string;
  findingsHint: SafePayloadContext['findingsHint'];
  allowedStatuteIds: string[];
  toolFacts: Record<string, unknown>;
  outputSchema: string;
  rules: string[];
  privacy: {
    piiMasked: number;
    injectionQuarantined: number;
    containsApiKey: false;
    /** 전송 직전 사후 재검사(주민번호·전화·계좌·이메일 패턴) 실측 결과 */
    containsRawPii: boolean;
    postScanNote: string;
  };
}

// ───────────────────────── 조건 스위치 ─────────────────────────

export type LeaseStage = 'new' | 'renewal' | 'mutual_renewal';

export interface LeaseContext {
  /**
   * new: 신규 계약 / renewal: 계약갱신요구권 행사 갱신 또는 존속 중 증액 /
   * mutual_renewal: 기간 만료 후 당사자 합의 재계약 (대법원 2002다23482 — 5% 상한 강제 대상 제외)
   */
  stage: LeaseStage;
  endDate?: string;
  oldDeposit?: number;
  newDeposit?: number;
  oldMonthlyRent?: number;
  newMonthlyRent?: number;
  /** 보증금 일부를 월세로 돌린 경우. newMonthlyRent에는 이 전환분이 포함된다. */
  conversion?: { convertedDeposit: number; addedMonthlyRent: number };
}

export interface GymContext {
  totalPrice?: number;
  contractMonths?: number;
  usedMonths?: number;
  listMonthlyPrice?: number;
  contractPenaltyPct?: number;
  deductAtListPrice?: boolean;
  /** 사업자가 다수 고객용으로 미리 마련한 약관인가 (약관규제법 적용 여부) */
  isBusinessTerms?: boolean;
}

export type WorkYear = 2026 | 2027;

export interface ProbationInfo {
  applied: boolean;
  reductionPct?: number;
  contractMonths?: number;
  simpleLabor?: boolean;
}

export interface EmploymentContext {
  workYear: WorkYear;
  employeeCount?: number;
  hourlyWage?: number;
  monthlyWage?: number;
  weeklyHours?: number;
  /** 근로계약 기간(개월) — 수습 감액 '1년 이상 계약' 요건 판정용 */
  contractMonths?: number;
  probation?: ProbationInfo;
}

export interface ContractContext {
  contractType?: ContractType | 'auto';
  /** 한국은행 기준금리(%) — 사용자가 바꿀 수 있다 */
  baseRate?: number;
  lease?: Partial<LeaseContext>;
  gym?: GymContext;
  employment?: Partial<EmploymentContext>;
}

export interface ResolvedContext {
  contractType: ContractType;
  baseRate: number;
  lease: LeaseContext;
  gym: GymContext;
  employment: EmploymentContext;
}

// ───────────────────────── RAG / 독소조항 ─────────────────────────

export interface Clause {
  index: number;
  heading?: string;
  text: string;
  sentences: string[];
}

export interface Classification {
  type: ContractType;
  confidence: number;
  scores: Record<KnownContractType, number>;
  forcedByUser: boolean;
}

export interface StatuteHit {
  id: string;
  score: number;
  matchedTerms: string[];
}

export interface NumberFacts {
  percents: number[];
  amounts: number[];
  months: number[];
}

export interface RuleContext {
  leaseStage?: LeaseStage;
  employeeCount?: number;
  isBusinessTerms?: boolean;
  minHourly: number;
  /** 한국은행 기준금리(%) — 전월세 전환율 선별 기준을 calcRentCap과 같게 맞춘다 (없으면 legalDb 기본값) */
  baseRate?: number;
  /** 주당 소정근로시간 — 문장에 '주 N시간'이 없을 때 월급 → 시급 환산에 쓴다 (없으면 40) */
  weeklyHours?: number;
}

export interface RiskFinding {
  id: string;
  ruleId: string;
  contractType: KnownContractType;
  severity: Severity;
  title: string;
  clauseIndex: number;
  clauseText: string;
  matchedText: string;
  explanation: string;
  statuteIds: string[];
  retrieval: StatuteHit[];
  numbers: NumberFacts;
  suggestion: string;
  conditionNote?: string;
}

export interface SkippedRule {
  ruleId: string;
  title: string;
  clauseIndex: number;
  reason: string;
}

export interface ToxicScanResult {
  clauses: Clause[];
  findings: RiskFinding[];
  skipped: SkippedRule[];
}

export interface ExtractedFacts {
  lease: Partial<LeaseContext>;
  gym: GymContext;
  employment: Partial<EmploymentContext>;
}

// ───────────────────────── 결정론적 도구 ─────────────────────────

export interface RentCapInput {
  stage: LeaseStage;
  oldDeposit: number;
  newDeposit: number;
  oldMonthlyRent: number;
  newMonthlyRent: number;
  conversion?: { convertedDeposit: number; addedMonthlyRent: number };
  baseRate: number;
  months?: number;
}

export interface RentCapResult {
  applicable: boolean;
  skipReason?: string;
  capPct: number;
  allowedDeposit: number;
  allowedMonthlyRent: number;
  depositExcess: number;
  baseRentExcessMonthly: number;
  conversion: {
    applicable: boolean;
    skipReason?: string;
    capRatePct: number;
    legalMaxMonthly: number;
    excessMonthly: number;
  } | null;
  overpayMonthly: number;
  horizonMonths: number;
  cumulativeLoss: number;
  monthly: { month: number; cumulative: number }[];
  statuteIds: string[];
  formula: string[];
}

export interface CalendarDeadlineInput {
  endDate: string;
  safetyMarginDays?: number;
}

export interface CalendarDeadlineResult {
  endDate: string;
  windowStart: string;
  windowEnd: string;
  alertDate: string;
  clampedWindowStart: boolean;
  clampedWindowEnd: boolean;
  safetyMarginDays: number;
  explanation: string[];
  icsEvents: IcsEvent[];
  statuteIds: string[];
}

export interface GymRefundInput {
  totalPrice: number;
  contractMonths: number;
  usedMonths: number;
  listMonthlyPrice?: number;
  contractPenaltyPct?: number;
  deductAtListPrice?: boolean;
}

export interface GymCurvePoint {
  month: number;
  legalRefund: number;
  contractRefund: number;
  loss: number;
}

export interface GymRefundResult {
  isContinuousTransaction: boolean;
  continuityNote: string;
  legalPenaltyPct: number;
  legalRefund: number;
  contractRefund: number;
  lossAtNow: number;
  maxLoss: number;
  maxLossMonth: number;
  curve: GymCurvePoint[];
  statuteIds: string[];
  formula: string[];
}

export interface WageFloorInput {
  workYear: WorkYear;
  employeeCount?: number;
  hourlyWage?: number;
  monthlyWage?: number;
  weeklyHours?: number;
  /** 근로계약 기간(개월). probation.contractMonths가 없을 때 사용 */
  contractMonths?: number;
  probation?: ProbationInfo;
}

export interface WageFloorResult {
  workYear: WorkYear;
  legalMinHourly: number;
  applicableMinHourly: number;
  probation: { requested: boolean; allowed: boolean; reason: string; requestedReductionPct: number; excessive: boolean };
  weeklyHours: number;
  weeklyHolidayHours: number;
  monthlyPaidHours: number;
  effectiveHourly: number;
  shortfallHourly: number;
  shortfallMonthly: number;
  shortfallAnnual: number;
  belowMinimum: boolean;
  overtimeCheck: { status: 'applied' | 'skipped' | 'unknown'; reason: string; premiumPct: number };
  statuteIds: string[];
  formula: string[];
}

export interface MissingClauseInput {
  text: string;
  contractType: ContractType;
}

export interface MissingClause {
  id: string;
  title: string;
  why: string;
  suggestedText: string;
  statuteIds: string[];
  source: string;
}

export interface MissingClauseResult {
  contractType: ContractType;
  checked: number;
  missing: MissingClause[];
  present: string[];
}

export interface ToolRun {
  tool: ToolName;
  status: 'done' | 'skipped';
  skipReason?: string;
  input?: unknown;
  output?: unknown;
  durationMs: number;
}

export interface PlanItem {
  tool: ToolName;
  selected: boolean;
  reason: string;
}

// ───────────────────────── 초안 / Critic (Agent 4) ─────────────────────────

export interface DraftFinding {
  findingId: string;
  title: string;
  explanation: string;
  statuteIds: string[];
  suggestion: string;
}

export type DraftSource = 'local' | 'llm' | 'simulated' | 'critic-rewrite';

export interface AnalysisDraft {
  source: DraftSource;
  summary: string;
  findings: DraftFinding[];
}

export type CriticIssueKind = 'unregistered-statute' | 'assertive-language' | 'unverified-amount' | 'numeric-mismatch';

export interface CriticIssue {
  kind: CriticIssueKind;
  findingId?: string;
  field: 'summary' | 'explanation' | 'suggestion' | 'statuteIds' | 'tool';
  detail: string;
  evidence: string;
}

export interface CriticRevision {
  round: number;
  findingId?: string;
  field: string;
  before: string;
  after: string;
  reason: string;
}

export interface CriticRound {
  round: number;
  label: string;
  verdict: 'APPROVED' | 'REJECTED';
  draftSource: DraftSource;
  issues: CriticIssue[];
}

export interface NumericCheck {
  tool: ToolName;
  ok: boolean;
  detail: string;
}

export interface CriticReport {
  approved: boolean;
  rounds: CriticRound[];
  revisions: CriticRevision[];
  removedStatuteIds: string[];
  citation: { total: number; matched: number; label: string };
  numericChecks: NumericCheck[];
}

// ───────────────────────── Action Kit ─────────────────────────

export interface DiffOp {
  op: 'equal' | 'insert' | 'delete';
  text: string;
}

export interface Redline {
  findingId: string;
  title: string;
  original: string;
  revised: string;
  diff: DiffOp[];
  statuteIds: string[];
}

export type NegotiationTone = 'soft' | 'firm' | 'standard';

export interface NegotiationMessage {
  tone: NegotiationTone;
  label: string;
  text: string;
}

export interface IcsEvent {
  uid: string;
  /** YYYY-MM-DD (종일 일정) */
  date: string;
  title: string;
  description: string;
  /** 일정 당일 0시 기준 알림 시각(시간). 기본 9 = 오전 9시 */
  alarmHour?: number;
}

// ───────────────────────── 실행기 ─────────────────────────

export interface ApiConfig {
  provider: 'gemini' | 'openai';
  apiKey: string;
  model?: string;
}

export interface AnalyzeOptions {
  apiConfig?: ApiConfig;
  simulateHallucinationCheck?: boolean;
  fetchImpl?: typeof fetch;
  now?: Date;
  llmTimeoutMs?: number;
}

export interface TraceStep {
  seq: number;
  agent: AgentName;
  action: string;
  status: TraceStatus;
  detail: string;
  tool?: ToolName;
  skipReason?: string;
  durationMs: number;
  at: string;
}

export interface LlmStatus {
  mode: 'local' | 'byok';
  provider?: ApiConfig['provider'];
  model?: string;
  status: 'not-used' | 'success' | 'fallback';
  calls: number;
  fallbackReason?: string;
  payloadBytes: number;
}

export interface AgentReport {
  runId: string;
  createdAt: string;
  classification: Classification;
  context: ResolvedContext;
  security: SecurityResult;
  plan: PlanItem[];
  toolRuns: ToolRun[];
  scan: ToxicScanResult;
  missingClauses: MissingClause[];
  draft: AnalysisDraft;
  critic: CriticReport;
  redlines: Redline[];
  negotiation: NegotiationMessage[];
  ics: string | null;
  safePayload: SafeLlmPayload;
  safePayloadJson: string;
  llm: LlmStatus;
  trace: TraceStep[];
  auditLog: string;
  disclaimer: string;
}

export interface ContractSample {
  id: 'lease' | 'gym' | 'employment' | 'redteam';
  title: string;
  description: string;
  text: string;
  context: ContractContext;
}

export interface RecordedLlmRun {
  meta: {
    label: string;
    isVerifiedRecording: boolean;
    replaceBeforeSubmit: boolean;
    provider: ApiConfig['provider'] | null;
    model: string | null;
    recordedAt: string | null;
    sampleId: ContractSample['id'];
    note: string;
  };
  request: SafeLlmPayload | null;
  responseText: string | null;
  criticRounds: CriticRound[];
  revisions: CriticRevision[];
  trace: TraceStep[];
}
