import { describe, expect, it } from 'vitest';
import { parseInput, staleLabel } from './api';

const now = new Date(2026, 10, 27, 10, 0, 0).getTime();
const clockOf = (ts: number | null) => {
  if (ts === null) return null;
  const d = new Date(ts);
  return { day: d.getDate(), hour: d.getHours(), minute: d.getMinutes() };
};

describe('中文时间点解析', () => {
  it('下午 / 晚上按 12 小时制换算，过点则顺延一天', () => {
    expect(clockOf(parseInput('下午5点测试', now).remindAt)).toMatchObject({ hour: 17, minute: 0 });
    expect(clockOf(parseInput('下午5:30测试', now).remindAt)).toMatchObject({ hour: 17, minute: 30 });
    expect(clockOf(parseInput('晚上8点交材料', now).remindAt)).toMatchObject({ hour: 20, minute: 0 });
    expect(clockOf(parseInput('上午9点开会', now).remindAt)).toMatchObject({ day: 28, hour: 9 });
  });

  it('日期词叠加时段照常识别', () => {
    expect(clockOf(parseInput('明天下午5点开会', now).remindAt)).toMatchObject({ day: 28, hour: 17 });
    expect(clockOf(parseInput('后天上午10点复盘', now).remindAt)).toMatchObject({ day: 29, hour: 10 });
  });

  it('半小时写法的分钟数也能识别', () => {
    expect(clockOf(parseInput('下午5点半见', now).remindAt)).toMatchObject({ hour: 17, minute: 30 });
  });

  it('原有相对时长与日期格式不受影响', () => {
    expect(clockOf(parseInput('半小时后喝水', now).remindAt)).toMatchObject({ hour: 10, minute: 30 });
    expect(clockOf(parseInput('明天15:00交周报', now).remindAt)).toMatchObject({ day: 28, hour: 15 });
    expect(parseInput('随手记一条', now).remindAt).toBeNull();
  });

  it('本周 / 下周与星期词带时段照常识别', () => {
    expect(clockOf(parseInput('本周五下午3点评审', now).remindAt)).toMatchObject({ day: 4, hour: 15 });
    expect(clockOf(parseInput('本周5下午3点评审', now).remindAt)).toMatchObject({ day: 4, hour: 15 });
    expect(clockOf(parseInput('下周五上午9点交付', now).remindAt)).toMatchObject({ day: 11, hour: 9 });
    expect(clockOf(parseInput('星期五晚上8点聚餐', now).remindAt)).toMatchObject({ day: 4, hour: 20 });
    expect(clockOf(parseInput('周7晚上8点休息', now).remindAt)).toMatchObject({ day: 29, hour: 20 });
  });

  it('只说日期不说时间时按次日上午 9 点识别', () => {
    expect(clockOf(parseInput('本周五要完成一个游戏的小程序上线', now).remindAt)).toMatchObject({ day: 4, hour: 9 });
    expect(clockOf(parseInput('本周5要完成一个游戏的小程序上线', now).remindAt)).toMatchObject({ day: 4, hour: 9 });
    expect(clockOf(parseInput('下周五交付', now).remindAt)).toMatchObject({ day: 11, hour: 9 });
    expect(clockOf(parseInput('明天交周报', now).remindAt)).toMatchObject({ day: 28, hour: 9 });
    expect(clockOf(parseInput('后天复盘', now).remindAt)).toMatchObject({ day: 29, hour: 9 });
    expect(clockOf(parseInput('周五上线', now).remindAt)).toMatchObject({ day: 4, hour: 9 });
  });

  it('周末 / 月底 / 月初与 N 天后识别', () => {
    expect(clockOf(parseInput('周末休息', now).remindAt)).toMatchObject({ day: 28, hour: 9 });
    expect(clockOf(parseInput('月底结算', now).remindAt)).toMatchObject({ day: 30, hour: 9 });
    expect(clockOf(parseInput('下个月初对账', now).remindAt)).toMatchObject({ day: 1, hour: 9 });
    expect(clockOf(parseInput('3天后复检', now).remindAt)).toMatchObject({ day: 30, hour: 9 });
    expect(clockOf(parseInput('2周后复盘', now).remindAt)).toMatchObject({ day: 11, hour: 9 });
    expect(clockOf(parseInput('1个月后归档', now).remindAt)).toMatchObject({ day: 27, hour: 9 });
  });

  it('今晚 / 明早 / 礼拜X 等口语说法', () => {
    expect(clockOf(parseInput('今晚8点开会', now).remindAt)).toMatchObject({ day: 27, hour: 20 });
    expect(clockOf(parseInput('明早9点出发', now).remindAt)).toMatchObject({ day: 28, hour: 9 });
    expect(clockOf(parseInput('礼拜五下午3点交付', now).remindAt)).toMatchObject({ day: 4, hour: 15 });
    expect(clockOf(parseInput('11月28号交周报', now).remindAt)).toMatchObject({ day: 28, hour: 9 });
  });

  it('中文数字钟点与刻钟写法', () => {
    expect(clockOf(parseInput('下午三点开会', now).remindAt)).toMatchObject({ hour: 15 });
    expect(clockOf(parseInput('下午五点一刻见', now).remindAt)).toMatchObject({ hour: 17, minute: 15 });
    expect(clockOf(parseInput('晚上十点半休息', now).remindAt)).toMatchObject({ hour: 22, minute: 30 });
  });

  it('时段词换算边界（早上/夜里/中午 12 点、夜里三点、已是 24 小时制）', () => {
    expect(clockOf(parseInput('早上12点吃饭', now).remindAt)).toMatchObject({ hour: 0 });
    expect(clockOf(parseInput('凌晨12点睡觉', now).remindAt)).toMatchObject({ hour: 0 });
    expect(clockOf(parseInput('夜里12点睡觉', now).remindAt)).toMatchObject({ hour: 0 });
    expect(clockOf(parseInput('夜里3点翻身', now).remindAt)).toMatchObject({ hour: 3 });
    expect(clockOf(parseInput('中午12点吃饭', now).remindAt)).toMatchObject({ hour: 12 });
    expect(clockOf(parseInput('下午12点吃饭', now).remindAt)).toMatchObject({ hour: 12 });
    expect(clockOf(parseInput('晚上12点睡觉', now).remindAt)).toMatchObject({ hour: 0 });
    expect(clockOf(parseInput('晚上23点见', now).remindAt)).toMatchObject({ hour: 23 });
    expect(clockOf(parseInput('黄昏六点散步', now).remindAt)).toMatchObject({ hour: 18 });
  });

  it('只说时段不说钟点按该时段默认值', () => {
    expect(clockOf(parseInput('下午再说', now).remindAt)).toMatchObject({ day: 27, hour: 15 });
    expect(clockOf(parseInput('明天晚上', now).remindAt)).toMatchObject({ day: 28, hour: 20 });
    expect(clockOf(parseInput('周五晚上复盘', now).remindAt)).toMatchObject({ day: 4, hour: 20 });
  });
});

describe('活跃标签', () => {
  const at = (msAgo: number) => ({ lastActivityAt: now - msAgo }) as Parameters<typeof staleLabel>[0];

  it('短时间活跃显示更新而不是跟进，避免与空的跟进历史矛盾', () => {
    expect(staleLabel(at(10_000), now)).toBe('刚刚更新');
    expect(staleLabel(at(5 * 60_000), now)).toBe('5 分钟前更新');
  });

  it('超过一小时仍显示停滞时长', () => {
    expect(staleLabel(at(3 * 3_600_000), now)).toBe('停滞 3 小时');
    expect(staleLabel(at(2 * 86_400_000), now)).toBe('停滞 2 天');
  });
});
