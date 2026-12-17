import type { HolidayDataset } from './types.js';
import { mergeHolidayDatasets, parseRemoteHolidays } from './calendar.js';
import { defaultHolidaySources } from './holidays-cn.js';

export interface HolidaySyncResult {
  ok: boolean;
  dataset?: HolidayDataset;
  sourceUsed?: string;
  error?: string;
}

async function fetchText(url: string, timeoutMs = 10_000): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json, text/plain, */*' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function validHttpUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

export async function syncRemoteHolidays(opts?: {
  remoteUrl?: string;
  years?: number[];
  nowMs?: number;
}): Promise<HolidaySyncResult> {
  const nowYear = new Date(opts?.nowMs ?? Date.now()).getFullYear();
  if (opts?.remoteUrl?.trim()) {
    const url = validHttpUrl(opts.remoteUrl);
    if (!url) return { ok: false, error: '订阅地址必须是 http:// 或 https:// 开头' };
    try {
      const text = await fetchText(url);
      const parsed = parseRemoteHolidays(text, nowYear);
      if (!parsed || !Object.keys(parsed.days).length) {
        return { ok: false, error: '返回内容无法解析为节假日数据' };
      }
      return { ok: true, dataset: parsed, sourceUsed: url };
    } catch (err) {
      return { ok: false, error: `拉取失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  const targetYears = opts?.years?.length ? opts.years : [nowYear, nowYear + 1];
  const parts: HolidayDataset[] = [];
  let lastError = '所有节假日源均不可用';
  let sourceUsed = '';

  for (const year of targetYears) {
    for (const url of defaultHolidaySources(year)) {
      try {
        const text = await fetchText(url);
        const parsed = parseRemoteHolidays(text, year);
        if (parsed && Object.keys(parsed.days).length > 0) {
          parts.push(parsed);
          sourceUsed = url;
          break;
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  const merged = mergeHolidayDatasets(parts);
  if (!merged) return { ok: false, error: `未能获取节假日数据（${lastError}）` };
  return { ok: true, dataset: merged, sourceUsed };
}
