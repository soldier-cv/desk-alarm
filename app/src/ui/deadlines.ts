import { dueLabel, serverNow, staleLabel, type Pursuit } from '../api';
import { isLocal } from '../local/runtime';
import { delays, weekly } from '../local/delays';
import { ICO } from '../icons';
import { openDateTimePicker, openSnoozeDialog } from '../widgets';

const esc = (s: string) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => (
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
  ));

export function entryTime(p: Pursuit, u: string, ci: { nextText: string; progressText: string } | null, compact = false) {
  if (compact) {
    return `${p.strength === 'strong' ? `<span class="str-badge" role="img" aria-label="强提醒">${ICO.bolt(14)}</span>` : ''}
      <span class="entry-due">${esc(ci ? ci.nextText : dueLabel(p))}</span>`;
  }
  return `${u === 'none' ? '' : `<i class="udot ${u}"></i>`}
    <span>${esc(ci ? `${ci.nextText} · ${ci.progressText}` : `${dueLabel(p)} · ${staleLabel(p)}`)}</span>
    ${ci ? '<span class="tag">间隔打卡</span>' : ''}
    ${p.strength === 'strong' ? `<span class="str-badge">${ICO.bolt(11)}强提醒</span>` : ''}`;
}

export function delayTag(p: Pursuit) {
  const { count, duration } = delays(p);
  if (!count) return '';
  const min = Math.ceil(duration / 60000);
  const total = [Math.floor(min / 1440) + '天', Math.floor(min % 1440 / 60) + '小时', min % 60 + '分钟']
    .filter(v => !v.startsWith('0')).join('');
  return `<span class="tag delay-${Math.min(count, 4)}">延期 ${count} 次 · 累计 ${total}</span>`;
}

export function stepButton(p: Pursuit) {
  const next = p.steps.find(x => x.state !== 'done');
  if (!next || p.status !== 'active') return '';
  return `<button type="button" class="btn sm tonal next-action" data-next="${esc(next.id)}" data-id="${esc(p.id)}"
    title="点击完成这一步：${esc(next.text)}" aria-label="完成下一步：${esc(next.text)}">${ICO.check(13)}<span class="next-lbl">下一步：${esc(next.text)}</span></button>`;
}

export function deadlineHistory(p: Pursuit) {
  const stamp = (t?: number | null) => t === undefined ? '未知' : t === null ? '未设置' : new Date(t).toLocaleString('zh-CN');
  return `<div class="fld"><label>原计划截止 · ${stamp(p.originalDue)}</label>
    ${delayTag(p)}
    ${(p.dueChanges ?? []).slice().reverse().map(c => `<div class="hint">${stamp(c.at)} 改期${c.reason ? ' · ' + esc(c.reason) : ''}<br>${stamp(c.from)} → ${stamp(c.to)}</div>`).join('')}
    </div>`;
}

export function delayBoard(items: Pursuit[]) {
  const w = weekly(items, serverNow());
  if (!isLocal() && items.length && !items.some(p => 'originalDue' in p || p.dueChanges)) {
    return '<p class="hint">没有原计划记录，暂时无法统计延期和准时率。重复提醒不计入准时率。</p>';
  }
  return `<h2 class="stat-title">本周完成</h2>
    <div class="stat-grid">
      <div class="stat-card"><span>原计划准时率</span><b>${w.rate}</b></div>
      <div class="stat-card ok"><span>按时完成</span><b>${w.timely}</b></div>
      <div class="stat-card warn"><span>超期完成</span><b>${w.late}</b></div>
      <div class="stat-card"><span>曾延期</span><b>${w.postponed}</b></div>
    </div>
    ${w.recurring ? `<p class="hint">${w.recurring} 项重复提醒没有逐期完成记录，不计入准时率</p>` : ""}
    ${w.unknown ? `<p class="hint">未计入准时率 · ${w.unknown} 项缺少原截止时间</p>` : ""}
    <h2 class="stat-title">反复延期 · 进行中 ${w.repeated.length} 项</h2>
    ${w.repeated.map(p => `<div class="item" data-review="${esc(p.id)}">
      <div class="it-main"><div class="it-title">${esc(p.text)}</div>
      <div class="it-meta">${delayTag(p)} ${progressHtml(p)}
      ${p.steps.length && !delays(p).stalled ? '<span class="hint">延期后有进展</span>' : ''}
      ${stepButton(p)}</div></div><div class="it-act"><button class="btn sm ghost">查看详情</button></div></div>`).join('') || '<p class="hint">暂无反复延期事项</p>'}`;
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

export function askDelay(p: Pursuit, follow: (id: string, action: 'later' | 'smaller', extra?: Record<string, unknown>) => Promise<void>) {
  const id = p.id;
  const { count } = delays(p);
  const now = serverNow();
  openSnoozeDialog({
    title: `延期「${(p?.text ?? '').slice(0, 20)}」`,
    now,
    split: () => void follow(id, 'smaller'),
    guidance: count ? `已延期 ${count} 次 · 拆小步骤不改变截止时间` : undefined,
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
