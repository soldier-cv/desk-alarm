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

export function weekly(items: Pursuit[], now: number) {
  const start = mondayOf(now);
  const done = items.filter(p => p.status === 'done' && p.completedAt != null && p.completedAt >= start && p.completedAt <= now);
  const known = done.filter(p => p.originalDue != null);
  const timely = known.filter(p => p.completedAt! <= p.originalDue!).length;
  const repeated = items.filter(p => p.status === 'active' && delays(p).count >= 2)
    .sort((a,b) => Number(delays(b).stalled) - Number(delays(a).stalled) || delays(b).count - delays(a).count);
  return { repeated, timely, late: known.length - timely, unknown: done.length - known.length,
    postponed: done.filter(p => delays(p).count > 0).length,
    rate: known.length ? Math.round(timely * 100 / known.length) + '%' : '—' };
}
