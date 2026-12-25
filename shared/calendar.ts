import type {
  CalendarDayOverride, DayFilter, HolidayDataset, WorkCalendarConfig,
} from './types.js';
import { BUILTIN_CN_HOLIDAYS } from './holidays-cn.js';

export const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface ResolvedDay {
  day: string;
  isWorkday: boolean;
  source: 'override' | 'holiday' | 'alternate' | 'weekly';
  label?: string;
}

export function defaultWorkCalendar(): WorkCalendarConfig {
  return {
    workWeekdays: [1, 2, 3, 4, 5],
    useHolidays: true,
    region: 'CN',
    overrides: {},
    holidayCache: null,
  };
}

export function dayKeyOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function parseDayKey(key: string): Date | null {
  if (!DAY_KEY_RE.test(key)) return null;
  const [y, m, d] = key.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return dt;
}

export function addDaysKey(key: string, delta: number): string {
  const dt = parseDayKey(key);
  if (!dt) return key;
  dt.setDate(dt.getDate() + delta);
  return dayKeyOf(dt.getTime());
}

export function normalizeWorkCalendar(raw?: Partial<WorkCalendarConfig> | null): WorkCalendarConfig {
  const base = defaultWorkCalendar();
  if (!raw || typeof raw !== 'object') return base;
  const workWeekdays = Array.isArray(raw.workWeekdays)
    ? [...new Set(raw.workWeekdays.filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort((a, b) => a - b)
    : base.workWeekdays;
  const overrides: Record<string, CalendarDayOverride> = {};
  if (raw.overrides && typeof raw.overrides === 'object') {
    for (const [k, v] of Object.entries(raw.overrides)) {
      if (!parseDayKey(k) || !v || typeof v !== 'object') continue;
      if (v.kind !== 'workday' && v.kind !== 'off') continue;
      const note = typeof v.note === 'string' && v.note.trim() ? v.note.trim().slice(0, 40) : undefined;
      overrides[k] = note ? { kind: v.kind, note } : { kind: v.kind };
    }
  }
  const alt = raw.alternateWeek;
  const alternateWeek = alt && typeof alt === 'object' && typeof alt.anchorWorkSaturday === 'string' && parseDayKey(alt.anchorWorkSaturday)
    ? { enabled: Boolean(alt.enabled), anchorWorkSaturday: alt.anchorWorkSaturday }
    : undefined;
  const remoteUrl = typeof raw.remoteUrl === 'string' && raw.remoteUrl.trim()
    ? raw.remoteUrl.trim().slice(0, 500)
    : undefined;
  const region = raw.region === 'none' ? 'none' : 'CN';
  const holidayCache = normalizeHolidayDataset(raw.holidayCache);
  return {
    workWeekdays,
    ...(alternateWeek ? { alternateWeek } : {}),
    useHolidays: typeof raw.useHolidays === 'boolean' ? raw.useHolidays : true,
    region,
    ...(remoteUrl ? { remoteUrl } : {}),
    overrides,
    holidayCache,
  };
}

export function normalizeHolidayDataset(raw: unknown): HolidayDataset | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<HolidayDataset>;
  if (!r.days || typeof r.days !== 'object') return null;
  const days: HolidayDataset['days'] = {};
  const yearSet = new Set<number>();
  if (Array.isArray(r.years)) {
    for (const y of r.years) if (Number.isInteger(y) && y >= 2000 && y <= 2100) yearSet.add(y);
  }
  for (const [k, v] of Object.entries(r.days)) {
    if (!parseDayKey(k) || !v || typeof v !== 'object') continue;
    if (v.kind !== 'workday' && v.kind !== 'off') continue;
    const name = typeof v.name === 'string' && v.name.trim() ? v.name.trim().slice(0, 40) : undefined;
    days[k] = name ? { kind: v.kind, name } : { kind: v.kind };
    yearSet.add(Number(k.slice(0, 4)));
  }
  return {
    region: typeof r.region === 'string' && r.region ? r.region : 'CN',
    version: typeof r.version === 'string' && r.version ? r.version : 'custom',
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : Date.now(),
    source: r.source === 'builtin' ? 'builtin' : 'remote',
    years: [...yearSet].sort((a, b) => a - b),
    days,
  };
}

export function coveredHolidayYears(config?: WorkCalendarConfig | null): number[] {
  const c = normalizeWorkCalendar(config);
  if (!c.useHolidays || c.region === 'none') return [];
  const set = new Set<number>(BUILTIN_CN_HOLIDAYS.years);
  for (const y of c.holidayCache?.years ?? []) set.add(y);
  return [...set].sort((a, b) => a - b);
}

function holidayEntryOf(dayKey: string, config: WorkCalendarConfig) {
  if (!config.useHolidays || config.region === 'none') return undefined;
  return config.holidayCache?.days[dayKey] ?? BUILTIN_CN_HOLIDAYS.days[dayKey];
}

function isAlternateWorkSaturday(dt: Date, anchorKey: string): boolean {
  if (dt.getDay() !== 6) return false;
  const anchor = parseDayKey(anchorKey);
  if (!anchor) return false;
  // 按本地正午算整日差，避免夏令时或跨时区误差
  const aUtc = Date.UTC(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  const bUtc = Date.UTC(dt.getFullYear(), dt.getMonth(), dt.getDate());
  const diffDays = Math.round((bUtc - aUtc) / 86_400_000);
  const diffWeeks = Math.floor(diffDays / 7);
  return ((diffWeeks % 2) + 2) % 2 === 0;
}

/** 三层优先级：用户覆写 > 法定节假日与调休 > 大小周 > 基础周规律 */
export function resolveCalendarDay(dayKey: string, rawConfig?: WorkCalendarConfig | null): ResolvedDay {
  const config = normalizeWorkCalendar(rawConfig);
  const dt = parseDayKey(dayKey);
  if (!dt) return { day: dayKey, isWorkday: true, source: 'weekly' };

  const ov = config.overrides[dayKey];
  if (ov) {
    return {
      day: dayKey,
      isWorkday: ov.kind === 'workday',
      source: 'override',
      label: ov.note ?? (ov.kind === 'workday' ? '自定义上班' : '自定义休息'),
    };
  }

  const hol = holidayEntryOf(dayKey, config);
  if (hol) {
    return {
      day: dayKey,
      isWorkday: hol.kind === 'workday',
      source: 'holiday',
      label: hol.name ?? (hol.kind === 'workday' ? '调休补班' : '法定节假日'),
    };
  }

  if (config.alternateWeek?.enabled && dt.getDay() === 6) {
    const work = isAlternateWorkSaturday(dt, config.alternateWeek.anchorWorkSaturday);
    return { day: dayKey, isWorkday: work, source: 'alternate', label: work ? '大周上班' : '小周休息' };
  }

  const work = config.workWeekdays.includes(dt.getDay());
  return { day: dayKey, isWorkday: work, source: 'weekly' };
}

export function isWorkday(dayKey: string, config?: WorkCalendarConfig | null): boolean {
  return resolveCalendarDay(dayKey, config).isWorkday;
}

/** 从给定时刻的下一天开始找下一个工作日，保留原时分秒 */
export function nextWorkdayAt(ms: number, config?: WorkCalendarConfig | null): number | null {
  const d = new Date(ms);
  for (let i = 0; i < 60; i++) {
    d.setDate(d.getDate() + 1);
    if (isWorkday(dayKeyOf(d.getTime()), config)) return d.getTime();
  }
  return null;
}

export function matchesDayFilter(
  dayKey: string, filter: DayFilter | undefined, config?: WorkCalendarConfig | null,
): boolean {
  if (!filter || filter === 'all') return true;
  const work = isWorkday(dayKey, config);
  return filter === 'workday' ? work : !work;
}

/** 解析用户手写覆写规则：支持单日、区间、中英文关键字，返回错误行号 */
export function parseOverrideText(raw: string): {
  overrides: Record<string, CalendarDayOverride>;
  errors: Array<{ line: number; text: string; message: string }>;
} {
  const overrides: Record<string, CalendarDayOverride> = {};
  const errors: Array<{ line: number; text: string; message: string }> = [];
  const lines = raw.split(/\r?\n/);

  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) return;
    const parts = line.split(/\s+/);
    if (parts.length < 2) {
      errors.push({ line: idx + 1, text: line, message: '格式应为「YYYY-MM-DD off/on 备注」' });
      return;
    }
    const [dateSpec, kindRaw, ...noteParts] = parts;
    const k = kindRaw.toLowerCase();
    let kind: 'workday' | 'off' | null = null;
    if (['off', 'rest', 'holiday', '休', '放假', '请假', '休息'].includes(k)) kind = 'off';
    else if (['on', 'work', 'workday', '班', '上班', '补班', '加班', '工作日'].includes(k)) kind = 'workday';
    if (!kind) {
      errors.push({ line: idx + 1, text: line, message: `无法识别状态「${kindRaw}」，请用 on/off 或 班/休` });
      return;
    }
    const note = noteParts.join(' ').trim().slice(0, 40) || undefined;
    const range = dateSpec.split(/\.\.|~/);
    if (range.length === 1) {
      if (!parseDayKey(range[0])) {
        errors.push({ line: idx + 1, text: line, message: `日期「${range[0]}」不合法` });
        return;
      }
      overrides[range[0]] = note ? { kind, note } : { kind };
    } else if (range.length === 2) {
      const a = parseDayKey(range[0]);
      const b = parseDayKey(range[1]);
      if (!a || !b || a.getTime() > b.getTime()) {
        errors.push({ line: idx + 1, text: line, message: `日期区间「${dateSpec}」不合法` });
        return;
      }
      const span = Math.round((b.getTime() - a.getTime()) / 86_400_000);
      if (span > 366) {
        errors.push({ line: idx + 1, text: line, message: '单行区间不能超过 366 天' });
        return;
      }
      const cur = new Date(a);
      while (cur.getTime() <= b.getTime()) {
        const key = dayKeyOf(cur.getTime());
        overrides[key] = note ? { kind, note } : { kind };
        cur.setDate(cur.getDate() + 1);
      }
    } else {
      errors.push({ line: idx + 1, text: line, message: `日期格式「${dateSpec}」不合法` });
    }
  });
  return { overrides, errors };
}

/** 将覆写字典格式化为可读文本，相邻同类型同备注日期自动合并成区间 */
export function formatOverrideText(overrides: Record<string, CalendarDayOverride>): string {
  const keys = Object.keys(overrides).filter((k) => parseDayKey(k)).sort();
  if (!keys.length) return '';
  const lines: string[] = [];
  let start = keys[0];
  let prev = keys[0];
  let cur = overrides[keys[0]];

  const flush = () => {
    const tag = cur.kind === 'workday' ? 'on' : 'off';
    const spec = start === prev ? start : `${start}..${prev}`;
    lines.push(cur.note ? `${spec} ${tag} ${cur.note}` : `${spec} ${tag}`);
  };

  for (let i = 1; i < keys.length; i++) {
    const k = keys[i];
    const next = overrides[k];
    if (addDaysKey(prev, 1) === k && next.kind === cur.kind && (next.note ?? '') === (cur.note ?? '')) {
      prev = k;
    } else {
      flush();
      start = prev = k;
      cur = next;
    }
  }
  flush();
  return lines.join('\n');
}

/** 解析远程节假日响应：兼容 holiday-cn JSON、聚合 JSON 与自定义文本 */
export function parseRemoteHolidays(rawText: string, fallbackYear?: number): HolidayDataset | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const json = JSON.parse(trimmed) as Record<string, unknown>;
      // holiday-cn 标准格式：{ year: 2027, days: [{ name, date, isOffDay }] }
      if (Array.isArray(json.days)) {
        const days: HolidayDataset['days'] = {};
        const years = new Set<number>();
        if (typeof json.year === 'number' && Number.isInteger(json.year)) years.add(json.year);
        for (const item of json.days as Array<{ date?: unknown; name?: unknown; isOffDay?: unknown }>) {
          if (!item || typeof item.date !== 'string' || !parseDayKey(item.date)) continue;
          const kind = item.isOffDay ? 'off' : 'workday';
          const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 40) : undefined;
          days[item.date] = name ? { kind, name } : { kind };
          years.add(Number(item.date.slice(0, 4)));
        }
        if (!years.size && fallbackYear) years.add(fallbackYear);
        return {
          region: 'CN',
          version: `remote-${[...years].sort().join('-')}`,
          updatedAt: Date.now(),
          source: 'remote',
          years: [...years].sort((a, b) => a - b),
          days,
        };
      }
      // 聚合格式：{ years, days: { "YYYY-MM-DD": { kind, name } } }
      return normalizeHolidayDataset({ ...json, source: 'remote', updatedAt: Date.now() });
    } catch {
      return null;
    }
  }
  // 纯文本兜底：直接复用自定义覆写语法
  const { overrides } = parseOverrideText(trimmed);
  const entries = Object.entries(overrides);
  if (!entries.length) return null;
  const days: HolidayDataset['days'] = {};
  const years = new Set<number>();
  for (const [k, v] of entries) {
    days[k] = v.note ? { kind: v.kind, name: v.note } : { kind: v.kind };
    years.add(Number(k.slice(0, 4)));
  }
  return {
    region: 'CN',
    version: `text-${[...years].sort().join('-')}`,
    updatedAt: Date.now(),
    source: 'remote',
    years: [...years].sort((a, b) => a - b),
    days,
  };
}

export function mergeHolidayDatasets(parts: HolidayDataset[]): HolidayDataset | null {
  if (!parts.length) return null;
  const days: HolidayDataset['days'] = {};
  const years = new Set<number>();
  for (const p of parts) {
    for (const y of p.years) years.add(y);
    for (const [k, v] of Object.entries(p.days)) {
      days[k] = v;
      years.add(Number(k.slice(0, 4)));
    }
  }
  const sortedYears = [...years].sort((a, b) => a - b);
  return {
    region: 'CN',
    version: `remote-${sortedYears.join('-')}`,
    updatedAt: Date.now(),
    source: 'remote',
    years: sortedYears,
    days,
  };
}
