import type { Followup, FollowupAction, NudgeLevel, Pursuit } from '../../shared/types';

export interface TimelineEntry {
  key: string;
  at: number;
  kind: 'followup' | 'due';
  action?: FollowupAction;
  level?: NudgeLevel;
  note: string | null;
  from?: number | null;
  to?: number | null;
}

const MATCH_WINDOW_MS = 10_000;

/** 把跟进动作和改期记录合成一条时间线；later 动作与同一时刻的 dueChanges 合成一条，不再重复展示。 */
export function buildTimeline(p: Pursuit, followups: Followup[]): TimelineEntry[] {
  const changes = (p.dueChanges ?? []).map((c, index) => ({ ...c, index, used: false }));
  const entries: TimelineEntry[] = [];

  for (const f of followups) {
    let match: (typeof changes)[number] | null = null;
    if (f.action === 'later') {
      const candidates = changes
        .filter((c) => !c.used && c.from !== null && c.to !== null && Math.abs(c.at - f.at) <= MATCH_WINDOW_MS)
        .sort((a, b) => {
          const sameA = Number((a.reason ?? null) === (f.note ?? null));
          const sameB = Number((b.reason ?? null) === (f.note ?? null));
          return sameB - sameA || Math.abs(a.at - f.at) - Math.abs(b.at - f.at);
        });
      match = candidates[0] ?? null;
    }
    if (match) match.used = true;
    entries.push({
      key: `f-${f.id}`,
      at: f.at,
      kind: 'followup',
      action: f.action,
      level: f.level,
      note: f.note ?? match?.reason ?? null,
      from: match?.from,
      to: match?.to,
    });
  }

  for (const c of changes) {
    if (c.used) continue;
    entries.push({
      key: `d-${c.index}`,
      at: c.at,
      kind: 'due',
      note: c.reason ?? null,
      from: c.from,
      to: c.to,
    });
  }

  return entries.sort((a, b) => b.at - a.at || (a.key < b.key ? -1 : 1));
}
