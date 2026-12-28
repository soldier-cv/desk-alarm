import { describe, expect, it } from 'vitest';
import type { Pursuit } from '../../../shared/types';
import { delayLevel, delays } from './delays';

const DAY = 86_400_000;

function makePursuit(changes: Array<{ at?: number; from: number | null; to: number | null }>, over: Partial<Pursuit> = {}): Pursuit {
  return {
    id: 'p1',
    userId: 'u1',
    text: '测试事项',
    note: null,
    kind: 'text',
    url: null,
    path: null,
    project: null,
    strength: 'weak',
    importance: 1,
    dueAt: 100 * DAY,
    dueChanges: changes.map((c, i) => ({ at: c.at ?? (i + 1) * 1000, from: c.from, to: c.to })),
    startLead: 'due',
    recurrence: null,
    context: null,
    commitment: null,
    status: 'active',
    importanceSort: 0,
    version: 1,
    createdAt: 0,
    updatedAt: 0,
    completedAt: null,
    lastActivityAt: 0,
    progress: 0,
    stalenessMs: 0,
    weight: 0,
    steps: [],
    deviceIds: [],
    source: 'app',
    ...over,
  };
}

describe('延期等级与累计口径', () => {
  it('无延期或仅有提前改期时为 0 级', () => {
    expect(delayLevel(makePursuit([]))).toBe(0);
    expect(delayLevel(makePursuit([{ from: 10 * DAY, to: 8 * DAY }]))).toBe(0);
    expect(delayLevel(makePursuit([{ from: null, to: 10 * DAY }]))).toBe(0);
  });

  it('按延期次数 1..7 线性映射到 1..7 级并在 7 次封顶', () => {
    for (let n = 1; n <= 7; n++) {
      const changes = Array.from({ length: n }, (_, i) => ({ from: i * 1000, to: (i + 1) * 1000 }));
      expect(delayLevel(makePursuit(changes))).toBe(n);
    }
    const nine = Array.from({ length: 9 }, (_, i) => ({ from: i * 1000, to: (i + 1) * 1000 }));
    expect(delayLevel(makePursuit(nine))).toBe(7);
  });

  it('单次往后改期按累计天数渐变，在 49 天达到最重 7 级', () => {
    expect(delayLevel(makePursuit([{ from: 0, to: 7 * DAY }]))).toBe(1);
    expect(delayLevel(makePursuit([{ from: 0, to: 10 * DAY }]))).toBe(2);
    expect(delayLevel(makePursuit([{ from: 0, to: 25 * DAY }]))).toBe(4);
    expect(delayLevel(makePursuit([{ from: 0, to: 48 * DAY }]))).toBe(6);
    expect(delayLevel(makePursuit([{ from: 0, to: 49 * DAY }]))).toBe(7);
    expect(delayLevel(makePursuit([{ from: 0, to: 90 * DAY }]))).toBe(7);
  });

  it('次数与天数取较重者，提前改期不冲抵已累计延期', () => {
    const p = makePursuit([
      { from: 0, to: 30 * DAY },
      { from: 30 * DAY, to: 10 * DAY },
      { from: 10 * DAY, to: 29 * DAY },
    ]);
    expect(delays(p)).toMatchObject({ count: 2, duration: 49 * DAY });
    expect(delayLevel(p)).toBe(7);
  });
});
