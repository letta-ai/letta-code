import { setTimeout as sleep } from "node:timers/promises";
import type { CodexAppServerClient } from "./codex-app-server-client";
import type { textInput } from "./codex-app-server-payloads";

export type TurnInput = ReturnType<typeof textInput>;

interface SteerReceipt {
  mode: "steered";
  threadId: string;
  turnId: string;
  queued?: boolean;
}

export function steerTurn(
  session: {
    threadId: string;
    activeTurnId?: string;
    client: CodexAppServerClient;
  },
  waiter: { turnId: string; queued: Set<TurnInput>; steered: boolean },
  input: TurnInput,
): Promise<SteerReceipt | undefined> {
  const { threadId, client } = session;
  const { turnId } = waiter;
  const receipt: SteerReceipt = { mode: "steered", threadId, turnId };
  const delivery = Promise.withResolvers<SteerReceipt | undefined>();
  const timer = setTimeout(() => {
    waiter.queued.add(input);
    delivery.resolve({ ...receipt, queued: true });
  }, 10_000);
  void client
    .request("turn/steer", { threadId, expectedTurnId: turnId, input }, () => {
      waiter.steered = true;
      waiter.queued.delete(input);
    })
    .then(
      () => {
        clearTimeout(timer);
        delivery.resolve(receipt);
      },
      async (error: unknown) => {
        clearTimeout(timer);
        if (waiter.queued.has(input)) return;
        try {
          if (client.closeError) throw client.closeError;
          await waitForRejectedCodexSteer(session, turnId, error);
          if (client.closeError) throw client.closeError;
          delivery.resolve(undefined);
        } catch (failure) {
          delivery.reject(failure);
        }
      },
    );
  return delivery.promise;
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
