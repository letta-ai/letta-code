import { GroupedMap } from "@/utils/grouped-map";
import type {
  ConversationRuntime,
  IncomingMessage,
  ListenerRuntime,
  PendingApprovalResolver,
} from "./types";

type QueueOwner = {
  runtime: ConversationRuntime;
  itemId: string;
  connectionId: string;
};

class ConnectionOwners {
  pendingApprovals = new Set<ConversationRuntime>();
  approvalsByConnection = new Map<string, Map<ConversationRuntime, number>>();
  active = new GroupedMap<ConversationRuntime, string>((id) => [id]);
  queued = new GroupedMap<object, QueueOwner>((item) => [item.connectionId]);
}

const byListener = new WeakMap<ListenerRuntime, ConnectionOwners>();
export function connectionOwners(listener: ListenerRuntime): ConnectionOwners {
  let owners = byListener.get(listener);
  if (!owners) {
    owners = new ConnectionOwners();
    byListener.set(listener, owners);
  }
  return owners;
}

export class OwnedMessageQueue extends Map<string, IncomingMessage> {
  private references = new Map<string, object>();
  constructor(private readonly runtime: () => ConversationRuntime) {
    super();
  }

  override set(itemId: string, message: IncomingMessage): this {
    const runtime = this.runtime();
    const queued = connectionOwners(runtime.listener).queued;
    let reference = this.references.get(itemId);
    if (message.connectionId) {
      reference ??= {};
      this.references.set(itemId, reference);
      queued.set(reference, {
        runtime,
        itemId,
        connectionId: message.connectionId,
      });
    } else if (reference) {
      queued.delete(reference);
      this.references.delete(itemId);
    }
    return super.set(itemId, message);
  }

  override delete(itemId: string): boolean {
    const reference = this.references.get(itemId);
    if (reference)
      connectionOwners(this.runtime().listener).queued.delete(reference);
    this.references.delete(itemId);
    return super.delete(itemId);
  }

  override clear(): void {
    for (const key of this.keys()) this.delete(key);
  }
}

export function moveOwnedQueueItems(
  listener: ListenerRuntime,
  owner: string,
  next?: string,
): void {
  for (const { runtime, itemId } of connectionOwners(listener)
    .queued.group(owner)
    .values()) {
    const message = runtime.queuedMessagesByItemId.get(itemId);
    if (message)
      runtime.queuedMessagesByItemId.set(itemId, {
        ...message,
        connectionId: next,
      });
  }
}

export class OwnedApprovals extends Map<string, PendingApprovalResolver> {
  private readonly owners = new Map<string, string>();
  constructor(private readonly runtime: () => ConversationRuntime) {
    super();
  }

  override set(key: string, pending: PendingApprovalResolver): this {
    const runtime = this.runtime();
    const index = connectionOwners(runtime.listener);
    index.pendingApprovals.add(runtime);
    if (!this.owners.has(key)) {
      let id: unknown;
      try {
        [id] = JSON.parse(key);
      } catch {}
      if (typeof id === "string" && pending.connectionIds.has(id)) {
        this.owners.set(key, id);
        let scopes = index.approvalsByConnection.get(id);
        if (!scopes) {
          scopes = new Map();
          index.approvalsByConnection.set(id, scopes);
        }
        scopes.set(runtime, (scopes.get(runtime) ?? 0) + 1);
      }
    }
    return super.set(key, pending);
  }

  override delete(key: string): boolean {
    if (!super.delete(key)) return false;
    const runtime = this.runtime();
    const index = connectionOwners(runtime.listener);
    if (!this.size) index.pendingApprovals.delete(runtime);
    const id = this.owners.get(key);
    if (id !== undefined) {
      this.owners.delete(key);
      const scopes = index.approvalsByConnection.get(id)!;
      const count = scopes.get(runtime)! - 1;
      if (count) scopes.set(runtime, count);
      else scopes.delete(runtime);
      if (!scopes.size) index.approvalsByConnection.delete(id);
    }
    return true;
  }

  override clear(): void {
    for (const key of this.keys()) this.delete(key);
  }
}
