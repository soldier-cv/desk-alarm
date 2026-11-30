import { describe, expect, it } from 'vitest';
import { advanceDueLabel, advanceStrip, startAtOf } from './api';
import type { Pursuit } from './api';

const DAY = 86_400_000;
const now = new Date(2026, 10, 30, 10, 0, 0).getTime();

function p(over: Partial<Pursuit> = {}): Pursuit {
  return {
    id: 'p1', userId: 'u', text: 'x', note: null, kind: 'text', url: null, path: null,
    project: null, strength: 'weak', importance: 1, dueAt: now + 7 * DAY, startLead: 'now',
    recurrence: null, context: null, commitment: null, status: 'active', importanceSort: 0,
    version: 1, createdAt: now, updatedAt: now, completedAt: null, lastActivityAt: now,
    progress: 0, stalenessMs: 0, weight: 0, steps: [], deviceIds: [], source: 'app',
    ...over,
  };
}

describe('startAtOf', () => {
  it('due 用截止时间，now 锚定创建时间', () => {
    expect(startAtOf(p({ startLead: 'due', dueAt: now + 3 * DAY }))).toBe(now + 3 * DAY);
    expect(startAtOf(p({ startLead: 'now', createdAt: now - DAY }))).toBe(now - DAY);
  });

  it('提前量从截止时间倒推', () => {
    expect(startAtOf(p({ startLead: 'd1', dueAt: now + 2 * DAY }))).toBe(now + DAY);
    expect(startAtOf(p({ startLead: 'd3', dueAt: now + 5 * DAY }))).toBe(now + 2 * DAY);
    expect(startAtOf(p({ startLead: 'd7', dueAt: now + 10 * DAY }))).toBe(now + 3 * DAY);
  });

  it('没有截止时间时只有 due 不进入推进', () => {
    expect(startAtOf(p({ startLead: 'due', dueAt: null }))).toBe(Infinity);
    expect(startAtOf(p({ startLead: 'now', dueAt: null, createdAt: now - DAY }))).toBe(now - DAY);
  });
});

describe('advanceStrip', () => {
  it('只收已开工且今天不到期的未完成项', () => {
    const list = [
      p({ id: 'today', dueAt: now + 2 * 3_600_000, startLead: 'now' }),
      p({ id: 'future', dueAt: now + 3 * DAY, startLead: 'now' }),
      p({ id: 'not-started', dueAt: now + 10 * DAY, startLead: 'd7' }),
      p({ id: 'done', dueAt: now + 3 * DAY, startLead: 'now', status: 'done' }),
    ];
    const strip = advanceStrip(list, now);
    expect(strip.all).toBe(1);
    expect(strip.shown.map((x) => x.id)).toEqual(['future']);
  });

  it('按截止时间排序并最多展示 3 条', () => {
    const list = [5, 2, 4, 1, 3].map((d) => p({ id: String(d), dueAt: now + d * DAY }));
    const strip = advanceStrip(list, now);
    expect(strip.shown.map((x) => x.id)).toEqual(['1', '2', '3']);
    expect(strip.more).toBe(2);
  });
});

describe('advanceDueLabel', () => {
  it('未来写明到期和剩余天数，逾期写明逾期时长', () => {
    expect(advanceDueLabel(p({ dueAt: now + 7 * DAY }), now)).toContain('还有 7 天');
    expect(advanceDueLabel(p({ dueAt: now - 2 * DAY }), now)).toContain('逾期');
  });
});
