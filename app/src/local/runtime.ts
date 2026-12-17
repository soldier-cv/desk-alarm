import { decodeBackup, encodeBackup } from './backup';
import { invoke } from '@tauri-apps/api/core';
import type { ServerMessage } from '../../../shared/types';
import { defaultWorkCalendar } from '../../../shared/calendar';
import { syncRemoteHolidays } from '../../../shared/holiday-sync';
import { alarmPlan, nextCheck, tick } from './engine';
import { empty, mutate, query, validated, type State } from './model';

export const MODE_KEY = 'deskalarm.mode';
export function isLocal() {
  return typeof localStorage !== 'undefined' && localStorage.getItem(MODE_KEY) === 'local';
}
let state: State;
let mobile = false;
let report: (s: string) => void = console.warn;
let tail: Promise<unknown> = Promise.resolve();
let stopped = false;
let dirtyPlan = false;
function serialize<T>(op: () => Promise<T>) {
  if (stopped) return Promise.reject<T>(new Error('正在切换模式'));
  const next = tail.then(op);
  tail = next.catch(() => {});
  return next;
}
export function resumeLocal() {
  stopped = false;
}
export async function stopLocal() {
  stopped = true;
  await tail;
}
export async function loadLocal(android: boolean, error: (s: string) => void) {
  const raw = await invoke('local_load');
  state = raw === null ? empty() : validated(raw);
  mobile = android;
  report = error;
  dirtyPlan = android;
  return state.meta.settings;
}
let planRetryAfter = 0;
let planFailCount = 0;
let planWarning = false;
let planStatus: ((failed: boolean) => void) | undefined;

function resetPlanBackoff() {
  planRetryAfter = 0;
  planFailCount = 0;
}

async function updatePlan() {
  if (!mobile || !dirtyPlan) return;
  const now = Date.now();
  if (now < planRetryAfter) return;
  try {
    const result = await invoke<{ recovered?: boolean } | null>('plugin:push|schedule', {
      plan: JSON.stringify(alarmPlan(state, now)),
      silent: state.meta.settings.sound === 'none',
      quietStart: state.meta.settings.quietStartMin,
      quietEnd: state.meta.settings.quietEndMin,
    });
    dirtyPlan = false;
    resetPlanBackoff();
    if (planWarning) planStatus?.(false);
    planWarning = false;
    if (result?.recovered) report('上次后台闹钟设置失败，已重新安排提醒');
  } catch {
    planFailCount += 1;
    const delays = [5000, 30000, 300000];
    const wait = delays[Math.min(planFailCount - 1, delays.length - 1)];
    planRetryAfter = now + wait;
    if (!planWarning) {
      planWarning = true;
      planStatus?.(true);
      report('数据已保存在本机，系统闹钟设置失败。保持应用打开会自动重试');
    }
  }
}
async function commit(next: State) {
  await invoke('local_save', { state: next });
  state = { ...next, revision: next.revision + 1 };
  dirtyPlan = mobile;
  resetPlanBackoff();
  await updatePlan();
}
export async function localRequest<T>(path: string, init: RequestInit): Promise<T> {
  const method = init.method ?? 'GET';
  if (path === '/calendar/sync' && method === 'POST') {
    const body = (init.body ? JSON.parse(String(init.body)) : {}) as { remoteUrl?: string; years?: number[] };
    await tail;
    const cur = state.meta.settings.calendar ?? defaultWorkCalendar();
    const remoteUrl = body.remoteUrl !== undefined ? body.remoteUrl : cur.remoteUrl;
    const res = await syncRemoteHolidays({ remoteUrl, years: body.years });
    if (!res.ok || !res.dataset) {
      return { ok: false, message: res.error ?? '更新节假日失败', settings: structuredClone(state.meta.settings) } as T;
    }
    return serialize(async () => {
      const draft = structuredClone(state);
      const updated = mutate(draft, '/settings', 'PATCH', {
        calendar: {
          ...(draft.meta.settings.calendar ?? defaultWorkCalendar()),
          ...(body.remoteUrl !== undefined ? { remoteUrl: body.remoteUrl } : {}),
          holidayCache: res.dataset,
        },
      }, Date.now()) as { settings: State['meta']['settings'] };
      await commit(draft);
      return {
        ok: true,
        settings: structuredClone(updated.settings),
        years: res.dataset!.years,
        sourceUsed: res.sourceUsed,
      } as T;
    });
  }
  if (method === 'GET') {
    await tail;
    return structuredClone(query(state, path, Date.now())) as T;
  }
  return serialize(async () => {
    const draft = structuredClone(state);
    const result = mutate(draft, path, method, init.body ? JSON.parse(String(init.body)) : null, Date.now());
    await commit(draft);
    return structuredClone(result) as T;
  });
}
export function startLocal(deliver: (m: ServerMessage) => void, onPlanStatus?: (failed: boolean) => void) {
  planStatus = onPlanStatus;
  let running = false,
    resume = true,
    last = Date.now(),
    next = 0,
    revision = -1;
  function run() {
    if (stopped || running || (mobile && document.hidden)) return;
    const at = Date.now();
    if (!resume && (!dirtyPlan || at < planRetryAfter) && state.revision === revision && at >= last && at < next) return;
    running = true;
    void serialize(async () => {
      const now = Date.now();
      const draft = structuredClone(state);
      const result = tick(draft, now, resume || now - last > 65000);
      if (result.changed) await commit(draft);
      else await updatePlan();
      next = nextCheck(state, now);
      revision = state.revision;
      last = now;
      resume = false;
      result.messages.forEach(deliver);
    })
      .catch((e) => report(`本地提醒检查失败：${String(e)}`))
      .finally(() => {
        running = false;
      });
  }
  if (mobile)
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        // 仅在离开前台超过 65 秒后重放 welcome，避免切出 1 秒打断强提醒操作弹窗或重复弹逾期 toast
        if (Date.now() - last > 65000) resume = true;
        dirtyPlan = true;
        resetPlanBackoff();
        run();
      }
    });
  run();
  window.setInterval(run, 1000);
}
export async function backup() {
  await tail;
  return (
    (await invoke<string | null>('local_backup', {
      data: encodeBackup(state),
    })) !== null
  );
}
export async function restore(confirm: (count: number, version: number) => Promise<boolean>) {
  const raw = await invoke<string | null>('local_backup', { data: null });
  if (raw === null) return;
  const { state: next, version } = decodeBackup(raw);
  if (!(await confirm(next.pursuits.length, version))) return;
  await serialize(async () => {
    next.revision = state.revision;
    await commit(next);
  });
  if (!mobile) {
    await Promise.allSettled([invoke('hide_takeover'), invoke('hide_capture')]);
  }
  location.reload();
}
