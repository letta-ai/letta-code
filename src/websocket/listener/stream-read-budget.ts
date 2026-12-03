import { setImmediate } from "node:timers";

const SLICE_MS = 2;

export class StreamReadBudget {
  private scheduled = false;
  private until = 0;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly now = () => performance.now()) {}

  enter(): Promise<void> | undefined {
    const now = this.now();
    if (!this.scheduled) {
      this.scheduled = true;
      this.until = now + SLICE_MS;
      setImmediate(this.startSlice);
    }
    if (!this.waiting.size && now < this.until) return;
    return new Promise<void>((resolve) => this.waiting.add(resolve));
  }

  private readonly startSlice = (): void => {
    if (!this.waiting.size) {
      this.scheduled = false;
      return;
    }
    this.until = this.now() + SLICE_MS;
    setImmediate(this.startSlice);
    this.wakeNext();
  };

  private readonly wakeNext = (): void => {
    if (this.now() >= this.until) return;
    const reader = this.waiting.values().next().value;
    if (!reader) return;
    this.waiting.delete(reader);
    reader();
    // The resumed reader spends this slice before we check the next grant.
    if (this.waiting.size) queueMicrotask(this.wakeNext);
  };
}
