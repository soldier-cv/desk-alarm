import { describe, expect, it, vi } from 'vitest';
import { delays, weekly } from './delays';
import { alarmPlan, nextCheck, tick } from './engine';
import { Conflict, create, empty, expand, followUp, mutate, query, validated } from './model';

const min = 60000;
const now = new Date(2026, 0, 31, 10).getTime();
function setup() {
  const s = empty();
  const p = create(s, { text: '项目', strength: 'strong', dueAt: now, steps: ['一', '二'] }, now);
  return { s, p };
}
describe('SQLite 本地引擎', () => {
  it('按复催档位去重，恢复时强提醒可补弹但不重复记账', () => {
    const { s } = setup();
    for (const n of [0, 15, 60, 180, 300]) {
      expect(tick(s, now + n * min).messages.filter((x) => x.t === 'pursuit.nudge')).toHaveLength(1);
      expect(tick(s, now + n * min + 1).changed).toBe(false);
    }
    const restored = validated(JSON.parse(JSON.stringify(s)));
    expect(tick(restored, now + 301 * min, true).messages[0]).toMatchObject({
      t: 'welcome',
      overdue: [{ text: '项目' }],
    });
    expect(restored.nudges).toHaveLength(5);
    expect(tick(restored, now + 302 * min).changed).toBe(false);
  });
  it('静音过夜，月末钳位与原生时刻一致', () => {
    const { s, p } = setup();
    p.recurrence = { freq: 'monthly', byMonthday: 31 };
    p.dueAt = now - 10 * 60 * min;
    const start = p.dueAt;
    expect(tick(s, start).messages).toEqual([]);
    expect(p.dueAt).toBe(start);
    const times = alarmPlan(s, start)[0].times;
    expect(times[0]).toBe(start + 7 * 60 * min);
    tick(s, times[0]);
    expect(p.dueAt).toBe(new Date(2026, 1, 28, 0).getTime());
    expect(times[1]).toBe(new Date(2026, 1, 28, 7).getTime());
    expect(alarmPlan(s, times[0])[0].times[0]).toBe(times[1]);
  });
  it('唤醒迟到不改变下次提醒的时分秒，跨多期也只补一次', () => {
    const { s, p } = setup();
    p.recurrence = { freq: 'daily' };
    p.dueAt = now + 12345;
    const wake = new Date(2026, 1, 3, 9, 31).getTime();
    const next = new Date(2026, 1, 3, 10, 0, 12, 345).getTime();
    expect(alarmPlan(s, wake)[0].times.slice(0, 2)).toEqual([wake, next]);
    expect(tick(s, wake, true).messages[0]).toMatchObject({
      t: 'welcome', overdue: [{ id: p.id, dueAt: now + 12345 }],
    });
    expect(p.dueAt).toBe(next);
    expect(tick(s, wake + 1).messages).toEqual([]);
    expect(s.nudges).toHaveLength(1);
    expect(tick(s, next + 900).messages[0]).toMatchObject({ t: 'pursuit.nudge', pursuit: { dueAt: next } });
    expect(p.dueAt).toBe(new Date(2026, 1, 4, 10, 0, 12, 345).getTime());
    followUp(s, p, { action: 'done', version: p.version }, next + 1000);
    expect(alarmPlan(s, next + 1000)).toEqual([]);
  });
  it('静音跨日补发后，今天的原定时间不变', () => {
    const { s, p } = setup();
    p.recurrence = { freq: 'daily' };
    p.dueAt = new Date(2026, 0, 30, 23, 45).getTime();
    const morning = new Date(2026, 0, 31, 7).getTime();
    tick(s, morning);
    expect(p.dueAt).toBe(new Date(2026, 0, 31, 23, 45).getTime());
    expect(alarmPlan(s, morning)[0].times[0]).toBe(new Date(2026, 1, 1, 7).getTime());
  });
  it('截止和复催不会被空闲时的分钟扫描延后', () => {
    const { s, p } = setup();
    p.dueAt = now + 12345;
    expect(nextCheck(s, now)).toBe(p.dueAt);
    expect(nextCheck(s, now + 15 * min)).toBe(p.dueAt + 15 * min);
    p.strength = 'weak';
    expect(nextCheck(s, now + 30 * min)).toBe(p.dueAt + 30 * min);
  });
  it('单条弱提醒只补一次，三小时后按用户汇总', () => {
    const { s, p } = setup();
    p.strength = 'weak';
    create(s, { text: '第二条', dueAt: now }, now);
    for (const n of [0, 30])
      expect(tick(s, now + n * min).messages.filter((x) => x.t === 'pursuit.nudge')).toHaveLength(2);
    expect(tick(s, now + 180 * min).messages).toMatchObject([{ t: 'pursuit.overdue_digest', count: 2 }]);
    expect(tick(s, now + 181 * min).changed).toBe(false);
  });
  it('静音期间到点的周期弱提醒在早晨汇总，保留原截止时间', () => {
    const { s, p } = setup();
    p.strength = 'weak';
    p.recurrence = { freq: 'daily' };
    p.dueAt = now - 10 * 60 * min;
    const start = p.dueAt;
    const morning = start + 7 * 60 * min;
    expect(alarmPlan(s, start).find((x) => x.id === 'digest')?.times[0]).toBe(morning);
    expect(tick(s, morning).messages[0]).toMatchObject({ t: 'pursuit.overdue_digest', oldestDueAt: start });
    expect(p.dueAt).toBeGreaterThan(morning);
  });
  it('安卓多条弱提醒在同一汇总时段只排一条通知', () => {
    const { s, p } = setup();
    p.strength = 'weak';
    create(s, { text: '五分钟后', dueAt: now + 5 * min }, now);
    const times = alarmPlan(s, now).find((x) => x.id === 'digest')!.times;
    expect(times[0]).toBe(now + 180 * min);
    expect(times[1]).toBeGreaterThan(now + 185 * min);
  });
  it('安卓排程不重复已触发档，跟进撤销旧闹钟', () => {
    const { s, p } = setup();
    tick(s, now);
    expect(alarmPlan(s, now)[0].times.slice(0, 4)).toEqual([15, 60, 180, 300].map((x) => now + x * min));
    followUp(s, p, { action: 'later', version: 1, to: now + 10 * min }, now);
    expect(alarmPlan(s, now)[0].times[0]).toBe(now + 10 * min);
    followUp(s, p, { action: 'done', version: 2 }, now);
    expect(alarmPlan(s, now)).toEqual([]);
    expect(s.nudges[0].pending).toBe(false);
    expect(expand(s, p, now).progress).toBe(1);
  });
  it('过期自动归档，周计划只记一次', () => {
    const { s, p } = setup();
    create(s, { text: '周计划', dueAt: now + min }, now);
    expect(tick(s, now).messages.some((x) => x.t === 'pursuit.weekly_plan')).toBe(true);
    expect(tick(s, now + 1).messages).toEqual([]);
    tick(s, now + 31 * 86400000);
    expect(p.status).toBe('archived');
    expect(s.followups[0].action).toBe('archive');
  });
  it('修改、拆小、克隆和删除检查版本与引用完整性', () => {
    const { s, p } = setup();
    const path = '/pursuits/' + p.id;
    mutate(s, path, 'PATCH', { version: 1, text: '修订' }, now);
    expect(() => mutate(s, path, 'PATCH', { version: 1, text: '旧' }, now)).toThrow(Conflict);
    mutate(
      s,
      path + '/followup',
      'POST',
      { version: 2, action: 'smaller', stepEdits: [{ id: s.steps[0].id, text: '新' }, { text: '增' }] },
      now,
    );
    expect(s.steps.map((x) => x.text)).toEqual(['新', '增']);
    expect(query(s, path + '/followups', now)).toMatchObject({ followups: [{ action: 'smaller' }] });
    mutate(s, path + '/clone', 'POST', null, now);
    expect(s.pursuits[1].dueAt).toBeNull();
    mutate(s, path, 'DELETE', null, now);
    expect(validated(s).steps).toHaveLength(2);
    expect(() => validated({ ...s, pursuits: [] })).toThrow();
    expect(() => validated({ ...s, pursuits: [...s.pursuits, ...s.pursuits] })).toThrow();
  });
  it('本地 PATCH 的 importance:3 应映射为强提醒而非弱提醒', () => {
    const { s, p } = setup();
    const path = '/pursuits/' + p.id;
    mutate(s, path, 'PATCH', { version: 1, strength: 'weak' }, now);
    expect(p.strength).toBe('weak');
    mutate(s, path, 'PATCH', { version: 2, importance: 3 }, now);
    expect(p.strength).toBe('strong');
  });
});

const ipc = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc }));
it('本地 API 无网络访问，写失败不污染内存，在线凭据独立保留', async () => {
  const storage = new Map([
    ['deskalarm.mode', 'local'],
    ['deskalarm.config', JSON.stringify({ baseUrl: 'https://example.test', token: 'online' })],
  ]);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k),
    setItem: (k: string, v: string) => storage.set(k, v),
  });
  const network = vi.fn();
  vi.stubGlobal('fetch', network);
  try {
    const { api, loadConfig, saveConfig, probeServer } = await import('../api');
    const { loadLocal } = await import('./runtime');
    ipc.mockResolvedValueOnce(null);
    await loadLocal(false, vi.fn());
    saveConfig({ serverSkewMs: 0 });
    expect(loadConfig().token).toBe('');
    await probeServer('example.test');
    ipc.mockRejectedValueOnce(new Error('存储失败'));
    await expect(api.create({ text: '失败' })).rejects.toThrow('存储失败');
    await Promise.all([api.create({ text: '甲' }), api.create({ text: '乙' })]);
    expect((await api.allPursuits()).map((x) => x.text)).toEqual(['甲', '乙']);
    expect(ipc.mock.calls.slice(-2).map((x) => x[1].state.revision)).toEqual([0, 1]);
    expect(network).not.toHaveBeenCalled();
    storage.set('deskalarm.mode', 'online');
    expect(loadConfig().token).toBe('online');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('导入先校验再确认，取消不写入，确认后使用目标库修订号', async () => {
  const { loadLocal, backup, restore } = await import('./runtime');
  const reload = vi.fn();
  vi.stubGlobal('location', { reload });
  try {
    ipc.mockClear().mockResolvedValueOnce({ ...empty(), revision: 7 });
    await loadLocal(false, vi.fn());
    ipc.mockResolvedValueOnce('');
    expect(await backup()).toBe(true);
    const file = JSON.parse(ipc.mock.calls[1][1].data);
    expect(file).toMatchObject({ format: 'deskalarm.local', version: 1 });
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    ipc.mockResolvedValueOnce(JSON.stringify({ ...file, version: 9 }));
    await expect(restore(confirm)).rejects.toThrow('版本');
    expect(confirm).not.toHaveBeenCalled();
    ipc.mockResolvedValueOnce(JSON.stringify(file));
    await restore(confirm);
    expect(confirm).toHaveBeenCalledWith(0, 1);
    expect(ipc.mock.calls.some(([name]) => name === 'local_save')).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    ipc.mockResolvedValueOnce(JSON.stringify(file));
    await restore(confirm);
    expect(ipc).toHaveBeenCalledWith('local_save', { state: { ...empty(), revision: 7 } });
    expect(ipc).toHaveBeenCalledWith('hide_takeover');
    expect(ipc).toHaveBeenCalledWith('hide_capture');
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('本地延期复盘', () => {
  it('直接改期、延期累计，提前不抵扣，拆小保留原计划', () => {
    const { s, p } = setup();
    const path = '/pursuits/' + p.id;
    const move = (dueAt: number) => mutate(s, path, 'PATCH', { version: p.version, dueAt }, now);
    move(now + min);
    move(now);
    followUp(s, p, { version: p.version, action: 'later', to: now + 3 * min, note: '等待反馈' }, now);
    followUp(s, p, { version: p.version, action: 'smaller', steps: ['补充'] }, now);
    expect(p.dueAt).toBe(now + 3 * min);
    const snapshot = validated(JSON.parse(JSON.stringify(s)));
    expect(snapshot.pursuits[0].dueChanges?.at(-1)?.reason).toBe('等待反馈');
    const current = () => expand(s, p, now);
    expect(delays(current())).toEqual({ count: 2, duration: 4 * min, stalled: true });
    expect(weekly([current()], now).repeated).toHaveLength(1);
    mutate(s, '/steps/' + s.steps[0].id, 'PATCH', { state: 'done' }, now + 1);
    expect(delays(current()).stalled).toBe(false);
    followUp(s, p, { version: p.version, action: 'done' }, now + min);
    expect(weekly([current()], now + min)).toMatchObject({ rate: '0%', late: 1, postponed: 1, repeated: [] });
  });
  it('改名与步骤改字只写审计日志，不刷新活跃度、不进入延期历史', () => {
    const { s, p } = setup();
    const baseActivity = p.lastActivityAt;
    const baseProgressed = p.progressedAt;
    const oldText = p.text;
    mutate(s, '/pursuits/' + p.id, 'PATCH', {
      version: p.version, text: '改名后的项目', project: '新项目', note: '补充备注',
    }, now + 5000);
    expect(p.lastActivityAt).toBe(baseActivity);
    expect(p.progressedAt).toBe(baseProgressed);
    expect(p.dueChanges ?? []).toHaveLength(0);
    expect(s.followups.filter((f) => f.pursuitId === p.id)).toHaveLength(0);
    const auditLogs = () => (query(s, '/pursuits/' + p.id + '/audit', now + 5000) as {
      logs: Array<{ field: string; fromValue: string | null; toValue: string | null }>;
    }).logs;
    const logs = auditLogs();
    expect(logs.find((l) => l.field === 'text')).toMatchObject({ fromValue: oldText, toValue: '改名后的项目' });
    expect(logs.find((l) => l.field === 'project')).toMatchObject({ fromValue: null, toValue: '新项目' });
    expect(logs.find((l) => l.field === 'note')).toMatchObject({ fromValue: null, toValue: '补充备注' });

    const st = s.steps[0];
    const oldStepText = st.text;
    const stepActivity = p.lastActivityAt;
    mutate(s, '/steps/' + st.id, 'PATCH', { text: '改过的步骤名' }, now + 6000);
    expect(p.lastActivityAt).toBe(stepActivity);
    expect(p.progressedAt).toBe(baseProgressed);
    const stepLog = auditLogs().find((l) => l.field === 'step_text');
    expect(stepLog).toMatchObject({ fromValue: oldStepText, toValue: '改过的步骤名' });

    mutate(s, '/steps/' + st.id, 'PATCH', { state: 'done' }, now + 7000);
    expect(p.lastActivityAt).toBe(now + 7000);
    expect(p.progressedAt).toBe(now + 7000);
  });

  it('直接改期刷新活跃并计入延期，提前不改原计划', () => {
    const { s, p } = setup();
    const path = '/pursuits/' + p.id;
    mutate(s, path, 'PATCH', { version: p.version, dueAt: now + 2 * min }, now + 1000);
    expect(p.lastActivityAt).toBe(now + 1000);
    expect(p.dueChanges).toHaveLength(1);
    expect(delays(expand(s, p, now + 1000))).toMatchObject({ count: 1, duration: 2 * min });
    mutate(s, path, 'PATCH', { version: p.version, dueAt: now + min }, now + 2000);
    expect(delays(expand(s, p, now + 2000))).toEqual({ count: 1, duration: 2 * min, stalled: true });
  });

  it('重复换期不累计延期，结束系列不按下期截止计算准时率', () => {
    const { s, p } = setup();
    p.recurrence = { freq: 'daily' };
    followUp(s, p, { version: p.version, action: 'later', to: now + min }, now);
    tick(s, now + min);
    expect(p.originalDue).toBe(p.dueAt);
    expect(delays(expand(s, p, now)).count).toBe(0);
    followUp(s, p, { version: p.version, action: 'done' }, now + min);
    const current = expand(s, p, now);
    expect(weekly([current], now + min)).toMatchObject({ rate: '—', recurring: 1, unknown: 0 });
    delete p.originalDue;
    const old = validated(s);
    expect(weekly([expand(old, old.pursuits[0], now)], now + min)).toMatchObject({ rate: '—', recurring: 1, unknown: 0 });
  });
});
