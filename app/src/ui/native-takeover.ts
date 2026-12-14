import type { Pursuit } from '../../../shared/types';

export type TakeoverTicket = { id: string; session: string };

export function canTakeOver(p: Pursuit, now: number): boolean {
  return p.status === 'active' && p.strength === 'strong' && p.dueAt !== null && p.dueAt <= now;
}

export class NativeTakeover {
  private loading: TakeoverTicket | null = null;
  private displayed: TakeoverTicket | null = null;
  private reads = Promise.resolve();

  constructor(
    private read: () => Promise<TakeoverTicket | null>,
    private load: () => Promise<Pursuit[]>,
    private show: (p: Pursuit) => void,
    private finish: (session: string) => void,
    private now: () => number,
  ) {}

  consume() {
    // focus、visibilitychange 和新 Intent 可同时到达。只串行取票，慢请求不能挡住新点击。
    this.reads = this.reads.then(async () => {
      const ticket = await this.read();
      if (ticket?.id && ticket.session) void this.open(ticket);
    }).catch(() => {});
    return this.reads;
  }

  private async open(ticket: TakeoverTicket) {
    this.loading = ticket;
    this.displayed = null;
    const timer = setTimeout(() => this.release(ticket), 10000);
    try {
      const list = await this.load();
      if (this.loading !== ticket) return;
      const p = list.find((item) => item.id === ticket.id);
      if (!p || !canTakeOver(p, this.now())) return;
      this.show(p);
      this.displayed = ticket;
      this.loading = null;
    } catch { /* 网络暂断时由 WS welcome 补发 */ }
    finally {
      clearTimeout(timer);
      this.release(ticket);
    }
  }

  private release(ticket: TakeoverTicket) {
    if (this.loading !== ticket) return;
    this.loading = null;
    this.finish(ticket.session);
  }

  discard(id: string) {
    if (this.loading?.id === id) this.release(this.loading);
  }

  drained() {
    if (this.displayed) this.finish(this.displayed.session);
    this.displayed = null;
  }
}
