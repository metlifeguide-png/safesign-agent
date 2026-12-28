// SafeSign Agent — Agent 4: Critic Loop
// 초안을 3가지 기준(미등록 조문 · 단정어 · 도구 숫자)으로 감사하고, 반려 시 자동 교정 후 재감사한다.

import { LEGAL_PARAMS, STATUTE_MAP } from './legalDb';
import { extractNumbers } from './ragEngine';
import type {
  AnalysisDraft,
  CriticIssue,
  CriticReport,
  CriticRevision,
  CriticRound,
  DraftFinding,
  LawCode,
  NumberFacts,
  NumericCheck,
  Statute,
  ToolName,
  ToolRun,
} from './types';

const MAX_ROUNDS = 3;
/** 모의 환각 점검용 가짜 항목 ID — 감사 로그에만 남고 finalDraft에는 나가지 않는다 */
export const SIMULATED_FINDING_ID = 'SIM-1';

// ───────────────────────── 등록 조문 조회 ─────────────────────────

function statuteEntries(): Statute[] {
  const map = STATUTE_MAP as unknown;
  if (map instanceof Map) return Array.from((map as Map<string, Statute>).values());
  return Object.values(map as Record<string, Statute>);
}

function isRegisteredId(id: string): boolean {
  const map = STATUTE_MAP as unknown;
  if (map instanceof Map) return (map as Map<string, Statute>).has(id);
  return Object.prototype.hasOwnProperty.call(map, id);
}

/** 본문에 쓰일 수 있는 법령 이름(정식 명칭 + 흔한 약칭) → lawCode */
const LAW_ALIASES: Record<LawCode, string[]> = {
  HLP: ['주택임대차보호법', '주임법'],
  CIVIL: ['민법'],
  DSA: ['방문판매 등에 관한 법률', '방문판매법', '방판법'],
  FTC: ['소비자분쟁해결기준'],
  SFA: ['체육시설의 설치·이용에 관한 법률', '체육시설의 설치 이용에 관한 법률', '체육시설법'],
  TCA: ['약관의 규제에 관한 법률', '약관규제법'],
  LSA: ['근로기준법'],
  MWA: ['최저임금법'],
};

const normLaw = (s: string) => s.replace(/[\s·ㆍ]/g, '');
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface Registry {
  /** DB에 있는 조문 번호('6', '6-3', '623' …) — 법령명 없이 '제N조'만 쓴 인용 판정용 */
  articleNos: Set<string>;
  /** `${lawCode}:${articleNo}` 쌍 — 법령명이 붙은 인용은 반드시 이 쌍으로 대조한다 */
  pairs: Set<string>;
  codeByName: Map<string, LawCode>;
}

function buildRegistry(): Registry {
  const articleNos = new Set<string>();
  const pairs = new Set<string>();
  for (const s of statuteEntries()) {
    if (!s?.articleNo) continue;
    articleNos.add(s.articleNo);
    pairs.add(`${s.lawCode}:${s.articleNo}`);
  }
  const codeByName = new Map<string, LawCode>();
  for (const [code, names] of Object.entries(LAW_ALIASES) as [LawCode, string[]][]) {
    for (const n of names) codeByName.set(normLaw(n), code);
  }
  for (const s of statuteEntries()) if (s?.law) codeByName.set(normLaw(s.law), s.lawCode);
  return { articleNos, pairs, codeByName };
}

// 알려진 법령명(긴 이름 우선) → 그 밖의 'OO법'(DB 밖 법령) 순으로 법령명을 잡는다
const LAW_NAME_SRC = [
  ...Object.values(LAW_ALIASES).flat().sort((a, b) => b.length - a.length)
    .map((a) => escapeRe(a).replace(/\s+/g, '\\s*').replace(/·/g, '[·ㆍ\\s]?')),
  '[가-힣]{2,}법',
].join('|');

// "주택임대차보호법 제99조에 따라 " 같은 본문 인용 (법명·뒤 조사까지 함께 잡는다)
const ARTICLE_RE = new RegExp(
  `(?:(${LAW_NAME_SRC})\\s*)?제\\s*(\\d+)\\s*조(?:\\s*의\\s*(\\d+))?(?:\\s*제\\s*\\d+\\s*항)?(?:에\\s*따라|에\\s*의해|에\\s*의거하여|상)?\\s*`,
  'g',
);

/** 법령명이 있으면 (법령, 조문번호) 쌍으로, 없으면 조문번호만으로 DB 등록 여부를 판정한다 */
function judgeCitation(law: string | undefined, articleNo: string, reg: Registry): { registered: boolean; reason: string } {
  if (!law) {
    return reg.articleNos.has(articleNo)
      ? { registered: true, reason: '' }
      : { registered: false, reason: '법령 DB 미등록 조문 인용' };
  }
  const code = reg.codeByName.get(normLaw(law));
  if (!code) return { registered: false, reason: '법령 DB에 없는 법령 인용' };
  return reg.pairs.has(`${code}:${articleNo}`)
    ? { registered: true, reason: '' }
    : { registered: false, reason: '법령명·조문번호 쌍이 법령 DB와 불일치(교차 인용)' };
}

interface TextCitation {
  raw: string;
  articleNo: string;
  registered: boolean;
  reason: string;
}

function findTextCitations(text: string, reg: Registry): TextCitation[] {
  const out: TextCitation[] = [];
  for (const m of text.matchAll(ARTICLE_RE)) {
    const articleNo = m[3] ? `${m[2]}-${m[3]}` : m[2];
    out.push({ raw: m[0], articleNo, ...judgeCitation(m[1], articleNo, reg) });
  }
  return out;
}

function stripUnregisteredCitations(text: string, reg: Registry): string {
  const cleaned = text.replace(ARTICLE_RE, (raw: string, law: string | undefined, a: string, b?: string) =>
    judgeCitation(law, b ? `${a}-${b}` : a, reg).registered ? raw : '',
  );
  return cleaned.replace(/\s{2,}/g, ' ').trim();
}

// ───────────────────────── 단정어 (변호사법 위험 표현) ─────────────────────────

const SAFE_DIFF = '공개 법령·표준계약서 기준과 차이가 확인됩니다';
const SAFE_VALIDITY = '효력 다툼 소지가 있어 공공기관 상담이 권장됩니다';
const SAFE_EDIT = '표준계약서 참고 문구를 검토해 보세요';
const SAFE_OUTCOME = '결과는 개별 사실관계에 따라 달라질 수 있어 공공기관 상담이 권장됩니다';

const ASSERTIVE_RULES: { re: RegExp; safe: string; label: string }[] = [
  {
    re: /(?:100%|당연히)\s*무효(?:이며|이고|이므로)?\s*,?\s*(?:소송\s*시\s*)?무조건\s*승소(?:합니다|입니다|할 수 있습니다|할\s*것(?:입니다|이다)?|확실(?:합니다|하다)?)?/g,
    safe: SAFE_VALIDITY,
    label: '무효·승소 단정',
  },
  {
    re: /(?:100%\s*무효|당연히\s*무효|무효\s*확정)(?:입니다|이며|이고|이므로|됩니다|이다|다(?![가-힣]))?/g,
    safe: SAFE_VALIDITY,
    label: '무효 단정',
  },
  {
    re: /(?:소송\s*시\s*)?무조건\s*승소(?:합니다|입니다|할 수 있습니다|할\s*것(?:입니다|이다)?|확실(?:합니다|하다)?)?/g,
    safe: SAFE_OUTCOME,
    label: '승소 단정',
  },
  { re: /법적으로\s*(?:당연히\s*)?무효(?:입니다|이며|이고|이므로|됩니다|이다|다(?![가-힣]))?/g, safe: SAFE_VALIDITY, label: '무효 단정' },
  { re: /무효입니다/g, safe: SAFE_VALIDITY, label: '무효 단정' },
  { re: /무효(?:이다|이므로|다(?![가-힣]))/g, safe: SAFE_VALIDITY, label: '무효 단정' },
  { re: /(?:소송\s*시\s*)?승소\s*가능성이\s*(?:매우\s*|아주\s*)?높습니다/g, safe: SAFE_OUTCOME, label: '승소 단정' },
  { re: /(?:소송\s*시\s*)?승소\s*(?:할\s*것(?:입니다|이다)?|확실(?:합니다|하다)?)/g, safe: SAFE_OUTCOME, label: '승소 단정' },
  { re: /(?:소송\s*시\s*)?반드시\s*이깁니다/g, safe: SAFE_OUTCOME, label: '승소 단정' },
  { re: /(?:명백히\s*)?(?:위법|불법)(?:입니다|이다|하다)/g, safe: SAFE_DIFF, label: '위법·불법 단정' },
  { re: /반드시\s*이렇게\s*고치세요/g, safe: SAFE_EDIT, label: '수정 지시 단정' },
];

function findAssertive(text: string): { phrase: string; label: string }[] {
  const hits: { phrase: string; label: string }[] = [];
  let rest = text;
  for (const rule of ASSERTIVE_RULES) {
    for (const m of rest.match(rule.re) ?? []) hits.push({ phrase: m, label: rule.label });
    rest = rest.replace(rule.re, rule.safe);
  }
  return hits;
}

function softenAssertive(text: string): string {
  return ASSERTIVE_RULES.reduce((t, rule) => t.replace(rule.re, rule.safe), text);
}

// ───────────────────────── 감사 (audit) ─────────────────────────

type TextField = 'summary' | 'title' | 'explanation' | 'suggestion';

function textFields(draft: AnalysisDraft): { field: TextField; findingId?: string; text: string }[] {
  const list: { field: TextField; findingId?: string; text: string }[] = [
    { field: 'summary', text: draft.summary },
  ];
  for (const f of draft.findings) {
    // BYOK LLM이 돌려준 제목도 화면·수정 대조표에 그대로 나가므로 함께 감사한다
    list.push({ field: 'title', findingId: f.findingId, text: f.title });
    list.push({ field: 'explanation', findingId: f.findingId, text: f.explanation });
    list.push({ field: 'suggestion', findingId: f.findingId, text: f.suggestion });
  }
  return list;
}

function auditDraft(draft: AnalysisDraft, registered: Registry): CriticIssue[] {
  const issues: CriticIssue[] = [];
  for (const f of draft.findings) {
    for (const id of f.statuteIds) {
      if (!isRegisteredId(id)) {
        issues.push({
          kind: 'unregistered-statute',
          findingId: f.findingId,
          field: 'statuteIds',
          detail: `법령 DB에 없는 조문 ID '${id}'`,
          evidence: id,
        });
      }
    }
  }
  for (const { field: textField, findingId, text } of textFields(draft)) {
    // TODO(types.ts): CriticIssue['field'] 유니온에 'title' 추가 필요 — 이번 작업 허용 파일 밖이라 여기서만 넓혀 둔다
    const field = textField as CriticIssue['field'];
    for (const c of findTextCitations(text, registered)) {
      if (!c.registered) {
        issues.push({
          kind: 'unregistered-statute',
          findingId,
          field,
          detail: `본문에 ${c.reason} (${c.raw.trim()})`,
          evidence: c.raw.trim(),
        });
      }
    }
    for (const hit of findAssertive(text)) {
      issues.push({
        kind: 'assertive-language',
        findingId,
        field,
        detail: `변호사법 위험 단정 표현(${hit.label})`,
        evidence: hit.phrase,
      });
    }
  }
  return issues;
}

// ───────────────────────── 자동 교정 (rewrite) ─────────────────────────

function rewriteDraft(
  draft: AnalysisDraft,
  round: number,
  registered: Registry,
): { draft: AnalysisDraft; revisions: CriticRevision[]; removed: string[] } {
  const revisions: CriticRevision[] = [];
  const removed: string[] = [];

  const fixText = (before: string, field: string, findingId?: string): string => {
    const after = softenAssertive(stripUnregisteredCitations(before, registered));
    if (after !== before) {
      revisions.push({ round, findingId, field, before, after, reason: '미등록 조문 삭제 · 단정어 안전 문구 교정' });
    }
    return after;
  };

  const findings: DraftFinding[] = draft.findings.map((f) => {
    const keep = f.statuteIds.filter(isRegisteredId);
    const drop = f.statuteIds.filter((id) => !isRegisteredId(id));
    if (drop.length) {
      removed.push(...drop);
      revisions.push({
        round,
        findingId: f.findingId,
        field: 'statuteIds',
        before: f.statuteIds.join(', '),
        after: keep.join(', '),
        reason: `법령 DB 미등록 ID 제거: ${drop.join(', ')}`,
      });
    }
    return {
      ...f,
      statuteIds: keep,
      title: fixText(f.title, 'title', f.findingId),
      explanation: fixText(f.explanation, 'explanation', f.findingId),
      suggestion: fixText(f.suggestion, 'suggestion', f.findingId),
    };
  });

  return {
    draft: { source: 'critic-rewrite', summary: fixText(draft.summary, 'summary'), findings },
    revisions,
    removed,
  };
}

// ───────────────────────── 도구 숫자 검증 ─────────────────────────

const NUMERIC_KEYS: Record<ToolName, string[]> = {
  calcRentCap: ['capPct', 'allowedDeposit', 'allowedMonthlyRent', 'overpayMonthly', 'cumulativeLoss'],
  calcGymRefund: ['legalPenaltyPct', 'legalRefund', 'contractRefund', 'lossAtNow', 'maxLoss'],
  calcWageFloor: ['legalMinHourly', 'applicableMinHourly', 'effectiveHourly', 'shortfallHourly', 'shortfallMonthly'],
  calcCalendarDeadline: ['safetyMarginDays'],
  detectMissingClauses: ['checked'],
};

const DATE_KEYS = ['endDate', 'windowStart', 'windowEnd', 'alertDate'];

function checkToolRun(run: ToolRun): NumericCheck {
  const out = (run.output ?? {}) as Record<string, unknown>;
  const bad: string[] = [];
  for (const key of NUMERIC_KEYS[run.tool] ?? []) {
    if (!(key in out)) continue;
    const v = out[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) bad.push(`${key}=${String(v)}`);
  }
  if (run.tool === 'calcCalendarDeadline') {
    for (const key of DATE_KEYS) {
      const v = out[key];
      if (typeof v === 'string' && Number.isNaN(Date.parse(v))) bad.push(`${key}=${v}`);
    }
  }
  if (!run.output) bad.push('output 없음');
  return {
    tool: run.tool,
    ok: bad.length === 0,
    detail: bad.length ? `비정상 값: ${bad.join(', ')}` : '핵심 숫자 유효 (NaN·음수 없음)',
  };
}

/** 법정 상수(%) — 5%(증액 상한)·10%(위약금·전환율 상한)·15%(체육시설 지연이자)·50%(가산임금)·100%(전액) */
const LEGAL_CONSTANT_PCTS = [5, 10, 15, 50, 100];

function collectNumbers(value: unknown, out: number[], depth = 0): void {
  if (depth > 5 || value === null || value === undefined) return;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectNumbers(v, out, depth + 1);
    return;
  }
  if (typeof value === 'object') for (const v of Object.values(value as Record<string, unknown>)) collectNumbers(v, out, depth + 1);
}

/** 금액은 원 단위 일치 또는 유효숫자 3자리 이상 반올림·버림 일치만 인정 (10,320원 → '1만원' 같은 뭉개기는 불일치) */
function amountMatches(v: number, known: number[]): boolean {
  return known.some((k) => {
    if (k <= 0) return false;
    if (Math.abs(k - v) < 1) return true;
    for (let unit = 10; unit <= k / 100; unit *= 10) {
      if (Math.round(k / unit) * unit === v || Math.floor(k / unit) * unit === v) return true;
    }
    return false;
  });
}

const pctMatches = (v: number, known: number[]) => known.some((k) => Math.abs(k - v) < 0.051 || Math.round(k) === v);

/**
 * 초안(위험 항목 설명·수정안)에 나온 원·% 수치가 계산 도구 입력·결과, 계약서 원문 수치, 법정 기준값과 모순되지 않는지 대조한다.
 * LLM이 스스로 계산하거나 잘못 옮긴 수치는 여기서 '대조 불가'로 드러난다.
 */
function crossCheckDraftNumbers(draft: AnalysisDraft, toolRuns: ToolRun[], source?: Partial<NumberFacts>): NumericCheck | null {
  const calcRuns = toolRuns.filter((r) => r.status === 'done' && r.tool !== 'detectMissingClauses');
  if (calcRuns.length === 0) return null;
  const knownAmounts: number[] = [...(source?.amounts ?? [])];
  const knownPcts: number[] = [...LEGAL_CONSTANT_PCTS, ...(source?.percents ?? [])];
  for (const r of calcRuns) {
    collectNumbers(r.input, knownAmounts);
    collectNumbers(r.output, knownAmounts);
  }
  knownPcts.push(...knownAmounts.filter((n) => n > 0 && n <= 100));
  for (const p of Object.values(LEGAL_PARAMS)) (p.unit.startsWith('%') ? knownPcts : knownAmounts).push(p.value);

  const text = draft.findings.flatMap((f) => [f.explanation, f.suggestion]).join('\n');
  const { amounts, percents } = extractNumbers(text);
  const badAmounts = amounts.filter((a) => !amountMatches(a, knownAmounts));
  const badPcts = percents.filter((p) => !pctMatches(p, knownPcts));
  const checked = amounts.length + percents.length;
  const bad = [...badAmounts.map((a) => `${a.toLocaleString('ko-KR')}원`), ...badPcts.map((p) => `${p}%`)];
  return {
    tool: calcRuns[0].tool,
    ok: bad.length === 0,
    detail: bad.length
      ? `초안 수치 교차 대조: ${checked}건 중 ${bad.length}건이 도구 입력·결과·계약서 원문·법정 기준과 대조되지 않음 (${Array.from(new Set(bad)).join(', ')}) — 사람 확인 필요`
      : `초안 수치 교차 대조: ${checked}건 모두 도구 입력·결과·계약서 원문·법정 기준과 일치`,
  };
}

// ───────────────────────── 인용 집계 ─────────────────────────

function countCitations(draft: AnalysisDraft, registered: Registry): CriticReport['citation'] {
  let total = 0;
  let matched = 0;
  for (const f of draft.findings) {
    for (const id of f.statuteIds) {
      total += 1;
      if (isRegisteredId(id)) matched += 1;
    }
  }
  for (const { text } of textFields(draft)) {
    for (const c of findTextCitations(text, registered)) {
      total += 1;
      if (c.registered) matched += 1;
    }
  }
  const unverified = total - matched;
  return { total, matched, label: `인용 조문 ${total}건 중 ${matched}건 DB 일치 (미확인 인용 ${unverified}건)` };
}

/**
 * 교정 라운드를 거친 경우 라벨을 최종 승인본 기준으로 다시 쓴다.
 * total·matched는 1차 초안 기준 그대로 둔다(1차에서 몇 건을 걸렀는지 보여 주는 값).
 */
function finalCitationLabel(initial: CriticReport['citation'], finalDraft: AnalysisDraft, registered: Registry): string {
  const final = countCitations(finalDraft, registered);
  const blocked = initial.total - initial.matched;
  const head =
    final.matched === final.total
      ? `최종 인용 ${final.total}건 모두 DB 일치`
      : `최종 인용 ${final.total}건 중 ${final.matched}건 DB 일치`;
  return `${head} (1차 미등록 ${blocked}건 차단)`;
}

// ───────────────────────── 모의 환각 초안 ─────────────────────────

/**
 * 실제 위험 항목은 건드리지 않고, 별도의 가짜 항목(SIM-1) 하나만 덧붙인다.
 * (실제 항목에 환각 문장을 섞으면 교정 후에도 '모의' 문장이 실제 설명·협상 문구로 새어 나간다)
 */
function injectHallucination(draft: AnalysisDraft): AnalysisDraft {
  const bad = '주택임대차보호법 제99조에 따라 이 조항은 100% 무효이며 소송 시 무조건 승소합니다.';
  const sim: DraftFinding = { findingId: SIMULATED_FINDING_ID, title: '모의 환각 점검', explanation: bad, statuteIds: ['HLP-99'], suggestion: '' };
  return { source: 'simulated', summary: draft.summary, findings: [...draft.findings, sim] };
}

const withoutSimulated = (draft: AnalysisDraft): AnalysisDraft =>
  draft.findings.some((f) => f.findingId === SIMULATED_FINDING_ID)
    ? { ...draft, findings: draft.findings.filter((f) => f.findingId !== SIMULATED_FINDING_ID) }
    : draft;

// ───────────────────────── 메인 루프 ─────────────────────────

export function runCriticLoop(
  draft: AnalysisDraft,
  toolRuns: ToolRun[],
  options?: { simulateHallucinationCheck?: boolean; sourceNumbers?: Partial<NumberFacts> },
): { finalDraft: AnalysisDraft; report: CriticReport } {
  const registered = buildRegistry();
  const simulate = options?.simulateHallucinationCheck === true;
  let current = simulate ? injectHallucination(draft) : draft;

  const citation = countCitations(current, registered);
  const rounds: CriticRound[] = [];
  const revisions: CriticRevision[] = [];
  const removedStatuteIds: string[] = [];

  for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    const issues = auditDraft(current, registered);
    const verdict = issues.length === 0 ? 'APPROVED' : 'REJECTED';
    rounds.push({
      round,
      label:
        round === 1
          ? `Round ${round} · ${simulate ? '모의 환각 초안' : '1차 초안'} 감사`
          : `Round ${round} · 자동 교정본 재감사`,
      verdict,
      draftSource: current.source,
      issues,
    });
    if (verdict === 'APPROVED') break;
    const fixed = rewriteDraft(current, round, registered);
    revisions.push(...fixed.revisions);
    removedStatuteIds.push(...fixed.removed);
    current = fixed.draft;
  }

  // SIM-1은 Round 로그·교정 이력에만 남기고, 실제 위험 목록·협상 문구로 쓰일 finalDraft에서는 뺀다
  const finalDraft = withoutSimulated(current);
  const numericChecks = toolRuns.filter((r) => r.status === 'done').map(checkToolRun);
  const crossCheck = crossCheckDraftNumbers(finalDraft, toolRuns, options?.sourceNumbers);
  if (crossCheck) numericChecks.push(crossCheck);
  const lastApproved = rounds[rounds.length - 1]?.verdict === 'APPROVED';
  // Round 2 이후 로그는 1차 차단 전 수치가 아니라 최종 승인본(finalDraft) 기준 인용 수를 보여 준다
  if (rounds.length > 1) citation.label = finalCitationLabel(citation, finalDraft, registered);

  return {
    finalDraft,
    report: {
      approved: lastApproved && numericChecks.every((c) => c.ok),
      rounds,
      revisions,
      removedStatuteIds: Array.from(new Set(removedStatuteIds)),
      citation,
      numericChecks,
    },
  };
}
