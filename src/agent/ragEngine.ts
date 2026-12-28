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

/** '제 2 조(보증금 및 차임)' → '제2조 (보증금 및 차임)', '제6조의 3' → '제6조의3' — UI가 실제 조 번호를 그대로 보여 주게 한다 */
function articleHeading(raw: string): string {
  const m = /^제\s*(\d+)\s*조(?:\s*의\s*(\d+))?\s*(?:[(（]([^)）]*)[)）])?/.exec(raw.trim());
  if (!m) return raw.replace(/\s+/g, ' ').trim();
  const no = `제${m[1]}조${m[2] ? `의${m[2]}` : ''}`;
  return m[3]?.trim() ? `${no} (${m[3].trim()})` : no;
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
      article = articleHeading(art[1]);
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
  // 헬스장 고유 단어(회원권·체력단련장·PT)는 임대차 단어(임대인 3점)보다 무겁게, 위약금·환불·중도해지도 2점으로 올린다
  gym: [
    ['헬스장', 4], ['피트니스', 4], ['체력단련장', 4], ['회원권', 4], ['PT', 3], ['트레이너', 2],
    ['계속거래', 2], ['휴회', 2], ['중도해지', 2], ['중도 해지', 2], ['위약금', 2], ['환불', 2], ['정가', 1], ['이용료', 1],
  ],
  employment: [
    ['근로계약서', 3], ['근로자', 3], ['소정근로시간', 3], ['시급', 3], ['임금', 2], ['월급', 2],
    ['연장근로', 2], ['주휴', 2], ['수습', 2], ['사용자', 1], ['퇴직', 1],
  ],
};

/**
 * 유형마다 반드시 있어야 하는 '닻' 단어. 위약금·환불 같은 공통 단어만 있는 계약(웨딩홀·여행·학원 등 미지원 유형)은
 * 점수가 쌓여도 닻이 없으므로 'unknown'으로 돌린다.
 */
const TYPE_ANCHORS: Record<KnownContractType, RegExp> = {
  lease: /임대인|임차인|임대차|세입자|전세|월세/,
  gym: /헬스|피트니스|체력\s*단련|회원권|PT|트레이너|필라테스|휴회/,
  employment: /근로\s*계약|근로자|소정\s*근로|시급|임금/,
};
const MIN_TYPE_SCORE = 5;

const countOf = (text: string, word: string) => text.split(word).length - 1;

export function classifyContract(text: string, forced?: ContractType | 'auto'): Classification {
  const scores = { lease: 0, gym: 0, employment: 0 } as Record<KnownContractType, number>;
  for (const type of Object.keys(TYPE_KEYWORDS) as KnownContractType[]) {
    for (const [word, weight] of TYPE_KEYWORDS[type]) scores[type] += countOf(text, word) * weight;
  }
  if (forced && forced !== 'auto') return { type: forced, confidence: 1, scores, forcedByUser: true };

  const total = Object.values(scores).reduce((sum, s) => sum + s, 0);
  const ranked = (Object.entries(scores) as [KnownContractType, number][])
    .filter(([type]) => TYPE_ANCHORS[type].test(text))
    .sort((a, b) => b[1] - a[1]);
  const top = ranked[0];
  if (!top || top[1] < MIN_TYPE_SCORE) return { type: 'unknown', confidence: 0, scores, forcedByUser: false };
  return { type: top[0], confidence: Math.round((top[1] / Math.max(total, 1)) * 100) / 100, scores, forcedByUser: false };
}

// ───────────────────────── 2-1. 규칙 매칭용 표현 정규화 ─────────────────────────

/** '하지 아니하고/아니한다/아니하며…' → '하지 않고/않는다/않으며…' (법조문체 부정형을 규칙 패턴의 '않' 형태로 통일) */
const NEG_ENDING: Record<string, string> = {
  하고: '않고', 한다: '않는다', 하며: '않으며', 함: '않음', 하는: '않는', 할: '않을', 하기로: '않기로', 하면: '않으면', 하여: '않아',
};

/**
 * 규칙 매칭 직전에만 쓰는 보조 정규화(원문·화면 표시는 바꾸지 않는다).
 * - 부정형: 지급하지 아니하고 → 지급하지 않고, 교부하지 아니한다 → 교부하지 않는다
 * - 환불 불가: 환불을 받을 수 없다 → 환불 불가다
 * - 정가 공제: 정가(월 180,000원)로 계산 → 정가 공제 / 할인…정가…계산 → 정가 공제 (단 '계산하지 않'은 제외)
 */
export function normalizeClauseForMatch(sentence: string): string {
  return sentence
    .replace(/하지\s*아니(하기로|하고|한다|하며|하는|하면|하여|함|할)/g, (_m, end: string) => `하지 ${NEG_ENDING[end]}`)
    .replace(/환불을?\s*받을\s*수\s*없/g, '환불 불가')
    .replace(/할인[^.]*?정가[^.]*?계산(?!\s*하지\s*않)|정가\s*[(（][^)）]*[)）]\s*으?로\s*계산(?!\s*하지\s*않)/g, '정가 공제');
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

const DATE_SRC = '(\\d{4})\\s*(?:[-./]|년)\\s*(\\d{1,2})\\s*(?:[-./]|월)\\s*(\\d{1,2})\\s*일?';
const DATE_RE = new RegExp(DATE_SRC, 'g');
/** 'A부터 B까지' · 'A ~ B' · 'A - B' 날짜 범위 */
const DATE_RANGE_RE = new RegExp(`${DATE_SRC}\\s*(?:부터|에서|~|∼|〜|–|-)\\s*${DATE_SRC}`, 'g');
const pad2 = (n: number) => String(n).padStart(2, '0');
const validDay = (mo: number, d: number) => mo >= 1 && mo <= 12 && d >= 1 && d <= 31;

function datesIn(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(DATE_RE)) {
    const [y, mo, d] = [m[1], parseInt(m[2], 10), parseInt(m[3], 10)];
    if (!validDay(mo, d)) continue;
    out.push(`${y}-${pad2(mo)}-${pad2(d)}`);
  }
  return out;
}

/** 두 날짜 사이 개월 수(종료일 포함). 2027-01-01 ~ 2027-06-30 → 6 */
function monthsBetween(y1: number, m1: number, d1: number, y2: number, m2: number, d2: number): number {
  const end = new Date(Date.UTC(y2, m2 - 1, d2 + 1));
  let months = (end.getUTCFullYear() - y1) * 12 + (end.getUTCMonth() + 1 - m1);
  if (end.getUTCDate() < d1) months -= 1;
  return months;
}

function rangeMonthsIn(s: string): number[] {
  const out: number[] = [];
  for (const m of s.matchAll(DATE_RANGE_RE)) {
    const [y1, m1, d1, y2, m2, d2] = m.slice(1, 7).map((v) => parseInt(v, 10));
    if (!validDay(m1, d1) || !validDay(m2, d2)) continue;
    const months = monthsBetween(y1, m1, d1, y2, m2, d2);
    if (months >= 1 && months <= 120) out.push(months);
  }
  return out;
}

/**
 * '계약기간 6개월', '계약기간 1년' 같은 기간 표기. 연도(2027년)는 앞뒤가 숫자라 (?<!\d)로 원천 차단하고,
 * '년'은 1~10년, '개월'은 1~120개월만 기간으로 인정한다.
 */
function termMonthsIn(s: string): number[] {
  const out: number[] = [];
  for (const m of s.matchAll(/(?<!\d)(\d{1,3})\s*(개월|년)/g)) {
    const n = parseInt(m[1], 10);
    if (m[2] === '년' && n >= 1 && n <= 10) out.push(n * 12);
    else if (m[2] === '개월' && n >= 1 && n <= 120) out.push(n);
  }
  return out;
}

function todayYmd(now: Date): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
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

export function extractFactsFromText(text: string, contractType: ContractType, now: Date = new Date()): ExtractedFacts {
  const facts: ExtractedFacts = { lease: {}, gym: {}, employment: {} };
  const ps = pieces(text);

  if (contractType === 'lease') {
    const { lease } = facts;
    for (const p of ps) {
      const a = amountsIn(p);
      if (!a.length) continue;
      // '1억원(100,000,000원)'처럼 바로 붙은 같은 금액(괄호 병기)은 한 번만 센다 — 전환·증액 추출 모두 이 배열을 쓴다
      const uniqAmounts = a.filter((v, i) => i === 0 || v !== a[i - 1]);
      if (/전환/.test(p) && /보증금/.test(p) && uniqAmounts.length >= 2) {
        // '보증금 1억원 중 2천만원을 월세 10만원으로 전환'처럼 전체 보증금이 앞에 오면 마지막 두 금액이 전환분·월세다
        put(lease, 'conversion', {
          convertedDeposit: uniqAmounts[uniqAmounts.length - 2],
          addedMonthlyRent: uniqAmounts[uniqAmounts.length - 1],
        });
        continue;
      }
      // '에서·기존' 외에 '3억원을 3억 5천만원으로 인상한다'처럼 '을 ~ 으로 인상/증액/변경' 구문도 종전→신규로 읽는다
      const hasFrom = uniqAmounts.length >= 2 && /에서|→|->|기존|종전|인상|증액|올리|변경|으로\s*(?:조정|정|한)/.test(p);
      const [oldV, newV] = hasFrom ? [uniqAmounts[0], uniqAmounts[uniqAmounts.length - 1]] : [undefined, a[0]];
      if (/보증금|전세금/.test(p)) { put(lease, 'oldDeposit', oldV); put(lease, 'newDeposit', newV); }
      else if (/월세|차임|임대료/.test(p)) { put(lease, 'oldMonthlyRent', oldV); put(lease, 'newMonthlyRent', newV); }
    }
    // '합의 재계약'은 '재계약' 단어가 겹치므로 갱신보다 먼저 본다 (대법원 2002다23482 — 5% 상한 강제 대상 제외)
    if (/합의\s*재계약/.test(text)) lease.stage = 'mutual_renewal';
    else if (/신규\s*계약|최초\s*계약/.test(text)) lease.stage = 'new';
    else if (/갱신|재계약|증액|인상/.test(text)) lease.stage = 'renewal';
    // 만기일은 '만기·만료·종료·까지·~' 문맥의 날짜만 쓴다. 생년월일·출생일 조각과 오늘보다 과거 날짜는 제외한다.
    const today = todayYmd(now);
    const endDates = ps
      .filter((p) => /만기|만료|종료|까지|~|∼|〜/.test(p) && !/생년\s*월일|출생|생일/.test(p))
      .flatMap(datesIn)
      .filter((d) => d >= today);
    if (endDates.length) lease.endDate = [...endDates].sort().pop();
  }

  if (contractType === 'gym') {
    const { gym } = facts;
    gym.totalPrice = maxIn(ps.filter((p) => !/정가/.test(p)), /총|이용료|회원권|이용권|결제|대금|등록비|요금/, amountsIn);
    gym.contractMonths = maxIn(ps, /이용\s*기간|계약\s*기간|회원권|이용권|개월권|등록/, monthsIn) ?? maxIn(ps, /개월/, monthsIn);
    gym.usedMonths = firstIn(ps, /이용\s*후|사용\s*후|경과|이용한/, monthsIn);
    gym.listMonthlyPrice = firstIn(ps, /정가/, amountsIn);
    gym.contractPenaltyPct = firstIn(ps, /위약금|수수료|공제/, percentsIn);
    const normalized = normalizeClauseForMatch(text);
    if (/정가[^.\n]{0,20}(기준|으로|적용)[^.\n]{0,30}(공제|차감|계산|환불)|정가\s*공제/.test(normalized) && !/정가가?\s*아닌/.test(text)) {
      gym.deductAtListPrice = true;
    }
    if (/약관|회원\s*(규약|규정)|이용\s*규정/.test(text)) gym.isBusinessTerms = true;
    for (const k of Object.keys(gym) as (keyof typeof gym)[]) if (gym[k] === undefined) delete gym[k];
  }

  if (contractType === 'employment') {
    const { employment: emp } = facts;
    put(emp, 'hourlyWage', firstIn(ps, /시급|시간당|시간급/, amountsIn));
    put(emp, 'monthlyWage', firstIn(ps, /월급|월\s*(?:급여|임금)|기본급/, amountsIn));
    // '주 15시간 이상/미만/초과' 같은 법정 기준 안내 문구는 건너뛰고 실제 소정근로시간('주 40시간')을 잡는다
    const weekly = /주\s*(\d+(?:\.\d+)?)\s*시간(?!\s*(?:이상|미만|초과))/.exec(text);
    const days = /주\s*(\d)\s*일/.exec(text);
    const daily = /1일\s*(\d+(?:\.\d+)?)\s*시간/.exec(text);
    if (weekly) emp.weeklyHours = parseFloat(weekly[1]);
    else if (days && daily) emp.weeklyHours = parseInt(days[1], 10) * parseFloat(daily[1]);
    const count = /(?:상시\s*)?(?:근로자|직원|종업원)\s*(?:수\s*)?(?:는|:)?\s*(\d+)\s*(?:명|인)/.exec(text);
    if (count) emp.employeeCount = parseInt(count[1], 10);
    // 근로계약 기간(개월): ① 계약기간 문맥의 날짜 범위 → ② 수습이 아닌 조각의 날짜 범위 → ③ '계약기간 N개월/N년' 표기
    const TERM_CTX = /(?:근로\s*)?계약\s*기간|근로\s*기간|근무\s*기간|고용\s*기간/;
    const contractMonths =
      firstIn(ps, TERM_CTX, rangeMonthsIn) ??
      firstIn(ps.filter((p) => !/수습/.test(p)), /\d/, rangeMonthsIn) ??
      firstIn(ps, TERM_CTX, (p) => termMonthsIn(p.slice(p.search(TERM_CTX))));
    put(emp, 'contractMonths', contractMonths);
    const probPiece = ps.find((p) => /수습/.test(p));
    if (probPiece) {
      const pct = percentsIn(probPiece)[0];
      const reductionPct = pct === undefined ? undefined : /감액|삭감|공제|차감/.test(probPiece) ? pct : 100 - pct;
      emp.probation = {
        applied: true,
        ...(reductionPct !== undefined && { reductionPct }),
        ...(contractMonths !== undefined && { contractMonths }),
        // '비단순노무직'·'단순노무직이 아닌'·'단순노무직 제외'·'단순노무직 해당 없음' 같은 부정 표현은 단순노무로 보지 않는다
        ...(/(?<!비\s*)단순\s*노무(?![가-힣\s]{0,14}(?:아닌|아니|제외|해당\s*(?:없|하지\s*않)))/.test(text) && { simpleLabor: true }),
      };
    }
    // 연·월·일 날짜에서 2026/2027을 못 찾으면 '근로계약서(2027)'처럼 단독 연도 표기로 폴백한다
    const year =
      datesIn(text).map((d) => parseInt(d.slice(0, 4), 10)).find((y) => y === 2026 || y === 2027) ??
      (() => { const m = /(?<!\d)(2026|2027)(?!\d)/.exec(text); return m ? parseInt(m[1], 10) : undefined; })();
    if (year === 2026 || year === 2027) emp.workYear = year;
  }
  return facts;
}

// ───────────────────────── 5. 독소조항 스캔 ─────────────────────────

/**
 * 전환율 선별 기준(%) = min(연 10%, 기준금리 + 2%p) — calcRentCapTool과 같은 식.
 * 사용자가 기준금리를 바꾸면 ctx.baseRate를 따르고, 없으면 legalDb 기준금리(현재 3.25 + 2.0 = 5.25)를 쓴다.
 */
const conversionCapPct = (ctx: RuleContext) =>
  Math.min(
    LEGAL_PARAMS.rentConversionMax.value,
    Number(((ctx.baseRate ?? LEGAL_PARAMS.bokBaseRate.value) + LEGAL_PARAMS.rentConversionAdder.value).toFixed(2)),
  );
const TCA_IDS = new Set(['TCA-6', 'TCA-8']);

interface Rule {
  id: string;
  type: KnownContractType;
  severity: Severity;
  title: string;
  /** 정규화(normalizeClauseForMatch)된 문장에 적용 */
  pattern: RegExp;
  /** 정규화된 문장에 적용. 맞으면 안전한 표현으로 보고 탐지하지 않는다 */
  safeGuard?: RegExp;
  /** 숫자 판정은 원문 문장 기준 */
  check?: (n: NumberFacts, sentence: string, ctx: RuleContext) => boolean;
  skipIf?: (ctx: RuleContext, sentence: string) => string | undefined;
  /** 스킵 목록에 보일 제목(법령명 + 조문). 없으면 title */
  skipTitle?: string;
  note?: (ctx: RuleContext) => string | undefined;
  statuteIds: string[];
  query: string;
  explanation: string;
  /** 계약서에 그대로 넣을 수 있는 표준계약서 스타일 대체 조문 (지시·권유 말투 금지) */
  suggestion: string;
}

const risesOver = (a: number[], ratio: number) =>
  // 10배 미만만 같은 항목의 증액으로 본다 (월세 30만→105만 3.5배 폭등은 탐지, 월세 50만 vs 보증금 1억 같은 항목 차이는 제외)
  a.some((v, i) => i > 0 && a[i - 1] > 0 && v > a[i - 1] && v / a[i - 1] > ratio && v / a[i - 1] < 10);

const monthlyPaidHours = (h: number) => Math.round((h + (h >= 15 ? Math.min(h, 40) / 5 : 0)) * (365 / 7 / 12));

/** block 표현이 문장에 없을 때만 safe 표현을 안전 근거로 인정하는 safeGuard */
const unless = (block: RegExp, safe: RegExp) => new RegExp(`^(?![^]*?(?:${block.source}))[^]*?(?:${safe.source})`);
const anyOf = (...res: RegExp[]) => new RegExp(res.map((r) => `(?:${r.source})`).join('|'));

/** 3분류 계약 단계 중 신규·합의 재계약은 존속 중·갱신 시 증액/전환 상한(제7조·제7조의2) 강제 대상이 아니다 */
const leaseStageSkip = (ctx: RuleContext) =>
  ctx.leaseStage === 'new'
    ? '신규 계약으로 표시되어 계약 존속 중·계약갱신 시 적용되는 상한 규정의 점검 대상이 아닙니다.'
    : ctx.leaseStage === 'mutual_renewal'
      ? '기간 만료 후 당사자 합의로 새로 맺은 재계약(대법원 2002다23482)으로 표시되어 존속 중·계약갱신 시 상한 규정의 강제 적용 대상이 아닙니다.'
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
    skipIf: leaseStageSkip, skipTitle: '주택임대차보호법 제7조(차임 등의 증감청구권 · 5% 상한)', note: leaseStageNote,
    statuteIds: ['HLP-7', 'HLP-10'], query: '차임 보증금 증액 청구 5% 상한 갱신',
    explanation: '증액 폭이 공개 법령 기준(약정 차임·보증금의 20분의 1, 5%)과 차이가 확인됩니다.',
    suggestion: '제O조 (차임 등의 증액) 임대인이 계약 존속 중 또는 계약갱신 시 차임이나 보증금의 증액을 청구하는 경우 그 증액분은 약정한 차임이나 보증금의 20분의 1(5%)을 초과하지 아니하며, 증액이 있은 후 1년 이내에는 다시 증액을 청구하지 아니한다.',
  },
  {
    id: 'LEASE-CONVERSION', type: 'lease', severity: 'high', title: '법정 전환율 초과 월세 전환',
    pattern: /월세로?\s*전환|전환\s*율|보증금[^.]*?전환/,
    safeGuard: /법정\s*전환율\s*(?:이내|이하|범위)|전환율을\s*초과하지/,
    check: (n, _s, ctx) => {
      const capPct = conversionCapPct(ctx);
      // 괄호 병기 중복을 지운 뒤 마지막 두 금액을 전환 보증금·월세로 본다 (앞의 전체 보증금 '1억원 중'은 제외)
      const uniq = n.amounts.filter((v, i) => i === 0 || v !== n.amounts[i - 1]);
      const converted = uniq[uniq.length - 2];
      const monthly = uniq[uniq.length - 1];
      return n.percents.some((p) => p > capPct) ||
        (uniq.length >= 2 && converted > 0 && monthly < converted && ((monthly * 12) / converted) * 100 > capPct);
    },
    skipIf: leaseStageSkip, skipTitle: '주택임대차보호법 제7조의2(전월세전환율 상한)', note: leaseStageNote,
    statuteIds: ['HLP-7-2', 'HLP-10'], query: '보증금 월차임 전환 산정률 기준금리',
    explanation: '보증금을 월세로 돌리는 비율이 공개 법령의 전환율 상한(연 10%와 기준금리+2%p 중 낮은 값)과 차이가 있을 수 있습니다.',
    suggestion: '제O조 (보증금의 월차임 전환) 보증금의 전부 또는 일부를 월 단위 차임으로 전환하는 경우 그 산정률은 연 10%와 한국은행 기준금리에 연 2%p를 더한 비율 중 낮은 비율을 초과하지 아니한다.',
  },
  {
    id: 'LEASE-REPAIR', type: 'lease', severity: 'medium', title: '주요 시설 수선의무 전면 임차인 전가',
    pattern: /(수선|수리|보수|교체)[^.]*?(임차인|세입자)[^.]*?(부담|책임|전액|모두)|(임차인|세입자)[^.]*?(모든|일체|전부|주요)[^.]*?(수선|수리|보수)|(보일러|배관|누수|수도|난방|가스|전기|설비)[^.]*?(고장|파손|하자|문제)[^.]*?(임차인|세입자)[^.]*?(돈|비용|부담|자비|책임)|(임차인|세입자)\s*(?:의\s*)?(?:돈|비용|자비)으로\s*(?:고친|고쳐|고치|수리|수선|교체)/,
    safeGuard: /임대인[이가은는]?\s*[^.]{0,25}(부담한다|부담하며|책임진다|책임지며|수선한다|수선할\s*의무)|소모품|경미한|간단한|임차인의\s*(?:고의|과실)(?![^.]*(?:관계없이|불문))/,
    statuteIds: ['CIVIL-623', 'HLP-10'], query: '임대인 수선 의무 사용 수익 필요한 상태 유지 보일러 고장',
    explanation: '보일러·배관 같은 주요 설비까지 임차인이 모두 부담하도록 되어 있어, 임대인의 수선·유지 의무를 정한 공개 법령 기준과 차이가 확인됩니다.',
    suggestion: '제O조 (수선의무) 보일러·배관·누수 등 주요 설비의 수선은 임대인이 부담하고, 형광등·건전지 등 통상적 소모품 교체와 임차인의 고의 또는 과실로 생긴 파손의 수선만 임차인이 부담한다.',
  },
  {
    id: 'LEASE-FORFEIT', type: 'lease', severity: 'high', title: '일방적 해지·보증금 몰수/반환 지연',
    pattern: /(즉시|일방적으로|언제든지)[^.]*?(해지|해제|퇴거|명도)|보증금[^.]*?(몰수|반환하지\s*않|돌려주지\s*않|귀속)|(위약금|공제)[^.]*?보증금[^.]*?(전액|\d+\s*%)|(다음|새|신규|후속)\s*(?:세입자|임차인)[^.]*?(?:들어온|들어오|입주|구해|구한|구할|계약)[^.]*?(?:뒤|후|때|까지)[^.]*?(?:돌려|반환|지급|준다)/,
    // ① 임차인에게 유리한 해지권("임차인은 언제든지 해지할 수 있다", "… 해지를 통지할 수 있으며")은 독소조항이 아니다
    //    문장 시작 앵커 없이 찾되, 같은 문장에서 임차인 앞이나 해지 표현 사이에 '임대인'이 끼면(임대인이 해지 주체) 인정하지 않는다
    // ② 다음 세입자 입주·몰수 문구가 같이 있으면 '반환한다'가 있어도 안전 근거로 보지 않는다
    safeGuard: unless(
      /(다음|새|신규|후속)\s*(?:세입자|임차인)[^.]*?(?:들어온|들어오|입주|구해|구한|구할|계약)|몰수|귀속|반환하지\s*않|돌려주지\s*않/,
      /(2기|두\s*번|2회)[^.]*?(연체|체납)|지체\s*없이\s*반환|반환한다|관련\s*법령에\s*따른다|(?<!임대인[^.]*)(?:임차인|세입자)[은는이가]\s*(?:(?!임대인)[^.]){0,30}?(?:언제든지|즉시)(?:(?!임대인)[^.]){0,30}?(?:해지|해제)(?:를\s*통지|의\s*통지를)?할\s*수\s*있/,
    ),
    statuteIds: ['HLP-10'], query: '임차인에게 불리한 약정 효력 보증금 반환',
    explanation: '사유나 절차 없이 해지하거나 보증금을 돌려주지 않거나(다음 임차인 입주 뒤 반환 등) 미루는 내용이 있어, 임차인에게 불리한 약정을 제한하는 공개 법령 기준과 차이가 확인됩니다.',
    suggestion: '제O조 (계약의 해지 및 보증금 반환) 임대인은 임차인이 차임을 2기 이상 연체하는 등 법령이 정한 사유가 있는 경우에 한하여 계약을 해지할 수 있다. 계약이 종료되면 임대인은 다음 임차인의 입주 여부와 관계없이 목적물을 명도받음과 동시에 보증금을 반환하며, 연체 차임 등 임차인이 부담할 것으로 증빙된 금액만 공제한다.',
  },
  {
    id: 'LEASE-REGISTRATION', type: 'lease', severity: 'high', title: '전입신고·확정일자 금지/지연',
    pattern: /(전입\s*신고|확정\s*일자|주민\s*등록)[^.]*?(금지|불가|할\s*수\s*없|하지\s*않|하지\s*못|미루|연기|이후에|후에\s*한다)/,
    safeGuard: /협조한다|방해하지\s*않|할\s*수\s*있다|보장한다|즉시\s*할\s*수/,
    statuteIds: ['HLP-3', 'HLP-10'], query: '대항력 주택 인도 주민등록 전입신고 확정일자',
    explanation: '전입신고·확정일자를 막거나 미루게 하는 내용이 있어, 임차인의 대항력·우선변제권을 정한 공개 법령 기준과 차이가 확인됩니다.',
    suggestion: '제O조 (전입신고 및 확정일자) 임차인은 잔금 지급일에 전입신고를 하고 확정일자를 받을 수 있으며, 임대인은 이에 협조하고 이를 금지하거나 미루도록 요구하지 아니한다.',
  },
  {
    id: 'LEASE-RENEWAL', type: 'lease', severity: 'high', title: '갱신요구권·묵시적 갱신 배제',
    pattern: /(갱신\s*(?:요구|청구)권?|묵시적\s*갱신|계약\s*갱신)[^.]*?(포기|배제|인정하지\s*않|행사할\s*수\s*없|불가|하지\s*않기로|자동\s*종료|없는\s*것으로)/,
    safeGuard: /보장한다|행사할\s*수\s*있|법(?:령)?에\s*따른다/,
    statuteIds: ['HLP-6', 'HLP-6-3', 'HLP-10'], query: '계약 갱신 요구권 묵시적 갱신',
    explanation: '계약갱신요구권이나 묵시적 갱신을 미리 포기하게 하는 내용이 있어, 공개 법령 기준과 차이가 확인됩니다.',
    suggestion: '제O조 (계약의 갱신) 임차인은 임대차기간이 끝나기 6개월 전부터 2개월 전까지 계약갱신을 요구할 수 있으며, 계약갱신요구권과 묵시적 갱신에 관한 사항은 주택임대차보호법이 정하는 바에 따른다.',
  },
  // ── 헬스장 ──
  {
    id: 'GYM-NO-REFUND', type: 'gym', severity: 'high', title: '중도해지·환불 전면 불가',
    pattern: /(중도\s*해지|해지\s*시|환불|반환)[^.]*?(불가|일체|어떠한\s*경우)|환불(?:은|이)?\s*(?:하지|되지)\s*않/,
    safeGuard: /환불한다|환불해\s*준다|반환한다|공제한\s*(?:후|뒤)|소비자분쟁해결기준|방문판매/,
    statuteIds: ['DSA-31', 'DSA-32', 'SFA-22', 'FTC-GYM', 'TCA-6'], query: '계속거래 계약 해지 환불 위약금 체육시설 이용료 반환',
    explanation: '중도해지나 환불을 전부 막는 내용이 있어, 계속거래 해지권을 정한 공개 법령·분쟁해결기준과 차이가 확인됩니다.',
    suggestion: '제O조 (계약의 해지 및 환급) 회원은 계약기간 중 언제든지 계약을 해지할 수 있으며, 사업자는 해지일까지 실제 이용한 기간의 이용료(실제 결제 금액 기준)와 총 이용금액의 10% 이내의 위약금을 공제한 잔액을 해지일부터 3영업일 이내에 환급한다.',
  },
  {
    id: 'GYM-PENALTY', type: 'gym', severity: 'high', title: '법정 기준(10%) 초과 위약금',
    pattern: /(위약금|해지\s*수수료|수수료|공제)[^.]*?\d+(?:\.\d+)?\s*%|\d+(?:\.\d+)?\s*%[^.]*?(위약금|수수료|공제)/,
    safeGuard: /10\s*%\s*(?:이내|이하|를\s*초과하지)/,
    check: (n) => n.percents.some((p) => p > 10),
    statuteIds: ['DSA-32', 'SFA-22', 'FTC-GYM', 'TCA-8'], query: '위약금 손해배상 과다 공제 10%',
    explanation: '해지 위약금 비율이 공개 분쟁해결기준(총 이용금액의 10%)과 차이가 확인됩니다.',
    suggestion: '제O조 (위약금) 회원의 사정으로 계약을 해지하는 경우 사업자가 공제하는 위약금은 총 이용금액의 10%를 초과하지 아니하며, 이용 개시 전에 해지하는 경우에도 같다.',
  },
  {
    id: 'GYM-LIST-PRICE', type: 'gym', severity: 'medium', title: '할인가 대신 정가 기준 공제',
    pattern: /정가[^.]*?(기준|으로|적용)[^.]*?(공제|환불|계산|차감)|(공제|환불|계산|차감)[^.]*?정가[^.]*?(기준|으로|적용)|정가\s*공제/,
    safeGuard: /정가가?\s*아닌|(?:실제\s*)?(?:결제|할인|계약)\s*(?:금액|가)[^.]*?(?:기준|으로)\s*(?:공제|계산|환불)|정가[^.]{0,30}?(?:계산|공제)하지\s*않/,
    statuteIds: ['FTC-GYM', 'SFA-22', 'TCA-6'], query: '할인 정가 이용 기간 공제 환불 계산',
    explanation: '이용한 기간을 할인 전 정가로 계산해 공제하도록 되어 있어, 실제 결제 금액 기준을 권하는 공개 기준과 차이가 확인됩니다.',
    suggestion: '제O조 (이용료 공제 기준) 환급 시 이미 이용한 기간의 이용료는 정가가 아닌 회원이 실제 결제한 금액(할인가)을 계약기간으로 나눈 금액에 이용 기간을 곱하여 계산하고 공제한다.',
  },
  {
    id: 'GYM-CLOSURE', type: 'gym', severity: 'high', title: '사업자 귀책(폐업·휴업) 시 환불 거부',
    pattern: /(폐업|휴업|영업\s*중단|운영\s*중단|이전|사업자\s*사정)[^.]*?(환불|반환|보상)[^.]*?(불가|하지\s*않|없|책임지지)/,
    safeGuard: /전액\s*환불|환불한다|반환한다|보상한다/,
    statuteIds: ['DSA-32', 'SFA-22', 'TCA-6'], query: '사업자 귀책 폐업 휴업 환불',
    explanation: '사업자 사정(폐업·휴업 등)으로 이용하지 못해도 환불하지 않는 내용이 있어, 공개 법령·분쟁해결기준과 차이가 확인됩니다.',
    suggestion: '제O조 (사업자 귀책 사유) 사업자의 폐업·휴업·이전 등 회원에게 책임 없는 사유로 시설을 이용할 수 없게 된 경우 사업자는 위약금 없이 잔여 이용료 전액을 환급하고, 총 이용금액의 10%를 배상한다.',
  },
  {
    id: 'GYM-TRANSFER', type: 'gym', severity: 'medium', title: '양도·휴회 전면 금지 및 잔여금 몰수',
    pattern: /(양도|휴회|일시\s*정지)[^.]*?(불가|금지|할\s*수\s*없|허용하지\s*않)|(잔여|남은)[^.]*?(몰수|소멸|반환하지\s*않|환불하지\s*않)/,
    safeGuard: /가능하다|할\s*수\s*있다|허용한다|연장한다/,
    statuteIds: ['FTC-GYM', 'TCA-6'], query: '회원권 양도 휴회 잔여 이용료',
    explanation: '양도·휴회를 모두 막거나 남은 금액을 돌려주지 않는 내용이 있어, 공개 표준약관·분쟁해결기준과 차이가 확인됩니다.',
    suggestion: '제O조 (양도 및 휴회) 회원은 질병·부상·이사·출산 등 정당한 사유가 있는 경우 휴회 또는 회원권 양도를 신청할 수 있으며, 사업자는 정당한 이유 없이 이를 거절하지 아니한다. 잔여 이용료는 환급 기준에 따라 반환하고 몰수하지 아니한다.',
  },
  // ── 근로계약 ──
  {
    id: 'EMP-MIN-WAGE', type: 'employment', severity: 'high', title: '최저임금 미달 시급/월급',
    pattern: /(시급|시간당|시간급|월급|월\s*(?:급여|임금)|기본급)[^.]*?\d/,
    check: (n, s, ctx) => {
      if (/시급|시간당|시간급/.test(s)) return n.amounts.some((a) => a >= 1000 && a < ctx.minHourly);
      // 문장의 '주 N시간' → 계약서 전체에서 추출한 주당 근로시간 → 40시간 순으로 쓴다 (주 20시간 단시간 근로자 오탐 방지)
      const h = parseFloat(/주\s*(\d+(?:\.\d+)?)\s*시간/.exec(s)?.[1] ?? '') || ctx.weeklyHours || 40;
      return n.amounts.some((a) => a >= 100000 && a < ctx.minHourly * monthlyPaidHours(h));
    },
    statuteIds: ['MWA-6'], query: '최저임금 효력 시간급 미달',
    explanation: '적힌 임금을 시간급으로 바꾸면 공개된 최저임금 기준과 차이가 확인됩니다.',
    suggestion: '제O조 (임금) 사용자는 근로자에게 최저임금법에 따라 고시된 해당 연도 최저임금 이상의 임금을 지급하며, 임금의 구성항목·계산방법·지급방법 및 지급일을 이 계약서에 명시한다.',
  },
  {
    id: 'EMP-PENALTY', type: 'employment', severity: 'high', title: '지각·무단퇴사 위약금/손해배상 예정',
    pattern: /(지각|결근|무단\s*(?:퇴사|결근)|조기\s*퇴사|중도\s*퇴사|퇴사)[^.]*?(위약금|벌금|손해\s*배상|배상금|공제|차감)|(위약금|벌금|손해\s*배상액?)[^.]*?(예정|지급하여야|물어야|공제)|(그만두|퇴사|퇴직|이직)[^.]*?(교육비|연수비|훈련비|위약금|벌금|배상)[^.]*?(물어|반환|배상|지급|공제|낸다|내야|부담)/,
    // 퇴사 시 4대 보험료(건강보험·국민연금 등)·소득세 정산은 법정 원천징수 정산이다(위약금·교육비 등이 함께 있으면 예외 아님)
    safeGuard: anyOf(
      /예정하지\s*않|정하지\s*않|금지한다|제\s*20\s*조를?\s*준수|실제\s*발생한\s*손해/,
      unless(/위약금|벌금|교육비|연수비|훈련비|배상금|손해\s*배상/, /4대\s*보험|사회\s*보험|건강\s*보험|국민\s*연금|고용\s*보험|산재\s*보험|소득세|원천\s*징수/),
    ),
    statuteIds: ['LSA-20'], query: '위약 예정 금지 손해배상액 근로계약',
    explanation: '지각·퇴사 등에 미리 정한 벌금·배상액(교육비 반환 포함)을 물리는 내용이 있어, 위약 예정을 금지한 공개 법령 기준과 차이가 확인됩니다.',
    suggestion: '제O조 (위약 예정의 금지) 사용자는 근로계약 불이행에 대한 위약금 또는 손해배상액을 미리 정하지 아니하며, 지각·결근·퇴사 등을 이유로 벌금이나 교육비 반환 등의 금액을 임금에서 공제하지 아니한다. 실제로 발생한 손해는 관계 법령에 따라 별도로 정산한다.',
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
    suggestion: '제O조 (가산임금) 사용자는 연장근로·야간근로(오후 10시부터 다음 날 오전 6시까지)·휴일근로에 대하여 통상임금의 100분의 50 이상을 가산하여 근로자에게 별도로 지급한다.',
  },
  {
    id: 'EMP-NO-CONTRACT', type: 'employment', severity: 'medium', title: '근로계약서 서면 미교부/교부 거부',
    pattern: /(근로계약서|계약서)[^.]*?(교부하지\s*않|작성하지\s*않|미교부|미작성|주지\s*않|생략)|구두\s*(?:로|계약)/,
    safeGuard: /교부한다|교부하며|작성하여\s*교부|1부씩/,
    statuteIds: ['LSA-17'], query: '근로조건 명시 서면 교부 근로계약서',
    explanation: '근로계약서를 서면으로 주지 않는 내용이 있어, 주요 근로조건의 서면 명시·교부를 정한 공개 법령 기준과 차이가 확인됩니다.',
    suggestion: '제O조 (계약서 교부) 사용자는 이 계약을 체결함과 동시에 계약서 2부를 작성하여 서명·날인한 후 그중 1부를 근로자에게 교부한다.',
  },
  {
    id: 'EMP-HOLIDAY-PAY', type: 'employment', severity: 'medium', title: '주휴수당·연차유급휴가 일괄 미지급',
    pattern: /(주휴\s*수당|주휴|연차\s*(?:유급\s*)?휴가|연차\s*수당|연차)[^.]*?(없|지급하지\s*않|미지급|포함|부여하지\s*않|인정하지\s*않|일괄)/,
    safeGuard: /(?:근로기준)?법에\s*따라[^.]*?(?:지급|부여)|별도로?\s*지급한다|부여한다/,
    // 주휴(제55조)는 규모와 무관하게 적용되지만, 연차유급휴가(제60조)는 상시 5인 미만 사업장에 적용되지 않는다
    skipIf: (ctx, s) =>
      ctx.employeeCount !== undefined && ctx.employeeCount < 5 && /연차/.test(s) && !/주휴/.test(s)
        ? `상시 5인 미만 사업장은 연차유급휴가 제60조 적용 제외 (상시 근로자 ${ctx.employeeCount}명)`
        : undefined,
    skipTitle: '근로기준법 제60조(연차유급휴가)',
    statuteIds: ['LSA-55', 'LSA-17', 'MWA-6'], query: '주휴일 주휴수당 연차 유급휴가 근로조건 명시 최저임금',
    explanation: '주휴수당이나 연차유급휴가를 주지 않거나 임금에 일괄 포함한 것으로 처리해, 공개 법령·표준근로계약서 기준과 차이가 확인됩니다.',
    suggestion: '제O조 (휴일 및 휴가) 사용자는 1주 동안의 소정근로일을 개근한 근로자에게 1주에 평균 1회 이상의 유급휴일을 주고 주휴수당을 임금과 별도로 지급하며, 연차유급휴가는 근로기준법에서 정하는 바에 따라 부여한다.',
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
        // 패턴·안전 표현은 정규화 문장(아니한다→않는다 등)으로, 숫자 판정은 원문 문장으로 본다
        const normalized = normalizeClauseForMatch(sentence);
        const m = rule.pattern.exec(normalized);
        if (!m || rule.safeGuard?.test(normalized)) continue;
        const numbers = extractNumbers(sentence);
        if (rule.check && !rule.check(numbers, sentence, ruleCtx)) continue;

        const skipReason = rule.skipIf?.(ruleCtx, normalized);
        if (skipReason) {
          skipped.push({ ruleId: rule.id, title: rule.skipTitle ?? rule.title, clauseIndex: clause.index, reason: skipReason });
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
