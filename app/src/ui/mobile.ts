import { askDelay, delayClass, delayTag, entryTime, stepButton } from './deadlines';
import { buildTimeline, type TimelineEntry } from '../timeline';
import { dayKeyOf, nextWorkdayAt, resolveCalendarDay } from '../../../shared/calendar';
import { addLocalDays, buildDashboard, dashboardRange, formatDuration, type DashboardData, type DashboardDay, type DashboardFocusItem, type DashboardScope, type DashboardTaskItem } from '../dashboard';
import { isLocal, startLocal } from '../local/runtime';
import { modeCard, prepareMode, switchButton, wireMode } from '../local/ui';
import { invoke } from '@tauri-apps/api/core';
import { initUpdater, openAbout } from '../about';
import {
  ApiError, Realtime, api, checkinStrip, clearToken, dayLabel, dueLabel, getMachineId, getPlatform,
  hhmm, inQuietHours, isCheckinPursuit, lateBy, loadConfig, normalizeBaseUrl, onUnauthorized,
  parseInput, probeServer, saveConfig,
  serverNow, staleLabel, switchServer, versionOf, warmthOf, countsOf, filterForView,
  advanceStrip, advanceDueLabel,
  DAY_FILTER_LABEL, FREQ_LABEL, FOLLOWUP_ACTION_LABEL, rowActions, groupForView,
  type AuditEntry, type ClientPlatform, type DayFilter, type Followup, type FollowupAction,
  type Pursuit, type PursuitStatus, type ReminderStrength,
  type ServerMessage, type Settings, type StartLead, type StepEdit,
} from '../api';
import { AUDIT_FIELD_LABEL, actionsFor } from '../../../shared/types';
import {
  ALLDAY_WINDOWS_TEXT, WORKDAY_WINDOWS_TEXT, buildRecurrence, completionLabel, fieldsFor,
  ruleFields, type Freq, type RuleFields,
} from './recurrence-form';
import {
  checkinSummary, friendlyScheduleError, mountWorkCalendar,
  openCreateCheckinDialog, openWorkCalendarDialog,
} from './calendar-panel';
import { FollowupController } from '../alarm';
import { canTakeOver, NativeTakeover, type TakeoverTicket } from './native-takeover';
import { ICO } from '../icons';
import { avatar } from './identity';
import { applyTheme, loadTheme, saveTheme, THEMES } from '../theme';
import { openConfirmDialog, openDateTimePicker, openStepsDialog } from '../widgets';
import '../styles-mobile.css';

const app = document.getElementById('app')!;
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

type Tab = 'today' | 'plan' | 'stats' | 'settings';
type View = Tab | 'detail';
type PlanFilter = 'plan' | 'done' | 'archived';

let platform: ClientPlatform = 'android';
let view: View = 'today';
let lastTab: Tab = 'today';
let planFilter: PlanFilter = 'plan';
let rt: Realtime | null = null;
let nativePush = false;
let allPursuits: Pursuit[] = [];
let pursuits: Pursuit[] = [];
let followups: Followup[] = [];
let followupsState: 'idle' | 'loading' | 'ok' | 'error' = 'idle';
let followupsSeq = 0;
let auditLogs: AuditEntry[] = [];
let auditState: 'idle' | 'loading' | 'ok' | 'error' = 'idle';
let auditSeq = 0;
let todayCount = 0;
let selectedId: string | null = null;
let proximityTimer: number | null = null;
const localHandled = new Map<string, number>();

const mobileTakeoverQueue: Pursuit[] = [];

function showNextMobileTakeover() {
  if (!mobileTakeoverQueue.length) {
    document.getElementById('m-takeover')?.remove();
    nativeTakeover.drained();
    return;
  }
  showMobileTakeover(mobileTakeoverQueue[0], mobileTakeoverQueue.length);
}

function removeMobileTakeover(id: string) {
  nativeTakeover.discard(id);
  const i = mobileTakeoverQueue.findIndex(x => x.id === id);
  if (i < 0) return;
  mobileTakeoverQueue.splice(i, 1);
  showNextMobileTakeover();
}

const nativeTakeover = new NativeTakeover(
  () => invoke<TakeoverTicket | null>('plugin:push|takeover'),
  async () => {
    const list = await api.allPursuits();
    if (isLocal() || inQuietHours(loadConfig().settings)) return [];
    return list;
  },
  (p) => {
    const idx = mobileTakeoverQueue.findIndex((x) => x.id === p.id);
    if (idx >= 0) mobileTakeoverQueue.splice(idx, 1);
    mobileTakeoverQueue.unshift(p);
    showNextMobileTakeover();
  },
  (session) => { void invoke('plugin:push|finish_takeover', { session }).catch(() => {}); },
  serverNow,
);

function consumeNativeTakeover() {
  if (hasTauri() && !isLocal()) void nativeTakeover.consume();
}

const control = new FollowupController({
  onNotify: (p, reason, attempt) => {
    // 系统通知由原生保活服务发出，WebView 只做前台轻提示避免重复
    if (isLocal()) notify(p.text, reason);
    toast(`${p.text} · ${reason}${attempt > 1 ? ` · 第 ${attempt} 次` : ''}`);
  },
  onTakeover: (p) => {
    const idx = mobileTakeoverQueue.findIndex((x) => x.id === p.id);
    if (idx >= 0) mobileTakeoverQueue[idx] = p;
    else mobileTakeoverQueue.push(p);
    showNextMobileTakeover();
  },
  onStop: (p, reason) => {
    removeMobileTakeover(p.id);
    if (!isLocal() && reason === 'elsewhere' && Date.now() - (localHandled.get(p.id) ?? 0) > 3000) {
      toast('这条已在别的设备上处理掉了');
    }
    void refresh();
  },
});

function hasTauri(): boolean {
  return typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== 'undefined';
}

function esc(s: string): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
  ));
}

async function notify(title: string, body: string): Promise<boolean> {
  if (!hasTauri()) return false;
  try {
    await invoke('ping', { title, body, sound: loadConfig().settings.sound });
    return true;
  } catch { return false; }
}

let toastTimer: number | null = null;
function toast(msg: string) {
  let el = document.querySelector<HTMLElement>('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('on');
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el!.classList.remove('on'), 3200);
}

/* ------------------------------------------------------------ 骨架 */

const TAB_TITLE: Record<Tab, string> = {
  today: '今日待办',
  plan: '计划',
  stats: '推进看板',
  settings: '设置',
};

function shell(): string {
  const curTheme = loadTheme();
  return `
  <header class="m-top" id="m-top">
    <span class="brand-mark">${ICO.brand()}</span>
    <b id="m-title">今日待办</b>
    <span class="sp"></span>
    <button type="button" class="m-conn" id="conn" aria-label="连接状态与服务端"><span class="dot"></span><span id="conn-txt">未连接</span></button>
    <button type="button" class="btn icon-btn" id="m-theme" aria-label="切换主题">${curTheme === 'dark' ? ICO.sun(20) : ICO.moon(20)}</button>
  </header>
  <section class="m-view" id="v-today"></section>
  <section class="m-view" id="v-plan"></section>
  <section class="m-view" id="v-stats"></section>
  <section class="m-view" id="v-settings"></section>
  <section class="m-view" id="v-detail"></section>
  <nav class="m-nav" id="m-nav">
    <button type="button" data-tab="today" class="on">
      <span class="nav-pill">${ICO.today(22)}<span class="nav-badge" id="b-today" hidden></span></span>
      <span>今日</span>
    </button>
    <button type="button" data-tab="plan">
      <span class="nav-pill">${ICO.plan(22)}<span class="nav-badge" id="b-plan" hidden></span></span>
      <span>计划</span>
    </button>
    <button type="button" data-tab="stats">
      <span class="nav-pill">${ICO.stats(22)}</span>
      <span>看板</span>
    </button>
    <button type="button" data-tab="settings">
      <span class="nav-pill">${ICO.settings(22)}</span>
      <span>设置</span>
    </button>
    <button type="button" class="m-fab" id="m-fab" aria-label="快速记一条">${ICO.add(24)}</button>
  </nav>`;
}

let expandedEntry: string | null = null;

function setView(v: View) {
  expandedEntry = null;
  view = v;
  if (v !== 'detail') lastTab = v;
  const isDetail = v === 'detail';

  document.getElementById('m-top')!.hidden = isDetail;
  document.getElementById('m-nav')!.hidden = isDetail;
  document.getElementById('m-fab')!.hidden = isDetail || v === 'settings';

  if (!isDetail) {
    document.getElementById('m-title')!.textContent = TAB_TITLE[v];
    document.querySelectorAll<HTMLElement>('#m-nav [data-tab]').forEach((b) => {
      b.classList.toggle('on', b.dataset.tab === v);
    });
  }

  document.querySelectorAll<HTMLElement>('.m-view').forEach((el) => el.classList.remove('on'));
  document.getElementById(`v-${v}`)?.classList.add('on');

  if (v === 'today') { renderTodayShell(); void loadList('today'); }
  if (v === 'plan') { renderPlanShell(); void loadList(planFilter); }
  if (v === 'stats') void renderMobileStats();
  if (v === 'settings') renderSettings();
  if (v === 'detail') renderDetail();
}

function setConn(state: 'connecting' | 'open' | 'closed') {
  const el = document.getElementById('conn');
  const txt = document.getElementById('conn-txt');
  if (!el || !txt) return;
  el.className = `m-conn ${state}`;
  txt.textContent = state === 'open' ? '已连接' : state === 'connecting' ? '连接中' : '已断开';
}

/* ------------------------------------------------------------ 底栏加号随手记 Bottom Sheet */

function openCaptureSheet() {
  let strength: ReminderStrength = 'weak';
  let startNow = false;
  const mask = document.createElement('div');
  mask.className = 'md-mask sheet-mode';
  const dlg = document.createElement('div');
  dlg.className = 'md-dialog';
  dlg.setAttribute('role', 'dialog');
  dlg.setAttribute('aria-modal', 'true');
  dlg.innerHTML = `
    <div class="md-drag-bar"></div>
    <div class="md-dialog-head">
      <h3>快速记一条</h3>
      <button type="button" class="wd-btn icon" id="cap-close" aria-label="关闭">${ICO.close(18)}</button>
    </div>
    <div class="md-dialog-body">
      <textarea class="input" id="cap-in" rows="3" placeholder="例如，明天 15:00 交周报" autocomplete="off"></textarea>
      <div class="cap-chips" id="cap-quick">
        <button type="button" class="cap-chip" data-append="1小时后 ">+1 小时</button>
        <button type="button" class="cap-chip" data-append="今天18:00 ">今晚 18:00</button>
        <button type="button" class="cap-chip" data-append="明天9:00 ">明早 9:00</button>
      </div>
      <div class="cap-chips" id="cap-parse"></div>
      <div style="margin-top:10px">
        <button type="button" class="cap-chip" id="cap-start-now" title="从现在起进入今日「在推进」，不发额外提醒">+ 现在开始推进</button>
      </div>
      <div style="margin-top:14px">
        <div class="seg" id="cap-seg">
          <button type="button" class="on" data-strength="weak">弱提醒（通知）</button>
          <button type="button" data-strength="strong">${ICO.bolt(14)}强提醒（弹窗）</button>
        </div>
      </div>
    </div>
    <div class="md-dialog-foot">
      <button type="button" class="wd-btn filled" id="cap-save" style="width:100%">记下来</button>
    </div>`;
  mask.appendChild(dlg);
  document.body.appendChild(mask);

  const input = dlg.querySelector<HTMLTextAreaElement>('#cap-in')!;
  const parseEl = dlg.querySelector<HTMLElement>('#cap-parse')!;
  const close = () => mask.remove();

  const renderPreview = () => {
    const v = input.value.trim();
    if (!v) {
      parseEl.innerHTML = `<span class="set-val">未填时间：${strength === 'strong' ? '强提醒默认 2 小时后' : '弱提醒默认 1 天后'}</span>`;
      return;
    }
    const p = parseInput(v);
    parseEl.innerHTML = `
      <span class="cap-chip ${p.kind === 'text' ? '' : 'hot'}">${esc(p.kindLabel)}</span>
      <span class="cap-chip ${p.remindAt !== null ? 'hot' : ''}">${esc(p.remindAt !== null ? `截止：${p.timeLabel}` : '未填时间 · 使用默认截止')}</span>`;
  };

  input.addEventListener('input', renderPreview);
  dlg.querySelector('#cap-quick')!.addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-append]');
    if (!b) return;
    input.value = `${b.dataset.append!}${input.value.replace(/^(1小时后 |今天18:00 |明天9:00 )/, '')}`;
    renderPreview();
    input.focus();
  });
  dlg.querySelector('#cap-seg')!.addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-strength]');
    if (!b) return;
    strength = b.dataset.strength as ReminderStrength;
    dlg.querySelectorAll<HTMLElement>('#cap-seg [data-strength]').forEach((x) => {
      const on = x.dataset.strength === strength;
      x.classList.toggle('on', on);
      x.classList.toggle('hot', on && strength === 'strong');
    });
    renderPreview();
  });
  dlg.querySelector('#cap-start-now')!.addEventListener('click', (ev) => {
    startNow = !startNow;
    (ev.currentTarget as HTMLElement).classList.toggle('hot', startNow);
    renderPreview();
  });
  dlg.querySelector('#cap-close')!.addEventListener('click', close);
  mask.addEventListener('mousedown', (ev) => { if (ev.target === mask) close(); });

  dlg.querySelector('#cap-save')!.addEventListener('click', async () => {
    const text = input.value.trim();
    if (!text) { toast('先写点什么'); return; }
    const p = parseInput(text);
    try {
      const { pursuit } = await api.create({
        text, kind: p.kind,
        url: p.kind === 'link' ? text : null,
        path: p.kind === 'path' ? text : null,
        dueAt: p.remindAt,
        strength,
        startLead: startNow ? 'now' : 'due',
      });
      close();
      const due = pursuit?.dueAt ?? p.remindAt;
      const end = new Date(serverNow());
      end.setHours(23, 59, 59, 999);
      const inToday = due !== null && due <= end.getTime();
      const adv = !inToday && startNow ? ' · 已加入今日「在推进」，今天不提醒' : '';
      toast(due === null
        ? '已存进待办'
        : `已保存 · 截止 ${dayLabel(due)} ${hhmm(due)}${adv}`);
      void refresh();
    } catch (e) {
      toast('保存失败：' + msgOf(e));
    }
  });

  renderPreview();
  setTimeout(() => input.focus(), 60);
}

/* ------------------------------------------------------------ 列表（今日 / 计划） */

function renderTodayShell() {
  const host = document.getElementById('v-today')!;
  if (!host.querySelector('#today-scroll')) {
    host.innerHTML = '<div class="list-scroll" id="today-scroll"></div>';
  }
}

function renderPlanShell() {
  const host = document.getElementById('v-plan')!;
  host.innerHTML = `
  <div class="chip-bar">
    <button type="button" class="f-chip ${planFilter === 'plan' ? 'on' : ''}" data-plan-filter="plan">未完成</button>
    <button type="button" class="f-chip ${planFilter === 'done' ? 'on' : ''}" data-plan-filter="done">已完成</button>
    <button type="button" class="f-chip ${planFilter === 'archived' ? 'on' : ''}" data-plan-filter="archived">已归档</button>
  </div>
  <div class="list-scroll" id="plan-scroll"></div>`;
  host.querySelectorAll<HTMLElement>('[data-plan-filter]').forEach((b) => {
    b.onclick = () => {
      planFilter = b.dataset.planFilter as PlanFilter;
      renderPlanShell();
      void loadList(planFilter);
    };
  });
}

function entryHtml(p: Pursuit, advance?: string): string {
  const id = esc(p.id);
  const u = advance ? 'none' : warmthOf(p);
  const ci = isCheckinPursuit(p) ? checkinSummary(p) : null;
  const actions = rowActions(p.status, p.recurrence);
  const active = p.status === 'active';
  const expanded = expandedEntry === p.id;
  const progress = p.steps.length ? `${p.steps.filter(s => s.state === 'done').length}/${p.steps.length}` : '';
  const timing = advance ? `<span class="entry-due">${esc(advance)}</span>` : entryTime(p, u, ci, true);
  const quick = actions.includes('checkin') ? 'checkin' : actions.includes('done') && !p.recurrence ? 'done' : null;
  const label = ci?.btnLabel ?? '完成';

  return `<article class="entry u-${u}${delayClass(p)} ${p.status}">
    <div class="entry-row">
      <button type="button" class="entry-main" data-open="${id}">
        <span class="txt">${esc(p.text)}</span>
        <span class="entry-meta">
          ${timing}
          ${ci ? `<span>${esc(ci.progressText)}</span>` : p.recurrence ? '<span>重复</span>' : ''}
          ${progress ? `<span aria-label="步骤进度 ${progress}">${progress}</span>` : ''}
          ${p.project ? `<span class="entry-project">${esc(p.project)}</span>` : ''}
        </span>
      </button>
      ${quick ? `<button type="button" class="entry-quick" data-follow="${quick}" data-id="${id}" aria-label="${esc(label)}：${esc(p.text)}">${quick === 'done' ? ICO.done(23) : esc(label)}</button>` : ''}
      <button type="button" class="entry-toggle" aria-expanded="${expanded}" aria-label="更多操作：${esc(p.text)}" data-expand="${id}">${ICO.chevronDown(19)}</button>
    </div>
    <div class="entry-actions"${expanded ? '' : ' hidden'}>
      ${delayTag(p)} ${stepButton(p)}
      ${active ? `<button type="button" class="btn sm tonal" data-follow="later" data-id="${id}">${ICO.clock(15)}延期</button>
        ${ci ? '' : `<button type="button" class="btn sm tonal" data-follow="smaller" data-id="${id}">${ICO.split(15)}拆小</button>`}` : ''}
      ${actions.filter(a => a !== quick).map(a => `<button type="button" class="btn sm ${a === 'archive' ? 'danger' : 'tonal'}" data-follow="${a}" data-id="${id}">${a === 'done' ? completionLabel(p.recurrence) : FOLLOWUP_ACTION_LABEL[a]}</button>`).join('')}
      ${p.status === 'archived' ? `<button type="button" class="btn sm danger" data-del="${id}">删除</button>` : ''}
    </div>
  </article>`;
}

function groupMobile(list: Pursuit[], kind: 'today' | PlanFilter): Array<{ title: string; hot?: boolean; items: Pursuit[] }> {
  if (kind === 'done' || kind === 'archived') return [{ title: '', items: list }];
  return groupForView(list, kind === 'today' ? 'today' : 'plan');
}

function planCardsMobile(): string {
  const now = serverNow();
  const map = new Map<string, { name: string; total: number; done: number; nextDueAt: number | null }>();
  for (const p of allPursuits) {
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
  return `<div class="m-project-cards">${rows.map((r) => `
    <div class="m-project-card">
      <div class="m-project-top"><b>${esc(r.name)}</b><span class="mono">${r.total} 条</span></div>
      <div class="m-project-next">${r.nextDueAt === null ? '暂无后续节点' : `下一个 ${esc(dayLabel(r.nextDueAt))} ${esc(hhmm(r.nextDueAt))}`}</div>
      <div class="m-project-sub">该标签下 ${r.total} 条，完成 ${r.done} 条</div>
    </div>`).join('')}</div>`;
}

function remainingMobile(): { week: number; undated: number; next: Pursuit[] } {
  const now = serverNow();
  const end = new Date(now);
  end.setHours(23, 59, 59, 999);
  const weekEnd = end.getTime() + 7 * 86_400_000;
  const ids = advanceStrip(allPursuits, now).ids;
  const open = allPursuits.filter((p) =>
    p.status !== 'done' && p.status !== 'archived' && !ids.has(p.id));
  const next = open.filter((p) => p.dueAt !== null && p.dueAt > end.getTime() && p.dueAt <= weekEnd)
    .sort((a, b) => (a.dueAt ?? 0) - (b.dueAt ?? 0));
  return {
    week: next.length,
    undated: open.filter((p) => p.dueAt === null).length,
    next,
  };
}

function todayBridgeMobile(): string {
  const r = remainingMobile();
  if (!r.week && !r.undated) return '';
  const shown = r.next.slice(0, 3);
  return `<div class="m-bridge">
    <div class="m-bridge-head"><span>接下来 7 天</span><span class="mono">${r.week} 件</span><button type="button" class="m-link" data-go="plan">查看计划 →</button></div>
    ${shown.map((p) => `<button type="button" class="m-bridge-row" data-go="plan">
      <span class="when mono">${esc(dayLabel(p.dueAt))} ${esc(hhmm(p.dueAt))}</span>
      <span class="title">${esc(p.text)}</span>
      ${p.project ? `<span class="m-pchip">${esc(p.project)}</span>` : ''}
    </button>`).join('')}
    ${(r.next.length > shown.length || r.undated) ? `<div class="m-bridge-foot">${r.next.length > shown.length ? `还有 ${r.next.length - shown.length} 件` : ''}${r.next.length > shown.length && r.undated ? ' · ' : ''}${r.undated ? `${r.undated} 条没定时间` : ''}</div>` : ''}
  </div>`;
}

function checkinStripMobile(): string {
  const now = serverNow();
  const items = checkinStrip(allPursuits, now);
  if (!items.length) {
    return `<div class="m-checkin-bar is-empty">
      <span>日常打卡</span>
      <button type="button" class="btn sm ghost" data-new-checkin="1">+ 新建打卡</button>
    </div>`;
  }
  return `<div class="m-checkin-bar">
    <div class="m-checkin-head">
      <span>日常打卡（${items.length}）</span>
      <button type="button" class="btn sm ghost" data-new-checkin="1">+ 新建打卡</button>
    </div>
    ${items.map((p) => {
      const ci = checkinSummary(p, now);
      return `<div class="m-checkin-row${ci.dueNow ? ' due' : ''}" data-open="${esc(p.id)}">
        <div class="m-ck-main">
          <div class="m-ck-title">${esc(p.text)} <span class="mono m-ck-prog">${esc(ci.progressText)}</span></div>
          <div class="m-ck-sub mono">${esc(ci.nextText)}</div>
        </div>
        <button type="button" class="btn sm ${ci.dueNow ? 'solid' : 'tonal'}" data-follow="checkin" data-id="${esc(p.id)}">${esc(ci.btnLabel)}</button>
      </div>`;
    }).join('')}
  </div>`;
}

function stripHtmlMobile(): string {
  const now = serverNow();
  const strip = advanceStrip(allPursuits, now);
  if (!strip.all) return '';
  return `<div class="m-strip-head">在推进（${strip.all}）· 今天不提醒</div>${strip.shown.map(p => entryHtml(p, advanceDueLabel(p, now))).join('')}
    ${strip.more ? `<div class="m-strip-more">还有 ${strip.more} 条，去计划按日期查看 →</div>` : ''}`;
}

function todayTailMobile(): string {
  const r = remainingMobile();
  if (!r.week && !r.undated) return '';
  return `<div class="m-today-tail">
    <span>${r.week ? `后面 7 天还有 ${r.week} 件` : ''}${r.week && r.undated ? ' · ' : ''}${r.undated ? `${r.undated} 条没定时间` : ''}</span>
    <button type="button" class="m-link" data-go="plan">查看计划 →</button>
  </div>`;
}

function bindNewCheckin(box: HTMLElement) {
  box.querySelectorAll<HTMLElement>('[data-new-checkin]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      openCreateCheckinDialog({
        mobile: true,
        onCreated: async (pursuit) => {
          toast(`已创建打卡「${pursuit.text}」`);
          await refresh();
          openDetail(pursuit.id);
        },
      });
    };
  });
}

function renderEntries(kind: 'today' | PlanFilter) {
  const box = document.getElementById(kind === 'today' ? 'today-scroll' : 'plan-scroll');
  if (!box) return;
  const checkins = kind === 'today' ? checkinStripMobile() : '';
  if (!pursuits.length) {
    const emptyText = {
      today: '今日无到期事项', plan: '暂无计划', done: '暂无已完成事项', archived: '暂无归档',
    }[kind];
    const bridge = kind === 'today' ? todayBridgeMobile() : '';
    const strip = kind === 'today' ? stripHtmlMobile() : '';
    box.innerHTML = `${checkins}<div class="empty"><div class="empty-ico">${ICO.today(24)}</div><b>${emptyText}</b></div>${bridge}${strip}`;
    bindFollowButtons(box);
    bindNewCheckin(box);
    box.querySelectorAll<HTMLElement>('[data-open]').forEach((el) => {
      el.onclick = () => openDetail(el.dataset.open!);
    });
    return;
  }
  const cards = kind === 'plan' ? planCardsMobile() : '';
  const tail = kind === 'today' ? todayTailMobile() : '';
  const strip = kind === 'today' ? stripHtmlMobile() : '';
  const groups = groupMobile(pursuits, kind);
  box.innerHTML = `${checkins}${cards}${groups.map((g) => `
    ${g.title ? `<div class="m-group${g.hot ? ' hot' : ''}"><span>${g.title}</span><span class="line"></span></div>` : ''}
    ${g.items.map(p => entryHtml(p)).join('')}`).join('')}${strip}${tail}`;

  bindFollowButtons(box);
  bindNewCheckin(box);
  box.querySelectorAll<HTMLElement>('[data-open]').forEach((el) => {
    el.onclick = () => openDetail(el.dataset.open!);
  });
}

function remember(p: Pursuit) {
  for (const items of [pursuits, allPursuits]) {
    const i = items.findIndex(x => x.id === p.id);
    if (i >= 0) items[i] = p;
    else if (items === allPursuits) items.push(p);
  }
}

const savingSteps = new Set<string>();
async function finishStep(id: string, step: string) {
  if (savingSteps.has(id)) return;
  savingSteps.add(id);
  try {
    localHandled.set(id, Date.now());
    const { pursuit } = await api.updateStep(step, { state: 'done' });
    remember(pursuit);
    if (control.current?.id === id) control.acknowledge('step');
    removeMobileTakeover(id);
    if (view === 'detail' && selectedId === id) {
      const top = document.querySelector('.detail-scroll')?.scrollTop ?? 0;
      renderDetail();
      const detail = document.querySelector('.detail-scroll');
      if (detail) detail.scrollTop = top;
    }
    else await refresh();
    const next = pursuit.steps.find(x => x.state !== 'done');
    if (next) toast('下一步 · ' + next.text);
    else if (pursuit.status === 'active' && await openConfirmDialog({
      title: '所有步骤已完成', detail: '同时完成「' + pursuit.text + '」？',
      confirmText: completionLabel(pursuit.recurrence, '完成事项'), cancelText: '保留待办',
    })) await mobileFollowup(id, 'done');
  } catch (e) {
    toast(msgOf(e));
    if (view === 'detail') renderDetail();
  } finally {
    savingSteps.delete(id);
  }
}

function bindFollowButtons(root: HTMLElement) {
  const toggles = root.querySelectorAll<HTMLButtonElement>('[data-expand]');
  toggles.forEach(button => {
    button.onclick = () => {
      expandedEntry = expandedEntry === button.dataset.expand ? null : button.dataset.expand!;
      toggles.forEach(toggle => {
        const open = expandedEntry === toggle.dataset.expand;
        toggle.setAttribute('aria-expanded', String(open));
        toggle.closest('.entry')!.querySelector<HTMLElement>('.entry-actions')!.hidden = !open;
      });
      button.closest('.entry')!.scrollIntoView({ block: 'nearest' });
    };
  });
  root.querySelectorAll<HTMLElement>('[data-next]').forEach(b => {
    b.onclick = ev => {
      ev.stopPropagation();
      void finishStep(b.dataset.id!, b.dataset.next!);
    };
  });
  root.querySelectorAll<HTMLElement>('[data-follow]').forEach((b) => {
    b.onclick = (ev) => {
      ev.stopPropagation();
      void mobileFollowup(b.dataset.id!, b.dataset.follow as FollowupAction);
    };
  });
  root.querySelectorAll<HTMLElement>('[data-del]').forEach((b) => {
    b.onclick = async (ev) => {
      ev.stopPropagation();
      const ok = await openConfirmDialog({
        title: '删除这条归档记录？',
        detail: '删除后不可恢复。',
        confirmText: '删除',
        danger: true,
      });
      if (!ok) return;
      void api.deletePursuit(b.dataset.del!).then(() => {
        if (selectedId === b.dataset.del) { selectedId = null; if (view === 'detail') setView(lastTab); }
        toast('已删除');
        void refresh();
      }).catch((e) => toast(msgOf(e)));
    };
  });
}

async function loadList(kind: 'today' | PlanFilter) {
  try {
    allPursuits = await api.allPursuits();
    pursuits = [...filterForView(allPursuits, kind)].sort((a, b) =>
      (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || a.importanceSort - b.importanceSort);
    renderEntries(kind);
  } catch {
    toast('加载失败，请检查服务端连接');
  }
}

/* ------------------------------------------------------------ 移动端个人看板 */

let statsRequest = 0;
let boardScope: DashboardScope = 'week';
let boardMonthOffset = 0;
let boardSelectedDay: number | null = null;
const MB_WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const MB_STALE_DAY = 24 * 60 * 60_000;

function mbShortWhen(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${hhmm(ts)}`;
}

function mbWeekRange(start: number, end: number): string {
  const s = new Date(start);
  const e = new Date(end - 1);
  return s.getMonth() === e.getMonth()
    ? `${s.getMonth() + 1} 月 ${s.getDate()} 日 – ${e.getDate()} 日`
    : `${s.getMonth() + 1} 月 ${s.getDate()} 日 – ${e.getMonth() + 1} 月 ${e.getDate()} 日`;
}

function mbMonthLabel(start: number): string {
  const d = new Date(start);
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`;
}

function mbCalendarInfo(ts: number) {
  const resolved = resolveCalendarDay(dayKeyOf(ts), loadConfig().settings.calendar);
  const mark = !resolved.isWorkday ? '休' : resolved.source !== 'weekly' ? '班' : '';
  const title = `${resolved.isWorkday ? '工作日' : '休息日'}${resolved.label ? ` · ${resolved.label}` : ''}`;
  return { resolved, mark, title };
}

function mbTaskHtml(item: DashboardTaskItem, showStar = true): string {
  const p = item.pursuit;
  const done = item.done;
  const star = showStar && p.strength === 'strong' ? '<span class="mb-star" title="强提醒">★</span>' : '';
  const meta: string[] = [];
  if (!done && p.dueAt !== null) meta.push(`<span class="mb-time mono">${hhmm(p.dueAt)}</span>`);
  if (!done && item.delayCount > 0) meta.push(`<span class="mb-tag bad">延 ${item.delayCount} 次</span>`);
  else if (!done && item.overdueMs > 0 && p.dueAt !== null) meta.push(`<span class="mb-tag bad">逾期 ${esc(lateBy(p.dueAt))}</span>`);
  if (done && p.completedAt !== null) meta.push(`<span class="mb-time mono">${esc(mbShortWhen(p.completedAt))}</span>`);
  return `<div class="mb-task${done ? ' done' : ''}" data-review="${esc(p.id)}" title="${esc(p.text)}">
    <span class="mb-check" aria-hidden="true">${done ? '✓' : ''}</span>
    <span class="mb-task-main">
      <span class="mb-task-title">${star}${esc(p.text)}</span>
      ${meta.length ? `<span class="mb-task-meta">${meta.join('')}</span>` : ''}
    </span>
  </div>`;
}

function mbDayHtml(day: DashboardDay): string {
  const date = new Date(day.start);
  const info = mbCalendarInfo(day.start);
  const mark = info.mark ? ` <span class="mb-wcal ${info.mark === '休' ? 'off' : 'work'}" title="${esc(info.title)}">${info.mark}</span>` : '';
  return `<section class="mb-day${day.today ? ' today' : ''}${day.items.length === 0 ? ' blank' : ''}" data-tone="${day.index % 4}">
    <header class="mb-day-head">
      <span class="mb-day-date">${MB_WEEKDAYS[day.index]}<em>${date.getMonth() + 1}/${date.getDate()}</em>${day.today ? ' · 今天' : ''}${mark}</span>
      <span class="mb-day-count">${day.items.length}</span>
    </header>
    ${day.items.length ? `<div class="mb-day-items">${day.items.map((item) => mbTaskHtml(item)).join('')}</div>` : ''}
  </section>`;
}

function mbKeyCardHtml(items: DashboardTaskItem[]): string {
  const shown = items.slice(0, 4);
  return `<section class="mb-day mb-key-card" data-tone="4">
    <header class="mb-day-head">
      <span class="mb-day-date">★ 重点</span>
      <span class="mb-day-count">${items.length}</span>
    </header>
    ${items.length
      ? `<div class="mb-day-items">${shown.map((item) => mbTaskHtml(item, false)).join('')}</div>${items.length > shown.length ? `<div class="mb-more-hint">+${items.length - shown.length}</div>` : ''}`
      : '<div class="mb-empty-key">—</div>'}
  </section>`;
}

function mbFocusStatus(f: DashboardFocusItem): string {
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
    text = `停滞 ${Math.max(1, Math.floor(f.staleMs / MB_STALE_DAY))} 天`;
    tone = ' warn';
  }
  return `<span class="mb-status${tone}">${esc(text)}</span>`;
}

function mbFocusMeta(f: DashboardFocusItem): string {
  const p = f.pursuit;
  const parts: string[] = [];
  if (f.delayCount > 0) {
    if (f.delayDuration > 0) parts.push(`推后 ${formatDuration(f.delayDuration)}`);
    if (p.originalDue != null && p.dueAt !== null) parts.push(`${mbShortWhen(p.originalDue)} → ${mbShortWhen(p.dueAt)}`);
    else if (p.dueAt !== null) parts.push(`截止 ${mbShortWhen(p.dueAt)}`);
  } else if (p.dueAt !== null) {
    if (f.reason === 'today') parts.push(`截止 ${hhmm(p.dueAt)}`);
    else parts.push(`截止 ${dayLabel(p.dueAt)} ${hhmm(p.dueAt)}`);
  }
  if (f.totalSteps > 0) parts.push(`步骤 ${f.doneSteps}/${f.totalSteps}`);
  if (f.nextStep) parts.push(`下一步：${f.nextStep.text}`);
  return parts.join(' · ');
}

function mbFocusButtons(f: DashboardFocusItem): string {
  const p = f.pursuit;
  const acts = actionsFor(p.status, p.recurrence);
  const btns: string[] = [];
  if (f.nextStep) {
    btns.push(`<button type="button" class="mb-act-primary" data-next="${esc(f.nextStep.id)}" data-id="${esc(p.id)}">完成下一步</button>`);
  } else {
    btns.push(`<button type="button" class="mb-act-primary" data-follow="done" data-id="${esc(p.id)}">完成</button>`);
  }
  if (acts.includes('smaller')) btns.push(`<button type="button" class="mb-text-btn" data-follow="smaller" data-id="${esc(p.id)}">拆小</button>`);
  if (acts.includes('later')) btns.push(`<button type="button" class="mb-text-btn" data-follow="later" data-id="${esc(p.id)}">延期</button>`);
  if (acts.includes('archive')) btns.push(`<button type="button" class="mb-text-btn muted" data-follow="archive" data-id="${esc(p.id)}">归档</button>`);
  return btns.join('');
}

function mbReasonsHtml(d: DashboardData, scopeName: string): string {
  const max = Math.max(1, ...d.reasons.map((r) => r.count));
  return `<div class="mb-reasons">
    <div class="mb-reasons-title">${scopeName}延期原因</div>
    ${d.reasons.slice(0, 4).map((r) => `<div class="mb-reason"><span>${esc(r.label)}</span><span class="mb-reason-bar"><i style="width:${Math.round((r.count * 100) / max)}%"></i></span><span class="mono">${r.count}</span></div>`).join('')}
  </div>`;
}

function mbMonthCellHtml(day: DashboardDay, selected: boolean): string {
  const date = new Date(day.start);
  const info = mbCalendarInfo(day.start);
  const dots = day.items.slice(0, 3).map((item) => {
    const done = item.done;
    const drag = !done && (item.delayCount > 0 || item.overdueMs > 0);
    return `<i class="mb-mdot${done ? ' done' : drag ? ' drag' : ''}"></i>`;
  }).join('');
  return `<button type="button" class="mb-mcell${day.today ? ' today' : ''}${selected ? ' on' : ''}${!info.resolved.isWorkday ? ' off' : ''}" data-board-day="${day.start}" title="${esc(info.title)}">
    <span class="mb-mcell-head"><span class="mono">${date.getDate()}</span>${info.mark ? `<span class="mb-wcal ${info.mark === '休' ? 'off' : 'work'}">${info.mark}</span>` : ''}</span>
    ${info.resolved.label && info.resolved.source !== 'weekly' ? `<span class="mb-mlabel">${esc(info.resolved.label)}</span>` : ''}
    <span class="mb-mcell-foot">${day.items.length ? `<span class="mb-mcount">${day.items.length}</span><span class="mb-mdots">${dots}</span>` : ''}</span>
  </button>`;
}

function mbMonthGridHtml(d: DashboardData, selectedStart: number | null): string {
  const lead = (new Date(d.rangeStart).getDay() + 6) % 7;
  const cells: string[] = [];
  for (let i = lead; i >= 1; i--) cells.push(mbAdjacentCell(addLocalDays(d.rangeStart, -i)));
  for (const day of d.days) cells.push(mbMonthCellHtml(day, day.start === selectedStart));
  const trail = (7 - ((lead + d.days.length) % 7)) % 7;
  for (let i = 0; i < trail; i++) cells.push(mbAdjacentCell(addLocalDays(d.rangeEnd, i)));
  return `<div class="mb-mweekdays">${MB_WEEKDAYS.map((w) => `<span>${w.slice(1)}</span>`).join('')}</div>
    <div class="mb-mgrid">${cells.join('')}</div>`;
}

function mbAdjacentCell(ts: number): string {
  const d = new Date(ts);
  return `<span class="mb-mcell adj" aria-hidden="true"><span class="mb-mcell-head"><span class="mono">${d.getDate()}</span></span></span>`;
}

function mbSelectedDay(d: DashboardData): DashboardDay | null {
  if (!d.days.length) return null;
  return d.days.find((day) => day.start === boardSelectedDay)
    ?? d.days.find((day) => day.today)
    ?? d.days[0];
}

function mbSelectedDayHtml(day: DashboardDay): string {
  const date = new Date(day.start);
  const info = mbCalendarInfo(day.start);
  const weekday = MB_WEEKDAYS[(date.getDay() + 6) % 7];
  const status = info.resolved.isWorkday
    ? `${info.mark ? '班 · ' : ''}工作日${info.resolved.label && info.resolved.source !== 'weekly' ? ` · ${info.resolved.label}` : ''}`
    : `休息日${info.resolved.label && info.resolved.source !== 'weekly' ? ` · ${info.resolved.label}` : ''}`;
  const rows = day.items.length
    ? day.items.map((item) => {
        const canMove = !info.resolved.isWorkday && !item.done && item.pursuit.dueAt !== null;
        return `<div class="mb-sel-item">
          ${mbTaskHtml(item)}
          ${canMove ? `<button type="button" class="mb-text-btn mb-move" data-move-workday="${esc(item.pursuit.id)}">移到下一工作日</button>` : ''}
        </div>`;
      }).join('')
    : `<div class="mb-empty">${info.resolved.isWorkday ? '没有事项' : '休息日'}</div>`;
  return `<div class="mb-panel-head"><b>${date.getMonth() + 1} 月 ${date.getDate()} 日 · ${weekday}${day.today ? ' · 今天' : ''}</b><span>${esc(status)}</span></div>${rows}`;
}

function mbDeliveredPanel(d: DashboardData, scopeName: string): string {
  const s = d.summary;
  const shown = d.deliveredItems.slice(0, 5);
  const reasons = d.reasons.length ? mbReasonsHtml(d, scopeName) : '';
  return `<section class="mb-panel mb-delivered-panel">
    <div class="mb-panel-head"><b>${scopeName}已交付</b>${s.rescued > 0 ? `<span class="mb-badge">已挽回 ${s.rescued} 件</span>` : ''}</div>
    ${shown.length
      ? `<div class="mb-delivered">${shown.map((p) => `<div class="mb-delivered-row" data-review="${esc(p.id)}">
          <span class="mb-check done" aria-hidden="true">✓</span>
          <span class="mb-del-title">${esc(p.text)}</span>
          <span class="mb-del-day">${p.completedAt !== null ? esc(mbShortWhen(p.completedAt)) : ''}</span>
        </div>`).join('')}</div>
        ${d.deliveredItems.length > shown.length ? `<div class="mb-more-hint">还有 ${d.deliveredItems.length - shown.length} 件已交付</div>` : ''}`
      : '<div class="mb-empty">暂无交付</div>'}
    ${reasons}
  </section>`;
}

function mbFocusPanel(d: DashboardData): string {
  const rows = d.focusItems.length
    ? d.focusItems.map((f) => `<div class="mb-action">
        <div class="mb-action-title">
          <button type="button" class="mb-action-name" data-review="${esc(f.pursuit.id)}">${esc(f.pursuit.text)}</button>
          ${mbFocusStatus(f)}
        </div>
        <div class="mb-action-meta" title="${esc(mbFocusMeta(f))}">${esc(mbFocusMeta(f))}</div>
        <div class="mb-action-btns">${mbFocusButtons(f)}</div>
      </div>`).join('')
    : '<div class="mb-empty">暂无需要处理的事项</div>';
  return `<section class="mb-panel mb-focus-panel">
    <div class="mb-panel-head"><b>最该处理</b></div>
    ${rows}
  </section>`;
}

function mbToolbarHtml(d: DashboardData): string {
  const isMonth = boardScope === 'month';
  const period = isMonth
    ? `<button type="button" class="mb-iconbtn" data-board-month="-1" aria-label="上个月">‹</button>
       <span class="mb-period-label">${mbMonthLabel(d.rangeStart)}</span>
       <button type="button" class="mb-iconbtn" data-board-month="1" aria-label="下个月">›</button>
       ${boardMonthOffset !== 0 ? '<button type="button" class="mb-text-btn mb-today-btn" data-board-today>回本月</button>' : ''}`
    : `<span class="mb-period-label">${esc(mbWeekRange(d.rangeStart, d.rangeEnd))}</span>`;
  return `<div class="mb-toolbar">
    <div class="mb-scope-seg" role="tablist" aria-label="看板范围">
      <button type="button" class="${boardScope === 'week' ? 'on' : ''}" data-board-scope="week">本周</button>
      <button type="button" class="${boardScope === 'month' ? 'on' : ''}" data-board-scope="month">本月</button>
    </div>
    <div class="mb-period-nav">${period}</div>
  </div>`;
}

function mbHeroHtml(d: DashboardData, scopeName: string): string {
  const s = d.summary;
  const pct = s.promised ? Math.round((s.delivered * 100) / s.promised) : 0;
  const width = (n: number) => (s.promised ? `${(n * 100) / s.promised}%` : '0%');
  const chips = [`<span class="mb-chip">${scopeName}完成 ${pct}%</span>`];
  if (s.onTimeRate !== null) chips.push(`<span class="mb-chip">准时率 ${s.onTimeRate}%</span>`);
  if (s.rescued > 0) chips.push(`<span class="mb-chip ok">已挽回 ${s.rescued}</span>`);
  return `<section class="mb-hero">
    <div class="mb-hero-title"><b>${s.promised}</b> 件事 · <b class="ok">${s.delivered}</b> 件已交付</div>
    <div class="mb-hero-sub">${s.dragging > 0 ? `<span class="bad">${s.dragging} 件还在拖</span>` : '0 件在拖'} · 推后 <b>${esc(formatDuration(s.pushedMs))}</b></div>
    <div class="mb-stack" aria-hidden="true">
      <i class="ok" style="width:${width(s.delivered)}"></i>
      <i class="prog" style="width:${width(s.inProgress)}"></i>
      <i class="bad" style="width:${width(s.dragging)}"></i>
    </div>
    <div class="mb-chips">${chips.join('')}</div>
  </section>`;
}

function mobileBoardHtml(d: DashboardData): string {
  const isMonth = boardScope === 'month';
  const scopeName = isMonth ? '本月' : '本周';
  let body: string;
  if (!isMonth) {
    body = `<div class="mb-section"><b>本周卡片墙</b></div>
      <div class="mb-days">${d.days.map(mbDayHtml).join('')}${mbKeyCardHtml(d.keyItems)}</div>
      ${mbFocusPanel(d)}
      ${mbDeliveredPanel(d, scopeName)}`;
  } else {
    const calDays = d.days.map((day) => ({ day, info: mbCalendarInfo(day.start) }));
    const workdays = calDays.filter((x) => x.info.resolved.isWorkday).length;
    const restdays = calDays.length - workdays;
    const offDue = calDays
      .filter((x) => !x.info.resolved.isWorkday)
      .reduce((n, x) => n + x.day.items.filter((it) => !it.done).length, 0);
    const calMeta = `${workdays} 个工作日 · ${restdays} 个休息日${offDue > 0 ? ` · <em class="mb-warn">${offDue} 件在休息日到期</em>` : ''}`;
    const selected = mbSelectedDay(d);
    body = `<section class="mb-panel mb-cal-panel">
        <div class="mb-panel-head"><b>月历</b></div>
        ${mbMonthGridHtml(d, selected?.start ?? null)}
        <div class="mb-mmeta">${calMeta}</div>
      </section>
      ${selected ? `<div class="mb-panel mb-sel-panel">${mbSelectedDayHtml(selected)}</div>` : ''}
      ${mbFocusPanel(d)}
      ${mbDeliveredPanel(d, scopeName)}`;
  }
  return `<div class="mb-board">${mbToolbarHtml(d)}${mbHeroHtml(d, scopeName)}${body}</div>`;
}

async function moveMobilePursuitToNextWorkday(id: string) {
  const p = findPursuit(id);
  if (!p || p.dueAt === null) return;
  const target = nextWorkdayAt(p.dueAt, loadConfig().settings.calendar);
  if (target === null) return;
  try {
    const r = await api.update(id, { dueAt: target, version: versionOf(p) });
    remember(r.pursuit);
    toast(`已移到 ${dayLabel(target)} ${hhmm(target)}`);
    void refresh();
  } catch (e) {
    toast('改期失败：' + msgOf(e));
  }
}

async function renderMobileStats(snapshot?: Pursuit[]) {
  const request = ++statsRequest;
  const host = document.getElementById('v-stats')!;
  const scroll = host.firstElementChild?.scrollTop ?? 0;
  if (!snapshot) {
    host.innerHTML = '<div class="mb-board"><div class="empty">读取推进数据中…</div></div>';
    try {
      snapshot = await api.allPursuits();
    } catch (e) {
      if (request === statsRequest && view === 'stats') {
        host.innerHTML = `<div class="mb-board"><div class="empty">加载失败：${esc(msgOf(e))}</div></div>`;
      }
      return;
    }
  }
  if (request !== statsRequest || view !== 'stats') return;
  allPursuits = snapshot;
  const now = serverNow();
  const data = buildDashboard(snapshot, now, dashboardRange(boardScope, now, boardMonthOffset));
  host.innerHTML = mobileBoardHtml(data);
  host.firstElementChild!.scrollTop = scroll;
  bindFollowButtons(host);
  host.querySelectorAll<HTMLElement>('[data-review]').forEach((row) => {
    row.onclick = () => openDetail(row.dataset.review!);
  });
  const rerender = (resetScroll = false) => {
    const el = host.firstElementChild as HTMLElement | null;
    if (resetScroll && el) el.scrollTop = 0;
    void renderMobileStats(allPursuits);
  };
  host.querySelectorAll<HTMLElement>('[data-board-scope]').forEach((b) => {
    b.onclick = () => {
      const next = b.dataset.boardScope as DashboardScope;
      if (next === boardScope) return;
      boardScope = next;
      boardMonthOffset = 0;
      boardSelectedDay = null;
      rerender(true);
    };
  });
  host.querySelectorAll<HTMLElement>('[data-board-month]').forEach((b) => {
    b.onclick = () => {
      boardMonthOffset += Number(b.dataset.boardMonth);
      boardSelectedDay = null;
      rerender(true);
    };
  });
  host.querySelectorAll<HTMLElement>('[data-board-today]').forEach((b) => {
    b.onclick = () => {
      boardMonthOffset = 0;
      boardSelectedDay = null;
      rerender(true);
    };
  });
  host.querySelectorAll<HTMLElement>('[data-board-day]').forEach((b) => {
    b.onclick = () => {
      boardSelectedDay = Number(b.dataset.boardDay);
      rerender(false);
    };
  });
  host.querySelectorAll<HTMLElement>('[data-move-workday]').forEach((b) => {
    b.onclick = (ev) => {
      ev.stopPropagation();
      void moveMobilePursuitToNextWorkday(b.dataset.moveWorkday!);
    };
  });
}

/* ------------------------------------------------------------ 详情页（补齐标题/截止编辑） */

function findPursuit(id: string | null): Pursuit | undefined {
  if (!id) return undefined;
  return allPursuits.find((p) => p.id === id) ?? pursuits.find((p) => p.id === id);
}

function mbTimelineStamp(ts: number): string {
  const d = new Date(ts);
  const md = `${d.getMonth() + 1}/${d.getDate()} ${hhmm(ts)}`;
  return d.getFullYear() === new Date(serverNow()).getFullYear() ? md : `${d.getFullYear()}/${md}`;
}

function mbTimelineLabel(e: TimelineEntry): string {
  if (e.kind === 'followup') return FOLLOWUP_ACTION_LABEL[e.action!] ?? e.action!;
  if (e.from === null && e.to !== null) return '设定截止';
  if (e.from !== null && e.to === null) return '清除截止';
  if (e.from != null && e.to != null && e.to > e.from) return '改期 · 延后';
  if (e.from != null && e.to != null && e.to < e.from) return '改期 · 提前';
  return '调整截止';
}

function timelineDetailHtml(p: Pursuit): string {
  const head = `<div class="tl-head"><span>原计划截止 · ${p.originalDue == null ? '未设置' : esc(mbTimelineStamp(p.originalDue))}</span>${delayTag(p)}</div>`;
  if (followupsState === 'error') return `${head}<div class="set-val">推进历史加载失败，请检查服务端连接或版本。</div>`;
  if (followupsState !== 'ok') return `${head}<div class="set-val">读取推进记录中…</div>`;
  const entries = buildTimeline(p, followups);
  if (!entries.length) return `${head}<div class="set-val">还没有推进记录。</div>`;
  return `${head}<div class="tl-list">${entries.map((e) => {
    const change = e.kind === 'due' || e.from !== undefined || e.to !== undefined
      ? `<div class="tl-change">${e.from == null ? '未设置' : esc(mbTimelineStamp(e.from))} → ${e.to == null ? '未设置' : esc(mbTimelineStamp(e.to))}</div>`
      : '';
    return `<div class="tl-row">
      <div class="tl-row-top">
        <span class="tl-time mono">${esc(mbTimelineStamp(e.at))}</span>
        ${e.kind === 'followup' ? `<span class="mb-tag">${e.level === 4 ? '强提醒' : '弱提醒'}</span>` : ''}
        <b class="tl-action">${esc(mbTimelineLabel(e))}</b>
        ${e.note ? `<span class="tl-note">${esc(e.note)}</span>` : ''}
      </div>
      ${change}
    </div>`;
  }).join('')}</div>`;
}

function paintMobileFollowups() {
  const box = document.getElementById('d-timeline');
  if (!box) return;
  const p = findPursuit(selectedId);
  if (!p) return;
  box.innerHTML = timelineDetailHtml(p);
}

function auditMobileHtml(): string {
  if (auditState !== 'ok' || !auditLogs.length) return '';
  return `<details class="audit-box">
    <summary>审计日志 · ${auditLogs.length}</summary>
    <div class="audit-list">${auditLogs.map((a) => `<div class="audit-row">
      <span class="tl-time mono">${esc(mbTimelineStamp(a.at))}</span>
      <span class="audit-field">${esc(AUDIT_FIELD_LABEL[a.field] ?? a.field)}</span>
      <span class="audit-old">${a.fromValue == null || a.fromValue === '' ? '（空）' : esc(a.fromValue)}</span>
      <span class="audit-arrow" aria-hidden="true">→</span>
      <span class="audit-new">${a.toValue == null || a.toValue === '' ? '（空）' : esc(a.toValue)}</span>
    </div>`).join('')}</div>
  </details>`;
}

function paintMobileAudit() {
  const box = document.getElementById('d-audit');
  if (!box) return;
  const html = auditMobileHtml();
  box.innerHTML = html;
  box.hidden = !html;
}

function loadAudit(id: string, reset = false) {
  const seq = ++auditSeq;
  if (selectedId !== id) return;
  if (reset) {
    auditLogs = [];
    auditState = 'loading';
    paintMobileAudit();
  }
  void api.audit(id).then((r) => {
    if (seq !== auditSeq || selectedId !== id) return;
    auditLogs = r.logs;
    auditState = 'ok';
    paintMobileAudit();
  }).catch(() => {
    if (seq !== auditSeq || selectedId !== id) return;
    auditLogs = [];
    auditState = 'error';
    paintMobileAudit();
  });
}

function loadFollowups(id: string, reset = false) {
  loadAudit(id, reset);
  const seq = ++followupsSeq;
  if (selectedId !== id) return;
  if (reset) {
    followups = [];
    followupsState = 'loading';
    paintMobileFollowups();
  }
  void api.followups(id).then((r) => {
    if (seq !== followupsSeq || selectedId !== id) return;
    followups = r.followups;
    followupsState = 'ok';
    paintMobileFollowups();
  }).catch(() => {
    if (seq !== followupsSeq || selectedId !== id) return;
    followups = [];
    followupsState = 'error';
    paintMobileFollowups();
  });
}

function openDetail(id: string) {
  const p = findPursuit(id);
  if (!p) return;
  selectedId = id;
  followups = [];
  followupsState = 'loading';
  auditLogs = [];
  auditState = 'loading';
  setView('detail');
  loadFollowups(id, true);
}

function selectedWeekdays(raw: string): Set<number> {
  const set = new Set<number>();
  for (const part of raw.split(/[,，\s]+/)) {
    if (!part) continue;
    const n = Number(part);
    if (Number.isInteger(n) && n >= 0 && n <= 6) set.add(n);
  }
  return set;
}

function mobileRuleFieldsHtml(freq: Freq, rf: RuleFields, ro: string): string {
  const shown = fieldsFor(freq);
  if (!shown.length) return '';
  const days = selectedWeekdays(rf.byWeekday);
  return `
    ${shown.includes('interval') ? `
      <div class="set-field" style="margin-top:8px"><label>间隔（分钟）</label><input class="input" id="rule-interval-min" type="number" min="5" max="720" value="${esc(rf.intervalMin)}"${ro}></div>
      <div class="set-field"><label>每日目标</label><input class="input" id="rule-daily-goal" type="number" min="1" max="50" value="${esc(rf.dailyGoal)}" placeholder="不限"${ro}></div>
      <div class="set-field"><label>提醒时段</label>
        <input class="input mono" id="rule-windows" value="${esc(rf.windows)}" placeholder="${WORKDAY_WINDOWS_TEXT}"${ro}>
        ${ro ? '' : `<div class="rule-presets"><button type="button" class="btn sm ghost" data-m-win-preset="${WORKDAY_WINDOWS_TEXT}">工作时段</button><button type="button" class="btn sm ghost" data-m-win-preset="${ALLDAY_WINDOWS_TEXT}">全天</button></div>`}
      </div>
      <div class="set-field"><label>开始方式</label>
        <select id="rule-start-mode" class="m-select"${ro}>
          <option value="auto" ${rf.startMode === 'auto' ? 'selected' : ''}>到点自动开始</option>
          <option value="manual" ${rf.startMode === 'manual' ? 'selected' : ''}>手动签到后开始</option>
        </select>
      </div>` : ''}
    ${shown.includes('weekday') ? `
      <div class="wd-chips" id="m-wd-chips">
        ${WEEKDAYS.map((w, i) => `<button type="button" class="wd-chip${days.has(i) ? ' on' : ''}" data-wd="${i}"${ro}>周${w}</button>`).join('')}
      </div>
      <input type="hidden" id="rule-byday" value="${esc(rf.byWeekday)}">` : ''}
    ${shown.includes('month') ? `<input class="input" id="rule-bymonth" type="number" min="1" max="12" value="${esc(rf.byMonth)}" placeholder="月份 1-12" style="margin-top:8px"${ro}>` : ''}
    ${shown.includes('monthday') ? `<input class="input" id="rule-bymonthday" type="number" min="1" max="31" value="${esc(rf.byMonthday)}" placeholder="几号 (1-31)" style="margin-top:8px"${ro}>` : ''}
    ${shown.includes('dayFilter') ? `
      <div class="set-field" style="margin-top:8px">
        <div class="ck-fld-head"><label>生效日期</label><button type="button" class="link-btn" data-m-open-cal="1">设置日历</button></div>
        <select id="rule-day-filter" class="m-select"${ro}>
          ${(['all', 'workday', 'offday'] as DayFilter[]).map((df) =>
            `<option value="${df}" ${rf.dayFilter === df ? 'selected' : ''}>${DAY_FILTER_LABEL[df]}</option>`).join('')}
        </select>
      </div>` : ''}`;
}

const detailSaveStatus = new Map<string, string>();

function mobileSaveStatus(id: string, status: string) {
  detailSaveStatus.set(id, status);
  if (view !== 'detail' || selectedId !== id) return;
  const badge = document.getElementById('detail-save-status');
  if (badge) badge.textContent = status;
}

function renderDetail() {
  const host = document.getElementById('v-detail');
  const p = findPursuit(selectedId);
  if (!host) return;
  if (!p) {
    host.innerHTML = `<div class="detail-wrap">
      <div class="detail-top"><button type="button" class="btn icon-btn" id="back">${ICO.back(22)}</button><b>推进详情</b></div>
      <div class="empty">这条已经不在了。</div></div>`;
    host.querySelector('#back')!.addEventListener('click', () => setView(lastTab));
    return;
  }

  const freq = p.recurrence?.freq ?? 'none';
  const rf = ruleFields(p.recurrence);
  const pickedDays = selectedWeekdays(rf.byWeekday);
  const dueText = p.dueAt === null ? '未设截止' : `${dayLabel(p.dueAt)} ${hhmm(p.dueAt)}`;
  const rawLead = (p as { startLead?: StartLead }).startLead;
  const lead = rawLead ?? 'due';
  // 归档是终点：字段全部只读，只留克隆与永久删除
  const locked = p.status === 'archived';
  const ro = locked ? ' disabled' : '';

  host.innerHTML = `
  <div class="detail-wrap">
    <div class="detail-top">
      <button type="button" class="btn icon-btn" id="back" aria-label="返回">${ICO.back(22)}</button>
      <b>推进详情</b>
      <button type="button" class="btn sm tonal" id="clone" data-id="${esc(p.id)}">${ICO.clone(15)}克隆</button>
    </div>
    ${locked ? '' : `<div class="detail-save-status" id="detail-save-status" role="status">${detailSaveStatus.get(p.id) ?? '名称和项目离开输入框后自动保存'}</div>`}
    <div class="detail-scroll">
      ${locked ? `<div class="detail-locked">${ICO.archive(14)}<span>已归档 · 只读</span></div>` : ''}
      <div class="set-group">
        <h3>事项内容</h3>
        <textarea class="input" id="d-text" rows="2"${ro}>${esc(p.text)}</textarea>
        <div class="detail-meta">${esc(dueLabel(p))} · ${esc(staleLabel(p))}</div>
      </div>

      <div class="set-group">
        <h3>项目</h3>
        <input class="input" id="d-project" value="${esc(p.project ?? '')}" placeholder="例如：论文、装修" autocomplete="off"${ro}>
      </div>

      <div class="set-group">
        <h3>提醒类型与截止</h3>
        <div class="seg" style="margin-bottom:12px">
          <button type="button" class="${p.strength === 'weak' ? 'on' : ''}" data-strength="weak"${ro}>弱提醒</button>
          <button type="button" class="${p.strength === 'strong' ? 'on hot' : ''}" data-strength="strong"${ro}>${ICO.bolt(14)}强提醒</button>
        </div>
        <div class="due-row">
          <button type="button" class="due-btn" id="d-due"${ro}>
            <span class="mono">${esc(dueText)}</span>
            ${locked ? '' : '<span class="set-val">修改</span>'}
          </button>
          ${p.dueAt !== null && !locked ? `<button type="button" class="btn icon-btn ghost" id="d-due-clear" aria-label="清除截止">${ICO.close(16)}</button>` : ''}
        </div>
        <h3 style="margin-top:14px">提前出现在今日</h3>
        <select class="m-select" id="d-start-lead"${ro}>
          ${([['due', '只在截止当天'], ['d1', '提前 1 天'], ['d3', '提前 3 天'], ['d7', '提前 1 周'], ['now', '现在就开始']] as Array<[StartLead, string]>)
            .map(([v, label]) => `<option value="${v}" ${lead === v ? 'selected' : ''}>${label}</option>`).join('')}
        </select>
        ${rawLead === undefined ? '<div class="set-val" style="margin-top:4px">请更新服务端后再设置</div>' : ''}
      </div>

      <div class="set-group">
        <h3>步骤清单 ${p.steps.length ? `${p.steps.filter(s => s.state === "done").length}/${p.steps.length}` : ""}</h3>
        ${p.steps.length ? p.steps.map((s) => `
          <div class="step ${s.state === 'done' ? 'done' : ''}">
            <label class="step-chk-wrap"><input type="checkbox" data-step="${esc(s.id)}" ${s.state === 'done' ? 'checked' : ''}${ro}></label>
            <input class="step-text" data-step-text="${esc(s.id)}" value="${esc(s.text)}" aria-label="步骤文字"${ro}>
            ${locked ? '' : `<button type="button" class="step-del" data-step-del="${esc(s.id)}" aria-label="删除步骤">${ICO.close(16)}</button>`}
          </div>`).join('')
          : ''}
        ${locked ? '' : `<div class="add-step">
          <input class="input" id="new-step" placeholder="加一个步骤">
          <button type="button" class="btn tonal" id="add-step">添加</button>
        </div>`}
      </div>

      <div class="set-group">
        <h3>备注</h3>
        <textarea class="input" id="note" rows="3" placeholder="补充上下文或线索"${ro}>${esc(p.note ?? '')}</textarea>
        ${locked ? '' : '<button type="button" class="btn tonal block" id="save-note" style="margin-top:10px">保存备注</button>'}
      </div>

      <div class="set-group">
        <h3>重复规则</h3>
        <select id="rule-freq" class="m-select"${ro}>
          ${(Object.keys(FREQ_LABEL) as Array<keyof typeof FREQ_LABEL>).map((f) =>
            `<option value="${f}" ${freq === f ? 'selected' : ''}>${FREQ_LABEL[f]}</option>`).join('')}
        </select>
        <div id="m-rule-extra" class="${locked ? 'ed-locked-block' : ''}">
          ${mobileRuleFieldsHtml(freq, rf, ro)}
        </div>
        ${locked ? '' : '<button type="button" class="btn tonal block" id="save-rule" style="margin-top:10px">保存重复规则</button>'}
      </div>

      <div class="set-group">
        <h3>推进时间线</h3>
        <div id="d-timeline">${timelineDetailHtml(p)}</div>
      </div>
      <div class="set-group" id="d-audit"${auditMobileHtml() ? '' : ' hidden'}>${auditMobileHtml()}</div>

      <div class="set-group detail-acts">
        ${actionsFor(p.status, p.recurrence).includes('checkin')
          ? `<button type="button" class="btn solid block" data-follow="checkin" data-id="${esc(p.id)}">${ICO.check(17)}签到 · 开始下一轮</button>`
          : actionsFor(p.status, p.recurrence).includes('done')
            ? `<button type="button" class="btn solid block" data-follow="done" data-id="${esc(p.id)}">${ICO.check(17)}${completionLabel(p.recurrence, '完成事项')}</button>`
            : ''}
        <div class="detail-acts-grid">
          ${(['later', 'smaller', 'reopen', 'done', 'archive'] as FollowupAction[])
            .filter((a) => actionsFor(p.status, p.recurrence).includes(a) && !(a === 'done' && !isCheckinPursuit(p)))
            .map((a) => `<button type="button" class="btn ${a === 'archive' ? 'danger' : 'tonal'}" data-follow="${a}" data-id="${esc(p.id)}">${a === 'done' ? completionLabel(p.recurrence) : FOLLOWUP_ACTION_LABEL[a]}</button>`).join('')}
          ${p.status === 'archived' ? `<button type="button" class="btn danger" data-del="${esc(p.id)}">永久删除</button>` : ''}
        </div>
      </div>
    </div>
  </div>`;

  host.querySelector('#back')!.addEventListener('click', () => setView(lastTab));
  bindFollowButtons(host);

  const titleEl = host.querySelector<HTMLTextAreaElement>('#d-text')!;
  titleEl.addEventListener('input', () => mobileSaveStatus(p.id, titleEl.value.trim() ? '离开输入框后保存' : '事项内容不能为空'));
  titleEl.addEventListener('change', () => {
    const val = titleEl.value.trim();
    if (!val) return;
    if (val === p.text) { mobileSaveStatus(p.id, '无更改'); return; }
    void patchPursuit(p, { text: val });
  });

  const projEl = host.querySelector<HTMLInputElement>('#d-project')!;
  projEl.addEventListener('input', () => mobileSaveStatus(p.id, '离开输入框后保存'));
  projEl.addEventListener('change', () => {
    const val = projEl.value.trim() || null;
    if (val !== (p.project ?? null)) void patchPursuit(p, { project: val });
    else mobileSaveStatus(p.id, '无更改');
  });

  host.querySelector('#d-due')?.addEventListener('click', () => {
    if (locked) return;
    openDateTimePicker({
      initial: p.dueAt,
      now: serverNow(),
      modal: true,
      title: '修改截止时间',
      onPick: (at) => void patchPursuit(p, { dueAt: at }),
    });
  });
  host.querySelector('#d-due-clear')?.addEventListener('click', () => void patchPursuit(p, { dueAt: null }));
  host.querySelector<HTMLSelectElement>('#d-start-lead')?.addEventListener('change', (ev) => {
    if (locked) return;
    void patchPursuit(p, { startLead: (ev.currentTarget as HTMLSelectElement).value as StartLead });
  });

  host.querySelectorAll<HTMLInputElement>('[data-step]').forEach((box) => {
    box.onchange = () => {
      if (box.checked) { void finishStep(p.id, box.dataset.step!); return; }
      void api.updateStep(box.dataset.step!, { state: 'todo' }).then((r) => {
        remember(r.pursuit);
        renderDetail();
      }).catch((e) => toast(msgOf(e)));
    };
  });
  host.querySelectorAll<HTMLInputElement>('[data-step-text]').forEach((input) => {
    input.onchange = () => {
      const text = input.value.trim();
      if (!text) { renderDetail(); return; }
      void api.updateStep(input.dataset.stepText!, { text }).then((r) => {
        remember(r.pursuit);
        renderDetail();
      }).catch((e) => toast(msgOf(e)));
    };
    input.onkeydown = (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); } };
  });
  host.querySelectorAll<HTMLElement>('[data-step-del]').forEach((btn) => {
    btn.onclick = () => {
      void api.deleteStep(btn.dataset.stepDel!).then(async () => {
        await refresh();
        if (view === 'detail') renderDetail();
      }).catch((e) => toast(msgOf(e)));
    };
  });
  host.querySelector('#add-step')?.addEventListener('click', () => void addMobileStep(p));
  host.querySelector<HTMLInputElement>('#new-step')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') void addMobileStep(p);
  });
  host.querySelector('#note')?.addEventListener('input', () => mobileSaveStatus(p.id, '备注未保存 · 点「保存备注」'));
  const markRuleDirty = () => mobileSaveStatus(p.id, '规则未保存 · 点「保存重复规则」');
  host.querySelector('#m-rule-extra')?.addEventListener('input', markRuleDirty);
  host.querySelector('#m-rule-extra')?.addEventListener('click', (ev) => {
    if ((ev.target as HTMLElement).closest('[data-wd], [data-m-win-preset]')) markRuleDirty();
  });
  host.querySelector('#save-note')?.addEventListener('click', () => {
    const note = (host.querySelector('#note') as HTMLTextAreaElement).value;
    void patchPursuit(p, { note: note || null });
  });
  host.querySelectorAll<HTMLElement>('[data-strength]').forEach((b) => {
    b.onclick = () => void patchPursuit(p, { strength: b.dataset.strength });
  });

  const bindRuleWidgets = () => {
    host.querySelector('#m-wd-chips')?.addEventListener('click', (ev) => {
      const chip = (ev.target as HTMLElement).closest<HTMLElement>('[data-wd]');
      if (!chip) return;
      chip.classList.toggle('on');
      const days = [...host.querySelectorAll<HTMLElement>('#m-wd-chips .wd-chip.on')]
        .map((c) => c.dataset.wd!).join(',');
      const hidden = host.querySelector<HTMLInputElement>('#rule-byday');
      if (hidden) hidden.value = days;
    });
    host.querySelectorAll<HTMLElement>('[data-m-open-cal]').forEach((b) => {
      b.onclick = () => {
        openWorkCalendarDialog({ mobile: true, onSaved: () => { void refresh(); renderDetail(); } });
      };
    });
    host.querySelectorAll<HTMLElement>('[data-m-win-preset]').forEach((b) => {
      b.onclick = () => {
        const input = host.querySelector<HTMLInputElement>('#rule-windows');
        if (input) input.value = b.dataset.mWinPreset!;
      };
    });
  };
  bindRuleWidgets();

  const freqSel = host.querySelector<HTMLSelectElement>('#rule-freq')!;
  freqSel.addEventListener('change', () => {
    markRuleDirty();
    const f = freqSel.value as Freq;
    const extra = host.querySelector<HTMLElement>('#m-rule-extra')!;
    const current: RuleFields = {
      byWeekday: host.querySelector<HTMLInputElement>('#rule-byday')?.value ?? rf.byWeekday,
      byMonthday: host.querySelector<HTMLInputElement>('#rule-bymonthday')?.value ?? rf.byMonthday,
      byMonth: host.querySelector<HTMLInputElement>('#rule-bymonth')?.value ?? rf.byMonth,
      dayFilter: (host.querySelector<HTMLSelectElement>('#rule-day-filter')?.value ?? rf.dayFilter) as DayFilter,
      intervalMin: host.querySelector<HTMLInputElement>('#rule-interval-min')?.value ?? rf.intervalMin,
      windows: host.querySelector<HTMLInputElement>('#rule-windows')?.value ?? rf.windows,
      startMode: ((host.querySelector<HTMLSelectElement>('#rule-start-mode')?.value ?? rf.startMode) === 'manual' ? 'manual' : 'auto'),
      dailyGoal: host.querySelector<HTMLInputElement>('#rule-daily-goal')?.value ?? rf.dailyGoal,
    };
    extra.innerHTML = mobileRuleFieldsHtml(f, current, ro);
    bindRuleWidgets();
  });

  host.querySelector('#save-rule')?.addEventListener('click', () => {
    const val = (sel: string) => host.querySelector<HTMLInputElement | HTMLSelectElement>(sel)?.value?.trim() ?? '';
    const fields: Partial<RuleFields> = {
      byWeekday: val('#rule-byday'),
      byMonthday: val('#rule-bymonthday'),
      byMonth: val('#rule-bymonth'),
      dayFilter: (val('#rule-day-filter') || 'all') as DayFilter,
      intervalMin: val('#rule-interval-min'),
      windows: val('#rule-windows'),
      startMode: val('#rule-start-mode') === 'manual' ? 'manual' : 'auto',
      dailyGoal: val('#rule-daily-goal'),
    };
    void patchPursuit(p, { recurrence: buildRecurrence(freqSel.value as Freq, fields) });
  });
  host.querySelector('#clone')!.addEventListener('click', () => void mobileClone(p.id));
}

async function addMobileStep(p: Pursuit) {
  const input = document.getElementById('new-step') as HTMLInputElement;
  const text = input.value.trim();
  if (!text) return;
  try {
    const r = await api.addStep(p.id, { text });
    remember(r.pursuit);
    renderDetail();
  } catch (e) { toast(msgOf(e)); }
}

const detailWriteTails = new Map<string, Promise<void>>();

function patchPursuit(p: Pursuit, patch: Record<string, unknown>) {
  mobileSaveStatus(p.id, '保存中…');
  const previous = detailWriteTails.get(p.id) ?? Promise.resolve();
  const next: Promise<void> = previous.then(() => writeDetailPatch(p, patch, () => detailWriteTails.get(p.id) === next));
  detailWriteTails.set(p.id, next);
  void next.finally(() => {
    if (detailWriteTails.get(p.id) === next) detailWriteTails.delete(p.id);
  }).catch(() => {});
  return next;
}

async function writeDetailPatch(p: Pursuit, patch: Record<string, unknown>, isLatest: () => boolean) {
  const scrollTop = document.querySelector<HTMLElement>('.detail-scroll')?.scrollTop ?? 0;
  try {
    const current = findPursuit(p.id) ?? p;
    const r = await api.update(p.id, { ...patch, version: versionOf(current) });
    remember(r.pursuit);
    if (!isLatest()) return;
    mobileSaveStatus(p.id, '已保存');
    if (view === 'detail' && selectedId === p.id) loadAudit(p.id);
    if (view !== 'detail' || selectedId !== p.id) return;
    if ('text' in patch || 'project' in patch || 'note' in patch) return;
    renderDetail();
    const scroller = document.querySelector<HTMLElement>('.detail-scroll');
    if (scroller) scroller.scrollTop = scrollTop;
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      await refresh();
      mobileSaveStatus(p.id, '保存冲突 · 请核对最新内容');
      if (view === 'detail' && selectedId === p.id) renderDetail();
      toast('刚在别的设备上改过，已刷新');
    } else {
      mobileSaveStatus(p.id, '未保存');
      toast(friendlyScheduleError(e));
    }
  }
}

/* -------------------------------------------------------- 跟进动作与全屏强提醒 */

async function mobileFollowup(id: string, action: FollowupAction, extra: Record<string, unknown> = {}) {
  const p = findPursuit(id) ?? mobileTakeoverQueue.find((x) => x.id === id);
  if (!p) { toast('这条已经不在了'); return; }
  if (!actionsFor(p.status, p.recurrence).includes(action)) {
    toast('当前状态不允许这个操作');
    return;
  }
  if (action === 'smaller' && !extra.stepEdits) {
    const initial: StepEdit[] = p.steps.length
      ? p.steps.map((s) => ({ id: s.id, text: s.text }))
      : [{ text: p.text }];
    const edits = await openStepsDialog(initial);
    if (!edits) return;
    extra.stepEdits = edits;
  }
  if (action === 'later' && !extra.to) {
    askDelay(p, mobileFollowup);
    return;
  }
  try {
    localHandled.set(id, Date.now());
    const res = await api.followup(id, {
      action, version: versionOf(p),
      ...(Array.isArray(extra.steps) ? { steps: extra.steps as string[] } : {}),
      ...(Array.isArray(extra.stepEdits) ? { stepEdits: extra.stepEdits as StepEdit[] } : {}),
      ...(extra.note ? { note: String(extra.note) } : {}),
      ...(extra.to ? { to: Number(extra.to) } : {}),
    });
    if (control.current?.id === id) control.acknowledge(action);
    removeMobileTakeover(id);
    if (action === 'checkin') {
      const nextAt = res.pursuit?.dueAt;
      toast(nextAt ? `已签到 · 下次 ${dayLabel(nextAt)} ${hhmm(nextAt)}` : '已签到 · 今日已收工');
    } else {
      toast(action === 'done' ? '已完成' : action === 'archive' ? '已归档' : '已记下');
    }
    if (view === 'detail') setView(lastTab);
    void refresh();
  } catch (e) {
    toast('操作失败：' + msgOf(e));
  }
}

async function mobileClone(id: string) {
  try {
    await api.clone(id);
    toast('已克隆，步骤已重置、截止已清空');
    if (view === 'detail') setView(lastTab);
    void refresh();
  } catch (e) {
    toast('克隆失败：' + msgOf(e));
  }
}

const mobileWarnCopy = `<span>${ICO.alert(20)}</span><span>WARNING</span><i>///</i><span>强提醒到点，必须处理</span><i>///</i>`;
const MOBILE_WARN_SPEED = 120;

function fillMobileWarn() {
  const run = document.querySelector<HTMLElement>('#m-takeover .mt-warn-run');
  if (!run) return;
  const copy = run.firstElementChild as HTMLElement;
  const unit = copy.getBoundingClientRect().width;
  if (!unit) return;
  const trackW = run.parentElement!.getBoundingClientRect().width;
  const need = Math.max(2, Math.ceil(trackW / unit) + 1);
  while (run.children.length < need) run.appendChild(copy.cloneNode(true));
  while (run.children.length > need) run.lastElementChild!.remove();
  run.style.setProperty('--mt-warn-n', String(need));
  run.style.setProperty('--mt-warn-dur', `${unit / MOBILE_WARN_SPEED}s`);
}
window.addEventListener('resize', fillMobileWarn);
document.fonts?.ready.then(fillMobileWarn);

function showMobileTakeover(p: Pursuit, total: number) {
  document.getElementById('m-takeover')?.remove();
  const host = document.createElement('div');
  host.id = 'm-takeover';
  host.className = 'm-takeover';
  const next = p.steps.find((s) => s.state !== 'done');
  const at = p.dueAt ?? serverNow();
  const overdueHint = p.dueAt !== null && p.dueAt < serverNow() ? `已逾期 ${lateBy(p.dueAt)} · ` : '';
  host.innerHTML = `
    <div class="mt-warn">
      <div class="mt-warn-track"><div class="mt-warn-run"><span class="mt-warn-copy">${mobileWarnCopy}</span></div></div>
      <span class="mt-warn-count">${total > 1 ? `1 / ${total} 条，逐条处理` : '必须处理'}</span>
    </div>
    <div class="mt-body">
      <div class="mt-clock">${hhmm(at)}</div>
      <h2>${esc(p.text)}</h2>
      <div class="mt-reason">${esc(overdueHint + (p.note || '到点了，先给这件事一个明确去向'))}</div>
      ${delayTag(p)}
      ${next ? `<div class="mt-step"><small>下一步</small>${stepButton(p)}</div>` : ''}
    </div>
    <div class="mt-foot">
      ${isCheckinPursuit(p)
        ? `<button type="button" class="btn solid block" data-follow="checkin" data-id="${esc(p.id)}">${ICO.check(18)}签到 · 开始下一轮</button>
           <div class="mt-foot-row">
             <button type="button" class="btn tonal" data-follow="later" data-id="${esc(p.id)}">${ICO.clock(16)}延期</button>
             <button type="button" class="btn ghost" data-follow="done" data-id="${esc(p.id)}">结束计划</button>
           </div>`
        : `<button type="button" class="btn solid block" data-follow="done" data-id="${esc(p.id)}">${ICO.check(18)}${completionLabel(p.recurrence, '完成整项')}</button>
           <div class="mt-foot-row">
             <button type="button" class="btn tonal" data-follow="smaller" data-id="${esc(p.id)}">${ICO.split(16)}拆小</button>
             <button type="button" class="btn tonal" data-follow="later" data-id="${esc(p.id)}">${ICO.clock(16)}延期</button>
           </div>`}
      <button type="button" class="btn danger block" data-follow="archive" data-id="${esc(p.id)}">归档</button>
    </div>`;
  document.body.appendChild(host);
  fillMobileWarn();
  bindFollowButtons(host);
}

/* ------------------------------------------------------------ 设置与服务端 Sheet */

function openServerSheet() {
  const mask = document.createElement('div');
  mask.className = 'md-mask sheet-mode';
  const dlg = document.createElement('div');
  dlg.className = 'md-dialog sm';
  dlg.innerHTML = `
    <div class="md-drag-bar"></div>
    <div class="md-dialog-head">
      <h3>服务端连接</h3>
      <button type="button" class="wd-btn icon" id="srv-close">${ICO.close(18)}</button>
    </div>
    <div class="md-dialog-body">
      <div class="set-field">
        <label>服务端地址</label>
        <input class="wd-input" id="srv-url" value="${esc(loadConfig().baseUrl)}" placeholder="http://192.168.1.10:8091" autocomplete="off">
        <div class="probe" id="srv-probe">换地址会清掉当前登录会话</div>
      </div>
      <div style="margin-top:12px">${switchButton()}</div>
    </div>
    <div class="md-dialog-foot">
      <button type="button" class="wd-btn tonal" id="srv-test">测试连接</button>
      <button type="button" class="wd-btn filled" id="srv-save">切换并重登</button>
    </div>`;
  mask.appendChild(dlg);
  document.body.appendChild(mask);

  const close = () => mask.remove();
  wireMode(dlg, toast);
  const url = dlg.querySelector<HTMLInputElement>('#srv-url')!;
  const probe = dlg.querySelector<HTMLElement>('#srv-probe')!;
  dlg.querySelector('#srv-close')!.addEventListener('click', close);
  mask.addEventListener('mousedown', (ev) => { if (ev.target === mask) close(); });

  dlg.querySelector('#srv-test')!.addEventListener('click', async () => {
    const norm = normalizeBaseUrl(url.value);
    if (!norm) { probe.textContent = '地址格式不对'; probe.className = 'probe bad'; return; }
    probe.textContent = '测试中…'; probe.className = 'probe';
    const r = await probeServer(norm);
    probe.textContent = r.ok ? `已连上（时钟差 ${Math.round(r.skewMs)} ms）` : r.reason;
    probe.className = `probe ${r.ok ? 'ok' : 'bad'}`;
    if (r.ok) saveConfig({ serverSkewMs: r.skewMs });
  });
  dlg.querySelector('#srv-save')!.addEventListener('click', async () => {
    const norm = normalizeBaseUrl(url.value);
    if (!norm) { probe.textContent = '地址格式不对'; probe.className = 'probe bad'; return; }
    if (norm === loadConfig().baseUrl) { close(); return; }
    if (!await stopMobileSession()) return;
    switchServer(norm);
    location.reload();
  });
}

function openMobileTokensSheet() {
  if (isLocal()) return;
  const mask = document.createElement('div');
  mask.className = 'md-mask sheet-mode';
  const dlg = document.createElement('div');
  dlg.className = 'md-dialog sm';
  dlg.innerHTML = `
    <div class="md-drag-bar"></div>
    <div class="md-dialog-head">
      <h3>Agent 令牌</h3>
      <button type="button" class="wd-btn icon" id="mt-close" aria-label="关闭">${ICO.close(18)}</button>
    </div>
    <div class="md-dialog-body">
      <div class="set-field"><label>名称</label><input class="wd-input" id="mt-name" placeholder="如「Claude Code」" autocomplete="off"></div>
      <div class="set-field"><label>权限</label>
        <select class="m-select" id="mt-scope">
          <option value="write">读写</option>
          <option value="read">只读</option>
        </select>
      </div>
      <div class="set-field"><label>绑定 machine-id（可选）</label><input class="wd-input mono" id="mt-mid" placeholder="留空则不绑定设备" autocomplete="off"></div>
      <button type="button" class="btn tonal block" id="mt-issue">签发新令牌</button>
      <div class="probe" id="mt-msg">令牌只显示一次，复制后妥善保存</div>
      <div class="set-field" style="margin-top:10px"><input class="wd-input mono" id="mt-plain" readonly placeholder="新令牌（仅显示一次）"></div>
      <button type="button" class="btn solid block" id="mt-copy">复制新令牌</button>
      <div class="set-field" style="margin-top:16px"><label>已有令牌</label><div id="mt-list">读取中…</div></div>
    </div>
    <div class="md-dialog-foot"><button type="button" class="wd-btn" id="mt-done">关闭</button></div>`;
  mask.appendChild(dlg);
  document.body.appendChild(mask);
  const close = () => mask.remove();
  dlg.querySelector('#mt-close')!.addEventListener('click', close);
  dlg.querySelector('#mt-done')!.addEventListener('click', close);
  mask.addEventListener('mousedown', (ev) => { if (ev.target === mask) close(); });
  void getMachineId().then((id) => {
    const el = dlg.querySelector<HTMLInputElement>('#mt-mid');
    if (el && id && !el.value) el.value = id;
  });

  const list = dlg.querySelector<HTMLElement>('#mt-list')!;
  const msg = dlg.querySelector<HTMLElement>('#mt-msg')!;
  const plain = dlg.querySelector<HTMLInputElement>('#mt-plain')!;
  const loadList = async () => {
    try {
      const { tokens } = await api.agentTokens();
      list.innerHTML = tokens.length
        ? tokens.map((t) => `<div class="mb-token-row">
            <span><b>${esc(t.name)}</b><small class="mono">${esc(t.prefix)}… · ${t.scope === 'read' ? '只读' : '读写'}</small></span>
            <button type="button" class="btn sm danger" data-revoke="${esc(t.id)}">撤销</button>
          </div>`).join('')
        : '<div class="set-val">还没有 Agent 令牌</div>';
      list.querySelectorAll<HTMLButtonElement>('[data-revoke]').forEach((b) => {
        b.onclick = async () => {
          const ok = await openConfirmDialog({
            title: '撤销这个 Agent 令牌？',
            detail: '撤销后使用该令牌的 Agent 会立即失去访问权限。',
            confirmText: '撤销', danger: true,
          });
          if (!ok) return;
          try {
            await api.revokeAgentToken(b.dataset.revoke!);
            void loadList();
          } catch (e) { msg.textContent = msgOf(e); msg.className = 'probe bad'; }
        };
      });
    } catch (e) {
      list.innerHTML = `<div class="probe bad">${esc(msgOf(e))}</div>`;
    }
  };
  const copyPlain = async (text: string): Promise<boolean> => {
    try { await navigator.clipboard.writeText(text); return true; }
    catch {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.cssText = 'position:fixed;opacity:0;top:0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove();
      return ok;
    }
  };
  dlg.querySelector<HTMLButtonElement>('#mt-issue')!.onclick = async (ev) => {
    const name = dlg.querySelector<HTMLInputElement>('#mt-name')!.value.trim();
    if (!name) { msg.textContent = '先给令牌起个名字'; msg.className = 'probe bad'; return; }
    const scope = (dlg.querySelector<HTMLSelectElement>('#mt-scope')!.value === 'read' ? 'read' : 'write') as 'read' | 'write';
    const machineId = dlg.querySelector<HTMLInputElement>('#mt-mid')!.value.trim();
    const btn = ev.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    msg.textContent = '签发中…'; msg.className = 'probe';
    try {
      const r = await api.issueAgentToken({ name, scope, ...(machineId ? { machineId } : {}) });
      plain.value = r.plain;
      msg.textContent = '已签发，令牌只显示这一次'; msg.className = 'probe ok';
      dlg.querySelector<HTMLInputElement>('#mt-name')!.value = '';
      void loadList();
    } catch (e) {
      msg.textContent = msgOf(e); msg.className = 'probe bad';
    } finally {
      btn.disabled = false;
    }
  };
  dlg.querySelector<HTMLButtonElement>('#mt-copy')!.onclick = async () => {
    if (!plain.value) { msg.textContent = '还没有新令牌可复制'; msg.className = 'probe bad'; return; }
    const ok = await copyPlain(plain.value);
    msg.textContent = ok ? '已复制令牌' : '复制失败，请手动选中'; msg.className = ok ? 'probe ok' : 'probe bad';
  };
  void loadList();
}

function renderSettings() {
  const host = document.getElementById('v-settings')!;
  const u = loadConfig().user;
  const s = loadConfig().settings;
  host.innerHTML = `<div class="set-scroll">
    ${modeCard(true)}
    <div class="set-group">
      <div class="who">
        ${avatar(u?.id, u?.username ?? '?')}
        <div>
          <div style="font-size:17px;font-weight:650">${esc(u?.username ?? '未登录')}</div>
          <div class="set-val">${u?.role === 'admin' ? '管理员' : '普通用户'} · ${esc(loadConfig().deviceName)}</div>
        </div>
      </div>
    </div>
    <div class="set-group">
      <h3>连接</h3>
      <div class="set-row">
        <div><div class="lbl">服务端地址</div><div class="sub mono">${esc(loadConfig().baseUrl || '未配置')}</div></div>
        <button type="button" class="btn sm tonal" id="m-open-srv">切换</button>
      </div>
    </div>
    <div class="set-group">
      <h3>推进节奏${isLocal() ? '（仅本机）' : '（跨设备同步）'}</h3>
      <div class="set-val">点底栏加号快速记一条。点待办标题查看详情，点右侧箭头展开更多操作。</div>
      <div class="set-field"><label>逾期多少天自动归档</label><input class="input" id="pf-archive-days" type="number" min="1" value="${s.archiveAfterDays}"></div>
      <div class="set-field"><label>每日聚焦时刻</label><input class="input" id="pf-focus" type="time" value="${minText(s.focusAtMin)}"></div>
      <div class="set-field"><label>静音开始</label><input class="input" id="pf-quiet-start" type="time" value="${minText(s.quietStartMin)}"></div>
      <div class="set-field"><label>静音结束</label><input class="input" id="pf-quiet-end" type="time" value="${minText(s.quietEndMin)}"></div>
      <div class="set-field"><label>提示音</label>
        <select id="pf-sound" class="m-select">
          ${(['system', 'custom', 'none'] as const).map((v) =>
            `<option value="${v}" ${s.sound === v ? 'selected' : ''}>${v === 'none' ? '静音' : v === 'custom' ? '自定义' : '系统提示音'}</option>`).join('')}
        </select></div>
      <div class="probe" id="pf-msg"></div>
      <button type="button" class="btn solid block" id="pf-save">保存偏好</button>
    </div>
    <div class="set-group">
      <h3>工作日历</h3>
      <div id="m-calendar-host"></div>
    </div>
    ${isLocal() ? '' : `<div class="set-group">
      <h3>自动化</h3>
      <button type="button" class="btn tonal block" id="m-agent-tokens">Agent 令牌</button>
    </div>`}
    <div class="set-group">
      <h3>外观主题</h3>
      <div class="set-val">头像颜色跟随账号，切换主题时调整明暗。</div>
      <div class="seg" id="m-theme-seg">
        ${THEMES.map((t) => `<button type="button" class="${loadTheme() === t.id ? 'on' : ''}" data-theme-id="${t.id}">${esc(t.label)}</button>`).join('')}
      </div>
    </div>
    <div class="set-group">
      <h3>关于与自检</h3>
      <button type="button" class="btn tonal block" id="open-about">关于 / 检查更新</button>
      <button type="button" class="btn ghost block" id="ping" style="margin-top:10px">发送测试通知</button>
      <button type="button" class="btn danger block" id="logout" style="margin-top:10px">退出登录</button>
    </div>
  </div>`;

  wireMode(host, toast);
  if (isLocal()) {
    host.querySelector('.who')?.closest('.set-group')?.remove();
    host.querySelector('#m-open-srv')?.closest('.set-group')?.remove();
  } else document.getElementById('m-open-srv')!.onclick = () => openServerSheet();
  const tf = (id: string) => document.getElementById(id) as HTMLInputElement;
  const pfMsg = document.getElementById('pf-msg')!;
  document.getElementById('pf-save')!.onclick = async () => {
    pfMsg.className = 'probe'; pfMsg.textContent = '';
    const patch: Partial<Settings> = {
      archiveAfterDays: Math.max(1, Number(tf('pf-archive-days').value)),
      quietStartMin: toMin(tf('pf-quiet-start').value),
      quietEndMin: toMin(tf('pf-quiet-end').value),
      focusAtMin: toMin(tf('pf-focus').value),
      sound: (document.getElementById('pf-sound') as HTMLSelectElement).value as Settings['sound'],
    };
    if (Object.values(patch).some((v) => typeof v === 'number' && (!Number.isFinite(v) || v < 0))) {
      pfMsg.textContent = '请填写有效的数字'; pfMsg.className = 'probe bad'; return;
    }
    pfMsg.textContent = '保存中…';
    try {
      const r = await api.patchSettings(patch);
      saveConfig({ settings: r.settings });
      pfMsg.textContent = isLocal() ? '已保存到本机' : '已保存，所有设备同步生效'; pfMsg.className = 'probe ok';
    } catch {
      pfMsg.textContent = isLocal() ? '保存失败，请检查输入或本机存储' : '保存失败，请检查服务端连接'; pfMsg.className = 'probe bad';
    }
  };
  const mCalHost = host.querySelector<HTMLElement>('#m-calendar-host');
  if (mCalHost) mountWorkCalendar(mCalHost, s.calendar, { compact: true, onSaved: () => void refresh() });
  const tokensBtn = document.getElementById('m-agent-tokens') as HTMLButtonElement | null;
  if (tokensBtn) tokensBtn.onclick = () => openMobileTokensSheet();
  document.getElementById('m-theme-seg')!.addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-theme-id]');
    if (!b) return;
    const t = b.dataset.themeId as 'dark' | 'morandi';
    saveTheme(t);
    syncTopThemeBtn();
    renderSettings();
  });
  document.getElementById('open-about')!.onclick = () => openAbout();
  document.getElementById('ping')!.onclick = async () => {
    const requested = await notify('测试通知', '仅测试普通通知，不验证锁屏提醒。');
    toast(requested ? '已请求发送普通通知，不代表锁屏提醒可用' : '未能请求发送通知，请检查通知权限');
  };
  if (isLocal()) document.getElementById('logout')!.remove();
  else document.getElementById('logout')!.onclick = async () => {
    const ok = await openConfirmDialog({
      title: '退出当前账号？',
      detail: '退出后将停止本机提醒，需重新登录。',
      confirmText: '退出登录',
      danger: true,
    });
    if (!ok) return;
    if (!await stopMobileSession()) return;
    clearToken();
    location.reload();
  };
}

function syncTopThemeBtn() {
  const b = document.getElementById('m-theme');
  if (b) b.innerHTML = loadTheme() === 'dark' ? ICO.sun(20) : ICO.moon(20);
}

function minText(m: number): string {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
function toMin(v: string): number {
  const [h, m] = v.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}
function msgOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/* ------------------------------------------------------------ 实时同步 */

function onRealtime(msg: ServerMessage) {
  switch (msg.t) {
    case 'welcome': {
      const overdue = msg.overdue ?? [];
      const strongOver = overdue.filter((p) => p.strength === 'strong');
      const weakOver = overdue.filter((p) => p.strength === 'weak');
      for (const p of strongOver) {
        const idx = mobileTakeoverQueue.findIndex((x) => x.id === p.id);
        if (idx >= 0) mobileTakeoverQueue[idx] = p;
        else mobileTakeoverQueue.push(p);
      }
      if (strongOver.length > 0) showNextMobileTakeover();
      if (weakOver.length > 0) toast(`有 ${weakOver.length} 条提醒已逾期未处理`);
      else if (msg.missed.length && strongOver.length === 0) toast(`上线补发 ${msg.missed.length} 条跟进`);
      if (view === 'detail' && selectedId) loadFollowups(selectedId);
      void refresh();
      break;
    }
    case 'pursuit.overdue_digest':
      if (isLocal()) notify(`有 ${msg.count} 条提醒已逾期未处理`, msg.sample);
      toast(`有 ${msg.count} 条提醒已逾期未处理 · ${msg.sample.slice(0, 20)}`);
      void refresh();
      break;
    case 'pursuit.weekly_plan': {
      const body = `未来 7 天 ${msg.next7d} 件${msg.undated ? ` · ${msg.undated} 条没定时间` : ''}`;
      toast(body);
      notify('本周计划', body);
      void refresh();
      break;
    }
    case 'pursuit.stepped': {
      const p = msg.pursuit;
      const previous = findPursuit(p.id);
      if (p.progressedAt && p.progressedAt > (previous?.progressedAt ?? 0)) {
        control.dismissedElsewhere(p.id);
        removeMobileTakeover(p.id);
      }
      void refresh();
      break;
    }
    case 'pursuit.created':
    case 'pursuit.updated':
      if (!canTakeOver(msg.pursuit, serverNow())) removeMobileTakeover(msg.pursuit.id);
      if (view === 'detail' && selectedId === msg.pursuit.id) loadAudit(msg.pursuit.id);
      void refresh();
      break;
    case 'pursuit.deleted':
      removeMobileTakeover(msg.pursuitId);
      void refresh();
      break;
    case 'pursuit.followed':
      control.dismissedElsewhere(msg.pursuit.id);
      removeMobileTakeover(msg.pursuit.id);
      if (view === 'detail' && selectedId === msg.pursuit.id) loadFollowups(msg.pursuit.id);
      void refresh();
      break;
    case 'pursuit.nudge':
      control.fire(msg.pursuit, msg.level, msg.reason, msg.channel);
      void refresh();
      break;
    case 'settings.changed':
      saveConfig({ settings: msg.settings });
      if (view === 'settings') renderSettings();
      toast('推进偏好已在别的设备更新');
      break;
    default:
      break;
  }
}

async function refresh() {
  try {
    allPursuits = await api.allPursuits();
    const c = countsOf(allPursuits);
    todayCount = c.today;
    const b = document.getElementById('b-today');
    if (b) {
      b.hidden = todayCount <= 0;
      b.textContent = todayCount > 99 ? '99+' : String(todayCount);
    }
    const bp = document.getElementById('b-plan');
    if (bp) {
      bp.hidden = c.todo <= 0;
      bp.textContent = c.todo > 99 ? '99+' : String(c.todo);
    }
    if (view === 'today' || view === 'plan') {
      const kind = view === 'today' ? 'today' : planFilter;
      pursuits = [...filterForView(allPursuits, kind)].sort((a, b) =>
        (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || a.importanceSort - b.importanceSort);
      renderEntries(kind);
    } else if (view === 'stats') await renderMobileStats(allPursuits);
  } catch { /* 静默 */ }
}

let startingPush: Promise<boolean> | undefined;

async function stopMobileSession(): Promise<boolean> {
  // 等正在启动的插件落盘，避免退出后旧凭据又被写回。
  if (hasTauri() && !isLocal()) {
    await startingPush;
    try { await invoke('plugin:push|stop'); }
    catch {
      toast('旧账号的提醒未能停止，请重试');
      return false;
    }
  }
  nativePush = false;
  rt?.close();
  rt = null;
  return true;
}

async function startNativePush(): Promise<boolean> {
  if (!hasTauri()) return false;
  const cfg = loadConfig();
  if (!cfg.baseUrl || !cfg.token) return false;
  try {
    await invoke('plugin:push|start', { baseUrl: cfg.baseUrl, token: cfg.token });
    return true;
  } catch {
    return false;
  }
}

function connect() {
  rt?.close();
  rt = new Realtime(onRealtime, setConn);
  rt.connect();
}

/* ------------------------------------------------------------ 登录 / 初始化 */

function renderAuth(needed: boolean, verifySetup = false) {
  const host = document.getElementById('app')!;
  const cfg = loadConfig();
  host.innerHTML = `
  <div class="auth">
    <div class="auth-card">
      <div class="mark"><i></i></div>
      <h1>${needed ? '初始化管理员' : 'DeskAlarm'}</h1>
      <div class="fld"><label>服务端地址</label>
        <input class="input" id="base" value="${esc(cfg.baseUrl || 'http://192.168.1.10:8091')}" autocomplete="off" spellcheck="false">
        <div class="probe" id="probe"></div></div>
      <button type="button" class="btn tonal block" id="test-conn" style="margin-bottom:16px">测试连接</button>
      <div class="fld"><label>用户名</label><input class="input" id="user" autocomplete="username"></div>
      <div class="fld"><label>密码</label><input class="input" id="pass" type="password" autocomplete="${needed ? 'new-password' : 'current-password'}"></div>
      ${needed ? '<div class="fld"><label>确认密码</label><input class="input" id="confirm" type="password" autocomplete="new-password"></div>' : ''}
      <div class="fld"><label>这台设备叫什么</label><input class="input" id="dev" value="${esc(cfg.deviceName || '我的手机')}" autocomplete="off"></div>
      <div class="err" id="err"></div>
      <button type="button" class="btn solid block" id="go">${needed ? '创建管理员' : '登录'}</button>
      ${needed ? '<div class="foot">服务端已有管理员？<a id="to-login">去登录</a></div>' : ''}
      ${switchButton()}
      <button type="button" class="btn ghost block" id="about-link" style="margin-top:12px">关于 / 检查更新</button>
    </div>
  </div>`;

  wireMode(host, toast, true);
  const err = document.getElementById('err')!;
  const base = document.getElementById('base') as HTMLInputElement;
  const probeEl = document.getElementById('probe')!;
  document.getElementById('to-login')?.addEventListener('click', () => renderAuth(false));
  document.getElementById('about-link')!.onclick = () => openAbout();

  const testConn = async () => {
    const norm = normalizeBaseUrl(base.value);
    if (!norm) { probeEl.textContent = '地址格式不对，需要 http:// 或 https:// 开头'; probeEl.className = 'probe bad'; return false; }
    probeEl.textContent = '测试中…'; probeEl.className = 'probe';
    const r = await probeServer(norm);
    probeEl.textContent = r.ok ? `已连上（时钟差 ${Math.round(r.skewMs)} ms）` : r.reason;
    probeEl.className = 'probe ' + (r.ok ? 'ok' : 'bad');
    if (r.ok && norm === loadConfig().baseUrl) {
      saveConfig({ serverSkewMs: r.skewMs });
      try {
        const status = await api.setupStatus();
        if (status.needed !== needed) renderAuth(status.needed);
      } catch {
        probeEl.textContent = '无法读取服务端初始化状态，请稍后重试';
        probeEl.className = 'probe bad';
      }
    }
    return r.ok;
  };
  document.getElementById('test-conn')!.onclick = () => { void testConn(); };

  document.getElementById('go')!.onclick = async () => {
    err.textContent = '';
    const norm = normalizeBaseUrl(base.value);
    if (!norm) { err.textContent = '地址格式不对，需要 http:// 或 https:// 开头'; return; }
    const username = (document.getElementById('user') as HTMLInputElement).value.trim();
    const password = (document.getElementById('pass') as HTMLInputElement).value;
    const deviceName = (document.getElementById('dev') as HTMLInputElement).value.trim() || '我的手机';
    if (!username) { err.textContent = '请填用户名'; return; }
    if (password.length < 8) { err.textContent = '密码至少 8 位'; return; }
    probeEl.textContent = '连接中…'; probeEl.className = 'probe';
    const pr = await probeServer(norm);
    probeEl.textContent = pr.ok ? '已连上' : pr.reason;
    probeEl.className = 'probe ' + (pr.ok ? 'ok' : 'bad');
    if (!pr.ok) return;
    if (loadConfig().baseUrl !== norm) {
      if (!await stopMobileSession()) return;
      switchServer(norm);
    }
    saveConfig({ deviceName, serverSkewMs: pr.skewMs });
    try {
      if (verifySetup || cfg.baseUrl !== norm) {
        const status = await api.setupStatus();
        if (status.needed !== needed) { renderAuth(status.needed); return; }
      }
      if (needed) {
        const confirm = (document.getElementById('confirm') as HTMLInputElement).value;
        if (confirm !== password) { err.textContent = '两次密码不一致'; return; }
        const machineId = await getMachineId();
        const r = await api.setup({ username, password, confirmPassword: confirm, machineId });
        saveConfig({ token: r.token, user: r.user, device: r.device });
      } else {
        const r = await api.login(username, password, deviceName, platform === 'android' ? 'android' : 'web');
        saveConfig({ token: r.token, user: r.user, device: r.device });
      }
      boot();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'ALREADY_SETUP') { renderAuth(false); return; }
      err.textContent = '登录失败：' + msgOf(e);
    }
  };
}

/* ------------------------------------------------------------ 启动 */

function boot() {
  app.innerHTML = shell();
  applyTheme(loadTheme());
  document.querySelectorAll<HTMLElement>('#m-nav [data-tab]').forEach((b) => {
    b.onclick = () => setView(b.dataset.tab as Tab);
  });
  document.getElementById('m-fab')!.onclick = () => openCaptureSheet();
  if (isLocal()) {
    document.getElementById('conn')!.textContent = '本地使用';
    document.getElementById('conn')!.setAttribute('aria-label', '本地设置');
  }
  document.getElementById('conn')!.onclick = () => isLocal() ? setView('settings') : openServerSheet();
  document.getElementById('m-theme')!.onclick = () => {
    saveTheme(loadTheme() === 'dark' ? 'morandi' : 'dark');
    syncTopThemeBtn();
    if (view === 'settings') renderSettings();
  };

  setView('today');
  if (isLocal()) {
    startLocal(onRealtime, (failed) => {
      const conn = document.getElementById('conn')!;
      conn.textContent = failed ? '提醒待重试' : '本地使用';
      conn.setAttribute('aria-label', failed ? '系统闹钟设置失败，等待重试。打开本地设置' : '本地设置');
    });
  } else {
    connect();
    startingPush = startNativePush();
    void startingPush.then((ok) => { nativePush = ok; });
  }
  void refresh();
  void consumeNativeTakeover();

  // 后台交给原生常驻服务，前台连接在页面隐藏时让出；没有原生服务时保持连接
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (nativePush) { rt?.close(); rt = null; }
    } else {
      if (!isLocal() && !rt) connect();
      void refresh();
      if (proximityTimer === null) tick();
      void consumeNativeTakeover();
    }
  });
  window.addEventListener('focus', consumeNativeTakeover);
  window.addEventListener('native-takeover', consumeNativeTakeover);

  // 只有一小时内到点的条目需要 20 秒重绘，其余降到 60 秒；页面隐藏时整条计时链停掉
  const tick = () => {
    if (document.hidden) { proximityTimer = null; return; }
    const now = serverNow();
    const near = pursuits.some((p) =>
      p.dueAt !== null && p.dueAt > now && p.dueAt - now <= 60 * 60_000);
    proximityTimer = window.setTimeout(() => {
      if (document.hidden) { proximityTimer = null; return; }
      if (view === 'today') renderEntries('today');
      else if (view === 'plan') renderEntries(planFilter);
      tick();
    }, near ? 20_000 : 60_000);
  };
  tick();
}

onUnauthorized(async () => {
  rt?.close();
  await stopMobileSession();
  location.reload();
});

document.addEventListener('click', (ev) => {
  const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-go]');
  if (el) setView(el.dataset.go as Tab);
});

(async () => {
  applyTheme(loadTheme());
  platform = await getPlatform();
  if (!await prepareMode(app, true, toast)) return;
  initUpdater(platform, toast);
  if (isLocal()) { boot(); return; }
  const cfg = loadConfig();
  if (!cfg.token) {
    if (!cfg.baseUrl) { renderAuth(false, true); return; }
    try {
      const s = await api.setupStatus();
      renderAuth(s.needed);
    } catch {
      renderAuth(false, true);
      document.getElementById('err')!.textContent = '无法读取服务端状态，请检查地址后重新测试连接';
    }
    return;
  }
  boot();
})();
