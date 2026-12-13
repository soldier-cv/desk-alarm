import { invoke } from '@tauri-apps/api/core';
import { getPlatform, loadConfig, saveConfig } from '../api';
import { openConfirmDialog } from '../widgets';
import { backup, isLocal, loadLocal, MODE_KEY, restore, stopLocal, resumeLocal } from './runtime';

type Notify = (text: string) => void;
const native = () => '__TAURI_INTERNALS__' in window;
export function switchButton() {
  return native() ? '<button type="button" class="btn tonal block" data-local-mode>本地使用</button>' : '';
}
export function modeCard(mobile = false) {
  if (!native()) return '';
  return `<section class="${mobile ? 'set-group' : 'set-card'}">
    <h3>${isLocal() ? '本地使用' : '连接服务端'}</h3>
    <p class="${mobile ? 'set-val' : 'hint'}">${isLocal() ? `数据仅保存在本机。${mobile ? '锁屏提醒需要通知和闹钟权限，手机重启后请重新打开应用。' : '托盘运行时继续提醒，退出后下次启动补发。'}备份为明文 JSON，请妥善保管。导入会覆盖本地数据。` : '切换后保留登录状态，本机数据与服务端独立保存。'}</p>
    <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px">
      ${isLocal() ? `<button class="btn tonal sm" data-backup>导出 JSON</button><button class="btn tonal sm" data-restore>导入 JSON</button><button class="btn ghost sm" data-online>连接服务端</button>` : switchButton()}
    </div></section>`;
}
async function change(local: boolean, first = false) {
  if (
    !first &&
    !(await openConfirmDialog({
      title: local ? '切换到本地使用？' : '切换到服务端？',
      detail: '当前模式的本机提醒将停止。两边数据都将保留，不会同步或合并。',
      confirmText: '切换',
    }))
  )
    return;
  if (isLocal()) await stopLocal();
  try {
    const plat = await getPlatform();
    if (plat === 'android') {
      await invoke('plugin:push|set_local', { enabled: local });
    } else {
      // 重载前先隐藏桌面置顶接管窗与速记窗，防止接管窗因失去事件监听卡死屏幕
      await Promise.allSettled([invoke('hide_takeover'), invoke('hide_capture')]);
    }
    localStorage.setItem(MODE_KEY, local ? 'local' : 'online');
    location.reload();
  } catch (e) {
    resumeLocal();
    throw new Error(`切换失败：${e instanceof Error ? e.message : String(e)}`);
  }
}
export function wireMode(host: ParentNode, notify: Notify, first = false) {
  const bind = (selector: string, fn: () => Promise<unknown>) => {
    const b = host.querySelector<HTMLButtonElement>(selector);
    if (b)
      b.onclick = () => {
        b.disabled = true;
        void fn()
          .catch((e) =>
            notify(
              e?.name === 'ZodError'
                ? '备份数据不完整或格式错误'
                : e instanceof Error
                  ? e.message
                  : String(e),
            ),
          )
          .finally(() => {
            b.disabled = false;
          });
      };
  };
  bind('[data-local-mode]', () => change(true, first));
  bind('[data-online]', () => change(false, first));
  bind('[data-backup]', async () => {
    if (await backup()) notify('本地备份已导出');
  });
  bind('[data-restore]', () =>
    restore((count, version) =>
      openConfirmDialog({
        title: `导入 JSON v${version} 中的 ${count} 条事项？`,
        detail: '将覆盖当前本地事项、历史和提醒设置。此操作无法撤销，建议先导出备份。',
        danger: true,
        confirmText: '覆盖并导入',
      }),
    ),
  );
}
export async function prepareMode(host: HTMLElement, mobile: boolean, notify: Notify) {
  if (!native()) return true;
  const cfg = loadConfig();
  if (!localStorage.getItem(MODE_KEY) && !cfg.baseUrl && !cfg.token) {
    host.innerHTML = `<div class="${mobile ? 'auth' : 'login'}"><div class="${mobile ? 'auth-card' : 'login-card'}">
      <div class="mark"><i></i></div><h1>DeskAlarm</h1><p>选择使用方式，稍后可在设置中切换。</p>
      <div style="display:grid;gap:12px">
      <button class="btn solid block" data-local-mode>本地使用 · 推荐</button>
      <p>无需注册，事项和提醒只保存在这台设备。</p>
      <button class="btn tonal block" data-online>连接服务端</button>
      <p>连接自建服务端，使用多设备同步和 Agent。</p></div></div></div>`;
    wireMode(host, notify, true);
    return false;
  }
  if (isLocal()) {
    try {
      if (mobile) await invoke('plugin:push|set_local', { enabled: true });
      saveConfig({ settings: await loadLocal(mobile, notify), serverSkewMs: 0 });
    } catch (e) {
      host.innerHTML =
        '<div style="padding:40px"><h2>无法打开本地数据</h2><p></p><button class="btn tonal" data-online>连接服务端</button> <button class="btn solid" id="retry-local">重试</button></div>';
      host.querySelector('p')!.textContent = String(e);
      host.querySelector<HTMLButtonElement>('#retry-local')!.onclick = () => location.reload();
      wireMode(host, notify);
      return false;
    }
  }
  return true;
}
