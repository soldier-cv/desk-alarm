import { serverNow, type Pursuit } from '../api';
import { isLocal } from '../local/runtime';
import { delays, weekly } from '../local/delays';
import { ICO } from '../icons';
import { openDateTimePicker, openSnoozeDialog } from '../widgets';

const esc = (s: string) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => (
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
  ));

export function delayTag(p: Pursuit) {
  const { count, duration } = delays(p);
  if (!count) return '';
  const min = Math.ceil(duration / 60000);
  const total = [Math.floor(min / 1440) + '天', Math.floor(min % 1440 / 60) + '小时', min % 60 + '分钟']
    .filter(v => !v.startsWith('0')).join('');
  return `<span class="tag delay-${Math.min(count, 4)}">${count >= 4 ? '建议重新规划 · ' : ''}延期 ${count} 次 · 累计 ${total}</span>`;
}

export function stepButton(p: Pursuit) {
  const next = p.steps.find(x => x.state !== 'done');
  if (!next || p.status !== 'active') return '';
  return `<button class="btn sm tonal next-action" data-next="${esc(next.id)}" data-id="${esc(p.id)}"
    title="完成这一步 · ${esc(next.text)}" aria-label="完成这一步 · ${esc(next.text)}">${ICO.check(14)}<span>${esc(next.text)}</span></button>`;
}

export function deadlineHistory(p: Pursuit) {
  const stamp = (t?: number | null) => t === undefined ? '未知' : t === null ? '未设置' : new Date(t).toLocaleString('zh-CN');
  return `<div class="fld"><label>原计划截止 · ${stamp(p.originalDue)}</label>
    ${delayTag(p)}
    ${(p.dueChanges ?? []).slice().reverse().map(c => `<div class="hint">${stamp(c.at)} 改期${c.reason ? ' · ' + esc(c.reason) : ''}<br>${stamp(c.from)} → ${stamp(c.to)}</div>`).join('')}
    </div>`;
}

export function delayBoard(items: Pursuit[]) {
  if (!isLocal() && items.length && !items.some(p => 'originalDue' in p || p.dueChanges)) return '<p class="hint">升级服务端后可查看延期统计</p>';
  const w = weekly(items, serverNow());
  return `<h2 class="stat-title">本周完成</h2>
    <div class="stat-grid">
      <div class="stat-card"><span>原计划准时率</span><b>${w.rate}</b></div>
      <div class="stat-card ok"><span>按时完成</span><b>${w.timely}</b></div>
      <div class="stat-card warn"><span>超期完成</span><b>${w.late}</b></div>
      <div class="stat-card"><span>曾延期</span><b>${w.postponed}</b></div>
    </div>
    ${w.unknown ? `<p class="hint">未计入准时率 · ${w.unknown} 项缺少原截止时间</p>` : ""}
    <h2 class="stat-title">反复延期 · 进行中 ${w.repeated.length} 项</h2>
    ${w.repeated.map(p => `<div class="item" data-review="${esc(p.id)}">
      <div class="it-main"><div class="it-title">${esc(p.text)}</div>
      <div class="it-meta">${delayTag(p)} ${progressHtml(p)}
      <span class="hint">${delays(p).stalled ? '延期后未完成步骤' : '延期后有进展'}</span></div>
      ${stepButton(p)}</div><button class="btn sm ghost">查看详情</button></div>`).join('') || '<p class="hint">暂无反复延期事项</p>'}`;
}

export function progressHtml(p: Pursuit): string {
  const total = p.steps.length;
  if (!total) return '';
  const done = p.steps.filter((s) => s.state === 'done').length;
  const pct = Math.round((done / total) * 100);
  return `<span class="tag" title="步骤进度 ${done}/${total}">
    <span class="prog"><i style="width:${pct}%"></i></span>
    <span class="mono">${done}/${total}</span>
  </span>`;
}

function delayAdvice(p: Pursuit) {
  const { count, stalled } = delays(p);
  const summary = '已延期 ' + count + ' 次 · ';
  if (!stalled) return summary + '有进展';
  if (count >= 4) return summary + '建议重新安排';
  if (count === 1) return summary + '要拆小吗？';
  return summary + (p.steps.some(s => s.state !== 'done') ? '当前步骤太大，还是在等别人？' : '先做哪一步？');
}

export function askDelay(p: Pursuit, follow: (id: string, action: 'later' | 'smaller', extra?: Record<string, unknown>) => Promise<void>) {
  const id = p.id;
  const now = serverNow();
  openSnoozeDialog({
    title: `延期「${(p?.text ?? '').slice(0, 20)}」`,
    now,
    split: () => void follow(id, 'smaller'),
    guidance: delays(p).count ? delayAdvice(p) : undefined,
    onPick: (to, note) => void follow(id, 'later', { to, note }),
    onCustom: (_, note) => {
      openDateTimePicker({
        initial: p?.dueAt ?? now + 3600_000,
        now,
        modal: true,
        title: '选择延期后的截止时间',
        onPick: (to) => void follow(id, 'later', { to, note }),
      });
    },
  });
}
