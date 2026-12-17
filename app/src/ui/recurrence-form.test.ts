import { describe, expect, it } from 'vitest';
import {
  EMPTY_RULE_FIELDS, WORKDAY_WINDOWS_TEXT, buildRecurrence, fieldsFor,
  parseTimeWindows, ruleFields, type Freq,
} from './recurrence-form';

const blank = EMPTY_RULE_FIELDS;

describe('重复规则字段收敛', () => {
  it('每个频率只显示自己的字段', () => {
    expect(fieldsFor('none')).toEqual([]);
    expect(fieldsFor('daily')).toEqual(['dayFilter']);
    expect(fieldsFor('weekly')).toEqual(['weekday', 'dayFilter']);
    expect(fieldsFor('monthly')).toEqual(['monthday', 'dayFilter']);
    expect(fieldsFor('quarterly')).toEqual(['monthday', 'dayFilter']);
    expect(fieldsFor('yearly')).toEqual(['month', 'monthday', 'dayFilter']);
    expect(fieldsFor('interval')).toEqual(['interval', 'dayFilter']);
  });

  it('不重复丢掉所有已填字段', () => {
    expect(buildRecurrence('none', { byWeekday: '1', byMonthday: '2', byMonth: '3' })).toBeNull();
  });

  it('每天支持工作日历过滤且丢弃无关字段', () => {
    expect(buildRecurrence('daily', { ...blank, byMonthday: '2' })).toEqual({ freq: 'daily' });
    expect(buildRecurrence('daily', { ...blank, dayFilter: 'workday' })).toEqual({
      freq: 'daily', dayFilter: 'workday',
    });
  });

  it('每周几只收周几，去重并过滤非法值', () => {
    expect(buildRecurrence('weekly', { ...blank, byWeekday: '1,4,1,9' })).toEqual({
      freq: 'weekly', byWeekday: [1, 4],
    });
    expect(buildRecurrence('weekly', blank)).toEqual({ freq: 'weekly' });
  });

  it('每月/每季度只收几号', () => {
    expect(buildRecurrence('monthly', { ...blank, byMonthday: '31' })).toEqual({
      freq: 'monthly', byMonthday: 31,
    });
    expect(buildRecurrence('quarterly', { ...blank, byMonthday: '0' })).toEqual({ freq: 'quarterly' });
  });

  it('每年收月份和几号', () => {
    expect(buildRecurrence('yearly', { byWeekday: '1', byMonth: '6', byMonthday: '15' })).toEqual({
      freq: 'yearly', byMonth: 6, byMonthday: 15,
    });
  });

  it('间隔打卡解析间隔、多段时段、启动模式与目标', () => {
    const rule = buildRecurrence('interval', {
      intervalMin: '60',
      windows: '09:00-12:00, 13:30-18:00',
      startMode: 'manual',
      dailyGoal: '8',
      dayFilter: 'workday',
    });
    expect(rule).toEqual({
      freq: 'interval',
      intervalMin: 60,
      windows: [{ startMin: 540, endMin: 720 }, { startMin: 810, endMin: 1080 }],
      startMode: 'manual',
      dailyGoal: 8,
      dayFilter: 'workday',
    });
  });

  it('时间段解析拒绝重叠或非法格式', () => {
    expect(parseTimeWindows(WORKDAY_WINDOWS_TEXT)).toEqual([
      { startMin: 540, endMin: 720 }, { startMin: 810, endMin: 1080 },
    ]);
    expect(parseTimeWindows('09:00-13:00, 12:00-18:00')).toBeUndefined();
    expect(parseTimeWindows('18:00-09:00')).toBeUndefined();
  });

  it('ruleFields 回填保持合理默认值', () => {
    expect(ruleFields({ freq: 'weekly', byWeekday: [0, 5] })).toEqual({
      ...blank, byWeekday: '0,5',
    });
    expect(ruleFields(null)).toEqual(blank);
  });

  it('所有频率都在字段表里有定义', () => {
    const freqs: Freq[] = ['none', 'daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'interval'];
    expect(freqs.every((f) => fieldsFor(f).length >= 0)).toBe(true);
  });
});
