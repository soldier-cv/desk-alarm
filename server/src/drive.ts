import {
  actionsFor, isCheckinPursuit, isCheckinRule, levelForStrength, startAtOf,
  type CheckinState, type FollowupRequest, type FocusResult, type Importance, type Pursuit,
  type PursuitStatus, type StartLead,
} from '../../shared/types.js';
import { now, toDt, tx } from './db.js';
import { hub } from './hub.js';
import { log } from './log.js';
import {
  byDue, channelFor, checkinCountToday, expired, focusReason, followupDue, inQuietHours,
  mondayOf, nextCheckinState, nextIntervalAfterCheckin, nextScheduledDue, nudgeFor,
  rolloverIntervalDueIfExpired, suggestNextStep, weeklyPlan, WEAK_DIGEST_INTERVAL_MS,
} from './policy.js';
import { ackPendingForPursuit, createNudge } from './repo/nudges.js';
import { insertFollowup } from './repo/followups.js';
import {
  advanceCycle, getPursuit, listActiveUserIds, listPursuits, planForChange,
  rolloverIntervalDue, setImportance, setStatus,
} from './repo/pursuits.js';
import { claimWeeklyPlan, getSettings } from './repo/settings.js';
import { completeAllSteps, insertSteps, replaceSteps } from './repo/steps.js';

export const engineStats = { active: 0, stalled: 0 };
const lastWeakDigestBucket = new Map<string, number>();
const lastWeeklyPlan = new Map<string, number>();

export async function buildFocus(userId: string): Promise<FocusResult> {
  const serverTs = now();
  const items = (await listPursuits(userId, { status: 'active' }))
    .filter((p) => !isCheckinPursuit(p))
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
    const checkin = isCheckinRule(p.recurrence);
    if (checkin && p.dueAt !== null && p.dueAt <= nowMs) {
      const rolled = rolloverIntervalDueIfExpired(
        p.recurrence!, p.dueAt, nowMs, checkinCountToday(p, nowMs), settings.calendar,
      );
      if (rolled !== undefined) {
        const done = await tx(async (q) => {
          const cur = await q.one(
            "SELECT 1 FROM pursuits WHERE id = $1 AND user_id = $2 AND version = $3 AND due_at = $4 AND status = 'active' FOR UPDATE",
            [p.id, userId, p.version, toDt(p.dueAt)],
          );
          if (!cur) return false;
          await ackPendingForPursuit(q, p.id, 'interval-rollover');
          await rolloverIntervalDue(q, p.id, userId, rolled, p.version);
          return true;
        });
        if (done) {
          const fresh = await getPursuit(p.id, userId);
          if (fresh) hub.broadcastToUser(userId, { t: 'pursuit.updated', pursuit: fresh });
        }
        continue;
      }
    }

    if (p.dueAt !== null && p.dueAt < nowMs && !checkin) stalled++;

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

    if (!checkin && expired(p.dueAt, nowMs, settings)) {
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
    const { fireKey, reason } = nudgeFor(strength, p.dueAt, nowMs);
    const due = p.dueAt;
    const aggregate = !checkin && strength === 'weak' && overdueMs >= WEAK_DIGEST_INTERVAL_MS;
    const valid = await tx(async (q) => {
      // 快照可能早于用户改期。锁住原截止，确保写入提醒和自动换期要么一起成功，要么一起放弃。
      const current = await q.one(
        "SELECT 1 FROM pursuits WHERE id = $1 AND user_id = $2 AND version = $3 AND due_at = $4 AND status = 'active' FOR UPDATE",
        [p.id, userId, p.version, toDt(due)],
      );
      if (!current) return false;
      if (p.recurrence && !checkin) {
        await ackPendingForPursuit(q, p.id, 'next-cycle');
        const next = nextScheduledDue(due, p.recurrence, nowMs, settings.calendar);
        if (next !== null) await advanceCycle(q, p.id, userId, next, p.version);
      }
      if (!aggregate || (p.recurrence && !checkin && !hub.hasOnline(userId))) {
        await createNudge(q, userId, p.id, deviceId, level, channelFor(strength), reason, fireKey);
      }
      return true;
    });
    if (valid && aggregate) digestCandidates.push(p);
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
    const weekKey = mondayOf(nowMs);
    if (nowMs >= weekKey + settings.focusAtMin * 60_000 && lastWeeklyPlan.get(userId) !== weekKey) {
      const all = await listPursuits(userId);
      const plan = weeklyPlan(all, nowMs);
      if (plan && await claimWeeklyPlan(userId, weekKey)) {
        lastWeeklyPlan.set(userId, weekKey);
        hub.broadcastToUser(userId, plan);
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
  if (!actionsFor(p.status, p.recurrence).includes(req.action)) throw new Error('ACTION_NOT_ALLOWED');
  const settings = await getSettings(userId);
  const strength = p.strength;
  const level = levelForStrength(strength);

  const requested = typeof req.to === 'number' ? req.to : req.to ? Date.parse(req.to) : Number.NaN;
  let dueAt = toDt(p.dueAt);
  let status: PursuitStatus = p.status;
  let completedAt = toDt(p.completedAt);
  let checkinState: CheckinState | null = null;
  let updateDueDirect = false;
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
      dueAt = new Date(followupDue(p, strength, nowMs, requested, settings.calendar));
      break;
    case 'checkin':
      checkinState = nextCheckinState(p.checkinState, nowMs);
      dueAt = toDt(nextIntervalAfterCheckin(p.recurrence!, nowMs, checkinState.count, settings.calendar));
      updateDueDirect = true;
      break;
    case 'smaller':
      extraSteps = req.steps ?? [];
      break;
  }

  const nextLead: StartLead =
    req.action === 'later' &&
    p.startLead !== 'now' && startAtOf(p) <= nowMs ? 'now' : p.startLead;

  await tx(async (q) => {
    const cur = await q.one<{ version: number }>(
      'SELECT version FROM pursuits WHERE id = $1 AND user_id = $2 FOR UPDATE', [pursuitId, userId],
    );
    if (!cur) throw new Error('NOT_FOUND');
    if (cur.version !== req.version) throw new Error('VERSION_CONFLICT');

    const plan = req.action === 'later' ? await planForChange(q, pursuitId, userId, dueAt, req.note ?? undefined) : null;
    await insertFollowup(q, pursuitId, userId, level, req.action, req.note ?? null);
    await ackPendingForPursuit(q, pursuitId, req.action);
    const n = await q.run(
      `UPDATE pursuits
          SET status = $2,
              due_at = CASE WHEN $8::jsonb IS NOT NULL OR $9::boolean THEN $3 ELSE due_at END,
              plan_history = COALESCE($8, plan_history),
              checkin_state = COALESCE($10::jsonb, checkin_state),
              completed_at = $4, start_lead = $5,
              progressed_at = CASE WHEN $2 = 'done' THEN now() ELSE progressed_at END,
              last_activity_at = now(), updated_at = now(), version = version + 1
        WHERE id = $1 AND user_id = $6 AND version = $7`,
      [pursuitId, status, dueAt, completedAt, nextLead, userId, req.version, plan?.history ?? null, updateDueDirect, checkinState],
    );
    if (n === 0) throw new Error('VERSION_CONFLICT');
    // UI 拆小编辑器提交全量步骤（带增删改），MCP/Agent 仍按追加语义处理
    if (req.stepEdits) await replaceSteps(q, pursuitId, userId, req.stepEdits);
    else if (extraSteps.length > 0) await insertSteps(q, pursuitId, userId, extraSteps);
    // 完成/归档时步骤一并收尾，否则会留下永远做不完的残步骤
    if (status === 'done' || status === 'archived') {
      await completeAllSteps(q, pursuitId, userId);
    }
  });

  return (await getPursuit(pursuitId, userId))!;
}

export async function decompose(
  pursuitId: string, userId: string, texts: string[],
): Promise<Pursuit> {
  const p = await getPursuit(pursuitId, userId);
  if (!p) throw new Error('NOT_FOUND');
  await tx(async (q) => {
    const cur = await q.one<{ id: string }>(
      'SELECT id FROM pursuits WHERE id = $1 AND user_id = $2', [pursuitId, userId],
    );
    if (!cur) throw new Error('NOT_FOUND');
    await insertSteps(q, pursuitId, userId, texts);
    await q.run(
      `UPDATE pursuits SET last_activity_at = now(), updated_at = now(), version = version + 1
        WHERE id = $1 AND user_id = $2`,
      [pursuitId, userId],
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
