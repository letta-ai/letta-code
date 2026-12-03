export function singleFlight<T>(
  pending: Map<string, Promise<T>>,
  key: string,
  start: () => Promise<T>,
): Promise<T> {
  const existing = pending.get(key);
  if (existing) return existing;
  const promise = start().finally(() => pending.delete(key));
  pending.set(key, promise);
  return promise;
}

export async function waitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let abort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([aborted, promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export interface SharedOperation<T> {
  controller: AbortController;
  result: Promise<T>;
  users: number;
}

export async function joinOperation<T>(
  pending: Map<string, SharedOperation<T>>,
  key: string,
  signal: AbortSignal | undefined,
  start: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  let operation = pending.get(key);
  if (operation?.controller.signal.aborted) {
    const draining = operation.result.catch(() => undefined);
    if (signal) await waitWithSignal(draining, signal);
    else await draining;
    return joinOperation(pending, key, signal, start);
  }
  if (!operation) {
    const controller = new AbortController();
    const result = start(controller.signal).finally(() => pending.delete(key));
    operation = { controller, result, users: 0 };
    pending.set(key, operation);
  }
  operation.users++;
  try {
    return await (signal
      ? waitWithSignal(operation.result, signal)
      : operation.result);
  } finally {
    if (--operation.users === 0 && signal?.aborted) {
      operation.controller.abort(signal.reason);
      await operation.result.catch(() => undefined);
    }
  }
}
