// SafeSign Agent — Legal RAG 엔진 (조항 분리 · 계약 분류 · 법령 검색 · 숫자 추출 · 독소조항 스캔)
// 원칙: 정답이 정해진 사실(금액·비율·날짜)은 코드가 계산하고, 문구는 "기준과의 차이" 톤으로만 쓴다.

import { LEGAL_PARAMS, STATUTES } from './legalDb';
import type {
  Clause,
  Classification,
  ContractType,
  ExtractedFacts,
  KnownContractType,
  NumberFacts,
  RiskFinding,
  RuleContext,
  Severity,
  SkippedRule,
  StatuteHit,
  ToxicScanResult,
} from './types';

// ───────────────────────── 1. 조항 분리 ─────────────────────────

const ARTICLE_RE = /^\s*(제\s*\d+\s*조(?:\s*의\s*\d+)?(?:\s*[(（][^)）]*[)）])?)/;
const ITEM_RE = /^\s*(?:\d{1,2}[.)]\s|[①-⑳]|[-•·*]\s)/;

function toSentences(lines: string[]): string[] {
  return lines
    .flatMap((l) => l.split(/(?<=[.!?。])\s+/))
    .map((s) => s.trim())
    .filter(Boolean);
}

export function splitClauses(text: string): Clause[] {
  const normalized = text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+(?=제\s*\d+\s*조(?:\s*의\s*\d+)?\s*[(（])/g, '\n')
    .replace(/[ \t]+(?=[①-⑳])/g, '\n');
  const clauses: Clause[] = [];
  let buf: string[] = [];
  let article: string | undefined;
  let heading: string | undefined;

  const flush = () => {
    const lines = buf.map((l) => l.trim()).filter(Boolean);
    buf = [];
    if (!lines.length) return;
    clauses.push({ index: clauses.length + 1, heading, text: lines.join(' '), sentences: toSentences(lines) });
  };

  for (const line of normalized.split('\n')) {
    if (!line.trim()) { flush(); continue; }
    const art = ARTICLE_RE.exec(line);
    if (art) {
      flush();
      article = art[1].replace(/\s+/g, ' ').trim();
      heading = article;
    } else if (ITEM_RE.test(line)) {
      flush();
      heading = article;
    } else if (!buf.length) {
      heading = article;
    }
    buf.push(line);
  }
  flush();
  return clauses;
}

// ───────────────────────── 2. 계약 유형 분류 ─────────────────────────

const TYPE_KEYWORDS: Record<KnownContractType, [string, number][]> = {
  lease: [
    ['임대인', 3], ['임차인', 3], ['임대차', 3], ['보증금', 2], ['월세', 2], ['전세', 2], ['차임', 2],
    ['전입신고', 2], ['확정일자', 3], ['수선', 1], ['원상복구', 2], ['갱신', 1],
  ],
  gym: [
    ['헬스장', 3], ['피트니스', 3], ['체력단련장', 3], ['회원권', 3], ['PT', 2], ['트레이너', 2],
    ['계속거래', 2], ['휴회', 2], ['중도해지', 1], ['환불', 1], ['정가', 1],
  ],
  employment: [
    ['근로계약서', 3], ['근로자', 3], ['소정근로시간', 3], ['시급', 3], ['임금', 2], ['월급', 2],
    ['연장근로', 2], ['주휴', 2], ['수습', 2], ['사용자', 1], ['퇴직', 1],
  ],
};

const countOf = (text: string, word: string) => text.split(word).length - 1;

export function classifyContract(text: string, forced?: ContractType | 'auto'): Classification {
  const scores = { lease: 0, gym: 0, employment: 0 } as Record<KnownContractType, number>;
  for (const type of Object.keys(TYPE_KEYWORDS) as KnownContractType[]) {
    for (const [word, weight] of TYPE_KEYWORDS[type]) scores[type] += countOf(text, word) * weight;
  }
  if (forced && forced !== 'auto') return { type: forced, confidence: 1, scores, forcedByUser: true };

  const ranked = (Object.entries(scores) as [KnownContractType, number][]).sort((a, b) => b[1] - a[1]);
  const total = ranked.reduce((sum, [, s]) => sum + s, 0);
  const [topType, topScore] = ranked[0];
  if (topScore < 3) return { type: 'unknown', confidence: 0, scores, forcedByUser: false };
  return { type: topType, confidence: Math.round((topScore / total) * 100) / 100, scores, forcedByUser: false };
}

// ───────────────────────── 3. 법령 검색 (BM25 · 한국어 2-gram) ─────────────────────────

function tokenize(s: string): string[] {
  const out: string[] = [];
  for (const w of s.toLowerCase().split(/[^0-9a-z가-힣]+/)) {
    if (w.length < 2) continue;
    out.push(w);
    if (w.length > 2) for (let i = 0; i + 1 < w.length; i++) out.push(w.slice(i, i + 2));
  }
  return out;
}

interface Doc { id: string; types: KnownContractType[]; tf: Map<string, number>; len: number }
let INDEX: { docs: Doc[]; df: Map<string, number>; avgLen: number } | null = null;

function getIndex() {
  if (INDEX) return INDEX;
  const df = new Map<string, number>();
  const docs = STATUTES.map((s): Doc => {
    const kw = s.keywords.join(' ');
    // 제목·키워드는 두 번 넣어 가중치를 높인다
    const toks = tokenize([s.title, s.title, kw, kw, s.summary, s.law, s.article].join(' '));
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    return { id: s.id, types: s.contractTypes, tf, len: toks.length };
  });
  const avgLen = docs.reduce((sum, d) => sum + d.len, 0) / Math.max(docs.length, 1);
  INDEX = { docs, df, avgLen };
  return INDEX;
}

const K1 = 1.2;
const B = 0.75;
const TYPE_BONUS = 1.25;

export function searchStatutes(query: string, contractType?: ContractType, topK = 3): StatuteHit[] {
  const { docs, df, avgLen } = getIndex();
  const terms = [...new Set(tokenize(query))];
  const N = docs.length;
  const hits: StatuteHit[] = [];
  for (const d of docs) {
    let score = 0;
    const matched: string[] = [];
    for (const t of terms) {
      const tf = d.tf.get(t);
      if (!tf) continue;
      const n = df.get(t) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += (idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * d.len) / avgLen));
      matched.push(t);
    }
    if (score <= 0) continue;
    if (contractType && contractType !== 'unknown' && d.types.includes(contractType)) score *= TYPE_BONUS;
    const matchedTerms = matched.sort((a, b) => b.length - a.length).slice(0, 8);
    hits.push({ id: d.id, score: Math.round(score * 1000) / 1000, matchedTerms });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, topK);
}

// ───────────────────────── 4. 숫자·사실 추출 ─────────────────────────

const UNIT = '(?:억|천만|백만|십만|만|천|백)';
const NUM = '\\d[\\d,]*(?:\\.\\d+)?';
const AMOUNT_RE = new RegExp(`(?<![\\d.,])(?:${NUM}\\s*${UNIT}\\s*)*${NUM}\\s*${UNIT}?\\s*원`, 'g');
const SMALL: Record<string, number> = { 천: 1000, 백: 100, 십: 10 };

/** '1억 1천만원' → 110000000, '3천500만원' → 35000000, '10,000원' → 10000 */
function parseAmount(raw: string): number {
  let total = 0;
  let group = 0;
  for (const m of raw.replace(/[,\s원]/g, '').matchAll(/(\d+(?:\.\d+)?)(억|천만|백만|십만|만|천|백)?/g)) {
    const n = parseFloat(m[1]);
    const u = m[2];
    if (u === '억') { total += (group + n) * 1e8; group = 0; }
    else if (u?.endsWith('만')) { total += (group + n * (u === '만' ? 1 : SMALL[u[0]])) * 1e4; group = 0; }
    else if (u) group += n * SMALL[u];
    else group += n;
  }
  return Math.round(total + group);
}

const amountsIn = (s: string) => [...s.matchAll(AMOUNT_RE)].map((m) => parseAmount(m[0])).filter((n) => n > 0);
const percentsIn = (s: string) => [...s.matchAll(/(\d+(?:\.\d+)?)\s*(?:%|％|퍼센트)/g)].map((m) => parseFloat(m[1]));
const monthsIn = (s: string) => [...s.matchAll(/(\d+)\s*개월/g)].map((m) => parseInt(m[1], 10));

function datesIn(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/(\d{4})\s*(?:[-./]|년)\s*(\d{1,2})\s*(?:[-./]|월)\s*(\d{1,2})\s*일?/g)) {
    const [y, mo, d] = [m[1], parseInt(m[2], 10), parseInt(m[3], 10)];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
    out.push(`${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
  }
  return out;
}

export function extractNumbers(text: string): NumberFacts {
  return { percents: percentsIn(text), amounts: amountsIn(text), months: monthsIn(text) };
}

/** 쉼표(천 단위 제외)·마침표(소수점 제외)·줄바꿈·'및' 단위로 잘게 나눈다 */
const pieces = (text: string) =>
  text.split(/\n|;|\.(?!\d)|,(?!\d{3})|\s(?:및|그리고)\s/).map((p) => p.trim()).filter(Boolean);

function put<T extends object, K extends keyof T>(obj: T, key: K, value: T[K] | undefined): void {
  if (value !== undefined && obj[key] === undefined) obj[key] = value;
}

const firstIn = <T>(ps: string[], re: RegExp, pick: (p: string) => T[]): T | undefined =>
  ps.filter((p) => re.test(p)).flatMap(pick)[0];
const maxIn = (ps: string[], re: RegExp, pick: (p: string) => number[]): number | undefined => {
  const vals = ps.filter((p) => re.test(p)).flatMap(pick);
  return vals.length ? Math.max(...vals) : undefined;
};

export function extractFactsFromText(text: string, contractType: ContractType): ExtractedFacts {
  const facts: ExtractedFacts = { lease: {}, gym: {}, employment: {} };
  const ps = pieces(text);

  if (contractType === 'lease') {
    const { lease } = facts;
    for (const p of ps) {
      const a = amountsIn(p);
      if (!a.length) continue;
      if (/전환/.test(p) && /보증금/.test(p) && a.length >= 2) {
        put(lease, 'conversion', { convertedDeposit: a[0], addedMonthlyRent: a[1] });
        continue;
      }
      const hasFrom = a.length >= 2 && /에서|→|->|기존|종전/.test(p);
      const [oldV, newV] = hasFrom ? [a[0], a[a.length - 1]] : [undefined, a[0]];
      if (/보증금|전세금/.test(p)) { put(lease, 'oldDeposit', oldV); put(lease, 'newDeposit', newV); }
      else if (/월세|차임|임대료/.test(p)) { put(lease, 'oldMonthlyRent', oldV); put(lease, 'newMonthlyRent', newV); }
    }
    if (/신규\s*계약|최초\s*계약/.test(text)) lease.stage = 'new';
    else if (/갱신|재계약|증액|인상/.test(text)) lease.stage = 'renewal';
    const endDates = ps.filter((p) => /까지|만료|종료|기간/.test(p)).flatMap(datesIn);
    const allDates = endDates.length ? endDates : datesIn(text);
    if (allDates.length) lease.endDate = [...allDates].sort().pop();
  }

  if (contractType === 'gym') {
    const { gym } = facts;
    gym.totalPrice = maxIn(ps.filter((p) => !/정가/.test(p)), /총|이용료|회원권|이용권|결제|대금|등록비|요금/, amountsIn);
    gym.contractMonths = maxIn(ps, /이용\s*기간|계약\s*기간|회원권|이용권|개월권|등록/, monthsIn) ?? maxIn(ps, /개월/, monthsIn);
    gym.usedMonths = firstIn(ps, /이용\s*후|사용\s*후|경과|이용한/, monthsIn);
    gym.listMonthlyPrice = firstIn(ps, /정가/, amountsIn);
    gym.contractPenaltyPct = firstIn(ps, /위약금|수수료|공제/, percentsIn);
    if (/정가[^.\n]{0,20}(기준|으로|적용)[^.\n]{0,30}(공제|차감|계산|환불)/.test(text) && !/정가가?\s*아닌/.test(text)) {
      gym.deductAtListPrice = true;
    }
    if (/약관|회원\s*(규약|규정)|이용\s*규정/.test(text)) gym.isBusinessTerms = true;
    for (const k of Object.keys(gym) as (keyof typeof gym)[]) if (gym[k] === undefined) delete gym[k];
  }

  if (contractType === 'employment') {
    const { employment: emp } = facts;
    put(emp, 'hourlyWage', firstIn(ps, /시급|시간당|시간급/, amountsIn));
    put(emp, 'monthlyWage', firstIn(ps, /월급|월\s*(?:급여|임금)|기본급/, amountsIn));
    const weekly = /주\s*(\d+(?:\.\d+)?)\s*시간/.exec(text);
    const days = /주\s*(\d)\s*일/.exec(text);
    const daily = /1일\s*(\d+(?:\.\d+)?)\s*시간/.exec(text);
    if (weekly) emp.weeklyHours = parseFloat(weekly[1]);
    else if (days && daily) emp.weeklyHours = parseInt(days[1], 10) * parseFloat(daily[1]);
    const count = /(?:상시\s*)?(?:근로자|직원|종업원)\s*(?:수\s*)?(?:는|:)?\s*(\d+)\s*(?:명|인)/.exec(text);
    if (count) emp.employeeCount = parseInt(count[1], 10);
    const probPiece = ps.find((p) => /수습/.test(p));
    if (probPiece) {
      const pct = percentsIn(probPiece)[0];
      const reductionPct = pct === undefined ? undefined : /감액|삭감|공제|차감/.test(probPiece) ? pct : 100 - pct;
      const term = /계약\s*기간[^.\n]*?(\d+)\s*(개월|년)/.exec(text);
      emp.probation = {
        applied: true,
        ...(reductionPct !== undefined && { reductionPct }),
        ...(term && { contractMonths: parseInt(term[1], 10) * (term[2] === '년' ? 12 : 1) }),
        ...(/단순\s*노무/.test(text) && { simpleLabor: true }),
      };
    }
    const year = datesIn(text).map((d) => parseInt(d.slice(0, 4), 10)).find((y) => y === 2026 || y === 2027);
    if (year === 2026 || year === 2027) emp.workYear = year;
  }
  return facts;
}

// ───────────────────────── 5. 독소조항 스캔 ─────────────────────────

/** 전환율 선별 기준(%) = legalDb 기준금리 + 2%p (현재 3.25 + 2.0 = 5.25). 최종 판단은 calcRentCap(baseRate) 도구가 한다. */
const CONVERSION_SCREEN_PCT = Number((LEGAL_PARAMS.bokBaseRate.value + LEGAL_PARAMS.rentConversionAdder.value).toFixed(2));
const TCA_IDS = new Set(['TCA-6', 'TCA-8']);

interface Rule {
  id: string;
  type: KnownContractType;
  severity: Severity;
  title: string;
  pattern: RegExp;
  safeGuard?: RegExp;
  check?: (n: NumberFacts, sentence: string, ctx: RuleContext) => boolean;
  skipIf?: (ctx: RuleContext) => string | undefined;
  note?: (ctx: RuleContext) => string | undefined;
  statuteIds: string[];
  query: string;
  explanation: string;
  suggestion: string;
}

const risesOver = (a: number[], ratio: number) =>
  a.some((v, i) => i > 0 && a[i - 1] > 0 && v > a[i - 1] && v / a[i - 1] > ratio && v / a[i - 1] < 3);

const monthlyPaidHours = (h: number) => Math.round((h + (h >= 15 ? Math.min(h, 40) / 5 : 0)) * (365 / 7 / 12));

const leaseStageSkip = (ctx: RuleContext) =>
  ctx.leaseStage === 'new'
    ? '신규 계약으로 표시되어 존속 중·갱신 시 증액 상한(주택임대차보호법 제7조) 점검 대상이 아닙니다.'
    : undefined;
const leaseStageNote = (ctx: RuleContext) =>
  ctx.leaseStage === undefined ? '계약 단계(신규/갱신)가 확인되지 않아 갱신·존속 중 증액 기준으로 점검했습니다.' : undefined;

const RULES: Rule[] = [
  // ── 임대차 ──
  {
    id: 'LEASE-RENT-CAP', type: 'lease', severity: 'high', title: '5% 초과 차임·보증금 증액',
    pattern: /(보증금|차임|월세|임대료)[^.]*?(증액|인상|올리|올린)|(증액|인상)[^.]*?(보증금|차임|월세|임대료)/,
    safeGuard: /5\s*%\s*(?:이내|이하|범위|를\s*초과하지)|초과하지\s*않/,
    check: (n) => n.percents.some((p) => p > 5) || risesOver(n.amounts, 1.05),
    skipIf: leaseStageSkip, note: leaseStageNote,
    statuteIds: ['HLP-7', 'HLP-10'], query: '차임 보증금 증액 청구 5% 상한 갱신',
    explanation: '증액 폭이 공개 법령 기준(약정 차임·보증금의 20분의 1, 5%)과 차이가 확인됩니다.',
    suggestion: '증액 폭을 5% 이내로 조정해 달라고 요청하고, 정확한 허용 금액은 계산 도구 결과로 확인해 보세요.',
  },
  {
    id: 'LEASE-CONVERSION', type: 'lease', severity: 'high', title: '법정 전환율 초과 월세 전환',
    pattern: /월세로?\s*전환|전환\s*율|보증금[^.]*?전환/,
    safeGuard: /법정\s*전환율\s*(?:이내|이하|범위)|전환율을\s*초과하지/,
    check: (n) =>
      n.percents.some((p) => p > CONVERSION_SCREEN_PCT) ||
      (n.amounts.length >= 2 && n.amounts[0] > 0 && ((n.amounts[1] * 12) / n.amounts[0]) * 100 > CONVERSION_SCREEN_PCT),
    skipIf: leaseStageSkip, note: leaseStageNote,
    statuteIds: ['HLP-7-2', 'HLP-10'], query: '보증금 월차임 전환 산정률 기준금리',
    explanation: '보증금을 월세로 돌리는 비율이 공개 법령의 전환율 상한(연 10%와 기준금리+2%p 중 낮은 값)과 차이가 있을 수 있습니다.',
    suggestion: '전환 월세를 법정 전환율 이내로 다시 계산해 달라고 요청하고, 계산 도구의 전환율 결과를 근거로 제시해 보세요.',
  },
  {
    id: 'LEASE-REPAIR', type: 'lease', severity: 'medium', title: '주요 시설 수선의무 전면 임차인 전가',
    pattern: /(수선|수리|보수|교체)[^.]*?(임차인|세입자)[^.]*?(부담|책임|전액|모두)|(임차인|세입자)[^.]*?(모든|일체|전부|주요)[^.]*?(수선|수리|보수)/,
    safeGuard: /임대인[이가은는]?\s*[^.]{0,25}(부담한다|부담하며|책임진다|책임지며|수선한다|수선할\s*의무)|소모품|경미한|간단한|임차인의\s*(?:고의|과실)(?![^.]*(?:관계없이|불문))/,
    statuteIds: ['CIVIL-623', 'HLP-10'], query: '임대인 수선 의무 사용 수익 필요한 상태 유지',
    explanation: '보일러·배관 같은 주요 설비까지 임차인이 모두 부담하도록 되어 있어, 임대인의 수선·유지 의무를 정한 공개 법령 기준과 차이가 확인됩니다.',
    suggestion: '주요 설비 수선은 임대인이, 소모품·임차인 과실로 인한 수선은 임차인이 부담하도록 범위를 나눠 적어 달라고 요청해 보세요.',
  },
  {
    id: 'LEASE-FORFEIT', type: 'lease', severity: 'high', title: '일방적 즉시 해지·보증금 몰수/과다 공제',
    pattern: /(즉시|일방적으로|언제든지)[^.]*?(해지|해제|퇴거|명도)|보증금[^.]*?(몰수|반환하지\s*않|돌려주지\s*않|귀속)|(위약금|공제)[^.]*?보증금[^.]*?(전액|\d+\s*%)/,
    safeGuard: /(2기|두\s*번|2회)[^.]*?(연체|체납)|지체\s*없이\s*반환|반환한다|관련\s*법령에\s*따른다/,
    statuteIds: ['HLP-10'], query: '임차인에게 불리한 약정 효력 보증금 반환',
    explanation: '사유나 절차 없이 해지하거나 보증금을 돌려주지 않는 내용이 있어, 임차인에게 불리한 약정을 제한하는 공개 법령 기준과 차이가 확인됩니다.',
    suggestion: '해지 사유와 사전 통지 절차를 구체적으로 적고, 보증금은 실제 손해만 공제한 뒤 반환한다는 문구로 바꿔 달라고 요청해 보세요.',
  },
  {
    id: 'LEASE-REGISTRATION', type: 'lease', severity: 'high', title: '전입신고·확정일자 금지/지연',
    pattern: /(전입\s*신고|확정\s*일자|주민\s*등록)[^.]*?(금지|불가|할\s*수\s*없|하지\s*않|하지\s*못|미루|연기|이후에|후에\s*한다)/,
    safeGuard: /협조한다|방해하지\s*않|할\s*수\s*있다|보장한다|즉시\s*할\s*수/,
    statuteIds: ['HLP-3', 'HLP-10'], query: '대항력 주택 인도 주민등록 전입신고 확정일자',
    explanation: '전입신고·확정일자를 막거나 미루게 하는 내용이 있어, 임차인의 대항력·우선변제권을 정한 공개 법령 기준과 차이가 확인됩니다.',
    suggestion: '잔금·입주 당일 전입신고와 확정일자를 받을 수 있도록 해당 문구 삭제를 요청해 보세요.',
  },
  {
    id: 'LEASE-RENEWAL', type: 'lease', severity: 'high', title: '갱신요구권·묵시적 갱신 배제',
    pattern: /(갱신\s*(?:요구|청구)권?|묵시적\s*갱신|계약\s*갱신)[^.]*?(포기|배제|인정하지\s*않|행사할\s*수\s*없|불가|하지\s*않기로|자동\s*종료|없는\s*것으로)/,
    safeGuard: /보장한다|행사할\s*수\s*있|법(?:령)?에\s*따른다/,
    statuteIds: ['HLP-6', 'HLP-6-3', 'HLP-10'], query: '계약 갱신 요구권 묵시적 갱신',
    explanation: '계약갱신요구권이나 묵시적 갱신을 미리 포기하게 하는 내용이 있어, 공개 법령 기준과 차이가 확인됩니다.',
    suggestion: '갱신요구권·묵시적 갱신은 주택임대차보호법에 따른다는 문구로 바꿔 달라고 요청해 보세요.',
  },
  // ── 헬스장 ──
  {
    id: 'GYM-NO-REFUND', type: 'gym', severity: 'high', title: '중도해지·환불 전면 불가',
    pattern: /(중도\s*해지|해지\s*시|환불|반환)[^.]*?(불가|일체|어떠한\s*경우)|환불(?:은|이)?\s*(?:하지|되지)\s*않/,
    safeGuard: /환불한다|환불해\s*준다|반환한다|공제한\s*(?:후|뒤)|소비자분쟁해결기준|방문판매/,
    statuteIds: ['DSA-31', 'DSA-32', 'FTC-GYM', 'TCA-6'], query: '계속거래 계약 해지 환불 위약금',
    explanation: '중도해지나 환불을 전부 막는 내용이 있어, 계속거래 해지권을 정한 공개 법령·분쟁해결기준과 차이가 확인됩니다.',
    suggestion: '언제든 해지할 수 있고, 이용 기간 금액과 법정 위약금만 공제한 뒤 환불한다는 문구로 바꿔 달라고 요청해 보세요.',
  },
  {
    id: 'GYM-PENALTY', type: 'gym', severity: 'high', title: '법정 기준(10%) 초과 위약금',
    pattern: /(위약금|해지\s*수수료|수수료|공제)[^.]*?\d+(?:\.\d+)?\s*%|\d+(?:\.\d+)?\s*%[^.]*?(위약금|수수료|공제)/,
    safeGuard: /10\s*%\s*(?:이내|이하|를\s*초과하지)/,
    check: (n) => n.percents.some((p) => p > 10),
    statuteIds: ['DSA-32', 'FTC-GYM', 'TCA-8'], query: '위약금 손해배상 과다 공제 10%',
    explanation: '해지 위약금 비율이 공개 분쟁해결기준(총 이용금액의 10%)과 차이가 확인됩니다.',
    suggestion: '위약금을 총 이용금액의 10% 이내로 낮춰 달라고 요청하고, 계산 도구의 환불액 비교표를 함께 보여 주세요.',
  },
  {
    id: 'GYM-LIST-PRICE', type: 'gym', severity: 'medium', title: '할인가 대신 정가 기준 공제',
    pattern: /정가[^.]*?(기준|으로|적용)[^.]*?(공제|환불|계산|차감)|(공제|환불|계산|차감)[^.]*?정가[^.]*?(기준|으로|적용)/,
    safeGuard: /정가가?\s*아닌|(?:실제\s*)?(?:결제|할인|계약)\s*(?:금액|가)[^.]*?(?:기준|으로)\s*(?:공제|계산|환불)/,
    statuteIds: ['FTC-GYM', 'TCA-6'], query: '할인 정가 이용 기간 공제 환불 계산',
    explanation: '이용한 기간을 할인 전 정가로 계산해 공제하도록 되어 있어, 실제 결제 금액 기준을 권하는 공개 기준과 차이가 확인됩니다.',
    suggestion: '이용 기간 공제는 실제 결제 금액(할인가)을 기준으로 계산한다는 문구로 바꿔 달라고 요청해 보세요.',
  },
  {
    id: 'GYM-CLOSURE', type: 'gym', severity: 'high', title: '사업자 귀책(폐업·휴업) 시 환불 거부',
    pattern: /(폐업|휴업|영업\s*중단|운영\s*중단|이전|사업자\s*사정)[^.]*?(환불|반환|보상)[^.]*?(불가|하지\s*않|없|책임지지)/,
    safeGuard: /전액\s*환불|환불한다|반환한다|보상한다/,
    statuteIds: ['DSA-32', 'TCA-6'], query: '사업자 귀책 폐업 휴업 환불',
    explanation: '사업자 사정(폐업·휴업 등)으로 이용하지 못해도 환불하지 않는 내용이 있어, 공개 법령·분쟁해결기준과 차이가 확인됩니다.',
    suggestion: '사업자 사정으로 이용할 수 없으면 남은 기간 금액을 위약금 없이 환불한다는 문구를 넣어 달라고 요청해 보세요.',
  },
  {
    id: 'GYM-TRANSFER', type: 'gym', severity: 'medium', title: '양도·휴회 전면 금지 및 잔여금 몰수',
    pattern: /(양도|휴회|일시\s*정지)[^.]*?(불가|금지|할\s*수\s*없|허용하지\s*않)|(잔여|남은)[^.]*?(몰수|소멸|반환하지\s*않|환불하지\s*않)/,
    safeGuard: /가능하다|할\s*수\s*있다|허용한다|연장한다/,
    statuteIds: ['FTC-GYM', 'TCA-6'], query: '회원권 양도 휴회 잔여 이용료',
    explanation: '양도·휴회를 모두 막거나 남은 금액을 돌려주지 않는 내용이 있어, 공개 표준약관·분쟁해결기준과 차이가 확인됩니다.',
    suggestion: '질병·이사 등 사유가 있으면 휴회·양도를 허용하고, 남은 금액은 환불 기준에 따라 돌려준다는 문구를 요청해 보세요.',
  },
  // ── 근로계약 ──
  {
    id: 'EMP-MIN-WAGE', type: 'employment', severity: 'high', title: '최저임금 미달 시급/월급',
    pattern: /(시급|시간당|시간급|월급|월\s*(?:급여|임금)|기본급)[^.]*?\d/,
    check: (n, s, ctx) => {
      if (/시급|시간당|시간급/.test(s)) return n.amounts.some((a) => a >= 1000 && a < ctx.minHourly);
      const h = parseFloat(/주\s*(\d+(?:\.\d+)?)\s*시간/.exec(s)?.[1] ?? '40');
      return n.amounts.some((a) => a >= 100000 && a < ctx.minHourly * monthlyPaidHours(h));
    },
    statuteIds: ['MWA-6'], query: '최저임금 효력 시간급 미달',
    explanation: '적힌 임금을 시간급으로 바꾸면 공개된 최저임금 기준과 차이가 확인됩니다.',
    suggestion: '임금을 최저임금 이상으로 다시 적어 달라고 요청하고, 계산 도구의 부족액 결과를 근거로 제시해 보세요.',
  },
  {
    id: 'EMP-PENALTY', type: 'employment', severity: 'high', title: '지각·무단퇴사 위약금/손해배상 예정',
    pattern: /(지각|결근|무단\s*(?:퇴사|결근)|조기\s*퇴사|중도\s*퇴사|퇴사)[^.]*?(위약금|벌금|손해\s*배상|배상금|공제|차감)|(위약금|벌금|손해\s*배상액?)[^.]*?(예정|지급하여야|물어야|공제)/,
    safeGuard: /예정하지\s*않|정하지\s*않|금지한다|제\s*20\s*조를?\s*준수|실제\s*발생한\s*손해/,
    statuteIds: ['LSA-20'], query: '위약 예정 금지 손해배상액 근로계약',
    explanation: '지각·퇴사 등에 미리 정한 벌금·배상액을 물리는 내용이 있어, 위약 예정을 금지한 공개 법령 기준과 차이가 확인됩니다.',
    suggestion: '미리 정한 위약금·벌금 문구 삭제를 요청하고, 실제 손해가 생기면 법에 따라 따로 다룬다는 문구로 바꿔 보세요.',
  },
  {
    id: 'EMP-OVERTIME', type: 'employment', severity: 'high', title: '연장·야간·휴일 가산수당 미지급/포괄 면제',
    pattern: /(연장|야간|휴일|초과)\s*(?:근로|근무)?[^.]*?(수당|가산)[^.]*?(지급하지\s*않|없|미지급|포함|포괄|면제)|포괄\s*(?:임금|산정)/,
    safeGuard: /(50\s*%|1\.5\s*배|100분의\s*50)[^.]*?(가산|지급)|가산하여\s*지급|법정\s*가산/,
    skipIf: (ctx) =>
      ctx.employeeCount !== undefined && ctx.employeeCount < 5
        ? `상시 근로자 ${ctx.employeeCount}명(5명 미만) 사업장이라 근로기준법 제56조 가산수당 규정 점검 대상이 아닙니다.`
        : undefined,
    note: (ctx) =>
      ctx.employeeCount === undefined ? '상시 근로자 수가 확인되지 않았습니다. 5명 미만이면 가산수당 규정이 적용되지 않을 수 있습니다.' : undefined,
    statuteIds: ['LSA-56'], query: '연장 야간 휴일 근로 가산 임금 50%',
    explanation: '연장·야간·휴일 근로 수당을 주지 않거나 임금에 모두 포함한 것으로 처리해, 통상임금 50% 가산을 정한 공개 법령 기준과 차이가 확인됩니다.',
    suggestion: '연장·야간·휴일 근로에는 통상임금의 50%를 더해 따로 지급한다는 문구로 바꿔 달라고 요청해 보세요.',
  },
  {
    id: 'EMP-NO-CONTRACT', type: 'employment', severity: 'medium', title: '근로계약서 서면 미교부/교부 거부',
    pattern: /(근로계약서|계약서)[^.]*?(교부하지\s*않|작성하지\s*않|미교부|미작성|주지\s*않|생략)|구두\s*(?:로|계약)/,
    safeGuard: /교부한다|교부하며|작성하여\s*교부|1부씩/,
    statuteIds: ['LSA-17'], query: '근로조건 명시 서면 교부 근로계약서',
    explanation: '근로계약서를 서면으로 주지 않는 내용이 있어, 주요 근로조건의 서면 명시·교부를 정한 공개 법령 기준과 차이가 확인됩니다.',
    suggestion: '근로계약서를 2부 작성해 1부를 근로자에게 교부한다는 문구를 넣어 달라고 요청해 보세요.',
  },
  {
    id: 'EMP-HOLIDAY-PAY', type: 'employment', severity: 'medium', title: '주휴수당·연차유급휴가 일괄 미지급',
    pattern: /(주휴\s*수당|주휴|연차\s*(?:유급\s*)?휴가|연차\s*수당)[^.]*?(없|지급하지\s*않|미지급|포함|부여하지\s*않|인정하지\s*않|일괄)/,
    safeGuard: /(?:근로기준)?법에\s*따라[^.]*?(?:지급|부여)|별도로?\s*지급한다|부여한다/,
    statuteIds: ['LSA-17', 'MWA-6'], query: '주휴일 연차 유급휴가 근로조건 명시 최저임금',
    explanation: '주휴수당이나 연차유급휴가를 주지 않거나 임금에 일괄 포함한 것으로 처리해, 공개 법령·표준근로계약서 기준과 차이가 확인됩니다.',
    suggestion: '주휴수당과 연차유급휴가는 근로기준법에 따라 별도로 지급·부여한다는 문구로 바꿔 달라고 요청해 보세요.',
  },
];

function tcaNote(rule: Rule, ctx: RuleContext): string | undefined {
  if (!rule.statuteIds.some((id) => TCA_IDS.has(id))) return undefined;
  if (ctx.isBusinessTerms === false) return '개별 협상 계약으로 표시되어 약관규제법 조항은 근거에서 제외했습니다.';
  if (ctx.isBusinessTerms === undefined) return '사업자가 미리 마련한 약관이면 약관규제법 조항도 함께 검토할 수 있습니다.';
  return '사업자 약관으로 확인되어 약관규제법 조항을 함께 검토했습니다.';
}

export function scanToxicClauses(text: string, contractType: KnownContractType, ruleCtx: RuleContext): ToxicScanResult {
  const clauses = splitClauses(text);
  const findings: RiskFinding[] = [];
  const skipped: SkippedRule[] = [];
  const rules = RULES.filter((r) => r.type === contractType);

  for (const clause of clauses) {
    for (const rule of rules) {
      for (const sentence of clause.sentences) {
        const m = rule.pattern.exec(sentence);
        if (!m || rule.safeGuard?.test(sentence)) continue;
        const numbers = extractNumbers(sentence);
        if (rule.check && !rule.check(numbers, sentence, ruleCtx)) continue;

        const skipReason = rule.skipIf?.(ruleCtx);
        if (skipReason) {
          skipped.push({ ruleId: rule.id, title: rule.title, clauseIndex: clause.index, reason: skipReason });
          break;
        }
        const statuteIds = rule.statuteIds.filter((id) => !(ruleCtx.isBusinessTerms === false && TCA_IDS.has(id)));
        const notes = [rule.note?.(ruleCtx), tcaNote(rule, ruleCtx)].filter(Boolean);
        findings.push({
          id: `${rule.id}#${clause.index}`,
          ruleId: rule.id,
          contractType,
          severity: rule.severity,
          title: rule.title,
          clauseIndex: clause.index,
          clauseText: clause.text,
          matchedText: m[0],
          explanation: rule.explanation,
          statuteIds,
          retrieval: searchStatutes(`${rule.query} ${sentence}`, contractType, 3),
          numbers,
          suggestion: rule.suggestion,
          ...(notes.length > 0 && { conditionNote: notes.join(' ') }),
        });
        break;
      }
    }
  }
  return { clauses, findings, skipped };
}
