import {
  defaultDueMs, isCheckinRule,
  type CheckinState, type DayFilter, type Pursuit, type RecurrenceRule,
  type ReminderStrength, type ServerMessage, type Settings, type TimeWindow, type WorkCalendarConfig,
} from './types.js';
import { addDaysKey, dayKeyOf, matchesDayFilter, parseDayKey } from './calendar.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** 强提醒逾期复催槽位：0=到点，1=+15m，2=+1h，之后每 2h 递增 */
export function strongRenudgeSlot(overdueMs: number): number {
  if (overdueMs < 15 * MIN) return 0;
  if (overdueMs < 60 * MIN) return 1;
  if (overdueMs < 180 * MIN) return 2;
  return 2 + Math.floor((overdueMs - 60 * MIN) / (120 * MIN));
}

/** 弱提醒单条复催槽位：0=到点，1=+30m（更久后交由用户级 3h 汇总） */
export function weakSingleSlot(overdueMs: number): number {
  return overdueMs >= 30 * MIN ? 1 : 0;
}

export const WEAK_DIGEST_INTERVAL_MS = 3 * HOUR;

/** 复催档位与文案只此一份：调度器用它建 nudge，welcome 用它补发；客户端只比较文案。 */
export function overdueReason(
  strength: Pursuit['strength'],
  dueAt: number,
  nowMs: number,
): { slot: number; reason: string } {
  const overdueMs = nowMs - dueAt;
  if (strength === 'strong') {
    const slot = strongRenudgeSlot(overdueMs);
    return {
      slot,
      reason: slot === 0
        ? '到点了，先处理这条'
        : `已逾期 ${overdueDurationText(overdueMs)}，仍待处理`,
    };
  }
  const slot = weakSingleSlot(overdueMs);
  return {
    slot,
    reason: slot === 0
      ? '到点了，看一下'
      : `已逾期 ${overdueDurationText(overdueMs)}，别忘了处理`,
  };
}

export function overdueDurationText(overdueMs: number): string {
  const min = Math.floor(Math.max(0, overdueMs) / MIN);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时`;
  return `${Math.floor(h / 24)} 天`;
}

export function stalenessOf(lastActivityAt: number, nowMs: number): number {
  return Math.max(0, nowMs - lastActivityAt);
}

export function inQuietHours(s: Settings, atMs = Date.now()): boolean {
  const d = new Date(atMs);
  const min = d.getHours() * 60 + d.getMinutes();
  const start = s.quietStartMin;
  const end = s.quietEndMin;
  return start <= end ? min >= start && min < end : min >= start || min < end;
}

export function suggestNextStep(p: Pursuit): string | null {
  const next = p.steps.find((s) => s.state !== 'done');
  if (next) return next.text;
  return `今天花 5 分钟做第一步：${p.text}`;
}

export function focusReason(p: Pursuit): string {
  if (p.dueAt === null) return '还没定截止时间，点开定一个';
  const nowMs = Date.now();
  if (p.dueAt < nowMs) return '已逾期，优先处理';
  if (p.dueAt - nowMs <= DAY) return '快到点了，先准备一下';
  const next = p.steps.find((s) => s.state !== 'done');
  return next ? `下一步：${next.text}` : `截止 ${new Date(p.dueAt).toLocaleString('zh-CN')}`;
}

function setDayClamped(d: Date, day: number): void {
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(Math.max(1, day), last));
}

function yearlyAt(base: Date, year: number, month: number, day: number): Date {
  const d = new Date(year, month, 1, base.getHours(), base.getMinutes(), base.getSeconds(), base.getMilliseconds());
  setDayClamped(d, day);
  return d;
}

export const DEFAULT_INTERVAL_MIN = 45;
export const DEFAULT_INTERVAL_WINDOWS: readonly TimeWindow[] = [
  { startMin: 9 * 60, endMin: 12 * 60 },
  { startMin: 13 * 60 + 30, endMin: 18 * 60 },
];

export function intervalMinutesOf(rule: RecurrenceRule): number {
  const n = rule.intervalMin;
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(720, Math.max(5, Math.round(n))) : DEFAULT_INTERVAL_MIN;
}

export function intervalWindowsOf(rule: RecurrenceRule): TimeWindow[] {
  const raw = rule.windows?.length ? rule.windows : DEFAULT_INTERVAL_WINDOWS;
  return [...raw]
    .map((w) => ({ startMin: w.startMin, endMin: w.endMin }))
    .sort((a, b) => a.startMin - b.startMin);
}

export function checkinCountToday(p: Pick<Pursuit, 'checkinState'>, nowMs: number): number {
  const st = p.checkinState;
  if (!st || st.day !== dayKeyOf(nowMs)) return 0;
  return Math.max(0, st.count);
}

function dayAtMin(dayKey: string, min: number): number {
  const dt = parseDayKey(dayKey)!;
  dt.setHours(0, min, 0, 0);
  return dt.getTime();
}

function minOfMs(ms: number): number {
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
}

function nextMatchingDayKey(startKey: string, filter: DayFilter | undefined, calendar?: WorkCalendarConfig | null): string | null {
  let key = startKey;
  for (let i = 0; i < 400; i++) {
    if (matchesDayFilter(key, filter, calendar)) return key;
    key = addDaysKey(key, 1);
  }
  return null;
}

function firstAutoDueOnDay(dayKey: string, rule: RecurrenceRule): number {
  const first = intervalWindowsOf(rule)[0];
  const targetMin = Math.min(first.startMin + intervalMinutesOf(rule), first.endMin);
  return dayAtMin(dayKey, targetMin);
}

/** 签到间隔任务创建或切规则时的初始下次提醒时刻 */
export function initialIntervalDue(
  rule: RecurrenceRule, nowMs: number, calendar?: WorkCalendarConfig | null,
): number | null {
  if (!isCheckinRule(rule)) return null;
  if (rule.startMode === 'manual') return null;
  const today = dayKeyOf(nowMs);
  const wins = intervalWindowsOf(rule);
  const stepMin = intervalMinutesOf(rule);
  if (matchesDayFilter(today, rule.dayFilter, calendar)) {
    const curMin = minOfMs(nowMs);
    for (let i = 0; i < wins.length; i++) {
      const w = wins[i];
      if (curMin < w.startMin) return dayAtMin(today, Math.min(w.startMin + stepMin, w.endMin));
      if (curMin <= w.endMin) {
        const cand = nowMs + stepMin * MIN;
        if (dayKeyOf(cand) === today && minOfMs(cand) <= w.endMin) return cand;
        if (i + 1 < wins.length) return dayAtMin(today, wins[i + 1].startMin);
        break;
      }
    }
  }
  const nextDay = nextMatchingDayKey(addDaysKey(today, 1), rule.dayFilter, calendar);
  return nextDay ? firstAutoDueOnDay(nextDay, rule) : null;
}

/** 点击「签到」后按当前时刻重算下一轮提醒时刻 */
export function nextIntervalAfterCheckin(
  rule: RecurrenceRule, nowMs: number, countAfterCheckin: number, calendar?: WorkCalendarConfig | null,
): number | null {
  if (!isCheckinRule(rule)) return null;
  const today = dayKeyOf(nowMs);
  const manual = rule.startMode === 'manual';
  const goalReached = typeof rule.dailyGoal === 'number' && rule.dailyGoal > 0 && countAfterCheckin >= rule.dailyGoal;
  if (goalReached) {
    if (manual) return null;
    const nextDay = nextMatchingDayKey(addDaysKey(today, 1), rule.dayFilter, calendar);
    return nextDay ? firstAutoDueOnDay(nextDay, rule) : null;
  }
  const wins = intervalWindowsOf(rule);
  const candMs = nowMs + intervalMinutesOf(rule) * MIN;
  if (matchesDayFilter(today, rule.dayFilter, calendar) && dayKeyOf(candMs) === today) {
    const candMin = minOfMs(candMs);
    for (const w of wins) {
      if (candMin >= w.startMin && candMin <= w.endMin) return candMs;
      if (candMin < w.startMin) return dayAtMin(today, w.startMin);
    }
  }
  if (manual) return null;
  const nextDay = nextMatchingDayKey(addDaysKey(today, 1), rule.dayFilter, calendar);
  return nextDay ? firstAutoDueOnDay(nextDay, rule) : null;
}

/** 签到任务离开当前窗口或跨天时返回翻篇后的新 dueAt（或 null）；仍在窗口内返回 undefined */
export function rolloverIntervalDueIfExpired(
  rule: RecurrenceRule,
  dueAt: number | null,
  nowMs: number,
  todayCount: number,
  calendar?: WorkCalendarConfig | null,
): number | null | undefined {
  if (!isCheckinRule(rule) || dueAt === null || dueAt > nowMs) return undefined;
  const dueDay = dayKeyOf(dueAt);
  const nowDay = dayKeyOf(nowMs);
  const wins = intervalWindowsOf(rule);
  const sameValidDay = dueDay === nowDay && matchesDayFilter(nowDay, rule.dayFilter, calendar);
  if (sameValidDay) {
    const dueMin = minOfMs(dueAt);
    const nowMin = minOfMs(nowMs);
    const dueWin = wins.find((w) => dueMin >= w.startMin && dueMin <= w.endMin);
    if (dueWin && nowMin <= dueWin.endMin) return undefined;
  }
  const goalReached = typeof rule.dailyGoal === 'number' && rule.dailyGoal > 0 && todayCount >= rule.dailyGoal;
  const manual = rule.startMode === 'manual';
  if (!goalReached && matchesDayFilter(nowDay, rule.dayFilter, calendar)) {
    const nowMin = minOfMs(nowMs);
    for (const w of wins) {
      if (nowMin < w.startMin) {
        if (manual && todayCount === 0) return null;
        return manual ? dayAtMin(nowDay, w.startMin)
          : (dueDay === nowDay ? dayAtMin(nowDay, w.startMin) : dayAtMin(nowDay, Math.min(w.startMin + intervalMinutesOf(rule), w.endMin)));
      }
      if (nowMin <= w.endMin) {
        if (manual) return todayCount > 0 ? Math.min(nowMs + intervalMinutesOf(rule) * MIN, dayAtMin(nowDay, w.endMin)) : null;
        const first = dayAtMin(nowDay, Math.min(w.startMin + intervalMinutesOf(rule), w.endMin));
        return first > nowMs ? first : Math.min(nowMs + intervalMinutesOf(rule) * MIN, dayAtMin(nowDay, w.endMin));
      }
    }
  }
  if (manual) return null;
  const nextDay = nextMatchingDayKey(addDaysKey(nowDay, 1), rule.dayFilter, calendar);
  return nextDay ? firstAutoDueOnDay(nextDay, rule) : null;
}

/** 构造本次签到后的 CheckinState */
export function nextCheckinState(prev: CheckinState | null | undefined, nowMs: number): CheckinState {
  const today = dayKeyOf(nowMs);
  const count = prev && prev.day === today ? Math.max(0, prev.count) + 1 : 1;
  return { day: today, count, lastAt: nowMs };
}

/** 日历配置变更后，重排未来落入非生效日的活跃周期/签到任务 */
export function realignDueForCalendar(
  p: Pick<Pursuit, 'status' | 'dueAt' | 'recurrence'>,
  nowMs: number,
  calendar?: WorkCalendarConfig | null,
): number | null | undefined {
  if (p.status !== 'active' || !p.recurrence) return undefined;
  const filter = p.recurrence.dayFilter;
  if (!filter || filter === 'all') return undefined;
  if (p.dueAt === null || p.dueAt <= nowMs) return undefined;
  if (matchesDayFilter(dayKeyOf(p.dueAt), filter, calendar)) return undefined;
  if (isCheckinRule(p.recurrence)) return initialIntervalDue(p.recurrence, nowMs, calendar);
  const d = new Date(p.dueAt);
  const nextDay = nextMatchingDayKey(addDaysKey(dayKeyOf(p.dueAt), 1), filter, calendar);
  if (!nextDay) return undefined;
  const dt = parseDayKey(nextDay)!;
  dt.setHours(d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
  return dt.getTime();
}

function alignByDayFilter(d: Date, filter: DayFilter | undefined, calendar?: WorkCalendarConfig | null): void {
  if (!filter || filter === 'all') return;
  for (let i = 0; i < 400; i++) {
    if (matchesDayFilter(dayKeyOf(d.getTime()), filter, calendar)) return;
    d.setDate(d.getDate() + 1);
  }
}

/** 下一次发生时间。每个频率只认自己的字段，支持按工作日历过滤生效日 */
export function nextOccurrence(
  fromMs: number, rule: RecurrenceRule, calendar?: WorkCalendarConfig | null,
): number | null {
  if (rule.freq === 'interval') return initialIntervalDue(rule, fromMs, calendar);
  const base = new Date(fromMs);
  const d = new Date(fromMs);

  switch (rule.freq) {
    case 'daily':
      d.setDate(d.getDate() + 1);
      alignByDayFilter(d, rule.dayFilter, calendar);
      break;
    case 'weekly': {
      const wanted = rule.byWeekday?.length ? new Set(rule.byWeekday) : null;
      if (!wanted) {
        d.setDate(d.getDate() + 7);
        alignByDayFilter(d, rule.dayFilter, calendar);
        break;
      }
      d.setDate(d.getDate() + 1);
      let guard = 0;
      while ((!wanted.has(d.getDay()) || !matchesDayFilter(dayKeyOf(d.getTime()), rule.dayFilter, calendar)) && guard++ < 400) {
        d.setDate(d.getDate() + 1);
      }
      break;
    }
    case 'monthly': {
      const day = rule.byMonthday ?? base.getDate();
      d.setDate(1);
      d.setMonth(d.getMonth() + 1);
      setDayClamped(d, day);
      alignByDayFilter(d, rule.dayFilter, calendar);
      break;
    }
    case 'quarterly': {
      const day = rule.byMonthday ?? base.getDate();
      d.setDate(1);
      d.setMonth(d.getMonth() + 3);
      setDayClamped(d, day);
      alignByDayFilter(d, rule.dayFilter, calendar);
      break;
    }
    case 'yearly': {
      const month = rule.byMonth !== undefined ? rule.byMonth - 1 : base.getMonth();
      const day = rule.byMonthday ?? base.getDate();
      let candidate = yearlyAt(base, base.getFullYear(), month, day);
      alignByDayFilter(candidate, rule.dayFilter, calendar);
      if (candidate.getTime() <= fromMs) {
        candidate = yearlyAt(base, base.getFullYear() + 1, month, day);
        alignByDayFilter(candidate, rule.dayFilter, calendar);
      }
      return candidate.getTime();
    }
  }

  return d.getTime();
}

// 迟到或静音只改变本次投递时刻。跨过多个周期时跳过漏掉的档，不从实际唤醒时间重新排期。
export function nextScheduledDue(
  due: number, rule: RecurrenceRule, now: number, calendar?: WorkCalendarConfig | null,
): number | null {
  if (rule.freq === 'interval') return initialIntervalDue(rule, now, calendar);
  let cursor = due;
  while (true) {
    const next = nextOccurrence(cursor, rule, calendar);
    if (next === null || !(next > cursor)) return null;
    if (next > now) return next;
    cursor = next;
  }
}

export function byDue(a: Pursuit, b: Pursuit): number {
  if (a.dueAt === null) return b.dueAt === null ? 0 : 1;
  if (b.dueAt === null) return -1;
  return a.dueAt - b.dueAt
    || a.importanceSort - b.importanceSort
    || a.createdAt - b.createdAt;
}

export function channelFor(strength: ReminderStrength): 'notification' | 'takeover' {
  return strength === 'strong' ? 'takeover' : 'notification';
}

/** 拆小/延期后的新节点：用户给的时间优先，否则按强弱默认值，已有更近的截止时间保留 */
function nextDue(p: Pursuit, strength: ReminderStrength, nowMs: number, requested: number): number {
  if (Number.isFinite(requested)) return requested;
  const fallback = defaultDueMs(strength, nowMs);
  return p.dueAt !== null && p.dueAt > nowMs ? Math.min(p.dueAt, fallback) : fallback;
}

export function followupDue(
  p: Pursuit, strength: ReminderStrength, nowMs: number, requested: number, calendar?: WorkCalendarConfig | null,
): number {
  if (p.recurrence && !Number.isFinite(requested)) {
    return nextScheduledDue(p.dueAt ?? nowMs, p.recurrence, nowMs, calendar) ?? nextDue(p, strength, nowMs, requested);
  }
  return nextDue(p, strength, nowMs, requested);
}

export function mondayOf(nowMs: number) {
  const d = new Date(nowMs);
  const monday = new Date(d);
  monday.setHours(0, 0, 0, 0);
  monday.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return monday.getTime();
}

export function weeklyPlan(all: Pick<Pursuit, 'status' | 'project' | 'dueAt'>[], nowMs: number): Extract<ServerMessage, {t: 'pursuit.weekly_plan'}> | null {
  const end = nowMs + 7 * DAY;
  const open = all.filter((p) => p.status !== 'done' && p.status !== 'archived');
  const next7d = open.filter((p) => p.dueAt !== null && p.dueAt >= nowMs && p.dueAt <= end).length;
  const undated = open.filter((p) => p.dueAt === null).length;
  if (!next7d && !undated) return null;
  const projects = new Map<string, { name: string; nextDueAt: number | null; done: number; total: number }>();
  for (const p of all) {
    const name = p.project?.trim();
    if (!name) continue;
    const row = projects.get(name) ?? { name, nextDueAt: null, done: 0, total: 0 };
    row.total++;
    if (p.status === 'done') row.done++;
    if (p.status !== 'done' && p.status !== 'archived' && p.dueAt !== null && p.dueAt > nowMs) {
      row.nextDueAt = row.nextDueAt === null ? p.dueAt : Math.min(row.nextDueAt, p.dueAt);
    }
    projects.set(name, row);
  }
  return {
    t: 'pursuit.weekly_plan',
    next7d,
    undated,
    projects: [...projects.values()].sort((a, b) => (a.nextDueAt ?? Infinity) - (b.nextDueAt ?? Infinity)),
    serverTs: nowMs,
  };
}

export function nudgeFor(strength: ReminderStrength, dueAt: number, nowMs: number) {
  const { slot, reason } = overdueReason(strength, dueAt, nowMs);
  const prefix = strength === 'strong' ? 'strong' : 'weak';
  const fireKey = slot === 0
    ? `${prefix}-due-${dueAt}`
    : `${prefix}-due-${dueAt}-r${slot}`;
  return { fireKey, reason, slot };
}

export function expired(dueAt: number, nowMs: number, settings: Settings) {
  return nowMs - dueAt >= settings.archiveAfterDays * DAY;
}
