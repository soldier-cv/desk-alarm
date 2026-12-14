import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { emit, openStepsDialog, openDateTimePicker, listeners } = vi.hoisted(() => ({
  emit: vi.fn(),
  openStepsDialog: vi.fn(),
  openDateTimePicker: vi.fn(),
  listeners: new Map<string, (event: unknown) => void>(),
}));
vi.mock('@tauri-apps/api/event', () => ({
  emit, listen: (name: string, fn: (event: unknown) => void) => listeners.set(name, fn),
}));
vi.mock('../widgets', () => ({ openStepsDialog, openDateTimePicker }));
vi.mock('../theme', () => ({ applyTheme: vi.fn(), loadTheme: vi.fn() }));
vi.mock('../api', () => ({ serverNow: () => Date.now(), hhmm: vi.fn(), dayLabel: vi.fn(), lateBy: vi.fn() }));

function show(id: string, version: number) {
  const items = [{ id, version, text: id, steps: [], deviceIds: [], dueAt: Date.now() }];
  listeners.get('takeover:show')!({ payload: { items, index: 0 } });
}

function click(act: string, detail = 1) {
  const button = { dataset: { act, minutes: '30' } };
  listeners.get('click')!({ target: { closest: () => button }, detail });
}

describe('桌面强提醒事件', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubGlobal('window', { addEventListener: vi.fn(), setInterval: vi.fn() });
    const el = { querySelector: () => null, classList: { add: vi.fn(), remove: vi.fn() }, setAttribute: vi.fn() };
    vi.stubGlobal('document', {
      body: {}, documentElement: {},
      querySelector: (selector: string) => selector.startsWith('#tk') ? el : null,
      addEventListener: (name: string, fn: (event: unknown) => void) => listeners.set(name, fn),
    });
    await import('./takeover');
    emit.mockClear();
    show('A', 1);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    listeners.clear();
  });

  it('按钮焦点 Enter 不额外完成整项；无焦点长按只完成一条', () => {
    const key = listeners.get('keydown')!;
    const preventDefault = vi.fn();
    key({ target: {}, key: 'Enter', preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    key({ target: document.body, key: 'Enter', preventDefault });
    show('B', 1);
    vi.advanceTimersByTime(1000);
    key({ target: document.body, key: 'Enter', repeat: true, preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledExactlyOnceWith('takeover:action', { action: 'done', pursuitId: 'A', version: 1 });
  });

  it('队列重绘后的第二次点击不会完成下一条', () => {
    click('done');
    show('B', 1);
    click('done');
    click('done', 2);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('相对延期从实际点击时起算，保留原始版本', () => {
    vi.advanceTimersByTime(40 * 60_000);
    click('later');
    expect(emit).toHaveBeenCalledExactlyOnceWith('takeover:action', {
      action: 'later', pursuitId: 'A', version: 1, to: Date.now() + 30 * 60_000,
    });
  });

  it('拆小步骤后切换到另一条，即使旧编辑回调迟到也不提交', async () => {
    let finish!: (edits: { text: string }[]) => void;
    openStepsDialog.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    click('smaller');
    show('B', 1);
    finish([{ text: '仅属于 A' }]);
    await Promise.resolve();
    expect(emit).not.toHaveBeenCalled();
  });

  it('自定义延期不写入同一条的新版本', () => {
    click('later-custom');
    const { onPick } = openDateTimePicker.mock.calls[0][0];
    show('A', 2);
    onPick(Date.now() + 60_000);
    expect(emit).not.toHaveBeenCalled();
  });
});
