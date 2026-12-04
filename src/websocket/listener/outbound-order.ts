import type { ListenerTransport } from "./transport";
import type { ListenerConnectionState, ListenerRuntime } from "./types";

const owners = new WeakMap<ListenerTransport, ListenerConnectionState | null>();
const legacySequences = new WeakMap<
  ListenerTransport,
  { eventSeqCounter: number }
>();
const scopes = new WeakMap<object, Map<string, Set<() => void>>>();

export function bindOutboundOrder(
  transport: ListenerTransport,
  owner: ListenerConnectionState,
): void {
  const previous = legacySequences.get(transport);
  if (previous) {
    owner.eventSeqCounter = Math.max(
      owner.eventSeqCounter,
      previous.eventSeqCounter,
    );
    legacySequences.delete(transport);
  }
  owners.set(transport, owner);
}

export function unbindOutboundOrder(transport: ListenerTransport): void {
  owners.set(transport, null);
}

export function getOutboundOwner(transport: ListenerTransport) {
  return owners.get(transport);
}

export function nextOutboundEventSeq(
  transport: ListenerTransport,
  legacy?: ListenerRuntime | null,
): number {
  const owner = owners.get(transport);
  if (owner) return ++owner.eventSeqCounter;
  const previous = legacySequences.get(transport);
  const counter = legacy ?? previous ?? { eventSeqCounter: 0 };
  if (previous !== counter) {
    counter.eventSeqCounter = Math.max(
      counter.eventSeqCounter,
      previous?.eventSeqCounter ?? 0,
    );
    legacySequences.set(transport, counter);
  }
  return ++counter.eventSeqCounter;
}

export function joinOutboundOrder(
  transport: ListenerTransport,
  scope: string,
  wake: () => void,
) {
  const owner = owners.get(transport) ?? transport;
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
  const owner = owners.get(transport);
  return owner === null || owner?.cancellation.signal.aborted === true;
}
