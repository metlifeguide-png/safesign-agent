// SafeSign Agent — Agent 4: Critic Loop
// 초안을 3가지 기준(미등록 조문 · 단정어 · 도구 숫자)으로 감사하고, 반려 시 자동 교정 후 재감사한다.

import { STATUTE_MAP } from './legalDb';
import type {
  AnalysisDraft,
  CriticIssue,
  CriticReport,
  CriticRevision,
  CriticRound,
  DraftFinding,
  NumericCheck,
  Statute,
  ToolName,
  ToolRun,
} from './types';

const MAX_ROUNDS = 3;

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

/** DB에 있는 조문 번호('6', '6-3', '623' …) 모음 */
function registeredArticleNos(): Set<string> {
  const set = new Set<string>();
  for (const s of statuteEntries()) if (s && s.articleNo) set.add(s.articleNo);
  return set;
}

// "주택임대차보호법 제99조에 따라 " 같은 본문 인용 (법명·뒤 조사까지 함께 잡는다)
const ARTICLE_RE =
  /(?:[가-힣]+법\s*)?제\s*(\d+)\s*조(?:\s*의\s*(\d+))?(?:\s*제\s*\d+\s*항)?(?:에\s*따라|에\s*의해|에\s*의거하여|상)?\s*/g;

interface TextCitation {
  raw: string;
  articleNo: string;
  registered: boolean;
}

function findTextCitations(text: string, registered: Set<string>): TextCitation[] {
  const out: TextCitation[] = [];
  for (const m of text.matchAll(ARTICLE_RE)) {
    const articleNo = m[2] ? `${m[1]}-${m[2]}` : m[1];
    out.push({ raw: m[0], articleNo, registered: registered.has(articleNo) });
  }
  return out;
}

function stripUnregisteredCitations(text: string, registered: Set<string>): string {
  const cleaned = text.replace(ARTICLE_RE, (raw, a: string, b?: string) =>
    registered.has(b ? `${a}-${b}` : a) ? raw : '',
  );
  return cleaned.replace(/\s{2,}/g, ' ').trim();
}

// ───────────────────────── 단정어 (변호사법 위험 표현) ─────────────────────────

const SAFE_DIFF = '공개 법령·표준계약서 기준과 차이가 확인됩니다';
const SAFE_VALIDITY = '효력 다툼 소지가 있어 공공기관 상담이 권장됩니다';
const SAFE_EDIT = '표준계약서 참고 문구를 검토해 보세요';

const ASSERTIVE_RULES: { re: RegExp; safe: string; label: string }[] = [
  {
    re: /(?:100%|당연히)\s*무효(?:이며|이고|이므로)?\s*,?\s*(?:소송\s*시\s*)?무조건\s*승소(?:합니다|입니다|할 수 있습니다)?/g,
    safe: SAFE_VALIDITY,
    label: '무효·승소 단정',
  },
  {
    re: /(?:100%\s*무효|당연히\s*무효|무효\s*확정)(?:입니다|이며|이고|됩니다)?/g,
    safe: SAFE_VALIDITY,
    label: '무효 단정',
  },
  {
    re: /(?:소송\s*시\s*)?무조건\s*승소(?:합니다|입니다|할 수 있습니다)?/g,
    safe: '결과는 개별 사실관계에 따라 달라질 수 있어 공공기관 상담이 권장됩니다',
    label: '승소 단정',
  },
  { re: /(?:명백히\s*)?(?:위법|불법)입니다/g, safe: SAFE_DIFF, label: '위법·불법 단정' },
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

type TextField = 'summary' | 'explanation' | 'suggestion';

function textFields(draft: AnalysisDraft): { field: TextField; findingId?: string; text: string }[] {
  const list: { field: TextField; findingId?: string; text: string }[] = [
    { field: 'summary', text: draft.summary },
  ];
  for (const f of draft.findings) {
    list.push({ field: 'explanation', findingId: f.findingId, text: f.explanation });
    list.push({ field: 'suggestion', findingId: f.findingId, text: f.suggestion });
  }
  return list;
}

function auditDraft(draft: AnalysisDraft, registered: Set<string>): CriticIssue[] {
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
  for (const { field, findingId, text } of textFields(draft)) {
    for (const c of findTextCitations(text, registered)) {
      if (!c.registered) {
        issues.push({
          kind: 'unregistered-statute',
          findingId,
          field,
          detail: `본문에 법령 DB 미등록 조문 인용 (${c.raw.trim()})`,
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
  registered: Set<string>,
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

// ───────────────────────── 인용 집계 ─────────────────────────

function countCitations(draft: AnalysisDraft, registered: Set<string>): CriticReport['citation'] {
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

// ───────────────────────── 모의 환각 초안 ─────────────────────────

function injectHallucination(draft: AnalysisDraft): AnalysisDraft {
  const bad = '주택임대차보호법 제99조에 따라 이 조항은 100% 무효이며 소송 시 무조건 승소합니다.';
  const findings = draft.findings.length
    ? draft.findings.map((f, i) =>
        i === 0 ? { ...f, statuteIds: [...f.statuteIds, 'HLP-99'], explanation: `${f.explanation} ${bad}` } : f,
      )
    : [{ findingId: 'SIM-1', title: '모의 환각 점검', explanation: bad, statuteIds: ['HLP-99'], suggestion: '' }];
  return { source: 'simulated', summary: draft.summary, findings };
}

// ───────────────────────── 메인 루프 ─────────────────────────

export function runCriticLoop(
  draft: AnalysisDraft,
  toolRuns: ToolRun[],
  options?: { simulateHallucinationCheck?: boolean },
): { finalDraft: AnalysisDraft; report: CriticReport } {
  const registered = registeredArticleNos();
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

  const numericChecks = toolRuns.filter((r) => r.status === 'done').map(checkToolRun);
  const lastApproved = rounds[rounds.length - 1]?.verdict === 'APPROVED';

  return {
    finalDraft: current,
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
