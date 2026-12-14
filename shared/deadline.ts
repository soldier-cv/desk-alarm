import type { Pursuit } from './types.js';

export type PlanHistory = Pick<Pursuit, 'originalDue' | 'dueChanges' | 'cycleStart'>;

export function changedPlan(plan: PlanHistory, from: number | null, to: number | null, at: number, reason?: string): PlanHistory {
  const { originalDue, cycleStart, dueChanges = [] } = plan;
  return {
    originalDue: originalDue === null ? to : originalDue,
    cycleStart,
    dueChanges: from === to ? dueChanges : [...dueChanges, { at, from, to, reason }],
  };
}
