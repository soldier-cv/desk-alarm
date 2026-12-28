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
vi.mock('../api', () => ({
  serverNow: () => Date.now(), hhmm: vi.fn(), dayLabel: vi.fn(), lateBy: vi.fn(),
  isCheckinPursuit: (p?: { recurrence?: { freq?: string } | null }) => p?.recurrence?.freq === 'interval',
  checkinCountToday: (p?: { checkinState?: { count?: number } | null }) => p?.checkinState?.count ?? 0,
}));

function show(id: string, version: number, recurrence: { freq: string; dailyGoal?: number } | boolean | null = false) {
  const rec = recurrence === true ? { freq: 'daily' } : recurrence === false ? null : recurrence;
  const items = [{ id, version, text: id, recurrence: rec, steps: [], deviceIds: [], dueAt: Date.now() }];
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
    const makeEl = () => ({ innerHTML: '', querySelector: () => null, classList: { add: vi.fn(), remove: vi.fn() }, setAttribute: vi.fn() });
    const el = makeEl();
    const actions = makeEl();
    const track = makeEl();
    vi.stubGlobal('document', {
      body: {}, documentElement: {},
      querySelector: (selector: string) =>
        selector === '#tk-acts' ? actions
          : selector === '#tk-warn-track' ? track
            : selector.startsWith('#tk') ? el : null,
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

  function press(key: string, focused = false, repeat = false) {
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    const target = { closest: () => focused ? {} : null };
    listeners.get('keydown')!({ target, key, repeat, preventDefault, stopPropagation });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopPropagation).toHaveBeenCalledOnce();
  }

  it('回车、长按或按钮上的空格不会处理任何提醒', () => {
    expect(document.querySelector('#tk-acts')!.innerHTML).not.toContain('Enter');
    press('Enter');
    press('Enter', true);
    press(' ', true);
    show('B', 1);
    press('Enter', true, true);
    for (const action of ['done', 'checkin', 'archive', 'later', 'step', 'next', 'smaller', 'later-custom']) {
      click(action, 0);
    }
    expect(emit).not.toHaveBeenCalled();
    expect(openStepsDialog).not.toHaveBeenCalled();
    expect(openDateTimePicker).not.toHaveBeenCalled();
    click('done');
    expect(emit).toHaveBeenCalledExactlyOnceWith('takeover:action', { action: 'done', pursuitId: 'B', version: 1 });
  });

  it('无焦点回车不会停止重复事项，明确点击按钮仍可结束系列', () => {
    show('daily', 2, true);
    expect(document.querySelector('#tk-acts')!.innerHTML).toContain('完成并停止重复');
    press('Enter');
    expect(emit).not.toHaveBeenCalled();
    click('done');
    expect(emit).toHaveBeenCalledExactlyOnceWith('takeover:action', { action: 'done', pursuitId: 'daily', version: 2 });
  });

  it('间隔打卡只可点击签到', () => {
    show('water', 3, { freq: 'interval', dailyGoal: 8 });
    expect(document.querySelector('#tk-acts')!.innerHTML).toContain('签到 · 开始下一轮');
    expect(document.querySelector('#tk-acts')!.innerHTML).not.toContain('Enter');
    press('Enter');
    expect(emit).not.toHaveBeenCalled();
    click('checkin');
    expect(emit).toHaveBeenCalledExactlyOnceWith('takeover:action', { action: 'checkin', pursuitId: 'water', version: 3 });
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

  it('隐藏接管窗口时清理警示条、抖动状态与计时器', () => {
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    const track = document.querySelector('#tk-warn-track')!;
    const root = document.querySelector('#tk')!;
    expect(track.innerHTML).toContain('tk-warn-run');
    listeners.get('takeover:close-blocked')!({});
    expect(root.classList.add).toHaveBeenCalledWith('shake');
    listeners.get('takeover:hidden')!({});
    expect(track.innerHTML).toBe('');
    expect(root.classList.remove).toHaveBeenCalledWith('shake');
    expect(root.classList.remove).toHaveBeenCalledWith('entering');
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });
});
