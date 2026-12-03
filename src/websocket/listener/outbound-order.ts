import type { ListenerTransport } from "./transport";

const owners = new WeakMap<
  ListenerTransport,
  { owner: object; signal: AbortSignal }
>();
const scopes = new WeakMap<object, Map<string, Set<() => void>>>();

export function bindOutboundOrder(
  transport: ListenerTransport,
  owner: object,
  signal: AbortSignal,
): void {
  owners.set(transport, { owner, signal });
}

export function joinOutboundOrder(
  transport: ListenerTransport,
  scope: string,
  wake: () => void,
) {
  const owner = owners.get(transport)?.owner ?? transport;
  let lanes = scopes.get(owner);
  if (!lanes) {
    lanes = new Map();
    scopes.set(owner, lanes);
  }
  let lane = lanes.get(scope);
  if (!lane) {
    lane = new Set();
    lanes.set(scope, lane);
  }
  lane.add(wake);
  const head = () => lane.values().next().value;
  return {
    ready: () => head() === wake,
    leave() {
      const first = head() === wake;
      lane.delete(wake);
      if (!lane.size) lanes.delete(scope);
      else if (first) return head();
      return undefined;
    },
  };
}

const gates = new WeakMap<
  Promise<boolean | void>,
  Set<(open: boolean) => void>
>();

function watchGate(gate: Promise<boolean | void>) {
  const listeners = new Set<(open: boolean) => void>();
  const finish = (open: boolean) => {
    for (const notify of listeners) notify(open);
    listeners.clear();
  };
  void gate.then(
    (value) => finish(value !== false),
    () => finish(false),
  );
  return listeners;
}

export function subscribeOutboundGate(
  gate: Promise<boolean | void>,
  notify: (open: boolean) => void,
) {
  let listeners = gates.get(gate);
  if (!listeners) {
    listeners = watchGate(gate);
    gates.set(gate, listeners);
    void gate.then(
      () => gates.delete(gate),
      () => gates.delete(gate),
    );
  }
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function isOutboundOwnerClosed(transport: ListenerTransport): boolean {
  return owners.get(transport)?.signal.aborted === true;
}
