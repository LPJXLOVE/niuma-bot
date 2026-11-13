import { redis } from './redis.js';

/**
 * 运行名额：限制同时真正在跑的任务数。
 * 等待审批的任务会让出名额；审批结束后立即拿回（可能短暂超过上限，避免已批准的任务再排队）。
 */
class Slots {
  private active = 0;
  private queue: (() => void)[] = [];
  constructor(private max: number) {}
  async acquire() {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    await new Promise<void>((r) => this.queue.push(r));
    this.active++;
  }
  forceAcquire() {
    this.active++;
  }
  release() {
    this.active = Math.max(0, this.active - 1);
    while (this.active < this.max && this.queue.length) {
      const next = this.queue.shift()!;
      next();
      break;
    }
  }
  stats() {
    return { active: this.active, waiting: this.queue.length, max: this.max };
  }
}

let slots: Slots | null = null;
export const initSlots = (max: number) => (slots = new Slots(max));
export const getSlots = () => slots;

/** 标记“这个运行正在等审批” */
export const waitingKey = (runId: string) => `waiting:${runId}`;
export const markWaiting = (runId: string, on: boolean) => (on ? redis.set(waitingKey(runId), '1', 'EX', 35 * 60) : redis.del(waitingKey(runId)));
