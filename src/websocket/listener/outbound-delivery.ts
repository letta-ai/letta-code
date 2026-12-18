import type { OutboundFrameSettlement } from "./outbound-wire";

export interface OutboundMessageDelivery {
  receipts: Array<{
    connectionId: string | null;
    generation?: object;
    accepted?: boolean;
    sent?: boolean;
    settlement: Promise<OutboundFrameSettlement>;
    writable?: () => boolean;
    onCredit?: (wake: () => void) => () => void;
    cancel(): void;
  }>;
  replayTo(connectionId: string): OutboundMessageDelivery;
}

export function createOutboundMessageDelivery(
  receipts: OutboundMessageDelivery["receipts"],
  replayTo: (connectionId: string) => OutboundMessageDelivery,
): OutboundMessageDelivery {
  return { receipts, replayTo };
}

type DeliveryWaitResult = "sent" | "interrupted";

function observeUntil<T>(
  result: Promise<T> | undefined,
  check: () => boolean,
  subscribe?: (wake: () => void) => () => void,
): Promise<T | "wake"> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    let unsubscribe: (() => void) | undefined;
    const finish = (value: T | "wake") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubscribe?.();
      resolve(value);
    };
    const poll = () => {
      if (done) return;
      if (check()) {
        finish("wake");
        return;
      }
      timer = setTimeout(poll, 50);
      timer.unref?.();
    };
    void result?.then(finish);
    unsubscribe = subscribe?.(() => finish("wake"));
    if (done) unsubscribe?.();
    else if (result) queueMicrotask(poll);
    else poll();
  });
}

export async function awaitOrderedOutboundDeliveries(params: {
  deliveries: OutboundMessageDelivery[];
  getOwnerId(): string | null;
  getGeneration?(id: string): object | undefined;
  shouldInterrupt(): boolean;
  receiptMatchesOwner?(
    receipt: OutboundMessageDelivery["receipts"][number],
    ownerId: string,
  ): boolean;
  ownerWaitTimeoutMs?: number;
}): Promise<DeliveryWaitResult> {
  const { deliveries, getOwnerId, shouldInterrupt } = params;
  const matches =
    params.receiptMatchesOwner ?? ((r, id) => r.connectionId === id);
  const cancelled = new WeakSet<OutboundMessageDelivery["receipts"][number]>();
  const sentByGeneration = new WeakMap<object, number>();
  const sentByOwner = new Map<string, number>();
  let current: OutboundMessageDelivery | undefined;
  let missingSince = Date.now();
  let completed = false;
  try {
    while (!shouldInterrupt()) {
      const owner = getOwnerId();
      if (!owner) {
        const expired = () =>
          params.ownerWaitTimeoutMs !== undefined &&
          Date.now() - missingSince >= params.ownerWaitTimeoutMs;
        await observeUntil(
          undefined,
          () => !!getOwnerId() || shouldInterrupt() || expired(),
        );
        if (!getOwnerId() && expired()) break;
        continue;
      }
      const generation = params.getGeneration?.(owner);
      const changed = () =>
        shouldInterrupt() ||
        getOwnerId() !== owner ||
        params.getGeneration?.(owner) !== generation;
      const same = (r: OutboundMessageDelivery["receipts"][number]) =>
        matches(r, owner) &&
        (!generation || !r.generation || r.generation === generation);
      const sentCount = generation
        ? sentByGeneration.get(generation)
        : sentByOwner.get(owner);
      for (let i = sentCount ?? 0; ; i++) {
        const delivery = deliveries[i];
        if (!delivery) break;
        let receipt = delivery.receipts.find(
          (candidate) => same(candidate) && !cancelled.has(candidate),
        );
        let deadline: number | undefined;
        const expired = () => deadline !== undefined && Date.now() >= deadline;
        for (;;) {
          const finalAttempt = expired();
          if (!receipt) {
            current = delivery.replayTo(owner);
            receipt = current.receipts.find(same);
          }
          const status = receipt
            ? await observeUntil(receipt.settlement, changed)
            : "dropped";
          if (status === "sent") {
            if (generation) sentByGeneration.set(generation, i + 1);
            else sentByOwner.set(owner, i + 1);
            break;
          }
          if (changed()) {
            if (receipt) {
              cancelled.add(receipt);
              receipt.cancel();
            }
            break;
          }
          if (finalAttempt) return "interrupted";
          deadline ??= Date.now() + (params.ownerWaitTimeoutMs ?? 5000);
          const writable = () => receipt?.writable?.() === true;
          const ready = () => changed() || writable() || expired();
          do {
            await observeUntil(undefined, ready, receipt?.onCredit);
          } while (!ready());
          if (changed()) {
            if (receipt) cancelled.add(receipt);
            break;
          }
          if (!writable()) return "interrupted";
          current = undefined;
          receipt = undefined;
        }
        current = undefined;
        if (changed()) break;
      }
      if (!changed()) {
        completed = true;
        return "sent";
      }
      missingSince = Date.now();
    }
    return "interrupted";
  } finally {
    if (!completed)
      for (const delivery of deliveries)
        for (const receipt of delivery.receipts) receipt.cancel();
    for (const receipt of current?.receipts ?? []) receipt.cancel();
  }
}

export async function awaitStreamHandoff(
  delivery: OutboundMessageDelivery,
  signal: AbortSignal,
): Promise<void> {
  const cancel = () => {
    for (const receipt of delivery.receipts) receipt.cancel();
  };
  if (signal.aborted) {
    cancel();
    return;
  }
  if (delivery.receipts.every((receipt) => receipt.sent)) return;
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const results = await Promise.all(
      delivery.receipts.map((r) => r.settlement),
    );
    if (!signal.aborted && results.includes("dropped"))
      throw new Error("Stream delivery failed for this conversation");
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
