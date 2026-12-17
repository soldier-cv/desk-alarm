import type { DayFilter, RecurrenceRule, TimeWindow } from '../../../shared/types';
import { DEFAULT_INTERVAL_MIN, DEFAULT_INTERVAL_WINDOWS } from '../../../shared/policy';

export type Freq = RecurrenceRule['freq'] | 'none';

export function completionLabel(rule: RecurrenceRule | null, fallback = '完成') {
  if (!rule) return fallback;
  return rule.freq === 'interval' ? '结束打卡计划' : '完成并停止重复';
}

export interface RuleFields {
  byWeekday: string;
  byMonthday: string;
  byMonth: string;
  dayFilter: DayFilter;
  intervalMin: string;
  windows: string;
  startMode: 'auto' | 'manual';
  dailyGoal: string;
}

export const WORKDAY_WINDOWS_TEXT = '09:00-12:00, 13:30-18:00';
export const ALLDAY_WINDOWS_TEXT = '09:00-21:00';

export const EMPTY_RULE_FIELDS: RuleFields = {
  byWeekday: '',
  byMonthday: '',
  byMonth: '',
  dayFilter: 'all',
  intervalMin: String(DEFAULT_INTERVAL_MIN),
  windows: WORKDAY_WINDOWS_TEXT,
  startMode: 'auto',
  dailyGoal: '',
};

/** 每个频率只显示自己用得上的字段，避免互相覆盖的歧义 */
export function fieldsFor(
  freq: Freq,
): Array<'weekday' | 'monthday' | 'month' | 'dayFilter' | 'interval'> {
  switch (freq) {
    case 'daily': return ['dayFilter'];
    case 'weekly': return ['weekday', 'dayFilter'];
    case 'monthly':
    case 'quarterly': return ['monthday', 'dayFilter'];
    case 'yearly': return ['month', 'monthday', 'dayFilter'];
    case 'interval': return ['interval', 'dayFilter'];
    default: return [];
  }
}

export function formatTimeWindows(windows?: readonly TimeWindow[]): string {
  const list = windows?.length ? windows : DEFAULT_INTERVAL_WINDOWS;
  const fmt = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return list.map((w) => `${fmt(w.startMin)}-${fmt(w.endMin)}`).join(', ');
}

export function parseTimeWindows(raw: string): TimeWindow[] | undefined {
  const parts = raw.split(/[,，;；\n]+/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length || parts.length > 3) return undefined;
  const out: TimeWindow[] = [];
  for (const part of parts) {
    const m = part.match(/^(\d{1,2})[:：](\d{2})\s*[-–~至到]\s*(\d{1,2})[:：](\d{2})$/);
    if (!m) return undefined;
    const sh = Number(m[1]), sm = Number(m[2]), eh = Number(m[3]), em = Number(m[4]);
    if (sh > 23 || sm > 59 || em > 59 || eh > 24 || (eh === 24 && em > 0)) return undefined;
    const startMin = sh * 60 + sm;
    const endMin = eh * 60 + em;
    if (endMin <= startMin) return undefined;
    out.push({ startMin, endMin });
  }
  out.sort((a, b) => a.startMin - b.startMin);
  for (let i = 1; i < out.length; i++) if (out[i].startMin < out[i - 1].endMin) return undefined;
  return out;
}

export function ruleFields(rule: RecurrenceRule | null): RuleFields {
  if (!rule) return { ...EMPTY_RULE_FIELDS };
  return {
    byWeekday: (rule.byWeekday ?? []).join(','),
    byMonthday: rule.byMonthday?.toString() ?? '',
    byMonth: rule.byMonth?.toString() ?? '',
    dayFilter: rule.dayFilter ?? 'all',
    intervalMin: String(rule.intervalMin ?? DEFAULT_INTERVAL_MIN),
    windows: formatTimeWindows(rule.windows),
    startMode: rule.startMode ?? 'auto',
    dailyGoal: rule.dailyGoal ? String(rule.dailyGoal) : '',
  };
}

function parseWeekday(raw: string): number[] | undefined {
  const list = [...new Set(raw.split(/[,，\s]+/).filter(Boolean).map(Number))]
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  return list.length ? list : undefined;
}

function parseDay(raw: string, min: number, max: number): number | undefined {
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
}

export function buildRecurrence(freq: Freq, fields: Partial<RuleFields>): RecurrenceRule | null {
  if (freq === 'none') return null;
  const rule: RecurrenceRule = { freq };
  const dayFilter = fields.dayFilter;
  if (dayFilter && dayFilter !== 'all') rule.dayFilter = dayFilter;
  if (freq === 'interval') {
    rule.intervalMin = parseDay(fields.intervalMin ?? '', 5, 720) ?? DEFAULT_INTERVAL_MIN;
    rule.windows = parseTimeWindows(fields.windows ?? '') ?? [...DEFAULT_INTERVAL_WINDOWS];
    rule.startMode = fields.startMode === 'manual' ? 'manual' : 'auto';
    const goal = parseDay(fields.dailyGoal ?? '', 1, 50);
    if (goal !== undefined) rule.dailyGoal = goal;
    return rule;
  }
  if (freq === 'weekly') {
    const byWeekday = parseWeekday(fields.byWeekday ?? '');
    if (byWeekday) rule.byWeekday = byWeekday;
    return rule;
  }
  if (freq === 'monthly' || freq === 'quarterly') {
    const byMonthday = parseDay(fields.byMonthday ?? '', 1, 31);
    if (byMonthday !== undefined) rule.byMonthday = byMonthday;
    return rule;
  }
  if (freq === 'yearly') {
    const byMonth = parseDay(fields.byMonth ?? '', 1, 12);
    const byMonthday = parseDay(fields.byMonthday ?? '', 1, 31);
    if (byMonth !== undefined) rule.byMonth = byMonth;
    if (byMonthday !== undefined) rule.byMonthday = byMonthday;
  }
  return rule;
}
