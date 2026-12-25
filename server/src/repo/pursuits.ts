import { changedPlan, type PlanHistory } from '../../../shared/deadline.js';
import {
  defaultDueMs, importanceForStrength, isCheckinRule, strengthOfImportance,
  type CheckinState, type Commitment, type CreatePursuitRequest, type EntryKind, type Importance,
  type Pursuit, type PursuitContext, type PursuitStatus, type RecurrenceRule, type StartLead,
  type Step, type UpdatePursuitRequest, type WorkCalendarConfig,
} from '../../../shared/types.js';
import { initialIntervalDue, realignDueForCalendar } from '../policy.js';
import { one, rows, toDt, toMs, tx, type Tx } from '../db.js';
import { ackPendingForPursuit } from './nudges.js';
import { insertAudit } from './audit.js';
import { getSettings } from './settings.js';
import { completeAllSteps, insertSteps, mapStep, type StepRow } from './steps.js';

interface PursuitRow {
  id: string;
  user_id: string;
  text: string;
  note: string | null;
  kind: string;
  url: string | null;
  path: string | null;
  project: string | null;
  importance: number;
  due_at: Date | null;
  plan_history: PlanHistory;
  progressed_at: Date | null;
  start_lead: string;
  recurrence: RecurrenceRule | null;
  checkin_state: CheckinState | null;
  context: PursuitContext | null;
  commitment: Commitment | null;
  status: string;
  importance_sort: number;
  source: string;
  version: number;
  last_activity_at: Date;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export function mapPursuit(row: any, steps: Step[], deviceIds: string[], nowMs: number): Pursuit {
  const r = row as PursuitRow;
  const lastActivityAt = toMs(r.last_activity_at) ?? nowMs;
  const progress = steps.length > 0
    ? steps.filter((s) => s.state === 'done').length / steps.length
    : 0;
  const p: Pursuit = {
    id: r.id,
    userId: r.user_id,
    text: r.text,
    note: r.note,
    kind: r.kind as EntryKind,
    url: r.url,
    path: r.path,
    project: r.project ?? null,
    strength: r.importance >= 3 ? 'strong' : 'weak',
    importance: r.importance as Importance,
    dueAt: toMs(r.due_at),
    ...r.plan_history,
    dueChanges: r.plan_history?.dueChanges ?? [],
    progressedAt: toMs(r.progressed_at) ?? undefined,
    startLead: (r.start_lead as StartLead) ?? 'due',
    recurrence: r.recurrence ?? null,
    checkinState: r.checkin_state ?? null,
    context: r.context ?? null,
    commitment: r.commitment ?? null,
    status: r.status as PursuitStatus,
    importanceSort: r.importance_sort,
    version: r.version,
    createdAt: toMs(r.created_at)!,
    updatedAt: toMs(r.updated_at)!,
    completedAt: toMs(r.completed_at),
    lastActivityAt,
    progress,
    stalenessMs: Math.max(0, nowMs - lastActivityAt),
    weight: 0,
    steps,
    deviceIds,
    source: r.source === 'mcp' ? 'mcp' : 'app',
  };
  return p;
}

async function hydrate(rs: PursuitRow[], userId: string, nowMs: number): Promise<Pursuit[]> {
  if (rs.length === 0) return [];
  const ids = rs.map((r) => r.id);
  const stepRows = await rows<StepRow>(
    `SELECT * FROM steps WHERE pursuit_id = ANY($1::text[]) AND user_id = $2
      ORDER BY pursuit_id ASC, position ASC, created_at ASC`,
    [ids, userId],
  );
  const deviceRows = await rows<{ pursuit_id: string; device_id: string }>(
    'SELECT pursuit_id, device_id FROM pursuit_devices WHERE pursuit_id = ANY($1::text[])',
    [ids],
  );
  const stepsBy = new Map<string, ReturnType<typeof mapStep>[]>();
  for (const s of stepRows) {
    if (!stepsBy.has(s.pursuit_id)) stepsBy.set(s.pursuit_id, []);
    stepsBy.get(s.pursuit_id)!.push(mapStep(s));
  }
  const devicesBy = new Map<string, string[]>();
  for (const d of deviceRows) {
    if (!devicesBy.has(d.pursuit_id)) devicesBy.set(d.pursuit_id, []);
    devicesBy.get(d.pursuit_id)!.push(d.device_id);
  }
  return rs.map((r) => mapPursuit(r, stepsBy.get(r.id) ?? [], devicesBy.get(r.id) ?? [], nowMs));
}

export async function listPursuits(
  userId: string, opts?: { status?: PursuitStatus },
): Promise<Pursuit[]> {
  const sql = opts?.status
    ? 'SELECT * FROM pursuits WHERE user_id = $1 AND status = $2 ORDER BY importance_sort ASC, created_at DESC'
    : 'SELECT * FROM pursuits WHERE user_id = $1 ORDER BY importance_sort ASC, created_at DESC';
  const rs = await rows<PursuitRow>(sql, opts?.status ? [userId, opts.status] : [userId]);
  return hydrate(rs, userId, Date.now());
}

export async function getPursuit(id: string, userId: string): Promise<Pursuit | null> {
  const r = await one<PursuitRow>(
    'SELECT * FROM pursuits WHERE id = $1 AND user_id = $2', [id, userId],
  );
  if (!r) return null;
  return (await hydrate([r], userId, Date.now()))[0] ?? null;
}

export async function getPursuitVersion(id: string, userId: string): Promise<number | null> {
  const r = await one<{ version: number }>(
    'SELECT version FROM pursuits WHERE id = $1 AND user_id = $2', [id, userId],
  );
  return r?.version ?? null;
}

async function replaceDevices(q: Tx, pursuitId: string, userId: string, deviceIds: string[]): Promise<void> {
  await q.run('DELETE FROM pursuit_devices WHERE pursuit_id = $1', [pursuitId]);
  for (const deviceId of deviceIds) {
    const owned = await q.one<{ id: string }>(
      'SELECT id FROM devices WHERE id = $1 AND user_id = $2', [deviceId, userId],
    );
    if (!owned) continue;
    await q.run(
      `INSERT INTO pursuit_devices (pursuit_id, device_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [pursuitId, deviceId],
    );
  }
}

export async function createPursuit(userId: string, req: CreatePursuitRequest): Promise<Pursuit> {
  const importance = req.strength ? importanceForStrength(req.strength) : req.importance ?? 1;
  let dueAt = toDt(req.dueAt);
  if (dueAt === null) {
    if (isCheckinRule(req.recurrence)) {
      const settings = await getSettings(userId);
      const next = initialIntervalDue(req.recurrence!, Date.now(), settings.calendar);
      dueAt = toDt(next);
    } else if (req.dueAt === undefined) {
      dueAt = new Date(defaultDueMs(strengthOfImportance(importance), Date.now()));
    }
  }
  const id = await tx(async (q) => {
    const r = await q.one<{ id: string }>(
      `INSERT INTO pursuits
         (user_id, text, note, kind, url, path, project, importance, due_at, start_lead,
          recurrence, context, commitment, status, source, plan_history)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING id`,
      [userId,
       req.text.trim(),
       req.note?.trim() || null,
       (req.kind ?? 'text') as EntryKind,
       req.url ?? null,
       req.path ?? null,
       req.project?.trim() || null,
       importance,
       dueAt,
       req.startLead ?? 'due',
       req.recurrence ?? null,
       req.context ?? null,
       req.commitment ?? null,
       (req.status ?? 'active') as PursuitStatus,
       'app', { originalDue: dueAt ? dueAt.getTime() : null }],
    );
    if (!r) throw new Error('INSERT_FAILED');
    if (req.steps?.length) await insertSteps(q, r.id, userId, req.steps);
    if (req.deviceIds?.length) await replaceDevices(q, r.id, userId, req.deviceIds);
    return r.id;
  });
  return (await getPursuit(id, userId))!;
}

/** 克隆：复制内容，不复制完成状态、截止、跟进历史和步骤完成状态 */
export async function clonePursuit(id: string, userId: string): Promise<Pursuit | null> {
  const src = await getPursuit(id, userId);
  if (!src) return null;
  const newId = await tx(async (q) => {
    const r = await q.one<{ id: string }>(
      `INSERT INTO pursuits
         (user_id, text, note, kind, url, path, project, importance, due_at, start_lead,
          recurrence, context, commitment, status, source, plan_history)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,'due',$9,$10,$11,'active',$12,'{"originalDue":null}')
       RETURNING id`,
      [userId, src.text, src.note, src.kind, src.url, src.path, src.project,
        src.importance, src.recurrence, src.context, src.commitment, src.source],
    );
    if (!r) throw new Error('INSERT_FAILED');
    if (src.steps.length) {
      await insertSteps(q, r.id, userId, src.steps.map((s) => s.text));
    }
    if (src.deviceIds.length) await replaceDevices(q, r.id, userId, src.deviceIds);
    return r.id;
  });
  return (await getPursuit(newId, userId))!;
}

export async function planForChange(q: Tx, id: string, userId: string, due: Date | null, reason?: string) {
  const row = await q.one<Pick<PursuitRow, 'due_at' | 'plan_history'>>(
    'SELECT due_at, plan_history FROM pursuits WHERE id = $1 AND user_id = $2 FOR UPDATE',
    [id, userId],
  );
  if (!row) return null;
  const from = toMs(row.due_at), to = toMs(due);
  return { history: changedPlan(row.plan_history, from, to, Date.now(), reason), moved: from !== to };
}

export async function updatePursuit(
  id: string, userId: string, req: UpdatePursuitRequest,
): Promise<Pursuit | null> {
  const changed = await tx(async (q) => {
    const before = await q.one<{ text: string; note: string | null; project: string | null; status: string }>(
      'SELECT text, note, project, status FROM pursuits WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [id, userId],
    );
    if (!before) return false;
    let moved = false;
    const audits: Array<{ field: 'text' | 'note' | 'project'; fromValue: string | null; toValue: string | null }> = [];
    const sets: string[] = [];
    const params: unknown[] = [id];
    const add = (col: string, value: unknown) => {
      params.push(value);
      sets.push(`${col} = $${params.length}`);
    };

    if (req.text !== undefined) {
      const next = req.text.trim();
      add('text', next);
      if (next !== before.text) audits.push({ field: 'text', fromValue: before.text, toValue: next });
    }
    if ('note' in req) {
      const next = req.note?.trim() || null;
      add('note', next);
      if (next !== before.note) audits.push({ field: 'note', fromValue: before.note, toValue: next });
    }
    if ('project' in req) {
      const next = req.project?.trim() || null;
      add('project', next);
      if (next !== before.project) audits.push({ field: 'project', fromValue: before.project, toValue: next });
    }
    if (req.strength !== undefined) add('importance', importanceForStrength(req.strength));
    else if (req.importance !== undefined) add('importance', req.importance);
    if ('dueAt' in req) {
      const due = toDt(req.dueAt);
      const plan = await planForChange(q, id, userId, due);
      if (!plan) return false;
      moved = plan.moved;
      add('plan_history', plan.history);
      add('due_at', due);
    }
    if ('startLead' in req) add('start_lead', req.startLead ?? 'due');
    if ('recurrence' in req) {
      add('recurrence', req.recurrence);
      if (isCheckinRule(req.recurrence) && !('dueAt' in req)) {
        const settings = await getSettings(userId);
        const next = initialIntervalDue(req.recurrence!, Date.now(), settings.calendar);
        const due = toDt(next);
        add('due_at', due);
        moved = true;
      }
    }
    if ('context' in req) add('context', req.context);
    if ('commitment' in req) add('commitment', req.commitment);
    const statusChanged = req.status !== undefined && req.status !== before.status;
    if (req.status !== undefined) {
      add('status', req.status);
      if (req.status === 'done') {
        add('completed_at', new Date());
        sets.push('progressed_at = now()');
      } else if (req.status !== 'archived') add('completed_at', null);
    }
    if (moved || statusChanged) sets.push('last_activity_at = now()');
    sets.push('version = version + 1', 'updated_at = now()');

    params.push(userId, req.version);
    const n = await q.run(
      `UPDATE pursuits SET ${sets.join(', ')}
        WHERE id = $1 AND user_id = $${params.length - 1} AND version = $${params.length}`,
      params,
    );
    if (n === 0) return false;
    for (const a of audits) await insertAudit(q, userId, id, a.field, a.fromValue, a.toValue);
    if (moved) await ackPendingForPursuit(q, id, 'rescheduled');
    if (req.deviceIds !== undefined) await replaceDevices(q, id, userId, req.deviceIds);
    if (req.status === 'done' || req.status === 'archived') {
      await completeAllSteps(q, id, userId);
    }
    return true;
  });
  if (!changed) return null;
  return getPursuit(id, userId);
}

export async function setStatus(
  id: string, userId: string, status: PursuitStatus,
): Promise<Pursuit | null> {
  const n = await tx(async (q) => {
    const changed = await q.run(
      `UPDATE pursuits
          SET status = $2,
              progressed_at = CASE WHEN $2 = 'done' THEN now() ELSE progressed_at END,
              completed_at = CASE WHEN $2 = 'done' THEN now() WHEN $2 = 'archived' THEN completed_at ELSE NULL END,
              last_activity_at = now(), version = version + 1, updated_at = now()
        WHERE id = $1 AND user_id = $3`,
      [id, status, userId],
    );
    // 自动归档、MCP 与 Agent 的归档/完成都走这里，步骤同样要一起收尾
    if (changed > 0 && (status === 'done' || status === 'archived')) {
      await completeAllSteps(q, id, userId);
    }
    return changed;
  });
  if (n === 0) return null;
  return getPursuit(id, userId);
}

export async function touchActivity(id: string, userId: string): Promise<void> {
  await tx((q) => q.run(
    'UPDATE pursuits SET last_activity_at = now(), updated_at = now() WHERE id = $1 AND user_id = $2',
    [id, userId],
  ));
}

export async function advanceCycle(q: Tx, id: string, userId: string, dueAt: number, version: number): Promise<void> {
  await q.run(
    `UPDATE pursuits SET due_at = $3, last_activity_at = now(), updated_at = now(),
        plan_history = plan_history || jsonb_build_object('originalDue', $4::bigint,
          'cycleStart', COALESCE(jsonb_array_length(plan_history->'dueChanges'), 0)),
        progressed_at = NULL
      WHERE id = $1 AND user_id = $2 AND version = $5`,
    [id, userId, toDt(dueAt), dueAt, version],
  );
}

export async function rolloverIntervalDue(
  q: Tx, id: string, userId: string, dueAt: number | null, version: number,
): Promise<void> {
  await q.run(
    `UPDATE pursuits SET due_at = $3, last_activity_at = now(), updated_at = now(), version = version + 1
      WHERE id = $1 AND user_id = $2 AND version = $4`,
    [id, userId, toDt(dueAt), version],
  );
}

export async function realignPursuitsForCalendar(
  userId: string, calendar?: WorkCalendarConfig | null,
): Promise<Pursuit[]> {
  const nowMs = Date.now();
  const active = await listPursuits(userId, { status: 'active' });
  const updated: Pursuit[] = [];
  for (const p of active) {
    const nextDue = realignDueForCalendar(p, nowMs, calendar);
    if (nextDue === undefined || nextDue === p.dueAt) continue;
    const ok = await tx(async (q) => {
      const n = await q.run(
        `UPDATE pursuits SET due_at = $3, updated_at = now(), version = version + 1
          WHERE id = $1 AND user_id = $2 AND version = $4`,
        [p.id, userId, toDt(nextDue), p.version],
      );
      if (n > 0) await ackPendingForPursuit(q, p.id, 'calendar-realign');
      return n > 0;
    });
    if (ok) {
      const fresh = await getPursuit(p.id, userId);
      if (fresh) updated.push(fresh);
    }
  }
  return updated;
}

export async function setImportance(
  id: string, userId: string, importance: Importance,
): Promise<Pursuit | null> {
  const n = await tx((q) => q.run(
    `UPDATE pursuits SET importance = $3, last_activity_at = now(),
        version = version + 1, updated_at = now()
      WHERE id = $1 AND user_id = $2`,
    [id, userId, importance],
  ));
  if (n === 0) return null;
  return getPursuit(id, userId);
}

export async function deletePursuit(id: string, userId: string): Promise<boolean> {
  return tx((q) => q.run(
    'DELETE FROM pursuits WHERE id = $1 AND user_id = $2', [id, userId],
  ).then((n) => n > 0));
}

export async function listActiveUserIds(): Promise<string[]> {
  const rs = await rows<{ user_id: string }>(
    `SELECT DISTINCT p.user_id FROM pursuits p
       JOIN users u ON u.id = p.user_id
      WHERE p.status = 'active' AND u.disabled = false`,
  );
  return rs.map((r) => r.user_id);
}
