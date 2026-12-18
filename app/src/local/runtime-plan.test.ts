import { afterEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

async function setup(android = true) {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 0, 5, 7, 20, 0));
  vi.stubGlobal('window', { setInterval });
  const doc = { hidden: false, addEventListener: vi.fn() };
  vi.stubGlobal('document', doc);
  const schedule = vi.fn().mockResolvedValue({ recovered: false });
  invoke.mockImplementation((cmd: string, args: unknown) => {
    if (cmd === 'plugin:push|schedule') return schedule(args);
    if (cmd === 'local_save' || cmd === 'local_load') return null;
    throw new Error(cmd);
  });
  const report = vi.fn();
  const status = vi.fn();
  const runtime = await import('./runtime');
  await runtime.loadLocal(android, report);
  const deliver = vi.fn();
  runtime.startLocal(deliver, status);
  const flush = () => vi.advanceTimersByTimeAsync(0);
  await flush();
  const save = () => runtime.localRequest('/pursuits', {
    method: 'POST',
    body: JSON.stringify({ text: '出门', dueAt: Date.now() + 3600000, strength: 'strong' }),
  });
  return { schedule, report, status, save, doc, flush, runtime, deliver };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  invoke.mockReset();
});

describe('Android 本地闹钟排程', () => {
  it('排程失败不撤销保存，5 秒、30 秒后重试，恢复时撤下警告', async () => {
    const { schedule, report, status, save, runtime } = await setup();
    schedule.mockClear().mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error());
    await save();
    expect(await runtime.localRequest('/pursuits', {})).toMatchObject({ pursuits: [{ text: '出门' }] });
    expect(status).toHaveBeenCalledExactlyOnceWith(true);
    await vi.advanceTimersByTimeAsync(4999);
    expect(schedule).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30000);
    expect(schedule).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(schedule).toHaveBeenCalledTimes(3);
    expect(schedule.mock.calls[2][0].plan).toContain('出门');
    expect(status.mock.calls).toEqual([[true], [false]]);
    await vi.advanceTimersByTimeAsync(60000);
    expect(schedule).toHaveBeenCalledTimes(3);
  });

  it('后台不重试；返回前台立即重排，提示先前的后台失败', async () => {
    const { schedule, report, status, save, doc, flush } = await setup();
    schedule.mockClear().mockRejectedValueOnce(new Error()).mockResolvedValueOnce({ recovered: true });
    await save();
    doc.hidden = true;
    await vi.advanceTimersByTimeAsync(6000);
    expect(schedule).toHaveBeenCalledTimes(1);
    doc.hidden = false;
    doc.addEventListener.mock.calls[0][1]();
    await flush();
    expect(schedule).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenLastCalledWith(false);
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining('已重新安排'));
  });

  it('成功降级无需错误提示', async () => {
    const { status, report, save } = await setup();
    await save();
    expect(status).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it('桌面本地模式不调用 Android 插件', async () => {
    const { schedule, save } = await setup(false);
    await save();
    expect(schedule).not.toHaveBeenCalled();
  });
});

it('桌面主窗隐藏时，到点仍投递一次强提醒', async () => {
  const { doc, runtime, deliver } = await setup(false);
  doc.hidden = true;
  await runtime.localRequest('/pursuits', {
    method: 'POST',
    body: JSON.stringify({ text: '托盘提醒', dueAt: Date.now() + 3000, strength: 'strong' }),
  });
  deliver.mockClear();
  await vi.advanceTimersByTimeAsync(2000);
  expect(deliver).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3000);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(deliver.mock.calls[0][0]).toMatchObject({
    t: 'pursuit.nudge', level: 4, channel: 'takeover',
  });
});
