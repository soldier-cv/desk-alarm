import type { Pursuit } from '../../../shared/types';
import { mondayOf } from '../../../shared/policy';

export function delays(p: Pursuit) {
  let count = 0, duration = 0, last = 0;
  for (const c of (p.dueChanges ?? []).slice(p.cycleStart ?? 0)) {
    if (c.from === null || c.to === null || c.to <= c.from) continue;
    count++;
    duration += c.to - c.from;
    last = c.at;
  }
  return { count, duration, stalled: count > 0 && (p.progressedAt ?? 0) <= last };
}

// 归档只整理列表，不能把直接归档当作完成，也不能抹掉原来的完成时间。
export function completedBy(p: Pursuit, now: number): p is Pursuit & { completedAt: number } {
  return (p.status === 'done' || p.status === 'archived') && p.completedAt != null && p.completedAt <= now;
}

export function weekly(items: Pursuit[], now: number) {
  const start = mondayOf(now);
  const done = items.filter(p => completedBy(p, now) && p.completedAt >= start);
  // 重复项没有逐期完成记录；结束整个系列不能拿下一期的截止时间来算。
  const single = done.filter(p => !p.recurrence);
  const known = single.filter(p => p.originalDue != null);
  const timely = known.filter(p => p.completedAt! <= p.originalDue!).length;
  const repeated = items.filter(p => p.status === 'active' && delays(p).count >= 2)
    .sort((a,b) => Number(delays(b).stalled) - Number(delays(a).stalled) || delays(b).count - delays(a).count);
  return {
    repeated, timely, late: known.length - timely,
    unknown: single.length - known.length, recurring: done.length - single.length,
    postponed: done.filter(p => delays(p).count > 0).length,
    rate: known.length ? Math.round(timely * 100 / known.length) + '%' : '—',
  };
}
