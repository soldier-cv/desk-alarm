import { describe, expect, it } from 'vitest';
import { defaultWorkCalendar, nextWorkdayAt } from '../../shared/calendar';

const hhmm = (ms: number) => {
  const d = new Date(ms);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
};

describe('工作日历顺延', () => {
  it('周五跨过周末到周一，保留时分', () => {
    const friday = new Date(2026, 11, 25, 16, 40).getTime();
    const cfg = { ...defaultWorkCalendar(), useHolidays: false, region: 'none' as const, overrides: {} };
    const next = nextWorkdayAt(friday, cfg)!;
    expect(new Date(next).getDay()).toBe(1);
    expect(new Date(next).getDate()).toBe(28);
    expect(hhmm(next)).toBe('16:40');
  });

  it('自定义休息日也会跳过', () => {
    const friday = new Date(2026, 11, 25, 16, 40).getTime();
    const cfg = {
      ...defaultWorkCalendar(),
      useHolidays: false,
      region: 'none' as const,
      overrides: { '2026-12-28': { kind: 'off' as const } },
    };
    const next = nextWorkdayAt(friday, cfg)!;
    expect(new Date(next).getDate()).toBe(29);
    expect(hhmm(next)).toBe('16:40');
  });
});
