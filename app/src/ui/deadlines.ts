import { dueLabel, serverNow, staleLabel, type Pursuit } from '../api';
import { delayLevel, delays } from '../local/delays';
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
  return `<span class="tag delay-${delayLevel(p)}">延期 ${count} 次 · 累计 ${total}</span>`;
}

export function delayClass(p: Pursuit): string {
  if (p.status !== 'active') return '';
  const lv = delayLevel(p);
  return lv ? ` d-${lv}` : '';
}

export function stepButton(p: Pursuit) {
  const next = p.steps.find(x => x.state !== 'done');
  if (!next || p.status !== 'active') return '';
  return `<button type="button" class="btn sm tonal next-action" data-next="${esc(next.id)}" data-id="${esc(p.id)}"
    title="点击完成这一步：${esc(next.text)}" aria-label="完成下一步：${esc(next.text)}">${ICO.check(13)}<span class="next-lbl">下一步：${esc(next.text)}</span></button>`;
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
