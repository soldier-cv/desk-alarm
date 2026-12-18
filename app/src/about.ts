import { isLocal } from './local/runtime';
/**
 * 关于 / 更新面板。更新渠道是写死在客户端里的公开发布地址，
 * 跟用户自搭服务端的登录态无关，所以登录页也能检查、下载、安装。
 */
import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { listen } from '@tauri-apps/api/event';
import { relaunch } from '@tauri-apps/plugin-process';
import type { ClientPlatform } from './api';
import './about.css';

const AUTO_UPDATE_KEY = 'deskalarm.autoUpdate';
const UPDATE_RESULT_KEY = 'deskalarm.updateResult';
const AUTO_INTERVAL_MS = 30 * 60_000;
const EV_UPDATE_PROGRESS = 'update:download-progress';

const RELEASES = [
  { label: 'Gitee 发行版', url: 'https://gitee.com/huaxudong/desk-alarm/releases' },
  { label: 'GitHub Releases', url: 'https://github.com/soldier-cv/desk-alarm/releases' },
];

interface UpdateInfo {
  available: boolean;
  currentVersion: string;
  latestVersion: string;
  source: string;
  downloadSource?: string;
  sourceUrl: string;
  apkUrl: string;
  mirrorStale: boolean;
  message: string;
  releasePage: string;
}
interface UpdateResult { at: number; available: boolean; version: string; message: string; source?: string }
interface DownloadResult { version: string; source?: string }
export interface UpdateDownloadProgress {
  stage: 'resolving' | 'downloading' | 'switching' | 'verifying' | 'finished';
  source: string;
  version: string;
  downloaded: number;
  total: number | null;
  percent: number | null;
  message?: string | null;
}

export function sourceOfUrl(url: string): string {
  if (!url) return '';
  try {
    const host = new URL(url).hostname.replace(/\.$/, '').toLowerCase();
    if (host === 'gitee.com' || host.endsWith('.gitee.com')) return 'Gitee';
    if (
      host === 'github.com'
      || host.endsWith('.github.com')
      || host === 'githubusercontent.com'
      || host.endsWith('.githubusercontent.com')
    ) return 'GitHub';
  } catch { /* ignore invalid url */ }
  return '';
}

export function normalizeSource(downloadSource?: string, source?: string, url?: string): string {
  const explicit = downloadSource?.trim();
  if (explicit) return explicit;
  const fromUrl = url ? sourceOfUrl(url) : '';
  if (fromUrl) return fromUrl;
  const s = source ?? '';
  if (s.includes('GitHub')) return 'GitHub';
  if (s.includes('Gitee')) return 'Gitee';
  return '';
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function describeDownloadProgress(
  p: UpdateDownloadProgress,
  fallbackVersion = '',
): { label: string; metric: string; percent: number | null; indeterminate: boolean } {
  const ver = p.version || fallbackVersion;
  if (p.stage === 'resolving') {
    return { label: p.message || '正在确认下载地址…', metric: '', percent: null, indeterminate: true };
  }
  if (p.stage === 'switching') {
    return {
      label: p.message || (p.source ? `正在切换到 ${p.source}…` : '正在切换备用通道…'),
      metric: '',
      percent: null,
      indeterminate: true,
    };
  }
  if (p.stage === 'verifying') {
    return { label: p.message || '下载完成，正在校验签名…', metric: '', percent: null, indeterminate: true };
  }
  if (p.stage === 'finished') {
    const label = p.source ? `已从 ${p.source} 下载完成` : '下载完成';
    const metric = p.total && p.total > 0 ? `100% · ${formatBytes(p.total)}` : '100%';
    return { label, metric, percent: 100, indeterminate: false };
  }
  const from = p.source ? `从 ${p.source} ` : '';
  const label = p.message || `正在${from}下载${ver ? ` v${ver}` : ''}…`;
  if (p.total != null && p.total > 0) {
    const pct = p.percent ?? Math.min(100, Math.floor((p.downloaded * 100) / p.total));
    return {
      label,
      metric: `${pct}% · ${formatBytes(p.downloaded)} / ${formatBytes(p.total)}`,
      percent: pct,
      indeterminate: false,
    };
  }
  return {
    label,
    metric: p.downloaded > 0 ? `已下载 ${formatBytes(p.downloaded)}` : '',
    percent: null,
    indeterminate: true,
  };
}

let platform: ClientPlatform = 'web';
let notify: (msg: string) => void = () => {};
let downloadedVersion: string | null = null;
let lastApkUrl = '';
let autoTimer: number | null = null;
let checking = false;
let downloading = false;
let installing = false;
let lastError = '';
let downloadProgress: UpdateDownloadProgress | null = null;
let overlay: HTMLElement | null = null;
let statusEl: HTMLElement | null = null;
let sourceEl: HTMLElement | null = null;
let progressBoxEl: HTMLElement | null = null;
let progLabelEl: HTMLElement | null = null;
let progNumEl: HTMLElement | null = null;
let progBarEl: HTMLElement | null = null;
let progFillEl: HTMLElement | null = null;
let checkBtnEl: HTMLButtonElement | null = null;
let actionBtn: HTMLButtonElement | null = null;
let versionEl: HTMLElement | null = null;
const listeners = new Set<() => void>();

function hasTauri(): boolean {
  return typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== 'undefined';
}
function isAndroid(): boolean { return platform === 'android'; }
function esc(s: string): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
  ));
}
function msgOf(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') {
    const o = e as Record<string, unknown>;
    for (const k of ['message', 'msg', 'error']) {
      const v = o[k];
      if (typeof v === 'string' && v) return v;
    }
    try { return JSON.stringify(e); } catch { return String(e); }
  }
  return String(e);
}

function lastResult(): UpdateResult | null {
  try { return JSON.parse(localStorage.getItem(UPDATE_RESULT_KEY) ?? 'null') as UpdateResult | null; }
  catch { return null; }
}
function saveResult(r: UpdateResult | null): void {
  if (r) localStorage.setItem(UPDATE_RESULT_KEY, JSON.stringify(r));
  else localStorage.removeItem(UPDATE_RESULT_KEY);
  emitChange();
}
function emitChange(): void { for (const cb of listeners) cb(); }

export function onUpdateChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
export function updateBadge() {
  const r = lastResult();
  return {
    available: !!r?.available,
    ready: !!r?.available && downloadedVersion === r.version,
    version: r?.version ?? '',
  };
}

export function autoUpdateEnabled(): boolean {
  return !isLocal() && localStorage.getItem(AUTO_UPDATE_KEY) === 'on';
}
export function setAutoUpdate(on: boolean): void {
  if (isLocal()) return;
  localStorage.setItem(AUTO_UPDATE_KEY, on ? 'on' : 'off');
  syncAutoTimer();
  if (on) void checkUpdate();
}
function syncAutoTimer(): void {
  if (autoTimer !== null) { clearInterval(autoTimer); autoTimer = null; }
  if (hasTauri() && autoUpdateEnabled() && !isAndroid()) {
    autoTimer = window.setInterval(() => void checkUpdate(true), AUTO_INTERVAL_MS);
  }
}

export function initUpdater(p: ClientPlatform, notifier: (msg: string) => void): void {
  platform = p;
  notify = notifier;
  if (!hasTauri()) return;
  // 缓存里只是"上次检查看到什么"，先用已安装版本校正一次，
  // 免得面板长期挂着早就装上的版本
  void invalidateStale();
  if (!autoUpdateEnabled()) return;
  void checkUpdate(true);
  syncAutoTimer();
}

function versionNewer(a: string, b: string): boolean {
  const parse = (s: string) => s.replace(/^[vV]/, '').split('.').map((p) => parseInt(p, 10) || 0);
  const x = parse(a), y = parse(b);
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const l = x[i] ?? 0, r = y[i] ?? 0;
    if (l !== r) return l > r;
  }
  return false;
}

async function invalidateStale(): Promise<void> {
  const r = lastResult();
  if (!r?.available || !hasTauri()) return;
  try {
    const cur = await getVersion();
    if (!versionNewer(r.version, cur)) {
      downloadedVersion = null;
      saveResult({ ...r, available: false, message: `当前已是最新版本 v${cur}` });
    }
  } catch { /* 拿不到版本就保留原样 */ }
}

function renderUpdateUI(): void {
  const r = lastResult();
  const activeSource = (downloading && downloadProgress?.source) || r?.source || '';

  if (sourceEl) {
    const showSource = hasTauri() && !!activeSource && (downloading || !!r?.available);
    sourceEl.hidden = !showSource;
    if (showSource) {
      sourceEl.textContent = !downloading && !isAndroid() && downloadedVersion === r?.version
        ? `已从 ${activeSource} 下载`
        : `下载源：${activeSource}`;
    }
  }

  const progDesc = downloading && downloadProgress
    ? describeDownloadProgress(downloadProgress, r?.version ?? '')
    : null;

  if (progressBoxEl && progLabelEl && progNumEl && progBarEl && progFillEl) {
    progressBoxEl.hidden = !progDesc;
    if (progDesc) {
      progLabelEl.textContent = progDesc.label;
      progNumEl.textContent = progDesc.metric;
      progBarEl.classList.toggle('indeterminate', progDesc.indeterminate);
      progFillEl.style.width = progDesc.indeterminate ? '' : `${progDesc.percent ?? 0}%`;
    }
  }

  if (statusEl) {
    if (!hasTauri()) {
      statusEl.textContent = '检查更新只在客户端里可用';
    } else if (checking) {
      statusEl.textContent = '检查中…';
    } else if (installing) {
      statusEl.textContent = '正在安装更新，完成后将自动重启…';
    } else if (downloading && progDesc) {
      statusEl.textContent = activeSource
        ? `当前通道：${activeSource}（失败时将自动切换备用源）`
        : '正在准备下载通道…';
    } else if (lastError) {
      statusEl.textContent = lastError;
    } else if (!r) {
      statusEl.textContent = '尚未检查';
    } else if (!r.available) {
      statusEl.textContent = `上次检查 ${new Date(r.at).toLocaleString('zh-CN')}：${r.message || '已是最新'}`;
    } else if (!isAndroid() && downloadedVersion === r.version) {
      statusEl.textContent = `v${r.version} 已${r.source ? `从 ${r.source} ` : ''}下载，点「安装」开始安装`;
    } else {
      const lead = r.message || `发现新版本 v${r.version}`;
      statusEl.textContent = isAndroid() ? `${lead}，点「下载并安装」开始` : `${lead}，点「下载」开始`;
    }
  }

  if (checkBtnEl) {
    checkBtnEl.disabled = checking || downloading || installing;
  }

  if (actionBtn) {
    actionBtn.hidden = !hasTauri() || (!r?.available && !downloading && !installing);
    actionBtn.disabled = checking || downloading || installing;
    if (installing) {
      actionBtn.textContent = '安装中…';
    } else if (downloading) {
      actionBtn.textContent = progDesc?.percent != null ? `下载中 ${progDesc.percent}%` : '下载中…';
    } else if (r?.available) {
      actionBtn.textContent = !isAndroid() && downloadedVersion === r.version
        ? `安装 v${r.version}`
        : isAndroid() ? `下载并安装 v${r.version}` : `下载 v${r.version}`;
    }
  }
}

async function checkUpdate(quiet = false): Promise<void> {
  if (!hasTauri()) { if (!quiet) notify('检查更新只在客户端里能用'); return; }
  if (downloading || installing) return;
  checking = true;
  lastError = '';
  renderUpdateUI();
  try {
    const info = await invoke<UpdateInfo>('check_update');
    if (!info) return;
    lastApkUrl = info.apkUrl || '';
    const source = normalizeSource(info.downloadSource, info.source, isAndroid() ? info.apkUrl : info.sourceUrl);
    const prev = lastResult();
    if (!info.available || (prev && prev.version !== info.latestVersion)) downloadedVersion = null;
    saveResult({ at: Date.now(), available: info.available, version: info.latestVersion, message: info.message, source });
    if (!quiet) {
      const srcNote = source ? `（${source}）` : '';
      notify(info.available ? `发现新版本 v${info.latestVersion}${srcNote}，可在「关于」里下载` : (info.message || '当前已是最新版本'));
    }
  } catch (e) {
    lastError = '检查失败：' + msgOf(e);
    if (!quiet) notify('检查更新失败：' + msgOf(e));
  } finally {
    checking = false;
    renderUpdateUI();
  }
}

async function downloadApk(r: UpdateResult): Promise<void> {
  downloading = true;
  lastError = '';
  downloadProgress = {
    stage: 'resolving',
    source: r.source ?? '',
    version: r.version,
    downloaded: 0,
    total: null,
    percent: null,
    message: '正在确认下载地址…',
  };
  renderUpdateUI();
  // 上次检查拿到的地址可能已经失效（Gitee 会清理旧版本附件），
  // 所以下载前必须重新问一次最新版，不能拿着缓存地址直接点
  try {
    let ver = r.version;
    let source = r.source ?? '';
    let checked = false;
    try {
      const info = await invoke<UpdateInfo>('check_update');
      checked = true;
      lastApkUrl = info.apkUrl || '';
      source = normalizeSource(info.downloadSource, info.source, lastApkUrl) || source;
      if (!info.available) {
        saveResult({ at: Date.now(), available: false, version: info.latestVersion, message: info.message });
        return;
      }
      if (info.latestVersion && (info.latestVersion !== ver || source !== (r.source ?? ''))) {
        ver = info.latestVersion;
        saveResult({ at: Date.now(), available: true, version: ver, message: info.message, source });
      }
    } catch {
      // 检查失败就退回上次的地址：断网重连时仍允许试一次
    }

    if (!lastApkUrl) {
      const msg = checked
        ? '清单里没有安卓安装包地址，请到发行页手动下载'
        : '下载地址已失效，请重新检查更新';
      lastError = msg;
      notify(msg);
      return;
    }
    source = source || sourceOfUrl(lastApkUrl);
    downloadProgress = {
      stage: 'downloading',
      source,
      version: ver,
      downloaded: 0,
      total: null,
      percent: null,
      message: source
        ? `正在从 ${source} 下载（进度请查看系统通知栏）…`
        : '开始下载，请在通知栏查看进度…',
    };
    renderUpdateUI();
    try {
      await invoke('plugin:apk-installer|download_and_install', {
        url: lastApkUrl,
        fileName: `desk-alarm_${ver.replace(/^v/, '')}_android-universal.apk`,
      });
      notify(`v${ver}${source ? `（${source}）` : ''} 下载完成，请在系统安装器中确认安装`);
    } catch (e) {
      const msg = msgOf(e);
      let text: string;
      if (msg.includes('NEED_INSTALL_PERMISSION')) {
        text = '请先允许「安装未知应用」后重试';
      } else if (/RECEIVER_EXPORTED|RECEIVER_NOT_EXPORTED/i.test(msg)) {
        // 旧版客户端自身缺导出标志，应用内更新救不了自己，只能手动覆盖一次
        text = '当前版本应用内更新不可用，请点上方发行页在浏览器中打开并手动下载同签名 APK 覆盖安装';
      } else if (/下载|超时|尚未完成|下载目录|http\/https/.test(msg)) {
        text = '下载失败：' + msg;
      } else {
        text = '更新失败：' + msg;
      }
      lastError = text;
      if (statusEl) statusEl.textContent = text;
      notify(text);
    }
  } finally {
    downloading = false;
    downloadProgress = null;
    renderUpdateUI();
  }
}

async function downloadDesktop(): Promise<void> {
  const initial = lastResult();
  downloading = true;
  lastError = '';
  downloadProgress = {
    stage: 'resolving',
    source: initial?.source ?? '',
    version: initial?.version ?? '',
    downloaded: 0,
    total: null,
    percent: null,
    message: '正在确认下载地址…',
  };
  renderUpdateUI();
  let unlisten: (() => void) | null = null;
  try {
    unlisten = await listen<UpdateDownloadProgress>(EV_UPDATE_PROGRESS, ({ payload }) => {
      if (!downloading) return;
      downloadProgress = payload;
      renderUpdateUI();
    });
  } catch { /* 非 Tauri 环境或监听失败不阻断下载 */ }

  try {
    const res = await invoke<DownloadResult | string>('download_update');
    const version = typeof res === 'string' ? res : res?.version;
    const dlSource = (typeof res === 'string' ? '' : res?.source) || downloadProgress?.source || initial?.source || '';
    if (!version) return;
    // 下载期间远端可能又发了新版，或者刚才是拿着旧版本号点的：
    // 重新对一次版本，别让面板写着 vX、装的却是 vY
    let newer = '';
    let newerSource = '';
    try {
      const info = await invoke<UpdateInfo>('check_update');
      if (info.latestVersion && versionNewer(info.latestVersion, version)) {
        newer = info.latestVersion;
        newerSource = normalizeSource(info.downloadSource, info.source, info.sourceUrl);
      }
    } catch { /* 检查失败不影响已经下好的包 */ }
    if (newer) {
      downloadedVersion = null;
      saveResult({ at: Date.now(), available: true, version: newer, message: `发现新版本 v${newer}`, source: newerSource });
      notify(`已下载 v${version}，但远端已更新到 v${newer}，请重新下载`);
    } else {
      downloadedVersion = version;
      const from = dlSource ? `从 ${dlSource} ` : '';
      saveResult({
        at: Date.now(),
        available: true,
        version,
        source: dlSource,
        message: `v${version} 已${from}下载，点「安装」开始安装`,
      });
      notify(`v${version} 已${from}下载完成，点「安装」开始安装`);
    }
  } catch (e) {
    const msg = msgOf(e);
    if (msg.includes('已是最新')) {
      const r = lastResult();
      if (r) saveResult({ ...r, available: false, message: msg });
    } else {
      lastError = '下载失败：' + msg;
    }
    notify('下载失败：' + msg);
  } finally {
    unlisten?.();
    downloading = false;
    downloadProgress = null;
    renderUpdateUI();
  }
}

async function installDesktop(): Promise<void> {
  const prev = lastResult();
  if (prev) saveResult({ ...prev, available: false });
  downloadedVersion = null;
  installing = true;
  lastError = '';
  renderUpdateUI();
  try {
    const done = await invoke<string>('install_update');
    notify(done || '更新已安装，重启后生效');
    await relaunch();
  } catch (e) {
    if (prev) saveResult(prev);
    lastError = '安装失败：' + msgOf(e);
    notify('安装失败：' + msgOf(e));
  } finally {
    installing = false;
    renderUpdateUI();
  }
}

async function onAction(): Promise<void> {
  if (downloading || installing || checking) return;
  const r = lastResult();
  if (!r?.available || !hasTauri()) return;
  if (isAndroid()) return void downloadApk(r);
  if (downloadedVersion === r.version) return void installDesktop();
  await downloadDesktop();
}

function onKey(e: KeyboardEvent): void { if (e.key === 'Escape') closeAbout(); }

function closeAbout(): void {
  if (!overlay) return;
  overlay.remove();
  overlay = null;
  statusEl = null;
  sourceEl = null;
  progressBoxEl = null;
  progLabelEl = null;
  progNumEl = null;
  progBarEl = null;
  progFillEl = null;
  checkBtnEl = null;
  actionBtn = null;
  versionEl = null;
  document.removeEventListener('keydown', onKey);
}

export function openAbout(): void {
  closeAbout();
  overlay = document.createElement('div');
  overlay.className = 'abt-mask';
  overlay.innerHTML = `
    <div class="abt-card" role="dialog" aria-modal="true" aria-label="关于 DeskAlarm">
      <div class="abt-head">
        <div class="abt-mark"><i></i></div>
        <div><b>关于 DeskAlarm</b><small id="abt-ver">版本 —</small></div>
        <button class="abt-x" id="abt-close" aria-label="关闭">×</button>
      </div>
      <div class="abt-body">
        <div class="abt-links">
          ${RELEASES.map((r) => `<a href="${r.url}" target="_blank" rel="noreferrer" data-url="${r.url}" title="在系统浏览器中打开">${esc(r.label)}</a>`).join('')}
        </div>
        <div class="abt-update">
          <div class="abt-sec-head">
            <div class="abt-sec-title">应用更新</div>
            <span class="abt-source" id="abt-source" hidden></span>
          </div>
          <div class="abt-status" id="abt-status">尚未检查</div>
          <div class="abt-progress" id="abt-progress" hidden>
            <div class="abt-prog-meta">
              <span id="abt-prog-label"></span>
              <span class="mono" id="abt-prog-num"></span>
            </div>
            <div class="abt-prog-bar" id="abt-prog-bar"><i id="abt-prog-fill"></i></div>
          </div>
          <div class="abt-acts">
            <button class="btn ghost" id="abt-check">检查更新</button>
            <button class="btn solid" id="abt-act" hidden></button>
          </div>
        </div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  versionEl = overlay.querySelector('#abt-ver')!;
  statusEl = overlay.querySelector('#abt-status')!;
  sourceEl = overlay.querySelector('#abt-source')!;
  progressBoxEl = overlay.querySelector('#abt-progress')!;
  progLabelEl = overlay.querySelector('#abt-prog-label')!;
  progNumEl = overlay.querySelector('#abt-prog-num')!;
  progBarEl = overlay.querySelector('#abt-prog-bar')!;
  progFillEl = overlay.querySelector('#abt-prog-fill')!;
  checkBtnEl = overlay.querySelector('#abt-check')!;
  actionBtn = overlay.querySelector('#abt-act')!;
  overlay.querySelector('#abt-close')!.addEventListener('click', closeAbout);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeAbout(); });
  overlay.querySelectorAll<HTMLAnchorElement>('a[data-url]').forEach((a) => {
    a.addEventListener('click', (e) => {
      if (hasTauri()) {
        e.preventDefault();
        void invoke('open_external', { url: a.dataset.url }).catch((err) => {
          if (statusEl) statusEl.textContent = '无法打开浏览器：' + msgOf(err);
        });
      }
    });
  });
  checkBtnEl.addEventListener('click', () => void checkUpdate());
  actionBtn.addEventListener('click', () => void onAction());
  document.addEventListener('keydown', onKey);

  if (hasTauri()) {
    void getVersion().then((v) => { if (versionEl) versionEl.textContent = `版本 v${v}`; })
      .catch(() => { if (versionEl) versionEl.textContent = '版本未知'; });
  }
  renderUpdateUI();
}

onUpdateChange(() => renderUpdateUI());
