import {
  ApiError, api, checkinCountToday, dayLabel, DAY_FILTER_LABEL, DEFAULT_INTERVAL_MIN,
  DEFAULT_INTERVAL_WINDOWS, hhmm, isCheckinPursuit, loadConfig, saveConfig, serverNow,
  type CreatePursuitRequest, type DayFilter, type Pursuit, type ReminderStrength,
  type Settings, type WorkCalendarConfig,
} from '../api';
import {
  coveredHolidayYears, dayKeyOf, formatOverrideText,
  normalizeWorkCalendar, parseOverrideText, resolveCalendarDay,
} from '../../../shared/calendar';
import { syncRemoteHolidays } from '../../../shared/holiday-sync';
import { ICO } from '../icons';
import { isLocal } from '../local/runtime';
import { openDropdown } from '../widgets';
import {
  ALLDAY_WINDOWS_TEXT, WORKDAY_WINDOWS_TEXT, buildRecurrence, parseTimeWindows,
} from './recurrence-form';

const WEEKDAY_CHIPS: ReadonlyArray<[number, string]> = [
  [1, '一'], [2, '二'], [3, '三'], [4, '四'], [5, '五'], [6, '六'], [0, '日'],
];
const DAY_FILTER_ITEMS = (['workday', 'all', 'offday'] as DayFilter[]).map((v) => ({
  value: v, label: DAY_FILTER_LABEL[v],
}));
const START_MODE_ITEMS = [
  { value: 'auto', label: '到点自动开始' },
  { value: 'manual', label: '手动签到后开始' },
];

function esc(s: string): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
  ));
}

export function defaultCheckinTemplate(): CreatePursuitRequest {
  return {
    text: '喝水提醒',
    strength: 'weak',
    recurrence: {
      freq: 'interval',
      intervalMin: DEFAULT_INTERVAL_MIN,
      windows: [...DEFAULT_INTERVAL_WINDOWS],
      startMode: 'auto',
      dayFilter: 'workday',
      dailyGoal: 8,
    },
  };
}

export function checkinSummary(p: Pursuit, now = serverNow()): {
  count: number;
  goal: number | null;
  progressText: string;
  nextText: string;
  dueNow: boolean;
  waitingManual: boolean;
  goalReached: boolean;
  btnLabel: string;
} {
  const count = checkinCountToday(p, now);
  const goal = p.recurrence?.dailyGoal ?? null;
  const goalReached = goal !== null && count >= goal;
  const waitingManual = p.recurrence?.startMode === 'manual' && p.dueAt === null && !goalReached;
  const dueNow = p.dueAt !== null && p.dueAt <= now;
  const progressText = goal ? `今日 ${count}/${goal}` : `今日 ${count} 次`;
  let nextText: string;
  if (goalReached) nextText = '今日已达标';
  else if (waitingManual) nextText = '待开工签到';
  else if (dueNow) nextText = '已到点，待签到';
  else if (p.dueAt !== null) nextText = `下次 ${dayLabel(p.dueAt)} ${hhmm(p.dueAt)}`;
  else nextText = '未排期';
  const btnLabel = waitingManual ? '开工签到' : '签到';
  return { count, goal, progressText, nextText, dueNow, waitingManual, goalReached, btnLabel };
}

export function isCheckinCard(p: Pursuit): boolean {
  return isCheckinPursuit(p);
}

export function friendlyScheduleError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof ApiError && (err.status === 404 || (err.status === 400 && /recurrence|action/i.test(msg)))) {
    return '服务端需升级后才支持此功能（也可先切换本地使用）';
  }
  return msg;
}

export function openWorkCalendarDialog(opts?: {
  mobile?: boolean;
  onSaved?: (settings: Settings) => void;
}): void {
  const mask = document.createElement('div');
  mask.className = `md-mask${opts?.mobile ? ' sheet-mode' : ''}`;
  const dlg = document.createElement('div');
  dlg.className = 'md-dialog lg';
  dlg.innerHTML = `
    ${opts?.mobile ? '<div class="md-drag-bar"></div>' : ''}
    <div class="md-dialog-head">
      <h3>工作日历</h3>
      <button type="button" class="wd-btn icon" id="cal-dlg-close" aria-label="关闭">${ICO.close(16)}</button>
    </div>
    <div class="md-dialog-body"><div id="cal-dlg-host"></div></div>`;
  mask.appendChild(dlg);
  document.body.appendChild(mask);

  const close = () => mask.remove();
  dlg.querySelector('#cal-dlg-close')?.addEventListener('click', close);
  mask.addEventListener('mousedown', (ev) => { if (ev.target === mask) close(); });
  mountWorkCalendar(dlg.querySelector<HTMLElement>('#cal-dlg-host')!, loadConfig().settings.calendar, {
    compact: opts?.mobile,
    wide: !opts?.mobile,
    onSaved: (settings) => opts?.onSaved?.(settings),
  });
}

export function openCreateCheckinDialog(opts?: {
  mobile?: boolean;
  onCreated?: (pursuit: Pursuit) => void;
  onCalendarSaved?: (settings: Settings) => void;
}): void {
  const mask = document.createElement('div');
  mask.className = `md-mask${opts?.mobile ? ' sheet-mode' : ''}`;
  const dlg = document.createElement('div');
  dlg.className = 'md-dialog sm';
  dlg.innerHTML = `
    ${opts?.mobile ? '<div class="md-drag-bar"></div>' : ''}
    <div class="md-dialog-head">
      <h3>新建日常打卡</h3>
      <button type="button" class="wd-btn icon" id="ck-close" aria-label="关闭">${ICO.close(16)}</button>
    </div>
    <div class="md-dialog-body">
      <div class="ck-form">
        <label class="ck-fld"><span>名称</span><input class="wd-input" id="ck-text" value="喝水提醒" placeholder="喝水提醒"></label>
        <div class="ck-grid">
          <label class="ck-fld"><span>间隔（分钟）</span><input class="wd-input" id="ck-min" type="number" min="5" max="720" value="${DEFAULT_INTERVAL_MIN}"></label>
          <label class="ck-fld"><span>每日目标</span><input class="wd-input" id="ck-goal" type="number" min="1" max="50" value="8" placeholder="不限"></label>
        </div>
        <label class="ck-fld"><span>提醒时段</span>
          <input class="wd-input mono" id="ck-wins" value="${WORKDAY_WINDOWS_TEXT}" placeholder="${WORKDAY_WINDOWS_TEXT}">
          <div class="rule-presets">
            <button type="button" class="btn sm ghost" data-ck-win="${WORKDAY_WINDOWS_TEXT}">工作时段</button>
            <button type="button" class="btn sm ghost" data-ck-win="${ALLDAY_WINDOWS_TEXT}">全天</button>
          </div>
        </label>
        <div class="ck-grid">
          <div class="ck-fld">
            <div class="ck-fld-head"><span>生效日期</span><button type="button" class="link-btn" id="ck-open-cal">设置日历</button></div>
            <button type="button" class="wd-input wd-trigger" id="ck-df" data-v="workday">
              <span class="trigger-label">${DAY_FILTER_LABEL.workday}</span>
              <span class="trigger-arrow">${ICO.chevronDown(15)}</span>
            </button>
          </div>
          <div class="ck-fld">
            <span>开始方式</span>
            <button type="button" class="wd-input wd-trigger" id="ck-mode" data-v="auto">
              <span class="trigger-label">到点自动开始</span>
              <span class="trigger-arrow">${ICO.chevronDown(15)}</span>
            </button>
          </div>
        </div>
        <div class="ck-fld"><span>提醒方式</span>
          <div class="seg" id="ck-str">
            <button type="button" data-str="weak" class="on">弱提醒</button>
            <button type="button" data-str="strong">强提醒</button>
          </div>
        </div>
        <div class="probe" id="ck-err"></div>
      </div>
    </div>
    <div class="md-dialog-foot">
      <button type="button" class="wd-btn tonal" id="ck-cancel">取消</button>
      <button type="button" class="wd-btn filled" id="ck-submit">创建</button>
    </div>`;
  mask.appendChild(dlg);
  document.body.appendChild(mask);

  let strength: ReminderStrength = 'weak';
  let dayFilter: DayFilter = 'workday';
  let startMode: 'auto' | 'manual' = 'auto';
  const close = () => mask.remove();
  dlg.querySelector('#ck-close')?.addEventListener('click', close);
  dlg.querySelector('#ck-cancel')?.addEventListener('click', close);
  mask.addEventListener('mousedown', (ev) => { if (ev.target === mask) close(); });

  dlg.querySelectorAll<HTMLElement>('[data-ck-win]').forEach((b) => {
    b.onclick = () => { dlg.querySelector<HTMLInputElement>('#ck-wins')!.value = b.dataset.ckWin!; };
  });
  const dfBtn = dlg.querySelector<HTMLButtonElement>('#ck-df')!;
  dfBtn.onclick = () => {
    openDropdown(dfBtn, DAY_FILTER_ITEMS, dayFilter, (v) => {
      dayFilter = v as DayFilter;
      dfBtn.dataset.v = v;
      dfBtn.querySelector<HTMLElement>('.trigger-label')!.textContent = DAY_FILTER_LABEL[dayFilter];
    });
  };
  const modeBtn = dlg.querySelector<HTMLButtonElement>('#ck-mode')!;
  modeBtn.onclick = () => {
    openDropdown(modeBtn, START_MODE_ITEMS, startMode, (v) => {
      startMode = v === 'manual' ? 'manual' : 'auto';
      modeBtn.dataset.v = startMode;
      modeBtn.querySelector<HTMLElement>('.trigger-label')!.textContent =
        START_MODE_ITEMS.find((i) => i.value === startMode)!.label;
    });
  };
  dlg.querySelector('#ck-open-cal')?.addEventListener('click', () => {
    openWorkCalendarDialog({
      mobile: opts?.mobile,
      onSaved: (settings) => opts?.onCalendarSaved?.(settings),
    });
  });
  dlg.querySelector('#ck-str')?.addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-str]');
    if (!b) return;
    strength = b.dataset.str === 'strong' ? 'strong' : 'weak';
    dlg.querySelectorAll<HTMLElement>('#ck-str [data-str]').forEach((x) => x.classList.toggle('on', x === b));
  });

  const submitBtn = dlg.querySelector<HTMLButtonElement>('#ck-submit')!;
  const errEl = dlg.querySelector<HTMLElement>('#ck-err')!;
  submitBtn.onclick = async () => {
    const text = dlg.querySelector<HTMLInputElement>('#ck-text')!.value.trim();
    const minStr = dlg.querySelector<HTMLInputElement>('#ck-min')!.value.trim();
    const goalStr = dlg.querySelector<HTMLInputElement>('#ck-goal')!.value.trim();
    const winsStr = dlg.querySelector<HTMLInputElement>('#ck-wins')!.value.trim();
    if (!text) { errEl.textContent = '请填写名称'; errEl.className = 'probe bad'; return; }
    if (!parseTimeWindows(winsStr)) {
      errEl.textContent = '时段格式不正确，例如 09:00-12:00, 13:30-18:00';
      errEl.className = 'probe bad';
      return;
    }
    const rule = buildRecurrence('interval', {
      intervalMin: minStr, dailyGoal: goalStr, windows: winsStr, dayFilter, startMode,
    });
    submitBtn.disabled = true;
    errEl.textContent = '创建中…';
    errEl.className = 'probe';
    try {
      const { pursuit } = await api.create({ text, strength, recurrence: rule });
      close();
      opts?.onCreated?.(pursuit);
    } catch (e) {
      errEl.textContent = friendlyScheduleError(e);
      errEl.className = 'probe bad';
      submitBtn.disabled = false;
    }
  };
}

function upcomingSaturday(nowMs: number, weeksAhead = 0): string {
  const d = new Date(nowMs);
  const delta = (6 - d.getDay() + 7) % 7;
  d.setDate(d.getDate() + delta + weeksAhead * 7);
  return dayKeyOf(d.getTime());
}

export function mountWorkCalendar(
  host: HTMLElement,
  initial?: WorkCalendarConfig | null,
  opts?: { compact?: boolean; wide?: boolean; onSaved?: (settings: Settings) => void },
): void {
  let draft = normalizeWorkCalendar(initial ?? loadConfig().settings.calendar);
  const nowDate = new Date(serverNow());
  let viewYear = nowDate.getFullYear();
  let viewMonth = nowDate.getMonth();
  let statusText = '';
  let statusKind: '' | 'ok' | 'bad' = '';
  let textErrors = '';
  let syncing = false;
  let saving = false;
  let advOpen = false;

  const paint = () => {
    const years = coveredHolidayYears(draft);
    const yearsText = years.length ? `已含 ${years.join('、')} 年` : '未开启';
    const altEnabled = Boolean(draft.alternateWeek?.enabled);
    const thisSat = upcomingSaturday(serverNow(), 0);
    const nextSat = upcomingSaturday(serverNow(), 1);
    const altAnchor = draft.alternateWeek?.anchorWorkSaturday ?? thisSat;
    const isThisSatWork = altEnabled && resolveCalendarDay(thisSat, { ...draft, overrides: {}, useHolidays: false }).isWorkday;

    const first = new Date(viewYear, viewMonth, 1);
    const startOffset = (first.getDay() + 6) % 7;
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const todayKey = dayKeyOf(serverNow());
    const cells: string[] = [];
    for (let i = 0; i < startOffset; i++) cells.push('<div class="cal-cell blank"></div>');
    for (let day = 1; day <= daysInMonth; day++) {
      const key = `${viewYear}-${String(viewMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const info = resolveCalendarDay(key, draft);
      const cls = [
        'cal-cell',
        info.isWorkday ? 'work' : 'off',
        info.source === 'override' ? 'ov' : info.source === 'holiday' ? 'hol' : '',
        key === todayKey ? 'today' : '',
      ].filter(Boolean).join(' ');
      const shortTag = info.source === 'override'
        ? (info.isWorkday ? '自班' : '自休')
        : info.source === 'holiday'
          ? (info.isWorkday ? '补班' : (info.label?.slice(0, 2) || '休'))
          : info.source === 'alternate'
            ? (info.isWorkday ? '大周' : '休')
            : (info.isWorkday ? '班' : '休');
      const title = `${key} · ${info.isWorkday ? '工作日' : '休息日'}${info.label ? `（${info.label}）` : ''}`;
      cells.push(`<button type="button" class="${cls}" data-cal-day="${key}" title="${esc(title)}">
        <span class="cal-num">${day}</span><span class="cal-tag">${esc(shortTag)}</span>
      </button>`);
    }

    const overrideEntries = Object.entries(draft.overrides).sort(([a], [b]) => a.localeCompare(b));

    const monthBlock = `
      <div class="cal-month">
        <div class="cal-m-head">
          <button type="button" class="btn sm ghost" id="cal-prev">上月</button>
          <b class="mono">${viewYear} 年 ${String(viewMonth + 1).padStart(2, '0')} 月</b>
          <div class="cal-m-nav">
            <button type="button" class="btn sm ghost" id="cal-today">本月</button>
            <button type="button" class="btn sm ghost" id="cal-next">下月</button>
          </div>
        </div>
        <div class="cal-grid-head">${WEEKDAY_CHIPS.map(([, l]) => `<span>周${l}</span>`).join('')}</div>
        <div class="cal-grid">${cells.join('')}</div>
        <div class="cal-legend">
          <span><i class="lg-dot work"></i>班</span>
          <span><i class="lg-dot off"></i>休</span>
          <span><i class="lg-dot hol-off"></i>法定休 / 自休</span>
          <span><i class="lg-dot hol-work"></i>补班 / 自班</span>
        </div>
      </div>`;

    const rulesBlock = `
      <div class="cal-rules">
        <div class="cal-block">
          <div class="cal-label">常规工作日</div>
          <div class="wd-chips" id="cal-weekdays">
            ${WEEKDAY_CHIPS.map(([d, label]) => `
              <button type="button" class="wd-chip${draft.workWeekdays.includes(d) ? ' on' : ''}" data-cal-wd="${d}">周${label}</button>`).join('')}
          </div>
        </div>

        <div class="cal-row">
          <label class="cal-chk"><input type="checkbox" id="cal-alt-on" ${altEnabled ? 'checked' : ''}><span>大小周</span></label>
          ${altEnabled ? `<div class="seg" id="cal-alt-seg">
            <button type="button" data-sat="${thisSat}" class="${isThisSatWork ? 'on' : ''}">本周六上班</button>
            <button type="button" data-sat="${nextSat}" class="${!isThisSatWork ? 'on' : ''}">下周六上班</button>
          </div>` : ''}
        </div>

        <div class="cal-row">
          <label class="cal-chk"><input type="checkbox" id="cal-hol-on" ${draft.useHolidays && draft.region === 'CN' ? 'checked' : ''}><span>法定节假日与调休</span></label>
          <div class="cal-hol-act">
            <span class="hint">${esc(yearsText)}</span>
            <button type="button" class="btn sm tonal" id="cal-sync" ${syncing ? 'disabled' : ''}>${syncing ? '更新中…' : '更新节假日'}</button>
          </div>
        </div>

        ${overrideEntries.length ? `<div class="cal-block">
          <div class="cal-label">已单独调整（${overrideEntries.length} 天）</div>
          <div class="cal-ov-chips">
            ${overrideEntries.slice(0, 12).map(([k, v]) => `
              <span class="cal-ov-chip ${v.kind}">
                <span class="mono">${esc(k.slice(5))}</span> ${v.kind === 'workday' ? '班' : '休'}${v.note ? `·${esc(v.note)}` : ''}
                <button type="button" data-del-ov="${esc(k)}" aria-label="恢复默认">×</button>
              </span>`).join('')}
            ${overrideEntries.length > 12 ? `<span class="hint">+${overrideEntries.length - 12} 天</span>` : ''}
          </div>
        </div>` : ''}

        <details class="cal-adv" ${advOpen ? 'open' : ''}>
          <summary>批量编辑日期</summary>
          <textarea class="input mono cal-text" id="cal-ov-text" rows="4" placeholder="2026-10-08 休 年假&#10;2026-10-17 班 加班">${esc(formatOverrideText(draft.overrides))}</textarea>
          ${textErrors ? `<div class="probe bad">${esc(textErrors)}</div>` : ''}
        </details>

        <div class="set-actions">
          <button type="button" class="btn sm solid" id="cal-save" ${saving ? 'disabled' : ''}>${saving ? '保存中…' : '保存'}</button>
          <span class="hint${statusKind ? ` ${statusKind}` : ''}" id="cal-status">${esc(statusText)}</span>
        </div>
      </div>`;

    host.innerHTML = `<div class="cal-wrap${opts?.compact ? ' compact' : ''}${opts?.wide ? ' wide' : ''}">${opts?.wide ? `${monthBlock}${rulesBlock}` : `${rulesBlock}${monthBlock}`}</div>`;

    host.querySelector('#cal-weekdays')?.addEventListener('click', (ev) => {
      const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-cal-wd]');
      if (!btn) return;
      const d = Number(btn.dataset.calWd);
      const set = new Set(draft.workWeekdays);
      if (set.has(d)) set.delete(d); else set.add(d);
      draft = { ...draft, workWeekdays: [...set].sort((a, b) => a - b) };
      paint();
    });

    host.querySelector<HTMLInputElement>('#cal-alt-on')?.addEventListener('change', (ev) => {
      const enabled = (ev.currentTarget as HTMLInputElement).checked;
      draft = { ...draft, alternateWeek: { enabled, anchorWorkSaturday: altAnchor } };
      paint();
    });

    host.querySelector('#cal-alt-seg')?.addEventListener('click', (ev) => {
      const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-sat]');
      if (!b) return;
      draft = { ...draft, alternateWeek: { enabled: true, anchorWorkSaturday: b.dataset.sat! } };
      paint();
    });

    host.querySelector<HTMLInputElement>('#cal-hol-on')?.addEventListener('change', (ev) => {
      const on = (ev.currentTarget as HTMLInputElement).checked;
      draft = { ...draft, useHolidays: on, region: on ? 'CN' : 'none' };
      paint();
    });

    host.querySelector('#cal-prev')?.addEventListener('click', () => {
      viewMonth -= 1;
      if (viewMonth < 0) { viewMonth = 11; viewYear -= 1; }
      paint();
    });
    host.querySelector('#cal-next')?.addEventListener('click', () => {
      viewMonth += 1;
      if (viewMonth > 11) { viewMonth = 0; viewYear += 1; }
      paint();
    });
    host.querySelector('#cal-today')?.addEventListener('click', () => {
      const d = new Date(serverNow());
      viewYear = d.getFullYear();
      viewMonth = d.getMonth();
      paint();
    });

    host.querySelector('.cal-grid')?.addEventListener('click', (ev) => {
      const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-cal-day]');
      if (!btn) return;
      const key = btn.dataset.calDay!;
      const curOv = draft.overrides[key];
      const nextOverrides = { ...draft.overrides };
      const baseWork = resolveCalendarDay(key, { ...draft, overrides: {} }).isWorkday;
      if (!curOv) {
        nextOverrides[key] = { kind: baseWork ? 'off' : 'workday' };
      } else {
        const firstChoice = baseWork ? 'off' : 'workday';
        const secondChoice = baseWork ? 'workday' : 'off';
        if (curOv.kind === firstChoice) nextOverrides[key] = { kind: secondChoice };
        else delete nextOverrides[key];
      }
      draft = { ...draft, overrides: nextOverrides };
      textErrors = '';
      paint();
    });

    host.querySelectorAll<HTMLElement>('[data-del-ov]').forEach((b) => {
      b.onclick = () => {
        const nextOverrides = { ...draft.overrides };
        delete nextOverrides[b.dataset.delOv!];
        draft = { ...draft, overrides: nextOverrides };
        paint();
      };
    });

    const detailsEl = host.querySelector<HTMLDetailsElement>('.cal-adv');
    detailsEl?.addEventListener('toggle', () => { advOpen = detailsEl.open; });

    const syncTextToDraft = (): boolean => {
      const area = host.querySelector<HTMLTextAreaElement>('#cal-ov-text');
      if (!area || !advOpen) return true;
      const parsed = parseOverrideText(area.value);
      if (parsed.errors.length) {
        textErrors = parsed.errors.slice(0, 2).map((e) => `第 ${e.line} 行：${e.message}`).join('；');
        paint();
        return false;
      }
      textErrors = '';
      draft = { ...draft, overrides: parsed.overrides };
      return true;
    };

    host.querySelector<HTMLTextAreaElement>('#cal-ov-text')?.addEventListener('change', () => {
      if (syncTextToDraft()) paint();
    });

    host.querySelector('#cal-sync')?.addEventListener('click', async () => {
      syncing = true;
      statusText = '更新中…';
      statusKind = '';
      paint();
      try {
        const r = await api.syncCalendar();
        if (r.ok && r.settings) {
          saveConfig({ settings: r.settings });
          draft = normalizeWorkCalendar(r.settings.calendar);
          statusText = `已更新（${(r.years ?? []).join('、')} 年）`;
          statusKind = 'ok';
          opts?.onSaved?.(r.settings);
        } else {
          statusText = r.message || '暂未获取到新数据';
          statusKind = 'bad';
        }
      } catch (e) {
        // 旧服务端未提供 /calendar/sync 时，前端直接拉取公开年表展示并缓存到本机配置
        if (e instanceof ApiError && e.status === 404) {
          const direct = await syncRemoteHolidays();
          if (direct.ok && direct.dataset) {
            draft = normalizeWorkCalendar({ ...draft, holidayCache: direct.dataset });
            saveConfig({ settings: { ...loadConfig().settings, calendar: draft } });
            statusText = `已更新本机日历（${direct.dataset.years.join('、')} 年）；跨设备同步需升级服务端`;
            statusKind = 'ok';
          } else {
            statusText = direct.error ?? '更新失败，请检查网络';
            statusKind = 'bad';
          }
        } else {
          statusText = friendlyScheduleError(e);
          statusKind = 'bad';
        }
      } finally {
        syncing = false;
        paint();
      }
    });

    host.querySelector('#cal-save')?.addEventListener('click', async () => {
      if (!syncTextToDraft()) return;
      draft = normalizeWorkCalendar(draft);
      saving = true;
      statusText = '保存中…';
      statusKind = '';
      paint();
      try {
        const r = await api.patchSettings({ calendar: draft });
        if (!isLocal() && !r.settings.calendar) {
          saveConfig({ settings: { ...r.settings, calendar: draft } });
          statusText = '已保存在本机；跨设备同步需升级服务端';
          statusKind = 'ok';
        } else {
          saveConfig({ settings: r.settings });
          draft = normalizeWorkCalendar(r.settings.calendar);
          statusText = '已保存';
          statusKind = 'ok';
          opts?.onSaved?.(r.settings);
        }
      } catch (e) {
        statusText = friendlyScheduleError(e);
        statusKind = 'bad';
      } finally {
        saving = false;
        paint();
      }
    });
  };

  paint();
}
