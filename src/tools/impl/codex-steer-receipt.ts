import { setTimeout as sleep } from "node:timers/promises";
import type { CodexAppServerClient } from "./codex-app-server-client";
import {
  asRecord,
  readString,
  type textInput,
} from "./codex-app-server-payloads";

export type TurnInput = ReturnType<typeof textInput>;
export interface TurnMessage {
  clientUserMessageId: string;
  input: TurnInput;
}

interface SteerReceipt {
  mode: "steered";
  threadId: string;
  turnId: string;
  queued?: boolean;
}

interface PendingSteer extends TurnMessage {
  accepted: boolean;
  queued: boolean;
  confirm: () => void;
  queue: () => void;
  cancel: (reason: Error) => void;
}

export class TurnSteers {
  private readonly pending = new Map<string, PendingSteer>();
  private supportsIds = false;
  steered = false;

  constructor(private readonly initialId: string) {}

  get unconfirmed() {
    return this.pending.size > 0;
  }

  record(item: Record<string, unknown>) {
    if (item.type !== "userMessage") return;
    const id = readString(item, "clientId");
    if (!id) return;
    const steer = this.pending.get(id);
    if (id === this.initialId || steer) this.supportsIds = true;
    if (!steer) return;
    this.steered = true;
    this.pending.delete(id);
    steer.confirm();
  }

  cancel(error: Error) {
    for (const steer of this.pending.values()) steer.cancel(error);
    this.pending.clear();
  }

  async reconcile(
    client: CodexAppServerClient,
    threadId: string,
    turn: Record<string, unknown>,
  ) {
    if (this.supportsIds) {
      for (const steer of this.pending.values()) steer.queue();
    }
    if (this.supportsIds && turn.itemsView !== "full") {
      const page = await client.requestOptional("thread/turns/list", {
        threadId,
        limit: 1,
        sortDirection: "desc",
        itemsView: "full",
      });
      const latest = Array.isArray(page?.data)
        ? asRecord(page.data[0])
        : undefined;
      if (
        latest?.id !== turn.id ||
        latest?.itemsView !== "full" ||
        !Array.isArray(latest.items)
      ) {
        throw new Error("Codex steer delivery could not be confirmed");
      }
      for (const item of latest.items) this.record(asRecord(item) ?? {});
      if (
        this.pending.size &&
        !latest.items.some(
          (item: unknown) => readString(item, "clientId") === this.initialId,
        )
      )
        throw new Error("Codex steer delivery could not be confirmed");
    }
    const queued: TurnMessage[] = [];
    for (const steer of this.pending.values()) {
      if (steer.accepted && !this.supportsIds) continue;
      if (steer.queued || steer.accepted) queued.push(steer);
    }
    return queued;
  }

  send(
    session: {
      threadId: string;
      activeTurnId?: string;
      client: CodexAppServerClient;
    },
    turnId: string,
    message: TurnMessage,
  ): Promise<SteerReceipt | undefined> {
    const { threadId, client } = session;
    const { clientUserMessageId } = message;
    const receipt: SteerReceipt = { mode: "steered", threadId, turnId };
    const delivery = Promise.withResolvers<SteerReceipt | undefined>();
    const timer = setTimeout(() => steer.queue(), 10_000);
    const steer: PendingSteer = {
      ...message,
      accepted: false,
      queued: false,
      queue() {
        clearTimeout(timer);
        steer.queued = true;
        delivery.resolve({ ...receipt, queued: true });
      },
      confirm() {
        clearTimeout(timer);
        delivery.resolve(receipt);
      },
      cancel(reason) {
        clearTimeout(timer);
        delivery.reject(reason);
      },
    };
    this.pending.set(clientUserMessageId, steer);
    void client
      .request(
        "turn/steer",
        { threadId, expectedTurnId: turnId, ...message },
        () => {
          this.steered = true;
          steer.accepted = true;
          steer.confirm();
        },
      )
      .catch(async (error: unknown) => {
        clearTimeout(timer);
        if (steer.queued || !this.pending.has(clientUserMessageId)) return;
        try {
          if (client.closeError) throw client.closeError;
          await waitForRejectedCodexSteer(session, turnId, error);
          if (client.closeError) throw client.closeError;
          delivery.resolve(undefined);
        } catch (failure) {
          delivery.reject(failure);
        } finally {
          this.pending.delete(clientUserMessageId);
        }
      });
    return delivery.promise;
  }
}

export async function withSessionLock<T>(
  session: { startLock: Promise<void> },
  operation: () => Promise<T>,
): Promise<T> {
  const previous = session.startLock;
  let release!: () => void;
  session.startLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

async function waitForRejectedCodexSteer(
  session: { activeTurnId?: string },
  turnId: string,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  if (
    /no active turn to steer|expected[ _-]?turn[ _-]?id.*(?:does not match|mismatch)|turn[ _-]?id mismatch/i.test(
      message,
    )
  ) {
    const deadline = Date.now() + 3_000;
    while (session.activeTurnId === turnId && Date.now() < deadline) {
      await sleep(25);
    }
  }
  if (session.activeTurnId === turnId) throw error;
}
