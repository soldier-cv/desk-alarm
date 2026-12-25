import { describe, expect, it } from 'vitest';
import type { Followup, Pursuit } from '../../shared/types';
import { buildTimeline } from './timeline';

const p = (over: Partial<Pursuit> = {}) => ({ dueChanges: [], ...over } as Pursuit);
const f = (id: number, at: number, action: Followup['action'], note: string | null = null): Followup => ({
  id, pursuitId: 'p1', userId: 'u1', at, level: 2, action, note,
});

describe('推进时间线合并', () => {
  it('later 动作与同一时刻的改期记录合成一条，不重复显示', () => {
    const pursuit = p({
      dueChanges: [
        { at: 1000, from: null, to: 5000 },
        { at: 9000, from: 5000, to: 12000, reason: '估错工期' },
      ],
    });
    const entries = buildTimeline(pursuit, [
      f(2, 9004, 'later', '估错工期'),
      f(1, 8000, 'done'),
    ]);
    expect(entries.map((e) => e.kind)).toEqual(['followup', 'followup', 'due']);
    expect(entries[0]).toMatchObject({ action: 'later', note: '估错工期', from: 5000, to: 12000 });
    expect(entries[1]).toMatchObject({ action: 'done', note: null });
    expect(entries[2]).toMatchObject({ kind: 'due', from: null, to: 5000 });
  });

  it('没有对应 followup 的直接改期也进入时间线', () => {
    const pursuit = p({
      dueChanges: [{ at: 3000, from: 1000, to: 4000, reason: '临时插入' }],
    });
    const entries = buildTimeline(pursuit, [f(1, 5000, 'smaller')]);
    expect(entries.map((e) => e.kind)).toEqual(['followup', 'due']);
    expect(entries[1]).toMatchObject({ at: 3000, from: 1000, to: 4000, note: '临时插入' });
  });

  it('旧数据没有 dueChanges 时仍显示跟进动作', () => {
    const entries = buildTimeline(p({}), [f(1, 2000, 'archive'), f(2, 1000, 'done')]);
    expect(entries.map((e) => e.action)).toEqual(['archive', 'done']);
  });
});
