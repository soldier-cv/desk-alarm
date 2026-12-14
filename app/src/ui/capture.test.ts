import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { emit, listeners } = vi.hoisted(() => ({
  emit: vi.fn(async (_event: string, _payload: { requestId: string }) => {}),
  listeners: new Map<string, (event: { payload?: unknown }) => void>(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  emit,
  listen: async (name: string, fn: (event: { payload?: unknown }) => void) => listeners.set(name, fn),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onFocusChanged() {} }) }));
vi.mock('../theme', () => ({ applyTheme() {}, loadTheme() {} }));

function element() {
  return Object.assign(new EventTarget(), {
    value: '', textContent: '', readOnly: false, disabled: false,
    classList: { toggle() {}, add() {}, remove() {} },
    focus() {}, select() {}, querySelectorAll: () => [],
  });
}

let q: ReturnType<typeof element>, go: ReturnType<typeof element>, preview: ReturnType<typeof element>;

const storage = new Map<string, string>();

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  emit.mockClear();
  listeners.clear();
  const nodes = new Map([['#q', q = element()], ['#q-go', go = element()], ['#parse', preview = element()]]);
  storage.clear();
  storage.set('deskalarm.mode', 'local');
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    querySelector: (key: string) => nodes.get(key) ?? element(),
  }));
  await import('./capture');
  q.value = '明天交稿';
  q.dispatchEvent(new Event('input'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function press(key: string) {
  document.dispatchEvent(Object.assign(new Event('keydown'), { key, altKey: key === 's' }));
}

function ack(index: number, ok: boolean) {
  const { requestId } = emit.mock.calls[index][1];
  listeners.get('capture:result')!({ payload: { requestId, ok } });
}

describe('快速记跨窗口保存', () => {
  it('回执前连击只发一次，隐藏窗口不丢稿，失败保留强弱与截止并允许重试', async () => {
    press('s');
    press('Enter');
    go.dispatchEvent(new Event('click'));
    press('Enter');
    press('s');
    press('Escape');
    listeners.get('capture:focus')!({});
    await vi.advanceTimersByTimeAsync(0);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(q.readOnly && go.disabled).toBe(true);
    expect(q.value).toBe('明天交稿');
    ack(0, false);
    expect(q.value).toBe('明天交稿');
    expect(q.readOnly || go.disabled).toBe(false);
    press('Enter');
    await vi.advanceTimersByTimeAsync(0);
    const first = emit.mock.calls[0][1];
    const second = emit.mock.calls[1][1];
    expect(first).toMatchObject({ text: '明天交稿', strength: 'strong', dueAt: expect.any(Number) });
    expect(second).toEqual({ ...first, requestId: expect.any(String) });
    expect(second.requestId).not.toBe(first.requestId);
    ack(0, true);
    expect(q.value).toBe('明天交稿');
    expect(q.readOnly).toBe(true);
    ack(1, true);
    expect(q.value).toBe('');
    expect(go.disabled).toBe(false);
  });

  it('主窗没有回执时解锁，不自动补发，迟到回执不能覆盖新稿', async () => {
    press('Enter');
    await vi.advanceTimersByTimeAsync(25_000);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(preview.textContent).toContain('先核对');
    expect(q.value).toBe('明天交稿');
    expect(q.readOnly || go.disabled).toBe(false);
    q.value = '下一条';
    q.dispatchEvent(new Event('input'));
    ack(0, true);
    expect(q.value).toBe('下一条');
  });

  it('切换模式、账号或服务器时清除旧稿，迟到的回执不影响新账号', async () => {
    press('Enter');
    await vi.advanceTimersByTimeAsync(0);
    storage.set('deskalarm.mode', 'online');
    const login = (userId: string, host = 'a.test') => {
      storage.set('deskalarm.config', JSON.stringify({ user: { id: userId }, baseUrl: 'https://' + host, token: 'test-secret' }));
    };
    login('a');
    window.dispatchEvent(new Event('storage'));
    expect(q.value).toBe('');
    expect(q.readOnly || go.disabled).toBe(false);
    q.value = '账号 A';
    ack(0, true);
    expect(q.value).toBe('账号 A');
    login('b');
    // 即使错过 storage 事件，发送之前也会重新核对。
    press('Enter');
    await vi.advanceTimersByTimeAsync(0);
    expect(q.value).toBe('');
    expect(emit).toHaveBeenCalledTimes(1);
    q.value = '账号 B';
    press('Enter');
    await vi.advanceTimersByTimeAsync(0);
    expect(emit.mock.calls[1][1]).toMatchObject({ owner: JSON.stringify(['https://a.test', 'b']) });
    expect(JSON.stringify(emit.mock.calls)).not.toContain('test-secret');
    login('b', 'b.test');
    listeners.get('capture:focus')!({});
    expect(q.value).toBe('');
  });

  it('事件发送异常后立即解除保存状态', async () => {
    emit.mockRejectedValueOnce(new Error('IPC'));
    go.dispatchEvent(new Event('click'));
    await vi.advanceTimersByTimeAsync(0);
    expect(q.value).toBe('明天交稿');
    expect(q.readOnly || go.disabled).toBe(false);
    expect(preview.textContent).toContain('草稿已保留');
  });
});
