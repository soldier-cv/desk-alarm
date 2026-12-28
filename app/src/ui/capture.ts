/**
 * 快速捕获窗口。全局热键唤起，Enter/「记一条」存完立刻接着记下一条，Alt+S 快捷切强/弱提醒。
 */
import { emit, listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { parseInput, type Parsed, type ReminderStrength } from '../api';
import { captureOwner } from './capture-owner';
import { ICO } from '../icons';
import { applyTheme, loadTheme } from '../theme';
import '../styles.css';

applyTheme(loadTheme());
listen<{ theme: 'dark' | 'morandi' }>('theme:changed', (ev) => applyTheme(ev.payload.theme));

const input = document.querySelector<HTMLInputElement>('#q')!;
const parse = document.querySelector<HTMLDivElement>('#parse')!;
const strSeg = document.querySelector<HTMLDivElement>('#str-seg')!;
const qGo = document.querySelector<HTMLButtonElement>('#q-go')!;
const saved = document.querySelector<HTMLDivElement>('#saved')!;
const savedChk = document.querySelector<HTMLSpanElement>('#saved-chk')!;
const savedText = document.querySelector<HTMLSpanElement>('#saved-text')!;
const capIco = document.querySelector<HTMLElement>('#cap-ico');
if (capIco) capIco.innerHTML = ICO.add(24);

let picked: Parsed = parseInput('');
let strength: ReminderStrength = 'weak';
let savedTimer: number | null = null;

type CaptureResult = { requestId: string; ok: boolean; message?: string };
let pending: { requestId: string; raw: string; timer: number } | null = null;
let resultReady: Promise<unknown> | undefined;
let owner = captureOwner();

function esc(s: string): string {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
}

function showResult(ok: boolean, message?: string) {
  if (savedTimer !== null) clearTimeout(savedTimer);
  saved.classList.toggle('err', !ok);
  savedChk.textContent = ok ? '✓' : '!';
  savedText.textContent = ok ? '已保存，可接着记下一条' : (message ?? '保存失败');
  saved.hidden = false;
  void saved.offsetWidth;
  saved.classList.add('on');
  savedTimer = window.setTimeout(() => {
    saved.classList.remove('on');
    savedTimer = window.setTimeout(() => {
      saved.hidden = true;
      savedTimer = null;
    }, 200);
  }, ok ? 900 : 2200);
}

function syncStrengthUI() {
  strSeg.querySelectorAll<HTMLButtonElement>('[data-strength]').forEach((b) => {
    const on = b.dataset.strength === strength;
    b.classList.toggle('on', on);
    b.classList.toggle('hot', on && strength === 'strong');
  });
}

function renderParse(raw: string) {
  picked = parseInput(raw);
  syncStrengthUI();
  if (!raw.trim()) {
    parse.textContent = '';
    return;
  }
  parse.innerHTML = `
    <span class="chip ${picked.kind === 'text' ? '' : 'hot'}">${esc(picked.kindLabel)}</span>
    <span class="chip ${picked.remindAt ? 'hot' : ''}">${esc(
      picked.remindAt
        ? `截止：${picked.timeLabel}`
        : `未填时间：${strength === 'strong' ? '强提醒默认 2 小时后' : '弱提醒默认 1 天后'}`,
    )}</span>`;
}

input.addEventListener('input', () => {
  renderParse(input.value);
});

strSeg.addEventListener('click', (ev) => {
  const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-strength]');
  if (!b || pending) return;
  strength = b.dataset.strength as ReminderStrength;
  renderParse(input.value);
  input.focus();
});

function setSaving(busy: boolean) {
  input.readOnly = busy;
  qGo.disabled = busy;
  qGo.textContent = busy ? '保存中' : '记一条';
  strSeg.querySelectorAll('button').forEach((b) => { b.disabled = busy; });
}

function syncOwner() {
  const next = captureOwner();
  if (owner === next) return true;
  owner = next;
  if (pending) clearTimeout(pending.timer);
  pending = null;
  if (savedTimer !== null) clearTimeout(savedTimer);
  saved.classList.remove('on');
  saved.hidden = true;
  savedText.textContent = '';
  input.value = '';
  strength = 'weak';
  setSaving(false);
  renderParse('');
  return false;
}

window.addEventListener('storage', syncOwner);

function finish({ requestId, ok, message }: CaptureResult) {
  if (!syncOwner() || !pending || pending.requestId !== requestId) return;
  const { raw, timer } = pending;
  clearTimeout(timer);
  pending = null;
  setSaving(false);
  if (input.value !== raw) return;
  if (ok) {
    input.value = '';
    strength = 'weak';
    renderParse('');
  } else {
    // 窗口可能已失焦隐藏，重开时仍须能看见未确认的结果。
    parse.textContent = message || '保存失败，草稿已保留';
  }
  showResult(ok, message);
  input.focus();
}

async function submit() {
  if (!syncOwner()) return;
  if (!owner) {
    parse.textContent = '请先在主窗口选择本地使用或登录';
    return;
  }
  const raw = input.value;
  const text = raw.trim();
  if (!text || pending) return;
  const requestId = crypto.randomUUID();
  const payload = { requestId, owner, text, dueAt: picked.remindAt, kind: picked.kind, strength };
  const timer = window.setTimeout(() => {
    finish({ requestId, ok: false, message: '未收到保存结果，请先核对待办列表再重试' });
  }, 20_000);
  pending = { requestId, raw, timer };
  setSaving(true);
  try {
    // emit 只确认事件已发送，先注册回执再派发，避免漏接本地模式的快速响应。
    resultReady ??= listen<CaptureResult>('capture:result', ({ payload }) => finish(payload))
      .catch((err) => { resultReady = undefined; throw err; });
    await resultReady;
    if (syncOwner() && pending?.requestId === requestId) await emit('capture:submit', payload);
  } catch {
    finish({ requestId, ok: false, message: '无法发送到主窗口，草稿已保留' });
  }
}

qGo.addEventListener('click', () => void submit());

document.addEventListener('keydown', async (ev) => {
  if (ev.isComposing) return;
  if (ev.altKey && ev.key.toLowerCase() === 's') {
    ev.preventDefault();
    if (pending) return;
    strength = strength === 'strong' ? 'weak' : 'strong';
    renderParse(input.value);
    return;
  }
  if (ev.key === 'Escape') {
    if (!pending) {
      input.value = '';
      strength = 'weak';
      renderParse('');
    }
    if (savedTimer !== null) clearTimeout(savedTimer);
    saved.classList.remove('on');
    saved.hidden = true;
    await invoke('hide_capture', { destroy: !pending });
    return;
  }
  if (ev.key !== 'Enter' || ev.repeat) return;
  if (!input.value.trim()) return;

  ev.preventDefault();
  await submit();
});

listen('capture:focus', () => {
  syncOwner();
  input.focus();
  input.select();
});

let hadFocus = false;
getCurrentWindow().onFocusChanged(({ payload }) => {
  if (payload) {
    hadFocus = true;
    syncOwner();
  } else if (hadFocus) {
    void invoke('hide_capture', { destroy: !pending && !input.value.trim() });
  }
});

renderParse('');
input.focus();
