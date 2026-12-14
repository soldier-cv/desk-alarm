import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pursuit } from '../../../shared/types';
import { NativeTakeover, type TakeoverTicket } from './native-takeover';

const a = { id: 'A', session: 'a1' };
const b = { id: 'B', session: 'b1' };
const item = (id: string) => ({ id, dueAt: 10, strength: 'strong', status: 'active' } as Pursuit);
function setup(...tickets: TakeoverTicket[]) {
  const show = vi.fn();
  const finish = vi.fn();
  const load = vi.fn(async () => [item('B'), item('A')]);
  const router = new NativeTakeover(async () => tickets.shift() ?? null, load, show, finish, () => 10);
  return { router, load, show, finish };
}
afterEach(() => { vi.useRealTimers(); });

describe('Android 原生接管', () => {
  it('点击 A 只打开 A；重复 focus 取空不会结束正在处理的会话', async () => {
    const { router, show, finish } = setup(a);
    await Promise.all([router.consume(), router.consume()]);
    expect(show).toHaveBeenCalledExactlyOnceWith(item('A'));
    expect(finish).not.toHaveBeenCalled();
    router.drained();
    expect(finish).toHaveBeenCalledExactlyOnceWith(a.session);
  });
  it('先点 A 后点 B，A 的慢响应不能顶掉 B 或结束 B 的会话', async () => {
    const { router, load, show, finish } = setup(a, b);
    let resolve!: (value: Pursuit[]) => void;
    load.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    await router.consume();
    await router.consume();
    resolve([item('A')]);
    await Promise.resolve();
    expect(show).toHaveBeenCalledExactlyOnceWith(item('B'));
    expect(finish).not.toHaveBeenCalled();
    router.drained();
    expect(finish).toHaveBeenCalledExactlyOnceWith(b.session);
  });
  it('A 清空时 B 已到但尚在校验，不应误清 B', async () => {
    const { router, load, show, finish } = setup(a, b);
    await router.consume();
    let resolve!: (value: Pursuit[]) => void;
    load.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    await router.consume();
    router.discard(a.id);
    router.drained();
    expect(finish).not.toHaveBeenCalled();
    resolve([item('B')]);
    await Promise.resolve();
    expect(show).toHaveBeenLastCalledWith(item('B'));
  });
  it.each([null, { status: 'done' }, { strength: 'weak' }, { dueAt: null }, { dueAt: 11 }] as (Partial<Pursuit> | null)[])(
    '失效条目直接归还亮屏：%j', async (patch) => {
      const { router, load, show, finish } = setup(a);
      load.mockResolvedValueOnce(patch ? [{ ...item('A'), ...patch }] : []);
      await router.consume();
      expect(show).not.toHaveBeenCalled();
      expect(finish).toHaveBeenCalledExactlyOnceWith(a.session);
    },
  );
  it('请求中收到其他设备操作，迟到响应不能重新入队', async () => {
    const { router, load, show, finish } = setup(a);
    let resolve!: (value: Pursuit[]) => void;
    load.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    await router.consume();
    router.discard(a.id);
    resolve([item('A')]);
    await Promise.resolve();
    expect(show).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledExactlyOnceWith(a.session);
  });
  it('网络卡住仍能释放对应会话', async () => {
    vi.useFakeTimers();
    const { router, load, finish } = setup(a);
    load.mockReturnValueOnce(new Promise(() => {}));
    await router.consume();
    await vi.advanceTimersByTimeAsync(10000);
    expect(finish).toHaveBeenCalledExactlyOnceWith(a.session);
  });
});
