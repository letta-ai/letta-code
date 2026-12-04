import { setImmediate } from "node:timers";
import { journalRequested } from "./state/journal-requested";

const SLICE_MS = 2;

type Waiter = { wake(): void; next?: Waiter };

export class FifoTimeSlice {
  private scheduled = false;
  private until = 0;
  private head?: Waiter;
  private tail?: Waiter;

  constructor(private readonly now = () => performance.now()) {}

  enter(): Promise<void> | undefined {
    const now = this.now();
    if (!this.scheduled) {
      this.scheduled = true;
      this.until = now + SLICE_MS;
      setImmediate(this.startSlice);
    }
    if (!this.head && now < this.until) return;
    return new Promise<void>((wake) => {
      const waiter = { wake };
      if (this.tail) this.tail.next = waiter;
      else this.head = waiter;
      this.tail = waiter;
    });
  }

  private readonly startSlice = (): void => {
    if (!this.head) {
      this.scheduled = false;
      return;
    }
    this.until = this.now() + SLICE_MS;
    setImmediate(this.startSlice);
    this.wakeNext();
  };

  private readonly wakeNext = (): void => {
    if (this.now() >= this.until) return;
    const waiter = this.head;
    if (!waiter) return;
    this.head = waiter.next;
    if (!this.head) this.tail = undefined;
    waiter.wake();
    // The resumed caller spends this slice before we check the next grant.
    if (this.head) queueMicrotask(this.wakeNext);
  };
}

class ListenerWorkBudget extends FifoTimeSlice {
  override enter(): Promise<void> | undefined {
    return journalRequested() ? super.enter() : undefined;
  }
}

export const listenerWorkBudget = new ListenerWorkBudget();
