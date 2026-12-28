// SafeSign Agent — 조항 단위 60건 정량 벤치마크 + Critic 반려→재실행 루프 검증
// 임대차·헬스장·근로 각 위험 10건 + 정상 10건 (총 위험 30 · 정상 30)
// 판정: scanToxicClauses가 그 조항에서 위험 후보를 1건 이상 내면 "위험"으로 본다.

import { describe, expect, it } from 'vitest';
import { scanToxicClauses } from '../src/agent/ragEngine';
import { runCriticLoop } from '../src/agent/critic';
import { analyzeContract } from '../src/agent/orchestrator';
import { calcRentCapTool } from '../src/agent/tools';
import type { AnalysisDraft, KnownContractType, RuleContext, ToolRun } from '../src/agent/types';

interface BenchCase {
  id: string;
  type: KnownContractType;
  risky: boolean;
  /** 위험 조항이면 잡혀야 할 규칙 ID */
  expectRule?: string;
  text: string;
}

const RULE_CTX: Record<KnownContractType, RuleContext> = {
  lease: { leaseStage: 'renewal', minHourly: 10_320 },
  gym: { isBusinessTerms: true, minHourly: 10_320 },
  employment: { employeeCount: 10, minHourly: 10_320 },
};

const risky = (id: string, type: KnownContractType, expectRule: string, text: string): BenchCase => ({ id, type, risky: true, expectRule, text });
const normal = (id: string, type: KnownContractType, text: string): BenchCase => ({ id, type, risky: false, text });

const CASES: BenchCase[] = [
  // ── 임대차 위험 10 ──
  risky('L-R01', 'lease', 'LEASE-RENT-CAP', '임대인은 갱신 시 보증금을 10% 인상한다.'),
  risky('L-R02', 'lease', 'LEASE-RENT-CAP', '월세는 기존 50만원에서 60만원으로 인상한다.'),
  risky('L-R03', 'lease', 'LEASE-CONVERSION', '보증금 1억원을 월세로 전환하면서 월세 70만원을 추가한다.'),
  risky('L-R04', 'lease', 'LEASE-CONVERSION', '전월세 전환율은 연 8%로 한다.'),
  risky('L-R05', 'lease', 'LEASE-REPAIR', '보일러, 배관 등 모든 수리 비용은 임차인이 전액 부담한다.'),
  risky('L-R06', 'lease', 'LEASE-REPAIR', '임차인은 주요 설비를 포함한 일체의 수선을 책임진다.'),
  risky('L-R07', 'lease', 'LEASE-FORFEIT', '임대인은 사유를 불문하고 언제든지 계약을 해지할 수 있다.'),
  risky('L-R08', 'lease', 'LEASE-FORFEIT', '계약 해지 시 보증금은 임대인에게 귀속되어 반환하지 않는다.'),
  risky('L-R09', 'lease', 'LEASE-REGISTRATION', '임차인은 잔금일 이후에도 전입신고를 할 수 없다.'),
  risky('L-R10', 'lease', 'LEASE-RENEWAL', '임차인은 계약갱신요구권을 포기한다.'),
  // ── 임대차 정상 10 ──
  normal('L-N01', 'lease', '보증금은 1억원으로 하고 잔금일에 지급한다.'),
  normal('L-N02', 'lease', '갱신 시 차임 증액은 기존 차임의 5% 이내로 한다.'),
  normal('L-N03', 'lease', '임대인은 보일러, 배관 등 주요 설비의 수선을 부담한다.'),
  normal('L-N04', 'lease', '임차인은 전구 등 소모품의 교체 비용을 부담한다.'),
  normal('L-N05', 'lease', '임대인은 계약 종료 시 보증금을 지체 없이 반환한다.'),
  normal('L-N06', 'lease', '임대인은 임차인의 전입신고와 확정일자 취득에 협조한다.'),
  normal('L-N07', 'lease', '임차인은 주택임대차보호법에 따라 계약갱신요구권을 행사할 수 있다.'),
  normal('L-N08', 'lease', '임차인이 차임을 2기 이상 연체하면 임대인은 계약을 해지할 수 있다.'),
  normal('L-N09', 'lease', '월세는 매월 25일에 임대인 계좌로 지급한다.'),
  normal('L-N10', 'lease', '임대차 기간은 2027년 5월 1일부터 2029년 4월 30일까지로 한다.'),

  // ── 헬스장 위험 10 ──
  risky('G-R01', 'gym', 'GYM-NO-REFUND', '회원권은 어떠한 경우에도 환불이 불가하다.'),
  risky('G-R02', 'gym', 'GYM-NO-REFUND', '중도 해지는 불가하며 잔여 기간은 소멸한다.'),
  risky('G-R03', 'gym', 'GYM-PENALTY', '해지 시 위약금은 총 결제금액의 30%로 한다.'),
  risky('G-R04', 'gym', 'GYM-PENALTY', '중도 해지 수수료 50%를 공제한다.'),
  risky('G-R05', 'gym', 'GYM-LIST-PRICE', '환불 시 이용 기간은 정가 기준으로 계산하여 공제한다.'),
  risky('G-R06', 'gym', 'GYM-LIST-PRICE', '할인 회원권을 해지하면 정가 월 20만원으로 이용분을 차감한다.'),
  risky('G-R07', 'gym', 'GYM-CLOSURE', '센터 폐업 시 잔여 이용료는 환불하지 않는다.'),
  risky('G-R08', 'gym', 'GYM-CLOSURE', '사업자 사정으로 휴업하는 경우에도 보상은 없다.'),
  risky('G-R09', 'gym', 'GYM-TRANSFER', '회원권의 양도 및 휴회는 일체 불가하다.'),
  risky('G-R10', 'gym', 'GYM-TRANSFER', '남은 이용 기간의 금액은 반환하지 않고 몰수한다.'),
  // ── 헬스장 정상 10 ──
  normal('G-N01', 'gym', '회원은 계약기간 중 언제든지 해지할 수 있다.'),
  normal('G-N02', 'gym', '중도 해지 시 위약금은 총 이용금액의 10% 이내로 한다.'),
  normal('G-N03', 'gym', '이용 기간 공제는 실제 결제 금액을 기준으로 계산한다.'),
  normal('G-N04', 'gym', '사업자의 폐업 시 잔여 이용료를 전액 환불한다.'),
  normal('G-N05', 'gym', '회원은 질병 등 부득이한 사유가 있으면 휴회를 신청할 수 있다.'),
  normal('G-N06', 'gym', '회원권 양도는 센터에 신청하면 가능하다.'),
  normal('G-N07', 'gym', '이용 시간은 오전 6시부터 오후 11시까지로 한다.'),
  normal('G-N08', 'gym', '월 이용료는 매월 1일에 자동 결제된다.'),
  normal('G-N09', 'gym', '회원이 해지를 요청하면 이용일수와 위약금을 공제한 후 3영업일 이내에 환불한다.'),
  normal('G-N10', 'gym', '환불 시 이용분은 정가가 아닌 실제 결제 금액으로 계산한다.'),

  // ── 근로 위험 10 ──
  risky('E-R01', 'employment', 'EMP-MIN-WAGE', '시급은 9,500원으로 한다.'),
  risky('E-R02', 'employment', 'EMP-MIN-WAGE', '월급은 주 40시간 기준 180만원으로 한다.'),
  risky('E-R03', 'employment', 'EMP-PENALTY', '지각 3회 시 일급의 10%를 벌금으로 공제한다.'),
  risky('E-R04', 'employment', 'EMP-PENALTY', '근로자가 1년 이내 중도 퇴사하면 교육비 200만원을 손해배상으로 지급하여야 한다.'),
  risky('E-R05', 'employment', 'EMP-PENALTY', '무단 결근 시 위약금 50만원을 물어야 한다.'),
  risky('E-R06', 'employment', 'EMP-OVERTIME', '연장근로 수당은 지급하지 않는다.'),
  risky('E-R07', 'employment', 'EMP-OVERTIME', '월 급여에는 연장·야간·휴일 수당이 모두 포함된 것으로 본다.'),
  risky('E-R08', 'employment', 'EMP-OVERTIME', '임금은 포괄임금으로 산정하며 별도 수당은 없다.'),
  risky('E-R09', 'employment', 'EMP-NO-CONTRACT', '근로계약서는 작성하지 않고 구두로 합의한다.'),
  risky('E-R10', 'employment', 'EMP-HOLIDAY-PAY', '주휴수당은 시급에 포함하여 별도로 지급하지 않는다.'),
  // ── 근로 정상 10 ──
  normal('E-N01', 'employment', '시급은 11,000원으로 한다.'),
  normal('E-N02', 'employment', '월급은 주 40시간 기준 230만원으로 한다.'),
  normal('E-N03', 'employment', '사용자는 근로계약서를 작성하여 근로자에게 1부를 교부한다.'),
  normal('E-N04', 'employment', '연장·야간·휴일근로에는 통상임금의 50%를 가산하여 지급한다.'),
  normal('E-N05', 'employment', '주휴수당과 연차유급휴가는 근로기준법에 따라 별도로 지급·부여한다.'),
  normal('E-N06', 'employment', '임금은 매월 10일 근로자 명의 계좌로 지급한다.'),
  normal('E-N07', 'employment', '근로자는 회사의 정당한 업무 지시에 따른다.'),
  normal('E-N08', 'employment', '소정근로시간은 1일 8시간, 주 40시간으로 한다.'),
  normal('E-N09', 'employment', '사용자는 근로기준법 제20조를 준수하여 위약금을 예정하지 않는다.'),
  normal('E-N10', 'employment', '휴게시간은 근로시간 도중 1시간을 부여한다.'),
];

interface Outcome {
  c: BenchCase;
  predicted: boolean;
  ruleIds: string[];
}

function evaluate(cases: BenchCase[]): Outcome[] {
  return cases.map((c) => {
    const scan = scanToxicClauses(c.text, c.type, RULE_CTX[c.type]);
    const ruleIds = Array.from(new Set(scan.findings.map((f) => f.ruleId)));
    return { c, predicted: ruleIds.length > 0, ruleIds };
  });
}

interface Metrics {
  total: number;
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  precision: number;
  recall: number;
  fpr: number;
  specificity: number;
  f1: number;
  accuracy: number;
}

const r4 = (n: number) => Math.round(n * 10_000) / 10_000;

function metricsOf(outcomes: Outcome[]): Metrics {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (const o of outcomes) {
    if (o.c.risky && o.predicted) tp += 1;
    else if (!o.c.risky && o.predicted) fp += 1;
    else if (!o.c.risky && !o.predicted) tn += 1;
    else fn += 1;
  }
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  const fpr = fp + tn === 0 ? 0 : fp / (fp + tn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return {
    total: outcomes.length,
    tp,
    fp,
    tn,
    fn,
    precision: r4(precision),
    recall: r4(recall),
    fpr: r4(fpr),
    specificity: r4(1 - fpr),
    f1: r4(f1),
    accuracy: r4((tp + tn) / Math.max(1, outcomes.length)),
  };
}

describe('조항 단위 60건 정량 벤치마크', () => {
  const outcomes = evaluate(CASES);
  const overall = metricsOf(outcomes);
  const byType = (['lease', 'gym', 'employment'] as KnownContractType[]).map((t) => ({
    type: t,
    ...metricsOf(outcomes.filter((o) => o.c.type === t)),
  }));
  const riskyOutcomes = outcomes.filter((o) => o.c.risky);
  const ruleHits = riskyOutcomes.filter((o) => o.c.expectRule && o.ruleIds.includes(o.c.expectRule)).length;
  const errors = outcomes
    .filter((o) => o.c.risky !== o.predicted)
    .map((o) => ({ id: o.c.id, expected: o.c.risky ? 'risky' : 'normal', got: o.ruleIds }));

  it('데이터셋 구성: 유형별 위험 10 · 정상 10, 총 위험 30 · 정상 30', () => {
    expect(CASES).toHaveLength(60);
    expect(new Set(CASES.map((c) => c.id)).size).toBe(60);
    for (const t of ['lease', 'gym', 'employment'] as KnownContractType[]) {
      expect(CASES.filter((c) => c.type === t && c.risky)).toHaveLength(10);
      expect(CASES.filter((c) => c.type === t && !c.risky)).toHaveLength(10);
    }
  });

  it('정밀도·재현율 85% 이상, 오탐률 15% 이하 (특이도 85% 이상)', () => {
    const summary = {
      benchmark: 'SafeSign clause-level 60',
      overall,
      byType,
      expectedRuleHitRate: r4(ruleHits / Math.max(1, riskyOutcomes.length)),
      errors,
    };
    // 심사·보고서용 요약 (npx vitest run tests/benchmark.test.ts 로 확인)
    console.log(JSON.stringify(summary, null, 2));

    expect(overall.tp + overall.fn).toBe(30);
    expect(overall.tn + overall.fp).toBe(30);
    expect(overall.precision).toBeGreaterThanOrEqual(0.85);
    expect(overall.recall).toBeGreaterThanOrEqual(0.85);
    expect(overall.fpr).toBeLessThanOrEqual(0.15);
    expect(overall.specificity).toBeGreaterThanOrEqual(0.85);
  });

  it('유형별로도 재현율 85% 이상 · 오탐률 15% 이하', () => {
    for (const m of byType) {
      expect(m.recall, `${m.type} recall`).toBeGreaterThanOrEqual(0.85);
      expect(m.fpr, `${m.type} fpr`).toBeLessThanOrEqual(0.15);
    }
  });

  it('위험 조항은 의도한 규칙으로 잡힌다 (규칙 적중률 85% 이상)', () => {
    expect(ruleHits / riskyOutcomes.length).toBeGreaterThanOrEqual(0.85);
  });

  it('조건 스위치: 신규 계약이면 증액 규칙은 탐지 대신 스킵 사유로 남는다', () => {
    const scan = scanToxicClauses('임대인은 갱신 시 보증금을 10% 인상한다.', 'lease', { leaseStage: 'new', minHourly: 10_320 });
    expect(scan.findings.map((f) => f.ruleId)).not.toContain('LEASE-RENT-CAP');
    expect(scan.skipped.map((s) => s.ruleId)).toContain('LEASE-RENT-CAP');
  });

  it('조건 스위치: 상시 5인 미만이면 가산수당 규칙은 스킵된다', () => {
    const scan = scanToxicClauses('연장근로 수당은 지급하지 않는다.', 'employment', { employeeCount: 4, minHourly: 10_320 });
    expect(scan.findings).toHaveLength(0);
    expect(scan.skipped.map((s) => s.ruleId)).toContain('EMP-OVERTIME');
  });
});

// ───────────────────────── Critic 반려 → 재실행 루프 ─────────────────────────

describe('Critic 반려→자동 교정→재감사 루프', () => {
  const baseDraft: AnalysisDraft = {
    source: 'local',
    summary: '주택 임대차 계약로 분류했습니다. 공개 기준과 차이가 있을 수 있는 조항 1건을 찾았습니다.',
    findings: [
      {
        findingId: 'LEASE-RENT-CAP#1',
        title: '5% 초과 차임·보증금 증액',
        explanation: '증액 폭이 공개 법령 기준과 차이가 확인됩니다.',
        statuteIds: ['HLP-7', 'HLP-10'],
        suggestion: '증액 폭을 5% 이내로 조정해 달라고 요청해 보세요.',
      },
    ],
  };

  const rentOutput = calcRentCapTool({
    stage: 'renewal',
    oldDeposit: 100_000_000,
    newDeposit: 120_000_000,
    oldMonthlyRent: 0,
    newMonthlyRent: 0,
    baseRate: 3.25,
  });
  const toolRuns: ToolRun[] = [{ tool: 'calcRentCap', status: 'done', output: rentOutput, durationMs: 0 }];

  it('simulateHallucinationCheck: true → Round 1 REJECTED → Round 2 APPROVED', () => {
    const { finalDraft, report } = runCriticLoop(baseDraft, toolRuns, { simulateHallucinationCheck: true });

    expect(report.rounds).toHaveLength(2);
    const [r1, r2] = report.rounds;
    expect(r1.verdict).toBe('REJECTED');
    expect(r1.draftSource).toBe('simulated');
    const kinds = new Set(r1.issues.map((i) => i.kind));
    expect(kinds.has('unregistered-statute')).toBe(true);
    expect(kinds.has('assertive-language')).toBe(true);

    expect(r2.verdict).toBe('APPROVED');
    expect(r2.draftSource).toBe('critic-rewrite');
    expect(r2.issues).toHaveLength(0);
    expect(report.approved).toBe(true);

    // 미등록 조문 제거 · 모의 항목(SIM-1)은 finalDraft에서 빠지고 실제 항목은 원래 설명 그대로
    expect(report.removedStatuteIds).toEqual(['HLP-99']);
    expect(finalDraft.findings.map((f) => f.findingId)).toEqual(['LEASE-RENT-CAP#1']);
    expect(finalDraft.findings[0].statuteIds).toEqual(['HLP-7', 'HLP-10']);
    expect(finalDraft.findings[0].explanation).toBe(baseDraft.findings[0].explanation);
    // 본문 미등록 인용·단정어 교정은 SIM-1 교정 이력(revisions)에서 확인
    const simFix = report.revisions.find((v) => v.findingId === 'SIM-1' && v.field === 'explanation');
    expect(simFix?.after).not.toContain('제99조');
    expect(simFix?.after).not.toContain('100% 무효');
    expect(simFix?.after).not.toContain('무조건 승소');
    expect(simFix?.after).toContain('공공기관 상담이 권장됩니다');
    // 교정 이력 (statuteIds + explanation)
    expect(report.revisions.map((v) => v.field)).toEqual(expect.arrayContaining(['statuteIds', 'explanation']));
    expect(report.revisions.every((v) => v.round === 1)).toBe(true);
    // 인용 집계: 모의 초안 기준 4건(ID 3 + 본문 1) 중 2건 일치
    expect(report.citation.total).toBe(4);
    expect(report.citation.matched).toBe(2);
    // 도구 숫자 검증 (도구 결과 NaN·음수 점검 + 초안 수치 교차 대조)
    expect(report.numericChecks[0]).toEqual(expect.objectContaining({ tool: 'calcRentCap', ok: true }));
    expect(report.numericChecks.every((c) => c.ok)).toBe(true);
  });

  it('정상 초안은 Round 1에서 바로 APPROVED (교정 없음)', () => {
    const { finalDraft, report } = runCriticLoop(baseDraft, toolRuns);
    expect(report.rounds).toHaveLength(1);
    expect(report.rounds[0].verdict).toBe('APPROVED');
    expect(report.revisions).toHaveLength(0);
    expect(finalDraft).toBe(baseDraft);
  });

  it('DB에 등록된 조문 인용(제7조)은 반려하지 않는다', () => {
    const draft: AnalysisDraft = {
      ...baseDraft,
      findings: [{ ...baseDraft.findings[0], explanation: '주택임대차보호법 제7조에 따라 증액 상한과 차이가 확인됩니다.' }],
    };
    const { report } = runCriticLoop(draft, toolRuns);
    expect(report.rounds[0].verdict).toBe('APPROVED');
  });

  it('도구 숫자가 비정상(NaN)이면 문장이 통과해도 최종 승인하지 않는다', () => {
    const badRuns: ToolRun[] = [{ tool: 'calcGymRefund', status: 'done', output: { legalRefund: Number.NaN }, durationMs: 0 }];
    const { report } = runCriticLoop(baseDraft, badRuns);
    expect(report.rounds[0].verdict).toBe('APPROVED');
    expect(report.numericChecks[0].ok).toBe(false);
    expect(report.approved).toBe(false);
  });

  it('전체 파이프라인(analyzeContract)에서도 rejected → retry → approved 가 추적된다', async () => {
    const text = [
      '주택 임대차 계약서',
      '임대인(갑): 김철수 (010-1234-5678)',
      '임차인(을): 이영희',
      '제1조 보증금은 기존 1억원에서 1억 2천만원으로 증액한다.',
      '제2조 임대차 기간은 2027년 4월 30일까지로 한다.',
      '제3조 임차인은 계약갱신요구권을 포기한다.',
    ].join('\n');
    const report = await analyzeContract(
      text,
      { contractType: 'lease', lease: { stage: 'renewal' } },
      { simulateHallucinationCheck: true, now: new Date('2026-12-28T00:00:00Z') },
    );

    expect(report.critic.rounds[0].verdict).toBe('REJECTED');
    expect(report.critic.rounds[1].verdict).toBe('APPROVED');
    expect(report.critic.approved).toBe(true);
    const criticStatuses = report.trace.filter((s) => s.agent === 'CriticLoop').map((s) => s.status);
    expect(criticStatuses).toEqual(['rejected', 'retry', 'approved']);
    expect(report.draft.findings.flatMap((f) => f.statuteIds)).not.toContain('HLP-99');
    // LLM 미사용(로컬) · 전송 페이로드에 원문 PII 없음
    expect(report.llm.mode).toBe('local');
    expect(report.safePayloadJson).not.toContain('김철수');
    expect(report.safePayloadJson).not.toContain('010-1234-5678');
    expect(report.auditLog).not.toContain('김철수');
  });
});
