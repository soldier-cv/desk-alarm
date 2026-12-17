import { isCheckinRule, levelForStrength, type OverduePursuit, type ServerMessage, type Settings } from '../../../shared/types';
import {
  channelFor,
  checkinCountToday,
  expired,
  inQuietHours,
  mondayOf,
  nextScheduledDue,
  nudgeFor,
  rolloverIntervalDueIfExpired,
  weeklyPlan,
  WEAK_DIGEST_INTERVAL_MS as bucketMs,
} from '../../../shared/policy';
import { expand, followUp, type Row, type State } from './model';

const minute = 60000;
function allowed(p: Row, at: number) {
  const window = p.context?.timeWindow;
  if (!window) return true;
  const d = new Date(at),
    m = d.getHours() * 60 + d.getMinutes();
  const { startMin: a, endMin: b } = window;
  return a <= b ? m >= a && m < b : m >= a || m < b;
}
function key(p: Row, due: number, at: number) {
  return `${p.id}:${nudgeFor(p.strength, due, at).fireKey}`;
}
export function tick(s: State, now: number, resume = false) {
  const settings = s.meta.settings;
  const quiet = inQuietHours(settings, now);
  const messages: ServerMessage[] = [];
  const overdue: OverduePursuit[] = [];
  const digest: { text: string; dueAt: number }[] = [];
  const seen = new Set(s.nudges.map((x) => x.id));
  let changed = false;
  for (const p of s.pursuits) {
    const checkin = isCheckinRule(p.recurrence);
    const due = p.dueAt;
    if (p.status !== 'active' || due === null || due > now) continue;
    if (checkin) {
      const rolled = rolloverIntervalDueIfExpired(
        p.recurrence!, due, now, checkinCountToday(p, now), settings.calendar,
      );
      if (rolled !== undefined) {
        for (const n of s.nudges) if (n.pursuitId === p.id) n.pending = false;
        p.dueAt = rolled;
        p.updatedAt = p.lastActivityAt = now;
        p.version++;
        changed = true;
        messages.push({ t: 'pursuit.updated', pursuit: expand(s, p, now) });
        continue;
      }
    }
    if (!allowed(p, now)) continue;
    if (!checkin && expired(due, now, settings)) {
      followUp(
        s,
        p,
        { action: 'archive', version: p.version, note: `截止已过 ${settings.archiveAfterDays} 天，自动归档` },
        now,
      );
      messages.push({ t: 'pursuit.followed', pursuit: expand(s, p, now), action: 'archive' });
      changed = true;
      continue;
    }
    if (quiet) continue;
    const id = key(p, due, now);
    const aggregate = !checkin && p.strength === 'weak' && now - due >= bucketMs;
    if (aggregate) digest.push({ text: p.text, dueAt: due });
    if (seen.has(id) && !resume) continue;
    const level = levelForStrength(p.strength),
      { reason } = nudgeFor(p.strength, due, now);
    const pursuit = expand(s, p, now);
    if (resume) overdue.push({ ...pursuit, level, reason });
    else if (!aggregate)
      messages.push({
        t: 'pursuit.nudge',
        pursuit,
        level,
        reason,
        channel: channelFor(p.strength),
        serverTs: now,
      });
    if (!seen.has(id)) {
      s.nudges.push({ id, pursuitId: p.id, at: now, pending: true });
      changed = true;
      if (p.recurrence && !checkin) {
        p.dueAt = nextScheduledDue(due, p.recurrence, now, settings.calendar);
        p.originalDue = p.dueAt;
        p.cycleStart = p.dueChanges?.length ?? 0;
        delete p.progressedAt;
        p.updatedAt = p.lastActivityAt = now;
      }
    }
  }
  if (resume)
    messages.push({
      t: 'welcome',
      serverTs: now,
      deviceId: 'local',
      devices: [],
      settings,
      missed: [],
      overdue: overdue.sort((a, b) => a.dueAt! - b.dueAt!),
    });
  const bucket = Math.floor(now / bucketMs);
  if (digest.length && s.meta.digest !== bucket) {
    s.meta.digest = bucket;
    changed = true;
    const first = digest.sort((a, b) => a.dueAt - b.dueAt)[0];
    if (!resume)
      messages.push({
        t: 'pursuit.overdue_digest',
        count: digest.length,
        sample: first.text,
        oldestDueAt: first.dueAt,
        serverTs: now,
      });
  }
  const week = mondayOf(now);
  if (!quiet && s.meta.week !== week && now >= week + settings.focusAtMin * minute) {
    const plan = weeklyPlan(s.pursuits, now);
    if (plan) {
      s.meta.week = week;
      changed = true;
      messages.push(plan);
    }
  }
  return { changed, messages };
}

function nextStrong(due: number, at: number) {
  const { slot } = nudgeFor('strong', due, at);
  const offset = slot === 0 ? 15 : slot === 1 ? 60 : 60 + 120 * (slot - 1);
  return due + offset * minute;
}

// 静音和周计划以分钟为粒度，截止与复催保留原秒数。空闲时无需复制历史记录。
export function nextCheck(s: State, now: number) {
  let next = (Math.floor(now / minute) + 1) * minute;
  for (const p of s.pursuits) {
    if (p.status !== 'active' || p.dueAt === null) continue;
    const due = p.dueAt;
    if (due > now) next = Math.min(next, due);
    else if (p.strength === 'strong') next = Math.min(next, nextStrong(due, now));
    else if (now < due + 30 * minute) next = Math.min(next, due + 30 * minute);
    else if (now < due + bucketMs) next = Math.min(next, due + bucketMs);
  }
  return next;
}

function nextAllowed(p: Row, at: number, settings: Settings) {
  for (let i = 0; i < 4; i++) {
    const quiet = inQuietHours(settings, at);
    if (!quiet && allowed(p, at)) return at;
    const m = quiet ? settings.quietEndMin : p.context!.timeWindow!.startMin;
    const d = new Date(at);
    d.setHours(0, m, 0, 0);
    if (d.getTime() <= at) d.setDate(d.getDate() + 1);
    at = d.getTime();
  }
  return Infinity;
}
// 锁屏后 WebView 可能冻结，交给原生层的时刻必须已经排除静音和同档复催。
export function alarmPlan(s: State, now: number) {
  const seen = new Set(s.nudges.map((x) => x.id)),
    settings = s.meta.settings;
  const groups = [];
  const digests = new Map<number, number>();
  function addDigest(when: number) {
    const bucket = Math.floor(when / bucketMs);
    if (bucket !== s.meta.digest) digests.set(bucket, Math.min(digests.get(bucket) ?? Infinity, when));
  }
  for (const p of s.pursuits) {
    if (p.status !== 'active' || p.dueAt === null) continue;
    const checkin = isCheckinRule(p.recurrence);
    if (checkin && rolloverIntervalDueIfExpired(p.recurrence!, p.dueAt, now, checkinCountToday(p, now), settings.calendar) !== undefined) {
      continue;
    }
    let due = p.dueAt;
    const times: number[] = [];
    const limit = Math.max(due, now) + 366 * 86400000;
    for (let i = 0; i < 367 && due <= limit; i++) {
      const at = nextAllowed(p, Math.max(now, due), settings);
      if (!Number.isFinite(at) || (!checkin && expired(due, at, settings))) break;
      const strong = p.strength === 'strong';
      const id = key(p, due, at);
      if (!seen.has(id) && (strong || at - due < bucketMs)) times.push(at);
      if (checkin) break;
      if (p.recurrence) {
        if (!strong && at - due >= bucketMs) addDigest(at);
        due = nextScheduledDue(due, p.recurrence, at, settings.calendar) ?? Infinity;
        continue;
      }
      if (strong) {
        let t = at;
        // 单条非周期强提醒最多预排未来 14 天且不超过 64 个档位，避免 Android SharedPreferences 膨胀
        const strongLimit = Math.min(limit, Math.max(now, due) + 14 * 86400000);
        while (t < strongLimit && times.length < 64) {
          t = nextAllowed(p, nextStrong(due, t), settings);
          if (!Number.isFinite(t) || expired(due, t, settings) || t > strongLimit) break;
          if (!seen.has(key(p, due, t))) times.push(t);
        }
      } else {
        const second = nextAllowed(p, due + 30 * minute, settings);
        if (second > at && second - due < bucketMs && !seen.has(key(p, due, second))) times.push(second);
        for (let t = Math.max(at, due + bucketMs); t < limit; t = (Math.floor(t / bucketMs) + 1) * bucketMs) {
          const when = nextAllowed(p, t, settings);
          if (!Number.isFinite(when) || expired(due, when, settings)) break;
          addDigest(when);
          t = when;
        }
      }
      break;
    }
    if (times.length)
      groups.push({ id: `${p.id}:${p.dueAt}`, title: p.text, strong: p.strength === 'strong', times });
  }
  if (digests.size)
    groups.push({
      id: 'digest',
      title: '有逾期提醒待处理',
      strong: false,
      times: [...digests.values()].sort((a, b) => a - b),
    });
  return groups;
}
