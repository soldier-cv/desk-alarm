import { completedBy } from './delays';
import { changedPlan } from '../../../shared/deadline';
import { z } from 'zod';
import {
  actionsFor,
  defaultDueMs,
  importanceForStrength,
  isCheckinPursuit,
  isCheckinRule,
  levelForStrength,
  startAtOf,
  strengthOfImportance,
  type CreatePursuitRequest,
  type FollowupRequest,
  type Importance,
  type Pursuit,
  type StepEdit,
  type MyStats,
  type UpdatePursuitRequest,
  type UpdateStepRequest,
  type WorkCalendarConfig,
} from '../../../shared/types';
import { defaultWorkCalendar, normalizeWorkCalendar } from '../../../shared/calendar';
import {
  byDue, focusReason, followupDue, initialIntervalDue, mondayOf,
  nextCheckinState, nextIntervalAfterCheckin, realignDueForCalendar, suggestNextStep,
} from '../../../shared/policy';

const id = z.uuid();
const time = z.int().min(0).max(8640000000000000);
const minute = z.int().min(0).max(1439);
const text = z.string().trim().min(1);
const nullable = z.string().nullable();
const settings = z.object({
  archiveAfterDays: z.int().positive(),
  quietStartMin: minute,
  quietEndMin: minute,
  focusAtMin: minute,
  sound: z.enum(['system', 'custom', 'none']),
  calendar: z.custom<WorkCalendarConfig>((v) => v === undefined || (typeof v === 'object' && v !== null)).optional(),
});
const timeWindow = z.object({ startMin: minute, endMin: z.int().min(1).max(1440) });
const checkinStateSchema = z.object({ day: z.string(), count: z.int().nonnegative(), lastAt: time.nullable() });
const item = z.object({
  id,
  userId: z.literal('local'),
  text,
  note: nullable,
  kind: z.enum(['text', 'link', 'path', 'image', 'audio']),
  url: nullable,
  path: nullable,
  project: nullable,
  strength: z.enum(['strong', 'weak']),
  dueAt: time.nullable(),
  originalDue: time.nullable().optional(),
  dueChanges: z.array(z.object({
    at: time, from: time.nullable(), to: time.nullable(), reason: z.string().optional(),
  })).optional(),
  cycleStart: z.int().nonnegative().optional(),
  progressedAt: time.optional(),
  startLead: z.enum(['now', 'due', 'd1', 'd3', 'd7']),
  recurrence: z
    .object({
      freq: z.enum(['daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'interval']),
      byWeekday: z.array(z.int().min(0).max(6)).optional(),
      byMonthday: z.int().min(1).max(31).optional(),
      byMonth: z.int().min(1).max(12).optional(),
      dayFilter: z.enum(['all', 'workday', 'offday']).optional(),
      intervalMin: z.int().min(5).max(720).optional(),
      windows: z.array(timeWindow).min(1).max(3).optional(),
      startMode: z.enum(['auto', 'manual']).optional(),
      dailyGoal: z.int().min(1).max(50).optional(),
    })
    .nullable(),
  checkinState: checkinStateSchema.nullable().optional(),
  context: z
    .object({
      timeWindow: z.object({ startMin: minute, endMin: minute }).optional(),
      place: z.string().optional(),
      calendarEvent: z.string().optional(),
    })
    .nullable(),
  commitment: z
    .object({ date: time.optional(), public: z.boolean().optional(), partner: z.string().optional() })
    .nullable(),
  status: z.enum(['active', 'inbox', 'paused', 'archived', 'done']),
  version: z.int().positive(),
  createdAt: time,
  updatedAt: time,
  completedAt: time.nullable(),
  lastActivityAt: time,
});
const step = z.object({
  id,
  pursuitId: id,
  text,
  position: z.int().nonnegative(),
  state: z.enum(['todo', 'doing', 'done']),
  doneAt: time.nullable(),
  createdAt: time,
});
const follow = z.object({
  id: z.int().positive(),
  pursuitId: id,
  userId: z.literal('local'),
  at: time,
  level: z.literal([2, 4]),
  action: z.enum(['archive', 'done', 'later', 'smaller', 'reopen', 'checkin']),
  note: nullable,
});
const audit = z.object({
  id: z.int().positive(),
  pursuitId: id,
  at: time,
  field: z.enum(['text', 'step_text', 'note', 'project']),
  fromValue: nullable,
  toValue: nullable,
});
const schema = z.object({
  revision: z.int().nonnegative(),
  meta: z.object({ settings, week: z.int().nullable(), digest: z.int().nullable() }),
  pursuits: z.array(item),
  steps: z.array(step),
  followups: z.array(follow),
  nudges: z.array(z.object({ id: text, pursuitId: id, at: time, pending: z.boolean() })),
  auditLogs: z.array(audit).default([]),
});
export type State = z.infer<typeof schema>;
export type Row = State['pursuits'][number];
export function empty(): State {
  return {
    revision: 0,
    meta: {
      settings: {
        archiveAfterDays: 30, quietStartMin: 1410, quietEndMin: 420,
        focusAtMin: 480, sound: 'system', calendar: defaultWorkCalendar(),
      },
      week: null,
      digest: null,
    },
    pursuits: [],
    steps: [],
    followups: [],
    nudges: [],
    auditLogs: [],
  };
}
export function validated(raw: unknown) {
  const s = schema.parse(raw);
  const ids = new Set(s.pursuits.map((p) => p.id));
  for (const rows of [s.pursuits, s.steps, s.followups, s.nudges, s.auditLogs]) {
    const seen = new Set<string | number>();
    for (const r of rows) {
      if (seen.has(r.id) || ('pursuitId' in r && !ids.has(r.pursuitId))) throw new Error('记录重复或缺少所属事项');
      seen.add(r.id);
    }
  }
  return s;
}
export function expand(s: State, p: Row, now: number): Pursuit {
  const steps = s.steps.filter((x) => x.pursuitId === p.id).sort((a, b) => a.position - b.position);
  return {
    ...p,
    steps,
    importance: importanceForStrength(p.strength),
    importanceSort: 0,
    deviceIds: [],
    source: 'app',
    weight: 0,
    progress: steps.length ? steps.filter((x) => x.state === 'done').length / steps.length : 0,
    stalenessMs: Math.max(0, now - p.lastActivityAt),
  };
}
function timestamp(v: number | string | null | undefined) {
  return typeof v === 'string' ? Date.parse(v) : (v ?? null);
}
function makeStep(pursuitId: string, value: string, position: number, now: number) {
  return step.parse({
    id: crypto.randomUUID(),
    pursuitId,
    text: value,
    position,
    state: 'todo',
    doneAt: null,
    createdAt: now,
  });
}
export function create(s: State, b: CreatePursuitRequest, now: number, clone = false) {
  const strength = b.strength ?? strengthOfImportance(b.importance ?? 1);
  let dueAt: number | null;
  if (clone) dueAt = null;
  else if (b.dueAt !== undefined) dueAt = timestamp(b.dueAt);
  else if (isCheckinRule(b.recurrence)) dueAt = initialIntervalDue(b.recurrence!, now, s.meta.settings.calendar);
  else dueAt = defaultDueMs(strength, now);
  const p = item.parse({
    id: crypto.randomUUID(),
    userId: 'local',
    text: b.text,
    note: b.note?.trim() || null,
    kind: b.kind ?? 'text',
    url: b.url ?? null,
    path: b.path ?? null,
    project: b.project?.trim() || null,
    strength,
    dueAt,
    startLead: clone ? 'due' : (b.startLead ?? 'due'),
    recurrence: b.recurrence ?? null,
    checkinState: null,
    context: b.context ?? null,
    commitment: b.commitment ?? null,
    status: clone ? 'active' : (b.status ?? 'active'),
    version: 1,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    lastActivityAt: now,
  });
  p.originalDue = p.dueAt;
  s.pursuits.push(p);
  b.steps?.forEach((v, i) => s.steps.push(makeStep(p.id, v, i, now)));
  return p;
}
function changeDue(p: Row, to: number | null, at: number, reason?: string) {
  if (p.dueAt === to) return;
  Object.assign(p, changedPlan(p, p.dueAt, to, at, reason));
  p.dueAt = to;
}
function acknowledge(s: State, id: string) {
  for (const n of s.nudges) if (n.pursuitId === id) n.pending = false;
}
export function followUp(s: State, p: Row, b: FollowupRequest, now: number) {
  if (!actionsFor(p.status, p.recurrence).includes(b.action)) throw new Error('当前状态不允许这个操作');
  if (b.action === 'done') {
    p.status = 'done';
    p.completedAt = now;
  }
  if (b.action === 'archive') p.status = 'archived';
  if (b.action === 'reopen') {
    p.status = 'active';
    p.completedAt = null;
  }
  if (b.action === 'checkin') {
    const nextState = nextCheckinState(p.checkinState, now);
    p.checkinState = nextState;
    p.dueAt = nextIntervalAfterCheckin(p.recurrence!, now, nextState.count, s.meta.settings.calendar);
  }
  if (b.action === 'later') {
    const next = followupDue(expand(s, p, now), p.strength, now, timestamp(b.to) ?? NaN, s.meta.settings.calendar);
    if (startAtOf(p) <= now) p.startLead = 'now';
    changeDue(p, time.parse(next), now, b.note ?? undefined);
  }
  const old = s.steps.filter((x) => x.pursuitId === p.id);
  if (b.stepEdits) {
    const edits = b.stepEdits.map((e: StepEdit, i) => {
      if (!e.id) return makeStep(p.id, e.text, i, now);
      const prev = old.find((x) => x.id === e.id);
      if (!prev) throw new Error('步骤已删除');
      return { ...prev, text: text.parse(e.text), position: i };
    });
    s.steps = [...s.steps.filter((x) => x.pursuitId !== p.id), ...edits];
  } else b.steps?.forEach((v, i) => s.steps.push(makeStep(p.id, v, old.length + i, now)));
  if (p.status === 'done' || p.status === 'archived')
    for (const x of s.steps)
      if (x.pursuitId === p.id) {
        x.state = 'done';
        x.doneAt ??= now;
      }
  acknowledge(s, p.id);
  const seq = s.followups.reduce((max, x) => Math.max(max, x.id), 0) + 1;
  s.followups.push({
    id: seq,
    pursuitId: p.id,
    userId: 'local',
    at: now,
    level: levelForStrength(p.strength),
    action: b.action,
    note: b.note ?? null,
  });
  if (b.action === 'done') p.progressedAt = now;
  touch(p, now);
}
function touch(p: Row, now: number) {
  bump(p, now, true);
}
function bump(p: Row, now: number, activity: boolean) {
  p.updatedAt = now;
  if (activity) p.lastActivityAt = now;
  p.version++;
}
function recordAudit(
  s: State, pursuitId: string, now: number, field: 'text' | 'step_text' | 'note' | 'project',
  fromValue: string | null, toValue: string | null,
) {
  if ((fromValue ?? null) === (toValue ?? null)) return;
  const id = s.auditLogs.reduce((max, x) => Math.max(max, x.id), 0) + 1;
  s.auditLogs.push({ id, pursuitId, at: now, field, fromValue: fromValue ?? null, toValue: toValue ?? null });
}
export class Conflict extends Error {
  constructor(public current: Pursuit) {
    super('事项已更新，请刷新');
  }
}
export function mutate(s: State, path: string, method: string, body: unknown, now: number) {
  if (path === '/settings' && method === 'PATCH') {
    const patch = (body ?? {}) as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...s.meta.settings, ...patch };
    if (patch.calendar && typeof patch.calendar === 'object') {
      const prev = s.meta.settings.calendar ?? defaultWorkCalendar();
      const incoming = patch.calendar as Partial<WorkCalendarConfig>;
      merged.calendar = normalizeWorkCalendar({
        ...prev,
        ...incoming,
        overrides: incoming.overrides !== undefined ? incoming.overrides : prev.overrides,
        holidayCache: incoming.holidayCache !== undefined ? incoming.holidayCache : prev.holidayCache,
      });
    } else {
      merged.calendar = normalizeWorkCalendar(s.meta.settings.calendar);
    }
    s.meta.settings = settings.parse(merged);
    if (patch.calendar) {
      for (const p of s.pursuits) {
        const nextDue = realignDueForCalendar(p, now, s.meta.settings.calendar);
        if (nextDue !== undefined && nextDue !== p.dueAt) {
          p.dueAt = nextDue;
          acknowledge(s, p.id);
          bump(p, now, false);
        }
      }
    }
    return { settings: s.meta.settings };
  }
  if (path === '/pursuits' && method === 'POST')
    return { pursuit: expand(s, create(s, body as CreatePursuitRequest, now), now) };
  const [, resource, key, op] = path.split('/');
  const target = resource === 'steps' ? s.steps.find((x) => x.id === key) : undefined;
  const p = s.pursuits.find((x) => x.id === (resource === 'steps' ? target?.pursuitId : key));
  if (!p) throw new Error('事项或步骤不存在');
  if (method === 'DELETE') {
    if (target) {
      s.steps = s.steps.filter((x) => x !== target);
      touch(p, now);
    } else if (resource === 'pursuits') {
      s.pursuits = s.pursuits.filter((x) => x !== p);
      s.steps = s.steps.filter((x) => x.pursuitId !== key);
      s.followups = s.followups.filter((x) => x.pursuitId !== key);
      s.nudges = s.nudges.filter((x) => x.pursuitId !== key);
      s.auditLogs = s.auditLogs.filter((x) => x.pursuitId !== key);
    }
    return { ok: true };
  }
  if (op === 'clone')
    return {
      pursuit: expand(s, create(s, { ...p, steps: expand(s, p, now).steps.map((x) => x.text) }, now, true), now),
    };
  if (target || op === 'steps') {
    const b = body as UpdateStepRequest;
    const nextPos = s.steps
      .filter((x) => x.pursuitId === p.id)
      .reduce((max, x) => Math.max(max, x.position), -1) + 1;
    const x = target ?? makeStep(p.id, b.text!, nextPos, now);
    const oldText = target?.text;
    const oldState = target?.state;
    if (!target) s.steps.push(x);
    if (b.text !== undefined) x.text = text.parse(b.text);
    if (b.state !== undefined) {
      x.state = step.shape.state.parse(b.state);
      if (x.state === 'done' && x.doneAt === null) {
        p.progressedAt = now;
        acknowledge(s, p.id);
      }
      x.doneAt = x.state === 'done' ? x.doneAt ?? now : null;
    }
    if (target && b.text !== undefined && x.text !== oldText) {
      recordAudit(s, p.id, now, 'step_text', oldText ?? null, x.text);
    }
    bump(p, now, !target || x.state !== oldState);
    return { step: x, pursuit: expand(s, p, now) };
  }
  const b = body as UpdatePursuitRequest;
  if (b.version !== p.version) throw new Conflict(expand(s, p, now));
  if (op === 'followup') followUp(s, p, body as FollowupRequest, now);
  else if (method === 'PATCH') {
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(b as unknown as Record<string, unknown>)) {
      if (v !== undefined) patch[k] = v;
    }
    const explicitDue = 'dueAt' in patch;
    if ('note' in patch) patch.note = typeof patch.note === 'string' ? patch.note.trim() || null : null;
    if ('project' in patch) patch.project = typeof patch.project === 'string' ? patch.project.trim() || null : null;
    if (explicitDue) patch.dueAt = timestamp(patch.dueAt as number | string | null | undefined);
    else if ('recurrence' in patch && isCheckinRule(patch.recurrence as Pursuit['recurrence'])) {
      patch.dueAt = initialIntervalDue(patch.recurrence as NonNullable<Pursuit['recurrence']>, now, s.meta.settings.calendar);
    }
    if (!('strength' in patch) && 'importance' in patch) {
      patch.strength = strengthOfImportance(patch.importance as Importance);
    }
    const updated = item.parse({ ...p, ...patch });
    if (updated.dueAt !== p.dueAt || updated.strength !== p.strength || updated.status !== p.status)
      acknowledge(s, p.id);
    if (updated.status !== p.status) {
      if (updated.status === 'done') {
        updated.completedAt = now;
        for (const x of s.steps) {
          if (x.pursuitId === p.id && x.state !== 'done') {
            x.state = 'done';
            x.doneAt = now;
          }
        }
        updated.progressedAt = now;
      } else if (updated.status === 'active') {
        updated.completedAt = null;
      }
    }
    const dueChanged = updated.dueAt !== p.dueAt;
    if (dueChanged && explicitDue) {
      const to = updated.dueAt;
      updated.dueAt = p.dueAt;
      changeDue(updated, to, now);
    }
    const activity = dueChanged || updated.status !== p.status;
    if (updated.text !== p.text) recordAudit(s, p.id, now, 'text', p.text, updated.text);
    if ((updated.note ?? null) !== (p.note ?? null)) recordAudit(s, p.id, now, 'note', p.note ?? null, updated.note ?? null);
    if ((updated.project ?? null) !== (p.project ?? null)) recordAudit(s, p.id, now, 'project', p.project ?? null, updated.project ?? null);
    Object.assign(p, updated);
    bump(p, now, activity);
  } else throw new Error('本地模式不支持此操作');
  return { pursuit: expand(s, p, now) };
}
export function query(s: State, path: string, now: number) {
  if (path === '/settings') {
    return { settings: { ...s.meta.settings, calendar: normalizeWorkCalendar(s.meta.settings.calendar) } };
  }
  if (path === '/devices') return { devices: [] };
  if (path.endsWith('/audit'))
    return {
      logs: s.auditLogs
        .filter((x) => x.pursuitId === path.split('/')[2])
        .sort((a, b) => b.at - a.at || b.id - a.id),
    };
  if (path.endsWith('/followups'))
    return {
      followups: s.followups.filter((x) => x.pursuitId === path.split('/')[2]).sort((a, b) => b.id - a.id),
    };
  const pursuits = s.pursuits.map((p) => expand(s, p, now)).sort(byDue);
  if (path === '/pursuits') return { pursuits };
  const items = pursuits
    .filter((p) => p.status === 'active' && !isCheckinPursuit(p))
    .slice(0, 5)
    .map((p) => ({ pursuit: p, reason: focusReason(p), suggestedNextStep: suggestNextStep(p) }));
  if (path === '/focus') return { serverTs: now, items };
  if (path !== '/stats/me') throw new Error('本地模式无此功能');
  const completed = pursuits.filter((p) => !isCheckinPursuit(p)).filter((p) => completedBy(p, now));
  const weekStart = mondayOf(now);
  const days = Array.from({ length: 60 }, (_, i) => {
    const d = new Date(now);
    d.setDate(d.getDate() + i - 59);
    const start = d.setHours(0, 0, 0, 0);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const end = d.setDate(d.getDate() + 1);
    const n = s.nudges.filter((x) => x.at >= start && x.at < end);
    return {
      day,
      focus: n.length,
      done: completed.filter((p) => p.completedAt >= start && p.completedAt < end).length,
      pending: n.filter((x) => x.pending).length,
    };
  });
  const today = days[59];
  let streakDays = 0;
  for (let i = today.done ? 59 : 58; i >= 0 && days[i].done; i--) streakDays++;
  return {
    serverTs: now,
    completedThisWeek: completed.filter((p) => p.completedAt >= weekStart).length,
    completedTotal: completed.length,
    streakDays,
    today: { focus: items.length, done: today.done, pendingFollowup: today.pending },
    days: days.slice(-7),
  } satisfies MyStats;
}
