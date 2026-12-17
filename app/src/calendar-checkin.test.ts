import { describe, expect, it } from 'vitest';
import {
  defaultWorkCalendar, formatOverrideText, isWorkday, parseOverrideText,
  parseRemoteHolidays, resolveCalendarDay,
} from '../../shared/calendar';
import {
  initialIntervalDue, nextIntervalAfterCheckin, nextOccurrence,
  realignDueForCalendar, rolloverIntervalDueIfExpired,
} from '../../shared/policy';
import { actionsFor, validRecurrenceRule, type RecurrenceRule, type WorkCalendarConfig } from '../../shared/types';
import { empty, mutate, query } from './local/model';
import { tick } from './local/engine';

function at(isoLocal: string): number {
  const [datePart, timePart = '00:00'] = isoLocal.split(' ');
  const [y, m, d] = datePart.split('-').map(Number);
  const [hh, mm] = timePart.split(':').map(Number);
  return new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
}

describe('三层工作日历与自定义规则', () => {
  it('默认叠加中国法定节假日与调休补班', () => {
    const cal = defaultWorkCalendar();
    expect(resolveCalendarDay('2026-10-01', cal)).toMatchObject({ isWorkday: false, source: 'holiday' });
    expect(resolveCalendarDay('2026-10-10', cal)).toMatchObject({ isWorkday: true, source: 'holiday' });
    expect(isWorkday('2026-10-12', cal)).toBe(true);
    expect(isWorkday('2026-10-17', cal)).toBe(false);
  });

  it('用户覆写优先级高于法定节假日与远程缓存', () => {
    const cal: WorkCalendarConfig = {
      ...defaultWorkCalendar(),
      overrides: {
        '2026-10-01': { kind: 'workday', note: '值班' },
        '2026-10-12': { kind: 'off', note: '年假' },
      },
    };
    expect(resolveCalendarDay('2026-10-01', cal)).toMatchObject({ isWorkday: true, source: 'override', label: '值班' });
    expect(resolveCalendarDay('2026-10-12', cal)).toMatchObject({ isWorkday: false, source: 'override', label: '年假' });
  });

  it('支持大小周按锚点周六交替推算', () => {
    const cal: WorkCalendarConfig = {
      ...defaultWorkCalendar(),
      useHolidays: false,
      alternateWeek: { enabled: true, anchorWorkSaturday: '2026-11-07' },
    };
    expect(isWorkday('2026-11-07', cal)).toBe(true);
    expect(isWorkday('2026-11-14', cal)).toBe(false);
    expect(isWorkday('2026-11-21', cal)).toBe(true);
    expect(isWorkday('2026-11-08', cal)).toBe(false);
  });

  it('文本规则双向解析支持区间与中英文关键字并报告行号错误', () => {
    const parsed = parseOverrideText(`
      # 公司排班
      2026-10-08..2026-10-10 off 年假
      2026-10-17 班 加班
      bad-line
    `);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0].line).toBe(5);
    expect(parsed.overrides['2026-10-08']).toEqual({ kind: 'off', note: '年假' });
    expect(parsed.overrides['2026-10-10']).toEqual({ kind: 'off', note: '年假' });
    expect(parsed.overrides['2026-10-17']).toEqual({ kind: 'workday', note: '加班' });
    expect(formatOverrideText(parsed.overrides)).toBe('2026-10-08..2026-10-10 off 年假\n2026-10-17 on 加班');
  });

  it('解析 holiday-cn 标准远程 JSON 格式', () => {
    const ds = parseRemoteHolidays(JSON.stringify({
      year: 2027,
      days: [
        { name: '元旦', date: '2027-01-01', isOffDay: true },
        { name: '春节调休', date: '2027-02-14', isOffDay: false },
      ],
    }));
    expect(ds?.years).toEqual([2027]);
    expect(ds?.days['2027-01-01']).toEqual({ kind: 'off', name: '元旦' });
    expect(ds?.days['2027-02-14']).toEqual({ kind: 'workday', name: '春节调休' });
  });

  it('普通每日重复开启仅工作日时自动跳过国庆并命中调休补班', () => {
    const cal = defaultWorkCalendar();
    const rule: RecurrenceRule = { freq: 'daily', dayFilter: 'workday' };
    expect(nextOccurrence(at('2026-09-30 09:00'), rule, cal)).toBe(at('2026-10-08 09:00'));
    expect(nextOccurrence(at('2026-10-09 09:00'), rule, cal)).toBe(at('2026-10-10 09:00'));
  });
});

describe('喝水 / 签到式间隔任务调度', () => {
  const waterRule: RecurrenceRule = {
    freq: 'interval',
    intervalMin: 45,
    windows: [{ startMin: 9 * 60, endMin: 12 * 60 }, { startMin: 13 * 60 + 30, endMin: 18 * 60 }],
    startMode: 'auto',
    dayFilter: 'workday',
    dailyGoal: 3,
  };

  it('自动开场在早于时段时设为窗口起点 + 间隔，在时段内从当前起算', () => {
    const cal = defaultWorkCalendar();
    expect(initialIntervalDue(waterRule, at('2026-10-12 08:10'), cal)).toBe(at('2026-10-12 09:45'));
    expect(initialIntervalDue(waterRule, at('2026-10-12 10:00'), cal)).toBe(at('2026-10-12 10:45'));
    expect(initialIntervalDue({ ...waterRule, startMode: 'manual' }, at('2026-10-12 10:00'), cal)).toBeNull();
  });

  it('签到后从实际签到时刻计时，落入午休对齐下午起点，达标自动收工到下个工作日', () => {
    const cal = defaultWorkCalendar();
    expect(nextIntervalAfterCheckin(waterRule, at('2026-10-12 09:12'), 1, cal)).toBe(at('2026-10-12 09:57'));
    expect(nextIntervalAfterCheckin(waterRule, at('2026-10-12 11:40'), 2, cal)).toBe(at('2026-10-12 13:30'));
    // 第 3 次达标 -> 直接滚到次日 09:45
    expect(nextIntervalAfterCheckin(waterRule, at('2026-10-12 14:00'), 3, cal)).toBe(at('2026-10-13 09:45'));
    // 周五达标 -> 跳过周末滚到下周一 09:45
    expect(nextIntervalAfterCheckin(waterRule, at('2026-10-16 14:00'), 3, cal)).toBe(at('2026-10-19 09:45'));
  });

  it('窗口内未签到保留提醒，跨窗口/下班静默翻篇不留隔夜逾期', () => {
    const cal = defaultWorkCalendar();
    expect(rolloverIntervalDueIfExpired(waterRule, at('2026-10-12 10:00'), at('2026-10-12 10:20'), 0, cal)).toBeUndefined();
    expect(rolloverIntervalDueIfExpired(waterRule, at('2026-10-12 11:45'), at('2026-10-12 12:15'), 1, cal)).toBe(at('2026-10-12 13:30'));
    expect(rolloverIntervalDueIfExpired(waterRule, at('2026-10-12 17:45'), at('2026-10-12 18:10'), 1, cal)).toBe(at('2026-10-13 09:45'));
  });

  it('日历变更后重排未来落入新休息日的任务', () => {
    const cal: WorkCalendarConfig = {
      ...defaultWorkCalendar(),
      overrides: { '2026-10-13': { kind: 'off', note: '年假' } },
    };
    const next = realignDueForCalendar(
      { status: 'active', dueAt: at('2026-10-13 09:30'), recurrence: { freq: 'daily', dayFilter: 'workday' } },
      at('2026-10-12 18:00'),
      cal,
    );
    expect(next).toBe(at('2026-10-14 09:30'));
  });

  it('校验器与动作权限正确区分签到型与普通事项', () => {
    expect(validRecurrenceRule(waterRule)).toBe(true);
    expect(validRecurrenceRule({ freq: 'interval', intervalMin: 2 })).toBe(false);
    expect(actionsFor('active', waterRule)).toContain('checkin');
    expect(actionsFor('active', null)).not.toContain('checkin');
  });

  it('本地模式全流程：创建、签到计时、跨时段静默翻篇、统计隔离', () => {
    const s = empty();
    const t0 = at('2026-10-12 09:00');
    const created = mutate(s, '/pursuits', 'POST', { text: '喝水', strength: 'weak', recurrence: waterRule }, t0) as {
      pursuit: { id: string; dueAt: number; version: number };
    };
    expect(created.pursuit.dueAt).toBe(at('2026-10-12 09:45'));

    // 09:50 签到 -> 下一次 10:35
    const checked = mutate(s, `/pursuits/${created.pursuit.id}/followup`, 'POST', {
      action: 'checkin', version: created.pursuit.version,
    }, at('2026-10-12 09:50')) as { pursuit: { dueAt: number; checkinState: { count: number }; version: number } };
    expect(checked.pursuit.checkinState.count).toBe(1);
    expect(checked.pursuit.dueAt).toBe(at('2026-10-12 10:35'));

    // 10:35 未理会一直拖到 12:10 午休 -> tick 静默翻篇到 13:30，不推 nudge
    const res = tick(s, at('2026-10-12 12:10'));
    expect(res.changed).toBe(true);
    expect(res.messages.some((m) => m.t === 'pursuit.nudge')).toBe(false);
    expect(s.pursuits[0].dueAt).toBe(at('2026-10-12 13:30'));

    // 结束打卡计划不计入普通待办完成数
    mutate(s, `/pursuits/${created.pursuit.id}/followup`, 'POST', {
      action: 'done', version: s.pursuits[0].version,
    }, at('2026-10-12 14:00'));
    const stats = query(s, '/stats/me', at('2026-10-12 14:00')) as { completedTotal: number };
    expect(stats.completedTotal).toBe(0);
  });
});
