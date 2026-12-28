/**
 * 强提醒接管窗口。高显著警示条 + 当前步骤高亮 + 分层跟进动作，只有跟进动作能关闭。
 */
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { checkinCountToday, dayLabel, hhmm, hostOf, isCheckinPursuit, lateBy, serverNow, type FollowupAction, type Pursuit } from '../api';
import { ICO } from '../icons';
import { completionLabel } from './recurrence-form';
import { applyTheme, loadTheme } from '../theme';
import { openDateTimePicker, openStepsDialog } from '../widgets';
import '../styles.css';

applyTheme(loadTheme());
listen<{ theme: 'dark' | 'morandi' }>('theme:changed', (ev) => applyTheme(ev.payload.theme));

interface Payload {
  items: Pursuit[];
  index: number;
  reason: string;
  serverTs: number;
  muted: boolean;
}

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;

const el = {
  root: $<HTMLDivElement>('#tk'),
  warnTrack: $<HTMLDivElement>('#tk-warn-track'),
  clock: $<HTMLDivElement>('#tk-clock'),
  queue: $<HTMLDivElement>('#tk-queue'),
  title: $<HTMLDivElement>('#tk-title'),
  note: $<HTMLDivElement>('#tk-note'),
  stepCard: $<HTMLDivElement>('#tk-step-card'),
  target: $<HTMLDivElement>('#tk-target'),
  where: $<HTMLDivElement>('#tk-where'),
  stage: $<HTMLSpanElement>('#tk-stage'),
  elapsed: $<HTMLSpanElement>('#tk-elapsed'),
  bar: $<HTMLElement>('#tk-bar'),
  acts: $<HTMLDivElement>('#tk-acts'),
  snooze: $<HTMLDivElement>('#tk-snooze'),
};

// 副本数量按窗口宽度补足：轨道只左移一个副本宽度，换回原点时画面完全相同，中途不留空档
const warnCopy = `<span class="tk-warn-ico">${ICO.alert(40)}</span><span>WARNING</span><i>///</i><span>强提醒到点，必须处理</span><i>///</i>`;
const WARN_SPEED = 150; // px/s，慢到能读、快到不显拖沓

function fillWarn() {
  const run = el.warnTrack.querySelector<HTMLElement>('.tk-warn-run');
  if (!run) return;
  const copy = run.firstElementChild as HTMLElement;
  const unit = copy.getBoundingClientRect().width;
  if (!unit) return;
  const trackW = el.warnTrack.getBoundingClientRect().width;
  const need = Math.max(2, Math.ceil(trackW / unit) + 1);
  while (run.children.length < need) run.appendChild(copy.cloneNode(true));
  while (run.children.length > need) run.lastElementChild!.remove();
  run.style.setProperty('--tk-warn-n', String(need));
  run.style.setProperty('--tk-warn-dur', `${unit / WARN_SPEED}s`);
}

function startWarn() {
  if (!el.warnTrack.querySelector('.tk-warn-run')) {
    el.warnTrack.innerHTML = `<div class="tk-warn-run"><span class="tk-warn-copy">${warnCopy}</span></div>`;
  }
  fillWarn();
}

function stopWarn() {
  el.warnTrack.innerHTML = '';
}

window.addEventListener('resize', fillWarn);
document.fonts?.ready.then(() => { if (current) fillWarn(); });

let current: Payload | null = null;
let tickTimer: number | null = null;
let mutedTimer: number | null = null;
let startedAt = 0;

function stopVisuals() {
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  if (mutedTimer !== null) {
    clearTimeout(mutedTimer);
    mutedTimer = null;
  }
  el.root.classList.remove('shake');
  el.root.classList.remove('entering');
  stopWarn();
}

function esc(s: string): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
  ));
}

function dayAfter(days: number, hour = 9): number {
  const d = new Date(serverNow());
  d.setDate(d.getDate() + days);
  d.setHours(hour, 0, 0, 0);
  return d.getTime();
}

function item(): Pursuit | null {
  return current?.items[current.index] ?? null;
}

function renderActions(p: Payload) {
  const more = p.index < p.items.length - 1;
  const it = p.items[p.index];
  const rule = it.recurrence;
  const checkin = isCheckinPursuit(it);

  if (checkin) {
    const cnt = checkinCountToday(it, serverNow());
    const goal = rule?.dailyGoal;
    const prog = goal ? `（今日 ${cnt}/${goal}）` : (cnt ? `（今日第 ${cnt + 1} 次）` : '');
    el.acts.innerHTML = `
      <button type="button" class="btn solid" data-act="checkin">
        ${ICO.check(17)}<span>签到 · 开始下一轮${prog}</span>
      </button>
      ${more ? `<button type="button" class="btn ghost" data-act="next">下一条（剩余 ${p.items.length - p.index - 1}）</button>` : ''}
      <button type="button" class="btn ghost" data-act="done">结束打卡计划</button>
      <button type="button" class="btn danger tk-archive" data-act="archive">${ICO.archive(16)}<span>归档</span></button>`;
  } else {
    el.acts.innerHTML = `
      <button type="button" class="btn solid" data-act="done">
        ${ICO.check(17)}<span>${completionLabel(rule, '完成整项')}</span>
      </button>
      <button type="button" class="btn tonal" data-act="smaller">${ICO.split(16)}<span>拆小步骤</span></button>
      ${more ? `<button type="button" class="btn ghost" data-act="next">下一条（剩余 ${p.items.length - p.index - 1}）</button>` : ''}
      <button type="button" class="btn danger tk-archive" data-act="archive">${ICO.archive(16)}<span>归档</span></button>`;
  }

  el.snooze.innerHTML = `
    <span class="lb">${ICO.clock(14)} 推迟到</span>
    <button type="button" class="btn sm ghost" data-act="later" data-minutes="15">15 分钟后</button>
    <button type="button" class="btn sm ghost" data-act="later" data-minutes="30">30 分钟后</button>
    <button type="button" class="btn sm ghost" data-act="later" data-minutes="60">1 小时后</button>
    <button type="button" class="btn sm ghost" data-act="later" data-minutes="120">2 小时后</button>
    <button type="button" class="btn sm ghost" data-act="later" data-days="1">明天 9:00</button>
    <button type="button" class="btn sm tonal" data-act="later-custom">自定义…</button>`;
}

function isCurrent(target: Pursuit) {
  const active = item();
  return active?.id === target.id && active.version === target.version;
}

function render(p: Payload) {
  const previous = item();
  current = p;
  const it = item();
  if (!it) return;
  const cancel = previous && !isCurrent(previous)
    ? document.querySelector<HTMLButtonElement>('#wd-cancel, .dp-pop [data-dp="cancel"]') : null;
  cancel?.click();
  startedAt = Date.now();

  el.root.classList.remove('shake');
  el.root.classList.remove('entering');
  void el.root.offsetWidth;
  el.root.classList.add('entering');
  startWarn();

  const at = it.dueAt ?? serverNow();
  const overdueSuffix = it.dueAt !== null && it.dueAt < serverNow() ? ` · 已逾期 ${lateBy(it.dueAt)}` : '';
  el.clock.innerHTML = `${hhmm(at)}<span>${esc(dayLabel(at) + overdueSuffix)}</span>`;

  if (p.items.length > 1) {
    el.queue.hidden = false;
    el.queue.innerHTML = `${ICO.bolt(14)}<span>强提醒队列 ${p.index + 1} / ${p.items.length}</span>`;
  } else {
    el.queue.hidden = true;
  }

  el.title.textContent = it.text;
  el.note.textContent = it.note ?? '';
  el.note.hidden = !it.note;

  const totalSteps = it.steps.length;
  const doneSteps = it.steps.filter((s) => s.state === 'done').length;
  const nextStep = it.steps.find((s) => s.state !== 'done');
  if (nextStep) {
    el.stepCard.hidden = false;
    el.stepCard.innerHTML = `
      <div class="tk-step-meta">
        <span>未完成步骤</span>
        <span class="mono">进度 ${doneSteps} / ${totalSteps}</span>
      </div>
      <div class="tk-step-text">${esc(nextStep.text)}</div><button class="btn sm tonal" data-act="step">完成这一步</button>`;
  } else {
    el.stepCard.hidden = true;
  }

  const targets: string[] = [];
  if (it.url) {
    targets.push(`<div class="t">${ICO.link(15)}<span>${esc(hostOf(it.url))}</span><button type="button" class="btn sm tonal act" data-act="open">打开链接</button></div>`);
  }
  if (it.path) {
    targets.push(`<div class="t path">${ICO.folder(15)}<span>${esc(it.path)}</span></div>`);
  }
  el.target.innerHTML = targets.join('');

  el.where.textContent = it.deviceIds.length
    ? `同步到 ${it.deviceIds.length} 台设备 · 任意设备处理后自动收起`
    : '所有在线设备同步可见 · 任意设备处理后自动收起';

  el.stage.textContent = p.muted
    ? '静音时段内，窗口即将自动收起'
    : (p.reason || '到点了，先给它一个明确去向');
  if (cancel) el.stage.textContent = '原提醒已变更，已取消编辑，请核对当前事项';
  el.stage.setAttribute('data-stage', 'banner');

  renderActions(p);

  if (tickTimer !== null) clearInterval(tickTimer);
  tickTimer = window.setInterval(() => {
    const s = Math.floor((Date.now() - startedAt) / 1000);
    el.elapsed.textContent = `已等待 ${s} 秒`;
    el.bar.style.width = `${Math.min(100, (s / 300) * 100)}%`;
  }, 1000);

  if (mutedTimer !== null) {
    clearTimeout(mutedTimer);
    mutedTimer = null;
  }
  if (p.muted) {
    mutedTimer = window.setTimeout(() => {
      stopVisuals();
      void invoke('hide_takeover');
    }, 4000);
  }
}

async function send(it: Pursuit, action: FollowupAction, extra: Record<string, unknown> = {}) {
  if (!isCurrent(it)) {
    el.stage.textContent = '原提醒已变更，未提交，请核对当前事项';
    return;
  }
  if (action === 'later' && !(Number(extra.to) > serverNow())) {
    el.stage.textContent = '请选择未来的推迟时间';
    return;
  }
  try {
    await emit('takeover:action', { ...extra, pursuitId: it.id, version: it.version, action });
  } catch {
    if (isCurrent(it)) el.stage.textContent = '未能提交，请重试';
  }
}

async function askSteps(it: Pursuit) {
  const initial = it.steps.length
    ? it.steps.map((s) => ({ id: s.id, text: s.text }))
    : [{ text: it.text }];
  const edits = await openStepsDialog(initial);
  if (!edits) return;
  await send(it, 'smaller', { stepEdits: edits });
}

// 队列可能在两次鼠标点击之间换掉按钮，浏览器不一定把第二次计作双击。
let lastActivation = -Infinity;
async function act(kind: string, anchor: HTMLElement) {
  const it = item();
  if (!it) return;
  const now = performance.now();
  if (now - lastActivation < 400) return;
  lastActivation = now;
  switch (kind) {
    case 'step': {
      const step = it.steps.find(x => x.state !== 'done');
      if (step) await emit('takeover:step', { id: it.id, version: it.version, step: step.id });
      break;
    }
    case 'checkin': await send(it, 'checkin'); break;
    case 'done': await send(it, 'done'); break;
    case 'smaller': await askSteps(it); break;
    case 'later': {
      const to = anchor.dataset.minutes
        ? serverNow() + Number(anchor.dataset.minutes) * 60_000
        : dayAfter(Number(anchor.dataset.days));
      await send(it, 'later', { to });
      break;
    }
    case 'later-custom':
      openDateTimePicker({
        initial: serverNow() + 3600_000,
        now: serverNow(),
        anchor,
        title: '自定义推迟时间',
        onPick: (at) => void send(it, 'later', { to: at }),
      });
      break;
    case 'archive': await send(it, 'archive'); break;
    case 'next':
      if (current && current.index < current.items.length - 1) {
        await emit('takeover:next', { id: it.id, version: it.version });
      }
      break;
    case 'open':
      if (it.url) await emit('takeover:open-url', { pursuitId: it.id, url: it.url });
      break;
  }
}

document.addEventListener('click', (ev) => {
  const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-act]');
  if (b && ev.detail === 1) void act(b.dataset.act!, b);
});

// 置顶窗可能在用户打字时抢到焦点，捕获阶段也要拦住子弹窗的回车提交。
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' || (ev.key === ' ' && (ev.target as Element).closest('button'))) {
    if (!ev.isComposing) ev.preventDefault();
    ev.stopPropagation();
    return;
  }
  if (ev.defaultPrevented || ev.isComposing || document.querySelector('.md-mask, .dp-pop')) return;
  if (ev.key === 'Escape') {
    void emit('takeover:close-blocked', {});
    el.root.classList.add('shake');
  }
}, true);

el.stage.setAttribute('role', 'status');
listen<{ id: string; version: number; message: string }>('takeover:error', ({ payload }) => {
  const active = item();
  if (active?.id === payload.id && active.version === payload.version) el.stage.textContent = payload.message;
});

listen<Payload>('takeover:show', (ev) => render(ev.payload));
void emit('takeover:ready');

listen('takeover:close-blocked', () => {
  el.root.classList.add('shake');
});

listen('takeover:hidden', () => {
  stopVisuals();
});

listen('takeover:dismiss', () => {
  stopVisuals();
  void invoke('hide_takeover');
});
