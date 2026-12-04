import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import {
  getOrCreateScopedRuntime,
  restoreDurableQueuedInputs,
} from "./conversation-runtime";
import {
  createAcceptedInputDispositionLedger,
  dispositionKey,
  teleportInputIdentity,
} from "./input-disposition";
import { createRuntime } from "./lifecycle";
import { expectInboundTeleport } from "./teleport";
import { admitTeleportContinueInput } from "./teleport-continue-input";

test("a teleport continuation delayed past its successor's registration yields the handoff and withdraws its durable row", async () => {
  const root = await mkdtemp(join(tmpdir(), "teleport-successor-"));
  const syncing = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>(),
    finishTurn = Promise.withResolvers<void>();
  let hold = false;
  const store = await ListenerStateStore.open({
    configRoot: root,
    serverUrl: "fixture",
    io: {
      sync: async (file) => {
        if (hold) {
          syncing.resolve();
          await resume.promise;
        }
        await file.sync();
      },
    },
  });
  try {
    const listener = createRuntime();
    listener.acceptedInputDispositionLedger =
      createAcceptedInputDispositionLedger({
        persistentPath: join(root, "inputs.json"),
      });
    await JournalInputLedger.attach(
      store,
      listener.acceptedInputDispositionLedger,
    );
    const runtime = getOrCreateScopedRuntime(
      listener,
      "agent-1",
      "conversation-1",
    );
    const acknowledgements: Array<{ accepted: boolean; error?: string }> = [];
    const delivered: Array<string | undefined> = [];
    const tasks: Promise<void>[] = [];
    const admit = (teleportId: string) =>
      admitTeleportContinueInput({
        listener,
        scopedRuntime: runtime,
        connectionId: "conn-teleport",
        agentId: "agent-1",
        conversationId: "conversation-1",
        payload: {
          kind: "teleport_continue",
          teleport_id: teleportId,
          source: { device_id: "source-device", connection_name: "Source" },
        },
        onStatusChange: undefined,
        acknowledgeInput: (accepted, error) => {
          acknowledgements.push({ accepted, error });
        },
        runDetachedListenerTask: (_name, task) => {
          tasks.push(task());
        },
        processIncomingMessage: async (incoming) => {
          delivered.push(incoming.durableInputIdentities?.[0]?.id);
          await finishTurn.promise;
        },
      });

    expectInboundTeleport(runtime, "teleport-a");
    hold = true;
    const delayed = admit("teleport-a");
    await syncing.promise;
    const restoredDuringAdmission = restoreDurableQueuedInputs(
      listener,
      undefined,
      [],
    );
    expectInboundTeleport(runtime, "teleport-b");
    hold = false;
    resume.resolve();
    await delayed;
    expect(restoredDuringAdmission).toBe(0);
    expect(runtime.expectedTeleportId).toBe("teleport-b");
    expect(acknowledgements).toEqual([
      {
        accepted: false,
        error: "Teleport continuation does not match the expected handoff",
      },
    ]);
    expect(delivered).toEqual([]);

    await admit("teleport-b");
    const restoredDuringTurn = restoreDurableQueuedInputs(
      listener,
      undefined,
      [],
    );
    finishTurn.resolve();
    await Promise.all(tasks);
    expect(restoredDuringTurn).toBe(0);
    expect(runtime.expectedTeleportId).toBeNull();
    expect(acknowledgements.at(-1)).toEqual({
      accepted: true,
      error: undefined,
    });
    expect(delivered).toEqual(["teleport-b"]);

    await store.close();
    const reopened = await ListenerStateStore.open({
      configRoot: root,
      serverUrl: "fixture",
    });
    try {
      expect(
        [...reopened.scope("inputs", runtime.key)].map((row) => row.key),
      ).toEqual([
        dispositionKey(runtime.key, teleportInputIdentity("teleport-b")),
      ]);
    } finally {
      await reopened.close();
    }
  } finally {
    resume.resolve();
    finishTurn.resolve();
    await store.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
