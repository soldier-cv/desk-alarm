import { askDelay, delayClass, delayTag, entryTime, progressHtml } from './deadlines';
import { buildTimeline, type TimelineEntry } from '../timeline';
import { addLocalDays, buildDashboard, dashboardRange, formatDuration, type DashboardDay, type DashboardData, type DashboardFocusItem, type DashboardScope, type DashboardTaskItem } from '../dashboard';
import { dayKeyOf, nextWorkdayAt, resolveCalendarDay } from '../../../shared/calendar';
import { captureOwner } from './capture-owner';
import { isLocal, startLocal } from '../local/runtime';
import { modeCard, prepareMode, switchButton, wireMode } from '../local/ui';
/**
 * 桌面端「今日推进」工作台（M3 Navigation Drawer/Rail + 自适应 List-Detail）。
 * 服务端是唯一计时与策略权威，客户端负责低摩擦展示与跟进意图回传。
 */
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { autoUpdateEnabled, initUpdater, onUpdateChange, openAbout, setAutoUpdate, updateBadge } from '../about';
import {
  ApiError, Realtime, api, checkinStrip, clearToken, dayLabel, getMachineId, getPlatform,
  hhmm, hostOf, importanceForStrength, isCheckinPursuit, lateBy, levelForStrength, loadConfig,
  normalizeBaseUrl, onUnauthorized,
  parseInput, probeServer, saveConfig, serverNow, switchServer,
  versionOf, warmthOf, DAY_FILTER_LABEL, FREQ_LABEL, FOLLOWUP_ACTION_LABEL, rowActions, groupForView,
  filterForView, countsOf, advanceStrip, advanceDueLabel, startAtOf,
  type AuditEntry, type CountsResult, type DayFilter, type Device, type Followup, type FollowupAction, type FocusResult,
  type PursuitGroup,
  type Pursuit, type PursuitStatus, type PursuitView,
  type ReminderStrength, type ServerMessage, type Settings, type StartLead, type StepEdit, type StepState,
} from '../api';
import { AUDIT_FIELD_LABEL, actionsFor } from '../../../shared/types';
import {
  ALLDAY_WINDOWS_TEXT, WORKDAY_WINDOWS_TEXT, buildRecurrence, completionLabel, fieldsFor,
  ruleFields, type Freq, type RuleFields,
} from './recurrence-form';
import { checkinSummary, friendlyScheduleError, mountWorkCalendar, openCreateCheckinDialog, openWorkCalendarDialog } from './calendar-panel';
import { FollowupController } from '../alarm';
import { ICO } from '../icons';
import { avatar } from './identity';
import { THEMES, applyTheme, loadTheme, saveTheme } from '../theme';
import { openConfirmDialog, openDateTimePicker, openDropdown, openStepsDialog, openTimePicker } from '../widgets';
import '../styles.css';

const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;
const esc = (s: string) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => (
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
  ));

function hasTauri(): boolean {
  return typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== 'undefined';
}

function native<T = void>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!hasTauri()) {
    flash('这个功能只在桌面客户端里可用');
    return Promise.resolve(null);
  }
  return invoke<T>(cmd, args).catch((err: unknown) => {
    flash('操作失败：' + (err instanceof Error ? err.message : String(err)));
    return null;
  });
}

async function nativeOk(cmd: string, args?: Record<string, unknown>): Promise<boolean> {
  if (!hasTauri()) { flash('这个功能只在桌面客户端里可用'); return false; }
  try {
    await invoke(cmd, args);
    return true;
  } catch (err) {
    flash('操作失败：' + (err instanceof Error ? err.message : String(err)));
    return false;
  }
}

function quiet<T = void>(cmd: string, args?: Record<string, unknown>): void {
  if (!hasTauri()) return;
  void invoke<T>(cmd, args).catch(() => {});
}

function ringPing(args: Record<string, unknown>) {
  if (loadConfig().settings.sound === 'none') return;
  quiet('ping', args);
}

function send(name: string, payload: unknown = {}) {
  if (!hasTauri()) return;
  void emit(name, payload).catch(() => {});
}

type PlanFilter = 'plan' | 'done' | 'archived';
type View = 'today' | 'plan' | 'mystats' | 'dashboard' | 'tokens' | 'settings';

const VIEWS: Record<View, string> = {
  today: '今日待办',
  plan: '计划',
  mystats: '推进看板',
  dashboard: '运行状态',
  tokens: 'Agent 令牌',
  settings: '设置',
};

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
const RAIL_KEY = 'deskalarm.rail';

const state = {
  view: 'today' as View,
  planFilter: 'plan' as PlanFilter,
  focus: null as FocusResult | null,
  all: [] as Pursuit[],
  pursuits: [] as Pursuit[],
  followups: [] as Followup[],
  followupsState: 'idle' as 'idle' | 'loading' | 'ok' | 'error',
  auditLogs: [] as AuditEntry[],
  auditState: 'idle' as 'idle' | 'loading' | 'ok' | 'error',
  devices: [] as Device[],
  counts: null as CountsResult | null,
  selected: null as string | null,
  rail: localStorage.getItem(RAIL_KEY) === '1',
};

let followupsSeq = 0;
let auditSeq = 0;

let rt: Realtime | null = null;
let linkState: 'connecting' | 'open' | 'closed' = 'closed';

interface TakeoverPayload {
  items: Pursuit[];
  index: number;
  reason: string;
  serverTs: number;
  muted: boolean;
}
let takeoverQueue: Pursuit[] = [];
let takeoverReason = '';
let lastTakeover: TakeoverPayload | null = null;
let takeoverScheduled = false;
let lastWeakDigestAt = 0;
const lastStrongPingAt = new Map<string, number>();

let leavingAccount = false;

// 子窗口是常驻 WebView。主窗重载前先释放置顶接管，避免旧提醒卡在登录页上方。
async function reloadAfterAccountChange() {
  if (leavingAccount) return;
  leavingAccount = true;
  rt?.close();
  takeoverQueue = [];
  lastTakeover = null;
  if (hasTauri()) await Promise.allSettled([invoke('hide_takeover'), invoke('hide_capture')]);
  location.reload();
}

function scheduleTakeover() {
  if (takeoverScheduled) return;
  takeoverScheduled = true;
  // 托盘中的 WebView 可能节流定时器，只合并本轮同步入队的提醒。
  queueMicrotask(() => {
    takeoverScheduled = false;
    if (!leavingAccount && takeoverQueue.length) showTakeover();
  });
}

function enqueueTakeover(p: Pursuit, reason: string, ring = true) {
  if (leavingAccount) return;
  const idx = takeoverQueue.findIndex((x) => x.id === p.id);
  if (idx >= 0) takeoverQueue[idx] = p;
  else takeoverQueue.push(p);
  takeoverReason = reason;
  if (ring) {
    const prev = lastStrongPingAt.get(p.id) ?? 0;
    if (Date.now() - prev > 5_000) {
      lastStrongPingAt.set(p.id, Date.now());
      ringPing({ title: `强提醒：${p.text}`, body: reason });
    }
  }
  scheduleTakeover();
}

function showTakeover() {
  if (!takeoverQueue.length) {
    lastTakeover = null;
    quiet('hide_takeover');
    return;
  }
  lastTakeover = {
    items: [...takeoverQueue],
    index: Math.min(lastTakeover?.index ?? 0, takeoverQueue.length - 1),
    reason: takeoverReason,
    serverTs: serverNow(),
    muted: false,
  };
  void invoke('show_takeover', { payload: lastTakeover }).catch((err: unknown) => {
    const message = '接管窗口启动失败：' + (err instanceof Error ? err.message : String(err));
    quiet('log_event', { level: 'error', message });
    flash(message);
  });
}

function dropTakeoverItem(id: string) {
  const i = takeoverQueue.findIndex((p) => p.id === id);
  if (i < 0) return false;
  takeoverQueue.splice(i, 1);
  return true;
}

listen('takeover:ready', () => {
  if (lastTakeover) void emit('takeover:show', lastTakeover);
});

const localHandled = new Map<string, number>();
let platform: 'web' | 'windows' | 'macos' | 'linux' | 'android' = 'web';
const isDesktop = () => platform === 'windows' || platform === 'macos' || platform === 'linux';
let captureStrength: ReminderStrength = 'weak';
let captureStartNow = false;

function selectedWeekdays(raw: string): Set<number> {
  const set = new Set<number>();
  for (const part of raw.split(/[,，\s]+/)) {
    if (!part) continue;
    const n = Number(part);
    if (Number.isInteger(n) && n >= 0 && n <= 6) set.add(n);
  }
  return set;
}

function ruleFieldsHtml(freq: string, rf: RuleFields): string {
  const shown = fieldsFor(freq as Freq);
  if (!shown.length) return '';
  const label = freq === 'yearly' ? '几号' : freq === 'quarterly' ? '每季度几号' : '每月几号';
  const pickedDays = selectedWeekdays(rf.byWeekday);
  return `
    ${shown.includes('interval') ? `
      <div class="rule-grid">
        <label>间隔（分钟）<input class="input" id="f-interval-min" type="number" min="5" max="720" value="${esc(rf.intervalMin)}"></label>
        <label>每日目标<input class="input" id="f-daily-goal" type="number" min="1" max="50" value="${esc(rf.dailyGoal)}" placeholder="不限"></label>
      </div>
      <div class="rule-sub">
        <label>提醒时段
          <input class="input mono" id="f-windows" value="${esc(rf.windows)}" placeholder="${WORKDAY_WINDOWS_TEXT}">
        </label>
        <div class="rule-presets">
          <button type="button" class="btn sm ghost" data-win-preset="${WORKDAY_WINDOWS_TEXT}">工作时段</button>
          <button type="button" class="btn sm ghost" data-win-preset="${ALLDAY_WINDOWS_TEXT}">全天</button>
        </div>
      </div>
      <div class="rule-sub">
        <span class="rule-sub-lbl">开始方式</span>
        <div class="seg">
          <button type="button" data-start-mode="auto" class="${rf.startMode === 'auto' ? 'on' : ''}">到点自动开始</button>
          <button type="button" data-start-mode="manual" class="${rf.startMode === 'manual' ? 'on' : ''}">手动签到后开始</button>
        </div>
        <input type="hidden" id="f-start-mode" value="${esc(rf.startMode)}">
      </div>` : ''}
    ${shown.includes('weekday') ? `
      <div class="wd-chips" id="f-wd-chips">
        ${WEEKDAYS.map((w, i) => `<button type="button" class="wd-chip${pickedDays.has(i) ? ' on' : ''}" data-wd="${i}">周${w}</button>`).join('')}
      </div>
      <input type="hidden" id="f-byday" value="${esc(rf.byWeekday)}">` : ''}
    ${shown.includes('month') || shown.includes('monthday') ? `
      <div class="rule-grid">
        ${shown.includes('month') ? `<label>月份（1-12）<input class="input" id="f-bymonth" type="number" min="1" max="12" value="${esc(rf.byMonth)}"></label>` : ''}
        ${shown.includes('monthday') ? `<label>${label}<input class="input" id="f-bymonthday" type="number" min="1" max="31" value="${esc(rf.byMonthday)}"></label>` : ''}
      </div>` : ''}
    ${shown.includes('dayFilter') ? `
      <div class="rule-sub">
        <div class="ck-fld-head">
          <span class="rule-sub-lbl">生效日期</span>
          <button type="button" class="link-btn" data-act="open-calendar">设置日历</button>
        </div>
        <div class="seg">
          ${(['all', 'workday', 'offday'] as DayFilter[]).map((df) => `
            <button type="button" data-day-filter="${df}" class="${rf.dayFilter === df ? 'on' : ''}">${DAY_FILTER_LABEL[df]}</button>`).join('')}
        </div>
        <input type="hidden" id="f-day-filter" value="${esc(rf.dayFilter)}">
      </div>` : ''}
    <div class="set-actions"><button type="button" class="btn sm tonal" data-act="save-rule">保存重复规则</button></div>`;
}

const control = new FollowupController({
  onNotify: (p, reason, attempt) => {
    // 刚上线已汇总过的老逾期弱提醒，60 秒内不再重复刷单条通知
    if (p.dueAt !== null && serverNow() - p.dueAt > 60_000 && Date.now() - lastWeakDigestAt < 60_000) {
      return;
    }
    ringPing({
      title: p.text,
      body: `${reason}${attempt > 1 ? ` · 第 ${attempt} 次` : ''}`,
    });
  },
  onTakeover: (p, reason) => {
    enqueueTakeover(p, reason, true);
  },
  onStop: (p, reason) => {
    if (dropTakeoverItem(p.id)) showTakeover();
    if (!isLocal() && reason === 'elsewhere' && Date.now() - (localHandled.get(p.id) ?? 0) > 3000) {
      flash('这条已在别的设备上处理掉了');
    }
    void refresh();
  },
});

/* -------------------------------------------------- 登录 / 初始化 */

function renderLogin() {
  const cfg = loadConfig();
  const web = !hasTauri();
  const baseValue = cfg.baseUrl || (web ? location.origin : '');
  document.body.innerHTML = `
  <div class="login">
    <div class="login-card">
      <div class="mark"><i></i></div>
      <h1>DeskAlarm</h1>
      ${switchButton()}
      <form id="form">
        <div>
          <label for="base">服务端地址</label>
          <input class="input" id="base" placeholder="http://192.168.1.10:8091" value="${esc(baseValue)}" spellcheck="false" autocomplete="off">
          <div class="login-row">
            <span class="login-hint" id="probe"></span>
            <button type="button" class="btn sm tonal" id="test">测试连接</button>
          </div>
        </div>
        <div class="row">
          <div><label for="user">用户名</label>
            <input class="input" id="user" autocomplete="username" value="${esc(cfg.user?.username ?? '')}"></div>
          <div><label for="code">密码</label>
            <input class="input" id="code" type="password" autocomplete="current-password"></div>
        </div>
        ${web ? '' : `
        <div><label for="name">这台设备叫什么</label>
          <input class="input" id="name" value="${esc(cfg.deviceName)}"></div>`}
        <div class="login-err" id="err"></div>
        <button class="btn solid login-go" id="go">登录</button>
      </form>
      <div class="login-foot">
        DeskAlarm · 把想做却总被搁置的事推进下去
        <div class="login-row" style="margin-top:8px">
          <button type="button" class="btn sm ghost" id="about-link">关于 / 检查更新</button>
        </div>
      </div>
    </div>
  </div>`;

  wireMode(document, flash, true);
  const err = $<HTMLDivElement>('#err');
  const go = $<HTMLButtonElement>('#go');
  const user = $<HTMLInputElement>('#user');
  const code = $<HTMLInputElement>('#code');
  const base = $<HTMLInputElement>('#base');
  const probe = $<HTMLSpanElement>('#probe');
  const test = $<HTMLButtonElement>('#test');
  (user.value ? code : user).focus();

  const submit = async () => {
    err.textContent = '';
    const norm = normalizeBaseUrl(base.value);
    if (!norm) { err.textContent = '地址格式不对，需要 http:// 或 https:// 开头'; return; }
    const username = user.value.trim();
    if (!username) { err.textContent = '请填用户名'; user.focus(); return; }
    if (!code.value) { err.textContent = '请填密码'; code.focus(); return; }
    go.disabled = true;
    go.textContent = '登录中…';
    try {
      switchServer(norm);
      base.value = norm;
      const name = web ? '' : ($<HTMLInputElement>('#name')?.value.trim() || '我的笔记本');
      const serverPlatform = web ? 'web' : platform === 'macos' ? 'mac' : platform;
      const r = await api.login(username, code.value, name, serverPlatform);
      saveConfig({ user: r.user, deviceName: name, token: r.token, device: r.device });
      boot();
      if (!web && !r.device) flash('服务端没建设备，实时提醒不可用');
    } catch (e) {
      err.textContent = e instanceof ApiError && e.status === 401
        ? '用户名或密码不对' : '连不上服务端，确认地址和服务是否在跑';
      go.disabled = false;
      go.textContent = '登录';
    }
  };

  test.addEventListener('click', async () => {
    const norm = normalizeBaseUrl(base.value);
    if (!norm) { probe.textContent = '地址格式不对'; probe.className = 'login-hint bad'; return; }
    test.disabled = true;
    probe.textContent = '测试中…';
    probe.className = 'login-hint';
    const r = await probeServer(norm);
    test.disabled = false;
    probe.className = `login-hint ${r.ok ? 'ok' : 'bad'}`;
    probe.textContent = r.ok ? `连上了${r.skewMs ? `，时钟差 ${Math.round(r.skewMs / 1000)}s` : ''}` : r.reason;
  });

  $<HTMLFormElement>('#form')!.addEventListener('submit', (ev) => { ev.preventDefault(); void submit(); });
  go.addEventListener('click', () => void submit());
  $<HTMLButtonElement>('#about-link')!.onclick = () => openAbout();
}

function renderSetup() {
  const baseValue = loadConfig().baseUrl;
  document.body.innerHTML = `
  <div class="login">
    <div class="login-card">
      <div class="mark"><i></i></div>
      <h1>初始化管理员</h1>
      <p>首次使用，请创建管理员账号</p>
      ${switchButton()}
      <form id="form">
        <div>
          <label for="base">服务端地址</label>
          <input class="input" id="base" placeholder="http://192.168.1.10:8091" value="${esc(baseValue)}" spellcheck="false" autocomplete="off">
          <div class="login-row">
            <span class="login-hint" id="probe"></span>
            <button type="button" class="btn sm tonal" id="test">测试连接</button>
          </div>
        </div>
        <div><label for="su-user">用户名</label><input class="input" id="su-user" autocomplete="username"></div>
        <div class="row">
          <div><label for="su-pass">密码</label><input class="input" id="su-pass" type="password" autocomplete="new-password"></div>
          <div><label for="su-confirm">确认密码</label><input class="input" id="su-confirm" type="password" autocomplete="new-password"></div>
        </div>
        <div class="login-err" id="err"></div>
        <button class="btn solid login-go" id="go">创建管理员</button>
      </form>
      <div class="login-foot">
        密码至少 8 位，两次输入必须一致。
        <div class="login-row" style="margin-top:8px">
          <button type="button" class="btn sm ghost" id="to-login">已有管理员？去登录</button>
          <button type="button" class="btn sm ghost" id="about-link">关于 / 检查更新</button>
        </div>
      </div>
    </div>
  </div>`;

  wireMode(document, flash, true);
  const err = $<HTMLDivElement>('#err');
  const go = $<HTMLButtonElement>('#go');
  const base = $<HTMLInputElement>('#base');
  const probe = $<HTMLSpanElement>('#probe');
  const test = $<HTMLButtonElement>('#test');
  $<HTMLInputElement>('#su-user').focus();

  const submit = async () => {
    err.textContent = '';
    const norm = normalizeBaseUrl(base.value);
    if (!norm) { err.textContent = '地址格式不对，需要 http:// 或 https:// 开头'; return; }
    const username = $<HTMLInputElement>('#su-user').value.trim();
    const password = $<HTMLInputElement>('#su-pass').value;
    const confirm = $<HTMLInputElement>('#su-confirm').value;
    if (!username) { err.textContent = '请填用户名'; return; }
    if (password.length < 8) { err.textContent = '密码至少 8 位'; return; }
    if (password !== confirm) { err.textContent = '两次密码不一致'; return; }
    go.disabled = true;
    go.textContent = '创建中…';
    try {
      switchServer(norm);
      base.value = norm;
      const machineId = await getMachineId();
      const r = await api.setup({ username, password, confirmPassword: confirm, machineId });
      saveConfig({ token: r.token, user: r.user, device: r.device });
      boot();
    } catch (e) {
      err.textContent = e instanceof ApiError ? e.message : '连不上服务端，确认地址和服务是否在跑';
      go.disabled = false;
      go.textContent = '创建管理员';
    }
  };

  test.addEventListener('click', async () => {
    const norm = normalizeBaseUrl(base.value);
    if (!norm) { probe.textContent = '地址格式不对'; probe.className = 'login-hint bad'; return; }
    test.disabled = true;
    probe.textContent = '测试中…';
    const r = await probeServer(norm);
    test.disabled = false;
    probe.className = `login-hint ${r.ok ? 'ok' : 'bad'}`;
    probe.textContent = r.ok ? '连上了' : r.reason;
  });

  $<HTMLFormElement>('#form').addEventListener('submit', (ev) => { ev.preventDefault(); void submit(); });
  go.addEventListener('click', () => void submit());
  $<HTMLButtonElement>('#to-login')!.onclick = () => renderLogin();
  $<HTMLButtonElement>('#about-link')!.onclick = () => openAbout();
}

/* ------------------------------------------------------------ 主题 */

function renderThemeButton() {
  const btn = document.getElementById('btn-theme');
  if (!btn) return;
  const cur = loadTheme();
  const now = THEMES.find((t) => t.id === cur)!;
  const next = THEMES.find((t) => t.id !== cur)!;
  btn.innerHTML = cur === 'dark' ? ICO.sun(18) : ICO.moon(18);
  btn.title = `当前：${now.label}（${now.hint}），点击切到${next.label}`;
  btn.setAttribute('aria-label', btn.title);
}

function toggleTheme() {
  saveTheme(loadTheme() === 'dark' ? 'morandi' : 'dark');
  renderThemeButton();
  send('theme:changed', { theme: loadTheme() });
}

/* ------------------------------------------------------------ 主界面骨架 */

function renderShell() {
  const u = loadConfig().user;
  const userName = u?.username ?? (isLocal() ? '本地使用' : '?');
  document.body.innerHTML = `
  <div class="app${state.rail ? ' rail' : ''}" id="app-shell">
    <aside class="sidebar">
      <div class="sb-brand">
        <button type="button" class="sb-brand-id" id="btn-brand" title="关于 DeskAlarm / 检查更新">
          <span class="brand-mark">${ICO.brand()}</span>
          <b>DeskAlarm</b>
          <i class="update-dot" id="update-dot" hidden></i>
        </button>
        <span class="sp"></span>
        <button type="button" class="sb-tool-btn sb-collapse" id="btn-rail" title="折叠 / 展开导航栏" aria-label="折叠导航栏">${ICO.panelCollapse(18)}</button>
      </div>

      <div class="sb-scroll" id="sidebar"></div>

      <div class="sb-foot">
        ${u?.role === 'admin' ? `
        <button type="button" class="nav" data-view="dashboard" id="nav-dashboard">
          <span class="nav-ico">${ICO.dashboard(19)}</span><span class="nav-txt">运行状态</span>
        </button>` : ''}
        <div class="sb-user-row">
          <div class="sb-user-id" id="btn-user" title="当前用户设置">
            ${avatar(u?.id, userName)}
            <span class="sb-user-name" title="${esc(userName)}">${esc(userName)}</span>
          </div>
          <div class="sb-tools">
            <button type="button" class="sb-tool-btn" id="btn-theme" title="切换配色"></button>
            <button type="button" class="sb-tool-btn" id="btn-logout" title="退出登录" aria-label="退出登录">${ICO.logout(18)}</button>
          </div>
        </div>
      </div>
    </aside>

    <div class="workspace">
      <div class="skew-banner" id="skew-banner" hidden>
        ${ICO.alert(16)}
        <span id="skew-banner-txt"></span>
      </div>

      <div class="body wide" id="body-grid">
        <main class="list">
          <div class="list-inner">
            <div class="list-head">
              <div>
                <h1 id="vtitle"></h1>
              </div>
            </div>

            <div class="capture-bar" id="capture-bar">
              <div class="capture-in">
                <span class="prompt">${ICO.add(24)}</span>
                <input id="cap" placeholder="例如，明天 15:00 交周报" autocomplete="off">
                <div class="cap-str-seg" id="cap-str-seg">
                  <button type="button" class="on" data-strength="weak" title="到点发通知，未填时间默认 1 天后">弱</button>
                  <button type="button" data-strength="strong" title="到点弹接管窗，未填时间默认 2 小时后">强</button>
                </div>
                <button type="button" class="chip" id="cap-start-now" title="从现在起进入今日「在推进」，不发额外提醒">现在开始</button>
        <button type="button" class="btn sm solid" id="cap-go">记一条</button>
              </div>
              <div class="parse" id="parse" hidden></div>
            </div>

            <div class="list-scroll" id="list"></div>
          </div>
        </main>
        <aside class="editor" id="editor"></aside>
      </div>
    </div>
  </div>`;

  $<HTMLElement>('#btn-user').onclick = () => setView('settings');
  $<HTMLButtonElement>('#btn-rail')!.onclick = () => {
    state.rail = !state.rail;
    localStorage.setItem(RAIL_KEY, state.rail ? '1' : '0');
    const shell = $<HTMLElement>('#app-shell');
    shell.classList.toggle('rail', state.rail);
    shell.classList.toggle('drawer-open', !state.rail);
  };
  $<HTMLButtonElement>('#btn-brand')!.onclick = () => openAbout();
  renderThemeButton();
  $<HTMLButtonElement>('#btn-theme')!.onclick = () => toggleTheme();
  if (isLocal()) document.getElementById('btn-logout')!.remove();
  else $<HTMLButtonElement>('#btn-logout')!.onclick = async () => {
    const ok = await openConfirmDialog({
      title: '退出当前账号？',
      detail: '退出后将停止本机实时提醒，下次启动需要重新登录。',
      confirmText: '退出登录',
      danger: true,
    });
    if (!ok) return;
    clearToken();
    await reloadAfterAccountChange();
  };

  const cap = $<HTMLInputElement>('#cap');
  const parse = $<HTMLDivElement>('#parse');
  const capSeg = $<HTMLDivElement>('#cap-str-seg');
  const syncCapSeg = () => {
    capSeg.querySelectorAll<HTMLButtonElement>('[data-strength]').forEach((b) => {
      const on = b.dataset.strength === captureStrength;
      b.classList.toggle('on', on);
      b.classList.toggle('hot', on && captureStrength === 'strong');
    });
  };
  const preview = () => {
    syncCapSeg();
    const v = cap.value;
    if (!v.trim()) { parse.hidden = true; return; }
    const p = parseInput(v);
    parse.hidden = false;
    parse.innerHTML = `
      <span class="lb">已识别</span>
      <span class="chip ${p.kind === 'text' ? '' : 'hot'}">${esc(p.kindLabel)}</span>
      <span class="chip ${p.remindAt ? 'hot' : ''}">${esc(p.remindAt ? `截止：${p.timeLabel}` : '未填时间 · 按强弱给默认截止')}</span>`;
  };
  cap.addEventListener('input', preview);
  capSeg.addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-strength]');
    if (!b) return;
    captureStrength = b.dataset.strength as ReminderStrength;
    preview();
    cap.focus();
  });
  cap.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') void submitCapture(cap.value); });
  $<HTMLElement>('#cap-start-now')!.onclick = (ev) => {
    captureStartNow = !captureStartNow;
    (ev.currentTarget as HTMLElement).classList.toggle('hot', captureStartNow);
  };
  $<HTMLButtonElement>('#cap-go')!.onclick = () => void submitCapture(cap.value);

  document.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement;
    const open = target.closest<HTMLElement>('[data-open-pursuit]');
    if (open) {
      const id = open.dataset.openPursuit!;
      if (!state.pursuits.some((p) => p.id === id)) {
        void setViewAsync('plan', id);
      } else {
        selectPursuit(id);
      }
      return;
    }
    const b = target.closest<HTMLElement>('[data-view]');
    if (b) setView(b.dataset.view as View);
  });

  $<HTMLElement>('#list').addEventListener('click', onListClick);
  $<HTMLElement>('#editor').addEventListener('click', onEditorClick);
  $<HTMLElement>('#editor').addEventListener('change', onEditorChange);
  $<HTMLElement>('#editor').addEventListener('input', onEditorInput);
  $<HTMLElement>('#editor').addEventListener('keydown', onEditorKeydown);

  document.addEventListener('keydown', onGlobalKeydown);
}

function onGlobalKeydown(ev: KeyboardEvent) {
  if (document.querySelector('.md-mask, .dp-pop, .panel-mask, .abt-mask')) return;
  const active = document.activeElement as HTMLElement | null;
  const typing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT');
  if (ev.key === 'Escape' && state.selected && !typing) {
    state.selected = null;
    renderAll();
    return;
  }
  if (typing || !state.pursuits.length) return;
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    ev.preventDefault();
    const ids = state.pursuits.map((p) => p.id);
    const idx = state.selected ? ids.indexOf(state.selected) : -1;
    const next = ev.key === 'ArrowDown'
      ? ids[Math.min(idx + 1, ids.length - 1)]
      : ids[Math.max(idx - 1, 0)];
    if (next) selectPursuit(next);
  }
}

/* -------------------------------------------------- 更新角标与提示 */

function renderUpdateBadge() {
  const brand = document.getElementById('btn-brand');
  const dot = document.getElementById('update-dot');
  if (!brand || !dot) return;
  const s = updateBadge();
  dot.hidden = !s.available;
  const title = !s.available ? '关于 DeskAlarm / 检查更新'
    : s.ready ? `安装更新 v${s.version}` : `发现新版本 v${s.version}，点击查看`;
  brand.title = title;
  brand.setAttribute('aria-label', title);
}
onUpdateChange(renderUpdateBadge);

let flashTimer: number | null = null;
function flash(text: string, go?: View, pursuitId?: string) {
  let el = document.querySelector<HTMLElement>('#flash');
  if (!el) {
    el = document.createElement('div');
    el.id = 'flash';
    el.className = 'flash';
    document.body.appendChild(el);
  }
  el.innerHTML = `<span>${esc(text)}</span>${
    pursuitId
      ? `<button type="button" class="link" data-open-pursuit="${esc(pursuitId)}">查看这条 →</button>`
      : go ? `<button type="button" class="link" data-view="${go}">查看 →</button>` : ''
  }`;
  el.classList.add('on');
  if (flashTimer !== null) clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => el?.classList.remove('on'), go ? 8000 : 4500);
}

function msgOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;top:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

/* ------------------------------------------------------------ 视图与渲染 */

let dashboardTimer: number | null = null;
let mainHidden = false;
const isMainHidden = () => document.hidden || mainHidden;

function syncMainVisibility() {
  const hidden = isMainHidden();
  document.documentElement.classList.toggle('win-hidden', hidden);
  if (!hidden) {
    tickUrgency();
    if (dashboardTimer !== null || (!isLocal() && !loadConfig().device)) {
      void refresh();
    }
  }
}

function setView(v: View) {
  state.view = v;
  state.selected = null;
  if (dashboardTimer !== null) {
    clearInterval(dashboardTimer);
    dashboardTimer = null;
  }
  if (v === 'dashboard') {
    void refresh();
    dashboardTimer = window.setInterval(() => { if (!isMainHidden()) void refresh(); }, 5_000);
  } else {
    void refresh();
  }
}

async function setViewAsync(v: View, id: string) {
  setView(v);
  await refresh();
  state.selected = id;
  state.followups = [];
  state.followupsState = 'loading';
  state.auditLogs = [];
  state.auditState = 'loading';
  renderAll();
  loadFollowups(id, true);
}

function countAll(): number {
  const counts = state.counts?.counts;
  return counts ? Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0) : 0;
}

function renderSidebar() {
  const overdueCount = state.all.filter((p) => p.status !== 'done' && p.status !== 'archived' && !isCheckinPursuit(p) && p.dueAt !== null && p.dueAt <= serverNow()).length;
  const nav: Array<[View, string, string, number, boolean]> = [
    ['today', '今日待办', ICO.today(19), state.counts?.today ?? 0, overdueCount > 0],
    ['plan', '计划', ICO.plan(19), state.counts?.todo ?? 0, false],
    ['mystats', '推进看板', ICO.stats(19), 0, false],
  ];
  const host = document.getElementById('sidebar');
  if (!host) return;
  host.innerHTML = `
    ${nav.map(([v, label, icon, n, alert]) => `
      <button type="button" class="nav ${state.view === v ? 'on' : ''}" data-view="${v}" title="${label}">
        <span class="nav-ico">${icon}</span>
        <span class="nav-txt">${label}</span>
        ${n ? `<span class="count${alert ? ' alert' : ''}">${n}</span>` : ''}
      </button>`).join('')}
    ${isLocal() ? '' : `<div class="nav-sep"></div>
    <div class="nav-head">协同与设备</div>
    <div class="dev-list">
      ${state.devices.map((d) => `
        <div class="dev-pill" title="${esc(d.platform)} · ${esc(d.lastIp ?? '无 IP')}">
          <span class="sdot ${d.online ? '' : 'off'}"></span>
          <span class="dev-name">${esc(d.name)}</span>
          <span class="dev-st">${d.online ? '在线' : '离线'}</span>
        </div>`).join('') || '<div class="nav-note">暂无在线设备</div>'}
    </div>`}`;

  document.getElementById('nav-dashboard')?.classList.toggle('on', state.view === 'dashboard');
}


function rowHtml(p: Pursuit): string {
  const u = warmthOf(p);
  const isDone = p.status === 'done';
  const isArchived = p.status === 'archived';
  const checkin = isCheckinPursuit(p);
  const actions = rowActions(p.status, p.recurrence);
  const ci = checkin ? checkinSummary(p) : null;

  return `
  <div class="item u-${u}${delayClass(p)}${isDone ? ' done' : ''}${state.selected === p.id ? ' on' : ''}" data-id="${esc(p.id)}" data-u="${u}">
    <div class="it-main">
      <div class="it-time">
        ${entryTime(p, u, ci)}
      </div>
      <div class="it-title">${esc(p.text)}</div>
      <div class="it-meta">
        ${delayTag(p)} ${progressHtml(p)}
        ${p.url ? `<span class="tag" title="${esc(p.url)}">${ICO.link(12)}${esc(hostOf(p.url))}</span>` : ''}
        ${p.path ? `<span class="tag path" title="${esc(p.path)}">${esc(p.path)}</span>` : ''}
      </div>
    </div>
    <div class="it-act">
      ${!isDone && !isArchived ? `
        <button type="button" class="btn icon-only sm hover-act" data-follow="later" data-id="${esc(p.id)}" title="延期">${ICO.clock(15)}</button>
        ${checkin ? '' : `<button type="button" class="btn icon-only sm hover-act" data-follow="smaller" data-id="${esc(p.id)}" title="拆小步骤">${ICO.split(15)}</button>`}` : ''}
      ${actions.map((a) => `<button type="button" class="btn sm ${a === 'done' || a === 'checkin' ? 'tonal' : a === 'archive' ? 'danger' : 'ghost'}" data-follow="${a}" data-id="${esc(p.id)}">${a === 'done' ? completionLabel(p.recurrence) : (a === 'checkin' && ci ? ci.btnLabel : FOLLOWUP_ACTION_LABEL[a])}</button>`).join('')}
      ${isArchived ? `<button type="button" class="btn sm danger" data-del="${esc(p.id)}" title="永久删除">删除</button>` : ''}
    </div>
  </div>`;
}

function groupPursuits(list: Pursuit[]): PursuitGroup[] {
  if (state.view === 'plan' && state.planFilter !== 'plan') return [{ title: '', items: list }];
  return groupForView(list, state.view === 'plan' ? 'plan' : 'today');
}

function projectCards(list: Pursuit[]): string {
  const now = serverNow();
  const map = new Map<string, { name: string; total: number; done: number; nextDueAt: number | null }>();
  for (const p of list) {
    const name = p.project?.trim();
    if (!name) continue;
    const row = map.get(name) ?? { name, total: 0, done: 0, nextDueAt: null };
    row.total++;
    if (p.status === 'done') row.done++;
    if (p.status !== 'done' && p.status !== 'archived' && p.dueAt !== null && p.dueAt > now) {
      row.nextDueAt = row.nextDueAt === null ? p.dueAt : Math.min(row.nextDueAt, p.dueAt);
    }
    map.set(name, row);
  }
  const rows = [...map.values()]
    .sort((a, b) => (a.nextDueAt ?? Infinity) - (b.nextDueAt ?? Infinity) || b.total - a.total)
    .slice(0, 4);
  if (!rows.length) return '';
  return `<div class="projects">${rows.map((r) => `
    <div class="pcard">
      <div class="p-top"><span class="p-name">${esc(r.name)}</span><span class="p-frac mono">${r.total} 条</span></div>
      <div class="p-next">${r.nextDueAt === null ? '暂无后续节点' : `下一个 <b>${esc(dayLabel(r.nextDueAt))} ${hhmm(r.nextDueAt)}</b>`} · 已完成 ${r.done} 条</div>
    </div>`).join('')}</div>`;
}

function checkinStripHtml(): string {
  const now = serverNow();
  const items = checkinStrip(state.all, now);
  if (!items.length) {
    return `<div class="checkin-bar empty-bar">
      <span class="hint">日常打卡（喝水 / 起身 / 护眼）</span>
      <button type="button" class="btn sm ghost" data-new-checkin="1">+ 新建打卡</button>
    </div>`;
  }
  return `<div class="checkin-bar">
    <div class="checkin-head">
      <span>日常打卡（${items.length}）</span>
      <button type="button" class="btn sm ghost" data-new-checkin="1">+ 新建打卡</button>
    </div>
    <div class="checkin-list">
      ${items.map((p) => {
        const ci = checkinSummary(p, now);
        const df = p.recurrence?.dayFilter && p.recurrence.dayFilter !== 'all' ? DAY_FILTER_LABEL[p.recurrence.dayFilter] : '';
        return `<div class="checkin-row${ci.dueNow ? ' due' : ''}${state.selected === p.id ? ' on' : ''}" data-id="${esc(p.id)}">
          <div class="ck-main">
            <div class="ck-top">
              <i class="ck-dot${ci.dueNow ? ' hot' : ci.goalReached ? ' ok' : ''}"></i>
              <span class="ck-title">${esc(p.text)}</span>
              <span class="ck-prog mono">${esc(ci.progressText)}</span>
              ${df ? `<span class="tag">${esc(df)}</span>` : ''}
            </div>
            <div class="ck-sub mono">${esc(ci.nextText)}</div>
          </div>
          <div class="ck-act">
            <button type="button" class="btn sm ${ci.dueNow ? 'solid' : 'tonal'}" data-follow="checkin" data-id="${esc(p.id)}">${esc(ci.btnLabel)}</button>
          </div>
        </div>`;
      }).join('')}
    </div>
  </div>`;
}

function stripHtml(): string {
  const now = serverNow();
  const strip = advanceStrip(state.all, now);
  if (!strip.all) return '';
  return `<div class="strip-head">
    <span>在推进（${strip.all}）· 今天不提醒</span>
  </div>${strip.shown.map((p) => `
    <div class="item strip${delayClass(p)}${state.selected === p.id ? ' on' : ''}" data-id="${esc(p.id)}">
      <div class="it-main">
        <div class="it-time"><span>${esc(advanceDueLabel(p, now))}</span></div>
        <div class="it-title">${esc(p.text)}</div>
        <div class="it-meta">
          ${p.project ? `<span class="pchip">${esc(p.project)}</span>` : ''}
          ${delayTag(p)} ${progressHtml(p)}
        </div>
      </div>
      <div class="it-act">
        <button type="button" class="btn sm ghost" data-follow="later" data-id="${esc(p.id)}">延期</button>
        <button type="button" class="btn sm ghost" data-follow="smaller" data-id="${esc(p.id)}">拆小</button>
        <button type="button" class="btn sm tonal" data-follow="done" data-id="${esc(p.id)}">${completionLabel(p.recurrence)}</button>
      </div>
    </div>`).join('')}
    ${strip.more ? `<div class="strip-more">还有 ${strip.more} 条，去计划按日期查看 →</div>` : ''}`;
}

function remainingWeek(): { week: number; undated: number; next: Pursuit[] } {
  const now = serverNow();
  const end = new Date(now);
  end.setHours(23, 59, 59, 999);
  const weekEnd = end.getTime() + 7 * 86_400_000;
  const ids = advanceStrip(state.all, now).ids;
  const open = state.all.filter((p) =>
    p.status !== 'done' && p.status !== 'archived' && !ids.has(p.id));
  return {
    week: open.filter((p) => p.dueAt !== null && p.dueAt > end.getTime() && p.dueAt <= weekEnd).length,
    undated: open.filter((p) => p.dueAt === null).length,
    next: open.filter((p) => p.dueAt !== null && p.dueAt > end.getTime() && p.dueAt <= weekEnd)
      .sort((a, b) => (a.dueAt ?? 0) - (b.dueAt ?? 0)),
  };
}

function projectRollupHtml(): string {
  const names = [...new Set(state.all.map((p) => p.project?.trim()).filter(Boolean))] as string[];
  if (!names.length) return '';
  const now = serverNow();
  return names.slice(0, 3).map((name) => {
    const all = state.all.filter((p) => p.project?.trim() === name);
    return `<div class="same-list">
      <div class="same-title">${esc(name)} · ${all.length} 项</div>
      ${all.slice(0, 4).map((p) => `<div class="same-row">
        <span class="when mono">${esc(p.dueAt === null ? '未设截止' : advanceDueLabel(p, now))}</span>
        <span class="txt">${esc(p.text)}</span>
      </div>`).join('')}
    </div>`;
  }).join('');
}

function todayBridge(): string {
  const r = remainingWeek();
  if (!r.week && !r.undated) return '';
  const shown = r.next.slice(0, 3);
  const more = r.next.length - shown.length;
  const foot = more > 0 || r.undated
    ? `<div class="b-foot">
        ${more > 0 ? `还有 ${more} 件` : ''}${more > 0 && r.undated ? ' · ' : ''}${r.undated ? `${r.undated} 条没定时间` : ''}
        <button type="button" class="link" data-view="plan">${r.undated ? '去计划安排 →' : '查看计划 →'}</button>
      </div>`
    : '';
  return `<div class="bridge">
    <div class="b-head">
      <span>接下来 7 天</span><span class="b-cnt mono">${r.week} 件</span>
      <button type="button" class="link" data-view="plan">查看计划 →</button>
    </div>
    ${shown.map((p) => `<div class="b-row">
      <span class="b-when mono">${esc(dayLabel(p.dueAt))} ${esc(hhmm(p.dueAt))}</span>
      <span class="b-title">${esc(p.text)}</span>
      ${p.project ? `<span class="pchip">${esc(p.project)}</span>` : ''}
    </div>`).join('')}
    ${foot}
  </div>`;
}

function todayTail(): string {
  const r = remainingWeek();
  if (!r.week && !r.undated) return '';
  return `<div class="b-foot today-tail">
    ${r.week ? `后面 7 天还有 ${r.week} 件` : ''}${r.week && r.undated ? ' · ' : ''}${r.undated ? `${r.undated} 条没定时间` : ''}
    <button type="button" class="link" data-view="plan">查看计划 →</button>
  </div>`;
}

function planFilterBar(): string {
  const count = (s: PursuitStatus) => state.counts?.counts?.[s] ?? 0;
  const items: Array<[PlanFilter, string, number]> = [
    ['plan', '未完成', state.counts?.todo ?? 0],
    ['done', '已完成', count('done')],
    ['archived', '已归档', count('archived')],
  ];
  return `<div class="chip-bar desk-plan-bar">
    ${items.map(([v, label, n]) => `<button type="button" class="f-chip ${state.planFilter === v ? 'on' : ''}" data-plan-filter="${v}">${label} ${n}</button>`).join('')}
  </div>`;
}

function renderList() {
  const box = $<HTMLDivElement>('#list');
  box.closest('.list-inner')?.classList.toggle('board-wide', state.view === 'mystats');
  if (state.view === 'dashboard') { renderDashboard(box); return; }
  if (state.view === 'tokens') { renderTokens(box); return; }
  if (state.view === 'settings') { renderSettingsView(box); return; }
  if (state.view === 'mystats') { renderStatsView(box); return; }

  const isPlan = state.view === 'plan';
  const emptyCopy: [string, string] = state.view === 'today'
    ? [ICO.today(24), '今日无到期事项']
    : state.planFilter === 'done'
      ? [ICO.done(24), '暂无已完成事项']
      : state.planFilter === 'archived'
        ? [ICO.archive(24), '暂无归档']
        : [ICO.plan(24), '暂无计划'];
  const planBar = isPlan ? planFilterBar() : '';
  const checkins = state.view === 'today' ? checkinStripHtml() : '';
  const strip = state.view === 'today' ? stripHtml() : '';
  if (!state.pursuits.length) {
    const [ico, title] = emptyCopy;
    const bridge = state.view === 'today' ? todayBridge() : '';
    box.innerHTML = `${planBar}${checkins}<div class="empty"><div class="empty-ico">${ico}</div><b>${title}</b></div>${bridge}${strip}`;
    return;
  }

  const cards = isPlan && state.planFilter === 'plan' ? projectCards(state.all) + projectRollupHtml() : '';
  const groups = groupPursuits(state.pursuits);
  const tail = state.view === 'today' ? todayTail() : '';
  box.innerHTML = `${planBar}${checkins}${cards}${groups.map((g) => `
    ${g.title ? `<div class="group${g.hot ? ' hot' : ''}"><span>${g.title}</span><span class="g-cnt">${g.items.length}</span><span class="line"></span></div>` : ''}
    ${g.items.map(rowHtml).join('')}`).join('')}${strip}${tail}`;
}

/* ------------------------------------------------------------ 动态详情面板 */

function findPursuit(id: string | null): Pursuit | undefined {
  if (!id) return undefined;
  return state.pursuits.find((p) => p.id === id)
    ?? state.all.find((p) => p.id === id)
    ?? state.focus?.items.find((i) => i.pursuit.id === id)?.pursuit;
}

function renderEditor() {
  const box = $<HTMLElement>('#editor');
  const p = findPursuit(state.selected);
  const focused = document.activeElement as HTMLElement | null;
  if (p && focused && box.contains(focused) &&
      focused.matches('input:not([type=checkbox]), textarea')) return;

  if (!p) {
    box.innerHTML = '';
    return;
  }

  const freq = p.recurrence?.freq ?? 'none';
  const rf = ruleFields(p.recurrence);
  const ruleFieldsShown = fieldsFor(freq);
  const due = p.dueAt === null ? '未设截止' : `${dayLabel(p.dueAt)} ${hhmm(p.dueAt)}`;
  const rawLead = (p as { startLead?: StartLead }).startLead;
  const lead = rawLead ?? 'due';
  // 归档是终点：字段全部只读，只留克隆与删除，避免在归档记录上继续「修」
  const locked = p.status === 'archived';
  const ro = locked ? ' disabled' : '';
  const secBtns: string[] = [];
  for (const a of (['checkin', 'later', 'smaller'] as FollowupAction[])) {
    if (actionsFor(p.status, p.recurrence).includes(a)) {
      secBtns.push(`<button type="button" class="btn sm ${a === 'checkin' ? 'tonal' : 'ed-foot-action'}" data-act="follow-${a}">${FOLLOWUP_ACTION_LABEL[a]}</button>`);
    }
  }
  secBtns.push(`<button type="button" class="btn sm ed-foot-action" data-act="clone">${ICO.clone(14)}克隆</button>`);

  box.innerHTML = `
    <div class="ed-head">
      <b>推进详情</b>
      ${locked ? '' : `<span class="ed-saved" id="ed-saved" role="status">${editSaves.get(p.id)?.status ?? '文字自动保存'}</span><button class="btn sm tonal" type="button" data-act="retry-editor" ${editSaves.get(p.id)?.status === '未保存 · 可重试' ? '' : 'hidden'}>重试</button>`}
      <button type="button" class="btn icon-only sm" data-act="close-editor" title="收起详情 (Esc)" aria-label="收起详情">${ICO.close(16)}</button>
    </div>
    <div class="ed-body">
      ${locked ? `<div class="ed-locked">${ICO.archive(15)}<span>已归档 · 只读</span></div>` : ''}
      <div class="fld"><label for="f-text">事项内容</label>
        <textarea class="ed-title-input" id="f-text" rows="2"${ro}>${esc(p.text)}</textarea></div>

      <div class="fld"><label for="f-project">项目</label>
        <input class="input" id="f-project" list="project-list" value="${esc(p.project ?? '')}" placeholder="例如：论文、装修" autocomplete="off"${ro}>
        <datalist id="project-list">${[...new Set(state.all.map((x) => x.project?.trim()).filter(Boolean))].map((n) => `<option value="${esc(n!)}"></option>`).join('')}</datalist></div>

      <div class="fld"><label>提醒类型</label>
        <div class="seg${locked ? ' seg-locked' : ''}">
          <button type="button" data-strength="weak" class="${p.strength === 'weak' ? 'on' : ''}"${ro} title="到点发通知，未填时间默认 1 天后">弱提醒</button>
          <button type="button" data-strength="strong" class="${p.strength === 'strong' ? 'on hot' : ''}"${ro} title="到点弹接管窗，未填时间默认 2 小时后">${ICO.bolt(13)}强提醒</button>
        </div></div>

      <div class="fld"><label>截止时间</label>
        <div class="when-wrap">
          <button type="button" class="input when-btn" id="f-when"${ro}>
            <span class="mono">${esc(due)}</span><span class="when-edit">修改</span>
          </button>
          ${p.dueAt !== null && !locked ? `<button type="button" class="btn icon-only sm ghost" data-act="clear-due" title="清除截止">${ICO.close(14)}</button>` : ''}
        </div></div>

      <div class="fld"><label>提前出现在今日</label>
        <div class="seg${locked ? ' seg-locked' : ''}">
          ${([['due', '截止当天'], ['d1', '提前 1 天'], ['d3', '提前 3 天'], ['d7', '提前 1 周'], ['now', '现在开始']] as Array<[StartLead, string]>)
            .map(([v, label]) => `<button type="button" data-start-lead="${v}" class="${lead === v ? 'on' : ''}"${ro}>${label}</button>`).join('')}
        </div>
        ${rawLead === undefined ? '<div class="hint">请更新服务端后再设置</div>' : ''}
      </div>

      <div class="fld"><label>步骤清单${p.steps.length ? `（${p.steps.filter((s) => s.state === 'done').length}/${p.steps.length}）` : ''}</label>
        <div class="steps">
          ${p.steps.length ? p.steps.map((s) => `
            <div class="step ${s.state === 'done' ? 'done' : ''}">
              <input type="checkbox" data-step="${esc(s.id)}" ${s.state === 'done' ? 'checked' : ''}${ro} title="标记完成">
              <input class="step-text" data-step-text="${esc(s.id)}" value="${esc(s.text)}" aria-label="步骤文字"${ro}>
              ${locked ? '' : `<button type="button" class="step-del" data-step-del="${esc(s.id)}" title="删除步骤" aria-label="删除步骤">${ICO.close(14)}</button>`}
            </div>`).join('')
            : ''}
        </div>
        ${locked ? '' : `<div class="add-step">
          <input class="input" id="new-step" placeholder="下一步">
          <button type="button" class="btn sm tonal" data-act="add-step">添加</button>
        </div>`}</div>

      <div class="fld"><label for="f-note">备注</label>
        <textarea class="input ed-textarea" id="f-note" rows="3"${ro}>${esc(p.note ?? '')}</textarea></div>

      <div class="fld"><label>重复规则</label>
        <button type="button" class="input trigger" id="f-freq" data-v="${freq}"${ro}>
          <span class="trigger-label">${FREQ_LABEL[freq]}</span>
          <span class="trigger-arrow">${ICO.chevronDown(15)}</span></button>
        <div id="f-rule-extra" class="${locked ? 'ed-locked-block' : ''}" ${ruleFieldsShown.length === 0 ? 'hidden' : ''}>${ruleFieldsHtml(freq, rf)}</div></div>

      <div class="fld" id="f-timeline"><label>推进时间线</label>${timelineHtml(p)}</div>
      <div class="fld" id="f-audit"${auditHtml() ? '' : ' hidden'}>${auditHtml()}</div>
    </div>

    <div class="ed-foot">
      <div class="ed-foot-bar">
        <div class="ed-foot-actions">${secBtns.join('')}</div>
        <button type="button" class="btn icon-only sm ghost ed-foot-more" data-act="more" title="更多操作" aria-label="更多操作">···</button>
      </div>
    </div>`;

  const when = $<HTMLButtonElement>('#f-when');
  if (when) when.onclick = () => openWhenPicker(p, when);
  const freqBtn = $<HTMLButtonElement>('#f-freq');
  if (freqBtn) freqBtn.onclick = (ev) => {
    const items = (Object.keys(FREQ_LABEL) as Array<keyof typeof FREQ_LABEL>)
      .map((v) => ({ value: v, label: FREQ_LABEL[v] }));
    openDropdown(ev.currentTarget as HTMLElement, items, freqBtn.dataset.v ?? freq, (v) => {
      const key = v as Freq;
      const current: RuleFields = {
        byWeekday: $<HTMLInputElement>('#f-byday')?.value ?? rf.byWeekday,
        byMonthday: $<HTMLInputElement>('#f-bymonthday')?.value ?? rf.byMonthday,
        byMonth: $<HTMLInputElement>('#f-bymonth')?.value ?? rf.byMonth,
        dayFilter: (($<HTMLInputElement>('#f-day-filter')?.value ?? rf.dayFilter) || 'all') as DayFilter,
        intervalMin: $<HTMLInputElement>('#f-interval-min')?.value ?? rf.intervalMin,
        windows: $<HTMLInputElement>('#f-windows')?.value ?? rf.windows,
        startMode: (($<HTMLInputElement>('#f-start-mode')?.value ?? rf.startMode) === 'manual' ? 'manual' : 'auto'),
        dailyGoal: $<HTMLInputElement>('#f-daily-goal')?.value ?? rf.dailyGoal,
      };
      freqBtn.dataset.v = v;
      const label = freqBtn.querySelector<HTMLElement>('.trigger-label');
      if (label) label.textContent = FREQ_LABEL[key];
      const extra = $<HTMLElement>('#f-rule-extra');
      if (extra) {
        extra.innerHTML = ruleFieldsHtml(v, current);
        extra.hidden = fieldsFor(key).length === 0;
      }
      if (key === 'none') {
        queueEditorPatch(p.id, { recurrence: buildRecurrence(key, current) });
      }
    });
  };
}

function renderAll() {
  if (!document.getElementById('list')) return;
  const isFullPage = state.view === 'settings' ||
    state.view === 'mystats' || state.view === 'dashboard' || state.view === 'tokens';
  const showCapture = state.view === 'today' || state.view === 'plan';
  const capBar = document.getElementById('capture-bar');
  if (capBar) capBar.hidden = !showCapture;

  const hasDetail = !isFullPage && Boolean(findPursuit(state.selected));
  $<HTMLElement>('#body-grid')!.classList.toggle('wide', !hasDetail);

  $<HTMLElement>('#vtitle')!.textContent = VIEWS[state.view];

  const listTop = document.querySelector<HTMLElement>('.list-scroll')?.scrollTop ?? 0;
  const editorTop = document.querySelector<HTMLElement>('.ed-body')?.scrollTop ?? 0;
  renderSidebar();
  renderList();
  if (!hasDetail) $<HTMLElement>('#editor')!.innerHTML = '';
  else renderEditor();
  const listBox = document.querySelector<HTMLElement>('.list-scroll');
  if (listBox) listBox.scrollTop = listTop;
  const editorBox = document.querySelector<HTMLElement>('.ed-body');
  if (editorBox) editorBox.scrollTop = editorTop;
  renderSkew();
}

function tickUrgency() {
  const box = document.getElementById('list');
  if (!box) return;
  for (const p of state.pursuits) {
    const row = box.querySelector<HTMLElement>(`.item[data-id="${CSS.escape(p.id)}"]`);
    if (!row) continue;
    const u = warmthOf(p);
    if (row.dataset.u === u) continue;
    row.dataset.u = u;
    row.classList.remove('u-none', 'u-soon', 'u-close', 'u-due', 'u-over');
    row.classList.add(`u-${u}`);
    const t = row.querySelector<HTMLElement>('.it-time');
    if (t) {
      t.innerHTML = entryTime(p, u, isCheckinPursuit(p) ? checkinSummary(p) : null);
    }
  }
}

/* ------------------------------------------------------------ 设置页 */

const CLOSE_KEY = 'deskalarm.closeBehavior';
const LOG_KEY = 'deskalarm.logPolicy';
const DEFAULT_LOG_POLICY: LogPolicy = { level: 'info', enabled: true, retentionDays: 7 };

interface LogPolicy { level: 'debug' | 'info' | 'warn' | 'error'; enabled: boolean; retentionDays: number }

function closeBehavior(): 'quit' | 'tray' {
  return localStorage.getItem(CLOSE_KEY) === 'quit' ? 'quit' : 'tray';
}

const hhmmOfMin = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const minOfHhmm = (v: string) => {
  const [h, m] = v.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

function renderSettingsView(box: HTMLElement) {
  const existing = box.querySelector('.settings');
  if (existing && existing.childElementCount) return;
  const user = loadConfig().user;
  const admin = user?.role === 'admin';
  const s = loadConfig().settings;
  const cb = closeBehavior();
  const userCard = user ? `
    <section class="set-card set-user-card">
      ${avatar(user.id, user.username)}
      <div class="su-info">
        <b>${esc(user.username)}</b>
        <div class="su-meta">
          <span class="su-role">${admin ? '管理员' : '普通用户'}</span>
          <span class="mono">ID ${esc(user.id.slice(0, 8))}</span>
          <span>加入于 ${new Date(user.createdAt).toLocaleDateString('zh-CN')}</span>
        </div>
      </div>
    </section>` : '';
  box.innerHTML = `
  <div class="settings">
    ${modeCard()}
    ${userCard}
    <section class="set-card">
      <h2>常规与外观</h2>
      <div class="set-row"><div><b>配色主题</b><small>当前：<span id="set-theme"></span><br>头像颜色跟随账号，切换主题时调整明暗。</small></div>
        <button type="button" class="btn sm tonal" id="set-theme-btn"></button></div>
      <div class="set-row"><div><b>服务端地址</b><small>${esc(loadConfig().baseUrl || '未配置')} · <span id="set-conn" class="set-conn">连接中…</span> · 换地址会清掉当前登录</small></div>
        <button type="button" class="btn sm tonal" id="set-server">切换服务端</button></div>
      <div class="set-row"><div><b>关闭主窗口</b></div>
        <button type="button" class="input trigger" style="width:168px" id="set-close" data-v="${cb}"><span class="trigger-label">${cb === 'quit' ? '退出程序' : '隐藏到托盘'}</span><span class="trigger-arrow">${ICO.chevronDown(15)}</span></button></div>
      ${isDesktop() ? `<div class="set-row"><div><b>快速记快捷键</b><small>留空恢复默认</small></div>
        <div style="display:flex;gap:8px;align-items:center">
          <input class="input mono" id="set-hotkey" style="width:168px" spellcheck="false" autocomplete="off">
          <button type="button" class="btn sm tonal" id="set-hotkey-save">保存</button>
          <span id="hotkey-msg" class="hint"></span>
        </div></div>` : ''}
      ${isDesktop() ? `<div class="set-row"><div><b>开机自启</b><small>启动后最小化到托盘</small></div>
        <input type="checkbox" class="switch" id="set-auto"></div>` : ''}
      <div class="set-row"><div><b>自动检查更新</b><small>仅提示，不自动安装</small></div>
        <input type="checkbox" class="switch" id="set-auto-update"></div>
      <div class="set-row"><div><b>关于 / 更新</b></div>
        <button type="button" class="btn sm ghost" id="set-about">打开关于</button></div>
    </section>

    <section class="set-card" id="set-pace">
      <h2>推进节奏${isLocal() ? '（仅本机）' : '（跨设备同步）'}</h2>
      <div class="set-grid">
        <label>逾期多少天自动归档<input class="input" id="set-archive-days" type="number" min="1" value="${s.archiveAfterDays}"></label>
        <label>每日聚焦时刻<button type="button" class="input trigger" id="set-focus-at" data-v="${hhmmOfMin(s.focusAtMin)}"><span class="trigger-label mono">${hhmmOfMin(s.focusAtMin)}</span><span class="trigger-arrow">${ICO.clock(15)}</span></button></label>
        <label>静音开始<button type="button" class="input trigger" id="set-quiet-start" data-v="${hhmmOfMin(s.quietStartMin)}"><span class="trigger-label mono">${hhmmOfMin(s.quietStartMin)}</span><span class="trigger-arrow">${ICO.clock(15)}</span></button></label>
        <label>静音结束<button type="button" class="input trigger" id="set-quiet-end" data-v="${hhmmOfMin(s.quietEndMin)}"><span class="trigger-label mono">${hhmmOfMin(s.quietEndMin)}</span><span class="trigger-arrow">${ICO.clock(15)}</span></button></label>
        <label>提示音<button type="button" class="input trigger" id="set-sound" data-v="${s.sound}"><span class="trigger-label">${s.sound === 'none' ? '静音' : s.sound === 'custom' ? '自定义' : '系统提示音'}</span><span class="trigger-arrow">${ICO.chevronDown(15)}</span></button></label>
      </div>
      <div class="set-actions"><button type="button" class="btn solid sm" id="set-save">保存推进设置</button><span id="set-msg" class="hint"></span></div>
    </section>

    <section class="set-card" id="set-calendar">
      <h2>工作日历</h2>
      <div id="set-calendar-host"></div>
    </section>

    ${isLocal() ? '' : `<section class="set-card" id="set-automation">
      <h2>自动化与接入</h2>
      <div class="set-row">
        <div><b>Agent 令牌</b><small>供 MCP 与 Agent REST API 使用，可签发或撤销当前账号的令牌。</small></div>
        <button type="button" class="btn sm tonal" id="set-tokens">管理令牌</button>
      </div>
    </section>`}

    <section class="set-card">
      <h2>提醒与设备自检</h2>
      <div class="set-row">
        <div><b>测试提醒</b><small>强提醒需点击处理，回车无效。测试也遵守静音时段。</small></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn sm tonal" data-test-strength="weak">测试弱提醒</button>
          <button type="button" class="btn sm tonal-hot" data-test-strength="strong">${ICO.bolt(13)}测试强提醒</button>
          <button type="button" class="btn sm ghost" id="set-ping">试响</button>
        </div>
      </div>
      <div id="set-devices" class="dev-table"></div>
    </section>

    ${admin ? `<section class="set-card">
      <h2>用户管理</h2>
      <div class="set-grid">
        <label>用户名<input class="input" id="usr-name" autocomplete="off"></label>
        <label>密码（至少 8 位）<input class="input" id="usr-pass" type="password" autocomplete="new-password"></label>
        <label>确认密码<input class="input" id="usr-pass2" type="password" autocomplete="new-password"></label>
      </div>
      <div class="set-actions"><button type="button" class="btn solid sm" id="usr-add">创建用户</button><span id="usr-msg" class="hint"></span></div>
      <div id="set-users" class="dev-table"></div>
    </section>` : ''}

    <section class="set-card">
      <h2>本地日志</h2>
      <div class="set-grid">
        <label>级别<button type="button" class="input trigger" id="log-level" data-v="info"><span class="trigger-label">info</span><span class="trigger-arrow">${ICO.chevronDown(15)}</span></button></label>
        <label>保留天数<input class="input" id="log-days" type="number" min="1" max="90" value="7"></label>
      </div>
      <div class="set-row"><div><b>写入本地文件</b></div>
        <input type="checkbox" class="switch" id="log-enabled"></div>
      <div class="set-actions">
        <button type="button" class="btn sm tonal" id="log-save">保存日志设置</button>
        <button type="button" class="btn sm ghost" id="log-open">打开日志目录</button>
        <span id="log-msg" class="hint"></span>
      </div>
    </section>
  </div>`;

  const paintThemeRow = () => {
    const t = THEMES.find((x) => x.id === loadTheme())!;
    const other = THEMES.find((x) => x.id !== loadTheme())!;
    $<HTMLElement>('#set-theme').textContent = `${t.label}（${t.hint}）`;
    $<HTMLButtonElement>('#set-theme-btn').textContent = `切换到${other.label}`;
  };
  paintThemeRow();
  paintConnStatus();
  $<HTMLButtonElement>('#set-theme-btn').onclick = () => { toggleTheme(); paintThemeRow(); };
  if (isDesktop()) {
    const hotkeyInput = $<HTMLInputElement>('#set-hotkey');
    void native<string>('get_capture_hotkey').then((v) => { if (v) hotkeyInput.value = v; });
    $<HTMLButtonElement>('#set-hotkey-save').onclick = () => {
      void native<string>('set_capture_hotkey', { accelerator: hotkeyInput.value }).then((saved) => {
        if (!saved) return;
        hotkeyInput.value = saved;
        $<HTMLElement>('#hotkey-msg').textContent = '已生效';
      });
    };
  }
  wireMode(box, flash);
  if (isLocal()) {
    box.querySelector('#set-server')?.closest('.set-row')?.remove();
    box.querySelector('#set-auto-update')?.closest('.set-row')?.setAttribute('style','display:none');
    box.querySelector('#set-devices')?.remove();
  } else $<HTMLButtonElement>('#set-server').onclick = () => openServerPanel();
  $<HTMLButtonElement>('#set-close').onclick = (ev) => {
    openDropdown(ev.currentTarget as HTMLElement, [
      { value: 'tray', label: '隐藏到托盘' }, { value: 'quit', label: '退出程序' },
    ], closeBehavior(), (v) => {
      const b = $<HTMLButtonElement>('#set-close');
      b.dataset.v = v;
      b.querySelector<HTMLElement>('.trigger-label')!.textContent = v === 'quit' ? '退出程序' : '隐藏到托盘';
      localStorage.setItem(CLOSE_KEY, v);
      void native('set_close_behavior', { behavior: v });
    });
  };
  const autoUpdate = $<HTMLInputElement>('#set-auto-update');
  autoUpdate.checked = autoUpdateEnabled();
  autoUpdate.onchange = () => setAutoUpdate(autoUpdate.checked);
  for (const id of ['set-quiet-start', 'set-quiet-end', 'set-focus-at'] as const) {
    $<HTMLButtonElement>(`#${id}`).onclick = (ev) => {
      const b = ev.currentTarget as HTMLElement;
      openTimePicker(b, b.dataset.v || '00:00', (v) => {
        b.dataset.v = v;
        b.querySelector<HTMLElement>('.trigger-label')!.textContent = v;
      });
    };
  }
  $<HTMLButtonElement>('#set-sound').onclick = (ev) => {
    const b = ev.currentTarget as HTMLElement;
    openDropdown(b, [
      { value: 'system', label: '系统提示音' }, { value: 'custom', label: '自定义' }, { value: 'none', label: '静音' },
    ], b.dataset.v ?? 'system', (v) => {
      b.dataset.v = v;
      b.querySelector<HTMLElement>('.trigger-label')!.textContent =
        v === 'none' ? '静音' : v === 'custom' ? '自定义' : '系统提示音';
    });
  };
  $<HTMLButtonElement>('#log-level').onclick = (ev) => {
    const b = ev.currentTarget as HTMLElement;
    openDropdown(b, [
      { value: 'debug', label: 'debug' }, { value: 'info', label: 'info' },
      { value: 'warn', label: 'warn' }, { value: 'error', label: 'error' },
    ], b.dataset.v ?? 'info', (v) => {
      b.dataset.v = v;
      b.querySelector<HTMLElement>('.trigger-label')!.textContent = v;
    });
  };
  renderUpdateBadge();
  const auto = document.getElementById('set-auto') as HTMLInputElement | null;
  if (auto) {
    void native<boolean>('is_autostart_enabled').then((on) => { if (on !== null) auto.checked = on; });
    auto.onchange = () => void native('set_autostart', { enable: auto.checked });
  }
  $<HTMLButtonElement>('#set-about').onclick = () => openAbout();
  $<HTMLButtonElement>('#set-ping').onclick = () => void native('ping', { title: '试响', body: '能听到声音就说明这台设备通知正常' });
  $<HTMLButtonElement>('#set-save').onclick = () => void saveSettingsForm();
  const tokensBtn = document.getElementById('set-tokens') as HTMLButtonElement | null;
  if (tokensBtn) tokensBtn.onclick = () => setView('tokens');
  const calHost = box.querySelector<HTMLElement>('#set-calendar-host');
  if (calHost) mountWorkCalendar(calHost, s.calendar, { onSaved: () => void refresh() });
  $<HTMLButtonElement>('#log-save').onclick = () => void saveLogPolicy();
  $<HTMLButtonElement>('#log-open').onclick = () => void nativeOk('open_logs_dir');
  box.querySelectorAll<HTMLElement>('[data-test-strength]').forEach((b) => {
    b.onclick = () => testFollowup(b.dataset.testStrength === 'strong' ? 'strong' : 'weak');
  });
  if (admin) {
    $<HTMLButtonElement>('#usr-add').onclick = () => void addUser();
    $<HTMLElement>('#set-users').addEventListener('click', async (ev) => {
      const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-user]');
      if (!b) return;
      const id = b.dataset.user!;
      const act = b.dataset.act;
      if (act === 'del') {
        const ok = await openConfirmDialog({
          title: '删除这个用户？',
          detail: '该用户的全部推进项、设备和会话都会被一并删除且无法恢复。',
          confirmText: '永久删除',
          danger: true,
        });
        if (!ok) return;
      }
      const req = act === 'del' ? api.deleteUser(id)
        : api.updateUser(id, { disabled: act === 'disable' });
      void req.then(reloadUsers).catch((e) => {
        $<HTMLElement>('#usr-msg').textContent = msgOf(e);
      });
    });
    void reloadUsers();
  }
  void reloadPageData();
}

async function saveSettingsForm() {
  const msg = $<HTMLElement>('#set-msg');
  const val = (id: string) => $<HTMLInputElement>(`#${id}`).value;
  const patch: Partial<Settings> = {
    archiveAfterDays: Math.max(1, Number(val('set-archive-days'))),
    quietStartMin: minOfHhmm($<HTMLButtonElement>('#set-quiet-start').dataset.v ?? '23:30'),
    quietEndMin: minOfHhmm($<HTMLButtonElement>('#set-quiet-end').dataset.v ?? '07:00'),
    focusAtMin: minOfHhmm($<HTMLButtonElement>('#set-focus-at').dataset.v ?? '09:00'),
    sound: ($<HTMLButtonElement>('#set-sound').dataset.v ?? 'system') as Settings['sound'],
  };
  msg.textContent = '保存中…';
  try {
    const r = await api.patchSettings(patch);
    saveConfig({ settings: r.settings });
    msg.textContent = isLocal() ? '已保存到本机' : '已保存，所有设备同步生效';
  } catch (e) { msg.textContent = msgOf(e); }
}

function testFollowup(strength: 'strong' | 'weak') {
  const now = serverNow();
  const id = `test-${strength}-${now}`;
  const fake: Pursuit = {
    id, userId: '', text: `${strength === 'strong' ? '强' : '弱'}提醒测试：核对今日核心交付物`,
    note: '这是本地模拟测试，不会修改服务端任何记录。', kind: 'text', url: null, path: null, project: null,
    strength, importance: importanceForStrength(strength), dueAt: now, startLead: 'due',
    recurrence: null, context: null, commitment: null,
    status: 'active', importanceSort: 0, version: 1, createdAt: now, updatedAt: now,
    completedAt: null, lastActivityAt: now,
    progress: 0.3, stalenessMs: 0, weight: 0,
    steps: [
      { id: 't0', pursuitId: id, text: '已完成的准备步骤', position: 0, state: 'done', doneAt: now, createdAt: now },
      { id: 't1', pursuitId: id, text: '先完成当前最关键的第一步', position: 1, state: 'todo', doneAt: null, createdAt: now },
    ],
    deviceIds: [], source: 'app',
  };
  const fired = control.fire(fake, levelForStrength(strength), '这是测试，不会改你的数据', 'in_app');
  flash(fired ? `已请求${strength === 'strong' ? '强' : '弱'}提醒` : '当前为静音时段，未触发测试提醒');
}

async function loadSettingsForm() {
  try {
    const { settings } = await api.settings();
    saveConfig({ settings });
  } catch { /* 保留本地缓存 */ }
}

function renderDeviceRows() {
  const box = document.getElementById('set-devices');
  if (!box) return;
  box.innerHTML = state.devices.map((d) => `
    <div class="dev-row">
      <span class="sdot ${d.online ? '' : 'off'}"></span>
      <b>${esc(d.name)}</b><span class="mono">${esc(d.lastIp ?? '—')}</span>
      <span>${d.online ? '在线' : '离线'}</span><span class="hint">${esc(d.platform)}</span>
    </div>`).join('') || '<div class="hint" style="padding:10px 0">暂无设备记录</div>';
}

async function reloadUsers() {
  const box = document.getElementById('set-users');
  if (!box) return;
  try {
    const { users } = await api.users();
    const me = loadConfig().user?.id;
    box.innerHTML = users.map((u) => `
      <div class="dev-row">
        <b>${avatar(u.id, u.username)}${esc(u.username)}</b><span>${u.role === 'admin' ? '管理员' : '普通用户'}</span>
        <span>${u.disabled ? '已禁用' : '正常'}</span>
        ${u.id === me ? '<span class="hint">当前账号</span>' : `
          <button type="button" class="btn sm tonal" data-user="${esc(u.id)}" data-act="${u.disabled ? 'enable' : 'disable'}">${u.disabled ? '启用' : '禁用'}</button>
          <button type="button" class="btn sm danger" data-user="${esc(u.id)}" data-act="del">删除</button>`}
      </div>`).join('');
  } catch (e) { $<HTMLElement>('#usr-msg').textContent = msgOf(e); }
}

async function addUser() {
  const msg = $<HTMLElement>('#usr-msg');
  const username = $<HTMLInputElement>('#usr-name').value.trim();
  const password = $<HTMLInputElement>('#usr-pass').value;
  const confirmPassword = $<HTMLInputElement>('#usr-pass2').value;
  if (!username || password.length < 8) { msg.textContent = '用户名必填，密码至少 8 位'; return; }
  if (password !== confirmPassword) { msg.textContent = '两次密码不一致'; return; }
  try {
    await api.createUser({ username, password, confirmPassword });
    $<HTMLInputElement>('#usr-name').value = '';
    $<HTMLInputElement>('#usr-pass').value = '';
    $<HTMLInputElement>('#usr-pass2').value = '';
    msg.textContent = '已创建';
    void reloadUsers();
  } catch (e) { msg.textContent = msgOf(e); }
}

async function loadLogPolicy() {
  const p = await native<LogPolicy>('get_log_policy');
  if (!p) return;
  const b = document.getElementById('log-level') as HTMLButtonElement | null;
  if (b) {
    b.dataset.v = p.level;
    b.querySelector<HTMLElement>('.trigger-label')!.textContent = p.level;
  }
  const days = document.getElementById('log-days') as HTMLInputElement | null;
  if (days) days.value = String(p.retentionDays);
  const enabled = document.getElementById('log-enabled') as HTMLInputElement | null;
  if (enabled) enabled.checked = p.enabled;
  localStorage.setItem(LOG_KEY, JSON.stringify(p));
}

async function saveLogPolicy() {
  const msg = $<HTMLElement>('#log-msg');
  const p: LogPolicy = {
    level: ($<HTMLButtonElement>('#log-level').dataset.v ?? DEFAULT_LOG_POLICY.level) as LogPolicy['level'],
    retentionDays: Number($<HTMLInputElement>('#log-days').value) || DEFAULT_LOG_POLICY.retentionDays,
    enabled: $<HTMLInputElement>('#log-enabled').checked,
  };
  const ok = await nativeOk('set_log_policy', {
    level: p.level, enabled: p.enabled, retentionDays: p.retentionDays,
  });
  msg.textContent = ok ? '已保存' : '保存失败';
  if (ok) localStorage.setItem(LOG_KEY, JSON.stringify(p));
}

async function reloadPageData() {
  await Promise.allSettled([loadSettingsForm(), loadLogPolicy(), loadStats(), renderDeviceRows()]);
}

/* ------------------------------------------------------------ 推进看板 */

const DASH_WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const STALE_DAY_MS = 24 * 60 * 60_000;
let boardScope: DashboardScope = 'week';
let boardMonthOffset = 0;
let boardSelectedDay: number | null = null;

function boardShortWhen(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${hhmm(ts)}`;
}

function boardWeekRange(start: number, end: number): string {
  const s = new Date(start);
  const e = new Date(end - 1);
  return s.getMonth() === e.getMonth()
    ? `${s.getMonth() + 1} 月 ${s.getDate()} 日 – ${e.getDate()} 日`
    : `${s.getMonth() + 1} 月 ${s.getDate()} 日 – ${e.getMonth() + 1} 月 ${e.getDate()} 日`;
}

function boardMonthLabel(start: number): string {
  const d = new Date(start);
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`;
}

function boardCalendarInfo(ts: number) {
  const resolved = resolveCalendarDay(dayKeyOf(ts), loadConfig().settings.calendar);
  const mark = !resolved.isWorkday ? '休' : resolved.source !== 'weekly' ? '班' : '';
  const title = `${resolved.isWorkday ? '工作日' : '休息日'}${resolved.label ? ` · ${resolved.label}` : ''}`;
  return { resolved, mark, title };
}

function boardCalendarTitle(info: ReturnType<typeof boardCalendarInfo>): string {
  return info.title;
}

function boardTaskHtml(item: DashboardTaskItem, showStar = true): string {
  const p = item.pursuit;
  const done = item.done;
  const star = showStar && p.strength === 'strong' ? '<span class="dv-star" title="强提醒">★</span>' : '';
  const meta: string[] = [];
  if (!done && p.dueAt !== null) meta.push(`<span class="dv-time mono">${hhmm(p.dueAt)}</span>`);
  if (!done && item.delayCount > 0) meta.push(`<span class="dv-tag bad">延 ${item.delayCount} 次</span>`);
  else if (!done && item.overdueMs > 0 && p.dueAt !== null) meta.push(`<span class="dv-tag bad">逾期 ${esc(lateBy(p.dueAt))}</span>`);
  if (done && p.completedAt !== null) meta.push(`<span class="dv-time mono">${esc(boardShortWhen(p.completedAt))}</span>`);
  return `<div class="dv-task${done ? ' done' : ''}" data-review="${esc(p.id)}" title="${esc(p.text)}">
    <span class="dv-check" aria-hidden="true">${done ? '✓' : ''}</span>
    <span class="dv-task-main">
      <span class="dv-task-title">${star}${esc(p.text)}</span>
      ${meta.length ? `<span class="dv-task-meta">${meta.join('')}</span>` : ''}
    </span>
  </div>`;
}

function boardDayHtml(day: DashboardDay): string {
  const date = new Date(day.start);
  const info = boardCalendarInfo(day.start);
  const mark = info.mark ? ` <span class="dv-wcal ${info.mark === '休' ? 'off' : 'work'}" title="${esc(info.title)}">${info.mark}</span>` : '';
  return `<section class="dv-day${day.today ? ' today' : ''}${day.items.length === 0 ? ' blank' : ''}" data-tone="${day.index % 4}">
    <header class="dv-day-head">
      <span class="dv-day-date">${DASH_WEEKDAYS[day.index]}<em>${date.getMonth() + 1}/${date.getDate()}</em>${day.today ? ' · 今天' : ''}${mark}</span>
      <span class="dv-day-count">${day.items.length}</span>
    </header>
    ${day.items.length ? `<div class="dv-day-items">${day.items.map((item) => boardTaskHtml(item)).join('')}</div>` : ''}
  </section>`;
}

function boardKeyCardHtml(items: DashboardTaskItem[]): string {
  const shown = items.slice(0, 4);
  return `<section class="dv-day dv-key-card" data-tone="4">
    <header class="dv-day-head">
      <span class="dv-day-date">★ 重点</span>
      <span class="dv-day-count">${items.length}</span>
    </header>
    ${items.length
      ? `<div class="dv-day-items">${shown.map((item) => boardTaskHtml(item, false)).join('')}</div>${items.length > shown.length ? `<div class="dv-more-hint">+${items.length - shown.length}</div>` : ''}`
      : '<div class="dv-empty-key">—</div>'}
  </section>`;
}

function boardStatus(f: DashboardFocusItem): string {
  let text = '计划中';
  let tone = '';
  if (f.delayCount > 0) {
    text = `延期 ${f.delayCount} 次`;
    tone = ' warn';
  } else if (f.overdueMs > 0 && f.pursuit.dueAt !== null) {
    text = `逾期 ${lateBy(f.pursuit.dueAt)}`;
    tone = ' bad';
  } else if (f.reason === 'today') {
    text = '今天到期';
    tone = ' warn';
  } else if (f.reason === 'soon') {
    text = '即将到期';
  } else if (f.reason === 'stalled') {
    text = `停滞 ${Math.max(1, Math.floor(f.staleMs / STALE_DAY_MS))} 天`;
    tone = ' warn';
  }
  return `<span class="dv-status${tone}">${esc(text)}</span>`;
}

function boardFocusMeta(f: DashboardFocusItem): string {
  const p = f.pursuit;
  const parts: string[] = [];
  if (f.delayCount > 0) {
    if (f.delayDuration > 0) parts.push(`推后 ${formatDuration(f.delayDuration)}`);
    if (p.originalDue != null && p.dueAt !== null) parts.push(`${boardShortWhen(p.originalDue)} → ${boardShortWhen(p.dueAt)}`);
    else if (p.dueAt !== null) parts.push(`截止 ${boardShortWhen(p.dueAt)}`);
  } else if (p.dueAt !== null) {
    if (f.reason === 'today') parts.push(`截止 ${hhmm(p.dueAt)}`);
    else parts.push(`截止 ${dayLabel(p.dueAt)} ${hhmm(p.dueAt)}`);
  }
  if (f.totalSteps > 0) parts.push(`步骤 ${f.doneSteps}/${f.totalSteps}`);
  if (f.nextStep) parts.push(`下一步：${f.nextStep.text}`);
  return parts.join(' · ');
}

function boardFocusButtons(f: DashboardFocusItem): string {
  const p = f.pursuit;
  const acts = actionsFor(p.status, p.recurrence);
  const btns: string[] = [];
  if (f.nextStep) {
    btns.push(`<button type="button" class="dv-act-primary" data-next="${esc(f.nextStep.id)}" data-id="${esc(p.id)}">完成下一步</button>`);
  } else {
    btns.push(`<button type="button" class="dv-act-primary" data-follow="done" data-id="${esc(p.id)}">完成</button>`);
  }
  if (acts.includes('smaller')) btns.push(`<button type="button" class="dv-text-btn" data-follow="smaller" data-id="${esc(p.id)}">拆小</button>`);
  if (acts.includes('later')) btns.push(`<button type="button" class="dv-text-btn" data-follow="later" data-id="${esc(p.id)}">延期</button>`);
  if (acts.includes('archive')) btns.push(`<button type="button" class="dv-text-btn muted" data-follow="archive" data-id="${esc(p.id)}">归档</button>`);
  return btns.join('');
}

function boardReasonsHtml(d: DashboardData, scopeName: string): string {
  const max = Math.max(1, ...d.reasons.map((r) => r.count));
  return `<div class="dv-reasons">
    <div class="dv-reasons-title">${scopeName}延期原因</div>
    ${d.reasons.slice(0, 4).map((r) => `<div class="dv-reason">
      <span>${esc(r.label)}</span>
      <span class="dv-reason-bar"><i style="width:${Math.round((r.count * 100) / max)}%"></i></span>
      <span class="mono">${r.count}</span>
    </div>`).join('')}
  </div>`;
}

function boardMonthCellHtml(day: DashboardDay, selected: boolean): string {
  const date = new Date(day.start);
  const info = boardCalendarInfo(day.start);
  const shown = day.items.slice(0, 2);
  const more = day.items.length - shown.length;
  const itemsHtml = shown.map((item) => {
    const done = item.done;
    const drag = !done && (item.delayCount > 0 || item.overdueMs > 0);
    return `<span class="dv-mitem${done ? ' done' : ''}${drag ? ' drag' : ''}" title="${esc(item.pursuit.text)}">
      <i class="dv-mmark" aria-hidden="true">${done ? '✓' : drag ? '!' : '·'}</i><span class="dv-mtitle">${esc(item.pursuit.text)}</span>
    </span>`;
  }).join('');
  return `<button type="button" class="dv-mcell${day.today ? ' today' : ''}${selected ? ' on' : ''}${!info.resolved.isWorkday ? ' off' : ''}" data-board-day="${day.start}" title="${esc(boardCalendarTitle(info))}">
    <span class="dv-mcell-head"><span class="dv-mdate mono">${date.getDate()}</span>${info.mark ? `<span class="dv-wcal ${info.mark === '休' ? 'off' : 'work'}">${info.mark}</span>` : ''}</span>
    ${info.resolved.label && info.resolved.source !== 'weekly' ? `<span class="dv-mlabel">${esc(info.resolved.label)}</span>` : ''}
    <span class="dv-mcell-body">${itemsHtml}${more > 0 ? `<span class="dv-mmore">+${more}</span>` : ''}</span>
  </button>`;
}

function boardMonthGridHtml(d: DashboardData, selectedStart: number | null): string {
  const lead = (new Date(d.rangeStart).getDay() + 6) % 7;
  const cells: string[] = [];
  for (let i = lead; i >= 1; i--) cells.push(boardAdjacentCell(addLocalDays(d.rangeStart, -i)));
  for (const day of d.days) cells.push(boardMonthCellHtml(day, day.start === selectedStart));
  const trail = (7 - ((lead + d.days.length) % 7)) % 7;
  for (let i = 0; i < trail; i++) cells.push(boardAdjacentCell(addLocalDays(d.rangeEnd, i)));
  return `<div class="dv-mweekdays">${DASH_WEEKDAYS.map((w) => `<span>${w.slice(1)}</span>`).join('')}</div>
    <div class="dv-mgrid">${cells.join('')}</div>`;
}

function boardAdjacentCell(ts: number): string {
  const d = new Date(ts);
  return `<span class="dv-mcell adj" aria-hidden="true"><span class="dv-mcell-head"><span class="dv-mdate mono">${d.getDate()}</span></span></span>`;
}

function boardSelectedDayObj(d: DashboardData): DashboardDay | null {
  if (!d.days.length) return null;
  return d.days.find((day) => day.start === boardSelectedDay)
    ?? d.days.find((day) => day.today)
    ?? d.days[0];
}

function boardSelectedDayHtml(day: DashboardDay): string {
  const date = new Date(day.start);
  const info = boardCalendarInfo(day.start);
  const weekday = DASH_WEEKDAYS[(date.getDay() + 6) % 7];
  const status = info.resolved.isWorkday
    ? `${info.mark ? '班 · ' : ''}工作日${info.resolved.label && info.resolved.source !== 'weekly' ? ` · ${info.resolved.label}` : ''}`
    : `休息日${info.resolved.label && info.resolved.source !== 'weekly' ? ` · ${info.resolved.label}` : ''}`;
  const rows = day.items.length
    ? day.items.map((item) => {
        const canMove = !info.resolved.isWorkday && !item.done && item.pursuit.dueAt !== null;
        return `<div class="dv-sel-item">
          ${boardTaskHtml(item)}
          ${canMove ? `<button type="button" class="dv-text-btn dv-move" data-move-workday="${esc(item.pursuit.id)}">移到下一工作日</button>` : ''}
        </div>`;
      }).join('')
    : `<div class="dv-sel-empty">${info.resolved.isWorkday ? '没有事项' : '休息日'}</div>`;
  return `<div class="dv-panel-head"><b>${date.getMonth() + 1} 月 ${date.getDate()} 日 · ${weekday}${day.today ? ' · 今天' : ''}</b><span>${esc(status)}</span></div>${rows}`;
}

function boardDeliveredPanel(d: DashboardData, scopeName: string): string {
  const s = d.summary;
  const shown = d.deliveredItems.slice(0, 5);
  const reasons = d.reasons.length ? boardReasonsHtml(d, scopeName) : '';
  return `<section class="dv-panel">
    <div class="dv-panel-head"><b>${scopeName}已交付</b>${s.rescued > 0 ? `<span class="dv-badge">已挽回 ${s.rescued} 件</span>` : ''}</div>
    ${shown.length
      ? `<div class="dv-delivered">${shown.map((p) => `<div class="dv-delivered-row" data-review="${esc(p.id)}">
          <span class="dv-check done" aria-hidden="true">✓</span>
          <span class="dv-del-title">${esc(p.text)}</span>
          <span class="dv-del-day">${p.completedAt !== null ? esc(boardShortWhen(p.completedAt)) : ''}</span>
        </div>`).join('')}</div>
        ${d.deliveredItems.length > shown.length ? `<button type="button" class="dv-text-btn dv-more" data-open-plan="done">还有 ${d.deliveredItems.length - shown.length} 件 →</button>` : ''}`
      : '<div class="dv-empty">暂无交付</div>'}
    ${reasons}
  </section>`;
}

function boardFocusPanel(d: DashboardData): string {
  const actionRows = d.focusItems.length
    ? d.focusItems.map((f) => `<div class="dv-action">
        <div class="dv-action-title">
          <button type="button" class="dv-action-name" data-review="${esc(f.pursuit.id)}">${esc(f.pursuit.text)}</button>
          ${boardStatus(f)}
        </div>
        <div class="dv-action-meta" title="${esc(boardFocusMeta(f))}">${esc(boardFocusMeta(f))}</div>
        <div class="dv-action-btns">${boardFocusButtons(f)}</div>
      </div>`).join('')
    : '<div class="dv-empty">暂无需要处理的事项</div>';
  return `<section class="dv-panel">
    <div class="dv-panel-head"><b>最该处理</b></div>
    ${actionRows}
  </section>`;
}

function boardToolbarHtml(d: DashboardData): string {
  const isMonth = boardScope === 'month';
  const period = isMonth
    ? `<button type="button" class="dv-iconbtn" data-board-month="-1" aria-label="上个月">‹</button>
       <span class="dv-period-label">${boardMonthLabel(d.rangeStart)}</span>
       <button type="button" class="dv-iconbtn" data-board-month="1" aria-label="下个月">›</button>
       ${boardMonthOffset !== 0 ? '<button type="button" class="dv-text-btn dv-today-btn" data-board-today>回本月</button>' : ''}`
    : `<span class="dv-period-label">${esc(boardWeekRange(d.rangeStart, d.rangeEnd))}</span>`;
  return `<div class="dv-toolbar">
    <div class="dv-scope-seg" role="tablist" aria-label="看板范围">
      <button type="button" class="${boardScope === 'week' ? 'on' : ''}" data-board-scope="week">本周</button>
      <button type="button" class="${boardScope === 'month' ? 'on' : ''}" data-board-scope="month">本月</button>
    </div>
    <div class="dv-period-nav">${period}</div>
  </div>`;
}

function boardHeroHtml(d: DashboardData, scopeName: string): string {
  const s = d.summary;
  const pct = s.promised ? Math.round((s.delivered * 100) / s.promised) : 0;
  const width = (n: number) => (s.promised ? `${(n * 100) / s.promised}%` : '0%');
  const pushed = formatDuration(s.pushedMs);
  const facts: string[] = [];
  if (s.onTimeRate !== null) {
    facts.push(`<div title="仅统计非重复事项中带原计划截止的交付">原计划准时率<b>${s.onTimeRate}%</b></div>`);
  }
  if (s.rescued > 0) facts.push(`<div>已挽回<b>${s.rescued} 件</b></div>`);
  return `<section class="dv-hero">
    <div class="dv-hero-main">
      <div class="dv-hero-title"><b>${s.promised}</b> 件事，<b class="ok">${s.delivered}</b> 件已交付</div>
      <div class="dv-hero-sub">${s.dragging > 0 ? `<span class="bad">${s.dragging} 件还在拖</span> · ` : '0 件在拖 · '}累计被推后 <b>${esc(pushed)}</b></div>
      <div class="dv-stack" aria-hidden="true">
        <i class="ok" style="width:${width(s.delivered)}"></i>
        <i class="prog" style="width:${width(s.inProgress)}"></i>
        <i class="bad" style="width:${width(s.dragging)}"></i>
      </div>
      <div class="dv-legend">
        <span><i class="dv-dot ok"></i>已交付 <b>${s.delivered}</b></span>
        <span><i class="dv-dot prog"></i>进行中 <b>${s.inProgress}</b></span>
        <span><i class="dv-dot bad"></i>在拖 <b>${s.dragging}</b></span>
      </div>
    </div>
    <div class="dv-hero-side">
      <div class="dv-ring" style="--pct:${pct}%">
        <span class="dv-ring-inner"><b>${pct}%</b><small>${scopeName}完成</small></span>
      </div>
      ${facts.length ? `<div class="dv-facts">${facts.join('')}</div>` : ''}
    </div>
  </section>`;
}

function boardHtml(d: DashboardData): string {
  const isMonth = boardScope === 'month';
  const scopeName = isMonth ? '本月' : '本周';
  let body: string;
  if (!isMonth) {
    body = `<section class="dv-panel">
        <div class="dv-panel-head"><b>本周卡片墙</b></div>
        <div class="dv-days">
          ${d.days.map(boardDayHtml).join('')}
          ${boardKeyCardHtml(d.keyItems)}
        </div>
      </section>
      <div class="dv-layout dv-layout-even">
        <div class="dv-col">${boardFocusPanel(d)}</div>
        <div class="dv-col">${boardDeliveredPanel(d, scopeName)}</div>
      </div>`;
  } else {
    const calDays = d.days.map((day) => ({ day, info: boardCalendarInfo(day.start) }));
    const workdays = calDays.filter((x) => x.info.resolved.isWorkday).length;
    const restdays = calDays.length - workdays;
    const offDue = calDays
      .filter((x) => !x.info.resolved.isWorkday)
      .reduce((n, x) => n + x.day.items.filter((it) => !it.done).length, 0);
    const calMeta = `${workdays} 个工作日 · ${restdays} 个休息日${offDue > 0 ? ` · <em class="dv-warn">${offDue} 件在休息日到期</em>` : ''}`;
    const selected = boardSelectedDayObj(d);
    body = `<section class="dv-panel dv-cal-panel">
        <div class="dv-panel-head"><b>月历</b></div>
        ${boardMonthGridHtml(d, selected?.start ?? null)}
        <div class="dv-mmeta">${calMeta}</div>
      </section>
      <div class="dv-layout">
        <div class="dv-col">
          <section class="dv-panel">${selected ? boardSelectedDayHtml(selected) : '<div class="dv-empty">本月没有日期</div>'}</section>
          ${boardDeliveredPanel(d, scopeName)}
        </div>
        <div class="dv-col">
          ${boardFocusPanel(d)}
        </div>
      </div>`;
  }
  return `<div class="board">${boardToolbarHtml(d)}${boardHeroHtml(d, scopeName)}${body}</div>`;
}

async function movePursuitToNextWorkday(id: string) {
  const p = findPursuit(id);
  if (!p || p.dueAt === null) return;
  const target = nextWorkdayAt(p.dueAt, loadConfig().settings.calendar);
  if (target === null) return;
  try {
    await api.update(id, { dueAt: target, version: versionOf(p) });
    flash(`已移到 ${dayLabel(target)} ${hhmm(target)}`);
    void refresh();
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) flashConflict(e, id);
    else flash('改期失败：' + msgOf(e));
  }
}

function renderStatsView(box: HTMLElement) {
  const top = box.scrollTop;
  const now = serverNow();
  const d = buildDashboard(state.all, now, dashboardRange(boardScope, now, boardMonthOffset));
  box.innerHTML = boardHtml(d);
  box.scrollTop = top;
}

function loadStats() {
  if (state.view !== 'mystats') return;
  const box = document.getElementById('list');
  if (box) renderStatsView(box);
}

/* ------------------------------------------------------------ 系统看板 */

function renderDashboard(box: HTMLElement) {
  if (!box.querySelector('.dash')) {
    box.innerHTML = `
      <div class="dash">
        <div class="dash-hero" id="dash-hero"></div>
        <h2 class="dash-section">推进概况</h2>
        <div class="dash-grid">
          <section class="dash-card"><h3>推进项状态</h3><div id="dash-entries" class="dash-body">读取中…</div></section>
          <section class="dash-card"><h3>今日提醒分布</h3><div id="dash-deliveries" class="dash-body">读取中…</div></section>
        </div>
        <h2 class="dash-section">运行环境</h2>
        <div class="dash-grid">
          <section class="dash-card"><h3>服务健康</h3><div id="dash-health" class="dash-body">读取中…</div></section>
          <section class="dash-card"><h3>引擎循环</h3><div id="dash-sched" class="dash-body">读取中…</div></section>
          <section class="dash-card"><h3>设备</h3><div id="dash-devices" class="dash-body">读取中…</div></section>
          <section class="dash-card"><h3>用户</h3><div id="dash-users" class="dash-body">读取中…</div></section>
        </div>
        <div class="dash-err" id="dash-err"></div>
        <div class="dash-foot">上次更新 <span id="dash-at">-</span> · 每 5 秒自动刷新</div>
      </div>`;
  }
  void loadOverview();
}

function put(id: string, html: string) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = html;
}

async function loadOverview() {
  try {
    const o = await api.overview();
    put('dash-hero', `
      <div class="dash-kpi"><span>进行中</span><b>${o.pursuits.active ?? 0}</b></div>
      <div class="dash-kpi"><span>收件箱</span><b>${o.pursuits.inbox ?? 0}</b></div>
      <div class="dash-kpi warn"><span>停滞</span><b>${o.engine.stalled}</b></div>
      <div class="dash-kpi"><span>设备 / 在线</span><b>${o.devices.total}<small> / ${o.devices.online}</small></b></div>
      <div class="dash-kpi"><span>用户</span><b>${o.users.total}</b></div>`);
    put('dash-health', `
      <div>数据库 <b class="${o.db.ok ? 'ok' : 'danger'}">${o.db.ok ? '正常' : '异常'}</b></div>
      <div>运行时长 ${Math.round(o.uptimeMs / 60000)} 分钟</div>
      <div>服务端时间 ${new Date(o.serverTs).toLocaleTimeString('zh-CN')}</div>`);
    put('dash-sched', `
      <div>扫描间隔 ${o.engine.tickMs} ms · 累计 tick ${o.engine.ticks}</div>
      <div>活跃 ${o.engine.active} · 停滞 ${o.engine.stalled}</div>
      <div>上次 ${o.engine.lastTickAt ? new Date(o.engine.lastTickAt).toLocaleTimeString('zh-CN') : '-'}</div>`);
    put('dash-entries', `
      <div>进行中 ${o.pursuits.active ?? 0} · 收件箱 ${o.pursuits.inbox ?? 0}</div>
      <div>已完成 ${o.pursuits.done ?? 0} · 归档 ${o.pursuits.archived ?? 0} · 暂停 ${o.pursuits.paused ?? 0}</div>`);
    const counts = `弱提醒 ${o.nudgesToday[2] ?? 0} · 强提醒 ${o.nudgesToday[4] ?? 0}`;
    put('dash-deliveries', `<div>今日提醒次数</div><div><b>${esc(counts)}</b></div>`);
    const plats = Object.entries(o.devices.byPlatform).map(([k, v]) => `${k} ${v}`).join(' · ') || '无';
    put('dash-devices', `<div>总数 <b>${o.devices.total}</b> · 在线 ${o.devices.online}</div><div>${esc(plats)}</div>`);
    put('dash-users', `<div>总数 <b>${o.users.total}</b></div>`);
    put('dash-at', new Date(o.serverTs).toLocaleTimeString('zh-CN'));
    put('dash-err', '');
  } catch (e) {
    put('dash-err', `<div>${esc(msgOf(e))}</div>`);
  }
}

/* ------------------------------------------------------------ Agent 令牌 */

function renderTokens(box: HTMLElement) {
  if (!box.querySelector('.tokens')) {
    box.innerHTML = `
      <div class="tokens">
        <div class="tokens-head"><button type="button" class="btn sm ghost" id="tk-back">← 返回设置</button></div>
        <div class="dash-grid">
          <section class="dash-card">
            <h3>我的 Agent 令牌</h3><div id="tk-list" class="agent-list">读取中…</div>
          </section>
          <section class="dash-card">
            <h3>签发新令牌</h3>
            <div class="fld"><label>名称</label><input class="input" id="tk-name" placeholder="如「Claude Code」"></div>
            <div class="fld"><label>权限</label>
              <button type="button" class="input trigger" id="tk-scope" data-v="write">
                <span class="trigger-label">读写</span>
                <span class="trigger-arrow">${ICO.chevronDown(15)}</span>
              </button></div>
            <div class="fld"><label>绑定 machine-id（可选）</label>
              <input class="input mono" id="tk-mid" placeholder="留空则不绑定设备"></div>
            <div class="login-row">
              <span class="login-hint" id="tk-hint">令牌只显示一次，复制后妥善保存</span>
              <button type="button" class="btn sm solid" id="tk-issue">签发</button></div>
            <div class="mid-row" style="margin-top:10px">
              <input class="input mono mid-val" id="tk-plain" readonly placeholder="新令牌（仅显示一次）">
              <button type="button" class="btn sm tonal" id="tk-copy">复制</button></div>
          </section>
        </div>
      </div>`;
    void getMachineId().then((id) => {
      const el = box.querySelector<HTMLInputElement>('#tk-mid');
      if (el && id && !el.value) el.value = id;
    });
    const scopeBtn = box.querySelector<HTMLButtonElement>('#tk-scope')!;
    scopeBtn.onclick = () => {
      openDropdown(scopeBtn, [
        { value: 'write', label: '读写' }, { value: 'read', label: '只读' },
      ], scopeBtn.dataset.v ?? 'write', (v) => {
        scopeBtn.dataset.v = v;
        scopeBtn.querySelector<HTMLElement>('.trigger-label')!.textContent = v === 'read' ? '只读' : '读写';
      });
    };
    const hint = box.querySelector<HTMLSpanElement>('#tk-hint')!;
    box.querySelector<HTMLButtonElement>('#tk-issue')!.onclick = async (ev) => {
      const name = box.querySelector<HTMLInputElement>('#tk-name')!.value.trim();
      if (!name) { hint.textContent = '先给令牌起个名字'; return; }
      const scope = (scopeBtn.dataset.v === 'read' ? 'read' : 'write') as 'read' | 'write';
      const machineId = box.querySelector<HTMLInputElement>('#tk-mid')!.value.trim();
      const btn = ev.currentTarget as HTMLButtonElement;
      btn.disabled = true;
      hint.textContent = '签发中…';
      try {
        const r = await api.issueAgentToken({ name, scope, ...(machineId ? { machineId } : {}) });
        box.querySelector<HTMLInputElement>('#tk-plain')!.value = r.plain;
        hint.textContent = '已签发，令牌只显示这一次';
        void loadAgentTokens(box);
      } catch (e) {
        hint.textContent = msgOf(e);
      } finally {
        btn.disabled = false;
      }
    };
    box.querySelector<HTMLButtonElement>('#tk-copy')!.onclick = async () => {
      const plain = box.querySelector<HTMLInputElement>('#tk-plain')!.value;
      if (!plain) { hint.textContent = '还没有令牌可复制'; return; }
      const ok = await copyText(plain);
      hint.textContent = ok ? '已复制令牌' : '复制失败，请手动选中';
    };
    box.querySelector<HTMLButtonElement>('#tk-back')!.onclick = () => setView('settings');
  }
  void loadAgentTokens(box);
}

async function loadAgentTokens(box: HTMLElement) {
  const list = box.querySelector<HTMLElement>('#tk-list');
  if (!list) return;
  try {
    const { tokens } = await api.agentTokens();
    list.innerHTML = tokens.length
      ? tokens.map((t) => `
          <div class="agent-item">
            <span><b>${esc(t.name)}</b> <span class="oc-muted mono">${esc(t.prefix)}… · ${t.scope}</span></span>
            <button type="button" class="btn sm danger" data-revoke="${esc(t.id)}">撤销</button>
          </div>`).join('')
      : '<div class="login-hint">还没有 Agent 令牌</div>';
    list.querySelectorAll<HTMLButtonElement>('[data-revoke]').forEach((b) => {
      b.onclick = async () => {
        try {
          await api.revokeAgentToken(b.dataset.revoke!);
          void loadAgentTokens(box);
        } catch (e) {
          const hint = box.querySelector<HTMLSpanElement>('#tk-hint');
          if (hint) hint.textContent = msgOf(e);
        }
      };
    });
  } catch (e) {
    list.innerHTML = `<div class="login-hint bad">${esc(msgOf(e))}</div>`;
  }
}

/* ------------------------------------------------------------ 选中与排期 */

function timelineStamp(ts: number): string {
  const d = new Date(ts);
  const md = `${d.getMonth() + 1}/${d.getDate()} ${hhmm(ts)}`;
  return d.getFullYear() === new Date(serverNow()).getFullYear() ? md : `${d.getFullYear()}/${md}`;
}

function timelineActionLabel(e: TimelineEntry): string {
  if (e.kind === 'followup') return FOLLOWUP_ACTION_LABEL[e.action!] ?? e.action!;
  if (e.from === null && e.to !== null) return '设定截止';
  if (e.from !== null && e.to === null) return '清除截止';
  if (e.from != null && e.to != null && e.to > e.from) return '改期 · 延后';
  if (e.from != null && e.to != null && e.to < e.from) return '改期 · 提前';
  return '调整截止';
}

function timelineHtml(p: Pursuit): string {
  const head = `<div class="tl-head">
    <span>原计划截止 · ${p.originalDue == null ? '未设置' : esc(timelineStamp(p.originalDue))}</span>
    ${delayTag(p)}
  </div>`;
  if (state.followupsState === 'error') return `${head}<div class="hint">推进历史加载失败，请检查服务端连接或版本。</div>`;
  if (state.followupsState !== 'ok') return `${head}<div class="hint">读取推进记录中…</div>`;
  const entries = buildTimeline(p, state.followups);
  if (!entries.length) return `${head}<div class="hint">还没有推进记录。</div>`;
  return `${head}<div class="tl-list">${entries.map((e) => {
    const change = e.kind === 'due' || e.from !== undefined || e.to !== undefined
      ? `<div class="tl-change">${e.from == null ? '未设置' : esc(timelineStamp(e.from))} → ${e.to == null ? '未设置' : esc(timelineStamp(e.to))}</div>`
      : '';
    return `<div class="tl-row">
      <div class="tl-row-top">
        <span class="tl-time mono">${esc(timelineStamp(e.at))}</span>
        ${e.kind === 'followup' ? `<span class="tag">${e.level === 4 ? '强提醒' : '弱提醒'}</span>` : ''}
        <b class="tl-action">${esc(timelineActionLabel(e))}</b>
        ${e.note ? `<span class="tl-note">${esc(e.note)}</span>` : ''}
      </div>
      ${change}
    </div>`;
  }).join('')}</div>`;
}

function paintTimeline() {
  const box = document.getElementById('f-timeline');
  if (!box) return;
  const p = findPursuit(state.selected);
  if (!p) return;
  box.innerHTML = `<label>推进时间线</label>${timelineHtml(p)}`;
}

function auditHtml(): string {
  if (state.auditState !== 'ok' || !state.auditLogs.length) return '';
  return `<details class="audit-box">
    <summary>审计日志 · ${state.auditLogs.length}</summary>
    <div class="audit-list">${state.auditLogs.map((a) => `<div class="audit-row">
      <span class="tl-time mono">${esc(timelineStamp(a.at))}</span>
      <span class="audit-field">${esc(AUDIT_FIELD_LABEL[a.field] ?? a.field)}</span>
      <span class="audit-old">${a.fromValue == null || a.fromValue === '' ? '（空）' : esc(a.fromValue)}</span>
      <span class="audit-arrow" aria-hidden="true">→</span>
      <span class="audit-new">${a.toValue == null || a.toValue === '' ? '（空）' : esc(a.toValue)}</span>
    </div>`).join('')}</div>
  </details>`;
}

function paintAudit() {
  const box = document.getElementById('f-audit');
  if (!box) return;
  const html = auditHtml();
  box.innerHTML = html;
  box.hidden = !html;
}

function loadAudit(id: string, reset = false) {
  const seq = ++auditSeq;
  if (state.selected !== id) return;
  if (reset) {
    state.auditLogs = [];
    state.auditState = 'loading';
    paintAudit();
  }
  void api.audit(id).then((r) => {
    if (seq !== auditSeq || state.selected !== id) return;
    state.auditLogs = r.logs;
    state.auditState = 'ok';
    paintAudit();
  }).catch(() => {
    if (seq !== auditSeq || state.selected !== id) return;
    state.auditLogs = [];
    state.auditState = 'error';
    paintAudit();
  });
}

function loadFollowups(id: string, reset = false) {
  loadAudit(id, reset);
  const seq = ++followupsSeq;
  if (state.selected !== id) return;
  if (reset) {
    state.followups = [];
    state.followupsState = 'loading';
    paintTimeline();
  }
  void api.followups(id).then((r) => {
    if (seq !== followupsSeq || state.selected !== id) return;
    state.followups = r.followups;
    state.followupsState = 'ok';
    paintTimeline();
  }).catch(() => {
    if (seq !== followupsSeq || state.selected !== id) return;
    state.followups = [];
    state.followupsState = 'error';
    paintTimeline();
  });
}

function selectPursuit(id: string) {
  const p = findPursuit(id);
  if (p && !state.pursuits.some((x) => x.id === id)) state.pursuits.push(p);
  state.selected = id;
  state.followups = [];
  state.followupsState = 'loading';
  state.auditLogs = [];
  state.auditState = 'loading';
  renderAll();
  loadFollowups(id, true);
}

function openWhenPicker(p: Pursuit, anchor: HTMLElement) {
  openDateTimePicker({
    initial: p.dueAt,
    now: serverNow(),
    anchor,
    title: '修改截止时间',
    onPick: (at) => {
      queueEditorPatch(p.id, { dueAt: at });
    },
  });
}

/* ------------------------------------------------------------ 操作 */

let refreshGen = 0;

async function refresh() {
  const gen = ++refreshGen;
  const view = state.view;
  const [allRes, focus] = await Promise.all([
    api.allPursuits().then((all) => ({ all })).catch((err: unknown) => ({ err })),
    api.focus().catch(() => null),
  ]);
  if (gen !== refreshGen) return;
  if ('err' in allRes) {
    if (allRes.err instanceof ApiError && allRes.err.status === 401) {
      clearToken();
      await reloadAfterAccountChange();
    }
    return;
  }
  state.all = allRes.all;
  state.counts = countsOf(allRes.all);
  if (focus) state.focus = focus;

  if (view === 'settings' || view === 'mystats' || view === 'dashboard' || view === 'tokens') {
    renderAll();
    return;
  }
  const filter = view === 'plan' ? state.planFilter : view;
  state.pursuits = [...filterForView(state.all, filter)].sort((a, b) =>
    (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || a.importanceSort - b.importanceSort);
  if (state.selected && !findPursuit(state.selected)) state.selected = null;
  renderAll();
}

async function submitCapture(raw: string) {
  const text = raw.trim();
  if (!text) return;
  const p = parseInput(text);
  try {
    const { pursuit } = await api.create({
      text,
      kind: p.kind,
      url: p.kind === 'link' ? text : null,
      path: p.kind === 'path' ? text : null,
      dueAt: p.remindAt,
      strength: captureStrength,
      startLead: captureStartNow ? 'now' : 'due',
    });
    const cap = document.getElementById('cap') as HTMLInputElement | null;
    if (cap) { cap.value = ''; $<HTMLElement>('#parse').hidden = true; }
    captureStrength = 'weak';
    captureStartNow = false;
    $<HTMLElement>('#cap-start-now')?.classList.remove('hot');
    document.querySelectorAll<HTMLButtonElement>('#cap-str-seg [data-strength]').forEach((b) => {
      b.classList.toggle('on', b.dataset.strength === 'weak');
      b.classList.remove('hot');
    });
    const due = pursuit?.dueAt ?? p.remindAt;
    const end = new Date(serverNow());
    end.setHours(23, 59, 59, 999);
    const inToday = due !== null && due <= end.getTime();
    const title = text.slice(0, 18);
    const when = due === null ? ' · 未设截止' : ` · 截止 ${dayLabel(due)} ${hhmm(due)}`;
    const adv = !inToday && pursuit?.startLead === 'now' ? ' · 已加入今日「在推进」，今天不提醒' : '';
    flash(`已保存「${title}」${when}${adv}`, undefined, pursuit?.id);
    void refresh();
  } catch (e) {
    flash('保存失败：' + msgOf(e));
  }
}

function askLater(id: string) {
  const p = findPursuit(id);
  if (p) askDelay(p, runFollowup);
}

const submittingTakeovers = new Set<string>();

function reconcileTakeover(original: Pursuit, latest?: Pursuit) {
  const index = takeoverQueue.findIndex((p) => p.id === original.id && p.version === original.version);
  if (index < 0) return;
  if (latest && latest.id === original.id && latest.status === 'active' && latest.strength === 'strong'
      && latest.dueAt !== null && latest.dueAt <= serverNow()) {
    takeoverQueue[index] = latest;
    takeoverReason = '这条提醒已变更，请核对后重新操作';
  } else {
    dropTakeoverItem(original.id);
  }
  showTakeover();
}

async function handleTakeover(id: string, version: number, submit: (target: Pursuit) => Promise<void>) {
  const active = lastTakeover?.items[lastTakeover.index];
  if (active?.id !== id || active.version !== version || submittingTakeovers.has(id)) return;
  const queued = takeoverQueue.find((p) => p.id === id);
  if (!queued || queued.version !== version) return;
  const known = state.all.find((p) => p.id === id) ?? findPursuit(id);
  if (known && known.version > version) {
    reconcileTakeover(active, known);
    return;
  }
  submittingTakeovers.add(id);
  try { await submit(active); }
  finally { submittingTakeovers.delete(id); }
}

async function runFollowup(id: string, action: FollowupAction, extra: Record<string, unknown> = {}, takeover?: Pursuit) {
  if (id.startsWith('test-')) {
    if (control.current?.id === id) control.acknowledge(action);
    if (dropTakeoverItem(id)) showTakeover();
    flash('测试提醒已处理（不会改你的数据）');
    return;
  }
  const p = takeover ?? findPursuit(id);
  if (!p && !extra.silent) { flash('这条已经不在了'); return; }
  if (p && !actionsFor(p.status, p.recurrence).includes(action)) {
    flash('当前状态不允许这个操作');
    void refresh();
    return;
  }
  const version = p ? versionOf(p) : 0;
  if (action === 'smaller' && !extra.stepEdits) {
    const initial: StepEdit[] = p?.steps.length
      ? p.steps.map((s) => ({ id: s.id, text: s.text }))
      : [{ text: p?.text ?? '' }];
    const edits = await openStepsDialog(initial);
    if (!edits) return;
    extra.stepEdits = edits;
  }
  if (action === 'later' && !extra.to) { askLater(id); return; }

  const body = {
    action, version,
    ...(extra.note ? { note: String(extra.note) } : {}),
    ...(extra.to ? { to: Number(extra.to) } : {}),
    ...(Array.isArray(extra.steps) ? { steps: extra.steps as string[] } : {}),
    ...(Array.isArray(extra.stepEdits) ? { stepEdits: extra.stepEdits as StepEdit[] } : {}),
  };
  try {
    localHandled.set(id, Date.now());
    const res = await api.followup(id, body);
    if (control.current?.id === id) control.acknowledge(action);
    if (dropTakeoverItem(id)) showTakeover();
    if (action === 'checkin') {
      const nextAt = res.pursuit?.dueAt;
      flash(nextAt ? `已签到 · 下次 ${dayLabel(nextAt)} ${hhmm(nextAt)}` : '已签到 · 今日已收工');
    }
    if (state.selected === id) loadFollowups(id);
    void refresh();
  } catch (e) {
    if (takeover && e instanceof ApiError && (e.status === 404 || (e.status === 409 && e.current))) {
      reconcileTakeover(takeover, e.current);
      void refresh();
      return;
    }
    if (takeover) send('takeover:error', { id, version, message: '未能提交：' + msgOf(e) });
    if (e instanceof ApiError && e.status === 409) {
      flash('这条刚在别的设备上改过，已刷新为最新内容');
      void refresh();
    } else {
      flash('跟进失败：' + msgOf(e));
    }
  }
}

async function runClone(id: string) {
  try {
    const r = await api.clone(id);
    flash('已克隆，步骤已重置、截止已清空');
    state.selected = r.pursuit.id;
    state.followups = [];
    state.followupsState = 'loading';
    state.auditLogs = [];
    state.auditState = 'loading';
    loadFollowups(r.pursuit.id, true);
    void refresh();
  } catch (e) {
    flash('克隆失败：' + msgOf(e));
  }
}

async function confirmAndDelete(id: string) {
  const ok = await openConfirmDialog({
    title: '永久删除这条归档记录？',
    detail: '删除后将无法恢复。',
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  void api.deletePursuit(id)
    .then(() => {
      if (state.selected === id) state.selected = null;
      flash('已删除');
      void refresh();
    })
    .catch((e) => flash(msgOf(e)));
}

const savingSteps = new Set<string>();
async function finishStep(id: string, step: string) {
  if (savingSteps.has(id)) return;
  savingSteps.add(id);
  try {
    localHandled.set(id, Date.now());
    const { pursuit } = await api.updateStep(step, { state: 'done' });
    if (control.current?.id === id) control.acknowledge('step');
    if (dropTakeoverItem(id)) showTakeover();
    await refresh();
    const next = pursuit.steps.find(x => x.state !== 'done');
    if (next) flash('下一步 · ' + next.text);
    else if (pursuit.status === 'active' && await openConfirmDialog({
      title: '所有步骤已完成', detail: '同时完成「' + pursuit.text + '」？',
      confirmText: completionLabel(pursuit.recurrence, '完成事项'), cancelText: '保留待办',
    })) await runFollowup(id, 'done');
  } catch (e) {
    flash(msgOf(e));
  } finally {
    savingSteps.delete(id);
  }
}

function onListClick(ev: Event) {
  const t = ev.target as HTMLElement;
  const boardScopeBtn = t.closest<HTMLElement>('[data-board-scope]');
  if (boardScopeBtn) {
    const next = boardScopeBtn.dataset.boardScope as DashboardScope;
    if (next !== boardScope) {
      boardScope = next;
      boardMonthOffset = 0;
      boardSelectedDay = null;
      const box = $<HTMLElement>('#list');
      if (box) { box.scrollTop = 0; renderStatsView(box); }
    }
    return;
  }
  const boardMonthBtn = t.closest<HTMLElement>('[data-board-month]');
  if (boardMonthBtn) {
    boardMonthOffset += Number(boardMonthBtn.dataset.boardMonth);
    boardSelectedDay = null;
    const box = $<HTMLElement>('#list');
    if (box) renderStatsView(box);
    return;
  }
  if (t.closest('[data-board-today]')) {
    boardMonthOffset = 0;
    boardSelectedDay = null;
    const box = $<HTMLElement>('#list');
    if (box) renderStatsView(box);
    return;
  }
  const boardDayBtn = t.closest<HTMLElement>('[data-board-day]');
  if (boardDayBtn) {
    boardSelectedDay = Number(boardDayBtn.dataset.boardDay);
    const box = $<HTMLElement>('#list');
    if (box) renderStatsView(box);
    return;
  }
  const moveBtn = t.closest<HTMLElement>('[data-move-workday]');
  if (moveBtn) {
    void movePursuitToNextWorkday(moveBtn.dataset.moveWorkday!);
    return;
  }
  const openPlan = t.closest<HTMLElement>('[data-open-plan]');
  if (openPlan) {
    state.planFilter = openPlan.dataset.openPlan as PlanFilter;
    setView('plan');
    return;
  }
  const planFilterBtn = t.closest<HTMLElement>('[data-plan-filter]');
  if (planFilterBtn) {
    const next = planFilterBtn.dataset.planFilter as PlanFilter;
    if (next !== state.planFilter) {
      state.planFilter = next;
      const box = $<HTMLElement>('#list');
      if (box) box.scrollTop = 0;
      void refresh();
    }
    return;
  }
  if (t.closest('[data-new-checkin]')) {
    openCreateCheckinDialog({
      onCreated: async (pursuit) => {
        flash(`已创建打卡「${pursuit.text}」`);
        await refresh();
        selectPursuit(pursuit.id);
      },
    });
    return;
  }
  const next = t.closest<HTMLElement>('[data-next]');
  if (next) { void finishStep(next.dataset.id!, next.dataset.next!); return; }
  const review = t.closest<HTMLElement>('[data-review]');
  if (review) {
    const id = review.dataset.review!;
    const target = findPursuit(id);
    if (target?.status === 'done' || target?.status === 'archived') state.planFilter = target.status;
    else if (target) state.planFilter = 'plan';
    void setViewAsync('plan', id);
    return;
  }
  const del = t.closest<HTMLElement>('[data-del]');
  if (del) { void confirmAndDelete(del.dataset.del!); return; }
  const fa = t.closest<HTMLElement>('[data-follow]');
  if (fa) {
    void runFollowup(fa.dataset.id!, fa.dataset.follow as FollowupAction);
    return;
  }
  const row = t.closest<HTMLElement>('[data-id]');
  if (row) selectPursuit(row.dataset.id!);
}

function onEditorClick(ev: Event) {
  const t = (ev.target as HTMLElement).closest<HTMLElement>(
    '[data-act],[data-strength],[data-step-del],[data-wd],[data-start-lead],[data-day-filter],[data-start-mode],[data-win-preset]',
  );
  const p = findPursuit(state.selected);
  if (!t) return;
  if (t.dataset.act === 'close-editor') {
    state.selected = null;
    renderAll();
    return;
  }
  if (!p) return;

  // 归档只读：除了克隆、删除与「更多」菜单，其余写操作一律拦下
  if (p.status === 'archived' &&
      !['clone', 'delete', 'more', 'close-editor'].includes(t.dataset.act ?? '')) return;

  const savePatch = (patch: Record<string, unknown>) => queueEditorPatch(p.id, patch);

  if (t.dataset.strength) { savePatch({ strength: t.dataset.strength }); return; }
  if (t.dataset.startLead) { savePatch({ startLead: t.dataset.startLead }); return; }
  if (t.dataset.dayFilter) {
    const val = t.dataset.dayFilter;
    t.parentElement?.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === t));
    const hidden = document.getElementById('f-day-filter') as HTMLInputElement | null;
    if (hidden) hidden.value = val;
    return;
  }
  if (t.dataset.startMode) {
    const val = t.dataset.startMode;
    t.parentElement?.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === t));
    const hidden = document.getElementById('f-start-mode') as HTMLInputElement | null;
    if (hidden) hidden.value = val;
    return;
  }
  if (t.dataset.winPreset) {
    const input = document.getElementById('f-windows') as HTMLInputElement | null;
    if (input) input.value = t.dataset.winPreset;
    return;
  }
  if (t.dataset.wd !== undefined) {
    t.classList.toggle('on');
    const days = [...document.querySelectorAll<HTMLElement>('#f-wd-chips .wd-chip.on')]
      .map((c) => c.dataset.wd!)
      .join(',');
    const hidden = document.getElementById('f-byday') as HTMLInputElement | null;
    if (hidden) hidden.value = days;
    return;
  }
  if (t.dataset.stepDel) {
    void api.deleteStep(t.dataset.stepDel).then(refresh).catch((e) => flash(msgOf(e)));
    return;
  }

  const act = t.dataset.act;
  if (!act) return;
  switch (act) {
    case 'retry-editor': {
      const save = editSaves.get(p.id);
      if (save) {
        editorStatus(p.id, save, '保存中…');
        void flushEditorPatch(p.id, save);
      }
      return;
    }
    case 'add-step': {
      const input = $<HTMLInputElement>('#new-step');
      const text = input?.value.trim();
      if (!text) return;
      void api.addStep(p.id, { text }).then(refresh).catch((e) => flash(msgOf(e)));
      return;
    }
    case 'open-calendar':
      openWorkCalendarDialog({ onSaved: () => void refresh() });
      return;
    case 'clear-due': savePatch({ dueAt: null }); return;
    case 'clone': void runClone(p.id); return;
    case 'delete': void confirmAndDelete(p.id); return;
    case 'save-rule': {
      const freq = ($<HTMLButtonElement>('#f-freq').dataset.v ?? 'none') as Freq;
      const fields: Partial<RuleFields> = {
        byWeekday: ($<HTMLInputElement>('#f-byday')?.value ?? '').trim(),
        byMonthday: ($<HTMLInputElement>('#f-bymonthday')?.value ?? '').trim(),
        byMonth: ($<HTMLInputElement>('#f-bymonth')?.value ?? '').trim(),
        dayFilter: (($<HTMLInputElement>('#f-day-filter')?.value ?? 'all') || 'all') as DayFilter,
        intervalMin: ($<HTMLInputElement>('#f-interval-min')?.value ?? '').trim(),
        windows: ($<HTMLInputElement>('#f-windows')?.value ?? '').trim(),
        startMode: (($<HTMLInputElement>('#f-start-mode')?.value ?? 'auto') === 'manual' ? 'manual' : 'auto'),
        dailyGoal: ($<HTMLInputElement>('#f-daily-goal')?.value ?? '').trim(),
      };
      savePatch({ recurrence: buildRecurrence(freq, fields) });
      return;
    }
    case 'more': {
      const allowed = actionsFor(p.status, p.recurrence);
      const items = [
        ...(isCheckinPursuit(p) && allowed.includes('done') ? [{ value: 'done', label: '结束打卡计划' }] : []),
        ...(allowed.includes('reopen') ? [{ value: 'reopen', label: '撤回' }] : []),
        ...(allowed.includes('archive') ? [{ value: 'archive', label: '归档' }] : []),
        ...(p.status === 'archived' ? [{ value: 'delete', label: '删除' }] : []),
      ];
      if (!items.length) return;
      openDropdown(t, items, '', (v) => {
        if (v === 'delete') void confirmAndDelete(p.id);
        else void runFollowup(p.id, v as FollowupAction);
      });
      return;
    }
    case 'follow-checkin':
      void runFollowup(p.id, 'checkin');
      return;
    case 'follow-later': askLater(p.id); return;
    case 'follow-smaller':
    case 'follow-archive':
    case 'follow-reopen':
      void runFollowup(p.id, act.slice(7) as FollowupAction);
      return;
  }
}

function onEditorChange(ev: Event) {
  const t = ev.target as HTMLInputElement;
  const p = findPursuit(state.selected);
  if (!p) return;
  if (t.dataset.stepText) {
    t.blur();
    const text = t.value.trim();
    if (!text) { void refresh(); return; }
    void api.updateStep(t.dataset.stepText, { text })
      .then(refresh).catch((e) => flash(msgOf(e)));
    return;
  }
  if (t.dataset.step) {
    const stateName: StepState = t.checked ? 'done' : 'todo';
    if (t.checked && state.selected) { void finishStep(state.selected, t.dataset.step); return; }
    void api.updateStep(t.dataset.step, { state: stateName })
      .then(refresh).catch((e) => flash(msgOf(e)));
  }
}

function onEditorKeydown(ev: KeyboardEvent) {
  if (ev.key !== 'Enter') return;
  const t = ev.target as HTMLInputElement;
  if (t.dataset.stepText) { ev.preventDefault(); t.blur(); return; }
  if (t.id !== 'new-step') return;
  ev.preventDefault();
  const p = findPursuit(state.selected);
  if (!p || !t.value.trim()) return;
  void api.addStep(p.id, { text: t.value.trim() }).then(refresh).catch((e) => flash(msgOf(e)));
}

type EditSave = { pending: Record<string, unknown>; timer: number; running: boolean; status: string };
const editSaves = new Map<string, EditSave>();

function editorStatus(id: string, save: EditSave, status: string) {
  save.status = status;
  if (state.selected !== id) return;
  const badge = document.getElementById('ed-saved');
  if (badge) badge.textContent = status;
  const retry = document.querySelector<HTMLButtonElement>('[data-act="retry-editor"]');
  if (retry) retry.hidden = status !== '未保存 · 可重试';
}

function queueEditorPatch(id: string, patch: Record<string, unknown>, delay = 0) {
  let save = editSaves.get(id);
  if (!save) {
    save = { pending: {}, timer: 0, running: false, status: '' };
    editSaves.set(id, save);
  }
  Object.assign(save.pending, patch);
  editorStatus(id, save, '保存中…');
  window.clearTimeout(save.timer);
  const target = save;
  target.timer = delay ? window.setTimeout(() => {
    target.timer = 0;
    void flushEditorPatch(id, target);
  }, delay) : 0;
  if (!delay) void flushEditorPatch(id, target);
}

async function flushEditorPatch(id: string, save: EditSave) {
  const p = findPursuit(id);
  if (!p || save.running || save.timer || !Object.keys(save.pending).length) return;
  const patch = save.pending;
  save.pending = {};
  save.running = true;
  try {
    const { pursuit } = await api.update(id, { ...patch, version: versionOf(p) });
    for (const list of [state.pursuits, state.all]) {
      const i = list.findIndex((item) => item.id === id);
      if (i >= 0 && versionOf(list[i]) <= versionOf(pursuit)) list[i] = pursuit;
    }
    if (!Object.keys(save.pending).length) {
      editorStatus(id, save, '已保存');
      if (state.selected === id) loadAudit(id);
      void refresh();
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 400 && /recurrence/i.test(err.message)) {
      editorStatus(id, save, '规则未保存');
      flash(friendlyScheduleError(err));
    } else if (err instanceof ApiError && err.status === 409) {
      window.clearTimeout(save.timer);
      save.timer = 0;
      save.pending = { ...patch, ...save.pending };
      editorStatus(id, save, '未保存 · 可重试');
      flash('这条刚在别的设备上改过，保存冲突，请核对最新内容再重试');
      await refresh();
      return;
    } else {
      editorStatus(id, save, '未保存 · 可重试');
      save.pending = { ...patch, ...save.pending };
      window.clearTimeout(save.timer);
      save.timer = 0;
      flash(isLocal() ? '保存失败，请检查输入或本机存储' : '保存失败，请检查服务端连接');
      return;
    }
  } finally {
    save.running = false;
  }
  if (!save.timer && Object.keys(save.pending).length) void flushEditorPatch(id, save);
}

function onEditorInput(ev: Event) {
  const t = ev.target as HTMLInputElement | HTMLTextAreaElement;
  const p = findPursuit(state.selected);
  if (!p || p.status === 'archived') return;
  if (t.id !== 'f-text' && t.id !== 'f-note' && t.id !== 'f-project') return;
  const key = t.id === 'f-text' ? 'text' : t.id === 'f-note' ? 'note' : 'project';
  queueEditorPatch(p.id, { [key]: key === 'text' ? t.value : t.value.trim() || null }, 500);
}

function flashConflict(err: unknown, pursuitId: string) {
  if (err instanceof ApiError && err.status === 409) {
    flash('这条刚在别的设备上改过，已刷新为最新内容');
  } else {
    flash(isLocal() ? '保存失败，请检查输入或本机存储' : '保存失败，请检查服务端连接');
  }
  void refresh().then(() => {
    state.selected = pursuitId;
    state.followups = [];
    state.followupsState = 'loading';
    state.auditLogs = [];
    state.auditState = 'loading';
    renderAll();
    loadFollowups(pursuitId, true);
  });
}

function paintConnStatus() {
  const el = document.getElementById('set-conn');
  if (!el) return;
  el.className = `set-conn ${linkState === 'open' ? 'ok' : linkState === 'connecting' ? 'warn' : 'err'}`;
  el.textContent = linkState === 'open' ? '已连接' : linkState === 'connecting' ? '连接中…' : '已断开';
}

function setLink(s: 'connecting' | 'open' | 'closed') {
  linkState = s;
  paintConnStatus();
  const mine = loadConfig().device?.id;
  const self = state.devices.find((d) => d.id === mine);
  if (self) self.online = s === 'open';
  renderSidebar();
}

const SKEW_MAX_AUTO = 10_000;

function renderSkew() {
  const banner = document.getElementById('skew-banner');
  const txt = document.getElementById('skew-banner-txt');
  if (!banner || !txt) return;
  const ms = loadConfig().serverSkewMs;
  if (Math.abs(ms) > SKEW_MAX_AUTO) {
    banner.hidden = false;
    txt.textContent = `本机时钟与服务端偏差 ${ms > 0 ? '+' : ''}${Math.round(ms / 1000)} 秒，倒计时可能有误差，建议开启系统自动校时。`;
  } else {
    banner.hidden = true;
  }
}

function openServerPanel() {
  const existing = document.querySelector('.panel-mask');
  if (existing) { existing.remove(); return; }
  const cfg = loadConfig();
  const skewStr = Math.abs(cfg.serverSkewMs) < 1000
    ? `${cfg.serverSkewMs} ms`
    : `${cfg.serverSkewMs > 0 ? '+' : ''}${Math.round(cfg.serverSkewMs / 1000)} s`;

  const host = document.createElement('div');
  host.className = 'panel-mask';
  host.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true">
      <div class="panel-head"><b>服务端与本机设备</b><div class="sp"></div>
        <button type="button" class="btn icon-only sm" id="sp-close" aria-label="关闭">${ICO.close(16)}</button></div>
      <form class="panel-body">
        ${switchButton()}
        <label class="fld"><span>服务端地址</span>
          <input class="input" id="sp-url" spellcheck="false" autocomplete="off" value="${esc(cfg.baseUrl)}"></label>
        <div class="login-row">
          <span class="login-hint" id="sp-hint"></span>
          <button type="button" class="btn sm tonal" id="sp-test">测试连接</button></div>
        <div class="srv-meta"><span>当前时钟偏差</span><span class="mono">${esc(skewStr)}</span></div>
        <div class="panel-err" id="sp-err"></div>
        <button class="btn solid panel-submit" type="submit">切换到此服务端</button>
        <div class="mid-block">
          <span class="mid-title">本机 machine-id</span>
          <div class="mid-row">
            <input class="input mono mid-val" id="sp-mid" readonly value="读取中…">
            <button type="button" class="btn sm tonal" id="sp-copy">复制</button></div>
        </div>
      </form>
    </div>`;
  document.body.appendChild(host);

  const close = () => host.remove();
  wireMode(host, flash);
  const q = <T extends HTMLElement>(sel: string) => host.querySelector<T>(sel)!;
  const hint = q<HTMLSpanElement>('#sp-hint');
  const err = q<HTMLDivElement>('#sp-err');
  const url = q<HTMLInputElement>('#sp-url');
  const form = q<HTMLFormElement>('form.panel-body');
  const setHint = (text: string, kind: '' | 'ok' | 'bad' = '') => {
    hint.textContent = text;
    hint.className = `login-hint ${kind}`;
  };
  q<HTMLButtonElement>('#sp-close').onclick = close;
  host.addEventListener('click', (ev) => { if (ev.target === host) close(); });
  void getMachineId().then((id) => { q<HTMLInputElement>('#sp-mid').value = id || '非桌面客户端，无 machine-id'; });
  q<HTMLButtonElement>('#sp-copy').onclick = async () => {
    const id = await getMachineId();
    if (!id) { setHint('拿不到 machine-id', 'bad'); return; }
    const ok = await copyText(id);
    setHint(ok ? '已复制 machine-id' : '复制失败，请手动选中', ok ? 'ok' : 'bad');
  };
  q<HTMLButtonElement>('#sp-test').onclick = async (ev) => {
    const norm = normalizeBaseUrl(url.value);
    if (!norm) { setHint('地址格式不对，需要 http:// 或 https:// 开头', 'bad'); return; }
    const btn = ev.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    setHint('测试中…');
    const r = await probeServer(norm);
    btn.disabled = false;
    setHint(r.ok ? '连上了' : r.reason, r.ok ? 'ok' : 'bad');
  };
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const norm = normalizeBaseUrl(url.value);
    if (!norm) { setHint('地址格式不对，需要 http:// 或 https:// 开头', 'bad'); return; }
    if (norm === loadConfig().baseUrl) { close(); return; }
    switchServer(norm);
    err.textContent = '已切换，正在重新登录…';
    void reloadAfterAccountChange();
  });
  url.focus();
  url.select();
}

/* ------------------------------------------------------ 跨窗口事件 */

function wireEvents() {
  if (!hasTauri()) return;
  listen<{ pursuitId: string; version: number; action: FollowupAction; note?: string; to?: number; steps?: string[]; stepEdits?: StepEdit[] }>(
    'takeover:action', async ({ payload }) => {
      const { pursuitId, action, version, ...extra } = payload;
      await handleTakeover(pursuitId, version, (target) => runFollowup(pursuitId, action, extra, target));
    },
  );
  listen<{ id: string; version: number; step: string }>('takeover:step', async ({ payload }) => {
    const { id, version, step } = payload;
    await handleTakeover(id, version, async (target) => {
      if (target.steps.find((s) => s.state !== 'done')?.id !== step) return;
      if (id.startsWith('test-')) await runFollowup(id, 'done');
      else await finishStep(id, step);
    });
  });
  listen<{ id: string; version: number }>('takeover:next', ({ payload }) => {
    if (!lastTakeover || submittingTakeovers.has(payload.id)) return;
    const active = lastTakeover.items[lastTakeover.index];
    if (active?.id !== payload.id || active.version !== payload.version) return;
    lastTakeover = {
      ...lastTakeover,
      index: Math.min(lastTakeover.index + 1, lastTakeover.items.length - 1),
    };
    void emit('takeover:show', lastTakeover);
  });
  listen<{ pursuitId: string; url: string }>('takeover:open-url', async (ev) => {
    quiet('open_external', { url: ev.payload.url });
  });
  let lastCaptureId: string | undefined;
  listen<{ requestId: string; owner: string; text: string; dueAt: number | null; kind: string; strength: ReminderStrength }>(
    'capture:submit', async (ev) => {
      const { requestId, owner, text, dueAt, kind, strength } = ev.payload;
      if (leavingAccount || !requestId || requestId === lastCaptureId) return;
      if (!owner || owner !== captureOwner()) {
        send('capture:result', { requestId, ok: false, message: '账号或使用模式已改变，请重新打开快速记' });
        return;
      }
      lastCaptureId = requestId;
      try {
        await api.create({
          text, kind: kind as 'text' | 'link' | 'path', dueAt, strength,
          url: kind === 'link' ? text : null,
          path: kind === 'path' ? text : null,
        });
        send('capture:result', { requestId, ok: true });
        void refresh();
      } catch (err) {
        send('capture:result', { requestId, ok: false, message: err instanceof Error ? err.message : '保存失败' });
      }
    },
  );
  listen('tray:capture', () => quiet('show_capture'));
  listen('hotkey:capture', () => quiet('show_capture'));
  listen('tray:quit', () => rt?.close());
}

/* ------------------------------------------------------------ 启动 */

function boot() {
  renderShell();
  wireEvents();
  document.addEventListener('visibilitychange', syncMainVisibility);
  setLink('connecting');
  if (hasTauri()) {
    if (isDesktop()) {
      void native('set_close_behavior', { behavior: closeBehavior() });
      listen<{ visible: boolean }>('main:visibility', ({ payload }) => {
        mainHidden = !payload.visible;
        syncMainVisibility();
      });
      void invoke<boolean>('is_main_visible')
        .then((visible) => {
          mainHidden = !visible;
          syncMainVisibility();
        })
        .catch(() => {});
    }
    void native('log_event', { level: 'info', message: '客户端启动' });
  }
  if (isLocal()) {
    setLink('open');
    startLocal(onRealtime);
  } else {
    rt = new Realtime(onRealtime, setLink);
    rt.connect();
    void loadDevices();
    if (!loadConfig().device) window.setInterval(() => { if (!isMainHidden()) void refresh(); }, 10_000);
  }
  void refresh();

  renderUpdateBadge();
  syncMainVisibility();
  tickUrgency();
  window.setInterval(() => { if (!isMainHidden()) tickUrgency(); }, 20_000);
}

function applyDevices(devices: Device[]) {
  state.devices = devices ?? [];
  const mine = loadConfig().device?.id;
  const self = state.devices.find((d) => d.id === mine);
  if (self) self.online = linkState === 'open';
  renderSidebar();
  if (document.getElementById('set-devices')) renderDeviceRows();
}

function loadDevices() {
  return api.devices()
    .then((r) => applyDevices(r.devices))
    .catch(() => {});
}

function notifyWeakDigest(count: number, oldestDueAt: number, sample: string) {
  if (count <= 0) return;
  lastWeakDigestAt = Date.now();
  const late = lateBy(oldestDueAt);
  const body = `最早一条已逾期 ${late || '片刻'} · ${sample.slice(0, 36)}`;
  ringPing({ title: `有 ${count} 条提醒已逾期未处理`, body });
  flash(`有 ${count} 条提醒已逾期未处理（${body}）`);
}

function onRealtime(msg: ServerMessage) {
  switch (msg.t) {
    case 'welcome': {
      const overdue = msg.overdue ?? [];
      const strongOver = overdue.filter((p) => p.strength === 'strong');
      const weakOver = overdue.filter((p) => p.strength === 'weak');
      if (strongOver.length > 0) {
        strongOver.forEach((p, i) => enqueueTakeover(p, '上线补发：有逾期未处理的强提醒', i === 0));
      }
      if (weakOver.length > 0) {
        notifyWeakDigest(weakOver.length, weakOver[0].dueAt ?? serverNow(), weakOver[0].text);
      } else if (msg.missed.length && strongOver.length === 0) {
        flash(`上线补发 ${msg.missed.length} 条跟进，已同步到列表`);
      }
      if (msg.devices) applyDevices(msg.devices);
      else void loadDevices();
      if (state.selected) loadFollowups(state.selected);
      void refresh();
      break;
    }
    case 'pursuit.overdue_digest':
      notifyWeakDigest(msg.count, msg.oldestDueAt, msg.sample);
      void refresh();
      break;
    case 'pursuit.weekly_plan': {
      const body = `未来 7 天 ${msg.next7d} 件${msg.undated ? ` · ${msg.undated} 条没定时间` : ''}`;
      ringPing({ title: '本周计划', body });
      flash(`${body} · 去计划里安排`, 'plan');
      break;
    }
    case 'devices.changed':
      applyDevices(msg.devices);
      break;
    case 'pursuit.stepped': {
      const p = msg.pursuit;
      const previous = findPursuit(p.id);
      if (p.progressedAt && p.progressedAt > (previous?.progressedAt ?? 0)) {
        control.dismissedElsewhere(p.id);
        if (dropTakeoverItem(p.id)) showTakeover();
      }
      void refresh();
      break;
    }
    case 'pursuit.created':
    case 'pursuit.updated':
      if (state.selected === msg.pursuit.id) loadAudit(msg.pursuit.id);
      void refresh();
      break;
    case 'pursuit.followed':
      control.dismissedElsewhere(msg.pursuit.id);
      if (dropTakeoverItem(msg.pursuit.id)) showTakeover();
      if (state.selected === msg.pursuit.id) loadFollowups(msg.pursuit.id);
      void refresh();
      break;
    case 'pursuit.deleted':
      if (dropTakeoverItem(msg.pursuitId)) showTakeover();
      void refresh();
      break;
    case 'pursuit.focused':
      state.focus = { serverTs: serverNow(), items: msg.items };
      renderAll();
      break;
    case 'pursuit.nudge':
      control.fire(msg.pursuit, msg.level, msg.reason, msg.channel);
      void refresh();
      break;
    case 'settings.changed':
      saveConfig({ settings: msg.settings });
      void refresh();
      break;
    default:
      break;
  }
}

void countAll;
applyTheme(loadTheme());
onUnauthorized(() => { void reloadAfterAccountChange(); });

(async () => {
  platform = await getPlatform();
  if (!await prepareMode(document.body, false, flash)) return;
  initUpdater(platform, flash);
  if (isLocal()) { boot(); return; }
  const cfg = loadConfig();
  if (!cfg.token && !cfg.baseUrl) { renderSetup(); return; }
  try {
    if ((await api.setupStatus()).needed) { renderSetup(); return; }
  } catch { /* 连不上走登录/启动 */ }
  if (cfg.token) boot();
  else renderLogin();
})();
