import { setTimeout } from "node:timers";

const SLICE_MS = 2;
const TARGET_WAIT_MS = 250;
const MAX_BURST = 8;

export class StreamReadBudget {
  private slots = 2;
  private scheduled = false;
  private until = 0;
  private readonly waiting = new Set<{ since: number; wake(): void }>();

  enter(): Promise<void> | undefined {
    const now = performance.now();
    if (!this.scheduled) {
      this.until = now + SLICE_MS;
      this.scheduled = true;
      setTimeout(() => this.advance(), 1);
    }
    if (!this.waiting.size && this.slots > 0 && now < this.until) {
      this.slots--;
      return;
    }
    return new Promise<void>((wake) => this.waiting.add({ since: now, wake }));
  }

  private advance(): void {
    const first = this.waiting.values().next().value;
    if (!first) {
      this.scheduled = false;
      this.slots = 2;
      return;
    }
    const now = performance.now();
    this.until = now + SLICE_MS;
    this.slots = Math.min(
      MAX_BURST,
      1 + Math.floor((now - first.since) / TARGET_WAIT_MS),
    );
    for (const reader of this.waiting) {
      this.waiting.delete(reader);
      reader.wake();
      if (--this.slots === 0) break;
    }
    setTimeout(() => this.advance(), 1);
  }
}
