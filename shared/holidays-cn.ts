import type { HolidayDataset } from './types.js';

type HolidayEntry = readonly [string, 'off' | 'workday', string];

function expandRange(start: string, end: string, name: string): HolidayEntry[] {
  const [sy, sm, sd] = start.split('-').map(Number);
  const [ey, em, ed] = end.split('-').map(Number);
  const cur = new Date(sy, sm - 1, sd);
  const last = new Date(ey, em - 1, ed);
  const out: HolidayEntry[] = [];
  while (cur.getTime() <= last.getTime()) {
    const key = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}-${String(cur.getDate()).padStart(2, '0')}`;
    out.push([key, 'off', name]);
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

// 数据来源：国务院办公厅 2025、2026 年部分节假日安排通知
const CN_ENTRIES: HolidayEntry[] = [
  ['2025-01-01', 'off', '元旦'],
  ['2025-01-26', 'workday', '春节调休'],
  ...expandRange('2025-01-28', '2025-02-04', '春节'),
  ['2025-02-08', 'workday', '春节调休'],
  ...expandRange('2025-04-04', '2025-04-06', '清明节'),
  ['2025-04-27', 'workday', '劳动节调休'],
  ...expandRange('2025-05-01', '2025-05-05', '劳动节'),
  ...expandRange('2025-05-31', '2025-06-02', '端午节'),
  ['2025-09-28', 'workday', '国庆节调休'],
  ...expandRange('2025-10-01', '2025-10-08', '国庆中秋'),
  ['2025-10-11', 'workday', '国庆节调休'],

  ...expandRange('2026-01-01', '2026-01-03', '元旦'),
  ['2026-01-04', 'workday', '元旦调休'],
  ['2026-02-14', 'workday', '春节调休'],
  ...expandRange('2026-02-15', '2026-02-23', '春节'),
  ['2026-02-28', 'workday', '春节调休'],
  ...expandRange('2026-04-04', '2026-04-06', '清明节'),
  ...expandRange('2026-05-01', '2026-05-05', '劳动节'),
  ['2026-05-09', 'workday', '劳动节调休'],
  ...expandRange('2026-06-19', '2026-06-21', '端午节'),
  ...expandRange('2026-09-20', '2026-09-20', '国庆节调休').map(([d, , n]) => [d, 'workday', n] as const),
  ...expandRange('2026-09-25', '2026-09-27', '中秋节'),
  ...expandRange('2026-10-01', '2026-10-07', '国庆节'),
  ['2026-10-10', 'workday', '国庆节调休'],
];

const days: HolidayDataset['days'] = {};
for (const [day, kind, name] of CN_ENTRIES) days[day] = { kind, name };

export const BUILTIN_CN_HOLIDAYS: HolidayDataset = {
  region: 'CN',
  version: 'builtin-2025-2026',
  updatedAt: Date.UTC(2026, 0, 1),
  source: 'builtin',
  years: [2025, 2026],
  days,
};

// 镜像优先、GitHub 降级，与客户端更新保持一致的静态托管思路
export function defaultHolidaySources(year: number): string[] {
  return [
    `https://fastly.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
    `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
    `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`,
  ];
}
