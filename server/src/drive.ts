import {
  actionsFor, defaultDueMs, levelForStrength, startAtOf,
  type FollowupRequest, type FocusResult, type Importance, type Pursuit, type PursuitStatus,
  type ReminderStrength, type StartLead,
} from '../../shared/types.js';
import { now, toDt, tx } from './db.js';
import { hub } from './hub.js';
import { log } from './log.js';
import {
  focusReason, inQuietHours, nextOccurrence, overdueDurationText,
  strongRenudgeSlot, suggestNextStep, WEAK_DIGEST_INTERVAL_MS, weakSingleSlot,
} from './policy.js';
import { ackPendingForPursuit, createNudge } from './repo/nudges.js';
import { insertFollowup } from './repo/followups.js';
import {
  getPursuit, listActiveUserIds, listPursuits, setDueAt, setImportance, setStatus,
} from './repo/pursuits.js';
import { claimWeeklyPlan, getSettings } from './repo/settings.js';
import { insertSteps, replaceSteps } from './repo/steps.js';

const DAY = 24 * 60 * 60 * 1000;

export const engineStats = { active: 0, stalled: 0 };
const lastWeakDigestBucket = new Map<string, number>();
const lastWeeklyPlan = new Map<string, number>();

function byDue(a: Pursuit, b: Pursuit): number {
  if (a.dueAt === null) return b.dueAt === null ? 0 : 1;
  if (b.dueAt === null) return -1;
  return a.dueAt - b.dueAt
    || a.importanceSort - b.importanceSort
    || a.createdAt - b.createdAt;
}

function channelFor(strength: ReminderStrength): 'notification' | 'takeover' {
  return strength === 'strong' ? 'takeover' : 'notification';
}

/** 拆小/延期后的新节点：用户给的时间优先，否则按强弱默认值，已有更近的截止时间保留 */
function nextDue(p: Pursuit, strength: ReminderStrength, nowMs: number, requested: number): number {
  if (Number.isFinite(requested)) return requested;
  const fallback = defaultDueMs(strength, nowMs);
  return p.dueAt !== null && p.dueAt > nowMs ? Math.min(p.dueAt, fallback) : fallback;
}

function followupDue(p: Pursuit, strength: ReminderStrength, nowMs: number, requested: number): number {
  if (p.recurrence && !Number.isFinite(requested)) {
    return nextOccurrence(Math.max(p.dueAt ?? nowMs, nowMs), p.recurrence) ?? nextDue(p, strength, nowMs, requested);
  }
  return nextDue(p, strength, nowMs, requested);
}

export async function buildFocus(userId: string): Promise<FocusResult> {
  const serverTs = now();
  const items = (await listPursuits(userId, { status: 'active' }))
    .sort(byDue)
    .slice(0, 5)
    .map((p) => ({
      pursuit: p,
      reason: focusReason(p),
      suggestedNextStep: suggestNextStep(p),
    }));
  return { serverTs, items };
}

export async function pushFocus(userId: string): Promise<FocusResult> {
  const focus = await buildFocus(userId);
  hub.broadcastToUser(userId, { t: 'pursuit.focused', items: focus.items });
  return focus;
}

async function driveUser(userId: string, nowMs: number): Promise<{ active: number; stalled: number }> {
  const settings = await getSettings(userId);
  const pursuits = (await listPursuits(userId, { status: 'active' })).sort(byDue);
  let stalled = 0;
  const quiet = inQuietHours(settings, nowMs);
  const digestCandidates: Pursuit[] = [];

  for (const p of pursuits) {
    if (p.dueAt !== null && p.dueAt < nowMs) stalled++;

    if (p.context?.timeWindow) {
      const d = new Date(nowMs);
      const min = d.getHours() * 60 + d.getMinutes();
      const { startMin, endMin } = p.context.timeWindow;
      const hit = startMin <= endMin
        ? min >= startMin && min < endMin
        : min >= startMin || min < endMin;
      if (!hit) continue;
    }
    if (p.context?.device && !hub.isOnline(p.context.device)) continue;

    if (p.dueAt === null || p.dueAt > nowMs) continue;

    const strength = p.strength;
    const level = levelForStrength(strength);
    const overdueMs = nowMs - p.dueAt;

    if (overdueMs >= settings.archiveAfterDays * DAY) {
      await tx(async (q) => {
        await insertFollowup(q, p.id, userId, level, 'archive', `截止已过 ${settings.archiveAfterDays} 天，自动归档`);
        await ackPendingForPursuit(q, p.id, 'archive');
      });
      await setStatus(p.id, userId, 'archived');
      continue;
    }

    // 静音时段不投递也不推进周期，静音结束后按当前逾期状态补发
    if (quiet) continue;

    const deviceId = p.deviceIds.find((id) => hub.isOnline(id)) ?? null;
    if (strength === 'strong') {
      const slot = strongRenudgeSlot(overdueMs);
      const fireKey = slot === 0 ? `strong-due-${p.dueAt}` : `strong-due-${p.dueAt}-r${slot}`;
      const reason = slot === 0
        ? '到点了，先处理这条'
        : `已逾期 ${overdueDurationText(overdueMs)}，仍待处理`;
      await createNudge(userId, p.id, deviceId, level, channelFor(strength), reason, fireKey);
    } else {
      const slot = weakSingleSlot(overdueMs);
      const fireKey = slot === 0 ? `weak-due-${p.dueAt}` : `weak-due-${p.dueAt}-r${slot}`;
      const reason = slot === 0
        ? '到点了，看一下'
        : `已逾期 ${overdueDurationText(overdueMs)}，别忘了处理`;
      await createNudge(userId, p.id, deviceId, level, channelFor(strength), reason, fireKey);
      if (overdueMs >= WEAK_DIGEST_INTERVAL_MS) digestCandidates.push(p);
    }

    if (p.recurrence) {
      const next = nextOccurrence(Math.max(p.dueAt, nowMs), p.recurrence);
      if (next !== null) await setDueAt(p.id, userId, next);
    }
  }

  if (!quiet && digestCandidates.length > 0 && hub.hasOnline(userId)) {
    const bucket = Math.floor(nowMs / WEAK_DIGEST_INTERVAL_MS);
    if (lastWeakDigestBucket.get(userId) !== bucket) {
      lastWeakDigestBucket.set(userId, bucket);
      const oldest = digestCandidates[0];
      hub.broadcastToUser(userId, {
        t: 'pursuit.overdue_digest',
        count: digestCandidates.length,
        oldestDueAt: oldest.dueAt ?? nowMs,
        sample: oldest.text,
        serverTs: nowMs,
      });
    }
  }

  if (!quiet && hub.hasOnline(userId)) {
    const d = new Date(nowMs);
    const monday = new Date(d);
    monday.setHours(0, 0, 0, 0);
    monday.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    const weekKey = monday.getTime();
    if (nowMs >= weekKey + settings.focusAtMin * 60_000 && lastWeeklyPlan.get(userId) !== weekKey) {
      const all = await listPursuits(userId);
      const end = nowMs + 7 * DAY;
      const open = all.filter((p) => p.status !== 'done' && p.status !== 'archived');
      const next7d = open.filter((p) => p.dueAt !== null && p.dueAt >= nowMs && p.dueAt <= end).length;
      const undated = open.filter((p) => p.dueAt === null).length;
      if ((next7d > 0 || undated > 0) && await claimWeeklyPlan(userId, weekKey)) {
        lastWeeklyPlan.set(userId, weekKey);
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
        hub.broadcastToUser(userId, {
          t: 'pursuit.weekly_plan',
          next7d,
          undated,
          projects: [...projects.values()].sort((a, b) => (a.nextDueAt ?? Infinity) - (b.nextDueAt ?? Infinity)),
          serverTs: nowMs,
        });
      }
    }
  }

  return { active: pursuits.length, stalled };
}

export async function driveTick(): Promise<void> {
  const nowMs = now();
  const userIds = await listActiveUserIds();
  const counts = await Promise.all(userIds.map(async (userId) => {
    try {
      return await driveUser(userId, nowMs);
    } catch (err) {
      log.error('driveTick user failed', err);
      return { active: 0, stalled: 0 };
    }
  }));
  engineStats.active = counts.reduce((n, c) => n + c.active, 0);
  engineStats.stalled = counts.reduce((n, c) => n + c.stalled, 0);
}

export async function followUp(
  pursuitId: string, userId: string, req: FollowupRequest,
): Promise<Pursuit> {
  const nowMs = now();
  const p = await getPursuit(pursuitId, userId);
  if (!p) throw new Error('NOT_FOUND');
  if (!actionsFor(p.status).includes(req.action)) throw new Error('ACTION_NOT_ALLOWED');
  const strength = p.strength;
  const level = levelForStrength(strength);

  const requested = typeof req.to === 'number' ? req.to : req.to ? Date.parse(req.to) : Number.NaN;
  let dueAt = toDt(p.dueAt);
  let status: PursuitStatus = p.status;
  let completedAt = toDt(p.completedAt);
  let extraSteps: string[] = [];

  switch (req.action) {
    case 'done':
      status = 'done';
      completedAt = new Date(nowMs);
      break;
    case 'reopen':
      status = 'active';
      completedAt = null;
      break;
    case 'archive':
      status = 'archived';
      break;
    case 'later':
      dueAt = new Date(followupDue(p, strength, nowMs, requested));
      break;
    case 'smaller':
      extraSteps = req.steps ?? [];
      dueAt = new Date(followupDue(p, strength, nowMs, requested));
      break;
  }

  const nextLead: StartLead =
    (req.action === 'later' || req.action === 'smaller') &&
    p.startLead !== 'now' && startAtOf(p) <= nowMs ? 'now' : p.startLead;

  await tx(async (q) => {
    const cur = await q.one<{ version: number }>(
      'SELECT version FROM pursuits WHERE id = $1 AND user_id = $2', [pursuitId, userId],
    );
    if (!cur) throw new Error('NOT_FOUND');
    if (cur.version !== req.version) throw new Error('VERSION_CONFLICT');

    await insertFollowup(q, pursuitId, userId, level, req.action, req.note ?? null);
    await ackPendingForPursuit(q, pursuitId, req.action);
    const n = await q.run(
      `UPDATE pursuits
          SET status = $2, due_at = $3, completed_at = $4, start_lead = $5,
              last_activity_at = now(), updated_at = now(), version = version + 1
        WHERE id = $1 AND user_id = $6 AND version = $7`,
      [pursuitId, status, dueAt, completedAt, nextLead, userId, req.version],
    );
    if (n === 0) throw new Error('VERSION_CONFLICT');
    // UI 拆小编辑器提交全量步骤（带增删改），MCP/Agent 仍按追加语义处理
    if (req.stepEdits) await replaceSteps(q, pursuitId, userId, req.stepEdits);
    else if (extraSteps.length > 0) await insertSteps(q, pursuitId, userId, extraSteps);
  });

  return (await getPursuit(pursuitId, userId))!;
}

export async function decompose(
  pursuitId: string, userId: string, texts: string[],
): Promise<Pursuit> {
  const p = await getPursuit(pursuitId, userId);
  if (!p) throw new Error('NOT_FOUND');
  const nowMs = now();
  const dueAt = new Date(defaultDueMs(p.strength, nowMs));
  const nextLead: StartLead =
    p.startLead !== 'now' && startAtOf(p) <= nowMs ? 'now' : p.startLead;
  await tx(async (q) => {
    const cur = await q.one<{ id: string }>(
      'SELECT id FROM pursuits WHERE id = $1 AND user_id = $2', [pursuitId, userId],
    );
    if (!cur) throw new Error('NOT_FOUND');
    await insertSteps(q, pursuitId, userId, texts);
    await q.run(
      `UPDATE pursuits SET due_at = $3, start_lead = $4, last_activity_at = now(), updated_at = now(), version = version + 1
        WHERE id = $1 AND user_id = $2`,
      [pursuitId, userId, dueAt, nextLead],
    );
  });
  return (await getPursuit(pursuitId, userId))!;
}

export async function reprioritize(
  pursuitId: string, userId: string, importance: Importance,
): Promise<Pursuit> {
  const p = await setImportance(pursuitId, userId, importance);
  if (!p) throw new Error('NOT_FOUND');
  return p;
}
