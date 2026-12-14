import { describe, expect, it } from 'vitest';
import { weekly } from './delays';
import { create, empty, expand, followUp, query } from './model';

const monday = new Date(2026, 11, 14, 0, 10).getTime();
const sunday = monday - 11 * 60_000;

describe('完成统计按本地日历归组', () => {
  it('完成后归档保留原完成时间，直接归档和撤回都不计', () => {
    const s = empty();
    const add = () => create(s, { text: '交稿', dueAt: monday }, sunday);
    const previous = add(), current = add(), direct = add(), reopened = add();
    for (const [p, at] of [[previous, sunday], [current, monday]] as const) {
      followUp(s, p, { action: 'done', version: p.version }, at);
      followUp(s, p, { action: 'archive', version: p.version }, monday);
    }
    followUp(s, direct, { action: 'archive', version: direct.version }, monday);
    followUp(s, reopened, { action: 'done', version: reopened.version }, monday);
    followUp(s, reopened, { action: 'reopen', version: reopened.version }, monday);
    expect(query(s, '/stats/me', monday)).toMatchObject({
      completedTotal: 2, completedThisWeek: 1, streakDays: 2, today: { done: 1 },
    });
    expect(weekly(s.pursuits.map(p => expand(s, p, monday)), monday)).toMatchObject({
      rate: '100%', timely: 1, late: 0, unknown: 0, recurring: 0,
    });
  });

  it('重复项和缺失原计划的旧记录计完成，但都不影响准时率', () => {
    const s = empty();
    const add = (dueAt: number) => create(s, { text: '交稿', dueAt }, sunday);
    const legacy = add(monday), series = add(monday + 86_400_000);
    delete legacy.originalDue;
    series.recurrence = { freq: 'daily' };
    add(monday);
    add(sunday);
    for (const p of s.pursuits) followUp(s, p, { action: 'done', version: p.version }, monday);
    expect(query(s, '/stats/me', monday)).toMatchObject({ completedTotal: 4, completedThisWeek: 4 });
    expect(weekly(s.pursuits.map(p => expand(s, p, monday)), monday)).toMatchObject({
      rate: '50%', timely: 1, late: 1, unknown: 1, recurring: 1,
    });
  });
});
