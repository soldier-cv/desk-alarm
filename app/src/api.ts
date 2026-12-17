import { isLocal, localRequest } from './local/runtime';
import { Conflict } from './local/model';
import { invoke } from '@tauri-apps/api/core';
import type {
  AddStepRequest, AgentScope, AgentToken, CalendarDayOverride, CheckinState, CreatePursuitRequest,
  DayFilter, Device, Followup, FollowupAction, FollowupRequest, FocusResult, HolidayDataset,
  Importance, LoginResponse, MyStats, NudgeLevel, Overview, Pursuit, PursuitStatus, RecurrenceRule,
  Role, ServerMessage, Settings, Step, StepEdit, StepState, TimeWindow, UpdatePursuitRequest,
  UpdateStepRequest, User, WorkCalendarConfig,
} from '../../shared/types';
import { isCheckinPursuit, isCheckinRule, startAtOf } from '../../shared/types';
import { defaultWorkCalendar, normalizeWorkCalendar } from '../../shared/calendar';
import { checkinCountToday, DEFAULT_INTERVAL_MIN, DEFAULT_INTERVAL_WINDOWS } from '../../shared/policy';
import { applyPeriod } from './time-period';

export type {
  AddStepRequest, AgentScope, AgentToken, CalendarDayOverride, CheckinState, ClientMessage,
  Commitment, CreatePursuitRequest, DayFilter, Device, EntryKind, Followup, FollowupAction,
  FollowupPrompt, FollowupRequest, FocusItem, FocusResult, HolidayDataset, Importance, LoginResponse,
  MyStats, Nudge, NudgeChannel, NudgeLevel, Overview, Platform, Pursuit, PursuitContext,
  PursuitStatus, ReminderStrength, RecurrenceRule, Role, ServerMessage, Settings, StartLead, Step,
  StepEdit, StepState, TimeWindow, TransportName, UpdatePursuitRequest, UpdateStepRequest, User,
  WorkCalendarConfig,
} from '../../shared/types';

export {
  importanceForStrength, isCheckinPursuit, isCheckinRule, levelForStrength,
  strengthOfImportance, strengthOfLevel, startAtOf,
} from '../../shared/types';
export { checkinCountToday, DEFAULT_INTERVAL_MIN, DEFAULT_INTERVAL_WINDOWS } from '../../shared/policy';

export type PursuitView = 'today' | 'plan' | 'todo' | 'done' | 'archived';
export type Urgency = 'none' | 'soon' | 'close' | 'due' | 'over';

export interface PursuitGroup {
  title: string;
  hot?: boolean;
  items: Pursuit[];
}

export interface CountsResult {
  counts: Partial<Record<PursuitStatus, number>>;
  pendingFollowup: number;
  /** 所有未完成（inbox + active + paused） */
  todo: number;
  /** 未完成且今天到期或已逾期 */
  today: number;
  /** 明天起未来 7 天内到期 */
  week: number;
  /** 未完成但没设截止 */
  undated: number;
  /** 未来最近一个截止节点 */
  nextDueAt: number | null;
}

export function countsOf(pursuits: Pursuit[]): CountsResult {
  const counts: Partial<Record<PursuitStatus, number>> = {};
  const end = new Date(serverNow());
  end.setHours(23, 59, 59, 999);
  const weekEnd = end.getTime() + 7 * 86_400_000;
  let todo = 0;
  let today = 0;
  let week = 0;
  let undated = 0;
  let nextDueAt: number | null = null;
  for (const p of pursuits) {
    counts[p.status] = (counts[p.status] ?? 0) + 1;
    if (p.status === 'done' || p.status === 'archived') continue;
    todo++;
    if (isCheckinPursuit(p)) continue;
    if (p.dueAt === null) { undated++; continue; }
    if (p.dueAt <= end.getTime()) today++;
    else {
      if (p.dueAt <= weekEnd) week++;
      if (nextDueAt === null || p.dueAt < nextDueAt) nextDueAt = p.dueAt;
    }
  }
  return { counts, pendingFollowup: 0, todo, today, week, undated, nextDueAt };
}

/** 今日页顶部「日常打卡」条带成员：活跃的签到间隔任务，到点待签优先 */
export function checkinStrip(list: Pursuit[], now = serverNow()): Pursuit[] {
  return list
    .filter((p) => p.status === 'active' && isCheckinPursuit(p))
    .sort((a, b) => {
      const aDue = a.dueAt !== null && a.dueAt <= now ? 0 : 1;
      const bDue = b.dueAt !== null && b.dueAt <= now ? 0 : 1;
      if (aDue !== bDue) return aDue - bDue;
      return (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || a.createdAt - b.createdAt;
    });
}

export interface AdvanceStrip {
  shown: Pursuit[];
  more: number;
  all: number;
  ids: Set<string>;
}

/** 今日页底部「在推进」索引条带的唯一成员谓词 */
export function advanceStrip(list: Pursuit[], now = serverNow()): AdvanceStrip {
  const end = new Date(now);
  end.setHours(23, 59, 59, 999);
  const members = list
    .filter((p) => p.status !== 'done' && p.status !== 'archived' && !isCheckinPursuit(p) &&
      startAtOf(p) <= now && (p.dueAt === null || p.dueAt > end.getTime()))
    .sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity));
  return {
    shown: members.slice(0, 3),
    more: Math.max(0, members.length - 3),
    all: members.length,
    ids: new Set(members.map((p) => p.id)),
  };
}

/** 条带与计划页统一的到期文案；禁止裸写「还剩 N 天」 */
export function advanceDueLabel(p: Pursuit, now = serverNow()): string {
  if (p.dueAt === null) return '未设截止';
  if (p.dueAt <= now) return `逾期 ${lateBy(p.dueAt)}`;
  const days = Math.ceil((p.dueAt - now) / 86_400_000);
  return `到期 ${dayLabel(p.dueAt)} ${hhmm(p.dueAt)}（还有 ${days} 天）`;
}

export function filterForView(
  list: Pursuit[], view: PursuitView, now = serverNow(),
): Pursuit[] {
  if (view === 'today') {
    const end = new Date(now);
    end.setHours(23, 59, 59, 999);
    return list.filter((p) =>
      p.status !== 'done' && p.status !== 'archived' && !isCheckinPursuit(p) &&
      p.dueAt !== null && p.dueAt <= end.getTime());
  }
  if (view === 'plan' || view === 'todo') {
    return list.filter((p) => p.status !== 'done' && p.status !== 'archived');
  }
  return list.filter((p) => p.status === view);
}

/** 今日与计划的时间分组；周界按本地日历周（周日起算） */
export function groupForView(
  list: Pursuit[], view: 'today' | 'plan', now = serverNow(),
): PursuitGroup[] {
  const endToday = new Date(now);
  endToday.setHours(23, 59, 59, 999);
  const tomorrowEnd = endToday.getTime() + 86_400_000;
  const sunday = new Date(endToday);
  sunday.setDate(sunday.getDate() + ((7 - sunday.getDay()) % 7));
  sunday.setHours(23, 59, 59, 999);
  const nextSunday = sunday.getTime() + 7 * 86_400_000;

  const over: Pursuit[] = [];
  const today: Pursuit[] = [];
  const tomorrow: Pursuit[] = [];
  const week: Pursuit[] = [];
  const nextWeek: Pursuit[] = [];
  const later: Pursuit[] = [];
  const undated: Pursuit[] = [];

  for (const p of list) {
    if (p.dueAt === null) { undated.push(p); continue; }
    if (p.dueAt <= now) over.push(p);
    else if (p.dueAt <= endToday.getTime()) today.push(p);
    else if (p.dueAt <= tomorrowEnd) tomorrow.push(p);
    else if (view === 'plan' && p.dueAt <= sunday.getTime()) week.push(p);
    else if (view === 'plan' && p.dueAt <= nextSunday) nextWeek.push(p);
    else later.push(p);
  }

  const out: PursuitGroup[] = [];
  if (over.length) out.push({ title: view === 'today' ? '已逾期 · 待处理' : '已逾期', hot: true, items: over });
  if (today.length) out.push({ title: '今天到期', items: today });
  if (view === 'plan') {
    if (tomorrow.length) out.push({ title: '明天', items: tomorrow });
    if (week.length) out.push({ title: '本周', items: week });
    if (nextWeek.length) out.push({ title: '下周', items: nextWeek });
    if (later.length) out.push({ title: '以后', items: later });
    if (undated.length) out.push({ title: '未定', items: undated });
  }
  return out;
}

const LS_KEY = 'deskalarm.config';

let skewCache: number | null = null;
let machineIdCache: string | null = null;
let platformCache: ClientPlatform | null = null;

export type ClientPlatform = 'web' | 'windows' | 'macos' | 'linux' | 'android';

function inTauri(): boolean {
  return typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== 'undefined';
}

export async function getPlatform(): Promise<ClientPlatform> {
  if (platformCache !== null) return platformCache;
  if (!inTauri()) return (platformCache = 'web');
  try {
    const p = await invoke<string>('platform');
    platformCache = (p === 'windows' || p === 'macos' || p === 'linux' || p === 'android') ? p : 'web';
  } catch {
    platformCache = 'web';
  }
  return platformCache;
}

export async function getMachineId(): Promise<string> {
  if (!inTauri()) return '';
  if (machineIdCache !== null) return machineIdCache;
  try {
    machineIdCache = (await invoke<string>('machine_id')) ?? '';
  } catch {
    machineIdCache = '';
  }
  return machineIdCache;
}

export interface Config {
  baseUrl: string;
  user: User | null;
  deviceName: string;
  token: string;
  device: Device | null;
  deviceId: string;
  serverSkewMs: number;
  settings: Settings;
}

const DEFAULT_SETTINGS: Settings = {
  archiveAfterDays: 30,
  quietStartMin: 23 * 60 + 30,
  quietEndMin: 7 * 60,
  focusAtMin: 9 * 60,
  sound: 'system',
  calendar: defaultWorkCalendar(),
};

export const DEFAULT_CONFIG: Config = {
  baseUrl: '',
  user: null,
  deviceName: '我的笔记本',
  token: '',
  device: null,
  deviceId: '',
  serverSkewMs: 0,
  settings: DEFAULT_SETTINGS,
};

export function loadConfig(): Config {
  try {
    const raw = localStorage.getItem(isLocal() ? 'deskalarm.local.preferences' : LS_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw) as Partial<Config>;
    const s: Partial<Settings> = parsed.settings ?? {};
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      settings: {
        ...DEFAULT_SETTINGS,
        ...s,
        calendar: normalizeWorkCalendar(s.calendar),
      },
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(c: Partial<Config>): Config {
  const next = { ...loadConfig(), ...c };
  localStorage.setItem(isLocal() ? 'deskalarm.local.preferences' : LS_KEY, JSON.stringify(next));
  if (c.serverSkewMs !== undefined) skewCache = c.serverSkewMs;
  return next;
}

/**
 * 有 scheme 的交给 URL 解析，不能补 http://：
 * 否则 ftp://x.com 会被补成 http://ftp，scheme 注入就进来了
 */
export function normalizeBaseUrl(input: string): string {
  const s = input.trim();
  if (!s) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `http://${s}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!u.hostname) return '';
    return `${u.protocol}//${u.host}`;
  } catch {
    return '';
  }
}

export function switchServer(baseUrl: string) {
  saveConfig({ baseUrl, token: '', user: null, device: null, deviceId: '', serverSkewMs: 0 });
}

export async function probeServer(baseUrl: string): Promise<{ ok: boolean; reason: string; skewMs: number }> {
  if (isLocal()) return { ok: false, reason: '本地模式不连接服务端', skewMs: 0 };
  const norm = normalizeBaseUrl(baseUrl);
  if (!norm) return { ok: false, reason: '地址格式不对，需要 http:// 或 https:// 开头', skewMs: 0 };
  // AbortSignal.timeout 在旧安卓 WebView 上没有，手动建 controller 才不会误报「连不上」
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const started = Date.now();
    const r = await fetch(`${norm}/healthz`, { signal: ctrl.signal });
    if (!r.ok) return { ok: false, reason: `服务端返回 ${r.status}`, skewMs: 0 };
    const j = await r.json();
    if (!j?.ok) return { ok: false, reason: '那个地址上没有 DeskAlarm 服务', skewMs: 0 };
    return { ok: true, reason: '', skewMs: j.serverTs - (Date.now() + (Date.now() - started) / 2) };
  } catch (e) {
    const timedOut = ctrl.signal.aborted || (e instanceof Error && e.name === 'AbortError');
    const detail = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: timedOut ? '连接超时，确认手机和服务端在同一网络' : `连不上：${detail}`, skewMs: 0 };
  } finally {
    clearTimeout(timer);
  }
}

export function clearToken() {
  saveConfig({ token: '', user: null, device: null, deviceId: '' });
}

type UnauthorizedHandler = () => void;
let unauthorizedHandler: UnauthorizedHandler | null = null;
let unauthorizedFired = false;

export function onUnauthorized(fn: UnauthorizedHandler) { unauthorizedHandler = fn; }
function resetUnauthorized() { unauthorizedFired = false; }

export function serverNow(): number {
  if (isLocal()) return Date.now();
  if (skewCache === null) skewCache = loadConfig().serverSkewMs;
  return Date.now() + skewCache;
}

/* ---------------------------------------------------------------- HTTP */

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public current?: Pursuit) {
    super(message);
  }
}

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const cfg = loadConfig();
  if (isLocal()) {
    try { return await localRequest<T>(path, init); }
    catch (e) {
      if (e instanceof Conflict) throw new ApiError(409, 'VERSION_CONFLICT', e.message, e.current);
      throw e;
    }
  }
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;

  const res = await fetch(`${cfg.baseUrl}/api/v1${path}`, { ...init, headers });
  const text = await res.text();
  let json: { error?: string; message?: string; current?: Pursuit } = {};
  if (text) {
    try { json = JSON.parse(text); } catch { /* 网关的 HTML 错误页不是 JSON */ }
  }
  if (!res.ok) {
    if (res.status === 401 && cfg.token && json.error === 'UNAUTHORIZED') {
      clearToken();
      if (!unauthorizedFired) {
        unauthorizedFired = true;
        unauthorizedHandler?.();
      }
    }
    throw new ApiError(res.status, json.error ?? 'UNKNOWN', json.message ?? res.statusText, json.current);
  }
  return json as T;
}

/** 写请求必须带回乐观锁版本，统一从这里取，避免各处手抄字段 */
export function versionOf(p: Pursuit): number {
  return p.version;
}

/** 服务端还没有跟进历史路由，会话内先记住本机做过的和广播收到的动作 */
const followupLog = new Map<string, Followup[]>();

export function noteFollowup(pursuitId: string, action: FollowupAction, level: NudgeLevel = 2, note: string | null = null) {
  const list = followupLog.get(pursuitId) ?? [];
  // 本机动作会收到服务端广播，同一个动作记两次只会让历史变吵
  if (list[0] && list[0].action === action && serverNow() - list[0].at < 2000) return;
  list.unshift({
    id: -Date.now(), pursuitId, userId: loadConfig().user?.id ?? '',
    at: serverNow(), level, action, note,
  });
  followupLog.set(pursuitId, list.slice(0, 50));
}

export function cachedFollowups(pursuitId: string): Followup[] {
  return [...(followupLog.get(pursuitId) ?? [])];
}

export const api = {
  setupStatus: () => req<{ needed: boolean }>('/setup/status'),

  setup: (body: { username: string; password: string; confirmPassword: string; machineId?: string }) =>
    req<LoginResponse>('/setup', { method: 'POST', body: JSON.stringify(body) })
      .then((r) => { resetUnauthorized(); return r; }),

  login: async (username: string, password: string, deviceName: string, platform: string = 'windows') => {
    const machineId = await getMachineId();
    const r = await req<LoginResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        username, password, deviceName, platform, machineId, transport: 'ws',
      }),
    });
    resetUnauthorized();
    saveConfig({ user: r.user });
    return r;
  },

  focus: () => req<FocusResult>('/focus'),

  /**
   * todo = 所有未完成（inbox/active/paused）；today = 其中今天到期或逾期的。
   * 今日不再单独走 focus 接口，直接按 dueAt 过滤同一份数据。
   */
  pursuits: async (view: PursuitView) => {
    const { pursuits } = await req<{ pursuits: Pursuit[] }>('/pursuits');
    const isOpen = (p: Pursuit) => p.status !== 'done' && p.status !== 'archived';
    let list: Pursuit[];
    if (view === 'todo' || view === 'today' || view === 'plan') {
      list = pursuits.filter(isOpen);
      if (view === 'today') {
        const end = new Date(serverNow());
        end.setHours(23, 59, 59, 999);
        list = list.filter((p) => p.dueAt !== null && p.dueAt <= end.getTime());
      }
    } else {
      list = pursuits.filter((p) => p.status === view);
    }
    return { pursuits: list };
  },

  /** 服务端没有独立的 counts 路由，侧栏数字直接从全量列表算 */
  counts: async (): Promise<CountsResult> => countsOf(await api.allPursuits()),

  allPursuits: async (): Promise<Pursuit[]> =>
    (await req<{ pursuits: Pursuit[] }>('/pursuits')).pursuits,

  create: (body: CreatePursuitRequest) =>
    req<{ pursuit: Pursuit }>('/pursuits', { method: 'POST', body: JSON.stringify(body) }),

  update: (id: string, body: UpdatePursuitRequest) =>
    req<{ pursuit: Pursuit }>(`/pursuits/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),

  followup: (id: string, body: FollowupRequest) =>
    req<{ pursuit: Pursuit }>(`/pursuits/${id}/followup`, { method: 'POST', body: JSON.stringify(body) }),

  clone: (id: string) =>
    req<{ pursuit: Pursuit }>(`/pursuits/${id}/clone`, { method: 'POST' }),

  addStep: (id: string, body: AddStepRequest) =>
    req<{ step: Step; pursuit: Pursuit }>(`/pursuits/${id}/steps`, { method: 'POST', body: JSON.stringify(body) }),

  updateStep: (id: string, body: UpdateStepRequest) =>
    req<{ step: Step; pursuit: Pursuit }>(`/steps/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),

  deleteStep: (id: string) => req<{ ok: boolean }>(`/steps/${id}`, { method: 'DELETE' }),

  deletePursuit: (id: string) => req<{ ok: boolean }>(`/pursuits/${id}`, { method: 'DELETE' }),

  /** 服务端暂未暴露跟进历史路由；拿不到时退回会话内记录 */
  followups: (id: string) => req<{ followups: Followup[] }>(`/pursuits/${id}/followups`)
    .catch(() => ({ followups: cachedFollowups(id) })),

  settings: () => req<{ settings: Settings }>('/settings'),

  patchSettings: (p: Partial<Settings>) =>
    req<{ settings: Settings }>('/settings', { method: 'PATCH', body: JSON.stringify(p) }),

  syncCalendar: (body?: { remoteUrl?: string; years?: number[] }) =>
    req<{ ok: boolean; message?: string; settings: Settings; years?: number[]; sourceUsed?: string }>(
      '/calendar/sync', { method: 'POST', body: JSON.stringify(body ?? {}) },
    ),

  myStats: () => {
    const zone = isLocal() ? undefined : Intl.DateTimeFormat().resolvedOptions().timeZone;
    return req<MyStats>(zone ? '/stats/me?tz=' + encodeURIComponent(zone) : '/stats/me');
  },

  devices: () => req<{ devices: Device[] }>('/devices'),

  pingDevice: (id: string) => req<{ ok: boolean; via?: string; error?: string }>(
    `/devices/${id}/ping`, { method: 'POST' }),

  setPushEnabled: (id: string, pushEnabled: boolean) =>
    req<{ device: Device }>(`/devices/${id}`, { method: 'PATCH', body: JSON.stringify({ pushEnabled }) }),

  agentTokens: () => req<{ tokens: AgentToken[] }>('/agent-tokens'),

  issueAgentToken: (body: { name: string; machineId?: string; scope?: AgentScope; days?: number }) =>
    req<{ token: AgentToken; plain: string }>('/agent-tokens', { method: 'POST', body: JSON.stringify(body) }),

  revokeAgentToken: (id: string) => req<{ ok: true }>(`/agent-tokens/${id}`, { method: 'DELETE' }),

  users: () => req<{ users: User[] }>('/admin/users'),

  createUser: (body: { username: string; password: string; confirmPassword: string }) =>
    req<{ user: User }>('/admin/users', { method: 'POST', body: JSON.stringify(body) }),

  updateUser: (id: string, body: { role?: Role; disabled?: boolean; password?: string }) =>
    req<{ user: User }>(`/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),

  deleteUser: (id: string) => req<{ ok: true }>(`/admin/users/${id}`, { method: 'DELETE' }),

  overview: () => req<Overview>('/admin/overview'),
};

/* -------------------------------------------------------- WebSocket */

type Handler = (msg: ServerMessage) => void;
type StatusHandler = (state: 'connecting' | 'open' | 'closed') => void;

export class Realtime {
  private ws: WebSocket | null = null;
  private backoff = 1000;
  private hbTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private closed = false;

  constructor(private onMessage: Handler, private onStatus: StatusHandler) {}

  connect() {
    const cfg = loadConfig();
    if (!cfg.token) return;
    if (!cfg.device) return;
    this.closed = false;
    this.onStatus('connecting');

    const wsUrl = `${cfg.baseUrl.replace(/^http/, 'ws')}/api/v1/stream?token=${encodeURIComponent(cfg.token)}`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      this.backoff = 1000;
      this.onStatus('open');
      this.hbTimer = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'ping', at: Date.now() }));
      }, 60_000);
    };

    ws.onmessage = (ev) => {
      let msg: ServerMessage;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.t === 'welcome') {
        saveConfig({
          serverSkewMs: msg.serverTs - Date.now(),
          deviceId: msg.deviceId,
          settings: { ...loadConfig().settings, ...msg.settings },
        });
      }
      this.onMessage(msg);
    };

    ws.onclose = () => {
      this.onStatus('closed');
      this.clearTimers();
      if (this.closed) return;
      const wait = Math.min(this.backoff, 30_000);
      this.backoff *= 2;
      this.reconnectTimer = window.setTimeout(() => this.connect(), wait);
    };

    ws.onerror = () => ws.close();
  }

  /** 跟进动作走 WS，让正在接管的设备立刻收起来 */
  followup(pursuitId: string, action: FollowupAction, version: number, note?: string): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({
      t: 'pursuit.followup', pursuitId, action, note, at: Date.now(), version,
    }));
    return true;
  }

  step(stepId: string, state: StepState): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ t: 'pursuit.step', stepId, state, at: Date.now() }));
    return true;
  }

  private clearTimers() {
    if (this.hbTimer !== null) { clearInterval(this.hbTimer); this.hbTimer = null; }
    if (this.reconnectTimer !== null) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  close() {
    this.closed = true;
    this.clearTimers();
    this.ws?.close();
    this.ws = null;
  }
}

/* ------------------------------------------------------------ 解析 */

export interface Parsed {
  kind: 'text' | 'link' | 'path';
  kindLabel: string;
  remindAt: number | null;
  timeLabel: string;
  /** 解析结果只给默认值，强弱由用户在捕获窗直接选 */
  strength: 'strong' | 'weak';
}

const CN_DIGIT: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5,
  六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function cnNumber(s: string): number | null {
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '半') return 0.5;
  if (s === '两') return 2;
  if (s === '十') return 10;
  if (/^十[一二三四五六七八九]$/.test(s)) return 10 + CN_DIGIT[s[1]];
  if (/^[二三四五六七八九]十$/.test(s)) return CN_DIGIT[s[0]] * 10;
  if (/^[二三四五六七八九]十[一二三四五六七八九]$/.test(s)) {
    return CN_DIGIT[s[0]] * 10 + CN_DIGIT[s[2]];
  }
  return CN_DIGIT[s] ?? null;
}

export function parseInput(raw: string, now = serverNow()): Parsed {
  const s = raw.trim()
    .replace(/今晚/g, '今天晚上')
    .replace(/明晚/g, '明天晚上')
    .replace(/今早|今晨/g, '今天早上')
    .replace(/明早/g, '明天早上')
    .replace(/礼拜/g, '周')
    .replace(/(\d+)号/g, '$1日');
  const out: Parsed = {
    kind: 'text', kindLabel: '普通文本',
    remindAt: null, timeLabel: '没有时间，进待办',
    strength: 'weak',
  };
  if (!s) return out;

  if (/^(https?:\/\/|www\.)\S+/i.test(s)) { out.kind = 'link'; out.kindLabel = '链接'; }
  else if (/^[a-zA-Z]:\\|^\/\//.test(s)) { out.kind = 'path'; out.kindLabel = '目录路径'; }

  const explicit = /(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})\s*日?(?:\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2})?\s*分?)?/g;
  const shortDate = /(?:^|[^\d])(\d{1,2})[-/月.](\d{1,2})\s*日?(?:\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2})?\s*分?)?/g;
  const pickDate = (pattern: RegExp, withYear: boolean) => {
    let past: Date | null = null;
    const shift = withYear ? 0 : -1;
    for (const m of s.matchAll(pattern)) {
      const y = withYear ? Number(m[1]) : new Date(now).getFullYear();
      const d = new Date(
        y, Number(m[2 + shift]) - 1, Number(m[3 + shift]),
        m[4 + shift] ? Number(m[4 + shift]) : 9, Number(m[5 + shift] ?? 0), 0, 0,
      );
      if (d.getTime() > now) return d;
      if (!past || d.getTime() > past.getTime()) past = d;
    }
    return past;
  };
  const dated = pickDate(explicit, true) ?? pickDate(shortDate, false);
  const rel = s.match(/(半|\d+|[零〇一二两三四五六七八九十]+)\s*(分钟|分|小时|时|钟头)\s*(之?后)?/);
  const abs = s.match(/(?<![\d:])(今天|明天|后天|大后天|(?:本周|这周|下周|下个周)\s*[一二三四五六日天1-7]|(?:周|星期)[一二三四五六日天1-7])?\s*(上午|中午|下午|晚上|晚间|夜晚|凌晨|夜里|傍晚|黄昏|早上|早晨|清晨)?\s*(\d{1,2}|[零〇一二两三四五六七八九十]+)\s*[:：点]\s*(\d{1,2}|半|一刻|三刻|[零〇一二两三四五六七八九十]+)?\s*分?/);
  const clock = s.match(/^\s*(\d{1,2})[:：](\d{2})\s*$/);

  if (dated) {
    const p = (n: number) => String(n).padStart(2, '0');
    out.remindAt = dated.getTime();
    out.timeLabel = `${dated.getFullYear()}-${p(dated.getMonth() + 1)}-${p(dated.getDate())} ${p(dated.getHours())}:${p(dated.getMinutes())}`;
  } else if (rel) {
    const raw = cnNumber(rel[1]) ?? NaN;
    const unitIsHour = /小时|时|钟头/.test(rel[2]);
    const mins = Math.round(raw * (unitIsHour ? 60 : 1));
    out.remindAt = now + mins * 60_000;
    out.timeLabel = mins >= 60 ? `${(mins / 60).toFixed(mins % 60 ? 1 : 0)} 小时后` : `${mins} 分钟后`;
  } else if (abs) {
    const d = new Date(now);
    const dayWord = abs[1] ?? '';
    const part = abs[2] ?? '';
    if (dayWord === '明天') d.setDate(d.getDate() + 1);
    else if (dayWord === '后天') d.setDate(d.getDate() + 2);
    else if (dayWord === '大后天') d.setDate(d.getDate() + 3);
    else if (/周|星期/.test(dayWord)) {
      const map: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 0 };
      const want = map[dayWord.slice(-1)] ?? 0;
      let delta = want - d.getDay();
      if (delta <= 0) delta += 7;
      if (/^(下周|下个周)/.test(dayWord)) delta += 7;
      d.setDate(d.getDate() + delta);
    }
    const hourRaw = abs[3];
    let hour = /^\d+$/.test(hourRaw) ? Number(hourRaw) : (cnNumber(hourRaw) ?? NaN);
    const minuteRaw = abs[4] ?? '';
    const minute = minuteRaw === '半' ? 30
      : minuteRaw === '一刻' ? 15
      : minuteRaw === '三刻' ? 45
      : /^\d+$/.test(minuteRaw) ? Number(minuteRaw)
      : (cnNumber(minuteRaw) ?? 0);
    if (!Number.isFinite(hour)) hour = 0;
    hour = applyPeriod(part, hour);
    d.setHours(hour, minute, 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    out.remindAt = d.getTime();
    const nextDay = d.getDate() !== new Date(now).getDate() || d.getMonth() !== new Date(now).getMonth();
    const labelDay = dayWord || (nextDay ? '明天' : '今天');
    const p = (n: number) => String(n).padStart(2, '0');
    out.timeLabel = `${labelDay}${part} ${p(hour)}:${p(minute)}`;
  } else if (clock) {
    const d = new Date(now);
    d.setHours(Number(clock[1]), Number(clock[2]), 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    out.remindAt = d.getTime();
    out.timeLabel = `今天 ${clock[1]}:${clock[2]}`;
  }

  if (out.remindAt === null) {
    const at9 = (d: Date) => { d.setHours(9, 0, 0, 0); return d; };
    const rollDay = (d: Date) => { if (d.getTime() <= now) d.setDate(d.getDate() + 1); return d; };
    const weekdayMap: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 0 };
    const nextWeekday = (ch: string, weeksAhead: number) => {
      const d = new Date(now);
      let delta = (weekdayMap[ch] ?? 0) - d.getDay();
      if (delta <= 0) delta += 7;
      d.setDate(d.getDate() + delta + weeksAhead * 7);
      return at9(d);
    };
    const dayDate = (dayWord: string) => {
      const d = new Date(now);
      if (!dayWord) return d;
      if (dayWord === '明天') d.setDate(d.getDate() + 1);
      else if (dayWord === '后天') d.setDate(d.getDate() + 2);
      else if (dayWord === '大后天') d.setDate(d.getDate() + 3);
      else if (/周末/.test(dayWord)) {
        let delta = 6 - d.getDay();
        if (delta <= 0) delta += 7;
        if (/^下/.test(dayWord)) delta += 7;
        d.setDate(d.getDate() + delta);
      } else if (/周|星期/.test(dayWord)) {
        let delta = (weekdayMap[dayWord.slice(-1)] ?? 0) - d.getDay();
        if (delta <= 0) delta += 7;
        if (/^(下周|下个周)/.test(dayWord)) delta += 7;
        d.setDate(d.getDate() + delta);
      }
      return d;
    };
    const relativeDays = s.match(/(\d+|[零〇一二两三四五六七八九十]+)\s*(天|日|周|个?月)\s*(之?后)?/);
    const monthEdge = s.match(/(这个月|本月|下个月|下月)?\s*(月底|月初)/);
    const partOnly = s.match(/(今天|明天|后天|大后天|(?:本周|这周|下周|下个周)\s*[一二三四五六日天1-7]|(?:周|星期)[一二三四五六日天1-7]|(?:这|本|下)?周末)?\s*(凌晨|早上|早晨|清晨|上午|中午|正午|下午|午后|傍晚|黄昏|晚上|晚间|夜晚|夜里)/);
    const weekEnd = s.match(/(这|本|下)?\s*周末/);
    const weekOnly = s.match(/(本周|这周|下周|下个周)\s*([一二三四五六日天1-7])|(?:周|星期)([一二三四五六日天1-7])/);
    const dayOnly = s.match(/(今天|明天|后天|大后天)/);

    if (relativeDays) {
      const n = cnNumber(relativeDays[1]) ?? 1;
      const d = new Date(now);
      if (/周/.test(relativeDays[2])) d.setDate(d.getDate() + n * 7);
      else if (/月/.test(relativeDays[2])) d.setMonth(d.getMonth() + n);
      else d.setDate(d.getDate() + n);
      at9(d);
      if (d.getTime() <= now) rollDay(d);
      out.remindAt = d.getTime();
      out.timeLabel = `${relativeDays[0].replace(/\s|之?后/g, '')} 09:00`;
    } else if (partOnly) {
      const defaults: Record<string, number> = {
        凌晨: 5, 早上: 9, 早晨: 9, 清晨: 9, 上午: 9, 中午: 12, 正午: 12,
        下午: 15, 午后: 15, 傍晚: 18, 黄昏: 18, 晚上: 20, 晚间: 20, 夜晚: 21, 夜里: 22,
      };
      const d = dayDate(partOnly[1] ?? '');
      const hour = defaults[partOnly[2]] ?? 9;
      d.setHours(hour, 0, 0, 0);
      if (d.getTime() <= now) rollDay(d);
      out.remindAt = d.getTime();
      const h = String(d.getHours()).padStart(2, '0');
      out.timeLabel = `${partOnly[1] || '今天'}${partOnly[2]} ${h}:00`;
    } else if (monthEdge) {
      const d = new Date(now);
      const nextMonth = /^(下个月|下月)/.test(monthEdge[1] ?? '');
      const baseMonth = d.getMonth() + (nextMonth ? 1 : 0);
      if (monthEdge[2] === '月底') {
        d.setDate(1);
        d.setMonth(baseMonth + 1, 0);
      } else {
        d.setDate(1);
        d.setMonth(baseMonth, 1);
      }
      at9(d);
      if (d.getTime() <= now) {
        if (monthEdge[2] === '月底') { d.setDate(1); d.setMonth(d.getMonth() + 1, 0); }
        else d.setMonth(d.getMonth() + 1);
      }
      out.remindAt = d.getTime();
      out.timeLabel = `${monthEdge[0].replace(/\s/g, '')} 09:00`;
    } else if (weekEnd) {
      const d = nextWeekday('六', /^下/.test(weekEnd[1] ?? '') ? 1 : 0);
      if (d.getTime() <= now) rollDay(d);
      out.remindAt = d.getTime();
      out.timeLabel = `${weekEnd[0].replace(/\s/g, '')} 09:00`;
    } else if (weekOnly) {
      const qualifier = weekOnly[1] ?? '';
      const ch = weekOnly[2] ?? weekOnly[3];
      const d = nextWeekday(ch, /^(下周|下个周)/.test(qualifier) ? 1 : 0);
      if (d.getTime() <= now) rollDay(d);
      out.remindAt = d.getTime();
      out.timeLabel = `${weekOnly[0].replace(/\s/g, '')} 09:00`;
    } else if (dayOnly) {
      const d = new Date(now);
      d.setDate(d.getDate() + (dayOnly[1] === '明天' ? 1 : dayOnly[1] === '后天' ? 2 : dayOnly[1] === '大后天' ? 3 : 0));
      at9(d);
      if (d.getTime() <= now) rollDay(d);
      out.remindAt = d.getTime();
      out.timeLabel = `${dayOnly[1]} 09:00`;
    }
  }

  // 强弱由用户直接选，不由措辞推断；没填时间由服务端按最终选的强弱补默认值
  if (out.remindAt === null) out.timeLabel = '没填时间，按提醒类型给默认值';
  return out;
}

/* ---------------------------------------------------------- 展示工具 */

export function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

export function hhmm(ts: number | null): string {
  if (ts === null) return '';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function dayLabel(ts: number | null): string {
  if (ts === null) return '';
  const now = new Date(serverNow());
  const d = new Date(ts);
  const same = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  if (same(d, now)) return '今天';
  if (same(d, new Date(now.getTime() + 86400_000))) return '明天';
  if (same(d, new Date(now.getTime() + 2 * 86400_000))) return '后天';
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

export function lateBy(ts: number): string {
  const ms = serverNow() - ts;
  if (ms < 0) return '';
  const min = Math.floor(ms / 60_000);
  if (min < 1) return '刚过';
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时`;
  return `${Math.floor(h / 24)} 天`;
}

/** 截止与停滞共同决定「暖度」。安静是常态，只有逾期或久滞才上色 */
export function warmthOf(p: Pursuit, now = serverNow()): Urgency {
  if (p.status === 'done' || p.status === 'archived') return 'none';
  if (p.dueAt !== null) {
    const ms = p.dueAt - now;
    if (ms <= 0) return 'over';
    if (ms <= 15 * 60_000) return 'due';
    if (ms <= 60 * 60_000) return 'close';
    if (ms <= 24 * 60 * 60_000) return 'soon';
  }
  return 'none';
}

export function dueLabel(p: Pursuit): string {
  if (p.dueAt === null) return '没有截止';
  if (p.dueAt <= serverNow()) return `逾期 ${lateBy(p.dueAt)}`;
  return `${dayLabel(p.dueAt)} ${hhmm(p.dueAt)}`;
}

export function staleLabel(p: Pursuit): string {
  const ms = Math.max(0, serverNow() - p.lastActivityAt);
  if (ms < 60_000) return '刚刚跟进过';
  const h = ms / 3_600_000;
  if (h < 1) return `${Math.floor(ms / 60000)} 分钟前跟进`;
  if (h < 24) return `停滞 ${Math.floor(h)} 小时`;
  return `停滞 ${Math.floor(h / 24)} 天`;
}

export function inQuietHours(s: Settings, at = serverNow()): boolean {
  const d = new Date(at);
  const m = d.getHours() * 60 + d.getMinutes();
  const { quietStartMin: a, quietEndMin: b } = s;
  if (a === b) return false;
  return a < b ? m >= a && m < b : m >= a || m < b;
}

export const IMPORTANCE_LABEL: Record<Importance, string> = {
  3: 'P0', 2: 'P1', 1: 'P2',
};

export const FREQ_LABEL: Record<RecurrenceRule['freq'] | 'none', string> = {
  none: '不重复', daily: '每天', weekly: '每周几', monthly: '每月几号',
  quarterly: '每季度几号', yearly: '每年几月几号', interval: '间隔打卡',
};

export const DAY_FILTER_LABEL: Record<DayFilter, string> = {
  all: '每天', workday: '仅工作日', offday: '仅休息日',
};

export const FOLLOWUP_ACTION_LABEL: Record<string, string> = {
  done: '完成', partial: '推了一点（未完成）', later: '延期',
  smaller: '拆小', archive: '归档', reopen: '撤回', ignored: '忽略', checkin: '签到',
};

/** 列表行上直接可点的跟进动作，按状态派生；归档项没有跟进动作 */
export function rowActions(status: PursuitStatus, recurrence?: RecurrenceRule | null): FollowupAction[] {
  if (status === 'done') return ['archive', 'reopen'];
  if (status === 'archived') return [];
  return isCheckinRule(recurrence) ? ['checkin'] : ['done'];
}

/** 用户常用逗号分隔，别让多个步骤挤成一条 */
export function parseSteps(value: string): string[] {
  return value.split(/\r?\n|[,，;；]/).map((s) => s.trim()).filter(Boolean);
}
