// SafeSign Agent — Action Kit: RFC 5545 iCalendar(.ics) 내보내기
// 종일 일정(VALUE=DATE) + 당일 알림(VALARM). 줄바꿈은 CRLF, 75옥텟 줄접기, TEXT 값 이스케이프.

import type { IcsEvent } from './types';

const CRLF = '\r\n';
const PRODID = '-//SafeSign Agent//SJCU 2026//KO';
const DEFAULT_ALARM_HOUR = 9;

/** RFC 5545 3.3.11 TEXT 이스케이프: \ ; , 줄바꿈. 제어문자는 제거한다. */
function escapeText(value: string): string {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

function utf8Length(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

/** RFC 5545 3.1: 한 줄 75옥텟 초과 시 CRLF + 공백 한 칸으로 접는다(멀티바이트 글자는 쪼개지 않음). */
function foldLine(line: string): string {
  const out: string[] = [];
  let current = '';
  let bytes = 0;
  for (const ch of Array.from(line)) {
    const len = utf8Length(ch);
    if (bytes + len > 75) {
      out.push(current);
      current = ` ${ch}`;
      bytes = 1 + len;
    } else {
      current += ch;
      bytes += len;
    }
  }
  out.push(current);
  return out.join(CRLF);
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** 'YYYY-MM-DD' → UTC 자정 Date. 존재하지 않는 날짜(2026-02-30 등)는 RangeError. */
function parseDate(date: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date ?? '').trim());
  if (!m) throw new RangeError(`ICS 날짜 형식 오류: "${date}" (YYYY-MM-DD 필요)`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new RangeError(`ICS 날짜 값 오류: "${date}" (존재하지 않는 날짜)`);
  }
  return dt;
}

function formatDate(dt: Date): string {
  return `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}`;
}

function formatUtcStamp(dt: Date): string {
  return `${formatDate(dt)}T${pad2(dt.getUTCHours())}${pad2(dt.getUTCMinutes())}${pad2(dt.getUTCSeconds())}Z`;
}

function normalizeUid(uid: string, index: number): string {
  const base = String(uid ?? '').replace(/[\r\n]/g, '').trim() || `safesign-event-${index + 1}`;
  return base.includes('@') ? base : `${base}@safesign-agent`;
}

function alarmTrigger(hour: number | undefined): string {
  const h = typeof hour === 'number' && Number.isFinite(hour) ? Math.min(23, Math.max(0, Math.floor(hour))) : DEFAULT_ALARM_HOUR;
  return h === 0 ? 'PT0S' : `PT${h}H`;
}

export function buildIcs(events: IcsEvent[], now: Date = new Date()): string {
  const stamp = formatUtcStamp(Number.isFinite(now.getTime()) ? now : new Date());
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${PRODID}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText('SafeSign Agent 계약 일정')}`,
    'X-WR-TIMEZONE:Asia/Seoul',
  ];

  (events ?? []).forEach((ev, i) => {
    const start = parseDate(ev.date);
    const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    const title = escapeText(ev.title);
    lines.push(
      'BEGIN:VEVENT',
      `UID:${escapeText(normalizeUid(ev.uid, i))}`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${formatDate(start)}`,
      `DTEND;VALUE=DATE:${formatDate(end)}`,
      `SUMMARY:${title}`,
      `DESCRIPTION:${escapeText(ev.description)}`,
      'TRANSP:TRANSPARENT',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${title}`,
      // 종일 일정은 시작(당일 0시) 기준 상대 시각으로 알림
      `TRIGGER;RELATED=START:${alarmTrigger(ev.alarmHour)}`,
      'END:VALARM',
      'END:VEVENT',
    );
  });

  lines.push('END:VCALENDAR');
  return lines.map(foldLine).join(CRLF) + CRLF;
}
