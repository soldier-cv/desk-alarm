/**
 * 前后端共享契约。服务端与客户端都从这里 import。
 * 这是 agent-first 推进引擎的领域模型，改动这里等于改接口，两端同时编译才能发现不一致。
 */

/* ============================================================ 身份（沿用） */

export type Platform = 'windows' | 'android' | 'ios' | 'mac' | 'linux' | 'web';
export type Role = 'admin' | 'user';
export type AgentScope = 'read' | 'write';

export interface User {
  id: string;
  username: string;
  role: Role;
  disabled: boolean;
  createdAt: number;
}

export interface AgentToken {
  id: string;
  name: string;
  prefix: string;
  scope: AgentScope;
  machineId: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
}

export interface Device {
  id: string;
  name: string;
  platform: Platform;
  isSelf: boolean;
  transport: TransportName;
  pushEnabled: boolean;
  online: boolean;
  lastIp: string | null;
  lastSeenAt: number;
  createdAt: number;
}

/* ============================================================ 推进项领域模型 */

/** 重要性：3=P0 最高，2=P1，1=P2 默认 */
export type Importance = 1 | 2 | 3;

export type PursuitStatus = 'inbox' | 'active' | 'paused' | 'done' | 'archived';
export type StepState = 'todo' | 'doing' | 'done';

/**
 * 跟进动作。这是用户/agent 对一次跟催的回答，会实时改写后续策略。
 * later=延期、smaller=拆小、archive=归档、ignored=忽略；partial 只在历史记录里保留。
 */
export type FollowupAction = 'done' | 'later' | 'smaller' | 'archive' | 'reopen' | 'checkin';

/** 提醒强弱。2=弱提醒（通知），4=强提醒（接管弹窗），不再有 L1/L3/L5 */
export type NudgeLevel = 2 | 4;
export type ReminderStrength = 'strong' | 'weak';
export type NudgeChannel = 'in_app' | 'notification' | 'takeover';

export const WEAK_LEVEL: NudgeLevel = 2;
export const STRONG_LEVEL: NudgeLevel = 4;

/** 兼容旧数据：P0(3) 视为强提醒，其余视为弱提醒；措辞不参与判定 */
export function strengthOfImportance(i: Importance): ReminderStrength {
  return i >= 3 ? 'strong' : 'weak';
}

export function strengthOfLevel(level: NudgeLevel): ReminderStrength {
  return level === STRONG_LEVEL ? 'strong' : 'weak';
}

export function levelForStrength(strength: ReminderStrength): NudgeLevel {
  return strength === 'strong' ? STRONG_LEVEL : WEAK_LEVEL;
}

/** 兼容旧列：强提醒存 P0(3)，弱提醒存默认 P2(1) */
export function importanceForStrength(strength: ReminderStrength): Importance {
  return strength === 'strong' ? 3 : 1;
}

/** 提前出现在今日的方式；服务端调度引擎不读此字段，只做客户端展示分组 */
export type StartLead = 'due' | 'd1' | 'd3' | 'd7' | 'now';

/** 派生开始时刻；服务端调度不读它，只用于客户端分组与跟进时的关注锁定 */
export function startAtOf(p: Pick<Pursuit, 'dueAt' | 'startLead' | 'createdAt'>): number {
  if (p.dueAt === null) return p.startLead === 'due' ? Infinity : p.createdAt;
  switch (p.startLead) {
    case 'd1': return p.dueAt - 86_400_000;
    case 'd3': return p.dueAt - 3 * 86_400_000;
    case 'd7': return p.dueAt - 7 * 86_400_000;
    case 'now': return p.createdAt;
    default: return p.dueAt;
  }
}

/** 没填截止时间时的默认值：强 2 小时、弱 1 天 */
export function defaultDueMs(strength: ReminderStrength, now: number): number {
  return now + (strength === 'strong' ? 2 * 60 * 60_000 : 24 * 60 * 60_000);
}

export type EntryKind = 'text' | 'link' | 'path' | 'image' | 'audio';

export type DayFilter = 'all' | 'workday' | 'offday';

export interface TimeWindow {
  startMin: number;
  endMin: number;
}

export interface CheckinState {
  day: string;
  count: number;
  lastAt: number | null;
}

export interface CalendarDayOverride {
  kind: 'workday' | 'off';
  note?: string;
}

export interface HolidayDataset {
  region: string;
  version: string;
  updatedAt: number;
  source: 'builtin' | 'remote';
  years: number[];
  days: Record<string, { kind: 'workday' | 'off'; name?: string }>;
}

export interface WorkCalendarConfig {
  workWeekdays: number[];
  alternateWeek?: { enabled: boolean; anchorWorkSaturday: string };
  useHolidays: boolean;
  region: 'CN' | 'none';
  remoteUrl?: string;
  overrides: Record<string, CalendarDayOverride>;
  holidayCache?: HolidayDataset | null;
}

/** 重复规则：每个频率只带自己用得上的字段；interval 支持时段内签到循环 */
export interface RecurrenceRule {
  freq: 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'yearly' | 'interval';
  byWeekday?: number[];
  byMonthday?: number;
  byMonth?: number;
  dayFilter?: DayFilter;
  intervalMin?: number;
  windows?: TimeWindow[];
  startMode?: 'auto' | 'manual';
  dailyGoal?: number;
}

/** 触发情境。命中时才推，未命中则攒到合适时机 */
export interface PursuitContext {
  timeWindow?: { startMin: number; endMin: number };
  place?: string;
  device?: string;
  calendarEvent?: string;
}

export interface Commitment {
  date?: number;
  public?: boolean;
  partner?: string;
}

export interface Pursuit {
  originalDue?: number | null;
  dueChanges?: { at: number; from: number | null; to: number | null; reason?: string }[];
  cycleStart?: number;
  progressedAt?: number;
  id: string;
  userId: string;
  text: string;
  note: string | null;
  kind: EntryKind;
  url: string | null;
  path: string | null;
  /** 展示用分组标签，不参与调度 */
  project: string | null;

  /** 提醒强弱；内部仍沿用 importance 列存储（0/1 弱、2/3 强），前端不再暴露重要性概念 */
  strength: ReminderStrength;
  importance: Importance;
  dueAt: number | null;
  /** 提前出现在今日的方式；默认只在截止当天 */
  startLead: StartLead;
  recurrence: RecurrenceRule | null;
  checkinState?: CheckinState | null;
  context: PursuitContext | null;
  commitment: Commitment | null;

  status: PursuitStatus;
  importanceSort: number;
  /** 乐观锁版本。写请求必须带回，否则服务端拒绝 */
  version: number;

  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  lastActivityAt: number;

  /** 派生量，读时算，不入库 */
  progress: number;
  stalenessMs: number;
  weight: number;
  steps: Step[];
  deviceIds: string[];
  source: 'app' | 'mcp';
}

/** welcome.overdue 的一项：条目本身 + 服务端算好的复催档位与文案 */
export interface OverduePursuit extends Pursuit {
  level: NudgeLevel;
  reason: string;
}

/** welcome.due 的一项：客户端只需知道「下一次该醒在什么时候」，不需要整份列表 */
export interface DueItem {
  id: string;
  dueAt: number;
  strength: ReminderStrength;
}

export interface Step {
  id: string;
  pursuitId: string;
  text: string;
  position: number;
  state: StepState;
  doneAt: number | null;
  createdAt: number;
}

export type AuditField = 'text' | 'step_text' | 'note' | 'project';

export const AUDIT_FIELD_LABEL: Record<AuditField, string> = {
  text: '名称',
  step_text: '步骤文字',
  note: '备注',
  project: '项目',
};

/** 非推进性的文本修改（改名等）进入审计日志，不计入推进时间线或活跃度 */
export interface AuditEntry {
  id: number;
  pursuitId: string;
  at: number;
  field: AuditField;
  fromValue: string | null;
  toValue: string | null;
}

export interface Followup {
  id: number;
  pursuitId: string;
  userId: string;
  at: number;
  level: NudgeLevel;
  action: FollowupAction;
  note: string | null;
}

export interface Nudge {
  id: number;
  pursuitId: string;
  userId: string;
  at: number;
  level: NudgeLevel;
  channel: NudgeChannel;
  reason: string;
}

/* ============================================================ 引擎读模型 */

/** 今日聚焦里的一项：推进项 + 引擎给出的理由 */
export interface FocusItem {
  pursuit: Pursuit;
  reason: string;
  suggestedNextStep: string | null;
}

export interface FocusResult {
  serverTs: number;
  items: FocusItem[];
}

/** 跟进入口：引擎对一条待办给出的下一步动作建议 */
export interface FollowupPrompt {
  pursuit: Pursuit;
  strength: ReminderStrength;
  question: string;
  actions: FollowupAction[];
}

/* ============================================================ 设置 */

export interface Settings {
  /** 截止过了多少天自动归档，强弱一视同仁 */
  archiveAfterDays: number;
  /** 静音时段，分钟数，跨零点时 end < start */
  quietStartMin: number;
  quietEndMin: number;
  /** 每天聚焦推送的本地时刻（分钟） */
  focusAtMin: number;
  sound: 'system' | 'custom' | 'none';
  calendar?: WorkCalendarConfig;
}

/* ============================================================ 统计（看板 → 推进反馈） */

export interface MyStats {
  serverTs: number;
  /** 本周推进完成数，替代旧的准时率 */
  completedThisWeek: number;
  /** 累计完成数（含完成后归档，不含直接归档） */
  completedTotal: number;
  /** 当前连续推进天数，断了可以修复不清零 */
  streakDays: number;
  /** 今日：聚焦数、完成数、待跟进数 */
  today: { focus: number; done: number; pendingFollowup: number };
  days: Array<{ day: string; focus: number; done: number; pending: number }>;
}

/* ============================================================ HTTP */

export interface CreatePursuitRequest {
  text: string;
  kind?: EntryKind;
  url?: string | null;
  path?: string | null;
  note?: string | null;
  strength?: ReminderStrength;
  importance?: Importance;
  project?: string | null;
  startLead?: StartLead;
  dueAt?: number | string | null;
  recurrence?: RecurrenceRule | null;
  context?: PursuitContext | null;
  commitment?: Commitment | null;
  status?: PursuitStatus;
  steps?: string[];
  deviceIds?: string[];
}

export interface UpdatePursuitRequest {
  text?: string;
  note?: string | null;
  strength?: ReminderStrength;
  importance?: Importance;
  project?: string | null;
  startLead?: StartLead;
  dueAt?: number | string | null;
  recurrence?: RecurrenceRule | null;
  context?: PursuitContext | null;
  commitment?: Commitment | null;
  status?: PursuitStatus;
  deviceIds?: string[];
  version: number;
}

export interface AddStepRequest { text: string }
export interface UpdateStepRequest { text?: string; state?: StepState }

/** 拆小编辑器一次保存的一条步骤：带 id 表示更新已有步骤，不带表示新增 */
export interface StepEdit { id?: string; text: string }

export interface FollowupRequest {
  action: FollowupAction;
  note?: string;
  /** later 延期时给的新时间；smaller 拆小时可带 agent 拆好的步骤 */
  to?: number | string;
  /** 追加新步骤（MCP / Agent 与旧客户端）；与 stepEdits 互斥，stepEdits 优先 */
  steps?: string[];
  /** 拆小 UI 提交的全量步骤：带 id 更新、不带新增、未出现的旧步骤删除，一次保存生效 */
  stepEdits?: StepEdit[];
  version: number;
}

export interface ApiError {
  error: string;
  message: string;
  current?: Pursuit;
}

/* ============================================================ WebSocket */

export type ClientMessage =
  | { t: 'ping'; at: number }
  | { t: 'pursuit.followup'; pursuitId: string; action: FollowupAction; note?: string; at: number; version: number }
  | { t: 'pursuit.step'; stepId: string; state: StepState; at: number };

export type TransportName = 'ws';

export type ServerMessage =
  | {
      t: 'welcome';
      serverTs: number;
      deviceId: string;
      settings: Settings;
      devices: Device[];
      missed: Nudge[];
      /** 逾期条目，带上服务端算好的复催档位与文案；客户端据此决定要不要再响一次 */
      overdue?: OverduePursuit[];
      /** 接下来最近的若干到点时刻：客户端据此排下一次唤醒，不必拿整份列表 */
      due?: DueItem[];
      /** 本设备视角下逾期未处理的强提醒条数：决定复检频率 */
      overdueStrong?: number;
    }
  | { t: 'pong'; at: number }
  | { t: 'devices.changed'; devices: Device[] }
  | { t: 'pursuit.created'; pursuit: Pursuit }
  | { t: 'pursuit.updated'; pursuit: Pursuit }
  | { t: 'pursuit.deleted'; pursuitId: string }
  | { t: 'pursuit.focused'; items: FocusItem[] }
  | { t: 'pursuit.nudge'; pursuit: Pursuit; level: NudgeLevel; channel: NudgeChannel; reason: string; serverTs: number }
  | { t: 'pursuit.overdue_digest'; count: number; oldestDueAt: number; sample: string; serverTs: number }
  | {
      t: 'pursuit.weekly_plan';
      next7d: number;
      undated: number;
      projects: Array<{ name: string; nextDueAt: number | null; done: number; total: number }>;
      serverTs: number;
    }
  | { t: 'pursuit.stepped'; pursuit: Pursuit }
  | { t: 'pursuit.followed'; pursuit: Pursuit; action: FollowupAction }
  | { t: 'settings.changed'; settings: Settings };

/* ============================================================ 登录契约（沿用） */

export interface LoginRequest {
  username: string;
  password: string;
  deviceName: string;
  platform: Platform;
  machineId?: string;
  transport?: TransportName;
  pushToken?: string;
}

export interface LoginResponse {
  token: string;
  user: User;
  device: Device | null;
}

export interface Overview {
  serverTs: number;
  uptimeMs: number;
  db: { ok: boolean };
  engine: {
    tickMs: number;
    ticks: number;
    lastTickAt: number | null;
    active: number;
    stalled: number;
  };
  pursuits: Record<PursuitStatus, number>;
  nudgesToday: Record<NudgeLevel, number>;
  devices: { total: number; online: number; byPlatform: Record<string, number> };
  users: { total: number };
}

/* ========================================================== 领域规则（前后端共用） */

/** 所有合法跟进动作。界面、服务端、Agent API、MCP 都从这里取，避免分叉 */
export const FOLLOWUP_ACTIONS: readonly FollowupAction[] = ['done', 'later', 'smaller', 'archive', 'reopen', 'checkin'];

export function isCheckinRule(rule?: RecurrenceRule | null): boolean {
  return rule?.freq === 'interval';
}

export function isCheckinPursuit(p?: Pick<Pursuit, 'recurrence'> | null): boolean {
  return isCheckinRule(p?.recurrence);
}

/** 某状态下允许的动作。已完成只能撤回或归档；签到型活跃项支持 checkin */
export function actionsFor(status: PursuitStatus, recurrence?: RecurrenceRule | null): FollowupAction[] {
  if (status === 'archived') return [];
  if (status === 'done') return ['archive', 'reopen'];
  if (isCheckinRule(recurrence)) return ['checkin', 'later', 'archive', 'done'];
  return ['done', 'later', 'smaller', 'archive'];
}

export function validRecurrenceRule(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  const freqs = ['daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'interval'];
  if (typeof r.freq !== 'string' || !freqs.includes(r.freq)) return false;
  if (r.dayFilter !== undefined && !['all', 'workday', 'offday'].includes(String(r.dayFilter))) return false;
  if (r.byWeekday !== undefined && r.freq !== 'weekly') return false;
  if (r.byMonthday !== undefined && !['monthly', 'quarterly', 'yearly'].includes(r.freq)) return false;
  if (r.byMonth !== undefined && r.freq !== 'yearly') return false;
  if (r.byWeekday !== undefined && (
    !Array.isArray(r.byWeekday) || r.byWeekday.length > 7 ||
    !r.byWeekday.every((n) => Number.isInteger(n) && n >= 0 && n <= 6)
  )) return false;
  if (r.byMonthday !== undefined && (
    typeof r.byMonthday !== 'number' || !Number.isInteger(r.byMonthday) || r.byMonthday < 1 || r.byMonthday > 31
  )) return false;
  if (r.byMonth !== undefined && (
    typeof r.byMonth !== 'number' || !Number.isInteger(r.byMonth) || r.byMonth < 1 || r.byMonth > 12
  )) return false;
  if (r.freq !== 'interval') {
    if (r.intervalMin !== undefined || r.windows !== undefined || r.startMode !== undefined || r.dailyGoal !== undefined) {
      return false;
    }
    return true;
  }
  if (r.intervalMin !== undefined && (
    typeof r.intervalMin !== 'number' || !Number.isInteger(r.intervalMin) || r.intervalMin < 5 || r.intervalMin > 720
  )) return false;
  if (r.startMode !== undefined && r.startMode !== 'auto' && r.startMode !== 'manual') return false;
  if (r.dailyGoal !== undefined && (
    typeof r.dailyGoal !== 'number' || !Number.isInteger(r.dailyGoal) || r.dailyGoal < 1 || r.dailyGoal > 50
  )) return false;
  if (r.windows !== undefined) {
    if (!Array.isArray(r.windows) || r.windows.length === 0 || r.windows.length > 3) return false;
    const wins: TimeWindow[] = [];
    for (const w of r.windows) {
      if (!w || typeof w !== 'object') return false;
      const { startMin, endMin } = w as Record<string, unknown>;
      if (typeof startMin !== 'number' || !Number.isInteger(startMin) || startMin < 0 || startMin > 1439) return false;
      if (typeof endMin !== 'number' || !Number.isInteger(endMin) || endMin < 1 || endMin > 1440) return false;
      if (endMin <= startMin) return false;
      wins.push({ startMin, endMin });
    }
    wins.sort((a, b) => a.startMin - b.startMin);
    for (let i = 1; i < wins.length; i++) if (wins[i].startMin < wins[i - 1].endMin) return false;
  }
  return true;
}

export const P0: Importance = 3;

/** 一天内到期按 P0 排期；只派生、不写回用户配置 */
export function effectiveImportance(importance: Importance, dueAt: number | null, nowMs: number): Importance {
  if (dueAt !== null && dueAt - nowMs <= 24 * 3600_000) return Math.max(importance, P0) as Importance;
  return importance;
}
