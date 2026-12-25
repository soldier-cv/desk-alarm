import type { Pursuit, Step } from '../../shared/types';
import { mondayOf } from '../../shared/policy';
import { completedBy, delays } from './local/delays';

const DAY = 86_400_000;
const STALE_MS = 24 * 60 * 60_000;

export type DashboardScope = 'week' | 'month';
export type FocusReason = 'delay' | 'overdue' | 'today' | 'soon' | 'stalled' | 'planned';

export interface DashboardRange {
  start: number;
  end: number;
}

export interface DashboardTaskItem {
  pursuit: Pursuit;
  done: boolean;
  delayCount: number;
  delayDuration: number;
  originalDue: number | null;
  overdueMs: number;
}

export interface DashboardDay {
  start: number;
  end: number;
  /** 周一为 0，周日为 6 */
  index: number;
  today: boolean;
  items: DashboardTaskItem[];
}

export interface DashboardFocusItem extends DashboardTaskItem {
  reason: FocusReason;
  staleMs: number;
  nextStep: Step | null;
  doneSteps: number;
  totalSteps: number;
}

export interface DashboardReason {
  label: string;
  count: number;
}

export interface DashboardData {
  now: number;
  rangeStart: number;
  rangeEnd: number;
  days: DashboardDay[];
  summary: {
    promised: number;
    delivered: number;
    inProgress: number;
    dragging: number;
    pushedMs: number;
    onTimeRate: number | null;
    timely: number;
    late: number;
    rescued: number;
    knownDue: number;
  };
  focusItems: DashboardFocusItem[];
  deliveredItems: Pursuit[];
  draggingItems: Pursuit[];
  keyItems: DashboardTaskItem[];
  reasons: DashboardReason[];
  recurringDelivered: number;
  unknownDueDelivered: number;
}

export function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function addLocalDays(start: number, days: number): number {
  const d = new Date(start);
  d.setDate(d.getDate() + days);
  return startOfDay(d.getTime());
}

export function addMonths(anchor: number, delta: number): number {
  const d = new Date(anchor);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  d.setMonth(d.getMonth() + delta);
  return d.getTime();
}

export function monthRange(anchor: number): DashboardRange {
  const start = addMonths(anchor, 0);
  return { start, end: addMonths(start, 1) };
}

export function dashboardRange(scope: DashboardScope, now: number, monthOffset = 0): DashboardRange {
  if (scope === 'week') {
    const start = mondayOf(now);
    return { start, end: addLocalDays(start, 7) };
  }
  return monthRange(addMonths(now, monthOffset));
}

export function formatDuration(ms: number): string {
  const min = Math.max(0, Math.ceil(ms / 60_000));
  if (min < 60) return `${min} 分钟`;
  const hours = Math.floor(min / 60);
  const mins = min % 60;
  if (hours < 24) return mins ? `${hours} 小时 ${mins} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const rem = hours % 24;
  return rem ? `${days} 天 ${rem} 小时` : `${days} 天`;
}

function inScope(p: Pursuit): boolean {
  return p.recurrence?.freq !== 'interval';
}

function taskItem(p: Pursuit, done: boolean, now: number): DashboardTaskItem {
  const d = delays(p);
  return {
    pursuit: p,
    done,
    delayCount: d.count,
    delayDuration: d.duration,
    originalDue: p.originalDue ?? null,
    overdueMs: !done && p.dueAt !== null && p.dueAt < now ? now - p.dueAt : 0,
  };
}

function rankMeta(p: Pursuit, now: number) {
  const d = delays(p);
  const overdueMs = p.dueAt !== null && p.dueAt < now ? now - p.dueAt : 0;
  return {
    d,
    overdueMs,
    staleMs: Math.max(0, now - p.lastActivityAt),
    dragging: d.count > 0 || overdueMs > 0,
  };
}

function compareUrgency(a: Pursuit, b: Pursuit, now: number, horizon: number): number {
  const ma = rankMeta(a, now);
  const mb = rankMeta(b, now);
  const ta = ma.dragging ? 0 : a.dueAt !== null && a.dueAt < horizon ? 1 : 2;
  const tb = mb.dragging ? 0 : b.dueAt !== null && b.dueAt < horizon ? 1 : 2;
  return ta - tb
    || mb.d.count - ma.d.count
    || mb.d.duration - ma.d.duration
    || mb.overdueMs - ma.overdueMs
    || (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity)
    || mb.staleMs - ma.staleMs
    || a.text.localeCompare(b.text, 'zh-CN');
}

export function buildDashboard(items: Pursuit[], now: number, range?: DashboardRange): DashboardData {
  const fallback = dashboardRange('week', now);
  const rangeStart = startOfDay(range?.start ?? fallback.start);
  let rangeEnd = startOfDay(range?.end ?? fallback.end);
  if (rangeEnd <= rangeStart) rangeEnd = addLocalDays(rangeStart, 1);
  const rangeHasNow = now >= rangeStart && now < rangeEnd;
  const scoped = items.filter(inScope);

  const deliveredItems = scoped
    .filter((p) => completedBy(p, now) && p.completedAt >= rangeStart && p.completedAt < rangeEnd)
    .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0) || a.text.localeCompare(b.text, 'zh-CN'));
  const deliveredIds = new Set(deliveredItems.map((p) => p.id));

  const active = scoped.filter((p) => p.status === 'active');
  const draggingItems = active
    .filter((p) => {
      if (!rankMeta(p, now).dragging) return false;
      if (rangeHasNow) return true;
      return p.dueAt !== null && p.dueAt >= rangeStart && p.dueAt < rangeEnd;
    })
    .sort((a, b) => compareUrgency(a, b, now, rangeEnd));
  const draggingIds = new Set(draggingItems.map((p) => p.id));

  const activeInRange = active.filter((p) => p.dueAt !== null && p.dueAt >= rangeStart && p.dueAt < rangeEnd);
  const inProgressItems = activeInRange.filter((p) => !draggingIds.has(p.id));

  const promisedIds = new Set<string>([
    ...deliveredIds,
    ...draggingIds,
    ...inProgressItems.map((p) => p.id),
  ]);
  const promised = promisedIds.size;

  const pushedMs = [...deliveredItems, ...draggingItems]
    .reduce((sum, p) => sum + delays(p).duration, 0);
  const known = deliveredItems.filter((p) => !p.recurrence && p.originalDue != null);
  const timely = known.filter((p) => p.completedAt! <= p.originalDue!).length;
  const onTimeRate = known.length ? Math.round((timely * 100) / known.length) : null;
  const rescued = deliveredItems.filter((p) => delays(p).count > 0).length;

  const days: DashboardDay[] = [];
  for (let dayStart = rangeStart; dayStart < rangeEnd;) {
    const dayEnd = addLocalDays(dayStart, 1);
    const dayItems = scoped
      .filter((p) => p.dueAt !== null && p.dueAt >= dayStart && p.dueAt < dayEnd
        && (p.status === 'active'
          || (completedBy(p, now) && p.completedAt >= rangeStart && p.completedAt < rangeEnd)))
      .map((p) => taskItem(p, p.status !== 'active', now))
      .sort((a, b) => Number(a.done) - Number(b.done)
        || (a.pursuit.dueAt ?? 0) - (b.pursuit.dueAt ?? 0)
        || a.pursuit.text.localeCompare(b.pursuit.text, 'zh-CN'));
    days.push({
      start: dayStart,
      end: dayEnd,
      index: (new Date(dayStart).getDay() + 6) % 7,
      today: now >= dayStart && now < dayEnd,
      items: dayItems,
    });
    dayStart = dayEnd;
  }

  const todayEnd = addLocalDays(startOfDay(now), 1);
  const horizon = addLocalDays(startOfDay(now), 3);
  const focusItems = active
    .filter((p) => p.dueAt !== null)
    .filter((p) => {
      if (!rangeHasNow) return p.dueAt! >= rangeStart && p.dueAt! < rangeEnd;
      const m = rankMeta(p, now);
      return m.dragging || p.dueAt! < horizon || m.staleMs >= STALE_MS;
    })
    .sort((a, b) => compareUrgency(a, b, now, rangeHasNow ? horizon : rangeEnd))
    .slice(0, 3)
    .map((p): DashboardFocusItem => {
      const base = taskItem(p, false, now);
      const { staleMs } = rankMeta(p, now);
      const dueSoon = p.dueAt !== null && p.dueAt < horizon;
      const dueToday = p.dueAt !== null && p.dueAt >= now && p.dueAt < todayEnd;
      const reason: FocusReason = base.delayCount > 0 ? 'delay'
        : base.overdueMs > 0 ? 'overdue'
          : dueToday ? 'today'
            : dueSoon ? 'soon'
              : staleMs >= STALE_MS ? 'stalled' : 'planned';
      return {
        ...base,
        reason,
        staleMs,
        nextStep: p.steps.find((s) => s.state !== 'done') ?? null,
        doneSteps: p.steps.filter((s) => s.state === 'done').length,
        totalSteps: p.steps.length,
      };
    });

  const keyItems = active
    .filter((p) => p.strength === 'strong'
      && (rangeHasNow || (p.dueAt !== null && p.dueAt >= rangeStart && p.dueAt < rangeEnd)))
    .sort((a, b) => compareUrgency(a, b, now, horizon))
    .map((p) => taskItem(p, false, now));

  const reasonMap = new Map<string, number>();
  for (const p of scoped) {
    for (const c of p.dueChanges ?? []) {
      if (c.at < rangeStart || c.at >= rangeEnd) continue;
      if (c.from === null || c.to === null || c.to <= c.from) continue;
      const label = c.reason?.trim();
      if (!label) continue;
      reasonMap.set(label, (reasonMap.get(label) ?? 0) + 1);
    }
  }
  const reasons = [...reasonMap.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'zh-CN'));

  return {
    now,
    rangeStart,
    rangeEnd,
    days,
    summary: {
      promised,
      delivered: deliveredItems.length,
      inProgress: inProgressItems.length,
      dragging: draggingItems.length,
      pushedMs,
      onTimeRate,
      timely,
      late: known.length - timely,
      rescued,
      knownDue: known.length,
    },
    focusItems,
    deliveredItems,
    draggingItems,
    keyItems,
    reasons,
    recurringDelivered: deliveredItems.filter((p) => !!p.recurrence).length,
    unknownDueDelivered: deliveredItems.filter((p) => !p.recurrence && p.originalDue == null).length,
  };
}
