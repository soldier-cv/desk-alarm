import type { MyStats, NudgeLevel, Overview, PursuitStatus } from '../../../shared/types.js';
import { one, rows } from '../db.js';
import { buildFocus } from '../drive.js';
import { schedulerStats } from '../scheduler.js';

const STATUSES: PursuitStatus[] = ['inbox', 'active', 'paused', 'done', 'archived'];
const LEVELS: NudgeLevel[] = [2, 4];

export async function getOverview(): Promise<Overview> {
  const statusRows = await rows<{ status: string; n: number }>(
    'SELECT status, count(*)::int AS n FROM pursuits GROUP BY status',
  );
  const pursuits: Record<PursuitStatus, number> = { inbox: 0, active: 0, paused: 0, done: 0, archived: 0 };
  for (const r of statusRows) if (STATUSES.includes(r.status as PursuitStatus)) {
    pursuits[r.status as PursuitStatus] = r.n;
  }

  const levelRows = await rows<{ level: number; n: number }>(
    `SELECT level, count(*)::int AS n FROM nudges
      WHERE at >= date_trunc('day', now()) GROUP BY level`,
  );
  const nudgesToday: Record<NudgeLevel, number> = { 2: 0, 4: 0 };
  for (const r of levelRows) if (LEVELS.includes(r.level as NudgeLevel)) {
    nudgesToday[r.level as NudgeLevel] = r.n;
  }

  const deviceRow = await one<{ total: number; online: number }>(
    'SELECT count(*)::int AS total, count(*) FILTER (WHERE online)::int AS online FROM devices',
  );
  const byPlatform: Record<string, number> = {};
  for (const r of await rows<{ platform: string; n: number }>(
    'SELECT platform, count(*)::int AS n FROM devices GROUP BY platform',
  )) byPlatform[r.platform] = r.n;

  const userRow = await one<{ total: number }>('SELECT count(*)::int AS total FROM users');
  // A 模块的新 schedulerStats 才带 active/stalled；兼容过渡期缺口
  const sched = schedulerStats() as ReturnType<typeof schedulerStats> & {
    active?: number; stalled?: number;
  };

  return {
    serverTs: Date.now(),
    uptimeMs: Math.round(process.uptime() * 1000),
    db: { ok: true },
    engine: {
      tickMs: sched.tickMs,
      ticks: sched.ticks,
      lastTickAt: sched.lastTickAt,
      active: sched.active ?? 0,
      stalled: sched.stalled ?? 0,
    },
    pursuits,
    nudgesToday,
    devices: {
      total: deviceRow?.total ?? 0,
      online: deviceRow?.online ?? 0,
      byPlatform,
    },
    users: { total: userRow?.total ?? 0 },
  };
}

// 只在这次统计中使用客户端日历，缺省或数据库不认识的时区沿用 UTC。
export async function getMyStats(userId: string, timeZone?: string): Promise<MyStats> {
  const daily = await rows<{ day: string; weekday: number; focus: number; done: number; pending: number; total: number }>(
    `WITH zone AS MATERIALIZED (
       SELECT COALESCE((SELECT name FROM pg_timezone_names WHERE name = $2 LIMIT 1), 'UTC') AS tz
     ), calendar AS (
       SELECT (now() AT TIME ZONE tz)::date - n AS day FROM zone, generate_series(0, 59) n
     ), completed AS (
       SELECT (p.completed_at AT TIME ZONE tz)::date AS day, count(*)::int AS done
         FROM pursuits p, zone
        WHERE p.user_id = $1 AND p.status IN ('done', 'archived') AND p.completed_at <= now()
          AND COALESCE(p.recurrence->>'freq', '') <> 'interval'
        GROUP BY 1
     ), activity AS (
       SELECT (n.at AT TIME ZONE tz)::date AS day, count(*)::int AS focus,
              count(*) FILTER (WHERE n.state = 'pending')::int AS pending
         FROM nudges n, zone
        WHERE n.user_id = $1 AND n.at >= now() - interval '61 days'
        GROUP BY 1
     )
     SELECT c.day::text AS day, extract(isodow FROM c.day)::int AS weekday,
            COALESCE(a.focus, 0) AS focus, COALESCE(d.done, 0) AS done, COALESCE(a.pending, 0) AS pending,
            (SELECT COALESCE(sum(done), 0)::int FROM completed) AS total
       FROM calendar c LEFT JOIN completed d USING (day) LEFT JOIN activity a USING (day)
      ORDER BY c.day`,
    [userId, timeZone ?? null],
  );

  const days = daily.slice(-7).map((r) => ({ day: r.day, focus: r.focus, done: r.done, pending: r.pending }));
  const today = daily[daily.length - 1];
  const focusCount = (await buildFocus(userId)).items.length;

  // 今天还没结束时不算断：从前一天起算连续天数
  let streakDays = 0;
  const start = today.done === 0 ? daily.length - 2 : daily.length - 1;
  for (let i = start; i >= 0; i--) {
    if (daily[i].done > 0) streakDays++;
    else break;
  }

  return {
    serverTs: Date.now(),
    completedThisWeek: daily.slice(-today.weekday).reduce((n, day) => n + day.done, 0),
    completedTotal: today.total,
    streakDays,
    today: { focus: focusCount, done: today.done, pendingFollowup: today.pending },
    days,
  };
}
