import { describe, expect, it } from 'vitest';
import type { Pursuit, Step } from '../../shared/types';
import { buildDashboard, dashboardRange, formatDuration } from './dashboard';

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime(); // 周五，12 月 21 日周一开始
const at = (day: number, hour = 9, minute = 0) => new Date(2026, 11, day, hour, minute, 0).getTime();
const H = 3_600_000;

function pursuit(over: Partial<Pursuit> = {}): Pursuit {
  return {
    id: 'p1',
    userId: 'u1',
    text: '任务',
    note: null,
    kind: 'text',
    url: null,
    path: null,
    project: null,
    strength: 'weak',
    importance: 1,
    dueAt: null,
    startLead: 'due',
    recurrence: null,
    context: null,
    commitment: null,
    status: 'active',
    importanceSort: 0,
    version: 1,
    createdAt: NOW - H,
    updatedAt: NOW - H,
    completedAt: null,
    lastActivityAt: NOW,
    progress: 0,
    stalenessMs: 0,
    weight: 0,
    steps: [],
    deviceIds: [],
    source: 'app',
    ...over,
  };
}

function step(id: string, state: Step['state'] = 'todo'): Step {
  return {
    id, pursuitId: 'p1', text: id, position: 0, state,
    doneAt: state === 'done' ? NOW : null, createdAt: NOW - H,
  };
}

describe('推进看板聚合', () => {
  it('按当前截止日把事项落在周一到周日，并保留延期原计划', () => {
    const delayed = pursuit({
      id: 'delayed', text: '部署测试', dueAt: at(25, 16, 40),
      originalDue: at(23, 10),
      dueChanges: [{ at: at(24), from: at(23, 10), to: at(25, 16, 40), reason: '估错工期' }],
    });
    const done = pursuit({
      id: 'done', text: '写周报', status: 'done', dueAt: at(23), originalDue: at(23),
      completedAt: at(23, 15),
    });
    const nextWeek = pursuit({ id: 'next', text: '下周的事', dueAt: at(29) });
    const d = buildDashboard([delayed, done, nextWeek], NOW);

    expect(d.days).toHaveLength(7);
    expect(d.days[0].start).toBe(at(21, 0));
    expect(d.days[4].today).toBe(true);
    expect(d.days[2].items.map((x) => x.pursuit.id)).toEqual(['done']);
    expect(d.days[2].items[0].done).toBe(true);
    expect(d.days[4].items.map((x) => x.pursuit.id)).toEqual(['delayed']);
    expect(d.days[4].items[0]).toMatchObject({ delayCount: 1, originalDue: at(23, 10), done: false });
    expect(d.days[6].items).toHaveLength(0);
    const allDayIds = d.days.flatMap((day) => day.items.map((x) => x.pursuit.id));
    expect(allDayIds).not.toContain('next');
  });

  it('统计本周承诺、在拖、推后时长、准时率与已挽回', () => {
    const late = pursuit({
      id: 'late', text: '超期完成', status: 'done', dueAt: at(22), originalDue: at(22, 9),
      completedAt: at(22, 18),
    });
    const timely = pursuit({
      id: 'timely', text: '按时完成', status: 'done', dueAt: at(25), originalDue: at(25, 18),
      completedAt: at(24, 18),
    });
    const rescued = pursuit({
      id: 'rescued', text: '延期后交付', status: 'done', dueAt: at(24), originalDue: at(23),
      completedAt: at(24, 17),
      dueChanges: [{ at: at(23, 18), from: at(23), to: at(24), reason: '等别人' }],
    });
    const dragging = pursuit({
      id: 'dragging', text: '还在拖', dueAt: at(30),
      originalDue: at(28), lastActivityAt: NOW - 2 * H,
      dueChanges: [{ at: at(24, 10), from: at(28), to: at(30), reason: '等别人' }],
    });
    const inProgress = pursuit({ id: 'progress', text: '今日到期', dueAt: at(25, 20) });

    const d = buildDashboard([late, timely, rescued, dragging, inProgress], NOW);
    expect(d.summary).toMatchObject({
      promised: 5,
      delivered: 3,
      dragging: 1,
      inProgress: 1,
      rescued: 1,
      timely: 1,
      late: 2,
      knownDue: 3,
      onTimeRate: 33,
    });
    expect(d.summary.pushedMs).toBeGreaterThan(24 * H);
    expect(d.deliveredItems.map((p) => p.id)).toEqual(['timely', 'rescued', 'late']);
    expect(d.reasons).toEqual([{ label: '等别人', count: 2 }]);
  });

  it('最该处理按延期 / 逾期 / 临近 / 停滞排序，并带下一步', () => {
    const strongDelayed = pursuit({
      id: 'strong', text: '重点延期', dueAt: at(25, 16), strength: 'strong',
      originalDue: at(23),
      dueChanges: [{ at: at(24), from: at(23), to: at(25, 16) }],
      steps: [step('s1', 'done'), step('s2')],
    });
    const overdue = pursuit({ id: 'overdue', text: '逾期', dueAt: at(24, 10), lastActivityAt: NOW - 3 * H });
    const today = pursuit({ id: 'today', text: '今晚', dueAt: at(25, 20), strength: 'strong' });
    const stale = pursuit({
      id: 'stale', text: '搁置', dueAt: at(31), lastActivityAt: NOW - 3 * 24 * H,
    });
    const checkin = pursuit({
      id: 'checkin', text: '喝水', dueAt: at(25, 13), strength: 'strong',
      recurrence: { freq: 'interval', intervalMin: 60 },
    });

    const d = buildDashboard([strongDelayed, overdue, today, stale, checkin], NOW);
    expect(d.focusItems.map((x) => x.pursuit.id)).toEqual(['strong', 'overdue', 'today']);
    expect(d.focusItems[0]).toMatchObject({ reason: 'delay', delayCount: 1, nextStep: { id: 's2' }, doneSteps: 1, totalSteps: 2 });
    expect(d.focusItems[1].reason).toBe('overdue');
    expect(d.keyItems.map((x) => x.pursuit.id)).toEqual(['strong', 'today']);
    expect(d.summary.promised).toBe(3);
  });

  it('已交付清单的重复次数与未知原计划只统计非重复项', () => {
    const d = buildDashboard([
      pursuit({ id: 'r', text: '每日', status: 'done', dueAt: at(24), completedAt: at(24),
        recurrence: { freq: 'daily' } }),
      pursuit({ id: 'u', text: '旧数据', status: 'done', dueAt: at(24), completedAt: at(24) }),
    ], NOW);
    expect(d.summary.delivered).toBe(2);
    expect(d.summary.knownDue).toBe(0);
    expect(d.summary.onTimeRate).toBeNull();
    expect(d.recurringDelivered).toBe(1);
    expect(d.unknownDueDelivered).toBe(1);
  });

  it('时长格式化', () => {
    expect(formatDuration(0)).toBe('0 分钟');
    expect(formatDuration(25 * 60_000)).toBe('25 分钟');
    expect(formatDuration(2 * H + 5 * 60_000)).toBe('2 小时 5 分');
    expect(formatDuration(26 * H)).toBe('1 天 2 小时');
  });

  it('月视图按自然月生成每天并只统计当月范围', () => {
    const range = dashboardRange('month', NOW);
    expect(new Date(range.start).getFullYear()).toBe(2026);
    expect(new Date(range.start).getMonth()).toBe(11);
    expect(new Date(range.end).getMonth()).toBe(0);
    const inMonth = pursuit({ id: 'in', text: '本月事项', dueAt: new Date(2026, 11, 26, 10).getTime() });
    const outMonth = pursuit({ id: 'out', text: '下月事项', dueAt: new Date(2027, 0, 2, 10).getTime() });
    const d = buildDashboard([inMonth, outMonth], NOW, range);
    expect(d.days).toHaveLength(31);
    expect(d.days[0].index).toBe(1);
    expect(d.days.find((x) => new Date(x.start).getDate() === 26)?.items.map((it) => it.pursuit.id)).toEqual(['in']);
    expect(d.summary.promised).toBe(1);
    expect(d.focusItems.map((f) => f.pursuit.id)).toEqual(['in']);
  });

  it('月视图支持前后翻月', () => {
    const prev = dashboardRange('month', NOW, -1);
    expect(new Date(prev.start).getMonth()).toBe(10);
    expect(new Date(prev.end).getMonth()).toBe(11);
    const next = dashboardRange('month', NOW, 1);
    expect(new Date(next.start).getMonth()).toBe(0);
    expect(new Date(next.start).getFullYear()).toBe(2027);
  });
});
