import { defaultDueMs, type Pursuit, type RecurrenceRule, type Settings, type ReminderStrength, type ServerMessage } from './types.js';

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

/** 下一次发生时间。每个频率只认自己的字段，规则不会互相叠加 */
export function nextOccurrence(fromMs: number, rule: RecurrenceRule): number | null {
  const base = new Date(fromMs);
  const d = new Date(fromMs);

  switch (rule.freq) {
    case 'daily':
      d.setDate(d.getDate() + 1);
      break;
    case 'weekly': {
      const wanted = rule.byWeekday?.length ? new Set(rule.byWeekday) : null;
      if (!wanted) {
        d.setDate(d.getDate() + 7);
        break;
      }
      d.setDate(d.getDate() + 1);
      let guard = 0;
      while (!wanted.has(d.getDay()) && guard++ < 7) d.setDate(d.getDate() + 1);
      break;
    }
    case 'monthly': {
      const day = rule.byMonthday ?? base.getDate();
      d.setDate(1);
      d.setMonth(d.getMonth() + 1);
      setDayClamped(d, day);
      break;
    }
    case 'quarterly': {
      const day = rule.byMonthday ?? base.getDate();
      d.setDate(1);
      d.setMonth(d.getMonth() + 3);
      setDayClamped(d, day);
      break;
    }
    case 'yearly': {
      const month = rule.byMonth !== undefined ? rule.byMonth - 1 : base.getMonth();
      const day = rule.byMonthday ?? base.getDate();
      let candidate = yearlyAt(base, base.getFullYear(), month, day);
      if (candidate.getTime() <= fromMs) candidate = yearlyAt(base, base.getFullYear() + 1, month, day);
      return candidate.getTime();
    }
  }

  return d.getTime();
}

// 迟到或静音只改变本次投递时刻。跨过多个周期时跳过漏掉的档，不从实际唤醒时间重新排期。
export function nextScheduledDue(due: number, rule: RecurrenceRule, now: number): number | null {
  let cursor = due;
  while (true) {
    const next = nextOccurrence(cursor, rule);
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

export function followupDue(p: Pursuit, strength: ReminderStrength, nowMs: number, requested: number): number {
  if (p.recurrence && !Number.isFinite(requested)) {
    return nextScheduledDue(p.dueAt ?? nowMs, p.recurrence, nowMs) ?? nextDue(p, strength, nowMs, requested);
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
